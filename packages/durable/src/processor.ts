// 8.7 — Processor pipeline (durability-infused). Input/output/tool transformers.
// Principle: input processors run BEFORE persistInput → the transformed input is journaled →
// it does NOT RUN AGAIN on resume (drift impossible). Non-deterministic processors journal via `ctx.step`.
import type { Journal } from './journal.js';
import { bornOnFirstWrite, birthBeforeStoreWrite } from './run-identity.js';
import { scopeOf } from './store-scope.js';
import { refuseUnknownNames } from '@gnldev/options';
import { PROCESSOR_RETRY_NAMES } from './option-names.js';

export interface ProcessorInput {
  system?: string;
  messages?: any[];
  prompt?: unknown;
}

export interface ProcessorOutput {
  text: string;
  messages: any[];
  /** Raw generateText result (read-only; message/text fields already given above). */
  result: any;
}

export interface ProcessorCtx {
  runId: string;
  journal: Journal;
  /** Journals a non-deterministic step (model-based moderation etc.) → same decision on resume. */
  step<T>(name: string, compute: () => Promise<T> | T): Promise<T>;
  /** Run input at the processTools call (a signal like the last user message — used by toolSearch). */
  input?: ProcessorInput;
  /**
   * Set on the RESUME GATE pass of `processInput` (see `Processor.resumeGate`). The return value is
   * DISCARDED on that pass — the only thing that carries is a throw. A processor that only transforms
   * can ignore this flag entirely; one that does expensive work it does not want repeated should
   * either route that work through `ctx.step` (replayed, not recomputed) or return early here.
   */
  resume?: true;
}

export interface Processor {
  /** Required, stable, unique — used as a journal key segment. */
  name: string;
  /**
   * Transform the message/system BEFORE the model (PII redaction, normalization).
   *
   * Called TWICE over a run's life, in two different modes. On the FIRST attempt it TRANSFORMS: the
   * return value is journaled as the run's `:input` and never recomputed. On every RESUME it is called
   * again as a GATE (`ctx.resume === true`) over the adopted frozen input — the return value is
   * DISCARDED and only a THROW carries. See `resumeGate` for why.
   */
  processInput?(input: ProcessorInput, ctx: ProcessorCtx): Promise<ProcessorInput> | ProcessorInput;
  /**
   * Opt OUT of the resume gate pass (default: on).
   *
   * The two jobs `processInput` is used for pull in opposite directions. As a TRANSFORM it must not
   * run twice — a redactor re-applied over its own output is at best wasted work and at worst a second
   * round of masking. As a POLICY GATE (moderation, a denylist, an injection tripwire) it must run on
   * the turn that actually does the work, and on a suspended run that turn is the RESUME: the human
   * approves, the payment goes out, and a gate that only ever saw attempt 1 was inert exactly then.
   * Measured: a user blocked between the two turns was charged anyway.
   *
   * Splitting the two is what the gate pass does — the chain is re-entered with the return value
   * thrown away, so the transform cannot double-apply while a throw still stops the run. Default ON,
   * because a governance hook that silently fails open is the hardest kind of fault to notice (the
   * same call `composeOnStepFinish` makes for the per-step hook). Set `false` for a processor whose
   * `processInput` cannot honestly be re-entered — one that calls out to something un-repeatable
   * without going through `ctx.step`.
   */
  resumeGate?: boolean;
  /** Restrict the tool set the model SEES (toolFilter/toolSearch). May be async; NON-deterministic
   *  selections (embedding-based toolSearch) must journal the decision via `ctx.step` → same tool
   *  subset on resume. */
  processTools?(tools: Record<string, any>, ctx: ProcessorCtx): Record<string, any> | Promise<Record<string, any>>;
  /**
   * Transform the final output/messages AFTER the model (output redaction, moderation).
   *
   * A THROW FAILS THE RUN, on every entry: it is recorded `failed` with the error, the caller is given the error and never
   * the model's text, and no thread, parent agent or channel gets that text either (a stream's live parts have left by
   * then). `ProcessorTripwire` says the block is meant; any other error reads as the processor's own fault. The same
   * run again replays the model's recorded answer and calls this hook on it again.
   *
   * D4-retry: may also throw `ProcessorRetry` — same retry-with-feedback ladder as `processOutputStep` (see its
   * doc below), just decided once at the end of the turn instead of after every step. Only `runDurable` has the ladder:
   * a stream (and so `gnl.run`/`gnl.stream`) has already shown the turn, and fails with the `ProcessorRetry`.
   */
  processOutput?(output: ProcessorOutput, ctx: ProcessorCtx): Promise<ProcessorOutput> | ProcessorOutput;
  /**
   * AUDIT HOOK (tool-output prompt-injection defense): called AFTER tool execute returns
   * SUCCESSFULLY, BEFORE 'succeeded' is written to the journal (durable-tool.ts). Used to mark
   * (untrustedToolContent) or redact outside-world content. The TRANSFORMED output is written to
   * the journal → SAME philosophy as processInput's "does not run again on resume": on replay this
   * hook does NOT RUN A SECOND TIME, the transformed value in the journal is returned directly via the exactly-once gate.
   */
  processToolResult?(res: ProcessorToolResult, ctx: ProcessorCtx): Promise<{ output: unknown }> | { output: unknown };
  /**
   * The error-path twin of `processToolResult`: called when a tool's execute THROWS, BEFORE anything
   * is written. `error` is the text every consumer renders for the thrown value — the AI SDK's rule:
   * a string as is, an `Error` as `String(error)` (`name: message`, so the name is in it), `null` /
   * `undefined` as 'unknown error', any other value as `JSON.stringify(value)`. The returned `error`
   * is what the journal stores as `{ status: 'failed', error }`, and the error that propagates renders
   * as exactly that text: when the hooks CHANGE it, the error is re-made with `message` = the returned
   * text minus the `name: ` prefix it still starts with — the same class and `name` where that is
   * safe — or, when the hooks changed the name too (or the value was not an error), `name` = '' and
   * `message` = the whole text, since any other name would be prefixed again. The original is `cause`
   * (its `name` and own properties — `code`, `status` — are read from there). That error is what the
   * model, the thread and the stream render, so the text is masked once, here. Unchanged text leaves the error exactly as thrown. A
   * hook that throws, or returns no string, is not trusted with a fallback — the journal and the
   * error get a fixed "withheld" text instead of the unredacted one.
   */
  processToolError?(res: ProcessorToolError, ctx: ProcessorCtx): Promise<{ error: string }> | { error: string };
  /**
   * P2-step called before EVERY model
   * step INSIDE the tool loop (bridged to the AI SDK's `prepareStep`) — unlike `processInput`, which
   * runs once per runDurable call. May override this step's messages/system/activeTools/model
   * TRANSIENTLY (overrides are NOT persisted — the journal keeps the true conversation; the model's
   * OUTPUT is journaled after, so replayed steps never re-consult this hook's effect).
   * DETERMINISM CONTRACT (same as every processor hook): on resume, FRESH steps re-run this hook — a
   * pure function of (stepNumber, messages) is automatically safe; anything non-deterministic must
   * journal its decision via `ctx.step` (toolSearch precedent).
   */
  processInputStep?(step: ProcessorStepInput, ctx: ProcessorCtx): Promise<ProcessorStepOverride | undefined | void> | ProcessorStepOverride | undefined | void;
  /**
   * P2-step: called after EVERY completed model step (bridged to `onStepFinish`) — return value is
   * ignored; throwing `ProcessorTripwire` fails the run (fail-loud guardrail between steps).
   * D4-retry throwing `ProcessorRetry` instead means "this TURN's
   * output is unacceptable" — runDurableInner's retry ladder catches it, journals the retry decision,
   * appends the feedback as a new user message, and calls generateText again for a FRESH turn (bounded:
   * per-processor `maxRetries` default 1, hard global cap 3/run — see run.ts). Honestly TURN-scoped: this
   * is NOT step-level retry inside the AI SDK's own tool loop (we don't own that loop).
   * REPLAY NOTE: generateText cannot tell a replayed step from a fresh one, so this fires for
   * REPLAYED steps too (with byte-identical content — deterministic observation); side-effecting
   * observers must go through `ctx.step`/`recordProcessorReport` (both exactly-once). A REPLAYED
   * `ProcessorRetry` is not re-decided by the ladder: it reads the feedback back from the journal
   * (`retry:<attempt>`, via `durableProcessorStep`) instead of trusting the freshly re-thrown value.
   */
  processOutputStep?(step: ProcessorStepOutput, ctx: ProcessorCtx): Promise<void> | void;
}

/** P2-step: what a per-step input hook sees (the AI SDK prepareStep options, loosely typed). */
export interface ProcessorStepInput {
  stepNumber: number;
  /** The message list the model would receive for THIS step (grows with tool results as the loop runs). */
  messages: any[];
  /** Completed steps so far (AI SDK StepResult[]). */
  steps: unknown[];
}

/** P2-step: transient per-step overrides (all optional; an omitted field keeps the outer setting). */
export interface ProcessorStepOverride {
  messages?: any[];
  system?: string;
  /** Restrict which of the (already-resolved) tools the model may use THIS step (AI SDK activeTools). */
  activeTools?: string[];
  model?: unknown;
}

/** P2-step: what a per-step output hook sees (the AI SDK onStepFinish StepResult, loosely typed). */
export interface ProcessorStepOutput {
  stepNumber: number;
  text?: string;
  toolCalls?: unknown[];
  toolResults?: unknown[];
  finishReason?: string;
  usage?: unknown;
}

/**
 * P2-step: composes the processors' `processInputStep` hooks into ONE AI SDK `prepareStep` function —
 * sequential merge: each processor sees the EFFECTIVE (already-overridden) messages, later processors
 * win on field conflicts (same order semantics as the processInput chain). Returns undefined when no
 * processor implements the hook → the caller leaves prepareStep unset (zero behavior change).
 */
export function composePrepareStep(
  processors: Processor[],
  ctx: ProcessorCtx,
): ((opts: { stepNumber: number; messages: any[]; steps: unknown[] }) => Promise<Record<string, unknown> | undefined>) | undefined {
  const hooked = processors.filter((p) => typeof p.processInputStep === 'function');
  if (!hooked.length) return undefined;
  return async ({ stepNumber, messages, steps }) => {
    const merged: Record<string, unknown> = {};
    let effMessages = messages;
    for (const p of hooked) {
      const o = await p.processInputStep!({ stepNumber, messages: effMessages, steps }, ctx);
      if (!o) continue;
      if (o.messages) { effMessages = o.messages; merged.messages = o.messages; }
      if (o.system !== undefined) merged.system = o.system;
      if (o.activeTools) merged.activeTools = o.activeTools;
      if (o.model !== undefined) merged.model = o.model;
    }
    return Object.keys(merged).length ? merged : undefined;
  };
}

/**
 * P2-step: composes `processOutputStep` hooks into ONE `onStepFinish` callback. A ProcessorTripwire
 * (or any throw) propagates — generateText rejects, the run fails loudly (v1 contract; see the hook's JSDoc).
 */
/** Where a swallowed per-step error is parked so the caller can rethrow it. See composeOnStepFinish. */
export interface StepHookFailure { error?: unknown }

export function composeOnStepFinish(
  processors: Processor[],
  ctx: ProcessorCtx,
  /** Receives the first error a hook throws; the caller stops the loop and rethrows it. */
  failure?: StepHookFailure,
): ((step: any) => Promise<void>) | undefined {
  const hooked = processors.filter((p) => typeof p.processOutputStep === 'function');
  if (!hooked.length) return undefined;
  let stepNumber = 0;
  return async (step: any) => {
    const n = stepNumber++;
    try {
      for (const p of hooked) {
        await p.processOutputStep!(
          { stepNumber: n, text: step?.text, toolCalls: step?.toolCalls, toolResults: step?.toolResults, finishReason: step?.finishReason, usage: step?.usage },
          ctx,
        );
      }
    } catch (err) {
      // AI SDK 7 SWALLOWS anything thrown from onStepFinish — verified against ai@7.0.66; under v5
      // it propagated. A processor that throws to stop a run (ProcessorTripwire, a policy gate)
      // therefore did nothing at all: the loop continued and the run reported success. A governance
      // hook that fails open is worse than no hook, so the error is parked here and the caller —
      // which owns the loop's stop condition — raises it. Same shape as the tool sentinel: the SDK
      // cannot be relied on to carry our control flow, so we carry it ourselves.
      if (failure && failure.error === undefined) failure.error = err;
      throw err; // still thrown, in case a future SDK propagates again — first-wins keeps it idempotent
    }
  };
}

/** Tool-result context passed to processToolResult. */
export interface ProcessorToolResult {
  toolName: string;
  toolCallId: string;
  input: unknown;
  output: unknown;
}

/** Tool-error context passed to processToolError: `error` is the text the model, thread, stream and journal render (see `Processor.processToolError`). */
export interface ProcessorToolError {
  toolName: string;
  toolCallId: string;
  input: unknown;
  error: string;
}

/** Thrown when a processor blocks content (moderation block) → the run stops. */
export class ProcessorTripwire extends Error {
  constructor(
    message: string,
    public readonly processor: string,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'ProcessorTripwire';
  }
}

/**
 * D4-retry thrown from `processOutputStep` OR `processOutput` to mean
 * "this TURN's output is unacceptable — append my feedback and let the model try again." Honestly
 * TURN-scoped (see run.ts's retry ladder): a fresh `generateText` call, NOT a retry of a single step
 * inside the AI SDK's own tool loop (we don't own that loop). `opts.maxRetries` (default 1, enforced by
 * the ladder) bounds how many times THIS processor's retry is honored; a separate hard global cap
 * (3/run) bounds the TOTAL retries regardless of which processor asked (see RetryExhaustedByProcessorError).
 */
export class ProcessorRetry extends Error {
  constructor(
    public readonly feedback: string,
    public readonly processor: string,
    public readonly opts?: { maxRetries?: number },
  ) {
    super(`retry requested by processor '${processor}': ${feedback}`);
    this.name = 'ProcessorRetry';
    refuseUnknownNames('ProcessorRetry', opts, PROCESSOR_RETRY_NAMES);
  }
}

/**
 * D4-retry: thrown by run.ts's retry ladder when a `ProcessorRetry` can no longer be honored — either
 * this processor's own `maxRetries` bound or the hard global cap (3 retries/run) was hit. Carries the
 * LAST feedback so the caller can surface why the run gave up. Deliberately a DISTINCT type from
 * `ProcessorTripwire`: a tripwire is "content blocked" (moderation decision made once); this is "we tried
 * to satisfy the processor and ran out of attempts" — a different failure mode worth telling apart.
 */
export class RetryExhaustedByProcessorError extends Error {
  constructor(
    message: string,
    public readonly processor: string,
    public readonly feedback: string,
  ) {
    super(message);
    this.name = 'RetryExhaustedByProcessorError';
  }
}

/**
 * Records a non-deterministic processor step: the run's `steps` row `proc:<name>` on the store ("a processor's step",
 * store/records). Replays if the row exists → same decision on resume, no duplicate LLM-judge call. The `{ v }` wrapper
 * also makes `undefined` results distinguishable.
 * The decision is made once: the compute runs with no row held, then ONE first-wins insert under the run's row; two
 * attempts computing it together both return the one inserted first (a lost insert reads the winner's). A journal
 * with no store port is refused (StorePortMissingError). A 0.18 store's `<runId>:proc:<name>` keys are moved by
 * `gnl upgrade`; nothing here reads them.
 */
export async function durableProcessorStep<T>(
  journal: Journal,
  runId: string,
  name: string,
  compute: () => Promise<T> | T,
): Promise<T> {
  const s = await scopeOf(journal, 'durableProcessorStep');
  // A primitive's run is born at its first record (run-identity.ts `bornOnFirstWrite`): the store keeps a record only
  // under a run it holds, so a step called for an id nobody began births it first, as a processor ctx's does; a run
  // that exists is left as it is.
  const ctx = { journal, runId };
  bornOnFirstWrite(ctx);
  await birthBeforeStoreWrite(ctx.journal, runId);
  return s.store.records.processorStep<T>({ ...s.at, runId, name, compute: async () => compute() });
}

/** Builds a ProcessorCtx (binds journal + runId; wraps step with the memoize helper). */
export function createProcessorCtx(journal: Journal, runId: string): ProcessorCtx {
  // A processor's steps and reports are the run's records: the run is born at the first of them
  // (run-identity.ts `bornOnFirstWrite`) — a ctx built by hand for an id nobody began does not leave
  // rows that read as a run.
  const ctx = { journal, runId };
  bornOnFirstWrite(ctx);
  return {
    runId,
    journal: ctx.journal,
    step: (name, compute) => durableProcessorStep(ctx.journal, runId, name, compute),
  };
}

// ── AUDIT (compliance) reports ─────────────────────────────────────────
// PURPOSE: make "was PII masked / was injection detected / what did moderation flag in this run"
// VISIBLE in the journal. Until now, plain processors (pii/moderation/injection) only reflected
// their decisions in content transformation (redaction) or a tripwire — "what was found" was NOT
// STORED as a separate record. This helper is additive: it does not touch the hot path
// (applyInputProcessors/durableTool/generateText), it only provides a side-record that processors call BY THEIR OWN CHOICE.

/** An audit finding a processor produces in a run (PII redaction, injection detection, etc.). */
export interface ProcessorReport {
  name: string;
  phase: 'input' | 'output' | 'tool';
  findings: unknown;
  ts?: number;
}

/**
 * Records a processor finding: the run's `steps` row `procreport:<name>:<phase>` on the store ("a processor's report",
 * store/records). Invisible to `readRun` (not a model or tool step), so it does not leak into reader/time-travel.
 *
 * FIRST WINS: one insert under the run's row; a row already there is left as it is. In the scenario where
 * processOutput/processToolResult CAN BE CALLED AGAIN on resume (runDurableInner re-runs generateText on replay), the
 * second report of the same name and phase writes nothing — the caller can freely call recordProcessorReport on EVERY
 * processOutput/processToolResult call, trusting that findings are deterministic (same input → same finding).
 *
 * BEST-EFFORT: even if the store is missing (e.g. a minimal fake ctx in tests, a journal with no store port), the
 * error is SWALLOWED — this is an audit/observability side-record and must NEVER break the main processor flow
 * (redaction/tripwire) (same best-effort principle as `recordRunUsage` in run.ts).
 */
export async function recordProcessorReport(
  ctx: ProcessorCtx,
  name: string,
  phase: 'input' | 'output' | 'tool',
  findings: unknown,
): Promise<void> {
  try {
    const s = await scopeOf(ctx.journal, 'recordProcessorReport');
    await birthBeforeStoreWrite(ctx.journal, ctx.runId);
    await s.store.records.recordProcessorReport({ ...s.at, runId: ctx.runId, name, phase, findings, ts: Date.now() });
  } catch {
    // Audit reports are optional observability — if journal/ctx is missing, it does NOT AFFECT the main flow.
  }
}

/**
 * Reads ALL processor reports recorded for a run, from the store (`records.readProcessorReports`). A journal with no
 * store port is refused (StorePortMissingError).
 */
export async function readProcessorReports(journal: Journal, runId: string): Promise<ProcessorReport[]> {
  const s = await scopeOf(journal, 'readProcessorReports');
  const out = (await s.store.records.readProcessorReports({ ...s.at, runId })) as ProcessorReport[];
  out.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0) || a.name.localeCompare(b.name) || a.phase.localeCompare(b.phase));
  return out;
}

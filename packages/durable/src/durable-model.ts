import { wrapLanguageModel, simulateReadableStream } from 'ai';
import { requestOf, bornOnFirstWrite, birthBeforeStoreWrite } from './run-identity.js';
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4Middleware } from '@ai-sdk/provider';
import { argsHash } from './hash.js';
import { approxTokens, usageAndCostFromModelValue } from './cost.js';
import { stepMinter, renameAnswerPart, restoreProviderIds } from './call-identity.js';
import { ctxGet, runKeys } from './journal.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { together } from './store/together.js';
import { runEpochOf } from './call-row.js';
import { moneyOfUsd } from './store/steps/rules.js';
import type { StepClaim, StepSpend } from './store/steps/types.js';
import { effectivePricingTable } from './pricing.js';
import { AttemptLost, stepLost } from './attempt.js';
import { stampFormat, upgradeFormat } from './format.js';
import { enforceStepLimits } from './limits.js';
import { assertNotCanceled } from './cancel.js';
import { isDraining, RunDrainedError, procStampFor, bindOwnLiveness } from './process-liveness.js';
import { holderIsLive, newHoldId, holdHere, releaseHold } from './liveness.js';
import { assertNotErased } from './erasure-fence.js';
import { settleModelContent } from './time-travel.js';
import { RunBusyError, RunUnfinishedError, upstreamFailure, withUpstreamModel } from './errors.js';
import { withTimeout } from './timeout.js';
import type { DurableCtx } from './journal.js';
import type { JournalReader } from './journal.js';
import { refuseUnknownNames } from '@gnldev/options';
import { DURABLE_MODEL_NAMES, EXCLUSIVE_STEP_NAMES } from './option-names.js';

/**
 * Wraps the model: RECORDS every LLM response into the journal keyed by (runId, stepIndex);
 * on resume, REPLAYS the same response → the agent makes the same decision (deterministic replay).
 *
 * stepIndex only advances after a SUCCESSFUL generate; on a transient error (retry) the same
 * key is reused → retries do not shift the replay key.
 */

// THE MODEL STEP ON THE STORE (B4 S2.3): a model step's claim, its answer and a streamed step's partial copy are the
// store's `steps` row (store/steps), written and read through the journal's port; a journal without one is refused by
// name (StorePortMissingError). A 0.18 store's `<runId>:model:<n>` keys are moved onto the store once, by `gnl upgrade`;
// nothing here reads them.

/**
 * the core-hardening review (opt-in): model-step exclusivity. When enabled, the worker that LOSES the
 * claim race gets a `RunBusyError` if the existing claim is 'running' and its holder is alive (the claim names
 * this process and this call; with no answer from the store's liveness, its renewal is younger than ttlMs) →
 * prevents duplicate `doGenerate` (double token cost) under concurrent multi-resume. A claim whose holder is
 * gone (crashed owner) is taken over — the fast crash-resume window is NOT BROKEN.
 */
export type ExclusiveStepOptions = { ttlMs?: number };

/** Opt-in behavior switches for withDurableModel (default: all off = existing behavior). */
export type DurableModelOptions = {
  exclusiveStep?: ExclusiveStepOptions;
  /**
   * Y1 (opt-in): model step timeout (ms). Applied to the entire doGenerate in generate; in stream,
   * applied to the doStream call (up to the first byte) — NOT to the entire streaming flow (the
   * stream already progresses in chunks, the hang risk is in connection setup). On timeout,
   * StepTimeoutError is thrown → claim is marked 'failed', retry/resume retries the same step
   * (replay key does not shift).
   */
  stepTimeoutMs?: number;
};

// §5.3: default for the "fresh running" threshold — same order of magnitude as run-lock TTLs (seconds).
const DEFAULT_EXCLUSIVE_TTL_MS = 30_000;

/**
 * The claim one attempt at a model step holds: its token (`hold`, a new one at every take, PF9), whether the
 * store took it (`held`: a non-exclusive take that met another's claim three times goes on without one, as
 * today's unconditional put let two attempts call the model), the claim's number (`claimNo`, a late report's key)
 * and the run's attempt epoch it was taken under.
 */
type ModelClaim = { hold: string; held: boolean; claimNo: number; epoch: number };

/** A step as recorded on the store: its record. */
type RecordedStep = { record: unknown };

/** The store a model step is written through: the journal's port (refused by name when it has none). */
function stepStore(ctx: DurableCtx): Promise<StoreScope> {
  return scopeOf(ctx.journal, 'withDurableModel');
}

/** The gates of a fresh step, and beside them the run's attempt epoch its claim is taken under. */
const askGates = async (ctx: DurableCtx, s: StoreScope): Promise<[void, number | undefined]> => {
  const [, , epoch] = await Promise.all([assertNotCanceled(ctx.journal, ctx.runId), assertNotErased(ctx.journal, ctx.runId, ctx.erasure), runEpochOf(s, ctx.runId)]);
  // 0: no row yet (a primitive's run is born by the claim): read again there.
  return [undefined, epoch === 0 ? undefined : epoch];
};

/**
 * A fresh step's gates (canceled, deleted), asked beside its row's read: a run with no replay snapshot most likely has no
 * row for this step. They bind only a step that is not recorded (a replayed one ignores them); a run replaying from a
 * snapshot asks them when it reaches its first fresh step.
 */
function startGates(ctx: DurableCtx, s: StoreScope, beside: ReturnType<typeof together>): ReturnType<typeof askGates> | undefined {
  if (ctx.replayCache) return undefined;
  const gates = beside(() => askGates(ctx, s));
  gates.catch(() => undefined); // thrown where it is awaited
  return gates;
}

/**
 * THE STEP AS RECORDED on the store: the run's replay snapshot (its model entries are the store's rows, read once at
 * the resume), else the store's row. Undefined: the step has no answer.
 */
async function readStep(ctx: DurableCtx, s: StoreScope, step: number): Promise<RecordedStep | undefined> {
  const key = runKeys.model(ctx.runId, step);
  if (ctx.replayCache?.has(key)) {
    const v = await ctxGet<unknown>(ctx, key);
    if (v !== undefined) return { record: v };
  }
  const row = await s.store.steps.readModelStep({ ...s.at, runId: ctx.runId, step });
  return row?.record !== undefined ? { record: upgradeFormat(row.record, key) } : undefined;
}

/**
 * §5.3: take the model step's 'running' claim on the store's row — with an optional exclusivity gate.
 *
 * exclusive OFF (default): the take writes over any claim that is not an answer, never busy. Two attempts may
 * then call the model for one step; the step is still answered once (`answerOnStore`).
 * exclusive ON: a 'running' claim whose holder is ALIVE (`holderIsLive`: held by an attempt in this process, or by a
 * live process; with no answer, renewed within ttlMs by the store's clock) → `RunBusyError`. A claim whose holder is
 * gone, a failed one, a released one → taken over, with a new token. Two takers of one stale claim: one wins, the
 * other meets a live claim and is busy.
 * A step already answered is handed back (`answered`): the caller replays it, nothing is written.
 */
async function acquireModelClaim(
  ctx: DurableCtx,
  s: StoreScope,
  step: number,
  reqHash: string | undefined,
  exclusive: ExclusiveStepOptions | undefined,
  seenEpoch: number | undefined,
): Promise<ModelClaim | { answered: unknown }> {
  // A primitive's run is born at its first record (run-identity.ts): the store keeps a step only under a run it holds.
  await birthBeforeStoreWrite(ctx.journal, ctx.runId);
  // The claim names this process and this call (liveness.ts): a holder that stalls past the step TTL keeps
  // it — judged by the one rule every claim is judged by, not by its age alone.
  if (exclusive) await bindOwnLiveness(ctx.journal);
  const proc = (procStampFor(ctx.journal) as { proc?: string }).proc;
  const ttlMs = exclusive?.ttlMs ?? DEFAULT_EXCLUSIVE_TTL_MS;
  const isLive = async (c: StepClaim): Promise<boolean> =>
    (await holderIsLive({ ...(c.holdId !== null ? { hold: c.holdId } : {}), ...(c.processId !== null ? { proc: c.processId } : {}) }, ctx.journal)) ?? c.liveByAge;
  let last: { epoch: number; attempts: number } = { epoch: 0, attempts: 0 };
  for (let round = 0; round < 3; round++) {
    const hold = newHoldId();
    // Read beside the gates when the step asked it there; one that moved since is answered `stale` and read again here.
    const epoch = (round === 0 ? seenEpoch : undefined) ?? await runEpochOf(s, ctx.runId);
    const out = await s.store.steps.claimModelStep({
      ...s.at, runId: ctx.runId, step, attemptEpoch: epoch, holdId: hold, ...(proc !== undefined ? { processId: proc } : {}),
      ...(reqHash !== undefined ? { reqHash } : {}), ...(exclusive ? { exclusive: { ttlMs, isLive } } : {}),
    });
    if (out.outcome === 'taken') {
      holdHere(hold, ctx.journal);
      return { hold, held: true, claimNo: out.attempts, epoch };
    }
    releaseHold(hold, ctx.journal); // not written: this round's id is given back
    if (out.outcome === 'answered') return { answered: out.record };
    if (out.outcome === 'stale') continue; // a takeover moved the run's attempt meanwhile: taken again under it
    if (out.outcome === 'ended') {
      // A run with a final ending starts no model step (the store's gate; the cancel flag names a cancel's reason).
      await assertNotCanceled(ctx.journal, ctx.runId);
      throw new Error(`@gnldev/durable: run '${ctx.runId}' has ended; model step ${step} was NOT called`);
    }
    if (out.outcome === 'no-run') throw new AttemptLost(runKeys.model(ctx.runId, step), ctx.runId); // the run went away under this attempt (an erasure)
    if (out.outcome !== 'busy') continue;
    if (exclusive) {
      throw new RunBusyError(`model step '${runKeys.model(ctx.runId, step)}' is being processed by another worker (claim ${out.claim.attempts}, ttl ${ttlMs}ms)`);
    }
    last = { epoch, attempts: out.claim.attempts };
  }
  // An exclusive step is never called without its claim (three takes lost to a moving attempt epoch).
  if (exclusive) throw new RunBusyError(`model step '${runKeys.model(ctx.runId, step)}' could not be claimed: the run's attempt moved under three takes`);
  // Without exclusivity a busy take is another take racing this one: the model is called beside it, as today's
  // unconditional put allowed, and the step is answered once (the answer is first-wins, with no condition on the holder).
  return { hold: newHoldId(), held: false, claimNo: last.attempts, epoch: last.epoch };
}

/** The claim's outcome, written over this attempt's own claim only: one that was taken over is the taker's to settle. */
async function settleModelClaim(ctx: DurableCtx, s: StoreScope, step: number, claimed: ModelClaim, status: 'succeeded' | 'failed'): Promise<void> {
  if (!claimed.held) return;
  await s.store.steps.settleModelStep({ ...s.at, runId: ctx.runId, step, holdId: claimed.hold, state: status });
}

/** What one model call cost, as the provider reported it, priced by the store's price table: the counters' units. */
async function spendOf(ctx: DurableCtx, record: unknown): Promise<StepSpend | undefined> {
  const u = usageAndCostFromModelValue(record, { pricing: await effectivePricingTable(ctx.journal) });
  if (!u) return undefined;
  const whole = (n: number) => (Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0);
  return { inputTokens: whole(u.inputTokens), outputTokens: whole(u.outputTokens), totalTokens: whole(u.totalTokens), costUsd: moneyOfUsd(u.costUsd), model: u.modelId };
}

/**
 * A model step is answered ONCE. The first complete answer recorded for (run, step) is the step's
 * answer, and every attempt at the step returns it — the attempt that recorded it, a twin that called
 * the model beside it, a holder that stalled or was partitioned past its claim and woke after a
 * takeover had answered. An attempt's own answer is another plan: other tool calls under other
 * toolCallIds, which durableTool cannot collapse into the recorded ones, so returning it ran a second
 * set of side effects beside the first (measured: two charges for one step). The answer is the run's
 * history; nothing writes over it.
 *
 * On the store's row (`answerModelStep`): first wins over no answer, or over this attempt's own partial copy (its
 * token); a retry after a commit it never saw finds its own token (`own`). The spend is counted in the same
 * transaction — the winner's on the run and its request, a loser's once through its late report. Returns the
 * step's answer as recorded — this attempt's own when it won, or the one that was there (`lost: true`).
 */
async function answerOnStore(ctx: DurableCtx, s: StoreScope, step: number, claimed: ModelClaim, record: object): Promise<{ lost: boolean; settled: boolean; recorded: unknown }> {
  const key = runKeys.model(ctx.runId, step);
  const spend = await spendOf(ctx, record);
  const out = await s.store.steps.answerModelStep({
    ...s.at, runId: ctx.runId, step, holdId: claimed.hold, attemptEpoch: claimed.epoch, claimNo: claimed.claimNo, record,
    ...(spend ? { spend } : {}), requestRootId: ctx.identity ? requestOf(ctx.identity) : ctx.runId,
  });
  // Won: the same transaction settled this attempt's claim, where it still stood.
  if (out.outcome === 'won' || out.outcome === 'own') return { lost: false, settled: out.outcome === 'won', recorded: record };
  // The run went away under this attempt (an erasure): its spend went to the request's late report.
  if (out.outcome === 'run-deleted' || out.recorded === undefined) throw new AttemptLost(key, ctx.runId);
  return { lost: true, settled: false, recorded: upgradeFormat(out.recorded, key) };
}

/**
 * A streamed step's write-ahead copy at a tool call (PL98f): over nothing, or over this attempt's own last copy.
 * False: another attempt's copy or answer stands.
 */
async function copyOnStore(ctx: DurableCtx, s: StoreScope, step: number, claimed: ModelClaim, record: object): Promise<boolean> {
  const out = await s.store.steps.recordPartialCopy({ ...s.at, runId: ctx.runId, step, holdId: claimed.hold, record });
  return out.outcome === 'written';
}

/** THE CHARGE (PL99b): a replay that reads a partial record of the store charges its estimate once. */
async function chargeIfPartial(ctx: DurableCtx, s: StoreScope, step: number, hit: RecordedStep): Promise<void> {
  if ((hit.record as { partial?: unknown } | null)?.partial !== true) return;
  await s.store.steps.chargePartialEstimate({ ...s.at, runId: ctx.runId, step, pricing: { pricing: await effectivePricingTable(ctx.journal) } });
}

// DETERMINISTIC components of the model request: messages/tool schema/sampling parameters.
// DELIBERATELY EXCLUDED fields (nondeterministic/opaque → should not produce false positives):
// abortSignal (a fresh object on every call), headers (may carry trace/request-id),
// providerOptions (some providers may inject a timestamp/nonce).
const DETERMINISTIC_PARAM_KEYS = [
  'prompt',
  'maxOutputTokens',
  'temperature',
  'stopSequences',
  'topP',
  'topK',
  'presencePenalty',
  'frequencyPenalty',
  'responseFormat',
  'seed',
  'tools',
  'toolChoice',
] as const;

/**
 * Hash of the model request's determining input (parity with argsHash — the same
 * stableStringify+sha256 pattern). If a field is not serializable (e.g. a circular reference),
 * SILENTLY returns `undefined` → the check is SKIPPED, the run is never BROKEN because of this
 * (PROTECTIVE).
 */
function safeRequestHash(params: LanguageModelV4CallOptions): string | undefined {
  try {
    const picked: Record<string, unknown> = {};
    for (const k of DETERMINISTIC_PARAM_KEYS) {
      const v = (params as Record<string, unknown>)[k];
      if (v !== undefined) picked[k] = v;
    }
    return argsHash(picked);
  } catch {
    return undefined;
  }
}

/**
 * Replay divergence check: DELIBERATELY soft.
 *
 * Observation (discovered while making this change, by running the full test suite): in flows using
 * memory/input-processor, when the caller calls `runDurable` again with the SAME raw arguments
 * (not resumeRun — a common pattern in tests/real usage), the input already written to the journal by
 * `persistInput` is NOT READ BACK; the input processor/memory injection does NOT RUN AGAIN on resume
 * due to idempotency. Result: the `params` the model SEES in this second call may differ from the
 * first run — but this is HARMLESS because that step is already REPLAYED from the journal (the live
 * model is never called). This produces a FALSE POSITIVE for a hard error (an existing, working usage
 * pattern). Therefore: (1) only produce a CHECK/WARNING when `replay:'strict'` (opt-in visibility — no
 * noise for the default user), (2) NEVER THROW a DivergenceError (only console.warn) — the model
 * request is a much broader/noisier surface than a tool argument; a hard error risks breaking a
 * legitimate resume.
 */
async function warnOnModelDivergence(
  ctx: DurableCtx,
  s: StoreScope,
  step: number,
  reqHash: string | undefined,
  label: string,
): Promise<void> {
  if (ctx.replay !== 'strict' || reqHash === undefined) return;
  const key = runKeys.model(ctx.runId, step);
  // The claim's hash, on the step's row.
  const claimed = (await s.store.steps.readModelStep({ ...s.at, runId: ctx.runId, step }))?.reqHash;
  if (claimed !== undefined && claimed !== reqHash) {
    console.warn(`@gnldev/durable: divergence — ${label} (${key}) produced a different request on replay (informational; run not stopped)`);
  }
}


/**
 * A truncated (write-ahead) record, made replayable.
 *
 * The write-ahead copy is cut off at the tool-call chunk, so it has no `finish` part. AI SDK 5
 * executed a tool the moment its call arrived, so replaying those chunks was enough to carry the
 * recorded work forward. AI SDK 7 defers tool execution to the END of a step — measured against
 * ai@7.0.66 — so a stream that never says it finished completes no tools at all: the resume of a
 * crashed run produces silence, which is the exact opposite of what the checkpoint was written for.
 *
 * Appending the missing terminator is honest rather than inventive. The record already tells us what
 * the model produced; the only thing absent is the marker saying it stopped, and the run DID stop —
 * that is why the record is partial. `finishReason` is derived from the recorded content, and usage
 * is zeroed because the truncated record genuinely never carried it (billing a guess would be worse
 * than billing nothing). warnOnPartialReplay has already told the operator this record is partial.
 *
 * Exactly-once is unaffected: the tool calls this lets through are still gated per toolCallId by
 * durableTool, so a tool that already ran replays from its own record instead of running again.
 */
function completeIfTruncated(hit: StreamStepRecord): unknown[] {
  const parts = hit.parts ?? [];
  if (hit.partial !== true) return parts as unknown[];
  if (parts.some((p: any) => p?.type === 'finish')) return parts as unknown[];
  const hasToolCall = parts.some((p: any) => p?.type === 'tool-call');
  return [
    ...parts,
    {
      type: 'finish',
      finishReason: { unified: hasToolCall ? 'tool-calls' : 'stop', raw: 'gnl:partial-replay' },
      usage: {
        inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: 0, reasoning: undefined },
      },
    },
  ];
}

/** The journaled shape of a streaming step; `partial: true` is only ever set by the write-ahead copy. */
type StreamStepRecord = { parts?: unknown[]; rest?: Record<string, unknown>; partial?: boolean };

/**
 * Memo for the partial-replay warning, keyed on the journal object so it cannot outlive it (same
 * shape as the fallback warnings in journal.ts/limits.ts). The inner set only grows with genuinely
 * partial replays — one entry per crashed step — not per run.
 */
const partialReplayWarned = new WeakMap<object, Set<string>>();

/**
 * A replayed step can be a TRUNCATED one, and nothing used to say so.
 *
 * The streaming recorder below writes a write-ahead copy of the step the moment a tool call arrives
 * (`{ parts, rest, partial: true }`, cut off at that chunk — see stream-crash-window.test.ts). That
 * copy is what a crash-resume reads, and replaying it is the RIGHT call: it is precisely what stops
 * the resume from re-planning and running the side effect a second time. But it is NOT what the model
 * finished saying. Everything streamed after the tool call was never journaled, so the resumed
 * assistant turn ends at the tool call — no closing text, no finish reason, no usage.
 *
 * Serving that as truth without a word is how an operator ends up staring at an assistant turn with
 * its tail missing and nothing anywhere explaining why. So: replay it, and SAY SO — once per
 * (runId, step), naming what the record concretely lacks rather than a generic 'partial data' line.
 */
function warnOnPartialReplay(ctx: DurableCtx, hit: StreamStepRecord, key: string, step: number): void {
  if (hit?.partial !== true) return;
  let seen = partialReplayWarned.get(ctx.journal);
  if (!seen) {
    seen = new Set<string>();
    partialReplayWarned.set(ctx.journal, seen);
  }
  if (seen.has(key)) return;
  seen.add(key);

  const parts = Array.isArray(hit.parts) ? (hit.parts as Array<{ type?: string }>) : [];
  const count = (type: string) => parts.filter((p) => p?.type === type).length;
  // Name what a flushed record would have carried and this one does not — the tail of a stream is
  // exactly the `finish` part plus whatever blocks were still open when the write-ahead fired.
  const missing: string[] = [];
  if (count('finish') === 0) missing.push('the `finish` part (finishReason + usage for this step)');
  const openText = count('text-start') - count('text-end');
  if (openText > 0) missing.push(`the end of ${openText} text block(s) still open at the cut`);
  const openReasoning = count('reasoning-start') - count('reasoning-end');
  if (openReasoning > 0) missing.push(`the end of ${openReasoning} reasoning block(s) still open at the cut`);

  console.warn(
    `@gnldev/durable: replaying a PARTIAL model step — '${key}' (run '${ctx.runId}', step ${step}) was journaled ` +
      'mid-stream by the write-ahead checkpoint on its tool call, not at stream end: the record carries ' +
      `\`partial: true\` and ${parts.length} chunk(s). Absent from it: ` +
      `${missing.length > 0 ? missing.join(', ') : 'whatever followed the tool call'}. ` +
      'Whatever the model streamed AFTER its tool call was never journaled, so this resumed turn ends at the ' +
      'tool call. The tool calls it DID make are recorded — which is why this record is replayed instead of ' +
      're-planned (re-planning would re-run the side effect). Start a fresh runId if you need a complete turn.',
  );
}

/**
 * (entry-point switch breaks replay silently): a model step is journaled in one of TWO shapes —
 * `wrapGenerate` writes the raw doGenerate result (has `content`, NO `.parts`); `wrapStream` writes
 * `{ parts, rest }` (has a `parts` array). If a run created on one path is resumed on the OTHER, the
 * replayed record is the wrong shape: a generate record fed to `simulateReadableStream({ chunks: hit.parts })`
 * has `hit.parts === undefined` → a broken/empty stream; a stream record returned as a generate result is
 * missing `content`. Both used to fail cryptically (or silently). This throws a CLEAR error naming the
 * mismatch so the caller resumes through the same entry point (or starts a fresh runId).
 */
/**
 * ONE STEP, EITHER PATH (design decision D5). A step journaled by one path is read by the other: a
 * registry run executes on the stream path, while a host that resumes it directly (`resumeRun`,
 * `runDurable`) reads on the generate path — and runs born before the stream path became the registry's
 * were journaled as generate results. The conversion is mechanical: a generate result's content becomes
 * the parts a provider streams for it; a streamed step's parts become the content it generated.
 */
function asStreamRecord(hit: unknown): StreamStepRecord {
  const h = hit as StreamStepRecord & { content?: any[]; finishReason?: unknown; usage?: unknown; warnings?: unknown[]; providerMetadata?: unknown };
  if (Array.isArray(h?.parts)) return h;
  const parts: any[] = [{ type: 'stream-start', warnings: h?.warnings ?? [] }];
  let n = 0;
  for (const c of h?.content ?? []) {
    if (c?.type === 'text') { const id = `t${n++}`; parts.push({ type: 'text-start', id }, { type: 'text-delta', id, delta: c.text }, { type: 'text-end', id }); }
    else if (c?.type === 'reasoning') { const id = `r${n++}`; parts.push({ type: 'reasoning-start', id }, { type: 'reasoning-delta', id, delta: c.text }, { type: 'reasoning-end', id }); }
    else parts.push(c);
  }
  parts.push({ type: 'finish', finishReason: h?.finishReason, usage: h?.usage, ...(h?.providerMetadata ? { providerMetadata: h.providerMetadata } : {}) });
  const { content: _c, finishReason: _f, usage: _u, warnings: _w, providerMetadata: _p, ...rest } = (h ?? {}) as Record<string, unknown>;
  return { parts, rest };
}

export function asGenerateRecord(hit: unknown): unknown {
  const h = hit as StreamStepRecord;
  if (!Array.isArray(h?.parts)) return hit;
  const parts = completeIfTruncated(h) as any[];
  // The content is time-travel's one reading of a streamed step (settleModelContent) — not a second copy.
  const finish = parts.find((p: any) => p?.type === 'finish');
  const warnings = parts.find((p: any) => p?.type === 'stream-start')?.warnings ?? [];
  return { ...(h.rest ?? {}), content: settleModelContent({ parts }), finishReason: finish?.finishReason, usage: finish?.usage, warnings, ...(finish?.providerMetadata ? { providerMetadata: finish.providerMetadata } : {}) };
}

/**
 * Whether a model's stream (or a whole answer, given as its `finish` part) stopped without saying it finished. Read from what the provider sent, below
 * the AI SDK: the SDK gives a cut stream a `finish` of its own (`other`) above this recorder, so what it
 * reports upward cannot tell a cut from an ending.
 *
 * A cut shows three ways. No `finish` part at all (Anthropic up to 4.0.71: only `message_stop` sends one).
 * `interrupted`, the SDK's own word for it (`@ai-sdk/openai` 4.0.100, `@ai-sdk/anthropic` 4.0.86). Or
 * the adapter's default sent as a `finish` when the body closed — `{ unified: 'other', raw: undefined }`
 * with no usage (OpenAI's three, up to 4.0.46): the provider named no reason and reported nothing, where
 * an ending it did not recognize has `raw` set, and an ending of any kind has its usage.
 *
 * A v2 model cannot be read by its reason: the SDK's v2 bridge drops `raw` from every ending, so `other`
 * with no `raw` is an ordinary v2 ending. It is read by `v2` only when the model says it is one — a v2
 * model behind `wrapLanguageModel` reports `v4` and nothing below that says otherwise. The usage is what
 * keeps its endings from reading as cuts; one that reports none reads as a cut, the same finish to the byte.
 */
function endedUnfinished(parts: any[], v2: boolean): boolean {
  const finish = parts.filter((p) => p?.type === 'finish').at(-1);
  if (finish === undefined) return true;
  const { unified, raw } = finish.finishReason ?? {};
  if (unified === 'interrupted') return true;
  return !v2 && unified === 'other' && raw === undefined
    && finish.usage?.inputTokens?.total === undefined && finish.usage?.outputTokens?.total === undefined;
}

/**
 * A provider failure the taxonomy has a name for keeps it (a 429 mid-stream is a 429). One that came after
 * the provider answered 200 is the body breaking: a cut, whichever way the adapter wrapped it.
 */
function keepsItsOwnName(error: unknown): boolean {
  const up = upstreamFailure(error);
  return up !== undefined && up.upstreamStatus !== 200;
}

/** A failure of the stream itself, as a part: the recorder only hears of what passes through it. */
const SOURCE_FAILED = 'gnl-source-failed';

/**
 * The model's stream with its failure carried in-band. A `TransformStream` is told nothing of the
 * readable it is piped from erroring — no transform, no flush — which left a step cut by a socket reset
 * with its claim `running` and its failure unread.
 */
function failureInBand(stream: ReadableStream<any>): ReadableStream<any> {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.enqueue({ type: SOURCE_FAILED, error });
        controller.close();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * The AI SDK's own test mock answers every method you did not give it with `throw new Error('Not
 * implemented')`. GNL runs an agent on the STREAMING path (the REST host, Studio and `streamDurable`
 * all do), so a mock written with only `doGenerate` reached the caller as a bare "Not implemented" —
 * a sentence that names neither the model nor the method. Only that exact message is rewritten, with
 * the original kept as `cause`; every other error (a provider's, a limit's, a timeout) passes through
 * untouched, so no error class is changed.
 */
function explainMissingMethod(err: unknown, model: LanguageModelV4, method: 'doGenerate' | 'doStream'): unknown {
  if (!(err instanceof Error) || err.message !== 'Not implemented') return err;
  return new Error(
    `the model '${model.modelId}' (provider '${model.provider}') has no ${method}: it threw "Not implemented". ` +
      `GNL calls ${method === 'doStream' ? 'doStream (agents run on the streaming path)' : 'doGenerate'}, so a mock model needs it. ` +
      'Give the mock a doStream, or use echoModel() / toolCallingModel() from @gnldev/durable, which have both.',
    { cause: err },
  );
}

export function withDurableModel(model: LanguageModelV4, ctx: DurableCtx, opts?: DurableModelOptions): LanguageModelV4 {
  refuseUnknownNames('withDurableModel', opts, DURABLE_MODEL_NAMES);
  refuseUnknownNames('withDurableModel: exclusiveStep', opts?.exclusiveStep, EXCLUSIVE_STEP_NAMES);
  let step = 0;
  const v2 = (model as { specificationVersion?: string }).specificationVersion === 'v2';
  // The id this model was CONFIGURED with, written beside every step so pricing has one when the
  // response names none (cost.ts `modelRecordFacts`; the provider's own answer still wins). `model` is
  // whatever the caller passed in, a `wrapLanguageModel` wrapper included — it keeps `modelId ?? model.modelId`.
  const configuredModelId = typeof model.modelId === 'string' && model.modelId ? { configuredModelId: model.modelId } : {};
  // The run is born at its first row (run-identity.ts `bornOnFirstWrite`).
  bornOnFirstWrite(ctx);
  const middleware: LanguageModelV4Middleware = {
    specificationVersion: 'v4',
    // REQUEST SIDE of the call identity (call-identity.ts). The ids in the history GNL holds are its own
    // (`<providerId>.gnl-…`, minted when the answer came in, below); the provider is handed the id IT
    // issued. Runs before wrapGenerate/wrapStream, so the request hash and the provider both see the
    // provider's ids: what goes over the wire is what it was before GNL named the calls, and a step
    // journaled by an older version (raw ids) hashes the same as it did.
    transformParams: async ({ params }) => {
      const prompt = restoreProviderIds(params.prompt);
      return prompt === params.prompt ? params : { ...params, prompt: prompt as typeof params.prompt };
    },
    wrapGenerate: async ({ doGenerate, params }) => {
      const s = await stepStore(ctx);
      const reqHash = safeRequestHash(params);
      const beside = together(); // the step's reads share a connection
      const gates = startGates(ctx, s, beside);
      const hit = await beside(() => readStep(ctx, s, step));
      // A step recorded already is replayed: read as the content it generated (asGenerateRecord), the divergence
      // checked, the limits checked again.
      const replay = async (recorded: RecordedStep): Promise<Awaited<ReturnType<typeof doGenerate>>> => {
        // A step the stream path journaled is read as the content it generated (see asGenerateRecord).
        const generated = asGenerateRecord(recorded.record);
        // Replay divergence — see warnOnModelDivergence documentation (opt-in, soft).
        await warnOnModelDivergence(ctx, s, step, reqHash, 'model step');
        await chargeIfPartial(ctx, s, step, recorded);
        step++;
        // Check on REPLAY too (not just on a fresh call) — if the same runId is called
        // repeatedly without the limit CHANGING, it re-throws IMMEDIATELY at the SAME step (progress
        // does NOT LEAK); deterministic (same result) since the journal did NOT CHANGE. If the limit
        // is raised, this point is passed through.
        if (ctx.limits) await enforceStepLimits(ctx.journal as unknown as JournalReader, ctx.runId, ctx.limits, {}, ctx.identity ? requestOf(ctx.identity) : ctx.runId);
        return generated as Awaited<ReturnType<typeof doGenerate>>;
      };
      if (hit !== undefined) return replay(hit);

      // Write-ahead 'running' claim BEFORE the model call. Purpose: the crash window
      // BETWEEN the model response and journaling it becomes VISIBLE on resume (studio/time-travel can
      // read this record and say "this step was left half-done") + reqHash is FIXED here (the
      // divergence check above uses it). DELIBERATELY: unlike durableTool, there is NO TTL-based
      // RunBusyError here — the FAST resume after a real crash (see process-kill.test.ts) happens
      // exactly in this window; a hard lock would break a legitimate exactly-once resume. Protection
      // against concurrent multi-resume is already provided by the opt-in run-level `lock` (see
      // `acquireRunLock` in run.ts).
      // §5.3: if opts.exclusiveStep is given, an ADDITIONAL opt-in gate kicks in (see acquireModelClaim).
      // P2-cancel: durable cross-worker cancel gate — checked ONLY on the FRESH path (a replayed step
      // above returns untouched: replay reconstructs work that already happened, cancel stops NEW
      // spend). A run canceled from anywhere (server ?durable=true, cancelAgentRun) stops here at its
      // next model-step boundary regardless of which worker is executing it.
      // …and the run was not DELETED since this attempt started (erasure-fence.ts): same boundary, one read
      // beside the flag's — the deletion took the flag with everything else.
      const [, seenEpoch] = await (gates ?? beside(() => askGates(ctx, s)));
      // GRACEFUL DRAIN (process-liveness.ts): a process shutting down starts no new model step.
      if (isDraining()) throw new RunDrainedError(ctx.runId);
      // A new step spends budget: none left (the request's — a sibling may have used it), no step.
      if (ctx.limits) await enforceStepLimits(ctx.journal as unknown as JournalReader, ctx.runId, ctx.limits, {}, ctx.identity ? requestOf(ctx.identity) : ctx.runId, 'before');
      const took = await acquireModelClaim(ctx, s, step, reqHash, opts?.exclusiveStep, seenEpoch);
      // Answered meanwhile (a twin, a takeover): this step's record, replayed.
      if ('answered' in took) return replay({ record: upgradeFormat(took.answered, runKeys.model(ctx.runId, step)) });
      const claimed = took;
      let result: Awaited<ReturnType<typeof doGenerate>>;
      let recorded: object | undefined;
      try {
        // A run stopped on its way here asks no model: thrown as the provider's own refusal of an aborted signal would be.
        params.abortSignal?.throwIfAborted();
        // Y1: opt-in step timeout — a timeout falls into the catch, claim becomes 'failed' (retry key does not shift).
        const raw = opts?.stepTimeoutMs
          ? await withTimeout(doGenerate(), opts.stepTimeoutMs, `model step ${step}`)
          : await doGenerate();
        // The answer enters GNL here: every tool call gets its GNL id BEFORE the step is journaled (the
        // record carries it, a replay returns the record as it stands and renames nothing — records of
        // an older version keep the ids they were written with).
        // An answer that did not finish is no answer, as on the stream path (`flush` below): none is recorded, the call failed.
        const reason = (raw as { finishReason?: { unified?: unknown } }).finishReason;
        if (reason?.unified === 'error') throw new RunUnfinishedError(ctx.runId, step, undefined, 'error');
        if (reason !== undefined && endedUnfinished([{ type: 'finish', finishReason: reason, usage: raw.usage }], v2)) throw new RunUnfinishedError(ctx.runId, step, undefined, 'answer');
        const mint = stepMinter(ctx.runId, step);
        const generated = Array.isArray(raw.content) ? { ...raw, content: raw.content.map((part) => renameAnswerPart(part, mint)) } : raw;
        // H13: format stamp (a copy — _v does not leak into result). The step is answered once: an
        // answer recorded meanwhile is this step's, and this attempt returns it instead of its own.
        const mine = stampFormat({ ...(generated as object), ...configuredModelId });
        const answered = await answerOnStore(ctx, s, step, claimed, mine);
        result = answered.lost ? (asGenerateRecord(answered.recorded) as typeof generated) : generated;
        if (!answered.lost) recorded = mine;
        if (!answered.settled) await settleModelClaim(ctx, s, step, claimed, 'succeeded');
      } catch (error) {
        // Transient error: mark the claim as 'failed' → the NEXT attempt (retry/resume) continues
        // immediately — the existing "retry does not shift the replay key" behavior is PRESERVED (step did not advance).
        await settleModelClaim(ctx, s, step, claimed, 'failed');
        throw explainMissingMethod(withUpstreamModel(error, model), model, 'doGenerate');
      } finally {
        releaseHold(claimed.hold, ctx.journal);
      }
      step++;
      // Checked AFTER the step is SUCCESSFULLY journaled (journal is already consistent) —
      // RunLimitExceededError is thrown from here on breach; since it's OUTSIDE the try/catch, it does
      // NOT MARK the claim as 'failed' (the step genuinely succeeded, only the run's CONTINUATION is being stopped).
      // The step this attempt recorded is named: its spend is the store's counters', its usage and price read here.
      if (ctx.limits) await enforceStepLimits(ctx.journal as unknown as JournalReader, ctx.runId, ctx.limits, {}, ctx.identity ? requestOf(ctx.identity) : ctx.runId, 'after', recorded);
      return result;
    },
    // Streaming: record/replay stream chunks (reconstruct with simulateReadableStream).
    wrapStream: async ({ doStream, params }) => {
      const key = runKeys.model(ctx.runId, step);
      const s = await stepStore(ctx);
      const reqHash = safeRequestHash(params);
      const beside = together(); // the step's reads share a connection
      const gates = startGates(ctx, s, beside);
      const stored = await beside(() => readStep(ctx, s, step));
      const replay = async (recorded: RecordedStep) => {
        // A step the generate path journaled is read as the parts a provider streams for it (asStreamRecord).
        const hit = asStreamRecord(recorded.record);
        // A write-ahead (truncated) record is still replayed — but never in silence (see warnOnPartialReplay).
        warnOnPartialReplay(ctx, hit, key, step);
        // SAME divergence check as generate (see warnOnModelDivergence).
        await warnOnModelDivergence(ctx, s, step, reqHash, 'model stream step');
        await chargeIfPartial(ctx, s, step, recorded);
        step++;
        // SAME replay-recheck as generate (see wrapGenerate) — does not leak progress.
        if (ctx.limits) await enforceStepLimits(ctx.journal as unknown as JournalReader, ctx.runId, ctx.limits, {}, ctx.identity ? requestOf(ctx.identity) : ctx.runId);
        return {
          stream: simulateReadableStream({ chunks: completeIfTruncated(hit), initialDelayInMs: 0, chunkDelayInMs: 0 }),
          ...hit.rest,
        } as any;
      };
      if (stored !== undefined) return replay(stored);
      // SAME write-ahead claim as generate (see above — rationale there).
      // §5.3: SAME opt-in exclusivity gate as generate (see acquireModelClaim).
      // P2-cancel: durable cross-worker cancel gate — checked ONLY on the FRESH path (a replayed step
      // above returns untouched: replay reconstructs work that already happened, cancel stops NEW
      // spend). A run canceled from anywhere (server ?durable=true, cancelAgentRun) stops here at its
      // next model-step boundary regardless of which worker is executing it.
      // …and the run was not DELETED since this attempt started (erasure-fence.ts): same boundary, one read
      // beside the flag's — the deletion took the flag with everything else.
      const [, seenEpoch] = await (gates ?? beside(() => askGates(ctx, s)));
      // GRACEFUL DRAIN (process-liveness.ts): a process shutting down starts no new model step.
      if (isDraining()) throw new RunDrainedError(ctx.runId);
      // A new step spends budget: none left (the request's — a sibling may have used it), no step.
      if (ctx.limits) await enforceStepLimits(ctx.journal as unknown as JournalReader, ctx.runId, ctx.limits, {}, ctx.identity ? requestOf(ctx.identity) : ctx.runId, 'before');
      const took = await acquireModelClaim(ctx, s, step, reqHash, opts?.exclusiveStep, seenEpoch);
      if ('answered' in took) return replay({ record: upgradeFormat(took.answered, key) });
      const claimed = took;
      let result: Awaited<ReturnType<typeof doStream>>;
      try {
        // A run stopped on its way here asks no model: thrown as the provider's own refusal of an aborted signal would be.
        params.abortSignal?.throwIfAborted();
        // Y1: in stream, the timeout is applied to the doStream call (up to the first byte) — see DurableModelOptions.
        result = opts?.stepTimeoutMs
          ? await withTimeout(doStream(), opts.stepTimeoutMs, `model stream step ${step}`)
          : await doStream();
      } catch (error) {
        await settleModelClaim(ctx, s, step, claimed, 'failed');
        throw explainMissingMethod(withUpstreamModel(error, model), model, 'doStream');
      } finally {
        // Held while the provider is asked (the call a twin would repeat), not while the caller reads the
        // stream: a stream nobody finishes reading would otherwise hold the step in this process forever.
        releaseHold(claimed.hold, ctx.journal);
      }
      const { stream, ...rest } = result;
      // What the request cost to send, estimated now: if this process dies before the stream finishes, the step's
      // usage is unknown and the limits charge this instead of 0 (cost.ts partialStepUsage).
      const estimatedInputTokens = approxTokens((() => { try { return JSON.stringify(params.prompt) ?? ''; } catch { return ''; } })());
      const myStep = step;
      step++;
      const parts: any[] = [];
      // Journal the step AS SOON AS IT CONTAINS A TOOL CALL, not only at flush.
      //
      // This is the difference between the two paths, and it decided how wide their crash windows
      // were. wrapGenerate writes the step the moment doGenerate() returns — before any tool in it
      // can run. The streaming path wrote it in flush(), after the stream had been fully consumed,
      // while the AI SDK executes tool calls as they ARRIVE. So a crash between "the tool ran" and
      // "the stream ended" left the tool record present and model:N absent; the resume re-called the
      // model, it re-planned, and a real provider mints a fresh toolCallId every completion — so the
      // per-toolCallId gate never matched and the side effect ran again.
      //
      // Writing on the tool-call part closes exactly that window: whatever the stream does
      // afterwards, the ids that were about to execute are recoverable. flush() still writes the
      // complete record over it, so a run that finishes normally journals precisely what it did
      // before. A partial record is only ever read by a resume that would otherwise have re-planned,
      // which is strictly the better of the two.
      //
      // There is no periodic copy of a long TEXT stream any more. It rewrote every part of the step so
      // far every 10 parts — nothing read it, and it was 71–94% of a streamed run's WAL on Postgres
      // (measured, ADR-0008). A detached run's event log (detached.ts) is what a
      // crash leaves of a text stream now, written once per segment.
      // A write-ahead put that fails silently reopens the exact window this checkpoint was added to
      // close — the caller's stream keeps flowing and nothing anywhere records that the step is no
      // longer recoverable. Warn once per STREAM, not per chunk: a step can carry many tool calls,
      // and a journal that is down is down for all of them (one line per chunk is noise, not signal).
      let writeAheadFailureWarned = false;
      // The step is answered once (`answerStep`), on this path too. A stream cannot take back what it has
      // already handed its reader, so an attempt that finds the step answered by another stops its
      // stream there with `AttemptLost` — before the tool call that would have run its own plan — and
      // its run's next attempt replays the recorded answer.
      // How the stream went, for flush: the failure of the stream itself, an adapter's report that it was
      // cut (openai-compatible's way of saying what the others' default `finish` says), an error it carried.
      let sourceFailure: { error: unknown } | undefined;
      let cutReported = false;
      let carriedError = false;
      // The stream's tool calls are renamed BEFORE `parts.push`: the write-ahead copy below, the final
      // record and what flows on to the reader all carry the same GNL id (same run, step and order).
      const mint = stepMinter(ctx.runId, myStep);
      const recorder = new TransformStream<any, any>({
        async transform(rawChunk, controller) {
          if (rawChunk?.type === SOURCE_FAILED) { sourceFailure = { error: rawChunk.error }; return; }
          let chunk = renameAnswerPart(rawChunk, mint);
          parts.push(chunk);
          if (chunk?.type === 'tool-call') {
            try {
              const written = await copyOnStore(ctx, s, myStep, claimed, stampFormat({ parts: parts.slice(), rest, partial: true, estimatedInputTokens, ...configuredModelId }));
              if (!written) {
                controller.error(stepLost(ctx.runId, myStep));
                return;
              }
            } catch (err) {
              if (err instanceof AttemptLost) {
                controller.error(err);
                return;
              }
              // Best-effort stays best-effort: a journal hiccup must not stop the stream the caller
              // is reading. But it is said out loud.
              if (!writeAheadFailureWarned) {
                writeAheadFailureWarned = true;
                console.warn(
                  `@gnldev/durable: the mid-stream write-ahead checkpoint FAILED for run '${ctx.runId}' step ${myStep} ` +
                    `('${runKeys.model(ctx.runId, myStep)}'). The stream is NOT broken (this write is best-effort), but until ` +
                    'flush() lands the complete record, a crash after a tool call in this step leaves it unjournaled — the ' +
                    'resume re-plans, the provider mints a fresh toolCallId, and a side effect can run a SECOND time. ' +
                    'Further failures on this stream are not repeated. Cause:',
                  err,
                );
              }
            }
          }
          if (chunk?.type === 'error') {
            chunk = { ...chunk, error: withUpstreamModel(chunk.error, model) };
            if ((chunk.error as { name?: unknown } | undefined)?.name === 'AI_InvalidResponseDataError') { cutReported = true; return; }
            carriedError = true;
          }
          // The `finish` of a cut is held back: the SDK would close the step on it, and the run with it.
          if (chunk?.type === 'finish' && !carriedError && (cutReported || endedUnfinished(parts, v2))) return;
          controller.enqueue(chunk);
        },
        flush: async () => {
          // No answer came, so none is recorded: the next attempt calls the model again — or replays the
          // write-ahead copy above, when the step got as far as a tool call. An error the stream carried
          // has reached its reader and is the run's failure; a stream this run's own abort stopped ends
          // as the abort says; anything else was cut.
          const finish = parts.filter((p) => p?.type === 'finish').at(-1);
          if (sourceFailure || cutReported || carriedError || finish?.finishReason?.unified === 'error' || endedUnfinished(parts, v2)) {
            await settleModelClaim(ctx, s, myStep, claimed, 'failed');
            const aborted = params.abortSignal?.aborted === true;
            if (sourceFailure && (aborted || keepsItsOwnName(sourceFailure.error))) throw sourceFailure.error;
            if (aborted || carriedError || (finish?.finishReason?.unified === 'error' && !cutReported)) return;
            throw new RunUnfinishedError(ctx.runId, myStep, sourceFailure?.error);
          }
          // Happy path: the final record is written with the full `parts` (H13), over this attempt's own copy.
          const final = stampFormat({ parts, rest, ...configuredModelId });
          const answered = await answerOnStore(ctx, s, myStep, claimed, final);
          if (!answered.settled) await settleModelClaim(ctx, s, myStep, claimed, 'succeeded');
          if (answered.lost) throw stepLost(ctx.runId, myStep);
          // SAME post-hoc check as generate (see wrapGenerate) — the step is already journaled.
          if (ctx.limits) await enforceStepLimits(ctx.journal as unknown as JournalReader, ctx.runId, ctx.limits, {}, ctx.identity ? requestOf(ctx.identity) : ctx.runId, 'after', final);
        },
      });
      return { stream: failureInBand(stream as ReadableStream<any>).pipeThrough(recorder), ...rest } as any;
    },
  };
  return wrapLanguageModel({ model, middleware });
}

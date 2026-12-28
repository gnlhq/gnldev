// Durable deterministic workflow: each step's output is recorded with (runId, stepId) on the store.
// On crash→resume, COMPLETED steps do NOT run again (exactly-once); resumes from where it left off.
// The package imports nothing from @gnldev/durable: the store is reached through the object it is handed (THE LINK).

import { AsyncLocalStorage } from 'node:async_hooks';
import { refuseUnknownNames } from '@gnldev/options';
import { STEP_OPTS_NAMES, WAIT_FOR_RESUME_OPTS_NAMES, CANCEL_WORKFLOW_RUN_OPTS_NAMES, LIST_WORKFLOW_RUNS_OPTS_NAMES, LOOP_NAMES, RUN_RESUMABLE_NAMES, RESOLVE_STEP_DETAIL_NAMES } from './option-names.js';

/**
 * AN OBJECT THAT CARRIES THE STORE'S LINK: the store, one of its handles (`storage.runs`), `toJournal(storage)`, or a
 * view made from them (`withOrg`, ...). It has no required member: the engine reads the store's port from it through
 * the link, never through methods of its own. An object without the link (a hand-made `{ get, put }`, a wrapper, a
 * spread copy, a 0.18 store) compiles and is refused at run time with `StorePortMissingError`, nothing read or written.
 */
export type JournalLike = object;

// ── THE STORE, THROUGH THE LINK ─────────────────────────────────────────────────────────────────
// The registered symbol of the store's link (@gnldev/durable store/link.ts) and of a port's domains.
const STORE_LINK = Symbol.for('@gnldev/durable.storeLink');
const STORE_OPS = Symbol.for('@gnldev/durable.storeOps');

/** The named refusal of an object that carries no port (the store layer's own name, `StorePortMissingError`). */
function portRefusal(where: string, cause?: unknown): Error {
  const e = new Error(
    `@gnldev/workflow: ${where} was handed an object the 0.19 store did not make (a wrapper, a copy, a hand-made journal, or a 0.18 store), `
    + 'so it has no port and nothing is read or written through it. Pass the store, one of its handles, '
    + 'toJournal(store), or a view made from them (a 0.18 store carries no link: upgrade it).', cause === undefined ? undefined : { cause });
  e.name = 'StorePortMissingError';
  return e;
}

/** The port of the object the caller handed in, by THE RESOLVER under the link's symbol, called with that object. */
function structuralPortOf(given: unknown, where: string): object {
  let answer: unknown;
  try {
    answer = (given as Record<symbol, ((g: unknown) => unknown) | undefined>)[STORE_LINK]?.(given);
  } catch (thrown) {
    throw portRefusal(where, thrown);
  }
  if (typeof answer !== 'object' || answer === null) throw portRefusal(where);
  return answer;
}

/** A claim's state and start as the store saw it (the compare-and-set's operand of an adoption). */
interface SeenClaim { readonly state: string; readonly claimStartedAt: unknown }
/** A workflow step's row as the store answers it. */
interface StepRow extends SeenClaim {
  readonly output?: { readonly value: unknown };
  readonly attempts: number;
  readonly fallbackStepKey?: string;
  readonly ageMs: number;
}
type ClaimAnswer =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'answered'; readonly output: unknown }
  | { readonly outcome: 'released'; readonly seen: SeenClaim }
  | { readonly outcome: 'in-flight'; readonly ageMs: number }
  | { readonly outcome: 'unresolved'; readonly seen: SeenClaim; readonly ageMs: number }
  | { readonly outcome: 'canceled'; readonly reason: unknown }
  | { readonly outcome: 'no-run' | 'taken' };
/** The call a write is made by (@gnldev/durable `ByCall`): refused with `taken` once another call has the run. */
interface By { readonly by?: { readonly holdId: string } }
interface StepRef { readonly runId: string; readonly stepKey: string }
/** What a step's entry finds: its row, and why no body may start. `moved`: the claim the call named as its own is not any more. */
interface StepAt { readonly step?: StepRow; readonly canceled?: { readonly reason: unknown }; readonly taken?: true; readonly moved?: true }
type AttemptRefusal = { readonly outcome: 'canceled'; readonly reason: unknown } | { readonly outcome: 'taken' | 'moved' };
/** The store's status of a workflow run, as it answers it. */
type StoredRunStatus = WorkflowRunStatus;
/** The store's workflow domain, the operations this engine calls (@gnldev/durable `store.workflow`). */
interface WorkflowDomain {
  beginRun(i: { runId: string; caller: unknown }): Promise<{ outcome: string; reason?: unknown }>;
  readStep(i: StepRef): Promise<StepRow | undefined>;
  enterStep(i: StepRef & By & { mine?: unknown }): Promise<StepAt>;
  writeStepOutput(i: StepRef & { output: unknown }): Promise<{ outcome: 'written' } | { outcome: 'lost'; output: unknown } | { outcome: 'no-run' }>;
  claimStep(i: StepRef & By & { claimTtlMs: number }): Promise<ClaimAnswer>;
  adoptStep(i: StepRef & By & { seen: SeenClaim; claimTtlMs?: number }): Promise<{ outcome: 'adopted' | 'moved' | 'taken' } | { outcome: 'canceled'; reason: unknown }>;
  renewStep(i: StepRef & { mine: unknown }): Promise<unknown>;
  stampStep(i: StepRef & { stamp: 'released' | 'failed'; mine: unknown }): Promise<boolean>;
  countAttempt(i: StepRef & By & { mine?: unknown }): Promise<number | AttemptRefusal>;
  markFallback(i: StepRef & By & { mine?: unknown; fallbackStepKey: string }): Promise<boolean | AttemptRefusal>;
  resolveStep(i: StepRef & { claimTtlMs: number; verdict: StepVerdict }): Promise<boolean>;
  putResumePayload(i: { runId: string; waitKey: string; payload: unknown }): Promise<'written' | 'no-run'>;
  readResumePayload(i: { runId: string; waitKey: string }): Promise<{ payload: unknown } | undefined>;
  cancelAtBoundary(i: By & { runId: string; stepId: string; workflowName?: string }): Promise<{ reason: unknown } | { ended: 'completed' }>;
  suspendRun(i: By & { runId: string; stepId: string; waitKey: string; reason?: unknown; waits?: { waitKey: string; reason?: unknown; asked?: { payload: unknown } | null; stepKey?: string }[]; workflowName?: string }): Promise<{ suspendSeq: number } | { outcome: 'canceled'; reason: unknown } | { outcome: 'completed' | 'answered' | 'taken' }>;
  pauseRun(i: By & { runId: string; stepId: string; passed: string[]; workflowName?: string }): Promise<{ outcome: 'paused' | 'completed' | 'canceled' | 'suspended' | 'taken' }>;
  completeRun(i: By & { runId: string; workflowName?: string }): Promise<boolean>;
  failRun(i: { runId: string; error: unknown; failedSteps?: readonly FailedStep[] }): Promise<string>;
  cancelRun(i: { runId: string; reason?: unknown }): Promise<boolean>;
  readStatus(i: { runId: string }): Promise<StoredRunStatus | undefined>;
  listRuns(i: { status?: string }): Promise<{ items: StoredRunStatus[] }>;
  forkRun(i: { sourceRunId: string; fromStepId: string; topLevelStepIds: string[]; dstRunId: string }): Promise<{ dstRunId: string; copiedSteps: string[] }>;
}
interface WorkflowStore {
  readonly workflow: WorkflowDomain;
  /** The calls of this process that work on a run: a failure ends it only when the last of them leaves (@gnldev/durable's rule). */
  readonly calls: { stepFailed(i: { runId: string; stepId: string; error: unknown; working: readonly string[]; inDoubt?: true }): Promise<void>; enter(i: { journal: unknown; runId: string; answers?: Record<string, unknown> }): Promise<By & { fail(error: unknown, failedSteps?: readonly FailedStep[]): Promise<boolean | 'taken'>; within<T>(work: () => Promise<T>): Promise<T>; takenOver(cause?: unknown): Error; leave(written: boolean): Promise<void> }>;
    insideStep<T>(i: { journal: unknown; runId: string }, work: () => Promise<T>): Promise<T>; release(i: { journal: unknown; runId: string }): Promise<boolean>; working(i: { journal: unknown; runId: string }): Promise<boolean> };
  readonly cancel: { cancelRun(i: { runId: string; reason?: unknown; working: true }): Promise<{ outcome: string }>; readCancelFlag(i: { runId: string }): Promise<{ at: number; reason?: unknown } | undefined> };
}

/**
 * The store behind the object the caller handed in: its port read through the link (refused by name when there is
 * none), then the port's own domains. Every call lands through that port: its organization, its person binding.
 */
function storeOf(given: unknown, where: string): WorkflowStore {
  const port = structuralPortOf(given, where);
  const ops = (port as Record<symbol, unknown>)[STORE_OPS];
  if (typeof ops !== 'function') throw portRefusal(where);
  const domain = ops as (d: string) => unknown;
  return { workflow: domain('workflow') as WorkflowDomain, cancel: domain('cancel') as WorkflowStore['cancel'], calls: domain('calls') as WorkflowStore['calls'] };
}

/** A workflow step's STORED KEY: `wf:<keyPrefix><step id>`. */
const stepKeyOf = (keyPrefix: string | undefined, id: string) => `wf:${keyPrefix ?? ''}${id}`;

/** The store's `RunNotFoundError`, read by name, answered as this package's (a door answers both alike). */
async function runOf<T>(runId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name === 'RunNotFoundError' && !(e instanceof RunNotFoundError)) throw new RunNotFoundError(runId);
    throw e;
  }
}

/**
 * Who a workflow run acts for — structurally the same value as @gnldev/durable's `RunIdentity`
 * (this package does not depend on durable). The engine fills it for every step: a run started
 * without one is `unknown`, which durable-aware tools treat as closed.
 */
export type WorkflowRunIdentity =
  | ({ kind: 'user'; id: string; orgId?: string } & WorkflowRunPlace)
  | ({ kind: 'staff'; orgId?: string } & WorkflowRunPlace)
  | ({ kind: 'unknown' } & WorkflowRunPlace);
type WorkflowRunPlace = { runId: string; threadId?: string; parentRunId?: string };

/**
 * What the engine's own workflow knew about a run when a call began, from a read it makes anyway (K-7b B86/B89):
 * `'canceled'` — the run's cancel flag was there at the first step boundary (the cancel landed after the call's entry,
 * which refuses a run canceled before it), so no step ran; `'open'` — nothing more is certain. Told to the run's entry after the call (`WorkflowRunLease.ended`, `WorkflowEntryCtx.inputCompared`).
 */
export type WorkflowKnownBefore = 'canceled' | 'open';

/** What a caller hands `run`/`runResumable`: a step context whose identity the engine may fill. */
export type WorkflowEntryCtx = Omit<StepCtx, 'identity'> & {
  identity?: WorkflowRunIdentity;
  /**
   * The caller has already compared this call's input with the run's (@gnldev/durable's `runWorkflow` does, at its
   * door): the entry does not hand the input to `beginRun` again (one fingerprint per start), and tells this caller,
   * after the attempt, what was known when the call began (`ended`). Taken off the context before any step
   * sees it, so a step that spreads its context into another run carries none of it. @internal
   */
  inputCompared?: { ended(known: WorkflowKnownBefore): void; /** The steps that failed with the error the call then throws: this caller ends the run. */ failed?(steps: readonly FailedStep[]): void };
};

export interface StepCtx {
  runId: string;
  /**
   * The run's identity, ALWAYS present inside a step. Pass it on explicitly: to a tool as
   * `{ gnl: toolContextFor(ctx.identity) }`, to a child agent as `runDurable({ caller: ctx.identity })`.
   */
  identity: WorkflowRunIdentity;
  journal: JournalLike;
  /** Journal-key prefix for nested workflows (propagated via asStep; prevents collisions). */
  keyPrefix?: string;
  /**
   * P0.4: in-process cancellation signal (from `runResumable`'s opts.signal). Long-running steps
   * SHOULD observe it (pass to fetch/model calls); the ENGINE checks it between steps either way.
   */
  signal?: AbortSignal;
  /**
   * P0.4 typed resume: reads the resume payload delivered for `waitId` (journaled under
   * `<runId>:wf:_resume:<waitId>` by `runResumable({ resume })`), or `undefined` if none arrived yet.
   * The payload lives in the JOURNAL → reading it is replay-deterministic: once the consuming step
   * completes, its output is journaled and the payload is never re-read on replay.
   * NOTE: `waitId`s share ONE per-run namespace (deliberately NOT keyPrefix-scoped — the operator
   * resuming a run addresses a waitId without knowing which nested workflow hosts it). A workflow that
   * uses one `waitForResume` gate twice — the same nested workflow under two `asStep`s — is refused
   * where it is built: give the second gate its own waitId.
   */
  resumeData?<T = unknown>(waitId: string): Promise<T | undefined>;
  /**
   * This step's own journal key (`<runId>:wf:<keyPrefix><stepId>`) — ENGINE-INJECTED by `endStep`
   * before every step run, so inside a step's `run()` it is always present (optional only because
   * the ctx object callers construct doesn't carry it). Single source of truth with the record key.
   * Carry it to external APIs (e.g. as a Stripe-style Idempotency-Key header) and the journal's
   * exactly-once extends into the downstream system: a crash-window duplicate then dedupes THERE too.
   */
  idempotencyKey?: string;
  /** FAZ-8 (critical preset'in runtime ağı): true iken, `sideEffect: true` beyan edip `recover`
   *  Taşımayan bir adım claim'inden ÖNCE reddedilir — build()'in göremediği kombinatör kolları ve
   *  Nested çocuklar dahil her yolda. Registry critical'de kurar; elle kullanılabilir. */
  strictSideEffects?: boolean;
  /**
   * The occurrence a scheduler fired this run for (epoch ms), when one did — see @gnldev/scheduler.
   * Present only on the call that was handed it: a resume that does not pass it again has none.
   */
  scheduledFor?: number;
}

// ── P0.4 key builders (single source of truth for the new key shapes) ──────────
/**
 * What a journal that keeps owners hands back at a run's entry (structurally @gnldev/durable's
 * `RunLease`). A run can be deleted while a step of it is running — a person's erasure does not wait
 * for a step that holds no claim — and the step's output, written after the deletion, would bring back
 * what was deleted. So the engine asks `live()` before every step and `settle()` after the attempt's
 * last write: a run deleted meanwhile has what it wrote taken back, and the call throws instead of
 * returning.
 */
export interface WorkflowRunLease {
  live(): Promise<void>;
  /** `written`: this attempt wrote the run's ending, wait or pause (which also ended its hold on the run). */
  settle(written?: boolean): Promise<void>;
  /** Records the run's failure, thrown by this attempt, unless another call works on the run (its last call to leave does); whether it did (`taken`: another call has the run). */
  fail?(error: unknown, failedSteps?: readonly FailedStep[]): Promise<boolean | 'taken' | void>;
  /** Runs the attempt as part of the call that executes the run: a second call meanwhile is refused as busy. */
  within?<T>(work: () => Promise<T>): Promise<T>;
  /** The call this attempt is, said with the run's own writes, and what it throws once another call has taken the run over. */
  readonly by?: { readonly holdId: string };
  takenOver?(cause?: unknown): Error;
  /** Told after the call what was known when it began (structurally @gnldev/durable's `RunLease.ended`); never throws. */
  ended?(known: WorkflowKnownBefore): void;
}

/**
 * The run's entry, before its first write. A journal of @gnldev/durable that keeps owners (`beginRun`) admits it there
 * (its owner, the run-id gate, the erasure lease); any other object that carries the link births the run on the store
 * (a birth record of kind `workflow` for the caller's identity; a run that exists is entered as it is).
 */
async function beginRunOn(journal: JournalLike, runId: string, ctx: { identity?: WorkflowRunIdentity; from?: string; input?: unknown; resuming?: boolean; nested?: boolean; answers?: Record<string, unknown> }): Promise<WorkflowRunLease | undefined> {
  const begin = (journal as { beginRun?: unknown }).beginRun;
  if (typeof begin === 'function') {
    try {
      return ((await begin.call(journal, runId, ctx)) as WorkflowRunLease | void) ?? undefined;
    } catch (e) {
      // The entry's refusal of a canceled run, as this package's own error: what `run()` throws for every cancel.
      const x = e as { name?: unknown; runId?: unknown; reason?: unknown } | null;
      if (x?.name === 'RunCanceledError' && x.runId === runId) throw new RunCanceledError(runId, x.reason);
      throw e;
    }
  }
  const st = storeOf(journal, 'a workflow run');
  const id = ctx.identity;
  const caller = id?.kind === 'user' ? { kind: 'user', id: id.id, ...(id.orgId !== undefined ? { orgId: id.orgId } : {}) }
    : id?.kind === 'staff' ? { kind: 'staff', ...(id.orgId !== undefined ? { orgId: id.orgId } : {}) } : { kind: 'unknown' };
  const a = await st.workflow.beginRun({ runId, caller });
  // A run canceled before this call is not run: a nested workflow (`nested`) is part of a run already accepted, whose own
  // boundaries answer for the cancel.
  if (a.outcome === 'canceled' && ctx.nested !== true) throw new RunCanceledError(runId, a.reason);
  if (a.outcome === 'lost') throw new Error(`@gnldev/workflow: run '${runId.slice(0, 80)}' was begun by another caller at the same moment; nothing was written.`);
  if (ctx.nested === true) return undefined;
  const call = await st.calls.enter({ journal, runId, ...(ctx.answers ? { answers: ctx.answers } : {}) });
  return { live: async () => {}, fail: call.fail, within: call.within, takenOver: call.takenOver, ...(call.by ? { by: call.by } : {}), settle: (written) => call.leave(written === true) };
}

/**
 * The input a run's entry hands `beginRun`, or none. A workflow used as a step of another (`asStep`: a key prefix)
 * runs inside its parent's run, under the parent's id, on the previous step's output — a step, not a start, so it
 * brings no input of its own to that run (K-7b B36); a caller that already compared it (`inputCompared`) neither.
 */
const entryInput = (entry: WorkflowEntryCtx, input: unknown): { input?: unknown } =>
  entry.keyPrefix !== undefined || entry.inputCompared !== undefined ? {} : { input };

/** What an attempt learned of its run: what was known at its first boundary, and whether it wrote the run's ending, wait or pause. */
interface AttemptSeen { known: WorkflowKnownBefore; written: boolean; failed?: { readonly error: unknown; readonly steps: readonly FailedStep[] } }

/**
 * An attempt under its lease: settled after its last write, whichever way it ends — a deletion meanwhile wins over
 * the outcome. When it has settled, the lease's `ended` and the caller's (`inputCompared`) are told what was known
 * when the call began (they only word a warning with it, and never throw into the run).
 */
async function underLease<T>(lease: WorkflowRunLease | undefined, entry: WorkflowEntryCtx, attempt: () => Promise<T>, seen: AttemptSeen): Promise<T> {
  const tell = () => {
    const k = seen.known;
    try { lease?.ended?.(k); } catch { /* advice only */ }
    try { entry.inputCompared?.ended(k); } catch { /* advice only */ }
  };
  let out: T;
  try {
    out = await (lease?.within ? lease.within(attempt) : attempt());
  } catch (e) {
    tell();
    if (lease) await lease.settle(seen.written);
    throw e;
  }
  tell();
  if (lease) await lease.settle(seen.written);
  return out;
}

/**
 * Thrown by an operation that continues a workflow run (`cancelWorkflowRun`) on a run that does not
 * exist: nothing is written. Same name as @gnldev/durable's, so a door answers both alike.
 */
export class RunNotFoundError extends Error {
  readonly code = 'run_not_found' as const;
  constructor(readonly runId: string) {
    super(`@gnldev/workflow: run '${runId.slice(0, 80)}' does not exist — this operation continues a run and does not begin one.`);
    this.name = 'RunNotFoundError';
  }
}

/**
 * Thrown by `run()` — the door that returns the bare output — for a canceled run: at the first step boundary that finds
 * the run's cancel flag, before that step runs (a canceled run never runs another step, and is never started or resumed
 * again). Same name, code and fields as @gnldev/durable's, so a door answers both alike. `runResumable` answers the same
 * cancel with its `{ status: 'canceled' }` result instead.
 */
export class RunCanceledError extends Error {
  readonly code = 'run_canceled' as const;
  constructor(readonly runId: string, readonly reason?: unknown) {
    super(`run '${runId.slice(0, 80)}' was canceled${reason !== undefined ? ` (${typeof reason === 'string' ? reason : JSON.stringify(reason)})` : ''} — a canceled run never resumes; fork the completed prefix into a new runId (forkWorkflowRun) to continue the work`);
    this.name = 'RunCanceledError';
  }
}

/** The entry without the caller's `inputCompared`: its own business with this entry, which no step's context and no journal carries (K-7b B59). */
function ownEntry(entry: WorkflowEntryCtx): Omit<WorkflowEntryCtx, 'inputCompared'> {
  if (entry.inputCompared === undefined) return entry;
  const { inputCompared: _own, ...rest } = entry;
  return rest;
}

/** A run started without an identity is `unknown` — never staff by omission. */
function withIdentity(entry: WorkflowEntryCtx): StepCtx {
  const rest = ownEntry(entry);
  return rest.identity ? (rest as StepCtx) : { ...rest, identity: { kind: 'unknown', runId: rest.runId } };
}

/**
 * Whether the entry's caller writes the run's ending itself: the door (@gnldev/durable's `runWorkflow`, the one caller
 * that compares the input, `inputCompared`) ends the run it runs with its own ending package (`completeRunOnStore`,
 * `failRunOnStore`), which writes the run's status with it, in one transaction: the workflow writes neither. A cancel that
 * lands before that ending is found by it.
 */
const callerEnds = (entry: WorkflowEntryCtx): boolean => entry.inputCompared !== undefined;

/**
 * A run's ENDING `failed`, when its attempt threw: the store writes it with the error and its counts when the error is
 * the run's failure (the rule every run kind ends by), and nothing for any other (a cancel, an erasure, a refusal). A
 * workflow nested under another run's id (`keyPrefix`) is a step of that run, not its ending; an attempt whose right to
 * run was revoked leaves the run to whoever holds it now; a run whose caller ends it (`callerEnds`) is ended there. The
 * attempt's own error is what the caller gets, whatever the write answers; but one whose run another call took over is told that.
 */
async function failedOn(entry: WorkflowEntryCtx, e: unknown, lease: WorkflowRunLease | undefined, seen: AttemptSeen): Promise<unknown> {
  if (entry.keyPrefix !== undefined || callerEnds(entry) || (e as { name?: unknown } | null)?.name === 'ExecutionRevokedError') return e;
  try {
    const steps = failedStepsIn(seen, e);
    if (lease?.fail) {
      const wrote = await lease.fail(e, steps);
      if (wrote === 'taken' && lease.takenOver) return lease.takenOver(e);
      if (wrote === true) seen.written = true;
    }
    else await storeOf(entry.journal, 'a workflow run').workflow.failRun({ runId: entry.runId, error: e, ...(steps ? { failedSteps: steps } : {}) });
  } catch { /* the attempt's own error stands */ }
  return e;
}
/** The steps that failed with the error this attempt ends with. */
const failedStepsIn = (seen: AttemptSeen, e: unknown): readonly FailedStep[] | undefined => (seen.failed && seen.failed.error === e ? seen.failed.steps : undefined);
/** The error a call of the run throws, as it leaves the engine: which steps failed goes with it, to the caller that ends the run too. */
function leaving(entry: WorkflowEntryCtx, e: unknown, seen: AttemptSeen): unknown {
  const steps = failedStepsIn(seen, e);
  if (steps) try { entry.inputCompared?.failed?.(steps); } catch { /* the error stands */ }
  return tellFailed(e, entry.runId, steps);
}

/**
 * The run's ending after its last step, as the store wrote it: `completeRun` answers false both for a canceled run (a
 * cancel that landed during the last step: the store writes the status `canceled` there, no next step) and for a run
 * that is not a workflow run's row; the status tells them apart. Canceled: what the door says, the status's own words
 * (its step, absent at this boundary, and its reason — the run's `cancel_reason`, `"signal"` when it has none, as at
 * every boundary). Completed, or the store could not answer (best-effort, as the write): undefined.
 */
async function endingAfterLastStep(st: WorkflowStore, runId: string, seen: AttemptSeen, write: () => Promise<boolean>): Promise<{ stepId?: string; reason: unknown } | undefined> {
  let done: boolean;
  try { done = await write(); } catch { return undefined; /* the run's own result stands */ }
  if (done) { seen.written = true; return undefined; }
  let s: StoredRunStatus | undefined;
  try { s = await st.workflow.readStatus({ runId }); } catch { return undefined; }
  if (s?.status !== 'canceled') return undefined;
  seen.written = true;
  return { ...(s.stepId !== undefined ? { stepId: s.stepId } : {}), reason: s.reason ?? 'signal' };
}

/** An abort reason that ends an execution's right to run without canceling the run (@gnldev/durable execution-grant.ts, read by name). */
function revokedNotCanceled(reason: unknown): boolean {
  const r = reason as { name?: unknown; why?: unknown } | null | undefined;
  return !!r && typeof r === 'object' && r.name === 'ExecutionRevokedError' && r.why !== 'canceled';
}

export interface Step<I = any, O = any> {
  id: string;
  run(input: I, ctx: StepCtx): Promise<O>;
  /** FAZ-1 (optional): side-effect durability contract — see `StepDurability` and `step()`'s 3rd arg. */
  durability?: StepDurability<I, O>;
}

/**
 * FAZ-1 — durability contract for a step whose body fires a NON-IDEMPOTENT external effect (an HTTP
 * POST, a charge, an email). Without it, the engine journals the step AFTER it runs — a crash between
 * the effect and the journal write leaves no record, and the resume re-fires the effect (the classic
 * crash-window duplicate). With `sideEffect: true` the engine writes a WRITE-AHEAD CLAIM
 * (`<stepKey>:_claim`) before executing, so a resume can TELL "never started" from "died mid-flight":
 *   Claim absent            → never started, run normally.
 *   Output present          → completed, replay (unchanged).
 *   Claim live (< ttl)      → another worker / a very recent attempt is in flight → StepRetryBlockedError.
 *   The body THREW, or the claim is stale (the process died) → IN DOUBT: the effect may or may not have happened. In order:
 *     the body threw `StepDidNotRunError` → an ordinary failure; `recover` is asked: done → that is the step's output, not
 *     done → an ordinary failure, or the body runs; no `recover`, or it threw or answered nonsense → the engine never
 *     guesses: THE RUN WAITS for a person's answer (`suspended`, waitId `outcome:<stepKey>`, reason kind `outcome`), given by
 *     `resolveWorkflowStep`. No attempt of a `retry` is spent on it and no fallback stands in for it.
 * A step WITHOUT `sideEffect` keeps today's path byte-for-byte (no claim key is ever written).
 */
export interface StepDurability<I = any, O = any> {
  /** Declare the step's body non-idempotent → the write-ahead claim protocol above activates. */
  sideEffect?: boolean;
  /**
   * Crash-window resolver: consult the EXTERNAL system ("does a payment with this idempotencyKey
   * exist?") and report. `{done: true, output}` → the effect landed; `output` is journaled as the
   * step's record and the body is NOT re-run. `{done: false}` → the effect never landed; the claim is
   * taken over (CAS) and the body runs for real. Any other shape is rejected loudly (same shape
   * discipline as @gnldev/durable's recover — a malformed recovery must not masquerade as an output).
   */
  recover?(input: I, opts: { idempotencyKey: string }): Promise<{ done: true; output: O } | { done: false }>;
  /**
   * How long a claim with no output record is presumed IN-FLIGHT before a resume treats it as a
   * crash (default 60s). It is renewed every third of that while the body runs, so a body may last longer than it: what it
   * bounds is how long the engine waits after the process died before it asks what happened. It must be longer than the
   * longest time the process can be stopped (a blocked event loop, a frozen machine): a claim not renewed for that long
   * reads as a crash.
   */
  claimTtlMs?: number;
}

const DEFAULT_CLAIM_TTL_MS = 60_000;

/**
 * A step of the run is HELD by another live attempt: its side-effect claim is younger than its life (an attempt whose process
 * died a moment ago looks the same until then). Nothing ran and nothing was written; it clears by itself, so call the run
 * again after `claimTtlMs - ageMs`. It says nothing about the run, which is not failed by it.
 * `detail.key` is the step's idempotency key (`<runId>:wf:<keyPrefix><stepId>`); `detail.stepKey` its stored key.
 */
export class StepRetryBlockedError extends Error {
  constructor(
    stepId: string,
    public readonly detail: { key: string; runId: string; stepId: string; stepKey: string; state: 'in-flight'; ageMs?: number; claimTtlMs?: number },
  ) {
    super(`@gnldev/workflow: step '${stepId}' has a live side-effect claim (age ${detail.ageMs ?? '?'}ms < ttl ${detail.claimTtlMs ?? '?'}ms) — another worker may be running it; retry after the TTL.`);
    this.name = 'StepRetryBlockedError';
  }
}

/**
 * Thrown BY A STEP that knows its effect did not happen: the connection was refused, the input was rejected before anything was
 * sent. A `sideEffect` step that throws it has failed like any other step, instead of leaving a question: `retry` may run it
 * again, a fallback may stand in for it. Throw it only when nothing of the step's effect can have happened. Read off the error
 * the step throws itself, never off its `cause`; a tool's `ToolDidNotRunError` says it about the tool, not about the step. It speaks
 * for the step that MAKES it, so make it where you throw it: one that comes out of another run the step called is that run's word.
 */
export class StepDidNotRunError extends Error {
  constructor(message = 'the step did nothing', opts?: { cause?: unknown }) {
    super(message, opts?.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'StepDidNotRunError';
    const body = bodies().getStore();
    if (body !== undefined) Object.defineProperty(this, MADE_IN, { value: body, enumerable: false });
  }
}

/**
 * A step. AN UNMARKED STEP MAY RUN MORE THAN ONCE (a crash inside it, a new start of a failed run): mark one that sends, charges or
 * writes somewhere else with `{ sideEffect: true }`, and give it a `recover()` (`StepDurability`).
 */
export function step<I = any, O = any>(
  id: string,
  run: (input: I, ctx: StepCtx) => Promise<O>,
  opts?: StepDurability<I, O>,
): Step<I, O> {
  refuseUnknownNames('step', opts, STEP_OPTS_NAMES);
  return opts ? { id, run, durability: opts } : { id, run };
}

// ── The step record ────────────────────────────────────────────────────────────────────────────
// A step's record is its output, stored as-is in its row's `payload` — with two exceptions:
//
//   • `undefined`, which a stored JSON value cannot hold: written as `{ __gnlStepRecord: 'void' }`, so a `void`
//     step (send an email, write a row) reads back as completed and is not run again on resume.
//   • an output that itself carries the reserved key. It is written wrapped,
//     `{ __gnlStepRecord: 'value', value: <output> }`, so no output a step can return reads back as
//     anything but itself.
//
// The same pair lives in @gnldev/durable (`decodeStepRecord`), which is what Studio and the durable registry read
// step records with; durable's test suite runs a table of outputs through THIS writer and THAT reader
// (step-record-parity.test.ts), so the two cannot drift apart unnoticed.
const STEP_RECORD_KEY = '__gnlStepRecord' as const;
const VOID_RECORD = { [STEP_RECORD_KEY]: 'void' } as const;

function hasOwn(v: unknown, k: string): boolean {
  return !!v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, k);
}

/** The value written for a step output: `undefined` → the void record; a value carrying the key → wrapped. */
function toStepRecord(out: unknown): unknown {
  if (out === undefined) return VOID_RECORD;
  return hasOwn(out, STEP_RECORD_KEY) ? { [STEP_RECORD_KEY]: 'value', value: out } : out;
}

/** The output a stored record stands for (the inverse of `toStepRecord`; a plain value is itself). */
function fromStepRecord(v: unknown): unknown {
  if (!hasOwn(v, STEP_RECORD_KEY)) return v;
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r);
  if (r[STEP_RECORD_KEY] === 'void' && keys.length === 1) return undefined;
  if (r[STEP_RECORD_KEY] === 'value' && keys.length === 2 && 'value' in r) return r.value;
  return v;
}

/**
 * True for the record that stands for a step that completed with `undefined`. Exported so a reader
 * outside the engine (an inspector, a UI) can show it as `undefined` rather than as the record. No
 * output a step returns is ever stored in this shape (see `toStepRecord`).
 */
export function isVoidStepRecord(v: unknown): boolean {
  return hasOwn(v, STEP_RECORD_KEY) && (v as Record<string, unknown>)[STEP_RECORD_KEY] === 'void' && Object.keys(v as object).length === 1;
}

/** A step's completion, told apart from its value: `undefined` = no output recorded; `{ output }` = completed. */
function recordOf(row: StepRow | undefined): { output: unknown } | undefined {
  return row?.output ? { output: fromStepRecord(row.output.value) } : undefined;
}

/**
 * THE STEP'S OUTPUT, ONE PUBLISHED READ: the output of the step stored under `stepKey` in run `runId`, as the step
 * returned it. `stepKey` is the step's stored key exactly (`wf:<keyPrefix><stepId>`, with any nested, parallel or
 * branch part: the value `StepRetryBlockedError`'s `detail.stepKey` carries). The shape tells the two answers apart:
 * `undefined` when no output is recorded (no such step, or a step not yet run), `{ output }` when one is (`output` is
 * `undefined` for a step that completed with `undefined`).
 */
export async function readWorkflowStepOutput(journal: JournalLike, runId: string, stepKey: string): Promise<{ output: unknown } | undefined> {
  return recordOf(await storeOf(journal, 'readWorkflowStepOutput').workflow.readStep({ runId, stepKey }));
}

/** The developer's verdict on a step blocked `unresolved`: the effect landed (with its output), or it never fired. */
export type StepVerdict = { kind: 'landed'; output: unknown } | { kind: 'never-fired' };

/**
 * THE ANSWER to a side-effect step in doubt (a run suspended with reason kind `outcome`, whose `stepKey` names it): after
 * checking the external system, record what happened. `{ kind: 'landed', output }`: the output is recorded as the step's, and
 * the next step reads it, so it must be given (`null` for a step that returns nothing). `{ kind: 'never-fired' }`: the claim is
 * released, the step's `retry` attempts start over, and the step runs again. Then call the run again to go on; a run that has
 * failed keeps the answer for its next start, and one still at work finds it itself. `true` when the verdict was written; `false`,
 * writing nothing, when the step is not in doubt (it completed, its body may still run, or it does not exist).
 */
export async function resolveWorkflowStep(
  journal: JournalLike,
  detail: { runId: string; stepKey: string; claimTtlMs?: number },
  verdict: StepVerdict,
): Promise<boolean> {
  refuseUnknownNames('resolveWorkflowStep', detail, RESOLVE_STEP_DETAIL_NAMES);
  if (verdict.kind === 'landed' && verdict.output === undefined) {
    throw new TypeError(`@gnldev/workflow: resolveWorkflowStep('${detail.stepKey}'): { kind: 'landed' } needs the step's output, which the next step reads. Pass \`output: null\` if it returns nothing.`);
  }
  const st = storeOf(journal, 'resolveWorkflowStep');
  return st.workflow.resolveStep({
    runId: detail.runId, stepKey: detail.stepKey, claimTtlMs: detail.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS,
    verdict: verdict.kind === 'landed' ? { kind: 'landed', output: toStepRecord(verdict.output) } : { kind: 'never-fired' },
  });
}

/**
 * Records `out` first-writer-wins and returns the output that won. The loser of a race DISCARDS its
 * own result and returns the winner's (single source of truth across workers).
 */
async function recordStepOutput(st: WorkflowStore, ref: StepRef, out: unknown): Promise<unknown> {
  const a = await st.workflow.writeStepOutput({ ...ref, output: toStepRecord(out) });
  if (a.outcome === 'written') return out;
  if (a.outcome === 'lost') return fromStepRecord(a.output);
  throw new RunNotFoundError(ref.runId);
}

// ── How a body ended, as a VALUE ────────────────────────────────────────────────────────────────

/**
 * HOW A STEP, OR ITS BODY, ENDED. The engine passes it on as a value, never as a mark on the error or a table keyed by it: two
 * steps, or two runs, may throw one and the same object (`signal.reason`, a module constant), and what was learned of one of
 * them read as the other's (a payment nobody knew the end of was run again). A caller's error is never written to.
 */
type Ended<O = any> = { readonly output: O } | Threw;
interface Threw {
  readonly error: unknown;
  /** The steps that failed with it, in written order (absent: the step that carries this answer is the one). */
  readonly steps?: readonly FailedStep[];
  /**
   * What is known of the effect of THIS attempt of THIS body, for the side-effect claim directly around it: it did not happen
   * (the step said so, or `recover()`), or `recover()` was asked and failed. Absent: nothing is known.
   */
  readonly effect?: 'did-not-happen' | { readonly recoverFailed: { readonly error: unknown } };
  /** It waits, to be run again: the body threw it so (`suspendWorkflow`), or a step of this run inside it waits. Not a wait of ANOTHER run it met on its way. */
  readonly waits?: true;
}

/** The bodies the engine makes itself (`parallel`, `retry`, `asStep`, ...): asked for how they ended, where a caller's `run` only throws. */
const OWN_BODIES = new WeakMap<Function, (input: any, ctx: StepCtx) => Promise<Ended>>();
function ownBody<I, O>(end: (input: I, ctx: StepCtx) => Promise<Ended<O>>): (input: I, ctx: StepCtx) => Promise<O> {
  const run = async (input: I, ctx: StepCtx): Promise<O> => {
    const r = await bodies().run({}, () => end(input, ctx)); // called by a body: what the engine runs here is not that body
    if ('output' in r) return r.output;
    throw tellFailed(r.error, ctx.runId, r.steps);
  };
  OWN_BODIES.set(run, end);
  return run;
}

/** The call that executes the run, for its steps: on the context under a symbol of the engine's own, so a nested workflow's steps have it too. */
interface CallHere { readonly runId: string; readonly by: By; takenOver(cause?: unknown): Error }
const CALL = Symbol('@gnldev/workflow.call');
/** (A context a step spread into ANOTHER run carries the call of this one: not that run's.) */
function callOf(ctx: StepCtx): CallHere | undefined {
  const c = (ctx as unknown as Record<symbol, CallHere | undefined>)[CALL];
  return c?.runId === ctx.runId ? c : undefined;
}

/** What one attempt of one caller-written body met: the errors of the workflow steps and runs it started itself. */
interface BodyScope { readonly met?: Map<unknown, { readonly runId: string; readonly steps?: readonly FailedStep[] }> }
/**
 * The body at work: ONE context with @gnldev/durable's tools (its body-scope.ts says what for), reached by its registered symbol, so a tool
 * inside a step and a step inside a tool each have their own.
 */
/** Made when it is first asked for: loading this file changes nothing. */
const bodies = (): AsyncLocalStorage<BodyScope> => ((globalThis as unknown as Record<symbol, AsyncLocalStorage<BodyScope> | undefined>)[Symbol.for('@gnldev/durable.bodies')] ??= new AsyncLocalStorage<BodyScope>());
/** The body an error of this package's own kind was made in. */
const MADE_IN = Symbol.for('@gnldev/durable.madeIn');

/** The steps a workflow call's error stands for, for `failedStepsOf`: written beside the error, as it leaves the engine. */
const TOLD_FAILED = new WeakMap<object, readonly FailedStep[]>();
/** An error leaves the engine for code it did not write: the caller may ask which steps failed, and the body that made the call knows where it came from. */
function tellFailed(error: unknown, runId: string, steps: readonly FailedStep[] | undefined): unknown {
  if (typeof error === 'object' && error !== null) { if (steps) TOLD_FAILED.set(error, steps); else TOLD_FAILED.delete(error); }
  bodies().getStore()?.met?.set(error, { runId, ...(steps ? { steps } : {}) });
  return error;
}

/** An error whose own fields cannot be read (a getter that throws) stands for what reading it threw: everything after reads it. */
function legible(error: unknown): unknown {
  try {
    const x = error as { name?: unknown; message?: unknown; cause?: unknown; detail?: unknown } | null | undefined;
    void x?.name; void x?.detail; void x?.cause; void String(x?.message ?? error); void (error instanceof Error);
    return error;
  } catch (thrown) {
    try { void String((thrown as Error).message); return thrown; } catch { return new Error('@gnldev/workflow: a step threw a value that cannot be read.'); }
  }
}

/**
 * ONE ATTEMPT OF A STEP'S BODY. `waits`, and that the step says it did nothing, are read off what the body itself threw: a wait or a
 * `StepDidNotRunError` that came to it out of another step or run it had started speaks for that one, not for this body.
 */
async function endBody(s: Step, input: any, ctx: StepCtx): Promise<Ended> {
  const own = OWN_BODIES.get(s.run);
  if (own) { try { return await own(input, ctx); } catch (error) { return { error: legible(error) }; } }
  const met = new Map<unknown, { readonly runId: string; readonly steps?: readonly FailedStep[] }>();
  const scope: BodyScope = { met };
  let stopped: { readonly error: unknown } | undefined;
  try {
    // A call the body makes on its own run is refused while it is at work; a timer it leaves behind is a caller like any other.
    const { calls } = storeOf(ctx.journal, 'a workflow step');
    return { output: await bodies().run(scope, () => calls.insideStep({ journal: ctx.journal, runId: ctx.runId }, async () => {
      // THE RUN'S OWN SIGNAL IS READ LAST, with nothing awaited between it and the body: every body of every step starts here.
      const e = abortedAs(ctx);
      if (e !== undefined) { stopped = { error: e }; throw e; }
      return s.run(input, ctx);
    })) };
  } catch (thrown) {
    if (stopped) return { error: stopped.error, effect: 'did-not-happen' };
    const error = legible(thrown);
    const from = met.get(error);
    const steps = from?.runId === ctx.runId ? from.steps : undefined;
    if (error instanceof WorkflowSuspended) return { error, ...(from === undefined || from.runId === ctx.runId ? { waits: true } : {}) };
    return { error, ...(steps ? { steps } : {}), ...(didNotRun(error, scope) ? { effect: 'did-not-happen' } : {}) };
  }
}

// Runs a step exactly-once: if its output is recorded, returns it (replay); otherwise runs it and records it
// first-wins. How it ended is the answer: it throws nothing.
// `shownId`: the id the workflow's author gave a parallel leg or a branch arm, whose record's id is scoped; its failure is named by it.
async function endStep(s: Step & { shownId?: string }, input: any, ctx: StepCtx): Promise<Ended> {
  let begun = false;
  let r: Threw;
  const stepKey = stepKeyOf(ctx.keyPrefix, s.id);
  try {
    const st = storeOf(ctx.journal, 'a workflow step');
    const ref: StepRef = { runId: ctx.runId, stepKey };
    const call = callOf(ctx);
    const at = await st.workflow.enterStep({ ...ref, ...call?.by });
    const cached = recordOf(at.step);
    if (cached) return cached;
    // A CANCEL REACHES EVERY STEP: a parallel leg, a nested workflow's step, a loop round, a foreach item, a fallback. One read
    // tells the row and the cancel, so it costs a healthy step nothing.
    if (at.canceled) throw new RunCanceledError(ctx.runId, at.canceled.reason ?? 'signal');
    if (at.taken && call) throw call.takenOver(); // another call has the run: no further body starts here
    stopWhenAborted(ctx);
    begun = true;
    // FAZ-1: the step's key, under its run, doubles as its idempotencyKey — injected into ctx so the step body can hand
    // it to external APIs (see StepCtx.idempotencyKey).
    const ctx2: StepCtx = { ...ctx, idempotencyKey: `${ctx.runId}:${ref.stepKey}` };
    if (s.durability?.sideEffect) {
      const x = await endSideEffectStep(st, s, s.durability, input, ctx2, ref);
      if ('output' in x) return x;
      r = x;
    } else {
      const x = await endBody(s, input, ctx2);
      if ('output' in x) return { output: await recordStepOutput(st, ref, x.output) };
      r = { ...x, error: outcomeWaitOf(x.error, s.id) ?? x.error };
    }
  } catch (error) { r = { error: legible(error) }; }
  // (What is known of the effect was for the step's own claim, and ends with it.)
  const steps = begun && endingOf(r.error, ctx.runId) === 'failed' ? r.steps ?? [failedStep(r.error, stepKey, s.shownId ?? s.id)] : undefined;
  return { error: r.error, ...(steps ? { steps } : {}), ...(r.error instanceof WorkflowSuspended ? { waits: true as const } : {}) };
}

/** The signals `runResumable` was given: the ones the engine itself obeys (a signal a caller only put on its context is its steps' business). */
const ENGINE_SIGNALS = new WeakSet<AbortSignal>();
/** Stops before a new body when the run's own signal is aborted: a cancel, or this attempt's right to run ended. */
function stopWhenAborted(ctx: StepCtx): void {
  const e = abortedAs(ctx);
  if (e !== undefined) throw e;
}
function abortedAs(ctx: StepCtx): unknown {
  const signal = ctx.signal;
  if (!signal?.aborted || !ENGINE_SIGNALS.has(signal)) return undefined;
  return revokedNotCanceled(signal.reason) ? signal.reason : new RunCanceledError(ctx.runId, 'signal');
}

// ── How a step ended, and the ONE verdict of steps that ran together ────────────────────────────

/** One step that failed: its id as the workflow names it, its stored key, and its error. */
export interface FailedStep { readonly stepId: string; readonly stepKey: string; readonly name?: string; readonly message: string }

/** More than a record keeps (2000 characters): the store masks the text before it cuts it, and a secret cut here would not be known for one. */
const STEP_MESSAGE_MAX = 20_000;
function failedStep(e: unknown, stepKey: string, stepId: string): FailedStep {
  const name = (e as { name?: unknown } | null | undefined)?.name;
  return { stepId, stepKey, ...(typeof name === 'string' ? { name } : {}), message: String((e as { message?: unknown } | null | undefined)?.message ?? e).slice(0, STEP_MESSAGE_MAX) };
}

/**
 * Every step that failed, off the error a workflow call threw: one, or, when steps of a `parallel` failed together, all of
 * them in the order the workflow writes them (the error thrown is the first one's own). The run's status keeps the same
 * list (`WorkflowRunStatus.failedSteps`). Empty for an error no step threw. One error object that several calls threw answers for
 * the last of them; each run's own status does not mix them.
 */
export function failedStepsOf(error: unknown): readonly FailedStep[] {
  return (typeof error === 'object' && error !== null ? TOLD_FAILED.get(error) : undefined) ?? [];
}

/** How a step's error ends its run, in the order a verdict is taken: the first of these that any step ended with is the run's. */
const ENDINGS = ['no-right', 'canceled', 'held', 'failed', 'waits'] as const;
type StepEnding = (typeof ENDINGS)[number];
/** Errors that say this attempt may write nothing about the run (@gnldev/durable's, read by name). */
const NO_RIGHT = new Set(['ExecutionRevokedError', 'RunErasedError', 'RunDrainedError', 'LivenessUnavailableError']);
function endingOf(e: unknown, runId: string): StepEnding {
  if (e instanceof WorkflowSuspended) return 'waits';
  const x = e as { name?: unknown; runId?: unknown; atLockAcquisition?: unknown; detail?: { state?: unknown; runId?: unknown } } | null | undefined;
  if (typeof x?.name !== 'string') return 'failed';
  // Another run's deletion or cancel is this step not having done its work: a failure.
  if (NO_RIGHT.has(x.name)) return x.runId === undefined || x.runId === runId ? 'no-right' : 'failed';
  if (x.name === 'RunCanceledError') return x.runId === runId ? 'canceled' : 'failed';
  if (x.name === 'StepRetryBlockedError' && x.detail?.state === 'in-flight' && x.detail.runId === runId) return 'held';
  // Another call executes THIS run (it took it over, or was there first): nothing is written over it.
  if (x.name === 'RunBusyError' && x.runId === runId && x.atLockAcquisition === true) return 'held';
  return 'failed';
}

/**
 * STEPS THAT RUN TOGETHER GIVE ONE VERDICT, WHEN THE LAST OF THEM HAS STOPPED. None is cut off because another ended: each runs
 * to its own end and its result is kept, so the verdict is the same whatever order they end in, and nothing of the run is
 * still at work when it is given (a run read `failed` or `suspended` while a step worked was started again beside it, and the
 * step ran twice). The verdict is the first of `ENDINGS` any of them ended with; within it, the first in written order. Every
 * failure is told with the error (`failedStepsOf`), and every wait on the one thrown (`WorkflowSuspended.waits`). A failure is
 * told at once, in the log, while the others still work.
 */
async function endTogether<T>(st: WorkflowStore, ctx: StepCtx, legs: readonly { id: string; end(): Promise<Ended<T>> }[]): Promise<Ended<T[]>> {
  const working = new Set(legs.map((l) => l.id));
  const ended = await Promise.all(legs.map(async (leg) => {
    const r = await leg.end();
    working.delete(leg.id);
    if ('output' in r) return r;
    const ending = endingOf(r.error, ctx.runId);
    if (ending === 'failed' && working.size > 0) await st.calls.stepFailed({ runId: ctx.runId, stepId: leg.id, error: r.error, working: [...working] }).catch(() => undefined);
    return { ...r, ending };
  }));
  const bad = ended.flatMap((x) => ('error' in x ? [x] : []));
  if (bad.length === 0) return { output: ended.map((x) => (x as { output: T }).output) };
  const verdict = ENDINGS.find((k) => bad.some((x) => x.ending === k))!;
  const said = bad.filter((x) => x.ending === verdict);
  const error = said[0]!.error;
  if (verdict === 'failed') return { error, steps: said.flatMap((x) => x.steps ?? []) };
  if (verdict === 'waits' && said.length > 1) {
    const seen = new Set<string>();
    const waits = said.flatMap((x) => (x.error as WorkflowSuspended).waits).filter((w) => !seen.has(w.waitId) && seen.add(w.waitId));
    return { error: new WorkflowSuspended(waits[0]!.waitId, waits[0]!.reason, { waits, cause: said.map((x) => (x.error as { cause?: unknown }).cause).find((c) => c !== undefined) }), waits: true };
  }
  return { error, ...(verdict === 'waits' ? { waits: true } : {}) };
}

/** An interval no timer can hold (Node fires one above 2^31-1 at once) is cut to the longest it can. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * THE CLAIM LIVES AS LONG AS ITS BODY: renewed every third of its life while the body runs, so neither another call nor a
 * person's verdict takes a body that is still at work for one that was cut off. A body shorter than that costs nothing.
 * `stop` ends it and answers the claim's start as it stands now (what a stamp of this claim must name).
 */
function keepClaim(st: WorkflowStore, ref: StepRef, ttlMs: number, mine: unknown): KeptClaim | undefined {
  if (mine === undefined) return undefined;
  let held = mine;
  let asking: Promise<void> | undefined;
  const timer = setInterval(() => {
    asking ??= st.workflow.renewStep({ ...ref, mine: held }).then(
      (at) => { if (at === undefined) clearInterval(timer); else held = at; }, // no longer ours: nothing to keep
      () => { /* asked again at the next turn; the life has two more thirds */ },
    ).finally(() => { asking = undefined; });
  }, Math.min(Math.max(1, Math.floor(ttlMs / 3)), LONGEST_TIMER_MS));
  (timer as { unref?: () => void }).unref?.();
  /** Asks with the claim's start as it stands: no renewal moves it meanwhile. */
  const alone = async <T>(ask: (mine: unknown) => Promise<T>): Promise<T> => {
    while (asking) await asking;
    const answer = ask(held);
    asking = answer.then(() => undefined, () => undefined).finally(() => { asking = undefined; });
    return answer;
  };
  return {
    alone,
    enter: (by) => alone(async (now) => {
      const at = await st.workflow.enterStep({ ...ref, ...by, mine: now });
      // A CLAIM ITS TIMER DID NOT KEEP (the process was frozen) may be adopted from one moment to the next: renewed before a body
      // starts under it, or lost. A claim that was kept is younger, and costs nothing here.
      if (at.canceled || at.taken || at.moved || !at.step || at.step.ageMs < ttlMs / 2) return at;
      const renewed = await st.workflow.renewStep({ ...ref, mine: now });
      if (renewed === undefined) return { ...at, moved: true };
      held = renewed;
      return at;
    }),
    stop: async () => { clearInterval(timer); while (asking) await asking; return held; },
  };
}
interface KeptClaim {
  alone<T>(ask: (mine: unknown) => Promise<T>): Promise<T>;
  /** The step's entry once more, while it is claimed: the row, the cancel, the call on the run, and whether the claim is still this one. */
  enter(by: By | undefined): Promise<StepAt>;
  /** Ends it, and answers the claim's start as it stands now. */
  stop(): Promise<unknown>;
}
/** The claim a side-effect step's body runs under, by the context made for that one step: `retry` asks for it before each new attempt. */
const CLAIMS = new WeakMap<StepCtx, KeptClaim>();

/** Why a step's next body may not start, as the error its call ends with; nothing when it may. */
function refusalOf(ctx: StepCtx, ref: StepRef, stepId: string, why: 'canceled' | 'taken' | 'moved' | undefined, reason?: unknown): unknown {
  if (why === 'canceled') return new RunCanceledError(ref.runId, reason ?? 'signal');
  if (why === 'taken') return callOf(ctx)!.takenOver();
  // The run is still this call's, its claim on the step is not (a person answered for it, or a caller that holds no run took it).
  if (why === 'moved') return new StepRetryBlockedError(stepId, { key: ctx.idempotencyKey ?? `${ref.runId}:${ref.stepKey}`, runId: ref.runId, stepId, stepKey: ref.stepKey, state: 'in-flight' });
  return undefined;
}

function assertRecoverShape(r: unknown, stepId: string): asserts r is { done: true; output: unknown } | { done: false } {
  const v = r as { done?: unknown } | null | undefined;
  const ok = !!v && typeof v === 'object' && (v.done === true ? 'output' in v : v.done === false);
  if (!ok) {
    throw new Error(
      `@gnldev/workflow: recover('${stepId}') must return {done:true, output} or {done:false} — got ${JSON.stringify(r)?.slice(0, 120)}. A malformed recovery must not masquerade as a step output.`,
    );
  }
}

// FAZ-1 — the side-effect path: the claim BEFORE the body, so the effect can never fire without a trace. Protocol
// details on StepDurability's JSDoc; the claim is the step's own row on the store (`running`, its start on the store's
// clock), and its adoption one compare-and-set on what the claim saw.
async function endSideEffectStep(
  st: WorkflowStore,
  s: Step & { shownId?: string },
  d: StepDurability,
  input: any,
  ctx: StepCtx,
  ref: StepRef,
): Promise<Ended> {
  if (ctx.strictSideEffects && typeof d.recover !== 'function') {
    // The critical preset's runtime net (K6): build()-time scanning cannot see a parallel leg's or a
    // nested child's declaration — this point CAN, because every path funnels through endStep.
    throw new Error(
      `@gnldev/workflow: strictSideEffects — step '${s.id}' declares sideEffect without recover(); the crash window must be answered (give recover(), or run without the critical policy).`,
    );
  }
  const ttl = d.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  const key = ctx.idempotencyKey ?? `${ref.runId}:${ref.stepKey}`;
  const blocked = (info: { ageMs?: number; claimTtlMs?: number }) =>
    new StepRetryBlockedError(s.id, { key, runId: ref.runId, stepId: s.id, stepKey: ref.stepKey, state: 'in-flight', ...info });
  /** THE WAIT for a person's answer: did it happen? The step's own error stays the reason's; a `recover()` that failed is told beside it. */
  const inDoubt = async (threw: { error: unknown } | undefined, recoverFailed?: { error: unknown }): Promise<WorkflowSuspended> => {
    const waitId = `outcome:${ref.stepKey}`;
    // Asked again (the run was started with no answer): the reason keeps what the step said when it happened.
    const before = threw ? undefined : await st.workflow.readStatus({ runId: ref.runId }).catch(() => undefined);
    const said = (before?.waits?.find((w) => w.waitId === waitId) ?? (before?.waitId === waitId ? before : undefined))?.reason as Record<string, unknown> | undefined;
    const { recoverError: _was, ...kept } = said?.kind === 'outcome' ? said : { message: 'An earlier attempt of the step did not report how it ended.' } as Record<string, unknown>;
    if (threw) await st.calls.stepFailed({ runId: ref.runId, stepId: s.shownId ?? s.id, error: threw.error, working: [], inDoubt: true }).catch(() => undefined);
    const failed = threw ? failedStep(threw.error, ref.stepKey, s.id) : undefined;
    return new WorkflowSuspended(waitId, {
      ...kept, kind: 'outcome', stepId: s.shownId ?? s.id, stepKey: ref.stepKey, idempotencyKey: key,
      ...(failed ? { message: failed.message, ...(failed.name !== undefined ? { errorName: failed.name } : {}) } : {}),
      ...(recoverFailed ? { recoverError: failedStep(recoverFailed.error, ref.stepKey, s.id).message } : {}),
    }, { cause: (threw ?? recoverFailed)?.error });
  };
  /** What `recover()` says; `failed` when it threw or answered in no known shape: then nobody knows yet. */
  const recovered = async (): Promise<{ done: true; output: unknown } | { done: false } | { failed: { error: unknown } }> => {
    try {
      const r = await d.recover!(input, { idempotencyKey: key });
      assertRecoverShape(r, s.id);
      return r;
    } catch (error) { return { failed: { error } }; }
  };
  /** Adopt the claim as seen (atomically — two resumes must not both run), then one last read for a sibling's output. */
  const adopt = async (seen: SeenClaim, ageMs?: number): Promise<{ output: unknown } | undefined> => {
    // The cancel is read with the adoption: `recover()` may have been at work since the step's entry read it.
    const a = await st.workflow.adoptStep({ ...ref, seen, claimTtlMs: ttl, ...callOf(ctx)?.by });
    if (a.outcome === 'canceled') throw new RunCanceledError(ref.runId, a.reason ?? 'signal');
    if (a.outcome === 'taken') throw callOf(ctx)!.takenOver();
    if (a.outcome !== 'adopted') throw blocked({ ...(ageMs !== undefined ? { ageMs } : {}), claimTtlMs: ttl });
    return own();
  };
  let mine: unknown;
  let canceled: RunCanceledError | undefined;
  /**
   * THE LAST READ BEFORE THE BODY, after the claim was written: its start, and once more the cancel and the call on the run. A process
   * frozen since its claim finds another call on the run here, and the claim on the row is then that call's: nothing is stamped on it.
   */
  const own = async (): Promise<{ output: unknown } | undefined> => {
    const at = await st.workflow.enterStep({ ...ref, ...callOf(ctx)?.by });
    if (at.step?.output) return { output: fromStepRecord(at.step.output.value) };
    if (at.taken && callOf(ctx)) throw at.canceled ? new RunCanceledError(ref.runId, at.canceled.reason ?? 'signal') : callOf(ctx)!.takenOver();
    if (at.canceled) canceled = new RunCanceledError(ref.runId, at.canceled.reason ?? 'signal'); // the claim is given back below
    mine = at.step?.claimStartedAt;
    return undefined;
  };

  const call = callOf(ctx);
  const c = await st.workflow.claimStep({ ...ref, claimTtlMs: ttl, ...call?.by });
  switch (c.outcome) {
    case 'claimed': {
      const landed = await own();
      if (landed) return landed;
      break;
    }
    case 'answered':
      return { output: fromStepRecord(c.output) }; // completed between the cache check and here
    case 'released': {
      // A clean suspend: re-running on resume is the step's documented contract (suspendWorkflow) — adopt and run.
      const landed = await adopt(c.seen);
      if (landed) return landed;
      break;
    }
    case 'in-flight':
      throw blocked({ ageMs: c.ageMs, claimTtlMs: ttl });
    case 'canceled':
      throw new RunCanceledError(ref.runId, c.reason ?? 'signal');
    case 'taken':
      throw call!.takenOver();
    case 'unresolved': {
      // IN DOUBT: a stale claim (process death) or a stamped `failed` attempt — the effect may or may not have happened.
      // Ask the external system first, then a person; never guess.
      if (!d.recover) throw await inDoubt(undefined);
      const r = await recovered();
      if ('failed' in r) throw await inDoubt(undefined, r.failed);
      if (r.done) return { output: await recordStepOutput(st, ref, r.output) };
      // The effect never landed → adopt the claim and execute; a sibling resume's recover({done:true}) writes the
      // OUTPUT without touching the claim, which the read after the adoption sees.
      const landed = await adopt(c.seen, c.ageMs);
      if (landed) return landed;
      break;
    }
    default:
      throw new RunNotFoundError(ref.runId);
  }
  const claim = keepClaim(st, ref, ttl, mine);
  if (claim) CLAIMS.set(ctx, claim);
  try {
    let r: Ended = canceled !== undefined ? { error: canceled, effect: 'did-not-happen' } : await endBody(s, input, ctx);
    if ('output' in r) {
      try { return { output: await recordStepOutput(st, ref, r.output) }; } catch (error) { r = { error: legible(error) }; } // the body ran: what it did is not on record
    }
    const { error, effect: told } = r;
    // WHAT IS KNOWN of the effect now that the body has thrown. `released`: safe to run again: the body threw to wait and be run
    // again, or the step, or `recover()`, says nothing happened. `failed`: nobody knows. WHATEVER ELSE A BODY THROWS IS A DOUBT,
    // a busy run or a step held elsewhere too: the body had started, and may have paid before it met them. (Only the claim above
    // says that this body did not start.)
    let release = r.waits === true || told === 'did-not-happen';
    let doubt: { recoverFailed?: { error: unknown } } | undefined;
    const ending = endingOf(error, ref.runId);
    // (A cancel, or this attempt's right to run ended, inside the body: nothing is asked now, and the claim stays in doubt.)
    if (!release && ending !== 'canceled' && ending !== 'no-right') {
      const at = typeof told === 'object' ? { failed: told.recoverFailed } : d.recover ? await recovered() : { failed: undefined };
      if ('failed' in at) doubt = at.failed ? { recoverFailed: at.failed } : {};
      else if (at.done) return { output: await recordStepOutput(st, ref, at.output) };
      else release = true;
    }
    // On THIS claim only — a takeover in between wins, and a stamp failure must never mask the step's own error.
    try {
      const held = await claim?.stop();
      if (held !== undefined) await st.workflow.stampStep({ ...ref, stamp: release ? 'released' : 'failed', mine: held });
    } catch {
      /* the step's own error wins */
    }
    return doubt ? { error: await inDoubt({ error }, doubt.recoverFailed) } : r;
  } finally {
    void claim?.stop();
  }
}

/**
 * The step says it itself, on the error it threw (never on a `cause`: that one speaks for something the step called), and it is the
 * step's OWN word: made in this attempt of its body. One made anywhere else (a module constant, an error rebuilt by its name, one made
 * where the async context was lost) says nothing of this attempt, whatever the body did: the effect is in doubt, and somebody is asked.
 */
function didNotRun(e: unknown, body: BodyScope): boolean {
  if ((e as { name?: unknown } | null | undefined)?.name !== 'StepDidNotRunError') return false;
  return (e as Record<symbol, unknown>)[MADE_IN] === body;
}

// ── Which journal keys a step use writes ──────────────────────────────────────────
// A step's journal key is its id — but not only its id. A nested workflow's steps live at
// `<outer>:<inner>`, a retry keeps `<id>:attempts` and `<id>:_fallback`, its fallback runs under its
// own id in the SAME namespace, a sideEffect step writes `<id>:_claim`, a parallel leg runs as
// `<pid>/<leg>`, loop rounds as `<id>#<n>`, foreach items as `<id>[<n>]`, a `waitForResume` gate reads
// `_resume:<waitId>`, and the engine keeps `_suspend`, `_canceled` and `_input` beside them. Two uses
// that reach one key make the second replay the first one's output — on a FRESH run, with no error.
// Checking ids alone missed every case where the key is built from more than the id (a top-level
// `pay:check` and a `check` inside `asStep('pay')`), so the check is on the keys themselves, where the
// workflow is built.
//
// What a step's BODY writes beyond the key it runs under is recorded against its run function, not
// the step object: a renamed copy — `step('sub-2', sub.run)` — runs the same body, and an asStep body
// keeps writing under the id it was created with, whatever it is renamed to.
interface KeyClaim {
  key: string;
  /** `exact`: that key. `loop`: every `<key>#<n>`. `foreach`: every `<key>[<n>]`. */
  kind: 'exact' | 'loop' | 'foreach';
  /** Who writes it, for the error (absent: `step '<key>'` — built only if an error needs it, see `fromOf`). */
  from?: string;
  /** The one line that separates it, for the error (absent: `give step '<key>' another id`). */
  fix?: string;
  /** The id the developer chose for whatever writes this key — what to rename when the key is reserved. */
  owner: string;
  /** The engine writes this key for its own bookkeeping (a counter, a marker, a claim, a resume payload). */
  engine?: true;
  /** One key per RUN, not namespaced by an enclosing `asStep` (resume payloads — see StepCtx.resumeData). */
  runWide?: true;
  /** What two uses of the same kind sharing the key would do, for the error (default: the second replays the first one's output). */
  effect?: string;
}
interface BodyInfo {
  kind: 'asStep' | 'retry' | 'composite' | 'wait';
  id: string;
  /** `usedAs`: the id of the step object carrying this body — a renamed copy's, when it is one. */
  claims: (usedAs: string) => KeyClaim[];
}
const BODIES = new WeakMap<Function, BodyInfo>();

/** Every key one use of `s` writes when it runs under `runAs` (a parallel leg or branch arm runs under a scoped id). */
function claimsOf(s: Step, runAs: string = s.id): KeyClaim[] {
  // The step's own key carries no text: it is the claim every step has, so its words are built only
  // when an error needs them (`fromOf` / `fixOf`), not on every `.then`.
  const own: KeyClaim[] = [{ key: runAs, kind: 'exact', owner: s.id }];
  if (s.durability?.sideEffect) own.push({ key: `${runAs}:_claim`, kind: 'exact', from: `the side-effect claim of step '${runAs}'`, fix: `give step '${runAs}' another id`, owner: s.id, engine: true });
  const body = BODIES.get(s.run);
  if (body) for (const c of body.claims(s.id)) own.push(c);
  return own;
}

/**
 * Is this key — the part of a journal key after `<runId>:wf:` — one of the engine's own records rather
 * than a step's output?
 *
 * The ONE place that decides it. The engine writes its bookkeeping under a path segment that starts
 * with `_` (`_suspend`, `_canceled`, `_input`, `_resume:<waitId>`, `<id>:_claim`, `<id>:_fallback`) and
 * a retry's counter at `<id>:attempts`; a workflow refuses, where it is built, every step whose key
 * this answers `true` for, so a reader that lists `<runId>:wf:*` can use it to tell steps from
 * bookkeeping — `forkWorkflowRun` does, and so does Studio's run view.
 */
export function isEngineRecordKey(rest: string): boolean {
  return rest.startsWith('_') || rest.includes(':_') || rest.endsWith(':attempts');
}

const fromOf = (c: KeyClaim) => c.from ?? `step '${c.key}'`;
const fixOf = (c: KeyClaim) => c.fix ?? `give step '${c.key}' another id`;

/** One key a pattern claim stands for — enough to ask `isEngineRecordKey` about all of them. */
const sampleKey = (c: KeyClaim) => (c.kind === 'loop' ? `${c.key}#0` : c.kind === 'foreach' ? `${c.key}[0]` : c.key);
const shownKey = (c: KeyClaim) => (c.kind === 'loop' ? `${c.key}#<n>` : c.kind === 'foreach' ? `${c.key}[<n>]` : c.key);

/** The nearest id to `id` whose keys the engine does not reserve, for the error. */
function unreservedId(id: string): string {
  const segs = id.split(':').map((seg) => seg.replace(/^_+/, '')).filter(Boolean);
  if (segs.length && segs[segs.length - 1] === 'attempts') segs[segs.length - 1] = 'attempt-count';
  return segs.join(':') || 'step';
}

/** The pattern an exact key would be one member of: `x#3` is a round of loop `x`, `f[0]` an item of foreach `f`. */
function patternOf(key: string): { kind: 'loop' | 'foreach'; base: string } | undefined {
  const last = key.charCodeAt(key.length - 1);
  if (last >= 48 && last <= 57) {
    const h = key.lastIndexOf('#');
    if (h >= 0 && /^\d+$/.test(key.slice(h + 1))) return { kind: 'loop', base: key.slice(0, h) };
  } else if (last === 93 /* ] */) {
    const b = key.lastIndexOf('[');
    if (b >= 0 && /^\d+$/.test(key.slice(b + 1, -1))) return { kind: 'foreach', base: key.slice(0, b) };
  }
  return undefined;
}

/**
 * The keys the step uses so far claim, so that adding one use checks only that use's keys: an exact
 * key is one lookup, a loop or foreach pattern is one lookup by its base, and an exact key that LOOKS
 * like a pattern member (`x#3`, `f[0]`) is also filed under the base it would belong to.
 *
 * It used to compare every pair of uses again on every `.then`, which made building a workflow cubic in
 * its length — measured, 1000 steps took over two seconds against 1 ms in 0.9.0.
 */
class KeyIndex {
  // A use's claims are all checked before any is filed, so whatever these hold belongs to an EARLIER use.
  private readonly exact = new Map<string, KeyClaim>();
  private readonly patterns = { loop: new Map<string, KeyClaim>(), foreach: new Map<string, KeyClaim>() };
  private readonly members = { loop: new Map<string, KeyClaim>(), foreach: new Map<string, KeyClaim>() };
  private readonly ids = new Set<string>();
  /** How many step uses this index holds. */
  uses = 0;

  static of(steps: Step[]): KeyIndex {
    const idx = new KeyIndex();
    for (const s of steps) idx.addStep(s);
    return idx;
  }

  /** One step of the workflow: its id must be new, its keys unclaimed and not reserved. */
  addStep(s: Step): void {
    if (this.ids.has(s.id)) throw duplicateIdError(s);
    const claims = claimsOf(s);
    this.assertFree(claims);
    for (const c of claims) {
      if (c.engine || !isEngineRecordKey(sampleKey(c))) continue;
      throw new Error(
        `@gnldev/workflow: ${fromOf(c)} would be journaled at '${shownKey(c)}', a key reserved for the engine's own records — any path segment starting with '_' (as in '_suspend', '_resume:<waitId>', '<id>:_fallback') and any key ending ':attempts' (a retry's counter). Studio and forkWorkflowRun skip those keys as bookkeeping, so the step would run but never be shown or forked. To keep it: rename '${c.owner}', e.g. '${unreservedId(c.owner)}'.`,
      );
    }
    this.ids.add(s.id);
    this.insert(claims);
  }

  /** Several uses that run in one run with no ids to compare (parallel legs): keys only. */
  addUse(claims: KeyClaim[]): void {
    this.assertFree(claims);
    this.insert(claims);
  }

  private assertFree(claims: KeyClaim[]): void {
    for (const b of claims) {
      const a = this.holderOf(b);
      if (!a) continue;
      const key = a.kind === 'exact' ? a.key : shownKey(b.kind === 'exact' ? b : a);
      throw new Error(
        `@gnldev/workflow: ${fromOf(a)} and ${fromOf(b)} are both journaled at '${key}', ${a.effect !== undefined && a.effect === b.effect ? a.effect : "so the second would replay the first one's output instead of running"}. To keep both: ${fixOf(b)}.`,
      );
    }
  }

  /** The claim an earlier use holds on any key `c` reaches. */
  private holderOf(c: KeyClaim): KeyClaim | undefined {
    if (c.kind === 'exact') {
      const hit = this.exact.get(c.key);
      if (hit) return hit;
      const p = patternOf(c.key);
      return p ? this.patterns[p.kind].get(p.base) : undefined;
    }
    return this.patterns[c.kind].get(c.key) ?? this.members[c.kind].get(c.key);
  }

  private insert(claims: KeyClaim[]): void {
    this.uses++;
    for (const c of claims) {
      if (c.kind !== 'exact') {
        if (!this.patterns[c.kind].has(c.key)) this.patterns[c.kind].set(c.key, c);
        continue;
      }
      if (this.exact.has(c.key)) continue; // the same use reaching one key twice (both arms of a branch)
      this.exact.set(c.key, c);
      const p = patternOf(c.key);
      if (p && !this.members[p.kind].has(p.base)) this.members[p.kind].set(p.base, c);
    }
  }
}

/** Refuses two step uses (one group each) that reach one journal key. */
function assertDistinctKeys(groups: KeyClaim[][]): void {
  const idx = new KeyIndex();
  for (const g of groups) idx.addUse(g);
}

/**
 * One step id used twice in one workflow — the commonest form of the collision above, kept as its own
 * message because its way through depends on what the step is: a renamed copy of an asStep, a retry
 * or a resume gate would still write the original's nested keys, counter or waitId.
 */
function duplicateIdError(s: Step): Error {
  const id = s.id;
  const body = BODIES.get(s.run);
  const fix =
    body?.kind === 'asStep'
      ? `asStep('${id}-2', <the same workflow>) — not step('${id}-2', ${safeIdent(id)}.run), whose nested steps would still be journaled under '${body.id}:'`
      : body?.kind === 'retry'
        ? `retry(step('${id}-2', <the retried step>.run), <the same policy>) — a renamed copy of the retry itself keeps its attempt counter at '${body.id}:attempts'`
        : body?.kind === 'wait'
          ? `waitForResume('${id}-2') — a renamed copy, step('${id}-2', ${safeIdent(id)}.run), still waits on '${body.id}'`
          : `step('${id}-2', ${safeIdent(id)}.run) (pass ${safeIdent(id)}.durability as the third argument if it has one)`;
  return new Error(
    `@gnldev/workflow: step id '${id}' is used twice in one workflow. Every step is journaled under its id, so the second use would replay the first one's output instead of running. Give each use its own id: ${fix}.`,
  );
}

function assertUniqueStepIds(steps: Step[]): void {
  const seen = new Set<string>();
  for (const s of steps) {
    if (seen.has(s.id)) throw duplicateIdError(s);
    seen.add(s.id);
  }
}

/** The step id as it most likely appears as a variable name in the caller's code, for the error text. */
function safeIdent(id: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(id) ? id : 'yourStep';
}

/** Hands a builder's key index to the workflow `extend` is constructing (synchronous, so one slot does). */
let seed: { steps: Step[]; keys: KeyIndex } | undefined;

export class Workflow<I = any, O = any> {
  private readonly keys: KeyIndex;

  constructor(private readonly steps: Step[]) {
    const handed = seed?.steps === steps ? seed.keys : undefined;
    seed = undefined;
    this.keys = handed ?? KeyIndex.of(steps);
  }

  /**
   * This workflow plus one step, checking only that step's keys. The index is shared with the new
   * workflow while this one is the last to have extended it; a second extension of the same builder
   * (`base.then(a)`, then `base.then(b)`) finds it already holding another step and starts its own.
   */
  private extend<NO>(s: Step): Workflow<I, NO> {
    const keys = this.keys.uses === this.steps.length ? this.keys : KeyIndex.of(this.steps);
    keys.addStep(s); // throws before touching the index
    const steps = [...this.steps, s];
    seed = { steps, keys };
    return new Workflow<I, NO>(steps);
  }

  /** Add a sequential step (previous output becomes this step's input). */
  then<NO>(s: Step<O, NO>): Workflow<I, NO> {
    return this.extend<NO>(s);
  }

  /** Transform the previous output with a pure function (journaled → replay-safe). If no id is given, one is derived uniquely. */
  map<NO>(fn: (input: O) => NO | Promise<NO>, id?: string): Workflow<I, NO> {
    const mid = id ?? `map#${this.steps.length}`;
    const mapStep: Step<O, NO> = { id: mid, run: async (input) => fn(input) };
    return this.extend<NO>(mapStep);
  }

  /**
   * Parallel steps (all receive the same input; output is `{ [stepId]: output }`). Each sub-step is journaled separately.
   *
   * The step ends when the LAST of them has stopped; none is cut off because another failed or waits. Then the run gets one
   * verdict, whatever order they ended in: canceled, else failed when one failed (the first in written order is thrown,
   * `failedStepsOf` lists all), else suspended on every wait (`WorkflowRunStatus.waits`), else it goes on. A step that failed
   * is logged at once. Until then the run reads `running`: starting it again beside its own steps is refused.
   */
  parallel(steps: Step<O, any>[], id?: string): Workflow<I, Record<string, any>> {
    // Legs share one journal namespace AND one output record keyed by leg id — a repeated id would
    // collide in both.
    assertUniqueStepIds(steps);
    // Position-unique, like `.map` above. A default derived only from CONTENT collides with itself:
    // two `.parallel` over the same sub-steps produced one journal key, so the second never ran and
    // the workflow returned the first one's output — silently.
    const pid = id ?? `parallel#${this.steps.length}(${steps.map((s) => s.id).join('+')})`;
    // The legs run in the same run, concurrently — no two of them may reach one key either.
    const legClaims = () => steps.map((s) => claimsOf(s, `${pid}/${s.id}`));
    assertDistinctKeys(legClaims());
    const composite: Step<O, Record<string, any>> = {
      id: pid,
      run: ownBody(async (input, ctx) => {
        const outs = await endTogether(storeOf(ctx.journal, 'a parallel step'), ctx,
          // Journal each leg under THIS parallel, for the same reason as branch above: the legs are
          // the caller's steps and may appear in more than one parallel. The returned record is still
          // keyed by the leg's own id, so the output shape does not change.
          // FAZ-1: carry the leg's durability — rebuilding the step as a bare {id, run} silently
          // dropped the claim protocol for a leg the user EXPLICITLY marked sideEffect (heyet blokeri).
          steps.map((s) => ({ id: s.id, end: () => endStep({ id: `${pid}/${s.id}`, run: s.run, shownId: s.id, ...(s.durability ? { durability: s.durability } : {}) }, input, ctx) })),
        );
        return 'output' in outs ? { output: Object.fromEntries(steps.map((s, i) => [s.id, outs.output[i]])) } : outs;
      }),
    };
    BODIES.set(composite.run, { kind: 'composite', id: pid, claims: () => legClaims().flat() });
    return this.extend<Record<string, any>>(composite);
  }

  /** Conditional branch: cond(input) ? ifStep : elseStep. */
  branch<NO>(cond: (input: O) => boolean, ifStep: Step<O, NO>, elseStep: Step<O, NO>, id?: string): Workflow<I, NO> {
    const bid = id ?? `branch#${this.steps.length}(${ifStep.id}|${elseStep.id})`;
    const composite: Step<O, NO> = {
      id: bid,
      run: ownBody(async (input, ctx) => {
        // Scope the chosen arm under this branch. The arms are the caller's own steps, so reusing one
        // step object in two branches would otherwise put both under its own id and replay the first.
        const arm = cond(input) ? ifStep : elseStep;
        // FAZ-1: same durability carry as parallel above — an arm marked sideEffect keeps its claim.
        return endStep({ id: `${bid}/${arm.id}`, run: arm.run, shownId: arm.id, ...(arm.durability ? { durability: arm.durability } : {}) }, input, ctx);
      }),
    };
    // Only one arm runs per input, so the arms are not checked against each other — only against the
    // rest of the workflow.
    BODIES.set(composite.run, { kind: 'composite', id: bid, claims: () => [...claimsOf(ifStep, `${bid}/${ifStep.id}`), ...claimsOf(elseStep, `${bid}/${elseStep.id}`)] });
    return this.extend<NO>(composite);
  }

  /** Run `run` for each item (journaled separately per item → completed ones are skipped on resume).
   * FAZ-1 note: the iteration body is a bare function — it has NO StepDurability surface, so a
   * side-effecting body is NOT claim-protected here (a crash after the effect re-runs that index on
   * resume). Need the claim protocol per item? Put the effect in a `step(..., {sideEffect:true})`
   * inside a nested workflow via `asStep`, or make the body idempotent (carry ctx.idempotencyKey +
   * the index to the external call). Same applies to loop/dowhile/dountil below. */
  foreach<IT, OT>(
    itemsOf: IT[] | ((input: O) => IT[]),
    run: (item: IT, index: number, ctx: StepCtx) => Promise<OT>,
    id?: string,
  ): Workflow<I, OT[]> {
    const fid = id ?? `foreach#${this.steps.length}`;
    const composite: Step<O, OT[]> = {
      id: fid,
      run: ownBody(async (input, ctx) => {
        const list = typeof itemsOf === 'function' ? (itemsOf as (i: O) => IT[])(input) : itemsOf;
        const out: OT[] = [];
        for (let i = 0; i < list.length; i++) {
          const r = await endStep({ id: `${fid}[${i}]`, run: (it, c) => run(it, i, c) }, list[i], ctx);
          if (!('output' in r)) return r;
          out.push(r.output);
        }
        return { output: out };
      }),
    };
    BODIES.set(composite.run, { kind: 'composite', id: fid, claims: () => [{ key: fid, kind: 'foreach', from: `the items of foreach '${fid}'`, fix: `give foreach '${fid}' another id`, owner: fid }] });
    return this.extend<OT[]>(composite);
  }

  /** Repeat `run` while `cond` is true (each round journaled separately). At most `maxIters` rounds run (default 100).
   * If they run out and `cond` never ended the loop, the step throws `LoopExhaustedError` and the next step does not run;
   * `cond` ending it on the last allowed round is success. Raise `maxIters` and run the same runId again: finished rounds
   * are not repeated. A `maxIters` of 0, below 0 or NaN runs no round and throws the same way when the step runs. */
  loop(
    run: (input: O, iter: number, ctx: StepCtx) => Promise<O>,
    cond: (output: O, iter: number) => boolean,
    opts: { id?: string; maxIters?: number } = {},
  ): Workflow<I, O> {
    refuseUnknownNames('loop', opts, LOOP_NAMES);
    const id = opts.id ?? `loop#${this.steps.length}`;
    const max = opts.maxIters ?? 100;
    const composite: Step<O, O> = {
      id,
      run: ownBody(async (input, ctx) => {
        let cur = input;
        for (let iter = 0; iter < max; iter++) {
          const r = await endStep({ id: `${id}#${iter}`, run: (inp, c) => run(inp, iter, c) }, cur, ctx);
          if (!('output' in r)) return r;
          cur = r.output;
          if (!cond(cur, iter)) return { output: cur };
        }
        return { error: new LoopExhaustedError(id, max) };
      }),
    };
    BODIES.set(composite.run, { kind: 'composite', id, claims: () => [{ key: id, kind: 'loop', from: `the rounds of loop '${id}'`, fix: `give loop '${id}' another id`, owner: id }] });
    return this.extend<O>(composite);
  }

  /** Common workflow-DSL `.dowhile` semantics: run `run` at least once, repeat while `cond` stays TRUE.
   * Each round journaled separately (`dowhile#<iter>`) → completed rounds don't re-run on crash/resume.
   * Limit as in `loop`: `maxIters` rounds (default 100), then `LoopExhaustedError` unless `cond` ended it. */
  dowhile(
    run: (input: O, iter: number, ctx: StepCtx) => Promise<O>,
    cond: (output: O, iter: number) => boolean,
    opts: { id?: string; maxIters?: number } = {},
  ): Workflow<I, O> {
    refuseUnknownNames('dowhile', opts, LOOP_NAMES);
    return this.loop(run, cond, { id: opts.id ?? `dowhile#${this.steps.length}`, maxIters: opts.maxIters });
  }

  /** Common workflow-DSL `.dountil` semantics: run `run` at least once, repeat UNTIL `cond` becomes TRUE.
   * Limit as in `loop`: `maxIters` rounds (default 100), then `LoopExhaustedError` unless `cond` became TRUE. */
  dountil(
    run: (input: O, iter: number, ctx: StepCtx) => Promise<O>,
    cond: (output: O, iter: number) => boolean,
    opts: { id?: string; maxIters?: number } = {},
  ): Workflow<I, O> {
    refuseUnknownNames('dountil', opts, LOOP_NAMES);
    return this.loop(run, (o, i) => !cond(o, i), { id: opts.id ?? `dountil#${this.steps.length}`, maxIters: opts.maxIters });
  }

  build(): Step[] {
    return this.steps;
  }

  /** Run the workflow durably. Calling again with the same runId = resume (completed steps don't re-run).
   * A step that waits (sleep/waitFor/waitForResume) suspends the run as in `runResumable`: the wait is recorded, and `run()`,
   * which returns only the output, throws it (`WorkflowSuspended`). The run has not failed.
   * A canceled run (`cancelWorkflowRun`, or any cancel of the run) is honoured at every step boundary, as in
   * `runResumable`: the step that would run next does not, the status is `canceled`, and `run()` throws
   * `RunCanceledError` (its reason the cancel's). A run canceled BEFORE the call is not accepted: `RunCanceledError`, with
   * nothing written. A workflow nested under another run (`asStep`) leaves the cancel
   * to that run's own boundaries, as `runResumable` does. */
  async run(input: I, entry: WorkflowEntryCtx): Promise<O> {
    // A workflow NESTED in another run (`asStep`) is a step of that run: its cancel, its waits and its ending are that run's.
    if (entry.keyPrefix !== undefined) {
      const r = await bodies().run({}, () => this.endNested(input, entry));
      if ('output' in r) return r.output;
      throw tellFailed(r.error, entry.runId, r.steps);
    }
    // The input rides along so the journal can tell a run started again with other input (a journal without `beginRun` ignores it).
    const lease = await beginRunOn(entry.journal, entry.runId, { ...ownEntry(entry), ...entryInput(entry, input) });
    const seen: AttemptSeen = { known: 'open', written: false };
    return underLease(lease, entry, async () => {
      try {
        const r = await this.attempt(input, withIdentity(entry), {}, lease, seen, callerEnds(entry));
        switch (r.status) {
          case 'completed': return r.output;
          case 'canceled': throw new RunCanceledError(entry.runId, r.reason);
          case 'suspended': throw new WorkflowSuspended(r.waitId ?? r.stepId, r.reason, { ...(r.waits ? { waits: r.waits } : {}), ...(r.cause !== undefined ? { cause: r.cause } : {}) });
          default: throw new Error(`@gnldev/workflow: a run with no step limit was paused at '${r.stepId}'.`);
        }
      } catch (e) {
        throw await failedOn(entry, e, lease, seen);
      }
    }, seen).catch((e: unknown) => { throw leaving(entry, e, seen); });
  }

  /** The steps of this workflow as steps of the run it is nested in (`asStep`), and how the first that did not finish ended. @internal */
  async endNested(input: I, entry: WorkflowEntryCtx): Promise<Ended<O>> {
    const lease = await beginRunOn(entry.journal, entry.runId, { ...ownEntry(entry), nested: true });
    return underLease(lease, entry, async () => {
      const ctx = withIdentity(entry);
      let cur: any = input;
      for (const s of this.steps) {
        await lease?.live();
        const r = await endStep(s, cur, ctx);
        if (!('output' in r)) return r;
        cur = r.output;
      }
      return { output: cur as O };
    }, { known: 'open', written: false });
  }

  /**
   * Suspend-aware execution: if a step suspends via `suspendWorkflow` (sleep/waitFor/waitForResume),
   * it writes to the journal and returns `{status:'suspended'}`. Calling again with the same runId =
   * resume → completed steps replay, the suspended step is re-evaluated (continues if the event
   * arrived / time elapsed / a resume payload was delivered). Evented + scheduled.
   *
   * A run canceled BEFORE the call is not accepted: `RunCanceledError` (code `run_canceled`), nothing written. One canceled
   * while the call executes it answers `{status:'canceled'}`.
   *
   * Step-through debug: if `opts.maxSteps` is given, only the FIRST maxSteps steps (position-based)
   * run; if a step remains, it returns `{status:'paused', stepId}`, which is also the run's status until it is called again. A
   * run that had already completed returns its result, and one still waiting at a later step returns `suspended`. To continue, call again with the
   * same runId and maxSteps+1: earlier steps REPLAY from the journal (don't re-run), only the next
   * step actually runs.
   *
   * P0.4 additions:
   * `opts.resume` — typed resume payloads: `{ [waitId]: payload }` is journaled BEFORE any step
   *   runs, then read by the suspended step via `ctx.resumeData(waitId)` / `waitForResume`. This is
   *   the "resume step X with THIS approver decision" HITL primitive: the payload travels through the
   *   journal, so a crash between delivery and consumption loses nothing, and replay is deterministic.
   * `opts.signal` — in-process cancellation: checked between steps (and exposed as `ctx.signal` for
   *   steps to observe); an abort marks the run canceled DURABLY (see below).
   * Durable cancel: `cancelWorkflowRun()` (or any cancel of the run) sets the run's cancel flag — checked here
   *   BEFORE EVERY step, so cancellation reaches runs on OTHER workers at their next step boundary, and a
   *   canceled run REFUSES to resume forever after. Cancel never deletes recorded steps — they stay
   *   replayable/inspectable; the run just stops producing new work.
   * Status: every terminal/suspend transition is the run's status on the store → `listWorkflowRuns` answers
   *   "which runs are suspended right now, on which step, waiting for which waitId" in one read.
   */
  async runResumable(
    input: I,
    entry: WorkflowEntryCtx,
    opts: {
      maxSteps?: number;
      resume?: Record<string, unknown>;
      signal?: AbortSignal;
      /**
       * FLOW-08: the workflow's registered name, kept with the run's status (the run's entity name, when it has
       * none yet) so `listWorkflowRuns`/the studio run list can display it. Callers that know the name (e.g.
       * @gnldev/durable's `runWorkflow`, which registers workflows by name) pass it here.
       */
      workflowName?: string;
    } = {},
  ): Promise<WorkflowResult<O>> {
    refuseUnknownNames('runResumable', opts, RUN_RESUMABLE_NAMES);
    const lease = await beginRunOn(entry.journal, entry.runId, { ...ownEntry(entry), ...entryInput(entry, input), ...(entry.keyPrefix !== undefined ? { nested: true } : {}), resuming: opts.resume !== undefined, ...(opts.resume && entry.keyPrefix === undefined ? { answers: opts.resume } : {}) });
    const seen: AttemptSeen = { known: 'open', written: false };
    return underLease(lease, entry, async () => {
      try {
        const { cause: _own, ...r } = await this.attempt(input, withIdentity(entry), opts, lease, seen, callerEnds(entry)) as WorkflowResult<O> & { cause?: unknown };
        return r as WorkflowResult<O>;
      } catch (e) {
        throw await failedOn(entry, e, lease, seen);
      }
    }, seen).catch((e: unknown) => { throw leaving(entry, e, seen); });
  }

  /** One attempt of `runResumable`, after its entry. */
  private async attempt(
    input: I,
    ctx: StepCtx,
    opts: { maxSteps?: number; resume?: Record<string, unknown>; signal?: AbortSignal; workflowName?: string },
    lease: WorkflowRunLease | undefined,
    seen: AttemptSeen,
    endedByCaller = false,
  ): Promise<Attempted<O>> {
    const limit = opts.maxSteps ?? Infinity;
    const st = storeOf(ctx.journal, 'runResumable');
    const runId = ctx.runId;
    const by: By = lease?.by ? { by: lease.by } : {};
    const name = { ...(opts.workflowName !== undefined ? { workflowName: opts.workflowName } : {}), ...by }; // said with every status write
    const takenOver = (cause?: unknown): Error => lease?.takenOver?.(cause) ?? new Error(`@gnldev/workflow: another call took run '${runId}' over.`);
    // Deliver typed resume payloads FIRST (last write wins — before consumption an operator may overwrite a
    // wrong payload with a corrected one; after consumption the step's recorded output wins anyway).
    for (const [waitId, payload] of Object.entries(opts.resume ?? {})) {
      if ((await st.workflow.putResumePayload({ runId, waitKey: waitId, payload })) === 'no-run') throw new RunNotFoundError(runId);
    }
    // Engine-injected ctx capabilities (spread-safe: asStep's `{...ctx, keyPrefix}` propagates them).
    if (opts.signal) ENGINE_SIGNALS.add(opts.signal);
    // What each wait's step read when it asked for its answer: one that comes after that, while other steps still work, is
    // found by the suspend itself (below), so it is never left lying until somebody starts the run again.
    const asked = new Map<string, { payload: unknown } | null>();
    const ctx2: StepCtx = {
      ...ctx,
      ...(opts.signal ? { signal: opts.signal } : {}),
      resumeData: async <T,>(waitId: string) => {
        const r = await st.workflow.readResumePayload({ runId, waitKey: waitId });
        asked.set(waitId, r ? { payload: copyOf(r.payload) } : null); // the step has the other one, and may write to it
        return r?.payload as T | undefined;
      },
      ...(lease?.by ? { [CALL]: { runId, by, takenOver } satisfies CallHere } : {}),
    };
    /** The run's cancel at this boundary; undefined for a run that had completed first (it replays its recorded result). */
    const canceledAt = async (stepId: string): Promise<{ status: 'canceled'; stepId: string; reason?: unknown } | undefined> => {
      const at = await runOf(runId, () => st.workflow.cancelAtBoundary({ runId, stepId, ...name }));
      if (!('ended' in at)) seen.written = true;
      return 'ended' in at ? undefined : { status: 'canceled', stepId, reason: at.reason };
    };
    let cur: any = input;
    let completedBefore = false;
    for (let i = 0; i < this.steps.length; i++) {
      // P0.4 cancel — checked at EVERY step boundary: the run's cancel flag (cross-process; one point read per step,
      // whichever door canceled it) and the in-process signal. The flag wins even if the signal is quiet (another
      // worker/operator canceled), and an in-process abort is made durable at once (the cancel's STEP 1).
      // A deleted run is checked first: it is not canceled, it is gone — nothing of it is written again.
      await lease?.live();
      // A signal aborted because this attempt's RIGHT TO RUN ended (its lock taken by another poller, its
      // process releasing it, its time up — @gnldev/durable `ExecutionRevokedError`) is not a cancel: the
      // run is continued by whoever holds it now, or retried. The attempt stops here, nothing written.
      if (opts.signal?.aborted && revokedNotCanceled(opts.signal.reason)) throw opts.signal.reason;
      // A run that had already COMPLETED is never rewritten by a cancel (a flag written after its ending, a signal):
      // the store answers `ended` and writes nothing, and the run replays its recorded result.
      const flag = completedBefore ? undefined : await st.cancel.readCancelFlag({ runId });
      if (!completedBefore && (flag !== undefined || opts.signal?.aborted)) {
        const at = await runOf(runId, () => st.workflow.cancelAtBoundary({ runId, stepId: this.steps[i]!.id, ...name }));
        if ('ended' in at) completedBefore = true;
        else {
          // The flag was there before any step: canceled since the call's entry, which refuses an earlier cancel (B89; this read is made anyway).
          seen.written = true;
          if (i === 0 && flag !== undefined) seen.known = 'canceled';
          return { status: 'canceled', stepId: this.steps[i]!.id, reason: at.reason };
        }
      }
      // THE STEP LIMIT: recorded (`paused`, the next step), and the answer is what the record says. A run that had completed
      // replays its recorded result, and one that waits at a step this call did not go past is still suspended there.
      if (i >= limit && !completedBefore) {
        const stepId = this.steps[i]!.id;
        const at = ctx.keyPrefix !== undefined ? 'paused' as const
          : (await runOf(runId, () => st.workflow.pauseRun({ runId, stepId, passed: this.steps.slice(0, i).map((x) => x.id), ...name }))).outcome;
        switch (at) {
          case 'paused': seen.written = ctx.keyPrefix === undefined; return { status: 'paused', stepId, partial: cur };
          case 'canceled': return { status: 'canceled', stepId, reason: ((await runOf(runId, () => st.workflow.cancelAtBoundary({ runId, stepId, ...name }))) as { reason?: unknown }).reason };
          case 'suspended': {
            const s = await st.workflow.readStatus({ runId });
            return { status: 'suspended', stepId: s?.stepId ?? stepId, ...(s?.waitId !== undefined ? { waitId: s.waitId } : {}), ...(s?.reason !== undefined ? { reason: s.reason } : {}) };
          }
          case 'taken': throw takenOver();
          case 'completed': completedBefore = true;
        }
      }
      const s = this.steps[i]!;
      for (let replayed = false, rounds = 0; ;) {
        const r = await endStep(s, cur, ctx2);
        if ('output' in r) { cur = r.output; break; }
        const e = r.error;
        const ending = endingOf(e, runId);
        if (ending === 'waits') {
          const w = e as WorkflowSuspended;
          const answer = { status: 'suspended' as const, stepId: s.id, waitId: w.waitId, reason: w.reason, ...(w.waits.length > 1 ? { waits: w.waits } : {}), ...(w.cause !== undefined ? { cause: w.cause } : {}) };
          // THE SUSPEND: one write on the store (the status, the step, every wait); its failure is thrown.
          const at = await runOf(runId, () => st.workflow.suspendRun({
            runId, stepId: s.id, waitKey: w.waitId, ...(w.reason !== undefined ? { reason: w.reason } : {}), ...name,
            waits: w.waits.map((x) => {
              const why = x.reason as { kind?: unknown; stepKey?: unknown } | null | undefined;
              return { waitKey: x.waitId, ...(x.reason !== undefined ? { reason: x.reason } : {}), ...(rounds < ANSWERED_ROUNDS && asked.has(x.waitId) ? { asked: asked.get(x.waitId)! } : {}), ...(rounds < ANSWERED_ROUNDS && why?.kind === 'outcome' && typeof why.stepKey === 'string' ? { stepKey: why.stepKey } : {}) };
            }),
          }));
          if (!('outcome' in at)) { seen.written = true; return answer; }
          // Answered while other steps still worked: the finished steps replay, and the step that waited goes on with the answer.
          if (at.outcome === 'answered') { asked.clear(); rounds++; continue; }
          if (at.outcome === 'canceled') { const c = await canceledAt(s.id); if (c) return c; }
          if (at.outcome === 'taken') throw takenOver();
          // Another call completed the run: the step's recorded output is there now. One that still waits says so, nothing written.
          completedBefore = true;
          if (replayed) return answer;
          replayed = true;
          continue;
        }
        // The run's own cancel, met inside the step (a leg, a nested workflow's step, a new attempt): this boundary answers it. A
        // step that failed as the cancel landed ends the same: a canceled run is canceled, not failed.
        if (!completedBefore && (ending === 'canceled' || (ending === 'failed' && ((opts.signal?.aborted && !revokedNotCanceled(opts.signal.reason)) || (await st.cancel.readCancelFlag({ runId })) !== undefined)))) {
          const c = await canceledAt(s.id);
          if (c) return c;
        }
        if (r.steps) seen.failed = { error: e, steps: r.steps };
        throw e;
      }
    }
    // The status `completed` — best-effort. A cancel that landed during the last step is the run's ending (the store
    // keeps `canceled`): the result says so, as at any other boundary; the finished step stays recorded.
    // A caller that ends the run itself (`callerEnds`) writes the status with that ending, and finds such a cancel there.
    const canceled = endedByCaller ? undefined : await endingAfterLastStep(st, runId, seen, () => st.workflow.completeRun({ runId, ...name }));
    if (canceled) return { status: 'canceled', ...canceled };
    return { status: 'completed', output: cur as O };
  }
}

/**
 * How often one step of one call goes on with an answer that came while the run worked. After that the run waits like any other, its
 * answers kept: a step that never ends asking does not keep a call busy for ever.
 */
const ANSWERED_ROUNDS = 100;
/** What a step was given, as it was given. */
const copyOf = (v: unknown): unknown => { try { return structuredClone(v); } catch { return v; } };

/** An attempt's result, with the error behind a wait (a side-effect step's own), which only `run()` hands on. */
type Attempted<O> = Exclude<WorkflowResult<O>, { status: 'suspended' }> | (Extract<WorkflowResult<O>, { status: 'suspended' }> & { cause?: unknown });

export type WorkflowResult<O = any> =
  | { status: 'completed'; output: O }
  /** `waits`: every wait, when steps that ran together wait (`waitId` and `reason` are the first in written order). */
  | { status: 'suspended'; stepId: string; waitId?: string; reason?: unknown; waits?: readonly WorkflowWait[] }
  /** Step-through: the maxSteps limit was reached — `stepId` is the NEXT (not yet run) step; `partial` is the output up to that point. */
  | { status: 'paused'; stepId: string; partial: unknown }
  /** P0.4: the run was canceled (the run's cancel flag or opts.signal) — `stepId` is the step that would have run next. Terminal: calling the run again is refused (`RunCanceledError`). */
  | { status: 'canceled'; stepId?: string; reason?: unknown };

/**
 * The mark of the engine's own workflow: it keeps the run's step records itself. @gnldev/durable reads it by name (it
 * cannot import this package) to choose the sentence of its "same id, different input" warning from the object REGISTERED
 * under a name (K-7b B88/B97): an adapter around an engine workflow does not carry it, whatever it calls inside.
 */
Object.defineProperty(Workflow.prototype, Symbol.for('@gnldev/workflow.stepRecords'), { value: true, enumerable: false });

/** Signal that lets a step suspend the workflow (thrown by sleep/waitFor). */
export class WorkflowSuspended extends Error {
  /** Everything the run waits for: one wait, or, when steps that ran together wait, one for each, in written order. */
  readonly waits: readonly WorkflowWait[];
  constructor(public readonly waitId: string, public readonly reason?: unknown, more: { waits?: readonly WorkflowWait[]; cause?: unknown } = {}) {
    super(`workflow suspended: ${more.waits && more.waits.length > 1 ? more.waits.map((w) => w.waitId).join(', ') : waitId}`, more.cause === undefined ? undefined : { cause: more.cause });
    this.name = 'WorkflowSuspended';
    this.waits = more.waits?.length ? more.waits : [{ waitId, ...(reason !== undefined ? { reason } : {}) }];
  }
}
/** One thing a run waits for. */
export interface WorkflowWait { readonly waitId: string; readonly reason?: unknown }

/**
 * The one error of a step's body that is not the step failing, read as what it is. An agent run inside the
 * step that waits on a call's OUTCOME QUESTION (@gnldev/durable `OutcomeUnknownError`: "did this call's
 * effect happen?" — a person answers it) is a run waiting on a person, as one suspended on an approval is:
 * the workflow SUSPENDS on it, and the step runs again when the workflow is resumed (the agent's run
 * continues from the answer, it does not run the call again). The engine carries the question; the step
 * author does not have to. By name, one `cause` deep: this package does not depend on @gnldev/durable.
 * A SIDE-EFFECT step does not wait so: its body may have paid before it ran the agent, and running it again would pay again. The
 * question is then the step's own (`endSideEffectStep`); the agent's call is asked about on the agent's own run.
 */
function outcomeWaitOf(e: unknown, stepId: string): WorkflowSuspended | undefined {
  for (let x = e as { name?: unknown; message?: unknown; detail?: unknown; cause?: unknown } | null | undefined, i = 0; x && typeof x === 'object' && i < 2; x = x.cause as typeof x, i++) {
    if (x.name === 'OutcomeUnknownError') {
      const detail = (x.detail ?? {}) as { key?: unknown; toolCallId?: unknown; toolName?: unknown };
      return new WorkflowSuspended(`outcome:${String(detail.key ?? stepId)}`, {
        kind: 'outcome', message: typeof x.message === 'string' ? x.message : undefined,
        ...(detail.key !== undefined ? { key: detail.key } : {}), ...(detail.toolCallId !== undefined ? { toolCallId: detail.toolCallId } : {}),
        ...(detail.toolName !== undefined ? { toolName: detail.toolName } : {}),
      });
    }
  }
  return undefined;
}

/** Suspend the workflow from a running step. Caught by `runResumable`; the step is retried on resume. */
export function suspendWorkflow(waitId: string, reason?: unknown): never {
  throw new WorkflowSuspended(waitId, reason);
}

/**
 * Durable step that waits until a specific time (scheduled). Suspends if the time hasn't elapsed yet.
 * `untilMs` is an absolute time — epoch milliseconds, or a `Date` — and is checked here: a value that is
 * not one (`NaN`, `undefined`, a string, `Infinity`) used to make `Date.now() < untilMs` false, so the
 * step did not wait at all and nothing said so.
 */
export function sleep(id: string, untilMs: number | Date): Step {
  const at = untilMs instanceof Date ? untilMs.getTime() : untilMs;
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    throw new TypeError(
      `@gnldev/workflow: sleep('${id}') needs an absolute time — epoch milliseconds or a Date — got ${untilMs instanceof Date ? 'an invalid Date' : typeof untilMs === 'string' ? JSON.stringify(untilMs) : String(untilMs)}. ` +
        'For a delay, pass Date.now() + ms; to wait until someone resumes the run, use waitForResume.',
    );
  }
  return {
    id,
    run: async () => {
      if (Date.now() < at) suspendWorkflow(id, { kind: 'time', untilMs: at });
      return { sleptUntil: at };
    },
  };
}

/**
 * P0.4 — typed HITL resume: a durable step that suspends until a resume payload for `id` (its waitId)
 * is delivered via `runResumable(input, ctx, { resume: { [id]: payload } })`, then returns that
 * payload as the step's output. THE "resume step X with THIS approver decision" primitive.
 *
 * `validate` (optional): parses/narrows the raw payload — pass e.g. a zod schema's `.parse` (the
 * package stays zero-dependency; any `(v: unknown) => T` works). A validation THROW fails the run
 * WITHOUT consuming anything: the payload stays in the journal, the step has no journaled output, so
 * the operator can overwrite it with a corrected payload (`resume` again) and re-resume.
 *
 * Determinism: the payload is read from the journal, and once this step completes its OUTPUT is
 * journaled — replay never re-reads (or re-validates) the payload.
 */
export function waitForResume<T = unknown>(
  id: string,
  opts: { validate?: (v: unknown) => T; reason?: unknown } = {},
): Step<any, T> {
  refuseUnknownNames('waitForResume', opts, WAIT_FOR_RESUME_OPTS_NAMES);
  const gate: Step<any, T> = {
    id,
    run: async (_input, ctx) => {
      const v = ctx.resumeData ? await ctx.resumeData(id) : undefined;
      if (v === undefined) suspendWorkflow(id, opts.reason ?? { kind: 'resume' });
      return opts.validate ? opts.validate(v) : (v as T);
    },
  };
  // The payload key is one per run, whatever nests the gate: two uses of it — the same nested workflow
  // under two asSteps, a renamed copy — would both open on one resume.
  BODIES.set(gate.run, {
    kind: 'wait',
    id,
    claims: () => [{
      key: `_resume:${id}`,
      kind: 'exact',
      from: `the resume payload of waitForResume('${id}')`,
      fix: `give the second gate its own waitId, waitForResume('${id}-2') — waitIds are one namespace per run, not scoped by asStep, so an operator can resume a gate without knowing where it is nested`,
      owner: id,
      engine: true,
      runWide: true,
      effect: 'so one resume would open both gates',
    }],
  });
  return gate;
}

// ── P0.4 — durable cancel + the run's status ───────────────────────────────────────────────────

/** One workflow run's status, as the store keeps it on the run's row. */
export interface WorkflowRunStatus {
  runId: string;
  /**
   * `failed`: a step's error ended the run (the error is on the run's own record); running it again with the same runId is a
   * new attempt, and the status leaves `failed` at its entry. `paused`: a call stopped at its `maxSteps`; calling the run
   * again goes on, and the status leaves `paused` at that call's entry (the run's own row reads `suspended` while paused).
   * `forked`: a run `forkWorkflowRun` made, not run yet.
   */
  status: 'suspended' | 'paused' | 'completed' | 'failed' | 'canceled' | 'forked';
  /** Suspended: the step waiting. Paused and canceled: the step that would have run next. */
  stepId?: string;
  /** Suspended: the waitId to address in `runResumable({ resume: { [waitId]: … } })`. */
  waitId?: string;
  reason?: unknown;
  /** Suspended on more than one wait: all of them, ordered by `waitId` (`waitId` and `reason` are the first of these). */
  waits?: readonly (WorkflowWait & { readonly stepId?: string })[];
  /** Failed: the error the run ended with. */
  error?: { readonly name?: string; readonly message: string };
  /** Failed: every step that failed, in the order the workflow writes them. */
  failedSteps?: readonly FailedStep[];
  /** FLOW-08: the workflow's registered name (from `runResumable`'s opts), when the caller provided one. */
  workflowName?: string;
  /** A fork: the run and the step it was forked from. */
  forkedFrom?: { runId: string; fromStepId?: string };
  /** The run's last activity, on the store's clock (ms). */
  updatedAt: number;
  /**
   * How many times the run has suspended: +1 on every suspend. `(runId, suspendSeq)` names one suspend point — a
   * waker marks THAT point woken.
   */
  suspendSeq: number;
}

/** The status as this package publishes it (the store's answer, its fields as given). */
function asRunStatus(r: StoredRunStatus): WorkflowRunStatus {
  return {
    runId: r.runId, status: r.status,
    ...(r.stepId !== undefined ? { stepId: r.stepId } : {}), ...(r.waitId !== undefined ? { waitId: r.waitId } : {}),
    ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.waits ? { waits: r.waits } : {}), ...(r.error ? { error: r.error } : {}), ...(r.failedSteps ? { failedSteps: r.failedSteps } : {}), ...(r.workflowName !== undefined ? { workflowName: r.workflowName } : {}),
    ...(r.forkedFrom !== undefined ? { forkedFrom: r.forkedFrom } : {}),
    updatedAt: r.updatedAt, suspendSeq: r.suspendSeq,
  };
}

/**
 * Forks a workflow run at a step — the workflow twin of @gnldev/durable's `forkRun`.
 *
 * Copies the recorded outputs of every step BEFORE the fork point to a new run, born to the source's owner; running
 * the workflow under the new id then replays that prefix, while everything from `fromStepId` on executes for real.
 *
 * Honest bounds, stated rather than discovered:
 *  · order comes from `build()`, so the copied prefix is exact for sequential flows; the records a
 *    kept step writes besides its own output (an `asStep`'s nested steps, parallel legs, branch
 *    arms, loop rounds, foreach items — see `stepOwnerOf`) travel with it.
 *  · the ORIGINAL INPUT is not recorded by the engine, so the caller passes it again when running
 *    the fork. For a fork past step 0 it only feeds already-cached steps and is inert.
 *  · retry counters are deliberately NOT copied — a forked step deserves its full retry budget.
 *  · FAZ-1: side-effect claims are NOT copied either — the fork gets a fresh claim budget. Corollary the operator must
 *    own: forking AT a step whose source run is blocked 'unresolved' (crash-window) side-steps that protection — the
 *    fork re-runs the step under a NEW idempotencyKey, so the effect can fire a second time. Verify the external
 *    system first.
 */
export async function forkWorkflowRun(
  journal: JournalLike,
  wf: { build(): { id: string }[] },
  srcRunId: string,
  fromStepId: string,
  dstRunId: string,
): Promise<{ dstRunId: string; copiedSteps: string[] }> {
  const st = storeOf(journal, 'forkWorkflowRun');
  const order = wf.build().map((s) => s.id);
  if (order.indexOf(fromStepId) < 0) {
    throw new Error(`forkWorkflowRun: step '${fromStepId}' is not in this workflow. Steps: ${order.join(' → ')}`);
  }
  // A destination that already has records would silently MERGE two histories — refused (the store's checks: a
  // status, or a top-level step's output, already there).
  return st.workflow.forkRun({ sourceRunId: srcRunId, fromStepId, topLevelStepIds: order, dstRunId });
}

/**
 * The top-level step a `<runId>:wf:<rest>` key belongs to, or `undefined` when it belongs to none
 * (the engine's run-wide records: `_suspend`, `_resume:<waitId>`, …).
 *
 * The ONE rule for "whose key is this". A top-level step `s` writes `s` itself and keys that continue
 * `s` with a separator the engine scopes under it: `s:<inner>` (an asStep's nested steps, a retry's
 * counter and marker, a side-effect claim), `s/<leg>` (a parallel leg, a branch arm), `s#<n>` (a loop
 * round), `s[<n>]` (a foreach item). An id may itself contain those separators (`a:x` beside `a`),
 * so the LONGEST id that the key is or continues wins — a fork that keeps `a` must not take `a:x`.
 * The builder refuses two uses that reach one key, so the answer is unique for a built workflow.
 *
 * Bound: a retry's fallback step is journaled under its OWN id, not under the retried step's, so its
 * key belongs to no top-level step here unless the fallback's id is one.
 */
export function stepOwnerOf(rest: string, stepIds: ReadonlySet<string>): string | undefined {
  if (stepIds.has(rest)) return rest;
  for (let i = rest.length - 1; i > 0; i--) {
    const ch = rest.charCodeAt(i);
    // ':' '/' '#' '['
    if (ch !== 58 && ch !== 47 && ch !== 35 && ch !== 91) continue;
    const head = rest.slice(0, i);
    if (stepIds.has(head)) return head;
  }
  return undefined;
}

/**
 * The keys a fork copies: given every key a source run holds under `<runId>:wf:` (the part after it),
 * the workflow's top-level step ids in order, and the steps the fork keeps, the keys that travel.
 *
 * The ONE decision for every fork path — `forkWorkflowRun`, and Studio's fork door through a pinned
 * copy. A key travels when it is not an engine record (`isEngineRecordKey`) and its owner
 * (`stepOwnerOf`) is kept. A fallback marker `<k>:_fallback` travels with the output it describes,
 * `<k>`, and only with it: a provenance record must not outlive its subject. Retry counters and
 * side-effect claims never travel — a forked step gets its full retry budget and a fresh claim.
 */
export function forkedStepKeys(rests: Iterable<string>, stepIds: readonly string[], kept: Iterable<string>): string[] {
  const ids = new Set(stepIds);
  const keep = new Set(kept);
  const all = new Set(rests);
  const travels = (rest: string) => !isEngineRecordKey(rest) && keep.has(stepOwnerOf(rest, ids) as string);
  const out: string[] = [];
  for (const rest of all) {
    if (rest.endsWith(':_fallback')) {
      const subject = rest.slice(0, -':_fallback'.length);
      if (all.has(subject) && travels(subject)) out.push(rest);
    } else if (travels(rest)) out.push(rest);
  }
  return out;
}

/**
 * Durably cancels a workflow run: the run's cancel (its flag, checked by `run` and `runResumable` before EVERY step —
 * reaches runs in-flight on OTHER workers at their next step boundary — the cancel of every run it delegated to, and
 * the run's ending), and its status `canceled`. A run executing before its first suspend (no status yet) is canceled
 * the same way. Terminal: a canceled run refuses to resume forever after. Never deletes recorded steps — they stay
 * replayable/inspectable. Returns `false` (no-op, nothing written) if the run had already ENDED and nobody runs it —
 * completed, or failed with nothing left open under it (a failed run run again is `running` again, and is canceled; one that left
 * a run that waits, a question or a step in doubt is canceled for good, its error kept); `true` otherwise (canceling an
 * already-canceled run is `true` again). A run that does not exist, or is not a workflow run, is refused with
 * `RunNotFoundError`, nothing written.
 */
export async function cancelWorkflowRun(
  journal: JournalLike,
  runId: string,
  opts: { reason?: unknown } = {},
): Promise<boolean> {
  refuseUnknownNames('cancelWorkflowRun', opts, CANCEL_WORKFLOW_RUN_OPTS_NAMES);
  const st = storeOf(journal, 'cancelWorkflowRun');
  const i = { runId, ...(opts.reason !== undefined ? { reason: opts.reason } : {}) };
  if (await runOf(runId, () => st.workflow.cancelRun(i))) return true;
  // A run recorded `failed` that a call works on again: the cancel lands, or its next step would start after it. (A completed run, or
  // one canceled already, is answered `false` as before.)
  return (await st.workflow.readStatus({ runId }))?.status !== 'canceled' && (await st.calls.working({ journal, runId }))
    && (await st.cancel.cancelRun({ ...i, working: true })).outcome === 'canceled';
}

/**
 * LETS A RUN GO THAT NOBODY WORKS ON: a person's word, for a store that cannot answer whether another process lives (no liveness: a
 * custom store, or one opened with it off). There a call whose process died stays on its run and every later call is refused as
 * busy, because running the steps twice is worse than waiting. Make sure first that no process works on the run. `true`: let go,
 * and the next call goes on. `false`, nothing written: no call is on the run, or it is known to be at work.
 */
export async function releaseWorkflowRun(journal: JournalLike, runId: string): Promise<boolean> {
  return storeOf(journal, 'releaseWorkflowRun').calls.release({ journal, runId });
}

/**
 * Reads one run's status. Undefined: the run has none — not a workflow run, or one that is executing: its first attempt before
 * any suspend, or a failed or paused run called again (its own row reads `running` meanwhile).
 */
export async function getWorkflowRunStatus(journal: JournalLike, runId: string): Promise<WorkflowRunStatus | undefined> {
  const r = await storeOf(journal, 'getWorkflowRunStatus').workflow.readStatus({ runId });
  return r === undefined ? undefined : asRunStatus(r);
}

/**
 * Every workflow run's status, optionally filtered by status — answers "which runs are suspended right now, on which
 * step, waiting for which waitId" without touching any run's steps. In the runs' birth order, newest first.
 */
export async function listWorkflowRuns(
  journal: JournalLike,
  opts: { status?: WorkflowRunStatus['status'] } = {},
): Promise<WorkflowRunStatus[]> {
  refuseUnknownNames('listWorkflowRuns', opts, LIST_WORKFLOW_RUNS_OPTS_NAMES);
  const page = await storeOf(journal, 'listWorkflowRuns').workflow.listRuns({ ...(opts.status !== undefined ? { status: opts.status } : {}) });
  return page.items.map(asRunStatus);
}

/**
 * Durable step that waits until a condition (event) is satisfied. If `check` returns a value, that
 * becomes the step's output; if null/undefined, it suspends. `check` typically hooks into @gnldev/events
 * (e.g. searching for an event via listLog).
 */
export function waitFor<O = any>(
  id: string,
  check: (input: any, ctx: StepCtx) => Promise<O | null | undefined> | O | null | undefined,
): Step<any, O> {
  return {
    id,
    run: async (input, ctx) => {
      const v = await check(input, ctx);
      if (v == null) suspendWorkflow(id, { kind: 'event' });
      return v as O;
    },
  };
}

// ── Declarative retry-policy ("try N times → fallback") — common workflow retry-config semantics ──────────────

export interface RetryPolicy<I = any, O = any> {
  /** Attempts per start of the run (the first one included, >=1). */
  attempts: number;
  /** Wait between attempts: a fixed ms value or a function computed from the attempt index (1-based). */
  backoffMs?: number | ((attempt: number) => number);
  /** Step to run when all attempts are exhausted (journaled under its own key). If omitted, throws RetryExhaustedError. */
  fallback?: Step<I, O>;
}

/**
 * An error that says the work IS BEING DONE, or may have been done, somewhere else: a side-effect claim that lives or is not
 * resolved (`StepRetryBlockedError`), a run or a tool call another call executes (`RunBusyError`), a tool call whose effect is
 * not known (`OutcomeUnknownError`, `SideEffectRetryBlockedError`). It says nothing about whether this attempt failed, so a
 * retry spends no attempt on it and never lets the fallback stand in for it: the fallback would do the work a second time.
 * By name, one `cause` deep, as `outcomeWaitOf` reads the outcome question.
 */
const HELD_OR_IN_DOUBT = new Set(['StepRetryBlockedError', 'RunBusyError', 'OutcomeUnknownError', 'SideEffectRetryBlockedError']);
function heldOrInDoubt(e: unknown): boolean {
  for (let x = e as { name?: unknown; cause?: unknown } | null | undefined, i = 0; x && typeof x === 'object' && i < 2; x = x.cause as typeof x, i++) {
    if (typeof x.name === 'string' && HELD_OR_IN_DOUBT.has(x.name)) return true;
  }
  return false;
}
/** A wait between two attempts; an abort of the run's signal ends it early. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal?.aborted) done(); else signal?.addEventListener('abort', done, { once: true });
  });
}

/** All attempts exhausted with no fallback — the last error is in `cause`. */
export class RetryExhaustedError extends Error {
  constructor(
    readonly stepId: string,
    readonly attempts: number,
    readonly cause?: unknown,
  ) {
    super(`@gnldev/workflow: '${stepId}' failed after ${attempts} attempts.`);
    this.name = 'RetryExhaustedError';
  }
}

/** A loop used up its `maxIters` rounds and its condition never ended it. Carries no output of the loop. */
export class LoopExhaustedError extends Error {
  constructor(
    readonly stepId: string,
    readonly maxIters: number,
  ) {
    const rounds = maxIters > 0 ? Math.ceil(maxIters) : 0;
    super(
      rounds > 0
        ? `@gnldev/workflow: loop '${stepId}' ran ${rounds} ${rounds === 1 ? 'round' : 'rounds'} and its condition never ended it. Raise \`maxIters\` and run the same runId again: finished rounds are not repeated.`
        : `@gnldev/workflow: loop '${stepId}' ran no rounds because \`maxIters\` is ${maxIters}. Set \`maxIters\` to 1 or more and run the same runId again.`,
    );
    this.name = 'LoopExhaustedError';
  }
}

/**
 * Wraps a step with a retry-policy — drop-in: carries the same `id`, used everywhere in
 * `then/branch/parallel` just like an unwrapped step; a SUCCESSFUL output is still journaled
 * under the step's own key.
 *
 * Determinism/durable notes:
 * **`attempts` are counted per START of the run**, on the step's own row, one atomic add after each failed attempt. A crash, a
 *   wait, a pause or a handover to another process does not start them over. A FAILED run that is started again gives every
 *   step without an output its attempts back, whoever starts it: a person, the scheduler, a queue. So a scheduled workflow
 *   tries at most `attempts` x the trigger's `maxAttempts` times.
 * **A wait is not an error** (`WorkflowSuspended`), nor is a step held by another attempt, or one whose effect is not known:
 *   they pass outward as they are, spend no attempt and never lead to the fallback.
 * **A fallback that has begun stays the way**: a later start goes on with it, never back to the step it stands in for.
 * **The fallback is journaled separately** (`endStep(policy.fallback)`): if the fallback runs and
 *   then crashes, it does NOT re-run on resume. The step being retried must be idempotent if it has
 *   side effects, or use a durable tool internally (the INSIDE of an attempt is not journaled — only
 *   the counter and the final output are).
 */
export function retry<I = any, O = any>(s: Step<I, O>, policy: RetryPolicy<I, O>): Step<I, O> {
  if (!(policy.attempts >= 1)) throw new Error(`@gnldev/workflow: retry('${s.id}') requires attempts >= 1`);
  const retried: Step<I, O> = {
    id: s.id,
    // FAZ-1: the wrapper carries the wrapped step's durability — a sideEffect step keeps its
    // write-ahead claim under retry (the claim then covers the whole attempt sequence: one claim,
    // N in-process attempts, and a crash mid-sequence still resolves through recover/blocked).
    ...(s.durability ? { durability: s.durability as StepDurability } : {}),
    run: ownBody(async (input, ctx): Promise<Ended<O>> => {
      const st = storeOf(ctx.journal, 'a retried workflow step');
      const ref: StepRef = { runId: ctx.runId, stepKey: stepKeyOf(ctx.keyPrefix, s.id) };
      /** Said of whatever ends this once every attempt so far is known to have done nothing: then it is no doubt about the effect. */
      const nothingDone = s.durability?.sideEffect ? { effect: 'did-not-happen' as const } : {};
      const by = callOf(ctx)?.by;
      const claim = CLAIMS.get(ctx);
      /**
       * MAY THE NEXT BODY START? Asked before the first attempt and after every wait between two: the process may have been frozen, and
       * the run gone on in another. One read tells the cancel, the call on the run, and whether the step's claim is still this one's.
       */
      const enter = async (): Promise<StepRow | undefined> => {
        const at = claim ? await claim.enter(by) : await st.workflow.enterStep({ ...ref, ...by });
        if (at.step?.output) return at.step; // answered meanwhile (a person's verdict): that is the step's output
        const no = refusalOf(ctx, ref, s.id, at.canceled ? 'canceled' : at.taken && by ? 'taken' : at.moved ? 'moved' : undefined, at.canceled?.reason);
        if (no !== undefined) throw no;
        return at.step;
      };
      /** A write between two attempts: refused, with nothing written, to a call that has lost the run or the claim. */
      const write = async <T>(ask: (mine: { mine?: unknown }) => Promise<T | AttemptRefusal>): Promise<T> => {
        const r = claim ? await claim.alone((mine) => ask({ mine })) : await ask({});
        if (typeof r !== 'object' || r === null) return r as T;
        const no = r as AttemptRefusal;
        throw refusalOf(ctx, ref, s.id, no.outcome, no.outcome === 'canceled' ? no.reason : undefined);
      };
      let row: StepRow | undefined;
      try { row = await enter(); } catch (error) { return { error, ...nothingDone }; }
      if (row?.output) return { output: fromStepRecord(row.output.value) as O };
      let used = row?.attempts ?? 0; // resume: consumed attempts are counted
      let lastErr: unknown;
      const effect = s.durability?.sideEffect ? s.durability : undefined;
      // A FALLBACK THAT BEGAN IS THE WAY: it may have done the work, so nothing goes back to the step it stands in for.
      const fallbackBegan = policy.fallback !== undefined && row?.fallbackStepKey !== undefined;
      while (!fallbackBegan && used < policy.attempts) {
        const r = await endBody(s, input, ctx);
        if ('output' in r) return r;
        const e = r.error;
        if (e instanceof WorkflowSuspended) return r; // suspension does NOT consume an attempt
        if (e !== undefined && e === abortedAs(ctx)) return r; // the run's signal stopped it before the body: no attempt was made
        // A canceled run (this one, or one the step drives) never runs again: no attempt can change the answer, so none is
        // spent on it and the fallback does not stand in for it.
        if ((e as { name?: unknown } | null)?.name === 'RunCanceledError') return r;
        if (heldOrInDoubt(e)) return r; // being done elsewhere, or perhaps done: no attempt spent, no fallback
        // A sideEffect step's throw leaves the effect UNKNOWN. It runs again only when the step says it did nothing, or
        // `recover()` says so ({done:true} IS the step's output, journaled by the caller). Otherwise the answer goes to the
        // claim around this retry, which asks a person: no attempt is spent, and no fallback runs.
        if (effect && r.effect !== 'did-not-happen') {
          if (!effect.recover || r.effect !== undefined) return r;
          let answer: { done: true; output: unknown } | { done: false };
          try {
            const said = await effect.recover(input, { idempotencyKey: ctx.idempotencyKey ?? `${ctx.runId}:${ref.stepKey}` });
            assertRecoverShape(said, s.id);
            answer = said;
          } catch (error) { return { ...r, effect: { recoverFailed: { error: legible(error) } } }; }
          if (answer.done) return { output: answer.output as O };
        }
        lastErr = e;
        try {
          used = await write((mine) => st.workflow.countAttempt({ ...ref, ...by, ...mine }));
          if (used >= policy.attempts) break;
          if (policy.backoffMs != null) {
            const ms = typeof policy.backoffMs === 'function' ? policy.backoffMs(used) : policy.backoffMs;
            if (ms > 0) await pause(ms, ctx.signal);
          }
          // Each new attempt is a new start of the step: a cancel that landed since stops it here, as at a step boundary.
          stopWhenAborted(ctx);
          const now = await enter();
          if (now?.output) return { output: fromStepRecord(now.output.value) as O };
        } catch (error) { return { error, ...nothingDone }; }
      }
      // Every attempt ended with the effect known not to have happened, so whatever ends this from here is no doubt about it.
      if (policy.fallback) {
        // THE FALLBACK MARKER on the retried step's row names the fallback's stored key beside the counter: the output below is
        // written under the RETRIED step's id (this wrapper carries `s.id`), so it cannot say which of the two produced it. Written
        // BEFORE the fallback runs: once it has begun, a start of the failed run goes on with it and never back to the step.
        try {
          if (!fallbackBegan) {
            stopWhenAborted(ctx);
            const fallbackStepKey = stepKeyOf(ctx.keyPrefix, policy.fallback.id);
            await write((mine) => st.workflow.markFallback({ ...ref, ...by, ...mine, fallbackStepKey }));
          }
        } catch (error) { return { error, ...nothingDone }; }
        const r = await endStep(policy.fallback, input, ctx);
        return 'output' in r ? r : { ...r, ...nothingDone };
      }
      return { error: new RetryExhaustedError(s.id, policy.attempts, lastErr), ...nothingDone };
    }),
  };
  // The counter, the marker and the fallback's own record are written by the body, under `s.id` — the
  // id this retry was created with, whatever a renamed copy is later called. So the way to a second
  // use is a second retry around a renamed step, never a renamed copy of this one.
  const fix = `retry(step('${s.id}-2', <the retried step>.run), <the same policy>) — a renamed copy of the retry itself keeps its attempt counter at '${s.id}:attempts'`;
  const via = (usedAs: string) => (usedAs === s.id ? '' : ` (written by '${usedAs}', a renamed copy of the retry)`);
  BODIES.set(retried.run, {
    kind: 'retry',
    id: s.id,
    claims: (usedAs) => [
      ...(BODIES.get(s.run)?.claims(s.id) ?? []),
      { key: `${s.id}:attempts`, kind: 'exact', from: `retry('${s.id}')'s attempt counter${via(usedAs)}`, fix, owner: s.id, engine: true, effect: "so the second would spend the first one's attempts (and, once they are used up, never run)" },
      { key: `${s.id}:_fallback`, kind: 'exact', from: `retry('${s.id}')'s fallback marker${via(usedAs)}`, fix, owner: s.id, engine: true, effect: "so one use's record of a fallback would be read as the other's" },
      ...(policy.fallback
        ? claimsOf(policy.fallback).map((c) => ({ ...c, from: `${fromOf(c)} (the fallback of retry('${s.id}'))`, fix: `give the fallback '${policy.fallback!.id}' another id` }))
        : []),
    ],
  });
  return retried;
}

/** Start an empty workflow builder. */
export function workflow<I = any>(): Workflow<I, I> {
  return new Workflow<I, I>([]);
}

/**
 * Use a workflow as a NESTED step inside another workflow. Inner steps are namespaced via `keyPrefix`
 * (`${id}:`) → outer/inner steps with the same id don't collide. An inner suspend (sleep/waitFor)
 * propagates outward: the outer `runResumable` catches it, and on resume inner steps replay from
 * their prefixed keys.
 *   outer.then(asStep('payment', paymentWf))   // inner: ${runId}:wf:payment:checkFunds ...
 */
export function asStep<I = any, O = any>(id: string, wf: Workflow<I, O>): Step<I, O> {
  const nested: Step<I, O> = {
    id,
    run: ownBody(async (input: I, ctx) => {
      const inner = { ...ctx, keyPrefix: `${ctx.keyPrefix ?? ''}${id}:` };
      return typeof wf.endNested === 'function' ? wf.endNested(input, inner) : { output: await wf.run(input, inner) };
    }),
  };
  BODIES.set(nested.run, {
    kind: 'asStep',
    id,
    claims: () =>
      wf.build().flatMap((inner) => claimsOf(inner)).map((c) =>
        c.runWide
          ? { ...c, from: `${fromOf(c)} inside asStep('${id}')` }
          : {
              ...c,
              key: `${id}:${c.key}`,
              from: `${fromOf(c)} inside asStep('${id}')`,
              fix: `give the nested workflow its own id: asStep('${id}-2', <the same workflow>)`,
            },
      ),
  });
  return nested;
}

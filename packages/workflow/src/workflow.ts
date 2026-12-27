// Durable deterministic workflow: each step's output is recorded with (runId, stepId) on the store.
// On crash→resume, COMPLETED steps do NOT run again (exactly-once); resumes from where it left off.
// The package imports nothing from @gnldev/durable: the store is reached through the object it is handed (THE LINK).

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
  | { readonly outcome: 'no-run' };
interface StepRef { readonly runId: string; readonly stepKey: string }
/** The store's status of a workflow run, as it answers it. */
type StoredRunStatus = Omit<WorkflowRunStatus, 'status'> & { status: WorkflowRunStatus['status'] | 'forked'; forkedFrom?: { runId: string; fromStepId: string } };
/** The store's workflow domain, the operations this engine calls (@gnldev/durable `store.workflow`). */
interface WorkflowDomain {
  beginRun(i: { runId: string; caller: unknown }): Promise<{ outcome: string }>;
  readStep(i: StepRef): Promise<StepRow | undefined>;
  writeStepOutput(i: StepRef & { output: unknown }): Promise<{ outcome: 'written' } | { outcome: 'lost'; output: unknown } | { outcome: 'no-run' }>;
  claimStep(i: StepRef & { claimTtlMs: number }): Promise<ClaimAnswer>;
  adoptStep(i: StepRef & { seen: SeenClaim }): Promise<boolean>;
  stampStep(i: StepRef & { stamp: 'released' | 'failed'; mine: unknown }): Promise<boolean>;
  countAttempt(i: StepRef): Promise<number>;
  markFallback(i: StepRef & { fallbackStepKey: string }): Promise<boolean>;
  resolveStep(i: StepRef & { claimTtlMs: number; verdict: StepVerdict }): Promise<boolean>;
  putResumePayload(i: { runId: string; waitKey: string; payload: unknown }): Promise<'written' | 'no-run'>;
  readResumePayload(i: { runId: string; waitKey: string }): Promise<{ payload: unknown } | undefined>;
  cancelAtBoundary(i: { runId: string; stepId: string; workflowName?: string }): Promise<{ reason: unknown }>;
  suspendRun(i: { runId: string; stepId: string; waitKey: string; reason?: unknown; workflowName?: string }): Promise<{ suspendSeq: number }>;
  completeRun(i: { runId: string; workflowName?: string; callerEnds?: boolean }): Promise<boolean>;
  failRun(i: { runId: string; error: unknown }): Promise<string>;
  cancelRun(i: { runId: string; reason?: unknown }): Promise<boolean>;
  readStatus(i: { runId: string }): Promise<StoredRunStatus | undefined>;
  listRuns(i: { status?: string }): Promise<{ items: StoredRunStatus[] }>;
  forkRun(i: { sourceRunId: string; fromStepId: string; topLevelStepIds: string[]; dstRunId: string }): Promise<{ dstRunId: string; copiedSteps: string[] }>;
}
interface WorkflowStore {
  readonly workflow: WorkflowDomain;
  readonly cancel: { readCancelFlag(i: { runId: string }): Promise<{ at: number; reason?: unknown } | undefined> };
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
  return { workflow: domain('workflow') as WorkflowDomain, cancel: domain('cancel') as WorkflowStore['cancel'] };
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
 * `'canceled'` — the run's cancel flag was already there at the first step boundary; `'open'` — nothing more is
 * certain. Told to the run's entry after the call (`WorkflowRunLease.ended`, `WorkflowEntryCtx.inputCompared`).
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
  inputCompared?: { ended(known: WorkflowKnownBefore): void };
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
   * This step's own journal key (`<runId>:wf:<keyPrefix><stepId>`) — ENGINE-INJECTED by `runStep`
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
  settle(): Promise<void>;
  /** Told after the call what was known when it began (structurally @gnldev/durable's `RunLease.ended`); never throws. */
  ended?(known: WorkflowKnownBefore): void;
}

/**
 * The run's entry, before its first write. A journal of @gnldev/durable that keeps owners (`beginRun`) admits it there
 * (its owner, the run-id gate, the erasure lease); any other object that carries the link births the run on the store
 * (a birth record of kind `workflow` for the caller's identity; a run that exists is entered as it is).
 */
async function beginRunOn(journal: JournalLike, runId: string, ctx: { identity?: WorkflowRunIdentity; from?: string; input?: unknown; resuming?: boolean }): Promise<WorkflowRunLease | undefined> {
  const begin = (journal as { beginRun?: unknown }).beginRun;
  if (typeof begin === 'function') return ((await begin.call(journal, runId, ctx)) as WorkflowRunLease | void) ?? undefined;
  const st = storeOf(journal, 'a workflow run');
  const id = ctx.identity;
  const caller = id?.kind === 'user' ? { kind: 'user', id: id.id, ...(id.orgId !== undefined ? { orgId: id.orgId } : {}) }
    : id?.kind === 'staff' ? { kind: 'staff', ...(id.orgId !== undefined ? { orgId: id.orgId } : {}) } : { kind: 'unknown' };
  const a = await st.workflow.beginRun({ runId, caller });
  if (a.outcome === 'lost') throw new Error(`@gnldev/workflow: run '${runId.slice(0, 80)}' was begun by another caller at the same moment; nothing was written.`);
  return undefined;
}

/**
 * The input a run's entry hands `beginRun`, or none. A workflow used as a step of another (`asStep`: a key prefix)
 * runs inside its parent's run, under the parent's id, on the previous step's output — a step, not a start, so it
 * brings no input of its own to that run (K-7b B36); a caller that already compared it (`inputCompared`) neither.
 */
const entryInput = (entry: WorkflowEntryCtx, input: unknown): { input?: unknown } =>
  entry.keyPrefix !== undefined || entry.inputCompared !== undefined ? {} : { input };

/**
 * An attempt under its lease: settled after its last write, whichever way it ends — a deletion meanwhile wins over
 * the outcome. When it has settled, the lease's `ended` and the caller's (`inputCompared`) are told what was known
 * when the call began (they only word a warning with it, and never throw into the run).
 */
async function underLease<T>(lease: WorkflowRunLease | undefined, entry: WorkflowEntryCtx, attempt: () => Promise<T>, known: () => WorkflowKnownBefore = () => 'open'): Promise<T> {
  const tell = () => {
    const k = known();
    try { lease?.ended?.(k); } catch { /* advice only */ }
    try { entry.inputCompared?.ended(k); } catch { /* advice only */ }
  };
  let out: T;
  try {
    out = await attempt();
  } catch (e) {
    tell();
    if (lease) await lease.settle();
    throw e;
  }
  tell();
  if (lease) await lease.settle();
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
 * `failRunOnStore`), so the workflow writes the status only and no second ending.
 */
const callerEnds = (entry: WorkflowEntryCtx): boolean => entry.inputCompared !== undefined;

/**
 * A run's ENDING `failed`, when its attempt threw: the store writes it with the error and its counts when the error is
 * the run's failure (the rule every run kind ends by), and nothing for any other (a cancel, an erasure, a refusal). A
 * workflow nested under another run's id (`keyPrefix`) is a step of that run, not its ending; an attempt whose right to
 * run was revoked leaves the run to whoever holds it now; a run whose caller ends it (`callerEnds`) is ended there. The
 * attempt's own error is what the caller gets, whatever the write answers.
 */
async function failedOn(entry: WorkflowEntryCtx, e: unknown): Promise<void> {
  if (entry.keyPrefix !== undefined || callerEnds(entry) || (e as { name?: unknown } | null)?.name === 'ExecutionRevokedError') return;
  try { await storeOf(entry.journal, 'a workflow run').workflow.failRun({ runId: entry.runId, error: e }); } catch { /* the attempt's own error stands */ }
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
 *   Claim stale or `failed` → THE CRASH WINDOW: the effect may or may not have fired. `recover` is
 *     Asked first ("check the external system — did it land?"); without `recover`, the engine refuses
 *     To guess (StepRetryBlockedError with state 'unresolved') instead of silently double-firing.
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
   * crash (default 60s). Calibrate ABOVE the step's real worst-case duration: a too-short TTL lets a
   * resume adopt a step that is still running on another worker (double side effect — the exact thing
   * this exists to prevent); a too-long one only delays recovery after a genuine crash.
   */
  claimTtlMs?: number;
}

const DEFAULT_CLAIM_TTL_MS = 60_000;

/**
 * FAZ-1 — a side-effect step's resume was refused. Two states:
 * 'in-flight': a live claim exists (another worker, or an attempt younger than claimTtlMs) — retry
 *   After the TTL; the block clears on its own.
 * 'unresolved': the previous attempt died inside the crash window (stale claim / stamped `failed`)
 *   And the step has no `recover` — the engine will not guess whether the effect fired. Provide
 *   `recover()` on the step, or resolve it by hand after checking the external system:
 *   `resolveWorkflowStep(journal, err.detail, { kind: 'landed', output })` when the effect landed (the resume
 *   replays that output), `resolveWorkflowStep(journal, err.detail, { kind: 'never-fired' })` when it did not
 *   (the resume adopts the claim and runs the step again).
 * `detail.key` is the step's idempotency key (`<runId>:wf:<keyPrefix><stepId>`); `detail.runId`, `detail.stepId` and
 * `detail.stepKey` (the step's stored key, `wf:<keyPrefix><stepId>`) name the step to resolve.
 */
export class StepRetryBlockedError extends Error {
  constructor(
    stepId: string,
    public readonly detail: { key: string; runId: string; stepId: string; stepKey: string; state: 'in-flight' | 'unresolved'; ageMs?: number; claimTtlMs?: number },
  ) {
    super(
      detail.state === 'in-flight'
        ? `@gnldev/workflow: step '${stepId}' has a live side-effect claim (age ${detail.ageMs ?? '?'}ms < ttl ${detail.claimTtlMs ?? '?'}ms) — another worker may be running it; retry after the TTL.`
        : `@gnldev/workflow: step '${stepId}' died inside the side-effect crash window — the effect may have fired. Provide 'recover()' on the step, or verify the external system and resolve it with resolveWorkflowStep(journal, error.detail, verdict).`,
    );
    this.name = 'StepRetryBlockedError';
  }
}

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
async function readStepRecord(st: WorkflowStore, ref: StepRef): Promise<{ output: unknown } | undefined> {
  const row = await st.workflow.readStep(ref);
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
  return readStepRecord(storeOf(journal, 'readWorkflowStepOutput'), { runId, stepKey });
}

/** The developer's verdict on a step blocked `unresolved`: the effect landed (with its output), or it never fired. */
export type StepVerdict = { kind: 'landed'; output: unknown } | { kind: 'never-fired' };

/**
 * THE HAND EXIT of a side-effect step blocked `unresolved` (`StepRetryBlockedError`): after checking the external
 * system, record what happened. `{ kind: 'landed', output }`: the output is recorded as the step's, and the resume
 * replays it; `{ kind: 'never-fired' }`: the claim is released, and the resume adopts it and runs the step again.
 * Takes the error's `detail` (its `runId` and `stepKey`; `claimTtlMs` when it carries one). `true` when the verdict was
 * written; `false`, writing nothing, when the step is not unresolved (it completed, is in flight, or does not exist).
 */
export async function resolveWorkflowStep(
  journal: JournalLike,
  detail: { runId: string; stepKey: string; claimTtlMs?: number },
  verdict: StepVerdict,
): Promise<boolean> {
  refuseUnknownNames('resolveWorkflowStep', detail, RESOLVE_STEP_DETAIL_NAMES);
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

// Runs a step exactly-once: if its output is recorded, returns it (replay); otherwise runs it and records it
// first-wins.
async function runStep(s: Step, input: any, ctx: StepCtx): Promise<any> {
  const st = storeOf(ctx.journal, 'a workflow step');
  const ref: StepRef = { runId: ctx.runId, stepKey: stepKeyOf(ctx.keyPrefix, s.id) };
  const cached = await readStepRecord(st, ref);
  if (cached) return cached.output;
  // FAZ-1: the step's key, under its run, doubles as its idempotencyKey — injected into ctx so the step body can hand
  // it to external APIs (see StepCtx.idempotencyKey).
  const ctx2: StepCtx = { ...ctx, idempotencyKey: `${ctx.runId}:${ref.stepKey}` };
  if (s.durability?.sideEffect) return runSideEffectStep(st, s, s.durability, input, ctx2, ref);
  return recordStepOutput(st, ref, await runStepBody(s, input, ctx2));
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
async function runSideEffectStep(
  st: WorkflowStore,
  s: Step,
  d: StepDurability,
  input: any,
  ctx: StepCtx,
  ref: StepRef,
): Promise<any> {
  if (ctx.strictSideEffects && typeof d.recover !== 'function') {
    // The critical preset's runtime net (K6): build()-time scanning cannot see a parallel leg's or a
    // nested child's declaration — this point CAN, because every path funnels through runStep.
    throw new Error(
      `@gnldev/workflow: strictSideEffects — step '${s.id}' declares sideEffect without recover(); the crash window must be answered (give recover(), or run without the critical policy).`,
    );
  }
  const ttl = d.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  const key = ctx.idempotencyKey ?? `${ref.runId}:${ref.stepKey}`;
  const blocked = (state: 'in-flight' | 'unresolved', info: { ageMs?: number; claimTtlMs?: number }) =>
    new StepRetryBlockedError(s.id, { key, runId: ref.runId, stepId: s.id, stepKey: ref.stepKey, state, ...info });
  /** Adopt the claim as seen (atomically — two resumes must not both run), then one last read for a sibling's output. */
  const adopt = async (seen: SeenClaim, ageMs?: number): Promise<{ landed: { output: unknown } } | { mine: unknown }> => {
    if (!(await st.workflow.adoptStep({ ...ref, seen }))) throw blocked('in-flight', { ...(ageMs !== undefined ? { ageMs } : {}), claimTtlMs: ttl });
    const row = await st.workflow.readStep(ref);
    return row?.output ? { landed: { output: fromStepRecord(row.output.value) } } : { mine: row?.claimStartedAt };
  };

  let mine: unknown;
  const c = await st.workflow.claimStep({ ...ref, claimTtlMs: ttl });
  switch (c.outcome) {
    case 'claimed':
      mine = (await st.workflow.readStep(ref))?.claimStartedAt;
      break;
    case 'answered':
      return fromStepRecord(c.output); // completed between the cache check and here
    case 'released': {
      // A clean suspend: re-running on resume is the step's documented contract (suspendWorkflow) — adopt and run.
      const a = await adopt(c.seen);
      if ('landed' in a) return a.landed.output;
      mine = a.mine;
      break;
    }
    case 'in-flight':
      throw blocked('in-flight', { ageMs: c.ageMs, claimTtlMs: ttl });
    case 'unresolved': {
      // THE CRASH WINDOW: a stale claim (process death) or a stamped `failed` attempt — the effect
      // May or may not have fired. Ask the external system first; never guess.
      if (!d.recover) throw blocked('unresolved', { ageMs: c.ageMs, claimTtlMs: ttl });
      const r = await d.recover(input, { idempotencyKey: key });
      assertRecoverShape(r, s.id);
      if (r.done) return recordStepOutput(st, ref, r.output);
      // The effect never landed → adopt the claim and execute; a sibling resume's recover({done:true}) writes the
      // OUTPUT without touching the claim, which the read after the adoption sees.
      const a = await adopt(c.seen, c.ageMs);
      if ('landed' in a) return a.landed.output;
      mine = a.mine;
      break;
    }
    default:
      throw new RunNotFoundError(ref.runId);
  }
  try {
    return await recordStepOutput(st, ref, await runStepBody(s, input, ctx));
  } catch (e) {
    // Stamp what we KNOW onto the claim so the resume needn't wait out the TTL: a clean suspend is
    // safe to re-run; a throw means "not in flight, effect uncertain". On THIS claim only — a takeover in between
    // wins, and a stamp failure must never mask the step's own error.
    try {
      if (mine !== undefined) await st.workflow.stampStep({ ...ref, stamp: e instanceof WorkflowSuspended ? 'released' : 'failed', mine });
    } catch {
      /* the step's own error wins */
    }
    throw e;
  }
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

  /** Parallel steps (all receive the same input; output is `{ [stepId]: output }`). Each sub-step is journaled separately. */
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
      run: async (input, ctx) => {
        const entries = await Promise.all(
          // Journal each leg under THIS parallel, for the same reason as branch above: the legs are
          // the caller's steps and may appear in more than one parallel. The returned record is still
          // keyed by the leg's own id, so the output shape does not change.
          // FAZ-1: carry the leg's durability — rebuilding the step as a bare {id, run} silently
          // dropped the claim protocol for a leg the user EXPLICITLY marked sideEffect (heyet blokeri).
          steps.map(async (s) => [s.id, await runStep({ id: `${pid}/${s.id}`, run: s.run, ...(s.durability ? { durability: s.durability } : {}) }, input, ctx)] as const),
        );
        return Object.fromEntries(entries);
      },
    };
    BODIES.set(composite.run, { kind: 'composite', id: pid, claims: () => legClaims().flat() });
    return this.extend<Record<string, any>>(composite);
  }

  /** Conditional branch: cond(input) ? ifStep : elseStep. */
  branch<NO>(cond: (input: O) => boolean, ifStep: Step<O, NO>, elseStep: Step<O, NO>, id?: string): Workflow<I, NO> {
    const bid = id ?? `branch#${this.steps.length}(${ifStep.id}|${elseStep.id})`;
    const composite: Step<O, NO> = {
      id: bid,
      run: async (input, ctx) => {
        // Scope the chosen arm under this branch. The arms are the caller's own steps, so reusing one
        // step object in two branches would otherwise put both under its own id and replay the first.
        const arm = cond(input) ? ifStep : elseStep;
        // FAZ-1: same durability carry as parallel above — an arm marked sideEffect keeps its claim.
        return runStep({ id: `${bid}/${arm.id}`, run: arm.run, ...(arm.durability ? { durability: arm.durability } : {}) }, input, ctx);
      },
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
      run: async (input, ctx) => {
        const list = typeof itemsOf === 'function' ? (itemsOf as (i: O) => IT[])(input) : itemsOf;
        const out: OT[] = [];
        for (let i = 0; i < list.length; i++) {
          out.push(await runStep({ id: `${fid}[${i}]`, run: (it, c) => run(it, i, c) }, list[i], ctx));
        }
        return out;
      },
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
      run: async (input, ctx) => {
        let cur = input;
        for (let iter = 0; iter < max; iter++) {
          cur = await runStep({ id: `${id}#${iter}`, run: (inp, c) => run(inp, iter, c) }, cur, ctx);
          if (!cond(cur, iter)) return cur;
        }
        throw new LoopExhaustedError(id, max);
      },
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
   * Note: if it contains a suspending step (sleep/waitFor), use `runResumable` (run() throws the suspend). */
  async run(input: I, entry: WorkflowEntryCtx): Promise<O> {
    // The input rides along so the journal can tell a run started again with other input (a journal without `beginRun` ignores it).
    const lease = await beginRunOn(entry.journal, entry.runId, { ...ownEntry(entry), ...entryInput(entry, input) });
    const ctx = withIdentity(entry);
    return underLease(lease, entry, async () => {
      let cur: any = input;
      try {
        for (const s of this.steps) {
          await lease?.live();
          cur = await runStep(s, cur, ctx);
        }
      } catch (e) {
        await failedOn(entry, e);
        throw e;
      }
      // The run's ending, as `runResumable`'s: the status `completed` and the run's outcome with its counts, in one
      // transaction (best-effort: the output returned is the source of truth). A workflow nested under another run's
      // id (`asStep`) is a step of that run, not its ending.
      if (entry.keyPrefix === undefined) {
        try { await storeOf(entry.journal, 'run').workflow.completeRun({ runId: entry.runId, callerEnds: callerEnds(entry) }); } catch { /* the run's own result stands */ }
      }
      return cur as O;
    });
  }

  /**
   * Suspend-aware execution: if a step suspends via `suspendWorkflow` (sleep/waitFor/waitForResume),
   * it writes to the journal and returns `{status:'suspended'}`. Calling again with the same runId =
   * resume → completed steps replay, the suspended step is re-evaluated (continues if the event
   * arrived / time elapsed / a resume payload was delivered). Evented + scheduled.
   *
   * Step-through debug: if `opts.maxSteps` is given, only the FIRST maxSteps steps (position-based)
   * run; if a step remains, it returns `{status:'paused', stepId}`. To continue, call again with the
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
    const lease = await beginRunOn(entry.journal, entry.runId, { ...ownEntry(entry), ...entryInput(entry, input), resuming: opts.resume !== undefined });
    const seen: { known: WorkflowKnownBefore } = { known: 'open' };
    return underLease(lease, entry, async () => {
      try {
        return await this.attempt(input, withIdentity(entry), opts, lease, seen, callerEnds(entry));
      } catch (e) {
        await failedOn(entry, e);
        throw e;
      }
    }, () => seen.known);
  }

  /** One attempt of `runResumable`, after its entry. */
  private async attempt(
    input: I,
    ctx: StepCtx,
    opts: { maxSteps?: number; resume?: Record<string, unknown>; signal?: AbortSignal; workflowName?: string },
    lease: WorkflowRunLease | undefined,
    seen?: { known: WorkflowKnownBefore },
    endedByCaller = false,
  ): Promise<WorkflowResult<O>> {
    const limit = opts.maxSteps ?? Infinity;
    const st = storeOf(ctx.journal, 'runResumable');
    const runId = ctx.runId;
    const name = opts.workflowName !== undefined ? { workflowName: opts.workflowName } : {};
    // Deliver typed resume payloads FIRST (last write wins — before consumption an operator may overwrite a
    // wrong payload with a corrected one; after consumption the step's recorded output wins anyway).
    for (const [waitId, payload] of Object.entries(opts.resume ?? {})) {
      if ((await st.workflow.putResumePayload({ runId, waitKey: waitId, payload })) === 'no-run') throw new RunNotFoundError(runId);
    }
    // Engine-injected ctx capabilities (spread-safe: asStep's `{...ctx, keyPrefix}` propagates them).
    const ctx2: StepCtx = {
      ...ctx,
      ...(opts.signal ? { signal: opts.signal } : {}),
      resumeData: async <T,>(waitId: string) => (await st.workflow.readResumePayload({ runId, waitKey: waitId }))?.payload as T | undefined,
    };
    let cur: any = input;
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
      const flag = await st.cancel.readCancelFlag({ runId });
      // The flag was there when the call began: the run was canceled before it (B89; this read is made anyway).
      if (i === 0 && flag !== undefined && seen) seen.known = 'canceled';
      if (flag !== undefined || opts.signal?.aborted) {
        const { reason } = await runOf(runId, () => st.workflow.cancelAtBoundary({ runId, stepId: this.steps[i]!.id, ...name }));
        return { status: 'canceled', stepId: this.steps[i]!.id, reason };
      }
      if (i >= limit) return { status: 'paused', stepId: this.steps[i]!.id, partial: cur };
      const s = this.steps[i]!;
      try {
        cur = await runStep(s, cur, ctx2);
      } catch (e) {
        if (e instanceof WorkflowSuspended) {
          // THE SUSPEND: one write on the store (the status, the step, the wait); its failure is thrown.
          await runOf(runId, () => st.workflow.suspendRun({ runId, stepId: s.id, waitKey: e.waitId, ...(e.reason !== undefined ? { reason: e.reason } : {}), ...name }));
          return { status: 'suspended', stepId: s.id, waitId: e.waitId, reason: e.reason };
        }
        throw e;
      }
    }
    // The status `completed` — best-effort: the WorkflowResult returned is the source of truth.
    try { await st.workflow.completeRun({ runId, ...name, callerEnds: endedByCaller }); } catch { /* the run's own result stands */ }
    return { status: 'completed', output: cur as O };
  }
}

export type WorkflowResult<O = any> =
  | { status: 'completed'; output: O }
  | { status: 'suspended'; stepId: string; waitId?: string; reason?: unknown }
  /** Step-through: the maxSteps limit was reached — `stepId` is the NEXT (not yet run) step; `partial` is the output up to that point. */
  | { status: 'paused'; stepId: string; partial: unknown }
  /** P0.4: the run was canceled (the run's cancel flag or opts.signal) — `stepId` is the step that would have run next. Terminal: resuming returns `canceled` again. */
  | { status: 'canceled'; stepId?: string; reason?: unknown };

/**
 * The mark of the engine's own workflow: it keeps the run's step records itself. @gnldev/durable reads it by name (it
 * cannot import this package) to choose the sentence of its "same id, different input" warning from the object REGISTERED
 * under a name (K-7b B88/B97): an adapter around an engine workflow does not carry it, whatever it calls inside.
 */
Object.defineProperty(Workflow.prototype, Symbol.for('@gnldev/workflow.stepRecords'), { value: true, enumerable: false });

/** Signal that lets a step suspend the workflow (thrown by sleep/waitFor). */
export class WorkflowSuspended extends Error {
  constructor(public readonly waitId: string, public readonly reason?: unknown) {
    super(`workflow suspended: ${waitId}`);
    this.name = 'WorkflowSuspended';
  }
}

/**
 * A step's body, with the one error that is not the step failing read as what it is. An agent run inside the
 * step that waits on a call's OUTCOME QUESTION (@gnldev/durable `OutcomeUnknownError`: "did this call's
 * effect happen?" — a person answers it) is a run waiting on a person, as one suspended on an approval is:
 * the workflow SUSPENDS on it, and the step runs again when the workflow is resumed (the agent's run
 * continues from the answer, it does not run the call again). The engine carries the question; the step
 * author does not have to. By name, one `cause` deep: this package does not depend on @gnldev/durable.
 */
async function runStepBody(s: Step, input: any, ctx: StepCtx): Promise<any> {
  try {
    return await s.run(input, ctx);
  } catch (e) {
    for (let x = e as { name?: unknown; message?: unknown; detail?: unknown; cause?: unknown } | null | undefined, i = 0; x && typeof x === 'object' && i < 2; x = x.cause as typeof x, i++) {
      if (x.name === 'OutcomeUnknownError') {
        const detail = (x.detail ?? {}) as { key?: unknown; toolCallId?: unknown; toolName?: unknown };
        throw new WorkflowSuspended(`outcome:${String(detail.key ?? s.id)}`, {
          kind: 'outcome', message: typeof x.message === 'string' ? x.message : undefined,
          ...(detail.key !== undefined ? { key: detail.key } : {}), ...(detail.toolCallId !== undefined ? { toolCallId: detail.toolCallId } : {}),
          ...(detail.toolName !== undefined ? { toolName: detail.toolName } : {}),
        });
      }
    }
    throw e;
  }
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
  /** `forked`: a run `forkWorkflowRun` made, not run yet. */
  status: 'suspended' | 'completed' | 'canceled' | 'forked';
  /** Suspended: the step waiting. Canceled: the step that would have run next. */
  stepId?: string;
  /** Suspended: the waitId to address in `runResumable({ resume: { [waitId]: … } })`. */
  waitId?: string;
  reason?: unknown;
  /** FLOW-08: the workflow's registered name (from `runResumable`'s opts), when the caller provided one. */
  workflowName?: string;
  /** A fork: the run and the step it was forked from. */
  forkedFrom?: { runId: string; fromStepId: string };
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
    ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.workflowName !== undefined ? { workflowName: r.workflowName } : {}),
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
 * Durably cancels a workflow run: the run's cancel (its flag, checked by `runResumable` before EVERY step — reaches
 * runs in-flight on OTHER workers at their next step boundary — the cancel of every run it delegated to, and the
 * run's ending), and its status `canceled`. Terminal: a canceled run refuses to resume forever after. Never deletes
 * recorded steps — they stay replayable/inspectable. Returns `false` (no-op) if the run had already COMPLETED
 * (nothing left to cancel); `true` otherwise (canceling an already-canceled run is `true` again). A run that does not
 * exist, or is not a workflow run, is refused with `RunNotFoundError`, nothing written.
 */
export async function cancelWorkflowRun(
  journal: JournalLike,
  runId: string,
  opts: { reason?: unknown } = {},
): Promise<boolean> {
  refuseUnknownNames('cancelWorkflowRun', opts, CANCEL_WORKFLOW_RUN_OPTS_NAMES);
  const st = storeOf(journal, 'cancelWorkflowRun');
  return runOf(runId, () => st.workflow.cancelRun({ runId, ...(opts.reason !== undefined ? { reason: opts.reason } : {}) }));
}

/** Reads one run's status (undefined: the run has none — not a workflow run, or still mid-flight without a suspend). */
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
  /** Total attempt count (including the first run, >=1). */
  attempts: number;
  /** Wait between attempts: a fixed ms value or a function computed from the attempt index (1-based). */
  backoffMs?: number | ((attempt: number) => number);
  /** Step to run when all attempts are exhausted (journaled under its own key). If omitted, throws RetryExhaustedError. */
  fallback?: Step<I, O>;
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

// ── Retry counter ──
// THE COUNTER is the retried step's row's `attempts`, read with the step and added to by one atomic add after each
// failed attempt (two workers cannot read the same value and overwrite each other; increments accumulate).
async function readAttempts(st: WorkflowStore, ref: StepRef): Promise<number> {
  return (await st.workflow.readStep(ref))?.attempts ?? 0;
}

/**
 * Wraps a step with a retry-policy — drop-in: carries the same `id`, used everywhere in
 * `then/branch/parallel` just like an unwrapped step; a SUCCESSFUL output is still journaled
 * under the step's own key.
 *
 * Determinism/durable notes:
 * **The attempt counter lives in the journal** (`<runId>:wf:<id>:attempts`) → doesn't start over
 *   on crash-resume; the "total N attempts" guarantee is kept independent of process deaths. A step
 *   that was already exhausted in a previous run goes straight to the fallback (if any) on resume —
 *   it does NOT retry N more times.
 * **Suspension (WorkflowSuspended) is not an error** — it propagates outward as-is without consuming
 *   an attempt (sleep/waitFor work correctly inside retry too).
 * **The fallback is journaled separately** (`runStep(policy.fallback)`): if the fallback runs and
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
    run: async (input, ctx) => {
      const st = storeOf(ctx.journal, 'a retried workflow step');
      const ref: StepRef = { runId: ctx.runId, stepKey: stepKeyOf(ctx.keyPrefix, s.id) };
      let used = await readAttempts(st, ref); // resume: consumed attempts are counted
      let lastErr: unknown;
      while (used < policy.attempts) {
        try {
          return await runStepBody(s, input, ctx);
        } catch (e) {
          if (e instanceof WorkflowSuspended) throw e; // suspension does NOT consume an attempt
          lastErr = e;
          used += 1;
          await st.workflow.countAttempt(ref);
          // FAZ-1: a sideEffect step's throw leaves the effect UNCERTAIN — the exact ambiguity the
          // crash-window state machine refuses to guess about. An in-process re-fire must clear the
          // SAME bar: consult recover between attempts ({done:true} → that IS the step's output,
          // journaled by the caller; {done:false} → certified not-landed, the next attempt may fire).
          // Without recover there is no honest way to re-run a non-idempotent body — the error
          // propagates (the claim's `failed` stamp then routes the cross-process resume through the
          // same recover/blocked discipline).
          if (s.durability?.sideEffect) {
            if (!s.durability.recover) throw e;
            const idempotencyKey = ctx.idempotencyKey ?? `${ctx.runId}:${ref.stepKey}`;
            const r = await s.durability.recover(input, { idempotencyKey });
            assertRecoverShape(r, s.id);
            if (r.done) return r.output as O;
          }
          if (used < policy.attempts && policy.backoffMs != null) {
            const ms = typeof policy.backoffMs === 'function' ? policy.backoffMs(used) : policy.backoffMs;
            if (ms > 0) await new Promise((r) => setTimeout(r, ms));
          }
        }
      }
      if (policy.fallback) {
        const out = (await runStep(policy.fallback, input, ctx)) as O;
        // The fallback's output is written under the RETRIED step's id (this wrapper carries `s.id`), so the output
        // cannot say which of the two produced it: THE FALLBACK MARKER on the retried step's row names the fallback's
        // stored key beside the counter. Written after the fallback, so a crash in between leaves no claim of a
        // substitution that never ran; the repeat on resume writes the same value.
        await st.workflow.markFallback({ ...ref, fallbackStepKey: stepKeyOf(ctx.keyPrefix, policy.fallback.id) });
        return out;
      }
      throw new RetryExhaustedError(s.id, policy.attempts, lastErr);
    },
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
    run: (input, ctx) => wf.run(input as I, { ...ctx, keyPrefix: `${ctx.keyPrefix ?? ''}${id}:` }),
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

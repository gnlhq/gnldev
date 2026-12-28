// Whether a run ended well, recorded where an operator can find it.
//
// Nothing used to record it. Status was DERIVED from the journal's entries — 'suspended' if any tool
// record was suspended, otherwise 'completed' — and a run that threw writes no entry saying so. A 401
// on the first call, a cost ceiling tripping at step 3, a guard rejection: all of them read back as
// 'completed', and exportRun handed them to OTel with SpanStatusCode.OK and $0 of cost. The one signal
// an operator most needs was the one the system could not express.
//
// So each terminal boundary writes what happened, on the store (B5-S2): the admission writes `running`, "complete" and
// "fail" write the ending in the run's ending transaction (R5's rules, fenced by the attempt's epoch). A store that
// refuses the ending's write fails the call that ended the run: it is the run's record, not an advisory counter.
import type { Journal, RunOutcomeRecord } from './journal.js';
import { runFailedWith } from './run-failures.js';
import { maskSecrets, RunBusyError, RunUnfinishedError, CALLER_CONFLICT_CODES, safeUpstreamUrl, safeUpstreamBody } from './errors.js';
import type { TurnHalf } from './store/messages/types.js';
import type { FailedStep } from './store/steps/types.js';
import type { ByCall } from './store/admission/types.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { enterWork, hasLeft, lastToLeave, owedTo, type OwedFailure } from './process-liveness.js';
import { isWait, stepHeldElsewhere } from './contract/outcome.js';
export { attemptEndOf } from './contract/outcome.js';


/**
 * Errors that mean "this run did not run", not "this run failed".
 *
 * RunBusyError: another worker holds the lock — THAT worker owns the outcome, and stamping 'failed'
 *   From here would overwrite a live run's record with the story of a caller who never got in.
 * CompensatedRunError / RunCanceledError: terminal refusals. The run was deliberately unwound or
 *   Cancelled; those are their own states, and calling them failures loses that distinction.
 *   RunCanceledError specifically records NOTHING from here, and that is not an omission: the error
 *   Only exists because `cancelAgentRun` journaled the flag, and that is the call that writes
 *   {status:'canceled'}. Writing again from the throw site would be a second machine for one fact —
 *   Racing the first, on a path (the mid-flight model-step gate) that fires once per worker that
 *   Notices. One writer, at the choke point that knows the ORIGINAL decision's timestamp.
 * RunErasedError: the run was DELETED while this worker ran it (erasure-fence.ts). Recording anything
 *   for it would write the run back — the exact thing the fence exists to stop.
 * RunThreadMismatchError: the caller's own mistake (a runId re-used for a different thread), asserted
 *   Before the attempt does anything — never a verdict on how the run itself went. Critically, this
 *   RunId may already carry a 'completed' outcome from a PRIOR, correctly-scoped attempt; classifying
 *   The mismatch as a failure would let a later, wrong call overwrite that earlier success with
 *   'failed' (measured: run.ts's assertThreadOwnership fires before runStarted/resolveApprovals for
 *   The same reason — see its own doc — but the outer catch here is the second half of that fix).
 *
 * ThreadOwnerMismatchError: the same shape as the sibling above, one axis over — a request that
 *   names a SUBJECT the thread does not belong to. Also asserted before the attempt does anything,
 *   also on a runId that may already carry someone else's 'completed'. It was added to this set the
 *   day the check was written, because the first version of that check ran LATER (inside memory
 *   prep) and was measured turning a victim's completed run into 'failed' — an authorisation
 *   refusal writing into the history of the person it refused.
 *
 * RunTargetMismatchError: the third member of the same family, and the one with the most to lose. The
 *   RunId belongs to a WORKFLOW or a BATCH ITEM — a live run with its own record, written by its own
 *   Machinery. An agent-path call against it is refused before it reads anything; stamping 'failed'
 *   From here would put an agent verdict on a workflow's outcome, which is precisely the
 *   Cross-contamination the refusal exists to prevent.
 *
 * RunOwnerMismatchError: the ThreadOwnerMismatch precedent, one address over — a stranger addressing
 *   a DERIVED run (`run1_<digest>`) that belongs to somebody else. It joins this set on the day the
 *   check is written rather than after the same measurement is taken twice: the derived namespace is
 *   exactly where a stranger CAN spell a live run's id (the digest is computable), so the refused
 *   call arrives against an id that very often already carries the owner's 'completed'. Letting it
 *   through as a failure would mean the leak we just refused still edits the victim's history.
 *
 * Matched by name rather than by instanceof: cancel.ts/compensation.ts import from run.ts's side of
 * the graph, and importing THOSE back here would be a cycle. `errors.ts` is not on that side — it
 * imports nothing at all, and this file already reads `RunBusyError` from it — so the table there is
 * reachable, and it is the same set by construction.
 *
 * DERIVED, not restated. `CALLER_CONFLICT_CODES` names the refusals the CALLER caused; none of them
 * is the run failing, because the run was never re-entered. Restating them here listed six of ten,
 * and the two reachable omissions cost the owner's outcome: measured on 0.6.0, a completed run
 * re-driven with a different prompt answered 409 (the guard worked) and flipped to `failed`. A
 * conflict added to the table from now on is classified correctly without anyone editing this line.
 *
 * The two that are NOT caller conflicts stay written out: a compensation and a cancel are deliberate
 * lifecycle ends, not somebody being refused.
 *
 * OutcomeUnknownError: a call's outcome is unknown and the run WAITS for it — a person's answer to the
 *   outcome question, a late attempt's report, recover(). Recorded 'failed', the run left every list that
 *   shows what waits (`pendingWork` reads open runs) while its question was still open; recorded nothing,
 *   it reads as it did when this attempt began (`running`) and `gnl pending` lists the call.
 *
 * AttemptLost: another call works on the same run and answered a model step of it first. That call ends the run.
 */
const NOT_A_RUN_FAILURE = new Set([...Object.keys(CALLER_CONFLICT_CODES), 'CompensatedRunError', 'RunCanceledError', 'RunErasedError', 'RunDrainedError', 'OutcomeUnknownError', 'AttemptLost']);

/**
 * How a run's error relates to its outcome record. RunBusyError alone cannot answer this — it is
 * thrown at two very different moments, and the audit measured the blanket exclusion getting the
 * second one wrong:
 *
 *   'not-a-failure'  — terminal refusals (compensated/canceled) and the LOCK-ACQUISITION refusal:
 *                      this caller never got in, the run belongs to whoever holds the lock, and
 *                      stamping anything from here would overwrite a live run's story.
 *   'contended'      — a MID-FLIGHT RunBusyError: this worker got in, ran, and met a live claim. When
 *                      another call works on the same run, the claim is that call's, and so is the run's
 *                      ending; when nobody else does (the claim is another run's), this call was the run's
 *                      only one, and the run failed with it (`failRunOnStore` tells the two apart).
 *   'failure'        — everything else: the run genuinely ended badly.
 *
 * The lock site marks its own throw (atLockAcquisition) — the one place that knows which case it is.
 */
export function classifyRunError(err: unknown): 'failure' | 'contended' | 'not-a-failure' {
  if (err instanceof RunBusyError) {
    return (err as { atLockAcquisition?: boolean }).atLockAcquisition ? 'not-a-failure' : 'contended';
  }
  const name = (err as { name?: string } | null)?.name;
  return name && NOT_A_RUN_FAILURE.has(name) ? 'not-a-failure' : 'failure';
}

/**
 * Whether `err`, thrown out of `runId`'s own work, is that run's failure (`classifyRunError`). ANOTHER run's cancel is, and so
 * is another run's lost attempt: a step or a member whose run ended so did not do its work, and nothing else ends the run that
 * drove it.
 */
export function failsRun(err: unknown, runId: string): boolean {
  // A workflow run that WAITS has not failed (`Workflow.run` throws the wait, and has recorded it), and one whose step another
  // live attempt holds says nothing about how it ends: that attempt does.
  if (isWait(err) || stepHeldElsewhere(err, runId)) return false;
  // ANOTHER run that is held elsewhere: the step that needed it did not do its work, and nobody else ends this run.
  if (err instanceof RunBusyError) { const d = err as { atLockAcquisition?: boolean; runId?: unknown }; if (d.atLockAcquisition && typeof d.runId === 'string' && d.runId !== runId) return true; }
  if (classifyRunError(err) === 'failure') return true;
  const e = err as { name?: unknown; runId?: unknown } | null | undefined;
  return (e?.name === 'RunCanceledError' || e?.name === 'AttemptLost') && typeof e.runId === 'string' && e.runId !== runId;
}

/** Whether `err` says another call of run `runId` answered a step of it first (`AttemptLost`): the run goes on, and that call ends it. */
export function lostAttempt(err: unknown, runId: string): boolean {
  const e = err as { name?: unknown; runId?: unknown } | null | undefined;
  return e?.name === 'AttemptLost' && e.runId === runId;
}

export function isRunFailure(err: unknown): boolean {
  return classifyRunError(err) === 'failure';
}

/** Message only — the stack can carry file paths and argument values into a record an operator reads. */
function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  try { return String(err); } catch { return 'unknown error'; }
}

/**
 * The error's TYPE, beside its message: what a reader groups failures by ("every RateLimitError this
 * week") without parsing prose. `name` when the class set one, else the constructor's — a subclass
 * that forgot `this.name = ...` still reads as itself rather than as 'Error'. Absent for a non-Error throw.
 */
function errorNameOf(err: unknown): { errorName?: string; errorCode?: string; errorStatus?: number; errorUrl?: string; errorBody?: string; errorModel?: string; errorProvider?: string } {
  if (!(err instanceof Error)) return {};
  const ctor = (err as { constructor?: { name?: unknown } }).constructor?.name;
  const name = err.name && err.name !== 'Error' ? err.name : typeof ctor === 'string' && ctor ? ctor : err.name;
  // The two facts a NAME cannot carry, read off the error as thrown (never parsed from the message):
  // a system/driver `code` ('ECONNRESET', '57P01') — a plain `Error` from the network reads apart from
  // a plain `Error` from host code only by it — and an HTTP `statusCode`, which separates a provider's
  // 429/503 (try later) from its 400/401 (this request, this key). A retry wrapper's is its last error's.
  const last = (err as { lastError?: unknown }).lastError as { statusCode?: unknown; code?: unknown } | undefined;
  const code = (err as { code?: unknown }).code ?? last?.code;
  const status = (err as { statusCode?: unknown }).statusCode ?? last?.statusCode;
  // Only an HTTP failure has these (an `APICallError`'s url / responseBody): masked and bounded before they are stored.
  const src = (typeof (err as { statusCode?: unknown }).statusCode === 'number' ? err : last) as { url?: unknown; responseBody?: unknown } | undefined;
  const url = typeof status === 'number' ? safeUpstreamUrl(src?.url) : undefined;
  const body = typeof status === 'number' ? safeUpstreamBody(src?.responseBody) : undefined;
  const mark = (err as { upstreamModel?: unknown; upstreamProvider?: unknown }).upstreamModel !== undefined ? err : last;
  const model = (mark as { upstreamModel?: unknown } | undefined)?.upstreamModel;
  const provider = (mark as { upstreamProvider?: unknown } | undefined)?.upstreamProvider;
  return {
    ...(name ? { errorName: String(name).slice(0, 120) } : {}),
    ...(typeof code === 'string' && /^[\w.-]{1,40}$/.test(code) ? { errorCode: code } : {}),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { errorStatus: status } : {}),
    ...(url !== undefined ? { errorUrl: url } : {}),
    ...(body !== undefined ? { errorBody: body } : {}),
    ...(typeof model === 'string' ? { errorModel: model } : {}),
    ...(typeof provider === 'string' ? { errorProvider: provider } : {}),
  };
}

/** An error's text as a run's record keeps it, the run's own and each failed step's: at most this long, and masked BEFORE it is cut (a cut secret is no longer known for one). */
const STORED_MESSAGE_MAX = 2000;
export const storedMessage = (text: string): string => maskSecrets(text.slice(0, 10 * STORED_MESSAGE_MAX)).slice(0, STORED_MESSAGE_MAX);

/** The store's error fields of a failed outcome (`outcome_error`), as today's record held them. `steps`: a workflow run's, told by its engine beside the error (never read off it: two runs may throw one object). */
export function outcomeErrorOf(err: unknown, steps?: readonly FailedStep[]): { error: string; failedSteps?: readonly FailedStep[] } & ReturnType<typeof errorNameOf> {
  return { error: storedMessage(messageOf(err)), ...errorNameOf(err), ...(steps ? { failedSteps: steps.map((s) => ({ ...s, message: storedMessage(s.message) })) } : {}) };
}

/**
 * "complete" (§8) for THIS attempt (`attemptEpoch`, the epoch its admission or takeover gave it), on the store, in ONE
 * transaction: the outcome `completed`, the run's returned `output` (I:27), THE ENDING PACKAGE with the ending's counts
 * (usage, daily stats: once per run, by the package's marks) and the executor's record `running -> ending` when an
 * executor holds the run. A store that refuses the write throws, and the caller fails with it (a failing outcome write
 * is never a silent success). `stale` (another attempt ended the run), `ended` (canceled), `yielded` (a newer outcome
 * stands) and `no-run` write nothing and are answered, not thrown. A journal with no store port is refused.
 *
 * WHO MAY WRITE A RUN'S ENDING, for every door. A run's attempts share its recorded steps, each answered once, so the one that
 * reached the run's end holds the run's answer, whichever attempt entered last: while the run is `running` its completion is
 * written, under the attempt number the run has now (as a model step is claimed under it, durable-model.ts). Refused for its
 * number, the answer went to its caller and the run's record stayed `running` for good. A whole answer ends a run that another
 * attempt recorded `failed` too: the failure was one call's, the answer is the run's. A run that has COMPLETED keeps its answer (the
 * store writes nothing and answers `completed`), and a canceled one its cancel.
 * `by`: the workflow call that brings it, taken off the run's row with it.
 * `stoppedBy`: the call that brings this ending stopped before the answer, by its own `stopWhen` with tool calls still to go on from.
 * That is an ending as a failure is one: written only by the last call to leave the run, and `lost` while another works on it.
 * @internal — engine plumbing shared with the GNL door; gnl builds its argument, no host writes it.
 */
export async function completeRunOnStore(
  journal: Journal, runId: string, attemptEpoch: number,
  opts: { output?: { text: string; processed: boolean }; thread?: { threadId: string; user?: TurnHalf; produced: TurnHalf; taintHashes?: readonly string[] }; stoppedBy?: object; by?: ByCall } = {},
): Promise<'completed' | 'yielded' | 'stale' | 'ended' | 'thread-not-live' | 'no-run' | 'lost'> {
  const s = await scopeOf(journal, 'completeRun');
  const write = async (epoch: number) => (await s.store.endings.completeRun({ ...s.at, runId, attemptEpoch: epoch, ...(opts.by ? { by: opts.by } : {}), ...(opts.output ? { output: opts.output } : {}), ...(opts.thread ? { thread: opts.thread } : {}) })).outcome;
  const { stoppedBy } = opts;
  if (stoppedBy === undefined) return whileRunning(s, runId, attemptEpoch, write, undefined, true);
  const last = async () => (await lastToLeave(journal, runId, stoppedBy)).last;
  try { return (await last()) ? await whileRunning(s, runId, attemptEpoch, write, last) : 'lost'; } finally { hasLeft(stoppedBy); }
}

/**
 * Writes an ending; refused for its attempt number while the run still runs, again under the number the run has now. `may`: asked
 * before each such retry, AFTER that number is read, so a call that enters once it has answered makes the write stale again.
 * `overFailed`: a run recorded `failed` takes it too.
 */
async function whileRunning<T extends string>(s: StoreScope, runId: string, attemptEpoch: number, write: (epoch: number) => Promise<T>, may?: () => Promise<boolean>, overFailed = false): Promise<T> {
  let wrote = await write(attemptEpoch);
  for (let i = 0; wrote === 'stale' && i < 3; i++) {
    const row = await s.store.endings.readCompletion({ ...s.at, runId });
    if (!row || (row.outcome !== 'running' && !(overFailed && row.outcome === 'failed')) || (may && !(await may()))) break;
    wrote = await write(row.attemptEpoch);
  }
  return wrote;
}

/**
 * "fail" (§8) for THIS attempt, on the store, in ONE transaction (THE ENDING PACKAGE at level 1, the ending's counts). A store
 * that refuses the write throws.
 *
 * WHO MAY WRITE IT (`completeRunOnStore`'s rule, for a failure): a failure ends the run only when no other call works on it, so
 * THE LAST CALL TO LEAVE a run that still runs writes it (`lastToLeave`), whichever attempt entered last.
 *   - `lost`: nothing written. Another call works on the run: it goes on there, or fails with that call; a failure left to it
 *     (this one, unless it only says that another call is ahead) is what it writes if it does not go on either.
 *   - the last one writes its own failure. One that lost its attempt (`AttemptLost`), or met a claim of a call that has left
 *     since, has none of its own: it writes the one left to it. None was (the other call worked in another process, or
 *     was stopped): the run ended unfinished (`RunUnfinishedError`), unless it waits for a person or its executor goes on with it.
 *   - `taken`: nothing written. Another call took the workflow run over from this one (`how.by`): how it ends is that call's to say.
 * `call`: the call that works on the run (`HandFace.call`, `workOn`), of every door of the engine; without it nobody can say who
 * else works on the run, and an older attempt's failure is not written (`stale`).
 *
 * ACROSS PROCESSES a call of `runDurable`, `streamDurable`, a network and a batch item is seen by its `host` row (a workflow run has one
 * call at a time, workflow-call.ts). Two that leave in two processes at the same moment may both be told they are the last: a failure may then be recorded while the other PROCESS still works. The run's whole answer, when it
 * comes, ends it `completed` all the same, and a cancel meanwhile stops it (`cancelAgentRun`). @internal
 */
export async function failRunOnStore(journal: Journal, runId: string, attemptEpoch: number, err: unknown, call?: object, how: FailingHow = {}): Promise<'failed' | 'yielded' | 'stale' | 'no-run' | 'lost' | 'taken'> {
  const lost = lostAttempt(err, runId);
  if (!call) return lost ? 'lost' : failing(await scopeOf(journal, 'failRun'), runId, { error: err, ...how }, how.by)(attemptEpoch);
  const own = !lost && classifyRunError(err) !== 'contended';
  const s = await scopeOf(journal, 'failRun');
  const failure: OwedFailure = { error: err, ...(how.failedSteps ? { failedSteps: how.failedSteps } : {}) };
  const leave = () => lastToLeave(journal, runId, call, own ? failure : undefined);
  try {
    if (lost) return await leftUnended(s, runId, leave, how.by);
    const { last, owed } = await leave();
    if (!last) return 'lost';
    return await whileRunning(s, runId, attemptEpoch, failing(s, runId, own || !owed ? failure : owed, how.by), async () => (await leave()).last);
  } finally { hasLeft(call); }
}

/**
 * A CALL THAT WORKS ON A RUN through a door that holds no unit and is no one function (a workflow's own entry): counted from here to
 * `leave`. `fail` records the run's failure by the rule above, and says whether it did (`taken`: another call has the run); nothing for an error that is not the run's own (`failsRun`). @internal
 */
export function callOnRun(journal: Journal, runId: string, by?: ByCall): { fail(error: unknown, failedSteps?: readonly FailedStep[]): Promise<boolean | 'taken'>; leave(): void } {
  const call = {};
  return {
    leave: enterWork(journal, runId, call),
    fail: async (error, failedSteps) => {
      if (!failsRun(error, runId)) return false;
      runFailedWith(error); // a door answers it as the run's failure, not as the caller's bad request
      const epoch = await currentAttemptEpoch(journal, runId);
      if (epoch === undefined || epoch < 1) return false;
      const wrote = await failRunOnStore(journal, runId, epoch, error, call, { ...(failedSteps ? { failedSteps } : {}), ...(by ? { by } : {}) });
      return wrote === 'taken' ? 'taken' : wrote === 'failed';
    },
  };
}

/** The log line of a workflow step that failed while others beside it still work (its message masked, as on the run's record). @internal */
export function sayStepFailed(i: { runId: string; stepId: string; error: unknown; working: readonly string[]; inDoubt?: true }): void {
  const name = i.error instanceof Error ? `${i.error.name}: ` : '';
  const why = `${name}${maskSecrets(messageOf(i.error)).split('\n')[0]!.slice(0, 300)}`;
  if (i.inDoubt) { console.warn(`@gnldev/workflow: run '${i.runId}': side-effect step '${i.stepId}' threw (${why}), and nobody can say whether its effect happened. The run waits for an answer: resolveWorkflowStep.`); return; }
  console.warn(`@gnldev/workflow: run '${i.runId}': step '${i.stepId}' failed (${why}). The run ends failed when ${i.working.map((w) => `'${w}'`).join(', ')} ${i.working.length > 1 ? 'have' : 'has'} stopped.`);
}

/** A call that was stopped from outside leaves its run: a failure left to it is written if it is the last one there. @internal */
export async function leaveRunOnStore(journal: Journal, runId: string, call: object, by?: ByCall): Promise<void> {
  if (!owedTo(call)) return;
  try { await leftUnended(await scopeOf(journal, 'failRun'), runId, () => lastToLeave(journal, runId, call), by); } finally { hasLeft(call); }
}

/** What a failure's writer knows beside the error, of a workflow run: the steps that failed with it, and the call it is. */
interface FailingHow { readonly failedSteps?: readonly FailedStep[]; readonly by?: ByCall }
const failing = (s: StoreScope, runId: string, f: OwedFailure, by?: ByCall) => async (epoch: number) =>
  (await s.store.steps.failRun({ ...s.at, runId, attemptEpoch: epoch, error: outcomeErrorOf(f.error, f.failedSteps), ...(by ? { by } : {}) })).outcome;

/** Whether the run waits: for an approval, or a person's word on a call whose effect is not known. */
async function waitsOf(s: StoreScope, runId: string): Promise<boolean> {
  const w = await s.store.reads.pendingWork({ ...s.at, runId, isLive: async () => true });
  return w.running.length > 0 || w.inDoubt.length > 0 || w.awaitingApproval.length > 0 || w.overWaiting.length > 0;
}
/**
 * Whether a failure of a call's setup leaves run `runId` to nobody: no executor holds its record (one would give the run back and start
 * it again) and it waits for nothing (a refused answer leaves the question open). @internal
 */
export async function leftToNobody(journal: Journal, runId: string): Promise<boolean> {
  const s = await scopeOf(journal, 'failRun');
  const row = await s.store.endings.readCompletion({ ...s.at, runId });
  return row !== undefined && row.execStatus === null && !(await waitsOf(s, runId));
}
/** @internal */
export const runWaits = async (journal: Journal, runId: string): Promise<boolean> => waitsOf(await scopeOf(journal, 'pendingWork'), runId);

/** Ends a run its last call leaves with no failure of its own (`failRunOnStore`). `lost`: the run has ended, waits, or goes on. */
async function leftUnended(s: StoreScope, runId: string, leave: () => ReturnType<typeof lastToLeave>, by?: ByCall): Promise<'failed' | 'yielded' | 'stale' | 'no-run' | 'lost' | 'taken'> {
  if (!(await leave()).last) return 'lost';
  const row = await s.store.endings.readCompletion({ ...s.at, runId });
  if (row?.outcome !== 'running' || row.execStatus !== null) return 'lost';
  const { last, owed } = await leave(); // again: a call may have entered before the number was read (`whileRunning`)
  if (!last) return 'lost';
  if (await waitsOf(s, runId)) return 'lost'; // what it waits for says how it goes on
  const failure: OwedFailure = owed ?? { error: new RunUnfinishedError(runId, 0, undefined, 'left') };
  return whileRunning(s, runId, row.attemptEpoch, failing(s, runId, failure, by), async () => (await leave()).last);
}

/**
 * The run's current attempt epoch on the store (`runs.attempt_epoch`), or undefined for a run with no row: what a
 * caller with no admission of its own (a workflow's runner, a tool door's call) fences its ending with.
 */
export async function currentAttemptEpoch(journal: Journal, runId: string): Promise<number | undefined> {
  const s = await scopeOf(journal, 'readCompletion');
  return (await s.store.endings.readCompletion({ ...s.at, runId }))?.attemptEpoch;
}

/** The recorded outcome (the store's `runs.outcome`), or undefined for a run with none. */
export async function readRunOutcome(journal: Journal, runId: string): Promise<RunOutcomeRecord | undefined> {
  try {
    const s = await scopeOf(journal, 'readRunOutcome');
    return await s.store.reads.readRunOutcome({ ...s.at, runId });
  } catch {
    return undefined;
  }
}

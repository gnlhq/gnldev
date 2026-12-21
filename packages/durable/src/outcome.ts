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
import { RunBusyError, CALLER_CONFLICT_CODES, safeUpstreamUrl, safeUpstreamBody } from './errors.js';
import type { TurnHalf } from './store/messages/types.js';
import { scopeOf } from './store-scope.js';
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
 */
const NOT_A_RUN_FAILURE = new Set([...Object.keys(CALLER_CONFLICT_CODES), 'CompensatedRunError', 'RunCanceledError', 'RunErasedError', 'RunDrainedError', 'OutcomeUnknownError']);

/**
 * How a run's error relates to its outcome record. RunBusyError alone cannot answer this — it is
 * thrown at two very different moments, and the audit measured the blanket exclusion getting the
 * second one wrong:
 *
 *   'not-a-failure'  — terminal refusals (compensated/canceled) and the LOCK-ACQUISITION refusal:
 *                      this caller never got in, the run belongs to whoever holds the lock, and
 *                      stamping anything from here would overwrite a live run's story.
 *   'contended'      — a MID-FLIGHT RunBusyError: this worker got in, ran, and was fenced out by a
 *                      concurrent executor of the same run. Recording nothing left the run reading
 *                      'completed'; recording 'failed' outright could bury the survivor's earlier
 *                      Success. So the caller records a failure that may only FILL ABSENCE — if the
 *                      Survivor has written (or later writes) a verdict, that verdict stands.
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

/** The store's error fields of a failed outcome (`outcome_error`), as today's record held them. */
export function outcomeErrorOf(err: unknown): { error: string } & ReturnType<typeof errorNameOf> {
  return { error: messageOf(err), ...errorNameOf(err) };
}

/**
 * "complete" (§8) for THIS attempt (`attemptEpoch`, the epoch its admission or takeover gave it), on the store, in ONE
 * transaction: the outcome `completed`, the run's returned `output` (I:27), THE ENDING PACKAGE with the ending's counts
 * (usage, daily stats: once per run, by the package's marks) and the executor's record `running -> ending` when an
 * executor holds the run. A store that refuses the write throws, and the caller fails with it (a failing outcome write
 * is never a silent success). `stale` (another attempt holds the run), `ended` (canceled), `yielded` (a newer outcome
 * stands) and `no-run` write nothing and are answered, not thrown. A journal with no store port is refused.
 * @internal — engine plumbing shared with the GNL door; gnl builds its argument, no host writes it.
 */
export async function completeRunOnStore(
  journal: Journal, runId: string, attemptEpoch: number,
  opts: { output?: { text: string; processed: boolean }; thread?: { threadId: string; user?: TurnHalf; produced: TurnHalf; taintHashes?: readonly string[] } } = {},
): Promise<'completed' | 'yielded' | 'stale' | 'ended' | 'thread-not-live' | 'no-run'> {
  const s = await scopeOf(journal, 'completeRun');
  return (await s.store.endings.completeRun({ ...s.at, runId, attemptEpoch, ...(opts.output ? { output: opts.output } : {}), ...(opts.thread ? { thread: opts.thread } : {}) })).outcome;
}

/**
 * "fail" (§8) for THIS attempt, on the store, in ONE transaction (THE ENDING PACKAGE at level 1, the ending's counts).
 * A fenced-out attempt (`stale`) writes nothing: the surviving executor's verdict stands. A store that refuses the
 * write throws. @internal
 */
export async function failRunOnStore(journal: Journal, runId: string, attemptEpoch: number, err: unknown): Promise<'failed' | 'yielded' | 'stale' | 'no-run'> {
  const s = await scopeOf(journal, 'failRun');
  return (await s.store.steps.failRun({ ...s.at, runId, attemptEpoch, error: outcomeErrorOf(err) })).outcome;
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

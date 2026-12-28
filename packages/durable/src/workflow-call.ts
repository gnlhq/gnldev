// ONE CALL EXECUTES A WORKFLOW RUN AT A TIME, across calls and processes (docs/errors/run_busy.md).
//
// The steps of a run that are not marked `sideEffect` keep no claim: two calls on one run ran such a step twice, and the
// second one's refusal at a marked step ended a run `failed` whose first call went on to finish it. So the call that
// executes a run is named on the run's row (`holder_process_id`, `holder_hold_id`; store/admission `RunCall`), and a second
// call is refused (`RunBusyError`, `atLockAcquisition`) with nothing run and nothing written.
//
// What it costs: nothing on a start and at an ending or a wait, where it travels in the write the store makes anyway; one
// statement where a call enters a run and writes nothing else (a run that waited, or one a process left behind).
//
// Whether the call on the row still lives is asked of who wrote it (liveness.ts `holderIsLive`: this process knows its own
// calls, another process answers by its liveness), never of its age, so a run whose process died is entered as soon as that
// is known. WHEN NOBODY CAN ANSWER (no liveness for the store) THE CALL COUNTS AS AT WORK, however old: a body that renews its own
// claim writes no activity of the run, and a silent run may be one long body. A person lets it go (`releaseRunCall`).
//
// A CALL MAY LOSE ITS RUN: read as dead while it was only cut off, it finds another one on the row when it comes to write. Every write of
// the holder columns names its call (`ByCall`): it takes off only that one, and it writes no wait, pause or failure over another's run.
//
// AN ANSWER GIVEN MEANWHILE (`resume`) IS KEPT. It is written to its wait, and the caller is told the run is busy and its answer
// kept (`answersKept`): the call that works reads it when it gets there, or finds it as it suspends (the suspend looks for one
// in its own transaction) and goes on. An answer written after that suspend finds no call on the row, and enters the run itself.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Journal } from './journal.js';
import type { ByCall, RunCall } from './store/admission/types.js';
import { RunHeldError, StoreFormatError, StorePortMissingError, StoreValueError } from './store/errors.js';
import { RunBusyError, RunInsideItselfError, runBusyMessage } from './errors.js';
import { classifyRunError } from './outcome.js';
import { outsideBody } from './body-scope.js';
import { bindOwnLiveness, giveBack, procStampFor, storeOf } from './process-liveness.js';
import { holderIsLive, holdHere, newHoldId, releaseHold } from './liveness.js';
import { scopeOf } from './store-scope.js';

/**
 * WHAT THE CALLER RUNS INSIDE: the calls that execute a run, and the bodies of their steps. The workflow a call drives (the registry's,
 * an adapter's) enters its run as part of that call, not as a second one; the body of a step that calls its own run is refused. Both WHILE
 * THAT CALL, OR THAT BODY, IS AT WORK. The context follows whatever the body started, so a timer it armed still finds it long after:
 * `working` is false then, and its call is one of its own, like any other's.
 */
interface InsideCall { readonly runId: string; readonly store: unknown; readonly scope: unknown; readonly holdId: string; readonly step: boolean; working: boolean }
const INSIDE = new AsyncLocalStorage<readonly InsideCall[]>();
const placeOf = (journal: unknown) => ({ store: storeOf(journal), scope: (journal as Record<symbol, unknown>)[Symbol.for('@gnldev/durable.orgScope')] });
/** The innermost of them that is of this run: a step's body, or the call itself. */
function insideOf(journal: unknown, runId: string): InsideCall | undefined {
  const at = placeOf(journal);
  return [...(INSIDE.getStore() ?? [])].reverse().find((c) => c.runId === runId && c.store === at.store && c.scope === at.scope);
}
async function runInside<T>(c: InsideCall, work: () => T | Promise<T>): Promise<T> {
  try { return await INSIDE.run([...(INSIDE.getStore() ?? []), c], work); } finally { c.working = false; }
}
/** Runs the body of a step of run `runId`, for the workflow engine: until it has ended, a call it makes on that run is refused. @internal */
export function insideStep<T>(journal: unknown, runId: string, work: () => T | Promise<T>): Promise<T> {
  const c = insideOf(journal, runId);
  return c?.working ? runInside({ ...c, step: true, working: true }, work) : (async () => work())();
}

/** A call that executes a run, from its entry until it leaves. @internal */
export interface WorkflowCall {
  /** Runs `work` as part of this call. */
  within<T>(work: () => Promise<T>): Promise<T>;
  /** What the run's own writes say of who makes them (store/admission `ByCall`); none for a call that executes nothing (the run has ended). */
  readonly by?: ByCall;
  /** The call is over. `written`: the run's ending, wait or pause was written, which took the call off the row. */
  leave(written: boolean): Promise<void>;
}
const NO_CALL: WorkflowCall = { within: (work) => work(), leave: async () => {} };

/**
 * Enters run `runId` as the call that executes it. `enter` makes the entry's write with the call on it, and answers whether it
 * was written (`false`: the run has ended and only replays, or the call is part of the one that executes it). @internal
 */
export async function enterAsCall<T>(
  journal: Journal, runId: string, answers: Readonly<Record<string, unknown>> | undefined, enter: (call: RunCall | undefined) => Promise<{ held: boolean; entered: T }>,
): Promise<{ call: WorkflowCall; entered: T }> {
  const inside = insideOf(journal, runId);
  // A BODY OF THE RUN'S OWN STEPS CALLS THE RUN: refused. It would come to that very step, and run the steps beside it a second time.
  if (inside?.working && inside.step) throw new RunInsideItselfError(runId);
  if (inside?.working) return { call: { ...NO_CALL, by: { holdId: inside.holdId } }, entered: (await enter(undefined)).entered };
  await bindOwnLiveness(journal);
  const holdId = newHoldId();
  holdHere(holdId, journal); // before it is written: no reader here sees it written and not held
  const { proc } = procStampFor(journal) as { proc?: string };
  let over: string | undefined;
  let kept = false;
  try {
    for (;;) {
      try {
        const { held, entered } = await enter({ holdId, ...(proc !== undefined ? { processId: proc } : {}), ...(over !== undefined ? { over } : {}) });
        if (!held) { releaseHold(holdId, journal); return { call: NO_CALL, entered }; }
        const call = heldCall(journal, runId, holdId);
        if (kept) {
          try {
            const s = await scopeOf(journal, 'runWorkflow');
            await s.store.workflow.dropAnsweredAgain({ ...s.at, runId, waitKeys: Object.keys(answers!) });
          } catch (e) { await call.leave(false); throw e; }
        }
        return { call, entered };
      } catch (e) {
        if (!(e instanceof RunHeldError) || e.runId !== runId) throw e;
        const { holder } = e;
        const alive = await holderIsLive({ proc: holder.processId, hold: holder.holdId }, journal);
        if (alive === false) { over = holder.holdId; continue; }
        // The answer first, then the question again: whoever suspended before the answer was written has left the row by now.
        if (answers && !kept && Object.keys(answers).length > 0) {
          const s = await scopeOf(journal, 'runWorkflow');
          for (const [waitKey, payload] of Object.entries(answers)) await s.store.workflow.putResumePayload({ ...s.at, runId, waitKey, payload, meanwhile: true });
          kept = true;
          continue;
        }
        throw busy(runId, kept ? Object.keys(answers!) : [], alive === undefined);
      }
    }
  } catch (e) {
    releaseHold(holdId, journal);
    // An entry whose answer was lost may have been written all the same (a dropped connection at its commit): the row would name a call that
    // is not there. A refusal wrote nothing.
    if (classifyRunError(e) === 'failure') await giveBack(holdId, journal, () => leaveRow(journal, runId, holdId), { owed: true });
    throw e;
  }
}
const leaveRow = async (journal: Journal, runId: string, holdId: string): Promise<void> => {
  try {
    const s = await scopeOf(journal, 'runWorkflow');
    await s.store.workflow.leaveRun({ ...s.at, runId, holdId });
  } catch (e) {
    // Refused for what was asked, not for the store's state: no later try is answered otherwise, and nothing was written by such a call.
    if (e instanceof StorePortMissingError || e instanceof StoreValueError || e instanceof StoreFormatError) return;
    throw e;
  }
};

function heldCall(journal: Journal, runId: string, holdId: string): WorkflowCall {
  const here: InsideCall = { runId, ...placeOf(journal), holdId, step: false, working: true };
  return {
    by: { holdId },
    within: (work) => outsideBody(() => runInside(here, work)),
    leave: async (written) => {
      here.working = false;
      releaseHold(holdId, journal); // over in this process at once, whether or not the write below lands
      if (written) return;
      // OWED UNTIL IT LANDS: the row names this process, and while the process lives every other one reads the call as at work. A
      // store that is down refuses the write exactly when a call ends without its ending: tried again in the background, for as
      // long as the store is away. It changes only a row that still names this call (`leaveRun`), so one that moved on ends it.
      await giveBack(holdId, journal, () => leaveRow(journal, runId, holdId), { owed: true });
    },
  };
}

/**
 * What a call is told whose run another one took over (it was judged gone: its process had lost its session, or a person let the run
 * go): it writes no wait, pause or failure over the other's, and starts no further step. `cause`: what it would have ended the run with. @internal
 */
export function takenOver(runId: string, cause?: unknown): RunBusyError {
  const e = new RunBusyError(runBusyMessage(`workflow run '${runId}' was taken over by another call while this one worked on it: how it goes on is that call's`), { runId, atLockAcquisition: true });
  if (cause !== undefined) Object.defineProperty(e, 'cause', { value: cause, enumerable: false, configurable: true, writable: true });
  return e;
}

/**
 * A PERSON SAYS THAT NOBODY WORKS ON THE RUN: its call is taken off the row, and the next call goes on. For a store whose processes nobody can answer
 * for (no liveness): a call whose process died stays on the row, and age is no proof, so it is never taken over by itself.
 * False, nothing written: no call is on the run, or it is known to be at work. @internal
 */
export async function releaseRunCall(journal: Journal, runId: string): Promise<boolean> {
  await bindOwnLiveness(journal);
  const s = await scopeOf(journal, 'releaseWorkflowRun');
  const holder = await s.store.workflow.readCall({ ...s.at, runId });
  if (!holder || (await holderIsLive({ proc: holder.processId, hold: holder.holdId }, journal)) === true) return false;
  return s.store.workflow.leaveRun({ ...s.at, runId, holdId: holder.holdId });
}

function busy(runId: string, answersKept: readonly string[], unanswered: boolean): RunBusyError {
  const e = new RunBusyError(runBusyMessage(`workflow run '${runId}' is already running: another call works on it`
    + (answersKept.length ? ` (the answer to ${answersKept.map((k) => `'${k}'`).join(', ')} is kept, and that call goes on with it)` : '')
    + (unanswered ? '. This store cannot say whether that call\'s process still lives. If you know that it does not, let the run go: releaseWorkflowRun (@gnldev/workflow)' : '')), { runId, atLockAcquisition: true });
  if (answersKept.length) Object.defineProperty(e, 'answersKept', { value: answersKept, enumerable: true });
  return e;
}

/** The entry of a run that writes nothing else: the call alone (`takeRun`). @internal */
export async function takeRunAsCall(journal: Journal, runId: string, call: RunCall | undefined): Promise<boolean> {
  if (!call) return false;
  const s = await scopeOf(journal, 'runWorkflow');
  const a = await s.store.workflow.takeRun({ ...s.at, runId, ...call });
  if (a.outcome === 'held') throw new RunHeldError(runId, a.holder);
  return a.outcome === 'taken';
}

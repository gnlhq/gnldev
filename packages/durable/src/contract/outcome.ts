// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.
import { continuesElsewhere, revokedWhy } from './execution-grant.js';

/**
 * WHETHER AN ATTEMPT THAT THREW COUNTS — the one answer a queue worker and a scheduler give before they
 * spend an attempt of a unit (a job, a fire) on an error:
 *
 *   'released' — this process gave the unit up, it did not fail: it is draining (RunDrainedError: "another
 *                process continues it") or cannot judge other processes right now (LivenessUnavailableError,
 *                retryable). The attempt is given back and nothing is recorded; the unit stays due for a
 *                process that is not leaving — or this one, shortly. Counted, a drain dead-lettered the
 *                job on its last attempt and failed the trigger, and nobody continued them (audit C4/C5).
 *                The store's format check (StoreFormatError, a store not upgraded) is NOT decided
 *                here: the name alone decides nothing, and this function reads no store. A worker asks only when this answers
 *                'attempt' (`ownStoreRefusesUpgrade`, ../upgrade-refusal.ts): the worker asks its own store;
 *                the worker's own → the unit's run was neither born nor continued, so it WAITS for `gnl upgrade` with no
 *                attempt spent (queue `onError` hears it, the scheduler warns); another store's (the unit's code wrote to
 *                it) → an ordinary 'attempt'.
 *   'deferred' — the unit's OWN run is already executing elsewhere: the engine refused this caller AT LOCK
 *                ACQUISITION of `unitRunId` (RunBusyError `atLockAcquisition`, its `runId`). Nothing was tried;
 *                it comes back later. Any OTHER run being busy is not the unit's run executing elsewhere: the
 *                unit's own code ran (and may have done its work) before it called that run, so it is an
 *                attempt — counted, bounded by maxAttempts. Read as a deferral, a handler that called a
 *                run held for good by a frozen process re-ran its effect on every poll and never
 *                dead-lettered (audit R2-5).
 *   'erased'   — the unit's OWN run was deleted (RunErasedError of `unitRunId`): refused at its birth, or
 *                stopped while it ran. It can never run again under that id, so no attempt is left to
 *                spend: the unit ends now, failed, with that error — retried, it reported a deletion
 *                "while it was running" on every attempt of a run that no longer ran (e2e F1). Another
 *                run deleted under the unit is the unit's own code failing: an attempt.
 *   'waits'    — a run the unit drives waits on a call's OUTCOME question (OutcomeUnknownError: "did its effect
 *                happen?" — a person answers it). Not a failure and not an attempt: the unit ends its delivery
 *                as it does for a run suspended on an approval (a queue job `done`, a scheduler fire
 *                rescheduled with the same run id), and the run continues from the answer.
 *   'swept'    — the unit's OWN run was retention-swept (RunSweptError of `unitRunId`, run-tombstone.ts): its id
 *                refuses a repeat, and the unit's code did not run. Not an attempt either, but not an end:
 *                a unit that can choose another id (a trigger's next fire) does; one that cannot (a queued
 *                job) treats it as the attempt it is.
 *                The asymmetry is intended: 'swept' is answered only for the unit's OWN run id (another run swept
 *                under the unit is the unit's own code failing: an attempt), while 'waits' is answered for any
 *                run the unit drives, a child's outcome question included (the person's answer continues it).
 *   'attempt'  — everything else: the unit's own code ran and failed — a time limit (`timeout`) or a cancel
 *                that stopped it included (execution-grant.ts); a lost lease or a release is 'released'.
 *
 * By name, one `cause` deep (a library may wrap what it rethrows): a host with two resolved copies of
 * this package must not get a different answer from a failed `instanceof`.
 */
export function attemptEndOf(err: unknown, unitRunId: string): 'released' | 'deferred' | 'erased' | 'waits' | 'swept' | 'attempt' {
  // Its right to execute was revoked (execution-grant.ts): released or taken by another holder → the work
  // continues elsewhere, nothing of it ended here. A time limit or a cancel is the unit's own attempt.
  const why = revokedWhy(err);
  if (why !== undefined) return continuesElsewhere(why) ? 'released' : 'attempt';
  for (let e = err as { name?: unknown; atLockAcquisition?: unknown; runId?: unknown; cause?: unknown } | null | undefined, i = 0; e && typeof e === 'object' && i < 2; e = e.cause as typeof e, i++) {
    if (e.name === 'RunDrainedError' || e.name === 'LivenessUnavailableError') return 'released';
    if (e.name === 'RunBusyError' && e.atLockAcquisition === true && e.runId === unitRunId) return 'deferred';
    if (e.name === 'RunErasedError' && e.runId === unitRunId) return 'erased';
    if (e.name === 'OutcomeUnknownError') return 'waits';
    if (e.name === 'RunSweptError' && (e as { detail?: { runId?: unknown } }).detail?.runId === unitRunId) return 'swept';
  }
  return 'attempt';
}

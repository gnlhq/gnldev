// @gnldev/scheduler/workflow-waker — P2-waker closes the "suspend and hope
// someone polls" gap in @gnldev/workflow. `sleep(id, untilMs)`/`waitFor` suspend a run and rely on
// someone re-calling `runResumable` to wake it up — this builds a real waker on the store's waits (B8: "mark a wait
// woken"): a self-rescheduling poll loop (`createPollLoop`, the SAME shared core `createScheduler` uses — see
// index.ts) that asks the store for the due waits of each suspended run's CURRENT suspend point and calls the
// host-supplied `resume` for each.
//
// The waker does NOT know how to rebuild a workflow instance — it has no `workflows: {}` registry.
// `resume(runId, status)` is host-supplied and closes over whatever registry (e.g. `createGnl` /
// a plain `Workflow` map) actually knows how to call `runResumable` again for that run.
import { attemptEndOf } from '@gnldev/durable/contract';
import { randomUUID } from 'node:crypto';
import { createPollLoop } from '@gnldev/durable';
import type { PollLoop } from '@gnldev/durable/contract';
import { workflowWakerOf } from '@gnldev/durable/scheduler-store';
import { rootJournal } from './root-journal.js';
import type { WorkflowRunStatus } from '@gnldev/workflow';
import { refuseUnknownNames } from '@gnldev/options';
import { CREATE_WORKFLOW_WAKER_NAMES } from './option-names.js';

/**
 * THE WAKE HOLD: the run's hold of kind `waker` on the store, held for the length of ONE `resume()` and released after
 * it, however it ends. The hold names this process (as a run's lock does): a holder that never gives it back (its
 * process died inside `resume()`) is passed as soon as its process is judged dead, and the run is woken again; a live
 * holder keeps it whatever its age. This life decides only when the store has no process liveness to ask. A suspend
 * point is marked woken only after a `resume()` that returned. A `resume()` that threw without ending the run (the host was
 * not ready, the store could not be reached) is asked again on a later tick; one whose step's error ENDED the run (status
 * `failed`) is not: the run left its suspend point, and only a caller runs it again. Give a step that may fail for a moment
 * `retry`.
 */
const WAKE_HOLD_TTL_MS = 60_000;

export interface WorkflowWakerOptions {
  /** The ROOT store's journal: an object that carries the store's link (the store, `storage.runs`, `toJournal(storage)`). */
  journal: object;
  /**
   * Host-supplied resume: the waker does not know how to rebuild a workflow instance, so it hands
   * the runId + registry record back to the host, which typically calls the matching workflow's
   * `runResumable(input, { runId, journal }, opts)` again (completed steps replay from the journal;
   * the suspended step re-evaluates and either continues or suspends again).
   */
  resume: (runId: string, status: WorkflowRunStatus, where?: { orgId: string }) => Promise<unknown>;
  /**
   * Organizations to scan besides the root. A workflow started inside an organization sleeps in its
   * partition (`org:<id>:wfrun:…`), which a scan of the root never sees — it was never woken. For each
   * one found, `resume` is called with `{ orgId }`, so it can resume on that organization's instance.
   * A list, or a function asked on every tick (e.g. read from your organization registry).
   */
  orgs?: string[] | (() => string[] | Promise<string[]>);
  /** Poll interval (ms). Default 5000. */
  intervalMs?: number;
  /**
   * Random delay (0..jitterMs) added BEFORE each tick's scan — spreads multiple waker instances'
   * polls apart so they don't all hit the journal in lockstep. Does NOT push a time-based sleep
   * PAST its `untilMs`: the due-check reads `Date.now()` AFTER the jitter delay, so a run only
   * ever wakes at-or-after its scheduled time (may be noticed up to `jitterMs` later, never earlier
   * than what a poll interval would already allow). Default 0 (off).
   */
  jitterMs?: number;
  /**
   * Evented (`waitFor`) and HITL (`waitForResume`) suspends have NO time signal — the waker cannot
   * tell whether the event/payload has arrived. Default (false): SKIP them entirely (only time-based
   * sleeps are woken). Opt-in `true`: resume them too, on every tick they remain suspended. Honest
   * cost: since a still-not-ready evented run is at a NEW suspend point (`suspendSeq`, and thus a
   * fresh wake) every time `resume()` re-suspends it, this means one `resume()` round-trip (and
   * whatever `check()`/host work it triggers) PER TICK PER still-suspended evented run, for as long
   * as it stays unresolved — a busy-poll, not a push. Fine for a handful of runs; expensive at scale
   * (prefer delivering the event directly, e.g. `runResumable({ resume })`, when you can).
   */
  wakeEvented?: boolean;
  /**
   * Per-run error hook. Default (omitted): swallowed — `console.warn` ONCE per runId per
   * failure-streak (a success, or the run moving on, resets the streak) so a stuck run doesn't spam
   * logs every tick. The tick loop never dies from a `resume()` throw either way (matches
   * `createPollLoop`'s "the chain doesn't die" contract).
   */
  onError?: (runId: string, error: unknown) => void;
}

export interface WorkflowWakerTickResult {
  /** Runs whose `resume()` was called (this waker held their wake lock for it) and was let into the run. */
  resumed: number;
  /** Due waits whose run had moved on by the time this waker held it (woken by another, resumed, canceled). */
  skipped: number;
  /** Due runs another waker is resuming right now (it holds their wake lock), or another call executes: tried again on a later tick. */
  busy: number;
  /** `resume()` calls that threw (swallowed — see `onError`), the run's own failure among them. Included in `resumed` (the call WAS made). */
  errored: number;
}

export interface WorkflowWaker {
  /** One pick+wake pass. `now`: the due test's clock (default: the store's). Exposed for tests/manual driving. */
  tick(now?: number): Promise<WorkflowWakerTickResult>;
  start(): void;
  stop(): void;
}

/**
 * Creates a durable sleep/event waker for @gnldev/workflow suspended runs. `start()`/`stop()` mirror
 * `createScheduler`'s lifecycle (a self-rescheduling `setTimeout` chain via `createPollLoop` — no
 * dangling timer after `stop()`).
 */
export function createWorkflowWaker(opts: WorkflowWakerOptions): WorkflowWaker {
  refuseUnknownNames('createWorkflowWaker', opts, CREATE_WORKFLOW_WAKER_NAMES);
  const { resume } = opts;
  // The waker reads the ROOT and reaches organizations through `orgs` (R18): handed an organization's journal it is refused.
  const store = workflowWakerOf(rootJournal(opts.journal, 'createWorkflowWaker'), 'createWorkflowWaker');
  const intervalMs = opts.intervalMs ?? 5000;
  const jitterMs = opts.jitterMs ?? 0;
  const wakeEvented = opts.wakeEvented ?? false;
  const onError = opts.onError;
  // Warn-once-per-failure-streak bookkeeping (default onError path only) — a run that starts
  // succeeding (or stops showing up as suspended) drops out of the map, so a LATER failure streak
  // warns again.
  const failStreak = new Map<string, number>();
  const owner = `waker-${Math.random().toString(36).slice(2, 10)}`;

  async function tick(now?: number): Promise<WorkflowWakerTickResult> {
    const out: WorkflowWakerTickResult = { resumed: 0, skipped: 0, busy: 0, errored: 0 };
    const orgList = typeof opts.orgs === 'function' ? await opts.orgs() : (opts.orgs ?? []);
    // The due test's clock: `now` when given, else the store's (a `time` wait is due at or after its `untilMs`); an
    // `event` or `resume` wait only with `wakeEvented`; only the waits of each run's CURRENT suspend point.
    const due = await store.pick({ orgs: orgList, ...(now !== undefined ? { now } : {}), wakeEvented });
    for (const d of due) {
      // Per organization: two organizations may each have a run with this id.
      const streakKey = `${d.orgId}\u0000${d.runId}`;
      const token = randomUUID();
      if (!(await store.hold(d.orgId, d.runId, owner, token, WAKE_HOLD_TTL_MS))) {
        out.busy++;
        continue;
      }
      try {
        // Decided under the hold, never from the pick: another waker may have woken this suspend point since — the run
        // has moved on.
        const cur = (await store.status(d.orgId, d.runId)) as WorkflowRunStatus | undefined;
        if (cur?.status !== 'suspended' || cur.suspendSeq !== d.suspendSeq) {
          out.skipped++;
          continue;
        }
        out.resumed++;
        try {
          await (d.orgId === '' ? resume(d.runId, cur) : resume(d.runId, cur, { orgId: d.orgId }));
          // "mark a wait woken": this suspend point was woken (a resume that threw marks nothing: woken again later).
          await store.woken(d.orgId, d.runId, d.waitKey, d.suspendSeq);
          failStreak.delete(streakKey);
        } catch (err) {
          // The run was canceled: it is never resumed, so this suspend point is over and no later tick asks it again.
          if ((err as { name?: unknown; runId?: unknown } | null)?.name === 'RunCanceledError' && (err as { runId?: unknown }).runId === d.runId) {
            await store.woken(d.orgId, d.runId, d.waitKey, d.suspendSeq);
            failStreak.delete(streakKey);
            continue;
          }
          // Not this resume's to report: another call executes the run (tried again on a later tick), or the run waits again
          // (`Workflow.run` throws the wait it recorded).
          const end = attemptEndOf(err, d.runId);
          if (end === 'deferred') { out.resumed--; out.busy++; continue; }
          if (end === 'waits') { failStreak.delete(streakKey); continue; }
          out.errored++;
          if (onError) {
            onError(d.runId, err);
          } else {
            const streak = (failStreak.get(streakKey) ?? 0) + 1;
            failStreak.set(streakKey, streak);
            if (streak === 1) {
              console.warn(`@gnldev/scheduler: workflow-waker resume('${d.runId}') failed (chain continues):`, err);
            }
          }
        }
      } finally {
        await store.release(d.orgId, d.runId, token).catch(() => undefined);
      }
    }
    return out;
  }

  const loop: PollLoop = createPollLoop(
    async () => {
      if (jitterMs > 0) await new Promise((r) => setTimeout(r, Math.floor(Math.random() * jitterMs)));
      const r = await tick();
      return r.resumed > 0;
    },
    { pollMs: intervalMs, backoff: false }, // sleep waking is timing-critical, same rationale as createScheduler's default
  );

  return {
    tick,
    start: loop.start,
    stop: loop.stop,
  };
}

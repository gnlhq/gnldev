// P2-waker (AUDIT-R2): createWorkflowWaker closes the "suspend and hope someone polls"
// gap — sleep(id, untilMs)/waitFor suspend a @gnldev/workflow run and NOTHING re-drives it on its own.
// This waker scans the P0.4 suspended-run registry (listWorkflowRuns) and calls a host-supplied
// `resume` for runs that are actually due, the same poll-loop pattern @gnldev/scheduler already uses
// for cron/interval/at triggers.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { workflow, step, sleep, waitFor, getWorkflowRunStatus, type WorkflowRunStatus } from '@gnldev/workflow';
import { createWorkflowWaker } from '../src/index.js';
import { scopeOf } from '../../durable/dist/store-scope.js';

// A sleep is judged by the wall clock when its step runs, a wake by the store's: the first use of a store creates its tables (about a
// second), so a store is warmed up before a deadline is set, and a deadline is set from `Date.now()` AFTER it.
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function warm(journal: InMemoryJournal): Promise<void> {
  await workflow<Record<string, never>>().then(step('warm', async () => 1)).runResumable({}, { runId: 'warm', journal });
}
/** A run suspended on a time wait that is already due (its deadline `after` ms ago is not stageable: it passes in real time). */
async function dueRun(journal: InMemoryJournal, runId: string, wait = 60): Promise<void> {
  const wf = workflow<Record<string, never>>().then(sleep('wake', Date.now() + wait)).then(step('after', async () => ({ done: true })));
  expect(await wf.runResumable({}, { runId, journal })).toMatchObject({ status: 'suspended' });
  await sleepMs(wait + 40);
}

describe('@gnldev/scheduler — createWorkflowWaker', () => {
  it('time-based sleep: NOT resumed before untilMs, resumed once it passes', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    const untilMs = Date.now() + 600;
    const wf = workflow<Record<string, never>>()
      .then(sleep('wake', untilMs))
      .then(step('after', async () => ({ done: true })));

    const first = await wf.runResumable({}, { runId: 'r1', journal });
    expect(first).toMatchObject({ status: 'suspended', stepId: 'wake', reason: { kind: 'time', untilMs } });

    const resumeCalls: string[] = [];
    const waker = createWorkflowWaker({
      journal,
      resume: async (runId) => {
        resumeCalls.push(runId);
        return wf.runResumable({}, { runId, journal });
      },
    });

    // Not due yet — resume must NOT be called.
    const before = await waker.tick();
    // CHANGELOG: "`skipped` now counts only due waits whose run had moved on by the time it was held (runs not due are not picked at all)."
    expect(before).toEqual({ resumed: 0, skipped: 0, busy: 0, errored: 0 });
    expect(resumeCalls).toEqual([]);

    await new Promise((r) => setTimeout(r, Math.max(0, untilMs - Date.now()) + 60)); // real clock — past untilMs now

    const after = await waker.tick();
    expect(after).toEqual({ resumed: 1, skipped: 0, busy: 0, errored: 0 });
    expect(resumeCalls).toEqual(['r1']);

    // The run completed — a later tick sees nothing suspended left to wake.
    const later = await waker.tick();
    expect(later).toEqual({ resumed: 0, skipped: 0, busy: 0, errored: 0 });
  });

  it('evented (waitFor): skipped by default, resumed only with wakeEvented: true', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    let ready = false;
    const wf = workflow<Record<string, never>>()
      // No delay when not ready: a resume() that re-suspends within the same millisecond is at a new
      // suspend point all the same (`suspendSeq`, not the clock — k3). A 2 ms delay here used to hide that.
      .then(waitFor('ev', async () => (ready ? { ok: true } : null)))
      .then(step('after', async (v) => v));

    await wf.runResumable({}, { runId: 'r2', journal });
    const status = await getWorkflowRunStatus(journal, 'r2');
    expect(status).toMatchObject({ status: 'suspended', waitId: 'ev', reason: { kind: 'event' } });

    let resumeCalls = 0;
    const defaultWaker = createWorkflowWaker({
      journal,
      resume: async (runId) => {
        resumeCalls++;
        return wf.runResumable({}, { runId, journal });
      },
    });
    const r1 = await defaultWaker.tick();
    // An event wait is picked only with `wakeEvented` (CHANGELOG: "runs not due are not picked at all"): nothing is skipped, nothing resumed.
    expect(r1).toEqual({ resumed: 0, skipped: 0, busy: 0, errored: 0 });
    expect(resumeCalls).toBe(0); // no readiness signal → left alone by default

    const eventedWaker = createWorkflowWaker({
      journal,
      wakeEvented: true,
      resume: async (runId) => {
        resumeCalls++;
        return wf.runResumable({}, { runId, journal });
      },
    });
    const r2 = await eventedWaker.tick();
    expect(r2).toEqual({ resumed: 1, skipped: 0, busy: 0, errored: 0 });
    expect(resumeCalls).toBe(1); // opt-in: resumed even without a readiness signal (still not ready → re-suspends)

    ready = true; // now the event is actually satisfied
    const r3 = await eventedWaker.tick();
    expect(r3).toEqual({ resumed: 1, skipped: 0, busy: 0, errored: 0 });
    expect(resumeCalls).toBe(2);
    expect((await getWorkflowRunStatus(journal, 'r2'))!.status).toBe('completed');
  });

  it('double-instance tick with a shared store: resume is called exactly once (wake hold)', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    await dueRun(journal, 'r3'); // suspended on a time wait that is due

    let resumeCalls = 0;
    const makeWaker = () =>
      createWorkflowWaker({
        journal,
        resume: async () => {
          resumeCalls++;
        },
      });
    const wakerA = makeWaker();
    const wakerB = makeWaker();

    const [ra, rb] = await Promise.all([wakerA.tick(), wakerB.tick()]);
    expect(ra.resumed + rb.resumed).toBe(1); // exactly one instance won the hold
    expect(resumeCalls).toBe(1);
  });

  it('correctness does NOT depend on the hold: even if it fails to dedupe, both resume() calls converge on the SAME journaled outcome', async () => {
    // Real store — the WORKFLOW's own step-level CAS is fully intact here; only the WAKER's hold bookkeeping is deliberately defeated
    // below (worst case: no protection at all): the store's `waker` hold is always "taken".
    const inner = new InMemoryJournal();
    await warm(inner);
    let computeCount = 0;
    const untilMs = Date.now() + 300;
    const wf = workflow<Record<string, never>>()
      .then(sleep('wake', untilMs))
      .then(step('after', async () => { computeCount++; return { seq: computeCount }; }));
    const ctx = { runId: 'race1', journal: inner };
    expect(await wf.runResumable({}, ctx)).toMatchObject({ status: 'suspended' });

    await new Promise((r) => setTimeout(r, Math.max(0, untilMs - Date.now()) + 60)); // now due

    const admission = (await scopeOf(inner, 'test')).store.admission as any;
    const take = admission.takeHold.bind(admission);
    let defeated = 0;
    admission.takeHold = async (i: { kind?: string }) => { if (i.kind === 'waker') { defeated++; return 'taken'; } return take(i); };
    const results: unknown[] = [];
    const resume = async (runId: string) => {
      const r = await wf.runResumable({}, { runId, journal: inner });
      results.push(r);
      return r;
    };
    const wakerA = createWorkflowWaker({ journal: inner, resume });
    const wakerB = createWorkflowWaker({ journal: inner, resume });

    const [ra, rb] = await Promise.all([wakerA.tick(), wakerB.tick()]);
    expect(defeated, 'setup: the hold was defeated for both wakers').toBe(2);
    expect(ra.resumed).toBe(1); // BOTH "won" the (defeated) hold — worst case demonstrated
    expect(rb.resumed).toBe(1);
    // "runResumable is idempotent anyway" means the RUN'S OUTCOME is single-sourced (CAS on the
    // step's store record) — NOT that a step's own internal side effects are magically deduped
    // (a bare counter inside a step is not itself durable; steps with side effects must be
    // idempotent themselves, same as everywhere else in @gnldev/workflow — see cas.test.ts). Both
    // callers nonetheless converge on the IDENTICAL final result: the losing compute's output is
    // discarded, the winner's journaled record is what both resume() calls return.
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toMatchObject({ status: 'completed' });
  });

  it('resume() throwing does not kill tick(): the error is swallowed per-run, other runs in the same tick still resume, onError observes it', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    await dueRun(journal, 'bad');
    await dueRun(journal, 'good', 30);

    const errors: Array<{ runId: string; error: unknown }> = [];
    const resumed: string[] = [];
    const waker = createWorkflowWaker({
      journal,
      onError: (runId, error) => errors.push({ runId, error }),
      resume: async (runId) => {
        if (runId === 'bad') throw new Error('boom');
        resumed.push(runId);
      },
    });

    const result = await waker.tick(); // must not throw
    expect(result).toEqual({ resumed: 2, skipped: 0, busy: 0, errored: 1 });
    expect(resumed).toEqual(['good']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.runId).toBe('bad');
    expect(String((errors[0]!.error as Error).message)).toBe('boom');
  });

  it('default onError (no hook given): console.warn ONCE per runId per failure streak, then again after a NEW streak starts', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let shouldFail = true;
      let calls = 0;
      // Y5 (k3): a FAILED resume does not move the run — no workflow rewrites its suspend record when the attempt throws — so the
      // record is NOT refreshed between failing ticks. A real run with two time waits: the first one's resume succeeds and the run
      // suspends again at the second (a new suspend point: a new wake).
      const t1 = Date.now() + 200;
      const t2 = t1 + 500;
      const wf = workflow<Record<string, never>>().then(sleep('a', t1)).then(sleep('b', t2)).then(step('end', async () => ({ ok: true })));
      expect(await wf.runResumable({}, { runId: 'w', journal })).toMatchObject({ status: 'suspended', stepId: 'a' });
      await sleepMs(Math.max(0, t1 - Date.now()) + 50);

      const waker = createWorkflowWaker({
        journal,
        resume: async () => {
          calls++;
          if (shouldFail) throw new Error('boom');
          return wf.runResumable({}, { runId: 'w', journal });
        },
      });

      await waker.tick(); // fail #1 — new streak → warns
      expect(warn).toHaveBeenCalledTimes(1);

      await waker.tick(); // fail #2, SAME suspend point — retried, same streak → no re-warn
      expect(calls).toBe(2);
      expect(warn).toHaveBeenCalledTimes(1);

      shouldFail = false;
      await waker.tick(); // retried again, succeeds (the run moves on to its second wait) → streak reset
      expect(calls).toBe(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(await getWorkflowRunStatus(journal, 'w')).toMatchObject({ status: 'suspended', stepId: 'b' });

      shouldFail = true;
      await sleepMs(Math.max(0, t2 - Date.now()) + 50); // the run's second wait is due: a new wake
      await waker.tick(); // fails again → NEW streak → warns again
      expect(calls).toBe(4);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('start()/stop(): stop() halts ticking, no dangling timer (no further scans after stop)', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    // A scan is the store's pick of due waits (`steps.pickDueWaits`), the first read of every tick: patched in place on the store.
    const steps = (await scopeOf(journal, 'test')).store.steps as any;
    const pick = steps.pickDueWaits.bind(steps);
    let scans = 0;
    steps.pickDueWaits = (...args: unknown[]) => { scans++; return pick(...args); };

    const waker = createWorkflowWaker({ journal, resume: async () => {}, intervalMs: 15 });
    // Virtual time: the assertions are scan counts in fixed windows, unmeasurable on a loaded machine.
    vi.useFakeTimers();
    try {
      waker.start();
      await vi.advanceTimersByTimeAsync(100); // same number, now virtual
      waker.stop();
      const scansAtStop = scans;
      expect(scansAtStop).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(100);
      expect(scans).toBe(scansAtStop); // nothing fired after stop()

      // Idempotent stop()/restart safety: calling stop() again or start()ing fresh doesn't blow up.
      waker.stop();
      waker.start();
      await vi.advanceTimersByTimeAsync(40);
      waker.stop();
      expect(scans).toBeGreaterThan(scansAtStop);
    } finally {
      vi.useRealTimers();
    }
  });

  it('integration: a REAL @gnldev/workflow with sleep() — suspend → waker resumes → completes', async () => {
    const journal = new InMemoryJournal();
    await warm(journal);
    const untilMs = Date.now() + 60;
    const wf = workflow<{ x: number }>()
      .then(sleep('wake', untilMs))
      .then(step('finish', async (_v, ctx) => ({ x: 1, runId: ctx.runId })));

    const first = await wf.runResumable({ x: 1 }, { runId: 'int1', journal });
    expect(first.status).toBe('suspended');

    const waker = createWorkflowWaker({
      journal,
      intervalMs: 20,
      resume: (runId) => wf.runResumable({ x: 1 }, { runId, journal }),
    });
    waker.start();
    try {
      await new Promise((r) => setTimeout(r, 150));
      const status = await getWorkflowRunStatus(journal, 'int1');
      expect(status?.status).toBe('completed');
    } finally {
      waker.stop();
    }
  });
});

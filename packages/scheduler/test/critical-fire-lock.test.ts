// The scheduler's fire lock vs. the critical preset's run lock — the collision, and the two rules
// that come out of it.
//
// Live finding (production acceptance run): a `preset: 'critical'` app with an every-5-minutes health
// trigger. The trigger burned all five attempts and landed on `status: 'failed'`. Not one step of the
// workflow ran. Every attempt's error was the same RunBusyError — "workflow run 'sched:saglik-5dk:0' is
// already running — it is locked by another process" — and the lock record left in Postgres afterwards
// read `{"owner":"sched-lui6tf","expires":0}`: released, and owned by the SCHEDULER, never by a
// `critical-wf-*`. Nobody else was running anything.
//
// The other process was this one. `pollScheduler` took a lock on the runId it was about to fire, and
// `runWorkflow` under the critical preset takes a lock on the SAME KEY (`<runId>:lock`, run-lock.ts) —
// so the poller was holding the run out of its own execution. Deterministic, not a race: the "it
// started under heavy load" detail was a coincidence.
//
// Two independent defects, hence two rules and two sets of tests:
//   1. The fire lock must not be the run's lock. It answers a different question ("is another POLLER
//      Firing this occurrence?") and therefore needs a key of its own — `<runId>:fire`, suffixed so it
//      Stays inside the prefix a run purge deletes by.
//   2. A lock-acquisition RunBusyError is not a failed attempt. It means somebody else is running this
//      Exact run — that is a DEFERRAL, and burning retry budget on it turns a busy moment into a dead
//      Trigger. Under rule 1 this case stops being self-inflicted, but it is still reachable for real
//      (a second replica, a manual run of the same runId) and is the difference between "late" and
//      "never fires again".
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, createGnl, acquireRunLock, RunBusyError, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

/**
 * A trigger is due by the STORE's clock, which a test cannot move (CHANGELOG: "A trigger is due by the store's clock ...
 * `pollScheduler`'s `now` is only the time handed to `budgetGuard`"; a deferral and a retry time are the store's clock too).
 * The test's every-5-minutes trigger is therefore an every-`EVERY` ms trigger and the test waits, in real time, until the
 * stored next time has passed: the same occurrences in the same order, the retry gap `retryMs` shortened the same way. What
 * each case asserts (a critical run is never locked out by its own fire, a lock-acquisition refusal is a deferral and not an
 * attempt, a real failure survives a deferral) does not depend on the length of the gap.
 */
const EVERY = 150;
const RETRY_MS = 200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function untilDue(j: any, id: string): Promise<void> {
  const t = (await listTriggers(j)).find((x) => x.id === id)!;
  await sleep(Math.max(0, t.nextRunAt - Date.now()) + 30);
}

const ends: Array<() => unknown> = [];
afterAll(async () => { for (const end of ends.reverse()) await end(); });
const BACKENDS: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['sqlite', () => { const s = new SqliteStorage(':memory:') as unknown as Storage; ends.push(() => (s as any).close?.()); return s; }],
];

describe.each(BACKENDS)('critical preset × scheduler fire lock — %s', (_n, make) => {
  const critical = (storage: Storage, w: unknown, name = 'w') => createGnl({ storage, preset: 'critical', workflows: { [name]: w as any } } as never);

  it('a critical workflow on a trigger FIRES — it does not lock itself out and exhaust its attempts', async () => {
    const storage = make();
    const j = toJournal(storage.runs) as any;
    const ran: unknown[] = [];
    const gnl = critical(storage, { async run(input: unknown) { ran.push(input); return { ok: true }; }, build: () => [] }, 'saglik-5dk');

    await scheduleWorkflow(j, { id: 'saglik-5dk', name: 'saglik-5dk', every: EVERY, input: { probe: 1 } });
    await untilDue(j, 'saglik-5dk');
    const out = await pollScheduler(j, gnl as unknown as WorkflowRunner);

    expect(ran).toEqual([{ probe: 1 }]); // the live symptom was `[]` — not one step ran
    expect(out).toMatchObject({ fired: 1, failed: 0, skipped: 0 });
    const [t] = await listTriggers(j);
    expect(t).toMatchObject({ status: 'pending', attempts: 0, fireCount: 1 });
  });

  it('and it keeps firing — five polls, five runs, no attempt is ever consumed', async () => {
    // The live trigger died on the FIFTH attempt (maxAttempts default), so five is the number that
    // reproduces the whole arc rather than just its first step.
    const storage = make();
    const j = toJournal(storage.runs) as any;
    let runs = 0;
    const gnl = critical(storage, { async run() { runs++; return 1; }, build: () => [] });
    await scheduleWorkflow(j, { id: 'saglik-5dk', name: 'w', every: EVERY });
    for (let i = 1; i <= 5; i++) {
      await untilDue(j, 'saglik-5dk');
      await pollScheduler(j, gnl as unknown as WorkflowRunner);
    }

    expect(runs).toBe(5);
    const [t] = await listTriggers(j);
    expect(t).toMatchObject({ status: 'pending', attempts: 0, fireCount: 5 });
    expect(t!.lastError).toBeUndefined(); // nothing was ever recorded as a failure
  });

  it('a GENUINE concurrent runner still gets the 409 — the fire lock did not stop being exclusive', async () => {
    // Rule 1 must not be read as "drop the lock". Two pollers, one slow workflow: exactly one fires,
    // the other records a skip.
    const storage = make();
    const j = toJournal(storage.runs) as any;
    let starts = 0;
    const runner: WorkflowRunner = {
      async runWorkflow(_n, _i, o) {
        starts++;
        await new Promise((r) => setTimeout(r, 40));
        return { runId: o?.runId ?? 'x' };
      },
    };
    await scheduleWorkflow(j, { id: 't', name: 'w', every: EVERY });
    await untilDue(j, 't');
    const [a, b] = await Promise.all([
      pollScheduler(j, runner, undefined, { owner: 'poller-a' }),
      pollScheduler(j, runner, undefined, { owner: 'poller-b' }),
    ]);
    expect(starts).toBe(1);
    expect(a.fired + b.fired).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
  });

  it('a real foreign holder of the run lock also fires the run-busy refusal — and THAT is a deferral, not an attempt', async () => {
    // Rule 2, with the collision removed: somebody outside this scheduler holds the run's lock (a
    // second replica mid-run, an operator's manual run of the same id). The critical preset refuses,
    // and the trigger must WAIT rather than spend a retry.
    const storage = make();
    const j = toJournal(storage.runs) as any;
    let runs = 0;
    const gnl = critical(storage, { async run() { runs++; return 1; }, build: () => [] });
    await scheduleWorkflow(j, { id: 't', name: 'w', every: EVERY });
    const foreign = await acquireRunLock(j, 'sched:t:0', 'another-replica', 600_000);
    expect(foreign).not.toBeNull();

    await untilDue(j, 't');
    const before = Date.now();
    const busy = await pollScheduler(j, gnl as unknown as WorkflowRunner, undefined, { retryMs: RETRY_MS });
    const after = Date.now();
    expect(runs).toBe(0);
    expect(busy).toMatchObject({ fired: 0, failed: 0, rescheduled: 0, skipped: 1 });
    // The deferral is COUNTED where an operator looks. A trigger stuck deferring reads 'pending'
    // with a near-future nextRunAt — identical to a healthy one — so without this the failure mode is
    // "the health check has not run in a week and the dashboard is green".
    const [info] = await listTriggers(j);
    expect(info).toMatchObject({ id: 't', status: 'pending', attempts: 0, fireCount: 0, deferrals: 1 }); // the retry budget is untouched
    expect(info!.lastError).toBeUndefined(); // "somebody else is running it" is not a failure
    // Deferred by retryMs on the store's clock (the real clock here), to the millisecond of the poll's own bracket.
    expect(info!.nextRunAt).toBeGreaterThanOrEqual(before + RETRY_MS - 50);
    expect(info!.nextRunAt).toBeLessThanOrEqual(after + RETRY_MS + 50);

    // …and once the other holder is done, the very next poll fires normally.
    await foreign!.release();
    await untilDue(j, 't');
    const ok = await pollScheduler(j, gnl as unknown as WorkflowRunner, undefined, { retryMs: RETRY_MS });
    expect(runs).toBe(1);
    expect(ok.fired).toBe(1);
  });

  it('a run-busy deferral never becomes the recorded lastError — the real failure survives it', async () => {
    // The live trigger's failure record said "already running", which told an operator nothing about
    // why the workflow could not run. A deferral must not overwrite (or pre-empt) the genuine error.
    const storage = make();
    const j = toJournal(storage.runs) as any;
    let mode: 'boom' | 'busy' = 'boom';
    const runner: WorkflowRunner = {
      async runWorkflow() {
        if (mode === 'busy') {
          throw new RunBusyError("workflow run 'sched:t:0' is already running — it is locked by another process", { runId: 'sched:t:0', atLockAcquisition: true });
        }
        throw new Error('NIM 404: model retired');
      },
    };
    await scheduleWorkflow(j, { id: 't', name: 'w', every: EVERY, maxAttempts: 2 });
    const state = async () => (await listTriggers(j))[0]!;

    await untilDue(j, 't');
    await pollScheduler(j, runner, undefined, { retryMs: RETRY_MS }); // real error → attempts 1
    expect((await state()).attempts).toBe(1);

    mode = 'busy';
    await untilDue(j, 't');
    const deferred = await pollScheduler(j, runner, undefined, { retryMs: RETRY_MS });
    expect(deferred.skipped).toBe(1);
    expect((await state()).attempts).toBe(1); // NOT 2 — the budget is intact
    expect((await state()).status).toBe('pending');

    mode = 'boom';
    await untilDue(j, 't');
    const dead = await pollScheduler(j, runner, undefined, { retryMs: RETRY_MS });
    expect(dead.failed).toBe(1);
    const fail = await state();
    expect(fail.status).toBe('failed');
    expect(fail.lastError).toContain('NIM 404'); // the diagnosis an operator needs
    expect(fail.lastError).not.toContain('already running');
  }, 30_000);
});

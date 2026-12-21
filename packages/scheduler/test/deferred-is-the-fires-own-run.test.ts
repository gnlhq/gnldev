// A fire is DEFERRED only when its OWN run is executing elsewhere (the engine refused it at that run's
// lock). The scheduler's sibling of the queue's audit R2-5: a workflow that did its work and then called
// another run held for good by a frozen process was read as "deferred" — its attempts were never counted,
// it fired again on every poll, and it never failed.
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, RunBusyError, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

// A trigger's due time, retry and deferral are the store's clock (CHANGELOG: "A trigger is due by the store's clock ... A
// trigger's error, deferral and retry times are the store's clock"), which a test cannot move: the minute-long trigger is a
// 100 ms trigger, the deferral gap `retryMs` is 100 ms, and each poll waits in real time until the stored next time has
// passed. The retry backoff after a failed attempt is the scheduler's own. The attempts and the end state asserted are unchanged.
const EVERY = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ends: Array<() => unknown> = [];
afterAll(async () => { for (const end of ends.reverse()) await end(); });
const BACKENDS: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['sqlite', () => { const s = new SqliteStorage(':memory:') as unknown as Storage; ends.push(() => (s as any).close?.()); return s; }],
];

describe.each(BACKENDS)("a fire's deferral is its own run executing elsewhere, nothing else — %s", (_n, make) => {
  it('a fire refused by ANOTHER busy run counts its attempts and fails at maxAttempts', async () => {
    const j = toJournal(make().runs) as any;
    let effects = 0;
    const runner: WorkflowRunner = {
      async runWorkflow() {
        effects++; // the fire's own work, done before the call below
        // Shaped as every release has thrown it at a lock (the flag set on the error), so this reads the same on the code before the fix.
        throw Object.assign(new RunBusyError("run 'report-of-the-day' is already running — it is locked by another process"), { runId: 'report-of-the-day', atLockAcquisition: true });
      },
    };
    await scheduleWorkflow(j, { id: 't', name: 'w', every: EVERY, maxAttempts: 2 });
    for (let i = 0; i < 6; i++) {
      const [t] = await listTriggers(j);
      if (t!.status !== 'pending') break;
      await sleep(Math.max(0, t!.nextRunAt - Date.now()) + 30);
      await pollScheduler(j, runner, undefined, { retryMs: 100 });
    }
    const [st] = await listTriggers(j);
    expect({ status: st!.status, attempts: st!.attempts, effects }).toEqual({ status: 'failed', attempts: 2, effects: 2 });
  }, 30_000);

  it("a fire refused at its OWN run's lock is still deferred: no attempt is spent", async () => {
    const j = toJournal(make().runs) as any;
    const runner: WorkflowRunner = {
      async runWorkflow(_n, _i, o) {
        throw new RunBusyError(`run '${o!.runId}' is already running — it is locked by another process`, { runId: o!.runId!, atLockAcquisition: true });
      },
    };
    await scheduleWorkflow(j, { id: 't', name: 'w', every: EVERY, maxAttempts: 2 });
    let deferred = 0;
    for (let i = 0; i < 4; i++) {
      const [t] = await listTriggers(j);
      await sleep(Math.max(0, t!.nextRunAt - Date.now()) + 30);
      deferred += (await pollScheduler(j, runner, undefined, { retryMs: 100 })).skipped;
    }
    expect(deferred, 'every poll deferred the fire').toBe(4);
    const [st] = await listTriggers(j);
    expect({ status: st!.status, attempts: st!.attempts }).toEqual({ status: 'pending', attempts: 0 });
  }, 30_000);
});

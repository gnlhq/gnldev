// #5B scheduler: at/every firing, backoff/retry, lock, suspended workflow + createGnl integration.
// TIME: a trigger is due by the STORE's clock (CHANGELOG: "`pollScheduler`'s `now` is only the time handed to `budgetGuard`"), which a
// test cannot steer. So a trigger is registered with a registration time in the past (`scheduleWorkflow(j, spec, now)` dates its first
// occurrence from it) and made due on the real clock; the "later" polls of the old cells wait in real time (the periods are kept, so
// the cells that cross a period take that long).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal, createGnl, workflowStepOutputOf } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import { scheduleWorkflow, pollScheduler, createScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';
import { scopeOf } from '../../durable/dist/store-scope.js';

// Real timers, captured before any fake is installed.
const realSetTimeout = globalThis.setTimeout;
const realNow = () => Date.now();
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
/** Waits (real time) until the wall clock reaches `t`. */
const waitUntil = async (t: number) => { while (realNow() < t) await sleep(Math.min(20, t - realNow())); };
const stateOf = async (j: InMemoryJournal, id: string) => (await listTriggers(j)).find((t) => t.id === id)!;
const rowOf = async (j: InMemoryJournal, id: string) => (await scopeOf(j, 'test')).store.scheduler.readTrigger({ orgId: '', ownerKey: '', triggerId: id });
/** The start of the current minute, after making sure a minute edge is not about to pass (a cron cell must not straddle one). */
async function minuteStart(): Promise<number> {
  if (60_000 - (realNow() % 60_000) < 5_000) await sleep(5_100);
  return realNow() - (realNow() % 60_000);
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function mockRunner(behavior: () => { suspended?: boolean; output?: unknown }): WorkflowRunner & { calls: { name: string; runId: string }[] } {
  const calls: { name: string; runId: string }[] = [];
  return {
    calls,
    async runWorkflow(name, _input, opts) {
      const runId = opts?.runId ?? 'x';
      calls.push({ name, runId });
      return { runId, ...behavior() };
    },
  };
}

describe('@gnldev/scheduler', () => {
  it('at (past): fires once, second poll is a no-op', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    // An id of its own: the default id is the workflow's name, and `wf` is a record family a fire's run
    // id cannot carry (refused at scheduling — a-composed-id-is-spelled-where-it-is-composed.test.ts).
    const t = realNow() - 1000;
    await scheduleWorkflow(j, { id: 'once', name: 'wf', at: t }, t);

    const r1 = await pollScheduler(j, runner, 2000);
    expect(r1.fired).toBe(1);
    expect(runner.calls).toEqual([{ name: 'wf', runId: 'sched:once:0' }]);

    const r2 = await pollScheduler(j, runner, 3000);
    expect(r2.fired).toBe(0); // status done
    expect(runner.calls).toHaveLength(1);
  });

  it('every: fires repeatedly, fireCount increments + reschedule', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    const t = realNow();
    await scheduleWorkflow(j, { id: 'e', name: 'wf', every: 1000 }, t - 1000); // nextRunAt = t: due now

    expect((await pollScheduler(j, runner, 1000)).fired).toBe(1);
    expect(runner.calls[0]!.runId).toBe('sched:e:0');
    expect((await pollScheduler(j, runner, 1500)).fired).toBe(0); // not due yet (next = t + 1000)
    await waitUntil(t + 1000 + 30);
    expect((await pollScheduler(j, runner, 2000)).fired).toBe(1);
    expect(runner.calls[1]!.runId).toBe('sched:e:1'); // fireCount incremented
  });

  it('error: backoff/retry → failed at maxAttempts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const j = new InMemoryJournal();
    const runner = mockRunner(() => {
      throw new Error('boom');
    });
    const t = realNow() - 1000;
    await scheduleWorkflow(j, { id: 'f', name: 'wf', at: t, maxAttempts: 2 }, t);

    const t1 = realNow();
    expect((await pollScheduler(j, runner, 0)).rescheduled).toBe(1); // attempt 1 → backoff(1)=1000
    await waitUntil(t1 + 1000 + 50);
    expect((await pollScheduler(j, runner, 1000)).failed).toBe(1); // attempt 2 → failed
    const r3 = await pollScheduler(j, runner, 5000);
    expect(r3.fired + r3.failed + r3.rescheduled).toBe(0); // status failed → skip
  });

  it('suspended workflow: reschedule → next poll resumes the SAME runId → completed', async () => {
    const j = new InMemoryJournal();
    let suspended = true;
    const runner = mockRunner(() => (suspended ? { suspended: true } : { output: 'done' }));
    const t = realNow() - 1000;
    await scheduleWorkflow(j, { id: 's', name: 'wf', at: t }, t);

    expect((await pollScheduler(j, runner, 0, { retryMs: 100 })).rescheduled).toBe(1);
    expect(runner.calls[0]!.runId).toBe('sched:s:0');

    suspended = false;
    await sleep(150);
    expect((await pollScheduler(j, runner, 100)).fired).toBe(1);
    expect(runner.calls[1]!.runId).toBe('sched:s:0'); // resumed the same runId
    expect((await pollScheduler(j, runner, 200)).fired).toBe(0); // done
  });

  it('does not fire when the FIRE hold is held by someone else (double-fire protection)', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    const t = realNow() - 1000;
    await scheduleWorkflow(j, { id: 'L', name: 'wf', at: t }, t);
    // The poller's hold is the TRIGGER ROW's (CHANGELOG: "A fire is held on its row (a token, renewed while the workflow runs)"), not the
    // run's lock: a rival POLLER is another holder of that row, taken through the store's own operation. A holder of the RUN's key is a
    // different scenario with a different answer, covered in critical-fire-lock.test.ts.
    const at = await scopeOf(j, 'test');
    const ref = { orgId: '', ownerKey: '', triggerId: 'L' };
    const row = (await at.store.scheduler.readTrigger(ref))!;
    const hold = await at.store.scheduler.holdFire({ via: at.at.via, ref, seen: row.seen, slotAt: row.nextRunAtMs, resumeAt: null, ttlMs: 60_000 });
    expect(hold, 'setup: the rival poller took the hold').toBeTruthy();

    const r = await pollScheduler(j, runner, 0);
    expect(r.fired).toBe(0);
    expect(runner.calls).toHaveLength(0);
  });

  it('every + misfire latest (default): missed fires on a late poll are skipped, no drift accumulates, single fire', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    const base = realNow() - 5250;
    await scheduleWorkflow(j, { id: 'sk', name: 'wf', every: 1000 }, base); // nextRunAt = base + 1000

    // the poll arrives 5250 ms after `base` → 4 full intervals missed (+1000..+4000 all passed). A single fire is expected.
    const r1 = await pollScheduler(j, runner, 5250);
    expect(r1.fired).toBe(1);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]!.runId).toBe('sched:sk:0');

    // the next slot should align to the planned grid (based on base + 1000): base + 6000 (the first grid point right after the poll).
    expect((await stateOf(j, 'sk')).nextRunAt).toBe(base + 6000);

    // poll right on time at base + 6000 → normal fire, no drift.
    await waitUntil(base + 6000 + 30);
    const r2 = await pollScheduler(j, runner, 6000);
    expect(r2.fired).toBe(1);
    expect(runner.calls).toHaveLength(2);
    expect((await stateOf(j, 'sk')).nextRunAt).toBe(base + 7000); // + 1000, stays aligned to the grid
  });

  it('every + misfire catchup: missed occurrences fire in sequence (one per poll), none are skipped', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    const base = realNow() - 5000;
    await scheduleWorkflow(j, { id: 'cu', name: 'wf', every: 1000, misfire: 'catchup' }, base); // nextRunAt = base + 1000

    // back-to-back polls (a poll loop) catch 1 occurrence at a time.
    const r1 = await pollScheduler(j, runner, 5000);
    expect(r1.fired).toBe(1);
    expect(runner.calls[0]!.runId).toBe('sched:cu:0');
    expect((await stateOf(j, 'cu')).nextRunAt).toBe(base + 2000); // next missed occurrence, not skipped

    const r2 = await pollScheduler(j, runner, 5000); // still due → catches the next one immediately
    expect(r2.fired).toBe(1);
    expect(runner.calls[1]!.runId).toBe('sched:cu:1');
    expect((await stateOf(j, 'cu')).nextRunAt).toBe(base + 3000);

    const r3 = await pollScheduler(j, runner, 5000);
    expect(r3.fired).toBe(1);
    expect(runner.calls[2]!.runId).toBe('sched:cu:2');
    expect((await stateOf(j, 'cu')).nextRunAt).toBe(base + 4000);

    const r4 = await pollScheduler(j, runner, 5000);
    expect(r4.fired).toBe(1);
    expect(runner.calls[3]!.runId).toBe('sched:cu:3');
    expect((await stateOf(j, 'cu')).nextRunAt).toBe(base + 5000);

    const r5 = await pollScheduler(j, runner, 5000); // the last missed one is also caught
    expect(r5.fired).toBe(1);
    expect(runner.calls[4]!.runId).toBe('sched:cu:4');
    expect((await stateOf(j, 'cu')).nextRunAt).toBe(base + 6000); // now in the future, caught up

    const r6 = await pollScheduler(j, runner, 5000); // no longer due
    expect(r6.fired).toBe(0);
    expect(runner.calls).toHaveLength(5);
  });

  it('cron + misfire latest (default): missed cron matches are skipped, jumps to the first future match', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    // cron that fires every minute; registered 5 minutes before this minute's start: first nextRunAt = +1 min
    const m = await minuteStart();
    await scheduleWorkflow(j, { id: 'csk', name: 'wf', cron: '* * * * *' }, m - 5 * 60_000);

    // not polled until now → the previous 4 minutes (+1..+4) were missed, and the minute just started (+5) is due.
    const r1 = await pollScheduler(j, runner, m + 30_000);
    expect(r1.fired).toBe(1);
    expect(runner.calls).toHaveLength(1); // only 1 fire — the missed ones were skipped
    expect((await stateOf(j, 'csk')).nextRunAt).toBe(m + 60_000); // first match after now
  });

  it('cron + misfire catchup: missed minutes are caught up in sequence', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    const m = await minuteStart();
    const first = m - 4 * 60_000; // nextRunAt = the first minute after the registration
    await scheduleWorkflow(j, { id: 'ccu', name: 'wf', cron: '* * * * *', misfire: 'catchup' }, m - 5 * 60_000);

    const dueNow = m + 30_000;
    const r1 = await pollScheduler(j, runner, dueNow);
    expect(r1.fired).toBe(1);
    expect((await stateOf(j, 'ccu')).nextRunAt).toBe(first + 60_000); // next missed minute

    const r2 = await pollScheduler(j, runner, dueNow);
    expect(r2.fired).toBe(1);
    expect((await stateOf(j, 'ccu')).nextRunAt).toBe(first + 2 * 60_000);

    expect((await pollScheduler(j, runner, dueNow)).fired).toBe(1); // +3
    expect((await pollScheduler(j, runner, dueNow)).fired).toBe(1); // +4
    expect((await pollScheduler(j, runner, dueNow)).fired).toBe(1); // +5 (this minute)
    expect(runner.calls).toHaveLength(5); // all five fired in sequence
    expect((await stateOf(j, 'ccu')).nextRunAt).toBe(m + 60_000); // now in the future
    expect((await pollScheduler(j, runner, dueNow)).fired).toBe(0);
  });

  it('fire dedup exactly-once is PRESERVED: each occurrence during catchup gets a different runId, the same slot never fires twice', async () => {
    const j = new InMemoryJournal();
    const runner = mockRunner(() => ({ output: 'ok' }));
    await scheduleWorkflow(j, { id: 'dd', name: 'wf', every: 1000, misfire: 'catchup' }, realNow() - 3000);

    await pollScheduler(j, runner, 3000);
    await pollScheduler(j, runner, 3000);
    await pollScheduler(j, runner, 3000);
    const runIds = runner.calls.map((c) => c.runId);
    expect(new Set(runIds).size).toBe(runIds.length); // all unique — no repeats

    // Even if we try to fire the same poll again with the same runId (parallel-poller scenario), the hold
    // has already moved the status to 'pending' at the next fireCount, so the old runId is no longer used.
    expect(runIds).toEqual(['sched:dd:0', 'sched:dd:1', 'sched:dd:2']);
  });

  it('createGnl integration: the scheduled workflow actually runs durably', async () => {
    const j = new InMemoryJournal();
    const hits = { n: 0 };
    const wf = workflow<{ x: number }>().then(
      step('inc', async (i) => {
        hits.n++;
        return { y: i.x + 1 };
      }),
    );
    const gnl = createGnl({ journal: j, workflows: { inc: wf } });
    const t = realNow() - 1000;
    await scheduleWorkflow(j, { id: 'i', name: 'inc', input: { x: 41 }, at: t }, t);

    const r = await pollScheduler(j, gnl, 0);
    expect(r.fired).toBe(1);
    expect(hits.n).toBe(1);
    expect(await workflowStepOutputOf(j, 'sched:i:0', 'inc')).toEqual({ y: 42 }); // workflow step is in the store
  });

  // 1.4: optional budget/quota hook — if not given, old behavior; if given and it throws on overage, the trigger is SKIPPED.
  describe('budgetGuard (optional budget hook, 1.4)', () => {
    it('behavior is UNCHANGED if not given (no regression): runWorkflow is called normally', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      const t = realNow() - 1000;
      await scheduleWorkflow(j, { id: 'nb', name: 'wf', at: t }, t);
      const r = await pollScheduler(j, runner, 0);
      expect(r.fired).toBe(1);
      expect(r.skipped).toBe(0);
      expect(runner.calls).toHaveLength(1);
    });

    it('if it throws on overage: runWorkflow is NOT CALLED, counted as skip, state stays pending + retries after retryMs, attempts DOES NOT increase', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      const t = realNow() - 1000;
      await scheduleWorkflow(j, { id: 'bg', name: 'wf', at: t }, t);
      const budgetGuard = async () => {
        throw new Error('budget exceeded');
      };
      const warned: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warned.push(String(a[0])); });

      const t1 = realNow();
      const r1 = await pollScheduler(j, runner, 0, { budgetGuard, retryMs: 500 });
      const t2 = realNow();
      expect(r1.skipped).toBe(1);
      expect(r1.fired).toBe(0);
      expect(runner.calls).toHaveLength(0); // no remote/durable call was made at all

      const state = await stateOf(j, 'bg');
      expect(state.status).toBe('pending'); // NOT failed — a budget overage doesn't count as a workflow error
      expect(state.attempts).toBe(0); // not counted toward maxAttempts
      // now (the store's clock) + retryMs(500)
      expect(state.nextRunAt).toBeGreaterThanOrEqual(t1 + 500);
      expect(state.nextRunAt).toBeLessThanOrEqual(t2 + 500);

      // CHANGELOG: "`sched:budget-skip:<id>` ... no longer written ... (a budget skip is logged)": the skip is said in the log, and the
      // trigger row carries no error for it.
      expect(warned.join('\n')).toMatch(/trigger bg: fire 'sched:bg:0' was not run - the budget guard refused it \(budget exceeded\)/);
      expect((await rowOf(j, 'bg'))!.lastError).toBeNull();

      // Early re-poll (not due yet) → still not skipped/fired.
      expect((await pollScheduler(j, runner, 100, { budgetGuard })).skipped).toBe(0);
      expect(runner.calls).toHaveLength(0);
    });

    it('once the overage clears (guard now passes) → the trigger fires normally', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      const t = realNow() - 1000;
      await scheduleWorkflow(j, { id: 'bg2', name: 'wf', at: t }, t);
      let over = true;
      const budgetGuard = async () => {
        if (over) throw new Error('budget exceeded');
      };

      const r1 = await pollScheduler(j, runner, 0, { budgetGuard, retryMs: 100 });
      expect(r1.skipped).toBe(1);
      expect(runner.calls).toHaveLength(0);

      over = false; // limit was raised / usage dropped
      await sleep(150);
      const r2 = await pollScheduler(j, runner, 100, { budgetGuard, retryMs: 100 });
      expect(r2.fired).toBe(1);
      expect(r2.skipped).toBe(0);
      expect(runner.calls).toHaveLength(1);
    });

    it('createScheduler opts.budgetGuard is passed through to the poll loop', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      await scheduleWorkflow(j, { id: 'cs', name: 'wf', at: realNow() - 1000 }, realNow() - 1000);
      let guardCalls = 0;
      const sched = createScheduler(j, runner, {
        pollMs: 10,
        budgetGuard: () => {
          guardCalls++;
          throw new Error('budget exceeded');
        },
      });
      // Virtual time: the assertion is a call count in a short window, unmeasurable on a loaded machine.
      vi.useFakeTimers();
      try {
        sched.start();
        await vi.advanceTimersByTimeAsync(60);
        sched.stop();
      } finally {
        vi.useRealTimers();
      }
      expect(guardCalls).toBeGreaterThan(0);
      expect(runner.calls).toHaveLength(0); // guard always throws → runWorkflow was never called
    });
  });

  // listTriggers: READ-ONLY introspection from the journal WITHOUT needing a scheduler INSTANCE/runner
  // (this is what feeds the Studio Scheduler view). Does NOT change state, does not take a lock.
  describe('listTriggers (read-only introspection)', () => {
    it('empty journal → empty list', async () => {
      const j = new InMemoryJournal();
      expect(await listTriggers(j)).toEqual([]);
    });

    it('pending trigger (every): correctly reflects def+state fields', async () => {
      const j = new InMemoryJournal();
      await scheduleWorkflow(j, { id: 'e1', name: 'wf-every', every: 1000, maxAttempts: 3 }, 0); // nextRunAt=1000
      const list = await listTriggers(j);
      // CHANGELOG: "`TriggerInfo.input` of a trigger registered without one reads `null`."
      expect(list).toEqual([{
        id: 'e1', name: 'wf-every', kind: 'every', value: 1000, input: null,
        nextRunAt: 1000, attempts: 0, maxAttempts: 3, fireCount: 0, status: 'pending', misfire: 'latest',
      }]);
    });

    it('cron trigger: kind/value carries the cron expression', async () => {
      const j = new InMemoryJournal();
      await scheduleWorkflow(j, { id: 'c1', name: 'wf-cron', cron: '*/5 * * * *', misfire: 'catchup' }, 0);
      const list = await listTriggers(j);
      expect(list[0]).toMatchObject({ id: 'c1', kind: 'cron', value: '*/5 * * * *', misfire: 'catchup' });
    });

    it('failed trigger: lastError/lastErrorAt are added', async () => {
      const j = new InMemoryJournal();
      const runner = { async runWorkflow() { throw new Error('boom'); } };
      const t = realNow() - 1000;
      await scheduleWorkflow(j, { id: 'f1', name: 'wf-fail', at: t, maxAttempts: 1 }, t);
      const t1 = realNow();
      await pollScheduler(j, runner, 0); // attempt 1 == maxAttempts → status 'failed'
      const t2 = realNow();

      const list = await listTriggers(j);
      expect(list[0]).toMatchObject({ id: 'f1', status: 'failed', attempts: 1 });
      expect(list[0]!.lastError).toMatch(/boom/);
      // the store's clock
      expect(list[0]!.lastErrorAt).toBeGreaterThanOrEqual(t1);
      expect(list[0]!.lastErrorAt).toBeLessThanOrEqual(t2);
    });

    it('a pending trigger has NO lastError field (only added for failed)', async () => {
      const j = new InMemoryJournal();
      await scheduleWorkflow(j, { id: 'p1', name: 'wf', at: 5000 }, 0);
      const list = await listTriggers(j);
      expect(list[0]!.lastError).toBeUndefined();
    });

    it('multiple triggers: returned sorted alphabetically by id', async () => {
      const j = new InMemoryJournal();
      await scheduleWorkflow(j, { id: 'zeta', name: 'wf', at: 0 }, 0);
      await scheduleWorkflow(j, { id: 'alpha', name: 'wf', at: 0 }, 0);
      await scheduleWorkflow(j, { id: 'mid', name: 'wf', at: 0 }, 0);
      const list = await listTriggers(j);
      expect(list.map((t) => t.id)).toEqual(['alpha', 'mid', 'zeta']);
    });

    // The key-value port is gone (it enumerated through `listKeys`). CHANGELOG: "`createGnl({ journal })`, ... and `runDurable({ journal })`
    // refuse a hand-made `{ get, put }` journal (or a wrapper or copy of a store's) at once with `StorePortMissingError`": the same
    // hand-made journal is refused by name here, before anything is read.
    it('a hand-made { get, put } journal is refused by name (it has no store to enumerate)', async () => {
      const handMade = { get: async () => undefined, put: async () => {} } as any;
      await expect(listTriggers(handMade)).rejects.toThrow(/listTriggers was handed an object the store did not make/);
    });

    it('read-only: the call does NOT change state (fireCount/nextRunAt stay the same, next poll is unaffected)', async () => {
      const j = new InMemoryJournal();
      const runner = { calls: [] as string[], async runWorkflow(name: string, _i: unknown, o: any) { this.calls.push(o.runId); return { output: 'ok' }; } };
      await scheduleWorkflow(j, { id: 'ro', name: 'wf', every: 1000 }, realNow() - 1000); // due now

      await listTriggers(j);
      await listTriggers(j);
      expect((await pollScheduler(j, runner, 1000)).fired).toBe(1); // still fires normally
      expect(runner.calls).toEqual(['sched:ro:0']);
    });
  });

  // Audit: poll storm — on an empty schedule table, setInterval(1000ms) across many instances caused
  // tens of thousands of queries per second. start()/stop() is now a self-rescheduling setTimeout chain;
  // with `backoff: true`, if no trigger fires (fired=0) the interval grows ×2, resetting to pollMs once
  // a trigger fires, without overlapping. Default OFF: since the scheduler is timing-critical, we don't
  // want a trigger firing after a quiet period to be delayed up to maxPollMs by default — backoff only
  // kicks in when explicitly requested.
  // A poll is seen at the store's due read (`scheduler.dueTriggers`, the first read of every poll), patched in place on the store.
  describe('poll backoff (poll storm prevention, opt-in)', () => {
    async function onDueRead(j: InMemoryJournal, seen: (n: number) => Promise<void> | void) {
      const sched = (await scopeOf(j, 'test')).store.scheduler as any;
      const real = sched.dueTriggers.bind(sched);
      let n = 0;
      sched.dueTriggers = async (...a: unknown[]) => { n++; await seen(n); return real(...a); };
    }
    it('default (backoff not given): consecutive empty poll intervals stay CONSTANT', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      const times: number[] = [];
      await onDueRead(j, () => { times.push(Date.now()); });
      const sched = createScheduler(j, runner, { pollMs: 15, maxPollMs: 120 }); // backoff not given → default false
      // Virtual time: the assertion is a tick count in a fixed window, unmeasurable on a loaded machine.
      vi.useFakeTimers();
      try {
        sched.start();
        await vi.advanceTimersByTimeAsync(200); // same number, now virtual
        sched.stop();
      } finally {
        vi.useRealTimers();
      }

      expect(times.length).toBeGreaterThanOrEqual(8); // many polls at a constant ~15ms interval
      const gaps: number[] = [];
      for (let i = 1; i < times.length; i++) gaps.push(times[i]! - times[i - 1]!);
      // no growth: the last interval should not be much larger than the first (it would double if backoff were on)
      expect(gaps[gaps.length - 1]!).toBeLessThan(gaps[0]! * 2);
    });

    it('backoff:true (explicitly given): consecutive poll intervals grow while no triggers exist', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      const times: number[] = [];
      await onDueRead(j, () => { times.push(Date.now()); });
      const sched = createScheduler(j, runner, { pollMs: 15, maxPollMs: 120, backoff: true });
      // Virtual time: the assertion is about tick count and gap ratios, unmeasurable on a loaded machine.
      vi.useFakeTimers();
      try {
        sched.start();
        await vi.advanceTimersByTimeAsync(320); // same number, now virtual
        sched.stop();
      } finally {
        vi.useRealTimers();
      }

      expect(times.length).toBeGreaterThanOrEqual(4);
      const gaps: number[] = [];
      for (let i = 1; i < times.length; i++) gaps.push(times[i]! - times[i - 1]!);
      expect(gaps[1]!).toBeGreaterThan(gaps[0]! * 1.3);
      expect(gaps[2]!).toBeGreaterThan(gaps[1]! * 1.3);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(120 + 40);
    });

    it('backoff:true + poll interval resets to pollMs once a trigger fires', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      const sched = createScheduler(j, runner, { pollMs: 10, maxPollMs: 80, backoff: true });
      // Virtual time for the poll chain; the trigger's due time is the store's REAL clock, so each trigger is registered already due
      // on it (`realNow() - 1000`, wall clock captured before the fake). On the virtual clock the schedule is exact: ticks land at
      // 10,30,70,150 (doubling, capped at 80), so 151ms puts us just past the 4th tick with the interval pinned at the 80ms cap and
      // the next tick due at 230.
      const due = realNow() - 1000;
      vi.useFakeTimers();
      try {
        sched.start();
        await vi.advanceTimersByTimeAsync(151); // let a few backoff steps pass while idle
        await scheduleWorkflow(j, { id: 'r1', name: 'wf', at: due }, due);
        // The next tick (due at 230, still at the 80ms cap) must still pick up r1 — being backed off
        // doesn't mean triggers are missed, only that they wait for the next tick.
        await vi.advanceTimersByTimeAsync(90);
        expect(runner.calls.some((c) => c.runId === 'sched:r1:0')).toBe(true);

        runner.calls.length = 0;
        await scheduleWorkflow(j, { id: 'r2', name: 'wf', at: due }, due);
        // If firing reset the interval to pollMs (10ms), r2 is caught within a 30ms window (the next
        // tick after reset is due at most 20ms out). If the interval had stayed pinned at the 80ms
        // cap instead, the next tick would land at 310 — well outside this window — and it wouldn't.
        await vi.advanceTimersByTimeAsync(30);
        expect(runner.calls.some((c) => c.runId === 'sched:r2:0')).toBe(true);
        sched.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it('backoff:false (explicitly given, same behavior as default): constant poll interval', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      let calls = 0;
      await onDueRead(j, () => { calls++; });
      const sched = createScheduler(j, runner, { pollMs: 10, backoff: false });
      // Virtual time: the assertion is a call count in a fixed window, unmeasurable on a loaded machine.
      vi.useFakeTimers();
      try {
        sched.start();
        await vi.advanceTimersByTimeAsync(205); // same number, now virtual
        sched.stop();
      } finally {
        vi.useRealTimers();
      }
      expect(calls).toBeGreaterThanOrEqual(15);
    });

    it('no overlap: a slow poll in progress does not let a new tick start', async () => {
      const j = new InMemoryJournal();
      const runner = mockRunner(() => ({ output: 'ok' }));
      let active = 0;
      let maxActive = 0;
      let reads = 0;
      const sched0 = (await scopeOf(j, 'test')).store.scheduler as any;
      const real = sched0.dueTriggers.bind(sched0);
      sched0.dueTriggers = async (...a: unknown[]) => {
        reads++; active++;
        maxActive = Math.max(maxActive, active);
        const res = await real(...a);
        await new Promise((r) => setTimeout(r, 60));
        active--;
        return res;
      };
      const sched = createScheduler(j, runner, { pollMs: 10 });
      sched.start();
      await new Promise((r) => setTimeout(r, 200));
      sched.stop();
      expect(reads, 'setup: polls did run').toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(1);
    });
  });
});

// Long-running triggers: lock heartbeat (renew) + token-fenced state writes.
// The bug this file pins down: `pollScheduler` used to take a FIXED 60s lock, never renew it, and
// write the trigger state with a plain `put` at the end. A workflow running longer than the TTL
// therefore let a SECOND poller take the lock over and fire the SAME trigger again, and the late
// FIRST poller then wrote its STALE state back on top (fireCount/nextRunAt rolled back, `attempts`
// resurrected) → a third fire.
// TIME: a lock expires on the STORE's clock (SQLite `julianday('now')`, Postgres `clock_timestamp()`), which fake timers and
// `vi.setSystemTime` cannot steer. So the cells run in REAL time with the TTL scaled down (`TTL` below, 600 ms in place of 60 s; the
// custom-TTL cells 600/900 ms in place of 9 s) and every wait keeps its ratio to the TTL (a wait past the TTL, a heartbeat at ttl/3).
// A "genuine expiry" (the old clock jump while the heartbeat never ticks) is: the heartbeat's `setInterval` is faked and never advanced,
// the store's clock runs past the TTL. State is read through `listTriggers` and the trigger row (`readTrigger`), no key.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { scheduleWorkflow, pollScheduler, createScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';
import { scopeOf } from '../../durable/dist/store-scope.js';

const TTL = 600;
const PAST_TTL = TTL + 300;
// Real timers, captured before any fake is installed.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
async function until(what: string, cond: () => boolean, ceilingMs = 10_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ceilingMs) throw new Error(`timed out after ${ceilingMs} ms waiting for: ${what}`);
    await sleep(5);
  }
}
/** The heartbeat never ticks (its interval is faked and not advanced) while the store's clock runs: a genuine expiry. */
const freezeHeartbeat = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
const stateOf = async (j: InMemoryJournal, id: string) => (await listTriggers(j)).find((t) => t.id === id)!;
const rowOf = async (j: InMemoryJournal, id: string) => (await scopeOf(j, 'test')).store.scheduler.readTrigger({ orgId: '', ownerKey: '', triggerId: id });

/**
 * The takeover poll. The first poll after the lock has expired frees the dead hold; the freed trigger is retried after the crash
 * re-entry's backoff (1 s for a first entry: `retryBackoffMs`), so the second poll fires. Polls until something happened (real time),
 * and returns the sum: what the old code did in one poll.
 */
async function takeOver(j: InMemoryJournal, runner: WorkflowRunner, opts: Record<string, unknown>) {
  const sum = { fired: 0, rescheduled: 0, failed: 0, skipped: 0 };
  const t0 = Date.now();
  for (;;) {
    const r = await pollScheduler(j, runner, Date.now(), opts as never);
    sum.fired += r.fired; sum.rescheduled += r.rescheduled; sum.failed += r.failed; sum.skipped += r.skipped;
    if (sum.fired + sum.rescheduled + sum.failed + sum.skipped > 0) return sum;
    if (Date.now() - t0 > 8_000) return sum;
    await sleep(100);
  }
}

/** Runner whose run BLOCKS until the returned gate is opened (simulates a long workflow). */
function gatedRunner(opts: { fail?: boolean; suspended?: boolean } = {}) {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const calls: string[] = [];
  const runner: WorkflowRunner = {
    async runWorkflow(_name, _input, o) {
      const runId = o?.runId ?? 'x';
      calls.push(runId);
      await gate;
      if (opts.fail) throw new Error('boom');
      return { runId, suspended: opts.suspended };
    },
  };
  return { runner, calls, open: () => open() };
}

function fastRunner(opts: { suspended?: boolean } = {}) {
  const calls: string[] = [];
  const runner: WorkflowRunner = {
    async runWorkflow(_name, _input, o) {
      const runId = o?.runId ?? 'x';
      calls.push(runId);
      return { runId, suspended: opts.suspended };
    },
  };
  return { runner, calls };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scheduler: long-running trigger, lock + fencing', () => {
  it('heartbeat: a workflow longer than the lock TTL is fired only ONCE', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const j = new InMemoryJournal();
    const a = gatedRunner();
    const b = fastRunner();
    await scheduleWorkflow(j, { id: 'long', name: 'wf', at: Date.now() }, Date.now());

    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: TTL }); // holds the lock, workflow hasn't finished
    await until('A enters the workflow', () => a.calls.length === 1);
    await sleep(PAST_TTL + TTL); // well past the TTL — without a heartbeat the lock would be dead

    const r2 = await pollScheduler(j, b.runner, Date.now(), { owner: 'B', lockTtlMs: TTL });
    expect(r2.fired).toBe(0); // B could NOT take the lock over → no second fire
    expect(b.calls).toEqual([]);

    a.open();
    const r1 = await p1;
    expect(r1.fired).toBe(1);
    expect(a.calls).toEqual(['sched:long:0']); // a single fire in total
  });

  it('fencing: a stale poller cannot write the state back (fireCount/nextRunAt are preserved)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner();
    const b = fastRunner();
    // every=60s → the state after a fire is observable (fireCount+1, nextRunAt on the planned grid).
    await scheduleWorkflow(j, { id: 'e', name: 'wf', every: 60_000 }, Date.now() - 60_000); // due now

    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: TTL });
    await until('A enters the workflow', () => a.calls.length === 1); // precondition: A really is in flight holding the lock
    expect(a.calls).toEqual(['sched:e:0']);
    await sleep(PAST_TTL); // the store's clock runs past the TTL, the heartbeat never ticks → the lock genuinely expires

    const r2 = await takeOver(j, b.runner, { owner: 'B', lockTtlMs: TTL });
    expect(r2.fired).toBe(1); // B took over the expired lock and fired
    const afterB = await stateOf(j, 'e');
    expect(afterB.fireCount).toBe(1);
    const rowB = await rowOf(j, 'e');

    a.open(); // the late A now wants to write its own (stale) result
    const r1 = await p1;

    const afterA = await stateOf(j, 'e');
    expect(afterA).toEqual(afterB); // the stale write was REJECTED — the state is untouched
    expect(await rowOf(j, 'e')).toEqual(rowB);
    expect(afterA.fireCount).toBe(1); // not rolled back to 0
    expect(afterA.nextRunAt).toBe(afterB.nextRunAt); // B's grid stands
    expect(r1.fired).toBe(0); // the stale poller doesn't count a fire either
  });

  it('fencing: `attempts` is not resurrected by a stale write', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner({ fail: true }); // long AND then failing
    const b = fastRunner();
    await scheduleWorkflow(j, { id: 'r', name: 'wf', every: 60_000 }, Date.now() - 60_000);

    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: TTL });
    await until('A enters the workflow', () => a.calls.length === 1);
    expect(a.calls).toEqual(['sched:r:0']); // precondition: A really is in flight holding the lock
    await sleep(PAST_TTL); // genuine TTL expiry: the store's clock runs on, the heartbeat never ticks

    await takeOver(j, b.runner, { owner: 'B', lockTtlMs: TTL }); // takeover + successful fire → attempts=0
    a.open();
    const r1 = await p1; // A's workflow threw → it wants to write attempts=1 + backoff

    const st = await stateOf(j, 'r');
    expect(st.attempts).toBe(0); // the failure of the poller that lost the lock does NOT stick
    expect(st.fireCount).toBe(1);
    expect(r1.rescheduled).toBe(0);
    expect(r1.failed).toBe(0);
  });

  // The heartbeat must be stopped when the fire ends. `release()` KEEPS the fencing token (it only
  // pushes `expires` into the past), so a tick that outlives the fire renews a lock that was already
  // released — resurrecting it for a full TTL and locking out every later poll of the SAME runId.
  it('a released lock is NOT resurrected by a surviving heartbeat (the same runId is resumable)', async () => {
    const j = new InMemoryJournal();
    // A SUSPENDING workflow leaves fireCount untouched → the next poll retries the SAME runId
    // (`sched:s:0`) and therefore needs the SAME lock key to be free again.
    const r = fastRunner({ suspended: true });
    await scheduleWorkflow(j, { id: 's', name: 'wf', every: 60_000 }, Date.now() - 60_000); // due now
    // Scaled with the TTL (300 ms in place of 60 s): the heartbeat ticks at ttl/3 = 100 ms, the retry slot is 200 ms away.
    const ttl = 300; const retryMs = 200;

    const r1 = await pollScheduler(j, r.runner, Date.now(), { owner: 'A', retryMs, lockTtlMs: ttl });
    expect(r1.rescheduled).toBe(1);
    expect(r.calls).toEqual(['sched:s:0']);

    // ttl/3 = 100 ms falls inside this window: a heartbeat that survived the fire would tick and push the
    // released lock's `expires` from the past to now + ttl.
    await sleep(retryMs + 150);

    const r2 = await pollScheduler(j, r.runner, Date.now(), { owner: 'B', retryMs, lockTtlMs: ttl });
    expect(r2.rescheduled).toBe(1); // the lock was free → the suspended run is picked up again
    expect(r.calls).toEqual(['sched:s:0', 'sched:s:0']);
  });

  // The remaining gates. A stale poller must not increment its own counters and — the thing the
  // code explicitly claims to prevent — must not leave a diagnostic record on SOMEBODY ELSE's fire.
  it('CAS (budget-skip): a stale poller leaves no budget-skip record on another poller`s fire', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = fastRunner(); // must never be reached: the guard blocks A before runWorkflow
    const b = fastRunner();
    let openGuard!: () => void;
    const guardGate = new Promise<void>((res) => { openGuard = res; });
    let guardEntered = false;
    await scheduleWorkflow(j, { id: 'bs', name: 'wf', every: 60_000 }, Date.now() - 60_000);

    const p1 = pollScheduler(j, a.runner, Date.now(), {
      owner: 'A', lockTtlMs: TTL,
      budgetGuard: async () => { guardEntered = true; await guardGate; throw new Error('over budget'); },
    });
    await until('A enters the guard', () => guardEntered); // precondition: A holds the lock and is inside the guard
    await sleep(PAST_TTL);

    const r2 = await takeOver(j, b.runner, { owner: 'B', lockTtlMs: TTL }); // takeover + real fire
    expect(r2.fired).toBe(1);
    const afterB = await stateOf(j, 'bs');
    const rowB = await rowOf(j, 'bs');

    openGuard(); // the late A now overruns its budget and wants to record a skip
    const r1 = await p1;

    expect(r1.skipped).toBe(0); // the stale poller does not count a skip
    expect(await stateOf(j, 'bs')).toEqual(afterB); // …nor push nextRunAt around
    const rowA = await rowOf(j, 'bs');
    expect(rowA, 'the trigger row is exactly the one B left: no skip note on its fire').toEqual(rowB);
    expect(rowA!.lastError).toBeNull();
    expect(a.calls).toEqual([]);
  });

  it('CAS (failed): a stale poller cannot mark the trigger failed or leave a fail record', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner({ fail: true });
    const b = fastRunner();
    // maxAttempts=1 → A's single failure lands on the TERMINAL 'failed' branch, not the retry branch.
    await scheduleWorkflow(j, { id: 'f', name: 'wf', every: 60_000, maxAttempts: 1 }, Date.now() - 60_000);

    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: TTL });
    await until('A enters the workflow', () => a.calls.length === 1);
    expect(a.calls).toEqual(['sched:f:0']);
    await sleep(PAST_TTL);

    const r2 = await takeOver(j, b.runner, { owner: 'B', lockTtlMs: TTL });
    // CHANGELOG: "after `maxAttempts` entries the fire gives up and the trigger keeps its calendar (D3)". A's entry was the one
    // allowed (maxAttempts 1), so B's takeover is a second entry: the fire is given up (counted as failed), the trigger stays
    // `pending` and goes on with its calendar. What is pinned is unchanged: A's stale terminal failure must not touch that.
    expect(r2.failed).toBe(1);
    expect(r2.fired).toBe(0);
    const afterB = await stateOf(j, 'f');
    const rowB = await rowOf(j, 'f');

    a.open();
    const r1 = await p1;

    expect(r1.failed).toBe(0);
    const st = await stateOf(j, 'f');
    expect(st.status).toBe('pending'); // a live trigger is not killed by a poller that lost the lock
    expect(st.lastError, 'no FAIL note on B\'s successful fire').toBeUndefined();
    expect(st).toEqual(afterB);
    expect(await rowOf(j, 'f')).toEqual(rowB);
  });

  it('CAS (done, kind=`at`): a one-shot trigger is counted as fired by exactly ONE poller', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner();
    const b = fastRunner();
    await scheduleWorkflow(j, { id: 'once', name: 'wf', at: Date.now() }, Date.now());

    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: TTL });
    await until('A enters the workflow', () => a.calls.length === 1);
    expect(a.calls).toEqual(['sched:once:0']);
    await sleep(PAST_TTL);

    const r2 = await takeOver(j, b.runner, { owner: 'B', lockTtlMs: TTL });
    expect(r2.fired).toBe(1);

    a.open();
    const r1 = await p1;

    expect(r1.fired).toBe(0);
    expect(r1.fired + r2.fired).toBe(1); // ONE trigger → ONE reported fire, across both pollers
    expect((await stateOf(j, 'once')).status).toBe('done');
  });

  it('CAS (suspended): a stale poller cannot drag a suspended trigger`s retry time backwards', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner({ suspended: true });
    const b = fastRunner({ suspended: true });
    await scheduleWorkflow(j, { id: 'sp', name: 'wf', every: 60_000 }, Date.now() - 60_000);

    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', retryMs: 30_000, lockTtlMs: TTL });
    await until('A enters the workflow', () => a.calls.length === 1);
    expect(a.calls).toEqual(['sched:sp:0']);
    await sleep(PAST_TTL);

    const bStart = Date.now();
    const r2 = await takeOver(j, b.runner, { owner: 'B', retryMs: 30_000, lockTtlMs: TTL });
    expect(r2.rescheduled).toBe(1);
    const afterB = await stateOf(j, 'sp');
    // B's retry slot is the STORE's clock + retryMs (the old exact number came from the faked wall clock).
    expect(afterB.nextRunAt).toBeGreaterThanOrEqual(bStart + 30_000);
    expect(afterB.nextRunAt).toBeLessThan(Date.now() + 30_000 + 1);

    a.open(); // the late A wants its own retry slot (a later one on this clock: it commits after B)
    const r1 = await p1;

    expect(r1.rescheduled).toBe(0);
    const st = await stateOf(j, 'sp');
    expect(st.nextRunAt).toBe(afterB.nextRunAt); // B's slot stands: the stale write did not move it
    expect(st).toEqual(afterB);
  });
});

// `lockTtlMs` is a PUBLIC, README-documented option (pollScheduler + createScheduler) that had ZERO
// coverage: every other test in this file runs on the 60s default, so hard-coding 60_000 and ignoring
// the option entirely kept the whole suite green. Two separate claims are pinned below, because they
// fail to different mutations: (1) the ACQUISITION really uses the given TTL — a shorter TTL means an
// earlier real takeover; (2) the HEARTBEAT interval is derived from the given TTL (ttl/3), not from
// the default — a custom TTL that is being renewed survives past its own expiry.
// Here the cells are real-time: a takeover after 900 ms is possible only if the given 600 ms TTL was honoured (the default is 60 s).
describe('scheduler: custom lockTtlMs', () => {
  it('a short lockTtlMs really expires that early — the second poller takes over and fires', async () => {
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner();
    const b = fastRunner();
    await scheduleWorkflow(j, { id: 'tt', name: 'wf', every: 60_000 }, Date.now() - 60_000); // due now

    // A holds the lock with a 600 ms TTL; the store's clock then runs to 900 ms: past A's OWN ttl but far short
    // of the 60s default — so a takeover here is only possible if `lockTtlMs` was actually honoured.
    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: TTL });
    await until('A enters the workflow', () => a.calls.length === 1); // precondition: A is in flight holding the lock
    expect(a.calls).toEqual(['sched:tt:0']);
    await sleep(PAST_TTL);

    const r2 = await takeOver(j, b.runner, { owner: 'B' });
    expect(r2.fired).toBe(1); // B took the short lock over and FIRED
    expect(b.calls).toEqual(['sched:tt:0']); // …the same fire A is still running

    a.open(); // A finishes late; the fence discards its result (as with any takeover)
    expect((await p1).fired).toBe(0);
  });

  it('the heartbeat follows the CUSTOM ttl/3 — a 900 ms lock renewed every 300 ms is still alive at twice its own TTL', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const j = new InMemoryJournal();
    const a = gatedRunner();
    const b = fastRunner();
    await scheduleWorkflow(j, { id: 'hb', name: 'wf', every: 60_000 }, Date.now() - 60_000);

    const ttl = 900;
    const p1 = pollScheduler(j, a.runner, Date.now(), { owner: 'A', lockTtlMs: ttl });
    await until('A enters the workflow', () => a.calls.length === 1);
    expect(a.calls).toEqual(['sched:hb:0']);

    // The heartbeat runs on real timers at ttl/3 = 300 ms: the lock is renewed again and again. After 2 x ttl the ORIGINAL expiry is long past.
    // A heartbeat driven by the DEFAULT ttl (60s/3 = 20s) would not have ticked yet, the lock would be dead and B would take it.
    await sleep(ttl * 2);

    const r2 = await pollScheduler(j, b.runner, Date.now(), { owner: 'B' });
    expect(r2.fired).toBe(0); // the renewed lock still stands → NO second fire
    expect(b.calls).toEqual([]);

    a.open();
    const r1 = await p1;
    expect(r1.fired).toBe(1);
    expect(a.calls).toEqual(['sched:hb:0']); // a single fire in total
  });

  // …and the OPTION HAS TO ARRIVE. `createScheduler` is the documented entry point (README:39 says
  // lockTtlMs applies "on both pollScheduler and createScheduler") and it reaches pollScheduler only
  // through one hand-written forwarding list. Asserted by the same behaviour as the first test,
  // driven through createScheduler: a 600 ms lock is takeable at 900 ms, a 60s one isn't.
  it('createScheduler forwards lockTtlMs to the poll it performs', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    freezeHeartbeat();
    const j = new InMemoryJournal();
    const a = gatedRunner();
    const b = fastRunner();
    await scheduleWorkflow(j, { id: 'cs', name: 'wf', every: 60_000 }, Date.now() - 60_000); // due now

    const sched = createScheduler(j, a.runner, { owner: 'A', lockTtlMs: TTL });
    const p1 = sched.poll(Date.now()); // NOT start() — one deliberate poll, no background loop to stop
    await until('the scheduler enters the workflow', () => a.calls.length === 1); // precondition: in flight, holding the lock
    expect(a.calls).toEqual(['sched:cs:0']);
    await sleep(PAST_TTL); // past 600 ms, far short of the 60s default

    const r2 = await takeOver(j, b.runner, { owner: 'B' });
    expect(r2.fired).toBe(1); // 0 = the option never left createScheduler and a 60s lock was taken
    expect(b.calls).toEqual(['sched:cs:0']);

    a.open();
    expect((await p1).fired).toBe(0); // the fence discards the superseded poller's result, as ever
  });
});

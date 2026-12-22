// A trigger is ONE row of the store (CHANGELOG: its definition and its state are written in one statement, "register, replace,
// re-register a trigger"). Invariant: after a crash at any point of a registration, running the SAME call again converges to a
// trigger the poller fires — and never fires a run id twice.
//
// Before: a replace / repair wrote the two halves as two puts and the same-spec check read only the definition. A crash between the
// puts left a new definition next to the old state (`done` or `failed`), and the identical call on the next boot found "the same
// spec" and did nothing: the trigger never fired again (4/4 scenarios, in-memory and SQLite).
//
// Now there is no window between two writes to hit; the crash is injected where it can still happen: the process stops BEFORE the
// store's one statement (the store's `registerTrigger` throws once), and the identical call must still converge.
//
// CHANGELOG: "`moveTrigger` and `TriggerInfo.movedTo` are removed: `unscheduleWorkflow`, then `scheduleWorkflow` with the owner (D8)."
// The old case of `moveTrigger` stopped between its writes is removed with it; what it guarded (the identical call after a crash
// converges to ONE trigger that fires) is the first cell below, and the registration after `unscheduleWorkflow` is trigger-lifecycle.test.ts.
//
// The records 0.9.0 / 0.10 left are written by the real 0.18 package and upgraded (`write018`; SQLite only, as the fixture is). A trigger
// is due by the store's clock, so registrations are dated in the past and a period is waited out in real time.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { InMemoryJournal, toJournal, type Journal } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers.reverse()) await c(); });

/** The process stops before the store's one registration statement: `registerTrigger` throws once when armed. */
async function crashing(j: Journal) {
  const ctl = { armed: false, crashed: 0 };
  const sched = (await scopeOf(j, 'test')).store.scheduler as any;
  const real = sched.registerTrigger.bind(sched);
  sched.registerTrigger = async (...a: unknown[]) => { if (ctl.armed) { ctl.armed = false; ctl.crashed++; throw new Error('crash before the trigger statement'); } return real(...a); };
  return { j, ctl };
}

function runner(): WorkflowRunner & { runIds: string[] } {
  const runIds: string[] = [];
  return { runIds, async runWorkflow(_n, _i, o) { runIds.push(o?.runId ?? '?'); return { runId: o?.runId ?? '?' }; } };
}

const T0 = Date.UTC(2026, 0, 1);
const stores = [
  ['in-memory', () => new InMemoryJournal() as Journal],
  ['sqlite', () => toJournal(new SqliteStorage(':memory:').runs)],
] as const;

async function tryCall(f: () => Promise<unknown>): Promise<string> {
  try { await f(); return ''; } catch (e) { return (e as Error).message; }
}

/** The 0.18 world written by the real 0.18 package, then opened by this copy of durable (refused until `upgrade()`) and upgraded. */
async function upgraded(write: Parameters<typeof write018>[0]) {
  const path = await write018(write);
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = 'test-key-0123456789abcdef-0123456789';
  const storage = new SqliteStorage(path);
  let refusal: unknown;
  try { await storage.memory.getThread('refused-before-the-upgrade'); } catch (e) { refusal = e; }
  expect(refusal, 'a 0.18 database is refused until the upgrade').toBeDefined();
  const report: any = await storage.upgrade();
  closers.push(async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
  const detail = report.steps.find((x: any) => (x.step ?? x.name) === 'legacy-triggers')!.detail as Record<string, any>;
  return { j: toJournal(storage.runs as never) as Journal, detail };
}

describe.each(stores)('a crash before a trigger\'s registration statement — %s', (_label, mk) => {
  it('a fired one-shot replaced by every:1000 — the identical call after the crash leaves a trigger that fires', async () => {
    const { j, ctl } = await crashing(mk());
    const r = runner();
    const reg = Date.now() - 3000; // three occurrences are due; `catchup` fires them one per poll
    const spec = { id: 'job', name: 'w', every: 1000, misfire: 'catchup' as const, ifExists: 'replace' as const };
    await scheduleWorkflow(j, { id: 'job', name: 'w', at: reg + 1000 }, reg);
    await pollScheduler(j, r, 0);
    expect(r.runIds).toEqual(['sched:job:0']);
    ctl.armed = true;
    const crashed = await tryCall(() => scheduleWorkflow(j, spec, reg));
    expect(crashed).toMatch(/crash before the trigger statement/);
    expect(ctl.crashed, 'setup: the crash was injected').toBe(1);
    // A poll between the crash and the reboot does not fire the old one-shot again.
    await pollScheduler(j, r, 0);
    expect(r.runIds).toEqual(['sched:job:0']);
    await scheduleWorkflow(j, spec, reg);
    for (let k = 1; k <= 3; k++) await pollScheduler(j, r, 0);
    expect(r.runIds.length).toBeGreaterThan(1);
    expect(new Set(r.runIds).size, 'a run id fired twice').toBe(r.runIds.length);
    expect((await listTriggers(j))[0]).toMatchObject({ id: 'job', kind: 'every', status: 'pending' });
  });
});

describe('records written by 0.9 / 0.10 (a 0.18 database, upgraded)', () => {
  it("0.9's every:0 trigger (not carried: unplaced) → the corrected call crashes → the identical call fires it", async () => {
    const { j, detail } = await upgraded(async (o) => {
      await o.put('sched:def:hb', { name: 'w', input: undefined, kind: 'every', value: 0, maxAttempts: 5, misfire: 'skip' }); // the shape 0.9 accepted
      await o.put('sched:state:hb', { nextRunAt: T0, attempts: 0, fireCount: 0, status: 'pending' });
    });
    expect(detail.unplaced.map((x: any) => x.id), 'the every:0 trigger is listed, not carried').toEqual(['hb']);
    const { ctl } = await crashing(j);
    const r = runner();
    await pollScheduler(j, r, 0);
    expect(r.runIds, 'the invalid trigger never fires').toEqual([]);
    ctl.armed = true;
    expect(await tryCall(() => scheduleWorkflow(j, { id: 'hb', name: 'w', every: 1000 }, Date.now() - 1000))).toMatch(/crash before/);
    expect(ctl.crashed).toBe(1);
    await scheduleWorkflow(j, { id: 'hb', name: 'w', every: 1000 }, Date.now() - 1000);
    await pollScheduler(j, r, 0);
    expect(r.runIds.length).toBeGreaterThan(0);
    expect((await listTriggers(j))[0]!.status).toBe('pending');
  });

  it("'keep' with a different spec and a lost state — the repair takes the STORED schedule, not the one it was told to ignore", async () => {
    // 0.18 left a definition with no state (`stateless`). LEFT RED, for the lead: the upgrade does not carry a definition without a state
    // (it lists it as `stateless`; invalid-spec.test.ts asserts that), so there is no stored schedule for `keep` to keep and the call
    // registers the NEW spec (value 5000). No CHANGELOG line states that; the old promise (the repair takes the STORED schedule) is not held.
    const { j } = await upgraded(async (o) => {
      await o.put('sched:def:k', { name: 'w', input: undefined, kind: 'every', value: 60_000, maxAttempts: 5, misfire: 'skip' });
    });
    await scheduleWorkflow(j, { id: 'k', name: 'w', every: 5_000, ifExists: 'keep' }, T0 + 1000);
    expect((await listTriggers(j))[0]).toMatchObject({ value: 60_000, nextRunAt: T0 + 1000 + 60_000 });
  });

  it('a state written before the fingerprint (no `of`) is trusted: a done one-shot registered again stays done, nothing fires, nothing warns', async () => {
    const { j } = await upgraded(async (o) => {
      await o.put('sched:def:once', { name: 'w', input: undefined, kind: 'at', value: T0 + 1000, maxAttempts: 5, misfire: 'skip' });
      await o.put('sched:state:once', { nextRunAt: T0 + 1000, attempts: 0, fireCount: 1, status: 'done' }); // no `of`
    });
    const r = runner();
    expect((await listTriggers(j))[0], 'setup: the done one-shot was carried').toMatchObject({ id: 'once', status: 'done', fireCount: 1 });
    const stored = await (await scopeOf(j, 'test')).store.scheduler.readTrigger({ orgId: '', ownerKey: '', triggerId: 'once' });
    warn.mockClear();
    await scheduleWorkflow(j, { id: 'once', name: 'w', at: T0 + 1000 }, T0 + 3000);
    await pollScheduler(j, r, 0);
    expect(r.runIds).toEqual([]);
    expect(await (await scopeOf(j, 'test')).store.scheduler.readTrigger({ orgId: '', ownerKey: '', triggerId: 'once' })).toEqual(stored);
    expect(warn).not.toHaveBeenCalled();
  });

  it('once the poller has fired a trigger, the identical registration is a no-op (the poller stamps the state it writes)', async () => {
    const { j } = await upgraded(async (o) => {
      await o.put('sched:def:p', { name: 'w', input: undefined, kind: 'every', value: 3_600_000, maxAttempts: 5, misfire: 'skip' });
      await o.put('sched:state:p', { nextRunAt: T0, attempts: 0, fireCount: 0, status: 'pending' }); // a pre-0.10 state: no `of`
    });
    const r = runner();
    await pollScheduler(j, r, 0);
    expect(r.runIds).toEqual(['sched:p:0']);
    const rowOf = async () => (await scopeOf(j, 'test')).store.scheduler.readTrigger({ orgId: '', ownerKey: '', triggerId: 'p' });
    const afterFire = await rowOf();
    expect(afterFire).toMatchObject({ fireCount: 1 });
    warn.mockClear();
    await scheduleWorkflow(j, { id: 'p', name: 'w', every: 3_600_000 }, T0 + 1500);
    expect(await rowOf()).toEqual(afterFire);
    expect(warn).not.toHaveBeenCalled();
  });
});

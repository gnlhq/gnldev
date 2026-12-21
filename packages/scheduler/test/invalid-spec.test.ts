// A trigger definition in the journal is always one the poller can fire.
//
// Measured on 0.9.0 (in-memory and SQLite):
//  · `scheduleWorkflow({ cron: '0 25 * * *' })` threw — AFTER writing `sched:def:<id>`. The orphan
//    definition stayed. Re-registering the same id with a FIXED cron then went down the orphan-repair
//    branch, which keeps the stored definition and only writes a state: every poll fired the workflow
//    with the same runId, threw in computeNext on the broken cron, and the triggers sorted after it
//    never fired at all.
//  · `every: 0` (and a negative or NaN period) was accepted and fired on every poll.
// The fix is in the owning layer: the whole spec is validated before anything is written; a stored
// definition that is not valid (written by 0.9.0) is replaced by the next valid registration of that id;
// and the poller does not fire an invalid stored definition — it fails that one trigger, loudly, and
// keeps going.
//
// Every trigger is a row of the store now, due by the STORE's clock (CHANGELOG: "A trigger is due by the store's clock ...
// `pollScheduler`'s `now` is only the time handed to `budgetGuard`"): a trigger registered with a `now` in the past is due at
// once, and a period of a few hundred ms is waited out in real time. The records 0.9.0 left are written by the real 0.18
// package and upgraded (`legacy-018.ts`).
import { describe, it, expect, vi, afterEach, afterAll } from 'vitest';
import { InMemoryStorage, toJournal } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scheduleWorkflow, pollScheduler, listTriggers } from '../src/index.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';

afterEach(() => vi.restoreAllMocks());
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers.reverse()) await c(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const journals: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => toJournal(new SqliteStorage(':memory:').runs)],
];

function runner() {
  const fired: string[] = [];
  const runIds: string[] = [];
  return {
    fired,
    runIds,
    runWorkflow: async (name: string, _i: unknown, o?: { runId?: string }) => {
      fired.push(name);
      runIds.push(o?.runId ?? 'x');
      return { runId: o?.runId ?? 'x' };
    },
  };
}

// A registration dated in the past is due at once on the store's clock.
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const HOUR = 3600_000;

describe.each(journals)('invalid trigger specs — %s', (_n, mk) => {
  it('CONTROL: two healthy triggers both fire', async () => {
    const j = mk(); const r = runner();
    await scheduleWorkflow(j, { id: 'a-ok', every: 100, name: 'wa' });
    await scheduleWorkflow(j, { id: 'z-ok', every: 100, name: 'wz' });
    await sleep(150);
    await pollScheduler(j, r);
    expect(r.fired.sort()).toEqual(['wa', 'wz']);
  });

  it('an invalid cron is refused and leaves nothing in the store', async () => {
    const j = mk();
    await expect(scheduleWorkflow(j, { id: 'a-bad', cron: '0 25 * * *', name: 'wbad' }, T0)).rejects.toThrow(/trigger 'a-bad'.*cron/s);
    expect(await listTriggers(j)).toEqual([]);
  });

  it('after a refused registration, polling does not throw and the healthy trigger fires', async () => {
    const j = mk(); const r = runner();
    await expect(scheduleWorkflow(j, { id: 'a-bad', cron: '0 25 * * *', name: 'wbad' }, T0)).rejects.toThrow();
    await scheduleWorkflow(j, { id: 'z-ok', every: 100, name: 'wz' });
    await sleep(150);
    await pollScheduler(j, r);
    expect(r.fired).toEqual(['wz']);
    expect((await listTriggers(j)).map((t) => t.id)).toEqual(['z-ok']);
  });

  it('re-registering the same id with a FIXED spec gives a working trigger and does not break polling', async () => {
    const j = mk(); const r = runner();
    await expect(scheduleWorkflow(j, { id: 'a-bad', cron: '0 25 * * *', name: 'wbad' }, T0)).rejects.toThrow();
    await scheduleWorkflow(j, { id: 'a-bad', cron: '0 3 * * *', name: 'wbad' }, T0); // the fix: registered at T0, its 03:00 slot is past by the store's clock
    await scheduleWorkflow(j, { id: 'z-ok', every: 1000, name: 'wz' }, T0);
    const errs: string[] = [];
    for (let i = 0; i < 3; i++) {
      try { await pollScheduler(j, r); } catch (e) { errs.push((e as Error).message); }
      await sleep(10);
    }
    expect({ errs, okFired: r.fired.includes('wz'), badFired: r.fired.filter((x) => x === 'wbad').length })
      .toEqual({ errs: [], okFired: true, badFired: 1 });
  });

  it.each([
    ['every: 0', { every: 0 }, /every/],
    ['every: -5', { every: -5 }, /every/],
    ['every: NaN', { every: Number.NaN }, /every/],
    ['every: Infinity', { every: Number.POSITIVE_INFINITY }, /every/],
    ['at: NaN', { at: Number.NaN }, /at/],
    ['cron with 4 fields', { cron: '0 3 * *' }, /cron/],
    ['cron that never matches (31 February)', { cron: '0 0 31 2 *' }, /cron/],
    ['none of at/every/cron', {}, /one of at \| every \| cron/],
    ['two of at/every/cron', { every: 1000, cron: '0 3 * * *' }, /only one of at \| every \| cron/],
    ['maxAttempts: 0', { every: 1000, maxAttempts: 0 }, /maxAttempts/],
    ['misfire typo', { every: 1000, misfire: 'catch-up' }, /misfire/],
    ['empty workflow name', { every: 1000, name: '' }, /name/],
  ])('%s is refused before anything is written', async (_label, bad, msg) => {
    const j = mk();
    await expect(scheduleWorkflow(j, { id: 'x', name: 'w', ...(bad as object) } as any, T0)).rejects.toThrow(msg);
    expect(await listTriggers(j)).toEqual([]);
  });

  it('every: 1 (the smallest positive period) is legal and fires under its own run ids, one per occurrence', async () => {
    // On the store's clock a 1 ms grid has an occurrence at every millisecond, so "the same instant: nothing new is due" cannot be
    // staged; what is asserted is that the period is accepted and each fire is a new occurrence (a new run id), never a repeat.
    const j = mk(); const r = runner();
    await scheduleWorkflow(j, { id: 'fast', every: 1, name: 'wf' });
    expect((await listTriggers(j))[0]).toMatchObject({ id: 'fast', kind: 'every', value: 1 });
    await sleep(5);
    await pollScheduler(j, r);
    await sleep(5);
    await pollScheduler(j, r);
    expect(r.runIds.length).toBeGreaterThanOrEqual(1);
    expect(r.runIds[0]).toBe('sched:fast:0');
    expect(new Set(r.runIds).size).toBe(r.runIds.length);
  });

  it('a fire is on the grid, not on every poll: polls inside one period fire once', async () => {
    const j = mk(); const r = runner();
    await scheduleWorkflow(j, { id: 'grid', every: HOUR, name: 'wf' }, T0); // dated in the past: due at once, the next slot is an hour on
    await pollScheduler(j, r);
    await pollScheduler(j, r);
    await pollScheduler(j, r);
    expect(r.fired).toEqual(['wf']);
  });

  it('a past `at` is legal (fires on the next poll)', async () => {
    const j = mk(); const r = runner();
    await scheduleWorkflow(j, { id: 'late', at: T0 - HOUR, name: 'wl' }, T0);
    await pollScheduler(j, r);
    expect(r.fired).toEqual(['wl']);
  });
});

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
  return { j: toJournal(storage.runs as never) as any, detail };
}

describe('journals written by 0.9.0 (a 0.18 database, upgraded)', () => {
  /** What 0.9.0 left after `scheduleWorkflow({ id, cron: '0 25 * * *' })` threw: a definition, no state. */
  const orphanBrokenCron = async (o: any, id: string) => {
    await o.put(`sched:def:${id}`, { name: 'wbad', input: undefined, kind: 'cron', value: '0 25 * * *', maxAttempts: 5, misfire: 'skip' });
  };

  it('a corrected re-registration replaces a broken orphan definition (the fix wins)', async () => {
    const { j, detail } = await upgraded((o) => orphanBrokenCron(o, 'a-bad'));
    // A definition with no state is listed `stateless` by the upgrade and shown failed with its reason (the next registration repairs it).
    expect(detail.stateless).toEqual(['a-bad']);
    expect((await listTriggers(j)).map((t) => [t.id, t.status])).toEqual([['a-bad', 'failed']]);
    expect((await listTriggers(j))[0]!.lastError, 'it says why').toMatch(/its state is missing/);
    const r = runner();
    await scheduleWorkflow(j, { id: 'a-bad', cron: '0 3 * * *', name: 'wbad' }, T0);
    await scheduleWorkflow(j, { id: 'z-ok', every: 1000, name: 'wz' }, T0);
    const errs: string[] = [];
    for (let i = 0; i < 3; i++) {
      try { await pollScheduler(j, r); } catch (e) { errs.push((e as Error).message); }
      await sleep(10);
    }
    expect({ errs, badFired: r.fired.filter((x) => x === 'wbad').length, okFired: r.fired.includes('wz') })
      .toEqual({ errs: [], badFired: 1, okFired: true });
    expect((await listTriggers(j)).find((t) => t.id === 'a-bad')).toMatchObject({ kind: 'cron', value: '0 3 * * *' });
  });

  it('an `every: 0` trigger (def + state) is not carried: it never fires and the others still fire', async () => {
    const { j, detail } = await upgraded(async (o) => {
      await o.put('sched:def:zero', { name: 'w0', input: undefined, kind: 'every', value: 0, maxAttempts: 5, misfire: 'skip' });
      await o.put('sched:state:zero', { nextRunAt: T0, attempts: 0, fireCount: 0, status: 'pending' });
    });
    expect(detail.unplaced.map((x: any) => x.id)).toEqual(['zero']);
    expect(detail.unplaced[0].reason).toMatch(/every/);
    const r = runner();
    await scheduleWorkflow(j, { id: 'z-ok', every: 100, name: 'wz' });
    for (let i = 0; i < 3; i++) { await sleep(150); await pollScheduler(j, r); }
    expect(r.fired.filter((x) => x === 'w0')).toEqual([]);
    expect(r.fired.filter((x) => x === 'wz').length).toBe(3);
    expect((await listTriggers(j)).find((t) => t.id === 'zero')).toBeUndefined();
  });

  it('re-registering the `every: 0` trigger with a valid period revives it, keeping its fire counter', async () => {
    const { j } = await upgraded(async (o) => {
      await o.put('sched:def:zero', { name: 'w0', input: undefined, kind: 'every', value: 0, maxAttempts: 5, misfire: 'skip' });
      await o.put('sched:state:zero', { nextRunAt: T0, attempts: 0, fireCount: 7, status: 'pending' });
    });
    const r = runner();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await scheduleWorkflow(j, { id: 'zero', every: HOUR, name: 'w0' }, T0);
    await pollScheduler(j, r);
    await pollScheduler(j, r);
    expect(r.runIds).toEqual(['sched:zero:7']); // not :0 — that run id may already have completed
  });

  it('a VALID stored trigger is not redefined silently: a different spec is refused, and `keep` leaves it', async () => {
    const j = journals[0]![1]();
    await scheduleWorkflow(j, { id: 't', every: 1000, name: 'w' }, T0);
    await expect(scheduleWorkflow(j, { id: 't', every: 5000, name: 'w' }, T0)).rejects.toThrow(/already scheduled/);
    await scheduleWorkflow(j, { id: 't', every: 5000, name: 'w', ifExists: 'keep' }, T0);
    expect((await listTriggers(j))[0]).toMatchObject({ value: 1000 });
  });
});

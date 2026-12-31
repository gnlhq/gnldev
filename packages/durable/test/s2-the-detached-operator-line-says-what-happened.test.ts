// S-2 operator line and launch fate at a DETACHED executor.
//   P1: the sweep's warning `could not be continued here: … (…)` never claims a change that did not happen: a. own store not
//       upgraded -> released, "(it waits for `gnl upgrade`)"; b. no past + ordinary failure -> removed; c. a past + ordinary
//       failure -> parked, "(parked; see `gnl pending`)"; d. `run_erased` -> removed; e. the record is changed by someone
//       else between the launch's failure and its write (the compare loses) -> "(its record was not changed here)".
//   P2: two runs whose launches reject with the SAME error object: the first (no past) says removed, the second (a past)
//       says parked: a decision is never reported for a later run.
//   P3 (removed): a bare-named UpgradeRequiredError while the own store's mark read FAILS: released. CHANGELOG: `ownStoreQuestionFailure`
//       and `ownStoreRefusal` are removed and "the worker no longer asks 'is it my own store?'"; P1a and P4 still assert that a
//       launch ended by the store's format refusal is released.
//   P4: the executor on instance b, the launch's `runDurable` through instance a of the same database, whose recorded format is
//       not this version's: released.
// "Not upgraded" is a real `StoreFormatError` (CHANGELOG "A store of an earlier format is not served at all"): the launch goes
// through a store object opened while the database's format fact differs (what an earlier release left); the executor's own
// store served when it opened. The sweep takes over seeded `released` records, as another process's leftover. Real stores
// (SQLite; Postgres when GNL_PG_URL is set).
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, afterEach, afterAll, vi, beforeAll, beforeEach } from 'vitest';
import { claimRunOwner, runDurable, toJournal, user, DetachedRuns, inMemoryLiveness } from '../src/index.js';
import { seedExec, execRowOf } from './fixtures/exec-store.js';
import { lowerStoreFormat } from './k7a/lower-format.js';
import { newDueStore, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { scopeOf } from '../src/store-scope.js';
import { createMockModel, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
const T = { timeout: 60_000 };

/** A store this version created, holding the given runs. */
async function store(kind: Kind, ...runs: Array<{ id: string; past?: boolean; exec?: boolean }>): Promise<DueStore> {
  const s = await newDueStore(kind); stores.push(s);
  const first = s.open();
  await claimRunOwner(toJournal(first.runs) as never, 'store-created', user('ayse'));
  // A `released` executor record is another process's leftover.
  for (const r of runs) if (r.exec === false) await claimRunOwner(toJournal(first.runs) as never, r.id, user('ayse')); else await seedExec(toJournal(first.runs), r.id, { owner: 'a-process-that-is-gone', status: 'released', agent: 'a', past: r.past ?? false });
  await s.release();
  return s;
}
const notUpgraded = async (s: DueStore): Promise<void> => { await lowerStoreFormat(s); };

async function startedWithWrapped(own: DueStore, code: string): Promise<any> {
  const ownStorage = own.open();
  const runs = new DetachedRuns({ journal: toJournal(ownStorage.runs), liveness: inMemoryLiveness(), resume: () => { throw new Error('no takeover here'); }, sweepMs: 0 });
  const model = createMockModel(async () => finalTextResult('done'));
  const launch = async (signal: AbortSignal) => {
    try { return await runDurable({ journal: toJournal(ownStorage.runs), runId: 'r1', model, prompt: 'go', caller: user('ayse'), abortSignal: signal } as never); }
    catch (cause) { throw Object.assign(new Error(`the run is over (${code})`), { code, cause }); }
  };
  try { await runs.start({ runId: 'r1', launch: launch as never }); } catch { /* may leave start() */ }
  await new Promise((r) => setTimeout(r, 50));
  const row = await execRowOf(toJournal(ownStorage.runs), 'r1');
  await runs.close();
  return row === undefined ? undefined : { status: row.execStatus, owner: row.holderProcessId ?? undefined };
}


const warn = { mock: { calls: [] as unknown[][] } };
const realWarn = console.warn;
beforeEach(() => { warn.mock.calls = []; console.warn = ((...a: unknown[]) => { warn.mock.calls.push(a); }) as typeof console.warn; });
afterEach(() => { console.warn = realWarn; });
const lineOf = (runId: string): string => {
  const l = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(`run '${runId}' could not be continued here`));
  expect(l.length, `exactly one operator line for ${runId}`).toBe(1);
  return l[0]!;
};
const model = () => createMockModel(async () => finalTextResult('done'));
const recOf = async (s: { runs: unknown }, id: string) => { const r = await execRowOf(toJournal(s.runs as never), id); return r === undefined ? undefined : { status: r.execStatus, owner: r.holderProcessId ?? undefined }; };
const executorOn = (s: { runs: unknown }, resume: (rec: any) => (signal: AbortSignal) => Promise<unknown>) =>
  new DetachedRuns({ journal: toJournal(s.runs as never), liveness: inMemoryLiveness(), resume: ((rec: any) => resume(rec)) as never, sweepMs: 0 });

describe.each(kindsAvailable())('S-2 P1-P4: the detached operator line and launch fate — %s', (kind: Kind) => {
  it('P1a: own store not upgraded: the record is released and the line says it waits for `gnl upgrade`', T, async () => {
    const own = await store(kind, { id: 'r1' }); const s = own.open();
    expect((await recOf(s, 'r1'))?.status, 'setup: the record is there, released').toBe('released');
    await notUpgraded(own);
    // the launch goes through a store object opened now: it refuses
    const runs = executorOn(s, (rec) => async (signal) => runDurable({ journal: toJournal(own.open().runs), runId: rec.runId, model: model(), prompt: 'go', caller: user('ayse'), abortSignal: signal } as never));
    await runs.sweep(); await runs.close();
    expect((await recOf(s, 'r1'))?.status).toBe('released');
    expect(lineOf('r1')).toMatch(/\(it waits for `gnl upgrade`\)$/);
  });

  it('P1b: a run with no past whose launch fails with an ordinary error: the record is gone and the line says removed', T, async () => {
    const own = await store(kind, { id: 'r1' }); const s = own.open();
    const runs = executorOn(s, () => async () => { throw new Error('boom'); });
    await runs.sweep(); await runs.close();
    expect(await recOf(s, 'r1')).toBeUndefined();
    expect(lineOf('r1')).toMatch(/removed/);
  });

  it('P1c: a run WITH a past whose launch fails with an ordinary error: the record is parked and the line says parked', T, async () => {
    const own = await store(kind, { id: 'r2', past: true }); const s = own.open();
    const runs = executorOn(s, () => async () => { throw new Error('boom'); });
    await runs.sweep(); await runs.close();
    expect((await recOf(s, 'r2'))?.status).toBe('parked');
    expect(lineOf('r2')).toMatch(/\(parked; see `gnl pending`\)$/);
  });

  it('P1d: the launch fails with code run_erased: the record is gone and the line says removed', T, async () => {
    const own = await store(kind, { id: 'r1' }); const s = own.open();
    const runs = executorOn(s, () => async () => { throw Object.assign(new Error('the run is over'), { code: 'run_erased' }); });
    await runs.sweep(); await runs.close();
    expect(await recOf(s, 'r1')).toBeUndefined();
    expect(lineOf('r1')).toMatch(/removed/);
  });

  it('P1e: the record is changed by someone else between the launch\'s failure and its write (the compare loses): the line does not claim a change this process did not make', T, async () => {
    const own = await store(kind, { id: 'r1' }); const s = own.open();
    const j = toJournal(s.runs);
    const runs = executorOn(s, (rec) => async () => {
      // another process takes the run over, by the store's own takeover
      const sc = await scopeOf(j, 'test');
      const row = (await sc.store.reads.readExecutions({ via: sc.at.via })).find((x) => x.runId === rec.runId)!;
      const t = await sc.store.steps.takeOver({ ...sc.at, runId: rec.runId, seenEpoch: row.attemptEpoch, from: { deadProcessId: row.holderProcessId! }, holder: { processId: 'another-process', holdId: 'another-hold' } });
      if (t.outcome !== 'taken') throw new Error('setup: the other process could not take the record');
      throw new Error('boom');
    });
    await runs.sweep(); await runs.close();
    const rec = await recOf(s, 'r1');
    expect(rec?.owner, 'setup: the other process\'s record stands').toBe('another-process');
    const line = lineOf('r1');
    expect(line, 'the line claims a change this process did not make').not.toMatch(/removed|parked|waits for/);
    expect(line).toMatch(/\(its record was not changed here\)$/);
  });

  it('P2: two runs whose launches reject with the SAME error object: the first (no past) says removed, the second (a past) says parked', T, async () => {
    const own = await store(kind, { id: 'r1' }, { id: 'r2', past: true }); const s = own.open();
    const shared = new Error('one shared rejection');
    const runs = executorOn(s, () => async () => { throw shared; });
    await runs.sweep(); await runs.close();
    expect(await recOf(s, 'r1'), 'r1 has no past: removed').toBeUndefined();
    expect((await recOf(s, 'r2'))?.status, 'r2 has a past: parked').toBe('parked');
    expect(lineOf('r1')).toMatch(/removed/);
    expect(lineOf('r2'), 'a stale decision was reported for the later run').toMatch(/\(parked; see `gnl pending`\)$/);
  });

  it('P4: the executor on instance b, the launch goes through instance a of the SAME un-upgraded database: the record is released', T, async () => {
    const own = await store(kind, { id: 'r1', exec: false });
    const b = own.open();
    expect((await recOf(b, 'r1')), 'setup: the run has no executor record yet').toBeUndefined();
    await notUpgraded(own);
    const a = own.open();
    const runs = new DetachedRuns({ journal: toJournal(b.runs), liveness: inMemoryLiveness(), resume: () => { throw new Error('no takeover here'); }, sweepMs: 0 });
    const launch = (signal: AbortSignal) => runDurable({ journal: toJournal(a.runs), runId: 'r1', model: model(), prompt: 'go', caller: user('ayse'), abortSignal: signal } as never);
    try { await runs.start({ runId: 'r1', launch: launch as never }); } catch { /* the refusal may leave start() */ }
    // The refusal is given back after start() has left: wait for the record to read released (the assertion below still judges it).
    for (let i = 0; i < 200 && (await recOf(b, 'r1'))?.status !== 'released'; i++) await new Promise((r) => setTimeout(r, 25));
    const rec = await recOf(b, 'r1');
    await runs.close();
    expect(rec?.status, 'a refusal on another instance of the own database did not release the record').toBe('released');
  });
});

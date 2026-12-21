// S-2: the detached operator line is true on EVERY exit of a failed launch. The fate is kept per record key and reports what
// became of the record through all of this process's writes, the `finally`'s give-back included; the line's <why> is always
// the first line of the LAUNCH's own error. Wordings: `it waits for \`gnl upgrade\``, `removed`, `parked; see \`gnl pending\``,
// `released; a later sweep continues it` (given back by the launch's cleanup without a decision), `its record was not changed here`.
//   W1: the failure path itself throws after the launch failed (the record read fails once): the record ends released by the
//       give-back, the line says `released; a later sweep continues it` and names the LAUNCH's error, not the store's.
//   W2: a launch that throws a string, no past: the record is removed and the line says `removed`.
//   W3: no stale fate across paths: a `start()` failure removes a record; a later sweep failure with the SAME shared error object,
//       whose write loses (the record is no longer this process's), says `its record was not changed here`, not `removed`.
// The executor's journal in W1 is the REAL store's journal behind a delegating wrapper whose `get` of the exec record fails once.
// Real stores (SQLite; Postgres when GNL_PG_URL is set, via the K-7a helper: every store is created by a birth before use).
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, afterEach, afterAll, beforeEach } from 'vitest';
import { claimRunOwner, toJournal, user, DetachedRuns, inMemoryLiveness, type Storage } from '../src/index.js';
import { seedExec, execRowOf } from './fixtures/exec-store.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { scopeOf } from '../src/store-scope.js';
import { newDueStore, removeMarker, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';

const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
const T = { timeout: 60_000 };

/** A store this version created (its mark written by one birth), released; `due` removes the mark (what 0.18 wrote and nobody upgraded). */
async function store(kind: Kind, due: boolean, ...runs: Array<{ id: string; exec?: boolean }>): Promise<DueStore> {
  const s = await newDueStore(kind); stores.push(s);
  const first = s.open();
  await claimRunOwner(toJournal(first.runs) as never, 'store-created', user('ayse'));
  // The runs are written while the store still serves; a `released` executor record is another process's leftover.
  for (const r of runs) if (r.exec === false) await claimRunOwner(toJournal(first.runs) as never, r.id, user('ayse')); else await seedExec(toJournal(first.runs), r.id, { owner: 'a-process-that-is-gone', status: 'released', agent: 'a' });
  await s.release();
  if (due) await removeMarker(s);
  return s;
}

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


const warned: unknown[][] = [];
const realWarn = console.warn;
beforeEach(() => { warned.length = 0; console.warn = ((...a: unknown[]) => { warned.push(a); }) as typeof console.warn; });
afterEach(() => { console.warn = realWarn; });
const lineOf = (runId: string): string => {
  const l = warned.map((c) => String(c[0])).filter((m) => m.includes(`run '${runId}' could not be continued here`));
  expect(l.length, `exactly one operator line for ${runId}`).toBe(1);
  return l[0]!;
};
const recOf = async (s: Storage, id: string) => { const r = await execRowOf(toJournal(s.runs), id); return r === undefined ? undefined : { status: r.execStatus, owner: r.holderProcessId ?? undefined }; };
/** Another process takes the run's record over from `deadProcessId`, by the store's own takeover. */
const stealRecord = async (j: object, runId: string): Promise<void> => {
  const sc = await scopeOf(j, 'test');
  const row = (await sc.store.reads.readExecutions({ via: sc.at.via })).find((x) => x.runId === runId)!;
  const t = await sc.store.steps.takeOver({ ...sc.at, runId, seenEpoch: row.attemptEpoch, from: { deadProcessId: row.holderProcessId! }, holder: { processId: 'another-process', holdId: 'another-hold' } });
  if (t.outcome !== 'taken') throw new Error('setup: the other process could not take the record');
};
const executorOver = (journal: any, resume: (rec: any) => (signal: AbortSignal) => Promise<unknown>) =>
  new DetachedRuns({ journal, liveness: inMemoryLiveness(), resume: ((rec: any) => resume(rec)) as never, sweepMs: 0 });

describe.each(kindsAvailable())('S-2 W1-W3: the operator line is true on every exit — %s', (kind: Kind) => {
  it('W1: the failure path itself throws after the launch failed: the record ends released by the give-back and the line says so, naming the LAUNCH\'s error', { timeout: 60_000 }, async () => {
    const own = await store(kind, false, { id: 'r1' }); const s = own.open();
    const real = toJournal(s.runs) as any;
    let failNext = false;
    // The failure path's own store write throws once (a hook in place: the journal keeps its store port).
    await hookCalls(real, async (call, next) => {
      if (failNext && call.name === 'steps.settleExecution') { failNext = false; throw new Error('store read failed'); }
      return next();
    }, { scopeOf: async (g, w) => scopeOf(g, w) });
    const wrapped = real;
    const runs = executorOver(wrapped, () => async () => { failNext = true; throw new Error('launch failed'); });
    await runs.sweep(); await runs.close();
    expect((await recOf(s, 'r1'))?.status, 'setup: the record was given back by the cleanup').toBe('released');
    const line = lineOf('r1');
    expect(line, 'the line names an error of the failure path, not the launch\'s').toContain('launch failed');
    expect(line).not.toContain('store read failed');
    expect(line).toMatch(/\(released; a later sweep continues it\)$/);
  });

  it('W2: a launch that throws a string, no past: the record is removed and the line says removed', { timeout: 60_000 }, async () => {
    const own = await store(kind, false, { id: 'r1' }); const s = own.open();
    const runs = executorOver(toJournal(s.runs), () => async () => { throw 'boom as a string'; });
    await runs.sweep(); await runs.close();
    expect(await recOf(s, 'r1'), 'setup: the record is removed').toBeUndefined();
    expect(lineOf('r1')).toMatch(/\(removed\)$/);
  });

  it('W3: a start() failure and a later sweep failure with the SAME shared error object, the sweep\'s write losing: the sweep says its record was not changed here, not the earlier removed', { timeout: 60_000 }, async () => {
    const own = await store(kind, false, { id: 'r0', exec: false }, { id: 'r2' }); const s = own.open();
    const j = toJournal(s.runs);
    const shared = new Error('one shared rejection');
    const runs = executorOver(j, (rec) => async () => {
      await stealRecord(j, rec.runId);
      throw shared;
    });
    try { await runs.start({ runId: 'r0', launch: (async () => { throw shared; }) as never }); } catch { /* the failure leaves start() */ }
    expect(await recOf(s, 'r0'), 'setup: the start() failure removed its record').toBeUndefined();
    await runs.sweep(); await runs.close();
    expect((await recOf(s, 'r2'))?.owner, 'setup: the other process\'s record stands').toBe('another-process');
    expect(lineOf('r2'), 'a stale decision from the earlier path was reported').toMatch(/\(its record was not changed here\)$/);
  });
});

// K-7a, the architect's answers to the open questions (k7a-kararlar.md), as tests:
//   (3) a tombstone is found by a DIGEST of the id; after a sweep nothing stored contains the run id, the work key
//       or any input text;
//   (1,2) an erased run whose erasure fence the sweep later removes stays refused (RunSweptError); while the fence
//       exists the answer is RunErasedError;
//   (4) a derived id that meets a tombstone is refused with RunSweptError and told to use a new work key;
//       `tombstonePolicy: 'ignore'` does not apply to derived ids;
//   (5) an explicit "run again" on a raw id: one new execution, a normal record, the tombstone gone, a third call
//       replays, and a later sweep leaves a fresh tombstone;
//   (6) tombstones survive any number of ordinary sweeps; only an explicit tombstone horizon removes them.
//
// PROPOSED SURFACE: the sweep option `tombstoneTtlMs` (ms; tombstones older than it are removed). Named after the
// existing `suspendedTtlMs` of the same call, which is the repo's vocabulary for "a second, separate horizon".
// Everything else is the surface of k7a-a-swept-run-is-not-run-again.test.ts (RunSweptError, tombstonePolicy 'ignore').
//
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryStorage, sweepRuns, purgeRun, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { createRequire } from 'node:module';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { readTombstoneOnStore } from './store-seed.js';
import { everyRowAsText } from './every-row.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { tablesOf } from '../src/store/scheduler/installed.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7a_d_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}

const HOUR = 3_600_000;
const YEAR = 365 * 24 * HOUR;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');
const sweep = (journal: unknown, at: number, extra: Record<string, unknown> = {}) =>
  sweepRuns(journal as never, { olderThanMs: HOUR, now: at, ...extra } as never);

function rig(prompt = 'pay once') {
  const state = { effects: 0 };
  const tools = {
    charge: {
      description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }),
      execute: async () => { state.effects++; return { ok: 1 }; },
    },
  };
  const model = () => createMockModel(async ({ prompt: p }: any) =>
    countToolResults(p) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult('done'));
  const call = (journal: unknown, extra: Record<string, unknown>) =>
    runDurable({ journal, model: model(), tools, prompt, stopWhen: stepCountIs(4), ...extra } as never);
  return { state, tools, model, call };
}

describe.each(STORES)('tombstone decisions — %s', (_name, make) => {
  it('after a sweep NO stored key and NO stored value contains the run id, the work key or any input text; the id is still refused', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const id = `LEAKID-${unique()}`; const key = `LEAKWORKKEY-${unique()}`; const text = `LEAKPROMPT-${unique()}`;
    const { state, tools, model, call } = rig(text);
    await call(j, { runId: id });
    const gnl = createGnl({ journal: j, agents: { pay: { model: model(), tools: tools as never, maxSteps: 4 } } });
    const derived = () => gnl.run('pay', { prompt: text, workKey: key, resourceId: 'u-leak' });
    await derived();
    const banned = [id, key, text, 'u-leak'];
    const before = (await everyRowAsText(j)).join('\n');
    for (const b of [id, text]) expect(before, `precondition: the stored rows carry '${b}' before the sweep`).toContain(b);
    expect((await sweep(j, Date.now() + 24 * HOUR)).purged.length).toBeGreaterThanOrEqual(2);
    expect(await outcomeOf(call(j, { runId: id })), 'the swept raw id must still be refused').toBe('RunSweptError');
    expect(await outcomeOf(derived()), 'the swept derived id must still be refused').toBe('RunSweptError');
    expect(state.effects).toBe(2);
    const leaks: string[] = [];
    for (const row of await everyRowAsText(j)) {
      // `subjects` is the registry a subject's erasure starts from (written on first use, removed only by eraseSubject): the
      // subject id is its key by design. The run id, the work key and the input text are banned in every table, it included.
      for (const b of banned) if (row.includes(b) && !(b === 'u-leak' && row.startsWith('subjects|'))) leaks.push(`${row.split('|')[0]} holds '${b}'`);
    }
    expect(leaks, 'a tombstone is found by a digest of the id, never by the id').toEqual([]);
  });

  it('an erased run: refused as erased while its fence exists; after the sweep removes the fence it stays refused (RunSweptError)', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `erased-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    await purgeRun(j as never, id);
    expect(await outcomeOf(call(j, { runId: id })), 'while the erasure fence exists').toBe('RunErasedError');
    const swept = await sweep(j, Date.now() + 120_000, { olderThanMs: 60_000 });
    expect(swept.fencesSwept, 'the sweep removed the fence at its horizon').toBeGreaterThan(0);
    expect(await outcomeOf(call(j, { runId: id })), 'after the fence is gone the id must not become free').toBe('RunSweptError');
    expect(state.effects, 'the erased work never ran again').toBe(1);
  });

  it('a derived id that meets a tombstone is refused with RunSweptError telling the caller to use a new work key; tombstonePolicy ignore does not apply', async () => {
    const s = await make(); const j = toJournal(s.runs); const key = `inv-${unique()}`;
    const { state, tools, model } = rig();
    const gnl = createGnl({ journal: j, agents: { pay: { model: model(), tools: tools as never, maxSteps: 4 } } });
    const call = (extra: Record<string, unknown> = {}) => gnl.run('pay', { prompt: 'pay once', workKey: key, resourceId: 'u-ayse', ...extra } as never);
    await call();
    await sweep(j, Date.now() + 24 * HOUR);
    const err = await call().then(() => ({ name: 'ran', message: '' }), (e: Error) => e);
    expect(err.name, 'default call on a swept derived id').toBe('RunSweptError');
    expect(err.message).toMatch(/new work ?key/i);
    expect(await outcomeOf(call({ tombstonePolicy: 'ignore' })), "'ignore' is for raw ids; a derived id has no 'run again' choice").toBe('RunSweptError');
    expect(state.effects).toBe(1);
  });

  it('explicit run again on a raw id: one new execution, a normal record, the tombstone gone; a third call replays; a later sweep leaves a fresh tombstone', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `again-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    await sweep(j, Date.now() + 24 * HOUR);
    expect(await outcomeOf(call(j, { runId: id })), 'precondition: the swept id is refused').toBe('RunSweptError');
    await call(j, { runId: id, tombstonePolicy: 'ignore' });
    expect(state.effects, 'exactly one new execution').toBe(2);
    // The tombstone is gone: nothing outside the run's own records (and counters) is left under the store.
    expect(await readTombstoneOnStore(j, id), 'the tombstone was removed when the run was born again').toBeUndefined();
    expect(await j.readRun!(id), 'and the run has a normal record on the store').not.toEqual([]);
    // Third call, default policy, within retention: the live record answers.
    expect(await outcomeOf(call(j, { runId: id })), 'third call replays the recorded answer').toBe('ran');
    expect(state.effects).toBe(2);
    // The record is swept again: a fresh tombstone refuses the fourth.
    await sweep(j, Date.now() + 48 * HOUR);
    expect(await outcomeOf(call(j, { runId: id })), 'fourth call after the second sweep').toBe('RunSweptError');
    expect(state.effects).toBe(2);
  });

  it('tombstones survive ordinary sweeps however far the run-retention horizon is in the past', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `keep-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: id });
    await sweep(j, Date.now() + 24 * HOUR);
    for (const years of [1, 5, 50]) await sweep(j, Date.now() + years * YEAR, { olderThanMs: 1 });
    expect(await outcomeOf(call(j, { runId: id })), 'after many ordinary sweeps, decades later').toBe('RunSweptError');
    expect(state.effects).toBe(1);
  });

  it('an explicit tombstone horizon (tombstoneTtlMs) removes older tombstones and the id can run again; younger ones stay', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const oldId = `old-${unique()}`; const youngId = `young-${unique()}`;
    const { state, call } = rig();
    await call(j, { runId: oldId });
    await sweep(j, Date.now() + 24 * HOUR);              // oldId's tombstone is born at +1 day
    await call(j, { runId: youngId });
    await sweep(j, Date.now() + 10 * YEAR);               // youngId's tombstone is born at +10 years
    // Tombstones older than 5 years at +10 years: oldId's goes, youngId's stays.
    await sweep(j, Date.now() + 10 * YEAR, { tombstoneTtlMs: 5 * YEAR });
    expect(await outcomeOf(call(j, { runId: oldId })), 'beyond the explicit horizon the id can run again').toBe('ran');
    expect(state.effects).toBe(3);
    expect(await outcomeOf(call(j, { runId: youngId })), 'within the explicit horizon it stays refused').toBe('RunSweptError');
    expect(state.effects).toBe(3);
  });
});

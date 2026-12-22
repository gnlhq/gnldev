// K-7a, ruling T5: `tombstoneTtlMs` must be a finite number greater than zero. Anything else — `0`, `-1`, `null`,
// `true`, `[]`, `'1000'`, `NaN`, `Infinity`, `{}` — is refused BY NAME (the error names `tombstoneTtlMs`) and the
// sweep removes nothing: no tombstone and no run (the refusal comes before any work). A valid value removes
// exactly the tombstones at least as old as it (owner's ruling, 21 Dec 2026: one exactly as old as the horizon goes,
// as every other horizon of the store reads age >= horizon); a younger one stays.
//
// PROPOSED SURFACE: the option `tombstoneTtlMs` (ms) of `sweepRuns`, as named in the round-1 decision tests.
// The tombstone is the store's row (the journal holds none), counted on the store.
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { createRequire } from 'node:module';
import { InMemoryStorage, sweepRuns, toJournal, runDurable, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { countRows } from './store/owners/fixture.js';
import { engineOf } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { tablesOf } from '../src/store/scheduler/installed.js';
import { createMockModel, finalTextResult } from './mock.js';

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
    const name = `k7a_ttl_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
const DAY = 24 * HOUR;
const run = (j: unknown, id: string) => runDurable({ journal: j, runId: id, model: createMockModel(async () => finalTextResult('x')), prompt: 'x', stopWhen: stepCountIs(2) } as never);
// The tombstones are the store's `run_tombstones` rows of the journal's scope (the journal holds none).
const tombstones = async (j: any) => { const s = await scopeOf(j, 'tombstones'); return countRows(s.store, 'run_tombstones', { org_id: s.at.orgId }); };
/** Every row of every table the store holds, as text (Buffers decoded), on whichever engine it is. */
const everyRow = async (j: any): Promise<string[]> => {
  const e = engineOf((await scopeOf(j, 'everyRow')).store);
  const show = (v: unknown): string => JSON.stringify(v, (_k, x) => {
    if (typeof x === 'bigint') return String(x);
    if (x && typeof x === 'object' && (x.type === 'Buffer' || x._bsontype === 'Binary' || x instanceof Uint8Array)) return Buffer.from(x.buffer ?? x.data ?? x).toString('latin1');
    return x;
  });
  const out: string[] = [];
  for (const table of [...(await tablesOf(e as never))].sort()) {
    const rows = e.family !== 'sql'
      ? (await (e as MongoEngine).coll(table).find({}).toArray()).map(({ _id, ...r }: any) => r)
      : (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows;
    for (const r of rows as Array<Record<string, unknown>>) out.push(`${table}|${show(r)}`);
  }
  return out.sort();
};
const runCount = async (j: any) => (await j.listRuns()).length as number;
const BAD: Array<[string, unknown]> = [
  ['0', 0], ['-1', -1], ['null', null], ['true', true], ['[]', []], ["'1000'", '1000'], ['NaN', NaN], ['Infinity', Infinity], ['{}', {}],
];

describe.each(STORES)('tombstoneTtlMs — %s', (_name, make) => {
  for (const [label, bad] of BAD) {
    it(`${label} is refused by name and removes nothing (no tombstone, no run)`, async () => {
      const s = await make(); const j = toJournal(s.runs);
      await run(j, 'old-1'); await run(j, 'old-2');
      const t0 = Date.now();
      await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + DAY } as never);
      expect(await tombstones(j)).toBe(2);
      await run(j, 'young-run'); // a third run, due for the next sweep
      const keysBefore = await everyRow(j);
      expect(keysBefore.length, 'precondition: the store holds rows').toBeGreaterThan(0);
      const runsBefore = await runCount(j);
      const err = await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + 5 * DAY, tombstoneTtlMs: bad } as never).then(() => undefined, (e: Error) => e);
      expect(err, `a sweep given tombstoneTtlMs ${label} must be refused`).toBeDefined();
      expect(err!.message, 'the refusal names the option').toContain('tombstoneTtlMs');
      expect(await tombstones(j), 'tombstones after the refused sweep').toBe(2);
      expect(await everyRow(j), 'the refused sweep changed nothing at all').toEqual(keysBefore);
      expect(await runCount(j), 'the refused sweep removed no run').toBe(runsBefore);
    });
  }

  it('a valid value removes exactly the tombstones at least as old as it; one exactly as old as the horizon goes', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const t0 = Date.now();
    await run(j, 'a-oldest'); await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + DAY } as never);            // tombstone born at t0 + 1 day
    await run(j, 'b-equal'); await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + 2 * DAY } as never);         // born at t0 + 2 days
    await run(j, 'c-young'); await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + 3 * DAY } as never);         // born at t0 + 3 days
    expect(await tombstones(j)).toBe(3);
    // At t0 + 4 days with a horizon of 2 days: a is 3 days old (goes), b is exactly 2 days old (goes), c is 1 day old (stays).
    await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + 4 * DAY, tombstoneTtlMs: 2 * DAY } as never);
    expect(await tombstones(j), 'the tombstones at least as old as the horizon went').toBe(1);
    const ran = async (id: string) => run(j, id).then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');
    expect(await ran('a-oldest'), 'older than the horizon: the id can run again').toBe('ran');
    expect(await ran('b-equal'), 'exactly as old as the horizon: gone, the id can run again').toBe('ran');
    expect(await ran('c-young'), 'younger stays').toBe('RunSweptError');
  });

  it('SIBLING: without the option no tombstone is ever removed, however old', async () => {
    const s = await make(); const j = toJournal(s.runs);
    const t0 = Date.now();
    await run(j, 'keep-1');
    await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + DAY } as never);
    await sweepRuns(j as never, { olderThanMs: HOUR, now: t0 + 100 * 365 * DAY } as never);
    expect(await tombstones(j)).toBe(1);
  });
});

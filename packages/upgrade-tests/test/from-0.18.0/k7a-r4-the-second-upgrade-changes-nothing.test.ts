// K-7a round R4, R-D2 (k7a-kararlar.md "Round R4"; finding 4 of k7a-dogrulama-4.md, mutation M3): the `run-tombstones` step writes a
// current tombstone only for an id that has none (`putIfAbsent`), so a second run reports `converted: 0` and the store is byte for
// byte what the first run left. Written with `put`, a second run rewrites every tombstone, counts it, and moves the `at` of every
// value 0.18 wrote without one (the converted tombstone takes the store's clock) — the R3 cell did not see it because every
// value of `r3-world` carries an `at`, so the rewrite was a no-op.
//
// The store is the committed `r4-shapes` (generate/0.18.0-r4.mjs, written by the published 0.18.0): keys ending in `:swept` of every
// shape 0.18 writes — `{ at }`, `{ at, workKeyHash, workScope }`, and the per-run metrics row of a run whose id ends in `:swept`
// (`__metrics__run:<id>:swept`, NO `at`) with its `{ at }` marker. 0.18's gate reads each of them as a tombstone; so does the step.
// MySQL and MongoDB do not hold this fixture (SQLite and Postgres, as `r3-half`).
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { kinds, restore, open, dump, upgrade, closeAll, FIXTURES_018, BACKEND, tombstoneMismatches, storeRows, type Kind } from './support-r3.js';

const req = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
const valuesOf = (kind: Kind): Record<string, any> => JSON.parse(readFileSync(join(FIXTURES_018, `notes-r4-${BACKEND[kind]}.json`), 'utf8')).values;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stepOf = (report: any) => report.steps.find((x: any) => x.name === 'legacy-tombstones');

/** Every row of the run journal table as the store holds it (all columns), in key order: byte for byte. */
async function rawRows(s: { kind: Kind; env: { URL: string } }): Promise<string> {
  if (s.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(s.env.URL);
    try { return JSON.stringify(db.prepare('SELECT * FROM gnl_run_journal ORDER BY key').all()); } finally { db.close(); }
  }
  const c = new (req('pg').Client)({ connectionString: s.env.URL }); await c.connect();
  try { return JSON.stringify((await c.query('SELECT * FROM gnl_run_journal ORDER BY key')).rows); } finally { await c.end(); }
}

/** Every row of the store's `run_tombstones` table (all columns), in key order: the tombstones are the store's rows, not journal keys. */
async function rawTombstones(s: { kind: Kind; env: { URL: string } }): Promise<string> {
  const text = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x));
  if (s.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(s.env.URL);
    try { return text(db.prepare('SELECT * FROM gnl_run_tombstones ORDER BY org_id, run_digest').all()); } finally { db.close(); }
  }
  const c = new (req('pg').Client)({ connectionString: s.env.URL }); await c.connect();
  try { return text((await c.query('SELECT * FROM gnl_run_tombstones ORDER BY org_id, run_digest')).rows); } finally { await c.end(); }
}

describe.each(kinds())('K-7a R-D2: the second upgrade of a store with every 0.18 tombstone shape converts nothing and changes nothing — %s', (kind: Kind) => {
  const values = valuesOf(kind);
  const keys = Object.keys(values);
  let first: any; let second: any; let afterFirst: Awaited<ReturnType<typeof dump>>; let afterSecond: Awaited<ReturnType<typeof dump>>; let rawFirst: string; let rawSecond: string; let tombsFirst: string; let tombsSecond: string;
  let before: Awaited<ReturnType<typeof dump>>; let tombRows: Array<Record<string, unknown>>;

  beforeAll(async () => {
    const store = await restore(kind, 'r4-shapes');
    const s = await open(store);
    before = await dump(s);
    first = stepOf(await upgrade(s));
    afterFirst = await dump(s);
    rawFirst = await rawRows(store);
    tombsFirst = await rawTombstones(store);
    await wait(30); // the store's clock moves on: a rewrite would carry another `at`
    second = stepOf(await upgrade(s, true));
    afterSecond = await dump(s);
    rawSecond = await rawRows(store);
    tombsSecond = await rawTombstones(store);
    tombRows = await storeRows(store, 'run_tombstones');
    await closeAll();
  }, 300_000);

  it('precondition: the fixture holds the shapes (written by 0.18): `{ at }`, `{ at, workKeyHash, workScope }`, and values with NO `at`', () => {
    expect(keys.length, 'keys ending in :swept').toBeGreaterThanOrEqual(10);
    expect(keys.filter((k) => typeof values[k].at !== 'number'), 'values without an `at` (0.18 per-run metrics rows)').not.toEqual([]);
    expect(keys.filter((k) => values[k].workKeyHash && values[k].workScope), 'values with a work key hash').not.toEqual([]);
    expect(keys.filter((k) => Object.keys(values[k]).join() === 'at'), 'plain `{ at }` tombstones').not.toEqual([]);
    for (const k of keys) expect(before.rows[k], `${k} as 0.18 left it`).toBe(JSON.stringify(values[k]));
  });

  it('the first upgrade converts every one of them (it mirrors 0.18\'s gate: every key ending in :swept is a tombstone)', () => {
    expect(first.ran).toBe(true);
    const tombstones = JSON.parse(tombsFirst) as Array<Record<string, unknown>>;
    // The step's report counts 0.18's `<id>:swept` keys it carried (`legacySwept`; 0.18's `converted` named the same count).
    expect(tombstones.length, 'current tombstones written to the store').toBe(first.detail.legacySwept);
    expect(first.detail.legacySwept, 'one per distinct id').toBeGreaterThanOrEqual(keys.length - 3);
    for (const row of tombstones) expect(row.at, 'every tombstone row has its instant').not.toBeNull();
  });

  // CHANGELOG (the tombstone paragraph, "A swept run's tombstone is a row of the store"): "each step resumes, first wins, and a
  // step already done is not run again (a second complete upgrade runs no step)". Asked by its name (`legacy-tombstones`) on a
  // store whose upgrade finished, the step is not run again; the cells below hold that it carries nothing and changes no byte.
  it('R-D2: the second upgrade (the step by name) does not run a step already done', () => {
    expect(second.ran, 'a step already done is not run again').toBe(false);
  });

  it('R-D2: the second upgrade (the step by name) carries nothing', () => {
    const d = second.detail ?? { legacySwept: 0, swept: 0, erased: 0 };
    expect(second.ran ? d.legacySwept + d.swept + d.erased : 0).toBe(0);
  });

  it('R-D2: the store is byte for byte what the first upgrade left (every column of every row, and the mark)', () => {
    expect(afterSecond.rows).toEqual(afterFirst.rows);
    expect(afterSecond.marker).toBe(afterFirst.marker);
    expect(tombsSecond, "the store's tombstone rows are byte for byte what the first upgrade left").toBe(tombsFirst);
    expect(rawSecond).toBe(rawFirst);
  });

  // CHANGELOG: "`gnl upgrade` is one-way: it removes the 0.18 journal rows it moved". Every 0.18 tombstone key is held by its
  // store row (the plain sha256 of the id, its `at` as 0.18 wrote it); nothing else 0.18 left is changed.
  it('the upgrade loses nothing: every 0.18 tombstone key is held by its store row, and no 0.18 value is changed', () => {
    expect(Object.keys(before.rows).filter((k) => k in afterSecond.rows && afterSecond.rows[k] !== before.rows[k])).toEqual([]);
    const gone = Object.keys(before.rows).filter((k) => !(k in afterSecond.rows));
    expect(gone.filter((k) => !keys.includes(k)), 'a deleted key that is not a 0.18 tombstone').toEqual([]);
    expect(gone.sort(), 'every 0.18 tombstone key was moved').toEqual([...keys].sort());
    expect(tombstoneMismatches(Object.fromEntries(keys.map((k) => [k, before.rows[k]!])), tombRows)).toEqual([]);
  });
});

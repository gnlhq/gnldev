// K-7b ruling B28 — the work store's create says whether the id was already there, so the queue reads the old
// job (to compare content) ONLY on a repeat. A conformance scenario over every store in this repository, written
// as a test because the conformance kit (`src/testing.ts`) is product code; the kit's own scenario is described
// as a patch in k7b-testler.md ("4. tur").
//
// Asserted per store, for `appendReady` (what `enqueue` writes) and `appendMany` (what `enqueueMany` writes):
//   - a fresh id → "did not exist";
//   - the same id again (other payload) → "existed", and the record keeps the FIRST payload;
//   - concurrent creates of one new id (two store instances on one database where the store has a database;
//     several in-flight calls on one instance otherwise) → exactly ONE "did not exist";
//   - appendMany: each record reported on its own (fresh / existing / repeated inside the call).
//
// THE RETURN SHAPE IS THE IMPLEMENTER'S (B28: "a backward-tolerant shape"). The test reads it through ONE place:
// `REPORT` below. The implementer fills in its two functions; nothing else in this file names the shape. Until
// then every cell is red with "the store did not report whether the id existed".
//
// Stores: in-memory, SQLite (file), Postgres (GNL_PG_URL), MySQL / MariaDB (GNL_MYSQL_URL / GNL_MARIADB_URL),
// MongoDB (GNL_MONGO_URL) — real-backends.ts, each a database of its own, dropped when the file ends.
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, oneExisted, manyExisted, type Storage } from '../src/index.js';
import type { WorkRecord } from '../src/storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshMongoDatabase } from './real-backends.js';

// ── THE ONE PLACE THE IMPLEMENTER FILLS IN ─────────────────────────────────────────────────────────────────────
// `one(result)`: what `work.appendReady(...)` resolved to → true (the id existed), false (it did not), or
// undefined (the store does not say). `many(result, records)`: what `work.appendMany(records)` resolved to → one
// such answer per record, in the records' order. Today both return undefined: no store reports it.
const REPORT = {
  one: (result: unknown): boolean | undefined => oneExisted(result as Awaited<ReturnType<NonNullable<Storage['work']>['appendReady']>>),
  many: (result: unknown, records: readonly WorkRecord[]): Array<boolean | undefined> => manyExisted(result as readonly boolean[] | undefined, records),
};
// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const ends: Array<() => unknown> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });
const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Pair = { a: Storage; b?: Storage };
const close = (s: Storage) => ends.push(async () => { await (s as { close?: () => Promise<void> }).close?.(); });
const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Pair>]> = [
  ['in-memory', async () => ({ a: new InMemoryStorage() })],
  ['sqlite (file, two instances)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k7b-work-')); dirs.push(dir);
    const file = join(dir, 'w.db');
    const a = new SqliteStorage(file); close(a);
    const b = new SqliteStorage(file); close(b);
    return { a, b };
  }],
];
if (PG_URL) {
  STORES.push(['postgres (real, two instances)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7b_w4_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    ends.push(async () => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    const a = new PostgresStorage({ connectionString: u.toString() }); close(a);
    const b = new PostgresStorage({ connectionString: u.toString() }); close(b);
    return { a, b };
  }]);
}
for (const { name, url } of MYSQL_SERVERS) {
  STORES.push([`${name} (real, two instances)`, async () => {
    const db = await freshDatabase(url);
    const a = new MysqlStorage({ connectionString: db }); close(a as unknown as Storage);
    const b = new MysqlStorage({ connectionString: db }); close(b as unknown as Storage);
    return { a: a as unknown as Storage, b: b as unknown as Storage };
  }]);
}
if (MONGO_URL) {
  STORES.push(['MongoDB (real, two instances)', async () => {
    const db = freshMongoDatabase();
    const a = new MongoStorage({ connectionString: db }); close(a as unknown as Storage);
    const b = new MongoStorage({ connectionString: db }); close(b as unknown as Storage);
    return { a: a as unknown as Storage, b: b as unknown as Storage };
  }]);
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const entry = (set: string) => ({ set, kind: 'pay', notBefore: 0, now: Date.now() });
const said = (v: boolean | undefined, what: string): boolean => {
  expect(v, `the store did not report whether the id existed (${what}) — B28; or REPORT is not filled in yet`).not.toBeUndefined();
  return v!;
};

describe.each(STORES)('K-7b B28: the work store reports whether a created id existed — %s', (_name, make) => {
  it('appendReady: a fresh id → did not exist; the same id again → existed, and the first payload stays', async () => {
    const { a } = await make(); const t = tag(); const set = `k7bset-${t}`; const ns = `k7bns-${t}`;
    expect(said(REPORT.one(await a.work!.appendReady(ns, { v: 1 }, 'job-1', entry(set))), 'fresh'), 'a fresh id did not exist').toBe(false);
    expect(said(REPORT.one(await a.work!.appendReady(ns, { v: 2 }, 'job-1', entry(set))), 'repeat'), 'a repeated id existed').toBe(true);
    expect((await a.work!.read(ns, 'job-1'))?.payload, 'UNCHANGED: the first payload stays').toEqual({ v: 1 });
  });

  it('appendReady: concurrent creates of one new id → exactly one "did not exist"', async () => {
    const { a, b } = await make(); const t = tag(); const set = `k7bset-${t}`; const ns = `k7bns-${t}`;
    const stores = b ? [a, b, a, b, a, b] : [a, a, a, a, a, a];
    const results = await Promise.all(stores.map((s, i) => s.work!.appendReady(ns, { i }, 'job-race', entry(set))));
    const answers = results.map((r, i) => said(REPORT.one(r), `concurrent create #${i}`));
    expect(answers.filter((x) => x === false).length, `exactly one create made the id (answers: ${JSON.stringify(answers)})`).toBe(1);
  });

  it('appendMany: each record is reported on its own — fresh, existing, repeated inside the call', async () => {
    const { a } = await make(); const t = tag(); const set = `k7bset-${t}`; const ns = `k7bns-${t}`;
    await a.work!.appendReady(ns, { v: 1 }, 'old', entry(set));
    const now = Date.now();
    const records: WorkRecord[] = [
      { ns, payload: { v: 'n1' }, id: 'new-1', entry: { set, kind: 'pay', notBefore: 0, now } },
      { ns, payload: { v: 'o2' }, id: 'old', entry: { set, kind: 'pay', notBefore: 0, now } },
      { ns, payload: { v: 'n1-again' }, id: 'new-1', entry: { set, kind: 'pay', notBefore: 0, now } },
    ];
    const answers = REPORT.many(await a.work!.appendMany(records), records).map((v, i) => said(v, `appendMany record #${i}`));
    expect(answers, 'fresh → false; already stored → true; the call\'s own repeat of a fresh id → true').toEqual([false, true, true]);
    expect((await a.work!.read(ns, 'old'))?.payload).toEqual({ v: 1 });
    expect((await a.work!.read(ns, 'new-1'))?.payload).toEqual({ v: 'n1' });
  });
});

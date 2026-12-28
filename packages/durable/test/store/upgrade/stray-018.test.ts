// TABLES A 0.18 PROCESS LEAVES IN A STORE OF THIS VERSION (store/upgrade/stray.ts), ON EVERY STORE. Each leg is one engine
// (harness.ts LEGS): SQLite on a file always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL,
// GNL_MARIADB_URL, GNL_MONGO_URL name a server (each cell a fresh database, dropped when the cell is done: this file makes
// about 400, and together they filled a 3 GB MongoDB). The tables are made here with 0.18.0's own
// statements (stray-018.ts); upgrade-tests/test/mixed-0.18.0/stray-018.test.ts does it with a real 0.18.0 process.
//   S1 EMPTY ones: the open, the dry run and the upgrade pass over them; the package that owns a name takes it on first
//      use, and the schema is then a fresh store's, as the engine reports it; also with only one of them there;
//   S2 WITH ROWS: the open refuses, the dry run lists them, the upgrade keeps every row under gnl_kept018_ (then _2), each
//      constraint and index of a kept table under a name of its own;
//   S3 A ROW WRITTEN WHILE this version takes the name, before every statement of it: never lost, one table of ours;
//   S4 a store in format 1 beside an empty 0.18 gnl_message_batches: format-2 finishes;
//   S5 a normal open asks nothing of this; S6 a core table of 0.18's shape is refused with its own message;
//   S7 the indexes 0.18 leaves on our core collections (MongoDB alone): `gnl upgrade` drops those, and no index of an operator.
// A failing schema comparison prints each differing object: its table, its name, then what each side holds.
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { StoreUpgradeRequiredError } from '../../../src/store/errors.js';
import { dropLeftIndexes, leftIndexes } from '../../../src/store/upgrade/stray.js';
import type { StorePackage } from '../../../src/store/schema/ddl.js';
import { FORMAT_2_TABLES } from '../../../src/store/upgrade/format-2.js';
import { openEngine, upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { dropDatabaseNow } from '../../real-backends.js';
import { faultSeams } from '../faults.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';
import { buildFormat1, only, readFormat, readSchema, rowHashes, schemaDiff, seedFormat1, stepState, tablesOf, withoutStatusPosition, type SchemaReading } from './format-1.js';
import { CORE, ddl018, holds018, indexes018, insert018, make018, openBundled, rowTexts, STRAYS, write018Row } from './stray-018.js';

const IN_MEMORY = 'the upgrade opens its own connection: an in-memory database cannot be handed to it';
const isServer = (leg: Leg) => !leg.name.startsWith('sqlite');
const T = (leg: Leg, sqlite: number, server: number) => (isServer(leg) ? server : sqlite);
const KEPT = /^gnl_kept018_/;
const ours = (r: SchemaReading): SchemaReading => only(r, (t) => !KEPT.test(t));

/** The databases of the test that runs, not dropped yet. */
const live = new Set<OpenStoreOptions>();
async function optionsOf(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  live.add(o);
  return o;
}
/** A cell is done with its database. One that will not go (a connection a failed cell left open) is the file's end's to drop, and to name. */
async function drop(o: OpenStoreOptions): Promise<void> {
  live.delete(o);
  if (o.kind !== 'sqlite') await dropDatabaseNow(o.connectionString ?? '').catch(() => undefined);
}
afterEach(async () => { for (const o of [...live]) await drop(o); }, 120_000);
const withFaults = (o: OpenStoreOptions, f: ReturnType<typeof faultSeams>): OpenStoreOptions => ({ ...o, seams: { ...(o.seams ?? {}), faults: f.seams } });
async function onRaw<T>(o: OpenStoreOptions, fn: (raw: Awaited<ReturnType<typeof openEngine>>) => Promise<T>): Promise<T> {
  const raw = await openEngine(o);
  try { return await fn(raw); } finally { await raw.close(); }
}
/** A store born in this version (core alone), closed. */
async function born(leg: Leg): Promise<OpenStoreOptions> {
  const o = await optionsOf(leg);
  await (await openBundled(o)).close();
  return o;
}
/** A process's first use of a package: the bundled open, then the package's tables. */
async function firstUse(o: OpenStoreOptions, ...packages: StorePackage[]): Promise<void> {
  const s = await openBundled(o);
  try { for (const p of packages) await s.schema.ensurePackages([p]); } finally { await s.close(); }
}
const freshOf = new Map<string, Promise<SchemaReading>>();
/** A fresh store's schema with these packages (once per leg). */
function fresh(leg: Leg, ...packages: StorePackage[]): Promise<SchemaReading> {
  const k = `${leg.name}:${packages.join()}`;
  if (!freshOf.has(k)) freshOf.set(k, (async () => { const o = await born(leg); await firstUse(o, ...packages); return readSchema(o); })());
  return freshOf.get(k)!;
}
function expectSame(label: string, got: SchemaReading, want: SchemaReading): void {
  const d = schemaDiff(got, want, 'this', 'expected');
  expect(d, `${label}: ${d.length} difference(s)\n${d.join('\n')}`).toEqual([]);
}
/** The store as it is: its whole schema and every row (the fact and step records are read apart). */
const state = async (o: OpenStoreOptions) => ({ schema: await readSchema(o), rows: await rowHashes(o), format: (await readFormat(o)).value, rename: await stepState(o, 'legacy-rename') });
async function expectUnchanged(label: string, o: OpenStoreOptions, was: Awaited<ReturnType<typeof state>>): Promise<void> {
  const now = await state(o);
  expectSame(label, now.schema, was.schema);
  expect({ rows: now.rows, format: now.format, rename: now.rename }, label).toEqual({ rows: was.rows, format: was.format, rename: was.rename });
}
const refusalOf = async (fn: () => Promise<unknown>): Promise<StoreUpgradeRequiredError> => {
  const e = await fn().then(() => undefined, (x: unknown) => x);
  expect(e, 'it was not refused').toBeDefined();
  expect(e, `not the refusal of a 0.18 table: ${String((e as Error)?.stack ?? e)}`).toBeInstanceOf(StoreUpgradeRequiredError);
  return e as StoreUpgradeRequiredError;
};
const openAndClose = async (o: OpenStoreOptions) => { await (await openBundled(o)).close(); };

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterAll(() => { vi.restoreAllMocks(); });

describe('the 0.18 statements these tests use are whole (read from the published package)', () => {
  it('each of the nine tables on each SQL engine, and MongoDB\'s indexes', () => {
    for (const engine of ['sqlite', 'postgres', 'mysql', 'mariadb'] as const) {
      for (const t of [...STRAYS, ...CORE]) expect(ddl018(engine, [t])[0], `${engine} ${t}`).toMatch(new RegExp(`^CREATE TABLE IF NOT EXISTS ${t} \\(`));
      expect(ddl018(engine, ['gnl_vectors']).some((x) => /INDEX .*gnl_vectors_doc ON gnl_vectors/.test(x)), `${engine}: 0.18's gnl_vectors_doc, a name this version's vectors use too`).toBe(true);
    }
    expect(indexes018(STRAYS).map((x) => x.name).sort()).toEqual(['gnl_message_batches_key', 'gnl_messages_seq', 'gnl_vectors_doc', 'gnl_vectors_ns']);
  });
});

/** 0.18.0's indexes on the core collections whose names this version does not use: what its boot or its own upgrade leaves. */
const LEFT = [
  { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 } },
  { coll: 'gnl_runs', name: 'gnl_runs_status', key: { status: 1, created_at: 1, _id: 1 } },
  { coll: 'gnl_runs', name: 'gnl_runs_resource', key: { resource_id: 1, created_at: 1, _id: 1 } },
  { coll: 'gnl_threads', name: 'gnl_threads_res', key: { resource_id: 1, updated_at: -1 } },
  { coll: 'gnl_counters', name: 'gnl_counters_key', key: { k: 1 } },
] as const;
/** An operator's indexes, each one step from one of those: never 0.18's, so never dropped. */
const OPERATORS: Array<[string, { coll: string; name: string; key: Record<string, number>; options?: Record<string, unknown> }]> = [
  ['the same name, a field in the other direction', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: -1, _id: 1 } }],
  ['the same name, the fields in another order', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { _id: 1, updated_at: 1 } }],
  ['the same name, one field fewer', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1 } }],
  ['the same name, one field more', { coll: 'gnl_threads', name: 'gnl_threads_res', key: { resource_id: 1, updated_at: -1, title: 1 } }],
  ['the same name and keys, over a part of the rows', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 }, options: { partialFilterExpression: { status: 'running' } } }],
  ['the same name and keys, sparse', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 }, options: { sparse: true } }],
  ['the same name and keys, unique', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 }, options: { unique: true } }],
  ['the same name and keys, hidden', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 }, options: { hidden: true } }],
  ['the same name and keys, with a collation', { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 }, options: { collation: { locale: 'tr' } } }],
  ['the same name and key, with an expiry', { coll: 'gnl_counters', name: 'gnl_counters_key', key: { k: 1 }, options: { expireAfterSeconds: 60 } }],
  ['the same keys, a name of its own', { coll: 'gnl_runs', name: 'ops_updated', key: { updated_at: 1, _id: 1 } }],
  ['a similar name', { coll: 'gnl_runs', name: 'gnl_runs_updated_2', key: { updated_at: 1, _id: 1 } }],
  ['the same name and keys, on another collection', { coll: 'gnl_threads', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 } }],
];

describe('S7 which indexes of a store of this version are 0.18\'s (a stand-in for the MongoDB handle: no server)', () => {
  type Ix = { v: number; name: string; key: object };
  const standIn = (indexes: Record<string, Ix[]>, validator = true) => ({
    family: 'mongo',
    db: {
      listCollections: (f: { name: { $in: string[] } }) => ({ toArray: async () => Object.keys(indexes).filter((n) => f.name.$in.includes(n)).map((name) => ({ name, options: validator ? { validator: { $jsonSchema: {} } } : {} })) }),
      collection: (c: string) => ({ listIndexes: () => ({ toArray: async () => indexes[c]! }), dropIndex: async (n: string) => { indexes[c] = indexes[c]!.filter((i) => i.name !== n); } }),
    },
  }) as never;
  const ix = (x: { name: string; key: object; options?: object }): Ix => ({ v: 2, name: x.name, key: x.key, ...x.options });

  it('0.18.0 makes each of them, by its own list (read from the published package)', () => {
    const made = indexes018(CORE);
    for (const x of LEFT) expect(made).toContainEqual({ coll: x.coll, name: x.name, key: x.key });
  });
  it('0.18\'s own: each named, each dropped, and nothing else', async () => {
    const indexes: Record<string, Ix[]> = { gnl_runs: [], gnl_threads: [], gnl_counters: [] };
    for (const c of Object.keys(indexes)) indexes[c]!.push({ v: 2, name: '_id_', key: { _id: 1 } }, { v: 2, name: `${c}_ours`, key: { org_id: 1 } });
    for (const x of LEFT) indexes[x.coll]!.push(ix(x));
    const e = standIn(indexes);
    expect((await leftIndexes(e)).map((x) => x.name).sort()).toEqual(LEFT.map((x) => x.name).sort());
    expect((await dropLeftIndexes(e)).sort()).toEqual(LEFT.map((x) => x.name).sort());
    for (const c of Object.keys(indexes)) expect(indexes[c]!.map((i) => i.name)).toEqual(['_id_', `${c}_ours`]);
  });
  it.each(OPERATORS)('an operator\'s index is left alone: %s', async (_what, x) => {
    const indexes = { [x.coll]: [ix(x)] };
    expect(await leftIndexes(standIn(indexes))).toEqual([]);
    expect(await dropLeftIndexes(standIn(indexes))).toEqual([]);
    expect(indexes[x.coll]!.map((i) => i.name)).toEqual([x.name]);
  });
  it('a collection with no validator is not this version\'s: its indexes are not looked at', async () => {
    expect(await leftIndexes(standIn({ gnl_runs: [ix(LEFT[0])] }, false))).toEqual([]);
  });
});

for (const leg of LEGS) {
  const skip = leg.memory ? IN_MEMORY : false;

  describe(`tables of a 0.18 process in a store of this version — ${leg.name}`, () => {
    // ── S1
    legIt(leg, 'S1 all six empty: the open, the dry run and the upgrade change nothing; the first cache use and the first memory use end with a fresh store\'s schema', async () => {
      const o = await born(leg);
      await onRaw(o, (raw) => make018(raw, STRAYS));
      const was = await state(o);
      await openAndClose(o);
      expect(await upgradeFrom018({ store: o, dryRun: true })).toMatchObject({ from: 'none', steps: [] });
      expect(await upgradeFrom018({ store: o })).toEqual({ from: 'none', steps: [] });
      await expectUnchanged('after the open, the dry run and the upgrade', o, was);

      const s = await openBundled(o);
      try {
        expect((await s.schema.ensurePackages(['cache'])).created, 'the cache table was made').toContain('cache');
        const mid = await readSchema(o);
        expectSame('the cache package after its first use', only(mid, (t) => t === 'gnl_cache'), only(await fresh(leg, 'cache', 'memory'), (t) => t === 'gnl_cache'));
        expectSame('the memory package\'s names after the first cache use', only(mid, (t) => t !== 'gnl_cache'), only(was.schema, (t) => t !== 'gnl_cache'));
        await s.schema.ensurePackages(['memory']);
        expect((await s.schema.ensurePackages(['cache', 'memory'])).created, 'asked again').toEqual([]);
      } finally { await s.close(); }
      expectSame('after both', await readSchema(o), await fresh(leg, 'cache', 'memory'));
      await openAndClose(o);
    }, skip, T(leg, 60_000, 300_000));

    legIt(leg, 'S1 only one of them there, each in turn (an upsert of a running process makes one on MongoDB): the same end', async () => {
      const bad: string[] = [];
      for (const t of STRAYS) {
        const o = await born(leg);
        await onRaw(o, (raw) => make018(raw, [t]));
        const pkg: StorePackage = t === 'gnl_cache' ? 'cache' : 'memory';
        try {
          await firstUse(o, pkg);
          const d = schemaDiff(await readSchema(o), await fresh(leg, pkg), 'this', 'fresh');
          if (d.length) bad.push(`${t}:\n  ${d.join('\n  ')}`);
        } catch (e) { bad.push(`${t}: ${(e as Error).message}`); }
      }
      expect(bad, bad.join('\n')).toEqual([]);
    }, skip, T(leg, 60_000, 600_000));

    // ── S2
    legIt(leg, 'S2 with rows: refused at open and at a package\'s creation, listed by the dry run, every row kept by the upgrade; the same twice takes _2, and no name clashes', async () => {
      const o = await born(leg);
      await onRaw(o, async (raw) => {
        await make018(raw, STRAYS);
        for (const t of STRAYS) for (const k of ['a', 'b']) await write018Row(raw, t, k);
      });
      const was = await state(o);
      const read = (table: string) => onRaw(o, (raw) => rowTexts(raw, table));
      const texts = new Map<string, string[]>();
      for (const t of STRAYS) texts.set(t, await read(t));
      expect([...texts.values()].map((x) => x.length)).toEqual(STRAYS.map(() => 2));

      const e = await refusalOf(() => openAndClose(o));
      expect(e.other).toBe('written-after');
      expect([...e.tables].sort()).toEqual([...STRAYS].sort());
      expect(e.message).toMatch(/still ran wrote rows.*Stop every 0\.18 process.*`gnl upgrade`.*gnl_kept018_/s);
      // Not only the bundled open: the store layer never makes a package over a row.
      expect((await refusalOf(async () => { await (await openStore({ ...o, packages: ['cache'] })).close(); })).tables).toEqual(['gnl_cache']);
      expect((await refusalOf(async () => { await (await openStore({ ...o, packages: ['memory'] })).close(); })).other).toBe('written-after');
      await expectUnchanged('after the refusals', o, was);

      const plan = await upgradeFrom018({ store: o, dryRun: true });
      expect(plan).toMatchObject({ from: '0.19', dryRun: true, steps: [{ step: 'legacy-rename', state: 'pending' }] });
      expect(plan.legacyRows).toEqual({ messages: 2, message_batches: 2, observations: 2, vectors: 2, working_memory: 2, cache: 2 });
      await expectUnchanged('after the dry run', o, was);

      const report = await upgradeFrom018({ store: o });
      expect(report.steps).toHaveLength(1);
      expect(report.steps[0]).toMatchObject({ step: 'legacy-rename', state: 'ran' });
      const kept = (report.steps[0]!.detail as { kept: Array<{ table: string; keptAs: string; rows: number }> }).kept;
      expect([...kept].sort((a, b) => (a.table < b.table ? -1 : 1))).toEqual([...STRAYS].sort().map((t) => ({ table: t, keptAs: t.replace('gnl_', 'gnl_kept018_'), rows: 2 })));
      for (const t of STRAYS) expect(await read(t.replace('gnl_', 'gnl_kept018_')), `the rows of ${t}, byte for byte`).toEqual(texts.get(t));

      await firstUse(o, 'cache', 'memory');
      expectSame('this version\'s tables beside the kept ones', ours(await readSchema(o)), await fresh(leg, 'cache', 'memory'));

      // THE SAME TWICE: the name taken by an operator's hand as it was (0.18's table again, other rows), the kept names taken.
      await onRaw(o, async (raw) => {
        for (const t of ['gnl_cache', 'gnl_working_memory', 'gnl_vectors']) {
          if (raw.family === 'mongo') await raw.db.collection(t).drop(); else await raw.query(`DROP TABLE ${raw.dialect.id(t)}`);
        }
        await make018(raw, ['gnl_cache', 'gnl_working_memory', 'gnl_vectors']);
        for (const t of ['gnl_cache', 'gnl_working_memory', 'gnl_vectors']) await write018Row(raw, t, 'c');
      });
      const second = new Map<string, string[]>();
      for (const t of ['gnl_cache', 'gnl_working_memory', 'gnl_vectors']) second.set(t, await read(t));
      expect((await refusalOf(() => openAndClose(o))).other).toBe('written-after');
      const again = await upgradeFrom018({ store: o });
      expect((again.steps[0]!.detail as { kept: Array<{ keptAs: string; rows: number }> }).kept.map((k) => [k.keptAs, k.rows]).sort())
        .toEqual([['gnl_kept018_cache_2', 1], ['gnl_kept018_vectors_2', 1], ['gnl_kept018_working_memory_2', 1]]);
      for (const [t, was2] of second) expect(await read(`${t.replace('gnl_', 'gnl_kept018_')}_2`), `the second rows of ${t}`).toEqual(was2);
      for (const t of STRAYS) expect(await read(t.replace('gnl_', 'gnl_kept018_')), `the first rows of ${t}`).toEqual(texts.get(t));

      await firstUse(o, 'cache', 'memory');
      const end = await readSchema(o);
      expectSame('this version\'s tables after the second time', ours(end), await fresh(leg, 'cache', 'memory'));
      // Postgres names an index and a key across the schema: each of a kept table carries the kept prefix, and each is its own.
      if (o.kind === 'postgres') {
        const objects = [...end].filter(([k, x]) => KEPT.test(x.table) && /^(constraint|index) /.test(k)).map(([k]) => k.replace(/^\w+ [^.]+\./, ''));
        expect(objects.filter((n) => !KEPT.test(n)), 'objects of a kept table that keep a name of this version\'s').toEqual([]);
        expect(objects).toContain('gnl_kept018_vectors_doc');
        expect(objects).toContain('gnl_kept018_vectors_doc_2');
        expect(objects).toContain('gnl_kept018_cache_pkey_2');
      }
      expect(await upgradeFrom018({ store: o }), 'a third call').toEqual({ from: 'none', steps: [] });
      await openAndClose(o);
    }, skip, T(leg, 60_000, 600_000));

    // ── S3
    /** One statement of another process (a 0.18 one) on the store: resolved true when the server took it, false when it refused it. */
    async function outside(o: OpenStoreOptions, table: string, k: string, boot: boolean): Promise<{ run(): Promise<boolean>; close(): Promise<void> }> {
      if (o.kind === 'sqlite') {
        // A connection of its own, which waits for nobody: refused at once while the schema session holds the file.
        const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
        const db = new DatabaseSync(o.path);
        db.exec('PRAGMA busy_timeout = 0');
        const { sql, params } = insert018('sqlite', table, k);
        return { run: async () => { try { if (boot) for (const x of ddl018('sqlite', [table])) db.exec(x); db.prepare(sql.replace(/\$(\d+)/g, '?$1')).run(...(params as never[])); return true; } catch { return false; } }, close: async () => db.close() };
      }
      const raw = await openEngine(o);
      return { run: async () => { try { if (boot) await make018(raw, [table]); await write018Row(raw, table, k); return true; } catch { return false; } }, close: () => raw.close() };
    }
    /** Every interleaving of one such write with the statements of a package's first creation over its empty 0.18 tables. */
    async function everyInterleaving(pkg: StorePackage, table: 'gnl_cache' | 'gnl_working_memory', boot: boolean): Promise<{ bad: string[]; taken: number; cells: number }> {
      const mine = STRAYS.filter((t) => (pkg === 'cache') === (t === 'gnl_cache'));
      const make = async () => { const o = await born(leg); await onRaw(o, (raw) => make018(raw, mine)); return o; };
      const want = await fresh(leg, pkg);
      const start = async (o: OpenStoreOptions) => { const f = faultSeams(); const s = await openStore(withFaults(o, f)); return { f, s, from: f.statements.length }; };
      const clean = await start(await make());
      await clean.s.schema.ensurePackages([pkg]);
      await clean.s.close();
      const sent = clean.f.statements.slice(clean.from).filter((x) => x.operation === 'schema.ensurePackages').map((x) => x.text.replace(/\s+/g, ' ').slice(0, 90));
      expect(sent.length).toBeGreaterThan(5);
      const bad: string[] = [];
      let taken = 0;
      let done: OpenStoreOptions | undefined;
      for (let k = 1; k <= sent.length; k++) {
        const at = `written before statement ${k}/${sent.length} (${sent[k - 1]})`;
        if (done) await drop(done); // one database per statement, gone before the next
        const o = done = await make();
        const { f, s } = await start(o);
        const w = await outside(o, table, 'late', boot);
        let reached!: () => void; let release!: () => void;
        const arrived = new Promise<void>((r) => { reached = r; });
        f.arm({ operation: 'schema.ensurePackages', statement: k, mode: { kind: 'hold', reached: () => reached(), release: new Promise<void>((r) => { release = r; }) } });
        const taking = s.schema.ensurePackages([pkg]).then(() => undefined, (e: unknown) => e as Error);
        const held = await Promise.race([arrived.then(() => true), taking.then(() => false)]);
        const write = w.run();
        // It is done, or it waits on a lock the held session has: either way the session goes on.
        await Promise.race([write, new Promise((r) => { setTimeout(r, 400); })]);
        release();
        const [answered, error] = await Promise.all([write, taking]);
        await s.close();
        await w.close();
        if (!held) bad.push(`${at}: the statement was not reached`);
        if (answered) taken++;
        // Refused is right when a row stands there; whatever it answered, the way on is `gnl upgrade` and the next use.
        try {
          if (error && !(error instanceof StoreUpgradeRequiredError)) console.log(`[stray-018] ${leg.name} ${at}: the first use answered ${error.name}: ${error.message.slice(0, 160)}`);
          await upgradeFrom018({ store: o });
          await firstUse(o, pkg);
        } catch (e) { bad.push(`${at}: the store does not serve after gnl upgrade: ${(e as Error).message}`); continue; }
        const d = schemaDiff(ours(await readSchema(o)), want, 'this', 'fresh');
        if (d.length) bad.push(`${at}: schema\n  ${d.slice(0, 6).join('\n  ')}`);
        if (answered) {
          const where = await onRaw(o, async (raw) => {
            const found: string[] = [];
            for (const t of (await tablesOf(raw)).filter((x) => x.startsWith(table.replace('gnl_', 'gnl_kept018_')))) if (holds018(await rowTexts(raw, t), table, 'late')) found.push(t);
            return found;
          });
          if (where.length !== 1) bad.push(`${at}: the row the server took is in ${where.length ? where.join(', ') : 'no table: LOST'}`);
        }
      }
      return { bad, taken, cells: sent.length };
    }
    for (const [pkg, table, boot] of [['cache', 'gnl_cache', false], ['cache', 'gnl_cache', true], ['memory', 'gnl_working_memory', false]] as const) {
      legIt(leg, `S3 a 0.18 ${boot ? 'boot and its row' : 'row'} written into ${table} before each statement of the ${pkg} package's first creation is never lost, and one table of ours is the end`, async () => {
        const r = await everyInterleaving(pkg, table, boot);
        console.log(`[stray-018] ${leg.name} ${pkg}${boot ? ' (boot)' : ''}: ${r.cells} statements, the row taken in ${r.taken}`);
        expect(r.bad, r.bad.join('\n')).toEqual([]);
        expect(r.taken, 'some of these writes reached the table').toBeGreaterThan(0);
      }, skip, T(leg, 120_000, 1_200_000));
    }

    legIt(leg, 'S3 four connections at once over the empty tables: each is served, one table of ours each', async () => {
      const o = await born(leg);
      await onRaw(o, (raw) => make018(raw, STRAYS));
      const stores = await Promise.all([1, 2, 3, 4].map(() => openBundled(o)));
      try {
        const r = await Promise.allSettled(stores.flatMap((s) => [s.schema.ensurePackages(['cache']), s.schema.ensurePackages(['memory'])]));
        expect(r.filter((x) => x.status === 'rejected').map((x) => String((x as PromiseRejectedResult).reason))).toEqual([]);
      } finally { for (const s of stores) await s.close(); }
      expectSame('after four at once', await readSchema(o), await fresh(leg, 'cache', 'memory'));
    }, skip, T(leg, 60_000, 300_000));

    // ── S4
    legIt(leg, 'S4 a store in format 1 with an empty 0.18 gnl_message_batches (and the other five): format-2 finishes and leaves them; the memory package then takes them', async () => {
      const o = await optionsOf(leg);
      await buildFormat1(o, { packages: ['core', 'queue'] });
      await seedFormat1(o);
      await onRaw(o, (raw) => make018(raw, STRAYS));
      const rows = await rowHashes(o);
      const strays = only(await readSchema(o), (t) => (STRAYS as readonly string[]).includes(t));
      expect(FORMAT_2_TABLES as readonly string[], 'format 2 changes this table').toContain('message_batches');
      expect(await upgradeFrom018({ store: o, dryRun: true })).toMatchObject({ from: '0.19', steps: [{ step: 'format-2', state: 'pending' }] });
      const report = await upgradeFrom018({ store: o });
      expect(report.steps).toHaveLength(1);
      expect(report.steps[0]).toMatchObject({ step: 'format-2', state: 'ran', detail: { from: 1, to: 2 } });
      expect((report.steps[0]!.detail as { tables: Record<string, string> }).tables).toMatchObject({ message_batches: 'absent', runs: 'changed' });
      expect(await readFormat(o)).toMatchObject({ value: 2 });
      // Every row as it was, except the tables the step corrects (run status, waiting_children, listed questions, run counts: format-2.test.ts).
      const without = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([t]) => !['gnl_runs', 'gnl_questions', 'gnl_org_run_counts'].includes(t)));
      expect(without(await rowHashes(o)), 'every row').toEqual(without(rows));
      expectSame('the 0.18 tables', only(await readSchema(o), (t) => (STRAYS as readonly string[]).includes(t)), strays);
      expect(await upgradeFrom018({ store: o })).toEqual({ from: 'none', steps: [] });
      await firstUse(o, 'cache', 'memory');
      // This store went through format 2: the position of `gnl_runs.status` differs from a fresh store's on Postgres before 17, by design.
      expectSame('against a fresh store', withoutStatusPosition(await readSchema(o)), withoutStatusPosition(await fresh(leg, 'queue', 'cache', 'memory')));
    }, skip, T(leg, 60_000, 600_000));

    legIt(leg, 'S4 the same with a row in it: set aside and format 2 in one call', async () => {
      const o = await optionsOf(leg);
      await buildFormat1(o, { packages: ['core'] });
      const was = await onRaw(o, async (raw) => { await make018(raw, ['gnl_message_batches']); await write018Row(raw, 'gnl_message_batches', 'a'); return rowTexts(raw, 'gnl_message_batches'); });
      expect((await upgradeFrom018({ store: o, dryRun: true })).steps.map((x) => x.step)).toEqual(['legacy-rename', 'format-2']);
      const report = await upgradeFrom018({ store: o });
      expect(report.steps.map((x) => [x.step, x.state])).toEqual([['legacy-rename', 'ran'], ['format-2', 'ran']]);
      expect(await onRaw(o, (raw) => rowTexts(raw, 'gnl_kept018_message_batches'))).toEqual(was);
      await firstUse(o, 'memory');
      expectSame('against a fresh store', ours(withoutStatusPosition(await readSchema(o))), ours(withoutStatusPosition(await fresh(leg, 'memory'))));
    }, skip, T(leg, 60_000, 600_000));

    // ── S5
    legIt(leg, 'S5 a normal open asks nothing about 0.18 tables beyond the one question it always asked: counted at the driver, against an open that meets one', async () => {
      const o = await born(leg);
      await firstUse(o, 'cache');
      const normal = await atTheDriver(o, () => openAndClose(o));
      const cached = await atTheDriver(o, () => firstUse(o, 'cache'));
      await onRaw(o, (raw) => make018(raw, ['gnl_working_memory']));
      const met = await atTheDriver(o, () => openAndClose(o));
      console.log(`[stray-018] ${leg.name}: a normal open sends ${normal.length} statements, one that meets a 0.18 table ${met.length}${o.kind === 'sqlite' ? ' (the suite\'s birth witness counted in both)' : ''}`);
      // What only the second kind of open asks: the table's first row (and the recorded format once more, counted below).
      const extra = /gnl_kept018|LOCK TABLE|NOT EXISTS \(SELECT 1 FROM (?:pragma_table_info|information_schema)|gnl_working_memory["`]? LIMIT|"find":"gnl_working_memory"/;
      expect(met.filter((x) => extra.test(x)).length, `the driver recorded what an open that meets a 0.18 table asks:\n${met.join('\n')}`).toBeGreaterThan(0);
      expect(normal.filter((x) => extra.test(x)), 'a normal open').toEqual([]);
      expect(cached.filter((x) => extra.test(x)), 'an open that uses the cache').toEqual([]);
      // The recorded format, read by the schema's check and by the format check of an open; an open that meets one reads it once more.
      const formats = (xs: string[]) => xs.filter((x) => (o.kind === 'mongodb' ? /"find":"gnl_store_facts".*"schema_version"/ : /^SELECT (?!1 ).*value_number.* FROM .gnl_store_facts. WHERE fact_key = /).test(x)).length;
      if (o.kind !== 'mongodb') expect(formats(normal), `reads of the recorded format in a normal open:\n${normal.join('\n')}`).toBe(2);
      expect(formats(met), 'one read more').toBe(formats(normal) + 1);
      expect(normal.length).toBeLessThan(met.length);
      const refusals = normal.filter((x) => (o.kind === 'mongodb' ? /"listCollections".*gnl_legacy018_runs/ : /has_org/).test(x));
      expect(refusals, 'the one question of the 0.18 refusal').toHaveLength(1);
    }, skip, T(leg, 60_000, 300_000));

    // ── S7
    const mongoOnly = leg.name === 'mongodb' ? skip : skip || 'a refused 0.18 boot leaves no index on a core table of a SQL store';
    const makeIndex = (o: OpenStoreOptions, x: { coll: string; name: string; key: object; options?: object }) => onRaw(o, async (raw) => { if (raw.family === 'mongo') await raw.db.collection(x.coll).createIndex(x.key as never, { name: x.name, ...x.options }); });
    legIt(leg, 'S7 the indexes 0.18 leaves on our core collections: the open leaves them, the dry run names them, the upgrade drops them, once', async () => {
      const o = await born(leg);
      const was = await state(o);
      for (const x of LEFT) await makeIndex(o, x);
      const own = { coll: 'gnl_runs', name: 'ops_by_kind', key: { kind: 1, updated_at: 1 } };
      await makeIndex(o, own);
      const names = LEFT.map((x) => x.name).sort();
      await openAndClose(o);
      const plan = await upgradeFrom018({ store: o, dryRun: true });
      expect(plan).toMatchObject({ from: '0.19', steps: [{ step: 'legacy-rename', state: 'pending' }], legacyRows: {} });
      expect([...plan.leftIndexes].sort()).toEqual(names);
      const report = await upgradeFrom018({ store: o });
      expect(report.steps.map((x) => [x.step, x.state])).toEqual([['legacy-rename', 'ran']]);
      expect([...(report.steps[0]!.detail as { droppedIndexes: string[] }).droppedIndexes].sort()).toEqual(names);
      const now = await state(o);
      expect([...now.schema.keys()].filter((k) => !was.schema.has(k)), 'only the operator\'s own is left beside ours').toEqual([`index ${own.coll}.${own.name}`]);
      expectSame('this version\'s own', new Map([...now.schema].filter(([k]) => was.schema.has(k))), was.schema);
      expect(now.rows).toEqual(was.rows);
      expect(await upgradeFrom018({ store: o })).toEqual({ from: 'none', steps: [] });
    }, mongoOnly, T(leg, 60_000, 300_000));

    legIt(leg, 'S7 an index of an operator that is one step from one of 0.18\'s is not named and not dropped', async () => {
      const o = await born(leg);
      for (const [what, x] of OPERATORS) {
        await makeIndex(o, x);
        const was = await readSchema(o);
        expect(was.has(`index ${x.coll}.${x.name}`), what).toBe(true);
        expect(await upgradeFrom018({ store: o, dryRun: true }), what).toMatchObject({ from: 'none', steps: [], leftIndexes: [] });
        expect(await upgradeFrom018({ store: o }), what).toEqual({ from: 'none', steps: [] });
        expectSame(what, await readSchema(o), was);
        await onRaw(o, async (raw) => { if (raw.family === 'mongo') await raw.db.collection(x.coll).dropIndex(x.name); });
      }
    }, mongoOnly, T(leg, 60_000, 300_000));

    // ── S6
    for (const [table, rows] of [['gnl_runs', 1], ['gnl_threads', 0], ['gnl_counters', 1]] as const) {
      legIt(leg, `S6 0.18's ${table} (${rows ? 'a row in it' : 'empty'}) in place of the core one of a store that records its format: refused with its own message by the open, the dry run and the upgrade; nothing changed`, async () => {
        const o = await born(leg);
        // Ours out of the way by a rename: other tables of the store refer to it.
        if (o.kind === 'sqlite') {
          // By `exec` on a connection of its own: the suite's birth witness (test/birth-witness.setup.ts) watches `gnl_runs` from a connection's first prepare.
          const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
          const db = new DatabaseSync(o.path);
          try { db.exec(`ALTER TABLE ${table} RENAME TO zz_${table}`); for (const x of ddl018('sqlite', [table])) db.exec(x); } finally { db.close(); }
        }
        await onRaw(o, async (raw) => {
          if (o.kind === 'sqlite') { /* above */ } else if (raw.family === 'mongo') await raw.db.collection(table).rename(`zz_${table}`);
          else await raw.query(o.kind === 'mysql' || o.kind === 'mariadb' ? `RENAME TABLE ${raw.dialect.id(table)} TO ${raw.dialect.id(`zz_${table}`)}` : `ALTER TABLE ${raw.dialect.id(table)} RENAME TO ${raw.dialect.id(`zz_${table}`)}`);
          if (o.kind !== 'sqlite') await make018(raw, [table]);
          if (rows) await write018Row(raw, table, 'old');
        });
        const was = await state(o);
        const calls: Array<[string, () => Promise<unknown>]> = [
          ['the open', () => openAndClose(o)], ['the dry run', () => upgradeFrom018({ store: o, dryRun: true })], ['the upgrade', () => upgradeFrom018({ store: o })],
          ['a package\'s creation', async () => { await (await openStore({ ...o, packages: ['cache'] })).close(); }],
        ];
        for (const [what, call] of calls) {
          const e = await refusalOf(call);
          expect({ what, other: e.other, tables: e.tables }).toEqual({ what, other: 'replaced', tables: [table] });
          expect(e.message, what).toMatch(/records a store of this version.*in place of its own.*backup was restored.*`gnl upgrade` refuses this database too/s);
          await expectUnchanged(`after ${what}`, o, was);
        }
      }, skip, T(leg, 60_000, 300_000));
    }
  });
}

/** Every statement the process sends while `fn` runs, on every connection, taken at the driver (MongoDB: its command events). */
async function atTheDriver(o: OpenStoreOptions, fn: () => Promise<unknown>): Promise<string[]> {
  const out: string[] = [];
  const req = createRequire(import.meta.url);
  const undo: Array<() => void> = [];
  const wrap = (proto: Record<string, unknown>, method: string, text: (self: unknown, args: unknown[]) => unknown): void => {
    const was = proto[method] as (...a: unknown[]) => unknown;
    proto[method] = function (this: unknown, ...a: unknown[]) { const t = text(this, a); if (typeof t === 'string') out.push(t.replace(/\s+/g, ' ').trim()); return was.apply(this, a); };
    undo.push(() => { proto[method] = was; });
  };
  const textOf = (_: unknown, a: unknown[]) => (typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string; sql?: string } | undefined)?.text ?? (a[0] as { sql?: string } | undefined)?.sql);
  if (o.kind === 'sqlite') {
    const lite = req('node:sqlite') as typeof import('node:sqlite');
    for (const m of ['all', 'run', 'get']) wrap(lite.StatementSync.prototype as never, m, (self) => (self as { sourceSQL: string }).sourceSQL);
    wrap(lite.DatabaseSync.prototype as never, 'exec', textOf);
  } else if (o.kind === 'postgres') wrap((req('pg') as { Client: { prototype: never } }).Client.prototype, 'query', textOf);
  else if (o.kind === 'mongodb') {
    const proto = (req('mongodb') as { MongoClient: { prototype: Record<string, unknown> } }).MongoClient.prototype;
    const was = proto.connect as (...a: unknown[]) => unknown;
    proto.connect = function (this: { monitorCommands: boolean; on(e: string, f: (x: { commandName: string; command: object }) => void): void }, ...a: unknown[]) {
      this.monitorCommands = true;
      this.on('commandStarted', (x) => { if (!/^(hello|ismaster|buildInfo|endSessions|sasl|ping)/i.test(x.commandName)) out.push(JSON.stringify(x.command, (k, v) => (k === 'lsid' || k === '$clusterTime' ? undefined : typeof v === 'bigint' ? String(v) : v))); });
      return was.apply(this, a);
    };
    undo.push(() => { proto.connect = was; });
  } else {
    const proto = (req('mysql2') as { Connection: { prototype: never } }).Connection.prototype;
    for (const m of ['query', 'execute']) wrap(proto, m, textOf);
  }
  try { await fn(); } finally { for (const u of undo) u(); }
  // MySQL and MariaDB: reads asked together travel as several statements in one text.
  if (o.kind === 'mysql' || o.kind === 'mariadb') return out.flatMap((x) => x.split(';').map((y) => y.trim()).filter(Boolean));
  return out;
}

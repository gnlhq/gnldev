// A REAL 0.18.0 PROCESS BESIDE A STORE OF THIS VERSION, and beside an upgrade that was killed (store/upgrade/stray.ts,
// recreated.ts of @gnldev/durable). The 0.18.0 side is a child process running the published 0.18.0 from GNL_018_ROOT
// (stray-018-old.mjs); the killed upgrade and the racing processes are children of the current build (stray-018-new.mjs,
// so `pnpm -r build` first). SQLite always; Postgres with GNL_INTEGRATION=1 and GNL_PG_URL, MySQL with GNL_MYSQL_URL,
// MariaDB with GNL_MARIADB_URL, MongoDB with GNL_MONGO_URL (a replica set). GNL_018_ROOT must hold the servers' drivers
// beside 0.18.0 (generate/load-0.18.0.mjs installs them): without one, the test says so and fails, it does not pass on a
// "refusal" that is a missing module.
//   M1 a 0.18 boot on a store born new, and on an upgraded one; M2 rows a 0.18 process that booted before the upgrade writes
//   after it, twice; M3 four processes' first cache use while it writes; M4 an upgrade killed after its rename (and between
//   two renames, where each is committed alone), then a 0.18 boot; M5 what that boot wrote is kept, or refused with two
//   ways out that finish.
// The tables' rows and the schema are read on the store layer's raw connection, as the engine reports them
// (packages/durable/test/store/upgrade/format-1.ts).
import { afterAll, describe, expect, it } from 'vitest';
import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureFile, stores } from '../../generate/k7a-r3-stores.mjs';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { CORE, make018, rowTexts, STRAYS } from '../../../durable/test/store/upgrade/stray-018.js';
import type { OpenStoreOptions } from '../../../durable/src/store/open.js';
import { openEngine } from '../../../durable/src/store/upgrade/upgrade.js';
import { only, readSchema, rowHashes, schemaDiff, tablesOf, withoutStatusPosition, type SchemaReading } from '../../../durable/test/store/upgrade/format-1.js';

// One key for every process here: two upgrades of one store then write the same digests, and rows can be compared.
process.env.GNL_HMAC_KEY = 'stray-018-test-key-0123456789abcdef';
const ROOT_018 = process.env.GNL_018_ROOT;
const PG_URL = process.env.GNL_INTEGRATION === '1' ? process.env.GNL_PG_URL : undefined;
const MYSQL_URL = process.env.GNL_MYSQL_URL;
const MARIADB_URL = process.env.GNL_MARIADB_URL;
const MONGO_URL = process.env.GNL_MONGO_URL;
type Kind = 'sqlite' | 'postgres' | 'mysql' | 'mariadb' | 'mongodb';
const KINDS: Kind[] = ['sqlite', ...(PG_URL ? ['postgres' as const] : []), ...(MYSQL_URL ? ['mysql' as const] : []), ...(MARIADB_URL ? ['mariadb' as const] : []), ...(MONGO_URL ? ['mongodb' as const] : [])];
/** The engines that commit each rename by itself: an upgrade can be killed between two. */
const RENAMES_ONE_BY_ONE: readonly Kind[] = ['mysql', 'mariadb', 'mongodb'];
const NINE = [...CORE, ...STRAYS];
/** 0.18's own tables under names this version does not use. */
const OF_018 = ['gnl_meta', 'gnl_run_journal', 'gnl_work_log', 'gnl_work_seq', 'gnl_work_kv', 'gnl_work_ready', 'gnl_work_ready_lane', 'gnl_seq', 'gnl_locks', 'gnl_liveness_users'];
/** Those a 0.18 boot writes for itself, which no upgrade reads. */
const BOOT_018 = ['gnl_meta', 'gnl_seq', 'gnl_locks', 'gnl_liveness_users'];
const KEPT = 'gnl_kept018_';
const LEGACY = 'gnl_legacy018_';
const OLD = fileURLToPath(new URL('./stray-018-old.mjs', import.meta.url));
const NEW = fileURLToPath(new URL('./stray-018-new.mjs', import.meta.url));
const CLI = fileURLToPath(new URL('../../../cli/dist/cli.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('../../fixtures/0.18.0/', import.meta.url));
const T = (kind: Kind, sqlite: number, server: number) => (kind === 'sqlite' ? sqlite : server);

// ── the stores
const req = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
const main = stores({ req, pgUrl: PG_URL, mysqlUrl: MYSQL_URL, mongoUrl: MONGO_URL, prefix: 'stray018' });
const maria = stores({ req, mysqlUrl: MARIADB_URL, prefix: 'stray018m' } as never);
interface Place { readonly kind: Kind; readonly env: { STORE: string; URL: string; DB?: string }; readonly options: OpenStoreOptions }
const STORE = { sqlite: 'sqlite', postgres: 'pg', mysql: 'mysql', mariadb: 'mysql', mongodb: 'mongo' } as const;
const placeOf = (kind: Kind, s: { env: { STORE: string; URL: string; DB?: string } }): Place => ({
  kind, env: s.env,
  options: { ...(kind === 'sqlite' ? { kind, path: s.env.URL } : kind === 'mongodb' ? { kind, connectionString: s.env.URL, database: s.env.DB! } : { kind, connectionString: s.env.URL }), warn: () => undefined } as OpenStoreOptions,
});
const scratch = mkdtempSync(join(tmpdir(), 'stray018-'));
const children = new Set<ChildProcess>();
afterAll(async () => {
  for (const c of children) c.kill('SIGKILL');
  await main.dropAll();
  await maria.dropAll();
  rmSync(scratch, { recursive: true, force: true });
}, 120_000);

const empty = async (kind: Kind): Promise<Place> => placeOf(kind, await (kind === 'mariadb' ? maria : main).fresh(STORE[kind]));
/** The committed 0.18.0 store `r3-world`: ten runs, their journal, 340 counters, every other clashing table there and empty. */
async function world(kind: Kind): Promise<Place> {
  let file = join(FIXTURES, fixtureFile(STORE[kind], 'r3-world'));
  if (kind === 'mariadb') {
    // The dump is MySQL 8's: its default collation has no MariaDB name (every text column of 0.18 is binary: nothing compares by it).
    const own = join(scratch, 'mariadb-r3-world.sql');
    writeFileSync(own, readFileSync(file, 'utf8').replaceAll('utf8mb4_0900_ai_ci', 'utf8mb4_general_ci'));
    file = own;
  }
  return placeOf(kind, await (kind === 'mariadb' ? maria : main).restore(STORE[kind], file));
}
async function storage(p: Place): Promise<any> {
  if (p.kind === 'sqlite') return new SqliteStorage(p.env.URL);
  if (p.kind === 'postgres') return new PostgresStorage({ connectionString: p.env.URL });
  if (p.kind === 'mongodb') return new (await import('@gnldev/durable/mongo')).MongoStorage({ connectionString: p.env.URL, database: p.env.DB! });
  return new (await import('@gnldev/durable/mysql')).MysqlStorage({ connectionString: p.env.URL });
}
/** `fn` in a storage of its own (another process's view), closed after. */
async function using<R>(p: Place, fn: (s: any) => Promise<R>): Promise<R> {
  const s = await storage(p);
  try { return await fn(s); } finally { await s.close(); }
}
async function onRaw<R>(p: Place, fn: (raw: Awaited<ReturnType<typeof openEngine>>) => Promise<R>): Promise<R> {
  const raw = await openEngine(p.options);
  try { return await fn(raw); } finally { await raw.close(); }
}
const opens = (p: Place) => using(p, (s) => s.runs.readRun('none'));
const errorOf = (fn: () => Promise<unknown>): Promise<any> => fn().then(() => undefined, (e) => e);
const upgrade = (p: Place, dryRun = false): Promise<any> => using(p, (s) => s.upgrade(dryRun ? { dryRun: true } : undefined));
const ran = (r: any): string[] => r.steps.filter((x: any) => x.ran).map((x: any) => x.name);
const pending = (r: any): string[] => r.steps.filter((x: any) => x.pending).map((x: any) => x.name);
const keptIn = (r: any): Array<{ table: string; keptAs: string; rows: number }> => r.steps.find((x: any) => x.name === 'legacy-rename')?.detail?.kept ?? [];

// ── the processes
interface Old { readonly refused?: string; ask(m: object): Promise<{ ok?: true; error?: string }>; end(): Promise<void> }
const next = (c: ChildProcess): Promise<any> => new Promise((resolve, reject) => {
  const off = () => { c.off('message', onMessage); c.off('exit', onExit); };
  const onMessage = (m: unknown) => { off(); resolve(m); };
  const onExit = (code: number | null, signal: string | null) => { off(); reject(new Error(`the child ended (${code ?? signal}) before it answered`)); };
  c.on('message', onMessage); c.on('exit', onExit);
});
const gone = (c: ChildProcess): Promise<void> => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve() : new Promise((r) => { c.once('exit', () => r()); }));
/** A 0.18.0 process booted on the store: refused, or up and waiting for what it is asked to write. */
async function old018(p: Place): Promise<Old> {
  const c = fork(OLD, [], { env: { ...process.env, GNL_018_ROOT: ROOT_018, ...p.env }, execArgv: ['--no-warnings'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  children.add(c);
  const m = await next(c);
  if (m.missingDriver) throw new Error(m.missingDriver);
  if (m.refused) { await gone(c); children.delete(c); }
  return {
    refused: m.refused,
    ask: (x) => { const answer = next(c); c.send(x); return answer; },
    end: async () => { const answer = next(c); c.send({ end: true }); await answer; await gone(c); children.delete(c); },
  };
}
const child = (p: Place, more: Record<string, string>) => ({ ...process.env, ...p.env, ...more });
/** `gnl upgrade` SIGKILLed with `renames` of the nine tables renamed. */
async function killUpgrade(p: Place, renames: number): Promise<void> {
  const r = spawnSync(process.execPath, ['--no-warnings', NEW], { encoding: 'utf8', env: child(p, { ACTION: 'kill', RENAMES: String(renames) }) });
  expect(r.signal, `the upgrade was to be killed after ${renames} renames: ${r.stdout}${r.stderr}`).toBe('SIGKILL');
}

// ── the readings
const names = (p: Place) => onRaw(p, (raw) => tablesOf(raw));
const own = (r: SchemaReading): SchemaReading => only(r, (t) => !OF_018.includes(t) && !t.startsWith(KEPT));
function expectSame(label: string, got: SchemaReading, want: SchemaReading): void {
  const d = schemaDiff(got, want, 'this', 'expected');
  expect(d, `${label}: ${d.length} difference(s)\n${d.join('\n')}`).toEqual([]);
}
/** The store as it is, whole: its schema and every row of every table. */
async function state(p: Place) {
  return { schema: await readSchema(p.options), rows: await rowHashes(p.options), facts: await onRaw(p, async (raw) => ((await tablesOf(raw)).includes('gnl_store_facts') ? [await rowTexts(raw, 'gnl_store_facts'), await rowTexts(raw, 'gnl_schema_migrations')] : [])) };
}
/** The keys of the rows of a 0.18 `gnl_cache` or `gnl_working_memory` (or a kept one). */
const keysOf = (p: Place, table: string): Promise<string[]> => onRaw(p, async (raw) => {
  if (raw.family === 'mongo') return (await raw.db.collection(table).find({}).toArray()).map((d: any) => String(d._id));
  const d = raw.dialect;
  return (await raw.query(`SELECT ${d.id(table.includes('cache') ? 'key' : 'scope_id')} AS k FROM ${d.id(table)}`)).rows.map((r) => d.readText(r.k)!);
});
const texts = (p: Place, table: string) => onRaw(p, (raw) => rowTexts(raw, table));
/** Where a refused 0.18 boot made no such table (Postgres, SQLite: it fails before), 0.18's own statement makes it, as a boot on MySQL or MongoDB does. */
const standIn = (p: Place, tables: readonly string[]) => onRaw(p, (raw) => make018(raw, tables));

/** The indexes the store has now on this version's core tables that it had not in `was`. */
const newCoreIndexes = (now: SchemaReading, was: SchemaReading): string[] => [...now.keys()].filter((k) => /^index gnl_(runs|threads|counters)\./.test(k) && !was.has(k)).map((k) => k.replace(/^index /, '')).sort();
/** `gnl doctor` of a project on this store: what it prints. */
let configs = 0;
function doctor(p: Place): string {
  const dir = mkdtempSync(join(scratch, `project-${configs++}-`));
  const file = { sqlite: 'sqlite', postgres: 'postgres', mysql: 'mysql', mariadb: 'mysql', mongodb: 'mongo' }[p.kind];
  const cls = { sqlite: 'SqliteStorage', postgres: 'PostgresStorage', mysql: 'MysqlStorage', mariadb: 'MysqlStorage', mongodb: 'MongoStorage' }[p.kind];
  const args = p.kind === 'sqlite' ? p.env.URL : { connectionString: p.env.URL, ...(p.kind === 'mongodb' ? { database: p.env.DB } : {}) };
  const at = join(dir, 'gnl.config.mjs');
  writeFileSync(at, `import { ${cls} } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve(`@gnldev/durable/${file}`)).href)};\nexport default { storage: new ${cls}(${JSON.stringify(args)}), agents: {} };\n`);
  const r = spawnSync(process.execPath, ['--no-warnings', CLI, 'doctor', '--config', at], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  expect(r.status, `gnl doctor: ${r.stdout}${r.stderr}`).toBe(0);
  return r.stdout.replace(/\x1b\[[0-9;]*m/g, '');
}

/** This version's first uses of the cache and of the memory. */
async function firstUses(p: Place): Promise<void> {
  await using(p, async (s) => {
    await s.cache.set('n:k', { v: 1 });
    expect(await s.cache.get('n:k')).toEqual({ v: 1 });
    await s.memory.setWorkingMemory('resource:p1', 'remembered');
    expect(await s.memory.getWorkingMemory('resource:p1')).toBe('remembered');
    await s.vectors.upsert([{ id: 'v1', text: 't', embedding: [1, 2] }]);
  });
}

type Rows = Map<string, Array<Record<string, string>>>;
/** Every row of the store's tables by column, as text; the steps by their name and state alone. */
const rowsOf = (p: Place): Promise<Rows> => onRaw(p, async (raw) => {
  const out: Rows = new Map();
  for (const t of await tablesOf(raw)) {
    if (t.startsWith(KEPT) || BOOT_018.includes(t)) continue;
    const rows = (await rowTexts(raw, t)).map((x) => Object.fromEntries(Object.entries(JSON.parse(x) as object).map(([c, v]) => [c, JSON.stringify(v)])));
    out.set(t, t === 'gnl_schema_migrations' ? rows.map((r) => ({ step: r.step!, state: r.state! })) : rows);
  }
  return out;
});
const column = (rows: Array<Record<string, string>>, c: string): string => rows.map((r) => r[c] ?? '-').sort().join('\n');
interface Clean { readonly schema: SchemaReading; readonly rows: Rows; /** `table.column` that two uninterrupted upgrades write differently (a clock's, a random id's). */ readonly moving: Set<string> }
const cleans = new Map<Kind, Promise<Clean>>();
/** The end of an uninterrupted upgrade of `r3-world` on this engine. */
function clean(kind: Kind): Promise<Clean> {
  if (!cleans.has(kind)) cleans.set(kind, (async () => {
    const [a, b] = [await world(kind), await world(kind)];
    for (const p of [a, b]) await upgrade(p);
    const [x, y] = [await rowsOf(a), await rowsOf(b)];
    expect([...x.keys()]).toEqual([...y.keys()]);
    const moving = new Set<string>();
    for (const [t, rows] of x) for (const c of new Set([...rows, ...y.get(t)!].flatMap((r) => Object.keys(r)))) if (column(rows, c) !== column(y.get(t)!, c)) moving.add(`${t}.${c}`);
    console.log(`[stray-018] ${kind}: columns two uninterrupted upgrades write differently: ${[...moving].join(', ') || 'none'}`);
    return { schema: await readSchema(a.options), rows: x, moving };
  })());
  return cleans.get(kind)!;
}
/** The store is what an uninterrupted upgrade of the same 0.18 store leaves: its tables, indexes and constraints, and every row. */
async function expectAsClean(p: Place, label: string): Promise<void> {
  const want = await clean(p.kind);
  expectSame(label, own(await readSchema(p.options)), own(want.schema));
  const got = await rowsOf(p);
  const left = (rows: Array<Record<string, string>>, t: string) => rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([c]) => !want.moving.has(`${t}.${c}`)).sort(([a], [b]) => (a < b ? -1 : 1))))).sort();
  const bad: string[] = [];
  for (const t of new Set([...got.keys(), ...want.rows.keys()])) {
    const [g, w] = [left(got.get(t) ?? [], t), left(want.rows.get(t) ?? [], t)];
    if (g.join('\n') === w.join('\n')) continue;
    bad.push(`${t}: ${g.length} rows, ${w.length} expected\n  only here: ${g.filter((x) => !w.includes(x)).slice(0, 2).join('\n    ')}\n  missing: ${w.filter((x) => !g.includes(x)).slice(0, 2).join('\n    ')}`);
  }
  expect(bad, `${label}: rows\n${bad.join('\n')}`).toEqual([]);
}

describe.skipIf(!ROOT_018).each(KINDS)('a 0.18.0 process beside a store of this version — %s', (kind) => {
  // ── M1
  for (const from of ['born new', 'upgraded from 0.18'] as const) {
    const make = async (): Promise<Place> => {
      if (from === 'born new') { const p = await empty(kind); await opens(p); return p; }
      const p = await world(kind); await upgrade(p); return p;
    };
    it(`M1 a 0.18.0 process boots on a store ${from}: refused, no row changed; this version opens, has nothing to upgrade, and its first uses end with its own tables`, async () => {
      const p = await make();
      const was = await state(p);
      const o = await old018(p);
      expect(o.refused, 'the 0.18.0 process booted on a store of this version').toBeDefined();
      const left = (await names(p)).filter((t) => !was.schema.has(`table ${t}`) && !was.schema.has(`validator ${t}`));
      console.log(`[stray-018] ${kind}, ${from}: 0.18.0 was refused with "${o.refused!.slice(0, 160)}"; it left ${left.join(', ') || 'no table'}`);
      const now = await state(p);
      expect(Object.fromEntries(Object.keys(was.rows).map((t) => [t, now.rows[t]])), 'rows of this version\'s store').toEqual(was.rows);
      expect(now.facts).toEqual(was.facts);

      await opens(p);
      // MongoDB alone: the boot made its index on our gnl_runs before it was refused (the next cell). The upgrade has that to drop, and nothing else.
      const index = newCoreIndexes(now.schema, was.schema);
      expect(index, 'an index of 0.18 on a core table').toEqual(kind === 'mongodb' ? ['gnl_runs.gnl_runs_updated'] : []);
      const todo = index.length ? ['legacy-rename'] : [];
      expect(pending(await upgrade(p, true)), 'the dry run').toEqual(todo);
      expect(ran(await upgrade(p)), 'the upgrade').toEqual(todo);
      const after = await state(p);
      expect(after.rows, 'the open, the dry run and the upgrade changed a row').toEqual(now.rows);
      const wanted = new Map(now.schema);
      for (const i of index) wanted.delete(`index ${i}`);
      expectSame('after the open, the dry run and the upgrade', after.schema, wanted);

      await firstUses(p);
      const reference = await make();
      await firstUses(reference);
      expectSame('this version\'s tables, indexes and constraints after the first uses, against a store no 0.18 process touched', own(withoutStatusPosition(await readSchema(p.options))), own(withoutStatusPosition(await readSchema(reference.options))));
      await opens(p);
    }, T(kind, 120_000, 600_000));
  }

  it('M1 what a refused 0.18.0 boot leaves on a core table of this version (MongoDB: its index on gnl_runs) is named by the dry run and by gnl doctor, and the upgrade takes it off', async () => {
    const p = await empty(kind);
    await opens(p);
    const core = (r: SchemaReading) => only(r, (t) => (CORE as readonly string[]).includes(t));
    const was = core(await readSchema(p.options));
    expect((await old018(p)).refused).toBeDefined();
    await opens(p);
    const left = newCoreIndexes(core(await readSchema(p.options)), was).map((i) => i.split('.')[1]!);
    expect(left, 'the open took nothing off').toEqual(kind === 'mongodb' ? ['gnl_runs_updated'] : []);
    const step = (r: any) => r.steps.find((x: any) => x.name === 'legacy-rename');
    expect(step(await upgrade(p, true))?.detail?.leftIndexes ?? [], 'named by the dry run').toEqual(left);
    const line = /left by a 0\.18 process on this version's tables, slows every write: +(.*)/;
    expect(line.exec(doctor(p))?.[1], 'gnl doctor').toBe(left.length ? left.join(', ') : undefined);
    expect(step(await upgrade(p))?.detail?.droppedIndexes ?? [], 'dropped by the upgrade').toEqual(left);
    expect(line.exec(doctor(p))?.[1], 'gnl doctor after the upgrade').toBeUndefined();
    expect(pending(await upgrade(p, true))).toEqual([]);
    expectSame('gnl_runs, gnl_threads, gnl_counters after the refused boot, an open and an upgrade', core(await readSchema(p.options)), was);
  }, T(kind, 60_000, 300_000));

  // ── M2
  it('M2 rows a 0.18.0 process that booted before the upgrade writes after it: refused at open, listed, every one kept whole; the same twice takes _2', async () => {
    const p = await world(kind);
    const o = await old018(p);
    expect(o.refused, '0.18.0 serves its own store').toBeUndefined();
    await upgrade(p);
    const kept = new Map<string, string[]>();
    for (const round of [1, 2]) {
      // Another 0.18.0 process starts, and is refused: on MySQL, MariaDB and MongoDB it leaves the empty tables.
      expect((await old018(p)).refused).toBeDefined();
      await standIn(p, ['gnl_cache', 'gnl_working_memory']);
      for (const k of ['x', 'y']) {
        expect(await o.ask({ cache: `n:${k}${round}` }), 'the 0.18.0 process\'s cache write').toEqual({ ok: true });
        expect(await o.ask({ memory: `resource:${k}${round}` }), 'its working memory write').toEqual({ ok: true });
      }
      const was = await state(p);
      const refusal = await errorOf(() => opens(p));
      expect(refusal?.name, String(refusal?.stack)).toBe('StoreUpgradeRequiredError');
      // The two tables, in whichever order the engine lists them, and the way out.
      const said = /still ran wrote rows into tables of its own in it \(([^)]*)\).*`gnl upgrade`.*gnl_kept018_/s.exec(refusal.message);
      expect(said?.[1]?.split(', ').sort(), refusal.message).toEqual(['gnl_cache', 'gnl_working_memory']);
      const plan = await upgrade(p, true);
      expect(pending(plan)).toEqual(['legacy-rename']);
      expect(plan.steps.find((x: any) => x.name === 'legacy-rename').detail.legacyRows).toMatchObject({ cache: 2, working_memory: 2 });
      const still = await state(p);
      expect(still.rows, 'the refusal and the dry run changed a row').toEqual(was.rows);
      expectSame('after the refusal and the dry run', still.schema, was.schema);

      const suffix = round === 1 ? '' : '_2';
      for (const t of ['cache', 'working_memory']) kept.set(`${KEPT}${t}${suffix}`, await texts(p, `gnl_${t}`));
      const report = await upgrade(p);
      expect(ran(report)).toEqual(['legacy-rename']);
      expect(keptIn(report)).toEqual(expect.arrayContaining(['cache', 'working_memory'].map((t) => ({ table: `gnl_${t}`, keptAs: `${KEPT}${t}${suffix}`, rows: 2 }))));
      for (const [t, rows] of kept) expect(await texts(p, t), `${t}, byte for byte`).toEqual(rows);
      await opens(p);
    }
    await o.end();
    await firstUses(p);
    const reference = await world(kind);
    await upgrade(reference);
    await firstUses(reference);
    expectSame('this version\'s tables beside the four kept ones', own(await readSchema(p.options)), own(await readSchema(reference.options)));
    for (const [t, rows] of kept) expect(await texts(p, t), `${t} at the end`).toEqual(rows);
  }, T(kind, 120_000, 900_000));

  // ── M3
  it('M3 four processes make their first cache use while a 0.18.0 process writes entries: no entry it was told is written is lost, and one gnl_cache of ours is the end', async () => {
    // Three orders: all at once; 0.18's first entries written before the four start; the four one by one while it writes.
    for (const order of ['at once', 'entries first', 'one by one'] as const) {
      const p = await world(kind);
      const o = await old018(p);
      await upgrade(p);
      await old018(p);
      await standIn(p, ['gnl_cache']);
      const procs = [1, 2, 3, 4].map((n) => { const c = fork(NEW, [], { env: child(p, { ACTION: 'cache', KEY: `ours${n}` }), execArgv: ['--no-warnings'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }); children.add(c); return c; });
      await Promise.all(procs.map(next)); // all four have opened the store, over the empty table
      const written: string[] = [];
      let refusedWrites = 0;
      const answers = procs.map(next);
      const write = async (from: number, to: number) => { for (let i = from; i < to; i++) { const k = `n:${i}`; if ((await o.ask({ cache: k })).ok) written.push(k); else refusedWrites++; } };
      const first = order === 'at once' ? 0 : 3;
      if (order === 'entries first') { await write(0, first); expect(written, 'entries before any first use').toHaveLength(first); }
      const writer = write(order === 'entries first' ? first : 0, 25);
      for (const [i, c] of procs.entries()) { c.send({ go: true }); if (order === 'one by one') await answers[i]; }
      const uses = await Promise.all(answers) as Array<{ got?: string; bad: string[] }>;
      await writer;
      await o.end();
      for (const c of procs) { await gone(c); children.delete(c); }
      console.log(`[stray-018] ${kind}, ${order}: 0.18 wrote ${written.length} entries and was refused ${refusedWrites}; first uses served: ${uses.filter((u) => u.got !== undefined).length} of 4`);
      for (const u of uses) expect(u.bad.filter((x) => !x.startsWith('StoreUpgradeRequiredError')), 'a first use fails only with the refusal that names gnl upgrade').toEqual([]);

      await upgrade(p);
      await using(p, async (s) => { await s.cache.set('after', 1); expect(await s.cache.get('after')).toBe(1); });
      const found: string[] = [];
      for (const t of (await names(p)).filter((x) => x.startsWith(`${KEPT}cache`))) found.push(...await keysOf(p, t));
      expect(found.filter((k) => written.includes(k)).sort(), 'the entries 0.18 was told are written, each once, in the kept tables').toEqual([...written].sort());
      const want = await empty(kind);
      await using(want, (s) => s.cache.set('k', 1));
      expectSame('gnl_cache at the end', only(await readSchema(p.options), (t) => t === 'gnl_cache'), only(await readSchema(want.options), (t) => t === 'gnl_cache'));
    }
  }, T(kind, 180_000, 900_000));

  // ── M4
  const points = RENAMES_ONE_BY_ONE.includes(kind) ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : [9];
  it(`M4 an upgrade killed after ${points.length > 1 ? 'each of its nine renames' : 'its nine renames'}, then a 0.18.0 boot, then the upgrade again: the end of an uninterrupted upgrade`, async () => {
    for (const at of points) {
      const p = await world(kind);
      await killUpgrade(p, at);
      expect((await names(p)).filter((t) => t.startsWith(LEGACY)), `renamed when it was killed after ${at}`).toHaveLength(at);
      const o = await old018(p);
      expect(o.refused, '0.18.0 boots on such a database as on its own').toBeUndefined();
      await o.end();
      const there = await names(p);
      expect(NINE.filter((t) => !there.includes(t)), 'the boot made the nine names again').toEqual([]);
      const refusal = await errorOf(() => opens(p));
      expect(refusal?.name, 'this version does not serve it').toBe('StoreUpgradeRequiredError');
      expect(pending(await upgrade(p, true)), 'the dry run lists the upgrade').toContain('legacy-runs');
      const report = await upgrade(p);
      expect(keptIn(report), 'nothing was in the tables made again').toEqual([]);
      await expectAsClean(p, `killed after ${at} renames`);
      expect((await names(p)).filter((t) => t.startsWith(KEPT) || t.startsWith(LEGACY)), 'left behind').toEqual([]);
      await opens(p);
      expect(ran(await upgrade(p))).toEqual([]);
    }
  }, T(kind, 180_000, 1_800_000));

  // ── M5
  it('M5 the cache entry and the working memory 0.18.0 wrote into the tables it made again are kept and reported, through a second kill and a second boot', async () => {
    const p = await world(kind);
    await killUpgrade(p, 9);
    const o = await old018(p);
    expect(await o.ask({ cache: 'n:x' })).toEqual({ ok: true });
    expect(await o.ask({ memory: 'resource:stray' })).toEqual({ ok: true });
    await o.end();
    const was = { cache: await texts(p, 'gnl_cache'), working_memory: await texts(p, 'gnl_working_memory') };
    expect([was.cache.length, was.working_memory.length]).toEqual([1, 1]);
    // Killed again while it takes the tables made again out of its way (each is a rename to its kept name), at the second and at the last.
    for (const at of [2, 9]) {
      await killUpgrade(p, at);
      const again = await old018(p);
      expect(again.refused).toBeUndefined();
      await again.end();
    }
    const report = await upgrade(p);
    const kept = keptIn(report);
    expect(kept.map((k) => [k.table, k.rows]).sort(), 'reported, though the call that set them aside was killed').toEqual([['gnl_cache', 1], ['gnl_working_memory', 1]]);
    for (const k of kept) expect(await texts(p, k.keptAs), k.keptAs).toEqual(was[k.table.slice(4) as keyof typeof was]);
    await expectAsClean(p, 'beside the kept tables');
    await opens(p);
  }, T(kind, 120_000, 600_000));

  const drop = (p: Place, table: string) => onRaw(p, async (raw) => { if (raw.family === 'mongo') await raw.db.collection(table).drop(); else await raw.query(`DROP TABLE ${raw.dialect.id(table)}`); });
  /** Rows copied from one table into another of the same shape, as an operator does it. */
  const copy = (p: Place, from: string, to: string, one = false) => onRaw(p, async (raw) => {
    if (raw.family === 'mongo') { const docs = await raw.db.collection(from).find({}, { promoteValues: false } as never).limit(one ? 1 : 0).toArray(); if (docs.length) await raw.db.collection(to).insertMany(docs); return; }
    await raw.query(`INSERT INTO ${raw.dialect.id(to)} SELECT * FROM ${raw.dialect.id(from)}${one ? ' LIMIT 1' : ''}`);
  });
  async function expectUnclear(p: Place, tables: string[]): Promise<void> {
    const was = await state(p);
    for (const dry of [true, false]) {
      const e = await errorOf(() => upgrade(p, dry));
      expect(e?.name, `${dry ? 'the dry run' : 'the upgrade'}: ${String(e?.stack)}`).toBe('RecreatedTablesUnclearError');
      expect([...e.tables].sort()).toEqual([...tables].sort());
      for (const t of tables) expect(e.message).toContain(`${t} beside ${t.replace('gnl_', LEGACY)}`);
      expect(e.message).toMatch(/if a backup was restored: drop every gnl_legacy018_\* table.*If 0\.18 served since: .*copy the rows to keep into its renamed table.*then drop the one under the old name/s);
      const now = await state(p);
      expect(now.rows, 'a row changed').toEqual(was.rows);
      expect(now.facts).toEqual(was.facts);
      expectSame('nothing changed', now.schema, was.schema);
    }
    expect((await errorOf(() => opens(p)))?.name).toBe('StoreUpgradeRequiredError');
  }
  const killedAndBooted = async (): Promise<{ p: Place; o: Old }> => { const p = await world(kind); await killUpgrade(p, 9); const o = await old018(p); expect(o.refused).toBeUndefined(); return { p, o }; };

  it('M5 0.18.0 served a run on the tables it made again: refused, nothing changed; the way out the message names for it finishes, and the run is in the store', async () => {
    const { p, o } = await killedAndBooted();
    expect(await o.ask({ run: 'late-run' })).toEqual({ ok: true });
    await o.end();
    await expectUnclear(p, ['gnl_runs']);
    await copy(p, 'gnl_runs', `${LEGACY}runs`);
    await drop(p, 'gnl_runs');
    expect(ran(await upgrade(p))).toContain('legacy-drop');
    await opens(p);
    const runs = (await rowsOf(p)).get('gnl_runs')!;
    expect(runs.filter((r) => r.run_id === '"late-run"' || r.run_id === `"hex:${Buffer.from('late-run').toString('hex')}"`), 'the late run').toHaveLength(1);
    expect(runs.length, 'and every run of before').toBe((await clean(kind)).rows.get('gnl_runs')!.length + 1);
    expect((await names(p)).filter((t) => t.startsWith(LEGACY) || t.startsWith(KEPT))).toEqual([]);
  }, T(kind, 120_000, 600_000));

  it('M5 a 0.18 backup restored over the killed upgrade: refused, nothing changed; its own way out ends as an uninterrupted upgrade', async () => {
    const { p, o } = await killedAndBooted();
    await o.end();
    for (const t of NINE) await copy(p, t.replace('gnl_', LEGACY), t); // the backup's rows are the renamed tables' own
    await expectUnclear(p, ['gnl_runs', 'gnl_counters']);
    for (const t of (await names(p)).filter((x) => x.startsWith(LEGACY))) await drop(p, t);
    expect(ran(await upgrade(p))).toContain('legacy-drop');
    await expectAsClean(p, 'the backup upgraded');
    await opens(p);
  }, T(kind, 120_000, 600_000));

  it('M5 a counter both tables hold: refused, nothing changed; dropping the one under the old name finishes as an uninterrupted upgrade', async () => {
    const { p, o } = await killedAndBooted();
    await o.end();
    await copy(p, `${LEGACY}counters`, 'gnl_counters', true);
    await expectUnclear(p, ['gnl_counters']);
    await drop(p, 'gnl_counters');
    expect(ran(await upgrade(p))).toContain('legacy-drop');
    await expectAsClean(p, 'after the way out');
    await opens(p);
  }, T(kind, 120_000, 600_000));
});

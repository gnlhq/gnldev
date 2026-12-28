// K-7a R3 tests: the committed 0.18.0 fixtures (fixtures/0.18.0, written by generate/0.18.0-r3.mjs) opened with the current code.
// SQLite always; Postgres with GNL_INTEGRATION=1 and GNL_PG_URL (as the other real-backend files here); MySQL with GNL_MYSQL_URL,
// MongoDB with GNL_MONGO_URL (a replica set), for the fixtures that exist on those backends (`r3-world`).
import { afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stepCountIs } from 'ai';
import * as d from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { stores, fixtureFile } from '../../generate/k7a-r3-stores.mjs';
import * as R from '../../generate/k7a-r3.mjs';

export { d, R };
export const stop = stepCountIs(4);
export const FIXTURES_018 = fileURLToPath(new URL('../../fixtures/0.18.0/', import.meta.url));
const fromDurable = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
export const PG_URL = process.env.GNL_INTEGRATION === '1' ? process.env.GNL_PG_URL : undefined;
export const MYSQL_URL = process.env.GNL_MYSQL_URL;
export const MONGO_URL = process.env.GNL_MONGO_URL;

export type Kind = 'sqlite' | 'pg' | 'mysql' | 'mongo';
export const BACKEND: Record<Kind, string> = { sqlite: 'sqlite', pg: 'postgres', mysql: 'mysql', mongo: 'mongo' };
/** The kinds this run can open; `all` adds MySQL and MongoDB (only `r3-world` exists there). */
export const kinds = (all = false): Kind[] => ['sqlite', ...(PG_URL ? ['pg' as const] : []), ...(all && MYSQL_URL ? ['mysql' as const] : []), ...(all && MONGO_URL ? ['mongo' as const] : [])];
export const notesOf = (kind: Kind): any => JSON.parse(readFileSync(join(FIXTURES_018, `notes-r3-${BACKEND[kind]}.json`), 'utf8')).notes;

export interface Store { kind: Kind; db?: string; env: { STORE: string; URL: string; DB?: string }; drop(): Promise<void> }
export const st = stores({ req: fromDurable, pgUrl: PG_URL, mysqlUrl: MYSQL_URL, mongoUrl: MONGO_URL, prefix: 'k7a_r3u' });
/**
 * A raw MySQL / MariaDB connection of a test. `timezone: 'Z'`: the store keeps its times in DATETIME columns, in UTC, and the driver
 * reads such a value in the machine's local zone unless it is told otherwise (an hour off on a machine at UTC+1).
 */
export const mysqlConnect = (url: string): Promise<any> => fromDurable('mysql2/promise').createConnection({ uri: url, timezone: 'Z' });
const opened: any[] = [];
const byStorage = new WeakMap<object, Store>();
/** Closes every storage this file opened, then drops every store. */
export async function closeAll(): Promise<void> { for (const s of opened.splice(0)) await Promise.resolve().then(() => s.close?.()).catch(() => undefined); }
afterAll(async () => { await closeAll(); await st.dropAll(); }, 120_000);

/** A store holding a committed fixture (`r3-world`, `r3-half`, `r3-sched`, `r3-cost`) as 0.18.0 left it. */
export const restore = (kind: Kind, name: string): Promise<Store> => st.restore(kind, join(FIXTURES_018, fixtureFile(kind, name)));

/** The current code's storage on a store (a new process's view). */
export async function open(s: Store): Promise<any> {
  let x: any;
  if (s.kind === 'sqlite') x = new SqliteStorage(s.env.URL);
  else if (s.kind === 'pg') x = new PostgresStorage({ connectionString: s.env.URL });
  else if (s.kind === 'mysql') x = new (await import('@gnldev/durable/mysql')).MysqlStorage({ connectionString: s.env.URL });
  else x = new (await import('@gnldev/durable/mongo')).MongoStorage({ connectionString: s.env.URL, database: s.env.DB! });
  opened.push(x);
  byStorage.set(x, s);
  return x;
}
export const rootOf = (s: any): any => d.toJournal(s.runs);

/** The steps up to and including `legacy-tombstones` (the tombstone conversion alone: a step needs the steps before it done). */
export const TOMBSTONE_STEPS = ['legacy-rename', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones'] as const;

/**
 * Every row of 0.18's run journal (key → JSON of the value, read from the raw table: today's storage has no key reads), and
 * the tombstone pointer 0.18 kept in `gnl_meta`. Read on a raw connection of the store's own URL. After the upgrade 0.18's
 * tables are gone (renamed, then dropped): the rows are empty and the marker is undefined.
 */
export async function dump(s: any): Promise<{ rows: Record<string, string>; marker: string | undefined }> {
  const store = byStorage.get(s);
  if (!store) throw new Error('dump: the storage was not opened by this file\'s `open`');
  const rows: Record<string, string> = {};
  let marker: string | undefined;
  const valueOf = (text: string): string => JSON.stringify((JSON.parse(text) as { json?: unknown }).json);
  // MySQL and MariaDB keep text in VARBINARY/LONGBLOB columns, and the driver hands those back as Buffers: text, not hex.
  const text = (v: unknown): string => (v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v));
  const present = (e: unknown): boolean => !/no such table|does not exist|doesn't exist|ns not found/i.test(String((e as Error)?.message ?? e));
  if (store.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(store.env.URL);
    try {
      for (const r of db.prepare('SELECT key, value FROM gnl_run_journal ORDER BY key').all() as Array<{ key: string; value: string }>) rows[r.key] = valueOf(r.value);
      marker = (db.prepare("SELECT v FROM gnl_meta WHERE k = 'run_tombstones_current'").get() as { v: string } | undefined)?.v;
    } catch (e) { if (present(e)) throw e; } finally { db.close(); }
  } else if (store.kind === 'pg') {
    const c = new (fromDurable('pg').Client)({ connectionString: store.env.URL }); await c.connect();
    try {
      for (const r of (await c.query('SELECT key, value FROM gnl_run_journal ORDER BY key')).rows) rows[r.key] = valueOf(r.value);
      marker = (await c.query("SELECT v FROM gnl_meta WHERE k = 'run_tombstones_current'")).rows[0]?.v;
    } catch (e) { if (present(e)) throw e; } finally { await c.end(); }
  } else if (store.kind === 'mysql') {
    const c = await mysqlConnect(store.env.URL);
    try {
      for (const r of (await c.query('SELECT `key` AS k, value FROM gnl_run_journal ORDER BY `key`'))[0] as Array<{ k: string; value: string }>) rows[text(r.k)] = valueOf(text(r.value));
      const m = ((await c.query("SELECT v FROM gnl_meta WHERE k = 'run_tombstones_current'"))[0] as Array<{ v: unknown }>)[0]?.v;
      marker = m === undefined || m === null ? undefined : text(m);
    } catch (e) { if (present(e)) throw e; } finally { await c.end(); }
  } else {
    const c = new (fromDurable('mongodb').MongoClient)(store.env.URL);
    try {
      const db = c.db(store.env.DB!);
      // 0.18's MongoDB store keeps a journal record's value in the field `v` (mongo-storage.js `journalDoc`: { _id, run, kind, suspended, v, ts, owner, orec, ord }),
      // not in `value` as its SQL tables do. A document with no text there is a record read wrong, never one to skip.
      for (const r of await db.collection('gnl_run_journal').find({}).sort({ _id: 1 }).toArray()) {
        if (typeof r.v !== 'string') throw new Error(`dump: the journal document ${String(r._id)} has no text in \`v\` (fields: ${Object.keys(r).join(', ')})`);
        rows[String(r._id)] = valueOf(r.v);
      }
      marker = (await db.collection('gnl_meta').findOne({ _id: 'run_tombstones_current' as never }))?.v;
    } finally { await c.close(); }
  }
  return { rows, marker };
}
/** `gnl upgrade` (`storage.upgrade()`), or the tombstone conversion alone by its steps (`--only`, with the steps it needs before it). */
export const upgrade = (s: any, only = false): Promise<any> => s.upgrade(only ? { only: [...TOMBSTONE_STEPS] } : undefined);

export type Answer = { outcome: string; effects: number; exactKey?: boolean };
/**
 * R-C8: what the current code must answer for an id, given what 0.18 answered. 0.18 ran it → the same answer (ran / asked, the same
 * side effects); 0.18 refused it and the key `<id>:swept` existed (a tombstone) → RunSweptError, no side effect; 0.18 refused it
 * otherwise → the error 0.18 gave, no side effect. Returns the mismatches, as text.
 */
export function mismatches(v018: Record<string, Answer>, now: Record<string, Answer>, which: 'ran' | 'tombstone' | 'other'): string[] {
  const ran = (o: string) => o === 'ran' || o === 'asked';
  return Object.entries(v018)
    .filter(([, a]) => (which === 'ran' ? ran(a.outcome) : which === 'tombstone' ? !ran(a.outcome) && a.exactKey : !ran(a.outcome) && !a.exactKey))
    .filter(([t, a]) => {
      const x = now[t]!;
      if (which === 'ran') return x.outcome !== a.outcome || x.effects !== a.effects;
      if (which === 'tombstone') return x.outcome !== 'RunSweptError' || x.effects !== 0;
      return x.outcome !== a.outcome || x.effects !== 0;
    })
    .map(([t, a]) => `${t}: 0.18 ${a.outcome}+${a.effects}${a.exactKey ? ' (tombstone)' : ''}, now ${now[t]!.outcome}+${now[t]!.effects}`);
}

// ── the store's rows (the upgrade moves 0.18's records into them; 0.18's journal rows it moved are deleted) ──────────────────

/**
 * One row as the MySQL driver returns it: every VARBINARY / BLOB value is a Buffer, though MySQL and MariaDB store the store's
 * ids, kinds and texts that way. A column the schema declares fixed `BINARY(n)` (a digest, an HMAC) is binary: hex, as on the
 * other engines. Every other Buffer is text (UTF-8, strict: a value that is not valid UTF-8 throws, it is never guessed).
 * `binaryColumns` comes from the column's declared type (`information_schema`), not from what the bytes look like.
 */
export function mysqlRow(row: Record<string, unknown>, binaryColumns: ReadonlySet<string>): Record<string, unknown> {
  const strict = new TextDecoder('utf-8', { fatal: true });
  return Object.fromEntries(Object.entries(row).map(([k, v]) => {
    if (typeof v === 'bigint') return [k, Number(v)];
    if (!(v instanceof Uint8Array)) return [k, v];
    return [k, binaryColumns.has(k) ? Buffer.from(v).toString('hex') : strict.decode(v)];
  }));
}

/** Raw rows of one of the store's tables (`gnl_<short>`; MongoDB: the collection), binary columns as hex (MySQL: by declared type, see `mysqlRow`). */
export async function storeRows(store: Store, short: string): Promise<Array<Record<string, unknown>>> {
  try { return await storeRowsOrThrow(store, short); } catch (e) {
    // A store the upgrade has not created yet has no such table: no rows.
    if (/no such table|does not exist|doesn't exist/i.test(String((e as Error)?.message ?? e))) return [];
    throw e;
  }
}
async function storeRowsOrThrow(store: Store, short: string): Promise<Array<Record<string, unknown>>> {
  const hex = (v: unknown): unknown => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v && typeof v === 'object' && (v as any)._bsontype === 'Binary' ? Buffer.from((v as any).buffer).toString('hex') : typeof v === 'bigint' ? Number(v) : v);
  const norm = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, hex(v)]));
  if (store.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(store.env.URL);
    try { return (db.prepare(`SELECT * FROM gnl_${short}`).all() as Array<Record<string, unknown>>).map(norm); } finally { db.close(); }
  }
  if (store.kind === 'pg') {
    const c = new (fromDurable('pg').Client)({ connectionString: store.env.URL }); await c.connect();
    try { return (await c.query(`SELECT * FROM gnl_${short}`)).rows.map(norm); } finally { await c.end(); }
  }
  if (store.kind === 'mysql') {
    const c = await mysqlConnect(store.env.URL);
    try {
      const rows = (await c.query(`SELECT * FROM gnl_${short}`))[0] as Array<Record<string, unknown>>;
      const typed = (await c.query("SELECT column_name AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND data_type = 'binary'", [`gnl_${short}`]))[0] as Array<{ n: unknown }>;
      const binary = new Set(typed.map((x) => (x.n instanceof Uint8Array ? Buffer.from(x.n).toString('utf8') : String(x.n))));
      return rows.map((r) => mysqlRow(r, binary));
    } finally { await c.end(); }
  }
  const c = new (fromDurable('mongodb').MongoClient)(store.env.URL);
  try { return (await c.db(store.env.DB!).collection(`gnl_${short}`).find({}).toArray()).map((r: any) => norm(r)); } finally { await c.close(); }
}

/** The `<scope>` of a 0.18 root key: `org:<o>:<rest>` → [o, rest]; else ['', key]. */
export function scopeOfKey(key: string): [string, string] {
  const m = /^org:([^:]+):(.*)$/s.exec(key);
  return m ? [m[1]!, m[2]!] : ['', key];
}

/**
 * The store's tombstone row a 0.18 `<id>:swept` key must become (CHANGELOG "Every swept run now leaves a tombstone"; the step
 * `legacy-tombstones`: the plain sha256 of the id, kind `swept`, its `at` as 0.18 wrote it, else the journal row's time).
 * Returns, per key, what is missing or different in `rows` (the store's `run_tombstones` rows from `storeRows`).
 */
export function tombstoneMismatches(sweptKeys: Record<string, string>, rows: Array<Record<string, unknown>>): string[] {
  const { createHash } = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto');
  const byKey = new Map(rows.map((r) => [`${r.org_id}/${r.run_digest}`, r]));
  const out: string[] = [];
  for (const [key, text] of Object.entries(sweptKeys)) {
    const [org, rest] = scopeOfKey(key);
    const id = rest.slice(0, -':swept'.length);
    const row = byKey.get(`${org}/${createHash('sha256').update(id, 'utf8').digest('hex')}`);
    if (!row) { out.push(`${key}: no tombstone row`); continue; }
    const v = JSON.parse(text) as { at?: unknown };
    if (row.kind !== 'swept' && row.kind !== 'erased') out.push(`${key}: kind ${String(row.kind)}`);
    if (typeof v.at === 'number' && Number(row.at instanceof Date ? row.at.getTime() : row.at) !== v.at) out.push(`${key}: at ${String(row.at)}, 0.18 wrote ${v.at}`);
  }
  return out;
}

/** The store a storage of this file's `open` is on. */
export const storeOf = (s: any): Store => { const x = byStorage.get(s); if (!x) throw new Error('storeOf: not opened by `open`'); return x; };

/** The key a table has in `wholeStore`: Postgres names it with its schema. */
export const wholeStoreName = (kind: Kind, table: string): string => (kind === 'pg' ? `public.${table}` : table);

/** MongoDB: every index of every collection, `<collection>.<index>` (elsewhere none: a table's indexes are not listed). */
export async function mongoIndexes(store: Store): Promise<string[]> {
  if (store.kind !== 'mongo') return [];
  const c = new (fromDurable('mongodb').MongoClient)(store.env.URL);
  try {
    const db = c.db(store.env.DB!);
    const out: string[] = [];
    for (const { name } of await db.listCollections().toArray()) for (const i of await db.collection(name).listIndexes().toArray()) out.push(`${name}.${i.name}`);
    return out.sort();
  } finally { await c.close(); }
}

/** Every row of every table of the store (MongoDB: every collection), as one comparable text: what an older process must not change. */
export async function wholeStore(store: Store): Promise<string> {
  const text = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x instanceof Uint8Array ? Buffer.from(x).toString('hex') : x && typeof x === 'object' && (x as any).type === 'Buffer' && Array.isArray((x as any).data) ? Buffer.from((x as any).data).toString('hex') : x));
  const sorted = (rows: unknown[]) => rows.map((r) => text(r)).sort();
  const out: Record<string, string[]> = {};
  if (store.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(store.env.URL);
    try {
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>) {
        const q = db.prepare(`SELECT * FROM "${name}"`); q.setReadBigInts(true); out[name] = sorted(q.all());
      }
    } finally { db.close(); }
  } else if (store.kind === 'pg') {
    const c = new (fromDurable('pg').Client)({ connectionString: store.env.URL }); await c.connect();
    try {
      const ts = (await c.query("SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1")).rows;
      for (const { t } of ts) out[t] = sorted((await c.query(`SELECT * FROM ${t.split('.').map((x: string) => `"${x}"`).join('.')}`)).rows);
    } finally { await c.end(); }
  } else if (store.kind === 'mysql') {
    const c = await mysqlConnect(store.env.URL);
    try {
      const ts = (await c.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = \'BASE TABLE\' ORDER BY 1'))[0] as Array<{ t: string }>;
      for (const { t } of ts) out[t] = sorted((await c.query(`SELECT * FROM \`${t}\``))[0] as unknown[]);
    } finally { await c.end(); }
  } else {
    const c = new (fromDurable('mongodb').MongoClient)(store.env.URL);
    try {
      const db = c.db(store.env.DB!);
      for (const { name } of (await db.listCollections().toArray()).sort((a: any, b: any) => (a.name < b.name ? -1 : 1))) out[name] = sorted(await db.collection(name).find({}).toArray());
    } finally { await c.close(); }
  }
  return JSON.stringify(out);
}

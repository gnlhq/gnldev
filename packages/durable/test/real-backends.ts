// The MySQL-family servers a test runs on, from the environment: GNL_MYSQL_URL (MySQL 8.4+) and
// GNL_MARIADB_URL (MariaDB 11+), each `mysql://user:password@localhost:port/database` naming a user that may
// create databases. Every store opened here gets a database of its own (`gnl_t_<run>_<file>_<n>`), dropped
// when the importing file ends (below: THE DATABASES A FILE MADE, AND THEIR END). Nothing is listed when
// neither variable is set.
//
// GNL_MONGO_URL names a MongoDB replica set (`mongodb://user:password@localhost:port/gnl?replicaSet=…` or
// `…?directConnection=true` for one local node) and a user that may create databases and users; each
// store opened on it gets a database of its own the same way. GNL_MONGO_STANDALONE_URL names a server
// that is NOT a replica set — what MongoStorage must refuse.
import { afterAll, inject } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';

type Admin = { query(sql: string, params?: unknown[]): Promise<unknown>; end(): Promise<void> };
const mysql = () => createRequire(import.meta.url)('mysql2/promise') as { createConnection(uri: string): Promise<Admin> };
type MongoAdmin = { db(name: string): { dropDatabase(): Promise<unknown>; command(c: object): Promise<any> }; close(): Promise<void> };
const mongo = () => createRequire(import.meta.url)('mongodb') as { MongoClient: new (url: string) => MongoAdmin };
const pgDriver = () => createRequire(import.meta.url)('pg') as { Client: new (c: { connectionString: string }) => any };

export const MYSQL_SERVERS: Array<{ name: string; url: string }> = [
  ...(process.env.GNL_MYSQL_URL ? [{ name: 'MySQL', url: process.env.GNL_MYSQL_URL }] : []),
  ...(process.env.GNL_MARIADB_URL ? [{ name: 'MariaDB', url: process.env.GNL_MARIADB_URL }] : []),
];

export const MONGO_URL = process.env.GNL_MONGO_URL;
export const MONGO_STANDALONE_URL = process.env.GNL_MONGO_STANDALONE_URL;

// THE DATABASES A FILE MADE, AND THEIR END. Every database this module (or the store harness) creates is named
// `gnl_t_<run>_<file>_<n>`: `<run>` is the test run's tag (test/test-databases.global.ts provides it; a process
// started without that global setup gets one of its own), `<file>` is this module instance's, and there is one
// module instance per test file (vitest isolates files). When the file ends, ONE hook drops every one of them:
// one admin connection per server, every drop attempted even when another fails, a blocked MySQL drop failing
// after its lock wait instead of hanging the hook. Then it LISTS the server's databases with the file's prefix,
// and any that is still there fails the file, by name. So no database a file created outlives the file without
// a red test saying so; and the run's global teardown lists the run's prefix once more (a file whose worker
// died never ran its hook).
const RUN_TAG = (() => {
  try {
    const t = inject('gnlTestRunTag' as never) as unknown;
    if (typeof t === 'string' && /^[a-z0-9]{1,16}$/.test(t)) return t;
  } catch { /* outside a run's worker: a tag of its own */ }
  return randomBytes(5).toString('hex');
})();
const FILE_TAG = randomBytes(4).toString('hex');
/** The prefix of every database this file creates, on any server. */
export const TEST_DATABASE_PREFIX = `gnl_t_${RUN_TAG}_${FILE_TAG}_`;

let n = 0;
const nextName = () => `${TEST_DATABASE_PREFIX}${n++}`;

export type ServerEngine = 'mysql' | 'mongodb' | 'postgres';
/** Per server (engine and admin URL), the databases made on it. */
const made = new Map<string, { engine: ServerEngine; url: string; dbs: string[] }>();
const before: Array<() => Promise<void>> = [];
function remember(engine: ServerEngine, url: string, db: string): void {
  const k = `${engine} ${url}`;
  let m = made.get(k);
  if (!m) made.set(k, (m = { engine, url, dbs: [] }));
  m.dbs.push(db);
}

/** A database a test caused beside the ones it made: dropped with the file's. */
export function alsoDropDatabase(engine: 'mysql' | 'mongodb', adminUrl: string, db: string): void {
  remember(engine, adminUrl, db);
}

/** Runs `fn` at the file's end before its databases are dropped (the store harness closes its stores here). */
export function beforeDatabasesDrop(fn: () => Promise<void>): void {
  before.push(fn);
}

/** `fn` over `items`, a bounded number at once; every item is attempted, the errors returned. */
async function eachBounded<T>(items: readonly T[], fn: (x: T) => Promise<void>, width = 8): Promise<unknown[]> {
  const errors: unknown[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (i < items.length) {
      const x = items[i++]!;
      try { await fn(x); } catch (e) { errors.push(e); }
    }
  }));
  return errors;
}

/** Drops `dbs` on one server, then lists the databases whose name starts with `prefix` that are still there. */
export async function dropAndList(engine: ServerEngine, url: string, given: readonly string[], prefix: string): Promise<{ left: string[]; errors: unknown[] }> {
  // The store lives in the database itself (B18), so there is no sibling database to drop with it.
  const dbs = given;
  if (engine === 'mysql') {
    const a = await mysql().createConnection(url);
    try {
      // A drop that waits on a lock held by a store left open fails after 10 s (reported), never hangs the hook.
      await a.query('SET SESSION lock_wait_timeout = 10');
      const errors: unknown[] = [];
      for (const db of dbs) { try { await a.query(`DROP DATABASE IF EXISTS \`${db}\``); } catch (e) { errors.push(e); } }
      const [rows] = (await a.query('SELECT SCHEMA_NAME AS n FROM information_schema.SCHEMATA')) as [Array<{ n: string }>];
      return { left: rows.map((r) => r.n).filter((x) => x.startsWith(prefix)), errors };
    } finally { await a.end(); }
  }
  if (engine === 'mongodb') {
    const c = new (mongo().MongoClient)(url);
    try {
      const errors = await eachBounded(dbs, async (db) => { await c.db(db).dropDatabase(); });
      const list = (await c.db('admin').command({ listDatabases: 1, nameOnly: true })) as { databases: Array<{ name: string }> };
      return { left: list.databases.map((d) => d.name).filter((x) => x.startsWith(prefix)), errors };
    } finally { await c.close(); }
  }
  const { Client } = pgDriver();
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const errors: unknown[] = [];
    for (const db of dbs) { try { await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`); } catch (e) { errors.push(e); } }
    const r = await c.query('SELECT datname AS n FROM pg_database');
    return { left: (r.rows as Array<{ n: string }>).map((x) => x.n).filter((x) => x.startsWith(prefix)), errors };
  } finally { await c.end(); }
}

/**
 * One of the file's databases dropped before the file ends, by the URL a test was given for it: for a file that makes
 * hundreds, each with every table of a store (a MongoDB server holds each collection's and index's file open). A drop that
 * fails leaves it on the list, so the file's end drops it, or names it. A URL of none of them (a SQLite path) does nothing.
 */
export async function dropDatabaseNow(storeUrl: string): Promise<void> {
  const db = URL.canParse(storeUrl) ? new URL(storeUrl).pathname.slice(1) : '';
  for (const m of made.values()) {
    if (!m.dbs.includes(db)) continue;
    const { left, errors } = await dropAndList(m.engine, m.url, [db], db);
    if (errors.length || left.includes(db)) throw new Error(`@gnldev/durable tests: ${db} was not dropped: ${errors.map(String).join('; ')}`);
    m.dbs.splice(m.dbs.indexOf(db), 1);
  }
}

/** The file's end: what must run first, then every database dropped, then the check that none of them is left. */
async function dropThisFilesDatabases(): Promise<void> {
  const problems: string[] = [];
  for (const fn of before.splice(0)) await fn().catch((e) => { problems.push(`before the drop: ${String(e)}`); });
  for (const m of [...made.values()]) {
    const dbs = m.dbs.splice(0);
    try {
      const { left, errors } = await dropAndList(m.engine, m.url, dbs, TEST_DATABASE_PREFIX);
      for (const e of errors) problems.push(`${m.engine}: a drop failed: ${String(e)}`);
      if (left.length) problems.push(`${m.engine}: ${left.length} database(s) of this file are still there: ${left.slice(0, 10).join(', ')}`);
    } catch (e) {
      problems.push(`${m.engine}: the cleanup could not run (${String(e)}); its databases: ${dbs.slice(0, 10).join(', ')}`);
    }
  }
  if (problems.length) throw new Error(`@gnldev/durable tests: this file's test databases were not all dropped:\n${problems.join('\n')}`);
}

// Registered at the importing file's collection, so the hook is that file's; its time limit is the drops' own.
afterAll(dropThisFilesDatabases, 300_000);

/** A fresh, empty database on `url`'s server, its URL returned; dropped when the importing file ends. */
export async function freshDatabase(url: string): Promise<string> {
  const db = nextName();
  remember('mysql', url, db);
  const admin = await mysql().createConnection(url);
  try { await admin.query(`CREATE DATABASE \`${db}\``); } finally { await admin.end(); }
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/** A fresh Postgres database (a real database, not a schema) on `url`'s server; dropped when the importing file ends. */
export async function freshPostgresDatabase(url: string): Promise<string> {
  const db = nextName();
  remember('postgres', url, db);
  const { Client } = pgDriver();
  const c = new Client({ connectionString: url });
  await c.connect();
  try { await c.query(`CREATE DATABASE "${db}"`); } finally { await c.end(); }
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/**
 * `[name, make]` for each configured server, `make` opening a MysqlStorage on a fresh database — the
 * shape every backend list in this suite has; spread it into one.
 */
export function mysqlStores(label = '', extra: Omit<ConstructorParameters<typeof MysqlStorage>[0] & object, 'connectionString'> = {}): Array<[string, () => Promise<MysqlStorage>]> {
  return MYSQL_SERVERS.map(({ name, url }) => [`${name}${label}`, async () => new MysqlStorage({ connectionString: await freshDatabase(url), ...extra })]);
}

/** `url` naming database `db` instead of its own. */
export function mongoUrlFor(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/** A fresh database name on the MongoDB server, its URL returned; dropped when the importing file ends. */
export function freshMongoDatabase(url = MONGO_URL!): string {
  const db = nextName();
  remember('mongodb', url, db);
  return mongoUrlFor(url, db);
}

/** `[name, make]` for the MongoDB server when GNL_MONGO_URL is set (see `mysqlStores`). */
export function mongoStores(label = '', extra: Omit<ConstructorParameters<typeof MongoStorage>[0], 'connectionString'> = {}): Array<[string, () => Promise<MongoStorage>]> {
  return MONGO_URL ? [[`MongoDB${label}`, async () => new MongoStorage({ connectionString: freshMongoDatabase(), ...extra })]] : [];
}

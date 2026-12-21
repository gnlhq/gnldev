// A part's store, opened from its location alone, and its database read back WITHOUT the store (two-part test).
//
// The dump goes straight to the database with the driver (node:sqlite, pg, mysql2, mongodb): every table/collection,
// every row. It does not ask the store what it holds, so a row the store would not show (another part's, a stray)
// is still seen. Binary values are read as latin1 text, so a canary written into a binary column is still found.
//
// Server databases: GNL_2P_<KIND>_P1 / _P2 name two SEPARATE servers, GNL_2P_<KIND>_SAME_P1 / _SAME_P2 one server
// reached twice (two databases on it). Each is an admin URL of a user that may create databases; every database
// this file makes is `gnl_2p_<tag>_<n>`, dropped when the file ends (a drop that fails fails the file).
import { afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Location, StoreKind } from './open.js';
export { openStore, type Location, type StoreKind } from './open.js';

const durableRequire = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable/package.json'));
const pg = () => durableRequire('pg') as { Client: new (c: { connectionString: string }) => any };
const mysql = () => durableRequire('mysql2/promise') as { createConnection(uri: string): Promise<any> };
const mongo = () => durableRequire('mongodb') as { MongoClient: new (url: string) => any };

// ── the server cells ───────────────────────────────────────────────────────────────────────────
export type ServerKind = Exclude<StoreKind, 'in-memory' | 'sqlite'>;
const ENV: Record<ServerKind, string> = { postgres: 'PG', mysql: 'MYSQL', mariadb: 'MARIADB', mongodb: 'MONGO' };
/** The two admin URLs of a server cell, or undefined when its env is not set (the cell skips). */
export function serverPair(kind: ServerKind, same: boolean): { p1: string; p2: string } | undefined {
  const base = `GNL_2P_${ENV[kind]}${same ? '_SAME' : ''}`;
  const p1 = process.env[`${base}_P1`];
  const p2 = process.env[`${base}_P2`];
  return p1 && p2 ? { p1, p2 } : undefined;
}

const TAG = randomBytes(4).toString('hex');
let n = 0;
const made: Array<{ kind: ServerKind; admin: string; db: string }> = [];
const urlFor = (admin: string, db: string) => { const u = new URL(admin); u.pathname = `/${db}`; return u.toString(); };

/** A fresh database on `admin`'s server for one part; its URL. Dropped when the file ends. */
export async function freshDatabase(kind: ServerKind, admin: string): Promise<string> {
  const db = `gnl_2p_${TAG}_${n++}`;
  made.push({ kind, admin, db });
  if (kind === 'postgres') {
    const c = new (pg().Client)({ connectionString: admin }); await c.connect();
    try { await c.query(`CREATE DATABASE "${db}"`); } finally { await c.end(); }
  } else if (kind === 'mysql' || kind === 'mariadb') {
    const c = await mysql().createConnection(admin);
    try { await c.query(`CREATE DATABASE \`${db}\``); } finally { await c.end(); }
  }
  return urlFor(admin, db);
}

afterAll(async () => {
  const problems: string[] = [];
  for (const { kind, admin, db } of made.splice(0)) {
    try {
      if (kind === 'postgres') {
        const c = new (pg().Client)({ connectionString: admin }); await c.connect();
        try { await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`); } finally { await c.end(); }
      } else if (kind === 'mysql' || kind === 'mariadb') {
        const c = await mysql().createConnection(admin);
        try { await c.query(`DROP DATABASE IF EXISTS \`${db}\``); } finally { await c.end(); }
      } else {
        const c = new (mongo().MongoClient)(admin);
        try { await c.db(db).dropDatabase(); } finally { await c.close(); }
      }
    } catch (e) { problems.push(`${kind} ${db}: ${String(e)}`); }
  }
  if (problems.length) throw new Error(`two-part: databases not dropped:\n${problems.join('\n')}`);
}, 120_000);

// ── the dump ───────────────────────────────────────────────────────────────────────────────────
/** One row of a database: `table#n` and the row as text. */
export type Row = [where: string, text: string];

/** Binary as latin1 text, bigint and dates as strings, Mongo's binary and ids as text: a canary in any of them is found. */
function plain(v: any): any {
  if (v === null || v === undefined) return v;
  if (typeof v === 'bigint') return String(v);
  if (v instanceof Uint8Array) return Buffer.from(v).toString('latin1');
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if (v._bsontype === 'Binary') return Buffer.from(v.buffer ?? v.value(true)).toString('latin1');
    if (v._bsontype) return String(v);
    if (Array.isArray(v)) return v.map(plain);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}
const asText = (row: unknown) => JSON.stringify(plain(row));

/** Every row of every table of one SQLite database file. */
export function dumpSqliteFile(path: string): Row[] {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    const out: Row[] = [];
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>) {
      const st = db.prepare(`SELECT * FROM "${name}"`);
      st.setReadBigInts(true); // 64-bit values (hashes, ids) as they are
      (st.all() as unknown[]).forEach((row, i) => out.push([`${name}#${i}`, asText(row)]));
    }
    return out;
  } finally { db.close(); }
}

/**
 * Everything in a part's directory (a part's SQLite location is a file in a directory of its own): every row of every
 * SQLite database file, and every other entry (the store's process-liveness directory, `.<n>.gnl-procs`) by its name
 * and, for a file, its bytes as latin1 text.
 */
export function dumpSqliteDir(dir: string, under = ''): Row[] {
  return readdirSync(dir).filter((f) => !/-(wal|shm|journal)$/.test(f)).flatMap((f): Row[] => {
    const path = join(dir, f);
    const name = `${under}${f}`;
    if (statSync(path).isDirectory()) return [[`${name}/`, f], ...dumpSqliteDir(path, `${name}/`)];
    const bytes = readFileSync(path);
    if (bytes.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') return [[name, `${f} ${bytes.toString('latin1')}`]];
    // A database its holder keeps locked (a live process's liveness file in `.gnl-procs`) is read as its raw bytes.
    try { return dumpSqliteFile(path).map(([w, t]): Row => [`${name}:${w}`, t]); }
    catch (e) { if (!/locked/.test(String(e))) throw e; return [[`${name} (locked, raw)`, bytes.toString('latin1')]]; }
  });
}

/** Every row of every table of an in-memory store (its database is the process's: read through the store's engine). */
export async function dumpInMemory(storage: unknown): Promise<Row[]> {
  const { scopeOf } = await import('../../../durable/dist/store-scope.js' as string);
  const { engineOf } = await import('../../../durable/dist/store/port.js' as string);
  const s: any = await scopeOf((storage as any).runs, 'two-part dump');
  const e: any = engineOf(s.store);
  const out: Row[] = [];
  for (const r of (await e.query("SELECT name FROM sqlite_master WHERE type='table'", [])).rows as any[]) {
    ((await e.query(`SELECT * FROM "${r.name}"`, [])).rows as unknown[]).forEach((row, i) => out.push([`${r.name}#${i}`, asText(row)]));
  }
  return out;
}

/** Every row of every table/collection of a server database named by `url`. */
export async function dumpServer(kind: ServerKind, url: string): Promise<Row[]> {
  const out: Row[] = [];
  if (kind === 'postgres') {
    const c = new (pg().Client)({ connectionString: url }); await c.connect();
    try {
      const t = await c.query("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'");
      for (const { n: name } of t.rows) (await c.query(`SELECT * FROM "${name}"`)).rows.forEach((row: unknown, i: number) => out.push([`${name}#${i}`, asText(row)]));
    } finally { await c.end(); }
  } else if (kind === 'mysql' || kind === 'mariadb') {
    const c = await mysql().createConnection(url);
    try {
      const [t] = await c.query("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'");
      for (const r of t as any[]) {
        const name = String(r.n ?? r.N ?? r.TABLE_NAME);
        const [rows] = await c.query(`SELECT * FROM \`${name}\``);
        (rows as unknown[]).forEach((row, i) => out.push([`${name}#${i}`, asText(row)]));
      }
    } finally { await c.end(); }
  } else {
    const c = new (mongo().MongoClient)(url);
    try {
      const db = c.db();
      for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
        (await db.collection(name).find({}).toArray()).forEach((doc: unknown, i: number) => out.push([`${name}#${i}`, asText(doc)]));
      }
    } finally { await c.close(); }
  }
  return out;
}

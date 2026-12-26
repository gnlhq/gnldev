// The SQLite dialect and connection of the store layer (`node:sqlite`, loaded as today's SqliteStorage loads
// it). One connection per store; its statements run one transaction at a time in this process (a queue),
// and across processes every write transaction is `BEGIN IMMEDIATE`: the file's write lock is taken at the
// start, so no read-to-write upgrade can meet another writer, and the connection's busy wait absorbs a
// short-held lock before SQLITE_BUSY reaches the retry.
//
// Times are INTEGER milliseconds (§1 THE TIME TYPE), read and bound as the integer; every integer is read
// as a bigint (no 64-bit value is cut to a double) and narrowed by the readers.
import { resolve } from 'node:path';
import { requireNodeSqlite } from '../../node-sqlite.js';
import { requireOptionalPeer } from '../../optional-peer.js';
import { StoreContendedError, StoreServerError } from '../errors.js';
import { LockLog, type LockRecorder } from '../lock-record.js';
import { exactRaw, exactTime, type ExactTime } from '../time.js';
import { runTransaction, TX_RETRY, type RetryReason, type TxOptions } from '../transaction.js';
import { moneyToNano, nanoToMoney, type Money } from '../values.js';
import { bigIntOf, bufferOf, intOf, shortName, type QueryResult, type SqlDialect, type SqlEngine, type SqlQuery, type SqlTx } from './dialect.js';

// node:sqlite stamps `errcode`; the libSQL driver (LibsqlStorage) stamps the same number as `rawCode`.
const errcode = (e: unknown): number | undefined => {
  const err = e as { errcode?: unknown; rawCode?: unknown } | null;
  if (typeof err?.errcode === 'number') return err.errcode;
  return typeof err?.rawCode === 'number' ? err.rawCode : undefined;
};
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

export const sqliteDialect: SqlDialect = {
  name: 'sqlite',
  family: 'sqlite',
  id: (n) => `"${n.replace(/"/g, '""')}"`,
  table: (s) => `"gnl_${s}"`,
  storeNow: `CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`,
  plusMs: (t, ms) => `(${t} + (${ms}))`,
  exactTimeRead: (c) => c,
  exactTimeBind: (p) => p,
  moneyBind: (p) => p,
  lockSuffix: () => '',
  firstWins: 'on-conflict',
  classify(e): RetryReason | undefined {
    const c = errcode(e);
    if (c === undefined) return undefined;
    // Only a busy file: under BEGIN IMMEDIATE one writer holds the file, so a duplicate key is never a race here.
    return (c & 0xff) === SQLITE_BUSY || (c & 0xff) === SQLITE_LOCKED ? 'busy' : undefined;
  },
  isDuplicateKey: (e) => errcode(e) === SQLITE_CONSTRAINT_PRIMARYKEY || errcode(e) === SQLITE_CONSTRAINT_UNIQUE,
  jsonRead: (c, q) => (q ? `${q}."${c}" AS "${c}"` : `"${c}"`),
  boolParam: (p) => p,
  bindBool: (b) => (b ? 1n : 0n),
  bindInt: (n) => BigInt(n),
  bindBytes: (b) => bufferOf(b),
  bindMoney: (m) => moneyToNano(m),
  bindTime: (t) => exactRaw(t, 'sqlite'),
  readText: (v) => (v === null || v === undefined ? null : String(v)),
  readBytes: bufferOf,
  readInt: intOf,
  readBigInt: bigIntOf,
  readBool: (v) => (v === null || v === undefined ? null : BigInt(v as bigint) !== 0n),
  readMoney: (v) => (v === null || v === undefined ? null : nanoToMoney(bigIntOf(v)!)),
  readTime(v): ExactTime | null {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'bigint' && !(typeof v === 'number' && Number.isSafeInteger(v))) throw new TypeError(`@gnldev/durable: a SQLite time is INTEGER milliseconds, got ${String(v)}`);
    return exactTime('sqlite', BigInt(v));
  },
};

interface Stmt { all(...p: unknown[]): Record<string, unknown>[]; run(...p: unknown[]): { changes: number | bigint }; setReadBigInts(on: boolean): void }
interface Db { exec(sql: string): void; prepare(sql: string): Stmt; close(): void }

const READS = /^\s*(SELECT|WITH|PRAGMA|VALUES)\b/i;
/** `$n` as `?n`, and values in the forms node:sqlite binds (a whole number as an INTEGER, never a REAL). */
function bindParams(sql: string, params: readonly unknown[] = []): [string, unknown[]] {
  const text = sql.replace(/\$(\d+)/g, '?$1');
  const values = params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1n : 0n) : typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : v));
  return [text, values];
}
function run(db: Db, sql: string, params?: readonly unknown[]): QueryResult {
  const [text, values] = bindParams(sql, params);
  const stmt = db.prepare(text);
  stmt.setReadBigInts(true);
  if (READS.test(text) || /\bRETURNING\b/i.test(text)) {
    const rows = stmt.all(...values);
    return { rows, rowCount: rows.length };
  }
  return { rows: [], rowCount: Number(stmt.run(...values).changes) };
}

/** STRICT tables (the schema's) need SQLite 3.37 or later. */
export function checkSqliteVersion(version: string): void {
  const [a, b] = version.split('.').map(Number) as [number, number];
  if (!(a > 3 || (a === 3 && b >= 37))) throw new StoreServerError(`this SQLite is ${version}; the store needs SQLite 3.37 or later (STRICT tables).`);
}

export const BUSY_TIMEOUT_MS = 5_000;

const fileQueues = new Map<string, { tail: Promise<unknown> }>();
function queueOf(path: string): { tail: Promise<unknown> } {
  let q = fileQueues.get(path);
  if (!q) { q = { tail: Promise.resolve() }; fileQueues.set(path, q); }
  return q;
}

/**
 * THE FILE'S WAL MODE. It is the file's own, set once by the first opener and kept in the file. SQLite does not
 * wait for the switch (the busy handler is not asked): an opener of a FRESH file that another opener holds gets
 * SQLITE_BUSY at once (measured: openers of one fresh file started together were refused "database is locked").
 * So the mode is read first, and a file already in WAL is left as it is; a refused switch changed nothing and is
 * asked again, within the store's transaction bound (TX_RETRY), after which the store is refused as contended.
 */
async function walMode(db: Db): Promise<void> {
  const t0 = performance.now();
  for (let attempt = 1; ; attempt++) {
    try {
      if (String(run(db, 'PRAGMA journal_mode').rows[0]?.journal_mode).toLowerCase() === 'wal') return;
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (e) {
      if (sqliteDialect.classify(e) !== 'busy') throw e;
      if (attempt >= TX_RETRY.maxAttempts || performance.now() - t0 >= TX_RETRY.budgetMs) throw new StoreContendedError('busy', attempt, e);
      await new Promise((r) => setTimeout(r, TX_RETRY.pauseMs(attempt)));
    }
  }
}

/** The SQLite driver a store runs on: node:sqlite (SqliteStorage), or the libSQL driver (LibsqlStorage). */
export type SqliteDriver = 'node:sqlite' | 'libsql';

/** The libSQL driver, loaded when a store is opened on it: it is an optional peer dependency. */
export function libsqlDriver(): new (path: string) => unknown {
  try {
    return requireOptionalPeer<new (path: string) => unknown>('libsql');
  } catch (e) {
    throw new Error("@gnldev/durable: LibsqlStorage needs the `libsql` package — install it beside @gnldev/durable (`npm i libsql`).", { cause: e });
  }
}

/**
 * A libSQL database as the connection node:sqlite gives: its statements read every integer as a bigint, take their
 * values as one positional list (a single object would be read as named values), and a BLOB comes back as a Buffer.
 */
function libsqlDb(path: string): Db {
  interface LStmt { reader: boolean; all(p: unknown[]): Record<string, unknown>[]; run(p: unknown[]): { changes: number | bigint }; safeIntegers(on: boolean): void }
  const Database = libsqlDriver();
  const db = new Database(path) as { exec(sql: string): void; prepare(sql: string): LStmt; close(): void };
  const bytes = (row: Record<string, unknown>) => {
    for (const k of Object.keys(row)) if (row[k] instanceof ArrayBuffer) row[k] = Buffer.from(row[k] as ArrayBuffer);
    return row;
  };
  return {
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        setReadBigInts: (on) => stmt.safeIntegers(on),
        all: (...p) => stmt.all(p).map(bytes),
        run: (...p) => stmt.run(p),
      };
    },
  };
}

export async function openSqlite(opts: { path: string; driver?: SqliteDriver }): Promise<SqlEngine> {
  const db: Db = opts.driver === 'libsql' ? libsqlDb(opts.path) : new (requireNodeSqlite(import.meta.url).DatabaseSync)(opts.path) as Db;
  const memory = opts.path === ':memory:' || opts.path === '';
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (!memory) { await walMode(db); db.exec('PRAGMA synchronous = FULL'); }
    db.exec('PRAGMA foreign_keys = ON');
    checkSqliteVersion(String(run(db, 'SELECT sqlite_version() AS v').rows[0]?.v));
  } catch (e) { db.close(); throw e; }
  const serverVersion = String(run(db, 'SELECT sqlite_version() AS v').rows[0]?.v);
  const log = new LockLog();
  // One transaction (or lone statement) at a time on the one connection, and on every connection of this
  // process to the same file: the busy wait is synchronous, so a second connection waiting in it would hold
  // up the event loop that the first connection's transaction needs to finish (across processes it is the
  // busy wait that serialises).
  const queue = memory ? { tail: Promise.resolve() as Promise<unknown> } : queueOf(resolve(opts.path));
  let closed = false;
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.tail.then(() => { if (closed) throw new StoreServerError('this store is closed.'); return work(); });
    queue.tail = next.catch(() => undefined);
    return next;
  };
  const runner = {
    classify: sqliteDialect.classify,
    attempt<T>(fn: (tx: SqlTx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T> {
      return serial(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const inTx: SqlQuery = async (sql, p) => run(db, sql, p);
          const out = await fn({ dialect: sqliteDialect, locks, attempt, query: inTx, mayFail: inTx });
          db.exec('COMMIT');
          return out;
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch { /* no transaction left open: BEGIN itself failed */ }
          throw e;
        }
      });
    },
  };
  const query: SqlQuery = (sql, p) => serial(async () => run(db, sql, p));
  return {
    family: 'sql',
    dialect: sqliteDialect,
    log,
    serverVersion,
    transaction: (fn, o?: TxOptions) => runTransaction(runner, log, fn, o),
    query,
    schemaSession: (fn) => runTransaction(runner, log, (tx) => fn(tx.query), { label: 'schema' }),
    async catalog(q) {
      const r = await q(`SELECT type, name, tbl_name FROM sqlite_master WHERE tbl_name LIKE 'gnl\\_%' ESCAPE '\\' AND type IN ('table', 'index')`);
      const tables = new Set<string>();
      const indexes = new Set<string>();
      for (const row of r.rows) {
        if (row.type === 'table') tables.add(shortName(String(row.name)));
        else indexes.add(`${shortName(String(row.tbl_name))}/${String(row.name)}`);
      }
      return { tables, indexes };
    },
    close: () => (closed ? Promise.resolve() : serial(async () => { closed = true; db.close(); })),
  };
}

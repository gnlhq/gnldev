// The MySQL and MariaDB dialect and connection of the store layer (driver `mysql2/promise`, an optional peer,
// loaded as today's MysqlStorage loads it).
//
// - Every session runs READ COMMITTED (design §1, ISOLATION ON MYSQL/MARIADB, OM7) in strict mode, UTC.
// - The connection keeps the `FOUND_ROWS` client flag (as today's CONNECTION_DEFAULTS, mysql-storage.ts), so a
//   row count never tells "inserted" from "existed": every first-wins insert whose outcome decides is taken
//   LOCK-FIRST (§9e THE FIRST-WINS INSERT ON MYSQL; sql-helpers.ts `firstWinsInsert`).
// - Every text column is binary (VARBINARY / LONGBLOB, R0b), so the driver hands back raw bytes and the
//   readers decide per column: `readText` decodes UTF-8, `readBytes` keeps a digest's bytes.
// - The server must be MySQL 8.0.16 or later (CHECK constraints are enforced from 8.0.16; earlier 8.0 parses
//   and ignores them) or MariaDB 10.6 or later (the floor of SKIP LOCKED the design states); READ COMMITTED
//   needs `binlog_format` ROW or MIXED when the binary log is on.
import { requireOptionalPeer } from '../../optional-peer.js';
import { StoreServerError } from '../errors.js';
import { LockLog, type LockRecorder } from '../lock-record.js';
import { exactRaw, exactTime, type ExactTime } from '../time.js';
import { runTransaction, type RetryReason, type TxOptions } from '../transaction.js';
import { money, type Money } from '../values.js';
import { bigIntOf, bufferOf, intOf, positional, shortName, type QueryResult, type SqlDialect, type SqlDialectName, type SqlEngine, type SqlQuery, type SqlTx } from './dialect.js';

const errno = (e: unknown): number | undefined => (e as { errno?: number } | null)?.errno;
export const ER_DUP_ENTRY = 1062;
export const ER_LOCK_DEADLOCK = 1213;

function textOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('utf8');
  return String(v);
}

function makeDialect(name: 'mysql' | 'mariadb'): SqlDialect {
  return {
    name,
    family: 'mysql',
    id: (n) => `\`${n.replace(/`/g, '``')}\``,
    table: (s) => `\`gnl_${s}\``,
    storeNow: 'UTC_TIMESTAMP(6)',
    plusMs: (t, ms) => `(${t} + INTERVAL (${ms}) * 1000 MICROSECOND)`,
    exactTimeRead: (c) => `DATE_FORMAT(${c}, '%Y-%m-%d %H:%i:%s.%f')`,
    exactTimeBind: (p) => `CAST(${p} AS DATETIME(6))`,
    // MariaDB parses no `FOR SHARE`; its share lock is LOCK IN SHARE MODE (as MySQL 5.7 spelled it).
      moneyBind: (p) => `CAST(${p} AS DECIMAL(20,9))`,
    lockSuffix: (m) => (m === 'exclusive' ? ' FOR UPDATE' : name === 'mariadb' ? ' LOCK IN SHARE MODE' : ' FOR SHARE'),
    firstWins: 'lock-first',
    classify(e): RetryReason | undefined {
      switch (errno(e)) {
        case ER_LOCK_DEADLOCK: return 'deadlock';
        case ER_DUP_ENTRY: return 'duplicate';
        default: return undefined;
      }
    },
    isDuplicateKey: (e) => errno(e) === ER_DUP_ENTRY,
    // MariaDB's JSON is LONGTEXT and mysql2 decodes it by its column flags: a CAST hands back the JSON text itself, as MySQL's.
    jsonRead: (c, q) => `CAST(${q ? `${q}.` : ''}\`${c}\` AS CHAR) AS \`${c}\``,
    boolParam: (p) => p,
    bindBool: (b) => (b ? 1 : 0),
    bindInt: (n) => (typeof n === 'bigint' ? n.toString() : n),
    bindBytes: (b) => bufferOf(b),
    bindMoney: (m) => m,
    bindTime: (t) => exactRaw(t, 'mysql'),
    readText: textOf,
    readBytes: bufferOf,
    readInt: intOf,
    readBigInt: bigIntOf,
    readBool: (v) => (v === null || v === undefined ? null : Number(v) !== 0),
    readMoney: (v) => (v === null || v === undefined ? null : money('money', textOf(v)!)),
    readTime(v): ExactTime | null {
      if (v === null || v === undefined) return null;
      const s = textOf(v)!;
      if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}$/.test(s)) throw new TypeError(`@gnldev/durable: a MySQL time is read with exactTimeRead (DATE_FORMAT … %f), got ${s}`);
      return exactTime('mysql', s);
    },
  };
}
export const mysqlDialect = makeDialect('mysql');
export const mariadbDialect = makeDialect('mariadb');

/** The server floors (stated in the file head). */
export const MYSQL_FLOOR = [8, 0, 16] as const;
export const MARIADB_FLOOR = [10, 6, 0] as const;

/**
 * The family of a server from its `VERSION()` text, refused when it is older than the floor.
 * `8.4.3`, `8.0.16-commercial`, `11.4.2-MariaDB-ubu2404`, `5.5.5-10.6.12-MariaDB` (a proxy's prefix) are read.
 */
export function checkMysqlServer(version: string): 'mysql' | 'mariadb' {
  const isMaria = /mariadb/i.test(version);
  const text = isMaria ? version.replace(/^5\.5\.5-/, '') : version;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!m) throw new StoreServerError(`cannot read this server's version (${JSON.stringify(version)}); the store runs on MySQL 8.0.16+ or MariaDB 10.6+.`);
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  const floor = isMaria ? MARIADB_FLOOR : MYSQL_FLOOR;
  const older = v[0]! !== floor[0] ? v[0]! < floor[0] : v[1]! !== floor[1] ? v[1]! < floor[1] : v[2]! < floor[2];
  if (older) {
    throw new StoreServerError(isMaria
      ? `this MariaDB is ${v.join('.')}; the store needs MariaDB 10.6 or later. Nothing was written.`
      : `this MySQL is ${v.join('.')}; the store needs MySQL 8.0.16 or later (earlier releases parse a CHECK constraint and ignore it). Nothing was written.`);
  }
  return isMaria ? 'mariadb' : 'mysql';
}

/** READ COMMITTED refuses writes under statement-based binary logging (InnoDB); said at open, not at the first write. */
export function checkBinlog(logBin: unknown, format: unknown): void {
  if (Number(logBin) === 1 && String(format ?? '').toUpperCase() === 'STATEMENT') {
    throw new StoreServerError('this server logs statements (binlog_format = STATEMENT), under which InnoDB refuses writes at READ COMMITTED; '
      + 'set binlog_format = ROW (or MIXED). Nothing was written.');
  }
}

interface MyConn { query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>; release(): void; destroy(): void }
interface MyPool {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  getConnection(): Promise<MyConn>;
  end(): Promise<void>;
  readonly pool?: { on?(event: 'connection', fn: (c: { query(sql: string): unknown }) => void): unknown };
}

import { explainRefusal, warnThinBudget, type ConnectionBudget } from './budget.js';

/** Each session's settings, sent before its first statement. */
const SESSION_SETUP = [
  `SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION,ERROR_FOR_DIVISION_BY_ZERO,NO_ZERO_DATE,NO_ZERO_IN_DATE'`,
  `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED`,
  `SET SESSION time_zone = '+00:00'`,
];
/** The connection's options: the FOUND_ROWS flag (head of file), exact numbers, times as text, raw bytes. */
export const MYSQL_CONNECTION = Object.freeze({ flags: ['FOUND_ROWS'], supportBigNumbers: true, bigNumberStrings: false, dateStrings: true, decimalNumbers: false, charset: 'utf8mb4', timezone: 'Z' });

async function run(c: Pick<MyConn, 'query'>, sql: string, params?: readonly unknown[]): Promise<QueryResult> {
  const [text, values] = positional(sql, params);
  const [res] = await c.query(text, values);
  if (Array.isArray(res)) return { rows: res as Record<string, unknown>[], rowCount: res.length };
  return { rows: [], rowCount: Number((res as { affectedRows?: number })?.affectedRows ?? 0) };
}

export interface MysqlOpenOptions {
  connectionString?: string;
  /** The pool the class was handed: the store runs on it (no second pool; the class ends it). */
  pool?: unknown;
  poolSize?: number;
  /** Test seam: the server's version text, in place of `SELECT VERSION()`. */
  readVersion?: () => Promise<string>;
  /** Where the thin-budget advice goes (default `console.warn`). */
  warn?: (m: string) => void;
}

export async function openMysql(opts: MysqlOpenOptions): Promise<SqlEngine> {
  const handed = opts.pool as MyPool | undefined;
  if (!handed && !opts.connectionString) throw new Error('@gnldev/durable: a MySQL store needs a pool or a connection string');
  const pool: MyPool = handed ?? requireOptionalPeer<{ createPool(o: Record<string, unknown>): MyPool }>('mysql2/promise').createPool({ uri: opts.connectionString, ...MYSQL_CONNECTION, waitForConnections: true, connectionLimit: opts.poolSize ?? 10 });
  // A handed pool's sessions are set by its class (`MysqlStorage` sets the same statements on its pool).
  if (!handed) pool.pool?.on?.('connection', (c) => { for (const sql of SESSION_SETUP) c.query(sql); });
  const endOwn = (): Promise<void> => (handed ? Promise.resolve() : pool.end());
  let name: SqlDialectName;
  let serverVersion: string;
  try {
    serverVersion = opts.readVersion ? await opts.readVersion() : textOf((await run(pool, 'SELECT VERSION() AS v')).rows[0]?.v)!;
    name = checkMysqlServer(serverVersion);
    const b = (await run(pool, 'SELECT @@log_bin AS b, @@binlog_format AS f')).rows[0] ?? {};
    checkBinlog(b.b, textOf(b.f));
  } catch (e) { await endOwn().catch(() => undefined); throw e; }
  // THE CONNECTION BUDGET (budget.ts): read once at open; a refused connection afterwards names the arithmetic.
  let budget: ConnectionBudget | undefined;
  try {
    const serverMax = Number((await run(pool, 'SELECT @@max_connections AS m')).rows[0]?.m);
    if (Number.isFinite(serverMax)) { budget = { poolMax: opts.poolSize ?? 10, serverMax }; warnThinBudget('mysql', budget, opts.warn); }
  } catch { /* advice, not a gate */ }
  const explain = (e: unknown): never => { throw explainRefusal('mysql', budget, e); };
  const dialect = name === 'mariadb' ? mariadbDialect : mysqlDialect;
  const log = new LockLog();
  const runner = {
    classify: dialect.classify,
    async attempt<T>(fn: (tx: SqlTx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T> {
      const c = await pool.getConnection().catch(explain);
      let broken = false;
      try {
        await c.query('START TRANSACTION');
        const out = await fn({ dialect, locks, attempt, query: (sql, p) => run(c, sql, p) });
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => { broken = true; });
        throw e;
      } finally { if (broken) c.destroy(); else c.release(); }
    },
  };
  return {
    family: 'sql',
    dialect,
    log,
    serverVersion,
    transaction: (fn, o?: TxOptions) => runTransaction(runner, log, fn, o),
    query: (sql, p) => run(pool, sql, p).catch(explain),
    async schemaSession(fn) {
      const c = await pool.getConnection().catch(explain);
      try {
        const got = await run(c, `SELECT GET_LOCK(CONCAT('gnls_', SHA1(DATABASE())), 60) AS g`);
        if (Number(got.rows[0]?.g) !== 1) throw new StoreServerError('another process held the schema lock for 60 s; try again.');
        try { return await fn((sql, p) => run(c, sql, p)); } finally { await run(c, `SELECT RELEASE_LOCK(CONCAT('gnls_', SHA1(DATABASE())))`).catch(() => undefined); }
      } finally { c.release(); }
    },
    async catalog(q) {
      const t = await q(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE 'gnl\\_%'`);
      const i = await q(`SELECT DISTINCT table_name AS t, index_name AS i FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name LIKE 'gnl\\_%'`);
      return {
        tables: new Set(t.rows.map((r) => shortName(textOf(r.t)!))),
        indexes: new Set(i.rows.map((r) => `${shortName(textOf(r.t)!)}/${textOf(r.i)}`)),
      };
    },
    close: endOwn,
  };
}


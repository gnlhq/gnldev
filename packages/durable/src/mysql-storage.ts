// @gnldev/durable/mysql — MySQL (8.4+) and MariaDB (11+) implementation of every store port, for a
// database several processes and hosts share. The same tables, the same derived run table and the same
// guarantees as PostgresStorage; `mysql2` is an optional peer dependency.
//
// What differs from Postgres, and why:
//  - Every key and compared value is BINARY (VARBINARY / LONGBLOB). A prefix range needs byte order, a
//    compare-and-set needs byte equality, and a primary key must not fold `'k'` into `'k '`: the
//    servers' `utf8mb4_bin` is a PAD SPACE collation on both, and the default collation is
//    case-insensitive. Measured before this was so: the conformance kit failed 11–12 of 27 scenarios
//    under the default collation, erasure among them (a delete took or missed the wrong rows).
//  - Sessions run at READ COMMITTED: every statement here is written for it, as on Postgres (a locked
//    read re-reads the newest version, and a read after a lock sees what committed before the lock).
//  - Named locks (`GET_LOCK`) stand for Postgres' advisory locks: the process lock held by a dedicated
//    session (`mysqlLiveness`), a thread's append lock, the boot lock. A named lock is server-wide, not
//    per database, so every name carries a hash of the database it guards.
//  - No `RETURNING`: a claim is a plain INSERT whose duplicate-key error (1062) is the lost race — in
//    InnoDB that error rolls back the statement, not the transaction — and the rows a deletion must
//    account for are read under their locks first.
//  - No triggers. On Postgres two guard triggers keep a run's person/thread columns true against a writer
//    that does not know them (an older version, plain SQL). No older version writes this store, and every
//    write of this version places or unplaces the columns in the transaction that writes the record — an
//    `:input` that names nobody it can read unplaces its run (NULL), which every lookup then reads and
//    decides from the record, as on Postgres. A row written by plain SQL is outside the contract here, as
//    there (Postgres' CE-4 bound).
import { StoreMemoryHandle, StoreMetaHandle, StoreRunJournal, StoreVectorHandle, StoreWorkHandle, adoptOnStore } from './store-handles.js';
import { portOfGiven } from './store/link.js';
import { StoreCacheHandle } from './store-cache.js';
import { createHash } from 'node:crypto';
import { requireOptionalPeer } from './optional-peer.js';
import { refuseUnknownNames } from '@gnldev/options';
import { closeExecutorFor } from './executors.js';
import { unbindLiveness, StoreLivenessSlot, livenessIdOf, LivenessUnavailableError, reconnectGraceOf, sessionSignals, proofWithin, HEARTBEAT_MS, type ProcessLiveness } from './process-liveness.js';
import {
  markWorkOf, } from './storage.js';
import type {
  AdoptIntoOrgResult, Storage, CapabilityMatrix, RunJournal, MemoryStore, VectorStore, WorkStore, CacheStore, MetaStore,
  } from './storage.js';
import { MYSQL_STORAGE_NAMES, MYSQL_LIVENESS_NAMES, ADOPT_INTO_ORG_NAMES, COMPACT_NAMES, UPGRADE_NAMES } from './option-names.js';
import { runStoreUpgrade, type UpgradeOptions, type UpgradeReport } from './upgrade.js';
import { bundledLinkOf, checkConfiguredKey, compactStore, linkBundled, linkHandles, mysqlTarget, serverStore, setUpgradeTarget } from './bundled-store.js';

// ── the driver, as this file uses it ──────────────────────────────────────────────────────────────

type Header = { affectedRows?: number };
type RawResult = [unknown, unknown];
/** A connection of `mysql2/promise` (a pool's, or a dedicated one). */
interface MysqlConnection {
  query(sql: string, values?: unknown[]): Promise<RawResult>;
  release?(): void;
  destroy?(): void;
  end?(): Promise<void>;
  on?(event: string, fn: (...a: unknown[]) => void): unknown;
}
/** A `mysql2/promise` pool (`createPool`), or anything with its shape. */
export interface MysqlPool {
  query(sql: string, values?: unknown[]): Promise<RawResult>;
  getConnection(): Promise<MysqlConnection>;
  end(): Promise<void>;
  /** The callback pool underneath (`mysql2`): where a new connection is announced. */
  readonly pool?: { on?(event: 'connection', fn: (c: { query(sql: string): unknown }) => void): unknown; config?: { connectionLimit?: number; connectionConfig?: Record<string, unknown> } };
}
interface Driver {
  createPool(o: Record<string, unknown>): MysqlPool;
  createConnection(o: Record<string, unknown>): Promise<MysqlConnection>;
}
const driver = (): Driver => requireOptionalPeer<Driver>('mysql2/promise');

/** A statement's answer in one shape: the rows of a read, the affected (matched) rows of a write. */
type QueryResult = { rows: any[]; rowCount: number };

/**
 * `$N` placeholders (the form the shared SQL helpers and keysetRunPage build) as the driver's positional
 * `?`, each bound in the order it appears — `$1` written twice is bound twice.
 */
function bind(sql: string, params: readonly unknown[] = []): [string, unknown[]] {
  const out: unknown[] = [];
  const text = sql.replace(/\$(\d+)/g, (_, n: string) => { out.push(params[Number(n) - 1]); return '?'; });
  return [text, out];
}
async function run(c: Pick<MysqlConnection, 'query'>, sql: string, params?: readonly unknown[]): Promise<QueryResult> {
  const [text, values] = bind(sql, params);
  const [res] = await c.query(text, values);
  if (Array.isArray(res)) return { rows: res as any[], rowCount: res.length };
  return { rows: [], rowCount: Number((res as Header)?.affectedRows ?? 0) };
}

/** Every text column is binary; the driver hands it back as the UTF-8 string it was written as. */
const BINARY_TYPES = new Set(['VAR_STRING', 'STRING', 'BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'VARCHAR']);
function typeCast(field: { type: string; buffer(): Buffer | null }, next: () => unknown): unknown {
  if (BINARY_TYPES.has(field.type)) {
    const b = field.buffer();
    return b === null ? null : b.toString('utf8');
  }
  return next();
}
/**
 * Each session's settings, sent before its first statement: READ COMMITTED (see the head of the file) and
 * strict mode, so a value too long for its column is refused rather than cut — a cut key is another key.
 */
const SESSION_SETUP = [
  `SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION,ERROR_FOR_DIVISION_BY_ZERO,NO_ZERO_DATE,NO_ZERO_IN_DATE'`,
  `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED`,
];
/** Driver options this store always sets: binary text back as strings, matched (not changed) rows counted. */
const CONNECTION_DEFAULTS = { typeCast, flags: ['FOUND_ROWS'], supportBigNumbers: true, bigNumberStrings: false, dateStrings: true };

/**
 * How long the server takes to end the session of a host that is cut off — a partition, not a crash —
 * and so free that process's lock and runs: TCP keepalive's time + interval x probes. MariaDB has its
 * own variables for it (`tcp_keepalive_*`, 0 = the operating system's); MySQL takes it from the server
 * host's operating system only, which no client can read. `seconds: null` is "not readable from here",
 * never a guess. Measured (raporlar 2026-10-18-mysql-impl): 10 / 5 / 3 freed the lock in ~25.6 s on both
 * servers; the Linux defaults (7200 / 75 / 9) still held it after 120 s.
 */
export type PartitionDetection = { seconds: number | null; source: 'server variables' | 'operating system' };
async function partitionDetectionOf(c: Pick<MysqlConnection, 'query'>): Promise<PartitionDetection> {
  const rows = (await run(c, `SHOW GLOBAL VARIABLES LIKE 'tcp\\_keepalive\\_%'`)).rows as Array<{ Variable_name: string; Value: string }>;
  const v = Object.fromEntries(rows.map((r) => [r.Variable_name.toLowerCase(), Number(r.Value)]));
  const [t, i, n] = [v.tcp_keepalive_time, v.tcp_keepalive_interval, v.tcp_keepalive_probes];
  if (t! > 0 && i! > 0 && n! > 0) return { seconds: t! + i! * n!, source: 'server variables' };
  return { seconds: null, source: 'operating system' };
}
/** Longer than this, read from the server, and the boot says so (Postgres' own: ~25 s). */
const PARTITION_WARN_S = 60;
const KEEPALIVE_SETTING = 'net.ipv4.tcp_keepalive_time=10, net.ipv4.tcp_keepalive_intvl=5, net.ipv4.tcp_keepalive_probes=3 (about 25 s)';
function keepaliveAdvice(seconds: number): string {
  return `@gnldev/durable: this MariaDB ends the session of a cut-off host after ${seconds} s (tcp_keepalive_time + tcp_keepalive_interval x tcp_keepalive_probes), `
    + `and until then that process's runs are held — never run twice, but not taken over either. Set tcp_keepalive_time=10, tcp_keepalive_interval=5, tcp_keepalive_probes=3 (about 25 s).`;
}
const KEEPALIVE_UNREADABLE = 'A process cut off from the server (a partition, not a crash) keeps its runs until the server ends its session, when TCP keepalive gives up. '
  + 'This server takes that from its host\'s operating system, which cannot be read by a client: set ' + KEEPALIVE_SETTING + ' on the server host '
  + '(the Linux default is over 2 h; on MariaDB the tcp_keepalive_* variables do the same). Not verified from here.';

/** A named lock's name: server-wide, so it carries the database it guards (64 characters at most). */
const lockName = (kind: string, db: string, id: string): string => `gnl${kind}_${createHash('sha1').update(`${db}\u0000${id}`).digest('hex')}`;

// ── the schema ─────────────────────────────────────────────────────────────────────────────────────

// ── the store ──────────────────────────────────────────────────────────────────────────────────────

export interface MysqlStorageOptions {
  /** `mysql://user:password@localhost:3306/database` — the database must exist and be named. */
  connectionString?: string;
  /** Or a `mysql2/promise` pool of your own (its connections are given this store's session settings when it announces them). */
  pool?: MysqlPool;
  /**
   * This process's liveness on this database (`mysqlLiveness`), when the store cannot make its own. It is
   * THE store's liveness — every component on this store (registry, queue worker, scheduler, a direct
   * primitive) stamps and proves with it. Default: a session the store opens from its connection. Closed
   * by its owner, not by the store.
   */
  liveness?: ProcessLiveness | Promise<ProcessLiveness>;
}


export class MysqlStorage implements Storage {
  readonly name = 'mysql';
  readonly capabilities: CapabilityMatrix = { runs: 'full', memory: 'full', vectors: 'scan', work: 'full', cache: 'ttl' };
  readonly runs: RunJournal;
  readonly memory: MemoryStore;
  readonly vectors: VectorStore;
  readonly work: WorkStore;
  readonly cache: CacheStore;
  readonly meta: MetaStore;
  private readonly _pool: MysqlPool;
  private readonly connectionString?: string;
  /** This store's liveness: the one given (`MysqlStorageOptions.liveness`), else its own session — see `StoreLivenessSlot`. */
  private readonly livenessSlot: StoreLivenessSlot<Promise<ProcessLiveness>>;
  /** The connection pool (the durability report and the process liveness read through it). */
  get pool(): MysqlPool { return this._pool; }
  /** This process's liveness on this database (process-liveness.ts). */
  processLiveness(): Promise<ProcessLiveness> { return this.livenessSlot.get(); }

  constructor(opts: MysqlStorageOptions = {}) {
    refuseUnknownNames('MysqlStorage', opts, MYSQL_STORAGE_NAMES);
    if (!opts.pool && !opts.connectionString) throw new Error('@gnldev/durable: MysqlStorage needs a connectionString (mysql://user:password@localhost:3306/database) or a pool.');
    this.connectionString = opts.connectionString;
    this.livenessSlot = new StoreLivenessSlot(opts.liveness && Promise.resolve(opts.liveness), () => {
      const cfg = this._pool.pool?.config?.connectionConfig;
      if (!this.connectionString && !cfg) {
        return Promise.reject(new Error('@gnldev/durable: this MySQL pool does not say where it connects, so no process liveness can be made for it — pass `liveness: await mysqlLiveness({ connectionString })` to MysqlStorage'));
      }
      return mysqlLiveness(this.connectionString ? { connectionString: this.connectionString } : { connection: cfg! });
    });
    this._pool = opts.pool ?? driver().createPool({ uri: opts.connectionString, ...CONNECTION_DEFAULTS, waitForConnections: true, connectionLimit: 10 });
    // Every connection the pool opens gets the session settings before its first statement: the driver
    // runs a connection's statements in order, so these are sent ahead of whatever asked for it.
    this._pool.pool?.on?.('connection', (c) => { for (const sql of SESSION_SETUP) c.query(sql); });
    // B18: every handle is the store's (store-handles.ts), in the configured database (bundled-store.ts).
    this.runs = new StoreRunJournal() as unknown as RunJournal;
    Object.defineProperty(this.runs, 'processLiveness', { value: () => this.processLiveness(), enumerable: false, configurable: true });
    Object.defineProperty(this.runs, 'durabilityReport', { value: () => this.durabilityReport(), enumerable: false, configurable: true });
    this.memory = new StoreMemoryHandle();
    this.vectors = new StoreVectorHandle();
    this.work = new StoreWorkHandle() as unknown as WorkStore;
    markWorkOf(this);
    this.cache = new StoreCacheHandle();
    this.meta = new StoreMetaHandle();
    const target = mysqlTarget(opts.connectionString, this._pool.pool?.config?.connectionConfig as Record<string, unknown> | undefined);
    // B18 (lead ruling): a pool that does not say where it connects carries the store ON ITSELF (no second connection,
    // never a store in this process's memory in its place).
    // The store's pool is the size of the pool given (its `connectionLimit`; 10 by default): the connection budget this
    // process spends is the one its operator set (store/sql-dialect/budget.ts).
    const limit = Number(this._pool.pool?.config?.connectionLimit);
    const poolSize = Number.isInteger(limit) && limit > 0 ? limit : undefined;
    const where = target ? { kind: 'mysql' as const, connectionString: target } : { kind: 'mysql' as const, pool: this._pool };
    linkBundled(this, serverStore({ ...where, ...(poolSize ? { poolSize } : {}) }, 'MySQL'), true);
    setUpgradeTarget(this, where);
    linkHandles(this);
  }

  /** Opens the store (its tables made when absent); a database holding 0.18's tables is refused until `gnl upgrade`. */
  async init(): Promise<void> {
    checkConfiguredKey();
    await bundledLinkOf(this)?.open();
  }

  async close(): Promise<void> {
    await closeExecutorFor(this.runs as unknown as Parameters<typeof closeExecutorFor>[0]);
    unbindLiveness(this.runs);
    await this.livenessSlot.close();
    await bundledLinkOf(this)?.close();
    await this._pool.end();
  }
  /** `OPTIMIZE TABLE` of every table of the store (PL79k); `reclaimedBytes` -1 (unknown). */
  async compact(opts?: { full?: boolean }): Promise<{ reclaimedBytes: number }> {
    refuseUnknownNames('MysqlStorage.compact', opts, COMPACT_NAMES);
    return compactStore(portOfGiven(this, 'compact').store, opts?.full === true);
  }

  /** See `Storage.adoptIntoOrg`: the store's adoption (one transaction of the store, §7e). */
  async adoptIntoOrg(orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult> {
    refuseUnknownNames('adoptIntoOrg', opts, ADOPT_INTO_ORG_NAMES);
    return adoptOnStore(this, orgId, opts);
  }

  /** See `Storage.upgrade`: this database's 0.18 tables brought to the store in place (A15). */
  async upgrade(opts?: UpgradeOptions): Promise<UpgradeReport> {
    refuseUnknownNames('MysqlStorage.upgrade', opts, UPGRADE_NAMES);
    return runStoreUpgrade('MysqlStorage', this, opts);
  }

  /**
   * The precondition of exactly-once — an acknowledged write is never lost — as this server is configured:
   * a commit flushed to disk (`innodb_flush_log_at_trx_commit = 1`, `sync_binlog = 1`). Whether a replica
   * acknowledges before the commit returns (semi-synchronous replication) is not read here: the report
   * says so instead of guessing.
   */
  async durabilityReport(): Promise<{ syncCommit: string; standbyNames: string; connectedStandbys: number; syncStandbys: number; safeForFailover: boolean; partitionDetection: PartitionDetection; notes: string[] }> {
    const r = (await run(this._pool, `SELECT @@innodb_flush_log_at_trx_commit AS f, @@sync_binlog AS b`)).rows[0] ?? {};
    const partitionDetection = await partitionDetectionOf({ query: (sql: string, v?: unknown[]) => run(this._pool, sql, v).then((x) => [x.rows, undefined] as RawResult) });
    const syncCommit = `innodb_flush_log_at_trx_commit=${r.f}, sync_binlog=${r.b}`;
    const notes: string[] = [];
    if (String(r.f) !== '1') notes.push(`innodb_flush_log_at_trx_commit=${r.f}: an acknowledged commit can be lost on a crash. Set it to 1.`);
    notes.push('Replication is not inspected by this store: for failover, use semi-synchronous replication (or a Group Replication / Galera cluster) so an acknowledged commit is on a replica before it returns.');
    if (partitionDetection.seconds === null) notes.push(KEEPALIVE_UNREADABLE);
    else if (partitionDetection.seconds > PARTITION_WARN_S) notes.push(keepaliveAdvice(partitionDetection.seconds));
    return { syncCommit, standbyNames: '', connectedStandbys: 0, syncStandbys: 0, safeForFailover: false, partitionDetection, notes };
  }}

export interface MysqlLivenessOptions {
  /** The database URL (the lock is named for this database). */
  connectionString?: string;
  /** Or a `mysql2` connection config (host, port, user, password, database, ssl). */
  connection?: Record<string, unknown>;
  /** A name for this process — the prefix of its liveness id (see `postgresLiveness`). */
  id?: string;
  /** How often this process proves its own lock (and how stale a proof `confirm()` accepts); a proof not answered within one more is a lost session. Default 1 s. */
  heartbeatMs?: number;
  /** How long a holder's lock must be gone before it reads as dead, and a live process has to take it back (see `postgresLiveness`). Default 5 s, at least 4 × `heartbeatMs`. */
  reconnectGraceMs?: number;
}

/** The connection fields a liveness session takes from a pool's config: where to connect, never how many. */
const MY_CONNECTION_FIELDS = new Set(['host', 'port', 'user', 'password', 'database', 'ssl', 'socketPath']);

/**
 * A process lock on a MySQL or MariaDB deployment: a named lock (`GET_LOCK`) held by one dedicated session
 * for the life of the process, as `postgresLiveness` holds an advisory lock. The server keeps it while the
 * session lives — through a freeze (a frozen process's kernel still answers on its socket; the server's
 * idle timeout, `wait_timeout`, 8 h by default, is the bound) — and frees it the moment the session ends
 * (exit, crash: measured ~0.15 s). A PARTITIONED host's session ends only when the server's TCP keepalive
 * gives up: the server host's net.ipv4.tcp_keepalive_* (or MariaDB's tcp_keepalive_* variables) — measured
 * ~25.6 s at 10 / 5 / 3, still held after 120 s at the Linux defaults (over 2 h). Until then that host's
 * runs are held, never run twice. This session's own keepalive (below) does not shorten the server's
 * detection (measured); it lets this process notice a dead server. See `PartitionDetection`.
 */
export async function mysqlLiveness(opts: MysqlLivenessOptions): Promise<ProcessLiveness> {
  refuseUnknownNames('mysqlLiveness', opts, MYSQL_LIVENESS_NAMES);
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  if (!(heartbeatMs > 0 && heartbeatMs <= 60_000)) throw new Error(`@gnldev/durable: mysqlLiveness heartbeatMs must be between 1 and 60000 ms; got ${heartbeatMs}`);
  const reconnectGraceMs = reconnectGraceOf('mysqlLiveness', opts.reconnectGraceMs, heartbeatMs);
  if (!opts.connectionString && !opts.connection) throw new Error('@gnldev/durable: mysqlLiveness needs a connectionString or a connection config');
  const fields = opts.connection ? Object.fromEntries(Object.entries(opts.connection).filter(([k]) => MY_CONNECTION_FIELDS.has(k))) : {};
  const config = { ...fields, ...(opts.connectionString ? { uri: opts.connectionString } : {}), ...CONNECTION_DEFAULTS, enableKeepAlive: true, keepAliveInitialDelay: 5_000 };
  let session: { c: MysqlConnection; name: string; db: string } | undefined;
  const open = async (sid: string): Promise<{ c: MysqlConnection; name: string; db: string }> => {
    const c = await driver().createConnection(config);
    c.on?.('error', () => { if (session?.c === c) lost(); });
    c.on?.('end', () => { if (session?.c === c) lost(); });
    try {
      const db = (await run(c, 'SELECT DATABASE() AS db')).rows[0]?.db as string | null;
      if (!db) throw new Error('@gnldev/durable: the MySQL liveness connection names no database');
      const name = lockName('p', db, sid);
      const got = (await run(c, 'SELECT GET_LOCK($1, 0) AS ok', [name])).rows[0]?.ok;
      if (Number(got) !== 1) throw new Error(`@gnldev/durable: the process lock for id '${sid}' is already held by another session — two processes share one liveness id.`);
      return { c, name, db };
    } catch (e) {
      await c.end?.().catch(() => undefined);
      throw e;
    }
  };
  const id = livenessIdOf(opts.id);
  session = await open(id);
  const db = session.db;
  let healthy = true;
  let closed = false;
  let provenAt = performance.now();
  let reopening: Promise<void> | undefined;
  const signals = sessionSignals(reconnectGraceMs);
  /** The session is gone, the process is not: it takes its lock back under the SAME id (see postgresLiveness). */
  function lost(): void {
    healthy = false;
    const was = session;
    session = undefined;
    // Destroyed, not ended: a session lost silently never answers the goodbye `end()` waits for.
    was?.c.destroy?.();
    if (closed || reopening) return;
    reopening = (async () => {
      for (let wait = 50; !closed; wait = Math.min(wait * 2, 1_000)) {
        try {
          const s2 = await open(id);
          if (closed) { await s2.c.end?.().catch(() => undefined); return; }
          session = s2;
          provenAt = performance.now();
          healthy = true;
          signals.proven();
          return;
        } catch {
          await new Promise((r) => setTimeout(r, wait).unref?.());
        }
      }
    })().finally(() => { reopening = undefined; });
  }
  const q = async (sql: string, p?: unknown[]): Promise<QueryResult> => {
    const cur = session;
    if (!healthy || !cur) throw new LivenessUnavailableError();
    try { return await run(cur.c, sql, p); } catch { if (session === cur) lost(); throw new LivenessUnavailableError(); }
  };
  let proving: Promise<boolean> | undefined;
  /** One proof at a time, answered within a heartbeat or the session is lost (`proofWithin`). */
  const holdsOwn = (): Promise<boolean> => proving ??= (async () => {
    const cur = session;
    if (!healthy || !cur) return false;
    const held = await proofWithin((async () => Number((await q('SELECT IS_USED_LOCK($1) = CONNECTION_ID() AS ok', [cur.name])).rows[0]?.ok) === 1)(), heartbeatMs);
    if (session !== cur) return false;
    if (held) { provenAt = performance.now(); signals.proven(); } else lost();
    return held;
  })().finally(() => { proving = undefined; });
  const beat = setInterval(() => { void holdsOwn(); }, heartbeatMs);
  beat.unref?.();
  return {
    id,
    reconnectGraceMs,
    sessionSignal: signals.signal,
    async isAlive(other) {
      if (other === id) return healthy;
      return (await q('SELECT IS_USED_LOCK($1) AS c', [lockName('p', db, other)])).rows[0]?.c != null;
    },
    async confirm(maxAgeMs = heartbeatMs) {
      if (!healthy) return false;
      if (performance.now() - provenAt < maxAgeMs) return true;
      return holdsOwn();
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      signals.close();
      healthy = false;
      const cur = session;
      session = undefined;
      // Given back before the session ends, so no reader can meet it held by a session on its way out.
      // A session lost silently answers neither, so both together wait a heartbeat at most, then it is destroyed.
      if (cur) {
        const ended = await proofWithin((async () => { await run(cur.c, 'SELECT RELEASE_LOCK($1)', [cur.name]); await cur.c.end?.(); return true; })(), heartbeatMs);
        if (!ended) cur.c.destroy?.();
      }
    },
  };
}

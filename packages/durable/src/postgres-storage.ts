// @gnldev/durable/postgres — Postgres implementation of all store ports (prod default).
// Same schema/semantics as SqliteStorage; pg async API ($N placeholders, CAS detection via RETURNING).
// Injectable pool pattern → zero-infra testing with pg-mem. `pg` is an optional peer dep.
// Vector is 'scan' for now (brute-force cosine; pgvector deferred — pg-mem compatibility + lean first cut).
import { refuseUnknownNames } from '@gnldev/options';
import { StoreMemoryHandle, StoreMetaHandle, StoreRunJournal, StoreVectorHandle, StoreWorkHandle, adoptOnStore } from './store-handles.js';
import { StoreCacheHandle } from './store-cache.js';
import { closeExecutorFor } from './executors.js';
import { postgresLiveness, unbindLiveness, StoreLivenessSlot, type ProcessLiveness } from './process-liveness.js';
import { markWorkOf } from './storage.js';
import { requireOptionalPeer } from './optional-peer.js';
import type { AdoptIntoOrgResult, Storage, CapabilityMatrix, RunJournal, MemoryStore, VectorStore, WorkStore, CacheStore, MetaStore } from './storage.js';
import { POSTGRES_STORAGE_NAMES, ADOPT_INTO_ORG_NAMES, COMPACT_NAMES, UPGRADE_NAMES } from './option-names.js';
import { runStoreUpgrade, type UpgradeOptions, type UpgradeReport } from './upgrade.js';
import { bundledLinkOf, checkConfiguredKey, compactStore, linkBundled, linkHandles, serverStore, setUpgradeTarget } from './bundled-store.js';
import { portOfGiven } from './store/link.js';


type QueryResult = { rows: any[]; rowCount?: number | null };
type PoolClient = { query: (sql: string, params?: unknown[]) => Promise<QueryResult>; release?: (destroy?: boolean) => void };
type Pool = {
  query: (sql: string, params?: unknown[]) => Promise<QueryResult>;
  connect?: () => Promise<PoolClient>;
  end?: () => Promise<void>;
  /**
   * EventEmitter surface. TWO events, because `pg` reports a lost connection through two different
   * objects depending on whether it was busy: an IDLE connection fails on the pool, a CHECKED-OUT
   * one fails on the Client. Only the first was declared here, which is also the only one that was
   * handled — see the constructor for what that cost.
   */
  on?: {
    (event: 'error', listener: (err: Error) => void): unknown;
    (event: 'connect', listener: (client: PoolClientEvents) => void): unknown;
  };
  listenerCount?: (event: string) => number;
};
/** The EventEmitter surface of a pooled client — the object `pg` hands to the 'connect' event. */
type PoolClientEvents = {
  on?: (event: 'error', listener: (err: Error) => void) => unknown;
  once?: (event: 'end', listener: () => void) => unknown;
  listenerCount?: (event: string) => number;
  /** `pg`'s socket, destroyed by `close()` when a goodbye is not answered (`POOL_GOODBYE_MS`). */
  connection?: { stream?: { destroy?: () => void } };
};
/**
 * How long `close()` waits for a pooled connection's goodbye to be answered before it destroys the
 * socket. A server answers it at once; one that is gone (a partition) never does, and `close()` must
 * not hang on it.
 */
const POOL_GOODBYE_MS = 5_000;

export interface PostgresStorageOptions {
  connectionString?: string;
  pool?: Pool;
  /**
   * This process's liveness on this database (process-liveness.ts), when the store cannot make its own:
   * behind a transaction-mode pooler, `postgresLiveness({ connectionString: <direct URL> })`. It is THE
   * store's liveness — every component on this store (registry, queue worker, scheduler, a direct
   * primitive) stamps and proves with it, whichever attaches first. Default: a session the store opens
   * from the pool's connection fields. Closed by its owner, not by the store.
   */
  liveness?: ProcessLiveness | Promise<ProcessLiveness>;
}


/** B18: neither a usable pool nor an address — refused (no store in this process's memory in its place). */
const NO_TARGET_MSG = '@gnldev/durable: PostgresStorage was given neither a connection string nor a usable pool (one with `query` and `connect`) — pass `connectionString` (postgres://user:password@localhost:5432/db) or `pool: new pg.Pool({ … })`.';

export class PostgresStorage implements Storage {
  readonly name = 'postgres';
  readonly capabilities: CapabilityMatrix = { runs: 'full', memory: 'full', vectors: 'scan', work: 'full', cache: 'ttl' };
  private _pool: Pool;
  /** The pool's connections still open, ended by `close()` (`connectionsEnded`). */
  private readonly openClients = new Set<PoolClientEvents>();
  /** The pool this store was given or made (the durability report and the process liveness read through it). */
  get pool(): Pool { return this._pool; }
  private readonly livenessSlot: StoreLivenessSlot<Promise<ProcessLiveness>>;
  /** This process's liveness on this database (process-liveness.ts): the one given, else a session of its own. */
  processLiveness(): Promise<ProcessLiveness> { return this.livenessSlot.get(); }
  readonly runs: RunJournal;
  readonly memory: MemoryStore;
  readonly vectors: VectorStore;
  readonly work: WorkStore;
  readonly cache: CacheStore;
  readonly meta: MetaStore;

  constructor(opts: PostgresStorageOptions = {}) {
    refuseUnknownNames('PostgresStorage', opts, POSTGRES_STORAGE_NAMES);
    const usable = (p: unknown) => typeof (p as { query?: unknown })?.query === 'function' && typeof (p as { connect?: unknown })?.connect === 'function';
    if (!opts.connectionString && !usable(opts.pool)) throw new Error(NO_TARGET_MSG);
    this.livenessSlot = new StoreLivenessSlot(opts.liveness && Promise.resolve(opts.liveness), () => {
      const options = (this._pool as unknown as { options?: Record<string, unknown> }).options ?? {};
      // A pool that does not say where it connects (a test double, a custom pool) cannot have a session made
      // beside it: say so, rather than connecting to the driver's defaults.
      if (!options.connectionString && !options.host) {
        return Promise.reject(new Error('@gnldev/durable: this Postgres pool does not say where it connects, so no process liveness can be made for it — pass `liveness: await postgresLiveness({ connectionString })` to PostgresStorage (or `inMemoryLiveness()` for a store only this process reaches)'));
      }
      return postgresLiveness({ client: { ...options } });
    });
    if (opts.pool) this._pool = opts.pool;
    else {
      const { Pool } = requireOptionalPeer<{ Pool: new (c: any) => Pool }>('pg');
      this._pool = new Pool(opts.connectionString ? { connectionString: opts.connectionString } : {});
    }
    if (this._pool.on && this._pool.listenerCount?.('error') === 0) {
      this._pool.on('error', (err: Error) => {
        console.error(
          `@gnldev/durable: postgres pool error on an idle connection — ${err.message}. ` +
            'The pool drops that connection and reconnects on the next query; in-flight queries reject ' +
            'at their call sites. This is logged rather than thrown because an unhandled pool error ' +
            'would terminate the process.',
        );
      });
    }
    // THE OTHER HALF, and the half that kills the process. The handler above covers a connection
    // sitting IDLE in the pool. A connection that is CHECKED OUT — one with a query in flight —
    // does not route its failure through the pool at all: `pg` emits 'error' on the Client itself,
    // and an EventEmitter with no 'error' listener is a `throw` that no `try` around the query can
    // catch, because it arrives on the socket's turn of the event loop rather than the caller's.
    //
    // Measured against a real Postgres: 120 concurrent writes in flight, backends terminated the way
    // a managed failover terminates them (`pg_terminate_backend`), and the whole Node process died
    // with `Unhandled 'error' event ... Emitted 'error' event on Client instance`. Not the query —
    // the PROCESS, and with it whatever application had mounted this engine.
    //
    // A failover is not an exotic event; it is the normal operating behaviour of every managed
    // Postgres. So each connection gets the same treatment the pool got: say what happened and let
    // `pg` evict it. The in-flight query still rejects at its own call site, which is unchanged and
    // is where a caller can actually do something about it.
    if (this._pool.on) {
      this._pool.on('connect', (client: PoolClientEvents) => {
        // Kept until its socket ends, for `close()` (`openClients`).
        if (client.once) { this.openClients.add(client); client.once('end', () => this.openClients.delete(client)); }
        // NO `listenerCount === 0` GUARD HERE, unlike the pool above, and the difference is the
        // whole fix. `pg` attaches its own 'error' listener to every client before handing it to
        // this event — so the guard that is correct for the pool (respect a caller's handler) read
        // as "already handled" and attached nothing. Measured: listener count is 1 at 'connect', and
        // the process still died. That internal listener serves `pg`'s own bookkeeping; it does not
        // make the emit safe for anyone else. A second listener is harmless and is what keeps the
        // emit from reaching Node's unhandled-'error' throw.
        if (client.on) {
          client.on('error', (err: Error) => {
            console.error(
              `@gnldev/durable: postgres connection lost mid-query — ${err.message}. ` +
                'The query rejects at its call site and `pg` discards this connection; the next one ' +
                'reconnects. Logged rather than rethrown: an unhandled Client error event would ' +
                'terminate the process, which is not a failure mode a database failover should have.',
            );
          });
        }
      });
    }
    // B18: every handle is the store's (store-handles.ts), in the configured database (bundled-store.ts).
    this.runs = new StoreRunJournal() as unknown as RunJournal;
    // The run journal answers for its store's liveness and durability too (see SqliteStorage).
    Object.defineProperty(this.runs, 'processLiveness', { value: () => this.processLiveness(), enumerable: false, configurable: true });
    Object.defineProperty(this.runs, 'durabilityReport', { value: () => this.durabilityReport(), enumerable: false, configurable: true });
    this.memory = new StoreMemoryHandle();
    this.vectors = new StoreVectorHandle();
    this.work = new StoreWorkHandle() as unknown as WorkStore;
    markWorkOf(this);
    this.cache = new StoreCacheHandle();
    this.meta = new StoreMetaHandle();
    // THE STORE IN THE CONFIGURED DATABASE (B18; bundled-store.ts). A HANDED POOL IS THE POOL THE STORE USES (lead
    // ruling), whether or not it says where it connects: its per-connection setup (a 'connect' handler setting
    // `search_path`, ssl and other options no derived URL carries, `application_name`), its error listeners and its size
    // are the store's — no second pool beside it. A connection string alone opens the store's own pool on it, the size
    // of the class's pool (pg's default 10; store/sql-dialect/budget.ts). Never a store in this process's memory.
    const poolMax = Number((this._pool as { options?: { max?: unknown } }).options?.max);
    const poolSize = Number.isInteger(poolMax) && poolMax > 0 ? poolMax : undefined;
    const where = opts.pool
      ? { kind: 'postgres' as const, pool: this._pool }
      : { kind: 'postgres' as const, connectionString: opts.connectionString! };
    linkBundled(this, serverStore({ ...where, ...(poolSize ? { poolSize } : {}) }, 'Postgres'), true);
    // `gnl upgrade` brings THIS database's 0.18 tables to the new store.
    setUpgradeTarget(this, where);
    linkHandles(this);
  }

  /** Opens the store (its tables made when absent); a database holding 0.18's tables is refused until `gnl upgrade`. */
  async init() {
    checkConfiguredKey();
    await bundledLinkOf(this)?.open();
  }

  async close() {
    // Its run executor in this process stops first: nothing may sweep a closed pool (executors.ts).
    await closeExecutorFor(this.runs as unknown as Parameters<typeof closeExecutorFor>[0]);
    // Then this store's liveness: no stamp is written into it from here, and its session ends with it.
    unbindLiveness(this.runs);
    await this.livenessSlot.close();
    await bundledLinkOf(this)?.close();
    if (this._pool.end) await this._pool.end();
    await this.connectionsEnded();
  }

  /** Every connection in `openClients` ended; the ones whose goodbye goes unanswered are destroyed. */
  private async connectionsEnded(): Promise<void> {
    const left = [...this.openClients];
    if (!left.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = Promise.all(left.map((c) => new Promise<void>((ok) => {
      if (!this.openClients.has(c)) return ok();
      c.once!('end', () => ok());
    })));
    const answered = await Promise.race([
      ended.then(() => true),
      new Promise<boolean>((ok) => { timer = setTimeout(() => ok(false), POOL_GOODBYE_MS); (timer as { unref?: () => void }).unref?.(); }),
    ]);
    clearTimeout(timer);
    if (!answered) for (const c of left) if (this.openClients.has(c)) { c.connection?.stream?.destroy?.(); this.openClients.delete(c); }
  }
  /** `VACUUM` (`{ full: true }`: `VACUUM FULL`) of every table of the store (PL79k); `reclaimedBytes` -1 (unknown). */
  async compact(opts?: { full?: boolean }): Promise<{ reclaimedBytes: number }> {
    refuseUnknownNames('PostgresStorage.compact', opts, COMPACT_NAMES);
    return compactStore(portOfGiven(this, 'compact').store, opts?.full === true);
  }

  /** See `Storage.adoptIntoOrg`: the store's adoption (one transaction of the store, §7e). */
  async adoptIntoOrg(orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult> {
    refuseUnknownNames('adoptIntoOrg', opts, ADOPT_INTO_ORG_NAMES);
    return adoptOnStore(this, orgId, opts);
  }

  /** See `Storage.upgrade`: this database's 0.18 tables brought to the store in place (A15). */
  async upgrade(opts?: UpgradeOptions): Promise<UpgradeReport> {
    refuseUnknownNames('PostgresStorage.upgrade', opts, UPGRADE_NAMES);
    return runStoreUpgrade('PostgresStorage', this, opts);
  }

  /**
   * H10a — DURABILITY REPORT: queries the setup ITSELF for the precondition of exactly-once ("an
   * acked write is never lost"). In multi-server production, asynchronous replication = a lost-write
   * window on failover = exactly-once CAN BE VIOLATED (see the core-hardening review) — this method surfaces
   * that before the run starts. A single node (no replica) is safe for a single worker; noted as such.
   */
  async durabilityReport(): Promise<{
    syncCommit: string;
    standbyNames: string;
    connectedStandbys: number;
    syncStandbys: number;
    safeForFailover: boolean;
    notes: string[];
  }> {
    const one = async (sql: string): Promise<string> => String((await this._pool.query(sql)).rows[0]?.v ?? '');
    const syncCommit = await one("SELECT setting AS v FROM pg_settings WHERE name = 'synchronous_commit'");
    const standbyNames = await one("SELECT setting AS v FROM pg_settings WHERE name = 'synchronous_standby_names'");
    let connectedStandbys = 0;
    let syncStandbys = 0;
    try {
      const r = await this._pool.query("SELECT COUNT(*) AS c, COUNT(*) FILTER (WHERE sync_state = 'sync') AS s FROM pg_stat_replication");
      connectedStandbys = Number(r.rows[0]?.c ?? 0);
      syncStandbys = Number(r.rows[0]?.s ?? 0);
    } catch {
      // if we lack view permission, assume 0 (noted in notes)
    }
    const notes: string[] = [];
    const syncOn = !['off', 'local'].includes(syncCommit);
    let safeForFailover = false;
    if (connectedStandbys === 0) {
      notes.push('No replica (single node): no failover scenario; sufficient for single-worker/single-node. Add a synchronous standby for multi-server production.');
    } else if (!syncOn || standbyNames.trim() === '') {
      notes.push(`ASYNCHRONOUS replication detected (synchronous_commit=${syncCommit}, standby_names='${standbyNames}') — acked CAS writes MAY BE LOST on primary failover → exactly-once can be violated. Set synchronous_commit=on + synchronous_standby_names (see README deployment notes).`);
    } else if (syncStandbys === 0) {
      notes.push('Synchronous config is present but no standby is currently in SYNC state — check replication health.');
    } else {
      safeForFailover = true;
      notes.push(`Synchronous replication active (${syncStandbys} sync standby): acked writes survive failover — live proof: test/failover-real.test.ts.`);
    }
    return { syncCommit, standbyNames, connectedStandbys, syncStandbys, safeForFailover, notes };
  }
}

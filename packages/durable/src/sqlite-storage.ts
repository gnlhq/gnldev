// @gnldev/durable/sqlite — node:sqlite (LibsqlStorage: the libSQL driver): the store in the SQLite file itself (B18). Every handle — `runs`, `memory`,
// `vectors`, `work`, `cache`, `meta` — is the store's (store-handles.ts, store-cache.ts), in the file's tables of the
// new schema; the class creates none of 0.18's tables. A file that holds 0.18's tables is refused until `gnl upgrade`
// (bundled-store.ts THE 0.18 REFUSAL). `:memory:` and '' hold an in-memory store for the instance.
import { refuseUnknownNames } from '@gnldev/options';
import { existsSync, statSync } from 'node:fs';
import { StoreMemoryHandle, StoreMetaHandle, StoreRunJournal, StoreVectorHandle, StoreWorkHandle, adoptOnStore } from './store-handles.js';
import { StoreCacheHandle } from './store-cache.js';
import { closeExecutorFor } from './executors.js';
import { sqliteLiveness, inMemoryLiveness, unbindLiveness, StoreLivenessSlot, type ProcessLiveness } from './process-liveness.js';
import { markWorkOf } from './storage.js';
import { ADOPT_INTO_ORG_NAMES, SQLITE_STORAGE_NAMES, UPGRADE_NAMES } from './option-names.js';
import { bundledLinkOf, checkConfiguredKey, linkBundled, linkHandles, openedStore, setUpgradeTarget, sqliteFileOf, sqliteStore } from './bundled-store.js';
import { engineOf } from './store/port.js';
import { portOfGiven } from './store/link.js';
import { runStoreUpgrade } from './upgrade.js';
import type { UpgradeOptions, UpgradeReport } from './upgrade.js';
import type { Storage, CapabilityMatrix, RunJournal, MemoryStore, VectorStore, WorkStore, CacheStore, MetaStore, AdoptIntoOrgResult } from './storage.js';

export interface SqliteStorageOptions {
  /**
   * This process's liveness on this database file (`sqliteLiveness`), when the store should not make its
   * own. It is THE store's liveness — every component on this store (registry, queue worker, scheduler, a
   * direct primitive) stamps and proves with it. Default: the store's own, made on first use. Closed by its
   * owner, not by the store.
   */
  liveness?: ProcessLiveness;
}

/**
 * A KNOWN LIMIT, measured rather than assumed, because it is the one way this adapter can report a
 * write as durable when it is not.
 *
 * DELETING THE DATABASE FILE WHILE THE PROCESS RUNS DOES NOT FAIL. On POSIX an open file descriptor
 * survives `unlink`, so SQLite keeps writing to a file that no longer has a name. Measured: remove
 * `runs.db`, `-wal` and `-shm` mid-run, and the next `put` returns success, the next `get` returns
 * the value, and the directory is empty. Every one of those writes disappears when the process ends.
 *
 * Not defended against here, deliberately. Detecting it means stat-ing the file on every write — a
 * syscall per journal entry to catch an operator deleting the database out from under a running
 * application. Postgres has the same shape (`DROP TABLE` under a live connection) and answers it the
 * same way: the database is infrastructure, and removing it is not an input this engine validates.
 *
 * What IS defended: a read-only file (a full disk, a permissions change) fails loudly — measured,
 * `attempt to write a readonly database`, no silent loss. And two processes on one file keep the CAS
 * contract: 40 racing `putIfMatch` calls across two connections produced exactly one winner, and 300
 * interleaved writes left the journal count exact.
 */
export class SqliteStorage implements Storage {
  readonly name = 'sqlite';
  readonly capabilities: CapabilityMatrix = { runs: 'full', memory: 'full', vectors: 'scan', work: 'full', cache: 'ttl' };
  readonly runs: RunJournal;
  readonly memory: MemoryStore;
  readonly vectors: VectorStore;
  readonly work: WorkStore;
  readonly cache: CacheStore;
  readonly meta: MetaStore;

  private readonly dbPath: string;
  /** This store's liveness: the one given (`SqliteStorageOptions.liveness`), else its own — see `StoreLivenessSlot`. */
  private readonly livenessSlot: StoreLivenessSlot<ProcessLiveness>;
  /**
   * This process's liveness on this database file (process-liveness.ts): the one the store was given, else
   * its own — one per store, made on first use and closed by `close()`; an in-memory database is one process.
   */
  processLiveness(): ProcessLiveness { return this.livenessSlot.get(); }

  /**
   * The driver the store runs on: node:sqlite here, the libSQL driver for `LibsqlStorage`. Called from the
   * constructor, before any field of a subclass is set.
   */
  protected sqliteDriver(): 'node:sqlite' | 'libsql' { return 'node:sqlite'; }

  constructor(path = ':memory:', opts: SqliteStorageOptions = {}) {
    refuseUnknownNames('SqliteStorage', opts, SQLITE_STORAGE_NAMES);
    const driver = this.sqliteDriver();
    this.dbPath = path;
    this.livenessSlot = new StoreLivenessSlot(opts.liveness, () => (this.dbPath === ':memory:' || this.dbPath === '' ? inMemoryLiveness() : sqliteLiveness(this.dbPath)));
    this.runs = new StoreRunJournal() as unknown as RunJournal;
    // The run journal answers for its store's liveness too: a registry handed only `journal: storage.runs`
    // (no storage) still finds the process lock of the database it writes to.
    Object.defineProperty(this.runs, 'processLiveness', { value: () => this.processLiveness(), enumerable: false, configurable: true });
    this.memory = new StoreMemoryHandle();
    this.vectors = new StoreVectorHandle();
    this.work = new StoreWorkHandle() as unknown as WorkStore;
    markWorkOf(this);
    this.cache = new StoreCacheHandle();
    this.meta = new StoreMetaHandle();
    // THE STORE IN THE FILE ITSELF (B18; bundled-store.ts): opened on first use; in memory for an in-memory or remote
    // database. A subclass (`LibsqlStorage`) is registered here, as the `this` this constructor builds (PL82h).
    linkBundled(this, sqliteStore(path, driver));
    // `gnl upgrade` brings THIS file's 0.18 tables to the new store (an in-memory or remote database: none).
    const file = sqliteFileOf(path);
    if (file !== undefined) setUpgradeTarget(this, { kind: 'sqlite', path: file, driver });
    linkHandles(this);
  }

  /** Opens the store (its tables made when absent); a file holding 0.18's tables is refused until `gnl upgrade`. */
  async init() {
    // THE KEY (A4): a configured key under 32 bytes refuses the boot.
    checkConfiguredKey();
    await bundledLinkOf(this)?.open();
  }

  async close() {
    // Its run executor in this process stops first: nothing may sweep a closed database (executors.ts).
    await closeExecutorFor(this.runs as unknown as Parameters<typeof closeExecutorFor>[0]);
    // Then this store's liveness: no stamp is written into it from here, and its lock file is released.
    unbindLiveness(this.runs);
    await this.livenessSlot.close();
    await bundledLinkOf(this)?.close();
  }

  /**
   * H12: reclaiming deleted space on disk (`VACUUM` of the file's store). VACUUM briefly blocks in single-writer SQLite →
   * call it during a cron/maintenance window, NOT on the hot path. (`full` is ignored: VACUUM is already complete.)
   * No-op on a `:memory:` DB.
   */
  async compact(): Promise<{ reclaimedBytes: number }> {
    const file = sqliteFileOf(this.dbPath);
    if (file === undefined) return { reclaimedBytes: 0 };
    const sizeOf = (wal: boolean) => { try { return statSync(file).size + (wal && existsSync(file + '-wal') ? statSync(file + '-wal').size : 0); } catch { return 0; } };
    const before = sizeOf(true);
    const engine = engineOf(await openedStore(portOfGiven(this, 'compact').store));
    if (engine.family === 'sql') {
      await engine.query('PRAGMA wal_checkpoint(TRUNCATE)');
      await engine.query('VACUUM');
    }
    return { reclaimedBytes: Math.max(0, before - sizeOf(false)) };
  }

  /** See `Storage.adoptIntoOrg`: the store's adoption (one transaction of the store, §7e). */
  async adoptIntoOrg(orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult> {
    refuseUnknownNames('adoptIntoOrg', opts, ADOPT_INTO_ORG_NAMES);
    return adoptOnStore(this, orgId, opts);
  }

  /** See `Storage.upgrade`: 0.18's tables of this file brought to the store in place (A15). */
  async upgrade(opts?: UpgradeOptions): Promise<UpgradeReport> {
    refuseUnknownNames('SqliteStorage.upgrade', opts, UPGRADE_NAMES);
    return runStoreUpgrade('SqliteStorage', this, opts);
  }
}

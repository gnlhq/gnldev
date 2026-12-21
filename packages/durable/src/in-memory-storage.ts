// @gnldev/durable/in-memory-storage — Reference (Map) implementation of all store ports.
// Zero-infra test storage (moat): per-storage bundles mimic this behavior.
// Correctness matters, not perf (naive filter/sort). Date.now/Math.random are free to use here (runtime code).
import { StoreCacheHandle } from './store-cache.js';
import { StoreMemoryHandle, StoreMetaHandle, StoreRunJournal, StoreVectorHandle, StoreWorkHandle, adoptOnStore } from './store-handles.js';
import { markWorkOf } from './storage.js';
import { withBirth } from './run-identity.js';
import { PROCESS_LOCAL } from './process-liveness.js';
import { runStoreUpgrade, type UpgradeOptions, type UpgradeReport } from './upgrade.js';
import { UPGRADE_NAMES } from './option-names.js';
import { inMemoryStore, linkBundled, linkHandles } from './bundled-store.js';
import type {
  Storage, CapabilityMatrix,
  RunJournal, WorkStore, AdoptIntoOrgResult } from './storage.js';
import { refuseUnknownNames } from '@gnldev/options';
import { ADOPT_INTO_ORG_NAMES } from './option-names.js';

// ── WorkStore (append-log + KV + CAS ack) ─────────────────────────────────────
const ALL_FULL: CapabilityMatrix = { runs: 'full', memory: 'full', vectors: 'full', work: 'full', cache: 'full' };

/** Reference storage providing all ports on top of Map. For tests and dev. */
export class InMemoryStorage implements Storage {
  readonly name = 'in-memory';
  readonly capabilities = ALL_FULL;
  /** See `Storage.upgrade`. A store in memory holds no 0.18 tables: every step reads not pending; the registered package steps run. */
  async upgrade(opts?: UpgradeOptions): Promise<UpgradeReport> {
    refuseUnknownNames('InMemoryStorage.upgrade', opts, UPGRADE_NAMES);
    return runStoreUpgrade('InMemoryStorage', this, opts);
  }
  // B18 (6.12 K14, K34): the store's run handle, like every bundled store's; only this process reaches it.
  readonly runs: RunJournal = new StoreRunJournal() as unknown as RunJournal;
  // B18: the kept memory and meta handles are the store's rows (store-handles.ts).
  readonly memory = new StoreMemoryHandle();
  readonly vectors = new StoreVectorHandle();
  readonly work = new StoreWorkHandle() as unknown as WorkStore;
  readonly cache = new StoreCacheHandle();
  readonly meta = new StoreMetaHandle();
  constructor() {
    Object.defineProperty(this.runs, PROCESS_LOCAL, { value: true, enumerable: true });
    withBirth(this.runs as never); // the birth a package without this one reaches through it (run-identity.ts)
    markWorkOf(this);
    // THE PORT BESIDE THE CLASS (B1; PL29): an in-memory store, so the storage and its handles resolve to one store.
    linkBundled(this, inMemoryStore());
    linkHandles(this);
  }

  /**
   * See `Storage.adoptIntoOrg`.
   *
   * Present mostly so the contract has a fast, dependency-free adapter to be TESTED against — this
   * engine does not survive a restart, so a real upgrade never happens on it. Same rules as the
   * persistent adapters: platform keys stay put, already-scoped rows are counted not moved, and it is
   * idempotent.
   */
  async adoptIntoOrg(orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult> {
    refuseUnknownNames('adoptIntoOrg', opts, ADOPT_INTO_ORG_NAMES);
    // The store's adoption, in one transaction of the store (§7e), as every bundled store's.
    return adoptOnStore(this, orgId, opts);
  }

}

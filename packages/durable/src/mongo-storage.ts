// @gnldev/durable/mongo — MongoDB implementation of every store port, for a database several processes
// and hosts share: a REPLICA SET (one node is enough). The same records, the same derived run documents
// and the same guarantees as PostgresStorage; `mongodb` is an optional peer dependency.
//
// What differs from Postgres, and why:
//  - A replica set or nothing. A claimed batch, a run's record with its run document, a thread's append
//    and an erasure that cuts into a run are each one multi-document transaction, and a standalone
//    server refuses every transaction while it takes single writes — a store on one would keep half of
//    each promise. The store and its process liveness ask the server first and refuse a standalone (and a
//    sharded cluster, whose routers do not show one another's connections) before anything is written.
//  - Transactions are snapshot reads with first-writer-wins: a transaction that writes a document another
//    one changed after its snapshot is refused (WriteConflict) and run again whole, from a new snapshot.
//    That stands for Postgres' row locks: a record and the row it replaces, a claim and its loser, a run
//    document two writers move, are each decided by the conflict, never by a read that can be stale.
//    A write that meets a document committed after its snapshot (a duplicate key) runs again the same way.
//  - Named locks have no twin, so a lock is a document every holder writes first in its transaction
//    (`gnl_locks`): a thread's append lock is the write that makes two appenders conflict, and the loser
//    waits by running again — bounded at 5 s, below run.ts's 60 s append marker, as on the SQL stores.
//  - Keys are string `_id`s, compared without a collation: by their UTF-8 bytes, the order a prefix range
//    needs (`prefixUpperBound`). Values are stored serialized, so a compare-and-set is equality on that text.
//  - The first-write order of records (`ord`) comes from one counter document, taken outside the
//    transaction as a Postgres sequence is: a number is never handed out twice, and a rolled-back write
//    leaves a gap.
//  - A process's liveness is a connection named for it (`appName`), held by a dedicated client for the
//    life of the process; another process asks the server whether that connection exists (`$currentOp`).
//    See `mongoLiveness` for what a user must be allowed to see, and for how long a cut-off host's
//    connection outlives it (the server's TCP keepalive).
//  - Vectors are scanned (the community server has no vector index): every query reads its scope's
//    documents and ranks them here. Fine for thousands of documents; use a vector database at scale.
import { StoreMemoryHandle, StoreMetaHandle, StoreRunJournal, StoreVectorHandle, StoreWorkHandle, adoptOnStore } from './store-handles.js';
import { StoreCacheHandle } from './store-cache.js';
import { requireOptionalPeer } from './optional-peer.js';
import { refuseUnknownNames } from '@gnldev/options';
import { closeExecutorFor } from './executors.js';
import { unbindLiveness, StoreLivenessSlot, livenessIdOf, LivenessUnavailableError, reconnectGraceOf, sessionSignals, proofWithin, HEARTBEAT_MS, type ProcessLiveness } from './process-liveness.js';
import {
  markWorkOf, } from './storage.js';
import type {
  AdoptIntoOrgResult, Storage, CapabilityMatrix, RunJournal, MemoryStore, VectorStore, WorkStore, CacheStore, MetaStore,
  } from './storage.js';
import { MONGO_STORAGE_NAMES, MONGO_LIVENESS_NAMES, ADOPT_INTO_ORG_NAMES, UPGRADE_NAMES } from './option-names.js';
import { runStoreUpgrade, type UpgradeOptions, type UpgradeReport } from './upgrade.js';
import { bundledLinkOf, linkBundled, linkHandles, serverStore, setUpgradeTarget } from './bundled-store.js';

// ── the driver, as this file uses it ──────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;
type Doc = Record<string, any>;
interface Driver {
  MongoClient: new (url: string, opts?: Record<string, unknown>) => Any;
  Double: new (n: number) => unknown;
}
const driver = (): Driver => requireOptionalPeer<Driver>('mongodb');

/** A database of the `mongodb` driver (`MongoClient.db()`), as far as a companion store needs it. */
export interface MongoDatabase {
  readonly databaseName: string;
  collection(name: string): Any;
  command(command: Record<string, unknown>): Promise<Any>;
}

const UNAUTHORIZED = 13;
const codeOf = (e: unknown): number | undefined => (e as { code?: number } | null)?.code;

/**
 * The database a connection string names (`mongodb://…/<database>?…`), or `override`. MongoDB defaults an
 * unnamed one to `test`, which is no place to put a deployment's records by accident: one must be named.
 */
function databaseOf(url: string, override: string | undefined, who: string): string {
  if (override !== undefined) {
    if (!override) throw new Error(`@gnldev/durable: ${who} was given an empty database name`);
    return override;
  }
  const m = /^mongodb(?:\+srv)?:\/\/[^/?]*\/([^?]*)/.exec(url);
  const name = m?.[1] ? decodeURIComponent(m[1]) : '';
  if (!name) throw new Error(`@gnldev/durable: ${who} needs a database — name it in the connection string (mongodb://…/<database>?…) or pass \`database\`.`);
  return name;
}

/**
 * The deployment a server says it is in (`hello`): a replica set member is the one kind this store runs
 * on. Asked before the first write — of the store's client and of the liveness client, each its own
 * connection — so a refused deployment holds nothing of ours.
 */
function refuseTopology(hello: Doc, who: string): void {
  if (hello.msg === 'isdbgrid') {
    throw new Error(`@gnldev/durable: ${who} reached a sharded cluster's router (mongos). This store runs on a replica set: `
      + 'its process liveness asks the server for another process\'s connection, and a router does not show the connections other routers hold. Connect to a replica set.');
  }
  if (!hello.setName) {
    throw new Error(`@gnldev/durable: ${who} reached a standalone MongoDB server, and this store needs a replica set (a single node is enough): `
      + 'a claimed batch, a record with its run document, and a thread\'s append are each one multi-document transaction, which a standalone refuses. '
      + 'Start mongod with --replSet <name> and run rs.initiate() once. Nothing was written.');
  }
}


/**
 * How long the server takes to end the connection of a host that is cut off — a partition, not a crash —
 * and so free that process's runs: TCP keepalive's time + interval x probes on the SERVER's host, which
 * no client can read. `seconds` is therefore always `null` here: said, never guessed.
 */
export type PartitionDetection = { seconds: number | null; source: 'operating system' };
const KEEPALIVE_SETTING = 'net.ipv4.tcp_keepalive_time=10, net.ipv4.tcp_keepalive_intvl=5, net.ipv4.tcp_keepalive_probes=3';
const KEEPALIVE_UNREADABLE = 'A process cut off from the server (a partition, not a crash) keeps its runs until the server ends its connection, when TCP keepalive gives up. '
  + `The server takes that from its host's operating system, which cannot be read by a client: set ${KEEPALIVE_SETTING} on the server host `
  + '(measured: its runs taken over in 13–14 s). mongod lowers a longer idle time to 300 s on its own connections, so with the Linux defaults '
  + 'a cut-off process holds its runs for about 5.5 minutes (measured: 334 s) — never run twice, but not taken over either. Not verified from here.';

/** Who a process may see (`mongoLiveness`): every user's connections, or only its own user's. */
export type ConnectionVisibility = 'every user' | 'this user';



// ── the store ──────────────────────────────────────────────────────────────────────────────────────

export interface MongoStorageOptions {
  /**
   * `mongodb://user:password@localhost:27017/database?replicaSet=rs0` — a replica set (one node is enough;
   * `directConnection=true` for a single local node). The database must be named, here or in `database`.
   */
  connectionString: string;
  /** The database, when the connection string names none (or another one, e.g. the users' `authSource`). */
  database?: string;
  /**
   * This process's liveness on this database (`mongoLiveness`), when the store cannot make its own. It is
   * THE store's liveness — every component on this store (registry, queue worker, scheduler, a direct
   * primitive) stamps and proves with it. Default: a connection the store opens from its connection string.
   * Closed by its owner, not by the store.
   */
  liveness?: MongoProcessLiveness | Promise<MongoProcessLiveness>;
}

export class MongoStorage implements Storage {
  readonly name = 'mongo';
  readonly capabilities: CapabilityMatrix = { runs: 'full', memory: 'full', vectors: 'scan', work: 'full', cache: 'ttl' };
  readonly runs: RunJournal;
  readonly memory: MemoryStore;
  readonly vectors: VectorStore;
  readonly work: WorkStore;
  readonly cache: CacheStore;
  readonly meta: MetaStore;
  private readonly client: Any;
  private readonly connectionString: string;
  private readonly dbName: string;
  /** This store's liveness: the one given (`MongoStorageOptions.liveness`), else its own connection — see `StoreLivenessSlot`. */
  private readonly livenessSlot: StoreLivenessSlot<Promise<MongoProcessLiveness>>;
  /** The database — for companion stores beside this one. */
  get db(): MongoDatabase { return this.client.db(this.dbName); }

  constructor(opts: MongoStorageOptions) {
    refuseUnknownNames('MongoStorage', opts, MONGO_STORAGE_NAMES);
    if (!opts?.connectionString) throw new Error('@gnldev/durable: MongoStorage needs a connectionString (mongodb://user:password@localhost:27017/database?replicaSet=rs0).');
    this.connectionString = opts.connectionString;
    this.dbName = databaseOf(opts.connectionString, opts.database, 'MongoStorage');
    this.livenessSlot = new StoreLivenessSlot(opts.liveness && Promise.resolve(opts.liveness), () => mongoLiveness({ connectionString: this.connectionString, database: this.dbName }));
    this.client = new (driver().MongoClient)(opts.connectionString);
    // B18: every handle is the store's (store-handles.ts), in the configured database (bundled-store.ts).
    this.runs = new StoreRunJournal() as unknown as RunJournal;
    Object.defineProperty(this.runs, 'processLiveness', { value: () => this.processLiveness(), enumerable: false, configurable: true });
    Object.defineProperty(this.runs, 'durabilityReport', { value: () => this.durabilityReport(), enumerable: false, configurable: true });
    // B18: the kept memory and meta handles are the store's rows (store-handles.ts).
    this.memory = new StoreMemoryHandle();
    this.vectors = new StoreVectorHandle();
    this.work = new StoreWorkHandle() as unknown as WorkStore;
    markWorkOf(this);
    this.cache = new StoreCacheHandle();
    this.meta = new StoreMetaHandle();
    // THE PORT BESIDE THE CLASS (B1; bundled-store.ts): the new store on this database, opened at the boot.
    linkBundled(this, serverStore({ kind: 'mongodb', connectionString: opts.connectionString, database: this.dbName }, 'MongoDB'), true);
    // B18: `gnl upgrade` brings THIS database's 0.18 collections to the new store.
    setUpgradeTarget(this, { kind: 'mongodb', connectionString: opts.connectionString, database: this.dbName });
    linkHandles(this);
  }

  /** This process's liveness on this database: the one the store was given, else a connection named for it (`mongoLiveness`), made on first use, ended by `close()`. */
  processLiveness(): Promise<MongoProcessLiveness> { return this.livenessSlot.get(); }

  /** Opens the store (its collections made when absent); a database holding 0.18's collections is refused until `gnl upgrade`. */
  async init(): Promise<void> {
    refuseTopology(await this.client.db('admin').command({ hello: 1 }), 'MongoStorage');
    await bundledLinkOf(this)!.open();
  }
  async close(): Promise<void> {
    await closeExecutorFor(this.runs as unknown as Parameters<typeof closeExecutorFor>[0]);
    unbindLiveness(this.runs);
    await this.livenessSlot.close();
    await bundledLinkOf(this)?.close();
    await this.client.close();
  }

  /**
   * The deployment's durability preconditions as this store can read them: the replica set and its
   * members, the write concern a commit waits for (`majority`, set by this store on every transaction),
   * and what it cannot read — the server host's TCP keepalive, and, until this process opens its liveness,
   * whose connections it can see.
   */
  async durabilityReport(): Promise<{
    syncCommit: string; standbyNames: string; connectedStandbys: number; syncStandbys: number; safeForFailover: boolean;
    replicaSet: string; members: number; partitionDetection: PartitionDetection; connectionVisibility: string; notes: string[];
  }> {
    const hello = await this.client.db('admin').command({ hello: 1 });
    refuseTopology(hello, 'MongoStorage');
    const hosts: string[] = [...(hello.hosts ?? []), ...(hello.passives ?? [])];
    const members = hosts.length;
    const others = hosts.filter((h) => h !== hello.me);
    const notes: string[] = [];
    let defaultWrite = 'unknown';
    try {
      const rw = await this.client.db('admin').command({ getDefaultRWConcern: 1 });
      defaultWrite = JSON.stringify(rw.defaultWriteConcern ?? {});
    } catch { notes.push('The deployment\'s default write concern is not readable by this user. This store writes every transaction with w: "majority"; its single writes use the default.'); }
    if (members < 3) notes.push(`This replica set has ${members === 1 ? 'one server' : `${members} members`}: an acknowledged write lives on ${members === 1 ? 'that server only, and is lost with its disk' : 'too few members to survive the loss of one with a majority left'}. Run three members for failover.`);
    notes.push(KEEPALIVE_UNREADABLE);
    const held = this.livenessSlot.current();
    const own = held ? await held.catch(() => undefined) : undefined;
    const connectionVisibility = own ? own.visibility : 'not checked: this process has not opened its liveness';
    return {
      syncCommit: `transactions: w=majority; default write concern: ${defaultWrite}`, standbyNames: others.join(','), connectedStandbys: others.length,
      syncStandbys: Math.max(0, Math.ceil((members + 1) / 2) - 1), safeForFailover: members >= 3,
      replicaSet: String(hello.setName), members, partitionDetection: { seconds: null, source: 'operating system' }, connectionVisibility, notes,
    };
  }

  /**
   * See `Storage.upgrade`: the upgrade from 0.18 (`UPGRADE_STEPS`) on this database, then the registered package steps.
   */
  async upgrade(opts?: UpgradeOptions): Promise<UpgradeReport> {
    refuseUnknownNames('MongoStorage.upgrade', opts, UPGRADE_NAMES);
    return runStoreUpgrade('MongoStorage', this, opts);
  }



  /**
   * See `Storage.adoptIntoOrg` and the SQL twins: one transaction over the collections of `SCOPE_TABLES`.
   * A document's `_id` cannot change, so a moved one is written under its new id and the old one deleted.
   * A transaction lives at most 60 s by the server's default (`transactionLifetimeLimitSeconds`): a store
   * too large to move in that is refused whole, never half moved.
   */
  async adoptIntoOrg(orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult> {
    refuseUnknownNames('adoptIntoOrg', opts, ADOPT_INTO_ORG_NAMES);
    // Today's tables read first (a dry run), then the store's tables in one transaction, then today's (adoption.ts).
    return adoptOnStore(this, orgId, opts);
  }


}

// ── the run journal ────────────────────────────────────────────────────────────────────────────────

export interface MongoLivenessOptions {
  /** The replica set's connection string (see `MongoStorageOptions.connectionString`). */
  connectionString: string;
  /** The database the users register in (see below), when the connection string names none. */
  database?: string;
  /** A name for this process — the prefix of its liveness id (see `postgresLiveness`). */
  id?: string;
  /** How often this process proves its own connection (and how stale a proof `confirm()` accepts); a proof not answered within one more is a lost connection. Default 1 s. */
  heartbeatMs?: number;
  /** How long a holder's connection must be gone before it reads as dead, and a live process has to open it again (see `postgresLiveness`). Default 5 s, at least 4 × `heartbeatMs`. */
  reconnectGraceMs?: number;
}

/** A process liveness on MongoDB, and which connections it can see. */
export interface MongoProcessLiveness extends ProcessLiveness {
  readonly visibility: ConnectionVisibility;
}

/** The register of the users that opened a liveness on a database, and whether each sees every user. */
const LIVENESS_USERS = 'gnl_liveness_users';
const appNameMax = 100;

/**
 * A process lock on a MongoDB replica set: a dedicated client whose one connection is named for the
 * process (`appName`), held for the life of the process. Another process asks the server whether a
 * connection of that name exists (`$currentOp` with idle connections). The server holds the connection
 * while its TCP session lives — through a freeze (a frozen process's kernel still answers on its socket)
 * — and drops it the moment the process exits or crashes (its kernel closes the socket). A PARTITIONED
 * host's connection ends only when the server's TCP keepalive gives up: the server host's
 * net.ipv4.tcp_keepalive_* — measured 13–14 s at 10 / 5 / 3. mongod lowers a longer idle time to 300 s
 * on its connections, so the Linux defaults leave a cut-off process holding its runs for ~5.5 minutes
 * (measured: 334 s): never run twice, but not taken over either. A client cannot read the setting (see
 * `durabilityReport`).
 *
 * WHO MAY SEE WHOM. A connection is visible to another user only with the `inprog` action (the
 * `clusterMonitor` role). Without it, MongoDB 8.0 shows a user its own other connections and 8.3 only the
 * connection that asks. A process that cannot see a live holder would read it as dead and run its call
 * a second time — so before it is handed out this liveness looks for its own connection from a second
 * connection, and refuses when it cannot see it; and it registers its user in `gnl_liveness_users`,
 * refusing to run beside another user when either of the two sees only its own.
 *
 * When the driver closes the connection (a network error, a failover, a pool clear) the process is not
 * gone: it opens a connection under the SAME name again, and the others read it as dead only once no
 * connection of that name has been seen for `reconnectGraceMs` (see `postgresLiveness`). `confirm()` is
 * false until it is back.
 */
export async function mongoLiveness(opts: MongoLivenessOptions): Promise<MongoProcessLiveness> {
  refuseUnknownNames('mongoLiveness', opts, MONGO_LIVENESS_NAMES);
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  if (!(heartbeatMs > 0 && heartbeatMs <= 60_000)) throw new Error(`@gnldev/durable: mongoLiveness heartbeatMs must be between 1 and 60000 ms; got ${heartbeatMs}`);
  const reconnectGraceMs = reconnectGraceOf('mongoLiveness', opts.reconnectGraceMs, heartbeatMs);
  if (!opts?.connectionString) throw new Error('@gnldev/durable: mongoLiveness needs a connectionString');
  if (opts.id !== undefined && opts.id.length > appNameMax - 40) throw new Error(`@gnldev/durable: mongoLiveness id must be at most ${appNameMax - 40} characters (it names the connection); got ${opts.id.length}`);
  const url = opts.connectionString;
  const dbName = databaseOf(url, opts.database, 'mongoLiveness');
  const { MongoClient } = driver();
  type Held = { client: Any; id: string; visibility: ConnectionVisibility; broken: boolean };
  let held: Held | undefined;
  const open = async (sid: string): Promise<Held> => {
    const client = new MongoClient(url, { appName: sid, maxPoolSize: 1, minPoolSize: 1, serverSelectionTimeoutMS: 10_000, retryReads: false, retryWrites: false });
    const h: Held = { client, id: sid, visibility: 'every user', broken: false };
    let created = 0;
    // Any sign that the one connection is not the one it was: the id is no longer this process's.
    const gone = () => { h.broken = true; if (held === h) lost(); };
    client.on('connectionCreated', () => { if (++created > 1) gone(); });
    client.on('connectionClosed', gone);
    client.on('connectionPoolCleared', gone);
    try {
      refuseTopology(await client.db('admin').command({ hello: 1 }), 'mongoLiveness');
      h.visibility = await checkVisibility(url, dbName, sid);
      if (h.broken) throw new Error('@gnldev/durable: the MongoDB liveness connection was replaced while it opened');
      return h;
    } catch (e) {
      await client.close().catch(() => undefined);
      throw e;
    }
  };
  const id = livenessIdOf(opts.id);
  held = await open(id);
  // The visibility last held: kept while a lost connection is replaced (`confirm()` is false meanwhile).
  let visibility = held.visibility;
  let healthy = true;
  let closed = false;
  let provenAt = performance.now();
  let reopening: Promise<void> | undefined;
  const signals = sessionSignals(reconnectGraceMs);
  /** The connection is gone, the process is not: it opens one under the SAME name again (see postgresLiveness). */
  function lost(): void {
    healthy = false;
    const was = held;
    held = undefined;
    void was?.client.close().catch(() => undefined);
    if (closed || reopening) return;
    reopening = (async () => {
      for (let wait = 50; !closed; wait = Math.min(wait * 2, 1_000)) {
        try {
          const next = await open(id);
          if (closed) { await next.client.close().catch(() => undefined); return; }
          held = next;
          visibility = next.visibility;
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
  const current = (): Held => {
    const h = held;
    if (!healthy || !h || h.broken) throw new LivenessUnavailableError();
    return h;
  };
  let proving: Promise<boolean> | undefined;
  /** One proof at a time, answered within a heartbeat or the connection is lost (`proofWithin`). */
  const holdsOwn = (): Promise<boolean> => proving ??= (async () => {
    const h = held;
    if (!healthy || !h || h.broken) return false;
    const ok = await proofWithin(h.client.db('admin').command({ ping: 1 }).then(() => true), heartbeatMs);
    if (h.broken || held !== h) return false;
    if (ok) { provenAt = performance.now(); signals.proven(); } else lost();
    return ok;
  })().finally(() => { proving = undefined; });
  const beat = setInterval(() => { void holdsOwn(); }, heartbeatMs);
  beat.unref?.();
  return {
    id,
    reconnectGraceMs,
    sessionSignal: signals.signal,
    get visibility() { return visibility; },
    async isAlive(other) {
      const h = current();
      if (other === h.id) return true;
      try {
        return (await connectionsNamed(h.client, other, h.visibility === 'every user')) > 0;
      } catch {
        if (held === h) lost();
        throw new LivenessUnavailableError();
      }
    },
    async confirm(maxAgeMs = heartbeatMs) {
      if (!healthy || !held || held.broken) return false;
      if (performance.now() - provenAt < maxAgeMs) return true;
      return holdsOwn();
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      signals.close();
      healthy = false;
      const h = held;
      held = undefined;
      // A connection lost silently never answers the goodbye: a heartbeat at most, then on.
      if (h) await proofWithin(h.client.close().then(() => true), heartbeatMs);
      await goneFromServer(url, id, visibility === 'every user');
    },
  };
}

/**
 * Returns once the server holds no connection named `appName`, as another connection sees it. The server
 * drops a closed connection from `$currentOp` a moment after the client closes it: measured with 12
 * processes closing at once, a closed liveness still read alive right after its close in 252 of 1,200
 * closes (raporlar/2026-10-19-mongo-close). Gives up when the server cannot be asked (it then holds no
 * connection anyone can see) or after `CLOSE_SETTLE_MS` (the others then read it alive a while longer:
 * a later takeover, never a second holder).
 */
async function goneFromServer(url: string, appName: string, allUsers: boolean): Promise<void> {
  const probe = new (driver().MongoClient)(url, { maxPoolSize: 1, serverSelectionTimeoutMS: 2_000 });
  try {
    const until = performance.now() + CLOSE_SETTLE_MS;
    while ((await connectionsNamed(probe, appName, allUsers)) > 0 && performance.now() < until) {
      await new Promise((r) => setTimeout(r, 5));
    }
  } catch { /* the server cannot be asked */ } finally {
    await probe.close().catch(() => undefined);
  }
}
const CLOSE_SETTLE_MS = 10_000;

/** How many connections named `appName` the server holds, as `client` can see them. */
async function connectionsNamed(client: Any, appName: string, allUsers: boolean): Promise<number> {
  const r = await client.db('admin').aggregate([{ $currentOp: { allUsers, idleConnections: true } }, { $match: { appName } }, { $limit: 1 }]).toArray();
  return r.length;
}

/**
 * Whether this process can see other processes' connections, answered from a second connection: it must
 * find the liveness connection `appName`. With the `inprog` action it sees every user's; without it,
 * only its own user's (where the server shows those at all). Then the register: this user is recorded,
 * and refused beside any other user when either of the two cannot see the other's connections. A refused
 * user's new entry is taken back.
 */
async function checkVisibility(url: string, dbName: string, appName: string): Promise<ConnectionVisibility> {
  const probe = new (driver().MongoClient)(url, { maxPoolSize: 1, serverSelectionTimeoutMS: 10_000 });
  try {
    let visibility: ConnectionVisibility = 'every user';
    let seen: number;
    try { seen = await connectionsNamed(probe, appName, true); } catch (e) {
      if (codeOf(e) !== UNAUTHORIZED) throw e;
      visibility = 'this user';
      seen = await connectionsNamed(probe, appName, false);
    }
    const status = await probe.db(dbName).command({ connectionStatus: 1 });
    const u = status?.authInfo?.authenticatedUsers?.[0] as { user: string; db: string } | undefined;
    const me = u ? `${u.db}.${u.user}` : '';
    if (!seen) {
      throw new Error(`@gnldev/durable: this process cannot see its own liveness connection from another connection, so it cannot see other processes' connections either: `
        + `user '${me || '(none)'}' lacks the inprog action, and this server shows such a user only the connection that asks. A process that cannot see a live holder `
        + 'would read it as dead and run its call a second time. Grant the user the clusterMonitor role (db.grantRolesToUser(user, [{ role: "clusterMonitor", db: "admin" }])). '
        + 'Refused before this process took anything.');
    }
    const users = probe.db(dbName).collection(LIVENESS_USERS);
    const r = await users.updateOne({ _id: me }, { $set: { seesAll: visibility === 'every user', at: new Date() } }, { upsert: true });
    const others = (await users.find({ _id: { $ne: me } }).toArray()) as Doc[];
    const blind = others.filter((o) => visibility !== 'every user' || !o.seesAll);
    if (blind.length) {
      if (r.upsertedCount) await users.deleteOne({ _id: me }).catch(() => undefined);
      const names = blind.map((o) => `'${o._id || '(none)'}'${o.seesAll ? '' : ' (sees only its own connections)'}`).join(', ');
      throw new Error(`@gnldev/durable: user '${me || '(none)'}'${visibility === 'every user' ? '' : ' (which sees only its own connections)'} would run beside ${names} on database '${dbName}', `
        + 'and one of them cannot see the other\'s connections: it would read the other\'s live calls as abandoned and run them a second time. '
        + 'Grant the clusterMonitor role to every user that runs processes here, or run them all as one user. '
        + `A user that no longer runs here is removed from the register with db.${LIVENESS_USERS}.deleteOne({ _id: '<user>' }). Refused before this process took anything.`);
    }
    return visibility;
  } finally { await probe.close().catch(() => undefined); }
}

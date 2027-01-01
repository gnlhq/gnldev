# `@gnldev/durable` — stores (reference)

The stores that keep GNL's state (runs, calls, threads, memory, vectors, jobs, triggers, events), the process
liveness that lets one process tell whether another is alive, and the sub-entries that carry the shared
contract. This page covers the exports of `@gnldev/durable` that are about storage, and of its sub-entries
`/contract`, `/sqlite`, `/libsql`, `/postgres`, `/mysql`, `/mongo`, `/testing`, `/queue-store`, `/scheduler-store`,
`/events-store`, `/records-store` and `/system-store`. The engine itself (`runDurable`, `createGnl`, tools) is in the
[package README](../../packages/durable/README.md).

## Which store when

You pick a store once and hand it to `createGnl({ storage })` (or to a door). Every store below gives the same
guarantees (atomic claim, compare-and-set, atomic batch, exact counters, the store's own clock): a store that
cannot is refused where it enters. What differs is who can reach it and what you install.

| Store | Use it for | Install | One process or several | Cannot |
|---|---|---|---|---|
| `InMemoryStorage` | Tests and a first run. | nothing | One process. | Keep anything after the process ends; be reached by a second process. |
| `SqliteStorage` (`/sqlite`) | One machine: a single process, or several processes on one file. | nothing (`node:sqlite`, Node 22.13+) | One file, one host. | Be shared by two hosts. |
| `LibsqlStorage` (`/libsql`) | The same as Sqlite, when you want the libSQL driver. | `libsql` | As Sqlite. | Open a remote libSQL database or an embedded replica: both are refused. |
| `PostgresStorage` (`/postgres`) | Several workers and hosts on one database. The recommended shared store. | `pg` | Many. | Hold a process lock through a transaction-mode pooler (see below). |
| `MysqlStorage` (`/mysql`) | The same, on MySQL or MariaDB. | `mysql2` | Many. | Free a cut-off host's runs sooner than the server's TCP keepalive (see the README). |
| `MongoStorage` (`/mongo`) | The same, on MongoDB. | `mongodb` | Many. | Run on a standalone server or a sharded router: a replica set is required. |

All stores report `capabilities` of `runs`, `memory`, `work` at `full`; `cache` is `ttl` on the database stores and
`full` in memory. `vectors` is `scan` on every database store: a query reads the scope's documents and ranks them in
the process. That is fine for thousands of documents, not for millions; keep a large corpus in a vector database.

How to choose:

- **One process, nothing to keep:** `InMemoryStorage`.
- **One machine, a file you can back up:** `SqliteStorage`. Several processes may open the same file.
- **More than one host:** `PostgresStorage`, `MysqlStorage` or `MongoStorage`. Take the database you already run.
  Do not use a file store for this: two hosts do not share a file lock.
- **Do not** use `InMemoryStorage` for anything a restart must survive, and do not point two hosts at one SQLite file.

The driver packages are optional peers of `@gnldev/durable`: installing GNL installs none of them. A store without
its driver says so where it is made.

### `InMemoryStorage`

```ts
import { InMemoryStorage, createGnl } from '@gnldev/durable';

const storage = new InMemoryStorage();
const gnl = createGnl({ storage, agents: {} });
```

No options. It is the reference store of the contract, for tests and development, and needs no liveness: only this
process reaches it. `upgrade()` has nothing to do on it.

### `SqliteStorage` (`@gnldev/durable/sqlite`)

```ts
import { SqliteStorage } from '@gnldev/durable/sqlite';

const storage = new SqliteStorage('./runs.db');
await storage.init(); // optional: the registry calls it when you hand the store over
```

`new SqliteStorage(path = ':memory:', opts?)`. `opts` is a `SqliteStorageOptions`, which has one field, `liveness`: a `ProcessLiveness` of your own (`sqliteLiveness(path)`)
when the store should not make its own; you close it yourself. `':memory:'` and `''` are one process (its liveness is
`inMemoryLiveness()`). On a file, the liveness is a lock file per process, in a directory beside the database.

- `init()` opens the store and makes its tables when absent. A file that holds 0.18's tables is refused until `gnl upgrade`.
- `close()` stops this process's executor and liveness, then closes the file.
- `compact()` runs `wal_checkpoint(TRUNCATE)` and `VACUUM`; it returns `{ reclaimedBytes }` (0 for `:memory:`). `VACUUM` blocks writers: run it in a maintenance window.
- `upgrade(opts?)` and `adoptIntoOrg(orgId, opts?)`: see [Upgrading](#upgrading-a-store) and [Organizations](#organizations-one-store-many-tenants).
- Deleting the database file under a running process does not fail: writes go to a file with no name and vanish when the process ends. The store does not defend against it.

### `LibsqlStorage` (`@gnldev/durable/libsql`)

`new LibsqlStorage(path = ':memory:', opts?)`. It is `SqliteStorage` on the libSQL driver: the same schema, statements,
guarantees, upgrade and liveness. It opens a **local file only**. `syncUrl` (an embedded replica), `authToken`, and a
`libsql:`, `http(s):` or `ws(s):` path are refused where the store is made, because a promise cannot be kept on
them (see the README section "A libSQL file"). `opts.liveness` is as on `SqliteStorage`; `LibsqlStorageOptions` lists
`syncUrl` and `authToken` as `never` so that passing one is a type error.

### `PostgresStorage` (`@gnldev/durable/postgres`)

```ts
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createGnl } from '@gnldev/durable';

const storage = new PostgresStorage({ connectionString: process.env.DATABASE_URL });
const gnl = createGnl({ storage, agents: {} });
```

`PostgresStorageOptions`:

| Option | Meaning |
|---|---|
| `connectionString` | The address of the database, for example `process.env.DATABASE_URL`. The store makes a `pg` `Pool` from it. |
| `pool` | Or a `pg` pool of your own (anything with `query` and `connect`). One of the two is required; the constructor throws otherwise. |
| `liveness` | A `ProcessLiveness`, or a promise of one, when the store cannot make its own. Default: a session the store opens from the pool's connection fields. You close it yourself. |

`pool` is readable on the store. The store adds an `error` listener to a pool that has none, so an idle connection's
failure is logged rather than ending the process. Methods: `init()`, `close()`, `processLiveness()`, `upgrade()`,
`adoptIntoOrg()`, `compact({ full? })` (`VACUUM`; `full: true` is `VACUUM FULL`, which locks the table: maintenance window only)
and `durabilityReport()`, which reads `synchronous_commit`, `synchronous_standby_names` and `pg_stat_replication` and
returns `{ syncCommit, standbyNames, connectedStandbys, syncStandbys, safeForFailover, notes }`.

Behind a transaction-mode pooler (PgBouncer `pool_mode=transaction`, a managed "-pooler" endpoint) a session lock lands
on a connection lent to other clients, so the liveness is refused (`TransactionPoolerError`). The store may stay on the
pooler; give it a direct URL for the liveness: `liveness: await postgresLiveness({ connectionString: DIRECT_URL })`.

### `MysqlStorage` (`@gnldev/durable/mysql`)

`new MysqlStorage(opts)`, `opts` a `MysqlStorageOptions`: `{ connectionString?, pool?, liveness? }`. One of `connectionString` or `pool` is required. The
database must exist and be named in the URL. Without a `pool`, the store opens its own `mysql2` pool of 10 connections
(`connectionLimit: 10`). `pool` is a `mysql2/promise` pool (`MysqlPool`); every connection it opens is given the store's
session settings (READ COMMITTED, strict mode). `liveness` is as on Postgres.

It refuses, when it opens, MySQL older than 8.0.16, MariaDB older than 10.6, and a server that logs with
`binlog_format = STATEMENT`. Methods: as Postgres, with `compact({ full? })` running `OPTIMIZE TABLE` (it reports
`reclaimedBytes: -1`, unknown) and `durabilityReport()` returning also `partitionDetection: { seconds, source }`
(`PartitionDetection`: `seconds` is `null` when the server's keepalive cannot be read). The README section
"MySQL and MariaDB" has the server settings that matter.

### `MongoStorage` (`@gnldev/durable/mongo`)

`new MongoStorage(opts)`, `opts` a `MongoStorageOptions`: `{ connectionString, database?, liveness? }`. `connectionString` is required and must point at a
replica set (`?replicaSet=rs0`, or `directConnection=true` for one local node). The database is named in the URL, or by
`database` when the URL names none. `db` is the database (`MongoDatabase`), for a store of your own beside it. There is no
`compact()`. `durabilityReport()` returns the set's name and member count, the write concern (`w: "majority"` on every
transaction) and `connectionVisibility`.

The store asks the server first and refuses a standalone server or a sharded cluster's router before it writes
anything. Vectors are scanned, and writes are slower than on Postgres; see the README section "MongoDB".

### Liveness: does a shared store need one?

A process is alive to the others through its liveness (`ProcessLiveness`): a Postgres advisory lock, a MySQL named
lock, a MongoDB connection named for the process, a Sqlite lock file. The built-in stores bring their own. A custom
store that other processes can reach, and that says nothing, is refused by the executor with `LivenessRequiredError`;
pass `createGnl({ liveness })` for it. A store only this process reaches uses `inMemoryLiveness()`. A liveness given to
a built-in store and another passed to `createGnl` beside it are refused (`LivenessConflictError`).

| Export | What it does |
|---|---|
| `postgresLiveness({ connectionString \| client, id?, heartbeatMs?, reconnectGraceMs? })` | A session-level advisory lock on one dedicated connection. Returns a `PgProcessSession` (a `ProcessLiveness` that also has `notify`, `listen`, `statements`). Needs a direct or session-mode connection. |
| `mysqlLiveness({ connectionString \| connection, id?, heartbeatMs?, reconnectGraceMs? })` (`/mysql`) | A named lock (`GET_LOCK`) held by one dedicated session. Lock names are server-wide; each carries a hash of its database. |
| `mongoLiveness({ connectionString, database?, id?, heartbeatMs?, reconnectGraceMs? })` (`/mongo`) | A dedicated client whose one connection is named for the process (`appName`); others look it up in `$currentOp`. Returns `MongoProcessLiveness` with `visibility`: `'every user'` or `'this user'` (`ConnectionVisibility`). The user needs the `clusterMonitor` role. |
| `sqliteLiveness(dbPath, idPrefix?)` | A lock file per process beside the database file, held by an open exclusive transaction. |
| `inMemoryLiveness(prefix?)` | A store only this process reaches. It knows only ids of this process. |

`id` is a prefix naming the process for a person; every opening adds a fresh part, so a restarted process never reuses
the id of the one it replaced. `heartbeatMs` (default 1 s) is how often a process proves its own session.
`reconnectGraceMs` (default 5 s) is how long a holder's lock must be gone before others read it as dead, and how long a
live process has to take it back; it must be at least `4 × heartbeatMs` (a smaller value, `0` included, throws). Postgres
also requires `heartbeatMs` between 1 and 8333 ms.

| Export | What it does | Who needs it |
|---|---|---|
| `ProcessLiveness` | The interface: `id`, `reconnectGraceMs?`, `sessionSignal?()`, `processOnly?`, `isAlive(id)`, `confirm(maxAgeMs?)`, `close()`. | A store author. |
| `installProcessLiveness(l)` / `processLiveness()` | Install, and read, this process's liveness for stores that have none of their own. | A host with a custom store. |
| `unbindLiveness(journal)` | Forget the store's liveness in this process. The built-in `close()` calls it. | A store that closes for good. |
| `livenessFor(journal)` | The liveness that answers for a journal's store in this process. | A store or door author. |
| `isProcessLocal(journal)` | True when the journal (or the root an organization view wraps) is the in-memory one. | A door author. |
| `bindOwnLiveness(journal)` | What a primitive called directly (`durableTool`, `durableModel`) does on its first call. | You rarely call it. |
| `procLockKey(id)` | The 63-bit key, as a decimal string, that a process id maps to for `pg_advisory_lock`. | A liveness author. |
| `beginDrain()` / `isDraining()` | Graceful drain: this process starts no new model step or tool body; running ones finish. The drain deadline is 25 s. | A host's shutdown handler. |
| `RunDrainedError` | Thrown at a step boundary while draining. Not a failure of the run: another process continues it. | Catch it, do not count it. |
| `LivenessRequiredError` | A shared store with no liveness. | |
| `LivenessConflictError` | Two livenesses offered for one store in one process. | |
| `LivenessUnavailableError` | This process's own session is gone: it cannot judge others right now. Retryable (`503`). | |
| `TransactionPoolerError` | A Postgres connection that cannot hold a process lock. | |
| `PostgresLivenessOptions`, `MysqlLivenessOptions`, `MongoLivenessOptions`, `PgProcessSession`, `MongoProcessLiveness`, `ConnectionVisibility` | Option and result types of the factories above. | |

## Leases and run locks

Small helpers on a journal (`storage.runs` or `toJournal(storage)`), for work that only one process may do at a time.
Both are judged on the store's clock, not yours.

```ts
import { acquireLease, releaseLease, readLease, acquireRunLock } from '@gnldev/durable';

if (await acquireLease(storage.runs, 'nightly-report', 'worker-1', 60_000)) {
  try { /* do the work; call acquireLease again to renew before it expires */ } finally {
    await releaseLease(storage.runs, 'nightly-report', 'worker-1');
  }
}
console.log(await readLease(storage.runs, 'nightly-report')); // { owner, expiresAt } or undefined

const lock = await acquireRunLock(storage.runs, 'run-1', 'worker-1', 30_000); // null when a live one holds it
if (lock) { await lock.renew(30_000); await lock.release(); }
```

| Export | What it does |
|---|---|
| `acquireLease(journal, key, owner, ttlMs)` | `true` when this owner now holds `key` for `ttlMs` (free, its own, or expired). `false` when another owner's lease is live. `ttlMs` must be a finite number above 0. |
| `releaseLease(journal, key, owner)` | Gives up your own lease early; never another's. |
| `readLease(journal, key)` | Who holds it, or `undefined`. For a status page, never to decide whether to act. |
| `Lease` | `{ owner, expiresAt }` (epoch ms of the store's clock). |
| `acquireRunLock(journal, runId, owner, ttlMs)` | `RunLock` or `null`. Every acquisition has a new fencing token, so a superseded owner cannot release or renew. |
| `RunLock` | `{ runId, owner, token, renew(ttlMs) → boolean, release() }`. `renew` returns `false` once the lock was lost. |

Choose the TTL longer than the interval between your attempts: an expiry mid-work hands the work to a second process.
With a process liveness installed, a holder frozen past its TTL keeps the lock and a dead one loses it at once.

## Organizations: one store, many tenants

| Export | What it does |
|---|---|
| `withOrgStorage(storage, orgId)` | A `Storage` whose every port is confined to `orgId` (its rows carry `org_id = orgId`; a store the store layer did not make is refused, not wrapped). Refuses a storage that is already scoped. `init`, `close` and `compact` are not forwarded. |
| `orgStorageScopeOf(storage)` | The organization a storage is scoped to, or `undefined` for the unscoped root. |
| `scopeConfigToOrg(config, orgId)` | A `createGnl` config confined to one organization plus the reader over its runs. The one way a door builds an organization's instance. |
| `splitMemoryForOrganization(memory, orgId)` | The organization's own copy of a `memory` object, for a host that holds the object but no config. Throws `MemoryNotSplittableError` when it cannot be split. |
| `assertMemorySplitsByOrganization(config)` | Refuses, at a door's construction, a config whose conversation store cannot be split by organization. |
| `storage.adoptIntoOrg(orgId, { dryRun?, allowUnregistered?, allowInFlight? })` | Moves rows written before organizations were configured into `orgId`. Call once, with the deployment stopped. It refuses an unregistered organization and a run still executing, and never overwrites what the organization holds (`AdoptionConflictError`). Returns an `AdoptIntoOrgResult`. |
| `ORG_KEY_PREFIX`, `orgPrefix(orgId)` | `org:` is the reserved id space (organizations' vector namespaces and pre-0.19 thread ids are `org:<id>…`); `orgPrefix` builds `org:<id>:` and is the one place an id is validated (empty or `:`-bearing ids throw). |
| `ReservedThreadIdError`, `ReservedVectorNameError` | A root-scope caller named a thread, vector namespace or id in the organizations' reserved space. |
| `MEMORY_PARTITION`, `VECTOR_PARTITION`, `VECTOR_ALL_PARTITIONS`, `MemoryPartition`, `MemoryPartitionOption`, `VectorPartitionOption`, `VectorAllPartitionsOption` | Code-only grants that let a root or organization view reach a partition. No request can carry them. |

## Upgrading a store

`await storage.upgrade(opts?)` (or `gnl upgrade`) brings a store an earlier version wrote up to this one. Run it once, by
one process, on the production database, and back up first. The README section "Upgrading a store" says what the
`format-2` step changes and which database rights it needs. `InMemoryStorage` has nothing to upgrade.

| Export | What it does |
|---|---|
| `UpgradeOptions` | `{ only?: string[], dryRun?: boolean }`. `only` names steps; a step the store does not have is refused. `dryRun` lists what is pending and writes nothing (`gnl upgrade --list`). |
| `UpgradeReport` | `{ dryRun, steps: UpgradeStepReport[] }`. |
| `UpgradeStepReport` | `{ name, description, pending?, ran, detail?, afterOlderGone?, failed?, notAttempted? }`. |
| `UpgradeStep` | A step a package registers: `name`, `description`, `pending()`, `run()`, and optionally `plan()`, `requires`, `whenNamed`, `explicit`, `afterOlderGone`. Each step must be safe to run again. |
| `UpgradeStepFactory` | `(storage) => UpgradeStep \| UpgradeStep[]`, called once at registration. |

Each step is resumable. If one throws, the steps after it are not attempted and `upgrade()` throws `UpgradeFailedError`
(with `.report` and `.step`); run it again after the cause is fixed.

## The sub-entries: who each is for

| Entry | For | What it exports |
|---|---|---|
| `@gnldev/durable` | App developers | Everything: the engine, the stores above, the liveness and lease helpers. |
| `@gnldev/durable/sqlite`, `/libsql`, `/postgres`, `/mysql`, `/mongo` | App developers | One store each (plus `mysqlLiveness`, `mongoLiveness`). Importing one loads only its own code; the driver loads when you construct the store. |
| `@gnldev/durable/testing` | Authors of a store | The conformance kit: `storageConformance`, `vectorStoreConformance`. |
| `@gnldev/durable/contract` | Authors of a package or door that sits on this one | Types, errors and a few pure functions only; nothing runs and no third-party package loads. Every name is also a root name, the same binding. The section below lists it. |
| `@gnldev/durable/queue-store`, `/scheduler-store`, `/events-store`, `/records-store`, `/system-store` | GNL's own packages (`@gnldev/queue`, `scheduler`, `events`, `evals`, `optimizer`, `lab`, `mcp`, `cache`, Studio) | Internal. Each hands one package the domain of the store a handle belongs to. Do not build on them; they change without notice. See [Internal exports](#internal-exports--do-not-build-on-these). |

### `@gnldev/durable/contract`

Import from here when you write a package or a door and need only the vocabulary. The names, by purpose:

| Group | Names |
|---|---|
| Caller and identity | `Caller`, `UserCaller`, `StaffCaller`, `UnknownCaller`, `RunIdentity`, `GnlToolContext` (what a tool's `execute` receives as `options.gnl`), `user(id, orgId?)`, `staff(orgId?)`, `STAFF`, `UNKNOWN`. A `user` with no id throws: it is a bug, not an anonymous caller. |
| Ports | `Storage`, `RunJournal`, `MemoryStore`, `VectorStore`, `WorkStore`, `CacheStore`, `MetaStore`, `Journal`, `JournalEntry`, `JournalEntryKind`, `RunSummary`, `RunStatus`, `RunOrder`, `RunListQuery`, `Page`, `ListQuery` |
| Capabilities | `CapabilityMatrix`, `CapabilityLevel` (`'full' \| 'scan' \| 'ttl' \| 'none'`), `CapabilityError`, `StoreName`, `StoreGuarantee` |
| Owner naming | `ownedName`, `ownedPrefix`, `ownerOfName`, `ownerIdProblem`, `assertOwnerId`, `assertSystemName`, `OwnerIdError`, `RESERVED_OWNER_PREFIXES`, `orgPrefix`, `ORG_KEY_PREFIX`, `orgStorageScopeOf` |
| Liveness | `ProcessLiveness`, `isProcessLocal`, `LivenessRequiredError` |
| Execution | `ExecutionGrant`, `ExecutionRevokedError`, `revokedWhy`, `continuesElsewhere`, `RevokeWhy`, `UnheededText`, `attemptEndOf`, `PollLoop`, `ReadyTaken`, `composerMark` |
| Upgrade | `UpgradeOptions`, `UpgradeReport`, `UpgradeStep`, `UpgradeStepFactory`, `UpgradeStepReport` |
| Store layer (types only) | `Store`, `StoreKind`, `Engine`, `SqlEngine`, `SqlDialect`, `SqlTx`, `SqlQuery`, `SqlDialectName`, `QueryResult`, `Row`, `MongoEngine`, `MongoTx`, `TxOptions`, `RetryReason`, `LockEntry`, `LockMode`, `TransactionLocks`, `ExactTime`, `TimeFamily`, `Money`, `KeyRing`, `Fact`, `FactValue`, `SchemaOps`, `StorePackage`, `BoundPort`, `Restriction`, `Layer`, `OpenStoreOptions` |
| Erasure | `assertRootWorkForErasure(work, who)`: refuses an organization's view of the work store in an erasure. |

`ENGINE_MINT` and `executionGrant` are not in this entry on purpose.

## Contract vocabulary for store authors

Types and helpers a store adapter or a package built on the ports uses. An app developer only meets them in error
messages and return values.

### Ports and records

| Name | What it is |
|---|---|
| `Storage` | One unit carrying all ports: `name`, `capabilities`, `runs`, `meta`, optional `memory`, `vectors`, `work`, `cache`, and optional `init`, `processLiveness`, `close`, `upgrade`, `compact`, `adoptIntoOrg`. |
| `isStorage(x)`, `portOf(source, port, where)`, `storageOf(source, where)`, `requireCapability(...)` | The one reading of "the whole storage, or one of its ports". `requireCapability` throws `CapabilityError` at wiring time, never a silent empty result. |
| `toJournal(storageOrRuns)` | The `Journal` and `JournalReader` over a store's `runs`; the argument to give `acquireLease`, `acquireRunLock` and the composable wrappers. It refuses a store that lacks a guarantee. |
| `ThreadRecord`, `MessageRecord`, `MessageAppend`, `LogRecord`, `Observation`, `RunJournal` | Records of the run journal and the conversation store. `MessageAppend` is a message on the way in: `seq` may be omitted. |
| `WorkRecord`, `CreatedRecord`, `ReadyEntry`, `ReadyItem`, `ReadyTake`, `ReadyHolder`, `ReadyHeld`, `ReadyTaken` | The work store: a log with a ready set. `appendMany` takes `WorkRecord`s; `takeReady` takes a `ReadyTake` and gives `ReadyItem`s; a holder is named by a stamp. |
| `oneExisted(result)`, `manyExisted(result, records)`, `assertUniformSeq(threadId, rows)` | Read `appendReady`/`appendMany`'s answer as a fact (`true`, `false`, or `undefined` when the store does not say). `assertUniformSeq` throws unless every message of the batch carries a `seq` or none does; it returns `true` when the store must assign the positions. |
| `VectorStore`, `VectorDoc`, `VectorItem`, `VectorMatch`, `VectorDeleteWhere`, `VectorQueryOptions` | The vector port. `VectorStore.delete` takes every given condition and refuses an empty one. |
| `SHARED_ONLY` | `visibleTo: SHARED_ONLY` narrows a query to the general shelf alone. |
| `workingMemoryScope`, `legacyWorkingMemoryScope` | Where working memory is stored, one namespace per scope; the second is where 0.6.0 kept it. |
| `OBSERVATION_VECTOR_KEY`, `VECTOR_DOCUMENT_KEY` | Metadata keys that mark an observation vector and the document a chunk belongs to. |
| `RunOutcomeRecord`, `RunKind`, `RunOwner`, `RunTarget`, `OwnerRecord`, `XidRecord`, `ModelPricing`, `RunCostOptions` | Shapes the run records carry: outcome at the terminal boundary, what a run was started for, whose it is, prices used for cost. |
| `readRunInput(journal, runId)`, `readRunMemoryContext(journal, runId)` | A run's frozen input record, and its memory context as frozen with its input, read from the store. |

### Vector rules every vector store shares

A vector store adapter calls these so that every store refuses and ranks the same way: `assertVectorDimension` (one length
per store), `assertVectorFilter` (a filter value is a scalar), `vectorWriteBatch` (checked before anything is written),
`compareVectorMatches` and `rankVectorMatches` (most similar first, equal scores by id), `vectorMetadataMatches`,
`matchFilter`, `vectorDeletePlan` and `vectorDeleteMatcher` (what a `delete` may touch), `vectorDocumentOf`,
`vectorFilterDocument`, `vectorInOrganization`, `vectorItemCopy`, `assertRootOutsideOrganizations`,
`VECTOR_OUTSIDE_ORGANIZATIONS_SQL`, `orgVectorId`.

### Errors of the store layer

| Error | Thrown when |
|---|---|
| `OrganizationNotFoundError` | A purge of an organization id that has no `organizations` row. |
| `PurgeUnfinishedRunError` | A run purge over a tree with an unfinished run; `describeUnfinished` says it in words. |
| `BatchPurgeUnfinishedError`, `BatchPurgedError` | A plan or item birth of a batch whose purge is unfinished, or a run of an already purged batch id. |
| `JobDepthRefusedError` | An enqueue with `maxDepth` refused. |
| `TriggerDefinitionConflictError` | A trigger registered with a definition that conflicts with the stored one. |
| `EventBacklogRefusedError`, `EventOwnerDeletedError` | An `emit` refused by `maxDepth`, or for an owner whose erasure mark is set. |
| `ExecutionRevokedError` | The reason a grant's signal aborts with (`revokedWhy(e)` reads it back; `continuesElsewhere` says the work goes on elsewhere). |

## Testing your own store (`@gnldev/durable/testing`)

```ts
import { describe, it } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { storageConformance } from '@gnldev/durable/testing';

storageConformance('my store', () => new InMemoryStorage(), { describe, it, ports: ['work', 'vectors', 'memory', 'upgrade'] });
```

| Export | What it does |
|---|---|
| `storageConformance(name, make, options)` | Registers the scenarios of the store's contract with your runner. Each scenario gets a fresh store from `make`. |
| `StorageConformanceOptions` | `describe`, `it`, `timeout?` (ms, enforced by the kit), `ports?`, `reopen?(s)` (a second handle on the same data, as another process would open it). |
| `StoragePort` | `'work' \| 'vectors' \| 'memory' \| 'liveness' \| 'upgrade'`. Default: all five. A named port the store lacks fails; one left out is not checked and not claimed. |
| `vectorStoreConformance`, `VectorStoreConformanceOptions`, `VectorStoreUnderTest` | The same for a vector store on its own. |

## Internal exports — do not build on these

These are exported because GNL's own packages use them, or are tagged `@internal`. They change without notice.

- **Store-layer plumbing (root and `/contract`):** `storageOfWork`, `RecallOptions`, `threadRecordOwner`, `assertRootVectorNames`, `assertRootThreadId`, `assertSameVectorOwner`, `vectorQueryScope`, `visibleToSubject`, `readRunAnswer`, `endDrain`, `holdWhile`, `settledExceptOwn`, `releaseHostHolds`, `storeLiveness`, `judgeAlive`, `HandFace`, `OpenStoreOptions`, `TxOptions`.
- **Cancel, erasure and adoption shapes:** `SweepFailure`, `UnfinishedRun`, `WaitingRun`, `WaitsFor`, `ErasedClaimKey`, `ErasureReceipt`, `BatchItemOutcome`, `StoreBatchItemOutcome`, `AuditItem`, `AuditPage`, `AuditTargetKind`, `orgLessonKey`, `personalLessonKey`, `WORKFLOW_RUN_STATUSES`.
- **Call identity across channels:** `xidKey`, `xidPlanOf`, `xidWhen`, `amountsDifferOf`, `XidPlan`.
- **`/queue-store`:** `queueOf`, `jobReadsOf`, `queuePortIsBound`, `QueueStoreOps`, `JobReads`, `JobPage`, `JobStatusRead`, `QueueOps`, `LaneCursor`, `TakenJob`, `TakeJobAnswer`, `EndJobAnswer`, `EnqueueJobAnswer`, `JobEnding`, `JobOwnerKind`, `RenewJobLeaseAnswer`, `judgeAlive`. For `@gnldev/queue`.
- **`/scheduler-store`:** `schedulerOf`, `workflowWakerOf`, `upgradeTriggersOf`, `SchedulerStoreOps`, `WorkflowWakerStore`, `DueWorkflowWait`, `SchedulerOps` and its row and answer types (`TriggerDefinition`, `TriggerRow`, `TriggerSeen`, `StoreTriggerInfo`, `StoreTriggerRef`, `FireHold`, `FireOutcome`, `BirthFireAnswer`, `CommitFireAnswer`, `ContinueDecision`, `CountEntryAnswer`, `CountHeldRunsAnswer`, `ReleaseHeldRunsAnswer`, `RegisterTriggerAnswer`, `ReleaseFireHoldAnswer`, `RetryTime`, `StoreMisfirePolicy`, `StoreTriggerKind`, `TriggerOwnerKind`, `TriggerStatus`). For `@gnldev/scheduler`.
- **`/events-store`:** `eventsOf`, `eventsRowsOf`, `openedEventsOf`, `EventsOps`, `DeliveryHolder`, `DueDelivery`, `StoreDeadEvent`, `ownStoreFormatOf`, `isStoreUpgradeRefusal`, `OwnStoreFormatAnswer`. For `@gnldev/events`; the last three are also on the queue and scheduler entries.
- **`/records-store`:** `recordsOf`, `RecordsStore` (put, append, get, list and delete a whole record by namespace and key; a person's records; a run's score memos; a thread's owner), `PersonRecordRow`, `RecordLabels`, `StoredRecord`. For evals, the optimizer, the lab and Studio.
- **`/system-store`:** `systemOf`, `SystemStoreOps`, `pinDigestOf`, `sweepExpiredCacheEverywhere`, `PinOutcome`, `RepinOutcome`. For `@gnldev/mcp` (pins) and `@gnldev/cache`.

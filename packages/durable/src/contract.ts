// @gnldev/durable/contract: the shared contract, for the packages that sit on the core package and
// need only its vocabulary: the ports (storage, journal, work, memory, vector, cache, meta), the caller
// and run-identity shapes, owner naming, capabilities, process liveness and the errors that go with them.
// It runs nothing: no timer, no lock, no store, no model call, and it loads no third-party package.
// Every name here, but the store's contract below, is a name the root entry exports, and the same binding.
// Not here, on purpose: `ENGINE_MINT` (the key that mints engine identities; doors reach it through
// `composerMark`) and `executionGrant` (it uses timers; it stays in the engine).
//
// THE STORE'S CONTRACT (plan A1, PL66i (1); CHANGELOG K1): the new port's type names, exactly the list fixed in
// store/contract-names.ts (`CONTRACT_TYPE_NAMES`). They are types only (erased: nothing of the store layer is loaded),
// and they are published here alone, not from the root entry. `Journal`, its read types (K2–K6, `RunChange`,
// `RunListQuery`, `JournalReader`) and the handles' types (K7–K12) keep their names.
export { assertRootWorkForErasure } from './contract/erase.js';
export { LivenessRequiredError } from './contract/errors.js';
export { continuesElsewhere, type ExecutionGrant, ExecutionRevokedError, revokedWhy, type RevokeWhy, type UnheededText } from './contract/execution-grant.js';
export { type Caller, type GnlToolContext, type RunIdentity, staff, STAFF, type StaffCaller, UNKNOWN, type UnknownCaller, user, type UserCaller } from './contract/identity.js';
export { type Journal, type JournalEntry, type JournalEntryKind, type RunOrder, type RunStatus, type RunSummary } from './contract/journal.js';
export { isProcessLocal, type ProcessLiveness } from './contract/liveness.js';
export { orgStorageScopeOf } from './contract/org-scope.js';
export { ORG_KEY_PREFIX, orgPrefix } from './contract/organization.js';
export { attemptEndOf } from './contract/outcome.js';
export { assertOwnerId, assertSystemName, ownedName, ownedPrefix, OwnerIdError, ownerIdProblem, ownerOfName, RESERVED_OWNER_PREFIXES } from './contract/owned-name.js';
export { type PollLoop } from './contract/polling.js';
export { type ReadyTaken } from './contract/ready.js';
export { composerMark } from './contract/run-id.js';
export { type AdoptIntoOrgResult, type CacheStore, CapabilityError, type CapabilityLevel, type CapabilityMatrix, type CreatedRecord, isStorage, type ListQuery, type LogRecord, MEMORY_PARTITION, type MemoryPartitionOption, type MemoryStore, type MessageAppend, type MessageRecord, type MetaStore, type Observation, type Page, portOf, type ReadyEntry, type ReadyHeld, type ReadyHolder, type ReadyItem, type ReadyTake, type RecallOptions, requireCapability, type RunJournal, type Storage, storageOf, storageOfWork, type StoreName, type ThreadRecord, VECTOR_ALL_PARTITIONS, VECTOR_PARTITION, type VectorAllPartitionsOption, type VectorDeleteWhere, type VectorDoc, type VectorItem, type VectorMatch, type VectorPartitionOption, type VectorQueryOptions, type VectorStore, type WorkRecord, type WorkStore } from './contract/storage.js';
export { type UpgradeOptions, type UpgradeReport, type UpgradeStep, type UpgradeStepFactory, type UpgradeStepReport } from './contract/upgrade.js';
// The new port (store/port.ts, open.ts, the dialect layer, the values).
export type { Engine, Store, StoreKind } from './store/port.js';
export type { OpenStoreOptions } from './store/open.js';
export type { QueryResult, Row, SqlDialect, SqlDialectName, SqlEngine, SqlQuery, SqlTx } from './store/sql-dialect/dialect.js';
export type { MongoEngine, MongoTx } from './store/mongo-engine.js';
export type { RetryReason, TxOptions } from './store/transaction.js';
export type { LockEntry, LockMode, TransactionLocks } from './store/lock-record.js';
export type { ExactTime, TimeFamily } from './store/time.js';
export type { Money } from './store/values.js';
export type { KeyRing } from './store/keys.js';
export type { Fact, FactValue, SchemaOps } from './store/schema/types.js';
export type { StorePackage } from './store/schema/ddl.js';
// The structural link and the views (store/link.ts, restriction.ts), and the guarantee list.
export type { BoundPort } from './store/link.js';
export type { Layer, Restriction } from './store/restriction.js';
export type { StoreGuarantee } from './store/contract-names.js';
// Kept beside them: the reader and the two types of kept signatures (journal.ts).
export type { JournalReader, RunChange, RunListQuery } from './contract/journal.js';

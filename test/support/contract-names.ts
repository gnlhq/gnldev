// The names of the shared contract, as `@gnldev/durable/contract` must expose them (see the PROPOSED
// SURFACE in packages/durable/test/contract-subpath.test.ts). One list, used by the surface test and by
// the door-package test, so the two cannot disagree about what "the contract" is.

/** Values the subpath must export: the contract primitives the door packages import today. */
export const REQUIRED_VALUES = [
  'orgPrefix', 'ownedName', 'ownedPrefix', 'ownerOfName', 'assertSystemName', 'ownerIdProblem', 'assertOwnerId', 'OwnerIdError',
  'user', 'staff', 'STAFF', 'UNKNOWN', 'composerMark',
  'requireCapability', 'CapabilityError', 'portOf', 'storageOf', 'isStorage', 'storageOfWork', 'orgStorageScopeOf',
  'isProcessLocal', 'LivenessRequiredError', 'ExecutionRevokedError', 'attemptEndOf', 'assertRootWorkForErasure',
] as const;

/** Types the subpath must export (type-only, so they are checked by the compiler, not at runtime). */
export const REQUIRED_TYPES = [
  'Storage', 'WorkStore', 'RunJournal', 'Journal', 'MemoryStore', 'VectorStore', 'CacheStore', 'MetaStore', 'LogRecord', 'WorkRecord',
  'ReadyEntry', 'Caller', 'RunIdentity', 'GnlToolContext', 'ProcessLiveness', 'PollLoop', 'ReadyTaken', 'Page',
  'UpgradeStep', 'UpgradeStepFactory', 'UnheededText', 'RunSummary', 'RunStatus', 'JournalEntry', 'ExecutionGrant', 'RevokeWhy',
] as const;

/**
 * Everything else the subpath MAY export. Anything outside REQUIRED + ALLOWED_EXTRA + OPEN is a leak.
 * Every name here, like every name in the lists above, must also be a name of the 0.18.0 root entry
 * (packages/durable/test/fixtures/root-exports-0.18.0.json) or of ROOT_NAMES_AFTER_0_18_0 below: the
 * subpath is a subset of the root, so an allow-list is never the way to add a name to it.
 */
export const ALLOWED_EXTRA = [
  'revokedWhy', 'continuesElsewhere', 'UserCaller', 'StaffCaller', 'UnknownCaller', 'JournalEntryKind', 'RunOrder',
  'ORG_KEY_PREFIX', 'RESERVED_OWNER_PREFIXES',
  'ListQuery', 'ThreadRecord', 'MessageRecord', 'Observation', 'RecallOptions', 'MEMORY_PARTITION', 'MemoryPartitionOption',
  'MessageAppend', 'VectorDoc', 'VectorItem', 'VectorMatch', 'VectorQueryOptions', 'VectorDeleteWhere', 'VECTOR_PARTITION',
  'VectorPartitionOption', 'VECTOR_ALL_PARTITIONS', 'VectorAllPartitionsOption', 'ReadyHolder', 'ReadyTake', 'ReadyHeld', 'ReadyItem',
  'CapabilityLevel', 'CapabilityMatrix', 'AdoptIntoOrgResult', 'StoreName', 'UpgradeOptions', 'UpgradeStepReport', 'UpgradeReport',
  'CreatedRecord', 'JournalReader', 'RunChange',
] as const;

/**
 * The store's contract: the new port's type names, published at `@gnldev/durable/contract` ALONE (types only, erased; packages/durable/src/contract.ts,
 * "THE STORE'S CONTRACT"), so a store author installs nothing else. They are not root names: the subpath-is-a-subset-of-the-root rule
 * has this one exception, and the root must NOT export any of them. (`JournalReader` and `RunChange` are 0.18.0 root names, kept beside them,
 * so they are in ALLOWED_EXTRA.)
 */
export const STORE_CONTRACT_TYPES = [
  'Store', 'StoreKind', 'OpenStoreOptions', 'Engine', 'SqlEngine', 'SqlDialect', 'SqlDialectName', 'SqlTx', 'SqlQuery', 'QueryResult', 'Row',
  'MongoEngine', 'MongoTx', 'TxOptions', 'RetryReason', 'LockMode', 'LockEntry', 'TransactionLocks', 'ExactTime', 'TimeFamily', 'Money', 'KeyRing',
  'SchemaOps', 'StorePackage', 'Fact', 'FactValue', 'BoundPort', 'Restriction', 'Layer', 'StoreGuarantee', 'RunListQuery',
] as const;

/**
 * Port-contract names the root entry gained after 0.18.0 that belong to the contract (the work store port's
 * `appendReady` answer). The subpath is a subset of the 0.18.0 root entry plus exactly this list, each with its
 * kind as the root exports it. A name is added here only when the root exports it too.
 */
export const ROOT_NAMES_AFTER_0_18_0: Readonly<Record<string, string>> = {
  CreatedRecord: 'type',
  // B6-S1: `gnl sweep`'s preview is the store's read of the sweep's own selection (`previewSweepRuns`, with its two result types).
  previewSweepRuns: 'function',
  SweepPreview: 'type',
  SweepPreviewRun: 'type',
};

/**
 * 0.18.0 root names removed on purpose (0.x: a break is written in the CHANGELOG, never shimmed). Each must be gone
 * from the root, and the CHANGELOG must name it.
 */
export const ROOT_NAMES_REMOVED_AFTER_0_18_0: readonly string[] = [
  // The old classes' own helpers and checks (CHANGELOG: "Removed: `composite()` ...", "Removed: the key-prefix helpers ...", "Removed: `runMigrationCheck` ...", "Removed: `parseJournalKey`", the semantic-record and cross-channel-id journal helpers).
  'composite', 'CompositeConfig', 'journalOf', 'frozenGet', 'orgSpaceSql', 'memoryPartitionOf', 'inMemoryPartition',
  'runMigrationCheck', 'tablesFromDDL', 'MigratableStorage', 'MigrationCheckResult', 'MissingColumn', 'SchemaCheckResult', 'SchemaMigrationResult',
  'parseJournalKey', 'semTombKey', 'semJudgeKey', 'SemJudgeRecord', 'writeXid', 'readXid',
  // C3 (I:75): the purge mark is the store's `organizations.purged_at`; no journal key to name any more.
  'orgPurgedKey',
  // B5-S2: a run's ending, usage and metrics are the store's rows; the journal writers are gone.
  'recordRunMetrics', 'recordRunOutcome', 'recordRunUsage', 'runCanceled', 'runStarted', 'rolloverKey',
  // B5-S2b: a held unit is a store `host` hold; an organization's registration is its store row.
  'handNamePrefix', 'ORG_RECORD_PRE',
  // B5-S2c: usage and per-run metrics are store rows; the 0.18 journal-record names behind them are gone.
  'USAGE_KEY', 'usageCountedKey', 'BUDGET_PRE', 'metricsRunKey', 'metricsDoneKey', 'metricsScoresDoneKey',
  'METRICS_RUN_PRE', 'METRICS_DONE_PRE', 'METRICS_SCORES_DONE_PRE',
  // B5-S3: a thread's messages are the store's `messages` rows; the journal-log helpers and the semantic log's key are gone.
  'appendToJournalLog', 'retractFromJournalLog', 'readJournalLog', 'JournalLogContentionError', 'JOURNAL_LOG_MAX_ATTEMPTS',
  'semanticLogKey', 'SEMANTIC_LOG_PREFIX', 'SEMANTIC_LOG_SUFFIX',
  // B12a: observational memory's observer/reflector are thread-owned builder steps on the store; the journal leaf names are gone.
  'OM_LEAVES', 'OmLeaf',
  // B12a: the root's reserved-id threads are placed by the 0.18 upgrade (U-5); the store keeps organizations apart by org_id, nothing to list.
  'findReservedRootThreads', 'ReservedRootThread',
  // B5-S4: suggestions and lessons are the store's rows; the journal key builders are gone (the lesson ids stay named by personalLessonKey/orgLessonKey).
  'suggKey', 'lessonProvenanceKey',
];

/** Open question for the architect: allowed, never required, never forbidden. */
export const OPEN = [] as readonly string[];

/** The engine, by name: what the door packages still take from the root because it RUNS something. */
export const ENGINE_NAMES = [
  'runDurable', 'createGnl', 'InMemoryStorage', 'acquireRunLock', 'createPollLoop', 'withOrgStorage', 'claimRunOwner', 'toJournal',
  'processLiveness', 'storeLiveness', 'isDraining', 'holdWhile', 'settledExceptOwn', 'refuseRunIdThatCannotBeBorn',
  'takeReadyHeld', 'letGoReady', 'reclaimReady', 'markUpgradeDue', 'clearUpgradeDue', 'durableTool', 'withOrg',
  'RunDurableArgs', 'DurableResult', 'ENGINE_MINT', 'executionGrant',
] as const;

export const ALLOWED = new Set<string>([...REQUIRED_VALUES, ...REQUIRED_TYPES, ...ALLOWED_EXTRA, ...STORE_CONTRACT_TYPES, ...OPEN]);

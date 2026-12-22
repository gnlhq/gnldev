// THE CONTRACT'S NAMES (plan A1: THE CONTRACT'S TYPE NAMES, PL66i (1); THE STRUCTURAL LINK, PL72a, PL76a;
// THE GUARANTEE LIST, PL76g, PL79n; the two counter errors, design §9f item 4): FIXED here and LISTED here, the
// list B18's verifier and section 6.12 read. Nothing here is exported from an entry point before B18 (R20).
// A test checks that every type and error name on the list is declared by the package's code.

/** The registered name of the structural link's symbol (`Symbol.for(STORE_LINK_SYMBOL_NAME)`; link.ts). */
export const STORE_LINK_SYMBOL_NAME = '@gnldev/durable.storeLink';

/**
 * The type names of the new port that B18 publishes at `@gnldev/durable/contract`, the replacement of K1, with
 * K1's `Journal` kept with the members that stay (PL75a), K2–K6 and the two read types beside them kept (PL72c,
 * PL73f), `JournalReader` kept (PL70f), and K7–K12 keeping their names as the handles' and the store's types
 * (PL69a).
 */
export const CONTRACT_TYPE_NAMES = [
  // the new port (store/port.ts, open.ts, the dialect layer, the values)
  'Store',
  'StoreKind',
  'OpenStoreOptions',
  'Engine',
  'SqlEngine',
  'SqlDialect',
  'SqlDialectName',
  'SqlTx',
  'SqlQuery',
  'QueryResult',
  'Row',
  'MongoEngine',
  'MongoTx',
  'TxOptions',
  'RetryReason',
  'LockMode',
  'LockEntry',
  'TransactionLocks',
  'ExactTime',
  'TimeFamily',
  'Money',
  'KeyRing',
  'SchemaOps',
  'StorePackage',
  'Fact',
  'FactValue',
  // the structural link and the views (store/link.ts, restriction.ts)
  'BoundPort',
  'Restriction',
  'Layer',
  'StoreGuarantee',
  // kept: K1 (with the members that stay) and the reader
  'Journal',
  'JournalReader',
  // kept: K2–K6 and the two types of kept signatures
  'JournalEntry',
  'JournalEntryKind',
  'RunOrder',
  'RunStatus',
  'RunSummary',
  'RunChange',
  'RunListQuery',
  // kept names, changed types: K7–K11 the handles, K12 the store a door accepts
  'RunJournal',
  'WorkStore',
  'MemoryStore',
  'CacheStore',
  'MetaStore',
  'Storage',
] as const;
export type ContractTypeName = (typeof CONTRACT_TYPE_NAMES)[number];

/**
 * THE GUARANTEE LIST: the new contract's guarantees, the members `JOURNAL_GUARANTEES` reports once rewired.
 * None names a removed key method. Each is checked by the port's code (guarantees.ts).
 */
export const STORE_GUARANTEES = ['atomicClaim', 'compareAndSet', 'atomicBatch', 'exactCounters', 'storeClock'] as const;
export type StoreGuarantee = (typeof STORE_GUARANTEES)[number];

/** The names of the guarantee API, kept (PL79n). */
export const GUARANTEE_API_NAMES = ['missingGuarantees', 'JOURNAL_GUARANTEES', 'JournalGuarantee', 'assertJournalGuarantees'] as const;

/** The typed errors whose names are fixed here (design §9f item 4; §8 "a developer's counter"). */
export const CONTRACT_ERROR_NAMES = {
  /** A developer's counter key of an engine family. */
  engineFamilyCounterKey: 'CounterKeyReservedError',
  /** A counter delta that is not a finite number. */
  nonFiniteDelta: 'CounterDeltaNotFiniteError',
} as const;

/**
 * The whole list, in one value.
 * @internal — the fixed names of the store's contract, read by the release's surface check; not a host API.
 */
export const CONTRACT_NAME_LIST = Object.freeze({
  symbol: STORE_LINK_SYMBOL_NAME,
  types: CONTRACT_TYPE_NAMES,
  guarantees: STORE_GUARANTEES,
  guaranteeApi: GUARANTEE_API_NAMES,
  errors: CONTRACT_ERROR_NAMES,
});

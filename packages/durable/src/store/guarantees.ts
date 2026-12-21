// THE GUARANTEE LIST of the new contract (design §9f item 8; plan PL76g, PL79n): the promises the engine builds
// on a store, each checked here by the port's own code against the store's connection. Today's
// `missingGuarantees`, `JOURNAL_GUARANTEES`, `JournalGuarantee` and `assertJournalGuarantees` keep their names
// and, when they are rewired (B18), report these members; no member names a removed key method.
import { STORE_GUARANTEES, type StoreGuarantee } from './contract-names.js';
import { engineOf, type Engine, type Store } from './port.js';
import { tablesOfPackage } from './schema/ddl.js';

/** How the port checks each guarantee on a store's connection. */
const CHECKS: { readonly [G in StoreGuarantee]: (e: Engine) => boolean } = {
  // An atomic claim (exactly-once): a first-wins insert of the dialect (ON CONFLICT, or lock-first on MySQL),
  // which tells a duplicate key; MongoDB's unique key with its duplicate-key error.
  atomicClaim: (e) => (e.family === 'sql' ? (e.dialect.firstWins === 'on-conflict' || e.dialect.firstWins === 'lock-first') && typeof e.dialect.isDuplicateKey === 'function' : typeof e.coll === 'function'),
  // A compare-and-set (a lock or an attempt taken over once): a locking read inside a transaction.
  compareAndSet: (e) => (e.family === 'sql' ? typeof e.dialect.lockSuffix === 'function' : typeof e.transaction === 'function'),
  // An atomic batch: one transaction, run again whole on a conflict.
  atomicBatch: (e) => typeof e.transaction === 'function',
  // Exact counters: the `counters` table is a core table (created with every store).
  exactCounters: () => tablesOfPackage('core').includes('counters'),
  // The store's own clock: STORE_NOW() of the dialect; `$$NOW` on MongoDB.
  storeClock: (e) => (e.family === 'sql' ? typeof e.dialect.storeNow === 'string' && e.dialect.storeNow.length > 0 : true),
};

/** The guarantees of the new contract `store` does not give (`[]` for every bundled store). */
export function missingStoreGuarantees(store: Store): StoreGuarantee[] {
  const e = engineOf(store);
  return STORE_GUARANTEES.filter((g) => !CHECKS[g](e));
}

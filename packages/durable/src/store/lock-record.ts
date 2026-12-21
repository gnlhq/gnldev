// THE LOCK RECORD (plan PL8): per transaction, each row lock the store layer means to take, in the order it
// takes them (table, key, shared or exclusive, its place in the transaction), on every store
// implementation. A test reads the order from this record, not from statement text.
//
// The record is written by the store layer itself, at the call that takes the lock (`lockedRead`,
// `firstWinsInsert`, and their MongoDB forms), so it says what the code means, on every store alike: on
// SQLite, where `BEGIN IMMEDIATE` holds the whole file and no row lock exists, and on MongoDB, where a write
// conflict stands in for a row lock, the record still names the row the code would lock.

export type LockMode = 'shared' | 'exclusive';

export interface LockEntry {
  /** Its place in the transaction, from 0. */
  readonly place: number;
  /** The table's short name (`store_facts`, not `gnl_store_facts`). */
  readonly table: string;
  /** The row's key values, in the order of the table's key. */
  readonly key: readonly unknown[];
  readonly mode: LockMode;
}

/** One attempt of one transaction: its locks, and how the attempt ended. */
export interface TransactionLocks {
  /** The label the caller gave the transaction (`transaction(fn, { label })`), if any. */
  readonly label: string | undefined;
  /** 1 for the first attempt; a retried transaction has one record per attempt. */
  readonly attempt: number;
  readonly outcome: 'committed' | 'rolled-back';
  readonly locks: readonly LockEntry[];
}

/** The recorder of one attempt; the transaction helper makes one per attempt. */
export class LockRecorder {
  private readonly entries: LockEntry[] = [];
  note(table: string, key: readonly unknown[], mode: LockMode): void {
    this.entries.push(Object.freeze({ place: this.entries.length, table, key: Object.freeze([...key]), mode }));
  }
  get locks(): readonly LockEntry[] { return this.entries; }
}

/** Who listens to an engine's transactions: a test's `observeLocks`. */
export class LockLog {
  private readonly listeners = new Set<(t: TransactionLocks) => void>();
  /** Whether anyone listens (a store with no listener keeps nothing). */
  get active(): boolean { return this.listeners.size > 0; }
  emit(t: TransactionLocks): void { for (const l of this.listeners) l(t); }
  /** Every attempt of every transaction from now on, until `stop()`. */
  observe(): { readonly transactions: TransactionLocks[]; stop(): void } {
    const transactions: TransactionLocks[] = [];
    const l = (t: TransactionLocks) => { transactions.push(t); };
    this.listeners.add(l);
    return { transactions, stop: () => { this.listeners.delete(l); } };
  }
}

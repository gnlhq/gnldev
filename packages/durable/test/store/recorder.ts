// THE STATEMENT RECORDER (plan §2.8 "Statement counts", A0's instrument, built at its first user, A2; test
// infrastructure, not published). Per operation and per transaction, every statement a store issued, readable by a
// test, on every store: the SQL text with its parameters and the tables it names (Postgres, MySQL, MariaDB, SQLite),
// or MongoDB's driver call (`<collection>.<method>`) with its arguments and its collection.
//
// HOW: it sits on THE STORE LAYER'S FAULT INJECTION (faults.ts): the store is opened with the fault seams, which
// wrap the connection the store layer itself runs on (`openStore`'s `seams.faults.engine`) and each domain's
// operations (`seams.faults.domain`), so a statement is known by the operation that sent it, and the transaction
// helper's attempt that ran it is known by the wrapped transaction. Nothing passes outside the recorder: the
// domain code has no other connection.
import { openWithFaults, type FaultyStore, type StatementRecord } from './faults.js';
import type { Target } from './harness.js';
import type { OpenStoreOptions } from '../../src/store/open.js';

/** One attempt of one transaction, with its statements in order. */
export interface RecordedTransaction {
  readonly id: number;
  readonly label: string | undefined;
  readonly attempt: number;
  readonly statements: readonly StatementRecord[];
}

export interface RecordedStore extends FaultyStore {
  /** The statements of `operation` since `mark()` (or since the store opened). */
  since(operation: string, mark?: number): StatementRecord[];
  /** The transactions (each attempt) `operation` ran since `mark`, each with its statements. */
  transactions(operation: string, mark?: number): RecordedTransaction[];
  /** A place in the record: what a later `since` / `transactions` starts from. */
  mark(): number;
}

/** Groups statements into their transactions' attempts (statements outside a transaction are left out). */
export function byTransaction(statements: readonly StatementRecord[]): RecordedTransaction[] {
  const out = new Map<number, { id: number; label: string | undefined; attempt: number; statements: StatementRecord[] }>();
  for (const s of statements) {
    if (!s.tx) continue;
    let t = out.get(s.tx.id);
    if (!t) out.set(s.tx.id, (t = { ...s.tx, statements: [] }));
    t.statements.push(s);
  }
  return [...out.values()];
}

/** Opens the target's store with the recorder in its connection. */
export async function openRecorded(target: Target, extra: Partial<OpenStoreOptions> = {}): Promise<RecordedStore> {
  const f = await openWithFaults(target, [], extra);
  const since = (op: string, mark = 0) => f.statements.slice(mark).filter((s) => s.operation === op);
  return {
    ...f,
    since,
    transactions: (op, mark = 0) => byTransaction(since(op, mark)),
    mark: () => f.statements.length,
  };
}

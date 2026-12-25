// THE TRANSACTION HELPER every package of the store layer uses: run a function in one transaction, and run
// the WHOLE transaction again when the store rolled it back as a conflict (design §1 and §9e):
//   - a deadlock (Postgres 40P01, MySQL/MariaDB 1213) or a serialization failure (Postgres 40001);
//   - a duplicate key (Postgres 23505, MySQL/MariaDB 1062, MongoDB 11000): the lock-first insert's race, two
//     creators of one key, where the loser's retry reads the winner's committed row;
//   - SQLite's busy file (SQLITE_BUSY at BEGIN IMMEDIATE, after the connection's own busy wait);
//   - MongoDB's TransientTransactionError (a write conflict with another transaction).
// BOUNDED (stated), per engine family: a SQL store at most TX_RETRY.maxAttempts attempts and TX_RETRY.budgetMs
// of elapsed time (a SQL conflict is a deadlock the server already broke, rare and resolved by one rerun);
// MongoDB at most MONGO_TX_RETRY.budgetMs, with no count of its own, as today's MongoDB store (`mongo-storage.ts`
// `transact`: a 60 s budget and no attempt limit), because a MongoDB write conflict is not a wait but an
// immediate refusal, so N writers of one document roll back up to N - 1 times each before the last one commits
// (20 racers on one run exceed 8 attempts). Between attempts a random pause (jitter), on MongoDB today's
// `random() * min(50, 1 + 3k)` ms. After the bound the last error is thrown inside a StoreContendedError, and
// nothing of the transaction was written. `fn` may run several times, so everything it decides it decides
// from what it reads inside the transaction.
import { StoreContendedError } from './errors.js';
import { LockLog, LockRecorder } from './lock-record.js';

export type RetryReason = 'deadlock' | 'serialization' | 'duplicate' | 'busy' | 'transient';

/** The bound of a whole-transaction retry, and its pause before attempt `attempt + 1` (a random part: jitter). */
export interface RetryBound {
  readonly maxAttempts: number;
  readonly budgetMs: number;
  pauseMs(attempt: number): number;
}

/** The bound of the whole-transaction retry on the SQL stores. */
export const TX_RETRY: RetryBound = Object.freeze({ maxAttempts: 8, budgetMs: 30_000, pauseMs: (attempt: number) => Math.random() * Math.min(50, 2 * attempt * attempt) });

/** MongoDB's: today's MongoDB store's (`mongo-storage.ts` `TX_BUDGET_MS`, `pause`), no attempt count. */
export const MONGO_TX_RETRY: RetryBound = Object.freeze({ maxAttempts: Number.POSITIVE_INFINITY, budgetMs: 60_000, pauseMs: (attempt: number) => Math.random() * Math.min(50, 1 + 3 * (attempt - 1)) });

/**
 * @internal — passed by gnl's own store code (durable's, auth-ee's staff store) to an engine's `transaction`; no host
 * runs a store transaction, and the type is published only as a name of the store's contract (`@gnldev/durable/contract`).
 */
export interface TxOptions {
  /** A name for the transaction in the lock record. */
  readonly label?: string;
  /** Fewer attempts than the engine's bound (never more). */
  readonly maxAttempts?: number;
  /**
   * The body makes ONE statement and nothing after it depends on a rollback: an engine may run it on its own, without
   * BEGIN and COMMIT (Postgres does). Retried and recorded as any transaction; a second statement is refused.
   */
  readonly single?: boolean;
}

/** What an engine provides: one attempt (begin, body, commit; rolled back when it throws), its error classes, its bound. */
export interface AttemptRunner<Tx> {
  attempt<T>(fn: (tx: Tx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T>;
  classify(err: unknown): RetryReason | undefined;
  /** The engine's retry bound (default TX_RETRY). */
  readonly bound?: RetryBound;
  /**
   * Asked once per transaction: what to do after a rolled-back attempt that will run again, before its pause (MongoDB
   * ends a transaction nobody is left to finish, `mongo-engine.ts`, one look per client). It is awaited, and it does not throw.
   */
  beforeRerun?(): (reason: RetryReason, err: unknown) => Promise<void>;
}

export async function runTransaction<Tx, T>(runner: AttemptRunner<Tx>, log: LockLog, fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const bound = runner.bound ?? TX_RETRY;
  const max = Math.max(1, Math.min(opts.maxAttempts ?? bound.maxAttempts, bound.maxAttempts));
  const pause = (attempt: number) => new Promise<void>((r) => setTimeout(r, bound.pauseMs(attempt)));
  const t0 = performance.now();
  const beforeRerun = runner.beforeRerun?.();
  for (let attempt = 1; ; attempt++) {
    const locks = new LockRecorder();
    try {
      const out = await runner.attempt(fn, locks, attempt);
      if (log.active) log.emit({ label: opts.label, attempt, outcome: 'committed', locks: locks.locks });
      return out;
    } catch (err) {
      if (log.active) log.emit({ label: opts.label, attempt, outcome: 'rolled-back', locks: locks.locks });
      const reason = runner.classify(err);
      if (reason === undefined) throw err;
      if (attempt >= max || performance.now() - t0 >= bound.budgetMs) throw new StoreContendedError(reason, attempt, err);
      if (beforeRerun) await beforeRerun(reason, err);
      await pause(attempt);
    }
  }
}

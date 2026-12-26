// SQLITE_BUSY retry (the store's transaction helper, store/transaction.ts, and the SQLite dialect's `classify`): a
// TRANSIENT lock must be absorbed, a PERMANENT one must still THROW, and nothing else may ever be retried. The 0.18
// storage's own statement-level retry wrapper (`BusyRetryDatabase`) is gone with the key-value port: a store's every write is
// a transaction, and the whole transaction is run again (bounded by TX_RETRY).
//
// WHY FAULT INJECTION AND NOT A REAL LOCK: a real second connection holding the write lock cannot exercise this code at
// all — the engine's own `busy_timeout = 5000` would either outlast the lock (the statement then simply succeeds, no retry
// involved) or block the thread for 5s per attempt. The retry exists precisely for the cases where the engine hands BACK
// SQLITE_BUSY, so the only way to test it deterministically is to make a statement return exactly that. The store's own
// fault injection (test/store/faults.ts) fails the CHOSEN statement of a CHOSEN operation with node:sqlite's own error
// shape (errcode 5 / 'database is locked'); every other statement goes straight to the real engine, so all assertions
// about the resulting DATA are made against real SQLite state, not against a mock.
// The end-to-end proof that this fixes real contention is multi-process-race.test.ts (two OS processes, untouched).
import { describe, it, expect } from 'vitest';
import { LEGS } from './store/harness.js';
import { openWithFaults, type FaultyStore } from './store/faults.js';
import { StoreContendedError } from '../src/store/errors.js';
import { TX_RETRY } from '../src/store/transaction.js';

/** node:sqlite's own SQLITE_BUSY shape (verified against a real cross-process failure). */
function busyError(): Error {
  return Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked' });
}
/** A NON-transient error, for the "must not be retried" case. */
function constraintError(): Error {
  return Object.assign(new Error('UNIQUE constraint failed: gnl_store_steps.step'), { code: 'ERR_SQLITE_ERROR', errcode: 19, errstr: 'constraint failed' });
}

const OP = 'schema.recordDebtNote';
const note = (name: string) => ({ step: name, blockedBy: 'x' });
const names = async (f: FaultyStore) => (await f.store.schema.readSteps()).map((s) => s.step).sort();
/** Statements are counted from 1 across the attempts of one call: `count` busy faults, one per statement, make `count` attempts fail (a note is one statement per attempt). */
const failFirst = (f: FaultyStore, count: number, make: () => Error) => {
  for (let i = 1; i <= count; i++) f.arm({ operation: OP, statement: i, mode: { kind: 'throw', error: make() } });
};

for (const leg of LEGS.filter((l) => l.name.startsWith('sqlite'))) {
  describe(`SQLITE_BUSY: bounded retry (transient absorbed, permanent still throws) — ${leg.name}`, () => {
    const cell = (name: string, fn: (f: FaultyStore) => Promise<void>) => it(name, async () => {
      const f = await openWithFaults(await leg.fresh());
      try { await fn(f); } finally { await f.store.close(); }
    });

    cell('transient BUSY on a write → the write SUCCEEDS and the data is correct, once', async (f) => {
      failFirst(f, 1, busyError);
      await f.store.schema.recordDebtNote(note('busy-k1'));        // absorbed, not surfaced
      expect(await names(f)).toEqual(['busy-k1']);
      expect(f.of(OP).filter((s) => s.fault === 'throw')).toHaveLength(1);
      expect(new Set(f.of(OP).map((s) => s.tx?.attempt)).size).toBe(2); // the failed attempt + the one that landed
    });

    cell('transient BUSY on the first statement, three times in a row → three restarts, nothing applied twice', async (f) => {
      failFirst(f, 3, busyError);
      await f.store.schema.recordDebtNote(note('busy-k2'));
      expect(await names(f)).toEqual(['busy-k2']);
      expect(Math.max(...f.of(OP).map((s) => s.tx?.attempt ?? 0))).toBe(4); // 3 BUSY + the one that landed
    });

    cell('transient BUSY on the LAST statement of a multi-statement transaction (its earlier writes ran) → the transaction restarts from scratch, nothing applied twice', async (f) => {
      const END = 'schema.recordStepEnd';
      const step = (name: string) => ({ step: name, outcome: 'done' as const });
      await f.store.schema.recordStepEnd(step('probe'));
      const n = f.of(END).length;
      expect(n).toBeGreaterThan(1);
      f.statements.length = 0;
      f.arm({ operation: END, statement: n, mode: { kind: 'throw', error: busyError() } });
      await f.store.schema.recordStepEnd(step('busy-k3'));
      expect(await names(f)).toEqual(['busy-k3', 'probe']);           // ONE row of the retried write
      expect(f.of(END).filter((s) => s.fault === 'throw')).toHaveLength(1);
      expect(Math.max(...f.of(END).map((s) => s.tx?.attempt ?? 0))).toBe(2);
    });

    cell('PERMANENT BUSY → still THROWS (StoreContendedError, the busy error as its cause) after a bounded number of attempts, and leaves nothing behind', async (f) => {
      failFirst(f, TX_RETRY.maxAttempts + 4, busyError);
      const t0 = Date.now();
      const err = await f.store.schema.recordDebtNote(note('busy-permanent')).catch((e) => e);
      const elapsed = Date.now() - t0;
      expect(err).toBeInstanceOf(StoreContendedError);
      expect(String((err as Error).cause)).toMatch(/database is locked/);
      const attempts = Math.max(...f.of(OP).map((s) => s.tx?.attempt ?? 0));
      expect(attempts).toBeGreaterThan(1);                  // it DID retry
      expect(attempts).toBeLessThanOrEqual(TX_RETRY.maxAttempts); // …but a bounded number of times
      // wall-clock bound: the retries of a busy database are bounded in time as well as in number.
      expect(elapsed).toBeLessThan(5_000);                  // and within the time bound
      expect(await names(f)).not.toContain('busy-permanent'); // the failed write left NOTHING behind
    });

    cell('a NON-BUSY error (constraint) is NOT retried — it throws on the first attempt', async (f) => {
      failFirst(f, TX_RETRY.maxAttempts + 4, constraintError);
      await expect(f.store.schema.recordDebtNote(note('busy-constraint'))).rejects.toThrow(/UNIQUE constraint failed/);
      expect(f.of(OP).filter((s) => s.fault === 'throw')).toHaveLength(1); // masking real errors behind a retry storm is the thing to avoid
      expect(await names(f)).not.toContain('busy-constraint');
    });

    cell('CAS semantics survive a retry: a competitor that wins while the retrier is locked out makes the retrier LOSE', async (f) => {
      const FIRST = 'schema.insertFactFirstWins';
      // A's first attempt gets BUSY. The moment the engine reads that error (the helper classifies it), B, the competitor,
      // is queued for the SAME key: it runs before A's next attempt, which starts only after A's backoff pause.
      let b: Promise<string> | undefined;
      const busy = busyError();
      Object.defineProperty(busy, 'errcode', { get: () => { b ??= f.store.schema.insertFactFirstWins('busy:cas', { value: 'B' }); return 5; } });
      f.arm({ operation: FIRST, statement: 1, mode: { kind: 'throw', error: busy } });
      const aWon = await f.store.schema.insertFactFirstWins('busy:cas', { value: 'A' });
      expect(b, 'the competitor was started during the lock-out').toBeDefined();
      // The retry reports the TRUTH: A's earlier attempt wrote nothing, so B is the single winner.
      expect(await b).toBe('inserted');
      expect(aWon).not.toBe('inserted');
      expect((await f.store.schema.readFact('busy:cas'))?.value).toBe('B');
      // And a second claim by A (no fault at all) still loses: exactly one winner per key, always.
      expect(await f.store.schema.insertFactFirstWins('busy:cas', { value: 'A' })).toBe(aWon);
      expect((await f.store.schema.readFact('busy:cas'))?.value).toBe('B');
    });
  });
}

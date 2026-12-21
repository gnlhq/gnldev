// THE TRANSACTION HELPER (A1): the WHOLE transaction runs again after a deadlock (injected, and a real one on
// the servers that have row locks), bounded; an error that is no conflict is thrown at once; a rolled-back
// attempt leaves nothing written. THE LOCK RECORD names each row lock in order, on every store.
import { describe, expect, it } from 'vitest';
import { LEGS, legIt, inTx, deadlockError } from './harness.js';
import { observeLocks } from '../../src/store/port.js';
import { StoreContendedError } from '../../src/store/errors.js';
import { MONGO_TX_RETRY, TX_RETRY, runTransaction } from '../../src/store/transaction.js';
import { LockLog } from '../../src/store/lock-record.js';

describe('the retry loop, as a function', () => {
  it('runs a conflicting body again up to the bound, then throws StoreContendedError with the last error as cause', async () => {
    let calls = 0;
    const conflict = new Error('conflict');
    const runner = { classify: (e: unknown) => (e === conflict ? 'deadlock' as const : undefined), attempt: async () => { calls++; throw conflict; } };
    const err = await runTransaction(runner, new LockLog(), async () => undefined).catch((e) => e);
    expect(err).toBeInstanceOf(StoreContendedError);
    expect((err as StoreContendedError).attempts).toBe(TX_RETRY.maxAttempts);
    expect((err as Error).cause).toBe(conflict);
    expect(calls).toBe(TX_RETRY.maxAttempts);
  });
  it('MongoDB\'s bound is today\'s MongoDB store\'s: no attempt count within 60 s, a jittered pause of at most 50 ms', async () => {
    expect(MONGO_TX_RETRY.budgetMs).toBe(60_000);
    expect(MONGO_TX_RETRY.maxAttempts).toBe(Number.POSITIVE_INFINITY);
    for (let a = 1; a <= 40; a++) expect(MONGO_TX_RETRY.pauseMs(a)).toBeLessThanOrEqual(Math.min(50, 1 + 3 * (a - 1)));
    // 30 conflicts in a row (beyond the SQL bound of 8): the 31st attempt commits.
    let calls = 0;
    const conflict = new Error('write conflict');
    const runner = { bound: MONGO_TX_RETRY, classify: (e: unknown) => (e === conflict ? 'transient' as const : undefined), attempt: async <T>() => { calls++; if (calls <= 30) throw conflict; return 'ok' as T; } };
    expect(await runTransaction(runner, new LockLog(), async () => undefined)).toBe('ok');
    expect(calls).toBe(31);
    // A caller's own smaller bound still holds.
    calls = 0;
    const err = await runTransaction({ ...runner, attempt: async () => { calls++; throw conflict; } }, new LockLog(), async () => undefined, { maxAttempts: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(StoreContendedError);
    expect(calls).toBe(3);
  });
  it('an error that is no conflict is thrown at the first attempt', async () => {
    let calls = 0;
    const boom = new Error('boom');
    const runner = { classify: () => undefined, attempt: async () => { calls++; throw boom; } };
    await expect(runTransaction(runner, new LockLog(), async () => undefined)).rejects.toBe(boom);
    expect(calls).toBe(1);
  });
});

for (const leg of LEGS) {
  describe(`the transaction helper on ${leg.name}`, () => {
    legIt(leg, 'a deadlock on the first attempt: the whole transaction runs again, the first attempt\'s write is gone', async () => {
      const s = await (await leg.fresh()).open();
      const log = observeLocks(s);
      const seen: Array<string | null | undefined> = [];
      const out = await inTx(s, async (io) => {
        seen.push(await io.readFactValue('retry:a'));
        await io.insertFact('retry:a', { value: `attempt ${io.attempt}` });
        if (io.attempt === 1) throw deadlockError(s.kind);
        return io.attempt;
      }, { label: 'retry' });
      log.stop();
      expect(out).toBe(2);
      expect(seen).toEqual([undefined, undefined]); // the second attempt does not see the first one's insert
      expect((await s.schema.readFact('retry:a'))?.value).toBe('attempt 2');
      expect(log.transactions.filter((t) => t.label === 'retry').map((t) => [t.attempt, t.outcome])).toEqual([[1, 'rolled-back'], [2, 'committed']]);
      await s.close();
    });

    legIt(leg, 'a conflict on every attempt: bounded, StoreContendedError, nothing written', async () => {
      const s = await (await leg.fresh()).open();
      let calls = 0;
      const err = await inTx(s, async (io) => { calls++; await io.insertFact('retry:b', { value: 'x' }); throw deadlockError(s.kind); }, { maxAttempts: 3 }).catch((e) => e);
      expect(err).toBeInstanceOf(StoreContendedError);
      expect(calls).toBe(3);
      expect(await s.schema.readFact('retry:b')).toBeUndefined();
      await s.close();
    });

    legIt(leg, 'an error that is no conflict: thrown at once, nothing written', async () => {
      const s = await (await leg.fresh()).open();
      let calls = 0;
      await expect(inTx(s, async (io) => { calls++; await io.insertFact('retry:c', { value: 'x' }); throw new Error('not a conflict'); })).rejects.toThrow('not a conflict');
      expect(calls).toBe(1);
      expect(await s.schema.readFact('retry:c')).toBeUndefined();
      await s.close();
    });

    legIt(leg, 'THE LOCK RECORD: a known two-row transaction names both rows, in order, with their modes', async () => {
      const s = await (await leg.fresh()).open();
      await s.schema.insertFactFirstWins('row:a', { value: 'a' });
      await s.schema.insertFactFirstWins('row:b', { value: 'b' });
      const log = observeLocks(s);
      await inTx(s, async (io) => { await io.lockFact('row:b', 'exclusive'); await io.lockFact('row:a', 'shared'); await io.insertFact('row:c', { value: 'c' }); }, { label: 'two rows' });
      log.stop();
      const rec = log.transactions.filter((t) => t.label === 'two rows');
      expect(rec).toHaveLength(1);
      expect(rec[0]!.locks).toEqual([
        { place: 0, table: 'store_facts', key: ['row:b'], mode: 'exclusive' },
        { place: 1, table: 'store_facts', key: ['row:a'], mode: 'shared' },
        { place: 2, table: 'store_facts', key: ['row:c'], mode: 'exclusive' }, // the first-wins insert's own key
      ]);
      await s.close();
    });

    legIt(leg, 'a real deadlock (two transactions locking two rows in opposite orders): both commit, one of them on a second attempt', async () => {
      const s = await (await leg.fresh()).open();
      await s.schema.insertFactFirstWins('dl:a', { value: 'a' });
      await s.schema.insertFactFirstWins('dl:b', { value: 'b' });
      let release!: () => void;
      const bothHoldOne = new Promise<void>((r) => { let n = 0; release = () => { if (++n === 2) r(); }; });
      const attempts: number[] = [];
      const one = (first: string, second: string) => inTx(s, async (io) => {
        await io.lockFact(first, 'exclusive');
        if (io.attempt === 1) { release(); await bothHoldOne; }
        await io.lockFact(second, 'exclusive');
        attempts.push(io.attempt);
      });
      await Promise.all([one('dl:a', 'dl:b'), one('dl:b', 'dl:a')]);
      // Both committed; the store rolled one back at least once (SQL: the deadlock victim; MongoDB: the write conflict's loser).
      expect(attempts).toHaveLength(2);
      expect(Math.max(...attempts)).toBeGreaterThan(1);
      await s.close();
    }, leg.name.startsWith('sqlite') ? 'SQLite has one writer (BEGIN IMMEDIATE): two write transactions never interleave' : false);
  });
}

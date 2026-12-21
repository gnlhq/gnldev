// A pool that cannot open a transaction must be refused, not quietly worked around.
//
// `Pool.connect` is optional in the type this adapter accepts, so a `{ query }` object is a legal
// pool — and until this guard existed, `tx` responded to one by running its body as a sequence of
// autocommit statements. Every caller of `tx` documents itself as atomic ("in ONE transaction",
// "closes the crash window"), so all of them were quietly untrue on such a pool.
//
// Measured against a real server before the fix: 23 of 24 concurrent appends rejected, 3 rows of 48
// stored, and a tool call left with no result — the same corruption the per-thread lock exists to
// prevent, while the capability probe reported the server perfectly able to serialise. The probe asks
// what the SERVER can do; `tx` decides whether we are actually IN a transaction. They can disagree.
//
// Now: the store's every write is a transaction, so the refusal is at construction. A pool with no `connect`
// is not accepted at all, and no statement reaches it. (The old split, a memory port withdrawn and single-statement
// key writes still served, went with the key-value port: there is no write that never needed a transaction.)
import { describe, it, expect } from 'vitest';
import { PostgresStorage } from '../src/postgres-storage.js';

/** A legal-looking pool that cannot pin a client: no `connect`. Every statement sent to it is recorded. */
function queryOnlyPool() {
  const sent: string[] = [];
  return { sent, pool: { query: async (s: string) => { sent.push(s); return { rows: [] }; }, options: { max: 10 } } as never };
}

describe('PostgresStorage on a pool that cannot hold a transaction', () => {
  it('is refused at construction, naming what a usable pool has', () => {
    const { pool } = queryOnlyPool();
    expect(() => new PostgresStorage({ pool })).toThrow(/usable pool \(one with `query` and `connect`\)/);
  });

  it('is refused before any statement is sent: nothing is worked around with autocommit', () => {
    const { pool, sent } = queryOnlyPool();
    expect(() => new PostgresStorage({ pool })).toThrow();
    expect(sent).toEqual([]);
  });

  it('says what to pass instead', () => {
    const { pool } = queryOnlyPool();
    expect(() => new PostgresStorage({ pool })).toThrow(/connectionString/);
    expect(() => new PostgresStorage({ pool })).toThrow(/new pg\.Pool/);
  });

  it('a pool with `connect` but no `query` is refused too', () => {
    expect(() => new PostgresStorage({ pool: { connect: async () => ({}) } as never })).toThrow(/usable pool/);
  });
});

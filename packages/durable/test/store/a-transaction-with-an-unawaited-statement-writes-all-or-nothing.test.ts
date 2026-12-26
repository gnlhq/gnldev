// P2, written from the promise alone. A Postgres transaction in which a statement's answer is not waited for (`later`):
//   - any statement that fails, wherever it stands, leaves NOTHING of the transaction written, and the caller gets the
//     ORIGINAL error (its own code), never the 25P02 the server answers every later statement with;
//   - a statement that changes another number of rows than it states leaves nothing written either;
//   - a BEGIN that is refused leaves nothing written (no write leaves before BEGIN is answered).
// Two kinds of cell. LOCAL: `pgTransaction` over a model of a Postgres connection (statements answered in the order sent;
// after a failure every statement but ROLLBACK answers 25P02 and COMMIT answers a ROLLBACK; a statement outside a
// transaction commits on its own; what it wrote is kept only on COMMIT). It proves the mechanism against the server's
// documented behaviour, not against a server. SERVER: the same promises on a real Postgres (GNL_PG_URL), through the
// store's own engine.
import { describe, expect, it } from 'vitest';
import { later, type SqlTx, type SqlEngine } from '../../src/store/sql-dialect/dialect.js';
import { pgTransaction, type PgAnswer, type PgWire } from '../../src/store/sql-dialect/postgres-transaction.js';
import { LEGS, legIt } from './harness.js';
import { engineOf } from '../../src/store/port.js';

// ---- the model of a connection ------------------------------------------------------------------------------------

interface Script { failBegin?: Error; fail?: Map<string, Error>; rows?: Map<string, number>; failRollback?: Error }

class FakePg implements PgWire {
  /** What the server holds committed. */
  readonly committed: string[] = [];
  /** Every statement as it reached the server, in order. */
  readonly seen: string[] = [];
  private pending: string[] = [];
  private inTx = false;
  private aborted = false;
  private line: Promise<unknown> = Promise.resolve();
  /** Only a client with this flag can send ahead; as `pg` 8.23's. */
  pipeline?: boolean;
  /** The native client (`pg.native`): it has the flag and sends nothing ahead. */
  native?: object;
  /** Statements that reached the server while another was not answered yet. */
  overlaps = 0;
  private unanswered = 0;
  constructor(private readonly script: Script, pipelines: boolean, native = false) { if (pipelines) this.pipeline = false; if (native) this.native = {}; }

  query(sql: string): Promise<PgAnswer> {
    // The server takes statements in the order they reach it and answers each in turn.
    if (this.unanswered > 0) this.overlaps++;
    this.unanswered++;
    const answer = this.line.then(() => new Promise<PgAnswer>((resolve, reject) => setImmediate(() => { this.unanswered--; try { resolve(this.serve(sql)); } catch (e) { reject(e); } })));
    this.line = answer.catch(() => undefined);
    return answer;
  }

  private serve(sql: string): PgAnswer {
    this.seen.push(sql);
    if (/^BEGIN/i.test(sql)) {
      if (this.script.failBegin) throw this.script.failBegin;
      this.inTx = true; this.aborted = false; this.pending = [];
      return { rows: [], rowCount: null, command: 'BEGIN' };
    }
    if (sql === 'ROLLBACK') {
      if (this.script.failRollback) throw this.script.failRollback;
      this.inTx = false; this.aborted = false; this.pending = [];
      return { rows: [], rowCount: null, command: 'ROLLBACK' };
    }
    if (sql === 'COMMIT') {
      const refused = this.aborted;
      if (!refused) this.committed.push(...this.pending);
      this.inTx = false; this.aborted = false; this.pending = [];
      return { rows: [], rowCount: null, command: refused ? 'ROLLBACK' : 'COMMIT' };
    }
    if (this.aborted) throw Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: '25P02' });
    const failure = this.script.fail?.get(sql);
    if (failure) { if (this.inTx) this.aborted = true; throw failure; }
    if (/^SELECT\b/i.test(sql)) return { rows: [{ ok: 1 }], rowCount: 1 };
    // A write: held until COMMIT inside a transaction, committed at once outside one.
    if (this.inTx) this.pending.push(sql); else this.committed.push(sql);
    return { rows: [], rowCount: this.script.rows?.get(sql) ?? 1 };
  }
}

const err = (code: string, message = `server said ${code}`): Error => Object.assign(new Error(message), { code });
const asTx = (t: { query: SqlTx['query']; defer: (a: Promise<unknown>) => void }): SqlTx => ({ dialect: undefined as never, locks: undefined as never, attempt: 1, query: t.query, mayFail: t.query, defer: t.defer });
const run = <T>(wire: FakePg, body: (tx: SqlTx) => Promise<T>, broken: (e: unknown) => void = () => undefined): Promise<T> => pgTransaction(wire, (t) => body(asTx(t)), broken);

/** `n` unawaited writes `W1 … Wn`; statement `failAt` (1-based) fails with `error`; the body then awaits one read, or not. */
const writes = (n: number): string[] => Array.from({ length: n }, (_, i) => `W${i + 1}`);

for (const pipelines of [true, false]) {
  const how = pipelines ? 'a client that sends ahead' : 'a client that does not';
  describe(`P2 (model of the server) on ${how}`, () => {
    for (const total of [1, 2, 4]) for (let at = 1; at <= total; at++) {
      for (const awaitedAfter of [true, false]) {
        it(`${total} unawaited writes, #${at} fails, ${awaitedAfter ? 'an awaited read follows' : 'the body returns at once'}: nothing is written, the caller gets the original error`, async () => {
          const original = err('23514', 'check violated');
          const wire = new FakePg({ fail: new Map([[`W${at}`, original]]) }, pipelines);
          const caught = await run(wire, async (tx) => {
            for (const w of writes(total)) await later(tx, tx.query(w), { rows: 1 });
            if (awaitedAfter) await tx.query('SELECT 1');
            return 'body done';
          }).then(() => undefined, (e) => e);
          expect(caught, 'the original error').toBe(original);
          expect((caught as { code?: string }).code).toBe('23514');
          expect(wire.committed, 'nothing of the transaction is written').toEqual([]);
          expect(wire.seen[wire.seen.length - 1], 'the transaction was ended by a ROLLBACK').toBe('ROLLBACK');
        });
      }
    }

    it('a failure sits among statements the body awaited itself: still the original error, nothing written', async () => {
      const original = err('23503');
      const wire = new FakePg({ fail: new Map([['W2', original]]) }, pipelines);
      const caught = await run(wire, async (tx) => {
        await tx.query('SELECT 1');
        await later(tx, tx.query('W1'), { rows: 1 });
        await later(tx, tx.query('W2'), { rows: 1 });
        await tx.query('SELECT 2'); // answered 25P02 by the server; the caller must still see 23503
        await later(tx, tx.query('W3'), { rows: 1 });
      }).then(() => undefined, (e) => e);
      expect(caught).toBe(original);
      expect(wire.committed).toEqual([]);
    });

    it('a failing statement that is itself awaited: the original error, nothing written', async () => {
      const original = err('40P01');
      const wire = new FakePg({ fail: new Map([['W2', original]]) }, pipelines);
      const caught = await run(wire, async (tx) => {
        await later(tx, tx.query('W1'), { rows: 1 });
        await tx.query('W2');
      }).then(() => undefined, (e) => e);
      expect(caught).toBe(original);
      expect(wire.committed).toEqual([]);
    });

    for (const [what, got] of [['no row', 0], ['two rows', 2]] as const) {
      it(`a statement that stated one row and changed ${what}: nothing is written, the caller is told the count was wrong`, async () => {
        const wire = new FakePg({ rows: new Map([['W2', got]]) }, pipelines);
        const caught = await run(wire, async (tx) => {
          await later(tx, tx.query('W1'), { rows: 1 });
          await later(tx, tx.query('W2'), { rows: 1 });
          await later(tx, tx.query('W3'), { rows: 1 });
        }).then(() => undefined, (e) => e);
        expect(caught).toBeInstanceOf(Error);
        expect(String((caught as Error).message)).toMatch(new RegExp(`${got} rows where 1 were expected`));
        expect(wire.committed, 'nothing of the transaction is written').toEqual([]);
      });
    }

    it('`rows: any` and a checking function decide nothing about the count; a function that throws refuses the transaction', async () => {
      const ok = new FakePg({ rows: new Map([['W1', 0], ['W2', 7]]) }, pipelines);
      await run(ok, async (tx) => {
        await later(tx, tx.query('W1'), { rows: 'any' });
        await later(tx, tx.query('W2'), (a) => { if (a.rowCount !== 7) throw new Error('unexpected'); });
      });
      expect(ok.committed).toEqual(['W1', 'W2']);
      const refusal = new Error('the answer was refused');
      const bad = new FakePg({}, pipelines);
      const caught = await run(bad, async (tx) => {
        await later(tx, tx.query('W1'), { rows: 1 });
        await later(tx, tx.query('W2'), () => { throw refusal; });
      }).then(() => undefined, (e) => e);
      expect(caught).toBe(refusal);
      expect(bad.committed).toEqual([]);
    });

    it('a refused BEGIN: nothing is written, whatever the body sent; the caller gets the BEGIN\'s own error', async () => {
      const refused = err('57014', 'canceling statement due to statement timeout');
      const wire = new FakePg({ failBegin: refused }, pipelines);
      const caught = await run(wire, async (tx) => {
        await later(tx, tx.query('W1'), { rows: 1 });
        await later(tx, tx.query('W2'), { rows: 1 });
        await tx.query('SELECT 1');
        await later(tx, tx.query('W3'), { rows: 1 });
      }).then(() => undefined, (e) => e);
      expect(caught).toBe(refused);
      expect(wire.committed, 'a write that left before BEGIN was answered would have committed on its own').toEqual([]);
      expect(wire.seen.filter((s) => /^W/.test(s)), 'no write reached the server at all').toEqual([]);
    });

    it('a body that throws on its own: nothing is written and its error is the caller\'s', async () => {
      const wire = new FakePg({}, pipelines);
      const own = new Error('the body gave up');
      const caught = await run(wire, async (tx) => { await later(tx, tx.query('W1'), { rows: 1 }); throw own; }).then(() => undefined, (e) => e);
      expect(caught).toBe(own);
      expect(wire.committed).toEqual([]);
    });

    it('success: everything is written once, in the order sent, and the answer is the body\'s', async () => {
      const wire = new FakePg({}, pipelines);
      const out = await run(wire, async (tx) => { for (const w of writes(5)) await later(tx, tx.query(w), { rows: 1 }); return 42; });
      expect(out).toBe(42);
      expect(wire.committed).toEqual(writes(5));
    });

    it('a ROLLBACK that itself fails tells the engine the client is broken, and the caller still gets the original error', async () => {
      const original = err('23505');
      const wire = new FakePg({ fail: new Map([['W1', original]]), failRollback: err('08006') }, pipelines);
      let broken: unknown;
      const caught = await run(wire, async (tx) => { await later(tx, tx.query('W1'), { rows: 1 }); }, (e) => { broken = e; }).then(() => undefined, (e) => e);
      expect(caught).toBe(original);
      expect((broken as { code?: string })?.code).toBe('08006');
    });
  });
}

describe('N6 a client with a `native` property sends nothing ahead (stub client)', () => {
  it('statements go one at a time, the flag is never raised, and the transaction still writes all or nothing', async () => {
    const wire = new FakePg({}, true, true);
    await run(wire, async (tx) => { for (const w of writes(4)) await later(tx, tx.query(w), { rows: 1 }); });
    expect(wire.overlaps, 'no statement reached the server before the one ahead of it was answered').toBe(0);
    expect(wire.pipeline, 'the flag is as it came').toBe(false);
    expect(wire.committed).toEqual(writes(4));
  });
  it('the same client with a failing statement: nothing written, the original error', async () => {
    const original = err('23514');
    const wire = new FakePg({ fail: new Map([['W2', original]]) }, true, true);
    const caught = await run(wire, async (tx) => { for (const w of writes(3)) await later(tx, tx.query(w), { rows: 1 }); }).then(() => undefined, (e) => e);
    expect(caught).toBe(original);
    expect(wire.committed).toEqual([]);
    expect(wire.overlaps).toBe(0);
    expect(wire.pipeline).toBe(false);
  });
  it('control: the same stub without `native` does send ahead (so the test above can tell)', async () => {
    const wire = new FakePg({}, true, false);
    await run(wire, async (tx) => { for (const w of writes(4)) await later(tx, tx.query(w), { rows: 1 }); });
    expect(wire.overlaps).toBeGreaterThan(0);
  });
});

// ---- the same promises on a real Postgres ---------------------------------------------------------------------------

const pg = LEGS.find((l) => l.name === 'postgres')!;
describe('P2 on a real Postgres', () => {
  const probe = async (e: SqlEngine): Promise<void> => { await e.query('CREATE TABLE p2_probe (k text PRIMARY KEY, n int NOT NULL CHECK (n >= 0))'); };
  const held = async (e: SqlEngine): Promise<string[]> => (await e.query('SELECT k FROM p2_probe ORDER BY k')).rows.map((r) => String(r.k));
  const insert = (tx: SqlTx, k: string, n = 1) => later(tx, tx.query('INSERT INTO p2_probe (k, n) VALUES ($1, $2)', [k, n]), { rows: 1 });

  for (const failAt of [1, 2, 3]) {
    legIt(pg, `three unawaited inserts, #${failAt} violates a constraint: nothing is written, the caller gets code 23514 and not 25P02`, async () => {
      const t = await pg.fresh();
      const s = await t.open();
      const e = engineOf(s) as SqlEngine;
      await probe(e);
      const caught = await e.transaction(async (tx) => {
        for (let i = 1; i <= 3; i++) await insert(tx, `k${i}`, i === failAt ? -1 : 1);
        await tx.query('SELECT 1');
      }, { label: 'p2' }).then(() => undefined, (x) => x);
      expect((caught as { code?: string })?.code).toBe('23514');
      expect(await held(e)).toEqual([]);
    });
  }

  legIt(pg, 'an unawaited update that changes no row where one was stated: nothing is written', async () => {
    const e = engineOf(await (await pg.fresh()).open()) as SqlEngine;
    await probe(e);
    const caught = await e.transaction(async (tx) => {
      await insert(tx, 'a');
      await later(tx, tx.query('UPDATE p2_probe SET n = 5 WHERE k = $1', ['nobody']), { rows: 1 });
    }, { label: 'p2' }).then(() => undefined, (x) => x);
    expect(String((caught as Error).message)).toMatch(/0 rows where 1 were expected/);
    expect(await held(e)).toEqual([]);
  });

  legIt(pg, 'a statement that changed two rows where one was stated: nothing is written', async () => {
    const e = engineOf(await (await pg.fresh()).open()) as SqlEngine;
    await probe(e);
    await e.transaction(async (tx) => { await insert(tx, 'x'); await insert(tx, 'y'); }, { label: 'p2seed' });
    const caught = await e.transaction(async (tx) => {
      await insert(tx, 'z');
      await later(tx, tx.query('UPDATE p2_probe SET n = n + 1'), { rows: 1 });
    }, { label: 'p2' }).then(() => undefined, (x) => x);
    expect(String((caught as Error).message)).toMatch(/rows where 1 were expected/);
    expect(await held(e)).toEqual(['x', 'y']);
    expect((await e.query('SELECT sum(n)::int AS s FROM p2_probe')).rows[0]!.s, 'the update did not stay either').toBe(2);
  });

  legIt(pg, 'success: all unawaited inserts are written', async () => {
    const e = engineOf(await (await pg.fresh()).open()) as SqlEngine;
    await probe(e);
    await e.transaction(async (tx) => { await insert(tx, 'a'); await insert(tx, 'b'); await insert(tx, 'c'); }, { label: 'p2' });
    expect(await held(e)).toEqual(['a', 'b', 'c']);
  });
});

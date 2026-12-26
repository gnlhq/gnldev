// MySQL/MariaDB: statements whose answers nobody waits for travel in one text with the next (`multipleStatements`). Written
// from the promises, against a MODEL of the server's behaviour (what the documentation of both servers says, not what the
// code does): a text's statements run in order and the text stops at the first that fails; a failed statement leaves the
// transaction open, except a deadlock (1213), which ends it on the server; a statement outside a transaction commits on its
// own; what a transaction wrote is kept only at COMMIT. This runs locally and proves the mechanism; the same promises on real
// servers are in mysql-statements-in-one-text.test.ts (GNL_MYSQL_URL, GNL_MARIADB_URL).
import { describe, expect, it } from 'vitest';
import { later, type SqlEngine, type SqlTx } from '../../src/store/sql-dialect/dialect.js';
import { LockLog, type LockRecorder } from '../../src/store/lock-record.js';
import { runTransaction } from '../../src/store/transaction.js';
import { faultSeams } from './faults.js';
import { mysqlTransaction, mysqlSingle, canSendTogether, ReadsInOneText, sendText, statementOf, type MyBody, type MyWire } from '../../src/store/sql-dialect/mysql-transaction.js';
import { openMysql } from '../../src/store/sql-dialect/mysql.js';
import { mysqlDialect } from '../../src/store/sql-dialect/mysql.js';
import { firstUseInsert, firstWinsInsert } from '../../src/store/sql-helpers.js';

type Fail = { errno: number; message?: string };
interface Script { fail?: Map<string, Fail>; rows?: Map<string, number>; found?: Set<string>; failRollback?: boolean }

class FakeMy implements MyWire {
  /** What the server holds committed, as `sql|values`. */
  readonly committed: string[] = [];
  /** Every statement as it reached the server, in order (`sql|values`). */
  readonly seen: string[] = [];
  /** The statements of each text, as they reached the server. */
  readonly texts: string[][] = [];
  /** The values each text carried. */
  readonly textValues: unknown[][] = [];
  inTx = false;
  private pending: string[] = [];
  constructor(private readonly script: Script = {}) {}

  async query(text: string, values: unknown[] = []): Promise<[unknown, unknown]> {
    await new Promise((r) => setImmediate(r));
    const parts = text.split(';\n');
    const used = [...values];
    const bound = parts.map((p) => { const n = (p.match(/\?/g) ?? []).length; return { sql: p, values: used.splice(0, n) }; });
    this.texts.push(bound.map((b) => b.sql));
    this.textValues.push(values);
    const results: unknown[] = [];
    for (const b of bound) {
      const key = `${b.sql}|${JSON.stringify(b.values)}`;
      this.seen.push(key);
      results.push(this.run(b.sql, b.values, key));
    }
    return [parts.length === 1 ? results[0] : results, []];
  }

  /** One statement; a server error throws and stops the rest of the text. */
  private run(sql: string, values: unknown[], key: string): unknown {
    if (/^START TRANSACTION/i.test(sql)) { this.inTx = true; this.pending = []; return { affectedRows: 0 }; }
    if (sql === 'COMMIT') { this.committed.push(...this.pending); this.pending = []; this.inTx = false; return { affectedRows: 0 }; }
    if (sql === 'ROLLBACK') { if (this.script.failRollback) throw Object.assign(new Error('the connection is gone'), { errno: 2013 }); this.pending = []; this.inTx = false; return { affectedRows: 0 }; }
    const bySql = this.script.fail?.get(sql);
    if (bySql) {
      // A deadlock ends the transaction on the server: what it wrote is gone, and what follows is outside any transaction.
      if (bySql.errno === 1213) { this.pending = []; this.inTx = false; }
      throw Object.assign(new Error(bySql.message ?? `server error ${bySql.errno}`), { errno: bySql.errno });
    }
    if (/^SELECT\b/i.test(sql)) return this.script.found?.has(sql) ? [{ found: 1 }] : [];
    // A write: kept at COMMIT inside a transaction, at once outside one.
    if (this.inTx) this.pending.push(key); else this.committed.push(key);
    return { affectedRows: this.script.rows?.get(sql) ?? 1 };
  }
}

const err = (errno: number): Fail => ({ errno });
const W = (n: number) => `W${n}`;
const asTx = (t: MyBody, attempt = 1): SqlTx => ({ dialect: mysqlDialect, locks: { note: () => undefined } as never, attempt, query: t.query, mayFail: t.mayFail, ...(t.defer ? { defer: t.defer } : {}) });
const run = <T>(c: FakeMy, together: boolean, body: (tx: SqlTx) => Promise<T>, broken: (e: unknown) => void = () => undefined) => mysqlTransaction(c, together, (t) => body(asTx(t)), broken);
const writes = (n: number) => Array.from({ length: n }, (_, i) => `${W(i + 1)}|[]`);
const tick = () => new Promise<void>((r) => setImmediate(r));
const caught = (p: Promise<unknown>) => p.then(() => undefined, (e) => e);

for (const together of [true, false]) {
  describe(`MySQL model, ${together ? 'statements travel together' : 'each statement on its own'}`, () => {
    // 1. ALL OR NOTHING
    for (const total of [1, 3, 5]) for (let at = 1; at <= total; at++) {
      it(`${total} deferred writes, #${at} fails: nothing stored, the later ones never reach the server, the caller gets its error`, async () => {
        const original = Object.assign(new Error('check violated'), { errno: 3819 });
        const c = new FakeMy({ fail: new Map([[W(at), { errno: 3819 }]]) });
        const e = await caught(run(c, together, async (tx) => { for (let i = 1; i <= total; i++) await later(tx, tx.query(W(i)), { rows: 1 }); }));
        expect((e as { errno?: number }).errno, String(original)).toBe(3819);
        expect(c.committed).toEqual([]);
        for (let j = at + 1; j <= total; j++) expect(c.seen.some((s) => s.startsWith(`${W(j)}|`)), `${W(j)} never ran`).toBe(false);
        expect(c.inTx, 'no transaction left open').toBe(false);
      });
    }

    it('a count other than expected, in the first, middle or last place: nothing stored, the caller is told the count was wrong', async () => {
      for (const at of [1, 2, 3]) {
        const c = new FakeMy({ rows: new Map([[W(at), 0]]) });
        const e = await caught(run(c, together, async (tx) => { for (let i = 1; i <= 3; i++) await later(tx, tx.query(W(i)), { rows: 1 }); }));
        expect(String((e as Error).message), `at ${at}`).toMatch(/0 rows where 1 were expected/);
        expect(c.committed, `at ${at}`).toEqual([]);
        expect(c.inTx).toBe(false);
      }
    });

    it('two failures: the caller gets the FIRST one, and the second statement never runs', async () => {
      const first = { errno: 1452 }; const second = { errno: 1048 };
      const c = new FakeMy({ fail: new Map([[W(2), first], [W(3), second]]) });
      const e = await caught(run(c, together, async (tx) => { for (let i = 1; i <= 3; i++) await later(tx, tx.query(W(i)), { rows: 1 }); }));
      expect((e as { errno?: number }).errno).toBe(1452);
      expect(c.seen.some((s) => s.startsWith('W3|'))).toBe(false);
      expect(c.committed).toEqual([]);
    });

    it('a failure among statements the body awaited itself: the same, and the awaited ones that came after it fail with that error', async () => {
      const c = new FakeMy({ fail: new Map([[W(2), { errno: 1451 }]]) });
      const e = await caught(run(c, together, async (tx) => { await later(tx, tx.query(W(1)), { rows: 1 }); await later(tx, tx.query(W(2)), { rows: 1 }); await tx.query('SELECT 1'); await later(tx, tx.query(W(3)), { rows: 1 }); }));
      expect((e as { errno?: number }).errno).toBe(1451);
      expect(c.committed).toEqual([]);
    });

    // 2. A DEADLOCK ENDS THE TRANSACTION ON THE SERVER
    it('a deadlock among deferred statements: nothing that was sent or held after it is committed on its own; the error is the deadlock\'s (what the retry reads)', async () => {
      for (const at of [1, 2, 4]) {
        const c = new FakeMy({ fail: new Map([[W(at), err(1213)]]) });
        const e = await caught(run(c, together, async (tx) => { for (let i = 1; i <= 4; i++) await later(tx, tx.query(W(i)), { rows: 1 }); }));
        expect((e as { errno?: number }).errno, `at ${at}`).toBe(1213);
        expect(c.committed, `a statement after the deadlock was committed on its own (at ${at})`).toEqual([]);
        for (let j = at + 1; j <= 4; j++) expect(c.seen.some((s) => s.startsWith(`${W(j)}|`)), `${W(j)} was sent after the deadlock`).toBe(false);
      }
    });

    it('a deadlock met by an AWAITED statement, with deferred ones held behind it: none of them is sent, nothing is committed', async () => {
      const c = new FakeMy({ fail: new Map([[W(2), err(1213)]]) });
      const e = await caught(run(c, together, async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        const awaited = tx.query(W(2));
        awaited.catch(() => undefined); // it fails before the body gets to it
        await later(tx, tx.query(W(3)), { rows: 1 });
        await later(tx, tx.query(W(4)), { rows: 1 });
        await awaited;
      }));
      expect((e as { errno?: number }).errno).toBe(1213);
      expect(c.committed).toEqual([]);
      expect(c.seen.filter((s) => /^W[34]\|/.test(s))).toEqual([]);
    });

    it('success: everything is stored once, in the order written', async () => {
      const c = new FakeMy();
      const out = await run(c, together, async (tx) => { for (let i = 1; i <= 6; i++) await later(tx, tx.query(W(i)), { rows: 1 }); return 'done'; });
      expect(out).toBe('done');
      expect(c.committed).toEqual(writes(6));
    });

    // 3. ORDER
    it('deferred, awaited and concurrently asked statements mixed: the server sees them in the order written', async () => {
      const c = new FakeMy();
      await run(c, together, async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        await tx.query(W(2));
        const concurrently = Promise.all([tx.query(W(3)), tx.query(W(4)), tx.query(W(5))]);
        await later(tx, tx.query(W(6)), { rows: 1 });
        await concurrently;
        await tx.query('SELECT 7');
        await later(tx, tx.query(W(8)), { rows: 1 });
      });
      expect(c.seen.filter((s) => /^W\d\|/.test(s)).map((s) => s.slice(0, 2))).toEqual(['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W8']);
      expect(c.committed.map((s) => s.slice(0, 2))).toEqual(['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W8']);
    });

    it('a helper\'s promise given to `later` (the first-wins insert) is awaited: its statements and the ones after it keep the order written', async () => {
      const c = new FakeMy();
      await run(c, together, async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        expect(await firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: 'a' }, values: { v: 1 } })).toBe('inserted');
        await later(tx, tx.query(W(2)), { rows: 1 });
        expect(await firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: 'b' }, values: { v: 2 } })).toBe('inserted');
        await later(tx, tx.query(W(3)), { rows: 1 });
      });
      const names = c.seen.filter((s) => !/^(START|COMMIT)/.test(s)).map((s) => (s.startsWith('SELECT') ? 'S' : s.startsWith('INSERT') ? 'I' : s.slice(0, 2)));
      expect(names).toEqual(['W1', 'S', 'I', 'W2', 'S', 'I', 'W3']);
      expect(c.committed.filter((s) => s.startsWith('INSERT'))).toHaveLength(2);
    });

    it('a first-wins insert whose row exists answers `existed` and writes nothing, the rest is stored', async () => {
      const found = new Set<string>();
      const c = new FakeMy({ found });
      // the SELECT's text is only known to the helper: find it by asking once on a model that has the row
      const probe = new FakeMy(); await run(probe, together, (tx) => firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: 'a' }, values: { v: 1 } }));
      found.add(probe.seen.find((s) => s.startsWith('SELECT'))!.split('|')[0]!);
      const out = await run(c, together, async (tx) => { const r = await firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: 'a' }, values: { v: 1 } }); await later(tx, tx.query(W(1)), { rows: 1 }); return r; });
      expect(out).toBe('existed');
      expect(c.committed.map((s) => s.slice(0, 2))).toEqual(['W1']);
    });

    // 4. mayFail
    it('a first-use insert on an existing row (duplicate key): handled, in a text of its own, and the rest of the transaction is stored', async () => {
      const probe = new FakeMy();
      await run(probe, together, (tx) => firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } }));
      const insert = probe.seen.find((s) => s.startsWith('INSERT'))!.split('|')[0]!;
      const c = new FakeMy({ fail: new Map([[insert, err(1062)]]) });
      await run(c, together, async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        await firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } });
        await later(tx, tx.query(W(2)), { rows: 1 });
      });
      expect(c.committed.map((s) => s.slice(0, 2))).toEqual(['W1', 'W2']);
      expect(c.texts.find((t) => t.includes(insert))!, 'a text of its own: its failure is known to be its').toEqual([insert]);
    });

    it('a different failure of that insert is the transaction\'s: nothing stored, the caller gets it', async () => {
      const probe = new FakeMy();
      await run(probe, together, (tx) => firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } }));
      const insert = probe.seen.find((s) => s.startsWith('INSERT'))!.split('|')[0]!;
      const c = new FakeMy({ fail: new Map([[insert, err(1452)]]) });
      const e = await caught(run(c, together, async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        await firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } });
        await later(tx, tx.query(W(2)), { rows: 1 });
      }));
      expect((e as { errno?: number }).errno).toBe(1452);
      expect(c.committed).toEqual([]);
      expect(c.seen.some((s) => s.startsWith('W2|'))).toBe(false);
    });

    // h. a body that makes no statement asks the server nothing (where statements travel together)
    it('h: a body that makes no statement sends nothing at all when it returns, and when it throws; a body that makes one still gets its START and COMMIT', async () => {
      const a = new FakeMy();
      await run(a, together, async () => undefined);
      const own = new Error('gave up');
      const b = new FakeMy();
      expect(await caught(run(b, together, async () => { throw own; }))).toBe(own);
      if (together) { expect(a.seen, 'neither START nor COMMIT').toEqual([]); expect(b.seen, 'neither START nor ROLLBACK').toEqual([]); }
      else { expect(a.seen.map((x) => x.split('|')[0])).toEqual(['START TRANSACTION', 'COMMIT']); }
      expect(a.committed).toEqual([]);
      const c = new FakeMy();
      await run(c, together, async (tx) => { await later(tx, tx.query(W(1)), { rows: 1 }); });
      expect(c.seen.map((x) => x.split('|')[0])).toEqual(['START TRANSACTION', 'W1', 'COMMIT']);
    });

    // 6. NO BODY HANGS
    it('a body that only defers, an empty body, and a body of awaited statements asked all at once: each ends', async () => {
      const a = new FakeMy();
      await run(a, together, async (tx) => { await later(tx, tx.query(W(1)), { rows: 1 }); await later(tx, tx.query(W(2)), { rows: 1 }); });
      expect(a.committed).toEqual(writes(2));
      const b = new FakeMy();
      await run(b, together, async () => undefined);
      expect(b.committed).toEqual([]);
      const d = new FakeMy();
      const all = await run(d, together, (tx) => Promise.all([tx.query(W(1)), tx.query(W(2)), tx.query(W(3))]));
      expect(all.map((r) => r.rowCount)).toEqual([1, 1, 1]);
      expect(d.committed).toEqual(writes(3));
    });

    // d. a body that throws its own error with statements held: they ARE sent, then ROLLBACK; nothing is stored
    it('a body that throws with statements still held: those made before the throw are sent, then ROLLBACK; nothing is stored, the body\'s own error is the caller\'s', async () => {
      const c = new FakeMy();
      const own = new Error('the body gave up');
      const e = await caught(run(c, together, async (tx) => { await later(tx, tx.query(W(1)), { rows: 1 }); await later(tx, tx.query(W(2)), { rows: 1 }); throw own; }));
      expect(e).toBe(own);
      expect(c.seen.filter((x) => /^W\d\|/.test(x)).map((x) => x.slice(0, 2)), 'asked for all the same, in order').toEqual(['W1', 'W2']);
      expect(c.seen[c.seen.length - 1], 'then rolled back').toBe('ROLLBACK|[]');
      expect(c.committed).toEqual([]);
      expect(c.inTx).toBe(false);
    });

    it('... and when one of them failed, that failure is the transaction\'s (a duplicate key runs it again), not the body\'s error', async () => {
      const c = new FakeMy({ fail: new Map([[W(2), err(1062)]]) });
      const own = new Error('the body gave up');
      const e = await caught(run(c, together, async (tx) => { await later(tx, tx.query(W(1)), { rows: 1 }); await later(tx, tx.query(W(2)), { rows: 1 }); await later(tx, tx.query(W(3)), { rows: 1 }); throw own; }));
      expect(e).not.toBe(own);
      expect((e as { errno?: number }).errno).toBe(1062);
      expect(c.committed).toEqual([]);
      expect(c.seen.some((x) => x.startsWith('W3|')), 'a statement behind the failure never leaves').toBe(false);
    });

    // a. a mayFail statement passes only a duplicate key to the body
    for (const code of [1213, 1205, 1452, 1048]) {
      it(`a first-use insert that fails with ${code} (not a duplicate): the transaction's, and a statement asked beside it is never sent`, async () => {
        const probe = new FakeMy();
        await run(probe, together, (tx) => firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } }));
        const insert = probe.seen.find((x) => x.startsWith('INSERT'))!.split('|')[0]!;
        const c = new FakeMy({ fail: new Map([[insert, err(code)]]) });
        const e = await caught(run(c, together, async (tx) => {
          await later(tx, tx.query(W(1)), { rows: 1 });
          const first = firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } });
          const beside = later(tx, tx.query(W(2)), { rows: 1 });
          first.catch(() => undefined); beside.catch(() => undefined); // they fail before the body gets to them
          await first; await beside;
          await later(tx, tx.query(W(3)), { rows: 1 });
        }));
        expect((e as { errno?: number }).errno).toBe(code);
        expect(c.committed, 'nothing committed, in particular not the neighbour on its own after a deadlock').toEqual([]);
        expect(c.seen.filter((x) => /^W[23]\|/.test(x)), 'the neighbour was never sent').toEqual([]);
      });
    }

    // b. a failure the body catches and ignores still fails the transaction
    it('a failure the body catches and ignores still fails the transaction: not stored, with nothing committed', async () => {
      const c = new FakeMy({ fail: new Map([[W(2), err(3819)]]) });
      const e = await caught(run(c, together, async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        await tx.query(W(2)).catch(() => undefined); // ignored
        await tx.query(W(3)).catch(() => undefined); // refused: the transaction has failed
        return 'the body believed it went well';
      }));
      expect((e as { errno?: number }).errno, 'the caller is told').toBe(3819);
      expect(c.committed).toEqual([]);
      expect(c.seen.some((x) => x.startsWith('W3|'))).toBe(false);
    });

    // c. a statement made after the transaction is over
    it('a statement made after the transaction is over is refused and never reaches the connection', async () => {
      const c = new FakeMy();
      let kept!: SqlTx;
      await run(c, together, async (tx) => { kept = tx; await later(tx, tx.query(W(1)), { rows: 1 }); });
      const before = c.seen.length;
      const e = await caught(kept.query(W(9)));
      expect(e).toBeInstanceOf(TypeError);
      await tick();
      expect(c.seen.length, 'nothing was sent').toBe(before);
      expect(c.committed).toEqual(['W1|[]']);
      // after a failed transaction too
      const d = new FakeMy({ fail: new Map([[W(1), err(1452)]]) });
      let late!: SqlTx;
      await caught(run(d, together, async (tx) => { late = tx; await later(tx, tx.query(W(1)), { rows: 1 }); }));
      const seenBefore = d.seen.length;
      await caught(late.query(W(8)));
      await tick();
      expect(d.seen.length).toBe(seenBefore);
    });

    it('a ROLLBACK that itself fails tells the engine the connection is broken, and the caller still gets the original error', async () => {
      const c = new FakeMy({ fail: new Map([[W(1), err(3819)]]), failRollback: true });
      let broken: unknown;
      const e = await caught(run(c, together, async (tx) => { await later(tx, tx.query(W(1)), { rows: 1 }); }, (x) => { broken = x; }));
      expect((e as { errno?: number }).errno).toBe(3819);
      expect((broken as { errno?: number })?.errno).toBe(2013);
    });

    // 7. values are never SQL
    it('values travel bound: not one of them is in the text, and each comes back in its place', async () => {
      const evil = ["a;b'c\\d?e$1f-- g", 'x\0y', "'; DROP TABLE gnl_runs; --", '\\', '?', '$1', 'multi\nline;\nSELECT 1'];
      const buf = Buffer.from([0, 1, 59, 39, 255]);
      const c = new FakeMy();
      await run(c, together, async (tx) => {
        for (const [i, v] of evil.entries()) await later(tx, tx.query('INSERT INTO t (a, b) VALUES ($1, $2)', [v, i]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO t (a) VALUES ($1)', [buf]), { rows: 1 });
      });
      const sentSql = c.texts.flat().join(';\n');
      for (const v of evil) if (v.length > 2) expect(sentSql, `a value is part of the SQL: ${JSON.stringify(v)}`).not.toContain(v);
      expect(c.committed).toHaveLength(evil.length + 1);
      evil.forEach((v, i) => expect(c.committed[i]).toBe(`INSERT INTO t (a, b) VALUES (?, ?)|${JSON.stringify([v, i])}`));
      expect(c.committed.some((s) => s.includes('DROP TABLE|'))).toBe(false);
    });

    // 8. the bound of a text
    it('a text over 1 MiB is split, and a single larger statement goes alone; all are stored, in order', async () => {
      const c = new FakeMy();
      const big = 'x'.repeat(200_000);
      const huge = 'y'.repeat(3_000_000);
      await run(c, together, async (tx) => {
        for (let i = 1; i <= 5; i++) await later(tx, tx.query('INSERT INTO t (a, n) VALUES ($1, $2)', [big, i]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO t (a, n) VALUES ($1, $2)', [huge, 6]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO t (a, n) VALUES ($1, $2)', [big, 7]), { rows: 1 });
      });
      expect(c.committed.map((s) => JSON.parse(s.split('|')[1]!)[1])).toEqual([1, 2, 3, 4, 5, 6, 7]);
      const hugeText = c.textValues.findIndex((v) => v.includes(huge));
      expect(hugeText).toBeGreaterThan(-1);
      expect(c.texts[hugeText]!, 'the larger statement went alone').toHaveLength(1);
      expect(c.textValues.every((v) => v.reduce<number>((n, x) => n + (typeof x === 'string' ? x.length : 0), 0) <= 1 << 20 || v.includes(huge)), 'no text over the bound but the one that cannot be smaller').toBe(true);
      if (together) expect(c.texts.filter((t) => t.length > 1).length, 'the smaller ones were put together').toBeGreaterThan(0);
    });
  });
}

describe('MySQL model: how many texts', () => {
  it('together, deferred statements share texts; apart, each statement is its own text (as before)', async () => {
    const a = new FakeMy(); await mysqlTransaction(a, true, async (t) => { const tx = asTx(t); for (let i = 1; i <= 6; i++) await later(tx, tx.query(W(i)), { rows: 1 }); }, () => undefined);
    const b = new FakeMy(); await mysqlTransaction(b, false, async (t) => { const tx = asTx(t); for (let i = 1; i <= 6; i++) await later(tx, tx.query(W(i)), { rows: 1 }); }, () => undefined);
    expect(a.committed).toEqual(b.committed);
    expect(b.texts.every((t) => t.length === 1)).toBe(true);
    expect(a.texts.length, 'fewer texts than statements').toBeLessThan(b.texts.length);
  });
});

// 5. a single-statement transaction
describe('MySQL model: a single-statement transaction', () => {
  const single = (c: FakeMy, sql: string, p?: unknown[], broken: (e: unknown) => void = () => undefined) => mysqlSingle(c, (q) => q(sql, p), broken);
  it('stored once, in one text with its START and COMMIT', async () => {
    const c = new FakeMy();
    await single(c, 'W1');
    expect(c.committed).toEqual(['W1|[]']);
    expect(c.texts).toEqual([['START TRANSACTION', 'W1', 'COMMIT']]);
  });
  it('on failure nothing is stored, the connection is left with no open transaction and serves the next', async () => {
    const c = new FakeMy({ fail: new Map([['W1', err(1062)]]) });
    const e = await caught(single(c, 'W1'));
    expect((e as { errno?: number }).errno).toBe(1062);
    expect(c.committed).toEqual([]);
    expect(c.inTx, 'no transaction left open on it').toBe(false);
    await single(c, 'W2');
    expect(c.committed).toEqual(['W2|[]']);
  });
  it('a second statement is refused', async () => {
    const c = new FakeMy();
    await expect(mysqlSingle(c, async (q) => { await q('W1'); await q('W2'); }, () => undefined)).rejects.toThrow('second statement');
  });
});

// 9. the pool's option, and what the probe must find out
const serverError = (errno: number, sqlState = '42S22') => Object.assign(new Error(`server error ${errno}`), { errno, sqlState });
type PoolOpts = {
  multi?: unknown; mode?: string;
  /** The failing middle statement does not fail at all (a proxy that eats the error). */
  middleFails?: boolean;
  /** The server stops a text at its first failing statement (default); false: a proxy that runs the REST of the text but passes the error on. */
  stops?: boolean;
  txTextThrows?: boolean; noConnection?: boolean; lostOnFailingText?: boolean;
};
/** A pool the probe asks, whose one connection keeps session variables: `SET @gnl_probe = n` is what a statement behind a failure leaves behind. */
const pool = (o: PoolOpts) => {
  const texts: string[] = [];
  const state = { connections: 0, released: 0, destroyed: 0, mark: null as number | null };
  const run = async (text: string): Promise<[unknown, unknown]> => {
    texts.push(text);
    if (/^START TRANSACTION/.test(text) && text.includes('@@sql_mode')) {
      if (o.txTextThrows) throw serverError(1064, '42000');
      return [[{ affectedRows: 0 }, [{ m: o.mode ?? 'STRICT_ALL_TABLES' }], { affectedRows: 0 }], []];
    }
    const parts = text.split(';\n');
    const results: unknown[] = [];
    let failure: Error | undefined;
    for (const part of parts) {
      if (failure && o.stops !== false) break;
      const set = /^SET @gnl_probe = (\d)$/.exec(part);
      if (set) { state.mark = Number(set[1]); results.push({ affectedRows: 0 }); continue; }
      if (/gnl_no_such_column/.test(part)) {
        if (o.middleFails === false) { results.push([{ n: null }]); continue; }
        if (o.lostOnFailingText) throw Object.assign(new Error('connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
        failure ??= serverError(1054); continue;
      }
      if (/@gnl_probe/.test(part)) { results.push([{ n: state.mark }]); continue; }
      results.push([{ n: 1 }]);
    }
    if (failure) throw failure; // a proxy that went on still PASSES the error on
    return [results.length === 1 ? results[0] : results, []];
  };
  const conn = { query: async (text: string) => run(text), release: () => { state.released++; }, destroy: () => { state.destroyed++; } };
  const wire = {
    texts, state,
    pool: { config: { connectionConfig: { multipleStatements: o.multi } } },
    query: (text: string) => run(text),
    getConnection: async () => { if (o.noConnection) throw Object.assign(new Error('too many connections'), { errno: 1040, sqlState: '08004' }); state.connections++; return conn; },
  };
  return wire as unknown as MyWire & { texts: string[]; state: typeof state; getConnection(): Promise<typeof conn> };
};
describe('MySQL model: whether a pool takes several statements in one text', () => {
  it('without the option: no (each statement on its own, as before)', async () => { expect(await canSendTogether(pool({ multi: undefined }))).toBe(false); expect(await canSendTogether(pool({ multi: false }))).toBe(false); });
  it('with the option and a server that runs a transaction\'s text and stops at a failing middle statement: yes, on one connection, given back', async () => {
    const p = pool({ multi: true });
    expect(await canSendTogether(p)).toBe(true);
    expect(p.state).toMatchObject({ connections: 1, released: 1, destroyed: 0 });
  });
  it('the probe is a transaction\'s text, then a text whose middle statement fails with a mark on each side, then the mark read back', async () => {
    const p = pool({ multi: true });
    await canSendTogether(p);
    expect(p.texts).toHaveLength(3);
    expect(p.texts[0]).toMatch(/^START TRANSACTION;\nSELECT .*;\nCOMMIT$/s);
    const failing = p.texts[1]!.split(';\n');
    expect(failing).toHaveLength(3);
    expect(failing[0]).toMatch(/^SET @gnl_probe = 1$/);
    expect(failing[1]).toMatch(/gnl_no_such_column/);
    expect(failing[2]).toMatch(/^SET @gnl_probe = 2$/);
    expect(p.texts[2]).toMatch(/SELECT @gnl_probe/);
  });
  it('g2: a proxy that RUNS the rest of a text after a failure, though it passes the error on: no (the mark behind the failure is read as 2)', async () => {
    const p = pool({ multi: true, stops: false });
    expect(await canSendTogether(p)).toBe(false);
    expect(p.state.mark, 'the statement behind the failure ran: that is what the probe saw').toBe(2);
    expect(p.state).toMatchObject({ released: 1, destroyed: 0 });
  });
  it('with a server (or proxy) that eats the failing statement\'s error: no', async () => { expect(await canSendTogether(pool({ multi: true, middleFails: false }))).toBe(false); });
  it('under NO_BACKSLASH_ESCAPES (a handed pool\'s session): no', async () => { expect(await canSendTogether(pool({ multi: true, mode: 'STRICT_ALL_TABLES,NO_BACKSLASH_ESCAPES' }))).toBe(false); });
  it('a probe that broke off (a refused transaction text) destroys its connection, which may hold an open transaction: no', async () => {
    const p = pool({ multi: true, txTextThrows: true });
    expect(await canSendTogether(p)).toBe(false);
    expect(p.state).toMatchObject({ released: 0, destroyed: 1 });
  });
  it('a connection that cannot be had: no, nothing thrown', async () => { expect(await canSendTogether(pool({ multi: true, noConnection: true }))).toBe(false); });
  it('with a failing middle statement whose failure is not the server\'s (a lost connection): no', async () => { expect(await canSendTogether(pool({ multi: true, lostOnFailingText: true }))).toBe(false); });
});

describe('MySQL model: a pool handed to the engine', () => {
  const versions = (o: PoolOpts) => { const p = pool({ ...o, query: undefined }); const base = p.query.bind(p); (p as { query: MyWire['query'] }).query = async (text: string, v?: unknown[]) => {
    if (/SELECT VERSION\(\)/.test(text)) return [[{ v: '8.0.36' }], []];
    if (/@@log_bin/.test(text)) return [[{ b: 0, f: 'ROW' }], []];
    if (/@@max_connections/.test(text)) return [[{ m: 151 }], []];
    return base(text, v);
  }; return p; };
  it('without the option it is used as it came, with no warning', async () => {
    const warned: string[] = [];
    const e = await openMysql({ pool: versions({ multi: false }), warn: (m) => warned.push(m) });
    expect(warned).toEqual([]);
    expect(e.family).toBe('sql');
  });
  it('with the option but a proxy that does not take the text: each statement on its own, and a handed pool is never warned about', async () => {
    const warned: string[] = [];
    await openMysql({ pool: versions({ multi: true, middleFails: false }), warn: (m) => warned.push(m) });
    expect(warned.filter((m) => /several statements/.test(m))).toEqual([]);
  });
});

describe('MySQL model: a text answers each statement with its own result', () => {
  it('one result per statement', async () => {
    const c = new FakeMy();
    const out = await sendText(c, [statementOf('SELECT 1'), statementOf('W1'), statementOf('SELECT 2')]);
    expect(out.map((r) => r.rowCount)).toEqual([0, 1, 0]);
  });
  it('an answer that is not one result per statement is refused: ONE select of two rows for a text of two', async () => {
    const one: MyWire = { query: async () => [[{ a: 1 }, { a: 2 }], []] };
    await expect(sendText(one, [statementOf('SELECT 1'), statementOf('SELECT 2')])).rejects.toThrow(/did not answer each of 2 statements/);
    const short: MyWire = { query: async () => [[[{ a: 1 }]], []] };
    await expect(sendText(short, [statementOf('SELECT 1'), statementOf('SELECT 2')])).rejects.toThrow(/did not answer each/);
  });
  it('values are bound in the statements\' own order', async () => {
    let got: unknown[] = [];
    const spy: MyWire = { query: async (_t, v) => { got = v ?? []; return [[{ affectedRows: 1 }, { affectedRows: 1 }], []]; } };
    await sendText(spy, [statementOf('INSERT INTO t VALUES ($2, $1)', ['a', 'b']), statementOf('INSERT INTO t VALUES ($1)', ['c'])]);
    expect(got).toEqual(['b', 'a', 'c']);
  });
});

// 10. reads asked together (e)
describe('MySQL model: reads asked together', () => {
  /** A pool that answers each statement of a text with a row naming it; a statement `bad` makes the SERVER refuse the text, `lost` loses the connection. */
  const readPool = () => {
    const asked: string[] = [];
    const wire: MyWire = { query: async (text: string) => {
      asked.push(text);
      if (/lost/.test(text)) throw Object.assign(new Error('connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
      if (/bad/.test(text)) throw serverError(1054);
      const parts = text.split(';\n');
      return [parts.length === 1 ? [{ q: parts[0] }] : parts.map((q) => [{ q }]), []];
    } };
    return { wire, asked };
  };
  it('each asker gets the answer to its own read', async () => {
    const { wire, asked } = readPool();
    const lane = new ReadsInOneText(wire);
    const got = await Promise.all(['SELECT 1', 'SELECT 2', 'SELECT 3', 'SELECT 4'].map((q) => lane.run(q)));
    expect(got.map((r) => r.rows[0]!.q)).toEqual(['SELECT 1', 'SELECT 2', 'SELECT 3', 'SELECT 4']);
    expect(asked.length, 'in fewer texts than reads').toBeLessThan(4);
  });
  it('when the SERVER refuses one, the text\'s reads are asked again one by one: the failing one fails alone', async () => {
    const { wire } = readPool();
    const lane = new ReadsInOneText(wire);
    const settled = await Promise.allSettled(['SELECT 1', 'SELECT bad', 'SELECT 3'].map((q) => lane.run(q)));
    expect(settled.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect((settled[0] as PromiseFulfilledResult<{ rows: Array<{ q: string }> }>).value.rows[0]!.q).toBe('SELECT 1');
    expect((settled[2] as PromiseFulfilledResult<{ rows: Array<{ q: string }> }>).value.rows[0]!.q).toBe('SELECT 3');
    expect((settled[1] as PromiseRejectedResult).reason.errno).toBe(1054);
  });
  it('on a lost connection all fail at once, and nothing is asked again', async () => {
    const { wire, asked } = readPool();
    const lane = new ReadsInOneText(wire);
    const settled = await Promise.allSettled(['SELECT 1', 'SELECT lost', 'SELECT 3'].map((q) => lane.run(q)));
    expect(settled.map((x) => x.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(asked, 'the one text, once').toHaveLength(1);
  });
  it('e2: a refused connection (SQL state class 08, too many connections) is not asked again: every read fails at once', async () => {
    const asked: string[] = [];
    const wire: MyWire = { query: async (text: string) => { asked.push(text); throw Object.assign(new Error('Too many connections'), { errno: 1040, sqlState: '08004' }); } };
    const lane = new ReadsInOneText(wire);
    const settled = await Promise.allSettled(['SELECT 1', 'SELECT 2', 'SELECT 3'].map((q) => lane.run(q)));
    expect(settled.map((x) => x.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect((settled[0] as PromiseRejectedResult).reason.errno).toBe(1040);
    expect(asked, 'the one text, once').toHaveLength(1);
  });
  // The forms in which servers really refuse a connection, or a user's own limit: none of them is a statement's error.
  const REFUSALS: Array<[string, { errno?: number; sqlState?: string; code?: string }]> = [
    ['1040 with an EMPTY SQL state (MySQL refuses before it knows the client)', { errno: 1040, sqlState: '' }],
    ['1203 (a user has too many connections), SQL state 42000', { errno: 1203, sqlState: '42000' }],
    ['1226 (a user\'s resource limit), SQL state 42000', { errno: 1226, sqlState: '42000' }],
    ['a lost connection, with no SQL state', { code: 'PROTOCOL_CONNECTION_LOST' }],
  ];
  for (const [what, form] of REFUSALS) {
    it(`a connection refused as ${what}: the group fails as a whole and is asked ONCE, never one by one`, async () => {
      const asked: string[] = [];
      const wire: MyWire = { query: async (text: string) => { asked.push(text); throw Object.assign(new Error('refused'), form); } };
      const lane = new ReadsInOneText(wire);
      const settled = await Promise.allSettled(['SELECT 1', 'SELECT 2', 'SELECT 3'].map((q) => lane.run(q)));
      expect(settled.map((x) => x.status)).toEqual(['rejected', 'rejected', 'rejected']);
      expect(asked, 'the one text, once').toHaveLength(1);
    });
  }
  it('the opposite: a real statement error (SQL state 42S22, errno 1054) makes the reads be asked again one by one, and only the bad one fails', async () => {
    const asked: string[] = [];
    const wire: MyWire = { query: async (text: string) => {
      asked.push(text);
      if (/bad/.test(text)) throw serverError(1054, '42S22');
      const parts = text.split(';\n');
      return [parts.length === 1 ? [{ q: parts[0] }] : parts.map((q) => [{ q }]), []];
    } };
    const lane = new ReadsInOneText(wire);
    const settled = await Promise.allSettled(['SELECT 1', 'SELECT bad', 'SELECT 3'].map((q) => lane.run(q)));
    expect(settled.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(asked.length, 'the text, then each read on its own').toBe(4);
  });
  it('only a SELECT joins the lane', () => { expect(ReadsInOneText.takes('SELECT 1')).toBe(true); expect(ReadsInOneText.takes('  select 1')).toBe(true); expect(ReadsInOneText.takes('UPDATE t SET a = 1')).toBe(false); expect(ReadsInOneText.takes('WITH x AS (DELETE FROM t RETURNING 1) SELECT 1')).toBe(false); });
});

// The fault wrapper of the test tree (faults.ts, as src/store/faults.ts) must hand `mayFail` on: a duplicate key the body handles
// is the body's, not the transaction's. Without it the whole transaction failed and was rerun until StoreContendedError.
describe('MySQL model: a transaction through the fault wrapper', () => {
  const engineOver = (c: FakeMy, together: boolean): SqlEngine => {
    const log = new LockLog();
    const runner = {
      classify: mysqlDialect.classify,
      attempt: <T>(fn: (tx: SqlTx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T> =>
        mysqlTransaction(c, together, (t) => fn({ dialect: mysqlDialect, locks, attempt, ...t }), () => undefined),
    };
    return {
      family: 'sql', dialect: mysqlDialect, log, serverVersion: '8.0.36',
      transaction: (fn, o) => runTransaction(runner, log, fn, o),
      query: async () => ({ rows: [], rowCount: 0 }),
      schemaSession: async () => { throw new Error('not used'); },
      catalog: async () => ({ tables: new Set(), indexes: new Set() }),
      close: async () => undefined,
    } as SqlEngine;
  };
  const wrapped = (c: FakeMy, together: boolean): SqlEngine => faultSeams().seams.engine(engineOver(c, together)) as SqlEngine;

  for (const together of [true, false]) {
    it(`${together ? 'together' : 'each on its own'}: a handled duplicate key in the middle commits, and its neighbours are kept`, async () => {
      const probe = new FakeMy();
      await mysqlTransaction(probe, together, (t) => firstUseInsert(asTx(t), { table: 'owners', key: { id: 'x' }, values: { v: 1 } }), () => undefined);
      const insert = probe.seen.find((x) => x.startsWith('INSERT'))!.split('|')[0]!;
      const c = new FakeMy({ fail: new Map([[insert, err(1062)]]) });
      await wrapped(c, together).transaction(async (tx) => {
        await later(tx, tx.query(W(1)), { rows: 1 });
        await firstUseInsert(tx, { table: 'owners', key: { id: 'x' }, values: { v: 1 } });
        await later(tx, tx.query(W(2)), { rows: 1 });
      }, { label: 'mt-wrapped' });
      expect(c.committed.map((x) => x.slice(0, 2))).toEqual(['W1', 'W2']);
    });
  }
});

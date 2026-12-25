// A Postgres transaction may send a statement before the one ahead of it is answered (`later`, sql-dialect/dialect.ts).
// What must stay as if each had been awaited: a statement that fails fails the whole transaction with ITS error (the server
// answers every later one 25P02, and COMMIT with a silent ROLLBACK), a refused answer writes nothing, a conflict is retried
// as a whole, the order is the order written, and the client goes back to the pool as it came.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { openPostgres } from '../../src/store/sql-dialect/postgres.js';
import { later, type SqlEngine } from '../../src/store/sql-dialect/dialect.js';

const URL_ = process.env.GNL_PG_URL;
const T = `later_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!URL_).each(['a client that pipelines', 'a client that does not'])('%s', (kind) => {
  const t = `${T}_${kind.includes('not') ? 'n' : 'p'}`;
  let pool: pg.Pool;
  let e: SqlEngine;
  const seen: pg.PoolClient[] = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 4 });
    pool.on('connect', (c) => { seen.push(c as pg.PoolClient); if (kind.includes('not')) delete (c as unknown as { pipeline?: unknown }).pipeline; });
    e = await openPostgres({ pool });
    await pool.query(`CREATE TABLE ${t} (id INT PRIMARY KEY, v INT NOT NULL CHECK (v >= 0))`);
  });
  afterAll(async () => { await pool.query(`DROP TABLE IF EXISTS ${t}`); await pool.end(); });
  const rows = async () => (await pool.query(`SELECT id, v FROM ${t} ORDER BY id`)).rows;
  const put = (id: number, v: number) => [`INSERT INTO ${t} (id, v) VALUES ($1, $2)`, [id, v]] as const;
  const clear = () => pool.query(`DELETE FROM ${t}`);

  it('the last statement fails: the transaction rejects with that error, and what came before it is not there', async () => {
    await clear();
    await expect(e.transaction(async (tx) => { await later(tx, tx.query(...put(1, 1)), { rows: 1 }); await later(tx, tx.query(...put(2, -1)), { rows: 1 }); })).rejects.toMatchObject({ code: '23514' });
    expect(await rows()).toEqual([]);
  });

  it('a failure in the middle is the error a later, awaited statement reports (not 25P02)', async () => {
    await clear();
    await expect(e.transaction(async (tx) => {
      await later(tx, tx.query(...put(1, -1)), { rows: 1 });
      await later(tx, tx.query(...put(2, 2)), { rows: 1 });
      await tx.query(`SELECT 1 AS x`);
    })).rejects.toMatchObject({ code: '23514' });
    expect(await rows()).toEqual([]);
  });

  it('an answer its check refuses rolls the transaction back, even when it is the last statement', async () => {
    await clear();
    await expect(e.transaction(async (tx) => {
      await later(tx, tx.query(...put(1, 1)), { rows: 1 });
      await later(tx, tx.query(`UPDATE ${t} SET v = 5 WHERE id = 99`), (r) => { if (r.rowCount !== 1) throw new TypeError('not there'); });
    })).rejects.toThrow('not there');
    expect(await rows()).toEqual([]);
  });

  it('a statement that changed another number of rows than it says rolls the transaction back; one that says any does not', async () => {
    await clear();
    const miss = [`UPDATE ${t} SET v = 5 WHERE id = 99`] as const;
    await expect(e.transaction(async (tx) => {
      await later(tx, tx.query(...put(1, 1)), { rows: 1 });
      await later(tx, tx.query(...miss), { rows: 1 });
      await later(tx, tx.query(...put(2, 1)), { rows: 1 });
    })).rejects.toThrow('changed 0 rows where 1 were expected');
    expect(await rows()).toEqual([]);
    await e.transaction(async (tx) => { await later(tx, tx.query(...put(1, 1)), { rows: 1 }); await later(tx, tx.query(...miss), { rows: 'any' }); });
    expect(await rows()).toEqual([{ id: 1, v: 1 }]);
  });

  it('a body that throws while statements are on the wire writes nothing', async () => {
    await clear();
    await expect(e.transaction(async (tx) => { await later(tx, tx.query(...put(1, 1)), { rows: 1 }); throw new Error('stop'); })).rejects.toThrow('stop');
    expect(await rows()).toEqual([]);
  });

  it('a duplicate key met by a statement nobody waits for runs the whole transaction again', async () => {
    await clear();
    let attempts = 0;
    await e.transaction(async (tx) => {
      attempts = tx.attempt;
      await later(tx, tx.query(...put(tx.attempt === 1 ? 7 : 8, 1)), { rows: 1 });
      if (tx.attempt === 1) await later(tx, tx.query(...put(7, 2)), { rows: 1 });
    });
    expect(attempts).toBe(2);
    expect(await rows()).toEqual([{ id: 8, v: 1 }]);
  });

  it('a duplicate key followed by a statement that is awaited still runs the whole transaction again', async () => {
    await clear();
    let attempts = 0;
    await e.transaction(async (tx) => {
      attempts = tx.attempt;
      await later(tx, tx.query(...put(tx.attempt === 1 ? 7 : 8, 1)), { rows: 1 });
      if (tx.attempt === 1) await later(tx, tx.query(...put(7, 2)), { rows: 1 });
      await later(tx, tx.query(...put(9, 1)), { rows: 1 });
      await tx.query(`SELECT 1 AS x`);
    });
    expect(attempts).toBe(2);
    expect(await rows()).toEqual([{ id: 8, v: 1 }, { id: 9, v: 1 }]);
  });

  it.each(['a write first', 'a read first'])('a BEGIN the server refuses leaves nothing written (%s)', async (first) => {
    await clear();
    const one = new pg.Pool({ connectionString: URL_, max: 1 });
    one.on('connect', (c) => {
      if (kind.includes('not')) delete (c as unknown as { pipeline?: unknown }).pipeline;
      const query = c.query.bind(c) as (...a: unknown[]) => unknown;
      (c as unknown as { query: unknown }).query = (sql: unknown, ...a: unknown[]) => query(typeof sql === 'string' && sql.startsWith('BEGIN') ? 'SELECT 1/0' : sql, ...a);
    });
    try {
      const refusing = await openPostgres({ pool: one });
      await expect(refusing.transaction(async (tx) => {
        if (first === 'a read first') await later(tx, tx.query(`SELECT 1 AS x`), { rows: 1 });
        await later(tx, tx.query(...put(1, 1)), { rows: 1 });
        await later(tx, tx.query(...put(2, 1)), { rows: 1 });
      })).rejects.toMatchObject({ code: '22012' });
      expect(await rows()).toEqual([]);
    } finally { await one.end(); }
  });

  it('two transactions that lock each other out: one is rolled back by the server and run again, both are applied once', async () => {
    await clear();
    await pool.query(`INSERT INTO ${t} (id, v) VALUES (1, 0), (2, 0)`);
    let both = 0; let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const attempts = [0, 0];
    const add = (n: number, first: number, second: number) => e.transaction(async (tx) => {
      attempts[n] = tx.attempt;
      await tx.query(`UPDATE ${t} SET v = v + 1 WHERE id = $1`, [first]);
      if (tx.attempt === 1) { if (++both === 2) open(); await gate; }
      await later(tx, tx.query(`UPDATE ${t} SET v = v + 1 WHERE id = $1`, [second]), { rows: 1 });
    });
    await Promise.all([add(0, 1, 2), add(1, 2, 1)]);
    expect(Math.max(...attempts), 'the server did break a deadlock').toBeGreaterThan(1);
    expect(await rows()).toEqual([{ id: 1, v: 2 }, { id: 2, v: 2 }]);
  }, 30_000);

  it('one statement on its own is written without a BEGIN, is run again after a conflict, and never has a second beside it', async () => {
    await clear();
    let attempts = 0;
    await e.transaction((tx) => { attempts = tx.attempt; return tx.query(...put(1, 1)); }, { single: true });
    expect(attempts).toBe(1);
    await e.transaction((tx) => { attempts = tx.attempt; return tx.query(...put(tx.attempt === 1 ? 1 : 2, 1)); }, { single: true });
    expect(attempts, 'the duplicate key ran it again').toBe(2);
    await expect(e.transaction(async (tx) => { await tx.query(...put(3, 1)); await tx.query(...put(4, 1)); }, { single: true })).rejects.toThrow('second statement');
    expect(await rows()).toEqual([{ id: 1, v: 1 }, { id: 2, v: 1 }, { id: 3, v: 1 }]);
  });

  it('statements run in the order written, and the client goes back as it came', async () => {
    await clear();
    await e.transaction(async (tx) => {
      await later(tx, tx.query(...put(1, 1)), { rows: 1 });
      for (let i = 0; i < 50; i++) await later(tx, tx.query(`UPDATE ${t} SET v = v * 2 % 1000003 + ${i} WHERE id = 1`), { rows: 1 });
    });
    let v = 1; for (let i = 0; i < 50; i++) v = (v * 2) % 1000003 + i;
    expect(await rows()).toEqual([{ id: 1, v }]);
    for (const c of seen) expect((c as unknown as { pipeline?: unknown }).pipeline).toBe(kind.includes('not') ? undefined : false);
  });
});

// Reads asked at once (`together`, store/together.ts) take one connection on a Postgres client that sends ahead and at most
// two elsewhere: a message must not cost the pool more connections because it waits less. One that fails fails alone, its
// connection is not lent again, and two groups never share.
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { NarrowLane, SharedLane, together } from '../../src/store/together.js';
import { openPostgres } from '../../src/store/sql-dialect/postgres.js';
import { openMysql } from '../../src/store/sql-dialect/mysql.js';

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

describe('the lanes', () => {
  it('a shared lane lends one connection to all, gives it back with the last answer, and takes a new one afterwards', async () => {
    let taken = 0; const back: unknown[] = [];
    const lane = new SharedLane<number>(async () => ++taken, (c, broken) => back.push([c, broken]));
    const slow = gate();
    const a = lane.run(async (c) => { await slow.p; return c; });
    expect(await lane.run(async (c) => c)).toBe(1);
    expect(back).toEqual([]);
    slow.open();
    expect(await a).toBe(1);
    expect(back).toEqual([[1, undefined]]);
    expect(await lane.run(async (c) => c)).toBe(2);
  });

  it('a statement that failed fails alone; its connection takes no further one and goes back as broken', async () => {
    let taken = 0; const back: unknown[] = []; const bad = new Error('bad');
    const lane = new SharedLane<number>(async () => ++taken, (c, broken) => back.push([c, broken]));
    const slow = gate();
    const beside = lane.run(async (c) => { await slow.p; return c; });
    await expect(lane.run(async () => { throw bad; })).rejects.toBe(bad);
    expect(await lane.run(async (c) => c)).toBe(2);
    slow.open();
    expect(await beside).toBe(1);
    expect(back).toEqual([[2, undefined], [1, bad]]);
  });

  it('a connection that cannot be had refuses every statement that asked for it, and is asked for again', async () => {
    let tries = 0; const back: unknown[] = [];
    const lane = new SharedLane<number>(async () => { if (++tries === 1) throw new Error('none free'); return tries; }, (c) => back.push(c));
    const both = await Promise.allSettled([lane.run(async (c) => c), lane.run(async (c) => c)]);
    expect(both.map((x) => x.status)).toEqual(['rejected', 'rejected']);
    expect(back).toEqual([]);
    expect(await lane.run(async (c) => c)).toBe(2);
  });

  it('a narrow lane runs two at a time, in the order asked, past a failure', async () => {
    const lane = new NarrowLane(); let busy = 0; let peak = 0; const order: number[] = [];
    const out = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => lane.run(async () => {
      order.push(i); peak = Math.max(peak, ++busy); await new Promise((r) => setImmediate(r)); busy--; if (i === 1) throw new Error('one'); return i;
    })));
    expect([peak, order]).toEqual([2, [0, 1, 2, 3, 4, 5]]);
    expect(out.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  });
});

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends) await e(); });

describe.skipIf(!process.env.GNL_PG_URL).each([['a client that sends ahead', 1], ['a client that does not', 2]] as const)('Postgres, %s', (kind, most) => {
  it(`five reads of a group take ${most} at most; a failing one fails alone; two groups do not share`, async () => {
    const pool = new pg.Pool({ connectionString: process.env.GNL_PG_URL, max: 8 });
    ends.push(() => pool.end());
    if (most === 2) pool.on('connect', (c) => { delete (c as unknown as { pipeline?: unknown }).pipeline; });
    const e = await openPostgres({ pool });
    let busy = 0; let peak = 0;
    // Counted from the moment a connection is asked for: how fast each one opens must not decide the count.
    const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
    pool.connect = (() => { peak = Math.max(peak, ++busy); return connect(); }) as typeof pool.connect;
    pool.on('release', () => { busy--; });
    const beside = together();
    const got = await Promise.allSettled([1, 2, 0, 4, 5].map((n) => beside(() => e.query('SELECT 10 / $1::int AS v', [n]))));
    expect(got.map((x) => (x.status === 'fulfilled' ? x.value.rows[0]!.v : (x.reason as { code?: string }).code))).toEqual([10, 5, '22012', 2, 2]);
    expect(peak).toBe(most);
    expect(busy).toBe(0);
    peak = 0;
    const other = together();
    await Promise.all([beside(() => e.query('SELECT 1')), other(() => e.query('SELECT 1'))]);
    expect(peak).toBe(2);
    // The client goes back as it came: a transaction sends ahead on it again, and leaves nothing open.
    expect(await e.transaction(async (tx) => (await tx.query('SELECT 7 AS v')).rows[0]!.v)).toBe(7);
    expect(busy).toBe(0);
    await e.close();
  });
});

const MY = [['mysql', process.env.GNL_MYSQL_URL], ['mariadb', process.env.GNL_MARIADB_URL]] as const;
describe.each(MY)('%s', (_name, url) => {
  it.skipIf(!url)('five reads of a group are two at a time', async () => {
    const e = await openMysql({ connectionString: url! });
    ends.push(() => e.close());
    const beside = together();
    // Each says how many of the group's marked statements the server is running, itself included.
    const mark = `/*g${process.pid}*/`;
    const seen = await Promise.all([1, 2, 3, 4, 5].map(() => beside(() => e.query(`SELECT ${mark} SLEEP(0.05) AS s, (SELECT COUNT(*) FROM information_schema.processlist WHERE info LIKE '%${mark}%') AS n`))));
    expect(Math.max(...seen.map((r) => Number(r.rows[0]!.n)))).toBeLessThanOrEqual(2);
  });
});

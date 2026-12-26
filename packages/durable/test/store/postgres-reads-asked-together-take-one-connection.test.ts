// P3, written from the promise alone. The reads of one group (`together()`) on Postgres use ONE connection; a failing read
// does not fail the others; the connection goes back to the pool usable (no open transaction, the `pipeline` flag as it
// came). Also on a pool the user handed in.
// LOCAL cells run the real `openPostgres` over a model of a pool (connections counted, answers in the order sent, a second
// statement on a client that was not told it may send ahead is recorded as a violation): the mechanism, against what `pg`
// 8.23 documents. SERVER cells (GNL_PG_URL) run the same on a real Postgres with its own pool and with a handed one,
// where one connection is one backend pid.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { openPostgres } from '../../src/store/sql-dialect/postgres.js';
import { together } from '../../src/store/together.js';
import { engineOf } from '../../src/store/port.js';
import type { SqlEngine } from '../../src/store/sql-dialect/dialect.js';
import { LEGS, legIt } from './harness.js';

const durableRequire = createRequire(join(__dirname, '..', '..', 'package.json'));

// ---- the model of a pool --------------------------------------------------------------------------------------------

class FakeClient {
  private flag: boolean | undefined = false;
  /** Whether anything ever told this client it may send ahead. */
  raised = false;
  get pipeline(): boolean | undefined { return this.flag; }
  set pipeline(v: boolean | undefined) { if (v === true) this.raised = true; this.flag = v; }
  busy = 0;
  inTx = false;
  readonly sent: string[] = [];
  released: Array<{ error: unknown }> = [];
  violations = 0;
  private line: Promise<unknown> = Promise.resolve();
  constructor(readonly id: number, private readonly failing: Map<string, Error>) {}
  on(): void { /* the pool's error listener */ }
  removeListener(): void { /* ditto */ }
  query(sql: string): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> {
    // `pg` deprecates a second statement on a busy client unless it was told it may send ahead.
    if (this.busy > 0 && this.pipeline !== true) this.violations++;
    this.busy++;
    this.sent.push(sql);
    const done = this.line.then(() => new Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>((resolve, reject) => setImmediate(() => {
      this.busy--;
      if (/^BEGIN/i.test(sql)) this.inTx = true;
      else if (/^(COMMIT|ROLLBACK)/i.test(sql)) this.inTx = false;
      const failure = this.failing.get(sql);
      if (failure) return reject(failure);
      const read = /^SELECT (\w+)/i.exec(sql);
      resolve({ rows: [{ tag: read?.[1] ?? null }], rowCount: 1 });
    })));
    this.line = done.catch(() => undefined);
    return done;
  }
  release(error?: unknown): void { this.released.push({ error }); this.lentTo = undefined; this.onRelease?.(); }
  lentTo: object | undefined;
  onRelease?: () => void;
}

class FakePool {
  readonly clients: FakeClient[] = [];
  connects = 0;
  private readonly waiting: Array<() => void> = [];
  readonly failing = new Map<string, Error>();
  readonly options: { max: number };
  constructor(max: number, private readonly pipelines = true, private readonly native = false) { this.options = { max }; }
  on(): void { /* */ }
  async end(): Promise<void> { /* */ }
  async query(sql: string): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> {
    if (/max_connections/.test(sql)) return { rows: [{ max_connections: '100' }], rowCount: 1 };
    throw new Error(`the model pool does not answer ${sql}`);
  }
  async connect(): Promise<FakeClient> {
    // A connection in use is not lent twice: a pool at its size waits for a release.
    for (;;) {
      const free = this.clients.find((c) => c.lentTo === undefined);
      if (free) { free.lentTo = {}; this.connects++; return free; }
      if (this.clients.length < this.options.max) {
        const c = new FakeClient(this.clients.length + 1, this.failing);
        if (!this.pipelines) c.pipeline = undefined;
        if (this.native) (c as unknown as { native: object }).native = {};
        c.lentTo = {}; this.clients.push(c); this.connects++;
        c.onRelease = () => { const w = this.waiting.shift(); if (w) w(); };
        return c;
      }
      await new Promise<void>((go) => this.waiting.push(go));
    }
  }
}

async function open(max: number, native = false): Promise<{ pool: FakePool; engine: SqlEngine }> {
  const pool = new FakePool(max, true, native);
  // The store asks its version and probes advisory locks once at open: the model answers both as plain reads.
  const engine = await openPostgres({ pool, warn: () => undefined });
  return { pool, engine };
}

const reads = (engine: SqlEngine, tags: string[]) => tags.map((t) => engine.query(`SELECT ${t}`));

describe('P3 (model of a pool): the reads of one group take one connection', () => {
  it('six reads asked together run on ONE connection, which goes back as it came', async () => {
    const { pool, engine } = await open(4);
    const before = pool.connects;
    const group = together();
    const answers = await group(() => Promise.all(reads(engine, ['a', 'b', 'c', 'd', 'e', 'f'])));
    expect(answers.map((r) => r.rows[0]!.tag)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(pool.connects - before, 'one checkout for the six').toBe(1);
    const used = pool.clients.filter((c) => c.sent.some((s) => /^SELECT [a-f]$/.test(s)));
    expect(used).toHaveLength(1);
    const c = used[0]!;
    expect(c.sent.filter((s) => /^SELECT [a-f]$/.test(s))).toEqual(['SELECT a', 'SELECT b', 'SELECT c', 'SELECT d', 'SELECT e', 'SELECT f']);
    expect(c.violations, 'it was told it may send ahead before the second statement').toBe(0);
    expect(c.pipeline, 'the flag is as it came').toBe(false);
    expect(c.inTx, 'no transaction left open').toBe(false);
    expect(c.sent.some((s) => /^(BEGIN|SAVEPOINT)/i.test(s)), 'a read asks for no transaction').toBe(false);
    expect(c.lentTo, 'it is back in the pool').toBeUndefined();
    expect(c.released.at(-1)!.error, 'back as a usable client, not a broken one').toBeUndefined();
    await engine.close();
  });

  it('a failing read fails alone: the others answer, the failing one has its own error, the client goes back with the flag as it came', async () => {
    const { pool, engine } = await open(4);
    const boom = Object.assign(new Error('division by zero'), { code: '22012' });
    pool.failing.set('SELECT bad', boom);
    const before = pool.connects;
    const releasedBefore = pool.clients.reduce((n, c) => n + c.released.length, 0);
    const settled = await together()(() => Promise.allSettled(reads(engine, ['a', 'b', 'bad', 'c', 'd'])));
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect((settled[2] as PromiseRejectedResult).reason).toBe(boom);
    expect(settled.filter((s) => s.status === 'fulfilled').map((s) => (s as PromiseFulfilledResult<{ rows: Array<{ tag: string }> }>).value.rows[0]!.tag)).toEqual(['a', 'b', 'c', 'd']);
    expect(pool.connects - before, 'still one checkout').toBe(1);
    for (const c of pool.clients) {
      expect(c.lentTo, `client ${c.id} is back in the pool`).toBeUndefined();
      expect(c.pipeline, `client ${c.id}: the flag as it came`).toBe(false);
      expect(c.inTx).toBe(false);
      expect(c.violations).toBe(0);
    }
    expect(pool.clients.reduce((n, c) => n + c.released.length, 0) - releasedBefore, 'the group\'s connection is given back once').toBe(1);
    // The pool still serves a plain read afterwards.
    expect((await engine.query('SELECT after')).rows[0]!.tag).toBe('after');
    await engine.close();
  });

  it('a pool of ONE connection (the user\'s own) serves a group of reads without waiting on itself', async () => {
    const { pool, engine } = await open(1);
    const answers = await together()(() => Promise.all(reads(engine, ['a', 'b', 'c', 'd', 'e'])));
    expect(answers).toHaveLength(5);
    expect(pool.clients).toHaveLength(1);
    expect(pool.clients[0]!.violations).toBe(0);
    expect(pool.clients[0]!.pipeline).toBe(false);
    expect(pool.clients[0]!.lentTo).toBeUndefined();
    await engine.close();
  });

  it('two groups at once are two steps: each has its own connection, and neither group\'s reads go on the other\'s', async () => {
    const { pool, engine } = await open(4);
    const before = pool.connects;
    const [x, y] = await Promise.all([
      together()(() => Promise.all(reads(engine, ['x1', 'x2', 'x3']))),
      together()(() => Promise.all(reads(engine, ['y1', 'y2', 'y3']))),
    ]);
    expect(x).toHaveLength(3); expect(y).toHaveLength(3);
    expect(pool.connects - before).toBe(2);
    const own = (p: string) => pool.clients.filter((c) => c.sent.some((s) => s.startsWith(`SELECT ${p}`)));
    expect(own('x')).toHaveLength(1);
    expect(own('y')).toHaveLength(1);
    expect(own('x')[0]).not.toBe(own('y')[0]);
    expect(own('x')[0]!.sent.some((s) => s.startsWith('SELECT y'))).toBe(false);
    await engine.close();
  });

  it('the next group asked after the first is done takes a connection again (a lease is not kept past its last answer)', async () => {
    const { pool, engine } = await open(2);
    const before = pool.connects;
    await together()(() => Promise.all(reads(engine, ['a', 'b'])));
    await together()(() => Promise.all(reads(engine, ['c', 'd'])));
    expect(pool.connects - before).toBe(2);
    expect(pool.clients.every((c) => c.lentTo === undefined && c.pipeline === false)).toBe(true);
    await engine.close();
  });
});

describe('N6 (model of a pool) a native client sends nothing ahead, so a group does not share it', () => {
  it('five reads of a group never overlap on one connection, at most two connections, the flag never raised', async () => {
    const { pool, engine } = await open(4, true);
    const before = pool.connects;
    const answers = await together()(() => Promise.all(reads(engine, ['a', 'b', 'c', 'd', 'e'])));
    expect(answers).toHaveLength(5);
    expect(before).toBeGreaterThan(0);
    expect(pool.clients.length, 'at most two connections were ever open at once, as for a client that cannot send ahead').toBeLessThanOrEqual(2);
    for (const c of pool.clients) { expect(c.violations, `client ${c.id}`).toBe(0); expect(c.pipeline).toBe(false); expect(c.raised, `client ${c.id} was never told it may send ahead`).toBe(false); expect(c.lentTo).toBeUndefined(); }
    await engine.close();
  });
});

// ---- on a real Postgres ---------------------------------------------------------------------------------------------

const pg = LEGS.find((l) => l.name === 'postgres')!;
type PoolLike = { connect(): Promise<{ query(s: string): Promise<{ rows: any[] }>; release(e?: unknown): void; pipeline?: boolean }>; end(): Promise<void> };

async function stateOf(url: string, pid: number): Promise<string | undefined> {
  const Client = durableRequire('pg').Client;
  const c = new Client({ connectionString: url });
  await c.connect();
  try { return (await c.query('SELECT state FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0]?.state; } finally { await c.end(); }
}

describe('P3 on a real Postgres', () => {
  legIt(pg, 'five reads asked together are answered by ONE backend', async () => {
    const t = await pg.fresh();
    const s = await t.open();
    const e = engineOf(s) as SqlEngine;
    const pids = await together()(() => Promise.all([1, 2, 3, 4, 5].map(() => e.query('SELECT pg_backend_pid() AS pid'))));
    expect(new Set(pids.map((r) => r.rows[0]!.pid)).size).toBe(1);
  });

  legIt(pg, 'a failing read fails alone and the others are answered by the same backend', async () => {
    const t = await pg.fresh();
    const e = engineOf(await t.open()) as SqlEngine;
    const settled = await together()(() => Promise.allSettled([
      e.query('SELECT pg_backend_pid() AS pid'),
      e.query('SELECT 1/0 AS boom'),
      e.query('SELECT pg_backend_pid() AS pid'),
      e.query('SELECT pg_backend_pid() AS pid'),
    ]));
    expect(settled.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    expect(((settled[1] as PromiseRejectedResult).reason as { code?: string }).code).toBe('22012');
    const ok = settled.filter((x) => x.status === 'fulfilled').map((x) => (x as PromiseFulfilledResult<{ rows: Array<{ pid: number }> }>).value.rows[0]!.pid);
    expect(new Set(ok).size).toBe(1);
    // The store goes on serving.
    expect((await e.query('SELECT 1 AS one')).rows[0]!.one).toBe(1);
  });

  for (const handedSize of [1, 3]) {
    legIt(pg, `on a pool the user handed in (max ${handedSize}): one backend for the group, and it goes back idle, flag as it came`, async () => {
      const t = await pg.fresh();
      const Pool = durableRequire('pg').Pool;
      const pool: PoolLike = new Pool({ connectionString: (t.options as { connectionString: string }).connectionString, max: handedSize });
      try {
        // The flag a client of this driver comes with (`false` on pg 8.23, absent on an older one): it must be the same afterwards.
        const first = await pool.connect(); const cameWith = first.pipeline; first.release();
        const s = await t.open({ pool } as never);
        const e = engineOf(s) as SqlEngine;
        const pids = await together()(() => Promise.all([1, 2, 3, 4, 5, 6].map(() => e.query('SELECT pg_backend_pid() AS pid'))));
        const one = new Set(pids.map((r) => r.rows[0]!.pid));
        expect(one.size, 'one backend answered all six').toBe(1);
        const pid = [...one][0] as number;
        // As seen from another session: the backend that answered is idle, not `idle in transaction`.
        expect(await stateOf((t.options as { connectionString: string }).connectionString, pid), 'no transaction left open on it').toBe('idle');
        const c = await pool.connect();
        try { expect(c.pipeline, 'the flag as it came').toBe(cameWith); } finally { c.release(); }
      } finally { await pool.end().catch(() => undefined); }
    });
  }
});

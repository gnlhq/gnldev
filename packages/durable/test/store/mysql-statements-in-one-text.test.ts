// MySQL and MariaDB on REAL servers (GNL_MYSQL_URL, GNL_MARIADB_URL; skipped visibly otherwise): statements whose answers
// nobody waits for travel in one text with the next. The same promises as the model in mysql-statements-in-one-text-model.test.ts
// (which runs locally), here against what the servers really do: a failing statement in a text, a REAL deadlock, order, the
// handled duplicate, a single-statement transaction, values that are never SQL, the 1 MiB bound, a handed pool with and without
// the option, reads asked together. Every transaction goes through the store's own engine, on a database of its own.
// Order is set by gates the test opens, never by a pause. Mind `legIt`'s fourth parameter: the timeout is the FIFTH.
import { describe, expect } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { LEGS, legIt, type Leg } from './harness.js';
import { engineOf, type Store } from '../../src/store/port.js';
import { later, type SqlEngine, type SqlTx } from '../../src/store/sql-dialect/dialect.js';
import { openMysql, MYSQL_CONNECTION } from '../../src/store/sql-dialect/mysql.js';
import { firstUseInsert } from '../../src/store/sql-helpers.js';
import { insertFactIn, readFactIn } from '../../src/store/schema/sql.js';
import { together } from '../../src/store/together.js';
import { StoreContendedError } from '../../src/store/errors.js';

const durableRequire = createRequire(join(__dirname, '..', '..', 'package.json'));
const SERVER_LEGS = LEGS.filter((l) => l.name === 'mysql' || l.name === 'mariadb');
const TIMEOUT = 120_000;
const CHECK_VIOLATION = [3819, 4025]; // MySQL 8, MariaDB 10.6+

const url = (t: { options: unknown }) => (t.options as { connectionString: string }).connectionString;

interface World { e: SqlEngine; store: Store; url: string; raw<T = any>(sql: string, values?: unknown[]): Promise<T[]> }

async function world(leg: Leg, poolSize?: number): Promise<World> {
  const t = await leg.fresh();
  const store = await t.open(poolSize ? ({ poolSize } as never) : undefined);
  const e = engineOf(store) as SqlEngine;
  const my = durableRequire('mysql2/promise');
  const raw = async (sql: string, values?: unknown[]) => { const c = await my.createConnection({ uri: url(t), charset: 'utf8mb4', dateStrings: true, supportBigNumbers: true }); try { const [rows] = await c.query(sql, values); return rows as any[]; } finally { await c.end(); } };
  await raw('CREATE TABLE gnl_mt_rows (id INT PRIMARY KEY, n INT NOT NULL, CONSTRAINT mt_n CHECK (n >= 0))');
  await raw('CREATE TABLE gnl_mt_log (seq INT AUTO_INCREMENT PRIMARY KEY, tag VARCHAR(40) NOT NULL)');
  await raw('CREATE TABLE gnl_mt_canary (id INT PRIMARY KEY)');
  await raw('INSERT INTO gnl_mt_canary VALUES (1)');
  return { e, store, url: url(t), raw };
}
const codeOf = (e: unknown) => (e as { errno?: number } | undefined)?.errno;
/** A duplicate key still there after every rerun: the transaction helper throws StoreContendedError (reason `duplicate`, transaction.ts) with the server's error as its cause. */
function expectDuplicate(e: unknown): void {
  expect(e).toBeInstanceOf(StoreContendedError);
  expect((e as StoreContendedError).reason).toBe('duplicate');
  expect(codeOf((e as StoreContendedError).cause), 'the server\'s own error is the cause').toBe(1062);
}
const caught = (p: Promise<unknown>) => p.then(() => undefined, (x) => x);
const put = (tx: SqlTx, id: number, n = 1) => later(tx, tx.query('INSERT INTO gnl_mt_rows (id, n) VALUES ($1, $2)', [id, n]), { rows: 1 });
const ids = async (w: World) => (await w.raw('SELECT id FROM gnl_mt_rows ORDER BY id')).map((r) => r.id);

describe('MySQL and MariaDB: statements in one text, on a real server', () => {
  for (const leg of SERVER_LEGS) {
    // 1
    for (const at of [1, 2, 3]) {
      legIt(leg, `three deferred inserts, #${at} violates a constraint: nothing stored, the caller gets the server's own code`, async () => {
        const w = await world(leg);
        const e = await caught(w.e.transaction(async (tx) => { for (let i = 1; i <= 3; i++) await put(tx, i, i === at ? -1 : 1); }, { label: 'mt' }));
        expect(CHECK_VIOLATION).toContain(codeOf(e));
        expect(await ids(w)).toEqual([]);
      }, undefined, TIMEOUT);
    }
    legIt(leg, 'a statement that changes another number of rows than stated, in the first, middle or last place: nothing stored', async () => {
      const w = await world(leg);
      for (const at of [1, 2, 3]) {
        const e = await caught(w.e.transaction(async (tx) => {
          for (let i = 1; i <= 3; i++) {
            if (i === at) await later(tx, tx.query('UPDATE gnl_mt_rows SET n = 5 WHERE id = $1', [999]), { rows: 1 });
            else await put(tx, 100 * at + i);
          }
        }, { label: 'mt' }));
        expect(String((e as Error).message), `at ${at}`).toMatch(/0 rows where 1 were expected/);
      }
      expect(await ids(w)).toEqual([]);
    }, undefined, TIMEOUT);
    legIt(leg, 'two failing statements in one transaction: the caller gets the FIRST failure', async () => {
      const w = await world(leg);
      await w.raw('INSERT INTO gnl_mt_rows VALUES (7, 1)');
      const e = await caught(w.e.transaction(async (tx) => { await put(tx, 1); await put(tx, 7); await put(tx, 2, -1); }, { label: 'mt' }));
      expectDuplicate(e); // the duplicate key (1062) came first; the check violation never ran
      expect(await ids(w)).toEqual([7]);
    }, undefined, TIMEOUT);

    // 2 a REAL deadlock
    legIt(leg, 'a real deadlock between two transactions with deferred statements behind it: the whole transaction runs again and is stored once; nothing is committed on its own', async () => {
      const w = await world(leg);
      await w.raw('INSERT INTO gnl_mt_rows VALUES (1, 0), (2, 0)');
      let both = 0; let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      const attempts = [0, 0];
      const run = (who: number, first: number, second: number) => w.e.transaction(async (tx) => {
        attempts[who] = tx.attempt;
        await tx.query('UPDATE gnl_mt_rows SET n = n + 1 WHERE id = $1', [first]);
        if (tx.attempt === 1) { if (++both === 2) open(); await gate; }
        // the statement that deadlocks, and statements deferred behind it in the same text
        await later(tx, tx.query('UPDATE gnl_mt_rows SET n = n + 1 WHERE id = $1', [second]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO gnl_mt_log (tag) VALUES ($1)', [`tx${who}`]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO gnl_mt_log (tag) VALUES ($1)', [`tx${who}-b`]), { rows: 1 });
      }, { label: 'mt-deadlock' });
      await Promise.all([run(0, 1, 2), run(1, 2, 1)]);
      expect(Math.max(...attempts), 'the server did break a deadlock').toBeGreaterThan(1);
      expect((await w.raw('SELECT id, n FROM gnl_mt_rows ORDER BY id')).map((r) => [r.id, Number(r.n)])).toEqual([[1, 2], [2, 2]]);
      const tags = (await w.raw('SELECT tag FROM gnl_mt_log ORDER BY tag')).map((r) => r.tag);
      expect(tags, 'each transaction stored its statements once: a statement sent after the deadlock would have been committed on its own, and again by the rerun').toEqual(['tx0', 'tx0-b', 'tx1', 'tx1-b']);
    }, undefined, TIMEOUT);

    // 3
    legIt(leg, 'deferred, awaited and concurrently asked statements mixed, and a helper\'s insert: the server runs them in the order written', async () => {
      const w = await world(leg);
      const log = (tx: SqlTx, tag: string) => tx.query('INSERT INTO gnl_mt_log (tag) VALUES ($1)', [tag]);
      await w.e.transaction(async (tx) => {
        await later(tx, log(tx, '1'), { rows: 1 });
        await log(tx, '2');
        const c = Promise.all([log(tx, '3'), log(tx, '4'), log(tx, '5')]);
        await later(tx, log(tx, '6'), { rows: 1 });
        await c;
        expect(await insertFactIn(tx, 'mt-fact', { valueNumber: 1 })).toBe('inserted');
        await later(tx, log(tx, '7'), { rows: 1 });
        await tx.query('SELECT 1 AS x');
        await later(tx, log(tx, '8'), { rows: 1 });
      }, { label: 'mt-order' });
      expect((await w.raw('SELECT tag FROM gnl_mt_log ORDER BY seq')).map((r) => r.tag)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
      const fact = await w.e.transaction((tx) => readFactIn(tx, 'mt-fact'), { label: 'mt-read' });
      expect(fact).toBeDefined();
    }, undefined, TIMEOUT);

    // 4
    legIt(leg, 'a first-use insert over an existing row: the duplicate is handled and the rest of the transaction is stored; any other failure of it is the transaction\'s', async () => {
      const w = await world(leg);
      await w.raw('CREATE TABLE gnl_mt_owner (id VARCHAR(20) PRIMARY KEY, n INT NOT NULL, CONSTRAINT mt_o CHECK (n >= 0))');
      await w.raw("INSERT INTO gnl_mt_owner VALUES ('x', 1)");
      await w.e.transaction(async (tx) => {
        await put(tx, 1);
        await firstUseInsert(tx, { table: 'mt_owner', key: { id: 'x' }, values: { n: 1 } });
        await put(tx, 2);
      }, { label: 'mt-mayfail' });
      expect(await ids(w), 'both neighbours stored').toEqual([1, 2]);
      const e = await caught(w.e.transaction(async (tx) => {
        await put(tx, 3);
        await firstUseInsert(tx, { table: 'mt_owner', key: { id: 'new' }, values: { n: -1 } });
        await put(tx, 4);
      }, { label: 'mt-mayfail' }));
      expect(CHECK_VIOLATION).toContain(codeOf(e));
      expect(await ids(w), 'nothing of the failed transaction').toEqual([1, 2]);
    }, undefined, TIMEOUT);

    // 5
    legIt(leg, 'a single-statement transaction: stored once; on failure nothing is stored and the (only) connection is reusable with no transaction left open', async () => {
      const w = await world(leg, 1);
      await w.e.transaction((tx) => tx.query('INSERT INTO gnl_mt_rows (id, n) VALUES ($1, $2)', [1, 1]), { single: true, label: 'mt-single' });
      expect(await ids(w)).toEqual([1]);
      const e = await caught(w.e.transaction((tx) => tx.query('INSERT INTO gnl_mt_rows (id, n) VALUES ($1, $2)', [1, 1]), { single: true, label: 'mt-single' }));
      expectDuplicate(e);
      await w.e.transaction((tx) => tx.query('INSERT INTO gnl_mt_rows (id, n) VALUES ($1, $2)', [2, 1]), { single: true, label: 'mt-single' });
      expect(await ids(w), 'what the reused connection wrote is committed, as seen from another connection').toEqual([1, 2]);
      // The failed insert met row 1 (a duplicate key sets a SHARED lock on it): had its transaction stayed open on the one connection,
      // that lock would still stand. Another connection that waits only a second for a row lock updates the row at once.
      const my = durableRequire('mysql2/promise');
      const other = await my.createConnection({ uri: w.url, charset: 'utf8mb4' });
      try {
        await other.query('SET SESSION innodb_lock_wait_timeout = 1');
        const [r] = await other.query('UPDATE gnl_mt_rows SET n = 9 WHERE id = 1');
        expect((r as { affectedRows: number }).affectedRows, 'not waiting on the row\'s lock').toBe(1);
        // and the store's connection, read by its id, has no transaction open
        const mine = Number((await w.e.query('SELECT CONNECTION_ID() AS id')).rows[0]!.id);
        const [open] = await other.query('SELECT trx_id FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ?', [mine]);
        expect((open as unknown[]).length, 'no transaction open on the store\'s connection').toBe(0);
      } finally { await other.end(); }
    }, undefined, TIMEOUT);

    // 6
    legIt(leg, 'no body hangs: only deferring, empty, throwing with statements held, and awaited statements asked all at once', async () => {
      const w = await world(leg);
      await w.e.transaction(async (tx) => { await put(tx, 1); await put(tx, 2); }, { label: 'mt-hang' });
      await w.e.transaction(async () => undefined, { label: 'mt-hang' });
      const own = new Error('the body gave up');
      expect(await caught(w.e.transaction(async (tx) => { await put(tx, 3); await put(tx, 4); throw own; }, { label: 'mt-hang' }))).toBe(own);
      const all = await w.e.transaction((tx) => Promise.all([1, 2, 3].map((i) => tx.query('INSERT INTO gnl_mt_log (tag) VALUES ($1)', [`p${i}`]))), { label: 'mt-hang' });
      expect(all.map((r) => r.rowCount)).toEqual([1, 1, 1]);
      expect(await ids(w)).toEqual([1, 2]);
    }, undefined, TIMEOUT);

    // 7
    legIt(leg, 'values are never SQL: awkward strings and buffers in several statements of one text come back byte for byte, and no other table is touched', async () => {
      const w = await world(leg);
      await w.raw('CREATE TABLE gnl_mt_vals (id INT PRIMARY KEY, s LONGTEXT, b LONGBLOB)');
      const evil = ["a;b'c\\d?e$1f-- g", 'nul\0inside', "'; DROP TABLE gnl_mt_canary; --", '\\', '?', '$1', '$2', 'line\n;\nSELECT 1', '"quoted" `tick` %_', 'ünïcödé 日本語 😀'];
      const bytes = [Buffer.from([0, 1, 2, 59, 39, 92, 255, 254]), Buffer.from("x'; DROP TABLE gnl_mt_canary; --", 'utf8'), Buffer.alloc(0), Buffer.from([0])];
      await w.e.transaction(async (tx) => {
        for (const [i, v] of evil.entries()) await later(tx, tx.query('INSERT INTO gnl_mt_vals (id, s) VALUES ($1, $2)', [i, v]), { rows: 1 });
        for (const [i, b] of bytes.entries()) await later(tx, tx.query('INSERT INTO gnl_mt_vals (id, b) VALUES ($1, $2)', [100 + i, tx.dialect.bindBytes(b)]), { rows: 1 });
      }, { label: 'mt-values' });
      const rows = await w.raw('SELECT id, s, b FROM gnl_mt_vals ORDER BY id');
      expect(rows.slice(0, evil.length).map((r) => r.s)).toEqual(evil);
      expect(rows.slice(evil.length).map((r) => Buffer.from(r.b).toString('hex'))).toEqual(bytes.map((b) => b.toString('hex')));
      expect((await w.raw('SELECT id FROM gnl_mt_canary')).map((r) => r.id), 'the other table is untouched').toEqual([1]);
    }, undefined, TIMEOUT);

    // 8
    legIt(leg, 'a text over 1 MiB is split and a single larger statement goes alone; all of it is stored', async () => {
      const w = await world(leg);
      await w.raw('CREATE TABLE gnl_mt_big (id INT PRIMARY KEY, s LONGTEXT)');
      const big = 'x'.repeat(400_000); const huge = 'y'.repeat(3_000_000);
      await w.e.transaction(async (tx) => {
        for (let i = 1; i <= 5; i++) await later(tx, tx.query('INSERT INTO gnl_mt_big (id, s) VALUES ($1, $2)', [i, big]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO gnl_mt_big (id, s) VALUES ($1, $2)', [6, huge]), { rows: 1 });
        await later(tx, tx.query('INSERT INTO gnl_mt_big (id, s) VALUES ($1, $2)', [7, big]), { rows: 1 });
      }, { label: 'mt-big' });
      expect((await w.raw('SELECT id, CHAR_LENGTH(s) AS n FROM gnl_mt_big ORDER BY id')).map((r) => [r.id, Number(r.n)])).toEqual([[1, 400000], [2, 400000], [3, 400000], [4, 400000], [5, 400000], [6, 3000000], [7, 400000]]);
    }, undefined, TIMEOUT);

    // 9
    for (const multi of [false, true]) {
      legIt(leg, `a handed pool ${multi ? 'WITH' : 'WITHOUT'} the option: ${multi ? 'statements travel together' : 'each statement on its own'}, and the same rows are stored`, async () => {
        const t = await leg.fresh();
        const my = durableRequire('mysql2/promise');
        const pool = my.createPool({ uri: url(t), ...MYSQL_CONNECTION, multipleStatements: multi, connectionLimit: 2 });
        // the class that hands a pool sets its sessions: the same three statements
        pool.pool.on('connection', (c: { query(s: string): unknown }) => { c.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION,ERROR_FOR_DIVISION_BY_ZERO,NO_ZERO_DATE,NO_ZERO_IN_DATE'"); c.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED'); c.query("SET SESSION time_zone = '+00:00'"); });
        const texts: number[] = [];
        const getConnection = pool.getConnection.bind(pool);
        pool.getConnection = async () => { const c = await getConnection(); if (!c.__counted) { const q = c.query.bind(c); c.query = (...a: unknown[]) => { texts.push(1); return q(...a); }; c.__counted = true; } return c; };
        try {
          await pool.query('CREATE TABLE gnl_mt_rows (id INT PRIMARY KEY, n INT NOT NULL)');
          const e = await openMysql({ pool });
          texts.length = 0;
          await e.transaction(async (tx) => { for (let i = 1; i <= 8; i++) await put(tx, i); }, { label: 'mt-pool' });
          const [rows] = await pool.query('SELECT id FROM gnl_mt_rows ORDER BY id');
          expect((rows as Array<{ id: number }>).map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
          if (multi) expect(texts.length, 'fewer texts than statements (START, 8 inserts, COMMIT)').toBeLessThan(10);
          else expect(texts.length, 'one text for each statement, as before').toBe(10);
        } finally { await pool.end(); }
      }, undefined, TIMEOUT);
    }

    // d on a real server
    legIt(leg, 'a body that throws its own error with statements held: they are sent and rolled back, nothing is stored, the body\'s error is the caller\'s; one that failed with a duplicate key runs the transaction again', async () => {
      const w = await world(leg);
      await w.raw('INSERT INTO gnl_mt_rows VALUES (7, 1)');
      const own = new Error('the body gave up');
      expect(await caught(w.e.transaction(async (tx) => { await put(tx, 1); await put(tx, 2); throw own; }, { label: 'mt-throw' }))).toBe(own);
      expect(await ids(w), 'nothing stored').toEqual([7]);
      let attempts = 0;
      await w.e.transaction(async (tx) => {
        attempts = tx.attempt;
        await put(tx, 3);
        await put(tx, tx.attempt === 1 ? 7 : 8); // a duplicate key on the first attempt, held when the body throws
        if (tx.attempt === 1) throw own;
      }, { label: 'mt-throw' });
      expect(attempts, 'the duplicate key ran the transaction again').toBe(2);
      expect(await ids(w), 'the second attempt stored once; the first stored nothing').toEqual([3, 7, 8]);
    }, undefined, TIMEOUT);

    // a on a real server
    legIt(leg, 'a first-use insert that fails with something other than a duplicate key: the transaction\'s, and a statement asked beside it is not stored', async () => {
      const w = await world(leg);
      await w.raw('CREATE TABLE gnl_mt_owner (id VARCHAR(20) PRIMARY KEY, n INT NOT NULL, CONSTRAINT mt_o CHECK (n >= 0))');
      const e = await caught(w.e.transaction(async (tx) => {
        await put(tx, 1);
        const first = firstUseInsert(tx, { table: 'mt_owner', key: { id: 'new' }, values: { n: -1 } });
        const beside = later(tx, tx.query('INSERT INTO gnl_mt_log (tag) VALUES ($1)', ['beside']), { rows: 1 });
        first.catch(() => undefined); beside.catch(() => undefined);
        await first; await beside;
      }, { label: 'mt-mayfail' }));
      expect(CHECK_VIOLATION).toContain(codeOf(e));
      expect(await ids(w)).toEqual([]);
      expect(await w.raw('SELECT tag FROM gnl_mt_log')).toEqual([]);
    }, undefined, TIMEOUT);

    // g on a real server
    legIt(leg, '`?multipleStatements=false` in the connection string turns the text off without a warning: the same rows are stored', async () => {
      const t = await leg.fresh();
      const warned: string[] = [];
      const off = `${url(t)}${url(t).includes('?') ? '&' : '?'}multipleStatements=false`;
      const store = await t.open({ connectionString: off, warn: (m: string) => warned.push(m) } as never);
      const e = engineOf(store) as SqlEngine;
      const my = durableRequire('mysql2/promise');
      const c = await my.createConnection({ uri: url(t), charset: 'utf8mb4' });
      try {
        await c.query('CREATE TABLE gnl_mt_rows (id INT PRIMARY KEY, n INT NOT NULL)');
        await e.transaction(async (tx) => { for (let i = 1; i <= 5; i++) await put(tx, i); }, { label: 'mt-off' });
        const [rows] = await c.query('SELECT id FROM gnl_mt_rows ORDER BY id');
        expect((rows as Array<{ id: number }>).map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
        expect(warned.filter((m) => /several statements/.test(m)), 'turned off by the user: no warning').toEqual([]);
      } finally { await c.end(); }
    }, undefined, TIMEOUT);

    legIt(leg, 'a handed pool whose sessions read a backslash as a plain character (NO_BACKSLASH_ESCAPES) sends each statement on its own, though it has the option', async () => {
      const t = await leg.fresh();
      const my = durableRequire('mysql2/promise');
      const pool = my.createPool({ uri: url(t), ...MYSQL_CONNECTION, multipleStatements: true, connectionLimit: 2 });
      pool.pool.on('connection', (c: { query(s: string): unknown }) => { c.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION,NO_BACKSLASH_ESCAPES'"); c.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED'); c.query("SET SESSION time_zone = '+00:00'"); });
      const texts: number[] = [];
      const getConnection = pool.getConnection.bind(pool);
      pool.getConnection = async () => { const c = await getConnection(); if (!c.__counted) { const q = c.query.bind(c); c.query = (...a: unknown[]) => { texts.push(1); return q(...a); }; c.__counted = true; } return c; };
      try {
        await pool.query('CREATE TABLE gnl_mt_rows (id INT PRIMARY KEY, n INT NOT NULL)');
        const e = await openMysql({ pool });
        texts.length = 0;
        await e.transaction(async (tx) => { for (let i = 1; i <= 8; i++) await put(tx, i); }, { label: 'mt-nbe' });
        expect(texts.length, 'one text for each statement (START, 8 inserts, COMMIT)').toBe(10);
      } finally { await pool.end(); }
    }, undefined, TIMEOUT);

    // h on a real server
    legIt(leg, 'a body that makes no statement asks the server nothing, when it returns and when it throws (statements travelling together); one that makes a statement gets START, the statement and COMMIT', async () => {
      const t = await leg.fresh();
      const my = durableRequire('mysql2/promise');
      const pool = my.createPool({ uri: url(t), ...MYSQL_CONNECTION, multipleStatements: true, connectionLimit: 2 });
      pool.pool.on('connection', (c: { query(s: string): unknown }) => { c.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION,ERROR_FOR_DIVISION_BY_ZERO,NO_ZERO_DATE,NO_ZERO_IN_DATE'"); c.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED'); c.query("SET SESSION time_zone = '+00:00'"); });
      const texts: string[] = [];
      const getConnection = pool.getConnection.bind(pool);
      pool.getConnection = async () => { const c = await getConnection(); if (!c.__counted) { const q = c.query.bind(c); c.query = (...a: unknown[]) => { texts.push(String(a[0])); return q(...a); }; c.__counted = true; } return c; };
      try {
        await pool.query('CREATE TABLE gnl_mt_rows (id INT PRIMARY KEY, n INT NOT NULL)');
        const e = await openMysql({ pool });
        texts.length = 0;
        await e.transaction(async () => undefined, { label: 'mt-nothing' });
        const own = new Error('the body gave up');
        expect(await caught(e.transaction(async () => { throw own; }, { label: 'mt-nothing' }))).toBe(own);
        expect(texts, 'not one text reached the connection').toEqual([]);
        await e.transaction(async (tx) => { await put(tx, 1); }, { label: 'mt-one' });
        expect(texts.join(' | ')).toMatch(/START TRANSACTION[\s\S]*INSERT[\s\S]*COMMIT/);
      } finally { await pool.end(); }
    }, undefined, TIMEOUT);

    // 10
    legIt(leg, 'reads asked together: each asker has the answer to its own read, and one that fails fails alone', async () => {
      const w = await world(leg);
      const group = together();
      const settled = await group(() => Promise.allSettled([
        w.e.query('SELECT 1 AS v'), w.e.query('SELECT * FROM gnl_mt_no_such_table'), w.e.query('SELECT 3 AS v'), w.e.query('SELECT 4 AS v'),
      ]));
      expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
      expect(codeOf((settled[1] as PromiseRejectedResult).reason)).toBe(1146);
      expect(settled.filter((s) => s.status === 'fulfilled').map((s) => Number((s as PromiseFulfilledResult<{ rows: Array<{ v: unknown }> }>).value.rows[0]!.v))).toEqual([1, 3, 4]);
      expect((await w.e.query('SELECT 5 AS v')).rows[0]!.v).toBe(5);
    }, undefined, TIMEOUT);
  }
});

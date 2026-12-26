// Invariant: `WorkStore.list` answers. Numbering the namespace's new records is a reader's chore, and a
// reader must not fail or stall because of what the database or another process is doing.
//
// Two measurements by the review panel (review2-A p-worklog.test.ts):
//   - Postgres whose `default_transaction_isolation` is REPEATABLE READ (or SERIALIZABLE — a setting
//     some managed providers and some teams choose): two readers numbering one namespace at once
//     collide on the counter row, and the loser's statement fails with 40001 "could not serialize
//     access due to concurrent update". 74 of 120 `list` calls threw.
//   - SQLite: numbering takes the write lock (BEGIN IMMEDIATE), so a reader of a log with new records
//     waited behind another process's write transaction — and threw "database is locked" after the
//     busy budget (15 s). A WAL read never waited in 0.9.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';

const req = createRequire(import.meta.url);

const PG_URL = process.env.GNL_PG_URL;
const cleanup: Array<() => unknown> = [];
afterAll(async () => { for (const c of cleanup.reverse()) { try { await c(); } catch { /* best effort */ } } });

// Removed with the mechanism they exercised (CHANGELOG "A record is numbered in its namespace when it is appended (0.18 numbered it
// on the first `list` after)"; the store's `work_records` has no `gnl_work_log.seq`, no insert trigger and no reader numbering):
//   - "a cursor persisted while a record was left unnumbered still reaches it": no record is ever left unnumbered; the promise it
//     held (a persisted cursor reaches every record appended after it) is asserted on every store by work-log-cursor.test.ts
//     ("paging with a small limit...", "erasing records BEHIND a persisted cursor does not move it").
//   - "another process's 0.9-shaped INSERT (no seq) is listed at once": a 0.9 process cannot write to this store (CHANGELOG "A store
//     of an earlier format is not served at all"; an-earlier-store-is-changed-only-by-its-upgrade.test.ts W1).

describe('SQLite: a reader does not wait for another process\'s write transaction', () => {
  it('list() answers at once with every committed record while another connection holds the write lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-wl-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'x.db');
    const s = new SqliteStorage(file);
    cleanup.push(() => s.close?.());
    await s.work.append('q', { v: 1 }, 'a1');
    await s.work.append('q', { v: 2 }, 'a2');
    // A second connection — another process in production — holds the write lock until this test tells it to let go.
    const holder = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(file)});
      db.exec('PRAGMA busy_timeout = 5000'); db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\\n');
      process.stdin.once('data', () => { db.exec('COMMIT'); db.close(); process.exit(0); });`]);
    cleanup.push(() => { holder.kill('SIGKILL'); });
    await new Promise<void>((r) => holder.stdout.on('data', (d) => { if (String(d).includes('locked')) r(); }));
    const page = await s.work.list('q'); // the lock is held throughout: a list that waited for it would throw "database is locked"
    expect(page.items.map((r) => r.id), 'both committed records, numbered in append order').toEqual(['a1', 'a2']);
    const ended = new Promise((r) => holder.on('exit', r));
    holder.stdin.write('release\n');
    expect(await ended, 'the holder still held its transaction and committed it now').toBe(0);
  }, 20_000);
});

describe('SQLite: records appended together are numbered after a persisted cursor, in order', () => {
  it('a record committed after a persisted cursor is numbered after it, also when appended in one write with others', async () => {
    const s = new SqliteStorage(':memory:');
    await s.work.append('q', { v: 0 }, 'd0');
    await s.work.append('q', { v: 1 }, 'd1');
    const cursor = (await s.work.list('q', { limit: 1 })).nextCursor!; // persisted after d0
    await s.work.appendMany([{ ns: 'q', payload: { v: 2 }, id: 'd2' }, { ns: 'q', payload: { v: 3 }, id: 'd3' }]);
    expect((await s.work.list('q', { cursor, limit: 10 })).items.map((r) => r.id)).toEqual(['d1', 'd2', 'd3']);
  });
});

(PG_URL ? describe : describe.skip)('Postgres (real): a database whose default isolation is REPEATABLE READ or SERIALIZABLE', () => {
  it.each(['repeatable read', 'serializable'])('concurrent readers numbering one namespace all answer (%s)', async (level) => {
    const pg = req('pg') as { Pool: new (o: object) => { query(sql: string): Promise<unknown>; end(): Promise<void> } };
    const admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    cleanup.push(() => admin.end());
    const db = `gnl_rr_${level.replace(' ', '_')}_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${db}`);
    cleanup.push(() => admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));
    await admin.query(`ALTER DATABASE ${db} SET default_transaction_isolation = '${level}'`);
    const url = new URL(PG_URL!); url.pathname = `/${db}`;
    const a = new PostgresStorage({ connectionString: url.toString() }); await a.init();
    const b = new PostgresStorage({ connectionString: url.toString() }); await b.init();
    cleanup.push(() => a.close(), () => b.close());
    const errors: string[] = [];
    const seen = new Set<string>();
    const written: string[] = [];
    for (let round = 0; round < 15; round++) {
      await Promise.all(Array.from({ length: 10 }, (_, i) => { const id = `r${round}-${i}`; written.push(id); return a.work.append('q', { i }, id); }));
      const rs = await Promise.allSettled([a.work.list('q', { limit: 1000 }), b.work.list('q', { limit: 1000 }), a.work.list('q', { limit: 1000 }), b.work.list('q', { limit: 1000 })]);
      for (const r of rs) {
        if (r.status === 'rejected') errors.push(String((r.reason as Error)?.message ?? r.reason));
        else r.value.items.forEach((x) => seen.add(x.id));
      }
    }
    expect(errors).toEqual([]);
    expect(written.filter((id) => !seen.has(id))).toEqual([]);
  }, 60_000);
});

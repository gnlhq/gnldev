// The lock record a critical workflow run leaves behind — read the way an operator reads it in
// Postgres, after the fact.
//
// This file exists because of a live finding that looked, from the outside, like a leaked lock:
// A scheduled trigger burned all five of its attempts with RunBusyError ("already running — locked by
// another process"), not one step ran, and the record left in the table afterwards said
// `{"owner":"sched-…","expires":0}` — released. A released lock and five "somebody else is running it"
// refusals do not fit together, so the first instinct was that the lock had leaked on a throw path and
// only later been let go.
//
// It had not. The three tests below are the forensics that separate the innocent explanations from
// the guilty one, and the guilty one is not in this package: it is that the critical workflow's run
// lock and the caller's own lock are THE SAME KEY (`<runId>:lock`), so a caller holding a lock on the
// runId it is about to run locks the run out of its own execution. The owner field is what tells the
// two apart — a `critical-wf-*` owner means the run got in, a foreign owner means it never did.
//
// The lock is the store's `run_holds` row of kind `lock` now (0.18: the journal record `<runId>:lock`), and a released
// lock's row is DELETED (0.18 kept it with `expires: 0`). So the owner is read while the lock is held.
import { describe, it, expect } from 'vitest';
import { newDb } from 'pg-mem';
import { InMemoryJournal } from '../src/journal.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createGnl } from '../src/registry.js';
import { acquireRunLock } from '../src/run-lock.js';
import { RunBusyError } from '../src/errors.js';
import { claimRunOwner, UNKNOWN } from '../src/run-identity.js';
import { composerMark } from '../src/run-id-grammar.js';
import { runLockRow } from './fixtures/run-lock-row.js';

const lockOf = (j: unknown, runId: string) => runLockRow(j, runId);

const wfOf = (run: (input: unknown) => Promise<unknown>) => ({ run, build: () => [] });

describe('critical workflow run-lock — what the record says afterwards', () => {
  it('a step that THROWS still frees the lock, and the owner it leaves behind is the run itself', async () => {
    const journal = new InMemoryJournal();
    const heldBy: Array<string | undefined> = [];
    const gnl = createGnl({
      journal,
      preset: 'critical',
      workflows: { w: wfOf(async () => { heldBy.push((await lockOf(journal, 'thr1'))?.owner); throw new Error('gerçek hata'); }) as any },
    });

    await expect(gnl.runWorkflow('w', { a: 1 }, { runId: 'thr1' })).rejects.toThrow('gerçek hata');

    // While the body ran, the lock was the run's own: `critical-wf-*` is the proof that this run actually got in.
    expect(heldBy[0]).toMatch(/^critical-wf-/);
    // registry.ts's finally releases the lock even on the throw path: the row is gone.
    expect(await lockOf(journal, 'thr1')).toBeUndefined();
    // And the freed lock is genuinely reusable — a retry of the same runId is not blocked by it.
    await expect(gnl.runWorkflow('w', { a: 1 }, { runId: 'thr1' })).rejects.toThrow('gerçek hata');
  });

  it('SELF-COLLISION: a caller already holding `<runId>:lock` locks the run out of its own execution', async () => {
    const journal = new InMemoryJournal();
    let bodyRuns = 0;
    const gnl = createGnl({
      journal,
      preset: 'critical',
      workflows: { w: wfOf(async () => { bodyRuns++; return 1; }) as any },
    });

    // Exactly what @gnldev/scheduler's pollScheduler did: take a lock on the runId it is about to
    // pass to runWorkflow. A perfectly reasonable thing to do — until the callee locks the same key.
    const outer = await acquireRunLock(journal, 'sched:saglik-5dk:0', 'sched-lui6tf', 60_000);
    expect(outer).not.toBeNull();
    // And, as it does now, begin the fire's run before it calls the runner.
    await claimRunOwner(journal, 'sched:saglik-5dk:0', UNKNOWN, composerMark('sched:saglik-5dk:0'));

    const err = await gnl.runWorkflow('w', {}, { runId: 'sched:saglik-5dk:0' }).catch((e) => e);
    expect(err).toBeInstanceOf(RunBusyError);
    expect((err as { atLockAcquisition?: boolean }).atLockAcquisition).toBe(true);
    expect(bodyRuns).toBe(0); // not one step ran — the live symptom, exactly

    // THE FINGERPRINT. The lock the run refused on is the caller's own: its row names the foreign owner
    // with the caller's token. Had the workflow ever acquired, the holder would be `critical-wf-*`.
    const rec = await lockOf(journal, 'sched:saglik-5dk:0');
    expect(rec).toMatchObject({ owner: 'sched-lui6tf', token: outer!.token });
    expect(rec?.owner).not.toMatch(/^critical-wf-/);
    await outer!.release();
    expect(await lockOf(journal, 'sched:saglik-5dk:0')).toBeUndefined();

    // Nothing is wrong with the lock itself: once the caller is out of the way the run goes through.
    await expect(gnl.runWorkflow('w', {}, { runId: 'sched:saglik-5dk:0' })).resolves.toBeTruthy();
    expect(bodyRuns).toBe(1);
  });

  it('a released lock is taken again — in memory AND over real SQL', async () => {
    // The rival explanation for the live finding: a released lock that keeps refusing. A release deletes the lock's
    // row (by its token), so the next acquisition is a plain insert. Measured on both stores rather than argued.
    const mem = new InMemoryJournal();
    const first = await acquireRunLock(mem, 'r1', 'a', 60_000);
    await first!.release();
    expect(await lockOf(mem, 'r1')).toBeUndefined();
    const second = await acquireRunLock(mem, 'r1', 'b', 60_000);
    expect(second?.owner).toBe('b');
    // The superseded handle can no longer touch the new owner's lock (fencing).
    await first!.release();
    expect((await lockOf(mem, 'r1'))?.owner).toBe('b');
    expect((await lockOf(mem, 'r1'))?.expiresMs).toBeGreaterThan(Date.now());

    // The bundled SQLite store, a separate database from the in-memory journal's (pg-mem is no substrate for this: the
    // last test below measures its ON CONFLICT DO NOTHING claiming a row it did not write).
    const storage = new SqliteStorage(':memory:');
    try {
      const sql = storage.runs;
      const p1 = await acquireRunLock(sql, 'r1', 'a', 60_000);
      await p1!.release();
      expect(await lockOf(sql, 'r1')).toBeUndefined();
      const p2 = await acquireRunLock(sql, 'r1', 'b', 60_000);
      expect(p2?.owner).toBe('b'); // the lock really is taken again over SQL
      const after = await lockOf(sql, 'r1');
      expect(after?.owner).toBe('b');
      expect(after?.expiresMs).toBeGreaterThan(Date.now());
    } finally {
      await storage.close?.();
    }
  });

  it('pg-mem cannot answer the takeover question — its ON CONFLICT DO NOTHING claims a row it did not write', async () => {
    // Pinned so the previous test's substrate choice does not get "simplified" back to pg-mem later.
    // This is a limitation of the FAKE, not of the adapter: on a real Postgres the conflicting insert
    // reports 0 and `putIfAbsent` correctly answers false.
    const { Pool } = newDb().adapters.createPg();
    const pool = new Pool();
    await pool.query('CREATE TABLE t (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const first = await pool.query('INSERT INTO t (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING RETURNING key', ['k', 'v1']);
    const clash = await pool.query('INSERT INTO t (key, value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING RETURNING key', ['k', 'v2']);
    expect(first.rowCount).toBe(1);
    expect(clash.rowCount).toBe(1); // ← the lie; a real Postgres says 0
    expect((await pool.query('SELECT value FROM t')).rows).toEqual([{ value: 'v1' }]); // nothing was written
  });
});

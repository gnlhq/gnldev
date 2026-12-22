// A rolling deploy: an earlier version's process keeps enqueueing into the database this version's worker drains.
//
// INVARIANT: a job is run whichever version enqueued it. The worker persists "every job before here is finished"; a job
// sorted behind it must never be left unseen. Measured on the first cut of the sequenced cursor (review panel, round 2,
// `mixed.mjs`): 60 jobs drained by this version, then 3 enqueued by a 0.9.0 process on the same SQLite file — `pending 3`
// after every later drain, forever, because 0.9's INSERT named no `seq` and the row took the default 0, ahead of the cursor.
//
// An earlier version's world is written by the published 0.18 packages themselves (a store today's code cannot write: its
// log, its ready set), on one SQLite file. This version's worker meets that file refused out loud until `upgrade()`, and
// after it every job runs exactly once, the 60 done ones not again. (A 0.9 process wrote this same log shape.)
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Storage, type WorkStore } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { createWorker } from '../src/index.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

const dirs: string[] = [];
const closers: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const c of closers.splice(0)) await c().catch(() => undefined); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** The database an earlier version's process wrote: `done` jobs drained by its worker, then `later` more it enqueued. */
async function earlier(done: number, later: number) {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-q-rolling-')); dirs.push(dir);
  const file = join(dir, 'shared.db');
  const old = await legacy018();
  const oldStorage = new old.SqliteStorage(file);
  const oldQueue = await old.load('queue');
  const oldRan: string[] = [];
  for (let i = 0; i < done; i++) await oldQueue.enqueue(oldStorage.work, 't', { n: `new${i}` });
  await oldQueue.createWorker(oldStorage, { t: async (p: any) => { oldRan.push(p.n); } }).drain();
  expect(oldRan, `the first ${done} ran under 0.18`).toHaveLength(done);
  for (let i = 0; i < later; i++) await oldQueue.enqueue(oldStorage.work, 't', { n: `old${i}` }); // the producer that is still running
  await oldStorage.close();
  const storage = new SqliteStorage(file);
  closers.push(() => storage.close());
  const ran: string[] = [];
  const worker = createWorker(storage as unknown as Storage, { t: async (p: any) => { ran.push(p.n); } });
  return { storage: storage as unknown as Storage, sqlite: storage, ran, worker };
}

const statuses = async (work: WorkStore) =>
  (await listJobs(work)).reduce<Record<string, number>>((a, j) => ((a[j.status] = (a[j.status] ?? 0) + 1), a), {});

describe('queue — an earlier version\'s producer and this version\'s worker on one SQLite file', () => {
  it('jobs an earlier process enqueues are refused out loud until the upgrade, then all run once', async () => {
    const { storage, sqlite, ran, worker } = await earlier(60, 3);
    await expect(worker.drain()).rejects.toThrow(/upgrade/);
    expect(ran, 'nothing ran while refused').toEqual([]);
    await sqlite.upgrade();
    await worker.drain();
    expect(ran.filter((x) => x.startsWith('old'))).toEqual(['old0', 'old1', 'old2']);
    expect(ran.filter((x) => x.startsWith('new')), 'the 60 done ones do not run again').toEqual([]);
    expect(await statuses(storage.work!)).toEqual({ done: 63 });
  });

  it('SIBLING — a fresh worker (a restarted process) is refused the same way', async () => {
    const { storage, sqlite } = await earlier(0, 3);
    const ran2: string[] = [];
    const w = createWorker(storage, { t: async (p: any) => { ran2.push(p.n); } });
    await expect(w.runOnce()).rejects.toThrow(/upgrade/);
    expect(ran2).toEqual([]);
    await sqlite.upgrade();
    await w.drain();
    expect(ran2).toEqual(['old0', 'old1', 'old2']);
  });

  it('SIBLING — the upgrade run twice (a crash, a second operator) runs nothing twice', async () => {
    const { storage, sqlite, ran, worker } = await earlier(0, 12);
    await sqlite.upgrade();
    const again = await sqlite.upgrade();
    expect(again.steps.filter((x: { ran?: boolean }) => x.ran), 'the second call has nothing left to run').toEqual([]);
    await worker.drain();
    expect(ran).toHaveLength(12);
    expect(new Set(ran).size).toBe(12);
    expect(await statuses(storage.work!)).toEqual({ done: 12 });
  });
});

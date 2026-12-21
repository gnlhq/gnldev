// An attempt is counted when it STARTS, so an attempt the process died in counts too.
//
// Counted when it failed, a job that killed its worker every time — an out-of-memory handler, a kill —
// never reached maxAttempts: measured, started 8 times with maxAttempts 3, attempts 0, still pending,
// and it would have gone on forever. Graphile Worker, SQS (receive count) and Temporal count an attempt
// when it starts as well.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { enqueue, createWorker } from '../src/index.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = async <T>(f: () => Promise<T>) => { const w = console.warn; console.warn = () => undefined; try { return await f(); } finally { console.warn = w; } };

describe('an attempt counts when it starts', () => {
  it('a job whose process dies while it runs is dead-lettered after maxAttempts, not started forever', async () => {
    const storage = new InMemoryStorage();
    await enqueue(storage.work!, 't', {}, { id: 'poison' });
    let starts = 0;
    // The handler never returns: the worker's process is gone. Its lease runs out; the next worker claims.
    const poison = { t: () => { starts++; return new Promise<void>(() => {}); } };
    for (let i = 0; i < 6; i++) {
      void createWorker(storage, poison, { ttlMs: 60, heartbeat: false, maxAttempts: 3 }).runOnce();
      await sleep(150);
    }
    const job = (await listJobs(storage.work!)).find((j) => j.id === 'poison');
    expect(starts).toBe(3);
    // Never started again; whether its last attempt ran is unknown (it never reported), so it is not
    // called failed (a-job-whose-attempts-never-reported-is-not-dead.test.ts).
    expect(job).toMatchObject({ status: 'in-doubt', attempts: 3 });
  });

  it('an attempt is counted before the handler runs, so a process that stops with nothing yet written about its ending still has it counted', async () => {
    const storage = new InMemoryStorage();
    await enqueue(storage.work!, 't', {}, { id: 'j' });
    // The attempt is one write with the job's claim (the store's `takeJob`); there is no later write for a crash to fall
    // between. The handler never returns: nothing about the attempt's ending is ever written, and its count is read.
    let started = 0;
    void createWorker(storage, { t: () => { started++; return new Promise<void>(() => {}); } }, { ttlMs: 60_000, heartbeat: false, maxAttempts: 3, retryDelayMs: 60_000 }).runOnce();
    await sleep(150);
    expect(started).toBe(1);
    expect((await listJobs(storage.work!)).find((j) => j.id === 'j'), 'the job is running and the attempt is counted').toMatchObject({ status: 'running', attempts: 1 });
  });

  it('attempts a worker before 0.10 recorded (a bare qatt count) still count', async () => {
    // A 0.18 database as the 0.18 packages wrote it: a job, and the bare `qatt` count a 0.9 worker left behind it during a
    // rolling deploy. Today's `upgrade()` carries the count into the job's attempts.
    const dir = mkdtempSync(join(tmpdir(), 'gnl-qatt-'));
    const path = join(dir, 'q.db');
    const old = await legacy018();
    const oldStorage = new old.SqliteStorage(path);
    const oldQueue = await old.load('queue');
    await oldQueue.enqueue(oldStorage.work, 't', {}, { id: 'old' });
    await oldStorage.work.put('qatt:old', 2);
    await oldStorage.close();
    const storage = new SqliteStorage(path);
    try {
      await storage.upgrade();
      expect((await listJobs(storage.work!)).find((j) => j.id === 'old'), 'the carried job has its two counted attempts').toMatchObject({ attempts: 2 });
      let calls = 0;
      await quiet(() => createWorker(storage as any, { t: async () => { calls++; throw new Error('boom'); } }, { heartbeat: false, maxAttempts: 3 }).runOnce());
      expect(calls).toBe(1);
      expect((await listJobs(storage.work!)).find((j) => j.id === 'old')).toMatchObject({ status: 'failed', attempts: 3 });
    } finally { await storage.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

// K2 sibling scenarios (queue worker): the right to execute a job (its lease, its time) reaches the
// handler as ONE signal with its reason, and the reason decides what the attempt was.
//   Q1  maxHoldMs: a handler that obeys ctx.signal is stopped when its time is up; the attempt counts as
//       failed, it is retried, and after maxAttempts the job is dead-lettered.
//   Q2  cancelJob while the handler runs → `cancelled`, the handler ran once, no retry (cancel ≠ lease loss).
//   Q3  the lease is genuinely taken (its token replaced — what another worker's takeover writes): the
//       handler's ctx.signal aborts with a lease reason, and this worker writes no outcome.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { enqueue, listJobs, createWorker, cancelJob } from '../src/index.js';
import { takeLeaseRow, leaseRowCount } from './fixtures/lease-row.js';

const PG_URL = process.env.GNL_PG_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const drops: string[] = [];
afterAll(() => { for (const n of drops) dropDatabaseSync(n); });
let seq = 0;
const tmp: string[] = [];
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
type Backend = 'sqlite' | 'postgres';
const BACKENDS: Backend[] = PG_URL ? ['sqlite', 'postgres'] : ['sqlite'];
async function open(backend: Backend): Promise<Storage> {
  if (backend === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'k2q-')); tmp.push(dir);
    return new SqliteStorage(join(dir, 'q.db')) as unknown as Storage;
  }
  const name = `k2q_${process.pid}_${seq++}`; drops.push(name);
  const s = new (await import('@gnldev/durable/postgres')).PostgresStorage({ connectionString: createDatabaseSync(name) }) as unknown as Storage;
  await s.init?.();
  return s;
}
async function until(cond: () => boolean | Promise<boolean>, ms: number) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(20); } return cond(); }
const waitAbort = (signal: AbortSignal) => new Promise<never>((_, rej) => { if (signal.aborted) rej(signal.reason); signal.addEventListener('abort', () => rej(signal.reason), { once: true }); });

describe.each(BACKENDS)('K2 siblings: queue job execution right (%s)', (backend) => {
  it('Q1 maxHoldMs stops an obeying handler; the attempt fails, retries, and dead-letters at maxAttempts', async () => {
    const s = await open(backend);
    const id = await enqueue(s.work!, 't', {});
    const reasons: string[] = [];
    let entered = 0;
    const t0 = Date.now();
    const worker = createWorker(s, {
      t: async (_p: unknown, ctx: { signal: AbortSignal }) => {
        entered++;
        try { await waitAbort(ctx.signal); } catch (e) { reasons.push(String((e as Error)?.message ?? e)); throw e; }
      },
    }, { owner: 'q1', ttlMs: 900, pollMs: 20, backoff: false, maxAttempts: 2, maxHoldMs: 1_200 } as any);
    worker.start();
    const done = await until(async () => (await listJobs(s.work!)).items.find((j) => j.id === id)?.status === 'failed', 15_000);
    const ms = Date.now() - t0;
    await worker.close();
    const job = (await listJobs(s.work!)).items.find((j) => j.id === id);
    console.log('[K2-Q1]', JSON.stringify({ done, ms, entered, reasons, job }));
    await s.close?.();
    expect(done, 'dead-lettered').toBe(true);
    expect(entered).toBe(2);
    expect(reasons).toHaveLength(2);
    for (const r of reasons) expect(r).toMatch(/hold|time/i);
  }, 30_000);

  it('Q2 cancelJob while the handler runs: cancelled, ran once, never retried', async () => {
    const s = await open(backend);
    const id = await enqueue(s.work!, 't', {});
    const reasons: string[] = [];
    let entered = 0;
    const worker = createWorker(s, {
      t: async (_p: unknown, ctx: { signal: AbortSignal }) => {
        entered++;
        try { await waitAbort(ctx.signal); } catch (e) { reasons.push(String((e as Error)?.message ?? e)); throw e; }
      },
    }, { owner: 'q2', ttlMs: 600, pollMs: 20, backoff: false, maxAttempts: 3 });
    worker.start();
    await until(() => entered === 1, 10_000);
    expect(await cancelJob(s.work!, id)).toBe(true);
    await until(async () => (await listJobs(s.work!)).items.find((j) => j.id === id)?.status === 'cancelled', 10_000);
    await sleep(800);
    await worker.close();
    const job = (await listJobs(s.work!)).items.find((j) => j.id === id);
    console.log('[K2-Q2]', JSON.stringify({ entered, reasons, job }));
    await s.close?.();
    expect(job?.status).toBe('cancelled');
    expect(entered).toBe(1);
    expect(reasons[0]).toMatch(/cancel/i);
  }, 30_000);

  it('Q3 the lease taken from under the handler: ctx.signal aborts with a lease reason; no outcome from this worker', async () => {
    const s = await open(backend);
    const id = await enqueue(s.work!, 't', {});
    const reasons: string[] = [];
    let entered = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let effects = 0;
    const worker = createWorker(s, {
      t: async (_p: unknown, ctx: { signal: AbortSignal }) => {
        entered++;
        ctx.signal.addEventListener('abort', () => reasons.push(String((ctx.signal.reason as Error)?.message ?? ctx.signal.reason)));
        await gate;
        if (!ctx.signal.aborted) effects++;
      },
    }, { owner: 'q3', ttlMs: 600, pollMs: 20, backoff: false, maxAttempts: 3 });
    worker.start();
    await until(() => entered === 1, 10_000);
    // Another worker's takeover: the lease record now carries a token that is not this worker's.
    expect(await leaseRowCount(s, id), 'the worker holds the job\'s lease row').toBe(1);
    // Another worker's takeover: the lease row now names another owner and token, and no process of this one.
    expect(await takeLeaseRow(s, id, 60_000)).toBe(1);
    const aborted = await until(() => reasons.length > 0, 3_000);
    release();
    await sleep(500);
    worker.stop();
    const job = (await listJobs(s.work!)).items.find((j) => j.id === id);
    console.log('[K2-Q3]', JSON.stringify({ aborted, reasons, effects, job }));
    await s.close?.();
    expect(aborted, 'ctx.signal aborted when the lease was taken').toBe(true);
    expect(reasons[0]).toMatch(/lease|lock/i);
    expect(effects).toBe(0);
    // CHANGELOG: "a handler that finished after its worker lost the job makes it `done` at once (a fact), whoever holds it" — this
    // handler returned (it obeyed the signal), so the job reads done; the effect it was stopped before never ran (effects 0 above).
    expect(job?.status).toBe('done');
  }, 30_000);
  it('Q4 an obeying handler stopped by a lost lease is not reported as a failure (onError) and spends no attempt', async () => {
    const s = await open(backend);
    const id = await enqueue(s.work!, 't', {});
    let entered = 0;
    const errors: string[] = [];
    let aborted = false;
    const worker = createWorker(s, {
      t: async (_p: unknown, ctx: { signal: AbortSignal }) => {
        entered++;
        await Promise.race([sleep(2_000), waitAbort(ctx.signal).catch((e) => { aborted = true; throw e; })]);
      },
    }, { owner: 'q4', ttlMs: 600, pollMs: 20, backoff: false, maxAttempts: 3, onError: (e) => errors.push(String((e as Error)?.message ?? e)) });
    worker.start();
    await until(() => entered === 1, 10_000);
    expect(await leaseRowCount(s, id), 'the worker holds the job\'s lease row').toBe(1);
    // Another worker's takeover: the lease row now names another owner and token, and no process of this one.
    expect(await takeLeaseRow(s, id, 60_000)).toBe(1);
    await sleep(2_500);
    worker.stop();
    const job = (await listJobs(s.work!)).items.find((j) => j.id === id);
    const leases = await leaseRowCount(s, id);
    console.log('[K2-Q4]', JSON.stringify({ entered, aborted, errors, job }));
    await s.close?.();
    expect(aborted, 'the handler was stopped').toBe(true);
    expect(errors, 'a lost lease is not the handler failing').toEqual([]);
    // CHANGELOG: "`JobStatus.status` also reads `running` (a worker holds the job)" — the other holder's lease row still holds it:
    // this worker neither failed it, nor dead-lettered it, nor gave it back.
    expect(job?.status).toBe('running');
    expect(leases, 'the other holder\'s lease is still the only one').toBe(1);
  }, 30_000);
});

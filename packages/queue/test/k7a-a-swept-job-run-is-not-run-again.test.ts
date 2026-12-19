// K-7a at the queue door: a job whose durable run (`job:<id>`) was swept by retention is delivered again
// (a retry attempt, or `retryJob` on a dead letter) and must not run its side effect a second time.
//
// The job's handler starts its run with `ctx.run`; a repeat of a swept run id used to read as new work and the
// effect ran again. Promised after the fix: the redelivered attempt's `ctx.run` is refused with `RunSweptError`
// (the handler sees it, the effect count stays 1). Within retention the redelivery replays the recorded answer.
//
// PROPOSED SURFACE: `RunSweptError` (name `RunSweptError`, code `run_swept`), `sweepRuns` with no tombstone
// option writing the tombstone. Nothing new is asked of the queue's own API.
//
// Postgres runs when GNL_PG_URL is set (a database of its own: the sweep takes every old run in it).
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, sweepRuns, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue, createWorker, retryJob } from '../src/index.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';

const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => unknown> = [];
afterEach(async () => { for (const end of ends.splice(0).reverse()) await end(); });

const BACKENDS: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['Sqlite', async () => new SqliteStorage(':memory:') as unknown as Storage],
];
if (PG_URL) BACKENDS.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `k7a_q_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const storage = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage;
  ends.push(async () => { await (storage as any).close?.().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return storage;
}]);

const HOUR = 3_600_000;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const model: any = {
  specificationVersion: 'v2', provider: 'probe', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const toolMsgs = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
    if (toolMsgs === 0) return { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: '{}' }], finishReason: 'tool-calls', usage, warnings: [] };
    return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] };
  },
  doStream: async () => { throw new Error('no stream'); },
};

/** A worker whose handler runs the job's durable run, records how each attempt's `ctx.run` ended, then fails the attempt. */
function rig(storage: Storage, opts: { failAfterRun: boolean; maxAttempts?: number }) {
  const state = { effects: 0, ends: [] as string[] };
  const worker = createWorker(storage, {
    pay: async (_p: unknown, ctx: any) => {
      try {
        await ctx.run({ model, tools: { charge: { execute: async () => ({ ok: ++state.effects }) } } as any, prompt: 'pay' });
        state.ends.push('ran');
      } catch (e: any) {
        state.ends.push(e?.name ?? 'error');
        throw e;
      }
      if (opts.failAfterRun) throw new Error('crashed after the run finished');
    },
  } as any, { maxAttempts: opts.maxAttempts ?? 3, retryDelayMs: 0 } as any);
  return { worker, state };
}
const sweepAll = (s: Storage) => sweepRuns(toJournal(s.runs) as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
const jobOf = async (s: Storage, id: string) => (await listJobs(s.work!)).find((j) => j.id === id);

describe.each(BACKENDS)('a swept job run is not run again — %s', (_name, make) => {
  it('a retry attempt after the sweep: the sweep leaves a live job\'s run alone, so the attempt replays the recorded answer and the effect count stays 1', async () => {
    const s = await make();
    const { worker, state } = rig(s, { failAfterRun: true });
    const id = await enqueue(s.work!, 'pay', {}, { id: 'pay:1' });
    await worker.runOnce(); // attempt 1: the run finishes (effect 1), the attempt fails afterwards
    expect(state.effects).toBe(1);
    // CHANGELOG (`gnl sweep`'s dry-run): the sweep "leaves out what an owner holds" — the job holds its run while the job is live
    // (waiting for its next attempt), so a sweep that takes every old run takes no run of a live job: a retry attempt is never
    // redelivered onto a swept run. (A dead letter's run is swept: the next case.)
    expect((await sweepAll(s)).purged, 'the live job\'s run is not swept').not.toContain('job:pay:1');
    await worker.runOnce(); // attempt 2: the same job, the same run id, after the sweep
    expect(state.effects, 'the work ran again: effects after the redelivery').toBe(1);
    expect(state.ends.slice(0, 2), 'attempt 2 replayed the recorded run').toEqual(['ran', 'ran']);
    expect(await jobOf(s, id)).toBeDefined();
  });

  it('retryJob on a dead letter whose run was swept: the retry is refused at the call with RunSweptError and the effect count stays 1', async () => {
    const s = await make();
    const { worker, state } = rig(s, { failAfterRun: true, maxAttempts: 1 });
    const id = await enqueue(s.work!, 'pay', {}, { id: 'pay:2' });
    await worker.runOnce();
    expect((await jobOf(s, id))?.status).toBe('failed');
    expect(state.effects).toBe(1);
    expect((await sweepAll(s)).purged, 'the dead letter\'s run was swept').toContain('job:pay:2');
    // CHANGELOG: "`retryJob` on a dead letter whose run was swept or erased is refused at the call (`RunSweptError` / `RunErasedError`)
    // instead of at the redelivered attempt".
    await expect(retryJob(s.work!, id)).rejects.toMatchObject({ name: 'RunSweptError' });
    await worker.runOnce(); // nothing was enqueued: no redelivered attempt
    expect(state.effects, 'the swept work ran again: effects after the retry').toBe(1);
    expect(state.ends, 'no attempt ran after the sweep').toEqual(['ran']);
  });

  it('SIBLING: within retention a retry attempt replays the recorded answer and does not run the effect again', async () => {
    const s = await make();
    const { worker, state } = rig(s, { failAfterRun: true });
    await enqueue(s.work!, 'pay', {}, { id: 'pay:3' });
    await worker.runOnce();
    // Nothing is old enough to sweep.
    const swept = await sweepRuns(toJournal(s.runs) as never, { olderThanMs: 24 * HOUR } as never);
    expect(swept.purged).toEqual([]);
    await worker.runOnce();
    expect(state.ends.slice(0, 2)).toEqual(['ran', 'ran']);
    expect(state.effects).toBe(1);
  });

  it('SIBLING: a different job after the sweep is new work and runs', async () => {
    const s = await make();
    const { worker, state } = rig(s, { failAfterRun: false });
    await enqueue(s.work!, 'pay', {}, { id: 'pay:4' });
    await worker.runOnce();
    await sweepAll(s);
    await enqueue(s.work!, 'pay', {}, { id: 'pay:5' });
    await worker.runOnce();
    expect(state.effects).toBe(2);
    expect(state.ends).toEqual(['ran', 'ran']);
  });
});

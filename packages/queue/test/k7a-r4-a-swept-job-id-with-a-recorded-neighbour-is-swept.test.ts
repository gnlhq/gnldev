// K-7a round R4, R-D3 (k7a-kararlar.md "Round R4"; finding 4 of k7a-dogrulama-4.md, mutation M7), the queue door: a job's run `job:<id>`
// is swept, a neighbour `job:<id>:m1` is recorded, and the job is delivered again. The redelivery is refused with `RunSweptError` — the
// tombstone is asked before the ownership question — never `RunOwnerMismatchError`, and the effect count stays 1.
// The door is `retryJob` on the dead letter: CHANGELOG, "`retryJob` on a dead letter whose run was swept or erased is refused at the call
// (`RunSweptError` / `RunErasedError`) instead of at the redelivered attempt", and a LIVE job's run is never swept (the sweep "leaves out what
// an owner holds"), so a retry attempt of a live job is not delivered onto a swept run any more. The neighbour is born through the store's
// admission (store-seed-dist). Real SQLite always, real Postgres when GNL_PG_URL is set.
// Same file-name stem as packages/durable/test/k7a-r4-a-swept-workflow-id-with-a-recorded-neighbour-is-swept.test.ts.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, sweepRuns, toJournal, user, runOwnerOf, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue, createWorker, retryJob } from '../src/index.js';
import { seedRun } from '../../durable/test/store-seed-dist.js';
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
  const name = `k7a_r4q_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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

describe.each(BACKENDS)('R-D3: a swept job run whose neighbour is recorded is refused as swept — %s', (_name, make) => {
  it('`job:pay:r4` swept, `job:pay:r4:m1` recorded: the retry of the dead letter is refused with RunSweptError (not RunOwnerMismatchError) and the effect count stays 1', async () => {
    const s = await make();
    const { worker, state } = rig(s, { failAfterRun: true, maxAttempts: 1 });
    const id = await enqueue(s.work!, 'pay', {}, { id: 'pay:r4' });
    await worker.runOnce(); // the run finishes (effect 1), the attempt fails afterwards: a dead letter
    expect(state.effects).toBe(1);
    expect((await jobOf(s, id))?.status).toBe('failed');
    const swept = await sweepAll(s);
    expect(swept.purged, 'the job run was swept').toContain('job:pay:r4');
    // The neighbour is recorded after the sweep (a chat turn of the same name, what a 0.18 process leaves): its own run, someone else's.
    const j = toJournal(s.runs) as any;
    await seedRun(j, 'job:pay:r4:m1', { caller: user('ayse'), mint: 'job:pay:r4:m1' });
    expect(await runOwnerOf(j, 'job:pay:r4:m1'), 'the neighbour is recorded, and is ayse\'s').toMatchObject({ state: 'owned' });
    await expect(retryJob(s.work!, id)).rejects.toMatchObject({ name: 'RunSweptError' });
    await worker.runOnce(); // nothing was enqueued
    expect(state.effects, 'the swept work ran again: effects after the retry').toBe(1);
    expect(state.ends, 'no attempt ran after the sweep').toEqual(['ran']);
  });
});

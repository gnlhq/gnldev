// S-2 at the queue worker, what a refusal does to a job once the worker no longer asks "is it my own store?".
// Retired: R-D (a handler's StoreFormatError, read by name while the own store serves, is released). CHANGELOG ~1721-1730: only the
// worker's own store's refusal releases a job; a refusal by another store is an ordinary failed attempt. Both halves are held by
// s2-a-job-refused-by-a-second-store-fails-and-by-its-own-store-is-released.test.ts (a second store: attempts counted, dead-lettered;
// the own store: released, no attempt spent, runs once after the fix).
//   R-B guard: an error that only carries the NAME `UpgradeRequiredError` (the engine no longer throws it) is an ordinary failed
//        attempt.
//   R-C: the other rules of `attemptEndOf` come first: a RunErasedError of the job's run whose cause is a StoreFormatError ends as
//        a plain RunErasedError ends ('erased'), not as released.
// Removed: R-A (the own store is upgraded between its refusal and the worker's question) and R-B (the own store cannot be asked):
// the worker asks nothing of its own store any more (`ownStoreServes`, `ownStoreRefusal`, `ownStoreQuestionFailure` are removed),
// and no worker runs on an un-upgraded own store, so there is no refusal to attribute; the promise that an earlier store is changed
// only by its upgrade is held by durable/test/an-earlier-store-is-changed-only-by-its-upgrade.test.ts (W1, W5).
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set.
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { RunErasedError, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue, createWorker, getJob } from '../src/index.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

interface Place { open(): Storage; release(): Promise<void>; drop(): Promise<void> }
const places: Array<[string, () => Promise<Place>]> = [
  ['Sqlite (real file)', async () => {
    const dir = tmpDir('s2own'); const file = join(dir, 'q.db');
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return {
      open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release,
      drop: async () => { await release(); removeNow(dir); },
    };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async () => {
  const pg = fromDurable('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s2_whoq_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; }, release,
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

const MAX_ATTEMPTS = 3;
const named = (name: string, message = 'a refusal that says only its name') => Object.assign(new Error(message), { name });
const workerOn = (s: Storage, handlers: Record<string, any>) => createWorker(s, handlers as any, { maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0 } as any);

describe.each(places)('S-2: what a refusal does to a job — %s', (_n, mk) => {
  it('R-B guard: an error that only carries the name UpgradeRequiredError is an ordinary failed attempt', { timeout: 60_000 }, async () => {
    const place = await mk();
    try {
      const s = place.open();
      await enqueue(s.work!, 'work', {}, { id: 'j1' });
      const w = workerOn(s, { work: async () => { throw named('UpgradeRequiredError'); } });
      await w.runOnce().catch(() => undefined);
      expect((await getJob(s.work!, 'j1'))?.attempts, 'a bare-named refusal must spend its attempt').toBe(1);
    } finally { await place.drop(); }
  });

  it('R-C: a RunErasedError of the job\'s run whose cause is a StoreFormatError ends exactly as a plain RunErasedError ends', { timeout: 60_000 }, async () => {
    const ends: Record<string, unknown> = {};
    for (const [label, make] of [
      ['plain', (runId: string) => new RunErasedError(runId)],
      ['with-format-cause', (runId: string) => Object.assign(new RunErasedError(runId), { cause: named('StoreFormatError') })],
    ] as Array<[string, (runId: string) => Error]>) {
      const place = await mk();
      try {
        const s = place.open();
        await enqueue(s.work!, 'work', {}, { id: 'j1' });
        const w = workerOn(s, { work: async () => { throw make('job:j1'); } });
        await w.runOnce().catch(() => undefined);
        const job: any = await getJob(s.work!, 'j1');
        ends[label] = { status: job?.status, attempts: job?.attempts, erased: job?.erased, error: String(job?.error ?? job?.lastError ?? '').slice(0, 60) };
      } finally { await place.drop(); }
    }
    expect((ends.plain as any).status, 'setup: a plain RunErasedError ends the job as cancelled').toBe('cancelled');
    expect(ends['with-format-cause'], 'the format cause turned an erased end into a release').toEqual(ends.plain);
  });
});

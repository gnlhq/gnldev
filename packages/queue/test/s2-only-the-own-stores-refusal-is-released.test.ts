// S-2 gate scope, who decides "released" at the queue: the NAME `UpgradeRequiredError` decides nothing. The worker's own store
// serves, and a handler that throws an error of that name (it wrote to a second store that is not upgraded, e.g. a database per
// tenant) has an ordinary failed attempt: it spends an attempt, backs off, reaches the dead letter at `maxAttempts` like any
// failure, and does not starve the jobs behind it. The error is built three ways: the real class, a plain Error with that
// name, and one carried as `cause`.
// Removed: the case "own store NOT upgraded, the handler would throw ...: released". A store of an earlier format is not served at
// all (CHANGELOG, "A store of an earlier format is not served at all, by the store's format check": "the worker no longer asks
// 'is it my own store?'"), so no worker runs on an un-upgraded own store; the promise that an earlier store is changed only by
// its upgrade is held by durable/test/an-earlier-store-is-changed-only-by-its-upgrade.test.ts (W1, W5).
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (a database of its own).
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { UpgradeRequiredError, type Storage } from '@gnldev/durable';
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
  const name = `s2_ownq_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
const TURNS = MAX_ATTEMPTS * 4;
const REFUSAL = 'a second store, not upgraded: run `gnl upgrade`';
const shapes: Array<[string, () => Error]> = [
  ['the real UpgradeRequiredError class', () => new UpgradeRequiredError(REFUSAL)],
  ['a plain Error named UpgradeRequiredError', () => Object.assign(new Error(REFUSAL), { name: 'UpgradeRequiredError' })],
  ['an UpgradeRequiredError carried as the cause of another error', () => new Error('tenant write failed', { cause: new UpgradeRequiredError(REFUSAL) })],
];

describe.each(places)('S-2: only the worker\'s own store decides "released" — %s', (_n, mk) => {
  it.each(shapes)('own store UPGRADED, the handler throws %s: it is an ordinary failed attempt — attempts are spent, the job reaches the dead letter at maxAttempts, and the jobs behind it run', { timeout: 60_000 }, async (_shape, make) => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade();
      await place.release();
      const s = place.open();
      let bad = 0; const okRan: string[] = [];
      const w = createWorker(s, {
        elsewhere: async () => { bad++; throw make(); },
        ok: async (_p: unknown, ctx: any) => { okRan.push(ctx.job?.id ?? ctx.id ?? 'ok'); },
      } as any, { maxAttempts: MAX_ATTEMPTS, retryDelayMs: 0 } as any);
      await enqueue(s.work!, 'elsewhere', {}, { id: 'bad' });
      await enqueue(s.work!, 'ok', {}, { id: 'ok-1' });
      await enqueue(s.work!, 'ok', {}, { id: 'ok-2' });
      for (let i = 0; i < TURNS; i++) await w.runOnce().catch(() => undefined);
      const job = await getJob(s.work!, 'bad');
      expect(job?.attempts, 'the refusal of ANOTHER store spent no attempt').toBe(MAX_ATTEMPTS);
      expect(job?.status, 'the job did not reach the dead letter: it is retried for ever').toBe('failed');
      expect(bad, 'the handler ran once per attempt, no more').toBe(MAX_ATTEMPTS);
      expect((await getJob(s.work!, 'ok-1'))?.status, 'a job behind it starved').toBe('done');
      expect((await getJob(s.work!, 'ok-2'))?.status, 'a job behind it starved').toBe('done');
      expect(okRan.length, 'each job behind it ran exactly once').toBe(2);
    } finally { await place.drop(); }
  });
});

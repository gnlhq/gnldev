// S-2 at the scheduler, the other half of "who refused": the NAME `UpgradeRequiredError` decides nothing. A fire that ends
// with an error of that name (a step wrote to a second store, e.g. a database per tenant) is an ordinary failed attempt: it
// spends an attempt, backs off, the trigger is `failed` at `maxAttempts` like any failure, and it does not starve the
// triggers behind it. (The engine no longer throws `UpgradeRequiredError`; an un-upgraded store is `StoreFormatError`, and
// the cases of the scheduler's OWN store refusing were removed with the gate question: CHANGELOG "A store of an earlier
// format is not served at all" ... "the worker no longer asks \"is it my own store?\"".)
//
// The error is built three ways: the real class, a plain Error with that name, and one carried as `cause`.
// A trigger is due by the store's clock, and so are its retries (CHANGELOG: "A trigger's error, deferral and retry times
// are the store's clock"): the test waits, in real time, until the stored retry time has passed (the backoff itself, 1 s
// then 2 s, is unchanged), in place of a `now` argument that the poll no longer reads.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (a database of its own).
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createGnl, toJournal, UpgradeRequiredError, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { workflow, step, waitFor } from '@gnldev/workflow';
import { scheduleWorkflow, pollScheduler, listTriggers } from '../src/index.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const req = createRequire(import.meta.url);
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

interface Place { open(): Storage; release(): Promise<void>; drop(): Promise<void> }
const places: Array<[string, () => Promise<Place>]> = [
  ['Sqlite (real file)', async () => {
    const dir = tmpDir('s2own'); const file = join(dir, 's.db');
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return {
      open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release,
      drop: async () => { await release(); removeNow(dir); },
    };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async () => {
  const pg = req('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s2_owns_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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
const POLLS = MAX_ATTEMPTS + 4;
const REFUSAL = 'a second store, not upgraded: run `gnl upgrade`';
const shapes: Array<[string, () => Error]> = [
  ['the real UpgradeRequiredError class', () => new UpgradeRequiredError(REFUSAL)],
  ['a plain Error named UpgradeRequiredError', () => Object.assign(new Error(REFUSAL), { name: 'UpgradeRequiredError' })],
  ['an UpgradeRequiredError carried as the cause of another error', () => new Error('tenant write failed', { cause: new UpgradeRequiredError(REFUSAL) })],
];
const triggerOf = async (s: Storage, id: string) => (await listTriggers(toJournal(s.runs))).find((t) => t.id === id);

describe.each(places)('S-2: only the scheduler\'s own store decides "released" — %s', (_n, mk) => {
  it.each(shapes)('own store UPGRADED, a step throws %s: it is an ordinary failed attempt — attempts are spent, the trigger is failed at maxAttempts, and the triggers behind it fire', { timeout: 60_000 }, async (_shape, make) => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade();
      await place.release();
      const s = place.open();
      const bodies = { bad: 0, ok: 0 };
      const bad = workflow<{ n?: number }>().then(step('elsewhere', async () => { bodies.bad++; throw make(); }));
      const ok = workflow<{ n?: number }>().then(step('fine', async () => { bodies.ok++; return { ok: true }; }));
      const runner = createGnl({ storage: s, workflows: { bad: bad as any, ok: ok as any } } as any) as any;
      const t0 = Date.now() - 50; // due by the store's clock, a moment before the first poll
      await scheduleWorkflow(toJournal(s.runs), { id: 'bad', name: 'bad', at: t0, maxAttempts: MAX_ATTEMPTS }, t0 - 10);
      await scheduleWorkflow(toJournal(s.runs), { id: 'ok-1', name: 'ok', at: t0 + 1, maxAttempts: MAX_ATTEMPTS }, t0 - 10);
      await scheduleWorkflow(toJournal(s.runs), { id: 'ok-2', name: 'ok', at: t0 + 2, maxAttempts: MAX_ATTEMPTS }, t0 - 10);
      for (let i = 0; i < POLLS; i++) {
        await pollScheduler(toJournal(s.runs), runner, Date.now()).catch(() => undefined);
        const bad = await triggerOf(s, 'bad');
        if (bad?.status === 'pending') await new Promise((res) => setTimeout(res, Math.max(0, bad.nextRunAt - Date.now()) + 50));
      }
      const t = await triggerOf(s, 'bad');
      expect(t?.attempts, 'the refusal of ANOTHER store spent no attempt').toBe(MAX_ATTEMPTS);
      expect(t?.status, 'the trigger did not fail at its ceiling: it is retried for ever').toBe('failed');
      expect((await triggerOf(s, 'ok-1'))?.status, 'a trigger behind it starved').toBe('done');
      expect((await triggerOf(s, 'ok-2'))?.status, 'a trigger behind it starved').toBe('done');
      expect(bodies.ok, 'each trigger behind it fired exactly once').toBe(2);
    } finally { await place.drop(); }
  });
});

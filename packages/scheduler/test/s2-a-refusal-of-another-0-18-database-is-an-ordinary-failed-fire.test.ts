// S-2 at the scheduler: a refusal by ANOTHER database that is still 0.18's, while the scheduler's own store serves, is an ordinary
// failed fire. CHANGELOG: "A fire, job, delivery or launch refused by another database that is not upgraded is an ordinary failed
// attempt; only the worker's own store releases it": the attempt is counted, backs off, and the trigger is `failed` at maxAttempts.
// Removed: T2 (the scheduler on instance b, a step through instance a of the SAME un-upgraded database). A scheduler whose OWN
//   store is still 0.18's is moot: CHANGELOG "A store of an earlier format is not served at all, by the store's format check";
//   the promise is held by s2-a-refused-fire-spends-no-attempt-and-runs-once-after-the-upgrade and by
//   durable/test/an-earlier-store-is-changed-only-by-its-upgrade (W1, W5). The own store's release is in
//   s2-a-fire-refused-by-a-second-store-fails-and-by-its-own-store-is-released.
// Real stores: SQLite files, Postgres when GNL_PG_URL is set (that cell is for the server).
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createGnl, toJournal, runDurable, user, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { workflow, step } from '@gnldev/workflow';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { write018Postgres } from '../../durable/test/legacy-018-pg.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';
import { scheduleWorkflow, pollScheduler, listTriggers } from '../src/index.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const was = process.env.GNL_HMAC_KEY;
beforeEach(() => { process.env.GNL_HMAC_KEY = TEST_KEY; });
afterEach(() => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
const req = createRequire(import.meta.url);
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Place { open(): Storage; release(): Promise<void>; drop(): Promise<void> }
/** `old`: the database is a 0.18 database (written by the real 0.18 packages, refused until `upgrade()`); otherwise a store of today's. */
const places: Array<[string, (old: boolean) => Promise<Place>]> = [
  ['Sqlite (real file)', async (old) => {
    const dir = tmpDir('s2own'); const file = old ? await write018(async (j) => { await j.put('seed-run:input', { _v: 2, at: Date.now(), prompt: 'p' }); }) : join(dir, 's.db');
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return { open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release, drop: async () => { await release(); removeNow(dir); } };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async (old) => {
  const pg = req('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s2_inst_s_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  if (old) await write018Postgres(u.toString(), { write: async (storage, o) => { await o.toJournal(storage.runs).put('seed-run:input', { _v: 2, at: Date.now(), prompt: 'p' }); } });
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; }, release,
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

const MAX_ATTEMPTS = 3;
const POLLS = MAX_ATTEMPTS + 4;
const triggerOf = async (s: Storage, id: string) => (await listTriggers(toJournal(s.runs))).find((t) => t.id === id);
const startsVia = (via: Storage) => async () => {
  const model = createMockModel(async () => finalTextResult('done'));
  await runDurable({ journal: toJournal(via.runs), runId: `other-${Math.random().toString(36).slice(2)}`, model, prompt: 'go', caller: user('ayse') } as never);
};

describe.each(places)('S-2: another database at the scheduler — %s', (_n, mk) => {
  it('T4: own store UPGRADED, a step starts a run on a second, different database that is still 0.18: an ordinary failed fire — attempts counted, the trigger failed at maxAttempts', { timeout: 120_000 }, async () => {
    const own = await mk(false); const other = await mk(true);
    try {
      const s = own.open(); const o = other.open();
      const use = startsVia(o);
      const bodies = { n: 0 };
      const wf = workflow<{ n?: number }>().then(step('elsewhere', async () => { bodies.n++; await use(); return { ok: true }; }));
      const runner = createGnl({ storage: s, workflows: { wf: wf as any } } as any) as any;
      const at = Date.now() - 1000; // a trigger is due by the store's clock
      await scheduleWorkflow(toJournal(s.runs), { id: 'bad', name: 'wf', at, maxAttempts: MAX_ATTEMPTS }, at - 10);
      for (let i = 0; i < POLLS; i++) {
        await pollScheduler(toJournal(s.runs), runner).catch(() => undefined);
        const b = await triggerOf(s, 'bad');
        if (b?.status === 'pending') await sleep(Math.max(0, b.nextRunAt - Date.now()) + 50);
      }
      const t = await triggerOf(s, 'bad');
      expect(bodies.n, 'the step began and met the other store\'s refusal').toBeGreaterThan(0);
      expect(t?.attempts, 'the refusal of ANOTHER store spent no attempt').toBe(MAX_ATTEMPTS);
      expect(t?.status, 'the trigger did not fail at its ceiling: it is retried for ever').toBe('failed');
    } finally { await own.drop(); await other.drop(); }
  });
});

// K-7a, ruling U2 at the scheduler door: on a store that is still 0.18's (it holds a 0.18
// plain-id `<runId>:swept` tombstone, written by the real 0.18 packages and refused until `upgrade()`), a trigger's fire does not give birth to its run: the runner is not called,
// its side effect does not run, and the refusal tells the operator to run `gnl upgrade` (from `pollScheduler` or
// from the trigger's recorded error). After the step the trigger fires.
//
// PROPOSED SURFACE: none new. The refusal is an error whose message names `gnl upgrade`.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (that cell is for the server).
import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { createRequire } from 'node:module';
import { toJournal, claimRunOwner, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { write018Postgres } from '../../durable/test/legacy-018-pg.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const was = process.env.GNL_HMAC_KEY;
beforeEach(() => { process.env.GNL_HMAC_KEY = TEST_KEY; });
afterEach(() => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

/** A 0.18 database holding one 0.18 swept-run tombstone, written by the real 0.18 packages: today's store refuses it until `upgrade()`. */
interface Place { open(): Storage; release(): Promise<void>; drop(): Promise<void> }
const writeOld = async (j: any) => { await j.put('old-run:swept', { at: Date.now() - 1000 }); };
const places: Array<[string, () => Promise<Place>]> = [
  ['Sqlite (real file)', async () => {
    const file = await write018(writeOld);
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return { open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release, drop: release };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async () => {
  const pg = createRequire(import.meta.url)('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `k7a_sg_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  await write018Postgres(u.toString(), { write: async (storage, old) => { await writeOld(old.toJournal(storage.runs)); } });
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    release,
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; },
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

describe.each(places)('a trigger fire on a store that is still 0.18 — %s', (_n, mk) => {
  it('the fire is refused with the `gnl upgrade` instruction; the runner is not called; after the upgrade the trigger fires', async () => {
    const place = await mk();
    try {
      const t0 = Date.now() - 1000; // a trigger is due by the store's clock
      const j: any = toJournal(place.open().runs);
      let runs = 0;
      const runner: WorkflowRunner = {
        runWorkflow: async (_n: string, _i: unknown, o: any) => { await claimRunOwner(j, o.runId, o.caller); runs++; return { output: 'ok' }; },
      } as WorkflowRunner;
      const said: string[] = [];
      try { await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0 }, t0 - 10); } catch (e: any) { said.push(String(e?.message ?? e)); }
      try { await pollScheduler(j, runner); } catch (e: any) { said.push(String(e?.message ?? e)); }
      try { for (const t of await listTriggers(j)) if ((t as any).lastError) said.push(String((t as any).lastError)); } catch (e: any) { said.push(String(e?.message ?? e)); }
      expect(said.length, 'the refusal was said at least once').toBeGreaterThan(0);
      expect(runs, 'the fire ran on a store that is not served').toBe(0);
      expect(said.join(' | '), 'the refusal tells the operator what to run').toMatch(/gnl upgrade/);
      // After the upgrade.
      await (place.open() as any).upgrade();
      const j2: any = toJournal(place.open().runs);
      const runner2: WorkflowRunner = { runWorkflow: async (_n: string, _i: unknown, o: any) => { await claimRunOwner(j2, o.runId, o.caller); runs++; return { output: 'ok' }; } } as WorkflowRunner;
      await scheduleWorkflow(j2, { id: 'digest-2', name: 'wf', at: t0 }, t0 - 10);
      expect((await pollScheduler(j2, runner2)).fired).toBeGreaterThan(0);
      expect(runs, 'after the upgrade the trigger fires').toBeGreaterThan(0);
    } finally { await place.drop(); }
  });
});

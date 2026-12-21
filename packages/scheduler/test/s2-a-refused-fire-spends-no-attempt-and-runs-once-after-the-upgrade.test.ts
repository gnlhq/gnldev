// S-2 gate scope at the scheduler: on a store that is still 0.18's, a trigger's fire neither gives birth to its run nor continues
// the run of an earlier fire. The refusal is not the workflow failing: it SPENDS NO ATTEMPT (CHANGELOG: "A store of an earlier
// format is not served at all, by the store's format check ... A queue job, a scheduled fire, an events delivery or a detached
// launch that ends with `StoreFormatError` ... is released: it spends no attempt and runs once after `gnl upgrade`; ... a
// scheduler's poll meet[s] the refusal at [its] first store read and write[s] nothing"), so after more polls than
// `maxAttempts` the poll is refused, no step body ran, and after `gnl upgrade` the carried trigger has its attempts and fire
// count unchanged, fires, and its body runs exactly once.
//
// The triggers are 0.18's own: written by the real 0.18 packages (its scheduler, its workflow, its `createGnl` for the fire
// that is in flight) and then opened by today's store, which refuses the database until `upgrade()` (the 0.18 mark and its
// removal are gone: a store of an earlier format is the one that is not upgraded). Real stores: SQLite file always, Postgres
// when GNL_PG_URL is set (a database of its own; that cell is for the server).
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { createGnl, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { workflow, step, waitFor } from '@gnldev/workflow';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { write018Postgres } from '../../durable/test/legacy-018-pg.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';
import { pollScheduler, listTriggers } from '../src/index.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
const was = process.env.GNL_HMAC_KEY;
beforeEach(() => { process.env.GNL_HMAC_KEY = TEST_KEY; });
afterEach(() => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
const req = createRequire(import.meta.url);
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
afterAll(async () => { await adminClient?.end().catch(() => undefined); });

/** What the 0.18 world is written with: 0.18's journal and storage, and the loaded 0.18 packages. */
type Write = (o: { j: any; storage: any; old: Awaited<ReturnType<typeof legacy018>> }) => Promise<void>;
interface Place { open(): Storage; release(): Promise<void>; drop(): Promise<void> }
const places: Array<[string, (write: Write) => Promise<Place>]> = [
  ['Sqlite (real file)', async (write) => {
    const old = await legacy018();
    const file = await write018(async (j, storage) => { await write({ j, storage, old }); });
    const opened: any[] = [];
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return { open: () => { const s = new SqliteStorage(file) as unknown as Storage; opened.push(s); return s; }, release, drop: release };
  }],
];
if (PG_URL) places.push(['Postgres (real)', async (write) => {
  const pg = req('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s2_sched_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  await write018Postgres(u.toString(), { write: async (storage, old) => { await write({ j: old.toJournal(storage.runs), storage, old }); } });
  const opened: any[] = [];
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; opened.push(s); return s; }, release,
    drop: async () => { await release(); await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); },
  };
}]);

const MAX_ATTEMPTS = 2;
const POLLS = MAX_ATTEMPTS + 3;
const triggerOf = async (s: Storage, id: string) => (await listTriggers(toJournal(s.runs))).find((t) => t.id === id);

describe.each(places)('S-2: a refused fire spends no attempt; after the upgrade it runs once — %s', (_n, mk) => {
  it('a NEW fire on a store that is still 0.18: after more polls than maxAttempts every poll is refused and no body ran; after the upgrade the trigger carries no spent attempt and the body runs exactly once', { timeout: 60_000 }, async () => {
    const at = Date.now() - 1000;
    const place = await mk(async ({ j, old }) => {
      const sched = await old.load('scheduler');
      await sched.scheduleWorkflow(j, { id: 'digest', name: 'wf', at, maxAttempts: MAX_ATTEMPTS }, at - 10);
      expect(await j.get('sched:state:digest'), 'the 0.18 trigger exists').toBeDefined();
    });
    try {
      const bodies = { n: 0 };
      const wf = workflow<{ n?: number }>().then(step('charge', async () => { bodies.n++; return { ok: true }; }));
      const runner = (s: Storage) => createGnl({ storage: s, workflows: { wf: wf as any } } as any) as any;

      {
        const s = place.open();
        const refused: unknown[] = [];
        for (let i = 0; i < POLLS; i++) await pollScheduler(toJournal(s.runs), runner(s)).catch((e) => { refused.push(e); });
        expect(refused.length, 'every poll met the refusal at its first store read').toBe(POLLS);
        for (const e of refused) expect(String((e as Error)?.message), 'the refusal names the upgrade').toMatch(/upgrade/i);
        expect(bodies.n, 'no step body ran on a store that is still 0.18').toBe(0);
      }
      await place.release();

      await (place.open() as any).upgrade();
      await place.release();
      {
        const s = place.open();
        const before = await triggerOf(s, 'digest');
        expect(before?.status, `the refusal failed the trigger (${before?.lastError?.slice(0, 120)})`).toBe('pending');
        expect(before?.attempts, 'the refusal spent no attempt').toBe(0);
        expect(before?.fireCount, 'no fire was counted').toBe(0);
        for (let i = 0; i < 2; i++) await pollScheduler(toJournal(s.runs), runner(s));
        const t = await triggerOf(s, 'digest');
        expect(bodies.n, 'after the upgrade the body ran exactly once').toBe(1);
        expect(t?.status, 'after the upgrade the trigger is done').toBe('done');
      }
    } finally { await place.drop(); }
  });

  it('an EXISTING fire run (suspended) on a store that is still 0.18 is not continued: no body, every poll refused; after the upgrade it continues and the body runs exactly once', { timeout: 60_000 }, async () => {
    const gate = { open: false }; const bodies = { n: 0 };
    const at = Date.now() - 1000;
    const place = await mk(async ({ j, storage, old }) => {
      // The fire's run is born and suspended by 0.18's own scheduler, workflow and createGnl.
      const sched = await old.load('scheduler');
      const wfm = await old.load('workflow');
      const oldWf = wfm.workflow().then(wfm.waitFor('gate', async () => null)).then(wfm.step('charge', async () => ({ ok: true })));
      const oldGnl = old.durable.createGnl({ storage, workflows: { wf: oldWf } });
      await sched.scheduleWorkflow(j, { id: 'waits', name: 'wf', at, maxAttempts: MAX_ATTEMPTS }, at - 10);
      await sched.pollScheduler(j, oldGnl, undefined, { retryMs: 1000 });
      expect(await j.get('sched:state:waits'), 'the 0.18 trigger exists').toBeDefined();
      expect((await j.listKeys('sched:waits:0:')).length + (await j.listKeys('sched:waits:0')).length, 'the 0.18 fire run was born and suspended').toBeGreaterThan(0);
    });
    try {
      const wf = workflow<{ n?: number }>()
        .then(waitFor('gate', async () => (gate.open ? { open: true } : null)))
        .then(step('charge', async () => { bodies.n++; return { ok: true }; }));
      const runner = (s: Storage) => createGnl({ storage: s, workflows: { wf: wf as any } } as any) as any;
      gate.open = true;
      {
        const s = place.open();
        const refused: unknown[] = [];
        for (let i = 0; i < POLLS; i++) await pollScheduler(toJournal(s.runs), runner(s), undefined, { retryMs: 1000 }).catch((e) => { refused.push(e); });
        expect(refused.length, 'every poll met the refusal at its first store read').toBe(POLLS);
        expect(bodies.n, 'the existing fire run was continued on a store that is still 0.18').toBe(0);
      }
      await place.release();

      await (place.open() as any).upgrade();
      await place.release();
      {
        const s = place.open();
        const before = await triggerOf(s, 'waits');
        expect(before?.status, `the refusal failed the trigger (${before?.lastError?.slice(0, 120)})`).toBe('pending');
        expect(before?.attempts, 'the refusal spent no attempt').toBe(0);
        for (let i = 0; i < 3; i++) { await pollScheduler(toJournal(s.runs), runner(s), undefined, { retryMs: 1000 }); await new Promise((r) => setTimeout(r, 1100)); }
        const t = await triggerOf(s, 'waits');
        expect(bodies.n, 'after the upgrade the body ran exactly once').toBe(1);
        expect(t?.status, 'after the upgrade the trigger is done').toBe('done');
      }
    } finally { await place.drop(); }
  });
});

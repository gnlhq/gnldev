// k5 (5e-1b, 5f-1), restated on the store: `queueUpgrade` is the queue's registrable step of the upgrade from 0.18.
//
// CHANGELOG: "Removed: `moveLegacyJob` and the steps `queue/lanes` and `queue/lanes-cleanup` (a 0.16 log still holding jobs is refused by
// `gnl upgrade`, naming 0.18's `gnl upgrade --only queue/lanes`); `queueUpgrade` stays registrable and returns the upgrade's `legacy-jobs` step."
//
// Invariant kept: after the step every job 0.18 left pending runs exactly once, nothing it finished runs again, and `getJob` / `cancelJob` find
// every old job by the id 0.18 returned; run again, the step finds nothing pending and writes nothing; the dry run reports what the step
// would do and writes nothing.
//
// The 0.18 world is what the PUBLISHED 0.18 queue wrote (enqueue, a worker's endings, cancel) on the published 0.18 store (`legacy-018.ts`,
// `legacy-018-pg.ts`: today's store cannot write it), opened by today's store, which refuses it until the upgrade.
//
// Deleted with the mechanism (CHANGELOG above); the promise each asserted is asserted by another test:
//   · the 0.16 stores (committed fixtures and a live 0.16.0 install), "this version's worker does not start / names what to run", the dry run's
//     counts of the old log, the cleanup's count of the removed log and cursor, the deploy window with a 0.16.0 producer and worker,
//     `moveLegacyJob`, `queue/lanes-cleanup` with the earlier version's live workers: the mechanism is removed — a 0.16 log holding jobs is
//     refused by the upgrade (packages/durable/test/store/upgrade/queue.test.ts, 'a 0.16 log still holding jobs stops the step before it
//     writes, naming today's move'), and a store not upgraded is not served (k7a-an-unupgraded-store-is-not-served.test.ts);
//   · "killed half-way (SIGKILL): run again, every job runs exactly once": packages/durable/test/store/upgrade/queue.test.ts, 'a kill at every
//     statement of legacy-jobs resumes to the same rows' (every statement, not one kill point), with the rows and the lane's order.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import * as Q from '../src/index.js';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { write018Postgres } from '../../durable/test/legacy-018-pg.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { countStoreStatements } from './fixtures/store-counts.js';

const q = Q as any;
const PG_URL = process.env.GNL_PG_URL;
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.splice(0).reverse()) await Promise.resolve(e()).catch(() => {}); });

/** The queue's step on a store, as `registerUpgradeSteps` builds it. */
const stepsOf = (storage: Storage) => [q.queueUpgrade(storage)].flat();
const stepOf = (storage: Storage) => stepsOf(storage)[0];

/** Runs `runOnce` until nothing is ready; the payload names it ran, in order. */
async function drainNames(storage: Storage): Promise<string[]> {
  const ran: string[] = [];
  const w = q.createWorker(storage, { t: async (p: { n: string; fail?: boolean }) => { if (p.fail) throw new Error('boom'); ran.push(p.n); } }, { ttlMs: 10_000, maxAttempts: 1, heartbeat: false });
  try { while (await w.runOnce()) { /* next */ } } finally { await w.close(); }
  return ran;
}

// ─── The step, without a 0.18 store ──────────────────────────────────────────────────────────────

describe('queueUpgrade — the step', () => {
  it('one step, `legacy-jobs`, with the three calls of an upgrade step', () => {
    const steps = stepsOf(new InMemoryStorage());
    expect(steps.map((s: any) => s.name)).toEqual(['legacy-jobs']);
    for (const f of ['plan', 'pending', 'run']) expect(typeof steps[0][f]).toBe('function');
  });

  it('a store this version wrote is pending nothing: the dry run and the run write nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k5qu-cur-'));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const storage = new SqliteStorage(join(dir, 'q.db')) as unknown as Storage;
    ends.push(() => (storage as any).close?.());
    await q.enqueue(storage.work, 't', { n: 'x' }, { orgId: 'acme' });
    const count = await countStoreStatements(storage);
    try {
      expect(await stepOf(storage).pending()).toBe(false);
      expect(await stepOf(storage).plan()).toEqual({ pending: false });
      const writes = () => count.writes;
      const before = writes();
      await stepOf(storage).run();
      expect(writes() - before, 'the run of a step that is not pending wrote').toBe(0);
    } finally { count.stop(); }
    expect((await q.listJobs(storage.work, { orgId: 'acme' })).items.map((j: any) => j.status), 'the job this version wrote is still there').toEqual(['pending']);
  });
});

// ─── A store 0.18 wrote, on each backend ─────────────────────────────────────────────────────────

interface World018 { open(): Storage; path?: string }
type Mk = () => Promise<World018>;
const IDS = { done: 'done-1', dead: 'dead-1', cancelled: 'cancelled-1', live: 'live-1', cancelAfter: 'live-2', acme: 'acme-live' };

/** What the published 0.18 queue left: one job done, one dead-lettered, one cancelled, two live in the system lane, one live of organization acme. */
async function write018World(storage: any, old: Awaited<ReturnType<typeof legacy018>>): Promise<void> {
  const oq = await old.load('queue');
  const handlers = { t: async (p: { fail?: boolean }) => { if (p.fail) throw new Error('boom'); } };
  await oq.enqueue(storage.work, 't', { n: IDS.done }, { id: IDS.done });
  let w = oq.createWorker(storage, handlers, { maxAttempts: 1, heartbeat: false });
  try { await w.runOnce(); } finally { await w.close(); }
  await oq.enqueue(storage.work, 't', { n: IDS.dead, fail: true }, { id: IDS.dead });
  w = oq.createWorker(storage, handlers, { maxAttempts: 1, heartbeat: false, backoff: false });
  try { await w.runOnce(); } finally { await w.close(); }
  await oq.enqueue(storage.work, 't', { n: IDS.cancelled }, { id: IDS.cancelled });
  await oq.cancelJob(storage.work, IDS.cancelled);
  await oq.enqueue(storage.work, 't', { n: IDS.live }, { id: IDS.live });
  await oq.enqueue(storage.work, 't', { n: IDS.cancelAfter }, { id: IDS.cancelAfter });
  await oq.enqueue(storage.work, 't', { n: IDS.acme }, { id: IDS.acme, orgId: 'acme' });
}
const ACME_ID = `~o~acme::${IDS.acme}`;

const BACKENDS: Array<[string, Mk]> = [
  ['sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'k5qu-'));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'q.db');
    const old = await legacy018();
    const s018 = new old.SqliteStorage(file);
    try { await write018World(s018, old); } finally { await s018.close(); }
    return { path: file, open: () => { const s = new SqliteStorage(file) as unknown as Storage; ends.push(() => (s as any).close?.()); return s; } };
  }],
];
if (PG_URL) BACKENDS.push(['postgres', async () => {
  const name = `k5qu_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const url = createDatabaseSync(name);
  ends.push(() => dropDatabaseSync(name));
  await write018Postgres(url, { write: write018World });
  return { open: () => { const s = new PostgresStorage({ connectionString: url }) as unknown as Storage; ends.push(() => (s as any).close?.()); return s; } };
}]);

const tablesOf = (path: string) => {
  const db = new DatabaseSync(path);
  try { return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name); } finally { db.close(); }
};

for (const [name, mk] of BACKENDS) {
  describe(`queueUpgrade on a store 0.18 wrote (${name})`, () => {
    it('today\'s store refuses the 0.18 database (written by the real 0.18 queue) until the upgrade', async () => {
      const w = await mk();
      const storage = w.open();
      await expect(storage.memory.getThread('refused-before-the-upgrade'), 'a 0.18 database is refused until the upgrade').rejects.toThrow(/gnl upgrade/);
    });

    it('the dry run reports the step pending and writes nothing; the store\'s upgrade runs it in its place and moves every job; a run after it is a no-op', async () => {
      const w = await mk();
      const storage = w.open();
      const s = stepOf(storage);
      const tables = w.path ? tablesOf(w.path) : undefined;
      expect(await s.pending()).toBe(true);
      expect(await s.plan()).toEqual({ pending: true });
      expect(await s.pending()).toBe(true);
      if (w.path) expect(tablesOf(w.path), 'the dry run created no table').toEqual(tables);
      // CHANGELOG: the store's upgrade runs the step in its place (its earlier steps first); the 0.18 jobs are carried by `gnl upgrade`.
      const report = await (storage as any).upgrade();
      expect(report.steps.find((x: any) => x.name === 'legacy-jobs')?.detail, 'the step moved the six jobs').toMatchObject({ jobs: 6 });
      expect(await s.pending()).toBe(false);
      expect(await s.plan()).toEqual({ pending: false });
      const upgraded = w.open();
      const count = w.path ? await countStoreStatements(upgraded) : undefined;
      try {
        const before = count?.writes ?? 0;
        await stepOf(upgraded).run();
        if (count) expect(count.writes - before, 'the second run wrote').toBe(0);
      } finally { count?.stop(); }
    });

    it('after the step: every live job runs once, nothing finished runs again, getJob and cancelJob find the old ids', async () => {
      const w = await mk();
      const storage = w.open();
      await (storage as any).upgrade();
      const status = async (id: string) => (await q.getJob(storage.work, id))?.status;
      // Every old job, by the id 0.18 returned: its status as 0.18 left it.
      expect([await status(IDS.done), await status(IDS.dead), await status(IDS.cancelled), await status(IDS.live), await status(IDS.cancelAfter), await status(ACME_ID)])
        .toEqual(['done', 'failed', 'cancelled', 'pending', 'pending', 'pending']);
      // Cancelled by its old id: it does not run. A finished job cannot be cancelled.
      expect(await q.cancelJob(storage.work, IDS.cancelAfter)).toBe(true);
      expect(await q.cancelJob(storage.work, IDS.done)).toBe(false);
      const ran = await drainNames(storage);
      expect([...ran].sort(), 'the live jobs ran, once each; the finished, the dead-lettered and the cancelled did not').toEqual([IDS.acme, IDS.live].sort());
      expect(await drainNames(storage)).toEqual([]);
      expect([await status(IDS.live), await status(IDS.cancelAfter), await status(ACME_ID)]).toEqual(['done', 'cancelled', 'done']);
    });
  });
}

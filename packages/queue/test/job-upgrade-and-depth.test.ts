// R21: giving an existing system job an owner (an upgrade) must not double it.
// R22: `maxDepth` is counted per organization at a cost that does not grow with any other organization's backlog
// (measured before: 40 pages read for an organization with 0 jobs). Today the count is the store's own statement, bounded by
// the limit (`LIMIT maxDepth + 1`, CHANGELOG: "`maxDepth` counts the organization's LIVE jobs"), so the cost is the statements an
// enqueue sends, counted on the SQLite connection; whether the other organization's rows are counted is asserted by the outcomes.
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, purgeOrganization, user, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, createWorker, moveJob, QueueDepthExceededError } from '../src/index.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';
import { upgraded018 } from '../../durable/test/store-seed-dist.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

/** A 0.18 database holding `ids` as system jobs (the published 0.18 queue wrote them), upgraded and served by today's store. */
async function upgradedWithJobs(ids: Array<{ id: string; type?: string; payload?: unknown }>): Promise<Storage> {
  const { storage } = await upgraded018(async (_j, st) => {
    const q = await legacy018().then((o) => o.load('queue'));
    for (const j of ids) await q.enqueue((st as any).work, j.type ?? 'report', j.payload ?? 1, { id: j.id });
  });
  return storage as unknown as Storage;
}

describe('moving a pre-upgrade job to its owner', () => {
  it('the post-upgrade enqueue finds the moved job: one job, run once, as the owner', async () => {
    const storage = await upgradedWithJobs([{ id: 'weekly-report' }]); // what the published 0.18 queue wrote, then upgraded
    const work = storage.work!;
    expect((await listJobs(work)).map((j) => j.id), 'the 0.18 job exists after the upgrade').toEqual(['weekly-report']);
    const moved = await moveJob(work, 'weekly-report', { orgId: 'acme' });
    expect(moved, 'the job was found and moved').toBe('~o~acme::weekly-report');
    const after = await enqueue(work, 'report', 1, { id: 'weekly-report', orgId: 'acme' });
    expect(after).toBe(moved);
    const ran: unknown[] = [];
    await createWorker(storage, { report: async (_p, ctx) => { ran.push([ctx.jobId, ctx.orgId]); } }).drain();
    expect(ran).toEqual([[moved, 'acme']]);
    const byId = Object.fromEntries((await listJobs(work)).map((j) => [j.id, j.status]));
    // CHANGELOG: "`JobStatus.status` also reads `running` ... and `moved` (`moveJob` gave the system job to an owner)".
    expect(byId).toEqual({ 'weekly-report': 'moved', [moved!]: 'done' });
  });

  it('a job that had already finished stays finished under its owner — it does not run again', async () => {
    const storage = await upgradedWithJobs([{ id: 'weekly-report' }]);
    const work = storage.work!;
    let runs = 0;
    await createWorker(storage, { report: async () => { runs++; } }).drain();
    expect(runs, 'the job ran once before it was moved').toBe(1);
    const moved = await moveJob(work, 'weekly-report', { caller: user('ayse', 'acme') });
    expect(moved, 'the finished job was found and moved').not.toBeNull();
    expect(await enqueue(work, 'report', 1, { id: 'weekly-report', caller: user('ayse', 'acme') })).toBe(moved);
    await createWorker(storage, { report: async () => { runs++; } }).drain();
    expect(runs).toBe(1);
  });

  it('refuses an owned job, an ownerless target, and answers null for no such job', async () => {
    const storage = await upgradedWithJobs([{ id: 'old', type: 'r' }]);
    const work = storage.work!;
    const owned = await enqueue(work, 'r', 1, { id: 'x', orgId: 'acme' });
    await expect(moveJob(work, owned, { orgId: 'globex' })).rejects.toThrow(/already has an owner/);
    expect((await listJobs(work)).map((j) => j.id), 'the old job is there to be refused a target').toContain('old');
    await expect(moveJob(work, 'old', {})).rejects.toThrow(/needs an owner/);
    expect(await moveJob(work, 'missing', { orgId: 'acme' })).toBeNull();
  });
});

/** Every statement and transaction control the SQLite connection receives while `fn` runs (the store's cost, `node:sqlite` is shared by every copy of the store). */
async function statementsWhile(fn: () => Promise<unknown>): Promise<string[]> {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const seen: string[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.prepare = function (this: unknown, sql: string) { seen.push(sql); return (prepare as any).call(this, sql); } as never;
  DatabaseSync.prototype.exec = function (this: unknown, sql: string) { seen.push(sql); return (exec as any).call(this, sql); } as never;
  try { await fn(); } finally { DatabaseSync.prototype.prepare = prepare; DatabaseSync.prototype.exec = exec; }
  return seen;
}

describe('maxDepth reads only the caller\'s own organization', () => {
  const dirs: string[] = [];
  const stores: SqliteStorage[] = [];
  afterEach(async () => {
    for (const s of stores.splice(0)) await s.close().catch(() => undefined);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  /** A SQLite store in which organization `globex` has `n` jobs queued. */
  async function withBacklog(n: number): Promise<SqliteStorage> {
    const dir = mkdtempSync(join(tmpdir(), 'depth-'));
    dirs.push(dir);
    const s = new SqliteStorage(join(dir, 'q.db'));
    stores.push(s);
    for (let i = 0; i < n; i++) await enqueue(s.work!, 'r', i, { orgId: 'globex' });
    return s;
  }

  it('an organization with no jobs pays what it paid next to a small backlog, whatever another organization has queued', async () => {
    const cost: string[][] = [];
    for (const n of [5, 300]) {
      const s = await withBacklog(n);
      cost.push(await statementsWhile(async () => { await enqueue(s.work!, 'r', 0, { orgId: 'acme', maxDepth: 5 }); }));
      expect((await listJobs(s.work!)).filter((j) => j.orgId === 'acme'), 'acme was admitted, past globex\'s backlog').toHaveLength(1);
    }
    expect(cost[0]!.length, 'the enqueue sent statements').toBeGreaterThan(0);
    expect(cost[1]!.length).toBe(cost[0]!.length);
  });

  it('an organization over its own limit is refused after the same statements whether it has 5 jobs or 300', async () => {
    const cost: string[][] = [];
    for (const n of [5, 300]) {
      const s = await withBacklog(n);
      cost.push(await statementsWhile(async () => {
        await expect(enqueue(s.work!, 'r', 0, { orgId: 'globex', maxDepth: 5 })).rejects.toBeInstanceOf(QueueDepthExceededError);
      }));
    }
    expect(cost[0]!.length, 'the refused enqueue sent statements').toBeGreaterThan(0);
    expect(cost[1]!.length).toBe(cost[0]!.length);
  });

  it('system jobs are counted apart from every organization, and a repeat id is not counted twice', async () => {
    const work = new InMemoryStorage().work!;
    for (let i = 0; i < 3; i++) await enqueue(work, 'r', i, { orgId: 'acme' });
    await enqueue(work, 'r', 0, { id: 'n1', maxDepth: 2 });
    await enqueue(work, 'r', 0, { id: 'n1', maxDepth: 2 }); // idempotent: still one
    await enqueue(work, 'r', 0, { id: 'n2', maxDepth: 2 });
    await expect(enqueue(work, 'r', 0, { id: 'n3', maxDepth: 2 })).rejects.toBeInstanceOf(QueueDepthExceededError);
  });

  it('the depth index goes with the organization when it is purged', async () => {
    const storage = new InMemoryStorage();
    const work = storage.work!;
    for (let i = 0; i < 3; i++) await enqueue(work, 'r', i, { orgId: 'acme' });
    await expect(enqueue(work, 'r', 0, { orgId: 'acme', maxDepth: 3 }), 'the three live jobs fill the limit').rejects.toBeInstanceOf(QueueDepthExceededError);
    await purgeOrganization(storage, 'acme');
    await expect(enqueue(work, 'r', 0, { orgId: 'acme', maxDepth: 3 })).resolves.toBeTruthy();
  });
});

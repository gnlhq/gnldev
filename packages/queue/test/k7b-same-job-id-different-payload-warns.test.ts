// K-7b ruling B11 at the queue: a second `enqueue` with the same job id and a DIFFERENT payload keeps today's
// behaviour (the first job wins and runs once) and gives the K-7b warning (what / why / how to fix / example, no
// payload content) — once per job id per process (B2). The same payload again: no warning. A job stored before
// this change (no fingerprint) never warns. The payload's fingerprint rides on the write that creates the job:
// no extra write at enqueue.
//
// Measured on the base (2cf7b992, `.impl/t-k7b2-probe-today.log`): `enqueue` with an existing id returns the same
// id, the handler sees the FIRST payload only, a re-enqueue after the job finished runs nothing — and nothing is
// said at all. The stored record is `{ type, payload, [owner] }`: today the base is built by the real 0.18 queue package and upgraded
// (a job the published 0.18 queue wrote carries no payload fingerprint: CHANGELOG, a job stored before it has none).
//
// Caller-chosen job ids, and where each is covered: `enqueue(work, type, payload, { id })` (here),
// `enqueueMany(work, [{ …, options: { id } }])` (here), a handler's `ctx.enqueue(type, payload, { id })` (here),
// the Telegram/Slack channels (id from the platform's message id; listed in k7b-testler.md, not tested), the
// scheduler (creates no queue jobs: it fires workflow runs), REST/Studio (no enqueue route; `POST /jobs/:id/retry`
// re-delivers an existing job with its own payload). `retryJob` keeps the job's own payload (no new content).
//
// "Content" is the job's type and payload together (B15). `enqueueMany` carrying one id twice with different
// content warns once, the first entry wins (B20). No MySQL/Mongo rows: the warning does not depend on the store (B19).
// Postgres runs when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, afterEach, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { InMemoryStorage, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue, enqueueMany, createWorker } from '../src/index.js';
import { captureWarnings, expectWarningFor, PLACES, type Captured } from '../../durable/test/k7b2/warnings.js';
import { countPgStatements } from '../../durable/test/k7b2/cost.js';
import { countStoreStatements } from './fixtures/store-counts.js';
import { upgraded018 } from '../../durable/test/store-seed-dist.js';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { BASE_PAYLOAD } from './k7b/make-base-queue.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';

const here = dirname(fileURLToPath(import.meta.url));
const fromDurable = createRequire(join(here, '..', '..', 'durable', 'package.json'));
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => unknown> = [];
const dirs: string[] = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const end of ends.splice(0).reverse()) await end(); });
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function pgDatabase(): Promise<string> {
  const pg = fromDurable('pg');
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `k7b_q_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  ends.push(async () => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  const u = new URL(PG_URL!); u.pathname = `/${name}`;
  return u.toString();
}
const closing = <S extends Storage>(s: S): S => { ends.push(async () => { await (s as any).close?.().catch(() => {}); }); return s; };

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['Sqlite', async () => closing(new SqliteStorage(':memory:') as unknown as Storage)],
];
if (PG_URL) STORES.push(['Postgres (real)', async () => { const url = await pgDatabase(); return closing(new PostgresStorage({ connectionString: url }) as unknown as Storage); }]);

const A = { amount: 100, note: 'K7B-Q-NOTE-A-4401' };
const B = { amount: 999, note: 'K7B-Q-NOTE-B-4401' };
const C = { amount: 5, note: 'K7B-Q-NOTE-C-4401' };
const CONTENTS = [A.note, B.note, C.note];
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function worker(s: Storage) {
  const seen: unknown[] = [];
  const wk = createWorker(s, { pay: async (p: unknown) => { seen.push(p); } } as never, { retryDelayMs: 0 } as never);
  ends.push(async () => { await (wk as any).close?.().catch(() => {}); });
  return { seen, wk };
}

describe.each(STORES)('K-7b B11: queue, same job id, different payload — %s', (_name, make) => {
  it('enqueue: the first job wins and runs once with its payload, and ONE K-7b warning names the job id', async () => {
    const s = await make(); const id = `job-${unique()}`;
    expect(await enqueue(s.work!, 'pay', A, { id })).toBe(id);
    expect(w.about(id)).toEqual([]);
    expect(await enqueue(s.work!, 'pay', B, { id }), 'UNCHANGED: the same job id is returned').toBe(id);
    const { seen, wk } = worker(s);
    await wk.runOnce(); await wk.runOnce();
    expect(seen, 'UNCHANGED: one job, the first payload').toEqual([A]);
    const said = w.about(id);
    expect(said.length, `the different payload was not warned about (seen: ${JSON.stringify(w.all).slice(0, 300)})`).toBe(1);
    expectWarningFor(PLACES.queue, said[0]!, id, CONTENTS, w.warned);
  });

  it('ONCE PER JOB ID PER PROCESS: B, C, B after A — one warning; another job id gets its own', async () => {
    const s = await make(); const id = `job-once-${unique()}`; const id2 = `job-once2-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id });
    for (const p of [B, C, B]) await enqueue(s.work!, 'pay', p, { id });
    expect(w.about(id).length, `one warning per job id, not per enqueue (seen: ${JSON.stringify(w.about(id))})`).toBe(1);
    await enqueue(s.work!, 'pay', A, { id: id2 });
    await enqueue(s.work!, 'pay', C, { id: id2 });
    expect(w.about(id2).length).toBe(1);
    expect(w.about(id).length).toBe(1);
  });

  it('after the job ran: a re-enqueue with another payload runs nothing and warns once', async () => {
    const s = await make(); const id = `job-done-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id });
    const { seen, wk } = worker(s);
    await wk.runOnce();
    await enqueue(s.work!, 'pay', B, { id });
    await wk.runOnce();
    expect(seen).toEqual([A]);
    expect(w.about(id).length).toBe(1);
    expectWarningFor(PLACES.queue, w.about(id)[0]!, id, CONTENTS);
  });

  it('enqueueMany after enqueue: same id, other payload — the first wins, one warning', async () => {
    const s = await make(); const id = `job-many-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id });
    await enqueueMany(s.work!, [{ type: 'pay', payload: B, options: { id } }, { type: 'pay', payload: C, options: { id: `${id}-other` } }]);
    const { seen, wk } = worker(s);
    await wk.runOnce(); await wk.runOnce(); await wk.runOnce();
    expect(seen).toEqual(expect.arrayContaining([A, C]));
    expect(seen).not.toContainEqual(B);
    expect(w.about(id).filter((m) => !m.includes(`${id}-other`)).length).toBe(1);
  });

  it("a handler's ctx.enqueue: a follow-up job under an id that already holds another payload — one warning", async () => {
    const s = await make(); const id = `job-follow-${unique()}`;
    await enqueue(s.work!, 'note', A, { id });
    const seen: unknown[] = [];
    const wk = createWorker(s, {
      start: async (_p: unknown, ctx: any) => { await ctx.enqueue('note', B, { id }); },
      note: async (p: unknown) => { seen.push(p); },
    } as never, { retryDelayMs: 0 } as never);
    ends.push(async () => { await (wk as any).close?.().catch(() => {}); });
    await enqueue(s.work!, 'start', {}, { id: `start-${id}` });
    for (let i = 0; i < 3; i++) await wk.runOnce();
    expect(seen).toEqual([A]);
    expect(w.about(id).length, 'the follow-up with a different payload was not warned about').toBe(1);
  });

  it('B15: the same id and payload with ANOTHER type — the first job (its type) wins and runs once, one warning', async () => {
    const s = await make(); const id = `job-type-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id });
    await enqueue(s.work!, 'refund', A, { id });
    const ran: string[] = [];
    const wk = createWorker(s, { pay: async () => { ran.push('pay'); }, refund: async () => { ran.push('refund'); } } as never, { retryDelayMs: 0 } as never);
    ends.push(async () => { await (wk as any).close?.().catch(() => {}); });
    await wk.runOnce(); await wk.runOnce();
    expect(ran, 'UNCHANGED: the first type runs').toEqual(['pay']);
    const said = w.about(id);
    expect(said.length, 'B15: another type under the same id is other content').toBe(1);
    expectWarningFor(PLACES.queue, said[0]!, id, CONTENTS, w.warned);
  });

  it('B20: one enqueueMany carrying the same id twice with different content — the first entry wins, one warning', async () => {
    const s = await make(); const id = `job-many-twice-${unique()}`;
    await enqueueMany(s.work!, [{ type: 'pay', payload: A, options: { id } }, { type: 'pay', payload: B, options: { id } }]);
    const { seen, wk } = worker(s);
    await wk.runOnce(); await wk.runOnce();
    expect(seen, 'the first entry wins').toEqual([A]);
    expect(w.about(id).length, 'B20: the repeated id inside one call is warned about once').toBe(1);
  });

  it('SIBLING: enqueueMany carrying the same id twice with the SAME content — no warning', async () => {
    const s = await make(); const id = `job-many-same-${unique()}`;
    await enqueueMany(s.work!, [{ type: 'pay', payload: A, options: { id } }, { type: 'pay', payload: { note: A.note, amount: A.amount }, options: { id } }]);
    expect(w.k7b()).toEqual([]);
  });

  it('SIBLING: the same payload again (keys in another order) — no warning', async () => {
    const s = await make(); const id = `job-same-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id });
    await enqueue(s.work!, 'pay', { note: A.note, amount: A.amount }, { id });
    expect(w.k7b()).toEqual([]);
  });

  it('SIBLING: the same job id under ANOTHER owner is another job — it runs, no warning', async () => {
    const s = await make(); const id = `job-owner-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id, resourceId: 'u-ayse' });
    await enqueue(s.work!, 'pay', B, { id, resourceId: 'u-mehmet' });
    const { seen, wk } = worker(s);
    await wk.runOnce(); await wk.runOnce();
    expect(seen).toEqual(expect.arrayContaining([A, B]));
    expect(w.k7b()).toEqual([]);
  });
});

// ── jobs stored before this change ─────────────────────────────────────────────────────────────────────────
const BASE_STORES: Array<[string, () => Promise<Storage>]> = [
  ['Sqlite (a 0.18 database made by the real 0.18 queue, upgraded)', async () => {
    // What k7b/make-base-queue.ts wrote: `base-job-done` (ran once), then `base-job-waiting` and the owned `base-owned` (not yet run).
    const { storage } = await upgraded018(async (_j, st) => {
      const q = await legacy018().then((o) => o.load('queue'));
      await q.enqueue((st as any).work, 'pay', BASE_PAYLOAD, { id: 'base-job-done' });
      const old = q.createWorker(st, { pay: async () => undefined }, { retryDelayMs: 0 });
      try { await old.runOnce(); } finally { await old.close?.(); }
      await q.enqueue((st as any).work, 'pay', BASE_PAYLOAD, { id: 'base-job-waiting' });
      await q.enqueue((st as any).work, 'pay', BASE_PAYLOAD, { id: 'base-owned', resourceId: 'u-ayse' });
    });
    return closing(storage as unknown as Storage);
  }],
];

describe.each(BASE_STORES)('K-7b B11: jobs stored before the change never warn — %s', (_name, make) => {
  it('a waiting job, a done job and an owned job (no fingerprint): another payload — the old job stands, no warning', async () => {
    const s = await make();
    const before = Object.fromEntries((await listJobs(s.work!)).map((j) => [j.id, j.status]));
    expect(before, 'the three 0.18 jobs are there, one finished').toMatchObject({ 'base-job-done': 'done', 'base-job-waiting': 'pending' });
    expect(Object.keys(before)).toHaveLength(3);
    for (const [id, opts] of [['base-job-waiting', {}], ['base-job-done', {}], ['base-owned', { resourceId: 'u-ayse' }]] as const) {
      await enqueue(s.work!, 'pay', { amount: 1, note: 'K7B-OTHER' }, { id, ...opts });
      await enqueue(s.work!, 'pay', BASE_PAYLOAD, { id, ...opts });
      await enqueue(s.work!, 'pay', { amount: 1, note: 'K7B-OTHER' }, { id, ...opts });
    }
    const { seen, wk } = worker(s);
    for (let i = 0; i < 4; i++) await wk.runOnce();
    expect(seen, 'UNCHANGED: the waiting and the owned job run once each with their stored payload; the done job not again').toEqual([BASE_PAYLOAD, BASE_PAYLOAD]);
    expect(w.k7b(), 'a job with no fingerprint cannot be said to differ, and a later payload is not made its fingerprint').toEqual([]);
  });
});

// ── a fresh process: the fingerprint is the store's (B11), the memory of "already warned" is the process's (B2) ─
type Out = { id?: string; warnings: string[]; error?: string };
function proc(env: Record<string, string>): Promise<Out> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(here, 'k7b', 'enqueue-proc.ts')], { env: { ...process.env, ...env }, cwd: join(here, '..') });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += String(d); }); c.stderr.on('data', (d) => { err += String(d); });
    c.on('error', reject);
    c.on('exit', (code) => {
      const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
      if (code !== 0 || !last) return reject(new Error(`child exited ${code}: ${err.slice(-600)}`));
      resolve(JSON.parse(last) as Out);
    });
  });
}
const PROC_STORES: Array<[string, () => Promise<{ STORE: string; URL: string }>]> = [
  ['Sqlite (file)', async () => { const dir = mkdtempSync(join(tmpdir(), 'k7b-q-proc-')); dirs.push(dir); return { STORE: 'sqlite', URL: join(dir, 'q.db') }; }],
];
if (PG_URL) PROC_STORES.push(['Postgres (real)', async () => ({ STORE: 'postgres', URL: await pgDatabase() })]);

describe.each(PROC_STORES)('K-7b B11/B2 across processes — %s', (_name, make) => {
  it('process 2 meets a different payload for process 1\'s job: one warning; process 3 again: one warning (nothing persisted); same payload: none', async () => {
    const where = await make(); const id = `job-proc-${unique()}`;
    expect((await proc({ ...where, JOB_ID: id, PAYLOAD: JSON.stringify(A) })).warnings).toEqual([]);
    expect((await proc({ ...where, JOB_ID: id, PAYLOAD: JSON.stringify({ note: A.note, amount: A.amount }) })).warnings, 'same payload in a fresh process').toEqual([]);
    const p2 = await proc({ ...where, JOB_ID: id, PAYLOAD: JSON.stringify(B) });
    expect(p2.warnings.length, `a fresh process did not warn (${JSON.stringify(p2)})`).toBe(1);
    expectWarningFor(PLACES.queue, p2.warnings[0]!, id, CONTENTS);
    const p3 = await proc({ ...where, JOB_ID: id, PAYLOAD: JSON.stringify(B) });
    expect(p3.warnings.length, 'B2: once per process, held in memory only — a new process warns once more').toBe(1);
  }, 120_000);
});

// ── bounded memory (B2) ───────────────────────────────────────────────────────────────────────────────────
describe('K-7b B2/B17: "once per identity" is one bounded set; when full the oldest are forgotten, a new identity is still warned', () => {
  it('after 20 000 job ids were warned about, a new job id is still warned about once', async () => {
    const s = new InMemoryStorage();
    const N = 20_000;
    for (let i = 0; i < N; i++) { await enqueue(s.work!, 'pay', { i }, { id: `bulk-${i}` }); await enqueue(s.work!, 'pay', { i: -1 }, { id: `bulk-${i}` }); }
    w.clear();
    const id = `after-bulk-${unique()}`;
    await enqueue(s.work!, 'pay', A, { id });
    await enqueue(s.work!, 'pay', B, { id });
    await enqueue(s.work!, 'pay', C, { id });
    expect(w.about(id).length, 'a full memory must forget old ids, not stop warning').toBe(1);
  }, 120_000);
});

// ── cost (B11, B16, B28) ──────────────────────────────────────────────────────────────────────────────────
// B28: a warning must not tax the healthy path. The write that creates the job reports whether the id was already there (and its
// kind and fingerprint), so the comparison needs NO read of its own. In the store's units (SQL statements: SELECT = read, INSERT/UPDATE/DELETE
// and BEGIN/COMMIT = write — the same convention as the Postgres counter), measured on today's store:
//   generated id vs caller id, fresh — the same writes, one read more for the caller id: the deleted-id fence (`refuseUnbornRun`),
//                       which a caller-chosen id already paid on Postgres in the base (reads 0 -> 1);
//   caller id, repeated — a repeat with OTHER content costs exactly what a repeat with the SAME content costs (the warning adds no read),
//                       and no more than a fresh id;
//   enqueueMany       — each id a batch adds costs no more than a single fresh enqueue (the batch of MANY against a batch of one);
//                       a batch with REPEATED existing ids costs no more than the fresh batch.
type C = { reads: number; writes: number };
type Case = 'generated' | 'caller-fresh' | 'caller-repeat' | 'caller-repeat-same' | 'many-one' | 'many-fresh' | 'many-repeat';
const MANY = 20; const REPEATED = 5;
describe.each(STORES)('K-7b B28: enqueue cost — %s', (name, make) => {
  async function measured() {
    const s = await make();
    const isPg = name.startsWith('Postgres');
    const pg = isPg ? fromDurable('pg') : undefined;
    const counter = isPg ? undefined : await countStoreStatements(s);
    ends.push(async () => { counter?.stop(); });
    const measure = async (fn: () => Promise<unknown>): Promise<C> => {
      if (isPg) { const c = countPgStatements(pg); try { await fn(); } finally { c.stop(); } return { reads: c.reads, writes: c.writes }; }
      counter!.reset(); await fn(); return { reads: counter!.reads, writes: counter!.writes + counter!.tx };
    };
    const work = s.work!;
    await enqueue(work, 'pay', { warm: 1 }, { id: `warm-${unique()}` });
    await enqueue(work, 'pay', { warm: 2 }, { resourceId: 'u-warm' });
    await enqueueMany(work, [{ type: 'pay', payload: { warm: 3 }, options: { id: `warm-m-${unique()}` } }]);
    const id = `job-cost-${unique()}`;
    const tag = unique();
    const fresh = Array.from({ length: MANY }, (_, i) => ({ type: 'pay', payload: { i }, options: { id: `mf-${tag}-${i}` } }));
    const got: Record<Case, C> = {
      generated: await measure(() => enqueue(work, 'pay', A, {})),
      'caller-fresh': await measure(() => enqueue(work, 'pay', A, { id })),
      'caller-repeat': await measure(() => enqueue(work, 'pay', B, { id })),
      'caller-repeat-same': await measure(() => enqueue(work, 'pay', A, { id })),
      'many-one': await measure(() => enqueueMany(work, [{ type: 'pay', payload: { one: 1 }, options: { id: `m1-${tag}` } }])),
      'many-fresh': await measure(() => enqueueMany(work, fresh)),
      // REPEATED of the MANY ids already exist (with other content), the rest are new.
      'many-repeat': await measure(() => enqueueMany(work, Array.from({ length: MANY }, (_, i) => (i < REPEATED
        ? { type: 'pay', payload: { i, other: true }, options: { id: `mf-${tag}-${i}` } }
        : { type: 'pay', payload: { i }, options: { id: `mr-${tag}-${i}` } })))),
    };
    w.restore();
    process.stdout.write(`K7B-QCOST ${JSON.stringify({ store: name, ...got })}\n`);
    return got;
  }

  it('a generated id and a FRESH caller id cost the same writes; the caller id pays one read more, the deleted-id fence, and no comparison read', async () => {
    const got = await measured();
    expect(got.generated.writes, 'the generated id wrote something').toBeGreaterThan(0);
    expect(got['caller-fresh'].writes, `${name}: writes of a fresh caller id`).toBe(got.generated.writes);
    expect(got['caller-fresh'].reads, `${name}: reads of a fresh caller id (generated ${got.generated.reads} + the fence)`).toBe(got.generated.reads + 1);
  });

  it('a REPEATED caller id: other content costs exactly what the same content costs, and no more than a fresh id', async () => {
    const got = await measured();
    expect(got['caller-repeat'], `${name}: a repeat with other content costs what a repeat with the same content costs (the warning reads nothing)`).toEqual(got['caller-repeat-same']);
    expect(got['caller-repeat'].reads, `${name}: reads of a repeat`).toBeLessThanOrEqual(got['caller-fresh'].reads);
    expect(got['caller-repeat'].writes, `${name}: writes of a repeat`).toBeLessThanOrEqual(got['caller-fresh'].writes);
  });

  it(`enqueueMany: each of ${MANY} fresh caller ids adds at most a single enqueue's cost to a batch of one; a batch with ${REPEATED} existing ids costs no more than the fresh batch`, async () => {
    const got = await measured();
    expect(got['many-fresh'].reads - got['many-one'].reads, `${name} many-fresh: reads the other ${MANY - 1} ids add`).toBeLessThanOrEqual((MANY - 1) * got['caller-fresh'].reads);
    expect(got['many-fresh'].writes - got['many-one'].writes, `${name} many-fresh: writes the other ${MANY - 1} ids add`).toBeLessThanOrEqual((MANY - 1) * got['caller-fresh'].writes);
    expect(got['many-repeat'].reads, `${name} many-repeat: reads (the fresh batch ${got['many-fresh'].reads})`).toBeLessThanOrEqual(got['many-fresh'].reads);
    expect(got['many-repeat'].writes, `${name} many-repeat: writes (the fresh batch ${got['many-fresh'].writes})`).toBeLessThanOrEqual(got['many-fresh'].writes);
  });
});

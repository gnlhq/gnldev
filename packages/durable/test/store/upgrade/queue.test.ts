// THE UPGRADE OF THE QUEUE (plan A15, "A15e" item 2; the owner's test policy: one test per record SHAPE): a 0.18 store
// whose jobs were written through the PUBLISHED 0.18 `@gnldev/queue` (enqueue, a worker's endings, cancel, move, retry) on
// the published 0.18 SqliteStorage, upgraded by the new module, read back through the new store's reads (`getJob`, `listJobs`)
// and compared with 0.18's own `getJob`/`listJobs` on the same file; the lane rows and a live job's run. Then a kill at
// every statement of `legacy-jobs` resumes to the same rows. SQLite; the other engines run these on the servers.
import { describe, expect, it } from 'vitest';
import { legacy018 } from '../../legacy-018.js';
import { stampFormat } from '../../../src/format.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const FUTURE = Date.UTC(2099, 0, 1);
const ids: Record<string, string> = {};

const world = () => write018(async (j, st) => {
  const { cancelJob, createWorker, enqueue, moveJob, retryJob } = await legacy018().then((o) => o.load('queue'));
  const s = st as any;
  // A system job (no organization), done by a worker.
  ids.done = await enqueue(s.work, 'ping', { n: 1 }, { id: 'sys-done' });
  await createWorker(s, { ping: async () => 'ok' }, { maxAttempts: 1 }).drain();
  // Then, in the system lane: a job whose handler fails at its only attempt (a dead letter with its error), one cancelled,
  // one due later (its `runAt`), one live and due, enqueued in this order.
  ids.failed = await enqueue(s.work, 'boom', { n: 2 }, { id: 'sys-fail' });
  await createWorker(s, { boom: async () => { throw new Error('it broke'); } }, { maxAttempts: 1 }).drain();
  ids.cancelled = await enqueue(s.work, 'never', { n: 3 }, { id: 'sys-cancel' });
  await cancelJob(s.work, ids.cancelled);
  ids.later = await enqueue(s.work, 'later', { n: 4 }, { id: 'sys-later', runAt: FUTURE });
  ids.live = await enqueue(s.work, 'live', { when: 'now' }, { id: 'sys-live' });
  // An organization's lane: a person's job (her run's row exists: the run is held), a staff job, a moved job and its copy,
  // a retried dead letter.
  await j.put('org:acme:job:placeholder:input', stampFormat({ prompt: 'p' })); // an unrelated run of the organization
  ids.alice = await enqueue(s.work, 'mail', { to: 'alice' }, { orgId: 'acme', resourceId: 'alice', id: 'a-1' });
  await j.put(`org:acme:job:${ids.alice}:input`, stampFormat({ prompt: 'p', resourceId: 'alice' }));
  ids.staff = await enqueue(s.work, 'mail', { to: 'ops' }, { orgId: 'acme', caller: { kind: 'staff', orgId: 'acme' } as never, id: 's-1' });
  ids.moveSrc = await enqueue(s.work, 'mail', { to: 'bob' }, { id: 'm-1' });
  ids.moveDst = (await moveJob(s.work, ids.moveSrc, { orgId: 'acme', resourceId: 'bob' }))!;
  // The system dead letter retried (a new job continuing its run).
  ids.retried = (await retryJob(s.work, ids.failed)) as string;
});

function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}
const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
/** 0.18's own reads (`getJob`/`listJobs` of the published queue) on the 0.18 file, before the upgrade. */
async function today<T>(path: string, f: (st: any, q: Record<string, any>) => Promise<T>): Promise<T> {
  const old = await legacy018();
  const st = new old.SqliteStorage(path);
  try { return await f(st, await old.load('queue')); } finally { await st.close(); }
}

describe('the upgrade from 0.18: the queue (SQLite)', () => {
  it('EVERY JOB SHAPE: getJob reads 0.18\'s status, attempts, notBefore and owner (a moved job reads `moved`, CHANGELOG)', async () => {
    const path = await world();
    const all = Object.values(ids);
    const was = await today(path, async (st, q) => Object.fromEntries(await Promise.all(all.map(async (id) => [id, await q.getJob(st.work, id)] as const))));
    expect(was[ids.done]!.status).toBe('done');
    expect(was[ids.failed]!.status).toBe('failed');
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    for (const id of all) {
      const now = await s.reads.getJob({ id });
      const want = { ...was[id]!, ...(id === ids.moveSrc ? { status: 'moved' } : {}) };
      expect(now, id).toEqual(want);
    }
    expect(detail(report, 'legacy-jobs')).toMatchObject({ lanes: 2, jobs: all.length, unreadable: [] });
  });

  it('THE ORDER: listJobs of each lane in 0.18\'s order, seq 1… per lane, the lane rows (next_seq, next_due_at)', async () => {
    const path = await world();
    const was = await today(path, async (st, q) => ({ sys: (await q.listJobs(st.work, { limit: 100 })).items, acme: (await q.listJobs(st.work, { orgId: 'acme', limit: 100 })).items }));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const sys = (await s.reads.listJobs({ limit: 100 })).items;
    const acme = (await s.reads.listJobs({ orgId: 'acme', limit: 100 })).items;
    expect(sys.map((x) => x.id)).toEqual(was.sys.map((x) => x.id));
    expect(acme.map((x) => x.id)).toEqual(was.acme.map((x) => x.id));
    const lanes = rows(path, `SELECT org_id, next_seq, next_due_at IS NOT NULL AS due FROM gnl_job_lanes ORDER BY org_id`);
    expect(lanes).toEqual([{ org_id: '', next_seq: was.sys.length + 1, due: 1 }, { org_id: 'acme', next_seq: was.acme.length + 1, due: 1 }]);
  });

  it('THE COLUMNS: enqueued_at today\'s ts, run_at and due_at from runAt, order_at the upgrade\'s time for a due job, finished_at on a finished one, last_error, owner_kind, run_id; a live job\'s run held', async () => {
    const path = await world();
    const log = Object.fromEntries(rows(path, `SELECT id, ts FROM gnl_work_log WHERE ns LIKE 'qlane%'`).map((r) => [r.id, r.ts]));
    const before = Date.now();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const job = (id: string) => rows(path, `SELECT org_id, owner_key, job_id, owner_kind, status, run_id, last_error, attempts, enqueued_at, run_at, due_at, order_at, finished_at, backoff_until, payload, payload_fp IS NOT NULL AS fp FROM gnl_jobs WHERE job_id = ?`, id)[0]!;
    expect(job('sys-later')).toMatchObject({ status: 'pending', run_at: FUTURE, due_at: FUTURE, order_at: FUTURE, enqueued_at: log[ids.later], finished_at: null, owner_kind: 'unknown', payload: '{"json":{"n":4}}', fp: 0 }); // the published 0.18 queue wrote no payload fingerprint (CHANGELOG: a job stored before it has none), so none is carried
    expect(job('sys-live').order_at).toBeGreaterThanOrEqual(before);
    expect(job('sys-fail')).toMatchObject({ status: 'failed', last_error: 'it broke', attempts: 1 });
    expect(job('sys-fail').finished_at).toBeGreaterThanOrEqual(before);
    expect(job('a-1')).toMatchObject({ org_id: 'acme', owner_key: 'alice', owner_kind: 'user', run_id: `job:${ids.alice}` });
    expect(job('s-1')).toMatchObject({ org_id: 'acme', owner_key: '', owner_kind: 'staff' });
    expect(rows(path, `SELECT run_id, held_by_owner FROM gnl_runs WHERE org_id = 'acme' ORDER BY run_id`)).toEqual([
      { run_id: 'job:placeholder', held_by_owner: 0 }, { run_id: `job:${ids.alice}`, held_by_owner: 1 },
    ]);
  });

  it('a 0.16 log still holding jobs stops the step before it writes, naming today\'s move', async () => {
    const path = await world();
    const db = new DatabaseSync(path);
    try { db.prepare(`INSERT INTO gnl_work_log (ns, id, payload, ts, seq) VALUES ('qjob', 'old-1', '{"json":{"type":"x","payload":1}}', 1, 1)`).run(); } finally { db.close(); }
    await expect(upgradeFrom018({ store: sqliteOptions(path) })).rejects.toThrow(/'qjob'.*queue\/lanes/);
    expect(rows(path, `SELECT COUNT(*) AS n FROM gnl_jobs`)[0]!.n).toBe(0);
  });

  it('a kill at every statement of legacy-jobs resumes to the same rows', async () => {
    const TABLES = ['jobs', 'job_lanes', 'runs'];
    const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(order_at|finished_at|next_due_at|updated_at|last_activity_at|admitted_at)\\":\d+/g, '').replace(/\\"rev\\":(?:\\")?\d+(?:\\")?/g, '')]));
    const source = await world();
    const clean = cloneFile(source);
    const f0 = faultSeams();
    await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
    const want = strip(checksumOf(clean, TABLES));
    const n = f0.statements.filter((x) => x.operation === 'upgrade.legacy-jobs').length;
    expect(n).toBeGreaterThan(0);
    for (let k = 1; k <= n; k++) {
      const path = cloneFile(source);
      const f = faultSeams([{ operation: 'upgrade.legacy-jobs', statement: k, mode: { kind: 'throw' } }]);
      await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
      await upgradeFrom018({ store: sqliteOptions(path) });
      expect(strip(checksumOf(path, TABLES)), `kill at ${k}`).toEqual(want);
    }
  }, 600_000);
});

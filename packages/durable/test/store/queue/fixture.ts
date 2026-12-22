// The queue domain's test fixture (plan A7). Jobs and batches are written through the store's own operations; the
// passage of time (an expired lease, an aged presence row, an expired batch tombstone) is written straight to the
// rows, the same way on every store.
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import type { EnqueueJobInput, TakeJobAnswer, TakenJob } from '../../../src/store/queue/types.js';
import { withFreshStore, type Leg, type Target } from '../harness.js';
import { countRows, rowOf } from '../admission/fixture.js';

export { countRows, rowOf };
export const O = 'org-q';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** A fresh store with the queue's tables. */
export const withQueue = <T>(leg: Leg, fn: (s: Store, t: Target) => Promise<T>) => withFreshStore(leg, fn, { packages: ['queue'] });

export const enqueue = (s: Store, jobId: string, extra: Partial<EnqueueJobInput> = {}) =>
  s.queue.enqueueJob({ orgId: O, ownerKind: 'staff', jobId, kind: 'mail', payload: { n: jobId }, ...extra });

export const take = (s: Store, extra: Partial<Parameters<Store['queue']['takeJob']>[0]> = {}): Promise<TakeJobAnswer> =>
  s.queue.takeJob({ owner: 'w1', leaseMs: 30_000, ...extra });

export async function taken(s: Store, extra: Partial<Parameters<Store['queue']['takeJob']>[0]> = {}): Promise<TakenJob> {
  const a = await take(s, extra);
  if (!a.job) throw new Error(`nothing taken: ${JSON.stringify({ passed: a.passedLanes, full: a.fullKinds })}`);
  return a.job;
}

export const end = (s: Store, j: TakenJob, ending: Parameters<Store['queue']['endJob']>[0]['ending'], token = j.token) =>
  s.queue.endJob({ orgId: j.orgId, ownerKey: j.ownerKey, jobId: j.jobId, runId: j.runId, kind: j.kind, token, ending });

export const jobRow = (s: Store, jobId: string, orgId = O, ownerKey = '') => rowOf(s, 'jobs', { org_id: orgId, owner_key: ownerKey, job_id: jobId }, {
  status: 'text', attempts: 'int', last_error: 'text', finished_at: 'time', order_at: 'time', due_at: 'time', seq: 'int', backoff_until: 'time', run_at: 'time', run_id: 'text',
});

export const runRow = (s: Store, runId: string, orgId = O) => rowOf(s, 'runs', { org_id: orgId, run_id: runId }, { held_by_owner: 'bool', ended_at: 'time', admitted_at: 'time', outcome: 'text' });

/** Moves a time column of the rows matching `key` back by `ms` (the passage of time). */
export async function ageRows(s: Store, table: string, key: Record<string, string>, col: string, ms: number): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll(table).updateMany(key, [{ $set: { [col]: { $subtract: [`$${col}`, ms] } } }]);
    return;
  }
  const d = e.dialect;
  const ks = Object.keys(key);
  await e.query(`UPDATE ${d.table(table)} SET ${d.id(col)} = ${d.plusMs(d.id(col), String(-ms))} WHERE ${ks.map((c, i) => `${d.id(c)} = $${i + 1}`).join(' AND ') || '1 = 1'}`, Object.values(key));
}

/** The lease of a taken job made expired (its holder stopped renewing). */
export const expireLease = (s: Store, j: TakenJob) => ageRows(s, 'run_holds', { org_id: j.orgId, run_id: j.runId, kind: 'lease' }, 'expires_at', 3_600_000);

/** Sets a time column to now minus `ms` (MongoDB `$$NOW`), for rows matching `key`. */
export async function setAgo(s: Store, table: string, key: Record<string, string>, col: string, ms: number): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll(table).updateMany(key, [{ $set: { [col]: { $subtract: ['$$NOW', ms] } } }]);
    return;
  }
  const d = e.dialect;
  const ks = Object.keys(key);
  await e.query(`UPDATE ${d.table(table)} SET ${d.id(col)} = ${d.plusMs(d.storeNow, String(-ms))} WHERE ${ks.map((c, i) => `${d.id(c)} = $${i + 1}`).join(' AND ') || '1 = 1'}`, Object.values(key));
}

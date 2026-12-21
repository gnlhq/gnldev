// The store behind a queue test's storage, read and moved through its own engine (SQL stores: in-memory, SQLite), for the
// tests that spy on what a worker asks of the store's queue domain, read a job's lease row, or let store time pass.
// (Imported from the built package, the one module instance a queue test's imports share.)
import { scopeOf } from '../../../durable/dist/store-scope.js';
import { engineOf } from '../../../durable/dist/store/port.js';

/** The opened store behind a work handle or storage; its `queue` is the object a worker calls (a spy lands on it). */
export async function storeOf(given: unknown): Promise<any> {
  return (await scopeOf(given, 'queueStoreView')).store;
}
const sqlOf = async (given: unknown): Promise<any> => {
  const e: any = engineOf(await storeOf(given));
  if (e.family !== 'sql') throw new Error('queue-store-view reads SQL stores (in-memory, SQLite)');
  return e;
};

/** Time passes by `ms` for the store: every stored time of the jobs, their lanes and every lease is that much earlier. */
export async function advance(given: unknown, ms: number): Promise<void> {
  const e = await sqlOf(given);
  const d = e.dialect;
  const shift = (col: string) => `${d.id(col)} = ${d.plusMs(d.id(col), String(-ms))}`;
  await e.query(`UPDATE ${d.table('jobs')} SET ${['due_at', 'order_at', 'run_at', 'backoff_until'].map(shift).join(', ')}`, []);
  await e.query(`UPDATE ${d.table('job_lanes')} SET ${shift('next_due_at')}`, []);
  await e.query(`UPDATE ${d.table('run_holds')} SET ${shift('expires_at')} WHERE ${d.id('kind')} = 'lease'`, []);
}

/** The lease row of a job's run (`job:<id>` of the root), or undefined. `expiresAt` is epoch ms of the store's clock. */
export async function leaseOf(given: unknown, runId: string): Promise<{ owner: string; token: string; expiresAt: number } | undefined> {
  const e = await sqlOf(given);
  const d = e.dialect;
  const r = (await e.query(`SELECT ${d.id('owner')}, ${d.id('token')}, ${d.id('expires_at')} FROM ${d.table('run_holds')} WHERE ${d.id('kind')} = 'lease' AND ${d.id('run_id')} = $1`, [runId])).rows[0] as Record<string, unknown> | undefined;
  return r === undefined ? undefined : { owner: String(r.owner), token: String(r.token), expiresAt: Number(r.expires_at) };
}

/** A job's row as the store keeps it (status, attempts, backoff_until), or undefined. */
export async function jobRowOf(given: unknown, jobId: string): Promise<Record<string, unknown> | undefined> {
  const e = await sqlOf(given);
  const d = e.dialect;
  return (await e.query(`SELECT * FROM ${d.table('jobs')} WHERE ${d.id('job_id')} = $1`, [jobId])).rows[0] as Record<string, unknown> | undefined;
}

/** The kinds of the holds a run has now (`lock`, `lease`, …), sorted. */
export async function holdKindsOf(given: unknown, runId: string): Promise<string[]> {
  const e = await sqlOf(given);
  const d = e.dialect;
  const rows = (await e.query(`SELECT ${d.id('kind')} FROM ${d.table('run_holds')} WHERE ${d.id('run_id')} = $1`, [runId])).rows as Array<{ kind: string }>;
  return rows.map((r) => r.kind).sort();
}

/** The upgrade debt notes the packages left on the store (`markUpgradeDue`), by step name, sorted. */
export async function upgradeNotesOf(given: unknown): Promise<string[]> {
  const s = await scopeOf(given, 'upgradeNotesOf');
  return (await s.store.reads.readUpgradeNotes({ via: s.at.via })).map((n: { step: string }) => n.step).sort();
}

/**
 * The lanes with a due job, in the order the store serves them, `(next_due_at, org_id)` (the organization-less lane is `''`
 * and reads back as undefined). SQL stores are read through the engine, Mongo through its `job_lanes` collection; any other
 * family is an error, not an empty answer.
 */
export async function laneOrderOf(given: unknown): Promise<Array<string | undefined>> {
  const e: any = engineOf(await storeOf(given));
  let orgs: unknown[];
  if (e.family === 'sql') {
    const d = e.dialect;
    orgs = (await e.query(`SELECT ${d.id('org_id')} AS o FROM ${d.table('job_lanes')} WHERE ${d.id('next_due_at')} IS NOT NULL ORDER BY ${d.id('next_due_at')}, ${d.id('org_id')}`, [])).rows.map((r: { o: unknown }) => r.o);
  } else if (e.family === 'mongo') {
    const docs: Array<{ org_id: unknown }> = await e.coll('job_lanes').find({ $and: [{ next_due_at: { $exists: true } }, { next_due_at: { $ne: null } }] }, { sort: { next_due_at: 1, org_id: 1 } }).toArray();
    orgs = docs.map((x) => x.org_id);
  } else throw new Error(`queue-store-view: unknown store family ${String(e.family)}`);
  return orgs.map((o) => (String(o) === '' ? undefined : String(o)));
}

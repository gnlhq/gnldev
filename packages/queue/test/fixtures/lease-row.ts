// What another worker's takeover does to a job's lease, as the store holds it: the `run_holds` row of kind `lease` on the
// job's run (`job:<id>`) names another owner and another token, and belongs to no process of this one. The old tests wrote
// that record into the run journal; the lease is the store's row now. Imported from the built package, the one module
// instance the test's `@gnldev/durable` imports share (as host-rows.ts does). SQL stores only (the engines the server cells run).
import { toJournal, type Storage } from '@gnldev/durable';
import { scopeOf } from '../../../durable/dist/store-scope.js';
import { engineOf } from '../../../durable/dist/store/port.js';

/** Hands the lease of system job `jobId` to another holder, valid for `expiresInMs` on the store's clock; returns how many rows it changed (1). */
export async function takeLeaseRow(storage: Storage, jobId: string, expiresInMs: number): Promise<number> {
  const s = await scopeOf(toJournal(storage.runs), 'takeLeaseRow');
  const e = engineOf(s.store) as any;
  if (e.family !== 'sql') throw new Error('takeLeaseRow: a SQL store is expected');
  const d = e.dialect;
  const r = await e.query(
    `UPDATE ${d.table('run_holds')} SET owner = $3, process_id = NULL, hold_id = NULL, token = $4, expires_at = ${d.plusMs(d.storeNow, String(Math.trunc(expiresInMs)))} `
    + `WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'lease'`,
    ['', `job:${jobId}`, 'other', `not-yours-${Math.random().toString(36).slice(2)}`],
  );
  return r.rowCount ?? 0;
}

/** Whether a lease row of system job `jobId` is there at all (a precondition: the worker holds it). */
export async function leaseRowCount(storage: Storage, jobId: string): Promise<number> {
  const s = await scopeOf(toJournal(storage.runs), 'leaseRowCount');
  const e = engineOf(s.store) as any;
  const d = e.dialect;
  const r = await e.query(`SELECT COUNT(*) AS n FROM ${d.table('run_holds')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'lease'`, ['', `job:${jobId}`]);
  return d.readInt(r.rows[0].n);
}

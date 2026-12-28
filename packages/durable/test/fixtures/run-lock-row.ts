// A run's lock as the store keeps it: its `run_holds` row of kind `lock` (design §4.1; 0.18's `<runId>:lock` record).
// Tests read it here instead of the old journal key. `undefined`: no row (never taken, or released).
import { scopeOf } from '../../src/store-scope.js';
import { displayMillis } from '../../src/store/time.js';
import { engineOf } from '../../src/store/port.js';
import type { SqlEngine } from '../../src/store/sql-dialect/dialect.js';

export interface RunLockRow {
  owner: string;
  token: string;
  processId?: string;
  holdId?: string;
  /** The row's expiry in milliseconds, for display and for "later than" checks only. */
  expiresMs: number;
  acquiredMs: number;
}

export async function runLockRow(journal: unknown, runId: string): Promise<RunLockRow | undefined> {
  const s = await scopeOf(journal, 'runLockRow');
  const r = await s.store.admission.readHold({ ...s.at, runId, kind: 'lock' });
  if (!r) return undefined;
  return {
    owner: r.owner, token: r.token, ...(r.processId !== undefined ? { processId: r.processId } : {}), ...(r.holdId !== undefined ? { holdId: r.holdId } : {}),
    expiresMs: displayMillis(r.expiresAt), acquiredMs: displayMillis(r.acquiredAt),
  };
}

/** The lock's expiry moved `byMs` into the past on its row, as if that much time had gone by (the SQL stores, the in-memory one too). */
export async function ageRunLock(journal: unknown, runId: string, byMs: number): Promise<void> {
  const s = await scopeOf(journal, 'ageRunLock');
  const e = engineOf(s.store);
  if (e.family !== 'sql') throw new Error('ageRunLock: the SQL stores only');
  const d = (e as SqlEngine).dialect;
  await (e as SqlEngine).query(`UPDATE ${d.table('run_holds')} SET expires_at = ${d.plusMs('expires_at', String(-byMs))} WHERE org_id = $1 AND run_id = $2 AND kind = 'lock'`, [s.at.orgId, runId]);
}

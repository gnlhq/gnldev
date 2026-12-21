// A run's lock as the store keeps it: its `run_holds` row of kind `lock` (design §4.1; 0.18's `<runId>:lock` record).
// Tests read it here instead of the old journal key. `undefined`: no row (never taken, or released).
import { scopeOf } from '../../src/store-scope.js';
import { displayMillis } from '../../src/store/time.js';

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

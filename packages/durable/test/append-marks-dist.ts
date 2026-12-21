// A run's append marks (B5-S3: they live on the run's row, `runs.user_append_state` / `produced_append_state`, no longer
// in the journal as `mem-user-appended:<run>` / `mem-appended:<run>`), read and aged through the store's own port and
// engine, the way the store tests seed their rows.
import { memoryScopeOf, scopeOf } from '../dist/store-scope.js';
import { producedHalfKey, userHalfKey } from '../dist/store/messages/types.js';
import { engineOf, type Store } from '../dist/store/port.js';
import type { SqlEngine } from '../dist/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../dist/store/mongo-engine.js';

export type Half = 'user' | 'produced';

/** `none` (never claimed), `pending` (claimed, not finished), `done`; undefined when the run has no row. */
export async function markOf(journal: unknown, runId: string, half: Half): Promise<'none' | 'pending' | 'done' | undefined> {
  const s = await scopeOf(journal, 'markOf');
  return s.store.messages.readAppendState({ ...s.at, runId, half });
}

/** The half's pending claim made `msAgo` older than the store's clock (a claim whose holder died, past the 60 s TTL). */
export async function ageMark(journal: unknown, runId: string, half: Half, msAgo: number, orgId = ''): Promise<void> {
  const s = await scopeOf(journal, 'ageMark');
  await ageMarkOn(s.store, runId, half, msAgo, orgId);
}

/** `ageMark` for a store opened by the store harness. */
export async function ageMarkOn(store: Store, runId: string, half: Half, msAgo: number, orgId = ''): Promise<void> {
  const e = engineOf(store);
  const col = half === 'user' ? 'user_append_at' : 'produced_append_at';
  if (e.family !== 'sql') {
    await (e as MongoEngine).coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { [col]: { $subtract: ['$$NOW', msAgo] } } }]);
    return;
  }
  const sq = e as SqlEngine;
  const d = sq.dialect;
  await sq.query(`UPDATE ${d.table('runs')} SET ${col} = ${d.plusMs(d.storeNow, String(-msAgo))} WHERE org_id = $1 AND run_id = $2 AND ${col} IS NOT NULL`, [orgId, runId]);
}

/**
 * The batch a half of a run wrote to a thread (`message_batches`), undefined when it wrote none: a store-kept memory's
 * "already appended" (its identity commits with its rows, so there is no mark on the run's row to read).
 */
export async function halfBatch(journal: unknown, threadId: string, runId: string, half: Half): Promise<{ seqFrom: number; seqTo: number } | undefined> {
  const s = await memoryScopeOf(journal, 'halfBatch');
  return s.store.messages.readTurnBatch({ ...s.at, threadId, batchKey: half === 'user' ? userHalfKey(runId) : producedHalfKey(runId) });
}

/** A half's mark put back to `pending`, claimed `msAgo` before the store's clock: the state a crash after the append leaves (SQL stores). */
export async function leavePending(journal: unknown, runId: string, half: Half, msAgo: number, orgId = ''): Promise<void> {
  const s = await scopeOf(journal, 'leavePending');
  const e = engineOf(s.store) as SqlEngine;
  const d = e.dialect;
  const [st, at] = half === 'user' ? ['user_append_state', 'user_append_at'] : ['produced_append_state', 'produced_append_at'];
  await e.query(`UPDATE ${d.table('runs')} SET ${st} = 'pending', ${at} = ${d.plusMs(d.storeNow, String(-msAgo))} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
}

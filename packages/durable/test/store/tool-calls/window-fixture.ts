// THE WINDOW'S ROW's test fixture (plan A4 "A4b"). Runs and calls are seeded through the store's own operations;
// written here, the same way on every store, only what no A4 operation writes: a run's removal (A6's writer), the
// legacy `'args'` row of an earlier version's run window (the upgrade's writer), a ROW's stamp moved into the past.
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoBytes, mongoLong, type MongoEngine } from '../../../src/store/mongo-engine.js';
import type { WindowCall, WindowKey, WindowOwner, WindowStamp } from '../../../src/store/tool-calls/window-types.js';
import { payloadTextOrNull } from '../../../src/store/values.js';
import { facts, hash } from './fixture.js';

export * from './fixture.js';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

export const O = 'org-w';
export const ANN: WindowOwner = { kind: 'user', subjectId: 'ann', orgId: 'acme' };
export const BOB: WindowOwner = { kind: 'user', subjectId: 'bob', orgId: null };

export const xrun = (digest = hash(7), toolName = 'charge'): WindowKey => ({ scopeKind: 'org', scopeId: '', toolName, digest });
export const xreq = (root: string, digest = hash(7), toolName = 'charge'): WindowKey => ({ scopeKind: 'request', scopeId: root, toolName, digest });
export const xthr = (thread: string, digest = hash(7), toolName = 'charge'): WindowKey => ({ scopeKind: 'thread', scopeId: thread, toolName, digest });

/** A windowed call of `runId` (its own id `t`). */
export const wcall = (runId: string, epoch: number, t: string, extra: Partial<WindowCall> = {}): WindowCall =>
  ({ ...facts(runId, t), argsHash: hash(7), runId, attemptEpoch: epoch, ...extra });

/** A take of THE ROW (W8), its stamp. */
export async function took(s: Store, call: WindowCall, key: WindowKey, extra: Record<string, unknown> = {}): Promise<WindowStamp> {
  const out = await s.toolCalls.takeWindow({ orgId: O, call, key, owner: ANN, holdId: `h-${call.callId}-${Math.random().toString(36).slice(2, 8)}`, claimTtlMs: 60_000, ...extra });
  if (out.outcome !== 'taken') throw new Error(`the window was not taken: ${JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? String(v) : v))}`);
  return out.stamp;
}

/** THE ROW's renewal stamp moved into the past (a holder that stopped renewing); one ROW of the organization per tool. */
export async function ageWindow(s: Store, orgId: string, toolName: string, byMs: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('call_claims').updateMany({ org_id: orgId, kind: 'idem', tool_name: toolName }, [{ $set: { renewed_at: { $subtract: ['$renewed_at', byMs] } } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('call_claims')} SET renewed_at = ${e.dialect.plusMs('renewed_at', String(-byMs))} WHERE org_id = $1 AND ${e.dialect.id('kind')} = 'idem' AND tool_name = $2`, [orgId, toolName]);
}

/** A run's `runs` row removed while a body runs (the removal's writer is A6's; its other rows are left here). */
export async function dropRun(s: Store, orgId: string, runId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('runs').deleteOne({ org_id: orgId, run_id: runId }); return; }
  await e.query(`DELETE FROM ${e.dialect.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
}

/** A legacy `'args'` row of the run (an earlier version's run window `<run>:tool:args-…`, the upgrade's writer). */
export async function seedArgs(s: Store, orgId: string, runId: string, digest: string, state: string, extra: { result?: unknown; attempt?: number; delegation?: boolean } = {}): Promise<void> {
  const e = sql(s);
  // A call's result is an opaque payload: the payload codec's text (PL132).
  const result = extra.result === undefined ? null : payloadTextOrNull(extra.result);
  if (!e) {
    await mongo(s).coll('tool_calls').insertOne({
      org_id: orgId, call_id: `args-${runId}-${digest}`, run_id: runId, request_root_id: runId, call_address: `${runId}:tool:args-charge-${digest}`, tool_call_id: `args-charge-${digest}`,
      tool_name: 'charge', args_hash: mongoBytes(Buffer.from(digest, 'hex')), dedupe: 'args', state, claim_epoch: mongoLong('e', 0), side_effect: true, delegation: extra.delegation === true,
      seat_state: 'none', started_at: new Date(), window_pointed: false, result, ...(extra.attempt !== undefined ? { attempt: mongoLong('a', extra.attempt) } : {}),
    });
    return;
  }
  const d = e.dialect;
  await e.query(
    `INSERT INTO ${d.table('tool_calls')} (org_id, call_id, run_id, request_root_id, call_address, tool_call_id, tool_name, args_hash, dedupe, state, claim_epoch, side_effect, delegation, seat_state, started_at, window_pointed, result, ${d.id('attempt')}) VALUES ($1, $2, $3, $3, $4, $5, 'charge', $6, 'args', $7, 0, $8, $9, 'none', ${d.storeNow}, $10, $11, $12)`,
    [orgId, `args-${runId}-${digest}`, runId, `${runId}:tool:args-charge-${digest}`, `args-charge-${digest}`, d.bindBytes(Buffer.from(digest, 'hex')), state, d.bindBool(true), d.bindBool(extra.delegation === true), d.bindBool(false),
      result, extra.attempt ?? null],
  );
}

/** The run's counters a windowed call's mirror writes move. */
export async function runRow(s: Store, orgId: string, runId: string) {
  const { rowOf } = await import('./fixture.js');
  return rowOf(s, 'runs', { org_id: orgId, run_id: runId }, { next_ord: 'int', tool_calls: 'int', suspended_count: 'int' });
}

/** A JSON-safe view of a value with bigint versions (for messages). */
export const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x));

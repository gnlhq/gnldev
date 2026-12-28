// The tool-calls domain's test fixture. Runs, threads and calls are seeded through the store's own operations
// (`store.admission.admit`, `store.toolCalls.*`); written here, the same way on every store (the dialect layer's
// statements on SQL, the driver on MongoDB), only what no A4a operation writes yet:
//   - the engine's "concluded dead" mark and a person's "it did not run" on a call's row (A4b's and B5's writers);
//   - `call_claims` rows of a window and their late reports (A4b's writer), for "delete the cross-run window".
import { user } from '../../../src/contract/identity.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoBytes, mongoLong, type MongoEngine } from '../../../src/store/mongo-engine.js';
import type { AdmitRunInput } from '../../../src/store/admission/types.js';
import type { CallFacts, Holder } from '../../../src/store/tool-calls/types.js';

export { countRows, eachLeg, rowOf, runCounts, setRunState, setThreadState, tick } from '../admission/fixture.js';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** An argument digest (16 hex characters) from a small number. */
export const hash = (n: number): string => n.toString(16).padStart(16, '0');

/** A run admitted through the store (the root of its own request unless `requestRootId` is given). */
export async function admitRun(s: Store, orgId: string, runId: string, extra: Partial<AdmitRunInput> = {}): Promise<number> {
  const a = await s.admission.admit({ orgId, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...extra });
  return a.attemptEpoch;
}

/** A call-mode call's facts (`<runId>:tool:<toolCallId>`). */
export function facts(runId: string, toolCallId: string, extra: Partial<CallFacts> = {}): CallFacts {
  return { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'charge', callAddress: `${runId}:tool:${toolCallId}`, argsHash: hash(7), sideEffect: true, subjectId: 'ann', ...extra };
}

/** A claim taken through the store; its holder. */
export async function claimed(s: Store, orgId: string, runId: string, epoch: number, call: CallFacts, ttlMs = 60_000, holdId = `h-${call.callId}-1`): Promise<Holder> {
  const out = await s.toolCalls.takeClaim({ orgId, runId, attemptEpoch: epoch, call, claimTtlMs: ttlMs, holdId });
  if (out.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(out)}`);
  return out.holder;
}

/** The engine's "concluded dead" mark on a call's row (today `concludedDead`, written by `concludeDead`). */
export async function markConcludedDead(s: Store, orgId: string, callId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('tool_calls').updateOne({ org_id: orgId, call_id: callId }, [{ $set: { concluded_dead_at: '$$NOW' } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('tool_calls')} SET concluded_dead_at = ${e.dialect.storeNow} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
}

/** A person's "it did not run" on a running call (today `declaredNotDone`). */
export async function markDeclaredNotDone(s: Store, orgId: string, callId: string): Promise<void> {
  const v = { by: 'pat', at: 1, attempts: 1 };
  const e = sql(s);
  if (!e) { await mongo(s).coll('tool_calls').updateOne({ org_id: orgId, call_id: callId }, { $set: { declared_not_done: v } }); return; }
  await e.query(`UPDATE ${e.dialect.table('tool_calls')} SET declared_not_done = $1 WHERE org_id = $2 AND call_id = $3`, [JSON.stringify(v), orgId, callId]);
}

/** A success recorded outside the engine over a record that planned no side records (today `sideRecordsDue: true`; the 0.18 upgrade's writer). */
export async function markSideRecordsDue(s: Store, orgId: string, callId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('tool_calls').updateOne({ org_id: orgId, call_id: callId }, { $set: { side_records_due: true } }); return; }
  await e.query(`UPDATE ${e.dialect.table('tool_calls')} SET side_records_due = $1 WHERE org_id = $2 AND call_id = $3`, [e.dialect.bindBool(true), orgId, callId]);
}

/** A call's renewal stamp moved into the past (a holder that stopped renewing). */
export async function ageClaim(s: Store, orgId: string, callId: string, byMs: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('tool_calls').updateOne({ org_id: orgId, call_id: callId }, [{ $set: { renewed_at: { $subtract: ['$renewed_at', byMs] } } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('tool_calls')} SET renewed_at = ${e.dialect.plusMs('renewed_at', String(-byMs))} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
}

/** A slot row moved into the past (a holder that died holding it). */
export async function ageSlot(s: Store, orgId: string, root: string, callId: string, byMs: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('request_slots').updateOne({ org_id: orgId, request_root_id: root, holder_call_id: callId }, [{ $set: { expires_at: { $subtract: ['$expires_at', byMs] } } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('request_slots')} SET expires_at = ${e.dialect.plusMs('expires_at', String(-byMs))} WHERE org_id = $1 AND request_root_id = $2 AND holder_call_id = $3`, [orgId, root, callId]);
}

/** A compensation claim moved into the past (an operator that died mid-refund, or a `running` record carried from 0.18). */
export async function ageCompensation(s: Store, orgId: string, callId: string, byMs: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('tool_calls').updateOne({ org_id: orgId, call_id: callId }, [{ $set: { comp_started_at: { $subtract: ['$comp_started_at', byMs] } } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('tool_calls')} SET comp_started_at = ${e.dialect.plusMs('comp_started_at', String(-byMs))} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
}

/**
 * Every `call_claims` row of an organization, its plain columns, in key order (the kill tests' invariant).
 * `rev` is the row's version: any write moves it.
 */
export async function claimRows(s: Store, orgId: string): Promise<Array<Record<string, unknown>>> {
  const cols = ['kind', 'scope_kind', 'scope_id', 'tool_name', 'state', 'holder_call_id', 'nudged', 'committed', 'completed_by_call_id', 'prior_holder_call_id', 'windowed_call', 'rev'];
  const e = sql(s);
  if (!e) {
    const docs = await mongo(s).coll('call_claims').find({ org_id: orgId }).sort({ kind: 1, scope_kind: 1, scope_id: 1, tool_name: 1, key_hash: 1 }).toArray();
    return docs.map((x: Record<string, unknown>) => Object.fromEntries(cols.map((c) => [c, c === 'rev' ? String(x[c]) : x[c] ?? null])));
  }
  const d = e.dialect;
  const r = await e.query(`SELECT ${cols.map((c) => d.id(c)).join(', ')} FROM ${d.table('call_claims')} WHERE org_id = $1 ORDER BY ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash`, [orgId]);
  return r.rows.map((x) => Object.fromEntries(cols.map((c) => [c, c === 'rev' ? String(d.readBigInt(x[c])) : ['nudged', 'committed', 'windowed_call'].includes(c) ? d.readBool(x[c]) : d.readText(x[c])])));
}

/** A run's deletion keeping its call-mode side rows `erased` (Z7, PG1: the holder columns kept; the deleting package's write). */
export async function eraseSides(s: Store, orgId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('call_claims').updateMany({ org_id: orgId, windowed_call: false }, { $set: { state: 'erased', settled_at: null, record_rest: null } }); return; }
  await e.query(`UPDATE ${e.dialect.table('call_claims')} SET state = 'erased', settled_at = NULL, record_rest = NULL WHERE org_id = $1 AND windowed_call = $2`, [orgId, e.dialect.bindBool(false)]);
}

/** Side rows' renewal stamps moved into the past (a holder that stopped renewing). */
export async function ageSide(s: Store, orgId: string, byMs: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('call_claims').updateMany({ org_id: orgId, renewed_at: { $ne: null } }, [{ $set: { renewed_at: { $subtract: ['$renewed_at', byMs] } } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('call_claims')} SET renewed_at = ${e.dialect.plusMs('renewed_at', String(-byMs))} WHERE org_id = $1 AND renewed_at IS NOT NULL`, [orgId]);
}

export type ClaimKind ='idem' | 'dup' | 'xid' | 'sem' | 'declined' | 'dup_nudge' | 'taint_nudge';

/** A `call_claims` row (A4b's writer), every NOT NULL column named; a window's (`idem`) with one late report keyed by it (only a window's claim has them). */
export async function seedClaim(s: Store, orgId: string, kind: ClaimKind, scopeKind: 'request' | 'run' | 'thread' | 'subject' | 'org', scopeId: string, tool: string, key: number): Promise<void> {
  const keyHash = Buffer.alloc(32, key);
  const state = kind === 'idem' ? 'succeeded' : ['dup', 'xid', 'sem'].includes(kind) ? 'succeeded' : kind;
  const owner = kind === 'idem' && scopeKind === 'org' ? null : 'user';
  const windowed = ['dup', 'xid', 'sem'].includes(kind) ? true : null;
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('call_claims').insertOne({
      org_id: orgId, kind, scope_kind: scopeKind, scope_id: scopeId, tool_name: tool, key_hash: mongoBytes(keyHash), state, at: new Date(), committed: true, nudged: false,
      not_started: false, digest_alg: 'hmac-sha256', owner_kind: owner, windowed_call: windowed, rev: mongoLong('rev', 1),
    });
    if (kind === 'idem') await mongo(s).coll('tool_call_late_reports').insertOne({
      org_id: orgId, report_id: `r-${orgId}-${kind}-${scopeKind}-${key}`, outcome: 'succeeded', reported_at: new Date(), claim_kind: kind, scope_kind: scopeKind, scope_id: scopeId,
      claim_tool_name: tool, claim_key_hash: mongoBytes(keyHash),
    });
    return;
  }
  const d = e.dialect;
  await e.query(
    `INSERT INTO ${d.table('call_claims')} (org_id, ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash, state, ${d.id('at')}, ${d.id('committed')}, nudged, not_started, digest_alg, owner_kind, windowed_call, rev) VALUES ($1, $2, $3, $4, $5, $6, $7, ${d.storeNow}, $8, $9, $10, 'hmac-sha256', $11, $12, 1)`,
    [orgId, kind, scopeKind, scopeId, tool, d.bindBytes(keyHash), state, d.bindBool(true), d.bindBool(false), d.bindBool(false), owner, windowed === null ? null : d.bindBool(windowed)],
  );
  if (kind !== 'idem') return;
  await e.query(
    `INSERT INTO ${d.table('tool_call_late_reports')} (org_id, report_id, outcome, reported_at, claim_kind, scope_kind, scope_id, claim_tool_name, claim_key_hash) VALUES ($1, $2, 'succeeded', ${d.storeNow}, $3, $4, $5, $6, $7)`,
    [orgId, `r-${orgId}-${kind}-${scopeKind}-${key}`, kind, scopeKind, scopeId, tool, d.bindBytes(keyHash)],
  );
}

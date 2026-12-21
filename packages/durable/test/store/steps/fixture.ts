// The steps domain's test fixture. Runs and calls are seeded through the store's own operations (`store.admission.admit`,
// `store.toolCalls.*`, `store.steps.*`); written here, the same way on every store (the dialect layer's statements on
// SQL, the driver on MongoDB), only what no A5a operation writes yet:
//   - an executor's record on the run's row (a start: `exec_status = 'running'` and the holder; THE EXECUTOR'S RECORD);
//   - a workflow's suspend point (`wf_status`, `suspend_seq`; "a workflow suspends", a later slice);
//   - a step claim's renewal stamp moved into the past (a holder that stopped renewing);
//   - a caller's lock row with a process (the critical preset's lock).
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoLong, type MongoEngine } from '../../../src/store/mongo-engine.js';
import type { StepSpend } from '../../../src/store/steps/types.js';

export { admitRun, claimed, facts } from '../tool-calls/fixture.js';
export { countRows, eachLeg, rowOf, runCounts, setRunState, tick } from '../admission/fixture.js';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** A spend of `n` tokens in, `n` out, the provider's total `n * 2 + extra`, `n` cents. */
export const spend = (n: number, extra = 0): StepSpend => ({ inputTokens: n, outputTokens: n, totalTokens: n * 2 + extra, costUsd: (n / 100).toFixed(2), model: 'm-1' });

/** A generate step's record with its usage (the shape `usageAndCostFromModelValue` reads). */
export const answerRecord = (text: string, usage?: { inputTokens: number; outputTokens: number; totalTokens?: number }) => ({
  content: [{ type: 'text', text }], finishReason: 'stop', ...(usage ? { usage: { inputTokens: { total: usage.inputTokens }, outputTokens: { total: usage.outputTokens }, ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}) } } : {}),
});

/** A streamed step's write-ahead copy at a tool call (`{ parts, rest, partial: true, estimatedInputTokens }`). */
export const copyRecord = (toolCallId: string, estimatedInputTokens = 40) => ({
  parts: [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'looking it up' }, { type: 'tool-call', toolCallId, toolName: 'lookup', input: '{"q":"x"}' }],
  rest: {}, partial: true, estimatedInputTokens,
});

/** An executor's start on the run's row: `running`, the holder, as a later slice's start writes it. */
export async function setExec(s: Store, orgId: string, runId: string, v: { status: string | null; processId: string | null; holdId?: string | null }): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { exec_status: v.status, holder_process_id: v.processId, holder_hold_id: v.holdId ?? null } }); return; }
  await e.query(`UPDATE ${e.dialect.table('runs')} SET exec_status = $1, holder_process_id = $2, holder_hold_id = $3 WHERE org_id = $4 AND run_id = $5`, [v.status, v.processId, v.holdId ?? null, orgId, runId]);
}

/** A workflow's suspend point on the run's row (`wf_status`, `suspend_seq`). */
export async function setSuspendPoint(s: Store, orgId: string, runId: string, wfStatus: string | null, suspendSeq: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { wf_status: wfStatus, suspend_seq: mongoLong('suspend_seq', suspendSeq) } }); return; }
  await e.query(`UPDATE ${e.dialect.table('runs')} SET wf_status = $1, suspend_seq = $2 WHERE org_id = $3 AND run_id = $4`, [wfStatus, e.dialect.bindInt(suspendSeq), orgId, runId]);
}

/** A step claim's renewal moved into the past (a holder that stopped renewing). */
export async function ageStep(s: Store, orgId: string, runId: string, step: number, byMs: number): Promise<void> {
  const e = sql(s);
  const key = { org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: `model:${step}` };
  if (!e) { await mongo(s).coll('steps').updateOne(key, [{ $set: { renewed_at: { $subtract: ['$renewed_at', byMs] } } }]); return; }
  await e.query(`UPDATE ${e.dialect.table('steps')} SET renewed_at = ${e.dialect.plusMs('renewed_at', String(-byMs))} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key = $3`, [orgId, runId, `model:${step}`]);
}

/** A caller's lock row of a process (the critical preset's lock, `run_holds` kind `lock`). */
export async function seedLock(s: Store, orgId: string, runId: string, processId: string, token: string): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('run_holds').insertOne({ org_id: orgId, run_id: runId, kind: 'lock', holder_slot: '', owner: 'o', process_id: processId, hold_id: null, token, expires_at: new Date(Date.now() + 60_000), acquired_at: new Date() });
    return;
  }
  const d = e.dialect;
  await e.query(`INSERT INTO ${d.table('run_holds')} (org_id, run_id, ${d.id('kind')}, holder_slot, owner, process_id, token, expires_at, acquired_at) VALUES ($1, $2, 'lock', '', 'o', $3, $4, ${d.plusMs(d.storeNow, '60000')}, ${d.storeNow})`,
    [orgId, runId, processId, token]);
}

/** A run event at `seq` (the executor's `emit`, through the store). */
export async function emit(s: Store, orgId: string, runId: string, seq: number): Promise<void> {
  await s.toolCalls.appendRunEvent({ orgId, runId, seq, event: { kind: 'text' } });
}

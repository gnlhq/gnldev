// The read side's test fixture (plan A14). The read domain is wired into `openStore` as `store.reads`; `readsOf(store)`
// answers it (a recording engine builds it through its factory, below). Runs, calls and questions
// are written through the store's own operations (`store.admission.admit`, `store.toolCalls.*`, `store.steps.*`,
// `store.endings.*`); written here, the same way on every store, only what no operation of the new store writes yet or
// what a test must force:
//   - a run's `created_at` set to another run's exact value (a tie of the order, which a store's clock gives only by chance);
//   - the executor's columns of a parked run (`exec_status = 'parked'`, `exec_last_holder`), as the park writes them.
// And a recording engine, so that a SQLite test can EXPLAIN the statement a read sent.
import { user } from '../../../src/contract/identity.js';
import { requireNodeSqlite } from '../../../src/node-sqlite.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { readsOps } from '../../../src/store/reads/ops.js';
import { sqlReads } from '../../../src/store/reads/sql.js';
import type { ReadsOps } from '../../../src/store/reads/types.js';
import type { AskInput, CallFacts } from '../../../src/store/tool-calls/types.js';

export { admitRun, claimed, facts } from '../tool-calls/fixture.js';
export { countRows, eachLeg, rowOf, runCounts, setRunState, tick } from '../admission/fixture.js';
export { answerRecord, setExec, spend } from '../steps/fixture.js';
export { user };

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** The read side of a store, as `openStore` wires it. */
export function readsOf(s: Store): ReadsOps {
  return s.reads;
}

/** The read side over a SQL engine that records every statement it sends (SQLite's EXPLAIN tests). */
export function recordingReads(s: Store): { reads: ReadsOps; sent: Array<{ sql: string; params: readonly unknown[] }> } {
  const e = engineOf(s) as SqlEngine;
  const sent: Array<{ sql: string; params: readonly unknown[] }> = [];
  const rec: SqlEngine = { ...e, dialect: e.dialect, query: async (q, p = []) => { sent.push({ sql: q, params: p }); return e.query(q, p); } };
  return { reads: readsOps(() => s, sqlReads(rec, s.keys)), sent };
}

/**
 * SQLite's plan of a statement, its detail lines, read on a second connection to the store's FILE (the store's own
 * connection answers rows only for a read statement, and EXPLAIN is not one).
 */
export async function planOf(path: string, stmt: { sql: string; params: readonly unknown[] }): Promise<string[]> {
  const { DatabaseSync } = requireNodeSqlite(import.meta.url) as { DatabaseSync: new (p: string) => { prepare(s: string): { all(...v: never[]): unknown[] }; close(): void } };
  const db = new DatabaseSync(path);
  try {
    const values = stmt.params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1n : 0n) : typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : v));
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${stmt.sql.replace(/\$(\d+)/g, '?$1')}`).all(...(values as never[]));
    return rows.map((x) => String((x as { detail: unknown }).detail));
  } finally { db.close(); }
}

/** A run of `person` in `orgId`, through the store's admission. */
export async function runOf(s: Store, orgId: string, runId: string, person: string, extra: Record<string, unknown> = {}): Promise<number> {
  const a = await s.admission.admit({ orgId, runId, caller: user(person), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...extra } as never);
  return a.attemptEpoch;
}

/** A run's `created_at` set to `fromRunId`'s exact stored value (a tie of the list order). */
export async function tieCreatedAt(s: Store, orgId: string, runId: string, fromRunId: string): Promise<void> {
  const e = sql(s);
  if (!e) {
    const src = (await mongo(s).coll('runs').findOne({ org_id: orgId, run_id: fromRunId }))!;
    await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { created_at: src.created_at } });
    return;
  }
  const d = e.dialect;
  const t = (await e.query(`SELECT ${d.exactTimeRead('created_at')} AS t FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, fromRunId])).rows[0]!.t;
  await e.query(`UPDATE ${d.table('runs')} SET created_at = ${d.exactTimeBind('$1')} WHERE org_id = $2 AND run_id = $3`, [d.bindTime(d.readTime(t)!), orgId, runId]);
}

/** A run's `run_changes.changed_at` set to another run's exact value (a tie of the feed). */
export async function tieChangedAt(s: Store, orgId: string, runId: string, fromRunId: string): Promise<void> {
  const e = sql(s);
  if (!e) {
    const src = (await mongo(s).coll('run_changes').findOne({ org_id: orgId, run_id: fromRunId }))!;
    await mongo(s).coll('run_changes').updateOne({ org_id: orgId, run_id: runId }, { $set: { changed_at: src.changed_at } });
    return;
  }
  const d = e.dialect;
  const t = (await e.query(`SELECT ${d.exactTimeRead('changed_at')} AS t FROM ${d.table('run_changes')} WHERE org_id = $1 AND run_id = $2`, [orgId, fromRunId])).rows[0]!.t;
  await e.query(`UPDATE ${d.table('run_changes')} SET changed_at = ${d.exactTimeBind('$1')} WHERE org_id = $2 AND run_id = $3`, [d.bindTime(d.readTime(t)!), orgId, runId]);
}

/** The park's columns on a run's row (`exec_status = 'parked'`, the cleared holder kept in `exec_last_holder`). */
export async function setParked(s: Store, orgId: string, runId: string, lastHolder: string, reason: string): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { exec_status: 'parked', holder_process_id: null, holder_hold_id: null, exec_last_holder: lastHolder, parked_reason: reason } });
    return;
  }
  const d = e.dialect;
  await e.query(`UPDATE ${d.table('runs')} SET exec_status = 'parked', holder_process_id = NULL, holder_hold_id = NULL, exec_last_holder = $1, parked_reason = $2 WHERE org_id = $3 AND run_id = $4`, [lastHolder, reason, orgId, runId]);
}

/** The awaited call on a run's row (`awaits_call_id`), as the park writes it. */
export async function setAwaits(s: Store, orgId: string, runId: string, toolCallId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { awaits_call_id: toolCallId } }); return; }
  await e.query(`UPDATE ${e.dialect.table('runs')} SET awaits_call_id = $1 WHERE org_id = $2 AND run_id = $3`, [toolCallId, orgId, runId]);
}

/** An upgraded run with no stamped record (`owner_recorded = false`), and optionally no `run_details` row (§4.1, §4.2 THE UNSTAMPED RECORD AT THE UPGRADE). */
export async function setUnrecorded(s: Store, orgId: string, runId: string, dropDetails: boolean): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { owner_recorded: false } });
    if (dropDetails) await mongo(s).coll('run_details').deleteOne({ org_id: orgId, run_id: runId });
    return;
  }
  const d = e.dialect;
  await e.query(`UPDATE ${d.table('runs')} SET owner_recorded = $1 WHERE org_id = $2 AND run_id = $3`, [d.bindBool(false), orgId, runId]);
  if (dropDetails) await e.query(`DELETE FROM ${d.table('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
}

/** Today's suspend sentinel of a gate, and an "ask a person" before the claim. */
export const sentinel = (c: CallFacts, kind: string, extra: Record<string, unknown> = {}) => ({ __gnl_suspend: { toolCallId: c.toolCallId, toolName: c.toolName, args: { amount: 5 }, reason: 'Charge the card?', kind, needs: 'confirm', ...extra } });
export function ask(orgId: string, runId: string, epoch: number, c: CallFacts, extra: Partial<AskInput> = {}): AskInput {
  const kind = extra.kind ?? 'confirm';
  return {
    orgId, runId, attemptEpoch: epoch, call: c, pass: 'before-claim', kind, needs: 'confirm', questionId: `q-${runId}-${c.toolCallId}-${kind}`,
    prompt: { title: 'Charge the card?' }, sentinel: sentinel(c, kind), denialReason: 'Confirmation denied.', ...extra,
  };
}

// The cancel domain's test fixture (plan A6). Runs are built through the store's own operations; what a later package
// writes (an owner's hold, an upgraded ghost, an orphan `run_details` row) and the passage of time (a run's age) are
// written straight to the rows, the same way on every store.
import type { Store } from '../../../src/store/port.js';
import { engineOf } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { user } from '../../../src/contract/identity.js';
import { admitRun } from '../tool-calls/fixture.js';
import { countRows, rowOf, setRunState } from '../admission/fixture.js';

export { countRows, rowOf, setRunState };
export const O = 'org-c';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** A delegated child (`sub_agent`) of `parent`, in its parent's request and family. */
export function child(s: Store, o: string, runId: string, parent: string, root: string, startedBy: 'sub_agent' | 'task' = 'sub_agent'): Promise<number> {
  return admitRun(s, o, runId, { startedBy, parentRunId: parent, ...(startedBy === 'sub_agent' ? { requestRootId: root, familyRootId: root } : {}) });
}

/** THE TREE: `p` (root) → `p.c1` (sub-agent) → `p.c1.g` (sub-agent); `p.c2` (sub-agent, failed); `p.t` (a task: its own work). */
export async function tree(s: Store, o: string): Promise<Record<string, number>> {
  const e: Record<string, number> = {};
  e.p = await admitRun(s, o, 'p');
  e['p.c1'] = await child(s, o, 'p.c1', 'p', 'p');
  e['p.c1.g'] = await child(s, o, 'p.c1.g', 'p.c1', 'p');
  e['p.c2'] = await child(s, o, 'p.c2', 'p', 'p');
  e['p.t'] = await child(s, o, 'p.t', 'p', 'p', 'task');
  await setRunState(s, o, 'p.c2', { outcome: 'failed' });
  return e;
}
export const TREE = ['p', 'p.c1', 'p.c1.g', 'p.c2', 'p.t'] as const;

/** The passage of time: each named time column of the run moved `ms` into the past (the store's clock). */
export async function age(s: Store, o: string, runId: string, ms: number, cols: readonly ('ended_at' | 'last_activity_at' | 'created_at' | 'admitted_at')[] = ['last_activity_at', 'created_at']): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('runs').updateOne({ org_id: o, run_id: runId }, [{ $set: Object.fromEntries(cols.map((c) => [c, { $subtract: [c === 'ended_at' ? { $ifNull: ['$ended_at', '$$NOW'] } : '$$NOW', ms] }])) }]);
    return;
  }
  const d = e.dialect;
  await e.query(`UPDATE ${d.table('runs')} SET ${cols.map((c) => `${c} = ${d.plusMs(d.storeNow, String(-ms))}`).join(', ')} WHERE org_id = $1 AND run_id = $2`, [o, runId]);
}

/** A later package's (or the upgrade's) flag on a run: an owner's hold, or an unstamped owner record. */
export async function setFlag(s: Store, o: string, runId: string, col: 'held_by_owner' | 'owner_recorded', v: boolean): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('runs').updateOne({ org_id: o, run_id: runId }, { $set: { [col]: v } }); return; }
  await e.query(`UPDATE ${e.dialect.table('runs')} SET ${col} = ${e.dialect.boolParam('$1')} WHERE org_id = $2 AND run_id = $3`, [e.dialect.bindBool(v), o, runId]);
}

/** A `run_details` row with no `runs` row (a run refused after its lessons freeze), `ageMs` old. */
export async function orphan(s: Store, o: string, runId: string, ageMs: number): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('run_details').insertOne({ org_id: o, run_id: runId, lessons: 'kept lessons', created_at: new Date(Date.now() - ageMs) });
    await mongo(s).coll('run_details').updateOne({ org_id: o, run_id: runId }, [{ $set: { created_at: { $subtract: ['$$NOW', ageMs] } } }]);
    return;
  }
  const d = e.dialect;
  // `lessons` is a JSON column (Postgres/MySQL/MariaDB check it): the frozen block is written as JSON text, as the store writes it.
  await e.query(`INSERT INTO ${d.table('run_details')} (org_id, run_id, lessons, created_at) VALUES ($1, $2, $3, ${d.plusMs(d.storeNow, String(-ageMs))})`, [o, runId, JSON.stringify('kept lessons')]);
}

/** The run's tombstone kind (THE TOMBSTONE CHECK of its own scope), or undefined. */
export async function tombOf(s: Store, o: string, runId: string): Promise<string | undefined> {
  return (await s.owners.checkTombstone({ orgId: o, id: runId })).own?.kind;
}

/** The run's cancel columns as read. */
export const cancelCols = (s: Store, o: string, runId: string) => rowOf(s, 'runs', { org_id: o, run_id: runId }, {
  outcome: 'text', status: 'text', canceled_by: 'text', cancel_reason: 'json', canceled_at: 'time', cancel_cascade_at: 'time', exec_status: 'text', completion_owed_at: 'time',
});

/** Every row of the organization in the run tables a removal reaches, by table (a removal leaves none behind). */
export async function leftRows(s: Store, o: string, runIds: readonly string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ['runs', 'tool_calls', 'questions', 'run_details', 'run_changes', 'run_waits', 'run_holds', 'run_events']) {
    let n = 0;
    for (const r of runIds) n += await countRows(s, table, { org_id: o, run_id: r });
    out[table] = n;
  }
  out.steps = 0;
  for (const r of runIds) out.steps += await countRows(s, 'steps', { org_id: o, owner_kind: 'run', owner_id: r });
  return out;
}
export const NONE_LEFT = { runs: 0, tool_calls: 0, questions: 0, run_details: 0, run_changes: 0, run_waits: 0, run_holds: 0, run_events: 0, steps: 0 };

export { user };

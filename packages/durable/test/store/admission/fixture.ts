// The admission domain's test fixture: the few writes no A3 operation makes, written the same way on every store (the
// dialect layer's statements on SQL, the driver on MongoDB), never through a SQLite-only helper:
//   - THE FREEZE's columns of `run_details` (`input`, `origin`, `input_at`), as A5 writes them;
//   - a run's `outcome`, `suspended_count`, `canceled_at` and `exec_status`, as the later packages write them
//     (with `status` written by R5's shared function on MongoDB, as those writers will);
//   - a thread's `state`, and an organization's `adopted_root` (the adoption, A13/A15);
// and the raw values of a row, for what no read of the domain returns.
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoLong, type MongoEngine } from '../../../src/store/mongo-engine.js';
import { deriveStatus } from '../../../src/store/admission/rules.js';
import { displayMillis } from '../../../src/store/time.js';
import { payloadText } from '../../../src/store/values.js';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

export { countRows, eachLeg, tick } from '../owners/fixture.js';

/** THE FREEZE (A5): `run_details.input` (and `origin`, `input_at`) on the run's row. */
export async function freezeInput(s: Store, orgId: string, runId: string, input: Record<string, unknown>, origin: 'host' | 'door' | null = 'host'): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('run_details').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { input: payloadText(input), origin, input_at: '$$NOW' } }]);
    return;
  }
  const d = e.dialect;
  await e.query(`UPDATE ${d.table('run_details')} SET ${d.id('input')} = $1, origin = $2, input_at = ${d.storeNow} WHERE org_id = $3 AND run_id = $4 AND ${d.id('input')} IS NULL`, [payloadText(input), origin, orgId, runId]);
}

/** A later package's write of a run's state (the ending, an ask, a cancel), `status` derived as R5 says. */
export async function setRunState(s: Store, orgId: string, runId: string, v: { outcome?: string | null; suspendedCount?: number; canceled?: boolean; execStatus?: string | null }): Promise<void> {
  const e = sql(s);
  if (!e) {
    const cur = (await mongo(s).coll('runs').findOne({ org_id: orgId, run_id: runId }))!;
    const outcome = v.outcome !== undefined ? v.outcome : cur.outcome ?? null;
    const sc = v.suspendedCount ?? Number(cur.suspended_count);
    await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: {
      outcome: { $literal: outcome }, suspended_count: { $literal: mongoLong('suspended_count', sc) }, status: deriveStatus(outcome, sc, cur.admitted_at !== null && cur.admitted_at !== undefined),
      ...(v.canceled ? { canceled_at: '$$NOW' } : {}), ...(v.execStatus !== undefined ? { exec_status: { $literal: v.execStatus } } : {}),
    } }]);
    return;
  }
  const d = e.dialect;
  const sets: string[] = [];
  const params: unknown[] = [];
  if (v.outcome !== undefined) { params.push(v.outcome); sets.push(`outcome = $${params.length}`); }
  if (v.suspendedCount !== undefined) { params.push(d.bindInt(v.suspendedCount)); sets.push(`suspended_count = $${params.length}`); }
  if (v.canceled) sets.push(`canceled_at = ${d.storeNow}`);
  if (v.execStatus !== undefined) { params.push(v.execStatus); sets.push(`exec_status = $${params.length}`); }
  await e.query(`UPDATE ${d.table('runs')} SET ${sets.join(', ')} WHERE org_id = $${params.length + 1} AND run_id = $${params.length + 2}`, [...params, orgId, runId]);
}

/** A thread moved out of `live` (a deletion, C3; a copy being built, MB5). */
export async function setThreadState(s: Store, orgId: string, threadId: string, state: 'live' | 'deleting' | 'building'): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('threads').updateOne({ org_id: orgId, thread_id: threadId }, { $set: { state } }); return; }
  await e.query(`UPDATE ${e.dialect.table('threads')} SET state = $1 WHERE org_id = $2 AND thread_id = $3`, [state, orgId, threadId]);
}

/** An organization that adopted the root scope (`adopted_root`). */
export async function setAdoptedRoot(s: Store, orgId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('organizations').updateOne({ org_id: orgId }, { $set: { adopted_root: true } }); return; }
  await e.query(`UPDATE ${e.dialect.table('organizations')} SET adopted_root = $1 WHERE org_id = $2`, [e.dialect.bindBool(true), orgId]);
}

type Kind = 'text' | 'int' | 'bool' | 'time' | 'bytes' | 'json';

/** A MongoDB cell of kind `json`: a payload the codec stored is TEXT (as on SQL, where the read parses it); a native value stays. */
function jsonCell(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}

/** Raw columns of one row by its key, read the same on every store (times as display milliseconds). */
export async function rowOf(s: Store, table: string, key: Record<string, string>, cols: Record<string, Kind>): Promise<Record<string, unknown> | undefined> {
  const e = sql(s);
  if (!e) {
    const doc = await mongo(s).coll(table).findOne(key);
    if (!doc) return undefined;
    const out: Record<string, unknown> = {};
    for (const [c, k] of Object.entries(cols)) {
      const v = doc[c];
      out[c] = v === null || v === undefined ? null : k === 'int' ? Number(v) : k === 'time' ? (v as Date).getTime() : k === 'bytes' ? Buffer.from(v.buffer ?? v) : k === 'json' ? jsonCell(v) : v;
    }
    return out;
  }
  const d = e.dialect;
  const sel = Object.entries(cols).map(([c, k]) => (k === 'time' ? `${d.exactTimeRead(c)} AS ${d.id(c)}` : k === 'json' ? d.jsonRead(c) : d.id(c))).join(', ');
  const ks = Object.keys(key);
  const r = await e.query(`SELECT ${sel} FROM ${d.table(table)} WHERE ${ks.map((c, i) => `${d.id(c)} = $${i + 1}`).join(' AND ')}`, Object.values(key));
  const x = r.rows[0];
  if (!x) return undefined;
  const out: Record<string, unknown> = {};
  for (const [c, k] of Object.entries(cols)) {
    const v = x[c];
    if (v === null || v === undefined) { out[c] = null; continue; }
    out[c] = k === 'int' ? d.readInt(v) : k === 'bool' ? d.readBool(v) : k === 'time' ? displayMillis(d.readTime(v)!) : k === 'bytes' ? d.readBytes(v) : k === 'json' ? JSON.parse(d.readText(v) ?? 'null') : d.readText(v);
  }
  return out;
}

/** The store's clock now, in display milliseconds (a statement of its own). */
export async function storeNowMs(s: Store): Promise<number> {
  const e = sql(s);
  if (!e) {
    const r = await mongo(s).db.command({ hello: 1 });
    return (r.localTime as Date).getTime();
  }
  const d = e.dialect;
  const r = await e.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS t`);
  return displayMillis(d.readTime(r.rows[0]!.t)!);
}

/** The total of a run's organization counts (every status and shard). */
export async function runCounts(s: Store, orgId: string): Promise<Record<string, number>> {
  const e = sql(s);
  const out: Record<string, number> = {};
  if (!e) {
    for (const d of await mongo(s).coll('org_run_counts').find({ org_id: orgId }).toArray()) out[d.status] = (out[d.status] ?? 0) + Number(d.count);
  } else {
    const d = e.dialect;
    const r = await e.query(`SELECT status, ${d.id('count')} AS n FROM ${d.table('org_run_counts')} WHERE org_id = $1`, [orgId]);
    for (const x of r.rows) out[d.readText(x.status)!] = (out[d.readText(x.status)!] ?? 0) + d.readInt(x.n)!;
  }
  for (const k of Object.keys(out)) if (out[k] === 0) delete out[k];
  return out;
}

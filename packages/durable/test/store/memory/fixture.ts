// The conversation-and-memory domain's test fixture (plan A11). The domain is the store's own (`store.memory`), opened
// with THE STORE LAYER'S FAULT INJECTION in the connection (faults.ts): its operations are wrapped by the same seams as
// the store's other domains (`memory.<operation>`), so the recorder counts their statements and the stepper holds them.
// Threads with messages are built through the store's own writes (admission, the write-ahead of A5b).
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoLong, type MongoEngine } from '../../../src/store/mongo-engine.js';
import type { OpenStoreOptions } from '../../../src/store/open.js';
import type { MemoryOps } from '../../../src/store/memory/types.js';
import { user } from '../../../src/contract/identity.js';
import { faultSeams, type Fault, type StatementRecord } from '../faults.js';
import type { Target } from '../harness.js';

export { countRows, eachLeg, tick } from '../owners/fixture.js';
export { setRunState } from '../admission/fixture.js';

export interface MemoryStore {
  readonly store: Store;
  readonly memory: MemoryOps;
  readonly statements: StatementRecord[];
  arm(f: Fault): void;
  mark(): number;
  since(op: string, mark?: number): StatementRecord[];
  of(op: string): StatementRecord[];
}

/** The target's store with the memory tables and the fault seams. */
export async function openMemory(target: Target, extra: Partial<OpenStoreOptions> = {}): Promise<MemoryStore> {
  const f = faultSeams();
  const store = await target.open({ packages: ['memory'], ...extra, seams: { faults: f.seams } });
  const memory = store.memory;
  return {
    store, memory, statements: f.statements, arm: f.arm,
    mark: () => f.statements.length,
    since: (op, m = 0) => f.statements.slice(m).filter((s) => s.operation === op),
    of: (op) => f.statements.filter((s) => s.operation === op),
  };
}

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** A run of `who` admitted on `threadId` (the thread's row inserted by admission, as in production). */
export async function runOn(s: Store, orgId: string, runId: string, threadId: string, who = 'ann', extra: Record<string, unknown> = {}): Promise<number> {
  const a = await s.admission.admit({ orgId, runId, caller: user(who), kind: 'agent', startedBy: 'direct', entityName: 'helper', threadId, ...extra } as never);
  return a.attemptEpoch;
}

/** `k` user messages appended to the thread by a run's write-ahead (A5b), the thread's numbers taken under its lock. */
export async function messagesBy(s: Store, orgId: string, runId: string, epoch: number, threadId: string, texts: readonly string[]): Promise<void> {
  const out = await s.messages.writeAhead({ orgId, runId, attemptEpoch: epoch, threadId, user: { batchKey: `mem-user-appended:${runId}`, messages: texts.map((t) => ({ role: 'user', content: t, text: t })) } });
  if (out.outcome !== 'stored') throw new Error(`the write-ahead did not store: ${JSON.stringify(out)}`);
}

/** A thread with `n` messages (one run, `ended` so a purge does not refuse it). */
export async function threadWith(s: Store, orgId: string, threadId: string, n: number, who = 'ann'): Promise<string> {
  const runId = `run-${threadId}`;
  const e = await runOn(s, orgId, runId, threadId, who);
  await messagesBy(s, orgId, runId, e, threadId, Array.from({ length: n }, (_, k) => `m${k + 1}`));
  return runId;
}

/** A thread-scope row of `call_claims` written straight (a side or mark row: `dup`, `sem`), the way the window leaves it. */
export async function threadClaim(s: Store, orgId: string, threadId: string, kind: 'dup' | 'sem', tool = 'charge'): Promise<void> {
  const e = sql(s);
  const hash = Buffer.alloc(32, kind.length);
  if (!e) {
    await mongo(s).coll('call_claims').insertOne({ org_id: orgId, kind, scope_kind: 'thread', scope_id: threadId, tool_name: tool, key_hash: hash, state: 'succeeded', at: new Date(), committed: true, nudged: false, not_started: false, windowed_call: true, digest_alg: 'hmac-sha256', owner_kind: 'user', subject_id: 'ann', rev: mongoLong('rev', 1) });
    return;
  }
  const d = e.dialect;
  await e.query(`INSERT INTO ${d.table('call_claims')} (org_id, ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash, state, at, committed, nudged, not_started, windowed_call, digest_alg, owner_kind, subject_id, rev) VALUES ($1, $2, 'thread', $3, $4, $5, 'succeeded', ${d.storeNow}, ${d.boolParam('$6')}, ${d.boolParam('$7')}, ${d.boolParam('$7')}, ${d.boolParam('$6')}, 'hmac-sha256', 'user', 'ann', 1)`,
    [orgId, kind, threadId, tool, d.bindBytes(hash), d.bindBool(true), d.bindBool(false)]);
}

/** Every row the thread owns, by table (a purge leaves none). */
export async function threadRows(s: Store, orgId: string, threadId: string): Promise<Record<string, number>> {
  const { countRows } = await import('../owners/fixture.js');
  return {
    threads: await countRows(s, 'threads', { org_id: orgId, thread_id: threadId }),
    messages: await countRows(s, 'messages', { org_id: orgId, thread_id: threadId }),
    message_batches: await countRows(s, 'message_batches', { org_id: orgId, thread_id: threadId }),
    observations: await countRows(s, 'observations', { org_id: orgId, thread_id: threadId }),
    working_memory: await countRows(s, 'working_memory', { org_id: orgId, scope_kind: 'thread', scope_id: threadId }),
    vectors: await countRows(s, 'vectors', { org_id: orgId, thread_id: threadId }),
    call_claims: await countRows(s, 'call_claims', { org_id: orgId, scope_kind: 'thread', scope_id: threadId }),
    steps: await countRows(s, 'steps', { org_id: orgId, owner_kind: 'thread', owner_id: threadId }),
  };
}
export const NO_THREAD_ROWS = { threads: 0, messages: 0, message_batches: 0, observations: 0, working_memory: 0, vectors: 0, call_claims: 0, steps: 0 };

/** A run's spend counters and its request's totals, read straight (the builders' spend, MB20). */
export async function spendOf(s: Store, orgId: string, runId: string): Promise<{ run: { input: number; output: number; total: number; cost: string } | null; request: { total: number; cost: string } | null; usage: { total: number; cost: string } | null }> {
  const e = sql(s);
  if (!e) {
    const db = mongo(s);
    const r = await db.coll('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }] });
    const q = r ? await db.coll('request_totals').findOne({ $and: [{ org_id: orgId }, { request_root_id: r.request_root_id }] }) : null;
    const u = await db.coll('org_usage').findOne({ org_id: orgId });
    const n = (v: unknown) => Number(v);
    return {
      run: r ? { input: n(r.input_tokens), output: n(r.output_tokens), total: n(r.total_tokens), cost: Number(String(r.cost_usd)).toFixed(9) } : null,
      request: q ? { total: n(q.total_tokens), cost: Number(String(q.cost_usd)).toFixed(9) } : null,
      usage: u ? { total: n(u.total_tokens), cost: Number(String(u.cost_usd)).toFixed(9) } : null,
    };
  }
  const d = e.dialect;
  const r = (await e.query(`SELECT input_tokens, output_tokens, total_tokens, cost_usd, request_root_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0];
  const q = r ? (await e.query(`SELECT total_tokens, cost_usd FROM ${d.table('request_totals')} WHERE org_id = $1 AND request_root_id = $2`, [orgId, d.readText(r.request_root_id)])).rows[0] : undefined;
  const u = (await e.query(`SELECT total_tokens, cost_usd FROM ${d.table('org_usage')} WHERE org_id = $1`, [orgId])).rows[0];
  return {
    run: r ? { input: d.readInt(r.input_tokens)!, output: d.readInt(r.output_tokens)!, total: d.readInt(r.total_tokens)!, cost: d.readMoney(r.cost_usd)! } : null,
    request: q ? { total: d.readInt(q.total_tokens)!, cost: d.readMoney(q.cost_usd)! } : null,
    usage: u ? { total: d.readInt(u.total_tokens)!, cost: d.readMoney(u.cost_usd)! } : null,
  };
}

/** A thread's `state` moved straight (a copy left `building`; the purge's mark), and its activity aged `ageMs`. */
export async function setThread(s: Store, orgId: string, threadId: string, v: { state?: string; ageMs?: number }): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('threads').updateOne({ $and: [{ org_id: orgId }, { thread_id: threadId }] }, [{ $set: {
      ...(v.state ? { state: v.state } : {}), ...(v.ageMs !== undefined ? { last_activity_at: { $subtract: ['$$NOW', v.ageMs] } } : {}),
    } }]);
    return;
  }
  const d = e.dialect;
  const set: string[] = [];
  const p: unknown[] = [orgId, threadId];
  if (v.state) { p.push(v.state); set.push(`state = $${p.length}`); }
  if (v.ageMs !== undefined) set.push(`last_activity_at = ${d.plusMs(d.storeNow, String(-v.ageMs))}`);
  await e.query(`UPDATE ${d.table('threads')} SET ${set.join(', ')} WHERE org_id = $1 AND thread_id = $2`, p);
}

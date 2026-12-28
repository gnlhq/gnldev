// The conversation-and-memory domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), plan A11.
//
// THE LOCK ORDER (R13; §3b.3): the owner's marks (`subjects`, then `organizations`) first where a write names an
// owner; then `runs` (FOR SHARE, a working-memory update inside a run); then `threads` (FOR UPDATE where the thread's
// counters or columns move, FOR SHARE where a child row is written under a live thread); then the thread's child rows
// (`observations`, `working_memory`, `vectors`, `messages`, `message_batches`, `steps`). A thread's numbers come from
// its row under its lock: `pos` from `om_next_pos` (PL108d), never `MAX + 1`.
import { randomUUID } from 'node:crypto';
import { threadOwnerDecision } from '../admission/rules.js';
import { readOwnerMarksIn } from '../owners/sql.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, displayMillis } from '../time.js';
import type { KeyRing } from '../keys.js';
import { sqlCancel, waitsCond } from '../cancel/sql.js';
import { purgePath, treeHoldersPath, unfinishedUnderPath } from '../cancel/paths.js';
import { sqlSystem } from '../system/sql.js';
import { refuseObservedPastEnd, ThreadAlreadyOwnedError, ThreadMissingError, VectorDimensionMismatch, VectorLabelConflictError } from './errors.js';
import { sqlCopies } from './sql-copies.js';
import { sqlBuilders } from './sql-builders.js';
import { atMs } from '../steps/sql.js';
import { tablesOf } from '../scheduler/installed.js';
import { observationVectorId, refuseOwnerMarked, type IdlePick, type MemoryImpl, type ObservationRow, type PurgeTable, type ThreadRow, type ThreadRunFlag, type VectorPut, type VectorRow, type VectorWhere } from './ops.js';
import type { MessageRead } from './types.js';
import { payloadOf, payloadText } from '../values.js';

class Rollback<T> { constructor(readonly answer: T) {} }
export const jsonText = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));
export const parse = (v: string | null): unknown => (v === null ? null : JSON.parse(v));
// Opaque payloads (a thread's and a message's metadata, a message's content, working memory, a vector's metadata, a
// thread step's record) go through the payload codec (PL132); embeddings and observation source ids stay plain JSON.
export const payloadParse = (v: unknown): unknown => (v === null || v === undefined ? null : payloadOf(v));
export const payloadJson = (v: unknown): string | null => (v === undefined || v === null ? null : payloadText(v));

export const THREAD_COLS = (d: SqlTx['dialect']) => [
  'thread_id', 'state', 'owner_kind', 'owner_subject_id', d.id('title'), d.jsonRead('metadata'), 'parent_thread_id', 'incarnation',
  `${d.exactTimeRead('created_at')} AS created_at`, `${d.exactTimeRead('updated_at')} AS updated_at`, 'next_seq', 'om_observed_seq', 'om_observe_seq', 'om_reflect_seq', 'om_next_pos',
];

export function threadOf(d: SqlTx['dialect'], x: Row): ThreadRow {
  return {
    threadId: d.readText(x.thread_id)!, state: d.readText(x.state) as ThreadRow['state'], ownerKind: d.readText(x.owner_kind) as ThreadRow['ownerKind'],
    ownerSubjectId: d.readText(x.owner_subject_id), title: d.readText(x.title), metadata: payloadParse(d.readText(x.metadata)), parentThreadId: d.readText(x.parent_thread_id),
    createdAtMs: displayMillis(d.readTime(x.created_at)!), updatedAtMs: displayMillis(d.readTime(x.updated_at)!), incarnation: d.readText(x.incarnation)!,
    nextSeq: d.readInt(x.next_seq)!, omObservedSeq: d.readInt(x.om_observed_seq)!, omObserveSeq: d.readInt(x.om_observe_seq)!, omReflectSeq: d.readInt(x.om_reflect_seq)!, omNextPos: d.readInt(x.om_next_pos)!,
  };
}

/** The thread's row under a lock; `live` required unless `any`. */
export async function lockThreadIn(tx: SqlTx, orgId: string, threadId: string, mode: 'shared' | 'exclusive'): Promise<ThreadRow | undefined> {
  const r = await lockedRead(tx, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode, columns: THREAD_COLS(tx.dialect) });
  return r ? threadOf(tx.dialect, r) : undefined;
}

/**
 * P8's label-checked write, TWO statements (MD9): the update of the row with the same labels, NULL-safe, else the
 * first-wins insert; an id held under other labels is refused (rolled back), never relabelled.
 */
/** The WHERE of a vector read or delete (`orgId` null: every organization). */
function vectorWhereSql(d: SqlTx['dialect'], orgId: string | null, q: VectorWhere): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  const conds: string[] = [];
  if (orgId !== null) { params.push(orgId); conds.push(`org_id = $${params.length}`); }
  if (q.namespace === null) conds.push(`${d.id('namespace')} IS NULL`);
  else if (q.namespace !== undefined) { params.push(q.namespace); conds.push(`${d.id('namespace')} = $${params.length}`); }
  if (q.threadId !== undefined) { params.push(q.threadId); conds.push(`thread_id = $${params.length}`); }
  if (q.owner !== undefined) { params.push(q.owner); conds.push(`subject_id = $${params.length}`); }
  if (q.ids !== undefined) { conds.push(`vector_id IN (${q.ids.map((id) => { params.push(id); return `$${params.length}`; }).join(', ')})`); }
  return { where: conds.length ? conds.join(' AND ') : '1 = 1', params };
}

export async function labelledVectorIn(tx: SqlTx, orgId: string, v: VectorPut): Promise<void> {
  const d = tx.dialect;
  tx.locks.note('vectors', [orgId, v.vectorId], 'exclusive');
  const u = await tx.query(
    `UPDATE ${d.table('vectors')} SET ${d.id('text')} = $3, embedding = $4, metadata = $5 WHERE org_id = $1 AND vector_id = $2 `
    + `AND COALESCE(${d.id('namespace')}, '') = COALESCE($6, '') AND COALESCE(subject_id, '') = COALESCE($7, '') AND COALESCE(thread_id, '') = COALESCE($8, '') AND shared = ${d.boolParam('$9')}`,
    [orgId, v.vectorId, v.text, JSON.stringify(v.embedding), payloadJson(v.metadata), v.namespace, v.subjectId, v.threadId, d.bindBool(v.shared)],
  );
  if (u.rowCount === 1) return;
  const won = await firstWinsInsert(tx, { table: 'vectors', key: { org_id: orgId, vector_id: v.vectorId }, values: {
    namespace: v.namespace, subject_id: v.subjectId, shared: v.shared, thread_id: v.threadId, doc: v.doc, source: v.source, text: v.text,
    embedding: JSON.stringify(v.embedding), metadata: payloadJson(v.metadata), created_at: STORE_NOW,
  } });
  if (won === 'existed') throw new VectorLabelConflictError(v.vectorId);
}

/** The primary key of each table the thread step deletes from, and which of its columns are bytes. */
const PURGE_KEYS: Record<PurgeTable, { where: (d: SqlTx['dialect']) => string; key: string[]; bytes?: string[] }> = {
  messages: { where: () => 'org_id = $1 AND thread_id = $2', key: ['seq'] },
  message_batches: { where: () => 'org_id = $1 AND thread_id = $2', key: ['kind', 'batch_key'] },
  observations: { where: () => 'org_id = $1 AND thread_id = $2', key: ['level', 'seq'] },
  working_memory: { where: () => "org_id = $1 AND scope_kind = 'thread' AND scope_id = $2", key: ['scope_id'] },
  vectors: { where: () => 'org_id = $1 AND thread_id = $2', key: ['vector_id'] },
  call_claims: { where: () => "org_id = $1 AND scope_kind = 'thread' AND scope_id = $2", key: ['kind', 'tool_name', 'key_hash'], bytes: ['key_hash'] },
  tool_call_late_reports: { where: () => "org_id = $1 AND scope_kind = 'thread' AND scope_id = $2", key: ['report_id'] },
  semantic_pairs: { where: () => 'org_id = $1 AND thread_id = $2', key: ['tool_name', 'kind', 'prior_digest', 'new_digest'], bytes: ['prior_digest', 'new_digest'] },
  ext_records: { where: () => 'org_id = $1 AND thread_id = $2', key: ['namespace', 'record_key'] },
  steps: { where: () => "org_id = $1 AND owner_kind = 'thread' AND owner_id = $2", key: ['step_key'] },
  step_late_reports: { where: () => "org_id = $1 AND owner_kind = 'thread' AND owner_id = $2", key: ['step_run_id', 'step_key_hash', 'claim_no'], bytes: ['step_key_hash'] },
};

export function sqlMemory(engine: SqlEngine, keys: KeyRing): MemoryImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (q: SqlTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });
  const cancel = sqlCancel(engine, keys);
  const system = sqlSystem(engine, keys);
  /** The cutoff of an idle pick: the store's clock, or the caller's `now` (epoch milliseconds), less the horizon. */
  const idleCutoff = (p: IdlePick): string => (p.nowMs !== undefined ? atMs(d, String(Math.trunc(p.nowMs - p.horizonMs))) : d.plusMs(d.storeNow, String(-p.horizonMs)));
  const msgCols = `seq, ${d.id('role')}, ${d.jsonRead('content')}, ${d.id('text')}, ${d.jsonRead('embedding')}, ${d.jsonRead('metadata')}, ${d.exactTimeRead('created_at')} AS created_at`;
  const msgOf = (threadId: string, x: Row): MessageRead => {
    const emb = parse(d.readText(x.embedding)); const meta = payloadParse(d.readText(x.metadata));
    return {
      threadId, seq: d.readInt(x.seq)!, role: d.readText(x.role)!, message: payloadParse(d.readText(x.content)), ...(d.readText(x.text) !== null ? { text: d.readText(x.text)! } : {}),
      ...(Array.isArray(emb) ? { embedding: emb as number[] } : {}), ...(meta !== null ? { metadata: meta as Record<string, unknown> } : {}), ts: displayMillis(d.readTime(x.created_at)!),
    };
  };
  const obsCols = `${d.id('level')}, seq, ${d.id('text')}, from_seq, to_seq, ${d.jsonRead('source_ids')}, condensed, vector_state, ${d.exactTimeRead('created_at')} AS created_at, pos`;
  const obsOf = (x: Row): ObservationRow => ({
    level: d.readInt(x.level) === 1 ? 1 : 0, seq: d.readInt(x.seq)!, text: d.readText(x.text)!, fromSeq: d.readInt(x.from_seq), toSeq: d.readInt(x.to_seq),
    sourceIds: parse(d.readText(x.source_ids)), condensed: d.readBool(x.condensed)!, vectorState: d.readText(x.vector_state) as 'pending' | 'done', createdAtMs: displayMillis(d.readTime(x.created_at)!), pos: d.readInt(x.pos)!,
  });
  const insertObservation = async (q: SqlTx, orgId: string, threadId: string, o: { level: number; seq: number; text: string; fromSeq: number | null; toSeq: number | null; sourceIds: unknown; condensed: boolean; pending: boolean; pos: number; createdAt?: number }) => {
    q.locks.note('observations', [orgId, threadId, o.level, o.seq], 'exclusive');
    await q.query(
      `INSERT INTO ${t('observations')} (org_id, thread_id, ${d.id('level')}, seq, ${d.id('text')}, from_seq, to_seq, source_ids, condensed, vector_state, created_at, pos) `
      + `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${d.boolParam('$9')}, $10, ${d.storeNow}, $11)`,
      [orgId, threadId, d.bindInt(o.level), d.bindInt(o.seq), o.text, o.fromSeq === null ? null : d.bindInt(o.fromSeq), o.toSeq === null ? null : d.bindInt(o.toSeq),
        JSON.stringify(o.sourceIds), d.bindBool(o.condensed), o.pending ? 'pending' : 'done', d.bindInt(o.pos)],
    );
  };

  /** CELL M (§9g.5): a run of the thread is in flight when `running`, or not completed with a claim `running` (its own, or THE ROW through a pointer). */
  const runFlags = async (q: SqlTx | SqlEngine, orgId: string, threadId: string): Promise<ThreadRunFlag[]> => {
    const r = await q.query(
      `SELECT r.run_id, r.status, r.held_by_owner, r.started_by, CASE WHEN r.status = 'running' THEN 1 WHEN r.status = 'completed' THEN 0 `
      + `WHEN EXISTS (SELECT 1 FROM ${t('steps')} s WHERE s.org_id = r.org_id AND s.owner_kind = 'run' AND s.owner_id = r.run_id AND s.state = 'running') THEN 1 `
      + `WHEN EXISTS (SELECT 1 FROM ${t('tool_calls')} c WHERE c.org_id = r.org_id AND c.run_id = r.run_id AND c.ord IS NOT NULL AND c.state = 'running' AND c.source_claim_kind IS NULL) THEN 1 `
      + `WHEN EXISTS (SELECT 1 FROM ${t('tool_calls')} c JOIN ${t('call_claims')} k ON k.org_id = c.org_id AND k.${d.id('kind')} = c.source_claim_kind AND k.scope_kind = c.source_scope_kind `
      + `AND k.scope_id = c.source_scope_id AND k.tool_name = c.source_tool_name AND k.key_hash = c.source_key_hash WHERE c.org_id = r.org_id AND c.run_id = r.run_id AND c.window_pointed = ${d.boolParam('$3')} AND k.state = 'running') THEN 1 `
      + `ELSE 0 END AS in_flight, CASE WHEN ${waitsCond({ dialect: d }, 'r.', true)} THEN 1 ELSE 0 END AS waits FROM ${t('runs')} r WHERE r.org_id = $1 AND r.thread_id = $2 ORDER BY r.run_id`,
      [orgId, threadId, d.bindBool(true)],
    );
    return r.rows.map((x) => ({ runId: d.readText(x.run_id)!, inFlight: Number(x.in_flight) === 1, waits: Number(x.waits) === 1, held: d.readBool(x.held_by_owner)!, startedBy: d.readText(x.started_by)! }));
  };

  return {
    createThread: (orgId, p) => tx('memory.createThread', async (q) => {
      // THE OWNER'S MARKS first (both, MB9), then the row: insert, or read FOR UPDATE and decide (§3b.1, MB16).
      const subject = p.caller.kind === 'user' ? p.caller.id : undefined;
      refuseOwnerMarked(orgId, await readOwnerMarksIn(q, orgId, subject), subject);
      const key = { org_id: orgId, thread_id: p.threadId };
      const owner = p.caller.kind === 'user' ? { owner_kind: 'user', owner_subject_id: p.caller.id } : { owner_kind: p.caller.kind === 'staff' ? 'staff' : 'anonymous', owner_subject_id: null };
      const won = await firstWinsInsert(q, { table: 'threads', key, values: {
        state: 'live', ...owner, owner_backfilled: false, owner_underivable: false, owner_assigned: false, title: p.title ?? null, metadata: payloadJson(p.metadata),
        incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW,
      } });
      let row = await lockThreadIn(q, orgId, p.threadId, 'exclusive');
      if (won === 'inserted') return { row: row!, created: true };
      if (row!.state !== 'live') throw new ThreadMissingError(p.threadId, row!.state === 'building' ? 'building' : 'deleting');
      const decision = threadOwnerDecision(p.threadId, { ownerKind: row!.ownerKind, subjectId: row!.ownerSubjectId }, p.caller);
      if (decision.write) {
        const w = decision.write;
        // The claim of an anonymous row moves `updated_at`, as today's ownerless record takes its owner (AM:1043).
        await q.query(
          `UPDATE ${t('threads')} SET owner_kind = $1, owner_subject_id = $2, updated_at = ${d.storeNow}${w.flags ? `, owner_backfilled = ${d.boolParam('$5')}, owner_underivable = ${d.boolParam('$5')}` : ''} WHERE org_id = $3 AND thread_id = $4 AND owner_kind = 'anonymous'`,
          [w.ownerKind, w.subjectId, orgId, p.threadId, ...(w.flags ? [d.bindBool(true)] : [])],
        );
        row = await lockThreadIn(q, orgId, p.threadId, 'exclusive');
      }
      return { row: row!, created: false };
    }),

    async thread(orgId, threadId) {
      const r = await engine.query(`SELECT ${THREAD_COLS(d).join(', ')} FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
      return r.rows[0] ? threadOf(d, r.rows[0]) : undefined;
    },
    async threads(orgId, q) {
      const params: unknown[] = [orgId];
      let where = `org_id = $1 AND state = 'live'`;
      if (q.owner === null) where += ' AND owner_subject_id IS NULL';
      else if (q.owner !== undefined) { params.push(q.owner); where += ` AND owner_subject_id = $${params.length}`; }
      const order = q.order === 'activity' ? 'last_activity_at DESC, thread_id DESC' : 'updated_at DESC, thread_id ASC';
      const page = q.limit !== undefined ? ` LIMIT ${Math.trunc(q.limit)} OFFSET ${Math.trunc(q.offset ?? 0)}` : '';
      const r = await engine.query(`SELECT ${THREAD_COLS(d).join(', ')} FROM ${t('threads')} WHERE ${where} ORDER BY ${order}${page}`, params);
      return r.rows.map((x) => threadOf(d, x));
    },
    async countThreads(orgId, owner) {
      const params: unknown[] = [orgId];
      let where = `org_id = $1 AND state = 'live'`;
      if (owner === null) where += ' AND owner_subject_id IS NULL';
      else if (owner !== undefined) { params.push(owner); where += ' AND owner_subject_id = $2'; }
      const r = await engine.query(`SELECT COUNT(*) AS n FROM ${t('threads')} WHERE ${where}`, params);
      return d.readInt(r.rows[0]!.n)!;
    },
    updateThread: (orgId, threadId, set) => tx('memory.updateThread', async (q) => {
      // "rename a thread": `UPDATE … WHERE state = 'live'`, `updated_at` moved (§3b.1); 0 rows: the thread does not exist.
      const params: unknown[] = [orgId, threadId];
      const cols: string[] = [`updated_at = ${d.storeNow}`];
      if (set.title !== undefined) { params.push(set.title); cols.push(`${d.id('title')} = $${params.length}`); }
      if (set.metadata !== undefined) { params.push(payloadJson(set.metadata)); cols.push(`metadata = $${params.length}`); }
      q.locks.note('threads', [orgId, threadId], 'exclusive');
      const u = await q.query(`UPDATE ${t('threads')} SET ${cols.join(', ')} WHERE org_id = $1 AND thread_id = $2 AND state = 'live'`, params);
      return u.rowCount === 1 ? lockThreadIn(q, orgId, threadId, 'exclusive') : undefined;
    }),
    assignOwner: (orgId, threadId, subjectId) => tx('memory.assignThreadOwner', async (q) => {
      refuseOwnerMarked(orgId, await readOwnerMarksIn(q, orgId, subjectId), subjectId);
      const row = await lockThreadIn(q, orgId, threadId, 'exclusive');
      if (!row || row.state !== 'live') return 'gone' as const;
      if (row.ownerSubjectId !== null) throw new ThreadAlreadyOwnedError(threadId, row.ownerSubjectId, subjectId);
      const u = await q.query(
        `UPDATE ${t('threads')} SET owner_kind = 'user', owner_subject_id = $3, owner_assigned = ${d.boolParam('$4')} WHERE org_id = $1 AND thread_id = $2 AND state = 'live' AND owner_subject_id IS NULL`,
        [orgId, threadId, subjectId, d.bindBool(true)],
      );
      return u.rowCount === 1 ? 'assigned' as const : 'gone' as const;
    }),

    async messages(orgId, threadId, q) {
      const params: unknown[] = [orgId, threadId];
      let where = 'org_id = $1 AND thread_id = $2';
      if (q.before !== undefined) { params.push(d.bindInt(q.before)); where += ' AND seq < $3'; }
      const r = await engine.query(`SELECT ${msgCols} FROM ${t('messages')} WHERE ${where} ORDER BY seq ${q.desc ? 'DESC' : 'ASC'} LIMIT ${Math.trunc(q.limit)} OFFSET ${Math.trunc(q.offset ?? 0)}`, params);
      return r.rows.map((x) => msgOf(threadId, x));
    },
    async countMessages(orgId, threadId) {
      const r = await engine.query(`SELECT COUNT(*) AS n FROM ${t('messages')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
      return d.readInt(r.rows[0]!.n)!;
    },

    truncate: (orgId, threadId, cut) => tx('memory.truncate', async (q) => {
      // P11, ONE transaction. 1: the thread FOR UPDATE, not `live` refuses.
      const th = await lockThreadIn(q, orgId, threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'not-live' as const;
      const del = async (table: string, where: string, params: unknown[]) => { q.locks.note(table, [orgId, threadId], 'exclusive'); return (await q.query(`DELETE FROM ${t(table)} WHERE ${where}`, params)).rowCount; };
      // 2, 3: the messages above the cut, and the turn batches that reach above it (`seq_to` inclusive).
      const removed = await del('messages', 'org_id = $1 AND thread_id = $2 AND seq > $3', [orgId, threadId, d.bindInt(cut)]);
      await del('message_batches', `org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = 'turn' AND seq_to > $3`, [orgId, threadId, d.bindInt(cut)]);
      // 4: the observations over a deleted message (both levels; a range-less one only when the thread is cleared, as today), and their vectors.
      const goneWhere = `org_id = $1 AND thread_id = $2 AND (to_seq > $3${cut === 0 ? ' OR to_seq IS NULL' : ''})`;
      const gone = (await q.query(`SELECT ${obsCols} FROM ${t('observations')} WHERE ${goneWhere}`, [orgId, threadId, d.bindInt(cut)])).rows.map(obsOf);
      if (gone.length) {
        await del('observations', goneWhere, [orgId, threadId, d.bindInt(cut)]);
        const ids = gone.map((o) => observationVectorId(threadId, o.level, o.seq));
        await del('vectors', `org_id = $1 AND thread_id = $2 AND vector_id IN (${ids.map((_, k) => `$${k + 3}`).join(', ')})`, [orgId, threadId, ...ids]);
        // 5: un-condense what a deleted reflection had condensed (either level, today's ids).
        for (const o of gone.filter((x) => x.level === 1)) {
          for (const id of Array.isArray(o.sourceIds) ? o.sourceIds : []) {
            const m = /^obs-(r?)(\d+)$/.exec(String(id));
            if (!m) continue;
            await q.query(`UPDATE ${t('observations')} SET condensed = ${d.boolParam('$5')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('level')} = $3 AND seq = $4`,
              [orgId, threadId, d.bindInt(m[1] ? 1 : 0), d.bindInt(Number(m[2])), d.bindBool(false)]);
          }
        }
      }
      // 6: the thread's observer and reflector steps from the lowest deleted row of each level, and the in-flight ones.
      const low = (lv: number) => Math.min(...gone.filter((o) => o.level === lv).map((o) => o.seq), Number.POSITIVE_INFINITY);
      const steps = (await q.query(`SELECT step_key FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'thread' AND owner_id = $2`, [orgId, threadId])).rows.map((x) => d.readText(x.step_key)!);
      const doomed = steps.filter((k) => {
        const m = /^(observe|reflect):(\d+)$/.exec(k);
        if (!m) return false;
        const n = Number(m[2]);
        return m[1] === 'observe' ? n >= low(0) || n === th.omObserveSeq : n >= low(1) || n === th.omReflectSeq;
      });
      for (const k of doomed) await del('steps', `org_id = $1 AND owner_kind = 'thread' AND owner_id = $2 AND step_key = $3`, [orgId, threadId, k]);
      // 7: the counters: observed back to the highest remaining level-0 row (never above the cut), both builders moved on.
      const hi = await q.query(`SELECT MAX(to_seq) AS hi FROM ${t('observations')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('level')} = 0`, [orgId, threadId]);
      const observed = Math.min(d.readInt(hi.rows[0]?.hi) ?? 0, cut);
      await q.query(`UPDATE ${t('threads')} SET om_observed_seq = $3, om_observe_seq = om_observe_seq + 1, om_reflect_seq = om_reflect_seq + 1 WHERE org_id = $1 AND thread_id = $2`,
        [orgId, threadId, d.bindInt(observed)]);
      return removed;
    }),

    async wmRead(orgId, s) {
      const r = await engine.query(`SELECT ${d.jsonRead('data')}, rev FROM ${t('working_memory')} WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3`, [orgId, s.kind, s.id]);
      return r.rows[0] ? { data: payloadParse(d.readText(r.rows[0].data)), rev: d.readInt(r.rows[0].rev)! } : undefined;
    },
    wmWrite: (orgId, s, p) => tx('memory.updateWorkingMemory', async (q) => {
      // P7 step 3: the owner's marks (subject scope), the run FOR SHARE when in a run, the thread FOR SHARE (thread scope).
      if (s.kind === 'subject') refuseOwnerMarked(orgId, await readOwnerMarksIn(q, orgId, s.id), s.id);
      if (p.runId !== undefined) await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: p.runId }, mode: 'shared', columns: ['run_id'] });
      if (s.kind === 'thread') {
        const th = await lockThreadIn(q, orgId, s.id, 'shared');
        if (!th || th.state !== 'live') return 'not-live' as const;
      }
      // Step 4: absent, the first-wins insert at rev 1; present, the update conditional on the rev read.
      if (p.rev === undefined) {
        const won = await firstWinsInsert(q, { table: 'working_memory', key: { org_id: orgId, scope_kind: s.kind, scope_id: s.id }, values: { data: payloadText(p.data), rev: 1n, updated_at: STORE_NOW } });
        return won === 'inserted' ? 'written' as const : 'lost' as const;
      }
      q.locks.note('working_memory', [orgId, s.kind, s.id], 'exclusive');
      const u = await q.query(`UPDATE ${t('working_memory')} SET data = $4, rev = $5, updated_at = ${d.storeNow} WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3 AND rev = $6`,
        [orgId, s.kind, s.id, payloadText(p.data), d.bindInt(p.rev + 1), d.bindInt(p.rev)]);
      return u.rowCount === 1 ? 'written' as const : 'lost' as const;
    }),
    wmDelete: (orgId, s) => tx('memory.deleteWorkingMemory', async (q) => {
      q.locks.note('working_memory', [orgId, s.kind, s.id], 'exclusive');
      return (await q.query(`DELETE FROM ${t('working_memory')} WHERE org_id = $1 AND scope_kind = $2 AND scope_id = $3`, [orgId, s.kind, s.id])).rowCount === 1;
    }),

    commitObservation: (orgId, p) => tx('memory.commitObservation', async (q) => {
      // P5 step 3: the thread FOR UPDATE, the counters moved under their own condition, the row at the new `pos`.
      const th = await lockThreadIn(q, orgId, p.threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'moved' as const;
      refuseObservedPastEnd(th, p);
      const u = await q.query(
        `UPDATE ${t('threads')} SET om_observed_seq = $3, om_observe_seq = $4, om_next_pos = om_next_pos + 1 WHERE org_id = $1 AND thread_id = $2 AND state = 'live' AND om_observe_seq = $5 AND om_observed_seq = $6`,
        [orgId, p.threadId, d.bindInt(p.toSeq), d.bindInt(p.n + 1), d.bindInt(p.n), d.bindInt(p.fromSeq - 1)],
      );
      if (u.rowCount !== 1) return 'moved' as const;
      await insertObservation(q, orgId, p.threadId, { level: 0, seq: p.n, text: p.text, fromSeq: p.fromSeq, toSeq: p.toSeq, sourceIds: p.sourceIds, condensed: false, pending: p.pending, pos: th.omNextPos + 1 });
      return 'committed' as const;
    }),
    commitReflection: (orgId, p) => tx('memory.commitReflection', async (q) => {
      // P6: the thread FOR UPDATE, `om_reflect_seq` moved under its condition, the level-1 row, then the rows it condensed.
      const th = await lockThreadIn(q, orgId, p.threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'moved' as const;
      const u = await q.query(`UPDATE ${t('threads')} SET om_reflect_seq = $3, om_next_pos = om_next_pos + 1 WHERE org_id = $1 AND thread_id = $2 AND state = 'live' AND om_reflect_seq = $4`,
        [orgId, p.threadId, d.bindInt(p.m + 1), d.bindInt(p.m)]);
      if (u.rowCount !== 1) return 'moved' as const;
      await insertObservation(q, orgId, p.threadId, { level: 1, seq: p.m, text: p.text, fromSeq: p.fromSeq, toSeq: p.toSeq, sourceIds: p.sourceIds, condensed: false, pending: p.pending, pos: th.omNextPos + 1 });
      for (const c of p.condense) {
        await q.query(`UPDATE ${t('observations')} SET condensed = ${d.boolParam('$5')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('level')} = $3 AND seq = $4`,
          [orgId, p.threadId, d.bindInt(c.level), d.bindInt(c.seq), d.bindBool(true)]);
      }
      return 'committed' as const;
    }),
    async observations(orgId, threadId, pendingOnly) {
      const r = await engine.query(
        `SELECT ${obsCols} FROM ${t('observations')} WHERE org_id = $1 AND thread_id = $2${pendingOnly !== undefined ? ` AND vector_state = 'pending' AND condensed = ${d.boolParam('$3')}` : ''} ORDER BY pos${pendingOnly !== undefined ? ` LIMIT ${Math.trunc(pendingOnly)}` : ''}`,
        pendingOnly !== undefined ? [orgId, threadId, d.bindBool(false)] : [orgId, threadId],
      );
      return r.rows.map(obsOf);
    },
    putObservations: (orgId, threadId, rows) => tx('memory.putObservations', async (q) => {
      // §9g.3 (4b): the thread's whole set replaced under its row FOR UPDATE: DELETE, then INSERT, `pos` = index + 1.
      const th = await lockThreadIn(q, orgId, threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'not-live' as const;
      q.locks.note('observations', [orgId, threadId], 'exclusive');
      await q.query(`DELETE FROM ${t('observations')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
      for (let n = 0; n < rows.length; n++) {
        const o = rows[n]!;
        await insertObservation(q, orgId, threadId, { ...o, pending: false, pos: n + 1 });
      }
      await q.query(`UPDATE ${t('threads')} SET om_next_pos = $3 WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId, d.bindInt(rows.length)]);
      return 'written' as const;
    }),
    observationVector: (orgId, threadId, level, seq, v) => tx('memory.observationVector', async (q) => {
      // P8: the thread FOR SHARE (not `live` refuses), its row set `done` (the row's own lock), then the label-checked write.
      const th = await lockThreadIn(q, orgId, threadId, 'shared');
      if (!th || th.state !== 'live') return 'not-live' as const;
      q.locks.note('observations', [orgId, threadId, level, seq], 'exclusive');
      const u = await q.query(`UPDATE ${t('observations')} SET vector_state = 'done' WHERE org_id = $1 AND thread_id = $2 AND ${d.id('level')} = $3 AND seq = $4 AND vector_state = 'pending'`,
        [orgId, threadId, d.bindInt(level), d.bindInt(seq)]);
      if (u.rowCount !== 1) {
        const r = await q.query(`SELECT 1 AS found FROM ${t('observations')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('level')} = $3 AND seq = $4`, [orgId, threadId, d.bindInt(level), d.bindInt(seq)]);
        return r.rows.length ? 'done' as const : 'gone' as const;
      }
      await labelledVectorIn(q, orgId, v);
      return 'written' as const;
    }),
    writeVector: (orgId, v) => tx('memory.writeVector', async (q) => {
      // A document: the owner's marks first (the person's when labelled, the organization's), then the labelled write.
      refuseOwnerMarked(orgId, await readOwnerMarksIn(q, orgId, v.subjectId ?? undefined), v.subjectId ?? undefined);
      await labelledVectorIn(q, orgId, v);
    }),
    async vectorCandidates(orgId, q) {
      const { where, params } = vectorWhereSql(d, orgId, q);
      const r = await engine.query(`SELECT org_id, vector_id, ${d.id('namespace')}, subject_id, shared, thread_id, ${d.id('text')}, ${d.jsonRead('embedding')}, ${d.jsonRead('metadata')} FROM ${t('vectors')} WHERE ${where}`, params);
      return r.rows.map((x): VectorRow => ({
        orgId: d.readText(x.org_id)!, vectorId: d.readText(x.vector_id)!, namespace: d.readText(x.namespace), subjectId: d.readText(x.subject_id), shared: d.readBool(x.shared)!, threadId: d.readText(x.thread_id),
        text: d.readText(x.text), embedding: parse(d.readText(x.embedding)) as number[], metadata: payloadParse(d.readText(x.metadata)),
      }));
    },
    writeVectors: (orgId, vs) => tx('memory.writeVectors', async (q) => {
      for (const subject of new Set(vs.map((v) => v.subjectId ?? undefined))) refuseOwnerMarked(orgId, await readOwnerMarksIn(q, orgId, subject), subject);
      const one = await q.query(`SELECT ${d.jsonRead('embedding')} FROM ${t('vectors')} WHERE org_id = $1 LIMIT 1`, [orgId]);
      const held = one.rows[0] ? (parse(d.readText(one.rows[0].embedding)) as number[]).length : undefined;
      for (const v of vs) if (held !== undefined && v.embedding.length !== held) throw new VectorDimensionMismatch(held, v.embedding.length);
      for (const v of vs) await labelledVectorIn(q, orgId, v);
    }),
    async vectorLength(orgId) {
      const one = await engine.query(`SELECT ${d.jsonRead('embedding')} FROM ${t('vectors')} WHERE org_id = $1 LIMIT 1`, [orgId]);
      return one.rows[0] ? (parse(d.readText(one.rows[0].embedding)) as number[]).length : undefined;
    },
    deleteVectorsWhere: (orgId, w, match) => tx('memory.deleteVectorsWhere', async (q) => {
      const { where, params } = vectorWhereSql(d, orgId, w);
      const rows = (await q.query(`SELECT org_id, vector_id, ${d.jsonRead('metadata')} FROM ${t('vectors')} WHERE ${where}`, params)).rows
        .filter((x) => match === undefined || match(payloadParse(d.readText(x.metadata))));
      let n = 0;
      for (const x of rows) {
        const o = d.readText(x.org_id)!; const id = d.readText(x.vector_id)!;
        q.locks.note('vectors', [o, id], 'exclusive');
        n += (await q.query(`DELETE FROM ${t('vectors')} WHERE org_id = $1 AND vector_id = $2`, [o, id])).rowCount;
      }
      return n;
    }),
    deleteVectors: (orgId, ids, namespace) => tx('memory.deleteVectors', async (q) => {
      if (!ids.length) return 0;
      const params: unknown[] = [orgId, ...ids];
      let where = `org_id = $1 AND vector_id IN (${ids.map((_, k) => `$${k + 2}`).join(', ')})`;
      if (namespace !== undefined) { params.push(namespace); where += ` AND ${d.id('namespace')} = $${params.length}`; }
      for (const id of ids) q.locks.note('vectors', [orgId, id], 'exclusive');
      return (await q.query(`DELETE FROM ${t('vectors')} WHERE ${where}`, params)).rowCount;
    }),

    threadRunFlags: (orgId, threadId) => runFlags(engine, orgId, threadId),
    purgeStart: (orgId, threadId, o) => tx('memory.purgeStart', async (q) => {
      // P14's START, ONE transaction (MB4): threads FOR UPDATE; the held and in-flight checks, plain reads; the mark.
      const th = await lockThreadIn(q, orgId, threadId, 'exclusive');
      if (o.buildingHorizonMs !== undefined) {
        if (!th || th.state !== 'building') return { outcome: 'not-building' as const };
        const r = await q.query(`SELECT CASE WHEN last_activity_at <= ${d.plusMs(d.storeNow, String(-o.buildingHorizonMs))} THEN 1 ELSE 0 END AS past FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
        if (Number(r.rows[0]?.past) !== 1) return { outcome: 'not-building' as const };
      }
      if (o.idle) {
        // `sweepThreads`' pick repeated under the lock: still `live` and idle past the horizon (a turn since keeps it), or
        // `deleting` (a sweep or a purge stopped after its mark; the mark is never put back, so the sweep finishes it).
        if (!th || th.state === 'building') return { outcome: 'not-building' as const };
        const r = th.state === 'deleting' ? { rows: [{ past: 1 }] } : await q.query(`SELECT CASE WHEN last_activity_at <= ${idleCutoff(o.idle)} THEN 1 ELSE 0 END AS past FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
        if (Number(r.rows[0]?.past) !== 1) return { outcome: 'not-building' as const };
      }
      const runs = await runFlags(q, orgId, threadId);
      if (runs.some((r) => r.held) || (!o.allowInFlight && runs.some((r) => r.inFlight))) return { outcome: 'refused' as const, runs };
      // THE AGE SWEEP keeps what the run sweep keeps (one rule): a run waiting on a person (suspended, an outcome question
      // open, a call awaiting an answer) keeps its thread. An explicit purge stays a purge.
      if (o.idle && runs.some((r) => r.waits)) return { outcome: 'refused' as const, runs };
      if (!th) return { outcome: 'no-thread' as const, runs };
      if (th.state !== 'deleting') await q.query(`UPDATE ${t('threads')} SET state = 'deleting' WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
      return { outcome: 'marked' as const, runs };
    }),
    treeHolders: (orgId, runIds) => treeHoldersPath(cancel.engine(orgId), runIds),
    unfinishedUnder: (orgId, runIds) => unfinishedUnderPath(cancel.engine(orgId), runIds),
    purgeRun: (orgId, runId, sides, ttlMs, tomb) => purgePath(cancel.engine(orgId), runId, sides, ttlMs, tomb, true), // a thread's own rule for a run in flight was asked first
    purgeBatch: async (orgId, threadId, table, batch, absent) => (await tablesOf(engine)).has(table) ? tx(`memory.purge.${table}`, async (q) => {
      const spec = PURGE_KEYS[table];
      // `absent` (ops.ts purgeTables): only while the thread has no row, decided in the DELETE's own statement.
      const noThread = `NOT EXISTS (SELECT 1 FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2)`;
      if (absent) {
        q.locks.note('threads', [orgId, threadId], 'shared');
        if ((await q.query(`SELECT 1 AS found FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId])).rows.length) return -1;
      }
      const where = absent ? `${spec.where(d)} AND ${noThread}` : spec.where(d);
      const cols = spec.key.map((c) => d.id(c));
      const found = (await q.query(`SELECT ${cols.join(', ')} FROM ${t(table)} WHERE ${where} LIMIT ${Math.trunc(batch)}`, [orgId, threadId])).rows;
      if (!found.length) return 0;
      const params: unknown[] = [orgId, threadId];
      const groups = found.map((x) => `(${spec.key.map((c) => {
        const v = x[c];
        params.push(spec.bytes?.includes(c) ? d.bindBytes(d.readBytes(v)!) : v);
        q.locks.note(table, [orgId, threadId, c, String(v)], 'exclusive');
        return `${d.id(c)} = $${params.length}`;
      }).join(' AND ')})`);
      const n = (await q.query(`DELETE FROM ${t(table)} WHERE ${where} AND (${groups.join(' OR ')})`, params)).rowCount;
      return absent && n === 0 ? -1 : n;
    }) : 0, // PACKAGE-GATED: a table of a package this store does not hold has no rows of the thread.
    async purgeEvidence(orgId, threadId) {
      if (!(await tablesOf(engine)).has('suggestion_evidence')) return 0;
      const r = await system.suggPurgeThread(orgId, threadId);
      return r.evidence;
    },
    deleteThreadRow: (orgId, threadId) => tx('memory.purge.threads', async (q) => {
      q.locks.note('threads', [orgId, threadId], 'exclusive');
      return (await q.query(`DELETE FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId])).rowCount;
    }),
    threadState: (orgId, threadId) => tx('memory.purgeThreadState', async (q) => {
      // W31m: the thread step alone. Every `call_claims` row of the thread's scope (THE ROW, every state, and the side
      // and mark rows `dup`, `sem`, `semtomb`, `semjudge`), their late reports, and the thread's semantic pairs.
      const del = async (table: string, where: string) => { q.locks.note(table, [orgId, 'thread', threadId], 'exclusive'); return (await q.query(`DELETE FROM ${t(table)} WHERE ${where}`, [orgId, threadId])).rowCount; };
      const n = await del('call_claims', "org_id = $1 AND scope_kind = 'thread' AND scope_id = $2");
      await del('tool_call_late_reports', "org_id = $1 AND scope_kind = 'thread' AND scope_id = $2");
      return n + await del('semantic_pairs', 'org_id = $1 AND thread_id = $2');
    }),
    async stateThreads(orgId) {
      // The threads whose scope holds state: `call_claims` rows of the thread scope, their late reports, semantic pairs.
      const r = await engine.query(
        `SELECT scope_id AS t FROM ${t('call_claims')} WHERE org_id = $1 AND scope_kind = 'thread' UNION SELECT scope_id FROM ${t('tool_call_late_reports')} WHERE org_id = $1 AND scope_kind = 'thread' AND scope_id IS NOT NULL `
        + `UNION SELECT thread_id FROM ${t('semantic_pairs')} WHERE org_id = $1`, [orgId]);
      return r.rows.map((x) => d.readText(x.t)!).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async buildingThreads(orgId, horizonMs, limit) {
      const r = await engine.query(`SELECT thread_id FROM ${t('threads')} WHERE org_id = $1 AND state = 'building' AND last_activity_at <= ${d.plusMs(d.storeNow, String(-horizonMs))} ORDER BY last_activity_at LIMIT ${Math.trunc(limit)}`, [orgId]);
      return r.rows.map((x) => d.readText(x.thread_id)!);
    },
    async idleThreads(orgId, pick, limit) {
      const r = await engine.query(`SELECT thread_id FROM ${t('threads')} WHERE org_id = $1 AND ((state = 'live' AND last_activity_at <= ${idleCutoff(pick)}) OR state = 'deleting') ORDER BY last_activity_at, thread_id LIMIT ${Math.trunc(limit)}`, [orgId]);
      return r.rows.map((x) => d.readText(x.thread_id)!);
    },
    ...sqlCopies(engine, keys),
    ...sqlBuilders(engine, keys),
  };
}

export { Rollback as MemoryRollback };

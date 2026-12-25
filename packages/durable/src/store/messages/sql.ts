// The messages domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite): plan A5b's write-ahead of the
// user's message (§3b P1), the input freeze (MB11, MC11), THE APPEND MARKERS, and the in-transaction half that
// "complete" calls (§3b P2).
//
// THE LOCK ORDER (R13; §3b.3): `runs` (FOR SHARE: the write-ahead writes nothing of the run's row; FOR UPDATE where a
// row writes it), `threads` FOR UPDATE, `message_batches` (first wins), `messages`, the thread's update, then the run's
// own child row `run_details` (THE FREEZE). A message's number comes from `threads.next_seq` under the thread's row lock
// (§8b (b)): never `MAX(seq) + 1`, never reused.
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { later } from '../sql-dialect/dialect.js';
import { STORE_NOW, displayMillis } from '../time.js';
import { payloadOf, payloadOrAbsent, payloadText, payloadTextOrNull } from '../values.js';
import { StoreValueError } from '../errors.js';
import { stepRunIn } from '../steps/sql.js';
import { mergedProvenance } from '../tool-calls/rules.js';
import type { KeyRing } from '../keys.js';
import type { MessagesImpl } from './ops.js';
import type { AppendClaimAnswer, FreezeAnswer, FreezeValues, MessageInput, MessageRow, TurnHalf, WriteAheadAnswer } from './types.js';

class Rollback<T> { constructor(readonly answer: T) {} }
const jsonText = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));
const parseJson = (v: unknown): unknown => (v === null || v === undefined ? undefined : JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));
/** JSON text in one canonical form (object keys in code-unit order): a MySQL/MariaDB JSON column hands back its own. */
const canonicalJson = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]`
  : v !== null && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`
  : JSON.stringify(v);
/** Whether a stored JSON column holds the same value as `wanted` (text equal, or equal once both are in canonical form). */
const sameJsonText = (stored: string | null, wanted: string): boolean =>
  stored !== null && (stored === wanted || canonicalJson(JSON.parse(stored)) === canonicalJson(JSON.parse(wanted)));
// A message's content and metadata and the frozen input are opaque payloads: the payload codec (PL132); the embedding
// (numbers), the memory layout (ids, numbers) and the taint provenance (plain JSON) stay plain JSON.

/** The thread's row `FOR UPDATE` (§3b P1 step 2): its next number, or undefined when it is absent or not `live` (C3). */
export async function lockLiveThreadIn(tx: SqlTx, orgId: string, threadId: string): Promise<number | undefined> {
  const r = await lockedRead(tx, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive', columns: ['next_seq', 'state'] });
  if (!r || tx.dialect.readText(r.state) !== 'live') return undefined;
  return tx.dialect.readInt(r.next_seq)!;
}

/**
 * One half of a turn under the thread's lock (§3b P1 steps 3–4, P2): its batch first wins (`seq_from = :n`,
 * `seq_to = :n + k − 1`; an empty half is a batch with no rows, MB13), then its k messages. `stored` false: the batch
 * was there (a retry), nothing written and no number used.
 */
export async function appendHalfIn(tx: SqlTx, orgId: string, threadId: string, runId: string | null, half: TurnHalf, n: number): Promise<{ stored: boolean; seqFrom: number; seqTo: number }> {
  const d = tx.dialect;
  const k = half.messages.length;
  const won = await firstWinsInsert(tx, { table: 'message_batches', key: { org_id: orgId, thread_id: threadId, kind: 'turn', batch_key: half.batchKey }, values: {
    seq_from: d.bindInt(n), seq_to: d.bindInt(n + k - 1), created_at: STORE_NOW,
  } });
  if (won === 'existed') {
    // Where it was stored is for the transaction's answer, not for its next statement: filled in before the commit.
    const was = { stored: false, seqFrom: 0, seqTo: 0 };
    await later(tx, tx.query(`SELECT seq_from, seq_to FROM ${d.table('message_batches')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = 'turn' AND batch_key = $3`, [orgId, threadId, half.batchKey]),
      (r) => { was.seqFrom = d.readInt(r.rows[0]!.seq_from)!; was.seqTo = d.readInt(r.rows[0]!.seq_to)!; });
    return was;
  }
  await insertMessagesIn(tx, orgId, threadId, runId, half.messages, n);
  return { stored: true, seqFrom: n, seqTo: n + k - 1 };
}

/** The k messages from `seq = n` on, under the thread's lock (`run_id` NULL for a plain append). */
export async function insertMessagesIn(tx: SqlTx, orgId: string, threadId: string, runId: string | null, messages: readonly MessageInput[], n: number): Promise<void> {
  const d = tx.dialect;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    tx.locks.note('messages', [orgId, threadId, n + i], 'exclusive');
    await later(tx, tx.query(
      `INSERT INTO ${d.table('messages')} (org_id, thread_id, seq, run_id, ${d.id('role')}, content, ${d.id('text')}, embedding, metadata, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${d.storeNow})`,
      [orgId, threadId, d.bindInt(n + i), runId, m.role, payloadText(m.content ?? null), m.text ?? null, jsonText(m.embedding), payloadTextOrNull(m.metadata ?? undefined)],
    ), { rows: 1 });
  }
}

/** The thread's per-message update (§3b P1 step 5, P2): `next_seq`, `last_activity_at`, the title when NULL, the taint provenance. */
export async function advanceThreadIn(tx: SqlTx, orgId: string, threadId: string, nextSeq: number, o: { title?: string; taintHashes?: readonly string[] } = {}): Promise<void> {
  const d = tx.dialect;
  const params: unknown[] = [orgId, threadId, d.bindInt(nextSeq)];
  let extra = '';
  if (o.title !== undefined) { params.push(o.title); extra += `, title = COALESCE(title, $${params.length})`; }
  if (o.taintHashes !== undefined && o.taintHashes.length > 0) {
    // The thread's row is held FOR UPDATE by this transaction: its two provenance columns read and merged (MB11).
    const r = await tx.query(`SELECT ${d.jsonRead('taint_prov')}, taint_prov_overflow FROM ${d.table('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
    const stored = r.rows[0] ? parseJson(d.readText(r.rows[0].taint_prov)) as string[] | undefined : undefined;
    const next = mergedProvenance(Array.isArray(stored) ? { hashes: stored, overflow: d.readBool(r.rows[0]!.taint_prov_overflow) === true } : undefined, o.taintHashes);
    params.push(JSON.stringify(next.hashes)); extra += `, taint_prov = $${params.length}`;
    params.push(d.bindBool(next.overflow)); extra += `, taint_prov_overflow = ${d.boolParam(`$${params.length}`)}`;
  }
  // Under the lock of the thread's read this cannot match 0 rows; if it does, the whole transaction rolls back (C3).
  await later(tx, tx.query(`UPDATE ${d.table('threads')} SET next_seq = $3, last_activity_at = ${d.storeNow}${extra} WHERE org_id = $1 AND thread_id = $2 AND state = 'live'`, params),
    (u) => { if (u.rowCount !== 1) throw new TypeError('@gnldev/durable: the thread row changed under its lock'); });
}

/**
 * THE FREEZE (§8; MB11, PL95b, PL98a, PL98b, PL98i): `run_details.input` and `memory_layout` first wins
 * (`WHERE input IS NULL`), the same statement writing `actor`, `starter`, `origin`, `input_at = STORE_NOW()` and the
 * work key's columns only where they are still NULL. True when this call froze it.
 */
export async function freezeIn(tx: SqlTx, orgId: string, runId: string, f: FreezeValues): Promise<boolean> {
  const d = tx.dialect;
  tx.locks.note('run_details', [orgId, runId], 'exclusive');
  const u = await tx.query(
    `UPDATE ${d.table('run_details')} SET ${d.id('input')} = $3, memory_layout = $4, actor = $5, starter = $6, origin = $7, input_at = ${d.storeNow}, `
    + `work_key = COALESCE(work_key, $8), work_key_hash = COALESCE(work_key_hash, $9), work_scope = COALESCE(work_scope, $10), work_scope_kind = COALESCE(work_scope_kind, $11), `
    + `input_hash = COALESCE(input_hash, $12), input_hash_form = COALESCE(input_hash_form, $13) `
    + `WHERE org_id = $1 AND run_id = $2 AND ${d.id('input')} IS NULL`,
    [orgId, runId, payloadText(f.input), jsonText(f.memoryLayout), f.actor ?? null, f.starter ?? null, f.origin ?? null, f.workKey ?? null,
      f.workKeyHash ? d.bindBytes(f.workKeyHash) : null, f.workScope ?? null, f.workScopeKind ?? null,
      f.inputHash ? d.bindBytes(f.inputHash.hash as Uint8Array) : null, f.inputHash?.form ?? null],
  );
  return u.rowCount === 1;
}

/** THE APPEND MARKERS: a `pending` claim older than this is stale and taken over (`MEM_APPEND_TTL_MS`). */
export const APPEND_STALE_MS = 60_000;

export function sqlMessages(engine: SqlEngine, _keys: KeyRing): MessagesImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (tx: SqlTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });
  const cols = (h: 'user' | 'produced') => (h === 'user' ? ['user_append_state', 'user_append_at'] as const : ['produced_append_state', 'produced_append_at'] as const);
  return {
    writeAhead: (orgId, p) => tx('messages.writeAhead', async (q): Promise<WriteAheadAnswer> => {
      // HOLDER STATE (R13): the run's row FOR SHARE, this attempt, no final ending.
      const run = await stepRunIn(q, orgId, p.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' };
      if (run.final) return { outcome: 'ended' };
      const n = await lockLiveThreadIn(q, orgId, p.threadId);
      if (n === undefined) throw new Rollback({ outcome: 'thread-not-live' as const });
      const h = await appendHalfIn(q, orgId, p.threadId, p.runId, p.user, n);
      if (h.stored) await advanceThreadIn(q, orgId, p.threadId, n + p.user.messages.length, { ...(p.title !== undefined ? { title: p.title } : {}), ...(p.taintHashes !== undefined ? { taintHashes: p.taintHashes } : {}) });
      const frozen = p.freeze ? await freezeIn(q, orgId, p.runId, p.freeze) : false;
      return { outcome: h.stored ? 'stored' : 'already', seqFrom: h.seqFrom, seqTo: h.seqTo, frozen };
    }),

    freeze: (orgId, p) => tx('messages.freezeInput', async (q): Promise<FreezeAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'shared');
      if (!run) return 'no-run';
      if (run.epoch !== p.attemptEpoch) return 'stale';
      if (run.final) return 'ended';
      return (await freezeIn(q, orgId, p.runId, p.freeze)) ? 'frozen' : 'kept';
    }),

    claimAppend: (orgId, p) => tx('messages.claimAppend', async (q): Promise<AppendClaimAnswer> => {
      // The run's row FOR UPDATE (this transaction writes it); holder state. No feed row: the markers are on THE RULE's exclusion list.
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return 'no-run';
      if (run.epoch !== p.attemptEpoch) return 'stale';
      if (run.final) return 'ended';
      const [st, at] = cols(p.half);
      const r = await q.query(`SELECT ${st} AS st, ${d.exactTimeRead(at)} AS at, CASE WHEN ${at} IS NOT NULL AND ${d.plusMs(at, String(APPEND_STALE_MS))} < ${d.storeNow} THEN 1 ELSE 0 END AS stale FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
      const x = r.rows[0]!;
      const state = d.readText(x.st);
      if (state === 'done') return 'done';
      if (state === 'none') {
        await q.query(`UPDATE ${t('runs')} SET ${st} = 'pending', ${at} = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND ${st} = 'none'`, [orgId, p.runId]);
        return 'claimed';
      }
      if (Number(x.stale) !== 1) return 'busy';
      // A stale `pending` claim is taken over by one taker: `WHERE … AND <half>_append_at = :seen` (today `putIfMatch`).
      const u = await q.query(`UPDATE ${t('runs')} SET ${at} = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND ${st} = 'pending' AND ${at} = ${d.exactTimeBind('$3')}`, [orgId, p.runId, d.bindTime(d.readTime(x.at)!)]);
      return u.rowCount === 1 ? 'claimed' : 'busy';
    }),

    finishAppend: (orgId, p) => tx('messages.finishAppend', async (q) => {
      if (!(await stepRunIn(q, orgId, p.runId, 'exclusive'))) return 'no-run' as const;
      const [st, at] = cols(p.half);
      const u = await q.query(`UPDATE ${t('runs')} SET ${st} = 'done', ${at} = NULL WHERE org_id = $1 AND run_id = $2 AND ${st} = 'pending'`, [orgId, p.runId]);
      return u.rowCount === 1 ? 'done' as const : 'not-claimed' as const;
    }),

    async readAppend(orgId, runId, half) {
      const [st] = cols(half);
      const r = await engine.query(`SELECT ${st} AS st FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      return r.rows[0] ? (d.readText(r.rows[0].st) as 'none' | 'pending' | 'done') : undefined;
    },

    async readMessages(orgId, threadId, fromSeq) {
      const r = await engine.query(
        `SELECT seq, run_id, ${d.id('role')}, ${d.jsonRead('content')}, ${d.id('text')}, ${d.jsonRead('embedding')}, ${d.jsonRead('metadata')}, ${d.exactTimeRead('created_at')} AS created_at FROM ${t('messages')} WHERE org_id = $1 AND thread_id = $2 AND seq >= $3 ORDER BY seq`,
        [orgId, threadId, d.bindInt(fromSeq)],
      );
      return r.rows.map((x): MessageRow => {
        const emb = parseJson(d.readText(x.embedding));
        const meta = payloadOrAbsent(d.readText(x.metadata));
        return {
          seq: d.readInt(x.seq)!, runId: d.readText(x.run_id), role: d.readText(x.role)!, content: payloadOf(d.readText(x.content)), ...(d.readText(x.text) !== null ? { text: d.readText(x.text)! } : {}),
          ...(emb !== undefined && emb !== null ? { embedding: emb as number[] } : {}), ...(meta !== undefined && meta !== null ? { metadata: meta } : {}), createdAtMs: displayMillis(d.readTime(x.created_at)!),
        };
      });
    },

    async readBatch(orgId, threadId, batchKey) {
      const r = await engine.query(`SELECT seq_from, seq_to FROM ${t('message_batches')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = 'turn' AND batch_key = $3`, [orgId, threadId, batchKey]);
      return r.rows[0] ? { seqFrom: d.readInt(r.rows[0].seq_from)!, seqTo: d.readInt(r.rows[0].seq_to)! } : undefined;
    },

    append: (orgId, p) => tx('messages.append', async (q) => {
      // The thread FOR UPDATE (R13: `threads`, then its child rows), its number from `next_seq` (§8b (b)).
      const th = await lockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: p.threadId }, mode: 'exclusive', columns: ['next_seq', 'state'] });
      if (!th) return { outcome: 'no-thread' as const };
      const state = d.readText(th.state);
      if (state !== 'live') return { outcome: 'not-live' as const, state: state === 'building' ? 'building' as const : 'deleting' as const };
      const n = d.readInt(th.next_seq)!;
      const k = p.messages.length;
      if (p.explicit) {
        // Each named position: absent, written there; held by the same message, nothing; held by another, refused.
        let wrote = false;
        let next = n;
        for (const m of p.messages) {
          const s = m.seq!;
          const r = await q.query(`SELECT ${d.id('role')}, ${d.jsonRead('content')}, ${d.id('text')} FROM ${t('messages')} WHERE org_id = $1 AND thread_id = $2 AND seq = $3`, [orgId, p.threadId, d.bindInt(s)]);
          const row = r.rows[0];
          if (row) {
            const same = d.readText(row.role) === m.role && sameJsonText(d.readText(row.content), payloadText(m.content ?? null)) && (d.readText(row.text) ?? null) === (m.text ?? null);
            if (!same) throw new StoreValueError('seq', `${s} of thread '${p.threadId}' already holds another message; nothing was written`);
            continue;
          }
          await insertMessagesIn(q, orgId, p.threadId, null, [m], s);
          wrote = true;
          next = Math.max(next, s + 1);
        }
        if (wrote) await advanceThreadIn(q, orgId, p.threadId, next);
        const seqs = p.messages.map((m) => m.seq!);
        return { outcome: wrote ? 'stored' as const : 'already' as const, seqFrom: Math.min(...seqs), seqTo: Math.max(...seqs) };
      }
      if (p.batchKey !== undefined) {
        const h = await appendHalfIn(q, orgId, p.threadId, null, { batchKey: p.batchKey, messages: p.messages }, n);
        if (h.stored && k > 0) await advanceThreadIn(q, orgId, p.threadId, n + k);
        return { outcome: h.stored ? 'stored' as const : 'already' as const, seqFrom: h.seqFrom, seqTo: h.seqTo };
      }
      await insertMessagesIn(q, orgId, p.threadId, null, p.messages, n);
      await advanceThreadIn(q, orgId, p.threadId, n + k);
      return { outcome: 'stored' as const, seqFrom: n, seqTo: n + k - 1 };
    }),

    retractBatch: (orgId, threadId, batchKey) => tx('messages.retractBatch', async (q) => {
      const th = await lockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive', columns: ['state'] });
      if (!th || d.readText(th.state) !== 'live') return 0;
      const b = await q.query(`SELECT seq_from, seq_to FROM ${t('message_batches')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = 'turn' AND batch_key = $3`, [orgId, threadId, batchKey]);
      if (!b.rows[0]) return 0;
      q.locks.note('message_batches', [orgId, threadId], 'exclusive');
      q.locks.note('messages', [orgId, threadId], 'exclusive');
      const del = await q.query(`DELETE FROM ${t('messages')} WHERE org_id = $1 AND thread_id = $2 AND seq >= $3 AND seq <= $4`, [orgId, threadId, d.bindInt(d.readInt(b.rows[0].seq_from)!), d.bindInt(d.readInt(b.rows[0].seq_to)!)]);
      await q.query(`DELETE FROM ${t('message_batches')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = 'turn' AND batch_key = $3`, [orgId, threadId, batchKey]);
      return del.rowCount;
    }),
  };
}

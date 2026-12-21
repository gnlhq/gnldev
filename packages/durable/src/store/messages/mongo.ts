// The messages domain's MongoDB implementation (plan A5b; the same rules as sql.ts, the same lock record). The thread's
// FOR UPDATE read writes its `fence`; the run's FOR SHARE read writes nothing; every filter ANDs each condition as its
// own clause. A message's number is `threads.next_seq` read under the thread's fence, as on SQL.
import { literal, mongoBytes, mongoLong, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFirstWins, mongoLockedRead } from '../sql-helpers.js';
import { STORE_NOW, displayMillis } from '../time.js';
import { payloadOf, payloadOrAbsent, payloadText, payloadTextOrNull } from '../values.js';
import { StoreValueError } from '../errors.js';
import { stepRunIn } from '../steps/mongo.js';
import { mergedProvenance } from '../tool-calls/rules.js';
import type { KeyRing } from '../keys.js';
import type { MessagesImpl } from './ops.js';
import { APPEND_STALE_MS } from './sql.js';
import type { AppendClaimAnswer, FreezeAnswer, FreezeValues, MessageInput, MessageRow, TurnHalf, WriteAheadAnswer } from './types.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
class Rollback<T> { constructor(readonly answer: T) {} }

export async function lockLiveThreadInMongo(tx: MongoTx, orgId: string, threadId: string): Promise<number | undefined> {
  const r = (await mongoLockedRead(tx, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive' })) as Doc | null;
  if (!r || r.state !== 'live') return undefined;
  return readMongoWhole(r.next_seq)!;
}

export async function appendHalfInMongo(tx: MongoTx, orgId: string, threadId: string, runId: string | null, half: TurnHalf, n: number): Promise<{ stored: boolean; seqFrom: number; seqTo: number }> {
  const k = half.messages.length;
  const key = { org_id: orgId, thread_id: threadId, kind: 'turn', batch_key: half.batchKey };
  const won = await mongoFirstWins(tx, { table: 'message_batches', key, values: { seq_from: lng(n), seq_to: lng(n + k - 1), created_at: STORE_NOW } });
  if (won === 'existed') {
    const b = (await tx.coll('message_batches').findOne(key, ses(tx))) as Doc;
    return { stored: false, seqFrom: readMongoWhole(b.seq_from)!, seqTo: readMongoWhole(b.seq_to)! };
  }
  await insertMessagesInMongo(tx, orgId, threadId, runId, half.messages, n);
  return { stored: true, seqFrom: n, seqTo: n + k - 1 };
}

/** The k messages from `seq = n` on, under the thread's fence (`run_id` null for a plain append). */
export async function insertMessagesInMongo(tx: MongoTx, orgId: string, threadId: string, runId: string | null, messages: readonly MessageInput[], n: number): Promise<void> {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    tx.locks.note('messages', [orgId, threadId, n + i], 'exclusive');
    await tx.coll('messages').updateOne({ org_id: orgId, thread_id: threadId, seq: lng(n + i) }, [{ $set: {
      run_id: literal(runId), role: literal(m.role), content: literal(payloadText(m.content ?? null)), text: literal(m.text ?? null), embedding: literal(m.embedding ?? null), metadata: literal(payloadTextOrNull(m.metadata ?? undefined)), created_at: '$$NOW',
    } }], { upsert: true, ...ses(tx) });
  }
}

export async function advanceThreadInMongo(tx: MongoTx, orgId: string, threadId: string, nextSeq: number, o: { title?: string; taintHashes?: readonly string[] } = {}): Promise<void> {
  const set: Doc = { next_seq: literal(lng(nextSeq)), last_activity_at: '$$NOW' };
  if (o.title !== undefined) set.title = { $ifNull: ['$title', literal(o.title)] };
  if (o.taintHashes !== undefined && o.taintHashes.length > 0) {
    // Under the thread's fence (this transaction's): its two provenance fields read and merged (MB11).
    const row = (await tx.coll('threads').findOne({ org_id: orgId, thread_id: threadId }, ses(tx))) as Doc | null;
    const next = mergedProvenance(Array.isArray(row?.taint_prov) ? { hashes: row!.taint_prov as string[], overflow: row!.taint_prov_overflow === true } : undefined, o.taintHashes);
    set.taint_prov = literal(next.hashes);
    set.taint_prov_overflow = literal(next.overflow);
  }
  const u = await tx.coll('threads').updateOne({ $and: [{ org_id: orgId }, { thread_id: threadId }, { state: 'live' }] }, [{ $set: set }], ses(tx));
  if (u.matchedCount !== 1) throw new TypeError('@gnldev/durable: the thread row changed under its lock');
}

export async function freezeInMongo(tx: MongoTx, orgId: string, runId: string, f: FreezeValues): Promise<boolean> {
  tx.locks.note('run_details', [orgId, runId], 'exclusive');
  const keep = (field: string, v: unknown) => ({ $ifNull: [`$${field}`, literal(v ?? null)] });
  const u = await tx.coll('run_details').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { input: null }] }, [{ $set: {
    input: literal(payloadText(f.input)), memory_layout: literal(f.memoryLayout ?? null), actor: literal(f.actor ?? null), starter: literal(f.starter ?? null), origin: literal(f.origin ?? null),
    input_at: '$$NOW', work_key: keep('work_key', f.workKey), work_key_hash: keep('work_key_hash', f.workKeyHash ? mongoBytes(f.workKeyHash) : null),
    work_scope: keep('work_scope', f.workScope), work_scope_kind: keep('work_scope_kind', f.workScopeKind),
    input_hash: keep('input_hash', f.inputHash ? mongoBytes(f.inputHash.hash as Uint8Array) : null), input_hash_form: keep('input_hash_form', f.inputHash?.form),
  } }], ses(tx));
  return u.matchedCount === 1;
}

export function mongoMessages(engine: MongoEngine, _keys: KeyRing): MessagesImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (tx: MongoTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });
  const cols = (h: 'user' | 'produced') => (h === 'user' ? ['user_append_state', 'user_append_at'] as const : ['produced_append_state', 'produced_append_at'] as const);
  return {
    writeAhead: (orgId, p) => tx('messages.writeAhead', async (q): Promise<WriteAheadAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' };
      if (run.final) return { outcome: 'ended' };
      const n = await lockLiveThreadInMongo(q, orgId, p.threadId);
      if (n === undefined) throw new Rollback({ outcome: 'thread-not-live' as const });
      const h = await appendHalfInMongo(q, orgId, p.threadId, p.runId, p.user, n);
      if (h.stored) await advanceThreadInMongo(q, orgId, p.threadId, n + p.user.messages.length, { ...(p.title !== undefined ? { title: p.title } : {}), ...(p.taintHashes !== undefined ? { taintHashes: p.taintHashes } : {}) });
      const frozen = p.freeze ? await freezeInMongo(q, orgId, p.runId, p.freeze) : false;
      return { outcome: h.stored ? 'stored' : 'already', seqFrom: h.seqFrom, seqTo: h.seqTo, frozen };
    }),

    freeze: (orgId, p) => tx('messages.freezeInput', async (q): Promise<FreezeAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'shared');
      if (!run) return 'no-run';
      if (run.epoch !== p.attemptEpoch) return 'stale';
      if (run.final) return 'ended';
      return (await freezeInMongo(q, orgId, p.runId, p.freeze)) ? 'frozen' : 'kept';
    }),

    claimAppend: (orgId, p) => tx('messages.claimAppend', async (q): Promise<AppendClaimAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return 'no-run';
      if (run.epoch !== p.attemptEpoch) return 'stale';
      if (run.final) return 'ended';
      const [st, at] = cols(p.half);
      const x = (await q.coll('runs').findOne({ org_id: orgId, run_id: p.runId }, ses(q))) as Doc;
      if (x[st] === 'done') return 'done';
      if (x[st] === 'none') {
        await q.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: p.runId }, { [st]: 'none' }] }, [{ $set: { [st]: 'pending', [at]: '$$NOW' } }], ses(q));
        return 'claimed';
      }
      const seen = x[at] as Date | null;
      if (!seen) return 'busy';
      const u = await q.coll('runs').updateOne(
        { $and: [{ org_id: orgId }, { run_id: p.runId }, { [st]: 'pending' }, { [at]: seen }, { $expr: { $lt: [{ $add: [`$${at}`, APPEND_STALE_MS] }, '$$NOW'] } }] },
        [{ $set: { [at]: '$$NOW' } }], ses(q),
      );
      return u.matchedCount === 1 ? 'claimed' : 'busy';
    }),

    finishAppend: (orgId, p) => tx('messages.finishAppend', async (q) => {
      if (!(await stepRunIn(q, orgId, p.runId, 'exclusive'))) return 'no-run' as const;
      const [st, at] = cols(p.half);
      const u = await q.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: p.runId }, { [st]: 'pending' }] }, { $set: { [st]: 'done', [at]: null } }, ses(q));
      return u.matchedCount === 1 ? 'done' as const : 'not-claimed' as const;
    }),

    async readAppend(orgId, runId, half) {
      const x = (await c('runs').findOne({ org_id: orgId, run_id: runId })) as Doc | null;
      return x ? x[cols(half)[0]] : undefined;
    },

    async readMessages(orgId, threadId, fromSeq) {
      const rows = (await c('messages').find({ $and: [{ org_id: orgId }, { thread_id: threadId }, { seq: { $gte: lng(fromSeq) } }] }).sort({ seq: 1 }).toArray()) as Doc[];
      return rows.map((x): MessageRow => ({
        seq: readMongoWhole(x.seq)!, runId: x.run_id ?? null, role: x.role, content: payloadOf(x.content), ...(x.text !== null && x.text !== undefined ? { text: x.text } : {}),
        ...(x.embedding !== null && x.embedding !== undefined ? { embedding: x.embedding } : {}), ...(x.metadata !== null && x.metadata !== undefined ? { metadata: payloadOrAbsent(x.metadata) } : {}),
        createdAtMs: displayMillis(readMongoTime(x.created_at)!),
      }));
    },

    async readBatch(orgId, threadId, batchKey) {
      const b = (await c('message_batches').findOne({ org_id: orgId, thread_id: threadId, kind: 'turn', batch_key: batchKey })) as Doc | null;
      return b ? { seqFrom: readMongoWhole(b.seq_from)!, seqTo: readMongoWhole(b.seq_to)! } : undefined;
    },

    append: (orgId, p) => tx('messages.append', async (q) => {
      // The thread's fence first (R13), its number from `next_seq`, as sql.ts.
      const th = (await mongoLockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: p.threadId }, mode: 'exclusive' })) as Doc | null;
      if (!th) return { outcome: 'no-thread' as const };
      if (th.state !== 'live') return { outcome: 'not-live' as const, state: th.state === 'building' ? 'building' as const : 'deleting' as const };
      const n = readMongoWhole(th.next_seq)!;
      const k = p.messages.length;
      if (p.explicit) {
        // As sql.ts: absent, written there; held by the same message, nothing; held by another, refused.
        let wrote = false;
        let next = n;
        for (const m of p.messages) {
          const s = m.seq!;
          const row = (await q.coll('messages').findOne({ org_id: orgId, thread_id: p.threadId, seq: lng(s) }, ses(q))) as Doc | null;
          if (row) {
            const same = row.role === m.role && row.content === payloadText(m.content ?? null) && (row.text ?? null) === (m.text ?? null);
            if (!same) throw new StoreValueError('seq', `${s} of thread '${p.threadId}' already holds another message; nothing was written`);
            continue;
          }
          await insertMessagesInMongo(q, orgId, p.threadId, null, [m], s);
          wrote = true;
          next = Math.max(next, s + 1);
        }
        if (wrote) await advanceThreadInMongo(q, orgId, p.threadId, next);
        const seqs = p.messages.map((m) => m.seq!);
        return { outcome: wrote ? 'stored' as const : 'already' as const, seqFrom: Math.min(...seqs), seqTo: Math.max(...seqs) };
      }
      if (p.batchKey !== undefined) {
        const h = await appendHalfInMongo(q, orgId, p.threadId, null, { batchKey: p.batchKey, messages: p.messages }, n);
        if (h.stored && k > 0) await advanceThreadInMongo(q, orgId, p.threadId, n + k);
        return { outcome: h.stored ? 'stored' as const : 'already' as const, seqFrom: h.seqFrom, seqTo: h.seqTo };
      }
      await insertMessagesInMongo(q, orgId, p.threadId, null, p.messages, n);
      await advanceThreadInMongo(q, orgId, p.threadId, n + k);
      return { outcome: 'stored' as const, seqFrom: n, seqTo: n + k - 1 };
    }),

    retractBatch: (orgId, threadId, batchKey) => tx('messages.retractBatch', async (q) => {
      const th = (await mongoLockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive' })) as Doc | null;
      if (!th || th.state !== 'live') return 0;
      const key = { org_id: orgId, thread_id: threadId, kind: 'turn', batch_key: batchKey };
      const b = (await q.coll('message_batches').findOne(key, ses(q))) as Doc | null;
      if (!b) return 0;
      q.locks.note('message_batches', [orgId, threadId], 'exclusive');
      q.locks.note('messages', [orgId, threadId], 'exclusive');
      const del = await q.coll('messages').deleteMany({ $and: [{ org_id: orgId }, { thread_id: threadId }, { seq: { $gte: lng(readMongoWhole(b.seq_from)!) } }, { seq: { $lte: lng(readMongoWhole(b.seq_to)!) } }] }, ses(q));
      await q.coll('message_batches').deleteOne(key, ses(q));
      return del.deletedCount as number;
    }),
  };
}

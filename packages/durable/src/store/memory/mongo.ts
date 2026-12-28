// The conversation-and-memory domain's MongoDB implementation (plan A11; the same rules and lock record as sql.ts). A
// FOR UPDATE read of the thread writes its `fence` (`mongoLockedRead` exclusive); a FOR SHARE read writes nothing;
// every filter ANDs each condition as its own clause; every whole number is written as a Long, every time as `$$NOW`
// or a Date. A conditional update (`rev = :r`, `vector_state = 'pending'`) is the row's own write, so a racing writer
// meets a write conflict and runs again, as the SQL row lock makes it wait.
import { randomUUID } from 'node:crypto';
import { threadOwnerDecision } from '../admission/rules.js';
import { readOwnerMarksInMongo } from '../owners/mongo.js';
import { mongoFirstWins, mongoLockedRead } from '../sql-helpers.js';
import { literal, mongoLong, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { STORE_NOW, displayMillis } from '../time.js';
import type { KeyRing } from '../keys.js';
import { mongoCancel, waitsInMongo } from '../cancel/mongo.js';
import { purgePath, treeHoldersPath, unfinishedUnderPath } from '../cancel/paths.js';
import { mongoSystem } from '../system/mongo.js';
import { refuseObservedPastEnd, ThreadAlreadyOwnedError, ThreadMissingError, VectorDimensionMismatch, VectorLabelConflictError } from './errors.js';
import { mongoCopies } from './mongo-copies.js';
import { mongoBuilders } from './mongo-builders.js';
import { observationVectorId, refuseOwnerMarked, type IdlePick, type MemoryImpl, type ObservationRow, type PurgeTable, type ThreadRow, type ThreadRunFlag, type VectorPut, type VectorRow, type VectorWhere } from './ops.js';
import type { MessageRead } from './types.js';
import { payloadOf, payloadText } from '../values.js';

// Opaque payloads (a thread's and a message's metadata, a message's content, working memory, a vector's metadata, a
// thread step's record) are the payload codec's text (PL132), as today's `mongo-storage.ts` keeps them (`metadata:
// serialize(...)`, `message: serialize(...)`, `data: serialize(data)`); embeddings and source ids stay plain arrays.
export const payloadParse = (v: unknown): unknown => (v === null || v === undefined ? null : payloadOf(v));
export const payloadJson = (v: unknown): string | null => (v === undefined || v === null ? null : payloadText(v));

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (q: MongoTx) => ({ session: q.session });
const and = (...c: Doc[]): Doc => ({ $and: c });
const ms = (v: unknown) => displayMillis(readMongoTime(v)!);
/** The cutoff of an idle pick: `$$NOW`, or the caller's `now`, less the horizon. */
const idleCutoff = (p: IdlePick): unknown => (p.nowMs !== undefined ? new Date(p.nowMs - p.horizonMs) : { $subtract: ['$$NOW', p.horizonMs] });
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function threadOfMongo(x: Doc): ThreadRow {
  return {
    threadId: x.thread_id, state: x.state, ownerKind: x.owner_kind, ownerSubjectId: str(x.owner_subject_id), title: str(x.title), metadata: payloadParse(x.metadata),
    parentThreadId: str(x.parent_thread_id), createdAtMs: ms(x.created_at), updatedAtMs: ms(x.updated_at), incarnation: x.incarnation, nextSeq: readMongoWhole(x.next_seq)!,
    omObservedSeq: readMongoWhole(x.om_observed_seq)!, omObserveSeq: readMongoWhole(x.om_observe_seq)!, omReflectSeq: readMongoWhole(x.om_reflect_seq)!, omNextPos: readMongoWhole(x.om_next_pos)!,
  };
}
function obsOf(x: Doc): ObservationRow {
  return {
    level: readMongoWhole(x.level) === 1 ? 1 : 0, seq: readMongoWhole(x.seq)!, text: x.text, fromSeq: readMongoWhole(x.from_seq), toSeq: readMongoWhole(x.to_seq),
    sourceIds: x.source_ids, condensed: x.condensed === true, vectorState: x.vector_state, createdAtMs: ms(x.created_at), pos: readMongoWhole(x.pos)!,
  };
}
function msgOf(threadId: string, x: Doc): MessageRead {
  return {
    threadId, seq: readMongoWhole(x.seq)!, role: x.role, message: payloadParse(x.content), ...(x.text != null ? { text: String(x.text) } : {}),
    ...(Array.isArray(x.embedding) ? { embedding: x.embedding as number[] } : {}), ...(x.metadata != null ? { metadata: payloadParse(x.metadata) as Record<string, unknown> } : {}), ts: ms(x.created_at),
  };
}

export async function lockThreadInMongo(q: MongoTx, orgId: string, threadId: string, mode: 'shared' | 'exclusive'): Promise<ThreadRow | undefined> {
  const r = (await mongoLockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode })) as Doc | null;
  return r ? threadOfMongo(r) : undefined;
}

/** P8's two statements on MongoDB: the update of the row with the same labels (NULL-safe), else the first-wins insert. */
/** The filter of a vector read or delete (`orgId` null: every organization), as sql.ts's. */
function vectorWhereMongo(orgId: string | null, q: VectorWhere): Doc {
  const f: Doc[] = [];
  if (orgId !== null) f.push({ org_id: orgId });
  if (q.namespace === null) f.push({ namespace: null });
  else if (q.namespace !== undefined) f.push({ namespace: q.namespace });
  if (q.threadId !== undefined) f.push({ thread_id: q.threadId });
  if (q.owner !== undefined) f.push({ subject_id: q.owner });
  if (q.ids !== undefined) f.push({ vector_id: { $in: [...q.ids] } });
  return f.length ? and(...f) : {};
}

export async function labelledVectorInMongo(q: MongoTx, orgId: string, v: VectorPut): Promise<void> {
  q.locks.note('vectors', [orgId, v.vectorId], 'exclusive');
  const same = (f: string, x: string | null) => ({ $expr: { $eq: [{ $ifNull: [`$${f}`, ''] }, x ?? ''] } });
  const u = await q.coll('vectors').updateOne(
    and({ org_id: orgId }, { vector_id: v.vectorId }, same('namespace', v.namespace), same('subject_id', v.subjectId), same('thread_id', v.threadId), { shared: v.shared }),
    [{ $set: { text: literal(v.text), embedding: literal([...v.embedding]), metadata: literal(payloadJson(v.metadata)) } }], ses(q),
  );
  if (u.matchedCount === 1) return;
  const won = await mongoFirstWins(q, { table: 'vectors', key: { org_id: orgId, vector_id: v.vectorId }, values: {
    namespace: v.namespace, subject_id: v.subjectId, shared: v.shared, thread_id: v.threadId, doc: v.doc, source: v.source, text: v.text,
    embedding: [...v.embedding], metadata: payloadJson(v.metadata), created_at: STORE_NOW,
  } });
  if (won === 'existed') throw new VectorLabelConflictError(v.vectorId);
}

/** The thread step's filter per table (each condition its own clause). */
const PURGE_FILTER: Record<PurgeTable, (o: string, t: string) => Doc> = {
  messages: (o, t) => and({ org_id: o }, { thread_id: t }),
  message_batches: (o, t) => and({ org_id: o }, { thread_id: t }),
  observations: (o, t) => and({ org_id: o }, { thread_id: t }),
  working_memory: (o, t) => and({ org_id: o }, { scope_kind: 'thread' }, { scope_id: t }),
  vectors: (o, t) => and({ org_id: o }, { thread_id: t }),
  call_claims: (o, t) => and({ org_id: o }, { scope_kind: 'thread' }, { scope_id: t }),
  tool_call_late_reports: (o, t) => and({ org_id: o }, { scope_kind: 'thread' }, { scope_id: t }),
  semantic_pairs: (o, t) => and({ org_id: o }, { thread_id: t }),
  ext_records: (o, t) => and({ org_id: o }, { thread_id: t }),
  steps: (o, t) => and({ org_id: o }, { owner_kind: 'thread' }, { owner_id: t }),
  step_late_reports: (o, t) => and({ org_id: o }, { owner_kind: 'thread' }, { owner_id: t }),
};

export function mongoMemory(engine: MongoEngine, keys: KeyRing): MemoryImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (q: MongoTx) => Promise<T>) => engine.transaction(fn, { label });
  const cancel = mongoCancel(engine, keys);
  const system = mongoSystem(engine, keys);
  const insertObservation = async (q: MongoTx, orgId: string, threadId: string, o: { level: number; seq: number; text: string; fromSeq: number | null; toSeq: number | null; sourceIds: unknown; condensed: boolean; pending: boolean; pos: number }) => {
    q.locks.note('observations', [orgId, threadId, o.level, o.seq], 'exclusive');
    // An upsert through a pipeline, so `created_at` is the store's clock (`$$NOW`); the key is free under the thread's fence.
    await q.coll('observations').updateOne(and({ org_id: orgId }, { thread_id: threadId }, { level: lng(o.level) }, { seq: lng(o.seq) }), [{ $set: {
      org_id: orgId, thread_id: threadId, level: literal(lng(o.level)), seq: literal(lng(o.seq)), text: literal(o.text), from_seq: literal(o.fromSeq === null ? null : lng(o.fromSeq)),
      to_seq: literal(o.toSeq === null ? null : lng(o.toSeq)), source_ids: literal(o.sourceIds), condensed: literal(o.condensed), vector_state: literal(o.pending ? 'pending' : 'done'), created_at: '$$NOW', pos: literal(lng(o.pos)),
    } }], { upsert: true, ...ses(q) });
  };

  /** CELL M (§9g.5), the same test as sql.ts: plain reads in the start's transaction. */
  const runFlags = async (q: MongoTx, orgId: string, threadId: string): Promise<ThreadRunFlag[]> => {
    const runs = (await q.coll('runs').find(and({ org_id: orgId }, { thread_id: threadId }), ses(q)).sort({ run_id: 1 }).toArray()) as Doc[];
    const out: ThreadRunFlag[] = [];
    for (const r of runs) {
      let inFlight = r.status === 'running';
      if (!inFlight && r.status !== 'completed') {
        inFlight = !!(await q.coll('steps').findOne(and({ org_id: orgId }, { owner_kind: 'run' }, { owner_id: r.run_id }, { state: 'running' }), ses(q)))
          || !!(await q.coll('tool_calls').findOne(and({ org_id: orgId }, { run_id: r.run_id }, { ord: { $ne: null } }, { state: 'running' }, { source_claim_kind: null }), ses(q)));
        if (!inFlight) {
          for (const p of (await q.coll('tool_calls').find(and({ org_id: orgId }, { run_id: r.run_id }, { window_pointed: true }), ses(q)).toArray()) as Doc[]) {
            if (await q.coll('call_claims').findOne(and({ org_id: orgId }, { kind: p.source_claim_kind }, { scope_kind: p.source_scope_kind }, { scope_id: p.source_scope_id },
              { tool_name: p.source_tool_name }, { key_hash: p.source_key_hash }, { state: 'running' }), ses(q))) { inFlight = true; break; }
          }
        }
      }
      const waits = await waitsInMongo((s) => q.coll(s), orgId, r, q.session, true);
      out.push({ runId: r.run_id, inFlight, held: r.held_by_owner === true, waits, startedBy: r.started_by });
    }
    return out;
  };

  return {
    createThread: (orgId, p) => tx('memory.createThread', async (q) => {
      const subject = p.caller.kind === 'user' ? p.caller.id : undefined;
      refuseOwnerMarked(orgId, await readOwnerMarksInMongo(q, orgId, subject), subject);
      const key = { org_id: orgId, thread_id: p.threadId };
      const owner = p.caller.kind === 'user' ? { owner_kind: 'user', owner_subject_id: p.caller.id } : { owner_kind: p.caller.kind === 'staff' ? 'staff' : 'anonymous', owner_subject_id: null };
      const won = await mongoFirstWins(q, { table: 'threads', key, values: {
        state: 'live', ...owner, owner_backfilled: false, owner_underivable: false, owner_assigned: false, title: p.title ?? null, metadata: payloadJson(p.metadata),
        parent_thread_id: null, incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW,
        next_seq: lng(1), om_observed_seq: lng(0), om_observe_seq: lng(0), om_reflect_seq: lng(0), om_next_pos: lng(0), fence: lng(0),
      } });
      if (won === 'inserted') return { row: (await lockThreadInMongo(q, orgId, p.threadId, 'shared'))!, created: true };
      let row = (await lockThreadInMongo(q, orgId, p.threadId, 'exclusive'))!;
      if (row.state !== 'live') throw new ThreadMissingError(p.threadId, row.state === 'building' ? 'building' : 'deleting');
      const decision = threadOwnerDecision(p.threadId, { ownerKind: row.ownerKind, subjectId: row.ownerSubjectId }, p.caller);
      if (decision.write) {
        const w = decision.write;
        await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: p.threadId }, { owner_kind: 'anonymous' }), [{ $set: {
          owner_kind: literal(w.ownerKind), owner_subject_id: literal(w.subjectId), updated_at: '$$NOW', ...(w.flags ? { owner_backfilled: literal(true), owner_underivable: literal(true) } : {}),
        } }], ses(q));
        row = (await lockThreadInMongo(q, orgId, p.threadId, 'shared'))!;
      }
      return { row, created: false };
    }),
    async thread(orgId, threadId) {
      const r = (await c('threads').findOne(and({ org_id: orgId }, { thread_id: threadId }))) as Doc | null;
      return r ? threadOfMongo(r) : undefined;
    },
    async threads(orgId, q) {
      const f: Doc[] = [{ org_id: orgId }, { state: 'live' }];
      if (q.owner === null) f.push({ owner_subject_id: null });
      else if (q.owner !== undefined) f.push({ owner_subject_id: q.owner });
      let cur = c('threads').find(and(...f)).sort(q.order === 'activity' ? { last_activity_at: -1, thread_id: -1 } : { updated_at: -1, thread_id: 1 });
      if (q.limit !== undefined) cur = cur.skip(Math.trunc(q.offset ?? 0)).limit(Math.trunc(q.limit));
      return ((await cur.toArray()) as Doc[]).map(threadOfMongo);
    },
    async countThreads(orgId, owner) {
      const f: Doc[] = [{ org_id: orgId }, { state: 'live' }];
      if (owner === null) f.push({ owner_subject_id: null });
      else if (owner !== undefined) f.push({ owner_subject_id: owner });
      return c('threads').countDocuments(and(...f));
    },
    updateThread: (orgId, threadId, set) => tx('memory.updateThread', async (q) => {
      const s: Doc = { updated_at: '$$NOW' };
      if (set.title !== undefined) s.title = literal(set.title);
      if (set.metadata !== undefined) s.metadata = literal(payloadJson(set.metadata));
      q.locks.note('threads', [orgId, threadId], 'exclusive');
      const u = await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: threadId }, { state: 'live' }), [{ $set: s }], ses(q));
      return u.matchedCount === 1 ? lockThreadInMongo(q, orgId, threadId, 'shared') : undefined;
    }),
    assignOwner: (orgId, threadId, subjectId) => tx('memory.assignThreadOwner', async (q) => {
      refuseOwnerMarked(orgId, await readOwnerMarksInMongo(q, orgId, subjectId), subjectId);
      const row = await lockThreadInMongo(q, orgId, threadId, 'exclusive');
      if (!row || row.state !== 'live') return 'gone' as const;
      if (row.ownerSubjectId !== null) throw new ThreadAlreadyOwnedError(threadId, row.ownerSubjectId, subjectId);
      const u = await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: threadId }, { state: 'live' }, { owner_subject_id: null }),
        [{ $set: { owner_kind: literal('user'), owner_subject_id: literal(subjectId), owner_assigned: literal(true) } }], ses(q));
      return u.matchedCount === 1 ? 'assigned' as const : 'gone' as const;
    }),

    async messages(orgId, threadId, q) {
      const f: Doc[] = [{ org_id: orgId }, { thread_id: threadId }];
      if (q.before !== undefined) f.push({ seq: { $lt: lng(q.before) } });
      const rows = (await c('messages').find(and(...f)).sort({ seq: q.desc ? -1 : 1 }).skip(Math.trunc(q.offset ?? 0)).limit(Math.trunc(q.limit)).toArray()) as Doc[];
      return rows.map((x) => msgOf(threadId, x));
    },
    countMessages: (orgId, threadId) => c('messages').countDocuments(and({ org_id: orgId }, { thread_id: threadId })),

    truncate: (orgId, threadId, cut) => tx('memory.truncate', async (q) => {
      const th = await lockThreadInMongo(q, orgId, threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'not-live' as const;
      const del = async (table: string, f: Doc) => { q.locks.note(table, [orgId, threadId], 'exclusive'); return (await q.coll(table).deleteMany(f, ses(q))).deletedCount as number; };
      const removed = await del('messages', and({ org_id: orgId }, { thread_id: threadId }, { seq: { $gt: lng(cut) } }));
      await del('message_batches', and({ org_id: orgId }, { thread_id: threadId }, { kind: 'turn' }, { seq_to: { $gt: lng(cut) } }));
      const goneF = and({ org_id: orgId }, { thread_id: threadId }, cut === 0 ? { $or: [{ to_seq: { $gt: lng(cut) } }, { to_seq: null }] } : { to_seq: { $gt: lng(cut) } });
      const gone = ((await q.coll('observations').find(goneF, ses(q)).toArray()) as Doc[]).map(obsOf);
      if (gone.length) {
        await del('observations', goneF);
        await del('vectors', and({ org_id: orgId }, { thread_id: threadId }, { vector_id: { $in: gone.map((o) => observationVectorId(threadId, o.level, o.seq)) } }));
        for (const o of gone.filter((x) => x.level === 1)) {
          for (const id of Array.isArray(o.sourceIds) ? o.sourceIds : []) {
            const m = /^obs-(r?)(\d+)$/.exec(String(id));
            if (m) await q.coll('observations').updateOne(and({ org_id: orgId }, { thread_id: threadId }, { level: lng(m[1] ? 1 : 0) }, { seq: lng(Number(m[2])) }), { $set: { condensed: false } }, ses(q));
          }
        }
      }
      const low = (lv: number) => Math.min(...gone.filter((o) => o.level === lv).map((o) => o.seq), Number.POSITIVE_INFINITY);
      const steps = (await q.coll('steps').find(and({ org_id: orgId }, { owner_kind: 'thread' }, { owner_id: threadId }), { ...ses(q), projection: { step_key: 1 } }).toArray()) as Doc[];
      const doomed = steps.map((x) => String(x.step_key)).filter((k) => {
        const m = /^(observe|reflect):(\d+)$/.exec(k);
        if (!m) return false;
        const n = Number(m[2]);
        return m[1] === 'observe' ? n >= low(0) || n === th.omObserveSeq : n >= low(1) || n === th.omReflectSeq;
      });
      if (doomed.length) await del('steps', and({ org_id: orgId }, { owner_kind: 'thread' }, { owner_id: threadId }, { step_key: { $in: doomed } }));
      const rest = (await q.coll('observations').find(and({ org_id: orgId }, { thread_id: threadId }, { level: lng(0) }), { ...ses(q), projection: { to_seq: 1 } }).toArray()) as Doc[];
      const hi = Math.max(0, ...rest.map((x) => readMongoWhole(x.to_seq) ?? 0));
      await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: threadId }), [{ $set: {
        om_observed_seq: literal(lng(Math.min(hi, cut))), om_observe_seq: literal(lng(th.omObserveSeq + 1)), om_reflect_seq: literal(lng(th.omReflectSeq + 1)),
      } }], ses(q));
      return removed;
    }),

    async wmRead(orgId, s) {
      const r = (await c('working_memory').findOne(and({ org_id: orgId }, { scope_kind: s.kind }, { scope_id: s.id }))) as Doc | null;
      return r ? { data: payloadParse(r.data), rev: readMongoWhole(r.rev)! } : undefined;
    },
    wmWrite: (orgId, s, p) => tx('memory.updateWorkingMemory', async (q) => {
      if (s.kind === 'subject') refuseOwnerMarked(orgId, await readOwnerMarksInMongo(q, orgId, s.id), s.id);
      if (p.runId !== undefined) await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: p.runId }, mode: 'shared' });
      if (s.kind === 'thread') {
        const th = await lockThreadInMongo(q, orgId, s.id, 'shared');
        if (!th || th.state !== 'live') return 'not-live' as const;
      }
      if (p.rev === undefined) {
        const won = await mongoFirstWins(q, { table: 'working_memory', key: { org_id: orgId, scope_kind: s.kind, scope_id: s.id }, values: { data: payloadText(p.data), rev: lng(1), updated_at: STORE_NOW } });
        return won === 'inserted' ? 'written' as const : 'lost' as const;
      }
      q.locks.note('working_memory', [orgId, s.kind, s.id], 'exclusive');
      const u = await q.coll('working_memory').updateOne(and({ org_id: orgId }, { scope_kind: s.kind }, { scope_id: s.id }, { rev: lng(p.rev) }),
        [{ $set: { data: literal(payloadText(p.data)), rev: literal(lng(p.rev + 1)), updated_at: '$$NOW' } }], ses(q));
      return u.matchedCount === 1 ? 'written' as const : 'lost' as const;
    }),
    wmDelete: (orgId, s) => tx('memory.deleteWorkingMemory', async (q) => {
      q.locks.note('working_memory', [orgId, s.kind, s.id], 'exclusive');
      return ((await q.coll('working_memory').deleteOne(and({ org_id: orgId }, { scope_kind: s.kind }, { scope_id: s.id }), ses(q))).deletedCount as number) === 1;
    }),

    commitObservation: (orgId, p) => tx('memory.commitObservation', async (q) => {
      const th = await lockThreadInMongo(q, orgId, p.threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'moved' as const;
      refuseObservedPastEnd(th, p);
      const u = await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: p.threadId }, { state: 'live' }, { om_observe_seq: lng(p.n) }, { om_observed_seq: lng(p.fromSeq - 1) }),
        [{ $set: { om_observed_seq: literal(lng(p.toSeq)), om_observe_seq: literal(lng(p.n + 1)), om_next_pos: literal(lng(th.omNextPos + 1)) } }], ses(q));
      if (u.matchedCount !== 1) return 'moved' as const;
      await insertObservation(q, orgId, p.threadId, { level: 0, seq: p.n, text: p.text, fromSeq: p.fromSeq, toSeq: p.toSeq, sourceIds: p.sourceIds, condensed: false, pending: p.pending, pos: th.omNextPos + 1 });
      return 'committed' as const;
    }),
    commitReflection: (orgId, p) => tx('memory.commitReflection', async (q) => {
      const th = await lockThreadInMongo(q, orgId, p.threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'moved' as const;
      const u = await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: p.threadId }, { state: 'live' }, { om_reflect_seq: lng(p.m) }),
        [{ $set: { om_reflect_seq: literal(lng(p.m + 1)), om_next_pos: literal(lng(th.omNextPos + 1)) } }], ses(q));
      if (u.matchedCount !== 1) return 'moved' as const;
      await insertObservation(q, orgId, p.threadId, { level: 1, seq: p.m, text: p.text, fromSeq: p.fromSeq, toSeq: p.toSeq, sourceIds: p.sourceIds, condensed: false, pending: p.pending, pos: th.omNextPos + 1 });
      for (const k of p.condense) {
        await q.coll('observations').updateOne(and({ org_id: orgId }, { thread_id: p.threadId }, { level: lng(k.level) }, { seq: lng(k.seq) }), { $set: { condensed: true } }, ses(q));
      }
      return 'committed' as const;
    }),
    async observations(orgId, threadId, pendingOnly) {
      const f: Doc[] = [{ org_id: orgId }, { thread_id: threadId }];
      if (pendingOnly !== undefined) f.push({ vector_state: 'pending' }, { condensed: false });
      let cur = c('observations').find(and(...f)).sort({ pos: 1 });
      if (pendingOnly !== undefined) cur = cur.limit(Math.trunc(pendingOnly));
      return ((await cur.toArray()) as Doc[]).map(obsOf);
    },
    putObservations: (orgId, threadId, rows) => tx('memory.putObservations', async (q) => {
      const th = await lockThreadInMongo(q, orgId, threadId, 'exclusive');
      if (!th || th.state !== 'live') return 'not-live' as const;
      q.locks.note('observations', [orgId, threadId], 'exclusive');
      await q.coll('observations').deleteMany(and({ org_id: orgId }, { thread_id: threadId }), ses(q));
      for (let n = 0; n < rows.length; n++) await insertObservation(q, orgId, threadId, { ...rows[n]!, pending: false, pos: n + 1 });
      await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: threadId }), [{ $set: { om_next_pos: literal(lng(rows.length)) } }], ses(q));
      return 'written' as const;
    }),
    observationVector: (orgId, threadId, level, seq, v) => tx('memory.observationVector', async (q) => {
      const th = await lockThreadInMongo(q, orgId, threadId, 'shared');
      if (!th || th.state !== 'live') return 'not-live' as const;
      q.locks.note('observations', [orgId, threadId, level, seq], 'exclusive');
      const key = and({ org_id: orgId }, { thread_id: threadId }, { level: lng(level) }, { seq: lng(seq) });
      const u = await q.coll('observations').updateOne(and(key, { vector_state: 'pending' }), { $set: { vector_state: 'done' } }, ses(q));
      if (u.matchedCount !== 1) return (await q.coll('observations').findOne(key, ses(q))) ? 'done' as const : 'gone' as const;
      await labelledVectorInMongo(q, orgId, v);
      return 'written' as const;
    }),
    writeVector: (orgId, v) => tx('memory.writeVector', async (q) => {
      refuseOwnerMarked(orgId, await readOwnerMarksInMongo(q, orgId, v.subjectId ?? undefined), v.subjectId ?? undefined);
      await labelledVectorInMongo(q, orgId, v);
    }),
    async vectorCandidates(orgId, q) {
      return ((await c('vectors').find(vectorWhereMongo(orgId, q)).toArray()) as Doc[]).map((x): VectorRow => ({
        orgId: x.org_id, vectorId: x.vector_id, namespace: str(x.namespace), subjectId: str(x.subject_id), shared: x.shared === true, threadId: str(x.thread_id), text: str(x.text), embedding: x.embedding, metadata: payloadParse(x.metadata),
      }));
    },
    writeVectors: (orgId, vs) => tx('memory.writeVectors', async (q) => {
      for (const subject of new Set(vs.map((v) => v.subjectId ?? undefined))) refuseOwnerMarked(orgId, await readOwnerMarksInMongo(q, orgId, subject), subject);
      const one = (await q.coll('vectors').findOne({ org_id: orgId }, ses(q))) as Doc | null;
      const held = one ? (one.embedding as number[]).length : undefined;
      for (const v of vs) if (held !== undefined && v.embedding.length !== held) throw new VectorDimensionMismatch(held, v.embedding.length);
      for (const v of vs) await labelledVectorInMongo(q, orgId, v);
    }),
    async vectorLength(orgId) {
      const one = (await c('vectors').findOne({ org_id: orgId })) as Doc | null;
      return one ? (one.embedding as number[]).length : undefined;
    },
    deleteVectorsWhere: (orgId, w, match) => tx('memory.deleteVectorsWhere', async (q) => {
      const rows = ((await q.coll('vectors').find(vectorWhereMongo(orgId, w), ses(q)).toArray()) as Doc[]).filter((x) => match === undefined || match(payloadParse(x.metadata)));
      let n = 0;
      for (const x of rows) {
        q.locks.note('vectors', [x.org_id, x.vector_id], 'exclusive');
        n += (await q.coll('vectors').deleteOne(and({ org_id: x.org_id }, { vector_id: x.vector_id }), ses(q))).deletedCount as number;
      }
      return n;
    }),
    deleteVectors: (orgId, ids, namespace) => tx('memory.deleteVectors', async (q) => {
      if (!ids.length) return 0;
      for (const id of ids) q.locks.note('vectors', [orgId, id], 'exclusive');
      const f: Doc[] = [{ org_id: orgId }, { vector_id: { $in: [...ids] } }];
      if (namespace !== undefined) f.push({ namespace });
      return (await q.coll('vectors').deleteMany(and(...f), ses(q))).deletedCount as number;
    }),

    threadRunFlags: (orgId, threadId) => tx('memory.threadRunFlags', (q) => runFlags(q, orgId, threadId)),
    purgeStart: (orgId, threadId, o) => tx('memory.purgeStart', async (q) => {
      const th = await lockThreadInMongo(q, orgId, threadId, 'exclusive');
      if (o.buildingHorizonMs !== undefined) {
        if (!th || th.state !== 'building') return { outcome: 'not-building' as const };
        const past = await q.coll('threads').findOne(and({ org_id: orgId }, { thread_id: threadId }, { $expr: { $lte: ['$last_activity_at', { $subtract: ['$$NOW', o.buildingHorizonMs] }] } }), ses(q));
        if (!past) return { outcome: 'not-building' as const };
      }
      if (o.idle) {
        if (!th || th.state === 'building') return { outcome: 'not-building' as const };
        const past = th.state === 'deleting' || await q.coll('threads').findOne(and({ org_id: orgId }, { thread_id: threadId }, { $expr: { $lte: ['$last_activity_at', idleCutoff(o.idle)] } }), ses(q));
        if (!past) return { outcome: 'not-building' as const };
      }
      const runs = await runFlags(q, orgId, threadId);
      if (runs.some((r) => r.held) || (!o.allowInFlight && runs.some((r) => r.inFlight))) return { outcome: 'refused' as const, runs };
      // THE AGE SWEEP keeps what the run sweep keeps (sql.ts): a run waiting on a person keeps its thread.
      if (o.idle && runs.some((r) => r.waits)) return { outcome: 'refused' as const, runs };
      if (!th) return { outcome: 'no-thread' as const, runs };
      if (th.state !== 'deleting') await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: threadId }), { $set: { state: 'deleting' } }, ses(q));
      return { outcome: 'marked' as const, runs };
    }),
    treeHolders: (orgId, runIds) => treeHoldersPath(cancel.engine(orgId), runIds),
    unfinishedUnder: (orgId, runIds) => unfinishedUnderPath(cancel.engine(orgId), runIds),
    purgeRun: (orgId, runId, sides, ttlMs, tomb) => purgePath(cancel.engine(orgId), runId, sides, ttlMs, tomb, true), // a thread's own rule for a run in flight was asked first
    purgeBatch: (orgId, threadId, table, batch, absent) => tx(`memory.purge.${table}`, async (q) => {
      // `absent` (ops.ts purgeTables): only while the thread has no row, read in this transaction's own snapshot.
      if (absent) {
        q.locks.note('threads', [orgId, threadId], 'shared');
        if (await q.coll('threads').findOne(and({ org_id: orgId }, { thread_id: threadId }), { ...ses(q), projection: { _id: 1 } })) return -1;
      }
      const f = PURGE_FILTER[table](orgId, threadId);
      const ids = ((await q.coll(table).find(f, { ...ses(q), projection: { _id: 1 } }).limit(Math.trunc(batch)).toArray()) as Doc[]).map((x) => x._id);
      if (!ids.length) return 0;
      q.locks.note(table, [orgId, threadId], 'exclusive');
      return (await q.coll(table).deleteMany(and(f, { _id: { $in: ids } }), ses(q))).deletedCount as number;
    }),
    async purgeEvidence(orgId, threadId) {
      return (await system.suggPurgeThread(orgId, threadId)).evidence;
    },
    deleteThreadRow: (orgId, threadId) => tx('memory.purge.threads', async (q) => {
      q.locks.note('threads', [orgId, threadId], 'exclusive');
      return (await q.coll('threads').deleteOne(and({ org_id: orgId }, { thread_id: threadId }), ses(q))).deletedCount as number;
    }),
    threadState: (orgId, threadId) => tx('memory.purgeThreadState', async (q) => {
      const del = async (table: string, f: Doc) => { q.locks.note(table, [orgId, 'thread', threadId], 'exclusive'); return (await q.coll(table).deleteMany(f, ses(q))).deletedCount as number; };
      const n = await del('call_claims', PURGE_FILTER.call_claims(orgId, threadId));
      await del('tool_call_late_reports', PURGE_FILTER.tool_call_late_reports(orgId, threadId));
      return n + await del('semantic_pairs', PURGE_FILTER.semantic_pairs(orgId, threadId));
    }),
    async stateThreads(orgId) {
      const ids = new Set<string>();
      for (const v of await engine.coll('call_claims').distinct('scope_id', { org_id: orgId, scope_kind: 'thread' })) ids.add(String(v));
      for (const v of await engine.coll('tool_call_late_reports').distinct('scope_id', { org_id: orgId, scope_kind: 'thread', scope_id: { $ne: null } })) ids.add(String(v));
      for (const v of await engine.coll('semantic_pairs').distinct('thread_id', { org_id: orgId })) ids.add(String(v));
      return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async buildingThreads(orgId, horizonMs, limit) {
      const rows = (await c('threads').find(and({ org_id: orgId }, { state: 'building' }, { $expr: { $lte: ['$last_activity_at', { $subtract: ['$$NOW', horizonMs] }] } }))
        .sort({ last_activity_at: 1 }).limit(Math.trunc(limit)).toArray()) as Doc[];
      return rows.map((x) => String(x.thread_id));
    },
    async idleThreads(orgId, pick, limit) {
      const rows = (await c('threads').find(and({ org_id: orgId }, { $or: [{ $and: [{ state: 'live' }, { $expr: { $lte: ['$last_activity_at', idleCutoff(pick)] } }] }, { state: 'deleting' }] }))
        .sort({ last_activity_at: 1, thread_id: 1 }).limit(Math.trunc(limit)).toArray()) as Doc[];
      return rows.map((x) => String(x.thread_id));
    },
    ...mongoCopies(engine, keys),
    ...mongoBuilders(engine, keys),
  };
}

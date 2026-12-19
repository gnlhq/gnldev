// The copies of the conversation-and-memory domain on MongoDB (plan A11b; the same rules and order as sql-copies.ts).
// The destination `threads` row FOR UPDATE writes its `fence`; the identity row (`message_batches`, no `fence` in its
// validator) is read under the destination's fence and written by updates conditional on its `cursor`, so a racing
// call meets a write conflict on the thread and runs again. THE SOURCE CHECK reads the source plainly; a clone's last
// transaction reads the source in its snapshot (FOR SHARE writes nothing on MongoDB).
import { randomUUID } from 'node:crypto';
import { threadOwnerDecision } from '../admission/rules.js';
import { readOwnerMarksInMongo } from '../owners/mongo.js';
import { mongoValue } from '../sql-helpers.js';
import { literal, mongoLong, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { STORE_NOW } from '../time.js';
import type { KeyRing } from '../keys.js';
import { ImportItemsError, ThreadCopyConflictError, ThreadCopyStoppedError, ThreadMissingError } from './errors.js';
import { namedByReflections, observationVectorId, omOf, refuseOwnerMarked, sameOwner, sourceCheck, type CopyOwner, type MemoryImpl, type MessagePut, type ThreadRow } from './ops.js';
import { payloadJson, payloadParse, labelledVectorInMongo, lockThreadInMongo, threadOfMongo } from './mongo.js';
import { payloadText } from '../values.js';

type Doc = Record<string, any>;
type CopiesImpl = Pick<MemoryImpl, 'cloneStart' | 'cloneChunk' | 'cloneFinish' | 'importStart' | 'importChunk' | 'importFinish'>;
interface Identity { cursor: number; sourceInc: string | null; destInc: string | null; owner: CopyOwner | null; finished: boolean }

const lng = (n: number) => mongoLong('value', n);
const ses = (q: MongoTx) => ({ session: q.session });
const and = (...c: Doc[]): Doc => ({ $and: c });
const ZEROS = () => ({ om_observed_seq: lng(0), om_observe_seq: lng(0), om_reflect_seq: lng(0), om_next_pos: lng(0), fence: lng(0) });

/** The first-wins insert of a document that has no `fence`: a plain read of the key, then an upsert only when absent. */
export async function insertIfAbsentMongo(q: MongoTx, table: string, key: Doc, values: Doc): Promise<'inserted' | 'existed'> {
  q.locks.note(table, Object.values(key), 'exclusive');
  const f = and(...Object.entries(key).map(([k, v]) => ({ [k]: v })));
  if (await q.coll(table).findOne(f, ses(q))) return 'existed';
  const set: Doc = {};
  for (const [k, v] of Object.entries({ ...key, ...values })) set[k] = mongoValue(v);
  const r = await q.coll(table).updateOne(f, [{ $set: set }], { upsert: true, ...ses(q) });
  return r.upsertedCount === 1 ? 'inserted' : 'existed';
}

export function mongoCopies(engine: MongoEngine, _keys: KeyRing): CopiesImpl {
  const tx = <T>(label: string, fn: (q: MongoTx) => Promise<T>) => engine.transaction(fn, { label });
  const marks = async (q: MongoTx, orgId: string, owner: CopyOwner) => {
    const s = owner.subjectId ?? undefined;
    refuseOwnerMarked(orgId, await readOwnerMarksInMongo(q, orgId, s), s);
  };
  const idKey = (orgId: string, threadId: string, kind: string, key: string) => and({ org_id: orgId }, { thread_id: threadId }, { kind }, { batch_key: key });
  const identityIn = async (q: MongoTx, orgId: string, threadId: string, kind: 'clone' | 'import', key: string): Promise<Identity | undefined> => {
    q.locks.note('message_batches', [orgId, threadId, kind, key], 'exclusive');
    const r = (await q.coll('message_batches').findOne(idKey(orgId, threadId, kind, key), ses(q))) as Doc | null;
    if (!r) return undefined;
    return {
      cursor: readMongoWhole(r.cursor) ?? 0, sourceInc: r.source_incarnation ?? null, destInc: r.dest_incarnation ?? null,
      owner: r.dest_owner_kind ? { kind: r.dest_owner_kind, subjectId: r.dest_owner_subject_id ?? null } : null, finished: r.finished_at instanceof Date,
    };
  };
  const setIdentity = async (q: MongoTx, orgId: string, threadId: string, kind: string, key: string, from: number, cursor: number, finish: boolean) => {
    const u = await q.coll('message_batches').updateOne(and(idKey(orgId, threadId, kind, key), { cursor: lng(from) }), [{ $set: { cursor: literal(lng(cursor)), ...(finish ? { finished_at: '$$NOW' } : {}) } }], ses(q));
    if (u.matchedCount !== 1) throw new TypeError('@gnldev/durable: a copy\'s identity row changed under its thread\'s lock');
  };
  const plainThread = async (q: MongoTx, orgId: string, threadId: string): Promise<ThreadRow | undefined> => {
    const r = (await q.coll('threads').findOne(and({ org_id: orgId }, { thread_id: threadId }), ses(q))) as Doc | null;
    return r ? threadOfMongo(r) : undefined;
  };
  const insertMessage = (q: MongoTx, orgId: string, threadId: string, seq: number, m: MessagePut, createdAt?: Date) =>
    insertIfAbsentMongo(q, 'messages', { org_id: orgId, thread_id: threadId, seq: lng(seq) }, {
      run_id: null, role: m.role, content: payloadText(m.content ?? null), text: m.text, embedding: m.embedding ? [...m.embedding] : null, metadata: payloadJson(m.metadata), created_at: createdAt ?? STORE_NOW,
    });
  const obsRows = async (q: MongoTx, orgId: string, threadId: string) => ((await q.coll('observations').find(and({ org_id: orgId }, { thread_id: threadId }), ses(q)).toArray()) as Doc[])
    .map((x) => ({ level: readMongoWhole(x.level)!, seq: readMongoWhole(x.seq)!, toSeq: readMongoWhole(x.to_seq), pos: readMongoWhole(x.pos)!, sourceIds: x.source_ids, condensed: x.condensed === true }));
  const goLive = async (q: MongoTx, orgId: string, threadId: string, kind: string, key: string, cursor: number) => {
    const rows = await obsRows(q, orgId, threadId);
    const named = namedByReflections(rows);
    for (const r of rows.filter((x) => x.level === 0 && x.condensed && !named.has(x.seq))) {
      await q.coll('observations').updateOne(and({ org_id: orgId }, { thread_id: threadId }, { level: lng(0) }, { seq: lng(r.seq) }), { $set: { condensed: false } }, ses(q));
    }
    const om = omOf(rows);
    await setIdentity(q, orgId, threadId, kind, key, cursor, cursor, true);
    await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: threadId }), [{ $set: {
      state: literal('live'), om_observed_seq: literal(lng(om.observed)), om_observe_seq: literal(lng(om.observe)), om_reflect_seq: literal(lng(om.reflect)), om_next_pos: literal(lng(om.nextPos)), last_activity_at: '$$NOW',
    } }], ses(q));
  };
  const cloneDest = async (q: MongoTx, orgId: string, p: { src: string; dst: string; owner: CopyOwner }, pre?: { dst: ThreadRow | undefined }): Promise<Identity | 'already'> => {
    const dst = pre ? pre.dst : await lockThreadInMongo(q, orgId, p.dst, 'exclusive');
    const id = await identityIn(q, orgId, p.dst, 'clone', p.src);
    if (!dst || dst.state === 'deleting') throw new ThreadMissingError(p.dst, dst ? 'deleting' : 'gone');
    if (!id || dst.parentThreadId !== p.src || !sameOwner({ kind: dst.ownerKind, subjectId: dst.ownerSubjectId }, p.owner)) throw new ThreadCopyConflictError(p.dst, 'it is not this clone\'s destination any more');
    if (dst.state === 'live') { if (id.finished) return 'already'; throw new ThreadCopyConflictError(p.dst, 'it is live and this clone is not finished'); }
    return id;
  };
  const destCheck = async (q: MongoTx, orgId: string, p: { threadId: string; key: string; inc: string; owner: CopyOwner }): Promise<ThreadRow> => {
    const row = await lockThreadInMongo(q, orgId, p.threadId, 'exclusive');
    const stop = (why: string): never => { throw new ThreadCopyStoppedError('import', p.threadId, p.key, why); };
    if (!row) return stop('was deleted');
    if (row.state === 'deleting') return stop('is being deleted');
    if (row.incarnation !== p.inc) return stop('was deleted and created again under its id');
    if (!sameOwner({ kind: row.ownerKind, subjectId: row.ownerSubjectId }, p.owner)) return stop('was claimed by another owner since this import started');
    const id = await identityIn(q, orgId, p.threadId, 'import', p.key);
    if (!id || id.destInc !== p.inc) return stop('no longer holds this import\'s record (a purge, or another import)');
    return row;
  };

  return {
    cloneStart: (orgId, p) => tx('memory.cloneStart', async (q) => {
      await marks(q, orgId, p.owner);
      const src = p.srcRow;
      const won = await insertIfAbsentMongo(q, 'threads', { org_id: orgId, thread_id: p.dst }, {
        state: 'building', owner_kind: p.owner.kind, owner_subject_id: p.owner.subjectId, owner_backfilled: false, owner_underivable: false, owner_assigned: false,
        title: src.title, metadata: payloadJson(src.metadata), parent_thread_id: p.src, incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW,
        turn_run_id: null, turn_parent_run_id: null, turn_at: null, next_seq: lng(src.nextSeq), ...ZEROS(),
      });
      if (won === 'inserted') {
        await insertIfAbsentMongo(q, 'message_batches', { org_id: orgId, thread_id: p.dst, kind: 'clone', batch_key: p.src }, { cursor: lng(0), source_incarnation: src.incarnation, created_at: STORE_NOW });
        return { outcome: 'started' as const, hi: src.nextSeq, srcInc: src.incarnation };
      }
      const dst = (await lockThreadInMongo(q, orgId, p.dst, 'exclusive'))!;
      const id = await identityIn(q, orgId, p.dst, 'clone', p.src);
      const mine = !!id && dst.parentThreadId === p.src && sameOwner({ kind: dst.ownerKind, subjectId: dst.ownerSubjectId }, p.owner);
      if (mine && dst.state === 'building' && !id.finished) return { outcome: 'resume' as const, hi: dst.nextSeq, srcInc: id.sourceInc! };
      if (mine && dst.state === 'live' && id.finished) return { outcome: 'already' as const };
      throw new ThreadCopyConflictError(p.dst, dst.state === 'deleting' ? 'it is being deleted' : 'the id names another thread');
    }),

    cloneChunk: (orgId, p) => tx('memory.cloneChunk', async (q) => {
      await marks(q, orgId, p.owner);
      const id = await cloneDest(q, orgId, p);
      if (id === 'already') return 'already' as const;
      const check = async () => { const why = sourceCheck(await plainThread(q, orgId, p.src), p.srcInc, p.owner); if (why) throw new ThreadCopyStoppedError('clone', p.dst, p.src, why); };
      await check();
      const rows = (await q.coll('messages').find(and({ org_id: orgId }, { thread_id: p.src }, { seq: { $gt: lng(id.cursor) } }, { seq: { $lt: lng(p.hi) } }), ses(q)).sort({ seq: 1 }).limit(Math.trunc(p.chunk)).toArray()) as Doc[];
      await check();
      if (!rows.length) return 'empty' as const;
      for (const x of rows) {
        await insertMessage(q, orgId, p.dst, readMongoWhole(x.seq)!, { role: x.role, content: payloadParse(x.content), text: x.text ?? null, embedding: Array.isArray(x.embedding) ? x.embedding : null, metadata: payloadParse(x.metadata) }, x.created_at as Date);
      }
      await setIdentity(q, orgId, p.dst, 'clone', p.src, id.cursor, readMongoWhole(rows[rows.length - 1]!.seq)!, false);
      await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: p.dst }), [{ $set: { last_activity_at: '$$NOW' } }], ses(q));
      return 'copied' as const;
    }),

    cloneFinish: (orgId, p) => tx('memory.cloneFinish', async (q) => {
      await marks(q, orgId, p.owner);
      // Both `threads` rows first, in ascending `thread_id`, then the identity row (R13: `threads` before its child rows).
      let src: ThreadRow | undefined;
      let dst: ThreadRow | undefined;
      for (const which of [p.src, p.dst].sort()) {
        if (which === p.src) src = await lockThreadInMongo(q, orgId, p.src, 'shared');
        else dst = await lockThreadInMongo(q, orgId, p.dst, 'exclusive');
      }
      const id = await cloneDest(q, orgId, p, { dst });
      if (id === 'already') return 'already' as const;
      const why = sourceCheck(src, p.srcInc, p.owner);
      if (why) throw new ThreadCopyStoppedError('clone', p.dst, p.src, why);
      // The observations wholly below `:hi`, read in ONE statement (the transaction's snapshot), BEFORE their vectors (MD6).
      const obs = (await q.coll('observations').find(and({ org_id: orgId }, { thread_id: p.src }, { to_seq: { $lt: lng(p.hi) } }), ses(q)).toArray()) as Doc[];
      q.locks.note('observations', [orgId, p.dst], 'exclusive');
      for (const o of obs) {
        await insertIfAbsentMongo(q, 'observations', { org_id: orgId, thread_id: p.dst, level: lng(readMongoWhole(o.level)!), seq: lng(readMongoWhole(o.seq)!) }, {
          text: o.text, from_seq: readMongoWhole(o.from_seq) === null ? null : lng(readMongoWhole(o.from_seq)!), to_seq: lng(readMongoWhole(o.to_seq)!), source_ids: o.source_ids,
          condensed: o.condensed === true, vector_state: o.vector_state, created_at: o.created_at as Date, pos: lng(readMongoWhole(o.pos)!),
        });
      }
      const wm = (await q.coll('working_memory').findOne(and({ org_id: orgId }, { scope_kind: 'thread' }, { scope_id: p.src }), ses(q))) as Doc | null;
      if (wm) await insertIfAbsentMongo(q, 'working_memory', { org_id: orgId, scope_kind: 'thread', scope_id: p.dst }, { data: wm.data, rev: lng(1), updated_at: STORE_NOW });
      const ids = obs.map((o) => observationVectorId(p.src, readMongoWhole(o.level)!, readMongoWhole(o.seq)!));
      if (ids.length) {
        for (const v of (await q.coll('vectors').find(and({ org_id: orgId }, { thread_id: p.src }, { vector_id: { $in: ids } }), ses(q)).toArray()) as Doc[]) {
          const m = /:(\d):(\d+)$/.exec(String(v.vector_id))!;
          await labelledVectorInMongo(q, orgId, {
            vectorId: observationVectorId(p.dst, Number(m[1]), Number(m[2])), embedding: v.embedding, text: v.text ?? null, metadata: payloadParse(v.metadata),
            namespace: v.namespace ?? null, subjectId: null, shared: false, threadId: p.dst, doc: null, source: 'om',
          });
        }
      }
      await goLive(q, orgId, p.dst, 'clone', p.src, (id as Identity).cursor);
      return 'finished' as const;
    }),

    importStart: (orgId, p) => tx('memory.importStart', async (q) => {
      await marks(q, orgId, p.owner);
      let row = await lockThreadInMongo(q, orgId, p.threadId, 'exclusive');
      let created = false;
      if (!row) {
        if (!sameOwner(p.owner, p.newOwner)) return { outcome: 'again' as const, owner: p.newOwner };
        const won = await insertIfAbsentMongo(q, 'threads', { org_id: orgId, thread_id: p.threadId }, {
          state: p.hi !== null ? 'building' : 'live', owner_kind: p.newOwner.kind, owner_subject_id: p.newOwner.subjectId, owner_backfilled: false, owner_underivable: false, owner_assigned: false,
          title: null, metadata: null, parent_thread_id: null, incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW,
          turn_run_id: null, turn_parent_run_id: null, turn_at: null, next_seq: lng(p.hi ?? 1), ...ZEROS(),
        });
        created = won === 'inserted';
        row = (await lockThreadInMongo(q, orgId, p.threadId, 'exclusive'))!;
      }
      const rowOwner: CopyOwner = { kind: row.ownerKind, subjectId: row.ownerSubjectId };
      if (!sameOwner(rowOwner, p.owner)) return { outcome: 'again' as const, owner: rowOwner };
      if (row.state === 'deleting') throw new ThreadMissingError(p.threadId, 'deleting');
      const id = await identityIn(q, orgId, p.threadId, 'import', p.key);
      if (id?.finished) return { outcome: 'already' as const };
      if (!created) {
        if (row.state === 'building' && !id) throw new ThreadMissingError(p.threadId, 'building');
        if (row.state === 'live' && p.hi !== null) throw new ImportItemsError(p.threadId, 'items', 'give positions, and positions go only into a new thread (the thread exists; import without positions to append)');
        threadOwnerDecision(p.threadId, { ownerKind: row.ownerKind, subjectId: row.ownerSubjectId }, p.caller);
      }
      if (!id) {
        await insertIfAbsentMongo(q, 'message_batches', { org_id: orgId, thread_id: p.threadId, kind: 'import', batch_key: p.key }, {
          cursor: lng(-1), dest_incarnation: row.incarnation, dest_owner_kind: row.ownerKind, dest_owner_subject_id: row.ownerSubjectId, created_at: STORE_NOW,
        });
        return { outcome: 'started' as const, inc: row.incarnation, owner: rowOwner, building: row.state === 'building', cursor: -1 };
      }
      if (!id.owner || !sameOwner(id.owner, rowOwner)) throw new ThreadCopyStoppedError('import', p.threadId, p.key, 'was claimed by another owner since this import started');
      return { outcome: 'resume' as const, inc: id.destInc!, owner: rowOwner, building: row.state === 'building', cursor: id.cursor };
    }),

    importChunk: (orgId, p) => tx('memory.importChunk', async (q) => {
      await marks(q, orgId, p.owner);
      const row = await destCheck(q, orgId, p);
      const id = (await identityIn(q, orgId, p.threadId, 'import', p.key))!;
      if (id.finished) return { outcome: 'already' as const };
      if (id.cursor !== p.c) return { outcome: 'again' as const, cursor: id.cursor };
      const base = row.state === 'live' ? row.nextSeq : 0;
      for (let k = 0; k < p.items.length; k++) await insertMessage(q, orgId, p.threadId, row.state === 'live' ? base + k : p.items[k]!.seq!, p.items[k]!);
      await q.coll('threads').updateOne(and({ org_id: orgId }, { thread_id: p.threadId }), [{ $set: {
        ...(row.state === 'live' ? { next_seq: literal(lng(base + p.items.length)) } : {}), last_activity_at: '$$NOW',
      } }], ses(q));
      await setIdentity(q, orgId, p.threadId, 'import', p.key, p.c, p.c + p.items.length, p.last && row.state === 'live');
      return { outcome: 'written' as const };
    }),

    importFinish: (orgId, p) => tx('memory.importFinish', async (q) => {
      await marks(q, orgId, p.owner);
      const row = await destCheck(q, orgId, p);
      const id = (await identityIn(q, orgId, p.threadId, 'import', p.key))!;
      if (id.finished) return 'already' as const;
      if (row.state !== 'building') throw new ThreadCopyStoppedError('import', p.threadId, p.key, 'is not the one this import builds');
      for (let n = 0; n < p.observations.length; n++) {
        const o = p.observations[n]!;
        await insertIfAbsentMongo(q, 'observations', { org_id: orgId, thread_id: p.threadId, level: lng(o.level), seq: lng(o.seq) }, {
          text: o.text, from_seq: o.fromSeq === null ? null : lng(o.fromSeq), to_seq: o.toSeq === null ? null : lng(o.toSeq), source_ids: o.sourceIds, condensed: o.condensed,
          vector_state: 'done', created_at: STORE_NOW, pos: lng(n + 1),
        });
      }
      await goLive(q, orgId, p.threadId, 'import', p.key, id.cursor);
      return 'finished' as const;
    }),
  };
}

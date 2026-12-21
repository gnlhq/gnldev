// The copies of the conversation-and-memory domain on SQL (plan A11b; §3b P12 clone, P13 import): each method ONE
// transaction, in R13's order: the destination owner's marks (both, MB9), then the destination `threads` row FOR
// UPDATE, then its identity row (`message_batches`, kind `clone` or `import`) FOR UPDATE. A CHUNK TAKES NO LOCK ON THE
// SOURCE (CM4): THE SOURCE CHECK reads the source row plainly, before the chunk's rows and again after them. Only a
// clone's last transaction holds two `threads` rows, in ascending `thread_id` (the source FOR SHARE).
import { randomUUID } from 'node:crypto';
import { threadOwnerDecision } from '../admission/rules.js';
import { readOwnerMarksIn } from '../owners/sql.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import type { KeyRing } from '../keys.js';
import { ImportItemsError, ThreadCopyConflictError, ThreadCopyStoppedError, ThreadMissingError } from './errors.js';
import {
  namedByReflections, observationVectorId, omOf, refuseOwnerMarked, sameOwner, sourceCheck,
  type CopyOwner, type MemoryImpl, type MessagePut, type ThreadRow,
} from './ops.js';
import { payloadJson, payloadParse, THREAD_COLS, jsonText, labelledVectorIn, lockThreadIn, parse, threadOf } from './sql.js';
import { payloadText } from '../values.js';

type CopiesImpl = Pick<MemoryImpl, 'cloneStart' | 'cloneChunk' | 'cloneFinish' | 'importStart' | 'importChunk' | 'importFinish'>;

interface Identity { cursor: number; sourceInc: string | null; destInc: string | null; owner: CopyOwner | null; finished: boolean }

export function sqlCopies(engine: SqlEngine, _keys: KeyRing): CopiesImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (q: SqlTx) => Promise<T>) => engine.transaction(fn, { label });
  const marks = async (q: SqlTx, orgId: string, owner: CopyOwner) => {
    const s = owner.subjectId ?? undefined;
    refuseOwnerMarked(orgId, await readOwnerMarksIn(q, orgId, s), s);
  };
  const identityIn = async (q: SqlTx, orgId: string, threadId: string, kind: 'clone' | 'import', key: string): Promise<Identity | undefined> => {
    const r = await lockedRead(q, { table: 'message_batches', key: { org_id: orgId, thread_id: threadId, kind, batch_key: key }, mode: 'exclusive',
      columns: [d.id('cursor'), 'source_incarnation', 'dest_incarnation', 'dest_owner_kind', 'dest_owner_subject_id', 'finished_at'] });
    if (!r) return undefined;
    const ok = d.readText(r.dest_owner_kind);
    return {
      cursor: d.readInt(r.cursor) ?? 0, sourceInc: d.readText(r.source_incarnation), destInc: d.readText(r.dest_incarnation),
      owner: ok === null ? null : { kind: ok as CopyOwner['kind'], subjectId: d.readText(r.dest_owner_subject_id) }, finished: r.finished_at !== null && r.finished_at !== undefined,
    };
  };
  const setIdentity = (q: SqlTx, orgId: string, threadId: string, kind: string, key: string, cursor: number, finish: boolean) =>
    q.query(`UPDATE ${t('message_batches')} SET ${d.id('cursor')} = $5${finish ? `, finished_at = ${d.storeNow}` : ''} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = $3 AND batch_key = $4`,
      [orgId, threadId, kind, key, d.bindInt(cursor)]);
  /** A plain read of a thread row inside the transaction (THE SOURCE CHECK takes no lock). */
  const plainThread = async (q: SqlTx, orgId: string, threadId: string): Promise<ThreadRow | undefined> => {
    const r = await q.query(`SELECT ${THREAD_COLS(d).join(', ')} FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId]);
    return r.rows[0] ? threadOf(d, r.rows[0]) : undefined;
  };
  const insertMessage = async (q: SqlTx, orgId: string, threadId: string, seq: number, m: MessagePut, createdAt?: ExactTime) => {
    q.locks.note('messages', [orgId, threadId, seq], 'exclusive');
    await firstWinsInsert(q, { table: 'messages', key: { org_id: orgId, thread_id: threadId, seq: d.bindInt(seq) }, values: {
      run_id: null, role: m.role, content: payloadText(m.content ?? null), text: m.text, embedding: jsonText(m.embedding), metadata: payloadJson(m.metadata), created_at: createdAt ?? STORE_NOW,
    } });
  };
  const obsRows = async (q: SqlTx, orgId: string, threadId: string) => (await q.query(
    `SELECT ${d.id('level')}, seq, to_seq, pos, ${d.jsonRead('source_ids')}, condensed FROM ${t('observations')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId],
  )).rows.map((x: Row) => ({ level: d.readInt(x.level)!, seq: d.readInt(x.seq)!, toSeq: d.readInt(x.to_seq), pos: d.readInt(x.pos)!, sourceIds: parse(d.readText(x.source_ids)), condensed: d.readBool(x.condensed)! }));
  /** The last transaction's end: the `om_*` columns derived from the rows written, `live`, the identity finished. */
  const goLive = async (q: SqlTx, orgId: string, threadId: string, kind: string, key: string, cursor: number) => {
    const rows = await obsRows(q, orgId, threadId);
    const named = namedByReflections(rows);
    for (const r of rows.filter((x) => x.level === 0 && x.condensed && !named.has(x.seq))) {
      await q.query(`UPDATE ${t('observations')} SET condensed = ${d.boolParam('$4')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('level')} = 0 AND seq = $3`, [orgId, threadId, d.bindInt(r.seq), d.bindBool(false)]);
    }
    const om = omOf(rows);
    await setIdentity(q, orgId, threadId, kind, key, cursor, true);
    await q.query(`UPDATE ${t('threads')} SET state = 'live', om_observed_seq = $3, om_observe_seq = $4, om_reflect_seq = $5, om_next_pos = $6, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND thread_id = $2`,
      [orgId, threadId, d.bindInt(om.observed), d.bindInt(om.observe), d.bindInt(om.reflect), d.bindInt(om.nextPos)]);
  };
  /** A clone's destination under its lock: `building` with its unfinished identity goes on. */
  const cloneDest = async (q: SqlTx, orgId: string, p: { src: string; dst: string; owner: CopyOwner }, pre?: { dst: ThreadRow | undefined }): Promise<Identity | 'already'> => {
    const dst = pre ? pre.dst : await lockThreadIn(q, orgId, p.dst, 'exclusive');
    const id = await identityIn(q, orgId, p.dst, 'clone', p.src);
    if (!dst || dst.state === 'deleting') throw new ThreadMissingError(p.dst, dst ? 'deleting' : 'gone');
    if (!id || dst.parentThreadId !== p.src || !sameOwner({ kind: dst.ownerKind, subjectId: dst.ownerSubjectId }, p.owner)) throw new ThreadCopyConflictError(p.dst, 'it is not this clone\'s destination any more');
    if (dst.state === 'live') { if (id.finished) return 'already'; throw new ThreadCopyConflictError(p.dst, 'it is live and this clone is not finished'); }
    return id;
  };

  return {
    cloneStart: (orgId, p) => tx('memory.cloneStart', async (q) => {
      // P12 step 2: the marks, the destination `building` with `next_seq = :hi`, and its identity row.
      await marks(q, orgId, p.owner);
      const src = p.srcRow;
      const won = await firstWinsInsert(q, { table: 'threads', key: { org_id: orgId, thread_id: p.dst }, values: {
        state: 'building', owner_kind: p.owner.kind, owner_subject_id: p.owner.subjectId, owner_backfilled: false, owner_underivable: false, owner_assigned: false,
        title: src.title, metadata: payloadJson(src.metadata), parent_thread_id: p.src, incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW,
        next_seq: d.bindInt(src.nextSeq), om_observed_seq: d.bindInt(0), om_observe_seq: d.bindInt(0), om_reflect_seq: d.bindInt(0), om_next_pos: d.bindInt(0),
      } });
      if (won === 'inserted') {
        await firstWinsInsert(q, { table: 'message_batches', key: { org_id: orgId, thread_id: p.dst, kind: 'clone', batch_key: p.src }, values: { cursor: d.bindInt(0), source_incarnation: src.incarnation, created_at: STORE_NOW } });
        return { outcome: 'started' as const, hi: src.nextSeq, srcInc: src.incarnation };
      }
      // A conflict refuses, except the resume of this clone and the same clone already finished (MC7).
      const dst = (await lockThreadIn(q, orgId, p.dst, 'exclusive'))!;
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
      // The source rows after the cursor and below `:hi`, in ONE statement; then the source row again.
      const rows = (await q.query(
        `SELECT seq, ${d.id('role')}, ${d.jsonRead('content')}, ${d.id('text')}, ${d.jsonRead('embedding')}, ${d.jsonRead('metadata')}, ${d.exactTimeRead('created_at')} AS created_at FROM ${t('messages')} `
        + `WHERE org_id = $1 AND thread_id = $2 AND seq > $3 AND seq < $4 ORDER BY seq LIMIT ${Math.trunc(p.chunk)}`,
        [orgId, p.src, d.bindInt(id.cursor), d.bindInt(p.hi)],
      )).rows;
      await check();
      if (!rows.length) return 'empty' as const;
      for (const x of rows) {
        await insertMessage(q, orgId, p.dst, d.readInt(x.seq)!, {
          role: d.readText(x.role)!, content: payloadParse(d.readText(x.content)), text: d.readText(x.text), embedding: parse(d.readText(x.embedding)) as number[] | null, metadata: payloadParse(d.readText(x.metadata)),
        }, d.readTime(x.created_at)!);
      }
      await setIdentity(q, orgId, p.dst, 'clone', p.src, d.readInt(rows[rows.length - 1]!.seq)!, false);
      await q.query(`UPDATE ${t('threads')} SET last_activity_at = ${d.storeNow} WHERE org_id = $1 AND thread_id = $2`, [orgId, p.dst]);
      return 'copied' as const;
    }),

    cloneFinish: (orgId, p) => tx('memory.cloneFinish', async (q) => {
      // P12 step 4: the marks; the two `threads` rows in ascending `thread_id` (the source FOR SHARE, the only source lock).
      await marks(q, orgId, p.owner);
      // Both `threads` rows first, in ascending `thread_id`, then the identity row (R13: `threads` before its child rows).
      let src: ThreadRow | undefined;
      let dst: ThreadRow | undefined;
      for (const which of [p.src, p.dst].sort()) {
        if (which === p.src) src = await lockThreadIn(q, orgId, p.src, 'shared');
        else dst = await lockThreadIn(q, orgId, p.dst, 'exclusive');
      }
      const id = await cloneDest(q, orgId, p, { dst });
      if (id === 'already') return 'already' as const;
      const why = sourceCheck(src, p.srcInc, p.owner);
      if (why) throw new ThreadCopyStoppedError('clone', p.dst, p.src, why);
      // The observations wholly below `:hi`, both levels, in ONE statement, BEFORE their vectors (MD6).
      q.locks.note('observations', [orgId, p.dst], 'exclusive');
      await q.query(
        `INSERT INTO ${t('observations')} (org_id, thread_id, ${d.id('level')}, seq, ${d.id('text')}, from_seq, to_seq, source_ids, condensed, vector_state, created_at, pos) `
        + `SELECT org_id, $3, ${d.id('level')}, seq, ${d.id('text')}, from_seq, to_seq, source_ids, condensed, vector_state, created_at, pos FROM ${t('observations')} WHERE org_id = $1 AND thread_id = $2 AND to_seq < $4`,
        [orgId, p.src, p.dst, d.bindInt(p.hi)],
      );
      // The thread-scope working memory.
      const wm = await q.query(`SELECT ${d.jsonRead('data')} FROM ${t('working_memory')} WHERE org_id = $1 AND scope_kind = 'thread' AND scope_id = $2`, [orgId, p.src]);
      if (wm.rows[0]) await firstWinsInsert(q, { table: 'working_memory', key: { org_id: orgId, scope_kind: 'thread', scope_id: p.dst }, values: { data: d.readText(wm.rows[0].data), rev: 1n, updated_at: STORE_NOW } });
      // The observation vectors of the copied rows, under new ids and the destination's thread.
      const copied = await obsRows(q, orgId, p.dst);
      const ids = copied.map((o) => observationVectorId(p.src, o.level, o.seq));
      if (ids.length) {
        const vs = await q.query(`SELECT vector_id, ${d.id('namespace')}, ${d.id('text')}, ${d.jsonRead('embedding')}, ${d.jsonRead('metadata')} FROM ${t('vectors')} WHERE org_id = $1 AND thread_id = $2 AND vector_id IN (${ids.map((_, k) => `$${k + 3}`).join(', ')})`,
          [orgId, p.src, ...ids]);
        for (const v of vs.rows) {
          const m = /:(\d):(\d+)$/.exec(d.readText(v.vector_id)!)!;
          await labelledVectorIn(q, orgId, {
            vectorId: observationVectorId(p.dst, Number(m[1]), Number(m[2])), embedding: parse(d.readText(v.embedding)) as number[], text: d.readText(v.text), metadata: payloadParse(d.readText(v.metadata)),
            namespace: d.readText(v.namespace), subjectId: null, shared: false, threadId: p.dst, doc: null, source: 'om',
          });
        }
      }
      await goLive(q, orgId, p.dst, 'clone', p.src, (id as Identity).cursor);
      return 'finished' as const;
    }),

    importStart: (orgId, p) => tx('memory.importStart', async (q) => {
      // P13 THE START: the marks of the owner a plain read found; the row inserted or read FOR UPDATE; the identity row.
      await marks(q, orgId, p.owner);
      let row = await lockThreadIn(q, orgId, p.threadId, 'exclusive');
      let created = false;
      if (!row) {
        if (!sameOwner(p.owner, p.newOwner)) return { outcome: 'again' as const, owner: p.newOwner };
        const won = await firstWinsInsert(q, { table: 'threads', key: { org_id: orgId, thread_id: p.threadId }, values: {
          state: p.hi !== null ? 'building' : 'live', owner_kind: p.newOwner.kind, owner_subject_id: p.newOwner.subjectId, owner_backfilled: false, owner_underivable: false, owner_assigned: false,
          incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW, next_seq: d.bindInt(p.hi ?? 1),
          om_observed_seq: d.bindInt(0), om_observe_seq: d.bindInt(0), om_reflect_seq: d.bindInt(0), om_next_pos: d.bindInt(0),
        } });
        created = won === 'inserted';
        row = (await lockThreadIn(q, orgId, p.threadId, 'exclusive'))!;
      }
      const rowOwner: CopyOwner = { kind: row.ownerKind, subjectId: row.ownerSubjectId };
      if (!sameOwner(rowOwner, p.owner)) return { outcome: 'again' as const, owner: rowOwner };
      if (row.state === 'deleting') throw new ThreadMissingError(p.threadId, 'deleting');
      const id = await identityIn(q, orgId, p.threadId, 'import', p.key);
      if (id?.finished) return { outcome: 'already' as const };
      if (!created) {
        if (row.state === 'building' && !id) throw new ThreadMissingError(p.threadId, 'building');
        // Explicit positions only into a thread this import builds (MD4).
        if (row.state === 'live' && p.hi !== null) throw new ImportItemsError(p.threadId, 'items', 'give positions, and positions go only into a new thread (the thread exists; import without positions to append)');
        threadOwnerDecision(p.threadId, { ownerKind: row.ownerKind, subjectId: row.ownerSubjectId }, p.caller);
      }
      if (!id) {
        await firstWinsInsert(q, { table: 'message_batches', key: { org_id: orgId, thread_id: p.threadId, kind: 'import', batch_key: p.key }, values: {
          cursor: d.bindInt(-1), dest_incarnation: row.incarnation, dest_owner_kind: row.ownerKind, dest_owner_subject_id: row.ownerSubjectId, created_at: STORE_NOW,
        } });
        return { outcome: 'started' as const, inc: row.incarnation, owner: rowOwner, building: row.state === 'building', cursor: -1 };
      }
      if (!id.owner || !sameOwner(id.owner, rowOwner)) throw new ThreadCopyStoppedError('import', p.threadId, p.key, 'was claimed by another owner since this import started');
      return { outcome: 'resume' as const, inc: id.destInc!, owner: rowOwner, building: row.state === 'building', cursor: id.cursor };
    }),

    importChunk: (orgId, p) => tx('memory.importChunk', async (q) => {
      // 1: the stored owner's marks; the thread FOR UPDATE; the identity FOR UPDATE. 2: THE DESTINATION CHECK.
      await marks(q, orgId, p.owner);
      const row = await destCheck(q, orgId, p);
      const id = (await identityIn(q, orgId, p.threadId, 'import', p.key))!;
      if (id.finished) return { outcome: 'already' as const };
      if (id.cursor !== p.c) return { outcome: 'again' as const, cursor: id.cursor };
      // 3, 4: the items; a live thread's numbers from `next_seq`.
      const base = row.state === 'live' ? row.nextSeq : 0;
      for (let k = 0; k < p.items.length; k++) await insertMessage(q, orgId, p.threadId, row.state === 'live' ? base + k : p.items[k]!.seq!, p.items[k]!);
      if (row.state === 'live') {
        await q.query(`UPDATE ${t('threads')} SET next_seq = $3, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND thread_id = $2`, [orgId, p.threadId, d.bindInt(base + p.items.length)]);
      } else await q.query(`UPDATE ${t('threads')} SET last_activity_at = ${d.storeNow} WHERE org_id = $1 AND thread_id = $2`, [orgId, p.threadId]);
      await setIdentity(q, orgId, p.threadId, 'import', p.key, p.c + p.items.length, p.last && row.state === 'live');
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
        q.locks.note('observations', [orgId, p.threadId, o.level, o.seq], 'exclusive');
        await q.query(
          `INSERT INTO ${t('observations')} (org_id, thread_id, ${d.id('level')}, seq, ${d.id('text')}, from_seq, to_seq, source_ids, condensed, vector_state, created_at, pos) `
          + `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${d.boolParam('$9')}, 'done', ${d.storeNow}, $10)`,
          [orgId, p.threadId, d.bindInt(o.level), d.bindInt(o.seq), o.text, o.fromSeq === null ? null : d.bindInt(o.fromSeq), o.toSeq === null ? null : d.bindInt(o.toSeq),
            JSON.stringify(o.sourceIds), d.bindBool(o.condensed), d.bindInt(n + 1)],
        );
      }
      await goLive(q, orgId, p.threadId, 'import', p.key, id.cursor);
      return 'finished' as const;
    }),
  };

  /** P13 THE DESTINATION CHECK (MD1): the row, its `incarnation`, its owner and the identity's token as THE START stored them. */
  async function destCheck(q: SqlTx, orgId: string, p: { threadId: string; key: string; inc: string; owner: CopyOwner }): Promise<ThreadRow> {
    const row = await lockThreadIn(q, orgId, p.threadId, 'exclusive');
    const stop = (why: string): never => { throw new ThreadCopyStoppedError('import', p.threadId, p.key, why); };
    if (!row) return stop('was deleted');
    if (row.state === 'deleting') return stop('is being deleted');
    if (row.incarnation !== p.inc) return stop('was deleted and created again under its id');
    if (!sameOwner({ kind: row.ownerKind, subjectId: row.ownerSubjectId }, p.owner)) return stop('was claimed by another owner since this import started');
    const r = await q.query(`SELECT dest_incarnation FROM ${t('message_batches')} WHERE org_id = $1 AND thread_id = $2 AND ${d.id('kind')} = 'import' AND batch_key = $3`, [orgId, p.threadId, p.key]);
    if (!r.rows[0] || d.readText(r.rows[0].dest_incarnation) !== p.inc) return stop('no longer holds this import\'s record (a purge, or another import)');
    return row;
  }
}

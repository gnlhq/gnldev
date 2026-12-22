// The erasure domain's statements on MongoDB, the same statements as sql.ts. A filter ANDs every condition as its own
// clause (`$and`); THE FENCE is a shared read of the person's document (a plain read, R13 on MongoDB); a write of a
// document is its own conflict, so a batch deletes or rewrites what it read in its transaction. Times are `$$NOW`.
import type { KeyRing } from '../keys.js';
import { displayMillis } from '../time.js';
import { literal, mongoBytes, mongoLong, readMongoBytes, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { erasePersonMemoryInMongo } from '../memory/mongo-builders.js';
import { tablesOf } from '../scheduler/installed.js';
import { ERASED_BLANK } from '../cancel/rules.js';
import { ErasureFenced, STEP_TABLES, type AuditLine, type ErasureImpl, type ReceiptRow, type SubjectStep } from './ops.js';
import { blankedPayload, purgeTables } from './rules.js';
import { pruneSuggestionInMongo } from '../system/mongo.js';
import type { UnknownKeyRow } from './types.js';

type Doc = Record<string, any>;
const ses = (q: MongoTx) => ({ session: q.session });

export function mongoErasure(engine: MongoEngine, _keys: KeyRing): ErasureImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (q: MongoTx) => Promise<T>) => engine.transaction(fn, { label });

  const fence = async (q: MongoTx, orgId: string, subjectId: string, erasureId: string) => {
    q.locks.note('subjects', [orgId, subjectId], 'shared');
    const r: Doc | null = await q.coll('subjects').findOne({ $and: [{ org_id: orgId }, { subject_id: subjectId }] }, ses(q));
    if (!r || r.state !== 'erasing' || r.erasure_id !== erasureId) throw new ErasureFenced();
  };

  /** Up to `batch` documents of `table` matching `and`, in `sort` order; `act` on their `_id`s. */
  const pick = async (q: MongoTx, table: string, and: Doc[], sort: Doc, batch: number): Promise<Doc[]> =>
    q.coll(table).find({ $and: and }, { ...ses(q), sort, limit: Math.trunc(batch) }).toArray();
  const del = async (q: MongoTx, table: string, and: Doc[], sort: Doc, batch: number): Promise<number> => {
    const rows = await pick(q, table, and, sort, batch);
    if (!rows.length) return 0;
    for (const x of rows) q.locks.note(table, [String(x._id)], 'exclusive');
    return (await q.coll(table).deleteMany({ $and: [{ _id: { $in: rows.map((x) => x._id) } }, ...and] }, ses(q))).deletedCount as number;
  };
  const upd = async (q: MongoTx, table: string, and: Doc[], sort: Doc, batch: number, set: Doc[]): Promise<number> => {
    const rows = await pick(q, table, and, sort, batch);
    if (!rows.length) return 0;
    for (const x of rows) q.locks.note(table, [String(x._id)], 'exclusive');
    return (await q.coll(table).updateMany({ $and: [{ _id: { $in: rows.map((x) => x._id) } }, ...and] }, set, ses(q))).modifiedCount as number;
  };

  const SIDE = { kind: { $in: ['dup', 'xid', 'sem'] } };
  const CLAIM_SORT = { kind: 1, scope_kind: 1, scope_id: 1, tool_name: 1, key_hash: 1 };
  const crossRun = (o: string, s: string): Doc[] => [{ org_id: o }, { kind: 'idem' }, { scope_kind: 'org' }, { scope_id: '' }, { subject_id: s }, { owner_kind: 'user' }];
  /** IN DOUBT or `running` (sql.ts `keepCond`), as one `$expr`. */
  const notDeclared = { $ne: [{ $ifNull: ['$declared_not_done_attempts', null] }, { $ifNull: ['$attempts', 1] }] };
  const keep = { $expr: { $or: [
    { $eq: ['$state', 'running'] },
    { $and: [{ $eq: ['$state', 'failed'] }, { $eq: ['$side_effect', true] }, { $ne: ['$did_not_run', true] }, notDeclared] },
    { $and: [{ $eq: ['$state', 'suspended'] }, { $ne: [{ $ifNull: ['$attempts', null] }, null] }, { $in: [{ $ifNull: ['$suspend_in_doubt', ''] }, ['running', 'failed']] }, notDeclared] },
  ] } };

  const steps: Record<SubjectStep, (q: MongoTx, o: string, s: string, b: number) => Promise<Record<string, number>>> = {
    person_records: async (q, o, s, b) => ({ person_records: await del(q, 'person_records', [{ org_id: o }, { subject_id: s }], { namespace: 1, record_key: 1 }, b) }),
    ext_records: async (q, o, s, b) => ({ ext_records: await del(q, 'ext_records', [{ org_id: o }, { subject_id: s }], { namespace: 1, record_key: 1 }, b) }),
    counters: async (q, o, s, b) => ({ counters: await del(q, 'counters', [{ org_id: o }, { subject_id: s }, { namespace: 'suggstats' }], { namespace: 1, key_hash: 1, field_hash: 1 }, b) }),
    memory: async (q, o, s) => { const r = await erasePersonMemoryInMongo(q, o, s); return { vectors: r.vectors, working_memory: r.workingMemory }; },
    side_rows: async (q, o, s, b) => {
      // Her OWN scope `('subject', <her>)` is deleted whatever a row holds (V10); then sql.ts's rules for the rest.
      const own = await del(q, 'call_claims', [{ org_id: o }, { scope_kind: 'subject' }, { scope_id: s }, SIDE], CLAIM_SORT, b);
      const gone = own + await del(q, 'call_claims', [{ org_id: o }, { subject_id: s }, SIDE, { scope_kind: 'org' }], CLAIM_SORT, b);
      const blank = Object.fromEntries(Object.keys(ERASED_BLANK).map((k) => [k, null]));
      const erased = await upd(q, 'call_claims', [{ org_id: o }, { subject_id: s }, SIDE, { scope_kind: { $ne: 'org' } }, { $nor: [{ scope_kind: 'subject', scope_id: s }] }, { windowed_call: false }], CLAIM_SORT, b,
        [{ $set: { state: 'erased', subject_id: null, ...blank } }]);
      return { call_claims: gone + erased };
    },
    answers: async (q, o, s, b) => {
      const qs = { run_id: 1, call_address_hash: 1, question_no: 1 };
      const questions = await upd(q, 'questions', [{ org_id: o }, { answered_by: s }], qs, b, [{ $set: { answered_by: null, answerer_erased_at: '$$NOW' } }]);
      const denials = await upd(q, 'call_denials', [{ org_id: o }, { $or: [{ denied_by: s }, { actor: s }] }], { run_id: 1, call_address_hash: 1 }, b, [{ $set: {
        denied_by: { $cond: [{ $eq: ['$denied_by', literal(s)] }, null, '$denied_by'] }, actor: { $cond: [{ $eq: ['$actor', literal(s)] }, null, '$actor'] }, answerer_erased_at: '$$NOW',
      } }]);
      const twins = await upd(q, 'question_twins', [{ org_id: o }, { twin_subject_id: s }], { ...qs, twin_no: 1 }, b, [{ $set: { twin_subject_id: null, twin_label: null } }]);
      return { questions, call_denials: denials, question_twins: twins };
    },
    late_reports: async (q, o, s, b) => {
      const gone = await del(q, 'tool_call_late_reports', [{ org_id: o }, { subject_id: s }, { scope_kind: null }], { report_id: 1 }, b);
      const writer = await upd(q, 'tool_call_late_reports', [{ org_id: o }, { writer_subject_id: s }, { scope_kind: null }], { report_id: 1 }, b, [{ $set: { writer_subject_id: null, erased_at: '$$NOW' } }]);
      return { tool_call_late_reports: gone + writer };
    },
    // Her suggestions in the fenced batch (sql.ts).
    suggestions: async (q, o, s, b) => {
      const lim = Math.trunc(b);
      const own = new Set(((await q.coll('suggestions').find({ $and: [{ org_id: o }, { owner_subject_id: s }] }, { ...ses(q), projection: { sugg_id: 1 } }).sort({ sugg_id: 1 }).limit(lim).toArray()) as Doc[]).map((x) => String(x.sugg_id)));
      const ids = new Set(own);
      for (const id of ((await q.coll('suggestion_evidence').distinct('sugg_id', { $and: [{ org_id: o }, { subject_id: s }] }, ses(q))) as string[]).sort().slice(0, lim)) ids.add(id);
      let evidence = 0, suggestions = 0;
      for (const id of [...ids].sort().slice(0, lim)) {
        const r = await pruneSuggestionInMongo(q, o, id, own.has(id) ? 'all' : { field: 'subject_id', value: s }, () => false);
        evidence += r.evidence; suggestions += r.suggestions;
      }
      const blanked = (await q.coll('suggestions').updateMany({ $and: [{ org_id: o }, { decided_by: s }] }, { $set: { decided_by: null } }, ses(q))).modifiedCount;
      return { suggestion_evidence: evidence, suggestions: suggestions + blanked };
    },
    trigger_fires: async (q, o, s, b) => ({ trigger_fires: await del(q, 'trigger_fires', [{ org_id: o }, { owner_key: s }], { trigger_id: 1, fire_no: 1 }, b) }),
  };

  const lineOf = (x: Doc): AuditLine => ({
    auditId: x.audit_id, actor: x.actor, actingAs: x.acting_as ?? null, targetKind: x.target_kind, targetId: x.target_id, subjectId: x.subject_id ?? null, reason: x.reason ?? null, detail: x.detail ?? null,
  });
  const same = (a: AuditLine, b: AuditLine) => a.actor === b.actor && a.actingAs === b.actingAs && a.targetId === b.targetId && a.subjectId === b.subjectId && a.reason === b.reason && a.detail === b.detail;

  return {
    async personRuns(orgId, subjectId) {
      const own: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { subject_id: subjectId }] }, { projection: { run_id: 1 } }).toArray();
      const threads: Doc[] = await c('threads').find({ $and: [{ org_id: orgId }, { owner_subject_id: subjectId }] }, { projection: { thread_id: 1 } }).toArray();
      const on: Doc[] = threads.length ? await c('runs').find({ $and: [{ org_id: orgId }, { thread_id: { $in: threads.map((x) => x.thread_id) } }] }, { projection: { run_id: 1 } }).toArray() : [];
      return [...new Set([...own, ...on].map((x) => String(x.run_id)))].sort();
    },
    async personThreads(orgId, subjectId) {
      const rows: Doc[] = await c('threads').find({ $and: [{ org_id: orgId }, { owner_subject_id: subjectId }] }, { projection: { thread_id: 1 }, sort: { thread_id: 1 } }).toArray();
      return rows.map((x) => String(x.thread_id));
    },
    async personBatches(orgId, subjectId) {
      const rows: Doc[] = await c('batches').find({ $and: [{ org_id: orgId }, { subject_id: subjectId }] }, { projection: { batch_id: 1 }, sort: { batch_id: 1 } }).toArray();
      return rows.map((x) => String(x.batch_id));
    },
    async orgPersons(orgId) {
      const out = new Set<string>();
      for (const [table, field] of [['subjects', 'subject_id'], ['runs', 'subject_id'], ['threads', 'owner_subject_id'], ['audit_log', 'subject_id']] as const) {
        for (const v of await c(table).distinct(field, { $and: [{ org_id: orgId }, { [field]: { $ne: null } }] })) if (typeof v === 'string' && v !== '') out.add(v);
      }
      return [...out];
    },
    async orgRuns(orgId, limit) {
      const rows: Doc[] = await c('runs').find({ org_id: orgId }, { projection: { run_id: 1 }, sort: { run_id: 1 }, limit: Math.trunc(limit) }).toArray();
      return rows.map((x) => String(x.run_id));
    },
    subjectStep: async (orgId, subjectId, erasureId, step, batch) => {
      const have = await tablesOf(engine);
      if (!STEP_TABLES[step].every((x) => have.has(x))) return {};
      return tx(`erasure.${step}`, async (q) => {
        await fence(q, orgId, subjectId, erasureId);
        return steps[step](q, orgId, subjectId, batch);
      });
    },
    crossRunRows: (orgId, subjectId, erasureId, batch) => tx('erasure.crossRunRows', async (q) => {
      await fence(q, orgId, subjectId, erasureId);
      const rows = await pick(q, 'call_claims', [...crossRun(orgId, subjectId), { $nor: [keep] }], { tool_name: 1, key_hash: 1 }, batch);
      let deleted = 0, reports = 0;
      for (const x of rows) {
        const hash = readMongoBytes(x.key_hash)!;
        q.locks.note('call_claims', [orgId, 'idem', 'org', '', x.tool_name, hash.toString('hex')], 'exclusive');
        reports += (await q.coll('tool_call_late_reports').deleteMany({ $and: [{ org_id: orgId }, { scope_kind: 'org' }, { scope_id: '' }, { claim_tool_name: x.tool_name }, { claim_key_hash: mongoBytes(hash) }, { claim_kind: 'idem' }] }, ses(q))).deletedCount as number;
        deleted += (await q.coll('call_claims').deleteOne({ $and: [{ _id: x._id }, ...crossRun(orgId, subjectId)] }, ses(q))).deletedCount as number;
      }
      return { deleted, reports };
    }),
    subjectSides: (orgId, subjectId, batch) => tx('erasure.subjectSides', (q) =>
      del(q, 'call_claims', [{ org_id: orgId }, { scope_kind: 'subject' }, { scope_id: subjectId }, SIDE], CLAIM_SORT, batch)),
    async keptCrossRunRows(orgId, subjectId) {
      return c('call_claims').countDocuments({ $and: [...crossRun(orgId, subjectId), keep] });
    },
    copies: (orgId, subjectId, erasureId, batch) => tx('erasure.copies', async (q) => {
      await fence(q, orgId, subjectId, erasureId);
      // The copies whose cross-run ROW is gone (sql.ts: one NOT EXISTS; here the candidates' rows read back by key).
      // Every candidate is read (a copy of a ROW that stands is skipped, never counted), at most `batch` blanked.
      const cands: Doc[] = await q.coll('tool_calls').find({ $and: [{ org_id: orgId }, { source_subject_id: subjectId }] }, { ...ses(q), sort: { call_id: 1 } }).toArray();
      let n = 0;
      for (const x of cands) {
        if (n >= batch) break;
        const row = x.source_key_hash ? await q.coll('call_claims').findOne({ $and: [{ org_id: orgId }, { kind: x.source_claim_kind }, { scope_kind: x.source_scope_kind }, { scope_id: x.source_scope_id }, { tool_name: x.source_tool_name }, { key_hash: x.source_key_hash }] }, ses(q)) : null;
        if (row) continue;
        q.locks.note('tool_calls', [orgId, x.call_id], 'exclusive');
        await q.coll('tool_calls').updateOne({ $and: [{ org_id: orgId }, { call_id: x.call_id }] }, [{ $set: { result: null, output_erased_at: '$$NOW', source_subject_id: null } }], ses(q));
        n++;
        const seq = readMongoWhole(x.event_seq);
        if (seq === null || x.run_id == null) continue;
        q.locks.note('run_events', [orgId, x.run_id, seq], 'exclusive');
        const ev: Doc | null = await q.coll('run_events').findOne({ $and: [{ org_id: orgId }, { run_id: x.run_id }, { seq: x.event_seq }] }, ses(q));
        if (!ev) continue;
        const blank = blankedPayload(String(ev.payload)); // the payload codec's text (PL132)
        await q.coll('run_events').updateOne({ _id: ev._id }, { $set: { payload: blank } }, ses(q));
      }
      // A candidate whose ROW still stands is left (it is not this step's); the batch is done when none is blanked.
      return n;
    }),
    anonymiseAudit: (orgId, p, who, after, batch, rewrite) => tx('erasure.audit', async (q) => {
      if (who) await fence(q, orgId, who.subjectId, who.erasureId);
      const and: Doc[] = [{ org_id: orgId }, { audit_id: { $gt: after } }, ...(p.kind === 'subject' ? [{ [p.column]: who!.subjectId }] : [])];
      const rows = await pick(q, 'audit_log', and, { audit_id: 1 }, batch);
      if (!rows.length) return { changed: 0 };
      let changed = 0;
      for (const x of rows) {
        const line = lineOf(x);
        const next = rewrite(line);
        if (same(line, next)) continue;
        q.locks.note('audit_log', [orgId, line.auditId], 'exclusive');
        changed += (await q.coll('audit_log').updateOne({ _id: x._id }, { $set: { actor: next.actor, acting_as: next.actingAs, target_id: next.targetId, subject_id: next.subjectId, reason: null, detail: null } }, ses(q))).modifiedCount as number;
      }
      return { last: String(rows[rows.length - 1]!.audit_id), changed };
    }),
    finishErasure: (orgId, subjectId, erasureId, rc) => tx('erasure.finish', async (q) => {
      q.locks.note('subjects', [orgId, subjectId], 'exclusive');
      const key = { $and: [{ org_id: orgId }, { subject_id: subjectId }] };
      const row: Doc | null = await q.coll('subjects').findOneAndUpdate(key, { $inc: { fence: mongoLong('fence', 1) } }, { ...ses(q), returnDocument: 'after' });
      if (!row) return (await q.coll('erasures').findOne({ $and: [{ org_id: orgId }, { erasure_id: erasureId }] }, ses(q))) ? 'existed' : 'fenced';
      if (row.state !== 'erasing' || row.erasure_id !== erasureId) return 'fenced';
      if (await q.coll('runs').findOne({ $and: [{ org_id: orgId }, { subject_id: subjectId }] }, { ...ses(q), projection: { _id: 1 } })) return 'runs-left';
      q.locks.note('erasures', [orgId, erasureId], 'exclusive');
      await q.coll('erasures').updateOne({ $and: [{ org_id: orgId }, { erasure_id: erasureId }] }, [{ $set: {
        org_id: literal(orgId), erasure_id: literal(erasureId), subject_hmac: literal(mongoBytes(rc.digest)), key_id: literal(rc.keyId),
        requested_at: row.erasing_since ?? '$$NOW', finished_at: '$$NOW', erased_by: literal(row.erased_by ?? ''), counts: literal(rc.counts),
      } }], { ...ses(q), upsert: true });
      await q.coll('subjects').deleteOne(key, ses(q));
      return 'finished';
    }),
    async orgTables() {
      return purgeTables('postgres').map((x) => x.table);
    },
    orgTableBatch: (orgId, table, batch) => tx(`erasure.purge.${table}`, async (q) => del(q, table, [{ org_id: orgId }], { _id: 1 }, batch)),
    finishPurge: (orgId) => tx('erasure.finishPurge', async (q) => {
      q.locks.note('organizations', [orgId], 'exclusive');
      await q.coll('organizations').updateOne({ $and: [{ org_id: orgId }, { status: 'purging' }] }, [{ $set: { status: 'purged', purged_at: '$$NOW', label: null, registered_at: null } }], ses(q));
    }),
    async receipts(orgId, digests) {
      if (!digests.length) return [];
      const rows: Doc[] = await c('erasures').find({ $and: [{ org_id: orgId }, { subject_hmac: { $in: digests.map((x) => mongoBytes(x)) } }] }, { sort: { erasure_id: 1 } }).toArray();
      return rows.map((x): ReceiptRow => ({
        orgId: x.org_id, erasureId: x.erasure_id, keyId: x.key_id, requestedAtMs: displayMillis(readMongoTime(x.requested_at)!), finishedAtMs: displayMillis(readMongoTime(x.finished_at)!), erasedBy: x.erased_by, counts: x.counts,
      }));
    },
    async unknownKeyIds(known) {
      const have = await tablesOf(engine);
      const ok = new Set(known);
      const out: UnknownKeyRow[] = [];
      for (const table of ['run_tombstones', 'batch_tombstones', 'erasures'] as const) {
        if (!have.has(table)) continue;
        const ids: unknown[] = await c(table).distinct('key_id', { key_id: { $ne: null } });
        for (const k of ids) if (typeof k === 'string' && !ok.has(k)) out.push({ table, keyId: k });
      }
      return out;
    },
  };
}


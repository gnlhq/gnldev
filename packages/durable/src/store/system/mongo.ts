// The system domain on MongoDB: the same paths as sql.ts, each statement the driver's form. Every stored time is a
// Date written by `$$NOW` (an update pipeline) or `$currentDate`; every whole number a Long; a counter's value a BSON
// double; digests BinData. A FOR UPDATE read writes the document's `fence` (`mongoLockedRead`), a shared read only
// reads. Lock order as on SQL (`suggestions` before `suggestion_evidence`, `runs` before `run_changes`).
import type { KeyRing } from '../keys.js';
import { literal, mongoBytes, mongoLong, mongoTime, readMongoBytes, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { requireOptionalPeer } from '../../optional-peer.js';
import { mongoFirstWins, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { STORE_NOW, displayMillis } from '../time.js';
import { prefixEnd } from '../schema/types.js';
import { recordRunChangeInMongo } from '../admission/mongo.js';
import { sha256 } from './rules.js';
import { memoOf } from './sql.js';
import type { AuditRow, AuditRowRead, EvidenceRow, EvidenceRowRead, SuggestionFull, SuggestionRow, SystemImpl } from './ops.js';
import type { PinOutcome } from './types.js';

type Doc = Record<string, any>;
type Ses = { session?: unknown };
const ses = (tx?: MongoTx): Ses => (tx ? { session: tx.session } : {});
/** A counter's delta as a BSON double (`new Double(d)`, as today's `mongo-storage.ts:829`): an upsert never writes an int. */
const double = (n: number): unknown => new (requireOptionalPeer<{ Double: new (n: number) => unknown }>('mongodb').Double)(n);
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function auditOf(x: Doc): AuditRowRead {
  return {
    orgId: x.org_id, auditId: x.audit_id, at: readMongoTime(x.at)!, actor: x.actor, action: x.action, targetKind: x.target_kind, targetId: x.target_id,
    reason: str(x.reason), actingAs: str(x.acting_as), subjectId: str(x.subject_id), detail: str(x.detail),
  };
}

/** The audit line's insert in the caller's transaction (the re-pin's, or its own): an upsert pipeline, so `at` is `$$NOW`. */
export async function insertAuditInMongo(tx: MongoTx, orgId: string, a: AuditRow): Promise<void> {
  const set = {
    org_id: literal(orgId), audit_id: literal(a.auditId), at: '$$NOW', actor: literal(a.actor), action: literal(a.action), target_kind: literal(a.targetKind),
    target_id: literal(a.targetId), reason: literal(a.reason), acting_as: literal(a.actingAs), subject_id: literal(a.subjectId), detail: literal(a.detail),
  };
  await tx.coll('audit_log').updateOne({ org_id: orgId, audit_id: a.auditId }, [{ $set: set }], { upsert: true, ...ses(tx) });
}

function suggOf(x: Doc): SuggestionRow {
  return {
    suggId: x.sugg_id, scope: x.scope, ownerSubjectId: str(x.owner_subject_id), status: x.status, rule: x.rule, mechanism: x.mechanism,
    vector: x.vector == null ? null : readMongoBytes(x.vector), embedModelId: str(x.embed_model_id), createdAt: readMongoTime(x.created_at)!,
    decidedAt: x.decided_at == null ? null : readMongoTime(x.decided_at), decidedBy: str(x.decided_by),
  };
}
function evOf(x: Doc): EvidenceRowRead & { suggId: string } {
  return {
    suggId: x.sugg_id, evidenceId: x.evidence_id, runId: str(x.run_id), sourceSuggestionId: str(x.source_suggestion_id), subjectId: str(x.subject_id),
    threadId: str(x.thread_id), tainted: x.tainted === true, addedAt: readMongoTime(x.added_at)!,
  };
}

const evidenceSet = (orgId: string, suggId: string, e: EvidenceRow) => ({
  org_id: literal(orgId), sugg_id: literal(suggId), evidence_id: literal(e.evidenceId), run_id: literal(e.runId), source_suggestion_id: literal(e.sourceSuggestionId),
  subject_id: literal(e.subjectId), thread_id: literal(e.threadId), tainted: literal(e.tainted), added_at: '$$NOW',
});

/** Per suggestion ONE transaction (sql.ts `pruneSuggestionIn`): the row `FOR UPDATE` first, the evidence `which` names, the suggestion when none is left. */
export async function pruneSuggestionInMongo(tx: MongoTx, orgId: string, suggId: string, which: { field: string; value: string } | 'all', keep: (s: SuggestionRow) => boolean): Promise<{ evidence: number; suggestions: number }> {
  const row = await mongoLockedRead(tx, { table: 'suggestions', key: { org_id: orgId, sugg_id: suggId }, mode: 'exclusive' });
  if (!row) return { evidence: 0, suggestions: 0 };
  const s = suggOf(row);
  const filter = which === 'all' ? { $and: [{ org_id: orgId }, { sugg_id: suggId }] } : { $and: [{ org_id: orgId }, { sugg_id: suggId }, { [which.field]: which.value }] };
  const del = await tx.coll('suggestion_evidence').deleteMany(filter, ses(tx));
  const left = await tx.coll('suggestion_evidence').countDocuments({ $and: [{ org_id: orgId }, { sugg_id: suggId }] }, ses(tx));
  if (which !== 'all' && (left > 0 || keep(s))) return { evidence: del.deletedCount, suggestions: 0 };
  const gone = await tx.coll('suggestions').deleteOne({ org_id: orgId, sugg_id: suggId }, ses(tx));
  return { evidence: del.deletedCount, suggestions: gone.deletedCount };
}

export function mongoSystem(engine: MongoEngine, _keys: KeyRing): SystemImpl {
  const prune = pruneSuggestionInMongo;
  const c = (s: string, tx?: MongoTx) => (tx ? tx.coll(s) : engine.coll(s));

  async function readSuggestions(orgId: string, suggId: string | undefined, f: { status?: string; scope?: string; ownerSubjectId?: string }, tx?: MongoTx): Promise<SuggestionFull[]> {
    const and: Doc[] = [{ org_id: orgId }];
    if (suggId !== undefined) and.push({ sugg_id: suggId });
    if (f.status !== undefined) and.push({ status: f.status });
    if (f.scope !== undefined) and.push({ scope: f.scope });
    if (f.ownerSubjectId !== undefined) and.push({ owner_subject_id: f.ownerSubjectId });
    const rows: SuggestionRow[] = (await c('suggestions', tx).find({ $and: and }, ses(tx)).sort({ created_at: -1, sugg_id: 1 }).toArray()).map(suggOf);
    if (!rows.length) return [];
    const evf: Doc = suggId !== undefined ? { $and: [{ org_id: orgId }, { sugg_id: suggId }] } : { org_id: orgId };
    const by = new Map<string, EvidenceRowRead[]>();
    for (const x of await c('suggestion_evidence', tx).find(evf, ses(tx)).sort({ added_at: 1, evidence_id: 1 }).toArray()) {
      const e = evOf(x); let l = by.get(e.suggId); if (!l) by.set(e.suggId, (l = [])); l.push(e);
    }
    return rows.map((row) => ({ row, evidence: by.get(row.suggId) ?? [] }));
  }

  const impl: SystemImpl = {
    async now() {
      const [d] = await engine.db.aggregate([{ $documents: [{}] }, { $project: { _id: 0, t: '$$NOW' } }]).toArray();
      return displayMillis(readMongoTime(d!.t)!);
    },
    // ── the audit trail ──
    appendAudit(orgId, row, digests, anonymise) {
      return engine.transaction(async (tx) => {
        let line = row;
        if (row.subjectId !== null) {
          const s = await tx.coll('subjects').findOne({ org_id: orgId, subject_id: row.subjectId }, ses(tx));
          if (s && s.state === 'erasing') line = anonymise(row);
          else if (!s && digests.length) {
            const r = await tx.coll('erasures').findOne({ $and: [{ org_id: orgId }, { subject_hmac: { $in: digests.map((x) => mongoBytes(x)) } }] }, ses(tx));
            if (r) line = anonymise(row);
          }
        }
        await insertAuditInMongo(tx, orgId, line);
      }, { label: 'appendAudit' });
    },
    async auditOrgIds() {
      return ((await engine.coll('audit_log').distinct('org_id')) as string[]).sort();
    },
    async readAuditWindow(orgId, scan, after) {
      const f = after ? { $and: [{ org_id: orgId }, { at: { $gt: mongoTime(after) } }] } : { org_id: orgId };
      return (await engine.coll('audit_log').find(f).sort({ at: -1, audit_id: -1 }).limit(Math.trunc(scan)).toArray()).map(auditOf);
    },
    async countAudit(orgId, after) {
      if (orgId === undefined) return engine.coll('audit_log').countDocuments({});
      return engine.coll('audit_log').countDocuments(after ? { $and: [{ org_id: orgId }, { at: { $gt: mongoTime(after) } }] } : { org_id: orgId });
    },
    async purgedAt(orgId) {
      const o = await engine.coll('organizations').findOne({ org_id: orgId });
      return o?.purged_at ? readMongoTime(o.purged_at) ?? undefined : undefined;
    },
    sweepAuditBatch(orgId, olderThanMs, nowMs, limit) {
      return engine.transaction(async (tx) => {
        const cutoff = nowMs === undefined ? { $expr: { $lt: ['$at', { $subtract: ['$$NOW', olderThanMs] }] } } : { at: { $lt: new Date(Math.trunc(nowMs) - olderThanMs) } };
        const rows: AuditRowRead[] = (await tx.coll('audit_log').find({ $and: [{ org_id: orgId }, cutoff] }, ses(tx)).sort({ at: 1, audit_id: 1 }).limit(limit).toArray()).map(auditOf);
        if (rows.length) await tx.coll('audit_log').deleteMany({ $and: [{ org_id: orgId }, { audit_id: { $in: rows.map((r) => r.auditId) } }] }, ses(tx));
        return rows;
      }, { label: 'sweepAuditBatch' });
    },
    // ── the sweep over ext_records ──
    async scanExt(orgId, namespace, afterKey, limit) {
      const and: Doc[] = [{ org_id: orgId }, { namespace }];
      if (afterKey !== undefined) and.push({ record_key: { $gt: afterKey } });
      return (await engine.coll('ext_records').find({ $and: and }).sort({ record_key: 1 }).limit(limit).toArray()).map((x: Doc) => ({ key: x.record_key, text: x.value }));
    },
    deleteExt(orgId, namespace, keys) {
      if (!keys.length) return Promise.resolve(0);
      return engine.transaction(async (tx) => {
        for (const k of keys) tx.locks.note('ext_records', [orgId, namespace, k], 'exclusive');
        return (await tx.coll('ext_records').deleteMany({ $and: [{ org_id: orgId }, { namespace }, { record_key: { $in: [...keys] } }] }, ses(tx))).deletedCount as number;
      }, { label: 'deleteExt' });
    },
    async runExists(orgId, runId) {
      return (await engine.coll('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 } })) !== null;
    },
    // ── counters ──
    addCounters(orgId, namespace, key, entries, subjectId) {
      return engine.transaction(async (tx) => {
        const kh = sha256(key);
        const out: Record<string, number> = {};
        for (const e of entries) {
          const fh = sha256(e.field);
          tx.locks.note('counters', [orgId, namespace, kh, fh], 'exclusive');
          const doc = await tx.coll('counters').findOneAndUpdate(
            { org_id: orgId, namespace, key_hash: mongoBytes(kh), field_hash: mongoBytes(fh) },
            { $inc: { value: double(e.delta) }, $setOnInsert: { counter_key: key, field: e.field, subject_id: subjectId }, $currentDate: { updated_at: true } },
            { upsert: true, returnDocument: 'after', ...ses(tx) },
          );
          out[e.field] = Number(doc.value);
        }
        return out;
      }, { label: 'addCounters' });
    },
    async readCounters(orgId, namespace, key) {
      const rows = await engine.coll('counters').find({ $and: [{ org_id: orgId }, { namespace }, { key_hash: mongoBytes(sha256(key)) }] }).toArray();
      return rows.filter((x: Doc) => x.counter_key === key).map((x: Doc) => ({ field: x.field, value: Number(x.value) }));
    },
    async runOwner(orgId, runId) {
      const x = await engine.coll('runs').findOne({ org_id: orgId, run_id: runId });
      return x ? { orgId, ownerKind: x.owner_kind, subjectId: str(x.subject_id) } : undefined;
    },
    // ── MCP pins ──
    pin(orgId, server, tool, full) {
      return engine.transaction(async (tx): Promise<PinOutcome> => {
        const key = { org_id: orgId, server, tool };
        const won = await mongoFirstWins(tx, { table: 'mcp_pins', key, values: { description_hash: mongoBytes(full), hash_len: mongoLong('hash_len', 64), unparsed_key: null } });
        if (won === 'inserted') return { outcome: 'pinned' };
        const r = (await tx.coll('mcp_pins').findOne(key, ses(tx)))!;
        if (r.unparsed_key != null) return { outcome: 'unparsed' };
        const standing = readMongoBytes(r.description_hash)!;
        if (readMongoWhole(r.hash_len) === 64) return standing.equals(full) ? { outcome: 'match', widened: false } : { outcome: 'changed', pinned: standing.toString('hex').slice(0, 16) };
        if (!standing.equals(full.subarray(0, 8))) return { outcome: 'changed', pinned: standing.toString('hex') };
        const u = await tx.coll('mcp_pins').updateOne(
          { $and: [{ org_id: orgId }, { server }, { tool }, { description_hash: mongoBytes(standing) }, { hash_len: 16 }] },
          { $set: { description_hash: mongoBytes(full), hash_len: mongoLong('hash_len', 64) } }, ses(tx),
        );
        return { outcome: 'match', widened: u.modifiedCount === 1 };
      }, { label: 'pin' });
    },
    repin(orgId, server, tool, shown, next, audit) {
      return engine.transaction(async (tx) => {
        const row = await mongoLockedRead(tx, { table: 'mcp_pins', key: { org_id: orgId, server, tool }, mode: 'exclusive' });
        if (!row) return 'absent' as const;
        const standing = readMongoBytes(row.description_hash)!;
        if (standing.equals(next) && row.unparsed_key == null) return 'same' as const;
        if (!standing.equals(shown)) return 'stale' as const;
        const u = await tx.coll('mcp_pins').updateOne(
          { $and: [{ org_id: orgId }, { server }, { tool }, { description_hash: mongoBytes(shown) }] },
          { $set: { description_hash: mongoBytes(next), hash_len: mongoLong('hash_len', 64), unparsed_key: null } }, ses(tx),
        );
        if (u.modifiedCount !== 1) return 'stale' as const;
        await insertAuditInMongo(tx, orgId, audit);
        return 'repinned' as const;
      }, { label: 'repin' });
    },
    // ── cache ──
    async cacheSet(orgId, key, value, ttlMs) {
      const set = { org_id: literal(orgId), cache_key: literal(key), value: literal(value), expires_at: ttlMs === null ? literal(null) : { $add: ['$$NOW', ttlMs] } };
      await engine.coll('cache').updateOne({ org_id: orgId, cache_key: key }, [{ $set: set }], { upsert: true });
    },
    async cacheGet(orgId, key) {
      const x = await engine.coll('cache').findOne({ $and: [{ org_id: orgId }, { cache_key: key }, { $or: [{ expires_at: null }, { $expr: { $gt: ['$expires_at', '$$NOW'] } }] }] });
      return x ? String(x.value) : undefined;
    },
    async cacheDelete(orgId, key) {
      return (await engine.coll('cache').deleteOne({ org_id: orgId, cache_key: key })).deletedCount > 0;
    },
    async cacheDeletePrefix(orgId, prefix) {
      return (await engine.coll('cache').deleteMany({ $and: [{ org_id: orgId }, { cache_key: { $gte: prefix } }, { cache_key: { $lt: prefixEnd(prefix) } }] })).deletedCount;
    },
    async cacheSweep(orgId, batch) {
      const orgs = orgId !== undefined ? [orgId] : ((await engine.coll('cache').distinct('org_id', { expires_at: { $ne: null } })) as string[]);
      let n = 0;
      for (const o of orgs) {
        for (;;) {
          const k = await engine.transaction(async (tx) => {
            const due = await tx.coll('cache').find({ $and: [{ org_id: o }, { expires_at: { $ne: null } }, { $expr: { $lte: ['$expires_at', '$$NOW'] } }] }, ses(tx)).sort({ expires_at: 1 }).limit(batch).toArray();
            if (!due.length) return 0;
            return (await tx.coll('cache').deleteMany({ $and: [{ org_id: o }, { cache_key: { $in: due.map((x: Doc) => x.cache_key) } }] }, ses(tx))).deletedCount as number;
          }, { label: 'cacheSweep' });
          n += k;
          if (k < batch) break;
        }
      }
      return n;
    },
    // ── person records ──
    async personPut(orgId, r) {
      await engine.coll('person_records').updateOne({ org_id: orgId, subject_id: r.subjectId, namespace: r.namespace, record_key: r.key }, { $set: { value: r.value } }, { upsert: true });
    },
    async personGet(orgId, subjectId, namespace, key) {
      const x = await engine.coll('person_records').findOne({ org_id: orgId, subject_id: subjectId, namespace, record_key: key });
      return x ? String(x.value) : undefined;
    },
    async personDelete(orgId, subjectId, namespace, key) {
      return (await engine.coll('person_records').deleteOne({ org_id: orgId, subject_id: subjectId, namespace, record_key: key })).deletedCount > 0;
    },
    async personDeleteAll(orgId, subjectId, namespace) {
      return (await engine.coll('person_records').deleteMany({ org_id: orgId, subject_id: subjectId, namespace })).deletedCount;
    },
    async personList(orgId, namespace, keyPrefix) {
      const and: Doc[] = [{ org_id: orgId }, { namespace }];
      if (keyPrefix) and.push({ record_key: { $gte: keyPrefix } }, { record_key: { $lt: prefixEnd(keyPrefix) } });
      return (await engine.coll('person_records').find({ $and: and }).sort({ record_key: 1, subject_id: 1 }).toArray()).map((x: Doc) => ({ subjectId: x.subject_id, namespace: x.namespace, key: x.record_key, value: String(x.value) }));
    },
    // ── whole records ──
    async extGet(orgId, namespace, key) {
      const x = await engine.coll('ext_records').findOne({ org_id: orgId, namespace, record_key: key });
      return x ? String(x.value) : undefined;
    },
    async extList(orgId, namespace, keyPrefix) {
      const and: Doc[] = [{ org_id: orgId }, { namespace }];
      if (keyPrefix) and.push({ record_key: { $gte: keyPrefix } }, { record_key: { $lt: prefixEnd(keyPrefix) } });
      return (await engine.coll('ext_records').find({ $and: and }).sort({ record_key: 1 }).toArray()).map((x: Doc) => ({ key: x.record_key, text: String(x.value) }));
    },
    // ── suggestions ──
    suggInsert(orgId, row, first) {
      return engine.transaction(async (tx) => {
        const won = await mongoFirstWins(tx, {
          table: 'suggestions', key: { org_id: orgId, sugg_id: row.suggId },
          values: {
            scope: row.scope, owner_subject_id: row.ownerSubjectId, type: 'memory-lesson', status: 'pending', rule: row.rule, mechanism: row.mechanism,
            vector: row.vector === null ? null : mongoBytes(row.vector), embed_model_id: row.embedModelId, created_at: STORE_NOW, decided_at: null, decided_by: null,
          },
        });
        if (won === 'inserted' && first) await tx.coll('suggestion_evidence').updateOne({ org_id: orgId, sugg_id: row.suggId, evidence_id: first.evidenceId }, [{ $set: evidenceSet(orgId, row.suggId, first) }], { upsert: true, ...ses(tx) });
        return won;
      }, { label: 'suggInsert' });
    },
    suggRead: (orgId, suggId, f) => readSuggestions(orgId, suggId, f),
    suggDecide(orgId, suggId, status, by, birth) {
      return engine.transaction(async (tx) => {
        if (!(await mongoLockedRead(tx, { table: 'suggestions', key: { org_id: orgId, sugg_id: suggId }, mode: 'exclusive' }))) return undefined;
        const u = await tx.coll('suggestions').updateOne(
          { $and: [{ org_id: orgId }, { sugg_id: suggId }, { status: 'pending' }] },
          [{ $set: { status: literal(status), decided_by: literal(by), decided_at: '$$NOW' } }], ses(tx),
        );
        const [s] = await readSuggestions(orgId, suggId, {}, tx);
        if (!s) return undefined;
        const b = birth(s);
        if (b) {
          if (b.subjectId !== null) await mongoFirstWins(tx, { table: 'person_records', key: { org_id: orgId, subject_id: b.subjectId, namespace: 'lesson', record_key: b.suggId }, values: { value: b.text } });
          else await mongoFirstWins(tx, { table: 'ext_records', key: { org_id: orgId, namespace: 'lesson', record_key: b.suggId }, values: { subject_id: null, thread_id: null, run_id: null, family_root_id: null, value: b.text, rev: mongoLong('rev', 1), created_at: STORE_NOW, updated_at: STORE_NOW } });
        }
        return { status: s.row.status as 'approved' | 'rejected', alreadyDecided: u.modifiedCount === 0 };
      }, { label: 'suggDecide' });
    },
    evidenceAdd(orgId, suggId, ev) {
      return engine.transaction(async (tx) => {
        if (!(await mongoLockedRead(tx, { table: 'suggestions', key: { org_id: orgId, sugg_id: suggId }, mode: 'shared' }))) return 'absent' as const;
        const key = ev.runId !== null ? { org_id: orgId, sugg_id: suggId, run_id: ev.runId } : { org_id: orgId, sugg_id: suggId, source_suggestion_id: ev.sourceSuggestionId };
        const found = await mongoLockedRead(tx, { table: 'suggestion_evidence', key, mode: 'exclusive' });
        if (found) return 'already' as const;
        await tx.coll('suggestion_evidence').updateOne({ org_id: orgId, sugg_id: suggId, evidence_id: ev.evidenceId }, [{ $set: evidenceSet(orgId, suggId, ev) }], { upsert: true, ...ses(tx) });
        return 'added' as const;
      }, { label: 'evidenceAdd' });
    },
    async suggEraseSubject(orgId, subjectId) {
      const ids = new Set<string>((await engine.coll('suggestion_evidence').distinct('sugg_id', { $and: [{ org_id: orgId }, { subject_id: subjectId }] })) as string[]);
      const own = new Set<string>((await engine.coll('suggestions').distinct('sugg_id', { $and: [{ org_id: orgId }, { owner_subject_id: subjectId }] })) as string[]);
      for (const id of own) ids.add(id);
      const out = { evidence: 0, suggestions: 0, blanked: 0 };
      for (const id of [...ids].sort()) {
        const r = await engine.transaction((tx) => prune(tx, orgId, id, own.has(id) ? 'all' : { field: 'subject_id', value: subjectId }, () => false), { label: 'suggEraseSubject' });
        out.evidence += r.evidence; out.suggestions += r.suggestions;
      }
      out.blanked = (await engine.transaction((tx): Promise<{ modifiedCount: number }> => tx.coll('suggestions').updateMany({ $and: [{ org_id: orgId }, { decided_by: subjectId }] }, { $set: { decided_by: null } }, ses(tx)), { label: 'suggBlankDecider' })).modifiedCount;
      return out;
    },
    async suggPurgeThread(orgId, threadId) {
      const ids = ((await engine.coll('suggestion_evidence').distinct('sugg_id', { $and: [{ org_id: orgId }, { thread_id: threadId }] })) as string[]).sort();
      const out = { evidence: 0, suggestions: 0 };
      for (const id of ids) {
        const r = await engine.transaction((tx) => prune(tx, orgId, id, { field: 'thread_id', value: threadId }, (s) => s.status !== 'pending'), { label: 'suggPurgeThread' });
        out.evidence += r.evidence; out.suggestions += r.suggestions;
      }
      return out;
    },
    lessonsEraseSubject(orgId, subjectId) {
      return engine.transaction(async (tx) => {
        const lessons = (await tx.coll('person_records').deleteMany({ $and: [{ org_id: orgId }, { subject_id: subjectId }, { namespace: 'lesson' }] }, ses(tx))).deletedCount;
        const counters = (await tx.coll('counters').deleteMany({ $and: [{ org_id: orgId }, { subject_id: subjectId }, { namespace: 'suggstats' }] }, ses(tx))).deletedCount;
        return { lessons, counters };
      }, { label: 'lessonsEraseSubject' });
    },
    async lessonRows(orgId, subjectId) {
      const out: Array<{ key: string; text: string }> = [];
      if (subjectId !== undefined) {
        for (const x of await engine.coll('person_records').find({ $and: [{ org_id: orgId }, { subject_id: subjectId }, { namespace: 'lesson' }] }).sort({ record_key: 1 }).toArray()) out.push({ key: `lesson:res:${subjectId}:${x.record_key}`, text: String(x.value) });
      }
      for (const x of await engine.coll('ext_records').find({ $and: [{ org_id: orgId }, { namespace: 'lesson' }] }).sort({ record_key: 1 }).toArray()) out.push({ key: `lesson:org:${x.record_key}`, text: String(x.value) });
      return out;
    },
    // ── the freeze and the memo ──
    async readFrozen(orgId, runId) {
      const x = await engine.coll('run_details').findOne({ org_id: orgId, run_id: runId }, { projection: { lessons: 1 } });
      return x && x.lessons != null ? JSON.stringify(x.lessons) : undefined;
    },
    writeFrozen(orgId, runId, text) {
      return engine.transaction(async (tx) => {
        const value = JSON.parse(text) as unknown;
        const won = await mongoFirstWins(tx, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values: { lessons: value, created_at: STORE_NOW } });
        if (won === 'inserted') return { won: true, text };
        const u = await tx.coll('run_details').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { lessons: null }] }, [{ $set: { lessons: mongoValue(value) } }], ses(tx));
        if (u.modifiedCount === 1) return { won: true, text };
        const x = await tx.coll('run_details').findOne({ org_id: orgId, run_id: runId }, ses(tx));
        return { won: false, text: JSON.stringify(x!.lessons) };
      }, { label: 'writeFrozen' });
    },
    async memoRead(orgId, runId) {
      const x = await engine.coll('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { sugg_state: 1, sugg_id: 1, sugg_merged: 1 } });
      if (!x) return undefined;
      return memoOf(str(x.sugg_state), str(x.sugg_id), x.sugg_merged == null ? null : x.sugg_merged === true);
    },
    memoClaim(orgId, runId) {
      return engine.transaction(async (tx) => {
        tx.locks.note('runs', [orgId, runId], 'exclusive');
        const u = await tx.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { sugg_state: null }] }, { $set: { sugg_state: 'pending' } }, ses(tx));
        if (u.modifiedCount === 1) { await recordRunChangeInMongo(tx, orgId, runId); return true; }
        return (await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, ses(tx))) ? false : undefined;
      }, { label: 'memoClaim' });
    },
    memoWrite(orgId, runId, memo) {
      return engine.transaction(async (tx) => {
        tx.locks.note('runs', [orgId, runId], 'exclusive');
        const set = memo.state === 'found' ? { sugg_state: 'found', sugg_id: memo.suggId, sugg_merged: memo.merged } : { sugg_state: 'none', sugg_id: null, sugg_merged: null };
        const u = await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: set }, ses(tx));
        if (u.matchedCount === 0) return false;
        await recordRunChangeInMongo(tx, orgId, runId);
        return true;
      }, { label: 'memoWrite' });
    },
  };
  return impl;
}

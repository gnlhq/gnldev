// THE SUGGESTIONS AND LESSONS (I:23, I:37, I:92-I:95; design §9g.3 (6), §7b `suggestions`, `suggestion_evidence`,
// `person_records`, §8 "freeze a run's lessons", "a run's suggestion memo"), the step `legacy-suggestions`, after
// `legacy-runs` (a memo lands on its run's row, a freeze on its run's `run_details` row). 0.18 kept them as journal
// keys of each scope (the root's, and each organization's under `org:<id>:`, `scopedKey`), read here in one pass over
// the journal table:
//   - `sugg:<id>` (`SuggestionRecord`) with its decision claim `sugg:<id>:decision` (`{ approve, by?, at }`): ONE
//     transaction per suggestion, the `suggestions` row first-wins (`created_at` = the record's `at`; `status`, `decided_at`,
//     `decided_by` the record's, or the claim's when the record is still `pending`: 0.18's decide repaired the flip on its
//     next call, the claim is the decision) and its evidence rows (`run_id`, or `source_suggestion_id` on an organization's
//     promotion; `subject_id`, `thread_id`, `tainted`; `added_at` = the entry's `at`; one row per run or source, the
//     first kept); `vecB64` becomes the `vector` bytes. Both keys are recorded as moved in that transaction.
//   - `lesson:res:<res>:<id>` → the `person_records` row `(subject_id = <res>, namespace 'lesson', record_key = <id>)`, the
//     record whole (the id is one suggestion id: no ':', so `<res>` is everything before the last ':');
//     `lesson:org:<id>` → the `ext_records` row `(namespace 'lesson', record_key = <id>)` (settings.ts `carry`).
//   - `<run>:cfg:lessons` (`{ ids, text }`) → `run_details.lessons` of that run, as the freeze writes it: the row inserted
//     with `lessons` and `created_at` = the upgrade's clock when absent (a freeze whose run was never born, the orphan the
//     retention sweep ages out), else `lessons` set while it is NULL.
//   - `<run>:sugg:gen` (`{ suggId: null, pending: true }` | `{ suggId: null }` | `{ suggId, merged }`) → the run row's
//     `sugg_state` (`pending`, `none`, `found`), `sugg_id`, `sugg_merged`, while `sugg_state` is NULL.
// THE DROPPED KEYS (moved-keys.ts): a record of these families the store cannot hold (no 0.18 shape, an id the store
// refuses, a memo whose run is not in the store) is not carried; it holds a person's rule text, lesson or ids, and
// nothing after the upgrade reads the journal table, so it is recorded as moved in its own transaction (deleted by
// `legacy-journal-delete`) and listed under `dropped`.
// RESUMABLE: every write is first-wins or conditional on the column still being NULL, and its keys are recorded in the
// same transaction; a second run changes nothing.
import { StoreValueError } from '../errors.js';
import { mongoBytes, type MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { gateId, payloadText } from '../values.js';
import { carriedTime, scopeOf, whole } from './carry.js';
import { journalValue, legacyRows, legacyTableExists } from './legacy.js';
import { recordMoved } from './moved-keys.js';
import { recordRunChangeIn } from '../admission/sql.js';
import { recordRunChangeInMongo } from '../admission/mongo.js';

export interface SuggestionsReport {
  /** Suggestions carried (with their evidence rows). */
  readonly suggestions: number;
  readonly evidence: number;
  readonly lessons: number;
  /** Lessons freezes carried onto `run_details.lessons`. */
  readonly freezes: number;
  /** Learning memos carried onto their run row. */
  readonly memos: number;
  /** Rows (or columns) already there: an earlier run of the step, left as they are. */
  readonly existed: number;
  /** Keys not carried and deleted with the moved ones (see THE DROPPED KEYS above), by 0.18 key. */
  readonly dropped: readonly string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const LONG = Number.MAX_SAFE_INTEGER;
const FREEZE = ':cfg:lessons';
const MEMO = ':sugg:gen';

/** A store id, or a refusal the caller turns into a dropped key. */
const id = (field: string, v: unknown, max?: number): string => {
  if (typeof v !== 'string') throw new StoreValueError(field, 'is not text');
  return gateId(field, v, max);
};
const idOpt = (field: string, v: unknown): string | null => (v === undefined || v === null ? null : id(field, v));

interface SuggestionPlan {
  orgId: string;
  suggId: string;
  row: Obj;
  evidence: Obj[];
  keys: string[];
}

/** The suggestion's rows from its record and its decision claim; throws StoreValueError when the store cannot hold it. */
function planSuggestion(engine: Engine, orgId: string, suggId: string, rec: unknown, decision: unknown): Omit<SuggestionPlan, 'keys'> {
  const r = obj(rec);
  if (!r || r.v !== 1) throw new StoreValueError('suggestion', 'is no 0.18 suggestion record');
  const scope = r.scope;
  if (scope !== 'personal' && scope !== 'org') throw new StoreValueError('scope', 'is neither personal nor org');
  const owner = scope === 'personal' ? id('resourceId', r.resourceId) : null;
  const created = finite(r.at);
  if (created === undefined) throw new StoreValueError('at', 'is no time');
  let status = r.status;
  if (status !== 'pending' && status !== 'approved' && status !== 'rejected') throw new StoreValueError('status', 'is no status');
  let decidedAt = finite(r.decidedAt);
  let decidedBy = r.decidedBy;
  const claim = obj(decision);
  if (status === 'pending' && claim && typeof claim.approve === 'boolean') {
    status = claim.approve ? 'approved' : 'rejected';
    decidedAt = finite(claim.at) ?? created;
    decidedBy = claim.by;
  }
  const t = (ms: number): ExactTime => carriedTime(engine, ms);
  const vecText = str(r.vecB64);
  const vector = vecText ? Buffer.from(vecText, 'base64') : null;
  const row: Obj = {
    scope, owner_subject_id: owner, type: 'memory-lesson', status, rule: id('rule', r.rule, LONG), mechanism: id('mechanism', r.mechanism, LONG),
    vector: vector === null ? null : engine.family === 'mongo' ? mongoBytes(vector) : engine.dialect.bindBytes(vector),
    embed_model_id: vector === null ? null : idOpt('embedModelId', r.embedModelId), created_at: t(created),
    decided_at: status === 'pending' || decidedAt === undefined ? null : t(decidedAt), decided_by: status === 'pending' ? null : idOpt('decidedBy', decidedBy),
  };
  const seen = new Set<string>();
  const evidence: Obj[] = [];
  const entries = Array.isArray(r.evidence) ? r.evidence : [];
  for (const [n, raw] of entries.entries()) {
    const e = obj(raw);
    if (!e) throw new StoreValueError('evidence', 'holds an entry that is no object');
    const source = idOpt('sourceSuggestionId', e.sourceSuggestionId);
    const run = source === null ? id('runId', e.runId) : null;
    const once = source === null ? `r:${run}` : `s:${source}`;
    if (seen.has(once)) continue; // one row per run or source (the store's unique keys); 0.18's append kept the first
    seen.add(once);
    evidence.push({
      evidence_id: `018-${n}`, run_id: run, source_suggestion_id: source, subject_id: idOpt('resourceId', e.resourceId), thread_id: idOpt('threadId', e.threadId),
      tainted: e.tainted === true, added_at: t(finite(e.at) ?? created),
    });
  }
  return { orgId: id('orgId', orgId), suggId: id('suggId', suggId), row, evidence };
}

async function insertSuggestion(engine: Engine, p: SuggestionPlan): Promise<'inserted' | 'existed'> {
  const suggId = p.suggId;
  const values = p.row;
  const key = { org_id: p.orgId, sugg_id: suggId };
  const evKey = (e: Obj) => ({ org_id: p.orgId, sugg_id: suggId, evidence_id: e.evidence_id });
  const evValues = (e: Obj) => { const { evidence_id: _x, ...rest } = e; return rest; };
  if (engine.family === 'mongo') {
    return engine.transaction(async (tx: MongoTx) => {
      const won = await mongoInsertIfAbsent(tx, { table: 'suggestions', key, values });
      if (won === 'inserted') for (const e of p.evidence) await mongoInsertIfAbsent(tx, { table: 'suggestion_evidence', key: evKey(e), values: evValues(e) });
      await recordMoved(tx, p.keys);
      return won;
    }, { label: 'upgrade.suggestions' });
  }
  return engine.transaction(async (tx: SqlTx) => {
    const won = await firstWinsInsert(tx, { table: 'suggestions', key, values });
    if (won === 'inserted') for (const e of p.evidence) await firstWinsInsert(tx, { table: 'suggestion_evidence', key: evKey(e), values: evValues(e) });
    await recordMoved(tx, p.keys);
    return won;
  }, { label: 'upgrade.suggestions' });
}

/** A first-wins row (person_records lessons) with its key recorded as moved. */
async function insertRow(engine: Engine, table: string, key: Obj, values: Obj, legacyKey: string): Promise<'inserted' | 'existed'> {
  return engine.family === 'mongo'
    ? engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table, key, values }); await recordMoved(tx, [legacyKey]); return w; }, { label: 'upgrade.suggestions' })
    : engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table, key, values }); await recordMoved(tx, [legacyKey]); return w; }, { label: 'upgrade.suggestions' });
}

/** The freeze: the `run_details` row inserted with `lessons` when absent, else `lessons` set while NULL. */
async function carryFreeze(engine: Engine, orgId: string, runId: string, value: { ids: string[]; text: string }, legacyKey: string): Promise<'inserted' | 'existed'> {
  const key = { org_id: orgId, run_id: runId };
  if (engine.family === 'mongo') {
    return engine.transaction(async (tx) => {
      let won = await mongoInsertIfAbsent(tx, { table: 'run_details', key, values: { lessons: value, created_at: STORE_NOW } });
      if (won === 'existed') {
        const u = await tx.coll('run_details').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { lessons: null }] }, { $set: { lessons: value } }, { session: tx.session });
        if (u.modifiedCount === 1) won = 'inserted';
      }
      await recordMoved(tx, [legacyKey]);
      return won;
    }, { label: 'upgrade.suggestions' });
  }
  return engine.transaction(async (tx) => {
    const text = JSON.stringify(value);
    let won = await firstWinsInsert(tx, { table: 'run_details', key, values: { lessons: text, created_at: STORE_NOW } });
    if (won === 'existed') {
      const u = await tx.query(`UPDATE ${tx.dialect.table('run_details')} SET lessons = $1 WHERE org_id = $2 AND run_id = $3 AND lessons IS NULL`, [text, orgId, runId]);
      if (u.rowCount === 1) won = 'inserted';
    }
    await recordMoved(tx, [legacyKey]);
    return won;
  }, { label: 'upgrade.suggestions' });
}

type Memo = { state: 'pending' } | { state: 'none' } | { state: 'found'; suggId: string; merged: boolean };

/** The memo onto its run row while `sugg_state` is NULL; `absent` when the run is not in the store. */
async function carryMemo(engine: Engine, orgId: string, runId: string, memo: Memo, legacyKey: string): Promise<'inserted' | 'existed' | 'absent'> {
  const suggId = memo.state === 'found' ? memo.suggId : null;
  const merged = memo.state === 'found' ? memo.merged : null;
  if (engine.family === 'mongo') {
    return engine.transaction(async (tx) => {
      const run = await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: tx.session });
      if (!run) return 'absent' as const;
      const u = await tx.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { sugg_state: null }] }, { $set: { sugg_state: memo.state, sugg_id: suggId, sugg_merged: merged } }, { session: tx.session });
      await recordMoved(tx, [legacyKey]);
      // The memo is a shown change (as `memoWrite` writes it): the feed last (P5-12).
      if (u.modifiedCount === 1) await recordRunChangeInMongo(tx, orgId, runId);
      return u.modifiedCount === 1 ? 'inserted' as const : 'existed' as const;
    }, { label: 'upgrade.suggestions' });
  }
  return engine.transaction(async (tx) => {
    const d = tx.dialect;
    const run = await tx.query(`SELECT 1 AS found FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
    if (!run.rows.length) return 'absent' as const;
    const u = await tx.query(
      `UPDATE ${d.table('runs')} SET sugg_state = $1, sugg_id = $2, sugg_merged = ${merged === null ? 'NULL' : d.boolParam('$5')} WHERE org_id = $3 AND run_id = $4 AND sugg_state IS NULL`,
      merged === null ? [memo.state, suggId, orgId, runId] : [memo.state, suggId, orgId, runId, d.bindBool(merged)],
    );
    await recordMoved(tx, [legacyKey]);
    // The memo is a shown change (as `memoWrite` writes it): the feed last (P5-12).
    if (u.rowCount === 1) await recordRunChangeIn(tx, orgId, runId);
    return u.rowCount === 1 ? 'inserted' as const : 'existed' as const;
  }, { label: 'upgrade.suggestions' });
}

/** A dropped key, recorded as moved in its own transaction (THE DROPPED KEYS). */
const drop = (engine: Engine, legacyKey: string): Promise<void> => engine.transaction((tx) => recordMoved(tx as never, [legacyKey]), { label: 'upgrade.suggestions.drop' });

function memoOf(v: unknown): Memo | undefined {
  const m = obj(v);
  if (!m) return undefined;
  if (m.suggId === null || m.suggId === undefined) return m.pending === true ? { state: 'pending' } : { state: 'none' };
  if (typeof m.suggId !== 'string') return undefined;
  try { return { state: 'found', suggId: gateId('suggId', m.suggId), merged: m.merged === true }; } catch (e) { if (e instanceof StoreValueError) return undefined; throw e; }
}

function freezeOf(v: unknown): { ids: string[]; text: string } | undefined {
  const f = obj(v);
  if (!f || !Array.isArray(f.ids) || !f.ids.every((x) => typeof x === 'string') || typeof f.text !== 'string') return undefined;
  return { ids: f.ids as string[], text: f.text };
}

/** The step `legacy-suggestions` (see the file's head). */
export async function moveLegacySuggestions(engine: Engine): Promise<SuggestionsReport> {
  const out = { suggestions: 0, evidence: 0, lessons: 0, freezes: 0, memos: 0, existed: 0, dropped: [] as string[] };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  const records = new Map<string, { orgId: string; suggId: string; key: string; value: unknown }>();
  const decisions = new Map<string, { key: string; value: unknown }>();
  const count = (w: 'inserted' | 'existed', field: 'lessons' | 'freezes' | 'memos') => { if (w === 'inserted') out[field]++; else out.existed++; };
  const refused = (e: unknown): boolean => { if (e instanceof StoreValueError) return true; throw e; };
  for await (const row of legacyRows(engine, 'run_journal')) {
    const legacyKey = String(row.key);
    const { orgId, rest } = scopeOf(legacyKey);
    const value = journalValue(row);
    if (rest.startsWith('sugg:')) {
      const tail = rest.slice('sugg:'.length);
      if (!tail.includes(':')) records.set(`${orgId}\0${tail}`, { orgId, suggId: tail, key: legacyKey, value });
      else if (tail.endsWith(':decision') && !tail.slice(0, -':decision'.length).includes(':')) decisions.set(`${orgId}\0${tail.slice(0, -':decision'.length)}`, { key: legacyKey, value });
      continue;
    }
    if (rest.startsWith('lesson:res:') || rest.startsWith('lesson:org:')) {
      if (value === null) continue; // a deletion: nothing to carry
      const personal = rest.startsWith('lesson:res:');
      const tail = rest.slice('lesson:res:'.length);
      const cut = tail.lastIndexOf(':');
      try {
        const doc = obj(value);
        if (!doc || doc.v !== 1 || (personal && cut <= 0)) throw new StoreValueError('lesson', 'is no 0.18 lesson record');
        const text = payloadText(doc);
        const o = id('orgId', orgId);
        const w = personal
          ? await insertRow(engine, 'person_records', { org_id: o, subject_id: id('resourceId', tail.slice(0, cut)), namespace: 'lesson', record_key: id('suggId', tail.slice(cut + 1)) }, { value: text }, legacyKey)
          : await insertRow(engine, 'ext_records', { org_id: o, namespace: 'lesson', record_key: id('suggId', tail) }, {
            subject_id: null, thread_id: null, run_id: null, family_root_id: null, value: text, rev: whole(engine, 'rev', 1),
            created_at: carriedTime(engine, finite(doc.at) ?? Number(row.created_at ?? 0)), updated_at: carriedTime(engine, finite(doc.at) ?? Number(row.created_at ?? 0)),
          }, legacyKey);
        count(w, 'lessons');
      } catch (e) { if (refused(e)) { await drop(engine, legacyKey); out.dropped.push(legacyKey); } }
      continue;
    }
    for (const [suffix, kind] of [[FREEZE, 'freeze'], [MEMO, 'memo']] as const) {
      if (!rest.endsWith(suffix) || rest.length === suffix.length) continue;
      const runId = rest.slice(0, -suffix.length);
      if (value === null) break;
      try {
        const o = id('orgId', orgId), r = id('runId', runId);
        if (kind === 'freeze') {
          const f = freezeOf(value);
          if (!f) throw new StoreValueError('lessons', 'is no 0.18 frozen block');
          count(await carryFreeze(engine, o, r, f, legacyKey), 'freezes');
        } else {
          const m = memoOf(value);
          if (!m) throw new StoreValueError('memo', 'is no 0.18 learning memo');
          const w = await carryMemo(engine, o, r, m, legacyKey);
          if (w === 'absent') throw new StoreValueError('memo', 'names a run the store does not hold');
          count(w, 'memos');
        }
      } catch (e) { if (refused(e)) { await drop(engine, legacyKey); out.dropped.push(legacyKey); } }
      break;
    }
  }
  for (const [k, r] of records) {
    const decision = decisions.get(k);
    decisions.delete(k);
    if (r.value === null) continue;
    const keys = [r.key, ...(decision ? [decision.key] : [])];
    try {
      const p = planSuggestion(engine, r.orgId, r.suggId, r.value, decision?.value);
      const w = await insertSuggestion(engine, { ...p, keys });
      if (w === 'inserted') { out.suggestions++; out.evidence += p.evidence.length; } else out.existed++;
    } catch (e) {
      if (refused(e)) { for (const key of keys) { await drop(engine, key); out.dropped.push(key); } }
    }
  }
  // A decision claim with no record: its suggestion is gone; the claim names who decided, so it goes too.
  for (const d of decisions.values()) { await drop(engine, d.key); out.dropped.push(d.key); }
  return out;
}

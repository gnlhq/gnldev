// The system domain's operations (plan A10, §2.2 `store/<domain>/ops.ts`): one function per row of its package, with
// its typed input and result, over sql.ts or mongo.ts. Here, once for every store: THE ORGANIZATION FROM THE BOUND
// PORT, the id gate, the counter's refusals, the sweep's namespace map and its in-code age test, the audit page's
// window, the lesson order, and how the freeze and the memo sequence their transactions.
import { CounterDeltaNotFiniteError, CounterKeyReservedError, StoreValueError, StoreViewRefusedError } from '../errors.js';
import { landing } from '../landing.js';
import { portOfGiven } from '../link.js';
import type { Store } from '../port.js';
import { counterAnswered, describeRestriction, hasPerson, readScope, writeOrg, type RunOwnerRead } from '../restriction.js';
import { displayMillis, type ExactTime } from '../time.js';
import { digestBytes, gateId, payloadOf, payloadText } from '../values.js';
import { evidenceQualityOf, type SuggestionEvidence } from '../../suggestions.js';
import {
  COUNTER_SUGGSTATS, COUNTER_USER, INJECTED_FIELD, LESSON_NAMESPACE, REASON_LIMIT, SUBJECT_DIGEST_TAG, SWEEP_BATCH, TARGET_DIGEST_TAG,
  anonymisedAuditLine, auditScan, engineCounterFamily, newAuditId, sha256, sweepPlaceOf, typedSweepOf,
} from './rules.js';
import type {
  AuditItem, AuditLineWrite, AuditPage, AuditQuery, CacheKey, CacheWrite, CounterAdd, CounterRead, DecideInput, EvidenceWrite, FreezeInput,
  FrozenLessons, LessonRead, LogSweepInput, LogSweepResult, MemoClaim, PersonRecord, PersonRecordKey, PersonRecordWrite, PinInput, PinOutcome,
  RepinInput, RepinOutcome, ScenarioQuery, Scoped, SuggestionEvidenceRecord, SuggestionMemo, SuggestionRecordRead, SuggestionStatus, SuggestionWrite,
} from './types.js';

// ── what sql.ts and mongo.ts implement, with the organization resolved and every id gated ─────────────

/** An audit line as the implementations write it. */
export interface AuditRow {
  readonly auditId: string;
  readonly actor: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly reason: string | null;
  readonly actingAs: string | null;
  readonly subjectId: string | null;
  readonly detail: string | null;
}
/** An audit line as read back. */
export interface AuditRowRead extends AuditRow { readonly orgId: string; readonly at: ExactTime }

export interface SuggestionRow {
  readonly suggId: string;
  readonly scope: 'personal' | 'org';
  readonly ownerSubjectId: string | null;
  readonly status: SuggestionStatus;
  readonly rule: string;
  readonly mechanism: string;
  readonly vector: Buffer | null;
  readonly embedModelId: string | null;
  readonly createdAt: ExactTime;
  readonly decidedAt: ExactTime | null;
  readonly decidedBy: string | null;
}
export interface EvidenceRow {
  readonly evidenceId: string;
  readonly runId: string | null;
  readonly sourceSuggestionId: string | null;
  readonly subjectId: string | null;
  readonly threadId: string | null;
  readonly tainted: boolean;
}
export interface EvidenceRowRead extends EvidenceRow { readonly addedAt: ExactTime }
export interface SuggestionFull { readonly row: SuggestionRow; readonly evidence: EvidenceRowRead[] }

/** The lesson a decision gives birth to, in the decision's transaction (insert if absent). */
export type LessonBirth = { readonly subjectId: string | null; readonly suggId: string; readonly text: string };

/** The suggestions' listing filter, on columns. */
export interface SuggestionFilter { readonly status?: SuggestionStatus; readonly scope?: 'personal' | 'org'; readonly ownerSubjectId?: string }

export interface SystemImpl {
  /** The store's clock (STORE_NOW()), epoch milliseconds. */
  now(): Promise<number>;
  // the audit trail
  /** The line, anonymised in the same transaction when its person is `erasing` or erased (`anonymise` is applied). */
  appendAudit(orgId: string, row: AuditRow, subjectDigests: readonly Buffer[], anonymise: (r: AuditRow) => AuditRow): Promise<void>;
  auditOrgIds(): Promise<string[]>;
  /** The newest `scan` lines of `orgId` (after `after` when given), newest first. */
  readAuditWindow(orgId: string, scan: number, after: ExactTime | undefined): Promise<AuditRowRead[]>;
  countAudit(orgId: string | undefined, after: ExactTime | undefined): Promise<number>;
  purgedAt(orgId: string): Promise<ExactTime | undefined>;
  /** One batch of the age sweep: up to `limit` lines older than the horizon deleted in one transaction; the deleted rows. */
  sweepAuditBatch(orgId: string, olderThanMs: number, nowMs: number | undefined, limit: number): Promise<AuditRowRead[]>;
  // the sweep over ext_records
  scanExt(orgId: string, namespace: string, afterKey: string | undefined, limit: number): Promise<Array<{ key: string; text: string }>>;
  deleteExt(orgId: string, namespace: string, keys: readonly string[]): Promise<number>;
  runExists(orgId: string, runId: string): Promise<boolean>;
  // counters
  addCounters(orgId: string, namespace: string, key: string, entries: ReadonlyArray<{ field: string; delta: number }>, subjectId: string | null): Promise<Record<string, number>>;
  readCounters(orgId: string, namespace: string, key: string): Promise<Array<{ field: string; value: number }>>;
  runOwner(orgId: string, runId: string): Promise<RunOwnerRead>;
  // MCP pins
  pin(orgId: string, server: string, tool: string, full: Buffer): Promise<PinOutcome>;
  repin(orgId: string, server: string, tool: string, shown: Buffer, next: Buffer, audit: AuditRow): Promise<RepinOutcome>;
  // cache
  cacheSet(orgId: string, key: string, value: string, ttlMs: number | null): Promise<void>;
  cacheGet(orgId: string, key: string): Promise<string | undefined>;
  cacheDelete(orgId: string, key: string): Promise<boolean>;
  cacheDeletePrefix(orgId: string, prefix: string): Promise<number>;
  /** The maintenance pass's expiry sweep, per organization, in batches; the rows deleted. */
  cacheSweep(orgId: string | undefined, batch: number): Promise<number>;
  // person records
  personPut(orgId: string, r: PersonRecord<string>): Promise<void>;
  personGet(orgId: string, subjectId: string, namespace: string, key: string): Promise<string | undefined>;
  personDelete(orgId: string, subjectId: string, namespace: string, key: string): Promise<boolean>;
  /** Every record of the person in the namespace, in ONE statement: the rows deleted. */
  personDeleteAll(orgId: string, subjectId: string, namespace: string): Promise<number>;
  /** One namespace across persons, a key range on `(org_id, namespace, record_key)`. */
  personList(orgId: string, namespace: string, keyPrefix: string | undefined): Promise<PersonRecord<string>[]>;
  // whole records of ext_records read by an organization other than the port's own (the root's)
  extGet(orgId: string, namespace: string, key: string): Promise<string | undefined>;
  extList(orgId: string, namespace: string, keyPrefix: string | undefined): Promise<Array<{ key: string; text: string }>>;
  // suggestions
  suggInsert(orgId: string, row: Omit<SuggestionRow, 'createdAt' | 'decidedAt' | 'decidedBy' | 'status'>, first: EvidenceRow | undefined): Promise<'inserted' | 'existed'>;
  suggRead(orgId: string, suggId: string | undefined, filter: SuggestionFilter): Promise<SuggestionFull[]>;
  suggDecide(orgId: string, suggId: string, status: 'approved' | 'rejected', by: string | null, birth: (s: SuggestionFull) => LessonBirth | undefined): Promise<{ status: 'approved' | 'rejected'; alreadyDecided: boolean } | undefined>;
  evidenceAdd(orgId: string, suggId: string, ev: EvidenceRow): Promise<'added' | 'already' | 'absent'>;
  suggEraseSubject(orgId: string, subjectId: string): Promise<{ evidence: number; suggestions: number; blanked: number }>;
  suggPurgeThread(orgId: string, threadId: string): Promise<{ evidence: number; suggestions: number }>;
  /** A person's lessons (`person_records` namespace `lesson`) and their injection counters (`counters` namespace `suggstats` labelled with her), in ONE transaction. */
  lessonsEraseSubject(orgId: string, subjectId: string): Promise<{ lessons: number; counters: number }>;
  /** The person's lessons then the organization's, each in key byte order: the rebuilt key and the record's text. */
  lessonRows(orgId: string, subjectId: string | undefined): Promise<Array<{ key: string; text: string }>>;
  // the freeze and the memo
  readFrozen(orgId: string, runId: string): Promise<string | undefined>;
  /** Step (3): ONE first-wins write; `won`, and the value that stands. */
  writeFrozen(orgId: string, runId: string, text: string): Promise<{ won: boolean; text: string }>;
  /** The memo's columns; `null` when unset; `undefined` when there is no run. */
  memoRead(orgId: string, runId: string): Promise<SuggestionMemo | null | undefined>;
  /** The claim `sugg_state = 'pending' WHERE sugg_state IS NULL`: true when this call set it; undefined when there is no run. */
  memoClaim(orgId: string, runId: string): Promise<boolean | undefined>;
  memoWrite(orgId: string, runId: string, memo: Exclude<SuggestionMemo, { state: 'pending' }>): Promise<boolean>;
}

// ── the domain ────────────────────────────────────────────────────────────────────────────────────

export interface SystemOps {
  /**
   * THE STORE'S CLOCK (design §1: one clock, the store's): STORE_NOW() read, as epoch milliseconds (display precision: a
   * stored time compared later is read as the store's exact value, never through this). Any port may ask; time is no
   * organization's.
   */
  now(i?: { readonly via?: unknown }): Promise<number>;
  // the audit trail
  appendAudit(i: AuditLineWrite): Promise<string>;
  listAudit(i: AuditQuery): Promise<AuditPage>;
  sweepLog(i: LogSweepInput): Promise<LogSweepResult>;
  // a developer's counter
  incrBy(i: CounterAdd): Promise<Record<string, number>>;
  getCounters(i: CounterRead): Promise<Record<string, number> | undefined>;
  // MCP pins
  pinTool(i: PinInput): Promise<PinOutcome>;
  repinTool(i: RepinInput): Promise<RepinOutcome>;
  // the cache
  cacheSet(i: CacheWrite): Promise<void>;
  cacheGet(i: CacheKey): Promise<string | undefined>;
  cacheDelete(i: CacheKey): Promise<boolean>;
  cacheDeletePrefix(i: Scoped & { readonly prefix: string }): Promise<number>;
  sweepExpiredCache(i?: { readonly via?: unknown; readonly orgId?: string }): Promise<number>;
  // person records
  putPersonRecord(i: PersonRecordWrite): Promise<void>;
  getPersonRecord<T = unknown>(i: PersonRecordKey): Promise<T | undefined>;
  deletePersonRecord(i: PersonRecordKey): Promise<boolean>;
  /** Every record of one person in one namespace, in one statement (one transaction): the rows deleted. */
  deletePersonRecords(i: Scoped & { readonly subjectId: string; readonly namespace: string }): Promise<number>;
  listPersonRecords<T = unknown>(i: Scoped & { readonly namespace: string; readonly keyPrefix?: string }): Promise<PersonRecord<T>[]>;
  // whole records (§9g.4 (5))
  readPricing<T = unknown>(i: { readonly via?: unknown; readonly orgId?: string }): Promise<T | undefined>;
  listAgentRegistry<T = unknown>(i: Scoped): Promise<T[]>;
  listManagedAgents<T = unknown>(i: Scoped): Promise<T[]>;
  readIdemLedger<T = unknown>(i: Scoped & { readonly runId?: string }): Promise<T[]>;
  listScenarios<T = unknown>(i: ScenarioQuery): Promise<T[]>;
  // suggestions and lessons
  addSuggestion(i: SuggestionWrite): Promise<'inserted' | 'existed'>;
  getSuggestion(i: Scoped & { readonly suggId: string }): Promise<SuggestionRecordRead | undefined>;
  listSuggestions(i: Scoped & { readonly status?: SuggestionStatus; readonly scope?: 'personal' | 'org'; readonly resourceId?: string }): Promise<SuggestionRecordRead[]>;
  decideSuggestion(i: DecideInput): Promise<{ status: 'approved' | 'rejected'; alreadyDecided: boolean }>;
  addEvidence(i: Scoped & { readonly suggId: string; readonly evidence: EvidenceWrite }): Promise<'added' | 'already' | 'absent'>;
  eraseSuggestionsOf(i: Scoped & { readonly subjectId: string }): Promise<{ evidence: number; suggestions: number; blanked: number }>;
  deleteThreadEvidence(i: Scoped & { readonly threadId: string }): Promise<{ evidence: number; suggestions: number }>;
  /** A person's lessons and their injection counters, gone together (`purgeResource`; `eraseSubject` reaches both in its own pass). */
  eraseLessonsOf(i: Scoped & { readonly subjectId: string }): Promise<{ lessons: number; counters: number }>;
  lessons(i: Scoped & { readonly subjectId?: string }): Promise<LessonRead[]>;
  // the freeze and the memo
  freezeLessons(i: FreezeInput): Promise<FrozenLessons>;
  /** Step (1) of the freeze alone: the run's frozen block, or undefined when none is frozen (the learning pass's "what was injected"). */
  readFrozenLessons(i: Scoped & { readonly runId: string }): Promise<FrozenLessons | undefined>;
  readMemo(i: Scoped & { readonly runId: string }): Promise<SuggestionMemo | null | undefined>;
  claimMemo(i: Scoped & { readonly runId: string }): Promise<MemoClaim>;
  writeMemo(i: Scoped & { readonly runId: string; readonly memo: Exclude<SuggestionMemo, { state: 'pending' }> }): Promise<boolean>;
}

const gate = (field: string, v: unknown) => gateId(field, v);
const gateOpt = (field: string, v: string | undefined) => (v === undefined ? undefined : gateId(field, v));
const textOf = (v: unknown, field: string): string => {
  const t = JSON.stringify(v);
  if (typeof t !== 'string') throw new StoreValueError(field, 'has no JSON form (undefined or a function)');
  return t;
};
const parse = (t: string): unknown => JSON.parse(t);
/** An ext/person record's body (PL132): the payload codec; `parse`/`textOf` stay for the plain-JSON columns (audit detail, frozen lessons). */
const recordBody = (v: unknown, field: string): string => {
  if (v === undefined || typeof v === 'function') throw new StoreValueError(field, 'has no JSON form (undefined or a function)');
  return payloadText(v);
};
const recordParse = (t: string): unknown => payloadOf(t);
const byAtDesc = <T extends { at?: unknown }>(a: T, b: T): number => (Number(b.at) || 0) - (Number(a.at) || 0);

function evidenceOf(e: EvidenceWrite, id: string): EvidenceRow {
  if ((e.runId === undefined) === (e.sourceSuggestionId === undefined)) throw new StoreValueError('evidence', 'names exactly one of runId and sourceSuggestionId');
  return {
    evidenceId: id, runId: gateOpt('runId', e.runId) ?? null, sourceSuggestionId: gateOpt('sourceSuggestionId', e.sourceSuggestionId) ?? null,
    subjectId: gateOpt('subjectId', e.subjectId) ?? null, threadId: gateOpt('threadId', e.threadId) ?? null, tainted: e.tainted === true,
  };
}

/** Today's `SuggestionRecord` from the row and its evidence (§9g.3 (6)). */
export function suggestionRecordOf(s: SuggestionFull): SuggestionRecordRead {
  const r = s.row;
  const evidence: SuggestionEvidenceRecord[] = s.evidence.map((e) => ({
    runId: e.runId ?? e.sourceSuggestionId!,
    ...(e.sourceSuggestionId !== null ? { sourceSuggestionId: e.sourceSuggestionId } : {}),
    ...(e.subjectId !== null ? { resourceId: e.subjectId } : {}),
    ...(e.threadId !== null ? { threadId: e.threadId } : {}),
    at: displayMillis(e.addedAt),
    ...(e.tainted ? { tainted: true } : {}),
  }));
  return {
    v: 1, id: r.suggId, type: 'memory-lesson', scope: r.scope,
    ...(r.ownerSubjectId !== null ? { resourceId: r.ownerSubjectId } : {}),
    status: r.status, rule: r.rule, mechanism: r.mechanism,
    ...(r.vector !== null ? { vecB64: r.vector.toString('base64') } : {}),
    ...(r.embedModelId !== null ? { embedModelId: r.embedModelId } : {}),
    evidence, at: displayMillis(r.createdAt),
    ...(r.decidedAt !== null ? { decidedAt: displayMillis(r.decidedAt) } : {}),
    ...(r.decidedBy !== null ? { decidedBy: r.decidedBy } : {}),
  };
}

function auditItemOf(r: AuditRowRead): AuditItem {
  return {
    id: r.auditId, at: displayMillis(r.at), actor: r.actor, action: r.action, target: r.targetId,
    ...(r.orgId !== '' ? { org: r.orgId } : {}),
    ...(r.actingAs !== null ? { actingAs: r.actingAs } : {}),
    ...(r.reason !== null ? { reason: r.reason } : {}),
    ...(r.detail !== null ? { detail: parse(r.detail) } : {}),
  };
}

/** Newest first: `at DESC, audit_id DESC`. */
function newestFirst(a: AuditRowRead, b: AuditRowRead): number {
  const d = displayMillis(b.at) - displayMillis(a.at);
  if (d !== 0) return d;
  const x = String(a.at.raw), y = String(b.at.raw);
  if (x !== y) return x < y ? 1 : -1;
  return a.auditId < b.auditId ? 1 : a.auditId > b.auditId ? -1 : 0;
}

/**
 * The system domain of `store`, over its implementation. `familyOf` names the engine family a developer's counter key
 * belongs to (refused); the default is `engineCounterFamily` (rules.ts) until THE FAMILY MAP is wired.
 */
export function systemOps(store: () => Store, impl: SystemImpl, familyOf: (key: string) => string | undefined = engineCounterFamily): SystemOps {
  const at = (i: Scoped, where: string, decides = false) => landing(store(), i, where, decides);
  const portOf = (via: unknown, where: string) => {
    const port = portOfGiven(via ?? store(), where);
    if (port.store !== store()) throw new StoreViewRefusedError(where, describeRestriction(port.restriction), 'it is a view of another store.');
    return port;
  };
  /** The developer's counter's organization: the bound one, else the root scope `''` (today's raw journal). */
  const counterOrg = (via: unknown, where: string): { orgId: string; port: ReturnType<typeof portOf> } => {
    const port = portOf(via, where);
    const w = writeOrg(port.restriction);
    return { orgId: w.kind === 'bound' ? w.orgId : '', port };
  };

  function anonymiseWith(orgId: string, subjectId: string): (r: AuditRow) => AuditRow {
    const k = store().keys;
    return (r) => anonymisedAuditLine(k, orgId, subjectId, r);
  }

  function auditRowOf(i: AuditLineWrite): AuditRow {
    const reason = i.reason === undefined ? null : gateId('reason', i.reason, REASON_LIMIT);
    return {
      auditId: newAuditId(),
      actor: gate('actor', i.actor),
      action: gateId('action', i.action, Number.MAX_SAFE_INTEGER),
      targetKind: gate('targetKind', i.targetKind),
      targetId: gate('targetId', i.targetId),
      reason,
      actingAs: gateOpt('actingAs', i.actingAs) ?? null,
      subjectId: gateOpt('subjectId', i.subjectId) ?? null,
      detail: i.detail === undefined ? null : textOf(i.detail, 'detail'),
    };
  }

  /** The age sweep over the audit table (THE SWEEP BY AGE (1)): every organization and the root, batches of 1,000. */
  async function sweepAudit(i: LogSweepInput, only: string | undefined): Promise<LogSweepResult> {
    const out: LogSweepResult = { scanned: 0, deleted: 0, keptNoTs: 0, deletedMarkers: 0 };
    const orgs = only !== undefined ? [only] : await impl.auditOrgIds();
    for (const orgId of orgs) {
      for (;;) {
        const rows = await impl.sweepAuditBatch(orgId, i.olderThanMs, i.now, SWEEP_BATCH);
        out.deleted += rows.length;
        for (const r of rows) await markers(i, { id: r.auditId, key: `${i.ns}:${r.auditId}`, payload: auditItemOf(r), at: displayMillis(r.at) }, out);
        if (rows.length < SWEEP_BATCH) break;
      }
      out.scanned += await impl.countAudit(orgId, undefined);
    }
    out.scanned += out.deleted;
    return out;
  }

  async function markers(i: LogSweepInput, item: { id: string; key: string; payload: unknown; at?: number }, out: LogSweepResult): Promise<void> {
    if (!i.markerFor) return;
    const m = i.markerFor(item);
    for (const key of Array.isArray(m) ? m : m ? [m] : []) out.deletedMarkers += await i.deleteMarker!(key);
  }

  /** THE SWEEP OVER `ext_records` (PL115e): each record's own `at`, tested in code, in key order, batches of 1,000, today's prefix-neighbour guard. */
  async function sweepExt(i: LogSweepInput, orgId: string, parts: ReadonlyArray<{ namespace: string; keyPrefix: string }>): Promise<LogSweepResult> {
    const out: LogSweepResult = { scanned: 0, deleted: 0, keptNoTs: 0, deletedMarkers: 0 };
    const now = i.now ?? Date.now();
    for (const part of parts) {
      type Entry = { key: string; rec: Record<string, unknown> | undefined; expired: boolean };
      let carry: Entry[] = [];
      let after: string | undefined;
      for (;;) {
        const batch = await impl.scanExt(orgId, part.namespace, after, SWEEP_BATCH);
        const done = batch.length < SWEEP_BATCH;
        if (batch.length) after = batch[batch.length - 1]!.key;
        const read: Entry[] = batch.map((b) => {
          out.scanned++;
          const rec = recordParse(b.text) as Record<string, unknown> | undefined;
          const t = rec && typeof rec === 'object' ? rec.at : undefined;
          if (typeof t !== 'number' || !Number.isFinite(t)) { out.keptNoTs++; return { key: b.key, rec, expired: false }; }
          return { key: b.key, rec, expired: now - t >= i.olderThanMs };
        });
        const rows = carry.concat(read);
        const doomed: Entry[] = [];
        let next = rows.length;
        for (let k = 0; k < rows.length; k++) {
          const e = rows[k]!;
          if (!e.expired) continue;
          // Today's prefix-neighbour guard: an expired record whose key is a prefix of a kept record's key is kept.
          let unsafe = false;
          let j = k + 1;
          for (; j < rows.length && rows[j]!.key.startsWith(e.key); j++) if (!rows[j]!.expired) { unsafe = true; break; }
          if (!unsafe && j === rows.length && !done) { next = k; break; } // its extensions run on past this batch
          if (!unsafe) doomed.push(e);
        }
        carry = rows.slice(next);
        if (doomed.length) {
          const n = await impl.deleteExt(orgId, part.namespace, doomed.map((d) => d.key));
          out.deleted += n;
          for (const d of doomed) {
            const rec = d.rec ?? {};
            await markers(i, { id: typeof rec.id === 'string' ? rec.id : `${part.keyPrefix}${d.key}`, key: `${i.ns}:${part.keyPrefix}${d.key}`, payload: rec.payload, at: rec.at as number }, out);
          }
        }
        if (done) break;
      }
    }
    return out;
  }

  return {
    async now(i) {
      portOf(i?.via, 'system.now');
      return impl.now();
    },
    async appendAudit(i) {
      const { orgId } = at(i, 'appendAudit');
      const row = auditRowOf(i);
      const digests = row.subjectId === null ? [] : store().keys.digestsUnderEveryKey(SUBJECT_DIGEST_TAG, orgId, row.subjectId).map((d) => d.digest);
      await impl.appendAudit(orgId, row, digests, row.subjectId === null ? (r) => r : anonymiseWith(orgId, row.subjectId));
      return row.auditId;
    },
    async listAudit(i) {
      const port = portOf(i.via, 'listAudit');
      const r = port.restriction;
      const empty: AuditPage = { items: [], scanned: 0, total: 0, truncated: false };
      if (hasPerson(r) || readScope(r).org.kind === 'nothing') return empty;
      const limit = Math.max(1, Math.min(1000, Math.trunc(Number(i.limit) || 200)));
      const scan = auditScan(limit);
      // Today: the bound organization wins over `?org` (`bound ?? query('org')`, SU:2681-2682).
      const w = writeOrg(r);
      const org = w.kind === 'bound' ? w.orgId : i.orgId === undefined || i.orgId === '' ? undefined : gate('orgId', i.orgId);
      let window: AuditRowRead[];
      let total: number;
      if (org !== undefined) {
        const cut = org === '' ? undefined : await impl.purgedAt(org);
        window = await impl.readAuditWindow(org, scan, cut);
        total = await impl.countAudit(org, cut);
      } else {
        // The platform: every organization's newest `scan` lines and the root's, merged (no global `(at)` index, R3).
        const merged: AuditRowRead[] = [];
        for (const o of await impl.auditOrgIds()) merged.push(...await impl.readAuditWindow(o, scan, undefined));
        window = merged.sort(newestFirst).slice(0, scan);
        total = await impl.countAudit(undefined, undefined);
      }
      const q = i.q?.toLowerCase();
      const items = window.map(auditItemOf)
        .filter((x) => !i.action || x.action === i.action)
        .filter((x) => !q || x.target.toLowerCase().includes(q) || x.actor.toLowerCase().includes(q))
        .slice(0, limit);
      return { items, scanned: Math.min(scan, total), total, truncated: total > scan };
    },
    async sweepLog(i) {
      if (i.markerFor && !i.deleteMarker) throw new TypeError('@gnldev/durable: sweepLog with markerFor needs deleteMarker (the journal\'s deletePrefix) on the store layer');
      const typed = typedSweepOf(i.ns);
      if (typed) throw new TypeError(`@gnldev/durable: sweepLog cannot sweep the namespace '${i.ns}': its records live in a table of their own; use ${typed}.`);
      const port = portOf(i.via, 'sweepLog');
      const r = port.restriction;
      const zero: LogSweepResult = { scanned: 0, deleted: 0, keptNoTs: 0, deletedMarkers: 0 };
      if (hasPerson(r) || readScope(r).org.kind === 'nothing') return zero;
      const w = writeOrg(r);
      const place = sweepPlaceOf(i.ns);
      if (place.table === 'audit_log') {
        // Only the platform's view (the raw store, or the root's own) sweeps the trail; an organization's deletes and reads nothing (PL115d).
        if (w.kind === 'bound' && w.orgId !== '') return zero;
        return sweepAudit(i, w.kind === 'bound' ? undefined : i.orgId === undefined ? undefined : gate('orgId', i.orgId));
      }
      const orgId = w.kind === 'bound' ? w.orgId : i.orgId === undefined ? '' : gate('orgId', i.orgId);
      // A run's own `<runId>:` keys live in the run's tables (THE SWEEP BY AGE (4)).
      if (await impl.runExists(orgId, i.ns)) throw new TypeError(`@gnldev/durable: sweepLog cannot sweep '${i.ns}': it is a run's id, and a run's records live in its own tables; use sweepRuns.`);
      return sweepExt(i, orgId, place.parts);
    },
    async incrBy(i) {
      const family = familyOf(i.key);
      if (typeof i.key !== 'string') throw new StoreValueError('key', 'must be a string');
      if (family !== undefined) throw new CounterKeyReservedError(i.key, family);
      const entries = Object.entries(i.fields ?? {});
      for (const [field, delta] of entries) if (typeof delta !== 'number' || !Number.isFinite(delta)) throw new CounterDeltaNotFiniteError(i.key, field, delta as number);
      const { orgId } = counterOrg(i.via, 'incrBy');
      if (!entries.length) return {};
      gateId('key', i.key, Number.MAX_SAFE_INTEGER);
      for (const [field] of entries) gateId('field', field, Number.MAX_SAFE_INTEGER);
      // The rows in `(key_hash, field_hash)` byte order, the key's own order (no deadlock between two adds).
      const sorted = entries.map(([field, delta]) => ({ field, delta, h: sha256(field) })).sort((a, b) => Buffer.compare(a.h, b.h));
      return impl.addCounters(orgId, COUNTER_USER, i.key, sorted.map(({ field, delta }) => ({ field, delta })), null);
    },
    async getCounters(i) {
      const { orgId, port } = counterOrg(i.via, 'getCounters');
      if (!(await counterAnswered(port.restriction, { orgId, key: i.key }, (o, runId) => impl.runOwner(o, runId)))) return undefined;
      const rows = await impl.readCounters(orgId, COUNTER_USER, i.key);
      if (!rows.length) return undefined;
      const out: Record<string, number> = {};
      for (const r of rows) out[r.field] = r.value;
      return out;
    },
    async pinTool(i) {
      const { orgId } = at(i, 'pinTool');
      const full = digestBytes('descriptionHash', i.descriptionHash, 32);
      let server: string, tool: string;
      try { server = gate('server', i.server); tool = gate('tool', i.tool); } catch (e) {
        if (e instanceof StoreValueError) return { outcome: 'refused-name' }; // FAILS CLOSED (P9-24)
        throw e;
      }
      return impl.pin(orgId, server, tool, full);
    },
    async repinTool(i) {
      const { orgId } = at(i, 'repinTool');
      const server = gate('server', i.server);
      const tool = gate('tool', i.tool);
      const shown = digestBytes('shownHash', i.shownHash);
      if (shown.length !== 8 && shown.length !== 32) throw new StoreValueError('shownHash', 'is not a 16- or 64-hex pin');
      const next = digestBytes('newHash', i.newHash, 32);
      const audit: AuditRow = {
        auditId: newAuditId(), actor: gate('actor', i.actor), action: 'mcp.repin', targetKind: 'mcp_tool', targetId: gate('target', `${server}:${tool}`),
        reason: null, actingAs: null, subjectId: null,
        detail: JSON.stringify({ server, tool, old_hash: shown.toString('hex'), new_hash: next.toString('hex') }),
      };
      return impl.repin(orgId, server, tool, shown, next, audit);
    },
    async cacheSet(i) {
      const { orgId } = at(i, 'cacheSet');
      if (typeof i.value !== 'string') throw new StoreValueError('value', 'must be serialized text');
      let ttl: number | null = null;
      if (i.ttlMs !== undefined) {
        if (!Number.isFinite(i.ttlMs) || i.ttlMs < 0) throw new StoreValueError('ttlMs', `must be a non-negative number of milliseconds, got ${i.ttlMs}`);
        ttl = Math.trunc(i.ttlMs);
      }
      await impl.cacheSet(orgId, gate('key', i.key), gateId('value', i.value, Number.MAX_SAFE_INTEGER), ttl);
    },
    async cacheGet(i) {
      const l = at(i, 'cacheGet');
      return l.person ? undefined : impl.cacheGet(l.orgId, gate('key', i.key));
    },
    async cacheDelete(i) {
      const { orgId } = at(i, 'cacheDelete');
      return impl.cacheDelete(orgId, gate('key', i.key));
    },
    async cacheDeletePrefix(i) {
      const { orgId } = at(i, 'cacheDeletePrefix');
      if (!i.prefix) throw new StoreValueError('prefix', 'is empty (it would name every entry)');
      return impl.cacheDeletePrefix(orgId, gate('prefix', i.prefix));
    },
    async sweepExpiredCache(i = {}) {
      const port = portOf(i.via, 'sweepExpiredCache');
      const w = writeOrg(port.restriction);
      if (hasPerson(port.restriction)) return 0;
      return impl.cacheSweep(w.kind === 'bound' ? w.orgId : gateOpt('orgId', i.orgId), SWEEP_BATCH);
    },
    async putPersonRecord(i) {
      const { orgId } = at(i, 'putPersonRecord');
      await impl.personPut(orgId, { subjectId: gate('subjectId', i.subjectId), namespace: gate('namespace', i.namespace), key: gate('key', i.key), value: recordBody(i.value, 'value') });
    },
    async getPersonRecord<T>(i: PersonRecordKey) {
      const l = at(i, 'getPersonRecord');
      if (l.person) return undefined;
      const t = await impl.personGet(l.orgId, gate('subjectId', i.subjectId), gate('namespace', i.namespace), gate('key', i.key));
      return t === undefined ? undefined : (recordParse(t) as T);
    },
    async deletePersonRecord(i) {
      const { orgId } = at(i, 'deletePersonRecord');
      return impl.personDelete(orgId, gate('subjectId', i.subjectId), gate('namespace', i.namespace), gate('key', i.key));
    },
    async deletePersonRecords(i) {
      const { orgId } = at(i, 'deletePersonRecords');
      const subjectId = gate('subjectId', i.subjectId);
      if (subjectId === '') throw new StoreValueError('subjectId', "is empty (a person's id is never empty)");
      return impl.personDeleteAll(orgId, subjectId, gate('namespace', i.namespace));
    },
    async listPersonRecords<T>(i: Scoped & { readonly namespace: string; readonly keyPrefix?: string }) {
      const l = at(i, 'listPersonRecords');
      if (l.person) return [];
      const rows = await impl.personList(l.orgId, gate('namespace', i.namespace), i.keyPrefix ? gate('keyPrefix', i.keyPrefix) : undefined);
      return rows.map((r) => ({ ...r, value: recordParse(r.value) as T }));
    },
    async readPricing<T>(i: { readonly via?: unknown; readonly orgId?: string }) {
      // The caller's organization's row first, then the root's (today the scoped key, then the parent's, PR:106-113).
      // A port bound to a person reads the same (ruling, 3 Dec 2026: the organization's table, else the root's): the
      // price table is not personal data, so the budget and the limits read through a person's view price a run as
      // they do through the organization's.
      const port = portOf(i.via, 'readPricing');
      const w = writeOrg(port.restriction);
      const orgId = w.kind === 'bound' ? w.orgId : i.orgId === undefined ? '' : gate('orgId', i.orgId);
      const own = await impl.extGet(orgId, 'registry:pricing', '__pricing__');
      if (own !== undefined) return recordParse(own) as T;
      if (orgId === '') return undefined;
      const root = await impl.extGet('', 'registry:pricing', '__pricing__');
      return root === undefined ? undefined : (recordParse(root) as T);
    },
    async listAgentRegistry<T>(i: Scoped) {
      const l = at(i, 'listAgentRegistry');
      if (l.person) return [];
      // The namespace's rows in key byte order, then sorted by `updatedAt` descending, a stable sort (AR:160-167).
      const rows = (await impl.extList(l.orgId, 'registry:agent', undefined)).map((r) => recordParse(r.text) as T & { updatedAt?: number });
      return rows.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    },
    async listManagedAgents<T>(i: Scoped) {
      const l = at(i, 'listManagedAgents');
      if (l.person) return [];
      const rows = (await impl.extList(l.orgId, 'studio:agent', undefined)).map((r) => recordParse(r.text) as T & { name?: string });
      return rows.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
    },
    async readIdemLedger<T>(i: Scoped & { readonly runId?: string }) {
      const l = at(i, 'readIdemLedger');
      if (l.person) return [];
      const prefix = i.runId === undefined ? undefined : `${gate('runId', i.runId)}:`;
      let rows = (await impl.extList(l.orgId, 'idem:conflict', prefix)).map((r) => recordParse(r.text) as T & { at?: number; runId?: string });
      if (i.runId !== undefined) rows = rows.filter((r) => r.runId === i.runId);
      return rows.sort(byAtDesc);
    },
    async listScenarios<T>(i: ScenarioQuery) {
      const l = at(i, 'listScenarios');
      if (l.person) return [];
      const prefix = `${encodeURIComponent(gate('agent', i.agent))}:`;
      const person = (await impl.personList(l.orgId, 'lab:scenario', prefix)).map((r) => recordParse(r.value));
      const ownerless = (await impl.extList(l.orgId, 'lab:scenario', prefix)).map((r) => recordParse(r.text));
      const all = [...person, ...ownerless] as Array<T & { v?: unknown; agent?: unknown; at?: number }>;
      return all.filter((s) => s && s.v === 1 && s.agent === i.agent).sort(byAtDesc);
    },
    async addSuggestion(i) {
      const { orgId } = at(i, 'addSuggestion');
      if (i.scope !== 'personal' && i.scope !== 'org') throw new StoreValueError('scope', `must be 'personal' or 'org', got ${String(i.scope)}`);
      if ((i.scope === 'personal') !== (i.ownerSubjectId !== undefined)) throw new StoreValueError('ownerSubjectId', 'is required for a personal suggestion and absent for an organization\'s');
      const suggId = gate('suggId', i.suggId);
      return impl.suggInsert(orgId, {
        suggId, scope: i.scope, ownerSubjectId: gateOpt('ownerSubjectId', i.ownerSubjectId) ?? null,
        rule: gateId('rule', i.rule, Number.MAX_SAFE_INTEGER), mechanism: gateId('mechanism', i.mechanism, Number.MAX_SAFE_INTEGER),
        vector: i.vector ? Buffer.from(i.vector.buffer, i.vector.byteOffset, i.vector.byteLength) : null, embedModelId: gateOpt('embedModelId', i.embedModelId) ?? null,
      }, i.evidence ? evidenceOf(i.evidence, newAuditId()) : undefined);
    },
    async getSuggestion(i) {
      const l = at(i, 'getSuggestion');
      if (l.person) return undefined;
      const [s] = await impl.suggRead(l.orgId, gate('suggId', i.suggId), {});
      return s ? suggestionRecordOf(s) : undefined;
    },
    async listSuggestions(i) {
      const l = at(i, 'listSuggestions');
      if (l.person) return [];
      const rows = await impl.suggRead(l.orgId, undefined, { status: i.status, scope: i.scope, ownerSubjectId: gateOpt('resourceId', i.resourceId) });
      return rows.map(suggestionRecordOf);
    },
    async decideSuggestion(i) {
      const { orgId } = at(i, 'decideSuggestion', true);
      const suggId = gate('suggId', i.suggId);
      const out = await impl.suggDecide(orgId, suggId, i.approve ? 'approved' : 'rejected', gateOpt('by', i.by) ?? null, (s) => {
        // The lesson's birth (deterministic key, insert if absent), from the winning decision.
        if (s.row.status !== 'approved' || s.row.decidedAt === null) return undefined;
        const rec = suggestionRecordOf(s);
        const quality = evidenceQualityOf(rec.evidence as SuggestionEvidence[]);
        const lesson = {
          v: 1, id: rec.id, rule: rec.rule, mechanism: rec.mechanism, fromSuggestion: rec.id, scope: rec.scope,
          ...(rec.resourceId ? { resourceId: rec.resourceId } : {}), at: displayMillis(s.row.decidedAt), effectiveEvidence: quality.effective,
        };
        if (rec.scope === 'personal' && rec.resourceId) return { subjectId: rec.resourceId, suggId: rec.id, text: payloadText(lesson) };
        if (rec.scope === 'org') return { subjectId: null, suggId: rec.id, text: payloadText(lesson) };
        return undefined;
      });
      if (!out) throw new Error(`@gnldev/durable: suggestion '${suggId}' not found`); // today's error (SG:469)
      return out;
    },
    async addEvidence(i) {
      const { orgId } = at(i, 'addEvidence');
      return impl.evidenceAdd(orgId, gate('suggId', i.suggId), evidenceOf(i.evidence, newAuditId()));
    },
    async eraseSuggestionsOf(i) {
      const { orgId } = at(i, 'eraseSuggestionsOf');
      return impl.suggEraseSubject(orgId, gate('subjectId', i.subjectId));
    },
    async deleteThreadEvidence(i) {
      const { orgId } = at(i, 'deleteThreadEvidence');
      return impl.suggPurgeThread(orgId, gate('threadId', i.threadId));
    },
    async eraseLessonsOf(i) {
      const { orgId } = at(i, 'eraseLessonsOf');
      return impl.lessonsEraseSubject(orgId, gate('subjectId', i.subjectId));
    },
    async lessons(i) {
      const l = at(i, 'lessons');
      if (l.person) return [];
      const rows = await impl.lessonRows(l.orgId, gateOpt('subjectId', i.subjectId));
      const out: LessonRead[] = [];
      for (const r of rows) {
        const rec = recordParse(r.text) as Record<string, unknown> | null;
        if (!rec || rec.v !== 1) continue;
        const counters = await impl.readCounters(l.orgId, COUNTER_SUGGSTATS, r.key).catch(() => []);
        const injected = counters.find((c) => c.field === INJECTED_FIELD);
        out.push({ ...rec, key: r.key, at: Number(rec.at), ...(injected ? { injected: injected.value } : {}) });
      }
      // THE LESSON ORDER: the person's, then the organization's, each in key byte order, then `at` newest first (stable).
      return out.sort((a, b) => b.at - a.at);
    },
    async freezeLessons(i) {
      const { orgId } = at(i, 'freezeLessons');
      const runId = gate('runId', i.runId);
      const subjectId = gateOpt('subjectId', i.subjectId);
      // (1) A plain read; set → used, nothing written.
      const frozen = await impl.readFrozen(orgId, runId);
      if (frozen !== undefined) return parse(frozen) as FrozenLessons;
      // (2) The lessons chosen (EMPTY INCLUDED).
      const value = await i.choose();
      // (3) ONE first-wins write; the loser reads and uses the winner's value.
      const w = await impl.writeFrozen(orgId, runId, JSON.stringify({ ids: value.ids, text: value.text }));
      if (!w.won) return parse(w.text) as FrozenLessons;
      // (4) Only the winner adds 1 per chosen lesson, each its own statement, errors swallowed.
      for (const id of value.ids) {
        const person = subjectId !== undefined && id.startsWith(`${LESSON_NAMESPACE}:res:`) ? subjectId : null;
        await impl.addCounters(orgId, COUNTER_SUGGSTATS, id, [{ field: INJECTED_FIELD, delta: 1 }], person).catch(() => undefined);
      }
      return value;
    },
    async readFrozenLessons(i) {
      const l = at(i, 'readFrozenLessons');
      if (l.person) return undefined;
      const frozen = await impl.readFrozen(l.orgId, gate('runId', i.runId));
      return frozen === undefined ? undefined : (parse(frozen) as FrozenLessons);
    },
    async readMemo(i) {
      const l = at(i, 'readMemo');
      return l.person ? undefined : impl.memoRead(l.orgId, gate('runId', i.runId));
    },
    async claimMemo(i) {
      const { orgId } = at(i, 'claimMemo');
      const runId = gate('runId', i.runId);
      const memo = await impl.memoRead(orgId, runId);
      if (memo === undefined) return { outcome: 'gone' };
      if (memo !== null) return { outcome: 'memo', memo };
      const won = await impl.memoClaim(orgId, runId);
      if (won === undefined) return { outcome: 'gone' };
      if (won) return { outcome: 'claimed' };
      const again = await impl.memoRead(orgId, runId);
      return again ? { outcome: 'memo', memo: again } : { outcome: 'gone' };
    },
    async writeMemo(i) {
      const { orgId } = at(i, 'writeMemo');
      const m = i.memo;
      if (m.state !== 'none' && m.state !== 'found') throw new StoreValueError('memo', `must be 'none' or 'found', got ${String((m as { state?: unknown }).state)}`);
      return impl.memoWrite(orgId, gate('runId', i.runId), m.state === 'found' ? { state: 'found', suggId: gate('suggId', m.suggId), merged: m.merged === true } : { state: 'none' });
    },
  };
}

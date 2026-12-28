// The erasure domain's operations (plan A13, §2.2 `store/<domain>/ops.ts`): "erase a person" and "purge an
// organization" WHOLE, composed from the in-transaction paths of the domains that own each table (no statement of
// another domain is copied here), and the receipt, the audit pass, the copies' step and the developer's setting,
// whose statements are this domain's (sql.ts, mongo.ts).
//
// "ERASE A PERSON" (§7, in the design's order; THE COMPOSITION T-ERA):
//   1. THE MARK INTENT, then the MARK UPSERT (A2 `beginPersonErasure`): births of the person close.
//   2. Her triggers in batches, each batch canceling the born runs of the rows it deletes (A8 `eraseOwnerTriggers`).
//   3. The queue's barrier on the lane, then her jobs (A7 `eraseSubjectJobs`); her batches by `purgeBatch` (A7),
//      their tombstones written and left (a person's erasure leaves `batch_tombstones`).
//   4. Her runs and every run on her threads, in BATCHES CLOSED UNDER DESCENDANTS, each with its `erased` tombstone,
//      another owner's unfinished job on a deleted run ended `cancelled` in the batch (A6 `eraseRuns`, Q8).
//   5. The table-by-table pass by `(org_id, subject_id)`, each batch transaction FENCED by the mark's `erasure_id`:
//      her person records, labelled extension records, `suggstats` counters, document vectors and subject working
//      memory (A11's helper), her side rows (shared scope `erased`, cross-run deleted), the personal columns of her
//      answers and denials and twin entries, her call-mode late reports, her leftover fires; her suggestions by
//      the suggestion erase step (A10 `eraseSuggestionsOf`).
//   6. THE DEVELOPER'S SETTING `deleteCrossRunCalls` (off by default): her cross-run ROWS deleted with their late
//      reports, a ROW `running` or IN DOUBT kept and counted; then THE COPIES' STEP over the deleted ROWS' copies.
//   7. Her threads, each by `purgeThread` (A11, `allowInFlight`): their messages, observations, thread working memory,
//      observation vectors, thread-scope claims, semantic pairs, records, evidence, steps.
//   8. Her events (A12's eraser), then the registered erasers outside the store (the staff eraser among them).
//   9. Her audit lines anonymised in batches (by `subject_id`, then as `actor`, then as `acting_as`), fenced.
//  10. THE PROMISE's last read: her runs listed again and erased until none is left (an admission that read the
//      person `active` before the mark and committed after step 4); then in ONE transaction, under the `subjects`
//      row's lock, no run of hers, the receipt (first wins) and the `subjects` row deleted LAST.
// A pass killed anywhere is resumed by calling it again: the mark keeps births closed, the receipt is first wins.
import { randomBytes } from 'node:crypto';
import { StoreValueError } from '../errors.js';
import { engineOf, type Store } from '../port.js';
import { tablesOf } from '../scheduler/installed.js';
import { landing } from '../landing.js';
import { gateId } from '../values.js';
import { SUBJECT_DIGEST_TAG, anonymised, anonymisedAuditLine, anonymisedOrgAuditLine } from '../system/rules.js';
import type { SidesByRun } from '../cancel/types.js';
import type { ErasureOps, ErasureReceipt, EraseReport, StoreEraser, UnknownKeyRow } from './types.js';

/** A table-by-table step of the person's pass, one fenced transaction per batch. */
export type SubjectStep = 'person_records' | 'ext_records' | 'counters' | 'memory' | 'side_rows' | 'answers' | 'late_reports' | 'trigger_fires' | 'suggestions';
export const SUBJECT_STEPS: readonly SubjectStep[] = ['person_records', 'ext_records', 'counters', 'memory', 'side_rows', 'answers', 'late_reports', 'trigger_fires', 'suggestions'];
/** The tables each step writes (PACKAGE-GATED: a store without one of them skips the step). */
export const STEP_TABLES: Readonly<Record<SubjectStep, readonly string[]>> = {
  person_records: ['person_records'], ext_records: ['ext_records'], counters: ['counters'], memory: ['vectors', 'working_memory'],
  side_rows: ['call_claims'], answers: ['questions', 'call_denials', 'question_twins'], late_reports: ['tool_call_late_reports'], trigger_fires: ['trigger_fires'],
  // Her suggestions (A10's erase step), INSIDE THE FENCE as every other table of the pass (A13 ruling): her evidence, the suggestions she owns, her name as decider.
  suggestions: ['suggestions', 'suggestion_evidence'],
};

/** Which audit lines a batch of the anonymisation reads: the person's (by a column) or the organization's. */
export type AuditPick = { readonly kind: 'subject'; readonly column: 'subject_id' | 'actor' | 'acting_as' } | { readonly kind: 'org' };

/** The receipt as stored. */
export interface ReceiptRow { readonly orgId: string; readonly erasureId: string; readonly keyId: string; readonly requestedAtMs: number; readonly finishedAtMs: number; readonly erasedBy: string; readonly counts: string }

/** A stale pass: the person's row no longer holds this erasure's mark (a new life, or the erasure finished). */
export class ErasureFenced extends Error {}

/** What sql.ts and mongo.ts implement, with the organization resolved and every id gated. */
export interface ErasureImpl {
  /** Every run of the person and every run on a thread the person owns (`runs` by `subject_id`; `threads` by owner). */
  personRuns(orgId: string, subjectId: string): Promise<string[]>;
  /** The person's threads: by the "my threads" index, decided by the one rule (the owner column names her). */
  personThreads(orgId: string, subjectId: string): Promise<string[]>;
  /** The person's batches (none without the queue's tables). */
  personBatches(orgId: string, subjectId: string): Promise<string[]>;
  /** Every person the organization's rows name (`subjects`, `runs`, `threads`, the audit lines' own), read before they go. */
  orgPersons(orgId: string): Promise<string[]>;
  /** At most `limit` runs of the organization. */
  orgRuns(orgId: string, limit: number): Promise<string[]>;
  /** One fenced batch of a step: the rows it deleted or blanked, by table; throws ErasureFenced. */
  subjectStep(orgId: string, subjectId: string, erasureId: string, step: SubjectStep, batch: number): Promise<Record<string, number>>;
  /** One fenced batch of THE DEVELOPER'S SETTING: her cross-run ROWS not `running` nor IN DOUBT deleted with their late reports. */
  crossRunRows(orgId: string, subjectId: string, erasureId: string, batch: number): Promise<{ deleted: number; reports: number }>;
  /** One batch of a person's own-scope side rows (`('subject', <person>)`, kinds `dup`, `xid`, `sem`) deleted; unfenced (`purgeSubjectSides`). */
  subjectSides(orgId: string, subjectId: string, batch: number): Promise<number>;
  /** The kept ROWS (the setting on): `running` or IN DOUBT. */
  keptCrossRunRows(orgId: string, subjectId: string): Promise<number>;
  /** One batch of THE COPIES' STEP: the copies of her cross-run ROWS that are gone, blanked with their `tool-result` events. */
  copies(orgId: string, subjectId: string, erasureId: string, batch: number): Promise<number>;
  /** One batch of the audit anonymisation after `after` (by `audit_id`); the last id read, or undefined when none. Fenced for a person. */
  anonymiseAudit(orgId: string, pick: AuditPick, who: { subjectId: string; erasureId: string } | undefined, after: string, batch: number, rewrite: (line: AuditLine) => AuditLine): Promise<{ last?: string; changed: number }>;
  /** The last transaction: under the `subjects` lock, no run left, the receipt, the row deleted. */
  finishErasure(orgId: string, subjectId: string, erasureId: string, receipt: { digest: Buffer; keyId: string; counts: string }): Promise<'finished' | 'existed' | 'runs-left' | 'fenced'>;
  /** The tables an organization's purge deletes by `org_id`, children before parents. */
  orgTables(): Promise<string[]>;
  /** One batch of a table's rows of the organization deleted. */
  orgTableBatch(orgId: string, table: string, batch: number): Promise<number>;
  /** `status = 'purged'`, `purged_at`, `label` and `registered_at` NULL, in one statement. */
  finishPurge(orgId: string): Promise<void>;
  receipts(orgId: string, digests: readonly Buffer[]): Promise<ReceiptRow[]>;
  unknownKeyIds(known: readonly string[]): Promise<UnknownKeyRow[]>;
}

/** An audit line's columns the pass reads and rewrites. */
export interface AuditLine { readonly auditId: string; readonly actor: string; readonly actingAs: string | null; readonly targetKind: string; readonly targetId: string; readonly subjectId: string | null; readonly reason: string | null; readonly detail: string | null }

/** The tables whose deletes count as what the run journal held (`journalRows`, CHANGELOG I13). */
const NOT_JOURNAL = new Set(['jobs', 'events', 'audit_log']);
/** The organization purge's runs are listed in pages of this many. */
const ORG_RUN_PAGE = 500;
/** THE PROMISE's last read: how many times her runs are listed again before the erasure says it is contended. */
const LAST_READS = 5;

function whole(field: string, v: number | undefined, min: number, fallback: number): number {
  if (v === undefined) return fallback;
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}

function erasersOf(e: readonly StoreEraser[] | undefined, org: boolean): readonly StoreEraser[] {
  if (e === undefined) return [];
  if (!Array.isArray(e)) throw new StoreValueError('erasers', 'must be a list of erasers');
  for (const [n, x] of e.entries()) {
    if (!x || typeof x.name !== 'string' || typeof x.erase !== 'function') throw new StoreValueError(`erasers[${n}]`, 'must be { name, erase(), eraseOrganization?() }');
    // Today's rule (`retention.ts:448`): a purge refuses, deleting nothing, an eraser that cannot erase an organization.
    if (org && typeof x.eraseOrganization !== 'function') throw new StoreValueError(`erasers[${n}]`, `('${x.name}') has no eraseOrganization, so what it keeps of the organization would stay; nothing was purged`);
  }
  return e;
}

const add = (into: Record<string, number>, from: Record<string, number>) => { for (const [k, v] of Object.entries(from)) if (v) into[k] = (into[k] ?? 0) + v; };
const countsText = (c: Record<string, number>) => JSON.stringify(Object.fromEntries(Object.entries(c).filter(([, v]) => v > 0).sort(([a], [b]) => (a < b ? -1 : 1))));

/** The erasure domain of `store`, over its implementation. */
export function erasureOps(store: () => Store, impl: ErasureImpl): ErasureOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);

  /** One fenced step to its end: its batches until one finds nothing. */
  async function drain(fn: () => Promise<number | Record<string, number>>, counts: Record<string, number>, table: string): Promise<void> {
    for (;;) {
      const r = await fn();
      const n = typeof r === 'number' ? r : Object.values(r).reduce((a, b) => a + b, 0);
      if (typeof r === 'number') add(counts, { [table]: r }); else add(counts, r);
      if (n === 0) return;
    }
  }

  /** Every audit line the pick reads, rewritten in batches by `audit_id` (keyset). */
  async function auditPass(orgId: string, pick: Parameters<ErasureImpl['anonymiseAudit']>[1], who: { subjectId: string; erasureId: string } | ReadonlySet<string>, batch: number, counts: Record<string, number>): Promise<void> {
    const keys = store().keys;
    const person = who instanceof Set ? undefined : (who as { subjectId: string; erasureId: string });
    const rewrite = person ? (l: AuditLine) => anonymisedAuditLine(keys, orgId, person.subjectId, l) : (l: AuditLine) => anonymisedOrgAuditLine(keys, orgId, who as ReadonlySet<string>, l);
    let after = '';
    for (;;) {
      const r = await impl.anonymiseAudit(orgId, pick, person, after, batch, rewrite);
      add(counts, { audit_log: r.changed });
      if (r.last === undefined) return;
      after = r.last;
    }
  }

  return {
    async eraseSubject(i) {
      const { orgId } = at(i, 'eraseSubject');
      const subjectId = gateId('subjectId', i.subjectId);
      if (subjectId === '') throw new StoreValueError('subjectId', "is empty (a person's id is never empty)");
      const erasers = erasersOf(i.erasers, false);
      const batch = whole('batchSize', i.batchSize, 1, 500);
      const runBatch = whole('runBatchSize', i.runBatchSize, 1, 50);
      const ttl = i.tombstoneTtlMs === undefined ? undefined : whole('tombstoneTtlMs', i.tombstoneTtlMs, 1, 1);
      const sides: SidesByRun = i.sides ?? {};
      const s = store();
      const scope = { via: s, orgId };
      // 1. The marks (A2). A resumed erasure finds the person `erasing` and reuses that erasure's id.
      const mark = await s.owners.beginPersonErasure({ ...scope, subjectId, erasureId: i.erasureId ?? randomBytes(16).toString('hex'), ...(i.erasedBy !== undefined ? { erasedBy: i.erasedBy } : {}) });
      const erasureId = mark.erasureId;
      const counts: Record<string, number> = {};
      const tables = await tablesOf(engineOf(s));
      // 2. Her triggers, before any run batch.
      if (tables.has('triggers')) add(counts, { triggers: (await s.scheduler.eraseOwnerTriggers({ ...scope, subjectId, sides, by: 'erasure' })).deleted });
      // 3. The barrier and her jobs; her batches (their item runs are hers: the batch purge removes them with their tombstones).
      if (tables.has('jobs')) {
        add(counts, { jobs: await s.queue.eraseSubjectJobs({ ...scope, subjectId, batchSize: batch }) });
        for (const b of await impl.personBatches(orgId, subjectId)) add(counts, { runs: (await s.queue.purgeBatch({ ...scope, batchId: b, sides, ...(ttl !== undefined ? { tombstoneTtlMs: ttl } : {}) })).deleted.length, batches: 1 });
      }
      // 4. Her runs and every run on her threads, in batches closed under descendants.
      const eraseRuns = async () => {
        const ids = await impl.personRuns(orgId, subjectId);
        if (!ids.length) return 0;
        const gone = await s.cancel.eraseRuns({ ...scope, runIds: ids, subjectId, sides, batchSize: runBatch, ...(ttl !== undefined ? { tombstoneTtlMs: ttl } : {}) });
        add(counts, { runs: gone.length });
        return ids.length;
      };
      await eraseRuns();
      // 5. The table-by-table pass, every batch fenced by her mark, her suggestions included (the suggestion erase step).
      try {
        for (const step of SUBJECT_STEPS) await drain(() => impl.subjectStep(orgId, subjectId, erasureId, step, batch), counts, step);
        // 6. THE DEVELOPER'S SETTING, then THE COPIES' STEP (only the copies of ROWS that are gone, PL114f).
        let kept: number | undefined;
        if (i.deleteCrossRunCalls === true) {
          await drain(async () => { const r = await impl.crossRunRows(orgId, subjectId, erasureId, batch); return { call_claims: r.deleted, tool_call_late_reports: r.reports }; }, counts, 'call_claims');
          kept = await impl.keptCrossRunRows(orgId, subjectId);
          await drain(() => impl.copies(orgId, subjectId, erasureId, batch), counts, 'copies');
        }
        // 7. Her threads, whole.
        let memoryThreads = 0;
        for (const threadId of await impl.personThreads(orgId, subjectId)) {
          const r = await s.memory.purgeThread({ ...scope, threadId, allowInFlight: true, sides, batchSize: batch, ...(ttl !== undefined ? { tombstoneTtlMs: ttl } : {}) });
          if (!r.found) continue;
          memoryThreads++;
          add(counts, { runs: r.runs.length, ...r.rows, threads: 1 });
        }
        // 8. Her events; the erasers outside the store.
        if (tables.has('events')) add(counts, { events: (await s.events.eraseEvents({ via: s, orgId, subjectId, batchSize: batch })).deleted });
        const byEraser: Record<string, number> = {};
        const anonymisedId = anonymised(s.keys, SUBJECT_DIGEST_TAG, orgId, subjectId);
        for (const e of erasers) byEraser[e.name] = (byEraser[e.name] ?? 0) + (await e.erase({ orgId, subjectId, erasureId, anonymisedId }));
        // 9. Her audit lines (the subject index, then the two operator columns, LD5).
        const who = { subjectId, erasureId };
        for (const column of ['subject_id', 'actor', 'acting_as'] as const) await auditPass(orgId, { kind: 'subject', column }, who, batch, counts);
        // 10. THE PROMISE's last read, then the receipt and the row, LAST.
        const d = s.keys.digest(SUBJECT_DIGEST_TAG, orgId, subjectId);
        for (let n = 0; ; n++) {
          await eraseRuns();
          const out = await impl.finishErasure(orgId, subjectId, erasureId, { digest: d.digest, keyId: d.keyId, counts: countsText(counts) });
          if (out === 'fenced') throw new ErasureFenced();
          if (out !== 'runs-left') break;
          if (n >= LAST_READS) throw new StoreValueError('subjectId', `'${subjectId}' keeps getting new runs while erased (an admission that started before the mark); call eraseSubject again`);
        }
        const journalRows = Object.entries(counts).filter(([k]) => !NOT_JOURNAL.has(k) && k !== 'copies').reduce((a, [, v]) => a + v, 0);
        return {
          journalRows, workRecords: (counts.jobs ?? 0) + (counts.events ?? 0), memoryThreads, workingMemory: counts.working_memory ?? 0,
          unreachedThreads: [], byEraser, ...(kept !== undefined ? { keptCrossRunCalls: kept } : {}), erasureId, counts,
        } satisfies EraseReport;
      } catch (e) {
        // A STALE PASS (P7-19): the person's row no longer holds this erasure's mark; nothing more is written.
        if (e instanceof ErasureFenced) return { journalRows: 0, workRecords: 0, memoryThreads: 0, workingMemory: 0, unreachedThreads: [], byEraser: {}, erasureId, counts };
        throw e;
      }
    },

    async purgeOrganization(i) {
      const { orgId } = at(i, 'purgeOrganization');
      if (orgId === '') throw new StoreValueError('orgId', 'is empty: the root scope is not an organization and cannot be purged');
      const erasers = erasersOf(i.erasers, true);
      const batch = whole('batchSize', i.batchSize, 1, 500);
      const runBatch = whole('runBatchSize', i.runBatchSize, 1, 50);
      const ttl = i.tombstoneTtlMs === undefined ? undefined : whole('tombstoneTtlMs', i.tombstoneTtlMs, 1, 1);
      const sides: SidesByRun = i.sides ?? {};
      const s = store();
      const scope = { via: s, orgId };
      // The marks (A2): refused with no `organizations` row (OrganizationNotFoundError, K7).
      const mark = await s.owners.beginOrganizationPurge(scope);
      const counts: Record<string, number> = {};
      const byEraser: Record<string, number> = {};
      if (!mark.started && mark.status === 'purged') return { purged: false, counts, byEraser };
      const tables = await tablesOf(engineOf(s));
      // The organization's persons, read before any of its rows goes (its audit lines name them).
      const persons = new Set(await impl.orgPersons(orgId));
      if (tables.has('triggers')) add(counts, { triggers: (await s.scheduler.eraseOwnerTriggers({ ...scope, sides })).deleted });
      if (tables.has('jobs')) add(counts, { jobs: await s.queue.purgeOrgJobs({ ...scope, batchSize: batch }) });
      // Its runs in the erasure's batches (every owner's job on them ended: the jobs are gone already).
      for (;;) {
        const ids = await impl.orgRuns(orgId, ORG_RUN_PAGE);
        if (!ids.length) break;
        add(counts, { runs: (await s.cancel.eraseRuns({ ...scope, runIds: ids, sides, batchSize: runBatch, ...(ttl !== undefined ? { tombstoneTtlMs: ttl } : {}) })).length });
      }
      if (tables.has('events')) add(counts, { events: (await s.events.eraseEvents({ via: s, orgId, batchSize: batch })).deleted });
      const erasureId = randomBytes(16).toString('hex');
      const anonymise = (id: string) => anonymised(s.keys, SUBJECT_DIGEST_TAG, orgId, id);
      for (const e of erasers) byEraser[e.name] = (byEraser[e.name] ?? 0) + (await e.eraseOrganization!({ orgId, erasureId, anonymise }));
      // `audit_log` is ANONYMISED by `org_id` before the `subjects` rows go (P7-19), never deleted.
      await auditPass(orgId, { kind: 'org' }, persons, batch, counts);
      // Then every other table by `org_id`, table by table, in batches.
      for (const table of await impl.orgTables()) {
        if (!tables.has(table)) continue;
        await drain(() => impl.orgTableBatch(orgId, table, batch), counts, table);
      }
      await impl.finishPurge(orgId);
      return { purged: true, counts, byEraser };
    },

    async purgeSubjectSides(i) {
      const { orgId } = at(i, 'purgeSubjectSides');
      const subjectId = gateId('subjectId', i.subjectId);
      if (subjectId === '') throw new StoreValueError('subjectId', "is empty (a person's id is never empty)");
      const batch = whole('batchSize', i.batchSize, 1, 500);
      let deleted = 0;
      for (;;) {
        const n = await impl.subjectSides(orgId, subjectId, batch);
        deleted += n;
        if (n < batch) return { deleted };
      }
    },

    async findErasures(i) {
      const { orgId } = at(i, 'findErasures');
      const subjectId = gateId('subjectId', i.subjectId);
      const s = store();
      const known = new Set(s.keys.knownKeyIds);
      const of = (rows: ReceiptRow[]): ErasureReceipt[] => rows.map((r) => ({
        orgId: r.orgId, erasureId: r.erasureId, keyId: r.keyId, keyKnown: known.has(r.keyId), requestedAt: r.requestedAtMs, finishedAt: r.finishedAtMs, erasedBy: r.erasedBy, counts: JSON.parse(r.counts) as Record<string, number>,
      }));
      const out = of(await impl.receipts(orgId, s.keys.digestsUnderEveryKey(SUBJECT_DIGEST_TAG, orgId, subjectId).map((d) => d.digest)));
      // AD5: in an organization that adopted the root's rows, the root's receipts too (computed under the root's digest).
      if (orgId !== '' && (await s.owners.readOrganization({ via: s, orgId }))?.adoptedRoot) {
        out.push(...of(await impl.receipts('', s.keys.digestsUnderEveryKey(SUBJECT_DIGEST_TAG, '', subjectId).map((d) => d.digest))));
      }
      return out;
    },

    unknownKeyIds: () => impl.unknownKeyIds(store().keys.knownKeyIds),
  };
}


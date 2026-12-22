// The owners domain's operations (plan A2, §2.2 `store/<domain>/ops.ts`): one function per row of its package,
// with its typed input and result, and the store-kind dispatch to sql.ts or mongo.ts. Here, once for every store:
// THE ORGANIZATION FROM THE BOUND PORT (types.ts head), the id gate, THE BUDGET WRITE's refusal and rounding,
// and how the two mark paths sequence their transactions.
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import { portOfGiven } from '../link.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { describeRestriction, readScope, refuseDecision, writeOrg } from '../restriction.js';
import { displayMillis, type ExactTime } from '../time.js';
import { gateId, nanoToMoney } from '../values.js';
import { DEFAULT_BUDGET_ID, budgetColumns, budgetOf, readDefaultBudget, recordText, refuseBudgetValue } from './rules.js';
import type {
  BudgetLimit, ErasureStarted, MarkIntentKind, OrganizationRecord, OwnerMarks, OwnersOps, PurgeStarted, RecordLabels, RecordWrite,
  RegisterResult, Scoped, StoredRecord, TombstoneCheck, TombstoneHit, TombstoneWrite, TombstoneWritten,
} from './types.js';

/** A record as the implementations write it: its key, its text, its labels. */
export interface RecordRow {
  readonly namespace: string;
  readonly key: string;
  readonly text: string;
  readonly labels: RecordLabels;
}

/** What sql.ts and mongo.ts implement, with the organization already resolved and every id gated. */
export interface OwnersImpl {
  register(orgId: string, label: string | null): Promise<RegisterResult>;
  readOrganization(orgId: string): Promise<OrganizationRecord | undefined>;
  listOrganizations(only: string | undefined): Promise<OrganizationRecord[]>;
  writeMarkIntent(orgId: string, subjectId: string, kind: MarkIntentKind): Promise<void>;
  /** The purge's intent transaction: refused (OrganizationNotFoundError) when the id has no row. */
  writePurgeIntent(orgId: string): Promise<void>;
  deleteMarkIntent(orgId: string, subjectId: string): Promise<void>;
  markPersonErasing(orgId: string, subjectId: string, erasureId: string, erasedBy: string | null): Promise<ErasureStarted>;
  markOrganizationPurging(orgId: string): Promise<PurgeStarted>;
  readOwnerMarks(orgId: string, subjectId: string | undefined): Promise<OwnerMarks>;
  /** THE PURGE MARK's write (types.ts `writePurgeMark`): the row created when absent, `purged_at` strictly later. */
  writePurgeMark(orgId: string): Promise<ExactTime>;
  setBudget(orgId: string, usdNano: bigint | null, tokens: bigint | null): Promise<void>;
  setDefaultBudget(text: string): Promise<void>;
  readOwnBudget(orgId: string): Promise<BudgetLimit | undefined>;
  readDefaultBudget(): Promise<string | null | undefined>;
  writeTombstone(orgId: string, w: TombstoneWrite): Promise<TombstoneWritten>;
  checkTombstone(orgId: string, id: string): Promise<TombstoneCheck>;
  readTombstoneRows(orgId: string, runId: string): Promise<TombstoneHit[]>;
  appendRecord(orgId: string, rec: RecordRow): Promise<'inserted' | 'existed'>;
  putRecord(orgId: string, rec: RecordRow): Promise<number>;
  putRecordIfRev(orgId: string, rec: RecordRow, seen: number): Promise<{ readonly outcome: 'written'; readonly rev: number } | { readonly outcome: 'stale' }>;
  deleteRecord(orgId: string, namespace: string, key: string): Promise<boolean>;
  getRecord<T>(orgId: string, namespace: string, key: string): Promise<StoredRecord<T> | undefined>;
  listRecords<T>(orgId: string, namespace: string, keyPrefix: string | undefined): Promise<StoredRecord<T>[]>;
  listLog<T>(orgId: string, namespace: string, limit: number | undefined): Promise<StoredRecord<T>[]>;
  countLog(orgId: string, namespace: string): Promise<number>;
}

const gate = (field: string, v: unknown) => gateId(field, v);
const gateOpt = (field: string, v: string | undefined) => (v === undefined ? undefined : gateId(field, v));

function labelsOf(i: RecordLabels): RecordLabels {
  return {
    ...(i.subjectId !== undefined ? { subjectId: gate('subjectId', i.subjectId) } : {}),
    ...(i.threadId !== undefined ? { threadId: gate('threadId', i.threadId) } : {}),
    ...(i.runId !== undefined ? { runId: gate('runId', i.runId) } : {}),
    ...(i.familyRootId !== undefined ? { familyRootId: gate('familyRootId', i.familyRootId) } : {}),
  };
}
const rowOf = (i: RecordWrite): RecordRow => ({ namespace: gate('namespace', i.namespace), key: gate('key', i.key), text: recordText(i.value), labels: labelsOf(i) });

function ttlOf(ttlMs: number | undefined): number | undefined {
  if (ttlMs === undefined) return undefined;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new StoreValueError('ttlMs', `must be a non-negative whole number of milliseconds, got ${ttlMs}`);
  return ttlMs;
}

/** The owners domain of `store`, over its implementation. */
export function ownersOps(store: () => Store, impl: OwnersImpl): OwnersOps {
  const at = (i: Scoped, where: string) => landing(store(), i, where);
  return {
    async registerOrganization(i) {
      const { orgId } = at(i, 'registerOrganization');
      // The root scope has no `organizations` row, and none is ever created (THE ROOT SCOPE); today an empty id is refused too.
      if (orgId === '') throw new StoreValueError('orgId', 'is empty: the root scope is not an organization and cannot be registered');
      // Today's record keeps a label only when the body gives a non-empty one (`body.label ? … : {}`). Any length;
      // U+0000 and a lone surrogate are refused, the same on every store (no store could keep them byte for byte).
      return impl.register(orgId, i.label ? gateId('label', String(i.label), Number.MAX_SAFE_INTEGER) : null);
    },
    async readOrganization(i) {
      const l = at(i, 'readOrganization');
      return l.person ? undefined : impl.readOrganization(l.orgId);
    },
    async isOrganizationRegistered(i) {
      const l = at(i, 'isOrganizationRegistered');
      if (l.person) return false;
      return (await impl.readOrganization(l.orgId))?.registeredAt !== undefined;
    },
    async listOrganizations(i = {}) {
      const port = portOfGiven(i.via ?? store(), 'listOrganizations');
      if (port.store !== store()) throw new StoreViewRefusedError('listOrganizations', describeRestriction(port.restriction), 'it is a view of another store.');
      const s = readScope(port.restriction);
      if (s.org.kind === 'nothing' || s.persons.length) return [];
      const rows = await impl.listOrganizations(s.org.kind === 'org' ? s.org.orgId : undefined);
      // Today's order: the ids merged and sorted in code (`.sort()`, UTF-16 order).
      return rows.sort((a, b) => (a.orgId < b.orgId ? -1 : a.orgId > b.orgId ? 1 : 0));
    },
    async writeMarkIntent(i) {
      const { orgId } = at(i, 'writeMarkIntent');
      await impl.writeMarkIntent(orgId, i.subjectId === '' ? '' : gate('subjectId', i.subjectId), i.kind);
    },
    async beginPersonErasure(i) {
      const { orgId } = at(i, 'beginPersonErasure');
      const subjectId = gate('subjectId', i.subjectId);
      if (subjectId === '') throw new StoreValueError('subjectId', 'is empty (a person\'s id is never empty; `\'\'` names the organization)');
      const erasureId = gate('erasureId', i.erasureId);
      const erasedBy = gateOpt('erasedBy', i.erasedBy) ?? null;
      // FIRST THE MARK INTENT, in its own committed transaction holding nothing else; THEN the mark upsert, which
      // deletes the intent as it commits. A mark that fails deletes the intent (a writer that died leaves one that
      // its life ends).
      await impl.writeMarkIntent(orgId, subjectId, 'erasing');
      try {
        return await impl.markPersonErasing(orgId, subjectId, erasureId, erasedBy);
      } catch (e) {
        await impl.deleteMarkIntent(orgId, subjectId).catch(() => undefined);
        throw e;
      }
    },
    async beginOrganizationPurge(i) {
      const { orgId } = at(i, 'beginOrganizationPurge');
      await impl.writePurgeIntent(orgId);
      try {
        return await impl.markOrganizationPurging(orgId);
      } catch (e) {
        await impl.deleteMarkIntent(orgId, '').catch(() => undefined);
        throw e;
      }
    },
    async readOwnerMarks(i) {
      const l = at(i, 'readOwnerMarks');
      return impl.readOwnerMarks(l.orgId, gateOpt('subjectId', i.subjectId));
    },
    async writePurgeMark(i) {
      // A purge decides for the whole organization: a person's view never writes its mark.
      const { orgId } = landing(store(), i, 'writePurgeMark', true);
      if (orgId === '') throw new StoreValueError('orgId', 'is empty: the root scope is not an organization and is never purged');
      return impl.writePurgeMark(orgId);
    },
    async readPurgeMark(i) {
      const { orgId } = at(i, 'readPurgeMark');
      return orgId === '' ? undefined : (await impl.readOrganization(orgId))?.purgedAt;
    },
    async setBudget(i) {
      // Today's refusals, in today's order (usdLimit, then tokenLimit), before anything is written.
      const usd = refuseBudgetValue('usdLimit', i.usdLimit);
      const tok = refuseBudgetValue('tokenLimit', i.tokenLimit);
      const { orgId } = at(i, 'setBudget');
      if (orgId === DEFAULT_BUDGET_ID) {
        // The platform default is kept WHOLE, as today's document (`null` when neither limit is set).
        const whole: BudgetLimit | null = usd === undefined && tok === undefined ? null : { ...(usd !== undefined ? { usdLimit: usd } : {}), ...(tok !== undefined ? { tokenLimit: tok } : {}) };
        await impl.setDefaultBudget(JSON.stringify(whole));
        return whole;
      }
      const c = budgetColumns(usd, tok);
      await impl.setBudget(orgId, c.usdNano, c.tokens);
      // The echo is the stored limit (what is enforced).
      return budgetOf(c.usdNano === null ? null : nanoToMoney(c.usdNano), c.tokens) ?? null;
    },
    async readBudget(i) {
      // Today: the own document only for a truthy id, then the default; with no organization (an unbound port and
      // no id) the default alone.
      const unbound = writeOrg(portOfGiven(i.via ?? store(), 'readBudget').restriction).kind === 'unbound';
      const l = unbound && i.orgId === undefined ? undefined : at(i, 'readBudget');
      if (l?.person) return undefined;
      if (l && l.orgId !== '' && l.orgId !== DEFAULT_BUDGET_ID) {
        const own = await impl.readOwnBudget(l.orgId);
        if (own) return own;
      }
      return readDefaultBudget(await impl.readDefaultBudget());
    },
    async readOwnBudget(i) {
      const l = at(i, 'readOwnBudget');
      if (l.person) return undefined;
      if (l.orgId === DEFAULT_BUDGET_ID) return readDefaultBudget(await impl.readDefaultBudget());
      return impl.readOwnBudget(l.orgId);
    },
    async writeTombstone(i) {
      const { orgId } = at(i, 'writeTombstone');
      if (i.kind !== 'swept' && i.kind !== 'erased') throw new StoreValueError('kind', `must be 'swept' or 'erased', got ${String(i.kind)}`);
      return impl.writeTombstone(orgId, {
        runId: gate('runId', i.runId), kind: i.kind, ttlMs: ttlOf(i.ttlMs),
        ...(i.workScope !== undefined ? { workScope: gate('workScope', i.workScope) } : {}),
        ...(i.workKeyHash !== undefined ? { workKeyHash: i.workKeyHash } : {}),
      });
    },
    async checkTombstone(i) {
      const port = portOfGiven(i.via ?? store(), 'checkTombstone');
      refuseDecision(port.restriction, 'checkTombstone');
      const { orgId } = at(i, 'checkTombstone');
      return impl.checkTombstone(orgId, gate('id', i.id));
    },
    async readRunTombstone(i) {
      const l = at(i, 'readRunTombstone');
      if (l.person) return undefined;
      const rows = await impl.readTombstoneRows(l.orgId, gate('runId', i.runId));
      // One row per id: while it is `erased` the read returns nothing (CHANGELOG B46).
      if (!rows.length || rows.some((r) => r.kind === 'erased')) return undefined;
      const row = rows[0]!;
      return {
        at: displayMillisOf(row),
        ...(row.workKeyHash ? { workKeyHash: row.workKeyHash.toString('hex').slice(0, 16) } : {}),
        ...(row.workScope !== null ? { workScope: row.workScope } : {}),
      };
    },
    async readRunErased(i) {
      const l = at(i, 'readRunErased');
      if (l.person) return false;
      return (await impl.readTombstoneRows(l.orgId, gate('runId', i.runId))).some((r) => r.kind === 'erased');
    },
    async appendRecord(i) {
      const { orgId } = at(i, 'appendRecord');
      return impl.appendRecord(orgId, rowOf(i));
    },
    async putRecord(i) {
      const { orgId } = at(i, 'putRecord');
      return impl.putRecord(orgId, rowOf(i));
    },
    async putRecordIfRev(i) {
      const { orgId } = at(i, 'putRecordIfRev');
      if (!Number.isSafeInteger(i.seenRev) || i.seenRev < 1) throw new StoreValueError('seenRev', `must be a revision read from the store (a whole number from 1), got ${i.seenRev}`);
      return impl.putRecordIfRev(orgId, rowOf(i), i.seenRev);
    },
    async deleteRecord(i) {
      const { orgId } = at(i, 'deleteRecord');
      return impl.deleteRecord(orgId, gate('namespace', i.namespace), gate('key', i.key));
    },
    async getRecord<T>(i: Parameters<OwnersOps['getRecord']>[0]) {
      const l = at(i, 'getRecord');
      return l.person ? undefined : impl.getRecord<T>(l.orgId, gate('namespace', i.namespace), gate('key', i.key));
    },
    async listRecords<T>(i: Parameters<OwnersOps['listRecords']>[0]) {
      const l = at(i, 'listRecords');
      return l.person ? [] : impl.listRecords<T>(l.orgId, gate('namespace', i.namespace), i.keyPrefix ? gate('keyPrefix', i.keyPrefix) : undefined);
    },
    async listLog<T>(i: Parameters<OwnersOps['listLog']>[0]) {
      const l = at(i, 'listLog');
      if (l.person) return [];
      // Today a negative limit (or none) reads the whole namespace; a fractional one cuts as `slice` does.
      const limit = i.limit === undefined || !(i.limit >= 0) ? undefined : Math.trunc(Math.min(i.limit, Number.MAX_SAFE_INTEGER));
      return impl.listLog<T>(l.orgId, gate('namespace', i.namespace), limit);
    },
    async countLog(i) {
      const l = at(i, 'countLog');
      return l.person ? 0 : impl.countLog(l.orgId, gate('namespace', i.namespace));
    },
  };
}

const displayMillisOf = (row: TombstoneHit): number => displayMillis(row.at);

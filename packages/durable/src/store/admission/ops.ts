// The admission domain's operations (plan A3, §2.2 `store/<domain>/ops.ts`): one function per row of its package,
// with its typed input and result, and the store-kind dispatch to sql.ts or mongo.ts. Here, once for every store:
// THE ORGANIZATION FROM THE BOUND PORT, the id gate, the refusal of a person's port where an operation decides,
// and the normalized plan of an admission.
import { randomUUID } from 'node:crypto';
import { RunInputMismatchError } from '../../errors.js';
import type { Caller } from '../../identity-types.js';
import type { RunKind, RunOwner } from '../../run-identity.js';
import { runIdFamilyOf } from '../../run-id-grammar.js';
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import { portOfGiven } from '../link.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { describeRestriction, hasPerson, readScope } from '../restriction.js';
import { digestBytes, gateId } from '../values.js';
import { isExactTime } from '../time.js';
import { LIMIT_COLUMNS, kindExpression, limitValue, ownerOfRow, rebuildRecord } from './rules.js';
import type {
  ByCall, Executor, RunCall,
  AdmissionOps, Admitted, Birth, FrozenRequest, HoldKind, HoldTake, HoldTakeover, LimitsWrite, RunLimitColumns, RunListPage, RunListPlace, RunStatus, StartedBy, ThreadAccess, TurnAnswer, TurnJudge,
} from './types.js';

/** A hold's key: its run, its kind, and (a `host` row) its process. */
export interface HoldKey { readonly runId: string; readonly kind: HoldKind; readonly processId?: string }

/** An admission, gated and normalized: every optional value `null` or present. */
export interface AdmitPlan {
  readonly runId: string;
  readonly caller: Caller;
  readonly kind: RunKind;
  readonly startedBy: StartedBy;
  readonly entityName: string | null;
  readonly parentRunId: string | null;
  readonly parentCallId: string | null;
  readonly requestRootId: string | null;
  readonly familyRootId: string | null;
  readonly threadId: string | null;
  readonly threadAccess: ThreadAccess;
  readonly lock?: HoldTake;
  readonly actor?: string;
  readonly starter?: string;
  readonly workKey?: string;
  readonly workKeyHash?: Buffer;
  readonly workScope?: string;
  readonly workScopeKind?: 'resource' | 'org';
  readonly inputHash?: { readonly hash: Buffer; readonly form: 'json' | 'args' };
  readonly wfInputHash?: Buffer;
  /** The limit columns given, each gated for its column (money as `Money`, whole numbers as bigint). */
  readonly limits: ReadonlyArray<readonly [string, unknown]>;
  readonly writesOutcome: boolean;
  /** "run a swept id again" asked: `tombstonePolicy: 'ignore'` on an agent run (the raw id is checked by the rule). */
  readonly again: boolean;
  readonly executor?: Executor;
  readonly call?: RunCall;
}

/** The run list's walk, gated. */
export interface ListPlan {
  readonly persons: readonly string[];
  readonly agent?: string;
  readonly status?: RunStatus;
  readonly order: 'asc' | 'desc';
  readonly limit?: number;
  readonly after?: RunListPlace;
}

/** What `runOwnerOf` and the frozen request's read are built from. */
export interface OwnerRow {
  /** `admitted_at` is set: the run has started (a record opened ahead of its work has not). */
  readonly admitted: boolean;
  /** `attempt_epoch` is 0: a run carried from 0.18 that this version has not entered yet (a run of this version is born at 1). */
  readonly carried: boolean;
  /** The run's recorded outcome (`runs.outcome`), null when none. */
  readonly outcome: string | null;
  /** The run carries a cancel flag (`canceled_at` is set). */
  readonly canceled: boolean;
  readonly ownerKind: string;
  readonly subjectId: string | null;
  readonly threadId: string | null;
  readonly kind: RunKind | null;
  readonly entityName: string | null;
  readonly parentRunId: string | null;
  readonly frozen: FrozenRequest;
  readonly workKey: string | null;
  readonly workScope: string | null;
  readonly workScopeKind: string | null;
  readonly inputHashForm: string | null;
  readonly inputAtMs: number | null;
  /** The run's limit columns (absent when the run has no `run_details` row or every one is NULL). */
  readonly limits?: RunLimitColumns;
  /** `run_details.memory_layout` (today's `:memctx` whole), absent when NULL. */
  readonly memoryLayout?: unknown;
}

/** What sql.ts and mongo.ts implement, with the organization resolved and every id gated. */
export interface AdmissionImpl {
  admit(orgId: string, p: AdmitPlan): Promise<Admitted>;
  birth(orgId: string, runId: string, caller: Caller, gate: ((runId: string) => Promise<void>) | undefined, executor: Executor | undefined): Promise<Birth>;
  takeHold(orgId: string, h: HoldKey, take: HoldTake, takeover: HoldTakeover): Promise<'taken' | 'taken-over' | 'held'>;
  renewHold(orgId: string, h: HoldKey, token: string, ttlMs: number): Promise<boolean>;
  releaseHold(orgId: string, h: HoldKey, token: string): Promise<boolean>;
  readHold(orgId: string, h: HoldKey): ReturnType<AdmissionOps['readHold']>;
  /** Every `host` row, or one organization's (`orgId` given). */
  hostHolds(orgId: string | undefined): ReturnType<AdmissionOps['listHostHolds']>;
  recordModelChoice(orgId: string, runId: string, spec: string): Promise<'written' | 'kept'>;
  readModelChoice(orgId: string, runId: string): Promise<string | undefined>;
  listRuns(orgId: string, l: ListPlan): Promise<RunListPage>;
  readOwnerRow(orgId: string, runId: string): Promise<OwnerRow | undefined>;
  readLimits(orgId: string, runId: string): Promise<RunLimitColumns | undefined>;
  /** Every limit column but the source and the version (a left-out one is NULL), each gated for its column; the source; the version read. */
  writeLimits(orgId: string, runId: string, cols: ReadonlyArray<readonly [string, unknown]>, source: 'tightened' | 'override', expected: bigint | null): Promise<LimitsWrite>;
  turnRound(orgId: string, i: { threadId: string; runId: string; parentRunId: string; judge?: TurnJudge }): Promise<TurnAnswer>;
}

const gate = (field: string, v: unknown) => gateId(field, v);
const gateOpt = (field: string, v: string | undefined): string | null => (v === undefined ? null : gateId(field, v));
const KINDS: ReadonlySet<string> = new Set(['agent', 'workflow', 'network', 'batch', 'other']);
const STARTERS: ReadonlySet<string> = new Set(['direct', 'sub_agent', 'workflow_tool', 'task', 'continuation', 'network_step', 'batch_item', 'fire', 'job', 'eval', 'fork']);
const HOLDS: ReadonlySet<string> = new Set(['lock', 'lease', 'waker', 'host', 'named']);

function gateCaller(c: Caller): Caller {
  if (c?.kind === 'user') return { kind: 'user', id: gate('caller.id', c.id), ...(c.orgId !== undefined ? { orgId: c.orgId } : {}) };
  if (c?.kind === 'staff' || c?.kind === 'unknown') return c;
  throw new StoreValueError('caller', `must be a user, staff or unknown caller, got ${JSON.stringify(c)}`);
}

function gateTake(t: HoldTake): HoldTake {
  if (!Number.isSafeInteger(t.ttlMs) || t.ttlMs <= 0) throw new StoreValueError('ttlMs', `must be a whole number of milliseconds above 0, got ${t.ttlMs}`);
  return { owner: gate('owner', t.owner), token: gate('token', t.token), ttlMs: t.ttlMs, ...(t.processId !== undefined ? { processId: gate('processId', t.processId) } : {}), ...(t.holdId !== undefined ? { holdId: gate('holdId', t.holdId) } : {}) };
}

/** The call that executes a workflow run, gated. */
export const gateRunCall = (c: RunCall): RunCall => ({ holdId: gate('call.holdId', c.holdId), ...(c.processId !== undefined ? { processId: gate('call.processId', c.processId) } : {}), ...(c.over !== undefined ? { over: gate('call.over', c.over) } : {}) });

/** The call a write is made by, gated. */
export const gateByCall = (c: ByCall | undefined): { by?: ByCall } => (c === undefined ? {} : { by: { holdId: gate('by.holdId', c.holdId) } });

function gateTakeover(t: HoldTakeover | undefined): HoldTakeover {
  if (t === undefined || t === 'expired' || t === 'never') return t ?? 'expired';
  if (typeof t !== 'object' || t === null || !isExactTime(t.expiresAt) || typeof t.holderDead !== 'boolean') {
    throw new StoreValueError('takeover', `must be 'expired', 'never' or { token, expiresAt (as read), holderDead }, got ${JSON.stringify(t)}`);
  }
  return { token: gate('takeover.token', t.token), expiresAt: t.expiresAt, holderDead: t.holderDead };
}

function holdKey(i:{ runId: string; kind: HoldKind; processId?: string }): HoldKey {
  if (!HOLDS.has(i.kind)) throw new StoreValueError('kind', `must be lock, lease, waker, host or named, got ${String(i.kind)}`);
  if (i.kind === 'host' && i.processId === undefined) throw new StoreValueError('processId', 'is required for a host hold (one row per process)');
  return { runId: gate('runId', i.runId), kind: i.kind, ...(i.processId !== undefined ? { processId: gate('processId', i.processId) } : {}) };
}

/** The admission domain of `store`, over its implementation. */
let ledgerSeq = 0;
/** One `idem:conflict` ledger line (`record_key` today's tail `<run>:<at>-<seq>-<uuid>`, value `{ runId, code, detail, at }`). */
async function idemConflictLine(s: Store, orgId: string, runId: string, code: string, detail: Record<string, unknown>): Promise<void> {
  const at = Date.now();
  try {
    await s.owners.appendRecord({ orgId, namespace: 'idem:conflict', key: `${runId}:${at}-${ledgerSeq++}-${randomUUID().slice(0, 8)}`, value: { runId, code, detail, at } });
  } catch (err) {
    console.warn(`@gnldev/durable: could not append the idem-conflict ledger entry for '${runId}' (${code}) — the refusal itself was still delivered. Cause: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function gateExecutor(x: Executor): Executor {
  if (!Number.isSafeInteger(x.eventsFromSeq) || x.eventsFromSeq < 0) throw new StoreValueError('eventsFromSeq', `must be a whole number of at least 0, got ${x.eventsFromSeq}`);
  return { processId: gate('processId', x.processId), holdId: gate('holdId', x.holdId), eventsFromSeq: x.eventsFromSeq };
}

export function admissionOps(store: () => Store, impl: AdmissionImpl): AdmissionOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  return {
    async admit(i) {
      const { orgId } = at(i, 'admit', true);
      if (!KINDS.has(i.kind)) throw new StoreValueError('kind', `must be one of ${[...KINDS].join(', ')}, got ${String(i.kind)}`);
      if (!STARTERS.has(i.startedBy)) throw new StoreValueError('startedBy', `must be one of ${[...STARTERS].join(', ')}, got ${String(i.startedBy)}`);
      const dt = i.details ?? {};
      if ((dt.workKey === undefined) !== (dt.workKeyHash === undefined)) throw new StoreValueError('workKeyHash', 'is written with workKey, and only with it');
      const limits: Array<readonly [string, unknown]> = [];
      for (const [col, field, kind] of LIMIT_COLUMNS) {
        const v = dt.limits?.[field];
        if (v !== undefined) limits.push([col, limitValue(field, kind, v)]);
      }
      const plan: AdmitPlan = {
        runId: gate('runId', i.runId), caller: gateCaller(i.caller), kind: i.kind, startedBy: i.startedBy,
        entityName: gateOpt('entityName', i.entityName), parentRunId: gateOpt('parentRunId', i.parentRunId), parentCallId: gateOpt('parentCallId', i.parentCallId),
        requestRootId: gateOpt('requestRootId', i.requestRootId), familyRootId: gateOpt('familyRootId', i.familyRootId), threadId: gateOpt('threadId', i.threadId),
        threadAccess: i.threadAccess ?? 'own', ...(i.lock ? { lock: gateTake(i.lock) } : {}),
        ...(dt.actor !== undefined ? { actor: gateId('actor', dt.actor, Number.MAX_SAFE_INTEGER) } : {}),
        ...(dt.starter !== undefined ? { starter: gateId('starter', dt.starter, Number.MAX_SAFE_INTEGER) } : {}),
        ...(dt.workKey !== undefined ? { workKey: gateId('workKey', dt.workKey, Number.MAX_SAFE_INTEGER), workKeyHash: digestBytes('workKeyHash', dt.workKeyHash!, 32) } : {}),
        ...(dt.workScope !== undefined ? { workScope: gateId('workScope', dt.workScope, Number.MAX_SAFE_INTEGER), ...(dt.workScopeKind ? { workScopeKind: dt.workScopeKind } : {}) } : {}),
        ...(dt.inputHash && i.kind === 'workflow' ? { inputHash: { hash: digestBytes('inputHash', dt.inputHash.hash), form: dt.inputHash.form } } : {}),
        ...(dt.wfInputHash !== undefined && i.kind === 'workflow' ? { wfInputHash: digestBytes('wfInputHash', dt.wfInputHash) } : {}),
        limits, writesOutcome: i.writesOutcome !== false, again: i.tombstonePolicy === 'ignore' && i.kind === 'agent',
        ...(i.executor ? { executor: gateExecutor(i.executor) } : {}), ...(i.call && i.kind === 'workflow' ? { call: gateRunCall(i.call) } : {}),
      };
      try {
        return await impl.admit(orgId, plan);
      } catch (e) {
        // (4) The refusal's ledger line: ONE append to `ext_records` `idem:conflict`, AFTER the rollback and BEFORE the
        // throw; best-effort, as today (`recordIdemConflict`, `idem-ledger.ts:37-59`): a failure warns, the refusal stands.
        if (e instanceof RunInputMismatchError) await idemConflictLine(store(), orgId, e.detail.runId, 'run_input_mismatch', { expectedHash: e.detail.expectedHash, actualHash: e.detail.actualHash });
        throw e;
      }
    },
    async birthIfMissing(i) {
      const { orgId } = at(i, 'birthIfMissing', true);
      return impl.birth(orgId, gate('runId', i.runId), gateCaller(i.caller), i.gate, i.executor && gateExecutor(i.executor));
    },
    async takeHold(i) {
      const { orgId } = at(i, 'takeHold');
      return impl.takeHold(orgId, holdKey(i), gateTake(i), gateTakeover(i.takeover));
    },
    async renewHold(i) {
      const { orgId } = at(i, 'renewHold');
      if (!Number.isSafeInteger(i.ttlMs) || i.ttlMs <= 0) throw new StoreValueError('ttlMs', `must be a whole number of milliseconds above 0, got ${i.ttlMs}`);
      return impl.renewHold(orgId, holdKey(i), gate('token', i.token), i.ttlMs);
    },
    async releaseHold(i) {
      const { orgId } = at(i, 'releaseHold');
      return impl.releaseHold(orgId, holdKey(i), gate('token', i.token));
    },
    async readHold(i) {
      const l = at(i, 'readHold');
      return l.person ? undefined : impl.readHold(l.orgId, holdKey(i));
    },
    async listHostHolds(i) {
      const r = portOfGiven(i.via ?? store(), 'listHostHolds').restriction;
      if (hasPerson(r)) throw new StoreViewRefusedError('listHostHolds', describeRestriction(r), 'the work processes hold is an operator\'s read; nothing was read.');
      const s = readScope(r);
      if (s.org.kind === 'nothing') return [];
      return impl.hostHolds(s.org.kind === 'org' ? s.org.orgId : undefined);
    },
    async recordModelChoice(i) {
      const { orgId } = at(i, 'recordModelChoice');
      // Only a run with more than one candidate writes (today `withModelFallback` returns the one model as it is).
      if (i.candidates.length <= 1) return 'kept';
      return impl.recordModelChoice(orgId, gate('runId', i.runId), gateId('spec', i.spec, Number.MAX_SAFE_INTEGER));
    },
    async readModelChoice(i) {
      const l = at(i, 'readModelChoice');
      if (l.person || i.candidates.length <= 1) return undefined;
      const spec = await impl.readModelChoice(l.orgId, gate('runId', i.runId));
      // A value that names no candidate is ignored, as today (`model-router.ts:223-231`).
      return spec !== undefined && i.candidates.includes(spec) ? spec : undefined;
    },
    async listRuns(i) {
      const l = at(i, 'listRuns');
      if (readScope(portOfGiven(i.via ?? store(), 'listRuns').restriction).org.kind === 'nothing') return { items: [] };
      const limit = i.limit === undefined ? undefined : Math.trunc(i.limit);
      if (limit !== undefined && !(limit >= 1)) throw new StoreValueError('limit', `must be a whole number from 1, got ${i.limit}`);
      return impl.listRuns(l.orgId, {
        persons: l.persons, ...(i.agent !== undefined ? { agent: gate('agent', i.agent) } : {}), ...(i.status !== undefined ? { status: i.status } : {}),
        order: i.order === 'desc' ? 'desc' : 'asc', ...(limit !== undefined ? { limit } : {}),
        ...(i.after ? { after: { createdAt: i.after.createdAt, runId: gate('after.runId', i.after.runId) } } : {}),
      });
    },
    async readFrozenRequest(i) {
      const l = at(i, 'readFrozenRequest');
      const row = await impl.readOwnerRow(l.orgId, gate('runId', i.runId));
      if (!row || (l.persons.length && !l.persons.every((p) => row.ownerKind === 'user' && row.subjectId === p))) return undefined;
      return row.memoryLayout !== undefined ? { ...row.frozen, memoryLayout: row.memoryLayout } : row.frozen;
    },
    async runOwnerOf(i): Promise<RunOwner> {
      try {
        const { orgId } = at(i, 'runOwnerOf', true);
        const row = await impl.readOwnerRow(orgId, gate('runId', i.runId));
        if (!row) return { state: 'missing' };
        return {
          state: 'owned', owner: ownerOfRow(orgId, row.ownerKind, row.subjectId), kind: kindExpression(row.kind, row.frozen.hasInput),
          recorded: row.frozen.ownerRecorded, record: rebuildRecord({ orgId, ...row }), admitted: row.admitted, ...(row.carried ? { carried: true } : {}), ...(row.outcome !== null ? { outcome: row.outcome } : {}), ...(row.canceled ? { canceled: true } : {}), ...(row.frozen.wfStatus === 'paused' ? { paused: true } : {}),
        };
      } catch (error) {
        // Not knowing is not permission: a store that failed is `unreadable` (today `runOwnerOf`'s catch). A refused port is the caller's error.
        if (error instanceof StoreViewRefusedError || error instanceof StoreValueError || error instanceof TypeError) throw error;
        return { state: 'unreadable', error };
      }
    },
    async readRunLimits(i) {
      const l = at(i, 'readRunLimits');
      return l.person ? undefined : impl.readLimits(l.orgId, gate('runId', i.runId));
    },
    async writeRunLimits(i) {
      const { orgId } = at(i, 'writeRunLimits');
      if (i.source !== 'tightened' && i.source !== 'override') throw new StoreValueError('source', `must be tightened or override, got ${String(i.source)}`);
      const given = (i.limits ?? {}) as Record<string, unknown>;
      // Whole, as the record is: a column the value leaves out is NULL. The source and the version are this write's, never the value's.
      const cols: Array<readonly [string, unknown]> = [];
      for (const [col, field, kind] of LIMIT_COLUMNS) {
        if (col === 'limits_source' || col === 'limits_version') {
          if (given[field] !== undefined) throw new StoreValueError(field, 'is written by the operation, not given');
          continue;
        }
        const v = given[field];
        cols.push([col, v === undefined ? null : limitValue(field, kind, v)]);
      }
      const expected = i.expectedVersion === undefined ? null : limitValue('limitsVersion', 'int', i.expectedVersion) as bigint;
      return impl.writeLimits(orgId, gate('runId', i.runId), cols, i.source, expected);
    },
    async takeThreadTurn(i) {
      const { orgId } = at(i, 'takeThreadTurn', true);
      // The judge is asked about the thread's other runs with the `task:` ids left out (a task is the waiting
      // continuation's own background work, never a turn), as the store's own read leaves them out.
      const j = i.judge;
      const judge: TurnJudge | undefined = j && {
        holderFree: (h) => j.holderFree(h),
        executing: (ids) => j.executing(ids.filter((id) => runIdFamilyOf(id) !== 'task')),
      };
      return impl.turnRound(orgId, { threadId: gate('threadId', i.threadId), runId: gate('runId', i.runId), parentRunId: gate('parentRunId', i.parentRunId), ...(judge ? { judge } : {}) });
    },
  };
}

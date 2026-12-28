// The admission domain's rules that hold on every store, decided once: the status (R5, THE shared function MongoDB
// computes in the same write, §8b), `started_by` from the id's family (§4.1 rule (3)), the shard of a run's count,
// the owner columns of a caller and back, THE TOMBSTONE CHECK's answer at a birth (with "run a swept id again"),
// and the rules that read the frozen request (THE ACTOR LOCK, the recorded-input rule, `priorWork`).
import { RunActorMismatchError, RunInputMismatchError, ThreadOwnerMismatchError } from '../../errors.js';
import { RunErasedError } from '../../erasure-fence.js';
import { STAFF, UNKNOWN, staff, user } from '../../contract/identity.js';
import type { Caller } from '../../identity-types.js';
import { recordedInputProblem } from '../../request-body.js';
import { LIMITS_LOST, LIMITS_UNREADABLE_AT_UPGRADE } from '../../recorded-protections.js';
import { isDerivedRunId, runIdFamilyOf } from '../../run-id-grammar.js';
import type { OwnerRecord, RunKind, RunOwner } from '../../run-identity.js';
import { sweptRunRefusal } from '../../run-tombstone.js';
import { shardSuffix } from '../../counter-shard.js';
import { StoreValueError } from '../errors.js';
import { displayMillis } from '../time.js';
import { MONEY_MAX_NANO, nanoToMoney, type Money } from '../values.js';
import { floorAtScale } from '../owners/rules.js';
import type { TombstoneCheck, TombstoneHit } from '../owners/types.js';
import type { FrozenRequest, RunLimitColumns, RunStatus, StartedBy } from './types.js';

// ── R5: the status, derived in one place ──────────────────────────────────────────────────────────

/**
 * WHETHER A RUN IS CANCELED, by its row, for every reader: its cancel flag (`canceled_at`), or its outcome. A cancel writes both,
 * but a job's or a schedule's ending of a run it never started wrote the outcome alone before 0.20, and a reader that asked
 * the flag let such a run be started, and completed. Never asked of the flag alone.
 */
export const canceledRow = (canceledAt: unknown, outcome: unknown): boolean => (canceledAt !== null && canceledAt !== undefined) || outcome === 'canceled';

/**
 * R5's precedence: A RUN THAT ENDED READS ITS ENDING (canceled, failed, completed), whatever still waits under it; then
 * suspended, running; then a run that was never admitted and has no recorded outcome
 * (a record opened ahead of its work: a queued job's run, a schedule fire, a batch item, `birthIfMissing`) is `pending`;
 * else completed (an admitted run of no outcome record reads `completed`, TC21). The SQL stores hold it as a STORED
 * generated column with this CASE; MongoDB writes `status` in the same write, by `mongoStatusExpr`.
 */
export function deriveStatus(outcome: string | null | undefined, suspendedCount: number, admitted: boolean): RunStatus {
  if (outcome === 'canceled' || outcome === 'failed' || outcome === 'completed') return outcome;
  if (suspendedCount > 0) return 'suspended';
  if (outcome === 'running') return 'running';
  if (!admitted && (outcome === null || outcome === undefined)) return 'pending';
  return 'completed';
}

/**
 * SOMETHING STILL WAITS at the run or right under it, by its counters, whatever its status says: an ended run reads its
 * ending while a delegated run waits, and a deletion nobody asked for must not take that tree. A cancel ends what waited.
 */
export const stillWaits = (outcome: string | null | undefined, suspendedCount: number): boolean => suspendedCount > 0 && outcome !== 'canceled';

/** The same function as a MongoDB expression over the document's own fields (an update pipeline's second stage). */
export const mongoStatusExpr = {
  $switch: {
    branches: [
      { case: { $eq: ['$outcome', 'canceled'] }, then: 'canceled' },
      { case: { $eq: ['$outcome', 'failed'] }, then: 'failed' },
      { case: { $eq: ['$outcome', 'completed'] }, then: 'completed' },
      { case: { $gt: ['$suspended_count', 0] }, then: 'suspended' },
      { case: { $eq: ['$outcome', 'running'] }, then: 'running' },
      { case: { $and: [{ $eq: [{ $ifNull: ['$admitted_at', null] }, null] }, { $eq: [{ $ifNull: ['$outcome', null] }, null] }] }, then: 'pending' },
    ],
    default: 'completed',
  },
} as const;

// ── identity ──────────────────────────────────────────────────────────────────────────────────────

const STARTED_BY_OF_FAMILY: Record<string, StartedBy> = {
  task: 'task', cont: 'continuation', agent: 'sub_agent', wf: 'workflow_tool', net: 'network_step',
  batch: 'batch_item', sched: 'fire', eval: 'eval', job: 'job',
};

/** `started_by` read from the id (§4.1 (2) a fork's `:fork:<ts>`, (3) the id's family; an id of no family: `direct`). */
export function startedByOfId(runId: string): StartedBy {
  if (/:fork:\d+/.test(runId)) return 'fork';
  const f = runIdFamilyOf(runId);
  return (f && STARTED_BY_OF_FAMILY[f]) ?? 'direct';
}

/** The delegated kinds whose admission share-locks the parent's row and refuses a parent with a final ending (W2). */
export const DELEGATED: ReadonlySet<StartedBy> = new Set(['sub_agent', 'workflow_tool', 'network_step']);

/** The shard of a run's `org_run_counts` row: FNV-1a over the run id, 16 shards, as today's counters (`counter-shard.ts`). */
export const RUN_COUNT_SHARDS = 16;
export const runShard = (runId: string): number => Number(shardSuffix(runId, RUN_COUNT_SHARDS).slice(1));

/** The owner columns of `runs` for a caller. */
export function ownerColumns(c: Caller): { owner_kind: 'user' | 'staff' | 'unknown'; subject_id: string | null } {
  return c.kind === 'user' ? { owner_kind: 'user', subject_id: c.id } : { owner_kind: c.kind, subject_id: null };
}

/** The caller a `runs` row's owner columns name (the organization from the row's key; none for the root scope). */
export function ownerOfRow(orgId: string, ownerKind: string, subjectId: string | null): Caller {
  const org = orgId === '' ? undefined : orgId;
  if (ownerKind === 'user' && subjectId !== null) return user(subjectId, org);
  if (ownerKind === 'staff') return org === undefined ? STAFF : staff(org);
  return UNKNOWN;
}

// ── THE TOMBSTONE CHECK at a birth (§7d, §8 "admit a run", "run a swept id again") ──────────────────

/** Today's `RunTombstone` of a hit, for today's refusal (`sweptRunRefusal`). */
const tombOf = (h: TombstoneHit) => ({
  at: displayMillis(h.at),
  ...(h.workKeyHash ? { workKeyHash: h.workKeyHash.toString('hex').slice(0, 16) } : {}),
  ...(h.workScope === 'resource' || h.workScope === 'org' ? { workScope: h.workScope as 'resource' | 'org' } : {}),
});

/**
 * What THE TOMBSTONE CHECK's two answers mean for this entry. An `erased` row refuses (`RunErasedError`; the root
 * scope's too at a new row's birth). With the organization's `runs` row present (a birth record admitted, a run
 * entered again), no `swept` row of either scope refuses (PL44, W29). At the birth of a new row a `swept` row
 * refuses (`RunSweptError`, today's message), except under "run a swept id again" (`runAgain`: an agent run, a raw
 * id, `tombstonePolicy: 'ignore'`): the organization's own `swept` row is deleted in the transaction, a root-scope
 * one is passed and left in place.
 */
export function tombstoneAnswer(runId: string, check: TombstoneCheck, rowExists: boolean, again: boolean): { deleteOwn: boolean; passedRoot: boolean } {
  if (check.own?.kind === 'erased') throw new RunErasedError(runId);
  if (rowExists) return { deleteOwn: false, passedRoot: false };
  if (check.root?.kind === 'erased') throw new RunErasedError(runId);
  const derived = isDerivedRunId(runId);
  const runAgain = again && !derived;
  for (const hit of [check.own, check.root]) {
    if (hit && !runAgain) throw sweptRunRefusal(runId, tombOf(hit), derived).error;
  }
  return { deleteOwn: check.own !== undefined, passedRoot: check.root !== undefined };
}

// ── the limit columns ─────────────────────────────────────────────────────────────────────────────

/** Column ↔ field of the limits (§4.2), with each column's kind. */
export const LIMIT_COLUMNS = [
  ['max_cost_usd', 'maxCostUsd', 'money'], ['max_tokens', 'maxTokens', 'int'], ['max_tool_calls', 'maxToolCalls', 'int'],
  ['max_concurrency', 'maxConcurrency', 'int'], ['max_steps', 'maxSteps', 'int'], ['loop_max_repeats', 'loopMaxRepeats', 'int'],
  ['loop_on_repeat', 'loopOnRepeat', 'text'], ['tainted_side_effects', 'taintedSideEffects', 'text'], ['taint_scope', 'taintScope', 'text'],
  ['taint_lifetime', 'taintLifetime', 'text'], ['strict', 'strict', 'bool'], ['side_effect_duplicates', 'sideEffectDuplicates', 'json'],
  ['tool_policy', 'toolPolicy', 'text'], ['exclusive_model_step_ttl_ms', 'exclusiveModelStepTtlMs', 'int'],
  ['exclusive_model_step', 'exclusiveModelStep', 'bool'], ['replay_disclosure', 'replayDisclosure', 'text'],
  ['limits_source', 'limitsSource', 'text'], ['limits_version', 'limitsVersion', 'int'],
] as const satisfies ReadonlyArray<readonly [string, keyof RunLimitColumns, 'money' | 'int' | 'text' | 'bool' | 'json']>;

/**
 * THE WHOLE-NUMBER LIMITS AS TODAY (ruling (b), decision 8). Today's door (`limit-values.ts` NUMBER_LIMITS,
 * `numberProblem`) refuses a fraction only for the COUNTS — `maxToolCalls`, `loopDetection.maxRepeats` and an agent's
 * `maxSteps` (`assertStepBound`) — with `Number.isInteger`; `maxTokens` and `maxConcurrency` take any finite number
 * above 0. Their columns are whole numbers (§4.2), so a fraction there is written as the whole number today's
 * checks treat it as (the design's upgrade rule, V16): `maxConcurrency` rounded UP, which is exact (today
 * `live.length < cap`, `limits.ts:650`: 2.5 admits 3 holders, as 3 does); `maxTokens` rounded DOWN, which is exact
 * for the check after a step (`totalTokens > cap`, `limits.ts:1156`) and one token stricter for the check before
 * one (`totalTokens >= cap`) — no whole number is exact for both. A value beyond the column's range is written as the
 * column's largest (a limit that large is never reached, as today's). The other whole-number columns are not
 * today's limits (`exclusiveModelStepTtlMs`, `limitsVersion`) and stay safe whole numbers.
 */
const FRACTION_TAKEN: Readonly<Record<string, 'floor' | 'ceil'>> = { maxTokens: 'floor', maxConcurrency: 'ceil' };
const TODAYS_COUNTS: ReadonlySet<string> = new Set(['maxToolCalls', 'maxSteps', 'loopMaxRepeats']);
const INT32_MAX = 2_147_483_647n;
const BIGINT_MAX = 9_223_372_036_854_775_807n;
/** The column's range: `max_tokens` is 64-bit, the other limit counts 32-bit (§4.2, ddl/). */
const columnMax = (field: string): bigint => (field === 'maxTokens' ? BIGINT_MAX : INT32_MAX);

/** A limit value gated for its column: money rounded DOWN to nano-dollars, whole numbers as today's door takes them. */
export function limitValue(field: string, kind: 'money' | 'int' | 'text' | 'bool' | 'json', v: unknown): Money | bigint | string | boolean {
  switch (kind) {
    case 'money':
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new StoreValueError(field, `must be a finite number >= 0, got ${String(v)}`);
      return nanoToMoney(floorAtScale(v, 9, MONEY_MAX_NANO));
    case 'int': {
      const taken = FRACTION_TAKEN[field];
      if (taken === undefined && !TODAYS_COUNTS.has(field)) {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new StoreValueError(field, `must be a whole number >= 0, got ${String(v)}`);
        return BigInt(v);
      }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new StoreValueError(field, `must be a finite number >= 0, got ${String(v)}`);
      if (taken === undefined && !Number.isInteger(v)) throw new StoreValueError(field, `must be a whole number >= 0, got ${String(v)}`);
      const whole = BigInt(taken === 'ceil' ? Math.ceil(v) : Math.floor(v));
      const max = columnMax(field);
      return whole > max ? max : whole;
    }
    case 'bool':
      if (typeof v !== 'boolean') throw new StoreValueError(field, `must be a boolean, got ${String(v)}`);
      return v;
    case 'json': {
      const t = JSON.stringify(v);
      if (typeof t !== 'string') throw new StoreValueError(field, 'has no JSON form');
      return t;
    }
    default:
      if (typeof v !== 'string') throw new StoreValueError(field, `must be text, got ${String(v)}`);
      return v;
  }
}

// ── THE RULES THAT READ THE FROZEN REQUEST (§9g.1 (2)) ─────────────────────────────────────────────

/**
 * THE ACTOR LOCK (`run.ts:1298-1310`): an actor other than the frozen request's may not re-drive the run, except an
 * authorised answer that brings no new content (`answersOnly`). Read only when the input is frozen (§9g.1 (2)).
 * Today's error and message, with the owner in `detail`, never in the sentence.
 */
export function refuseActorMismatch(runId: string, frozen: FrozenRequest | undefined, actor: string | undefined, answersOnly = false): void {
  if (!frozen?.hasInput || !frozen.actor || !actor || frozen.actor === actor || answersOnly) return;
  throw new RunActorMismatchError(
    `@gnldev/durable: run '${runId}' belongs to a different actor — '${actor}' may not re-drive it.`,
    { runId, ownerActor: frozen.actor, requestedActor: actor },
  );
}

/**
 * The server resume route's ACTOR LOCK (`server/src/index.ts:1148-1158`): it reads `actor` whatever the run's stage
 * (a birth record's or a frozen request's alike). True when the stamped actor differs from the caller's.
 */
export function resumeActorRefused(frozen: FrozenRequest | undefined, own: string | undefined): boolean {
  return !!own && !!frozen?.actor && frozen.actor !== own;
}

/** Four eyes' `startedBy` (`run.ts:3598`): the frozen request's starter when the input is frozen, else the entering caller's. */
export const starterForApprovals = (frozen: FrozenRequest | undefined, entering: string | undefined): string | undefined =>
  (frozen?.hasInput ? frozen.starter : undefined) ?? entering;

/** The recorded-input rule (`request-body.ts:83-103`), asked of the frozen request's columns. */
export function recordedInputRefusal(runId: string, frozen: FrozenRequest | undefined): Error | undefined {
  if (!frozen?.hasInput || !frozen.input) return undefined;
  return recordedInputProblem(runId, { prompt: frozen.input.prompt, messages: frozen.input.messages, origin: frozen.origin });
}

/**
 * The server's `priorWork` (`server/src/index.ts:131-145`) over the new read: no row is none; `owner_recorded = false`
 * is prior work; a frozen request is; a workflow run with a status is (its `steps` rows are A5's: listed).
 */
export function priorWorkOf(owner: RunOwner, frozen: FrozenRequest | undefined): boolean {
  if (owner.state !== 'owned') return false;
  if (!owner.recorded) return true;
  if (frozen?.hasInput) return true;
  return owner.kind === 'workflow' && frozen?.wfStatus !== undefined;
}

/** THE KIND EXPRESSION (PL107c): `agent` only once the input is frozen; a workflow, network or batch as stored; else `other`. */
export function kindExpression(kind: RunKind | null | undefined, hasInput: boolean): RunKind {
  if (kind === 'workflow' || kind === 'network' || kind === 'batch') return kind;
  if (kind === 'agent' && hasInput) return 'agent';
  return 'other';
}

/** `RunOwner.record` rebuilt from the columns, field by field (§9g.1 (1b)); a field is present only when its source is not NULL. */
export function rebuildRecord(r: {
  orgId: string; ownerKind: string; subjectId: string | null; threadId: string | null; kind: RunKind | null; entityName: string | null;
  parentRunId: string | null; frozen: FrozenRequest | undefined; workKey: string | null; workScope: string | null; workScopeKind: string | null;
  inputHashForm: string | null; inputAtMs: number | null; limits?: RunLimitColumns | undefined; memoryLayout?: unknown;
}): OwnerRecord {
  const f = r.frozen;
  const rec: Record<string, unknown> = {};
  if (r.ownerKind === 'user' && r.subjectId !== null) rec.resourceId = r.subjectId;
  if (r.orgId !== '') rec.orgId = r.orgId;
  if (r.ownerKind === 'staff' || r.ownerKind === 'unknown') rec.ownerKind = r.ownerKind;
  if (r.threadId !== null) rec.threadId = r.threadId;
  if (r.kind === 'agent' && r.entityName !== null) rec.agent = r.entityName;
  if (r.kind === 'workflow' || r.kind === 'network' || r.kind === 'batch') rec[r.kind] = r.entityName ?? '';
  if (r.parentRunId !== null) rec.parentRunId = r.parentRunId;
  if (f?.input) for (const k of ['prompt', 'messages', 'system'] as const) if (f.input[k] !== undefined) rec[k] = f.input[k];
  // Under the field name its form names (§9g.1 (1b)): `args` → `inputArgsHash`, an agent's raw request fingerprint
  // (`request`, ruling of 3 Dec 2026) → `hash`, a workflow's JSON fingerprint (`json`) → `inputHash`.
  if (f?.inputHash) rec[r.inputHashForm === 'args' ? 'inputArgsHash' : r.inputHashForm === 'request' ? 'hash' : 'inputHash'] = f.inputHash.toString('hex');
  // `turn` is an expression over `memory_layout` (§9g.1 (1)): how today's freeze builds it (`frozenTurnOf`).
  const turn = turnOfLayout(r.memoryLayout);
  if (turn) rec.turn = turn;
  if (r.workKey !== null) rec.workKey = r.workKey;
  if (r.workScope !== null) rec.workScope = { kind: r.workScopeKind, value: r.workScope };
  if (f?.actor !== undefined) rec.actor = f.actor;
  if (f?.starter !== undefined) rec.startedBy = f.starter;
  if (f?.origin !== undefined) rec.origin = f.origin;
  if (r.inputAtMs !== null) rec.at = r.inputAtMs;
  // Ruling O-1 (4 Dec 2026): a frozen input means an agent entry admitted the run and recorded its limits in that
  // admission (`limits_source` set; a 0.18 run's by the upgrade, `legacy_*`; a fork's copied with its input). A NULL
  // source beside it is limits that were recorded and are gone: the record says so, and every reader refuses it.
  // A row with no frozen input (the lessons freeze before a birth, a run born by another kind or a birth record not
  // yet entered) says nothing, and its first agent entry records the run's limits.
  if (f?.hasInput && r.limits?.limitsSource === undefined) rec.limits = LIMITS_LOST;
  else Object.assign(rec, protectionsRecordOf(r.limits));
  return rec as OwnerRecord;
}

/**
 * The frozen record's `turn { count, appended?, token? }` from the run's `memory_layout` (today's `:memctx` whole), as
 * today's freeze builds it (`frozenTurnOf`, `run.ts`): `count` = `incomingUnrecoverable ? 0 : incomingCount`,
 * `appended` = `chainAppended`, `token` = `layout.token`. Absent when the layout is NULL (§9g.1 (1)).
 */
export function turnOfLayout(m: unknown): { count: number; appended?: number; token?: string } | undefined {
  if (m === null || typeof m !== 'object') return undefined;
  const c = m as { incomingUnrecoverable?: unknown; incomingCount?: unknown; chainAppended?: unknown; layout?: { token?: unknown } };
  const count = c.incomingUnrecoverable ? 0 : (c.incomingCount as number);
  return {
    count, ...(c.chainAppended ? { appended: c.chainAppended as number } : {}),
    ...(c.layout && typeof c.layout === 'object' && c.layout.token ? { token: c.layout.token as string } : {}),
  };
}

/**
 * The limit columns as today's record holds them, by `protectionFields`' names (`run.ts:3360`): `limits` (present
 * whenever the columns were written: `limits_source` is not NULL and not `legacy_absent`, as today's record
 * carries `limits` even when empty), `toolPolicy`, `exclusiveModelStep { ttlMs? }`, `replayDisclosure`, `maxSteps`.
 * `legacy_absent` is a run whose record says nothing, so the record has none either (`protectionsOfRecord` then looks at the legacy row).
 */
export function protectionsRecordOf(c: RunLimitColumns | undefined): Record<string, unknown> {
  if (!c || c.limitsSource === undefined || c.limitsSource === 'legacy_absent') return {};
  // Ruling K2-1: the record says the run has limits, and they cannot be read (`protectionsOfRecord` refuses them).
  if (c.limitsSource === 'legacy_unreadable') return { limits: LIMITS_UNREADABLE_AT_UPGRADE };
  const limits: Record<string, unknown> = {};
  if (c.maxCostUsd !== undefined) limits.maxCostUsd = c.maxCostUsd;
  if (c.maxTokens !== undefined) limits.maxTokens = c.maxTokens;
  if (c.maxToolCalls !== undefined) limits.maxToolCalls = c.maxToolCalls;
  if (c.maxConcurrency !== undefined) limits.maxConcurrency = c.maxConcurrency;
  if (c.loopMaxRepeats !== undefined || c.loopOnRepeat !== undefined) {
    limits.loopDetection = { ...(c.loopMaxRepeats !== undefined ? { maxRepeats: c.loopMaxRepeats } : {}), ...(c.loopOnRepeat !== undefined ? { onRepeat: c.loopOnRepeat } : {}) };
  }
  if (c.taintedSideEffects !== undefined) limits.taintedSideEffects = c.taintedSideEffects;
  if (c.taintScope !== undefined) limits.taintScope = c.taintScope;
  if (c.taintLifetime !== undefined) limits.taintLifetime = c.taintLifetime;
  if (c.strict !== undefined) limits.strict = c.strict;
  if (c.sideEffectDuplicates !== undefined) limits.sideEffectDuplicates = c.sideEffectDuplicates;
  return {
    limits,
    ...(c.toolPolicy !== undefined ? { toolPolicy: c.toolPolicy } : {}),
    ...(c.exclusiveModelStep === true ? { exclusiveModelStep: c.exclusiveModelStepTtlMs !== undefined ? { ttlMs: c.exclusiveModelStepTtlMs } : {} } : {}),
    ...(c.replayDisclosure !== undefined ? { replayDisclosure: c.replayDisclosure } : {}),
    ...(c.maxSteps !== undefined ? { maxSteps: c.maxSteps } : {}),
  };
}

// ── the thread's owner rule (`thread-owner.ts` `admitThreadRun`) ─────────────────────────────────────

/**
 * Today's owner rule of a thread a run enters (`thread-owner.ts:349-378`), over the `threads` row's owner columns:
 *  - `anonymous` (history nobody named): a user claims it; staff closes it (`staff`, both flags set, `:361`); unknown passes;
 *  - a user's: that user and staff (staff then acts for that user on a new run); anyone else is refused;
 *  - `staff` or `unnamed`: staff only.
 * The refusal is today's `ThreadOwnerMismatchError`, word for word.
 */
export function threadOwnerDecision(threadId: string, row: { ownerKind: string; subjectId: string | null }, c: Caller): {
  write?: { ownerKind: 'user' | 'staff'; subjectId: string | null; flags: boolean }; threadUser?: string;
} {
  const owner = row.ownerKind === 'user' ? row.subjectId ?? undefined : undefined;
  const refuse = (requested: string): never => {
    throw new ThreadOwnerMismatchError(
      `@gnldev/durable: thread "${threadId}" belongs to ${owner ? 'a different resourceId' : 'staff'} — this run names "${requested}".`,
      { threadId, owner: owner ?? '(staff)', requested },
    );
  };
  if (row.ownerKind === 'anonymous') {
    if (c.kind === 'user') return { write: { ownerKind: 'user', subjectId: c.id, flags: false } };
    if (c.kind === 'staff') return { write: { ownerKind: 'staff', subjectId: null, flags: true } };
    return {};
  }
  if (c.kind === 'staff') return owner !== undefined ? { threadUser: owner } : {};
  if (c.kind === 'unknown') return refuse('(unknown)');
  if (owner !== c.id) refuse(c.id);
  return {};
}

/**
 * "a workflow run's input fingerprint" (3): the hash read back under the run's lock against this start's; another hash
 * is today's `RunInputMismatchError` (`registry.ts:2260-2276`), thrown inside the admission so that it rolls back whole.
 */
export function refuseOtherInput(runId: string, stored: Uint8Array | null, mine: Uint8Array): void {
  if (!stored) return;
  const expected = Buffer.from(stored).toString('hex');
  const actual = Buffer.from(mine).toString('hex');
  if (expected === actual) return;
  throw new RunInputMismatchError(
    `@gnldev/durable: workflow run '${runId}' was started with DIFFERENT input (fingerprint ${expected} != ${actual}) — one runId carries one request; use a fresh runId for new content.`,
    { runId, expectedHash: expected, actualHash: actual },
  );
}

/**
 * A run no entry begins again (W12), decided on the row the admission holds locked: entered as `final`, with nothing
 * written, on every store. A CANCEL FLAG IS A CANCEL, for every kind of run: a flagged run whose outcome does not say so
 * (`failed`, which the cancel of a parent keeps on its failed child; an open one an older version left) is never made
 * `running` again. A workflow run with any final ending is entered so. A workflow or a network run whose outcome is
 * `canceled` is, one canceled before it ever started (a fire's record, a queued job's) included: calling it again is refused.
 * Another kind's `canceled` or `completed` outcome is kept by the entry itself, and its door answers from the run's records
 * (a batch item whose effect landed before the cancel reads `replayed`, never as work that did not happen).
 */
export function entersFinal(kind: string, row: { readonly admitted: boolean; readonly canceled: boolean; readonly outcome: string | null }): boolean {
  if ((kind === 'workflow' || kind === 'network') && row.outcome === 'canceled') return true;
  if (kind === 'workflow' && row.admitted && (row.canceled || row.outcome === 'completed')) return true;
  return row.canceled && (row.outcome === 'failed' || (row.admitted && (row.outcome === 'running' || row.outcome === null)));
}

/** How a run ended, as its row's `outcome` says; undefined for one that runs (again), or whose outcome is not written. */
export const endedAs = (outcome: string | null): 'completed' | 'failed' | 'canceled' | undefined =>
  (outcome === 'completed' || outcome === 'failed' || outcome === 'canceled' ? outcome : undefined);

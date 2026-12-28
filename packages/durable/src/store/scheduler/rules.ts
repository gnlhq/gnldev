// The scheduler domain's rules, the same on every store: the gates of a definition, its hash, a fire's run id,
// THE CONTINUATION'S DECISION (SN2, TR3, SP15), the texts of the errors a commit writes, and the read of §9g.2 (6).
import { createHash } from 'node:crypto';
import { ownedName } from '../../contract/owned-name.js';
import { StoreValueError } from '../errors.js';
import { gateId } from '../values.js';
import { gateTime, gateWhole } from '../queue/rules.js';
import type { BornNext, ContinueDecision, MisfirePolicy, TriggerDefinition, TriggerInfo, TriggerOwnerKind, TriggerRow } from './types.js';

/** Today's `SWEPT_FIRE_SCAN` (`scheduler/src/index.ts:560-566`): the ids one poll may skip. */
export const SKIP_BOUND = 1000;
/** The due read's default `:n`. */
export const DUE_LIMIT = 100;
/** The retention sweep's batch. */
export const TRIGGER_BATCH = 500;
/** THE FLOOR'S LIMITS (U3): a `done` horizon below one hour is refused. */
export const MIN_DONE_HORIZON_MS = 3_600_000;
/** The `store_facts` key of the smallest `done` horizon ever swept with (§5 statement 10). */
export const DONE_FLOOR_KEY = 'trigger_done_horizon_min';
/** Today's default misfire policy (`DEFAULT_MISFIRE`, `scheduler/src/index.ts:120`). */
export const DEFAULT_MISFIRE: MisfirePolicy = 'latest';
/** The bounded tries of registration's insert-then-lock (TR12). */
export const REGISTER_TRIES = 3;

const MISFIRES: readonly MisfirePolicy[] = ['latest', 'earliest', 'none', 'catchup'];
const OWNER_KINDS: readonly TriggerOwnerKind[] = ['user', 'staff', 'unknown'];

export const gateOwnerKey = (v: unknown): string => (v === undefined || v === '' ? '' : gateId('ownerKey', v));

/** A definition that cannot fire is refused at the write (B7); an `at` outside the years 1000–9999 on every store (A31). */
export function gateDefinition(d: TriggerDefinition): TriggerDefinition {
  if (!d || typeof d !== 'object') throw new StoreValueError('definition', 'must be the trigger\'s definition');
  if (!OWNER_KINDS.includes(d.ownerKind)) throw new StoreValueError('definition.ownerKind', `must be 'user', 'staff' or 'unknown', got ${JSON.stringify(d.ownerKind)}`);
  const workflowName = gateId('definition.workflowName', d.workflowName);
  const maxAttempts = gateWhole('definition.maxAttempts', d.maxAttempts, 1);
  if (d.misfire !== undefined && !MISFIRES.includes(d.misfire)) throw new StoreValueError('definition.misfire', `must be 'latest', 'earliest', 'none' or 'catchup', got ${JSON.stringify(d.misfire)}`);
  const base = {
    ownerKind: d.ownerKind, workflowName, input: d.input === undefined ? null : d.input, maxAttempts,
    ...(d.misfire !== undefined ? { misfire: d.misfire } : {}),
    ...(d.maxCatchup !== undefined ? { maxCatchup: gateWhole('definition.maxCatchup', d.maxCatchup, 1) } : {}),
  };
  const only = (k: 'atMs' | 'everyMs' | 'cronExpr') => {
    for (const other of ['atMs', 'everyMs', 'cronExpr', 'tz'] as const) {
      if (other !== k && !(k === 'cronExpr' && other === 'tz') && d[other] !== undefined) throw new StoreValueError(`definition.${other}`, `is not a field of a '${d.kind}' trigger`);
    }
  };
  switch (d.kind) {
    case 'at': only('atMs'); return { ...base, kind: 'at', atMs: gateTime('definition.atMs', d.atMs) };
    case 'every': only('everyMs'); return { ...base, kind: 'every', everyMs: gateWhole('definition.everyMs', d.everyMs, 1) };
    case 'cron':
      only('cronExpr');
      if (typeof d.cronExpr !== 'string' || d.cronExpr.trim() === '') throw new StoreValueError('definition.cronExpr', 'must be a cron expression');
      if (d.tz !== undefined && (typeof d.tz !== 'string' || d.tz === '')) throw new StoreValueError('definition.tz', 'must be an IANA zone name');
      return { ...base, kind: 'cron', cronExpr: d.cronExpr, ...(d.tz !== undefined ? { tz: d.tz } : {}) };
    default: throw new StoreValueError('definition.kind', `must be 'at', 'every' or 'cron', got ${JSON.stringify((d as { kind?: unknown }).kind)}`);
  }
}

/** A JSON text with the keys of every object in order: the same definition always hashes the same. */
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
}

/** `definition_hash`: sha256 of the definition columns (a gated definition). */
export function definitionHash(d: TriggerDefinition): Buffer {
  return createHash('sha256').update(canonical({
    owner_kind: d.ownerKind, workflow_name: d.workflowName, input: d.input, kind: d.kind, at_time: d.atMs ?? null, every_ms: d.everyMs ?? null,
    cron_expr: d.cronExpr ?? null, tz: d.tz ?? null, max_attempts: d.maxAttempts, misfire: d.misfire ?? null, max_catchup: d.maxCatchup ?? null,
  }), 'utf8').digest();
}

/** THE ID REBUILD RULE (§9g.2): the owned name of a trigger id under its key. */
export const ownedTriggerId = (orgId: string, ownerKey: string, triggerId: string): string =>
  ownedName(triggerId, { ...(orgId !== '' ? { orgId } : {}), ...(ownerKey !== '' ? { resourceId: ownerKey } : {}) });

/** A fire's run id: `sched:<owned id>:<fire_count>` (today `sched:${id}:${fireCount}`). */
export const fireRunId = (orgId: string, ownerKey: string, triggerId: string, n: number): string => `sched:${ownedTriggerId(orgId, ownerKey, triggerId)}:${n}`;

/**
 * The highest fire number among the run ids `ids` that are THIS trigger's fires, -1 when none (today `fireCountAfterLoss`).
 * `prefix` is `sched:<owned id>:`; a fire's run id is that prefix and its number, nothing after it. A trigger id may hold
 * `:`, so a neighbour whose id extends this one (`tick:7` next to `tick`) has run ids under the same prefix
 * (`sched:…tick:7:0`): read as `7` they would move this counter past fires it never ran, and those fires would be skipped.
 */
export function highestFire(prefix: string, ids: readonly string[]): number {
  let highest = -1;
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue;
    const n = FIRE_NUMBER.exec(id.slice(prefix.length));
    if (n) highest = Math.max(highest, Number(n[1]));
  }
  return highest;
}

/** A fire number as `fireRunId` spells it: decimal, no sign, no leading zero, the whole rest of the run id. */
export const FIRE_NUMBER = /^(0|[1-9]\d*)$/;

/** Today's retry backoff for a count (`backoff`, `scheduler/src/index.ts:528-530`): the default crash re-entry backoff. */
export const retryBackoffMs = (n: number): number => (n <= 0 ? 0 : Math.min(1000 * 2 ** (n - 1), 60_000));

/** A run's outcome that is a FINAL ENDING (a failed run can still be resumed, so it is not one). */
export const isFinal = (outcome: string | null): boolean => outcome === 'completed' || outcome === 'canceled';

/**
 * THE CONTINUATION'S DECISION (§5 THE FIRE'S BIRTH): every ended outcome is committed without an entry (SN2);
 * `failed` under `continue` is a fresh failure only past `entry_epoch` (SP15), else the old one, entered again;
 * `failed` under `retry` is the failure the retry waits for, entered again.
 */
export function continueDecision(run: { outcome: string | null; attemptEpoch: number } | undefined, bornNext: BornNext | null, entryEpoch: number | null): ContinueDecision {
  if (!run) return 'commit-run-deleted';
  if (run.outcome === 'completed') return 'commit-completed';
  if (run.outcome === 'canceled') return 'commit-canceled';
  if (run.outcome === 'failed' && bornNext === 'continue' && entryEpoch !== null && run.attemptEpoch > entryEpoch) return 'commit-retry';
  return 'enter';
}

/** What a commit writes on `last_error` for a fire whose run was canceled or deleted: a one-shot has no calendar to go on. */
export const canceledText = (oneShot: boolean) => `the fire's run was canceled${oneShot ? '' : '; the calendar goes on'}`;
export const runDeletedText = (oneShot: boolean) => `the fire's run was deleted (run_deleted)${oneShot ? ' before its ending was recorded on the trigger: whether it did its work is not known' : '; the calendar goes on'}`;
export const givenUpText = (maxAttempts: number, attempts: number) =>
  `the fire was given up after more than ${maxAttempts} entries (its process stopped during the fire); ${attempts} of them were failed attempts`;

/** §9g.2 (6): one row read as today's `TriggerInfo`. A `removed` row is not listed (the caller filters it). */
export function triggerInfoOf(r: TriggerRow): TriggerInfo {
  const d = r.definition;
  const value = d.kind === 'at' ? d.atMs! : d.kind === 'every' ? d.everyMs! : d.cronExpr!;
  const says = (r.status === 'failed' || r.status === 'canceled') && r.lastError !== null;
  return {
    id: ownedTriggerId(r.orgId, r.ownerKey, r.triggerId), name: d.workflowName, kind: d.kind, value, input: d.input,
    nextRunAt: r.nextRunAtMs, attempts: r.attempts, maxAttempts: d.maxAttempts, fireCount: r.fireCount,
    status: r.status as TriggerInfo['status'], misfire: d.misfire ?? DEFAULT_MISFIRE,
    ...(d.tz !== undefined ? { tz: d.tz } : {}),
    ...(r.ownerKey !== '' ? { resourceId: r.ownerKey } : {}),
    ...(r.orgId !== '' ? { orgId: r.orgId } : {}),
    ...(says ? { lastError: r.lastError!, ...(r.lastErrorAtMs !== null ? { lastErrorAt: r.lastErrorAtMs } : {}) } : {}),
    ...(r.deferrals > 0 ? { deferrals: r.deferrals, ...(r.lastDeferralAtMs !== null ? { lastDeferralAt: r.lastDeferralAtMs } : {}) } : {}),
  };
}

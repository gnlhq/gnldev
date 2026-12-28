// The scheduler domain's typed inputs and results (plan A8, "Scheduler, and release held runs"). Its tables:
// `triggers` and `trigger_fires` (package `scheduler`). It also writes `runs` (a fire's birth record, its hold
// `held_by_owner`, its ending and its cancel) and reads `store_facts.trigger_done_horizon_min`.
//
// A trigger is keyed `(org_id, owner_key, trigger_id)`. The developer's calls (register, pause, resume, remove,
// read, the retention sweep, "release held runs", the fire's time) take the organization from the caller's BOUND
// PORT (landing.ts). The poller's calls (the due read, the hold, the birth, the entry, the commit, the renewal,
// the release, the reclaim pass, the list, the floor) are FLEET-WIDE: they take the raw store (or the root's port)
// and name the trigger's organization in its key. The calendar (an occurrence, a misfire policy's slot, a resume's
// first slot after now, a retry's backoff) is computed by the caller, as today; the store's clock writes every
// error, deferral, retry and hold time (§9g.2 (7)).
import type { Caller } from '../../contract/identity.js';
import type { ExactTime } from '../time.js';
import type { Scoped } from '../owners/types.js';
import type { SidesByRun } from '../cancel/types.js';

export type { Scoped } from '../owners/types.js';

export type TriggerKind = 'at' | 'every' | 'cron';
/**
 * `done`, `failed` and `canceled` are how a ONE-SHOT ends, as its fire ended: `done` when the run completed, `canceled` when
 * the run was canceled, `failed` when its attempts ran out, the fire was given up, or its run was deleted. A calendar
 * trigger goes on after each of those (only its attempts running out ends it, `failed`).
 */
export type TriggerStatus = 'pending' | 'paused' | 'done' | 'failed' | 'removed' | 'canceled';
export type MisfirePolicy = 'latest' | 'earliest' | 'none' | 'catchup';
export type TriggerOwnerKind = 'user' | 'staff' | 'unknown';
export type BornNext = 'continue' | 'retry';

/** A trigger's key inside the organization of the call. */
export interface TriggerKey {
  /** The trigger's person (`''` or absent: no person). */
  readonly ownerKey?: string;
  readonly triggerId: string;
}

/** A trigger's full key (the poller's calls). */
export interface TriggerRef { readonly orgId: string; readonly ownerKey: string; readonly triggerId: string }

/** The definition columns, written by registration only. */
export interface TriggerDefinition {
  readonly ownerKind: TriggerOwnerKind;
  readonly workflowName: string;
  readonly input: unknown;
  readonly kind: TriggerKind;
  /** `at`: epoch ms. */
  readonly atMs?: number;
  /** `every`: the period in ms. */
  readonly everyMs?: number;
  /** `cron`: the expression, and its zone (absent: UTC). */
  readonly cronExpr?: string;
  readonly tz?: string;
  readonly maxAttempts: number;
  /** Absent: the default policy (today an absent field, `misfireOf`). */
  readonly misfire?: MisfirePolicy;
  readonly maxCatchup?: number;
}

/**
 * What a write conditioned on the row's state compares (SEEN): the values as the store read them, bound back
 * exactly (a time is the `ExactTime` the store read, never a millisecond number).
 */
export interface TriggerSeen {
  readonly fireCount: number;
  readonly attempts: number;
  readonly fireEntries: number;
  readonly nextRunAt: ExactTime;
  readonly slot: ExactTime | null;
  readonly resumeAt: ExactTime | null;
  readonly definitionHash: Buffer;
}

/** A trigger's row as the store reads it (times as epoch ms for the caller's calendar; `seen` for the conditions). */
export interface TriggerRow extends TriggerRef {
  readonly definition: TriggerDefinition;
  readonly status: TriggerStatus;
  readonly finishedAtMs: number | null;
  readonly nextRunAtMs: number;
  readonly slotMs: number | null;
  readonly resumeAtMs: number | null;
  readonly slotBorn: boolean;
  readonly bornNext: BornNext | null;
  readonly attempts: number;
  readonly fireEntries: number;
  readonly entryEpoch: number | null;
  readonly fireCount: number;
  readonly fireRunId: string | null;
  readonly fireProcessId: string | null;
  readonly fireToken: string | null;
  readonly fireExpiresAtMs: number | null;
  readonly deferrals: number;
  readonly lastDeferralAtMs: number | null;
  readonly lastError: string | null;
  readonly lastErrorAtMs: number | null;
  readonly firesGivenUp: number;
  readonly seen: TriggerSeen;
}

// ── registration, pause, resume, remove ─────────────────────────────────────────────────────────

/** "register, replace, re-register a trigger" (§5 statement 10; today `scheduleWorkflow`). */
export interface RegisterTriggerInput extends Scoped, TriggerKey {
  readonly definition: TriggerDefinition;
  /** The first occurrence, from the calendar (today `firstRunAt`), epoch ms. */
  readonly firstRunAt: number;
  /** A different definition: refused (default), kept, or replaced. */
  readonly ifExists?: 'refuse' | 'replace' | 'keep';
  /**
   * The hash of a stored definition the caller found cannot fire (the calendar's check, which the store does not have):
   * while the stored row still holds it, a different definition replaces it whatever `ifExists` says.
   */
  readonly replaceInvalid?: Buffer;
  /**
   * The first occurrence from the STORED definition (the caller's calendar), for `keep` over a row FAILED BY ITS RECORD
   * (`failed` with no `finished_at`): the repair keeps the stored schedule and takes its time from here.
   */
  readonly storedFirstRunAt?: number;
  /** The side rows of the born run's calls, for the cancel a replace writes. */
  readonly sides?: SidesByRun;
}
export type RegisterTriggerAnswer =
  /** `inserted`: a new id; `replaced`: another definition written; `revived`: a removed row registered again. */
  | { readonly outcome: 'inserted' | 'replaced' | 'revived'; readonly canceledRun?: string;
      /** `inserted` over fires born before (a lost trigger row): the counter moved past them, `sched:<id>:<n>` (REPAIR). */
      readonly repairedFireCount?: number }
  /** The same definition again (or another with `keep`): nothing written. */
  | { readonly outcome: 'same' | 'kept' }
  /**
   * A row FAILED BY ITS RECORD (`failed`, no `finished_at`: a lost state, a time that is not a number, a definition that
   * cannot fire) registered again: `pending` (a pause kept), its time from the definition, attempts 0, the counter past
   * every fire born before (`fireCount`).
   */
  | { readonly outcome: 'repaired'; readonly fireCount: number }
  /** A one-shot at least as old as the smallest `done` horizon ever swept with: written `done`, it fires nothing. */
  | { readonly outcome: 'missed'; readonly canceledRun?: string };

/** `resumeTrigger`: `:resumed` is the first slot after now on the grid, from the seen `next_run_at` (the caller's calendar). */
export interface ResumeTriggerInput extends Scoped, TriggerKey {
  readonly seen: TriggerSeen;
  readonly resumedAt: number;
}
/** `resumed`; `moved`: a commit under the pause moved `next_run_at` (read again and retry); `not-paused`. */
export type ResumeTriggerAnswer = 'resumed' | 'moved' | 'not-paused';

export interface RemoveTriggerInput extends Scoped, TriggerKey { readonly sides?: SidesByRun }
export interface RemoveTriggerAnswer {
  /** The row was written `removed` by this call (false: no row, or removed already). */
  readonly removed: boolean;
  /** The born run this call canceled (its cascade ran after the commit). */
  readonly canceledRun?: string;
}

// ── the poller ──────────────────────────────────────────────────────────────────────────────────

export interface DueTriggersInput { readonly via?: unknown; readonly limit?: number }

/** "hold and freeze a fire" (§5 statement 1). */
export interface HoldFireInput {
  readonly via?: unknown;
  readonly ref: TriggerRef;
  readonly seen: TriggerSeen;
  /** The occurrence this fire runs and where the calendar goes next (kept as seen when a slot is already frozen). */
  readonly slotAt: number;
  readonly resumeAt: number | null;
  readonly ttlMs: number;
  readonly processId?: string;
  readonly holdId?: string;
}
export interface FireHold { readonly ref: TriggerRef; readonly token: string; readonly runId: string }

/** "calendar goes on" (§5 statement 2): the misfire policy runs nothing. */
export interface CalendarGoesOnInput { readonly via?: unknown; readonly ref: TriggerRef; readonly seen: TriggerSeen; readonly resumeAt: number }
/**
 * A due trigger the caller's calendar finds cannot fire (its stored definition): `failed` BY ITS RECORD (no
 * `finished_at`, so no retention sweep takes it; a registration repairs or replaces it), `error` its `last_error`. One
 * statement conditioned on the state read; an unborn, unheld `pending` row only.
 */
export interface FailTriggerInput { readonly via?: unknown; readonly ref: TriggerRef; readonly seen: TriggerSeen; readonly error: string }

export interface BirthFireInput {
  readonly via?: unknown;
  readonly ref: TriggerRef;
  readonly token: string;
  readonly seen: TriggerSeen;
  readonly ttlMs: number;
  /** THE SKIP IS BOUNDED (S3): the ids one poll may skip (default 1,000, today's `SWEPT_FIRE_SCAN`). */
  readonly maxSkips?: number;
}

/** What the continuation of a born run does next (THE FIRE'S BIRTH; SN2, TR3, SP15). */
export type ContinueDecision =
  | 'enter'
  | 'commit-completed' | 'commit-canceled'
  /** `failed` under `continue` past `entry_epoch`: the retry outcome, committed without running (TR3). */
  | 'commit-retry'
  /** No `runs` row: `run_deleted` (J3). */
  | 'commit-run-deleted';

export type BirthFireAnswer =
  /** The run of this slot was born now (`runs` with `held_by_owner = true`, `trigger_fires`, `slot_born`). */
  | { readonly kind: 'born'; readonly runId: string; readonly fireNo: number; readonly caller: Caller; readonly attemptEpoch: number; readonly seen: TriggerSeen }
  /** A born slot continued: what the caller does next, and the run's epoch the entry writes. */
  | { readonly kind: 'continued'; readonly runId: string; readonly caller: Caller; readonly decision: ContinueDecision; readonly attemptEpoch: number | null; readonly seen: TriggerSeen }
  /** The owner is being erased or purged (or a refusal): the slot counts as missed, the hold is cleared (S9). */
  | { readonly kind: 'refused'; readonly reason: string }
  /** A LOST BIRTH: the row moved or is gone; the poller's own hold is released (TR2). */
  | { readonly kind: 'lost' }
  /** The skip's bound was reached: the hold is released, the next poll goes on from the `fire_count` reached. */
  | { readonly kind: 'skip-bound'; readonly fireCount: number };

/** "count an entry" (§5 statement 4, THE ATTEMPT IS COUNTED AT THE ENTRY). */
export interface CountEntryInput { readonly via?: unknown; readonly ref: TriggerRef; readonly token: string; readonly seen: TriggerSeen; readonly attemptEpoch: number }
/** `entered` (the new `seen`); `limit`: `fire_entries` would pass `max_attempts`, give the fire up; `lost`: released (SN1). */
export type CountEntryAnswer = { readonly kind: 'entered'; readonly seen: TriggerSeen } | { readonly kind: 'limit' } | { readonly kind: 'lost' };

/** A time a commit writes on `next_run_at`: an occurrence (epoch ms) or the store's clock plus ms. */
export type RetryTime = { readonly atMs: number } | { readonly plusMs: number };

export type FireOutcome =
  | { readonly kind: 'completed' }
  /** The run ended `canceled` by a person (F6): no attempt spent; the calendar goes on, a one-shot ends `canceled`. */
  | { readonly kind: 'canceled' }
  /** No `runs` row (J3): the calendar goes on; a one-shot ends `failed` (how its run ended is not known). */
  | { readonly kind: 'run-deleted' }
  /** A FAILED attempt: `attempts + 1`, the backoff; `failed` at `max_attempts`. `entered: false` is TR3's commit of a failure seen at the continuation. */
  | { readonly kind: 'retry'; readonly error: string; readonly backoffMs: number; readonly entered: boolean }
  | { readonly kind: 'suspended'; readonly at: RetryTime }
  | { readonly kind: 'budget-skip'; readonly at: RetryTime }
  | { readonly kind: 'busy-skip'; readonly at: RetryTime }
  /** THE LIMIT: `fire_entries` passed `max_attempts`: the calendar goes on; a one-shot ends `failed`. */
  | { readonly kind: 'give-up' };

export interface CommitFireInput {
  readonly via?: unknown;
  readonly ref: TriggerRef;
  readonly token: string;
  /** The state after the entry (or as seen when the run was not entered, SN2). */
  readonly seen: TriggerSeen;
  readonly outcome: FireOutcome;
  /** The side rows of the run's calls, for the give-up's cancel. */
  readonly sides?: SidesByRun;
}
export type CommitFireAnswer =
  | { readonly kind: 'committed'; readonly as: FireOutcome['kind']; readonly status: TriggerStatus; readonly canceledRun?: string }
  /** The hold or the state moved (a remove, a replace, a reclaim): nothing written. */
  | { readonly kind: 'lost' }
  /** TR3's retry commit found the run no longer `failed` (a person resumed it): nothing written; continue it. */
  | { readonly kind: 'moved' };

export interface RenewFireInput { readonly via?: unknown; readonly ref: TriggerRef; readonly token: string; readonly ttlMs: number }
/** "release without a commit" (§5 statement 6): a drain gives its entry back (`entered` = `fire_entries` after its entry). */
export interface ReleaseFireInput { readonly via?: unknown; readonly ref: TriggerRef; readonly token: string; readonly entered?: number }

export interface ReclaimFiresInput {
  readonly via?: unknown;
  /** The store's liveness: whether a holder process is dead (an unknown process is dead). Absent: only expired holds that name no process. */
  readonly isDead?: (processId: string) => Promise<boolean>;
  /** THE CRASH RE-ENTRY'S BACKOFF for a fire's `fire_entries` (the trigger's retry backoff; default today's `backoff`). */
  readonly crashBackoffMs?: (fireEntries: number) => number;
  readonly limit?: number;
}
export interface ReclaimFiresAnswer { readonly freed: readonly TriggerRef[] }

/** `gnl triggers release <id>`: the fire hold freed by R with the row's token. */
export type ReleaseFireHoldAnswer = 'released' | 'not-held' | 'moved';

// ── retention, the floor, release held runs, the reads ──────────────────────────────────────────

export interface SweepTriggersInput extends Scoped {
  /** The horizon of `removed`, `done` and `canceled` rows (at least one hour): swept once they finished at least this long ago; absent: never. */
  readonly doneHorizonMs?: number;
  /**
   * The horizon of `failed` rows: swept once they finished at least this long ago; absent: never. A one-shot whose fire was
   * given up or whose run was deleted (its work may have been done) waits also for the smallest `doneHorizonMs` ever swept
   * with, and stays while there is none: only past it does the same one-shot, registered again, fire nothing.
   */
  readonly failedHorizonMs?: number;
  readonly batchSize?: number;
}

export interface ReleaseHeldRunsInput extends Scoped {
  /** The owner package that is not installed. */
  readonly owner: 'queue' | 'scheduler';
  /** The runs to release; absent: every flagged run of that owner in the organization, up to `limit`. */
  readonly runIds?: readonly string[];
  readonly limit?: number;
}
/** `countHeldRuns`: the runs an owner package holds (`held_by_owner`), fleet-wide (`gnl doctor`, design §4 "owner hold"). */
export interface CountHeldRunsInput {
  readonly via?: unknown;
  readonly owner: 'queue' | 'scheduler';
}
export interface CountHeldRunsAnswer {
  /** Every held run of that owner, all organizations together (the root's under `''`). */
  readonly total: number;
  /** The same count per organization id; an organization with none is absent. */
  readonly byOrg: Readonly<Record<string, number>>;
}
export interface ReleaseHeldRunsAnswer {
  readonly released: readonly string[];
  /** Refused: the owner's tables hold a live owner row for the run. */
  readonly refused: readonly string[];
}

/** §9g.2 (6): today's `TriggerInfo`, from one row. */
export interface TriggerInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: TriggerKind;
  readonly value: number | string;
  readonly input?: unknown;
  readonly nextRunAt: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly fireCount: number;
  readonly status: Exclude<TriggerStatus, 'removed'>;
  readonly misfire: MisfirePolicy;
  readonly tz?: string;
  readonly resourceId?: string;
  readonly orgId?: string;
  /** Why it ended: a `failed` or `canceled` trigger's `last_error`. */
  readonly lastError?: string;
  readonly lastErrorAt?: number;
  readonly deferrals?: number;
  readonly lastDeferralAt?: number;
}

export interface SchedulerOps {
  registerTrigger(i: RegisterTriggerInput): Promise<RegisterTriggerAnswer>;
  /** Today's answer: true when paused now or already paused; false otherwise. */
  pauseTrigger(i: Scoped & TriggerKey): Promise<boolean>;
  resumeTrigger(i: ResumeTriggerInput): Promise<ResumeTriggerAnswer>;
  removeTrigger(i: RemoveTriggerInput): Promise<RemoveTriggerAnswer>;
  readTrigger(i: Scoped & TriggerKey): Promise<TriggerRow | undefined>;
  dueTriggers(i?: DueTriggersInput): Promise<TriggerRow[]>;
  holdFire(i: HoldFireInput): Promise<FireHold | undefined>;
  calendarGoesOn(i: CalendarGoesOnInput): Promise<boolean>;
  failTrigger(i: FailTriggerInput): Promise<boolean>;
  birthFire(i: BirthFireInput): Promise<BirthFireAnswer>;
  countEntry(i: CountEntryInput): Promise<CountEntryAnswer>;
  commitFire(i: CommitFireInput): Promise<CommitFireAnswer>;
  /** Row count 0 revokes the fire as `lease-lost`. */
  renewFire(i: RenewFireInput): Promise<boolean>;
  releaseFire(i: ReleaseFireInput): Promise<boolean>;
  reclaimFires(i: ReclaimFiresInput): Promise<ReclaimFiresAnswer>;
  releaseFireHold(i: { readonly via?: unknown; readonly ref: TriggerRef }): Promise<ReleaseFireHoldAnswer>;
  /** The rows deleted. */
  sweepTriggers(i: SweepTriggersInput): Promise<number>;
  /** `gnl triggers done-horizon-floor <ms>`: raises `trigger_done_horizon_min`; true when it moved. */
  raiseDoneFloor(i: { readonly via?: unknown; readonly ms: number }): Promise<boolean>;
  releaseHeldRuns(i: ReleaseHeldRunsInput): Promise<ReleaseHeldRunsAnswer>;
  /** The runs `owner` holds, per organization and in total, fleet-wide (a read; `gnl doctor`). */
  countHeldRuns(i: CountHeldRunsInput): Promise<CountHeldRunsAnswer>;
  /** `scheduledForOf`: the fire's occurrence, epoch ms, or undefined. */
  scheduledForOf(i: Scoped & { readonly runId: string }): Promise<number | undefined>;
  /** `listTriggers`: every row not `removed`, fleet-wide, sorted by the rebuilt id (`localeCompare`). */
  listTriggers(i?: { readonly via?: unknown }): Promise<TriggerInfo[]>;
  /**
   * THE TRIGGER BATCH of a person's erasure (`subjectId`) or an organization's purge (absent) (plan A13; §5, ruling S6):
   * the rows deleted in batches, the born runs canceled inside each batch and their cascade run after it. Root rows never.
   */
  eraseOwnerTriggers(i: Scoped & {
    readonly subjectId?: string; readonly batchSize?: number; readonly sides?: SidesByRun;
    /** Who removes the rows, in the born runs' `cancel_reason` (`{ kind: 'trigger_removed', by }`): `'erasure'` for a person's erasure (§5 ruling S6); default `'scheduler'`. */
    readonly by?: 'scheduler' | 'erasure';
  }): Promise<{ readonly deleted: number; readonly canceled: readonly string[] }>;
}

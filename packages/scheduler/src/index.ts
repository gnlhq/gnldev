// @gnldev/scheduler — durable workflow scheduler on top of @gnldev/durable.
// The triggers and their fires are the store's rows (`@gnldev/durable` store, scheduler domain): one row per
// trigger, its definition and its state together, and one `trigger_fires` row per fire. The poll loop holds a due
// trigger's fire (a hold with a token, on the row), freezes its occurrence, births the fire's run
// (`sched:<id>:<fireCount>`), counts the entry, runs it, and commits its outcome conditioned on the hold and on the
// state it read: exactly-once per fire. Time is data (the frozen slot on the row): resolve-then-freeze, replay-safe.
import { orgScopeOf, errorTextOf, toJournal, executionGrant, createPollLoop, holdWhile, isDraining, stableStringify, refuseRunIdThatCannotBeBorn, withOrg, claimRunOwner, storeLiveness, bindOwnLiveness } from '@gnldev/durable';
import { attemptEndOf, orgPrefix, ownedName, composerMark, orgStorageScopeOf } from '@gnldev/durable/contract';
import type { Journal, Caller, ProcessLiveness, UpgradeStep, UpgradeStepFactory, UnheededText } from '@gnldev/durable/contract';
import { schedulerOf, judgeAlive, upgradeTriggersOf, ownStoreFormatOf, isStoreUpgradeRefusal } from '@gnldev/durable/scheduler-store';
import type { SchedulerStoreOps, TriggerRow, TriggerDefinition, StoreTriggerRef, TriggerSeen, FireOutcome, CommitFireAnswer } from '@gnldev/durable/scheduler-store';
import { canonicalTimeZone, cronNeverFires, nextCronTime } from './cron.js';
import { rootJournal } from './root-journal.js';
import { refuseUnknownNames } from '@gnldev/options';
import { SCHEDULE_WORKFLOW_INPUT_NAMES, POLL_SCHEDULER_OPTS_NAMES, CREATE_SCHEDULER_OPTS_NAMES, UPGRADE_TRIGGERS_OPTS_NAMES } from './option-names.js';

export { nextCronTime, parseField } from './cron.js';
export { createWorkflowWaker } from './workflow-waker.js';
export type { WorkflowWaker, WorkflowWakerOptions, WorkflowWakerTickResult } from './workflow-waker.js';

/** Structurally compatible with what createGnl returns — no hard dependency. */
export interface WorkflowRunner {
  runWorkflow(
    name: string,
    input: unknown,
    /**
     * `caller` is the trigger's recorded owner (see `ScheduleSpec.caller`), decided by the scheduler.
     * The run `runId` names is already born, for that owner, by the scheduler: the runner continues it.
     * `signal` aborts when this poller's right to the fire ends (an `ExecutionRevokedError`, `why:
     * 'lease-lost'`: another poller took its lock and continues the run) — `createGnl().runWorkflow`
     * stops the workflow at its next step boundary, and does not cancel it.
     */
    opts?: {
      runId?: string;
      caller?: Caller;
      /**
       * The occurrence this fire is for (epoch ms) — the slot on the trigger's schedule, not the time
       * the poll ran: a fire after a day asleep, a retry, a resume all carry the slot they were decided for.
       */
      scheduledFor?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    runId: string;
    suspended?: boolean;
    /** The run was canceled (its cancel flag, found at a step boundary): no step ran after it. The fire ends canceled. */
    canceled?: boolean;
    output?: unknown;
  }>;
}

/**
 * Reaches an organization's runner — typically `(orgId) => createGnl(scopeConfigToOrg(config, orgId))`,
 * cached. Needed only for triggers set with an `orgId`.
 */
export type RunnerForOrg = (orgId: string) => WorkflowRunner;

export interface ScheduleSpec {
  /** Trigger id (idempotent record; `name` is used if not given). */
  id?: string;
  /** Workflow name to run (passed to runner.runWorkflow). */
  name: string;
  input?: unknown;
  /** Absolute time (epoch ms) — one-shot. */
  at?: number;
  /** Period (ms) — repeats every interval. */
  every?: number;
  /** 5-field cron (minute resolution) — repeats on every match. Read in UTC, or in `tz` when given. */
  cron?: string;
  /**
   * The IANA time zone `cron` is read in (`'Europe/Berlin'`, `'America/New_York'`). Without it, UTC.
   * Only for `cron` — `every` is a period and `at` an instant, so a zone would mean nothing there and
   * is refused. On a DST day a wall time that does not exist fires once, shifted forward by the gap
   * (02:30 → 03:30); one that happens twice fires once, at the first — unless the hour field is `*`.
   */
  tz?: string;
  /**
   * Max attempts on failure (default 5). Each starts the fire's run again, which gives a failed run's unfinished steps their `retry`
   * attempts back: a step is tried at most `retry` attempts x this many times.
   */
  maxAttempts?: number;
  /**
   * The end user this trigger works for — shorthand for `caller: user(resourceId, orgId)`. Each fire
   * runs as them, so the run is theirs: they can see it and approve it.
   */
  resourceId?: string;
  /**
   * Whose the trigger is, as an engine `Caller`. Every fire hands it to `runWorkflow` as the run's
   * caller. `staff(org?)` is an explicit operator/system trigger. With neither this nor `resourceId` the
   * fires run as `unknown`: never staff by omission, and never visible to an end user.
   */
  caller?: Caller;
  /**
   * The organization this trigger works in. Each fire runs on `runnerForOrg(orgId)`; without one the
   * fire fails rather than run on the organization-less runner, where the organization cannot see it.
   */
  orgId?: string;
  /**
   * Policy for occurrences missed because no poller ran (the machine slept, every process was down) —
   * only meaningful for every/cron. Read in ONE place (`slotToFire`). An occurrence is MISSED when a
   * later one is due as well; the schedule always goes on from the first occurrence after now (on the
   * planned grid: no drift), except under 'catchup':
   * 'latest'   (default) — the LATEST missed occurrence fires once; the older ones do not run.
   * 'earliest' — the OLDEST missed occurrence fires once; the newer ones do not run.
   * 'none'     — no missed occurrence runs: only an occurrence that is due on its own (no later one due
   *              as well) fires.
   * 'catchup'  — the missed occurrences fire in sequence, one per poll, oldest first — all of them, or at
   *              most the `maxCatchup` latest (a warning names what the limit dropped).
   * Each fire is told which occurrence it is for (`scheduledFor`).
   */
  misfire?: MisfirePolicy;
  /**
   * With `misfire: 'catchup'`: how many missed occurrences are run at most, the latest ones (default:
   * no limit — a day asleep on a minute cron is 1440 fires). When the limit drops some, the trigger logs
   * ONE warning: how many, and the time of the oldest.
   */
  maxCatchup?: number;
  /**
   * What to do when this id is already scheduled with a DIFFERENT spec (the same spec again is always
   * a no-op — that is what makes calling this on every boot safe):
   * 'refuse'  (default) — throw, naming both specs; nothing is changed.
   * 'replace' — the stored trigger takes this spec: next time from it, attempts reset, and a fire
   *             counter that no run has used (so no run id is reused and replayed).
   * 'keep'    — leave the stored trigger as it is (0.9 did this for every re-registration, silently).
   */
  ifExists?: 'refuse' | 'replace' | 'keep';
}

export type Kind = 'at' | 'every' | 'cron';
export type MisfirePolicy = 'latest' | 'earliest' | 'none' | 'catchup';
const MISFIRE_POLICIES: readonly MisfirePolicy[] = ['latest', 'earliest', 'none', 'catchup'];
/** What a trigger does about missed occurrences when its caller named no policy. */
const DEFAULT_MISFIRE: MisfirePolicy = 'latest';
/** What 0.16 stored for a trigger — the policy the caller named or not, it could not tell which (see `misfireOf`). */
const LEGACY_MISFIRE = 'skip';
/**
 * What a fire whose workflow runs on after its lock was taken costs, for the warning `executionGrant` says
 * (@gnldev/durable `UnheededText`). No hold limit here: only `lease-lost`.
 */
const UNHEEDED: UnheededText = {
  body: 'the workflow',
  signal: "the runner's signal (WorkflowRunner opts.signal)",
  lost: "createGnl().runWorkflow stops at its next step boundary on it; work outside the workflow's recorded steps may be repeated by the poller that took the lock.",
};
interface TriggerDef {
  name: string;
  input: unknown;
  kind: Kind;
  value: number | string;
  maxAttempts: number;
  /**
   * Absent = the caller named none: the record says "default", never a value, so the default can change
   * without every stored trigger looking like a different spec. Read only through `misfireOf`.
   */
  misfire?: MisfirePolicy;
  /** Absent = no limit (and absent on every definition written before it existed). */
  maxCatchup?: number;
  resourceId?: string;
  orgId?: string;
  ownerKind?: 'staff';
  /** Canonical IANA zone for a cron; absent = UTC (and absent on every definition written before it existed). */
  tz?: string;
}

/**
 * THE ONE READING of a trigger's misfire policy: the stored value, or the CURRENT default when none was
 * named. A 0.16 record ('skip', stored whether the caller named a policy or not) is read as "none named":
 * the data is read up, the API has no such alias (`scheduleWorkflow` refuses 'skip'). `upgradeTriggers`
 * rewrites such records for good.
 */
function misfireOf(def: TriggerDef): MisfirePolicy {
  const stored: unknown = def.misfire;
  return stored === undefined || stored === LEGACY_MISFIRE ? DEFAULT_MISFIRE : def.misfire!;
}

/** Why a misfire value is not one a trigger can have, or `undefined`. */
function misfireProblem(value: unknown): string | undefined {
  return MISFIRE_POLICIES.includes(value as MisfirePolicy) ? undefined : `misfire must be 'latest', 'earliest', 'none' or 'catchup', got ${JSON.stringify(value)}`;
}

/** A definition as a spec reads: a 0.16 'skip' is "none named", the same as an absent misfire (see `misfireOf`). */
function asSpecified(def: TriggerDef): TriggerDef {
  if ((def.misfire as unknown) !== LEGACY_MISFIRE) return def;
  const { misfire: _m, ...rest } = def;
  return rest;
}

/** The owner fields a trigger records, from its spec. One owner per trigger. */
function triggerOwnerOf(spec: Pick<ScheduleSpec, 'caller' | 'resourceId' | 'orgId'>): { resourceId?: string; orgId?: string; ownerKind?: 'staff' } {
  const c = spec.caller;
  const cOrg = c === undefined || c.kind === 'unknown' ? undefined : c.orgId;
  const cRes = c?.kind === 'user' ? c.id : undefined;
  if (c !== undefined && ((spec.resourceId !== undefined && spec.resourceId !== cRes) || (spec.orgId !== undefined && cOrg !== undefined && spec.orgId !== cOrg))) {
    throw new TypeError('@gnldev/scheduler: a trigger was given both `caller` and a different `resourceId`/`orgId` — one owner per trigger.');
  }
  const resourceId = cRes ?? spec.resourceId;
  const orgId = cOrg ?? spec.orgId;
  return {
    ...(resourceId !== undefined ? { resourceId } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(c?.kind === 'staff' ? { ownerKind: 'staff' as const } : {}),
  };
}
interface TriggerState {
  /** When the poller next tries this trigger — the slot itself, or a retry/deferral time for it. */
  nextRunAt: number;
  /**
   * THE OCCURRENCE the next fire is for (`scheduledFor`), when it is not `nextRunAt`: frozen at the
   * fire's decision (`slotToFire`) and kept across its retries, suspensions and deferrals, which move
   * only `nextRunAt`. The next slot is computed from it, never from a retry time (that drifted the grid).
   * Absent = `nextRunAt` (every state written before it existed).
   */
  slot?: number;
  /**
   * Where the calendar goes on once the fire for `slot` has ended — frozen with `slot` (`slotToFire`),
   * since only the policy knows it: the occurrence after `slot` for 'latest' and 'catchup', the first one
   * after now for 'earliest' (the newer missed ones do not run). Absent = the occurrence after `slot`.
   */
  resumeAt?: number;
  attempts: number;
  fireCount: number;
  /**
   * THE ONE ANSWER to "does this trigger fire": only `'pending'` (and due) does. `'paused'` is kept and
   * waits for `resumeTrigger`; `'removed'` is gone (`unscheduleWorkflow`) and is read as absent by
   * everything but the fire counter.
   */
  status: 'pending' | 'done' | 'failed' | 'canceled' | 'paused' | 'removed';
  /**
   * The fingerprint of the definition this state was computed FOR (`argsHash` of it). A state
   * whose `of` names another definition is a half-written trigger, and a registration repairs it.
   * Absent on states written before 0.10 — those are trusted (see `stateBelongsTo`).
   */
  of?: string;
}

/**
 * 1.4: optional budget/quota hook — called BEFORE the trigger starts (before runner.runWorkflow is
 * CALLED). Throws on overage (typically `@gnldev/durable`'s `assertBudget` — `BudgetExceededError`);
 * `pollScheduler` does NOT RUN this trigger (skip + a warning line,
 * `out.skipped` increments), state is DEFERRED to retry after `retryMs` but `attempts` DOES NOT
 * increase (a budget overage isn't the workflow's fault → doesn't count toward maxAttempts, `status`
 * stays 'pending'). IF NOT GIVEN (default) behavior is UNCHANGED — no quota check (backward compat).
 * Typical host usage:
 *   budgetGuard: () => assertBudget(journal, { orgId, fallback })
 * Kept simple: the scheduler does NOT EMBED quota logic itself, the host injects it (same pattern as limits/guard).
 */
export type BudgetGuard = (ctx: {
  triggerId: string;
  workflowName: string;
  input: unknown;
  now: number;
  /** Whose trigger is firing — so one scheduler serving many organizations can charge the right one. */
  orgId?: string;
  resourceId?: string;
}) => Promise<unknown> | unknown;

/**
 * Why a trigger definition cannot fire, or `undefined` when it can — the ONE reading for a new spec
 * (`scheduleWorkflow`, before anything is written) and for a stored definition (the poller, and a
 * re-registration deciding whether the stored one may be replaced). A definition in the journal is
 * always one the poller can fire: 0.9.0 wrote the definition first and validated after, so a refused
 * cron left an orphan behind, and `every: 0` was accepted and fired on every poll.
 */
function definitionProblem(def: TriggerDef): string | undefined {
  if (typeof def.name !== 'string' || def.name === '') return `name must be the workflow's name (a non-empty string), got ${JSON.stringify(def.name)}`;
  if (def.kind === 'at') {
    if (typeof def.value !== 'number' || !Number.isFinite(def.value)) return `at must be a finite epoch-ms number, got ${String(def.value)}`;
  } else if (def.kind === 'every') {
    if (typeof def.value !== 'number' || !Number.isFinite(def.value) || def.value <= 0) {
      return `every must be a finite period in ms greater than 0, got ${String(def.value)} (0 or less fires on every poll)`;
    }
  } else if (def.kind === 'cron') {
    if (typeof def.value !== 'string') return `cron must be a 5-field string, got ${String(def.value)}`;
    // Whether the cron can EVER fire, never "within a year of now": the same spec must get the same
    // answer on every date, here and in the poller (see cronNeverFires).
    let never: string | undefined;
    try {
      never = cronNeverFires(def.value);
    } catch (e) {
      return `cron '${def.value}' is not valid: ${(e as Error).message}`;
    }
    if (never) return `cron '${def.value}' can never fire: ${never}`;
  } else {
    return `unknown kind ${JSON.stringify(def.kind)}`;
  }
  if (!Number.isInteger(def.maxAttempts) || def.maxAttempts < 1) return `maxAttempts must be an integer of at least 1, got ${String(def.maxAttempts)}`;
  const misfire = misfireOf(def);
  const badMisfire = misfireProblem(misfire);
  if (badMisfire !== undefined) return badMisfire;
  if (def.maxCatchup !== undefined) {
    if (misfire !== 'catchup') return `maxCatchup is only for misfire: 'catchup' (the other policies run one missed occurrence at most), got maxCatchup ${String(def.maxCatchup)} with misfire '${misfire}'`;
    if (def.maxCatchup !== Infinity && (!Number.isInteger(def.maxCatchup) || def.maxCatchup < 1)) return `maxCatchup must be an integer of at least 1, or Infinity, got ${String(def.maxCatchup)}`;
  }
  if (def.tz !== undefined) {
    if (def.kind !== 'cron') return `tz is only for cron (a time zone means nothing to ${def.kind === 'at' ? 'an instant' : 'a period'}), got tz ${JSON.stringify(def.tz)} with ${def.kind}`;
    if (canonicalTimeZone(def.tz) === undefined) return `tz ${JSON.stringify(def.tz)} is not a time zone this runtime knows (an IANA name, e.g. 'Europe/Berlin')`;
  }
  return undefined;
}

/** The definition a spec stands for — refused, before any write, when it could not fire. */
function definitionOf(spec: ScheduleSpec, id: string, owner: ReturnType<typeof triggerOwnerOf>): TriggerDef {
  const given = (['at', 'every', 'cron'] as const).filter((k) => spec[k] != null);
  if (given.length !== 1) {
    throw new Error(
      given.length === 0
        ? `@gnldev/scheduler: trigger '${id}' — one of at | every | cron is required.`
        : `@gnldev/scheduler: trigger '${id}' — give only one of at | every | cron (got ${given.join(' and ')}); a second one was silently ignored before.`,
    );
  }
  // A policy the caller names must be one a trigger can have. (Not left to definitionProblem, which
  // reads a stored 0.16 'skip' as "none named" and so would let a caller's 'skip' through.)
  const badMisfire = spec.misfire === undefined ? undefined : misfireProblem(spec.misfire);
  if (badMisfire !== undefined) throw new Error(`@gnldev/scheduler: trigger '${id}' — ${badMisfire}. Nothing was written.`);
  const kind: Kind = given[0]!;
  // The canonical spelling, so two spellings of one zone are one spec; an unknown zone is kept as given
  // and refused by definitionProblem below. Absent when not given, so a definition stored before `tz`
  // existed keeps its fingerprint.
  const tz = spec.tz === undefined ? undefined : (canonicalTimeZone(spec.tz) ?? spec.tz);
  const def: TriggerDef = {
    name: spec.name,
    input: spec.input,
    kind,
    value: spec[kind]!,
    maxAttempts: spec.maxAttempts ?? 5,
    ...(spec.misfire !== undefined ? { misfire: spec.misfire } : {}),
    ...(spec.maxCatchup !== undefined ? { maxCatchup: spec.maxCatchup } : {}),
    ...owner,
    ...(tz !== undefined ? { tz } : {}),
  };
  const problem = definitionProblem(def);
  if (problem) throw new Error(`@gnldev/scheduler: trigger '${id}' — ${problem}. Nothing was written.`);
  return def;
}

/**
 * Which parts of two definitions differ, by NAME. Never the stored values: the id may be a guess by a
 * caller who does not own the trigger (an ownerless id is shared), and the stored input is the owner's
 * data. Measured: printing both specs put another caller's trigger input into the refusal.
 */
function definitionDiff(storedDef: TriggerDef, given: TriggerDef): string {
  const stored = asSpecified(storedDef);
  const fields = (['name', 'input', 'maxAttempts', 'misfire', 'maxCatchup', 'resourceId', 'orgId', 'ownerKind', 'tz'] as const)
    .filter((k) => stableStringify(stored[k] ?? null) !== stableStringify(given[k] ?? null));
  const schedule = stored.kind !== given.kind ? `the schedule (${stored.kind} → ${given.kind})`
    : stableStringify(stored.value) !== stableStringify(given.value) ? `the ${given.kind} value` : undefined;
  return [...(schedule ? [schedule] : []), ...fields].join(', ');
}

/** A definition's first time from `now` — read from the DEFINITION, so a repair under 'keep' uses the stored schedule. */
function firstRunAt(def: TriggerDef, now: number): number {
  if (def.kind === 'at') return def.value as number;
  if (def.kind === 'every') return now + (def.value as number);
  return nextCronTime(def.value as string, now, def.tz);
}
/**
 * The schedule's occurrence right after `slot` — on the planned grid, whatever time it is now: poll
 * delay never accumulates as drift. Missed occurrences are the misfire policy's business (`slotToFire`),
 * never this function's.
 */
function slotAfter(def: TriggerDef, slot: number): number {
  if (def.kind === 'every') return slot + (def.value as number);
  return nextCronTime(def.value as string, slot, def.tz);
}

/**
 * What a due trigger does about the occurrences it missed: which one it fires for (`fire`, absent when
 * none runs), where the calendar goes on afterwards (`resume`), and what `maxCatchup` dropped.
 */
interface MisfirePlan {
  fire: number | undefined;
  resume: number;
  dropped?: { count: number; oldest: number };
}

/**
 * The occurrences due at `now` that are not among the `keep` latest: the first of the `keep` latest
 * (`start`), and how many came before it (`dropped`, counted from `slot`, the oldest not yet fired).
 */
function latestDue(def: TriggerDef, slot: number, now: number, keep: number): { start: number; dropped: number } {
  if (keep === Infinity) return { start: slot, dropped: 0 };
  if (def.kind === 'every') {
    const interval = def.value as number;
    const due = Math.floor((now - slot) / interval) + 1; // occurrences at or before now, from `slot`
    const dropped = Math.max(0, due - keep);
    return { start: slot + interval * dropped, dropped };
  }
  // Any other schedule (cron): no arithmetic for "n occurrences back", so the due ones are walked
  // forward with `slotAfter`, keeping the last `keep` (once per fire: the answer is frozen into the state).
  const window: number[] = [];
  let dropped = 0;
  for (let s = slot; s <= now; s = slotAfter(def, s)) {
    window.push(s);
    if (window.length > keep) { window.shift(); dropped++; }
  }
  return { start: window[0] ?? slot, dropped };
}

/**
 * THE MISFIRE POLICY, the one place it is read: given the oldest occurrence not yet fired (`slot`) and
 * the time now, which occurrence a due trigger fires for and where its calendar goes on. An occurrence
 * is missed when a later one is due too. An `at` trigger has one occurrence. The answer is frozen into
 * the state before the fire (see `dispatchDue`): a second poller with another clock fires the same
 * occurrence, not its own guess.
 */
function slotToFire(def: TriggerDef, slot: number, now: number): MisfirePlan {
  if (def.kind === 'at' || now < slot) return { fire: slot, resume: slot };
  const misfire = misfireOf(def);
  switch (misfire) {
    case 'earliest':
      return { fire: slot, resume: slotAfter(def, latestDue(def, slot, now, 1).start) };
    case 'none': {
      const latest = latestDue(def, slot, now, 1).start;
      return { fire: latest === slot ? slot : undefined, resume: slotAfter(def, latest) };
    }
    default: { // 'latest' keeps the one latest occurrence; 'catchup' all of them, or the `maxCatchup` latest
      const keep = misfire === 'latest' ? 1 : (def.maxCatchup ?? Infinity);
      const { start, dropped } = latestDue(def, slot, now, keep);
      return { fire: start, resume: slotAfter(def, start), ...(misfire === 'catchup' && dropped > 0 ? { dropped: { count: dropped, oldest: slot } } : {}) };
    }
  }
}
function backoff(attempts: number): number {
  return Math.min(1000 * 2 ** (attempts - 1), 60_000);
}

/** A trigger's row key (the store's): its organization, its person and the id the developer gave (`''`: none). */
function keyOf(owner: { resourceId?: string; orgId?: string }, id: string): StoreTriggerRef {
  return { orgId: owner.orgId ?? '', ownerKey: owner.resourceId ?? '', triggerId: id };
}

/** The id the scheduler speaks for a row's key (THE ID REBUILD RULE: `ownedName`, `''` read as absent). */
function idOfKey(k: StoreTriggerRef): string {
  return ownedName(k.triggerId, { ...(k.orgId !== '' ? { orgId: k.orgId } : {}), ...(k.ownerKey !== '' ? { resourceId: k.ownerKey } : {}) });
}

/** The store's definition columns of a validated definition. `maxCatchup: Infinity` is "no limit", the column absent. */
function storeDefinitionOf(def: TriggerDef): TriggerDefinition {
  const ownerKind = def.resourceId !== undefined ? 'user' as const : def.ownerKind === 'staff' ? 'staff' as const : 'unknown' as const;
  return {
    ownerKind, workflowName: def.name, input: def.input, kind: def.kind, maxAttempts: def.maxAttempts,
    ...(def.kind === 'at' ? { atMs: def.value as number } : def.kind === 'every' ? { everyMs: def.value as number } : { cronExpr: def.value as string, ...(def.tz !== undefined ? { tz: def.tz } : {}) }),
    ...(def.misfire !== undefined ? { misfire: def.misfire } : {}),
    ...(def.maxCatchup !== undefined && def.maxCatchup !== Infinity ? { maxCatchup: def.maxCatchup } : {}),
  };
}

/** A stored row's definition as the calendar reads it (`slotToFire`, `slotAfter`, `resumedRunAt`). */
function defOfRow(r: TriggerRow): TriggerDef {
  const d = r.definition;
  return {
    name: d.workflowName, input: d.input, kind: d.kind, value: d.kind === 'at' ? d.atMs! : d.kind === 'every' ? d.everyMs! : d.cronExpr!,
    maxAttempts: d.maxAttempts,
    ...(d.misfire !== undefined ? { misfire: d.misfire } : {}),
    ...(d.maxCatchup !== undefined ? { maxCatchup: d.maxCatchup } : {}),
    ...(r.ownerKey !== '' ? { resourceId: r.ownerKey } : {}),
    ...(r.orgId !== '' ? { orgId: r.orgId } : {}),
    ...(d.ownerKind === 'staff' ? { ownerKind: 'staff' as const } : {}),
    ...(d.tz !== undefined ? { tz: d.tz } : {}),
  };
}

/** The store's clock, read once (THE CLOCK, ruling S1): a journal on the store answers `now()`. */
async function storeNow(journal: Journal): Promise<number> {
  return journal.now ? journal.now() : Date.now();
}

/**
 * Schedules a workflow (at | every | cron). Returns the id. Idempotent: the same spec under the same id
 * again is a no-op. A DIFFERENT spec under an id already scheduled is refused unless `ifExists` says
 * otherwise (see `ScheduleSpec.ifExists`). The trigger is one row of the store ("register, replace,
 * re-register a trigger"): its definition and its state are written in one statement, so no crash leaves one
 * without the other.
 */
export async function scheduleWorkflow(journal: Journal, input: ScheduleSpec, now: number = Date.now()): Promise<string> {
  refuseUnknownNames('scheduleWorkflow', input, SCHEDULE_WORKFLOW_INPUT_NAMES);
  journal = rootJournal(journal, 'scheduleWorkflow');
  const owner = triggerOwnerOf(input);
  const spec: ScheduleSpec = { ...input, caller: undefined, resourceId: owner.resourceId, orgId: owner.orgId };
  // Checked when the trigger is set: found at fire time, a bad id is maxAttempts failures and a dead
  // trigger instead of one error to the caller.
  if (spec.orgId !== undefined) orgPrefix(spec.orgId);
  if (spec.resourceId !== undefined && (typeof spec.resourceId !== 'string' || spec.resourceId === '')) {
    throw new Error(`@gnldev/scheduler: invalid resourceId '${String(spec.resourceId)}' — must be a non-empty string, or omitted for a system trigger`);
  }
  // A name within its owner (`ownedName`): triggers of every organization share the store, and the id defaults to
  // the workflow's name, so the second user to schedule it would get the first one's trigger.
  const given = spec.id ?? spec.name;
  const id = ownedName(given, { resourceId: owner.resourceId, orgId: owner.orgId });
  // Validated BEFORE any write, so a refused spec leaves nothing behind.
  const def = definitionOf(spec, id, owner);
  const ifExists = spec.ifExists ?? 'refuse';
  if (ifExists !== 'refuse' && ifExists !== 'replace' && ifExists !== 'keep') {
    throw new Error(`@gnldev/scheduler: trigger '${id}' — ifExists must be 'refuse', 'replace' or 'keep', got ${JSON.stringify(ifExists)}. Nothing was written.`);
  }
  // An id whose fires no run could carry (`sched:tool:0` — `:tool` is where a run's tool records start) is refused
  // at scheduling, not deferred at every fire.
  // Asked of a trigger nobody has seen before, as today (its first fire's run is `sched:<id>:0`).
  const sched = schedulerOf(journal, 'scheduleWorkflow');
  const stored = await sched.readTrigger(keyOf(owner, given));
  if (stored === undefined) {
    await refuseRunIdThatCannotBeBorn(def.orgId !== undefined ? withOrg(journal, def.orgId) : journal, `sched:${id}:0`, composerMark(`sched:${id}:0`));
  }
  // THE STORED DEFINITION, read by the calendar the store does not have: one that cannot fire (only 0.9.0 could store one)
  // is replaced by a different spec whatever `ifExists` says, as in 0.18; one that can fire gives `keep` its own first time,
  // which a row failed by its record takes when `keep` repairs it (the stored schedule, not the one it was told to ignore).
  const storedDef = stored !== undefined && stored.status !== 'removed' ? defOfRow(stored) : undefined;
  const storedProblem = storedDef !== undefined ? definitionProblem(storedDef) : undefined;
  const a = await sched.registerTrigger({
    ...keyOf(owner, given), definition: storeDefinitionOf(def), firstRunAt: firstRunAt(def, now), ifExists,
    ...(storedProblem !== undefined ? { replaceInvalid: stored!.seen.definitionHash } : {}),
    ...(storedDef !== undefined && storedProblem === undefined && ifExists === 'keep' ? { storedFirstRunAt: firstRunAt(storedDef, now) } : {}),
  });
  if (a.outcome === 'inserted' && a.repairedFireCount !== undefined) {
    // LOUD, as 0.18's orphan repair: a trigger whose row was lost (a too-wide purge or retention rule) while its fires'
    // runs stayed is found again only here, and what deleted it will usually delete it again.
    console.warn(`[scheduler] orphaned trigger state repaired (trigger ${id}, workflow ${def.name}) — runs of earlier fires exist but the trigger itself was missing, so it was invisible to the poller and to listTriggers. It was written again: nextRunAt=${firstRunAt(def, now)}, attempts=0, fireCount=${a.repairedFireCount}. Find out what deleted it (a too-wide purge or a retention sweep is the usual cause) — this will happen again otherwise.`);
  } else if (a.outcome === 'repaired') {
    console.warn(`[scheduler] trigger ${id} repaired (workflow ${def.name}) — it was failed by its record (${stored?.lastError ?? 'it could not fire from what was stored'}); this scheduleWorkflow call set its time from the stored definition: status pending, attempts=0, fireCount=${a.fireCount}.`);
  } else if (a.outcome === 'replaced' && storedProblem !== undefined) {
    console.warn(`[scheduler] invalid trigger definition replaced (trigger ${id}, workflow ${def.name}) — the stored one could not fire (${storedProblem}); the definition from this scheduleWorkflow call was written in its place.`);
  } else if (a.outcome === 'replaced') {
    console.warn(`[scheduler] trigger ${id} replaced (ifExists: 'replace') — the definition from this scheduleWorkflow call was written in its place, attempts reset${a.canceledRun ? `; its fire's run ${a.canceledRun} was canceled` : ''}.`);
  } else if (a.outcome === 'missed') {
    console.warn(`[scheduler] trigger ${id}: its one-shot time ${new Date(def.value as number).toISOString()} is older than the smallest 'done' horizon ever swept with — it was written done and fires nothing.`);
  }
  return id;
}

export interface PollResult {
  /** Fires whose run completed. A canceled run is not counted here (see `canceled`). */
  fired: number;
  /** Triggers that did not finish this time and fire again: `retrying + waiting + runDeleted + missed`, each counted by its own name too. */
  rescheduled: number;
  /** Of `rescheduled`: the fire failed (its workflow threw) and is tried again; its attempt is spent. */
  retrying: number;
  /** Of `rescheduled`: the run waits (on a person, or on time) and is continued by a later fire; no attempt is spent. */
  waiting: number;
  /** Of `rescheduled`: the fire's run was deleted, so that occurrence is given up and the calendar goes on. */
  runDeleted: number;
  /** Of `rescheduled`: the occurrence was missed and the misfire policy fires nothing for it; the calendar goes on. */
  missed: number;
  failed: number;
  /**
   * Triggers that were NOT RUN and are NOT a failure — counted together because they mean the same thing to
   * a caller ("nothing happened, come back later"):
   *   - another poller holds this trigger's fire, or moved it first,
   *   - `budgetGuard` was given and threw on overage (logged),
   *   - the run is already in flight elsewhere (`TriggerInfo.deferrals` counts it),
   *   - the scheduler's own store refused, or this process released the fire (a drain).
   * None of them consume an attempt. Without a guard and without contention this stays 0.
   */
  skipped: number;
  /**
   * Fires that ended because their run was canceled (by `cancelWorkflowRun`, a run cancel, or before this fire entered
   * it): committed with the store's canceled ending, not counted in `fired`, no attempt spent. The calendar goes on
   * with the next occurrence; a one-shot ends `canceled`.
   */
  canceled: number;
}

/** A poll's counters before anything was decided. */
const noFires = (): PollResult => ({ fired: 0, rescheduled: 0, retrying: 0, waiting: 0, runDeleted: 0, missed: 0, failed: 0, skipped: 0, canceled: 0 });
/** THE ONE PLACE `rescheduled` grows, so it stays the sum of the four. */
function reschedule(out: PollResult, why: 'retrying' | 'waiting' | 'runDeleted' | 'missed'): void { out[why]++; out.rescheduled++; }

export interface PollOptions {
  /** Kept for compatibility of the options bag: a fire's hold is named by its own token, not by this name. */
  owner?: string;
  retryMs?: number;
  budgetGuard?: BudgetGuard;
  lockTtlMs?: number;
  runnerForOrg?: RunnerForOrg;
  /**
   * Accepted and checked. A trigger's next time is a typed column of its row, written only by the store, so a
   * stored time that is not a number no longer exists: neither policy has anything left to act on.
   */
  onInvalidTime?: InvalidTimePolicy;
  /**
   * How many fires run at once in this scheduler (default: no limit). A fire never holds up the decision about
   * another trigger: the poll decides, the fire runs beside it. When every slot is busy, the triggers
   * still due stay due — not skipped, not failed — and fire as soon as a slot frees. Two fires of ONE
   * trigger never overlap: its row is held for the length of the fire.
   */
  concurrency?: number;
}

/**
 * THE FIRES IN HAND of one scheduler in this process: at most `limit` at once, and never two of one
 * trigger. The poll is the only writer of `inFlight`; a fire removes itself when it ends.
 */
interface FireSlots {
  limit: number;
  inFlight: Set<string>;
  /**
   * THE TRIGGERS ITS OWN STORE REFUSES, in this process's memory only (never in the stored state): each is asked again
   * no sooner than `retryAt`, the gap doubling from `backoffMs` to 32 x `backoffMs` (the queue's empty-poll backoff).
   * What was SAID about it is kept apart (`said`), so the N-2 drop below resets the pacing only.
   * A fire that ends any other way removes its entry, and so does a poll that finds the trigger no longer due, or
   * finds that ANOTHER process fired it: the stored `fireCount` or `nextRunAt` differs from the one the refusal was
   * made on (a refusal writes nothing, so only another writer can move them).
   */
  refused: Map<string, { gapMs: number; retryAt: number; fireCount: number; nextRunAt: number }>;
  /**
   * WHAT THIS PROCESS SAID about a trigger its own store refuses, per trigger: a refusal is said once (`refuses`); a question
   * that cannot be answered is said again while it keeps failing, at most once a minute (`unknownAt`).
   */
  said: Map<string, { refuses: boolean; unknownAt: number }>;
  /** The first gap after a refusal: the scheduler's poll interval (0 for a one-shot `pollScheduler`, which keeps no memory across calls). */
  backoffMs: number;
  /** THE RECLAIM PASS under way in this scheduler (one at a time). */
  reclaiming?: Promise<void>;
  /** The store's liveness in this process, settled once per scheduler. */
  liveness?: Promise<ProcessLiveness | undefined>;
}

function fireSlots(concurrency: number | undefined, fn: string, backoffMs = 0): FireSlots {
  const limit = concurrency ?? Infinity;
  if (limit !== Infinity && (!Number.isInteger(limit) || limit < 1)) {
    throw new TypeError(`@gnldev/scheduler: ${fn} — concurrency must be a positive integer (or Infinity), got ${String(concurrency)}.`);
  }
  return { limit, inFlight: new Set(), refused: new Map(), said: new Map(), backoffMs };
}

/**
 * Fires triggers that are due and resolves when those fires have ended. A due trigger is one whose next time has
 * come by THE STORE'S CLOCK (`next_run_at <= STORE_NOW()`), and the misfire calendar is read on that clock too. `now`
 * is only the time handed to `budgetGuard` (omitted: the store's clock).
 *
 * Exactly-once per fire: the trigger's row is HELD for the fire (a token on the row, renewed every ttl/3 while the
 * workflow runs, `lockTtlMs`, default 60 s), its run is born once under `sched:<id>:<fireCount>`, and every write of
 * the fire's outcome is conditioned on the hold and on the state the fire read, so a late poller cannot write a
 * stale result back. A holder that stopped (its process gone, or its hold expired with no process named) is freed
 * by THE RECLAIM PASS at the start of a poll; a LIVE process that stopped renewing keeps its hold until it exits
 * (`gnl triggers release <id>` frees it).
 */
export async function pollScheduler(
  journal: Journal,
  runner: WorkflowRunner,
  now?: number,
  opts: PollOptions = {},
): Promise<PollResult> {
  refuseUnknownNames('pollScheduler', opts, POLL_SCHEDULER_OPTS_NAMES);
  journal = rootJournal(journal, 'pollScheduler');
  const out: PollResult = noFires();
  const fires = await dispatchDue(journal, runner, now, opts, fireSlots(opts.concurrency, 'pollScheduler'), out);
  // Every fire ends before the answer; a store error in one of them is the poll's error, as it was.
  const ended = await Promise.allSettled(fires);
  const failed = ended.find((e): e is PromiseRejectedResult => e.status === 'rejected');
  if (failed) throw failed.reason;
  return out;
}

/** One due read's size (the store's own bound): a full page is read again in the same poll. */
const DUE_PAGE = 100;

/**
 * The store's liveness in this process (`storeLiveness`), settled once per scheduler; a failed settle is asked again.
 * A store that answers for its own liveness is bound first (`bindOwnLiveness`, the one rule every primitive uses), so a
 * bare scheduler — nothing else in the process touched the store — names its process on its fire holds.
 */
function livenessOf(journal: Journal, slots: FireSlots): Promise<ProcessLiveness | undefined> {
  slots.liveness ??= bindOwnLiveness(journal).then(() => storeLiveness(journal));
  slots.liveness.catch(() => { slots.liveness = undefined; });
  return slots.liveness;
}

/**
 * THE RECLAIM PASS (the store's "release a fire hold" by the pass): the holds of a process the liveness judges dead,
 * and the expired holds that name no process, freed; a crash re-entry waits its backoff. An expired hold of a LIVE
 * process is kept (F10). One at a time per scheduler; a pass that fails is said and does not stop the poll.
 */
function reclaimHolds(sched: SchedulerStoreOps, slots: FireSlots, judging: ProcessLiveness | undefined): Promise<void> {
  slots.reclaiming ??= sched.reclaimFires({ ...(judging ? { isDead: async (p: string) => (await judgeAlive(judging, p)) === false } : {}) })
    .then(() => undefined, (err: unknown) => { console.warn('[scheduler] the reclaim pass failed (asked again at the next poll):', err); })
    .finally(() => { slots.reclaiming = undefined; });
  return slots.reclaiming;
}

/**
 * THE DECISION: which due triggers fire now, each under its hold and with its occurrence frozen — and nothing else.
 * A fire is started, not awaited: the returned promises are the fires, each held (`holdWhile`) from its hold to its
 * end, so a drain still waits for every one of them.
 */
async function dispatchDue(
  journal: Journal,
  runner: WorkflowRunner,
  given: number | undefined,
  opts: PollOptions,
  slots: FireSlots,
  out: PollResult,
): Promise<Promise<void>[]> {
  const sched = schedulerOf(journal, 'pollScheduler');
  const retryMs = opts.retryMs ?? 30_000;
  const lockTtlMs = opts.lockTtlMs ?? 60_000;
  invalidTimePolicy(opts.onInvalidTime, 'pollScheduler');
  const fires: Promise<void>[] = [];
  const live = await livenessOf(journal, slots);
  // A liveness that can judge other processes names this one on its holds (not the in-memory one, which knows only its own ids).
  const judging = live && !live.processOnly ? live : undefined;
  await reclaimHolds(sched, slots, judging);
  // THE CLOCK (ruling S1): the due read is judged on the store's clock, so the calendar is read on it too. A `now` given
  // by the caller is not used to decide anything here: behind the store, a due trigger's calendar would read "not yet"
  // and fire the same future slot on every poll; ahead of it, a misfire policy would freeze an occurrence that has not
  // come yet. It is the time handed to `budgetGuard`.
  const now = await storeNow(journal);
  const guardNow = given ?? now;

  /**
   * A REFUSAL BY THE SCHEDULER'S OWN STORE (its gate refuses, or the question cannot be answered): nothing is spent, the
   * trigger is asked again after its doubling gap (`slots.refused`). A refusal says `refusesWhy` once per period; an
   * unanswerable question names the first line of the error that made it fail, at most once a minute, and not `gnl upgrade`.
   */
  const noteRefused = (id: string, row: TriggerRow, answer: { answer: 'refuses' } | { answer: 'unknown'; error: unknown }, refusesWhy: string): void => {
    const before = slots.refused.get(id);
    const gapMs = before === undefined ? slots.backoffMs : Math.min(before.gapMs * 2, slots.backoffMs * 32);
    slots.refused.set(id, { gapMs, retryAt: now + gapMs, fireCount: row.fireCount, nextRunAt: row.nextRunAtMs });
    let said = slots.said.get(id);
    if (said === undefined) { said = { refuses: false, unknownAt: 0 }; slots.said.set(id, said); }
    if (answer.answer === 'refuses') {
      if (!said.refuses) { said.refuses = true; console.warn(`[scheduler] trigger ${id}: ${refusesWhy}`); }
    } else if (said.unknownAt === 0 || now - said.unknownAt >= 60_000 || now < said.unknownAt) {
      said.unknownAt = now;
      console.warn(`[scheduler] trigger ${id}: ${gateUnanswered(answer.error)}`);
    }
  };

  // THE DUE READ: free rows only (a held row is another fire's), oldest due occurrence first — when the slots are
  // fewer than the due triggers, the one that has waited longest takes the next free slot.
  // THE PAGES (0.18 fired every due trigger in one poll): the store reads at most DUE_PAGE due rows at a time, so the poll
  // reads again while a page came back full and held something new — a held row is no longer free, so the next page is
  // the rest. Rows seen in an earlier page of this poll (refused, in hand, moved first) are not decided twice.
  const seenIds = new Set<string>();
  for (let more = true; more;) {
    const page = (await sched.dueTriggers({ limit: DUE_PAGE })).sort((x, y) => x.nextRunAtMs - y.nextRunAtMs);
    const rows = page.filter((r) => !seenIds.has(idOfKey(r)));
    more = page.length === DUE_PAGE && rows.length > 0;
    const due: TriggerRow[] = [];
    for (const row of rows) {
      const id = idOfKey(row);
      seenIds.add(id);
      // ANOTHER PROCESS FIRED IT: a refusal writes nothing, so a stored counter or next time that moved since this process's
      // refusal was written by another poller. Its refusal period is over here.
      const ownRefusal = slots.refused.get(id);
      if (ownRefusal !== undefined && (ownRefusal.fireCount !== row.fireCount || ownRefusal.nextRunAt !== row.nextRunAtMs)) slots.refused.delete(id);
      // Its fire is in hand here: the row is held until that fire ends.
      if (slots.inFlight.has(id)) continue;
      // Refused by its own store a moment ago: not asked again before its backoff has passed (a clock set back ends the wait).
      const refusal = slots.refused.get(id);
      if (refusal !== undefined && now < refusal.retryAt && now >= refusal.retryAt - refusal.gapMs) continue;
      due.push(row);
    }

    for (const row of due) {
      // GRACEFUL DRAIN (@gnldev/durable drainProcess): a process shutting down fires nothing new. The
      // trigger stays due; a process that is not leaving fires it.
      if (isDraining()) { more = false; break; }
      // Every slot busy: the triggers still due stay due, untouched, for the next poll.
      if (slots.inFlight.size >= slots.limit) { more = false; break; }
      const id = idOfKey(row);
      const ref: StoreTriggerRef = { orgId: row.orgId, ownerKey: row.ownerKey, triggerId: row.triggerId };
      const def = defOfRow(row);
      // CAN IT FIRE, asked before "is it time" (as 0.18): a stored definition the calendar cannot read (only 0.9.0 could
      // store one, carried by the upgrade) is failed BY ITS RECORD with the reason and the way out, and not fired.
      const problem = definitionProblem(def);
      if (problem !== undefined) {
        if (await sched.failTrigger({ ref, seen: row.seen, error: invalidDefinitionError(problem) })) {
          console.warn(`[scheduler] trigger ${id} has an invalid definition (${problem}) — marked failed, not fired.`);
          out.failed++;
        }
        continue;
      }
      // THE MISFIRE POLICY, read once per occurrence (`slotToFire`) and frozen with the hold; a slot already frozen (a
      // born run, a drain, a retry) is kept as it is: every later attempt of this run id is told the same occurrence.
      const plan = row.slotMs === null ? slotToFire(def, row.nextRunAtMs, now) : undefined;
      if (plan !== undefined && plan.fire === undefined) {
        // Nothing runs: the calendar goes on (one statement conditioned on the state read).
        if (await sched.calendarGoesOn({ ref, seen: row.seen, resumeAt: plan.resume })) reschedule(out, 'missed');
        continue;
      }
      // A NEW OCCURRENCE IS FROZEN ONLY WHILE ITS STORE SERVES: a store that is not upgraded refused this poll's first read
      // (`StoreFormatError`), so nothing reaches here and nothing is written to the trigger.
      // THE HOLD, which also freezes the occurrence: one statement conditioned on the state this poll read. Another
      // poller that held it, or moved the state, first wins; this one goes on to the next trigger.
      const hold = await sched.holdFire({
        ref, seen: row.seen, slotAt: plan?.fire ?? row.slotMs!, resumeAt: plan === undefined ? row.resumeAtMs : def.kind === 'at' ? null : plan.resume,
        ttlMs: lockTtlMs, ...(judging ? { processId: judging.id } : {}),
      });
      if (!hold) {
        out.skipped++;
        continue;
      }
      if (plan?.dropped) {
        console.warn(`[scheduler] trigger ${id}: ${plan.dropped.count} missed occurrence(s) were not run because of maxCatchup ${def.maxCatchup} — the oldest was ${new Date(plan.dropped.oldest).toISOString()}.`);
      }
      // THE FIRE IN HAND, from its hold to its end (@gnldev/durable `holdWhile`): a drain waits for it, and `gnl pending`
      // lists it. The workflow runs as part of it — a drain from inside the fire does not wait for itself (R2-7).
      slots.inFlight.add(id);
      fires.push(holdWhile(() => fireHeld(id, ref, def, hold.token, hold.runId), {
        journal, name: hold.runId, what: `trigger '${id}' is firing`, ...(def.orgId !== undefined ? { scope: def.orgId } : {}),
      }).finally(() => slots.inFlight.delete(id)));
    }
  }
  // A refusal period of a trigger no longer due (removed, paused, done, failed, fired elsewhere) ends here.
  for (const id of slots.refused.keys()) if (!seenIds.has(id) && !slots.inFlight.has(id)) slots.refused.delete(id);
  for (const id of slots.said.keys()) if (!seenIds.has(id) && !slots.inFlight.has(id)) slots.said.delete(id);
  return fires;

  /** One fire this poller holds: its birth (or continuation), its entry, the workflow, and its commit. */
  async function fireHeld(id: string, ref: StoreTriggerRef, def: TriggerDef, token: string, heldRunId: string): Promise<void> {
    // Whether the fire ended refused by the scheduler's own store (its backoff entry then stays; any other ending removes it).
    let refusedByOwnStore = false;
    // Whether the fire ended RELEASED (refused by its own store, drained, liveness unavailable): nothing fired.
    let released = false;
    // Whether the hold is no longer this poller's (committed, released, or lost): else it is released on the way out.
    let ended = false;
    // THE RIGHT TO THE FIRE (@gnldev/durable executionGrant): a renewal that answers false (the hold was freed or taken)
    // or throws three times in a row revokes it as `lease-lost`, and the workflow is told through the runner's `signal`.
    const grant = executionGrant(`[scheduler] trigger ${id}, run ${heldRunId}`, { unheededAfterMs: lockTtlMs, unheeded: UNHEEDED });
    grant.keep(() => sched.renewFire({ ref, token, ttlMs: lockTtlMs }), {
      everyMs: lockTtlMs / 3,
      onTransient: (err) => console.warn(`[scheduler] renew transient error (trigger ${id}), the next tick will retry:`, err),
    });
    const commit = async (seen: TriggerSeen, outcome: FireOutcome, what: string): Promise<CommitFireAnswer> => {
      const a = await sched.commitFire({ ref, token, seen, outcome });
      if (a.kind !== 'moved') ended = true;
      if (a.kind === 'lost') console.warn(`[scheduler] stale state write rejected (trigger ${id}, ${what}) — the hold or the trigger moved (another poller, a remove, a replace); this poller's result is DISCARDED.`);
      return a;
    };
    /** A committed fire that did not complete: the trigger ended `failed` (its attempts ran out, a one-shot's run deleted), or it fires again. */
    const countRetry = (a: CommitFireAnswer, why: 'retrying' | 'runDeleted'): void => {
      if (a.kind !== 'committed') return;
      if (a.status === 'failed') out.failed++;
      else reschedule(out, why);
    };
    try {
      // The occurrence as frozen by the hold, read back with the exact state the birth is conditioned on.
      const held = await sched.readTrigger({ orgId: ref.orgId, ownerKey: ref.ownerKey, triggerId: ref.triggerId });
      if (!held || held.fireToken !== token || held.slotMs === null) return;
      const slot = held.slotMs;
      // THE FIRE'S BIRTH: the run `sched:<id>:<fireCount>` born now for the trigger's owner (`runs` with the owner's
      // hold, `trigger_fires` with its occurrence), or the born slot continued; an id an older life used is skipped.
      const b = await sched.birthFire({ ref, token, seen: held.seen, ttlMs: lockTtlMs });
      if (b.kind === 'lost') { ended = true; return; }
      if (b.kind === 'skip-bound') {
        ended = true;
        out.skipped++;
        console.warn(`[scheduler] trigger ${id}: the fire ids up to ${b.fireCount} were used by earlier runs; the next poll goes on from there.`);
        return;
      }
      if (b.kind === 'refused') {
        // The owner is being erased or purged: the occurrence counts as missed, the hold is cleared (S9).
        ended = true;
        out.skipped++;
        console.warn(`[scheduler] trigger ${id}: fire '${heldRunId}' was not born - ${b.reason}`);
        return;
      }
      let seen = b.seen;
      const runId = b.runId;
      if (b.kind === 'continued' && b.decision !== 'enter') {
        // THE CONTINUATION'S DECISION: an ended run is committed without running it again.
        if (b.decision === 'commit-retry') {
          const a = await commit(seen, { kind: 'retry', error: "the fire's run failed", backoffMs: backoff(seen.attempts + 1), entered: false }, 'retry');
          if (a.kind !== 'moved') { countRetry(a, 'retrying'); return; }
          // `moved`: a person resumed the run in between; it is entered again below.
        } else {
          const outcome: FireOutcome = b.decision === 'commit-completed' ? { kind: 'completed' } : b.decision === 'commit-canceled' ? { kind: 'canceled' } : { kind: 'run-deleted' };
          const a = await commit(seen, outcome, outcome.kind);
          if (a.kind === 'committed') { if (outcome.kind === 'completed') out.fired++; else if (outcome.kind === 'canceled') out.canceled++; else countRetry(a, 'runDeleted'); }
          return;
        }
      }
      // THE ATTEMPT IS COUNTED AT THE ENTRY: a fire entered more than `maxAttempts` times is given up (its calendar goes on; a one-shot ends `failed`).
      const e = await sched.countEntry({ ref, token, seen, attemptEpoch: b.kind === 'born' ? b.attemptEpoch : (b.attemptEpoch ?? 0) });
      if (e.kind === 'lost') { ended = true; return; }
      if (e.kind === 'limit') {
        const a = await commit(seen, { kind: 'give-up' }, 'give-up');
        if (a.kind === 'committed') {
          if (a.as === 'completed') out.fired++;
          else if (a.as === 'retry') countRetry(a, 'retrying');
          else if (a.as === 'canceled') out.canceled++;
          else {
            out.failed++;
            console.warn(`[scheduler] trigger ${id}: fire '${runId}' was given up after ${def.maxAttempts} entries (its process stopped during the fire); ${goesOn(a)}.`);
          }
        }
        return;
      }
      seen = e.seen;

      // 1.4: optional budget/quota hook — checked before runner.runWorkflow is CALLED. No attempt is spent.
      if (opts.budgetGuard) {
        try {
          await opts.budgetGuard({
            triggerId: id, workflowName: def.name, input: def.input, now: guardNow,
            ...(def.orgId !== undefined ? { orgId: def.orgId } : {}),
            ...(def.resourceId !== undefined ? { resourceId: def.resourceId } : {}),
          });
        } catch (err) {
          const a = await commit(seen, { kind: 'budget-skip', at: { plusMs: retryMs } }, 'budget-skip');
          if (a.kind === 'committed') {
            out.skipped++;
            console.warn(`[scheduler] trigger ${id}: fire '${runId}' was not run - the budget guard refused it (${String((err as Error)?.message ?? err).split('\n')[0]}); asked again in ${retryMs} ms, no attempt spent.`);
          }
          return;
        }
      }
      let result: { suspended?: boolean; canceled?: boolean; output?: unknown };
      try {
        // Inside this try on purpose: a trigger whose organization cannot be reached fails like any other fire —
        // counted and retried — instead of running where it does not belong.
        const target = def.orgId === undefined ? runner : opts.runnerForOrg?.(def.orgId);
        if (!target) {
          throw new Error(
            `@gnldev/scheduler: trigger '${id}' belongs to organization '${def.orgId}', and this scheduler has no runnerForOrg — ` +
            `it was NOT run on the organization-less runner, where that organization could not see it. Pass runnerForOrg to createScheduler/pollScheduler.`,
          );
        }
        // The fire runs AS the trigger's recorded owner (ADR-0002): the caller was decided by the birth, from the
        // trigger's row. The run exists (the birth wrote it); the runner continues it, whatever it is.
        const caller = b.caller;
        await claimRunOwner((def.orgId !== undefined ? withOrg(journal, def.orgId) : journal) as never, runId, caller, composerMark(runId));
        result = await target.runWorkflow(def.name, def.input, { runId, caller, scheduledFor: slot, signal: grant.signal });
      } catch (err) {
        // WHETHER IT COUNTS (@gnldev/durable `attemptEndOf` — the one answer the queue gives too). Only when it
        // answers 'attempt' is the upgrade question asked: a store that is not upgraded is released only when the
        // scheduler's OWN store is the one that refused (ruling S2: its format check is asked); a QUESTION that fails spends
        // nothing. When the own store serves, the refusal came from another store the workflow wrote to: an ordinary failed fire.
        let end = attemptEndOf(err, runId);
        const own = end === 'attempt' && isStoreUpgradeRefusal(err) ? await ownStoreFormatOf(journal, 'pollScheduler') : undefined;
        const refusal: false | { answer: 'refuses' } | { answer: 'unknown'; error: unknown } = own === undefined || own.answer === 'serves' ? false : own;
        const refusesWhy = `fire '${runId}' was not run - its store is not upgraded; it waits for \`gnl upgrade\` (nothing was written to the trigger).`;
        if (refusal !== false) end = 'released';
        // The fire's run waits on a person's answer to a call's OUTCOME question: as a run suspended on an approval —
        // the trigger keeps its schedule and its attempts, and the same run id is fired again.
        if (end === 'waits') {
          if ((await commit(seen, { kind: 'suspended', at: { plusMs: retryMs } }, 'suspended')).kind === 'committed') reschedule(out, 'waiting');
          return;
        }
        // RELEASED, not failed: this process drains ("another process continues it"), cannot judge other processes
        // right now, or its own store refused. The entry is given back; the frozen slot and the run id are kept.
        if (end === 'released') {
          released = true;
          if (refusal !== false) {
            refusedByOwnStore = true;
            noteRefused(id, held, refusal, refusesWhy);
          }
          await sched.releaseFire({ ref, token, entered: seen.fireEntries });
          ended = true;
          out.skipped++;
          return;
        }
        // ITS RUN WAS DELETED (erased, or its id swept): no fire can run it again under this id — the fire ends as one
        // whose run was deleted, and the calendar goes on (a one-shot ends `failed`).
        if (end === 'erased' || end === 'swept') {
          const a = await commit(seen, { kind: 'run-deleted' }, 'run-deleted');
          if (a.kind === 'committed') {
            countRetry(a, 'runDeleted');
            console.warn(`[scheduler] trigger ${id}: fire '${runId}' cannot run - its run was ${end === 'erased' ? 'erased' : 'swept'}; ${goesOn(a)}.`);
          }
          return;
        }
        // ITS RUN WAS CANCELED, before this call or while it ran: the fire ends canceled, no attempt is spent, and the
        // calendar goes on (as for a runner that answers `canceled`).
        if (end === 'canceled') {
          if ((await commit(seen, { kind: 'canceled' }, 'canceled')).kind === 'committed') out.canceled++;
          return;
        }
        // DEFERRAL, not attempt: the run is already in flight elsewhere. No attempt is spent; the deferral is counted
        // on the trigger (`TriggerInfo.deferrals`, a lifetime total).
        if (end === 'deferred') {
          if ((await commit(seen, { kind: 'busy-skip', at: { plusMs: retryMs } }, 'run-busy-skip')).kind === 'committed') out.skipped++;
          return;
        }
        countRetry(await commit(seen, { kind: 'retry', error: errorTextOf(err), backoffMs: backoff(seen.attempts + 1), entered: true }, 'retry'), 'retrying');
        return;
      }
      if (result.canceled) {
        // The run was canceled (no step ran after the cancel): the fire ends with the store's canceled ending, not as a
        // completed one, and the calendar goes on.
        if ((await commit(seen, { kind: 'canceled' }, 'canceled')).kind === 'committed') out.canceled++;
      } else if (result.suspended) {
        // workflow suspended → the same runId is continued later (fireCount unchanged).
        if ((await commit(seen, { kind: 'suspended', at: { plusMs: retryMs } }, 'suspended')).kind === 'committed') reschedule(out, 'waiting');
      } else if ((await commit(seen, { kind: 'completed' }, 'done')).kind === 'committed') {
        out.fired++;
      }
    } finally {
      // Served again (or ended any other way): the refusal period is over, and a later refusal is said again.
      if (!refusedByOwnStore) slots.refused.delete(id);
      // Its store answered (any ending but released): what this process said about it ends.
      if (!released) slots.said.delete(id);
      // Before the hold is given back: a renewal that survives the fire would find nothing to renew, but it must not run on.
      await grant.dispose();
      if (!ended) await sched.releaseFire({ ref, token }).catch(() => undefined);
    }
  }
}

/**
 * What is said, and shown, when the scheduler's own store cannot be asked whether it is upgraded (its mark cannot be read):
 * the first line of the error that made the question fail, never `gnl upgrade` (nothing is known about the upgrade).
 */
function gateUnanswered(error: unknown): string {
  const why = String((error as Error)?.message ?? error).split('\n')[0]!.trim();
  return `its store could not be asked whether it is upgraded: ${why} - nothing was fired or spent; it is asked again later.`;
}

/** What a trigger does after a fire that did not complete, as its commit answered: a one-shot ended with it. */
const goesOn = (a: { status: string }): string => (a.status === 'failed' ? 'the trigger ended failed' : 'the trigger goes on with its next occurrence');

/** The reason, with the way out, for a stored definition that cannot fire. */
function invalidDefinitionError(problem: string): string {
  return `the trigger definition cannot fire: ${problem}. Call scheduleWorkflow again with a valid spec for this id; it replaces the stored definition.`;
}

/** What the poller does with a valid trigger whose stored next time is not a number (no case left: see `PollOptions.onInvalidTime`). */
export type InvalidTimePolicy = 'fail' | 'repair';

function invalidTimePolicy(v: unknown, fn: string): InvalidTimePolicy {
  if (v === undefined) return 'fail';
  if (v === 'fail' || v === 'repair') return v;
  throw new TypeError(`@gnldev/scheduler: ${fn} — onInvalidTime must be 'fail' or 'repair', got ${JSON.stringify(v)}.`);
}

/** Introspection view of a single trigger (for the Studio Scheduler view). */
export interface TriggerInfo {
  id: string;
  name: string;
  kind: Kind;
  /** kind='at' → absolute time (epoch ms); kind='every' → period (ms); kind='cron' → 5-field cron expression. */
  value: number | string;
  input?: unknown;
  /** Next (planned) fire time, epoch ms — if in the past, the trigger is due/overdue. */
  nextRunAt: number;
  attempts: number;
  maxAttempts: number;
  fireCount: number;
  /**
   * `'paused'`: kept, not fired, until `resumeTrigger`. A removed trigger is not listed at all. A one-shot (`at`) ends as its
   * fire ended: `'done'` (its run completed), `'canceled'` (its run was canceled) or `'failed'` (its attempts ran out, it was
   * given up, or its run was deleted), the last two with the reason in `lastError`.
   */
  status: 'pending' | 'done' | 'failed' | 'canceled' | 'paused';
  misfire: MisfirePolicy;
  /** The IANA zone a cron is read in; absent = UTC. */
  tz?: string;
  /** The end user this trigger works for (absent: the system's). */
  resourceId?: string;
  /** The organization this trigger works in. */
  orgId?: string;
  /** Why the trigger ended, when its status is 'failed' or 'canceled'. `lastErrorAt` is on the store's clock. */
  lastError?: string;
  lastErrorAt?: number;
  /**
   * How many times this trigger was DEFERRED because the run was already in flight elsewhere (lifetime total).
   * Absent when it has never happened.
   *
   * On this list a deferred trigger is otherwise indistinguishable from a healthy one — 'pending',
   * with a nextRunAt in the near future, forever. Compare it against `fireCount`: a number that keeps
   * climbing while fireCount does not is a trigger that is being refused, not one that is waiting.
   */
  deferrals?: number;
  lastDeferralAt?: number;
}

/**
 * READ-ONLY trigger listing from the store, WITHOUT needing a scheduler INSTANCE or a runner (for Studio
 * introspection): every trigger row not removed, fleet-wide. Does NOT change any state, does not hold a fire,
 * does not run a workflow. Sorted by id (stable list order).
 */
export async function listTriggers(journal: Journal): Promise<TriggerInfo[]> {
  journal = rootJournal(journal, 'listTriggers');
  return (await schedulerOf(journal, 'listTriggers').listTriggers()) as TriggerInfo[];
}

/** What `upgradeTriggers` did (or, with `dryRun`, would do). */
export interface UpgradeTriggersResult {
  dryRun: boolean;
  /** The ids of the triggers whose stored `misfire: 'skip'` was (would be) rewritten to "the default". */
  migrated: string[];
}

/**
 * B18 (plan A15, "upgrade a trigger", D:6206): the scheduler's part of the upgrade from 0.18, the step
 * `legacy-triggers`, on the database the store is configured on: each 0.18 trigger (definition, state, failure and
 * deferral records) into the store's `triggers` row, its fires into `trigger_fires`, a fire in flight's run held. A
 * trigger 0.16 stored as `misfire: 'skip'` is carried as "none named" (the default, `'latest'`): those ids are the
 * answer, as before. `dryRun` reads the 0.18 records and writes nothing. Takes the ROOT journal (an organization's
 * journal or a person's view is refused). A store with nothing to upgrade answers none.
 */
export async function upgradeTriggers(journal: Journal, opts: { dryRun?: boolean } = {}): Promise<UpgradeTriggersResult> {
  refuseUnknownNames('upgradeTriggers', opts, UPGRADE_TRIGGERS_OPTS_NAMES);
  journal = rootJournal(journal, 'upgradeTriggers');
  const dryRun = opts.dryRun === true;
  const migrated = await upgradeTriggersOf(journal, 'upgradeTriggers', { dryRun, slotAfterCron: nextCronTime });
  return { dryRun, migrated };
}

/** Hands the upgrade today's cron grid (a cron fire in flight with no frozen next occurrence): read by `@gnldev/durable`'s upgrade. */
const UPGRADE_OPTIONS: unique symbol = Symbol.for('gnl.upgradeOptions') as never;

/**
 * The scheduler's step of the upgrade from 0.18, `legacy-triggers` ("upgrade a trigger"):
 * `registerUpgradeSteps(storage, [schedulerUpgrade])`. The store's upgrade runs it in its place, with today's cron
 * grid this step hands it; pending/plan/run only report and run it.
 */
export const schedulerUpgrade: UpgradeStepFactory = (storage) => {
  const name = 'legacy-triggers';
  const rowOf = async (o: { dryRun?: boolean; only?: string[] }) => (await storage.upgrade!(o)).steps.find((s) => s.name === name);
  const step: UpgradeStep & { [UPGRADE_OPTIONS]: object } = {
    name,
    description: "moves the scheduler's triggers and their fires into the store's tables (a trigger 0.16 stored as 'skip' follows the default)",
    pending: async () => (await rowOf({ dryRun: true }))?.pending === true,
    plan: async () => ({ triggers: (await upgradeTriggers(toJournal(storage), { dryRun: true })).migrated }),
    run: async () => (await rowOf({ only: [name] }))?.detail ?? {},
    [UPGRADE_OPTIONS]: { slotAfterCron: nextCronTime },
  };
  return step;
};

// ─── Remove, pause, resume ─────────────────────────────────────────────────────────────────────

/**
 * Names a scheduled trigger the way `scheduleWorkflow` named it: the `id` you gave (or the workflow
 * name, if you gave none), within its owner — pass the same `caller` / `resourceId` / `orgId`.
 */
export interface TriggerRef {
  id: string;
  caller?: Caller;
  resourceId?: string;
  orgId?: string;
}

/** The store's key of a developer's trigger reference, checked as `scheduleWorkflow` checks it. */
function refKey(fn: string, ref: TriggerRef): { id: string; key: StoreTriggerRef } {
  if (typeof ref?.id !== 'string' || ref.id === '') {
    throw new TypeError(`@gnldev/scheduler: ${fn} needs the trigger's id (a non-empty string) — the one scheduleWorkflow was given, or the workflow name.`);
  }
  const owner = triggerOwnerOf(ref);
  if (owner.orgId !== undefined) orgPrefix(owner.orgId);
  return { id: ownedName(ref.id, { resourceId: owner.resourceId, orgId: owner.orgId }), key: keyOf(owner, ref.id) };
}

/**
 * Removes a trigger: it never fires again and `listTriggers` no longer shows it. Returns `true` when it
 * was removed by this call, `false` when there was nothing to remove (no such trigger, or already removed).
 *
 * A fire whose run was born is canceled with the removal (the run's cancel is the store's, in the same
 * transaction); a fire in flight cannot write its result back, so a late fire cannot bring the trigger back.
 *
 * The row stays as a tombstone (`removed`): calling `scheduleWorkflow` for the id again is a new trigger
 * (any spec), with run ids the removed one never used. If your boot code registers the trigger, remove that
 * registration too, or the next boot schedules it again. `triggerEraser` deletes a person's rows with the
 * rest of their triggers.
 */
export async function unscheduleWorkflow(journal: Journal, ref: TriggerRef): Promise<boolean> {
  journal = rootJournal(journal, 'unscheduleWorkflow');
  const { key } = refKey('unscheduleWorkflow', ref);
  return (await schedulerOf(journal, 'unscheduleWorkflow').removeTrigger(key)).removed;
}

/**
 * Stops a trigger from firing until `resumeTrigger`, keeping its schedule, counter and attempts.
 * Returns `true` when the trigger is paused (also when it already was), `false` when there is nothing
 * to pause: no such trigger, or one that is removed, `done` or `failed`.
 *
 * Re-registering the same spec on boot does not lift a pause, and neither does `ifExists: 'replace'`.
 * A fire whose run was born finishes and is recorded under the pause (its counter advances, the
 * trigger stays paused), so resuming never runs that occurrence a second time.
 */
export async function pauseTrigger(journal: Journal, ref: TriggerRef): Promise<boolean> {
  journal = rootJournal(journal, 'pauseTrigger');
  const { key } = refKey('pauseTrigger', ref);
  return schedulerOf(journal, 'pauseTrigger').pauseTrigger(key);
}

/**
 * Lets a paused trigger fire again. Returns `true` when it is pending (also when it was not paused),
 * `false` when there is nothing to resume: no such trigger, or one that is removed, `done` or `failed`.
 *
 * NO CATCH-UP. The occurrences that fell inside the pause are not run, whatever `misfire` says: the
 * pause was the decision not to run them, and `misfire` is for occurrences missed because no poller
 * ran. The next fire is the schedule's first slot after `now` — on the same grid for `every`, the next
 * match for `cron`. A one-shot (`at`) whose time passed during the pause fires once, right away:
 * skipping its only occurrence would be deleting it.
 */
export async function resumeTrigger(journal: Journal, ref: TriggerRef, now: number = Date.now()): Promise<boolean> {
  journal = rootJournal(journal, 'resumeTrigger');
  const { id, key } = refKey('resumeTrigger', ref);
  const sched = schedulerOf(journal, 'resumeTrigger');
  // A fire committed under the pause moves `next_run_at`: the resume is decided again on the row as it is now.
  for (let tries = 0; tries < 8; tries++) {
    const row = await sched.readTrigger(key);
    if (!row) return false;
    if (row.status === 'pending') return true;
    if (row.status !== 'paused') return false;
    const a = await sched.resumeTrigger({ ...key, seen: row.seen, resumedAt: resumedRunAt(defOfRow(row), row.nextRunAtMs, now) });
    if (a === 'resumed') return true;
    if (a === 'not-paused') return (await sched.readTrigger(key))?.status === 'pending';
  }
  throw new Error(`@gnldev/scheduler: resumeTrigger('${id}') — the trigger's state changed on every one of 8 reads (a poller firing it in a tight loop?). Nothing was changed; call it again.`);
}

/** The first slot after `now` (see `resumeTrigger`) — the schedule's grid, never the missed slots. */
function resumedRunAt(def: TriggerDef, nextRunAt: number, now: number): number {
  if (def.kind === 'at' || nextRunAt > now) return nextRunAt;
  if (def.kind === 'every') {
    const interval = def.value as number;
    return nextRunAt + interval * (Math.floor((now - nextRunAt) / interval) + 1);
  }
  return nextCronTime(def.value as string, now, def.tz);
}

export interface Scheduler {
  poll(now?: number): Promise<PollResult>;
  start(): void;
  stop(): void;
}

/**
 * Scheduler that manages the poll loop (a self-rescheduling setTimeout chain) — the same pattern as
 * @gnldev/queue's createWorker. `backoff` (default OFF — timing is the scheduler's core contract, see the
 * trade-off below): IF ENABLED, when a poll fires NO triggers at all the next poll interval grows ×2 (cap:
 * `maxPollMs ?? pollMs*32`) → prevents tens of thousands of empty queries per second on an empty schedule
 * table; the interval resets to `pollMs` once a trigger fires.
 * Trade-off: `backoff: true` cuts idle poll load by ~32x but can delay a trigger that becomes due after
 * a quiet period by up to `maxPollMs` — for timing-critical use (e.g. minute-level cron) the default
 * should stay OFF.
 */
export function createScheduler(
  journal: Journal,
  runner: WorkflowRunner,
  opts: { pollMs?: number; owner?: string; retryMs?: number; backoff?: boolean; maxPollMs?: number; budgetGuard?: BudgetGuard; lockTtlMs?: number; runnerForOrg?: RunnerForOrg; onInvalidTime?: InvalidTimePolicy; concurrency?: number } = {},
): Scheduler {
  refuseUnknownNames('createScheduler', opts, CREATE_SCHEDULER_OPTS_NAMES);
  journal = rootJournal(journal, 'createScheduler');
  const onInvalidTime = invalidTimePolicy(opts.onInvalidTime, 'createScheduler');
  // The store's port is resolved now: a journal with no port is refused here, not at the first tick.
  schedulerOf(journal, 'createScheduler');
  const pollMs = opts.pollMs ?? 1000;
  const backoffOn = opts.backoff ?? false;
  const maxPollMs = opts.maxPollMs ?? pollMs * 32;
  const pollOpts: PollOptions = { owner: opts.owner, retryMs: opts.retryMs, budgetGuard: opts.budgetGuard, lockTtlMs: opts.lockTtlMs, runnerForOrg: opts.runnerForOrg, onInvalidTime };
  // ONE set of slots for this scheduler, across its ticks and its manual polls: the limit is per scheduler.
  const slots = fireSlots(opts.concurrency, 'createScheduler', pollMs);
  const poll = async (now?: number): Promise<PollResult> => {
    const out: PollResult = noFires();
    const ended = await Promise.allSettled(await dispatchDue(journal, runner, now, pollOpts, slots, out));
    const failed = ended.find((e): e is PromiseRejectedResult => e.status === 'rejected');
    if (failed) throw failed.reason;
    return out;
  };
  // A TICK DECIDES AND RETURNS: the fires it started run beside the loop (held — a drain waits for them),
  // so the next tick comes on time and a long fire does not hold up any other trigger. A fire's own
  // store error is logged as a tick's was; it never stops the loop. The calendar's clock is the store's.
  const tick = async (): Promise<boolean> => {
    const fires = await dispatchDue(journal, runner, undefined, pollOpts, slots, noFires());
    for (const f of fires) f.catch((err) => console.warn('[scheduler] a fire failed outside the workflow (the trigger stays due):', err));
    // A trigger in a refusal period counts as work owed: the loop's own idle backoff (`backoff: true`) does not grow
    // on top of the trigger's gap, so after the upgrade it fires within one capped interval.
    return fires.length > 0 || slots.refused.size > 0;
  };
  const loop = createPollLoop(tick, { pollMs, backoff: backoffOn, maxPollMs });
  return {
    poll,
    start: loop.start,
    stop: loop.stop,
  };
}

// ─── Erasure ───────────────────────────────────────────────────────────────────────────────────

/** What `eraseSubject` and `purgeOrganization` (in `@gnldev/durable`) call to erase a person's, or a whole organization's, share of a package. */
export interface SubjectEraser {
  name: string;
  erase(owner: { resourceId: string; orgId?: string }): Promise<number>;
  eraseOrganization?(orgId: string): Promise<number>;
}

/**
 * Erase one person's triggers (THE TRIGGER BATCH of the store): their rows deleted in batches, each fire whose run
 * was born and is not final canceled in the same transaction. The fires' runs go with the erasure's run batches.
 * Handed an organization (`eraseOrganization`, by `purgeOrganization`), it erases every trigger of that
 * organization, its members' too. A system trigger (no organization, no person) is never touched. Returns the rows deleted.
 */
export function triggerEraser(journal: Journal): SubjectEraser {
  journal = rootJournal(journal, 'triggerEraser');
  const sched = schedulerOf(journal, 'triggerEraser');
  return {
    name: 'triggers',
    erase: async (owner) => {
      if (owner.orgId !== undefined) orgPrefix(owner.orgId);
      return (await sched.eraseOwnerTriggers({ orgId: owner.orgId ?? '', subjectId: owner.resourceId, by: 'erasure' })).deleted;
    },
    eraseOrganization: async (orgId) => {
      orgPrefix(orgId);
      return (await sched.eraseOwnerTriggers({ orgId })).deleted;
    },
  };
}

/**
 * The occurrence a fire's run is for (epoch ms), read from the fire's row (`trigger_fires`), or `undefined` when the
 * run is not a fire. `journal` is the run's journal: the organization's view for an organization's fire.
 */
export async function scheduledForOf(ctx: { journal: object; runId: string }): Promise<number | undefined> {
  // The organization of the run's journal: a view binds it; the root journal is the root scope `''`.
  const orgId = orgScopeOf(ctx.journal) ?? orgStorageScopeOf(ctx.journal) ?? '';
  return schedulerOf(ctx.journal, 'scheduledForOf').scheduledForOf({ runId: ctx.runId, orgId });
}


// The scheduler domain's ONE path logic (plan A8), over the statements of an engine family (sql.ts, mongo.ts): each
// §8 row as its transactions in THE LOCK ORDER of §5 (ruling S7): the trigger row FIRST (insert or `FOR UPDATE`),
// then the owner's mark (shared, held to commit), then `runs`; remove, replace and the give-up lock the trigger row,
// then the born run's caller's lock row (`run_holds`, kind `lock`), then its `runs` row, then THE ENDING PACKAGE's
// rows (F4, X1). Hold, freeze, "calendar goes on", the entry, the renewal, the release, R, pause and resume are ONE
// conditional statement on the trigger row each, in their own transaction. No transaction locks a `runs` row (or a
// mark) and then a trigger row.
import type { PendingEnding } from '../endings/package-sql.js';
import type { SidesByRun } from '../cancel/types.js';
import { randomUUID } from 'node:crypto';
import { stableStringify } from '../../hash.js';
import type { Caller } from '../../contract/identity.js';
import { ownerOfRow } from '../admission/rules.js';
import { OwnerMarkPendingError, RunOwnerDeletedError, StoreContendedError, TriggerDefinitionConflictError } from '../errors.js';
import type { OwnerMarks, TombstoneCheck } from '../owners/types.js';
import type { ExactTime } from '../time.js';
import type { SidesByCall } from '../endings/package-sql.js';
import {
  REGISTER_TRIES, SKIP_BOUND, canceledText, continueDecision, fireRunId, givenUpText, isFinal, retryBackoffMs, runDeletedText,
} from './rules.js';
import type {
  BirthFireAnswer, BornNext, CommitFireAnswer, CountEntryAnswer, FireHold, FireOutcome, RegisterTriggerAnswer, RemoveTriggerAnswer,
  ResumeTriggerAnswer, RetryTime, TriggerDefinition, TriggerRef, TriggerRow, TriggerSeen, TriggerStatus,
} from './types.js';

/** A run's row as the fire's continuation and commit read it. */
export interface FireRun { readonly outcome: string | null; readonly attemptEpoch: number }

/** The values a hold-and-freeze writes. */
export interface HoldValues { readonly runId: string; readonly token: string; readonly processId: string | null; readonly holdId: string | null; readonly ttlMs: number; readonly slot: ExactTime | number; readonly resumeAt: ExactTime | number | null }

/**
 * A fire commit's SET (§5 statement 4), rendered by each engine family: `next_run_at` first (MySQL applies SET items
 * left to right), the counters, the slot columns, the status `CASE` under a pause, the record columns, the hold NULL.
 */
export interface CommitSet {
  /** `resume`: the row's own `resume_at` (kept when NULL, a one-shot); a retry time; `keep`. Each `CASE WHEN next_run_at = :seen_next`. */
  readonly nextRunAt: 'resume' | 'keep' | RetryTime;
  readonly fireCountPlus: 0 | 1;
  readonly attempts: number;
  readonly fireEntries: number;
  /** The fire ends: `slot`, `resume_at` NULL, `slot_born = false`, `born_next` NULL; else kept, with `born_next`. */
  readonly endsFire: boolean;
  readonly bornNext?: BornNext;
  /** The computed status: a `pending` under a pause stays `paused`; an ending (`done`, `failed`, `canceled`) writes `finished_at`. */
  readonly status: 'pending' | 'done' | 'failed' | 'canceled';
  readonly deferral: boolean;
  readonly lastError?: string;
  readonly givenUp: boolean;
}

/** The in-transaction statements of one engine family. */
export interface SchedulerTx {
  /** The trigger row `FOR UPDATE` (MongoDB: its `fence` written). */
  lockTrigger(ref: TriggerRef): Promise<TriggerRow | undefined>;
  /** THE FIRST-WINS INSERT of a new trigger (`fire_count = 0`, `pending`). */
  insertTrigger(ref: TriggerRef, def: TriggerDefinition, hash: Buffer, firstRunAt: number): Promise<'inserted' | 'existed'>;
  /**
   * THE REPAIR of a definition that lost its state (today `scheduleWorkflow` over `fireCountAfterLoss`,
   * `scheduler/src/index.ts:545-557, 707`): a trigger just inserted whose fires were born before (an upgraded
   * definition with no state is not carried, A15e) goes on past the highest born fire, `sched:<owned id>:<n>`, so
   * a new fire never takes an existing run's id. Raises `fire_count` to `highest + 1` when a fire was born (never
   * lowers it: a swept run leaves a gap below the counter); answers the counter's value after.
   */
  repairFireCount(ref: TriggerRef): Promise<number>;
  marks(orgId: string, subjectId: string | undefined): Promise<OwnerMarks>;
  /** `store_facts.trigger_done_horizon_min`, a plain read after the trigger row. */
  doneFloor(): Promise<number | undefined>;
  /** The guard of a new id's own insert: `done` when `at_time < STORE_NOW() - :hmin`; whether it matched. */
  missedGuard(ref: TriggerRef, hminMs: number): Promise<boolean>;
  /**
   * THE REPAIR of a row FAILED BY ITS RECORD (`WHERE status = 'failed' AND finished_at IS NULL AND definition_hash = :seen`):
   * `pending` (a pause is the operator's: none is stored on such a row), `next_run_at = :first`, attempts and entries 0, no
   * slot, no born fire, no error.
   */
  repairRow(ref: TriggerRef, firstRunAt: number, seenHash: Buffer): Promise<boolean>;
  /** A replace (`WHERE definition_hash = :seen AND status <> 'removed'`) or a re-registration (`WHERE status = 'removed'`), with the guard's `CASE`. */
  writeDefinition(ref: TriggerRef, mode: 'replace' | 'revive', def: TriggerDefinition, hash: Buffer, firstRunAt: number, seenHash: Buffer, hminMs: number | undefined): Promise<boolean>;
  /** Remove's `UPDATE` (`status <> 'removed'`): the slot, the born state and the hold cleared. */
  removeRow(ref: TriggerRef): Promise<boolean>;
  /** The born run's caller's lock row (`run_holds`, kind `lock`) `FOR UPDATE`. */
  lockCallerLock(orgId: string, runId: string): Promise<void>;
  lockRun(orgId: string, runId: string): Promise<FireRun | undefined>;
  readRun(orgId: string, runId: string): Promise<FireRun | undefined>;
  tombstone(orgId: string, runId: string, adoptedRoot: boolean): Promise<TombstoneCheck>;
  /** "a cancel written inside another transaction" (A6): the flag and THE ENDING PACKAGE; true when this call flagged it, or ended a run an older version left flagged with no ending. */
  /** The cancel inside (THE ENDING PACKAGE): `cancel_reason = { kind, by }`, `by` the remover (`'erasure'` for a person's erasure, §5 ruling S6); `canceled_by = 'scheduler'`. */
  cancelInside(orgId: string, runId: string, kind: string, by: 'scheduler' | 'erasure', sides: SidesByCall): Promise<boolean>;
  /** `held_by_owner = false` (remove, replace: ended or not), the feed. */
  releaseRunHold(orgId: string, runId: string): Promise<void>;
  /** The fire's end on its run: `held_by_owner = false`, a record the fire never started (`pending`) takes `ending` when given, the feed. */
  endRunHold(orgId: string, runId: string, ending?: PendingEnding): Promise<void>;
  /** A birth refused (S9): `slot`, `resume_at` and the hold NULL `WHERE fire_token = :mine`. */
  clearRefused(ref: TriggerRef, token: string): Promise<void>;
  /** The skip: `fire_count + 1`, the next run id, the hold renewed from the store's clock, `WHERE fire_token = :mine`. */
  skipFire(ref: TriggerRef, token: string, nextRunId: string, ttlMs: number): Promise<boolean>;
  /** The `runs` birth record (`started_by = 'fire'`, the owner's caller, `held_by_owner = true`), its count and the feed; its epoch. */
  birthRun(orgId: string, runId: string, caller: Caller): Promise<number>;
  insertFire(ref: TriggerRef, fireNo: number, runId: string, scheduledFor: ExactTime): Promise<void>;
  markBorn(ref: TriggerRef, token: string): Promise<boolean>;
  /** The fire commit's `UPDATE` with its whole condition; whether it matched. */
  commit(ref: TriggerRef, token: string, seen: TriggerSeen, set: CommitSet): Promise<boolean>;
  /** An erasure's or a purge's delete of a trigger row by its key (the hold goes with the row). */
  deleteTrigger(ref: TriggerRef): Promise<boolean>;
}

/** The statements of one engine family outside a transaction, and its transactions. */
export interface SchedulerEngine {
  tx<T>(label: string, fn: (t: SchedulerTx) => Promise<T>): Promise<T>;
  read(ref: TriggerRef): Promise<TriggerRow | undefined>;
  /** THE DUE READ: arm 1 then arm 2, each `ORDER BY next_run_at LIMIT :n`. */
  due(limit: number): Promise<TriggerRow[]>;
  /** One conditional statement each, its own transaction (the trigger row only). */
  hold(ref: TriggerRef, seen: TriggerSeen, v: HoldValues): Promise<boolean>;
  calendar(ref: TriggerRef, seen: TriggerSeen, resumeAt: number): Promise<boolean>;
  /** `failTrigger`: an unborn, unheld `pending` row as seen goes `failed` by its record, `last_error` the reason. */
  fail(ref: TriggerRef, seen: TriggerSeen, error: string): Promise<boolean>;
  entry(ref: TriggerRef, token: string, seen: TriggerSeen, epoch: number): Promise<boolean>;
  renew(ref: TriggerRef, token: string, ttlMs: number): Promise<boolean>;
  release(ref: TriggerRef, token: string, entered: number | undefined): Promise<boolean>;
  pause(ref: TriggerRef): Promise<boolean>;
  resume(ref: TriggerRef, seen: TriggerSeen, resumedAt: number): Promise<boolean>;
  /** R: the hold freed `WHERE fire_token = :seen AND fire_expires_at = :seen_expires`, the crash re-entry's backoff. */
  freeHold(ref: TriggerRef, token: string, expiresAt: ExactTime, crashBackoffMs: number): Promise<boolean>;
  /** The hold's exact expiry and token, as the reclaim's reads return them. */
  heldProcesses(): Promise<string[]>;
  holdsOfProcess(processId: string, limit: number): Promise<HeldRow[]>;
  expiredHolds(limit: number): Promise<HeldRow[]>;
  holdOf(ref: TriggerRef): Promise<HeldRow | undefined>;
  /**
   * The keys of an owner's triggers (`ownerKey`), or of an organization's (absent), in key order, at most `limit`; a
   * ROOT ROW (`org_id = '' AND owner_key = ''`) is never among them (§5: never touched by an erasure or a purge).
   */
  ownerTriggers(orgId: string, ownerKey: string | undefined, limit: number): Promise<TriggerRef[]>;
}

/** A held row as the reclaim pass reads it. */
export interface HeldRow { readonly ref: TriggerRef; readonly token: string; readonly expiresAt: ExactTime; readonly fireEntries: number }

/** A rollback that answers (the transaction rolled back, the value returned). */
class Rollback<T> { constructor(readonly value: T) {} }
async function answerOf<T>(p: Promise<T>): Promise<T> {
  try { return await p; } catch (e) { if (e instanceof Rollback) return e.value as T; throw e; }
}

const subjectOf = (ownerKey: string): string | undefined => (ownerKey === '' ? undefined : ownerKey);
export const callerOfTrigger = (r: Pick<TriggerRow, 'orgId' | 'ownerKey' | 'definition'>): Caller => ownerOfRow(r.orgId, r.definition.ownerKind, r.ownerKey === '' ? null : r.ownerKey);
const underWay = (r: TriggerRow) => r.status === 'pending' || (r.status === 'paused' && r.bornNext === 'continue');
const sameTime = (a: ExactTime | null, b: ExactTime | null) => (a === null || b === null ? a === b : a.family === b.family && String(a.raw instanceof Date ? a.raw.getTime() : a.raw) === String(b.raw instanceof Date ? b.raw.getTime() : b.raw));
const sameHash = (a: Buffer, b: Buffer) => a.length === b.length && a.equals(b);

/** The birth's and the commit's gate on the locked row: this poller's hold, the seen counts, `SEEN(slot)`, the hash. */
function gated(r: TriggerRow | undefined, token: string, seen: TriggerSeen, entries: boolean): r is TriggerRow {
  return !!r && r.fireToken === token && r.fireCount === seen.fireCount && sameTime(r.seen.slot, seen.slot) && sameHash(r.seen.definitionHash, seen.definitionHash)
    && (!entries || (r.attempts === seen.attempts && r.fireEntries === seen.fireEntries));
}

/** A refusal of the owner's mark at a birth or a registration: an erasure or a purge (marked or starting). */
const isMarkRefusal = (e: unknown) => e instanceof RunOwnerDeletedError || (e instanceof OwnerMarkPendingError && e.reason === 'intent');

function refuseMarks(orgId: string, marks: OwnerMarks, subjectId: string | undefined): void {
  if (marks.person?.state === 'erasing') throw new RunOwnerDeletedError(orgId, subjectId!, 'erasing');
  if (marks.organization && marks.organization.status !== 'active') throw new RunOwnerDeletedError(orgId, '', marks.organization.status);
}

/** Remove's, replace's and the give-up's run part (F1, F4): the caller's lock row, the run `FOR UPDATE`, its cancel while not final, the hold given back. */
async function cancelBornRun(t: SchedulerTx, orgId: string, runId: string, kind: string, sides: SidesByCall, end: 'release' | 'end'): Promise<boolean> {
  await t.lockCallerLock(orgId, runId);
  const run = await t.lockRun(orgId, runId);
  if (!run) return false;
  const canceled = isFinal(run.outcome) ? false : await t.cancelInside(orgId, runId, kind, 'scheduler', sides);
  if (end === 'release') await t.releaseRunHold(orgId, runId);
  else await t.endRunHold(orgId, runId);
  return canceled;
}

/**
 * THE TRIGGER BATCH OF AN ERASURE AND A PURGE (§5 `triggers`, ruling S6; §7 "erase a person", "purge an organization";
 * plan A13, owed by A8): the owner's (or the organization's) trigger rows in batches, each batch ONE transaction in the
 * lock order the trigger rows (key order), then the born runs' caller's lock rows in ascending `run_id`, then those
 * `runs` rows in ascending `run_id`, each born run not final canceled inside (`trigger_removed`, THE ENDING PACKAGE),
 * then the rows deleted. The runs themselves go with the erasure's run batches. The born runs canceled, for STEP 2.
 */
export async function eraseTriggersPath(e: SchedulerEngine, orgId: string, ownerKey: string | undefined, batch: number, sides: SidesByRun, by: 'scheduler' | 'erasure' = 'scheduler'): Promise<{ deleted: number; canceled: string[] }> {
  let deleted = 0;
  const canceled: string[] = [];
  for (;;) {
    const refs = await e.ownerTriggers(orgId, ownerKey, batch);
    if (!refs.length) return { deleted, canceled };
    const step = await e.tx('scheduler.eraseTriggers', async (t) => {
      const born: string[] = [];
      const rows: TriggerRef[] = [];
      for (const ref of refs) {
        const r = await t.lockTrigger(ref);
        if (!r) continue;
        rows.push(ref);
        if (r.slotBorn) born.push(fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, r.fireCount));
      }
      const ids = [...new Set(born)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const id of ids) await t.lockCallerLock(orgId, id);
      const runs = new Map<string, FireRun | undefined>();
      for (const id of ids) runs.set(id, await t.lockRun(orgId, id));
      const out: string[] = [];
      for (const id of ids) {
        const run = runs.get(id);
        if (run && !isFinal(run.outcome) && (await t.cancelInside(orgId, id, 'trigger_removed', by, sides[id] ?? {}))) out.push(id);
      }
      let n = 0;
      for (const ref of rows) if (await t.deleteTrigger(ref)) n++;
      return { n, out };
    });
    deleted += step.n;
    canceled.push(...step.out);
    if (refs.length < batch) return { deleted, canceled };
  }
}

// ── registration, pause, resume, remove ─────────────────────────────────────────────────────────

/** Today's `definitionDiff` (`scheduler/src/index.ts:446-453`) over the stored columns: the schedule first, then the differing fields (owner and organization are the row's key, never a difference). */
export function definitionDiff(stored: TriggerDefinition, given: TriggerDefinition): string[] {
  const same = (a: unknown, b: unknown) => stableStringify(a ?? null) === stableStringify(b ?? null);
  const value = (d: TriggerDefinition) => (d.kind === 'at' ? d.atMs : d.kind === 'every' ? d.everyMs : d.cronExpr);
  const fields: [string, unknown, unknown][] = [
    ['name', stored.workflowName, given.workflowName], ['input', stored.input, given.input], ['maxAttempts', stored.maxAttempts, given.maxAttempts],
    ['misfire', stored.misfire, given.misfire], ['maxCatchup', stored.maxCatchup, given.maxCatchup], ['ownerKind', stored.ownerKind, given.ownerKind], ['tz', stored.tz, given.tz],
  ];
  const schedule = stored.kind !== given.kind ? [`the schedule (${stored.kind} → ${given.kind})`] : !same(value(stored), value(given)) ? [`the ${given.kind} value`] : [];
  return [...schedule, ...fields.filter(([, a, b]) => !same(a, b)).map(([k]) => k)];
}

export interface RegisterValues {
  readonly def: TriggerDefinition; readonly hash: Buffer; readonly firstRunAt: number; readonly ifExists: 'refuse' | 'replace' | 'keep'; readonly sides: SidesByCall;
  readonly replaceInvalid?: Buffer; readonly storedFirstRunAt?: number;
}

export async function registerPath(e: SchedulerEngine, ref: TriggerRef, v: RegisterValues): Promise<RegisterTriggerAnswer> {
  return answerOf(e.tx('scheduler.registerTrigger', async (t): Promise<RegisterTriggerAnswer> => {
    // The trigger row FIRST: the insert first wins, a conflict locks the existing row; a lock read that finds no row
    // (a sweep deleted it in between, TR12) goes back to the insert, in bounded tries.
    let row: TriggerRow | undefined;
    let inserted = false;
    let repaired = 0;
    for (let i = 0; ; i++) {
      if ((await t.insertTrigger(ref, v.def, v.hash, v.firstRunAt)) === 'inserted') { inserted = true; repaired = await t.repairFireCount(ref); break; }
      row = await t.lockTrigger(ref);
      if (row) break;
      if (i + 1 >= REGISTER_TRIES) throw new StoreContendedError('the trigger row was deleted between its insert and its lock', REGISTER_TRIES, undefined);
    }
    refuseMarks(ref.orgId, await t.marks(ref.orgId, subjectOf(ref.ownerKey)), subjectOf(ref.ownerKey));
    const hmin = await t.doneFloor();
    if (inserted) {
      if (v.def.kind === 'at' && hmin !== undefined && (await t.missedGuard(ref, hmin))) return { outcome: 'missed' };
      return { outcome: 'inserted', ...(repaired > 0 ? { repairedFireCount: repaired } : {}) };
    }
    const r = row!;
    const same = sameHash(r.seen.definitionHash, v.hash);
    // FAILED BY ITS RECORD (`failed`, no `finished_at`): the trigger could not fire from what was stored (its state lost, a
    // time that is not a number, a definition that cannot fire), and a registration is its way out, as in 0.18.
    const marked = r.status === 'failed' && r.finishedAtMs === null;
    // A stored definition the caller's calendar found cannot fire has no schedule worth keeping: a different one replaces it.
    const invalid = v.replaceInvalid !== undefined && sameHash(r.seen.definitionHash, v.replaceInvalid);
    const repair = async (firstRunAt: number): Promise<RegisterTriggerAnswer> => {
      if (!(await t.repairRow(ref, firstRunAt, r.seen.definitionHash))) throw new StoreContendedError('the trigger row moved under its lock', 1, undefined);
      return { outcome: 'repaired', fireCount: Math.max(r.fireCount, await t.repairFireCount(ref)) };
    };
    let mode: 'replace' | 'revive';
    if (r.status === 'removed') mode = 'revive';
    else if (same) {
      if (marked) return repair(v.firstRunAt);
      throw new Rollback<RegisterTriggerAnswer>({ outcome: 'same' });
    } else if (invalid) mode = 'replace';
    else if (v.ifExists === 'keep') {
      // `keep` over a marked row repairs it with the STORED schedule (the caller's time from the stored definition).
      if (marked && v.storedFirstRunAt !== undefined) return repair(v.storedFirstRunAt);
      throw new Rollback<RegisterTriggerAnswer>({ outcome: 'kept' });
    } else if (v.ifExists === 'refuse') throw new TriggerDefinitionConflictError(ref.triggerId, { differs: definitionDiff(r.definition, v.def) });
    else mode = 'replace';
    if (!(await t.writeDefinition(ref, mode, v.def, v.hash, v.firstRunAt, r.seen.definitionHash, v.def.kind === 'at' ? hmin : undefined))) {
      throw new StoreContendedError('the trigger row moved under its lock', 1, undefined);
    }
    // A marked row replaced goes on past every fire born before (its counter may be one the upgrade could not know).
    if (marked) await t.repairFireCount(ref);
    let canceledRun: string | undefined;
    if (mode === 'replace' && r.slotBorn) {
      const runId = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, r.fireCount);
      if (await cancelBornRun(t, ref.orgId, runId, 'trigger_replaced', v.sides, 'release')) canceledRun = runId;
    }
    const after = await t.lockTrigger(ref);
    const missed = after?.status === 'done' && v.def.kind === 'at';
    return { outcome: missed ? 'missed' : mode === 'revive' ? 'revived' : 'replaced', ...(canceledRun ? { canceledRun } : {}) };
  }));
}

export async function pausePath(e: SchedulerEngine, ref: TriggerRef): Promise<boolean> {
  if (await e.pause(ref)) return true;
  return (await e.read(ref))?.status === 'paused';
}

export async function resumePath(e: SchedulerEngine, ref: TriggerRef, seen: TriggerSeen, resumedAt: number): Promise<ResumeTriggerAnswer> {
  if (await e.resume(ref, seen, resumedAt)) return 'resumed';
  return (await e.read(ref))?.status === 'paused' ? 'moved' : 'not-paused';
}

export async function removePath(e: SchedulerEngine, ref: TriggerRef, sides: SidesByCall): Promise<RemoveTriggerAnswer> {
  return e.tx('scheduler.removeTrigger', async (t): Promise<RemoveTriggerAnswer> => {
    const r = await t.lockTrigger(ref);
    if (!r || r.status === 'removed') return { removed: false };
    await t.removeRow(ref);
    if (!r.slotBorn) return { removed: true };
    const runId = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, r.fireCount);
    const canceled = await cancelBornRun(t, ref.orgId, runId, 'trigger_removed', sides, 'release');
    return { removed: true, ...(canceled ? { canceledRun: runId } : {}) };
  });
}

// ── hold, birth, entry, commit ──────────────────────────────────────────────────────────────────

export async function holdPath(e: SchedulerEngine, ref: TriggerRef, seen: TriggerSeen, o: { slotAt: number; resumeAt: number | null; ttlMs: number; processId?: string; holdId?: string }): Promise<FireHold | undefined> {
  const token = randomUUID();
  const runId = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, seen.fireCount);
  // A slot already frozen is written back as seen (kept).
  const slot = seen.slot ?? o.slotAt;
  const resumeAt = seen.slot !== null ? seen.resumeAt : o.resumeAt;
  const ok = await e.hold(ref, seen, { runId, token, processId: o.processId ?? null, holdId: o.processId !== undefined ? o.holdId ?? null : null, ttlMs: o.ttlMs, slot, resumeAt });
  return ok ? { ref, token, runId } : undefined;
}

export async function birthPath(e: SchedulerEngine, ref: TriggerRef, token: string, seen0: TriggerSeen, ttlMs: number, maxSkips: number = SKIP_BOUND): Promise<BirthFireAnswer> {
  let n = seen0.fireCount;
  for (let skips = 0; ; skips++) {
    if (skips >= maxSkips) {
      await e.release(ref, token, undefined);
      return { kind: 'skip-bound', fireCount: n };
    }
    const seen = { ...seen0, fireCount: n };
    const step = await e.tx('scheduler.birthFire', async (t): Promise<BirthFireAnswer | 'skip' | 'lost'> => {
      const r = await t.lockTrigger(ref);
      if (!gated(r, token, seen, false) || !underWay(r)) return 'lost';
      const runId = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, r.fireCount);
      const caller = callerOfTrigger(r);
      if (r.slotBorn) {
        // The continuation: the run WITH its outcome and epoch, then the tombstones; nothing written.
        const run = await t.readRun(ref.orgId, runId);
        await t.tombstone(ref.orgId, runId, false);
        return { kind: 'continued', runId, caller, decision: continueDecision(run, r.bornNext, r.entryEpoch), attemptEpoch: run?.attemptEpoch ?? null, seen: r.seen };
      }
      let marks: OwnerMarks;
      try {
        marks = await t.marks(ref.orgId, subjectOf(ref.ownerKey));
        refuseMarks(ref.orgId, marks, subjectOf(ref.ownerKey));
      } catch (err) {
        if (!isMarkRefusal(err)) throw err;
        // S9: the slot counts as missed; the hold is cleared; nothing else is written.
        await t.clearRefused(ref, token);
        return { kind: 'refused', reason: (err as Error).message };
      }
      const existing = await t.readRun(ref.orgId, runId);
      const tomb = await t.tombstone(ref.orgId, runId, marks.organization?.adoptedRoot ?? false);
      if (existing || tomb.own || tomb.root) {
        // An older life of this name: skip to the next id, the hold renewed in the same statement (F7).
        if (!(await t.skipFire(ref, token, fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, r.fireCount + 1), ttlMs))) return 'lost';
        return 'skip';
      }
      const epoch = await t.birthRun(ref.orgId, runId, caller);
      await t.insertFire(ref, r.fireCount, runId, r.seen.slot!);
      await t.markBorn(ref, token);
      return { kind: 'born', runId, fireNo: r.fireCount, caller, attemptEpoch: epoch, seen: r.seen };
    });
    if (step === 'skip') { n++; continue; }
    if (step === 'lost') {
      // A LOST BIRTH (TR2): the poller's own hold released in its own transaction (0 rows on a deleted row).
      await e.release(ref, token, undefined);
      return { kind: 'lost' };
    }
    return step;
  }
}

export async function entryPath(e: SchedulerEngine, ref: TriggerRef, token: string, seen: TriggerSeen, epoch: number): Promise<CountEntryAnswer> {
  if (await e.entry(ref, token, seen, epoch)) return { kind: 'entered', seen: { ...seen, fireEntries: seen.fireEntries + 1 } };
  const r = await e.read(ref);
  if (r && gated(r, token, seen, true) && underWay(r) && r.slotBorn && r.fireEntries >= r.definition.maxAttempts) return { kind: 'limit' };
  // A LOST ENTRY (SN1): statement 6 once; it writes only where the hold is still this poller's.
  await e.release(ref, token, undefined);
  return { kind: 'lost' };
}

/** The commit's SET for one outcome over the row as locked (`a`, `e` the seen counts). */
function commitSetOf(o: FireOutcome, r: TriggerRow, seen: TriggerSeen): CommitSet {
  const oneShot = r.definition.kind === 'at';
  // A ONE-SHOT ENDS AS ITS FIRE ENDED; a calendar trigger goes on with its next occurrence.
  const ends = (oneShotEnd: 'done' | 'failed' | 'canceled', lastError?: string, givenUp = false): CommitSet => ({
    nextRunAt: 'resume', fireCountPlus: 1, attempts: 0, fireEntries: 0, endsFire: true, status: oneShot ? oneShotEnd : 'pending', deferral: false, givenUp,
    ...(lastError !== undefined ? { lastError } : {}),
  });
  switch (o.kind) {
    case 'completed': return ends('done');
    case 'canceled': return ends('canceled', canceledText(oneShot));
    case 'run-deleted': return ends('failed', runDeletedText(oneShot));
    case 'give-up': return ends('failed', givenUpText(r.definition.maxAttempts, seen.attempts), true);
    case 'retry': {
      const a = seen.attempts + 1;
      if (a >= r.definition.maxAttempts) {
        return { nextRunAt: 'keep', fireCountPlus: 0, attempts: a, fireEntries: 0, endsFire: true, status: 'failed', deferral: false, givenUp: false, lastError: o.error };
      }
      return { nextRunAt: { plusMs: o.backoffMs }, fireCountPlus: 0, attempts: a, fireEntries: seen.fireEntries, endsFire: false, bornNext: 'retry', status: 'pending', deferral: false, givenUp: false, lastError: o.error };
    }
    case 'suspended': case 'budget-skip': case 'busy-skip':
      return {
        nextRunAt: o.at, fireCountPlus: 0, attempts: seen.attempts, fireEntries: Math.max(0, seen.fireEntries - 1), endsFire: false, bornNext: 'continue',
        status: 'pending', deferral: o.kind === 'busy-skip', givenUp: false,
      };
  }
}

export async function commitPath(e: SchedulerEngine, ref: TriggerRef, token: string, seen: TriggerSeen, outcome: FireOutcome, sides: SidesByCall): Promise<CommitFireAnswer> {
  return answerOf(e.tx('scheduler.commitFire', async (t): Promise<CommitFireAnswer> => {
    const r = await t.lockTrigger(ref);
    if (!gated(r, token, seen, true) || !r.slotBorn || (r.status !== 'pending' && r.status !== 'paused')) return { kind: 'lost' };
    const runId = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, r.fireCount);
    let o = outcome;
    let canceledRun: string | undefined;
    if (o.kind === 'give-up') {
      // THE GIVE-UP (SN4, SP10): remove's lock order, the run's outcome read under its lock.
      await t.lockCallerLock(ref.orgId, runId);
      const run = await t.lockRun(ref.orgId, runId);
      if (run?.outcome === 'completed') o = { kind: 'completed' };
      else if (run?.outcome === 'canceled') o = { kind: 'canceled' };
      else if (run && continueDecision(run, r.bornNext, r.entryEpoch) === 'commit-retry') o = { kind: 'retry', error: 'the fire\'s run failed', backoffMs: retryBackoffMs(seen.attempts + 1), entered: false };
    } else if (o.kind === 'retry' && !o.entered) {
      // TR3's commit of a failure seen at the continuation: conditional on `outcome = 'failed'` under the run's lock (SN12, SP5).
      const run = await t.lockRun(ref.orgId, runId);
      if (!run || continueDecision(run, r.bornNext, r.entryEpoch) !== 'commit-retry') throw new Rollback<CommitFireAnswer>({ kind: 'moved' });
    }
    const set = commitSetOf(o, r, seen);
    if (!(await t.commit(ref, token, seen, set))) return { kind: 'lost' };
    if (set.endsFire) {
      if (o.kind === 'give-up') {
        if (await cancelBornRun(t, ref.orgId, runId, 'attempts_exhausted', sides, 'end')) canceledRun = runId;
      } else {
        // A fire that ends failed or canceled without starting its run gives the run record its ending.
        const ending: PendingEnding | undefined = o.kind === 'retry' ? { status: 'failed', error: set.lastError ?? 'the fire failed' }
          : o.kind === 'canceled' ? { status: 'canceled' } : undefined;
        await t.endRunHold(ref.orgId, runId, ending);
      }
    }
    const status: TriggerStatus = set.status === 'pending' && r.status === 'paused' ? 'paused' : set.status;
    return { kind: 'committed', as: o.kind, status, ...(canceledRun ? { canceledRun } : {}) };
  }));
}

// ── the reclaim pass ───────────────────────────────────────────────────────────────────────────

export async function reclaimPath(e: SchedulerEngine, o: { isDead?: (p: string) => Promise<boolean>; crashBackoffMs: (n: number) => number; limit: number }): Promise<TriggerRef[]> {
  const freed: TriggerRef[] = [];
  const cands: HeldRow[] = [];
  if (o.isDead) {
    for (const p of await e.heldProcesses()) {
      if (await o.isDead(p)) cands.push(...(await e.holdsOfProcess(p, o.limit)));
    }
  }
  cands.push(...(await e.expiredHolds(o.limit)));
  for (const h of cands) {
    if (await e.freeHold(h.ref, h.token, h.expiresAt, Math.max(0, Math.trunc(o.crashBackoffMs(h.fireEntries))))) freed.push(h.ref);
  }
  return freed;
}

export async function releaseHoldPath(e: SchedulerEngine, ref: TriggerRef, crashBackoffMs: (n: number) => number): Promise<'released' | 'not-held' | 'moved'> {
  const h = await e.holdOf(ref);
  if (!h) return 'not-held';
  return (await e.freeHold(ref, h.token, h.expiresAt, Math.max(0, Math.trunc(crashBackoffMs(h.fireEntries))))) ? 'released' : 'moved';
}

// The queue domain's ONE path logic (plan A7), over the statements of an engine family (sql.ts, mongo.ts): each §8
// row as one transaction in THE LOCK ORDER of §5 (job rows → the lane row (an enqueue first, a put-back after its job)
// → `runs` (ascending `run_id`) → `threads` → the run's lease row → `job_type_slots`), the refusals before any write
// they guard, and the rows that only roll back (first wins, a lost race) as a thrown ROLLBACK the path catches.
//
//   enqueue (and `retryJob`, a `moveJob` copy): the lane ensured by its own statement; then the lane statement (the
//     lane lock), the owner's marks, THE TOMBSTONE CHECK (an own hit refuses; a root hit waits for the run's lock),
//     first wins on the key, the depth, the insert, the run's hold (`held_by_owner`), its thread `FOR SHARE`, and,
//     when the run has no row, THE TOMBSTONE CHECK again (an own or a root hit refuses).
//   the take: the full set once per poll, the due lanes from the cursor (two ranges, at most once each), one
//     candidate read per lane, one claim per candidate (SKIP LOCKED), the marks, the birth with the hold, THE
//     TOMBSTONE CHECK (a root hit refuses only a row born now), the lease, the slot; a tombstone's refusal ends the
//     job in a second transaction; a lost race tries the next candidate and never makes a kind full.
//   the endings: THE HOLDER'S GATE (its lease deleted by token, 0 rolls back), `done` a fact, a put-back's lane, a
//     final ending's `runs` write by THE ENDINGS' rule (the read of other unfinished jobs after the row's lock).
import { randomUUID } from 'node:crypto';
import { RunErasedError } from '../../erasure-fence.js';
import { BatchPlanMismatchError } from '../../errors.js';
import type { Caller } from '../../contract/identity.js';
import { ownerOfRow, tombstoneAnswer } from '../admission/rules.js';
import { refuseMarked } from '../admission/sql.js';
import { BatchPurgedError, BatchPurgeUnfinishedError, JobDepthRefusedError, OwnerMarkPendingError, RunOwnerDeletedError, ThreadNotLiveError } from '../errors.js';
import type { OwnerMarks, TombstoneCheck } from '../owners/types.js';
import type { ExactTime } from '../time.js';
import type { SidesByRun } from '../cancel/types.js';
import type { PendingEnding } from '../endings/package-sql.js';
import {
  CANDIDATES, KEEP_PLACE_DEFAULT, LANES_PER_READ, LIVE, SLOT_TRIES, defaultJobRunId, inDoubtText, isLive, laneTimeColumn, putBackOf, retryPlace,
  type Place,
} from './rules.js';
import type {
  BatchItemPlan, BirthBatchItemAnswer, EndJobAnswer, EnqueueJobAnswer, JobEnding, JobOwnerKind, JobStatus, KeepPlace, LaneCursor, PlanBatchAnswer,
  JobRunGone, ReclaimJobsAnswer, RenewJobLeaseAnswer, TakeJobAnswer, TakenJob,
} from './types.js';

/** A job's full key. */
export interface FullKey { readonly orgId: string; readonly ownerKey: string; readonly jobId: string }

/** A job's row as the paths read it. */
export interface JobRow extends FullKey {
  readonly ownerKind: JobOwnerKind;
  readonly kind: string;
  readonly payload: unknown;
  readonly payloadFp: Buffer | null;
  readonly runId: string;
  readonly status: JobStatus;
  readonly attempts: number;
}

/** A job row to insert. `copy`: a `moveJob` copy's source columns. */
export interface NewJob extends FullKey {
  readonly ownerKind: JobOwnerKind;
  readonly kind: string;
  readonly payload: unknown;
  readonly payloadFp: Uint8Array | null;
  readonly runId: string;
  readonly seq: number;
  /** The caller's `runAt` (epoch ms) and the due time it gives (`max(runAt, notBefore)`). */
  readonly runAtMs: number | null;
  readonly copy?: { readonly from: FullKey; readonly status: JobStatus; readonly attempts: number };
}

/** A lease row the reclaim pass reads. */
export interface LeaseRow { readonly orgId: string; readonly runId: string; readonly token: string; readonly processId: string | null; readonly expiresAt: ExactTime }

/** A candidate of one lane, in the take's order. */
export interface Candidate { readonly ownerKey: string; readonly jobId: string; readonly kind: string; readonly status: 'waiting' | 'pending' }

export interface LeaseTake { readonly owner: string; readonly processId?: string; readonly holdId?: string; readonly token: string; readonly ttlMs: number }

/** The in-transaction statements of one engine family. */
export interface QueueTx {
  /** The enqueue's lane statement (the lane lock): `next_seq + 1`, `next_due_at` lowered to the job's time (`lower`); the job's `seq`, or undefined (no lane row). */
  laneEnqueue(orgId: string, dueMs: number | null, lower: boolean): Promise<number | undefined>;
  /** A put-back's lane lock (`FOR UPDATE`; MongoDB: the lane document written). */
  lockLane(orgId: string): Promise<void>;
  /** The lowering to the job's stored time (`order_at` of a `pending` job, `due_at` of a `waiting` one). */
  lowerLane(k: FullKey, column: 'order_at' | 'due_at'): Promise<void>;
  readJob(k: FullKey): Promise<JobRow | undefined>;
  lockJob(k: FullKey): Promise<JobRow | undefined>;
  /** The organization's live jobs counted by index, at most `limit + 1`. */
  depth(orgId: string, limit: number): Promise<number>;
  insertJob(v: NewJob): Promise<void>;
  /** A candidate claimed: its row by key, `status = :read`, due, its run with no lease, SKIP LOCKED; then `running`, `attempts + 1`. */
  claim(k: FullKey, read: 'waiting' | 'pending'): Promise<JobRow | undefined>;
  /** A put-back by THE ORDER, `WHERE status = 'running'`; whether it matched. */
  putBack(k: FullKey, p: Place): Promise<boolean>;
  /** A move into a finished status with `finished_at`, from one of `from`; `lastError` written when given; `backoff` NULL when 'null'. */
  finish(k: FullKey, from: readonly JobStatus[], to: JobStatus, o?: { lastError?: string; backoffMs?: number }): Promise<boolean>;
  /** The owner's marks (R13: intent, first-use inserts, share reads held to commit). */
  marks(orgId: string, subjectId: string | undefined): Promise<OwnerMarks>;
  tombstone(orgId: string, runId: string, adoptedRoot: boolean): Promise<TombstoneCheck>;
  /** ENQUEUE step (7): `held_by_owner = true` on the run's row; its thread id, or undefined when 0 rows. */
  holdRun(orgId: string, runId: string): Promise<{ readonly threadId: string | null } | undefined>;
  /** The thread's state `FOR SHARE`, held to commit (MongoDB: its `fence` written); undefined: no row. */
  threadState(orgId: string, threadId: string): Promise<string | undefined>;
  /** THE BIRTH: the run's row upserted with `held_by_owner = true` (a new row's count and the feed). */
  birthRun(orgId: string, runId: string, caller: Caller): Promise<'born' | 'existed'>;
  /** The run was canceled (its outcome, or a cancel flag over one that did not complete): it is never run again. */
  runCanceled(orgId: string, runId: string): Promise<boolean>;
  /** The run's row `FOR UPDATE` (the reclaim's place for it). */
  lockRun(orgId: string, runId: string): Promise<void>;
  /** The run's last job (a finished one first, by `finished_at`, then `seq`), a plain read: its status and `last_error`; none when no job row names the run. */
  lastJobOfRun(orgId: string, runId: string): Promise<{ readonly status: JobStatus; readonly lastError: string | null } | undefined>;
  /**
   * THE ENDINGS' `runs` write: the row locked, then a NEW statement for another unfinished job; none: the flag cleared,
   * and a record the job never started (`pending`) takes `ending` when the job's end gives one (endings `endPendingIn`;
   * a move gives `canceled` naming the copy's run).
   */
  endRun(orgId: string, runId: string, ending?: PendingEnding): Promise<void>;
  takeLease(orgId: string, runId: string, take: LeaseTake): Promise<'taken' | 'taken-over' | 'held'>;
  /** The lease deleted by token (the reclaim: and expired, or its process dead with `expires_at` as seen); whether it matched. */
  dropLease(orgId: string, runId: string, token: string, reclaim?: { readonly expiresAt: ExactTime; readonly dead: boolean }): Promise<boolean>;
  renewLease(orgId: string, runId: string, token: string, ttlMs: number): Promise<boolean>;
  /** The kind's slot rows, with whether each row's lease exists. */
  slots(kind: string): Promise<{ readonly slot: number; readonly token: string; readonly live: boolean }[]>;
  /** A slot inserted (`seen` undefined) or taken over (`token = :seen AND NOT EXISTS (lease)`); false: a lost race. */
  takeSlot(kind: string, slot: number, seen: string | undefined, lease: { orgId: string; runId: string } & LeaseTake): Promise<boolean>;
  dropSlot(kind: string | undefined, token: string): Promise<void>;
  // batches
  /** THE PLAN TAKES THE ROW: inserted or locked `FOR UPDATE` (MongoDB: written); its state and token. */
  takeBatch(orgId: string, batchId: string, v: { subjectId: string | null; ownerKind: JobOwnerKind; token: string }): Promise<{ inserted: boolean; state: string; token: string | null }>;
  /** The `batches` row `FOR SHARE` (MongoDB: its `fence` written); undefined: gone. */
  shareBatch(orgId: string, batchId: string): Promise<{ state: string } | undefined>;
  /** THE TOMBSTONE CHECK over `batch_tombstones` (an unexpired row of any digest of the id; the root scope when adopted). */
  batchTombstone(orgId: string, batchId: string, adoptedRoot: boolean): Promise<boolean>;
  insertItem(orgId: string, batchId: string, item: BatchItemPlan): Promise<void>;
  lockItem(orgId: string, batchId: string, itemKey: string): Promise<{ runId: string } | undefined>;
  touchBatch(orgId: string, batchId: string): Promise<boolean>;
  reportItem(orgId: string, batchId: string, itemKey: string, outcome: string, detail: string | null): Promise<void>;
  /** `purgeBatch` (1): the row inserted (the placeholder) or written `purging` (MongoDB: `fence` changed too). */
  purgingBatch(orgId: string, batchId: string): Promise<void>;
  /** The batch tombstone, first wins, `expires_at` NULL. */
  insertBatchTombstone(orgId: string, batchId: string): Promise<void>;
  /** `purgeBatch` (3): the `batches` row deleted and the tombstone's `expires_at` set. */
  endBatchPurge(orgId: string, batchId: string, ttlMs: number | undefined): Promise<void>;
}

/** The statements of one engine family outside a transaction, and its transactions. */
export interface QueueEngine {
  tx<T>(label: string, fn: (t: QueueTx) => Promise<T>): Promise<T>;
  /**
   * ENQUEUE step 1: the lane's own statement, conditional on the organization not `purging`. A `purged` one gets its
   * lane: the enqueue's marks then open it as a NEW TENANCY, as a run's birth does (owners `readOwnerMarksIn`).
   */
  ensureLane(orgId: string): Promise<void>;
  readJob(k: FullKey): Promise<JobRow | undefined>;
  /** The kinds at or over their limit, by the held-slot count (one read for every limited kind). */
  fullKinds(limits: Readonly<Record<string, number>>): Promise<string[]>;
  /** The due lanes in `(next_due_at, org_id)` order: after `after` (exclusive), at or below `atMost`, at most `limit`. */
  dueLanes(o: { after?: LaneCursor; atMost?: LaneCursor; limit: number }): Promise<LaneCursor[]>;
  /** One candidate read of a lane (both branches, `kind NOT IN (:full)`, runs with no lease), in the take's total order. */
  candidates(orgId: string, full: readonly string[], c: number): Promise<Candidate[]>;
  /** THE RECOMPUTE in its own transaction (the lane row SKIP LOCKED; the two MINs; the least, or NULL). */
  recompute(orgId: string): Promise<void>;
  expiredLeases(limit: number): Promise<LeaseRow[]>;
  leaseProcesses(): Promise<string[]>;
  leasesOfProcess(processId: string, limit: number): Promise<LeaseRow[]>;
  /** The reclaim's plain read of the run lookup: the run's running job. */
  runningJobOf(orgId: string, runId: string): Promise<FullKey | undefined>;
  batchItems(orgId: string, batchId: string): Promise<{ itemKey: string; runId: string }[]>;
  purgingBatches(orgId: string, limit: number): Promise<string[]>;
  /** An item run's removal (T-DEL as an OWNER deletion: not refused by the hold) with its `batch_items` row, one transaction. */
  removeItemRun(orgId: string, batchId: string, itemKey: string, runId: string, sides: SidesByRun, ttlMs: number | undefined): Promise<'deleted' | 'gone'>;
}

/** A rollback that answers: the path's transaction is rolled back and the value returned (first wins, a lost race). */
class Rollback<T> { constructor(readonly value: T) {} }
async function answerOf<T>(p: Promise<T>): Promise<T> {
  try { return await p; } catch (e) { if (e instanceof Rollback) return e.value as T; throw e; }
}

const callerOfJob = (orgId: string, kind: JobOwnerKind, ownerKey: string): Caller => ownerOfRow(orgId, kind, ownerKey === '' ? null : ownerKey);
const subjectOf = (ownerKey: string): string | undefined => (ownerKey === '' ? undefined : ownerKey);
const keyOf = (r: FullKey): FullKey => ({ orgId: r.orgId, ownerKey: r.ownerKey, jobId: r.jobId });

// ── enqueue ─────────────────────────────────────────────────────────────────────────────────────────

export interface EnqueueValues extends FullKey {
  readonly ownerKind: JobOwnerKind;
  readonly kind: string;
  readonly payload: unknown;
  readonly payloadFp: Uint8Array | null;
  readonly runId: string;
  readonly runAtMs: number | null;
  readonly maxDepth?: number;
}

/** The lane an enqueue ensured is gone by its transaction (a purge took it in between): the path ensures it again. */
class LaneGone { constructor(readonly orgId: string) {} }
const LANE_TRIES = 3;

/**
 * The lane statement found no lane: the owner's marks say why. A `purging` organization (or an erasing person) refuses
 * with its own state; otherwise the purge that took the lane has ended, and the path ensures the lane again (LaneGone).
 */
async function laneGone(t: QueueTx, orgId: string, ownerKey: string): Promise<never> {
  refuseMarked(orgId, await t.marks(orgId, subjectOf(ownerKey)), subjectOf(ownerKey));
  throw new LaneGone(orgId);
}

/** The lanes ensured, then the transaction; a lane gone in between is ensured again, at most LANE_TRIES times. */
async function withLanes<T>(e: QueueEngine, orgIds: readonly string[], run: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    for (const orgId of orgIds) await e.ensureLane(orgId);
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof LaneGone)) throw err;
      if (i + 1 >= LANE_TRIES) throw new OwnerMarkPendingError(err.orgId, '', 'missing');
    }
  }
}

/** "enqueue a job" inside its transaction: steps (1)–(7) of §5 ENQUEUE (2). A FIRST-WINS existing key rolls back with its answer. */
async function enqueueIn(t: QueueTx, v: EnqueueValues): Promise<EnqueueJobAnswer> {
  const seq = await t.laneEnqueue(v.orgId, v.runAtMs, true);
  if (seq === undefined) return laneGone(t, v.orgId, v.ownerKey);
  // A `purged` organization is opened here as a new tenancy (its purge mark kept), in this transaction.
  const marks = await t.marks(v.orgId, subjectOf(v.ownerKey));
  refuseMarked(v.orgId, marks, subjectOf(v.ownerKey));
  const adopted = marks.organization?.adoptedRoot ?? false;
  // (3) An own hit refuses here; a root hit waits for step (7) (PL44, PL65h).
  const first = await t.tombstone(v.orgId, v.runId, adopted);
  if (first.own) tombstoneAnswer(v.runId, { own: first.own }, false, false);
  const existing = await t.readJob(v);
  if (existing) throw new Rollback<EnqueueJobAnswer>({ outcome: 'existed', jobId: v.jobId, runId: existing.runId, kind: existing.kind, payloadFp: existing.payloadFp });
  if (v.maxDepth !== undefined) {
    const depth = await t.depth(v.orgId, v.maxDepth);
    if (depth >= v.maxDepth) throw new JobDepthRefusedError({ type: v.kind, depth, maxDepth: v.maxDepth });
  }
  await t.insertJob({ ...v, seq });
  await holdNamedRun(t, v.orgId, v.runId, adopted);
  return { outcome: 'enqueued', jobId: v.jobId, runId: v.runId };
}

/** ENQUEUE step (7): the run's hold under its lock, its thread `FOR SHARE`; 0 rows → THE TOMBSTONE CHECK again (QA3). */
async function holdNamedRun(t: QueueTx, orgId: string, runId: string, adopted: boolean): Promise<void> {
  const run = await t.holdRun(orgId, runId);
  if (!run) {
    tombstoneAnswer(runId, await t.tombstone(orgId, runId, adopted), false, false);
    return;
  }
  if (run.threadId !== null) {
    const state = await t.threadState(orgId, run.threadId);
    if (state === 'deleting') throw new ThreadNotLiveError(run.threadId, state);
  }
}

export async function enqueuePath(e: QueueEngine, v: EnqueueValues): Promise<EnqueueJobAnswer> {
  return withLanes(e, [v.orgId], () => answerOf(e.tx('queue.enqueueJob', (t) => enqueueIn(t, v))));
}

/**
 * "enqueue jobs" (`enqueueMany`): every job's enqueue in ONE transaction — all written, or (any refusal) none. The lock
 * order is enqueue's: every lane of the call first (each ensured by its own statement, then locked in key order), then
 * per job, in call order, the owner's marks, THE TOMBSTONE CHECK, first wins on the key (an existing key, or a repeat
 * within the call, answers `existed` and writes nothing for that job), the lane statement, the depth (the call's own
 * jobs written before it counted), the insert, the run's hold.
 */
export async function enqueueManyPath(e: QueueEngine, vs: readonly EnqueueValues[]): Promise<EnqueueJobAnswer[]> {
  if (!vs.length) return [];
  const orgs = [...new Set(vs.map((v) => v.orgId))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return withLanes(e, orgs, () => e.tx('queue.enqueueJobs', async (t) => {
    for (const orgId of orgs) await t.lockLane(orgId);
    const out: EnqueueJobAnswer[] = [];
    for (const v of vs) {
      const marks = await t.marks(v.orgId, subjectOf(v.ownerKey));
      refuseMarked(v.orgId, marks, subjectOf(v.ownerKey));
      const adopted = marks.organization?.adoptedRoot ?? false;
      const first = await t.tombstone(v.orgId, v.runId, adopted);
      if (first.own) tombstoneAnswer(v.runId, { own: first.own }, false, false);
      const existing = await t.readJob(v);
      if (existing) { out.push({ outcome: 'existed', jobId: v.jobId, runId: existing.runId, kind: existing.kind, payloadFp: existing.payloadFp }); continue; }
      const seq = await t.laneEnqueue(v.orgId, v.runAtMs, true);
      if (seq === undefined) return laneGone(t, v.orgId, v.ownerKey);
      if (v.maxDepth !== undefined) {
        const depth = await t.depth(v.orgId, v.maxDepth);
        if (depth >= v.maxDepth) throw new JobDepthRefusedError({ type: v.kind, depth, maxDepth: v.maxDepth });
      }
      await t.insertJob({ ...v, seq });
      await holdNamedRun(t, v.orgId, v.runId, adopted);
      out.push({ outcome: 'enqueued', jobId: v.jobId, runId: v.runId });
    }
    return out;
    }));
}

export async function retryPath(e: QueueEngine, k: FullKey, o: { maxDepth?: number; newRun: boolean }): Promise<string | null> {
  const dead = await e.readJob(k);
  if (!dead || (dead.status !== 'failed' && dead.status !== 'in-doubt')) return null;
  const jobId = randomUUID();
  const a = await enqueuePath(e, {
    orgId: k.orgId, ownerKey: k.ownerKey, jobId, ownerKind: dead.ownerKind, kind: dead.kind, payload: dead.payload, payloadFp: null,
    runId: o.newRun ? defaultJobRunId(k.orgId, k.ownerKey, jobId) : dead.runId, runAtMs: null, ...(o.maxDepth !== undefined ? { maxDepth: o.maxDepth } : {}),
  });
  return a.jobId;
}

/** `moveJob`: the new lane's statement first (a live copy), the old row, the copy, the `runs` rows ascending, the copy's thread. */
export async function movePath(e: QueueEngine, jobId: string, to: { orgId: string; ownerKey: string; ownerKind: JobOwnerKind; runAtMs: number | null }): Promise<string | null> {
  const from: FullKey = { orgId: '', ownerKey: '', jobId };
  const seen = await e.readJob(from);
  if (!seen) return null;
  // The copy, live or finished, takes its `seq` from the new lane: the lane is ensured either way (a finished job moved
  // into an organization with no lane yet opens it, as an enqueue does); a lane gone in between says why by the marks.
  return withLanes(e, [to.orgId], () => answerOf(e.tx('queue.moveJob', async (t) => {
    const live = isLive(seen.status);
    const seq = await t.laneEnqueue(to.orgId, to.runAtMs, live);
    if (seq === undefined) return laneGone(t, to.orgId, to.ownerKey);
    const marks = await t.marks(to.orgId, subjectOf(to.ownerKey));
    refuseMarked(to.orgId, marks, subjectOf(to.ownerKey));
    const old = await t.lockJob(from);
    if (!old) throw new Rollback<string | null>(null);
    const copyKey: FullKey = { orgId: to.orgId, ownerKey: to.ownerKey, jobId };
    if (await t.readJob(copyKey)) throw new Rollback<string | null>(jobId);
    const moved = isLive(old.status);
    const copyRun = defaultJobRunId(to.orgId, to.ownerKey, jobId);
    const adopted = marks.organization?.adoptedRoot ?? false;
    const first = await t.tombstone(to.orgId, copyRun, adopted);
    if (first.own) tombstoneAnswer(copyRun, { own: first.own }, false, false);
    if (moved) await t.finish(from, LIVE, 'moved');
    await t.insertJob({
      ...copyKey, ownerKind: to.ownerKind, kind: old.kind, payload: old.payload, payloadFp: old.payloadFp, runId: copyRun, seq, runAtMs: to.runAtMs,
      copy: { from, status: moved ? 'pending' : old.status, attempts: old.attempts },
    });
    // The `runs` rows in ascending `(org_id, run_id)`; the copy's thread after all of them.
    const rows = [...(moved ? [{ orgId: '', runId: old.runId, end: true }] : []), { orgId: to.orgId, runId: copyRun, end: false }]
      .sort((a, b) => (a.orgId + '\u0000' + a.runId < b.orgId + '\u0000' + b.runId ? -1 : 1));
    let thread: string | null = null;
    for (const r of rows) {
      // The old record, never started, ends `canceled` naming the copy's run (in this transaction); the copy's record
      // is `pending` and takes the job's ending later.
      if (r.end) { await t.endRun(r.orgId, r.runId, { status: 'canceled', reason: { kind: 'job_moved', to: copyRun } }); continue; }
      if (!moved) continue; // a finished copy sets no flag (QA11)
      const held = await t.holdRun(r.orgId, r.runId);
      if (!held) tombstoneAnswer(copyRun, await t.tombstone(to.orgId, copyRun, adopted), false, false);
      else thread = held.threadId;
    }
    if (thread !== null) {
      const state = await t.threadState(to.orgId, thread);
      if (state === 'deleting') throw new ThreadNotLiveError(thread, state);
    }
    return jobId;
  })));
}

// ── the take ────────────────────────────────────────────────────────────────────────────────────────

export interface TakeOptions {
  readonly owner: string;
  readonly processId?: string;
  readonly holdId?: string;
  readonly leaseMs: number;
  readonly limits: Readonly<Record<string, number>>;
  readonly cursor?: LaneCursor;
  readonly lanesPerRead?: number;
  readonly candidates?: number;
  readonly slotTries?: number;
}

const LOST = Symbol('lost race');
const CANCELED = Symbol('its run was canceled');
class FullKind { constructor(readonly kind: string) {} }

type TryResult = { kind: 'taken'; job: TakenJob } | { kind: 'skip' } | { kind: 'full'; of: string } | { kind: 'ended'; reason: JobRunGone };

function shuffled(ns: number[]): number[] {
  for (let i = ns.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ns[i], ns[j]] = [ns[j]!, ns[i]!]; }
  return ns;
}

/** One candidate's take: claim, marks, birth, THE TOMBSTONE CHECK, lease, slot, in one transaction. */
async function tryTake(e: QueueEngine, orgId: string, c: Candidate, o: TakeOptions): Promise<TryResult> {
  const key: FullKey = { orgId, ownerKey: c.ownerKey, jobId: c.jobId };
  const token = randomUUID();
  try {
    return await e.tx('queue.takeJob', async (t): Promise<TryResult> => {
      const row = await t.claim(key, c.status);
      if (!row) return { kind: 'skip' };
      const marks = await t.marks(orgId, subjectOf(row.ownerKey));
      // An owner being erased or purged: its erasure deletes the job; nothing is born for it.
      if (marks.person?.state === 'erasing' || (marks.organization && marks.organization.status !== 'active')) throw LOST;
      const caller = callerOfJob(orgId, row.ownerKind, row.ownerKey);
      const born = await t.birthRun(orgId, row.runId, caller);
      tombstoneAnswer(row.runId, await t.tombstone(orgId, row.runId, marks.organization?.adoptedRoot ?? false), born === 'existed', false);
      // A CANCELED RUN IS NEVER RUN AGAIN: neither is the job that is that run, whatever its handler would have called.
      if (born === 'existed' && (await t.runCanceled(orgId, row.runId))) throw CANCELED;
      const take: LeaseTake = { owner: o.owner, ...(o.processId !== undefined ? { processId: o.processId } : {}), ...(o.holdId !== undefined ? { holdId: o.holdId } : {}), token, ttlMs: o.leaseMs };
      if ((await t.takeLease(orgId, row.runId, take)) === 'held') throw LOST;
      const limit = o.limits[row.kind];
      let slot: number | undefined;
      if (limit !== undefined) {
        const rows = await t.slots(row.kind);
        if (rows.filter((r) => r.live).length >= limit) throw new FullKind(row.kind);
        const byNo = new Map(rows.map((r) => [r.slot, r]));
        const free = shuffled(Array.from({ length: limit }, (_, n) => n).filter((n) => !byNo.get(n)?.live));
        for (const n of free.slice(0, o.slotTries ?? SLOT_TRIES)) {
          if (await t.takeSlot(row.kind, n, byNo.get(n)?.token, { orgId, runId: row.runId, ...take })) { slot = n; break; }
        }
        if (slot === undefined) throw LOST;
      }
      return { kind: 'taken', job: { ...keyOf(row), kind: row.kind, payload: row.payload, runId: row.runId, ownerKind: row.ownerKind, caller, attempts: row.attempts, token, ...(slot !== undefined ? { slot } : {}) } };
    });
  } catch (err) {
    if (err === LOST) return { kind: 'skip' };
    if (err === CANCELED) {
      const ended = await e.tx('queue.takeJob', async (t) => {
        const row = await t.lockJob(key);
        if (!row || !(await t.finish(key, [c.status], 'cancelled', { lastError: 'run_canceled' }))) return false;
        await t.endRun(orgId, row.runId, { status: 'canceled' });
        return true;
      });
      return ended ? { kind: 'ended', reason: 'run_canceled' } : { kind: 'skip' };
    }
    if (err instanceof FullKind) return { kind: 'full', of: err.kind };
    const reason = err instanceof RunErasedError ? 'run_erased' as const : (err as { name?: string })?.name === 'RunSweptError' ? 'run_swept' as const : undefined;
    if (!reason) throw err;
    // The ending after a take met a tombstone: the job row only, gated by `status = :read`. An erased run was deleted on
    // purpose, so its job is `cancelled`; a swept one had work nobody asked to stop.
    const ended = await e.tx('queue.takeJob', (t) => t.finish(key, [c.status], reason === 'run_erased' ? 'cancelled' : 'failed', { lastError: reason }));
    return ended ? { kind: 'ended', reason } : { kind: 'skip' };
  }
}

export async function takePath(e: QueueEngine, o: TakeOptions): Promise<TakeJobAnswer> {
  const b = o.lanesPerRead ?? LANES_PER_READ;
  const cMax = o.candidates ?? CANDIDATES;
  const full = new Set(Object.keys(o.limits).length ? await e.fullKinds(o.limits) : []);
  const ended: { orgId: string; ownerKey: string; jobId: string; reason: JobRunGone }[] = [];
  let passed = 0;
  let cursor = o.cursor;
  if (!cursor) {
    // THE FIRST CURSOR (D10): a due lane picked at random from the first sample.
    const sample = await e.dueLanes({ limit: b });
    if (!sample.length) return { passedLanes: 0, fullKinds: [...full], ended };
    // Range 1 starts at the pick: the cursor is the key just before it (none: the pass starts at the index's start).
    const at = Math.floor(Math.random() * sample.length);
    cursor = at > 0 ? sample[at - 1] : undefined;
  }
  const S = cursor;
  const visit = async (lane: LaneCursor): Promise<TakenJob | undefined> => {
    for (let repeats = 0; ; repeats++) {
      const cands = (await e.candidates(lane.orgId, [...full], cMax)).filter((x) => !full.has(x.kind));
      if (!cands.length) {
        if (!full.size) await e.recompute(lane.orgId);
        passed++;
        return undefined;
      }
      let grew = false;
      for (const cand of cands) {
        if (full.has(cand.kind)) continue;
        const r = await tryTake(e, lane.orgId, cand, o);
        if (r.kind === 'taken') return r.job;
        if (r.kind === 'full') { full.add(r.of); grew = true; }
        if (r.kind === 'ended') ended.push({ orgId: lane.orgId, ownerKey: cand.ownerKey, jobId: cand.jobId, reason: r.reason });
      }
      if (!grew || repeats + 1 >= cMax) { passed++; return undefined; }
    }
  };
  // RANGE 1: keys after S; RANGE 2: keys at or below S (wrap once). The pass ends at its first take.
  for (const range of [1, 2] as const) {
    if (range === 2 && S === undefined) break;
    let after: LaneCursor | undefined = range === 1 ? S : undefined;
    for (;;) {
      const lanes = await e.dueLanes({ ...(after ? { after } : {}), ...(range === 2 ? { atMost: S } : {}), limit: b });
      for (const lane of lanes) {
        cursor = lane;
        const job = await visit(lane);
        if (job) return { job, cursor: lane, passedLanes: passed, fullKinds: [...full], ended };
      }
      if (lanes.length < b) break;
      after = lanes[lanes.length - 1];
    }
  }
  return { ...(cursor ? { cursor } : {}), passedLanes: passed, fullKinds: [...full], ended };
}

// ── the endings ─────────────────────────────────────────────────────────────────────────────────────

export async function endPath(e: QueueEngine, k: FullKey, runId: string, kind: string, token: string, ending: JobEnding): Promise<EndJobAnswer> {
  return answerOf(e.tx('queue.endJob', async (t): Promise<EndJobAnswer> => {
    const row = await t.lockJob(k);
    if (ending.kind === 'done') {
      // A FACT (K5): not gated; from a live status or `cancelled` with the `runs` write, from `failed`/`in-doubt` without.
      let out: EndJobAnswer = row ? 'kept' : 'no-job';
      if (row && (isLive(row.status) || row.status === 'cancelled')) {
        await t.finish(k, [row.status], 'done');
        // A job done whose run it never started (a plain job, no `ctx.run`): the job's run IS its work, `completed`.
        await t.endRun(k.orgId, row.runId, { status: 'completed' });
        out = 'written';
      } else if (row && (row.status === 'failed' || row.status === 'in-doubt')) {
        await t.finish(k, [row.status], 'done');
        out = 'written';
      }
      await t.dropLease(k.orgId, row?.runId ?? runId, token);
      await t.dropSlot(row?.kind ?? kind, token);
      return out;
    }
    let out: EndJobAnswer = row ? 'kept' : 'no-job';
    if (row?.status === 'running') {
      // THE JOB'S OWN RUN DECIDES (never another run its handler called): canceled, no attempt can run it again, so a
      // failed attempt over it is its cancel, not a retry nor a dead letter.
      const canceled = ending.kind === 'cancel' || ((ending.kind === 'fail' || ending.kind === 'retry') && (await t.runCanceled(k.orgId, row.runId)));
      if (canceled) {
        await t.finish(k, ['running'], 'cancelled', { lastError: ending.kind === 'cancel' || ending.kind === 'fail' ? ending.error : 'run_canceled' });
        await t.endRun(k.orgId, row.runId, { status: 'canceled' });
      } else if (ending.kind === 'fail') {
        await t.finish(k, ['running'], 'failed', { lastError: ending.error, ...(ending.backoffMs !== undefined ? { backoffMs: ending.backoffMs } : {}) });
        await t.endRun(k.orgId, row.runId, { status: 'failed', error: ending.error });
      } else {
        const place = putBackOf(ending, row.attempts);
        await t.putBack(k, place);
        await t.lockLane(k.orgId);
        await t.lowerLane(k, laneTimeColumn(place.status));
      }
      out = 'written';
    } else if (row?.status === 'cancelled') {
      // A holder that finds its job cancelled (D6) writes the run's row as the job's final ending.
      await t.endRun(k.orgId, row.runId, { status: 'canceled' });
    }
    // THE HOLDER'S GATE: the holder's own lease, by token; 0 rolls the whole transaction back.
    if (!(await t.dropLease(k.orgId, row?.runId ?? runId, token))) throw new Rollback<EndJobAnswer>('lost');
    await t.dropSlot(row?.kind ?? kind, token);
    return out;
  }));
}

export async function renewPath(e: QueueEngine, k: FullKey, runId: string, token: string, ttlMs: number): Promise<RenewJobLeaseAnswer> {
  return e.tx('queue.renewJobLease', async (t) => {
    if (!(await t.renewLease(k.orgId, runId, token, ttlMs))) return 'lost';
    const row = await t.readJob(k);
    if (!row) return 'gone';
    if (row.status === 'cancelled') return 'cancelled';
    if (row.status === 'done') return 'done';
    return 'renewed';
  });
}

export async function cancelJobPath(e: QueueEngine, k: FullKey): Promise<boolean> {
  return e.tx('queue.cancelJob', async (t) => {
    const row = await t.lockJob(k);
    if (!row || !isLive(row.status)) return false;
    if (!(await t.finish(k, [row.status], 'cancelled'))) return false;
    // Of a job not running: a FINAL ending. Of a running job: the job row only (its holder or the reclaim clears the flag).
    if (row.status !== 'running') await t.endRun(k.orgId, row.runId, { status: 'canceled' });
    return true;
  });
}

export async function reclaimPath(e: QueueEngine, o: { maxAttempts: number; keepPlace: KeepPlace; backoffMs: number; isDead?: (p: string) => Promise<boolean>; limit: number }): Promise<ReclaimJobsAnswer> {
  const out = { putBack: [] as string[], inDoubt: [] as string[], freed: [] as string[] };
  const seen = new Set<string>();
  const cands: Array<LeaseRow & { dead: boolean }> = [];
  const judged = new Map<string, boolean>();
  const isDead = async (p: string): Promise<boolean> => {
    let d = judged.get(p);
    if (d === undefined) judged.set(p, (d = await o.isDead!(p)));
    return d;
  };
  for (const l of await e.expiredLeases(o.limit)) {
    // 0.18's rule, as the scheduler's fire holds (F10): a live process that stopped renewing (frozen) keeps its lease;
    // an expired lease is reclaimed by age only with no liveness to ask, or when it names no process.
    if (o.isDead && l.processId !== null && !(await isDead(l.processId))) continue;
    seen.add(`${l.orgId}\u0000${l.runId}`);
    cands.push({ ...l, dead: false });
  }
  if (o.isDead) {
    for (const p of await e.leaseProcesses()) {
      if (!(await isDead(p))) continue;
      for (const l of await e.leasesOfProcess(p, o.limit)) if (!seen.has(`${l.orgId}\u0000${l.runId}`)) cands.push({ ...l, dead: true });
    }
  }
  for (const l of cands) {
    const job = await e.runningJobOf(l.orgId, l.runId);
    const r = await e.tx('queue.reclaimJobs', async (t) => {
      const row = job ? await t.lockJob(job) : undefined;
      const running = row?.status === 'running';
      const putBack = running && row!.attempts < o.maxAttempts;
      if (putBack) await t.lockLane(l.orgId);
      await t.lockRun(l.orgId, l.runId);
      if (!(await t.dropLease(l.orgId, l.runId, l.token, { expiresAt: l.expiresAt, dead: l.dead }))) return undefined;
      await t.dropSlot(row?.kind, l.token);
      if (running && putBack) {
        const place = retryPlace(row!.attempts, o.backoffMs, o.keepPlace);
        await t.putBack(row!, place);
        await t.lowerLane(row!, laneTimeColumn(place.status));
        return 'putBack' as const;
      }
      if (running) {
        await t.finish(row!, ['running'], 'in-doubt', { lastError: inDoubtText(row!.attempts) });
        await t.endRun(l.orgId, l.runId, { status: 'failed', error: inDoubtText(row!.attempts) });
        return 'inDoubt' as const;
      }
      // No running job left: a record its job never started takes the ending of the job it belonged to.
      await t.endRun(l.orgId, l.runId, endingOfJob(await t.lastJobOfRun(l.orgId, l.runId)));
      return 'freed' as const;
    });
    if (r) out[r].push(job ? job.jobId : l.runId);
  }
  return out;
}

/**
 * The ending a finished job gives the run record it opened and never started: `done` completed, `failed` and
 * `in-doubt` failed with the job's error, `cancelled` canceled; no job row left: canceled, the reason naming that the
 * job was removed. A live or moved job gives none (a live one keeps the record; a moved one's record was ended `canceled` by the move).
 */
function endingOfJob(job: { readonly status: JobStatus; readonly lastError: string | null } | undefined): PendingEnding | undefined {
  if (!job) return { status: 'canceled', reason: { kind: 'job_removed' } };
  switch (job.status) {
    case 'done': return { status: 'completed' };
    case 'failed': case 'in-doubt': return { status: 'failed', error: job.lastError ?? 'the job failed' };
    case 'cancelled': return { status: 'canceled' };
    default: return undefined;
  }
}

// ── batches ─────────────────────────────────────────────────────────────────────────────────────────

export async function planBatchPath(e: QueueEngine, orgId: string, v: { batchId: string; subjectId: string | null; ownerKind: JobOwnerKind; token: string; items: readonly BatchItemPlan[] }): Promise<PlanBatchAnswer> {
  return e.tx('queue.planBatch', async (t) => {
    const row = await t.takeBatch(orgId, v.batchId, v);
    if (row.state === 'purging') throw new BatchPurgeUnfinishedError(v.batchId);
    const marks = await t.marks(orgId, v.subjectId ?? undefined);
    refuseMarked(orgId, marks, v.subjectId ?? undefined);
    if (await t.batchTombstone(orgId, v.batchId, marks.organization?.adoptedRoot ?? false)) throw new BatchPurgedError(v.batchId);
    if (!row.inserted && row.token !== v.token) {
      throw new BatchPlanMismatchError(
        `@gnldev/durable: batch '${v.batchId}' was already started with a DIFFERENT plan (${row.token} != ${v.token}) — one batchId carries one plan; use a fresh batchId for a changed list.`,
        { batchId: v.batchId, ...(row.token !== null ? { expectedToken: row.token } : {}), actualToken: v.token },
      );
    }
    for (const item of [...v.items].sort((a, b) => (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0))) await t.insertItem(orgId, v.batchId, item);
    return row.inserted ? 'planned' : 'replay';
  });
}

export async function birthItemPath(e: QueueEngine, orgId: string, batchId: string, itemKey: string, caller: Caller): Promise<BirthBatchItemAnswer> {
  return e.tx('queue.birthBatchItem', async (t): Promise<BirthBatchItemAnswer> => {
    const b = await t.shareBatch(orgId, batchId);
    if (!b) return 'gone';
    if (b.state === 'purging') throw new BatchPurgeUnfinishedError(batchId);
    const item = await t.lockItem(orgId, batchId, itemKey);
    if (!item) return 'gone';
    const subjectId = caller.kind === 'user' ? caller.id : undefined;
    const marks = await t.marks(orgId, subjectId);
    refuseMarked(orgId, marks, subjectId);
    const born = await t.birthRun(orgId, item.runId, caller);
    tombstoneAnswer(item.runId, await t.tombstone(orgId, item.runId, marks.organization?.adoptedRoot ?? false), born === 'existed', false);
    return born;
  });
}

export async function reportBatchPath(e: QueueEngine, orgId: string, batchId: string, items: readonly { itemKey: string; outcome: string; detail?: string }[]): Promise<boolean> {
  return answerOf(e.tx('queue.reportBatch', async (t) => {
    if (!(await t.touchBatch(orgId, batchId))) throw new Rollback(false);
    for (const i of items) await t.reportItem(orgId, batchId, i.itemKey, i.outcome, i.detail ?? null);
    return true;
  }));
}

/** `purgeBatch` steps (2) and (3): the item runs with their rows, then the `batches` row with the tombstone's expiry. */
async function finishBatchPurge(e: QueueEngine, orgId: string, batchId: string, ttlMs: number | undefined, sides: SidesByRun): Promise<string[]> {
  const deleted: string[] = [];
  for (const it of await e.batchItems(orgId, batchId)) {
    if ((await e.removeItemRun(orgId, batchId, it.itemKey, it.runId, sides, ttlMs)) === 'deleted') deleted.push(it.runId);
  }
  await e.tx('queue.purgeBatch', (t) => t.endBatchPurge(orgId, batchId, ttlMs));
  return deleted;
}

export async function purgeBatchPath(e: QueueEngine, orgId: string, batchId: string, ttlMs: number | undefined, sides: SidesByRun): Promise<string[]> {
  await e.tx('queue.purgeBatch', async (t) => {
    await t.purgingBatch(orgId, batchId);
    const marks = await t.marks(orgId, undefined);
    if (marks.organization && marks.organization.status !== 'active') throw new RunOwnerDeletedError(orgId, '', marks.organization.status);
    await t.insertBatchTombstone(orgId, batchId);
  });
  return finishBatchPurge(e, orgId, batchId, ttlMs, sides);
}

export async function passBatchPurgesPath(e: QueueEngine, orgs: readonly string[], ttlMs: number | undefined, sides: SidesByRun): Promise<string[]> {
  const finished: string[] = [];
  for (const orgId of orgs) {
    for (const batchId of await e.purgingBatches(orgId, 100)) {
      await finishBatchPurge(e, orgId, batchId, ttlMs, sides);
      finished.push(batchId);
    }
  }
  return finished;
}

export { KEEP_PLACE_DEFAULT };

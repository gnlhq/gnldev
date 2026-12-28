// "cancel", "purge a run" and the retention sweep (§8 D:6148–6149, §7 "purge a run", §4.1 retention), ONCE for every
// store, over the in-transaction statements of one engine family (`CancelTx`: sql.ts for Postgres, MySQL, MariaDB and
// SQLite; mongo.ts for MongoDB). The path decides; the engine family only binds and runs the statements.
//
// CANCEL, in TWO STEPS (ruling NR6). STEP 1, its own transaction, the run's `runs` row only `FOR UPDATE`: the flag
// (first wins; a workflow cancel overwrites, PL56j), `cancel_cascade_at` left NULL (the cascade PENDING), and for an
// open outcome the ending by R5 with THE ENDING PACKAGE's tail (THE EXECUTOR'S RECORD OUTLIVES THE ENDING, the
// counts, the status, the feed LAST). STEP 2, the cascade's batches: the batch's caller's lock rows in ascending
// `run_id`, then its `runs` rows in ascending `run_id` (the parent is NOT locked before a child that sorts before it),
// THE ENDING PACKAGE at its final level on the parent, and on each direct DELEGATED child without a FINAL ENDING
// (failed ones included, Z9): A DELEGATED CHILD first (the parent's delegating call, A5c `delegatedChildIn`), the flag
// (`{ kind: 'parent_canceled' }`, `parent`), the ending by R5, THE ENDING PACKAGE; the stamp in the batch that leaves
// no unfinished direct child. The cancel call runs STEP 2 for the run and then for each descendant it canceled, level
// by level; the maintenance pass finishes a PENDING run after a crash.
//
// A RUN'S REMOVAL (T-DEL, children first: ONE transaction per tree, a purge's and retention's; a batch item's run in one with
// its item's row): A PENDING CASCADE RUNS FIRST (PF10, its own
// transactions); then, in the run's transaction: its caller's lock row, A DELEGATED CHILD (its parent's delegating
// call, both `runs` rows in ascending `run_id`), the run's row under its lock checked again (a held run stops a purge,
// a moved one is kept by retention), THE ENDING PACKAGE at its final level with its DELETION PART (Z7: the call-mode
// side rows by state), the run's own child rows, THE WINDOW'S ROWS by THE TABLE (W29: every request-window ROW one of
// its mirrors says it EXECUTED, whatever the ROW holds now; W30 when it is a request root: its whole request window,
// every state, with the request's side and mark rows; its own `run` scope's marks), the late reports with them, its
// request's totals and slots, its `run_details`, `ext_records` and `run_changes`, the `runs` row by its key with the
// pick's whole condition, its status count, and its TOMBSTONE (`erased` for an operator's purge, `swept` for retention:
// THE TOMBSTONE RULE, PL118f). No thread or cross-run ROW is touched (rows 3.3, 4.3).
import { createHash } from 'node:crypto';
import { PurgeUnfinishedRunError, RunHeldByOwnerError, SweepPreviewRefusedError } from '../errors.js';
import type { RunStatus, StartedBy } from '../admission/types.js';
import { deriveStatus, stillWaits } from '../admission/rules.js';
import type { FinalEndingReport, SidesByCall } from '../endings/package-sql.js';
import type { TombstoneWrite } from '../owners/types.js';
import type { CanceledBy, CascadeReport, RunHolders, SidesByRun, SweepPreviewResult, SweepFailure, SweepPreviewRun, SweepRunsInput, SweepRunsResult, UnfinishedRun, WaitingRun, WaitsFor } from './types.js';

/** A run's row as the cancel's and the removal's statements read it. */
export interface CancelRun {
  readonly runId: string;
  /** Its kind is `workflow`: a status and a suspend point of its own beside the outcome. */
  readonly workflow: boolean;
  readonly canceled: boolean;
  readonly cascadeDone: boolean;
  readonly outcome: string | null;
  readonly suspended: number;
  /** The part of `suspended` its waiting delegated children hold (`runs.waiting_children`). */
  readonly waitingChildren: number;
  readonly status: RunStatus;
  readonly startedBy: StartedBy;
  readonly parentRunId: string | null;
  readonly requestRootId: string;
  readonly familyRootId: string;
  readonly held: boolean;
  readonly ownerRecorded: boolean;
  readonly admitted: boolean;
  /** `ended_at` is set (a run that is `running` again may still carry an older version's). */
  readonly endedAt: boolean;
  /** Its attempt (`attempt_epoch`): a run entered again has another. */
  readonly epoch: number;
  /** Who executes it (`holder_hold_id`), or null. */
  readonly hold: string | null;
  /** `last_activity_at`, display milliseconds. */
  readonly lastActivity: number;
}

/** A request-window ROW's key as a mirror names it (`source_*`), the digest as stored. */
export interface RowKey { readonly scopeKind: string; readonly scopeId: string; readonly toolName: string; readonly keyHash: Buffer }

/**
 * A RUN IS DUE BY ITS OWN AGE: ended, its ending past `horizonMs`; never ended, its last activity past it; or, given
 * `waitingMs` (`suspendedTtlMs`), waiting on a person with its last activity past that. A tree goes when every run in it is due.
 */
export interface Due { readonly horizonMs: number; readonly waitingMs?: number; readonly nowMs?: number }

/** Which pick a retention delete repeats in its own condition (THE DELETE CARRIES THE PICK'S WHOLE CONDITION, PL62d). */
export type Repeat =
  /** An operator's purge, an erasure: no condition but the key (a purge's held test is the path's, under the lock). */
  | { readonly kind: 'purge' }
  /** A run of a swept tree: `held_by_owner = false AND owner_recorded = true`; `due`: its own age. */
  | { readonly kind: 'descendant'; readonly due?: Due }
  /** A picked run: the same, and its pick's own test against the store's clock (`ended_at`, `last_activity_at`, a birth record's `created_at`). */
  | { readonly kind: 'pick'; readonly pick: 'ended' | 'live' | 'birth'; readonly horizonMs: number; readonly nowMs?: number }
  /**
   * TODAY'S `suspendedTtlMs` RULE (`retention.ts:714-722`; ruled 29 Nov 2026): a run that waits on a person (suspended,
   * or an open outcome question) whose last activity is older than `suspendedTtlMs`, whatever the run horizon.
   */
  | { readonly kind: 'pick'; readonly pick: 'waiting'; readonly horizonMs: number; readonly nowMs?: number }
  /**
   * AN OWNER DELETION (plan A7; §5 `purgeBatch` (2)): a batch item's run, deleted with its `batch_items` row in the
   * same transaction (the item's row first: `batch_items` before `runs`, R13); not refused by `held_by_owner` (D2).
   */
  | { readonly kind: 'owner'; readonly batchId: string; readonly itemKey: string };

/** The statements of a whole tree's removal, each one for a table and a page of runs, never one for a run (tree-sql.ts, tree-mongo.ts). */
export interface TreeTx {
  /** A caller holds one of them now: their locks' and leases' rows (taken `FOR UPDATE`), not expired on the store's clock. */
  heldAny(ids: readonly string[]): Promise<boolean>;
  /** THE ENDING PACKAGE level 1 for them all: their callers' lock rows deleted. */
  dropLocks(ids: readonly string[]): Promise<void>;
  /**
   * The runs' rows `FOR UPDATE`, in ascending `run_id`. Not `wait`: undefined when another transaction holds one of them
   * (Postgres, MySQL, MariaDB: `SKIP LOCKED`; SQLite has one writer; MongoDB's fence never waits, a conflict runs the whole again).
   */
  lockTree(ids: readonly string[], wait: boolean): Promise<Map<string, CancelRun> | undefined>;
  /** Those of them whose ending may change a row that stays: a call that may hold a seat of a request rooted outside, or an outcome answered and not applied yet. */
  endsOutside(ids: readonly string[]): Promise<string[]>;
  /** W29's relation: the request-window ROWS their mirrors name them the executor of, in requests rooted outside (their own requests' go with their scope). */
  executedOutside(ids: readonly string[]): Promise<RowKey[]>;
  /** What a `swept` tombstone carries of a run's request, for those with a work key. */
  worksOf(ids: readonly string[]): Promise<Map<string, { readonly workKey: string | null; readonly workScopeKind: string | null }>>;
  /** Their rows in every table a removal deletes (rules.ts `REMOVED_TABLES`). `later`: only what no run's id leads to; the rest follows, and each run's `run_details` row, made where there is none, marks it. */
  deleteTreeRows(ids: readonly string[], later: boolean): Promise<void>;
  /** THE ROWS of `keys` (`kind = 'idem'`), whatever they hold, with their late reports. */
  deleteRows(keys: readonly RowKey[]): Promise<void>;
  /** The `runs` rows deleted by key (`retention`: and still not held, and stamped); how many went. */
  deleteRunRows(ids: readonly string[], retention: boolean): Promise<number>;
  /** The deleted runs taken off their status counts. */
  uncount(runs: readonly CancelRun[]): Promise<void>;
  tombstones(list: readonly TombstoneWrite[]): Promise<void>;
  /** The marks of rows still to go. */
  deleteDetails(ids: readonly string[]): Promise<void>;
  /** The fences of a removal in batches turned into the tombstones it owes, or deleted where it owes none. */
  closeTombstones(list: readonly TombstoneWrite[]): Promise<void>;
  dropTombstones(ids: readonly string[]): Promise<void>;
}

/** The in-transaction statements of one engine family. */
export interface CancelTx extends TreeTx {
  /** An OWNER DELETION's own row: the batch item's `batch_items` row, by its key. */
  deleteBatchItem(batchId: string, itemKey: string): Promise<void>;
  /** The runs' rows `FOR UPDATE`, in ascending `run_id` (MongoDB: each document's fence written). */
  lockRuns(ids: readonly string[]): Promise<Map<string, CancelRun>>;
  /** THE ENDING PACKAGE level 1: the run's caller's lock row deleted. */
  dropLock(runId: string): Promise<void>;
  /** The runs whose parent is one of `ids` (`delegatedOnly`, or of every kind), read in this transaction (the parents' rows are its own: an admission of a delegated child waits on them). */
  childrenOf(ids: readonly string[], delegatedOnly: boolean): Promise<string[]>;
  /** A caller holds the run now: its lock's or its lease's row (taken `FOR UPDATE`), not expired on the store's clock. */
  held(runId: string): Promise<boolean>;
  /** The flag, first wins (`WHERE canceled_at IS NULL`), or overwritten (`canceled_at`, `cancel_reason` only: PL56j); true when written. */
  flag(runId: string, reason: unknown, by: CanceledBy, overwrite: boolean): Promise<boolean>;
  /** The ending by R5 (`outcome = canceled` over NULL or `running`, `ended_at`); true when it matched. */
  endCanceled(runId: string): Promise<boolean>;
  /** A FAILED run given up for good (`openUnderPath`): `outcome = canceled` over `failed`, `ended_at` now, its error kept. True when it matched. */
  endFailedCanceled(runId: string): Promise<boolean>;
  /**
   * A canceled workflow run's own status with its cancel, whichever door canceled it: the wait of its current suspend point
   * (still `waiting`) `canceled` and off the run's `suspended_count` (the status count moved with it), `wf_status = to`,
   * `wf_step_id` kept. So the run reads canceled, and no waker asks it, without anyone calling the run again. `to` is what
   * the run's outcome says: `failed` for a run that keeps that ending under its parent's cancel.
   */
  endWorkflow(runId: string, to: 'canceled' | 'failed'): Promise<void>;
  /** THE ENDING PACKAGE at its final level (A5b `finalEndingIn`). */
  finalEnding(runId: string, sides: SidesByCall): Promise<FinalEndingReport>;
  /** THE ENDING PACKAGE's tail after an ending by R5 (A5b `endingTailIn`). */
  tail(runId: string, from: RunStatus): Promise<void>;
  /** A write of the run's row with no ending: `listed` per LD8, the status count from `from`, the feed LAST. */
  settle(runId: string, from: RunStatus): Promise<void>;
  /** A DELEGATED CHILD at its cancel or its deletion (A5c `delegatedChildIn`); `atMs`: a retention pass's `now`, the parent's new last activity. */
  delegatedChild(childRunId: string, atMs?: number): Promise<'settled' | 'none'>;
  /** THE CASCADE MARK: `cancel_cascade_at = now WHERE cancel_cascade_at IS NULL`. */
  stamp(runId: string): Promise<void>;
  /** Whether every one of `ids` that is there meets the condition. */
  allPicked(ids: readonly string[], repeat: Repeat): Promise<boolean>;
  /** A deleted run that waited leaves its delegating parent's wait (`carryWaitIn`), by its lineage: its own row is gone. */
  leaveParent(run: CancelRun): Promise<void>;
  /** Whether the locked row still meets the pick's condition (held, ghost, a birth record's age). */
  stillPicked(runId: string, repeat: Repeat): Promise<boolean>;
  /** Z7's DELETION PART for the run's CALL-MODE side rows (never a window's): by state, `erased` or deleted. */
  eraseSides(runId: string, sides: SidesByCall, deletedRoot: string | null): Promise<void>;
  /**
   * Q8 (§5 ERASURE): the unfinished jobs on `runIds` whose owner is not `subjectId` (a staff job on the person's thread;
   * `null`: every owner, an organization purge's), their job rows locked in key order and ended `cancelled` with the
   * erased mark (`last_error = 'run_erased'`, `finished_at`; gated by the status read; no lane row). 0 without the queue.
   */
  endOthersJobs(runIds: readonly string[], subjectId: string | null): Promise<number>;
}

/**
 * Retention's picks (`CancelEngine.pick`). `unended` takes nothing: it reads the runs `keepUnfinished` keeps, for the
 * report: past the horizon, started, with no recorded ending (`noEnding`), each the topmost open run of its tree.
 */
export type PickKind = 'ended' | 'live' | 'birth' | 'waiting' | 'unended';

/** A retention candidate, read with no row held. */
export interface Candidate {
  readonly runId: string;
  readonly held: boolean;
  readonly ownerRecorded: boolean;
  /** It waits on a person, or a run under it does (`suspended`), or an outcome question open (a `questions` row, or a call that awaits an answer, R21). */
  readonly waits: boolean;
  /** An outcome question of its own is open: whether a call of it took effect is not known. */
  readonly inDoubt: boolean;
  /** Its last activity is older than `suspendedTtlMs` (false when none is set). */
  readonly pastSuspendedTtl: boolean;
  /** Something waits at it or right under it, by its counters (`stillWaits`), whatever its status says: an ended run reads its ending. */
  readonly suspended: boolean;
  /** It has ended: `ended_at` is set and it is not `running` again (the waiting pick holds ended and never-ended runs). */
  readonly ended: boolean;
}

/** The plain reads and the transactions of one engine family, for one organization. */
export interface CancelEngine {
  read(runId: string): Promise<CancelRun | undefined>;
  /** The direct children by `(org_id, parent_run_id)`, ascending: every kind, or the DELEGATED ones with no FINAL ENDING. */
  children(runId: string, delegatedOpen: boolean): Promise<string[]>;
  /** The runs' rows, plain; a run that is not there is absent. */
  readMany(runIds: readonly string[]): Promise<Map<string, CancelRun>>;
  /** Their direct children, of every kind or (`delegatedOnly`) DELEGATED, any state, ascending. */
  childrenMany(runIds: readonly string[], delegatedOnly: boolean): Promise<Array<{ readonly runId: string; readonly parentRunId: string }>>;
  /**
   * Retention's picks: ended runs by `ended_at`, never-ended runs by the live set, birth records by `created_at`, and
   * (`waiting`, `horizonMs` = `suspendedTtlMs`) the admitted runs that wait on a person past `suspendedTtlMs`. A run to be
   * deleted is a TREE'S TOP: a delegated run whose parent's row is there goes with its parent, never by itself, so none
   * of those picks it. `ends` (`"end-first"`): a never-ended one is picked all the same, to be ended. In `run_id` order, at
   * most `limit` of them, those after `after` (`''`: from the first); fewer than `limit`: there are no more.
   * `keepsUnfinished`: the runs it keeps are left out BY THE STATEMENT, so the pass never reads them one by one: a run with
   * no ending from `live`, and from `ended` a run over a delegated run with none (one past `suspendedTtlMs` stays in).
   * `doubt` (`unended` alone): `only` those that are `inDoubt` and not past `suspendedTtlMs`, or `none` of them.
   */
  pick(kind: PickKind, horizonMs: number, suspendedTtlMs: number | undefined, limit: number, nowMs: number | undefined, ends: boolean, after: string, keepsUnfinished: boolean, doubt?: 'only' | 'none'): Promise<Candidate[]>;
  /** The delegated runs directly under `runIds` that wait (`Candidate.waits`) and carry no cancel, plain. */
  waitingChildren(runIds: readonly string[]): Promise<Array<{ readonly runId: string; readonly parentRunId: string; readonly inDoubt: boolean }>>;
  /** What each of `runIds` waits for by its own rows (a question a child asks is the child's); a run with nothing of its own is absent. Plain. */
  waitsFor(runIds: readonly string[]): Promise<ReadonlyMap<string, ReadonlySet<WaitsFor>>>;
  /** THE CANCEL FLAG'S READ (§9g.1 (6)): `canceled_at`, `cancel_reason`, `canceled_by`, plain. */
  flagOf(runId: string): Promise<{ readonly atMs: number; readonly reason: unknown; readonly by: string | null } | undefined>;
  /** Those of them being executed, for retention, plain: `running` with an activity inside the horizon, or held by a caller (`CancelTx.held`). */
  executingOf(runIds: readonly string[], horizonMs: number, nowMs?: number): Promise<Set<string>>;
  /** Who holds each (`RunHolders`), every one of `runIds` answered, plain. */
  holdersOf(runIds: readonly string[]): Promise<RunHolders[]>;
  /** The calls (a workflow's steps) of each whose effect is not known (an outcome question open, or one that awaits an answer), how many; a run with none is absent. Plain. */
  effectsOf(runIds: readonly string[]): Promise<Map<string, number>>;
  /** The rows of the runs in the tables that grow (steps, events, calls), counted up to about `cap`, plain. */
  weigh(runIds: readonly string[], cap: number): Promise<number>;
  /** The parent and its `suspended` delegating call that this run's removal would settle (A DELEGATED CHILD), plain; undefined when none. */
  settlesParent(runId: string): Promise<{ readonly parentRunId: string; readonly callId: string; readonly parentEnded: boolean } | undefined>;
  /** The `call_id`s of the run's open outcome questions (`pending`, `answered`; `''` for none), plain. */
  openOutcomeCalls(runId: string): Promise<string[]>;
  /** The `call_id`s of the run's calls, and the `step_key`s of a workflow's steps, that await a person's answer, by the rule `pendingWork` lists them by (R21, tool-calls/doubt.ts), plain. `ended`: of a canceled or failed run too. */
  doubtCalls(runId: string, ended: boolean): Promise<string[]>;
  /** The store's clock now (display milliseconds): a pass's one clock when it is given no `now`. */
  clock(): Promise<number>;
  /** The tombstone sweep of the organization (TC26), the same statements as `sweepTombstones`. */
  sweepTombstones(olderThanMs: number, ttlMs: number | undefined, nowMs?: number): Promise<{ readonly tombstonesSwept: number; readonly fencesSwept: number }>;
  /** THE ORPHAN `run_details` SWEEP's read: a page of rows no run has, after `after`; `past`: older than the horizon; `next`: where the next page starts, absent on the last. */
  orphans(horizonMs: number, nowMs: number | undefined, after: string): Promise<{ readonly rows: ReadonlyArray<{ readonly runId: string; readonly past: boolean }>; readonly next?: string }>;
  /** Those rows deleted, each if it is an orphan past the horizon still; how many. */
  dropOrphans(runIds: readonly string[], horizonMs: number, nowMs?: number): Promise<number>;
  /** Of `ids`, those an `erased` tombstone closes to every entry. */
  fenced(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** What is left of removed runs in the tables that follow (rules.ts `LATER_TABLES`): each statement stands alone, so none is too large for a transaction. */
  deleteLeft(ids: readonly string[]): Promise<void>;
  tx<T>(label: string, fn: (t: CancelTx) => Promise<T>): Promise<T>;
}

const NONE: ReadonlySet<string> = new Set();
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** STEP 1 in the caller's transaction: the flag and, over an open outcome, the ending by R5 with the tail. `givenUp`: over `failed` too (`openUnderPath`). */
export async function cancelStep1In(t: CancelTx, runId: string, reason: unknown, by: CanceledBy, overwrite = false, givenUp = false): Promise<{ flagged: boolean; ended: boolean } | undefined> {
  const run = (await t.lockRuns([runId])).get(runId);
  if (!run) return undefined;
  return flagAndEndIn(t, run, reason, by, overwrite, givenUp);
}

/**
 * A run that carries a cancel flag and NO recorded ending. The cancel writes both in one transaction, so only an older
 * version leaves one: it wrote `running` over a flagged failed run at a re-entry, and no ending could land after it. Its
 * cancel is its true ending: the next cancel, a workflow's next boundary, or the retention sweep's cancel writes it, the
 * first flag kept as it is.
 */
export const flaggedOpen = (run: { readonly canceled: boolean; readonly outcome: string | null }): boolean => run.canceled && (run.outcome === null || run.outcome === 'running');

/**
 * A run that started and has NO RECORDED ENDING, waits on nothing and carries no cancel: nothing says how it ended
 * (`running`, or an older version's row with no outcome). One that waits is `suspended`, which its status says; one that
 * carries a cancel flag has a known fate (`flaggedOpen`); one that never started (a birth record) did nothing.
 */
const noEnding = (r: CancelRun): boolean => r.admitted && !r.canceled && r.suspended === 0 && (r.outcome === 'running' || (r.outcome === null && !r.endedAt));

const DELEGATED: ReadonlySet<string> = new Set(['sub_agent', 'workflow_tool', 'network_step']);

/** THE FATE OF A RUN IS KNOWN though its row is open: it carries a cancel flag, or a canceled run's cascade still owed ends it (`cascadePath`, through the delegated runs it cancels). */
function canceledByNow(r: CancelRun, rows: ReadonlyMap<string, CancelRun>): boolean {
  if (flaggedOpen(r) || (r.canceled && !r.cascadeDone)) return true;
  if (r.canceled || r.outcome === 'completed' || r.outcome === 'canceled' || !DELEGATED.has(r.startedBy) || r.parentRunId === null || r.parentRunId === r.runId) return false;
  const p = rows.get(r.parentRunId);
  return p !== undefined && canceledByNow(p, rows);
}

/**
 * The UNFINISHED runs of a tree (`rows`): each with no recorded ending, waiting (an approval, a timer, an event; an ended
 * run over one that waits is not one itself: the run that waits is in the tree and is named), or
 * with a call, or a workflow's step, whose effect a person has yet to say, unless it COMPLETED: a cancel or a failure stops a run, it does not say
 * what a call left in the middle did; a completed run answered with that call's error in view. Not one otherwise: an ended run, one whose cancel is written or owed (`canceledByNow`), and
 * a birth record (it never started). Plain reads.
 */
async function unfinishedOf(e: CancelEngine, rows: ReadonlyMap<string, CancelRun>): Promise<UnfinishedRun[]> {
  const out: UnfinishedRun[] = [];
  const effects = await e.effectsOf([...rows.keys()]);
  for (const r of rows.values()) {
    const n = effects.get(r.runId) ?? 0;
    if (n === 0 && (canceledByNow(r, rows) || (!noEnding(r) && r.status !== 'suspended'))) continue;
    out.push({ runId: r.runId, state: noEnding(r) && r.outcome === null ? 'unrecorded' : r.status, lastActivity: r.lastActivity, unknownEffects: n, ...(r.workflow && n > 0 ? { workflow: true as const } : {}) });
  }
  return out;
}

/** STEP 1's writes on a run whose row the caller's transaction holds `FOR UPDATE`. */
async function flagAndEndIn(t: CancelTx, run: CancelRun, reason: unknown, by: CanceledBy, overwrite: boolean, givenUp = false): Promise<{ flagged: boolean; ended: boolean }> {
  const runId = run.runId;
  const flagged = await t.flag(runId, reason, by, overwrite);
  const failed = givenUp && run.outcome === 'failed';
  if (!flagged && !failed && !flaggedOpen(run)) return { flagged, ended: false };
  const ended = failed ? await t.endFailedCanceled(runId) : await t.endCanceled(runId);
  const from = await leaveWorkflowIn(t, run, ended);
  if (ended) await t.tail(runId, from);
  else await t.settle(runId, from);
  return { flagged, ended };
}

/** A canceled run's workflow status ended with it (`endWorkflow`), after its outcome was written; the status its counts still hold it under. */
async function leaveWorkflowIn(t: CancelTx, run: CancelRun, ended: boolean): Promise<RunStatus> {
  if (!run.workflow) return run.status;
  await t.endWorkflow(run.runId, !ended && run.outcome === 'failed' ? 'failed' : 'canceled');
  // Over `canceled` the wait's leaving changes no status. A run that keeps another ending (`failed`) may leave `suspended` by it, counted there.
  return ended ? run.status : (await t.lockRuns([run.runId])).get(run.runId)!.status;
}

/**
 * "a cancel written inside another transaction" (D:6149): the flag and THE ENDING PACKAGE in the caller's transaction,
 * `cancel_cascade_at` left NULL as STEP 1 leaves it; the caller runs STEP 2 right after its commit, never inside it.
 */
export async function cancelInsideIn(t: CancelTx, runId: string, reason: unknown, by: CanceledBy, sides: SidesByCall = {}): Promise<boolean> {
  const run = (await t.lockRuns([runId])).get(runId);
  if (!run || (!(await t.flag(runId, reason, by, false)) && !flaggedOpen(run))) return false;
  const ended = await t.endCanceled(runId);
  const from = await leaveWorkflowIn(t, run, ended);
  await t.finalEnding(runId, sides);
  if (ended) await t.tail(runId, from);
  else await t.settle(runId, from);
  return true;
}

/** STEP 2 of ONE run to its end, in batches; the children it canceled. */
async function cascadeOne(e: CancelEngine, runId: string, sides: SidesByRun, batch: number, out: { canceled: string[]; stamped: string[] }, atMs?: number): Promise<string[]> {
  const canceled: string[] = [];
  for (;;) {
    const r = await e.read(runId);
    if (!r || !r.canceled || r.cascadeDone) return canceled;
    const kids = (await e.children(runId, true)).slice(0, batch);
    const step = await e.tx('cancel.cascade', async (t) => {
      const own = sorted([runId, ...kids]);
      for (const id of own) await t.dropLock(id);
      // The run's parent with them (A DELEGATED CHILD: both rows in ascending `run_id`, Z12).
      const rows = await t.lockRuns(sorted([...own, ...(r.parentRunId && r.parentRunId !== runId ? [r.parentRunId] : [])]));
      const p = rows.get(runId);
      if (!p || p.cascadeDone) return { kids: [] as string[], last: true, stamped: false };
      await t.delegatedChild(runId, atMs);
      await t.finalEnding(runId, sides[runId] ?? {});
      // Counted here, before a child of it is ended: each child that leaves its wait moves this run's status AND its count
      // itself (`carryWaitIn`), from the status it then reads.
      await t.settle(runId, p.status);
      const done: string[] = [];
      for (const k of sorted(kids)) {
        const c = rows.get(k);
        if (!c || c.canceled || c.outcome === 'completed') continue;
        await t.delegatedChild(k, atMs);
        if (!(await t.flag(k, { kind: 'parent_canceled' }, 'parent', false))) continue;
        const ended = await t.endCanceled(k);
        const from = await leaveWorkflowIn(t, c, ended);
        await t.finalEnding(k, sides[k] ?? {});
        if (ended) await t.tail(k, from);
        else await t.settle(k, from);
        done.push(k);
      }
      const last = kids.length < batch;
      if (last) await t.stamp(runId);
      // The feed last, from the status the run reads now: the one read at the start may have been moved by its children.
      await t.settle(runId, (await t.lockRuns([runId])).get(runId)!.status);
      return { kids: done, last, stamped: last };
    });
    canceled.push(...step.kids);
    if (step.stamped) out.stamped.push(runId);
    if (step.last) return canceled;
  }
}

/**
 * STEP 2 for the run, then for each descendant it canceled, level by level (a level read after its batch committed).
 * `atMs`: a retention pass's `now`, written as the last activity of a parent whose suspended delegating call it settles.
 */
export async function cascadePath(e: CancelEngine, runId: string, sides: SidesByRun = {}, batch = 100, atMs?: number): Promise<CascadeReport> {
  const out = { canceled: [] as string[], stamped: [] as string[] };
  let level = [runId];
  while (level.length) {
    const next: string[] = [];
    for (const r of level) {
      const kids = await cascadeOne(e, r, sides, batch, out, atMs);
      out.canceled.push(...kids);
      next.push(...kids);
    }
    level = next;
  }
  return out;
}

/**
 * "cancel" (the general cancel, `cancelAgentRun`): STEP 1, then STEP 2 (also when the flag already stood: a later cancel
 * goes straight to STEP 2). A RUN THAT HAS ENDED IS NEVER REWRITTEN: its outcome, read under the row's lock in STEP 1's
 * transaction, decides. `completed` or `failed` (a failed run that runs again reads `running` from its entry, so a
 * `failed` outcome is an ending nobody runs): nothing is written, no flag, no reason, no `canceled_by`, no cascade, and
 * the answer names the ending. `canceled`: nothing is written either (a flag that stood keeps its first moment and
 * reason; a canceled outcome with no flag gets none), and STEP 2 finishes a cascade the earlier cancel left PENDING, as
 * before. An outcome `running`, or none (a birth record, or a row an older version admitted), is canceled as before.
 * `working`: a call works on the run though it is recorded `failed` (another process wrote that): the flag stops that call.
 * A FAILED RUN WITH SOMETHING STILL OPEN AT IT OR UNDER IT (`openUnderPath`) IS CANCELED ALL THE SAME: nobody runs it, but
 * what it left waits for ever unless someone gives it up. It ends `canceled` with its error kept, and the cascade goes down.
 */
export async function cancelPath(e: CancelEngine, runId: string, reason: unknown, sides: SidesByRun = {}, batch = 100, working = false): Promise<{ flagged: boolean; ended: boolean; cascade: CascadeReport } | { already: 'completed' | 'failed' } | undefined> {
  const open = !working && await openUnderPath(e, runId);
  const s1 = await e.tx('cancel.cancelRun', async (t) => {
    const run = (await t.lockRuns([runId])).get(runId);
    if (!run) return undefined;
    if (run.outcome === 'completed' || (run.outcome === 'failed' && !working && !open)) return { already: run.outcome } as const;
    if (run.outcome === 'canceled') return { flagged: false, ended: false };
    return flagAndEndIn(t, run, reason, 'caller', false, open);
  });
  if (!s1 || 'already' in s1) return s1;
  return { ...s1, cascade: await cascadePath(e, runId, sides, batch) };
}

/**
 * WHETHER A FAILED RUN LEFT SOMETHING OPEN, plain (false for a run that has not failed): it waits, or over a run that does, by its
 * counters; a call or a step of it is in doubt; or a run a cancel of it would reach (the cascade's own relation: delegated, not
 * canceled, not completed, through failed ones) has not ended or holds one of these.
 */
export async function openUnderPath(e: CancelEngine, runId: string): Promise<boolean> {
  const top = await e.read(runId);
  if (!top || top.outcome !== 'failed') return false;
  const seen = new Set([runId]);
  for (let level = [top]; level.length;) {
    if (level.some((r) => r.outcome !== 'failed' || stillWaits(r.outcome, r.suspended))) return true;
    if ((await e.effectsOf(level.map((r) => r.runId))).size > 0) return true;
    const kids: string[] = [];
    for (const r of level) for (const k of await e.children(r.runId, true)) if (!seen.has(k)) { seen.add(k); kids.push(k); }
    level = [...(await e.readMany(kids)).values()];
  }
  return false;
}

/** The tombstones a removal writes (THE TOMBSTONE RULE): `erased` for an operator's purge, `swept` with the work fields for retention. Read before the runs' details go. */
async function tombsOf(t: CancelTx, ids: readonly string[], o: Removal): Promise<TombstoneWrite[]> {
  if (o.tomb === 'none') return [];
  const works = o.tomb === 'swept' ? await t.worksOf(ids) : undefined;
  return ids.map((runId) => {
    const base = { runId, kind: o.tomb as 'erased' | 'swept', ...(o.ttlMs !== undefined ? { ttlMs: o.ttlMs } : {}) };
    if (!works) return base;
    const w = works.get(runId);
    return {
      // A sweep's tombstone is dated by the sweep's instant (its `now`), as its horizon is measured (today's `tombstoneFor`).
      ...base, ...(o.at !== undefined ? { atMs: o.at } : {}), ...(w?.workScopeKind === 'resource' || w?.workScopeKind === 'org' ? { workScope: w.workScopeKind } : {}),
      ...(w?.workKey ? { workKeyHash: createHash('sha256').update(w.workKey, 'utf8').digest('hex') } : {}),
    };
  });
}

/** A removal that stops with an answer and writes nothing: its transaction is rolled back (the caller's lock row it had deleted included). */
class Refused {}

/** What a removal writes of a run beside its deletion. `tomb: 'none'` (a thread's retention sweep, `sweepThreads`) writes no tombstone. `at`: a retention pass's one clock. */
interface Removal { readonly tomb: 'erased' | 'swept' | 'none'; readonly ttlMs?: number; readonly sides: SidesByRun; readonly at?: number }

/**
 * T-DEL's writes for the runs of `order` (children first) whose rows, and whose parents', the caller's transaction holds,
 * its conditions already asked; the runs deleted. What a run's ending changes on a row that goes too is not written: only
 * what stays is told of it (a delegating call and a wait of a parent outside, a seat, a slot or a claim of a request
 * rooted outside). `later`: the tree is too large for one transaction. Its `runs` rows go here, so for every reader
 * it is gone in this one moment, each under an `erased` tombstone with no expiry, which refuses every entry, "run a swept
 * id again" too; `finishRemoval` deletes what is left and turns the tombstones into those the removal owes.
 */
async function deleteTreeIn(t: CancelTx, order: readonly string[], rows: ReadonlyMap<string, CancelRun>, o: Removal, retention: boolean, later = false): Promise<string[]> {
  const ids = order.filter((id) => rows.has(id));
  if (!ids.length) return [];
  const mine = new Set(ids);
  const runs = ids.map((id) => rows.get(id)!);
  const tombs = later ? ids.map((runId): TombstoneWrite => ({ runId, kind: 'erased' })) : await tombsOf(t, ids, o);
  const tops = runs.filter((r) => DELEGATED.has(r.startedBy) && r.parentRunId !== null && !mine.has(r.parentRunId));
  for (const r of tops) await t.delegatedChild(r.runId, o.at);
  // THE ENDING PACKAGE at its final level, where it reaches a row that stays.
  for (const id of sorted([...(await t.endsOutside(ids)), ...ids.filter((id) => o.sides[id])])) await t.finalEnding(id, o.sides[id] ?? {});
  const executed = await t.executedOutside(ids);
  // Its deletion part (ruling Z7: the side rows of call-mode calls only).
  for (const r of runs) if (o.sides[r.runId]) await t.eraseSides(r.runId, o.sides[r.runId]!, r.requestRootId === r.runId ? r.runId : null);
  // THE WINDOW'S ROWS by THE TABLE: W29 (EXECUTED) here, W30 (SCOPE GONE, a request root) and the runs' own marks with their rows.
  await t.deleteRows(executed);
  await t.deleteTreeRows(ids, later);
  if ((await t.deleteRunRows(ids, retention)) !== ids.length) throw new Error(`@gnldev/durable: a run of the tree of '${ids[ids.length - 1]}' changed under its lock during its removal; nothing was deleted.`);
  for (const r of tops) await t.leaveParent(r);
  await t.uncount(runs);
  await t.tombstones(tombs);
  return ids;
}

/** The most rows one transaction deletes: a tree of more is removed in two steps (`deleteTreeIn`'s `later`). */
const ONE_TRANSACTION = 20_000;
const tooLarge = async (e: CancelEngine, ids: readonly string[]): Promise<boolean> => ids.length + (await e.weigh(ids, ONE_TRANSACTION)) > ONE_TRANSACTION;

/**
 * THE SECOND STEP of a large tree's removal: nobody sees these rows any more (their runs are gone, their ids closed), so
 * they go in statements that each stand alone, then, a page of runs at a time and in one transaction, the marks and the
 * fences. A process that dies between leaves the marks: the next retention pass finds them and finishes (`orphanPass`).
 */
async function finishRemoval(e: CancelEngine, ids: readonly string[], o: Removal): Promise<void> {
  for (let n = 0; n < ids.length; n += 500) {
    const some = ids.slice(n, n + 500);
    await e.deleteLeft(some);
    await e.tx('cancel.finishRemoval', async (t) => {
      const owed = await tombsOf(t, some, o);
      await t.deleteDetails(some);
      if (o.tomb === 'none') await t.dropTombstones(some);
      else await t.closeTombstones(owed);
    });
  }
}

/** ONE run's removal in its own transaction, by its owner's deletion. */
async function removeOne(e: CancelEngine, runId: string, o: Removal & { repeat: Repeat & { kind: 'owner' } }): Promise<'deleted' | 'gone'> {
  // A PENDING CASCADE RUNS FIRST (PF10), in its own transactions, so the mark never goes with the row while children are left.
  const before = await e.read(runId);
  if (!before) return 'gone';
  if (before.canceled && !before.cascadeDone) await cascadePath(e, runId, o.sides, 100, o.at);
  return e.tx('cancel.removeRun', async (t) => {
    await t.deleteBatchItem(o.repeat.batchId, o.repeat.itemKey);
    await t.dropLock(runId);
    // A DELEGATED CHILD: the child's and its parent's rows FOR UPDATE in ascending `run_id`, the parent's call settled.
    const rows = await t.lockRuns(sorted([runId, ...(before.parentRunId && before.parentRunId !== runId ? [before.parentRunId] : [])]));
    return (await deleteTreeIn(t, [runId], rows, o, false)).length ? 'deleted' as const : 'gone' as const;
  });
}

/**
 * RETENTION'S REMOVAL: a run and its delegated descendants (`tree`, children first) in ONE transaction, so the tree is
 * deleted WHOLE OR NOT AT ALL, and an entry on any of its runs comes either before it (the entry's row is read here:
 * nothing is deleted) or after it (its tombstone refuses the entry). One transaction per run left a parent, entered again
 * between two of them, over a child already deleted; a kill between two left the same.
 *
 * Every condition is asked before anything is written: (1) no caller holds one of them, their lock and lease rows taken
 * first (R13); (2) every run's row `FOR UPDATE`, WITHOUT WAITING: a row another transaction holds is a run someone works
 * on, and the tree is kept. So the removal is in no lock cycle over these rows, whatever order the other side takes them
 * in, and there is no order it could share with both: an admission holds the parent and asks for the child, a child that
 * leaves its wait holds itself and asks for the parent (`carryWaitIn`). An entry that comes after waits for this
 * transaction, and so does the admission of a new child under one of the runs (it takes its parent's row shared);
 * (3) no delegated child outside `tree`, read under those locks (one admitted since the walk); (4) each run as the sweep
 * judged it: the root by its pick, every one by its attempt and its own age. A tree refused is kept whole for a later pass.
 *
 * A tree of more rows than one transaction may hold goes in two steps: here its `runs` rows, all at once, then the rest (`finishRemoval`).
 */
async function removeTree(e: CancelEngine, tree: readonly string[], o: Removal & { judged: Judged }): Promise<string[]> {
  const root = tree[tree.length - 1]!;
  const read = await e.readMany(tree);
  const there = tree.filter((id) => read.has(id)); // the others are gone since the walk
  // A PENDING CASCADE RUNS FIRST (PF10), in its own transactions, so the mark never goes with the row while children are left.
  for (const id of there) { const r = read.get(id)!; if (r.canceled && !r.cascadeDone) await cascadePath(e, id, o.sides, 100, o.at); }
  if (!there.includes(root)) return []; // another removal took it
  const later = await tooLarge(e, there);
  const gone = await e.tx('cancel.removeRun', async (t) => {
    const mine = sorted(there);
    if (await t.heldAny(mine)) throw new Refused();
    await t.dropLocks(mine);
    const rows = await t.lockTree(mine, false);
    if (!rows) throw new Refused();
    if (!rows.has(root)) return [];
    const known = new Set(tree);
    if ((await t.childrenOf(mine, true)).some((id) => !known.has(id))) throw new Refused();
    if (mine.some((id) => rows.has(id) && o.judged.epochs.has(id) && attemptOf(rows.get(id)!) !== o.judged.epochs.get(id))) throw new Refused();
    if (!(await t.stillPicked(root, o.judged.root)) || !(await t.allPicked(mine, { kind: 'descendant', due: o.judged.due }))) throw new Refused();
    return deleteTreeIn(t, there, rows, o, true, later);
  }).catch((x: unknown) => { if (x instanceof Refused) return []; throw x; });
  // The tree is gone whatever becomes of this: a failure here is the orphan pass's to finish, at the end of this sweep or in the next.
  if (later && gone.length) await finishRemoval(e, gone, o).catch(() => undefined);
  return gone;
}

const ownerOf = (s: StartedBy): 'job' | 'fire' | 'batch item' => (s === 'fire' ? 'fire' : s === 'batch_item' ? 'batch item' : 'job');

/** The run and every descendant, whatever its kind, children first (post-order); read a level at a time. */
async function treeOf(e: CancelEngine, runId: string, delegatedOnly: boolean): Promise<string[]> {
  const kids = new Map<string, string[]>();
  const seen = new Set<string>([runId]);
  for (let level = [runId]; level.length;) {
    const next: string[] = [];
    for (const c of await e.childrenMany(level, delegatedOnly)) {
      if (seen.has(c.runId)) continue;
      seen.add(c.runId);
      next.push(c.runId);
      const of = kids.get(c.parentRunId);
      if (of) of.push(c.runId); else kids.set(c.parentRunId, [c.runId]);
    }
    level = next;
  }
  const out: string[] = [];
  const stack: Array<{ readonly id: string; at: number }> = [{ id: runId, at: 0 }];
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    const child = kids.get(top.id)?.[top.at++];
    if (child !== undefined) stack.push({ id: child, at: 0 });
    else { out.push(top.id); stack.pop(); }
  }
  return out;
}

/** The attempt a run is in, as one that judged it saw it: a call that enters a run which waits changes only who executes it, not its epoch. */
const attemptOf = (r: CancelRun): string => `${r.epoch}:${r.hold ?? ''}`;

/** Who holds the runs of `roots` and every run under them (`RunHolders`), plain: what a deletion nobody asked for asks first. */
export async function treeHoldersPath(e: CancelEngine, roots: readonly string[]): Promise<RunHolders[]> {
  const seen = new Set(roots);
  for (let level = [...seen]; level.length;) {
    const next = (await e.childrenMany(level, false)).map((c) => c.runId).filter((id) => !seen.has(id));
    for (const id of next) seen.add(id);
    level = next;
  }
  return e.holdersOf([...seen]);
}

/**
 * Whether a run UNDER `roots`, of every kind, is unfinished (`unfinishedOf`), plain: a thread's age sweep deletes each of its
 * runs with every run under it, and those are of no thread, so the thread's own runs do not tell of them.
 */
export async function unfinishedUnderPath(e: CancelEngine, roots: readonly string[]): Promise<boolean> {
  const seen = new Set(roots);
  for (let level = [...seen]; level.length;) {
    level = (await e.childrenMany(level, false)).map((c) => c.runId).filter((id) => !seen.has(id));
    for (const id of level) seen.add(id);
  }
  const own = new Set(roots);
  return seen.size > own.size && (await unfinishedOf(e, await e.readMany([...seen]))).some((r) => !own.has(r.runId));
}

/** A batch item's run removed by its batch's purge (an OWNER DELETION, `erased` tombstones as "purge a run" writes). */
export async function removeItemRunPath(e: CancelEngine, runId: string, batchId: string, itemKey: string, sides: SidesByRun, ttlMs: number | undefined): Promise<'deleted' | 'gone'> {
  const r = await removeOne(e, runId, { tomb: 'erased', ...(ttlMs !== undefined ? { ttlMs } : {}), sides, repeat: { kind: 'owner', batchId, itemKey } });
  return r === 'deleted' ? 'deleted' : 'gone';
}

/** The run and every descendant, whatever its kind, children first, as `purgePath` removes them; empty for no such run. */
export async function runTreePath(e: CancelEngine, runId: string): Promise<{ runs: string[]; held: string[] }> {
  if (!(await e.read(runId))) return { runs: [], held: [] };
  const runs = await treeOf(e, runId, false);
  const rows = await e.readMany(runs);
  const held = runs.filter((id) => rows.get(id)?.held);
  return { runs, held };
}

/** The unfinished runs "purge a run" would refuse the run's tree for (every kind of descendant), children first, plain; empty for no such run. */
export async function unfinishedRunsPath(e: CancelEngine, runId: string): Promise<UnfinishedRun[]> {
  if (!(await e.read(runId))) return [];
  return unfinishedOf(e, await treeRows(e, await treeOf(e, runId, false)));
}

/** The runs' rows in the order of `tree`; one gone since is absent. */
async function treeRows(e: CancelEngine, tree: readonly string[]): Promise<Map<string, CancelRun>> {
  const rows = await e.readMany(tree);
  return new Map(tree.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)!] as const] : [])));
}

/** How often a purge walks its tree again because a run of it started another between the walk and the removal. */
const PURGE_WALKS = 20;

/**
 * "purge a run" (§7): the run and every descendant, whatever its kind, children first, in ONE transaction: the tree is
 * deleted WHOLE OR NOT AT ALL, as retention's is (`removeTree`). Its conditions are its own: an operator names the run, so
 * no age is asked; it WAITS for a row another transaction holds (an engine's own writes, short; a deadlock runs it again).
 * Two things refuse it, wherever in the tree, asked before anything is written and again under the locks, so nothing is
 * deleted: a run an owner holds (a job, a fire, a batch item), and an UNFINISHED run (`unfinishedOf`) unless
 * `allowUnfinished`, the caller's own word for it (then a run being executed goes too: its worker reads the `erased`
 * tombstone and stops). The purge of a thread passes it: that request has its own rule for a run in flight. A run started under the tree since the walk is met under the locks too, and the tree walked again.
 * A tree of more rows than one transaction may hold goes in two steps (`finishRemoval`), its runs all at once.
 * Each run gets its `erased` tombstone; `tomb: 'none'` is THE TOMBSTONE RULE's thread retention (`sweepThreads`), which writes none.
 */
export async function purgePath(e: CancelEngine, runId: string, sides: SidesByRun = {}, ttlMs?: number, tomb: 'erased' | 'none' = 'erased', allowUnfinished = false): Promise<string[]> {
  for (let walk = 0; walk < PURGE_WALKS; walk++) {
    const top = await e.read(runId);
    if (!top) return [];
    const tree = await treeOf(e, runId, false);
    const now = await treeRows(e, tree);
    const read = [...now.values()];
    const refuseHeld = (rows: readonly CancelRun[]) => {
      const held = rows.filter((r) => r.held);
      if (held.length) throw new RunHeldByOwnerError(runId, held.map((r) => ({ runId: r.runId, owner: ownerOf(r.startedBy) })), tree);
    };
    refuseHeld(read);
    if (!allowUnfinished) {
      const open = await unfinishedOf(e, now);
      if (open.length) throw new PurgeUnfinishedRunError(runId, open);
    }
    // A PENDING CASCADE RUNS FIRST (PF10), in its own transactions, so the mark never goes with the row while children are left.
    for (const r of read) if (r.canceled && !r.cascadeDone) await cascadePath(e, r.runId, sides);
    const o: Removal = { tomb, ...(ttlMs !== undefined ? { ttlMs } : {}), sides };
    const later = await tooLarge(e, tree);
    const gone = await e.tx('cancel.removeRun', async (t) => {
      const mine = sorted(tree);
      await t.dropLocks(mine);
      // The run's own parent with them (A DELEGATED CHILD: its delegating call is settled), all in ascending `run_id`.
      const rows = (await t.lockTree(sorted([...tree, ...(top.parentRunId && top.parentRunId !== runId ? [top.parentRunId] : [])]), true))!;
      if (!rows.has(runId)) return []; // another removal took it
      refuseHeld(tree.flatMap((id) => rows.get(id) ?? []));
      // Entered again since the read: walked again, and refused there with what it reads.
      if (!allowUnfinished && tree.some((id) => { const r = rows.get(id); return r !== undefined && !flaggedOpen(r) && (noEnding(r) || r.status === 'suspended'); })) throw new Refused();
      const known = new Set(tree);
      if ((await t.childrenOf(mine, false)).some((id) => !known.has(id))) throw new Refused();
      return deleteTreeIn(t, tree, rows, o, false, later);
    }).catch((x: unknown) => { if (x instanceof Refused) return undefined; throw x; });
    if (gone && later && gone.length) {
      await finishRemoval(e, gone, o).catch((x: unknown) => {
        throw new Error(`@gnldev/durable: purgeRun('${runId}') deleted its ${gone.length} runs, and nobody can read or enter them; some of their rows are still in the store (${why(x)}). The next retention sweep deletes those.`, { cause: x });
      });
    }
    if (gone) return gone;
  }
  throw new Error(`@gnldev/durable: purgeRun('${runId}') deleted nothing: its runs kept starting other runs while it was read. Cancel the run, then purge it again.`);
}

/**
 * AN ERASURE'S RUN BATCHES (§7 "erase a person" and "purge an organization"; R-E1, Q8, PL118f): the given runs and every
 * descendant, whatever its kind, cut into BATCHES CLOSED UNDER DESCENDANTS (post-order: every child is in the same or an
 * earlier batch), ONE transaction per batch. Never refused by `held_by_owner` (an erasure ends the owners itself). A
 * PENDING CASCADE RUNS FIRST (PF10). In each batch's transaction, in R13's order: the unfinished jobs of another owner
 * on its runs ended `cancelled` (Q8, job rows first), the runs' caller's lock rows, the `runs` rows (and the parents a
 * delegated child settles) `FOR UPDATE` in ascending `run_id`, then for each run what T-DEL does (THE ENDING PACKAGE
 * with its deletion part, its own rows, THE WINDOW'S ROWS by W29/W30, its root rows), the `runs` row, and its `erased`
 * tombstone (THE TOMBSTONE RULE). A kill rolls back at most the batch in flight; the caller's mark keeps births closed.
 */
export async function eraseRunsPath(e: CancelEngine, roots: readonly string[], o: { sides: SidesByRun; ttlMs?: number; batch: number; subjectId: string | null }): Promise<string[]> {
  const order: string[] = [];
  const seen = new Set<string>();
  for (const r of sorted(roots)) {
    if (seen.has(r) || !(await e.read(r))) continue;
    for (const id of await treeOf(e, r, false)) if (!seen.has(id)) { seen.add(id); order.push(id); }
  }
  const deleted: string[] = [];
  for (let n = 0; n < order.length; n += o.batch) {
    const ids = order.slice(n, n + o.batch);
    const before = await treeRows(e, ids);
    for (const [id, r] of before) if (r.canceled && !r.cascadeDone) await cascadePath(e, id, o.sides);
    if (!before.size) continue;
    const gone = await e.tx('cancel.eraseRuns', async (t) => {
      const mine = sorted([...before.keys()]);
      await t.endOthersJobs(mine, o.subjectId);
      await t.dropLocks(mine);
      const parents = [...before.values()].map((r) => r.parentRunId).filter((p): p is string => p !== null && !before.has(p));
      const rows = (await t.lockTree(sorted([...mine, ...parents]), true))!;
      // Children first inside the batch too (the post-order), so a parent's delegating call is settled before it goes.
      return deleteTreeIn(t, ids.filter((id) => before.has(id)), rows, { tomb: 'erased', sides: o.sides, ...(o.ttlMs !== undefined ? { ttlMs: o.ttlMs } : {}) }, false);
    });
    deleted.push(...gone);
  }
  return deleted;
}

/** The fewest rows one page of a pick reads (a small `limit` is not a page of its own for every few runs kept). */
const PICK_PAGE = 100;

/** What a sweep's walk counts of its candidates (the sweep's report and its preview's). */
interface SweepTally { scanned: number; keptSuspended: number; waiting: WaitingRun[]; moreWaiting: boolean; keptUnfinished: string[]; moreUnfinished: boolean; skippedHeld: number; skippedGhosts: string[] }

/** What the sweep judged a tree by, asked again under its locks: the root's pick, every run's own age, and the attempt each was judged at. */
interface Judged { readonly root: Repeat & { kind: 'pick' }; readonly due: Due; readonly epochs: ReadonlyMap<string, string> }
const why = (x: unknown): string => (x instanceof Error ? x.message : String(x)).slice(0, 500);

/** What the walk does with a run it takes: the sweep removes or ends it, the preview lists it. */
interface SweepActs {
  /** A run and its delegated descendants (`tree`, children first), whole or not at all, each as it was `judged`; whether it went. */
  remove(tree: readonly string[], judged: Judged): Promise<boolean>;
  /** A never-ended run `"end-first"` ends; whether it did. */
  end(c: Candidate, repeat: Repeat): Promise<boolean>;
  /**
   * The runs taken so far in this pass (the sweep's are gone from the store by then; the preview's are not): a page read
   * after them does not hold them, so the preview passes over them.
   */
  taken(): ReadonlySet<string>;
  /**
   * A candidate as the store would answer it at this point of the pass, or undefined when it would not be among the
   * pick's rows (the sweep's store answers itself: the identity). Read for every candidate of a pick read after `taken`.
   */
  view(kind: PickKind, c: Candidate): Promise<Candidate | undefined>;
}

/**
 * THE SWEEP'S SELECTION, ONCE (ruling R3): the picks in their order, each candidate judged, the closure under DELEGATED
 * descendants, and the mode's choice for a never-ended run. The sweep (`sweepPath`) and its read-only preview
 * (`previewSweepPath`) both walk it; only what they do with a taken run differs.
 */
async function walkSweep(e: CancelEngine, i: Omit<SweepRunsInput, 'beforeRemove' | 'sides'> & { limit: number; now: number }, acts: SweepActs): Promise<SweepTally> {
  const nowMs = i.now;
  const at = { nowMs };
  const keep = i.keepSuspended !== false;
  // A RUN WITH NO RECORDED ENDING IS KEPT unless the caller says otherwise: its worker may have died after an effect nobody
  // recorded, and its rows are what is left to tell. Being past the horizon does not say how it ended.
  const keepUnfinished = i.keepUnfinished !== false;
  const out: SweepTally = { keptSuspended: 0, waiting: [], moreWaiting: false, keptUnfinished: [], moreUnfinished: false, skippedGhosts: [], skippedHeld: 0, scanned: 0 };
  const waiting = waitingNames(e, i.limit);
  const judge = (c: Candidate): boolean => {
    out.scanned++;
    if (c.held) { out.skippedHeld++; return false; }
    if (!c.ownerRecorded) { out.skippedGhosts.push(c.runId); return false; }
    if (keep && c.waits && !c.pastSuspendedTtl) { out.keptSuspended++; waiting.add(c.runId, c.inDoubt); return false; }
    return true;
  };
  /** What keeps a delegated run of a tree whose top is taken, by the rules its top is judged by. */
  const keptFor = (r: CancelRun, rows: ReadonlyMap<string, CancelRun>, effects: number): 'waits' | 'unfinished' | undefined => {
    // An effect in doubt keeps a run its cancel ended; anything else it waited for is over with its cancel.
    if ((!keep && !keepUnfinished) || (effects === 0 && canceledByNow(r, rows))) return undefined;
    // By its counters: an ended run reads its ending, and is kept all the same while a run under it waits.
    const waits = stillWaits(r.outcome, r.suspended) || effects > 0;
    if (waits && i.suspendedTtlMs !== undefined && r.lastActivity <= nowMs - i.suspendedTtlMs) return undefined;
    return waits && keep ? 'waits' : keepUnfinished && noEnding(r) ? 'unfinished' : undefined;
  };
  const heldByLiving = async (ids: readonly string[]): Promise<ReadonlySet<string>> => (i.living ? i.living(await e.holdersOf(ids)) : NONE);
  // The runs already reported as kept (a tree is kept for one of them; the report's own read may name it again).
  const said = new Set<string>();
  /** At most `limit` are named; one more says there are more. */
  const nameUnfinished = (id: string): void => { if (out.keptUnfinished.length < i.limit) out.keptUnfinished.push(id); else out.moreUnfinished = true; };
  // Retention's closure: a batch is closed under DELEGATED descendants only (W12, Y11, Z13), children first.
  // THE CLOSURE GOES WHOLE OR NOT AT ALL: its request's claims and totals are its root's rows, and a parent run again
  // needs its children. Each run is judged here (one being executed keeps the tree), and its attempt is asked again in
  // the removal's one transaction, so one entered again since keeps the tree too.
  const remove = async (runId: string, repeat: Repeat & { kind: 'pick' }): Promise<boolean> => {
    const tree = await treeOf(e, runId, true);
    // Read before anything else is asked of them: a run entered since has another attempt, which the removal asks again.
    const rows = await treeRows(e, tree);
    const epochs = new Map([...rows].map(([id, r]) => [id, attemptOf(r)]));
    const live = await e.executingOf(tree, repeat.horizonMs, repeat.nowMs);
    // A RUN A LIVING PROCESS HOLDS IS KEPT UNDER EVERY OPTION: a call may wait on its model for longer than the horizon and write nothing.
    const inHand = await heldByLiving(tree);
    const effects = tree.length > 1 ? await e.effectsOf(tree) : new Map<string, number>();
    for (const id of tree) {
      if (live.has(id) || inHand.has(id)) return false;
      // A held or a ghost descendant is never deleted, so the tree is kept with it; it is reported as a picked one is.
      const r = id === runId ? undefined : rows.get(id);
      if (r?.held) { out.skippedHeld++; return false; }
      if (r && !r.ownerRecorded) { out.skippedGhosts.push(id); return false; }
      // A TREE IS UNFINISHED WHEN ANY RUN IN IT IS: its top was judged by its pick, each other run is here.
      const kept = r ? keptFor(r, rows, effects.get(id) ?? 0) : undefined;
      if (kept) {
        if (!said.has(id)) {
          if (kept === 'waits') { out.keptSuspended++; waiting.add(id, (effects.get(id) ?? 0) > 0); } else nameUnfinished(id);
        }
        said.add(id);
        return false;
      }
    }
    // THE YOUNGEST DECIDES: every run of the tree is past the horizon by its own time (`Due`), or none of it goes.
    const due: Due = { horizonMs: i.olderThanMs, ...(i.suspendedTtlMs !== undefined ? { waitingMs: i.suspendedTtlMs } : {}), ...at };
    return acts.remove(tree, { root: repeat, due, epochs });
  };
  // A PICK, A PAGE AT A TIME in `run_id` order, until `limit` of its runs are TAKEN or it has no more: a run that is kept
  // (held, unstamped, waiting, being executed, over a young delegated run) does not use up the limit, or enough of them at
  // the front would keep every later due run from ever being swept. The next page starts after the last run judged, so
  // one pass judges a due run once per pick that holds it, whatever is kept, and holds one page of them in memory.
  const size = Math.max(i.limit, PICK_PAGE);
  const each = async (kind: PickKind, horizonMs: number, ttl: number | undefined, take: (c: Candidate) => Promise<boolean>): Promise<void> => {
    let taken = 0;
    for (let after = ''; ;) {
      const rows = await e.pick(kind, horizonMs, ttl, size, nowMs, i.mode !== 'delete', after, keepUnfinished);
      const gone = acts.taken();
      const page: Candidate[] = [];
      for (const c of rows) {
        const v = gone.has(c.runId) ? undefined : await acts.view(kind, c);
        if (v) page.push(v);
      }
      let full = false;
      for (const c of page) {
        if (judge(c) && (await take(c)) && ++taken === i.limit) { full = true; break; }
      }
      await waiting.sort();
      if (full || rows.length < size) return;
      after = rows[rows.length - 1]!.runId;
    }
  };
  // Ended runs, by `ended_at` (a run that is `running` again has not ended, whatever its `ended_at` says).
  await each('ended', i.olderThanMs, i.suspendedTtlMs, (c) => remove(c.runId, { kind: 'pick', pick: 'ended', horizonMs: i.olderThanMs, ...at }));
  // Never-ended runs past the horizon: `"end-first"` ends them (a later pass deletes them), `"delete"` deletes them. With
  // `keepUnfinished` neither mode takes one that waits on nothing: ending it would record a fate nobody knows.
  const endLive = async (c: Candidate, repeat: Repeat & { kind: 'pick' }) => (i.mode === 'delete' ? remove(c.runId, repeat) : (await heldByLiving([c.runId])).size > 0 ? false : acts.end(c, repeat));
  await each('live', i.olderThanMs, i.suspendedTtlMs, (c) => endLive(c, { kind: 'pick', pick: 'live', horizonMs: i.olderThanMs, ...at }));
  // TODAY'S `suspendedTtlMs` RULE (`retention.ts:714-722`): a run that waits on a person and is past that TTL is removed
  // even inside the run horizon; an ended one is deleted, a never-ended one goes by the mode as every live run does.
  if (i.suspendedTtlMs !== undefined) {
    const repeat: Repeat & { kind: 'pick' } = { kind: 'pick', pick: 'waiting', horizonMs: i.suspendedTtlMs, ...at };
    await each('waiting', i.suspendedTtlMs, i.suspendedTtlMs, (c) => (c.ended ? remove(c.runId, repeat) : endLive(c, repeat)));
  }
  // Birth records, deleted directly past the horizon, the pick's whole condition repeated in the delete (PL62d).
  await each('birth', i.olderThanMs, undefined, (c) => remove(c.runId, { kind: 'pick', pick: 'birth', horizonMs: i.olderThanMs, ...at }));
  // THE RUNS KEPT WITH NO RECORDED ENDING, read once for the report: the picks left them out in their statements. Read until
  // `limit` are named and ONE MORE is met that would be: a run already named, or one held, is not "more". Those in doubt are
  // `keepSuspended`'s and are read apart, so that they are named however many of the others stand before them.
  const report = async (doubt: 'only' | 'none' | undefined, full: () => boolean, more: () => void): Promise<void> => {
    for (let after = ''; ;) {
      const rows = await e.pick('unended', i.olderThanMs, i.suspendedTtlMs, i.limit + 1, nowMs, false, after, true, doubt);
      const gone = acts.taken();
      for (const row of rows) {
        const c = gone.has(row.runId) || said.has(row.runId) ? undefined : await acts.view('unended', row);
        if (!c) continue;
        if (full() && !c.held && c.ownerRecorded) return more();
        if (judge(c)) nameUnfinished(c.runId);
      }
      if (rows.length <= i.limit) return;
      after = rows[rows.length - 1]!.runId;
    }
  };
  if (keepUnfinished) {
    if (keep) await report('only', () => waiting.full(), () => waiting.more());
    await report(keep ? 'none' : undefined, () => out.keptUnfinished.length >= i.limit, () => { out.moreUnfinished = true; });
  }
  Object.assign(out, await waiting.read());
  return out;
}

const WAITS: readonly WaitsFor[] = ['effect', 'approval', 'timer', 'event', 'resume'];

/**
 * THE KEPT RUNS THAT WAIT, NAMED: at most `limit`, those with an effect in doubt (their own, or a delegated run's under
 * them) before every other, wherever the walk meets them. Two lists of `limit` at most are held, whatever the store holds.
 * The runs under the kept ones are read a level at a time for a page of them, never run by run.
 */
function waitingNames(e: CancelEngine, limit: number) {
  const named = { inDoubt: new Set<string>(), other: new Set<string>() };
  let met: string[] = [];
  let more = false;
  const put = (to: Set<string>, id: string): void => { if (to.size < limit || to.has(id)) to.add(id); else more = true; };
  /** Every waiting delegated run under `tops`, each told with its top. */
  const under = async (tops: readonly string[], tell: (top: string, runId: string, inDoubt: boolean) => void): Promise<void> => {
    const seen = new Set<string>();
    for (let level = new Map(tops.map((id) => [id, [id]])); level.size;) {
      const next = new Map<string, string[]>();
      for (const k of await e.waitingChildren([...level.keys()])) {
        const over = level.get(k.parentRunId)!.filter((top) => !seen.has(JSON.stringify([top, k.runId])));
        for (const top of over) { seen.add(JSON.stringify([top, k.runId])); tell(top, k.runId, k.inDoubt); }
        if (over.length) next.set(k.runId, over);
      }
      level = next;
    }
  };
  /** The runs met since the last call, each to its list. */
  const sort = async (): Promise<void> => {
    const some = met;
    met = [];
    if (!some.length) return;
    const doubted = new Set<string>();
    if (named.inDoubt.size < limit) await under(some, (top, _id, inDoubt) => { if (inDoubt) doubted.add(top); });
    for (const id of some) put(doubted.has(id) ? named.inDoubt : named.other, id);
  };
  return {
    add: (id: string, inDoubt: boolean): void => { if (inDoubt) put(named.inDoubt, id); else met.push(id); },
    sort,
    full: () => named.inDoubt.size >= limit,
    more: () => { more = true; },
    async read(): Promise<{ waiting: WaitingRun[]; moreWaiting: boolean }> {
      await sort();
      const all = [...new Set([...named.inDoubt, ...named.other])];
      const tops = all.slice(0, limit);
      const tree = new Map(tops.map((id) => [id, [id]]));
      await under(tops, (top, id) => { tree.get(top)!.push(id); });
      const what = await e.waitsFor([...new Set([...tree.values()].flat())]);
      const waiting = tops.map((runId): WaitingRun => {
        const all = new Set(tree.get(runId)!.flatMap((id) => [...(what.get(id) ?? [])]));
        // Nothing is asked or timed any more and the run is still suspended: what is left is for someone to resume it.
        return { runId, waitsFor: all.size ? WAITS.filter((w) => all.has(w)) : ['resume'] };
      });
      return { waiting, moreWaiting: more || all.length > limit };
    },
  };
}

const waitingReport = (t: SweepTally) => ({ waitingRuns: t.waiting, ...(t.moreWaiting ? { moreWaiting: true as const } : {}) });
const unfinishedReport = (t: SweepTally) => ({ keptUnfinished: t.keptUnfinished.length, unfinishedRuns: t.keptUnfinished, ...(t.moreUnfinished ? { moreUnfinished: true as const } : {}) });

/**
 * THE ORPHAN PASS: the `run_details` rows no run has. One under an `erased` tombstone marks a large removal that did not
 * finish, and nobody can enter its run: finished here, whatever its age. Another is deleted past the horizon.
 */
async function orphanPass(e: CancelEngine, horizonMs: number, nowMs: number, failed: (runs: readonly string[], x: unknown) => void): Promise<number> {
  let n = 0;
  for (let after = ''; ;) {
    const page = await e.orphans(horizonMs, nowMs, after);
    const fenced = page.rows.length ? await e.fenced(page.rows.map((x) => x.runId)) : NONE;
    const left = page.rows.filter((x) => fenced.has(x.runId)).map((x) => x.runId);
    if (left.length) {
      // Which removal left them is not known any more: the id stays `erased` until the fence conversion ages it.
      await finishLeft(e, left).then(() => { n += left.length; }, (x: unknown) => failed(left, `these runs are deleted and nobody can read them, but some of their rows are still in the store: ${why(x)}`));
    }
    const past = page.rows.filter((x) => x.past && !fenced.has(x.runId)).map((x) => x.runId);
    if (past.length) n += await e.dropOrphans(past, horizonMs, nowMs);
    if (page.next === undefined) return n;
    after = page.next;
  }
}
async function finishLeft(e: CancelEngine, ids: readonly string[]): Promise<void> {
  for (let n = 0; n < ids.length; n += 500) {
    const some = ids.slice(n, n + 500);
    await e.deleteLeft(some);
    await e.tx('cancel.finishRemoval', (t) => t.deleteDetails(some));
  }
}

/** The retention sweep of one organization (§4.1). */
export async function sweepPath(e: CancelEngine, given: SweepRunsInput & { sides: SidesByRun; limit: number }): Promise<SweepRunsResult> {
  // THE PASS'S ONE CLOCK: the given `now`, or one read of the store's clock. Every cutoff of the pass is measured from it,
  // and what the pass writes is dated by it (a swept run's tombstone, a settled parent's last activity).
  const nowMs = given.now ?? (await e.clock());
  const i = { ...given, now: nowMs };
  const purged: string[] = [];
  const ended: string[] = [];
  // ONE TREE THAT FAILS NEVER STOPS THE PASS: it is named with its size and the reason, and the next one is taken.
  const failed: SweepFailure[] = [];
  let moreFailed = false;
  const fail = (runs: readonly string[], x: unknown): false => {
    if (failed.length < i.limit) failed.push({ runId: runs[runs.length - 1]!, runs: runs.length, reason: why(x) }); else moreFailed = true;
    return false;
  };
  const out = await walkSweep(e, i, {
    remove: async (tree, judged) => {
      try {
        if (i.beforeRemove) await i.beforeRemove(tree);
        const gone = await removeTree(e, tree, { tomb: 'swept', ...(i.tombstoneTtlMs !== undefined ? { ttlMs: i.tombstoneTtlMs } : {}), sides: i.sides, judged, at: nowMs });
        purged.push(...gone);
        return gone.length > 0;
      } catch (x) { return fail(tree, x); }
    },
    end: async (c, repeat) => {
      try {
        const reason = { kind: c.suspended ? 'approval_expired' : 'abandoned', by: 'retention' };
        const done = await e.tx('cancel.endFirst', async (t) => {
          if ((await t.held(c.runId)) || !(await t.stillPicked(c.runId, repeat))) return false;
          return cancelInsideIn(t, c.runId, reason, 'retention', i.sides[c.runId] ?? {});
        });
        if (done) { ended.push(c.runId); await cascadePath(e, c.runId, i.sides); }
        return done;
      } catch (x) { return fail([c.runId], x); }
    },
    // The store itself answers as the pass left it: nothing to read past, nothing to model.
    taken: () => NONE,
    view: async (_kind, c) => c,
  });
  const orphans = await orphanPass(e, i.olderThanMs, nowMs, fail);
  // What a sweep removes after the runs, as today (`sweepLeftovers`, `retention.ts:749-758`): erasure fences past the
  // horizon turned `swept`, and the expired tombstones; each count shown only when above 0.
  const left = await e.sweepTombstones(i.olderThanMs, i.tombstoneTtlMs, nowMs);
  return {
    scanned: out.scanned, purged, ended, keptSuspended: out.keptSuspended, ...waitingReport(out), ...unfinishedReport(out), keptNoTs: 0, skippedHeld: out.skippedHeld, orphans,
    ...(failed.length ? { failedTrees: failed } : {}), ...(moreFailed ? { moreFailed: true as const } : {}),
    ...(out.skippedGhosts.length ? { skippedGhosts: out.skippedGhosts } : {}),
    ...(left.fencesSwept > 0 ? { fencesSwept: left.fencesSwept } : {}), ...(left.tombstonesSwept > 0 ? { tombstonesSwept: left.tombstonesSwept } : {}),
  };
}

/**
 * THE SWEEP'S PREVIEW (ruling R3): `walkSweep` with nothing written, equal to the sweep's pass. It fixes its `now` as the
 * pass does (the given one, or one read of the store's clock): with the same `now` the preview IS the pass. Without one,
 * the preview and the pass each read the clock once, and a run that crosses the horizon between the two reads is judged
 * by the pass, as any run that changes between them is: that is the inherent difference of two moments, not the
 * preview's error.
 *
 * A taken run is listed when the sweep's own removal would delete it: the same per-run condition read in a transaction
 * that writes nothing (`stillPicked`: the root by its pick, every run of the tree as one), so a tree with a held or ghost
 * descendant is left out whole, as the sweep leaves it. THE ONE WRITE A `"delete"` PASS MAKES ON A RUN IT DOES NOT REMOVE, modelled here:
 * a pending cascade, run before a removal, settles the `suspended` delegating call of the parent of each run it cancels
 * (`delegatedChildIn`): the parent's `suspended_count` − 1, that call's open questions closed, and its
 * `last_activity_at` = the pass's `now` (`leaveSuspendedIn` with the pass's clock) unless the parent has ended (PL63a:
 * then it stays). So, read after it, a parent that had not ended is in no pick dated by its last activity (`live`,
 * `waiting`, `birth`: `now` < `now` − horizon never holds); an ended one keeps its time and is in the `waiting` pick
 * only while it still waits. In every pick that holds it, its waiting is recomputed from those rows (the engines'
 * rule: something still waits by the new count, `stillWaits`, or an outcome question open on a call not settled). `"end-first"` writes what its own
 * later picks read (it ends runs): refused.
 */
export async function previewSweepPath(e: CancelEngine, given: Omit<SweepRunsInput, 'beforeRemove' | 'sides'> & { limit: number }): Promise<SweepPreviewResult> {
  if (given.mode !== 'delete') throw new SweepPreviewRefusedError('mode');
  const nowMs = given.now ?? (await e.clock());
  const i = { ...given, now: nowMs };
  const wouldPurge: SweepPreviewRun[] = [];
  const listed = new Set<string>();
  // The parents the pass has settled so far: the calls settled on each, and whether its last activity moved (not ended).
  const settled = new Map<string, Set<string>>();
  const moved = new Set<string>();
  const settle = async (childRunId: string): Promise<void> => {
    const s = await e.settlesParent(childRunId);
    // The write needs the parent's row: a parent the pass already removed is not written.
    if (!s || listed.has(s.parentRunId)) return;
    let calls = settled.get(s.parentRunId);
    if (!calls) settled.set(s.parentRunId, (calls = new Set()));
    calls.add(s.callId);
    if (!s.parentEnded) moved.add(s.parentRunId);
  };
  /** A pending cascade's settles (`cascadePath`): the run's own delegating call, then each open delegated child's, level by level. */
  const cascade = async (runId: string): Promise<void> => {
    await settle(runId);
    for (const k of await e.children(runId, true)) {
      await settle(k);
      await cascade(k);
    }
  };
  /** A settled parent's status and waiting, from its rows with the pass's writes applied. */
  const settledView = async (runId: string, kind: PickKind): Promise<{ status: RunStatus; suspended: boolean; waits: boolean; inDoubt: boolean } | undefined> => {
    const run = await e.read(runId);
    const calls = settled.get(runId) ?? new Set<string>();
    if (!run) return undefined;
    const left = Math.max(0, run.suspended - calls.size);
    const status = deriveStatus(run.outcome, left, run.admitted);
    const suspended = stillWaits(run.outcome, left);
    // The waiting pick reads a call that awaits an answer (R21) for an open run only; every other, for a canceled or failed one too. A
    // delegating call this pass settles is no side effect in doubt, so it changes nothing here.
    const open = (await e.openOutcomeCalls(runId)).some((c) => !calls.has(c)) || (await e.doubtCalls(runId, kind !== 'waiting')).length > 0;
    return { status, suspended, waits: suspended || open, inDoubt: open };
  };
  /** `stillPicked` as the pass would read it under its lock: a settled parent fails every pick dated by its last activity. */
  const stillPicked = async (runId: string, repeat: Repeat): Promise<boolean> => {
    if (moved.has(runId) && (repeat.kind === 'pick' ? repeat.pick !== 'ended' : repeat.kind === 'descendant' && repeat.due !== undefined)) return false;
    const base = await e.tx('cancel.previewSweep', (t) => t.stillPicked(runId, repeat));
    // An ended parent kept its time: the waiting pick's own condition reads its waiting, as the pass left it.
    if (base && settled.has(runId) && repeat.kind === 'pick' && repeat.pick === 'waiting') return (await settledView(runId, 'waiting'))?.waits === true;
    // So is an ended parent due only as a waiting run: its ending is inside the horizon.
    if (base && settled.has(runId) && repeat.kind === 'descendant' && repeat.due?.waitingMs !== undefined) {
      const { waitingMs: _, ...plain } = repeat.due;
      return (await e.tx('cancel.previewSweep', (t) => t.stillPicked(runId, { ...repeat, due: plain }))) || (await settledView(runId, 'waiting'))?.waits === true;
    }
    return base;
  };
  const out = await walkSweep(e, i, {
    remove: async (tree, judged) => {
      const taken: SweepPreviewRun[] = [];
      const there: CancelRun[] = [];
      const read = await e.readMany(tree);
      for (const id of tree) {
        // Already taken this pass (a candidate the pick read before its removal): the sweep finds it gone.
        const run = listed.has(id) ? undefined : read.get(id);
        if (!run) continue;
        if (run.canceled && !run.cascadeDone) await cascade(id);
        there.push(run);
      }
      if (there[there.length - 1]?.runId !== tree[tree.length - 1]) return false;
      // Whole or not at all, every condition before anything goes (`removeTree`).
      if (!(await stillPicked(tree[tree.length - 1]!, judged.root))) return false;
      // Asked of all at once, unless the pass settled one of them: that one's time is modelled.
      if (there.some((run) => settled.has(run.runId))) {
        for (const run of there) if (!(await stillPicked(run.runId, { kind: 'descendant', due: judged.due }))) return false;
      } else if (!(await e.tx('cancel.previewSweep', (t) => t.allPicked(there.map((run) => run.runId), { kind: 'descendant', due: judged.due })))) return false;
      for (const run of there) {
        const id = run.runId;
        const v = settled.has(id) ? await settledView(id, 'ended') : undefined;
        taken.push({ runId: id, status: v?.status ?? run.status, lastActivity: moved.has(id) ? nowMs : run.lastActivity });
      }
      // The deletion writes on no run outside the tree: its top has no parent's row (`pick`).
      for (const r of taken) { listed.add(r.runId); wouldPurge.push(r); }
      return true;
    },
    end: async () => { throw new SweepPreviewRefusedError('mode'); },
    taken: () => listed,
    view: async (kind, c) => {
      if (!settled.has(c.runId)) return c;
      const isMoved = moved.has(c.runId);
      if (isMoved && kind !== 'ended') return undefined;
      const v = await settledView(c.runId, kind);
      if (!v || (kind === 'waiting' && !v.waits)) return undefined;
      return { ...c, suspended: v.suspended, waits: v.waits, inDoubt: v.inDoubt, pastSuspendedTtl: isMoved ? false : c.pastSuspendedTtl };
    },
  });
  return {
    scanned: out.scanned, wouldPurge, wouldEnd: [], keptSuspended: out.keptSuspended, ...waitingReport(out), ...unfinishedReport(out), keptNoTs: 0, skippedHeld: out.skippedHeld,
    ...(out.skippedGhosts.length ? { skippedGhosts: out.skippedGhosts } : {}),
  };
}

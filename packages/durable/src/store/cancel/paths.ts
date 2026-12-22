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
// A RUN'S REMOVAL (T-DEL, ONE transaction per run, children first): A PENDING CASCADE RUNS FIRST (PF10, its own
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
import { RunHeldByOwnerError, SweepPreviewRefusedError } from '../errors.js';
import type { RunStatus, StartedBy } from '../admission/types.js';
import { DELEGATED as DELEGATED_KINDS, deriveStatus } from '../admission/rules.js';
import type { FinalEndingReport, SidesByCall } from '../endings/package-sql.js';
import type { TombstoneWrite } from '../owners/types.js';
import type { CanceledBy, CascadeReport, SidesByRun, SweepPreviewResult, SweepPreviewRun, SweepRunsInput, SweepRunsResult } from './types.js';

/** A run's row as the cancel's and the removal's statements read it. */
export interface CancelRun {
  readonly runId: string;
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
}

/** A request-window ROW's key as a mirror names it (`source_*`), the digest as stored. */
export interface RowKey { readonly scopeKind: string; readonly scopeId: string; readonly toolName: string; readonly keyHash: Buffer }

/** Which pick a retention delete repeats in its own condition (THE DELETE CARRIES THE PICK'S WHOLE CONDITION, PL62d). */
export type Repeat =
  /** An operator's purge: no condition but the key (its held test is the path's, under the lock). */
  | { readonly kind: 'purge' }
  /** A delegated descendant of a swept run: `held_by_owner = false AND owner_recorded = true`. */
  | { readonly kind: 'descendant' }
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

/** The in-transaction statements of one engine family. */
export interface CancelTx {
  /** An OWNER DELETION's own row: the batch item's `batch_items` row, by its key. */
  deleteBatchItem(batchId: string, itemKey: string): Promise<void>;
  /** The runs' rows `FOR UPDATE`, in ascending `run_id` (MongoDB: each document's fence written). */
  lockRuns(ids: readonly string[]): Promise<Map<string, CancelRun>>;
  /** THE ENDING PACKAGE level 1: the run's caller's lock row deleted. */
  dropLock(runId: string): Promise<void>;
  /** The flag, first wins (`WHERE canceled_at IS NULL`), or overwritten (`canceled_at`, `cancel_reason` only: PL56j); true when written. */
  flag(runId: string, reason: unknown, by: CanceledBy, overwrite: boolean): Promise<boolean>;
  /** The ending by R5 (`outcome = canceled` over NULL or `running`, `ended_at`); true when it matched. */
  endCanceled(runId: string): Promise<boolean>;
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
  /** Whether the locked row still meets the pick's condition (held, ghost, a birth record's age). */
  stillPicked(runId: string, repeat: Repeat): Promise<boolean>;
  /** Z7's DELETION PART for the run's CALL-MODE side rows (never a window's): by state, `erased` or deleted. */
  eraseSides(runId: string, sides: SidesByCall, deletedRoot: string | null): Promise<void>;
  /** W29's relation: the request-window ROWS one of the run's own mirrors names with the run as its executor. */
  executedKeys(runId: string): Promise<RowKey[]>;
  /** The run's own child rows by `(org_id, run_id)` (and its steps and late reports by owner). */
  deleteOwnRows(run: CancelRun): Promise<void>;
  /** THE ROWS of `keys` (`kind = 'idem'`), whatever they hold, with their late reports, in primary-key order. */
  deleteRows(keys: readonly RowKey[]): Promise<number>;
  /** Every `call_claims` row of a scope (the request rooted at the run: W30 with its side and mark rows; the run's own marks), with their late reports. */
  deleteScope(scopeKind: 'request' | 'run', scopeId: string): Promise<number>;
  /** The rows the run holds as a request's ROOT (`request_totals`, `request_slots`), its family's `ext_records`, its `run_details` and `run_changes`. */
  deleteRootRows(run: CancelRun): Promise<void>;
  /** What a `swept` tombstone carries from the run's request (`work_key`'s sha256, the work scope's kind). */
  workOf(runId: string): Promise<{ workKey: string | null; workScopeKind: string | null }>;
  /** The `runs` row deleted by its key with the pick's condition, its status count subtracted; false when 0 rows. */
  deleteRun(runId: string, repeat: Repeat): Promise<boolean>;
  tombstone(w: TombstoneWrite): Promise<void>;
  /**
   * Q8 (§5 ERASURE): the unfinished jobs on `runIds` whose owner is not `subjectId` (a staff job on the person's thread;
   * `null`: every owner, an organization purge's), their job rows locked in key order and ended `failed` with the
   * erased mark (`last_error = 'run_erased'`, `finished_at`; gated by the status read; no lane row). 0 without the queue.
   */
  endOthersJobs(runIds: readonly string[], subjectId: string | null): Promise<number>;
}

/** A retention candidate, read with no row held. */
export interface Candidate {
  readonly runId: string;
  readonly held: boolean;
  readonly ownerRecorded: boolean;
  /** It waits on a person: `suspended`, or an outcome question open (a `questions` row, or a call that awaits an answer, R21). */
  readonly waits: boolean;
  /** Its last activity is older than `suspendedTtlMs` (false when none is set). */
  readonly pastSuspendedTtl: boolean;
  readonly suspended: boolean;
  /** `ended_at` is set (the waiting pick holds ended and never-ended runs). */
  readonly ended: boolean;
}

/** The plain reads and the transactions of one engine family, for one organization. */
export interface CancelEngine {
  read(runId: string): Promise<CancelRun | undefined>;
  /** The direct children by `(org_id, parent_run_id)`, ascending: every kind, or the DELEGATED ones with no FINAL ENDING. */
  children(runId: string, delegatedOpen: boolean): Promise<string[]>;
  /** The DELEGATED direct children, any state (retention's closure). */
  delegatedChildren(runId: string): Promise<string[]>;
  /**
   * Retention's picks: ended runs by `ended_at`, never-ended runs by the live set, birth records by `created_at`, and
   * (`waiting`, `horizonMs` = `suspendedTtlMs`) the admitted runs that wait on a person past `suspendedTtlMs`.
   */
  pick(kind: 'ended' | 'live' | 'birth' | 'waiting', horizonMs: number, suspendedTtlMs: number | undefined, limit: number, nowMs?: number): Promise<Candidate[]>;
  /** THE CANCEL FLAG'S READ (§9g.1 (6)): `canceled_at`, `cancel_reason`, `canceled_by`, plain. */
  flagOf(runId: string): Promise<{ readonly atMs: number; readonly reason: unknown; readonly by: string | null } | undefined>;
  /** The run's `last_activity_at` (display milliseconds), plain; undefined for no such run. The sweep's preview shows it. */
  lastActivity(runId: string): Promise<number | undefined>;
  /** The parent and its `suspended` delegating call that this run's removal would settle (A DELEGATED CHILD), plain; undefined when none. */
  settlesParent(runId: string): Promise<{ readonly parentRunId: string; readonly callId: string; readonly parentEnded: boolean } | undefined>;
  /** The `call_id`s of the run's open outcome questions (`pending`, `answered`; `''` for none), plain. */
  openOutcomeCalls(runId: string): Promise<string[]>;
  /** A call of the run awaits a person's answer, by the rule `pendingWork` lists it by (R21, tool-calls/doubt.ts), plain. */
  awaitsAnswer(runId: string): Promise<boolean>;
  /** The store's clock now (display milliseconds): a pass's one clock when it is given no `now`. */
  clock(): Promise<number>;
  /** The tombstone sweep of the organization (TC26), the same statements as `sweepTombstones`. */
  sweepTombstones(olderThanMs: number, ttlMs: number | undefined, nowMs?: number): Promise<{ readonly tombstonesSwept: number; readonly fencesSwept: number }>;
  /** THE ORPHAN `run_details` SWEEP: batches of 1,000, each delete repeating its `NOT EXISTS` and age test; the rows deleted. */
  orphans(horizonMs: number, nowMs?: number): Promise<number>;
  tx<T>(label: string, fn: (t: CancelTx) => Promise<T>): Promise<T>;
}

const NONE: ReadonlySet<string> = new Set();
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** STEP 1 in the caller's transaction: the flag and, over an open outcome, the ending by R5 with the tail. */
export async function cancelStep1In(t: CancelTx, runId: string, reason: unknown, by: CanceledBy, overwrite = false): Promise<{ flagged: boolean; ended: boolean } | undefined> {
  const run = (await t.lockRuns([runId])).get(runId);
  if (!run) return undefined;
  const flagged = await t.flag(runId, reason, by, overwrite);
  if (!flagged) return { flagged, ended: false };
  const ended = await t.endCanceled(runId);
  if (ended) await t.tail(runId, run.status);
  else await t.settle(runId, run.status);
  return { flagged, ended };
}

/**
 * "a cancel written inside another transaction" (D:6149): the flag and THE ENDING PACKAGE in the caller's transaction,
 * `cancel_cascade_at` left NULL as STEP 1 leaves it; the caller runs STEP 2 right after its commit, never inside it.
 */
export async function cancelInsideIn(t: CancelTx, runId: string, reason: unknown, by: CanceledBy, sides: SidesByCall = {}): Promise<boolean> {
  const run = (await t.lockRuns([runId])).get(runId);
  if (!run || !(await t.flag(runId, reason, by, false))) return false;
  const ended = await t.endCanceled(runId);
  await t.finalEnding(runId, sides);
  if (ended) await t.tail(runId, run.status);
  else await t.settle(runId, run.status);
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
      const done: string[] = [];
      for (const k of sorted(kids)) {
        const c = rows.get(k);
        if (!c || c.canceled || c.outcome === 'completed') continue;
        await t.delegatedChild(k, atMs);
        if (!(await t.flag(k, { kind: 'parent_canceled' }, 'parent', false))) continue;
        const ended = await t.endCanceled(k);
        await t.finalEnding(k, sides[k] ?? {});
        if (ended) await t.tail(k, c.status);
        else await t.settle(k, c.status);
        done.push(k);
      }
      const last = kids.length < batch;
      if (last) await t.stamp(runId);
      await t.settle(runId, p.status);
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

/** "cancel": STEP 1, then STEP 2 (also when the flag already stood: a later cancel goes straight to STEP 2). */
export async function cancelPath(e: CancelEngine, runId: string, reason: unknown, sides: SidesByRun = {}, batch = 100): Promise<{ flagged: boolean; ended: boolean; cascade: CascadeReport } | undefined> {
  const s1 = await e.tx('cancel.cancelRun', (t) => cancelStep1In(t, runId, reason, 'caller'));
  if (!s1) return undefined;
  return { ...s1, cascade: await cascadePath(e, runId, sides, batch) };
}

/** The tombstone a removal writes (THE TOMBSTONE RULE): `erased` for an operator's purge, `swept` with the work fields for retention. */
async function tombOf(t: CancelTx, runId: string, kind: 'erased' | 'swept', ttlMs: number | undefined, atMs?: number): Promise<TombstoneWrite> {
  if (kind === 'erased') return { runId, kind, ...(ttlMs !== undefined ? { ttlMs } : {}) };
  const w = await t.workOf(runId);
  const scope = w.workScopeKind === 'resource' || w.workScopeKind === 'org' ? w.workScopeKind : undefined;
  return {
    // A sweep's tombstone is dated by the sweep's instant (its `now`), as its horizon is measured (today's `tombstoneFor`).
    runId, kind, ...(ttlMs !== undefined ? { ttlMs } : {}), ...(atMs !== undefined ? { atMs } : {}), ...(scope ? { workScope: scope } : {}),
    ...(w.workKey ? { workKeyHash: createHash('sha256').update(w.workKey, 'utf8').digest('hex') } : {}),
  };
}

/** T-DEL: ONE run's removal in its own transaction. `held` and `kept` write nothing. `tomb: 'none'` (a thread's retention sweep, `sweepThreads`) writes no tombstone. */
async function removeOne(e: CancelEngine, runId: string, o: { tomb: 'erased' | 'swept' | 'none'; ttlMs?: number; sides: SidesByRun; repeat: Repeat; at?: number }): Promise<'deleted' | 'gone' | 'held' | 'kept'> {
  // A PENDING CASCADE RUNS FIRST (PF10), in its own transactions, so the mark never goes with the row while children are left.
  const before = await e.read(runId);
  if (!before) return 'gone';
  if (before.canceled && !before.cascadeDone) await cascadePath(e, runId, o.sides, 100, o.at);
  return e.tx('cancel.removeRun', async (t) => {
    if (o.repeat.kind === 'owner') await t.deleteBatchItem(o.repeat.batchId, o.repeat.itemKey);
    await t.dropLock(runId);
    // A DELEGATED CHILD: the child's and its parent's rows FOR UPDATE in ascending `run_id`, the parent's call settled.
    const rows = await t.lockRuns(sorted([runId, ...(before.parentRunId && before.parentRunId !== runId ? [before.parentRunId] : [])]));
    const run = rows.get(runId);
    if (!run) return 'gone' as const;
    if (run.held && o.repeat.kind === 'purge') return 'held' as const;
    if (!(await t.stillPicked(runId, o.repeat))) return 'kept' as const;
    // THE TOMBSTONE is read before anything of the run is deleted: a swept one carries the work fields of `run_details`,
    // which `deleteRootRows` removes below.
    // A retention pass's one clock (`at`) dates what it writes: the tombstone, and a settled parent's last activity.
    const nowMs = o.at ?? ('nowMs' in o.repeat ? o.repeat.nowMs : undefined);
    const tomb = o.tomb === 'none' ? undefined : await tombOf(t, runId, o.tomb, o.ttlMs, nowMs);
    await t.delegatedChild(runId, o.at);
    // THE ENDING PACKAGE at its final level, with its deletion part (ruling Z7: the side rows of call-mode calls only).
    await t.finalEnding(runId, o.sides[runId] ?? {});
    // ITS STATUS COUNT moved with what the ending changed (a suspended run's questions voided read it `running`), so the
    // deletion below takes it off the status it now reads, never off one it was not counted under.
    await t.settle(runId, run.status);
    const executed = await t.executedKeys(runId);
    await t.deleteOwnRows(run);
    const root = run.requestRootId === runId ? runId : null;
    await t.eraseSides(runId, o.sides[runId] ?? {}, root);
    // THE WINDOW'S ROWS by THE TABLE: W29 (EXECUTED), W30 (SCOPE GONE, a request root), the run's own marks.
    await t.deleteRows(executed);
    if (root !== null) await t.deleteScope('request', root);
    await t.deleteScope('run', runId);
    await t.deleteRootRows(run);
    // The DELETE carries the pick's condition; its time test was read under this same lock (`stillPicked`), before THE
    // ENDING PACKAGE's own write of the row, which is the deletion's and must not make the run young.
    if (!(await t.deleteRun(runId, o.repeat.kind === 'pick' ? { kind: 'descendant' } : o.repeat))) throw new Error(`@gnldev/durable: run '${runId}' changed under its lock during its removal; nothing was deleted.`);
    if (tomb) await t.tombstone(tomb);
    return 'deleted' as const;
  });
}

const ownerOf = (s: StartedBy): 'job' | 'fire' | 'batch item' => (s === 'fire' ? 'fire' : s === 'batch_item' ? 'batch item' : 'job');

/** The run and every descendant, whatever its kind, children first (post-order). */
async function treeOf(e: CancelEngine, runId: string, delegatedOnly: boolean): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = async (id: string): Promise<void> => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const c of delegatedOnly ? await e.delegatedChildren(id) : await e.children(id, false)) await walk(c);
    out.push(id);
  };
  await walk(runId);
  return out;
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
  const held = (await Promise.all(runs.map((id) => e.read(id)))).filter((x): x is CancelRun => x !== undefined && x.held).map((x) => x.runId);
  return { runs, held };
}

/**
 * "purge a run" (§7): the held refusal over the whole set first, then each run children first; partial and resumable.
 * Each run gets its `erased` tombstone; `tomb: 'none'` is THE TOMBSTONE RULE's thread retention (`sweepThreads`), which writes none.
 */
export async function purgePath(e: CancelEngine, runId: string, sides: SidesByRun = {}, ttlMs?: number, tomb: 'erased' | 'none' = 'erased'): Promise<string[]> {
  if (!(await e.read(runId))) return [];
  const tree = await treeOf(e, runId, false);
  const rows = (await Promise.all(tree.map((id) => e.read(id)))).filter((r): r is CancelRun => r !== undefined);
  const held = rows.filter((r) => r.held);
  if (held.length) throw new RunHeldByOwnerError(runId, held.map((r) => ({ runId: r.runId, owner: ownerOf(r.startedBy) })), tree);
  const deleted: string[] = [];
  for (let n = 0; n < tree.length; n++) {
    const id = tree[n]!;
    const r = await removeOne(e, id, { tomb, ...(ttlMs !== undefined ? { ttlMs } : {}), sides, repeat: { kind: 'purge' } });
    if (r === 'held') {
      const row = await e.read(id);
      throw new RunHeldByOwnerError(runId, [{ runId: id, owner: ownerOf(row?.startedBy ?? 'job') }], tree.slice(n));
    }
    if (r === 'deleted') deleted.push(id);
  }
  return deleted;
}

/**
 * AN ERASURE'S RUN BATCHES (§7 "erase a person" and "purge an organization"; R-E1, Q8, PL118f): the given runs and every
 * descendant, whatever its kind, cut into BATCHES CLOSED UNDER DESCENDANTS (post-order: every child is in the same or an
 * earlier batch), ONE transaction per batch. Never refused by `held_by_owner` (an erasure ends the owners itself). A
 * PENDING CASCADE RUNS FIRST (PF10). In each batch's transaction, in R13's order: the unfinished jobs of another owner
 * on its runs ended `failed` (Q8, job rows first), the runs' caller's lock rows, the `runs` rows (and the parents a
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
    const before = new Map<string, CancelRun>();
    for (const id of ids) {
      const r = await e.read(id);
      if (!r) continue;
      if (r.canceled && !r.cascadeDone) await cascadePath(e, id, o.sides);
      before.set(id, r);
    }
    if (!before.size) continue;
    const gone = await e.tx('cancel.eraseRuns', async (t) => {
      const mine = sorted([...before.keys()]);
      await t.endOthersJobs(mine, o.subjectId);
      for (const id of mine) await t.dropLock(id);
      const parents = [...before.values()].map((r) => r.parentRunId).filter((p): p is string => p !== null && !before.has(p));
      const rows = await t.lockRuns(sorted([...mine, ...parents]));
      const out: string[] = [];
      // Children first inside the batch too (the post-order), so a parent's delegating call is settled before it goes.
      for (const id of ids) {
        const run = rows.get(id);
        if (!run || !before.has(id)) continue;
        await t.delegatedChild(id);
        await t.finalEnding(id, o.sides[id] ?? {});
        await t.settle(id, run.status); // its status count moved with the ending, as removeOne does
        const executed = await t.executedKeys(id);
        await t.deleteOwnRows(run);
        const root = run.requestRootId === id ? id : null;
        await t.eraseSides(id, o.sides[id] ?? {}, root);
        await t.deleteRows(executed);
        if (root !== null) await t.deleteScope('request', root);
        await t.deleteScope('run', id);
        await t.deleteRootRows(run);
        if (!(await t.deleteRun(id, { kind: 'purge' }))) throw new Error(`@gnldev/durable: run '${id}' changed under its lock during an erasure's batch; nothing of the batch was deleted.`);
        await t.tombstone({ runId: id, kind: 'erased', ...(o.ttlMs !== undefined ? { ttlMs: o.ttlMs } : {}) });
        out.push(id);
      }
      return out;
    });
    deleted.push(...gone);
  }
  return deleted;
}

/** What a sweep's walk counts of its candidates (the sweep's report and its preview's). */
interface SweepTally { scanned: number; keptSuspended: number; skippedHeld: number; skippedGhosts: string[] }

/** What the walk does with a run it takes: the sweep removes or ends it, the preview lists it. */
interface SweepActs {
  /** A run and its delegated descendants (`tree`, children first) taken by `repeat`, the root's pick. */
  remove(tree: readonly string[], repeat: Repeat): Promise<void>;
  /** A never-ended run `"end-first"` ends. */
  end(c: Candidate, repeat: Repeat): Promise<void>;
  /**
   * The runs taken so far in this pass (the sweep's are gone from the store by then; the preview's are not). A pick read
   * after them does not hold them, so the preview reads past them; a pick read before them still lists them.
   */
  taken(): ReadonlySet<string>;
  /**
   * A candidate as the store would answer it at this point of the pass, or undefined when it would not be among the
   * pick's rows (the sweep's store answers itself: the identity). Read for every candidate of a pick read after `taken`.
   */
  view(kind: 'ended' | 'live' | 'birth' | 'waiting', c: Candidate): Promise<Candidate | undefined>;
  /** How many rows `view` may leave out of a pick read now (the read is that much longer, then cut to `limit`). */
  dropped(): number;
}

/**
 * THE SWEEP'S SELECTION, ONCE (ruling R3): the picks in their order, each candidate judged, the closure under DELEGATED
 * descendants, and the mode's choice for a never-ended run. The sweep (`sweepPath`) and its read-only preview
 * (`previewSweepPath`) both walk it; only what they do with a taken run differs.
 */
async function walkSweep(e: CancelEngine, i: Omit<SweepRunsInput, 'beforeRemove' | 'sides'> & { limit: number }, acts: SweepActs): Promise<SweepTally> {
  const nowMs = i.now;
  const at = nowMs !== undefined ? { nowMs } : {};
  const keep = i.keepSuspended !== false;
  const out: SweepTally = { keptSuspended: 0, skippedGhosts: [], skippedHeld: 0, scanned: 0 };
  const judge = (c: Candidate): boolean => {
    out.scanned++;
    if (c.held) { out.skippedHeld++; return false; }
    if (!c.ownerRecorded) { out.skippedGhosts.push(c.runId); return false; }
    if (keep && c.waits && !c.pastSuspendedTtl) { out.keptSuspended++; return false; }
    return true;
  };
  // Retention's closure: a batch is closed under DELEGATED descendants only (W12, Y11, Z13), children first.
  const remove = async (runId: string, repeat: Repeat) => acts.remove(await treeOf(e, runId, true), repeat);
  // A pick as the store answers it at this point of the pass: the runs already taken are not among its rows (each pick
  // is ordered by `run_id` and stops at `limit`, so one read `limit` + taken rows long and cut holds exactly those rows).
  const pick = async (kind: 'ended' | 'live' | 'birth' | 'waiting', horizonMs: number, ttl: number | undefined): Promise<Candidate[]> => {
    const gone = acts.taken();
    const rows = await e.pick(kind, horizonMs, ttl, i.limit + gone.size + acts.dropped(), nowMs);
    const out: Candidate[] = [];
    for (const c of rows) {
      if (out.length === i.limit) break;
      if (gone.has(c.runId)) continue;
      const v = await acts.view(kind, c);
      if (v) out.push(v);
    }
    return out;
  };
  // Ended runs, by `ended_at`.
  for (const c of await pick('ended', i.olderThanMs, i.suspendedTtlMs)) if (judge(c)) await remove(c.runId, { kind: 'pick', pick: 'ended', horizonMs: i.olderThanMs, ...at });
  // Never-ended runs past the horizon: `"end-first"` ends them (a later pass deletes them), `"delete"` deletes them.
  const endLive = async (c: Candidate, repeat: Repeat) => (i.mode === 'delete' ? remove(c.runId, repeat) : acts.end(c, repeat));
  for (const c of await pick('live', i.olderThanMs, i.suspendedTtlMs)) if (judge(c)) await endLive(c, { kind: 'pick', pick: 'live', horizonMs: i.olderThanMs, ...at });
  // TODAY'S `suspendedTtlMs` RULE (`retention.ts:714-722`): a run that waits on a person and is past that TTL is removed
  // even inside the run horizon; an ended one is deleted, a never-ended one goes by the mode as every live run does.
  if (i.suspendedTtlMs !== undefined) {
    for (const c of await pick('waiting', i.suspendedTtlMs, i.suspendedTtlMs)) {
      if (!judge(c)) continue;
      const repeat: Repeat = { kind: 'pick', pick: 'waiting', horizonMs: i.suspendedTtlMs, ...at };
      if (c.ended) await remove(c.runId, repeat);
      else await endLive(c, repeat);
    }
  }
  // Birth records, deleted directly past the horizon, the pick's whole condition repeated in the delete (PL62d).
  for (const c of await pick('birth', i.olderThanMs, undefined)) if (judge(c)) await remove(c.runId, { kind: 'pick', pick: 'birth', horizonMs: i.olderThanMs, ...at });
  return out;
}

/** The retention sweep of one organization (§4.1). */
export async function sweepPath(e: CancelEngine, given: SweepRunsInput & { sides: SidesByRun; limit: number }): Promise<SweepRunsResult> {
  // THE PASS'S ONE CLOCK: the given `now`, or one read of the store's clock. Every cutoff of the pass is measured from it,
  // and what the pass writes is dated by it (a swept run's tombstone, a settled parent's last activity).
  const nowMs = given.now ?? (await e.clock());
  const i = { ...given, now: nowMs };
  const purged: string[] = [];
  const ended: string[] = [];
  const out = await walkSweep(e, i, {
    remove: async (tree, repeat) => {
      if (i.beforeRemove) await i.beforeRemove(tree);
      const root = tree[tree.length - 1];
      for (const id of tree) {
        if ((await removeOne(e, id, { tomb: 'swept', ...(i.tombstoneTtlMs !== undefined ? { ttlMs: i.tombstoneTtlMs } : {}), sides: i.sides, repeat: id === root ? repeat : { kind: 'descendant' }, at: nowMs })) === 'deleted') purged.push(id);
      }
    },
    end: async (c, repeat) => {
      const reason = { kind: c.suspended ? 'approval_expired' : 'abandoned', by: 'retention' };
      const done = await e.tx('cancel.endFirst', async (t) => {
        if (!(await t.stillPicked(c.runId, repeat))) return false;
        return cancelInsideIn(t, c.runId, reason, 'retention', i.sides[c.runId] ?? {});
      });
      if (done) { ended.push(c.runId); await cascadePath(e, c.runId, i.sides); }
    },
    // The store itself answers as the pass left it: nothing to read past, nothing to model.
    taken: () => NONE,
    view: async (_kind, c) => c,
    dropped: () => 0,
  });
  const orphans = await e.orphans(i.olderThanMs, nowMs);
  // What a sweep removes after the runs, as today (`sweepLeftovers`, `retention.ts:749-758`): erasure fences past the
  // horizon turned `swept`, and the expired tombstones; each count shown only when above 0.
  const left = await e.sweepTombstones(i.olderThanMs, i.tombstoneTtlMs, nowMs);
  return {
    scanned: out.scanned, purged, ended, keptSuspended: out.keptSuspended, keptNoTs: 0, skippedHeld: out.skippedHeld, orphans,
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
 * that writes nothing (`stillPicked`: the root by its pick, a descendant as a descendant), so a held or ghost descendant
 * is left out as the sweep leaves it. THE ONE WRITE A `"delete"` PASS MAKES ON A RUN IT DOES NOT REMOVE, modelled here:
 * a delegated child's removal (or a pending cascade's, before it) settles its parent's `suspended` delegating call
 * (`delegatedChildIn`): the parent's `suspended_count` − 1, that call's open questions closed, and its
 * `last_activity_at` = the pass's `now` (`leaveSuspendedIn` with the pass's clock) unless the parent has ended (PL63a:
 * then it stays). So, read after it, a parent that had not ended is in no pick dated by its last activity (`live`,
 * `waiting`, `birth`: `now` < `now` − horizon never holds); an ended one keeps its time and is in the `waiting` pick
 * only while it still waits. In every pick that holds it, its waiting is recomputed from those rows (the engines'
 * rule: `deriveStatus` of the new count is `suspended`, or an outcome question open on a call not settled). `"end-first"` writes what its own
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
  // THE OTHER WRITE A REMOVAL MAKES ON A RUN IT DOES NOT REMOVE (admission/sql.ts `carryWaitIn`): a removed run that
  // reads `suspended` takes its one off its delegated parent's count, and a parent that leaves `suspended` so takes its
  // own off the grandparent's. The pass's drops per parent; the run's last activity does not move.
  const drops = new Map<string, number>();
  const touched = (runId: string): boolean => settled.has(runId) || drops.has(runId);
  /** A settled parent's status and waiting, from its rows with the pass's writes applied. */
  const settledView = async (runId: string): Promise<{ status: RunStatus; suspended: boolean; waits: boolean } | undefined> => {
    const run = await e.read(runId);
    const calls = settled.get(runId) ?? new Set<string>();
    if (!run) return undefined;
    const status = deriveStatus(run.outcome, Math.max(0, run.suspended - calls.size - (drops.get(runId) ?? 0)), run.admitted);
    // A call that awaits an answer (R21) is read for an open run only; a settled parent read here has ended (one that has
    // not is moved, and no pick dated by its last activity holds it), so the calls this pass settles change nothing.
    const open = (await e.openOutcomeCalls(runId)).some((c) => !calls.has(c)) || (await e.awaitsAnswer(runId));
    return { status, suspended: status === 'suspended', waits: status === 'suspended' || open };
  };
  /** `stillPicked` as the pass would read it under its lock: a settled parent fails every pick dated by its last activity. */
  const stillPicked = async (runId: string, repeat: Repeat): Promise<boolean> => {
    if (moved.has(runId) && repeat.kind === 'pick' && repeat.pick !== 'ended') return false;
    const base = await e.tx('cancel.previewSweep', (t) => t.stillPicked(runId, repeat));
    // An ended parent kept its time: the waiting pick's own condition reads its waiting, as the pass left it.
    if (base && touched(runId) && repeat.kind === 'pick' && repeat.pick === 'waiting') return (await settledView(runId))?.waits === true;
    return base;
  };
  /** A removed run's carry up its chain, as the pass's deletion writes it (`carryWaitIn`), stopping where a status holds. */
  const carry = async (removed: CancelRun, status: RunStatus): Promise<void> => {
    if (status !== 'suspended') return;
    let child = removed;
    for (;;) {
      const parent = child.parentRunId;
      if (parent === null || parent === child.runId || !DELEGATED_KINDS.has(child.startedBy) || listed.has(parent)) return;
      const p = await e.read(parent);
      if (!p || p.waitingChildren - (drops.get(parent) ?? 0) <= 0) return;
      const was = touched(parent) ? (await settledView(parent))!.status : p.status;
      drops.set(parent, (drops.get(parent) ?? 0) + 1);
      const now = (await settledView(parent))!.status;
      if (was !== 'suspended' || now === 'suspended') return;
      child = p;
    }
  };
  const out = await walkSweep(e, i, {
    remove: async (tree, repeat) => {
      const root = tree[tree.length - 1];
      for (const id of tree) {
        // Already taken this pass (a candidate the pick read before its removal): the sweep finds it gone.
        if (listed.has(id)) continue;
        const run = await e.read(id);
        if (!run) continue;
        if (run.canceled && !run.cascadeDone) await cascade(id);
        if (!(await stillPicked(id, id === root ? repeat : { kind: 'descendant' }))) continue;
        await settle(id);
        const v = touched(id) ? await settledView(id) : undefined;
        const lastActivity = moved.has(id) ? nowMs : await e.lastActivity(id);
        if (lastActivity === undefined) continue;
        listed.add(id);
        wouldPurge.push({ runId: id, status: v?.status ?? run.status, lastActivity });
        await carry(run, v?.status ?? run.status);
      }
    },
    end: async () => { throw new SweepPreviewRefusedError('mode'); },
    taken: () => listed,
    view: async (kind, c) => {
      if (!touched(c.runId)) return c;
      const isMoved = moved.has(c.runId);
      if (isMoved && kind !== 'ended') return undefined;
      const v = await settledView(c.runId);
      if (!v || (kind === 'waiting' && !v.waits)) return undefined;
      return { ...c, suspended: v.suspended, waits: v.waits, pastSuspendedTtl: isMoved ? false : c.pastSuspendedTtl };
    },
    dropped: () => settled.size + drops.size,
  });
  return {
    scanned: out.scanned, wouldPurge, wouldEnd: [], keptSuspended: out.keptSuspended, keptNoTs: 0, skippedHeld: out.skippedHeld,
    ...(out.skippedGhosts.length ? { skippedGhosts: out.skippedGhosts } : {}),
  };
}

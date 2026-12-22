// The cancel domain's typed inputs and results (plan A6, "Cancel, retention and run deletion"): "cancel" in its two
// steps (§8 D:6148), "a cancel written inside another transaction" (D:6149, the in-transaction helpers of sql.ts and
// mongo.ts), the maintenance pass's cancel cascade (`cancelCascadeSweepMs`), "purge a run" (§7), the retention sweep
// (§4.1: `"end-first"` / `"delete"`, birth records, THE GHOST SKIP, the orphan `run_details` sweep) and the tombstone
// sweep with its fence conversion (TC26, PL52a). The domain owns no table: it writes `runs.canceled_at` and the
// cascade mark, deletes the rows of A2–A5's tables by THE ENDING PACKAGE and THE WINDOW'S ROW AT A REMOVAL (§7, path
// T-DEL), and writes the tombstones through A2's tombstone write.
//
// Every operation takes `via` (the store, a handle, or a view) and reads its organization from that object's BOUND
// PORT (owners/types.ts head). Each DECIDES, so a person's port is refused.
import type { Scoped } from '../owners/types.js';
import type { SidesByCall } from '../endings/package-sql.js';
import type { RunStatus } from '../admission/types.js';

export type { Scoped } from '../owners/types.js';
export type { SidesByCall } from '../endings/package-sql.js';

/** Who wrote a cancel flag (`runs.canceled_by`, §4.1 THE CANCEL FLAG). */
export type CanceledBy = 'caller' | 'parent' | 'retention' | 'scheduler';

/** The side rows the engine knows for each run's calls, by run id then `tool_calls.call_id` (THE CLAIM RULE, Z7's DELETION). */
export type SidesByRun = Readonly<Record<string, SidesByCall>>;

/** "cancel" (§8; today `cancelAgentRun`, `cancel.ts:53`). */
export interface CancelRunInput extends Scoped {
  readonly runId: string;
  /** Free JSON, as today's `{ at, reason? }` (`cancel.ts:57`). */
  readonly reason?: unknown;
  /** The side rows of the runs' calls the cascade cancels (THE CLAIM RULE of THE ENDING PACKAGE). */
  readonly sides?: SidesByRun;
  /** The cascade's batch: the direct children one transaction cancels (default 100). */
  readonly batchSize?: number;
}

/** What a cascade did: the descendants it canceled, every level, and the runs it stamped `cancel_cascade_at`. */
export interface CascadeReport {
  readonly canceled: readonly string[];
  readonly stamped: readonly string[];
}

export type CancelRunAnswer =
  | {
    readonly outcome: 'canceled';
    /** STEP 1 wrote the flag (false: an earlier cancel's flag stood, first wins, and this call went to STEP 2). */
    readonly flagged: boolean;
    /** STEP 1 wrote the ending by R5 (`outcome = canceled`): the run's outcome was open. */
    readonly ended: boolean;
    readonly cascade: CascadeReport;
  }
  | { readonly outcome: 'no-run' };

/** The maintenance pass's cancel cascade: the PENDING runs (`canceled_at` set, `cancel_cascade_at` NULL), each finished. */
export interface CascadePassInput extends Scoped {
  /** The host's organizations beside the port's own (as `pickOwedEndings`). */
  readonly orgs?: readonly string[];
  readonly limit?: number;
  readonly sides?: SidesByRun;
}

/** "purge a run" (§7; today `purgeRun`, `retention.ts:106`). */
export interface PurgeRunInput extends Scoped {
  readonly runId: string;
  readonly sides?: SidesByRun;
  /** `tombstoneTtlMs`: the `erased` tombstones expire that long after the purge (absent: never). */
  readonly tombstoneTtlMs?: number;
}
export interface PurgeRunAnswer {
  /** The runs deleted, children first (empty: no such run). */
  readonly deleted: readonly string[];
}

/** `runTree`: the runs children first, and those of them an owner holds (`held_by_owner`: "purge a run" refuses the tree). */
export interface RunTreeAnswer { readonly runs: readonly string[]; readonly held: readonly string[] }

/** The retention sweep's options (§4.1; today `SweepOptions`, `sweepRuns`, `retention.ts:629`). */
export interface SweepRunsInput extends Scoped {
  /** The run horizon: a run whose age is beyond it is ended (`"end-first"`) or deleted. */
  readonly olderThanMs: number;
  /** What a never-ended run past the horizon gets: `"end-first"` (the default; a later pass deletes it) or `"delete"`. */
  readonly mode?: 'end-first' | 'delete';
  /** A run that waits on a person (suspended, or an open outcome question) is kept (default true)… */
  readonly keepSuspended?: boolean;
  /** …until its last activity is at least this old. */
  readonly suspendedTtlMs?: number;
  /** The `swept` tombstones' lifetime (`tombstoneTtlMs`); absent: they never expire (today's `SweepOptions.tombstoneTtlMs`). */
  readonly tombstoneTtlMs?: number;
  readonly sides?: SidesByRun;
  /** The most runs one pick reads (default 1,000). */
  readonly limit?: number;
  /** The ages' clock in epoch milliseconds (today's `SweepOptions.now`); absent: the store's clock. */
  readonly now?: number;
  /**
   * Called with a run and its delegated descendants (children first) right before their removal, outside any
   * transaction: the engine deletes what it still keeps of them elsewhere (the run journal's records), so a sweep killed
   * between the two is finished by the next one, which still picks the run here.
   */
  readonly beforeRemove?: (runIds: readonly string[]) => Promise<void>;
}

/** Today's `SweepResult`, in the new store's terms. */
export interface SweepRunsResult {
  /** The candidates the picks read (today's `scanned`: the runs looked at). */
  readonly scanned: number;
  /** The runs deleted, children first. */
  readonly purged: readonly string[];
  /** The never-ended runs `"end-first"` ended this pass (a later pass deletes them). */
  readonly ended: readonly string[];
  readonly keptSuspended: number;
  /** Today's `keptNoTs`: always 0 here, every `runs` row carries its times. */
  readonly keptNoTs: number;
  /** Erasure fences past the horizon turned `swept` (absent when 0, as today). */
  readonly fencesSwept?: number;
  /** Expired tombstones deleted (absent when 0, as today). */
  readonly tombstonesSwept?: number;
  /** THE GHOST SKIP (PL107c): runs whose `owner_recorded` is false, never deleted. Absent when empty, as today. */
  readonly skippedGhosts?: readonly string[];
  /** Runs held by an owner (`held_by_owner`), left out of the pick (BL7). */
  readonly skippedHeld: number;
  /** Orphan `run_details` rows deleted (no `runs` row, older than the horizon; BL22). */
  readonly orphans: number;
}

/**
 * THE SWEEP'S PREVIEW (ruling R3): the runs `sweepRuns` with the same input would take, read with nothing written. The
 * same picks, the same judgement of each candidate, the same closure under delegated descendants and the same per-run
 * condition (`stillPicked`) as the sweep itself (paths.ts `walkSweep`), so the list is the sweep's, never a second rule.
 * A run that changes between the preview and the sweep is judged again by the sweep.
 */
export type PreviewSweepInput = Omit<SweepRunsInput, 'beforeRemove' | 'sides' | 'tombstoneTtlMs'>;

/** One run the sweep would take: its status and its last activity (`runs.last_activity_at`, display milliseconds). */
export interface SweepPreviewRun { readonly runId: string; readonly status: RunStatus; readonly lastActivity: number }

export interface SweepPreviewResult {
  /** The candidates the picks read, as the sweep counts them. */
  readonly scanned: number;
  /** The runs the sweep would delete, children first, in the sweep's order. */
  readonly wouldPurge: readonly SweepPreviewRun[];
  /** The never-ended runs `"end-first"` would end (a later pass deletes them). */
  readonly wouldEnd: readonly SweepPreviewRun[];
  readonly keptSuspended: number;
  /** Always 0, as the sweep's: every `runs` row carries its times. */
  readonly keptNoTs: number;
  readonly skippedHeld: number;
  /** Absent when empty, as the sweep's. */
  readonly skippedGhosts?: readonly string[];
}

/** The tombstone sweep (TC26): expired tombstones deleted, and erasure fences older than the horizon turned `swept`. */
export interface SweepTombstonesInput extends Scoped {
  /** The retention horizon: an `erased` row at least as old as it becomes a `swept` row (`erasure-fence.ts:155-170`). */
  readonly olderThanMs: number;
  /** The converted rows' lifetime (`tombstoneTtlMs`); absent: they never expire. */
  readonly tombstoneTtlMs?: number;
}
/** `batchTombstonesSwept`: expired batch tombstones deleted by the same sweep (plan A7, BL19); absent when 0. */
export interface SweepTombstonesResult { readonly tombstonesSwept: number; readonly fencesSwept: number; readonly batchTombstonesSwept?: number }

/** The cancel flag as a reader sees it: `at` is `canceled_at` (the store's clock, milliseconds), `reason` the free JSON. */
export interface CancelFlag { readonly at: number; readonly reason?: unknown; readonly by?: CanceledBy }

/** The cancel domain (`store.cancel`). */
export interface CancelOps {
  /** "cancel": STEP 1 (the flag, the ending by R5), then STEP 2 for the run and every delegated descendant, level by level. */
  cancelRun(i: CancelRunInput): Promise<CancelRunAnswer>;
  /** STEP 2 alone, for a run whose flag is set (a cancel written inside another transaction calls it right after its commit). */
  runCascade(i: Scoped & { readonly runId: string; readonly sides?: SidesByRun; readonly batchSize?: number }): Promise<CascadeReport>;
  /** The maintenance pass's cancel cascade (the fallback after a crash): every PENDING run's STEP 2 to its end. */
  passCascades(i: CascadePassInput): Promise<{ readonly finished: readonly string[] }>;
  /** "purge a run": the run and every descendant, children first, each in its own transaction with its `erased` tombstone. */
  purgeRun(i: PurgeRunInput): Promise<PurgeRunAnswer>;
  /**
   * The run and every descendant, whatever its kind, children first, as "purge a run" would remove them (a plain read;
   * empty when the store holds no such run): what the engine deletes of them outside the store first.
   */
  runTree(i: Scoped & { readonly runId: string }): Promise<RunTreeAnswer>;
  /** The retention sweep of the port's organization. */
  sweepRuns(i: SweepRunsInput): Promise<SweepRunsResult>;
  /** The retention sweep's preview (ruling R3): what `sweepRuns` with the same input would take, nothing written. */
  previewSweep(i: PreviewSweepInput): Promise<SweepPreviewResult>;
  /** The tombstone sweep (global, by `expires_at`) and the fence conversion of the port's organization. */
  sweepTombstones(i: SweepTombstonesInput): Promise<SweepTombstonesResult>;
  /**
   * THE CANCEL FLAG'S READ (§9g.1 (6); ruling Z3): `canceled_at` and `cancel_reason`, a plain read by key, for
   * `assertNotCanceled` and `runResumable`'s boundary (a cancel through either door is seen by both readers, B44).
   */
  readCancelFlag(i: Scoped & { readonly runId: string }): Promise<CancelFlag | undefined>;
  /**
   * AN ERASURE'S RUN BATCHES (plan A13; §7 "erase a person", "purge an organization"): the runs and every descendant in
   * batches closed under descendants, one transaction each, never refused by a hold, each run with its `erased`
   * tombstone; another owner's unfinished job on a deleted run ended `failed` in the batch (Q8). The runs deleted.
   */
  eraseRuns(i: Scoped & { readonly runIds: readonly string[]; readonly subjectId?: string; readonly sides?: SidesByRun; readonly tombstoneTtlMs?: number; readonly batchSize?: number }): Promise<string[]>;
}

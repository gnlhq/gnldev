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
  /** The caller knows of a call that works on the run now: a run recorded `failed` is then canceled too (its flag; it keeps that outcome). */
  readonly working?: boolean;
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
    /** STEP 1 wrote the flag (false: the outcome was already `canceled`, or an earlier cancel's flag stood, first wins; nothing written, and this call went to STEP 2). */
    readonly flagged: boolean;
    /** STEP 1 wrote the ending by R5 (`outcome = canceled`): the run's outcome was open. */
    readonly ended: boolean;
    readonly cascade: CascadeReport;
  }
  /** The run had ENDED before this call (its outcome read under its lock), `completed`, or `failed` with nothing left open under it: nothing was written. */
  | { readonly outcome: 'ended'; readonly ending: 'completed' | 'failed' }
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
  /** Delete the tree although a run of it is unfinished (`unfinishedRuns`); absent: refused (`PurgeUnfinishedRunError`). */
  readonly allowUnfinished?: boolean;
}

/** A run whose fate is not known: it started and no ending is recorded, it waits, or a call or a step of it has an effect nobody has told. */
export interface UnfinishedRun {
  readonly runId: string;
  /** Its status, or `unrecorded`: started by an older version that recorded no outcome. An ended one is here for its `unknownEffects`. */
  readonly state: RunStatus | 'unrecorded';
  /** `runs.last_activity_at`, display milliseconds. */
  readonly lastActivity: number;
  /** Its calls (a workflow's steps) whose effect is not known: a person has yet to say whether it happened. */
  readonly unknownEffects: number;
  /** What `unknownEffects` counts are a workflow's steps. Absent for calls, and when there is none. */
  readonly workflow?: true;
}

/**
 * What a kept run waits for: a person's word on whether a call or a step took effect (`effect`), an approval, a timer, an event, or
 * someone to resume it (`resume`: a workflow's own wait, or a question already answered).
 */
export type WaitsFor = 'effect' | 'approval' | 'timer' | 'event' | 'resume';

/** A run the sweep keeps because it waits, with everything it and the delegated runs under it that wait are waiting for (`effect` first). */
export interface WaitingRun { readonly runId: string; readonly waitsFor: readonly WaitsFor[] }

export interface PurgeRunAnswer {
  /** The runs deleted, children first (empty: no such run). */
  readonly deleted: readonly string[];
}

/** `runTree`: the runs children first, and those of them an owner holds (`held_by_owner`: "purge a run" refuses the tree). */
export interface RunTreeAnswer { readonly runs: readonly string[]; readonly held: readonly string[] }

/**
 * Who the store says holds a run: `host`, the processes that took it in hand (`run_holds` kind `host`); `executor`, the one that executes it
 * detached; `call`, the call that executes a workflow run (admission `RunCall`).
 */
export interface RunHolders { readonly runId: string; readonly host: readonly string[]; readonly executor?: string; readonly call?: { readonly processId?: string; readonly holdId: string } }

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
  /**
   * A run that started, waits on nothing and has no recorded ending (`running`, or no outcome at all) is kept however old
   * it is, and its tree with it (default true): both modes. False: it goes by the mode as any never-ended run.
   */
  readonly keepUnfinished?: boolean;
  /**
   * Which of these runs a living process holds (the engine's answer: the store keeps who holds a run, not who is alive).
   * Asked with each tree about to be taken, right before; one of them held keeps the tree, under every other option.
   */
  readonly living?: (runs: readonly RunHolders[]) => Promise<ReadonlySet<string>>;
  /** The `swept` tombstones' lifetime (`tombstoneTtlMs`); absent: they never expire (today's `SweepOptions.tombstoneTtlMs`). */
  readonly tombstoneTtlMs?: number;
  readonly sides?: SidesByRun;
  /**
   * The most runs one pick TAKES (default 1,000): each is deleted with its delegated runs, or ended. A run it keeps does
   * not count, so runs that are kept never stop a later one from being reached; one pass reads each due run once.
   */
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

/** A tree the sweep could not remove (or a run it could not end): its top, the runs in it, and the error's message. */
export interface SweepFailure { readonly runId: string; readonly runs: number; readonly reason: string }

/** Today's `SweepResult`, in the new store's terms. */
export interface SweepRunsResult {
  /** The candidates the picks read (today's `scanned`: the runs looked at). */
  readonly scanned: number;
  /** The runs deleted, children first. */
  readonly purged: readonly string[];
  /** The never-ended runs `"end-first"` ended this pass (a later pass deletes them). */
  readonly ended: readonly string[];
  readonly keptSuspended: number;
  /** The runs `keptSuspended` counts, at most `limit`: those with an effect in doubt first. */
  readonly waitingRuns: readonly WaitingRun[];
  /** A run that waits was kept and is not named. Absent otherwise. */
  readonly moreWaiting?: true;
  /** The runs past the horizon kept for want of a recorded ending (`keepUnfinished`): how many, and which. At most `limit`. */
  readonly keptUnfinished: number;
  readonly unfinishedRuns: readonly string[];
  /** There is one more that is not named. Absent otherwise. */
  readonly moreUnfinished?: true;
  /** Today's `keptNoTs`: always 0 here, every `runs` row carries its times. */
  readonly keptNoTs: number;
  /** Erasure fences past the horizon turned `swept` (absent when 0, as today). */
  readonly fencesSwept?: number;
  /** Expired tombstones deleted (absent when 0, as today). */
  readonly tombstonesSwept?: number;
  /** THE GHOST SKIP (PL107c): runs whose `owner_recorded` is false, never deleted. Absent when empty, as today. */
  readonly skippedGhosts?: readonly string[];
  /** The trees whose removal failed, each with its size and the reason: kept whole, tried again by the next pass; no other run was held up by them. (Of a large tree already deleted, whose last rows were not: the reason says so, and the next pass deletes them.) At most `limit`. Absent when empty. */
  readonly failedTrees?: readonly SweepFailure[];
  /** There is one more that is not named. Absent otherwise. */
  readonly moreFailed?: true;
  /** Runs held by an owner (`held_by_owner`), left out of the pick (BL7). */
  readonly skippedHeld: number;
  /** Orphan `run_details` rows deleted (no `runs` row, older than the horizon; BL22), those a large removal that did not finish left behind among them. */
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
  /** As the sweep's, these too. */
  readonly waitingRuns: readonly WaitingRun[];
  readonly moreWaiting?: true;
  readonly keptUnfinished: number;
  readonly unfinishedRuns: readonly string[];
  readonly moreUnfinished?: true;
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
  /** Whether a FAILED run left something open at it or under it (paths.ts `openUnderPath`), plain: a cancel of it is then accepted. False for any other run. */
  openUnder(i: Scoped & { readonly runId: string }): Promise<boolean>;
  runCascade(i: Scoped & { readonly runId: string; readonly sides?: SidesByRun; readonly batchSize?: number }): Promise<CascadeReport>;
  /** The maintenance pass's cancel cascade (the fallback after a crash): every PENDING run's STEP 2 to its end. */
  passCascades(i: CascadePassInput): Promise<{ readonly finished: readonly string[] }>;
  /** "purge a run": the run and every descendant in one transaction, each with its `erased` tombstone; refused over a held run, and over an unfinished one without `allowUnfinished`. */
  purgeRun(i: PurgeRunInput): Promise<PurgeRunAnswer>;
  /**
   * The run and every descendant, whatever its kind, children first, as "purge a run" would remove them (a plain read;
   * empty when the store holds no such run): what the engine deletes of them outside the store first.
   */
  runTree(i: Scoped & { readonly runId: string }): Promise<RunTreeAnswer>;
  /** The unfinished runs of the run's tree, children first (a plain read): what `purgeRun` refuses it for without `allowUnfinished`. */
  unfinishedRuns(i: Scoped & { readonly runId: string }): Promise<UnfinishedRun[]>;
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
   * tombstone; another owner's unfinished job on a deleted run ended `cancelled` in the batch (Q8). The runs deleted.
   */
  eraseRuns(i: Scoped & { readonly runIds: readonly string[]; readonly subjectId?: string; readonly sides?: SidesByRun; readonly tombstoneTtlMs?: number; readonly batchSize?: number }): Promise<string[]>;
}

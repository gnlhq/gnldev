// The read side's typed inputs and results (plan A14, "The read side on the new store (package 5)"; design §9b package 5,
// §9f item 3 THE KEPT READ METHODS, §9g.1 (3), (8), (9), §9g.4 (1), §9g.5 cells K and U).
//
// Every read here is a PUBLISHED read (a developer's or an operator's): the run lists and their totals, the live feed,
// the approvals inbox, the usage, "read a run" through a person's view and its statistics, the per-run metrics rows,
// and the executor's pending list. Each takes its organization from the bound port (THE ORGANIZATION FROM THE BOUND
// PORT) and applies the port's persons (THE COMPOSITION RULE's restrictions): a person sees only the runs whose
// `owner_kind = 'user' AND subject_id = :s`. The counts and the feed are not served through a person's port.
import type { Scoped } from '../owners/types.js';
import type { RunEntry } from '../steps/types.js';
import type { Money } from '../values.js';
import type { RecordReadsOps } from './records-types.js';
import type { MetricsReadsOps } from './metrics-ops.js';
import type { PendingReadsOps } from './pending-ops.js';

export type { Scoped } from '../owners/types.js';

/** A run's status, as the generated `runs.status` column derives it (today's `RunStatus`). */
export type ReadRunStatus = 'completed' | 'suspended' | 'failed' | 'running' | 'canceled' | 'pending';

/** One run of a list (today `RunSummary`, `contract/journal.ts:167`), read from the run's row (§9g.1 (1), (3)). */
export interface RunSummaryRead {
  readonly runId: string;
  readonly status: ReadRunStatus;
  readonly modelSteps: number;
  readonly toolCalls: number;
  /** `runs.thread_id`; absent when NULL. */
  readonly threadId?: string;
  /** `runs.entity_name` when `runs.kind = 'agent'`; absent for every other kind (PL95e). */
  readonly agent?: string;
  /** `runs.subject_id`; absent when NULL. */
  readonly resourceId?: string;
  /** `run_details.work_key`; absent when NULL. */
  readonly workKey?: string;
  /** `runs.parent_run_id`; absent when NULL. */
  readonly parentRunId?: string;
  /** `runs.waiting_children`: how many of the runs it delegated wait, whatever its own status says; absent when none does. */
  readonly waitingChildren?: number;
  /** `runs.created_at`, the store's clock, in display milliseconds (CHANGELOG B45). */
  readonly createdAt: number;
  /** `runs.org_id`: present only on a read across organizations (`Across`). */
  readonly orgId?: string;
}

/**
 * A read ACROSS ORGANIZATIONS: the raw store only (a port bound to an organization or to a person is refused, nothing
 * read), the way `pendingExecutions` reads every organization. The root scope's runs (`org_id = ''`) whose id starts
 * with `root` (true: all of them, false: none), and every other organization's whose id starts with `orgs` (true: all,
 * false: none). Such a read is ordered by `(created_at, org_id, run_id)` and names each run's organization (`orgId`).
 */
export interface Across {
  readonly root: boolean | string;
  readonly orgs: boolean | string;
}

/**
 * Where a page starts when it is given by a RUN rather than by this store's cursor: after the run `runId` (of
 * organization `orgId` on a read across organizations), placed at that run's exact time when the run is there and its
 * display milliseconds are `atMs`; else at the run `next` (inclusive) when that one is there; else at `atMs` itself —
 * never skipping a run, at worst reading again the runs of that one millisecond; else after the first `seen` runs.
 */
export interface RunPositionInput {
  readonly runId: string;
  readonly orgId?: string;
  readonly atMs?: number;
  readonly next?: { readonly runId: string; readonly orgId?: string };
  readonly seen?: number;
  /**
   * Placed at `(atMs, runId)` without looking the run up: the position is one of another list's order (a list that
   * joins this store's runs with another source's, whose times are its own).
   */
  readonly byTime?: boolean;
}

/** The run filters (today `ListQuery`'s run members, `contract/storage.ts:31-94`). */
export interface RunFilterInput {
  readonly status?: ReadRunStatus;
  readonly statuses?: readonly ReadRunStatus[];
  readonly agent?: string;
  readonly resourceId?: string;
  readonly threadId?: string;
  readonly workKey?: string;
  readonly topLevel?: boolean;
  readonly runIdPrefix?: string;
}

/** "my runs" (§9b 1): a keyset page by `(created_at, run_id)`; default 50, ascending (today's `keysetRunPage`). */
export interface ListRunsInput extends Scoped, RunFilterInput {
  readonly limit?: number;
  readonly cursor?: string;
  /** In place of `cursor`: a position given by a run (a journal's run-list cursor). */
  readonly after?: RunPositionInput;
  readonly order?: 'asc' | 'desc';
  readonly across?: Across;
}

export interface RunPage {
  readonly items: RunSummaryRead[];
  /** Absent on the last page. OPAQUE: the run's exact `created_at` and its id (never a row number). */
  readonly nextCursor?: string;
}

/** The run-id and free-text search (§9b 4, 8): newest first, stopped at the page, "N+" in place of a total. */
export interface SearchRunsInput extends Scoped, RunFilterInput {
  /**
   * `mode: 'id'`: a run id, exact or a prefix, through the key `(org_id, run_id)`, with an exact total. `mode: 'text'`:
   * today's substring search (`studio/src/server.ts:2241-2246`, the run id lower-cased holds the text lower-cased),
   * a scan of the runs newest first that stops when the page and one more are found.
   */
  readonly text: string;
  readonly mode: 'id' | 'text';
  readonly limit?: number;
}
export interface SearchRunsResult {
  readonly items: RunSummaryRead[];
  /** By id: the exact count of runs whose id starts with `text`. By text: the rows found, capped at `limit + 1`. */
  readonly total: number;
  /** By text: more rows than `limit` match (shown "N+"). By id: always false (the count is exact). */
  readonly more: boolean;
}

/** One run of the feed (today `RunChange`, `journal.ts:761`): its summary and `run_changes.changed_at`. */
export interface RunChangeRead extends RunSummaryRead {
  /** `run_changes.changed_at`, the store's clock, in display milliseconds. */
  readonly updatedAt: number;
}

/** "read the live feed" (§8, §9b 6): from `cursor`, else from `since` (display ms, inclusive), else from the start. */
export interface ChangesInput extends Scoped {
  readonly cursor?: string;
  /** In place of `cursor`: after the change of run `runId` (organization `orgId` across) at `atMs`, display milliseconds. */
  readonly after?: { readonly runId: string; readonly orgId?: string; readonly atMs: number };
  /** Only runs whose id starts with this. */
  readonly runIdPrefix?: string;
  readonly across?: Across;
  readonly since?: number;
  /** Default 200 (today's). */
  readonly limit?: number;
}
export interface ChangesPage {
  readonly items: RunChangeRead[];
  /** The last item's position; absent on an empty page (today's). */
  readonly nextCursor?: string;
  /** THE CLOCK (P5-13): the store's clock, read by this poll before its rows, in display milliseconds. */
  readonly storeNow: number;
}

/** One row of the approvals inbox (§9b 2; today's item, `studio/src/server.ts:2551`). */
export interface InboxItem {
  readonly runId: string;
  /** `questions.call_id`: the provider's id of the call. */
  readonly toolCallId: string;
  readonly toolName: string;
  readonly questionId: string;
  readonly kind: 'guard' | 'confirm' | 'approve' | 'duplicate' | 'semantic' | 'taint' | 'outcome';
  readonly needs: 'confirm' | 'approve';
  /** `pending`, or `answered` ("answered, waiting to continue"). */
  readonly status: 'pending' | 'answered';
  readonly prompt: unknown;
  /** The suspend sentinel's `args` and `reason` (the call row's `result`), as today's inbox reads them. */
  readonly args?: unknown;
  readonly reason?: string;
  /** An outcome question's key, from the sentinel, as today. */
  readonly outcome?: { readonly key: string };
  /** `runs.last_activity_at`, display milliseconds. */
  readonly suspendedAt: number;
  /** `runs.subject_id`, absent when NULL. */
  readonly owner?: string;
  /** `run_details.actor`, absent when NULL. */
  readonly ownerActor?: string;
  /** `run_details.work_key`, absent when NULL. */
  readonly workKey?: string;
  /** `questions.alert_at` is set (the approval alert was sent). */
  readonly alerted: boolean;
}
export interface InboxInput extends Scoped {
  /** Default 50. */
  readonly limit?: number;
  readonly cursor?: string;
}
export interface InboxPage {
  readonly items: InboxItem[];
  readonly nextCursor?: string;
}

/** `getOrgUsage` (§9g.4 (1)). */
export interface UsageInput extends Scoped {
  /** Default true: the uncounted spend of the runs in flight is added (`runs_live`); false: `org_usage` alone. */
  readonly strict?: boolean;
}
export interface UsageRead {
  /** The live run count: the organization's `org_run_counts` rows summed. */
  readonly runs: number;
  /** `org_usage.runs`: runs ended at least once (NEW, CHANGELOG J18). */
  readonly runsEnded: number;
  readonly tokens: number;
  /** The exact sum (CHANGELOG J21). */
  readonly costUsd: Money;
}

/** `readRunStats` (PL73d): `entries` = the number `readRun` returns; `bytes` = the stored lengths of those rows' payloads. */
export interface RunStats { readonly entries: number; readonly bytes: number }

/** One per-run metrics row (§9g.1 (8), `MetricsRunRow`), read from the run's own row. */
export interface MetricsRunRead {
  readonly runId: string;
  readonly status: ReadRunStatus;
  readonly workKey?: string;
  readonly modelSteps: number;
  readonly toolCalls: number;
  /** `run_details.input_at`, display milliseconds; null when NULL. */
  readonly startTs: number | null;
  /** `runs.ended_at − run_details.input_at`; null where either is NULL. */
  readonly durationMs: number | null;
  readonly costUsd: Money;
  readonly totalTokens: number;
}

/** One row of `DetachedRuns.pending()` (§9g.1 (9)). */
export interface PendingExecution {
  readonly runId: string;
  /** `org_id`; ABSENT for the root scope `''`. */
  readonly scope?: string;
  /** `exec_status`, `ending` read as `running` (PL107e). */
  readonly status: 'running' | 'parked';
  /** The live holder while running or ending; `exec_last_holder` for a parked run. */
  readonly owner?: string;
  /** The holder's hold id (for the caller's liveness test, `holderIsLive`). */
  readonly holdId?: string;
  readonly awaitsPerson: boolean;
  readonly awaitsAsks?: number;
  /** `awaits_next_at`, display milliseconds. */
  readonly awaitsNextAt?: number;
  readonly parkedReason?: string;
  /** The call the text names (today `awaits.key`): `<runId>:tool:<toolCallId>`, or a windowed call's WINDOW key. */
  readonly awaitsKey?: string;
  /** For a running or ending row: the store's clock minus the last `run_events.created_at`, else minus `exec_at` (the QUIET TEST). */
  readonly quietMs?: number;
}

/** One executor record as the executor's sweep and `pending()` read it (`readExecutions`), `released` included. */
export interface ExecutionRow {
  readonly runId: string;
  /** `org_id`; ABSENT for the root scope `''`. */
  readonly scope?: string;
  readonly execStatus: 'running' | 'ending' | 'parked' | 'released';
  readonly holderProcessId: string | null;
  readonly holderHoldId: string | null;
  readonly lastHolder: string | null;
  readonly attemptEpoch: number;
  readonly parkedReason: string | null;
  readonly awaitsCallId: string | null;
  /** The awaited call's key as `pending()` names it. */
  readonly awaitsKey: string | null;
  readonly awaitsPerson: boolean;
  readonly awaitsWoken: boolean;
  readonly awaitsAsks: number | null;
  readonly awaitsNextAtMs: number | null;
  /** The last `run_events.created_at`, else `exec_at` (display milliseconds). */
  readonly quietFromMs: number | null;
  readonly entityName: string | null;
  readonly startedBy: string | null;
  /** `events_from_seq`: the run's event sequence this execution's events start after (written by its take); null before one. */
  readonly eventsFromSeq: number | null;
}

/** The events view (§9b 7, P5-3): one row per consumer of every topic. */
export interface ConsumerView {
  readonly topic: string;
  readonly consumer: string;
  readonly status: 'active' | 'retired';
  /** The organization's OWN backlog: its events of the topic above the consumer's cursor, counted up to `cap + 1`. */
  readonly backlog: number;
  /** `backlog` reached the cap: shown "N+". */
  readonly backlogMore: boolean;
  /** The organization's OWN dead letters for the consumer, counted up to `cap + 1`. */
  readonly dead: number;
  readonly deadMore: boolean;
  /** The ROOT OPERATOR's only (the root scope `''`): the global figures, none of them one organization's. */
  readonly global?: {
    /** `event_topics.last_seq − cursor_seq`: an upper bound in positions (gaps; unnumbered rows not in `last_seq`). */
    readonly lag: number;
    /** `last_polled_at`, display milliseconds. */
    readonly lastPolledAt: number;
    /** The topic's dead letters for the consumer, every organization's, up to `cap + 1`. */
    readonly dead: number;
    readonly deadMore: boolean;
  };
}
export interface EventsViewInput extends Scoped {
  /** The cap of each count (default 1000). */
  readonly cap?: number;
}

/** One event of a run (today `RunEvent`, `run-events.ts:14`): the stored payload's `kind`, `data`, `step`; `at` = `run_events.created_at` (CHANGELOG J11). */
export interface RunEventRead {
  readonly v: number;
  readonly seq: number;
  readonly kind: string;
  readonly data?: unknown;
  readonly step?: number;
  /** The store's clock at the event's write, display milliseconds. */
  readonly at: number;
}

/** The read side (`store.reads`, wired by the judge). */
export interface ReadsOps extends RecordReadsOps, MetricsReadsOps, PendingReadsOps {
  /** `listRuns(q)` / `listRunsPaged(q)` (§9b 1). */
  listRuns(i: ListRunsInput): Promise<RunPage>;
  /** `JournalReader.listRuns()`: every run of the scope, by contract (§9b 1 (c)), in `(created_at, run_id)` order. */
  listAllRuns(i: Scoped & RunFilterInput & { readonly across?: Across }): Promise<RunSummaryRead[]>;
  /**
   * The rows of exactly these run ids in the scope, ONE read (chunked past `RUNS_BY_IDS_CHUNK` ids): a list's join with
   * what the store holds. Ids the scope does not hold (another organization's, another person's) are absent; no prefix matches.
   */
  runsByIds(i: Scoped & { readonly runIds: readonly string[] }): Promise<RunSummaryRead[]>;
  /** A run's family root and owner person as its row says, for a record kept about the run (`undefined`: no such run in view). */
  runLabels(i: Scoped & { readonly runId: string }): Promise<{ readonly familyRootId?: string; readonly subjectId?: string } | undefined>;
  /** The run search with "N+" (§9b 4, 8). */
  searchRuns(i: SearchRunsInput): Promise<SearchRunsResult>;
  /** `countRuns(q?)` (PL73e): `org_run_counts` summed; with a prefix, the runs through `(org_id, run_id)`. Refused through a person. */
  countRuns(i: Scoped & { readonly runIdPrefix?: string; readonly across?: Across }): Promise<number>;
  /** `countRunsByStatus()`: `org_run_counts` by status, shards summed; a status with no run is absent. Refused through a person. */
  countRunsByStatus(i: Scoped & { readonly across?: true }): Promise<Record<string, number>>;
  /** `listRunsChangedSince(cursor?, opts?)` (§9b 6). Refused through a person. */
  listRunsChangedSince(i: ChangesInput): Promise<ChangesPage>;
  /** Studio `GET /approvals` (§9b 2): ONE walk of the `listed` index, LD9's read rule. */
  listInbox(i: InboxInput): Promise<InboxPage>;
  /** `getOrgUsage` (§9g.4 (1)). */
  readUsage(i: UsageInput): Promise<UsageRead>;
  /** `readRun(runId)` through the port: a person's port reads a run only when it is the person's (else `[]`). */
  readRun(i: Scoped & { readonly runId: string }): Promise<RunEntry[]>;
  /** `readRunStats(runId)` (PL73d); a person's port: zeros for a run that is not the person's. */
  readRunStats(i: Scoped & { readonly runId: string }): Promise<RunStats>;
  /** Studio `GET /metrics/runs` (§9g.1 (8)): every run of the scope, by contract, in `(created_at, run_id)` order. */
  listMetricsRuns(i: Scoped): Promise<MetricsRunRead[]>;
  /** `DetachedRuns.pending()` (§9g.1 (9)): the raw store reads every organization; sorted by `(org_id, run_id)` in byte order. */
  pendingExecutions(i: { readonly via?: unknown }): Promise<PendingExecution[]>;
  /** The executor's records (its sweep and `DetachedRuns.pending()`), `released` included; refused through a person. */
  readExecutions(i: { readonly via?: unknown }): Promise<ExecutionRow[]>;
  /** Studio's events view (§9b 7): each consumer's own backlog and dead letters; the global lag for the root only. Refused through a person. */
  eventsView(i: EventsViewInput): Promise<ConsumerView[]>;
  /** `readRunEvents(runId, after = 0, limit = 1000)`: the events after `after`, by `seq`; a person's port: the person's run only. */
  /** With `before`: the events with `after < seq < before`, newest first (a reader walking the log backwards). */
  readRunEvents(i: Scoped & { readonly runId: string; readonly after?: number; readonly limit?: number; readonly before?: number }): Promise<RunEventRead[]>;
  /** `lastRunEvent(runId)`: the highest `seq`; undefined for a run with none. */
  lastRunEvent(i: Scoped & { readonly runId: string }): Promise<RunEventRead | undefined>;
  /** `DetachedRuns.executing(runId)`: `exec_status` IN (`running`, `ending`). */
  isExecuting(i: Scoped & { readonly runId: string }): Promise<boolean>;
  /**
   * An executor has claimed the run at least once (`exec_at` set): false for a run admitted and not yet executed (the
   * window between a run's admission and its execution's claim), and for no run.
   */
  executionBegun(i: Scoped & { readonly runId: string }): Promise<boolean>;
}

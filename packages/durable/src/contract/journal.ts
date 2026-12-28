// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

/**
 * Every optional concurrency primitive
 * below, per first-party adapter, with its ATOMICITY MECHANISM. All three first-party adapters
 * implement all four primitives ENGINE-ATOMICALLY on their primary paths — the "single-process safe
 * fallback" bounds documented in limits.ts/budget.ts/claim() apply ONLY to custom third-party
 * journals that omit a primitive.
 *
 *   primitive     InMemory        SQLite (multi-process via WAL)     Postgres
 *   ─────────     ────────        ──────────────────────────────     ────────
 *   putIfAbsent   sync Map        INSERT ON CONFLICT DO NOTHING      INSERT ON CONFLICT DO NOTHING
 *   putIfMatch    sync Map        UPDATE WHERE value=?               UPDATE WHERE value=$
 *   incrBy        sync Map        UPSERT arithmetic                  UPSERT arithmetic
 *   claim (M4)    putIfAbsent     putIfAbsent                        putIfAbsent
 *
 * PROOF, not prose: cross-PROCESS races on SQLite run in EVERY CI (multi-process-race.test.ts — two
 * OS processes, file barrier: run-lock / tool-claim / putIfAbsent grid / putIfMatch takeover / incrBy
 * storm, all exact). The REAL Postgres twins live in integration-real.test.ts (two pools,
 * GNL_INTEGRATION=1). Multi-process COLD START is part of the proof too — two booters on the
 * same fresh SQLite file must both survive (busy_timeout-first + OR IGNORE seeding, see sqlite-storage.ts).
 *
 * SCOPE (honest bound): these guarantees hold for ANY number of workers sharing ONE journal store.
 * Independent journals (multi-region active-active) are NOT coordinated — a run lives on exactly one
 * "home" journal; geo-distribution is a ROUTING concern (per-run ownership), not a consensus feature.
 */
export interface Journal {
  /**
   * H2 (a guarantee): the storage's OWN clock (epoch ms) — makes lock TTL decisions and the order of
   * two workers' verdicts independent of worker wall-clock skew (Postgres `now()`). A store only one
   * machine reaches (in-memory, a Sqlite file) returns that machine's clock.
   */
  now(): Promise<number>;
  /**
   * H8a (a guarantee): field-based ATOMIC counter increment — `value = value + delta` inside the engine
   * (SQL UPSERT arithmetic). Kills two ailments of get→put at once: the
   * lost-update race (two workers read the same value and add, one gets overwritten) and the hot-row
   * read-modify-write cost. Negative delta = decrement.
   * Resolves to the new value of each field it was given — what this increment made it, so a caller can
   * take a share of a limit in one step (limits.ts takeToolSeat). The built-in adapters return it; one
   * that resolves to nothing is still correct, and a caller that needs the value takes the slower path.
   */
  incrBy(key: string, fields: Record<string, number>): Promise<Record<string, number> | void>;
  /** H8a: read counter fields written via incrBy (undefined if absent). */
  getCounters(key: string): Promise<Record<string, number> | undefined>;
}
/**
 * P1.6b: the unit applied atomically by `Journal.applyBatch` — see its JSDoc for the contract.
 * `claim` is optional: without it the batch always applies (still atomically).
 */
export interface JournalBatch {
  /** Gate with putIfAbsent semantics: key EXISTS → the whole batch is a no-op (returns false). */
  claim?: { key: string; value: unknown };
  /** incrBy-semantics counter increments (applied only when the claim wins / is absent). */
  incrs?: Array<{ key: string; fields: Record<string, number> }>;
  /** Plain puts (applied only when the claim wins / is absent). */
  puts?: Array<{ key: string; value: unknown }>;
  /**
   * Prefixes deleted in the SAME all-or-nothing unit, with `deletePrefix`'s own meaning (every key under it,
   * counters and the derived run rows included). They apply FIRST — after the claim is found free, before
   * the claim, the counters and the puts are written — so a record the batch writes under a deleted prefix
   * is the replacement, not a casualty. Applied only when the claim wins / is absent.
   *
   * What it is for: a deletion and the record that must exist exactly when the deletion happened. Retention
   * deletes a run and writes its tombstone (run-tombstone.ts); an explicit "run again" claims the new
   * run's birth record and deletes the tombstone. A crash between two separate calls leaves the one
   * without the other.
   */
  deletePrefixes?: string[];
}
// ── Read-API (for studio / observability) ─────────────────────────────────

export type JournalEntryKind = 'model' | 'tool';
export interface JournalEntry {
  key: string;
  runId: string;
  kind: JournalEntryKind;
  value: unknown; // model: doGenerate result · tool: ToolJournalRecord
  seq: number; // position in readRun's first-write order (0-based)
  ts?: number; // write time (created_at) — for OTEL trace timing (undefined if absent)
}
/**
 * 'failed' exists because its absence was a lie: a run killed at step 0 by a 401, or stopped by a cost
 * ceiling, was reported as 'completed' — and exportRun sent it to OTel with SpanStatusCode.OK. Nothing
 * recorded that a run had ENDED BADLY, so nothing could say so.
 *
 * Derivation order is fixed and must be identical in every adapter: 'canceled' first (see
 * DeriveRunStatus for why it outranks even 'suspended'), then 'suspended' (a run waiting on a human is
 * A LIVE state, and it is derived from tool records that outlive any outcome), then the rest of the
 * recorded outcome, then 'pending', then 'completed'. 'pending' is a run record opened ahead of its work
 * (a queued job's run, a schedule fire, a batch item) that was never admitted and has no outcome: it has
 * not started, so it neither ran nor ended. An admitted run with no outcome record reads 'completed'.
 */
export type RunStatus = 'completed' | 'suspended' | 'failed' | 'running' | 'canceled' | 'pending';
export interface RunSummary {
  runId: string;
  status: RunStatus;
  modelSteps: number;
  toolCalls: number;
  /**
   * AUDIT (threadId first-class): derived from the run's invisible `:input` entry (stamped by durable
   * `persistInput`, see run.ts). Only present on runs that WERE GIVEN a threadId — if not given, the
   * field is absent entirely (falls into the ungrouped bucket). `listRuns` surfaces this within each
   * adapter's OWN read; studio (or any other consumer) must NOT do a separate N+1 `:input` read.
   */
  threadId?: string;
  /**
   * The agent's registry name — derived from the SAME invisible `:input` entry as threadId (stamped by
   * durable `persistInput`). Lets studio /runs LABEL each run with its agent with NO per-run N+1 read.
   * Absent on runs created before this field existed / runs invoked directly (no agent name given).
   */
  agent?: string;
  /**
   * WHOSE run this is — the subject, from the same invisible `:input` entry as `threadId`/`agent`
   * (stamped by durable `persistInput`). `ThreadRecord.resourceId` is a required field and the memory
   * layer keys working memory by it, so conversations already had an owner while runs did not: a
   * caller could ask for one user's threads and not their runs. Absent on runs started without one.
   */
  resourceId?: string;
  /**
   * THE CALLER'S NAME FOR THIS WORK (docs/RUNID-WORKKEY-HEYET-KARARI.md §1) — the fourth field read
   * out of the same invisible `:input` entry as threadId/agent/resourceId, and read there for the
   * same reason: it is one blob the adapter already fetches, so surfacing it costs no column, no
   * migration and no per-run N+1.
   *
   * The decision's own sentence is that the declared name stays "a first-class, queryable field",
   * BECAUSE the runId stops being readable: once an id is `run1_<32hex>`, "which run was the invoice
   * job?" has no answer on the id itself. This field is that answer, and `listRunsPaged({ workKey })`
   * is the question. Absent on every run whose caller never declared one — including, today, all of
   * them: no call path accepts a workKey until package #3.
   */
  workKey?: string;
  /**
   * The run that started this one, when it is a child (a sub-agent, a network target): from the same
   * `:input` entry. A person's run list read with `topLevel` shows their requests, not every sub-agent
   * each request started (measured on a ward round list: 56 of 68 rows were sub-agents). Absent on
   * top-level runs and on runs recorded by an earlier version.
   */
  parentRunId?: string;
  /**
   * How many of the runs this one delegated (sub-agents, workflow tools, network steps; the direct ones) still wait: for a
   * person, a time or an event. Absent when none does. A run that has not ended reads `suspended` while one waits; one that
   * ENDED reads its ending, and this number is what says that something under it is still open.
   */
  waitingChildren?: number;
  /**
   * When the run was created: epoch ms of its first record, as the writing process's clock read it
   * (`gnl_runs.created_at` on Sqlite and Postgres). With `runId` it is the key every run listing is
   * ordered and paged by, so a listing built from an array of summaries (the Studio's, the server's,
   * an organization's view) resumes after its last run exactly as a table does (run-cursor.ts). Every
   * first-party store fills it; a custom reader that leaves it out is paged by run id alone.
   */
  createdAt?: number;
}
/** Which end a listing starts from. Ascending is the order runs were created in. */
export type RunOrder = 'asc' | 'desc';

/** One run as a change feed hands it out: its summary and when it last changed (`gnl_runs.updated_at`). */
export type RunChange = RunSummary & {
  /** Epoch ms of the run's last write, as the WRITING process's clock read it. */
  updatedAt: number;
};

/** Journal read surface (timeline / time-travel / studio). */
export interface JournalReader {
  /**
   * Every run. A run is named by any ONE of its records: a `:model:`/`:tool:` entry (`RECORD_KEY_RE`),
   * its stamped `:input` (`runIdOfKey`), or its outcome record (`outcomeStatusOf` not null) — the only
   * record of a run canceled before it started, and the first one a run writes. A journal that lists
   * runs by the first two alone never lists such a run: its status, its count and its retention go with
   * it (`@gnldev/durable/testing` R1, R3). Status: `summarizeRun(runId, readRun(runId), outcomeRecord)`.
   */
  listRuns(): Promise<RunSummary[]>;
  /**
   * ORDERING CONTRACT: records come back in the order they were FIRST written; an overwrite (a tool
   * record going `running` → `succeeded`) keeps its place. A position the store assigns as it writes —
   * not a clock: Sqlite and Postgres number each new row (`gnl_run_journal.ord`, from one counter or
   * sequence for the store), the in-memory journal keeps insertion order. Read in this order:
   * reconstructState (Studio's /state and /diff, the CLI, chat history), forkRun's prefix, rollover's
   * carried conversation, compensation's reverse unwind, the loop chain limits.ts seeds, a2a's final
   * answer. It used to be `ORDER BY created_at, key` with `created_at` in the writer's milliseconds, and
   * that is not write order (H7, measured on Sqlite and Postgres): records written in one millisecond
   * came back by key — `model:10` before `model:2`, every tool after every step, so compensation undid
   * a charge before the reservation made after it — and a worker whose clock was behind put a resumed
   * run's later steps first. Rows a store holds from before its position existed (position 0 on Sqlite
   * and Postgres) come first, in the `(created_at, key)` order they always had: same-millisecond ties
   * among them stay as ambiguous as they were. `seq` is the position in the returned array.
   *
   * The engine reads it too to tell whether a FAILED call's own model step is still the open one (R31: once a
   * later step is recorded, the failure is history). A journal the engine runs on without `readRun` cannot tell,
   * so it fails closed: a failed call is never attempted again there, and is answered with its recorded error — an
   * `idempotent` tool's attempts cut by a kill between them end there too, instead of going on to `maxRetries`. A
   * store gains the new attempt of a call whose step is still open (a reply cut before delivery, a job's retry of
   * an unfinished step) by implementing it.
   */
  readRun(runId: string): Promise<JournalEntry[]>;
  /**
   * H8c (optional): CHEAP statistics for a run (COUNT + SUM(length(value)) — without transferring data).
   * loadReplayCache uses this for threshold checking: it checks the ledger's size before pulling it
   * fully into RAM; if over the threshold, the bulk cache is SKIPPED (replay falls back to
   * point-reads — same correctness, bounded memory).
   */
  readRunStats?(runId: string): Promise<{ entries: number; bytes: number }>;
  /**
   * P1.6b (optional): push-down status aggregate — `{ completed: n, suspended: m, ... }` computed by the
   * ENGINE (SQL `GROUP BY status` over the indexed gnl_runs summary), NOT by materializing every run
   * summary in the caller. Studio's /metrics uses this to get total/byStatus in O(distinct statuses)
   * instead of listRuns()'s O(all runs). Deliberately a reader capability (derived data, no write-path
   * bookkeeping → cannot drift, unlike status-transition counters would). Adapters without a cheap
   * aggregate (e.g. a pure-KV backend) simply leave it undefined — callers fall back to listRuns.
   */
  countRunsByStatus?(): Promise<Record<string, number>>;
  /**
   * (optional) How many runs there are — the same rows `listRuns()` returns, counted by the engine
   * (`SELECT COUNT(*)`), never listed. `runIdPrefix` counts only runs whose id starts with it — the
   * range an organization's view passes down (`withOrg`), read from the run id's index.
   *
   * Exists for the usage total (`getOrgUsage`): its run count was `listRuns().length`, which on the
   * 1M-run store the C+ audit measured read every run with their `:input` blobs — 17–18 s, 3.7 GB of
   * temp files — to produce one number. Unlike `countRunsByStatus` it takes the prefix, so a scoped view
   * CAN bridge it without leaking other organizations' counts; a journal written before it leaves it
   * undefined and callers count by listing, as before.
   */
  countRuns?(q?: { runIdPrefix?: string }): Promise<number>;
  /**
   * (optional) THE CHANGE FEED: runs ordered by when they last changed — `(updated_at, run_id)`
   * ascending — starting after `cursor`, or at `opts.since` (epoch ms, inclusive) when no cursor is given,
   * or at the beginning. At most `opts.limit` (default 200) per call. `nextCursor` names the last run
   * handed out (absent on an empty page); a page shorter than `limit` means the feed is caught up for
   * now — more rows can arrive later, which is why the cursor is still handed back.
   *
   * Every write to a run moves its `updated_at` (each journal entry, a tool record changing status, the
   * outcome), so a reader polling this sees step progress and status flips without reading every run.
   * What it does NOT see: a run DELETED (its row is gone). And `updated_at` is the writer's clock, set
   * inside a transaction that can commit after a reader has already passed that value — a consumer that
   * must not miss a change re-reads a fixed window behind its position (see Studio's GET /events).
   *
   * `runIdPrefix` narrows to runs whose id starts with it (an organization's range); a journal that
   * cannot filter by it may ignore it, and the scoped views check every row themselves.
   */
  listRunsChangedSince?(cursor?: string, opts?: { limit?: number; since?: number; runIdPrefix?: string }): Promise<{ items: RunChange[]; nextCursor?: string }>;
  /**
   * P0.3 a PAGINATED + FILTERED sibling of `listRuns()`
   * above. The array method stays exactly as-is (used EVERYWHERE — studio, budget.ts, toJournal's own
   * array bridge — turning it paginated would be a breaking change to every caller); this is an
   * ADDITIVE capability for consumers (server's GET /runs) that want a real page + filters instead of
   * materializing every run.
   * FILTER SEMANTICS (must match exactly, so a filtered page and an unfiltered scan never disagree):
   * `status` matches `summarizeRun`'s derivation — 'suspended' iff the run has ANY tool record with
   *     status:'suspended', else 'completed'.
   * `agent` matches the SAME `RunSummary.agent` field `listRuns()` already surfaces (from the run's
   *     invisible `:input` entry) — an exact string match.
   * Filtering MUST happen BEFORE pagination slicing (never filter-after-slice — that silently drops
   * items off a page and desyncs `nextCursor` from what the caller thinks they've seen).
   * NOTE (import-cycle avoidance): the query/page shapes below are a structural MIRROR of storage.ts's
   * `ListQuery`/`Page<T>` (same fields) rather than an import — storage.ts already imports
   * Journal/JournalReader/RunSummary FROM this file, so importing back would create a cycle. Any
   * RunJournal (storage.ts) satisfies this signature structurally via its own `listRuns(q)` — see
   * storage.ts's `toJournal()` bridge, which delegates this straight through.
   * OPTIONAL: a bare custom JournalReader that only implements the legacy array `listRuns()` simply
   * leaves this undefined — callers fall back to the array + in-memory filter/slice path.
   */
  listRunsPaged?(q?: {
    limit?: number;
    cursor?: string;
    status?: RunStatus;
    /**
     * Any of these statuses. The set of every status but 'completed' is what the approval inbox and the
     * usage total ask for, and Sqlite and Postgres answer it from the `gnl_runs_open` partial index —
     * reading those runs only. Same filter-before-slice contract as `status`; with both, both apply.
     */
    statuses?: readonly RunStatus[];
    agent?: string;
    /** WHOSE runs — matches `RunSummary.resourceId`; same filter-before-slice contract as `agent`. */
    resourceId?: string;
    /**
     * WHICH JOB — an EXACT match against `RunSummary.workKey` (never a prefix: `invoice-4` must not
     * answer for `invoice-4471`, or an operator's "show me this job" quietly becomes "show me this
     * family"). Same filter-before-slice contract as `agent`/`resourceId`.
     *
     * Not a uniqueness lookup, even though a workKey names one unit of work: the same key can appear
     * on several runs (`#<n>` reruns, or two scopes that happen to share a name), so this answers
     * with a page, like every other filter here.
     */
    workKey?: string;
    /** Only runs no other run started (`RunSummary.parentRunId` absent). Same filter-before-slice contract. */
    topLevel?: boolean;
    /** WHICH THREAD — matches `RunSummary.threadId` exactly; same filter-before-slice contract as `resourceId`. */
    threadId?: string;
    /** Runs whose id starts with this (see `ListQuery.runIdPrefix`); same filter-before-slice contract. */
    runIdPrefix?: string;
    /** `'desc'` lists newest first; default `'asc'`. See `ListQuery.order`. */
    order?: RunOrder;
  }): Promise<{ items: RunSummary[]; nextCursor?: string }>;
}

export type RunListQuery = {
  limit?: number;
  cursor?: string;
  status?: RunStatus;
  statuses?: readonly RunStatus[];
  agent?: string;
  resourceId?: string;
  workKey?: string;
  topLevel?: boolean;
  threadId?: string;
  runIdPrefix?: string;
  order?: RunOrder;
};

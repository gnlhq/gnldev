// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.
import { JournalBatch, JournalEntry, RunOrder, RunStatus, RunSummary } from './journal.js';
import { ProcessLiveness } from './liveness.js';
import { UpgradeOptions, UpgradeReport } from './upgrade.js';

// ── Common ──────────────────────────────────────────────────────────────────

/**
 * A page. If there's no `nextCursor`, it's the last page.
 *
 * `nextCursor` is OPAQUE to the caller: pass it back verbatim, never construct or parse one. That is
 * the contract; the encoding is not, and every adapter is free to change it.
 *
 * This used to claim the cursor was "NOT offset → O(log n) on a btree". It was neither: every
 * first-party adapter reads it as a row offset (`Number(q.cursor)`) and issues `LIMIT … OFFSET …`,
 * so a deep page costs a scan of everything before it, and a row inserted or deleted between two
 * requests shifts the window under the reader. Saying otherwise made the weaker guarantee look like
 * the stronger one — the reason the claim is written the other way round now is that a keyset cursor
 * is a change we intend to make, and the opacity above is what keeps it from being a breaking one.
 *
 * `WorkStore.list` is the first list that made it: its cursor is persisted by the queue and the
 * events consumer, so a window that shifts under the reader lost work (see `WorkStore.list`).
 * `RunJournal.listRuns` is the second (see run-cursor.ts). The other lists are still offsets.
 */
export interface Page<T> {
  items: T[];
  nextCursor?: string;
}
/** List query — present on every list method from day one (adding it later would be a breaking change). */
export interface ListQuery {
  limit?: number;
  cursor?: string;
  /**
   * P0.3 (RunJournal.listRuns only — MemoryStore/WorkStore ports ignore these):
   * optional run filters. Semantics MUST match `summarizeRun`'s status derivation (journal.ts:
   * 'suspended' iff the run has ANY tool record with status:'suspended', else 'completed') and the
   * `agent` field `listRuns` already surfaces on `RunSummary` (from the run's invisible `:input`
   * entry — see the "listRuns surfaces threadId + agent" conformance test). Adapters MUST filter
   * BEFORE slicing to `limit`/`cursor` — filtering after slicing silently drops matching items off a
   * page and desyncs `nextCursor`.
   */
  status?: RunStatus;
  /**
   * (RunJournal.listRuns only.) Any of these statuses — see `JournalReader.listRunsPaged`. The set of
   * every status but 'completed' reads the `gnl_runs_open` partial index on Sqlite and Postgres.
   */
  statuses?: readonly RunStatus[];
  agent?: string;
  /**
   * WHOSE runs to return — matches `RunSummary.resourceId` exactly (same `:input`-derived field the
   * summary surfaces). Same contract as `agent`: filter BEFORE slicing to `limit`/`cursor`, or a
   * matching item silently falls off a page and `nextCursor` desyncs from what the caller has seen.
   */
  resourceId?: string;
  /**
   * WHICH JOB — an EXACT match against `RunSummary.workKey` (the caller's declared name for the unit
   * of work, from the same `:input` entry). Exact and not prefix on purpose: `invoice-4` answering
   * for `invoice-4471` turns one operator question into a different one. Same filter-before-slice
   * contract as `agent`/`resourceId`, and the same honest cost — no adapter has a column for it.
   */
  workKey?: string;
  /** Only runs no other run started (`RunSummary.parentRunId` absent). Same filter-before-slice contract. */
  topLevel?: boolean;
  /** (RunJournal.listRuns only.) Runs on this thread (`RunSummary.threadId`). Same filter-before-slice contract. */
  threadId?: string;
  /**
   * (RunJournal.listRuns only.) Runs whose id starts with this — an organization's view asks for its
   * own `org:<id>:` runs this way. Sqlite and Postgres read it as a range of the run id's index, so a
   * small slice of a large store is not found by reading the rest; any other journal filters it like
   * the others. Same filter-before-slice contract.
   */
  runIdPrefix?: string;
  /**
   * (RunJournal.listRuns only.) `'desc'` lists newest first — what a run list on a screen shows.
   * Default `'asc'`, the order runs were created in. A cursor continues in the order it was handed
   * out in; it is not a position a caller converts between the two.
   */
  order?: RunOrder;
}
// ── 1) RunJournal = the PRESERVED journal ──────────────────────────────────────
// The durable core (run/durable-model/durable-tool/run-lock/time-travel) talks to this.
// ALL replay records live here: <runId>:model/tool/input/wf:*, <runId>:lock, mem-appended:<runId>,
// AND memory's replay-memoization om:<tid>:observe|reflect:<seq>.
// A superset of the existing `Journal` + `JournalReader` → existing adapters satisfy it structurally
// (except for paged listRuns); a RunJournal can be assigned anywhere a `Journal` is expected (putIfAbsent/listKeys are MANDATORY).
export interface RunJournal {
  /** A run's entries (model/tool), in write order. */
  readRun(runId: string): Promise<JournalEntry[]>;
  /** Runs — PAGINATED (NO full-table scan). */
  listRuns(q?: ListQuery): Promise<Page<RunSummary>>;
  incrBy(key: string, fields: Record<string, number>): Promise<Record<string, number> | void>;
  getCounters(key: string): Promise<Record<string, number> | undefined>;
  now(): Promise<number>;
}
export interface ThreadRecord {
  id: string;
  resourceId: string;
  title?: string;
  metadata?: Record<string, unknown>;
  parentThreadId?: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}
/** A single message row (NOT a blob log → per-message atomic insert). */
export interface MessageRecord {
  threadId: string;
  seq: number;
  role: string;
  text?: string;
  embedding?: number[];
  metadata?: Record<string, unknown>;
  ts: number;
  /** The raw AI SDK message object. */
  message: unknown;
  /**
   * Recall provenance (set ONLY on records returned by `recall()`, and only on the actual similarity
   * HITS — `messageRange` context neighbors ride along unscored). Never persisted: the adapters stamp
   * it on the per-call copy so callers can answer "WHY did this message enter the context" (see
   * MemoryContextProvenance in memory.ts / the `:memctx` journal record). Before this, every adapter
   * computed the cosine score, used it to rank, and dropped it at the return boundary.
   */
  score?: number;
}
export interface Observation {
  id: string;
  text: string;
  createdAt: number;
  sourceIds: string[];
  level: number;
  condensed?: boolean;
}
/** @internal — the storage port's own query options: gnl's memory builds them, an adapter reads them. */
export interface RecallOptions {
  topK?: number;
  threshold?: number;
  /**
   * P1.5 expand each recalled hit with its surrounding messages BY SEQ within the
   * same thread — `n` is sugar for `{before: n, after: n}` (asymmetric windows supported). Adapters
   * (in-memory/sqlite/postgres-storage) apply this AFTER topK selection, dedup overlapping windows, and
   * return the union in seq order.
   */
  messageRange?: number | { before: number; after: number };
  /**
   * P1.5 metadata filter, applied BEFORE topK selection (a filtered-out message
   * must not consume a topK slot). `{field: value}` is sugar for `{field: {$eq: value}}`. See
   * `matchFilter` for the full operator subset ($eq/$ne/$gt/$gte/$lt/$lte/$in/$nin).
   */
  filter?: Record<string, unknown>;
  scope?: 'thread' | 'resource';
  resourceId?: string;
  /** Code-only: set by an organization's view. See `MEMORY_PARTITION`. */
  readonly [MEMORY_PARTITION]?: string;
}
/**
 * The partition a memory SCAN covers — a resource-scoped `recall`, a `listThreads` — named by WHO IS
 * ASKING, never by an argument the request supplies.
 *
 * Organization rows live physically in the root store under `org:<id>:` (`withOrgStorage`), and a
 * resource id is not unique across partitions. The first fix took the partition from the anchor
 * thread id: an id under `org:acme:` ranked acme's threads. But a thread id is the client's to choose,
 * so a root caller who named its thread `org:acme:fresh` recalled acme's rows (measured through REST:
 * acme's secret in the root user's prompt), and `listThreads({ resourceId })` on the root store simply
 * listed them.
 *
 * So: a store's own methods cover the ROOT's rows — every thread outside `org:`. An organization's
 * view (`withOrgStorage`) asks for its partition by passing `[MEMORY_PARTITION]: 'org:<id>:'` in the
 * options. The key is a Symbol: code holding the view can pass it; a request body (JSON) cannot.
 * ADR-0001: "In the root scope, every organization's rows are hidden."
 */
export const MEMORY_PARTITION: unique symbol = Symbol.for('@gnldev/durable.memoryPartition');
/** The code-only option an organization's view adds to a memory scan. See `MEMORY_PARTITION`. */
export interface MemoryPartitionOption {
  readonly [MEMORY_PARTITION]?: string;
}
/**
 * A message on the way IN. Identical to `MessageRecord` except that `seq` may be omitted, in which
 * case the store assigns it (see `MemoryStore.appendMessages`).
 *
 * Widening the existing parameter rather than adding a second method is deliberate: `cloneThread` and
 * transcript import genuinely need to place rows at chosen positions, so both modes have to exist, and
 * two methods would mean the same INSERT written twice in every adapter. `MessageRecord[]` is still
 * assignable here, so callers that pass explicit positions are unaffected.
 */
export type MessageAppend = Omit<MessageRecord, 'seq'> & { seq?: number };
export interface MemoryStore {
  upsertThread(rec: ThreadRecord): Promise<void>;
  getThread(id: string): Promise<ThreadRecord | undefined>;
  /** If resourceId is given, that user's threads; otherwise global (studio). PAGINATED. */
  /**
   * Threads, newest first — in the caller's partition only, like `recall`: the root store lists no
   * organization's thread, and an organization's view lists its own (`MEMORY_PARTITION`).
   */
  listThreads(q: { resourceId?: string } & ListQuery & MemoryPartitionOption): Promise<Page<ThreadRecord>>;
  /**
   * THIS STORE'S HALF of a thread delete: the thread record, its messages, observations, batch markers
   * and its thread-scoped working memory (`workingMemoryScope.thread(id)`, and the 0.6 key
   * `legacyWorkingMemoryScope.thread(id)` when there is one). The record goes with the rest, not as a
   * tombstone: one kept its owner's id and the thread's id after an erasure, and nothing read it — every
   * reader already skipped it — so it served no purpose but to name the person.
   *
   * ATOMIC AGAINST AN APPEND: a batch's rows and its marker go together or stay together — an append
   * lands wholly before the delete or wholly after it. A run deleted while it runs takes back what it
   * appended after the deletion by its marker (`retractBatch`); rows whose marker went without them
   * stay in the deleted thread for good. The shipped stores hold the thread's append lock across one
   * transaction (Postgres) or delete in one transaction (Sqlite).
   *
   * Not a thread delete by itself: the thread's runs, its journal state, its observation vectors and
   * its owner record live elsewhere. `purgeThread(journal, id, { memory: store })` (model.ts's plan, or
   * `AgentMemory.deleteThread`) deletes all of it and calls this as one of its steps, handing on the caller's
   * `allowInFlight` (a store's own handle runs the store's purge, which refuses a run in flight unless told).
   */
  deleteThread(id: string, opts?: { allowInFlight?: boolean }): Promise<void>;

  /**
   * Append messages to the tail of a thread, atomically.
   *
   * `seq` IS OPTIONAL, and omitting it is the normal case. The store then assigns the next positions
   * itself, inside the same transaction that writes the rows, serialised per thread — so two callers
   * appending at once both land, one after the other, and neither loses anything.
   *
   * Supply `seq` only when you are reproducing positions that already have meaning: cloning a thread,
   * or importing a transcript. Those rows are written exactly where you say, and `(threadId, seq)` is
   * a CAS key, so writing the same row twice leaves one copy.
   *
   * WHY THIS IS NOT THE CALLER'S JOB. It used to be: `AgentMemory.append` read the thread, took
   * `existing.length` as the next position, and wrote there. Two runs answering one thread both read
   * the same length, both claimed the same positions, and `ON CONFLICT DO NOTHING` silently discarded
   * the loser — measured at a third of all messages under a three-way concurrent turn. A position is
   * only meaningful relative to the tail at the instant of writing, so only the writer can assign it.
   *
   * The previous version of this comment promised that "a concurrent append neither loses nor
   * double-writes". The first half was false in exactly the way above; the second half was true but
   * not because of this method — replay protection comes from the run-level marker in run.ts, and
   * appending the same batch twice through `AgentMemory` was measured to produce two copies.
   *
   * The batch is all-or-nothing. A half-written batch is worse than a lost one: a `tool-call` whose
   * `tool-result` never arrived makes later turns on that thread fail at the provider, until it
   * slides out of the memory window — five consecutive failures, measured, with the default preset.
   */
  appendMessages: (threadId: string, rows: MessageAppend[]) => Promise<void>;
  /**
   * Append a batch AT MOST ONCE, identified by `batchKey`. Returns false when that key was already
   * applied to this thread, in which case nothing is written.
   *
   * OPTIONAL. A store without it falls back to the run-level marker in run.ts, which is weaker in a
   * way worth stating: that marker is written AFTER the append returns, so a process that dies in
   * between leaves it unset, and the retry appends the whole turn a second time — same `toolCallId`
   * included, which real providers reject. Measured on sqlite through the full run path: 25 rows
   * became 50. Implementing this closes that window by construction, because the identity and the
   * rows land in one transaction and "written but not marked" stops existing.
   *
   * The key belongs beside the messages, not in the journal: that is what lets `composite()` put the
   * journal on one engine and memory on another without the guarantee falling apart.
   */
  appendMessagesOnce?: (threadId: string, rows: MessageAppend[], batchKey: string) => Promise<boolean>;
  /** Thread messages — PAGINATED (NO blob loading). */
  getMessages(threadId: string, q?: ListQuery): Promise<Page<MessageRecord>>;
  /**
   * Vector recall (thread or resource scope).
   *
   * `scope: 'resource'` ranks the user's threads in the CALLER'S partition only — the root's, or the
   * organization's whose view is asking (`MEMORY_PARTITION`) — never one derived from `threadId`. A
   * resource id names a user of one scope: `u-1` in the root and `u-1` in organization acme are two
   * people, and the root's recall must not return `org:acme:` rows (ADR-0001: "In the root scope, every
   * organization's rows are hidden"). The partition is applied BEFORE `topK`, so a foreign row can never
   * take a slot. To search one organization's threads, recall through that organization's view:
   * `withOrgStorage(storage, orgId).memory.recall(...)`.
   */
  recall(threadId: string, queryEmbedding: number[], opts: RecallOptions): Promise<MessageRecord[]>;

  /** `scopeId` is a `workingMemoryScope` key. */
  getWorkingMemory(scopeId: string): Promise<unknown>;
  setWorkingMemory(scopeId: string, data: unknown): Promise<void>;
  /** Removes the record, not only its value: a person's key names them. Returns whether one existed. */
  deleteWorkingMemory(scopeId: string): Promise<boolean>;

  /** ONLY final/derived observation texts (LLM-memoization stays in RunJournal). */
  getObservations(threadId: string): Promise<Observation[]>;
  putObservations(threadId: string, obs: Observation[]): Promise<void>;

  /**
   * FLOW-10 (optional capability): truncate a thread's tail — deletes every message with
   * `seq > afterSeq`; `afterSeq` itself, and everything before it, is KEPT (afterSeq is EXCLUSIVE
   * as a delete boundary, INCLUSIVE as a keep boundary). Anchored on `MessageRecord.seq` — a stable
   * per-thread sequence number — rather than a list index, because an index can shift under a
   * concurrent append while `seq` cannot.
   * Use case: "edit & resend" / "regenerate" in a chat UI. Today those flows only truncate the
   * CLIENT's view; the server-side thread keeps both the abandoned and the corrected turn, so the
   * next run replays both back to the model. This method lets a caller make the server's history
   * match what the user sees after such an edit.
   * Returns the number of messages actually removed, so a caller can surface e.g. "6 messages
   * removed" to the user.
   * Boundary behavior: unknown/nonexistent threadId → 0, never throws. `afterSeq` at or above the
   * thread's highest existing seq (nothing to remove) → 0. `afterSeq` below the thread's lowest
   * existing seq → removes ALL of the thread's messages and returns that count.
   * OPTIONAL: adapters that don't implement this leave the method `undefined`. Callers MUST treat an
   * absent method as "capability not available" (e.g. respond 501 / fall back) — never call it
   * unconditionally.
   */
  deleteMessagesAfter?(threadId: string, afterSeq: number): Promise<number>;

  /**
   * (optional) Takes back what `appendMessagesOnce` wrote under `batchKey` on this thread: those rows
   * and the batch's own record. Returns how many messages went; an unknown batch is 0.
   *
   * Called by a worker whose run was deleted while it ran (erasure-fence.ts): the turn it appended after
   * the deletion is the deleted run's, and only the worker knows which batch it was. Without it a turn
   * written in that moment stayed in the thread for good — nothing named it any more, so no later
   * erasure could find it (measured, c-erasure CE-2). Every bundled store implements it.
   */
  retractBatch?(threadId: string, batchKey: string): Promise<number>;

  /**
   * (optional) Deletes EVERY row of one partition — `org:<id>:` — in every table this store keeps: the
   * threads, their messages, observations and batch markers, and every working-memory record (a
   * thread's and a person's alike). The memory-store half of an organization's deletion
   * (`purgeOrganization`, model.ts `ORGANIZATION_DEPENDENTS`); the rows go outright, with no tombstone,
   * so an organization registered again under the id starts empty. Returns how many rows went.
   *
   * Refuses (throws) anything but an organization's prefix (`orgPrefix`): the root has no partition this
   * method may name. Not offered through an organization's view: an organization does not delete itself.
   * A store whose threads carry runs refuses before anything is deleted while one of them is in flight, unless
   * `allowInFlight` (as `deleteThread`).
   */
  deletePartition?(partition: string, opts?: { allowInFlight?: boolean }): Promise<number>;
}
// ── 3) VectorStore = RAG corpus (structurally compatible with the rag package) ─

export interface VectorDoc {
  id: string;
  text: string;
  metadata?: Record<string, unknown>;
  /**
   * Partition this document belongs to. Documents in different namespaces never see each other.
   *
   * `undefined` is its own partition — the un-namespaced one — and is NOT a wildcard. That asymmetry is
   * the point: a store written before namespaces existed keeps every document in it, and a caller that
   * asks for namespace `x` must never be answered from it. See `VectorQueryOptions.namespace`.
   */
  namespace?: string;
  /**
   * The end user this document belongs to, inside its namespace. A document is either someone's
   * (`owner`), everyone's (`shared: true`), or unlabelled — and an unlabelled one is visible to no end
   * user. See `VectorQueryOptions.visibleTo`.
   */
  owner?: string;
  /** Visible to every end user of the namespace: the organization's general documents. */
  shared?: boolean;
}
export interface VectorItem extends VectorDoc {
  embedding: number[];
}
export interface VectorMatch extends VectorDoc {
  score: number;
}
/**
 * Narrows which documents a query may be answered from — see `VectorStore.query`.
 * @internal — the storage port's own query options: gnl's readers build them, an adapter reads them.
 */
export interface VectorQueryOptions extends VectorPartitionOption, VectorAllPartitionsOption {
  /**
   * Only documents in this namespace are eligible. Omitted means the ROOT's documents: every
   * namespace that is not an organization's (`org:<id>`), and documents with none. ADR-0001: in the
   * root scope every organization's rows are hidden, as a memory scan is (`MEMORY_PARTITION`). Code
   * that must search every organization too passes `[VECTOR_ALL_PARTITIONS]: true`.
   *
   * `withOrgStorage` supplies it on every call, so an organization-scoped store cannot be queried
   * without one. That is deliberate: an optional filter defaulting to unrestricted is safe as a port
   * contract and unsafe as an isolation mechanism, so the isolation lives in the wrapper — which
   * always passes it — rather than in this default.
   */
  namespace?: string;
  /**
   * Answer on behalf of this end user: only documents that are theirs (`owner`) or everyone's
   * (`shared`). An unlabelled document is neither — a label forgotten at upload reads as "not found",
   * never as "everyone's". Omitted means no end user, and nothing is narrowed.
   */
  visibleTo?: string;
  /**
   * Metadata narrowing, before ranking (`vectorMetadataMatches`). A value is a string, number, boolean
   * or `null`, and must equal (`===`) the document's value; `undefined` means the document has no such
   * key. An array, object or function value is refused (`VectorFilterError`, `assertVectorFilter`) —
   * the same on every store, at a query and at a delete. `createRagTool` passes its `filter` here; this
   * storage ignored it, so a RAG tool with a filter answered from outside it on every store.
   */
  filter?: Record<string, unknown>;
}
/** What `VectorStore.delete` removes: every given condition must match. No condition removes nothing. */
export interface VectorDeleteWhere extends VectorPartitionOption, VectorAllPartitionsOption {
  /*
   * Without a `namespace`, a delete takes the ROOT's documents only — `outsideOrganizations` is the
   * default (`vectorDeletePlan`). An erasure of the same id in every organization passes
   * `[VECTOR_ALL_PARTITIONS]: true` (`purgeResource` without `outsideOrganizations`).
   */
  ids?: string[];
  /** Every document of this end user — the erasure path (`purgeResource(…, { vectors })`). */
  owner?: string;
  namespace?: string;
  /**
   * Only documents OUTSIDE every organization: no namespace, or one that is not an organization's
   * (`org:<id>`, the namespace `withOrgStorage` writes). The documents half of `purgeResource`'s
   * `outsideOrganizations`: erasing the organization-less `bob` named the owner alone and also took
   * acme's and globex's `bob`, who are other people. It narrows, it never selects: alone it is no
   * condition, and with an organization's `namespace` it matches nothing.
   *
   * A store that honours it says so with `VectorStore.rootOutsideOrganizations`. One written before
   * it would read this delete as "the owner everywhere", so erasure refuses such a store.
   */
  outsideOrganizations?: boolean;
  /** Metadata narrowing, as `VectorQueryOptions.filter`. An empty filter is no condition. */
  filter?: Record<string, unknown>;
}
/**
 * The code-only grant an organization's view (`withOrgStorage(...).vectors`) adds to every call it
 * makes on the ROOT store: `[VECTOR_PARTITION]: 'org:<id>'` on each upserted item, on the query options
 * and on the delete condition. The vector twin of `MEMORY_PARTITION`: a Symbol, so code holding the
 * view (or building one, like an organization's observational memory) can pass it and a request body
 * (JSON) cannot.
 *
 * Without it a call is the ROOT's, and `assertRootVectorNames` refuses any namespace or id in the
 * organizations' reserved space. ADR-0001: in the root scope every organization's rows are hidden —
 * including when the caller names one.
 */
export const VECTOR_PARTITION: unique symbol = Symbol.for('@gnldev/durable.vectorPartition');
/** The code-only option an organization's view adds to a vector call. See `VECTOR_PARTITION`. */
export interface VectorPartitionOption {
  readonly [VECTOR_PARTITION]?: string;
}
/**
 * The code-only grant to reach EVERY partition from the root store: a query or a delete without a
 * `namespace` then spans the root's documents and every organization's. Without it, such a call is the
 * root's alone (`vectorQueryScope`, `vectorDeletePlan`) — ADR-0001, as `MEMORY_PARTITION` is for memory.
 * A Symbol, so code can pass it and a request body (JSON) cannot. It names nothing: the naming rule
 * (`assertRootVectorNames`) is unchanged. Passed by `purgeResource` without `outsideOrganizations`. The root scope's
 * alone: an organization's view (`withOrgStorage(storage, o).vectors`) that passes it is refused, nothing read.
 */
export const VECTOR_ALL_PARTITIONS: unique symbol = Symbol.for('@gnldev/durable.vectorAllPartitions');
/** The code-only option that widens a root vector query or delete to every partition. See `VECTOR_ALL_PARTITIONS`. */
export interface VectorAllPartitionsOption {
  readonly [VECTOR_ALL_PARTITIONS]?: true;
}
export interface VectorStore {
  upsert(items: VectorItem[]): Promise<void>;
  /**
   * Nearest `topK` documents to `embedding`, most similar first.
   *
   * `opts` FILTERS BEFORE RANKING, in every implementation. Filtering afterwards would return the top
   * `topK` across all namespaces and then discard most of them, so a caller asking for 4 results from
   * its own namespace would get however few of the global top 4 happened to be its own — while looking
   * entirely correct. There would be no leak and no error; the answer would just quietly be worse for
   * every organization but the busiest one.
   */
  query(embedding: number[], topK: number, opts?: VectorQueryOptions): Promise<VectorMatch[]>;
  /** Removes the documents matching every given condition; returns how many. No condition removes nothing. */
  delete?(where: VectorDeleteWhere): Promise<number>;
  /**
   * `true` when a call WITHOUT a namespace stays outside every organization — `query` skips their
   * documents (`vectorQueryScope(opts).outsideOrganizations`) and `delete` leaves them
   * (`vectorDeletePlan`) — unless it carries `VECTOR_ALL_PARTITIONS`. ADR-0001. Declared, not assumed:
   * an organization's write into a store that does not declare it is refused
   * (`assertRootOutsideOrganizations`), so organizations' documents only ever sit in a store that keeps
   * them from the root; root erasure and root ingest refuse such a store too.
   */
  readonly rootOutsideOrganizations?: boolean;
}
// ── 4) WorkStore = queue + events + scheduler primitive (has its OWN namespace; doesn't pollute RunJournal) ──

/** A record's entry in a ready set (`WorkStore.appendReady`). */
export interface ReadyEntry {
  /** The ready set — one per consumer (@gnldev/queue's is `qready`); a set's entries span namespaces. */
  set: string;
  /** What `takeReady({ skipKinds })` matches (the queue: the job's type). */
  kind: string;
  /** Not taken before this time (epoch ms; compared with `takeReady`'s `now`). */
  notBefore: number;
  /** The clock `floor` is read at (the rank rule, `WorkStore.appendReady`). */
  now: number;
  /** How far past its namespace's last entry it is ranked (default 1). */
  step?: number;
}
/**
 * Who holds a taken entry (`WorkStore.takeReady`): a holder stamp, judged by the one rule every claim is
 * judged by (liveness.ts `stampIsLive`) — the attempt that took it (`hold`), the process it runs in
 * (`proc`), and only when neither can answer, its age (`at`, the take's `now`) against `ttlMs`.
 */
export interface ReadyHolder {
  hold: string;
  proc?: string;
  ttlMs: number;
}
/** What `WorkStore.takeReady` takes. */
export interface ReadyTake {
  now: number;
  /** Written on the taken entry: it is not handed out again while this holder holds it. */
  holder: ReadyHolder;
  skipKinds?: readonly string[];
}
/** A held entry (`WorkStore.heldReady`): its id and its holder's stamp. */
export interface ReadyHeld extends ReadyHolder {
  id: string;
  /** The take's `now`. */
  at: number;
}
/** What `WorkStore.takeReady` gives: the record's namespace and id (read it with `WorkStore.read`). */
export interface ReadyItem {
  ns: string;
  id: string;
}
/** What `WorkStore.appendReady` resolves to when the store reports (see the port): the id and whether it was there. */
export interface CreatedRecord {
  id: string;
  /** `true`: the record was already there before this write; `false`: this write made it. */
  existed: boolean;
}
/** One record of `WorkStore.appendMany`: a log record, with its ready entry when it has one. */
export interface WorkRecord {
  ns: string;
  payload: unknown;
  id: string;
  entry?: ReadyEntry;
}
export interface LogRecord<T = unknown> {
  id: string;
  payload: T;
  ts: number;
}
export interface WorkStore {
  /** Idempotent append to an append-only log (same id → a single record). Returns eventId/jobId. */
  append(ns: string, payload: unknown, id?: string): Promise<string>;
  /**
   * List a log namespace — PAGINATED, in append order.
   *
   * THE CURSOR IS A POSITION, NOT A COUNT. @gnldev/queue (`qcursor`) and @gnldev/events
   * (`evtcursor:*`) persist `nextCursor` and resume from it in every process, so it means "every record
   * before this one has been handled". Two things may therefore never move a record across it:
   *   · a deletion (`deleteIdPrefix`, `deletePrefix`) of records BEHIND it. The cursor used to be a row
   *     offset: erasing 300 of one person's jobs shifted everyone else's rows 300 places under a cursor
   *     that stayed put, and their pending jobs never ran;
   *   · the producer's clock. Records used to be ordered by the writer's `Date.now()`, so a producer 5s
   *     behind wrote BEFORE the cursor and was never read.
   *   · the version of the process that wrote it. During a rolling deploy a 0.9 process keeps writing
   *     with its own statement, which knows nothing of positions.
   * Every bundled store orders by a store-assigned per-namespace sequence (`LogPosition`), which only
   * grows — deletions leave gaps, never reuse — and hands out the cursor as the last record's position.
   * WHERE a record gets its number differs by store, and the rule they share is that a number is
   * always above every number already handed out, so no writer, of any version, can put a record
   * behind a cursor:
   *   · in-memory: at append (one writer).
   *   · SQLite: at insert, by a trigger in the database (`gnl_work_log_number`), so a 0.9 process's
   *     INSERT on the same file is numbered too — inside its own write, under SQLite's single writer
   *     lock. A row the trigger never saw (written before it existed, or reset by `adoptIntoOrg`) is
   *     numbered by the first `list` that sees it.
   *   · Postgres: by the reader. The write is the same one 0.9 made, and `list` numbers every committed
   *     unnumbered record after all numbered ones before it reads a page, with the counter row locked
   *     until commit; a record still being written is invisible to that numbering and gets a later
   *     number when it is seen.
   * A cursor the store did not issue (a 0.9 row offset) restarts
   * at the head: the queue and the consumer skip finished records by their markers, so that costs one
   * re-scan and nothing runs twice.
   */
  list<T = unknown>(ns: string, q?: ListQuery): Promise<Page<LogRecord<T>>>;
  /**
   * One record of a log namespace by its id, or `undefined` — a point read: every bundled store keys
   * the log by `(ns, id)`. A record `list` has not numbered yet is read too (it was appended). What
   * reading one job needs: finding one record by `list` read the namespace from its head, so its cost
   * grew with every record before it, another organization's included.
   */
  read<T = unknown>(ns: string, id: string): Promise<LogRecord<T> | undefined>;
  /**
   * (optional) The names of the log namespaces that start with `prefix` (literal, no wildcard) and hold
   * at least one record, in byte order, a page at a time: `nextCursor` is the page's last name, and the
   * next page starts after it. A cursor is a NAME, not a count, so a namespace that gets its first record
   * while the pages are read appears when its name is after the cursor, and one that held a record when
   * a page before it was read is never passed. What a reader of many logs at once asks first (@gnldev/queue
   * `listAllJobs`: every organization's lane, each then read with `list`). Each name is one index probe
   * (Postgres, MySQL, SQLite, MongoDB), so the cost grows with the names returned, not with the records.
   * Every bundled store implements it.
   */
  listNamespaces?(prefix: string, q?: ListQuery): Promise<Page<string>>;
  /**
   * A READY SET: the records of some namespaces a consumer may take now, and the order it takes them in
   * — what a shared worker asks ONE question of: "the next record, fairly, and nobody else's". It used to
   * read every log from a cursor and try each record in turn, so an idle poll cost a query per namespace
   * (per organization) and one organization's backlog stood in front of another's ready record.
   *
   * `appendReady` is `append` and the record's entry in `entry.set`, in ONE write: a record is never in
   * the log without its entry, nor an entry without its record. Idempotent like `append`: an existing
   * record is left alone, and its entry is added only when it has none.
   *
   * THE RANK RULE, the same in every store: an entry's rank is `max(floor, top + step)`, where `top` is the
   * highest rank among the set's entries of the SAME namespace (0 when it has none) and `floor` the lowest
   * among the set's entries ready at `entry.now` (0 when none is). So a namespace's entries are ranked in
   * append order, one `step` apart, and a namespace with nothing waiting joins at the front of the round
   * under way: entries are taken by rank, so every namespace with work is served once per round — and
   * `step` below 1 gives a namespace more turns per round. Ranked in the namespace's own turn — one
   * statement on its lane row (Postgres, MySQL), one document write (MongoDB), the one writer (SQLite) —
   * with the inputs as that turn sees them: two entries of one namespace appended at once are ranked one
   * after the other, never the same; entries of different namespaces are ranked at once.
   *
   * THE REPORT: the write that creates the record knows whether it was already there (an upsert's inserted
   * row, affected rows, a document's existence), so it says so — `{ id, existed }`, `existed` true when the
   * record (`ns`, `id`) was there before this call's write. Of several creates of one new id at once exactly
   * one says `existed: false`. A store may still return the id alone (`CreatedRecord` is the addition):
   * its answer is read as "may have existed" (`oneExisted`) and whoever needs the fact reads for it.
   */
  appendReady(ns: string, payload: unknown, id: string, entry: ReadyEntry): Promise<string | CreatedRecord>;
  /**
   * Many records, and the entries of those that carry one, in ONE write: all of them, or — on any failure,
   * a crash included — none. What `append` and `appendReady` one after another would leave, idempotent
   * the same way (a record or entry already there stays; an id the call repeats counts once, the first),
   * with each namespace's entries ranked in ONE turn (`planAppendMany`, `rankAppendMany`): the first by the
   * rank rule, each next one step after it — so a call of 5 000 entries of one namespace takes its turn
   * once, not 5 000 times. The entries of one call share a set and a `now`. Namespaces of one call are
   * ranked as if appended at once (each from the set's `floor` without the call's other entries).
   *
   * THE REPORT, as `appendReady`'s: an array with one answer per record of the call, in the call's order —
   * `true` when the record was there before this call's write (a repeat of an id inside the call is `true`
   * too: the first of them made it). A store that returns nothing is read as "may have existed"
   * (`manyExisted`).
   */
  appendMany(records: readonly WorkRecord[]): Promise<void | readonly boolean[]>;
  /**
   * An entry let go: held by nobody, and not ready again before `notBefore` (its rank kept). With `hold`,
   * only while that holder still holds it (a late let-go never frees a later holder's). No entry → nothing happens.
   */
  deferReady(set: string, id: string, notBefore: number, hold?: string): Promise<void>;
  /** Removes an entry (its record stays in its log). */
  dropReady(set: string, id: string): Promise<void>;
  /** Exactly-once consumer ack (CAS): true on the first call, false on subsequent ones. */
  ackOnce(key: string): Promise<boolean>;
  /**
   * (optional) Delete every LOG RECORD whose id starts with `idPrefix`, in every namespace. An owned
   * job or event carries its owner in its id (`ownedName`), so this is how one person's jobs and
   * events are erased without the store knowing what a job is. The prefix is LITERAL (no wildcard
   * characters), and KV keys are not touched — only log records, and their ready-set entries
   * (`appendReady`). Every bundled store implements it (in-memory, SQLite, Postgres); `eraseSubject`
   * refuses a work store without it.
   */
  deleteIdPrefix?(idPrefix: string): Promise<number>;
}
// ── 5) CacheStore = content-addressed cache (optional TTL) ────────────────────

export interface CacheStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, opts?: { ttlMs?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * (optional) Every entry whose key starts with `prefix` — the cache half of an organization's deletion
   * (`purgeOrganization`): an organization's view keys its entries `org:<id>:…`, and a cached answer is
   * the organization's data like any other. Literal, not a pattern. Returns how many went. Every bundled
   * store implements it; `purgeOrganization` refuses a cache without it rather than leave entries behind.
   */
  deletePrefix?(prefix: string): Promise<number>;
}
// ── 6) MetaStore = schema_version / capability persistence ────────────────────

export interface MetaStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  /** (optional) Every key starting with `prefix`, as `CacheStore.deletePrefix` — an organization's view keys its own `org:<id>:…`. */
  deletePrefix?(prefix: string): Promise<number>;
}
// ── Storage (composite) + Capability ───────────────────────────────────────

/** A port's level of support in a storage. `none` = this store must be overridden with another storage. */
export type CapabilityLevel = 'full' | 'scan' | 'ttl' | 'none';
export interface CapabilityMatrix {
  runs: CapabilityLevel; // always 'full' for a usable storage
  memory: CapabilityLevel;
  vectors: CapabilityLevel;
  work: CapabilityLevel;
  cache: CapabilityLevel;
}
/** A unit that carries all the store ports + its capability. A single storage does NOT have to provide every port. */
export interface Storage {
  readonly name: string;
  readonly capabilities: CapabilityMatrix;
  readonly runs: RunJournal;
  readonly memory?: MemoryStore;
  readonly vectors?: VectorStore;
  readonly work?: WorkStore;
  readonly cache?: CacheStore;
  readonly meta: MetaStore;
  /** Schema/table setup (idempotent). Called automatically once the storage is handed to the registry. */
  init?(): Promise<void>;
  /**
   * This process's liveness on this store (process-liveness.ts): what a detached run's executor holds
   * while it lives, and what another process asks before taking its runs over. Optional: a store that
   * only one process can reach needs none (the in-memory store), and one that others can reach and
   * cannot answer leaves the registry asking for one explicitly.
   */
  processLiveness?(): import('./liveness.js').ProcessLiveness | Promise<import('./liveness.js').ProcessLiveness>;
  close?(): Promise<void>;
  /**
   * Brings a store 0.18 wrote up to this version (from 0.18 only: an older store is refused with "upgrade to
   * 0.18 first"): the steps of the upgrade (`UPGRADE_STEPS`) and the registered package steps, every pending one or
   * those named in `only` (a 0.18 step name is refused). `dryRun` lists them and their state, writing nothing — what
   * `gnl upgrade --list` prints. Each step is resumable. A store with nothing to upgrade leaves it out.
   */
  upgrade?(opts?: import('./upgrade.js').UpgradeOptions): Promise<import('./upgrade.js').UpgradeReport>;
  /**
   * H12 (optional): reclaiming DELETED space back to DISK (compaction). purge/sweep rows are logically
   * deleted but the engine does NOT RETURN empty pages to the OS (it reuses them → doesn't grow
   * unbounded, but the file doesn't shrink after a big purge). `compact` reclaims this space: SQLite
   * `wal_checkpoint(TRUNCATE)` + `VACUUM`; Postgres's default `VACUUM` (non-locking, returns free space
   * to the freelist — for OS-level reclaiming use `{ full: true }` → `VACUUM FULL`, which LOCKS the
   * table, only during a maintenance window). Should be called rarely, via cron (NOT on every write).
   * `reclaimedBytes` is the approximate disk reclaimed (-1 if unknown).
   */
  compact?(opts?: { full?: boolean }): Promise<{ reclaimedBytes: number }>;
  /**
   * Moves data written BEFORE organizations were configured into `orgId`.
   *
   * A deployment that ran without `org` wrote unprefixed keys. Turning organizations on does not
   * migrate them, so every one of those rows becomes invisible to organization-bound identities while
   * remaining visible to an unscoped operator — measured on a real free-tier database: the operator
   * still saw its runs, `acme` saw none. Nothing is lost and nothing leaks, but to the people using it
   * their entire history has disappeared, which is the same "the owner cannot reach their own data"
   * failure the scoping itself is written to avoid.
   *
   * ENGINE-LEVEL on purpose. The ports cannot express this: `vectors` has only `upsert`/`query`,
   * `cache` only `get`/`set`/`delete`, `meta` only `get`/`set` — none of them can enumerate what they
   * hold, so a migration written against the port interfaces could reach the run journal and the
   * conversation store and nothing else. Each adapter knows its own key layout and can move all of it.
   *
   * Only rows that are NOT already organization-prefixed are touched, so it is idempotent: running it
   * twice moves nothing the second time, and it can never nest `org:a:org:b:`. Call it ONCE, with the
   * deployment stopped — an upgrade is not a live operation, and this does not coordinate with writers.
   *
   * REFUSES an organization that is not registered (no registered `organizations` row on the store), because the mistake it
   * prevents is irreversible: adopting into a mistyped id moves every row under that prefix, and
   * running it again with the correct name skips them as `alreadyScoped`. `allowUnregistered: true`
   * opts out for a deployment with no registration path.
   *
   * REFUSES while a run is still executing. Measured on SQLite with a live model call: the migration
   * moved three of the run's keys and the run wrote its next one at the root, leaving the same
   * exactly-once claim marker in two places — no error, no whole record. The transaction protects the
   * migration from failing halfway; it does not stop anything else writing meanwhile.
   * `allowInFlight: true` opts out for runs known to be abandoned.
   *
   * NEVER OVERWRITES what the organization holds (adoption.ts `onAdoptionCollision`): a root record whose
   * organization twin exists — a thread's owner record, a run, a memory thread, a meta or work key —
   * refuses the whole adoption before anything moves (`AdoptionConflictError`, every id named); a counter
   * is summed into the organization's; a cache entry (content-addressed) stays the organization's. A
   * scope's facts (`thread:records:v1`) never move.
   *
   * `dryRun` reports the same counts without writing, and refuses the same conflicts.
   */
  adoptIntoOrg?(orgId: string, opts?: { dryRun?: boolean; allowUnregistered?: boolean; allowInFlight?: boolean }): Promise<AdoptIntoOrgResult>;
}
/** What `Storage.adoptIntoOrg` moved, or would move under `dryRun` — one entry per store it touched. */
export interface AdoptIntoOrgResult {
  orgId: string;
  dryRun: boolean;
  /**
   * Rows moved into the organization, by store. A store the engine does not have is absent, not zero.
   *
   * ROWS, not logical keys, and the two differ by engine. SQLite and Postgres materialise a per-run
   * summary row (`gnl_runs`) alongside the journal entries, so they report one more than the
   * key-value engines do for the same data — measured: 5 against in-memory's 4. Nothing is
   * lost either way; a migration rehearsed on one engine simply reports a different figure than
   * production, and an operator counting with `listKeys` afterwards will find the key-value number.
   */
  moved: Record<string, number>;
  /** Rows left alone because they already carried an organization prefix. */
  alreadyScoped: number;
  /**
   * Platform-level keys deliberately NOT moved, by name — `__org__`, `__agent_registry__`, the paid
   * user store, budgets, policy, pricing. Reported rather than silent: an operator running a migration
   * is entitled to see what it decided not to touch, and this is the list that would break
   * authentication and organization registration if it were ever wrong.
   */
  skippedPlatformKeys: string[];
  /**
   * Root work-store keys that held a read position (`qcursor`, `evtcursor:*`) and were NOT carried into
   * the organization, by name — see `workKeyAdoption`. The organization's own position, if it had one,
   * is unchanged; otherwise its consumers start from the head of the log and skip what is finished.
   * Present on every bundled store's result.
   */
  resetPositions?: string[];
}
export type StoreName = keyof CapabilityMatrix;
/**
 * Wraps a RunJournal into the old `Journal & JournalReader` contract (array `listRuns` + get/put) — a
 * bridge for consumers like studio that expect a non-paginated reader. get/put/putIfAbsent/listKeys are
 * forwarded → studio sees it as "writable" (fork/resume works). (A true paginated studio integration is a later step.)
 */
/**
 * THE one answer to "is this the whole Storage" — read by toJournal, portOf, storageOf, journalOf and
 * eraseSubject alike, so every function gives the same answer for the same value.
 */
export function isStorage(x: unknown): x is Storage {
  const o = x as Record<string, unknown> | null | undefined;
  return typeof o === 'object' && o !== null && typeof o.capabilities === 'object' && o.capabilities !== null
    && typeof o.runs === 'object' && o.runs !== null;
}
/**
 * The journal view every reader takes (Studio's `reader`, `exportRun`, `sweepRuns`, …), from a
 * `Storage` or from its `runs` port; anything else is refused naming what it is.
 */
/**
 * The storage a work port belongs to (not enumerable, like `JOURNAL_SOURCE`). A job is accepted through
 * the work port alone (`enqueue(storage.work, …)`) but runs in the storage's run journal; the door reads
 * that journal through this mark to refuse a job its run could never be born for (an erased run id).
 * Each built-in storage marks its own port; `composite` marks the port it hands out as its own, since
 * its jobs run in its run journal. A port nothing marked (a host's own store) is answered by its worker.
 */
const WORK_OF = Symbol.for('@gnldev/durable.workOf');
/** @internal — a storage marks its work port as its own. */
export function markWorkOf<S extends Storage>(storage: S): S {
  if (storage.work) Object.defineProperty(storage.work, WORK_OF, { value: storage, enumerable: false, configurable: true, writable: false });
  return storage;
}
/** @internal — the storage that marked this work port, if one did. */
export function storageOfWork(work: unknown): Storage | undefined {
  const s = (work as Record<symbol, unknown> | null | undefined)?.[WORK_OF];
  return s !== undefined && isStorage(s) ? s : undefined;
}
/** Missing/insufficient capability → a clear error at wiring time (never a silent `[]`/throw mix-up). */
export class CapabilityError extends Error {
  constructor(
    readonly store: StoreName,
    readonly have: CapabilityLevel,
    readonly hint?: string,
  ) {
    super(
      `@gnldev: storage does not support the '${store}' store (capability='${have}').` +
        (hint ? ` ${hint}` : ` Use a storage that supports it.`),
    );
    this.name = 'CapabilityError';
  }
}
/** Require a store to be present at at least the 'scan' level (throws CapabilityError otherwise). */
export function requireCapability(storage: Storage, store: StoreName): void {
  const level = storage.capabilities[store];
  if (level === 'none' || storage[storePortKey(store)] == null) {
    throw new CapabilityError(store, level);
  }
}
/** The methods that make a value a port of each kind — what `portOf` checks before trusting it. */
const PORT_METHODS = { runs: ['readRun'], work: ['append', 'ackOnce'], cache: ['get', 'set', 'delete'] } as const; // the key methods are gone (K34)
type Ports = { runs: RunJournal; work: WorkStore; cache: CacheStore };
/** What a wrong handle is, when it is a part of a storage — the one description every refusal uses. */
export function partOf(o: Record<string, unknown>): string | undefined {
  if (typeof o.append === 'function' && typeof o.ackOnce === 'function') return 'a work port (storage.work)';
  if (typeof o.readRun === 'function') return 'a run journal (storage.runs)';
  if (typeof o.get === 'function' && typeof o.set === 'function' && typeof o.delete === 'function') return 'a cache port (storage.cache)';
  return undefined;
}
/**
 * THE reading of "the storage, or one of its ports" for every function that needs a port: the
 * Storage itself (its port is taken, `requireCapability` refusing one it lacks) or the port. Anything
 * else is refused naming what it is and the two calls that work.
 */
export function portOf<P extends keyof Ports>(arg: unknown, port: P, call: string): Ports[P] {
  if (arg === null || typeof arg !== 'object') {
    throw new TypeError(`${call} needs the storage or its ${port} port, got ${arg === null ? 'null' : typeof arg}. Pass the storage, or storage.${port}.`);
  }
  if (isStorage(arg)) {
    if (port !== 'runs') requireCapability(arg, port as StoreName);
    return arg[storePortKey(port as StoreName)] as unknown as Ports[P];
  }
  const o = arg as Record<string, unknown>;
  const missing = PORT_METHODS[port].filter((m) => typeof o[m] !== 'function');
  if (missing.length) {
    const was = partOf(o);
    throw new TypeError(
      `${call}: the value passed has no ${missing.join('/')} method${missing.length > 1 ? 's' : ''} — ` +
        (was ? `it is ${was}, not the ${port} port.` : `it is not a ${port} port.`) +
        ` Pass the storage, or storage.${port}.`,
    );
  }
  return arg as Ports[P];
}
/** The same for a function that needs the whole Storage (several of its ports). */
export function storageOf(arg: unknown, call: string): Storage {
  if (isStorage(arg)) return arg;
  const o = arg as Record<string, unknown> | null | undefined;
  const was = o && typeof o === 'object' ? (partOf(o) ? ` — this is ${partOf(o)}` : '') : ` — got ${o === null ? 'null' : typeof o}`;
  throw new TypeError(`${call} needs the whole storage (it reads more than one of its ports)${was}. Pass the storage itself.`);
}
function storePortKey(store: StoreName): keyof Storage {
  // capability name → Storage port field (all under the same name; a helper for narrowing the type).
  return store as keyof Storage;
}

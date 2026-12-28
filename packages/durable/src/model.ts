/**
 * WHAT GOES WITH WHAT — one model of what a run, a thread, a person and an organization own, and one
 * executor that deletes by it (ADR-0007 decision 4).
 *
 * WHY. "What goes with a thread" used to be written down in eight places — the three stores'
 * `deleteThread`, the organization view's, `purgeThread`, `eraseSubject`'s own thread loop, and the
 * adoption table lists — and the copies had drifted. Measured on 35b70348 with one world on InMemory,
 * Sqlite, pg-mem and real Postgres (ADR-0007):
 *  - deleting a thread (`MemoryStore.deleteThread`, `AgentMemory.deleteThread`, Studio's
 *    `DELETE /threads/:id`) took its 9 memory-store rows and nothing else: its 6 runs with their 46
 *    journal keys (prompts, tool arguments, the approval waiting on the thread), the observer's
 *    summaries (`om:`), its idempotency window (`xthr:`), its owner record and its observation vector
 *    all stayed;
 *  - `purgeThread` took exactly the other half — the 7 journal records — and left every message;
 *  - only `eraseSubject` reached all of it, through a third list of its own.
 * Each copy was right about something the others missed. One list cannot disagree with itself.
 *
 * THE SHAPE. The model is data (`THREAD_DEPENDENTS`, `RUN_DEPENDENTS`, `PERSON_FAMILIES`,
 * `ORGANIZATION_DEPENDENTS`, `SCOPE_TABLES`). The planner reads the store only to FIND entities — the runs on a thread by their
 * relation column, a run's sub-agent children by its tool records — and turns "delete thread T" or
 * "purge run R" into an ordered list of concrete steps. The executor runs that list against the stores
 * it is handed. Each adapter keeps its own primitives (a prefix DELETE, the memory store's own
 * `deleteThread` of its rows): the model decides WHAT, the adapter HOW.
 *
 * ORDER — what makes a deletion safe to kill and run again:
 *  - children before parents: a sub-agent before the run that called it (the parent's tool record is
 *    how a second attempt finds the child), every run on a thread before the thread;
 *  - the thread's owner record LAST. Until it goes the thread is gated: a half-deleted thread is still
 *    its owner's, and nobody else can open it and read what is left. Deleted first, a crash left the
 *    remains of the conversation to the next caller who named the thread (dependents-model.test.ts P6);
 *  - every step is idempotent: deleting what is already gone deletes nothing (nothing comes off a run's usage,
 *    design B21, so a retry has nothing to subtract twice).
 */
import { composeRunId } from './run-id-grammar.js';
import { nestedAgentRunId, listRunsWhere, asReaderJournal, deferredTaskRunId, deferredContinuationRunId } from './journal.js';
import type { Journal, JournalReader, RunSummary } from './journal.js';
import { MEM_LEAVES, OM_VECTOR_SOURCE } from './memory.js';
import { producedHalfKey, producedRestKey, userHalfKey } from './store/messages/types.js';
import { threadOwnerKey, threadSeenKey } from './thread-owner.js';
import { isOrganizationKey } from './organization.js';
import { ThreadRunsInFlightError } from './errors.js';
import type { CacheStore, MemoryStore, MetaStore, RunJournal, Storage, VectorStore, WorkStore } from './storage.js';
import { toJournal } from './storage.js';
import type { Memory } from './memory.js';
import { orgPrefix, parseOrganizationKey } from './organization.js';
import { execScopePrefix } from './exec-record.js';
import { ownedPrefix } from './owned-name.js';
import { getRunCost } from './cost.js';
import { erasureCause, writeOrgPurgeMark, fenceThroughLineage } from './erasure-fence.js';
import type { ErasureBaseline } from './erasure-fence.js';
import type { AdoptedKind } from './adoption.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { takeEndedWindows } from './window-row.js';
import { unlessPortMissing } from './store/errors.js';

// ── How a thread id is read back out of a key ────────────────────────────────────────────────────
// Thread ids may contain ':' (memory.ts keeps it legal on purpose), so a thread's keys are recognised
// by a KNOWN boundary — a leaf or a family the writer uses — never by splitting.
// BasicMemory's known key suffixes (memory.ts schema): `mem:<threadId>:messages|:working`.
// threadId itself may contain ':' → the extraction is done via known-suffix matching, NOT split.
//
// DERIVED, not retyped. A second copy of this list drifts silently in the direction that is hardest
// to notice: an unlisted leaf makes its thread invisible to `threadIdsFromMemory`, and a thread that
// is not known is reported ORPHANED even though its memory is sitting right beside its dedup state.
export const MEM_PREFIX = 'mem:';
const MEM_SUFFIXES = MEM_LEAVES.map((leaf) => `:${leaf}`);

// The `xthr:<threadId>:<family>-…` families, listed so a threadId can be recovered from a key the
// same way MEM_SUFFIXES recovers one from `mem:` — by matching a KNOWN boundary rather than
// splitting on ':', because a threadId may contain ':' itself (memory.ts says so explicitly).
// Ordered longest-first so ':semtomb-' is never mistaken for ':sem-' + 'tomb-'. `:turn` is 0.18's thread-turn
// record (nothing writes it since B3: the turn is the store's `threads` row); kept so a key a 0.18 store still holds
// is placed with its thread.
export const XTHR_PREFIX = 'xthr:';
const XTHR_FAMILIES = [':semjudge-', ':semtomb-', ':sem-', ':dup-', ':args-', ':late-', ':turn'] as const;

// `om:<threadId>:<leaf>` and `om:<threadId>:proc:<step>`: 0.18's observational-memory records (nothing writes them
// since B12: the counters are the store's `threads.om_*`, the steps the thread's `steps` rows); kept so a key a 0.18
// store still holds is placed with its thread. The step names (`observe:0`, `vec:0:1`) never contain ':proc:', so the
// LAST ':proc:' is the boundary, whatever the thread id holds.
export const OM_PREFIX = 'om:';
const OM_SUFFIXES = ['observedSeq', 'observeSeq', 'reflectSeq'].map((leaf) => `:${leaf}`);


export function threadIdOfOmKey(key: string): string | undefined {
  const rest = key.slice(OM_PREFIX.length);
  for (const suffix of OM_SUFFIXES) if (rest.endsWith(suffix) && rest.length > suffix.length) return rest.slice(0, -suffix.length);
  const cut = rest.lastIndexOf(':proc:');
  return cut > 0 ? rest.slice(0, cut) : undefined;
}

/** threadId out of `xthr:<threadId>:<family>-…`, or undefined when no known family boundary is found. */
export function threadIdOfXthrKey(key: string): string | undefined {
  const rest = key.slice(XTHR_PREFIX.length);
  // LAST boundary wins: a threadId that itself contains ':dup-…' keeps its own text, and the family
  // written by this runtime is always the final segment.
  let cut = -1;
  for (const fam of XTHR_FAMILIES) {
    const i = rest.lastIndexOf(fam);
    if (i > cut) cut = i;
  }
  return cut > 0 ? rest.slice(0, cut) : undefined;
}

/** threadId out of `mem:<threadId>:<leaf>` — the known-LEAF counterpart of threadIdOfXthrKey, and
 *  the answer purgeThreadNamespace needs to tell its own keys from a descendant thread's. */
export function threadIdOfMemKey(key: string): string | undefined {
  const rest = key.slice(MEM_PREFIX.length);
  for (const suffix of MEM_SUFFIXES) {
    if (rest.endsWith(suffix) && rest.length > suffix.length) return rest.slice(0, -suffix.length);
  }
  return undefined;
}

// A RUN'S RECORDS ARE THE STORE'S (ruling R1, B6; B18): its deletion is the store's alone (`cancel.purgeRun`,
// `cancel.eraseRuns`, `cancel.sweepRuns`, each run with its tombstone in its own transaction). No writer puts a run's
// `<runId>:*` key in the journal any more (`gnl upgrade` removes 0.18's), so a run step deletes nothing there.

/**
 * Does a DERIVED child runId actually have a trace? Its row on the store (a workflow child's steps, its status and its
 * waits are the store's, B8). A journal with no store port is refused (StorePortMissingError).
 */
export async function hasTrace(journal: Journal & Partial<JournalReader>, runId: string): Promise<boolean> {
  const s = await scopeOf(journal, 'hasTrace');
  return (await s.store.reads.runsByIds({ ...s.at, runIds: [runId] })).length > 0;
}

// ── The model: what each entity owns ─────────────────────────────────────────────────────────────

/** A journal namespace keyed by thread: the thread's keys are `<prefix><threadId>:…`. */
export interface ThreadNamespace {
  prefix: string;
  /** The thread a key under `prefix` belongs to (a descendant thread shares the prefix), or undefined when no known boundary is found. */
  ownerOf(key: string): string | undefined;
  /** What it holds. */
  holds: string;
}

/** The journal namespaces a thread owns. */
export const THREAD_NAMESPACES: readonly ThreadNamespace[] = [
  { prefix: MEM_PREFIX, ownerOf: threadIdOfMemKey, holds: 'BasicMemory: the messages and the working memory (`mem:<t>:messages|working`)' },
  { prefix: XTHR_PREFIX, ownerOf: threadIdOfXthrKey, holds: 'the thread idempotency window, duplicate markers, semantic records, tombstones and judge verdicts, and which background continuation holds its turn' },
  { prefix: OM_PREFIX, ownerOf: threadIdOfOmKey, holds: "observational memory's counters and memoized observer output — the model's summary of the conversation" },
];

/**
 * Everything a THREAD owns, by store. A thread delete takes all of it (0.x, breaking: before this it
 * took one store's half — see the file header), in this order:
 */
export const THREAD_DEPENDENTS = {
  /**
   * 1. Its runs: every run whose `:input` names the thread — found by the relation column
   * (`listRunsWhere({ threadId })`, indexed on Sqlite and Postgres), so a sub-agent, a fork and a
   * rollover that carry the thread go too — each with its own children (`RUN_DEPENDENTS`).
   */
  runs: 'listRunsWhere({ threadId })',
  /** 2. Its journal state, and the ownership traces retention left pointing at it (`resthr:<person>:<threadId>`). */
  journal: THREAD_NAMESPACES,
  traces: 'resthr:',
  /** 3. Its observation vectors, by `{ source, threadId }` — whoever they were labelled for. */
  vectors: { source: OM_VECTOR_SOURCE },
  /**
   * 4. Its memory-store half, through the store's own `MemoryStore.deleteThread`: the record (kept as a
   * tombstone with no title or metadata), the messages, the thread's working memory (0.7 and 0.6 keys),
   * the observations, the batch markers.
   */
  memoryStore: 'MemoryStore.deleteThread',
  /** 5. Last: the records that say the thread exists and whose it is — the mark, then the owner. */
  records: [threadSeenKey, threadOwnerKey] as const,
} as const;

/**
 * Everything a RUN owns. Its records are the store's (its row and every row under it, deleted by the store with its
 * tombstone, store/cancel); the journal holds nothing of it. A fork or a rollover is not here: it is a run of its own, and goes with its thread or its person,
 * never with the run it was made from.
 */
export const RUN_DEPENDENTS = {
  /** 0.18's records under its own id (`<runId>:…`): no longer written; `gnl upgrade` removes them. */
  namespace: (runId: string): string => `${runId}:`,
  /**
   * Its child runs as its calls name them: a sub-agent and a workflow-as-tool, each in the parent-scoped shape and the
   * bare legacy one, a background call's task and the continuation that answered it. On a store they are its tree
   * (`parent_run_id`) and the runs its call rows name; a journal with no store port finds them from its tool records.
   */
  children: (runId: string, toolCallId: string): string[] => [
    nestedAgentRunId(runId, toolCallId), composeRunId('agent', undefined, toolCallId), nestedAgentRunId(runId, toolCallId, 'wf'), composeRunId('wf', undefined, toolCallId),
    deferredTaskRunId(runId, toolCallId), deferredContinuationRunId(runId, toolCallId),
  ],
} as const;

/**
 * The journal record families a PERSON's id names (`<prefix><resourceId>:…`): cross-channel ids and records a package
 * keeps about the person (`personRecordKey`) — every one erased with them. Their lessons and lesson counters are the
 * store's rows (`person_records` namespace `lesson`, `counters` namespace `suggstats`), erased by the store.
 */
export const PERSON_FAMILIES = ['xid:res:', 'kept:res:'] as const;

/**
 * Where a package keeps a record ABOUT a person — a copy of their conversation, say — so that erasing the
 * person erases it (`eraseSubject`, `purgeResource`), with nothing to wire: `kept:res:<length>.<id>:<rest>`.
 * The id's length is in the key, so `bob`'s prefix (`kept:res:3.bob:`) never reaches `bob:evil`'s
 * (`kept:res:8.bob:evil:`), whatever the ids hold.
 */
export function personRecordKey(resourceId: string, rest: string): string {
  return `${personRecordPrefix(resourceId)}${rest}`;
}
/** Every record kept about one person (`personRecordKey`) starts here. */
export function personRecordPrefix(resourceId: string): string {
  if (typeof resourceId !== 'string' || resourceId === '') throw new TypeError('@gnldev/durable: a person record needs the id of the person');
  return `kept:res:${resourceId.length}.${resourceId}:`;
}

/**
 * Everything a PERSON owns: their threads (by owner record — the one owner source — and by the memory's
 * listing), each deleted as a thread is; their runs on no thread of theirs (`listRunsWhere({ resourceId })`);
 * the families their id names; their working memory; their documents (`owner`); their owned jobs and
 * events (`ownedPrefix`); and what each background package's eraser holds. `eraseSubject` runs it.
 */
export const PERSON_DEPENDENTS = {
  threads: 'owner records (listOwnerRecords) + MemoryStore.listThreads({ resourceId })',
  runs: 'listRunsWhere({ resourceId })',
  families: PERSON_FAMILIES,
  suggestions: 'the store\'s suggestions owned (scope personal) + their evidence on org suggestions + their lessons (eraseSuggestionsOf)',
  workingMemory: 'workingMemoryScope.resource + legacyWorkingMemoryScope.resource',
  vectors: 'delete({ owner })',
  work: 'deleteIdPrefix(ownedPrefix(owner))',
  traces: 'resthr:<person>:',
} as const;

/**
 * Everything an ORGANIZATION owns — its partition `org:<id>:` in every store, and what its members own
 * outside it. Deleting an organization (`purgeOrganization`, Studio's DELETE /organizations/:id) runs
 * `planOrganization`, in this order:
 *
 * It used to be two calls, each reaching one store — `purgeOrganization(journal)` and
 * `purgeOrganizationWork(work)`, of which Studio called only the first — and both left the memory store,
 * the documents and the members' jobs in the root work log. A new organization registered under the
 * same id then listed the old one's threads and read their messages, working memory and documents
 * (measured on InMemory, Sqlite and Postgres, c-erasure CE-1).
 */
export const ORGANIZATION_DEPENDENTS = {
  /**
   * 1. First: the purge mark (`writeOrgPurgeMark`: the store's `organizations.purged_at`, outside the partition).
   * A worker of the organization still running reads it change, stops, and deletes again what it wrote
   * (erasure-fence.ts). It stays: it is also where the organization-scoped audit view starts — nothing of
   * anyone, only when.
   */
  marker: writeOrgPurgeMark,
  /**
   * 2. The partition, in every store, by the prefix `withOrgStorage` writes: the journal (runs, their
   * records, thread state, owner records, counters, fences — `deletePrefix`), the memory store (threads,
   * messages, observations, batch markers, every working memory — `deletePartition`, the memory rows of
   * `SCOPE_TABLES`), the documents and observation vectors (`delete` by the namespace `org:<id>`), the
   * cache and the meta store (`deletePrefix`). The work store has no prefix deletion: its records, ready
   * entries and acks are the organization's rows, deleted with its other rows by the store's
   * `erasure.purgeOrganization`.
   */
  /** 2b. Its platform records outside the partition: detached execution records (held-work shadows are the store's `host` holds, its rows). */
  platformPrefixes: [execScopePrefix] as const,
  partition: { journal: 'deletePrefix', memory: 'deletePartition', vectors: 'delete({ namespace })', work: 'erasure.purgeOrganization (its rows)', cache: 'deletePrefix', meta: 'deletePrefix' },
  /** 3. What it owns OUTSIDE the partition: its and its members' owned records in the root work log (`ownedPrefix({ orgId })`). */
  owned: 'work.deleteIdPrefix(ownedPrefix({ orgId }))',
  /**
   * 4. Last: the store's "purge an organization" — its rows by `org_id` (its budget settings among them), each
   * background package's eraser (`SubjectEraser.eraseOrganization(orgId)`) inside it, its audit lines anonymised, and
   * its registration (`registered_at` NULL) when the purge finishes. Until then, a retry finds it.
   */
  store: 'store.erasure.purgeOrganization',
} as const;

/**
 * Every table whose rows belong to a scope by one key column — what `adoptIntoOrg` moves into an
 * organization, on Sqlite and Postgres alike (InMemory moves the same things out of its maps).
 * `counted`: whether the moved rows add to the report (a second column of a table already counted does not).
 *
 * Two columns were missing from both adapters' copies of this list: `gnl_run_journal.run_id` — every
 * adopted run's `readRun` came back empty (time travel, cost, a purge's child discovery), while
 * InMemory, which reads the key, answered in full — and `gnl_threads.parent_thread_id`, which left an
 * adopted clone pointing at the root's id.
 *
 * `kind`: what a row the organization already holds under the adopted id means (`onAdoptionCollision`,
 * adoption.ts) — a `record` refuses the adoption, a `counter` is summed, a `content-addressed` entry is
 * the organization's already. `undefined` for a column whose rows follow another one (a journal row's
 * run, a thread's parent) or that has its own rule (the work log is appended after the organization's,
 * a work-store key follows `workKeyAdoption`).
 */
export const SCOPE_TABLES: ReadonlyArray<readonly [table: string, column: string, store: 'runs' | 'memory' | 'work' | 'cache', counted: boolean, kind: AdoptedKind | undefined]> = [
  ['gnl_run_journal', 'key', 'runs', true, 'record'],
  ['gnl_run_journal', 'run_id', 'runs', false, undefined],
  ['gnl_runs', 'run_id', 'runs', true, 'record'],
  ['gnl_counters', 'key', 'runs', true, 'counter'],
  ['gnl_threads', 'id', 'memory', true, 'record'],
  ['gnl_threads', 'parent_thread_id', 'memory', false, undefined],
  ['gnl_messages', 'thread_id', 'memory', true, 'record'],
  ['gnl_working_memory', 'scope_id', 'memory', true, 'record'],
  ['gnl_observations', 'thread_id', 'memory', true, 'record'],
  // Missed here, an adopted thread keeps its batch markers under the OLD id: a retry of an in-flight
  // batch is then unmarked and applies twice, and the stale rows sit in the global partition forever.
  ['gnl_message_batches', 'thread_id', 'memory', true, 'record'],
  ['gnl_work_log', 'ns', 'work', true, undefined],
  ['gnl_work_kv', 'key', 'work', true, undefined],
  // A ready set and the namespaces of its entries move with the logs they index (`WorkStore.appendReady`).
  ['gnl_work_ready', 'rset', 'work', false, undefined],
  ['gnl_work_ready', 'ns', 'work', false, undefined],
  ['gnl_cache', 'key', 'cache', true, 'content-addressed'],
];

/**
 * Every SQL column whose adopted rows can meet a twin in the organization, with what that twin means:
 * `SCOPE_TABLES`' columns that have a kind, and `gnl_meta` (moved apart from them: its engine rows
 * stay). Both SQL stores ask exactly these.
 */
export function adoptedColumns(): Array<readonly [table: string, column: string, kind: AdoptedKind]> {
  const out: Array<readonly [string, string, AdoptedKind]> = [];
  for (const [table, col, , , kind] of SCOPE_TABLES) if (kind !== undefined) out.push([table, col, kind]);
  out.push(['gnl_meta', 'k', 'record']);
  return out;
}

// ── The planner: "delete this" → concrete steps, in order ────────────────────────────────────────

/** One concrete step of a deletion. */
export type DeleteStep =
  /** One run's journal remainder (its namespace and workflow registry record), its children already planned before it. Its rows are the store's to delete. */
  | { kind: 'run'; runId: string }
  /** A thread's observation vectors. */
  | { kind: 'thread-vectors'; threadId: string }
  /** A thread's memory-store half; `allowInFlight` is the caller's, carried to the port's `deleteThread`. */
  | { kind: 'thread-store'; threadId: string; allowInFlight?: true }
  /** An organization's purge marker — always its first step. */
  | { kind: 'org-marker'; orgId: string }
  /** What the organization and its members own outside the partition in the work handle (owned work records). */
  | { kind: 'org-owned'; orgId: string };

/**
 * A run and every run under it, children first, as steps; `seen` keeps a cycle, or a run reached twice, to one step:
 * `planStoreRun` (the store's tree of the run and the runs its calls name). A journal with no store port is refused
 * (StorePortMissingError).
 */
export async function planRun(journal: Journal & Partial<JournalReader>, runId: string, seen: Set<string> = new Set()): Promise<DeleteStep[]> {
  return planStoreRun(journal, await scopeOf(journal, 'planRun'), runId, seen);
}

/**
 * `planRun` on a store: the store's tree of the run (`cancel.runTree`, children first), and before each run of it the
 * runs its calls name (`RUN_DEPENDENTS.children`) that the tree does not hold — a child born with no `parent_run_id`
 * (an id derived from the call alone, as an older journal's runs were carried) — each with its own tree. `onTree`: asked
 * with each tree before it is planned (a purge's held refusal).
 */
export async function planStoreRun(
  journal: Journal & Partial<JournalReader>,
  s: StoreScope,
  runId: string,
  seen: Set<string>,
  onTree?: (runId: string, tree: { readonly runs: readonly string[]; readonly held: readonly string[] }) => Promise<void>,
): Promise<DeleteStep[]> {
  if (seen.has(runId)) return [];
  const tree = await s.store.cancel.runTree({ ...s.at, runId });
  await onTree?.(runId, tree);
  const ids = tree.runs.length ? tree.runs : [runId];
  const steps: DeleteStep[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const c of await s.store.toolCalls.listRunCalls({ ...s.at, runId: id })) {
      for (const child of new Set(RUN_DEPENDENTS.children(id, c.toolCallId))) {
        if (!seen.has(child) && !ids.includes(child) && (await hasTrace(journal, child))) steps.push(...(await planStoreRun(journal, s, child, seen, onTree)));
      }
    }
    steps.push({ kind: 'run', runId: id });
  }
  return steps;
}

/**
 * The stores a deletion reaches. A thread's: the journal, the memory store holding the thread's other
 * half (`deleteThread`), its observation vectors. An organization's: the ROOT stores — every port the
 * storage holds, and the background packages' erasers.
 */
export interface DeleteTarget {
  journal: Journal & Partial<JournalReader>;
  memory?: Partial<Pick<MemoryStore, 'deleteThread' | 'deletePartition'>>;
  /** A thread's step calls it with `{ filter: { source, threadId } }`, and a caller adds its scope (an organization's namespace, `outsideOrganizations`). */
  vectors?: Pick<VectorStore, 'delete'>;
  work?: Pick<WorkStore, 'deleteIdPrefix'>;
  cache?: Pick<CacheStore, 'deletePrefix'>;
  meta?: Pick<MetaStore, 'deletePrefix'>;
}

/**
 * IN FLIGHT — the one rule for "may this run still write", asked by every operation that must not pull a
 * run out from under its worker: a thread's deletion (`planThread`), a person's erasure order
 * (erase.ts `subjectRuns`) and an adoption into an organization (`assertNoRunsInFlight`).
 *
 * In flight: the run's status is `running` (its write-ahead outcome with nothing suspended — a turn
 * that is executing, or whose worker died and nobody canceled), or one of its model steps or tool calls
 * is claimed `running` right now (the step a canceled run is still inside). A run PARKED ON A PERSON
 * (status `suspended`: its outcome still says `running`, a question is open) is not: it writes nothing
 * until someone answers it — and that answer is a new request, which the deletion's fence refuses and
 * which, after an adoption, arrives in the organization like any other.
 *
 * A `completed` run's claims are not read: its outcome is the run's own LAST write, so nothing of it
 * runs after it — and it is the common case (on the 1M store every run of the deleted threads), where
 * the claim listing was most of what this check cost.
 */
export async function runsInFlight(journal: Journal & Partial<JournalReader>, runs: RunSummary[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of runs) {
    if (r.status === 'running' || (r.status !== 'completed' && (await hasRunningClaim(journal, r.runId)))) out.push(r.runId);
  }
  return out;
}

/**
 * Refuses to adopt while a run is still executing (`runsInFlight` — a run waiting on a person is not).
 *
 * Measured, on SQLite with a real model call in flight: the migration moved three of the run's keys
 * into the organization, the run then wrote its next key at the ROOT, and the store ended with the
 * SAME logical key in both places —
 *
 *   canli-kosu:proc:__gnl_model_claim:0            (root, written after the migration)
 *   org:acme:canli-kosu:proc:__gnl_model_claim:0   (moved)
 *
 * — the exactly-once claim marker, duplicated: no error, and no whole record either. The transaction
 * does not help, because the run is not inside it. So this is a refusal, not a warning: "stop writes
 * before upgrading" is advice a deployment can follow accidentally; the store is the only place that
 * knows whether it actually did.
 *
 * Before, every run whose outcome record said `running` was refused — a run parked on a person too, and
 * the advice ("let the runs finish") could not be followed: it finishes when a person answers (release
 * audit D5). The organization's own runs (`org:<id>:…`) are already where an adoption puts them.
 */
export async function assertNoRunsInFlight(source: RunJournal | Storage, allowInFlight?: boolean): Promise<void> {
  if (allowInFlight) return;
  const journal = toJournal(source);
  const runs = ((await listRunsWhere(journal, {})) ?? []).filter((r) => !isOrganizationKey(r.runId));
  const inFlight = await runsInFlight(journal, runs);
  if (inFlight.length === 0) return;
  const parked = runs.filter((r) => r.status === 'suspended' && !inFlight.includes(r.runId)).length;
  throw new Error(
    `@gnldev/durable: ${inFlight.length} run(s) are still executing (${inFlight.slice(0, 3).join(', ')}` +
    `${inFlight.length > 3 ? ', …' : ''}), and adopting now would SPLIT them: the migration moves the keys ` +
    'they have already written while they go on writing unprefixed ones, leaving the same exactly-once ' +
    'claim marker in two places. Measured. Stop accepting work, then let these runs finish or cancel them ' +
    '(`cancelAgentRun(journal, runId)`) and adopt again — or pass { allowInFlight: true } if their workers are gone.' +
    (parked > 0 ? ` ${parked} run(s) waiting on a person are not counted: they write nothing until answered, and move with the rest.` : ''),
  );
}

/**
 * Is any model-step or tool claim of this run `running` at this moment?
 *
 * A tool under an idempotency window claims under the WINDOW's key (`xreq:<request>:`,
 * `xthr:<thread>:`, `xrun:`), not under the run — so a run executing one used to read as idle, and the
 * erasure order deleted the person while the call ran (measured: `subjectRuns` said `inFlight: false`
 * with the tool body executing). Such a call's own row points at its window before it claims (`window_pointed`,
 * B4 S4); the window row it points to is read here, so the answer is the claim's own state.
 */
export async function hasRunningClaim(journal: Journal, runId: string): Promise<boolean> {
  // A journal with no store port is refused (StorePortMissingError): its "nothing running" would be a guess.
  const s = await scopeOf(journal, 'hasRunningClaim');
  // THE RUN'S OWN STEPS ON THE STORE (EKSİK 6): a model step, workflow, network or processor step claimed `running`.
  if ((await s.store.steps.readRunningSteps({ ...s.at, runId })).length > 0) return true;
  // THE RUN'S CALLS ON THE STORE (B4 S2, S4): a call-mode call's claim is its own row (held: a hold on it); a windowed
  // call's is the window row its own row points at (`window_pointed`, `source`), read for its own state.
  for (const c of await s.store.toolCalls.listRunCalls({ ...s.at, runId })) {
    if (c.source === null) {
      if (c.state === 'running' && c.holdId !== null) return true;
      continue;
    }
    const w = await s.store.toolCalls.readWindow({ ...s.at, key: c.source });
    if (w?.state === 'running' && (c.windowPointed || w.holderCallId === c.callId)) return true;
  }
  return false;
}

/**
 * The thread memory a run appends to — what its settle takes back from. `retract` is `Memory.retract`;
 * the batches are the run's own (`userHalfKey`, `producedHalfKey`: `mem-user-appended:<run>`, `mem-appended:<run>`).
 */
export interface RunAppends { memory: Pick<Memory, 'retract'>; threadId: string }

/**
 * The last thing an attempt of a run does: when the run was deleted while the attempt ran (its `erased` tombstone,
 * its parent's, or its organization's purge since `baseline`), delete again what the attempt wrote — a run deleted
 * through its parent is erased on the store with its own tombstone, then the window rows its calls ended, the turn it
 * appended to its thread (`appends`) and its journal remainder go — and answer true. Read AFTER the attempt's last
 * write: that order is what makes the fence close everything the attempt writes (erasure-fence.ts).
 *
 * The thread's messages are not the run's to delete otherwise (a purged run's turn stays in a live
 * thread, as retention needs it to); a FENCED attempt's are, because the run they answer was deleted
 * before they were written, or while: whatever landed after the deletion took the thread is this
 * attempt's alone, and only this attempt knows its batches. Without it a turn appended in that moment
 * stayed in the deleted thread for good — nothing named it, so no later erasure found it (CE-2).
 */
export async function settleErasedRun(
  journal: Journal & Partial<JournalReader>,
  runId: string,
  baseline: ErasureBaseline | undefined,
  appends?: RunAppends,
): Promise<boolean> {
  const store = await scopeOf(journal, 'settleErasedRun').catch(unlessPortMissing(undefined));
  const ended = store ? takeEndedWindows(store.store, store.at.orgId ?? '', runId) : [];
  const cause = await erasureCause(journal, runId, baseline);
  if (cause === undefined) return false;
  // Deleted THROUGH its parent: the store erases it now, its own `erased` tombstone with its rows in one transaction.
  // Its own deletion already wrote its tombstone with its rows; an organization's purge its mark — a tombstone written
  // after it would land inside the purged organization, a record the next tenant of the id inherited.
  if (cause === 'lineage') await fenceThroughLineage(journal, runId);
  // THE PASS'S END (T-PEND): the window rows this run's calls ended are deleted with their late reports when its
  // lineage is fenced — the erased run's call leaves no record on a window (W35m).
  if (store && ended.length) await store.store.toolCalls.endWindowPass({ ...store.at, ended: ended.map((key) => ({ key, runId, ...(baseline?.lineage?.length ? { lineage: baseline.lineage } : {}) })) });
  if (appends?.memory.retract) {
    for (const batch of [userHalfKey(runId), producedHalfKey(runId), producedRestKey(runId)]) await appends.memory.retract(appends.threadId, batch);
  }
  return true;
}

/**
 * The runs on a thread. In the root scope an organization's run never counts: a root journal lists
 * every organization's runs too (`org:<id>:…`), and acme's `t-a` is another thread than the root's.
 */
async function runsOnThread(journal: Journal, threadId: string): Promise<RunSummary[]> {
  // A storage's own run journal (`storage.runs`, what the docs hand a thread delete) lists through
  // `listRuns`, a page at a time, filtered by thread: read through the reader shape. Without it the
  // listing answered nothing, and the delete took the thread's messages and left all of its runs.
  const listed = await listRunsWhere(asReaderJournal(journal), { threadId });
  // A journal that cannot list runs cannot say which are the thread's: refused before anything is deleted,
  // never "the thread had no runs" (its runs would stay, and the count would look done).
  if (listed === undefined) throw new Error('@gnldev/durable: deleting a thread needs a journal that lists runs (listRuns / listRunsPaged) — its runs could not be found');
  return listed.filter((r) => !isOrganizationKey(r.runId));
}

/**
 * A thread deletion, as steps: its runs (children first), its journal state, its vectors, its
 * memory-store half, its records. `runs: false` is a thread MOVE's half (`purgeThreadState`): the state
 * goes, the runs stay with the id they name.
 */
export async function planThread(target: DeleteTarget, threadId: string, opts: { runs?: boolean; allowInFlight?: boolean } = {}): Promise<DeleteStep[]> {
  const steps: DeleteStep[] = [];
  if (opts.runs !== false) {
    const runs = await runsOnThread(target.journal, threadId);
    if (!opts.allowInFlight) {
      const inFlight = await runsInFlight(target.journal, runs);
      if (inFlight.length > 0) throw new ThreadRunsInFlightError(threadId, inFlight);
    }
    const seen = new Set<string>();
    for (const r of runs) steps.push(...(await planRun(target.journal, r.runId, seen)));
  }
  if (target.vectors) steps.push({ kind: 'thread-vectors', threadId });
  if (target.memory) steps.push({ kind: 'thread-store', threadId, ...(opts.allowInFlight ? { allowInFlight: true as const } : {}) });
  return steps;
}

/**
 * An organization's deletion in the storage's HANDLES, as steps (`ORGANIZATION_DEPENDENTS`): the marker, the partition
 * in every handle, what it owns outside it in the work handle. `records: false` for a second storage that holds only
 * data of the organization's (`purgeOrganization`'s `memory`). The organization's rows on the store, the erasers and its
 * registration are the store's "purge an organization" (`purgeOrganization`, retention.ts), not steps here.
 * Throws for an id `orgPrefix` refuses — before any step exists.
 */
export function planOrganization(orgId: string, opts: { records?: boolean } = {}): DeleteStep[] {
  orgPrefix(orgId);
  const steps: DeleteStep[] = [{ kind: 'org-marker', orgId }];
  if (opts.records !== false) steps.push({ kind: 'org-owned', orgId });
  return steps;
}

// ── The executor ─────────────────────────────────────────────────────────────────────────────────

/**
 * Runs a plan, in its order, and returns the rows it deleted (journal records and documents). A run step is the
 * run's journal remainder only: its rows, and the tombstone that fences its worker (erasure-fence.ts), are the
 * store's, deleted and written by the store's own deletion of the run in one transaction.
 */
export async function executePlan(
  target: DeleteTarget,
  steps: DeleteStep[],
): Promise<number> {
  const journal = target.journal;
  // A store's journal holds no key (K34): its rows are the store's, deleted by the store's operations (purge, erasure).
  let total = 0;
  for (const step of steps) {
    switch (step.kind) {
      case 'run':
        // Nothing in the journal: a run's rows, window rows, execution columns and tombstone are the store's, deleted by
        // the store's own deletion of the run (store/cancel). Nothing comes off the organization's usage (design B21).
        break;
      // On a store a thread is the store's: `purgeThread` and `purgeThreadState` (retention.ts) run the store's thread
      // purge (A11, T-PUR); only the ports a caller hands in (`thread-vectors`, `thread-store`) run here.
      case 'thread-vectors':
        // By thread, not by owner: one indexed while the thread was anonymous has no owner label.
        total += await target.vectors!.delete!({ filter: { source: THREAD_DEPENDENTS.vectors.source, threadId: step.threadId } });
        break;
      case 'thread-store':
        // The caller's `allowInFlight` reaches the port: a store's own handle runs the store's purge, which refuses a run in
        // flight unless told.
        if (step.allowInFlight) await target.memory!.deleteThread!(step.threadId, { allowInFlight: true });
        else await target.memory!.deleteThread!(step.threadId);
        break;
      case 'org-marker':
        // A fresh value each purge (strictly later than the last): a worker compares it with the one it started under.
        await ORGANIZATION_DEPENDENTS.marker(journal, step.orgId);
        break;
      case 'org-owned': {
        // The erasers' share runs inside the store's "purge an organization" (retention.ts `purgeOrganization`).
        if (target.work) total += await target.work.deleteIdPrefix!(ownedPrefix({ orgId: step.orgId }));
        break;
      }
    }
  }
  return total;
}

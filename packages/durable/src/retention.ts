// Retention/GDPR: PERMANENT deletion helpers from the journal. The one exception to the
// journal's append-only philosophy — only for legal deletion (PII purge) and retention sweeps.
// Requires the `deletePrefix` port (InMemory/Sqlite/Postgres adapters provide it); otherwise
// throws a clear error.
import { storeIsRealRun } from './store-run-view.js';
import { runRecordKey } from './run-id-grammar.js';
import { listRunsWhere, assertJournalGuarantees, operatorJournal, type OperatorJournal } from './journal.js';
import type { Memory } from './memory.js';
import { threadOwnerOf } from './thread-owner.js';
import type { WorkScopeKind } from './hash.js';
import type { Journal, JournalReader } from './journal.js';

import type { WorkStore, VectorStore } from './storage.js';
import { VECTOR_ALL_PARTITIONS, assertRootOutsideOrganizations } from './storage.js';
import { deleteLogMarker, type LogItem } from './durable-log.js';
import { createPollLoop } from './polling.js';
import { orgPrefix, isOrganizationKey, withOrg, orgScopeOf } from './organization.js';
import { assertTombstoneTtl, type RunTombstone } from './run-tombstone.js';
import type { PollLoop } from './polling.js';
import { refuseUnknownNames } from '@gnldev/options';
import { LOG_SWEEP_TARGET_NAMES, PURGE_CROSS_RUN_CLAIMS_NAMES, PURGE_ORGANIZATION_NAMES, PURGE_RESOURCE_NAMES, PURGE_RUN_NAMES, PURGE_THREAD_NAMES, RETENTION_SWEEPER_NAMES, SWEEP_LOG_NAMES, SWEEP_RUNS_NAMES, PREVIEW_SWEEP_RUNS_NAMES, SWEEP_THREADS_NAMES } from './option-names.js';
// What a run, a thread and a person own, and the one executor that deletes by it (model.ts).
import {
  planStoreRun, planThread, planOrganization, executePlan, runsInFlight,
} from './model.js';
import type { DeleteTarget } from './model.js';
import { isStorage, storageOf, toJournal } from './storage.js';
import type { CacheStore, MetaStore, Storage } from './storage.js';
import { orgStorageScopeOf } from './org-storage.js';
import type { SubjectEraser } from './erase.js';
import { assertRecordedAttached, attachedEraser, attachedVectorStores } from './attached-vectors.js';
import type { MemoryStore } from './storage.js';
import { ThreadRunsInFlightError } from './errors.js';
import { eraseSuggestionsOf } from './suggestions.js';
import { readRunOutcome } from './outcome.js';
import { memoryScopeOf, scopeOf, type StoreScope } from './store-scope.js';
import { sweepExpiredCacheEverywhere } from './system-store.js';
import { portIfAny } from './bundled-store.js';
import { heldByLiving } from './process-liveness.js';
import { OrganizationNotFoundError, PurgeUnfinishedRunError, StorePortMissingError } from './store/errors.js';
import type { SweepFailure, UnfinishedRun, WaitingRun } from './store/cancel/types.js';
import type { DeleteStep } from './model.js';
import type { RunStatus, RunSummary } from './journal.js';
export type { RunTombstone };


// ── THE STORE'S HALF OF A DELETION (db16, B6/B12/B14 pulled into one slice) ─────────────────────────────────────────
// Since a run is born on the store (B3) and its calls, questions, answers and side records live there (B4 S2), a
// deletion planned from the journal no longer FINDS what it must delete: the journal holds no `:input` for a store-born
// run, so its thread and its person do not list it, and nothing reached the store's rows. When the journal has a store
// port, the store FINDS by its own relations (a run's descendants by `parent_run_id`, a thread's runs by `thread_id`, a
// person's runs and threads by their owner columns, retention by the runs' own times) and DELETES: each run's rows with
// its tombstone (the erasure fence, erasure-fence.ts) in one transaction. What the journal still holds of a run it
// found goes FIRST (since B18 nothing of a run's: its `<runId>:` keys are no longer written): the store's rows are the
// finder, so a deletion killed between the two halves is finished by the next one, which finds them again. A journal with
// no store port is refused (StorePortMissingError): a deletion that cannot reach the store does not answer as done.

/** The store a deletion's journal belongs to; a journal with no store port is refused (StorePortMissingError). */
async function deletionStore(given: unknown): Promise<StoreScope> {
  return scopeOf(given, 'a deletion');
}

/**
 * The journal's run steps for a run the store holds and every descendant of it (`planStoreRun`: the store's tree,
 * children first, and the runs its calls name; the run alone when the store does not hold it). `refuseHeld`: a tree an
 * owner holds is refused by "purge a run" before it writes anything — asked here, so the refusal comes before the
 * journal's half too, never after it. An erasure is never refused by a hold (it ends the owners itself).
 */
async function storeTreeSteps(journal: Journal & Partial<JournalReader>, s: StoreScope, runId: string, seen: Set<string>, refuseHeld = true): Promise<DeleteStep[]> {
  return planStoreRun(journal, s, runId, seen, refuseHeld ? (root, tree) => refuseHeldTree(s, root, tree) : undefined);
}

/** A tree an owner holds: "purge a run" is asked, and refuses it. */
async function refuseHeldTree(s: StoreScope, root: string, tree: { readonly held: readonly string[] }): Promise<void> {
  if (tree.held.length) await s.store.cancel.purgeRun({ ...s.at, runId: root });
}

/**
 * WHAT A PURGE OF `runId` TAKES, AND WHAT OF IT IS UNFINISHED: the one walk `purgeRun` deletes by and `unfinishedRuns`
 * reads (`planStoreRun`: the store's tree, and each tree a call of it names though no row links them), so the question an
 * operator is asked names every run the purge would refuse for. `onTree` is asked with each tree first.
 */
async function purgeStepsOf(journal: Journal & Partial<JournalReader>, s: StoreScope, runId: string, seen: Set<string>, onTree?: (root: string, tree: { readonly held: readonly string[] }) => Promise<void>): Promise<{ steps: DeleteStep[]; unfinished: UnfinishedRun[] }> {
  const open = new Map<string, UnfinishedRun>();
  const steps = await planStoreRun(journal, s, runId, seen, async (root, tree) => {
    await onTree?.(root, tree);
    if (!tree.runs.length) return;
    for (const r of await s.store.cancel.unfinishedRuns({ ...s.at, runId: root })) if (!open.has(r.runId)) open.set(r.runId, r);
  });
  // Children first, as they are deleted.
  return { steps, unfinished: runIdsOf(steps).flatMap((id) => open.get(id) ?? []) };
}

/** The store's rows of `runIds` and their descendants ("purge a run", each with its `erased` tombstone): the runs deleted. */
async function purgeStoreRuns(s: StoreScope, runIds: readonly string[], allowUnfinished: boolean): Promise<number> {
  let n = 0;
  for (const runId of runIds) n += (await s.store.cancel.purgeRun({ ...s.at, runId, allowUnfinished })).deleted.length;
  return n;
}

/**
 * `runsInFlight` (model.ts, the one rule) over runs the store lists: a run's ending is still the journal's outcome record
 * (the store's row says `suspended` when a call waits on a person), and its calls' claims are the store's call rows as
 * well as the journal's step claims.
 */
async function storeRunsInFlight(journal: Journal & Partial<JournalReader>, s: StoreScope, runs: ReadonlyArray<{ runId: string; status: string }>): Promise<string[]> {
  const out: string[] = [];
  for (const r of runs) {
    const status = r.status === 'suspended' ? 'suspended' : (await readRunOutcome(journal, r.runId))?.status ?? r.status;
    if (status === 'completed') continue;
    if (status === 'running' || (await runsInFlight(journal, [{ runId: r.runId, status } as RunSummary])).length > 0
      || (await s.store.toolCalls.listRunCalls({ ...s.at, runId: r.runId })).some((c) => c.state === 'running')) out.push(r.runId);
  }
  return out;
}

const runIdsOf = (steps: readonly DeleteStep[]): string[] => steps.flatMap((x) => (x.kind === 'run' ? [x.runId] : []));


/**
 * Whether erasing `resourceId` should take `threadId` with it. Only their own threads: a run of theirs
 * on someone else's thread (an older release let one through) made this function delete her messages
 * with his account.
 *  - The store's `threads` row decides it (`threadOwnerOf`, the question the gate and the reading ask): its owner, or
 *    an owner the memory names.
 *  - A thread that exists with no single owner (staff's, or nobody's) is not theirs to erase.
 *  - No thread at all (its row gone, nothing left but what a run of theirs named): theirs, so the erasure takes what is
 *    left of it. 0.18 asked here the ownership traces `purgeRun` left (`resthr:<person>:<thread>`); the store keeps no
 *    such record (the thread's row and its owner column replace it, and `gnl upgrade` carries none).
 */
async function threadIsTheirs(journal: Journal, threadId: string, resourceId: string, memory?: Memory): Promise<boolean> {
  // The same question, with the same arguments, the gate and the reading ask (thread-owner.ts).
  const o = await threadOwnerOf(journal, memory, threadId);
  if (o.owner) return o.owner === resourceId;
  return !o.exists;
}

export interface PurgeRunOptions {
  /** Delete the run although it, or a run under it, has not ended. Without it such a purge is refused, nothing deleted. */
  allowUnfinished?: boolean;
}

/**
 * Permanently delete a run and every run under it, children first (its sub-agents, its workflows as tools, its
 * background tasks and their continuations, its network steps: the store's tree by `parent_run_id`).
 *
 * THE STORE'S DELETION: "purge a run" (`cancel.purgeRun`) removes the run and every run under it at ONE moment, each
 * with its rows, the window rows it executed, its execution record and its `erased` tombstone — so a crash leaves them
 * all whole, or all gone with their tombstones, and a worker still running it reads the tombstone and stops (erasure-fence.ts). A tree
 * an owner holds (a job, a trigger's fire, a batch item) is refused before anything goes (`RunHeldByOwnerError`).
 *
 * AN UNFINISHED TREE is refused too (`PurgeUnfinishedRunError`, naming each such run, its state and its last activity),
 * unless `allowUnfinished`: a run with no recorded ending, one that waits (an approval, a timer, an event), or one with a
 * call or a workflow step whose effect a person has yet to tell. Its rows may be the only record of what it did. `unfinishedRuns` reads them.
 *
 * NEIGHBOUR BOUND: a run whose id EXTENDS this one — `conv:msg1` under `conv` — is a
 * different run and is left alone. A journal with no store port is refused (StorePortMissingError).
 */
export async function purgeRun(
  journalArg: OperatorJournal,
  runId: string,
  seen: Set<string> = new Set(),
  opts: PurgeRunOptions = {},
): Promise<number> {
  refuseUnknownNames('purgeRun', opts, PURGE_RUN_NAMES, {
    ownershipTrace: 'was removed: a deletion writes no ownership trace any more — whose thread a run was is the store\'s `threads` row, which outlives the run.',
  });
  const journal = operatorJournal(journalArg);
  const s = await deletionStore(journalArg);
  const { steps, unfinished } = opts.allowUnfinished === true
    ? { steps: await storeTreeSteps(journal, s, runId, seen), unfinished: [] }
    : await purgeStepsOf(journal, s, runId, seen, (root, tree) => refuseHeldTree(s, root, tree));
  if (unfinished.length) throw new PurgeUnfinishedRunError(runId, unfinished);
  const total = await executePlan({ journal }, steps);
  // The store's rows LAST (they found the runs): the run's tree, and any run its calls named that the store holds as a
  // tree of its own, each run with its `erased` tombstone.
  return total + (await purgeStoreRuns(s, [runId, ...runIdsOf(steps)], opts.allowUnfinished === true));
}

/**
 * The runs of `runId`'s tree whose fate is not known, children first: what `purgeRun` refuses to delete without
 * `allowUnfinished`, a run linked to one of them only by the call that started it included (an older version's). Empty
 * when every run of it has ended (or there is no such run). Nothing is written.
 */
export async function unfinishedRuns(journalArg: OperatorJournal, runId: string): Promise<UnfinishedRun[]> {
  const s = await scopeOf(journalArg, 'unfinishedRuns');
  return (await purgeStepsOf(operatorJournal(journalArg), s, runId, new Set())).unfinished;
}

/**
 * KİŞİ-bazlı silme yüzeyi (GDPR/KVKK md.17): bir resource'un (kullanıcının) kalıcı kimlik ailelerini
 * süpürür — `xid:res:<rid>:` (kanallar-arası iş kimlikleri: düz-metin kimlik + tutar + ilk-koşum
 * referansı). Denetçi K27-EK: bu yüzey, xid ailesinin doğduğu diff'te 'yorumda reçete' olarak
 * kalmıştı — çağrılabilir hali budur. The person's suggestions and lessons are the store's rows:
 * `purgeResource` erases them on the journal's store (`eraseSuggestionsOf`, suggestions.ts).
 */
/**
 * BATCH ailesinin silme yüzeyi (denetçi bloker — K27/EK-2): `batch:<batchId>:` tek süpürmede plan
 * (itemKeys = İŞ REFERANSLARI — PII-komşusu), report (itemKey+detail) ve TÜM item-run kayıtlarını
 * (args = tam item verisi) alır. SWEEP GÖRÜNMEZLİĞİ, belgeli: batch item-run'ları `:outcome`/`:status`
 * yazmaz → sweepRuns/listStaleRuns bu aileyi HİÇ görmez; retention'ı olan bir kurulum batch'leri
 * kendi takvimiyle bu fonksiyonla süpürmelidir (ör. rapor arşivlendikten sonra).
 */
export async function purgeBatch(journal: Journal, batchId: string): Promise<number> {
  if (batchId.includes(':')) throw new Error(`@gnldev/durable: purgeBatch('${batchId}') — batchId must not contain ':' (prefix boundary)`);
  const s = await deletionStore(journal);
  // The store's "purgeBatch": its TOMBSTONE first (a re-run of the id is refused from here), each item run removed as
  // an owner deletion with its row, then the batch's row. An unfinished purge is finished by the maintenance pass, or
  // by calling this again.
  return (await s.store.queue.purgeBatch({ ...s.at, batchId })).deleted.length;
}

/**
 * The scenarios the lab kept from the person's conversations are the store's `person_records` rows of namespace
 * `lab:scenario` (one row per scenario, filed under the person), deleted in one statement (`deletePersonRecords`).
 * The scope is the journal's: an
 * organization's view reaches only that organization's rows.
 */
async function erasePersonScenarios(journal: Journal, resourceId: string): Promise<number> {
  const s = await scopeOf(journal, 'purgeResource');
  // One statement by the key's leading columns `(org_id, subject_id, namespace)`.
  return s.store.system.deletePersonRecords({ ...s.at, subjectId: resourceId, namespace: 'lab:scenario' });
}

async function purgePersonFamilies(journal: Journal, resourceId: string): Promise<number> {
  // The families are the store's rows: the person's records are `person_records` (her lab scenarios below) and her
  // cross-channel ids are side rows of the scope `('subject', <person>)` (`purgeSubjectSides`, `purgeResourceOnStore`).
  // No journal record of the families is read or deleted: 0.18's are carried by `gnl upgrade`. A journal with no store
  // port is refused (StorePortMissingError): an erasure that cannot reach the families does not answer as done.
  return erasePersonScenarios(journal, resourceId);
}

/**
 * Erases a person's footprint.
 *
 * WHAT IT USED TO MISS, and why that mattered more than the missing families themselves: the three
 * prefixes below are the ones whose KEY names the person, so a prefix sweep finds them. Everything a
 * person actually DID lives under their RUNS — the suspended tool record with the raw args, the
 * frozen `:input` (prompt + resourceId), the approval decisions, the override trail, the incidents.
 * None of those keys mention the resourceId, so no prefix reaches them: after a deletion request the
 * person's orders, prompts and human answers all stayed in the journal.
 *
 * The tool to find them already existed — `listRunsPaged({ resourceId })` — and it reads the very
 * `:input` field this sweep needs. So the gap was never "we cannot"; it was "nobody wired it". That
 * is also why the birth paths matter here: a run that never recorded an owner (delegation, network,
 * workflow, batch, rollover — all fixed alongside this) is invisible to this enumeration, so the
 * deletion is silently partial. An erasure that quietly skips half a person is worse than one that
 * refuses: nobody goes looking for what the report said was gone.
 *
 * HONEST BOUNDS, stated because this is a legal surface:
 *  - `__audit__` is NOT swept per person — an audit trail that a data subject can erase is not an
 *    audit trail. It is swept by AGE (`sweepLog`), which is the retention answer for it.
 *  - Threads are swept only through the runs found here (their `:input.threadId`). A thread the
 *    person owns but never ran anything in is unreachable from this side — `purgeThread` is the
 *    surface for that, and the caller knows the thread ids.
 *  - Needs `listKeys`+`listRunsPaged`; an adapter without them keeps today's three-prefix behaviour
 *    rather than silently reporting a fuller erasure than it performed.
 */
export async function purgeResource(
  journal: Journal,
  resourceId: string,
  opts: {
    /**
     * The knowledge base, to erase this person's own documents (`owner: resourceId`) too. The vector
     * store is a separate port from the journal, so without it their documents stay — a store with no
     * `delete` is refused rather than skipped, since an erasure that quietly keeps half is the failure
     * this function exists to avoid. With `outsideOrganizations` the store must also declare
     * `rootOutsideOrganizations`, for the same reason.
     */
    vectors?: Pick<VectorStore, 'delete' | 'rootOutsideOrganizations'>;
    /**
     * The memory that holds the threads, when it can name their owners (`getThreadResource`). Asked
     * so erasure decides "is this thread theirs" exactly as the engine's gate does; without it a
     * legacy thread was judged by its surviving runs alone, and one foreign run on it took the
     * owner's messages with the wrong person's erasure.
     */
    memory?: Memory;
    /**
     * Erase only the runs OUTSIDE organization partitions. A root journal lists every organization's
     * runs too (`org:<id>:…`), and the same user id in an organization is a different person
     * (`user(id, orgId)`); `eraseSubject` without an `orgId` sets this, so erasing the organization-less
     * `ayse` does not take acme's `ayse`'s runs (measured before: it did). Her documents likewise: the
     * vector delete carries `outsideOrganizations`, so acme's and globex's `ayse` keep theirs (E1b —
     * measured before: none of the three kept any).
     */
    outsideOrganizations?: boolean;
  } = {},
): Promise<number> {
  refuseUnknownNames('purgeResource', opts, PURGE_RESOURCE_NAMES);
  // A journal with no store port is refused (StorePortMissingError) before anything is deleted.
  await deletionStore(journal);
  if (opts.vectors && typeof opts.vectors.delete !== 'function') {
    throw new Error('@gnldev/durable: purgeResource was given a vector store that cannot delete, so this person\'s documents cannot be erased');
  }
  if (opts.vectors && opts.outsideOrganizations) assertRootOutsideOrganizations(opts.vectors, '@gnldev/durable: purgeResource');
  // Her suggestions, her evidence on others', her lessons and their injection counters (`counters` namespace `suggstats`,
  // labelled with her id), on the store.
  let total =
    (await purgePersonFamilies(journal, resourceId)) + (await eraseSuggestionsOf(journal, resourceId));

  // Their own documents in the knowledge base (shared ones are nobody's to erase with one person).
  // Before the early return below, which a journal without paged listing takes.
  // Without `outsideOrganizations` this erasure is the id's in every partition: the grant says so, since
  // a root delete without a namespace is otherwise the root's alone (ADR-0001, `vectorDeletePlan`).
  if (opts.vectors) total += await opts.vectors.delete!({ owner: resourceId, ...(opts.outsideOrganizations ? { outsideOrganizations: true } : { [VECTOR_ALL_PARTITIONS]: true as const }) });
  // The person's RUNS — enumerated by the same field the ownership gates read: on Sqlite and Postgres
  // the runs placed under them plus every run not placed yet, by index (`keysetRunPage`); elsewhere the
  // listing's own filter. A bare custom Journal without a paged listing degrades to the three-prefix
  // behaviour rather than throw on a deletion request — a missing capability is a known limit.
  //
  // A FAILING listing is not that, and is not swallowed. It used to be: a page that threw read as an
  // empty page, so the erasure deleted none of the person's runs and returned a count, and the caller
  // told the person their data was gone — the outcome the `listKeys` block below refuses in so many
  // words. A throw is the only honest answer; the request is retried, not reported done.
  const listed = await listRunsWhere(journal, { resourceId });
  if (listed === undefined) return total + (await purgeResourceOnStore(journal, resourceId, new Set()));
  const threads = new Set<string>();
  const runs: Array<{ runId: string; threadId?: string }> = [];
  for (const r of listed) {
    if (opts.outsideOrganizations && isOrganizationKey(r.runId)) continue;
    if (r.threadId) threads.add(r.threadId);
    runs.push(r);
  }
  // WHOSE THREADS. A run of this person's on a thread does not make the thread theirs: an older
  // release let a user attach a run to someone else's thread, and this function then deleted her
  // messages with his account. Asked BEFORE anything goes, because a thread opened before owner
  // records existed is still answered from its runs.
  const owned = new Set<string>();
  for (const t of threads) if (await threadIsTheirs(journal, t, resourceId, opts.memory)) owned.add(t);
  // THE THREADS WHOSE RUNS ARE ALREADY GONE are found by the store's `threads` rows, whose owner column outlives every
  // run (`purgeResourceOnStore` below). 0.18 found them through the ownership traces `purgeRun` left
  // (`resthr:<person>:<thread>`); nothing writes one any more and `gnl upgrade` carries none, so none is read.
  // Their threads, each deleted as a thread is (model.ts): its runs — theirs, and any other run on it —
  // its journal state, its owner record last. Not refused for a run in flight: an erasure takes what is
  // there (see `subjectRuns` for the order that stops a turn writing after it).
  //
  // ON A STORE this is an ERASURE, never refused by a hold: the runs the listing found go with the ones the store finds
  // (`purgeResourceOnStore`), in the store's erasure batches, which end the owners themselves (each run's `erased`
  // tombstone: a fire or a batch item that holds one is refused at its next attempt; every unfinished job on them, hers
  // too, is ended `cancelled` as erased in the batch). "Purge a run" refuses a held run, so it is not used here.
  return total + (await purgeResourceOnStore(journal, resourceId, owned, runs.filter((r) => !(r.threadId && owned.has(r.threadId))).map((r) => r.runId)));
}

/**
 * An ERASURE's runs on a store ("erase a person"'s run step): the journal's remainder of each run and its descendants
 * (children first), then the store's erasure batches (`cancel.eraseRuns`). Never refused by a hold, and the owners are
 * ended by the erasure itself: EVERY unfinished job on the runs, the person's own included, is ended `cancelled` as erased
 * in the batch (Q8 with no `subjectId`: `purgeResource` is not followed by the store's erasure of her jobs, and a
 * running job whose run and lease are deleted under it would otherwise stay `running` with nothing to end it); each run
 * goes with its `erased` tombstone, so a fire or a batch item that holds one is refused at its next attempt.
 */
async function eraseStoreRuns(journal: Journal & Partial<JournalReader>, s: StoreScope, runIds: Iterable<string>): Promise<number> {
  const ids = new Set(runIds);
  if (!ids.size) return 0;
  const seen = new Set<string>();
  const steps: DeleteStep[] = [];
  for (const id of ids) steps.push(...(await storeTreeSteps(journal, s, id, seen, false)));
  const total = await executePlan({ journal }, steps);
  return total + (await s.store.cancel.eraseRuns({ ...s.at, runIds: [...new Set([...ids, ...runIdsOf(steps)])] })).length;
}

/**
 * A thread deleted by a PERSON'S ERASURE (`eraseSubject`): `purgeThread` with `allowInFlight`, except that the thread's
 * runs the store holds go first as an erasure's runs (`eraseStoreRuns`), so a run on it that a job, a fire or a batch
 * item holds does not refuse the erasure (an explicit `purgeThread` still refuses it). A journal with no store port is
 * refused (StorePortMissingError).
 */
export async function eraseThread(
  journal: Journal,
  threadId: string,
  opts: { memory?: Pick<MemoryStore, 'deleteThread'>; vectors?: Pick<VectorStore, 'delete'> } = {},
): Promise<number> {
  const s = await deletionStore(journal);
  const n = await eraseStoreRuns(journal, s, (await s.store.reads.listAllRuns({ ...s.at, threadId })).map((r) => r.runId));
  return n + (await purgeThreadPlan(journal, threadId, { ...opts, allowInFlight: true }));
}

/**
 * `purgeResource`'s store half: the person's threads (the store's by her owner column, and `threads`, the ones the
 * journal's listing found hers) and runs (hers by the store, `runs`, the ones the listing found, and every run on her
 * threads), then their `('subject', <person>)` side rows.
 */
async function purgeResourceOnStore(journal: Journal, resourceId: string, threadsFound: ReadonlySet<string>, runsFound: readonly string[] = []): Promise<number> {
  const s = await deletionStore(journal);
  const threads = [...new Set([...threadsFound, ...(await s.store.memory.listThreads({ ...s.at, resourceId })).map((t) => t.id)])];
  // Her runs and every run on her threads, as an erasure's runs (never refused by a hold, each with its `erased` tombstone).
  const runIds = new Set([...runsFound, ...(await s.store.reads.listAllRuns({ ...s.at, resourceId })).map((r) => r.runId)]);
  for (const t of threads) for (const r of await s.store.reads.listAllRuns({ ...s.at, threadId: t })) runIds.add(r.runId);
  let total = await eraseStoreRuns(journal, s, runIds);
  // Then her threads, each as a thread is deleted (their runs are gone already), and her own-scope side rows.
  for (const t of threads) total += await purgeThread(journal, t, { allowInFlight: true });
  return total + (await s.store.erasure.purgeSubjectSides({ ...s.at, subjectId: resourceId })).deleted;
}


/**
 * Permanently delete a thread — WITH ITS RUNS (0.x, breaking) — and everything it owns
 * (`THREAD_DEPENDENTS`, model.ts): every run whose `:input` names it (a sub-agent, a fork, a rollover
 * on it included) with their children, its journal state (`mem:`, `xthr:`, `om:`, `sem:`), the
 * ownership traces pointing at it, and — when they are handed in — its observation vectors and its
 * memory-store half. The owner record goes last, so a deletion killed half-way leaves the thread gated.
 *
 * The journal alone is the whole thread for a journal-kept memory (`BasicMemory`, `SemanticMemory`).
 * A memory-store thread (`@gnldev/memory`'s `AgentMemory`) passes its store as `memory` — or calls
 * `AgentMemory.deleteThread`, which does — so one call removes both halves. Before 0.11 this function
 * took the journal half and nothing else, and `MemoryStore.deleteThread` the other half and nothing
 * else; neither took the runs (ADR-0007).
 *
 * REFUSES, deleting nothing, while a run on the thread is in flight (`threadRunsInFlight`): pulling its
 * records out from under it would let it write its answer into a deleted thread, and let a step whose
 * claim was deleted run its effect again. Cancel it (`cancelAgentRun`) and delete, or pass
 * `allowInFlight: true` for a run you know is abandoned (its worker died).
 *
 * Not swept here, by design: a person's suggestions and lessons (`eraseSubject` erases them), and
 * cross-run claims (`xrun:`), which are shared by every run that dedups against them.
 */
export async function purgeThread(
  journal: Journal,
  threadId: string,
  opts: {
    /** The memory store that holds the thread's record, messages, working memory and observations. */
    memory?: Pick<MemoryStore, 'deleteThread'>;
    /** The vector store holding its observation vectors (deleted by `{ source, threadId }`; add your scope in a wrapper). */
    vectors?: Pick<VectorStore, 'delete'>;
    /** Delete even when a run on the thread is in flight — for a run you know is abandoned. */
    allowInFlight?: boolean;
  } = {},
): Promise<number> {
  refuseUnknownNames('purgeThread', opts, PURGE_THREAD_NAMES);
  return purgeThreadPlan(journal, threadId, opts);
}

/** `purgeThread`, for the caller and for retention's own sweep (`sweepThreads`). */
async function purgeThreadPlan(
  journal: Journal,
  threadId: string,
  opts: { memory?: Pick<MemoryStore, 'deleteThread'>; vectors?: Pick<VectorStore, 'delete'>; allowInFlight?: boolean },
): Promise<number> {
  const target = { journal, ...(opts.memory ? { memory: opts.memory } : {}), ...(opts.vectors ? { vectors: opts.vectors } : {}) };
  // A journal with no store port is refused (StorePortMissingError) before anything is deleted.
  const s = await deletionStore(journal);
  // THE STORE FINDS the thread's runs (`runs.thread_id`); one still executing refuses the deletion before anything goes,
  // as a run the journal lists does. The engine decides it (`storeRunsInFlight`): a run's ending is still written in the
  // journal, so the store's own check, which reads the `runs` row's outcome, would call every run executing.
  const storeRuns = await s.store.reads.listAllRuns({ ...s.at, threadId });
  if (!opts.allowInFlight) {
    const inFlight = await storeRunsInFlight(journal, s, storeRuns);
    if (inFlight.length > 0) throw new ThreadRunsInFlightError(threadId, inFlight);
  }
  const planned = await planThread(target, threadId, { ...(opts.allowInFlight ? { allowInFlight: true } : {}) });
  // On a store the THREAD is the store's (A11, T-PUR): its messages, working memory, observations, builder steps, its
  // scope's side and mark rows with their late reports (W31), its semantic pairs, its vectors in the store, its `threads`
  // row last (with its owner). No journal record of the thread is read or deleted: the journal's thread state and owner
  // records (`mem:`, `xthr:`, `om:`, `sem:`, `resthr:`, `thread:<id>:owner|seen`) are 0.18's, carried by `gnl upgrade`.
  // What stays here: the runs' journal remainder, and the ports the caller handed in (its observation vectors, a memory
  // store's half).
  const runSteps = planned.filter((x) => x.kind === 'run');
  // THE REFUSAL FIRST, deleting nothing: the store's own check over the thread's runs (a held run always; one in flight
  // as the memory port's purge would judge it, with the caller's `allowInFlight` — without a port, the engine's check
  // above decided that). The deletion's steps then run with the owner LAST: the vectors and the runs first, the memory
  // port's purge (which takes the `threads` row and its owner) after every dependent, so a deletion killed half-way
  // leaves whatever remains gated by its owner.
  await s.store.memory.refusePurgeThread({ ...s.at, threadId, ...(opts.allowInFlight || !opts.memory ? { allowInFlight: true } : {}) });
  const vectorSteps = planned.filter((x) => x.kind === 'thread-vectors');
  const storeSteps = planned.filter((x) => x.kind === 'thread-store');
  const seen = new Set(runIdsOf(runSteps));
  const fromStore: DeleteStep[] = [];
  for (const x of storeRuns) fromStore.push(...(await storeTreeSteps(journal, s, x.runId, seen)));
  // The vectors, the journal's half (its runs' remainder, the store's runs' remainder), the memory port, then the store's:
  // its runs' rows with their `erased` tombstones, every table of the thread, its `threads` row last.
  let total = await executePlan(target, [...vectorSteps, ...runSteps, ...fromStore, ...storeSteps]);
  const gone = await s.store.memory.purgeThread({ ...s.at, threadId, allowInFlight: true });
  total += gone.runs.length + Object.values(gone.rows).reduce((a, b) => a + b, 0);
  return total + (await purgeStoreRuns(s, runIdsOf(runSteps), true)); // the thread's own rule for a run in flight was asked above
}

/**
 * A thread's state and records WITHOUT its runs — the half of a thread MOVE that empties the old id: the runs keep
 * naming the id they were run under. On a store: the store's thread step alone (W31m: its scope's side and mark rows,
 * their late reports, its semantic pairs), no journal record of the thread read or deleted.
 */
export async function purgeThreadState(journal: Journal, threadId: string): Promise<number> {
  const s = await deletionStore(journal);
  return s.store.memory.purgeThreadState({ ...s.at, threadId });
}

/** What `purgeOrganization` removed: every row it deleted, in every store, and each eraser's share by its name. */
export interface OrganizationErasureReport {
  deleted: number;
  byEraser: Record<string, number>;
}

/**
 * Deletes an ORGANIZATION: everything it owns, in every store the storage holds (`ORGANIZATION_DEPENDENTS`,
 * model.ts) — its partition `org:<id>:` in the journal (runs and every record of theirs, thread state,
 * owner records, usage and budget counters, metrics, workflow records, cross-run keys, fences), in the
 * memory store (threads, messages, observations, batch markers, every working memory), its documents and
 * observation vectors (the namespace `org:<id>`), its queue and event namespaces, its cache and meta
 * entries; its own and its members' owned records in the ROOT work log (`~o~<id>:…`) and what the
 * background packages keep of them (`erasers`); then every row of the organization on the store (runs, calls,
 * claims and window rows, the cross-run window included, side rows, questions, memory rows…: the store's own
 * "purge an organization", which fences its writers while it runs); and last its registration and budget records.
 * A deletion cut off part-way is finished by calling this again. After it the id starts empty: a new run, thread, job
 * or event under it is a new tenancy (registered again or not); a worker from before the purge stops on its mark.
 *
 * `storage` is the ROOT storage; `memory` the storage its memory was built over, when that is another
 * (its partition there goes too). `erasers`: `jobEraser(storage)`, `triggerEraser(journal)`,
 * `eventEraser(work)` — each one's `eraseOrganization` erases everything owned under the organization;
 * an eraser without it is refused, deleting nothing.
 *
 * 0.x, breaking: this used to take the journal alone, and `purgeOrganizationWork(work)` the work store;
 * the memory store, the documents and the members' jobs had no call at all, and a new organization under
 * the same id read the old one's threads, messages, working memory and documents (c-erasure CE-1).
 *
 * REFUSES, deleting nothing, an id the store holds no organization row for (`OrganizationNotFoundError`): there is
 * nothing to purge. And a storage whose stores cannot delete what this needs: a memory store without
 * `deletePartition`, a vector store without `delete`, a work store without `deleteIdPrefix`, a cache or meta
 * store without `deletePrefix`. Every bundled store has them all.
 *
 * Prefix-boundary safety: `orgPrefix` refuses '' and a ':'-bearing id, and the trailing ':' keeps 'acme'
 * from ever reaching 'acme2'.
 *
 * DELIBERATELY NOT DELETED:
 * - the purge mark (the store's `organizations.purged_at`, erasure-fence.ts `writeOrgPurgeMark`): when it
 *   happened, nothing of anyone. A worker of the organization still running stops on it, and the
 *   organization-scoped audit view starts after it;
 * - root `__audit__` entries naming the organization: an audit trail erased by the operation it records
 *   is not one — sweep it on its own schedule (`sweepLog(journal, '__audit__', …)`);
 * - data the deployment wrote for this organization OUTSIDE its scope (no `withOrg`): nothing attributes it;
 * - the paid user store's members (auth-ee): Studio's DELETE /organizations/:id removes them with `users`.
 */
export async function purgeOrganization(
  storage: Storage,
  orgId: string,
  opts: { erasers?: SubjectEraser[]; memory?: Storage } = {},
): Promise<OrganizationErasureReport> {
  refuseUnknownNames('purgeOrganization', opts, PURGE_ORGANIZATION_NAMES);
  orgPrefix(orgId); // refuses '' (which would sweep `org::`) and a ':'-bearing id — before anything else
  const blind = (opts.erasers ?? []).filter((e) => typeof e.eraseOrganization !== 'function').map((e) => e.name);
  if (blind.length) {
    throw new Error(
      `@gnldev/durable: purgeOrganization deleted nothing: the eraser(s) ${blind.map((n) => `'${n}'`).join(', ')} cannot erase an organization ` +
        "(no `eraseOrganization`), so what they hold of it would stay. Give each one `eraseOrganization` — `async () => 0` if it keeps nothing per organization.",
    );
  }
  const targets = [organizationTarget(storage, 'purgeOrganization')];
  if (opts.memory !== undefined && opts.memory !== storage) targets.push(organizationTarget(opts.memory, "purgeOrganization's `memory`"));
  // Every storage's store, found before anything is deleted: one with no port is refused by name (StorePortMissingError).
  const stores: StoreScope[] = [];
  for (const t of targets) {
    const s = await scopeOf(t.journal, 'purgeOrganization');
    if (!stores.some((x) => x.store === s.store)) stores.push(s);
  }
  const [root, ...others] = targets;
  const [rootStore, ...otherStores] = stores;
  // An id the store holds no organization row for is refused, typed, before anything is written (CHANGELOG E7): there is
  // nothing to purge, and a mistyped id is told so instead of reported done. (The purge mark below would otherwise
  // create the row.)
  if ((await rootStore!.store.owners.readOrganization({ via: rootStore!.at.via, orgId })) === undefined) throw new OrganizationNotFoundError(orgId);
  // A vector store recorded as attached but not attached in this process: refused before anything is deleted.
  await assertRecordedAttached({ orgId }, storage, opts.memory);
  // The handles' partitions first, the purge mark at their head (a worker of the organization stops on it). The other
  // storage holds data of the organization's, never its registration.
  let deleted = 0;
  for (const t of others) deleted += await executePlan(t, planOrganization(orgId, { records: false }));
  deleted += await executePlan(root!, planOrganization(orgId));
  // Then the organization's rows on the store ("purge an organization", plan A13): its runs, calls, claims and window
  // rows (the cross-run window too), side rows, questions, memory, budget settings…, the erasers handed in, its audit
  // lines anonymised, and its registration LAST (`purged`), so a retry of a killed deletion still finds it and finishes.
  const onRoot = await rootStore!.store.erasure.purgeOrganization({
    via: rootStore!.at.via, orgId,
    // The vector stores attached to the storage (and to `memory`) after the handed-in erasers: the organization's
    // namespace there goes too, or the purge fails naming the store (`VectorStoreErasureError`) and a second call finishes it.
    erasers: [...(opts.erasers ?? []), ...attachedVectorStores(storage, opts.memory).map(attachedEraser)]
      .map((e) => ({ name: e.name, erase: async () => 0, eraseOrganization: () => e.eraseOrganization!(orgId) })),
  });
  deleted += countOf(onRoot.counts) + countOf(onRoot.byEraser);
  // A second storage's store holds the organization's data only when it holds its row.
  for (const s of otherStores) {
    try {
      deleted += countOf((await s.store.erasure.purgeOrganization({ via: s.at.via, orgId })).counts);
    } catch (e) {
      if (!(e instanceof OrganizationNotFoundError)) throw e;
    }
  }
  return { deleted, byEraser: { ...onRoot.byEraser } };
}

const countOf = (c: Record<string, number>): number => Object.values(c).reduce((a, n) => a + n, 0);

export interface PurgeCrossRunClaimsOptions {
  /** The organization whose cross-run claims go; absent: the root's (outside every organization), as a root journal's prefix was. */
  orgId?: string;
  /** Rows per transaction (default 500); each batch is its own transaction, so a large window never holds one long lock. */
  batchSize?: number;
}

/**
 * Deletes the CROSS-RUN WINDOW (`idempotencyWindow: 'cross-run'`): every claim of it, whatever its state, with its late
 * reports. Such a claim belongs to no run, thread or person, so no run retention, thread purge or erasure takes it:
 * the application decides when (a schedule of its own, as for any shared dedup state). It may hold a tool's result
 * and so a person's data.
 *
 * Scope, as the other purges: `storage` is the ROOT storage; `orgId` names one organization (its window only), and
 * without it only the root's window goes — never another organization's. A journal is taken too (as
 * `releaseFailedClaim` takes one): its own scope, a `withOrg` view's being that organization's. A call deduped against a deleted claim runs
 * again on its next request: deleting the window ends its protection for what was in it, nothing else.
 *
 * 0.19, breaking: the claims were journal records under `xrun:` and the documented cleanup was
 * `journal.deletePrefix('xrun:')`. They are rows of the store's window now, and the journal has no prefix deletion:
 * this is the one call that deletes them.
 */
export async function purgeCrossRunClaims(storage: Storage | Journal, opts: PurgeCrossRunClaimsOptions = {}): Promise<{ deleted: number; batches: number }> {
  refuseUnknownNames('purgeCrossRunClaims', opts, PURGE_CROSS_RUN_CLAIMS_NAMES);
  let journal: Journal;
  if (isStorage(storage)) {
    const scoped = orgStorageScopeOf(storage);
    if (scoped !== undefined) {
      throw new Error(`@gnldev/durable: purgeCrossRunClaims was handed organization '${scoped}''s storage. Pass the root storage and name the organization with \`{ orgId }\`.`);
    }
    journal = toJournal(storage.runs);
  } else {
    journal = storage;
  }
  if (opts.orgId !== undefined) orgPrefix(opts.orgId); // refuses '' and a ':'-bearing id
  const s = await scopeOf(opts.orgId === undefined ? journal : withOrg(journal, opts.orgId), 'purgeCrossRunClaims');
  return s.store.toolCalls.deleteCrossRunWindow({ ...s.at, ...(opts.batchSize !== undefined ? { batchSize: opts.batchSize } : {}) });
}

/** The root stores of a storage, as an organization deletion reaches them — refused, deleting nothing, when one cannot delete. */
function organizationTarget(storage: Storage, who: string): DeleteTarget {
  // An organization's data is in every store the storage holds, so a port alone is refused (`storageOf`).
  storageOf(storage, who);
  const scoped = orgStorageScopeOf(storage);
  if (scoped !== undefined) {
    throw new Error(`@gnldev/durable: ${who} was handed organization '${scoped}''s storage. Pass the root storage and name the organization.`);
  }
  const journal = toJournal(storage.runs);
  const missing: string[] = [];
  if (storage.memory && typeof storage.memory.deletePartition !== 'function') missing.push('its memory store cannot `deletePartition`');
  if (storage.vectors && typeof storage.vectors.delete !== 'function') missing.push('its vector store cannot `delete`');
  if (storage.work && typeof storage.work.deleteIdPrefix !== 'function') missing.push('its work store cannot `deleteIdPrefix`');
  if (storage.cache && typeof storage.cache.deletePrefix !== 'function') missing.push('its cache cannot `deletePrefix`');
  if (typeof storage.meta?.deletePrefix !== 'function') missing.push('its meta store cannot `deletePrefix`');
  if (missing.length) {
    throw new Error(`@gnldev/durable: ${who} deleted nothing: ${missing.join(', ')}, so the organization's data there would stay. Every bundled store can.`);
  }
  return {
    journal,
    ...(storage.memory ? { memory: storage.memory } : {}),
    ...(storage.vectors ? { vectors: storage.vectors } : {}),
    ...(storage.work ? { work: storage.work as Pick<WorkStore, 'deleteIdPrefix'> } : {}),
    ...(storage.cache ? { cache: storage.cache as Required<Pick<CacheStore, 'deletePrefix'>> } : {}),
    meta: storage.meta as Required<Pick<MetaStore, 'deletePrefix'>>,
  };
}

export interface SweepOptions {
  /**
   * Runs at least this old (ms) are deleted. Age: since it ended, for an ended run; since its last activity, for any
   * other. A run and its delegated descendants are deleted together or not at all, once every one of them is this old.
   */
  olderThanMs: number;
  /**
   * Suspended (awaiting-approval) runs are preserved (default true) — pending work isn't silently deleted. So is a run with a
   * call or a workflow step whose effect is not known that was canceled, failed or has not ended. A completed one goes by its age.
   */
  keepSuspended?: boolean;
  /**
   * FAZ-4: even with keepSuspended, a suspended run at least THIS old (ms, by last activity) becomes
   * sweepable — the answer to "suspended runs accumulate forever" (retention deliberately protects
   * them; layers 2-3 raise the suspend volume, so an expiry arm stopped being optional). Uses the
   * SLOW scan (the indexed fast path cannot age suspended runs separately). Undefined = today's
   * behavior: suspended runs are never swept.
   */
  suspendedTtlMs?: number;
  /**
   * A run that started and has NO RECORDED ENDING (`running`, or an older version's row with no outcome) is kept, however
   * long it has been idle, and every run of its tree with it (default true). Its worker may have died after an effect
   * nobody recorded: only a person can say it is abandoned. They are counted and named (`keptUnfinished`,
   * `unfinishedRuns`): cancel or resume them, or pass false to delete them past the horizon. A run that waits is
   * `keepSuspended`'s. One a living process still executes is never deleted, whatever is passed, however long its model call or
   * tool takes: the rule `pendingWork` lists it by.
   */
  keepUnfinished?: boolean;
  /**
   * The explicit horizon of TOMBSTONES (ms). Every swept run leaves one, always (run-tombstone.ts): a
   * digest-keyed record that refuses the id (`RunSweptError`) wherever a run is admitted, so work whose
   * records retention deleted is not silently run again by a late retry, a redelivery or a repaired trigger.
   * They are kept INDEFINITELY unless you set this: only then are tombstones written at least this long
   * before the sweep removed, and such an id can run again. The ordinary run-retention horizon
   * (`olderThanMs`) never removes one. Cost, measured on Postgres: about 270 bytes per tombstone, index
   * included (1 000 000 ≈ 257 MB); the lookup is one primary-key read at each run's birth.
   */
  tombstoneTtlMs?: number;
  /** Testability: "now" (default Date.now()). */
  now?: number;
}

export interface SweepResult {
  scanned: number;
  /** Deleted runIds. */
  purged: string[];
  /** Number of suspended runs skipped due to keepSuspended. */
  keptSuspended: number;
  /**
   * Those runs, each with what it and the delegated runs under it wait for: first of all those with an effect in doubt (a
   * person has yet to say whether a call or a step of theirs took effect). At most 1,000 are named for each organization;
   * `moreWaiting` says there are more.
   */
  waitingRuns: WaitingRun[];
  moreWaiting?: true;
  /** Number of runs past the horizon kept because no ending of theirs is recorded (keepUnfinished). */
  keptUnfinished: number;
  /** Those runs. A sweep names at most 1,000 of them for each organization; `moreUnfinished` says there are more. */
  unfinishedRuns: string[];
  moreUnfinished?: true;
  /**
   * The runs this sweep could not delete, each named by the top of its tree, with how many runs the tree holds and the
   * error's message. Each tree is kept whole (or, a large one whose last rows were not reached, deleted for every reader: the reason says so) and taken up by the next sweep; the others were swept all the same. At most
   * 1,000 for each organization; `moreFailed` says there are more. Absent when none.
   */
  failedTrees?: SweepFailure[];
  moreFailed?: true;
  /** Number of runs whose age couldn't be measured (and were thus preserved) due to missing timestamps. */
  keptNoTs: number;
  deletedEntries: number;
  /**
   * Indexed "runs" this sweep REFUSED to purge because no run ever wrote them — see `isRealRun`.
   *
   * Named rather than counted, because the name IS the namespace that was about to be deleted, and
   * an operator who sees `mem` here learns something a number cannot tell them. Absent when empty:
   * a field that is always present reads as a normal part of the report, and this one is not normal.
   */
  skippedGhosts?: string[];
  /**
   * Fences of deleted runs (their `erased` tombstones, erasure-fence.ts) at least `olderThanMs` old, turned `swept` by
   * this sweep: past the horizon after which a run counts as abandoned, its worker is presumed gone; the id stays
   * refused. Absent when none.
   */
  fencesSwept?: number;
  /** Tombstones at least `tombstoneTtlMs` old removed by this sweep (only when that horizon was given). Absent when none. */
  tombstonesSwept?: number;
}

/**
 * Does a run row correspond to a run that actually ran?
 *
 * `RECORD_KEY_RE` claims any key with a `:model:`/`:tool:` SEGMENT as a run record, whatever
 * namespace it started in, so a thread, organization or resource named `model` mints a run row named
 * after its own keyspace — `mem`, `xthr`, `org`. The row is real; the run never was. Measured on
 * real Postgres and real Redis: one such id, one sweep, and two unrelated users' threads were gone.
 *
 * THE CHECK LIVES WHERE THE DELETE IS SPENT, not where the index is written. Indexing an unstamped
 * record is a documented adapter behaviour — `storage-backend.test.ts` pins it twenty times over,
 * and a hand-written journal still lists and replays. Tightening THAT would change what an adapter
 * is, to fix something only the purge does. So ownership is asymmetric on purpose: loose where it
 * lists, strict where it deletes by prefix.
 *
 * The run's row on the store is the rule (`reads.isRealRun`: the row exists through the view AND its owner was
 * recorded): every run is admitted before its first model call, so a run that died at step 0 is still swept; a
 * prefix no run was ever admitted under (`appendLog(journal, 'mem', payload, 'input')` writes an unstamped
 * `mem:input` through the public API) is refused, and with it the prefix purge that would take two unrelated users'
 * threads. A failed read answers TRUE (the store's read does): "I could not look" is not "this is a ghost", or an
 * unreachable backend would look like a clean journal and quietly stop retention altogether. A journal with no store
 * port is refused (StorePortMissingError): it is a caller's mistake, not an answer about the run.
 */
export async function isRealRun(journal: Journal, runId: string): Promise<boolean> {
  try {
    return await storeIsRealRun(journal, runId);
  } catch (e) {
    if (e instanceof StorePortMissingError) throw e;
    return true;
  }
}

/**
 * Retention sweep: permanently deletes runs whose last activity is at least `olderThanMs` old.
 * Safety defaults: suspended runs, runs with no recorded ending (`keepUnfinished`) and runs without a timestamp are NOT deleted.
 *
 * THE STORE'S SWEEP: it picks by the runs' own times (`ended_at`, `last_activity_at`, a birth record's `created_at`),
 * keeps what waits on a person and what an owner holds, and writes each swept run's `swept` tombstone in the run's own
 * transaction (run-tombstone.ts), and turns the `erased` tombstones (the erasure fences) at least as old as the horizon into
 * `swept` ones. A journal with no store port is refused (StorePortMissingError).
 */
export async function sweepRuns(journalArg: OperatorJournal, opts: SweepOptions): Promise<SweepResult> {
  refuseUnknownNames('sweepRuns', opts, SWEEP_RUNS_NAMES);
  assertTombstoneTtl(opts.tombstoneTtlMs);
  const keepSuspended = opts.keepSuspended !== false;
  let result: SweepResult = { scanned: 0, purged: [], keptSuspended: 0, waitingRuns: [], keptUnfinished: 0, unfinishedRuns: [], keptNoTs: 0, deletedEntries: 0 };
  for (const sc of await sweepScopesOf(journalArg)) {
    const view = operatorJournal(sc.view);
    result = addSweep(result, await sweepStoreRuns(view, await scopeOf(sc.view, 'sweepRuns'), opts, keepSuspended), sc.prefix);
  }
  return result;
}

/**
 * THE SCOPES A SWEEP TAKES (ruling T7): an organization's view, its own runs only; the ROOT, its own and every
 * organization's the store holds (its `organizations` row), each organization's through its own view, judged by the same horizon
 * and options. A run of an organization is reported as the root lists it (`org:<id>:<runId>`). A journal with no store
 * port is refused (StorePortMissingError).
 */
async function sweepScopesOf(journal: OperatorJournal): Promise<Array<{ view: OperatorJournal; prefix: string }>> {
  const s = await scopeOf(journal, 'sweepRuns');
  if (orgScopeOf(journal) !== undefined) return [{ view: journal, prefix: '' }];
  // Every organization the store holds, registered or not (as `pendingWork` lists them, and as 0.18's root sweep took
  // every `org:<id>:` run its listing held): an organization's runs are its own, and a root sweep is the operator's.
  const root = operatorJournal(journal);
  const orgs = (await s.store.owners.listOrganizations({ via: s.at.via })).map((o) => o.orgId).filter((o) => o !== '' && !o.includes(':'));
  return [{ view: journal, prefix: '' }, ...orgs.map((o) => ({ view: withOrg(root, o) as OperatorJournal, prefix: orgPrefix(o) }))];
}

/** The kept runs that wait, named as the root lists them. */
const waitingAs = (prefix: string, runs: readonly WaitingRun[]): WaitingRun[] => runs.map((w) => ({ runId: prefix + w.runId, waitsFor: [...w.waitsFor] }));
/** Those with an effect in doubt before the others, across organizations too. */
const doubtFirst = (runs: readonly WaitingRun[]): WaitingRun[] => [...runs.filter((w) => w.waitsFor.includes('effect')), ...runs.filter((w) => !w.waitsFor.includes('effect'))];

/** One scope's sweep added to the report, its runs named as the root lists them. */
function addSweep(a: SweepResult, b: SweepResult, prefix: string): SweepResult {
  const ghosts = [...(a.skippedGhosts ?? []), ...(b.skippedGhosts ?? []).map((id) => prefix + id)];
  const failed = [...(a.failedTrees ?? []), ...(b.failedTrees ?? []).map((f) => ({ ...f, runId: prefix + f.runId }))];
  const fences = (a.fencesSwept ?? 0) + (b.fencesSwept ?? 0);
  const tombs = (a.tombstonesSwept ?? 0) + (b.tombstonesSwept ?? 0);
  return {
    scanned: a.scanned + b.scanned, purged: [...a.purged, ...b.purged.map((id) => prefix + id)], keptSuspended: a.keptSuspended + b.keptSuspended,
    waitingRuns: doubtFirst([...a.waitingRuns, ...waitingAs(prefix, b.waitingRuns)]), ...(a.moreWaiting || b.moreWaiting ? { moreWaiting: true } : {}),
    keptUnfinished: a.keptUnfinished + b.keptUnfinished, unfinishedRuns: [...a.unfinishedRuns, ...b.unfinishedRuns.map((id) => prefix + id)], ...(a.moreUnfinished || b.moreUnfinished ? { moreUnfinished: true } : {}),
    ...(failed.length ? { failedTrees: failed } : {}), ...(a.moreFailed || b.moreFailed ? { moreFailed: true } : {}),
    keptNoTs: a.keptNoTs + b.keptNoTs, deletedEntries: a.deletedEntries + b.deletedEntries, ...(ghosts.length ? { skippedGhosts: ghosts } : {}),
    ...(fences > 0 ? { fencesSwept: fences } : {}), ...(tombs > 0 ? { tombstonesSwept: tombs } : {}),
  };
}

/** The store's retention sweep (today's semantics: a run past the horizon is deleted, never ended first). */
async function sweepStoreRuns(journal: Journal & Partial<JournalReader>, s: StoreScope, opts: SweepOptions, keepSuspended: boolean): Promise<SweepResult> {
  const deletedEntries = 0;
  // The ages on the store's clock, unless the caller names the instant (`now`).
  const r = await s.store.cancel.sweepRuns({
    ...s.at, ...sweepPick(opts, keepSuspended), living: (runs) => heldByLiving(journal, runs),
    ...(opts.tombstoneTtlMs !== undefined ? { tombstoneTtlMs: opts.tombstoneTtlMs } : {}),
  });
  return {
    scanned: r.scanned, purged: [...r.purged], keptSuspended: r.keptSuspended, waitingRuns: waitingAs('', r.waitingRuns), ...(r.moreWaiting ? { moreWaiting: true } : {}), keptUnfinished: r.keptUnfinished, unfinishedRuns: [...r.unfinishedRuns], ...(r.moreUnfinished ? { moreUnfinished: true } : {}), keptNoTs: r.keptNoTs, deletedEntries: deletedEntries + r.purged.length,
    ...(r.failedTrees?.length ? { failedTrees: [...r.failedTrees] } : {}), ...(r.moreFailed ? { moreFailed: true } : {}),
    ...(r.skippedGhosts?.length ? { skippedGhosts: [...r.skippedGhosts] } : {}),
    ...(r.fencesSwept ? { fencesSwept: r.fencesSwept } : {}), ...(r.tombstonesSwept ? { tombstonesSwept: r.tombstonesSwept } : {}),
  };
}

/** The store's pick of a retention sweep, as `sweepRuns` and `previewSweepRuns` both ask it (ruling R3: one rule). */
function sweepPick(opts: Pick<SweepOptions, 'olderThanMs' | 'suspendedTtlMs' | 'keepUnfinished' | 'now'>, keepSuspended: boolean) {
  return {
    mode: 'delete' as const, olderThanMs: opts.olderThanMs, keepSuspended, keepUnfinished: opts.keepUnfinished !== false,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.suspendedTtlMs !== undefined ? { suspendedTtlMs: opts.suspendedTtlMs } : {}),
  };
}

/** One run `previewSweepRuns` lists: its status and its last activity on the store's clock (epoch ms). */
export interface SweepPreviewRun { runId: string; status: RunStatus; lastActivity: number }

/** What `sweepRuns` with the same options would delete, read with nothing written. */
export interface SweepPreview {
  /** The candidates the sweep's picks read. */
  scanned: number;
  /** The runs the sweep would delete, children first, in its order. */
  wouldPurge: SweepPreviewRun[];
  keptSuspended: number;
  /** As the sweep's: the runs it would keep because they wait, and what for. */
  waitingRuns: WaitingRun[];
  moreWaiting?: true;
  /** As the sweep's: the runs it would keep for want of a recorded ending. */
  keptUnfinished: number;
  unfinishedRuns: string[];
  moreUnfinished?: true;
  /** Always 0: every run the store holds carries its times. */
  keptNoTs: number;
  /** Runs no run ever wrote (see `isRealRun`), which the sweep refuses. Absent when empty. */
  skippedGhosts?: string[];
}

/**
 * THE SWEEP'S PREVIEW (`gnl sweep` without `--yes`): exactly the runs `sweepRuns` with the same options would delete,
 * read off the store's own sweep selection (the same picks, judgement, closure under delegated descendants and per-run
 * condition), with nothing written. A run that changes between the preview and the sweep is judged again by the sweep.
 * A journal with no store port is refused (StorePortMissingError).
 */
export async function previewSweepRuns(journalArg: OperatorJournal, opts: Omit<SweepOptions, 'tombstoneTtlMs'>): Promise<SweepPreview> {
  refuseUnknownNames('previewSweepRuns', opts, PREVIEW_SWEEP_RUNS_NAMES);
  const out: SweepPreview = { scanned: 0, wouldPurge: [], keptSuspended: 0, waitingRuns: [], keptUnfinished: 0, unfinishedRuns: [], keptNoTs: 0 };
  for (const sc of await sweepScopesOf(journalArg)) {
    const s = await scopeOf(sc.view, 'previewSweepRuns');
    const r = await s.store.cancel.previewSweep({ ...s.at, ...sweepPick(opts, opts.keepSuspended !== false), living: (runs) => heldByLiving(sc.view, runs) });
    out.scanned += r.scanned; out.keptSuspended += r.keptSuspended; out.keptNoTs += r.keptNoTs;
    out.waitingRuns = doubtFirst([...out.waitingRuns, ...waitingAs(sc.prefix, r.waitingRuns)]);
    if (r.moreWaiting) out.moreWaiting = true;
    out.keptUnfinished += r.keptUnfinished; out.unfinishedRuns.push(...r.unfinishedRuns.map((id) => sc.prefix + id));
    if (r.moreUnfinished) out.moreUnfinished = true;
    out.wouldPurge.push(...r.wouldPurge.map((x) => ({ runId: sc.prefix + x.runId, status: x.status, lastActivity: x.lastActivity })));
    if (r.skippedGhosts?.length) (out.skippedGhosts ??= []).push(...r.skippedGhosts.map((id) => sc.prefix + id));
  }
  return out;
}

// ── Journal-based append-log + BasicMemory sweeping (the core-hardening review) ─────────────
// Run-focused retention (sweepRuns above) does NOT see durable-log namespaces (`${ns}:${id}`,
// e.g. studio `__audit__`/`__alert__`) or BasicMemory threads (`mem:<threadId>:*`) — these grow
// unbounded in a long-lived deployment. The two helpers below close that gap.
// Same safety philosophy as sweepRuns: a record whose age can't be measured is NOT deleted, and
// is counted in the report.

export interface LogSweepOptions {
  /** Log entries at least this old (ms) are deleted. Age = the entry's `at` field (written by appendLog). */
  olderThanMs: number;
  /**
   * Consume marker key(s) belonging to the deleted entry, each `<ns>:<id>` as `consumeOnce` took it (the store
   * record that key names is deleted; 1 per marker found). HONEST NOTE: the marker schema is NOT FIXED — `consumeOnce(journal, marker)` leaves the marker key entirely up
   * to the caller (qdone/evtack-like schemas live in the WorkStore layer, see @gnldev/queue, @gnldev/events).
   * Because of this, markers can't be auto-discovered; declare your own schema via this callback
   * (e.g. `(it) => \`ack:worker1:\${it.id}\``) — the markers of every deleted entry get cleaned up too.
   */
  markerFor?: (item: LogItem) => string | string[] | undefined;
  /** Testability: "now" (default Date.now()). */
  now?: number;
}

export interface LogSweepResult {
  scanned: number;
  /** Number of deleted log entries. */
  deleted: number;
  /** Number of entries whose age couldn't be measured (and were thus preserved) because the `at` field was missing/unreadable. */
  keptNoTs: number;
  /** Number of consume-marker keys cleaned up via markerFor. */
  deletedMarkers: number;
}

/**
 * Sweeps a durable-log namespace: permanently deletes entries whose `at` (the epoch-ms written by
 * appendLog) is at least the threshold old, on the store (a journal with no store port is refused,
 * StorePortMissingError). Safe side: entries without/with malformed `at` are not deleted (counted in keptNoTs).
 */
export async function sweepLog(journal: Journal, ns: string, opts: LogSweepOptions): Promise<LogSweepResult> {
  refuseUnknownNames('sweepLog', opts, SWEEP_LOG_NAMES);
  // B11: the audit trail's lines are the store's `audit_log` rows (the writers, `appendAudit`), and every other
  // namespace's lines are `ext_records` rows (durable-log.ts): the sweep is the store's SWEEP BY AGE, the namespace mapped
  // to its table. Over the audit trail the platform's view sweeps every organization's lines and the root's, an
  // organization's view deletes nothing and answers zeros (PL115d), and age is the store's clock when `now` is not given
  // (G16). A marker `markerFor` names is the store record its key names (`consumeOnce`), deleted by its key.
  // The journal's guarantees are asked as before (a sweep of an `appendLog` namespace, a marker's delete).
  if (ns !== '__audit__' || opts.markerFor) assertJournalGuarantees(journal, ns === '__audit__' ? 'a deletion (purge, sweep, erasure)' : 'a sweep');
  const s = await scopeOf(journal, 'sweepLog');
  return s.store.system.sweepLog({
    via: s.at.via, ns, olderThanMs: opts.olderThanMs,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.markerFor ? { markerFor: opts.markerFor as never, deleteMarker: (key: string) => deleteLogMarker(journal, key) } : {}),
  });
}

export interface ThreadSweepOptions {
  /** Threads whose last message is at least this old (ms) are deleted. */
  olderThanMs: number;
  /** Testability: "now" (default Date.now()). */
  now?: number;
}

export interface ThreadSweepResult {
  scanned: number;
  /** threadIds deleted via purgeThread. */
  purged: string[];
  /** Always 0: a thread's age is its `last_activity_at`, which every thread row has (kept for the result's shape). */
  keptNoTs: number;
  /**
   * Threads holding `xthr:` state (dedup markers, the thread idempotency window, semantic records
   * and their vectors, tombstones, judge verdicts) with NO `mem:` sibling — so this sweep never
   * discovered them and nothing here touched them. REPORTED, NOT DELETED: see the note on
   * sweepThreads for why the sweep does not act on them by itself.
   *
   * A non-empty list is not an error. It means thread state in this journal is outliving the only
   * AGE-BASED sweep there is, and the caller has to decide what closes it — `purgeThread` per id,
   * or a deployment that keeps chat history in BasicMemory so these ids are discoverable.
   */
  orphanThreadState: string[];
  /** Always empty: the sweep reads the store's columns, never a journal key (kept for the result's shape). */
  unrecognisedXthrKeys?: string[];
  /**
   * Threads old enough to go, kept because a run on them is still in flight (`purgeThread` takes a
   * thread's runs and refuses to pull one out from under itself). The next round takes them once the
   * run ends — or cancel it (`cancelAgentRun`) if its worker is gone.
   */
  keptInFlight?: string[];
}


/**
 * Thread-scoped state (`xthr:`) belonging to no thread the memory port knows — and therefore to no
 * erasure request either, because `purgeResource` reaches threads through their owner and these
 * have none. A run with no `resourceId` leaves exactly this.
 *
 * READ ONLY. `sweepThreads` reports the same list but DELETES as it goes, so it cannot be called
 * just to look; this exists so `gnl doctor`, Studio, or an operator's own check can see the number
 * without touching anything. Naming what no sweep can reach is the whole point of the field — a
 * number nobody can read without risking a delete is not visible in any useful sense.
 */
export interface OrphanThreadState {
  /** Thread ids holding `xthr:` state no `mem:` record claims. */
  threadIds: string[];
  /**
   * `xthr:` keys whose FAMILY this build does not recognise, reported raw.
   *
   * `XTHR_FAMILIES` is a fixed list, so a family added later is invisible to the recovery above —
   * and invisible is the one thing this report exists not to be. Measured before this field: with a
   * known-family orphan and an unknown-family one both on disk, the report named one and the other
   * simply was not there. Raw keys rather than a guessed threadId: the family boundary is exactly
   * what is unknown here, and a threadId may contain ':' itself, so any split would be a guess
   * presented as a fact.
   */
  unrecognisedKeys: string[];
}

export async function listOrphanThreadState(journal: Journal): Promise<OrphanThreadState> {
  const threadIds = await knownThreads(journal, 'listOrphanThreadState');
  const orphans = new Set<string>();
  for (const t of await storeThreadState(journal)) if (!threadIds.has(t)) orphans.add(t);
  // The store keeps a thread's state in its own column, so no key is left unread: `unrecognisedKeys` is always empty
  // (0.18 listed `xthr:` journal keys of a family it did not know; the store holds no key).
  return { threadIds: [...orphans], unrecognisedKeys: [] };
}

/**
 * The threads the sweep knows, and so the ones its orphan report leaves out: every thread of the store scope (its
 * `threads` rows; a journal-kept memory's messages and working memory are the store's, B5-S3 and B12). `sweepThreads`
 * and `listOrphanThreadState` read this one list, so the report names the same threads as the sweep. (0.18 also took
 * the threads a `mem:` journal key named; the store holds no such key.)
 */
async function knownThreads(journal: Journal, where: string): Promise<Set<string>> {
  const s = await memoryScopeOf(journal, where);
  return new Set((await s.store.memory.listAllThreads({ ...s.at })).map((t) => t.id));
}

/**
 * The threads whose STORE scope holds state (a call-mode call's duplicate markers and semantic records live there since
 * B4 S2.2): read by the store's own column, so a thread id is never parsed out of a key. None without a store port.
 */
async function storeThreadState(journal: Journal): Promise<string[]> {
  const s = await deletionStore(journal);
  return s.store.memory.threadsWithState({ ...s.at });
}

/**
 * Sweeps idle threads: the store's thread retention (`store.memory.sweepThreads`, A11): a `live` thread whose last
 * activity (`threads.last_activity_at`: its last turn, append or change) is at least the threshold old is deleted with its
 * runs and every row of the thread, a thread with no message included. Retention writes no tombstone (THE TOMBSTONE
 * RULE: a run it removes may be started again under its id). Each thread's pick is repeated under its lock, so a turn
 * that lands after the pick keeps it. A thread with a run in flight, held by an owner (a job, a trigger's fire, a
 * batch item) or waiting on a person (suspended, an outcome question open, a call awaiting an answer: the run sweep's
 * rule) is kept for a later round and named (`keptInFlight`). Requires a store port.
 *
 * THE DISCOVERY GAP, reported rather than silently closed (`orphanThreadState`): a thread scope that holds state (a dup
 * marker, a semantic record carrying its canonical sentence) with no `threads` row has no activity to age it by; it is
 * listed, not deleted — `purgeThread` per id closes it.
 *
 * Erase people BEFORE their runs age out, or carry the thread ids yourself: `purgeResource` finds threads through the
 * person's runs and their owner column, and a thread this sweep took is no longer there to find.
 */
export async function sweepThreads(journal: Journal, opts: ThreadSweepOptions): Promise<ThreadSweepResult> {
  refuseUnknownNames('sweepThreads', opts, SWEEP_THREADS_NAMES);
  const s = await memoryScopeOf(journal, 'sweepThreads');
  const result: ThreadSweepResult = { scanned: 0, purged: [], keptNoTs: 0, orphanThreadState: [], unrecognisedXthrKeys: [] };
  const kept = new Set<string>();
  // The store sweeps a bounded page of idle threads per call; the next call picks the next page. A page that purged
  // nothing (every pick kept) ends the round, so a page of kept threads is not asked again.
  const PAGE = 1000;
  for (;;) {
    const a = await s.store.memory.sweepThreads({ ...s.at, living: (runs) => heldByLiving(journal, runs), olderThanMs: opts.olderThanMs, ...(opts.now !== undefined ? { now: opts.now } : {}), limit: PAGE });
    result.scanned += a.scanned;
    result.purged.push(...a.purged);
    for (const t of a.keptInFlight ?? []) kept.add(t);
    if (a.scanned < PAGE || a.purged.length === 0) break;
  }
  if (kept.size) result.keptInFlight = [...kept];
  // AFTER the sweep, so a thread this round just purged is not reported as orphaned: what is left in a thread scope the
  // store holds no thread row for is state no age-based sweep can reach.
  const known = await knownThreads(journal, 'sweepThreads');
  result.orphanThreadState = (await storeThreadState(journal)).filter((t) => !known.has(t));
  return result;
}

// ── Phase 8.3: opt-in automatic retention scheduling ────────────────────────────────────────
// sweepRuns/sweepLog/sweepThreads/compact were all called MANUALLY (from Studio or a script) —
// none of them were triggered automatically. The helper below sets up a periodic sweep round
// using @gnldev/durable/polling's createPollLoop (the SAME scheduler core SHARED with queue/events/scheduler).
// It does NOT start anything AUTOMATICALLY — the user must explicitly call `start()`.

export interface LogSweepTarget extends LogSweepOptions {
  /** The durable-log namespace to sweep (appendLog's first argument, e.g. `__audit__`). */
  ns: string;
}

export interface RetentionSweeperOptions {
  /** Sweep round interval (ms). Default 1 hour — retention isn't urgent, no need for frequent scans. */
  intervalMs?: number;
  /** Options passed to sweepRuns (olderThanMs required). */
  sweep: SweepOptions;
  /**
   * If given, sweepLog also runs after sweepRuns on every round (a single namespace or an array
   * for multiple namespaces — e.g. `__audit__` + `__alert__` can be swept in the same round).
   */
  logSweep?: LogSweepTarget | LogSweepTarget[];
  /** An error from a round (sweepRuns or sweepLog) is reported here — the chain doesn't die, the next round retries. */
  onError?: (err: unknown) => void;
}

export interface RetentionSweepSummary {
  /** Number of runs deleted this round. */
  purgedRuns: number;
  /** Runs this round kept because they wait, and what for (`SweepResult.waitingRuns`), and whether there are more. */
  waitingRuns: WaitingRun[];
  moreWaiting?: true;
  /** Runs past the horizon this round kept because no ending of theirs is recorded (`SweepResult.unfinishedRuns`), and whether there are more. */
  unfinishedRuns: string[];
  moreUnfinished?: true;
  /** The trees of runs this round could not delete, with their size and the reason (`SweepResult.failedTrees`): the next round tries them again. Absent when none. */
  failedTrees?: SweepFailure[];
  moreFailed?: true;
  /** Total number of log entries deleted this round (if logSweep was given). */
  deletedLog: number;
  /** Expired cache entries removed this round (the maintenance pass; the platform's view only, else 0). */
  expiredCache: number;
  /** Batch purges a crash left unfinished, finished this round (their batch ids; the platform's view only). */
  finishedBatchPurges: string[];
}

/**
 * The maintenance pass's batch step: every `purgeBatch` a crash left unfinished (a `purging` row), in every organization
 * the store holds and the root, finished (as calling `purgeBatch` again would). The platform's view only (an unbound
 * port); any bound view does nothing.
 */
async function finishBatchPurges(journal: unknown): Promise<string[]> {
  const s = await scopeOf(journal, 'createRetentionSweeper');
  if (s.at.orgId === undefined) return []; // a bound view: an organization's (or the root's own) is not the platform's
  const orgs = (await s.store.owners.listOrganizations({ via: s.at.via })).map((o) => o.orgId);
  return [...(await s.store.queue.passBatchPurges({ ...s.at, orgs })).finished];
}

export interface RetentionSweeper extends PollLoop {
  /** A single manual sweep round (tests / manual trigger) — can be called without waiting on start(). */
  runOnce(): Promise<RetentionSweepSummary>;
}

/**
 * Opt-in periodic retention sweeper: runs `sweepRuns` (+ `sweepLog` if given) at `intervalMs`
 * intervals. Uses createPollLoop with backoff DISABLED — retention should have a fixed cadence;
 * postponing the next round (backoff growth) just because "nothing was deleted this round" would
 * go against retention's purpose (we don't want a delayed scan of data accumulated after a long
 * quiet period). It does NOT start anything AUTOMATICALLY — no scan happens until the returned
 * object's `start()` is called.
 */
export function createRetentionSweeper(
  journalArg: OperatorJournal,
  opts: RetentionSweeperOptions,
): RetentionSweeper {
  const journal = operatorJournal(journalArg);
  refuseUnknownNames('createRetentionSweeper', opts, RETENTION_SWEEPER_NAMES);
  refuseUnknownNames('createRetentionSweeper: sweep', opts.sweep, SWEEP_RUNS_NAMES);
  assertTombstoneTtl(opts.sweep.tombstoneTtlMs, 'createRetentionSweeper: sweep');
  for (const t of [opts.logSweep ?? []].flat()) refuseUnknownNames('createRetentionSweeper: logSweep', t, LOG_SWEEP_TARGET_NAMES);
  const intervalMs = opts.intervalMs ?? 60 * 60_000;
  const logTargets = opts.logSweep ? (Array.isArray(opts.logSweep) ? opts.logSweep : [opts.logSweep]) : [];

  async function runOnce(): Promise<RetentionSweepSummary> {
    let purgedRuns = 0;
    let waitingRuns: WaitingRun[] = [];
    let moreWaiting = false;
    let unfinishedRuns: string[] = [];
    let moreUnfinished = false;
    let failed: Pick<RetentionSweepSummary, 'failedTrees' | 'moreFailed'> = {};
    let deletedLog = 0;
    try {
      const res = await sweepRuns(journal, opts.sweep);
      purgedRuns = res.purged.length;
      waitingRuns = res.waitingRuns;
      moreWaiting = res.moreWaiting === true;
      unfinishedRuns = res.unfinishedRuns;
      moreUnfinished = res.moreUnfinished === true;
      failed = { ...(res.failedTrees ? { failedTrees: res.failedTrees } : {}), ...(res.moreFailed ? { moreFailed: true } : {}) };
    } catch (err) {
      opts.onError?.(err);
    }
    for (const target of logTargets) {
      try {
        const { ns, ...logOpts } = target;
        const res = await sweepLog(journal as Journal, ns, logOpts);
        deletedLog += res.deleted;
      } catch (err) {
        opts.onError?.(err);
      }
    }
    // THE MAINTENANCE PASS (B11): the store's background steps, each on its own (one failing does not stop the others,
    // its error goes to `onError` as the steps above), on the platform's view only (an organization's view does nothing).
    // A journal with no store behind it (no port) holds no store rows to maintain: the steps are not taken; its other
    // steps report their own refusal above.
    let expiredCache = 0;
    let finishedBatchPurges: string[] = [];
    if (portIfAny(journal) !== undefined) {
      try {
        expiredCache = await sweepExpiredCacheEverywhere(journal, 'createRetentionSweeper');
      } catch (err) {
        opts.onError?.(err);
      }
      try {
        finishedBatchPurges = await finishBatchPurges(journal);
      } catch (err) {
        opts.onError?.(err);
      }
    }
    return { purgedRuns, waitingRuns, ...(moreWaiting ? { moreWaiting: true } : {}), unfinishedRuns, ...(moreUnfinished ? { moreUnfinished: true } : {}), ...failed, deletedLog, expiredCache, finishedBatchPurges };
  }

  const loop = createPollLoop(
    async () => {
      const summary = await runOnce();
      return summary.purgedRuns + summary.deletedLog + summary.expiredCache + summary.finishedBatchPurges.length > 0;
    },
    { pollMs: intervalMs, backoff: false },
  );

  return { runOnce, start: loop.start, stop: loop.stop };
}

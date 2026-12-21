/**
 * ONE erasure for a person: runs, threads, documents, and — through the erasers the background
 * packages hand in — queued jobs, triggers and events.
 *
 * THE SEAM. `@gnldev/durable` cannot import `@gnldev/queue`, `@gnldev/scheduler` or `@gnldev/events`
 * (they depend on it). Two things make one call possible anyway:
 *  - the owner is recorded in ONE shape wherever it is not a run record: in the NAME the engine writes
 *    (`ownedName`, `~o~<org>:<user>:<name>`), so every owned log record in the work store is found by
 *    its id prefix without knowing what a job or an event is (`deleteIdPrefix`, done here);
 *  - everything ELSE a package keeps about an owned record (markers, locks, trigger definitions) is
 *    keyed in that package's own format, so the package that writes it erases it: `jobEraser`,
 *    `triggerEraser`, `eventEraser`, passed in as `erasers`. A copy of those formats in this file had
 *    already drifted (it knew the trigger families but not the fire locks, nor any job marker).
 * Her threads are deleted as every thread is — `purgeThread`, the one plan model.ts makes (its runs,
 * its journal state, its vectors, the store's half, the owner record last) — and what else her id owns
 * by `purgeResource`; whose a thread is, is `threadOwnerOf` — the same question the gate and the
 * listing ask.
 *
 * IT TAKES THE STORAGE, NOT A LIST OF ITS STORES. It used to take `{ journal, work?, vectors?, memory? }`,
 * and a store left off the list was a store left untouched, with a report that read like success:
 * without `memory` a person's AgentMemory threads stayed (the queue README's own example did that),
 * and even with it their working memory (`res:<id>`) stayed. Every store the storage carries is now
 * erased from, or the erasure refuses. What lives OUTSIDE the storage — another package's records in
 * its own format, or a memory kept in some other database — comes in as an eraser.
 */
import { StoreMemoryHandle, StoreWorkHandle } from './store-handles.js';
import { ownedPrefix } from './owned-name.js';
import { eraseThread, purgeResource } from './retention.js';
import { runsInFlight } from './model.js';
import { threadRecordOwner, assertRootOutsideOrganizations } from './storage.js';
import { threadOwnerOf } from './thread-owner.js';
import { withOrg, isOrganizationKey, parseOrganizationKey, ORG_KEY_PREFIX } from './organization.js';
import { orgVectorDelete, orgStorageScopeOf, withOrgStorage } from './org-storage.js';
import { toJournal, isStorage, workingMemoryScope, legacyWorkingMemoryScope, MEMORY_PARTITION } from './storage.js';
import type { Memory } from './memory.js';
import { listRunsWhere } from './journal.js';
import type { Journal } from './journal.js';
import type { MemoryStore, Storage } from './storage.js';
import { assertRecordedAttached, attachedEraser, attachedVectorStores, onAttached } from './attached-vectors.js';
import { refuseUnknownNames } from '@gnldev/options';
import { memoryScopeOf, scopeOf } from './store-scope.js';
import { ERASE_SUBJECT_NAMES, FIND_ERASURES_NAMES, SUBJECT_RUNS_NAMES } from './option-names.js';
import type { ErasureReceipt } from './store/erasure/types.js';
export { assertRootWorkForErasure } from './contract/erase.js';


/**
 * One package's share of an erasure (`jobEraser`, `triggerEraser`, `eventEraser`), or a store outside the
 * storage: a PERSON's (`erase`, from `eraseSubject`), and an ORGANIZATION's (`eraseOrganization`, from
 * `purgeOrganization`) — the organization's own records and every member's, all under
 * `ownedPrefix({ orgId })`.
 */
export interface SubjectEraser {
  name: string;
  erase(owner: { resourceId: string; orgId?: string }): Promise<number>;
  /**
   * Everything this eraser holds of an organization and its members. Optional, and `purgeOrganization`
   * refuses, deleting nothing, an eraser without it: what it keeps of the organization would stay. One
   * that keeps nothing per organization says so with `eraseOrganization: async () => 0`.
   */
  eraseOrganization?(orgId: string): Promise<number>;
}

export interface EraseOptions {
  /** The person's organization. Their runs, threads, working memory and documents in THAT organization go; the same id elsewhere is somebody else. */
  orgId?: string;
  /** The background packages' erasers — `jobEraser(storage)`, `triggerEraser(journal)`, `eventEraser(work)` — and any store the storage does not hold. */
  erasers?: SubjectEraser[];
  /**
   * The storage the agents' memory was built over, when it is not `storage` — `createGnl({ storage,
   * memory: memoryPreset(otherStorage) })`. Its threads, working memory, observational-memory records
   * and documents are erased by the same rules as `storage`'s: the ROOT storage again, with `orgId`
   * naming the organization. Nothing in `storage` says a memory lives elsewhere, so the erasure cannot
   * find it by itself; what it can see is a thread whose owner record names this person and whose
   * messages it found nowhere, and it lists those in `unreachedThreads`.
   */
  memory?: Storage;
  /**
   * Also delete the cross-run (args-mode, `idempotencyWindow: 'cross-run'`) tool-call records this person owns, with
   * their late reports, and blank their copies in other runs. Default `false`: such a record belongs to the window, not
   * to a run or a thread, so the erasure leaves it (as 0.18 did). A record still running or in doubt is kept either way
   * and counted in `keptCrossRunCalls`.
   */
  deleteCrossRunCalls?: boolean;
}

export interface EraseReport {
  /** Rows deleted from the tables that hold what the run journal held (one record of 0.18 may be several rows: a run's row and its details, a step and its late report). */
  journalRows: number;
  /** The person's jobs and events deleted. */
  workRecords: number;
  /** Threads purged whole, with their messages, observations and working memory (a store-kept memory's, the built-in basic memory's among them). Only threads a store actually held. */
  memoryThreads: number;
  /** Working-memory records removed: the person's own (`workingMemoryScope.resource`, and the 0.6 key `res:<id>`). */
  workingMemory: number;
  /**
   * Threads this person owns (their owner record says so) whose messages were in no store this erasure
   * reached. Most often a memory kept in another storage: pass it as `memory`. Not empty means the
   * erasure did NOT reach everything, whatever the other counts say.
   *
   * Also lists, for an erasure outside organizations, this person's threads under an `org:` id in a
   * memory store kept outside the store (a `MemoryStore` port) that are not certainly the root's
   * (`rootOnly: false`): they may be an organization's, so they are not deleted here. The certain ones
   * are erased like any other thread. A root row of the store's own under such an id is the root's (the store keeps
   * organizations apart by `org_id`) and is erased with her other threads, never listed here.
   */
  unreachedThreads: string[];
  /** What each eraser removed, by its name. */
  byEraser: Record<string, number>;
  /** Set only with `deleteCrossRunCalls`: her cross-run tool-call records kept because still running or in doubt. */
  keptCrossRunCalls?: number;
  /** The id of the erasure's receipt (`gnl erasures find <id>` prints it); a line written about the erasure names this, never the person. */
  erasureId?: string;
}

/** The memory store answering "whose thread", the one question `threadOwnerOf` asks a memory. */
const ownerAsker = (store: MemoryStore): Memory =>
  ({ getThreadResource: async (id: string) => threadRecordOwner(await store.getThread(id)) }) as unknown as Memory;

/** Does this store hold anything of the thread — its record, a message, or its working memory? */
async function holdsThread(store: MemoryStore, threadId: string): Promise<boolean> {
  // A bundled store's memory handle is the store's rows, where the run's admission writes the thread's owner row
  // whatever memory keeps its messages: the store-kept rule (journalHoldsThread) decides, so a thread whose messages
  // live in another storage is reported unreached, not counted as erased here.
  if (store instanceof StoreMemoryHandle) return journalHoldsThread(store as unknown as Journal, threadId);
  if ((await store.getThread(threadId)) !== undefined) return true;
  if ((await store.getMessages(threadId, { limit: 1 })).items.length > 0) return true;
  const legacy = legacyWorkingMemoryScope.thread(threadId);
  return (await store.getWorkingMemory(workingMemoryScope.thread(threadId))) !== undefined
    || (legacy !== undefined && (await store.getWorkingMemory(legacy)) !== undefined);
}

/** Is the thread a store-kept memory's (`AgentMemory`, `BasicMemory`, `SemanticMemory`): its record, messages or working memory in the store? */
async function journalHoldsThread(runs: Journal, threadId: string): Promise<boolean> {
  // Their record, messages and working memory are the store's `threads`, `messages` and `working_memory` (B5-S3, B12);
  // purgeThread erases them with the thread. No journal record of the thread is read (0.18's `mem:<thread>:working` is
  // carried by `gnl upgrade`).
  const s = await memoryScopeOf(runs, 'eraseSubject');
  if ((await s.store.memory.getWorkingMemory({ ...s.at, key: workingMemoryScope.thread(threadId) })) !== undefined) return true;
  if ((await s.store.memory.getMessagesPage({ ...s.at, threadId, limit: 1 })).items.length > 0) return true;
  if ((await s.store.memory.getThread({ ...s.at, threadId })) === undefined) return false;
  // A `threads` row alone is not the thread's memory: the run's admission writes it (the thread's owner record) whatever
  // memory the agent keeps its messages in. A row with no messages is a store-kept memory's thread only when no run was
  // run on it (created by the memory itself, still empty); a thread runs were run on whose messages are not here kept
  // them in another storage (`createGnl({ storage, memory: memoryPreset(other) })`) — or nowhere — and is not this
  // store's to count as erased.
  return (await s.store.reads.listAllRuns({ ...s.at, threadId })).length === 0;
}

/** Every thread the store lists for this person. Outside organizations, an organization's thread (`org:<id>:…`) is a namesake's. */
async function listedThreads(store: MemoryStore, resourceId: string, outsideOrganizations: boolean): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listThreads({ resourceId, limit: 500, ...(cursor !== undefined ? { cursor } : {}) });
    for (const t of page.items) if (!(outsideOrganizations && isOrganizationKey(t.id))) out.push(t.id);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return out;
}

/** A thread in a ROOT memory store whose id is in the organizations' reserved space (see `reservedThreadVerdict`). */
export interface ReservedRootThread {
  id: string;
  resourceId: string;
  /**
   * `true`: certainly the root's (`reservedThreadVerdict`) — no organization's view can produce this id
   * (`org:123`, `org::x`), or the root journal holds an owner record the root itself wrote. `false`:
   * shaped like an organization's thread (`org:acme:support`) and nothing says whose it is — it may be
   * that organization's own (0.9 registered no organization, a memory-only thread leaves no record, and
   * 0.9's gate BACKFILLED a root record from the store's resourceId even for a refused root request),
   * so it is not guessed; it is decided by hand.
   */
  rootOnly: boolean;
}

/** Whose a reserved-space thread is, as far as the journal can tell. */
type ReservedVerdict = 'organization' | 'root' | 'undecided';

/**
 * THE question for a thread in a root memory store under an `org:` id: is it certainly the ROOT's? Asked
 * by the root `eraseSubject` (the upgrade from 0.18 asks the same question, `placeOfThread`).
 *
 *  1. The ORGANIZATION's own `threads` row under the id decides first: its own.
 *  2. Certainly the root's: an id no organization's view can produce (`org:123`, `org::x`).
 *  3. Anything else: undecided. Never guessed in either direction. The journal's owner records (0.18's
 *     `thread:<t>:owner`, a root one written by the root itself or backfilled by 0.9's gate) are no longer read:
 *     `gnl upgrade` carried them into the store's `threads` rows, and the root scope cannot name an `org:` id there.
 */
async function reservedThreadVerdict(runs: Journal, threadId: string): Promise<ReservedVerdict> {
  const shaped = parseOrganizationKey(threadId);
  if (shaped === undefined) return 'root';
  // The organization's own `threads` row (the store keeps organizations apart by `org_id`): a thread written through
  // its view — by its runs, its memory or its port — is its own, and a root erasure never names it.
  {
    const s = await memoryScopeOf(withOrg(runs, shaped.orgId), 'eraseSubject');
    if ((await s.store.memory.threadOwnership({ ...s.at, threadId: shaped.rest })).exists) return 'organization';
  }
  return 'undecided';
}

/** The reserved-space threads one memory store holds that are not an organization's, by `reservedThreadVerdict` over `runs`. */
async function reservedThreadsIn(store: MemoryStore, runs: Journal, resourceId?: string): Promise<ReservedRootThread[]> {
  const out: ReservedRootThread[] = [];
  const bundled = store instanceof StoreMemoryHandle;
  let cursor: string | undefined;
  do {
    // The whole reserved space: a code-only partition no organization's view uses.
    const page = await store.listThreads({
      ...(resourceId !== undefined ? { resourceId } : {}),
      limit: 500, ...(cursor !== undefined ? { cursor } : {}), [MEMORY_PARTITION]: ORG_KEY_PREFIX,
    });
    for (const t of page.items) {
      if (!isOrganizationKey(t.id)) continue; // a store that ignores the partition lists the root's too
      if (resourceId !== undefined && t.resourceId !== resourceId) continue; // …or ignores the filter
      const verdict = await reservedThreadVerdict(runs, t.id);
      // A bundled store's own row is the root's whatever its id looks like: the store keeps organizations apart by
      // `org_id`, so no organization reads or owns it (U2: it is deleted, so it is never reported unreached).
      if (verdict !== 'organization') out.push({ id: t.id, resourceId: t.resourceId, rootOnly: verdict === 'root' || bundled });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A storage handed in as `memory`: the root one, with a memory store; `storage` itself counts once. */
function memoryHome(storage: Storage, memory: Storage | undefined): Storage | undefined {
  if (memory === undefined || memory === storage) return undefined;
  if (!isStorage(memory) || !memory.memory) {
    throw new TypeError('@gnldev/durable: eraseSubject\'s `memory` is the storage your memory was built over (`eraseSubject(storage, id, { memory: otherStorage })`), and it needs a memory store');
  }
  const scoped = orgStorageScopeOf(memory);
  if (scoped !== undefined) {
    throw new Error(
      `@gnldev/durable: eraseSubject's \`memory\` is organization '${scoped}''s storage. Pass the root storage the memory ` +
        'was built over, and name the organization with `{ orgId }`.',
    );
  }
  return memory;
}

/**
 * "erase a person" on the journal's store, whole (plan A13): her triggers, jobs, batches, runs, person-keyed rows, side
 * rows, answers, suggestions, threads and events, the erasers outside the store, her audit lines anonymised, and the
 * receipt last. The package erasers handed in (`jobEraser`, `triggerEraser`, `eventEraser`, a developer's) run inside
 * it, after the store's own steps and before the receipt.
 */
async function eraseOnStore(runs: Journal, subjectId: string, orgId: string | undefined, erasers: readonly SubjectEraser[], deleteCrossRunCalls: boolean | undefined) {
  const s = await scopeOf(runs, 'eraseSubject');
  const owner = { resourceId: subjectId, ...(orgId !== undefined ? { orgId } : {}) };
  return s.store.erasure.eraseSubject({
    ...s.at, subjectId,
    ...(deleteCrossRunCalls !== undefined ? { deleteCrossRunCalls } : {}),
    erasers: erasers.map((e) => ({ name: e.name, erase: () => e.erase(owner) })),
  });
}

/** One of a person's runs, as `subjectRuns` sees it. */
export interface SubjectRun {
  runId: string;
  threadId?: string;
  /**
   * The run may still write (model.ts `runsInFlight`): its outcome is the write-ahead `running` with no
   * question open (a run's own LAST write turns it terminal), or a model step or tool call of it is
   * claimed `running` right now (the step a canceled run is still inside) — under the run, or under an
   * idempotency window it points at. A run parked on a person is not: it writes nothing until answered,
   * and that answer meets the erasure's fence. A run whose
   * worker died stays `running` until someone purges or cancels it. A canceled worker that holds no
   * claim (inside a call answered by a record) is not listed; it meets the fence the erasure leaves and
   * writes nothing more (erasure-fence.ts).
   */
  inFlight: boolean;
}


/**
 * A person's runs in a storage, and which of them may still write — what an erasure must wait for.
 *
 * `eraseSubject` deletes what is there when it runs. A turn in flight at that moment writes its answer,
 * the thread's messages and its outcome AFTER the erasure, under ids the erasure just took the owner
 * records of (measured: `DELETE /users/:id` in Studio during a running turn answered `complete: true`,
 * and the turn's secret sat in `mem:<thread>:messages` afterwards, owned by nobody). Revoke the person
 * first, so no new turn starts; ask this until nothing is `inFlight`, cancelling what should not finish
 * (`cancelAgentRun`), then erase — and ask again afterwards: a run listed then was started by a request
 * that had authenticated before the revoke. Same scope rules as `eraseSubject`.
 */
export async function subjectRuns(storage: Storage, resourceId: string, opts: { orgId?: string } = {}): Promise<SubjectRun[]> {
  refuseUnknownNames('subjectRuns', opts, SUBJECT_RUNS_NAMES);
  if (typeof resourceId !== 'string' || resourceId === '') throw new TypeError('@gnldev/durable: subjectRuns needs the id of the person');
  if (orgStorageScopeOf(storage) !== undefined) {
    throw new Error('@gnldev/durable: subjectRuns takes the root storage; name the organization with `{ orgId }`, as for eraseSubject');
  }
  const journal = toJournal(storage.runs);
  const outside = opts.orgId === undefined;
  const runs = outside ? journal : withOrg(journal, opts.orgId!);
  // By person: on Sqlite and Postgres the person's placed runs plus every run not placed yet, by index
  // (`keysetRunPage`); elsewhere the listing's own filter over every run.
  const mine = await listRunsWhere(runs, { resourceId });
  if (mine === undefined) throw new Error('@gnldev/durable: subjectRuns needs a journal that lists runs by owner (listRunsPaged)');
  const theirs = mine.filter((r) => !(outside && isOrganizationKey(r.runId)));
  // The engine's one rule for "may still write" (model.ts `runsInFlight`): a run parked on a person is not.
  const inFlight = new Set(await runsInFlight(runs, theirs));
  return theirs.map((r) => ({ runId: r.runId, ...(r.threadId ? { threadId: r.threadId } : {}), inFlight: inFlight.has(r.runId) }));
}

/**
 * Erase one person from a storage: runs, threads (journal- and memory-store-kept, with their
 * observational-memory records and vectors), working memory (0.7 and 0.6 keys), documents, and owned
 * jobs and events; plus what the erasers hand in, and a memory kept in another storage (`memory`). Ends with the
 * store's erasure of the person (her audit lines anonymised, a receipt of the erasure written; `gnl erasures find`).
 * `storage` is the ROOT storage; `orgId` names the person's organization; `deleteCrossRunCalls` also takes her
 * cross-run tool-call records.
 *
 * The report counts what was deleted, never what was looked for: a thread whose owner record names
 * this person but that no store held is not counted — it is listed in `unreachedThreads`.
 *
 * Refuses, before deleting anything, a storage whose journal cannot `deletePrefix`, or whose vector store cannot delete (or, without an organization, cannot
 * confine the delete to documents outside organizations) — and the same of the `memory` storage.
 */
export async function eraseSubject(storage: Storage, resourceId: string, opts: EraseOptions = {}): Promise<EraseReport> {
  refuseUnknownNames('eraseSubject', opts, ERASE_SUBJECT_NAMES);
  if (typeof resourceId !== 'string' || resourceId === '') throw new TypeError('@gnldev/durable: eraseSubject needs the id of the person to erase');
  if (!isStorage(storage)) {
    throw new TypeError('@gnldev/durable: eraseSubject takes the storage itself (`eraseSubject(storage, id, { orgId, erasers })`), so no store it holds is left out');
  }
  const scoped = orgStorageScopeOf(storage);
  if (scoped !== undefined) {
    throw new Error(
      `@gnldev/durable: eraseSubject was handed organization '${scoped}''s storage. Jobs and events live in the root work log, ` +
        'so this view cannot reach them. Pass the root storage and name the organization with `{ orgId }`.',
    );
  }
  // NOT A SNAPSHOT: a run of this person in flight while this runs may write after it returns — what it
  // writes it takes back on meeting the fence each run deletion leaves (its own run, the turn it
  // appended to its thread — erasure-fence.ts). See `subjectRuns` for the order that keeps a turn from
  // starting at all (revoke, wait or cancel, erase, check again).
  const home = memoryHome(storage, opts.memory);
  const journal = toJournal(storage.runs);
  const homeJournal = home ? toJournal(home.runs) : undefined;
  // Her jobs and events are the store's rows, erased by the store's erasure below (the work handle's own deletes are
  // not called: the store's `jobs` and `events` rows are where they are kept).
  const erasers = opts.erasers ?? [];
  for (const [n, e] of erasers.entries()) {
    if (!e || typeof e.name !== 'string' || typeof e.erase !== 'function') throw new TypeError(`@gnldev/durable: eraseSubject's erasers[${n}] must be { name, erase(owner) }`);
  }
  const outside = opts.orgId === undefined;
  // The external vector stores attached to the storage, or to the `memory` storage (attachVectorStore).
  const attached = attachedVectorStores(storage, home);
  // A store recorded as attached but not attached in this process: refused here, before anything goes.
  await assertRecordedAttached({ subjectId: resourceId, ...(outside ? {} : { orgId: opts.orgId! }) }, storage, home);
  // The memory storage's documents are erased too (observational-memory vectors live there when
  // `omVectors.store` is its vector store) — unless they are the same store.
  const homeVectors = home?.vectors && home.vectors !== storage.vectors ? home.vectors : undefined;
  for (const [v, what] of [[storage.vectors, 'vector store'], [homeVectors, '`memory` storage\'s vector store']] as const) {
    if (!v) continue;
    if (typeof v.delete !== 'function') {
      throw new Error(`@gnldev/durable: eraseSubject was given a ${what} that cannot delete, so this person's documents cannot be erased`);
    }
    // Without an organization, the documents half says "outside every organization" — asked here,
    // before anything goes, so a store that cannot honour it leaves this person entirely in place.
    if (outside) assertRootOutsideOrganizations(v, '@gnldev/durable: eraseSubject');
  }
  // A person in an organization: their runs, threads and working memory live in that organization's
  // partition, and the same id in another organization is somebody else.
  const runs = outside ? journal : withOrg(journal, opts.orgId!);
  const view = (s: Storage): Storage => (outside ? s : withOrgStorage(s, opts.orgId!));
  // …and their documents in that organization's namespace, the one withOrgStorage writes them under.
  const docs = (v: Storage['vectors']) => v && (outside ? v : orgVectorDelete(v, opts.orgId!));
  const vectors = docs(storage.vectors);
  // Every memory store this erasure reaches, each with the journal its memory keeps observational
  // memory in: `storage`'s own, and the `memory` storage's.
  const stores: Array<{ store: MemoryStore; runs: Journal }> = [];
  if (storage.memory) stores.push({ store: view(storage).memory!, runs });
  if (home) stores.push({ store: view(home).memory!, runs: outside ? homeJournal! : withOrg(homeJournal!, opts.orgId!) });
  const asker = stores[0] ? ownerAsker(stores[0].store) : undefined;

  // Threads first, while their owner rows still exist: the ones this person owns, by the ONE question. The store's
  // `threads` rows name them (the "my threads" index); each is checked below with threadOwnerOf either way: the listing
  // names candidates, the row decides. The journal's owner records (0.18's `thread:<t>:owner`) are not listed: `gnl
  // upgrade` carried them into the store.
  const ownedByRecord = new Set<string>();
  // The person's threads whose record is the store's `threads` row (a store-kept memory: `AgentMemory`, `BasicMemory`):
  // each is erased below as a thread is — its runs, its state and its observation vectors, an anonymous-era one included
  // — not only by the store's own erasure of her rows, which cannot reach a developer's vector store.
  // Counted as a memory store's threads (`memoryThreads`), as 0.18 counted them in its memory store; her own working
  // memory there too (`workingMemory`).
  {
    const s = await memoryScopeOf(runs, 'eraseSubject');
    for (const t of await s.store.memory.listThreads({ ...s.at, resourceId })) ownedByRecord.add(t.id);
  }
  // Outside organizations, a thread under an `org:` id is the root's to erase only when it is CERTAINLY
  // the root's (`reservedThreadVerdict`); an organization's goes with that organization's erasure, and
  // an undecided one is reported, not deleted. Asked before `threadOwnerOf`, which would backfill.
  const verdicts = new Map<string, ReservedVerdict>();
  const verdictOf = async (t: string) => {
    let v = verdicts.get(t);
    if (v === undefined) verdicts.set(t, (v = await reservedThreadVerdict(runs, t)));
    return v;
  };
  const reserved: ReservedRootThread[] = [];
  const deleted: Array<{ thread: string; store: MemoryStore; runs: Journal; counted: boolean }> = [];
  const reached = new Set<string>();
  let workingMemory = 0;
  for (const { store, runs: memRuns } of stores) {
    // This person's threads in the reserved space of this store; the certain ones are erased here.
    const mine = outside ? await reservedThreadsIn(store, runs, resourceId) : [];
    reserved.push(...mine);
    const rootHere = new Set(mine.filter((t) => t.rootOnly).map((t) => t.id));
    const candidates = new Set<string>([
      ...(await listedThreads(store, resourceId, outside)), ...ownedByRecord, ...rootHere,
    ]);
    for (const t of candidates) {
      if (outside && isOrganizationKey(t) && !rootHere.has(t) && (await verdictOf(t)) !== 'root') continue;
      if ((await threadOwnerOf(runs, ownerAsker(store), t)).owner !== resourceId) continue;
      // Counted only when the store held it: a thread found by its owner record may live elsewhere. A bundled store's
      // handle whose `threads` row is all it holds of the thread (the owner row a run's admission writes) is still
      // deleted here, so it is reached (not in `unreachedThreads`), only not counted as a memory thread.
      const held = await holdsThread(store, t);
      if (!held && !(store instanceof StoreMemoryHandle && (await store.getThread(t)) !== undefined)) continue;
      deleted.push({ thread: t, store, runs: memRuns, counted: held });
      reached.add(t);
    }
    // A bundled store's memory handle is the store's rows (store-handles.ts): the store's own delete below reaches them, once.
    if (!(store instanceof StoreMemoryHandle)) {
      for (const key of [workingMemoryScope.resource(resourceId), legacyWorkingMemoryScope.resource(resourceId)]) {
        if (await store.deleteWorkingMemory(key)) workingMemory++;
      }
    }
  }
  // Her own working memory in the store's `working_memory` — this store's, and the `memory` storage's store's.
  for (const j of new Set(stores.map((x) => x.runs).concat(runs))) {
    const s = await memoryScopeOf(j, 'eraseSubject');
    if (await s.store.memory.deleteWorkingMemory({ ...s.at, key: workingMemoryScope.resource(resourceId) })) workingMemory++;
  }
  // Threads the record gives this person and no memory store held: kept in the journal (BasicMemory),
  // or somewhere this erasure was not shown. Asked before `purgeResource` removes the owner records.
  const unreachedThreads: string[] = [];
  const journalKept: string[] = [];
  const journalSide: string[] = [];
  // Threads whose memory the `memory` storage's store keeps (its `threads` and `messages`): erased there and here.
  const homeRuns = home ? stores[stores.length - 1]!.runs : undefined;
  const homeKept: string[] = [];
  if (homeRuns) {
    // The `memory` storage's own owner rows name her threads too: a thread this store holds no record of is found there.
    const s = await memoryScopeOf(homeRuns, 'eraseSubject');
    for (const t of await s.store.memory.listThreads({ ...s.at, resourceId })) {
      if (!(outside && isOrganizationKey(t.id))) ownedByRecord.add(t.id);
    }
  }
  for (const t of ownedByRecord) {
    if (reached.has(t)) continue;
    if (outside && isOrganizationKey(t)) {
      const v = await verdictOf(t);
      if (v === 'organization') continue; // the organization's: its own erasure (`{ orgId }`) reaches it
      if (v === 'undecided') {
        // Nothing says whose it is; it is neither deleted nor guessed — named (a listing named this person).
        unreachedThreads.push(t);
        continue;
      }
    }
    const ownerHere = (await threadOwnerOf(runs, asker, t)).owner;
    // Kept by the `memory` storage's store: erased there, with what this store keeps of it. Hers when that store's row
    // names her, or names nobody (a memory's own append opens its row unowned) and this store's record names her.
    if (homeRuns && (await journalHoldsThread(homeRuns, t))) {
      const there = (await threadOwnerOf(homeRuns, undefined, t)).owner;
      if (there === resourceId || (there === undefined && ownerHere === resourceId)) {
        homeKept.push(t);
        continue;
      }
    }
    if (ownerHere !== resourceId) continue;
    // A journal-kept thread (BasicMemory, SemanticMemory) is erased here, by its owner record: it used
    // to be reached only through a run of this person, so a thread with none kept every message and
    // the report named nothing.
    if (await journalHoldsThread(runs, t)) journalKept.push(t);
    else {
      // Its messages are in no store this erasure reached — reported — but what of it lives in THIS
      // journal is hers and goes (its runs, its state, its owner record): a thread whose memory-store
      // half an earlier, killed attempt already deleted is exactly this, and without this its owner
      // record, naming her, outlived every retry.
      unreachedThreads.push(t);
      journalSide.push(t);
    }
  }
  // Threads 0.9 let the root create under an `org:` id: the certain ones were erased above; every other
  // one of the person's in that space is reported — undecided, so this erasure did not take it (if it is
  // an organization's, that organization's erasure, `{ orgId }`, does).
  for (const t of reserved) if (!reached.has(t.id)) unreachedThreads.push(t.id);
  let journalRows = 0;
  // Her threads, each deleted as a thread is (model.ts, `purgeThread`): its runs, its journal state, its
  // observation vectors, the memory store's half, and its owner record LAST — so an erasure killed
  // half-way leaves each thread still hers, found again by its record when the request is retried. In
  // the `memory` storage's journal too, where that memory kept its observation records. Not refused for
  // a run in flight, nor by a run a job, a fire or a batch item holds (`eraseThread`: the thread's runs go as an
  // erasure's, ending their owners): an erasure takes what is there (`subjectRuns` is the order that stops a turn first).
  // Observation vectors go by thread: one indexed while the thread was anonymous has no owner label,
  // and the owner delete below does not see it.
  // A vector store attached to the storage (attachVectorStore) is one of them too: 0.18 erased it as the storage's
  // `vectors`, observation vectors by thread included.
  const threadVectors = vectors || homeVectors || attached.length
    ? {
      delete: async (where: Parameters<NonNullable<NonNullable<Storage['vectors']>['delete']>>[0]) => {
        let n = 0;
        const at = { ...where, ...(outside ? { outsideOrganizations: true } : {}) };
        for (const v of [vectors, homeVectors && docs(homeVectors)]) if (v) n += await v.delete!(at);
        for (const a of attached) n += await onAttached(a, { subjectId: resourceId, ...(outside ? {} : { orgId: opts.orgId! }) }, () => (outside ? a.store : orgVectorDelete(a.store, opts.orgId!)).delete!(at));
        return n;
      },
    }
    : undefined;
  const inThread = { ...(threadVectors ? { vectors: threadVectors } : {}) } as const;
  for (const { thread, store, runs: memRuns } of deleted) {
    if (memRuns !== runs) journalRows += await eraseThread(memRuns, thread);
    journalRows += await eraseThread(runs, thread, { ...inThread, memory: store });
  }
  // A journal-kept thread (BasicMemory, SemanticMemory) is the journal alone.
  for (const t of [...journalKept, ...journalSide]) journalRows += await eraseThread(runs, t, inThread);
  // A thread the `memory` storage's store keeps: its half there (messages, observations, working memory, its row), then
  // this store's (her runs on it, its owner row).
  for (const t of homeKept) {
    journalRows += await eraseThread(homeRuns!, t);
    journalRows += await eraseThread(runs, t, inThread);
  }
  // Then what is hers beside her threads: the families her id names, her documents, her runs on no
  // thread of hers, the threads only a retention trace still names.
  journalRows += await purgeResource(runs, resourceId, {
    ...(vectors ? { vectors } : {}),
    ...(asker ? { memory: asker } : {}),
    ...(outside ? { outsideOrganizations: true } : {}),
  });
  if (homeVectors) journalRows += await docs(homeVectors)!.delete!({ owner: resourceId, ...(outside ? { outsideOrganizations: true } : {}) });
  // THE STORE'S ERASURE of the person LAST ("erase a person", plan A13): `purgeResource` above took what the store finds
  // of hers that the journal also keeps records of (her threads, her runs, her own-scope side rows); this takes the rest
  // of her rows by the store's own relations (her triggers, jobs and events, her rows in shared scopes blanked, her
  // person records, her answers' personal columns, her suggestions), runs the erasers handed in, anonymises her audit
  // lines and leaves the receipt. Killed half-way, the next call finds her `erasing` and finishes.
  // The attached vector stores' erasers run there too, after the handed-in ones: a store that fails stops the erasure,
  // named (`VectorStoreErasureError`), before the receipt, and a second call finishes it.
  const onStore = await eraseOnStore(runs, resourceId, opts.orgId, [...erasers, ...attached.map(attachedEraser)], opts.deleteCrossRunCalls);
  journalRows += onStore.journalRows;
  // Her owned records in the root work log (`ownedPrefix`: the ids a background package writes under her name), on a
  // bundled store's work handle (the store's `work_log` rows); `storage.work` of each storage this erasure reaches.
  let ownedWork = 0;
  for (const w of new Set([storage.work, home?.work])) {
    if (w instanceof StoreWorkHandle) ownedWork += await w.deleteIdPrefix(ownedPrefix({ ...(opts.orgId !== undefined ? { orgId: opts.orgId } : {}), resourceId }));
  }
  workingMemory += onStore.workingMemory;
  // A thread kept by the store's memory (the built-in basic memory's among them) counts as a memory thread (CHANGELOG I15).
  const memoryThreads = deleted.filter((x) => x.counted).length + journalKept.length + homeKept.length + onStore.memoryThreads;
  return {
    journalRows, workRecords: onStore.workRecords + ownedWork, memoryThreads, workingMemory,
    unreachedThreads: [...new Set([...unreachedThreads, ...onStore.unreachedThreads])].sort(), byEraser: onStore.byEraser,
    ...(onStore.keptCrossRunCalls !== undefined ? { keptCrossRunCalls: onStore.keptCrossRunCalls } : {}),
    erasureId: onStore.erasureId,
  };
}

export type { ErasureReceipt };

/**
 * "Was this person erased?" (`gnl erasures find <id> [--org <org>]`): the receipts of the erasures of `subjectId` in the
 * organization (`orgId`; absent or `''`: the root, a person with no organization), found by the keyed digest of the id
 * under every key this process knows. A receipt holds who asked, when, and the counts, never the person's id. In an
 * organization that adopted the root's rows, the root's receipts of the id too. `journal`: the ROOT journal of a store
 * (`toJournal(storage)`), or the storage itself.
 */
export async function findErasures(journal: unknown, subjectId: string, opts: { orgId?: string } = {}): Promise<ErasureReceipt[]> {
  refuseUnknownNames('findErasures', opts, FIND_ERASURES_NAMES);
  if (typeof subjectId !== 'string' || subjectId === '') throw new TypeError('@gnldev/durable: findErasures needs the id of the person');
  const s = await scopeOf(isStorage(journal) ? toJournal(journal.runs) : journal, 'findErasures');
  // Through the root's port the organization is named (the root `''` when none); an organization's view is its own.
  const orgId = opts.orgId ?? s.at.orgId;
  return s.store.erasure.findErasures({ via: s.at.via, ...(orgId !== undefined ? { orgId } : {}), subjectId });
}

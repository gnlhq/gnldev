// WHETHER THE PROCESS THAT HOLDS SOMETHING IS ALIVE — asked of the operating system or the database
// session, never of a clock.
//
// A claim used to be judged live by its age: a 'running' stamp older than its TTL read as a crashed
// attempt and was taken over. Age cannot tell a dead process from a frozen one. A process stopped by
// the scheduler, a GC pause, a VM migration, a laptop lid (or a real `SIGSTOP`) stops renewing, its
// stamp ages past the TTL, and another process takes the call over while the first still holds the
// effect in its hands (release audit E6: the lease's residual). The process comes back and finishes
// the effect: two executions.
//
// The fix is to ask something that does not age: a lock the process holds for as long as it EXISTS.
// The lock goes away when the process does — the kernel closes its file descriptors, the database
// closes its session — and not one moment earlier, however long the process is frozen:
//
//   · Postgres: one session-level advisory lock per process, on a dedicated connection (not the pool).
//     Another process asks `pg_locks` whether it is granted. A frozen process's kernel still answers
//     TCP keepalives, so its session — and its lock — stay. NOT through a transaction-mode pooler
//     (pgbouncer `pool_mode=transaction`): a session lock there belongs to whichever client the server
//     connection is lent to next. Such a connection is refused at open (`refuseSharedBackend`); give
//     this connection a direct (or session-mode) URL.
//   · Sqlite: one exclusive transaction per process on its own lock file (POSIX advisory lock).
//     Another process tries `BEGIN EXCLUSIVE` with no busy wait: SQLITE_BUSY means alive. The lock is
//     released by the kernel when the process exits, however it exits. One host by nature.
//   · In memory: a single process by nature; ids registered here are alive until closed.
//
// Every holder stamp written while a liveness is installed carries the process id (`proc`). A reader
// whose store can answer for that id judges the stamp by the answer, and by its age only otherwise.
//
// What this does NOT decide: a process that is alive and has stopped making progress (a deadlock, an
// infinite loop) keeps what it holds until it is killed. That is deliberate — such a process may be
// one instruction away from the effect — and it is surfaced (`pending`), not taken over.
import type { RunHolders } from './store/cancel/types.js';
import { randomUUID, createHash } from 'node:crypto';
import type { FailedStep } from './store/steps/types.js';
import { outsideBody } from './body-scope.js';
import { holderIsLive } from './liveness.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { requireNodeSqlite } from './node-sqlite.js';
import { requireOptionalPeer } from './optional-peer.js';
import { mkdirSync, rmSync, existsSync, realpathSync, statSync, openSync, closeSync } from 'node:fs';
import { join, resolve as resolvePath, dirname, basename } from 'node:path';
import { refuseUnknownNames } from '@gnldev/options';
import { POSTGRES_LIVENESS_NAMES } from './option-names.js';
import { isProcessLocal } from './contract/liveness.js';
import type { ProcessLiveness } from './contract/liveness.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { runsHandleOf, storeIdentityOf } from './bundled-store.js';
import { isStoreUpgradeRefusal } from './own-store-format.js';
import { displayMillis } from './store/time.js';
export { PROCESS_LOCAL, isProcessLocal } from './contract/liveness.js';
export type { ProcessLiveness } from './contract/liveness.js';


let installed: ProcessLiveness | undefined;
let draining = false;

/**
 * Installs this process's liveness for the stores that have none of their own (see `bindLiveness`):
 * from here on a claim, marker or execution record this process writes into such a store carries its
 * id, and a reader judges such stamps by it.
 */
export function installProcessLiveness(l: ProcessLiveness | undefined): void {
  installed = l;
}

/** The installed liveness, if any. */
export function processLiveness(): ProcessLiveness | undefined {
  return installed;
}

// ── One liveness per store ──────────────────────────────────────────────────────────────────────────
//
// A liveness answers for ONE database: Postgres scopes advisory locks to the session's database
// (pg_locks.database), and a Sqlite lock file sits beside one database file. A process that writes to
// two databases (a database per tenant) is alive in each only through a lock IN that database. It used
// to have one liveness, made from the first store it opened and installed for the process: a claim it
// wrote into the second database named an id with no lock there, and that database's other processes
// read a live holder as dead and ran the body beside it (one-process-two-databases.test.ts). So the
// rule: a stamp written into a store carries the id of THAT store's liveness, and a stamp read from a
// store is judged by that store's liveness. The installed one stands in only for a store with none.

const bound = new WeakMap<object, ProcessLiveness>();

/**
 * The store a journal belongs to, ONE object for one store whatever handle a caller holds (bundled-store.ts `storeIdentityOf`):
 * what this process holds, stamps and answers for is kept by it. Kept by the handle, a run started through `storage.runs` was not
 * found by a sweep that asked through a view of it, and was deleted while it executed. An object with no port: the root under
 * an organization's view, the source under a wrapper. @internal
 */
export function storeOf(journal: unknown): object | undefined {
  const own = storeIdentityOf(journal);
  if (own) return own;
  const source = sourceOf(journal);
  return storeIdentityOf(source) ?? source;
}

/** The object under a journal's views and wrappers, by the marks they carry. */
function sourceOf(journal: unknown): object | undefined {
  let cur = journal as Record<symbol, unknown> | null | undefined;
  for (let i = 0; i < 8 && cur; i++) {
    const parent = cur[Symbol.for('@gnldev/durable.orgParent')] as Record<symbol, unknown> | undefined;
    if (!parent) break;
    cur = parent;
  }
  if (!cur || typeof cur !== 'object') return undefined;
  return (cur[Symbol.for('@gnldev/durable.journalSource')] as object | undefined) ?? cur;
}

/** What makes the liveness of `journal`'s store (a storage's `runs`): the one the handle leads to, else the store's own. Undefined: it has none. */
function livenessMakerOf(journal: unknown): { processLiveness(): ProcessLiveness | Promise<ProcessLiveness> } | undefined {
  return [sourceOf(journal), runsHandleOf(journal)].find((x): x is { processLiveness(): ProcessLiveness } => typeof (x as { processLiveness?: unknown } | undefined)?.processLiveness === 'function');
}

/**
 * Two livenesses offered for one store in one process. A store has ONE liveness in a process: every stamp
 * this process writes there names it, and every check of its own work proves it. A second one bound over
 * the first (a worker that settled the store's own session, then a registry given another) left two
 * sessions, and claims stamped with one id while the process proved the other.
 */
export class LivenessConflictError extends Error {
  readonly code = 'liveness_conflict';
  constructor(had: string, offered: string) {
    super(
      `@gnldev/durable: this store already has a process liveness in this process ('${had}'), and another one ('${offered}') ` +
      'was offered for it. A store has one: give it to the storage (its `liveness` option, e.g. `new PostgresStorage({ liveness })`), ' +
      'not to the components on it (createGnl, createWorker) — they all use the store\'s.',
    );
    this.name = 'LivenessConflictError';
  }
}

/**
 * A store's one liveness, kept by the store: the one it was GIVEN (`new XStorage({ liveness })`; its owner
 * closes it), else its OWN, made on first use and ended with the store. Every store keeps its liveness
 * through this, so the choice between the two is made here and nowhere else (the components' side of it is
 * `storeLiveness`, which refuses a second one offered beside the store's).
 */
export class StoreLivenessSlot<R extends ProcessLiveness | Promise<ProcessLiveness>> {
  private own?: R;
  constructor(private readonly given: R | undefined, private readonly make: () => R) {}
  /** The store's liveness: the given one, else its own (made now if it is not yet). */
  get(): R {
    if (this.given) return this.given;
    if (this.own) return this.own;
    const made = this.make();
    this.own = made;
    // Which slot made it, and when (`askWithStoreLiveness` closes only one made for its question).
    const seq = ++ownMade;
    if (made instanceof Promise) made.then((l) => { madeBySlot.set(l, { slot: this, seq }); }, () => {});
    else madeBySlot.set(made as ProcessLiveness, { slot: this, seq });
    // A session that could not be made is not kept: the next call says it again.
    if (made instanceof Promise) made.catch(() => { if (this.own === made) this.own = undefined; });
    return made;
  }
  /** Ends the store's own liveness if it is still `l` (the one made for a question that is over). */
  async closeOwn(l: ProcessLiveness): Promise<void> {
    const own = this.own;
    if (own === undefined || (await Promise.resolve(own).catch(() => undefined)) !== l || this.own !== own) return;
    await this.close();
  }
  /** What the store has already — the given one, or its own once made — without making one. */
  current(): R | undefined { return this.given ?? this.own; }
  /** Ends the store's OWN liveness; the given one is its owner's to close. */
  async close(): Promise<void> {
    const own = this.own;
    this.own = undefined;
    if (own) await (await Promise.resolve(own).catch(() => undefined))?.close();
  }
}

/** Every store liveness a `StoreLivenessSlot` made, with its slot and the order it was made in. */
const madeBySlot = new WeakMap<object, { slot: { closeOwn(l: ProcessLiveness): Promise<void> }; seq: number }>();
let ownMade = 0;

/**
 * Makes `l` the liveness of `journal`'s store in this process (the executor's, the queue worker's). Once:
 * a different one offered later is refused (`LivenessConflictError`), never bound over the first.
 */
export function bindLiveness(journal: unknown, l: ProcessLiveness): void {
  const done = bindStarted(journal);
  try { bindOne(journal, l); } finally { done(); }
}

function bindOne(journal: unknown, l: ProcessLiveness): void {
  const store = storeOf(journal);
  if (!store || l.processOnly) return;
  const had = bound.get(store);
  if (had && had !== l) throw new LivenessConflictError(had.id, l.id);
  bound.set(store, l);
}

/**
 * Forgets `journal`'s store's liveness in this process, and drops its pending give-backs (the store is
 * closing). The liveness itself is its owner's to close.
 *
 * It holds only until the next acquisition on that store in this process: `acquireRunLock`, the claims of
 * `durableTool` / `durableModel` (exclusive step) and `runDurable` bind the store's liveness again on
 * their next call (`bindOwnLiveness` — the store's own, else the installed one), and an executor or worker
 * started on it binds its own. So it is not a way to make this process's work look dead to the others,
 * nor to have its claims judged by their age: a live process's lock is never taken over. Call it when
 * the store is closed for good (the built-in stores' `close()` does).
 */
export function unbindLiveness(journal: unknown): void {
  const store = storeOf(journal);
  if (store) bound.delete(store);
  if (store) dropGiveBacks(store);
}

// ── Giving back what this process holds ─────────────────────────────────────────────────────────────
//
// A record this process holds (a run lock, a detached execution record) names this process, and while it
// is alive every OTHER process reads the record as held. So the write that gives it back is the only way
// it is ever free before this process dies: a give-back that failed once (a dropped connection, a
// failover) used to leave it held for the life of the process (k3). The holder retries it here, one rule
// for every such record:
//
//   · the write is the caller's own FENCED write (it changes the record only while it still carries this
//     acquisition's token/hold), so a retry that lands late never touches a later acquisition — the
//     holder's own re-acquisition included;
//   · retried with backoff (GIVE_BACK_FIRST_MS doubling to GIVE_BACK_MAX_MS) until it lands — the store
//     coming back is what it waits for, however long;
//   · at most GIVE_BACK_MAX pending: past that, one is not kept and is said once — what this process
//     holds is then free when it dies, as before;
//   · the store closing drops its pending give-backs: its session (and this process's liveness in it)
//     closes with it, so the others read the holder as gone and the records as free — a closing store is
//     not waited on for writes that the closing itself makes unnecessary, and that a store which is down
//     would never complete. A store with no liveness (judged by age) frees them at their TTL;
//   · one that refuses everybody else until this very write lands (`owed`: a workflow run's call) is kept without that limit, tried
//     at least every GIVE_BACK_OWED_MS, and waited for by a drain.

const GIVE_BACK_FIRST_MS = 100;
const GIVE_BACK_MAX_MS = 30_000;
const GIVE_BACK_OWED_MS = 2_000;
const GIVE_BACK_MAX = 1024;
interface GiveBack { store: object | undefined; write: () => Promise<void>; delay: number; longest: number; writing?: true; timer?: ReturnType<typeof setTimeout>; owed?: { readonly settled: Promise<void>; done(): void } }
const giveBacks = new Map<string, GiveBack>();
let saidFull = false;

/**
 * Gives back a record this process holds: `write` now, and — when it throws — again in the background
 * until it lands. Never throws (a give-back is the caller's cleanup). `id` is the acquisition's own
 * unique id (its token or hold).
 * `owed`: the record refuses everybody else for as long as this process lives, and nothing but this write frees it (the call on a
 * workflow run's row): it is always kept (no limit), tried at least every GIVE_BACK_OWED_MS, and a drain waits for it (`owedGiveBacksSettled`). @internal
 */
export async function giveBack(id: string, journal: unknown, write: () => Promise<void>, how: { readonly owed?: true } = {}): Promise<void> {
  try {
    await write();
  } catch {
    if (giveBacks.has(id)) return;
    if (!how.owed && giveBacks.size >= GIVE_BACK_MAX) {
      if (!saidFull) {
        saidFull = true;
        console.warn(`@gnldev/durable: ${GIVE_BACK_MAX} records this process holds could not be given back (the store keeps refusing the write) — more are not retried; they are free when this process stops.`);
      }
      return;
    }
    const entry: GiveBack = { store: storeOf(journal), write, delay: GIVE_BACK_FIRST_MS, longest: how.owed ? GIVE_BACK_OWED_MS : GIVE_BACK_MAX_MS };
    if (how.owed) { let done!: () => void; const settled = new Promise<void>((r) => (done = r)); entry.owed = { settled, done }; }
    giveBacks.set(id, entry);
    retryGiveBack(id, entry);
  }
}

function retryGiveBack(id: string, entry: GiveBack): void {
  entry.timer = setTimeout(() => {
    entry.writing = true;
    entry.write().then(
      () => { giveBacks.delete(id); entry.owed?.done(); },
      () => {
        delete entry.writing;
        if (giveBacks.get(id) !== entry) return; // dropped meanwhile (its store closed)
        entry.delay = Math.min(Math.max(entry.delay * 2, GIVE_BACK_FIRST_MS), waitedFor && entry.owed ? GIVE_BACK_FIRST_MS : entry.longest);
        retryGiveBack(id, entry);
      },
    );
  }, entry.delay);
  if (!(waitedFor && entry.owed)) entry.timer.unref?.();
}

function dropGiveBacks(store: object): void {
  for (const [id, entry] of giveBacks) {
    if (entry.store !== store) continue;
    clearTimeout(entry.timer);
    giveBacks.delete(id);
    entry.owed?.done();
  }
}

/** A drain waits for the owed give-backs: they are tried without long pauses, and keep the process up until then. */
let waitedFor = false;
/** Resolves once every `owed` give-back has landed (or its store closed). What a drain waits for (drain.ts), until its deadline (`stopWaitingForOwed`). */
export async function owedGiveBacksSettled(): Promise<void> {
  waitedFor = true;
  for (;;) {
    const owed = [...giveBacks].filter(([, e]) => e.owed !== undefined);
    if (owed.length === 0) return;
    for (const [id, entry] of owed) {
      if (entry.writing) continue; // its next turn is made when this write has answered
      clearTimeout(entry.timer);
      entry.delay = 0;
      retryGiveBack(id, entry);
    }
    await Promise.all(owed.map(([, e]) => e.owed!.settled));
  }
}
/** The drain is over: what has not landed is tried on, without keeping the process up. */
export function stopWaitingForOwed(): void {
  waitedFor = false;
  for (const e of giveBacks.values()) if (e.owed) e.timer?.unref?.();
}

/** How many give-backs this process is still retrying. @internal (tests) */
export function pendingGiveBacks(): number {
  return giveBacks.size;
}

/**
 * The liveness that is to answer for `journal`'s store in this process, settled once and bound: the
 * one `given` (configured), else the one already bound to the store, else the store's `own` (a
 * SqliteStorage or PostgresStorage makes one for itself), else the installed one. The executor and the
 * queue worker ask through here, so both stamp a store with the same id.
 *
 * @internal — the executor's, the queue worker's and `gnl pending`'s way to the store's liveness; a host passes `liveness` to them.
 */
export async function storeLiveness(
  journal: unknown,
  opts: { given?: ProcessLiveness; own?: () => ProcessLiveness | undefined | Promise<ProcessLiveness | undefined> } = {},
): Promise<ProcessLiveness | undefined> {
  const done = bindStarted(journal);
  try { return await settleStoreLiveness(journal, opts); } finally { done(); }
}

async function settleStoreLiveness(
  journal: unknown,
  opts: { given?: ProcessLiveness; own?: () => ProcessLiveness | undefined | Promise<ProcessLiveness | undefined> },
): Promise<ProcessLiveness | undefined> {
  const store = storeOf(journal);
  // A store that answers for its own liveness (a SqliteStorage, a PostgresStorage) is the one place it is
  // chosen: a component handed another one beside it was how a process came to hold two sessions on one
  // store, stamping with one and proving the other — depending on which component attached first.
  if (opts.given && livenessMakerOf(journal)) {
    throw new LivenessConflictError('the store\'s own', opts.given.id);
  }
  const l = opts.given ?? (store && bound.get(store)) ?? (opts.own ? await opts.own() : undefined) ?? installed;
  if (l) bindOne(journal, l);
  return l;
}

/**
 * A PRIMITIVE CALLED DIRECTLY names its process too. `durableTool`, `durableModel` and `runDurable` take a
 * journal, not an executor: before, only `createGnl`'s executor and `createWorker` bound the store's
 * liveness, so a direct call (a host's own loop, a tool in a workflow step, a script) wrote claims that
 * named no process, and another process judged them by their age — past the TTL, a frozen holder's
 * effect was run beside it (audit 2026-10-16, a-frozen-process-keeps-its-direct-claim.test.ts). So the
 * primitive settles the store's liveness on its first call, by the same rule as the executor
 * (`storeLiveness`): one already bound, else the store's own (a Sqlite file lock; a Postgres session — one
 * connection per store per process, the same one an executor or worker on that store would open, closed
 * with the store), else the installed one. A store only this process can reach needs none.
 */
export async function bindOwnLiveness(journal: unknown): Promise<void> {
  const done = bindStarted(journal);
  try { await bindStoreOwn(journal); } finally { done(); }
}

async function bindStoreOwn(journal: unknown): Promise<void> {
  if (isProcessLocal(journal)) return;
  const store = storeOf(journal);
  if (!store || bound.has(store) || unbindable.has(store)) return;
  const refused = poolerRefused.get(store);
  if (refused) {
    if (installed) { bindOne(journal, installed); return; }
    throw refused;
  }
  const maker = livenessMakerOf(journal);
  if (!maker && !installed) return;
  try {
    await settleStoreLiveness(journal, maker ? { own: () => maker.processLiveness() } : {});
  } catch (err) {
    // A store reached through a transaction-mode pooler is NOT one that merely lacks a liveness: judging its
    // claims by their age would run a frozen holder's effect beside it — measured, through PgBouncer in
    // transaction mode: the body ran twice. A liveness this process installed for the database answers
    // instead; without one the call is refused before its body, every time, naming the fix.
    if (err instanceof TransactionPoolerError) {
      if (installed) { bindOne(journal, installed); return; }
      poolerRefused.set(store, err);
      throw err;
    }
    // A store that cannot make its liveness (a pool that does not say where it connects, a session that
    // could not be opened) keeps its claims judged by their age, as before — said once, not failed: the
    // call itself does not need it, and an executor or worker given a liveness binds one later.
    unbindable.add(store);
    console.warn('@gnldev/durable: no process liveness could be made for this store, so a claim another process holds on it is judged by its age (claimTtlMs) — give it to the storage (`new PostgresStorage({ liveness })`, or the same option of the store you use):', err instanceof Error ? err.message : err);
  }
}

/** Stores whose own liveness could not be made, asked once (see `bindOwnLiveness`). */
const unbindable = new WeakSet<object>();

/**
 * Every bind of a store's liveness by anyone but `askWithStoreLiveness` — an executor, a worker, a primitive called
 * directly (`bindOwnLiveness`), `gnl pending` — counted per store, while it runs and when it ends, so a binding made
 * for one question knows whether anybody else came to use it (and then leaves it bound, as it was before).
 */
const bindActivity = new WeakMap<object, { epoch: number; inFlight: number }>();
function activityOf(store: object): { epoch: number; inFlight: number } {
  let a = bindActivity.get(store);
  if (!a) bindActivity.set(store, (a = { epoch: 0, inFlight: 0 }));
  return a;
}
function bindStarted(journal: unknown): () => void {
  const store = storeOf(journal);
  if (!store) return () => {};
  const a = activityOf(store);
  a.epoch++; a.inFlight++;
  return () => { a.epoch++; a.inFlight--; };
}

/** A store's liveness bound for the questions being asked now (`askWithStoreLiveness`). */
interface OneQuestion { users: number; epoch: number; made: number; ready: Promise<void> }
const forOneQuestion = new WeakMap<object, OneQuestion>();

/**
 * ASKS `ask` WITH THE STORE'S PROCESS LIVENESS BOUND, AND LEAVES THE STORE AS IT FOUND IT (AJ1, AO2, AO3) — the
 * settlers' way to the question "is this claim's holder alive?" (pending-work.ts `heldByALiveProcess`).
 *
 * Whoever calls a settler, the store's liveness answers (AJ1): bound by the rule every primitive follows
 * (`bindOwnLiveness`). But a settler is a question, not work this process does on the store: when it had to bind the
 * liveness itself — nothing in this process had — it gives back what it bound before it returns (AO2): the binding,
 * and the store's own session if it was opened for this question (a Postgres connection that kept a script which
 * never closes its store open for good: measured). Kept, as before this round, when anything else in this process
 * bound or used the store's liveness meanwhile (an executor, a worker, `runDurable` or a tool called directly — their
 * claims name it) or when it was already bound. Questions asked at once share one binding; the last one ends it.
 *
 * A store that cannot offer a liveness — reached through a transaction-mode pooler (`TransactionPoolerError`), or one
 * with none — is asked nothing: `ask` runs with no liveness bound and the holder is judged as without one (AO3, the
 * documented "no liveness" case). The pooler's refusal stands for the work done through such a store
 * (`bindOwnLiveness`); a question is not refused for it.
 */
export async function askWithStoreLiveness<T>(journal: unknown, ask: () => Promise<T>): Promise<T> {
  const store = isProcessLocal(journal) ? undefined : storeOf(journal);
  if (!store) return ask();
  let q = forOneQuestion.get(store);
  if (!q) {
    if (bound.has(store) || unbindable.has(store)) return ask();
    const startedAt = activityOf(store).epoch;
    const madeBefore = ownMade;
    q = {
      users: 0, epoch: startedAt, made: madeBefore,
      ready: bindStoreOwn(journal).catch((err) => { if (!(err instanceof TransactionPoolerError)) throw err; }),
    };
    forOneQuestion.set(store, q);
  }
  q.users++;
  try {
    await q.ready;
    return await ask();
  } finally {
    if (--q.users === 0) {
      if (forOneQuestion.get(store) === q) forOneQuestion.delete(store);
      await releaseOneQuestion(store, q);
    }
  }
}

async function releaseOneQuestion(store: object, q: OneQuestion): Promise<void> {
  const a = activityOf(store);
  // Somebody else bound or used the store's liveness meanwhile: it stays bound, as it was before this round.
  if (a.epoch !== q.epoch || a.inFlight > 0) return;
  const l = bound.get(store);
  if (!l) return;
  bound.delete(store);
  const made = madeBySlot.get(l);
  if (made && made.seq > q.made) await made.slot.closeOwn(l).catch(() => {});
}
/** Stores reached through a transaction-mode pooler, with the refusal every direct call on them gets. */
const poolerRefused = new WeakMap<object, TransactionPoolerError>();

/** The liveness that answers for `journal`'s store in this process: its own, else the installed one. */
export function livenessFor(journal: unknown): ProcessLiveness | undefined {
  const store = storeOf(journal);
  return (store && bound.get(store)) || installed;
}

/**
 * The `proc` field a holder stamp written into `journal` carries (spread into the stamp): the id of the
 * store's liveness. None when the journal is process-local (no other process can read the stamp, so
 * there is no other process to ask about — its age decides, as for an in-memory liveness).
 */
export function procStampFor(journal: unknown): { proc: string } | Record<string, never> {
  if (isProcessLocal(journal)) return {};
  const l = livenessFor(journal);
  return l ? { proc: l.id } : {};
}

/**
 * Whether the holder `proc` of a stamp read from `journal` is alive, by that store's liveness.
 * `undefined`: no answer (no liveness, no id on the stamp, or a store that cannot tell) — judge the
 * stamp by its age.
 */
export async function holderAlive(proc: unknown, journal: unknown): Promise<boolean | undefined> {
  const l = livenessFor(journal);
  if (!l || typeof proc !== 'string') return undefined;
  if (proc === l.id) return true;
  return judgeAlive(l, proc);
}

/**
 * GONE IS NOT YET DEAD — the one rule that reads another process as dead, asked by every reader of a
 * holder (`holderAlive`, an executor's owner check). A store's lock of a process goes away when its
 * SESSION ends, and a session ends under a live process too: a terminated backend, a database restart, a
 * failover, a pooler closing it. Read as dead at once, the process's call was taken over while its body
 * still ran: measured on Postgres (2026-10-18, raporlar/2026-10-18-session-cut), a cut liveness session
 * mid-body gave 2 effects in 5 of 5 rounds — and 1 with no cut. A live process takes its lock back under
 * the same id (`reconnectGraceMs`), so a holder is dead only when its lock is found gone at looks that
 * span the grace, none of them more than one and a half graces after the one before. A dead process is
 * taken over that much later; the first look of a judgment waits out the rest of the grace, within the
 * call that asked (`onWait` tells that call's owner, once, that it is about to wait). STATED LIMIT: looks cannot see a holder that came back and was cut again between them.
 */
export async function judgeAlive(l: ProcessLiveness, id: string, onWait?: () => void): Promise<boolean | undefined> {
  const grace = l.reconnectGraceMs ?? 0;
  let told = false;
  for (;;) {
    const alive = await l.isAlive(id);
    if (alive !== false || !(grace > 0)) { if (alive !== false) absences.get(l)?.delete(id); return alive; }
    const now = performance.now();
    let seen = absences.get(l);
    if (!seen) absences.set(l, (seen = new Map()));
    const was = seen.get(id);
    // Looks further apart than the grace (and the slack a timer is late by) do not make one absence: the
    // holder may have been back in between — start over.
    const run = was && now - was.last <= grace * 1.5 ? { first: was.first, last: now } : { first: now, last: now };
    seen.set(id, run);
    if (run.last - run.first >= grace) return false;
    // The holder's lock is gone and the grace has not run out: whoever asked is about to wait for it (`onWait`, once).
    if (!told) { told = true; onWait?.(); }
    await new Promise((r) => setTimeout(r, run.first + grace - now));
  }
}
/** Per liveness, the holders found gone: when first in this run of looks, and when last. */
const absences = new WeakMap<ProcessLiveness, Map<string, { first: number; last: number }>>();

/**
 * The default `reconnectGraceMs` of the Postgres, MySQL and MongoDB livenesses: how long a live process
 * has to take its lock back after its session ends before the others read it as dead.
 */
export const RECONNECT_GRACE_MS = 5_000;

/**
 * `reconnectGraceMs` as given to a liveness factory: a finite number of ms, at least four heartbeats. A
 * proof comes at most two heartbeats apart (a beat, and its answer within one more — `proofWithin`), and
 * the bodies are told to stop half a grace after the last proof (`sessionSignals`): under four, a process
 * whose session is fine would tell its bodies to stop, and one whose session was lost silently would be
 * read as dead before it could know.
 */
export function reconnectGraceOf(factory: string, given: number | undefined, heartbeatMs: number): number {
  const g = given ?? Math.max(RECONNECT_GRACE_MS, 4 * heartbeatMs);
  if (!(Number.isFinite(g) && g >= 4 * heartbeatMs)) throw new Error(`@gnldev/durable: ${factory} reconnectGraceMs must be at least 4 × heartbeatMs (${4 * heartbeatMs} ms); got ${given}`);
  return g;
}

/** How often the Postgres, MySQL and MongoDB livenesses prove their own session, by default. */
export const HEARTBEAT_MS = 1_000;

/**
 * `proof`, or `false` when it is not answered within `ms`. A heartbeat waits on its session's answer, and a
 * session lost SILENTLY never answers: the server ended it (and freed the lock), the client heard nothing.
 * Measured before (raporlar/2026-10-19-silent-loss): the process had not noticed after 60 s, while the
 * others read it as dead at 5 s. Unanswered within a heartbeat, the session is treated as lost.
 */
export async function proofWithin(proof: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => { timer = setTimeout(() => r(false), ms); timer.unref?.(); });
  try { return await Promise.race([proof.catch(() => false), late]); } finally { clearTimeout(timer); }
}

/**
 * The signal side of a session that can be lost (`ProcessLiveness.sessionSignal`), one per liveness, proven
 * at creation: `proven()` at every proof of the session. Half the grace after the last proof the signal is
 * aborted (with `LivenessUnavailableError`) and stays aborted until the next proof; then a fresh one.
 * The clock runs from the last PROOF, not from a loss the process noticed: the lock cannot have outlived
 * its last proof, the others read a holder as dead only a whole grace after its lock went (`judgeAlive`),
 * so the bodies are told first whether or not the process ever heard of the loss.
 */
export function sessionSignals(graceMs: number): { signal(): AbortSignal; proven(): void; close(): void } {
  let ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; ctl.abort(new LivenessUnavailableError()); }, graceMs / 2);
    timer.unref?.();
  };
  arm();
  return {
    signal: () => ctl.signal,
    proven() { if (ctl.signal.aborted) ctl = new AbortController(); arm(); },
    close() { if (timer) { clearTimeout(timer); timer = undefined; } },
  };
}

/**
 * Waits for this process's own session to be proven again — as long as the bodies it started may still run
 * (`sessionSignal`: half the grace after the last proof). Inside that time nothing was lost: the session
 * comes back under the same id and the others read this process as dead only a whole grace after its lock
 * went. `true`: proven (a session that was never gone answers at once). `false`: still gone when that time
 * ended, or a liveness whose lock has no session to come back (no `sessionSignal`).
 */
export async function sessionBack(l: ProcessLiveness): Promise<boolean> {
  for (;;) {
    if (await l.confirm()) return true;
    const signal = l.sessionSignal?.();
    if (!signal || signal.aborted) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
}

// ── The work in hand: one set, two faces ────────────────────────────────────────────────────────────
//
// THE WORK THIS PROCESS HOLDS that no executor owns — a run a host started with `runDurable`, a queue
// job from its lease to its settle, a scheduler fire from its lock to its release. One set, read two
// ways, so "what is in hand" has one answer:
//
//   · in this process: a drain waits for it (drain.ts `heldWorkSettled`). Before, a SIGTERM during such
//     a run reported a clean drain and exited with its tool body cut off (audit C3);
//   · from any process: `pendingWork` lists it (`gnl pending`, `gnl upgrade`). A unit that names what it
//     holds (`face`) is listed from here when the reader is this process, and — on a store other
//     processes share, under this process's liveness — from a SHADOW in the store: the store's `host` hold
//     (`run_holds`, kind `host`: the organization, the run the unit names, the process; its `owner` is what
//     the unit is doing), taken when the unit is taken, released when it settles, and judged like every
//     holder stamp: by its process's liveness, never by its age. Before, a run in its model step and a job a
//     worker held read "nothing blocks", and `gnl upgrade` went ahead (audit C6/C7).
//
// A shadow names a run (a job's run, a fire's run), never its content; the store's purge of the run deletes
// it with the run's other holds, an organization's purge with its rows, a person's job erasure with the jobs
// (`releaseHostHolds`). One left by a process that died is read as dead, and the first process to hold
// work in that store afterwards reclaims it — by the rule that judged it dead (`judgeAlive`: its lock gone
// for the reconnect grace; a liveness id names one process lifetime, so no LATER process can come back
// under it). STATED LIMIT: a live process kept off its database for longer than the grace is read as dead,
// and its shadow may be reclaimed while it still holds the work; its tool bodies were told to stop by then
// (`sessionSignal`).

/** A failure a call leaves to the last one that works on its run: the error, and the workflow steps that failed with it. */
export interface OwedFailure { readonly error: unknown; readonly failedSteps?: readonly FailedStep[] }
/** What a held unit names: the run it executes (`name`), in the store `journal` belongs to. */
export interface HandFace {
  /** Any view of the store the unit works in: its store, and its organization scope unless `scope` is given. */
  journal: unknown;
  /** The run id the unit executes (a job's run, a fire's run) — what an operator cancels. */
  name: string;
  /** What it is doing, for a person: "the run is executing", "job 'mail' is running". */
  what: string;
  /** The organization the run belongs to, when `journal` is not that organization's view. */
  scope?: string;
  /** The call that holds it, an object of that call only: what tells it from another call on the same run (`lastToLeave`). */
  call?: object;
}
/**
 * A `host` row's life on the store. A host row is judged by its process's liveness, never by its age (see above):
 * the life only keeps the store's columns filled. Only its own process writes its row (`holder_slot` is the process).
 */
const HOST_HOLD_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** One unit a reader lists. */
export interface HeldUnit {
  scope?: string;
  name: string;
  what: string;
  /** The process holding it (its liveness id), when known. */
  holder?: string;
  /** When it was taken in hand (ms since the epoch), when known. */
  since?: number;
}

/** The journal under every organization view: its port reads the `host` rows of every organization. */
function platformOf(journal: unknown): unknown {
  let cur = journal as Record<symbol, unknown>;
  for (let i = 0; i < 8; i++) {
    const parent = cur?.[Symbol.for('@gnldev/durable.orgParent')] as Record<symbol, unknown> | undefined;
    if (!parent) break;
    cur = parent;
  }
  return cur;
}
/** The store under every organization view (its root port), or `undefined` for a journal with no store port. */
const rootScopeOf = (journal: unknown): Promise<StoreScope | undefined> => scopeOf(platformOf(journal), 'pendingWork').catch(() => undefined);
const scopeOfView = (journal: unknown): string | undefined => {
  const v = (journal as Record<symbol, unknown> | null | undefined)?.[Symbol.for('@gnldev/durable.orgScope')];
  return typeof v === 'string' ? v : undefined;
};

interface HeldEntry {
  store?: object; unit?: HeldUnit; since?: number; call?: object;
  /** The liveness this process held it under: one the store's processes have judged dead since counts for no work (`heldByAnotherCall`). */
  proc?: string;
  /** Gives its share of the shadow back, once; the unit's end does it too. */
  release?: () => Promise<void>;
  /** The call works on its run no more: only the run's ending is left to write (`lastToLeave`). */
  left?: true;
  /** It was told that it is the last: the run's ending is its to write, and another call that leaves counts on it. */
  last?: true;
  /** A failure another call of the run left to the last one to leave (`lastToLeave`). */
  owed?: OwedFailure;
}
const inHand = new Map<Promise<unknown>, HeldEntry>();
/**
 * The calls that work on a run through a door that holds no unit: a network's, a workflow's, a batch item's (`workOn`). Known to this
 * process alone, so they cost no write: ANOTHER process does not see them (outcome.ts says what holds there).
 */
const atWork = new Map<Promise<unknown>, HeldEntry>();

/**
 * Runs `work` as a call that works on run `runId`: the calls of this process that end the run, or leave it, count it
 * (`lastToLeave`), and every process sees the run held (its `host` row, as an agent run's). `work` is given the call, what the run's
 * ending is written with (outcome.ts). @internal
 */
export function workOn<T>(journal: unknown, runId: string, work: (call: object) => Promise<T>): Promise<T> {
  const call = {};
  return holdWhile(() => work(call), { journal, name: runId, what: 'a call works on the run', call });
}

/** `workOn` for a call that is no one function (a workflow run's lease): `call` works on the run until the answer is called. @internal */
export function enterWork(journal: unknown, runId: string, call: object, unit: Promise<unknown> = new Promise(() => {})): () => void {
  const store = storeOf(journal);
  const scope = scopeOfView(journal);
  const proc = livenessFor(journal)?.id;
  atWork.set(unit, { ...(store ? { store } : {}), ...(proc !== undefined ? { proc } : {}), unit: { ...(scope !== undefined ? { scope } : {}), name: runId, what: 'a call works on the run' }, call });
  return () => { atWork.delete(unit); };
}

/**
 * A shadow per (store, scope, name) in this process, however many units of that name it holds (a job and
 * the run its handler starts share one): written by the first, deleted after the last. Each slot's store
 * writes run in order (`chain`), so a delete never lands after the put of a later hold.
 */
interface Slot { count: number; chain: Promise<void>; token?: string; refused?: unknown }
const slots = new Map<string, Slot>();
const storeIds = new WeakMap<object, number>();
let nextStoreId = 1;
/** Stores whose dead processes' shadows this process has reclaimed (once per store per process). */
const reclaimed = new WeakSet<object>();

/** Where a unit's shadow is: its slot in this process, and its `host` row (organization, run, process). */
interface Shadow { slot: string; scope?: string; name: string; proc: string }

function shadowOf(face: HandFace, store: object): Shadow | undefined {
  if (isProcessLocal(face.journal)) return undefined; // only this process reads it: the set answers
  const proc = procStampFor(face.journal).proc;
  // No liveness answers for this store here: no other process could judge a shadow, so none is written.
  if (proc === undefined) return undefined;
  let id = storeIds.get(store);
  if (id === undefined) storeIds.set(store, (id = nextStoreId++));
  const scope = face.scope ?? scopeOfView(face.journal);
  return { slot: `${id}\u0000${scope ?? ''}\u0000${face.name}`, ...(scope !== undefined ? { scope } : {}), name: face.name, proc };
}

/**
 * The `host` row's address through `journal`'s port: a view of the unit's organization names it itself; the root
 * names the unit's organization (`''`: the root scope). `undefined`: the journal has no store port (a hand-made one).
 */
async function hostAt(journal: unknown, sh: Shadow): Promise<{ store: StoreScope['store']; at: { via: unknown; orgId?: string } } | undefined> {
  // A store that refuses to open until `gnl upgrade` says so (holdWhile stops the unit on it); any other failure only
  // loses the listing.
  const s = await scopeOf(journal, 'holdWhile').catch((e: unknown) => { if (isStoreUpgradeRefusal(e)) throw e; return undefined; });
  if (!s) return undefined;
  return { store: s.store, at: s.at.orgId !== undefined ? { via: s.at.via, orgId: sh.scope ?? '' } : { via: s.at.via } };
}

/** Takes the unit's `host` row; its token, or `undefined` when it could not be written (only its listing is lost). */
async function takeShadow(journal: unknown, sh: Shadow, what: string): Promise<string | undefined> {
  const h = await hostAt(journal, sh);
  if (!h) return undefined;
  const key = { ...h.at, runId: sh.name, kind: 'host' as const, processId: sh.proc };
  const token = randomUUID();
  if ((await h.store.admission.takeHold({ ...key, owner: what, token, ttlMs: HOST_HOLD_LIFE_MS })) !== 'held') return token;
  // The row is this process's own (one row per process): one a release of an earlier unit did not reach. Kept as it is.
  return (await h.store.admission.readHold(key))?.token;
}

/** Releases the unit's `host` row by its token. */
async function releaseShadow(journal: unknown, sh: Shadow, token: string | undefined): Promise<void> {
  if (token === undefined) return;
  const h = await hostAt(journal, sh);
  if (h) await h.store.admission.releaseHold({ ...h.at, runId: sh.name, kind: 'host', token, processId: sh.proc });
}

/** Releases the `host` rows of processes this store's liveness reads as dead (the same rule that judged them). */
async function reclaimDeadShadows(journal: unknown): Promise<void> {
  const root = await rootScopeOf(journal);
  if (!root) return;
  const dead = new Map<string, Promise<boolean | undefined>>();
  for (const row of await root.store.admission.listHostHolds({ via: root.at.via })) {
    let alive = dead.get(row.processId);
    if (!alive) dead.set(row.processId, (alive = holderAlive(row.processId, journal).catch(() => undefined)));
    if ((await alive) !== false) continue;
    await root.store.admission.releaseHold({ via: root.at.via, ...(root.at.orgId !== undefined ? { orgId: row.orgId } : {}), runId: row.runId, kind: 'host', token: row.token, processId: row.processId });
  }
}

/**
 * Releases every `host` row in `scope` whose run id starts with `runIdPrefix`, whichever process holds it: a person's
 * job erasure (its jobs' runs are named after their owner). Returns how many were released.
 * @internal — the erasers'.
 */
export async function releaseHostHolds(journal: unknown, scope: string | undefined, runIdPrefix: string): Promise<number> {
  const root = await rootScopeOf(journal);
  if (!root) return 0;
  let n = 0;
  for (const row of await root.store.admission.listHostHolds({ via: root.at.via })) {
    if (row.orgId !== (scope ?? '') || !row.runId.startsWith(runIdPrefix)) continue;
    if (await root.store.admission.releaseHold({ via: root.at.via, ...(root.at.orgId !== undefined ? { orgId: row.orgId } : {}), runId: row.runId, kind: 'host', token: row.token, processId: row.processId })) n++;
  }
  return n;
}

// ── Whose wait is it: the units the CALLER runs inside ───────────────────────────────────────────────
//
// A unit that waits for "everything in hand" while it is itself in hand waits for itself: a job that
// closes its own worker, a tool body that drains the process. Neither settles (audit R2-7: `close()` from
// a handler hung for good). The rule every wait follows instead: everything in hand EXCEPT the units the
// waiter runs inside. Which those are is carried by the async context, so it reaches a host's handler,
// a tool body and a nested run without anyone passing it: `within(unit, fn)` runs `fn` as part of
// `unit`, and `othersOf` leaves the caller's own units out of a wait. A settled unit is never waited for
// anyway, so carrying one past its end changes nothing; long-lived machinery (a poll loop's timer, an
// executor's sweeper) is started `outsideHeld`, so a unit started by it later is not taken for a part of
// whichever unit happened to create it.
const ownUnits = new AsyncLocalStorage<ReadonlySet<Promise<unknown>>>();

/** Runs `fn` as part of `unit`: a wait from inside it (a worker's close, a drain) does not wait for `unit`. @internal */
export function within<T>(unit: Promise<unknown>, fn: () => T): T {
  const outer = ownUnits.getStore();
  return outsideBody(() => ownUnits.run(new Set([...(outer ?? []), unit]), fn));
}

/** Runs `fn` as part of no unit — for machinery that outlives the call that started it (timers, loops). @internal */
export function outsideHeld<T>(fn: () => T): T {
  return ownUnits.exit(fn);
}

/** The units of `units` the caller does not run inside: what a wait from here may wait for. @internal */
function othersOf<T extends Promise<unknown>>(units: Iterable<T>): T[] {
  const own = ownUnits.getStore();
  return own ? [...units].filter((u) => !own.has(u)) : [...units];
}

/**
 * THE ONE WAIT for units in hand: resolves once every unit `units()` lists — read again after each round,
 * since new ones may be taken meanwhile — has settled, except the units the caller runs inside. A drain,
 * a worker's close and an executor's drain all wait through it. @internal
 */
export async function settledExceptOwn(units: () => Iterable<Promise<unknown>>): Promise<void> {
  // Each unit is waited for once (once waited, it has settled — whether or not the list still names it).
  const waited = new Set<Promise<unknown>>();
  for (;;) {
    const fresh = othersOf(units()).filter((u) => !waited.has(u));
    if (!fresh.length) return;
    for (const u of fresh) waited.add(u);
    await Promise.allSettled(fresh);
  }
}

/**
 * Holds the work `work()` does in this process until it settles: a drain waits for it, and — with a
 * `face` — `pendingWork` lists it (see above). Registered at once; `work` runs as part of the unit
 * (`within`), so a wait from inside it never waits for it; the shadow is written before the work starts
 * and deleted after it settles; the promise returned settles as `work` did, once the shadow is gone. A
 * shadow that cannot be written costs only its listing in another process; the work is never failed for
 * it. Only a store this process has a liveness for gets one (`procStampFor`): no other process could judge
 * it — there, as for every stamp, a process without a liveness is visible to itself only.
 *
 * The unit ENDS WHEN `work()` SETTLES, and only then: a call site hands the whole of what it holds — the
 * run, the job from its lease to its release, the fire from its lock to its release, a stream's run until
 * the run's own stream has ended — never a promise someone else must remember to resolve. Every ending of
 * the unit (done, failed, canceled, abandoned by its reader) is an ending of `work()`
 * (hold-endings.test.ts holds every call site to it).
 *
 * @internal — how `runDurable`, `streamDurable`, a queue worker and a scheduler hold their units; a host holds nothing.
 */
export function holdWhile<T>(work: () => Promise<T>, face?: HandFace): Promise<T> {
  const store = face ? storeOf(face.journal) : undefined;
  const unit = face ? { ...((face.scope ?? scopeOfView(face.journal)) !== undefined ? { scope: face.scope ?? scopeOfView(face.journal) } : {}), name: face.name, what: face.what } : undefined;
  const sh = face && store ? shadowOf(face, store) : undefined;
  // The unit's own promise exists before its work starts, so the work can run as part of it.
  let start!: (v: Promise<T>) => void;
  const begun = new Promise<T>((r) => (start = r));
  let tracked: Promise<T> = begun;
  // The work starts once its shadow is written (or failed to be): written AHEAD, so another process's
  // `pendingWork` never reads "nothing blocks" while a unit already runs (CI, Postgres under load: the
  // background write lost the race to a check made right after the job's handler started).
  let ready: Promise<unknown> = Promise.resolve();
  let settle: (() => Promise<void>) | undefined;
  if (sh) {
    let slot = slots.get(sh.slot);
    if (!slot) slots.set(sh.slot, (slot = { count: 0, chain: Promise.resolve() }));
    const s = slot;
    if (++s.count === 1) {
      const first = !reclaimed.has(store!);
      if (first) reclaimed.add(store!);
      s.refused = undefined;
      s.chain = s.chain
        .then(async () => { s.token = await takeShadow(face!.journal, sh, face!.what); })
        // THE STORE REFUSED TO OPEN (its format is not this version's, or it holds 0.18's tables): the unit's work would
        // meet the same refusal at its first touch of the store, after opening it again. It is not started: the unit
        // ends with this refusal, and no dead process's shadow is reclaimed (a later unit does, once the store serves).
        .catch((e: unknown) => { if (isStoreUpgradeRefusal(e)) { s.refused = e; if (first) reclaimed.delete(store!); } })
        // Once per store per process, in the same chain (so it never outlives the unit that started it).
        .then(() => (first && s.refused === undefined ? reclaimDeadShadows(face!.journal).catch(() => undefined) : undefined));
    }
    ready = s.chain.then(() => { if (s.refused !== undefined) throw s.refused; });
    let given = false;
    settle = (): Promise<void> => {
      if (given) return s.chain;
      given = true;
      if (--s.count === 0) {
        s.chain = s.chain.then(() => releaseShadow(face!.journal, sh, s.token)).then(() => { s.token = undefined; }, () => undefined);
        const mine = s.chain;
        void mine.then(() => { if (s.count === 0 && s.chain === mine) slots.delete(sh.slot); });
      }
      return s.chain;
    };
    // The unit is held until its shadow is gone too: what awaits it (a caller, a worker's close, a drain)
    // never closes the store under that delete.
    const end = settle;
    tracked = begun.then((v) => end().then(() => v), (e) => end().then(() => { throw e; }));
  }
  const proc = face ? livenessFor(face.journal)?.id : undefined;
  const entry: HeldEntry = { ...(store ? { store } : {}), ...(proc !== undefined ? { proc } : {}), ...(unit ? { unit } : {}), ...(face?.call ? { call: face.call } : {}), ...(settle ? { release: settle } : {}), since: Date.now() };
  inHand.set(tracked, entry);
  void tracked.finally(() => inHand.delete(tracked)).catch(() => {});
  // A synchronous throw is the work's failure like any other: the unit ends with it.
  start(within(tracked, () => ready.then(() => work())));
  return tracked;
}

/** Resolves once nothing is held in this process — except the units the caller runs inside (drain.ts). */
export function heldWorkSettled(): Promise<void> {
  return settledExceptOwn(() => inHand.keys());
}

/** The calls of this process, other than `call` and the units it runs inside, that work on run `runId` of `journal`'s scope. */
function otherCallsHere(journal: unknown, runId: string, call: object): HeldEntry[] {
  const store = storeOf(journal);
  const scope = scopeOfView(journal);
  const own = ownUnits.getStore();
  return [...inHand, ...atWork].filter(([unit, e]) => e.call !== undefined && e.call !== call && (!e.left || e.last) && e.unit?.name === runId && e.unit.scope === scope && e.store === store && !own?.has(unit)).map(([, e]) => e);
}

/**
 * Whether a call other than `call` works on run `runId` now: here, by the set, which is exact; in another process, by its
 * `host` row and its liveness. A holder that cannot be judged counts as alive. A call here that began under a liveness this process no
 * longer has is judged by that one: read as dead, its run is taken over by others, and it works on it no more.
 */
export async function heldByAnotherCall(journal: unknown, runId: string, call: object = {}): Promise<boolean> {
  const now = livenessFor(journal)?.id;
  for (const e of otherCallsHere(journal, runId, call)) if (e.proc === undefined || e.proc === now || (await holderAlive(e.proc, journal)) !== false) return true;
  const scope = scopeOfView(journal);
  const root = isProcessLocal(journal) ? undefined : await rootScopeOf(journal);
  if (!root) return false;
  for (const row of await root.store.admission.listHostHolds({ via: root.at.via })) {
    if (row.runId === runId && row.orgId === (scope ?? '') && row.processId !== now && (await holderAlive(row.processId, journal)) !== false) return true;
  }
  return false;
}

/**
 * Whether `call`, which ends, is the last call working on run `runId`: the one that writes how the run ended when nobody goes
 * on with it (outcome.ts `failRunOnStore`). When another one works on it, `call` says here and in the store that it works on it
 * no more BEFORE it asks again, so of the calls that leave together at least one is told `last`: in this process exactly one, while
 * two in two processes may both be told so (each then writes its failure, and the later write stands).
 *
 * `failure`: what the run fails with if nobody goes on with it. A call that is not the last hands it to the others in this
 * process, and the last one is given it back (`owed`). A call of another process is not reached: it only knows that it is the last.
 * @internal
 */
export async function lastToLeave(journal: unknown, runId: string, call: object, failure?: OwedFailure): Promise<{ last: boolean; owed?: OwedFailure }> {
  const mine = entryOf(call);
  const answer = (last: boolean) => {
    if (mine) { if (last) mine.last = true; else delete mine.last; }
    return { last, ...(mine?.owed ? { owed: mine.owed } : {}) };
  };
  if (!(await heldByAnotherCall(journal, runId, call))) return answer(true);
  if (failure) for (const e of otherCallsHere(journal, runId, call)) e.owed ??= failure;
  if (mine) { mine.left = true; await mine.release?.(); }
  const alone = !(await heldByAnotherCall(journal, runId, call));
  // Asked again, with nothing between the answer and `last` being set: of two calls told here at the same moment, one is.
  return answer(alone && !otherCallsHere(journal, runId, call).some((e) => e.last));
}

const entryOf = (call: object): HeldEntry | undefined => [...inHand.values(), ...atWork.values()].find((e) => e.call === call);

/** `call`, told that it is the last, has written what it had to (or could not): the next call that leaves counts on it no more. @internal */
export function hasLeft(call: object): void {
  const mine = entryOf(call);
  if (mine) { mine.left = true; delete mine.last; }
}

/** The failure another call of the run left to `call` (`lastToLeave`), or undefined. @internal */
export const owedTo = (call: object): OwedFailure | undefined => entryOf(call)?.owed;

/**
 * Resolves once no call but `call` works on run `runId`, or when `signal` is aborted. A call of this process is waited for by its own
 * end; one of another process is asked about again, at most every two seconds. @internal: an execution another call goes on beside.
 */
export async function othersLeft(journal: unknown, runId: string, call: object, signal: AbortSignal): Promise<void> {
  const stopped = new Promise<void>((r) => { if (signal.aborted) r(); else signal.addEventListener('abort', () => r(), { once: true }); });
  for (let ms = 50; !signal.aborted && (await heldByAnotherCall(journal, runId, call)); ms = Math.min(ms * 2, 2_000)) {
    const here = new Set(otherCallsHere(journal, runId, call));
    const units = [...inHand, ...atWork].filter(([, e]) => here.has(e)).map(([u]) => u);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([stopped, ...(units.length ? [Promise.allSettled(units)] : []), new Promise<void>((r) => { timer = setTimeout(r, ms); timer.unref?.(); })]);
    clearTimeout(timer);
  }
}

/**
 * What a reader of `journal`'s store lists as held: this process's own units in that store, and the
 * shadows other processes wrote there whose holder is alive. A holder the store cannot answer for counts
 * as alive — the safe side blocks.
 *
 * @internal — `pendingWork`'s one reading of the work in hand.
 */
export async function heldUnits(journal: unknown): Promise<HeldUnit[]> {
  const store = storeOf(journal);
  const out = new Map<string, HeldUnit>();
  const id = (u: HeldUnit) => `${u.scope ?? ''}\u0000${u.name}`;
  const own = livenessFor(journal)?.id;
  for (const e of inHand.values()) {
    if (e.unit && e.store === store) out.set(id(e.unit), { ...e.unit, ...(own !== undefined ? { holder: own } : {}), ...(e.since !== undefined ? { since: e.since } : {}) });
  }
  const root = isProcessLocal(journal) ? undefined : await rootScopeOf(journal);
  if (root) {
    // This process's own units were read from the set above, which is exact; its shadows lag it.
    // Every process's `host` rows, of every organization (owner ruling 2: `gnl pending` lists what EVERY process holds).
    const mine = livenessFor(journal)?.id;
    const alive = new Map<string, Promise<boolean | undefined>>();
    for (const row of await root.store.admission.listHostHolds({ via: root.at.via })) {
      if (row.processId === mine) continue;
      const unit: HeldUnit = { ...(row.orgId !== '' ? { scope: row.orgId } : {}), name: row.runId, what: row.owner || 'held by a live process' };
      if (out.has(id(unit))) continue;
      let a = alive.get(row.processId);
      if (!a) alive.set(row.processId, (a = holderAlive(row.processId, journal)));
      if ((await a) === false) continue;
      out.set(id(unit), { ...unit, holder: row.processId, since: displayMillis(row.acquiredAt) });
    }
  }
  return [...out.values()];
}

/**
 * Which of `runs` a living process holds, by the rule `heldUnits` lists by: this process's own units in the store of
 * `journal` (its set is exact), and what other processes wrote there, whose process is not known dead. An executor's hold
 * whose process this store cannot judge says nothing: the run's own times decide. The calls that execute a workflow run hold no unit: they
 * are read from this process's calls (`atWork`) and off the run's row.
 *
 * @internal — a deletion nobody asked for keeps these.
 */
export async function heldByLiving(journal: unknown, runs: readonly RunHolders[]): Promise<Set<string>> {
  // Without a liveness of its own a process that only sweeps could never tell that another one is dead.
  if (runs.some((r) => r.executor !== undefined || r.call !== undefined || r.host.length)) await bindOwnLiveness(journal).catch(() => undefined);
  const store = storeOf(journal);
  const scope = scopeOfView(journal) ?? '';
  const mine = livenessFor(journal)?.id;
  const own = new Set([...inHand.values(), ...atWork.values()].flatMap((e) => (e.unit && !e.left && e.store === store && (e.unit.scope ?? '') === scope ? [e.unit.name] : [])));
  const judged = new Map<string, Promise<boolean | undefined>>();
  const alive = (p: string): Promise<boolean | undefined> => { let a = judged.get(p); if (!a) judged.set(p, (a = holderAlive(p, journal))); return a; };
  const out = new Set<string>();
  for (const r of runs) {
    let held = own.has(r.runId) || (r.executor !== undefined && (await alive(r.executor)) === true);
    // The call on a workflow run's row: judged as an entry judges it, so one nobody can answer for is held (a person lets it go).
    if (!held && r.call) held = (await holderIsLive({ proc: r.call.processId, hold: r.call.holdId }, journal)) !== false;
    for (const p of r.host) held ||= p !== mine && (await alive(p)) !== false;
    if (held) out.add(r.runId);
  }
  return out;
}

/**
 * GRACEFUL DRAIN — this process stops starting new work: no new model step and no new tool body
 * begins (RunDrainedError at those boundaries); the step and tool already running finish. Process-wide
 * because the process is what is going away.
 */
export function beginDrain(): void {
  draining = true;
}
export function isDraining(): boolean {
  return draining;
}
/** @internal — tests that drain one in-process "process" and then continue in the same OS process. */
export function endDrain(): void {
  draining = false;
}

/** Thrown at a model-step or tool-body boundary while this process drains. Not a failure of the run. */
export class RunDrainedError extends Error {
  readonly code = 'run_drained';
  constructor(readonly runId: string) {
    super(`run '${runId}' was released: this process is shutting down and starts no new step — another process continues it`);
    this.name = 'RunDrainedError';
  }
}

/**
 * This process cannot tell, right now, whether another process is alive: its own liveness session is
 * gone (a terminated backend, a failover, a partition) and a new one is not yet held. Never read as
 * "dead" — that would take a run or a call over beside a live holder — nor as "alive". Retryable: every
 * door answers 503 with `Retry-After`; the process is serving again once it holds a lock anew.
 *
 * Also how a tool call that this process could not finish over its session leaves the call (durable-tool):
 * a body stopped by the session signal, however it said so, or an effect whose record could not be written
 * when the store stopped answering. `message` then says what happened to the call; `cause` is what the body
 * or the store threw. The detached executor reads the NAME (outcome.ts `attemptEndOf`): the execution is
 * released and the run continues, the model is never told the call failed.
 */
export class LivenessUnavailableError extends Error {
  readonly code = 'liveness_unavailable';
  constructor(message?: string, options?: { cause?: unknown }) {
    super(message ?? '@gnldev/durable: this process has lost its liveness session and cannot judge other processes until it holds a new one — retry shortly', options);
    this.name = 'LivenessUnavailableError';
  }
}

// ── In memory ──────────────────────────────────────────────────────────────────────────────────────

const localIds = new Set<string>();

/**
 * THE ID OF ONE PROCESS LIFETIME. A holder stamp names the process that wrote it, and a reader judges it
 * by that process's liveness — so an id must never name two lifetimes. A process restarted under the id
 * of one that crashed (a pm2 instance number, a hostname given as `id`) read the dead holder's stamps
 * as its own ("mine, so alive"): their work was never taken over, by it or by anyone (audit C8). And a
 * dead holder's lock file can be reclaimed only because no later process can come back under its id.
 * So a configured id is a PREFIX — what an operator recognizes the process by — and every opening adds
 * a fresh part of its own. The ONE place a liveness id is made.
 */
export function livenessIdOf(configured?: string): string {
  return configured === undefined ? randomUUID() : `${configured}:${randomUUID()}`;
}

export function inMemoryLiveness(prefix?: string): ProcessLiveness {
  const id = livenessIdOf(prefix);
  localIds.add(id);
  return {
    id,
    processOnly: true,
    isAlive: async (other) => localIds.has(other),
    confirm: async () => localIds.has(id),
    close: async () => { localIds.delete(id); },
  };
}

// ── Sqlite: one lock file per process ───────────────────────────────────────────────────────────────

/**
 * Where the lock files of the processes sharing the database FILE at `dbPath` live — keyed by the FILE,
 * not by a name of it. Two processes reaching one file by two paths looked in two directories, each judged
 * the other's live holder dead, and a job ran beside its frozen owner: first through a symlink or `..`
 * (audit C1), then through a hard link, which no path resolution folds (audit R2-6). The file's identity
 * is its device and inode, the one thing every name of it shares: the directory is
 * `<directory of the real file>/.<dev>-<ino>.gnl-procs`.
 *
 * A file that does not exist yet has no inode, and a first opener that keyed by its path while the later
 * ones keyed by the inode would split them again — so the first opener creates the file, empty (an empty
 * file is a valid new Sqlite database: SqliteStorage opens it as one). Every opener then reads one identity.
 *
 * STATED LIMIT: the directory lives beside the file, in the directory its real path names — nowhere else
 * is reachable from every name of it and also shared by every process that can open it (a temporary
 * directory is per host, per container, and cleaned under a live process). Two hard links in DIFFERENT
 * directories therefore still look in two places; a file with more than one link is said once, loudly.
 * A file that cannot be created (its directory missing or read-only) is keyed by its real path, as before.
 */
export function sqliteLivenessDir(dbPath: string): string {
  return storeIdentity(dbPath).dir;
}

function storeIdentity(dbPath: string): { dir: string; links: number } {
  const abs = resolvePath(dbPath);
  // Created only when absent ('wx'), never opened when it exists: closing any descriptor of a file drops
  // every POSIX lock this process holds on it — a store already open on it here lost its locks, and
  // another process's last close deleted its -wal and -shm under it (k1-takeover T1, libSQL).
  try { closeSync(openSync(abs, 'wx')); } catch { /* exists, or cannot be created here: keyed by its path below */ }
  try {
    const real = realpathSync(abs);
    const st = statSync(real);
    return { dir: join(dirname(real), `.${st.dev}-${st.ino}.gnl-procs`), links: st.nlink };
  } catch { /* not created: resolve its directory */ }
  try { return { dir: `${join(realpathSync(dirname(abs)), basename(abs))}.procs`, links: 1 }; } catch { return { dir: `${abs}.procs`, links: 1 }; }
}

/** Database files already said to have more than one link (once per file per process). */
const linkedWarned = new Set<string>();

/**
 * The open lock connections of this process, held strongly here. The lock lives as long as its
 * `DatabaseSync`; the returned liveness object was its only owner, so a caller that kept just the id let
 * the GC collect it, node:sqlite closed it, and the lock dropped under a live process — other processes
 * then read its live work as abandoned. Held here, a lock ends only at `close()` or with the process.
 */
const openLocks = new Set<object>();

/**
 * A process lock on a Sqlite deployment: `<dbPath>.procs/<id>.lock`, held by an open exclusive
 * transaction for the life of the process. Liveness of another id: `BEGIN EXCLUSIVE` without waiting
 * on its file — busy means alive. A missing file is a process that closed cleanly (dead). `idPrefix`
 * names the process for a person; the id is unique to this opening (`livenessIdOf`).
 */
export function sqliteLiveness(dbPath: string, idPrefix?: string): ProcessLiveness {
  const id = livenessIdOf(idPrefix);
  const { DatabaseSync } = requireNodeSqlite(import.meta.url);
  const { dir, links } = storeIdentity(dbPath);
  if (links > 1 && !linkedWarned.has(dir)) {
    linkedWarned.add(dir);
    console.warn(`@gnldev/durable: the Sqlite database '${dbPath}' has ${links} hard links. Processes opening it through links in the same directory share one liveness; through a link in ANOTHER directory they do not, and each reads the other's live work as abandoned. Open it by one name (a symlink is fine).`);
  }
  mkdirSync(dir, { recursive: true });
  const file = (pid: string) => join(dir, `${encodeURIComponent(pid)}.lock`);
  const own = new DatabaseSync(file(id));
  own.exec('PRAGMA journal_mode = DELETE');
  own.exec('CREATE TABLE IF NOT EXISTS holder (pid INTEGER, at INTEGER)');
  own.exec('BEGIN EXCLUSIVE');
  own.prepare('INSERT INTO holder (pid, at) VALUES (?, ?)').run(process.pid, Date.now());
  openLocks.add(own);
  let open = true;
  return {
    id,
    async isAlive(other) {
      if (other === id) return open;
      const f = file(other);
      if (!existsSync(f)) return false;
      const probe = new DatabaseSync(f);
      try {
        probe.exec('PRAGMA busy_timeout = 0');
        try {
          probe.exec('BEGIN EXCLUSIVE');
        } catch (e) {
          // SQLITE_BUSY (5) / SQLITE_LOCKED (6): the holder's exclusive transaction is still open.
          const code = (e as { errcode?: number }).errcode;
          if (code === 5 || code === 6 || /locked|busy/i.test(String((e as Error).message))) return true;
          throw e;
        }
        // DEAD, and the lock is this probe's now: the file (and the journal its holder's transaction
        // left) are reclaimed while it is held, by the answer that judged them. Safe because an id names
        // one process lifetime (`livenessIdOf`): nobody can be about to take this file's lock as its own.
        // Before, every process killed with its lock left both files behind for good (audit C10).
        rmSync(`${f}-journal`, { force: true });
        rmSync(f, { force: true });
        probe.exec('ROLLBACK');
        return false;
      } finally {
        probe.close();
      }
    },
    confirm: async () => open,
    async close() {
      if (!open) return;
      open = false;
      try { own.exec('ROLLBACK'); } catch { /* closing releases it anyway */ }
      own.close();
      openLocks.delete(own);
      rmSync(file(id), { force: true });
    },
  };
}

// ── Postgres: one session advisory lock per process ─────────────────────────────────────────────────

/**
 * The process lock key: 63 bits of sha256 over the id, for the one-key `pg_advisory_lock(bigint)` form.
 * It was a 32-bit FNV hash, taken with a BLOCKING lock: two ids that collided made the second process
 * wait at startup forever, and a dead id that collided with a live one was never taken over. 63 bits
 * make a collision negligible, and the lock is taken with `pg_try_advisory_lock`: one that is held
 * fails startup with a message instead of hanging. Positive, so `(classid << 32) | objid` reads it back.
 */
export function procLockKey(id: string): string {
  const h = createHash('sha256').update(`gnl-proc:${id}`).digest();
  return (h.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString();
}

/**
 * A Postgres connection that cannot hold a process lock: it goes through a transaction-mode pooler
 * (`refuseSharedBackend`). Refused where a liveness is opened on it, and a call that would have used it is
 * refused too rather than judging claims by their age (`bindOwnLiveness`).
 */
export class TransactionPoolerError extends Error {
  constructor() {
    super(
      '@gnldev/durable: this Postgres connection goes through a transaction-mode pooler (PgBouncer `pool_mode=transaction`, '
      + 'a managed "-pooler" endpoint, port 6543 on some hosts), so it cannot hold a process lock: the lock lands on a server '
      + 'connection that is lent to other clients, a dead process keeps reading alive and two processes can hold one lock. '
      + 'Give the liveness a direct or session-mode URL — `postgresLiveness({ connectionString: <direct URL> })` passed as '
      + '`liveness` to createGnl / createWorker, or installed with installProcessLiveness — or build the PostgresStorage '
      + 'from the direct URL.',
    );
    this.name = 'TransactionPoolerError';
  }
}

/**
 * THE LOCK HOLDS ONLY ON A REAL SESSION. A session-level advisory lock belongs to the server backend that
 * ran the statement, and it is this process's lock only if every statement this client sends lands on that
 * same backend, and no other client's does. Behind a transaction-mode pooler neither holds: measured on a
 * managed pooler (2026-10-18), a SIGKILLed holder read alive 60 s later, and a second client re-took the
 * first one's lock on the same backend 10 of 10 times — while nothing said so.
 *
 * So the session is checked once, before it is used: a SECOND client tries the same lock (it can only
 * succeed, or report the holder's backend pid, if both clients share a backend), then the holder asks
 * again from its own client whether the lock is still granted to the backend it is on now (it is not when
 * its statements wander to another backend). On a direct or session-mode connection none of the three can
 * happen. Measured: refused 10 of 10 on a managed pooler and 20 of 20 on an idle PgBouncer in transaction
 * mode; opened 5 of 5 on a direct managed endpoint and 5 of 5 on a local server.
 */
/**
 * Rounds of the check above. One round can miss on a BUSY pooler — the probe lands on another backend and
 * the holder's next statement happens to land on its own: measured on PgBouncer in transaction mode under
 * twelve busy clients, 33 of 200 opens missed with one round, 1 of 200 with three, 0 of 200 with five. A
 * pooler is caught in its first round almost always (an idle one: 20 of 20), so the rounds cost a real
 * session ten short statements at open, once. What a miss leaves is caught by the heartbeat, which asks
 * the same question (`pid = pg_backend_pid()`) every `heartbeatMs`.
 */
const SHARED_BACKEND_ROUNDS = 5;
async function refuseSharedBackend(holder: any, config: Record<string, unknown>, key: string, holderPid: unknown): Promise<void> {
  const { Client } = requireOptionalPeer<{ Client: new (c: any) => any }>('pg');
  const probe = new Client(config);
  let shared = false;
  try {
    await probe.connect();
    for (let round = 0; round < SHARED_BACKEND_ROUNDS && !shared; round++) {
      // One statement, so the try and its release run on one backend whatever sits in between.
      const p = (await probe.query(
        'SELECT pg_backend_pid() AS pid, CASE WHEN pg_try_advisory_lock($1::bigint) THEN pg_advisory_unlock($1::bigint) ELSE false END AS took',
        [key],
      )).rows[0];
      const own = (await holder.query(
        `SELECT pg_backend_pid() AS pid, EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1
           AND ((classid::bigint << 32) | objid::bigint) = $1::bigint AND pid = pg_backend_pid() AND granted) AS held`,
        [key],
      )).rows[0];
      shared = p?.took === true || p?.pid === holderPid || own?.pid !== holderPid || own?.held !== true;
    }
  } finally {
    await probe.end().catch(() => undefined);
  }
  if (shared) {
    // Best effort: the lock may sit on a backend this client no longer reaches. Its id was never used — no
    // stamp names it — so a lock left behind reads one unused id alive, and nothing else.
    await holder.query('SELECT pg_advisory_unlock($1::bigint)', [key]).catch(() => undefined);
    throw new TransactionPoolerError();
  }
}

/** What a liveness session takes from a pool's options: where to connect, never how many. */
const PG_CONNECTION_FIELDS = new Set(['connectionString', 'host', 'port', 'user', 'password', 'database', 'ssl', 'options', 'application_name']);

/** The server gives up on a silent session in ~25 s (keepalive 10 s + 3 × 5 s, set below). */
const SERVER_KEEPALIVE_MS = 25_000;

export interface PostgresLivenessOptions {
  /** A DIRECT (or session-mode pooler) URL — never a transaction-mode pooler; see the head of this file. */
  connectionString?: string;
  /** Or the connection fields of a `pg` client (host, port, user, password, database, ssl). */
  client?: Record<string, unknown>;
  /**
   * A name for this process (an instance number, a hostname) — the PREFIX of its liveness id: every
   * session adds a part of its own (`<id>:<uuid>`), so a restarted process never takes the id of the
   * one it replaced.
   */
  id?: string;
  /** How often this process proves its own session (and how stale a proof `confirm()` accepts); a proof not answered within one more is a lost session. Default 1 s. */
  heartbeatMs?: number;
  /**
   * How long another process waits, after this database's lock of a holder is gone, before it reads that
   * holder as dead — and how long a live process has to take its lock back after its session ends (a
   * terminated backend, a restart, a failover). Default 5 s. A killed process is
   * taken over this much later. 0: gone is dead at once — a cut session's call then runs a second time.
   */
  reconnectGraceMs?: number;
}

/** Signals delivered over the liveness session (LISTEN/NOTIFY), see `PgProcessSession.listen`. */
export interface PgProcessSession extends ProcessLiveness {
  notify(channel: string, payload: string): Promise<void>;
  listen(channel: string, onPayload: (payload: string) => void): Promise<void>;
  /** Statements this session sent (liveness, heartbeat, notify) — for measurement. */
  readonly statements: number;
}

/**
 * A process lock on a Postgres deployment: a session-level advisory lock held on one dedicated
 * connection for the life of the process. The server keeps it while the session lives: through a
 * freeze (the kernel answers keepalives for a stopped process) and until the session ends (exit,
 * crash, or the server's keepalive giving up on a partitioned host — set here to ~25 s).
 *
 * The same session carries LISTEN/NOTIFY for run events, so a process needs one connection for both.
 */
export async function postgresLiveness(opts: PostgresLivenessOptions): Promise<PgProcessSession> {
  refuseUnknownNames('postgresLiveness', opts, POSTGRES_LIVENESS_NAMES);
  const { Client } = requireOptionalPeer<{ Client: new (c: any) => any }>('pg');
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  // `confirm()` accepts a self-proof this old. Past a third of the server's keepalive window, a process
  // could act on a proof older than the moment its session was dropped and its runs handed over.
  if (!(heartbeatMs > 0 && heartbeatMs <= SERVER_KEEPALIVE_MS / 3)) {
    throw new Error(`@gnldev/durable: postgresLiveness heartbeatMs must be between 1 and ${Math.floor(SERVER_KEEPALIVE_MS / 3)} ms (the server drops a silent session in ~${SERVER_KEEPALIVE_MS / 1000} s); got ${heartbeatMs}`);
  }
  const reconnectGraceMs = reconnectGraceOf('postgresLiveness', opts.reconnectGraceMs, heartbeatMs);
  const fields = opts.client ? Object.fromEntries(Object.entries(opts.client).filter(([k]) => PG_CONNECTION_FIELDS.has(k))) : {};
  const config = { ...fields, ...(opts.connectionString ? { connectionString: opts.connectionString } : {}), keepAlive: true, keepAliveInitialDelayMillis: 5_000 };
  let statements = 0;
  const listeners = new Map<string, Array<(payload: string) => void>>();
  /** `turn`: the session's statements go to its one client in turn (`q`), never to a client still executing one. */
  let session: { client: any; key: string; turn: Promise<unknown> } | undefined;
  /** One session holding the lock for `sid`, or a refusal naming why. */
  const open = async (sid: string): Promise<{ client: any; key: string; turn: Promise<unknown> }> => {
    const c = new Client(config);
    c.on('error', () => { if (session?.client === c) lost(); });
    c.on('end', () => { if (session?.client === c) lost(); });
    c.on('notification', (n: { channel: string; payload?: string }) => {
      for (const fn of listeners.get(n.channel) ?? []) fn(n.payload ?? '');
    });
    await c.connect();
    try {
      // The server's side of a partition: give up on a silent peer in ~25 s rather than the OS default (2 h).
      await c.query('SET tcp_keepalives_idle = 10');
      await c.query('SET tcp_keepalives_interval = 5');
      await c.query('SET tcp_keepalives_count = 3');
      const key = procLockKey(sid);
      const got = await c.query('SELECT pg_try_advisory_lock($1::bigint) AS ok, pg_backend_pid() AS pid', [key]);
      statements += 4;
      if (got.rows[0]?.ok !== true) {
        throw new Error(`@gnldev/durable: the process lock for id '${sid}' is already held by another session — two processes share one liveness id.`);
      }
      await refuseSharedBackend(c, config, key, got.rows[0].pid);
      statements += 2;
      for (const ch of listeners.keys()) { await c.query(`LISTEN ${c.escapeIdentifier(ch)}`); statements++; }
      return { client: c, key, turn: Promise.resolve() };
    } catch (e) {
      await c.end().catch(() => undefined);
      throw e;
    }
  };
  const id = livenessIdOf(opts.id);
  session = await open(id);
  let healthy = true;
  let closed = false;
  let provenAt = performance.now();
  let reopening: Promise<void> | undefined;
  let saidPooler = false;
  const signals = sessionSignals(reconnectGraceMs);
  /**
   * THE SESSION IS GONE — the process is not. It takes its lock back under the SAME id, retrying until it
   * holds it (or the liveness is closed): the others read a holder as dead only once its lock has been
   * gone for `reconnectGraceMs` (`judgeAlive`), so a session that is back within it keeps everything the
   * process holds. It used to come back under a NEW id, and the old one read dead at once: a call whose
   * body was running was taken over beside it — 2 effects in 5 of 5 rounds (raporlar/2026-10-18-session-
   * cut). Until it is back, `confirm()` is false (nothing new starts) and a question about another process
   * is refused; past half the grace, the bodies it started are told to stop (`sessionSignal`).
   */
  function lost(): void {
    healthy = false;
    const was = session;
    session = undefined;
    // Destroyed, not ended: a session lost silently never answers the goodbye `end()` waits for.
    was?.client.connection?.stream?.destroy?.();
    if (closed || reopening) return;
    reopening = (async () => {
      // The first try at once: a terminated backend's lock is free the moment it is gone.
      for (let wait = 50; !closed; wait = Math.min(wait * 2, 1_000)) {
        try {
          const s2 = await open(id);
          if (closed) { await s2.client.end().catch(() => undefined); return; }
          session = s2;
          provenAt = performance.now();
          healthy = true;
          signals.proven();
          return;
        } catch (e) {
          // A session that turned out to be a pooler's (its statements wandered off the lock's backend) is
          // refused again on every attempt: say why, once, rather than answer 503 with no reason.
          if (e instanceof TransactionPoolerError && !saidPooler) {
            saidPooler = true;
            console.error(e.message);
          }
          await new Promise((r) => setTimeout(r, wait).unref?.());
        }
      }
    })().finally(() => { reopening = undefined; });
  }
  const q = async (sql: string, p?: unknown[]) => {
    const cur = session;
    if (!healthy || !cur) throw new LivenessUnavailableError();
    statements++;
    // The heartbeat, a judgment of another process, a NOTIFY and a LISTEN come from different paths at any moment;
    // on one client they are chained here, in the order they were asked, as `pg` requires.
    const r = cur.turn.then(() => cur.client.query(sql, p));
    cur.turn = r.catch(() => undefined);
    try {
      return await r;
    } catch (e) {
      if (session === cur) lost();
      throw new LivenessUnavailableError();
    }
  };
  let proving: Promise<boolean> | undefined;
  /** One proof at a time, answered within a heartbeat or the session is lost (`proofWithin`). */
  const holdsOwn = (): Promise<boolean> => proving ??= (async () => {
    const cur = session;
    if (!healthy || !cur) return false;
    const held = await proofWithin((async () => (await q(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = $1::bigint AND pid = pg_backend_pid() AND granted`,
      [cur.key],
    )).rows.length === 1)(), heartbeatMs);
    if (session !== cur) return false;
    if (held) { provenAt = performance.now(); signals.proven(); } else lost();
    return held;
  })().finally(() => { proving = undefined; });
  const beat = setInterval(() => { void holdsOwn(); }, heartbeatMs);
  beat.unref?.();
  return {
    id,
    reconnectGraceMs,
    sessionSignal: signals.signal,
    get statements() { return statements; },
    async isAlive(other) {
      if (other === id) return healthy;
      const r = await q(
        `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = $1::bigint AND granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        [procLockKey(other)],
      );
      return r.rows.length > 0;
    },
    async confirm(maxAgeMs = heartbeatMs) {
      if (!healthy) return false;
      if (performance.now() - provenAt < maxAgeMs) return true;
      return holdsOwn();
    },
    async notify(channel, payload) {
      await q('SELECT pg_notify($1, $2)', [channel, payload]);
    },
    async listen(channel, onPayload) {
      const first = !listeners.has(channel);
      listeners.set(channel, [...(listeners.get(channel) ?? []), onPayload]);
      // A session opened later LISTENs to every channel registered here (see `open`).
      if (first && session) await q(`LISTEN ${session.client.escapeIdentifier(channel)}`);
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      signals.close();
      healthy = false;
      const cur = session;
      session = undefined;
      // Ending the session releases the lock; one lost silently never answers, so it is destroyed then.
      if (cur && !(await proofWithin(cur.client.end().then(() => true), heartbeatMs))) cur.client.connection?.stream?.destroy?.();
    },
  };
}

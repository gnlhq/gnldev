/**
 * Who owns a thread — asked in ONE place, answered from a RECORD.
 *
 * A thread's owner used to be re-derived at every door: from the memory when it could name one
 * (`getThreadResource`), otherwise from whichever runs on the thread were still in the journal. Seven
 * call sites asked seven slightly different ways, and the derivation was not an owner, it was a
 * guess that moved. So the first run on a thread records its owner, first write wins, and the owner
 * does not move after that.
 *
 * Since B3 (C8) the record is the store's `threads` row (§3b.1, §9g.3 (1)): its owner columns are written
 * by the run's admission in the same transaction as the run's row (§8 "admit a run"), and by the memory
 * domain's thread writes (`createThread`, `assignThreadOwner`). The journal records of 0.18 —
 * `thread:<id>:owner`, `thread:<id>:seen` and the scope mark `thread:records:v1` — are no longer written
 * (IN4); the store's upgrade moves them (`store/upgrade/threads.ts`, THE OWNER FIRST).
 *
 * One read of today's is kept, as it was: a thread the store has no row for whose memory names its owner
 * (`getThreadResource`; a memory of its own, until the memory moves onto the store) belongs to that owner,
 * and the answer is written to the row the first time it is read (the backfill), so no later claim moves it.
 */
import type { Journal } from './journal.js';
import type { Memory } from './memory.js';
import type { Caller } from './identity-types.js';
import { STAFF, UNKNOWN, user } from './contract/identity.js';
import { scopeOf } from './store-scope.js';
import { threadOwnerDecision } from './store/admission/rules.js';

/** The key 0.18 kept a thread's owner record under. Nothing writes it since B3 (IN4); the store's upgrade reads it. */
export const threadOwnerKey = (threadId: string): string => `thread:${threadId}:owner`;

/** The key 0.18 kept an anonymous thread's mark under. Nothing writes it since B3 (IN4); the store's upgrade reads it. */
export const threadSeenKey = (threadId: string): string => `thread:${threadId}:seen`;

/** The scope mark 0.18's upgrade step wrote. Nothing writes it since B3 (IN4). */
export const THREAD_RECORDS_KEY = 'thread:records:v1';

export interface ThreadOwnership {
  /** Whether the thread exists at all. A thread that does not exist yet is the first caller's to open. */
  exists: boolean;
  /** Its owner. */
  owner?: string;
  /**
   * An existing thread with no owner: `true` when staff CLAIMED it (a record says so — nobody else
   * may join), `false` when it only has anonymous history (the first named user claims it).
   */
  staffClaimed?: boolean;
}

/**
 * The one answer to "whose thread is this" — for the gate, the listing, the reading and the
 * erasure alike. Read errors propagate: not knowing is not permission.
 *
 * The store's `threads` row answers (`store.memory.threadOwnership`). A row that names NOBODY (anonymous) never
 * overrides a memory that names the owner: the row takes that owner. A thread with no row whose memory names an
 * owner is that owner's, and the row is written for it (the backfill). In a memory that cannot name owners, a
 * thread with messages and no row is NOT new: it exists and nobody owns it.
 */
export async function threadOwnerOf(journal: Journal, memory: Memory | undefined, threadId: string): Promise<ThreadOwnership> {
  const s = await scopeOf(journal, 'threadOwnerOf');
  const o = await s.store.memory.threadOwnership({ ...s.at, threadId });
  if (o.exists && (o.owner !== undefined || o.staffClaimed === true)) return { ...o };
  if (memory?.getThreadResource) {
    const owner = await memory.getThreadResource(threadId);
    if (owner) {
      if (o.exists) await s.store.memory.assignThreadOwner({ ...s.at, threadId, subjectId: owner });
      else await s.store.memory.createThread({ ...s.at, threadId, caller: user(owner) });
      const now = await s.store.memory.threadOwnership({ ...s.at, threadId });
      return { ...now };
    }
  }
  if (o.exists) return { ...o };
  // Messages with no owner anywhere: the thread exists and is nobody's. Asked only of a memory that
  // cannot name owners — one that can is the authority on its own threads.
  if (memory && !memory.getThreadResource && ((await memory.getMessages(threadId)) ?? []).length > 0) return { exists: true, staffClaimed: false };
  return { exists: false };
}

/**
 * A thread created through a memory store gets its owner in the store's `threads` row (`createThread`, first write
 * wins). Called where every writer of a thread passes, so a thread created by a host, a migration or `AgentMemory`
 * alike has one.
 */
export async function recordThreadCreated(journal: Journal, threadId: string, resourceId: string): Promise<void> {
  if (typeof resourceId !== 'string' || resourceId === '') return; // names nobody: nothing to record
  const s = await scopeOf(journal, 'recordThreadCreated');
  await s.store.memory.createThread({ ...s.at, threadId, caller: user(resourceId) });
}

/** A thread moved under a new id keeps its owner: the owner `from` has is written for `to` (first write wins). */
export async function copyThreadOwnership(journal: Journal, from: string, to: string): Promise<void> {
  const s = await scopeOf(journal, 'copyThreadOwnership');
  const o = await s.store.memory.threadOwnership({ ...s.at, threadId: from });
  if (!o.exists) return;
  const caller: Caller = o.owner !== undefined ? user(o.owner) : o.staffClaimed ? STAFF : UNKNOWN;
  await s.store.memory.createThread({ ...s.at, threadId: to, caller });
}

/**
 * An operator's decision: `threadId` is now `resourceId`'s. The way out of a thread that holds history nobody
 * could be derived as its owner (staff's, closed), or an anonymous one. The store refuses a thread that already
 * names a person (MB1: no path moves one person's conversation under another); a thread the store has no row for is
 * created as that user's.
 */
export async function assignThreadOwner(journal: Journal, threadId: string, resourceId: string): Promise<void> {
  if (typeof resourceId !== 'string' || resourceId === '') throw new TypeError('@gnldev/durable: assignThreadOwner needs a user id.');
  const s = await scopeOf(journal, 'assignThreadOwner');
  if ((await s.store.memory.assignThreadOwner({ ...s.at, threadId, subjectId: resourceId })) === 'gone') {
    await s.store.memory.createThread({ ...s.at, threadId, caller: user(resourceId) });
  }
}

/**
 * The engine's thread gate, for every door that starts a run on a thread: the thread's owner rule, ASKED — it
 * writes nothing. The run's admission applies the same rule (`threadOwnerDecision`, one function) under the
 * thread's row lock and writes the claim in the run's own transaction (§8 "admit a run"), so a refused entry claims
 * nothing. Returns the thread's ownership after the gate (the run adopts a thread owner from THIS answer).
 *
 *  - no thread yet: a user claims it; staff claims it ownerless; `unknown` claims nothing;
 *  - owned: only that user, or staff; `unknown` is refused (closed);
 *  - staff-claimed: staff only;
 *  - anonymous: the first named user claims it; staff closes it; unknown passes.
 */
export async function admitThreadRun(journal: Journal, memory: Memory | undefined, threadId: string, caller: Caller): Promise<ThreadOwnership> {
  const o = await threadOwnerOf(journal, memory, threadId);
  if (!o.exists) {
    if (caller.kind === 'user') return { exists: true, owner: caller.id };
    if (caller.kind === 'staff') return { exists: true, staffClaimed: true };
    return o;
  }
  const row = o.owner !== undefined ? { ownerKind: 'user', subjectId: o.owner } : { ownerKind: o.staffClaimed ? 'staff' : 'anonymous', subjectId: null };
  const d = threadOwnerDecision(threadId, row, caller);
  if (d.write) return d.write.ownerKind === 'user' ? { exists: true, owner: d.write.subjectId! } : { exists: true, staffClaimed: true };
  return o;
}

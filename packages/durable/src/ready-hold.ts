// WHO HOLDS A READY ENTRY — the one ownership rule, not a duration.
//
// A taken entry carries a holder stamp — the attempt that took it (`hold`), the process (`proc`), the take's time and
// TTL — and is judged by THAT rule (liveness.ts `stampIsLive`): held while its attempt is held in this process, or its
// process is alive, or, when nobody can answer, while it is younger than its TTL on the store's clock. The store only
// keeps the stamp (`work_ready_set`'s hold columns): it never hands a held entry out, and it lets one go when asked
// (`deferReady` fenced by the hold). Whoever runs the record still takes its own lease.
//
// B18 (K8, PL74a): `WorkStore.takeReady` / `heldReady` are no longer members of the work handle; these functions take
// the handle and reach the store's operations through it (store-handles.ts `workTakeReady` / `workHeldReady`).
import { randomUUID } from 'node:crypto';
import type { WorkStore } from './storage.js';
import { stampIsLive, newHoldId, holdHere, releaseHold } from './liveness.js';
import { procStampFor } from './process-liveness.js';
import { workHeldReady, workTakeReady } from './store-handles.js';
import type { ReadyTaken } from './contract/ready.js';
import { refuseUnknownNames } from '@gnldev/options';
import { TAKE_READY_HELD_NAMES } from './option-names.js';
export type { ReadyTaken } from './contract/ready.js';

/**
 * Takes the next entry of `set` on the work handle's store, held by a new attempt of this process: its hold id, this
 * store's process id (`journal`: the journal of the store whose liveness answers for it), and `ttlMs` for a reader
 * nobody can answer for. `undefined` when no entry is ready.
 */
export async function takeReadyHeld(
  work: WorkStore,
  set: string,
  journal: unknown,
  q: { now: number; ttlMs: number; skipKinds?: readonly string[] },
): Promise<ReadyTaken | undefined> {
  refuseUnknownNames('takeReadyHeld', q, TAKE_READY_HELD_NAMES);
  // Stamped as the job's lease is (run-lock.ts): with this process's id and an attempt of it when a liveness answers
  // for the store; otherwise with a bare token that names no attempt — read by nobody but its age.
  const proc = procStampFor(journal);
  const hold = proc.proc !== undefined ? newHoldId() : randomUUID();
  // Held here before it is written: a reader in this process never sees it written and not held.
  if (proc.proc !== undefined) holdHere(hold, journal);
  let got: { ns: string; id: string } | undefined;
  try {
    got = await workTakeReady(work, set, { now: q.now, holder: { hold, ttlMs: q.ttlMs, ...proc }, ...(q.skipKinds?.length ? { skipKinds: q.skipKinds } : {}) });
  } finally {
    if (!got) releaseHold(hold, journal);
  }
  return got ? { ...got, hold } : undefined;
}

/**
 * The holder lets go of what it took: `write` (a `deferReady` fenced by the hold, or a `dropReady`), and the attempt
 * is over here. Never throws — a let-go is the holder's cleanup; an entry it could not write stays held as its stamp
 * says (`stampIsLive`).
 */
export async function letGoReady(taken: { hold: string }, journal: unknown, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch {
    // Judged by its stamp from here on, like any claim whose release did not land.
  } finally {
    releaseHold(taken.hold, journal);
  }
}

/**
 * Lets go of every entry of `set` whose holder no longer holds it — asked of the holder by the one rule
 * (`stampIsLive`), never of a duration of its own — so it is taken again in its rank's turn. `now` is the store's
 * clock. Returns how many were let go.
 */
export async function reclaimReady(work: WorkStore, set: string, journal: unknown, now: number): Promise<number> {
  let n = 0;
  for (const h of await workHeldReady(work, set)) {
    if (await stampIsLive(h.at, h.ttlMs, now, h, journal)) continue;
    // Fenced by the hold: a holder that came back and let go meanwhile, or a later holder, is not touched.
    await work.deferReady(set, h.id, now, h.hold);
    n++;
  }
  return n;
}

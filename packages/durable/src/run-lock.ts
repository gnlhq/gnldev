// M4 — Run-level advisory lock. Prevents two concurrent resumes of the same runId (so the live
// tail doesn't run twice). Opt-in: only kicks in when `runDurable({ lock })` is given.
//
// The run's lock is the store's `run_holds` row of kind `lock` (design §4.1, §8 "a hold's id and start time"; 0.18 kept
// it as the journal record `<runId>:lock`). One row per run: a second owner is refused while it is held; a takeover is
// one conditional update of exactly the row its taker read; a release deletes the row.
//
// 4.2 (fencing): since the lock is advisory, a takeover after TTL is possible — if the old owner
// still calls `release()` with the `RunLock` reference it's holding, without a fencing token this
// call would blindly free the new (takeover) owner's lock (a half-release). On every acquisition a
// unique `token` is generated and written to the row; `release()` and `renew()` act ONLY on the row
// that still carries their own token — a stale (superseded) owner can no longer release or renew it.
//
// While a process liveness is installed the row names the holding process, and "is it held?" is
// asked of that process, not of the clock (process-liveness.ts): a holder frozen past its TTL keeps
// the lock, a dead one loses it at once. Without one — or in a store only this process reaches —
// the TTL decides, on the store's clock.
import { randomUUID } from 'node:crypto';
import type { Journal } from './journal.js';
import { bindOwnLiveness, giveBack, procStampFor } from './process-liveness.js';
import { holderIsLive, newHoldId, holdHere, releaseHold } from './liveness.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { StoreValueError } from './store/errors.js';

export interface RunLock {
  runId: string;
  owner: string;
  /**
   * 8.2: unique fencing token for this acquisition (the same token is written to the lock's row).
   * Exposed read-only for consumers who want to build their own in-engine CAS fencing chain in THEIR
   * OWN store (outside RunJournal, e.g. @gnldev/queue's WorkStore) — see @gnldev/queue's
   * createWorker: on terminal writes (qdone/qfail/qatt), WorkStore.putIfMatch uses this token to verify "I'm still the owner".
   */
  readonly token: string;
  /**
   * Y2 (heartbeat): extends the duration of the lock we own (`expires = now + ttlMs`, on the store's clock).
   * If the lock no longer carries THIS acquisition's token — a takeover happened, or the lock was
   * released — returns `false`: a lost/released lock is NEVER renewed. `true` = the lock is still
   * ours and the duration was extended. Long-running jobs (a queue handler) should call this at an
   * interval shorter than the ttl to prevent the lock from expiring at TTL end (double execution).
   */
  renew(ttlMs: number): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * The lock's life as the store keeps it: a whole number of milliseconds above 0. A fraction is rounded up (the lock
 * lives at least as long as asked); a life that is not a finite number above 0 is refused where it is given.
 */
function lifeOf(ttlMs: number): number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new StoreValueError('ttlMs', `a run lock's life must be a finite number of milliseconds above 0, got ${String(ttlMs)}`);
  }
  return Math.ceil(ttlMs);
}

/**
 * Tries to acquire the run's lock. Acquires it → `RunLock` if it is free (no row), or its holder is
 * gone (its process judged dead) or — nobody to ask — its life has passed; returns `null` if a live
 * lock belongs to someone else. Every successful acquisition comes with a new fencing token
 * (including on takeover) — so the old owner's handle is invalidated.
 *
 * H1 (takeover atomicity): taking over is one conditional update of exactly the row that was read
 * (its token and its expiry): even if two takers read the same row, only ONE changes it (NO
 * split-brain), and a renewal that landed since beats both.
 * H2 (clock-skew): the TTL is dated and judged on the store's own clock, never a caller's: a lock
 * dated by a process clock was born expired behind a long poll, or judged expired by a process whose
 * clock ran ahead (k3: A4, Y1). There is no `now` to pass.
 */
export async function acquireRunLock(
  journal: Journal,
  runId: string,
  owner: string,
  ttlMs: number,
): Promise<RunLock | null> {
  const life = lifeOf(ttlMs);
  const token = randomUUID();
  // A primitive called directly names its process, as durableTool and runDurable do (process-liveness.ts
  // `bindOwnLiveness`): a lock that named none was judged by its age alone — a dead holder kept it for its
  // whole TTL, a frozen one lost it at the TTL (k3: the waker's lock after a SIGKILL, the scheduler's A4).
  await bindOwnLiveness(journal);
  // The acquisition's hold travels with the process it names: it answers for THIS process's own lock,
  // whose process alone says nothing (liveness.ts `holderIsLive`). A lock that names no process (no
  // liveness for the store) carries none and is judged by its age, as a lease that is not renewed should be.
  const proc = procStampFor(journal);
  const hold = proc.proc !== undefined ? newHoldId() : undefined;
  const s = await scopeOf(journal, 'acquireRunLock');
  const take = { ...s.at, runId, kind: 'lock' as const, owner, token, ttlMs: life, ...(proc.proc !== undefined ? { processId: proc.proc, holdId: hold! } : {}) };
  // Held here before it is written: a reader in this process never sees it written and not held.
  holdHere(hold, journal);
  const won = async (): Promise<RunLock | null> => {
    if ((await s.store.admission.takeHold({ ...take, takeover: 'never' })) === 'taken') return mkLock(journal, s, runId, owner, token, hold);
    const cur = await s.store.admission.readHold({ ...s.at, runId, kind: 'lock' });
    if (!cur) {
      // The insert was lost but the row couldn't be read either (raced with a release or a deletion) → try once more.
      return (await s.store.admission.takeHold({ ...take, takeover: 'never' })) === 'taken' ? mkLock(journal, s, runId, owner, token, hold) : null;
    }
    // Its holder answers when it can be asked (liveness.ts `holderIsLive`): a live one keeps it whatever its age.
    const alive = await holderIsLive({ proc: cur.processId, hold: cur.holdId }, journal);
    if (alive === true) return null; // a live lock belongs to someone else
    // Not held (its holder is gone, or — nobody to ask — its life passed on the store's clock) → take over exactly the
    // row read. If another taker or a renewal acted first, 'held' → null (the loser doesn't run). A new token is
    // written → the old owner's handle cannot release or renew (see mkLock).
    const over = { token: cur.token, expiresAt: cur.expiresAt, holderDead: alive === false };
    return (await s.store.admission.takeHold({ ...take, takeover: over })) === 'taken-over' ? mkLock(journal, s, runId, owner, token, hold) : null;
  };
  try {
    const lock = await won();
    if (!lock) releaseHold(hold, journal);
    return lock;
  } catch (e) {
    releaseHold(hold, journal);
    throw e;
  }
}

function mkLock(journal: Journal, s: StoreScope, runId: string, owner: string, token: string, hold: string | undefined): RunLock {
  return {
    runId,
    owner,
    token,
    // Y2 (heartbeat): the row's `expires_at` moved to `now + ttlMs` ONLY while it carries THIS acquisition's token
    // (fencing) — a lost or released lock returns `false` and is NOT TOUCHED (showing a lost lock as "alive" would
    // hide a split-brain). The token DOES NOT CHANGE (same acquisition, just the duration is extended).
    renew: async (ttlMs: number) => {
      const ok = await s.store.admission.renewHold({ ...s.at, runId, kind: 'lock', token, ttlMs: lifeOf(ttlMs) });
      if (!ok) releaseHold(hold, journal); // stale owner → rejected, the row is not renewed; the acquisition is over
      return ok;
    },
    // Release deletes the row, and only while it carries THIS acquisition's token: after a takeover (another token)
    // or with no row at all it is a no-op — it never frees another owner's lock. One statement, so no takeover can
    // land between a token check and the write, and an in-flight renewal of this acquisition keeps the token.
    release: async () => {
      // The acquisition is over the moment its holder releases it — in this process at once, whether or
      // not the delete below reaches the store (k3 S4: a release that failed once held the lock for the life
      // of the process).
      releaseHold(hold, journal);
      // A storage error here never surfaces into the caller's cleanup path (queue's renew-failure tests
      // measured it escaping through finally-release). The write is not dropped either: while this
      // process lives, the others read a lock that names it as held — so it is retried until it lands
      // (process-liveness.ts `giveBack`). Fenced by the token: a late retry never frees a later acquisition.
      await giveBack(token, journal, async () => {
        await s.store.admission.releaseHold({ ...s.at, runId, kind: 'lock', token });
      });
    },
  };
}

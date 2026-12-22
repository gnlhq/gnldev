// A time-bounded lease: exactly one process does the unattended work.
//
// The problem it solves is dull and expensive. A nightly job that costs real model calls runs on
// every instance that has it enabled, so two instances means two bills and two sets of results that
// disagree about which was "the" nightly run. "Enable it on one instance" is a documented workaround
// and workarounds are what people forget during a scale-up.
//
// A NAMED lease: the store's `run_holds` row of kind `named`, keyed by the lease's name (not by a run), in the
// organization of the journal's port. Its life is dated and judged on the STORE's clock (`STORE_NOW() + ttl`,
// taken over once `expires_at < STORE_NOW()`), as the run lock is (H2): a lease dated by a process clock was
// judged expired by a process whose clock ran ahead. There is no `now` to pass. No run's hold, no queue job's
// lease and no run's purge reads or deletes a named lease's row.
import { randomUUID } from 'node:crypto';
import type { Journal } from './journal.js';
import { journalNow } from './liveness.js';
import { scopeOf } from './store-scope.js';
import { StoreValueError } from './store/errors.js';
import { displayMillis } from './store/time.js';

export interface Lease {
  owner: string;
  /** When it expires, epoch ms of the store's clock. */
  expiresAt: number;
}

/** A lease's life as the store keeps it: a whole number of milliseconds above 0 (a fraction is rounded up). */
function lifeOf(ttlMs: number): number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new StoreValueError('ttlMs', `a lease's life must be a finite number of milliseconds above 0, got ${String(ttlMs)}`);
  }
  return Math.ceil(ttlMs);
}

/**
 * Tries to hold `key` for `ttlMs`. Returns true when this owner may do the work.
 *
 * Four cases, and only one of them is a race:
 *
 *   · nobody holds it        → claim it (atomic insert; the loser is simply told no)
 *   · this owner holds it    → renew, so long work does not lose its own lease mid-flight
 *   · somebody's has EXPIRED → take it over by one conditional update of the expired row. Two contenders
 *     both see the same stale lease; only the one whose update lands wins, which is the whole point of
 *     doing it this way rather than "read, decide, write".
 *   · somebody holds a live one → false. Not an error: it means the work is already being done.
 *
 * TTL: make it comfortably longer than the interval between attempts — an expiry that lands while
 * the holder is mid-run hands the work to a second process, which is the thing being prevented. The
 * life is dated and judged on the store's clock, so the machines' clocks do not move it.
 */
export async function acquireLease(journal: Journal, key: string, owner: string, ttlMs: number): Promise<boolean> {
  const ttl = lifeOf(ttlMs);
  const s = await scopeOf(journal, 'acquireLease');
  const at = { ...s.at, runId: key, kind: 'named' as const };
  // Absent → inserted; expired on the store's clock (anyone's, this owner's included) → taken over.
  const r = await s.store.admission.takeHold({ ...at, owner, token: randomUUID(), ttlMs: ttl });
  if (r !== 'held') return true;
  // Live: this owner's is renewed under the token it holds; somebody else's is not stealable.
  const cur = await s.store.admission.readHold(at);
  if (!cur || cur.owner !== owner) return false;
  return s.store.admission.renewHold({ ...at, token: cur.token, ttlMs: ttl });
}

/** Gives the lease up early, so a clean shutdown does not leave the work parked until the TTL. */
export async function releaseLease(journal: Journal, key: string, owner: string): Promise<void> {
  const s = await scopeOf(journal, 'releaseLease');
  const at = { ...s.at, runId: key, kind: 'named' as const };
  const cur = await s.store.admission.readHold(at);
  // Only ever release YOUR OWN. Releasing somebody else's is how two processes end up running. By the token read:
  // a takeover that landed since is not touched.
  if (!cur || cur.owner !== owner) return;
  await s.store.admission.releaseHold({ ...at, token: cur.token });
}

/** Who holds it, if anyone — for a status endpoint, never for deciding whether to act. */
export async function readLease(journal: Journal, key: string): Promise<Lease | undefined> {
  const s = await scopeOf(journal, 'readLease');
  const cur = await s.store.admission.readHold({ ...s.at, runId: key, kind: 'named' });
  if (!cur) return undefined;
  const expiresAt = displayMillis(cur.expiresAt);
  if (expiresAt <= (await journalNow(journal))) return undefined;
  return { owner: cur.owner, expiresAt };
}

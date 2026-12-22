// THE INTERLEAVING STEPPER (plan §2.8 "Races", A0's instrument, built at its first user, A2; test infrastructure,
// not published). A test HOLDS one call of an operation before its statement N, with the connection and the
// transaction it has open at that point, until the test releases it; a second call (another connection of the same
// store, or another store on the same database) runs inside that window. Every N of the shorter path is stepped by
// counting its statements first with the recorder (recorder.ts).
//
// HOW: a fault of mode `hold` (faults.ts) on the operation's statement N: the statement is not sent until the
// release, so whatever the operation locked or inserted before it stays held, uncommitted. The hold fires for the
// FIRST call of the operation that reaches statement N (`times: 1`), so a second call of the same operation passes.
//
// Per store: Postgres, MySQL and MariaDB give each transaction its own pooled connection, and the second call meets
// the first's row locks and uncommitted keys at the server; MongoDB gives each its own session, and the second meets
// a write conflict (one of the two runs again). SQLite has ONE writer: every write transaction is `BEGIN IMMEDIATE`
// and a process runs one transaction at a time on a file, so the second call waits for the first's commit; the
// interleaving there is "the second runs after the first's window", which is SQLite's own serialization.
import type { FaultyStore } from './faults.js';

export interface Hold {
  /** Resolves when the held call reached statement N (and waits there). */
  readonly reached: Promise<void>;
  /** Lets the held statement go. */
  release(): void;
}

/** Holds the first call of `operation` that reaches its statement `n` (from 1, counted across its transactions' attempts). */
export function holdBefore(f: FaultyStore, operation: string, n: number): Hold {
  let reached!: () => void;
  let release!: () => void;
  const r = new Promise<void>((res) => { reached = res; });
  const g = new Promise<void>((res) => { release = res; });
  f.arm({ operation, statement: n, mode: { kind: 'hold', reached, release: g } });
  return { reached: r, release };
}

/**
 * How long the second call is given inside the window. A row lock makes it wait at the server (Postgres, MySQL,
 * MariaDB) and SQLite queues it, so the window can be long; on MongoDB the second call meets a write conflict at once
 * and the transaction helper runs it again with short pauses (within `MONGO_TX_RETRY`), so a long window would only
 * spin against a held transaction: the window there is short, and its further attempts run after the release.
 */
export function defaultWindowMs(f: FaultyStore): number {
  return f.store.kind === 'mongodb' ? 15 : 150;
}

/** Whether `p` settled within `ms` (the second call either finished inside the window or waits on a lock). */
export async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const done = await Promise.race([p.then(() => true, () => true), new Promise<boolean>((res) => { timer = setTimeout(() => res(false), ms); })]);
  clearTimeout(timer);
  return done;
}

/**
 * Steps `first` against `second` at statement `n` of `operation`: `first` is started and held before statement n;
 * `second` is started inside the window and given `windowMs` to run; then `first` is released. Both outcomes
 * (fulfilled value or the error) are returned, with whether `second` finished inside the window.
 * When `first` never reaches statement n (a shorter path), the hold is released at once and `reachedHold` is false.
 */
export async function stepAt<A, B>(
  f: FaultyStore, operation: string, n: number, first: () => Promise<A>, second: () => Promise<B>, windowMs = defaultWindowMs(f),
): Promise<{ first: PromiseSettledResult<A>; second: PromiseSettledResult<B>; reachedHold: boolean; secondInWindow: boolean }> {
  const h = holdBefore(f, operation, n);
  const a = first();
  const reachedHold = await Promise.race([h.reached.then(() => true), a.then(() => false, () => false)]);
  let secondInWindow = false;
  let b: Promise<B>;
  if (reachedHold) {
    b = second();
    secondInWindow = await settlesWithin(b, windowMs);
    h.release();
  } else {
    h.release();
    // The hold is released already: should a later call still reach statement n, it passes at once.
    b = second();
  }
  const [ra, rb] = await Promise.allSettled([a, b]);
  return { first: ra, second: rb, reachedHold, secondInWindow };
}

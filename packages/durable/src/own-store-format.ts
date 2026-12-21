// WHO REFUSED AN UPGRADE (ruling S2: "only the worker's own store decides that an upgrade refusal is released").
// A queue job, a scheduler fire, an events delivery or a detached launch that ends with a store's upgrade refusal
// (`StoreFormatError`, `StoreUpgradeRequiredError`) is RELEASED only when the store the worker runs on refuses too. The
// error's name says only that SOME store refused: the handler may have written to another store. So the worker asks its
// own store's format check: when the own store serves, the refusal came from another store and is an ordinary failed
// attempt. Shared by the queue, the scheduler and the events consumer (through their store subpaths) and by detached.ts.
import { openedStore } from './bundled-store.js';
import { portOfGiven } from './store/link.js';
import type { Store } from './store/port.js';

/** What the worker's own store answered: it serves, it refuses (not upgraded), or the question failed (`error`). */
export type OwnStoreFormatAnswer = { answer: 'serves' } | { answer: 'refuses' } | { answer: 'unknown'; error: unknown };

/**
 * A REFUSAL OF A STORE THAT IS NOT UPGRADED (`StoreFormatError`: its recorded format is not this version's;
 * `StoreUpgradeRequiredError`: a database that still holds 0.18's tables), read by name one `cause` deep, as
 * `attemptEndOf` reads errors (two resolved copies of @gnldev/durable must agree). It says only that SOME store
 * refused; `ownStoreFormatOf` says whether it is the worker's own.
 */
export function isStoreUpgradeRefusal(err: unknown): boolean {
  for (let e = err as { name?: unknown; cause?: unknown } | null | undefined, i = 0; e && typeof e === 'object' && i < 2; e = e.cause as typeof e, i++) {
    if (e.name === 'StoreFormatError' || e.name === 'StoreUpgradeRequiredError') return true;
  }
  return false;
}

/** The format check of an opened store, as an answer. */
export async function formatAnswerOf(store: Store): Promise<OwnStoreFormatAnswer> {
  try {
    await store.schema.checkFormat();
    return { answer: 'serves' };
  } catch (error) {
    return isStoreUpgradeRefusal(error) ? { answer: 'refuses' } : { answer: 'unknown', error };
  }
}

/**
 * THE WORKER'S OWN STORE, ASKED: the store behind `given` (the worker's storage, work handle or journal) is opened (a
 * bundled store opens lazily, and its open runs the format check) and its format is checked now. A given with no store
 * port belongs to no bundled storage: it has no own store that could refuse, so it answers `serves` (the refusal is
 * another store's, an ordinary failed attempt).
 */
export async function ownStoreFormatOf(given: unknown, where: string): Promise<OwnStoreFormatAnswer> {
  let port: ReturnType<typeof portOfGiven>;
  try { port = portOfGiven(given, where); } catch { return { answer: 'serves' }; }
  let real: Store;
  try { real = await openedStore(port.store); } catch (error) {
    return isStoreUpgradeRefusal(error) ? { answer: 'refuses' } : { answer: 'unknown', error };
  }
  return formatAnswerOf(real);
}

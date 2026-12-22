/**
 * WHAT A SWEPT RUN LEAVES BEHIND, so the same id is never silently run again.
 *
 * A run's records are its dedup window: they are how a repeat of the id is told apart from new work. When
 * retention deletes them (`sweepRuns`) the window is gone, and a late retry of the same id (a client's,
 * a queue's redelivery, a trigger whose state was repaired) reads as brand-new work and repeats the side
 * effects the records used to prevent. The tombstone is the one record that outlives the window: while
 * it exists, the id is REFUSED (`RunSweptError`, `run_swept`, REST 409) where a run is admitted.
 *
 * WRITTEN IN THE SAME TRANSACTION AS THE DELETION, BY THE STORE. A tombstone is the store's `run_tombstones` row
 * (`swept` for retention, `erased` for an operator's purge), written by the store's removal of the run in the run's own
 * transaction (store/cancel/paths.ts, THE TOMBSTONE RULE), so a crash leaves the run intact or gone with its tombstone,
 * never a freed id. `readRunTombstone` reads that row; the journal holds none (a 0.18 store's journal tombstones,
 * `__run_swept__:<sha256>` and `<runId>:swept`, are carried onto it by `gnl upgrade`, store/upgrade/tombstones.ts).
 *
 * KEYED BY A DIGEST, holding no content: the row's key is the organization and sha256 of the run id. A run id can name
 * its owner (an owned job's is `job:~o~<org>:<user>:…`) and the tombstone outlives the person's data, so neither the
 * key nor the value carries the id, the work key, the resource id or any input text; the value is the sweep instant,
 * a 16-hex hash of the declared work key and the KIND of its scope. The digest is a pseudonym, not an anonymisation:
 * whoever already knows an id can tell it was swept.
 *
 * HOW LONG. Indefinitely by default — an id that ran once must not run again because time passed. An
 * operator may give the sweep an explicit horizon (`tombstoneTtlMs`); only then are tombstones at least that old
 * removed, and those ids can run again. The ordinary run-retention horizon never removes one.
 * Cost, measured: about 270 bytes a tombstone including its index (1 000 000 ≈ 257 MB on Postgres); a
 * lookup is one primary-key read.
 *
 * RUNNING AGAIN, deliberately. A raw id may be run once more with `tombstonePolicy: 'ignore'`: the
 * tombstone is removed in the same write that gives the new run its birth (`claimRunOwner`), so the new
 * run is a normal one from then on and a later sweep leaves a fresh tombstone. An id the engine derived
 * from a work key has no such choice — its way out is a new work key, which is new work.
 */
import type { Journal } from './journal.js';
import { RunSweptError } from './errors.js';
import { orgParentOf, rootScopeParentOf } from './organization.js';
import type { WorkScopeKind } from './hash.js';
import { readStoreRunTombstone } from './store-run-view.js';

/** The family every run tombstone lived under in the journal (an earlier build's; carried by `gnl upgrade`). */
export const RUN_TOMBSTONE_PREFIX = '__run_swept__:';

/** The family every run's erasure fence lived under in the journal (an earlier build's; carried onto the store's `erased` row by `gnl upgrade`). */
export const RUN_FENCE_PREFIX = '__run_erased__:';

/** What a tombstone holds. `at` is the sweep instant; the rest is diagnosis, never content. */
export interface RunTombstone {
  at: number;
  /** 16 hex of sha256 over the swept run's declared workKey — see `workKeyHash` for the pseudonym caveat. */
  workKeyHash?: string;
  /** Which kind of address that name lived in. The VALUE (a resourceId, an orgId) is not kept. */
  workScope?: WorkScopeKind;
}

/**
 * The tombstone of `runId` in the journal's scope, or `undefined`: the store's `swept` row, the one the engine's own
 * refusal reads (an `erased` one answers nothing here). A journal with no store port is refused (StorePortMissingError).
 */
export async function readRunTombstone(journal: object, runId: string): Promise<RunTombstone | undefined> {
  return (await readStoreRunTombstone(journal, runId)) as RunTombstone | undefined;
}

/**
 * The refusal for a tombstoned id. `derived`: the id was minted from a workKey, so the way out is new
 * work, and there is no "run again" to offer. What travels in `detail` is what
 * the tombstone knows (a hash and a scope kind), never a work key.
 */
export function sweptRunRefusal(runId: string, tomb: RunTombstone, derived: boolean): { error: RunSweptError; detail: { sweptAt?: number; workKeyHash?: string; workScope?: WorkScopeKind } } {
  const detail = {
    ...(tomb.at !== undefined ? { sweptAt: tomb.at } : {}),
    ...(tomb.workKeyHash ? { workKeyHash: tomb.workKeyHash } : {}),
    ...(tomb.workScope ? { workScope: tomb.workScope } : {}),
  };
  const error = new RunSweptError(
    derived
      ? '@gnldev/durable: the run this workKey names was retention-swept — its dedup window died with it, and a repeat must not silently re-run the side effects. Name the work differently (a new workKey means a new job), or verify the external system first.'
      : `@gnldev/durable: run '${runId}' was retention-swept — its dedup window died with it, and a repeat must not silently re-run the side effects. Use a new run id; or, if running it once more is genuinely safe (the external system was verified), an agent call may pass tombstonePolicy: 'ignore'.`,
    { runId, ...detail },
  );
  return { error, detail };
}

/** `tombstoneTtlMs` is a finite number of milliseconds greater than zero: a horizon of zero (or less, or not a number) would remove every tombstone, or none, by accident. Refused by name. */
export function assertTombstoneTtl(value: unknown, where = 'sweepRuns'): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`@gnldev/durable: ${where}: tombstoneTtlMs must be a finite number of milliseconds greater than 0 (tombstones are kept indefinitely without it), got ${typeof value === 'object' ? JSON.stringify(value) : String(value)}.`);
  }
}

/**
 * A 0.18 tombstone, read EXACTLY as 0.18's own gate reads it: 0.18 refuses a run id X if and only if the key `X:swept` exists
 * (`registry.ts`, `assertRunAdmissible` on 0.18). So every key that ends in `:swept` is one: its id is the key without the
 * suffix, whatever the value, whatever else lies under the id or next to it. No listing of "the other records of the run",
 * no grammar, no family words — in a flat key space where an id may hold `:` and family words that question has no
 * reliable answer, and 0.18 never asked it.
 */
export const LEGACY_TOMBSTONE = ':swept';
export const isLegacyTombstoneKey = (key: string): boolean => key.endsWith(LEGACY_TOMBSTONE) && key.length > LEGACY_TOMBSTONE.length;

/** The journal of the store behind a view (also what run-input-warning.ts keys its once-per-process memory on). @internal
 *  An organization's or the root scope's view is judged by the store itself. */
export function sourceOf(journal: Journal): object {
  const root = (rootScopeParentOf(journal) ?? orgParentOf(journal) ?? journal) as Journal;
  const src = (root as unknown as Record<symbol, unknown>)[Symbol.for('@gnldev/durable.journalSource')];
  return (typeof src === 'object' && src !== null ? src : root) as object;
}

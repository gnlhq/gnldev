// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

/**
 * The composer's mark on run arguments it built itself, for an id only it may begin. A symbol no request
 * body can carry: `{ [ENGINE_MINT]: runId }` on the args object (object spread keeps it). Bound to the
 * id, so the args of one run cannot begin another. The symbol is not exported; a package that composes
 * ids gets the mark from `composerMark`.
 * @internal
 */
export const ENGINE_MINT: unique symbol = Symbol('gnl.engineMint');
/**
 * The mark a package puts on the birth of a run whose id it composed (`sched:`, `job:`, `batch:` —
 * RUN_ID_FAMILIES `begin: 'composer'`): spread into the run arguments (`{ runId, caller,
 * ...composerMark(runId) }`) or passed as the birth fields of `claimRunOwner`. Without it such a run is
 * not born.
 *
 * What it protects against is a REQUEST naming the id: a request body is data and cannot carry a
 * symbol. So the one rule for this function is where it may be called: by the code that composes the id,
 * never on an id a request handed in. The door packages do not import it (check:hygiene section 6).
 */
export function composerMark(runId: string): { readonly [ENGINE_MINT]: string } {
  return { [ENGINE_MINT]: runId };
}

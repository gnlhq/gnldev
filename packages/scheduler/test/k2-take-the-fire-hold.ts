// A local helper of the K2 scheduler tests: another poller's takeover of a trigger's fire hold. The hold is the trigger row's
// (CHANGELOG: "A fire is held on its row (a token, renewed while the workflow runs)"), and the operator's way to take it is
// `gnl triggers release <id>`: the store's `releaseFireHold` (D11). The holder's next renewal finds the hold gone.
// The store registry is the built package's (`@gnldev/durable`, which these tests import): one module copy.
import { scopeOf } from '../../durable/dist/store-scope.js';

/** Frees trigger `id`'s fire hold on the store `given` (the root's trigger); throws unless a hold was there. */
export async function takeTheFireHold(given: unknown, id: string): Promise<void> {
  const s = await scopeOf(given, 'takeTheFireHold');
  const answer = await s.store.scheduler.releaseFireHold({ via: s.at.via, ref: { orgId: s.at.orgId ?? '', ownerKey: '', triggerId: id } });
  if (answer !== 'released') throw new Error(`setup: the fire hold of '${id}' was not there to take: ${answer}`);
}

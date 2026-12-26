// The engine's call into the new store layer (phase B): the opened store a journal/storage/handle's port belongs
// to, and the `via` and organization an operation names. A port bound to an organization (`withOrg`) names it
// itself; an unbound port (the raw store's journal) is the root scope, organization ''. A given with NO port is
// refused by name (StorePortMissingError), never answered with an empty success.
//
// A bundled store is LAZY (bundled-store.ts): its port holds the lazy facade, while the operations compare the
// port's store with the OPENED store they were built over. So the call's `via` is a made object over the opened
// store with the given's own restriction (same organization, same person binding, same swallowed methods).
import { openedStore } from './bundled-store.js';
import { boundPort, portOfGiven, registerMade } from './store/link.js';
import type { BoundPort } from './store/link.js';
import type { Store } from './store/port.js';
import { hasPerson, writeOrg } from './store/restriction.js';

export interface StoreScope {
  readonly store: Store;
  /** The call's `via` and (on an unbound port) `orgId: ''`: spread into every store operation. */
  readonly at: { readonly via: unknown; readonly orgId?: string };
}

const scopes = new WeakMap<BoundPort, Promise<StoreScope>>();

export function scopeOf(given: unknown, where: string): Promise<StoreScope> {
  const port = portOfGiven(given, where);
  let s = scopes.get(port);
  if (!s) {
    s = (async () => {
      const store = await openedStore(port.store);
      const via = registerMade({}, boundPort(store, port.restriction, port.swallows), { kind: 'view', maker: 'engine' });
      const w = writeOrg(port.restriction);
      return { store, at: w.kind === 'bound' ? { via } : { via, orgId: '' } };
    })();
    scopes.set(port, s);
    s.catch(() => { if (scopes.get(port) === s) scopes.delete(port); });
  }
  return s;
}

/**
 * Whether two givens write the SAME store scope: the same opened store, the same organization, and the same person
 * binding (or none). What lets the engine write a store-kept memory's turn in its own transactions only when the
 * memory's rows are the run's store's.
 */
export async function sameStoreScope(a: unknown, b: unknown, where: string): Promise<boolean> {
  const pa = portOfGiven(a, where);
  const pb = portOfGiven(b, where);
  if ((await openedStore(pa.store)) !== (await openedStore(pb.store))) return false;
  const org = (w: ReturnType<typeof writeOrg>) => (w.kind === 'bound' ? w.orgId : '');
  return org(writeOrg(pa.restriction)) === org(writeOrg(pb.restriction)) && hasPerson(pa.restriction) === hasPerson(pb.restriction);
}

/** The organization a scope writes in: a bound port's own (its `at` names none), `''` for the root. */
export function orgOfScope(s: StoreScope): string {
  const w = writeOrg(portOfGiven(s.at.via, 'orgOfScope').restriction);
  return w.kind === 'bound' ? w.orgId : '';
}

const memoryReady = new WeakMap<Store, Promise<unknown>>();
/**
 * `scopeOf` for a call into the conversation tables (`messages`, `message_batches`, …): the store's `memory` package is
 * package-gated, created on its first use, once per opened store (as the cache's and the pins' tables).
 */
export async function memoryScopeOf(given: unknown, where: string): Promise<StoreScope> {
  const s = await scopeOf(given, where);
  let p = memoryReady.get(s.store);
  if (!p) {
    p = s.store.schema.ensurePackages(['memory']);
    memoryReady.set(s.store, p);
    p.catch(() => { if (memoryReady.get(s.store) === p) memoryReady.delete(s.store); });
  }
  await p;
  return s;
}

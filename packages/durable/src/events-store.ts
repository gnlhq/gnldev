// `@gnldev/durable/events-store` — INTERNAL subpath (plan 2.1 rule 2: the store layer is exported when a wiring package needs
// it). It hands `@gnldev/events` the events domain of the store a work handle belongs to. The structural link (store/link.ts)
// is read here, in `durable`; a hand-made or copied object has no port and is refused with the one named error, at once.
//
// A bundled class's port points at its LAZY store (the store opens on its first operation, bundled-store.ts), while the
// opened store compares a call's port against itself. So each call is resolved first: the opened store, and the object to hand
// it as `via` (the opened store itself for the raw port; a view over the opened store carrying the same restriction otherwise).
import { openedStore } from './bundled-store.js';
import { boundPort, portOfGiven, registerMade } from './store/link.js';
import { NONE } from './store/restriction.js';
import { engineOf, type Store } from './store/port.js';
import type { EventsOps } from './store/events/types.js';

export type { EventsOps, DeadEvent as StoreDeadEvent, DeliveryHolder, DueDelivery } from './store/events/types.js';
export { EventBacklogRefusedError, EventOwnerDeletedError } from './store/events/errors.js';

const METHODS = [
  'emit', 'numberEvents', 'readPage', 'dueDeliveries', 'take', 'renew', 'acknowledge', 'fail', 'giveBack',
  'retryDeadEvent', 'listDeadEvents', 'removeConsumer', 'sweepEvents', 'eraseEvents',
] as const;

const ensured = new WeakMap<Store, Promise<unknown>>();
/** The events package's tables are package-gated (`openStore`'s `packages`): the first use of the events domain creates them, once per opened store. */
function ensureEventsTables(real: Store): Promise<unknown> {
  let p = ensured.get(real);
  if (!p) {
    p = real.schema.ensurePackages(['events']);
    ensured.set(real, p);
    p.catch(() => { if (ensured.get(real) === p) ensured.delete(real); });
  }
  return p;
}

async function resolve(given: unknown, where: string): Promise<{ real: Store; via: unknown }> {
  const port = portOfGiven(given, where);
  const real = await openedStore(port.store);
  await ensureEventsTables(real);
  if (real === port.store) return { real, via: given };
  if (port.restriction === NONE) return { real, via: real };
  const view = Object.create(null) as object;
  registerMade(view, boundPort(real, port.restriction, port.swallows), { kind: 'view', maker: 'events' });
  return { real, via: Object.freeze(view) };
}

/** The events domain of the store behind `given` (a store, a handle of it, or a view), or the named no-port refusal. */
export function eventsOf(given: unknown, where: string): EventsOps {
  portOfGiven(given, where); // refuses a hand-made object now, not at the first call
  const ops: Record<string, unknown> = {};
  for (const m of METHODS) {
    ops[m] = async (i: { via?: unknown } & Record<string, unknown>) => {
      const { real, via } = await resolve(i?.via ?? given, where);
      return (real.events as unknown as Record<string, (x: unknown) => Promise<unknown>>)[m]!({ ...i, via });
    };
  }
  return ops as unknown as EventsOps;
}

/**
 * @internal — for tests of the events package that observe the new tables: the opened store's events domain (to spy on),
 * and a read of the events tables. `@events`, `@event_topics`, `@event_deliveries` and `@event_consumers` in `text` become
 * the dialect's table names. SQL stores only.
 */
export async function openedEventsOf(given: unknown): Promise<EventsOps> {
  const { real } = await resolve(given, 'openedEventsOf');
  return real.events;
}
export async function eventsRowsOf(given: unknown, text: string, params: readonly unknown[] = []): Promise<Array<Record<string, any>>> {
  const { real } = await resolve(given, 'eventsRowsOf');
  const e = engineOf(real);
  if (e.family !== 'sql') throw new TypeError('eventsRowsOf: SQL stores only');
  const sql = text.replace(/@(event_topics|event_deliveries|event_consumers|events)\b/g, (_m, t: string) => e.dialect.table(t));
  return (await e.query(sql, [...params])).rows.map((r) => Object.fromEntries(Object.entries(r as object).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])));
}

/** Who refused an upgrade: the worker's own store, asked (ruling S2; own-store-format.ts). */
export { ownStoreFormatOf, isStoreUpgradeRefusal, type OwnStoreFormatAnswer } from './own-store-format.js';

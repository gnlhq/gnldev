// `@gnldev/durable/system-store` — INTERNAL subpath (plan 2.1 rule 2: the store layer is exported when a wiring package
// needs it). It hands `@gnldev/mcp` (the pins) and `@gnldev/cache` the system domain of the store a journal/handle
// belongs to. The structural link (store/link.ts) is read here, in `durable`; a hand-made or copied object has no port
// and is refused at once with the one named error (StorePortMissingError).
//
// A bundled class's port points at its LAZY store, while the operations compare a call's port against the OPENED
// store. So each call is resolved first (same pattern as events-store.ts): the opened store, and the object to hand it
// as `via` (a view over the opened store carrying the given's restriction). An unbound port is the root scope,
// organization '' (a raw journal), as today's keys had no organization.
import { openedStore } from './bundled-store.js';
import { argsHashFull, handMadePinDigest } from './hash.js';
import { boundPort, portOfGiven, registerMade } from './store/link.js';
import { NONE, hasPerson, writeOrg } from './store/restriction.js';
import type { Store } from './store/port.js';
import type { SystemOps } from './store/system/types.js';

export type { PinOutcome, RepinOutcome } from './store/system/types.js';

const METHODS = ['pinTool', 'repinTool', 'cacheSet', 'cacheGet', 'cacheDelete', 'cacheDeletePrefix', 'sweepExpiredCache'] as const;
export type SystemStoreOps = Pick<SystemOps, (typeof METHODS)[number]>;

const ensured = new WeakMap<Store, Map<string, Promise<unknown>>>();
/** The package-gated tables (`extension`: mcp_pins; `cache`: cache) are created on the first use, once per opened store. */
function ensureTables(real: Store, pkg: 'extension' | 'cache'): Promise<unknown> {
  let m = ensured.get(real);
  if (!m) ensured.set(real, (m = new Map()));
  let p = m.get(pkg);
  if (!p) {
    p = real.schema.ensurePackages([pkg]);
    m.set(pkg, p);
    p.catch(() => { if (m!.get(pkg) === p) m!.delete(pkg); });
  }
  return p;
}

async function resolve(given: unknown, where: string, pkg: 'extension' | 'cache'): Promise<{ real: Store; via: unknown; at: { orgId?: string } }> {
  const port = portOfGiven(given, where);
  const real = await openedStore(port.store);
  await ensureTables(real, pkg);
  const via = port.restriction === NONE ? real : Object.freeze(registerMade(Object.create(null) as object, boundPort(real, port.restriction, port.swallows), { kind: 'view', maker: 'system' }));
  // an unbound port names no organization: the root scope ''
  return { real, via, at: writeOrg(port.restriction).kind === 'bound' ? {} : { orgId: '' } };
}

const PACKAGE_OF: Record<(typeof METHODS)[number], 'extension' | 'cache'> = {
  pinTool: 'extension', repinTool: 'extension', cacheSet: 'cache', cacheGet: 'cache', cacheDelete: 'cache', cacheDeletePrefix: 'cache', sweepExpiredCache: 'cache',
};

/** The system domain of the store behind `given` (a store, a handle, a journal or a view), or the named no-port refusal. */
export function systemOf(given: unknown, where: string): SystemStoreOps {
  portOfGiven(given, where); // refuses a hand-made object now, not at the first call
  const ops: Record<string, unknown> = {};
  for (const m of METHODS) {
    ops[m] = async (i?: { via?: unknown } & Record<string, unknown>) => {
      const r = await resolve(i?.via ?? given, where, PACKAGE_OF[m]);
      return (r.real.system as unknown as Record<string, (x: unknown) => Promise<unknown>>)[m]!({ ...i, via: r.via, ...r.at });
    };
  }
  return ops as unknown as SystemStoreOps;
}

/**
 * The full sha256 (64 hex) the pins table keeps for a tool summary whose short hash is `argsHash({name, description, inputSchema})`.
 * @internal — plumbing between `@gnldev/mcp` and the store, not a host API.
 */
export function pinDigestOf(summary: { name: string; description?: string | undefined; inputSchema: unknown; descriptionHash: string }): string {
  const full = argsHashFull({ name: summary.name, description: summary.description ?? null, inputSchema: summary.inputSchema });
  // a hand-made summary whose short hash is not derived from its fields pins the digest of that text instead
  return full.startsWith(summary.descriptionHash) ? full : handMadePinDigest(summary.descriptionHash);
}

/**
 * The maintenance pass's cache step (§8 "sweep expired cache entries"): every organization's and the root's expired
 * cache rows, in batches, on the store behind `given`. Only the platform's view (an unbound port) sweeps; any bound
 * view (an organization's, the root's own, a person's) does nothing and answers 0.
 * @internal — the retention sweeper's step, not a host API.
 */
export async function sweepExpiredCacheEverywhere(given: unknown, where: string): Promise<number> {
  const port = portOfGiven(given, where);
  if (writeOrg(port.restriction).kind === 'bound' || hasPerson(port.restriction)) return 0;
  const r = await resolve(given, where, 'cache');
  return r.real.system.sweepExpiredCache({ via: r.via });
}

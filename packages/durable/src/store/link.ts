// THE STRUCTURAL LINK (design §9f item 1; plan 2.3a THE STRUCTURAL LINK, THE RESOLVER, THE GUARDED READ).
//
// Every object the store's module MAKES (the store, each handle, what `toJournal` returns, each view, the
// makers' Proxies) carries, under ONE registered symbol, a RESOLVER: one function, defined NON-ENUMERABLE
// (a spread copy, `Object.assign` and `toJournal`'s copy of enumerable symbols never carry it), and in no
// published type. The module keeps THE SET OF THE OBJECTS IT MADE, each beside its bound port. The consumer
// calls the function with the object IT WAS GIVEN, `given[SYM]?.(given)`, and the function answers the port
// only when that argument is in the set:
//   - a Proxy that forwards the read hands back the function, but the consumer passes the Proxy: no port;
//   - a spread copy has no function: no port;
//   - `Object.create(made)` inherits the function, but the child is passed: no port;
//   - a made object resolves to ITS OWN port (a view never to its source's).
// The consumer's read is GUARDED: anything thrown while reading the symbol or calling the function becomes the
// one named refusal, with what was thrown as its `cause`.
//
// Exported from no entry point (R20); `workflow` and `auth-ee`, which do not import `durable`, copy
// `STRUCTURAL_READ_SOURCE` below (the plain call) and read the same symbol by its registered name.
import { STORE_LINK_SYMBOL_NAME } from './contract-names.js';
import { StorePortMissingError, foreignCopyMessage } from './errors.js';
import { ownDurableVersion } from '../suite-consistency.js';
import type { Store } from './port.js';
import { NONE, writeOrg, type Restriction } from './restriction.js';

/** The registered name of the link's symbol. FIXED here (A1) and listed in contract-names.ts. */
export const STORE_LINK_NAME: string = STORE_LINK_SYMBOL_NAME;
/** The link's symbol: `Symbol.for(STORE_LINK_NAME)`, the same in every copy of every package. */
export const STORE_LINK: symbol = Symbol.for(STORE_LINK_NAME);
/** The registered symbol under which a bound port answers its store's connection (read by `auth-ee`'s staff wiring). */
export const STORE_ENGINE: symbol = Symbol.for('@gnldev/durable.storeEngine');
/**
 * The registered symbol under which a bound port answers ONE DOMAIN of its store, every call landing through the port
 * (read by `workflow`'s engine, B8, which imports nothing from `durable`): `port[STORE_OPS](domain)` is an object whose
 * methods are that domain's operations on the OPENED store, each call given the port's `via` (a view over the opened
 * store with the port's restriction) and, on an unbound port, the root scope (`orgId: ''`).
 */
export const STORE_OPS: symbol = Symbol.for('@gnldev/durable.storeOps');
/**
 * THE COPY'S BRAND: every copy of `durable` defines, beside the resolver, one non-enumerable function under this
 * registered symbol on each object it makes, answering that copy's version. A copy that does not know an object
 * but finds another copy's brand on it names that case in its refusal (`foreignCopyOf`); the refusal stays.
 */
export const STORE_MADE_BRAND: symbol = Symbol.for('@gnldev/durable.storeMade');
/** This copy's brand (one function, frozen). */
const brand = function durableCopyVersion(): string { return ownDurableVersion(); };
Object.freeze(brand);

/** The domains a port answers under `STORE_OPS`. */
const PORT_DOMAINS: ReadonlySet<string> = new Set(['workflow', 'cancel']);
/** The name a structural reader gives its own refusal, so it reads as the store layer's own. */
export const NO_PORT_ERROR_NAME = 'StorePortMissingError';

/** The methods a port swallows (the processor dry run's `silent`: `get` answers nothing, `put` writes nothing). */
export type Swallowed = 'get' | 'put';

/** A BOUND PORT: A1a's store, under a restriction. A later operation reads the restriction (restriction.ts). */
export interface BoundPort {
  readonly store: Store;
  readonly restriction: Restriction;
  /** Methods the port answers with nothing (empty for every view but the dry run's `silent`). */
  readonly swallows: readonly Swallowed[];
}

/** What a made object is, for the makers that decide by it (`withOrgStorage` takes a store only). */
export type MadeKind =
  | { readonly kind: 'store' }
  | { readonly kind: 'org-storage'; readonly orgId: string }
  | { readonly kind: 'handle'; readonly name: string; readonly of: 'store' | 'org-storage' }
  | { readonly kind: 'journal' }
  | { readonly kind: 'view'; readonly maker: string }
  | { readonly kind: 'reader' }
  | { readonly kind: 'silent' };

// THE SET OF THE OBJECTS THE MODULE MADE, and beside each one its port and what it is.
const made = new WeakSet<object>();
const entries = new WeakMap<object, { readonly port: BoundPort; readonly made: MadeKind }>();
// Every port this module built: the consumer helper accepts no other answer, so a hand-made function under the
// symbol cannot hand in a port of its own.
const ports = new WeakSet<BoundPort>();

/** THE RESOLVER: one function for every made object; it answers only for an argument in the set. */
const resolver = function resolveStoreLink(given: unknown): BoundPort | undefined {
  return typeof given === 'object' && given !== null && made.has(given) ? entries.get(given)!.port : undefined;
};
Object.freeze(resolver);

/** A bound port (frozen). */
export function boundPort(store: Store, restriction: Restriction = NONE, swallows: readonly Swallowed[] = []): BoundPort {
  const p: BoundPort = { store, restriction, swallows: Object.freeze([...new Set(swallows)]) };
  // B10: `auth-ee` imports nothing from `durable`, so the staff domain's connection reaches it through the port
  // itself: one non-enumerable function under a registered symbol (never in a published type) that opens the
  // port's store, creates the staff package's tables once (package-gated, idempotent), and answers its connection.
  let staffReady: Promise<unknown> | undefined;
  Object.defineProperty(p, STORE_ENGINE, {
    enumerable: false,
    value: async (): Promise<unknown> => {
      const [{ openedStore }, { engineOf }, sql, mongo] = await Promise.all([
        import('../bundled-store.js'), import('./port.js'), import('./schema/sql.js'), import('./schema/mongo.js'),
      ]);
      const engine = engineOf(await openedStore(store));
      await (staffReady ??= (engine.family === 'sql' ? sql.sqlSchemaOps(engine) : mongo.mongoSchemaOps(engine)).ensurePackages(['staff'])
        .catch((e: unknown) => { staffReady = undefined; throw e; }));
      return engine;
    },
  });
  // B8: the workflow engine's calls. Resolved once per port: the opened store and the `via` every call carries.
  let landed: Promise<{ readonly real: Store; readonly at: { readonly via: unknown; readonly orgId?: string } }> | undefined;
  const land = () => (landed ??= (async () => {
    const { openedStore } = await import('../bundled-store.js');
    const real = await openedStore(store);
    const via = restriction === NONE ? real : Object.freeze(registerMade(Object.create(null) as object, boundPort(real, restriction, swallows), { kind: 'view', maker: 'engine' }));
    return { real, at: writeOrg(restriction).kind === 'bound' ? { via } : { via, orgId: '' } };
  })().catch((e: unknown) => { landed = undefined; throw e; }));
  const domains = new Map<string, object>();
  Object.defineProperty(p, STORE_OPS, {
    enumerable: false,
    value: (domain: string): object => {
      if (!PORT_DOMAINS.has(domain)) throw new TypeError(`@gnldev/durable: a port answers no '${String(domain)}' domain`);
      let ops = domains.get(domain);
      if (!ops) {
        ops = Object.freeze(new Proxy(Object.create(null) as object, {
          get: (_t, m) => (typeof m === 'symbol' ? undefined : async (i: Record<string, unknown> = {}) => {
            const { real, at } = await land();
            const d = (real as unknown as Record<string, Record<string, (x: unknown) => Promise<unknown>>>)[domain]!;
            if (typeof d[m] !== 'function') throw new TypeError(`@gnldev/durable: the ${domain} domain has no operation '${m}'`);
            // THE RUN-ID GATE of a birth the engine makes through the port (a stand-alone workflow's entry, a fork): the
            // engine's own, `admitRunId` (a composed family's id is begun only by its composer).
            const gated = domain === 'workflow' && (m === 'beginRun' || m === 'forkRun') && i.gate === undefined
              ? { gate: async (id: string) => { const { birthGate } = await import('../run-identity.js'); await birthGate(at.via as object, { refuseErased: false })(id); } }
              : {};
            return d[m]!({ ...i, ...gated, ...at });
          }),
        }));
        domains.set(domain, ops);
      }
      return ops;
    },
  });
  Object.freeze(p);
  ports.add(p);
  return p;
}

/**
 * @internal — puts `obj` in the set with its port, and defines the resolver on it, non-enumerable, read-only
 * and not configurable (a made object cannot be given another resolver). Called before `obj` is frozen.
 */
export function registerMade<T extends object>(obj: T, port: BoundPort, what: MadeKind): T {
  if (!ports.has(port)) throw new TypeError('@gnldev/durable: registerMade needs a port made by boundPort');
  if (made.has(obj)) throw new TypeError('@gnldev/durable: this object is already a made object');
  Object.defineProperty(obj, STORE_LINK, { value: resolver, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(obj, STORE_MADE_BRAND, { value: brand, enumerable: false, writable: false, configurable: false });
  made.add(obj);
  entries.set(obj, Object.freeze({ port, made: Object.freeze({ ...what }) as MadeKind }));
  return obj;
}

/** @internal — what a made object is (`undefined` for an object the module did not make). */
export function madeKindOf(given: unknown): MadeKind | undefined {
  return typeof given === 'object' && given !== null && made.has(given) ? entries.get(given)!.made : undefined;
}

/**
 * @internal — the version of the OTHER copy of `durable` that made `given`, when this copy did not make it but finds
 * another copy's brand on it (`'unknown version'` when that copy's brand does not answer one); `undefined` otherwise.
 * Never throws: a throwing read is no brand.
 */
export function foreignCopyOf(given: unknown): string | undefined {
  if (typeof given !== 'object' || given === null || made.has(given)) return undefined;
  let fn: unknown;
  try {
    fn = (given as Record<symbol, unknown>)[STORE_MADE_BRAND];
  } catch {
    return undefined;
  }
  if (typeof fn !== 'function' || fn === brand) return undefined;
  try {
    const v = (fn as () => unknown)();
    return typeof v === 'string' && v !== '' ? v : 'unknown version';
  } catch {
    return 'unknown version';
  }
}

/** @internal — the refusal's message for an object another copy of `durable` made, or `undefined`. */
export function foreignCopyRefusal(given: unknown, where: string): string | undefined {
  const theirs = foreignCopyOf(given);
  return theirs === undefined ? undefined : foreignCopyMessage(where, `@gnldev/durable@${theirs}`, `@gnldev/durable@${ownDurableVersion()}`);
}

/**
 * THE CONSUMER HELPER `durable` uses: the port of the object it was given, or the named refusal. The read of
 * the symbol and the call are in ONE guard: anything thrown (a Proxy whose `get` trap throws, `null` or a
 * primitive, a throwing getter) is the refusal's `cause`. An answer that is not a port this module made is
 * refused too.
 */
export function portOfGiven(given: unknown, where: string): BoundPort {
  let answer: unknown;
  try {
    const fn = (given as Record<symbol, ((g: unknown) => unknown) | undefined>)[STORE_LINK];
    // `durable` knows its own resolver: a function a developer put under the symbol is no link.
    if (fn !== undefined && fn !== resolver) throw new TypeError('the function under the link\'s symbol is not the store\'s resolver');
    answer = fn?.(given);
  } catch (thrown) {
    throw new StorePortMissingError(where, thrown, foreignCopyRefusal(given, where));
  }
  if (typeof answer !== 'object' || answer === null || !ports.has(answer as BoundPort)) throw new StorePortMissingError(where, undefined, foreignCopyRefusal(given, where));
  return answer as BoundPort;
}

/**
 * THE PLAIN CALL the two structural packages (`workflow`, `auth-ee`) copy: written with no import, so it reads
 * the link exactly as `portOfGiven` does without depending on `durable`. Its answer is the port, opaque to the
 * caller, which hands it back to the store's operations.
 */
export function structuralPortOf(given: unknown, where: string): object {
  const sym = Symbol.for('@gnldev/durable.storeLink');
  const refuse = (cause?: unknown): Error => {
    const e = new Error(`@gnldev/durable: ${where} was handed an object the store did not make (a wrapper, a copy, or a hand-made journal), `
      + 'so it has no port and nothing is read or written through it. Pass the store, one of its handles, '
      + 'toJournal(store), or a view made from them.', cause === undefined ? undefined : { cause });
    e.name = 'StorePortMissingError';
    return e;
  };
  let answer: unknown;
  try {
    answer = (given as Record<symbol, ((g: unknown) => unknown) | undefined>)[sym]?.(given);
  } catch (thrown) {
    throw refuse(thrown);
  }
  if (typeof answer !== 'object' || answer === null) throw refuse();
  return answer;
}

/** The source text of the plain call, for the structural packages to copy (B8, B10) and for a test to check the copy. */
export const STRUCTURAL_READ_SOURCE: string = structuralPortOf.toString();

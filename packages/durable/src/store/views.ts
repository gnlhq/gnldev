// THE VIEWS and THE MAKERS REGISTERED HERE (design §9f item 1, the view table and the makers table; plan 2.3a):
// each maker returns a MADE object, in the link's set, with a port BOUND TO ITS OWN RESTRICTION (link.ts,
// restriction.ts), never its source's port widened. The restriction of a view made from a view follows THE
// COMPOSITION RULE (compose.ts).
//
// These are the bound ports at the link level: a made object here carries no domain method yet. The packages
// that move today's functions (`withOrg`, `withOrgStorage`, `withSubjectJournal`, `withRootScope`, `rootJournal`,
// `toJournal`, `asReaderJournal`, `operatorJournal`, the dry run's `silent`) rewire each onto its maker here;
// the later packages' operations read the port's restriction. `composite` is not a view and gets no port (PL77e);
// `bornOnFirstWrite` is a view the store makes (`birthOnWriteView`; ruling "C4 birth trigger = (a)", 3 Dec 2026,
// replacing PL77d's portless Proxy); `withSubjectMemory` is not a view of a store (PL84b).
import { StoreViewRefusedError } from './errors.js';
import { compose, type OuterLayer } from './compose.js';
import { boundPort, madeKindOf, portOfGiven, registerMade, STORE_LINK, type BoundPort, type MadeKind } from './link.js';
import type { Store } from './port.js';
import { describeRestriction, NONE, type Restriction } from './restriction.js';

/** The handles of a store, by today's `Storage` member names (their types keep their names: K7–K11, K12). */
export const STORE_HANDLES = ['runs', 'meta', 'memory', 'vectors', 'work', 'cache'] as const;
export type StoreHandleName = (typeof STORE_HANDLES)[number];
/** `processLiveness` is a process's, not an organization's: through an organization's storage it is the store's. */
export type HandleName = StoreHandleName | 'processLiveness';

const made = (port: BoundPort, what: MadeKind): object => Object.freeze(registerMade(Object.create(null) as object, port, what));

/** @internal — the store becomes a made object with the raw port (NONE). openStore calls it before it freezes the store. */
export function linkStore(store: Store): void {
  registerMade(store, boundPort(store, NONE), { kind: 'store' });
}

const handles = new WeakMap<object, Map<HandleName, object>>();

/** A handle of a store or of an organization's storage: the same object each time, with its parent's port. */
export function handleOf(given: unknown, name: HandleName): object {
  const port = portOfGiven(given, `the ${name} handle`);
  const what = madeKindOf(given)!;
  if (what.kind !== 'store' && what.kind !== 'org-storage') {
    throw new StoreViewRefusedError(`the ${name} handle`, describeRestriction(port.restriction), 'only a store or an organization\'s storage has handles.');
  }
  if (name !== 'processLiveness' && !(STORE_HANDLES as readonly string[]).includes(name)) {
    throw new StoreViewRefusedError(`the ${String(name)} handle`, 'a store', `a store's handles are ${STORE_HANDLES.join(', ')} and processLiveness.`);
  }
  let byName = handles.get(given as object);
  if (!byName) handles.set(given as object, (byName = new Map()));
  let h = byName.get(name);
  if (!h) {
    // The handle counts as its parent; `processLiveness` stays the store's (the raw port) under an organization.
    const hp = name === 'processLiveness' ? portOfGiven(port.store, 'processLiveness') : port;
    h = made(hp, { kind: 'handle', name, of: what.kind });
    byName.set(name, h);
  }
  return h;
}

// Today's refusals of an organization id and a subject, with today's messages.
function checkOrgId(orgId: string): void {
  if (!orgId || orgId.includes(':')) throw new Error(`@gnldev/durable: invalid orgId '${orgId}' — must be non-empty and must not contain ':'`);
}

function composed(given: unknown, port: BoundPort, add: OuterLayer, what: MadeKind): object {
  const c = compose(port.restriction, add);
  if (c.kind === 'same') return given as object;
  return made(boundPort(port.store, c.restriction, port.swallows), what);
}

/** `withOrg(journal, o)`: `org_id = :o` on every operation; the pairs as THE COMPOSITION RULE says. */
export function orgView(given: unknown, orgId: string): object {
  const port = portOfGiven(given, 'withOrg');
  checkOrgId(orgId);
  return composed(given, port, { outer: 'withOrg', orgId }, { kind: 'view', maker: 'withOrg' });
}

/** `withOrgStorage(storage, o)`: a store only; its handles are bound to `o`, `processLiveness` stays the store's. */
export function orgStorageView(given: unknown, orgId: string): object {
  const port = portOfGiven(given, 'withOrgStorage');
  const what = madeKindOf(given)!;
  if (what.kind !== 'store' && what.kind !== 'org-storage') {
    throw new StoreViewRefusedError('withOrgStorage', describeRestriction(port.restriction),
      'it is not a store (a journal, a handle or a view). Pass the store itself: withOrgStorage(store, orgId).');
  }
  if (what.kind === 'store') checkOrgId(orgId);
  const c = compose(port.restriction, { outer: 'withOrgStorage', orgId });
  if (c.kind === 'same') return given as object;
  return made(boundPort(port.store, c.restriction, port.swallows), { kind: 'org-storage', orgId });
}

/** `withRootScope(journal)`: `org_id = ''` on every operation; a root view (or a person's over one) comes back as it is. */
export function rootView(given: unknown): object {
  const port = portOfGiven(given, 'withRootScope');
  return composed(given, port, { outer: 'withRootScope' }, { kind: 'view', maker: 'withRootScope' });
}

/** `withSubjectJournal(journal, s, { root? })`: reads through the person's runs; writes to the parent's organization. */
export function personView(given: unknown, subject: string, opts: { readonly root?: boolean } = {}): object {
  const port = portOfGiven(given, 'withSubjectJournal');
  // Today's message (`subject-view.ts`), unchanged.
  if (!subject) throw new Error('@gnldev/durable: withSubjectJournal needs a non-empty subject');
  return composed(given, port, { outer: 'withSubjectJournal', subject, root: opts.root === true }, { kind: 'view', maker: 'withSubjectJournal' });
}

/**
 * `rootJournal(arg, fn)`, the scheduler's entry guard (not a view): the port of `arg`, refused when it is bound
 * to an organization other than `''` or to a person, with today's two messages; a root view's port passes.
 */
export function rootJournalPort(arg: unknown, fn: string): BoundPort {
  const port = portOfGiven(arg, `@gnldev/scheduler: ${fn}`);
  const org = port.restriction.layers.find((l) => l.kind === 'org');
  if (org) {
    throw new Error(
      `@gnldev/scheduler: ${fn} was handed organization '${(org as { orgId: string }).orgId}''s journal — triggers live in the ROOT journal, which the poller reads. ` +
        "Pass the root journal and set the trigger's `orgId` (or `caller: user(id, orgId)`) instead.",
    );
  }
  if (port.restriction.layers.some((l) => l.kind === 'person')) {
    throw new Error(`@gnldev/scheduler: ${fn} was handed an end user's view of the journal — the scheduler reads and writes the raw root journal.`);
  }
  return port;
}

/** `toJournal(source)`: a made object of its own, with its SOURCE's port (store, handle or view). */
export function journalBridge(given: unknown): object {
  const port = portOfGiven(given, 'toJournal');
  return made(port, { kind: 'journal' });
}

// Today's `asReaderJournal` Proxy reads every member through, bound to the target. The link's symbol is read
// through UNBOUND: the target's property is not configurable, so the Proxy must hand back the same value.
function forwarding<T extends object>(target: T, own: (prop: string | symbol) => { value: unknown } | undefined): T {
  return new Proxy(target, {
    get(t, prop) {
      if (prop === STORE_LINK) return Reflect.get(t, prop, t);
      const o = own(prop);
      if (o) return o.value;
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

/**
 * `asReaderJournal(journal)`: the given object itself, except for a store's `runs` handle (the one object with
 * `listRuns` and no `listRunsPaged`), for which it is today's forwarding Proxy: a made object whose port is ITS
 * SOURCE'S PORT under its source's restriction and nothing else (writes pass, as today).
 */
export function readerJournal<T>(given: T): T {
  const what = madeKindOf(given);
  if (!what || what.kind !== 'handle' || what.name !== 'runs' || what.of !== 'store') return given;
  const port = portOfGiven(given, 'asReaderJournal');
  const proxy = forwarding(given as object, () => undefined);
  registerMade(proxy, port, { kind: 'reader' });
  return proxy as T;
}

/** `operatorJournal(journal)`: `asReaderJournal(journal)` and nothing else. */
export function operatorJournalOf<T>(given: T): T {
  return readerJournal(given);
}

/**
 * A primitive's BIRTH-ON-FIRST-WRITE view (run-identity.ts `bornOnFirstWrite`; ruling "C4 birth trigger = (a)",
 * 3 Dec 2026): every member its source's, except the members `own` answers (the writes, which birth the run first).
 * A made object whose port is ITS SOURCE'S PORT under its source's restriction, so what the primitive reads through
 * it (a domain operation) reaches the same store as its source. It stays until the primitives' first writes are
 * store operations of their own (B4, B5). Over an object with no port it is a Proxy with no port either.
 */
export function birthOnWriteView<T extends object>(given: T, own: (prop: string | symbol) => { value: unknown } | undefined): T {
  const proxy = forwarding(given, own);
  if (madeKindOf(given) === undefined) return proxy;
  registerMade(proxy, portOfGiven(given, 'a primitive\'s journal'), { kind: 'view', maker: 'bornOnFirstWrite' });
  return proxy;
}

/**
 * The processor dry run's `silent` (`run.ts`): a Proxy that answers `undefined` to `get` and does nothing on
 * `put`, every other member its source's. A made object whose port SWALLOWS `get` and `put` and passes every
 * other method to its source's port under its source's restriction. Over an object with no port it is a
 * Proxy with no port either (refused where it is used).
 */
export function silentView<T extends object>(given: T): T {
  const proxy = forwarding(given, (prop) => (prop === 'get' ? { value: async () => undefined } : prop === 'put' ? { value: async () => {} } : undefined));
  if (madeKindOf(given) === undefined) return proxy;
  const port = portOfGiven(given, 'the dry run');
  registerMade(proxy, boundPort(port.store, port.restriction, [...port.swallows, 'get', 'put']), { kind: 'silent' });
  return proxy;
}

/** `scopeConfigToOrg(config, o)`: `withOrgStorage` of its storage, or `withOrg(asReaderJournal(journal), o)`. */
export function scopeConfigView(config: { readonly storage: unknown } | { readonly journal: unknown }, orgId: string): object {
  if ('storage' in config) return orgStorageView(config.storage, orgId);
  return orgView(readerJournal(config.journal), orgId);
}

/** A made object's restriction (the port's), for a test or an operation. */
export function restrictionOf(given: unknown, where: string): Restriction {
  return portOfGiven(given, where).restriction;
}

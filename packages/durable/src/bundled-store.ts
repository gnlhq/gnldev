// B1: THE BUNDLED STORES OPEN THE NEW STORE LAYER (plan B1; section 2.3a THE PORT BESIDE THE CLASS, THE
// STRUCTURAL LINK, THE HANDLES).
//
// Each bundled store class (Postgres, MySQL, SQLite, libsql, MongoDB, in-memory) and `InMemoryJournal` is a MADE
// object of the store layer (store/link.ts): its constructor puts the instance, and each handle it makes
// (`runs`, `memory`, `vectors`, `work`, `cache`, `meta`), in the link's set beside ONE bound port. The port is
// not a declared member of any class (PL41: no published declaration changes before B18); it is found only
// through the link's symbol, by `portOfGiven(given)`.
//
// The port's store is opened by `openStore`, which is async while a constructor is not: the port carries a
// LAZY STORE (`lazyStore` below) whose operations open the store on first use and are then the opened store's.
// `openedStore(port.store)` gives the opened store itself (what `engineOf` knows).
//
// WHERE EACH CLASS'S STORE IS (B18): in the CONFIGURED database itself — the Postgres database (its schema), the
// MySQL/MariaDB database, the MongoDB database, the SQLite or libsql file — with no side database; the classes create
// none of 0.18's tables. An in-memory class, a SQLite `:memory:`/'' path, a remote libsql URL and a Postgres pool that
// does not say where it connects hold an in-memory store for the instance. THE 0.18 REFUSAL (PL65l, CHANGELOG A11):
// a database that holds 0.18's tables is refused with `StoreUpgradeRequiredError` before anything is created, until
// `gnl upgrade` carries it in place.
import { keyBytes } from './store/keys.js';
import { boundPort, madeKindOf, portOfGiven, registerMade, STORE_LINK, type BoundPort, type MadeKind } from './store/link.js';
// The opening modules are imported when a store opens, not at load: this module is loaded by `journal.ts`, and
// the store layer's modules reach back into the engine's (a load-time cycle).
import type { MongoEngine } from './store/mongo-engine.js';
import type { OpenStoreOptions } from './store/open.js';
import type { Engine, Store, StoreKind } from './store/port.js';
import { NONE } from './store/restriction.js';
import type { SqlEngine } from './store/sql-dialect/dialect.js';
import { StoreUpgradeRequiredError } from './store/errors.js';
import { CLASHING_TABLES, CORE_CLASHING_TABLES, legacyName } from './store/upgrade/names.js';
import { orgStorageView, orgView, personView, rootView } from './store/views.js';

export { StoreUpgradeRequiredError };

// ── THE LAZY STORE ──────────────────────────────────────────────────────────────────────────────────────

const DOMAINS = [
  'schema', 'owners', 'admission', 'toolCalls', 'steps', 'endings', 'messages', 'metrics', 'lineage', 'records',
  'cancel', 'workflow', 'queue', 'scheduler', 'system', 'events', 'memory', 'reads', 'erasure', 'adoption',
] as const;

interface Lazy {
  open(): Promise<Store>;
  readonly opened: () => Store | undefined;
  close(): Promise<void>;
}
const lazies = new WeakMap<object, Lazy>();
/** An opened store → the lazy store that opened it: a port may name either, and they are one store. */
const lazyOf = new WeakMap<object, object>();

/** A store whose operations open it (once; a failed open is not memoised) and are then the opened store's. */
export function lazyStore(kind: StoreKind, open: () => Promise<Store>, pingUnopened = false): Store {
  let pending: Promise<Store> | undefined;
  let real: Store | undefined;
  let closed = false;
  const lazy: Lazy = {
    open() {
      if (closed) return Promise.reject(new Error('@gnldev/durable: this store is closed.'));
      if (!pending) {
        const p = open().then((s) => { if (!lazyOf.has(s)) lazyOf.set(s, store); return (real = s); });
        pending = p;
        p.catch(() => { if (pending === p) pending = undefined; });
      }
      return pending;
    },
    opened: () => real,
    async close() {
      closed = true;
      const p = pending;
      pending = undefined;
      if (p) await (await p.catch(() => undefined))?.close();
    },
  };
  const domain = (d: string): object => new Proxy(Object.create(null) as object, {
    get: (_t, m) => (typeof m === 'symbol' ? undefined
      : async (...args: unknown[]) => {
        const s = (await lazy.open()) as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>;
        return s[d]![m]!(...args);
      }),
  });
  const store = { kind } as Record<string, unknown>;
  for (const d of DOMAINS) store[d] = domain(d);
  Object.defineProperty(store, 'keys', {
    enumerable: true,
    get: () => {
      if (!real) throw new Error('@gnldev/durable: the store is not open yet; await openedStore(port.store) first.');
      return real.keys;
    },
  });
  store.ping = async () => {
    if (closed) throw new Error('@gnldev/durable: this store is closed.');
    if (pingUnopened && !real) return;
    await (await lazy.open()).ping();
  };
  store.close = () => lazy.close();
  Object.freeze(store);
  lazies.set(store, lazy);
  return store as unknown as Store;
}

/** The opened store behind a port's store (a lazy store is opened here; a store from `openStore` is itself). */
export function openedStore(store: Store): Promise<Store> {
  const l = lazies.get(store);
  return l ? l.open() : Promise.resolve(store);
}

/** Whether a lazy store has been opened (a store from `openStore` always is). */
export function isStoreOpened(store: Store): boolean {
  const l = lazies.get(store);
  return l ? l.opened() !== undefined : true;
}

// ── THE LINK OF A BUNDLED CLASS ─────────────────────────────────────────────────────────────────────────

export interface BundledLink {
  readonly port: BoundPort;
  /** Opens the port's store (at the class's boot); the opened store. */
  open(): Promise<Store>;
  /** Closes the port's store, if it was opened. */
  close(): Promise<void>;
  /** The store is opened on the class's own database (a server store), which no longer holds today's tables. */
  readonly server: boolean;
}
const links = new WeakMap<object, BundledLink>();

/**
 * The constructor's registration: the instance is a made object (a SUBCLASS instance too, PL82h: the base class
 * registers the `this` it builds) with a port over `store`. An instance already registered (a subclass whose base
 * did it) keeps its link.
 */
export function linkBundled(instance: object, store: Store, server = false, what: MadeKind = { kind: 'store' }): BundledLink {
  const had = links.get(instance);
  if (had) return had;
  const port = boundPort(store, NONE);
  registerMade(instance, port, what);
  const link: BundledLink = { port, server, open: () => openedStore(store), close: () => store.close() };
  links.set(instance, link);
  return link;
}

// ── THE UPGRADE'S TARGET (B18) ──────────────────────────────────────────────────────────────────────────

/** The configured database of a bundled class, by its port's store: where `storage.upgrade()` finds the 0.18 tables. */
const upgradeTargets = new WeakMap<object, OpenStoreOptions>();

/**
 * B18: a bundled class names the database its configured connection reaches (`gnl upgrade` brings THAT database's
 * 0.18 tables to the new store, A15). Kept by the port's store, so the class, its handles and every view made from
 * them (`toJournal`, `withRootScope`) find it. A class with nothing to upgrade (an in-memory database, a pool that
 * says nowhere) names none.
 */
export function setUpgradeTarget(instance: object, target: OpenStoreOptions): void {
  const link = links.get(instance);
  if (link) upgradeTargets.set(link.port.store, target);
}

/** @internal — the configured database of the bundled class `given` belongs to, or undefined (nothing to upgrade). */
export function upgradeTargetOf(given: unknown): OpenStoreOptions | undefined {
  return upgradeTargets.get(portIfAny(given)?.store as object);
}

/** A link over a port another made object already carries (`InMemoryStorage` over its journal's store). */
export function linkBundledTo(instance: object, port: BoundPort, what: MadeKind = { kind: 'store' }): BundledLink {
  const had = links.get(instance);
  if (had) return had;
  registerMade(instance, port, what);
  const link: BundledLink = { port, server: false, open: () => openedStore(port.store), close: async () => undefined };
  links.set(instance, link);
  return link;
}

/** @internal — the link a bundled instance was given in its constructor. */
export function bundledLinkOf(instance: object): BundledLink | undefined {
  return links.get(instance);
}

const HANDLE_NAMES = ['runs', 'memory', 'vectors', 'work', 'cache', 'meta'] as const;

/** THE HANDLES (PL69a): each handle the instance holds is a made object with the instance's port. */
export function linkHandles(instance: object, of: 'store' | 'org-storage' = 'store'): void {
  const port = portOfGiven(instance, 'a store\'s handles');
  for (const name of HANDLE_NAMES) {
    const h = (instance as Record<string, unknown>)[name];
    if (typeof h !== 'object' || h === null || madeKindOf(h) !== undefined || Object.isFrozen(h)) continue;
    registerMade(h, port, { kind: 'handle', name, of });
    if (name === 'runs' && of === 'store') runsOf.set(port.store, h);
  }
}
/** Each store's own `runs` handle: what answers for the store's liveness (`processLiveness`), whatever handle asks. */
const runsOf = new WeakMap<object, object>();
/** @internal */
export const runsHandleOf = (given: unknown): object | undefined => {
  const id = storeIdentityOf(given);
  return id && runsOf.get(id);
};

/** A port's answer, or undefined for an object with none (no throw: today's callers keep their behaviour). */
export function portIfAny(given: unknown): BoundPort | undefined {
  if (madeKindOf(given) === undefined) return undefined;
  return portOfGiven(given, 'the store');
}

/**
 * WHICH STORE `given` IS A HANDLE OF, as one object: the same for the storage, its `runs` and every other handle, `toJournal`
 * of any of them, an organization's or a person's view, and a view of a view. By the port, never by the handle's own identity.
 * `undefined` for an object with no port. A second storage opened on the same database is another store: it has its own
 * connection and its own liveness, and is judged as another process is.
 */
export function storeIdentityOf(given: unknown): object | undefined {
  const store = portIfAny(given)?.store;
  return store === undefined ? undefined : lazyOf.get(store) ?? store;
}

/** `toJournal(source)`: the bridge is a made object of its own with its SOURCE's port (D:7578-7581). */
export function linkJournalBridge(bridge: object, source: unknown): void {
  const port = portIfAny(source);
  if (port && madeKindOf(bridge) === undefined) registerMade(bridge, port, { kind: 'journal' });
}

/**
 * `withOrgStorage(storage, o)`: the organization's storage and each of its handles are made objects with the
 * port bound to `o` (the view table's `withOrgStorage` row, views.ts `orgStorageView`).
 */
export function linkOrgStorage(out: object, storage: unknown, orgId: string): void {
  if (madeKindOf(storage) === undefined || madeKindOf(out) !== undefined) return;
  const view = orgStorageView(storage, orgId);
  const port = portOfGiven(view, 'withOrgStorage');
  registerMade(out, port, { kind: 'org-storage', orgId });
  linkHandles(out, 'org-storage');
}

/**
 * `withOrg(journal, o)`: the organization's journal is a made object with the port bound to `o` when its source
 * has a port (the view table's `withOrg` row, views.ts `orgView`); a source with none leaves it unlinked.
 */
export function linkOrgJournal(out: object, source: unknown, orgId: string): void {
  if (madeKindOf(source) === undefined || madeKindOf(out) !== undefined) return;
  const port = portOfGiven(orgView(source, orgId), 'withOrg');
  registerMade(out, port, { kind: 'view', maker: 'withOrg' });
}

/**
 * The link's own property of a made source, for a Proxy view over it (`withRootScope`'s `hidingView`) to answer it
 * as its target does: a Proxy must report a non-configurable property's own value. Empty for a source with no port.
 */
export function linkMarkOf(source: unknown): Record<symbol, unknown> {
  return madeKindOf(source) === undefined ? {} : { [STORE_LINK]: (source as Record<symbol, unknown>)[STORE_LINK] };
}

/**
 * `withRootScope(journal)`: the root's view is a made object with the ROOT view's port (`org_id = ''` on every
 * operation; the view table's `withRootScope` row, views.ts `rootView`) when its source has a port; a source with
 * none leaves it unlinked, so a store read through it is refused as through its source.
 */
export function linkRootView(out: object, source: unknown): void {
  if (madeKindOf(source) === undefined || madeKindOf(out) !== undefined) return;
  const port = portOfGiven(rootView(source), 'withRootScope');
  registerMade(out, port, { kind: 'view', maker: 'withRootScope' });
}

/**
 * `withSubjectJournal(journal, s, { root? })`: the person's view is a made object with the PERSON view's port (reads
 * only through the person's runs, writes to the parent's organization; the view table's `withSubjectJournal` rows,
 * views.ts `personView`) when its source has a port; a source with none leaves it unlinked, so a store read through
 * it is refused as through its source.
 */
export function linkPersonView(out: object, source: unknown, subject: string, opts: { readonly root?: boolean } = {}): void {
  if (madeKindOf(source) === undefined || madeKindOf(out) !== undefined) return;
  const port = portOfGiven(personView(source, subject, opts), 'withSubjectJournal');
  registerMade(out, port, { kind: 'view', maker: 'withSubjectJournal' });
}

// ── OPENING ─────────────────────────────────────────────────────────────────────────────────────────────

/** THE KEY's measure (A4), at a boot that opens no server store: a configured `GNL_HMAC_KEY` under 32 bytes refuses. */
export function checkConfiguredKey(): void {
  const k = process.env.GNL_HMAC_KEY;
  if (k !== undefined && k !== '') keyBytes(k, 'GNL_HMAC_KEY');
}

/** The in-memory store held for an instance (the in-memory classes, SQLite, a pool that says nowhere). */
export function inMemoryStore(driver?: 'node:sqlite' | 'libsql'): Store {
  // An in-memory database is never unreachable: its `ping` answers without opening it (`/ready` on such a store).
  return lazyStore('sqlite', async () => (await import('./store/open.js')).openStore({ kind: 'sqlite', path: ':memory:', ...(driver ? { driver } : {}), warn: () => undefined }), true);
}

/** The renamed form of each clashing table (`gnl_legacy018_runs`): there only while an upgrade has not dropped it. */
const RENAMED_TABLES: readonly string[] = CLASHING_TABLES.map((t) => legacyName(t));

/** The store's step catalog (`schema_migrations`): an upgrade from 0.18 records its steps there. */
const CATALOG = 'gnl_schema_migrations';

/** What the 0.18 refusal finds: 0.18's own tables, the renamed ones an upgrade left (both in name order), and whether the step catalog is there. */
interface LegacyFound { readonly tables018: string[]; readonly renamed: string[]; readonly catalog: boolean }

async function sqlLegacyTables(e: SqlEngine): Promise<LegacyFound> {
  // One statement for every clashing name, its renamed form and the step catalog (each table there, and whether it has
  // today's `org_id`): this runs at every open, on a connection of its own, and was two catalog statements per name (18
  // on MySQL, MariaDB and Postgres).
  const all = [...CLASHING_TABLES, ...RENAMED_TABLES, CATALOG];
  const names = all.map((_, i) => `$${i + 1}`).join(', ');
  const sql = e.dialect.name === 'sqlite'
    ? `SELECT m.name AS t, (SELECT COUNT(*) FROM pragma_table_info(m.name) p WHERE p.name = 'org_id') AS has_org FROM sqlite_master m WHERE m.type = 'table' AND m.name IN (${names})`
    : (() => {
      const schema = e.dialect.name === 'postgres' ? 'current_schema()' : 'DATABASE()';
      return `SELECT t.table_name AS t, (SELECT COUNT(*) FROM information_schema.columns c WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.column_name = 'org_id') AS has_org `
        + `FROM information_schema.tables t WHERE t.table_schema = ${schema} AND t.table_name IN (${names})`;
    })();
  const rows = (await e.query(sql, all)).rows as Array<Record<string, unknown>>;
  const there = new Set(rows.map((r) => String(r.t)));
  const legacy = new Set(rows.filter((r) => Number(r.has_org) === 0).map((r) => String(r.t)));
  return { tables018: CLASHING_TABLES.filter((t) => legacy.has(t)), renamed: RENAMED_TABLES.filter((t) => there.has(t)), catalog: there.has(CATALOG) };
}

async function mongoLegacyTables(e: MongoEngine): Promise<LegacyFound> {
  const found: string[] = [];
  const renamed: string[] = [];
  let catalog = false;
  for (const c of await e.db.listCollections({ name: { $in: [...CLASHING_TABLES, ...RENAMED_TABLES, CATALOG] } }).toArray() as Array<{ name: string; options?: { validator?: unknown } }>) {
    if (c.name === CATALOG) catalog = true;
    else if (RENAMED_TABLES.includes(c.name)) renamed.push(c.name);
    else if (!c.options?.validator) found.push(c.name);
  }
  return { tables018: found.sort(), renamed: renamed.sort(), catalog };
}

/**
 * THE UNFINISHED UPGRADE: an upgrade from 0.18 has started once its rename has (a renamed table is there, or the step
 * `legacy-rename` is recorded) and has finished once `legacy-drop` is recorded done, or once `legacy-journal-delete` is
 * (it runs only after every mover) and `legacy-runs` deferred records, for which `legacy-drop` keeps the renamed tables
 * on purpose. In between the store is not served: a store killed mid-upgrade would serve with records not moved yet (a
 * run's tombstone among them, so an id 0.18 refused would run again).
 */
async function upgradeUnfinished(e: Engine, found: LegacyFound): Promise<boolean> {
  if (!found.catalog) return found.renamed.length > 0;
  const STEPS = ['legacy-rename', 'legacy-runs', 'legacy-journal-delete', 'legacy-drop'];
  const steps = new Map<string, { state: unknown; detail: unknown }>();
  if (e.family === 'mongo') {
    for (const r of await e.db.collection(CATALOG).find({ step: { $in: STEPS } }).toArray()) steps.set(String(r.step), { state: r.state, detail: r.detail });
  } else {
    const d = e.dialect;
    const marks = STEPS.map((_, i) => `$${i + 1}`).join(', ');
    for (const r of (await e.query(`SELECT step, state, detail FROM ${d.table('schema_migrations')} WHERE step IN (${marks})`, STEPS)).rows) {
      steps.set(String(d.readText(r.step)), { state: d.readText(r.state), detail: d.readText(r.detail) });
    }
  }
  const done = (s: string) => steps.get(s)?.state === 'done';
  if (!found.renamed.length && !done('legacy-rename')) return false;
  if (done('legacy-drop')) return false;
  if (!done('legacy-journal-delete') || !done('legacy-runs')) return true;
  let deferred: unknown;
  try { deferred = (JSON.parse(String(steps.get('legacy-runs')?.detail ?? '{}')) as { deferred?: unknown }).deferred; } catch { deferred = undefined; }
  return !(deferred && typeof deferred === 'object' && Object.keys(deferred).length > 0);
}

/**
 * Refuses a database that holds 0.18's tables (a clashing name in 0.18's shape), an unfinished upgrade's, or rows a 0.18
 * process wrote into tables of its own after the upgrade, before anything is created.
 */
async function refuse018(options: OpenStoreOptions, label: string): Promise<void> {
  let e: Engine;
  switch (options.kind) {
    case 'postgres': e = await (await import('./store/sql-dialect/postgres.js')).openPostgres({ ...(options.pool ? { pool: options.pool } : { connectionString: options.connectionString }), poolSize: 1, warn: () => undefined }); break;
    case 'mysql':
    case 'mariadb': e = await (await import('./store/sql-dialect/mysql.js')).openMysql({ ...(options.pool ? { pool: options.pool } : { connectionString: options.connectionString }), poolSize: 1, warn: () => undefined }); break;
    case 'mongodb': e = await (await import('./store/mongo-engine.js')).openMongo({ connectionString: options.connectionString, database: options.database }); break;
    case 'sqlite': e = await (await import('./store/sql-dialect/sqlite.js')).openSqlite({ path: options.path, ...(options.driver ? { driver: options.driver } : {}) }); break;
    default: return;
  }
  try {
    const found = e.family === 'sql' ? await sqlLegacyTables(e) : await mongoLegacyTables(e);
    if (found.tables018.length) {
      // Only here, never on a normal open: a store that records its format and has no unfinished upgrade is this
      // version's, and a table of 0.18's shape in it was left by a 0.18 process that still ran (upgrade/stray.ts). An
      // empty one is no reason to refuse; one with rows is, until `gnl upgrade` has set it aside.
      const { recordedFormat } = await import('./store/upgrade/format-2.js');
      const recorded = typeof (await recordedFormat(e)) === 'number';
      const core = found.tables018.filter((t) => CORE_CLASHING_TABLES.includes(t));
      if (recorded && core.length) throw new StoreUpgradeRequiredError(label, core, false, 'replaced');
      if (!recorded || await upgradeUnfinished(e, found)) throw new StoreUpgradeRequiredError(label, found.tables018);
      const { withRows } = await import('./store/upgrade/stray.js');
      const held = await withRows(e, found.tables018);
      if (held.length) throw new StoreUpgradeRequiredError(label, held, false, 'written-after');
      return;
    }
    if (await upgradeUnfinished(e, found)) throw new StoreUpgradeRequiredError(label, found.renamed, true);
  } finally {
    await e.close().catch(() => undefined);
  }
}

// ── THE STORE IN THE CONFIGURED DATABASE (B18) ──────────────────────────────────────────────────────────

/** A SQLite or libsql path as a local file, or undefined for an in-memory or remote one. */
export function sqliteFileOf(path: string): string | undefined {
  if (path === '' || path === ':memory:') return undefined;
  let p = path;
  if (p.startsWith('file:')) {
    p = p.slice('file:'.length).split('?')[0]!;
    if (p.startsWith('//')) p = p.slice(2);
    if (p === '' || p === ':memory:') return undefined;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return undefined;
  return p;
}

/** A server store's port: the new store in the class's configured database, opened after the 0.18 refusal looked at it. */
export function serverStore(options: OpenStoreOptions, label: string): Store {
  const kind: StoreKind = options.kind === 'mongodb' ? 'mongodb' : options.kind === 'sqlite' ? 'sqlite' : options.kind;
  return lazyStore(kind, async () => {
    // THE KEY first, before any connection (as openStore does); then the 0.18 refusal, before anything is created.
    checkConfiguredKey();
    await refuse018(options, label);
    return (await import('./store/open.js')).openStore(options);
  });
}

/**
 * A SQLite or libsql store's port: the new store in the file at `path` (in memory for an in-memory or remote one), on
 * the class's driver (node:sqlite for SqliteStorage, the libSQL driver for LibsqlStorage).
 */
export function sqliteStore(path: string, driver: 'node:sqlite' | 'libsql' = 'node:sqlite'): Store {
  const file = sqliteFileOf(path);
  if (file === undefined) return inMemoryStore(driver);
  // A local file is never unreachable: an unopened file answers `ping` without opening it, as an in-memory store does
  // (opening makes the design's tables, longer than `/ready`'s budget on a fresh file); its first use opens it.
  return lazyStore('sqlite', async () => {
    checkConfiguredKey();
    await refuse018({ kind: 'sqlite', path: file, driver, warn: () => undefined }, driver === 'libsql' ? 'libSQL' : 'SQLite');
    return (await import('./store/open.js')).openStore({ kind: 'sqlite', path: file, driver, warn: () => undefined });
  }, true);
}

/**
 * Postgres: the connection string a pool's own options name (`connectionString`, else its host fields). The pool's
 * session `options` (e.g. `-c search_path=tenant_a`) travel with it: without them the store's own pool would open on
 * the database's default schema while the pool's tables live in another — two tenants' stores on one table set.
 */
export function postgresTarget(given: string | undefined, pool: unknown): string | undefined {
  if (given) return given;
  const o = (pool as { options?: Record<string, unknown> } | undefined)?.options;
  if (!o) return undefined;
  let url: string;
  if (typeof o.connectionString === 'string' && o.connectionString) url = o.connectionString;
  else {
    if (typeof o.host !== 'string' || !o.host) return undefined;
    const auth = o.user ? `${encodeURIComponent(String(o.user))}${o.password !== undefined ? `:${encodeURIComponent(String(o.password))}` : ''}@` : '';
    url = `postgres://${auth}${o.host}${o.port ? `:${String(o.port)}` : ''}/${encodeURIComponent(String(o.database ?? ''))}`;
  }
  if (typeof o.options !== 'string' || !o.options || /[?&]options=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}options=${encodeURIComponent(o.options)}`;
}

/**
 * `compact({ full? })` of a server store opened on the new layer: every table of the schema (PL79k), with
 * today's `full` meaning (Postgres `VACUUM FULL`, MySQL `OPTIMIZE TABLE`).
 */
export async function compactStore(store: Store, full: boolean): Promise<{ reclaimedBytes: number }> {
  const { engineOf } = await import('./store/port.js');
  const e = engineOf(await openedStore(store));
  if (e.family !== 'sql') return { reclaimedBytes: -1 };
  const schema = e.dialect.name === 'postgres' ? 'current_schema()' : 'DATABASE()';
  const tables = (await e.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ${schema} AND table_type = 'BASE TABLE' ORDER BY 1`)).rows
    .map((r) => String((r as Record<string, unknown>).t ?? (r as Record<string, unknown>).TABLE_NAME));
  for (const t of tables) {
    await e.query(e.dialect.name === 'postgres' ? `VACUUM ${full ? 'FULL ' : ''}${e.dialect.id(t)}` : `OPTIMIZE TABLE ${e.dialect.id(t)}`);
  }
  return { reclaimedBytes: -1 };
}

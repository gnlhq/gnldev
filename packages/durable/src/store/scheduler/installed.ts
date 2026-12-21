// Which package-gated tables a store holds, read once per connection (the schema's catalog) and kept: a run's
// removal deletes its `trigger_fires` rows only where the scheduler's tables exist, and "release held runs" reads an
// owner package's tables only where they exist. The catalog is read at the first need, after `openStore` created the
// packages it was given, and again after every `ensurePackages` here (whoever created the tables); a package another
// process creates later, unasked here, is seen by a store opened after it (stated).
import type { MongoEngine } from '../mongo-engine.js';
import type { SqlEngine } from '../sql-dialect/dialect.js';

/**
 * The transaction with a lock record that lists each row ONCE, in the place it was first locked (a row this
 * transaction holds already, by its FOR UPDATE read or an earlier write, is not noted again; a shared lock taken
 * exclusive later is). The paths' helpers (the marks, A6's cancel inside) are given the same transaction.
 */
export function onceLocked<T extends { readonly locks: { note(table: string, key: readonly unknown[], mode: 'shared' | 'exclusive'): void } }>(q: T): T {
  const held = new Map<string, 'shared' | 'exclusive'>();
  const base = q.locks;
  const locks = Object.create(base) as T['locks'];
  (locks as { note: T['locks']['note'] }).note = (table, key, mode) => {
    const k = `${table}\u0000${JSON.stringify(key, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`;
    const had = held.get(k);
    if (had === 'exclusive' || had === mode) return;
    held.set(k, mode);
    base.note(table, key, mode);
  };
  return Object.create(q, { locks: { value: locks } }) as T;
}

const cache = new WeakMap<object, Promise<ReadonlySet<string>>>();

/** A package's tables were created on this connection (`ensurePackages`): the next need reads the catalog again. */
export function forgetTablesOf(engine: object): void {
  cache.delete(engine);
}

/** The tables a catalog just read on this connection holds (`ensurePackages` on a store it found complete): the next need reads them from here. */
export function rememberTablesOf(engine: object, tables: ReadonlySet<string>): void {
  cache.set(engine, Promise.resolve(tables));
}

export function tablesOf(engine: SqlEngine | MongoEngine): Promise<ReadonlySet<string>> {
  let p = cache.get(engine);
  if (!p) {
    p = engine.family === 'sql'
      ? engine.catalog(engine.query).then((c) => c.tables)
      : (engine.db.listCollections({}, { nameOnly: true }).toArray() as Promise<{ name: string }[]>)
        .then((cs) => new Set(cs.map((c) => String(c.name)).filter((n) => n.startsWith('gnl_')).map((n) => n.slice(4))));
    p.catch(() => cache.delete(engine));
    cache.set(engine, p);
  }
  return p;
}

// The store's statements, counted on the local legs (PL135, review finding 5).
//
// A run's birth/admission, limits, run lock, model choice and thread owner/turn moved from Journal keys onto the
// store layer (`src/store/`), reached through the journal's port. A counter on the Journal's methods (own-journal.ts)
// does not see that work, so a cost test counts the store's statements beside the Journal's calls.
//
// WHERE: the in-memory classes and SqliteStorage hold their store in a SQLite database of its own (bundled-store.ts:
// `:memory:`, or the side file next to a SQLite file), on a connection of its own (store/sql-dialect/sqlite.ts
// `openSqlite`). That connection prepares every statement it sends (`run()`: `db.prepare(text)`, then ONE `all` or
// `run`; no statement cache) and sends BEGIN IMMEDIATE / COMMIT / ROLLBACK through `db.exec`. So the counter hooks
// `node:sqlite`: a statement PREPARED on that connection is remembered, and each execution of it (`all`/`get`/`run`/
// `iterate`) is counted with its parameters; an `exec` on that connection is counted by its text. Only THAT connection
// counts: the journal's own SQLite connection, the process liveness database and any other store in the process do
// not. The connection is found by a probe: one marked statement sent through the store's engine
// (`engineOf(store).query`) while the hook records which connection prepared it. The probe (and the store's opening,
// which the probe forces) happens before counting starts.
//
// HOW A STATEMENT IS COUNTED (one choice, used by every test that counts with this file):
//   read   SELECT / WITH … (no INSERT/UPDATE/DELETE/REPLACE in it) / PRAGMA / VALUES
//   write  INSERT / UPDATE / DELETE / REPLACE, and a WITH that holds one of them
//   tx     BEGIN / COMMIT / ROLLBACK / SAVEPOINT / RELEASE, counted separately from reads and writes
// `statements` is reads + writes + tx: a transaction shows up as what it costs, as BEGIN/COMMIT do in the Postgres
// counter (k7b/cost.ts `countPgStatements`, where they count as writes). A test that splits reads from writes
// folds `tx` into writes, the same convention as that Postgres counter. A statement `ignore` matches (a test names
// why) is counted in `ignored` only.
//
// The Postgres legs need none of this: their counter sees every statement any pg.Client sends, the store's included.
import { requireNodeSqlite } from '../src/node-sqlite.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';

export interface StoreStatements {
  reads: number;
  writes: number;
  tx: number;
  ignored: number;
  /** reads + writes + tx. */
  readonly statements: number;
  /** Each counted statement's text (whitespace collapsed) → how many times it was sent in the window. */
  bySql: Record<string, number>;
  reset(): void;
  stop(): void;
}

type Kind = 'read' | 'write' | 'tx';
export function kindOf(sql: string): Kind {
  const s = sql.trimStart();
  if (/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(s)) return 'tx';
  if (/^(SELECT|WITH|PRAGMA|VALUES)\b/i.test(s) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(s)) return 'read';
  return 'write';
}

type Fn = (...a: unknown[]) => unknown;
interface Hook {
  /** A statement prepared on `db` (its text): return true to have its executions reported to `executed`. */
  prepared(db: object, sql: string): boolean;
  executed(sql: string, params: unknown[]): void;
  /** `exec` on `db`. */
  exec(db: object, sql: string): void;
}
const hooks = new Set<Hook>();
const watched = new WeakMap<object, { sql: string; hooks: Hook[] }>();
let restore: (() => void) | undefined;

/** One hook on `node:sqlite` while any counter is open, handing each statement to every listener. */
function listen(h: Hook): () => void {
  if (!restore) {
    const { DatabaseSync, StatementSync } = requireNodeSqlite(import.meta.url) as unknown as { DatabaseSync: { prototype: Record<string, Fn> }; StatementSync: { prototype: Record<string, Fn> } };
    const db = DatabaseSync.prototype;
    const st = StatementSync.prototype;
    const orig = { prepare: db.prepare!, exec: db.exec!, all: st.all!, get: st.get!, run: st.run!, iterate: st.iterate! };
    db.prepare = function (this: object, ...a: unknown[]) {
      const stmt = orig.prepare.apply(this, a) as object;
      const sql = String(a[0]);
      const mine = [...hooks].filter((x) => x.prepared(this, sql));
      if (mine.length) watched.set(stmt, { sql, hooks: mine });
      return stmt;
    };
    db.exec = function (this: object, ...a: unknown[]) { for (const x of hooks) x.exec(this, String(a[0])); return orig.exec.apply(this, a); };
    for (const m of ['all', 'get', 'run', 'iterate'] as const) {
      st[m] = function (this: object, ...a: unknown[]) {
        const w = watched.get(this);
        if (w) for (const x of w.hooks) if (hooks.has(x)) x.executed(w.sql, a);
        return orig[m].apply(this, a);
      };
    }
    restore = () => { Object.assign(db, { prepare: orig.prepare, exec: orig.exec }); Object.assign(st, { all: orig.all, get: orig.get, run: orig.run, iterate: orig.iterate }); };
  }
  hooks.add(h);
  return () => {
    hooks.delete(h);
    if (!hooks.size && restore) { restore(); restore = undefined; }
  };
}

/** The `node:sqlite` connection the store behind `given` (a journal, a storage, a handle) sends its statements on. */
async function storeConnection(given: unknown): Promise<object> {
  const engine = engineOf((await scopeOf(given, 'store-statements')).store) as { family: string; query?: (sql: string) => Promise<unknown> };
  if (engine.family !== 'sql' || !engine.query) throw new Error('store-statements: the store behind this journal is not a SQL store');
  const marker = `gnl_store_statements_probe_${Math.random().toString(36).slice(2)}`;
  let found: object | undefined;
  const stop = listen({ prepared: (db, sql) => { if (sql.includes(marker)) found = db; return false; }, executed: () => undefined, exec: () => undefined });
  try { await engine.query(`SELECT 1 AS ${marker}`); } finally { stop(); }
  if (!found) throw new Error('store-statements: the store does not run on node:sqlite (no local connection found)');
  return found;
}

/**
 * Counts the statements the store behind `given` sends from the moment this resolves until `stop()` (`reset()`
 * starts a new window). See the file header for what is counted and how.
 */
export async function countStoreStatements(given: unknown, opts: {
  ignore?: (sql: string, params: unknown[]) => boolean;
  /** Each counted statement, with its parameters and kind (a test that attributes statements, e.g. to a run). */
  each?: (sql: string, params: unknown[], kind: Kind) => void;
} = {}): Promise<StoreStatements> {
  const conn = await storeConnection(given);
  const c: StoreStatements = {
    reads: 0, writes: 0, tx: 0, ignored: 0, bySql: {},
    get statements() { return this.reads + this.writes + this.tx; },
    reset() { this.reads = 0; this.writes = 0; this.tx = 0; this.ignored = 0; this.bySql = {}; },
    stop: () => undefined,
  };
  const count = (sql: string, params: unknown[]) => {
    if (opts.ignore?.(sql, params)) { c.ignored++; return; }
    const k = kindOf(sql);
    if (k === 'read') c.reads++; else if (k === 'write') c.writes++; else c.tx++;
    opts.each?.(sql, params, k);
    const text = sql.replace(/\s+/g, ' ').trim();
    c.bySql[text] = (c.bySql[text] ?? 0) + 1;
  };
  c.stop = listen({
    prepared: (db) => db === conn,
    executed: count,
    exec: (db, sql) => { if (db === conn) count(sql, []); },
  });
  return c;
}

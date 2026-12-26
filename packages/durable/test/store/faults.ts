// THE STORE LAYER'S FAULT INJECTION (plan PL65f; test infrastructure, not published). A test opens a store whose
// CHOSEN OPERATION fails at a CHOSEN STATEMENT, or answers as a broken store would, on every store implementation
// (the three SQL dialects' connection and MongoDB's). It replaces the fault injection that sat in a Proxy over
// today's port: the fault is in the connection the store layer itself runs on, so nothing bypasses the port.
//
// AN OPERATION is a domain's method as the store exposes it (`schema.recordStepEnd`, `store.ping`), or, for a
// transaction no domain method started (the key ring at open), `tx:<label>`; a statement sent outside both is
// of the operation `connection`. STATEMENTS are counted from 1 per call of the operation, across the attempts
// of its transactions: a SQL statement (`query`, a transaction's, the schema session's), or one MongoDB driver
// call (`findOne`, `updateOne`, a cursor's `toArray`, `createCollection`, `command`, …).
//
// A fault's mode:
//   - `throw`: the statement is NOT sent; the error is thrown in its place;
//   - `throw-after`: the statement IS sent and runs, then its answer is lost and the error is thrown (a
//     dropped connection after the server did the work), its answer a success or the server's own error alike;
//   - `answer`: the statement runs and its answer is replaced (a broken store: missing rows, a wrong count).
// The injected error is no conflict, so the transaction helper does not retry it: the operation's transaction
// rolls back, and leaves nothing written.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Engine } from '../../src/store/port.js';
import type { Store } from '../../src/store/port.js';
import type { SqlEngine, SqlQuery, SqlTx } from '../../src/store/sql-dialect/dialect.js';
import type { MongoEngine, MongoTx } from '../../src/store/mongo-engine.js';
import type { OpenStoreOptions } from '../../src/store/open.js';
import type { Target } from './harness.js';

export type FaultMode =
  | { readonly kind: 'throw'; readonly error?: Error }
  | { readonly kind: 'throw-after'; readonly error?: Error }
  | { readonly kind: 'answer'; readonly answer: (result: any) => unknown }
  // THE INTERLEAVING STEPPER's seam (stepper.ts): the statement waits, unsent, until `release` resolves.
  | { readonly kind: 'hold'; readonly reached: () => void; readonly release: Promise<void> };

export interface Fault {
  /** The operation (`schema.recordDebtNote`, `tx:keys`, `connection`). */
  readonly operation: string;
  /** Its statement, from 1. */
  readonly statement: number;
  readonly mode: FaultMode;
  /** How many calls of the operation it fires for (default 1). */
  readonly times?: number;
}

export interface StatementRecord {
  readonly operation: string;
  readonly n: number;
  /** The SQL text, or `<collection>.<method>` on MongoDB. */
  readonly text: string;
  /** The statement's parameters (SQL), or the driver call's arguments without its options (MongoDB). */
  readonly params: readonly unknown[];
  /** The tables the statement names (short names: `organizations`, not `gnl_organizations`). */
  readonly tables: readonly string[];
  /** The transaction attempt it ran in (one id per attempt, store-wide), or absent outside a transaction. */
  readonly tx?: TxInfo;
  /** The fault that fired here, if any. */
  readonly fault?: FaultMode['kind'];
}

/** The error a fault throws when none is given. */
export class InjectedFault extends Error {
  override readonly name = 'InjectedFault';
  constructor(readonly operation: string, readonly statement: number) { super(`injected fault: ${operation}, statement ${statement}`); }
}

interface Ctx { readonly name: string; count: number }
export interface TxInfo { readonly id: number; readonly label: string | undefined; readonly attempt: number }

/** The `gnl_` tables a SQL text names, in order of first appearance, by short name. */
export function tablesOfSql(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/["`]gnl_([a-z0-9_]+)["`]/g)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

export interface FaultyStore {
  readonly store: Store;
  /** Every statement sent since the store was opened, in order. */
  readonly statements: StatementRecord[];
  /** Adds a fault (a test usually arms it after the store is open). */
  arm(fault: Fault): void;
  /** The statements of one operation. */
  of(operation: string): StatementRecord[];
}

const CURSOR_METHODS = new Set(['find', 'aggregate', 'listIndexes', 'listCollections']);
const DRIVER_CALLS = new Set([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'findOne',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'countDocuments', 'estimatedDocumentCount', 'bulkWrite',
  'createIndex', 'createIndexes', 'dropIndex', 'distinct', 'command', 'createCollection', 'dropCollection', 'dropDatabase',
]);

// THE OPERATION A STATEMENT IS OF, for every fault seam of the process: ONE AsyncLocalStorage, its value each seam's
// context by the seam's key. Not one per seam: Node keeps every AsyncLocalStorage ever entered in a process-wide list
// until it is disabled, and every promise the process makes visits the whole list, so one per opened store (a
// kill-at-every-statement cell opens hundreds) made every await of the worker slower with each store opened before
// it (measured on Node 22: 200 000 awaits take 0.08 s with one, 3.8 s with 100, 36 s with 1 000), the cells late in
// a file slowest, to timeouts on the server engines.
const OPERATIONS = new AsyncLocalStorage<ReadonlyMap<object, Ctx>>();

/** The seams that make a store's chosen statement fail: pass them as `seams.faults` (`openWithFaults` does). */
export function faultSeams(initial: readonly Fault[] = []): { seams: NonNullable<NonNullable<OpenStoreOptions['seams']>['faults']>; statements: StatementRecord[]; arm(f: Fault): void } {
  // This seam's context, in the one AsyncLocalStorage every seam shares (OPERATIONS below), by its own key.
  const me = {};
  const als = {
    getStore: (): Ctx | undefined => OPERATIONS.getStore()?.get(me),
    run: <T>(ctx: Ctx, fn: () => T): T => OPERATIONS.run(new Map(OPERATIONS.getStore() ?? []).set(me, ctx), fn),
  };
  const armed: Array<{ fault: Fault; left: number }> = initial.map((fault) => ({ fault, left: fault.times ?? 1 }));
  const statements: StatementRecord[] = [];
  const connection = (): Ctx => ({ name: 'connection', count: 0 });

  let txSeq = 0;
  async function statement<T>(text: string, send: () => Promise<T>, meta: { params: readonly unknown[]; tables: readonly string[]; tx?: TxInfo }): Promise<T> {
    const ctx = als.getStore() ?? connection();
    const n = ++ctx.count;
    const hit = armed.find((a) => a.left > 0 && a.fault.operation === ctx.name && a.fault.statement === n);
    statements.push(Object.freeze({ operation: ctx.name, n, text, params: meta.params, tables: meta.tables, ...(meta.tx ? { tx: meta.tx } : {}), ...(hit ? { fault: hit.fault.mode.kind } : {}) }));
    if (!hit) return send();
    hit.left--;
    const m = hit.fault.mode;
    if (m.kind === 'hold') { m.reached(); await m.release; return send(); }
    if (m.kind === 'throw') throw m.error ?? new InjectedFault(ctx.name, n);
    if (m.kind === 'throw-after') {
      // The answer is lost whatever it was: a statement the server refused (MySQL's first-use INSERT of an owner
      // that exists answers a duplicate key, which the store layer catches) is lost the same way as a success.
      await send().catch(() => undefined);
      throw m.error ?? new InjectedFault(ctx.name, n);
    }
    return m.answer(await send()) as T;
  }
  // A transaction no operation started is the operation `tx:<label>`; one inside an operation is that operation's.
  const within = <T>(label: string | undefined, run: () => Promise<T>): Promise<T> =>
    (als.getStore() ? run() : als.run({ name: `tx:${label ?? 'unlabelled'}`, count: 0 }, run));

  const sqlQuery = (q: SqlQuery, tx?: TxInfo): SqlQuery => (sql, params) => statement(sql, () => q(sql, params), { params: params ?? [], tables: tablesOfSql(sql), ...(tx ? { tx } : {}) });
  function wrapSql(e: SqlEngine): SqlEngine {
    // No `defer`: with a fault to place at a chosen statement, each is sent and answered before the next. `mayFail` (the statement whose
    // duplicate key the body handles) is handed on with the same transaction info, as src/store/faults.ts does.
    const txOf = (label: string | undefined) => (t: SqlTx): SqlTx => {
      const info: TxInfo = { id: ++txSeq, label, attempt: t.attempt };
      return { dialect: t.dialect, locks: t.locks, attempt: t.attempt, query: sqlQuery(t.query, info), mayFail: sqlQuery(t.mayFail, info) };
    };
    return {
      family: 'sql',
      dialect: e.dialect,
      log: e.log,
      serverVersion: e.serverVersion,
      transaction: (fn, o) => within(o?.label, () => e.transaction((t) => fn(txOf(o?.label)(t)), o)),
      query: sqlQuery(e.query),
      schemaSession: (fn) => within('schema', () => e.schemaSession((q) => fn(sqlQuery(q)))),
      catalog: (q) => e.catalog(q),
      close: () => e.close(),
    };
  }

  // MongoDB: each driver call on a collection or the database is one statement; a cursor's is its `toArray`.
  // A driver call's arguments, without the trailing options object that carries the session.
  const argsOf = (a: unknown[]): unknown[] => {
    const last = a[a.length - 1];
    return a.length > 1 && typeof last === 'object' && last !== null && 'session' in last ? a.slice(0, -1) : a;
  };
  function wrapDriver(target: any, label: string, tx?: TxInfo): any {
    const table = label.startsWith('gnl_') ? label.slice(4) : label;
    const meta = (a: unknown[]) => ({ params: argsOf(a), tables: label === 'db' ? [] : [table], ...(tx ? { tx } : {}) });
    return new Proxy(target, {
      get(t, prop) {
        // Read with the driver's own object as receiver: its getters may reach state a Proxy does not have.
        const v = Reflect.get(t, prop, t);
        if (typeof v !== 'function' || typeof prop !== 'string') return v;
        if (prop === 'collection') return (...a: unknown[]) => wrapDriver(v.apply(t, a), String(a[0]), tx);
        if (CURSOR_METHODS.has(prop)) {
          return (...a: unknown[]) => {
            const cursor = v.apply(t, a);
            const toArray = cursor.toArray.bind(cursor);
            cursor.toArray = () => statement(`${label}.${prop}`, () => toArray(), meta(a));
            return cursor;
          };
        }
        if (DRIVER_CALLS.has(prop)) return (...a: unknown[]) => statement(`${label}.${prop}`, () => v.apply(t, a), meta(a));
        return v.bind(t);
      },
    });
  }
  function wrapMongo(e: MongoEngine): MongoEngine {
    const txOf = (label: string | undefined) => (t: MongoTx): MongoTx => {
      const info: TxInfo = { id: ++txSeq, label, attempt: t.attempt };
      return { session: t.session, db: wrapDriver(t.db, 'db', info), locks: t.locks, attempt: t.attempt, coll: (s) => wrapDriver(t.coll(s), s, info) };
    };
    return {
      family: 'mongo',
      client: e.client,
      db: wrapDriver(e.db, 'db'),
      log: e.log,
      serverVersion: e.serverVersion,
      coll: (s) => wrapDriver(e.coll(s), s),
      transaction: (fn, o) => within(o?.label, () => e.transaction((t) => fn(txOf(o?.label)(t)), o)),
      close: () => e.close(),
    };
  }

  const seams = {
    engine: (e: Engine): Engine => (e.family === 'sql' ? wrapSql(e) : wrapMongo(e)),
    domain: <T extends object>(name: string, ops: T): T => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(ops)) {
        out[k] = typeof v === 'function'
          ? (...a: unknown[]) => als.run({ name: `${name}.${k}`, count: 0 }, () => (v as (...x: unknown[]) => unknown).apply(ops, a))
          : v;
      }
      return out as T;
    },
  };
  return { seams, statements, arm: (fault) => { armed.push({ fault, left: fault.times ?? 1 }); } };
}

/** Opens the target's store with the fault injection in its connection. */
export async function openWithFaults(target: Target, initial: readonly Fault[] = [], extra: Partial<OpenStoreOptions> = {}): Promise<FaultyStore> {
  const f = faultSeams(initial);
  const store = await target.open({ ...extra, seams: { ...(extra.seams ?? {}), faults: f.seams } });
  return { store, statements: f.statements, arm: f.arm, of: (op) => f.statements.filter((s) => s.operation === op) };
}

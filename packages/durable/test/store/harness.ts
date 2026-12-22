// The store layer's path-test harness (plan §2.2). Each LEG is one store a test file runs on: SQLite in memory
// and on a file in a temporary directory, always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL,
// GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (a user that may create databases). Every target
// is a fresh database of its own (Postgres a real database, not a schema), made by real-backends.ts and dropped
// by its end-of-file hook, which first closes every store opened here and then checks on each server that none
// of the file's databases is left (real-backends.ts THE DATABASES A FILE MADE, AND THEIR END).
// A leg whose server is not configured is SKIPPED VISIBLY: `legIt` names the reason in the test's title.
import { it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeDatabasesDrop, freshDatabase, freshMongoDatabase, freshPostgresDatabase } from '../real-backends.js';
import { openStore, type OpenStoreOptions } from '../../src/store/open.js';
import { engineOf, type Engine, type Store } from '../../src/store/port.js';
import type { SqlEngine, SqlTx } from '../../src/store/sql-dialect/dialect.js';
import type { MongoEngine, MongoTx } from '../../src/store/mongo-engine.js';
import { insertFactIn, readFactIn } from '../../src/store/schema/sql.js';
import { insertFactInMongo } from '../../src/store/schema/mongo.js';
import { lockedRead, mongoLockedRead } from '../../src/store/sql-helpers.js';
import type { LockMode } from '../../src/store/lock-record.js';
import type { FactValue } from '../../src/store/schema/types.js';
import type { TxOptions } from '../../src/store/transaction.js';

export type LegName = 'sqlite-memory' | 'sqlite-file' | 'postgres' | 'mysql' | 'mariadb' | 'mongodb';

/** A database a test may open several times (a reopen sees what the last open wrote), except in memory. */
export interface Target {
  readonly leg: Leg;
  open(extra?: Partial<OpenStoreOptions>): Promise<Store>;
  /** The options `open` passes (for a test that calls openStore itself). */
  readonly options: OpenStoreOptions;
}

export interface Leg {
  readonly name: LegName;
  /** Why the leg does not run here, or false. */
  readonly skip: string | false;
  /** An in-memory database ends with its connection: it cannot be reopened. */
  readonly memory: boolean;
  fresh(): Promise<Target>;
}

/** A 32-byte test key (the store's minimum). */
export const TEST_KEY = 'test-key-0123456789abcdef-0123456789';

const tmp: string[] = [];
// THE STORES STILL OPEN, by a token each: a store leaves when it is closed. Kept strongly until then, they are
// closed before the file's databases are dropped (a MySQL drop waits on an open transaction's locks); the
// temporary directories go with them. A closed store is NOT kept: a kill-at-every-statement cell opens hundreds,
// each holding its fault seams' record of every statement sent, and holding them all to the file's end filled the
// worker's heap (a JavaScript heap out of memory on the server engines, every cell slower as the heap filled).
const opened = new Map<object, Store>();
beforeDatabasesDrop(async () => {
  const left = [...opened.values()];
  opened.clear();
  for (const s of left) await s.close().catch(() => undefined);
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

function target(leg: Leg, options: OpenStoreOptions): Target {
  return {
    leg,
    options,
    async open(extra = {}) {
      const o = { hmacKey: TEST_KEY, warn: () => undefined, ...options, ...extra } as OpenStoreOptions;
      // The store's engine, closing, takes the store out of `opened` (every engine is a plain object; a test's
      // own fault seams, if any, wrap it first).
      const token = {};
      const inner = o.seams?.faults;
      const faults = {
        engine: (e: Engine): Engine => {
          const w = inner ? inner.engine(e) : e;
          return { ...w, close: async () => { opened.delete(token); await w.close(); } } as Engine;
        },
        domain: <T extends object>(name: string, ops: T): T => (inner ? inner.domain(name, ops) : ops),
      };
      const s = await openStore({ ...o, seams: { ...(o.seams ?? {}), faults } });
      opened.set(token, s);
      return s;
    },
  };
}

const env = process.env;
const notSet = (v: string) => `${v} is not set`;

function leg(name: LegName, skip: string | false, memory: boolean, options: () => Promise<OpenStoreOptions>): Leg {
  const l: Leg = { name, skip, memory, fresh: async () => target(l, await options()) };
  return l;
}

export const LEGS: readonly Leg[] = [
  leg('sqlite-memory', false, true, async () => ({ kind: 'sqlite', path: ':memory:' })),
  leg('sqlite-file', false, false, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-store-'));
    tmp.push(dir);
    return { kind: 'sqlite', path: join(dir, 'store.db') };
  }),
  leg('postgres', env.GNL_PG_URL ? false : notSet('GNL_PG_URL'), false, async () => ({ kind: 'postgres', connectionString: await freshPostgresDatabase(env.GNL_PG_URL!), poolSize: 4 })),
  leg('mysql', env.GNL_MYSQL_URL ? false : notSet('GNL_MYSQL_URL'), false, async () => ({ kind: 'mysql', connectionString: await freshDatabase(env.GNL_MYSQL_URL!), poolSize: 4 })),
  leg('mariadb', env.GNL_MARIADB_URL ? false : notSet('GNL_MARIADB_URL'), false, async () => ({ kind: 'mariadb', connectionString: await freshDatabase(env.GNL_MARIADB_URL!), poolSize: 4 })),
  leg('mongodb', env.GNL_MONGO_URL ? false : notSet('GNL_MONGO_URL'), false, async () => ({ kind: 'mongodb', connectionString: freshMongoDatabase(env.GNL_MONGO_URL!) })),
];

/** `it`, skipped visibly on a leg that does not run here, or for a stated reason. */
export function legIt(leg: Leg, name: string, fn: () => Promise<void>, alsoSkip?: string | false, timeoutMs?: number): void {
  const why = leg.skip || alsoSkip;
  it.skipIf(!!why)(why ? `${leg.name}: ${name} [skipped: ${why}]` : `${leg.name}: ${name}`, fn, timeoutMs);
}

/** A fresh store of the leg, opened once (`withFreshStore` of the plan). */
export async function withFreshStore<T>(leg: Leg, fn: (store: Store, t: Target) => Promise<T>, extra?: Partial<OpenStoreOptions>): Promise<T> {
  const t = await leg.fresh();
  const s = await t.open(extra);
  try { return await fn(s, t); } finally { await s.close(); }
}

/** What a test does inside one transaction, the same on every store. */
export interface TxIO {
  readonly attempt: number;
  insertFact(key: string, v: FactValue): Promise<'inserted' | 'existed'>;
  readFactValue(key: string): Promise<string | null | undefined>;
  lockFact(key: string, mode: LockMode): Promise<void>;
}

/** Runs `fn` in one transaction of the store's own helper, on any store. */
export function inTx<T>(store: Store, fn: (io: TxIO) => Promise<T>, opts?: TxOptions): Promise<T> {
  const e = engineOf(store);
  if (e.family === 'sql') {
    return (e as SqlEngine).transaction((tx: SqlTx) => fn({
      attempt: tx.attempt,
      insertFact: (k, v) => insertFactIn(tx, k, v),
      readFactValue: async (k) => { const f = await readFactIn(tx, k); return f === undefined ? undefined : f.value; },
      lockFact: async (k, mode) => { await lockedRead(tx, { table: 'store_facts', key: { fact_key: k }, mode, columns: ['fact_key'] }); },
    }), opts);
  }
  return (e as MongoEngine).transaction((tx: MongoTx) => fn({
    attempt: tx.attempt,
    insertFact: (k, v) => insertFactInMongo(tx, k, v),
    readFactValue: async (k) => { const d = await tx.coll('store_facts').findOne({ fact_key: k }, { session: tx.session }); return d ? d.value ?? null : undefined; },
    // An exclusive read WRITES the document's `fence` on MongoDB (sql-helpers.ts `mongoLockedRead`).
    lockFact: async (k, mode) => { await mongoLockedRead(tx, { table: 'store_facts', key: { fact_key: k }, mode }); },
  }), opts);
}

/** The error each store raises for a deadlock (or MongoDB's write conflict), to inject into a transaction. */
export function deadlockError(kind: Store['kind']): Error {
  const e = new Error(`injected deadlock (${kind})`);
  switch (kind) {
    case 'postgres': return Object.assign(e, { code: '40P01' });
    case 'mysql': case 'mariadb': return Object.assign(e, { errno: 1213 });
    case 'sqlite': return Object.assign(e, { errcode: 5 });
    case 'mongodb': return Object.assign(e, { errorLabels: ['TransientTransactionError'] });
  }
}

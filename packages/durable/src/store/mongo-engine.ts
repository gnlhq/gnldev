// The MongoDB connection of the store layer (driver `mongodb`, an optional peer, loaded as today's
// MongoStorage loads it), and its typed values.
//
// - A replica set only (a single node is enough): every write of more than one document is one
//   multi-document transaction, which a standalone server refuses; a sharded cluster's router is refused as
//   today's store refuses it. Asked before the first write.
// - Transactions: snapshot read concern, majority writes, primary; the whole transaction is run again on a
//   TransientTransactionError (a write conflict) or a duplicate key (transaction.ts), within today's MongoDB
//   store's bound (`MONGO_TX_RETRY`: 60 s, no attempt count, jittered pauses), and a commit whose result is
//   unknown is committed again (the server answers one commit once). A transaction that keeps conflicting
//   ends the transactions a killed process left open (`endOrphanedTransactions`).
// - Typed numbers (TC28): a validated whole-number field is written as a Long (or an Int32), never a plain
//   double; money as Decimal128 (TC19); digests as BinData (TC11); times as BSON Date, the store's clock
//   being `$$NOW` in an update pipeline (§1 THE TIME TYPE).
import { requireOptionalPeer } from '../optional-peer.js';
import { StoreServerError, StoreValueError } from './errors.js';
import { LockLog, type LockRecorder } from './lock-record.js';
import { exactRaw, exactTime, type ExactTime } from './time.js';
import { MONGO_TX_RETRY, runTransaction, type RetryReason, type TxOptions } from './transaction.js';
import { money, wholeNumber, type Money } from './values.js';

type Any = any; // the driver's own types are not a dependency of this package's types
interface Bson {
  Long: { fromBigInt(b: bigint): Any; fromNumber(n: number): Any; new (...a: Any[]): Any };
  Int32: new (n: number) => Any;
  Double: new (n: number) => Any;
  Decimal128: { fromString(s: string): Any; new (...a: Any[]): Any };
  Binary: new (b: Uint8Array, subtype?: number) => Any;
  MongoClient: new (url: string, opts?: Record<string, unknown>) => Any;
}
const driver = (): Bson => requireOptionalPeer<Bson>('mongodb');

// ── typed values ───────────────────────────────────────────────────────────────────────────────────

/** A whole number as a BSON Long (accepted by every whole-number validator: `int`/`long` fields and the long-only ones). */
export function mongoLong(field: string, n: number | bigint): Any { return driver().Long.fromBigInt(wholeNumber(field, n)); }
/** A whole number as a BSON Int32, refused outside 32 bits. */
export function mongoInt32(field: string, n: number): Any {
  if (!Number.isInteger(n) || n > 2_147_483_647 || n < -2_147_483_648) throw new StoreValueError(field, `is not a 32-bit whole number: ${n}`);
  return new (driver().Int32)(n);
}
/**
 * A number as a BSON Double, for a `double` field (the ready set's `rnk`, a counter's `value`): the driver writes a
 * whole JS number as an int32, which a `bsonType: 'double'` validator refuses, and server arithmetic on an int stays int
 * (`$inc` of a Double onto a Double stays Double). Its callers have checked the number finite (a step, a delta).
 */
export function mongoDouble(n: number): Any { return new (driver().Double)(n); }
/** Money as Decimal128 (from the canonical nine-decimal text, so it is exact). */
export function mongoMoney(m: Money): Any { return driver().Decimal128.fromString(m); }
/** Raw bytes as BinData (subtype 0). */
export function mongoBytes(b: Uint8Array): Any { return new (driver().Binary)(Buffer.from(b.buffer, b.byteOffset, b.byteLength), 0); }
/** An exact time bound back as the Date it was read as. */
export function mongoTime(t: ExactTime): Date { return exactRaw(t, 'mongodb') as Date; }

export function readMongoWhole(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new TypeError(`@gnldev/durable: ${v} is not a whole number`); return v; }
  const b = readMongoBigInt(v)!;
  if (b > BigInt(Number.MAX_SAFE_INTEGER) || b < BigInt(Number.MIN_SAFE_INTEGER)) throw new TypeError(`@gnldev/durable: ${b} is not a safe whole number`);
  return Number(b);
}
export function readMongoBigInt(v: unknown): bigint | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  const o = v as { _bsontype?: string; toBigInt?: () => bigint; value?: number };
  if (o._bsontype === 'Long' && o.toBigInt) return o.toBigInt();
  if (o._bsontype === 'Int32' && typeof o.value === 'number') return BigInt(o.value);
  throw new TypeError('@gnldev/durable: expected a whole number from MongoDB');
}
export function readMongoMoney(v: unknown): Money | null {
  if (v === null || v === undefined) return null;
  if ((v as { _bsontype?: string })._bsontype !== 'Decimal128') throw new TypeError('@gnldev/durable: money is Decimal128 on MongoDB');
  return money('money', normaliseDecimal(String(v)));
}
/** Decimal128's text (`1.5`, `1.500000000`, `1.5E+3`, `-0`) as plain decimal text. */
function normaliseDecimal(s: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:E([+-]\d+))?$/i.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', exp] = m as unknown as [string, string, string, string | undefined, string | undefined];
  let digits = int + frac;
  let point = int.length + Number(exp ?? 0);
  if (point < 0) { digits = '0'.repeat(-point) + digits; point = 0; }
  if (point > digits.length) digits = digits.padEnd(point, '0');
  const i = digits.slice(0, point).replace(/^0+(?=\d)/, '') || '0';
  const f = digits.slice(point).replace(/0+$/, '');
  return `${sign}${i}${f ? `.${f.slice(0, 9)}` : ''}`;
}
export function readMongoBytes(v: unknown): Buffer | null {
  if (v === null || v === undefined) return null;
  const o = v as { _bsontype?: string; buffer?: Uint8Array };
  if (o._bsontype === 'Binary' && o.buffer) return Buffer.from(o.buffer.buffer, o.buffer.byteOffset, o.buffer.byteLength);
  if (v instanceof Uint8Array) return Buffer.from(v);
  throw new TypeError('@gnldev/durable: expected BinData from MongoDB');
}
export function readMongoTime(v: unknown): ExactTime | null {
  if (v === null || v === undefined) return null;
  if (!(v instanceof Date)) throw new TypeError('@gnldev/durable: a MongoDB time is a BSON Date');
  return exactTime('mongodb', v);
}

/** A value for an update pipeline's `$set`: a literal, never read as a field path (`"$x"`) or an operator. */
export const literal = (v: unknown): unknown => ({ $literal: v });

// ── the connection ─────────────────────────────────────────────────────────────────────────────────

/** The deployment a server says it is in (`hello`): a replica set member is the one kind this store runs on. */
export function refuseMongoTopology(hello: Record<string, unknown>): void {
  if (hello.msg === 'isdbgrid') {
    throw new StoreServerError('this MongoDB is a sharded cluster\'s router (mongos); the store runs on a replica set. Connect to a replica set. Nothing was written.');
  }
  if (!hello.setName) {
    throw new StoreServerError('this MongoDB is a standalone server, and the store needs a replica set (a single node is enough): '
      + 'its writes of several documents are multi-document transactions, which a standalone refuses. '
      + 'Start mongod with --replSet <name> and run rs.initiate() once. Nothing was written.');
  }
}

export interface MongoTx {
  readonly session: Any;
  readonly db: Any;
  readonly locks: LockRecorder;
  readonly attempt: number;
  /** The collection of a table by its short name (R0: `gnl_<name>`). */
  coll(short: string): Any;
}

export interface MongoEngine {
  readonly family: 'mongo';
  readonly client: Any;
  readonly db: Any;
  readonly log: LockLog;
  readonly serverVersion: string;
  coll(short: string): Any;
  transaction<T>(fn: (tx: MongoTx) => Promise<T>, opts?: TxOptions): Promise<T>;
  close(): Promise<void>;
}

const TX_OPTIONS = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };
const hasLabel = (e: unknown, l: string): boolean => {
  const o = e as { hasErrorLabel?: (x: string) => boolean; errorLabels?: string[] } | null;
  return !!o && (typeof o.hasErrorLabel === 'function' ? o.hasErrorLabel(l) : !!o.errorLabels?.includes(l));
};
const codeOf = (e: unknown): number | undefined => (e as { code?: number } | null)?.code;

export function classifyMongo(e: unknown): RetryReason | undefined {
  if (hasLabel(e, 'TransientTransactionError') || codeOf(e) === 112) return 'transient';
  if (codeOf(e) === 11000) return 'duplicate';
  return undefined;
}
export const isMongoDuplicate = (e: unknown): boolean => codeOf(e) === 11000;

/** How often a client whose transactions keep conflicting looks for a transaction nobody is left to finish. */
const ORPHAN_LOOK_MS = 1_000;

/**
 * A TRANSACTION NOBODY IS LEFT TO FINISH holds what it wrote until the server's own limit. A process killed
 * between a transaction's writes and its commit leaves it open with no connection under it, and every write on
 * those documents conflicts with it for `transactionLifetimeLimitSeconds` (60 s by default) — longer than a
 * retry's budget, although the process that held it is gone. So a transaction that keeps conflicting ends the
 * idle sessions in a transaction whose client connection is gone. A live client's connection is there; and
 * should a live client's have closed between two of its commands, its transaction is refused and runs again
 * whole (`TransientTransactionError`) — nothing is lost either way.
 *
 * Needs `inprog` (to see the connections, as the process liveness does) and ends only this user's sessions,
 * unless it may kill any (`killAnySession`). Without them, or when the look fails, the server's limit stands.
 */
async function endOrphanedTransactions(client: Any): Promise<void> {
  const ops: Array<Record<string, Any>> = await client.db('admin').aggregate([{ $currentOp: { allUsers: true, idleSessions: true, idleConnections: true } }]).toArray();
  const connected = new Set(ops.filter((o) => o.type !== 'idleSession').map((o) => o.client));
  const orphans = ops.filter((o) => o.type === 'idleSession' && o.transaction && o.client && !connected.has(o.client));
  if (orphans.length) await client.db('admin').command({ killSessions: orphans.map((o) => ({ id: o.lsid.id })) });
}

/**
 * One per client (so per process and store), shared by every transaction it runs: after a write conflict (never after
 * a duplicate key, the store's own lock-first race), at most one look per ORPHAN_LOOK_MS, and while a look is under
 * way every other conflicting transaction awaits that one instead of asking the server again. Its errors are
 * swallowed: the server's limit stands.
 */
function orphanLook(client: Any): (reason: RetryReason) => Promise<void> {
  let nextLook = performance.now() + ORPHAN_LOOK_MS;
  let inFlight: Promise<void> | undefined;
  return (reason) => {
    if (reason !== 'transient') return Promise.resolve();
    if (inFlight) return inFlight;
    if (performance.now() < nextLook) return Promise.resolve();
    inFlight = endOrphanedTransactions(client).catch(() => undefined).finally(() => {
      nextLook = performance.now() + ORPHAN_LOOK_MS;
      inFlight = undefined;
    });
    return inFlight;
  };
}

function databaseOf(url: string, database?: string): string {
  if (database) return database;
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!name) throw new StoreServerError('the MongoDB store needs a database: name it in the connection string (mongodb://…/<database>?…) or pass `database`.');
  return name;
}

export interface MongoOpenOptions {
  connectionString: string;
  database?: string;
  /** Test seam: the server's `hello`, in place of asking it. */
  readHello?: () => Promise<Record<string, unknown>>;
}

export async function openMongo(opts: MongoOpenOptions): Promise<MongoEngine> {
  const name = databaseOf(opts.connectionString, opts.database);
  const client = new (driver().MongoClient)(opts.connectionString);
  let serverVersion: string;
  try {
    await client.connect();
    refuseMongoTopology(opts.readHello ? await opts.readHello() : await client.db('admin').command({ hello: 1 }));
    serverVersion = String((await client.db('admin').command({ buildInfo: 1 })).version ?? '');
  } catch (e) { await client.close().catch(() => undefined); throw e; }
  const db = client.db(name);
  const coll = (short: string) => db.collection(`gnl_${short}`);
  const log = new LockLog();
  const look = orphanLook(client);
  const runner = {
    classify: classifyMongo,
    bound: MONGO_TX_RETRY,
    beforeRerun: () => look,
    async attempt<T>(fn: (tx: MongoTx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T> {
      const session = client.startSession();
      try {
        session.startTransaction(TX_OPTIONS);
        let out: T;
        try {
          out = await fn({ session, db, locks, attempt, coll });
        } catch (e) {
          await session.abortTransaction().catch(() => undefined);
          throw e;
        }
        for (let i = 0; ; i++) {
          try { await session.commitTransaction(); return out; } catch (e) {
            if (hasLabel(e, 'UnknownTransactionCommitResult') && i < 5) continue;
            throw e;
          }
        }
      } finally { await session.endSession().catch(() => undefined); }
    },
  };
  return {
    family: 'mongo',
    client,
    db,
    log,
    serverVersion,
    coll,
    transaction: (fn, o?: TxOptions) => runTransaction(runner, log, fn, o),
    close: () => client.close(),
  };
}

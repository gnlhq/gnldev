// The per-dialect layer of the three SQL stores (design §9e, hybrid port): ONE shared implementation of the
// domain commands is written over this interface; postgres.ts, mysql.ts (MySQL and MariaDB) and sqlite.ts
// each implement it, with the connection that goes with it.
//
// Statements are written with `$1 … $n` placeholders; each connection binds them in its own form
// (Postgres as they are, MySQL/MariaDB as `?` in order of appearance, SQLite as `?n`).
import type { LockRecorder, LockLog } from '../lock-record.js';
import type { ExactTime, TimeFamily } from '../time.js';
import type { RetryReason, TxOptions } from '../transaction.js';
import type { Money } from '../values.js';

export type SqlDialectName = 'postgres' | 'mysql' | 'mariadb' | 'sqlite';
export type Row = Record<string, unknown>;
export interface QueryResult { readonly rows: Row[]; readonly rowCount: number }
export type SqlQuery = (sql: string, params?: readonly unknown[]) => Promise<QueryResult>;

export interface SqlDialect {
  readonly name: SqlDialectName;
  readonly family: TimeFamily;
  /** A quoted identifier. */
  id(name: string): string;
  /** A table's quoted full name from its short name (R0: `gnl_<name>`). */
  table(short: string): string;
  /** STORE_NOW(): the statement-time clock of the store (§1 THE TIME TYPE). */
  readonly storeNow: string;
  /** `time + ms milliseconds`, in the store's own type. */
  plusMs(time: string, ms: string): string;
  /** THE EXACT TIME: the SELECT expression that reads a time column exactly. */
  exactTimeRead(column: string): string;
  /** THE EXACT TIME: the expression that binds an exact time back (`param` is `$n`). */
  exactTimeBind(param: string): string;
  /** The expression that binds money for a compare, exactly (MySQL compares a DECIMAL with text as doubles). */
  moneyBind(param: string): string;
  /** The suffix of a locking read; '' where the store has no row lock (SQLite: BEGIN IMMEDIATE holds the file). */
  lockSuffix(mode: 'shared' | 'exclusive'): string;
  /** How a first-wins insert is taken (§9e THE FIRST-WINS INSERT ON MYSQL). */
  readonly firstWins: 'on-conflict' | 'lock-first';
  /** Which conflict, if any, an error is: one the whole transaction is retried for. */
  classify(err: unknown): RetryReason | undefined;
  /** Whether an error is a duplicate key. */
  isDuplicateKey(err: unknown): boolean;

  /** A JSON column as a SELECT expression read back as its JSON TEXT, on every dialect (a driver may decode a JSON column otherwise); `qualifier` names the table alias of a joined read, the result keeps the column's name. */
  jsonRead(column: string, qualifier?: string): string;
  /** A boolean parameter where a server must be told its type (a CASE/COALESCE branch types a bare parameter as text on Postgres). */
  boolParam(param: string): string;

  // Values: bound and read in one form per field.
  bindBool(b: boolean): unknown;
  bindInt(n: number | bigint): unknown;
  bindBytes(b: Uint8Array): unknown;
  bindMoney(m: Money): unknown;
  bindTime(t: ExactTime): unknown;
  readText(v: unknown): string | null;
  readBytes(v: unknown): Buffer | null;
  readInt(v: unknown): number | null;
  readBigInt(v: unknown): bigint | null;
  readBool(v: unknown): boolean | null;
  readMoney(v: unknown): Money | null;
  readTime(v: unknown): ExactTime | null;
}

/** One attempt of a transaction on a SQL store. */
export interface SqlTx {
  readonly dialect: SqlDialect;
  readonly locks: LockRecorder;
  /** 1 for the first attempt of this transaction. */
  readonly attempt: number;
  /** On Postgres and MySQL a failure is the transaction's even when the body catches it (on MySQL it is what the transaction then throws). */
  query: SqlQuery;
  /**
   * Given by an engine that need not wait for one statement to send the next (Postgres; MySQL and MariaDB when a text may
   * hold several): takes `answer`, which nothing waits for, of the statement `sent`. The engine reads every one of them
   * before the transaction is over, and any that failed fails the transaction. False: `sent` is not one statement but a
   * helper's work (it may make another later), and is awaited, so the order stays the one written. Absent: each statement
   * is awaited. Called through `later`, never on its own.
   */
  defer?(answer: Promise<unknown>, sent: Promise<unknown>): boolean;
  /**
   * A statement whose DUPLICATE KEY the body handles, and then goes on (MySQL and MariaDB, where a failed statement does not end the
   * transaction). Any other failure is the transaction's. Elsewhere it is `query`. Never absent: through `query` a handled
   * duplicate would still fail the transaction, so whatever wraps a transaction must hand this on too.
   */
  mayFail: SqlQuery;
}

/**
 * What a statement sent with `later` must have done. A statement that matches no row is not an error to a server, and its
 * answer is not the caller's to see, so every one says it: `rows: n`, exactly n (anything else rolls the transaction back);
 * `rows: 'any'`, a count that decides nothing; or a function that reads the answer, and refuses it by throwing.
 */
export type Expected<T> = ([T] extends [QueryResult] ? { readonly rows: number | 'any' } : never) | ((answer: T) => void);

/** For an answer that decides nothing (`Expected`, of a helper that answers something else than rows). */
export const whicheverItWas = (): void => undefined;

/**
 * A statement whose answer the next one does not need: sent now, in its place in the transaction's order (so the locks are
 * taken in the order written), its answer read before the commit and held to `expected`. `sent` is made in the call itself
 * and awaited nowhere else: on MySQL a statement handed over leaves only with a later one, or at the commit.
 */
export async function later<T>(tx: SqlTx, sent: Promise<T>, expected: Expected<T>): Promise<void> {
  const done = sent.then((answer) => {
    if (typeof expected === 'function') return expected(answer);
    const got = (answer as unknown as QueryResult).rowCount;
    if (expected.rows !== 'any' && got !== expected.rows) throw new TypeError(`@gnldev/durable: a statement changed ${got} rows where ${expected.rows} were expected: the transaction is rolled back`);
  });
  if (!tx.defer?.(done, sent)) await done;
}

/** A SQL store's connection: transactions, one-statement reads, the schema session, close. */
export interface SqlEngine {
  readonly family: 'sql';
  readonly dialect: SqlDialect;
  readonly log: LockLog;
  /** The server's version text as the server reports it. */
  readonly serverVersion: string;
  transaction<T>(fn: (tx: SqlTx) => Promise<T>, opts?: TxOptions): Promise<T>;
  /** One statement on its own (autocommit). */
  query: SqlQuery;
  /**
   * The session the schema is created in, one creator at a time (Postgres: a transaction under an advisory
   * lock, DDL being transactional there; SQLite: a BEGIN IMMEDIATE transaction; MySQL/MariaDB: one
   * connection under a named lock, DDL committing on its own there).
   */
  schemaSession<T>(fn: (q: SqlQuery) => Promise<T>): Promise<T>;
  /** Every `gnl_` table and every index of them, as `table` and `table/index` (short table names). */
  catalog(q: SqlQuery): Promise<{ tables: Set<string>; indexes: Set<string> }>;
  close(): Promise<void>;
}

/** `$n` placeholders as `?` in order of appearance, each bound in that order (`$1` twice is bound twice). */
export function positional(sql: string, params: readonly unknown[] = []): [string, unknown[]] {
  const out: unknown[] = [];
  const text = sql.replace(/\$(\d+)/g, (_, n: string) => { out.push(params[Number(n) - 1]); return '?'; });
  return [text, out];
}

export const shortName = (full: string): string => full.replace(/^gnl_/, '');

/** An integer read back from a driver (number, bigint, or digits as text), as a safe JavaScript number. */
export function intOf(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'bigint' ? Number(v) : typeof v === 'string' ? Number(v) : (v as number);
  if (!Number.isSafeInteger(n)) throw new TypeError(`@gnldev/durable: ${String(v)} is not a safe whole number`);
  return n;
}

export function bigIntOf(v: unknown): bigint | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new TypeError(`@gnldev/durable: ${v} is not a whole number`); return BigInt(v); }
  return BigInt(String(v));
}

export function bufferOf(v: unknown): Buffer | null {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError('@gnldev/durable: expected bytes from the store');
}

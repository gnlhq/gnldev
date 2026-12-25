// ONE ATTEMPT OF A POSTGRES TRANSACTION on a client checked out for it: BEGIN, the body, COMMIT; ROLLBACK when it throws.
// Two parts, one rule each:
//   StatementOrder    the statements reach the server in the order written, and no write before BEGIN is answered;
//   DeferredAnswers   the answers nobody waited for are all read before COMMIT, and the first failure is the transaction's.
import type { SqlQuery } from './dialect.js';

export interface PgAnswer { rows: Record<string, unknown>[]; rowCount: number | null; command?: string }
export interface PgWire { query(sql: string, params?: readonly unknown[]): Promise<PgAnswer> }

/** A statement that writes nothing by itself. `WITH` is not one: it may hold a write. */
const READS = /^\s*SELECT\b/i;

/**
 * Whether a client can send ahead: `pg` 8.23's `pipeline` is there, and off. Not the native client (`pg.native`), which has
 * the flag and needs a `pg-native` and a libpq that may not.
 */
export const canSendAhead = (c: object): boolean => (c as { pipeline?: unknown }).pipeline === false && (c as { native?: unknown }).native === undefined;

/**
 * The client's one line of statements. A client that can PIPELINE (`pg` 8.23) is handed each at once: the server runs them
 * in that order and answers each. Any other is handed the next only when the last is answered (`pg` deprecates a second
 * statement on a busy client).
 */
class StatementOrder {
  readonly pipelined: boolean;
  private readonly flag: { pipeline?: unknown };
  private last: Promise<unknown> = Promise.resolve();
  private begun: Promise<unknown> = Promise.resolve();
  private open = false;
  private held = false;

  constructor(private readonly client: PgWire) {
    this.flag = client as { pipeline?: unknown };
    this.pipelined = canSendAhead(client);
    if (this.pipelined) this.flag.pipeline = true;
  }

  begin(): Promise<unknown> {
    // The level is named on every transaction, a handed pool's too (whose sessions the store does not set): a database
    // whose default is REPEATABLE READ or SERIALIZABLE would roll back two writers of one counter row (40001) where
    // READ COMMITTED waits for the first and reads its commit.
    const sql = 'BEGIN ISOLATION LEVEL READ COMMITTED';
    this.begun = this.pipelined ? this.client.query(sql) : this.afterLast(sql);
    // The first callback of this very promise, as the held statements' are the next ones: none made after can pass them.
    this.begun.then(() => { this.open = true; }, () => undefined);
    return this.begun;
  }

  /**
   * A WRITE NEVER LEAVES BEFORE `BEGIN` IS ANSWERED: were BEGIN refused (a timeout, a cancel), the server would commit it on
   * its own. A read may leave with BEGIN. What follows a held statement is held too, so the order stays the one written
   * (callbacks of one promise run in the order they were added).
   */
  send(sql: string, params?: readonly unknown[]): Promise<PgAnswer> {
    if (!this.pipelined) return this.afterLast(sql, params);
    if (this.open || (!this.held && READS.test(sql))) return this.client.query(sql, params);
    this.held = true;
    return this.begun.then(() => this.client.query(sql, params));
  }

  /** Behind every statement made, the held ones included: one that left after the ROLLBACK would be committed on its own. */
  async rollback(): Promise<void> {
    await this.begun.catch(() => undefined);
    await (this.pipelined ? this.client.query('ROLLBACK') : this.afterLast('ROLLBACK'));
  }

  /** The client as it came. */
  giveBack(): void { if (this.pipelined) this.flag.pipeline = false; }

  private afterLast(sql: string, params?: readonly unknown[]): Promise<PgAnswer> {
    const answer = this.last.then(() => this.client.query(sql, params));
    this.last = answer.catch(() => undefined);
    return answer;
  }
}

/**
 * After one statement fails the server refuses every later one (25P02) and answers COMMIT with a ROLLBACK and no error, so
 * the FIRST failure is the transaction's, whichever is seen first: the retry reads its code. Answers come in the order sent,
 * so the first one recorded is the cause. It is recorded where it arrives, never by waiting for the others (one of them is itself).
 */
class DeferredAnswers {
  private readonly waiting: Array<Promise<unknown>> = [];
  private readonly failures: unknown[] = [];

  add(answer: Promise<unknown>): void { this.waiting.push(answer.catch((e) => { this.failures.push(e); })); }

  /** Records a failure and gives the transaction's: the first one. */
  failed(e: unknown): unknown { this.failures.push(e); return this.failures[0]; }

  async allRead(): Promise<void> { while (this.waiting.length) await this.waiting.shift(); }

  async allSucceeded(): Promise<void> { await this.allRead(); if (this.failures.length) throw this.failures[0]; }
}

/** What a body is given: its statements, and `later`'s way to hand over an answer it does not wait for. */
export interface PgBody { query: SqlQuery; defer(answer: Promise<unknown>): void }

/** Runs `body` in one transaction. `brokenBy` is told a failure of the ROLLBACK itself: the client is not to be used again. */
export async function pgTransaction<T>(client: PgWire, body: (t: PgBody) => Promise<T>, brokenBy: (e: unknown) => void): Promise<T> {
  const order = new StatementOrder(client);
  const deferred = new DeferredAnswers();
  const defer = (answer: Promise<unknown>): void => deferred.add(answer);
  const query: SqlQuery = async (sql, params) => {
    try {
      const r = await order.send(sql, params);
      return { rows: r.rows ?? [], rowCount: r.rowCount ?? r.rows?.length ?? 0 };
    } catch (e) { throw deferred.failed(e); }
  };
  try {
    const begun = order.begin();
    if (order.pipelined) defer(begun); else await begun;
    const out = await body({ query, defer });
    // Every answer is read BEFORE the commit is sent: a deferred statement's check may still refuse the transaction.
    await deferred.allSucceeded();
    if ((await order.send('COMMIT')).command === 'ROLLBACK') throw new Error('@gnldev/durable: Postgres rolled the transaction back at COMMIT: a statement in it had failed');
    return out;
  } catch (e) {
    await order.rollback().catch(brokenBy);
    await deferred.allRead();
    throw e;
  } finally { order.giveBack(); }
}

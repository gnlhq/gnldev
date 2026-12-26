// SEVERAL STATEMENTS IN ONE TEXT, on MySQL and MariaDB. The driver sends a statement only when the one ahead of it is
// answered, so what costs a wait is not the statement but the text: statements whose answers nobody needs yet travel with
// the next one somebody does. The server runs a text's statements in order and stops at the first that fails.
//   canSendTogether   whether this pool's connections, and what stands between them and the server, take such a text;
//   mysqlTransaction  one attempt of a transaction: START TRANSACTION, the body, COMMIT; ROLLBACK when it throws;
//   mysqlSingle       the same for a transaction of one statement;
//   ReadsInOneText    a group's plain reads (together.ts), one text on one connection.
// Every text is made of the store's own statements; a value is given to the driver beside it, which escapes it into the text, as ever.
import { DeferredAnswers } from './deferred-answers.js';
import { positional, type QueryResult, type SqlQuery } from './dialect.js';

export interface MyWire { query(sql: string, values?: unknown[]): Promise<[unknown, unknown]> }
interface MyLent extends MyWire { release(): void; destroy(): void }
interface MyPoolWire { getConnection(): Promise<MyLent>; readonly pool?: { readonly config?: { readonly connectionConfig?: { readonly multipleStatements?: unknown } } } }

/** A text is kept well under the smallest `max_allowed_packet` in use (MariaDB's 16 MB); a larger statement goes alone. */
const TEXT_BYTES = 1 << 20;

const START = 'START TRANSACTION';

/** A statement as the driver takes it. */
export interface Statement { readonly text: string; readonly values: readonly unknown[]; readonly size: number }

export function statementOf(sql: string, params?: readonly unknown[]): Statement {
  const [text, values] = positional(sql, params);
  let size = text.length;
  // Escaped, a character may take two bytes and a byte of a buffer two digits.
  for (const v of values) size += typeof v === 'string' ? Buffer.byteLength(v) * 2 : v instanceof Uint8Array ? v.byteLength * 2 + 3 : 24;
  return { text, values, size };
}

export function answerOf(res: unknown): QueryResult {
  if (Array.isArray(res)) return { rows: res as Record<string, unknown>[], rowCount: res.length };
  return { rows: [], rowCount: Number((res as { affectedRows?: number } | null)?.affectedRows ?? 0) };
}

const isAnswer = (r: unknown): boolean => Array.isArray(r) || typeof (r as { affectedRows?: unknown } | null)?.affectedRows === 'number';

export async function sendText(c: MyWire, statements: readonly Statement[]): Promise<QueryResult[]> {
  const [res] = await c.query(statements.map((s) => s.text).join(';\n'), statements.flatMap((s) => s.values));
  if (statements.length === 1) return [answerOf(res)];
  if (!Array.isArray(res) || res.length !== statements.length || !res.every(isAnswer)) throw new Error(`@gnldev/durable: the server did not answer each of ${statements.length} statements sent together`);
  return res.map(answerOf);
}

/** Too many connections: the server's, one user's, one user's of another limit. */
const REFUSED = [1040, 1203, 1226];
/**
 * An error the server answered a STATEMENT with. A lost connection has no SQL state; a refused one has class 08, or an empty
 * state (MySQL refuses before it knows the client), or a statement's class (a user's own limit).
 */
const isStatementError = (e: unknown): boolean => {
  const { sqlState, errno } = (e ?? {}) as { sqlState?: unknown; errno?: number };
  return typeof sqlState === 'string' && sqlState.length === 5 && !sqlState.startsWith('08') && !REFUSED.includes(errno ?? 0);
};
const isDuplicate = (e: unknown): boolean => (e as { errno?: number } | null)?.errno === 1062;

/**
 * Asked once, at open. No: the pool is without the driver's `multipleStatements`; something between it and the server (a
 * proxy) does not run a transaction's text, or goes on after a statement of one failed; or the session reads a backslash as a
 * plain character (`NO_BACKSLASH_ESCAPES`, a handed pool's), where the driver's escaping of values does not hold.
 */
export async function canSendTogether(pool: MyPoolWire): Promise<boolean> {
  if (pool.pool?.config?.connectionConfig?.multipleStatements !== true) return false;
  const ask = (c: MyWire, ...texts: string[]): Promise<QueryResult[]> => sendText(c, texts.map((q) => statementOf(q)));
  let c: MyLent;
  try { c = await pool.getConnection(); } catch { return false; }
  try {
    const [, mode] = await ask(c, START, 'SELECT CAST(@@sql_mode AS CHAR) AS m', 'COMMIT');
    const escapes = !/NO_BACKSLASH_ESCAPES/i.test(String(mode!.rows[0]?.m));
    // The driver says only that the text failed, not what ran after: the statement behind the failure leaves a mark to read.
    const failed = await ask(c, 'SET @gnl_probe = 1', 'SELECT gnl_no_such_column AS n', 'SET @gnl_probe = 2').then(() => false, isStatementError);
    const stopped = failed && Number((await ask(c, 'SELECT @gnl_probe AS n'))[0]!.rows[0]?.n) === 1;
    c.release();
    return escapes && stopped;
  } catch { c.destroy(); return false; } // it may have a transaction open
}

interface Held extends Statement {
  /** A duplicate key is the body's to handle (`SqlTx.mayFail`): in a text of its own, so it is known to be its. */
  readonly mayFail: boolean;
  /** Nobody waits for its answer before the commit: it does not make a text leave. */
  deferred: boolean;
  resolve(r: QueryResult): void;
  reject(e: unknown): void;
}

/**
 * A connection's statements inside a transaction. One text at a time, and the next only when the last SUCCEEDED: a deadlock
 * ends the transaction on the server, and a statement sent after it would be committed on its own. For the same reason
 * nothing leaves once the transaction has failed: that failure is every later statement's answer.
 */
class HeldStatements {
  private readonly held: Held[] = [];
  private readonly made = new WeakMap<Promise<unknown>, Held>();
  private sending: Promise<void> | undefined;
  private closed = false;
  /** Whether anything reached the server: without it there is nothing to commit or roll back. */
  sent = false;

  constructor(private readonly conn: MyWire, private readonly together: boolean, private readonly outcome: DeferredAnswers) {}

  add(sql: string, params?: readonly unknown[], mayFail = false): Promise<QueryResult> {
    // The connection may be another transaction's by now.
    if (this.closed) return Promise.reject(new TypeError('@gnldev/durable: a statement was made after its transaction was over'));
    if (this.outcome.first) return Promise.reject(this.outcome.first.cause);
    let statement!: Held;
    const answer = new Promise<QueryResult>((resolve, reject) => { statement = { ...statementOf(sql, params), mayFail, deferred: false, resolve, reject }; });
    this.held.push(statement);
    this.made.set(answer, statement);
    // Decided after the caller's own turn: `later` says in it that nobody waits, and statements asked at once are all there.
    queueMicrotask(() => { this.go(); });
    return answer;
  }

  /** Nobody waits for this answer. False for one that `add` did not give (a helper's own promise). */
  defer(answer: Promise<unknown>): boolean {
    const statement = this.made.get(answer);
    if (statement) statement.deferred = true;
    return statement !== undefined;
  }

  /** Everything made so far is sent and answered, or refused by the transaction's failure; nothing more is taken. */
  async finish(): Promise<void> {
    this.closed = true;
    // Nothing but the START, not sent: a body that made no statement asks the server nothing.
    if (!this.sent && this.held.length === 1 && this.held[0]!.text === START) this.held.pop()!.resolve({ rows: [], rowCount: 0 });
    for (const s of this.held) s.deferred = false;
    this.go();
    while (this.sending) await this.sending;
  }

  private go(): void {
    if (this.sending) return;
    if (this.outcome.first) { for (const s of this.held.splice(0)) s.reject(this.outcome.first.cause); return; }
    if (!this.held.some((s) => !s.deferred)) return;
    this.sending = this.send(this.nextText()).finally(() => { this.sending = undefined; this.go(); });
  }

  private nextText(): Held[] {
    const first = this.held[0]!;
    let n = 1;
    let size = first.size;
    if (this.together && !first.mayFail) {
      while (n < this.held.length && !this.held[n]!.mayFail && size + this.held[n]!.size <= TEXT_BYTES) size += this.held[n++]!.size;
    }
    return this.held.splice(0, n);
  }

  private async send(text: Held[]): Promise<void> {
    this.sent = true;
    try {
      const answers = await sendText(this.conn, text);
      text.forEach((s, i) => s.resolve(answers[i]!));
    } catch (e) {
      // Recorded before anybody hears of it, so nothing leaves in between.
      if (!(text[0]!.mayFail && isDuplicate(e))) this.outcome.failed(e);
      for (const s of text) s.reject(e);
    }
  }
}

/** What a body is given. `defer` only where statements travel together: elsewhere each answer is waited for. */
export interface MyBody { query: SqlQuery; mayFail: SqlQuery; defer?(answer: Promise<unknown>, sent: Promise<unknown>): boolean }

/** Runs `body` in one transaction. `brokenBy` is told a failure of the ROLLBACK itself: the connection is not to be used again. */
export async function mysqlTransaction<T>(conn: MyWire, together: boolean, body: (t: MyBody) => Promise<T>, brokenBy: (e: unknown) => void): Promise<T> {
  const outcome = new DeferredAnswers();
  const statements = new HeldStatements(conn, together, outcome);
  const start = statements.add(START);
  outcome.add(start);
  if (together) statements.defer(start);
  try {
    if (!together) await start;
    const out = await body({
      query: (sql, params) => statements.add(sql, params),
      mayFail: (sql, params) => statements.add(sql, params, true),
      ...(together ? { defer: (answer: Promise<unknown>, sent: Promise<unknown>) => { const known = statements.defer(sent); if (known) outcome.add(answer); return known; } } : {}),
    });
    // Every answer is read BEFORE the commit is sent: a deferred statement's check may still refuse the transaction.
    await statements.finish();
    await outcome.allSucceeded();
    if (statements.sent) await conn.query('COMMIT');
    return out;
  } catch (e) {
    // What the body wrote before it threw is asked for all the same: had each been awaited, a failure of one (a duplicate
    // key, which runs the transaction again) would have come before the body's own refusal.
    await statements.finish();
    await outcome.allRead();
    if (statements.sent) await conn.query('ROLLBACK').catch(brokenBy);
    throw outcome.first ? outcome.first.cause : e;
  }
}

/**
 * A transaction of ONE statement (`TxOptions.single`), in one text with its START and COMMIT: a statement that fails keeps
 * the COMMIT from running. Not sent bare, as on Postgres: a handed pool's sessions may have `autocommit` off.
 */
export async function mysqlSingle<T>(conn: MyWire, body: (query: SqlQuery) => Promise<T>, brokenBy: (e: unknown) => void): Promise<T> {
  let made = false;
  return body(async (sql, params) => {
    if (made) throw new TypeError('@gnldev/durable: a single-statement transaction made a second statement');
    made = true;
    try {
      return (await sendText(conn, [statementOf(START), statementOf(sql, params), statementOf('COMMIT')]))[1]!;
    } catch (e) {
      await conn.query('ROLLBACK').catch(brokenBy);
      throw e;
    }
  });
}

interface Asked extends Statement { resolve(r: QueryResult): void; reject(e: unknown): void }

/**
 * The plain reads of one group: those asked while a text is on its way make the next one. Each is its own transaction and
 * fails alone, so when the server refuses one the reads of its text are asked again one by one; a lost connection fails them all.
 */
export class ReadsInOneText {
  private readonly asked: Asked[] = [];
  private busy = false;
  constructor(private readonly pool: MyWire) {}

  static takes(sql: string): boolean { return /^\s*SELECT\b/i.test(sql); }

  run(sql: string, params?: readonly unknown[]): Promise<QueryResult> {
    return new Promise((resolve, reject) => {
      this.asked.push({ ...statementOf(sql, params), resolve, reject });
      queueMicrotask(() => { void this.go(); });
    });
  }

  private async go(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.asked.length) {
        let n = 1;
        let size = this.asked[0]!.size;
        while (n < this.asked.length && size + this.asked[n]!.size <= TEXT_BYTES) size += this.asked[n++]!.size;
        await this.answer(this.asked.splice(0, n));
      }
    } finally { this.busy = false; }
  }

  private async answer(text: Asked[]): Promise<void> {
    try {
      const answers = await sendText(this.pool, text);
      text.forEach((r, i) => r.resolve(answers[i]!));
    } catch (e) {
      if (text.length === 1 || !isStatementError(e)) { for (const r of text) r.reject(e); return; }
      for (const r of text) await this.answer([r]);
    }
  }
}

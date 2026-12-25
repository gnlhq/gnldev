// The Postgres dialect and connection of the store layer (driver `pg`, loaded as today's PostgresStorage
// loads it: an optional peer, by Node at run time).
//
// THE EXACT TIME, whatever the session: a timestamptz is read as its UTC text with every microsecond
// (`to_char(col AT TIME ZONE 'UTC', …)` → `2026-11-28 14:08:01.123456+00`), so it is the same text on every
// connection — the store's own, or a handed pool's whose `TimeZone` and `DateStyle` are its owner's and never set
// by the store — and `$n::timestamptz` binds it back exactly (its offset is written out).
import { requireOptionalPeer } from '../../optional-peer.js';
import { LockLog, type LockRecorder } from '../lock-record.js';
import { exactRaw, exactTime, type ExactTime } from '../time.js';
import { laneOf, NarrowLane, SharedLane } from '../together.js';
import { runTransaction, type RetryReason, type TxOptions } from '../transaction.js';
import { money, type Money } from '../values.js';
import { pgTransaction } from './postgres-transaction.js';
import { bigIntOf, bufferOf, intOf, shortName, type QueryResult, type SqlDialect, type SqlEngine, type SqlQuery, type SqlTx } from './dialect.js';

const code = (e: unknown): string | undefined => (e as { code?: unknown } | null)?.code as string | undefined;

export const postgresDialect: SqlDialect = {
  name: 'postgres',
  family: 'postgres',
  id: (n) => `"${n.replace(/"/g, '""')}"`,
  table: (s) => `"gnl_${s}"`,
  storeNow: 'clock_timestamp()',
  plusMs: (t, ms) => `(${t} + (${ms}) * INTERVAL '1 millisecond')`,
  exactTimeRead: (c) => `to_char((${c}) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US"+00"')`,
  exactTimeBind: (p) => `${p}::timestamptz`,
  moneyBind: (p) => `${p}::numeric`,
  lockSuffix: (m) => (m === 'exclusive' ? ' FOR UPDATE' : ' FOR SHARE'),
  firstWins: 'on-conflict',
  classify(e): RetryReason | undefined {
    switch (code(e)) {
      case '40P01': return 'deadlock';
      case '40001': return 'serialization';
      case '23505': return 'duplicate';
      default: return undefined;
    }
  },
  isDuplicateKey: (e) => code(e) === '23505',
  jsonRead: (c, q) => `${q ? `${q}.` : ''}"${c}"::text AS "${c}"`,
  boolParam: (p) => `${p}::boolean`,
  bindBool: (b) => b,
  bindInt: (n) => (typeof n === 'bigint' ? n.toString() : n),
  bindBytes: (b) => bufferOf(b),
  bindMoney: (m) => m,
  bindTime: (t) => exactRaw(t, 'postgres'),
  readText: (v) => (v === null || v === undefined ? null : String(v)),
  readBytes: bufferOf,
  readInt: intOf,
  readBigInt: bigIntOf,
  readBool: (v) => (v === null || v === undefined ? null : v === true),
  readMoney: (v) => (v === null || v === undefined ? null : money('money', String(v))),
  readTime(v): ExactTime | null {
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string') throw new TypeError('@gnldev/durable: a Postgres time is read with exactTimeRead (its UTC text), never as a Date');
    return exactTime('postgres', v);
  },
};

interface PgClient { query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>; release(err?: unknown): void }
interface PgPool {
  connect(): Promise<PgClient>;
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  on(event: string, fn: (...a: any[]) => void): unknown;
  end(): Promise<void>;
}

const result = (r: { rows: Record<string, unknown>[]; rowCount: number | null }): QueryResult => ({ rows: r.rows ?? [], rowCount: r.rowCount ?? r.rows?.length ?? 0 });

/** The advisory lock key the schema's creators take, one at a time per database. */
import { explainRefusal, warnThinBudget, type ConnectionBudget } from './budget.js';

const SCHEMA_LOCK = 'SELECT pg_advisory_xact_lock(hashtext(\'gnl_store_schema\'))';

export async function openPostgres(opts: { connectionString?: string; pool?: unknown; poolSize?: number; warn?: (m: string) => void }): Promise<SqlEngine> {
  // THE HANDED POOL (lead ruling): a pool the class was given is the store's connection — no second pool, and it is
  // the class's to end. Otherwise the store opens its own pool on the connection string.
  const handed = opts.pool as PgPool | undefined;
  if (!handed && !opts.connectionString) throw new Error('@gnldev/durable: a Postgres store needs a pool or a connection string');
  const pool: PgPool = handed ?? new (requireOptionalPeer<{ Pool: new (c: Record<string, unknown>) => PgPool }>('pg').Pool)({ connectionString: opts.connectionString, max: opts.poolSize ?? 10 });
  const endOwn = (): Promise<void> => (handed ? Promise.resolve() : pool.end());
  if (!handed) pool.on('error', () => undefined); // an idle client's error: the next checkout reconnects
  const log = new LockLog();
  // THE CONNECTION BUDGET (budget.ts): read once at open; a refused connection afterwards names the arithmetic.
  let budget: ConnectionBudget | undefined;
  const explain = (e: unknown): never => { throw explainRefusal('postgres', budget, e); };
  // ONE STATEMENT AT A TIME PER CONNECTION: a client is checked out, and its session settings are sent and ANSWERED
  // before its first statement. They used to be sent from the pool's 'connect' event without waiting, so the first
  // statement was handed to a client still executing them — what `pg` deprecates (and will refuse in pg@9).
  const prepared = new WeakSet<PgClient>();
  // While a client is lent out its 'error' (a dropped connection) is heard here — the statement it carries fails
  // with it — rather than thrown as an unhandled event; the pool hears it again once the client is back.
  const ignore = (): void => undefined;
  const lent = (c: PgClient, on: boolean): void => { const e = c as unknown as { on?: (n: string, f: () => void) => void; removeListener?: (n: string, f: () => void) => void }; if (on) e.on?.('error', ignore); else e.removeListener?.('error', ignore); };
  const checkout = async (): Promise<PgClient> => {
    const c = await pool.connect().catch(explain);
    lent(c, true);
    if (handed || prepared.has(c)) return c;
    try {
      // READ COMMITTED for every statement of the session: the store's statements are written for it (design §1, as
      // MySQL's sessions), never for whatever `default_transaction_isolation` the database or its role was given. No
      // time zone is set: a time is read in UTC by its statement (`exactTimeRead`), as on a handed pool.
      await c.query(`SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED`);
    } catch (e) { lent(c, false); c.release(e); return explain(e); }
    prepared.add(c);
    return c;
  };
  // A client that can send ahead (`pg` 8.23: its `pipeline` is there, and off) carries a group's reads alone; an older one two at a time.
  const canSendAhead = (c: PgClient): boolean => (c as { pipeline?: unknown }).pipeline === false;
  let sendsAhead: boolean | undefined;
  const alone: SqlQuery = async (sql, params) => {
    const c = await checkout();
    sendsAhead ??= canSendAhead(c);
    let broken: unknown;
    // As `pool.query` did: a statement that failed gives its client back as broken (the pool drops it).
    try { return result(await c.query(sql, params as unknown[])); } catch (e) { broken = e; return explain(e); } finally { lent(c, false); c.release(broken); }
  };
  const query: SqlQuery = (sql, params) => {
    const lane = laneOf(pool, () => (sendsAhead
      ? new SharedLane<PgClient>(
        async () => { const c = await checkout(); (c as { pipeline?: unknown }).pipeline = true; return c; },
        (c, broken) => { (c as { pipeline?: unknown }).pipeline = false; lent(c, false); c.release(broken); },
      )
      : new NarrowLane()));
    if (!lane) return alone(sql, params);
    if (lane instanceof NarrowLane) return lane.run(() => alone(sql, params));
    return lane.run((c) => c.query(sql, params as unknown[])).then(result, explain);
  };
  // The budget is read FIRST, by the pool's own one-statement call (no session setting is needed to read it), so a
  // refusal of the store's first checkout -- its first statement or its schema at `init()` -- already names the
  // arithmetic. A server that cannot answer it is left alone: this is advice, not a gate.
  try {
    const serverMax = Number((await pool.query('SHOW max_connections')).rows[0]?.max_connections);
    if (Number.isFinite(serverMax)) {
      // A handed pool is the store's connection whatever size a caller asked for (the 0.18 probe opens it with 1):
      // the connections it reserves are its own `max`.
      const handedMax = Number((handed as { options?: { max?: unknown } } | undefined)?.options?.max);
      budget = { poolMax: Number.isInteger(handedMax) && handedMax > 0 ? handedMax : opts.poolSize ?? 10, serverMax };
      warnThinBudget('postgres', budget, opts.warn);
    }
  } catch { /* left alone, as said */ }
  let serverVersion: string;
  try {
    serverVersion = String((await query('SHOW server_version')).rows[0]?.server_version ?? '');
  } catch (e) { await endOwn().catch(() => undefined); throw e; }
  // PG-MEM (its version says so) cannot hold the store: the schema's generated columns (`runs.status`), its catalog
  // (`pg_tables`) and its advisory locks are not implemented there. Said at open, by name — not as the first DDL
  // statement it rejects, and not by falling back to a store in this process's memory.
  if (/\(pg-mem\)/.test(serverVersion)) {
    await endOwn().catch(() => undefined);
    throw new Error('@gnldev/durable: this Postgres pool is pg-mem, which cannot hold the store (it implements no generated column, no `pg_tables` catalog and no advisory lock) — for a store in this process use InMemoryStorage; for Postgres pass a real server.');
  }
  // ADVISORY LOCKS ARE REQUIRED (B18): the schema's creators, the process liveness and the run holds take them. A
  // Postgres server without them (a proxy or a fork that drops them) is refused here, at open, with a message, rather
  // than failing later in the middle of a run.
  try {
    await query(`SELECT pg_try_advisory_xact_lock(7140951082473365311::bigint) AS ok`);
  } catch (e) {
    await endOwn().catch(() => undefined);
    throw new Error(`@gnldev/durable: this Postgres server does not provide advisory locks (pg_try_advisory_xact_lock: ${(e as Error)?.message ?? String(e)}), which the store needs for its schema, its run holds and its process liveness — use a Postgres server (or a compatible one) that provides them.`);
  }

  const runner = {
    classify: postgresDialect.classify,
    async attempt<T>(fn: (tx: SqlTx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T> {
      const c = await checkout();
      let broken: unknown;
      try {
        return await pgTransaction(c, (t) => fn({ dialect: postgresDialect, locks, attempt, ...t }), (e) => { broken = e; });
      } finally { lent(c, false); c.release(broken); }
    },
  };
  // ONE STATEMENT IS ITS OWN TRANSACTION (`TxOptions.single`): BEGIN and COMMIT around it add two waits and no promise.
  const single = {
    classify: postgresDialect.classify,
    async attempt<T>(fn: (tx: SqlTx) => Promise<T>, locks: LockRecorder, attempt: number): Promise<T> {
      let made = false;
      return fn({
        dialect: postgresDialect, locks, attempt,
        query: async (sql, p) => {
          if (made) throw new TypeError('@gnldev/durable: a single-statement transaction made a second statement');
          made = true;
          return query(sql, p);
        },
      });
    },
  };
  const engine: SqlEngine = {
    family: 'sql',
    dialect: postgresDialect,
    log,
    serverVersion,
    transaction: (fn, o?: TxOptions) => runTransaction(o?.single ? single : runner, log, fn, o),
    query,
    schemaSession: (fn) => runTransaction(runner, log, async (tx) => { await tx.query(SCHEMA_LOCK); return fn(tx.query); }, { label: 'schema' }),
    async catalog(q) {
      const t = await q(`SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'gnl\\_%'`);
      const i = await q(`SELECT tablename, indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename LIKE 'gnl\\_%'`);
      return {
        tables: new Set(t.rows.map((r) => shortName(String(r.tablename)))),
        indexes: new Set(i.rows.map((r) => `${shortName(String(r.tablename))}/${String(r.indexname)}`)),
      };
    },
    close: endOwn,
  };
  return engine;
}

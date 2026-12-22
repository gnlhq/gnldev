// (Copy of k7b/cost.ts for round 2; the implementer holds that file.)
// K-7b measuring hook — what one run start costs the store, before and after K-7b.
//
//   countJournal(journal)  wraps a Journal: every method call is counted, as a READ or a WRITE by its name.
//                          Works for any store (in-memory, sqlite, …) because it sits on the Journal interface.
//   countPgStatements(pg)  counts the statements a real Postgres receives (pg.Client.prototype.query, the
//                          pool's callback form included), as READ (SELECT / WITH … SELECT) or WRITE (anything
//                          that changes rows, plus BEGIN/COMMIT so a transaction shows up as what it costs).
//
// The verifier uses these to compare a run start on the base (2cf7b992) with the K-7b branch; the numbers the
// base gives are recorded in k7b-testler.md and asserted where the decision leaves no room (see the test).
//
// Since PL135 (review finding 5) a local leg's count is Journal calls + the store's statements (countJournal), so work
// moved from Journal keys into the store's statements stays visible.
import { ownJournal, aroundEach } from '../own-journal.js';
import { countStoreStatements, type StoreStatements } from '../store-statements.js';

const WRITE_NAMES =/^(put|delete|del|remove|applyBatch|batch|claim|cas|compareAndSet|append|appendReady|appendMany|setCounter|incr|increment|bump|write|upsert|release|renew|acquire|purge|clear)/i;

/**
 * What a window cost, in ONE unit: Journal calls + the store's statements (PL135, review finding 5).
 * `reads`/`writes` are the sums; `journal` and `store` hold the two parts (the store's BEGIN/COMMIT/ROLLBACK — its `tx` —
 * are folded into `writes`, as the Postgres counter below counts them). `store` is absent where the store is not
 * counted here (`{ store: false }`: a Postgres leg, whose statement counter already sees the store's statements).
 */
export interface JournalCount {
  readonly reads: number; readonly writes: number;
  journal: { reads: number; writes: number };
  store?: StoreStatements;
  byMethod: Record<string, number>;
  reset(): void;
}

/**
 * `journal` wrapped so every Journal method call is counted, AND the statements of the store behind it (the in-memory
 * classes' and SQLite's own `node:sqlite` store connection, test/store-statements.ts) counted in the same window: a
 * run's admission, details, run lock, … moved from Journal keys onto the store and are no longer Journal calls.
 * Resolves after the store is open, so opening it is not counted.
 */
export async function countJournal<T extends object>(journal: T, opts: { store?: boolean } = {}): Promise<{ journal: T; count: JournalCount }> {
  const store = opts.store === false ? undefined : await countStoreStatements(journal);
  const count: JournalCount = {
    journal: { reads: 0, writes: 0 }, store, byMethod: {},
    get reads() { return this.journal.reads + (this.store?.reads ?? 0); },
    get writes() { return this.journal.writes + (this.store ? this.store.writes + this.store.tx : 0); },
    reset() { this.journal = { reads: 0, writes: 0 }; this.byMethod = {}; this.store?.reset(); },
  };
  // A store-made journal of its own over `journal` (a hand-made Proxy has no port, PL75d), each of its methods
  // counted on the instance. It counts the Journal's calls; what the engine asks the store's own operations
  // (admission, a run's details, the run lock) goes through the port: those are the store's statements above.
  const wrapped = ownJournal(journal, (real) => aroundEach(real, (prop, v) => (...args: unknown[]) => {
    count.byMethod[prop] = (count.byMethod[prop] ?? 0) + 1;
    if (WRITE_NAMES.test(prop)) count.journal.writes++; else count.journal.reads++;
    return v(...args);
  }));
  return { journal: wrapped as unknown as T, count };
}

export interface PgCount { reads: number; writes: number; other: number; reset(): void; stop(): void }

/** Counts every statement any pg.Client in this process sends from now until `stop()`. */
export function countPgStatements(pg: { Client: { prototype: { query: (...a: unknown[]) => unknown } } }): PgCount {
  const proto = pg.Client.prototype;
  const original = proto.query;
  const c: PgCount = {
    reads: 0, writes: 0, other: 0,
    reset() { this.reads = 0; this.writes = 0; this.other = 0; },
    stop() { proto.query = original; },
  };
  proto.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as unknown;
    const sql = typeof first === 'string' ? first : typeof (first as { text?: unknown })?.text === 'string' ? (first as { text: string }).text : '';
    const head = sql.trimStart().slice(0, 12).toUpperCase();
    if (/^(SELECT|WITH|SHOW)/.test(head) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(sql)) c.reads++;
    else if (/^(INSERT|UPDATE|DELETE|BEGIN|COMMIT|WITH|MERGE)/.test(head)) c.writes++;
    else c.other++;
    return original.apply(this, args);
  };
  return c;
}

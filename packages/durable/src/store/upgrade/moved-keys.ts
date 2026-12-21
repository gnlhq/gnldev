// THE MOVED KEYS (owner ruling of 8 Dec 2026, option A): `gnl upgrade` removes the 0.18 journal rows it moved, so a
// person's data lives in one place (the store) and the store's erasure covers it. The upgrade is one-way.
//   - THE BOOKKEEPING TABLE `gnl_upgrade_moved_keys` (one column, the journal key): the upgrade's own, created at its
//     start and dropped by its last journal step; not a table of the store's schema (no package, no reader).
//   - A MOVER records a journal key IN THE SAME TRANSACTION as the store rows it placed from that key, and only then:
//     a key a mover leaves (deferred, unreadable, refused by a tombstone, listed and not carried, or a key no step
//     understands) is never recorded, so it is never deleted. THE ONE EXCEPTION, a DROPPED key: a key the design does
//     not carry but whose value holds a person's text or id is recorded with the keys moved beside it (in the same
//     transaction), so it is deleted with them; nothing after the upgrade reads `gnl_run_journal`, so no erasure could
//     reach it there. Each mover names its dropped keys and reports them (`threads.ts`, THE DROPPED KEYS).
//   - THE STEP `legacy-journal-delete` (after every mover, before `legacy-drop`): page by page, ONE transaction per page
//     deletes the page's journal rows and their bookkeeping rows together; then the table is dropped. A kill at any
//     statement resumes: a committed page is gone from both, an uncommitted one is still in both, and a dropped table
//     means the step had finished its deletes. Keys are read by more than one step (a run's records by `legacy-runs`,
//     `legacy-questions`, `legacy-sides`, …), so nothing is deleted before every mover step is done.
import type { MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import type { SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { LEGACY_PAGE, legacyTableExists } from './legacy.js';

/** The bookkeeping table's full name (the same on every engine). */
export const MOVED_KEYS_TABLE = 'gnl_upgrade_moved_keys';
/** 0.18's journal table (not renamed: it keeps its name, `upgrade.ts`). */
const JOURNAL = 'gnl_run_journal';

async function sqlTableExists(e: SqlEngine, name: string): Promise<boolean> {
  const d = e.dialect;
  if (d.name === 'sqlite') return (await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [name])).rows.length > 0;
  return (await e.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = $1`, [name])).rows.length > 0;
}

/** Whether the bookkeeping table is there. */
export async function movedKeysTableExists(e: Engine): Promise<boolean> {
  if (e.family === 'mongo') return (await e.db.listCollections({ name: MOVED_KEYS_TABLE }).toArray()).length > 0;
  return sqlTableExists(e, MOVED_KEYS_TABLE);
}

/** The bookkeeping table, created when absent (before any mover runs; a MongoDB collection cannot be made inside a transaction everywhere). */
export async function ensureMovedKeysTable(e: Engine): Promise<void> {
  if (await movedKeysTableExists(e)) return;
  if (e.family === 'mongo') {
    try { await e.db.createCollection(MOVED_KEYS_TABLE); } catch (err) { if ((err as { codeName?: string }).codeName !== 'NamespaceExists') throw err; }
    return;
  }
  const d = e.dialect;
  // The key column as 0.18's journal key column is on that engine, so every journal key fits (`mysql-storage.ts:174`).
  const col = d.name === 'postgres' ? `${d.id('key')} text COLLATE "C" NOT NULL PRIMARY KEY`
    : d.name === 'sqlite' ? `${d.id('key')} TEXT NOT NULL PRIMARY KEY`
      : `${d.id('key')} VARBINARY(3072) NOT NULL PRIMARY KEY`;
  await e.query(`CREATE TABLE IF NOT EXISTS ${d.id(MOVED_KEYS_TABLE)} (${col})`);
}

const unique = (keys: readonly string[]): string[] => [...new Set(keys)];

/** Records journal keys as moved, in the caller's SQL transaction (the one that placed their store rows). */
export async function recordMovedSql(tx: SqlTx, keys: readonly string[]): Promise<void> {
  const ks = unique(keys);
  if (!ks.length) return;
  const d = tx.dialect;
  const k = d.id('key');
  for (let i = 0; i < ks.length; i += LEGACY_PAGE) {
    const part = ks.slice(i, i + LEGACY_PAGE);
    const vals = part.map((_, n) => `($${n + 1})`).join(', ');
    const tail = d.firstWins === 'on-conflict' ? ` ON CONFLICT (${k}) DO NOTHING` : ` ON DUPLICATE KEY UPDATE ${k} = ${k}`;
    await tx.query(`INSERT INTO ${d.id(MOVED_KEYS_TABLE)} (${k}) VALUES ${vals}${tail}`, part);
  }
}

/** The same on MongoDB (`_id` the journal key), in the caller's transaction. */
export async function recordMovedMongo(tx: MongoTx, keys: readonly string[]): Promise<void> {
  const ks = unique(keys);
  if (!ks.length) return;
  await tx.db.collection(MOVED_KEYS_TABLE).bulkWrite(
    ks.map((key) => ({ updateOne: { filter: { _id: key }, update: { $setOnInsert: { _id: key } }, upsert: true } })),
    { session: tx.session, ordered: true },
  );
}

/** Records journal keys as moved in the engine's own transaction kind (a mover whose transaction is either). */
export function recordMoved(tx: SqlTx | MongoTx, keys: readonly string[]): Promise<void> {
  return 'session' in tx ? recordMovedMongo(tx, keys) : recordMovedSql(tx, keys);
}

/**
 * Records journal keys as moved in a transaction of their own, for a mover whose rows are written through a store
 * port that opens its own transaction: called AFTER those rows are committed, so a kill before it replays the step
 * (its rows first wins, as every step's are) and records them then; the step is not done until this returns.
 */
export async function recordMovedAfter(e: Engine, keys: readonly string[]): Promise<void> {
  if (!keys.length) return;
  if (e.family === 'mongo') await e.transaction((tx) => recordMovedMongo(tx, keys), { label: 'upgrade.moved-keys' });
  else await e.transaction((tx) => recordMovedSql(tx, keys), { label: 'upgrade.moved-keys' });
}

export interface JournalDeleteReport {
  /** Journal rows deleted by this call. */
  readonly deleted: number;
  /** Recorded keys whose journal row was already gone (an earlier, interrupted call deleted it, or the journal is absent). */
  readonly alreadyGone: number;
  /** Whether the bookkeeping table was dropped by this call. */
  readonly dropped: boolean;
}

/** The step `legacy-journal-delete` (see the file's head). */
export async function deleteMovedJournalKeys(e: Engine): Promise<JournalDeleteReport> {
  if (!(await movedKeysTableExists(e))) return { deleted: 0, alreadyGone: 0, dropped: false };
  const journal = await legacyTableExists(e, 'run_journal');
  let deleted = 0, recorded = 0;
  if (e.family === 'mongo') {
    for (;;) {
      const page: string[] = (await e.db.collection(MOVED_KEYS_TABLE).find({}, { projection: { _id: 1 } }).sort({ _id: 1 }).limit(LEGACY_PAGE).toArray()).map((x: { _id: string }) => x._id);
      if (!page.length) break;
      recorded += page.length;
      deleted += await e.transaction(async (tx) => {
        const n = journal ? (await tx.db.collection(JOURNAL).deleteMany({ _id: { $in: page } }, { session: tx.session })).deletedCount ?? 0 : 0;
        await tx.db.collection(MOVED_KEYS_TABLE).deleteMany({ _id: { $in: page } }, { session: tx.session });
        return n;
      }, { label: 'upgrade.journal-delete' });
    }
    await e.db.collection(MOVED_KEYS_TABLE).drop();
    return { deleted, alreadyGone: recorded - deleted, dropped: true };
  }
  const d = e.dialect;
  const k = d.id('key');
  for (;;) {
    // The raw key values (not decoded): MySQL compares VARBINARY bytes with the bytes bound back.
    const page = (await e.query(`SELECT ${k} FROM ${d.id(MOVED_KEYS_TABLE)} ORDER BY ${k} LIMIT ${LEGACY_PAGE}`)).rows.map((r) => r.key);
    if (!page.length) break;
    recorded += page.length;
    const marks = page.map((_, n) => `$${n + 1}`).join(', ');
    deleted += await e.transaction(async (tx) => {
      const n = journal ? (await tx.query(`DELETE FROM ${d.id(JOURNAL)} WHERE ${k} IN (${marks})`, page)).rowCount ?? 0 : 0;
      await tx.query(`DELETE FROM ${d.id(MOVED_KEYS_TABLE)} WHERE ${k} IN (${marks})`, page);
      return n;
    }, { label: 'upgrade.journal-delete' });
  }
  await e.query(`DROP TABLE ${d.id(MOVED_KEYS_TABLE)}`);
  return { deleted, alreadyGone: recorded - deleted, dropped: true };
}

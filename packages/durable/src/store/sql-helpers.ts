// The shared statements every package's SQL implementation is written with: a locking read and THE
// FIRST-WINS INSERT, each noting its row lock in the transaction's lock record; and their MongoDB forms.
import { literal, mongoLong, mongoTime, type MongoTx } from './mongo-engine.js';
import type { LockMode } from './lock-record.js';
import { STORE_NOW, StoreNowPlus, isExactTime } from './time.js';
import { later, type Row, type SqlDialect, type SqlTx } from './sql-dialect/dialect.js';

/**
 * A value for a column, rendered for the dialect: STORE_NOW as the store's clock, an ExactTime bound back
 * exactly, a boolean or whole number in the dialect's form; anything else bound as it is (money and digests
 * are bound by the caller with `dialect.bindMoney` / `dialect.bindBytes`, since text cannot say it is money).
 */
export function render(tx: SqlTx, value: unknown, params: unknown[]): string {
  const d = tx.dialect;
  if (value === STORE_NOW) return d.storeNow;
  if (value instanceof StoreNowPlus) return d.plusMs(d.storeNow, String(value.ms));
  if (isExactTime(value)) { params.push(d.bindTime(value)); return d.exactTimeBind(`$${params.length}`); }
  if (typeof value === 'boolean') params.push(d.bindBool(value));
  else if (typeof value === 'bigint') params.push(d.bindInt(value));
  else params.push(value === undefined ? null : value);
  return `$${params.length}`;
}

/**
 * A run's own rows are read through its `runs` row (`$1` the organization, `$2` the run): a tree too large for one
 * transaction is removed `runs` rows first (cancel/paths.ts `deleteTreeIn`), and from that moment nobody reads the rest.
 */
export const whileRunIs = (d: SqlDialect): string => ` AND EXISTS (SELECT 1 FROM ${d.table('runs')} own WHERE own.org_id = $1 AND own.run_id = $2)`;

/**
 * A read of one row by its key, under a row lock (`FOR UPDATE` / `FOR SHARE`; MariaDB `LOCK IN SHARE MODE`;
 * SQLite none, BEGIN IMMEDIATE holding the file), noted in the lock record before it is taken.
 * `columns` are SELECT expressions (a time read exactly: `dialect.exactTimeRead('updated_at') AS updated_at`).
 */
export async function lockedRead(tx: SqlTx, o: { table: string; key: Record<string, unknown>; mode: LockMode; columns: readonly string[] }): Promise<Row | undefined> {
  const d = tx.dialect;
  const params: unknown[] = [];
  const where = Object.entries(o.key).map(([c, v]) => `${d.id(c)} = ${render(tx, v, params)}`).join(' AND ');
  tx.locks.note(o.table, Object.values(o.key), o.mode);
  const r = await tx.query(`SELECT ${o.columns.join(', ')} FROM ${d.table(o.table)} WHERE ${where}${d.lockSuffix(o.mode)}`, params);
  return r.rows[0];
}

/**
 * THE FIRST-WINS INSERT (§9e): the row is inserted when its key is absent, and the caller is told which,
 * never from a row count that cannot tell:
 *   - Postgres, SQLite: `INSERT … ON CONFLICT (<key>) DO NOTHING`, its row count (1 inserted, 0 existed);
 *   - MySQL/MariaDB, LOCK-FIRST: `SELECT … FOR UPDATE` on the key; found: it existed; absent: a plain
 *     INSERT. A duplicate-key error (another transaction inserted the key in between) rolls the whole
 *     transaction back and the transaction helper runs it again, when the SELECT finds the winner's row.
 * The key's exclusive lock is noted in the lock record on every dialect.
 */
export async function firstWinsInsert(tx: SqlTx, o: { table: string; key: Record<string, unknown>; values: Record<string, unknown> }): Promise<'inserted' | 'existed'> {
  const d = tx.dialect;
  const all = { ...o.key, ...o.values };
  const params: unknown[] = [];
  const cols = Object.keys(all).map((c) => d.id(c)).join(', ');
  const vals = Object.values(all).map((v) => render(tx, v, params)).join(', ');
  if (d.firstWins === 'on-conflict') {
    tx.locks.note(o.table, Object.values(o.key), 'exclusive');
    const r = await tx.query(`INSERT INTO ${d.table(o.table)} (${cols}) VALUES (${vals}) ON CONFLICT (${Object.keys(o.key).map((c) => d.id(c)).join(', ')}) DO NOTHING`, params);
    return r.rowCount === 1 ? 'inserted' : 'existed';
  }
  const found = await lockedRead(tx, { table: o.table, key: o.key, mode: 'exclusive', columns: ['1 AS found'] });
  if (found) return 'existed';
  // Its one failure is another's insert in between, and that runs the whole transaction again.
  await later(tx, tx.query(`INSERT INTO ${d.table(o.table)} (${cols}) VALUES (${vals})`, params), { rows: 1 });
  return 'inserted';
}

/**
 * THE FIRST-USE INSERT (design §1 R13, K3): insert-if-absent of an owner's row by a MARK READER, whose outcome
 * decides nothing (the share read that follows does), so it takes no exclusive lock on an existing row:
 *   - Postgres, SQLite: `INSERT … ON CONFLICT (<key>) DO NOTHING` (no lock on an existing row);
 *   - MySQL/MariaDB: a plain INSERT, its duplicate-key error caught (InnoDB rolls back that statement only and
 *     holds a SHARED lock on the existing row, the mode of the share read that follows); never lock-first,
 *     which would take every reader's row exclusive and serialize the readers of one owner.
 * Noted in the lock record as a shared lock of the key.
 */
export async function firstUseInsert(tx: SqlTx, o: { table: string; key: Record<string, unknown>; values: Record<string, unknown> }): Promise<void> {
  const d = tx.dialect;
  const all = { ...o.key, ...o.values };
  const params: unknown[] = [];
  const cols = Object.keys(all).map((c) => d.id(c)).join(', ');
  const vals = Object.values(all).map((v) => render(tx, v, params)).join(', ');
  tx.locks.note(o.table, Object.values(o.key), 'shared');
  if (d.firstWins === 'on-conflict') {
    await later(tx, tx.query(`INSERT INTO ${d.table(o.table)} (${cols}) VALUES (${vals}) ON CONFLICT (${Object.keys(o.key).map((c) => d.id(c)).join(', ')}) DO NOTHING`, params), { rows: 'any' });
    return;
  }
  try {
    await tx.mayFail(`INSERT INTO ${d.table(o.table)} (${cols}) VALUES (${vals})`, params);
  } catch (e) {
    if (!d.isDuplicateKey(e)) throw e;
  }
}

// ── MongoDB ─────────────────────────────────────────────────────────────────────────────────────────

/** A value for an update pipeline's `$set`: STORE_NOW (and a time from it on) as `$$NOW`, an ExactTime as its Date, anything else a literal. */
export function mongoValue(v: unknown): unknown {
  if (v === STORE_NOW) return '$$NOW';
  if (v instanceof StoreNowPlus) return { $add: ['$$NOW', v.ms] };
  if (isExactTime(v)) return literal(mongoTime(v));
  return literal(v === undefined ? null : v);
}

/**
 * MONGODB'S FOR UPDATE (R13; ruling (a) on A3, 28 Nov 2026): the write an exclusive read makes. MongoDB takes no
 * lock for a read: what fences a document against a concurrent writer is the transaction's write conflict, so a
 * read that SQL takes `FOR UPDATE` WRITES the document: `fence`, a 64-bit counter (MongoDB only, never read), `$inc`
 * by 1, a write that changes the document every time (an update that changes nothing writes nothing and fences
 * nothing, QC5). A concurrent writer of the document then meets a write conflict and one of the two runs again
 * whole. A SHARED read writes nothing.
 */
export function mongoFenceUpdate(): { $inc: { fence: unknown } } {
  return { $inc: { fence: mongoLong('fence', 1) } };
}

/** Whether a MongoDB update document is the fence write alone (`mongoFenceUpdate`), not a write of the document's content. */
export function isMongoFenceUpdate(update: unknown): boolean {
  if (typeof update !== 'object' || update === null || Array.isArray(update)) return false;
  const keys = Object.keys(update);
  const inc = (update as { $inc?: unknown }).$inc;
  return keys.length === 1 && keys[0] === '$inc' && typeof inc === 'object' && inc !== null && Object.keys(inc).length === 1 && 'fence' in inc;
}

/**
 * A read of one document by its key in the transaction, noted in the lock record, in the place the SQL form
 * takes its row lock. `exclusive` (SQL `FOR UPDATE`): the read IS the fence write (`findOneAndUpdate` with
 * `mongoFenceUpdate`, one statement, no upsert), so it conflicts with every concurrent writer of the document;
 * an absent document is fenced by its creator's insert (a duplicate key or a write conflict). `shared`: a plain
 * read, which writes nothing.
 */
export async function mongoLockedRead(tx: MongoTx, o: { table: string; key: Record<string, unknown>; mode: LockMode }): Promise<Record<string, unknown> | null> {
  tx.locks.note(o.table, Object.values(o.key), o.mode);
  if (o.mode === 'exclusive') return tx.coll(o.table).findOneAndUpdate(o.key, mongoFenceUpdate(), { session: tx.session, returnDocument: 'after' });
  return tx.coll(o.table).findOne(o.key, { session: tx.session });
}

/** The fence write over documents already read (MONGODB'S FOR UPDATE), for an exclusive read of several by a filter. */
export async function mongoFenceMany(tx: MongoTx, table: string, filter: Record<string, unknown>): Promise<void> {
  await tx.coll(table).updateMany(filter, mongoFenceUpdate(), { session: tx.session });
}

/** In an upsert's update pipeline: whether the document is being made by it. One that exists has its `_id`. */
const BEING_MADE = { $eq: [{ $type: '$_id' }, 'missing'] };

/** `mongoFenceUpdate`'s write inside a pipeline that may also make the document: a document being made keeps the one it is given, if any. */
export const mongoFenceUnlessMade = (): Record<string, unknown> => ({
  fence: { $cond: [BEING_MADE, { $ifNull: ['$fence', '$$REMOVE'] }, { $add: [{ $ifNull: ['$fence', mongoLong('fence', 0)] }, mongoLong('fence', 1)] }] },
});

/** A time field set only on a document being made. */
export const mongoMadeAt = (field: string): Record<string, unknown> => ({ [field]: { $cond: [BEING_MADE, '$$NOW', `$${field}`] } });

/** One upsert that makes the document when its key is absent, and else writes its `fence` alone (MONGODB'S FOR UPDATE). */
function firstWinsPipeline(o: { key: Record<string, unknown>; values: Record<string, unknown> }): unknown[] {
  const made: Record<string, unknown> = {};
  for (const [k, v] of Object.entries({ ...o.key, ...o.values })) made[k] = mongoValue(v);
  return [{ $replaceWith: { $cond: [BEING_MADE, { $mergeObjects: ['$$ROOT', made] }, '$$ROOT'] } }, { $set: mongoFenceUnlessMade() }];
}

/**
 * THE FIRST-USE INSERT on MongoDB, the form of `firstUseInsert`: noted in the lock record as a shared lock of
 * the key (as on the SQL engines). The key is read in the transaction first and the document is inserted
 * (an upsert through an update pipeline) ONLY when it is absent, so a reader of an existing owner writes
 * nothing and two readers of one owner do not conflict. A concurrent first use meets a write conflict or a
 * duplicate key, and the transaction helper runs the whole transaction again. Answers the document when it was there:
 * the transaction reads one snapshot, so reading it again would give the same.
 */
export async function mongoFirstUseInsert(tx: MongoTx, o: { table: string; key: Record<string, unknown>; values: Record<string, unknown> }): Promise<Record<string, any> | undefined> {
  tx.locks.note(o.table, Object.values(o.key), 'shared');
  const found = await tx.coll(o.table).findOne(o.key, { session: tx.session });
  if (found) return found;
  const set: Record<string, unknown> = {};
  for (const [k, v] of Object.entries({ ...o.key, ...o.values })) set[k] = mongoValue(v);
  await tx.coll(o.table).updateOne(o.key, [{ $set: set }], { upsert: true, session: tx.session });
  return undefined;
}

/**
 * THE FIRST-WINS INSERT on MongoDB, in ONE statement: an upsert that makes the document when the key is absent
 * (STORE_NOW is `$$NOW`), and else fences the one that is there (MONGODB'S FOR UPDATE), leaving the rest of it as it
 * is. A concurrent creator meets a write conflict or a duplicate key, and its whole transaction runs again and finds
 * the winner's document.
 */
export async function mongoFirstWins(tx: MongoTx, o: { table: string; key: Record<string, unknown>; values: Record<string, unknown> }): Promise<'inserted' | 'existed'> {
  tx.locks.note(o.table, Object.values(o.key), 'exclusive');
  const r = await tx.coll(o.table).updateOne(o.key, firstWinsPipeline(o), { upsert: true, session: tx.session });
  return r.upsertedCount === 1 ? 'inserted' : 'existed';
}

/** `mongoFirstWins` for a caller that goes on with the document that was there: it comes with the answer (absent: this one made it). */
export async function mongoFirstWinsOr(tx: MongoTx, o: { table: string; key: Record<string, unknown>; values: Record<string, unknown> }): Promise<Record<string, any> | undefined> {
  tx.locks.note(o.table, Object.values(o.key), 'exclusive');
  const r = await tx.coll(o.table).findOneAndUpdate(o.key, firstWinsPipeline(o), { upsert: true, returnDocument: 'after', includeResultMetadata: true, session: tx.session });
  return r.lastErrorObject?.updatedExisting === true ? r.value : undefined;
}

/**
 * THE UPGRADE'S INSERT-IF-ABSENT on MongoDB: the form of `firstWinsInsert` on Postgres/SQLite (`INSERT … ON CONFLICT
 * DO NOTHING`), which writes nothing to a row that is already there. The key is read in the transaction (a plain
 * read, NO fence write); found: it existed and the document is left as it is; absent: an upsert through an update
 * pipeline (so STORE_NOW is `$$NOW`). A concurrent creator meets a write conflict or a duplicate key, and the whole
 * transaction runs again and reads the winner's document. For an upgrade step, whose run again must leave every
 * row it already wrote untouched (`mongoFirstWins` fences an existing document: a write on every re-run).
 */
export async function mongoInsertIfAbsent(tx: MongoTx, o: { table: string; key: Record<string, unknown>; values: Record<string, unknown> }): Promise<'inserted' | 'existed'> {
  tx.locks.note(o.table, Object.values(o.key), 'exclusive');
  if (await tx.coll(o.table).findOne(o.key, { session: tx.session })) return 'existed';
  const set: Record<string, unknown> = {};
  for (const [k, v] of Object.entries({ ...o.key, ...o.values })) set[k] = mongoValue(v);
  const r = await tx.coll(o.table).updateOne(o.key, [{ $set: set }], { upsert: true, session: tx.session });
  return r.upsertedCount === 1 ? 'inserted' : 'existed';
}

/**
 * A run's event at `seq` (`run_events`), first wins, inside the caller's transaction: the one insert "append a run event"
 * makes, shared by the operations that write a run's FINAL event in the same transaction as the clear of its executor
 * record (steps.settleExecution `cleared`, endings.finishEnding), so a follower that reads the record gone finds it.
 */
export function appendRunEventIn(tx: SqlTx, orgId: string, runId: string, seq: number, payload: string): Promise<'inserted' | 'existed'> {
  return firstWinsInsert(tx, { table: 'run_events', key: { org_id: orgId, run_id: runId, seq: tx.dialect.bindInt(seq) }, values: { v: tx.dialect.bindInt(1), payload, created_at: STORE_NOW } });
}

/** MongoDB: as `appendRunEventIn`. */
export function appendRunEventInMongo(tx: MongoTx, orgId: string, runId: string, seq: number, payload: string): Promise<'inserted' | 'existed'> {
  return mongoFirstWins(tx, { table: 'run_events', key: { org_id: orgId, run_id: runId, seq: mongoLong('value', seq) }, values: { v: mongoLong('value', 1), payload, created_at: STORE_NOW } });
}

/** The final event's number was taken: the clear it rides with is not written (the caller retries or gives the ending back). */
export class FinalEventTakenError extends Error {
  constructor(runId: string, seq: number) {
    super(`@gnldev/durable: run '${runId}': event ${seq} is already written; the record is not cleared without its final event`);
    this.name = 'FinalEventTakenError';
  }
}

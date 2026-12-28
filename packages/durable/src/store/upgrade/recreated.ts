// A RENAMED TABLE MADE AGAIN. The upgrade's rename moves `gnl_runs` to `gnl_legacy018_runs`; killed before the rename is
// recorded, it leaves a database with none of the clashing names, on which a 0.18 process boots as on a new one: it
// makes the nine tables again and serves. Each rename is atomic, so with the legacy name taken the table under the old
// name is never "the original, not renamed yet": the LEGACY one is the original, and what stands beside it is
//   - EMPTY: dropped;
//   - WITH ROWS, set aside under its `gnl_kept018_` name, every row kept, and reported (stray.ts), except where that would
//     be a guess. THE UNCLEAR ONES, refused before anything is changed, with the two ways out in the message:
//       `gnl_runs` with any row: 0.18 served runs after the rename. Their records are in the journal, which no rename
//       moved, and the upgrade finds a run by its `gnl_runs` row: set aside, a run 0.18 ended would not be in the store,
//       and its id would run again. Or a 0.18 backup was restored over the killed upgrade, and this is the original;
//       any other table but the cache that shares a key with the renamed one: two rows of one record (or, again, a
//       restored backup). A cache entry is a copy of what its key computes: which of two is newer does not matter.
import type { MongoEngine } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { LEGACY_TABLES, type LegacyTable } from './legacy.js';
import { CLASHING_TABLES, legacyName } from './names.js';
import { dropOrphanGuards } from './rename.js';
import { moveAsideMongo, moveAsideSql, strayTables, withRows } from './stray.js';

/** A table made again holds rows, and whether they or the renamed table's are the current ones cannot be told. */
export class RecreatedTablesUnclearError extends Error {
  override readonly name = 'RecreatedTablesUnclearError';
  constructor(readonly tables: readonly string[]) {
    const pairs = tables.map((t) => `${t} beside ${legacyName(t)}`).join(', ');
    super(`@gnldev/durable: the upgrade was stopped after it renamed the 0.18 tables, and 0.18 tables with rows stand under the old names again (${pairs}). `
      + 'Either a 0.18 process served this database since, or a 0.18 backup was restored over it; which rows are current cannot be told, so nothing was changed. Stop every 0.18 process and back up the database. Then, '
      + `if a backup was restored: drop every ${legacyName('gnl_')}* table (the backup's own tables are then upgraded). `
      + 'If 0.18 served since: for each table named above, copy the rows to keep into its renamed table (the columns are the same; where both hold a key, keep the row you want), then drop the one under the old name. '
      + 'After either, `gnl upgrade` finishes.');
  }
}

/** The clashing names under which a 0.18-shaped table stands beside its renamed one. */
export async function recreatedTables(e: Engine): Promise<string[]> {
  const out: string[] = [];
  for (const t of await strayTables(e)) if (await present(e, legacyName(t))) out.push(t);
  return out;
}
async function present(e: Engine, name: string): Promise<boolean> {
  if (e.family === 'mongo') return (await e.db.listCollections({ name }).toArray()).length > 0;
  const d = e.dialect;
  return (await e.query(d.name === 'sqlite'
    ? `SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`
    : `SELECT table_name FROM information_schema.tables WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = $1`, [name])).rows.length > 0;
}

const shortOf = (table: string): LegacyTable => table.slice('gnl_'.length) as LegacyTable;

/** Whether a record has a row in both tables. */
async function sharesKey(e: Engine, table: string): Promise<boolean> {
  const spec = LEGACY_TABLES[shortOf(table)];
  if (e.family === 'mongo') return sharesKeyMongo(e, table, spec);
  const d = e.dialect;
  const on = spec.key.map((k) => `o.${d.id(k)} = l.${d.id(k)}`).join(' AND ');
  return (await e.query(`SELECT 1 AS x FROM ${d.id(table)} o JOIN ${d.id(spec.name)} l ON ${on} LIMIT 1`)).rows.length > 0;
}
async function sharesKeyMongo(e: MongoEngine, table: string, spec: (typeof LEGACY_TABLES)[LegacyTable]): Promise<boolean> {
  // A message's and a batch's `_id` is the driver's: their key is the fields of their unique index.
  const fields = Object.values(spec.mongo).some((f) => f === '_id' || f.startsWith('_id.')) ? ['_id'] : spec.key.map((k) => spec.mongo[k]!);
  const legacy = e.db.collection(spec.name);
  let page: Array<Record<string, unknown>> = [];
  const hit = async (): Promise<boolean> => page.length > 0 && (await legacy.findOne({ $or: page }, { projection: { _id: 1 } })) !== null;
  for await (const doc of e.db.collection(table).find({}, { projection: Object.fromEntries(fields.map((f) => [f, 1])) }) as AsyncIterable<Record<string, unknown>>) {
    page.push(Object.fromEntries(fields.map((f) => [f, doc[f]])));
    if (page.length < 500) continue;
    if (await hit()) return true;
    page = [];
  }
  return hit();
}

/** THE UNCLEAR ONES among `recreated` (the file's head): all of them named, before anything is changed. */
export async function refuseUnclearRecreated(e: Engine, recreated: readonly string[]): Promise<void> {
  const unclear: string[] = [];
  for (const t of await withRows(e, recreated)) if (t === 'gnl_runs' || (t !== 'gnl_cache' && (await sharesKey(e, t)))) unclear.push(t);
  if (unclear.length) throw new RecreatedTablesUnclearError(unclear);
}

/**
 * Every table made again taken out of the rename's way. It is renamed to its kept name first, where no writer reaches it,
 * and dropped there if it is empty: a row written up to the rename is seen, on every engine. Run again after a kill, it
 * finishes (an empty table a killed call left under a kept name holds nothing).
 */
export async function settleRecreated(e: Engine): Promise<void> {
  const recreated = await recreatedTables(e);
  await refuseUnclearRecreated(e, recreated);
  for (const t of CLASHING_TABLES.filter((x) => recreated.includes(x))) {
    if (e.family === 'mongo') {
      const kept = await moveAsideMongo(e, t);
      if (kept !== undefined && !(await withRows(e, [kept])).length) await e.db.collection(kept).drop();
      continue;
    }
    const d = e.dialect;
    await e.schemaSession(async (q) => {
      const kept = await moveAsideSql(d, q, t);
      if (!(await q(`SELECT 1 AS x FROM ${d.id(kept)} LIMIT 1`)).rows.length) await q(`DROP TABLE ${d.id(kept)}`);
    });
  }
  // Also when the operator dropped it (the message's way out).
  if (e.family === 'sql' && e.dialect.name === 'sqlite') await e.schemaSession((q) => dropOrphanGuards(q));
}

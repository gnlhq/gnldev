// THE TABLES A 0.18 PROCESS LEAVES IN A STORE OF THIS VERSION. A store that records its format (`schema_version`) was
// upgraded, or born new; a table under a clashing name in 0.18's shape (no `org_id`; on MongoDB no validator) in it was
// made by a 0.18 process that still ran (a rolling deploy, a forgotten worker), not by a 0.18 store:
//   - AT ITS BOOT, before it is refused: 0.18 runs its `CREATE TABLE IF NOT EXISTS` list, then fails on an index of a
//     table of ours. MySQL, MariaDB and MongoDB have run the whole list by then: every table of a package this store
//     does not hold is there, EMPTY (`gnl_cache`; the memory package's `gnl_messages`, `gnl_message_batches`,
//     `gnl_observations`, `gnl_working_memory`, `gnl_vectors`). Postgres fails before the first of them, and on SQLite
//     0.18 is refused before its list. `gnl_runs`, `gnl_threads` and `gnl_counters` are core's: always there, never made.
//   - BY A PROCESS THAT BOOTED BEFORE THE UPGRADE, WITH ROWS: its boot is behind it, so its cache (or working memory,
//     or vector) write goes to whatever has the name: the empty table another 0.18 boot made (SQL), or a collection its
//     own upsert creates (MongoDB).
// So: AN EMPTY ONE says nothing. It refuses no open and stops no upgrade, and the package that owns the name replaces it
// on first use. ONE WITH ROWS is never dropped, merged or passed over: the store refuses to open, and `gnl upgrade` SETS
// IT ASIDE under `gnl_kept018_<name>`, every row kept, and names it in its report (nothing says whether 0.18's
// record or this version's is the current one, so merging it into the store's own rows would be a guess).
// AN INDEX OF ITS OWN ON A CORE TABLE OF OURS is left by a refused boot on MongoDB alone (`leftIndexes`): `gnl_runs_updated`,
// made before the first index whose name is ours with other keys. Every write of a run pays for it and nothing reads it, so
// `gnl upgrade` drops it (the open never does). On SQL nothing is left there: 0.18's first index on `gnl_runs` names
// `updated_at`, a column ours does not have, and its boot ends at that statement, before any of its ALTER TABLE. So there is no
// column of 0.18's to remove, and a column found on a table of ours is never dropped: 0.18's boot did not make it.
import { StoreUpgradeRequiredError } from '../errors.js';
import type { MongoEngine } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import type { MongoTableBlock } from '../schema/ddl.js';
import type { SqlDialect, SqlEngine, SqlQuery } from '../sql-dialect/dialect.js';
import { CLASHING_TABLES, CORE_CLASHING_TABLES, KEPT_PREFIX } from './names.js';
import { renameTable } from './rename.js';

/** One table set aside: its name, the name it has now, and its rows. */
export interface KeptTable { readonly table: string; readonly keptAs: string; readonly rows: number }

/** The tables among `names` in 0.18's shape (one statement). */
async function straysSql(d: SqlDialect, q: SqlQuery, names: readonly string[]): Promise<string[]> {
  const marks = names.map((_, i) => `$${i + 1}`).join(', ');
  const schema = d.name === 'postgres' ? 'current_schema()' : 'DATABASE()';
  const r = await q(d.name === 'sqlite'
    ? `SELECT m.name AS t FROM sqlite_master m WHERE m.type = 'table' AND m.name IN (${marks}) AND NOT EXISTS (SELECT 1 FROM pragma_table_info(m.name, 'main') p WHERE p.name = 'org_id')`
    : `SELECT t.table_name AS t FROM information_schema.tables t WHERE t.table_schema = ${schema} AND t.table_name IN (${marks}) `
      + `AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.column_name = 'org_id')`, [...names]);
  const there = new Set(r.rows.map((x) => d.readText(x.t)));
  return names.filter((n) => there.has(n));
}
async function straysMongo(e: MongoEngine, names: readonly string[]): Promise<string[]> {
  const live = await e.db.listCollections({ name: { $in: [...names] } }).toArray() as Array<{ name: string; options?: { validator?: unknown } }>;
  const there = new Set(live.filter((c) => !c.options?.validator).map((c) => c.name));
  return names.filter((n) => there.has(n));
}

/** The clashing names that hold a table of 0.18's shape (full names, in CLASHING_TABLES' order). */
export function strayTables(e: Engine): Promise<string[]> {
  return e.family === 'mongo' ? straysMongo(e, CLASHING_TABLES) : straysSql(e.dialect, e.query, CLASHING_TABLES);
}

/** A table as a statement names it: on SQLite the file's own, never a TEMP one of the same name. */
const at = (d: SqlDialect, name: string): string => (d.name === 'sqlite' ? `main.${d.id(name)}` : d.id(name));

const holdsRow = async (d: SqlDialect, q: SqlQuery, name: string): Promise<boolean> => (await q(`SELECT 1 AS x FROM ${at(d, name)} LIMIT 1`)).rows.length > 0;

/** The tables among `names` (all there) that hold a row. */
export async function withRows(e: Engine, names: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const n of names) if (e.family === 'mongo' ? (await e.db.collection(n).findOne({}, { projection: { _id: 1 } })) !== null : await holdsRow(e.dialect, e.query, n)) out.push(n);
  return out;
}

/** Refuses a store that records its format with 0.18's tables in place of its core ones (StoreUpgradeRequiredError, `replaced`). */
export function refuseReplacedCore(store: string, strays: readonly string[]): void {
  const core = strays.filter((t) => CORE_CLASHING_TABLES.includes(t));
  if (core.length) throw new StoreUpgradeRequiredError(store, core, false, 'replaced');
}

/**
 * The indexes 0.18 makes on the core collections under names this version does not use (0.18.0 `mongo-storage.ts` INDEXES).
 * Its boot leaves the first; its own `gnl upgrade` makes every one whose name is missing.
 */
const INDEXES_018: ReadonlyArray<{ readonly coll: string; readonly name: string; readonly key: Readonly<Record<string, number>> }> = [
  { coll: 'gnl_runs', name: 'gnl_runs_updated', key: { updated_at: 1, _id: 1 } },
  { coll: 'gnl_runs', name: 'gnl_runs_status', key: { status: 1, created_at: 1, _id: 1 } },
  { coll: 'gnl_runs', name: 'gnl_runs_resource', key: { resource_id: 1, created_at: 1, _id: 1 } },
  { coll: 'gnl_counters', name: 'gnl_counters_key', key: { k: 1 } },
  { coll: 'gnl_threads', name: 'gnl_threads_res', key: { resource_id: 1, updated_at: -1 } },
];
/** What an index with no option carries. Any other field (unique, a filter, a TTL, a collation, hidden) is an operator's. */
const PLAIN_INDEX_FIELDS: ReadonlySet<string> = new Set(['v', 'key', 'name', 'ns']);
const keysText = (k: unknown): string => JSON.stringify(Object.entries(k as object).map(([f, v]) => [f, Number(v)]));

/**
 * 0.18's indexes on the core collections of a store of this version: each one's name, keys in order and lack of options as
 * 0.18 makes it. A collection with no validator is not this version's, and is not looked at. SQL: none (the file's head).
 */
export async function leftIndexes(e: Engine): Promise<Array<{ readonly coll: string; readonly name: string }>> {
  if (e.family !== 'mongo') return [];
  const live = await e.db.listCollections({ name: { $in: [...CORE_CLASHING_TABLES] } }).toArray() as Array<{ name: string; options?: { validator?: unknown } }>;
  const out: Array<{ coll: string; name: string }> = [];
  for (const { name: coll } of live.filter((c) => c.options?.validator)) {
    for (const i of await e.db.collection(coll).listIndexes().toArray() as Array<{ name: string; key: unknown }>) {
      const of018 = INDEXES_018.find((x) => x.coll === coll && x.name === i.name);
      if (of018 && keysText(i.key) === keysText(of018.key) && Object.keys(i).every((f) => PLAIN_INDEX_FIELDS.has(f))) out.push({ coll, name: i.name });
    }
  }
  return out;
}

/** `gnl upgrade`: those indexes dropped; answers their names. One another process dropped first is not this call's. */
export async function dropLeftIndexes(e: Engine): Promise<string[]> {
  const dropped: string[] = [];
  for (const { coll, name } of await leftIndexes(e)) {
    await (e as MongoEngine).db.collection(coll).dropIndex(name).then(() => { dropped.push(name); }, (x: unknown) => { if ((x as { code?: number }).code !== 27) throw x; }); // IndexNotFound
  }
  return dropped;
}

/** The nth name a set-aside table of `table` takes (`gnl_kept018_cache`, `gnl_kept018_cache_2`, …). */
const keptName = (table: string, n: number): string => KEPT_PREFIX + table.slice('gnl_'.length) + (n > 1 ? `_${n}` : '');

/** A SQL table renamed to its first free kept name, with its indexes and constraints. Inside the schema session. */
export async function moveAsideSql(d: SqlDialect, q: SqlQuery, table: string): Promise<string> {
  const free = async (name: string): Promise<boolean> => (d.name === 'sqlite'
    ? await q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [name])
    : await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = $1`, [name])).rows.length === 0;
  let n = 1;
  while (!(await free(keptName(table, n)))) n++;
  const to = keptName(table, n);
  await renameTable(d, q, table, to, (name) => (name.startsWith(KEPT_PREFIX) ? name : keptName(name.startsWith('gnl_') ? name : `gnl_${name}`, n)));
  return to;
}

/**
 * The empty tables of 0.18's shape among `short` names DROPPED, inside the schema session, for the caller to create its
 * own; answers their short names. One that holds a row refuses, and nothing is dropped. A row written between the look
 * and the drop is not lost: Postgres locks the table against every writer first and SQLite holds the write lock, both to
 * the end of the transaction that creates ours; MySQL/MariaDB, whose DDL is not transactional, take the table out of
 * every writer's reach by a rename, look at it there, and put it back (or, its name taken again, leave it aside) if it
 * holds a row. Two processes at once: the schema lock lets one in, and the next finds this version's table.
 * `recorded`: the store records its format, so a core table of 0.18's shape is not a 0.18 process's.
 */
export async function replaceEmptyStrays(d: SqlDialect, q: SqlQuery, short: readonly string[], recorded: boolean): Promise<string[]> {
  const strays = await straysSql(d, q, short.map((n) => `gnl_${n}`));
  if (recorded) refuseReplacedCore(d.name, strays);
  if (d.name === 'postgres') for (const t of strays) await q(`LOCK TABLE ${d.id(t)} IN ACCESS EXCLUSIVE MODE`);
  const held: string[] = [];
  for (const t of strays) if (await holdsRow(d, q, t)) held.push(t);
  if (held.length) throw new StoreUpgradeRequiredError(d.name, held, false, 'written-after');
  for (const t of strays) {
    if (d.family !== 'mysql') { await q(`DROP TABLE ${at(d, t)}`); continue; }
    const aside = await moveAsideSql(d, q, t);
    if (!(await holdsRow(d, q, aside))) { await q(`DROP TABLE ${d.id(aside)}`); continue; }
    const back = await q(`RENAME TABLE ${d.id(aside)} TO ${d.id(t)}`).then(() => true, () => false);
    throw new StoreUpgradeRequiredError(d.name, [back ? t : aside], false, 'written-after');
  }
  return strays.map((t) => t.slice('gnl_'.length));
}

/**
 * MongoDB: an empty collection of 0.18's shape MADE THIS VERSION'S in place, for the caller to index. MongoDB has no
 * schema lock, so nothing is dropped or renamed (a second process's late rename would move the first one's collection):
 * the validator is put on it, which refuses every later 0.18 write and which two processes may both do; then 0.18's own
 * indexes go, each one that is not ours by name and keys. A 0.18 document written between the look and the validator is
 * moved to the kept collection, and said. One that holds documents already refuses, unchanged.
 */
export async function adoptEmptyStray(e: MongoEngine, block: MongoTableBlock): Promise<void> {
  const name = `gnl_${block.table}`;
  const coll = e.db.collection(name);
  if (await coll.findOne({}, { projection: { _id: 1 } })) {
    // Another process may have adopted it since it was listed: the documents are then this version's.
    if (!(await straysMongo(e, [name])).length) return;
    throw new StoreUpgradeRequiredError('MongoDB', [name], false, 'written-after');
  }
  const create = block.ops.find((o) => o.op === 'createCollection')!.options as Record<string, unknown>;
  await e.db.command({ collMod: name, validator: create.validator, validationLevel: create.validationLevel, validationAction: create.validationAction });
  const late = await coll.find({ org_id: { $exists: false } }).toArray() as Array<{ _id: unknown }>;
  if (late.length) {
    const kept = keptName(name, 1);
    for (const doc of late) {
      await e.db.collection(kept).replaceOne({ _id: doc._id }, doc, { upsert: true });
      await coll.deleteOne({ _id: doc._id, org_id: { $exists: false } });
    }
    console.warn(`@gnldev/durable: a 0.18 process that still runs wrote ${late.length} document${late.length === 1 ? '' : 's'} into ${name} while this version took the name; kept in ${kept}. Stop every 0.18 process.`);
  }
  const own = new Map(block.ops.flatMap((o) => (o.op === 'createIndex' ? [[String(o.options.name), keysText(o.keys)] as const] : [])));
  for (const i of await coll.listIndexes().toArray() as Array<{ name: string; key: unknown }>) {
    if (i.name === '_id_' || own.get(i.name) === keysText(i.key)) continue;
    await coll.dropIndex(i.name).catch((x: unknown) => { if ((x as { code?: number }).code !== 27) throw x; }); // IndexNotFound: another process dropped it
  }
}

/**
 * MongoDB: a collection of 0.18's shape renamed to its first free kept name; undefined when there is none any more
 * (another upgrade moved it, or a process of this version made it its own meanwhile: that one is put back).
 */
export async function moveAsideMongo(e: MongoEngine, table: string): Promise<string | undefined> {
  if (!(await straysMongo(e, [table])).length) return undefined;
  const taken = new Set((await e.db.listCollections({}, { nameOnly: true }).toArray() as Array<{ name: string }>).map((c) => c.name));
  let n = 1;
  while (taken.has(keptName(table, n))) n++;
  const to = keptName(table, n);
  try {
    await e.db.collection(table).rename(to);
  } catch (x) {
    if ((x as { code?: number }).code === 26) return undefined; // NamespaceNotFound
    throw x;
  }
  if ((await straysMongo(e, [to])).length) return to;
  await e.db.collection(to).rename(table);
  return undefined;
}

/** The set-aside tables there are that hold rows, whichever call set them aside (a killed one's report was never read). */
export async function keptTables(e: Engine): Promise<KeptTable[]> {
  const out: KeptTable[] = [];
  if (e.family === 'mongo') {
    const live = await e.db.listCollections({}, { nameOnly: true }).toArray() as Array<{ name: string }>;
    for (const { name } of live.sort((a, b) => (a.name < b.name ? -1 : 1))) if (name.startsWith(KEPT_PREFIX)) out.push({ table: nameBefore(name), keptAs: name, rows: await e.db.collection(name).countDocuments({}) });
  } else {
    const d = e.dialect;
    const like = KEPT_PREFIX.replaceAll('_', '!_') + '%';
    const r = await e.query(d.name === 'sqlite'
      ? `SELECT name AS t FROM sqlite_master WHERE type = 'table' AND name LIKE $1 ESCAPE '!' ORDER BY name`
      : `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name LIKE $1 ESCAPE '!' ORDER BY table_name`, [like]);
    for (const x of r.rows) {
      const name = d.readText(x.t)!;
      out.push({ table: nameBefore(name), keptAs: name, rows: Number(d.readInt((await e.query(`SELECT COUNT(*) AS n FROM ${at(d, name)}`)).rows[0]!.n)) });
    }
  }
  return out.filter((k) => k.rows > 0);
}
const nameBefore = (kept: string): string => `gnl_${kept.slice(KEPT_PREFIX.length).replace(/_\d+$/, '')}`;

/** `gnl upgrade`: every table of 0.18's shape that holds rows, in a store that records its format, set aside. */
export async function setAsideStrays(e: Engine): Promise<KeptTable[]> {
  const kept: KeptTable[] = [];
  if (e.family === 'mongo') {
    for (const table of await withRows(e, await strayTables(e))) {
      const keptAs = await moveAsideMongo(e, table);
      if (keptAs !== undefined) kept.push({ table, keptAs, rows: await e.db.collection(keptAs).countDocuments({}) });
    }
    return kept;
  }
  const d = (e as SqlEngine).dialect;
  await e.schemaSession(async (q) => {
    kept.length = 0; // a retried session starts over
    for (const table of await straysSql(d, q, CLASHING_TABLES)) {
      if (!(await holdsRow(d, q, table))) continue;
      const keptAs = await moveAsideSql(d, q, table);
      kept.push({ table, keptAs, rows: Number(d.readInt((await q(`SELECT COUNT(*) AS n FROM ${at(d, keptAs)}`)).rows[0]!.n)) });
    }
  });
  return kept;
}

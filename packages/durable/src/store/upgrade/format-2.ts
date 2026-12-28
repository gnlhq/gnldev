// THE STORE FORMAT 2 (from format 1, the format 0.19 wrote): the step `format-2` of the upgrade (names.ts).
//
// Format 2 changes what the store ACCEPTS, twelve tables' value lists (the CHECKs on the SQL engines, the `$jsonSchema` on
// MongoDB), and what `runs.status` SAYS of a run that ended while a run under it waits, with what was counted by that word
// (THE RUNS' STATUS, format-2-runs.ts), all generated from store/ddl/generate.py. Existing lists gain values
// (`runs.wf_status`, `triggers.status`, `batch_items.outcome`, `tool_calls.state`); columns that had no list get one
// (FORMAT_2_NEW_LISTS). Every other table's schema is the same in both formats. A new list renumbers the CHECKs after
// it on the same table (`gnl_tool_calls_ck3` …), so a table is brought to its format-2 definition whole: its CHECKs
// are compared with the generated schema's and every one that differs, by name or by definition, is replaced.
//
// THE RULES (the same on every engine):
//   - THE ROWS FIRST: before anything is changed, every column that gets a list for the first time is read for values
//     outside it (on MongoDB every listed column of the collections to change: a collMod checks no document, where a SQL
//     server or SQLite's copy checks every row and the refused values are then named). Any found stops the step before it changes anything, naming the table, the column, the values and
//     their counts (Format2RowsRefusedError); no row is deleted, rewritten or accepted.
//   - WHAT WOULD STOP IT can be asked without running it (`format2Obstacles`, the dry run's).
//   - THE RIGHTS FIRST too: an account that may not change these tables is refused before anything changes (THE RIGHTS).
//   - WHAT CHANGES IN THE ROWS is what is derived from others: `runs.status` with its new expression, `waiting_children` and
//     `suspended_count` of a parent whose child ended over a waiting run, `questions.listed`, `org_run_counts`; and the outcome
//     of a workflow that failed, was started again and waits (format-2-runs.ts). Nothing else, and never a row removed. The
//     tables come first, `runs` the last of them, then these: a step stopped before `runs` has changed no row.
//   - BY INSPECTION: each table's present definition is read first and only what differs is changed, so a kill at any
//     statement, then the same call again, ends where one uninterrupted call ends (a table already in format 2 —
//     changed by an earlier call, or created by this version's open — is left alone).
//   - THE FORMAT LAST: the step's record (`schema_migrations`), then `schema_version` 1 -> 2. Until the fact moves,
//     this version refuses the store at open (StoreFormatError) and the step is due again.
//   - THE REPAIR: a 0.19 process that opens a format-2 store with a package not installed there creates that package's
//     tables in format-1 shape before it refuses the store (0.19 is published and does so; this version checks first,
//     schema/sql.ts). So on a store that does not record format 1 the step is due too when one of the twelve tables is
//     there in another shape (`format2Drift`: catalog reads only, on the upgrade path and its dry run, never at open).
//   - THE REPAIR'S RECORD: before it changes a table the repair moves the step's row to `failed` ("a repair of … began"),
//     naming the tables, and to `done` at its end, a `done` row included (StepEnd.again). So a repair killed anywhere
//     leaves the row `failed`, and a `failed` row alone makes the step due: with every table right, the next call only
//     settles it. The settled row names what was repaired (`repaired`).
//
// Each engine's statements are in its own section below (SQLITE, …). The step runs on the raw connection, before the
// store is opened: `openStore` refuses a format-1 store.
import { importOptionalPeer } from '../../optional-peer.js';
import { StoreFormatError } from '../errors.js';
import type { Engine } from '../port.js';
import { readMongoSchema, readSqlSchema, type SqlStatement } from '../schema/ddl.js';
import type { SchemaOps } from '../schema/types.js';
import { STORE_FORMAT } from '../schema/types.js';
import type { SqlEngine, SqlQuery } from '../sql-dialect/dialect.js';
import type { MongoEngine } from '../mongo-engine.js';
import type { DdlFile } from '../schema/ddl.js';
import { countRunsAgain, postgresStatus, postgresStatusStops, sameStatusExpression, serverStatusExpression, statusColumn, type RunsRecounted } from './format-2-runs.js';
import { CLASHING_TABLES } from './names.js';
import { strayTables } from './stray.js';

/** The step's name in `schema_migrations` and in the upgrade's step list. */
export const FORMAT_2_STEP = 'format-2' as const;

/** The format this step brings a store from. */
const FROM_FORMAT = 1;
/** …and to (the step is this version's: STORE_FORMAT is 2). */
const TO_FORMAT = 2;

/** The tables whose definition format 2 changes (short names); every other table is the same in both formats. */
export const FORMAT_2_TABLES = [
  'message_batches', 'runs', 'tool_calls', 'tool_call_late_reports', 'call_claims', 'semantic_pairs', 'triggers', 'batch_items',
  'org_run_counts', 'run_tombstones', 'counters', 'batch_tombstones',
] as const;

/**
 * The columns that had no value list in format 1 and have one in format 2. Their rows are read before the list is put
 * on them (THE ROWS FIRST). The values themselves are the generated schema's (format2Lists), never copied here.
 */
export const FORMAT_2_NEW_LISTS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['message_batches', 'dest_owner_kind'], ['tool_calls', 'source_claim_kind'], ['tool_calls', 'source_scope_kind'],
  ['tool_call_late_reports', 'claim_kind'], ['tool_call_late_reports', 'scope_kind'], ['call_claims', 'digest_alg'],
  ['semantic_pairs', 'digest_alg'], ['org_run_counts', 'status'], ['run_tombstones', 'digest_alg'], ['counters', 'namespace'],
  ['batch_tombstones', 'digest_alg'],
];

export interface NewList { readonly table: string; readonly column: string; readonly values: readonly string[] }

/** The value lists of a table in the generated schema (mongodb.js's `enum`, null left out: the lists the SQL CHECKs carry). */
function listsOf(table: string): NewList[] {
  const create = readMongoSchema().find((b) => b.table === table)?.ops.find((o) => o.op === 'createCollection');
  const schema = (create?.options.validator as { $jsonSchema?: { properties?: Record<string, { enum?: unknown[] }> } } | undefined)?.$jsonSchema;
  return Object.entries(schema?.properties ?? {}).flatMap(([column, p]) => {
    const values = p.enum?.filter((v): v is string => typeof v === 'string') ?? [];
    return values.length ? [{ table, column, values }] : [];
  });
}

/**
 * Each new list's values, read from the generated schema. A declared column with no list there is this module out of
 * step with the generator, refused before anything is read.
 */
export function format2Lists(): NewList[] {
  return FORMAT_2_NEW_LISTS.map(([table, column]) => {
    const list = listsOf(table).find((l) => l.column === column);
    if (!list) throw new Error(`@gnldev/durable: the upgrade to store format ${TO_FORMAT} names ${table}.${column}, which has no value list in the generated schema`);
    return list;
  });
}

/**
 * Rows holding values outside a list: the step stopped before changing anything (THE ROWS FIRST), or, with `at`, at that
 * table (a value written while the step ran; the tables before it are in format 2, the format is not moved).
 */
export class Format2RowsRefusedError extends Error {
  override readonly name = 'Format2RowsRefusedError';
  constructor(readonly found: ReadonlyArray<{ readonly table: string; readonly column: string; readonly values: ReadonlyArray<{ readonly value: string; readonly rows: number }> }>, at?: string) {
    super(`@gnldev/durable: the upgrade to store format ${TO_FORMAT} stopped ${at ? `at ${at}` : 'before changing anything'}: `
      + found.map(outsideText).join('; ')
      + '. No row was changed or removed. Format 2 refuses these values: correct or remove those rows, then run `gnl upgrade` again.');
  }
}

/** How long a statement of the step waits for a table's lock on a SQL server: while it waits, every later statement on the table waits behind it. */
const LOCK_WAIT_S = 10;

/** How to see who holds a table, on each server. */
const WHO_HOLDS: Readonly<Record<'postgres' | 'mysql' | 'mariadb', (table: string) => string>> = {
  postgres: (t) => `SELECT a.pid, a.usename, a.state, a.xact_start, a.query FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.relation = '${t}'::regclass`,
  mysql: (t) => `SELECT t.processlist_id, t.processlist_user, t.processlist_time FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.thread_id = m.owner_thread_id WHERE m.object_name = '${t}'`,
  mariadb: () => 'SELECT trx_mysql_thread_id, trx_started, trx_query FROM information_schema.INNODB_TRX ORDER BY trx_started',
};

/** One column's values outside its list, as the refusal and the dry run name them. */
const outsideText = (f: Format2RowsRefusedError['found'][number]): string =>
  `gnl_${f.table}.${f.column} holds ${f.values.map((v) => `${JSON.stringify(v.value)} (${v.rows} row${v.rows === 1 ? '' : 's'})`).join(', ')}, outside its list`;

/** Another connection kept a table's lock longer than the step waits (LOCK_WAIT_S): the step stopped there and can be run again. */
export class Format2LockedError extends Error {
  override readonly name = 'Format2LockedError';
  constructor(readonly table: string, server: 'postgres' | 'mysql' | 'mariadb', cause: unknown) {
    super(`@gnldev/durable: the upgrade to store format ${TO_FORMAT} stopped at ${table}: it waited ${LOCK_WAIT_S} s for the table and another connection still holds it. `
      + 'Look for a transaction that has read or written the table and was left open: a query tool, a backup, a report, a process that hangs. '
      + `See it with: ${WHO_HOLDS[server](table)}; end it, then run \`gnl upgrade\` again: the tables done so far stay done and it goes on from this one. No row was removed.`, { cause });
  }
}

/** What the step did to each table: changed, already in format 2, or not in this store (its package is not installed). */
export type Format2TableOutcome = 'changed' | 'same' | 'absent';
/**
 * `from`: the format the store recorded (2 for THE REPAIR; null: none recorded yet); `repaired`: the tables THE REPAIR changed, in this call or in one killed before its end.
 * `runs`: the rows counted by the runs' old status and corrected (format-2-runs.ts `RunsRecounted`); absent when there was none.
 */
export interface Format2Detail { readonly from: number | null; readonly to: number; readonly tables: Readonly<Record<string, Format2TableOutcome>>; readonly repaired?: readonly string[]; readonly runs?: RunsRecounted }

/**
 * The store's recorded format, read on the raw connection: `none` when the database holds no store (no
 * `gnl_store_facts`), undefined when the fact is not there.
 */
export async function recordedFormat(raw: Engine): Promise<number | undefined | 'none'> {
  if (raw.family === 'mongo') {
    if (!(await raw.db.listCollections({ name: 'gnl_store_facts' }).toArray()).length) return 'none';
    const d = await raw.db.collection('gnl_store_facts').findOne({ fact_key: 'schema_version' });
    return d ? Number(d.value_number) : undefined;
  }
  const d = raw.dialect;
  if (!(await sqlTablePresent(raw.query, d.name, 'gnl_store_facts'))) return 'none';
  const r = await raw.query(`SELECT value_number FROM ${d.table('store_facts')} WHERE fact_key = $1`, ['schema_version']);
  return r.rows[0] ? d.readInt(r.rows[0].value_number) ?? undefined : undefined;
}

/** Whether the step is due: the store records format 1, holds a table in another shape (THE REPAIR), or its row says a repair did not end. A later format is refused here as at open. */
export async function format2Due(raw: Engine): Promise<boolean> {
  const f = await recordedFormat(raw);
  if (typeof f === 'number' && f > STORE_FORMAT) throw new StoreFormatError(f, STORE_FORMAT);
  if (f === 'none') return false;
  return f === FROM_FORMAT || (await format2Drift(raw)).length > 0 || (await unfinished(raw)) !== undefined;
}

/** The step's row when it says `failed`: its detail (null: none), or undefined when there is no such row. */
async function unfinished(raw: Engine): Promise<string | null | undefined> {
  if (raw.family === 'mongo') {
    const r = await raw.db.collection('gnl_schema_migrations').findOne({ step: FORMAT_2_STEP, state: 'failed' });
    return r ? r.detail ?? null : undefined;
  }
  const d = raw.dialect;
  if (!(await sqlTablePresent(raw.query, d.name, 'gnl_schema_migrations'))) return undefined;
  const r = await raw.query(`SELECT detail FROM ${d.table('schema_migrations')} WHERE step = $1 AND state = $2`, [FORMAT_2_STEP, 'failed']);
  return r.rows[0] ? d.readText(r.rows[0].detail) : undefined;
}
/** The tables a repair that did not end named in the step's row. */
function named(detail: string | null | undefined): string[] {
  try {
    const r = (JSON.parse(detail ?? '{}') as { repaired?: unknown }).repaired;
    return Array.isArray(r) ? r.filter((t): t is string => typeof t === 'string') : [];
  } catch { return []; }
}

/**
 * THE REPAIR's question: which of the twelve tables this store holds are not in format 2's shape. SQLite and MongoDB
 * compare the stored definition itself (on SQLite its CHECKs, `sqliteSame`). Postgres and MySQL/MariaDB write a CHECK in their own form, so the CHECKs' names
 * and the values each names are compared (what tells the two formats apart on every table), from one or two catalog
 * reads: nothing is created, so a dry run can ask it.
 */
export async function format2Drift(raw: Engine): Promise<string[]> {
  const drift = await otherShape(raw);
  // A table of 0.18's shape, left by a 0.18 process after the upgrade (stray.ts), is not a table to repair.
  if (!drift.some((t) => (CLASHING_TABLES as readonly string[]).includes(`gnl_${t}`))) return drift;
  const stray = await strayTables(raw);
  return drift.filter((t) => !stray.includes(`gnl_${t}`));
}
async function otherShape(raw: Engine): Promise<string[]> {
  if (raw.family === 'mongo') {
    const live = new Map((await raw.db.listCollections().toArray() as MongoInfo[]).map((c) => [c.name, c]));
    return FORMAT_2_TABLES.filter((t) => { const c = live.get(`gnl_${t}`); return c !== undefined && !mongoSame(c, mongoWant(t)); });
  }
  const d = raw.dialect;
  if (d.name === 'sqlite') {
    const live = new Map((await raw.query(`SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND name LIKE 'gnl\\_%' ESCAPE '\\'`)).rows.map((r) => [String(r.name), String(r.sql)]));
    return FORMAT_2_TABLES.filter((t) => { const sql = live.get(`gnl_${t}`); return sql !== undefined && !sqliteSame(sql, createOf('sqlite', t)); });
  }
  const status = await serverStatusExpression(raw.query, d.name);
  const file = d.name;
  const live = new Set((await raw.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ${file === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name LIKE 'gnl\\_%'`)).rows.map((r) => serverText(r.t)));
  const checks = await serverChecks(raw.query, file);
  const literals = (m: ReadonlyMap<string, string>) => JSON.stringify([...m].map(([n, x]) => [n, x.replace(/\\'/g, "'").match(/'(?:[^']|'')*'/g) ?? []]).sort());
  return FORMAT_2_TABLES.filter((t) => {
    if (!live.has(`gnl_${t}`)) return false;
    if (t === 'runs' && !sameStatusExpression(status, statusColumn(createOf(file, t).sql)!.expression)) return true;
    const have = checks.get(`gnl_${t}`) ?? new Map<string, ServerCheck>();
    return [...have.values()].some((c) => !c.valid) || literals(ownChecks(have)) !== literals(generatedChecks(createOf(file, t), file === 'postgres' ? '"' : '`'));
  });
}

async function sqlTablePresent(q: SqlQuery, dialect: string, name: string): Promise<boolean> {
  if (dialect === 'sqlite') return (await q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [name])).rows.length > 0;
  return (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${dialect === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = $1`, [name])).rows.length > 0;
}

/** What the step has before it: the tables that are this store's, and those of them it reads and changes. */
async function stepPlan(raw: Engine): Promise<{ from: number | null; repair: boolean; ours: readonly string[]; todo: readonly string[] }> {
  const recorded = await recordedFormat(raw);
  const from = typeof recorded === 'number' ? recorded : null;
  const repair = from !== FROM_FORMAT;
  // A table of 0.18's shape under one of these names is not this store's (stray.ts): the step leaves it as it is.
  const stray = await strayTables(raw);
  const ours = FORMAT_2_TABLES.filter((t) => !stray.includes(`gnl_${t}`));
  // The tables whose rows are read first: those to change (on a SQL store in format 1, all).
  return { from, repair, ours, todo: repair || raw.family === 'mongo' ? await format2Drift(raw) : ours };
}
const rowsOutside = async (raw: Engine, todo: readonly string[]): Promise<Outside[]> =>
  outsideLists(raw, raw.family === 'mongo' ? await suspectLists(raw, todo) : format2Lists().filter((l) => todo.includes(l.table)));

/**
 * WHAT WOULD STOP THE STEP, for the dry run (`gnl upgrade --list`, `gnl doctor`): the same questions the step asks before
 * it changes anything, one sentence each. It reads the rows of the tables to change, and writes nothing.
 */
export async function format2Obstacles(raw: Engine): Promise<string[]> {
  const { todo } = await stepPlan(raw);
  return [
    ...(raw.family === 'sql' && raw.dialect.name === 'sqlite' ? await sqliteStops(raw.query, todo) : []),
    ...await statusStops(raw, todo),
    ...await missingRights(raw, todo),
    ...(await rowsOutside(raw, todo)).map((f) => `${outsideText(f)}: correct or remove those rows`),
  ];
}

/** What stops the new expression of `runs.status` (Postgres alone), when the table still has the old one. */
async function statusStops(raw: Engine, todo: readonly string[]): Promise<string[]> {
  if (raw.family === 'mongo' || raw.dialect.name !== 'postgres' || !todo.includes('runs')) return [];
  const live = await serverStatusExpression(raw.query, 'postgres');
  return live === undefined || sameStatusExpression(live, statusColumn(createOf('postgres', 'runs').sql)!.expression) ? [] : postgresStatusStops(raw.query);
}

/**
 * THE STEP: the rows checked, each table brought to its format-2 definition, what the runs' old status counted corrected
 * (`countRunsAgain`), the step recorded done, then the format
 * moved to 2. `schema` is the store's schema operations over the same raw connection (the step's record).
 */
export async function upgradeToFormat2(raw: Engine, schema: SchemaOps): Promise<Format2Detail> {
  const { from, repair, ours, todo } = await stepPlan(raw);
  if (raw.family === 'sql' && raw.dialect.name === 'sqlite') await sqliteObstacles(raw.query, todo);
  const views = await statusStops(raw, todo);
  if (views.length) throw new Error(`@gnldev/durable: the upgrade to store format ${TO_FORMAT} was not started: ${views.join('; ')}. Nothing was changed. Then run \`gnl upgrade\` again.`);
  const rights = await missingRights(raw, todo);
  if (rights.length) throw new Format2RightsError(rights);
  // THE ROWS FIRST, every table before any is changed.
  const found = await rowsOutside(raw, todo);
  if (found.length) throw new Format2RowsRefusedError(found);
  // THE REPAIR'S RECORD, before the first change.
  const open = repair ? await unfinished(raw) : undefined;
  const earlier = named(open);
  if (repair && todo.length) {
    const begun = [...new Set([...earlier, ...todo])];
    await schema.recordStepEnd({ step: FORMAT_2_STEP, outcome: 'failed', again: true, error: `a repair of ${begun.join(', ')} began (it has ended when this row says done)`, detail: JSON.stringify({ from, to: TO_FORMAT, repaired: begun }) });
  }
  const tables: Record<string, Format2TableOutcome> = {};
  // `runs` last: until it, no row says anything new.
  for (const t of [...FORMAT_2_TABLES.filter((x) => x !== 'runs'), 'runs' as const]) {
    if (!ours.includes(t)) { tables[t] = 'absent'; continue; }
    if (raw.family === 'mongo') { tables[t] = await mongoCollection(raw, t); continue; }
    switch (raw.dialect.name) {
      case 'sqlite': tables[t] = await sqliteTable(raw, t); break;
      case 'postgres': tables[t] = await postgresTable(raw, t); break;
      case 'mysql': case 'mariadb': tables[t] = await mysqlTable(raw, t); break;
    }
  }
  const repaired = repair ? FORMAT_2_TABLES.filter((t) => tables[t] === 'changed' || earlier.includes(t)) : [];
  // WHAT THE OLD STATUS COUNTED: always from format 1 (a call killed after the table finds it changed), else when `runs` was repaired.
  const runs = tables.runs !== 'absent' && (!repair || repaired.includes('runs')) ? await countRunsAgain(raw) : undefined;
  const detail: Format2Detail = { from, to: TO_FORMAT, tables, ...(repaired.length ? { repaired } : {}), ...(runs && Object.values(runs).some((n) => n > 0) ? { runs } : {}) };
  // A store past format 1 with every table as it should be and no unfinished record: nothing was done, nothing is written.
  if (repair && open === undefined && !todo.length && !repaired.length) return detail;
  // THE FORMAT LAST: the record, then the fact (a kill between the two leaves format 1 recorded: the step is due again,
  // finds every table in format 2 and moves the fact; its record is then `unchanged`).
  await schema.recordStepEnd({ step: FORMAT_2_STEP, outcome: 'done', again: repair, detail: JSON.stringify(detail) });
  if (from === FROM_FORMAT) await moveFormat(raw);
  return detail;
}

/** `schema_version` 1 -> 2, only from 1 (a second call, or a later format, changes nothing). */
async function moveFormat(raw: Engine): Promise<void> {
  if (raw.family === 'mongo') {
    const { Long } = await importOptionalPeer<typeof import('mongodb')>('mongodb');
    await raw.db.collection('gnl_store_facts').updateOne(
      { fact_key: 'schema_version', value_number: FROM_FORMAT },
      [{ $set: { value_number: Long.fromNumber(TO_FORMAT), updated_at: '$$NOW' } }],
    );
    return;
  }
  const d = raw.dialect;
  await raw.query(
    `UPDATE ${d.table('store_facts')} SET value_number = $1, updated_at = ${d.storeNow} WHERE fact_key = $2 AND value_number = $3`,
    [d.bindInt(TO_FORMAT), 'schema_version', d.bindInt(FROM_FORMAT)],
  );
}

type Outside = ConstructorParameters<typeof Format2RowsRefusedError>[0][number];

/** Each list's column read for values outside it, on the tables this store holds (`q`: inside a transaction or session). */
async function outsideLists(raw: Engine, lists: readonly NewList[], q?: SqlQuery): Promise<Outside[]> {
  // Postgres: a whole-table read, without the application's `statement_timeout` (see POSTGRES).
  if (!q && raw.family === 'sql' && raw.dialect.name === 'postgres' && lists.length) {
    return raw.transaction(async (tx) => { await tx.query(PG_LIMITS[1]); return outsideLists(raw, lists, tx.query); }, { label: 'format-2' });
  }
  const out: Outside[] = [];
  for (const l of lists) {
    const values = q && raw.family === 'sql' ? await outsideListSql(q, raw, l) : await outsideList(raw, l);
    if (values.length) out.push({ table: l.table, column: l.column, values });
  }
  return out;
}

/**
 * MongoDB's lists to read: every list of the collections about to change, when one read of the collection finds any
 * document outside any of them (a clean collection is read once, not once per list).
 */
async function suspectLists(raw: MongoEngine, tables: readonly string[]): Promise<NewList[]> {
  const out: NewList[] = [];
  for (const t of tables) {
    const lists = listsOf(t);
    if (await raw.db.collection(`gnl_${t}`).findOne({ $or: lists.map(outsideMatch) }, { projection: { _id: 1 } })) out.push(...lists);
  }
  return out;
}
/** A missing field and null are both "no value" (the validator's nullable form); anything else must be listed. */
const outsideMatch = (l: NewList) => ({ [l.column]: { $exists: true, $nin: [...l.values, null] } });

async function outsideList(raw: Engine, l: NewList): Promise<Array<{ value: string; rows: number }>> {
  if (raw.family === 'mongo') {
    const name = `gnl_${l.table}`;
    if (!(await raw.db.listCollections({ name }).toArray()).length) return [];
    const rows = await raw.db.collection(name).aggregate([
      { $match: outsideMatch(l) },
      { $group: { _id: `$${l.column}`, n: { $sum: 1 } } },
    ]).toArray() as Array<{ _id: unknown; n: unknown }>;
    return rows.map((r) => ({ value: typeof r._id === 'string' ? r._id : JSON.stringify(r._id), rows: Number(r.n) })).sort((a, b) => (a.value < b.value ? -1 : 1));
  }
  return outsideListSql(raw.query, raw, l);
}

async function outsideListSql(q: SqlQuery, raw: SqlEngine, l: NewList): Promise<Array<{ value: string; rows: number }>> {
  const d = raw.dialect;
  if (!(await sqlTablePresent(q, d.name, `gnl_${l.table}`))) return [];
  const col = d.id(l.column);
  const marks = l.values.map((_, i) => `$${i + 1}`).join(', ');
  const r = await q(`SELECT ${col} AS v, COUNT(*) AS n FROM ${d.table(l.table)} WHERE ${col} IS NOT NULL AND ${col} NOT IN (${marks}) GROUP BY ${col} ORDER BY ${col}`, l.values);
  return r.rows.map((x) => ({ value: d.readText(x.v) ?? String(x.v), rows: Number(d.readInt(x.n)) }));
}

// ================================================================ SQLITE
// SQLite cannot change a CHECK in place. Of its two documented ways, the schema-text edit (`PRAGMA writable_schema`)
// is refused on a connection in defensive mode (newer node:sqlite releases make it the default) and is not available
// the same way on every driver this store runs on; THE TABLE REBUILD is: in ONE transaction (BEGIN IMMEDIATE, SQLite's
// DDL is transactional) the old table is renamed aside, the format-2 table created from the generated statement (its
// text is the schema's own, byte for byte), every row copied with its rowid (a generated column is computed again from
// the same values), the old table dropped and the table's indexes created from the generated statements (an index of the operator's own on
// it is made again too). A kill
// anywhere rolls the whole table back; a table whose CHECKs are already the generated ones is left alone.
// VIEWS AND TRIGGERS, the file's and the connection's TEMP ones: RENAME rewrites every one that names the table, in any
// quoting, to follow the old table, and the DROP then leaves it naming nothing (every later write that fires it fails
// with "no such table"); one on the table itself goes with the DROP. So all of them are dropped first and made again,
// from their own text, before the commit. All, not only those that name the table: a view of a view that names it breaks
// the RENAME's own check. The store has none of its own, so this costs nothing in the usual case. A foreign key of
// another table to this one, or a TEMP table hiding it, is refused before anything changes.
// WHY THIS ORDER and not the documented create-new, copy, drop-old, rename-new: that order exists for those references,
// which are out of the way here; the table created under its own name keeps the generated text byte for byte, with no
// dependence on how a SQLite version rewrites it in a RENAME.
// COST: the transaction holds the database's write lock while one table and its indexes are written again (readers
// keep reading in WAL mode; writers wait, up to the busy timeout); the file grows by about one copy of the table
// until SQLite reuses the freed pages.

const ASIDE = (t: string) => `gnl_format2_${t}`;

/** The columns of the generated table, by name (each on a line of its own in the generated text). */
const sqliteColumns = (table: string): string[] => createOf('sqlite', table).sql.split('\n').flatMap((l) => /^  "([a-z0-9_]+)" /.exec(l)?.[1] ?? []);

/**
 * What a rebuild cannot go around, one sentence each: a foreign key to a table, a TEMP table hiding one, and a column that
 * is not the store's, or one that is missing (the rebuilt table is the generated one: a column added to it would be lost with
 * its values; a server changes a table in place, and a column added there simply stays).
 */
async function sqliteStops(q: SqlQuery, tables: readonly string[]): Promise<string[]> {
  const names = new Set(tables.map((t) => `gnl_${t}`));
  const keys = (await q(`SELECT DISTINCT m.name AS name, lower(f."table") AS parent FROM main.sqlite_master m, pragma_foreign_key_list(m.name, 'main') f WHERE m.type = 'table'`)).rows.filter((r) => names.has(String(r.parent)));
  const hidden = (await q(`SELECT lower(name) AS name FROM temp.sqlite_master WHERE type = 'table'`)).rows.filter((r) => names.has(String(r.name)));
  const columns: string[] = [];
  for (const t of tables) {
    const live = (await q(`SELECT name FROM pragma_table_xinfo('gnl_${t}', 'main') ORDER BY cid`)).rows.map((r) => String(r.name));
    if (!live.length) continue;
    const own = sqliteColumns(t);
    const [added, lacks] = [live.filter((c) => !own.includes(c)), own.filter((c) => !live.includes(c))];
    for (const c of added) columns.push(`gnl_${t} has a column ${c} that is not the store's (keep its values in a table of your own, then ALTER TABLE gnl_${t} DROP COLUMN "${c.replaceAll('"', '""')}")`);
    if (lacks.length) columns.push(`gnl_${t} lacks the store's column${lacks.length > 1 ? 's' : ''} ${lacks.join(', ')} (restore the table from a backup)`);
  }
  return [...keys.map((r) => `a foreign key of the table ${String(r.name)} names ${String(r.parent)}`), ...hidden.map((r) => `a TEMP table ${String(r.name)} hides the store's on this connection`), ...columns];
}
/** Those, refused before anything changes (asked again under each table's write lock). */
async function sqliteObstacles(q: SqlQuery, tables: readonly string[]): Promise<void> {
  const why = await sqliteStops(q, tables);
  if (why.length) throw new Error(`@gnldev/durable: the upgrade to store format 2 cannot rebuild a table: ${why.join('; ')}. Nothing was changed there: remove what is named, then run \`gnl upgrade\` again.`);
}

/** Whether a stored definition is format 2's: the generated text, or one with the same CHECKs and the same `status` expression (a column the operator added since is his, and stays). */
function sqliteSame(sql: string, create: TableCreate): boolean {
  const checks = (text: string) => JSON.stringify([...generatedChecks({ ...create, sql: text }, '"')].sort());
  const status = statusColumn(create.sql);
  return sql === create.sql || (checks(sql) === checks(create.sql) && (!status || sameStatusExpression(statusColumn(sql)?.expression, status.expression)));
}

async function sqliteTable(raw: SqlEngine, table: string): Promise<Format2TableOutcome> {
  const block = readSqlSchema('sqlite').tables.find((b) => b.table === table)!;
  const create = createOf('sqlite', table);
  const name = `gnl_${table}`;
  const main = `main."${name}"`;
  const aside = `main."${ASIDE(table)}"`;
  return raw.transaction(async (tx) => {
    const q = tx.query;
    const cur = (await q(`SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = $1`, [name])).rows[0];
    if (!cur) return 'absent';
    if (sqliteSame(String(cur.sql), create)) return 'same';
    await sqliteObstacles(q, [table]);
    // Under the write lock, the rows once more (a writer between the first read and this transaction).
    const found = await outsideLists(raw, listsOf(table), q);
    if (found.length) throw new Format2RowsRefusedError(found, name);
    // The columns that hold values (a generated one is computed again), copied by name.
    const columns = (await q(`SELECT name FROM pragma_table_xinfo('${name}', 'main') WHERE hidden = 0 ORDER BY cid`)).rows.map((r) => String(r.name));
    const generated = new Set(block.statements.flatMap((s) => (s.kind === 'index' ? [s.index] : [])));
    const indexes = (await q(`SELECT name, sql FROM main.sqlite_master WHERE type = 'index' AND tbl_name = $1 AND sql IS NOT NULL ORDER BY rowid`, [name])).rows.filter((r) => !generated.has(String(r.name)));
    // The views and triggers, in the order they were made (a trigger on a view after its view).
    const others = [];
    for (const schema of ['main', 'temp'] as const) {
      for (const r of (await q(`SELECT type, name, sql FROM ${schema}.sqlite_master WHERE type IN ('view', 'trigger') ORDER BY rowid`)).rows) others.push({ schema, type: String(r.type), name: String(r.name), sql: String(r.sql) });
    }
    // Triggers first: a view's own go with it.
    for (const o of [...others.filter((x) => x.type === 'trigger'), ...others.filter((x) => x.type === 'view')]) await q(`DROP ${o.type} ${o.schema}."${o.name.replaceAll('"', '""')}"`);
    await q(`ALTER TABLE ${main} RENAME TO "${ASIDE(table)}"`);
    await q(create.sql);
    const list = columns.map((c) => `"${c}"`).join(', ');
    await q(`INSERT INTO ${main} (rowid, ${list}) SELECT rowid, ${list} FROM ${aside} ORDER BY rowid`);
    await q(`DROP TABLE ${aside}`);
    for (const s of block.statements) if (s.kind === 'index') await q(s.sql);
    for (const r of indexes) await q(String(r.sql));
    // SQLite keeps a TEMP object's text without the word TEMP.
    for (const o of others) await q(o.schema === 'temp' ? o.sql.replace(/^CREATE (?:TEMP(?:ORARY)? )?(VIEW|TRIGGER)\s+(?:IF NOT EXISTS\s+)?/i, 'CREATE TEMP $1 IF NOT EXISTS ') : o.sql);
    return 'changed';
  }, { label: 'format-2' });
}

// ================================================================ THE RIGHTS
// A store in use needs to read and write rows; this step also changes tables, which an account may not be allowed to:
// Postgres lets only a table's owner change it, MySQL and MariaDB ask for ALTER, MongoDB asks for `collMod` (`dbAdmin` has
// it, `readWrite` does not). Asked before anything changes, for the tables to change, and named with the grant to give.

/** What the account may not do on the tables to change, one sentence each with the grant; empty when it may, or when the server cannot be asked (the statement itself then says it). */
async function missingRights(raw: Engine, tables: readonly string[]): Promise<string[]> {
  const names = tables.map((t) => `gnl_${t}`);
  if (raw.family === 'mongo') {
    const live = new Set((await raw.db.listCollections({ name: { $in: names } }).toArray() as MongoInfo[]).map((c) => c.name));
    return mongoRights(raw, names.filter((n) => live.has(n)));
  }
  const d = raw.dialect;
  if (d.name === 'sqlite' || !names.length) return [];
  if (d.name === 'postgres') {
    const rows = await raw.query(`SELECT c.relname AS t, pg_get_userbyid(c.relowner) AS owner, current_user AS who FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace `
      + `WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname IN (${names.map((_, i) => `$${i + 1}`).join(', ')}) AND NOT pg_has_role(c.relowner, 'USAGE') ORDER BY c.relname`, names).then((r) => r.rows, () => []);
    const by = new Map<string, string[]>();
    for (const r of rows) by.set(String(r.owner), [...(by.get(String(r.owner)) ?? []), String(r.t)]);
    return [...by].map(([owner, ts]) => `the role ${String(rows[0]!.who)} does not own ${ts.join(', ')} (${owner} does), and Postgres lets only the owner change a table: run \`gnl upgrade\` as ${owner}, or give the tables to the role: ${ts.map((t) => `ALTER TABLE "${t}" OWNER TO "${String(rows[0]!.who)}"`).join('; ')}`);
  }
  // ASKED BY A STATEMENT THAT CANNOT CHANGE ANYTHING: dropping a CHECK that is not there is refused for the missing right
  // first (1142), else for the missing CHECK. A grant can come from a role, the server, the database or the table; the
  // server alone knows how they add up.
  const denied: string[] = [];
  for (const n of names) {
    if (!(await sqlTablePresent(raw.query, d.name, n))) continue;
    await raw.query(`ALTER TABLE \`${n}\` ${DROP_CHECK[d.name]} \`gnl_format2_probe\``).catch((e: unknown) => { if (['1142', '1044'].includes(serverCode(e))) denied.push(n); });
  }
  if (!denied.length) return [];
  const at = (await raw.query('SELECT CURRENT_USER() AS u, DATABASE() AS d')).rows[0]!;
  const [user, host] = serverText(at.u).split(/@(?=[^@]*$)/);
  return [`the account ${serverText(at.u)} has no ALTER right on ${denied.join(', ')}. Give it, for the upgrade at least: GRANT ALTER ON \`${serverText(at.d)}\`.* TO '${user}'@'${host ?? '%'}'`];
}

interface MongoPrivilege { readonly resource?: { readonly db?: string; readonly collection?: string; readonly anyResource?: boolean }; readonly actions?: readonly string[] }
async function mongoRights(raw: MongoEngine, names: readonly string[]): Promise<string[]> {
  if (!names.length) return [];
  const s = await raw.db.command({ connectionStatus: 1, showPrivileges: true }).catch(() => undefined) as { authInfo?: { authenticatedUsers?: Array<{ user: string; db: string }>; authenticatedUserPrivileges?: MongoPrivilege[] } } | undefined;
  const user = s?.authInfo?.authenticatedUsers?.[0];
  const has = s?.authInfo?.authenticatedUserPrivileges;
  // Nobody signed in: access control is off. No list of privileges: this server does not tell.
  if (!user || !has?.length) return [];
  const db = raw.db.databaseName as string;
  const may = (coll: string) => has.some((p) => (p.actions?.includes('collMod') || p.actions?.includes('anyAction'))
    && (p.resource?.anyResource === true || ((p.resource?.db === db || p.resource?.db === '') && (p.resource.collection === coll || p.resource.collection === ''))));
  const denied = names.filter((n) => !may(n));
  return denied.length ? [`the user ${user.user} may not run collMod on ${denied.length === names.length ? 'the store\'s collections' : denied.join(', ')} (the role readWrite does not allow it). Give it dbAdmin on this database, for the upgrade at least: db.getSiblingDB('${user.db}').grantRolesToUser('${user.user}', [{ role: 'dbAdmin', db: '${db}' }])`] : [];
}

/** The account lacks a right the step needs: refused before anything changed, each sentence with the grant to give. */
export class Format2RightsError extends Error {
  override readonly name = 'Format2RightsError';
  constructor(readonly missing: readonly string[]) {
    super(`@gnldev/durable: the upgrade to store format ${TO_FORMAT} was not started, a right is missing: ${missing.join('; ')}. Nothing was changed. Then run \`gnl upgrade\` again.`);
  }
}

// ================================================================ THE CHECKS OF A SQL SERVER (Postgres, MySQL, MariaDB)
// A server stores a CHECK in its own written form (Postgres: pg_get_constraintdef; MySQL/MariaDB: CHECK_CLAUSE), so a
// present CHECK is compared with the generated one by its EXPRESSION (`checkTree`: the same columns, operators and values,
// grouped the same way), the server's own spelling undone: parentheses that change nothing, text casts, `= ANY (ARRAY[…])`
// for IN, `0 = x` (MySQL) or `x = 0` (MariaDB) for NOT x. A table must hold the generated names with the generated
// expressions, no other; a CHECK the server adds by itself (MariaDB's JSON_VALID on a JSON column) is left alone
// (`ownChecks`). A constraint added is added from the generated text, as a fresh store is.
// A SPELLING IT DOES NOT KNOW reads as different: that CHECK is replaced by the generated one (its rows checked again), which
// is right whatever it said; `format2Unread` names it. No reference table is made to ask the server for its spelling:
// that took the right to create one (Postgres: TEMP) and, on MySQL and MariaDB, to drop one, which a store's account need
// not have.

type TableCreate = Extract<SqlStatement, { kind: 'table' }>;
function createOf(file: DdlFile, table: string): TableCreate {
  const s = readSqlSchema(file).tables.find((b) => b.table === table)?.statements.find((x): x is TableCreate => x.kind === 'table');
  if (!s) throw new Error(`@gnldev/durable: the generated ${file} schema has no table ${table}`);
  return s;
}

/** The generated CHECKs of a table: name -> the expression inside CHECK ( … ), one per line of the generated text. @internal */
export function generatedChecks(create: TableCreate, quote: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of create.sql.split('\n')) {
    const m = new RegExp(`^  CONSTRAINT ${quote}([a-z0-9_]+)${quote} CHECK \\((.*)\\),?$`).exec(line);
    if (m) out.set(m[1]!, m[2]!);
  }
  return out;
}

type CheckTree = string | readonly CheckTree[];
const CHECK_TOKEN = /\s*(?:((?:_utf8(?:mb[34])?\s*)?'(?:[^'\\]|'')*'(?:::text\b(?!\s*\[))?)|[`"]([a-z_][\w$]*)[`"]|([a-z_][\w$]*)|(\d+(?:\.\d+)?)(?![\w.])|(::text\[\]|<>|!=|<=|>=|[<>=+*/!(),[\]-]))/iy;
/** Words that are no column when they stand unquoted where a value is expected. */
const NOT_A_COLUMN = /^(?:and|or|xor|not|is|in|like|between|any|all|some|array|null|true|false|unknown|case|cast|binary|interval|exists|select|row|default|user|session_user|current_\w+|local\w+|div|mod)$/;

/**
 * A CHECK's expression as a tree, the server's own spelling undone: two CHECKs with the same tree refuse the same rows.
 * undefined for anything it does not know. The grouping is the servers' (AND under OR, NOT, comparisons and IS from the
 * left, IN, + -, * /). `generated`: comparisons following each other without parentheses are not known either, since the
 * servers do not all group them alike and only a server's own text is known to follow its own rule. @internal
 */
export function checkTree(text: string, generated = false): CheckTree | undefined {
  // MySQL writes every quote of the clause as \'. Any other backslash is left, and is not known.
  const source = /(?:^|[^\\])'/.test(text) ? text : text.replace(/\\'/g, "'");
  // A value is `'…`, a column `c:…`, a number `n:…`, a word or a sign itself.
  const tokens: string[] = [];
  CHECK_TOKEN.lastIndex = 0;
  for (let at = 0; source.slice(at).trim(); at = CHECK_TOKEN.lastIndex) {
    const m = CHECK_TOKEN.exec(source);
    if (!m) return undefined;
    tokens.push(m[1] ? m[1].slice(m[1].indexOf("'")).replace(/::text$/i, '') : m[2] ? `c:${m[2]}` : m[3] ? m[3].toLowerCase() : m[4] ? `n:${m[4]}` : m[5]!.toLowerCase());
  }
  let i = 0;
  const take = (...words: string[]): boolean => {
    if (!words.every((w, k) => tokens[i + k] === w)) return false;
    i += words.length;
    return true;
  };
  const need = (word: string): void => { if (!take(word)) throw new UnknownCheck(); };
  const several = (of: () => CheckTree, end: string): CheckTree[] => {
    const out = [of()];
    while (take(',')) out.push(of());
    need(end);
    return out;
  };
  const joined = (op: string, of: () => CheckTree) => (): CheckTree => {
    const all = [of()];
    while (take(op)) all.push(of());
    // (a AND b) AND c is a AND b AND c.
    return all.length === 1 ? all[0]! : [op, ...all.flatMap((x) => (typeof x !== 'string' && x[0] === op ? x.slice(1) : [x]))];
  };
  const equal = (a: CheckTree, b: CheckTree): CheckTree => {
    // A server without booleans writes NOT x as a comparison with 0 (for a column that is what NOT means there).
    const [x, zero] = a === 'n:0' ? [b, a] : [a, b];
    return zero === 'n:0' && typeof x === 'string' && x.startsWith('c:') ? ['not', x] : ['=', a, b];
  };
  const among = (x: CheckTree, values: CheckTree[], not = false): CheckTree =>
    (values.length > 1 ? [not ? 'not in' : 'in', x, ...values] : not ? ['<>', x, values[0]!] : equal(x, values[0]!));
  const primary = (): CheckTree => {
    if (take('(')) { const x = or(); need(')'); return x; }
    if (take('!')) return ['not', primary()];
    const t = tokens[i++];
    if (t === undefined) throw new UnknownCheck();
    if (/^(?:'|c:|n:)/.test(t)) return t;
    if (!/^[a-z_]/.test(t) || NOT_A_COLUMN.test(t)) throw new UnknownCheck();
    return take('(') ? [`${t}()`, ...several(or, ')')] : `c:${t}`;
  };
  const arithmetic = (ops: readonly string[], of: () => CheckTree) => (): CheckTree => {
    let x = of();
    for (let op = ops.find((o) => take(o)); op; op = ops.find((o) => take(o))) x = [op, x, of()];
    return x;
  };
  const sum = arithmetic(['+', '-'], arithmetic(['*', '/'], primary));
  const member = (): CheckTree => {
    const x = sum();
    if (take('in', '(')) return among(x, several(sum, ')'));
    return take('not', 'in', '(') ? among(x, several(sum, ')'), true) : x;
  };
  // Postgres: ANY (ARRAY[…]), also as ANY ((ARRAY[…])::text[]).
  const array = (): CheckTree[] => {
    need('(');
    const inner = take('(');
    need('array'); need('[');
    const values = several(sum, ']');
    if (inner) { need(')'); need('::text[]'); }
    need(')');
    return values;
  };
  const comparison = (): CheckTree => {
    let x = member();
    for (let n = 0; ; n++) {
      const before = i;
      if (take('is', 'not', 'null')) x = ['is not null', x];
      else if (take('is', 'null')) x = ['is null', x];
      else if (take('=', 'any')) x = among(x, array());
      else if (take('=')) x = equal(x, member());
      else {
        const op = ['<>', '!=', '<=', '>=', '<', '>'].find((o) => take(o));
        if (!op) return x;
        x = [op === '!=' ? '<>' : op, x, member()];
      }
      if (n && generated && i > before) throw new UnknownCheck();
    }
  };
  // NOT binds looser than a comparison and ! tighter: only NOT before one column, call or parenthesis is known.
  const not = (): CheckTree => (take('not') ? ['not', primary()] : comparison());
  const or = joined('or', joined('and', not));
  try {
    take('check');
    const x = or();
    return i === tokens.length ? x : undefined;
  } catch (e) {
    if (e instanceof UnknownCheck) return undefined;
    throw e;
  }
}
class UnknownCheck extends Error {}

interface ServerCheck { readonly text: string; readonly valid: boolean }
const serverText = (v: unknown): string => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

/** MariaDB's own JSON_VALID on a JSON column (named after the column) is not a CHECK of the generated text. */
const ownChecks = (have: ReadonlyMap<string, ServerCheck>): Map<string, string> =>
  new Map([...have].filter(([n, c]) => JSON.stringify(checkTree(c.text)) !== JSON.stringify(['json_valid()', `c:${n}`])).map(([n, c]) => [n, c.text]));

/** A CHECK that does not read as the generated one: both texts, null where that side has none of the name. @internal */
export interface UnreadCheck { readonly check: string; readonly server: string | null; readonly generated: string | null; readonly valid: boolean }

/** The CHECKs of a table that do not read as the generated ones. */
function unreadChecks(have: ReadonlyMap<string, ServerCheck>, generated: ReadonlyMap<string, string>): UnreadCheck[] {
  const own = ownChecks(have);
  return [...new Set([...generated.keys(), ...own.keys()])].flatMap((check) => {
    const [server, want, valid] = [own.get(check) ?? null, generated.get(check) ?? null, have.get(check)?.valid ?? true];
    const tree = server === null || want === null || !valid ? undefined : checkTree(server);
    return tree !== undefined && JSON.stringify(tree) === JSON.stringify(checkTree(want!, true)) ? [] : [{ check, server, generated: want, valid }];
  });
}

/** Whether a table's CHECKs read as the generated ones (`checkTree`), all of them validated. @internal */
export function readsAs(have: ReadonlyMap<string, ServerCheck>, generated: ReadonlyMap<string, string>): boolean {
  return unreadChecks(have, generated).length === 0;
}

/**
 * A diagnostic, called by nothing in the store: which CHECKs of the twelve tables this SQL server writes in a form
 * `readsAs` does not recognise (the step then replaces them, which is safe but reads the table again). One catalog
 * read; empty on SQLite and MongoDB, which compare the stored definition itself. @internal
 */
export async function format2Unread(raw: Engine): Promise<Array<UnreadCheck & { readonly table: string }>> {
  if (raw.family === 'mongo' || raw.dialect.name === 'sqlite') return [];
  const file = raw.dialect.name;
  const checks = await serverChecks(raw.query, file);
  return FORMAT_2_TABLES.flatMap((table) => {
    const have = checks.get(`gnl_${table}`);
    return have ? unreadChecks(have, generatedChecks(createOf(file, table), file === 'postgres' ? '"' : '`')).map((c) => ({ table, ...c })) : [];
  });
}

/** The CHECKs of the store's tables as the server writes them, by table and name (`table`: of that one only). */
async function serverChecks(q: SqlQuery, dialect: 'postgres' | 'mysql' | 'mariadb', table?: string): Promise<Map<string, Map<string, ServerCheck>>> {
  const of = (column: string) => (table === undefined ? `${column} LIKE 'gnl\\_%'` : `${column} = $1`);
  // MariaDB names a CHECK within its table (a JSON column's JSON_VALID is named after the column on every table that
  // has one) and lists the table in CHECK_CONSTRAINTS; MySQL names it within the database and does not.
  const sql = dialect === 'postgres'
    ? 'SELECT t.relname AS t, c.conname AS n, pg_get_constraintdef(c.oid) AS c, c.convalidated AS v FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid '
      + `JOIN pg_namespace s ON s.oid = t.relnamespace WHERE c.contype = 'c' AND s.nspname = current_schema() AND ${of('t.relname')}`
    : dialect === 'mariadb'
      ? `SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS n, CHECK_CLAUSE AS c FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND ${of('TABLE_NAME')}`
      : 'SELECT tc.TABLE_NAME AS t, cc.CONSTRAINT_NAME AS n, cc.CHECK_CLAUSE AS c FROM information_schema.TABLE_CONSTRAINTS tc '
        + 'JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME '
        + `WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.CONSTRAINT_TYPE = 'CHECK' AND ${of('tc.TABLE_NAME')}`;
  const out = new Map<string, Map<string, ServerCheck>>();
  for (const r of (await q(sql, table === undefined ? [] : [table])).rows) {
    const t = serverText(r.t);
    if (!out.has(t)) out.set(t, new Map());
    out.get(t)!.set(serverText(r.n), { text: serverText(r.c).replace(/ NOT VALID$/, ''), valid: dialect !== 'postgres' || r.v === true || r.v === 't' });
  }
  return out;
}
const checksOf = async (q: SqlQuery, dialect: 'postgres' | 'mysql' | 'mariadb', name: string): Promise<Map<string, ServerCheck>> => (await serverChecks(q, dialect, name)).get(name) ?? new Map<string, ServerCheck>();

/**
 * The server refused a row under a CHECK the step added (Postgres 23514, MySQL 3819, MariaDB 4025): every list of the
 * table is read again and the values are named, as THE ROWS FIRST names them. Another cause is the server's own error.
 */
async function rowsRefused(raw: SqlEngine, table: string, e: unknown, q: SqlQuery = raw.query): Promise<never> {
  notLocked(raw, table, e);
  if (['23514', '3819', '4025'].includes(serverCode(e))) {
    const found = await outsideLists(raw, listsOf(table), q);
    if (found.length) throw new Format2RowsRefusedError(found, `gnl_${table}`);
  }
  throw e;
}
/** The server gave up waiting for the table's lock (Postgres 55P03; MySQL and MariaDB 1205): said as such. Any other error passes. */
function notLocked(raw: SqlEngine, table: string, e: unknown): void {
  if (raw.dialect.name !== 'sqlite' && ['55P03', '1205'].includes(serverCode(e))) throw new Format2LockedError(`gnl_${table}`, raw.dialect.name, e);
}
const serverCode = (e: unknown): string => {
  const o = e as { errno?: unknown; code?: unknown; cause?: unknown } | null;
  return !o ? '' : typeof o.errno === 'number' ? String(o.errno) : typeof o.code === 'string' && /^\d/.test(o.code) ? o.code : o.cause ? serverCode(o.cause) : '';
};

interface CheckPlan { readonly renames: ReadonlyArray<readonly [from: string, to: string]>; readonly drops: readonly string[]; readonly adds: readonly string[] }

/**
 * What turns the present CHECKs (as the server writes them) into the `wanted` ones (the generated text): a CHECK whose
 * name and expression are wanted stays, and so does one this call has `placed`; one whose expression is wanted under another
 * name is renamed (only where the server can rename one: `canRename`), every other present one is dropped and every wanted
 * one still missing is added.
 * @internal
 */
export function planChecks(present: ReadonlyMap<string, string>, wanted: ReadonlyMap<string, string>, canRename: boolean, placed: ReadonlySet<string> = new Set()): CheckPlan {
  const have = new Map([...present].map(([n, x]) => [n, JSON.stringify(checkTree(x))]));
  const want = new Map([...wanted].map(([n, x]) => [n, JSON.stringify(checkTree(x, true))]));
  const same = (n: string, to: string) => have.get(n) !== undefined && have.get(n) === want.get(to);
  const kept = new Set([...present.keys()].filter((n) => want.has(n) && (placed.has(n) || same(n, n))));
  const renames: Array<[string, string]> = [];
  const used = new Set<string>();
  if (canRename) {
    for (const to of wanted.keys()) {
      if (kept.has(to)) continue;
      const from = [...present.keys()].find((n) => same(n, to) && !kept.has(n) && !used.has(n));
      if (from) { renames.push([from, to]); used.add(from); }
    }
  }
  const drops = [...present.keys()].filter((n) => !kept.has(n) && !used.has(n));
  const adds = [...wanted.keys()].filter((n) => !kept.has(n) && !renames.some(([, to]) => to === n));
  return { renames, drops, adds };
}

// ================================================================ POSTGRES
// One transaction per table under the schema lock (the advisory lock `ensurePackages` takes), with lock_timeout set:
// a renumbered CHECK is RENAMED (instant, it stays validated), a CHECK whose definition changes is dropped, every missing
// one is added NOT VALID (no scan: the ACCESS EXCLUSIVE lock is held only for the catalog change). After the commit,
// each CHECK not yet validated is VALIDATEd on its own (a scan of the table under SHARE UPDATE EXCLUSIVE, which lets
// reads and writes go on; it waits for that lock no longer than lock_timeout either). The step's own transactions put aside
// a `statement_timeout` of the role or the database: that is a limit for the application's queries, and a scan it cuts
// would be cut again by every later run. `runs` is the one table written again: its `status` gets the new expression in that
// transaction (format-2-runs.ts `postgresStatus`), and reads and writes of it wait until its rows and indexes are written. A kill before the commit leaves the table as it was; after it, the rerun finds the names in
// place and validates what is still NOT VALID (pg_constraint.convalidated), so the end is a fresh store's.
const PG_LIMITS = [`SET LOCAL lock_timeout = '${LOCK_WAIT_S}s'`, 'SET LOCAL statement_timeout = 0'] as const;

async function postgresTable(raw: SqlEngine, table: string): Promise<Format2TableOutcome> {
  const create = createOf('postgres', table);
  const name = `gnl_${table}`;
  const source = generatedChecks(create, '"');
  const applied = await raw.schemaSession(async (q) => {
    if (!(await sqlTablePresent(q, 'postgres', name))) return undefined;
    const have = await checksOf(q, 'postgres', name);
    const status = table === 'runs' && !sameStatusExpression(await serverStatusExpression(q, 'postgres'), statusColumn(create.sql)!.expression);
    if (!status && readsAs(have, source)) return false;
    for (const s of PG_LIMITS) await q(s);
    if (status) await postgresStatus(q, create.sql);
    const plan = planChecks(ownChecks(have), source, true);
    // Renames through a name of their own, around the drops, so a CHECK's new name may be another's old one, renamed
    // or dropped.
    for (const [from] of plan.renames) await q(`ALTER TABLE "${name}" RENAME CONSTRAINT "${from}" TO "${from}_f2"`);
    for (const n of plan.drops) await q(`ALTER TABLE "${name}" DROP CONSTRAINT "${n}"`);
    for (const [from, to] of plan.renames) await q(`ALTER TABLE "${name}" RENAME CONSTRAINT "${from}_f2" TO "${to}"`);
    for (const n of plan.adds) {
      await q(`ALTER TABLE "${name}" ADD CONSTRAINT "${n}" CHECK (${source.get(n)!}) NOT VALID`);
    }
    return status || plan.renames.length + plan.drops.length + plan.adds.length > 0;
  }).catch((e: unknown) => { notLocked(raw, table, e); throw e; });
  if (applied === undefined) return 'absent';
  // THE SCAN, after the commit: each CHECK not validated yet, one statement each.
  let validated = 0;
  for (const [n, c] of await checksOf(raw.query, 'postgres', name)) {
    if (c.valid) continue;
    await raw.transaction(async (tx) => {
      for (const s of PG_LIMITS) await tx.query(s);
      await tx.query(`ALTER TABLE "${name}" VALIDATE CONSTRAINT "${n}"`);
    }, { label: 'format-2' }).catch((e: unknown) => rowsRefused(raw, table, e));
    validated++;
  }
  return applied || validated > 0 ? 'changed' : 'same';
}

// ================================================================ MYSQL, MARIADB
// Neither server renames a CHECK, and DDL commits statement by statement. The table is changed under the schema lock (the
// named lock `ensurePackages` takes).
// THE TABLE IS NEVER WITHOUT ITS CHECKS: one ALTER drops every CHECK not wanted as it is and adds every missing one, and
// an ALTER is all or nothing. A changed list keeps its name, so that ALTER drops and adds one name; a server that refuses
// this as a duplicate name (it then changed nothing) gets two ALTERs instead: the new CHECKs under names of their own
// (`…_f2`) in place of the old, then their final names in place of those. After each ALTER the CHECKs are read again and
// what is still missing is planned again, so a kill between the two is finished by the next call, and the step ends only
// when the table holds exactly what is wanted.
// THE WAIT: an ALTER needs the table alone for a moment, and a transaction that has only read it and was left open holds it.
// Both servers would wait for it very long (`lock_wait_timeout`: a year on MySQL, a day on MariaDB) with every later
// statement on the table queued behind, so the step's session waits LOCK_WAIT_S; the session is given its own value back.
// COST: an ALTER that adds a CHECK copies the table (every row is checked; reads go on, writes wait), once per table, or
// twice where the server needs the two. The new expression of `runs.status` needs that copy too, so it goes in the same
// ALTER (MODIFY COLUMN, the generated definition) and adds none.

/** MySQL knows DROP CHECK since 8.0.16 (its first CHECKs) and DROP CONSTRAINT only since 8.0.19; MariaDB knows DROP CONSTRAINT alone. */
const DROP_CHECK = { mysql: 'DROP CHECK', mariadb: 'DROP CONSTRAINT' } as const;
const MYSQL_DUPLICATE_CHECK = ['3822', '1826']; // MySQL ER_CHECK_CONSTRAINT_DUP_NAME, MariaDB ER_DUP_CONSTRAINT_NAME

async function mysqlTable(raw: SqlEngine, table: string): Promise<Format2TableOutcome> {
  const file = raw.dialect.name === 'mariadb' ? 'mariadb' : 'mysql';
  const create = createOf(file, table);
  const name = `gnl_${table}`;
  const source = generatedChecks(create, '`');
  return raw.schemaSession(async (q) => {
    if (!(await sqlTablePresent(q, file, name))) return 'absent';
    let have = await checksOf(q, file, name);
    const want = table === 'runs' ? statusColumn(create.sql)! : undefined;
    const staleStatus = async () => want !== undefined && !sameStatusExpression(await serverStatusExpression(q, file), want.expression);
    let status = await staleStatus();
    if (!status && readsAs(have, source)) return 'same';
    return shortWait(q, async () => {
      const alter = (drops: readonly string[], adds: readonly string[], suffix = '') => q(`ALTER TABLE \`${name}\` ${[
        ...drops.map((n) => `${DROP_CHECK[file]} \`${n}\``),
        ...adds.map((n) => `ADD CONSTRAINT \`${n}${suffix}\` CHECK (${source.get(n)!})`),
        ...(status ? [`MODIFY COLUMN ${want!.definition}`] : []),
      ].join(', ')}`);
      // Added by this call under its final name: right whatever spelling the server gives it.
      const placed = new Set<string>();
      for (let round = 0; round < 3; round++) {
        const plan = planChecks(ownChecks(have), source, false, placed);
        if (!status && !plan.drops.length && !plan.adds.length) return round ? 'changed' : 'same';
        try {
          await alter(plan.drops, plan.adds).then(() => { for (const n of plan.adds) placed.add(n); }, (e: unknown) => {
            if (!plan.adds.some((n) => plan.drops.includes(n)) || !MYSQL_DUPLICATE_CHECK.includes(serverCode(e))) throw e;
            return alter(plan.drops, plan.adds, '_f2');
          });
        } catch (e) { await rowsRefused(raw, table, e, q); }
        have = await checksOf(q, file, name);
        status = await staleStatus();
      }
      const left = planChecks(ownChecks(have), source, false, placed);
      if (status || left.drops.length || left.adds.length) throw new Error(`@gnldev/durable: the upgrade to store format 2 could not bring ${name} to its CHECKs${status ? ' and its status' : ''}: left ${JSON.stringify(left)}`);
      return 'changed';
    });
  });
}

/** Runs `fn` with the session's wait for a table's lock at LOCK_WAIT_S (THE WAIT), then gives the session its own value back. */
async function shortWait<T>(q: SqlQuery, fn: () => Promise<T>): Promise<T> {
  const own = Number(serverText((await q('SELECT @@SESSION.lock_wait_timeout AS s')).rows[0]?.s));
  await q(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
  try { return await fn(); } finally {
    // A connection that is gone has no session to give back; the step's own error is the one to say.
    if (Number.isInteger(own) && own > 0) await q(`SET SESSION lock_wait_timeout = ${own}`).catch(() => undefined);
  }
}

// ================================================================ MONGODB
// The validator is a document: the collection's (listCollections) is compared with the generated one (mongodb.js's
// createCollection options) as data, keys in any order. A collection whose validator, level or action differs gets the
// generated ones by ONE `collMod` (a metadata change under a short exclusive lock on the collection; it reads no
// document, THE ROWS FIRST did). Running it again with the same validator changes nothing.

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown> & { _bsontype?: string; toNumber?: () => number };
    if (o._bsontype && typeof o.toNumber === 'function') return o.toNumber();
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, canonical(o[k])]));
  }
  return v;
}

interface MongoInfo { readonly name: string; readonly options?: Record<string, unknown> }
interface MongoWant { readonly validator: unknown; readonly validationLevel: string; readonly validationAction: string }
function mongoWant(table: string): MongoWant {
  const create = readMongoSchema().find((b) => b.table === table)?.ops.find((o) => o.op === 'createCollection');
  if (!create) throw new Error(`@gnldev/durable: the generated MongoDB schema has no collection gnl_${table}`);
  return create.options as unknown as MongoWant;
}
const mongoSame = (info: MongoInfo, want: MongoWant): boolean => JSON.stringify(canonical(info.options?.validator)) === JSON.stringify(canonical(want.validator))
  && info.options?.validationLevel === want.validationLevel && info.options?.validationAction === want.validationAction;

async function mongoCollection(raw: MongoEngine, table: string): Promise<Format2TableOutcome> {
  const name = `gnl_${table}`;
  const info = (await raw.db.listCollections({ name }).toArray() as MongoInfo[])[0];
  if (!info) return 'absent';
  const want = mongoWant(table);
  if (mongoSame(info, want)) return 'same';
  await raw.db.command({ collMod: name, validator: want.validator, validationLevel: want.validationLevel, validationAction: want.validationAction });
  return 'changed';
}

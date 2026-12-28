// A STORE IN FORMAT 1, as 0.19 made it, on any engine; and the readings the format-2 tests compare (schema, rows,
// recorded format). Format 1 is the FROZEN schema files of fixtures/format-1/ (main's store/ddl/ at 686c1990, the last
// format-1 generator output), never today's generator. They are created the way format 1's open created them
// (schema/sql.ts and schema/mongo.ts `ensurePackages` of that version): the preamble (SQLite's PRAGMA left to the
// connection), each wanted table that is missing with its indexes (MySQL/MariaDB: a new table's indexes inside its one
// CREATE TABLE; Postgres: every statement in ONE parameterless query of the schema session), then `schema_version` = 1
// first-wins (MongoDB: a BSON Long, as `mongoLong` wrote it).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Engine } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { mongoLong } from '../../../src/store/mongo-engine.js';
import { openEngine } from '../../../src/store/upgrade/upgrade.js';
import type { OpenStoreOptions } from '../../../src/store/open.js';
import { insertFactIn } from '../../../src/store/schema/sql.js';
import { mongoInsertIfAbsent } from '../../../src/store/sql-helpers.js';
import { STORE_NOW } from '../../../src/store/time.js';
import { readMongoSchema, readSqlSchema, STORE_PACKAGES, type DdlFile, type StorePackage } from '../../../src/store/schema/ddl.js';

// Through require: the driver's own BSON types (the same module instance the store layer loads).
const bson = () => createRequire(import.meta.url)('mongodb') as {
  Long: { fromNumber(n: number): unknown }; Double: new (n: number) => unknown; Decimal128: { fromString(s: string): unknown }; ObjectId: new (hex: string) => unknown;
  BSON: { EJSON: { stringify(v: unknown, o?: { relaxed?: boolean }): string } };
};

const FIXTURE = (name: string) => readFileSync(new URL(`./fixtures/format-1/${name}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------- THE FROZEN FILES, cut as format 1's reader cut them
const HEADER = /^(?:--|\/\/) ([a-z_]+)\s+\[[^\]]*\]\s+package: ([a-z]+)\s*$/;
const CREATE_TABLE = /^CREATE TABLE ["`]gnl_([a-z_]+)["`]/;
const CREATE_INDEX = /^CREATE (?:UNIQUE )?INDEX ["`]([a-z0-9_]+)["`] ON ["`]gnl_([a-z_]+)["`]/;

export interface F1Statement { readonly kind: 'table' | 'index'; readonly table: string; readonly index?: string; readonly sql: string }
export interface F1Block { readonly table: string; readonly pkg: StorePackage; readonly statements: readonly F1Statement[] }
export interface F1Sql { readonly preamble: readonly string[]; readonly tables: readonly F1Block[] }

const sqlCache = new Map<DdlFile, F1Sql>();
/** A frozen format-1 SQL file in blocks (the reader of schema/ddl.ts, applied to the fixture's text). */
export function format1Sql(file: DdlFile): F1Sql {
  const hit = sqlCache.get(file);
  if (hit) return hit;
  const preamble: string[] = [];
  const tables: Array<{ table: string; pkg: StorePackage; statements: F1Statement[] }> = [];
  let current: (typeof tables)[number] | undefined;
  let buf: string[] = [];
  for (const line of FIXTURE(`${file}.sql`).split('\n')) {
    const h = HEADER.exec(line);
    if (h) { current = { table: h[1]!, pkg: h[2] as StorePackage, statements: [] }; tables.push(current); continue; }
    if (line.startsWith('--') || (buf.length === 0 && line.trim() === '')) continue;
    buf.push(line);
    if (!line.trimEnd().endsWith(';')) continue;
    const sql = buf.join('\n').trim().replace(/;$/, '');
    buf = [];
    if (!current) { preamble.push(sql); continue; }
    const t = CREATE_TABLE.exec(sql);
    const i = CREATE_INDEX.exec(sql);
    if (t) current.statements.push({ kind: 'table', table: t[1]!, sql });
    else if (i) current.statements.push({ kind: 'index', table: i[2]!, index: i[1]!, sql });
    else throw new Error(`format-1 ${file}.sql: a statement this reader cannot place: ${sql.slice(0, 80)}`);
  }
  const out = { preamble, tables };
  sqlCache.set(file, out);
  return out;
}

export interface F1MongoOp { readonly op: 'createCollection' | 'createIndex'; readonly collection: string; readonly keys?: Record<string, unknown>; readonly options: Record<string, unknown> }
export interface F1MongoBlock { readonly table: string; readonly pkg: StorePackage; readonly ops: readonly F1MongoOp[] }

let mongoCache: F1MongoBlock[] | undefined;
/** The frozen format-1 mongodb.js, its `createGnlSchema(db)` run against a recorder (schema/ddl.ts's reader). */
export function format1Mongo(): readonly F1MongoBlock[] {
  if (mongoCache) return mongoCache;
  const text = FIXTURE('mongodb.js.txt');
  const blocks: Array<{ table: string; pkg: StorePackage; ops: F1MongoOp[] }> = [];
  const by = new Map<string, F1MongoOp[]>();
  for (const line of text.split('\n')) {
    const h = HEADER.exec(line);
    if (!h) continue;
    const b = { table: h[1]!, pkg: h[2] as StorePackage, ops: [] as F1MongoOp[] };
    blocks.push(b);
    by.set(`gnl_${b.table}`, b.ops);
  }
  const rec = (o: F1MongoOp) => { const ops = by.get(o.collection); if (!ops) throw new Error(`format-1 mongodb.js touches ${o.collection} with no header`); ops.push(o); };
  const db = {
    createCollection: (collection: string, options: Record<string, unknown>) => rec({ op: 'createCollection', collection, options }),
    getCollection: (collection: string) => ({ createIndex: (keys: Record<string, unknown>, options: Record<string, unknown>) => rec({ op: 'createIndex', collection, keys, options }) }),
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function(`"use strict";\n${text}\nreturn createGnlSchema;`)() as (d: typeof db) => void;
  fn(db);
  mongoCache = blocks;
  return blocks;
}


// ---------------------------------------------------------------- BUILDING
export interface Format1Build {
  /** The packages whose tables are made (core always); default every package. */
  readonly packages?: readonly StorePackage[];
  /** Only these tables (short names), when given. */
  readonly tables?: readonly string[];
  /** Write `schema_version` = 1 first-wins (default true): a store that records another format keeps its own. */
  readonly fact?: boolean;
}

/** The format-1 tables (of `b`) on the database `o` names, as a format-1 open made them; returns the tables created. */
export async function buildFormat1(o: OpenStoreOptions, b: Format1Build = {}): Promise<string[]> {
  const pk = new Set<StorePackage>(['core', ...(b.packages ?? STORE_PACKAGES)]);
  const want = (x: { table: string; pkg: StorePackage }) => pk.has(x.pkg) && (!b.tables || b.tables.includes(x.table));
  const raw = await openEngine(o);
  try {
    const created = raw.family === 'mongo' ? await buildMongo(raw, want) : await buildSql(raw, want);
    if (b.fact ?? true) {
      if (raw.family === 'mongo') {
        await raw.transaction((tx) => mongoInsertIfAbsent(tx, { table: 'store_facts', key: { fact_key: 'schema_version' }, values: { value: null, value_number: mongoLong('value_number', 1), updated_at: STORE_NOW } }), { label: 'schema_version' });
      } else {
        await raw.transaction((tx) => insertFactIn(tx, 'schema_version', { valueNumber: 1 }), { label: 'schema_version' });
      }
    }
    return created;
  } finally { await raw.close(); }
}

async function buildSql(raw: SqlEngine, want: (x: { table: string; pkg: StorePackage }) => boolean): Promise<string[]> {
  const d = raw.dialect;
  const schema = format1Sql(d.name as DdlFile);
  const created: string[] = [];
  await raw.schemaSession(async (q) => {
    created.length = 0;
    for (const p of schema.preamble) if (!/^PRAGMA\b/i.test(p)) await q(p);
    const cat = await raw.catalog(q);
    const todo: string[] = [];
    const inline = d.name === 'mysql' || d.name === 'mariadb';
    for (const block of schema.tables) {
      if (!want(block)) continue;
      let made: { at: number; indexes: string[] } | undefined;
      for (const s of block.statements) {
        if (s.kind === 'table') {
          if (cat.tables.has(s.table)) continue;
          made = { at: todo.length, indexes: [] };
          todo.push(s.sql);
          created.push(s.table);
        } else if (!cat.indexes.has(`${s.table}/${s.index}`)) {
          const m = inline && made ? /^CREATE (UNIQUE )?INDEX (`[a-z0-9_]+`) ON `[a-z0-9_]+` (\(.*\))$/s.exec(s.sql) : null;
          if (m && made) made.indexes.push(`${m[1] ?? ''}INDEX ${m[2]} ${m[3]}`);
          else todo.push(s.sql);
        }
      }
      if (made && made.indexes.length) {
        const sql = todo[made.at]!;
        const end = sql.lastIndexOf('\n)');
        todo[made.at] = `${sql.slice(0, end)},\n  ${made.indexes.join(',\n  ')}${sql.slice(end)}`;
      }
    }
    if (d.name === 'postgres') { if (todo.length) await q(todo.join(';\n')); } else for (const sql of todo) await q(sql);
  });
  return created;
}

async function buildMongo(raw: MongoEngine, want: (x: { table: string; pkg: StorePackage }) => boolean): Promise<string[]> {
  const existing = new Set((await raw.db.listCollections({}, { nameOnly: true }).toArray()).map((c: { name: unknown }) => String(c.name)));
  const created: string[] = [];
  for (const block of format1Mongo()) {
    if (!want(block)) continue;
    for (const op of block.ops) {
      if (op.op === 'createCollection') {
        if (existing.has(op.collection)) continue;
        await raw.db.createCollection(op.collection, op.options);
        created.push(block.table);
      } else {
        await raw.db.collection(op.collection).createIndex(op.keys as never, op.options);
      }
    }
  }
  return created;
}

// ---------------------------------------------------------------- ROWS
/**
 * The rows a format-1 store holds before the step: every OLD value of every changed list, typical values in every
 * newly listed column (NULL where the column allows it), and rows of two tables format 2 does not change. The values
 * not named are made from each column's declared type (and its first listed value, for a NOT NULL list column).
 */
export const SEEDS: ReadonlyArray<readonly [table: string, over: Record<string, unknown>]> = [
  ...['suspended', 'completed', 'canceled', 'forked', null].map((v) => ['runs', { wf_status: v }] as const),
  ...['pending', 'paused', 'done', 'failed', 'removed'].map((v) => ['triggers', { status: v, kind: 'at', at_time: 5, slot_born: 0 }] as const),
  ...['done', 'replayed', 'skipped', 'denied', 'suspended', 'failed', 'not-run', null].map((v) => ['batch_items', { outcome: v }] as const),
  ...['running', 'succeeded', 'failed', 'denied', 'reflected', 'refused', 'suspended', 'given_back', 'canceled'].map((v) => ['tool_calls', { state: v }] as const),
  ...['request', 'run', 'thread', 'subject', 'org'].map((v) => ['tool_calls', { source_claim_kind: 'idem', source_scope_kind: v }] as const),
  ...['request', 'run', 'thread', 'subject', 'org', null].map((v) => ['tool_call_late_reports', { claim_kind: v === null ? null : 'idem', scope_kind: v }] as const),
  ...['user', 'staff', 'anonymous', 'unnamed'].map((v) => ['message_batches', { kind: 'import', dest_incarnation: 'inc', dest_owner_kind: v }] as const),
  ['message_batches', { kind: 'turn', seq_from: 1, seq_to: 3 }],
  ['call_claims', { kind: 'idem', state: 'running', scope_kind: 'run', owner_kind: 'user', digest_alg: 'hmac-sha256', rev: 9 }],
  ['semantic_pairs', { kind: 'judge', digest_alg: 'hmac-sha256' }],
  ...['pending', 'running', 'suspended', 'failed', 'completed', 'canceled'].map((v, i) => ['org_run_counts', { status: v, org_id: 'o', shard: i + 1 }] as const),
  ...['hmac-sha256', 'sha256'].map((v) => ['run_tombstones', { digest_alg: v }] as const),
  ...['user', 'suggstats'].map((v, i) => ['counters', { namespace: v, value: 0.25 + i }] as const),
  ['batch_tombstones', { digest_alg: 'hmac-sha256' }],
  ['organizations', { status: 'active' }],
  ['threads', { state: 'live', om_observed_seq: 0, next_seq: 1 }],
];

type Kind = 'text' | 'int' | 'double' | 'decimal' | 'bool' | 'bytes' | 'time' | 'json';
interface Column { readonly name: string; readonly type: string; readonly notNull: boolean; readonly generated: boolean }

function kindOf(type: string): Kind {
  const t = type.toLowerCase();
  if (/^(text|varbinary|longblob|varchar|longtext)\b/.test(t)) return 'text';
  if (/^(binary|bytea|blob)\b/.test(t)) return 'bytes';
  if (/^(tinyint\(1\)|boolean)/.test(t)) return 'bool';
  if (/^(bigint|integer|int|smallint)\b/.test(t)) return 'int';
  if (/^(double|real)\b/.test(t)) return 'double';
  if (/^(numeric|decimal)\b/.test(t)) return 'decimal';
  if (/^(timestamptz|datetime|timestamp)\b/.test(t)) return 'time';
  if (/^jsonb?\b/.test(t)) return 'json';
  throw new Error(`format-1 rows: no value for the column type ${type}`);
}

/** A table's columns, key and the first value of each simple list, from its CREATE TABLE text. */
export function tableShape(create: string): { columns: Column[]; key: string[]; lists: Map<string, Array<string | number>> } {
  const columns: Column[] = [];
  for (const line of create.split('\n').slice(1)) {
    const m = /^  ["`]([a-z0-9_]+)["`] (.*?),?$/.exec(line);
    if (!m) continue;
    columns.push({ name: m[1]!, type: m[2]!, notNull: /\bNOT NULL\b/.test(m[2]!), generated: /\bGENERATED\b/i.test(m[2]!) });
  }
  const pkm = /PRIMARY KEY \(([^)]*)\)/.exec(create);
  const key = pkm ? pkm[1]!.split(',').map((s) => s.trim().replace(/["`]/g, '')) : [];
  const lists = new Map<string, Array<string | number>>();
  for (const c of columns) {
    const lm = new RegExp(`CHECK \\(["\`]?${c.name}["\`]? IN \\(([^)]*)\\)\\)`).exec(create);
    if (lm) lists.set(c.name, lm[1]!.split(',').map((v) => v.trim()).map((v) => (v.startsWith("'") ? v.slice(1, -1) : Number(v))));
  }
  return { columns, key, lists };
}

const BASE = Date.UTC(2026, 0, 1);
const digest = (n: number) => createHash('sha256').update(`row-${n}`).digest();

function timeValue(dialect: string, seconds: number): unknown {
  const iso = new Date(BASE + seconds * 1000).toISOString();
  if (dialect === 'postgres') return iso;
  if (dialect === 'sqlite') return BASE + seconds * 1000;
  return iso.replace('T', ' ').replace('Z', '');
}

function sqlValue(dialect: string, kind: Kind, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (kind === 'time' && typeof v === 'number') return timeValue(dialect, v);
  if (kind === 'bool' && typeof v === 'number') return dialect === 'postgres' ? v !== 0 : v;
  if (kind === 'bytes' && typeof v === 'string') return Buffer.from(v);
  if (kind === 'decimal' && typeof v === 'number') return String(v);
  return v;
}

/** One row of `table` with `over`, every other NOT NULL column given a value of its type (keys and text unique). */
export function sqlRow(dialect: string, create: string, over: Record<string, unknown>, next: () => number): Record<string, unknown> {
  const { columns, key, lists } = tableShape(create);
  const row: Record<string, unknown> = {};
  for (const c of columns) {
    if (c.generated) continue;
    const kind = kindOf(c.type);
    if (c.name in over) { row[c.name] = sqlValue(dialect, kind, over[c.name]); continue; }
    if (!c.notNull) { row[c.name] = null; continue; }
    const list = lists.get(c.name);
    if (list) { row[c.name] = list[0]; continue; }
    switch (kind) {
      case 'text': row[c.name] = `v${next()}`; break;
      case 'bytes': row[c.name] = digest(next()); break;
      case 'int': row[c.name] = key.includes(c.name) ? next() : 1; break;
      case 'double': row[c.name] = 1.5; break;
      case 'decimal': row[c.name] = '1'; break;
      case 'bool': row[c.name] = dialect === 'postgres' ? true : 1; break;
      case 'time': row[c.name] = timeValue(dialect, 0); break;
      case 'json': row[c.name] = '{}'; break;
    }
  }
  return row;
}

type Property = { bsonType?: string | string[]; enum?: unknown[]; minimum?: number; exclusiveMinimum?: boolean };
type Schema = { bsonType?: string; required?: string[]; properties?: Record<string, Property>; not?: Schema; anyOf?: Schema[]; oneOf?: Schema[]; allOf?: Schema[] };
const schemaOf = (options: Record<string, unknown>): Schema => (options.validator as { $jsonSchema: Schema }).$jsonSchema;

function mongoValue(types: readonly string[], v: unknown): unknown {
  const b = bson();
  if (v === null) return null;
  if (typeof v === 'number') {
    if (types.includes('date')) return new Date(BASE + v * 1000);
    if (types.includes('bool')) return v !== 0;
    if (types.includes('long') && Number.isInteger(v)) return b.Long.fromNumber(v);
    if (types.includes('int') && Number.isInteger(v)) return v;
    if (types.includes('double')) return new b.Double(v);
    if (types.includes('decimal')) return b.Decimal128.fromString(String(v));
  }
  if (typeof v === 'string' && types.includes('binData') && !types.includes('string')) return Buffer.from(v);
  return v;
}

/** One document of a collection with `over`, every other required field given a value of its type. */
export function mongoDoc(options: Record<string, unknown>, over: Record<string, unknown>, next: () => number): Record<string, unknown> {
  const s = schemaOf(options);
  const required = new Set(s.required ?? []);
  const doc: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(s.properties ?? {})) {
    const types = [p.bsonType ?? []].flat() as string[];
    if (name in over) { doc[name] = mongoValue(types, over[name]); continue; }
    if (!required.has(name)) { if (types.includes('null')) doc[name] = null; continue; }
    const listed = p.enum?.filter((x) => x !== null);
    if (listed?.length) { doc[name] = listed[0]; continue; }
    const t = types.find((x) => x !== 'null');
    const b = bson();
    // A field the validator requires but does not type (`{}`: any JSON value, as a trigger's `input`): a document of its own.
    if (t === undefined) { doc[name] = { v: next() }; continue; }
    switch (t) {
      case 'string': doc[name] = `v${next()}`; break;
      case 'long': doc[name] = b.Long.fromNumber(next()); break;
      case 'int': doc[name] = next(); break;
      case 'double': doc[name] = new b.Double(1.5); break;
      case 'decimal': doc[name] = b.Decimal128.fromString('1'); break;
      case 'bool': doc[name] = true; break;
      case 'date': doc[name] = new Date(BASE); break;
      case 'binData': doc[name] = digest(next()); break;
      case 'object': doc[name] = {}; break;
      case 'array': doc[name] = []; break;
      default: throw new Error(`format-1 rows: ${name} has a type this generator does not make: ${JSON.stringify(p.bsonType)}`);
    }
  }
  return doc;
}

/** The BSON type names a value has once the driver has written it (a whole JS number within 32 bits is an int). */
function bsonTypeOf(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 2 ** 31 ? 'int' : 'double';
  if (v instanceof Date) return 'date';
  if (v instanceof Uint8Array) return 'binData';
  if (Array.isArray(v)) return 'array';
  const t = (v as { _bsontype?: string })._bsontype;
  return t === 'Long' ? 'long' : t === 'Double' ? 'double' : t === 'Decimal128' ? 'decimal' : t === 'Int32' ? 'int' : t === undefined ? 'object' : t;
}

/**
 * What a `$jsonSchema` of the schema files would refuse in `doc`, checked here without a server; empty when it is taken.
 * A keyword this reader does not know is an error, never passed over.
 */
export function validatorRefusals(options: Record<string, unknown>, doc: Record<string, unknown>): string[] {
  const check = (s: Schema): string[] => {
    const bad: string[] = [];
    for (const k of Object.keys(s)) if (!['bsonType', 'required', 'properties', 'not', 'anyOf', 'oneOf', 'allOf'].includes(k)) throw new Error(`validatorRefusals: the keyword ${k} is not read here`);
    for (const r of s.required ?? []) if (doc[r] === undefined) bad.push(`${r}: required, absent`);
    for (const [name, p] of Object.entries(s.properties ?? {})) {
      for (const k of Object.keys(p)) if (!['bsonType', 'enum', 'minimum', 'exclusiveMinimum'].includes(k)) throw new Error(`validatorRefusals: the keyword ${name}.${k} is not read here`);
      const v = doc[name];
      if (v === undefined) continue;
      const types = [p.bsonType ?? []].flat() as string[];
      const t = bsonTypeOf(v);
      if (types.length && !types.includes(t)) bad.push(`${name}: a ${t}, not ${types.join('/')}`);
      if (p.enum && !p.enum.includes(v)) bad.push(`${name}: ${String(v)} is not listed`);
      if (p.minimum !== undefined && ['int', 'long', 'double', 'decimal'].includes(t)) {
        const n = Number(String(v));
        if (p.exclusiveMinimum ? n <= p.minimum : n < p.minimum) bad.push(`${name}: ${n} is under ${p.minimum}`);
      }
    }
    if (s.not && !check(s.not).length) bad.push(`not: ${JSON.stringify(s.not)} holds`);
    if (s.anyOf && !s.anyOf.some((x) => !check(x).length)) bad.push('anyOf: none holds');
    if (s.oneOf && s.oneOf.filter((x) => !check(x).length).length !== 1) bad.push('oneOf: not exactly one holds');
    for (const x of s.allOf ?? []) bad.push(...check(x));
    return bad;
  };
  return check(schemaOf(options));
}

/** The SEEDS (unless `seeds` is false) and `extra` written into the format-1 tables the store holds; returns the rows written per table. */
export async function seedFormat1(o: OpenStoreOptions, extra: ReadonlyArray<readonly [string, Record<string, unknown>]> = [], seeds = true): Promise<Record<string, number>> {
  let seq = seeds ? 1000 : 500_000;
  const next = () => ++seq;
  const raw = await openEngine(o);
  const written: Record<string, number> = {};
  try {
    const present = await tablesOf(raw);
    for (const [table, over] of [...(seeds ? SEEDS : []), ...extra]) {
      if (!present.includes(`gnl_${table}`)) continue;
      if (raw.family === 'mongo') {
        const create = format1Mongo().find((b) => b.table === table)!.ops.find((x) => x.op === 'createCollection')!;
        // An `_id` of its own number, not the driver's random one: two stores seeded alike hold the same rows.
        await raw.db.collection(`gnl_${table}`).insertOne({ _id: new (bson().ObjectId)(next().toString(16).padStart(24, '0')), ...mongoDoc(create.options, over, next) } as never);
      } else {
        const d = raw.dialect;
        const create = format1Sql(d.name as DdlFile).tables.find((b) => b.table === table)!.statements.find((x) => x.kind === 'table')!.sql;
        const row = sqlRow(d.name, create, over, next);
        const names = Object.keys(row);
        await raw.query(`INSERT INTO ${d.table(table)} (${names.map((n) => d.id(n)).join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, names.map((n) => row[n]));
      }
      written[table] = (written[table] ?? 0) + 1;
    }
    return written;
  } finally { await raw.close(); }
}

// ---------------------------------------------------------------- READINGS
const text = (v: unknown): string => (v === null || v === undefined ? 'NULL' : Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

/** Every `gnl_` table (collection) of the store, full names, sorted. */
export async function tablesOf(raw: Engine): Promise<string[]> {
  if (raw.family === 'mongo') return (await raw.db.listCollections({}, { nameOnly: true }).toArray()).map((c: { name: unknown }) => String(c.name)).filter((n: string) => n.startsWith('gnl_')).sort();
  const q = raw.query;
  switch (raw.dialect.name) {
    case 'sqlite': return (await q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'gnl\\_%' ESCAPE '\\' ORDER BY name`)).rows.map((r) => text(r.name));
    case 'postgres': return (await q(`SELECT tablename AS t FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'gnl\\_%' ORDER BY tablename`)).rows.map((r) => text(r.t));
    default: return (await q(`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'gnl\\_%' ORDER BY TABLE_NAME`)).rows.map((r) => text(r.t)).sort();
  }
}

/** One entry of a schema reading: the table it belongs to and its definition as the engine reports it. */
export interface SchemaEntry { readonly table: string; readonly def: string }
export type SchemaReading = Map<string, SchemaEntry>;

/**
 * The store's schema as its engine reports it, by a key naming the object:
 *  - SQLite: every object of sqlite_master (`table gnl_x`, `index gnl_x_y`) and its stored `sql`;
 *  - Postgres: every table; every constraint of a `gnl_` table (pg_get_constraintdef, its type, `convalidated`); every
 *    index (pg_indexes.indexdef); every column (type, nullability, default, collation, generation); any relation named
 *    `gnl_format2_%` in ANY schema of the database (a reference table left behind, a temporary one included);
 *  - MySQL/MariaDB: every table; every constraint (TABLE_CONSTRAINTS; MySQL's ENFORCED); every CHECK (CHECK_CONSTRAINTS,
 *    MariaDB's by table, its automatic JSON_VALID ones included); every index column; every column;
 *  - MongoDB: every collection's validator, validation level and action (read with the server's own number types, as
 *    canonical extended JSON) and its indexes.
 */
export async function readSchema(o: OpenStoreOptions): Promise<SchemaReading> {
  const raw = await openEngine(o);
  try { return await readSchemaRaw(raw); } finally { await raw.close(); }
}

export async function readSchemaRaw(raw: Engine): Promise<SchemaReading> {
  const out: SchemaReading = new Map();
  const put = (key: string, table: string, def: string) => { out.set(key, { table, def }); };
  if (raw.family === 'mongo') {
    const { EJSON } = bson().BSON;
    for (const name of await tablesOf(raw)) {
      // The command, not the helper: its options keep Int32, Double and Long as such (the helper promotes them to numbers).
      const r = await raw.db.command({ listCollections: 1, filter: { name } }, { promoteValues: false, promoteLongs: false } as never);
      const info = (r as { cursor: { firstBatch: Array<{ options?: Record<string, unknown> }> } }).cursor.firstBatch[0]!;
      const opt = info.options ?? {};
      put(`validator ${name}`, name, EJSON.stringify(opt.validator ?? null, { relaxed: false }));
      put(`validationLevel ${name}`, name, String(opt.validationLevel));
      put(`validationAction ${name}`, name, String(opt.validationAction));
      for (const ix of await raw.db.collection(name).listIndexes().toArray()) {
        const { ns: _ns, ...rest } = ix as Record<string, unknown>;
        put(`index ${name}.${String(rest.name)}`, name, EJSON.stringify(rest, { relaxed: false }));
      }
    }
    return out;
  }
  const q = raw.query;
  const d = raw.dialect.name;
  if (d === 'sqlite') {
    for (const r of (await q(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_stat%' ESCAPE '\\' ORDER BY type, name`)).rows) {
      put(`${text(r.type)} ${text(r.name)}`, text(r.tbl_name), text(r.sql));
    }
    return out;
  }
  for (const t of await tablesOf(raw)) put(`table ${t}`, t, 'present');
  if (d === 'postgres') {
    for (const r of (await q(`SELECT c.relname AS t, con.conname AS n, con.contype AS k, pg_get_constraintdef(con.oid) AS d, con.convalidated AS v
      FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
      WHERE ns.nspname = current_schema() AND c.relname LIKE 'gnl\\_%' ORDER BY 1, 2`)).rows) {
      put(`constraint ${text(r.t)}.${text(r.n)}`, text(r.t), `${text(r.k)} ${text(r.d)} validated=${r.v === true || r.v === 't'}`);
    }
    for (const r of (await q(`SELECT tablename AS t, indexname AS n, indexdef AS d FROM pg_indexes WHERE schemaname = current_schema() AND tablename LIKE 'gnl\\_%' ORDER BY 1, 2`)).rows) {
      put(`index ${text(r.t)}.${text(r.n)}`, text(r.t), text(r.d));
    }
    for (const r of (await q(`SELECT table_name AS t, column_name AS c, ordinal_position AS p, data_type AS ty, is_nullable AS nl, column_default AS df, collation_name AS co, is_generated AS g, generation_expression AS ge
      FROM information_schema.columns WHERE table_schema = current_schema() AND table_name LIKE 'gnl\\_%' ORDER BY 1, 3`)).rows) {
      put(`column ${text(r.t)}.${text(r.c)}`, text(r.t), [r.p, r.ty, r.nl, r.df, r.co, r.g, r.ge].map(text).join(' | '));
    }
    for (const r of (await q(`SELECT c.relname AS n, c.relkind AS k FROM pg_class c WHERE c.relname LIKE 'gnl\\_format2\\_%' ORDER BY 1`)).rows) {
      put(`stray ${text(r.n)}`, text(r.n), `relkind ${text(r.k)}`);
    }
    return out;
  }
  // MySQL, MariaDB
  const mysql = d === 'mysql';
  for (const r of (await q(`SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS n, CONSTRAINT_TYPE AS k${mysql ? ', ENFORCED AS e' : ''} FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'gnl\\_%'`)).rows) {
    put(`constraint ${text(r.t)}.${text(r.n)}`, text(r.t), `${text(r.k)}${mysql ? ` enforced=${text(r.e)}` : ''}`);
  }
  const checks = mysql
    ? await q(`SELECT tc.TABLE_NAME AS t, cc.CONSTRAINT_NAME AS n, cc.CHECK_CLAUSE AS c FROM information_schema.CHECK_CONSTRAINTS cc
        JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME AND tc.CONSTRAINT_TYPE = 'CHECK'
        WHERE cc.CONSTRAINT_SCHEMA = DATABASE()`)
    : await q(`SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS n, CHECK_CLAUSE AS c FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()`);
  for (const r of checks.rows) put(`check ${text(r.t)}.${text(r.n)}`, text(r.t), text(r.c));
  for (const r of (await q(`SELECT TABLE_NAME AS t, INDEX_NAME AS n, SEQ_IN_INDEX AS s, COLUMN_NAME AS c, NON_UNIQUE AS u FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'gnl\\_%'`)).rows) {
    put(`index ${text(r.t)}.${text(r.n)}.${text(r.s)}`, text(r.t), `${text(r.c)} non_unique=${text(r.u)}`);
  }
  for (const r of (await q(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, ORDINAL_POSITION AS p, COLUMN_TYPE AS ty, IS_NULLABLE AS nl, COLUMN_DEFAULT AS df, EXTRA AS x, GENERATION_EXPRESSION AS ge, COLLATION_NAME AS co
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'gnl\\_%'`)).rows) {
    put(`column ${text(r.t)}.${text(r.c)}`, text(r.t), [r.p, r.ty, r.nl, r.df, r.x, r.ge, r.co].map(text).join(' | '));
  }
  return out;
}

/**
 * Postgres before 17 drops `gnl_runs.status` and adds it again to bring the new expression (format-2-runs.ts `postgresStatus`),
 * so that one column moves to the end of the table: its ordinal position differs from a fresh store's by design (nothing in
 * `src/` reads `gnl_runs` by position: every SELECT and INSERT names its columns). Everything else of the column still compares.
 */
const isPostgresReading = (r: SchemaReading): boolean => [...r].some(([k, e]) => k.startsWith('constraint ') && /validated=(true|false)$/.test(e.def));
export function withoutStatusPosition(r: SchemaReading): SchemaReading {
  if (!isPostgresReading(r)) return r;
  return new Map([...r].map(([k, e]) => [k, k === 'column gnl_runs.status' ? { ...e, def: e.def.replace(/^\d+ \| /, '') } : e]));
}

/** Each difference of two readings as a line naming the object, then what each side holds. Empty when equal. */
export function schemaDiff(got: SchemaReading, want: SchemaReading, gotName = 'upgraded', wantName = 'fresh'): string[] {
  const lines: string[] = [];
  for (const [k, g] of [...got].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const w = want.get(k);
    if (!w) lines.push(`${k}: only in the ${gotName} store: ${g.def}`);
    else if (w.def !== g.def) lines.push(`${k}: differs\n    ${gotName}: ${g.def}\n    ${wantName}: ${w.def}`);
  }
  for (const [k, w] of want) if (!got.has(k)) lines.push(`${k}: missing from the ${gotName} store; ${wantName} has: ${w.def}`);
  return lines;
}

/** A reading restricted to the tables `keep` names (full names). */
export function only(r: SchemaReading, keep: (table: string) => boolean): SchemaReading {
  return new Map([...r].filter(([, e]) => keep(e.table)));
}

const plain = (v: unknown): unknown => {
  if (typeof v === 'bigint') return `big:${v}`;
  if (v instanceof Uint8Array) return `hex:${Buffer.from(v).toString('hex')}`;
  if (v instanceof Date) return `date:${v.toISOString()}`;
  return v;
};
function rowText(r: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.keys(r).sort().map((k) => [k, plain(r[k])])));
}

/**
 * Every row of every `gnl_` table except the format's own record (`store_facts`, `schema_migrations`), hashed per
 * table with its row count: SQLite with each row's rowid; MongoDB as canonical extended JSON (number types kept).
 */
/** The rows behind each hash `rowHashes` answered (`<table>=<hash:count>`), so a failure can print the documents that differ. */
export const rowTextsOfHash = new Map<string, string[]>();
export async function rowHashes(o: OpenStoreOptions): Promise<Record<string, string>> {
  const raw = await openEngine(o);
  try {
    const out: Record<string, string> = {};
    for (const t of await tablesOf(raw)) {
      if (t === 'gnl_store_facts' || t === 'gnl_schema_migrations') continue;
      let rows: string[];
      if (raw.family === 'mongo') {
        const { EJSON } = bson().BSON;
        const docs = await raw.db.collection(t).find({}, { promoteValues: false, promoteLongs: false } as never).sort({ _id: 1 }).toArray();
        // The documents the format-2 step itself UPSERTS (`gnl_org_run_counts`) get a fresh random `_id` in every run: what is compared is the
        // document without it, in a fixed order (org_id, status, shard). Every other table keeps its `_id`: a changed one is a rewritten document.
        const own = t === 'gnl_org_run_counts';
        rows = (own ? [...docs].sort((a: any, b: any) => `${a.org_id}|${a.status}|${a.shard}`.localeCompare(`${b.org_id}|${b.status}|${b.shard}`)) : docs)
          // An upsert writes the equality fields of its filter in no fixed order (`shard, status, org_id` beside `org_id, status, shard`): for these the KEYS are sorted too.
          .map((x: any) => EJSON.stringify(own ? (({ _id, ...rest }: any) => Object.fromEntries(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))(x) : x, { relaxed: false }));
      } else {
        const sql = raw.dialect.name === 'sqlite' ? `SELECT rowid AS gnl_rowid, * FROM "${t}"` : `SELECT * FROM ${raw.dialect.name === 'postgres' ? `"${t}"` : `\`${t}\``}`;
        rows = (await raw.query(sql)).rows.map((r) => rowText(r as Record<string, unknown>)).sort();
      }
      out[t] = `${createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16)}:${rows.length}`;
      rowTextsOfHash.set(`${t}=${out[t]}`, rows);
    }
    return out;
  } finally { await raw.close(); }
}

/** The recorded `schema_version` and, on MongoDB, the BSON type it is stored as. */
export async function readFormat(o: OpenStoreOptions): Promise<{ value: number | undefined; bsonType?: string }> {
  const raw = await openEngine(o);
  try {
    if (raw.family === 'mongo') {
      const d = await raw.db.collection('gnl_store_facts').findOne({ fact_key: 'schema_version' }, { promoteValues: false, promoteLongs: false } as never) as Record<string, unknown> | null;
      const v = d?.value_number as { _bsontype?: string; toNumber?: () => number; valueOf?: () => unknown } | undefined;
      if (!v) return { value: undefined };
      return { value: typeof v.toNumber === 'function' ? v.toNumber() : Number(v.valueOf?.()), bsonType: v._bsontype ?? typeof v };
    }
    const r = await raw.query(`SELECT value_number FROM ${raw.dialect.table('store_facts')} WHERE fact_key = $1`, ['schema_version']);
    return { value: r.rows[0] ? Number(raw.dialect.readInt(r.rows[0].value_number)) : undefined };
  } finally { await raw.close(); }
}

/** The state of a step's row in `schema_migrations`, or undefined. */
export async function stepState(o: OpenStoreOptions, step: string): Promise<string | undefined> {
  const raw = await openEngine(o);
  try {
    if (raw.family === 'mongo') {
      const d = await raw.db.collection('gnl_schema_migrations').findOne({ step });
      return d ? String(d.state) : undefined;
    }
    const r = await raw.query(`SELECT state FROM ${raw.dialect.table('schema_migrations')} WHERE step = $1`, [step]);
    return r.rows[0] ? raw.dialect.readText(r.rows[0].state) ?? undefined : undefined;
  } finally { await raw.close(); }
}

// ---------------------------------------------------------------- THE GENERATED (format-2) LISTS, for the I7 checks
/** Every quoted-value list of a CHECK of the generated SQL schema, on the tables given: table, column, constraint, values. */
export function generatedSqlLists(file: DdlFile, tables: readonly string[]): Array<{ table: string; column: string; constraint: string; values: string[] }> {
  const out: Array<{ table: string; column: string; constraint: string; values: string[] }> = [];
  for (const b of readSqlSchema(file).tables) {
    if (!tables.includes(b.table)) continue;
    const create = b.statements.find((s) => s.kind === 'table')!.sql;
    for (const line of create.split('\n')) {
      const m = /^  CONSTRAINT ["`]([a-z0-9_]+)["`] CHECK \((.*)\),?$/.exec(line);
      if (!m) continue;
      for (const l of m[2]!.matchAll(/(?:^|[\s(])["`]?([a-z_]+)["`]? IN \(((?:'[^']*'(?:, )?)+)\)/g)) {
        out.push({ table: b.table, column: l[1]!, constraint: m[1]!, values: [...l[2]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!) });
      }
    }
  }
  return out;
}

/** Every string `enum` of the generated MongoDB validators, on the collections given. */
export function generatedMongoLists(tables: readonly string[]): Array<{ table: string; column: string; values: string[] }> {
  const out: Array<{ table: string; column: string; values: string[] }> = [];
  for (const b of readMongoSchema()) {
    if (!tables.includes(b.table)) continue;
    const create = b.ops.find((o) => o.op === 'createCollection');
    if (!create || create.op !== 'createCollection') continue;
    for (const [column, p] of Object.entries(schemaOf(create.options).properties ?? {})) {
      const values = p.enum?.filter((v): v is string => typeof v === 'string');
      if (values?.length) out.push({ table: b.table, column, values });
    }
  }
  return out;
}

/** The constraint a check violation names, on any SQL engine (Postgres, MySQL, MariaDB, SQLite messages). */
export function violatedConstraint(e: unknown): string | undefined {
  const x = e as { constraint?: string; message?: string };
  if (typeof x?.constraint === 'string') return x.constraint;
  return /(?:check constraint "|Check constraint '|CONSTRAINT `|CHECK constraint failed: )([a-z0-9_]+)/i.exec(String(x?.message ?? e))?.[1];
}

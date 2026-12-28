// THE TABLES A 0.18 PROCESS MAKES, for the tests of store/upgrade/stray.ts and recreated.ts, on any engine: 0.18.0's own
// statements, READ FROM THE PUBLISHED PACKAGE's dist (legacy-018.ts), never copied here, so a table is 0.18's to the letter
// (its columns, its key, its secondary indexes). No 0.18 class is loaded and no 0.18 driver is needed: the statements are
// sent on the store layer's own raw connection. Beside them: a row of each such table as 0.18's writers write it, the
// readings of a table's rows, and the open of a bundled class (the 0.18 refusal first, then the store).
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
// The package's own entry first: its modules refer to each other in a cycle, and a load that begins at bundled-store.js meets it.
import '../../../src/index.js';
import type { Engine, Store } from '../../../src/store/port.js';
import type { OpenStoreOptions } from '../../../src/store/open.js';
import { openedStore, serverStore } from '../../../src/bundled-store.js';
import { legacy018Root } from '../../legacy-018.js';

/** The tables a 0.18 boot makes in a store of this version that does not hold their package. */
export const STRAYS = ['gnl_messages', 'gnl_message_batches', 'gnl_observations', 'gnl_vectors', 'gnl_working_memory', 'gnl_cache'] as const;
/** The clashing names every store of this version holds. */
export const CORE = ['gnl_runs', 'gnl_threads', 'gnl_counters'] as const;
export type Name018 = (typeof STRAYS)[number] | (typeof CORE)[number];

const source = (file: string): string => readFileSync(join(legacy018Root(), 'node_modules', '@gnldev', 'durable', 'dist', file), 'utf8');
const names = (sql: string, table: string): boolean => new RegExp(`^(?:CREATE TABLE IF NOT EXISTS|ALTER TABLE) ${table}\\b|^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS \\w+ ON ${table}\\b`).test(sql);

/** 0.18.0's statements for these tables on a SQL engine, in the order its boot runs them (tables, columns added, indexes). */
export function ddl018(engine: 'sqlite' | 'postgres' | 'mysql' | 'mariadb', tables: readonly string[]): string[] {
  let all: string[];
  if (engine === 'sqlite') {
    const s = source('sqlite-storage.js');
    const doc = /VECTOR_DOC_SQL = `([^`]*)`/.exec(s)?.[1]?.replace('${VECTOR_DOCUMENT_KEY}', /VECTOR_DOCUMENT_KEY = '([^']+)'/.exec(source('storage.js'))?.[1] ?? '${?}');
    if (!doc) throw new Error('0.18.0 sqlite-storage.js: VECTOR_DOC_SQL was not found');
    all = [...s.matchAll(/^CREATE (?:TABLE|INDEX) IF NOT EXISTS [\s\S]*?;/gm)].map((m) => m[0].replace(/;$/, '').replace('${VECTOR_DOC_SQL}', doc));
  } else {
    all = [...source(engine === 'postgres' ? 'postgres-storage.js' : 'mysql-storage.js').matchAll(/^    `((?:CREATE (?:TABLE|INDEX)|ALTER TABLE) (?:\\`|[^`])*)`,?$/gm)].map((m) => m[1]!.replace(/\\`/g, '`'));
  }
  const out: string[] = [];
  for (const t of tables) {
    const own = all.filter((x) => names(x, t)).map((x) => (/\$\{openRunPredicate\(\)\}/.test(x) ? x.replace(/\$\{openRunPredicate\(\)\}/, "status <> 'completed'") : x));
    if (!own.some((x) => x.startsWith('CREATE TABLE'))) throw new Error(`0.18.0 (${engine}): no CREATE TABLE of ${t} was found`);
    const left = own.find((x) => x.includes('${'));
    if (left) throw new Error(`0.18.0 (${engine}): a statement of ${t} is not whole: ${left}`);
    // MySQL has no CREATE INDEX IF NOT EXISTS: 0.18 strips it too, after asking the catalog.
    out.push(...own.map((x) => (engine === 'mysql' || engine === 'mariadb' ? x.replace(/^(CREATE INDEX) IF NOT EXISTS/, '$1') : x)));
  }
  return out;
}

interface Index018 { coll: string; name: string; key: Record<string, number>; unique?: boolean; partialFilterExpression?: object }
/** 0.18.0's MongoDB indexes of these collections. */
export function indexes018(tables: readonly string[]): Index018[] {
  const m = /^const INDEXES = (\[[\s\S]*?^\]);/m.exec(source('mongo-storage.js'));
  if (!m) throw new Error('0.18.0 mongo-storage.js: INDEXES was not found');
  return JSON.parse(JSON.stringify(runInNewContext(`(${m[1]})`))).filter((x: Index018) => tables.includes(x.coll));
}

/** These tables made as a 0.18 boot makes them (empty): one that is there is left alone, as 0.18 leaves it. */
export async function make018(raw: Engine, tables: readonly string[]): Promise<void> {
  if (raw.family === 'mongo') {
    for (const t of tables) await raw.db.createCollection(t).catch((e: { code?: number }) => { if (e.code !== 48) throw e; });
    for (const i of indexes018(tables)) await raw.db.collection(i.coll).createIndex(i.key, { name: i.name, ...(i.unique ? { unique: true } : {}) });
    return;
  }
  for (const sql of ddl018(raw.dialect.name, tables)) await raw.query(sql);
}

/** A value that shows a lossy copy: letters of two and four bytes, trailing spaces, quotes, a backslash, a line end. */
export const ODD = 'ş𝄞 "q" \\ \'x\'\n  ';

/** One row (document) of a 0.18 table, as 0.18's own writers write it, `k` in its key and its text. */
function row018(table: string, k: string): { sql: Record<string, unknown>; mongo: Record<string, unknown> } {
  const text = JSON.stringify({ json: `${k} ${ODD}` });
  switch (table) {
    case 'gnl_cache': return { sql: { key: k, value: text, expires_at: null }, mongo: { _id: k, v: text, expires_at: null } };
    case 'gnl_working_memory': return { sql: { scope_id: k, data: text, updated_at: 1_700_000_000_123 }, mongo: { _id: k, data: text, updated_at: 1_700_000_000_123 } };
    case 'gnl_messages': { const m = { thread_id: k, seq: 0, role: 'user', text: `${k} ${ODD}`, embedding: null, metadata: null, ts: 1_700_000_000_123, message: text }; return { sql: m, mongo: m }; }
    case 'gnl_message_batches': { const m = { thread_id: k, batch_key: 'b', seq_from: 0, seq_to: 0, ts: 1_700_000_000_123 }; return { sql: m, mongo: m }; }
    case 'gnl_observations': return { sql: { thread_id: k, obs: text }, mongo: { _id: k, obs: text } };
    case 'gnl_vectors': { const m = { text: `${k} ${ODD}`, embedding: '[1,2]', metadata: text, namespace: null, owner: null, shared: null, created_at: 1_700_000_000_123 }; return { sql: { id: k, ...m }, mongo: { _id: k, ...m, embedding: [1, 2] } }; }
    case 'gnl_runs': { const m = { model_steps: 1, tool_calls: 0, suspended_count: 0, outcome: null, status: 'completed', created_at: 1_700_000_000_123, updated_at: 1_700_000_000_123 }; return { sql: { run_id: k, ...m }, mongo: { _id: k, ...m } }; }
    case 'gnl_threads': { const m = { resource_id: 'r', title: ODD, parent_thread_id: null, metadata: null, created_at: 1_700_000_000_123, updated_at: 1_700_000_000_123, deleted_at: null }; return { sql: { id: k, ...m }, mongo: { _id: k, ...m } }; }
    case 'gnl_counters': return { sql: { key: k, field: 'n', value: 1.5 }, mongo: { _id: { k, f: 'n' }, k, n: 1.5 } };
    default: throw new Error(`no 0.18 row for ${table}`);
  }
}

/** 0.18's write of one row into its table, first time or again (its own upsert). Rejects as the server refuses it. */
export async function write018Row(raw: Engine, table: string, k: string): Promise<void> {
  const r = row018(table, k);
  if (raw.family === 'mongo') {
    const { _id, ...rest } = r.mongo;
    if (_id === undefined) await raw.db.collection(table).insertOne(rest as never);
    else await raw.db.collection(table).updateOne({ _id } as never, { $set: rest }, { upsert: true });
    return;
  }
  const { sql, params } = insert018(raw.dialect.name, table, k);
  await raw.query(sql, params);
}

/** 0.18's upsert of a row as a statement (`$n` parameters). */
export function insert018(engine: string, table: string, k: string): { sql: string; params: unknown[] } {
  const mysql = engine === 'mysql' || engine === 'mariadb';
  const id = (n: string) => (mysql ? `\`${n}\`` : `"${n}"`);
  const cols = Object.entries(row018(table, k).sql);
  const key: Record<string, string[]> = { gnl_messages: ['thread_id', 'seq'], gnl_message_batches: ['thread_id', 'batch_key'], gnl_counters: ['key', 'field'] };
  const keys = key[table] ?? [cols[0]![0]];
  const set = cols.map(([c]) => c).filter((c) => !keys.includes(c));
  return {
    sql: `INSERT INTO ${id(table)} (${cols.map(([c]) => id(c)).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) `
      + (mysql ? `ON DUPLICATE KEY UPDATE ${set.map((c) => `${id(c)} = VALUES(${id(c)})`).join(', ')}` : `ON CONFLICT (${keys.map(id).join(', ')}) DO UPDATE SET ${set.map((c) => `${id(c)} = EXCLUDED.${id(c)}`).join(', ')}`),
    params: cols.map(([, v]) => v),
  };
}

/** Every row of a table as canonical text, sorted: MongoDB with its number types, SQL with a buffer as hex. */
export async function rowTexts(raw: Engine, table: string): Promise<string[]> {
  if (raw.family === 'mongo') {
    const { EJSON } = (createRequire(import.meta.url)('mongodb') as { BSON: { EJSON: { stringify(v: unknown, o: { relaxed: boolean }): string } } }).BSON;
    return (await raw.db.collection(table).find({}, { promoteValues: false, promoteLongs: false } as never).toArray()).map((d: unknown) => EJSON.stringify(d, { relaxed: false })).sort();
  }
  const r = await raw.query(`SELECT * FROM ${raw.dialect.id(table)}`);
  return r.rows.map((x) => JSON.stringify(Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([c, v]) => [c, typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? `hex:${Buffer.from(v).toString('hex')}` : v])))).sort();
}

/** Whether a row of `rowTexts` is the one `write018Row(…, table, k)` writes: its key, and its text whole. */
export function holds018(texts: readonly string[], table: string, k: string): boolean {
  const want = row018(table, k);
  return texts.some((t) => {
    const x = JSON.parse(t) as Record<string, unknown>;
    const plain = (v: unknown): unknown => (typeof v === 'string' && v.startsWith('hex:') ? Buffer.from(v.slice(4), 'hex').toString('utf8') : v);
    const [key, text] = table === 'gnl_cache' ? ['key', 'value'] : table === 'gnl_working_memory' ? ['scope_id', 'data'] : (() => { throw new Error(`holds018: ${table}`); })();
    const [mkey, mtext] = table === 'gnl_cache' ? ['_id', 'v'] : ['_id', 'data'];
    return (plain(x[key]) === want.sql[key] && plain(x[text]) === want.sql[text]) || (x[mkey] === want.mongo[mkey] && x[mtext] === want.mongo[mtext]);
  });
}

const LABEL: Record<OpenStoreOptions['kind'], string> = { sqlite: 'SQLite', postgres: 'Postgres', mysql: 'MySQL', mariadb: 'MySQL', mongodb: 'MongoDB' };
/** A bundled class's open (bundled-store.ts `serverStore`): the 0.18 refusal, then the store. */
export async function openBundled(o: OpenStoreOptions): Promise<Store> {
  return openedStore(serverStore(o, LABEL[o.kind]));
}

// THE LEGACY READER (plan A15, PL131c; design R0 PER ENGINE): the upgrade reads each 0.18 table WHOLE, in
// primary-key order, by pages, with a keyset on the key — the only access path a renamed SQLite table still has
// (it lost its secondary indexes at the rename; the key's `sqlite_autoindex_*` moved with it). No other read of
// a legacy table is made, on any engine. A row comes back in ONE shape per table on every engine: the SQL
// column names of today's DDL (`postgres-storage.ts:220-349`), MongoDB's fields mapped to them
// (`mongo-storage.ts:315-329` FIELD), text as text (MySQL's VARBINARY decoded as UTF-8), numbers as numbers.
import { deserialize } from '../../serialize.js';
import { parseOrganizationKey } from '../../organization.js';
import type { Engine } from '../port.js';
import type { SqlEngine } from '../sql-dialect/dialect.js';
import { legacyName } from './names.js';

/** A 0.18 table the upgrade reads, by its name in the store now (a clashing one by its legacy name). */
export type LegacyTable = 'run_journal' | 'meta' | 'runs' | 'threads' | 'working_memory' | 'counters' | 'messages' | 'message_batches' | 'observations' | 'vectors' | 'cache'
  | 'work_log' | 'work_kv' | 'work_ready';

interface TableSpec {
  /** The name in the store (legacy for a renamed one). */
  readonly name: string;
  /** Its primary key's columns, in key order (the keyset). */
  readonly key: readonly string[];
  /** The columns read, by today's SQL names. */
  readonly columns: readonly string[];
  /** MongoDB: the document's field of each column (`_id.f` for a part of a compound `_id`). */
  readonly mongo: Readonly<Record<string, string>>;
}

export const LEGACY_TABLES: Readonly<Record<LegacyTable, TableSpec>> = {
  run_journal: {
    name: 'gnl_run_journal', key: ['key'], columns: ['key', 'run_id', 'value', 'created_at', 'ord'],
    mongo: { key: '_id', run_id: 'run', value: 'v', created_at: 'ts', ord: 'ord' },
  },
  meta: { name: 'gnl_meta', key: ['k'], columns: ['k', 'v'], mongo: { k: '_id', v: 'v' } },
  runs: {
    name: legacyName('gnl_runs'), key: ['run_id'], columns: ['run_id', 'outcome', 'suspended_count', 'created_at', 'updated_at'],
    mongo: { run_id: '_id', outcome: 'outcome', suspended_count: 'suspended_count', created_at: 'created_at', updated_at: 'updated_at' },
  },
  threads: {
    name: legacyName('gnl_threads'), key: ['id'], columns: ['id', 'resource_id', 'title', 'parent_thread_id', 'metadata', 'created_at', 'updated_at', 'deleted_at'],
    mongo: { id: '_id', resource_id: 'resource_id', title: 'title', parent_thread_id: 'parent_thread_id', metadata: 'metadata', created_at: 'created_at', updated_at: 'updated_at', deleted_at: 'deleted_at' },
  },
  // MongoDB: a message's and a batch's `_id` is the driver's; the thread's rows are read by `thread_id` (its unique
  // index `gnl_messages_seq` / `gnl_message_batches_key` moves with the collection's rename), never by `_id` order.
  messages: {
    name: legacyName('gnl_messages'), key: ['thread_id', 'seq'], columns: ['thread_id', 'seq', 'role', 'text', 'embedding', 'metadata', 'ts', 'message'],
    mongo: { thread_id: 'thread_id', seq: 'seq', role: 'role', text: 'text', embedding: 'embedding', metadata: 'metadata', ts: 'ts', message: 'message' },
  },
  message_batches: {
    name: legacyName('gnl_message_batches'), key: ['thread_id', 'batch_key'], columns: ['thread_id', 'batch_key', 'seq_from', 'seq_to', 'ts'],
    mongo: { thread_id: 'thread_id', batch_key: 'batch_key', seq_from: 'seq_from', seq_to: 'seq_to', ts: 'ts' },
  },
  observations: { name: legacyName('gnl_observations'), key: ['thread_id'], columns: ['thread_id', 'obs'], mongo: { thread_id: '_id', obs: 'obs' } },
  vectors: {
    name: legacyName('gnl_vectors'), key: ['id'], columns: ['id', 'text', 'embedding', 'metadata', 'namespace', 'owner', 'shared', 'created_at'],
    mongo: { id: '_id', text: 'text', embedding: 'embedding', metadata: 'metadata', namespace: 'namespace', owner: 'owner', shared: 'shared', created_at: 'created_at' },
  },
  cache: { name: legacyName('gnl_cache'), key: ['key'], columns: ['key', 'value', 'expires_at'], mongo: { key: '_id', value: 'v', expires_at: 'expires_at' } },
  working_memory: {
    name: legacyName('gnl_working_memory'), key: ['scope_id'], columns: ['scope_id', 'data', 'updated_at'],
    mongo: { scope_id: '_id', data: 'data', updated_at: 'updated_at' },
  },
  // THE WORK STORE (the queue's and the events' logs and markers, `sqlite-storage.ts:885-893`): not clashing, read
  // under their own names. MongoDB: a log record's `_id` is the driver's; a namespace's rows are read by `ns` (its
  // unique index `gnl_work_log_id`), never by `_id` order; a marker's `_id` is its key, its value `v`.
  work_log: {
    name: 'gnl_work_log', key: ['ns', 'id'], columns: ['ns', 'id', 'payload', 'ts', 'seq'],
    mongo: { ns: 'ns', id: 'id', payload: 'payload', ts: 'ts', seq: 'seq' },
  },
  work_kv: { name: 'gnl_work_kv', key: ['key'], columns: ['key', 'value'], mongo: { key: '_id', value: 'v' } },
  work_ready: {
    name: 'gnl_work_ready', key: ['rset', 'id'], columns: ['rset', 'id', 'ns', 'kind', 'not_before', 'rnk'],
    mongo: { rset: 'set', id: 'id', ns: 'ns', kind: 'kind', not_before: 'nb', rnk: 'rnk' },
  },
  counters: {
    name: legacyName('gnl_counters'), key: ['key', 'field'], columns: ['key', 'field', 'value'],
    // `k` is set with the `_id` on every write and has its own index (`mongo-storage.ts:295, 829`): the key's range reads it.
    mongo: { key: 'k', field: '_id.f', value: 'n' },
  },
};

export type LegacyRow = Record<string, string | number | null>;

/** The reader's page size: a page is one statement, and a step's transaction covers at most one page. */
export const LEGACY_PAGE = 500;

const plain = (v: unknown): string | number | null => {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('utf8');
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' || typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 1 : 0; // MongoDB's `shared: true`, SQL's INTEGER 1
  if (Array.isArray(v)) return JSON.stringify(v); // MongoDB's embedding array, SQL's JSON text
  if (v instanceof Date) return v.getTime();
  if (typeof (v as { toNumber?: unknown }).toNumber === 'function') return (v as { toNumber(): number }).toNumber(); // a BSON Long or Double
  return String(v);
};

/** The SQL statement of one page of a legacy table, after `after` (the last row's key, or none). Exported for the query-plan test. */
export function legacyPageSql(engine: SqlEngine, table: LegacyTable, after: readonly unknown[] | undefined, limit = LEGACY_PAGE): { sql: string; params: unknown[] } {
  const d = engine.dialect;
  const s = LEGACY_TABLES[table];
  const cols = s.columns.map((c) => d.id(c)).join(', ');
  const key = s.key.map((c) => d.id(c));
  const order = key.join(', ');
  const where = after === undefined ? '' : key.length === 1 ? `WHERE ${key[0]} > $1` : `WHERE (${order}) > (${key.map((_, i) => `$${i + 1}`).join(', ')})`;
  return { sql: `SELECT ${cols} FROM ${d.id(s.name)} ${where} ORDER BY ${order} LIMIT ${Math.max(1, Math.floor(limit))}`, params: after === undefined ? [] : [...after] };
}

/** Whether the legacy table is there (a 0.18 store without the queue's or memory's tables has fewer). */
export async function legacyTableExists(engine: Engine, table: LegacyTable): Promise<boolean> {
  const name = LEGACY_TABLES[table].name;
  if (engine.family === 'mongo') return (await engine.db.listCollections({ name }).toArray()).length > 0;
  const d = engine.dialect;
  if (d.name === 'sqlite') return (await engine.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [name])).rows.length > 0;
  const schema = d.name === 'postgres' ? 'current_schema()' : 'DATABASE()';
  return (await engine.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${schema} AND table_name = $1`, [name])).rows.length > 0;
}

const fieldOf = (doc: Record<string, unknown>, path: string): unknown => path.split('.').reduce<unknown>((o, p) => (o === null || o === undefined ? undefined : (o as Record<string, unknown>)[p]), doc);

/** One page of a legacy table in key order after `after`; `next` is the key to pass for the page after it. */
export async function readLegacyPage(engine: Engine, table: LegacyTable, after: readonly unknown[] | undefined, limit = LEGACY_PAGE): Promise<{ rows: LegacyRow[]; next: unknown[] | undefined }> {
  const s = LEGACY_TABLES[table];
  if (engine.family === 'mongo') {
    // By `_id` only: the collection's own key (a compound `_id` compares as a whole, in the order it sorts).
    const docs: Array<Record<string, unknown>> = await engine.db.collection(s.name)
      .find(after === undefined ? {} : { _id: { $gt: after[0] } }).sort({ _id: 1 }).limit(limit).toArray();
    const rows = docs.map((doc) => Object.fromEntries(s.columns.map((c) => [c, plain(fieldOf(doc, s.mongo[c]!))])) as LegacyRow);
    return { rows, next: docs.length === limit ? [docs[docs.length - 1]!._id] : undefined };
  }
  const { sql, params } = legacyPageSql(engine, table, after, limit);
  const r = await engine.query(sql, params);
  const rows = r.rows.map((row) => Object.fromEntries(s.columns.map((c) => [c, plain(row[c])])) as LegacyRow);
  const last = r.rows[r.rows.length - 1];
  // The raw key values (not decoded): MySQL compares VARBINARY bytes with the bytes bound back.
  return { rows, next: r.rows.length === limit && last ? s.key.map((c) => last[c]) : undefined };
}

/** Every row of a legacy table, page by page, in key order. */
export async function* legacyRows(engine: Engine, table: LegacyTable, limit = LEGACY_PAGE): AsyncGenerator<LegacyRow> {
  if (!(await legacyTableExists(engine, table))) return;
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, table, after, limit);
    for (const r of page.rows) yield r;
    after = page.next;
  } while (after !== undefined);
}

/** A journal row's value as today's store wrote it (superjson text), or undefined when it cannot be read. */
export function journalValue(row: LegacyRow): unknown {
  const text = row.value;
  if (typeof text !== 'string') return undefined;
  try { return deserialize(text); } catch { return undefined; }
}

/**
 * Every row of a legacy table whose FIRST key column starts with `prefix`, in key order: a range on the primary key
 * (`>= prefix AND < upper`), which it serves on every engine (Postgres compares in "C", byte order, as today's
 * prefix reads do, `postgres-storage.ts:770-774`). `exact` reads the one value instead of a range.
 */
export async function readLegacyRange(engine: Engine, table: LegacyTable, prefix: string, exact = false): Promise<LegacyRow[]> {
  if (prefix === '') throw new TypeError('@gnldev/durable: an empty prefix names the whole table');
  const s = LEGACY_TABLES[table];
  const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  if (engine.family === 'mongo') {
    const first = s.mongo[s.key[0]!]!;
    const filter = exact ? { [first]: prefix } : { [first]: { $gte: prefix, $lt: upper } };
    const docs: Array<Record<string, unknown>> = await engine.db.collection(s.name).find(filter).sort({ _id: 1 }).toArray();
    return docs.map((doc) => Object.fromEntries(s.columns.map((c) => [c, plain(fieldOf(doc, s.mongo[c]!))])) as LegacyRow);
  }
  const d = engine.dialect;
  const col = d.id(s.key[0]!);
  const cmp = d.name === 'postgres' ? `${col} COLLATE "C"` : col;
  const where = exact ? `${col} = $1` : `${cmp} >= $1 AND ${cmp} < $2`;
  const r = await engine.query(`SELECT ${s.columns.map((c) => d.id(c)).join(', ')} FROM ${d.id(s.name)} WHERE ${where} ORDER BY ${s.key.map((c) => d.id(c)).join(', ')}`, exact ? [prefix] : [prefix, upper]);
  return r.rows.map((row) => Object.fromEntries(s.columns.map((c) => [c, plain(row[c])])) as LegacyRow);
}

/**
 * The smallest value of a legacy table's FIRST key column in `[from, below)`, or undefined: one skip over the primary
 * key (the same range and collation as `readLegacyRange`), for a scan that jumps from one key family to the next.
 */
export async function legacyKeyIn(engine: Engine, table: LegacyTable, from: string, below: string): Promise<string | undefined> {
  const s = LEGACY_TABLES[table];
  const first = s.key[0]!;
  if (engine.family === 'mongo') {
    const [doc] = await engine.db.collection(s.name).find({ [s.mongo[first]!]: { $gte: from, $lt: below } }).sort({ _id: 1 }).limit(1).toArray();
    return doc ? String(plain(fieldOf(doc, s.mongo[first]!))) : undefined;
  }
  const d = engine.dialect;
  const col = d.id(first);
  const cmp = d.name === 'postgres' ? `${col} COLLATE "C"` : col;
  const r = await engine.query(`SELECT ${col} FROM ${d.id(s.name)} WHERE ${cmp} >= $1 AND ${cmp} < $2 ORDER BY ${col} LIMIT 1`, [from, below]);
  return r.rows[0] ? String(plain(r.rows[0][first])) : undefined;
}

/**
 * The journal's scopes: the root (`''`), then each organization whose keys (`org:<o>:…`) it holds, in key order. Found
 * by a skip over the journal's primary key, one `legacyKeyIn` per organization (and per root key that only looks like
 * one), never a walk of its rows.
 */
export async function legacyJournalScopes(engine: Engine): Promise<string[]> {
  const scopes = [''];
  if (!(await legacyTableExists(engine, 'run_journal'))) return scopes;
  for (let from = 'org:'; ;) {
    const k = await legacyKeyIn(engine, 'run_journal', from, 'org;');
    if (k === undefined) return scopes;
    const p = parseOrganizationKey(k);
    if (!p) { from = `${k}\u0000`; continue; }
    scopes.push(p.orgId);
    from = `org:${p.orgId};`;
  }
}

/**
 * Each distinct value of a legacy table's FIRST key column, in key order: SQL by a skip over the primary key (one
 * `> last ORDER BY … LIMIT 1` per value, served by the key's own index); MongoDB by `distinct` on its field (sorted
 * here in code-unit order, the order `_id` compares strings in).
 */
export async function* legacyFirstKeys(engine: Engine, table: LegacyTable): AsyncGenerator<string> {
  if (!(await legacyTableExists(engine, table))) return;
  const s = LEGACY_TABLES[table];
  const first = s.key[0]!;
  if (engine.family === 'mongo') {
    const vals = (await engine.db.collection(s.name).distinct(s.mongo[first]!)).map((v: unknown) => String(plain(v)));
    vals.sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0));
    for (const v of vals) yield v;
    return;
  }
  const d = engine.dialect;
  const col = d.id(first);
  let last: unknown;
  for (;;) {
    const r = await engine.query(`SELECT ${col} FROM ${d.id(s.name)}${last === undefined ? '' : ` WHERE ${col} > $1`} ORDER BY ${col} LIMIT 1`, last === undefined ? [] : [last]);
    const row = r.rows[0];
    if (!row) return;
    last = row[first];
    yield String(plain(last));
  }
}

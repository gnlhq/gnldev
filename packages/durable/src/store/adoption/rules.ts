// The adoption's rules, the same on every store (design §7e "Adopting the root's rows into an organization"; PL27,
// AD5–AD8, AD10): which tables the root's rows move out of, by which rule, in which order, and what a twin means. The
// table shapes (key, columns) are read from the checked-in schema; no column list is copied here.
//
// FIRST SLICE (B14b): the tables below. NOT moved by the store yet (left as today): `jobs` (AD4's new `seq`),
// `job_lanes`, `job_type_slots` (PL36), `batches`, `batch_items`, `triggers`, `trigger_fires`, `events` (AD3).
import { readSqlSchema } from '../schema/ddl.js';
import { ENGINE_META_KEYS, isPlatformKey } from '../../organization.js';
import { MARK_INTENT_LIFE_MS } from '../owners/types.js';

/** A table's shape: its short name, its key without `org_id`, and its columns. */
export interface TableShape { readonly table: string; readonly key: readonly string[]; readonly columns: readonly string[] }

/** What the adoption does with a root row whose key `:o` already holds (THE TWIN). */
export type TwinRule =
  /** The whole adoption is refused, naming the row (`AdoptionConflictError`); nothing is written. */
  | 'refuse'
  /** The organization's row stays and the root's is deleted (`subjects`, AD6; `cache`, content-addressed). */
  | 'keep-organization'
  /** The root row's counts are added into the organization's row, then the root row is deleted (the counters, PL77a). */
  | 'sum';

/** Where a moved row is counted in the result's `moved` (today's buckets, AD8). */
export type Bucket = 'runs' | 'memory' | 'vectors' | 'cache' | 'meta' | 'work';

/** One condition on the root rows a pass reads (every condition of a pass holds). */
export type Cond =
  | { readonly col: string; readonly eq: string }
  | { readonly col: string; readonly in: readonly string[] }
  | { readonly col: string; readonly notNull: true }
  | { readonly col: string; readonly notPrefix: string }
  /** None of these rows (by these columns, the values as the store read them). */
  | { readonly cols: readonly string[]; readonly notRows: ReadonlyArray<readonly unknown[]> }
  | { readonly col: string; readonly notIn: readonly string[] }
  /** NULL, or one of these values. */
  | { readonly col: string; readonly nullOrIn: readonly string[] }
  /** A time column younger than `ms` on the store's clock. */
  | { readonly col: string; readonly youngerThanMs: number };

/**
 * Work in progress at the root that refuses the adoption (`AdoptionBlockedError`), read in the adoption's transaction
 * before any write, and in the dry run: the first row found is named. `root` is the column that says the row is the
 * root scope's (`org_id`, or a slot's `lease_org_id`).
 */
export interface Blocker {
  readonly table: string;
  readonly root: 'org_id' | 'lease_org_id';
  /** The columns that name the row. */
  readonly name: readonly string[];
  readonly conds: readonly Cond[];
  readonly reason: string;
}

/**
 * NO DELETION MARK AT THE ROOT (§7e precondition 6, AD1): a person being erased, a live deletion intent, a thread being
 * deleted or built. Moved out from under it, the erasure or the deletion would not reach every row it started on; a
 * marked parent is work in flight. `allowUnregistered` does not skip it (nor does `allowInFlight`).
 */
export const MARK_BLOCKERS: readonly Blocker[] = [
  { table: 'subjects', root: 'org_id', name: ['subject_id'], conds: [{ col: 'state', eq: 'erasing' }],
    reason: 'a person is being erased at the root; let the erasure finish (eraseSubject again) first' },
  { table: 'mark_intents', root: 'org_id', name: ['subject_id', 'kind'], conds: [{ col: 'set_at', youngerThanMs: MARK_INTENT_LIFE_MS }],
    reason: 'a deletion is starting at the root (a live mark intent); let it finish first' },
  { table: 'threads', root: 'org_id', name: ['thread_id', 'state'], conds: [{ col: 'state', in: ['deleting', 'building'] }],
    reason: 'a thread is being deleted or built at the root; let that finish first' },
];

/**
 * B14b ruling (a), until the jobs' slice moves them: a job not in a final state, a batch item not ended, a job's lease
 * or slot stays at the root while its run would move, and a later take would birth the run again at the root (its calls
 * run twice). Refused instead; the jobs' slice lifts this for what it moves.
 */
export const WORK_BLOCKERS: readonly Blocker[] = [
  { table: 'jobs', root: 'org_id', name: ['owner_key', 'job_id', 'status'], conds: [{ col: 'status', notIn: ['done', 'failed', 'cancelled', 'moved'] }],
    reason: 'a job that is not finished stays at the root while its run would move; finish or cancel it first' },
  { table: 'batch_items', root: 'org_id', name: ['batch_id', 'item_key'], conds: [{ col: 'outcome', nullOrIn: ['suspended', 'in-doubt'] }],
    reason: 'a batch item that has not ended stays at the root while its run would move; let the batch finish first (one that is suspended or in doubt waits for a person: see `gnl pending`)' },
  { table: 'run_holds', root: 'org_id', name: ['run_id'], conds: [{ col: 'kind', eq: 'lease' }],
    reason: "a job's lease would move with its run while the job stays at the root; let the worker finish first" },
  { table: 'job_type_slots', root: 'lease_org_id', name: ['kind', 'slot_no', 'lease_run_id'], conds: [],
    reason: "a job's slot names a root lease the adoption would split from its job; let the worker finish first" },
];

/** One move: a table's root rows that meet `conds`, set to `org_id = :o`. */
export interface Pass {
  readonly shape: TableShape;
  readonly conds: readonly Cond[];
  readonly twin: TwinRule;
  readonly bucket: Bucket;
  /** The columns a `sum` pass adds (every column but `org_id`, the key and `sumSkip`). */
  readonly sums?: readonly string[];
  /**
   * `work-log`: the rows are work-log records, numbered AFTER the organization's last number of their namespace as they
   * move (its `work_record_seq` before the sum), so a reader's persisted cursor of the organization still reaches them.
   */
  readonly renumber?: 'work-log';
}

const shapes = new Map<string, TableShape>();

/** A table's shape, from the schema (the Postgres file; every file declares the same columns and keys). */
export function shapeOf(table: string): TableShape {
  const hit = shapes.get(table);
  if (hit) return hit;
  const block = readSqlSchema('postgres').tables.find((b) => b.table === table);
  const create = block?.statements.find((s) => s.kind === 'table')?.sql;
  if (!create) throw new Error(`@gnldev/durable: the schema has no table ${table}`);
  const columns: string[] = [];
  for (const line of create.split('\n')) {
    const m = /^\s*["`]([a-z0-9_]+)["`]\s/.exec(line);
    if (m) columns.push(m[1]!);
  }
  const pk = /PRIMARY KEY \(([^)]*)\)/.exec(create);
  if (!pk) throw new Error(`@gnldev/durable: the schema's ${table} has no primary key`);
  const key = pk[1]!.split(',').map((c) => c.trim().replace(/["`]/g, '')).filter((c) => c !== 'org_id');
  const s: TableShape = Object.freeze({ table, key: Object.freeze(key), columns: Object.freeze(columns) });
  shapes.set(table, s);
  return s;
}

/** The thread tables (bucket `memory`, but `vectors`), moved after `threads` is copied; `messages` holds the one foreign key. */
export const THREAD_CHILDREN: readonly string[] = ['messages', 'message_batches', 'observations', 'working_memory', 'vectors'];

/** A run's tables (§7e's first row): `runs` and its 18 child tables. */
export const RUN_TABLES: readonly string[] = [
  'runs', 'run_details', 'run_holds', 'run_taints', 'judge_slots', 'steps', 'step_late_reports', 'run_events', 'run_waits',
  'questions', 'call_denials', 'question_twins', 'tool_calls', 'tool_call_late_reports', 'call_claims', 'semantic_pairs',
  'request_totals', 'request_slots', 'run_changes',
];

/**
 * The tables whose key holds no parent's key (§7e "Collisions"): a twin of one of these is named in the refusal. A child
 * row's key holds its run's or thread's key, so it cannot meet a twin when its parent does not; its twin is read too,
 * and named only when no parent's twin was found (a store whose rows disagree with that rule is refused, never raw).
 */
export const NAMED_TWIN_TABLES: ReadonlySet<string> = new Set([
  'subjects', 'threads', 'working_memory', 'vectors', 'runs', 'tool_calls', 'call_claims', 'person_records', 'suggestions',
  'run_tombstones', 'batch_tombstones', 'cache', 'ext_records', 'org_usage', 'daily_stats', 'daily_scores', 'org_run_counts', 'counters',
  'work_records', 'work_ready_set', 'work_acks', 'work_record_seq',
]);

/** A person's records and the suggestions with their evidence. */
export const PERSON_TABLES: readonly string[] = ['person_records', 'suggestions', 'suggestion_evidence'];

/** The counters summed into the organization's rows (PL77a): every count column is added. */
export const SUMMED_TABLES: readonly string[] = ['org_usage', 'daily_stats', 'daily_scores', 'org_run_counts'];

/**
 * `ext_records` namespaces that MOVE (§7e, `ext_records` row): the organization's data. `meta` and `log:<ns>` move
 * row by row (below); `registry:*`, `studio:alert` and any namespace not listed here stay at the root (an allow list,
 * as today's `ADOPTABLE_RESERVED_PREFIXES`).
 */
export const MOVED_EXT_NAMESPACES: readonly string[] = [
  'studio:workflow', 'studio:agent', 'lab:scenario', 'lab:exp', 'optimizer:exp', 'evals:dataset', 'evals:experiment',
  'evals:memo', 'idem:conflict', 'lesson',
];

/** `counters` namespaces that move by sum; a `user` row whose `counter_key` is a platform key stays (PL76i). */
export const MOVED_COUNTER_NAMESPACES: readonly string[] = ['suggstats', 'user'];

/** A `meta` row of `ext_records` that stays at the root: the engine's own meta rows and a platform key (as today). */
export function metaStays(recordKey: string): boolean {
  return ENGINE_META_KEYS.includes(recordKey) || isPlatformKey(recordKey);
}

/** A `log:<ns>` namespace of `ext_records` stays at the root when `<ns>` is a platform key (as today's log namespace). */
export function logStays(namespace: string): boolean {
  return isPlatformKey(namespace.slice('log:'.length));
}

/** Where a table's moved rows are counted. */
export function bucketOf(table: string): Bucket {
  if (table === 'vectors') return 'vectors';
  if (table === 'cache') return 'cache';
  if (table.startsWith('work_')) return 'work';
  if (table === 'threads' || THREAD_CHILDREN.includes(table)) return 'memory';
  return 'runs';
}

/** The columns a `sum` pass adds: every column but `org_id`, the key, and the row's descriptive columns. */
export function sumColumns(shape: TableShape, descriptive: readonly string[] = []): string[] {
  return shape.columns.filter((c) => c !== 'org_id' && !shape.key.includes(c) && !descriptive.includes(c));
}

/** A twin's name in `AdoptionConflictError` (`<table>:<key parts>`, bytes as hex). */
export function twinName(table: string, parts: readonly unknown[]): string {
  const text = (p: unknown): string => {
    if (p instanceof Uint8Array) return Buffer.from(p).toString('hex');
    const b = p as { _bsontype?: string; buffer?: Uint8Array } | null;
    if (b && b._bsontype === 'Binary' && b.buffer) return Buffer.from(b.buffer).toString('hex');
    return String(p);
  };
  return `${table}:${parts.map(text).join(':')}`;
}

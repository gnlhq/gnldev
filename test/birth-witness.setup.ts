// THE BIRTH WITNESS — every test file of the repository runs with it (vitest.config.ts `setupFiles`).
//
// The rule it holds: a run's first record is its birth. Nothing writes a record under a run id that does
// not exist yet. A run EXISTS when the store has its `runs` row (design §9g.1 (2), "presence = the runs
// row"); the birth is the store's admission (`admission.admit`, `admission.birthIfMissing`), which writes
// that row. The exceptions are the design's own: the bookkeeping the grammar declares as saying nothing
// about a run (locks, leases, fires, taint copies, the `cfg` family), the rows of the registries that name a
// run before it is born (a queue job, a schedule fire, a batch item, a cross-run claim), and a run deleted
// under a live worker, whose fence lets that worker's late writes land (erasure-fence.ts).
//
// It watches the two places a record can be written, with the same judgement:
//   1. the journal's keys (`<runId>:<family>…`, run-id-grammar.ts) of the families not moved yet: every write
//      to an `InMemoryJournal` (also under `InMemoryStorage.runs`), judged against the `runs` row of the
//      store that journal carries;
//   2. the store's rows: every SQLite connection of the store layer gets TEMP triggers on each table that
//      names a run (`run_id`, or `owner_kind = 'run'` + `owner_id`), and a row naming a run with no `runs`
//      row is judged when its transaction commits (so a transaction that writes the `runs` row and its
//      children in any order is one birth).
//
// It does not know the entry points, so a writer added anywhere — in any package — that writes under an
// unborn id fails the test file that exercises it, naming the writer. A write a TEST makes directly (a fixture
// of rows without a run, a legacy journal) is the test's own setup and is not judged: the writer is the first
// frame outside the store, and a frame under `/test/` is a fixture. The store layer's own tests
// (`…/test/store/…`) call the store's operations directly, so the test is their writer: their rows are not
// judged.
import { afterAll, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { RUN_RECORD_FAMILIES, RESERVED_KEY_ROOTS, isBookkeepingRest } from '../packages/durable/src/run-id-grammar.js';

type Fam = { shape: 'leaf' | 'tree' };
const FAMILIES = RUN_RECORD_FAMILIES as unknown as Record<string, Fam>;
/** Roots that are not runs' namespaces: the reserved key families, the engine's `__…`, and the top-level registries. */
const NOT_RUNS = new Set([...RESERVED_KEY_ROOTS, 'wfrun', 'wfwake', 'idem', 'sched', 'batch-plan', 'q', 'job-index']);

/** Every run id `key` can be a record of: a prefix followed by a declared family in its shape. */
function runsOf(key: string): string[] {
  const segs = key.split(':');
  let start = 0;
  if (segs[0] === 'org' && segs.length > 2) start = 2; // an organization's view writes `org:<id>:<key>`
  const root = segs[start] ?? '';
  if (NOT_RUNS.has(root) || root.startsWith('__')) return [];
  const out: string[] = [];
  for (let i = start + 1; i < segs.length; i++) {
    const f = FAMILIES[segs[i]!];
    if (!f) continue;
    if (f.shape === 'leaf' ? i === segs.length - 1 : i < segs.length - 1) out.push(segs.slice(0, i).join(':'));
  }
  return out;
}

const STORE_FRAME = /[\\/]durable[\\/](src|dist)[\\/](journal|in-memory-storage|organization|storage|journal-view|run-identity)\.[jt]s/;
/** The store layer's own frames, for a row: its operations, its engines, and the bridge into it. */
const STORE_LAYER_FRAME = /[\\/]durable[\\/](src|dist)[\\/](store[\\/]|bundled-store\.|store-scope\.|node-sqlite\.)/;
/** The writer: the first frame outside the store and this file. `undefined` for a test's own fixture. */
function writerOf(stack: string | undefined, store: RegExp = STORE_FRAME): string | undefined {
  for (const line of (stack ?? '').split('\n').slice(1)) {
    if (!/[\\/][^\\/]+\.[jt]s:\d+/.test(line) || line.includes('birth-witness.setup') || store.test(line) || line.includes('node:') || line.includes('node_modules')) continue;
    if (/[\\/]test[\\/]/.test(line)) return undefined;
    // The conformance kit (`@gnldev/durable/testing`) writes scripted rows on purpose: it is a fixture too.
    if (/[\\/]durable[\\/](src|dist)[\\/]testing\.[jt]s/.test(line)) return undefined;
    return line.trim();
  }
  return undefined;
}

const violations: string[] = [];
const testName = (): string => expect.getState().currentTestName ?? '?';

// ── 1. the journal's keys ────────────────────────────────────────────────────────────────────────────────

type J = { get(k: string): Promise<unknown> };
type Scope = { store: { admission: { runOwnerOf(i: { via: unknown; orgId: string; runId: string }): Promise<{ state: string }> }; owners: { checkTombstone(i: { via: unknown; orgId: string; id: string }): Promise<{ own?: { kind: string } }> } }; at: { via: unknown } };
/** The store's scope of a journal (store-scope.ts of the module graph the test file loads). */
let scopeOf: ((given: unknown, where: string) => Promise<Scope>) | undefined;

/**
 * A run deleted under a live worker carries its fence (erasure-fence.ts): the store's `erased` tombstone, written in the
 * deletion's transaction (a 0.18 journal fence key is still honoured, for fixtures of that store). The worker's late
 * writes land and are taken back by the worker itself — the deletion's window, not a birth skipped.
 */
async function fenced(j: J, runId: string): Promise<boolean> {
  const m = /^(org:[^:]+:)(.*)$/.exec(runId);
  const [part, id] = m ? [m[1]!, m[2]!] : ['', runId];
  if (m !== null && (await j.get(`__org_purged__:${part.slice(4, -1)}`)) !== undefined) return true;
  // The run, or a run it was composed from (`task:<parent>:<call>` — its erasure is the parent's).
  const segs = id.split(':');
  for (let a = 0; a < segs.length; a++) {
    for (let b = segs.length; b > a; b--) {
      const candidate = segs.slice(a, b).join(':');
      if (await tombstoned(j, m ? m[1]!.slice(4, -1) : '', candidate)) return true;
      if ((await j.get(`${part}__run_erased__:${createHash('sha256').update(candidate).digest('hex')}`)) !== undefined) return true;
    }
  }
  return false;
}

/** Whether the store this journal carries holds a tombstone of its own for the run id (erased or swept). */
async function tombstoned(j: J, orgId: string, id: string): Promise<boolean> {
  let s: Scope;
  try { s = await scopeOf!(j, 'the birth witness'); } catch { return false; }
  try { return (await s.store.owners.checkTombstone({ via: s.at.via, orgId, id })).own !== undefined; } catch { return false; }
}

/** Whether the store this journal carries has the run's `runs` row (an organization's key names its organization). */
async function born(j: J, runId: string): Promise<boolean> {
  const m = /^org:([^:]+):(.*)$/.exec(runId);
  const [orgId, id] = m ? [m[1]!, m[2]!] : ['', runId];
  let s: Scope;
  try {
    s = await scopeOf!(j, 'the birth witness');
  } catch {
    return true; // a journal with no store to ask (no port): nothing to judge it against
  }
  try {
    return (await s.store.admission.runOwnerOf({ via: s.at.via, orgId, runId: id })).state !== 'missing';
  } catch {
    return false; // an id the store refuses to hold was never born
  }
}

async function exists(j: J, runId: string): Promise<boolean> {
  return (await born(j, runId)) || (await fenced(j, runId));
}

/** Runs this store was seen to hold, so a run's every later write costs no read (forgotten on a deletion). */
const seen = new WeakMap<object, Set<string>>();
const seenIn = (j: object): Set<string> => { let s = seen.get(j); if (!s) seen.set(j, (s = new Set())); return s; };

async function witness(j: J, key: unknown): Promise<void> {
  if (typeof key !== 'string') return;
  const runs = runsOf(key);
  if (runs.length === 0) return;
  const known = seenIn(j);
  if (runs.some((r) => known.has(r))) return;
  if (runs.some((r) => isBookkeepingRest(key.slice(r.length + 1)))) return;
  for (const r of runs) if (await exists(j, r)) { known.add(r); return; }
  const by = writerOf(new Error().stack);
  if (by) violations.push(`${key}  ← ${by}  [${testName()}]`);
}

function patch(proto: Record<string, any>): void {
  if (proto.__birthWitness) return;
  Object.defineProperty(proto, '__birthWitness', { value: true });
  for (const m of ['put', 'putIfAbsent', 'putIfMatch', 'incrBy']) {
    const orig = proto[m];
    if (typeof orig !== 'function') continue;
    proto[m] = async function (this: J, key: string, ...rest: unknown[]) {
      await witness(this, key);
      return orig.call(this, key, ...rest);
    };
  }
  // A deletion may take a run: what was seen of this store is forgotten.
  const del = proto.deletePrefix;
  if (typeof del === 'function') proto.deletePrefix = function (this: object, ...a: unknown[]) { seen.delete(this); return del.apply(this, a); };
  for (const m of ['delete', 'drop', 'rekey']) {
    const f = proto[m];
    if (typeof f === 'function') proto[m] = function (this: object, ...a: unknown[]) { seen.delete(this); return f.apply(this, a); };
  }
  const batch = proto.applyBatch;
  if (typeof batch === 'function') {
    proto.applyBatch = async function (this: J, b: { claim?: { key: string }; puts?: { key: string }[]; incrs?: { key: string }[] }) {
      for (const k of [b.claim?.key, ...(b.puts ?? []).map((p) => p.key), ...(b.incrs ?? []).map((p) => p.key)]) await witness(this, k);
      return batch.call(this, b);
    };
  }
}

// ── 2. the store's rows ──────────────────────────────────────────────────────────────────────────────────

/**
 * Tables whose rows name a run they do not belong to yet, or whose rows are bookkeeping — the same exceptions
 * as the journal's (`NOT_RUNS`, `isBookkeepingRest`):
 *  - `runs`: the birth itself;
 *  - `run_holds`: a run's lock, lease, waker and host holds (`lock`, `lease`, `fire` bookkeeping families);
 *  - `run_taints`: the taint copies (`proc:__gnl_taint`);
 *  - `jobs`, `trigger_fires`, `batch_items`: the queue's, the scheduler's and a batch's registries (`q`,
 *    `job-index`, `sched`, `batch-plan` roots), which name the run their take, fire or item will begin;
 *  - `call_claims`: the cross-run claims (`idem` root);
 *  - `ext_records`: namespaced records (the `idem:conflict` ledger, the `derived` bookkeeping family).
 */
const NOT_RUN_ROWS = new Set(['runs', 'run_holds', 'run_taints', 'jobs', 'trigger_fires', 'batch_items', 'call_claims', 'ext_records']);
/**
 * A row that is judged only for some of its columns. `run_details` holds the run's `cfg` family too (its limits,
 * its model choice, its frozen lessons), which is bookkeeping and may precede the birth (design §4.1, AN ORPHAN
 * `run_details` ROW: the lessons freeze precedes the admission); every other column of it is a record of the run.
 */
const JUDGED_WHEN: Record<string, string> = {
  run_details: ['input', 'input_hash', 'input_hash_form', 'wf_input_hash', 'work_key', 'work_key_hash', 'work_scope', 'actor', 'starter', 'origin', 'input_at', 'memory_layout', 'output']
    .map((c) => `NEW."${c}" IS NOT NULL`).join(' OR '),
};

const LOG = 'gnl_birth_witness';
type Db = { prepare(sql: string): Stmt; exec(sql: string): void; readonly isTransaction: boolean };
type Stmt = { all(...p: unknown[]): Array<Record<string, unknown>>; run(...p: unknown[]): unknown; get(...p: unknown[]): unknown; setReadBigInts?(b: boolean): void };
interface DbState { dirty: boolean; watched: Map<string, string> /* short table name → its run expression on a row `t` */; inside: boolean }
const dbState = new WeakMap<object, DbState>();
const stmtDb = new WeakMap<object, { db: Db; write: boolean }>();
let origPrepare: (this: Db, sql: string) => Stmt;
let origExec: (this: Db, sql: string) => void;

const q = (db: Db, sql: string, ...p: unknown[]): Array<Record<string, unknown>> => origPrepare.call(db, sql).all(...p);

/** The witness's triggers on every table of the store that names a run and is not yet watched. */
function install(db: Db, st: DbState): void {
  st.dirty = false;
  const cols = (t: string): Set<string> => new Set(q(db, `SELECT name FROM pragma_table_info('${t}')`).map((r) => String(r.name)));
  const runCols = cols('gnl_runs');
  if (!runCols.has('org_id') || !runCols.has('run_id')) return; // not a store of the new layer (an old SqliteStorage)
  // `by`: the row's writer, stamped by the statement that wrote it ('' for a test's own fixture).
  origExec.call(db, `CREATE TEMP TABLE IF NOT EXISTS "${LOG}" ("tbl" TEXT, "org_id" TEXT, "run_id" TEXT, "by" TEXT)`);
  for (const r of q(db, `SELECT name FROM main.sqlite_master WHERE type = 'table' AND name LIKE 'gnl\\_%' ESCAPE '\\'`)) {
    const table = String(r.name);
    const short = table.slice(4);
    if (st.watched.has(short) || NOT_RUN_ROWS.has(short)) continue;
    const c = cols(table);
    const run = c.has('run_id') ? '"run_id"' : c.has('owner_kind') && c.has('owner_id') ? `(CASE WHEN "owner_kind" = 'run' THEN "owner_id" END)` : undefined;
    if (!c.has('org_id') || run === undefined) continue;
    st.watched.set(short, run);
    const newRun = run.replace(/"(run_id|owner_kind|owner_id)"/g, 'NEW."$1"');
    const when = `${newRun} IS NOT NULL${JUDGED_WHEN[short] ? ` AND (${JUDGED_WHEN[short]})` : ''}`
      + ` AND NOT EXISTS (SELECT 1 FROM main."gnl_runs" r WHERE r."org_id" = NEW."org_id" AND r."run_id" = ${newRun})`;
    for (const op of ['INSERT', 'UPDATE']) {
      origExec.call(db, `CREATE TEMP TRIGGER IF NOT EXISTS "gnl_bw_${short}_${op.toLowerCase()}" AFTER ${op} ON main."${table}" WHEN ${when}`
        + ` BEGIN INSERT INTO temp."${LOG}" VALUES ('${short}', NEW."org_id", ${newRun}, NULL); END`);
    }
  }
}

/**
 * After a write statement: the rows it logged get their writer, read from the stack the statement runs on. A
 * test's own transaction body (or a lone statement it makes on a stack that still shows it) is on that stack: a
 * fixture (''). Otherwise the writer is the first frame outside the store layer, or the store's own operation
 * when its caller is past an await the stack does not keep (the store's queue runs a transaction's body from a
 * callback of its own).
 */
function stampWriter(db: Db): void {
  if (q(db, `SELECT 1 AS x FROM temp."${LOG}" WHERE "by" IS NULL LIMIT 1`).length === 0) return;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  const fixture = stack.split('\n').some((l) => /[\\/]test[\\/]/.test(l) && !l.includes('birth-witness.setup')) || /[\\/]durable[\\/](src|dist)[\\/]testing\.[jt]s/.test(stack);
  const by = fixture ? '' : writerOf(stack, STORE_LAYER_FRAME) ?? 'a store operation (its caller is past an await)';
  origPrepare.call(db, `UPDATE temp."${LOG}" SET "by" = ? WHERE "by" IS NULL`).run(by);
}

/** At a commit (or after a lone statement): every logged row whose run still has no `runs` row and that is still there. */
function judgeRows(db: Db, st: DbState): void {
  if (st.watched.size === 0 || st.inside) return;
  st.inside = true;
  try {
    const rows = q(db, `SELECT DISTINCT "tbl", "org_id", "run_id", "by" FROM temp."${LOG}" w WHERE "by" <> ''`
      + ` AND NOT EXISTS (SELECT 1 FROM main."gnl_runs" r WHERE r."org_id" = w."org_id" AND r."run_id" = w."run_id")`);
    origExec.call(db, `DELETE FROM temp."${LOG}"`);
    for (const r of rows) {
      const tbl = String(r.tbl);
      const still = q(db, `SELECT 1 AS x FROM main."gnl_${tbl}" WHERE "org_id" = ? AND ${st.watched.get(tbl)} = ? LIMIT 1`, r.org_id, r.run_id);
      if (still.length === 0) continue; // the row went with its transaction's deletion
      ROWS.sink?.(`row ${tbl} (org '${String(r.org_id)}', run '${String(r.run_id)}')  ← ${String(r.by)}`);
    }
  } finally {
    st.inside = false;
  }
}

/**
 * `node:sqlite`'s prototypes outlive a test file (a worker runs several files, each with its own module graph), so
 * they are patched once per process and report into the sink of the file running now (`undefined`: not judged).
 */
const ROWS: { sink?: (line: string) => void } = ((globalThis as Record<symbol, unknown>)[Symbol.for('gnl.birthWitness.rows')] ??= {}) as { sink?: (line: string) => void };

function patchSqlite(): void {
  const { DatabaseSync, StatementSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: { prototype: Record<string, any> }; StatementSync: { prototype: Record<string, any> } };
  if (DatabaseSync.prototype.__birthWitness) return;
  Object.defineProperty(DatabaseSync.prototype, '__birthWitness', { value: true });
  origPrepare = DatabaseSync.prototype.prepare;
  origExec = DatabaseSync.prototype.exec;
  const stateOf = (db: Db): DbState => { let s = dbState.get(db); if (!s) dbState.set(db, (s = { dirty: true, watched: new Map(), inside: false })); return s; };
  const ddl = (sql: string): boolean => /^\s*CREATE\s+TABLE/i.test(sql) || /\bCREATE\s+TABLE\b/i.test(sql.slice(0, 200));
  DatabaseSync.prototype.prepare = function (this: Db, sql: string) {
    const st = stateOf(this);
    if (!st.inside && st.dirty && !ddl(sql)) { st.inside = true; try { install(this, st); } catch { /* the schema is not there yet */ } finally { st.inside = false; } }
    if (ddl(sql)) st.dirty = true;
    const stmt = origPrepare.call(this, sql);
    stmtDb.set(stmt as object, { db: this, write: !/^\s*(SELECT|WITH|PRAGMA|VALUES)\b/i.test(sql) });
    return stmt;
  };
  DatabaseSync.prototype.exec = function (this: Db, sql: string) {
    const st = stateOf(this);
    if (ddl(sql)) st.dirty = true;
    if (/^\s*(COMMIT|END)\b/i.test(sql)) judgeRows(this, st);
    const out = origExec.call(this, sql);
    // A rollback takes back the triggers made inside its transaction too: they are made again (IF NOT EXISTS).
    if (/^\s*ROLLBACK\b/i.test(sql)) { st.watched.clear(); st.dirty = true; }
    return out;
  };
  for (const m of ['run', 'all', 'get', 'iterate']) {
    const orig = StatementSync.prototype[m];
    StatementSync.prototype[m] = function (this: object, ...a: unknown[]) {
      const out = orig.apply(this, a);
      const at = stmtDb.get(this);
      const st = at?.write ? dbState.get(at.db) : undefined;
      if (at && st && st.watched.size > 0 && !st.inside) {
        let lone = false;
        try { lone = !at.db.isTransaction; } catch { return out; /* closed */ }
        st.inside = true;
        try { stampWriter(at.db); } finally { st.inside = false; }
        if (lone) judgeRows(at.db, st);
      }
      return out;
    };
  }
}

// Which store a test file writes to is decided by its package: @gnldev/durable's own tests reach its
// source, a package that depends on it reaches its build (`@gnldev/durable` → dist), and a package that
// does not depend on it writes to no journal and pays for no import. Loading both module graphs in every
// file of the suite is what made a full run slow enough to time tests out.
const testPath: string = (expect.getState().testPath as string | undefined) ?? '';
const pkg = /[\\/]packages[\\/]([^\\/]+)[\\/]/.exec(testPath)?.[1];
const dependsOnDurable = (): boolean => {
  const manifest = new URL(`../packages/${pkg}/package.json`, import.meta.url);
  if (!pkg || !existsSync(manifest)) return true; // the root suite and the examples: assume it
  const m = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, Record<string, string> | undefined>;
  return ['dependencies', 'devDependencies', 'peerDependencies'].some((d) => m[d]?.['@gnldev/durable'] !== undefined);
};
let watching = false;
if (pkg === 'durable') {
  const src = await import('../packages/durable/src/journal.js');
  scopeOf = (await import('../packages/durable/src/store-scope.js')).scopeOf as unknown as typeof scopeOf;
  patch(src.InMemoryJournal.prototype as unknown as Record<string, any>);
  watching = true;
} else if (dependsOnDurable()) {
  // Imported by its path (the package a test resolves `@gnldev/durable` to is this file).
  const DIST = new URL('../packages/durable/dist/index.js', import.meta.url);
  const SCOPE = new URL('../packages/durable/dist/store-scope.js', import.meta.url);
  if (existsSync(DIST) && existsSync(SCOPE)) {
    scopeOf = ((await import(/* @vite-ignore */ SCOPE.href)) as { scopeOf: typeof scopeOf }).scopeOf;
    patch(((await import(/* @vite-ignore */ DIST.href)) as { InMemoryJournal: { prototype: Record<string, any> } }).InMemoryJournal.prototype);
    watching = true;
  }
}
// The store layer's own tests are the writers of their rows (header).
ROWS.sink = watching && !/[\\/]test[\\/]store[\\/]/.test(testPath) ? (line) => violations.push(`${line}  [${testName()}]`) : undefined;
if (watching) patchSqlite();

afterAll(() => {
  // As text, so a red file prints every record it saw (an array is cut to its length in the report).
  expect(violations.join('\n'), 'a record was written under a run id that was never born (the birth is the store\'s `runs` row, written by its admission)').toBe('');
});

/** For the witness's own test: what it saw so far in this file, forgotten once read. */
export function drainWitness(): string[] {
  return violations.splice(0);
}

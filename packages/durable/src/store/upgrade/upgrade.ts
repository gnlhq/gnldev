// THE NEW UPGRADE MODULE FROM 0.18 (plan A15, PL19): brings a 0.18 store to the new tables, crash-safe. Since B18 it
// is what `storage.upgrade()` and `gnl upgrade` run (`durable/src/upgrade.ts`, `runStoreUpgrade`). It also brings a
// store 0.19 wrote (store format 1) to this version's format: THE FORMAT, step `format-2` (format-2.ts), on the raw
// connection before the store is opened (the open refuses format 1). A store with no 0.18 table runs that step alone
// (report `from: '0.19'`); a 0.18 store whose upgrade began under 0.19 runs it after the rename and before the build.
// In order:
//   1. THE GATE (from 0.18 only): a store an older version wrote — 0.18's `run-status` step pending (the run table's
//      status columns), or a 0.18 table or column the upgrade reads missing (the raw schema) — is refused with
//      "upgrade to 0.18 first", before anything is written. Asked only before the rename: once a table is renamed the
//      gate passed.
//   2. THE RENAME (`legacy-rename`, rename.ts): the nine clashing tables moved out of the way, per engine (R0).
//   3. THE BUILD: `openStore` creates the new schema (each table and index only if absent).
//   4. Each later step of STORE_UPGRADE_STEPS not yet `done` in `schema_migrations`, in order, recorded there at its
//      end ("record a schema step"); a step that throws is recorded `failed` (its reason kept) and stops the call.
// Every step is RESUMABLE (each writes in transactions whose replay inserts nothing twice), so a kill at any statement,
// then the same call again, ends where one uninterrupted call ends. `legacy-drop` drops the renamed tables, last: it
// runs by default (every family of a run is carried now, A15 remainder: the outcome record and the model claims too).
// It is kept (state `skipped`) when `legacy-runs` counted records under `deferred`, in this call or in an earlier one
// (its end record keeps the report): those would be lost with the tables. It is also kept while any step before it is
// not done (not named in `only`): the renamed tables are what those steps read. It drops only the nine renamed tables; the work store's tables
// (`gnl_work_*`), `gnl_run_journal` and `gnl_meta` keep their names and stay.
// ONE-WAY (owner ruling of 8 Dec 2026): `legacy-journal-delete`, before `legacy-drop`, deletes the `gnl_run_journal`
// rows the steps moved (each recorded with the store rows it became, moved-keys.ts), so a person's data is held in one
// place. It runs only when every step before it is done (a key is read by more than one step); a key no step moved stays.
// THE SHORT KEY (TC12; design §7d CHANGELOG (1)): a configured `GNL_HMAC_KEY` (or `hmacKey`) shorter than 32 bytes is
// reported BEFORE anything is written (`hmacKeyReport`; the call then stops with today's `StoreKeyTooShortError`,
// which names the command that generates a key), never after the rename, where the new store would refuse to open.
// THE DRY RUN (`dryRun: true`): the gate and the short-key report, then each step's state (`done` or `pending`) and
// the rows of each renamed or still-old table, read on the raw connection; nothing is renamed, built or written.
import { clearLegacyWork, moveLegacyWork } from './work.js';
import { openMongo, type MongoEngine } from '../mongo-engine.js';
import { openStore, type OpenStoreOptions } from '../open.js';
import { engineOf, type Engine, type Store } from '../port.js';
import type { SqlEngine } from '../sql-dialect/dialect.js';
import { openMysql } from '../sql-dialect/mysql.js';
import { openPostgres } from '../sql-dialect/postgres.js';
import { openSqlite } from '../sql-dialect/sqlite.js';
import { copyLegacyCounters } from './counters.js';
import type { StorePackage } from '../schema/ddl.js';
import { journalValue, legacyFirstKeys, legacyJournalScopes, legacyKeyIn, legacyTableExists, readLegacyPage, readLegacyRange, type LegacyTable } from './legacy.js';
import { scopedKey } from './carry.js';
import { CLASHING_TABLES, LEGACY_PREFIX, legacyName, OLD_STEP_LIST, STORE_UPGRADE_STEPS, type StoreUpgradeStep } from './names.js';
import { renameLegacyMongo, renameLegacySql, type RenameReport } from './rename.js';
import { moveLegacyRuns } from './runs.js';
import { copyLegacyTombstones } from './tombstones.js';
import { moveLegacyWindows } from './windows.js';
import { moveLegacySides } from './sides.js';
import { moveLegacyExecutions } from './executions.js';
import { moveLegacyQuestions } from './questions.js';
import { moveLegacyRequestTotals } from './request-totals.js';
import { moveLegacyWorkingMemory } from './working-memory.js';
import { moveLegacyThreads } from './threads.js';
import { moveLegacyCache, moveLegacyVectors } from './vectors-cache.js';
import { moveLegacyJobs } from './jobs.js';
import { moveLegacyEvents } from './events.js';
import { moveLegacyTriggers, type TriggersOptions } from './triggers.js';
import { moveLegacyMetrics } from './metrics.js';
import { moveLegacyBudget, moveLegacyOrganizations } from './orgs.js';
import { moveLegacyAgents, moveLegacyPolicy, moveLegacyPricing } from './settings.js';
import { hasLegacyPins, moveLegacyIdemLedger, moveLegacyMcpPins } from './pins-ledger.js';
import { moveLegacySuggestions } from './suggestions.js';
import { moveLegacyPackageRecords } from './package-records.js';
import { hasLegacyStaff, moveLegacyStaff } from './staff.js';
import { keyBytes, KEY_MIN_BYTES } from '../keys.js';
import { STORE_FORMAT } from '../schema/types.js';
import { sqlSchemaOps } from '../schema/sql.js';
import { mongoSchemaOps } from '../schema/mongo.js';
import { FORMAT_2_STEP, format2Due, format2Obstacles, recordedFormat, upgradeToFormat2 } from './format-2.js';
import { recreatedTables, refuseUnclearRecreated, settleRecreated } from './recreated.js';
import { dropLeftIndexes, keptTables, leftIndexes, refuseReplacedCore, setAsideStrays, strayTables, withRows } from './stray.js';
import { deleteMovedJournalKeys, ensureMovedKeysTable, recordMovedAfter } from './moved-keys.js';
import { LEGACY_TABLES } from './legacy.js';

export interface UpgradeFrom018Options {
  /** The store, as `openStore` opens it (a SQLite store is a file: an in-memory database has nothing to upgrade). */
  readonly store: OpenStoreOptions;
  /** Only these steps (STORE_UPGRADE_STEPS names); a 0.18 step name or an unknown one is refused. */
  readonly only?: readonly string[];
  /** Today's cron grid for a cron fire in flight with no frozen next occurrence (`legacy-triggers`; B18: `schedulerUpgrade` passes it). */
  readonly slotAfterCron?: TriggersOptions['slotAfterCron'];
  /** Report what the upgrade would do and write nothing (`gnl doctor` and `gnl upgrade --dry-run` print it, B18). */
  readonly dryRun?: boolean;
}

/** The configured key's report (TC12): `short` when it is under 32 bytes, with the command that generates one. */
export interface HmacKeyReport {
  readonly configured: boolean;
  /** Where the key came from: the `hmacKey` option or the `GNL_HMAC_KEY` environment variable. */
  readonly source?: 'hmacKey' | 'GNL_HMAC_KEY';
  readonly bytes?: number;
  readonly short: boolean;
  /** The command that prints a random key of 32 bytes (set only when `short`). */
  readonly generate?: string;
}

export const GENERATE_KEY_COMMAND = `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`;

/** The key `openStore` would take (the option, else `GNL_HMAC_KEY`), measured as it measures it, before any connection. */
export function hmacKeyReport(o: Pick<OpenStoreOptions, 'hmacKey'>): HmacKeyReport {
  const fromEnv = o.hmacKey === undefined ? process.env.GNL_HMAC_KEY : undefined;
  const given = o.hmacKey ?? fromEnv;
  if (given === undefined || given === null || given === '') return { configured: false, short: false };
  const source = o.hmacKey === undefined ? 'GNL_HMAC_KEY' : 'hmacKey';
  const bytes = typeof given === 'string' ? Buffer.byteLength(given, 'utf8') : (given as Uint8Array).byteLength;
  return bytes < KEY_MIN_BYTES ? { configured: true, source, bytes, short: true, generate: GENERATE_KEY_COMMAND } : { configured: true, source, bytes, short: false };
}

/** The dry run's report. */
export interface StoreUpgradeDryRun {
  /** `0.19`: no 0.18 store, but a store in format 1 or holding a table 0.19 made in that shape (`format-2` is listed), or one holding rows a 0.18 process wrote into tables of its own, or an index it left on ours (`legacy-rename` is listed: it sets the tables aside and drops the index). */
  readonly from: '0.18' | '0.19' | 'none';
  readonly dryRun: true;
  readonly hmacKey: HmacKeyReport;
  /** Each step's state in `schema_migrations` (`pending` when it has no `done` row); `format-2`'s is the recorded format's. */
  readonly steps: ReadonlyArray<{ readonly step: StoreUpgradeStep; readonly state: 'done' | 'pending' }>;
  /** The rows of each 0.18 table still there (renamed or not), by its 0.18 short name. */
  readonly legacyRows: Readonly<Record<string, number>>;
  /** The indexes a 0.18 process left on this version's own tables (MongoDB; stray.ts): `legacy-rename` is listed for them and drops them. */
  readonly leftIndexes: readonly string[];
  /** What would stop `format-2` before it changes anything, one sentence each (format-2.ts `format2Obstacles`); empty when it is not due. */
  readonly obstacles: readonly string[];
  /** `legacy-drop` runs by default (see the file's head). */
  readonly dropByDefault: true;
}

export interface UpgradeStepOutcome {
  readonly step: StoreUpgradeStep;
  /** `ran` by this call; `done` before it; `skipped` (not named, `legacy-drop` kept because `legacy-runs` deferred records in any call, or `legacy-journal-delete` / `legacy-drop` kept because a step before it is not done). */
  readonly state: 'ran' | 'done' | 'skipped';
  readonly detail?: Record<string, unknown>;
}

/** The upgrade's report: each step, and what the design says the upgrade lists. */
export interface StoreUpgradeReport {
  /** `none`: no 0.18 store was there (a new store, or an empty database); `0.19`: none, and a store in format 1, a table in its shape, or a table a 0.18 process wrote after the upgrade, or an index it left, was. */
  readonly from: '0.18' | '0.19' | 'none';
  readonly steps: readonly UpgradeStepOutcome[];
}

/**
 * The four status flags `gnl_runs` had up to 0.10 (and on the C+ step-B code): `suspended`, `failed`,
 * `running`, `canceled`. Replaced by `status` and `outcome`, which this version's adapter writes in the
 * same statement as the run's counter (`runStatusOf`) — see the `run-status` step.
 */
const RUN_STATUS_FLAGS = ['suspended', 'failed', 'running', 'canceled'] as const;

/**
 * Whether a `gnl_runs` with these columns still needs the `run-status` step: it has any of the flags,
 * or lacks `status`/`outcome`. No table at all needs nothing: the schema creates it as this version's.
 */
function runStatusPending(columns: ReadonlySet<string>): boolean {
  if (columns.size === 0) return false;
  return RUN_STATUS_FLAGS.some((f) => columns.has(f)) || !columns.has('status') || !columns.has('outcome');
}

export class UpgradeFailedFrom018Error extends Error {
  constructor(readonly step: StoreUpgradeStep, readonly report: StoreUpgradeReport, cause: unknown) {
    super(`@gnldev/durable: the upgrade's step '${step}' failed: ${(cause instanceof Error ? cause.message : String(cause)).replace(/\.+$/, '')}. Each step is resumable: fix the cause and run the upgrade again.`, { cause });
    this.name = 'UpgradeFailedFrom018Error';
  }
}

/** The step names `only` may take; a 0.18 name is refused with today's message shape (`upgrade.ts:168-175`). */
function refuseUnknownSteps(only: readonly string[] | undefined): void {
  for (const name of only ?? []) {
    if (!(STORE_UPGRADE_STEPS as readonly string[]).includes(name)) {
      const old = (OLD_STEP_LIST as readonly string[]).includes(name) ? ` '${name}' is a step of the 0.18 upgrade, which this upgrade replaces.` : '';
      throw new TypeError(`upgradeFrom018: '${name}' is not a step of this store. Its steps: ${STORE_UPGRADE_STEPS.join(', ')}.${old}`);
    }
  }
}

/**
 * A step named in `only` runs only once every step before it (STORE_UPGRADE_STEPS' order: each reads what the earlier
 * ones placed or moved out of the way) is done, by an earlier call or named in the same `only`. Otherwise the call is
 * refused naming the missing steps, before anything is written.
 */
async function refuseMissingPrerequisites(raw: Engine, only: readonly string[], formatDue: boolean): Promise<void> {
  const state = new Map<string, string | undefined>();
  for (const s of STORE_UPGRADE_STEPS) state.set(s, s === FORMAT_2_STEP ? (formatDue ? undefined : 'done') : await stepStateRaw(raw, s));
  const missing = new Set<string>();
  const needing: string[] = [];
  for (const [i, step] of STORE_UPGRADE_STEPS.entries()) {
    if (!only.includes(step) || state.get(step) === 'done') continue;
    const before = STORE_UPGRADE_STEPS.slice(0, i).filter((p) => state.get(p) !== 'done' && !only.includes(p));
    if (before.length) { needing.push(step); for (const p of before) missing.add(p); }
  }
  if (!needing.length) return;
  const names = STORE_UPGRADE_STEPS.filter((s) => missing.has(s));
  throw new UpgradePrerequisitesError(needing, names);
}

/** A step named in `only` whose earlier steps are not done (see `refuseMissingPrerequisites`). Nothing was written. */
export class UpgradePrerequisitesError extends Error {
  constructor(readonly steps: readonly string[], readonly missing: readonly string[]) {
    super(`@gnldev/durable: the upgrade's step${steps.length > 1 ? 's' : ''} ${steps.map((x) => `'${x}'`).join(', ')} need${steps.length > 1 ? '' : 's'} the steps before ${steps.length > 1 ? 'them' : 'it'} done first, and these are not: ${missing.join(', ')}. `
      + 'Run `gnl upgrade` first (every step, in order), or name those steps in `only` too. Nothing was written.');
    this.name = 'UpgradePrerequisitesError';
  }
}

/** @internal — the raw connection of a store's options (B18: the scheduler's dry run reads its 0.18 records on it). */
export async function openEngine(o: OpenStoreOptions): Promise<Engine> {
  let e: Engine;
  switch (o.kind) {
    case 'postgres': e = await openPostgres(o); break;
    case 'mysql': case 'mariadb': e = await openMysql({ ...o, readVersion: o.seams?.serverVersion }); break;
    case 'sqlite': e = await openSqlite(o); break;
    case 'mongodb': e = await openMongo({ ...o, readHello: o.seams?.hello }); break;
  }
  return o.seams?.faults ? o.seams.faults.engine(e) : e;
}

/** The state of one step's row in `schema_migrations`, read on the raw connection (the table may not exist yet). */
async function stepStateRaw(e: Engine, step: string): Promise<string | undefined> {
  if (e.family === 'mongo') {
    if (!(await e.db.listCollections({ name: 'gnl_schema_migrations' }).toArray()).length) return undefined;
    return (await e.db.collection('gnl_schema_migrations').findOne({ step }))?.state;
  }
  const d = e.dialect;
  const present = d.name === 'sqlite'
    ? (await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gnl_schema_migrations'`)).rows.length > 0
    : (await e.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = 'gnl_schema_migrations'`)).rows.length > 0;
  if (!present) return undefined;
  const r = await e.query(`SELECT state FROM ${d.table('schema_migrations')} WHERE step = $1`, [step]);
  return r.rows[0] ? d.readText(r.rows[0].state) ?? undefined : undefined;
}

/**
 * Whether the configured database holds a store of this version (its `schema_migrations` catalog), read on a raw
 * connection that creates nothing: a database with no store has nothing to upgrade and nothing due (B18 lead ruling).
 */
export async function storeHeld(o: OpenStoreOptions): Promise<boolean> {
  const raw = await openEngine(o);
  try {
    if (raw.family === 'mongo') return (await raw.db.listCollections({ name: 'gnl_schema_migrations' }).toArray()).length > 0;
    return await sqlTableExists(raw, 'gnl_schema_migrations');
  } finally {
    await raw.close();
  }
}

async function anyLegacyTable(e: Engine): Promise<boolean> {
  for (const t of CLASHING_TABLES) {
    const name = legacyName(t);
    if (e.family === 'mongo' ? (await e.db.listCollections({ name }).toArray()).length > 0 : await sqlTableExists(e, name)) return true;
  }
  return false;
}
async function sqlTableExists(e: SqlEngine, name: string): Promise<boolean> {
  const d = e.dialect;
  if (d.name === 'sqlite') return (await e.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $1`, [name])).rows.length > 0;
  return (await e.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = $1`, [name])).rows.length > 0;
}

async function countRows(e: Engine, name: string): Promise<number> {
  if (e.family === 'mongo') return e.db.collection(name).countDocuments({});
  return Number(e.dialect.readInt((await e.query(`SELECT COUNT(*) AS n FROM ${e.dialect.id(name)}`)).rows[0]!.n));
}

/** 0.18's format steps: until both had run, 0.18 itself refused the store (B18: the names left the published list). */
const FORMAT_STEPS_018 = ['run-status', 'schema'] as const;

/** `gnl_runs`' columns on the raw connection (SQLite, Postgres: the stores that had 0.10's status flags); empty when absent. */
async function runColumns018(raw: Engine): Promise<Set<string> | undefined> {
  if (raw.family !== 'sql' || raw.dialect.family === 'mysql') return undefined;
  const r = raw.dialect.name === 'sqlite'
    ? await raw.query(`SELECT name AS column_name FROM pragma_table_info('gnl_runs')`)
    : await raw.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'gnl_runs'`);
  return new Set(r.rows.map((x) => String(raw.dialect.readText(x.column_name))));
}

/** A 0.18 table's name before the rename (`gnl_legacy018_runs` was `gnl_runs`). */
const name018 = (t: LegacyTable): string => {
  const n = LEGACY_TABLES[t].name;
  return n.startsWith(LEGACY_PREFIX) ? `gnl_${n.slice(LEGACY_PREFIX.length)}` : n;
};

/**
 * The 0.18 tables the upgrade reads that are in the database before the rename, each with its columns (SQL; MongoDB:
 * an empty set, a collection has no columns to ask). A table whose name the new schema also uses counts only in
 * 0.18's shape: a SQL table without `org_id`, a MongoDB collection without a validator.
 */
async function tables018(raw: Engine): Promise<Map<LegacyTable, Set<string>>> {
  const out = new Map<LegacyTable, Set<string>>();
  const clashing = new Set<string>(CLASHING_TABLES);
  if (raw.family === 'mongo') {
    const live = new Map((await raw.db.listCollections().toArray() as Array<{ name: string; options?: { validator?: unknown } }>).map((c) => [c.name, c]));
    for (const t of Object.keys(LEGACY_TABLES) as LegacyTable[]) {
      const c = live.get(name018(t));
      if (c && !(clashing.has(c.name) && c.options?.validator)) out.set(t, new Set());
    }
    return out;
  }
  const d = raw.dialect;
  for (const t of Object.keys(LEGACY_TABLES) as LegacyTable[]) {
    const name = name018(t);
    const r = d.name === 'sqlite'
      ? await raw.query(`SELECT name AS column_name FROM pragma_table_info('${name}')`)
      : await raw.query(`SELECT column_name AS column_name FROM information_schema.columns WHERE table_schema = ${d.name === 'postgres' ? 'current_schema()' : 'DATABASE()'} AND table_name = $1`, [name]);
    const cols = new Set(r.rows.map((x) => String(d.readText((x as Record<string, unknown>).column_name ?? (x as Record<string, unknown>).COLUMN_NAME))));
    if (!cols.size || (clashing.has(name) && cols.has('org_id'))) continue;
    out.set(t, cols);
  }
  return out;
}

/**
 * THE GATE (A13): a database is 0.18's only when its format is complete. First 0.18's own format steps, asked as 0.18's
 * dry run asked them: `run-status` is pending while `gnl_runs` keeps 0.10's status flags (or lacks `status`/`outcome`;
 * `schema` then waits behind it). Then the raw schema: every 0.18 table the upgrade reads, with every column it reads
 * (MongoDB: every collection), is there — 0.18 created all of them at its first boot, on every engine, so a missing one
 * says an older version (or a partial copy) wrote the database. Either way it goes through 0.18's own `gnl upgrade`
 * first; nothing is written here.
 */
async function gate018(raw: Engine): Promise<void> {
  const cols = await runColumns018(raw);
  if (cols && runStatusPending(cols)) {
    const pending = [...FORMAT_STEPS_018];
    throw new Error(`@gnldev/durable: this store was written by a version older than 0.18 (its 0.18 step${pending.length > 1 ? 's' : ''} ${pending.map((p) => `'${p}'`).join(', ')} ${pending.length > 1 ? 'are' : 'is'} pending). Upgrade to 0.18 first: run \`gnl upgrade\` with 0.18, then this upgrade.`);
  }
  const have = await tables018(raw);
  const missing: string[] = [];
  for (const t of Object.keys(LEGACY_TABLES) as LegacyTable[]) {
    const got = have.get(t);
    if (!got) { missing.push(name018(t)); continue; }
    if (raw.family === 'mongo') continue;
    const lacks = LEGACY_TABLES[t].columns.filter((c) => !got.has(c));
    if (lacks.length) missing.push(`${name018(t)}.${lacks.join(`, ${name018(t)}.`)}`);
  }
  if (missing.length) {
    throw new Error(`@gnldev/durable: this store is not a complete 0.18 store (missing: ${missing.join(', ')}); a version older than 0.18 wrote it, or it is a partial copy. `
      + 'Upgrade to 0.18 first: run `gnl upgrade` with 0.18, then this upgrade. Nothing was written.');
  }
}

/**
 * A STORE BORN IN THIS VERSION (it records its format, and no upgrade from 0.18 ever began in it: no rename recorded, no
 * renamed table): a 0.18 table in it was made by a 0.18 process that still ran (stray.ts). Whether what is there is
 * nothing for THE GATE: every table 0.18 alone uses (its journal, its meta and work tables) is empty.
 */
async function only018Leftovers(raw: Engine): Promise<boolean> {
  const own = [...(await tables018(raw)).keys()].map(name018).filter((n) => !(CLASHING_TABLES as readonly string[]).includes(n));
  return (await withRows(raw, own)).length === 0;
}

/** The step `legacy-debt-notes`: today's `__upgrade_due__:<step>` notes (the root's) as `blocked` steps (D:5608), first wins. */
async function carryDebtNotes(store: Store, e: Engine): Promise<Record<string, unknown>> {
  const PRE = '__upgrade_due__:';
  const carried: string[] = [];
  const moved: string[] = [];
  if (!(await legacyTableExists(e, 'run_journal'))) return { carried };
  for (const row of await readLegacyRange(e, 'run_journal', PRE)) {
    const due = journalValue(row) as { by?: unknown; register?: unknown; dataVersion?: unknown; packageVersion?: unknown } | undefined;
    if (!due || typeof due.by !== 'string') continue;
    const step = String(row.key).slice(PRE.length);
    await store.schema.recordDebtNote({
      step, blockedBy: due.by, ...(typeof due.register === 'string' ? { register: due.register } : {}),
      ...(due.dataVersion !== undefined ? { dataVersion: String(due.dataVersion) } : {}), ...(due.packageVersion !== undefined ? { packageVersion: String(due.packageVersion) } : {}),
    });
    carried.push(step);
    moved.push(String(row.key));
  }
  // A note with no `by` is not carried and stays in the journal.
  await recordMovedAfter(e, moved);
  return { carried };
}

/** The step `legacy-drop`: the renamed tables dropped (each only if there), last. */
async function dropLegacy(e: Engine): Promise<Record<string, unknown>> {
  const dropped: string[] = [];
  for (const t of CLASHING_TABLES) {
    const name = legacyName(t);
    if (e.family === 'mongo') {
      if ((await e.db.listCollections({ name }).toArray()).length) { await e.db.collection(name).drop(); dropped.push(name); }
    } else if (await sqlTableExists(e, name)) {
      await e.query(`DROP TABLE ${e.dialect.id(name)}`);
      dropped.push(name);
    }
  }
  return { dropped };
}

/** The package of the new tables each moved 0.18 table's rows land in (design §11), beyond the core. */
const NEEDS: ReadonlyArray<readonly [LegacyTable, StorePackage]> = [
  ['working_memory', 'memory'], ['threads', 'memory'], ['messages', 'memory'], ['message_batches', 'memory'], ['observations', 'memory'], ['vectors', 'memory'], ['cache', 'cache'],
];

/** Whether the 0.18 journal holds a journal-kept memory (`mem:` or `sem:` keys) in any scope: one key skip per prefix. */
async function hasJournalMemory(raw: Engine): Promise<boolean> {
  if (!(await legacyTableExists(raw, 'run_journal'))) return false;
  for (const orgId of await legacyJournalScopes(raw)) {
    for (const p of ['mem:', 'sem:']) {
      const from = scopedKey(orgId, p);
      if ((await legacyKeyIn(raw, 'run_journal', from, from.slice(0, -1) + ';')) !== undefined) return true;
    }
  }
  return false;
}

/** The work store's namespaces whose rows a step moves, and the package their tables are in. */
const WORK_PACKAGES: ReadonlyArray<readonly [string, StorePackage]> = [['qlane', 'queue'], ['evt', 'events']];

const asDetail =(r: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(r)) as Record<string, unknown>;

/** Brings a 0.18 store to the new tables (see the file's head). Run again after a kill, it finishes. */
export async function upgradeFrom018(options: UpgradeFrom018Options & { dryRun: true }): Promise<StoreUpgradeDryRun>;
export async function upgradeFrom018(options: UpgradeFrom018Options & { dryRun?: false }): Promise<StoreUpgradeReport>;
export async function upgradeFrom018(options: UpgradeFrom018Options): Promise<StoreUpgradeReport | StoreUpgradeDryRun> {
  refuseUnknownSteps(options.only);
  const o = options.store;
  if (o.kind === 'sqlite' && (o.path === ':memory:' || o.path === '')) throw new TypeError('upgradeFrom018: an in-memory SQLite database holds no 0.18 store');
  // THE SHORT KEY, before any connection: refused here with the store's own error (it names the command).
  const key = hmacKeyReport(o);
  if (options.dryRun === true) return dryRun(o, key);
  if (key.short) keyBytes(o.hmacKey ?? process.env.GNL_HMAC_KEY!, key.source!);
  const named = (s: StoreUpgradeStep) => !options.only || options.only.includes(s);
  const faults = o.seams?.faults;
  const wrap = <T>(step: string, fn: () => Promise<T>): Promise<T> => (faults ? faults.domain('upgrade', { [step]: fn })[step]!() : fn());
  const steps: UpgradeStepOutcome[] = [];

  // 1-2. The gate and the rename, on the raw connection, before the new schema exists.
  let rename: RenameReport | undefined;
  let format: UpgradeStepOutcome | undefined;
  let kept: UpgradeStepOutcome | undefined;
  const packages = new Set<StorePackage>(o.packages ?? []);
  const raw = await openEngine(o);
  // THE FORMAT (format-2.ts): on the raw connection, recorded there (a failure too, as every step's), before the open.
  const runFormat = async (from: StoreUpgradeReport['from']): Promise<UpgradeStepOutcome> => {
    const schema = raw.family === 'mongo' ? mongoSchemaOps(raw) : sqlSchemaOps(raw);
    try {
      return { step: FORMAT_2_STEP, state: 'ran', detail: asDetail(await wrap(FORMAT_2_STEP, () => upgradeToFormat2(raw, schema))) };
    } catch (error) {
      await schema.recordStepEnd({ step: FORMAT_2_STEP, outcome: 'failed', again: true, error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
      throw new UpgradeFailedFrom018Error(FORMAT_2_STEP, { from, steps }, error);
    }
  };
  try {
    const formatDue = await format2Due(raw);
    const renamed = (await stepStateRaw(raw, 'legacy-rename')) === 'done';
    // An old store is one holding any 0.18 table (not only the journal): a partial one meets THE GATE, not "none".
    const old = renamed || (await legacyTableExists(raw, 'run_journal')) || (await tables018(raw)).size > 0;
    const moved = renamed || (await anyLegacyTable(raw));
    // A store of this version is not a 0.18 one for what a 0.18 process left in it: its tables with rows are set aside
    // (what the refusal at open asks for), the empty ones stay for their package to replace.
    const recorded = typeof (await recordedFormat(raw)) === 'number';
    const shaped = recorded && old ? await strayTables(raw) : [];
    refuseReplacedCore(raw.family === 'mongo' ? 'MongoDB' : raw.dialect.name, shaped);
    const strays = await withRows(raw, shaped);
    // …and the indexes its refused boot left on this version's own tables go.
    const left = recorded ? await leftIndexes(raw) : [];
    const setAside = async (): Promise<UpgradeStepOutcome | undefined> => {
      if ((!strays.length && !left.length) || !named('legacy-rename')) return undefined;
      return wrap('legacy-rename', async () => {
        const kept = strays.length ? await setAsideStrays(raw) : [];
        const droppedIndexes = left.length ? await dropLeftIndexes(raw) : [];
        return { step: 'legacy-rename', state: 'ran', detail: { ...(kept.length ? { kept } : {}), ...(droppedIndexes.length ? { droppedIndexes } : {}) } };
      });
    };
    if (!moved && (!old || (recorded && (strays.length > 0 || (await only018Leftovers(raw)))))) {
      const aside = await setAside();
      if (aside) steps.push(aside);
      // No 0.18 store: a store in format 1 (or holding a table 0.19 made in it) takes the format step alone.
      if (!formatDue) return { from: aside ? '0.19' : 'none', steps };
      steps.push(named(FORMAT_2_STEP) ? await runFormat('0.19') : { step: FORMAT_2_STEP, state: 'skipped' });
      return { from: '0.19', steps };
    }
    // THE PREREQUISITES of a step named in `only`, before anything is written (B18 lead ruling).
    if (options.only) await refuseMissingPrerequisites(raw, options.only, formatDue);
    if (!renamed) {
      if (!moved) await gate018(raw);
      rename = await wrap('legacy-rename', async () => {
        // A rename killed before its record, and a 0.18 process has made a renamed table again (recreated.ts).
        if (moved) await settleRecreated(raw);
        return raw.family === 'mongo' ? renameLegacyMongo(raw as MongoEngine) : renameLegacySql(raw as SqlEngine);
      });
    }
    // After the rename: a table of 0.18's shape there now was written after it (an upgrade not finished, or a finished one).
    const aside = await setAside();
    const all = await keptTables(raw);
    if (all.length || aside) kept = { step: 'legacy-rename', state: aside || rename ? 'ran' : 'done', detail: { ...(rename ? asDetail(rename) : {}), ...(left.length ? { droppedIndexes: aside?.detail?.droppedIndexes ?? [] } : {}), ...(all.length ? { kept: all } : {}) } };
    // A 0.18 store whose upgrade began under 0.19: its new tables are format 1 (a 0.18 store built here is format 2).
    if (formatDue && named(FORMAT_2_STEP)) format = await runFormat('0.18');
    // A package whose 0.18 rows a step moves is built with the core (its data was in use), whatever `packages` names.
    for (const [table, pkg] of NEEDS) if (!packages.has(pkg) && (await legacyTableExists(raw, table)) && (await readLegacyPage(raw, table, undefined, 1)).rows.length) packages.add(pkg);
    // …and a journal-kept memory (`BasicMemory`'s `mem:<t>:…`, `SemanticMemory`'s `sem:<t>:log`, in any scope) is the
    // `memory` package's too: `legacy-threads` moves it into the thread's rows (a store whose only memory is
    // journal-kept failed there with "no such table" without it).
    if (!packages.has('memory') && (await hasJournalMemory(raw))) packages.add('memory');
    // The work store holds the queue's and the events' logs: a package is built when its namespaces hold rows.
    if (await legacyTableExists(raw, 'work_log')) {
      for await (const ns of legacyFirstKeys(raw, 'work_log')) {
        const pkg = WORK_PACKAGES.find(([p]) => ns === p || ns.startsWith(`${p}:`))?.[1];
        if (pkg) packages.add(pkg);
      }
    }
    // The work handle's own records (work.ts) are the `queue` package's tables.
    for (const table of ['work_log', 'work_kv'] as const) if ((await legacyTableExists(raw, table)) && (await readLegacyPage(raw, table, undefined, 1)).rows.length) packages.add('queue');
    // The scheduler's triggers are records of the root journal.
    if (!packages.has('scheduler') && (await legacyTableExists(raw, 'run_journal')) && (await readLegacyRange(raw, 'run_journal', 'sched:def:')).length) packages.add('scheduler');
    // The staff directory and trail are root-journal keys of today's journal user store.
    if (!packages.has('staff') && (await hasLegacyStaff(raw))) packages.add('staff');
    // The MCP pins are root and organization journal keys; their table is the `extension` package's.
    if (!packages.has('extension') && (await hasLegacyPins(raw))) packages.add('extension');
  } finally {
    await raw.close();
  }

  // 3. The build: the new schema, each table and index only if absent.
  const store = await openStore({ ...o, packages: [...packages] });
  try {
    const e = engineOf(store);
    const recorded = (await store.schema.readSteps()).filter((s) => s.state === 'done');
    const done = new Set(recorded.map((s) => s.step));
    // THE DEFERRED RECORDS of `legacy-runs`, from its own end record when an earlier call ran it (its detail is the
    // report this call would have): `legacy-drop` keeps the renamed tables on every call after a deferral, not only on
    // the call that ran `legacy-runs` (a kill between the two and a rerun must end where one uninterrupted call ends).
    const deferredOf = (detail: unknown): Record<string, number> => {
      const d = (detail && typeof detail === 'object' ? (detail as { deferred?: unknown }).deferred : undefined);
      return d && typeof d === 'object' ? (d as Record<string, number>) : {};
    };
    const runsRow = recorded.find((s) => s.step === 'legacy-runs');
    let runsDetail: unknown;
    try { runsDetail = runsRow?.detail ? JSON.parse(runsRow.detail) : undefined; } catch { runsDetail = undefined; }
    // The bookkeeping table the movers record into, before any of them runs (dropped by `legacy-journal-delete`).
    if (!done.has('legacy-journal-delete')) await ensureMovedKeysTable(e);
    if (rename) {
      await store.schema.recordStepEnd({ step: 'legacy-rename', outcome: 'done', detail: JSON.stringify(kept?.detail ?? rename) });
      steps.push(kept ?? { step: 'legacy-rename', state: 'ran', detail: asDetail(rename) });
    } else {
      steps.push(kept ?? { step: 'legacy-rename', state: 'done' });
    }
    const run: Record<Exclude<StoreUpgradeStep, 'legacy-rename'>, () => Promise<Record<string, unknown>>> = {
      // A 0.18 store's new tables were just built in this format (the open checked it): the step records that.
      'format-2': async () => ({ to: STORE_FORMAT, built: true }),
      'legacy-debt-notes': () => carryDebtNotes(store, e),
      'legacy-counters': async () => asDetail(await copyLegacyCounters(e)),
      'legacy-tombstones': async () => asDetail(await copyLegacyTombstones(e)),
      'legacy-runs': async () => asDetail(await moveLegacyRuns(e, store.keys)),
      'legacy-windows': async () => asDetail(await moveLegacyWindows(e, store.keys)),
      'legacy-sides': async () => asDetail(await moveLegacySides(e, store.keys)),
      'legacy-executions': async () => asDetail(await moveLegacyExecutions(e, store.keys)),
      'legacy-questions': async () => asDetail(await moveLegacyQuestions(e, store.keys)),
      'legacy-request-totals': async () => asDetail(await moveLegacyRequestTotals(e)),
      'legacy-threads': async () => asDetail(await moveLegacyThreads(e)),
      'legacy-vectors': async () => asDetail(await moveLegacyVectors(e)),
      'legacy-working-memory': async () => asDetail(await moveLegacyWorkingMemory(e)),
      'legacy-cache': async () => asDetail(await moveLegacyCache(e)),
      'legacy-jobs': async () => asDetail(await moveLegacyJobs(e)),
      // The work handle's own records ride on this step (after the queue's and the events'): work.ts.
      'legacy-events': async () => asDetail({ ...(await moveLegacyEvents(e)), work: await moveLegacyWork(e, store) }),
      'legacy-triggers': async () => asDetail(await moveLegacyTriggers(e, options.slotAfterCron ? { slotAfterCron: options.slotAfterCron } : {})),
      'legacy-metrics': async () => asDetail(await moveLegacyMetrics(e)),
      'legacy-organizations': async () => asDetail(await moveLegacyOrganizations(e)),
      'legacy-budget': async () => asDetail(await moveLegacyBudget(e)),
      'legacy-pricing': async () => asDetail(await moveLegacyPricing(e)),
      'legacy-policy': async () => asDetail(await moveLegacyPolicy(e)),
      'legacy-agents': async () => asDetail(await moveLegacyAgents(e)),
      'legacy-mcp-pins': async () => asDetail(await moveLegacyMcpPins(e)),
      'legacy-idem-ledger': async () => asDetail(await moveLegacyIdemLedger(e)),
      // The packages' kept records ride on this step (after `legacy-runs`): package-records.ts.
      'legacy-suggestions': async () => asDetail({ ...(await moveLegacySuggestions(e)), records: await moveLegacyPackageRecords(e) }),
      'legacy-staff': async () => asDetail(await moveLegacyStaff(e)),
      // The 0.18 work store's moved rows go with the journal's (work.ts, `clearLegacyWork`).
      'legacy-journal-delete': async () => asDetail({ ...(await deleteMovedJournalKeys(e)), work: await clearLegacyWork(e) }),
      'legacy-drop': () => dropLegacy(e),
    };
    let deferred: Record<string, number> = deferredOf(runsDetail);
    for (const step of STORE_UPGRADE_STEPS) {
      if (step === 'legacy-rename') continue;
      // `format-2` ran above on the raw connection (a store in format 1).
      if (step === FORMAT_2_STEP && format) { steps.push(format); continue; }
      if (done.has(step)) { steps.push({ step, state: 'done' }); continue; }
      if (!named(step) || (step === 'legacy-drop' && Object.keys(deferred).length > 0)) { steps.push({ step, state: 'skipped' }); continue; }
      // Nothing is deleted or dropped while a step that reads it is not done (by an earlier call or this one): the
      // journal rows by `legacy-journal-delete`, the renamed tables by `legacy-drop`.
      if ((step === 'legacy-journal-delete' || step === 'legacy-drop') && steps.some((x) => x.step !== 'legacy-rename' && x.step !== FORMAT_2_STEP && x.step !== 'legacy-journal-delete' && x.state === 'skipped')) { steps.push({ step, state: 'skipped' }); continue; }
      let detail: Record<string, unknown>;
      try {
        detail = await wrap(step, run[step]);
        if (step === 'legacy-runs') deferred = deferredOf(detail);
      } catch (error) {
        await store.schema.recordStepEnd({ step, outcome: 'failed', error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
        throw new UpgradeFailedFrom018Error(step, { from: '0.18', steps }, error);
      }
      await store.schema.recordStepEnd({ step, outcome: 'done', detail: JSON.stringify(detail) });
      steps.push({ step, state: 'ran', detail });
    }
    return { from: '0.18', steps };
  } finally {
    await store.close();
  }
}

/** THE DRY RUN (see the file's head): read only, on the raw connection. */
async function dryRun(o: OpenStoreOptions, hmacKey: HmacKeyReport): Promise<StoreUpgradeDryRun> {
  const raw = await openEngine(o);
  try {
    // `format-2` by the recorded format first (its record may be done while the format is not moved yet: a kill between
    // them), then by its record (a 0.18 store's upgrade records it after the build).
    const due = await format2Due(raw);
    const format = { step: FORMAT_2_STEP, state: !due && (await stepStateRaw(raw, FORMAT_2_STEP)) === 'done' ? 'done' as const : 'pending' as const };
    const renamed = (await stepStateRaw(raw, 'legacy-rename')) === 'done';
    const old = (await legacyTableExists(raw, 'run_journal')) || (await tables018(raw)).size > 0;
    const moved = await anyLegacyTable(raw);
    const none = { from: 'none' as const, dryRun: true as const, hmacKey, steps: [], legacyRows: {}, leftIndexes: [], obstacles: due ? await format2Obstacles(raw) : [], dropByDefault: true as const };
    // Tables a 0.18 process wrote into a store of this version (stray.ts): set aside by a real run, so listed.
    const recorded = typeof (await recordedFormat(raw)) === 'number';
    // …or, before the rename's record, beside a renamed table (recreated.ts): refused here as a real run refuses it.
    const shaped = recorded && (old || renamed) ? await strayTables(raw) : !renamed && moved ? await recreatedTables(raw) : [];
    if (recorded) refuseReplacedCore(raw.family === 'mongo' ? 'MongoDB' : raw.dialect.name, shaped);
    if (!renamed && moved) await refuseUnclearRecreated(raw, shaped);
    const strays = await withRows(raw, shaped);
    const left = recorded ? (await leftIndexes(raw)).map((i) => i.name) : [];
    const strayRows: Record<string, number> = {};
    for (const t of strays) strayRows[t.slice('gnl_'.length)] = await countRows(raw, t);
    if (!renamed && !moved && (!old || (recorded && (strays.length > 0 || (await only018Leftovers(raw)))))) {
      const steps = [...(strays.length || left.length ? [{ step: 'legacy-rename' as const, state: 'pending' as const }] : []), ...(due ? [format] : [])];
      return steps.length ? { ...none, from: '0.19', steps, legacyRows: strayRows, leftIndexes: left } : none;
    }
    if (!renamed && !moved) await gate018(raw);
    const steps: Array<{ step: StoreUpgradeStep; state: 'done' | 'pending' }> = [];
    for (const step of STORE_UPGRADE_STEPS) steps.push(step === FORMAT_2_STEP ? format : step === 'legacy-rename' && (strays.length || left.length) ? { step, state: 'pending' } : { step, state: (await stepStateRaw(raw, step)) === 'done' ? 'done' : 'pending' });
    const legacyRows: Record<string, number> = {};
    for (const t of Object.keys(LEGACY_TABLES) as LegacyTable[]) {
      if (!(await legacyTableExists(raw, t))) continue;
      let n = 0;
      let after: unknown[] | undefined;
      do { const page = await readLegacyPage(raw, t, after); n += page.rows.length; after = page.next; } while (after !== undefined);
      legacyRows[t] = n;
    }
    for (const [t, n] of Object.entries(strayRows)) legacyRows[t] = (legacyRows[t] ?? 0) + n;
    return { from: '0.18', dryRun: true, hmacKey, steps, legacyRows, leftIndexes: left, obstacles: none.obstacles, dropByDefault: true };
  } finally {
    await raw.close();
  }
}

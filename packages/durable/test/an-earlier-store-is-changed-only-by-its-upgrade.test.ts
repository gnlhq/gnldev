// What the upgrade promises about WHEN a store changes, on a store an earlier version wrote:
//
//   W1 opening a store of an earlier release, asking any of its ports, `init`, a dry run and an `upgrade` call that is refused
//      change nothing — the refusal says "Nothing was created or changed", and so it is;
//   W2 a refused store says one thing — the refusal, with its one way out — and not, before it, advice about a store it will not serve;
//   W3 a process that opened a 0.18 store and was refused serves it once another has upgraded it;
//   W4 a step name of 0.18's chain is refused by `upgrade({ only })` (the new upgrade has other steps; CHANGELOG: "The upgrade's
//      steps are new; 0.18's step names are refused");
//   W5 a store with nothing in it has nothing to upgrade, and asking creates nothing.
//
// The earlier store is 0.10.0's, as its Sqlite file holds its schema (SQLITE_0100 — read out of a file the published
// @gnldev/durable@0.10.0 created), with rows as 0.10.0 writes them; and a 0.18 world written by the published 0.18.0 (legacy-018.ts).
// Dropped with their CHANGELOG lines: the 0.10.0 → this version chain (W3 "after upgrade() the file is a new file", W4 "a step named alone is
// refused with every step it waits on", W6 "the run-status step is reached through upgrade() only"): "`gnl upgrade` upgrades from 0.18 only.
// A store written by an earlier release is refused with 'upgrade to 0.18 first'" and "The upgrade's steps are new; 0.18's step names are
// refused" — `run-status`, `schema`, `thread-records`, `run-tombstones`, `relations`, `runUpgrade` and the old step methods no longer exist.
// Postgres runs on a real server with GNL_PG_URL (pg-mem cannot hold the store). packages/upgrade-tests opens files the real 0.10.0 wrote.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';
import { InMemoryStorage, toJournal, admitThreadRun, user, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { serialize } from '../src/serialize.js';
import { TEST_KEY } from './store/harness.js';
import { write018 } from './store/upgrade/fixture.js';
import { seedModelStep } from './store-seed.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };
const PG_URL = process.env.GNL_PG_URL;

const ends: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const e of ends.splice(0).reverse()) await e(); });

/** The schema of a Sqlite file @gnldev/durable@0.10.0 creates, as `sqlite_master` holds it. */
const SQLITE_0100 = `
CREATE TABLE gnl_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE gnl_run_journal (
  key TEXT PRIMARY KEY, run_id TEXT, kind TEXT, suspended INTEGER NOT NULL DEFAULT 0,
  value TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX gnl_run_journal_run ON gnl_run_journal (run_id, created_at);
CREATE TABLE gnl_runs (
  run_id TEXT PRIMARY KEY, model_steps INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0, suspended_count INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0, canceled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX gnl_runs_created ON gnl_runs (created_at, run_id);
CREATE INDEX gnl_runs_updated ON gnl_runs (updated_at);
CREATE TABLE gnl_counters (key TEXT NOT NULL, field TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY (key, field));
CREATE TABLE gnl_threads (
  id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, title TEXT, parent_thread_id TEXT,
  metadata TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX gnl_threads_res ON gnl_threads (resource_id, updated_at);
CREATE TABLE gnl_messages (
  thread_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT,
  embedding TEXT, metadata TEXT, ts INTEGER NOT NULL, message TEXT NOT NULL,
  PRIMARY KEY (thread_id, seq)
);
CREATE TABLE gnl_working_memory (scope_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE gnl_observations (thread_id TEXT PRIMARY KEY, obs TEXT NOT NULL);
CREATE TABLE gnl_message_batches (thread_id TEXT NOT NULL, batch_key TEXT NOT NULL, seq_from INTEGER NOT NULL, seq_to INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (thread_id, batch_key));
CREATE TABLE gnl_vectors (id TEXT PRIMARY KEY, text TEXT NOT NULL, embedding TEXT NOT NULL, metadata TEXT, namespace TEXT, owner TEXT, shared INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX gnl_vectors_doc ON gnl_vectors ((CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.json.__gnlDoc') END));
CREATE TABLE gnl_work_log (ns TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ns, id));
CREATE INDEX gnl_work_log_ns ON gnl_work_log (ns, ts);
CREATE TABLE gnl_work_seq (ns TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE gnl_work_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE gnl_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER);
CREATE INDEX gnl_work_log_seq ON gnl_work_log (ns, seq, ts, id);
CREATE TRIGGER gnl_work_log_number AFTER INSERT ON gnl_work_log WHEN NEW.seq = 0
BEGIN
  INSERT OR IGNORE INTO gnl_work_seq (ns, seq) VALUES (NEW.ns, 0);
  UPDATE gnl_work_seq SET seq = seq + 1 WHERE ns = NEW.ns;
  UPDATE gnl_work_log SET seq = (SELECT seq FROM gnl_work_seq WHERE ns = NEW.ns) WHERE rowid = NEW.rowid;
END;
INSERT INTO gnl_meta (k, v) VALUES ('schema_version', '1');
`;

/** Three runs as 0.10.0 writes them (its `:input` row carries no run id): ayse's completed one on t1, a suspended and a failed one on t2. */
const RUNS_0100: Array<{ id: string; thread: string; who: string; suspended: number; failed: number }> = [
  { id: 'r1', thread: 't1', who: 'ayse', suspended: 0, failed: 0 },
  { id: 'r2', thread: 't2', who: 'bora', suspended: 1, failed: 0 },
  { id: 'r3', thread: 't2', who: 'bora', suspended: 0, failed: 1 },
];

function sqlite0100(): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-0100-'));
  const file = join(dir, 'runs.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SQLITE_0100);
  RUNS_0100.forEach((r, i) => {
    const at = 1000 + i * 10;
    db.prepare(`INSERT INTO gnl_run_journal (key, run_id, kind, suspended, value, created_at) VALUES (?, NULL, NULL, 0, ?, ?)`)
      .run(`${r.id}:input`, serialize({ _v: 1, threadId: r.thread, resourceId: r.who }), at);
    db.prepare(`INSERT INTO gnl_run_journal (key, run_id, kind, suspended, value, created_at) VALUES (?, ?, 'model', 0, ?, ?)`)
      .run(`${r.id}:model:0`, r.id, serialize({ text: 'x' }), at + 1);
    db.prepare(`INSERT INTO gnl_runs (run_id, model_steps, suspended, suspended_count, failed, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?)`)
      .run(r.id, r.suspended, r.suspended, r.failed, at, at + 1);
  });
  db.close();
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  return { file, dir };
}

/** Everything a Sqlite file holds: every schema object's text, every table's columns, every row. */
function sqliteSnapshot(file: string): string {
  const db = new DatabaseSync(file);
  try {
    const objects = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all() as Array<{ type: string; name: string }>;
    const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
    return JSON.stringify({
      objects,
      tables: Object.fromEntries(tables.map((t) => [t, {
        columns: db.prepare(`PRAGMA table_info("${t}")`).all(),
        rows: db.prepare(`SELECT * FROM "${t}" ORDER BY 1`).all(),
      }])),
    });
  } finally {
    db.close();
  }
}

/** Every call a refused store must refuse — one per port, and `init`. */
async function askEveryPort(s: Storage): Promise<string[]> {
  const asked: Array<[string, () => Promise<unknown>]> = [
    ['init', async () => s.init?.()],
    ['runs.listRuns', () => s.runs.listRuns()],
    ['memory.getThread', async () => s.memory?.getThread('t1')],
    ['work.read', async () => s.work?.read('k')],
    ['cache.get', async () => s.cache?.get('k')],
  ];
  const answered: string[] = [];
  for (const [name, f] of asked) {
    const e = await f().then(() => undefined, (x: Error) => x);
    if (!e || !refusal.test(e.message)) answered.push(`${name}: ${e?.message ?? 'answered'}`);
  }
  return answered;
}

const refusal = /holds tables of @gnldev\/durable 0\.18/;

describe('W1/W2 — Sqlite: a 0.10.0 file is changed only by an upgrade step that runs', () => {
  it('opening it, every port, init, a dry run and a refused `only` leave every byte of its schema and rows as they were — and the refusal alone is said', async () => {
    const { file } = sqlite0100();
    const before = sqliteSnapshot(file);
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warned.push(a.join(' ')); });
    const s = new SqliteStorage(file);
    expect(await askEveryPort(s)).toEqual([]);
    await expect(s.upgrade({ dryRun: true })).rejects.toThrow(/Upgrade to 0\.18 first/);
    await expect(s.upgrade({ only: ['legacy-runs'] })).rejects.toThrow(/needs the steps before it done first[\s\S]*Nothing was written/);
    await s.close();
    expect(sqliteSnapshot(file)).toEqual(before);
    expect(warned, 'the refusal is the only thing said').toEqual([]);
  });

  it('the refusal says nothing was changed and names the one way out', async () => {
    const { file } = sqlite0100();
    const s = new SqliteStorage(file);
    const e = await s.runs.listRuns().then(() => undefined, (x: Error) => x);
    expect(e?.message).toMatch(/Nothing was created or changed/);
    expect(e?.message).toMatch(/Run `gnl upgrade` once/);
    await s.close();
  });

  it('W3: a process that opened a 0.18 file and was refused serves it once another has upgraded it', async () => {
    // The 0.18 world is written by the published 0.18.0 (a run's model step), then upgraded by a second process.
    const file = await write018(async (j) => { await j.put('r1:model:0', { text: 'x' }); });
    const had = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = TEST_KEY;
    try {
      const early = new SqliteStorage(file);
      await expect(early.runs.listRuns()).rejects.toThrow(refusal);
      const other = new SqliteStorage(file);
      await other.upgrade();
      await other.close();
      const j = toJournal(early.runs);
      expect((await j.readRun('r1')).map((e: { key: string }) => e.key)).toEqual(['r1:model:0']);
      await seedModelStep(j, 'r1', { content: [{ type: 'text', text: 'y' }], finishReason: 'stop' }, { step: 1, end: 'none' });
      expect((await j.readRun('r1')).map((e: { key: string }) => e.key)).toEqual(['r1:model:0', 'r1:model:1']);
      await early.close();
    } finally {
      if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had;
    }
  });

  it('W4: a step name of 0.18\'s chain is refused by upgrade({ only }), naming the steps the store has', async () => {
    const file = await write018(async (j) => { await j.put('r1:model:0', { text: 'x' }); });
    const had = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = TEST_KEY;
    try {
      const s = new SqliteStorage(file);
      for (const step of ['run-status', 'schema', 'thread-records', 'run-tombstones', 'relations', 'verify-relations']) {
        const e = await s.upgrade({ only: [step] as never }).then(() => undefined, (x: Error) => x);
        expect(e?.message, step).toMatch(new RegExp(`'${step}' is not a step of this store`));
        expect(e?.message, step).toContain('legacy-runs');
      }
      await s.close();
    } finally {
      if (had === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = had;
    }
  });
});

// ── Postgres ───────────────────────────────────────────────────────────────────────────────────────
// A real server only: pg-mem cannot hold the store (`this Postgres pool is pg-mem, which cannot hold the store`, CHANGELOG), so the
// pg-mem cell moved here; the 0.10-run-format cell (W1, real server) is carried by the Sqlite cells above and packages/upgrade-tests.
describe.runIf(PG_URL)('W5 — Postgres (real)', () => {
  it('W5: a database with no store has nothing to upgrade, and neither a dry run nor upgrade() creates one', async () => {
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    const name = `cpm_w_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL!); u.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    pool.on('error', () => {});
    ends.push(async () => { await pool.end().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    const sql = async (t: string) => (await pool.query(t)).rows;
    const s = new PostgresStorage({ pool });
    const dry = await s.upgrade({ dryRun: true });
    expect(dry.steps.filter((x) => x.pending).map((x) => x.name)).toEqual([]);
    const ran = await s.upgrade();
    expect(ran.steps.filter((x) => x.ran || x.pending).map((x) => x.name)).toEqual([]);
    expect(await sql(`SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'gnl%'`)).toEqual([]);
    // Its first boot creates it as this version's, with nothing left to upgrade.
    await s.init();
    expect((await s.upgrade({ dryRun: true })).steps.filter((x) => x.pending).map((x) => x.name)).toEqual([]);
  });
});

describe('W5 — a store with nothing to upgrade says so', () => {
  const stores: Array<[string, () => Storage]> = [
    ['InMemory', () => new InMemoryStorage()],
    ['Sqlite', () => {
      const dir = mkdtempSync(join(tmpdir(), 'gnl-w5-'));
      ends.push(() => rmSync(dir, { recursive: true, force: true }));
      return new SqliteStorage(join(dir, 'runs.db'));
    }],
  ];
  for (const [name, make] of stores) {
    it(`${name}: new, and after this version's first run on a thread — nothing pending`, async () => {
      const s = make();
      await s.init?.();
      expect((await s.upgrade!({ dryRun: true })).steps.filter((x) => x.pending).map((x) => x.name)).toEqual([]);
      const j = toJournal(s.runs);
      await admitThreadRun(j, undefined, 't1', user('ayse'));
      // A run on the thread and its first model step are the store's rows (the journal's `put` of `:input` / `:model:0` is gone).
      await seedModelStep(j, 'r1', { content: [{ type: 'text', text: 'x' }], finishReason: 'stop' }, { threadId: 't1', caller: user('ayse'), end: 'none' });
      expect((await s.upgrade!({ dryRun: true })).steps.filter((x) => x.pending).map((x) => x.name)).toEqual([]);
      await s.close?.();
    });
  }
});

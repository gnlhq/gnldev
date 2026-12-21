// Shared by every upgrade test: copy a fixture, ask the current code to upgrade it (a store older than 0.18 is refused),
// and scan files raw.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { providerIdOf, registerUpgradeSteps, type UpgradeStepFactory } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';

// Through require: vite resolves a static `node:sqlite` import as a file called `sqlite` and fails.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const FIXTURES_090 = fileURLToPath(new URL('../fixtures/0.9.0/', import.meta.url));

/** What 0.9.0 did while writing the fixtures (written by the generator beside them). */
export const notes090: Record<string, any> = JSON.parse(readFileSync(join(FIXTURES_090, 'notes-sqlite.json'), 'utf8')).notes;

const opened: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!();
});

/** The file's schema and every row of every table, as one text (what a refused upgrade must leave as it was). */
function contentOf(path: string): string {
  const db = new DatabaseSync(path);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
    return JSON.stringify([schemaOf(path), tables.map(({ name }) => [name, (() => { const q = db.prepare(`SELECT * FROM "${name}"`); q.setReadBigInts(true); return q.all() as unknown[]; })().map((r) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v)))])]);
  } finally { db.close(); }
}

/**
 * What today's upgrade says about an older store. A file written by 0.9.0, 0.10.0 or 0.16.0 is not upgraded by this version:
 * `storage.upgrade()` refuses it ("Upgrade to 0.18 first") before anything is written. Copies `fixtures/<version>/<file>`,
 * asks for the upgrade, and returns the refusal's text and whether the file's schema or rows changed (opening it in WAL mode changes bytes, not content). Removed after each test.
 */
export async function askUpgrade(file: string, version: '0.9.0' | '0.10.0' | '0.16.0' = '0.9.0'): Promise<{ path: string; refusal: string | undefined; unchanged: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-'));
  const path = join(dir, file);
  copyFileSync(join(FIXTURES_090, '..', version, file), path);
  const before = contentOf(path);
  const storage = new SqliteStorage(path);
  opened.push(async () => { await storage.close().catch(() => undefined); rmSync(dir, { recursive: true, force: true }); });
  let refusal: string | undefined;
  try { await storage.upgrade(); } catch (e) { refusal = String((e as Error)?.message ?? e); }
  await storage.close().catch(() => undefined);
  return { path, refusal, unchanged: contentOf(path) === before };
}

/**
 * The published 0.18.0 (GNL_018_ROOT, an install from generate/load-0.18.0.mjs). A store older than 0.18 reaches this version only
 * through the documented chain (CHANGELOG, "`gnl upgrade` upgrades from 0.18 only": "run 0.18's `gnl upgrade`, then this
 * release's"), so every test that reads such a store after the upgrade needs it; without it those tests skip, as the other
 * older-process tests here do (CI installs it).
 */
export const ROOT_018 = process.env.GNL_018_ROOT;
/** `describe`, skipped without the published 0.18.0 (see ROOT_018). */
export const describeChain: typeof describe = (ROOT_018 ? describe : describe.skip) as typeof describe;

export interface OpenedFixture {
  /** The temp copy. The committed fixture is never written to. */
  path: string;
  /** This version's storage on the upgraded file. */
  storage: SqliteStorage;
  /** A second process opening the same file (what a restart does). */
  reopen(): SqliteStorage;
  /** The steps 0.18's upgrade ran, then the steps this version's upgrade ran. */
  steps018: Array<{ name: string; ran: boolean; error: unknown }>;
  stepsNow: Array<{ name: string; ran: boolean; detail?: Record<string, unknown> }>;
}

/** Runs the published 0.18.0's own upgrade on `path` in a child process (the first half of the chain). */
export function upgradeWith018(path: string): Array<{ name: string; ran: boolean; error: unknown }> {
  if (!ROOT_018) throw new Error('GNL_018_ROOT is not set: the chain from an older store needs the published 0.18.0');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./upgrade-018.mjs', import.meta.url)), path], {
    env: { ...process.env, GNL_018_ROOT: ROOT_018 }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const line = out.trim().split('\n').pop()!;
  return JSON.parse(line);
}

/**
 * Copies `fixtures/<version>/<file>` to a temp dir and brings it to this version the documented way: 0.18's `gnl upgrade`
 * (the published 0.18.0, a child process), then this version's `storage.upgrade()` — every step, as `gnl upgrade` runs them.
 * Returns this version's storage on the file. Closed and removed after each test.
 */
export async function openFixture(file: string, version: '0.9.0' | '0.10.0' | '0.16.0' = '0.9.0', steps: readonly UpgradeStepFactory[] = []): Promise<OpenedFixture> {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-'));
  const path = join(dir, file);
  copyFileSync(join(FIXTURES_090, '..', version, file), path);
  const all: SqliteStorage[] = [];
  opened.push(async () => { for (const s of all) await s.close().catch(() => undefined); rmSync(dir, { recursive: true, force: true }); });
  const open = (): SqliteStorage => { const s = new SqliteStorage(path); all.push(s); return s; };
  const steps018 = upgradeWith018(path);
  // `steps`: the packages' upgrade steps the app registers (`registerUpgradeSteps(storage, [schedulerUpgrade])`), as its `gnl upgrade` runs them.
  const first = steps.length ? registerUpgradeSteps(open(), steps) : open();
  const stepsNow = (await first.upgrade()).steps.map((s) => ({ name: s.name, ran: s.ran, ...(s.detail ? { detail: s.detail as Record<string, unknown> } : {}) }));
  return { path, storage: first, reopen: open, steps018, stepsNow };
}

/**
 * `openFixture` with the database files the app uses: today one, the configured file (the store lives in it, no side
 * database: CHANGELOG, "The store lives in the configured database"). A scan for what a person left behind covers it.
 */
export async function openUpgraded(file: string, version: '0.9.0' | '0.10.0' | '0.16.0' = '0.9.0'): Promise<OpenedFixture & { files: string[] }> {
  const f = await openFixture(file, version);
  return { ...f, files: [f.path] };
}

/**
 * The migration contract through the chain, the same for every fixture: 0.18's upgrade and then this version's bring the file
 * to this version's schema; a second open and a second upgrade (a restart, another process) run no step and change nothing.
 */
export function itMigrates(file: string, version: '0.9.0' | '0.10.0' | '0.16.0' = '0.9.0'): void {
  it(`${version}/${file}: 0.18's upgrade, then this version's, migrate it once; a second open and upgrade change nothing`, async () => {
    const f = await openFixture(file, version);
    expect(f.steps018.filter((s) => s.error), JSON.stringify(f.steps018)).toEqual([]);
    expect(f.stepsNow.length, 'this version ran no step').toBeGreaterThan(0);
    // `checkSchema` is gone (CHANGELOG: "the store's schema is created and checked by the store itself"): the upgraded file
    // holds every table, index and trigger this version creates on a fresh database. (0.18's tables the upgrade does not drop
    // stay, holding what it did not move: CHANGELOG, "A row the upgrade does not move ... stays where it was".)
    expect(schemaOf(f.path)).toEqual(expect.arrayContaining(await freshSchema()));
    const first = contentOf(f.path);
    const again = await f.reopen().upgrade();
    expect(again.steps.filter((s) => s.ran).map((s) => s.name), 'a second upgrade ran a step').toEqual([]);
    expect(contentOf(f.path) === first, 'a second open and upgrade changed the file').toBe(true);
  });
}

/** The schema this version creates on a fresh SQLite database. */
async function freshSchema(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-fresh-'));
  const path = join(dir, 'fresh.db');
  const s = new SqliteStorage(path);
  try { await s.init(); } finally { await s.close().catch(() => undefined); }
  try { return schemaOf(path); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Copies `fixtures/0.9.0/<file>` to a temp dir as 0.9.0 left it — no step run. Removed after each test. */
export function copyFixture(file: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-'));
  const path = join(dir, file);
  copyFileSync(join(FIXTURES_090, file), path);
  opened.push(async () => { rmSync(dir, { recursive: true, force: true }); });
  return path;
}

/** Every row, in every table of the file, with a text column containing `needle` — `table[first column]: column=value`. */
export function rowsContaining(path: string, needle: string): string[] {
  const db = new DatabaseSync(path);
  try {
    const out: string[] = [];
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const cols = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).map((c) => c.name);
      for (const row of db.prepare(`SELECT * FROM "${name}"`).all() as Array<Record<string, unknown>>) {
        for (const c of cols) {
          const v = row[c];
          if (typeof v === 'string' && v.includes(needle)) out.push(`${name}[${String(row[cols[0]!])}]: ${c}=${v.length > 160 ? `${v.slice(0, 160)}…` : v}`);
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
}

/** The schema as SQLite records it, for comparing two opens. */
export function schemaOf(path: string): string[] {
  const db = new DatabaseSync(path);
  try {
    return (db.prepare("SELECT type || ' ' || name || ' ' || coalesce(sql, '') AS s FROM sqlite_master ORDER BY type, name").all() as Array<{ s: string }>).map((r) => r.s);
  } finally {
    db.close();
  }
}

/** Raw rows of one query against the file. */
export function rawQuery<T = Record<string, unknown>>(path: string, sql: string, ...params: Array<string | number>): T[] {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

/** The contract for a file an earlier release wrote: the upgrade refuses it with "Upgrade to 0.18 first", and writes nothing. */
export function itIsRefused(file: string, version: '0.9.0' | '0.10.0' | '0.16.0' = '0.9.0'): void {
  it(`${version}/${file}: the upgrade is refused ("Upgrade to 0.18 first") and the file is left as it was`, async () => {
    const r = await askUpgrade(file, version);
    expect(r.refusal, 'the upgrade was not refused').toMatch(/Upgrade to 0\.18 first/);
    expect(r.unchanged, 'the refused upgrade wrote to the file').toBe(true);
  });
}

/**
 * `value` with every string in it put back to the id the provider issued (`providerIdOf`): a tool-call id
 * this version writes carries a `.gnl-…` suffix that a store written by an older version does not have, and
 * what the two stores are compared on is the call, not that suffix. Old records are not rewritten.
 */
export function providerIds<T>(value: T): T {
  if (typeof value === 'string') return providerIdOf(value) as T;
  if (Array.isArray(value)) return value.map(providerIds) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [providerIdOf(k), providerIds(v)])) as T;
  return value;
}

/** Every row in every database file of `files` with a text column containing `needle` — `rowsContaining` over each file the app uses, the file's name first. */
export function rowsContainingIn(files: readonly string[], needle: string): string[] {
  return files.flatMap((f) => (existsSync(f) ? rowsContaining(f, needle).map((r) => `${basename(f)} ${r}`) : []));
}

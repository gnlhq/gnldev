// Fixtures for the upgrade-gate tests: real stores on disk / Postgres, a way to open them in a FRESH process, and a way
// to make a store look the way a 0.18 store looks — a store WITHOUT the marker that says "the run-tombstones step is done".
//
// The marker is whatever this version writes when it creates a store (a row of one of the store's own tables). Its name
// and place are the implementation's choice, so the fixture does not assume them: it FINDS the marker by elimination —
// take a store this version just created, delete its rows one at a time from a copy, and see which deletion makes a
// fresh process refuse its first birth with the run-tombstones instruction. If no row does, the store has no marker.
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir, removeNow } from './tmp.js';
import { createInterface } from 'node:readline';

const here = __dirname;
const PROC = join(here, 'first-birth-proc.ts');
const durableRequire = createRequire(join(here, '..', '..', 'package.json'));
export const PG_URL = process.env.GNL_PG_URL;

export interface Birth { id: string; statements: number; error: string | null }

const procEnv = (kind: string, url: string, extra: Record<string, string> = {}) => ({ ...process.env, STORE: kind, URL: url, ...extra });
const spawnProc = (env: Record<string, string | undefined>) => spawn(process.execPath, ['--import', 'tsx', PROC], { env: env as never, cwd: join(here, '..', '..') });

/** A fresh process: opens the store, gives birth to one run, says what it cost and how it ended. */
export function freshBirth(kind: string, url: string, id = `probe-${Math.random().toString(36).slice(2, 8)}`): Promise<Birth> {
  return new Promise((resolve, reject) => {
    const c = spawnProc(procEnv(kind, url, { MODE: 'once', ID: id }));
    let out = '';
    c.stdout!.on('data', (b: Buffer) => { out += b.toString(); });
    c.stderr!.on('data', (b: Buffer) => { out += b.toString(); });
    const timer = setTimeout(() => c.kill('SIGKILL'), 120_000);
    c.on('close', () => {
      clearTimeout(timer);
      const line = out.split('\n').find((l) => l.startsWith('RESULT '));
      line ? resolve(JSON.parse(line.slice(7))) : reject(new Error(`no answer from the child process: ${out.slice(-400)}`));
    });
  });
}

/** A process that stays up and answers `birth <id>` lines: the same process, the same cache, across an upgrade run elsewhere. */
export function longLivedProcess(kind: string, url: string): { birth(id: string): Promise<Birth>; quit(): Promise<void> } {
  const c: ChildProcess = spawnProc(procEnv(kind, url, { MODE: 'loop' }));
  const waiting: Array<(b: Birth) => void> = [];
  createInterface({ input: c.stdout! }).on('line', (l) => { if (l.startsWith('RESULT ')) waiting.shift()?.(JSON.parse(l.slice(7))); });
  const exited = new Promise<void>((r) => c.on('close', () => r()));
  return {
    birth: (id) => new Promise((resolve) => { waiting.push(resolve); c.stdin!.write(`birth ${id}\n`); }),
    quit: async () => { c.stdin!.write('quit\n'); const t = setTimeout(() => c.kill('SIGKILL'), 20_000); await exited; clearTimeout(t); },
  };
}

// ── rows of a store, and deleting one ────────────────────────────────────────────────────────────────
export interface Row { table: string; first: unknown; firstCol: string }
const sqliteDb = (file: string) => { const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite'); return new DatabaseSync(file); };

export async function dumpRows(kind: string, url: string): Promise<Row[]> {
  const out: Row[] = [];
  if (kind === 'sqlite') {
    const db = sqliteDb(url);
    try {
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'gnl_%'").all() as Array<{ name: string }>) {
        for (const r of db.prepare(`SELECT * FROM "${t.name}"`).all() as Array<Record<string, unknown>>) { const col = Object.keys(r)[0]!; out.push({ table: t.name, first: r[col], firstCol: col }); }
      }
    } finally { db.close(); }
  } else {
    const pg = durableRequire('pg');
    const c = new pg.Client({ connectionString: url }); await c.connect();
    try {
      for (const t of (await c.query("SELECT table_name n FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'gnl_%'")).rows) {
        for (const r of (await c.query(`SELECT * FROM "${t.n}"`)).rows) { const col = Object.keys(r)[0]!; out.push({ table: t.n, first: r[col], firstCol: col }); }
      }
    } finally { await c.end(); }
  }
  return out;
}

export async function deleteRows(kind: string, url: string, row: Row): Promise<number> {
  if (kind === 'sqlite') {
    const db = sqliteDb(url);
    try { return Number(db.prepare(`DELETE FROM "${row.table}" WHERE "${row.firstCol}" IS ?`).run(row.first as never).changes); } finally { db.close(); }
  }
  const pg = durableRequire('pg');
  const c = new pg.Client({ connectionString: url }); await c.connect();
  try { return (await c.query(`DELETE FROM "${row.table}" WHERE "${row.firstCol}" IS NOT DISTINCT FROM $1`, [row.first])).rowCount ?? 0; } finally { await c.end(); }
}

// ── stores, as places ────────────────────────────────────────────────────────────────────────────────
export interface Place { kind: string; url: string; clone(): Promise<Place>; drop(): Promise<void> }
let admin: any;
export async function pgAdmin() {
  if (admin) return admin;
  admin = new (durableRequire('pg').Client)({ connectionString: PG_URL }); await admin.connect();
  return admin;
}
export async function closeAdmin() { if (admin) { await admin.end().catch(() => undefined); admin = undefined; } }

export async function newPlace(kind: 'sqlite' | 'pg'): Promise<Place> {
  if (kind === 'sqlite') {
    const dir = tmpDir('gate');
    const mk = (file: string, own: boolean): Place => ({ kind: 'sqlite', url: file, clone: async () => { const f = join(dir, `c${Math.random().toString(36).slice(2, 8)}.db`); copyFileSync(file, f); for (const ext of ['-wal', '-shm']) { try { copyFileSync(file + ext, f + ext); } catch { /* no such file */ } } return mk(f, true); }, drop: async () => { if (own) for (const ext of ['', '-wal', '-shm']) removeNow(file + ext); else removeNow(dir); } });
    return mk(join(dir, 'main.db'), false);
  }
  const a = await pgAdmin();
  const mk = (name: string): Place => {
    const u = new URL(PG_URL!); u.pathname = `/${name}`;
    return { kind: 'pg', url: u.toString(), clone: async () => { const n = `k7a_g_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`; await a.query(`CREATE DATABASE ${n} TEMPLATE ${name}`); return mk(n); }, drop: async () => { await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined); } };
  };
  const name = `k7a_g_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await a.query(`CREATE DATABASE ${name}`);
  return mk(name);
}

const found = new Map<string, Promise<Row | undefined>>();
/** The row of a store this version just created that says "the run-tombstones step is done", or undefined when it writes none. */
export function findMarker(kind: 'sqlite' | 'pg'): Promise<Row | undefined> {
  if (!found.has(kind)) found.set(kind, (async () => {
    const template = await newPlace(kind);
    try {
      await freshBirth(template.kind, template.url, 'marker-probe'); // creates the store as this version creates it, and serves one birth
      for (const row of await dumpRows(template.kind, template.url)) {
        const copy = await template.clone();
        try {
          await deleteRows(copy.kind, copy.url, row);
          const b = await freshBirth(copy.kind, copy.url, 'marker-probe-2');
          if (b.error && /run-tombstones/.test(b.error)) return row;
        } finally { await copy.drop(); }
      }
      return undefined;
    } finally { await template.drop(); }
  })());
  return found.get(kind)!;
}

/**
 * "Make this store look like 0.18 left it": the ONE place a test builds such a store. `write` puts the 0.18 tombstones
 * (`<runId>:swept`) the test wants, through whatever journal the test already holds; then the "current" marker — the row
 * this version writes to say the run-tombstones step is done — is removed IF one exists. Works on both sides of the change:
 * where no version writes a marker the search finds none and this proceeds (a store holding a 0.18 tombstone is due by its
 * contents); where one does, it is found by elimination (a fresh process asked to give birth, on a copy missing that row,
 * refuses with the run-tombstones instruction — said at open, at the first ask of the gate, or at the birth) and removed.
 * `requireMarker` makes a missing marker an error saying so (the cell that asserts a marker exists).
 * Call it AFTER every birth the test needs: a store that looks like 0.18's serves none.
 */
export async function makeLike018(kind: string, url: string, opts: { write?: () => Promise<void>; requireMarker?: boolean } = {}): Promise<void> {
  const k = kind === 'sqlite' ? 'sqlite' : 'pg';
  if (opts.write) await opts.write();
  const marker = await findMarker(k);
  if (marker) await deleteRows(k, url, marker);
  else if (opts.requireMarker) throw new Error('no marker: a store this version creates carries none — no row of it, removed on a copy, makes a fresh process refuse its first birth with the run-tombstones instruction');
}

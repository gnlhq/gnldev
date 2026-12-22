// Shared by the K-1 round AS tests (`gnl-pending-*`): a screen-accurate pseudo-terminal for the prompt, the world of one
// call in doubt (SQLite or Postgres), and a runner for the real `dist/cli.js` binary that keeps stdout and stderr apart.
//
// The pseudo-terminal is the repo's style (gnl-pending-offers-did-not-run-for-a-call-whose-body-threw.test.ts: process.stdin
// and process.stdout are swapped for fakes and the REAL `selectPrompt` draws and reads keys), with one addition: the fake
// stdout is a small SCREEN. It understands what the prompt writes — text, `\n`, cursor-up, erase-line — wraps at its
// width and scrolls at its height, so a repaint that leaves a stray row, a copy of the title, or a scroll shows up as
// what a person would see, not as a count of escape codes.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as durable from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { readRecordAt } from '../../durable/dist/call-row.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';

export const here = dirname(fileURLToPath(import.meta.url));
export const CLI = join(here, '..', 'dist', 'cli.js');
export const SENTENCE = 'Are you sure? If this work did happen, it will be done a second time. If you do not know, do not answer — the work waits and is not lost.';
/** The AR3 note, by the words that do not change with its wording around them. */
export const NOTE = /could not establish process liveness/g;
export const ESC = '\x1b';
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
export const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

export const PG_URL = process.env.GNL_PG_URL;
/** A transaction-mode pooler in front of the server GNL_PG_URL names (CI's `pgbouncer` service). */
export const POOLER_URL = process.env.GNL_PG_TXPOOL_URL;

// ---- cleanup ------------------------------------------------------------------------------------------------------
const cleanups: Array<() => void> = [];
export function onCleanup(f: () => void): void { cleanups.push(f); }
export function runCleanups(): void { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } }
export function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(here, `.tmp-${prefix}-`));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- the screen ---------------------------------------------------------------------------------------------------
/** A terminal of `cols` x `rows` as far as the prompt uses one: text, LF (CR+LF, as a tty does), CSI nA / nB / 2K, wrap, scroll. */
export class Screen {
  grid: string[][];
  r = 0; c = 0; pendingWrap = false;
  /** How many times the screen scrolled: a block that fits is drawn without it. */
  scrolled = 0;
  constructor(public cols: number, public rows: number) { this.grid = Array.from({ length: rows }, () => []); }
  private lineFeed(): void {
    this.c = 0; this.pendingWrap = false;
    if (this.r >= this.rows - 1) { this.grid.shift(); this.grid.push([]); this.scrolled++; } else this.r++;
  }
  feed(s: string): void {
    const cs = [...s];
    for (let i = 0; i < cs.length; i++) {
      const ch = cs[i]!;
      if (ch === ESC && cs[i + 1] === '[') {
        let j = i + 2; let params = '';
        while (j < cs.length && /[0-9;?]/.test(cs[j]!)) params += cs[j++];
        const fin = cs[j]!; i = j;
        const n = Number.parseInt(params, 10);
        if (fin === 'A') { this.r = Math.max(0, this.r - (Number.isFinite(n) ? n : 1)); this.pendingWrap = false; }
        else if (fin === 'B') { this.r = Math.min(this.rows - 1, this.r + (Number.isFinite(n) ? n : 1)); }
        else if (fin === 'K') { if (params === '2') this.grid[this.r] = []; }
        continue; // m, h, l and the rest change nothing that is on the screen
      }
      if (ch === '\n') { this.lineFeed(); continue; }
      if (ch === '\r') { this.c = 0; this.pendingWrap = false; continue; }
      if (this.pendingWrap) this.lineFeed();
      this.grid[this.r]![this.c] = ch;
      if (this.c >= this.cols - 1) this.pendingWrap = true; else this.c++;
    }
  }
  /** The rows as text, trailing blanks cut. */
  lines(): string[] { return this.grid.map((row) => Array.from({ length: row.length }, (_, k) => row[k] ?? ' ').join('').replace(/\s+$/, '')); }
  text(): string { return this.lines().join('\n'); }
  nonBlank(): string[] { return this.lines().filter((l) => l !== ''); }
}

class FakeStdin extends EventEmitter {
  isRaw = false; isTTY = true;
  setRawMode(v: boolean): this { this.isRaw = v; return this; }
  resume(): this { return this; }
  pause(): this { return this; }
  setEncoding(): this { return this; }
}
class FakeStdout extends EventEmitter {
  isTTY = true; chunks: string[] = [];
  constructor(public columns: number, public rows: number, public screen: Screen) { super(); }
  write(s: string): boolean { this.chunks.push(s); this.screen.feed(s); return true; }
  get text(): string { return this.chunks.join(''); }
}

const KEYS: Record<string, string> = { D: `${ESC}[B`, U: `${ESC}[A`, E: '\r', Q: 'q' };
export interface TerminalOptions {
  columns: number;
  rows: number;
  /** The keys for the n-th question (0-based) as it opens: D down, U up, E enter, Q cancel. Undefined: walk away (Q). */
  keys: (n: number, screen: string) => string | undefined;
}
export interface FakeTerminal {
  stdout: FakeStdout; stdin: FakeStdin; screen: Screen;
  /** The screen as it stood when each question opened. */
  opened: string[];
  stop(): void;
}
const originals = { stdin: process.stdin, stdout: process.stdout };
/** Swaps process.stdin/stdout for a fake terminal; the real prompt runs on it. Call `stop()` when done. */
export function terminal(o: TerminalOptions): FakeTerminal {
  const screen = new Screen(o.columns, o.rows);
  const stdin = new FakeStdin(); const stdout = new FakeStdout(o.columns, o.rows, screen);
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  const opened: string[] = [];
  const timer = setInterval(() => {
    const t = stdout.text;
    const open = t.split(`${ESC}[?25l`).length - 1; const closed = t.split(`${ESC}[?25h`).length - 1;
    if (open <= closed || opened.length >= open) return;
    opened.push(screen.text());
    const keys = o.keys(opened.length - 1, screen.text()) ?? 'Q';
    for (const k of keys) stdin.emit('data', KEYS[k]!);
  }, 5);
  return { stdout, stdin, screen, opened, stop() { clearInterval(timer); Object.defineProperty(process, 'stdin', { value: originals.stdin, configurable: true }); Object.defineProperty(process, 'stdout', { value: originals.stdout, configurable: true }); } };
}

// ---- the world: one call in doubt ---------------------------------------------------------------------------------
export interface World { storage: any; bodies: () => number; pay: any; model: any; key: string; close(): Promise<void>; dbName?: string }
/** A run whose side-effecting call threw inside its body the first time (record `failed`, listed in doubt); it succeeds when run again. */
export async function aCallInDoubt(storage: any): Promise<World> {
  let bodies = 0;
  const pay = (durable as any).gnlTool({
    description: 'Charges an order.', inputSchema: z.object({ ref: z.string() }),
    execute: async () => { bodies++; if (bodies === 1) throw new Error('provider timeout (maybe charged)'); return { paid: true }; },
  } as any, { sideEffect: true } as any);
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', 'call-1', { ref: 'F-9' }) : finalTextResult('done')));
  try { await (durable as any).runDurable({ journal: storage.runs, model, tools: { pay }, runId: 'A', prompt: 'pay F-9' }); } catch { /* the question is the point */ }
  const item = (await (durable as any).pendingWork(storage.runs)).inDoubt.find((c: any) => c.runId === 'A');
  if (!item) throw new Error('setup: the call whose body threw is not listed in doubt');
  return { storage, bodies: () => bodies, pay, model, key: item.key, close: async () => { await storage.close?.(); } };
}
export async function continued(w: World): Promise<string> {
  try { const r: any = await (durable as any).resumeRun('A', { journal: w.storage.runs, model: w.model, tools: { pay: w.pay } }); return r.text === 'done' ? 'completed' : `not completed: ${JSON.stringify({ status: r.status, text: r.text })}`; } catch (e: any) { return `threw ${e?.name}`; }
}
/** The call's record as the store holds it (its `tool_calls` row read as the engine reads it); `w.key` is `<run>:tool:<id>`. */
export const recordOf = async (w: World): Promise<any> => (await readRecordAt(w.storage.runs, w.key)).rec;

export const dbNameOf = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
export async function sqliteWorld(): Promise<World & { file: string }> {
  const dir = tmpDir('as-sqlite'); const file = join(dir, 'runs.db');
  return { ...(await aCallInDoubt(new SqliteStorage(file))), file };
}
export async function postgresWorld(prefix: string): Promise<World & { url: string }> {
  const name = dbNameOf(prefix); const url = createDatabaseSync(name); onCleanup(() => dropDatabaseSync(name));
  return { ...(await aCallInDoubt(new PostgresStorage({ connectionString: url }))), dbName: name, url };
}
/** The same database, reached through the transaction-mode pooler. */
export function viaPooler(directUrl: string): string {
  const u = new URL(POOLER_URL!); u.pathname = new URL(directUrl).pathname; return u.toString();
}
const pgModule = createRequire(join(here, '..', '..', 'durable', 'package.json')).resolve('pg');

// ---- config files the binary reads --------------------------------------------------------------------------------
export type StoreKind = { sqlite: string } | { pg: string } | { envPool: true };
export function writeConfig(dir: string, kind: StoreKind): string {
  const cfg = join(dir, 'gnl.config.ts');
  const body = 'sqlite' in kind
    ? `import { SqliteStorage } from '@gnldev/durable/sqlite';\nexport default { storage: new SqliteStorage(${JSON.stringify(kind.sqlite)}), agents: {} };\n`
    : 'pg' in kind
      ? `import { PostgresStorage } from '@gnldev/durable/postgres';\nexport default { storage: new PostgresStorage({ connectionString: ${JSON.stringify(kind.pg)} }), agents: {} };\n`
      // A pool built from PG* environment variables does not say where it connects: no liveness session can be opened beside it.
      : `import { PostgresStorage } from '@gnldev/durable/postgres';\nimport pg from ${JSON.stringify(pgModule)};\nexport default { storage: new PostgresStorage({ pool: new pg.Pool() }), agents: {} };\n`;
  writeFileSync(cfg, body);
  return cfg;
}
/** PG* variables for the env-configured pool, from the server GNL_PG_URL names and the database `db`. */
export function pgEnvFor(db: string): Record<string, string> {
  const u = new URL(PG_URL!);
  return { PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: db };
}

// ---- the real binary ----------------------------------------------------------------------------------------------
export interface Ran { code: number | null; stdout: string; stderr: string; timedOut: boolean }
/** Runs `node dist/cli.js …` with no terminal (stdin /dev/null) — stdout and stderr kept apart. */
export function gnl(args: string[], o: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, USER: 'as-test', NO_COLOR: '1', ...o.env } });
    let stdout = ''; let stderr = ''; let timedOut = false;
    c.stdout.on('data', (d) => { stdout += String(d); });
    c.stderr.on('data', (d) => { stderr += String(d); });
    const kill = setTimeout(() => { timedOut = true; c.kill('SIGKILL'); }, o.timeoutMs ?? 60_000);
    c.on('exit', (code) => { clearTimeout(kill); resolve({ code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr), timedOut }); });
  });
}
/** Whether the call is answered "it did not run" in the store now. */
export async function answered(open: () => any, key: string): Promise<boolean> {
  const storage: any = open();
  try { const rec: any = (await readRecordAt(storage.runs, key)).rec; return rec?.declaredNotDone !== undefined; } finally { await storage.close?.(); }
}

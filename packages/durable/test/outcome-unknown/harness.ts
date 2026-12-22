// Test-side helpers for the "approved call whose process died" scenarios: a database of the scenario's
// own on the server GNL_PG_URL names, worker processes started with an exact pid, and the three things
// every scenario reads afterwards — how many times the effect landed, what the run list says about the
// run, and whether the store's pending-work listing (what `gnl pending` reads) shows the call.
import { expect } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnFixtureEnv } from '../fixtures/watchdog.js';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../../test/support/pg-admin.js';
import { listRunsArray, pendingWork, storeLiveness, livenessFor, type PendingWork } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { execRowOf } from '../fixtures/exec-store.js';
import { CREATE_EFFECTS, EFFECTS_TABLE, type Crash, type Kind } from './scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
/** `node --import <tsx loader> file`: ONE process, so the pid the test holds is the one that runs the body. */
export const TSX_LOADER = join(dirname(require_.resolve('tsx/package.json')), 'dist', 'loader.mjs');
const WORKER = join(here, '..', 'fixtures', 'outcome-unknown-worker.ts');

export const PG_BASE = process.env.GNL_PG_URL;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run-list statuses that end a run. A run that waits on a person is none of these. */
export const TERMINAL = new Set(['completed', 'failed', 'canceled']);

let seq = 0;
export interface Db { url: string; dir: string; drop(): void }
/** A database of this scenario's own (one run per database: no other run's takeover can touch it). */
export function freshDb(): Db {
  const name = `k1_outcome_unknown_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const url = createDatabaseSync(name);
  const dir = mkdtempSync(join(tmpdir(), 'gnl-outcome-unknown-'));
  return { url, dir, drop() { dropDatabaseSync(name); rmSync(dir, { recursive: true, force: true }); } };
}

export interface Exit { code: number | null; signal: NodeJS.Signals | null; result?: any; stderr: string; pid: number }

/** Starts one process and waits for it to exit (by itself, or by its own SIGKILL inside the tool body). */
export function runProcess(file: string, arg: object, resultFile: string, timeoutMs = 50_000): Promise<Exit> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, file, JSON.stringify(arg)], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
    let stderr = '';
    child.stderr!.on('data', (d) => { stderr += String(d); });
    const pid = child.pid!;
    const t = setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(t);
      const result = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : undefined;
      resolve({ code, signal, result, stderr, pid });
    });
  });
}

export type Entry = 'runDurable' | 'resumeRun' | 'createGnl';
let turnSeq = 0;
/** One turn of the run through `entry`, in a process of its own. */
export function turn(db: Db, o: { runId: string; kind: Kind; entry: Entry; start?: boolean; approvals?: Record<string, boolean>; crash?: Crash; recover?: boolean; idempotent?: boolean }): Promise<Exit> {
  const result = join(db.dir, `turn-${turnSeq++}.json`);
  return runProcess(WORKER, { db: db.url, runId: o.runId, kind: o.kind, entry: o.entry, start: o.start === true, approvals: o.approvals, crash: o.crash ?? 'none', recover: o.recover === true, idempotent: o.idempotent === true, result }, result);
}

export async function effects(db: Db): Promise<number> {
  const pool = helperPool(db.url);
  try {
    await pool.query(CREATE_EFFECTS);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS_TABLE}`)).rows[0].n);
  } finally { await pool.end(); }
}

export interface Seen { status: string | undefined; pending: PendingWork }
/** What the store says now: the run's status in the run list, and the pending-work listing. */
export async function observe(db: Db, runId: string): Promise<Seen> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    // As `gnl pending` reads it (packages/cli/src/commands/pending.ts settlePending): whether a holder is
    // alive is asked of its process, through the store's own liveness — not judged by the claim's age.
    if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
    const status = (await listRunsArray(storage.runs as any)).find((r: any) => r.runId === runId)?.status;
    const pending = await pendingWork(storage.runs as any);
    return { status, pending };
  } finally { await storage.close?.().catch(() => {}); }
}

/** The pending-work entry for the call in doubt, by its run and its id. */
export function inDoubtOf(p: PendingWork, runId: string, toolCallId: string) {
  return p.inDoubt.find((c) => c.runId === runId && c.toolCallId === toolCallId);
}

/** The call that ran the body: the last question a person approved (the earlier ones led to it). */
export const askedCall = (approvals: Record<string, boolean>): string => Object.keys(approvals).at(-1)!;

/**
 * Answers yes to every question the run asks, one by one, through `entry`, until the tool body runs —
 * and the process dies inside it — or the run stops asking. Returns every approval given (the map a
 * caller would keep and send again) and the exit of the turn that ran the body.
 */
export async function approveUntilTheBodyRuns(db: Db, o: { runId: string; kind: Kind; entry: Entry; crash: Crash; recover?: boolean; idempotent?: boolean; firstQuestion: string }): Promise<{ approvals: Record<string, boolean>; died: Exit }> {
  const approvals: Record<string, boolean> = { [o.firstQuestion]: true };
  for (let i = 0; i < 4; i++) {
    const t = await turn(db, { runId: o.runId, kind: o.kind, entry: o.entry, approvals: { ...approvals }, crash: o.crash, recover: o.recover, idempotent: o.idempotent });
    if (t.signal === 'SIGKILL') return { approvals, died: t };
    const next: string | undefined = t.result?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
    if (!next) throw new Error(`setup: the approved turn neither ran the body nor asked a new question: ${JSON.stringify(t.result)} ${t.stderr.slice(-400)}`);
    approvals[next] = true;
  }
  throw new Error('setup: the run kept asking');
}

export interface Server { port: number; pid: number; died: Promise<NodeJS.Signals | null>; kill(): void; stderr(): string }
let serverSeq = 0;
/** Starts a door process (a REST or Studio server fixture) and waits until it listens. */
export async function startServer(file: string, db: Db, arg: object): Promise<Server> {
  const ready = join(db.dir, `server-${serverSeq++}.ready`);
  const child = spawn(process.execPath, ['--import', TSX_LOADER, file, JSON.stringify({ ...arg, db: db.url, ready })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  let err = '';
  child.stderr!.on('data', (d) => { err += String(d); });
  const died = new Promise<NodeJS.Signals | null>((r) => child.once('exit', (_c, s) => r(s)));
  for (let i = 0; i < 600 && !existsSync(ready) && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (!existsSync(ready)) { try { child.kill('SIGKILL'); } catch { /* gone */ } throw new Error(`setup: server did not start: ${err.slice(-800)}`); }
  const [port, pid] = readFileSync(ready, 'utf8').split(' ').map(Number) as [number, number];
  return { port, pid, died, kill() { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, stderr: () => err };
}

export async function postJson(s: Server, path: string, body: unknown, timeoutMs = 45_000): Promise<{ status: number; body: any; runId: string | null }> {
  try {
    const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, body: parsed, runId: r.headers.get('x-gnl-run-id') };
  } catch (e: any) {
    // The server died while answering: the request has no answer, which is what a client sees.
    return { status: -1, body: String(e?.message ?? e), runId: null };
  }
}

/** The run's execution record (the door's executor writes it): who holds the run, and in what state. */
export async function execOf(db: Db, runId: string): Promise<{ status?: string; owner?: string } | undefined> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { const r = await execRowOf(storage.runs, runId); return r ? { status: r.execStatus, owner: r.holderProcessId ?? r.lastHolder ?? undefined } : undefined; } finally { await storage.close?.().catch(() => {}); }
}

/**
 * Waits until a process other than the dead one has dealt with the run — the effect landed again, the run
 * ended, or its execution record left the dead holder — and then until the store is quiet: nobody is
 * executing the run. Bounded; the assertions that follow say what was wrong. Without the first wait a
 * check right after the crash would read "in doubt, nobody executing" before any takeover happened.
 */
export async function waitTakenOver(db: Db, runId: string, deadHolder: { status?: string; owner?: string } | undefined, landed: number, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await effects(db)) > landed) break;
    const seen = await observe(db, runId);
    if (TERMINAL.has(String(seen.status))) break;
    const now = await execOf(db, runId);
    if (!now || now.owner !== deadHolder?.owner || now.status !== deadHolder?.status) break;
    await sleep(250);
  }
  while (Date.now() < end) {
    const seen = await observe(db, runId);
    if (!seen.pending.running.some((r) => r.runId === runId)) return;
    await sleep(250);
  }
}

/**
 * The three observations F-01's acceptance names, on one run: the effect landed `landed` times (not once
 * more), the run is not over (it waits on the outcome-unknown question), and the store's pending-work
 * listing — what `gnl pending` reads — names the call as in doubt.
 */
export async function expectWaitingOnTheOutcomeQuestion(db: Db, runId: string, callId: string, landed: number): Promise<Seen> {
  expect(await effects(db), 'the process that took over executed the approved call without asking whether it had already run — the earlier approval answered that question').toBe(landed);
  const seen = await observe(db, runId);
  expect(TERMINAL.has(String(seen.status)), `the run must wait on the outcome-unknown question, but the run list says '${seen.status}'`).toBe(false);
  expect(inDoubtOf(seen.pending, runId, callId), `gnl pending must list the call '${callId}' whose outcome is unknown; inDoubt=${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolCallId]))}`).toBeDefined();
  return seen;
}

// Test-side helpers for the round-8 K-1 scenarios (fixtures/a-call-record-is-the-truth-worker.ts): a database of the
// scenario's own on the server GNL_PG_URL names, one worker process per turn (exact pid, SIGKILL inside), and what
// each scenario reads afterwards — the effect count, the call's own record, the duplicate side records, the
// pending-work listing (what `gnl pending` reads) and the person's answers given from the raw store.
import { sideRowsSnapshot } from '../store-side-rows.js';
import { scopeOf } from '../../src/store-scope.js';
import { recordOfRow } from '../../src/call-row.js';
import { withOrg } from '../../src/organization.js';
import { toJournal } from '../../src/storage.js';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../../test/support/pg-admin.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone, cancelAgentRun, listRunsArray, storeLiveness, livenessFor } from '../../src/index.js';
import { spawnFixtureEnv } from '../fixtures/watchdog.js';

const here = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
/** `node --import <tsx loader> file`: ONE process, so the pid the test holds is the one that runs the body. */
const TSX_LOADER = join(dirname(require_.resolve('tsx/package.json')), 'dist', 'loader.mjs');

export interface Exit { code: number | null; signal: NodeJS.Signals | null; result?: any; stderr: string; pid: number }
/** Starts one process and waits for it to exit (by itself, or by its own SIGKILL). No vitest import: the 0.18 capture uses this too. */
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
export const WORKER = join(here, '..', 'fixtures', 'a-call-record-is-the-truth-worker.ts');
export const EFFECTS = 'k1_t8_effects';
export const PG = process.env.GNL_PG_URL;
export const RESOURCE = 'u-t8';
export const THREAD = 'th-t8';

const cleanups: Array<() => void> = [];
/** Drops every database and removes every directory this file's scenarios created (call from afterAll). */
export function cleanupAll(): void { for (const c of cleanups.splice(0).reverse()) { try { c(); } catch { /* best effort */ } } }

let seq = 0;
export interface Db { name: string; url: string; dir: string }
export function freshDb(tag: string): Db {
  const name = `t8k1_${tag}_${process.pid}_${Date.now().toString(36)}_${seq++}`.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 63);
  const dir = mkdtempSync(join(tmpdir(), 'gnl-t8k1-'));
  const rmDir = () => rmSync(dir, { recursive: true, force: true });
  let url: string;
  try { url = createDatabaseSync(name); } catch (e) { rmDir(); throw e; }
  cleanups.push(() => { rmDir(); dropDatabaseSync(name); });
  return { name, url, dir };
}

export type Body = 'ok' | 'crash' | 'did-not-run' | 'throw' | 'ok-no-effect' | 'crash-no-effect';
export interface TurnOpts { runId: string; action: string; threadId?: string; ref?: string; start: boolean; body: Body; killAfterBody?: number; killAtSuccess?: boolean; recover?: 'honest'; killAtClaimAfterRecover?: boolean; org?: string; root?: string }
export interface Trace { kind: string; keys: string[]; side: boolean; success: boolean }
export type Turn = Exit & { writes: Trace[] };
let fileSeq = 0;
/** One turn of a run in a process of its own. */
export async function turn(db: Db, o: TurnOpts): Promise<Turn> {
  const result = join(db.dir, `r-${fileSeq++}.json`);
  const trace = join(db.dir, `t-${fileSeq++}.jsonl`);
  const e = await runProcess(WORKER, { db: db.url, resourceId: RESOURCE, threadId: THREAD, ref: 'F-9', result, trace, recoverLog: join(db.dir, 'recover.log'), ...o }, result);
  const writes: Trace[] = existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { ...e, writes };
}
export const recoverAsked = (db: Db, runId: string): number => {
  const f = join(db.dir, 'recover.log');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l === runId).length : 0;
};

export async function sql<T = any>(db: Db, text: string, params: unknown[] = []): Promise<T[]> {
  const pool = helperPool(db.url);
  try { return (await pool.query(text, params)).rows as T[]; } finally { await pool.end(); }
}
export async function effects(db: Db): Promise<number> {
  await sql(db, `CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)`);
  return Number((await sql(db, `SELECT count(*)::int AS n FROM ${EFFECTS}`))[0].n);
}

export async function withStorage<T>(db: Db, f: (s: PostgresStorage) => Promise<T>): Promise<T> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    await (storage as any).init?.();
    // As `gnl pending` reads it: whether a holder is alive is asked of its process, through the store's own liveness.
    if (!livenessFor(storage.runs as any)) await storeLiveness(storage.runs as any, { own: () => (storage as any).processLiveness?.() });
    return await f(storage);
  } finally { await storage.close?.().catch(() => {}); }
}

/**
 * The call records of a run, as the store holds them (`tool_calls` rows read as the engine reads them), each under the key
 * the 0.18 journal gave it (`<prefix><runId>:tool:<toolCallId>`). `prefix` is an organization's (`org:<id>:`).
 */
export async function callRecords(db: Db, runId: string, prefix = ''): Promise<Array<{ key: string; rec: any }>> {
  const org = /^org:([^:]+):$/.exec(prefix)?.[1];
  if (prefix !== '' && org === undefined) throw new Error(`callRecords: a prefix is an organization's (org:<id>:), not '${prefix}'`);
  return withStorage(db, async (st) => {
    const s = await scopeOf(org === undefined ? st.runs : withOrg(toJournal(st.runs) as never, org), 'callRecords');
    const rows = await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never);
    return rows.flatMap((r) => { const rec = recordOfRow(r); return rec === undefined ? [] : [{ key: `${prefix}${runId}:tool:${r.toolCallId}`, rec }]; })
      .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  });
}
/** The one call record of a run whose model issued `call-<runId>`. */
export async function callRecordOf(db: Db, runId: string, prefix = ''): Promise<{ key: string; rec: any } | undefined> {
  return (await callRecords(db, runId, prefix)).find((r) => r.key.includes(`:tool:call-${runId}`));
}
/**
 * Every duplicate side record in the store (conversation marker, cross-channel id, a run's marker), any scope: a
 * call-mode call's side rows are the store's (`call_claims`, store-side-rows.ts `sideRowsSnapshot`), keyed by kind,
 * scope and tool; `inFlight` / `released` say the row's state as the journal form's flags did.
 */
export async function sideRecords(db: Db): Promise<Array<{ key: string; value: any }>> {
  const rows = await withStorage(db, (st) => sideRowsSnapshot(st.runs));
  return Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, r]) => ({ key, value: { ...r, ...(r.state === 'in_flight' ? { inFlight: true } : {}), ...(r.state === 'released' ? { released: true } : {}) } }));
}
/** A side record's own form: in flight, released, or completed. */
export const formOf = (v: any): 'in-flight' | 'released' | 'completed' | 'none' =>
  v == null ? 'none' : v.released === true ? 'released' : v.inFlight === true ? 'in-flight' : 'completed';

export interface Listed { inDoubt: any[]; awaiting: any[]; running: any[] }
export async function listing(db: Db): Promise<Listed> {
  return withStorage(db, async (st) => {
    const pw: any = await pendingWork(st.runs as any);
    return { inDoubt: pw.inDoubt ?? [], awaiting: pw.awaitingApproval ?? [], running: pw.running ?? [] };
  });
}
/** The pending-work item of a run's call in doubt (matched by its run id, with or without an organization prefix). */
export const inDoubtOf = (l: Listed, runId: string) => l.inDoubt.find((c) => c.runId === runId || String(c.runId).endsWith(`:${runId}`));

/** A person answers the listed call of `runId` from the raw store (the `gnl pending` path). */
export async function answer(db: Db, runId: string, how: 'done' | 'not-done', by: string): Promise<string> {
  return withStorage(db, async (st) => {
    const call = inDoubtOf({ inDoubt: (await pendingWork(st.runs as any)).inDoubt, awaiting: [], running: [] }, runId);
    if (!call) return 'not listed';
    const r = how === 'done' ? await declareInDoubtDone(st.runs as any, call, { by }) : await declareInDoubtNotDone(st.runs as any, call, { by });
    return String(r);
  });
}
export async function cancel(db: Db, runId: string): Promise<string> {
  return withStorage(db, async (st) => { try { await cancelAgentRun(st.runs as any, runId, { reason: 'operator' }); return 'canceled'; } catch (e: any) { return `threw ${String(e?.message ?? e).slice(0, 200)}`; } });
}
export async function runStatus(db: Db, runId: string): Promise<string | undefined> {
  return withStorage(db, async (st) => (await listRunsArray(st.runs as any)).find((r: any) => r.runId === runId)?.status);
}

/** Run ids, call ids and relative times normalised away, so two worlds' answers compare. */
export const normalise = (v: unknown, runIds: string[]): any =>
  JSON.parse(
    runIds.reduce((s, r, i) => s.split(r).join(`<run${i}>`), JSON.stringify(v ?? null))
      .replace(/call-<run\d>\.gnl-[a-z0-9]+-\d+-\d+/g, '<call>')
      .replace(/gnl-[a-z0-9]{6,}-\d+-\d+/g, '<gen>')
      .replace(/just now|\d+\s*(?:ms|s|sec\w*|min\w*|h|hours?|d|days?)\s+ago/g, '<when>')
      .replace(/"(at|ageMs|startedAt)":\d+/g, '"$1":0'),
  );
export const textOf = (v: unknown): string => JSON.stringify(v);
/** What a duplicate is told when the work is said to have been completed already. */
export const SAYS_COMPLETED = /already succeeded|already completed|__gnl_skipped/i;

export async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const i = next++; if (i >= items.length) return; out[i] = await f(items[i]!); }
  }));
  return out;
}

/**
 * The person's answer kept as history on a record (Q2/T1/AC3): an object anywhere in it whose `by` is the answerer,
 * with a time and an attempt count, and whose own key or contents say what was answered ("did not run"). Loose on the
 * shape on purpose: the ruling names what is kept (who, when, what, over which attempt count), not the field.
 */
export function answerKept(rec: unknown, by: string): { found: boolean; where?: string } {
  const walk = (v: any, path: string): string | undefined => {
    if (v === null || typeof v !== 'object') return undefined;
    if (v.by === by && typeof v.at === 'number' && typeof v.attempts === 'number' && /not.?done|did.?not.?run|notdone/i.test(path + JSON.stringify(v))) return path;
    for (const [k, x] of Object.entries(v)) { const p = walk(x, `${path}.${k}`); if (p) return p; }
    return undefined;
  };
  const where = walk(rec, '$');
  return where ? { found: true, where } : { found: false };
}

/**
 * Waits until `file` exists or the process `exited` settles — whichever comes first — with no deadline of its own (the
 * process's own watchdog bounds it). For a holder whose body start a test must see before it acts: under load a fixed
 * deadline raced the process start ("P1 never started its body" with nothing wrong). True when the file appeared.
 */
export async function untilFileOrExit(file: string, exited: Promise<unknown>): Promise<boolean> {
  let done = false;
  void exited.then(() => { done = true; }, () => { done = true; });
  while (!existsSync(file) && !done) await new Promise((r) => setTimeout(r, 20));
  return existsSync(file);
}

// K-12 round 4 (K12-28): test-side helpers for real-process cells on SQLite (always), Postgres (GNL_PG_URL) and MySQL
// (GNL_MYSQL_URL). The older K-12 harness (harness.ts) opens SQLite and Postgres only; these cells run on MySQL too, as real
// processes (fixtures/k12-order-worker.ts).
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, dropDatabaseSync } from '../../../../test/support/pg-admin.js';
import { runProcess } from '../outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
export const ORDER_WORKER = join(here, '..', 'fixtures', 'k12-order-worker.ts');
export const PG = process.env.GNL_PG_URL;
export const MYSQL = process.env.GNL_MYSQL_URL;
export type Kind = 'sqlite' | 'pg' | 'mysql';
/** Every store this machine offers: SQLite always; Postgres and MySQL when their URLs are set. */
export const KINDS: Kind[] = ['sqlite', 'pg', 'mysql'];
export const skipKind = (k: Kind): boolean => (k === 'pg' && !PG) || (k === 'mysql' && !MYSQL);

type MysqlAdmin = { query(sql: string): Promise<unknown>; end(): Promise<void> };
const mysql = () => createRequire(join(here, '..', '..', 'package.json'))('mysql2/promise') as { createConnection(uri: string): Promise<MysqlAdmin> };

export interface OWorld { kind: Kind; db: string; dir: string; effectsFile: string }
const cleanups: Array<{ dir: string; fn: () => Promise<void> | void }> = [];
async function runCleanups(list: typeof cleanups): Promise<void> { for (const c of list.reverse()) { try { await c.fn(); } catch { /* best effort */ } } }
export async function runOrderCleanups(): Promise<void> { await runCleanups(cleanups.splice(0)); }
/**
 * Removes one world (its directory, its database) now. A file that makes hundreds of worlds (the race cells make one per round)
 * must not leave them all to its single `afterAll`: each Postgres drop is a synchronous child process, so hundreds queued into one
 * hook make that hook's time grow with the file instead of staying one world's worth. Call it in the `finally` of the round.
 */
export async function disposeOrderWorld(w: OWorld): Promise<void> {
  const mine = cleanups.filter((c) => c.dir === w.dir);
  for (const c of mine) cleanups.splice(cleanups.indexOf(c), 1);
  await runCleanups(mine);
}

let seq = 0;
/** A store of this world's own: a SQLite file, a `k12r4_` Postgres database, or a `k12r4_` MySQL database — dropped at the end. */
export async function orderWorld(kind: Kind): Promise<OWorld> {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-k12r4-'));
  cleanups.push({ dir, fn: () => rmSync(dir, { recursive: true, force: true }) });
  const effectsFile = join(dir, 'effects.log'); writeFileSync(effectsFile, '');
  if (kind === 'sqlite') return { kind, db: join(dir, 'gnl.db'), dir, effectsFile };
  const name = `k12r4_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  if (kind === 'pg') {
    const url = createDatabaseSync(name);
    cleanups.push({ dir, fn: () => dropDatabaseSync(name) });
    return { kind, db: url, dir, effectsFile };
  }
  const admin = await mysql().createConnection(MYSQL!);
  try { await admin.query(`CREATE DATABASE \`${name}\``); } finally { await admin.end(); }
  cleanups.push({ dir, fn: async () => { const a = await mysql().createConnection(MYSQL!); try { await a.query(`DROP DATABASE IF EXISTS \`${name}\``); } finally { await a.end(); } } });
  const u = new URL(MYSQL!); u.pathname = `/${name}`;
  return { kind, db: u.toString(), dir, effectsFile };
}

let turnSeq = 0;
/** One turn in a process of its own (fixtures/k12-order-worker.ts); resolves when it exits (by itself or its own SIGKILL). */
export function oturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 90_000) {
  const result = join(w.dir, `turn-${turnSeq++}.json`);
  return runProcess(ORDER_WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, ...o }, result, timeoutMs);
}

/** The lines of the effect file: one per body that landed its effect, `<runId> <pid> <ms>`. */
export const effectRuns = (w: OWorld): string[] => readFileSync(w.effectsFile, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')[0]!);

export const ranOf = (r: any): boolean => r?.result?.text === 'paid' || r?.text === 'paid';
export const qidOf = (r: any): string | undefined => (r?.result ?? r)?.interrupts?.[0]?.toolCallId;
export const reasonOfR = (r: any): string => String((r?.result ?? r)?.interrupts?.[0]?.reason ?? '');
export const briefR = (r: any): string => JSON.stringify(r?.result ?? { code: r?.code, signal: r?.signal, stderr: String(r?.stderr ?? '').slice(-400) }).slice(0, 600);

export async function untilFileO(p: string, ms = 90_000): Promise<void> {
  const end = Date.now() + ms;
  while (!existsSync(p)) { if (Date.now() > end) throw new Error(`setup: ${p} never appeared`); await new Promise((r) => setTimeout(r, 5)); }
}

/** K12-34: this world's store opened in the test process, with the store's own liveness bound (as `gnl pending` reads it). */
export async function withOrderStorage<T>(w: OWorld, f: (s: any) => Promise<T>): Promise<T> {
  const { SqliteStorage } = await import('../../src/sqlite-storage.js');
  const { PostgresStorage } = await import('../../src/postgres-storage.js');
  const { MysqlStorage } = await import('../../src/mysql-storage.js');
  const { storeLiveness, livenessFor } = await import('../../src/index.js');
  const s: any = w.kind === 'sqlite' ? new SqliteStorage(w.db) : w.kind === 'pg' ? new PostgresStorage({ connectionString: w.db }) : new MysqlStorage({ connectionString: w.db });
  s.pool?.on?.('error', () => {});
  try {
    if (!livenessFor(s.runs)) await storeLiveness(s.runs, { own: () => s.processLiveness?.() });
    return await f(s);
  } finally { try { await s.close?.(); } catch { /* best effort */ } }
}

/** K12-35: a twin a question lists, as stored: `runId/toolCallId` and the state it had when named. */
export interface ListedTwin { id: string; state: string }
/** K12-35: the question a run's call is suspended on, read from the store (identity, kind, single `twin`, the list it carries). */
export async function openQuestionOf(w: OWorld, runId: string): Promise<{ toolCallId: string; kind?: string; twin?: string; list?: ListedTwin[] } | undefined> {
  return withOrderStorage(w, async (s) => {
    // A call-mode call is the store's `tool_calls` row (B4 S2.2), no longer the journal key `<run>:tool:<id>`.
    const { callRecordsOnStore } = await import('../store-side-rows.js');
    for (const rec of await callRecordsOnStore(s.runs, runId)) {
      const sus = rec?.output?.__gnl_suspend;
      if (rec?.status !== 'suspended' || !sus) continue;
      return {
        toolCallId: String(sus.toolCallId), ...(sus.kind ? { kind: String(sus.kind) } : {}), ...(sus.twin ? { twin: String(sus.twin) } : {}),
        ...(Array.isArray(sus.twinCalls) ? { list: sus.twinCalls.map((c: any) => ({ id: `${c.runId ?? ''}/${c.toolCallId}`, state: String(c.state) })) } : {}),
      };
    }
    return undefined;
  });
}

/** K12-36: the duplicate markers of a thread's `pay` calls, as stored: who holds each (`runId/toolCallId`), in flight or not. */
export async function dupMarkersOf(w: OWorld, threadId: string): Promise<Array<{ holder: string; inFlight: boolean; released: boolean; at?: number }>> {
  // A call-mode call's markers are the store's side rows (B4 S2.2 (c)), no longer the journal's `xthr:<thread>:dup-pay-…`.
  const { threadMarkersOnStore } = await import('../store-side-rows.js');
  return withOrderStorage(w, async (s) => (await threadMarkersOnStore(s.runs, threadId, 'pay')).map((m) => ({
    holder: `${m.firstRunId ?? ''}/${m.firstToolCallId}`, inFlight: m.inFlight, released: m.released, ...(m.atMs !== undefined ? { at: m.atMs } : {}),
  })));
}

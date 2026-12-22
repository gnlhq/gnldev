// Test-side helpers for the K-12 scenarios (a semantic repeat of an attempt whose outcome is open): a store of
// each world's own (a SQLite file, or a `k12_` database on the server GNL_PG_URL names, dropped plainly), worker
// processes started with an exact pid, the effect count, and what a person must see.
import { expect } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabaseSync, helperPool } from '../../../../test/support/pg-admin.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { storeLiveness, livenessFor } from '../../src/index.js';
import { runProcess, sleep } from '../outcome-unknown/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, '..', 'fixtures', 'semantic-in-doubt-worker.ts');
export const PG = process.env.GNL_PG_URL;

const cleanups: Array<() => Promise<void> | void> = [];
/** Removes every world this file made (its directories, its databases). Register with `afterAll`. */
export async function runCleanups(): Promise<void> { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } }

export type StoreKind = 'sqlite' | 'pg';
export interface World { kind: StoreKind; db: string; dir: string; effectsFile: string }

let seq = 0;
/** A store of this world's own: a fresh SQLite file, or a fresh `k12_` database dropped (plainly) at the end. */
export function freshWorld(kind: StoreKind): World {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-k12-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const effectsFile = join(dir, 'effects.log');
  writeFileSync(effectsFile, '');
  if (kind === 'sqlite') return { kind, db: join(dir, 'gnl.db'), dir, effectsFile };
  const name = `k12_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const url = createDatabaseSync(name);
  cleanups.push(async () => {
    const admin = helperPool(PG!);
    try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.end(); }
  });
  return { kind, db: url, dir, effectsFile };
}

export const effects = (w: World): number => readFileSync(w.effectsFile, 'utf8').split('\n').filter(Boolean).length;

export type Body = 'ok' | 'die-after-effect' | 'die-before-effect' | 'throw-after-effect' | 'throw-did-not-run' | 'throw-recover-not-done' | 'hold' | 'hold-did-not-run';
export interface TurnOpts { runId: string; threadId: string; resourceId: string; ref: string; body: Body; semantic?: boolean; hold?: { ready: string; release: string }; start?: boolean; approvals?: Record<string, boolean>; recover?: 'not-done'; confirm?: boolean; noLiveness?: boolean; extra?: Record<string, unknown> }

let turnSeq = 0;
/** One run in a process of its own; resolves when the process exits (by itself or by its own SIGKILL). */
export function turn(w: World, o: TurnOpts) {
  const result = join(w.dir, `turn-${turnSeq++}.json`);
  return runProcess(WORKER, {
    store: w.kind, db: w.db, runId: o.runId, threadId: o.threadId, resourceId: o.resourceId, ref: o.ref,
    semantic: o.semantic !== false, body: o.body, effects: w.effectsFile,
    ...(o.hold ? { holdReady: o.hold.ready, holdRelease: o.hold.release } : {}),
    ...(o.start === false ? { start: false } : {}), ...(o.approvals ? { approvals: o.approvals } : {}), ...(o.recover ? { recover: o.recover } : {}), ...(o.confirm ? { confirm: true } : {}), ...(o.noLiveness ? { noLiveness: true } : {}), ...(o.extra ?? {}), result,
  }, result);
}

export async function withStorage<T>(w: World, f: (s: any) => Promise<T>): Promise<T> {
  const s: any = w.kind === 'sqlite' ? new SqliteStorage(w.db) : new PostgresStorage({ connectionString: w.db });
  s.pool?.on?.('error', () => {});
  try {
    // As `gnl pending` reads it: whether a holder is alive is asked of its process, through the store's own liveness.
    if (!livenessFor(s.runs)) await storeLiveness(s.runs, { own: () => s.processLiveness?.() });
    return await f(s);
  } finally { try { await s.close?.(); } catch { /* best effort */ } }
}

/** Waits for a file a fixture writes (a journal/process condition, not a timer). */
export async function untilFile(path: string, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error(`setup: ${path} never appeared`);
    await sleep(20);
  }
}

export const THREAD = 'th-k12';
export const USER = 'u-k12';
export const A_REF = 'Order 0042';
export const B_REF = 'order 42'; // the same order in other words: only the semantic layer can recognise it
// A third spelling for the repeat after A finished: the same order by digit value, and an identity no earlier
// call shares after case folding (the cross-channel id layer compares that), so only the semantic layer answers it.
export const C_REF = 'Order 00042';

export const reasonOf = (r: any): string => String(r?.interrupts?.[0]?.reason ?? '');
export const show = (r: any): string => JSON.stringify(r);

/** What a person must see: B stopped as a question, saying the earlier attempt has not finished and may have run. */
export function expectAskedAsUnfinished(b: any, effectsAfterB: number, what: string) {
  expect(effectsAfterB, `${what}: B's body ran — the effect happened a second time.\n  B: ${show(b)}`).toBe(1);
  expect(b?.ok, `${what}: B must be a question, not an error: ${show(b)}`).toBe(true);
  expect(b?.interrupts?.length, `${what}: no person was asked: ${show(b)}`).toBe(1);
  expect(b.interrupts[0].toolName).toBe('pay');
  expect(b.interrupts[0].needs, `${what}: the stop must be a question a person answers: ${show(b)}`).toBeTruthy();
  const reason = reasonOf(b);
  expect(reason, `${what}: the question must say the earlier attempt has not finished`).toMatch(/not (yet )?finished/i);
  expect(reason, `${what}: the question must say the earlier attempt may have run`).toMatch(/may have run/i);
  expect(reason, `${what}: the question must not say the earlier work succeeded`).not.toMatch(/already succeeded|already completed/i);
}

/** B ran as on a fresh conversation: its body ran once, no question. */
export function expectRanWithoutQuestion(b: any, effectsAfterB: number, effectsBefore: number, what: string) {
  expect(b?.ok, `${what}: B failed: ${show(b)}`).toBe(true);
  expect(b?.interrupts ?? [], `${what}: B was stopped by a question: ${reasonOf(b)}`).toEqual([]);
  expect(b?.text).toBe('paid');
  expect(effectsAfterB, `${what}: B's body must have run exactly once`).toBe(effectsBefore + 1);
}

/** Today's wording for a semantic repeat of a SUCCEEDED call (question-text.ts, similar-work / completed). */
export const SUCCEEDED_WORDS = /^Similar work already succeeded earlier in this conversation\b/;
/** Today's wording for a byte-identical repeat of a call that started and has not finished (thread duplicate marker). */
export const IDENTICAL_IN_FLIGHT = "Duplicate side effect: 'pay' with identical arguments was started earlier in this conversation and has not finished — it may have run. A human must approve executing it again.";

/** At most `n` worlds at once: the machine is shared, and each world is a few real processes. */
export async function limited<T>(n: number, jobs: Array<() => Promise<T>>): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => {
    while (next < jobs.length) { const i = next++; out[i] = await jobs[i]!(); }
  }));
  return out;
}


// ---- K-12 round 3: a twin held in its body in another process, and what became of it by the time an approval arrives ----

/** K12-14, K12-21: the question asked again over a twin known alive says it "is running right now" (no "earlier"). */
export const RUNNING_NOW = /is running right now/i;
export const RUNNING_NOW_EARLIER = /running right now\s+earlier/i;
/** The question over a twin that completed: the duplicate warning (confirm / exact twin) or the semantic words for succeeded work. */
export const COMPLETED_WORDS = /ALREADY COMPLETED|already succeeded/i;
export const UNFINISHED_WORDS = /not (yet )?finished/i;
export const MAY_HAVE_RUN_WORDS = /may have run/i;

export type TwinEnd = 'alive' | 'dead' | 'completed' | 'did-not-run';
export interface Held { runId: string; hold: { ready: string; release: string }; running: ReturnType<typeof turn>; pid: () => number }

/** The question a turn ended on (its first interrupt): id and reason. */
export const askedOf = (r: any): { id: string | undefined; reason: string; needs: unknown } => ({ id: r?.interrupts?.[0]?.toolCallId, reason: reasonOf(r), needs: r?.interrupts?.[0]?.needs });

/**
 * Run `runId` (the first call A) up to the inside of its body, in a process of its own: with `confirm` its own question is
 * asked and approved first. Resolves when the body is running and has landed its effect (`body: 'hold'`) — or, for
 * `'hold-did-not-run'`, is waiting without one.
 */
export async function startHeld(w: World, o: { runId: string; confirm: boolean; noLiveness?: boolean; body?: 'hold' | 'hold-did-not-run'; ref?: string; semantic?: boolean; extra?: Record<string, unknown> }): Promise<Held> {
  const hold = { ready: join(w.dir, `${o.runId}-in-body`), release: join(w.dir, `${o.runId}-release`) };
  const base = { runId: o.runId, threadId: THREAD, resourceId: USER, ref: o.ref ?? A_REF, ...(o.confirm ? { confirm: true } : {}), ...(o.noLiveness ? { noLiveness: true } : {}), ...(o.semantic === false ? { semantic: false } : {}), ...(o.extra ? { extra: o.extra } : {}) };
  let approvals: Record<string, boolean> | undefined;
  if (o.confirm) {
    const first = await turn(w, { ...base, body: 'ok' });
    const id = first.result?.interrupts?.[0]?.toolCallId;
    expect(first.result?.interrupts?.[0]?.needs, `setup: ${o.runId}'s own confirm question: ${show(first.result)} ${first.stderr.slice(-300)}`).toBe('confirm');
    approvals = { [id]: true };
  }
  const running = turn(w, { ...base, body: o.body ?? 'hold', hold, ...(approvals ? { start: false, approvals } : {}) });
  await Promise.race([untilFile(hold.ready), running.then((r) => { throw new Error(`setup: ${o.runId} ended before its body held: ${show(r.result)} ${r.stderr.slice(-300)}`); })]);
  return { runId: o.runId, hold, running, pid: () => Number(readFileSync(hold.ready, 'utf8').trim()) };
}

/** Bring the held twin to `end` (`alive`: leave it in its body). Returns what its process answered, if it ended. */
export async function endHeld(held: Held, end: TwinEnd): Promise<any> {
  if (end === 'alive') return undefined;
  if (end === 'dead') {
    process.kill(held.pid(), 'SIGKILL');
    const r = await held.running;
    expect(r.signal, `setup: ${held.runId} died by SIGKILL (code ${r.code}): ${r.stderr.slice(-300)}`).toBe('SIGKILL');
    return r;
  }
  writeFileSync(held.hold.release, 'go');
  const r = await held.running;
  if (end === 'completed') expect(r.result?.text, `setup: ${held.runId} completes: ${show(r.result)} ${r.stderr.slice(-300)}`).toBe('paid');
  return r;
}

/** Let a still-held twin go (cleanup of an `alive` world). */
export async function releaseHeld(held: Held): Promise<void> {
  if (!existsSync(held.hold.release)) writeFileSync(held.hold.release, 'go');
  await held.running;
}

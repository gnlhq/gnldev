// Test-side helpers for the "side-effecting tool that throws" scenarios (ruling R12): one throwing turn of a
// run through each entry, continuations of it, the person's two answers, and the observations every
// scenario ends with. Builds on the round-1 helpers (database per scenario, processes with an exact pid,
// the effects count, the run list and `pendingWork` read like `gnl pending`).
import { expect } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { declareInDoubtDone, declareInDoubtNotDone } from '../../src/index.js';
import { freshDb, runProcess, effects, observe, TERMINAL, sleep, type Db, type Exit, type Entry, type Seen } from '../outcome-unknown/harness.js';
import { CREATE_TABLES, KEYS_TABLE, OTHERS_TABLE, CALLS_TABLE, type ThrowCfg } from './outcome-unknown-throw-scenario.js';

export { freshDb, effects, observe, TERMINAL, sleep, type Db, type Exit, type Entry, type Seen };
export const PG_BASE = process.env.GNL_PG_URL;

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'outcome-unknown-throw-worker.ts');
let turnSeq = 0;

export interface TurnOpts { runId: string; entry: Entry; tool: ThrowCfg; start?: boolean; approvals?: Record<string, boolean>; preset?: 'critical' | 'assistant' | 'headless' }

/** One turn of the run through `entry`, in a process of its own. */
export function turn(db: Db, o: TurnOpts): Promise<Exit> {
  const result = join(db.dir, `throw-turn-${turnSeq++}.json`);
  return runProcess(WORKER, { db: db.url, runId: o.runId, entry: o.entry, start: o.start === true, approvals: o.approvals, tool: o.tool, preset: o.preset, result }, result);
}

async function withPool<T>(db: Db, f: (q: (sql: string) => Promise<any[]>) => Promise<T>): Promise<T> {
  const pool = helperPool(db.url);
  try {
    for (const sql of CREATE_TABLES) await pool.query(sql);
    return await f(async (sql) => (await pool.query(sql)).rows);
  } finally { await pool.end(); }
}
/** The idempotency keys each execution of the body received, in order. */
export const keysSeen = (db: Db): Promise<Array<string | null>> => withPool(db, async (q) => (await q(`SELECT key FROM ${KEYS_TABLE} ORDER BY id`)).map((r) => r.key));
/** How many times the side-effecting tool `name` (noteA / noteB) ran. */
export const othersCount = (db: Db, name: string): Promise<number> => withPool(db, async (q) => Number((await q(`SELECT count(*)::int AS n FROM ${OTHERS_TABLE} WHERE name = '${name}'`))[0].n));

/** R22: the call log in order: 'recover' / 'body' (a tool's own calls) and 'model' (a model step that saw a tool result, with what it saw). Needs `callLog` on the tool. */
export const callLog = (db: Db): Promise<Array<{ kind: 'recover' | 'body' | 'model'; detail: string | null; pid: number }>> => withPool(db, async (q) => (await q(`SELECT kind, detail, pid FROM ${CALLS_TABLE} ORDER BY id`)) as any);

export interface Driven { approvals: Record<string, boolean>; turns: Exit[]; texts: string[] }

/**
 * Starts the run through `entry` and answers yes to every question until the body has run (the effects
 * table has a row) or the run stops asking. The body throws; nobody dies. Returns the approvals given (the
 * map a client would keep and send again) and every turn.
 */
export async function driveToTheThrow(db: Db, runId: string, tool: ThrowCfg, entry: Entry, preset?: TurnOpts['preset']): Promise<Driven> {
  const approvals: Record<string, boolean> = {};
  const turns: Exit[] = [];
  const texts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const t = await turn(db, { runId, entry, tool, start: i === 0, approvals: { ...approvals }, preset });
    turns.push(t);
    if (typeof t.result?.text === 'string') texts.push(t.result.text);
    if ((await effects(db)) > 0) return { approvals, turns, texts };
    const next: string | undefined = t.result?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
    if (!next) throw new Error(`setup: the turn neither ran the body nor asked a new question: ${JSON.stringify(t.result)} ${t.stderr.slice(-400)}`);
    approvals[next] = true;
  }
  throw new Error('setup: the run kept asking');
}

/**
 * R22: like `driveToTheThrow`, but for a body that fails BEFORE its effect (`throw-before`, `did-not-run`): stops once
 * the body has been executed (a row in the keys table), not once an effect landed. Unchanged helper beside it.
 */
export async function driveToTheFailure(db: Db, runId: string, tool: ThrowCfg, entry: Entry, preset?: TurnOpts['preset']): Promise<Driven> {
  const approvals: Record<string, boolean> = {};
  const turns: Exit[] = [];
  const texts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const t = await turn(db, { runId, entry, tool, start: i === 0, approvals: { ...approvals }, preset });
    turns.push(t);
    if (typeof t.result?.text === 'string') texts.push(t.result.text);
    if ((await keysSeen(db)).length > 0) return { approvals, turns, texts };
    const next: string | undefined = t.result?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
    if (!next) throw new Error(`setup: the turn neither ran the body nor asked a new question: ${JSON.stringify(t.result)} ${t.stderr.slice(-400)}`);
    approvals[next] = true;
  }
  throw new Error('setup: the run kept asking');
}

/**
 * Gives the framework the chance to run the tool again on its own: continuations through `entry` — the
 * approvals a client holds sent again (twice) and then no approvals at all (a restarted caller, a sweep).
 */
export async function continueAgain(db: Db, runId: string, tool: ThrowCfg, entry: Entry, approvals: Record<string, boolean>, preset?: TurnOpts['preset']): Promise<string[]> {
  const texts: string[] = [];
  for (const a of [approvals, approvals, {}]) {
    const t = await turn(db, { runId, entry: entry === 'runDurable' ? 'runDurable' : entry, tool, approvals: { ...a }, preset, start: false });
    if (typeof t.result?.text === 'string') texts.push(t.result.text);
  }
  return texts;
}

/** The `pay` call the store lists as in doubt, if any. */
export function payInDoubt(seen: Seen, runId: string) {
  return seen.pending.inDoubt.find((c) => c.runId === runId && c.toolName === 'pay');
}

/**
 * The three observations R12 names, on one run: the effect landed `landed` times, the run is not over (it
 * waits on the outcome question), and `gnl pending` (pendingWork) lists the call as in doubt.
 */
export async function expectParkedOnTheOutcomeQuestion(db: Db, runId: string, landed: number, what = 'the framework executed the tool again on its own'): Promise<Seen> {
  expect(await effects(db), `${what}: expected ${landed} effect(s)`).toBe(landed);
  const seen = await observe(db, runId);
  expect(TERMINAL.has(String(seen.status)), `the run must wait on the outcome question, but the run list says '${seen.status}'`).toBe(false);
  expect(payInDoubt(seen, runId), `pendingWork(journal).inDoubt must list the call 'pay'; inDoubt=${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolName, c.toolCallId, c.status]))}`).toBeDefined();
  return seen;
}

/** The person's answer to the question the store lists for `pay`. Returns whether it was recorded. */
export async function answer(db: Db, runId: string, how: 'ran' | 'did-not-run'): Promise<boolean> {
  const seen = await observe(db, runId);
  const call = payInDoubt(seen, runId);
  expect(call, `the person has nothing to answer: pendingWork(journal).inDoubt=${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolName]))}, run list says '${seen.status}'`).toBeDefined();
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    return how === 'ran'
      ? await declareInDoubtDone(storage.runs as any, call!, { by: 'tester' })
      : await declareInDoubtNotDone(storage.runs as any, call!, { by: 'tester' });
  } finally { await storage.close?.().catch(() => {}); }
}

/** Waits (bounded) for the effects table to reach `n` rows: an outside system landing its effect. */
export async function waitForEffects(db: Db, n: number, ms = 20_000): Promise<number> {
  const end = Date.now() + ms;
  let c = await effects(db);
  while (c < n && Date.now() < end) { await sleep(200); c = await effects(db); }
  return c;
}

/** What the run list says right after the throwing turn, before any continuation (read now, asserted after the continuations so a silent re-execution is reported first). */
export async function statusRightAfterTheThrow(db: Db, runId: string): Promise<string | undefined> {
  return (await observe(db, runId)).status;
}
/** R12 point 2: right after the throw the run is not over — it waits on the outcome question. */
export function expectWaitedRightAfterTheThrow(status: string | undefined): void {
  expect(TERMINAL.has(String(status)), `right after the throw the run must wait on the outcome question, but the run list said '${status}' (the thrown error was handed to the model as a plain failure)`).toBe(false);
}

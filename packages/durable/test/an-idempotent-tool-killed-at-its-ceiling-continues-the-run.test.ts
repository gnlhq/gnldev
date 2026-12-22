// Ruling W7 (K-1, round 6; Q6 at the ceiling, V3's principle): an `idempotent: true` tool whose body throws on every
// attempt makes `maxRetries` attempts inside its step (Q6.1). If the process is SIGKILLed AFTER the last failed
// attempt's record is written and BEFORE the step's result is recorded (the model has not been handed the final
// error), the continuation ends the call the same way as without the kill: the model receives the RECORDED final
// error with its attempt count and the run goes on and completes. `RetryLimitExceededError` is not thrown at the
// run for a failure the model has not been handed yet, and no body runs beyond maxRetries (V4: the ceiling holds).
//
// Scenario: fixtures/an-idempotent-tool-ceiling-worker.ts (a reduced copy of the Q6 worker): real Postgres, real
// processes, a SIGKILL of the worker's own pid inside the model's first call that holds a tool result, i.e. after
// the third failed attempt's record and before step 2 is recorded (deterministic: the call IS that step's model
// call). Bodies are rows of a table with no unique constraint.
//   (a) kill, then one continuation: the run completes; the model's call in the continuation was given the recorded
//       final error with its attempt count (loose match); bodies == maxRetries overall; the run is `completed`.
//   (b) control (no kill): the same end state: completed, the model told the error with its count, bodies == maxRetries.
//   (c) kill, then TWO continuations: the second changes nothing (the continuation's step is recorded now).
//
// PROPOSED SURFACE: none beyond today's API (the attempt count in the error text is Q6.3, matched loosely: V5).
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, runProcess, observe, type Db, type Exit } from './outcome-unknown/harness.js';

/** The engine default for a tool that declares no `maxRetries` (durable-tool.ts DEFAULT_MAX_RETRIES). */
const DEFAULT_MAX_RETRIES = 3;
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'an-idempotent-tool-ceiling-worker.ts');
const T = { timeout: 120_000 };
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

let seq = 0;
function turn(db: Db, runId: string, kill: boolean): Promise<Exit> {
  const result = join(db.dir, `ceiling-${seq++}.json`);
  return runProcess(WORKER, { db: db.url, runId, kill, result }, result);
}
const TABLES = [
  'CREATE TABLE IF NOT EXISTS ceiling_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, key text, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS ceiling_flags (name text PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS ceiling_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, seen text NOT NULL)',
];
async function read(db: Db, runId: string): Promise<{ bodies: number; keys: Array<string | null>; seen: Array<{ pid: number; seen: string }> }> {
  const pool = helperPool(db.url);
  try {
    for (const sql of TABLES) await pool.query(sql);
    const execs = (await pool.query('SELECT key FROM ceiling_execs WHERE run_id = $1 ORDER BY id', [runId])).rows;
    const seen = (await pool.query('SELECT pid, seen FROM ceiling_seen WHERE run_id = $1 ORDER BY id', [runId])).rows;
    return { bodies: execs.length, keys: execs.map((r: any) => r.key), seen };
  } finally { await pool.end(); }
}
let ids = 0;
const rid = (tag: string) => `w7-${tag}-${process.pid}-${ids++}`;
/** Loose (V5): the attempt count near the word "attempt". */
const countedIn = (text: string) => new RegExp(`attempt[^]{0,80}\\b${DEFAULT_MAX_RETRIES}\\b|\\b${DEFAULT_MAX_RETRIES}\\b[^]{0,40}attempt`, 'i').test(text);

describe.skipIf(!PG_BASE)('W7 · an idempotent tool failing on every attempt, killed after the last failed attempt\'s record and before the step\'s result is recorded', () => {
  it('(a) SIGKILL there, one continuation: the run completes, the model is handed the recorded final error WITH its attempt count, RetryLimitExceededError is not thrown at the run, no body beyond maxRetries', T, async () => {
    const db = freshDb(); dbs.push(db);
    const runId = rid('kill');
    const first = await turn(db, runId, true);
    const afterKill = await read(db, runId);
    expect(first.signal, `setup: the process dies in the model call that would receive the step's result: ${JSON.stringify(first.result)} ${first.stderr.slice(-300)}`).toBe('SIGKILL');
    expect(afterKill.bodies, 'setup: the step made maxRetries attempts, all failed, before the kill').toBe(DEFAULT_MAX_RETRIES);
    expect(afterKill.seen, 'setup: the model never saw the step\'s result in the killed process').toEqual([]);
    const second = await turn(db, runId, true);
    const after = await read(db, runId);
    console.log(`[w7] continuation result=${JSON.stringify(second.result)} bodies=${after.bodies} seen=${JSON.stringify(after.seen)} stderr=${second.stderr.slice(-200)}`);
    expect(second.result?.name, `the continuation threw ${second.result?.name} at the run for a failure the model had not been handed yet (W7: the model receives the recorded final error and the run goes on): ${second.result?.message}`).not.toBe('RetryLimitExceededError');
    expect(second.result?.ok, `the continuation finishes the run (W7): ${JSON.stringify(second.result)}`).toBe(true);
    expect(after.bodies, 'no extra attempt: bodies == maxRetries overall (V4, the ceiling holds)').toBe(DEFAULT_MAX_RETRIES);
    expect(new Set(after.keys).size, `every attempt carried ONE idempotency key: ${JSON.stringify(after.keys)}`).toBe(1);
    const told = after.seen.at(-1)?.seen ?? '';
    expect(told, `the model was handed the recorded error: ${told}`).toMatch(/refused/);
    expect(countedIn(told), `the error the model receives states the number of attempts (loose: ${DEFAULT_MAX_RETRIES} near "attempt"): ${told}`).toBe(true);
    expect((await observe(db, runId)).status, 'the run is completed').toBe('completed');
  });

  it('(b) control, no kill: the same end state: completed, the model told the final error with its count, bodies == maxRetries', T, async () => {
    const db = freshDb(); dbs.push(db);
    const runId = rid('nokill');
    const r = await turn(db, runId, false);
    const after = await read(db, runId);
    expect(r.result?.ok, `the run completes: ${JSON.stringify(r.result)} ${r.stderr.slice(-200)}`).toBe(true);
    expect(after.bodies, 'maxRetries bodies').toBe(DEFAULT_MAX_RETRIES);
    const told = after.seen.at(-1)?.seen ?? '';
    expect(told).toMatch(/refused/);
    expect(countedIn(told), `the error states the number of attempts: ${told}`).toBe(true);
    expect((await observe(db, runId)).status).toBe('completed');
  });

  it('(c) SIGKILL there, two continuations: what the model was handed is the same text as without the kill, and the second continuation changes nothing', T, async () => {
    const db = freshDb(); dbs.push(db);
    const runId = rid('kill2');
    expect((await turn(db, runId, true)).signal, 'setup: killed').toBe('SIGKILL');
    const second = await turn(db, runId, true);
    const afterSecond = await read(db, runId);
    const third = await turn(db, runId, true);
    const afterThird = await read(db, runId);
    expect(second.result?.ok, `the first continuation finishes the run: ${JSON.stringify(second.result)}`).toBe(true);
    expect(third.result?.ok, `the second continuation replays the ending: ${JSON.stringify(third.result)}`).toBe(true);
    expect(third.result?.text, 'the same ending').toBe(second.result?.text);
    expect({ bodies: afterThird.bodies, seen: afterThird.seen.length }, 'a second continuation changes nothing').toEqual({ bodies: afterSecond.bodies, seen: afterSecond.seen.length });
    expect(afterThird.bodies, 'bodies == maxRetries').toBe(DEFAULT_MAX_RETRIES);
  });
});

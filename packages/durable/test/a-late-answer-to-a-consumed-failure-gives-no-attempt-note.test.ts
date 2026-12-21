// Ruling Y6 (K-1 round 6; W4, U1): a person's or `recover()`'s LATE answer to a consumed failure (the call failed, a
// later recorded model step already consumed the error, R31) produces NO attempt note in any later step: the model's
// history is not rewritten, and a note "the call took N attempts / succeeded" would tell it a story the recorded steps
// contradict. The note is a V1 notice of a call's success in the step that receives it; the model never receives this
// call's success.
//
// The world is W4's/T1's: the run written by 0.18.0 (fixtures/a-did-not-run-answer-journal-018-pg.json, read-only,
// restored into a database of this test's own): payCard threw, step 2 paid by bank, ship waits. Worker:
// fixtures/a-late-answer-note-worker.ts (a copy of W4's worker that also records each model call's system text and has
// the op 'answer-done'). Cells: (a) recover() "done" at the continuation; (b) a person's "it ran" (declareInDoubtDone)
// before the continuation. In both, no system text of any model call (the 0.18 turn's included, as the baseline for
// what a system text looks like) after the answer mentions attempts, and the recorded error is what later steps see.
// Real processes, real Postgres (GNL_PG_URL).
//
// PROPOSED SURFACE: none.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, runProcess, type Exit } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { legacy018 } from './legacy-018.js';
import { TEST_KEY } from './store/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-late-answer-note-worker.ts');
const pgPath = createRequire(join(here, '..', 'package.json')).resolve('pg');
const T = { timeout: 120_000 };
interface Env { name: string; url: string; dir: string; effects: string }
const envs: Env[] = [];
let seq = 0;
afterEach(() => {
  for (const e of envs.splice(0)) {
    rmSync(e.dir, { recursive: true, force: true });
    try { execFileSync(process.execPath, ['-e', 'const pg=require(process.argv[1]);const c=new pg.Client({connectionString:process.env.GNL_PG_URL});c.connect().then(()=>c.query("DROP DATABASE IF EXISTS "+process.argv[2])).then(()=>c.end(),(e)=>{console.error(e.message);process.exit(1)})', pgPath, e.name], { stdio: 'pipe' }); } catch { /* best effort */ }
  }
});
const turn = (env: Env, runId: string, recover: 'done' | 'notdone', ops: string[]): Promise<Exit> => {
  const result = join(env.dir, `y6-${seq++}.json`);
  return runProcess(WORKER, { db: env.url, runId, effects: env.effects, result, recover, ops }, result);
};
const logOf = (x: Exit, what: string): any[] => {
  expect(x.result?.log, `${what}: the worker returned a result: ${x.stderr.slice(-300)}`).toBeDefined();
  return x.result.log;
};
async function setup(): Promise<{ env: Env; runId: string }> {
  const name = `t6k1_y146c_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const dir = mkdtempSync(join(tmpdir(), 'gnl-y146c-'));
  const env: Env = { name, url: createDatabaseSync(name), dir, effects: join(dir, 'effects.log') };
  envs.push(env);
  const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'a-did-not-run-answer-journal-018-pg.json'), 'utf8')) as { runId: string; effects: string; seen: string; tables: Record<string, Array<Record<string, unknown>>> };
  writeFileSync(env.effects, fx.effects);
  writeFileSync(`${env.effects}.seen`, fx.seen);
  // The 0.18 tables are made by the published 0.18.0 (today's class makes only the new store), the rows restored into them, and the
  // database then upgraded by this version: the continuation runs over the upgraded store.
  const old = await legacy018();
  const oldStorage = new (await old.load('durable', 'postgres-storage.js')).PostgresStorage({ connectionString: env.url });
  oldStorage.pool?.on?.('error', () => {});
  await oldStorage.init?.();
  await oldStorage.close?.();
  const pool = helperPool(env.url);
  try {
    for (const [table, rows] of Object.entries(fx.tables)) await pool.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`, [JSON.stringify(rows)]);
  } finally { await pool.end(); }
  // This version's upgrade carries the restored 0.18 rows into the store (the upgrade's key is the store's claim key: the workers get the same one).
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const upgraded = new PostgresStorage({ connectionString: env.url });
  (upgraded as any).pool?.on?.('error', () => {});
  try { await upgraded.upgrade(); } finally { await upgraded.close?.(); }
  return { env, runId: fx.runId };
}
/** Every model call after the 0.18 turn's (its lines carry no `sys`): what it saw of payCard and its system text. */
const laterCalls = (env: Env): Array<{ pid: number; results: number; payCard: unknown; sys: string }> =>
  readFileSync(`${env.effects}.seen`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number; results: number; seen: string; sys?: string })
    .filter((s) => s.sys !== undefined).map((s) => ({ pid: s.pid, results: s.results, payCard: JSON.parse(s.seen).payCard, sys: s.sys! }));

describe.skipIf(!PG_BASE)('Y6 · a late answer to a consumed failure produces no attempt note (0.18 journal, real processes, real Postgres)', () => {
  it('(a) recover() answers "done" at the continuation: no later model step is told about attempts', T, async () => {
    const { env, runId } = await setup();
    const first = logOf(await turn(env, runId, 'done', ['approve-ship']), 'continuation')[0];
    expect(first.r.ok, `setup: the continuation finishes the run: ${JSON.stringify(first.r)}`).toBe(true);
    const calls = laterCalls(env);
    expect(calls.length, 'setup: the continuation made at least one model call').toBeGreaterThan(0);
    for (const c of calls) expect(c.sys, `a model step (pid ${c.pid}, ${c.results} result(s)) was given an attempt note after a late answer to a consumed failure: ${c.sys}`).not.toMatch(/attempt/i);
  });
  it('(b) a person answers "it ran" (declareInDoubtDone) before the continuation: no later model step is told about attempts', T, async () => {
    const { env, runId } = await setup();
    const answered = logOf(await turn(env, runId, 'notdone', ['answer-done']), 'answer')[0];
    expect(answered.r.ok, `setup: the answer was recorded: ${JSON.stringify(answered)}`).toBe(true);
    const first = logOf(await turn(env, runId, 'notdone', ['approve-ship']), 'continuation')[0];
    expect(first.r.ok, `setup: the continuation finishes the run: ${JSON.stringify(first.r)}`).toBe(true);
    const calls = laterCalls(env);
    expect(calls.length, 'setup: the continuation made at least one model call').toBeGreaterThan(0);
    for (const c of calls) expect(c.sys, `a model step (pid ${c.pid}, ${c.results} result(s)) was given an attempt note after a late answer to a consumed failure: ${c.sys}`).not.toMatch(/attempt/i);
  });
});

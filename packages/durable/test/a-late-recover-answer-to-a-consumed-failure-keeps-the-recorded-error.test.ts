// Ruling W4 (K-1, round 6; U1 extended): a late answer never rewrites history, whoever gives it. When a failure that
// a later recorded step already consumed is answered "done" by `recover()` on a continuation, the call is settled
// as SUCCEEDED on its record (for operators and duplicate checks) and the model keeps the RECORDED ERROR, on that
// continuation and every later one, exactly as when a person answers "it ran" (U1). The body is not run again;
// the card/bank counts are R31's (card 0, bank 1).
//
// Which class reaches recover() on a consumed failure today (read in durable-tool.ts, `historyAnswer` ~:1195 and
// `settleDoubt`/`settleWith` ~:1432): the UNANSWERED side-effecting `failed` record. `historyAnswer` replays the
// recorded error only for a failed record that owes no outcome question (`!owesOutcomeQuestion`: didNotRun, side-effect
// free, idempotent, or answered "it did not run"); a side-effecting `failed` record with none of those still owes the
// outcome question, so it falls through to the ladder (`settleDoubt`), recover() is asked, and `{done:true, output}`
// goes to `settleWith`, whose output is what the call answers with: the model's history is rewritten.
// How such a record can have been consumed by a later step: on this branch a side-effecting throw asks recover() AT
// THE THROW and then the run waits (no model step follows), so no run of this branch produces it; a run written by
// 0.18.0 does (0.18 handed the thrown error to the model and kept the record `failed`, unanswered; R20 lists it
// in doubt). So the scenario is the one of T1 (a-did-not-run-answer-to-a-consumed-failure-runs-nothing.test.ts):
// the 0.18.0 journal fixture (read-only here) restored into a database of this test's own, and a continuation
// whose `payCard` has a recover() hook that answers "done" late.
//
// Scenario: fixtures/a-late-recover-answer-worker.ts (a copy of the T1 worker with the recover() hook), one real
// process per turn, real Postgres (gated by GNL_PG_URL). Effects are lines appended to a file (the claim is about
// what the engine runs again, not about a crash). Cells:
//   (a) recover() "done" at the continuation: body not run, card 0 / bank 1, every later step sees the RECORDED
//       error (not recover's output), the final text carries the recorded error, a second continuation changes
//       nothing; recover() WAS asked (setup of the next cell).
//   (b) the call's record: `succeeded` on the record, and nothing is listed in doubt any more.
//   (c) control (GREEN): recover() "not done": body not run, recorded error, same counts.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, runProcess, type Db, type Exit } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { legacy018 } from './legacy-018.js';
import { TEST_KEY } from './store/harness.js';
import { callRecordOnStore } from './store-side-rows.js';
import { scopeOf } from '../src/store-scope.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-late-recover-answer-worker.ts');
const T = { timeout: 120_000 };
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

interface Env { db: Db; effects: string }
let seq = 0;
function turn(env: Env, runId: string, recover: 'done' | 'notdone', ops: string[]): Promise<Exit> {
  const result = join(env.db.dir, `late-recover-${seq++}.json`);
  return runProcess(WORKER, { db: env.db.url, runId, effects: env.effects, result, recover, ops }, result);
}
const logOf = (x: Exit, what: string): any[] => {
  expect(x.result?.log, `${what}: the worker returned a result: ${x.stderr.slice(-300)}`).toBeDefined();
  return x.result.log;
};

/** The journal 0.18.0 wrote (fixtures/a-did-not-run-answer-journal-018-pg.json, read-only), restored into a database this branch initialized. */
async function setup(): Promise<{ env: Env; runId: string }> {
  const db = freshDb(); dbs.push(db);
  const env: Env = { db, effects: join(db.dir, 'effects.log') };
  const fx = JSON.parse(readFileSync(join(here, 'fixtures', 'a-did-not-run-answer-journal-018-pg.json'), 'utf8')) as { runId: string; effects: string; seen: string; tables: Record<string, Array<Record<string, unknown>>> };
  writeFileSync(env.effects, fx.effects);
  writeFileSync(`${env.effects}.seen`, fx.seen);
  // The 0.18 tables are made by the published 0.18.0 (today's class makes only the new store), the rows restored into them, and the
  // database then upgraded by this version: the continuation runs over the upgraded store.
  const old = await legacy018();
  const oldStorage = new (await old.load('durable', 'postgres-storage.js')).PostgresStorage({ connectionString: db.url });
  oldStorage.pool?.on?.('error', () => {});
  await oldStorage.init?.();
  await oldStorage.close?.();
  const pool = helperPool(db.url);
  try {
    for (const [table, rows] of Object.entries(fx.tables)) await pool.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`, [JSON.stringify(rows)]);
  } finally { await pool.end(); }
  // This version's upgrade carries the restored 0.18 rows into the store (the upgrade's key is the store's claim key: the workers get the same one).
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const upgraded = new PostgresStorage({ connectionString: db.url });
  (upgraded as any).pool?.on?.('error', () => {});
  try { await upgraded.upgrade(); } finally { await upgraded.close?.(); }
  return { env, runId: fx.runId };
}

const lines = (env: Env) => (existsSync(env.effects) ? readFileSync(env.effects, 'utf8').split('\n') : []);
const n = (env: Env, w: string) => lines(env).filter((l) => l.startsWith(`${w} `)).length;
const counts = (env: Env) => ({ cardBodies: n(env, 'payCard-body'), cardCharged: n(env, 'card-charged'), bankCharged: n(env, 'bank-charged'), shipped: n(env, 'shipped') });
/** What every model call that saw at least one tool result saw for payCard, in order (the 0.18 turn's step 2 first). */
const payCardSeen = (env: Env): Array<{ pid: number; results: number; payCard: unknown }> =>
  readFileSync(`${env.effects}.seen`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number; results: number; seen: string })
    .filter((s) => s.results > 0).map((s) => ({ pid: s.pid, results: s.results, payCard: JSON.parse(s.seen).payCard }));

/** The call's record in the run's journal, and what `pendingWork` lists in doubt (read like `gnl pending`). */
async function readCall(env: Env, runId: string): Promise<{ record: any; inDoubt: string[] }> {
  const storage: any = new PostgresStorage({ connectionString: env.db.url });
  storage.pool?.on?.('error', () => {});
  try {
    // The call's record is the store's (`tool_calls`), read as the engine reads it.
    const sc = await scopeOf(storage.runs, 'a-late-recover');
    const row = (await sc.store.toolCalls.listRunCalls({ ...sc.at, runId } as never)).find((r) => r.toolCallId.includes('call-card'));
    const rec = row ? (await callRecordOnStore(storage.runs, runId, row.toolCallId))?.record : undefined;
    const pending = await (await import('../src/index.js')).pendingWork(storage.runs);
    return { record: rec, inDoubt: pending.inDoubt.filter((c: any) => c.runId === runId).map((c: any) => c.toolCallId) };
  } finally { await storage.close?.().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('W4 · a run written by 0.18 (payCard threw, step 2 paid by bank, ship waits) continued where payCard\'s recover() answers late', () => {
  async function continuedTwice(recover: 'done' | 'notdone') {
    const { env, runId } = await setup();
    expect(counts(env), 'setup: what 0.18 left').toEqual({ cardBodies: 1, cardCharged: 0, bankCharged: 1, shipped: 0 });
    const recorded = payCardSeen(env)[0]!.payCard;
    expect(JSON.stringify(recorded), 'setup: the recorded step 2 saw payCard\'s failure').toMatch(/refused/);
    const p = logOf(await turn(env, runId, recover, ['pending']), 'pending')[0];
    expect(p.r.inDoubt.some((c: string) => c.startsWith('call-card')), `setup: payCard is listed in doubt before the continuation (R20); ${JSON.stringify(p)}`).toBe(true);
    const first = logOf(await turn(env, runId, recover, ['approve-ship']), 'first continuation')[0];
    const afterFirst = counts(env);
    const recoversAfterFirst = n(env, 'payCard-recover');
    const second = logOf(await turn(env, runId, recover, ['approve-ship']), 'second continuation')[0];
    return { env, runId, recorded, first, second, afterFirst, afterSecond: counts(env), recoversAfterFirst };
  }

  it('(a) recover() answers "done" late: the body does not run, card 0 / bank 1, every later model step and the final text keep the RECORDED error (never recover\'s output), a second continuation changes nothing', T, async () => {
    const r = await continuedTwice('done');
    const seen = payCardSeen(r.env);
    console.log(`[w4] counts=${JSON.stringify(r.afterSecond)} recover asked ${r.recoversAfterFirst}x; payCard as seen by each later step=${JSON.stringify(seen.map((s) => s.payCard))}; first=${JSON.stringify(r.first.r)}`);
    expect(r.afterFirst.cardBodies, 'payCard\'s body ran again although a later recorded step had consumed its error (R31, W4)').toBe(1);
    expect(r.afterFirst.cardCharged, 'the card was charged although the recorded step 2 had paid by bank').toBe(0);
    expect(r.afterFirst.bankCharged, 'the bank payment of the recorded step 2 is not repeated').toBe(1);
    expect(r.afterFirst.shipped, 'the continuation went on: ship ran once').toBe(1);
    for (const s of seen) {
      expect(s.payCard, `a later model step (pid ${s.pid}, ${s.results} result(s)) was told something about payCard other than the recorded error (W4: a late recover() answer does not rewrite history; recover said ${JSON.stringify({ paid: 'card', via: 'recover' })})`).toEqual(r.recorded);
    }
    expect(r.first.r.ok, `the continuation finishes the run: ${JSON.stringify(r.first.r)}`).toBe(true);
    expect(String(r.first.r.text), 'the final answer carries the recorded error').toMatch(/refused/);
    expect(String(r.first.r.text), 'the final answer does not carry recover()\'s output').not.toContain('recover');
    expect(r.afterSecond, 'a second continuation changes nothing').toEqual(r.afterFirst);
    expect(String(r.second.r.text), 'a second continuation replays the same ending').toBe(String(r.first.r.text));
  });

  it('(b) the same continuation: the call\'s record is settled as `succeeded` (for operators and duplicate checks), recover() was asked, nothing is listed in doubt any more', T, async () => {
    const r = await continuedTwice('done');
    const { record, inDoubt } = await readCall(r.env, r.runId);
    console.log(`[w4] call record=${JSON.stringify(record)} inDoubt=${JSON.stringify(inDoubt)}`);
    expect(r.recoversAfterFirst, 'setup: the continuation asked payCard\'s recover() (the ladder, as for any call in doubt)').toBeGreaterThanOrEqual(1);
    expect(record?.status, `W4: the call is settled as succeeded on its record (what recover() answered), not left failed/in doubt: ${JSON.stringify(record)}`).toBe('succeeded');
    expect(inDoubt, 'nothing is listed in doubt for the settled call').toEqual([]);
  });

  it('(c) control: recover() answers "not done": the body does not run, the recorded error is what every step sees, card 0 / bank 1 (GREEN today)', T, async () => {
    const r = await continuedTwice('notdone');
    const seen = payCardSeen(r.env);
    expect(r.afterFirst.cardBodies, 'the body did not run again').toBe(1);
    expect(r.afterFirst.cardCharged).toBe(0);
    expect(r.afterFirst.bankCharged).toBe(1);
    for (const s of seen) expect(s.payCard, `a later step saw something other than the recorded error (pid ${s.pid})`).toEqual(r.recorded);
    expect(r.afterSecond, 'a second continuation changes nothing').toEqual(r.afterFirst);
  });
});

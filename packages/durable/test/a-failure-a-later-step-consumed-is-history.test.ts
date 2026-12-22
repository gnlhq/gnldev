// Ruling R31 (K-1, round 4; measured by the test writer, `.impl/t4-s4-tip.log`, `t4-s4-main.log`): a failed call
// whose error a LATER RECORDED model step already consumed is history. On any continuation it is answered with the
// same recorded error and its body never runs again. R22's new attempt on a continuation applies ONLY while the
// call's own step is still the open one (no later model step of the run is recorded).
//
// Measured before: `payCard` failed as "did not run", the recorded next step paid by bank, the run continued,
// payCard's body ran again — card AND bank charged — and the final step was told payCard succeeded, contradicting
// the recorded step. On the tip for ToolDidNotRunError and recover() "not done"; on 0.18 for recover() "not done".
//
// Scenario: packages/durable/test/fixtures/a-consumed-failure-worker.ts (real Postgres, one database per test, real
// processes, a real SIGKILL of the worker's own pid). Effects are rows of a table with no unique constraint.
//
// Classes (R31: "whatever its class"): ToolDidNotRunError, recover() "not done", a side-effect-free tool
// (`sideEffect: false`) and an `idempotent: true` tool are all pinned (Q6, answered 2026-11-15: the engine retries an
// idempotent tool INSIDE the step, up to `maxRetries`, before the model sees anything; once the model has the FINAL
// error, R31 applies to this class as to every other, and the Q6 exception in the code is removed). The idempotent
// payCard fails on EVERY attempt, so after step 2 is recorded its body count is whatever the in-step attempts made
// (`maxRetries`; one today) and a continuation must not add to it.
//
// PROPOSED SURFACE: none beyond today's API (the idempotent cells rest on Q6 point 1 and 4).
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, runProcess, observe, type Db, type Exit } from './outcome-unknown/harness.js';

/** The same tables the worker creates (fixtures/a-consumed-failure-worker.ts). */
const CONSUMED_TABLES = [
  'CREATE TABLE IF NOT EXISTS consumed_effects (id bigserial PRIMARY KEY, run_id text NOT NULL, what text NOT NULL, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS consumed_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, results int NOT NULL, seen text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS consumed_flags (name text PRIMARY KEY)',
];
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'a-consumed-failure-worker.ts');
const T = { timeout: 120_000 };
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

type Cls = 'dnr' | 'recover' | 'idempotent' | 'readonly';
type Stop = 'suspend' | 'kill' | 'kill-before-step-2';
let seq = 0;
function turn(db: Db, o: { runId: string; cls: Cls; stop: Stop; approvals?: Record<string, boolean> }): Promise<Exit> {
  const result = join(db.dir, `consumed-${seq++}.json`);
  return runProcess(WORKER, { db: db.url, result, ...o }, result);
}

async function withPool<R>(db: Db, f: (q: (sql: string, p?: unknown[]) => Promise<any[]>) => Promise<R>): Promise<R> {
  const pool = helperPool(db.url);
  try {
    for (const sql of CONSUMED_TABLES) await pool.query(sql);
    return await f(async (sql, p) => (await pool.query(sql, p)).rows);
  } finally { await pool.end(); }
}
interface Counts { cardBodies: number; cardCharged: number; bankCharged: number; shipped: number; recovers: number }
const counts = (db: Db, runId: string): Promise<Counts> => withPool(db, async (q) => {
  const rows = await q('SELECT what, count(*)::int AS n FROM consumed_effects WHERE run_id = $1 GROUP BY what', [runId]);
  const n = (w: string) => rows.find((r) => r.what === w)?.n ?? 0;
  return { cardBodies: n('payCard-body'), cardCharged: n('card-charged'), bankCharged: n('bank-charged'), shipped: n('shipped'), recovers: n('payCard-recover') };
});
/** What every model call saw for payCard (calls that saw at least one tool result), in order. */
const payCardSeen = (db: Db, runId: string): Promise<Array<{ pid: number; results: number; payCard: unknown }>> => withPool(db, async (q) =>
  (await q('SELECT pid, results, seen FROM consumed_seen WHERE run_id = $1 AND results > 0 ORDER BY id', [runId])).map((r) => ({ pid: r.pid, results: r.results, payCard: JSON.parse(r.seen).payCard })));

let ids = 0;
const rid = (tag: string) => `r31-${tag}-${process.pid}-${ids++}`;

/** Runs the scenario to the point where step 2 is recorded (suspended on ship, or killed after it), then continues twice. */
async function consumedThenContinued(db: Db, runId: string, cls: Cls, stop: 'suspend' | 'kill') {
  const first = await turn(db, { runId, cls, stop });
  let approvals: Record<string, boolean> | undefined;
  if (stop === 'suspend') {
    const ship = (first.result?.interrupts ?? []).find((i: string) => i.startsWith('call-ship'));
    expect(ship, `setup: the run suspends on ship after step 2 is recorded: ${JSON.stringify(first.result)} ${first.stderr.slice(-300)}`).toBeDefined();
    approvals = { [ship]: true };
  } else {
    expect(first.signal, `setup: the process kills itself after step 2 is recorded: ${JSON.stringify(first.result)} ${first.stderr.slice(-300)}`).toBe('SIGKILL');
  }
  const atStop = await counts(db, runId);
  if (cls === 'idempotent') expect(atStop.cardBodies, 'setup: payCard\'s body ran and failed').toBeGreaterThanOrEqual(1);
  else expect(atStop.cardBodies, 'setup: payCard\'s body ran once and failed').toBe(1);
  expect(atStop.bankCharged, 'setup: step 2 paid by bank').toBe(1);
  const second = await turn(db, { runId, cls, stop, approvals });
  const afterFirstContinuation = await counts(db, runId);
  const third = await turn(db, { runId, cls, stop, approvals });
  const afterSecondContinuation = await counts(db, runId);
  return { first, second, third, atStop, afterFirstContinuation, afterSecondContinuation };
}

describe.skipIf(!PG_BASE)('R31 · a failure that a later recorded model step consumed is history: replayed, never re-run', () => {
  for (const cls of ['dnr', 'recover', 'readonly', 'idempotent'] as const) {
    for (const stop of ['suspend', 'kill'] as const) {
      const label = `${cls === 'dnr' ? 'ToolDidNotRunError' : cls === 'recover' ? 'recover() "not done"' : cls === 'idempotent' ? 'an idempotent tool whose every in-step attempt failed' : 'a side-effect-free tool (sideEffect: false)'} · stopped by ${stop === 'suspend' ? 'an approval (suspend) and continued with it' : 'SIGKILL after step 2 is recorded'}`;
      it(`${label}: payCard's body never runs again, the card is not charged, every later step sees the same recorded error`, T, async () => {
        const db = freshDb(); dbs.push(db);
        const runId = rid(`${cls}-${stop}`);
        const r = await consumedThenContinued(db, runId, cls, stop);
        const seen = await payCardSeen(db, runId);
        console.log(`[r31] ${label}: counts=${JSON.stringify(r.afterSecondContinuation)} payCard as seen by each later step=${JSON.stringify(seen.map((s) => s.payCard))}`);
        expect(r.afterFirstContinuation.cardBodies, `a failure a later recorded step already consumed was executed again on the continuation (R31: it is history; ${r.atStop.cardBodies} body run(s) when step 2 was recorded)`).toBe(r.atStop.cardBodies);
        expect(r.afterFirstContinuation.cardCharged, 'the card was charged although the recorded step 2 had already paid by bank').toBe(0);
        expect(r.afterFirstContinuation.bankCharged, 'the bank payment of the recorded step 2 is not repeated').toBe(1);
        const recorded = seen[0]!.payCard;
        expect(JSON.stringify(recorded), 'setup: step 2 saw payCard\'s failure').toMatch(/refused/);
        for (const s of seen) {
          expect(s.payCard, `a later model step (pid ${s.pid}, ${s.results} result(s)) was told something about payCard other than the recorded error`).toEqual(recorded);
        }
        expect(r.second.result?.ok, `the continuation finishes the run: ${JSON.stringify(r.second.result)}`).toBe(true);
        expect(String(r.second.result?.text), 'the final answer carries the recorded error, not a card payment').not.toContain('"paid":"card"');
        expect((await observe(db, runId)).status).toBe('completed');
        expect(r.afterSecondContinuation, 'a second continuation changes nothing').toEqual(r.afterFirstContinuation);
        if (cls === 'idempotent') expect(r.atStop.cardBodies, 'Q6: the engine retried the idempotent tool inside step 1, before the model saw an error').toBeGreaterThan(1);
      });
    }
  }
});

describe.skipIf(!PG_BASE)('R31 siblings · while the failed call\'s own step is still the open one, R22\'s new attempt happens', () => {
  for (const cls of ['dnr', 'recover'] as const) {
    it(`${cls === 'dnr' ? 'ToolDidNotRunError' : 'recover() "not done"'} · the process dies BEFORE step 2 is recorded: the continuation attempts payCard again, the card is charged once, step 2 is decided on that outcome`, T, async () => {
      const db = freshDb(); dbs.push(db);
      const runId = rid(`${cls}-open`);
      const first = await turn(db, { runId, cls, stop: 'kill-before-step-2' });
      expect(first.signal, `setup: the process dies inside the step-2 model call: ${first.stderr.slice(-300)}`).toBe('SIGKILL');
      expect((await counts(db, runId)).cardBodies, 'setup: payCard failed once').toBe(1);
      await turn(db, { runId, cls, stop: 'kill-before-step-2' });
      const c = await counts(db, runId);
      expect(c.cardBodies, 'R22: the open step\'s failed call is attempted again on the continuation').toBe(2);
      expect(c.cardCharged, 'the new attempt charged the card once').toBe(1);
      if (cls === 'recover') expect(c.recovers, 'recover() is asked before the new attempt').toBeGreaterThanOrEqual(1);
      const seen = await payCardSeen(db, runId);
      expect(seen.at(-1)?.payCard, 'the step decided after the new attempt sees its success').toEqual({ type: 'json', value: { paid: 'card' } });
    });
  }
});

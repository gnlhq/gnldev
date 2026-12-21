// Ruling T1 (K-1 round 5, finding Y1 of the third verification): a failed call whose error a LATER RECORDED model
// step already consumed is history (R31) — and a person's answer does not make it a new attempt. The call is
// `payCard` (sideEffect: true); its body threw a plain error; the model saw the error and its recorded step 2 paid
// by bank (`payBank`) with a `confirm` sibling `ship` waiting. The run was written by 0.18.0 (journal fixtures
// below): `pendingWork` lists payCard in doubt (R20, correct). The person answers "it did not run"
// (`declareInDoubtNotDone`) and approves ship. Pinned: payCard's body does NOT run again (it would charge the card
// although step 2 already paid by bank, and the final model step would be told "paid by card", contradicting the
// recorded step 2); every later model step sees the SAME recorded error; the person's answer stays readable on
// the record as history. A second continuation changes nothing.
//   (a) "it did not run": RED today (the body runs again: card 1 + bank 1, the final step sees {paid:'card'}).
//   (b) "it ran" (U1): later steps keep the recorded story (the call's result stays the recorded error, never
//       declaredDone); the answer stays readable on the record; a second continuation changes nothing.
//   (c) no answer: control; pinned only to "no second card body".
//
// Scenario: fixtures/a-did-not-run-answer-worker.ts, one real process per turn (node --import <tsx loader>),
// scripted model, effects are lines appended to a file (the claim is about what the engine runs again, not about
// a crash, so no process dies here). Two stores: real Postgres (gated by GNL_PG_URL) and SQLite (a file).
//
// 0.18 journals: fixtures/a-did-not-run-answer-journal-018-{pg,sqlite}.json were produced on main @ 7cfef901
// (0.18.0) by ONE turn of the same worker file (copied untracked into that checkout) against a fresh Postgres
// database / a fresh SQLite file; each holds the gnl_run_journal and gnl_runs rows of the run (SQLite: also its
// gnl_run_journal_ord counter row), the effects file and what the model saw in that turn. The rows are restored
// into a database / file that THIS branch created (`init()`), not into a file 0.18 wrote byte for byte; on 0.18.0
// the turn suspended on the `ship` approval.
//
// PROPOSED SURFACE: none beyond today's API. The person's answer is checked as PRESENCE only (the `by` value
// and a not-done fact somewhere on the call's record or the records beside it); the field names are the implementer's.
import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { PG_BASE, freshDb, runProcess, type Db, type Exit } from './outcome-unknown/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { legacy018 } from './legacy-018.js';
import { restore018Upgraded } from './legacy-018-pg.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-did-not-run-answer-worker.ts');
const T = { timeout: 120_000 };
type Store = 'pg' | 'sqlite';
interface Env { store: Store; db?: Db; dir: string; file: string; effects: string; drop(): void }
const envs: Env[] = [];
afterEach(() => { envs.splice(0).forEach((e) => e.drop()); });

function newEnv(store: Store): Env {
  const db = store === 'pg' ? freshDb() : undefined;
  const dir = db?.dir ?? mkdtempSync(join(tmpdir(), 'gnl-did-not-run-answer-'));
  const env: Env = { store, db, dir, file: join(dir, 'run.sqlite'), effects: join(dir, 'effects.log'), drop() { if (db) db.drop(); else rmSync(dir, { recursive: true, force: true }); } };
  envs.push(env);
  return env;
}

let seq = 0;
function turn(env: Env, runId: string, ops: string[]): Promise<Exit> {
  const result = join(env.dir, `turn-${seq++}.json`);
  return runProcess(WORKER, { store: env.store, db: env.db?.url, file: env.file, runId, effects: env.effects, result, ops }, result);
}
const logOf = (x: Exit, what: string): any[] => {
  expect(x.result?.log, `${what}: the worker returned a result: ${x.stderr.slice(-300)}`).toBeDefined();
  return x.result.log;
};

/** The journal 0.18.0 wrote (see the header), restored into a store this branch initialized. */
async function restore018(env: Env): Promise<string> {
  const fx = JSON.parse(readFileSync(join(here, 'fixtures', `a-did-not-run-answer-journal-018-${env.store}.json`), 'utf8')) as { runId: string; effects: string; seen: string; tables: Record<string, Array<Record<string, unknown>>> };
  writeFileSync(env.effects, fx.effects);
  writeFileSync(`${env.effects}.seen`, fx.seen);
  if (env.store === 'pg') {
    // The real 0.18 PostgresStorage makes the 0.18 tables, the captured rows go in, today's upgrade() serves them.
    await restore018Upgraded(env.db!.url, { tables: fx.tables });
  } else {
    // The real 0.18 SqliteStorage makes the 0.18 file, the captured rows go in, today's upgrade() serves them.
    const old = await legacy018();
    const first = new old.SqliteStorage(env.file);
    await first.init?.();
    await first.close?.();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(env.file);
    try {
      for (const [table, rows] of Object.entries(fx.tables)) for (const row of rows) {
        const cols = Object.keys(row);
        db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(cols.map((c) => row[c]) as any[]));
      }
    } finally { db.close(); }
    const upgraded: any = new SqliteStorage(env.file);
    try { await upgraded.upgrade(); } finally { await upgraded.close?.(); }
  }
  return fx.runId;
}

interface Counts { cardBodies: number; cardCharged: number; bankCharged: number; shipped: number }
function counts(env: Env): Counts {
  const lines = existsSync(env.effects) ? readFileSync(env.effects, 'utf8').split('\n') : [];
  const n = (w: string) => lines.filter((l) => l.startsWith(`${w} `)).length;
  return { cardBodies: n('payCard-body'), cardCharged: n('card-charged'), bankCharged: n('bank-charged'), shipped: n('shipped') };
}
/** What every model call that saw at least one tool result saw for payCard, in order (the 0.18 turn's step 2 first). */
function payCardSeen(env: Env): Array<{ pid: number; results: number; payCard: unknown }> {
  return readFileSync(`${env.effects}.seen`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { pid: number; results: number; seen: string })
    .filter((s) => s.results > 0).map((s) => ({ pid: s.pid, results: s.results, payCard: JSON.parse(s.seen).payCard }));
}
/** Every record of the run that could carry the person's answer: the call's record and the keys beside it, serialized. */
async function historyOf(env: Env, runId: string): Promise<string> {
  const storage: any = env.store === 'pg' ? new PostgresStorage({ connectionString: env.db!.url }) : new SqliteStorage(env.file);
  storage.pool?.on?.('error', () => {});
  try {
    const sc = await scopeOf(storage.runs, runId);
    const out: string[] = [];
    for (const r of await sc.store.toolCalls.listRunCalls({ ...sc.at, runId } as never)) out.push(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    return out.join('\n');
  } finally { await storage.close?.().catch(() => {}); }
}

const STORES: Array<[Store, boolean]> = [['pg', !!PG_BASE], ['sqlite', true]];
for (const [store, enabled] of STORES) {
  describe.skipIf(!enabled)(`T1 · a run written by 0.18 (payCard threw, step 2 paid by bank, ship waits) on ${store === 'pg' ? 'Postgres' : 'SQLite'}`, () => {
    async function setup(): Promise<{ env: Env; runId: string }> {
      const env = newEnv(store);
      const runId = await restore018(env);
      expect(counts(env), 'setup: what 0.18 left').toEqual({ cardBodies: 1, cardCharged: 0, bankCharged: 1, shipped: 0 });
      const p = logOf(await turn(env, runId, ['pending']), 'pending')[0];
      expect(p.r.inDoubt.some((c: string) => c.startsWith('call-card')), `setup: payCard is listed in doubt (R20); ${JSON.stringify(p)}`).toBe(true);
      expect(p.r.awaiting.some((c: string) => c.startsWith('call-ship')), `setup: ship waits on its approval; ${JSON.stringify(p)}`).toBe(true);
      return { env, runId };
    }
    const recordedError = (env: Env): unknown => {
      const first = payCardSeen(env)[0]!.payCard;
      expect(JSON.stringify(first), 'setup: the recorded step 2 saw payCard\'s failure').toMatch(/refused/);
      return first;
    };

    it('(a) "it did not run" then approving ship: payCard\'s body does not run, card 0, bank 1, ship 1, every later step sees the recorded error, the answer stays as history, a second continuation changes nothing', T, async () => {
      const { env, runId } = await setup();
      const recorded = recordedError(env);
      const answered = logOf(await turn(env, runId, ['answer-notdone']), 'answer')[0];
      expect(answered.r.ok, `setup: the answer was recorded; ${JSON.stringify(answered)}`).toBe(true);
      const answeredAt = Date.now();
      const approved = logOf(await turn(env, runId, ['approve-ship']), 'approve')[0];
      const afterApprove = counts(env);
      const seen = payCardSeen(env);
      console.log(`[t1a ${store}] approve=${JSON.stringify(approved)} counts=${JSON.stringify(afterApprove)} payCard as seen by each step=${JSON.stringify(seen.map((s) => s.payCard))}`);
      expect(afterApprove.cardBodies, 'payCard\'s body ran again after "it did not run" although a later recorded step had consumed its error (T1: it is history)').toBe(1);
      expect(afterApprove.cardCharged, 'the card was charged although the recorded step 2 had already paid by bank').toBe(0);
      expect(afterApprove.bankCharged, 'the bank payment of the recorded step 2 is not repeated').toBe(1);
      expect(afterApprove.shipped, 'ship was approved: it runs once').toBe(1);
      for (const s of seen) expect(s.payCard, `a later model step (pid ${s.pid}, ${s.results} result(s)) was told something about payCard other than the recorded error`).toEqual(recorded);
      expect(approved.r.ok, `the continuation finishes the run: ${JSON.stringify(approved)}`).toBe(true);
      expect(String(approved.r.text), 'the final answer does not say the card was paid').not.toContain('"paid":"card"');
      expect(approved.status, 'the run is completed').toBe('completed');
      // The person's answer stays readable as history (presence only: who, and that it was "not done").
      const history = await historyOf(env, runId);
      expect(history.includes('ayse-t1'), `the answer's author stays readable on the record:\n${history}`).toBe(true);
      expect(/not[-_ ]?(done|ran|run)|did[-_ ]?not[-_ ]?run|undone/i.test(history), `the not-done fact stays readable on the record:\n${history}`).toBe(true);
      expect(answeredAt, 'setup sanity').toBeGreaterThan(0);
      const again = logOf(await turn(env, runId, ['run']), 'second continuation')[0];
      expect(counts(env), 'a second continuation changes nothing').toEqual(afterApprove);
      expect(again.status).toBe('completed');
      expect(payCardSeen(env).length, 'a second continuation makes no further model call').toBe(seen.length);
    });

    it('(b) "it ran" then approving ship: no second card body, every later step sees the recorded error (never declaredDone), the answer stays as history, a second continuation changes nothing', T, async () => {
      const { env, runId } = await setup();
      const recorded = recordedError(env);
      const answered = logOf(await turn(env, runId, ['answer-done']), 'answer')[0];
      expect(answered.r.ok, `setup: the answer was recorded; ${JSON.stringify(answered)}`).toBe(true);
      const approved = logOf(await turn(env, runId, ['approve-ship']), 'approve')[0];
      const c = counts(env);
      const seen = payCardSeen(env);
      console.log(`[t1b ${store}] approve=${JSON.stringify(approved)} counts=${JSON.stringify(c)} payCard as seen by each step=${JSON.stringify(seen.map((s) => s.payCard))}`);
      expect(c.cardBodies, 'payCard\'s body does not run again after "it ran"').toBe(1);
      expect(c.cardCharged, 'no second card payment').toBe(0);
      for (const s of seen) expect(s.payCard, `a later model step (pid ${s.pid}, ${s.results} result(s)) was told something about payCard other than what the recorded step 2 saw`).toEqual(recorded);
      // U1: the answer stays readable on the record as history (presence only: who).
      const history = await historyOf(env, runId);
      expect(history.includes('ayse-t1'), `the "it ran" answer's author stays readable on the record:\n${history}`).toBe(true);
      const again = logOf(await turn(env, runId, ['run']), 'second continuation')[0];
      expect(counts(env), 'a second continuation changes nothing').toEqual(c);
      expect(again.status).toBe('completed');
      for (const s of payCardSeen(env)) expect(s.payCard, `after a second continuation a model step (pid ${s.pid}) was told something about payCard other than the recorded error`).toEqual(recorded);
      expect(payCardSeen(env).length, 'a second continuation makes no further model call').toBe(seen.length);
    });

    it('(c) control, no answer: approving ship does not run payCard\'s body again', T, async () => {
      const { env, runId } = await setup();
      const approved = logOf(await turn(env, runId, ['approve-ship']), 'approve')[0];
      const c = counts(env);
      console.log(`[t1c ${store}] approve=${JSON.stringify(approved)} counts=${JSON.stringify(c)} payCard as seen by each step=${JSON.stringify(payCardSeen(env).map((s) => s.payCard))}`);
      expect(c.cardBodies, 'no second card body without an answer').toBe(1);
      expect(c.cardCharged, 'no card payment').toBe(0);
    });
  });
}

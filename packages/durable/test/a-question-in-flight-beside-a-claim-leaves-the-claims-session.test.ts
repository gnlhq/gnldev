// K-1 round AR, AR8 (test gaps V4, V13, V5 of the eighth verification; the rule is AO2: "a settler that had to bind
// liveness itself for its check releases what it bound before it returns" — and, `process-liveness.ts`
// `askWithStoreLiveness`, "kept when anything else in this process bound or used the store's liveness meanwhile").
//
// The eighth verification mutated that rule away (the question gives the binding back whatever else used it, V4/V13) and
// no test turned red; its own probe saw no harm, because in it the claim was written AFTER the question ended. This file
// builds the order it did not measure, with real processes on a real Postgres:
//
//   a question is in flight in process X — it bound the store's process liveness for its check and is waiting out the
//   reconnect grace — while X writes a CLAIM (run B, a side-effecting call, body 25 s) that names the liveness session the
//   question bound; the question then ends. If the question gives the binding back, X's claim names a session that is closed
//   and not bound again for as long as B's body runs (nothing in X calls `bindOwnLiveness` again until B's next call):
//   another process reads X as dead and runs the body beside it.
//
// Asserted (worlds: run D's side-effecting call died mid-body — a holder that is gone — and is listed in doubt; X answers
// "it did not run" for D and, while that is in flight, makes a DIRECT call (`durableTool`) of a side-effecting tool whose body
// runs 25 s; process Y, with liveness on, makes the same call while X's body runs):
//   V4/V13   the state at the end of the question: X's store is still bound, and its session still answers; Y meets
//            `RunBusyError` (X's claim names a live process), and the effect count is exactly 1. (Measured under the
//            mutation: no second effect — X's claim names a session that was closed, so Y reads X as dead and is refused with
//            `OutcomeUnknownError` instead: an outcome question for work that is running, whose wrong "it did not run" answer
//            is the AL4 limit.)
//   setup    the order really happened: the question bound the store while in flight, B's claim was written before the
//            question ended (otherwise the test would measure nothing).
//   V5       a store whose own liveness session was opened BEFORE the question (by `storage.processLiveness()`, as a host
//            does) keeps that session open after the question: the question closes only a session made for it.
//
// Mutations that turn these red (scratch copy, `k1-testler.md` "AR turu"): V4/V13 — `releaseOneQuestion` without its
// `a.epoch !== q.epoch || a.inFlight > 0` early return; V5 — `closeOwn` without the `made.seq > q.made` condition.
//
// `AR8_ROOT` (optional): the checkout whose @gnldev/durable source runs the answering process X and the observer Y — how a
// mutated scratch copy is tried without touching this tree.
import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG, freshDb, cleanupAll, runProcess, type Db } from './call-record-truth/harness.js';

const here = dirname(fileURLToPath(import.meta.url));
const HOLDER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const WORKER = join(here, 'fixtures', 'a-question-in-flight-beside-a-claim-worker.ts');
const ROOT = process.env.AR8_ROOT;
// The source under test: this tree's, or (AR8_ROOT) a mutated scratch copy's — the test process and its fixtures alike.
const srcOf = (p: string) => (ROOT ? import(pathToFileURL(join(ROOT, 'packages', 'durable', 'src', p)).href) : import(`../src/${p.replace(/\.ts$/, '.js')}`));
const durable: any = await srcOf('index.ts');
const { PostgresStorage } = (await srcOf('postgres-storage.ts')) as any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterAll(cleanupAll);

/**
 * Run D's side-effecting call died inside its body (SIGKILL) — its process had liveness on, so a question about it
 * waits out the reconnect grace before it concludes the holder is gone (several seconds: the question is IN FLIGHT);
 * the claim's TTL is over: `pendingWork` lists it.
 */
async function aDeadHolder(db: Db): Promise<any> {
  const result = join(db.dir, 'd.json');
  const d = await runProcess(HOLDER, { db: db.url, runId: 'D', threadId: 'th-ar8', resourceId: 'u-ar8', ref: 'F-9', layer: 'none', decl: 'side', claimTtlMs: 2000, noLiveness: false, start: true, body: 'crash', result }, result);
  if (d.signal !== 'SIGKILL') throw new Error(`setup: D was meant to die in its body: ${d.stderr.slice(-300)}`);
  await sleep(3500);
  const st: any = new PostgresStorage({ connectionString: db.url });
  try {
    const item = (await (durable as any).pendingWork(st.runs)).inDoubt.find((c: any) => c.runId === 'D');
    if (!item) throw new Error('setup: the call D died in is not listed in doubt');
    return item;
  } finally { await st.close(); }
}

async function effectsOf(db: Db): Promise<number> {
  const pool = helperPool(db.url, 1);
  try { await pool.query('CREATE TABLE IF NOT EXISTS ar8_effects (id bigserial PRIMARY KEY, pid int NOT NULL)'); return Number((await pool.query('SELECT count(*)::int AS n FROM ar8_effects')).rows[0].n); } finally { await pool.end(); }
}

describe.skipIf(!PG)('AR8 · a question in flight while the same process writes a claim (real Postgres)', () => {
  it('V4/V13: the question ends, the claim keeps its live session — another process is refused and the effect lands once', { timeout: 150_000 }, async () => {
    const db = freshDb('ar8-claim');
    const item = await aDeadHolder(db);
    const t0 = Date.now();
    const xResult = join(db.dir, 'x.json');
    const xDone = runProcess(WORKER, { mode: 'x', root: ROOT, db: db.url, item, t0, bodyMs: 25_000, result: xResult }, xResult, 100_000);
    // X's state at the moment its question ended: the fixture writes it while B's body is still running.
    const mid = `${xResult}.mid`;
    for (let i = 0; i < 1500 && !existsSync(mid); i++) await sleep(20);
    if (!existsSync(mid)) throw new Error('setup: process X never finished its question');
    const x = JSON.parse(readFileSync(mid, 'utf8'));
    // Y: another process, liveness on, continues B while X's body runs.
    const yResult = join(db.dir, 'y.json');
    const y = await runProcess(WORKER, { mode: 'y', root: ROOT, db: db.url, result: yResult }, yResult, 60_000);
    const xr = await xDone;
    const effects = await effectsOf(db);
    console.info(`[ar8-claim] x=${JSON.stringify(x)} xFinal=${JSON.stringify(xr.result)} y=${y.result?.run} effects=${effects}`);
    // The order the test is about really happened.
    expect(x.questionBoundAtMs, 'setup: the question had bound the store while it was in flight').toBeDefined();
    expect(x.answer, 'setup: the answer was taken').toBe('true');
    expect(x.claimBeforeAnswerEnd, `setup: B's claim was written while the question was in flight (claim seen at ${x.claimSeenMs} ms, question ended at ${x.answerEndMs} ms)`).toBe(true);
    // What must hold afterwards.
    expect(x.boundAfterAnswer, "V4/V13: the store's liveness is still bound after the question — B's claim names it").toBe(true);
    expect(x.sessionAnswers, "V4/V13: the session B's claim names still answers").toBe(true);
    expect(y.result?.run, "V4/V13: another process finds B's holder alive: RunBusyError (not an outcome question for work that is running)").toBe('threw RunBusyError');
    expect(effects, 'V4/V13: the effect landed once').toBe(1);
  });

  it('V5: a liveness session opened before the question is still open after it', { timeout: 150_000 }, async () => {
    const db = freshDb('ar8-v5');
    const item = await aDeadHolder(db);
    const storage: any = new PostgresStorage({ connectionString: db.url });
    storage.pool?.on?.('error', () => {});
    try {
      const before = await storage.processLiveness(); // opened by the host, not bound to the store's work
      expect(await before.confirm(0), 'setup: the session answers before the question').toBe(true);
      const answered = await (durable as any).declareInDoubtNotDone(storage.runs, item, { by: 'ar8' });
      const stillOpen = await Promise.resolve(before.confirm(0)).catch(() => false);
      console.info(`[ar8-v5] answered=${answered} sessionStillAnswers=${stillOpen}`);
      expect(answered, 'setup: the question was asked and answered').toBe(true);
      expect(stillOpen, 'V5: the question did not close a session it did not make').toBe(true);
    } finally { await storage.close?.().catch(() => {}); }
  });
});

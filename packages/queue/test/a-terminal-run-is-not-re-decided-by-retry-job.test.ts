// Ruling K-1 T4 (round 5; finding O3) through `retryJob`: a dead letter whose run ENDED is retried against that run.
//
// `retryJob` retries only dead letters (qfail-marked jobs), but every terminal run status is reachable: a handler
// that throws after `ctx.run` completed (completed), a job whose second attempt hits the run's refusal (failed),
// a handler that cancels its run and throws (canceled). The 0.18.0 state of each (the job's records and the run's)
// is restored from the shared journals; the retry's worker runs the plain handler (`ctx.run`, no throw).
//
// MEASURED on main @ 7cfef901 (log `.impl/t5-t4-measure-main.log`): the retry's `ctx.run` ends in
// SideEffectRetryBlockedError for a failed run (stays failed, nothing listed, no body) — `main` does not re-open a
// failed run through `retryJob`; the branch must not either. A completed run is clobbered to `failed` on `main`; the
// ruling says it is never re-decided: the retry answers with the recorded outcome. A canceled run answers
// RunCanceledError.
//
// Real Postgres; the worker is in-process (no process boundary in the claim).
//
// PROPOSED SURFACE: none.
import { describe, it, afterEach } from 'vitest';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createWorker, retryJob } from '../src/index.js';
import {
  PG_BASE, freshDb, restore018, openStore, seen, recordedText, scenario, expectNotRedecided, failedWith, STATES,
  PROMPT, MAX_STEPS, type Db, type Outcome, type State,
} from '../../durable/test/fixtures/a-terminal-run-harness.js';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

async function retry(state: State) {
  const db = freshDb(); dbs.push(db);
  const { runId, jobId } = await restore018(db, state, 'job');
  const view = await openStore(db);
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const recorded = await recordedText(view, runId);
    const s = scenario();
    let outcome: Outcome = { ok: false, name: 'handler never ran' };
    const worker = createWorker(storage as any, {
      pay: async (_p: unknown, ctx: any) => {
        try { const r = await ctx.run({ model: s.model, tools: s.tools, prompt: PROMPT, maxSteps: MAX_STEPS }); outcome = { ok: true, text: r?.text }; } catch (e) { outcome = failedWith(e); throw e; }
      },
    }, { maxAttempts: 1 });
    const again = await retryJob((storage as any).work, jobId!);
    if (again === null) throw new Error(`setup: ${state}: retryJob did not take the dead letter ${jobId}`);
    await worker.drain();
    return { outcome, counts: { ...s.counts }, after: await seen(view, runId), recorded };
  } finally { await storage.close?.().catch(() => {}); await view.close().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('K-1 T4: a terminal run is not re-decided by retryJob', () => {
  for (const state of STATES) {
    it(`retryJob · ${state}: ${state === 'completed' || state === 'canceled' ? 'never re-decided' : 'not re-opened (main does not re-open it)'}`, { timeout: 90_000 }, async () => {
      await expectNotRedecided(state, 'retryJob', await retry(state));
    });
  }
});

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
import { describe, it, expect, afterEach } from 'vitest';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createWorker, retryJob, getJob } from '../src/index.js';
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
    const before = await seen(view, runId);
    const s = scenario();
    let outcome: Outcome = { ok: false, name: 'handler never ran' };
    let handlerCalls = 0;
    const worker = createWorker(storage as any, {
      pay: async (_p: unknown, ctx: any) => {
        handlerCalls++;
        try { const r = await ctx.run({ model: s.model, tools: s.tools, prompt: PROMPT, maxSteps: MAX_STEPS }); outcome = { ok: true, text: r?.text }; } catch (e) { outcome = failedWith(e); throw e; }
      },
    }, { maxAttempts: 1 });
    const again = await retryJob((storage as any).work, jobId!);
    if (again === null) throw new Error(`setup: ${state}: retryJob did not take the dead letter ${jobId}`);
    await worker.drain();
    const job = await getJob((storage as any).work, again);
    return { outcome, counts: { ...s.counts }, after: await seen(view, runId), recorded, before, handlerCalls, job };
  } finally { await storage.close?.().catch(() => {}); await view.close().catch(() => {}); }
}

describe.skipIf(!PG_BASE)('K-1 T4: a terminal run is not re-decided by retryJob', () => {
  for (const state of STATES) {
    it(`retryJob · ${state}: ${state === 'completed' || state === 'canceled' ? 'never re-decided' : 'not re-opened (main does not re-open it)'}`, { timeout: 90_000 }, async () => {
      const r = await retry(state);
      if (state === 'canceled') {
        // A job whose own run is canceled never runs its handler (the take ends it: queue/paths.ts tryTake, CHANGELOG "A queued job
        // whose own run was canceled or erased ends `cancelled`"): the handler is not called, so it answers nothing, and the job
        // ends with its cancellation, not as a dead letter. The run's record is what it was.
        expect(r.handlerCalls, 'the handler of a job whose run is canceled never ran').toBe(0);
        expect(r.job?.status, `the retry job ends cancelled (${JSON.stringify(r.job)})`).toBe('cancelled');
        expect(r.after.status, 'the run stays canceled').toBe('canceled');
        expect(r.after.status, 'the run\'s status is as it was').toBe(r.before.status);
        expect(r.after.listed, 'nothing is listed, as before').toEqual(r.before.listed);
        expect({ payCard: r.counts.payCard, card: r.counts.card, bank: r.counts.bank, ship: r.counts.ship, models: r.counts.models }, 'no tool body and no model call ran').toEqual({ payCard: 0, card: 0, bank: 0, ship: 0, models: 0 });
        return;
      }
      await expectNotRedecided(state, 'retryJob', r);
    });
  }
});

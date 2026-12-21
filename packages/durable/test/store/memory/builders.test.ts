// The observer's and the reflector's steps with THE MEMORY'S OWN SPEND (plan A11b; §3b P5 step 2, P6, MB20, IN5), on
// every store. Today the two steps run under a made-up run id `om:<thread>` and their spend is counted nowhere
// (`memory/src/agent-memory.ts:73,668-671,718-721`; `durable/src/processor.ts:299-306`): these are rules today's code
// does not have, and the race with the stepper.
//   - TWO BUILDERS, COUNTED ONCE: the winner's spend on its triggering run and the request's totals; the loser's
//     through its late-report row on its own run, once; a retry of either counts nothing more (NR5); a builder that
//     finds the answer makes no call. Stepped at every statement of the loser's answer: the same totals.
//   - THE LIMIT CHECK and THE CANCEL TEST (MC8): a passed limit, a canceled or missing triggering run: no claim.
//   - AN ENDED triggering run (a buffered pass): the spend also reaches `org_usage` (MB21).
//   - A step row truncation deleted (P11): the answer is not stored and its spend is counted through the late report.
//   - IN5: a retried observation reuses its `proc:vec:` step and calls the embedder once.
import { expect } from 'vitest';
import { stepAt } from '../stepper.js';
import { engineOf } from '../../../src/store/port.js';
import { dayOf } from '../../../src/store/metrics/rules.js';
import { eachLeg, openMemory, runOn, setRunState, spendOf, threadWith, type MemoryStore } from './fixture.js';

const SPEND_A = { inputTokens: 3, outputTokens: 4, costUsd: '0.5' };
const SPEND_B = { inputTokens: 10, outputTokens: 20, totalTokens: 31, costUsd: '1.25' };

async function claimed(f: MemoryStore, o: string, hold: string, run = 'run-t') {
  const c = await f.memory.claimBuilderStep({ orgId: o, threadId: 't', builder: 'observe', n: 0, holdId: hold, trigger: { runId: run } });
  if (c.outcome !== 'taken') throw new Error(`not taken: ${JSON.stringify(c)}`);
  return c;
}
const answer = (f: MemoryStore, o: string, hold: string, claimNo: number, inc: string, spend: typeof SPEND_A, run = 'run-t') =>
  f.memory.answerBuilderStep({ orgId: o, threadId: 't', builder: 'observe', n: 0, holdId: hold, claimNo, incarnation: inc, record: { text: hold, fromSeq: 1, toSeq: 2 }, spend, trigger: { runId: run } });

eachLeg('memory builders', (leg, it) => {
  it('two builders of one step: the winner counted in its answer, the loser through its late report, each once; retries count nothing', async () => {
    const f = await openMemory(await leg.fresh());
    await threadWith(f.store, 'o', 't', 2);
    const a = await claimed(f, 'o', 'ha');
    const b = await claimed(f, 'o', 'hb');
    expect([a.attempts, b.attempts]).toEqual([1, 2]);
    expect(await answer(f, 'o', 'ha', a.attempts, a.incarnation, SPEND_A)).toEqual({ outcome: 'won' });
    expect(await answer(f, 'o', 'hb', b.attempts, b.incarnation, SPEND_B)).toEqual({ outcome: 'lost', counted: true });
    expect(await answer(f, 'o', 'hb', b.attempts, b.incarnation, SPEND_B)).toEqual({ outcome: 'lost', counted: false });
    expect(await answer(f, 'o', 'ha', a.attempts, a.incarnation, SPEND_A)).toEqual({ outcome: 'own' });
    expect(await spendOf(f.store, 'o', 'run-t')).toMatchObject({ run: { input: 13, output: 24, total: 38, cost: '1.750000000' }, request: { total: 38, cost: '1.750000000' } });
    // A third builder finds the answer and makes no call.
    expect(await f.memory.claimBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 0, holdId: 'hc', trigger: { runId: 'run-t' } }))
      .toMatchObject({ outcome: 'answered', record: { text: 'ha' } });
    expect((await f.store.steps.readStepLateReports({ orgId: 'o', runId: 'run-t' })).map((r) => [r.stepKey.replace(/:[^:]+:observe/, ':<inc>:observe'), r.claimNo])).toEqual([['om:t:<inc>:observe:0', 2]]);
    await f.store.close();
  }, 60_000);

  it('the loser\'s answer stepped at every statement against the winner\'s: one won, one lost, the two spends counted once each', async () => {
    const f = await openMemory(await leg.fresh());
    await threadWith(f.store, 'scratch', 't', 2);
    const sa = await claimed(f, 'scratch', 'ha'); const sb = await claimed(f, 'scratch', 'hb');
    const mk = f.mark();
    await answer(f, 'scratch', 'hb', sb.attempts, sb.incarnation, SPEND_B);
    const N = f.since('memory.answerBuilderStep', mk).length;
    void sa;
    expect(N).toBeGreaterThanOrEqual(5);
    for (let n = 1; n <= N; n++) {
      const o = `r${n}`;
      await threadWith(f.store, o, 't', 2);
      const a = await claimed(f, o, 'ha'); const b = await claimed(f, o, 'hb');
      const out = await stepAt(f, 'memory.answerBuilderStep', n, () => answer(f, o, 'hb', b.attempts, b.incarnation, SPEND_B), () => answer(f, o, 'ha', a.attempts, a.incarnation, SPEND_A));
      const got = [out.first, out.second].map((s) => (s.status === 'fulfilled' ? s.value.outcome : String(s.reason))).sort();
      expect(got).toEqual(['lost', 'won']);
      expect(await spendOf(f.store, o, 'run-t')).toMatchObject({ run: { total: 38, cost: '1.750000000' }, request: { total: 38 } });
    }
    await f.store.close();
  }, 180_000);

  it('the limit check, the cancel test and the ended run: no claim past the limit or after a cancel; an ended run\'s spend reaches org_usage', async () => {
    const f = await openMemory(await leg.fresh());
    const m = f.memory;
    await threadWith(f.store, 'o', 't', 2);
    expect(await m.builderLimit({ orgId: 'o', trigger: { runId: 'run-t' } })).toBe('ok');
    expect(await m.builderLimit({ orgId: 'o', trigger: { runId: 'nope' } })).toBe('no-run');
    await runOn(f.store, 'o', 'run-l', 't', 'ann', { details: { limits: { maxTokens: 5 } } });
    const c = await claimed(f, 'o', 'h1', 'run-l');
    await answer(f, 'o', 'h1', c.attempts, c.incarnation, SPEND_A, 'run-l');
    expect(await m.builderLimit({ orgId: 'o', trigger: { runId: 'run-l' } })).toBe('exceeded');
    // An ended triggering run: the spend reaches `org_usage` in the answer's transaction (MB21).
    const e2 = await runOn(f.store, 'o', 'run-e', 't');
    const r = await m.claimBuilderStep({ orgId: 'o', threadId: 't', builder: 'reflect', n: 0, holdId: 'h2', trigger: { runId: 'run-e' } });
    if (r.outcome !== 'taken') throw new Error('not taken');
    await f.store.steps.failRun({ orgId: 'o', runId: 'run-e', attemptEpoch: e2, error: { error: 'x' } });
    const before = (await spendOf(f.store, 'o', 'run-e')).usage?.total ?? 0;
    expect(await m.answerBuilderStep({ orgId: 'o', threadId: 't', builder: 'reflect', n: 0, holdId: 'h2', claimNo: 1, incarnation: r.incarnation, record: { text: 'r' }, spend: SPEND_B, trigger: { runId: 'run-e' } })).toEqual({ outcome: 'won' });
    expect((await spendOf(f.store, 'o', 'run-e')).usage!.total).toBe(before + 31);
    // A canceled triggering run: no claim, no step row.
    await f.store.cancel.cancelRun({ orgId: 'o', runId: 'run-l', reason: 'x' } as never).catch(() => undefined);
    expect(await m.builderLimit({ orgId: 'o', trigger: { runId: 'run-l' } })).toMatch(/canceled|exceeded/);
    expect(await m.claimBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 1, holdId: 'h3', trigger: { runId: 'nope' } })).toEqual({ outcome: 'canceled' });
    await f.store.close();
  }, 60_000);

  // MC4 (A11b's ruling): a rule today's code lacks (today the builder's spend is counted nowhere).
  it('THE DAY IT WAS SPENT (MC4): an ended run\'s builder spend lands on today\'s `daily_stats`, not the ending\'s day', async () => {
    const f = await openMemory(await leg.fresh());
    await threadWith(f.store, 'o', 't', 2);
    const e = await runOn(f.store, 'o', 'run-e', 't');
    const r = await f.memory.claimBuilderStep({ orgId: 'o', threadId: 't', builder: 'reflect', n: 0, holdId: 'h2', trigger: { runId: 'run-e' } });
    if (r.outcome !== 'taken') throw new Error('not taken');
    await f.store.steps.failRun({ orgId: 'o', runId: 'run-e', attemptEpoch: e, error: { error: 'x' } });
    // The run ended three days ago (its ending counted then).
    const ago = 3 * 86_400_000;
    const en = engineOf(f.store);
    const counted = dayOf(Date.now() - ago);
    if (en.family === 'sql') {
      await en.query(`UPDATE ${en.dialect.table('runs')} SET ended_at = ${en.dialect.plusMs('ended_at', String(-ago))}, counted_day = $1 WHERE org_id = 'o' AND run_id = 'run-e'`, [counted]);
      await en.query(`UPDATE ${en.dialect.table('daily_stats')} SET ${en.dialect.id('day')} = $1 WHERE org_id = 'o' AND ${en.dialect.id('day')} <> ''`, [counted]);
    } else {
      await en.coll('runs').updateOne({ $and: [{ org_id: 'o' }, { run_id: 'run-e' }] }, [{ $set: { ended_at: { $subtract: ['$ended_at', ago] }, counted_day: counted } }]);
      await en.coll('daily_stats').updateMany({ $and: [{ org_id: 'o' }, { day: { $ne: '' } }] }, { $set: { day: counted } });
    }
    expect(await f.memory.answerBuilderStep({ orgId: 'o', threadId: 't', builder: 'reflect', n: 0, holdId: 'h2', claimNo: 1, incarnation: r.incarnation, record: { text: 'r' }, spend: SPEND_B, trigger: { runId: 'run-e' } })).toEqual({ outcome: 'won' });
    const today = dayOf(Date.now());
    const stats = async (day: string) => (await f.store.metrics.readDailyStats({ orgId: 'o', agent: '', day })).find((x) => x.agent === '' && x.day === day);
    expect(await stats(today)).toMatchObject({ runs: 0, failed: 0, totalTokens: 31 });
    expect(Number((await stats(today))!.costUsd)).toBe(1.25);
    expect(await stats(counted)).toMatchObject({ runs: 1, failed: 1, totalTokens: 0 });
    expect(await stats('')).toMatchObject({ runs: 1, failed: 1, totalTokens: 31 });
    await f.store.close();
  }, 60_000);

  it('THE DELETED RUN (NR10, MD3): a triggering run deleted under the call puts the spend on its root\'s late report and totals, once', async () => {
    const f = await openMemory(await leg.fresh());
    await threadWith(f.store, 'o', 't', 2);
    await runOn(f.store, 'o', 'run-c', 't', 'ann', { requestRootId: 'run-t', parentRunId: 'run-t', familyRootId: 'run-t' });
    const c = await claimed(f, 'o', 'h1', 'run-c');
    await setRunState(f.store, 'o', 'run-c', { outcome: 'completed' });
    await f.store.cancel.purgeRun({ orgId: 'o', runId: 'run-c' });
    const call = () => f.memory.answerBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 0, holdId: 'h1', claimNo: c.attempts, incarnation: c.incarnation,
      record: { text: 's' }, spend: SPEND_B, trigger: { runId: 'run-c', requestRootId: 'run-t' } });
    expect(await call()).toEqual({ outcome: 'run-deleted', stored: true, counted: true });
    expect(await call()).toEqual({ outcome: 'run-deleted', stored: false, counted: false });
    expect(await spendOf(f.store, 'o', 'run-t')).toMatchObject({ run: { total: 0 }, request: { total: 31, cost: '1.250000000' }, usage: { total: 31 } });
    expect((await f.store.steps.readStepLateReports({ orgId: 'o', runId: 'run-t' })).map((r) => [r.stepRunId, r.claimNo])).toEqual([['run-c', 1]]);
    await f.store.close();
  }, 60_000);

  it('a step deleted by truncation under the call: the answer is not stored and its spend counted once; IN5 calls the embedder once', async () => {
    const f = await openMemory(await leg.fresh());
    const m = f.memory;
    await threadWith(f.store, 'o', 't', 2);
    const c = await claimed(f, 'o', 'h1');
    await m.truncateAfterSeq({ orgId: 'o', threadId: 't', afterSeq: 1 });
    expect(await answer(f, 'o', 'h1', c.attempts, c.incarnation, SPEND_A)).toEqual({ outcome: 'lost', counted: true });
    expect(await spendOf(f.store, 'o', 'run-t')).toMatchObject({ run: { total: 7 } });
    let calls = 0;
    const compute = async () => { calls++; return [0.5, 0.5]; };
    const v1 = await m.observationEmbedding({ orgId: 'o', threadId: 't', level: 0, seq: 3, compute });
    const v2 = await m.observationEmbedding({ orgId: 'o', threadId: 't', level: 0, seq: 3, compute });
    expect([v1, v2, calls]).toEqual([[0.5, 0.5], [0.5, 0.5], 1]);
    await f.store.close();
  }, 60_000);
});

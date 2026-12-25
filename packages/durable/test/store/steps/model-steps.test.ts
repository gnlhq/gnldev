// A run's model steps on every store (plan A5a: "a model step, claim/answer", "a streamed model step's partial copy"
// with THE ONE-TIME CHARGE, `step_late_reports`, `total_tokens`; §4.3 `steps`). Each case FAILS if the row is wrong
// and names the 0.18 test whose case it re-expresses.
import { expect, vi } from 'vitest';
import { partialStepUsage, usageAndCostFromModelValue } from '../../../src/cost.js';
import { withFreshStore } from '../harness.js';
import { admitRun, ageStep, answerRecord, copyRecord, countRows, eachLeg, rowOf, setRunState, spend } from './fixture.js';

const O = 'org-a';
const COUNTERS = { next_ord: 'int', model_steps: 'int', input_tokens: 'int', output_tokens: 'int', total_tokens: 'int', cost_usd: 'text' } as const;
const runRow = (s: Parameters<typeof rowOf>[0], runId = 'r1') => rowOf(s, 'runs', { org_id: O, run_id: runId }, COUNTERS);
const totals = (s: Parameters<typeof rowOf>[0], root = 'r1') => rowOf(s, 'request_totals', { org_id: O, request_root_id: root }, { total_tokens: 'int', cost_usd: 'text' });
const money = (v: unknown) => Number(v) / (String(v).includes('.') ? 1 : 1e9);

eachLeg('steps: a model step, claim and answer', (leg, it) => {
  // 0.18: a-model-step-is-answered-once.test.ts (the claim before the call, the answer once), durable-model's write-ahead claim.
  it('a claim then the answer: the record, `ord` from `next_ord`, one step counted, the provider\'s total, the request\'s totals, the event', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1', reqHash: 'ab'.repeat(32) })).toEqual({ outcome: 'taken', attempts: 1 });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ state: 'running', attempts: 1, ord: null, holdId: 'h1', reqHash: 'ab'.repeat(32) });
    // A step with no answer is not in readRun (as today a model record exists only with its answer).
    expect(await s.steps.readRun({ orgId: O, runId: 'r1' })).toEqual([]);
    const out = await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('hi'), spend: spend(10, 5), event: { seq: 1, event: { kind: 'step' } } });
    expect(out).toEqual({ outcome: 'won', ord: 1, event: 'appended' });
    // `total_tokens` is the provider's total (25), not input + output (20) (PL105b).
    expect(await runRow(s)).toEqual({ next_ord: 1, model_steps: 1, input_tokens: 10, output_tokens: 10, total_tokens: 25, cost_usd: expect.anything() });
    expect(money((await runRow(s))!.cost_usd)).toBeCloseTo(0.1);
    expect(await totals(s)).toMatchObject({ total_tokens: 25 });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ record: answerRecord('hi'), partial: false, ord: 1, eventSeq: 1, answeredHoldId: 'h1' });
    expect(await countRows(s, 'run_events', { org_id: O })).toBe(1);
    // The answer settled its own claim in its transaction: no 'running' claim is left over an answered step, and nothing to settle.
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ state: 'succeeded', holdId: 'h1' });
    expect(await s.steps.settleModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', state: 'failed' })).toBe('lost');
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ state: 'succeeded' });
  }));

  it('an answer from a holder that was taken over leaves the taker\'s claim as it stands', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h2' })).toMatchObject({ outcome: 'taken' });
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('hi') })).toMatchObject({ outcome: 'won' });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ state: 'running', holdId: 'h2', answeredHoldId: 'h1' });
    expect(await s.steps.settleModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', state: 'succeeded' })).toBe('written');
  }));

  it('a claim over an answered step writes nothing and hands back the record; a claim never resets an answered row', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('hi') });
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h2' })).toEqual({ outcome: 'answered', record: answerRecord('hi'), partial: false });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ holdId: 'h1', attempts: 1 });
  }));

  // 0.18: cancel's gate at the model step (`assertNotCanceled`, durable-model.ts:491) and the fence (attempt.ts).
  it('the claim is refused after a final ending and for a fenced-out attempt; nothing written', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e + 1, holdId: 'h1' })).toEqual({ outcome: 'stale' });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' })).toEqual({ outcome: 'ended' });
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'nope', step: 0, attemptEpoch: 1, holdId: 'h1' })).toEqual({ outcome: 'no-run' });
    expect(await countRows(s, 'steps', { org_id: O })).toBe(0);
  }));

  // 0.18: acquireModelClaim (exclusiveStep): a live claim is busy, a stale one is taken over; without it the put overwrites.
  it('exclusive: a live claim is busy; a stale one is taken with a NEW token; without exclusivity the take writes over it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const ex = { ttlMs: 60_000 };
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1', processId: 'p1', exclusive: ex });
    const busy = await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h2', exclusive: ex });
    expect(busy).toMatchObject({ outcome: 'busy', claim: { holdId: 'h1', processId: 'p1', liveByAge: true } });
    // THE HOLDER IS ALIVE asked of the caller's liveness: a dead process's claim is taken although it is young.
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h2', exclusive: { ttlMs: 60_000, isLive: () => false } })).toEqual({ outcome: 'taken', attempts: 2 });
    await ageStep(s, O, 'r1', 0, 120_000);
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h3', exclusive: ex })).toEqual({ outcome: 'taken', attempts: 3 });
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h4' })).toEqual({ outcome: 'taken', attempts: 4 });
    // The renewal and the settle land by the claim's own token only (Y1).
    expect(await s.steps.renewModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h3' })).toBe('lost');
    expect(await s.steps.renewModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h4' })).toBe('renewed');
    expect(await s.steps.settleModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h3', state: 'failed' })).toBe('lost');
    expect(await s.steps.settleModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h4', state: 'failed' })).toBe('written');
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ state: 'failed', holdId: 'h4' });
  }));

  // 0.18: a-model-step-is-answered-once.test.ts "without exclusivity, two attempts at one step in flight together both return the answer recorded first".
  it('two attempts answer one step: the first stands, the second loses and its spend is counted once through its late-report row', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h2' });
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', attemptEpoch: e, claimNo: 2, record: answerRecord('second'), spend: spend(3) })).toMatchObject({ outcome: 'won' });
    const lost = await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('first'), spend: spend(7) });
    expect(lost).toEqual({ outcome: 'lost', recorded: answerRecord('second'), counted: true });
    // A retry of the loser never counts twice; a retry of the winner is its own success (NR5).
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('first'), spend: spend(7) })).toMatchObject({ outcome: 'lost', counted: false });
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', attemptEpoch: e, claimNo: 2, record: answerRecord('second'), spend: spend(3) })).toEqual({ outcome: 'own', ord: 1 });
    // One step, both model calls' spend, once each: 3 + 7 in, 3 + 7 out, totals 6 + 14.
    expect(await runRow(s)).toMatchObject({ model_steps: 1, next_ord: 1, input_tokens: 10, output_tokens: 10, total_tokens: 20 });
    expect(await totals(s)).toMatchObject({ total_tokens: 20 });
    expect(await s.steps.readStepLateReports({ orgId: O, runId: 'r1' })).toEqual([{ ownerId: 'r1', stepRunId: 'r1', stepKey: 'model:0', claimNo: 1, tokensIn: 7, tokensOut: 7, cost: '0.070000000', model: 'm-1' }]);
  }));

  // NR10: the run deleted under the model call; today's code counts that spend too (the fence is read before the call).
  it('a run deleted under the call: no step row; the spend goes to a root-owned late report and the root\'s totals, once; a root that is gone counts nothing', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'root');
    const epoch = 1;
    const out = await s.steps.answerModelStep({ orgId: O, runId: 'child', step: 0, holdId: 'h1', attemptEpoch: epoch, claimNo: 1, record: answerRecord('x'), spend: spend(4), requestRootId: 'root' });
    expect(out).toEqual({ outcome: 'run-deleted', counted: true });
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'child', step: 0, holdId: 'h1', attemptEpoch: epoch, claimNo: 1, record: answerRecord('x'), spend: spend(4), requestRootId: 'root' })).toEqual({ outcome: 'run-deleted', counted: false });
    expect(await totals(s, 'root')).toMatchObject({ total_tokens: 8 });
    expect(await countRows(s, 'steps', { org_id: O })).toBe(0);
    expect(await s.steps.readStepLateReports({ orgId: O, runId: 'child' })).toEqual([expect.objectContaining({ ownerId: 'root', stepRunId: 'child', claimNo: 1 })]);
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'child2', step: 0, holdId: 'h1', attemptEpoch: epoch, claimNo: 1, record: answerRecord('x'), spend: spend(4), requestRootId: 'gone' })).toEqual({ outcome: 'run-deleted', counted: false });
  }));

  // Y3, NR3, PF1: a fenced-out writer's fact lands alone; the current runner adopts its event once.
  it('a fenced-out answer is written without its event; the current runner appends it once by the mark', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    const e2 = (await s.admission.admit({ orgId: O, runId: 'r1', caller: { kind: 'user', id: 'ann' }, kind: 'agent', startedBy: 'direct' })).attemptEpoch;
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('a'), event: { seq: 1, event: { kind: 'step' } } })).toEqual({ outcome: 'won', ord: 1, event: 'not-appended' });
    expect(await s.steps.adoptStepEvent({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, event: { seq: 1, event: { kind: 'step' } } })).toEqual({ outcome: 'stale' });
    expect(await s.steps.adoptStepEvent({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e2, event: { seq: 1, event: { kind: 'step' } } })).toEqual({ outcome: 'appended' });
    expect(await s.steps.adoptStepEvent({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e2, event: { seq: 2, event: { kind: 'step' } } })).toEqual({ outcome: 'already' });
    expect(await countRows(s, 'run_events', { org_id: O })).toBe(1);
  }));
});

eachLeg('steps: a streamed model step\'s partial copy', (leg, it) => {
  // 0.18: stream-crash-window.test.ts "journals the model step early enough that a resume does not re-run the tool".
  it('the first copy is the record\'s first write (its `ord`, `model_steps + 1`); a later copy writes only the step; the final answer replaces it in place', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    expect(await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t1') })).toEqual({ outcome: 'written', first: true, ord: 1 });
    expect(await runRow(s)).toMatchObject({ next_ord: 1, model_steps: 1, total_tokens: 0 });
    // The copy IS the step's record from its first write: "read a run" shows it at its place, `partial: true` included.
    expect(await s.steps.readRun({ orgId: O, runId: 'r1' })).toEqual([expect.objectContaining({ key: 'r1:model:0', kind: 'model', seq: 0, value: copyRecord('t1') })]);
    expect(await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t2') })).toEqual({ outcome: 'written', first: false, ord: 1 });
    expect(await runRow(s)).toMatchObject({ next_ord: 1, model_steps: 1 });
    const final = answerRecord('done', { inputTokens: 5, outputTokens: 5 });
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: final, spend: spend(5) })).toEqual({ outcome: 'won', ord: 1, event: 'not-appended' });
    // The final record takes neither `ord` nor a step again; it adds the spend as the winner.
    expect(await runRow(s)).toMatchObject({ next_ord: 1, model_steps: 1, input_tokens: 5, total_tokens: 10 });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ partial: false, record: final, ord: 1 });
  }));

  // 0.18: a-model-step-is-answered-once.test.ts "a stale streaming holder ... does not replace the answer, and its stream says it lost".
  it('another attempt\'s copy blocks as an answer: a second attempt\'s copy and answer lose, and its stream stops', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t1') });
    expect(await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', record: copyRecord('t9') })).toEqual({ outcome: 'lost' });
    expect(await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', attemptEpoch: e, claimNo: 2, record: answerRecord('other') })).toEqual({ outcome: 'lost', recorded: copyRecord('t1'), counted: false });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ partial: true, record: copyRecord('t1') });
    expect(await s.steps.recordPartialCopy({ orgId: O, runId: 'r9', step: 0, holdId: 'h1', record: copyRecord('t1') })).toEqual({ outcome: 'no-run' });
  }));

  // 0.18: stream-crash-window.test.ts "a stream that never finishes does not execute its tools at all"; partial-replay-visibility.test.ts.
  it('a broken stream leaves the copy as the step\'s record, `partial` true; the next attempt\'s claim finds it answered and replays it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t1') });
    expect(await s.steps.settleModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', state: 'failed' })).toBe('written');
    const e2 = (await s.admission.admit({ orgId: O, runId: 'r1', caller: { kind: 'user', id: 'ann' }, kind: 'agent', startedBy: 'direct' })).attemptEpoch;
    expect(await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e2, holdId: 'h2' })).toEqual({ outcome: 'answered', record: copyRecord('t1'), partial: true });
    // "read a run" keeps the copy at its `ord`, whole (`settleModelContent` reads its parts).
    expect((await s.steps.readRun({ orgId: O, runId: 'r1' }))[0]).toMatchObject({ value: { partial: true, estimatedInputTokens: 40 } });
  }));
});

eachLeg('steps: THE ONE-TIME CHARGE of a partial record', (leg, it) => {
  const pricing = { pricing: { 'm-1': { inputPer1M: 1, outputPer1M: 2 } } } as never;

  // PL99b: two replays charge once; the estimate equals today's `partialStepUsage` (chars/4: no earlier step).
  it('the replay charges the estimate once (chars/4 source); a second replay charges nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t1', 40) });
    const want = partialStepUsage(copyRecord('t1', 40), {})!;
    const got = await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 0 });
    expect(got).toEqual({ outcome: 'charged', inputTokens: want.inputTokens, outputTokens: want.outputTokens, totalTokens: want.totalTokens, costUsd: want.costUsd });
    expect(await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 0 })).toEqual({ outcome: 'charged-before' });
    expect(await runRow(s)).toMatchObject({ input_tokens: want.inputTokens, output_tokens: want.outputTokens, total_tokens: want.totalTokens, model_steps: 1 });
    expect(await totals(s)).toMatchObject({ total_tokens: want.totalTokens });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ estimateCharged: true });
  }));

  it('the `prior` source: the largest earlier non-partial step\'s TOTAL and cost; a record\'s own usage first', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const rec0 = { ...answerRecord('a', { inputTokens: 100, outputTokens: 20, totalTokens: 130 }), response: { modelId: 'm-1' } };
    const rec1 = { ...answerRecord('b', { inputTokens: 10, outputTokens: 5 }), response: { modelId: 'm-1' } };
    for (const [n, rec] of [[0, rec0], [1, rec1]] as const) {
      await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: n, attemptEpoch: e, holdId: `h${n}` });
      await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: n, holdId: `h${n}`, attemptEpoch: e, claimNo: 1, record: rec });
    }
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 2, attemptEpoch: e, holdId: 'h2' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 2, holdId: 'h2', record: copyRecord('t1') });
    const prior = [rec0, rec1].map((r) => usageAndCostFromModelValue(r, pricing)!).reduce((a, u) => ({ totalTokens: Math.max(a.totalTokens, u.totalTokens), costUsd: Math.max(a.costUsd, u.costUsd), modelId: u.modelId }), { totalTokens: 0, costUsd: 0, modelId: '' });
    const want = partialStepUsage(copyRecord('t1'), pricing, prior)!;
    expect(want.totalTokens).toBe(130);
    expect(await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 2, pricing })).toMatchObject({ outcome: 'charged', inputTokens: 130, outputTokens: 0, totalTokens: 130, costUsd: want.costUsd });
    // A partial record carrying its own usage is charged that usage.
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 3, attemptEpoch: e, holdId: 'h3' });
    const own = { ...copyRecord('t3'), usage: { inputTokens: { total: 9 }, outputTokens: { total: 1 } } };
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 3, holdId: 'h3', record: own });
    expect(await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 3 })).toMatchObject({ outcome: 'charged', inputTokens: 9, outputTokens: 1, totalTokens: 10 });
  }));

  it('a partial record never replayed is never charged; a complete record is not partial; a charged copy\'s own final answer adds nothing again', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t1') });
    expect(await runRow(s)).toMatchObject({ total_tokens: 0 });
    expect(await s.steps.readModelStep({ orgId: O, runId: 'r1', step: 0 })).toMatchObject({ estimateCharged: false });
    const est = await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 0 });
    // The stalled holder's flush lands afterwards: today the counter walked past the step, so it is not counted again.
    await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('late'), spend: spend(50) });
    expect(await runRow(s)).toMatchObject({ total_tokens: (est as { totalTokens: number }).totalTokens });
    expect(await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 0 })).toEqual({ outcome: 'not-partial' });
    expect(await s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 5 })).toEqual({ outcome: 'no-step' });
  }));

  // PL105b: "a provider whose `totalTokens` differs from input + output trips `maxTokens` at today's count".
  it('`total_tokens` follows the provider\'s total, as today\'s limits count it, for the answer and the loser alike', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const u = usageAndCostFromModelValue(answerRecord('a', { inputTokens: 10, outputTokens: 10, totalTokens: 50 }))!;
    expect(u.totalTokens).toBe(50);
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' });
    await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('a'), spend: { inputTokens: 10, outputTokens: 10, totalTokens: u.totalTokens, costUsd: '0' } });
    await s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', attemptEpoch: e, claimNo: 2, record: answerRecord('b'), spend: { inputTokens: 1, outputTokens: 1, costUsd: '0' } });
    expect(await runRow(s)).toMatchObject({ input_tokens: 11, output_tokens: 11, total_tokens: 52 });
    expect(await totals(s)).toMatchObject({ total_tokens: 52 });
  }));
});

void vi;

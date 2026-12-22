// "unwind a run"'s writes and "the semantic judge's verdict" on every store (plan A4a): the run condemned first; THE
// CLAIM, THE RE-CLAIM (conditional: a second operator is `busy`, CHANGELOG), a carried or failed record re-claimable at
// once, the SUCCESS unconditional and the FAILURE only over its own claim; a judge verdict first-wins and a stale one
// replaced once. Each case names the 0.18 test whose outcome it asserts.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { admitRun, ageCompensation, claimed, eachLeg, facts } from './fixture.js';

const O = 'org-a';
const settledCall = async (s: Store, runId: string, id: string): Promise<string> => {
  const e = await admitRun(s, O, runId);
  const h = await claimed(s, O, runId, e, facts(runId, id, { idempotencyKey: `${runId}:${id}` }));
  await s.toolCalls.endCall({ orgId: O, runId, holder: h, ending: { state: 'succeeded', result: { charged: 5 } } });
  return h.callId;
};
const claim = (s: Store, runId: string, callId: string, me: string, key = `${runId}:comp:t1`) => s.toolCalls.claimCompensation({ orgId: O, runId, callId, processId: me, providerKey: key });

eachLeg('tool calls: unwind a run', (leg, it) => {
  // 0.18: compensation.test.ts:48-217 (condemn first, compensate once, an already-compensated entry), d25-p9-compensate-key.test.ts:32-80 (the refund's key).
  it('the run condemned first (first wins); the claim, a failure, the re-claim at once with the same key, the success; then already compensated', () => withFreshStore(leg, async (s) => {
    const callId = await settledCall(s, 'r1', 't1');
    expect(await s.toolCalls.condemnRun({ orgId: O, runId: 'r1' })).toBe('written');
    expect(await s.toolCalls.condemnRun({ orgId: O, runId: 'r1' })).toBe('kept');
    expect(await s.toolCalls.condemnRun({ orgId: O, runId: 'gone' })).toBe('no-run');
    expect(await s.toolCalls.readCompensation({ orgId: O, callId })).toMatchObject({ state: null, idempotencyKey: 'r1:t1' });
    const c1 = await claim(s, 'r1', callId, 'op-a');
    expect(c1).toEqual({ outcome: 'claimed', claimEpoch: 1, providerKey: 'r1:comp:t1', nextAttempts: 1 });
    expect(await claim(s, 'r1', callId, 'op-b')).toEqual({ outcome: 'busy' });
    expect(await s.toolCalls.settleCompensation({ orgId: O, runId: 'r1', callId, claimEpoch: 1, outcome: { error: 'refund refused', attempts: 1 } })).toBe('written');
    // A `comp-failed` record is re-claimable at once; the key the first claim wrote is the one every retry sends.
    const c2 = await claim(s, 'r1', callId, 'op-b', 'another-key');
    expect(c2).toEqual({ outcome: 'claimed', claimEpoch: 2, providerKey: 'r1:comp:t1', nextAttempts: 2 });
    expect(await s.toolCalls.settleCompensation({ orgId: O, runId: 'r1', callId, claimEpoch: 2, outcome: { result: { refunded: 5 } } })).toBe('written');
    expect(await s.toolCalls.readCompensation({ orgId: O, callId })).toMatchObject({ state: 'compensated', claimEpoch: 2 });
    expect(await claim(s, 'r1', callId, 'op-c')).toEqual({ outcome: 'already-compensated' });
  }));

  // 0.18: compensation-interactions.test.ts:30-207 (a slow first operator after the 30-second re-claim); PL56k (a carried `running` record).
  it('a `running` claim older than 30 s is re-claimable at once; the slow first operator\'s failure then writes nothing over the second\'s claim', () => withFreshStore(leg, async (s) => {
    const callId = await settledCall(s, 'r1', 't1');
    expect((await claim(s, 'r1', callId, 'op-a')).outcome).toBe('claimed');
    await ageCompensation(s, O, callId, 31_000);
    expect(await s.toolCalls.readCompensation({ orgId: O, callId })).toMatchObject({ state: 'running', fresh: false });
    expect(await claim(s, 'r1', callId, 'op-b')).toMatchObject({ outcome: 'claimed', claimEpoch: 2, nextAttempts: 1 });
    expect(await s.toolCalls.settleCompensation({ orgId: O, runId: 'r1', callId, claimEpoch: 1, outcome: { error: 'late', attempts: 1 } })).toBe('lost');
    expect(await s.toolCalls.readCompensation({ orgId: O, callId })).toMatchObject({ state: 'running', claimEpoch: 2 });
    // A refund that happened is a fact: the success is written whatever epoch wrote it.
    expect(await s.toolCalls.settleCompensation({ orgId: O, runId: 'r1', callId, claimEpoch: 1, outcome: { result: { refunded: 5 } } })).toBe('written');
    expect((await s.toolCalls.readCompensation({ orgId: O, callId }))!.state).toBe('compensated');
  }));

  // Plan A4 DONE: "two operators re-claiming one compensation: one runs, the other gets `busy`" (CHANGELOG B27).
  it('two operators re-claiming one failed compensation, in parallel and stepped at every statement of the first: one claims, the other is busy', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const failed = async (runId: string) => {
      const callId = await settledCall(s, runId, 't1');
      await claim(s, runId, callId, 'op-0');
      await s.toolCalls.settleCompensation({ orgId: O, runId, callId, claimEpoch: 1, outcome: { error: 'x', attempts: 1 } });
      return callId;
    };
    const p = await failed('par');
    const both = await Promise.all([claim(s, 'par', p, 'op-a'), claim(s, 'par', p, 'op-b')]);
    expect(both.map((o) => o.outcome).sort()).toEqual(['busy', 'claimed']);
    const sc = await failed('scratch');
    const m = r.mark();
    await claim(s, 'scratch', sc, 'op-a');
    const N = r.since('toolCalls.claimCompensation', m).length;
    expect(N).toBeGreaterThanOrEqual(3);
    for (let n = 1; n <= N; n++) {
      const runId = `st-${n}`;
      const callId = await failed(runId);
      const out = await stepAt(r, 'toolCalls.claimCompensation', n, () => claim(s, runId, callId, 'op-a'), () => claim(s, runId, callId, 'op-b'));
      expect(out.reachedHold).toBe(true);
      const vals = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value.outcome; });
      expect(vals.sort(), `n=${n}`).toEqual(['busy', 'claimed']);
      expect((await s.toolCalls.readCompensation({ orgId: O, callId }))!.claimEpoch).toBe(2);
    }
    await s.close();
  }, 300_000);
});

eachLeg('tool calls: the semantic judge\'s verdict', (leg, it) => {
  // 0.18: semantic-judge.test.ts (a cached verdict with the configuration's stamp is used; a stale one is judged again and replaced).
  it('first wins; the pair is symmetric; a stale stamp is replaced once, conditionally on the row as read', () => withFreshStore(leg, async (s) => {
    const a = 'aa'.repeat(32);
    const b = 'bb'.repeat(32);
    const v1 = { judgeModel: 'm-1', promptVersion: 'p1', rulesetVersion: 'r1' };
    const v2 = { judgeModel: 'm-2', promptVersion: 'p1', rulesetVersion: 'r1' };
    const pair = { orgId: O, threadId: 'th', toolName: 'charge', digests: [a, b] as const };
    expect(await s.toolCalls.readJudgeVerdict({ ...pair, stamp: v1 })).toEqual({ state: 'none' });
    expect(await s.toolCalls.recordJudgeVerdict({ ...pair, verdict: 'same', stamp: v1, byCallRef: 'c1' })).toBe('same');
    expect(await s.toolCalls.recordJudgeVerdict({ ...pair, digests: [b, a], verdict: 'different', stamp: v1, byCallRef: 'c2' })).toBe('same');
    expect(await s.toolCalls.readJudgeVerdict({ ...pair, digests: [b, a], stamp: v1 })).toEqual({ state: 'fresh', verdict: 'same' });
    const stale = await s.toolCalls.readJudgeVerdict({ ...pair, stamp: v2 });
    expect(stale).toEqual({ state: 'stale', seen: { ...v1, verdict: 'same' } });
    const seen = (stale as { seen: typeof v1 & { verdict: string } }).seen;
    expect(await s.toolCalls.recordJudgeVerdict({ ...pair, verdict: 'different', stamp: v2, byCallRef: 'c3', over: seen })).toBe('different');
    // A second replacement over the same stale row loses: the winner's verdict is used.
    expect(await s.toolCalls.recordJudgeVerdict({ ...pair, verdict: 'same', stamp: v2, byCallRef: 'c4', over: seen })).toBe('different');
    expect(await s.toolCalls.readJudgeVerdict({ ...pair, stamp: v2 })).toEqual({ state: 'fresh', verdict: 'different' });
  }));
});

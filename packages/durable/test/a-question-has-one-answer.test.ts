// A question has ONE answer, on every store the suite parameterises (the store decides, under the call row's lock):
//   1. two different answers to one question, concurrently: exactly one is the first (`answered`); the other meets it
//      as the store defines (`changed`: the call has not run, a person may change their mind; or `final`), the last
//      applied decision is the one recorded, and the tool runs at most once — and never over a "no".
//   2. an answer racing the run's cancel: either the answer lands before the end, or it is `run-ended` and records
//      nothing; after the end nothing can take the call.
//   3. a call in doubt: its OUTCOME question is the listed one; an approval answer never answers it.
import { expect } from 'vitest';
import type { Store } from '../src/store/port.js';
import type { CallFacts, ClaimAnswer } from '../src/store/tool-calls/types.js';
import { withFreshStore } from './store/harness.js';
import { admitRun, eachLeg, facts } from './store/tool-calls/fixture.js';

const O = 'org-a';
const REFUSAL = { __denied: true, reason: 'A human refused this call — it did NOT run.' };

async function asked(s: Store, runId: string): Promise<{ e: number; c: CallFacts }> {
  const e = await admitRun(s, O, runId);
  const c = facts(runId, 't1');
  await s.toolCalls.askPerson({
    orgId: O, runId, attemptEpoch: e, call: c, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 't1',
    prompt: { title: 'Charge the card?' }, sentinel: { __gnl_suspend: { toolCallId: 't1', kind: 'confirm', needs: 'confirm', reason: 'Charge the card?' } }, denialReason: 'Confirmation denied.',
  });
  return { e, c };
}
const answer = (s: Store, runId: string, c: CallFacts, decision: boolean, by: string) =>
  s.toolCalls.answerQuestion({ orgId: O, runId, call: c, decision, answeredBy: by, answeredAs: 'staff' });
async function take(s: Store, runId: string, e: number, c: CallFacts, hold: string): Promise<ClaimAnswer> {
  const seen = (await s.toolCalls.readCall({ orgId: O, callId: c.callId }))!;
  return s.toolCalls.takeClaim({ orgId: O, runId, attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: hold, over: { state: seen.state, claimEpoch: seen.claimEpoch }, refusal: REFUSAL });
}
const recorded = async (s: Store, runId: string) => (await s.toolCalls.readAnswers({ orgId: O, runId })).filter((a) => a.from === 'question').map((a) => [a.id, a.decision]);

eachLeg('a question has one answer', (leg, it) => {
  it('two different answers at once: exactly one is first, the other meets it as the store defines, the last applied one is recorded, the tool runs at most once', () => withFreshStore(leg, async (s) => {
    for (let n = 0; n < 6; n++) {
      const runId = `r-two-${n}`;
      const { e, c } = await asked(s, runId);
      const [a, b] = await Promise.all([answer(s, runId, c, true, 'ann'), answer(s, runId, c, false, 'bob')]);
      const outcomes = [a.outcome, b.outcome];
      expect(outcomes.filter((o) => o === 'answered'), `exactly one answer is the first: ${outcomes}`).toHaveLength(1);
      const second = a.outcome === 'answered' ? b : a;
      const secondDecision = a.outcome === 'answered' ? false : true;
      const firstDecision = !secondDecision;
      expect(['changed', 'final'], `the other answer meets the first as the store defines: ${outcomes}`).toContain(second.outcome);
      // The decision that stands is the first's, unless the second changed it (the call had not run).
      const standing = second.outcome === 'changed' ? secondDecision : firstDecision;
      expect(await recorded(s, runId)).toEqual([['t1', standing]]);
      // Two workers resume at once: the tool runs at most once, and never over a "no".
      const claims = await Promise.all([take(s, runId, e, c, 'h-1'), take(s, runId, e, c, 'h-2')]);
      const ran = claims.filter((x) => x.outcome === 'taken').length;
      expect(ran, `claims ${claims.map((x) => x.outcome)}`).toBe(standing ? 1 : 0);
      expect((await recorded(s, runId))).toEqual([['t1', standing]]);
    }
  }), 120_000);

  it('an answer racing the run\'s cancel: it lands before the end or is `run-ended` and records nothing; after the end nothing takes the call', () => withFreshStore(leg, async (s) => {
    const seen = new Set<string>();
    for (let n = 0; n < 8; n++) {
      const runId = `r-cancel-${n}`;
      const { e, c } = await asked(s, runId);
      const [a, cancel] = await Promise.all([answer(s, runId, c, true, 'ann'), s.cancel.cancelRun({ orgId: O, runId, reason: 'stop' })]);
      expect(cancel).toMatchObject({ outcome: 'canceled' });
      expect(['answered', 'run-ended'], `the answer either landed before the end or met it: ${a.outcome}`).toContain(a.outcome);
      seen.add(a.outcome);
      if (a.outcome === 'run-ended') expect(await recorded(s, runId), 'an answer that met the end records nothing').toEqual([]);
      else expect(await recorded(s, runId)).toEqual([['t1', true]]);
      // The run is over: nothing runs the call, whichever way the race went.
      const claim = await take(s, runId, e, c, 'h-late');
      expect(claim.outcome, `a call of a canceled run must not be taken (${a.outcome})`).not.toBe('taken');
      // And a later answer meets the end too.
      const later = await answer(s, runId, c, true, 'bob');
      expect(['run-ended', 'final', 'unchanged', 'dropped'], `a later answer: ${later.outcome}`).toContain(later.outcome);
      expect(later.outcome).not.toBe('answered');
    }
    void seen;
  }), 120_000);

  it('a call in doubt: its outcome question is the listed one, an approval answer never answers it, only the outcome answer does', () => withFreshStore(leg, async (s) => {
    const runId = 'r-doubt';
    const { e, c } = await asked(s, runId);
    expect(await answer(s, runId, c, true, 'ann')).toEqual({ outcome: 'answered' });
    const t = await take(s, runId, e, c, 'h-run');
    expect(t.outcome).toBe('taken');
    if (t.outcome !== 'taken') return;
    // The body is past its time limit: the outcome question is asked over the live claim (its seat and claim kept).
    expect(await s.toolCalls.askPerson({
      orgId: O, runId, attemptEpoch: e, call: c, pass: 'time-limit', holder: t.holder, kind: 'outcome', needs: 'approve', questionId: 't1',
      prompt: { title: 'Did it run?' }, sentinel: { __gnl_suspend: { toolCallId: 't1', kind: 'confirm', needs: 'approve', outcome: { key: c.callAddress }, inDoubt: { status: 'running' } } }, denialReason: 'Confirmation denied.',
    })).toMatchObject({ outcome: 'asked' });
    const qs = await s.toolCalls.readQuestions({ orgId: O, runId, callAddress: c.callAddress });
    const listed = qs.filter((q) => q.listed);
    expect(listed.map((q) => [q.kind, q.status]), 'the outcome question is the only one listed').toEqual([['outcome', 'pending']]);
    expect(qs.find((q) => q.kind === 'confirm')?.listed, 'the approval is no longer listed').toBe(false);
    // An approval answer (the default) never answers the outcome question: it is no new answer.
    const approval = await answer(s, runId, c, false, 'bob');
    expect(['answered', 'changed'], `an approval answer must not answer the outcome question: ${approval.outcome}`).not.toContain(approval.outcome);
    expect((await s.toolCalls.readQuestions({ orgId: O, runId, callAddress: c.callAddress })).find((q) => q.kind === 'outcome')).toMatchObject({ status: 'pending', listed: true });
    // The outcome answer is the one that answers it.
    const out = await s.toolCalls.answerQuestion({ orgId: O, runId, call: c, about: 'outcome', decision: false, answeredBy: 'ann', answeredAs: 'staff' });
    expect(out.outcome).toBe('answered');
    expect((await s.toolCalls.readQuestions({ orgId: O, runId, callAddress: c.callAddress })).find((q) => q.kind === 'outcome')).toMatchObject({ status: 'answered', decision: false });
  }), 60_000);
});

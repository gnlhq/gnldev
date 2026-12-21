// "ask a person", "answer" and "resume a suspended call" of a CALL-MODE call on every store (plan A4a), with THE RESULT
// HOLDS THE OUTPUT FOR EVERY STATUS (plan A4 DONE, cases (1), (2), (3), (6), (8) for a call-mode call): every write that
// moves a call's row to `suspended` or `denied` writes `tool_calls.result` in the same statement, holding today's
// record's `output`. Each case names the 0.18 test whose outcome it asserts.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { AskInput, CallFacts, Holder } from '../../../src/store/tool-calls/types.js';
import { withFreshStore } from '../harness.js';
import { admitRun, claimed, countRows, eachLeg, facts, rowOf, runCounts, setRunState } from './fixture.js';

const O = 'org-a';
const sentinel = (c: CallFacts, kind: string, reason = 'Charge the card?') => ({ __gnl_suspend: { toolCallId: c.toolCallId, toolName: c.toolName, args: { amount: 5 }, reason, kind, needs: 'confirm' } });
const ask = (runId: string, epoch: number, c: CallFacts, extra: Partial<AskInput> = {}): AskInput => ({
  orgId: O, runId, attemptEpoch: epoch, call: c, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: `q-${c.toolCallId}-${extra.pass ?? 'b'}-${Math.random()}`,
  prompt: { title: 'Charge the card?' }, sentinel: sentinel(c, extra.kind ?? 'confirm'), denialReason: 'Confirmation denied.', ...extra,
});
const runRow = (s: Store, runId: string) => rowOf(s, 'runs', { org_id: O, run_id: runId }, { suspended_count: 'int', status: 'text', next_ord: 'int' });
const qs = (s: Store, c: CallFacts, runId = 'r1') => s.toolCalls.readQuestions({ orgId: O, runId, callAddress: c.callAddress });
const call = (s: Store, c: CallFacts) => s.toolCalls.readCall({ orgId: O, callId: c.callId });

eachLeg('tool calls: ask a person', (leg, it) => {
  // 0.18: a-persons-answer-stays-on-the-call-record.test.ts, cross-run-approval.test.ts (call-mode half), nested-suspend-visibility.test.ts
  // (the suspended entry carries its sentinel), studio GET /approvals (one listed row per suspended call).
  it('(3) a question before the claim is the call\'s first write: `suspended`, `result` = the sentinel, its `ord`; the run suspended and listed', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    expect(await s.toolCalls.askPerson(ask('r1', e, c))).toEqual({ outcome: 'asked', questionNo: 1, ord: 1 });
    expect(await call(s, c)).toMatchObject({ state: 'suspended', result: sentinel(c, 'confirm'), ord: 1, dedupe: 'call', argsHash: '0000000000000007', seatState: 'none' });
    expect(await runRow(s, 'r1')).toEqual({ suspended_count: 1, status: 'suspended', next_ord: 1 });
    expect(await qs(s, c)).toMatchObject([{ questionNo: 1, kind: 'confirm', status: 'pending', needs: 'confirm', listed: true, prompt: { title: 'Charge the card?' } }]);
    expect(await runCounts(s, O)).toEqual({ suspended: 1 });
    // A re-ask of the call already `suspended` closes the old question and does not move the count.
    expect(await s.toolCalls.askPerson(ask('r1', e, c, { kind: 'approve', needs: 'approve' }))).toMatchObject({ outcome: 'asked', questionNo: 2, ord: 1 });
    expect((await qs(s, c)).map((q) => [q.questionNo, q.status, q.listed])).toEqual([[1, 'closed', false], [2, 'pending', true]]);
    expect(await runRow(s, 'r1')).toMatchObject({ suspended_count: 1 });
  }));

  // 0.18: run.ts:890-896 (a "no" before the question is kept, a "yes" dropped), durable-tool.ts:2549-2551 ("Confirmation denied.").
  it('(2) a "no" given before the question: the ask writes `denied` with `{ __denied: true, reason }` in the same statement, and nobody is asked', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: true, answeredAs: 'confirm' })).toEqual({ outcome: 'dropped' });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: false, answeredBy: 'pat', answeredAs: 'confirm' })).toEqual({ outcome: 'denial-kept' });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: false, answeredBy: 'pat', answeredAs: 'confirm' })).toEqual({ outcome: 'denial-exists' });
    expect(await s.toolCalls.askPerson(ask('r1', e, c))).toEqual({ outcome: 'denied', ord: 1 });
    expect(await call(s, c)).toMatchObject({ state: 'denied', result: { __denied: true, reason: 'Confirmation denied.' }, resolvedCallIds: ['t1'] });
    expect(await qs(s, c)).toEqual([]);
    expect(await runRow(s, 'r1')).toMatchObject({ suspended_count: 0, status: 'running' });
  }));

  // 0.18: a-question-in-flight-beside-a-claim-leaves-the-claims-session.test.ts (gate 8: the pass's seat and slot go back, the claim stays),
  // a-released-claim-meets-every-first-call-gate.test.ts; the resume's gate 7 takes the claim over.
  it('(1) a question after the claim (gate 8): `suspended` with the sentinel, the seat and slot back, the claim kept; a yes then the claim resumes it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, maxToolCalls: 5 });
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: c.callId, requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 });
    const h = await claimed(s, O, 'r1', e, c);
    expect(await s.toolCalls.askPerson(ask('r1', e, c, { pass: 'gate8', holder: h, kind: 'duplicate' }))).toMatchObject({ outcome: 'asked', ord: 1 });
    expect(await call(s, c)).toMatchObject({ state: 'suspended', result: sentinel(c, 'duplicate'), seatState: 'none', holdId: h.holdId, claimEpoch: 1 });
    expect(await countRows(s, 'request_slots', { org_id: O })).toBe(0);
    expect(await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int' })).toEqual({ seats: 0 });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: true, answeredBy: 'pat', answeredAs: 'confirm' })).toEqual({ outcome: 'answered' });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: true, answeredBy: 'pat', answeredAs: 'confirm' })).toEqual({ outcome: 'unchanged' });
    const seen = (await call(s, c))!;
    const t = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h-resume', over: { state: seen.state, claimEpoch: seen.claimEpoch } });
    expect(t).toMatchObject({ outcome: 'taken', ord: 1, holder: { claimEpoch: 2 } });
    expect(await runRow(s, 'r1')).toMatchObject({ suspended_count: 0, status: 'running' });
    expect(await qs(s, c)).toMatchObject([{ status: 'closed', listed: false, decision: true }]);
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: false, answeredAs: 'confirm' })).toEqual({ outcome: 'final' });
    expect(await runCounts(s, O)).toEqual({ running: 1 });
  }));

  // 0.18: durable-tool.ts:2420-2436 ("A human REFUSED this call — it did NOT run. …").
  it('(6) a "no" read at the resume: `denied` with today\'s refusal in the same statement, the question closed, the run out of `suspended`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    await s.toolCalls.askPerson(ask('r1', e, c));
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: true, answeredAs: 'confirm' })).toEqual({ outcome: 'answered' });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: false, answeredAs: 'confirm' })).toEqual({ outcome: 'changed' });
    const refusal = { __denied: true, reason: 'A human REFUSED this call — it did NOT run. Do not retry it unless the user asks again. The question they answered was: "Charge the card?"' };
    expect(await s.toolCalls.refuseSuspended({ orgId: O, runId: 'r1', callId: c.callId, result: refusal })).toBe('denied');
    expect(await call(s, c)).toMatchObject({ state: 'denied', result: refusal, resolvedCallIds: ['t1'] });
    expect(await runRow(s, 'r1')).toMatchObject({ suspended_count: 0, status: 'running' });
    expect(await qs(s, c)).toMatchObject([{ status: 'closed', listed: false, decision: false }]);
    expect(await s.toolCalls.refuseSuspended({ orgId: O, runId: 'r1', callId: c.callId, result: refusal })).toBe('settled');
  }));

  // 0.18: approval-two-questions.test.ts (consent, then permission, both under the call's own id: `questionIdOf`), and a
  // later question over a call whose approval question closed (the time-limit question; a parent's proxy question). The
  // question id is the call's id unless it was asked again (`~q<n>`), so one call asks several times under one id.
  it('one call asked again under the SAME question id: the consent question, the permission question, then after the resume the time-limit question and a proxy question', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const own = (x: CallFacts, extra: Partial<AskInput>) => ask('r1', e, x, { questionId: x.toolCallId, ...extra });
    expect(await s.toolCalls.askPerson(own(c, { kind: 'guard' }))).toMatchObject({ outcome: 'asked', questionNo: 1 });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: true, answeredBy: 'ayse', answeredAs: 'confirm' })).toEqual({ outcome: 'answered' });
    expect(await s.toolCalls.askPerson(own(c, { kind: 'approve', needs: 'approve' }))).toMatchObject({ outcome: 'asked', questionNo: 2 });
    expect((await qs(s, c)).map((q) => [q.questionNo, q.questionId, q.kind, q.status, q.decision ?? null])).toEqual([[1, 't1', 'guard', 'closed', true], [2, 't1', 'approve', 'pending', null]]);
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, maxToolCalls: 5 });
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: c.callId, requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 });
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: c, decision: true, answeredBy: 'staff', answeredAs: 'approve' })).toEqual({ outcome: 'answered' });
    const seen = (await call(s, c))!;
    const t = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h-resume', over: { state: seen.state, claimEpoch: seen.claimEpoch } });
    expect(t).toMatchObject({ outcome: 'taken' });
    const h = (t as { holder: Holder }).holder;
    expect(await s.toolCalls.askPerson(own(c, { pass: 'time-limit', holder: h, kind: 'outcome', needs: 'approve' }))).toMatchObject({ outcome: 'asked', questionNo: 3 });
    expect((await qs(s, c)).map((q) => [q.questionId, q.kind, q.status])).toEqual([['t1', 'guard', 'closed'], ['t1', 'approve', 'closed'], ['t1', 'outcome', 'pending']]);
    // A delegating call approved, resumed, then suspended for its child: the proxy question under the same id.
    const p = facts('r1', 't2');
    await s.toolCalls.askPerson(own(p, { kind: 'approve', needs: 'approve' }));
    await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: p, decision: true, answeredBy: 'staff', answeredAs: 'approve' });
    const pSeen = (await call(s, p))!;
    const pt = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: p, claimTtlMs: 60_000, holdId: 'h-p', over: { state: pSeen.state, claimEpoch: pSeen.claimEpoch } });
    expect(pt).toMatchObject({ outcome: 'taken' });
    expect(await s.toolCalls.askPerson(own(p, { pass: 'gate8', holder: (pt as { holder: Holder }).holder, kind: 'nested' }))).toMatchObject({ outcome: 'asked', questionNo: 2 });
    expect((await qs(s, p)).map((q) => [q.questionId, q.kind, q.status])).toEqual([['t2', 'approve', 'closed'], ['t2', 'nested', 'pending']]);
  }));

  // 0.18: a-call-whose-attempts-never-reported-waits-for-its-outcome.test.ts, a-late-report-after-a-tool-timeout-continues-the-run.test.ts
  // (the time-limit question; the body that finishes after it writes its own result and the run goes on).
  it('the time-limit outcome question keeps the seat, the slot and the claim; the body\'s own success then leaves `suspended` and closes it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, maxToolCalls: 5 });
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: c.callId, requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 });
    const h: Holder = await claimed(s, O, 'r1', e, c);
    expect(await s.toolCalls.askPerson(ask('r1', e, c, { pass: 'time-limit', holder: h, kind: 'outcome', needs: 'approve' }))).toMatchObject({ outcome: 'asked' });
    expect(await call(s, c)).toMatchObject({ state: 'suspended', seatState: 'held', holdId: h.holdId });
    expect(await countRows(s, 'request_slots', { org_id: O })).toBe(1);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h, slotRequestRootId: 'r1' })).toEqual({ outcome: 'renewed' });
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: { late: true } } })).toEqual({ outcome: 'written', counted: true });
    expect(await call(s, c)).toMatchObject({ state: 'succeeded', result: { late: true }, seatState: 'counted' });
    expect(await runRow(s, 'r1')).toMatchObject({ suspended_count: 0, status: 'running' });
    expect(await qs(s, c)).toMatchObject([{ kind: 'outcome', status: 'closed', listed: false }]);
    expect(await countRows(s, 'request_slots', { org_id: O })).toBe(0);
  }));

  it('after a final ending a question is refused and the call `canceled` (an outcome question is not); over a live claim of another pass it is busy', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c1 = facts('r1', 't1');
    await claimed(s, O, 'r1', e, c1);
    expect(await s.toolCalls.askPerson(ask('r1', e, c1))).toMatchObject({ outcome: 'busy' });
    expect(await s.toolCalls.askPerson(ask('r1', e + 1, c1))).toEqual({ outcome: 'stale' });
    const c2 = facts('r1', 't2');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: c2, maxToolCalls: 5 });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.toolCalls.askPerson(ask('r1', e, c2))).toEqual({ outcome: 'ended' });
    expect(await call(s, c2)).toMatchObject({ state: 'canceled', seatState: 'none' });
    const c3 = facts('r1', 't3');
    expect(await s.toolCalls.askPerson(ask('r1', e, c3, { kind: 'outcome', needs: 'approve' }))).toMatchObject({ outcome: 'asked' });
    // An outcome question is listed whatever the run's status (LD8).
    expect(await qs(s, c3)).toMatchObject([{ kind: 'outcome', listed: true }]);
  }));
});

// What a call-mode row keeps of the record it replaces, and the outcome ladder's two settles with no claim, on every
// store (S2.2 part 2, the store gaps found before durableTool moves onto the row; design §4.4 W3, W4, W10, W14):
//   - A PERSON'S ANSWER IS NEVER ERASED (Q2, T1, AC3): a take, a decision, a question or a refusal written over an attempt a
//     person answered "it did not run" keeps that answer in `answers`; a success over it keeps it as `overruled_answer`;
//   - THE GIVE-BACK PUTS THE PRIOR ROW BACK VERBATIM (W14): a dead claim given back reads as that dead attempt again, never
//     as the live holder that gave it back;
//   - THE LADDER'S SETTLE (W4): a call in doubt settled `succeeded` with no claim, only over the row as judged and not live,
//     once under racing settlers, counted once; THE SIDE RECORDS DUE (W3).
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { CallFacts, CallRow, Holder } from '../../../src/store/tool-calls/types.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import { withFreshStore } from '../harness.js';
import { admitRun, ageClaim, claimed, eachLeg, facts, hash, markSideRecordsDue, rowOf } from './fixture.js';

const O = 'org-a';
const DUP: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };
const call = async (s: Store, callId: string): Promise<CallRow> => (await s.toolCalls.readCall({ orgId: O, callId }))!;
const totals = (s: Store) => rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int', succeeded_tool_calls: 'int' });

/** A side-effect attempt that threw (its outcome unknown) and a person's "it did not run" for it, through the store's own ops. */
async function failedAndDeclared(s: Store, e: number, c: CallFacts, h?: Holder): Promise<CallRow> {
  const holder = h ?? await claimed(s, O, 'r1', e, c);
  expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder, ending: { state: 'failed', error: 'boom', sideEffect: true } })).toMatchObject({ outcome: 'written' });
  const f = await call(s, c.callId);
  expect(await s.toolCalls.declareNotRun({ orgId: O, runId: 'r1', callId: c.callId, seen: { state: f.state, claimEpoch: f.claimEpoch }, by: 'pat', note: `round ${f.attempt}`, sides: [], laterStep: false })).toEqual({ outcome: 'declared' });
  return call(s, c.callId);
}

const kept = (row: CallRow) => (row.answers ?? []).map((a) => ({ answer: (a as { answer: string }).answer, by: (a as { by: string }).by, note: (a as { note: string }).note, attempts: (a as { attempts: number }).attempts }));

eachLeg('tool calls: a person\'s answer is kept over every write that replaces it', (leg, it) => {
  // 0.18: a-persons-answer-stays-on-the-call-record.test.ts (AC3: the takeover's `answers`), durable-tool.ts `answersKeptOver`.
  it('a takeover keeps each "it did not run" in `answers`, oldest first, and clears the answer from the new attempt', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const f1 = await failedAndDeclared(s, e, c);
    expect(f1.declaredNotDone).toMatchObject({ by: 'pat', note: 'round 1' });
    const t2 = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h2', over: { state: f1.state, claimEpoch: f1.claimEpoch } });
    expect(t2).toMatchObject({ outcome: 'taken', holder: { attempt: 2 } });
    const r2 = await call(s, c.callId);
    expect(r2.declaredNotDone).toBeUndefined();
    expect(kept(r2)).toEqual([{ answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 }]);
    const f2 = await failedAndDeclared(s, e, c, (t2 as { holder: Holder }).holder);
    expect(kept(f2)).toEqual([{ answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 }]);
    await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h3', over: { state: f2.state, claimEpoch: f2.claimEpoch } });
    expect(kept(await call(s, c.callId))).toEqual([
      { answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 },
      { answer: 'not-done', by: 'pat', note: 'round 2', attempts: 2 },
    ]);
  }));

  // 0.18: durable-tool.ts `decide` over the record judged (writeToolTerminal keeps `answers`), the gate-4 "no" over "did not run" (W9).
  it('a decision, a question and a refusal over the answered attempt keep the answer', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c1 = facts('r1', 't1');
    const f1 = await failedAndDeclared(s, e, c1);
    expect(await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e, call: c1, state: 'denied', result: { __denied: true }, over: { state: f1.state, claimEpoch: f1.claimEpoch } })).toMatchObject({ outcome: 'decided' });
    const d1 = await call(s, c1.callId);
    expect(d1).toMatchObject({ state: 'denied' });
    expect(d1.declaredNotDone).toBeUndefined();
    expect(kept(d1)).toEqual([{ answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 }]);

    const c2 = facts('r1', 't2');
    const f2 = await failedAndDeclared(s, e, c2);
    const sentinel = { __gnl_suspend: { toolCallId: 't2', toolName: 'charge', kind: 'confirm', needs: 'confirm' } };
    expect(await s.toolCalls.askPerson({
      orgId: O, runId: 'r1', attemptEpoch: e, call: c2, pass: 'before-claim', over: { state: f2.state, claimEpoch: f2.claimEpoch }, kind: 'confirm', needs: 'confirm',
      questionId: 'q-t2', prompt: { title: 'Charge?' }, sentinel, denialReason: 'Confirmation denied.',
    })).toMatchObject({ outcome: 'asked' });
    const q2 = await call(s, c2.callId);
    expect(q2).toMatchObject({ state: 'suspended', attempt: 1 });
    expect(kept(q2)).toEqual([{ answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 }]);
    expect(await s.toolCalls.refuseSuspended({ orgId: O, runId: 'r1', callId: c2.callId, result: { __denied: true } })).toBe('denied');
    expect(kept(await call(s, c2.callId))).toEqual([{ answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 }]);
  }));
});

eachLeg('tool calls: a give-back puts the prior row back verbatim', (leg, it) => {
  // 0.18: attempt.ts `release` (the prior raw record, `compareAndSet(…, ownValue, prior)`), k3-claim-give-back CGB1.
  it('a dead claim taken over and given back reads as that dead attempt again: its hold, its age, its mark', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const dead = await claimed(s, O, 'r1', e, c, 1_000, 'h-dead');
    await ageClaim(s, O, c.callId, 120_000);
    expect(await s.toolCalls.concludeDead({ orgId: O, callId: c.callId, seen: { claimEpoch: dead.claimEpoch, holdId: dead.holdId, renewedAt: (await call(s, c.callId)).renewedAt } })).toBe('marked');
    const before = await call(s, c.callId);
    expect(before.liveByAge).toBe(false);
    const take = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h-live', over: { state: 'running', claimEpoch: dead.claimEpoch } });
    expect(take).toMatchObject({ outcome: 'taken', prior: { holdId: 'h-dead', state: 'running' } });
    const { holder, prior } = take as { holder: Holder; prior: CallRow };
    expect((await call(s, c.callId)).liveByAge).toBe(true);
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder, prior })).toEqual({ outcome: 'given-back' });
    const back = await call(s, c.callId);
    expect(back).toMatchObject({ state: 'running', holdId: 'h-dead', attempt: 1, claimTtlMs: 1_000, liveByAge: false, concludedDead: true });
    expect(back.renewedAt).toEqual(before.renewedAt);
  }));

  it('an answered failure taken over and given back keeps the answer as the open one, its attempt with it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const f = await failedAndDeclared(s, e, c);
    const take = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h2', over: { state: f.state, claimEpoch: f.claimEpoch } });
    const { holder, prior } = take as { holder: Holder; prior: CallRow };
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder, prior })).toEqual({ outcome: 'given-back' });
    const back = await call(s, c.callId);
    expect(back).toMatchObject({ state: 'failed', attempt: 1, declaredNotDone: { by: 'pat', note: 'round 1' }, declaredNotDoneAttempts: 1, answers: null });
  }));
});

eachLeg('tool calls: the outcome ladder\'s settles', (leg, it) => {
  // 0.18: durable-tool.ts `settleWith` (a late report, recover() "done"): a-recover-done-settles-the-call.test.ts,
  // a-late-success-is-not-dropped.test.ts; W6/Y6 (the attempts that started), W4 (`priorFailure`), AC3 (`overruledAnswer`).
  it('a dead claim settled `succeeded`: its attempt kept, its lists, its seat counted once; a live claim and a moved row are not touched', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, maxToolCalls: 5, passToken: 'h1' })).toEqual({ outcome: 'taken' });
    const h = await claimed(s, O, 'r1', e, c, 1_000, 'h1');
    // Live: nothing written.
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch, attempt: 1 }, result: { ok: 1 } })).toMatchObject({ outcome: 'moved', row: { state: 'running' } });
    await ageClaim(s, O, c.callId, 120_000);
    // Not the row judged (another epoch, another attempt): nothing written.
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch + 1, attempt: 1 }, result: { ok: 1 } })).toMatchObject({ outcome: 'moved' });
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch, attempt: 2 }, result: { ok: 1 } })).toMatchObject({ outcome: 'moved' });
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch, attempt: 1 }, result: { ok: 1 } })).toEqual({ outcome: 'settled', counted: true });
    expect(await call(s, c.callId)).toMatchObject({ state: 'succeeded', result: { ok: 1 }, attempt: 1, resolvedCallIds: ['t1'], seatState: 'counted' });
    expect(await totals(s)).toEqual({ seats: 0, succeeded_tool_calls: 1 });
    // Settled: a second settle over the same judged row is moved, the count stays one.
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch, attempt: 1 }, result: { ok: 2 } })).toMatchObject({ outcome: 'moved', row: { state: 'succeeded' } });
    expect(await totals(s)).toEqual({ seats: 0, succeeded_tool_calls: 1 });
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: 'c-none', judged: { state: 'running', claimEpoch: 1, attempt: 1 }, result: 1 })).toEqual({ outcome: 'gone' });
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'gone', callId: c.callId, judged: { state: 'running', claimEpoch: 1, attempt: 1 }, result: 1 })).toEqual({ outcome: 'no-run' });
  }));

  it('over an answered failure: the answer kept as overruled, the earlier ones kept, the failure a later step received kept as `prior_failure`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const f1 = await failedAndDeclared(s, e, c);
    const t2 = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h2', over: { state: f1.state, claimEpoch: f1.claimEpoch } });
    const f2 = await failedAndDeclared(s, e, c, (t2 as { holder: Holder }).holder);
    // X4: a settle judged before the "did not run" landed (no answer seen) is over another record: moved, nothing written.
    expect(await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'failed', claimEpoch: f2.claimEpoch, attempt: 2 }, result: { found: false } }))
      .toMatchObject({ outcome: 'moved', row: { state: 'failed' } });
    const out = await s.toolCalls.settleCall({
      orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'failed', claimEpoch: f2.claimEpoch, attempt: 2, declaredNotDoneAttempts: 2 }, result: { found: true }, priorFailure: { error: 'boom' }, sideRecords: { by: { runId: 'r1', toolCallId: 't1' } },
    });
    expect(out).toMatchObject({ outcome: 'settled' });
    const row = await call(s, c.callId);
    expect(row).toMatchObject({ state: 'succeeded', result: { found: true }, attempt: 2, error: undefined, priorFailure: { error: 'boom' }, sideRecords: { by: { runId: 'r1', toolCallId: 't1' } } });
    expect(row.declaredNotDone).toBeUndefined();
    expect(row.overruledAnswer).toMatchObject({ answer: 'not-done', by: 'pat', note: 'round 2', attempts: 2 });
    expect(kept(row)).toEqual([{ answer: 'not-done', by: 'pat', note: 'round 1', attempts: 1 }]);
  }));

  // 0.18: pending-work.ts `declareInDoubtDone` (a person's "it ran" keeps `declaredBy { by, at, note }`, whatever the output).
  it('a person\'s "it ran" keeps who declared it, when and the note on the row, beside a custom output', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const h = await claimed(s, O, 'r1', e, c, 1_000, 'h1');
    await ageClaim(s, O, c.callId, 120_000);
    const out = await s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch, attempt: 1 }, result: 'checked by hand', declaredBy: { by: 'ops', note: 'seen in the ledger' } });
    expect(out).toMatchObject({ outcome: 'settled' });
    const entry = (await s.steps.readRun({ orgId: O, runId: 'r1' })).find((x) => x.kind === 'tool');
    expect(entry?.value).toMatchObject({ status: 'succeeded', output: 'checked by hand', declaredBy: { by: 'ops', at: expect.any(Number), note: 'seen in the ledger' } });
  }));

  it('8 settlers race over one dead claim: exactly one settles, the call is counted once', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const h = await claimed(s, O, 'r1', e, c, 1_000, 'h1');
    await ageClaim(s, O, c.callId, 120_000);
    const out = await Promise.all(Array.from({ length: 8 }, (_, n) =>
      s.toolCalls.settleCall({ orgId: O, runId: 'r1', callId: c.callId, judged: { state: 'running', claimEpoch: h.claimEpoch, attempt: 1 }, result: { by: n } })));
    expect(out.filter((o) => o.outcome === 'settled')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'moved')).toHaveLength(7);
    expect(await totals(s)).toEqual({ seats: 0, succeeded_tool_calls: 1 });
    expect((await call(s, c.callId)).state).toBe('succeeded');
  }), 120_000);

  // 0.18: durable-tool.ts gate 1, `sideRecordsDue` (a person's "it happened" over a record that planned no side records).
  it('the side records due are written by the one rule and the mark cleared, once; a row with no mark is moved', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    const h = await claimed(s, O, 'r1', e, c);
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: { ok: 1 } } });
    expect(await s.toolCalls.settleCallDue({ orgId: O, runId: 'r1', callId: c.callId, sides: [] })).toBe('moved');
    await markSideRecordsDue(s, O, c.callId);
    expect((await call(s, c.callId)).sideRecordsDue).toBe(true);
    const ref = { runId: 'r1', toolCallId: 't1', key: 'r1:tool:t1' };
    expect(await s.toolCalls.settleCallDue({ orgId: O, runId: 'r1', callId: c.callId, sides: [{ ...DUP, ref }] })).toBe('written');
    expect((await call(s, c.callId)).sideRecordsDue).toBe(false);
    expect(await s.toolCalls.readSide({ orgId: O, ...DUP })).toMatchObject({ state: 'succeeded' });
    expect(await s.toolCalls.settleCallDue({ orgId: O, runId: 'r1', callId: c.callId, sides: [{ ...DUP, ref }] })).toBe('moved');
  }));
});

// THE CORNER'S GATE at the store (plan A4 DONE, THE CORNER'S GATE; PL114's note, PL126a, PL129b): today's scenarios
// and assertions of the 0.18 files the plan names, re-set through the new store's operations (the engine's steps
// played by the test, its decisions taken as today's code takes them), each asserting the SAME outcome. The file
// and the scenario are named in each test's title. The engine-wired form of each file (B4, B5) runs these scenarios
// against `runDurable`; here they are the path tests that hold them at A4's DONE (RULE 3).
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import type { Store } from '../../../src/store/port.js';
import type { WindowCall, WindowKey, WindowRow, WindowStamp } from '../../../src/store/tool-calls/window-types.js';
import { ANN, O, admitRun, ageWindow, eachLeg, runRow, show, took, wcall, xreq, xrun } from './window-fixture.js';

const row = async (s: Store, k: WindowKey): Promise<WindowRow> => (await s.toolCalls.readWindow({ orgId: O, key: k }))!;
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });
const Q = (id: string) => ({ kind: 'approve' as const, needs: 'approve' as const, questionId: id, prompt: { title: 'charge?' } });
const sentinel = (t: string) => ({ __gnl_suspend: { toolCallId: t, toolName: 'charge', kind: 'approve', needs: 'approve' } });

/** The engine's gate 2 asking over no record (today `decide` with the guard's question): THE ROW `suspended`, C's mirror and question. */
const ask = (s: Store, c: WindowCall, k: WindowKey) =>
  s.toolCalls.decideWindow({ orgId: O, call: c, key: k, owner: ANN, seen: null, record: { state: 'suspended', result: sentinel(c.toolCallId), suspendKind: 'approve', suspendCallId: c.toolCallId }, question: Q(`q-${c.toolCallId}`) });

/** A call's whole pass at gate 4 over a `suspended` ROW whose question it holds "yes" for: the takeover, the body, the success. */
async function runApproved(s: Store, c: WindowCall, k: WindowKey, effect: () => void): Promise<'ran' | 'lost'> {
  const r = await row(s, k);
  const t = await s.toolCalls.takeWindow({ orgId: O, call: c, key: k, owner: ANN, holdId: `h-${c.toolCallId}`, claimTtlMs: 60_000, over: { rev: r.rev, takeover: true, attempts: r.attempts ?? 0 } });
  if (t.outcome !== 'taken') return 'lost';
  effect();
  const out = await s.toolCalls.endWindow({ orgId: O, call: c, key: k, owner: ANN, stamp: t.stamp, ending: { state: 'succeeded', result: { charged: true }, argsHash: k.digest } });
  return out.outcome === 'written' ? 'ran' : 'lost';
}

eachLeg('the corner\'s gate: today\'s scenarios on THE ROW', (leg, it) => {
  it('cross-run-approval.test.ts "leaves the run visible as suspended, with its step in the run\'s own history": A\'s question on the cross-run ROW suspends A, its mirror is an entry', () => withFreshStore(leg, async (s) => {
    const eA = await admitRun(s, O, 'runA');
    expect(await ask(s, wcall('runA', eA, 'call-A'), xrun())).toMatchObject({ outcome: 'written', ord: 1 });
    expect(await runRow(s, O, 'runA')).toMatchObject({ suspended_count: 1, next_ord: 1 });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-runA-call-A' })).toMatchObject({ state: 'suspended', ord: 1 });
  }));

  it('cross-run-approval.test.ts "reports the toolCallId of the run that is ASKING": B meeting A\'s suspended ROW reports ITS OWN id, with its own question', () => withFreshStore(leg, async (s) => {
    const eA = await admitRun(s, O, 'runA');
    const eB = await admitRun(s, O, 'runB');
    await ask(s, wcall('runA', eA, 'call-A'), xrun());
    const b = await s.toolCalls.consumeWindow({ orgId: O, call: wcall('runB', eB, 'call-B'), key: xrun(), question: Q('q-call-B') });
    expect(b).toMatchObject({ outcome: 'consumed', ord: 1, questionNo: 1 });
    expect((await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-runB-call-B' }))!.result).toEqual(sentinel('call-B'));
    // THE INBOX: one row per suspended call id: A's and B's.
    expect(await s.toolCalls.readQuestions({ orgId: O, runId: 'runA', callAddress: 'runA:tool:call-A' })).toHaveLength(1);
    expect(await s.toolCalls.readQuestions({ orgId: O, runId: 'runB', callAddress: 'runB:tool:call-B' })).toHaveLength(1);
    expect(await runRow(s, O, 'runB')).toMatchObject({ suspended_count: 1 });
  }));

  it('cross-run-approval.test.ts "approving the id that was REPORTED runs the tool — exactly once, across both runs" (and "does not leave the OTHER run holding a phantom approval")', () => withFreshStore(leg, async (s) => {
    const eA = await admitRun(s, O, 'runA');
    const eB = await admitRun(s, O, 'runB');
    let executed = 0;
    await ask(s, wcall('runA', eA, 'call-A'), xrun());
    await s.toolCalls.consumeWindow({ orgId: O, call: wcall('runB', eB, 'call-B'), key: xrun(), question: Q('q-call-B') });
    // B's "yes" writes B's question only, never THE ROW.
    const rev = (await row(s, xrun())).rev;
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'runB', call: { callAddress: 'runB:tool:call-B', toolCallId: 'call-B' }, decision: true, answeredBy: 'pat', answeredAs: 'approve' })).toMatchObject({ outcome: 'answered' });
    expect((await row(s, xrun())).rev).toBe(rev);
    // B's next pass takes THE ROW over and runs it; A's racing pass loses the take and consumes `succeeded`.
    expect(await runApproved(s, wcall('runB', eB, 'call-B'), xrun(), () => executed++)).toBe('ran');
    expect(await runApproved(s, wcall('runA', eA, 'call-A'), xrun(), () => executed++)).toBe('lost');
    expect(executed, 'the shared action ran a second time').toBe(1);
    const a = await s.toolCalls.consumeWindow({ orgId: O, call: wcall('runA', eA, 'call-A'), key: xrun() });
    expect(a).toMatchObject({ outcome: 'consumed', appended: true });
    // "does not leave the OTHER run holding a phantom approval": A's mirror `succeeded`, A no longer suspended, its question closed.
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-runA-call-A' })).toMatchObject({ state: 'succeeded', result: { charged: true } });
    expect(await runRow(s, O, 'runA')).toMatchObject({ suspended_count: 0 });
    expect((await s.toolCalls.readQuestions({ orgId: O, runId: 'runA', callAddress: 'runA:tool:call-A' }))[0]).toMatchObject({ status: 'closed' });
    // "does not leave the run's copy disagreeing with the record about who has been served".
    const r = await row(s, xrun());
    expect(r.resolvedCallIds).toContain('call-A');
    expect((await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-runA-call-A' }))!.resolvedCallIds).toEqual(r.resolvedCallIds);
  }));

  it('cross-run-approval.test.ts "DENYING the id that was reported writes a terminal record — not a silent no-op": B\'s "no" → THE ROW `denied`, nothing runs; A consumes `denied`', () => withFreshStore(leg, async (s) => {
    const eA = await admitRun(s, O, 'runA');
    const eB = await admitRun(s, O, 'runB');
    await ask(s, wcall('runA', eA, 'call-A'), xrun());
    await s.toolCalls.consumeWindow({ orgId: O, call: wcall('runB', eB, 'call-B'), key: xrun(), question: Q('q-call-B') });
    const sus = await row(s, xrun());
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('runB', eB, 'call-B'), key: xrun(), owner: ANN, seen: triple(sus), record: { state: 'denied', result: { __denied: true, reason: 'A human REFUSED this call — it did NOT run' }, resolvedCallIds: ['call-B'], resolvedBy: [{ runId: 'runB', toolCallId: 'call-B' }] } }))
      .toMatchObject({ outcome: 'written', state: 'denied' });
    expect((await row(s, xrun())).state, 'the denial was a silent no-op — the record stayed suspended').toBe('denied');
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('runA', eA, 'call-A'), key: xrun() })).toMatchObject({ outcome: 'consumed' });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-runA-call-A' })).toMatchObject({ state: 'denied' });
    expect(await runRow(s, O, 'runB')).toMatchObject({ suspended_count: 0 });
  }));

  it('cross-run-approval.test.ts "the shadow is NOT the authoritative record: dedup across runs still holds" and "gives the DEDUPING run a history too": a later run consumes, never takes', () => withFreshStore(leg, async (s) => {
    const eA = await admitRun(s, O, 'runA');
    const eB = await admitRun(s, O, 'runB');
    let executed = 0;
    const st = await took(s, wcall('runA', eA, 'call-A'), xrun());
    executed++;
    await s.toolCalls.endWindow({ orgId: O, call: wcall('runA', eA, 'call-A'), key: xrun(), owner: ANN, stamp: st, ending: { state: 'succeeded', result: 'done', argsHash: xrun().digest } });
    expect((await s.toolCalls.takeWindow({ orgId: O, call: wcall('runB', eB, 'call-B'), key: xrun(), owner: ANN, holdId: 'hb', claimTtlMs: 60_000 })).outcome).toBe('lost');
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('runB', eB, 'call-B'), key: xrun() })).toMatchObject({ outcome: 'consumed', ord: 1 });
    expect(executed).toBe(1);
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-runB-call-B' })).toMatchObject({ state: 'succeeded', ord: 1, ranBy: { runId: 'runA', toolCallId: 'call-A' } });
  }));

  it('_v/k3-claim-give-back.test.ts CGB1 (one process): a give-back over the engine\'s dead mark lands (not fenced out); the next call runs once (not "may have run")', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 'c1'), k);
    await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(await row(s, k)) });
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, stamp: a, prior: undefined })).toMatchObject({ outcome: 'given-back' });
    const rel = await row(s, k);
    expect(rel).toMatchObject({ state: 'released', notStarted: true });
    let runs = 0;
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: rel.rev, takeover: false } });
    if (b.outcome !== 'taken') throw new Error(show(b));
    runs++;
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, owner: ANN, stamp: b.stamp, ending: { state: 'succeeded', result: { n: 1 }, argsHash: k.digest } });
    expect((await row(s, k)).result).toEqual({ n: 1 });
    expect(runs).toBe(1);
  }));

  it('_v/k3-claim-give-back.test.ts CGB3 (fence): a late retry of an old give-back does not touch the claim the same call took again', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 'c1'), k);
    expect((await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, stamp: a, prior: undefined })).outcome).toBe('given-back');
    const rel = await row(s, k);
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: rel.rev, takeover: false } });
    if (b.outcome !== 'taken') throw new Error(show(b));
    // The background retry of the first give-back: the same statement, the same binds: it misses.
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, stamp: a, prior: undefined })).toEqual({ outcome: 'lost' });
    expect((await row(s, k)).state).toBe('running');
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, owner: ANN, stamp: b.stamp, ending: { state: 'succeeded', result: { n: 1 }, argsHash: k.digest } });
    expect((await row(s, k)).state).toBe('succeeded');
  }));

  it('a-holder-cut-off-from-the-store-keeps-its-call-when-it-renews.test.ts: past its TTL the engine marks it dead; its renewal lands over the mark and the call is live again, nobody answers it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    let a: WindowStamp = await took(s, wcall('r1', e, 'c1'), k, { claimTtlMs: 1000 });
    await ageWindow(s, O, 'charge', 5000);
    const stale = await row(s, k);
    a = { ...a, renewedAt: stale.renewedAt! };
    expect(stale.liveByAge).toBe(false);
    await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(stale) });
    const listed = await row(s, k);
    const n = await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: a });
    expect(n.outcome).toBe('renewed');
    expect(await row(s, k)).toMatchObject({ liveByAge: true, concludedDeadAt: null });
    // The answer listed before the renewal: its triple moved, it is refused (moved).
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(listed), reread: listed.rev, answer: { kind: 'not-run', listedRow: listed, declared: { by: 'pat' } } })).toEqual({ outcome: 'moved' });
  }));

  it('no-answer-is-taken-while-the-holders-process-is-alive.test.ts: an answer over a re-read that a renewal moved is refused; the holder\'s success then lands', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 'c1'), k);
    const listed = await row(s, k);
    const n = await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: a });
    if (n.outcome !== 'renewed') throw new Error(show(n));
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(listed), reread: listed.rev, answer: { kind: 'happened', record: { state: 'succeeded', result: { declaredDone: true } }, settler: 'c1' } })).toEqual({ outcome: 'moved' });
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: k, owner: ANN, stamp: n.stamp, ending: { state: 'succeeded', result: 'real', argsHash: k.digest } })).toMatchObject({ outcome: 'written' });
  }));

  it('a-mixed-version-matrix-never-does-worse-than-0-18.test.ts (AG1, the cells whose processes are all of the new release): a renewal over the dead mark outranks it; the takeover of a renewed holder loses', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 'c1'), k);
    const seen = await row(s, k);
    await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(seen) });
    const judged = await row(s, k);
    expect((await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: a })).outcome).toBe('renewed');
    // A takeover judged on the marked row (before the renewal) misses by REV: the holder keeps its call.
    expect((await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 'c2'), key: k, owner: ANN, holdId: 'hb', claimTtlMs: 60_000, over: { rev: judged.rev, takeover: true, attempts: 1 } })).outcome).toBe('lost');
    expect((await row(s, k)).holderCallId).toBe('c-r1-c1');
  }));

  it('THE MIRROR OF A REPEAT (1)-(3): two identical calls in one step (C1 `[C1]`, C2 `[C1, C2]`); a later step\'s own row and `ord`; a repeat while the first is suspended: its own row, its own id, no list', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 'C1'), k);
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'C1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 1, argsHash: k.digest } });
    await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 'C2'), key: k });
    expect((await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-C1' }))!.resolvedCallIds).toEqual(['C1']);
    expect((await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-C2' }))!.resolvedCallIds).toEqual(['C1', 'C2']);
    expect((await row(s, k)).resolvedCallIds).toEqual(['C1', 'C2']);
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 'C3'), key: k })).toMatchObject({ ord: 3 });
    const k2 = xreq('r1', '00000000000000ab');
    await ask(s, wcall('r1', e, 'D1'), k2);
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 'D2'), key: k2, question: Q('q-D2') })).toMatchObject({ outcome: 'consumed', questionNo: 1 });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-D2' })).toMatchObject({ state: 'suspended', result: sentinel('D2'), resolvedCallIds: null });
    expect(await runRow(s, O, 'r1')).toMatchObject({ suspended_count: 2 });
  }));

  it('THE MIRROR OF A REPEAT (4): the first call\'s attempt FAILED and the second took the record over and succeeded: the first row stays `failed`, the second `succeeded` with `[C2]`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 'C1'), k);
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'C1'), key: k, owner: ANN, stamp: a, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: false } });
    const f = await row(s, k);
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 'C2'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: f.rev, takeover: true, attempts: 1 } });
    if (b.outcome !== 'taken') throw new Error(show(b));
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'C2'), key: k, owner: ANN, stamp: b.stamp, ending: { state: 'succeeded', result: 2, argsHash: k.digest } });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-C1' })).toMatchObject({ state: 'failed' });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-C2' })).toMatchObject({ state: 'succeeded', resolvedCallIds: ['C2'] });
    expect((await row(s, k)).attempts).toBe(2);
  }));

  it('a windowed take after the run\'s cancel is not refused (O11 (a)); BL3 stays a call-mode gate', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const { setRunState } = await import('./fixture.js');
    await setRunState(s, O, 'r1', { canceled: true });
    expect((await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 'c1'), key: xrun(), owner: ANN, holdId: 'h', claimTtlMs: 60_000 })).outcome).toBe('taken');
  }));
});

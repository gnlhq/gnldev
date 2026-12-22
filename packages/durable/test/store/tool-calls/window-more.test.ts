// THE WINDOW'S ROW, the rest of §8.1's words and writes (plan A4 "A4b"), on every store: REV across a delete and a new
// insert; THE RUN'S OWN FENCE; the nudge's marks (W2n / W2r); W6′; T-OUT's FENCED and UNFENCED late report and its
// renewal; W20's retries; the dead mark between an attempt's read and its write (CHANGELOG B52); `windowed_call`.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import type { Store } from '../../../src/store/port.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import type { WindowKey, WindowRow } from '../../../src/store/tool-calls/window-types.js';
import { ANN, O, admitRun, ageWindow, countRows, dropRun, eachLeg, hash, runRow, show, took, wcall, xreq, xrun, xthr } from './window-fixture.js';

const row = async (s: Store, k: WindowKey): Promise<WindowRow> => (await s.toolCalls.readWindow({ orgId: O, key: k }))!;
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });
const win = (s: Store, k: WindowKey) => s.owners.writeTombstone({ orgId: O, runId: `gone-${k.digest}`, kind: 'erased' }).then(() => s.toolCalls.endWindowPass({ orgId: O, ended: [{ key: k, runId: `gone-${k.digest}` }] }));

eachLeg('the window\'s row: words and the rest of the writes', (leg, it) => {
  it('REV: a row deleted and inserted again never shows an old reader its `rev` (the old reader\'s write misses)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, stamp: a, prior: undefined });
    const old = await row(s, k);
    await win(s, k);
    await took(s, wcall('r1', e, 't2'), k);
    const now = await row(s, k);
    expect(now.rev).not.toBe(old.rev);
    expect((await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't3'), key: k, owner: ANN, holdId: 'h3', claimTtlMs: 60_000, over: { rev: old.rev, takeover: true, attempts: 1 } })).outcome).toBe('lost');
  }));

  it('THE RUN\'S OWN FENCE: a pass whose run was re-entered (`attempt_epoch` moved) writes nothing on a decision, a consume or a take', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const stale = wcall('r1', e + 1, 't1');
    expect(await s.toolCalls.decideWindow({ orgId: O, call: stale, key: k, owner: ANN, seen: null, record: { state: 'denied', result: 'x' } })).toEqual({ outcome: 'stale' });
    expect(await s.toolCalls.takeWindow({ orgId: O, call: stale, key: k, owner: ANN, holdId: 'h', claimTtlMs: 1000 })).toEqual({ outcome: 'stale' });
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: stale, key: k })).toEqual({ outcome: 'stale' });
    expect(await countRows(s, 'call_claims', { org_id: O })).toBe(0);
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(0);
  }));

  it('W2r the taint nudge: THE ROW first, then the mark; won → `reflected`; given before → the next branch or nothing, the mark kept', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xthr('th1');
    const reflected = { state: 'reflected' as const, result: { __gnl_reflected: true }, argsHash: k.digest, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'r1', toolCallId: 't1' }] };
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, seen: null, record: reflected, nudge: { kind: 'taint_nudge' } })).toMatchObject({ outcome: 'written', nudge: 'won', state: 'reflected' });
    expect(await s.toolCalls.readMark({ orgId: O, kind: 'taint_nudge', scopeId: 'r1', toolName: 'charge', digest: k.digest })).toMatchObject({ toolCallId: 't1' });
    const k2 = xthr('th2');
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, seen: null, record: reflected, nudge: { kind: 'taint_nudge' } })).toEqual({ outcome: 'nudge-lost' });
    // Same run, tool and arguments again: the nudge was given; no next branch named → nothing on THE ROW.
    const k3 = xthr('th3');
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't3'), key: k3, owner: ANN, seen: null, record: reflected, nudge: { kind: 'taint_nudge' } })).toEqual({ outcome: 'nudge-lost' });
    expect(await s.toolCalls.readWindow({ orgId: O, key: k3 })).toBeUndefined();
    const denied = { state: 'denied' as const, result: { __denied: true, reason: 'blocked' } };
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't4'), key: k3, owner: ANN, seen: null, record: reflected, nudge: { kind: 'taint_nudge', lost: denied } })).toMatchObject({ outcome: 'written', nudge: 'lost', state: 'denied' });
  }));

  it('W6′ `recover()` "not done": THE ROW untouched, read shared; GONE: the side rows written all the same', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    await took(s, wcall('r1', e, 't1'), k);
    const before = await row(s, k);
    const side: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };
    expect(await s.toolCalls.windowSidesNotRun({ orgId: O, runId: 'r1', key: k, callId: 'c-r1-t1', sides: [side], notAgain: true })).toEqual({ outcome: 'written', present: true });
    expect((await row(s, k)).rev).toBe(before.rev);
    expect(await s.toolCalls.windowSidesNotRun({ orgId: O, runId: 'r1', key: xreq('r1', hash(2)), callId: 'c-r1-t1', sides: [side], notAgain: true })).toEqual({ outcome: 'written', present: false });
  }));

  it('T-OUT: a holder whose run is gone renews by OSF; its late report is KEPT unfenced (no person column, `call_id` NULL) and NOT kept when its run is fenced', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const eb = await admitRun(s, O, 'r2');
    const k = xthr('th1');
    const k2 = xthr('th2');
    const a = await took(s, wcall('r1', e, 't1'), k);
    const a2 = await took(s, wcall('r1', e, 't2'), k2);
    await dropRun(s, O, 'r1');
    const n = await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: a });
    expect(n).toMatchObject({ outcome: 'renewed', outOfRun: true });
    // Another run answers both rows; then r1's bodies succeed late.
    for (const kk of [k, k2]) {
      const r = await row(s, kk);
      await ageWindow(s, O, 'charge', 120_000);
      const t = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r2', eb, `b-${kk.scopeId}`), key: kk, owner: ANN, holdId: `hb-${kk.scopeId}`, claimTtlMs: 60_000, over: { rev: (await row(s, kk)).rev, takeover: true, attempts: 1 } });
      if (t.outcome !== 'taken') throw new Error(show([t, r.rev]));
      await s.toolCalls.endWindow({ orgId: O, call: wcall('r2', eb, `b-${kk.scopeId}`), key: kk, owner: ANN, stamp: t.stamp, ending: { state: 'succeeded', result: 'B', argsHash: kk.digest } });
    }
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 'A', argsHash: k.digest } })).toMatchObject({ outcome: 'late' });
    expect(await s.toolCalls.readWindowLateReports({ orgId: O, key: k })).toEqual([expect.objectContaining({ result: 'A', callId: null, runId: null, subjectId: null, writerSubjectId: null })]);
    await s.owners.writeTombstone({ orgId: O, runId: 'r1', kind: 'erased' });
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, stamp: a2, ending: { state: 'succeeded', result: 'A', argsHash: k2.digest } })).toEqual({ outcome: 'late', reportId: null, counted: false });
    expect(await s.toolCalls.readWindowLateReports({ orgId: O, key: k2 })).toEqual([]);
  }));

  it('W20 the background retry: a success retried after a commit whose acknowledgement was lost keeps a late report `same_as_settled`; a retried failure writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    const ok = { state: 'succeeded' as const, result: { v: 1 }, argsHash: k.digest };
    expect((await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: ok })).outcome).toBe('written');
    const rev = (await row(s, k)).rev;
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: ok })).toMatchObject({ outcome: 'late' });
    expect((await row(s, k)).rev).toBe(rev);
    expect((await s.toolCalls.readWindowLateReports({ orgId: O, key: k }))[0]).toMatchObject({ sameAsSettled: true });
    const k2 = xreq('r1', hash(2));
    const b = await took(s, wcall('r1', e, 't2'), k2);
    const fail = { state: 'failed' as const, error: 'x', attempts: 1, sideEffect: true };
    expect((await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, stamp: b, ending: fail })).outcome).toBe('written');
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, stamp: b, ending: fail })).toEqual({ outcome: 'lost' });
    expect(await s.toolCalls.readWindowLateReports({ orgId: O, key: k2 })).toEqual([]);
  }));

  it('CHANGELOG B52: the engine\'s dead mark landing between the attempt\'s read of its stamp and its write does not make it lose (OSF is one statement)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 't1'), k);
    await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(await row(s, k)) });
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 1, argsHash: k.digest } })).toMatchObject({ outcome: 'written' });
    expect((await row(s, k)).state).toBe('succeeded');
  }));

  it('`windowed_call` is the mode of the row\'s call: a windowed call\'s in-flight `dup` row and its success under a window key are `true`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    const side = { kind: 'dup' as const, scopeKind: 'request' as const, scopeId: 'r1', toolName: 'charge', digest: hash(7) };
    const holder = { callId: a.callId, claimEpoch: a.claimEpoch, holdId: a.holdId, attempt: a.attempts };
    expect(await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder, claimTtlMs: 60_000, side, toolCallId: 't1', windowed: true })).toEqual({ outcome: 'claimed' });
    expect((await s.toolCalls.readSide({ orgId: O, ...side }))!.windowedCall).toBe(true);
    const out = await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 1, argsHash: k.digest }, sides: [{ ...side, ref: { runId: 'r1', toolCallId: 't1', key: `xreq:r1:args-charge-${hash(7)}` } }] });
    expect(out).toMatchObject({ outcome: 'written', sides: ['succeeded'] });
    expect(await s.toolCalls.readSide({ orgId: O, ...side })).toMatchObject({ state: 'succeeded', windowedCall: true, holderCallId: a.callId });
    expect(await runRow(s, O, 'r1')).toMatchObject({ next_ord: 1 });
  }));
});

eachLeg('the window\'s row: a consume over a row that is gone', (leg, it) => {
  it('W7 GONE: no append, the consumer keeps the answer it read and its mirror is that answer (`trackResolvedToolCallId` returns it, `dt:1087-1088, 1183`)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 'paid', argsHash: k.digest } });
    const read = await row(s, k);
    await win(s, k);
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, read })).toEqual({ outcome: 'gone', ord: 2 });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t2' })).toMatchObject({ state: 'succeeded', result: 'paid', resolvedCallIds: ['t1'], ord: 2 });
    expect(await s.toolCalls.readWindow({ orgId: O, key: k })).toBeUndefined();
  }));
});

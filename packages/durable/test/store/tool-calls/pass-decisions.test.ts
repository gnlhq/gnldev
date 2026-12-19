// The call-mode ops S2.2 needs that the store lacked (ruling of 4 Dec 2026, "the three S2.2 questions"), on every store:
// a decision with no claim (`decideCall`), the engine's "concluded dead" mark (`concludeDead`), a failed attempt marked
// "did not run" (`markNotRun`), and THE SEAT'S HOLDERS: a pass that ends before its claim gives back only its own hold
// (`releasePass`); the seat goes back when no pass holds it, the ceiling is never exceeded.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import { admitRun, claimed, eachLeg, facts, rowOf, setRunState } from './fixture.js';

const O = 'org-a';
const totals = async (s: Store, root = 'r1') => rowOf(s, 'request_totals', { org_id: O, request_root_id: root }, { seats: 'int', succeeded_tool_calls: 'int' });
const call = async (s: Store, callId: string) => s.toolCalls.readCall({ orgId: O, callId });

eachLeg('tool calls: a decision with no claim', (leg, it) => {
  // 0.18: durable-tool.ts `decide` (a policy's `denied`, the duplicate guard's skip, the loop gate's reflect):
  // run-limits-reflect.test.ts (the nudge replays as the call's own record), policy-deny tests.
  it('the call\'s first write: `denied` with its output, `ord`, its own lists; a second decision over it is busy; over the row as read it lands', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const out = await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), state: 'denied', result: { __denied: true, reason: 'Denied by policy.' } });
    expect(out).toEqual({ outcome: 'decided', ord: 1 });
    expect(await call(s, 'c-r1-t1')).toMatchObject({ state: 'denied', result: { __denied: true, reason: 'Denied by policy.' }, ord: 1, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'r1', toolCallId: 't1' }] });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { next_ord: 'int', tool_calls: 'int' })).toEqual({ next_ord: 1, tool_calls: 1 });
    const again = await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), state: 'reflected', result: { r: 1 } });
    expect(again).toMatchObject({ outcome: 'busy', row: { state: 'denied' } });
    // A `reflected` over a failed row as read (the loop gate over an earlier attempt): it lands, `ord` kept.
    const h = await claimed(s, O, 'r1', e, facts('r1', 't2'));
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'failed', error: 'x', sideEffect: false } });
    const f = (await call(s, h.callId))!;
    expect(await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), state: 'reflected', result: { nudge: 1 }, over: { state: f.state, claimEpoch: f.claimEpoch } })).toEqual({ outcome: 'decided', ord: f.ord });
    expect(await call(s, h.callId)).toMatchObject({ state: 'reflected', result: { nudge: 1 } });
  }));

  it('a held seat of a dead pass goes back with the decision; a stale entry, a gone run and a final ending write nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 3, passToken: 'dead' })).toEqual({ outcome: 'taken' });
    expect(await totals(s)).toMatchObject({ seats: 1 });
    expect(await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), state: 'reflected', result: { r: 1 } })).toEqual({ outcome: 'decided', ord: 1 });
    expect(await call(s, 'c-r1-t1')).toMatchObject({ state: 'reflected', seatState: 'none', seatHolders: null });
    expect(await totals(s)).toMatchObject({ seats: 0, succeeded_tool_calls: 0 });
    expect(await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e + 1, call: facts('r1', 't9'), state: 'denied', result: 1 })).toEqual({ outcome: 'stale' });
    expect(await s.toolCalls.decideCall({ orgId: O, runId: 'gone', attemptEpoch: 1, call: facts('gone', 't9'), state: 'denied', result: 1 })).toEqual({ outcome: 'no-run' });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.toolCalls.decideCall({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't9'), state: 'denied', result: 1 })).toEqual({ outcome: 'ended' });
    expect(await call(s, 'c-r1-t9')).toBeUndefined();
  }));
});

eachLeg('tool calls: the concluded-dead and did-not-run marks', (leg, it) => {
  // 0.18: durable-tool.ts `concludeDead` (a-crashed-call-at-its-ceiling-waits-for-its-outcome.test.ts) and `plainFailure`
  // (a-recover-says-not-done-is-a-plain-failure.test.ts): one compare-and-set each over the record judged.
  it('`concluded_dead_at` lands once over the claim as read, never over another claim; the holder\'s renewal clears it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    const renewedAt = (await call(s, h.callId))!.renewedAt;
    expect(await s.toolCalls.concludeDead({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch + 1, holdId: h.holdId, renewedAt } })).toBe('unchanged');
    expect(await s.toolCalls.concludeDead({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch, holdId: 'other', renewedAt } })).toBe('unchanged');
    expect(await s.toolCalls.concludeDead({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch, holdId: h.holdId, renewedAt } })).toBe('marked');
    expect(await s.toolCalls.concludeDead({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch, holdId: h.holdId, renewedAt } })).toBe('unchanged');
    expect((await call(s, h.callId))!.concludedDead).toBe(true);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h })).toEqual({ outcome: 'renewed' });
    expect((await call(s, h.callId))!.concludedDead).toBe(false);
  }));

  it('a claim read as aged, then the holder\'s renewal, then the mark with the stamp read: unchanged, the live claim is not marked', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    const read = (await call(s, h.callId))!;
    expect(read.concludedDead).toBe(false);
    // Let the store's clock move past the stamp read, then the holder renews: same epoch, same hold, a newer stamp.
    await new Promise((r) => setTimeout(r, 1100));
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h })).toEqual({ outcome: 'renewed' });
    expect((await call(s, h.callId))!.renewedAt).not.toEqual(read.renewedAt);
    expect(await s.toolCalls.concludeDead({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch, holdId: h.holdId, renewedAt: read.renewedAt } })).toBe('unchanged');
    expect(await call(s, h.callId)).toMatchObject({ state: 'running', concludedDead: false });
  }));

  it('`did_not_run` lands on the failed row as read, once; a running row or another epoch is not marked', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    expect(await s.toolCalls.markNotRun({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch } })).toBe('unchanged');
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'failed', error: 'boom' } });
    expect(await s.toolCalls.markNotRun({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch + 1 } })).toBe('unchanged');
    expect(await s.toolCalls.markNotRun({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch } })).toBe('marked');
    expect(await s.toolCalls.markNotRun({ orgId: O, callId: h.callId, seen: { claimEpoch: h.claimEpoch } })).toBe('unchanged');
    expect(await call(s, h.callId)).toMatchObject({ state: 'failed', didNotRun: true });
  }));
});

eachLeg('tool calls: the seat\'s holders', (leg, it) => {
  // 0.18: limits.ts `releaseToolSeat` in durableTool's `finally` (a call that never ran gives its seat back);
  // a-slots-and-seats.test.ts (the ceiling holds under parallel calls).
  const seat = (s: Store, e: number, id: string, token: string, max = 3) => s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', id), maxToolCalls: max, passToken: token });
  const release = (s: Store, id: string, token: string) => s.toolCalls.releasePass({ orgId: O, runId: 'r1', callId: `c-r1-${id}`, passToken: token });

  it('two passes of one call: each registers; the first release keeps the seat, the last frees it; an unknown token frees nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await seat(s, e, 't1', 'pa')).toEqual({ outcome: 'taken' });
    expect(await seat(s, e, 't1', 'pb')).toEqual({ outcome: 'kept' });
    expect((await call(s, 'c-r1-t1'))!.seatHolders).toEqual(['pa', 'pb']);
    expect(await totals(s)).toMatchObject({ seats: 1 });
    expect(await release(s, 't1', 'nobody')).toBe('none');
    expect(await release(s, 't1', 'pa')).toBe('kept');
    expect(await call(s, 'c-r1-t1')).toMatchObject({ seatState: 'held', seatHolders: ['pb'] });
    expect(await totals(s)).toMatchObject({ seats: 1 });
    expect(await release(s, 't1', 'pb')).toBe('freed');
    expect(await call(s, 'c-r1-t1')).toMatchObject({ seatState: 'none', seatHolders: null });
    expect(await totals(s)).toMatchObject({ seats: 0 });
    expect(await release(s, 't1', 'pb')).toBe('none');
    // A seat with no registered holder (taken with no token) is never freed by a release.
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), maxToolCalls: 3 })).toEqual({ outcome: 'taken' });
    expect(await seat(s, e, 't2', 'pc')).toEqual({ outcome: 'kept' });
    expect(await release(s, 't2', 'pc')).toBe('none');
    expect(await totals(s)).toMatchObject({ seats: 1 });
  }));

  it('one pass releases while the other runs: the seat stays held; the runner\'s success counts it once', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await seat(s, e, 't1', 'pa')).toEqual({ outcome: 'taken' });
    expect(await seat(s, e, 't1', 'pb')).toEqual({ outcome: 'kept' });
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'), 60_000, 'pb');
    expect(await release(s, 't1', 'pa')).toBe('kept');
    expect(await call(s, h.callId)).toMatchObject({ seatState: 'held', state: 'running' });
    expect(await totals(s)).toMatchObject({ seats: 1, succeeded_tool_calls: 0 });
    expect((await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: 1 } })).outcome).toBe('written');
    expect(await totals(s)).toMatchObject({ seats: 0, succeeded_tool_calls: 1 });
    expect(await call(s, h.callId)).toMatchObject({ seatState: 'counted', seatHolders: null });
  }));

  it('a claim given back by one pass while another still holds the seat: the seat stays for the other; its release frees it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await seat(s, e, 't1', 'pa');
    await seat(s, e, 't1', 'pb');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'), 60_000, 'pa');
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h })).toEqual({ outcome: 'given-back' });
    expect(await call(s, h.callId)).toMatchObject({ state: 'given_back', seatState: 'held', seatHolders: ['pb'] });
    expect(await totals(s)).toMatchObject({ seats: 1 });
    expect(await release(s, 't1', 'pb')).toBe('freed');
    expect(await totals(s)).toMatchObject({ seats: 0 });
  }));

  it('concurrently: 8 passes of one call take and release while a ninth keeps its hold — one seat at most, kept by the ninth', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await seat(s, e, 't1', 'keeper');
    await Promise.all(Array.from({ length: 8 }, async (_, n) => {
      const got = await seat(s, e, 't1', `p${n}`);
      expect(got.outcome).toBe('kept');
      expect(await release(s, 't1', `p${n}`)).toBe('kept');
    }));
    expect(await totals(s)).toMatchObject({ seats: 1 });
    expect(await call(s, 'c-r1-t1')).toMatchObject({ seatState: 'held', seatHolders: ['keeper'] });
    expect(await release(s, 't1', 'keeper')).toBe('freed');
    expect(await totals(s)).toMatchObject({ seats: 0 });
  }));

  it('N = 10 calls in parallel under maxToolCalls = 3: exactly 3 seats; freed seats are taken again, never past 3', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const round = async (tag: string) => Promise.all(Array.from({ length: 10 }, (_, n) => seat(s, e, `${tag}${n}`, `${tag}-p${n}`)));
    const first = await round('a');
    const won = first.map((x, n) => (x.outcome === 'taken' ? n : -1)).filter((n) => n >= 0);
    expect(won).toHaveLength(3);
    expect(await totals(s)).toMatchObject({ seats: 3 });
    // Every winner ends before its claim: its seat goes back.
    for (const n of won) expect(await release(s, `a${n}`, `a-p${n}`)).toBe('freed');
    expect(await totals(s)).toMatchObject({ seats: 0 });
    const second = await round('b');
    expect(second.filter((x) => x.outcome === 'taken')).toHaveLength(3);
    expect(await totals(s)).toMatchObject({ seats: 3 });
  }));
});

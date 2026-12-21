// The tool-calls domain's call-mode paths on every store (plan A4a): the seat, the slot, the claim, the renewal, the
// ending (its fact, its MISS, its late report, its count), the holder's half, the give-back. Every row is seeded
// through the store's own operations. Each case names the 0.18 test whose outcome it asserts.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import { admitRun, ageClaim, ageSlot, claimed, countRows, eachLeg, facts, markConcludedDead, markDeclaredNotDone, rowOf, setRunState } from './fixture.js';

const O = 'org-a';
const totals = async (s: Store, root: string) => rowOf(s, 'request_totals', { org_id: O, request_root_id: root }, { seats: 'int', succeeded_tool_calls: 'int', slot_version: 'int' });
const call = async (s: Store, callId: string) => s.toolCalls.readCall({ orgId: O, callId });

eachLeg('tool calls: the seat', (leg, it) => {
  // 0.18: a-slots-and-seats.test.ts, a-seat-under-load.test.ts ("limit 50: exactly 50 run"), max-tool-calls-attempts.test.ts.
  it('a seat under maxToolCalls: taken while finished + held is within the limit, refused past it with nothing written', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const take = (id: string) => s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', id), maxToolCalls: 2 });
    expect(await take('t1')).toEqual({ outcome: 'taken' });
    expect(await take('t2')).toEqual({ outcome: 'taken' });
    expect(await take('t3')).toEqual({ outcome: 'refused' });
    // Over the cap the transaction rolled back: no row of t3, the seats as they were.
    expect(await call(s, 'c-r1-t3')).toBeUndefined();
    expect(await totals(s, 'r1')).toMatchObject({ seats: 2, succeeded_tool_calls: 0 });
    // The seat's row is no record: `running`, no holder, no `ord`, `dedupe = 'call'` and today's `argsHash`.
    expect(await call(s, 'c-r1-t1')).toMatchObject({ state: 'running', holdId: null, ord: null, seatState: 'held', dedupe: 'call', argsHash: '0000000000000007', claimEpoch: 0 });
    // A call found `held` takes nothing (Z1).
    expect(await take('t1')).toEqual({ outcome: 'kept' });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 2 });
  }));

  it('a seat: a newer entry of the run is stale, a final ending refuses, a gone request refuses, a placeholder root is inserted', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e + 1, call: facts('r1', 't1'), maxToolCalls: 5 })).toEqual({ outcome: 'stale' });
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'nope', attemptEpoch: 1, call: facts('nope', 't1'), maxToolCalls: 5 })).toEqual({ outcome: 'no-run' });
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1', { requestRootId: 'gone' }), maxToolCalls: 5 })).toEqual({ outcome: 'no-request' });
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(0);
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1', { requestRootId: 'helper-root' }), maxToolCalls: 5, placeholderRoot: true })).toEqual({ outcome: 'taken' });
    expect(await totals(s, 'helper-root')).toMatchObject({ seats: 1 });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), maxToolCalls: 5 })).toEqual({ outcome: 'ended' });
    expect(await call(s, 'c-r1-t2')).toBeUndefined();
  }));
});

eachLeg('tool calls: the slot', (leg, it) => {
  // 0.18: a-slots-and-seats.test.ts, concurrency.test.ts (maxConcurrency).
  it('a slot under maxConcurrency: taken below the cap, full at it; an expired slot does not count; a re-take replaces its own row; 0 refuses', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const take = (id: string) => s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: id, requestRootId: 'r1', maxConcurrency: 2, claimTtlMs: 60_000 });
    expect(await take('a')).toEqual({ outcome: 'taken' });
    expect(await take('b')).toEqual({ outcome: 'taken' });
    expect(await take('c')).toEqual({ outcome: 'full' });
    expect(await take('a')).toEqual({ outcome: 'taken' });
    expect(await countRows(s, 'request_slots', { org_id: O, request_root_id: 'r1' })).toBe(2);
    await ageSlot(s, O, 'r1', 'b', 120_000);
    expect(await take('c')).toEqual({ outcome: 'taken' });
    expect(await countRows(s, 'request_slots', { org_id: O, request_root_id: 'r1', holder_call_id: 'b' })).toBe(0);
    await expect(s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'd', requestRootId: 'r1', maxConcurrency: 0, claimTtlMs: 1 })).rejects.toThrow(/is 0/);
    expect(await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'd', requestRootId: 'gone', maxConcurrency: 2, claimTtlMs: 1 })).toEqual({ outcome: 'no-request' });
  }));
});

eachLeg('tool calls: the claim', (leg, it) => {
  // 0.18: a-claimers-own-record-is-read-fresh-at-its-claim.test.ts, crash-loop-retry-limit.test.ts (the counter survives a takeover),
  // a-released-claim-meets-every-first-call-gate.test.ts (a given-back claim is no record), a-calls-final-record-carries-its-attempts.test.ts.
  it('the first claim inserts the call\'s row with its `ord` (the run\'s next), `dedupe = call`, attempt 1; a second take is busy', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    expect(h).toMatchObject({ claimEpoch: 1, attempt: 1 });
    expect(await call(s, h.callId)).toMatchObject({ state: 'running', ord: 1, dedupe: 'call', argsHash: '0000000000000007', attempt: 1, holdId: h.holdId, liveByAge: true, resolvedBy: null, resolvedCallIds: null });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { next_ord: 'int', tool_calls: 'int' })).toEqual({ next_ord: 1, tool_calls: 1 });
    const again = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'h2' });
    expect(again).toMatchObject({ outcome: 'busy', row: { holdId: h.holdId } });
    const h2 = await claimed(s, O, 'r1', e, facts('r1', 't2'));
    expect((await call(s, h2.callId))!.ord).toBe(2);
  }));

  it('a seat\'s row gets its `ord` at the claim, not at the seat; the seat is kept by the claim', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { next_ord: 'int' })).toEqual({ next_ord: 0 });
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    expect(await call(s, h.callId)).toMatchObject({ ord: 1, seatState: 'held', claimEpoch: 1, attempt: 1 });
  }));

  it('a takeover over the row as read: a failed attempt\'s counter goes on, its `ord` is kept; over another row it is busy', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'failed', error: 'boom', sideEffect: false } });
    const seen = (await call(s, h.callId))!;
    expect(seen).toMatchObject({ state: 'failed', error: 'boom', ord: 1 });
    expect(await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'x', over: { state: 'failed', claimEpoch: 0 } })).toMatchObject({ outcome: 'busy' });
    const t = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'h-2', over: { state: seen.state, claimEpoch: seen.claimEpoch } });
    expect(t).toMatchObject({ outcome: 'taken', ord: 1, holder: { claimEpoch: 2, attempt: 2 } });
    expect(await call(s, h.callId)).toMatchObject({ state: 'running', error: undefined, holdId: 'h-2', ord: 1 });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { next_ord: 'int', tool_calls: 'int' })).toEqual({ next_ord: 1, tool_calls: 1 });
  }));

  it('a run with a final ending: no claim; the call `canceled`, its seat given back, its slot deleted (Z4, Z1)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 });
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'c-r1-t1', requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'h' })).toEqual({ outcome: 'ended' });
    expect(await call(s, 'c-r1-t1')).toMatchObject({ state: 'canceled', seatState: 'none', holdId: null });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0 });
    expect(await countRows(s, 'request_slots', { org_id: O })).toBe(0);
    expect(await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't9'), claimTtlMs: 1000, holdId: 'h' })).toEqual({ outcome: 'ended' });
    expect(await call(s, 'c-r1-t9')).toBeUndefined();
  }));
});

eachLeg('tool calls: the renewal and THE OWN-STAMP COMPARE', (leg, it) => {
  // 0.18: a-renewal-with-another-stamp-leaves-the-engines-mark.test.ts (own stamp + mark: the renewal lands and removes it; a
  // foreign stamp: neither), a-holder-cut-off-from-the-store-keeps-its-call-when-it-renews.test.ts, attempt.ts `whyNotOwn`.
  it('the holder\'s renewal lands over its own claim and over the engine\'s mark (clearing it); after a takeover or a person\'s "it did not run" it is lost', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'), 1000);
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: h.callId, requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 1000 });
    await markConcludedDead(s, O, h.callId);
    expect((await call(s, h.callId))!.concludedDead).toBe(true);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h, slotRequestRootId: 'r1' })).toEqual({ outcome: 'renewed' });
    expect((await call(s, h.callId))!.concludedDead).toBe(false);
    // A slot gone after a long pause is inserted again by the renewal, without the cap (W12, PG10).
    await ageSlot(s, O, 'r1', h.callId, 120_000);
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'other', requestRootId: 'r1', maxConcurrency: 1, claimTtlMs: 60_000 });
    expect(await countRows(s, 'request_slots', { org_id: O, holder_call_id: h.callId })).toBe(0);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h, slotRequestRootId: 'r1' })).toEqual({ outcome: 'renewed' });
    expect(await countRows(s, 'request_slots', { org_id: O, request_root_id: 'r1' })).toBe(2);
    // A stale claim taken over: the old holder's renewal is lost and leaves the new holder's row as it is.
    await ageClaim(s, O, h.callId, 10_000);
    const seen = (await call(s, h.callId))!;
    expect(seen.liveByAge).toBe(false);
    const t = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'h-new', over: { state: seen.state, claimEpoch: seen.claimEpoch } });
    expect(t.outcome).toBe('taken');
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h })).toEqual({ outcome: 'lost' });
    expect((await call(s, h.callId))!.holdId).toBe('h-new');
    // A person's "it did not run": the holder is no longer its own.
    const h2 = (t as { holder: typeof h }).holder;
    await markDeclaredNotDone(s, O, h2.callId);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h2 })).toEqual({ outcome: 'lost' });
  }));
});

eachLeg('tool calls: the ending', (leg, it) => {
  // 0.18: limits-concurrency.test.ts (only succeeded ones counted, none lost), max-tool-calls-attempts.test.ts (a side-effect
  // failure counts, a read-only one does not), a-a-record-lists-every-call-it-answered.test.ts (the call's own `[C1]`).
  it('a success: state, result, its own lists; the seat `held → counted` (seats − 1, succeeded + 1); the slot deleted', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 });
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'c-r1-t1', requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 });
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: { ok: 1, list: [1, 2] } } })).toEqual({ outcome: 'written', counted: true });
    expect(await call(s, h.callId)).toMatchObject({ state: 'succeeded', result: { ok: 1, list: [1, 2] }, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'r1', toolCallId: 't1' }], seatState: 'counted' });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0, succeeded_tool_calls: 1 });
    expect(await countRows(s, 'request_slots', { org_id: O })).toBe(0);
    // The fact is written once: the same holder again is a MISS over an answer (a late report).
    expect((await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: { ok: 1, list: [1, 2] } } })).outcome).toBe('late');
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0, succeeded_tool_calls: 1 });
  }));

  it('a failure: a side-effect tool\'s counts (`held → counted`), a read-only one\'s gives the seat back (`held → none`); a denial writes its result', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    for (const [id, side] of [['se', true], ['ro', false]] as const) {
      await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', id, { sideEffect: side }), maxToolCalls: 5 });
      const h = await claimed(s, O, 'r1', e, facts('r1', id, { sideEffect: side }));
      expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'failed', error: `${id} failed` } })).toEqual({ outcome: 'written', counted: side });
    }
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0, succeeded_tool_calls: 1 });
    expect(await call(s, 'c-r1-ro')).toMatchObject({ state: 'failed', error: 'ro failed', seatState: 'none', resolvedCallIds: null });
    const h = await claimed(s, O, 'r1', e, facts('r1', 'dn'));
    const denied = { __denied: true, reason: 'Denied by policy.' };
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'denied', result: denied } });
    expect(await call(s, h.callId)).toMatchObject({ state: 'denied', result: denied, resolvedCallIds: ['dn'] });
  }));

  // 0.18: a-call-whose-attempts-never-reported-waits-for-its-outcome.test.ts ("a second late report after the call is settled is kept
  // as evidence, not written over the result"; "a live claim is never written over by a late report"; "when that attempt is gone
  // too, the call settles from it"), a-failure-is-written-only-over-its-own-claim.test.ts, a-an-attempt-that-lost-its-call-writes-and-starts-nothing.test.ts.
  it('THE MISS: a lost success over an answer or a live claim is a late report (and THE COUNT); over a dead claim it is written; a lost failure writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 });
    const a = await claimed(s, O, 'r1', e, facts('r1', 't1'), 1000);
    await ageClaim(s, O, a.callId, 10_000);
    const seen = (await call(s, a.callId))!;
    const b = (await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 60_000, holdId: 'h-b', over: { state: seen.state, claimEpoch: seen.claimEpoch } }) as { holder: typeof a }).holder;
    // B is live: A's late failure (read-only) writes nothing; A's success is a late report and counts the call once.
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: a, ending: { state: 'failed', error: 'x', sideEffect: false } })).toEqual({ outcome: 'lost' });
    const late = await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: a, ending: { state: 'succeeded', result: 'A' } });
    expect(late).toMatchObject({ outcome: 'late', counted: true });
    expect(await call(s, a.callId)).toMatchObject({ state: 'running', holdId: 'h-b', seatState: 'counted' });
    expect(await s.toolCalls.readLateReports({ orgId: O, callId: a.callId })).toMatchObject([{ attempt: 1, outcome: 'succeeded', result: 'A', sameAsSettled: null }]);
    // B then succeeds: its fact lands, finds the seat counted and counts nothing more (both orders give one count, PF3).
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: b, ending: { state: 'succeeded', result: 'B' } })).toEqual({ outcome: 'written', counted: false });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0, succeeded_tool_calls: 1 });
    // Another late success over the settled call: kept beside it, its sameness with the result recorded.
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: a, ending: { state: 'succeeded', result: 'B' } });
    expect((await s.toolCalls.readLateReports({ orgId: O, callId: a.callId })).map((r) => r.sameAsSettled)).toEqual([null, true]);
    // A dead claim (not live, not an answer): the lost success is written over it, signed by the row as read.
    const c1 = await claimed(s, O, 'r1', e, facts('r1', 't2'), 1000);
    await ageClaim(s, O, c1.callId, 10_000);
    const s2 = (await call(s, c1.callId))!;
    const c2 = (await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), claimTtlMs: 1000, holdId: 'h-c2', over: { state: s2.state, claimEpoch: s2.claimEpoch } }) as { holder: typeof a }).holder;
    await ageClaim(s, O, c2.callId, 10_000);
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: c1, ending: { state: 'succeeded', result: 'C1' } })).toMatchObject({ outcome: 'written-over' });
    expect(await call(s, c1.callId)).toMatchObject({ state: 'succeeded', result: 'C1' });
    // The pass that took it over then finds an answer: a late report, not a write over it.
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: c2, ending: { state: 'succeeded', result: 'C2' } })).toMatchObject({ outcome: 'late' });
    expect((await call(s, c1.callId))!.result).toBe('C1');
  }));

  it('THE COUNT in the other order: the newer pass\'s uncounted failure first (`held → none`), then the late success (`none → counted`): one count', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 });
    const a = await claimed(s, O, 'r1', e, facts('r1', 't1'), 1000);
    await ageClaim(s, O, a.callId, 10_000);
    const seen = (await call(s, a.callId))!;
    const b = (await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 60_000, holdId: 'h-b', over: { state: seen.state, claimEpoch: seen.claimEpoch } }) as { holder: typeof a }).holder;
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: b, ending: { state: 'failed', error: 'nope', sideEffect: false } })).toEqual({ outcome: 'written', counted: false });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0, succeeded_tool_calls: 0 });
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: a, ending: { state: 'succeeded', result: 'A' } })).toMatchObject({ outcome: 'written-over', counted: true });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0, succeeded_tool_calls: 1 });
  }));

  it('a run whose row is gone: the fact writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'no-such-run', holder: h, ending: { state: 'succeeded', result: 1 } })).toEqual({ outcome: 'no-run' });
    expect((await call(s, h.callId))!.state).toBe('running');
  }));
});

eachLeg('tool calls: the holder\'s half and the run\'s events', (leg, it) => {
  // 0.18: a-caller-attached-early-is-told-this-execution.test.ts (one event per seq, the loser stops), detached.ts:1015-1026 (lease revoked).
  it('append a run event: first wins on `(run, seq)`; `v` is the format\'s version; the loser is told `lost`', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect(await s.toolCalls.appendRunEvent({ orgId: O, runId: 'r1', seq: 1, event: { kind: 'step', data: { a: 1 }, step: 0 } })).toBe('appended');
    expect(await s.toolCalls.appendRunEvent({ orgId: O, runId: 'r1', seq: 1, event: { kind: 'other' } })).toBe('lost');
    expect(await rowOf(s, 'run_events', { org_id: O, run_id: 'r1' }, { v: 'int' })).toEqual({ v: 1 });
    expect(await countRows(s, 'run_events', { org_id: O, run_id: 'r1' })).toBe(1);
  }));

  it('the settled call\'s event and display counter are written once (NR3), only by the run\'s current entry; a taken seq writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: 1 } });
    const ev = { kind: 'tool-result', data: { toolCallId: 't1' } };
    expect(await s.toolCalls.recordSettledEvent({ orgId: O, runId: 'r1', attemptEpoch: e + 1, callId: h.callId, seq: 1, event: ev })).toEqual({ outcome: 'stale' });
    await s.toolCalls.appendRunEvent({ orgId: O, runId: 'r1', seq: 1, event: { kind: 'step' } });
    expect(await s.toolCalls.recordSettledEvent({ orgId: O, runId: 'r1', attemptEpoch: e, callId: h.callId, seq: 1, event: ev })).toEqual({ outcome: 'lost' });
    expect((await call(s, h.callId))!.eventSeq).toBeNull();
    expect(await s.toolCalls.recordSettledEvent({ orgId: O, runId: 'r1', attemptEpoch: e, callId: h.callId, seq: 2, event: ev })).toEqual({ outcome: 'appended' });
    expect(await s.toolCalls.recordSettledEvent({ orgId: O, runId: 'r1', attemptEpoch: e, callId: h.callId, seq: 3, event: ev })).toEqual({ outcome: 'already' });
    expect((await call(s, h.callId))!.eventSeq).toBe(2);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { succeeded_tool_calls: 'int' })).toEqual({ succeeded_tool_calls: 1 });
    expect(await countRows(s, 'run_events', { org_id: O, run_id: 'r1' })).toBe(2);
  }));
});

eachLeg('tool calls: the give-back', (leg, it) => {
  // 0.18: _v/k3-claim-give-back.test.ts (CGB1: a give-back lands over the engine's mark), k3-give-back.test.ts,
  // a-released-claim-meets-every-first-call-gate.test.ts (a given-back claim is no record: the next claim is attempt 1).
  it('with no record before the claim: `given_back`, the seat and slot given back; the next claim is a first attempt; over the dead mark it lands', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 });
    await s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'c-r1-t1', requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 });
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    await markConcludedDead(s, O, h.callId);
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h })).toEqual({ outcome: 'given-back' });
    expect(await call(s, h.callId)).toMatchObject({ state: 'given_back', seatState: 'none' });
    expect(await totals(s, 'r1')).toMatchObject({ seats: 0 });
    expect(await countRows(s, 'request_slots', { org_id: O })).toBe(0);
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h })).toEqual({ outcome: 'lost' });
    const back = (await call(s, h.callId))!;
    const t = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'h2', over: { state: back.state, claimEpoch: back.claimEpoch } });
    expect(t).toMatchObject({ outcome: 'taken', ord: 1, holder: { attempt: 1, claimEpoch: 2 } });
  }));

  it('over a record that stood before the claim: that record is put back (a failed attempt, its counter and error)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await claimed(s, O, 'r1', e, facts('r1', 't1'));
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'failed', error: 'first', sideEffect: false } });
    const prior = (await call(s, h.callId))!;
    const h2 = (await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 1000, holdId: 'h2', over: { state: prior.state, claimEpoch: prior.claimEpoch } }) as { holder: typeof h }).holder;
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h2, prior })).toEqual({ outcome: 'given-back' });
    expect(await call(s, h.callId)).toMatchObject({ state: 'failed', error: 'first', attempt: 1 });
  }));
});

// The tool-calls domain's races on every store (plan A4 DONE "race", "ord"; §2.8 "Races"): N racers in parallel where
// a first-wins key or a counted row closes the race, and THE INTERLEAVING STEPPER at every statement of the shorter
// path where a lock does. SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import type { Holder } from '../../../src/store/tool-calls/types.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { admitRun, ageClaim, claimed, countRows, eachLeg, facts, hash, rowOf } from './fixture.js';

const O = 'org-a';

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

eachLeg('tool calls: races', (leg, it) => {
  // 0.18: a-seat-under-load.test.ts ("200 parallel calls, limit 50: exactly 50 run").
  it('200 parallel seats under a limit of 50: exactly 50 taken, `seats` = 50', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const out = await Promise.all(Array.from({ length: 200 }, (_, i) => s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', `t${i}`), maxToolCalls: 50 })));
    expect(out.filter((o) => o.outcome === 'taken')).toHaveLength(50);
    expect(out.filter((o) => o.outcome === 'refused')).toHaveLength(150);
    expect(await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int' })).toEqual({ seats: 50 });
    expect(await countRows(s, 'tool_calls', { org_id: O, seat_state: 'held' })).toBe(50);
  }), 120_000);

  // The ceiling under seats given back while others take: no seat lost, none counted twice, never above the limit.
  it('releases race takers at the ceiling: `seats` = the held rows, never above the limit; a re-take of a releasing call keeps its seat', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const take = (id: string, token: string) => s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', id), maxToolCalls: 10, passToken: token });
    for (let n = 0; n < 10; n++) expect(await take(`t${n}`, `p${n}`)).toEqual({ outcome: 'taken' });
    const releases = Array.from({ length: 6 }, (_, n) => s.toolCalls.releasePass({ orgId: O, runId: 'r1', callId: `c-r1-t${n}`, passToken: `p${n}` }));
    const takers = [...Array.from({ length: 20 }, (_, n) => take(`u${n}`, `q${n}`)), take('t5', 'r5')];
    const [rel, out] = await Promise.all([Promise.all(releases), Promise.all(takers)]);
    const t5 = out[20]!.outcome;
    expect(rel.slice(0, 5)).toEqual(['freed', 'freed', 'freed', 'freed', 'freed']);
    // t5: released before its re-take (freed, then taken again or refused at the ceiling) or after it (kept: the
    // re-take registered its token, so the release leaves the seat held).
    expect(['freed', 'kept']).toContain(rel[5]);
    expect(rel[5] === 'freed' ? ['taken', 'refused'] : ['kept']).toContain(t5);
    const newTaken = out.slice(0, 20).filter((o) => o.outcome === 'taken').length;
    expect(out.slice(0, 20).every((o) => o.outcome === 'taken' || o.outcome === 'refused')).toBe(true);
    const held = await countRows(s, 'tool_calls', { org_id: O, seat_state: 'held' });
    expect(await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int' })).toEqual({ seats: held });
    expect(held).toBeLessThanOrEqual(10);
    expect(held).toBe(10 - 5 - (rel[5] === 'freed' ? 1 : 0) + newTaken + (t5 === 'taken' ? 1 : 0));
  }), 120_000);

  // 0.18: k3-claims.test.ts, a-decision-never-overwrites-a-concurrent-execution.test.ts (one claim winner per key).
  it('20 racers take one call\'s claim: one winner, the others busy; one row, one `ord`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 60_000, holdId: `h${i}` })));
    expect(out.filter((o) => o.outcome === 'taken')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'busy')).toHaveLength(19);
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(1);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { next_ord: 'int', tool_calls: 'int' })).toEqual({ next_ord: 1, tool_calls: 1 });
  }), 120_000);

  // Plan A4 DONE: "`ord` taken at the claim take ..., one value per call under 16 parallel first writes of one run" (measurement 4.1 item 21).
  it('16 parallel first writes of one run: the `ord` values are 1..16, one per call; `next_ord` = 16', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const out = await Promise.all(Array.from({ length: 16 }, (_, i) => s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', `t${i}`), claimTtlMs: 60_000, holdId: `h${i}` })));
    const ords = out.map((o) => (o.outcome === 'taken' ? o.ord : -1)).sort((a, b) => a - b);
    expect(ords).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { next_ord: 'int', tool_calls: 'int' })).toEqual({ next_ord: 16, tool_calls: 16 });
  }), 120_000);

  // 0.18: a-slots-and-seats.test.ts, concurrency.test.ts.
  it('20 racers for slots under a cap of 5: exactly 5 taken', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: `c${i}`, requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 })));
    expect(out.filter((o) => o.outcome === 'taken')).toHaveLength(5);
    expect(await countRows(s, 'request_slots', { org_id: O, request_root_id: 'r1' })).toBe(5);
  }), 120_000);

  // Plan A4 DONE: "two executors appending one `seq` give one row and the loser stops".
  it('2 and 8 executors append one `seq`: one row, every other one told `lost`', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    for (const [seq, n] of [[1, 2], [2, 8]] as const) {
      const out = await Promise.all(Array.from({ length: n }, (_, i) => s.toolCalls.appendRunEvent({ orgId: O, runId: 'r1', seq, event: { kind: 'step', data: { by: i } } })));
      expect(out.filter((o) => o === 'appended')).toHaveLength(1);
      expect(out.filter((o) => o === 'lost')).toHaveLength(n - 1);
    }
    expect(await countRows(s, 'run_events', { org_id: O, run_id: 'r1' })).toBe(2);
  }));

  // 0.18: a-call-whose-attempts-never-reported-waits-for-its-outcome.test.ts (a live claim is never written over), crash-loop-retry-limit.test.ts.
  it('a holder\'s success against a takeover of its stale claim, stepped at every statement of the success: one holder writes, the other is late or busy, one count', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e = await admitRun(s, O, 'r1');
    const prepare = async (id: string): Promise<Holder> => {
      await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', id), maxToolCalls: 1000 });
      const h = await claimed(s, O, 'r1', e, facts('r1', id), 1000);
      await ageClaim(s, O, h.callId, 10_000);
      return h;
    };
    const scratch = await prepare('scratch');
    const N = await statementsOf(r, 'toolCalls.endCall', () => s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: scratch, ending: { state: 'succeeded', result: 'A' } }));
    expect(N).toBeGreaterThanOrEqual(4);
    for (let n = 1; n <= N; n++) {
      const id = `t${n}`;
      const a = await prepare(id);
      const out = await stepAt(r, 'toolCalls.endCall', n,
        () => s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: a, ending: { state: 'succeeded', result: 'A' } }),
        () => s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', id), claimTtlMs: 60_000, holdId: `b-${n}`, over: { state: 'running', claimEpoch: 1 } }));
      expect(out.reachedHold).toBe(true);
      if (out.first.status === 'rejected') throw out.first.reason;
      if (out.second.status === 'rejected') throw out.second.reason;
      const row = (await s.toolCalls.readCall({ orgId: O, callId: a.callId }))!;
      if (out.second.value.outcome === 'taken') {
        // The takeover won: A's success never wrote over B's live claim; it is a late report that counted the call.
        expect(out.first.value, `n=${n}`).toMatchObject({ outcome: 'late', counted: true });
        expect(row).toMatchObject({ state: 'running', holdId: `b-${n}`, seatState: 'counted' });
      } else {
        expect(out.first.value, `n=${n}`).toMatchObject({ outcome: 'written', counted: true });
        expect(row).toMatchObject({ state: 'succeeded', result: 'A', seatState: 'counted' });
      }
    }
    const t = await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int', succeeded_tool_calls: 'int' });
    expect(t).toEqual({ seats: 0, succeeded_tool_calls: N + 1 });
    await s.close();
  }, 300_000);

  // 0.18: taint-thread-propagation.test.ts ("first-wins ... does not overwrite the original thread provenance"); plan A4 DONE "raced under the stepper".
  it('two runs taint one thread, stepped at every statement of the first: the thread keeps one source, the one that committed first; both runs keep their own', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await admitRun(s, O, 'scratch-run', { threadId: 'th-scratch' });
    const N = await statementsOf(r, 'toolCalls.recordTaint', () => s.toolCalls.recordTaint({ orgId: O, runId: 'scratch-run', source: 'tool', toolCallId: 'x', toolName: 'fetch', threadId: 'th-scratch' }));
    expect(N).toBeGreaterThanOrEqual(4);
    for (let n = 1; n <= N; n++) {
      const th = `th-${n}`;
      await admitRun(s, O, `a-${n}`, { threadId: th });
      await admitRun(s, O, `b-${n}`, { threadId: th });
      const out = await stepAt(r, 'toolCalls.recordTaint', n,
        () => s.toolCalls.recordTaint({ orgId: O, runId: `a-${n}`, source: 'tool', toolCallId: 'ta', toolName: 'fetch', threadId: th }),
        () => s.toolCalls.recordTaint({ orgId: O, runId: `b-${n}`, source: 'processor', toolCallId: 'tb', toolName: 'scan', threadId: th }));
      expect(out.reachedHold).toBe(true);
      const [a, b] = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value; });
      expect([a!.thread, b!.thread].filter((x) => x === 'written'), `n=${n}`).toHaveLength(1);
      const kept = (await rowOf(s, 'threads', { org_id: O, thread_id: th }, { taint_tool_call_id: 'text' }))!.taint_tool_call_id;
      expect(kept).toBe(a!.thread === 'written' ? 'ta' : 'tb');
      expect(await s.toolCalls.readTaint({ orgId: O, runId: `a-${n}` })).toMatchObject({ toolCallId: 'ta' });
      expect(await s.toolCalls.readTaint({ orgId: O, runId: `b-${n}` })).toMatchObject({ toolCallId: 'tb' });
    }
    await s.close();
  }, 300_000);

  it('two seats under a limit of 1, stepped at every statement of the first: exactly one taken', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e0 = await admitRun(s, O, 'scratch');
    const N = await statementsOf(r, 'toolCalls.takeSeat', () => s.toolCalls.takeSeat({ orgId: O, runId: 'scratch', attemptEpoch: e0, call: facts('scratch', 'x'), maxToolCalls: 1 }));
    expect(N).toBeGreaterThanOrEqual(4);
    for (let n = 1; n <= N; n++) {
      const run = `r-${n}`;
      const e = await admitRun(s, O, run);
      const out = await stepAt(r, 'toolCalls.takeSeat', n,
        () => s.toolCalls.takeSeat({ orgId: O, runId: run, attemptEpoch: e, call: facts(run, 'a'), maxToolCalls: 1 }),
        () => s.toolCalls.takeSeat({ orgId: O, runId: run, attemptEpoch: e, call: facts(run, 'b'), maxToolCalls: 1 }));
      expect(out.reachedHold).toBe(true);
      const vals = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value.outcome; });
      expect(vals.sort(), `n=${n}`).toEqual(['refused', 'taken']);
      expect(await rowOf(s, 'request_totals', { org_id: O, request_root_id: run }, { seats: 'int' })).toEqual({ seats: 1 });
    }
    await s.close();
  }, 300_000);

  // B4 S2.2 (c): a call-mode call's side rows (the duplicate marker, the cross-channel id) are claimed by one call only,
  // and given back only by their holder (today `claimDupMarker` / `claimXidInFlight` and `releaseHeldDup` / `releaseXid`
  // by compare-and-set over the value written). Two calls of one run race for the same key, the duplicate marker and the
  // cross-channel id in turn.
  const sideOfRound = (n: number): SideKey & { kind: 'dup' | 'xid' } => (n % 2 === 0
    ? { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(1000 + n) }
    : { kind: 'xid', scopeKind: 'subject', scopeId: 'ann', toolName: 'charge', digest: hash(1000 + n) });
  const claimSideOf = (s: Parameters<Parameters<typeof withFreshStore>[1]>[0], runId: string, h: Holder, t: string, side: SideKey & { kind: 'dup' | 'xid' }, over?: bigint) =>
    s.toolCalls.claimSide({
      orgId: O, runId, holder: h, claimTtlMs: 60_000, side, toolCallId: t, ...(side.kind === 'xid' ? { xid: { identity: { order: t }, amounts: {} } } : {}), ...(over !== undefined ? { over: { rev: over } } : {}),
    });

  it('two calls race for one side row, 20 rounds: exactly one claims it; the loser\'s give-back leaves it; the holder\'s give-back against the loser\'s takeover: exactly one lands', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    for (let n = 0; n < 20; n++) {
      const side = sideOfRound(n);
      const a = await claimed(s, O, 'r1', e, facts('r1', `a${n}`));
      const b = await claimed(s, O, 'r1', e, facts('r1', `b${n}`));
      const [ra, rb] = await Promise.all([claimSideOf(s, 'r1', a, `a${n}`, side), claimSideOf(s, 'r1', b, `b${n}`, side)]);
      expect([ra.outcome, rb.outcome].sort(), `n=${n}`).toEqual(['busy', 'claimed']);
      const [win, lose] = ra.outcome === 'claimed' ? [a, b] : [b, a];
      expect(await s.toolCalls.readSide({ orgId: O, ...side })).toMatchObject({ state: 'in_flight', holderCallId: win.callId, holderClaimEpoch: win.claimEpoch });
      // The loser's give-back against the holder's renewal: the loser holds nothing, the row stays the holder's.
      const [rel, ren] = await Promise.all([
        s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: lose, sides: [side] }),
        s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: win, sides: [side] }),
      ]);
      expect(rel, `n=${n}`).toEqual({ outcome: 'released', sides: ['not-held'] });
      expect(ren).toEqual({ outcome: 'renewed' });
      const seen = (await s.toolCalls.readSide({ orgId: O, ...side }))!;
      expect(seen).toMatchObject({ state: 'in_flight', holderCallId: win.callId });
      // The holder's give-back against the loser's takeover over the row as read: exactly one of the two writes.
      const loserId = lose === a ? `a${n}` : `b${n}`;
      const [g, t] = await Promise.all([
        s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: win, sides: [side] }),
        claimSideOf(s, 'r1', lose, loserId, side, seen.rev),
      ]);
      const after = (await s.toolCalls.readSide({ orgId: O, ...side }))!;
      if (t.outcome === 'claimed') {
        expect(g, `n=${n}`).toEqual({ outcome: 'released', sides: ['not-held'] });
        expect(after).toMatchObject({ state: 'in_flight', holderCallId: lose.callId });
      } else {
        expect(t.outcome, `n=${n}`).toBe('busy');
        expect(g, `n=${n}`).toEqual({ outcome: 'released', sides: ['given-back'] });
        expect(after).toMatchObject({ state: 'released', holderCallId: win.callId });
      }
    }
  }), 120_000);

  it('two calls claim one side row, stepped at every statement of the first: exactly one claims it, and only the holder gives it back', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e0 = await admitRun(s, O, 'scratch');
    const hs = await claimed(s, O, 'scratch', e0, facts('scratch', 'x'));
    const N = await statementsOf(r, 'toolCalls.claimSide', () => claimSideOf(s, 'scratch', hs, 'x', { kind: 'dup', scopeKind: 'request', scopeId: 'scratch', toolName: 'charge', digest: hash(1) }));
    expect(N).toBeGreaterThanOrEqual(3);
    for (let n = 1; n <= N; n++) {
      const run = `r-${n}`;
      const side = { ...sideOfRound(n), scopeId: n % 2 === 0 ? run : 'ann' } as SideKey & { kind: 'dup' | 'xid' };
      const e = await admitRun(s, O, run);
      const a = await claimed(s, O, run, e, facts(run, 'a'));
      const b = await claimed(s, O, run, e, facts(run, 'b'));
      const out = await stepAt(r, 'toolCalls.claimSide', n, () => claimSideOf(s, run, a, 'a', side), () => claimSideOf(s, run, b, 'b', side));
      expect(out.reachedHold).toBe(true);
      const vals = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value.outcome; });
      expect([...vals].sort(), `n=${n}`).toEqual(['busy', 'claimed']);
      const [win, lose] = vals[0] === 'claimed' ? [a, b] : [b, a];
      expect(await s.toolCalls.releaseSides({ orgId: O, runId: run, holder: lose, sides: [side] }), `n=${n}`).toEqual({ outcome: 'released', sides: ['not-held'] });
      expect(await s.toolCalls.readSide({ orgId: O, ...side })).toMatchObject({ state: 'in_flight', holderCallId: win.callId });
      expect(await s.toolCalls.releaseSides({ orgId: O, runId: run, holder: win, sides: [side] }), `n=${n}`).toEqual({ outcome: 'released', sides: ['given-back'] });
    }
    await s.close();
  }, 300_000);
});

// `pendingWork` on the new store (plan A14c; §9g.5 cell K): its ISOLATION (one organization's calls only to it; an
// operator's read, refused through a person's port) and its ORDER (runs by `(created_at, run_id)`, a run's calls by
// `tool_call_id` byte order, whatever order they were claimed in), on every store. Today's grouping is held by the 0.18
// suite through the engine; what it cannot catch is the store's own scope and order.
import { expect } from 'vitest';
import { StoreViewRefusedError } from '../../../src/store/errors.js';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { ageClaim } from '../tool-calls/fixture.js';
import { O as WO, admitRun, ageWindow, took, wcall, xrun } from '../tool-calls/window-fixture.js';
import { ask, claimed, eachLeg, facts, readsOf, runOf, tieCreatedAt } from './fixture.js';

const A = 'org-a';
const B = 'org-b';

eachLeg('reads: pendingWork (cell K)', (leg, it) => {
  it('isolation: one organization\'s calls only; refused through a person\'s port; a live holder is running, a dead one in doubt, an answered one gone', () => withFreshStore(leg, async (s) => {
    const r = readsOf(s);
    const ea = await runOf(s, A, 'r1', 'ann');
    const eb = await runOf(s, B, 'r1', 'bob');
    const ha = await claimed(s, A, 'r1', ea, facts('r1', 'ta', { sideEffect: true }), 1_000);
    const hb = await claimed(s, B, 'r1', eb, facts('r1', 'tb', { sideEffect: true }), 1_000);
    // Both alive by the store's clock: running, each in its own organization.
    const a0 = await r.pendingWork({ via: orgView(s, A) });
    expect(a0.running.map((x) => [x.scope, x.runId, x.what])).toEqual([[A, 'r1', "tool 'charge' is running"]]);
    expect(a0.inDoubt).toEqual([]);
    expect(a0.blocking).toBe(true);
    // The caller's liveness says the holder is gone: in doubt.
    const a1 = await r.pendingWork({ orgId: A, isLive: () => false });
    expect(a1.inDoubt.map((x) => [x.scope, x.runId, x.toolCallId, x.status, x.listed.mode])).toEqual([[A, 'r1', 'ta', 'running', 'call']]);
    expect(a1.inDoubt[0]!.callId).toBe(ha.callId);
    await ageClaim(s, A, ha.callId, 10_000);
    await ageClaim(s, B, hb.callId, 10_000);
    const a2 = await r.pendingWork({ via: orgView(s, A) });
    const b2 = await r.pendingWork({ via: orgView(s, B) });
    expect(a2.inDoubt.map((x) => x.callId)).toEqual([ha.callId]);
    expect(b2.inDoubt.map((x) => x.callId)).toEqual([hb.callId]);
    // A bound port does not read another organization by naming it; a person's port is refused, nothing read.
    await expect(r.pendingWork({ via: orgView(s, A), orgId: B })).rejects.toThrow(StoreViewRefusedError);
    await expect(r.pendingWork({ via: personView(orgView(s, A), 'ann') })).rejects.toThrow(StoreViewRefusedError);
    expect((await r.pendingWork({ orgId: 'org-none' })).blocking).toBe(false);
    // Answered "it did not run" for its attempt: no longer in doubt; the other organization's call untouched.
    expect(await s.toolCalls.declareNotRun({ orgId: A, runId: 'r1', callId: ha.callId, seen: { state: 'running', claimEpoch: 1 }, by: 'pat', laterStep: false })).toEqual({ outcome: 'declared' });
    expect((await r.pendingWork({ orgId: A })).inDoubt).toEqual([]);
    expect((await r.pendingWork({ orgId: B })).inDoubt.map((x) => x.callId)).toEqual([hb.callId]);
  }));

  it('order: runs by `(created_at, run_id)` (a tie by id), a run\'s calls by `tool_call_id` byte order; an approval listed with its call', () => withFreshStore(leg, async (s) => {
    const r = readsOf(s);
    const e2 = await runOf(s, A, 'rb', 'ann');
    const e1 = await runOf(s, A, 'ra', 'ann');
    await tieCreatedAt(s, A, 'ra', 'rb');
    // Claimed out of order: 'tZ' first, then 'tB', then 'ta' (bytes: 'tB' < 'tZ' < 'ta').
    const dead: string[] = [];
    for (const [run, epoch, t] of [['ra', e1, 'tZ'], ['ra', e1, 'tB'], ['ra', e1, 'ta'], ['rb', e2, 't1']] as const) {
      const h = await claimed(s, A, run, epoch, facts(run, t, { sideEffect: true }), 1_000);
      await ageClaim(s, A, h.callId, 10_000);
      dead.push(`${run}/${t}`);
    }
    const rc = await runOf(s, A, 'rc', 'bob');
    await s.toolCalls.askPerson(ask(A, 'rc', rc, facts('rc', 'q1')));
    const p = await r.pendingWork({ orgId: A });
    expect(p.inDoubt.map((x) => `${x.runId}/${x.toolCallId}`)).toEqual(['ra/tB', 'ra/tZ', 'ra/ta', 'rb/t1']);
    expect(p.awaitingApproval).toEqual([{ scope: A, runId: 'rc', agent: 'helper', toolCallId: 'q1', toolName: 'charge' }]);
    expect(p.blocking).toBe(true);
    // Read again: the same list (read every time, nothing kept).
    expect((await r.pendingWork({ orgId: A })).inDoubt.map((x) => `${x.runId}/${x.toolCallId}`)).toEqual(['ra/tB', 'ra/tZ', 'ra/ta', 'rb/t1']);
  }));

  it('a windowed call: the pointer stands for THE ROW its source names, listed under the pointer\'s run and call, once per key', () => withFreshStore(leg, async (s) => {
    const r = readsOf(s);
    const e1 = await admitRun(s, WO, 'r1');
    const e2 = await admitRun(s, WO, 'r2');
    const k = xrun();
    // r2 holds THE ROW (its own call is a mirror: skipped); r1 points at it twice (two calls, one key).
    await took(s, wcall('r2', e2, 't1', { sideEffect: true }), k);
    expect(await s.toolCalls.pointWindow({ orgId: WO, call: wcall('r1', e1, 'p1', { sideEffect: true }), key: k })).toBe('pointed');
    expect(await s.toolCalls.pointWindow({ orgId: WO, call: wcall('r1', e1, 'p2', { sideEffect: true }), key: k })).toBe('pointed');
    // The holder is alive by the store's clock: nothing in doubt.
    expect((await r.pendingWork({ orgId: WO })).inDoubt).toEqual([]);
    // The holder stopped renewing: in doubt once, under r1 and its first pointer call, the row read whole; r2 lists nothing.
    await ageWindow(s, WO, 'charge', 120_000);
    const p = await r.pendingWork({ orgId: WO });
    expect(p.inDoubt.map((x) => [x.runId, x.toolCallId, x.status, x.listed.mode])).toEqual([['r1', 'p1', 'running', 'window']]);
    const listed = p.inDoubt[0]!.listed;
    expect(listed.mode === 'window' && listed.key).toEqual(k);
    expect(p.blocking).toBe(true);
  }));
});

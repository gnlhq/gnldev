// THE PLAN ON THE ROW (A15b's schema gap, closed in A14c): a call-mode attempt's planned side records are kept on its
// `tool_calls` row (`side_records`) from its claim, as today's running stamp and the failure over it carry
// `sideRecords` (`journal.ts:49, 95, 109, 114`); `gnl pending`'s "it did not run" reads them from the row (today
// `pending-work.ts:534-543` reads them from the listed record) instead of being handed them. A rule today's code lacks
// as a column: no 0.18 test reads the row.
import { expect } from 'vitest';
import { argsHash } from '../../../src/hash.js';
import { withFreshStore } from '../harness.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import { plannedSideKeys } from '../../../src/store/tool-calls/side-rules.js';
import { admitRun, ageClaim, eachLeg, facts, hash } from './fixture.js';

const O = 'org-a';
const IDENTITY = { order: '1' };
const DUP: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };
const XID: SideKey = { kind: 'xid', scopeKind: 'subject', scopeId: 'ann', toolName: 'charge', digest: argsHash(IDENTITY) };
/** Today's `PlannedSideRecords` of the attempt (`durable-tool.ts:567-574`). */
const plan = (t: string) => ({
  by: { runId: 'r1', toolCallId: t, key: `r1:tool:${t}` },
  dupKey: `r1:proc:dup-charge-${hash(7)}`,
  xid: { resourceId: 'ann', toolName: 'charge', identity: IDENTITY, amounts: { usd: 5 }, channel: 'web' },
});

eachLeg('tool calls: the planned side records on the row', (leg, it) => {
  it('the plan is read back as today\'s `PlannedSideRecords` names its rows', () => {
    expect(plannedSideKeys(plan('t1'))).toEqual([DUP, XID]);
    expect(plannedSideKeys({ sem: { threadId: 'th1', toolName: 'charge', argsHash: hash(3) } })).toEqual([{ kind: 'sem', scopeKind: 'thread', scopeId: 'th1', toolName: 'charge', digest: hash(3) }]);
    expect(plannedSideKeys(undefined)).toEqual([]);
    expect(plannedSideKeys({ by: { runId: 'r1', toolCallId: 't1' } })).toEqual([]);
  });

  it('the claim keeps the plan; a failure keeps it; "did not run" with no sides given sets back the rows the row names', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const claim = async (t: string, withPlan: boolean) => {
      const out = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', t), claimTtlMs: 1_000, holdId: `h-${t}`, ...(withPlan ? { sideRecords: plan(t) } : {}) });
      if (out.outcome !== 'taken') throw new Error(JSON.stringify(out));
      return out.holder;
    };
    const h1 = await claim('t1', true);
    expect((await s.toolCalls.readCall({ orgId: O, callId: h1.callId }))!.sideRecords).toEqual(plan('t1'));
    expect(await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h1, claimTtlMs: 60_000, side: DUP as SideKey & { kind: 'dup' }, toolCallId: 't1' })).toEqual({ outcome: 'claimed' });
    expect(await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h1, claimTtlMs: 60_000, side: XID as SideKey & { kind: 'xid' }, toolCallId: 't1', xid: { identity: IDENTITY, amounts: { usd: 5 }, channel: 'web' } })).toEqual({ outcome: 'claimed' });
    await ageClaim(s, O, h1.callId, 10_000);
    // `gnl pending` hands no sides: the row's plan is read under its lock.
    expect(await s.toolCalls.declareNotRun({ orgId: O, runId: 'r1', callId: h1.callId, seen: { state: 'running', claimEpoch: 1 }, by: 'pat', laterStep: true })).toEqual({ outcome: 'declared' });
    for (const k of [DUP, XID]) expect(await s.toolCalls.readSide({ orgId: O, ...k })).toMatchObject({ state: 'released', holderCallId: h1.callId });

    // A side-effecting failure over the claim keeps the plan (today's failed record carries `sideRecords`), and
    // "did not run" alone (`recover()` said not done) reads it from the row.
    const DUP2: SideKey = { ...DUP, digest: hash(8) };
    const h2 = await claim('t2', false);
    await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h2 });
    const h2b = (await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), claimTtlMs: 60_000, holdId: 'h-t2b', sideRecords: { dupKey: `r1:proc:dup-charge-${hash(8)}` }, over: { state: 'given_back', claimEpoch: 1 } }));
    if (h2b.outcome !== 'taken') throw new Error(JSON.stringify(h2b));
    expect(await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h2b.holder, claimTtlMs: 60_000, side: DUP2 as SideKey & { kind: 'dup' }, toolCallId: 't2' })).toEqual({ outcome: 'claimed' });
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h2b.holder, ending: { state: 'failed', error: 'boom', sideEffect: true }, sides: [] });
    const failed = (await s.toolCalls.readCall({ orgId: O, callId: h2b.holder.callId }))!;
    expect(failed.state).toBe('failed');
    expect(failed.sideRecords).toEqual({ dupKey: `r1:proc:dup-charge-${hash(8)}` });
    expect(await s.toolCalls.sidesAfterNotRun({ orgId: O, runId: 'r1', callId: h2b.holder.callId, laterStep: true })).toBe('written');
    expect(await s.toolCalls.readSide({ orgId: O, ...DUP2 })).toMatchObject({ state: 'released' });

    // A claim with no plan keeps none (a takeover writes its own plan, never the earlier attempt's).
    const h3 = await claim('t3', false);
    expect((await s.toolCalls.readCall({ orgId: O, callId: h3.callId }))!.sideRecords).toBeUndefined();
  }));
});

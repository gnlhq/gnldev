// "read a run's counters" on every store (B4 S2.1): a run's own counters (§4.1) and its request's totals
// (§4.4 `request_totals`), the read the limits make (`maxTokens`, `maxCostUsd`, `maxToolCalls`). The counters are moved
// by the store's own writers (a model step's answer, a seat take, a call's end); this read writes nothing. 0.18 read
// the run's `__gnl_limits_counters` and the root's `__gnl_limits_request`, or walked the request's runs (`sumSubRuns`)
// when no total was kept; the store keeps the total from the root's admission, so no walk exists.
import { expect } from 'vitest';
import { moneyToNano, type Money } from '../../../src/store/values.js';
import { withFreshStore } from '../harness.js';
import { answerRecord, spend } from '../steps/fixture.js';
import { admitRun, claimed, countRows, eachLeg, facts } from './fixture.js';

const O = 'org-a';
const usd = (m: Money | undefined) => (m === undefined ? undefined : Number(moneyToNano(m)) / 1e9);
const ZERO_RUN = { modelSteps: 0, toolCalls: 0, succeededToolCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };

eachLeg('tool calls: read a run\'s counters', (leg, it) => {
  // 0.18: limits.ts `readCounters` / `requestTotals` (a fresh root's total starts at 0, `ensureSeeded`).
  it('a fresh root: its own counters and its request\'s row, all zero; no run and no root reads nothing; another organization reads nothing', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    const c = await s.toolCalls.readCounters({ orgId: O, runId: 'r1' });
    expect(c.run).toMatchObject(ZERO_RUN);
    expect(usd(c.run!.costUsd)).toBe(0);
    expect(c.request).toMatchObject({ requestRootId: 'r1', totalTokens: 0, succeededToolCalls: 0, seats: 0 });
    expect(usd(c.request!.costUsd)).toBe(0);
    expect(await s.toolCalls.readCounters({ orgId: O, runId: 'nope' })).toEqual({});
    expect(await s.toolCalls.readCounters({ orgId: O, runId: 'nope', requestRootId: 'nope' })).toEqual({});
    expect(await s.toolCalls.readCounters({ orgId: 'org-b', runId: 'r1' })).toEqual({});
  }));

  // 0.18: a-sub-agent-spend-counts-toward-the-request.test.ts / limits.ts `requestSpend` (the root's total holds every run of
  // the request; the run's own counters hold its own spend only).
  it('a model step of the root and of a sub-run: each run reads its own spend, both read the request\'s sum', () => withFreshStore(leg, async (s) => {
    const e1 = await admitRun(s, O, 'r1');
    const e2 = await admitRun(s, O, 'r1:sub', { parentRunId: 'r1', requestRootId: 'r1' });
    const step = async (runId: string, e: number, n: number, extra: number) => {
      await s.steps.claimModelStep({ orgId: O, runId, step: 0, attemptEpoch: e, holdId: `h-${runId}` });
      await s.steps.answerModelStep({ orgId: O, runId, step: 0, holdId: `h-${runId}`, attemptEpoch: e, claimNo: 1, record: answerRecord('x'), spend: spend(n, extra) });
    };
    await step('r1', e1, 10, 5);
    await step('r1:sub', e2, 3, 0);
    const root = await s.toolCalls.readCounters({ orgId: O, runId: 'r1' });
    const sub = await s.toolCalls.readCounters({ orgId: O, runId: 'r1:sub' });
    expect(root.run).toMatchObject({ modelSteps: 1, inputTokens: 10, outputTokens: 10, totalTokens: 25 });
    expect(usd(root.run!.costUsd)).toBeCloseTo(0.1);
    expect(sub.run).toMatchObject({ modelSteps: 1, inputTokens: 3, outputTokens: 3, totalTokens: 6 });
    expect(usd(sub.run!.costUsd)).toBeCloseTo(0.03);
    for (const c of [root, sub]) {
      expect(c.request).toMatchObject({ requestRootId: 'r1', totalTokens: 31, succeededToolCalls: 0, seats: 0 });
      expect(usd(c.request!.costUsd)).toBeCloseTo(0.13);
    }
    // One request row; the sub-run inserted none.
    expect(await countRows(s, 'request_totals', { org_id: O })).toBe(1);
  }));

  // 0.18: a-slots-and-seats.test.ts (a seat held while the call runs, given back in the step that counts it).
  it('a sub-run\'s call under maxToolCalls: the seat is read held while it runs; its success is the sub-run\'s and the request\'s count, the seat back', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    const e2 = await admitRun(s, O, 'r1:sub', { parentRunId: 'r1', requestRootId: 'r1' });
    const call = facts('r1:sub', 't1', { requestRootId: 'r1' });
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1:sub', attemptEpoch: e2, call, maxToolCalls: 3 })).toEqual({ outcome: 'taken' });
    expect((await s.toolCalls.readCounters({ orgId: O, runId: 'r1' })).request).toMatchObject({ succeededToolCalls: 0, seats: 1 });
    const h = await claimed(s, O, 'r1:sub', e2, call);
    expect((await s.toolCalls.endCall({ orgId: O, runId: 'r1:sub', holder: h, ending: { state: 'succeeded', result: { ok: true } } })).outcome).toBe('written');
    // The FACT moved the request's count and gave the seat back; the run's own (display) count moves in the holder's half.
    expect((await s.toolCalls.readCounters({ orgId: O, runId: 'r1:sub' })).request).toMatchObject({ succeededToolCalls: 1, seats: 0 });
    expect(await s.toolCalls.recordSettledEvent({ orgId: O, runId: 'r1:sub', attemptEpoch: e2, callId: h.callId, seq: 1, event: { kind: 'tool' } })).toEqual({ outcome: 'appended' });
    const sub = await s.toolCalls.readCounters({ orgId: O, runId: 'r1:sub' });
    expect(sub.run).toMatchObject({ toolCalls: 1, succeededToolCalls: 1 });
    expect(sub.request).toMatchObject({ requestRootId: 'r1', succeededToolCalls: 1, seats: 0 });
    expect((await s.toolCalls.readCounters({ orgId: O, runId: 'r1' })).run).toMatchObject({ toolCalls: 0, succeededToolCalls: 0 });
  }));

  // 0.18: the stand-alone helper's placeholder root (limits.ts `takeToolSeat` on a request that has no run of its own).
  it('a placeholder root with no run: read by its root only once its row exists; a run of it reads the row through its own `request_root_id`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r9', { requestRootId: 'helper-root' });
    expect(await s.toolCalls.readCounters({ orgId: O, runId: 'r9' })).toEqual({ run: expect.objectContaining(ZERO_RUN) });
    expect(await s.toolCalls.readCounters({ orgId: O, runId: 'helper-root', requestRootId: 'helper-root' })).toEqual({});
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r9', attemptEpoch: e, call: facts('r9', 't1', { requestRootId: 'helper-root' }), maxToolCalls: 5, placeholderRoot: true })).toEqual({ outcome: 'taken' });
    expect((await s.toolCalls.readCounters({ orgId: O, runId: 'r9' })).request).toMatchObject({ requestRootId: 'helper-root', seats: 1 });
    const byRoot = await s.toolCalls.readCounters({ orgId: O, runId: 'helper-root', requestRootId: 'helper-root' });
    expect(byRoot.run).toBeUndefined();
    expect(byRoot.request).toMatchObject({ requestRootId: 'helper-root', seats: 1, succeededToolCalls: 0 });
    // A run's own row wins over a given root (the store's `request_root_id` is the request).
    expect((await s.toolCalls.readCounters({ orgId: O, runId: 'r9', requestRootId: 'other' })).request).toMatchObject({ requestRootId: 'helper-root' });
  }));
});

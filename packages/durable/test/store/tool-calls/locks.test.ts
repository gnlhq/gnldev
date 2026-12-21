// THE LOCK RECORD of the tool-calls domain's transactions (plan §2.8 "Lock record"; R13): each committed transaction's
// row locks, in the order taken, on every store. R13's order for a call: `runs` → `tool_calls` → `call_claims` →
// `request_totals` → `request_slots`; `run_events` after the call's row; the thread's row after the run's own rows;
// `org_run_counts` and the feed's `run_changes` last.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { withFreshStore } from '../harness.js';
import { admitRun, claimed, eachLeg, facts } from './fixture.js';

const O = 'org-a';

async function locksOf(s: Store, label: string, fn: () => Promise<unknown>): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed once`).toBe(1);
  return t[0]!.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`);
}

eachLeg('tool calls: the lock order', (leg, it) => {
  it('every call-mode transaction takes its rows in R13\'s order', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1', { threadId: 'th' });
    expect(await locksOf(s, 'toolCalls.takeSeat', () => s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), maxToolCalls: 5 })))
      .toEqual(['runs:S', 'tool_calls:X', 'request_totals:X']);
    expect(await locksOf(s, 'toolCalls.takeSlot', () => s.toolCalls.takeSlot({ orgId: O, runId: 'r1', attemptEpoch: e, callId: 'c-r1-t1', requestRootId: 'r1', maxConcurrency: 5, claimTtlMs: 60_000 })))
      .toEqual(['runs:S', 'request_totals:X', 'request_slots:X', 'request_slots:X']);
    let h!: Awaited<ReturnType<typeof claimed>>;
    expect(await locksOf(s, 'toolCalls.takeClaim', async () => { h = await claimed(s, O, 'r1', e, facts('r1', 't1')); }))
      .toEqual(['runs:X', 'tool_calls:X', 'run_changes:X']);
    expect(await locksOf(s, 'toolCalls.renewClaim', () => s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h, slotRequestRootId: 'r1' })))
      .toEqual(['runs:S', 'tool_calls:X', 'request_slots:X']);
    expect(await locksOf(s, 'toolCalls.endCall', () => s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h, ending: { state: 'succeeded', result: 1 } })))
      .toEqual(['runs:X', 'tool_calls:X', 'request_totals:X', 'request_slots:X']);
    expect(await locksOf(s, 'toolCalls.recordSettledEvent', () => s.toolCalls.recordSettledEvent({ orgId: O, runId: 'r1', attemptEpoch: e, callId: h.callId, seq: 1, event: { kind: 'tool-result' } })))
      .toEqual(['runs:X', 'tool_calls:X', 'run_events:X', 'run_changes:X']);
    expect(await locksOf(s, 'toolCalls.recordTaint', () => s.toolCalls.recordTaint({ orgId: O, runId: 'r1', source: 'tool', toolCallId: 't1', toolName: 'fetch', threadId: 'th' })))
      .toEqual(['runs:X', 'run_taints:X', 'run_taints:X', 'threads:X']);
    expect(await locksOf(s, 'toolCalls.claimJudgeSlot', () => s.toolCalls.claimJudgeSlot({ orgId: O, runId: 'r1', slotNo: 0, toolCallId: 't1' })))
      .toEqual(['runs:S', 'judge_slots:X']);
    // A give-back: the run's row, the call's, the seat's counters, the slot.
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), maxToolCalls: 5 });
    const h2 = await claimed(s, O, 'r1', e, facts('r1', 't2'));
    expect(await locksOf(s, 'toolCalls.giveBack', () => s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h2 })))
      .toEqual(['runs:X', 'tool_calls:X', 'request_totals:X', 'request_slots:X']);
  }));
});

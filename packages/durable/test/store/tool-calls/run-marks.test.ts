// The tool-calls domain's run-level rows on every store (plan A4a): "record a taint" with THE THREAD'S TAINT MARK,
// "claim a judge slot", "the loop chain at a tool outcome", "delete the cross-run window". Each case names the 0.18
// test whose outcome it asserts.
import { expect, vi } from 'vitest';
import { withFreshStore } from '../harness.js';
import { openWithFaults } from '../faults.js';
import { admitRun, countRows, eachLeg, hash, rowOf, seedClaim, setThreadState, tick, type ClaimKind } from './fixture.js';

const O = 'org-a';
const taint = (runId: string, toolCallId: string, extra: { threadId?: string; source?: 'tool' | 'processor' | 'inherited'; reason?: string } = {}) =>
  ({ orgId: O, runId, source: extra.source ?? 'tool' as const, toolCallId, toolName: 'fetch', ...(extra.reason ? { reason: extra.reason } : {}), ...(extra.threadId ? { threadId: extra.threadId } : {}) });
const threadTaint = (s: Parameters<typeof rowOf>[0], threadId: string) => rowOf(s, 'threads', { org_id: O, thread_id: threadId }, { taint_source: 'text', taint_tool_call_id: 'text', taint_tool_name: 'text', taint_at: 'time' });

eachLeg('tool calls: record a taint', (leg, it) => {
  // 0.18: taint-thread-propagation.test.ts ("first-wins: a SECOND untrusted source on the same thread does not overwrite the
  // original thread provenance"; "a run WITHOUT a threadId ... nothing to propagate to"; "thread isolation"), taint-mark.test.ts.
  it('the run\'s taint is first-wins; a run without a thread writes no thread mark', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1', { threadId: 'th-1' });
    expect(await s.toolCalls.recordTaint(taint('r1', 't1', { reason: 'untrusted fetch' }))).toEqual({ run: 'written' });
    expect(await s.toolCalls.recordTaint(taint('r1', 't2'))).toEqual({ run: 'kept' });
    expect(await s.toolCalls.readTaint({ orgId: O, runId: 'r1' })).toMatchObject({ source: 'tool', toolCallId: 't1', toolName: 'fetch', reason: 'untrusted fetch' });
    expect((await threadTaint(s, 'th-1'))!.taint_at).toBeNull();
    expect(await s.toolCalls.readTaint({ orgId: O, runId: 'r1', slot: 'direct' })).toBeUndefined();
    expect(await s.toolCalls.recordTaint(taint('no-run', 't1'))).toEqual({ run: 'no-run' });
  }));

  it('two runs on one thread: the thread keeps the EARLIEST source; another thread is not touched; `inherited` writes no direct mark', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1', { threadId: 'th-1' });
    await admitRun(s, O, 'r2', { threadId: 'th-1' });
    await admitRun(s, O, 'r3', { threadId: 'th-2' });
    expect(await s.toolCalls.recordTaint(taint('r1', 't1', { threadId: 'th-1' }))).toEqual({ run: 'written', thread: 'written', direct: 'written' });
    await tick();
    expect(await s.toolCalls.recordTaint(taint('r2', 't9', { threadId: 'th-1', source: 'inherited' }))).toEqual({ run: 'written', thread: 'kept' });
    expect(await threadTaint(s, 'th-1')).toMatchObject({ taint_source: 'tool', taint_tool_call_id: 't1' });
    expect(await s.toolCalls.readTaint({ orgId: O, runId: 'r2', slot: 'direct' })).toBeUndefined();
    expect((await threadTaint(s, 'th-2'))!.taint_at).toBeNull();
  }));

  it('a thread that is not `live` is not written, and the run\'s taint is still recorded', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1', { threadId: 'th-1' });
    await setThreadState(s, O, 'th-1', 'deleting');
    expect(await s.toolCalls.recordTaint(taint('r1', 't1', { threadId: 'th-1' }))).toEqual({ run: 'written', thread: 'kept', direct: 'written' });
    expect((await threadTaint(s, 'th-1'))!.taint_at).toBeNull();
    expect(await s.toolCalls.readTaint({ orgId: O, runId: 'r1' })).toMatchObject({ toolCallId: 't1' });
  }));

  it('a store that fails the write is said LOUDLY after 3 attempts and never thrown (today\'s `claimTaint`)', async () => {
    const f = await openWithFaults(await leg.fresh());
    const s = f.store;
    await admitRun(s, O, 'r1');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Each of the three attempts fails at its first statement (statements are counted across the operation's attempts).
      for (const n of [1, 2, 3]) f.arm({ operation: 'toolCalls.recordTaint', statement: n, mode: { kind: 'throw' } });
      expect(await s.toolCalls.recordTaint(taint('r1', 't1'))).toEqual({ run: 'failed' });
      expect(err.mock.calls.some((c) => /FAILED to persist run taint for 'r1' after 3 attempts/.test(String(c[0])))).toBe(true);
      expect(await s.toolCalls.readTaint({ orgId: O, runId: 'r1' })).toBeUndefined();
      // Two failures and a third attempt that lands: the mark is written.
      for (const n of [1, 2]) f.arm({ operation: 'toolCalls.recordTaint', statement: n, mode: { kind: 'throw' } });
      expect(await s.toolCalls.recordTaint(taint('r1', 't1'))).toEqual({ run: 'written' });
    } finally { err.mockRestore(); await s.close(); }
  });
});

eachLeg('tool calls: a judge slot', (leg, it) => {
  // 0.18: semantic-judge.test.ts (the per-run judge budget's slots), judge-cert-carries-its-counts.test.ts.
  it('first wins on `(run, slot)`, conditional on the run\'s row', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect(await s.toolCalls.claimJudgeSlot({ orgId: O, runId: 'r1', slotNo: 0, toolCallId: 't1' })).toBe('claimed');
    expect(await s.toolCalls.claimJudgeSlot({ orgId: O, runId: 'r1', slotNo: 0, toolCallId: 't2' })).toBe('taken');
    expect(await s.toolCalls.claimJudgeSlot({ orgId: O, runId: 'r1', slotNo: 1, toolCallId: 't2' })).toBe('claimed');
    expect(await s.toolCalls.claimJudgeSlot({ orgId: O, runId: 'gone', slotNo: 0, toolCallId: 't1' })).toBe('no-run');
    expect(await countRows(s, 'judge_slots', { org_id: O, run_id: 'r1', tool_call_id: 't1' })).toBe(1);
    expect(await countRows(s, 'judge_slots', { org_id: O })).toBe(2);
  }));
});

eachLeg('tool calls: the loop chain', (leg, it) => {
  // 0.18: run-limits-reflect.test.ts ("nudge respected via DIFFERENT arguments → chain resets"; "nudge IGNORED → hard block"),
  // limits.ts `applyToolOutcomeToChain` (the rule, table by table).
  it('succeeded repeats or restarts, reflected marks only the same call, any other status clears; the feed is written', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    const step = (toolName: string, h: number, status: 'succeeded' | 'reflected' | 'failed') => s.toolCalls.recordLoopChain({ orgId: O, runId: 'r1', toolName, argsHash: hash(h), status });
    expect(await step('a', 1, 'succeeded')).toEqual({ lastTool: 'a', lastArgsHash: hash(1), repeats: 1, reflected: false });
    expect(await step('a', 1, 'succeeded')).toMatchObject({ repeats: 2 });
    expect(await step('a', 1, 'reflected')).toMatchObject({ repeats: 2, reflected: true });
    expect(await step('b', 2, 'reflected')).toMatchObject({ lastTool: 'a', repeats: 2, reflected: true });
    expect(await step('b', 2, 'succeeded')).toEqual({ lastTool: 'b', lastArgsHash: hash(2), repeats: 1, reflected: false });
    expect(await step('b', 2, 'failed')).toEqual({ lastTool: null, lastArgsHash: null, repeats: 0, reflected: false });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { loop_repeats: 'int', loop_reflected: 'bool', loop_last_tool: 'text' })).toEqual({ loop_repeats: 0, loop_reflected: false, loop_last_tool: null });
    expect(await s.toolCalls.recordLoopChain({ orgId: O, runId: 'gone', toolName: 'a', argsHash: hash(1), status: 'succeeded' })).toBeUndefined();
  }));

  // 0.18: limits-concurrency.test.ts (10 parallel outcomes, none lost); the chain is a compare-and-set of 3 attempts then a last resort.
  it('10 parallel successes of one call: every write lands (compare-and-set, then today\'s last resort), the repeats end at a count within 10', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    const out = await Promise.all(Array.from({ length: 10 }, () => s.toolCalls.recordLoopChain({ orgId: O, runId: 'r1', toolName: 'a', argsHash: hash(1), status: 'succeeded' })));
    expect(out.every((c) => c !== undefined)).toBe(true);
    const r = (await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { loop_repeats: 'int' }))!;
    expect(r.loop_repeats as number).toBeGreaterThanOrEqual(1);
    expect(r.loop_repeats as number).toBeLessThanOrEqual(10);
  }));
});

eachLeg('tool calls: delete the cross-run window', (leg, it) => {
  // 0.18: today's `journal.deletePrefix('xrun:')` (durable/README.md:360): cross-run-release.test.ts, cross-run-org-key.test.ts (per organization).
  it('every `org` row of the bound organization goes, of all seven kinds, with the late reports of the window (`idem`), in batches; other scopes and organizations stay', () => withFreshStore(leg, async (s) => {
    const kinds: ClaimKind[] = ['idem', 'dup', 'xid', 'sem', 'declined', 'dup_nudge', 'taint_nudge'];
    for (const [i, k] of kinds.entries()) {
      await seedClaim(s, O, k, 'org', '', 'charge', i + 1);
      await seedClaim(s, 'org-b', k, 'org', '', 'charge', i + 1);
    }
    await seedClaim(s, O, 'idem', 'request', 'r1', 'charge', 50);
    await seedClaim(s, O, 'idem', 'thread', 'th', 'charge', 53);
    await seedClaim(s, O, 'dup', 'thread', 'th', 'charge', 51);
    await seedClaim(s, O, 'dup', 'run', 'r1', 'charge', 52);
    await admitRun(s, O, 'r1');
    // Late reports are a window's only (`idem`): one of each window seeded here, the cross-run one among them.
    expect(await countRows(s, 'tool_call_late_reports', { org_id: O, scope_kind: 'org' })).toBe(1);
    expect(await countRows(s, 'call_claims', { org_id: O, scope_kind: 'org' })).toBe(7);
    expect(await s.toolCalls.deleteCrossRunWindow({ orgId: O, batchSize: 3 })).toEqual({ deleted: 7, batches: 3 });
    expect(await countRows(s, 'call_claims', { org_id: O, scope_kind: 'org' })).toBe(0);
    expect(await countRows(s, 'tool_call_late_reports', { org_id: O, scope_kind: 'org' })).toBe(0);
    expect(await countRows(s, 'call_claims', { org_id: O })).toBe(4);
    expect(await countRows(s, 'tool_call_late_reports', { org_id: O })).toBe(2);
    expect(await countRows(s, 'call_claims', { org_id: 'org-b' })).toBe(7);
    expect(await countRows(s, 'tool_call_late_reports', { org_id: 'org-b' })).toBe(1);
    expect(await s.toolCalls.deleteCrossRunWindow({ orgId: O })).toEqual({ deleted: 0, batches: 1 });
  }));
});

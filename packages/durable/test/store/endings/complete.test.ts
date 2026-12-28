// "complete" with its message half and THE ENDING PACKAGE at its final level, and THE EXECUTOR'S RECORD after an ending
// (plan A5b; §8 "complete", THE ENDING PACKAGE, "deliver a run's completion notice", "park and wake the executor's
// record" (g)), on every store: what the new store's rows must hold that today's suite cannot see (the rows, their
// fences, the voids by row, the claim rule over `call_claims`, the executor record's columns).
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import { hash } from '../tool-calls/fixture.js';
import { withFreshStore } from '../harness.js';
import { admitOnThread, admitRun, claimed, countRows, eachLeg, facts, rowOf, runCounts, seedLock, setCallState, setExec, setThreadState } from './fixture.js';

const O = 'org-c';
const MEM = { packages: ['memory'] } as const;
const half = (key: string, ...texts: string[]) => ({ batchKey: key, messages: texts.map((t) => ({ role: 'assistant', content: [{ type: 'text', text: t }], text: t })) });
const DUP: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };

async function msgs(s: Store, thread: string) {
  return (await s.messages.readMessages({ orgId: O, threadId: thread })).map((m) => [m.seq, m.text, m.runId]);
}

eachLeg('endings: complete', (leg, it) => {
  it('the message half: the user half (when not stored), then the produced half, numbered from `threads.next_seq`; a retry writes nothing again', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    const th = { threadId: 'th1', user: { batchKey: 'mem-user-appended:r1', messages: [{ role: 'user', content: 'hi', text: 'hi' }] }, produced: half('mem-appended:r1', 'a', 'b') };
    const out = await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, thread: th });
    expect(out).toMatchObject({ outcome: 'completed', messages: { user: { stored: true, seqFrom: 1, seqTo: 1 }, produced: { stored: true, seqFrom: 2, seqTo: 3 } } });
    expect(await msgs(s, 'th1')).toEqual([[1, 'hi', 'r1'], [2, 'a', 'r1'], [3, 'b', 'r1']]);
    expect(await rowOf(s, 'threads', { org_id: O, thread_id: 'th1' }, { next_seq: 'int' })).toEqual({ next_seq: 4 });
    // P3: the same completion again (a retry after a commit it never saw): both batches found, no row, no number used.
    expect(await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, thread: th })).toMatchObject({ outcome: 'completed', messages: { produced: { stored: false, seqFrom: 2 } } });
    expect(await countRows(s, 'messages', { org_id: O, thread_id: 'th1' })).toBe(3);
    expect(await rowOf(s, 'threads', { org_id: O, thread_id: 'th1' }, { next_seq: 'int' })).toEqual({ next_seq: 4 });
    // An empty half is a stored identity with no rows (MB13).
    const e2 = await admitOnThread(s, O, 'r2', 'th1');
    expect(await s.endings.completeRun({ orgId: O, runId: 'r2', attemptEpoch: e2, thread: { threadId: 'th1', produced: half('mem-appended:r2') } }))
      .toMatchObject({ messages: { produced: { stored: true, seqFrom: 4, seqTo: 3 } } });
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 'th1', batchKey: 'mem-appended:r2' })).toEqual({ seqFrom: 4, seqTo: 3 });
  }, MEM));

  it('refused WHOLE: a stale attempt and a thread being deleted write no message, no outcome, no count; the caller\'s lock row stays', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    await seedLock(s, O, 'r1', 'p1', 'tok');
    const th = { threadId: 'th1', produced: half('mem-appended:r1', 'a') };
    expect(await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e + 1, lockToken: 'tok', thread: th })).toEqual({ outcome: 'stale' });
    await setThreadState(s, O, 'th1', 'deleting');
    expect(await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, lockToken: 'tok', thread: th })).toEqual({ outcome: 'thread-not-live' });
    expect(await countRows(s, 'messages', { org_id: O })).toBe(0);
    expect(await countRows(s, 'message_batches', { org_id: O })).toBe(0);
    expect(await countRows(s, 'run_holds', { org_id: O, run_id: 'r1' })).toBe(1);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { outcome: 'text', ended_at: 'time', counted_once: 'bool' })).toMatchObject({ ended_at: null, counted_once: false });
    expect(await s.metrics.readOrgUsage({ orgId: O })).toBeUndefined();
    // A canceled run has its final ending: no completion over it (BL3).
    const e3 = await admitRun(s, O, 'r3');
    const { setRunState } = await import('./fixture.js');
    await setRunState(s, O, 'r3', { outcome: 'canceled', canceled: true });
    expect(await s.endings.completeRun({ orgId: O, runId: 'r3', attemptEpoch: e3 })).toEqual({ outcome: 'ended' });
  }, MEM));

  it('THE ENDING PACKAGE, final level: approval questions void, their calls and given-back calls canceled with the seat back and the slot gone, waits canceled, the recount; an executing call and an outcome question are left', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    // t1 asked before its claim (an approval: KNOWN NOT RUN); t2 seated and given back; t3 executing; t4 asked on its outcome.
    const ask = (c: ReturnType<typeof facts>, kind: 'confirm' | 'outcome', extra = {}) => s.toolCalls.askPerson({
      orgId: O, runId: 'r1', attemptEpoch: e, call: c, pass: 'before-claim', kind, needs: 'confirm', questionId: `q-${c.toolCallId}`, prompt: { p: 1 },
      sentinel: { __gnl_suspend: { toolCallId: c.toolCallId } }, denialReason: 'no', ...extra,
    } as never);
    const t1 = facts('r1', 't1');
    expect(await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: t1, maxToolCalls: 10 })).toMatchObject({ outcome: 'taken' });
    expect(await ask(t1, 'confirm')).toMatchObject({ outcome: 'asked' });
    const t2 = facts('r1', 't2');
    const h2 = await claimed(s, O, 'r1', e, t2);
    expect(await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h2, claimTtlMs: 60_000, side: DUP as SideKey & { kind: 'dup' }, toolCallId: 't2' })).toEqual({ outcome: 'claimed' });
    await setCallState(s, O, t2.callId, 'given_back');
    const t3 = facts('r1', 't3', { argsHash: hash(8) });
    await claimed(s, O, 'r1', e, t3);
    await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'w1', reason: { kind: 'resume' } });
    const before = await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int' });
    const out = await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, sides: { [t2.callId]: [DUP] } });
    expect(out).toMatchObject({ outcome: 'completed', ending: { voidedQuestions: 1, canceledWaits: 1, suspended: 0 } });
    if (out.outcome !== 'completed') throw new Error('not completed');
    expect([...out.ending.canceledCalls].sort()).toEqual([t1.callId, t2.callId].sort());
    expect(out.ending.releasedClaims).toEqual([t2.callId]);
    expect(await rowOf(s, 'tool_calls', { org_id: O, call_id: t1.callId }, { state: 'text', seat_state: 'text', claim_epoch: 'int' })).toMatchObject({ state: 'canceled', seat_state: 'none' });
    expect(await rowOf(s, 'tool_calls', { org_id: O, call_id: t3.callId }, { state: 'text' })).toEqual({ state: 'running' });
    expect(await rowOf(s, 'questions', { org_id: O, run_id: 'r1', question_id: 'q-t1' }, { status: 'text', listed: 'bool' })).toEqual({ status: 'void', listed: false });
    expect((await s.toolCalls.readSide({ orgId: O, ...DUP }))?.state).toBe('released');
    expect((await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int' }))!.seats).toBe((before!.seats as number) - 1);
    expect(await countRows(s, 'request_slots', { org_id: O, holder_call_id: t1.callId })).toBe(0);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { suspended_count: 'int', outcome: 'text' })).toEqual({ suspended_count: 0, outcome: 'completed' });
    expect(await runCounts(s, O)).toEqual({ completed: 1 });
  }));

  it('an in-doubt canceled call keeps its side rows (THE CLAIM RULE)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const t2 = facts('r1', 't2');
    const h2 = await claimed(s, O, 'r1', e, t2);
    await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h2, claimTtlMs: 60_000, side: DUP as SideKey & { kind: 'dup' }, toolCallId: 't2' });
    // A running row with no holder: in doubt (its body may have run).
    await setCallState(s, O, t2.callId, 'running');
    const out = await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, sides: { [t2.callId]: [DUP] } });
    expect(out).toMatchObject({ outcome: 'completed', ending: { canceledCalls: [t2.callId], releasedClaims: [] } });
    expect((await s.toolCalls.readSide({ orgId: O, ...DUP }))?.state).toBe('in_flight');
  }));

  it('a parked run\'s marks are cleared at the final ending; an executor\'s run goes `ending` with its holder kept and its notice owed', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await setExec(s, O, 'r1', { status: 'parked', processId: null });
    await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { exec_status: 'text', completion_owed_at: 'time' })).toEqual({ exec_status: null, completion_owed_at: null });
    const e2 = await admitRun(s, O, 'r2');
    await setExec(s, O, 'r2', { status: 'running', processId: 'p1', holdId: 'x1' });
    expect(await s.endings.completeRun({ orgId: O, runId: 'r2', attemptEpoch: e2 })).toMatchObject({ outcome: 'completed', owed: true });
    const c = (await s.endings.readCompletion({ orgId: O, runId: 'r2' }))!;
    expect(c).toMatchObject({ execStatus: 'ending', holderProcessId: 'p1', holderHoldId: 'x1', outcome: 'completed', deliveredAtMs: null });
    expect(c.owedAtMs).not.toBeNull();
    // A fail of an executor's run owes its notice too (level 1).
    const e3 = await admitRun(s, O, 'r3');
    await setExec(s, O, 'r3', { status: 'running', processId: 'p1', holdId: 'x3' });
    await s.steps.failRun({ orgId: O, runId: 'r3', attemptEpoch: e3, error: { error: 'x' } });
    expect(await s.endings.readCompletion({ orgId: O, runId: 'r3' })).toMatchObject({ execStatus: 'ending', holderHoldId: 'x3' });
    expect((await s.endings.pickOwedEndings({ orgId: O })).map((x) => x.runId).sort()).toEqual(['r2', 'r3']);
  }));
});

eachLeg('endings: the executor\'s record after an ending', (leg, it) => {
  const owed = async (s: Store, run: string, hold = 'x1') => {
    const e = await admitRun(s, O, run);
    await setExec(s, O, run, { status: 'running', processId: 'p1', holdId: hold });
    await s.endings.completeRun({ orgId: O, runId: run, attemptEpoch: e });
    return e;
  };

  it('THE CLEAR by the holder\'s own hold: delivered marked, the record\'s columns back to none; another hold clears nothing', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1');
    expect(await s.endings.finishEnding({ orgId: O, runId: 'r1', holdId: 'other', delivered: true })).toBe('not-holder');
    expect(await s.endings.finishEnding({ orgId: O, runId: 'r1', holdId: 'x1', delivered: true })).toBe('cleared');
    const c = (await s.endings.readCompletion({ orgId: O, runId: 'r1' }))!;
    expect(c).toMatchObject({ execStatus: null, holderProcessId: null, holderHoldId: null, owedAtMs: null });
    expect(c.deliveredAtMs).not.toBeNull();
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { exec_last_holder: 'text', awaits_person: 'bool', awaits_woken: 'bool', events_from_seq: 'int' }))
      .toEqual({ exec_last_holder: null, awaits_person: false, awaits_woken: false, events_from_seq: null });
    expect(await s.endings.pickOwedEndings({ orgId: O })).toEqual([]);
  }));

  it('THE GIVE-BACK keeps `ending` and the owed mark; the pass takes a row with no holder at once, and a dead holder\'s only by its process', () => withFreshStore(leg, async (s) => {
    const e = await owed(s, 'r1');
    expect(await s.endings.giveBackEnding({ orgId: O, runId: 'r1', holdId: 'x1' })).toBe('given-back');
    const given = (await s.endings.readCompletion({ orgId: O, runId: 'r1' }))!;
    expect(given).toMatchObject({ execStatus: 'ending', holderHoldId: null });
    expect(given.endedAt).not.toBeNull();
    const [o] = await s.endings.pickOwedEndings({ orgId: O });
    expect(o).toMatchObject({ runId: 'r1', holderProcessId: null, attemptEpoch: e });
    expect(await s.endings.takeOverEnding({ orgId: O, runId: 'r1', seenEpoch: e, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'y' } })).toEqual({ outcome: 'lost' });
    expect(await s.endings.takeOverEnding({ orgId: O, runId: 'r1', seenEpoch: e, from: { noHolder: true }, holder: { processId: 'p2', holdId: 'y' } })).toEqual({ outcome: 'taken', attemptEpoch: e + 1, ended: 'completed', endedAt: given.endedAt });
    expect(await s.endings.readCompletion({ orgId: O, runId: 'r1' })).toMatchObject({ execStatus: 'ending', holderProcessId: 'p2', holderHoldId: 'y', attemptEpoch: e + 1 });
    // The old holder's late clear lands on nothing (no notice twice while a holder lives: the taker clears).
    expect(await s.endings.finishEnding({ orgId: O, runId: 'r1', holdId: 'x1', delivered: true })).toBe('not-holder');
    expect(await s.endings.finishEnding({ orgId: O, runId: 'r1', holdId: 'y', delivered: true })).toBe('cleared');
    // A dead holder's row by its process: `p1` named while another holds it is lost.
    const e2 = await owed(s, 'r2', 'x2');
    expect(await s.endings.takeOverEnding({ orgId: O, runId: 'r2', seenEpoch: e2, from: { deadProcessId: 'p9' }, holder: { processId: 'p2', holdId: 'z' } })).toEqual({ outcome: 'lost' });
    expect(await s.endings.takeOverEnding({ orgId: O, runId: 'r2', seenEpoch: e2, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'z' } })).toMatchObject({ outcome: 'taken' });
    // A write after the ending never makes the run young (PL63a).
    const ended = await rowOf(s, 'runs', { org_id: O, run_id: 'r2' }, { last_activity_at: 'time' });
    await s.endings.finishEnding({ orgId: O, runId: 'r2', holdId: 'z', delivered: true });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r2' }, { last_activity_at: 'time' })).toEqual(ended);
  }));

  it('organizations are apart: another organization\'s port neither reads nor clears the owed ending', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1');
    expect(await s.endings.pickOwedEndings({ orgId: 'org-other' })).toEqual([]);
    expect(await s.endings.finishEnding({ orgId: 'org-other', runId: 'r1', holdId: 'x1', delivered: true })).toBe('no-run');
    expect(await s.endings.readCompletion({ orgId: O, runId: 'r1' })).toMatchObject({ execStatus: 'ending' });
  }));
});

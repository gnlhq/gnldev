// Crash at every statement of each call-mode write path that commits a fact, on every store (plan §2.8 "Crash"; A4
// DONE "crash between the effect and its record"), by the pattern of admission/crash.test.ts: THE STORE LAYER'S FAULT
// INJECTION stops the operation at statement N, before it is sent (`throw`) or after the server ran it (`throw-after`),
// for EVERY N of the path; the store is closed and the database reopened (as after a SIGKILL), and the invariant is
// read: nothing of the operation is there (every row it writes reads as before the call), and the same call then
// succeeds once with exactly N statements. N is RECORDED per store from the same call on the same path, in a scratch
// organization prepared the same way; the kill at N + 1 must not fire.
import { expect, vi } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Holder } from '../../../src/store/tool-calls/types.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { admitRun, claimed, countRows, eachLeg, facts, rowOf, runCounts } from './fixture.js';

const askT1 = (s: Store, orgId: string, c: Ctx, extra: Record<string, unknown> = {}) => s.toolCalls.askPerson({
  orgId, runId: RUN, attemptEpoch: c.epoch, call: facts(RUN, 't1'), pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'q1',
  prompt: { title: 'ok?' }, sentinel: { __gnl_suspend: { toolCallId: 't1', toolName: 'charge', kind: 'confirm' } }, denialReason: 'Confirmation denied.', ...extra,
});

const RUN = 'c-run';
const TH = 'c-thread';

interface Ctx { epoch: number; holder?: Holder }
interface Path {
  readonly name: string;
  readonly op: string;
  prepare(s: Store, orgId: string): Promise<Ctx>;
  call(s: Store, orgId: string, c: Ctx): Promise<unknown>;
  /** What a successful call answers. */
  readonly answer: unknown;
  readonly atLeast: number;
}

/** Everything a call-mode write path writes, as one value (equal before the call and after a killed one). */
async function snapshot(s: Store, orgId: string): Promise<unknown> {
  const callId = `c-${RUN}-t1`;
  return {
    call: await rowOf(s, 'tool_calls', { org_id: orgId, call_id: callId }, { state: 'text', claim_epoch: 'int', attempt: 'int', ord: 'int', seat_state: 'text', holder_hold_id: 'text', event_seq: 'int', result: 'text', error: 'text' }),
    run: await rowOf(s, 'runs', { org_id: orgId, run_id: RUN }, { next_ord: 'int', tool_calls: 'int', succeeded_tool_calls: 'int', suspended_count: 'int' }),
    totals: await rowOf(s, 'request_totals', { org_id: orgId, request_root_id: RUN }, { seats: 'int', succeeded_tool_calls: 'int', slot_version: 'int' }),
    slots: await countRows(s, 'request_slots', { org_id: orgId }),
    events: await countRows(s, 'run_events', { org_id: orgId }),
    taints: await countRows(s, 'run_taints', { org_id: orgId }),
    thread: await rowOf(s, 'threads', { org_id: orgId, thread_id: TH }, { taint_tool_call_id: 'text' }),
    late: await countRows(s, 'tool_call_late_reports', { org_id: orgId }),
    questions: await s.toolCalls.readQuestions({ orgId, runId: RUN, callAddress: `${RUN}:tool:t1` }),
    denials: await countRows(s, 'call_denials', { org_id: orgId }),
    counts: await runCounts(s, orgId),
  };
}

const seated = async (s: Store, orgId: string): Promise<Ctx> => {
  const epoch = await admitRun(s, orgId, RUN, { threadId: TH });
  await s.toolCalls.takeSeat({ orgId, runId: RUN, attemptEpoch: epoch, call: facts(RUN, 't1'), maxToolCalls: 10 });
  await s.toolCalls.takeSlot({ orgId, runId: RUN, attemptEpoch: epoch, callId: `c-${RUN}-t1`, requestRootId: RUN, maxConcurrency: 10, claimTtlMs: 60_000 });
  return { epoch };
};
const holding = async (s: Store, orgId: string): Promise<Ctx> => {
  const c = await seated(s, orgId);
  return { ...c, holder: await claimed(s, orgId, RUN, c.epoch, facts(RUN, 't1')) };
};

const PATHS: readonly Path[] = [
  { name: 'a seat', op: 'toolCalls.takeSeat', atLeast: 3, answer: { outcome: 'taken' },
    prepare: async (s, o) => ({ epoch: await admitRun(s, o, RUN, { threadId: TH }) }),
    call: (s, o, c) => s.toolCalls.takeSeat({ orgId: o, runId: RUN, attemptEpoch: c.epoch, call: facts(RUN, 't1'), maxToolCalls: 10 }) },
  { name: 'a slot', op: 'toolCalls.takeSlot', atLeast: 4, answer: { outcome: 'taken' },
    prepare: async (s, o) => ({ epoch: await admitRun(s, o, RUN, { threadId: TH }) }),
    call: (s, o, c) => s.toolCalls.takeSlot({ orgId: o, runId: RUN, attemptEpoch: c.epoch, callId: `c-${RUN}-t1`, requestRootId: RUN, maxConcurrency: 10, claimTtlMs: 60_000 }) },
  { name: 'a claim over the seat\'s row', op: 'toolCalls.takeClaim', atLeast: 3, answer: { outcome: 'taken', ord: 1 },
    prepare: seated,
    call: (s, o, c) => s.toolCalls.takeClaim({ orgId: o, runId: RUN, attemptEpoch: c.epoch, call: facts(RUN, 't1'), claimTtlMs: 60_000, holdId: 'h1' }) },
  { name: 'a success\'s fact (the seat counted, the slot deleted)', op: 'toolCalls.endCall', atLeast: 4, answer: { outcome: 'written', counted: true },
    prepare: holding,
    call: (s, o, c) => s.toolCalls.endCall({ orgId: o, runId: RUN, holder: c.holder!, ending: { state: 'succeeded', result: { ok: true } } }) },
  { name: 'a give-back', op: 'toolCalls.giveBack', atLeast: 4, answer: { outcome: 'given-back' },
    prepare: holding,
    call: (s, o, c) => s.toolCalls.giveBack({ orgId: o, runId: RUN, holder: c.holder! }) },
  { name: 'the holder\'s half (the event and the display counter)', op: 'toolCalls.recordSettledEvent', atLeast: 4, answer: { outcome: 'appended' },
    prepare: async (s, o) => { const c = await holding(s, o); await s.toolCalls.endCall({ orgId: o, runId: RUN, holder: c.holder!, ending: { state: 'succeeded', result: 1 } }); return c; },
    call: (s, o, c) => s.toolCalls.recordSettledEvent({ orgId: o, runId: RUN, attemptEpoch: c.epoch, callId: `c-${RUN}-t1`, seq: 1, event: { kind: 'tool-result' } }) },
  { name: 'a question before the claim (the call\'s first write, the run suspended)', op: 'toolCalls.askPerson', atLeast: 5, answer: { outcome: 'asked', questionNo: 1, ord: 1 },
    prepare: async (s, o) => ({ epoch: await admitRun(s, o, RUN, { threadId: TH }) }),
    call: (s, o, c) => askT1(s, o, c) },
  { name: 'a question at gate 8 (the seat and slot back)', op: 'toolCalls.askPerson', atLeast: 6, answer: { outcome: 'asked', questionNo: 1, ord: 1 },
    prepare: holding,
    call: (s, o, c) => askT1(s, o, c, { pass: 'gate8', holder: c.holder }) },
  { name: 'an answer to a pending question (a parked run woken)', op: 'toolCalls.answerQuestion', atLeast: 3, answer: { outcome: 'answered' },
    prepare: async (s, o) => { const c = { epoch: await admitRun(s, o, RUN, { threadId: TH }) }; await askT1(s, o, c); return c; },
    call: (s, o) => s.toolCalls.answerQuestion({ orgId: o, runId: RUN, call: facts(RUN, 't1'), decision: true, answeredBy: 'pat', answeredAs: 'confirm' }) },
  { name: 'a refusal at the resume (the run out of suspended)', op: 'toolCalls.refuseSuspended', atLeast: 4, answer: 'denied',
    prepare: async (s, o) => { const c = { epoch: await admitRun(s, o, RUN, { threadId: TH }) }; await askT1(s, o, c); return c; },
    call: (s, o) => s.toolCalls.refuseSuspended({ orgId: o, runId: RUN, callId: `c-${RUN}-t1`, result: { __denied: true, reason: 'no' } }) },
  { name: 'a taint with the thread\'s mark', op: 'toolCalls.recordTaint', atLeast: 3, answer: { run: 'written', thread: 'written', direct: 'written' },
    prepare: async (s, o) => ({ epoch: await admitRun(s, o, RUN, { threadId: TH }) }),
    call: (s, o) => s.toolCalls.recordTaint({ orgId: o, runId: RUN, source: 'tool', toolCallId: 't1', toolName: 'fetch', threadId: TH }) },
];

async function killAtEveryStatement(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  // The taint's three failed attempts are said loudly (today's discipline); the test keeps the log quiet.
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try { await killEach(target, path, mode); } finally { quiet.mockRestore(); }
}

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  let ctx = await path.prepare(r.store, scratch);
  let m = r.mark();
  expect(await path.call(r.store, scratch, ctx)).toEqual(typeof path.answer === 'string' ? path.answer : expect.objectContaining(path.answer as object));
  const N = r.since(path.op, m).length;
  expect(N).toBeGreaterThanOrEqual(path.atLeast);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    ctx = await path.prepare(r.store, org);
    const before = await snapshot(r.store, org);
    // recordTaint retries its whole write three times (today's discipline): the kill is armed at statement n of every attempt (each issued n).
    const times = path.op === 'toolCalls.recordTaint' ? 3 : 1;
    for (let k = 0; k < times; k++) r.arm({ operation: path.op, statement: n * (k + 1), mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org, ctx).then((value) => ({ value }), (error: unknown) => ({ error }));
    const failedTaint = 'value' in out && (out.value as { run?: string }).run === 'failed';
    if ('value' in out && !failedTaint) {
      expect(n - 1, `the kill at ${n} did not fire: the path has ${r.since(path.op, m).length} statements, recorded ${N}`).toBe(N);
      expect(r.since(path.op, m)).toHaveLength(N);
      expect(out.value).toEqual(typeof path.answer === 'string' ? path.answer : expect.objectContaining(path.answer as object));
      break;
    }
    if ('error' in out) expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    expect(await snapshot(r.store, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual(before);
    m = r.mark();
    expect(await path.call(r.store, org, ctx)).toEqual(typeof path.answer === 'string' ? path.answer : expect.objectContaining(path.answer as object));
    expect(r.since(path.op, m), `the path run again after the kill at ${n}`).toHaveLength(N);
  }
  await r.store.close();
}

eachLeg('tool calls crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing; the call then succeeds once`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killAtEveryStatement(await leg.fresh(), path, mode);
      }, 300_000);
    }
  }
});

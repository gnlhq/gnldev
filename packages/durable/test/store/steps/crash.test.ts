// Crash at every statement of each write of plan A5a that commits a fact, on every store (plan §2.8 "Crash"), by the
// pattern of tool-calls/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before it
// is sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the store is closed and the
// database reopened (as after a SIGKILL), and the invariant is read: nothing of the operation is there, and the same
// call then succeeds once with exactly N statements. N is RECORDED per store from the same call on the same path, in a
// scratch organization prepared the same way; the kill at N + 1 must not fire. The outcome write is a statement of
// "fail" and "resume a failed run": a kill there rolls its caller back whole (B34).
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { admitRun, answerRecord, copyRecord, countRows, eachLeg, emit, rowOf, runCounts, seedLock, setExec, spend } from './fixture.js';

const RUN = 'k-run';
interface Ctx { epoch: number }
interface Path {
  readonly name: string;
  readonly op: string;
  prepare(s: Store, orgId: string): Promise<Ctx>;
  call(s: Store, orgId: string, c: Ctx): Promise<unknown>;
  readonly answer: object;
  /** The fewest statements the path makes; where a store makes fewer than the others, its own minimum. */
  readonly atLeast: number | { readonly mongodb: number; readonly others: number };
}

async function snapshot(s: Store, orgId: string): Promise<unknown> {
  return {
    step: await rowOf(s, 'steps', { org_id: orgId, owner_kind: 'run', owner_id: RUN, step_key: 'model:0' }, { state: 'text', attempts: 'int', holder_hold_id: 'text', payload: 'json', partial: 'bool', estimate_charged: 'bool', ord: 'int', event_seq: 'int', answered_hold_id: 'text' }),
    run: await rowOf(s, 'runs', { org_id: orgId, run_id: RUN }, {
      next_ord: 'int', model_steps: 'int', input_tokens: 'int', output_tokens: 'int', total_tokens: 'int', cost_usd: 'text', attempt_epoch: 'int', exec_status: 'text', holder_process_id: 'text',
      exec_last_holder: 'text', outcome: 'text', ended_at: 'time', outcome_error: 'json', awaits_call_id: 'text',
    }),
    totals: await rowOf(s, 'request_totals', { org_id: orgId, request_root_id: RUN }, { total_tokens: 'int', cost_usd: 'text' }),
    late: await countRows(s, 'step_late_reports', { org_id: orgId }),
    events: await countRows(s, 'run_events', { org_id: orgId }),
    waits: await s.steps.readWaits({ orgId, runId: RUN }),
    holds: await countRows(s, 'run_holds', { org_id: orgId }),
    feed: await countRows(s, 'run_changes', { org_id: orgId }),
    counts: await runCounts(s, orgId),
  };
}

const admitted = async (s: Store, o: string): Promise<Ctx> => ({ epoch: await admitRun(s, o, RUN) });
const claimedStep = async (s: Store, o: string): Promise<Ctx> => {
  const c = await admitted(s, o);
  await s.steps.claimModelStep({ orgId: o, runId: RUN, step: 0, attemptEpoch: c.epoch, holdId: 'h1' });
  return c;
};
const holding = async (s: Store, o: string): Promise<Ctx> => {
  const c = await admitted(s, o);
  await setExec(s, o, RUN, { status: 'running', processId: 'p1', holdId: 'x1' });
  return c;
};
const answer = (s: Store, o: string, c: Ctx, holdId: string, claimNo = 1) =>
  s.steps.answerModelStep({ orgId: o, runId: RUN, step: 0, holdId, attemptEpoch: c.epoch, claimNo, record: answerRecord(holdId), spend: spend(4), event: { seq: 1, event: { kind: 'step' } } });

const PATHS: readonly Path[] = [
  // MongoDB: the claim of a new step is ONE statement (an upsert that makes the row, or fences the one there) after the run's read: 2; the SQL stores read the step, then insert it: 3.
  { name: 'a model step\'s claim (the row inserted)', op: 'steps.claimModelStep', atLeast: { mongodb: 2, others: 3 }, answer: { outcome: 'taken' }, prepare: admitted,
    call: (s, o, c) => s.steps.claimModelStep({ orgId: o, runId: RUN, step: 0, attemptEpoch: c.epoch, holdId: 'h1' }) },
  { name: 'the first partial copy (`ord`, `model_steps`, the feed)', op: 'steps.recordPartialCopy', atLeast: 5, answer: { outcome: 'written', first: true }, prepare: claimedStep,
    call: (s, o) => s.steps.recordPartialCopy({ orgId: o, runId: RUN, step: 0, holdId: 'h1', record: copyRecord('t1') }) },
  { name: 'the winner\'s answer (counters, the event, the request\'s totals, the feed)', op: 'steps.answerModelStep', atLeast: 8, answer: { outcome: 'won', event: 'appended' }, prepare: claimedStep,
    call: (s, o, c) => answer(s, o, c, 'h1') },
  { name: 'a loser\'s answer (its late-report row, its spend once)', op: 'steps.answerModelStep', atLeast: 6, answer: { outcome: 'lost', counted: true },
    prepare: async (s, o) => { const c = await claimedStep(s, o); await answer(s, o, c, 'h0', 9); return c; },
    call: (s, o, c) => answer(s, o, c, 'h1') },
  { name: 'THE CHARGE of a partial record', op: 'steps.chargePartialEstimate', atLeast: 6, answer: { outcome: 'charged' },
    prepare: async (s, o) => { const c = await claimedStep(s, o); await s.steps.recordPartialCopy({ orgId: o, runId: RUN, step: 0, holdId: 'h1', record: copyRecord('t1') }); return c; },
    call: (s, o) => s.steps.chargePartialEstimate({ orgId: o, runId: RUN, step: 0 }) },
  { name: 'a wait that parks the run', op: 'steps.suspendStep', atLeast: 4, answer: { outcome: 'waiting', parked: true }, prepare: holding,
    call: (s, o, c) => s.steps.suspendStep({ orgId: o, runId: RUN, attemptEpoch: c.epoch, waitKey: 'outcome:c1', reason: { kind: 'outcome' }, park: { kind: 'outcome', processId: 'p1', callId: 'c1', person: true } }) },
  { name: 'a wait woken', op: 'steps.markWaitWoken', atLeast: 2, answer: { outcome: 'woken' },
    prepare: async (s, o) => { const c = await admitted(s, o); await s.steps.suspendStep({ orgId: o, runId: RUN, attemptEpoch: c.epoch, waitKey: 'w', reason: { kind: 'resume' } }); return c; },
    call: async (s, o) => ({ outcome: await s.steps.markWaitWoken({ orgId: o, runId: RUN, waitKey: 'w', suspendSeq: 0 }) }) },
  { name: 'a takeover of a released row', op: 'steps.takeOver', atLeast: 4, answer: { outcome: 'taken' },
    prepare: async (s, o) => { const c = await holding(s, o); await emit(s, o, RUN, 1); await s.steps.releaseExecution({ orgId: o, runId: RUN, attemptEpoch: c.epoch, processId: 'p1' }); return c; },
    call: (s, o, c) => s.steps.takeOver({ orgId: o, runId: RUN, seenEpoch: c.epoch, from: { released: true }, holder: { processId: 'p2', holdId: 'h2' } }) },
  { name: 'a release', op: 'steps.releaseExecution', atLeast: 3, answer: { outcome: 'released' }, prepare: holding,
    call: async (s, o, c) => ({ outcome: await s.steps.releaseExecution({ orgId: o, runId: RUN, attemptEpoch: c.epoch, processId: 'p1' }) }) },
  { name: 'a fail (the lock row, the outcome write, the count, the feed)', op: 'steps.failRun', atLeast: 5, answer: { outcome: 'failed' },
    prepare: async (s, o) => { const c = await admitted(s, o); await seedLock(s, o, RUN, 'p1', 'tok'); return c; },
    call: (s, o, c) => s.steps.failRun({ orgId: o, runId: RUN, attemptEpoch: c.epoch, error: { error: 'boom' }, lockToken: 'tok' }) },
  { name: 'a resume of a failed run (the lock, the outcome write, the count, the feed)', op: 'steps.resumeFailedRun', atLeast: 5, answer: { outcome: 'resumed' },
    prepare: async (s, o) => { const c = await admitted(s, o); await s.steps.failRun({ orgId: o, runId: RUN, attemptEpoch: c.epoch, error: { error: 'boom' } }); return c; },
    call: (s, o) => s.steps.resumeFailedRun({ orgId: o, runId: RUN, holder: { processId: 'p2', holdId: 'h2' }, lock: { owner: 'o', token: 't2', ttlMs: 60_000 } }) },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  let ctx = await path.prepare(r.store, scratch);
  let m = r.mark();
  expect(await path.call(r.store, scratch, ctx)).toEqual(expect.objectContaining(path.answer));
  const N = r.since(path.op, m).length;
  const least = typeof path.atLeast === 'number' ? path.atLeast : target.leg.name === 'mongodb' ? path.atLeast.mongodb : path.atLeast.others;
  expect(N).toBeGreaterThanOrEqual(least);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    ctx = await path.prepare(r.store, org);
    const before = await snapshot(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org, ctx).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: the path has ${r.since(path.op, m).length} statements, recorded ${N}`).toBe(N);
      expect(r.since(path.op, m)).toHaveLength(N);
      expect(out.value).toEqual(expect.objectContaining(path.answer));
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    expect(await snapshot(r.store, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual(before);
    m = r.mark();
    expect(await path.call(r.store, org, ctx)).toEqual(expect.objectContaining(path.answer));
    expect(r.since(path.op, m), `the path run again after the kill at ${n}`).toHaveLength(N);
  }
  await r.store.close();
}

eachLeg('steps crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing; the call then succeeds once`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 300_000);
    }
  }
});

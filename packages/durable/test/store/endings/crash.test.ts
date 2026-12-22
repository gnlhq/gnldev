// Crash at every statement of each write of plan A5b that commits a fact, on every store (plan §2.8 "Crash"), by the
// pattern of steps/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before it is
// sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the store is closed and the
// database reopened (as after a SIGKILL), and the invariant is read: nothing of the operation is there, and the same
// call then succeeds once with exactly N statements. N is RECORDED per store from the same call on the same path, in a
// scratch organization prepared the same way; the kill at N + 1 must not fire.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { admitOnThread, answerRecord, countRows, eachLeg, facts, moveCountedDay, rowOf, runCounts, seedLock, setExec, spend } from './fixture.js';

const RUN = 'k-run';
const MEM = { packages: ['memory'] } as const;
interface Ctx { epoch: number }
interface Path {
  readonly name: string;
  readonly op: string;
  prepare(s: Store, orgId: string): Promise<Ctx>;
  call(s: Store, orgId: string, c: Ctx): Promise<unknown>;
  readonly answer: object;
  readonly atLeast: number;
}

async function snapshot(s: Store, orgId: string): Promise<unknown> {
  return {
    run: await rowOf(s, 'runs', { org_id: orgId, run_id: RUN }, {
      outcome: 'text', ended_at: 'time', exec_status: 'text', holder_hold_id: 'text', holder_process_id: 'text', attempt_epoch: 'int', completion_owed_at: 'time', completion_delivered_at: 'time',
      counted_once: 'bool', counted_outcome: 'text', counted_day: 'text', counted_total_tokens: 'int', suspended_count: 'int', scores_counted_at: 'time', user_append_state: 'text',
    }),
    details: await rowOf(s, 'run_details', { org_id: orgId, run_id: RUN }, { input: 'json', input_at: 'time' }),
    thread: await rowOf(s, 'threads', { org_id: orgId, thread_id: 'th' }, { next_seq: 'int', title: 'text' }),
    messages: await countRows(s, 'messages', { org_id: orgId }),
    batches: await countRows(s, 'message_batches', { org_id: orgId }),
    calls: await countRows(s, 'tool_calls', { org_id: orgId, state: 'canceled' }),
    questions: await countRows(s, 'questions', { org_id: orgId, status: 'void' }),
    holds: await countRows(s, 'run_holds', { org_id: orgId }),
    stats: await s.metrics.readDailyStats({ orgId }),
    scores: await s.metrics.readDailyScores({ orgId }),
    usage: await s.metrics.readOrgUsage({ orgId }),
    feed: await countRows(s, 'run_changes', { org_id: orgId }),
    counts: await runCounts(s, orgId),
  };
}

/** A run on its thread, held by an executor, with a spent step, a caller's lock and a call asked before its claim. */
const busy = async (s: Store, o: string): Promise<Ctx> => {
  const epoch = await admitOnThread(s, o, RUN, 'th');
  await setExec(s, o, RUN, { status: 'running', processId: 'p1', holdId: 'x1' });
  await seedLock(s, o, RUN, 'p1', 'tok');
  await s.steps.claimModelStep({ orgId: o, runId: RUN, step: 0, attemptEpoch: epoch, holdId: 'h' });
  await s.steps.answerModelStep({ orgId: o, runId: RUN, step: 0, holdId: 'h', attemptEpoch: epoch, claimNo: 1, record: answerRecord('a'), spend: spend(3) });
  const c = facts(RUN, 't1');
  await s.toolCalls.takeSeat({ orgId: o, runId: RUN, attemptEpoch: epoch, call: c, maxToolCalls: 5 });
  await s.toolCalls.askPerson({ orgId: o, runId: RUN, attemptEpoch: epoch, call: c, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'q1', prompt: {}, sentinel: {}, denialReason: 'no' } as never);
  return { epoch };
};
const complete = (s: Store, o: string, c: Ctx) => s.endings.completeRun({
  orgId: o, runId: RUN, attemptEpoch: c.epoch, lockToken: 'tok',
  thread: { threadId: 'th', user: { batchKey: `mem-user-appended:${RUN}`, messages: [{ role: 'user', content: 'q' }] }, produced: { batchKey: `mem-appended:${RUN}`, messages: [{ role: 'assistant', content: 'a', text: 'a' }] } },
});
const ended = async (s: Store, o: string): Promise<Ctx> => {
  const c = await busy(s, o);
  await complete(s, o, c);
  return c;
};

const PATHS: readonly Path[] = [
  { name: 'complete (the lock row, the messages, the outcome, the final level, the executor\'s record, the counts, the feed)', op: 'endings.completeRun', atLeast: 20, answer: { outcome: 'completed', owed: true },
    prepare: busy, call: complete },
  { name: 'a later completion that moves the run from `failed` on an earlier day (five counter rows)', op: 'endings.completeRun', atLeast: 12, answer: { outcome: 'completed' },
    prepare: async (s, o) => {
      const epoch = await admitOnThread(s, o, RUN, 'th');
      await s.steps.failRun({ orgId: o, runId: RUN, attemptEpoch: epoch, error: { error: 'x' } });
      await moveCountedDay(s, o, RUN, '2026-01-01');
      const r = await s.steps.resumeFailedRun({ orgId: o, runId: RUN });
      return { epoch: (r as { attemptEpoch: number }).attemptEpoch };
    },
    call: (s, o, c) => s.endings.completeRun({ orgId: o, runId: RUN, attemptEpoch: c.epoch }) },
  { name: 'the write-ahead (the batch, the messages, the thread, the freeze)', op: 'messages.writeAhead', atLeast: 6, answer: { outcome: 'stored', frozen: true },
    prepare: async (s, o) => ({ epoch: await admitOnThread(s, o, RUN, 'th') }),
    call: (s, o, c) => s.messages.writeAhead({ orgId: o, runId: RUN, attemptEpoch: c.epoch, threadId: 'th', title: 't', user: { batchKey: `mem-user-appended:${RUN}`, messages: [{ role: 'user', content: 'q' }, { role: 'user', content: 'r' }] }, freeze: { input: { m: 1 } } }) },
  { name: 'an append marker\'s claim', op: 'messages.claimAppend', atLeast: 3, answer: { outcome: 'claimed' },
    prepare: async (s, o) => ({ epoch: await admitOnThread(s, o, RUN, 'th') }),
    call: async (s, o, c) => ({ outcome: await s.messages.claimAppend({ orgId: o, runId: RUN, attemptEpoch: c.epoch, half: 'user' }) }) },
  { name: 'THE CLEAR with the delivered mark', op: 'endings.finishEnding', atLeast: 4, answer: { outcome: 'cleared' }, prepare: ended,
    call: async (s, o) => ({ outcome: await s.endings.finishEnding({ orgId: o, runId: RUN, holdId: 'x1', delivered: true }) }) },
  { name: 'THE GIVE-BACK', op: 'endings.giveBackEnding', atLeast: 3, answer: { outcome: 'given-back' }, prepare: ended,
    call: async (s, o) => ({ outcome: await s.endings.giveBackEnding({ orgId: o, runId: RUN, holdId: 'x1' }) }) },
  { name: 'the pass\'s takeover of an `ending` row', op: 'endings.takeOverEnding', atLeast: 3, answer: { outcome: 'taken' }, prepare: ended,
    call: (s, o, c) => s.endings.takeOverEnding({ orgId: o, runId: RUN, seenEpoch: c.epoch, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'y' } }) },
  { name: 'a run\'s scores (the claim and the three rows)', op: 'metrics.countRunScores', atLeast: 6, answer: { outcome: 'counted' }, prepare: ended,
    call: async (s, o) => ({ outcome: await s.metrics.countRunScores({ orgId: o, runId: RUN, scores: { q: 0.4, r: 1 } }) }) },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target, MEM);
  const scratch = `${mode}-scratch`;
  let ctx = await path.prepare(r.store, scratch);
  let m = r.mark();
  expect(await path.call(r.store, scratch, ctx)).toEqual(expect.objectContaining(path.answer));
  const N = r.since(path.op, m).length;
  expect(N).toBeGreaterThanOrEqual(path.atLeast);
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
    r = await openRecorded(target, MEM);
    expect(await snapshot(r.store, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual(before);
    m = r.mark();
    expect(await path.call(r.store, org, ctx)).toEqual(expect.objectContaining(path.answer));
    expect(r.since(path.op, m), `the path run again after the kill at ${n}`).toHaveLength(N);
  }
  await r.store.close();
}

eachLeg('endings crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing; the call then succeeds once`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 600_000);
    }
  }
});

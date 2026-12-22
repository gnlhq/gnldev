// "read a run" on every store (plan A5a THE RUN READ, PL49, PL57c; §9f item 6 THE ENTRY SHAPE): the run's model steps
// and its calls merged by `ord`, today's FIRST-WRITE order, calls that no step names included; a call whose `ord` is
// NULL is not returned. Re-expresses durable/test/readrun-write-order.test.ts "every record in one millisecond: write
// order" over rows the new store's own writes made.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { admitRun, answerRecord, claimed, copyRecord, eachLeg, facts } from './fixture.js';

const O = 'org-a';

eachLeg('steps: read a run', (leg, it) => {
  it('model steps and calls in first-write order (`ord`), `seq` the index; a seated call with no first write is not returned; a copy keeps its place', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    const write: string[] = [];
    // step 0 answered, its call t0 claimed and settled, step 1 streamed (a copy first), a call no step names, step 1 final.
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 0, attemptEpoch: e, holdId: 'm0' });
    await s.steps.answerModelStep({ orgId: O, runId: 'r', step: 0, holdId: 'm0', attemptEpoch: e, claimNo: 1, record: answerRecord('a0') });
    write.push('r:model:0');
    const h0 = await claimed(s, O, 'r', e, facts('r', 't0'));
    await s.toolCalls.endCall({ orgId: O, runId: 'r', holder: h0, ending: { state: 'succeeded', result: { ok: 0 } } });
    write.push('r:tool:t0');
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 1, attemptEpoch: e, holdId: 'm1' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r', step: 1, holdId: 'm1', record: copyRecord('t1') });
    write.push('r:model:1');
    // A seat taken at gate 5 and no first write: `ord` NULL, no entry (today no record, durable-tool.ts:3116-3140).
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r', attemptEpoch: e, call: facts('r', 'seat-only'), maxToolCalls: 10 });
    const h1 = await claimed(s, O, 'r', e, facts('r', 't1'));
    write.push('r:tool:t1');
    await s.steps.answerModelStep({ orgId: O, runId: 'r', step: 1, holdId: 'm1', attemptEpoch: e, claimNo: 1, record: answerRecord('a1') });
    await s.toolCalls.endCall({ orgId: O, runId: 'r', holder: h1, ending: { state: 'failed', error: 'nope' } });
    const entries = await s.steps.readRun({ orgId: O, runId: 'r' });
    expect(entries.map((x) => x.key)).toEqual(write);
    expect(entries.map((x) => x.seq)).toEqual([0, 1, 2, 3]);
    expect(entries.map((x) => x.kind)).toEqual(['model', 'tool', 'model', 'tool']);
    // The final record replaced the copy at its place.
    expect(entries[2]!.value).toEqual(answerRecord('a1'));
    expect(entries[0]!.ts).toEqual(expect.any(Number));
    // THE ENTRY SHAPE: a succeeded call's status, output, hash, tool and its own lists; a failed call's error and flag.
    expect(entries[1]!.value).toEqual({ status: 'succeeded', toolName: 'charge', output: { ok: 0 }, argsHash: '0000000000000007', resolvedToolCallIds: ['t0'], resolvedBy: [{ runId: 'r', toolCallId: 't0' }], attempts: 1 });
    expect(entries[3]!.value).toMatchObject({ status: 'failed', error: 'nope', sideEffect: true, toolName: 'charge', attempts: 1 });
    expect(entries[3]!.value).not.toHaveProperty('output');
    // Another organization's run of the same id reads nothing of this one.
    expect(await s.steps.readRun({ orgId: 'org-b', runId: 'r' })).toEqual([]);
  }));

  it('a running call\'s entry carries `startedAt` and `claimTtlMs`; an answered step of another run is not this run\'s', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    await claimed(s, O, 'r', e, facts('r', 't0'), 30_000);
    const e2 = await admitRun(s, O, 'other');
    await s.steps.claimModelStep({ orgId: O, runId: 'other', step: 0, attemptEpoch: e2, holdId: 'm' });
    await s.steps.answerModelStep({ orgId: O, runId: 'other', step: 0, holdId: 'm', attemptEpoch: e2, claimNo: 1, record: answerRecord('x') });
    const [only, ...rest] = await s.steps.readRun({ orgId: O, runId: 'r' });
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ key: 'r:tool:t0', kind: 'tool', seq: 0, value: { status: 'running', claimTtlMs: 30_000, startedAt: expect.any(Number), attempts: 1 } });
  }));
});

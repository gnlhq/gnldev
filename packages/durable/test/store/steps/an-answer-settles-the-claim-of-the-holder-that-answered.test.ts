// P4, written from the promise alone. A model step's answer settles the claim of the holder that ANSWERED, and never the
// claim of another holder that took the step over. Observed through the store's own operations only: the step's row
// (`readModelStep`: state, holder, who answered), the running list, and what a settle or a renewal by each holder is told.
// Every store the harness has a server for (SQLite always; the others when their URL is set).
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { admitRun, answerRecord, copyRecord, eachLeg } from './fixture.js';

const O = 'org-a';
const step = (runId: string) => ({ orgId: O, runId, step: 0 });

eachLeg('steps: an answer settles the claim of the holder that answered', (leg, it) => {
  it('the holder that claimed and answered: its claim is settled by the answer, and it is no step in flight', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hA' });
    expect(await s.steps.answerModelStep({ ...step('r'), holdId: 'hA', attemptEpoch: e, claimNo: 1, record: answerRecord('a') })).toMatchObject({ outcome: 'won' });
    const row = (await s.steps.readModelStep(step('r')))!;
    expect(row.state, 'the claim of the one that answered is settled').toBe('succeeded');
    expect(row.holdId).toBe('hA');
    expect(row.answeredHoldId).toBe('hA');
    expect(await s.steps.readRunningSteps({ orgId: O, runId: 'r' })).toEqual([]);
    // Nothing is left running for A to settle or renew.
    expect(await s.steps.renewModelStep({ ...step('r'), holdId: 'hA' })).toBe('lost');
  }));

  it('a holder that was taken over answers first: its answer stands, and the taker\'s claim is still the taker\'s: running, renewable, its to settle', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    expect(await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hA' })).toMatchObject({ outcome: 'taken' });
    expect(await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hB' }), 'B takes the step over').toMatchObject({ outcome: 'taken' });
    const out = await s.steps.answerModelStep({ ...step('r'), holdId: 'hA', attemptEpoch: e, claimNo: 1, record: answerRecord('from A') });
    expect(out.outcome).toBe('won');
    const row = (await s.steps.readModelStep(step('r')))!;
    expect(row.answeredHoldId, 'A\'s answer stands').toBe('hA');
    expect(row.holdId, 'the claim is still B\'s').toBe('hB');
    expect(row.state, 'B\'s claim was not settled by A\'s answer').toBe('running');
    expect(await s.steps.renewModelStep({ ...step('r'), holdId: 'hB' }), 'B may still renew its claim').toBe('renewed');
    expect(await s.steps.settleModelStep({ ...step('r'), holdId: 'hA', state: 'succeeded' }), 'A has no claim of its own left to settle').toBe('lost');
    expect((await s.steps.readModelStep(step('r')))!.state, 'A\'s settle did not touch B\'s claim').toBe('running');
    expect(await s.steps.settleModelStep({ ...step('r'), holdId: 'hB', state: 'succeeded' }), 'B settles its own claim').toBe('written');
    expect((await s.steps.readModelStep(step('r')))!.state).toBe('succeeded');
  }));

  it('the taker answers: its answer settles ITS claim; the first holder\'s late answer is lost and settles nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hA' });
    await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hB' });
    expect(await s.steps.answerModelStep({ ...step('r'), holdId: 'hB', attemptEpoch: e, claimNo: 2, record: answerRecord('from B') })).toMatchObject({ outcome: 'won' });
    const afterB = (await s.steps.readModelStep(step('r')))!;
    expect(afterB.state).toBe('succeeded');
    expect(afterB.holdId).toBe('hB');
    expect(afterB.answeredHoldId).toBe('hB');
    expect(await s.steps.answerModelStep({ ...step('r'), holdId: 'hA', attemptEpoch: e, claimNo: 1, record: answerRecord('from A') })).toMatchObject({ outcome: 'lost' });
    const after = (await s.steps.readModelStep(step('r')))!;
    expect(after.answeredHoldId, 'B\'s answer still stands').toBe('hB');
    expect(after.holdId).toBe('hB');
    expect(after.state).toBe('succeeded');
  }));

  it('the first holder answers, then the taker answers too (lost): the taker\'s claim is not settled by either answer; it settles itself', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hA' });
    await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hB' });
    await s.steps.answerModelStep({ ...step('r'), holdId: 'hA', attemptEpoch: e, claimNo: 1, record: answerRecord('from A') });
    expect(await s.steps.answerModelStep({ ...step('r'), holdId: 'hB', attemptEpoch: e, claimNo: 2, record: answerRecord('from B') })).toMatchObject({ outcome: 'lost' });
    const row = (await s.steps.readModelStep(step('r')))!;
    expect(row.answeredHoldId).toBe('hA');
    expect(row.holdId).toBe('hB');
    expect(row.state, 'A\'s answer did not settle B\'s claim').not.toBe('succeeded');
  }));

  it('a streamed step: the holder answers over its own partial copy and settles its claim; a taker that met the copy took nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hA' });
    expect(await s.steps.recordPartialCopy({ ...step('r'), holdId: 'hA', record: copyRecord('t1') })).toMatchObject({ outcome: 'written' });
    const meet = await s.steps.claimModelStep({ ...step('r'), attemptEpoch: e, holdId: 'hB' });
    expect(meet.outcome, 'a step with a copy is answered, not taken over').toBe('answered');
    expect(await s.steps.answerModelStep({ ...step('r'), holdId: 'hA', attemptEpoch: e, claimNo: 1, record: answerRecord('whole') })).toMatchObject({ outcome: 'won' });
    const row = (await s.steps.readModelStep(step('r')))!;
    expect(row.state).toBe('succeeded');
    expect(row.holdId).toBe('hA');
    expect(row.partial).toBe(false);
  }));

  it('another step of the same run is untouched by an answer: claims are per step', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 0, attemptEpoch: e, holdId: 'h0' });
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 1, attemptEpoch: e, holdId: 'h1' });
    await s.steps.answerModelStep({ orgId: O, runId: 'r', step: 0, holdId: 'h0', attemptEpoch: e, claimNo: 1, record: answerRecord('a') });
    expect((await s.steps.readModelStep({ orgId: O, runId: 'r', step: 1 }))!.state).toBe('running');
    expect((await s.steps.readModelStep({ orgId: O, runId: 'r', step: 0 }))!.state).toBe('succeeded');
  }));
});

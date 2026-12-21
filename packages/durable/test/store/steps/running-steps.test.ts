// "read the run's running steps" on every store (`steps.readRunningSteps`, what `hasRunningClaim` reads): a model step
// claimed `running` whose answer is not recorded yet, or is a stream still being written, is the run's own step in
// flight; an answered step's claim stays `running` until its settle and asks for nothing more, so it is not listed.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { admitRun, answerRecord, copyRecord, eachLeg } from './fixture.js';

const O = 'org-a';

eachLeg('steps: a run\'s running steps', (leg, it) => {
  it('an unanswered running step is listed; a partial (streaming) one is listed; an answered one whose claim is unsettled is not', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    // step 0: claimed, no answer yet.
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 0, attemptEpoch: e, holdId: 'm0' });
    // step 1: claimed, a stream's write-ahead copy written, the answer not final.
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 1, attemptEpoch: e, holdId: 'm1' });
    await s.steps.recordPartialCopy({ orgId: O, runId: 'r', step: 1, holdId: 'm1', record: copyRecord('t1') });
    // step 2: claimed and answered; its claim is still `running` (the settle has not come).
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 2, attemptEpoch: e, holdId: 'm2' });
    await s.steps.answerModelStep({ orgId: O, runId: 'r', step: 2, holdId: 'm2', attemptEpoch: e, claimNo: 1, record: answerRecord('done') });
    const listed = await s.steps.readRunningSteps({ orgId: O, runId: 'r' });
    expect(listed.map((x) => x.stepKey)).toEqual(['model:0', 'model:1']);
    expect(listed.every((x) => x.kind === 'model')).toBe(true);
  }));

  it('a step that is answered after being listed leaves the list; a run with no step in flight lists none; another run and another organization read their own', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r');
    expect(await s.steps.readRunningSteps({ orgId: O, runId: 'r' })).toEqual([]);
    await s.steps.claimModelStep({ orgId: O, runId: 'r', step: 0, attemptEpoch: e, holdId: 'm0' });
    const e2 = await admitRun(s, O, 'other');
    await s.steps.claimModelStep({ orgId: O, runId: 'other', step: 0, attemptEpoch: e2, holdId: 'o0' });
    expect((await s.steps.readRunningSteps({ orgId: O, runId: 'r' })).map((x) => x.stepKey)).toEqual(['model:0']);
    expect(await s.steps.readRunningSteps({ orgId: 'org-b', runId: 'r' })).toEqual([]);
    await s.steps.answerModelStep({ orgId: O, runId: 'r', step: 0, holdId: 'm0', attemptEpoch: e, claimNo: 1, record: answerRecord('hi') });
    expect(await s.steps.readRunningSteps({ orgId: O, runId: 'r' })).toEqual([]);
    expect((await s.steps.readRunningSteps({ orgId: O, runId: 'other' })).map((x) => x.stepKey)).toEqual(['model:0']);
  }));
});

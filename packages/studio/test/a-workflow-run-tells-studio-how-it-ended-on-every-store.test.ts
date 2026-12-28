// A workflow run read in Studio says how it ended: `GET /workflows/run/:runId` gives its status with the step it stands
// at, the reason of a cancel and the error of a failure, for every state; and `run-stream` ends with the event of that
// ending. `done` was the event of a canceled and of a paused run too, and a page painted every step as finished.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, WORKFLOW_RUN_STATUSES } from '@gnldev/durable';
import { cancelWorkflowRun } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { STORES } from '../../durable/test/cancel-test-stores-dist.js';
import { call } from './call.js';
import { latch, workflowStudio } from './workflow-studio-rig.js';

/** What each state's answer says beside its `runId`; `steps` are the ids of the steps with an output, sorted (two written in one
 *  millisecond have no order in the store). */
const SAID: Record<(typeof WORKFLOW_RUN_STATUSES)[number], Record<string, unknown>> = {
  suspended: { status: 'suspended', suspended: true, stepId: 'approval', suspend: { stepId: 'approval', waitId: 'approval' }, steps: ['prepare'] },
  paused: { status: 'paused', suspended: false, suspend: null, stepId: 'approval', steps: ['prepare'] },
  completed: { status: 'completed', suspended: false, suspend: null, steps: ['act', 'approval', 'prepare'] },
  failed: { status: 'failed', suspended: false, suspend: null, error: 'the payment provider refused', steps: ['approval', 'prepare'] },
  canceled: { status: 'canceled', suspended: false, suspend: null, stepId: 'approval', steps: ['prepare'] },
  forked: { status: 'forked', suspended: false, suspend: null, steps: ['prepare'] },
};

describe.each(STORES)('how a workflow run ended, in Studio — %s', (_name, make) => {
  it.each(WORKFLOW_RUN_STATUSES)('GET /workflows/run/:runId of a %s run', async (status) => {
    const s = await workflowStudio(make);
    if (status === 'forked') { await s.make.completed('src'); expect((await s.fork('src', { upto: 1, newRunId: 'x' })).status).toBe(200); }
    else await s.make[status]('x');
    const got = await s.state('x');
    const { steps, ...rest } = got;
    expect({ ...rest, steps: steps.map((x: { stepId: string }) => x.stepId).sort() }).toMatchObject({ runId: 'x', ...SAID[status] });
    // What does not belong to this ending is not said: an error is a failure's, a reason a cancel's, a step a run's that stands at one.
    for (const key of ['error', 'reason', 'stepId']) if (!(key in SAID[status])) expect(got, key).not.toHaveProperty(key);
  });

  it('a canceled run gives the reason it was canceled for', async () => {
    const s = await workflowStudio(make);
    await s.make.suspended('x');
    await cancelWorkflowRun(s.journal, 'x', { reason: 'wrong customer' });
    expect(await s.state('x')).toMatchObject({ status: 'canceled', reason: 'wrong customer' });
  });

  it('a run that executes reads running, and one that never was has no status', async () => {
    const s = await workflowStudio(make);
    s.st.gate = latch();
    const going = s.run('x');
    await s.st.gate.entered;
    const now = await s.state('x');
    s.st.gate.open();
    await going;
    expect(now).toMatchObject({ runId: 'x', status: 'running', suspended: false, suspend: null, steps: [] });
    const none = await s.state('nope');
    expect(none).toEqual({ runId: 'nope', steps: [], suspended: false, suspend: null });
  });

  it('run-stream of a run canceled while a step runs: `canceled` last, once, with its reason; never `done`; the step that was running is told', async () => {
    const s = await workflowStudio(make);
    s.st.gate = latch();
    const events = s.stream('x');
    await s.st.gate.entered;
    await cancelWorkflowRun(s.journal, 'x', { reason: 'stop it' });
    s.st.gate.open();
    const got = await events;
    expect(got.map((e) => e.event)).toEqual(['start', 'step', 'canceled']);
    expect(got[1]!.data).toMatchObject({ stepId: 'prepare', output: 'x!' });
    expect(got[2]!.data).toMatchObject({ runId: 'x', canceled: true, suspended: false, stepId: 'approval', reason: 'stop it' });
    expect(s.ran).toEqual(['prepare']);
  });

  it('run-stream of a run that waits ends with `suspended`; `done` is a completed run\'s alone', async () => {
    const s = await workflowStudio(make);
    expect((await s.stream('x')).map((e) => e.event)).toEqual(['start', 'step', 'suspended']);
    await s.resume('x', true);
    expect((await s.stream('x')).at(-1)).toMatchObject({ event: 'done', data: { runId: 'x', output: 'acted' } });
  });
});

describe('run-stream asks the call how it ended', () => {
  // No request of Studio's own makes a streamed run pause: a host's runner may, so the answer is given here.
  it.each([
    ['paused', { runId: 'x', paused: true, stepId: 'approval', suspended: false, steps: [] }],
    ['canceled', { runId: 'x', canceled: true, paused: false, suspended: false, steps: [] }],
    ['suspended', { runId: 'x', suspended: true, stepId: 'approval', steps: [] }],
    ['done', { runId: 'x', output: 1, paused: false, suspended: false, canceled: false, steps: [] }],
  ])('%s', async (event, answer) => {
    const app = createStudioApi({ allowOpenAccess: true, reader: new InMemoryJournal(), gnl: { listAgents: () => [], run: async () => ({}), listWorkflows: () => [{ name: 'w', steps: [{ id: 'prepare' }] }], runWorkflow: async () => answer } } as never);
    const text = await (await call(app as never, '/workflows/w/run-stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"runId":"x"}' })).text();
    expect([...text.matchAll(/^event: ?(.*)$/gm)].map((m) => m[1])).toEqual(['start', event]);
    expect(JSON.parse(/^data: ?(.*)$/m.exec(text.split('\n\n')[1]!)![1]!)).toEqual(answer);
  });
});

// A parallel step that waits on a person AND on a timer records both waits, so the timer wakes the run when it is due
// (before, only the first wait to come was written and the timer never woke it). The run then waits on the person alone.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { workflow, step, suspendWorkflow, waitForResume, getWorkflowRunStatus } from '@gnldev/workflow';
import { createWorkflowWaker } from '../src/index.js';

describe('a due timer wakes a run that also waits on a person', () => {
  it('both waits are recorded; the waker resumes the run once the timer is due', async () => {
    const journal = new InMemoryJournal();
    // the first use of a store creates its tables (about a second): warm it before a deadline is set
    await workflow<Record<string, never>>().then(step('warm', async () => 1)).runResumable({}, { runId: 'warm', journal });
    const due = Date.now() + 50;
    // a timer wait: suspends until `due`, returns when it is run again after it
    const timer = step('timer', async () => { if (Date.now() < due) suspendWorkflow('timer', { kind: 'time', untilMs: due }); return 'on time'; });
    const wf = workflow<Record<string, never>>().parallel([waitForResume('person'), timer], 'p');
    const first = await wf.runResumable({}, { runId: 'x', journal }) as any;
    expect(first.status).toBe('suspended');
    expect(first.waits.map((w: any) => w.waitId).sort()).toEqual(['person', 'timer']);
    expect((await getWorkflowRunStatus(journal, 'x') as any).waits.map((w: any) => w.waitId).sort()).toEqual(['person', 'timer']);

    const resumed: unknown[] = [];
    const waker = createWorkflowWaker({ journal, resume: async (runId) => { const r = await wf.runResumable({}, { runId, journal }); resumed.push(r); return r; } });
    // ticks until the timer is due (the loop ends on the event, not on a clock check)
    let woke = 0;
    for (let i = 0; i < 200_000 && woke === 0; i++) woke = (await waker.tick()).resumed;
    expect(woke).toBe(1);
    expect(resumed[0]).toMatchObject({ status: 'suspended' });
    expect(resumed[0]).toMatchObject({ waitId: 'person' }); // the timer is done, the person is still awaited
    expect(await wf.runResumable({}, { runId: 'x', journal }, { resume: { person: 1 } })).toMatchObject({ status: 'completed' });
  });
});

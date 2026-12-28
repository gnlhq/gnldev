// A fire whose workflow run was canceled ends canceled, not completed: the poll counts it in `canceled`, never in
// `fired` (nor in `rescheduled`), no attempt is spent, the fire's run is `canceled` in both places (the general run row
// and the workflow status), the step after the cancel does not run, and the calendar goes on with its next occurrence.
// Two doors reach that ending: the fire that runs the workflow (the run comes back canceled), and the continuation of a
// suspended fire whose run was canceled while it waited (committed without running the workflow again).
//
// ORDER, NOT TIMING: the cancel lands while the fire's first step waits on a latch the test opens after the cancel; the
// continuation is due at once (`retryMs: 0`). Nothing here waits on a clock.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, createGnl, cancelAgentRun, toJournal } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { workflow, step, sleep, cancelWorkflowRun, getWorkflowRunStatus } from '@gnldev/workflow';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

const STORES: Array<[string, () => any]> = [['in-memory', () => new InMemoryStorage()], ['sqlite', () => new SqliteStorage(':memory:')]];
const NOTHING = { fired: 0, rescheduled: 0, retrying: 0, waiting: 0, runDeleted: 0, missed: 0, failed: 0, skipped: 0, canceled: 0 };

function latch() {
  let enter!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const opened = new Promise<void>((r) => { open = r; });
  return { entered, open, pass: async () => { enter(); await opened; } };
}

const listed = async (storage: any, runId: string) => ((await storage.runs.listRuns({ limit: 50 })).items as any[]).find((r) => r.runId === runId)?.status;

describe.each(STORES)('a fire whose run was canceled ends canceled — %s', (_name, make) => {
  function rig(w: any) {
    const storage = make();
    const journal: any = toJournal(storage.runs);
    const gnl: any = createGnl({ storage, workflows: { job: w } } as any);
    const entries: string[] = [];
    const runner: WorkflowRunner = { runWorkflow: (name, input, o) => { entries.push(o?.runId ?? '?'); return gnl.runWorkflow(name, input, o); } };
    return { storage, journal, runner, entries };
  }

  describe.each(['cancelWorkflowRun', 'cancelAgentRun'] as const)('canceled by %s', (source) => {
    it('the fire that runs the workflow: canceled 1, fired 0; the next step does not run; the trigger goes on', async () => {
      const g = latch();
      const ran: string[] = [];
      const w = workflow()
        .then(step('first', async () => { ran.push('first'); await g.pass(); return 1; }))
        .then(step('second', async () => { ran.push('second'); return 2; }));
      const { storage, journal, runner, entries } = rig(w);
      await scheduleWorkflow(journal, { id: 't', name: 'job', every: 60_000 } as any, Date.now() - 60_000);
      const [before] = await listTriggers(journal);

      const p = pollScheduler(journal, runner, Date.now());
      await g.entered;
      if (source === 'cancelWorkflowRun') expect(await cancelWorkflowRun(journal, 'sched:t:0', { reason: 'operator stop' })).toBe(true);
      else await cancelAgentRun(journal, 'sched:t:0', { reason: 'operator stop' });
      g.open();
      expect(await p).toEqual({ ...NOTHING, canceled: 1 });

      expect(entries).toEqual(['sched:t:0']);
      expect(ran).toEqual(['first']);
      expect(await listed(storage, 'sched:t:0')).toBe('canceled');
      expect((await getWorkflowRunStatus(journal, 'sched:t:0'))?.status).toBe('canceled');
      // The calendar goes on: the trigger is pending at its next occurrence, no attempt spent, no error.
      const [t] = await listTriggers(journal);
      expect(t).toMatchObject({ id: 't', status: 'pending', fireCount: 1, attempts: 0 });
      expect(t!.lastError).toBeUndefined();
      expect(t!.nextRunAt).toBeGreaterThan(before!.nextRunAt);
      // Nothing is due any more: a poll now does nothing.
      expect(await pollScheduler(journal, runner, Date.now())).toEqual(NOTHING);
      expect(entries).toEqual(['sched:t:0']);
    });
  });

  it('the continuation of a suspended fire whose run was canceled while it waited: canceled 1, not rescheduled; the workflow is not entered again', async () => {
    const ran: string[] = [];
    const w = workflow()
      .then(step('first', async () => { ran.push('first'); return 1; }))
      .then(sleep('nap', Date.now() + 3_600_000))
      .then(step('second', async () => { ran.push('second'); return 2; }));
    const { storage, journal, runner, entries } = rig(w);
    await scheduleWorkflow(journal, { id: 't', name: 'job', every: 60_000 } as any, Date.now() - 60_000);

    expect(await pollScheduler(journal, runner, Date.now(), { retryMs: 0 })).toEqual({ ...NOTHING, rescheduled: 1, waiting: 1 });
    expect((await getWorkflowRunStatus(journal, 'sched:t:0'))?.status).toBe('suspended');
    expect(await cancelWorkflowRun(journal, 'sched:t:0', { reason: 'operator stop' })).toBe(true);

    expect(await pollScheduler(journal, runner, Date.now(), { retryMs: 0 })).toEqual({ ...NOTHING, canceled: 1 });
    expect(entries, 'the continuation commits the canceled run without entering it').toEqual(['sched:t:0']);
    expect(ran).toEqual(['first']);
    expect(await listed(storage, 'sched:t:0')).toBe('canceled');
    expect((await getWorkflowRunStatus(journal, 'sched:t:0'))?.status).toBe('canceled');
    const [t] = await listTriggers(journal);
    expect(t).toMatchObject({ id: 't', status: 'pending', fireCount: 1, attempts: 0 });
    expect(t!.lastError).toBeUndefined();
  });
});

// A cancel of a workflow run that has ENDED and that nobody runs (completed, or failed: never suspended, or failed after
// a suspend) writes nothing and says so: `cancelWorkflowRun` answers false and Studio's cancel `{ outcome: 'done',
// cancelled: false }`. The run row, its outcome, the workflow status and the cancel flag are exactly what they were
// before the call. A completed run whose run was then canceled by the general cancel is replayed by every door as
// completed. A canceled run canceled again still answers true and takes the second reason.
// (The server route's answers for the same runs: packages/server/test/workflow-run-cancel-reaches-a-run-before-its-first-suspend.test.ts.)
//
//   GNL_PG_URL=… GNL_MYSQL_URL=… GNL_MARIADB_URL=… GNL_MONGO_URL=… npx vitest run packages/workflow/test/a-cancel-of-an-ended-run-nobody-runs-changes-nothing-on-every-store.test.ts
import { describe, it, expect } from 'vitest';
import { workflow, step, suspendWorkflow, cancelWorkflowRun, getWorkflowRunStatus, type JournalLike } from '../src/index.js';
import type { Storage } from '../../durable/src/index.js';
import { createGnl, cancelAgentRun, agentRunCanceled, readRunOutcome, cancelWorkflowRunFromStudio } from '../../durable/src/index.js';
import { toJournal } from '../../durable/src/storage.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { rowOf } from '../../durable/test/store/admission/fixture.js';

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as unknown as JournalLike;
  const st = { fail: true, ran: [] as string[] };
  const w = workflow()
    .then(step('a', async () => { st.ran.push('a'); return 1; }))
    .then(step('b', async () => { st.ran.push('b'); if (st.fail) throw new Error('declined'); return 'out'; }));
  const susp = workflow()
    .then(step('wait', async (_i: unknown, ctx: any) => { const v = await ctx.resumeData('go'); if (v === undefined) suspendWorkflow('go'); return v; }))
    .then(step('after', async () => { st.ran.push('after'); throw new Error('declined after the resume'); }));
  const gnl = createGnl({ storage, workflows: { w } } as never) as unknown as { runWorkflow(n: string, i: unknown, o: Record<string, unknown>): Promise<any> };
  /** Everything a cancel could write, read through the public reads and the run's row: compared whole. */
  const snapshot = async (runId: string) => {
    const s = await scopeOf(journal, 'snapshot');
    const org = (s.at as { orgId?: string }).orgId ?? '';
    return {
      listed: (await storage.runs.listRuns({ limit: 50 } as never)).items.find((r) => r.runId === runId),
      outcome: await readRunOutcome(journal as never, runId),
      workflow: await getWorkflowRunStatus(journal, runId),
      flag: await agentRunCanceled(journal as never, runId),
      row: await rowOf(s.store as never, 'runs', { org_id: org, run_id: runId }, {
        outcome: 'text', wf_status: 'text', wf_step_id: 'text', canceled_at: 'time', canceled_by: 'text', cancel_reason: 'json', attempt_epoch: 'int',
      }),
    };
  };
  return { storage, journal, st, w, susp, gnl, snapshot };
}

describe.each(STORES)('a cancel of an ended run nobody runs changes nothing — %s', (_name, make) => {
  type R = Awaited<ReturnType<typeof rig>>;
  const ENDED: Array<[string, (r: R) => Promise<void>, string]> = [
    ['failed, never suspended', async ({ journal, w }) => { await expect(w.run({}, { runId: 'x', journal })).rejects.toThrow('declined'); }, 'failed'],
    ['failed after a suspend', async ({ journal, susp }) => {
      expect(await susp.runResumable({}, { runId: 'x', journal })).toMatchObject({ status: 'suspended', waitId: 'go' });
      await expect(susp.runResumable({}, { runId: 'x', journal }, { resume: { go: 1 } })).rejects.toThrow('declined after the resume');
    }, 'failed'],
    ['completed', async ({ journal, w, st }) => { st.fail = false; expect(await w.run({}, { runId: 'x', journal })).toBe('out'); }, 'completed'],
  ];

  describe.each(ENDED)('%s', (_what, end, ending) => {
    it('cancelWorkflowRun answers false and writes nothing', async () => {
      const r = await rig(make);
      await end(r);
      const before = await r.snapshot('x');
      expect(before.outcome?.status).toBe(ending);
      expect(before.listed?.status).toBe(ending);
      expect(before.workflow?.status).toBe(ending);
      expect(before.flag).toBeUndefined();
      expect(await cancelWorkflowRun(r.journal, 'x', { reason: 'too late' })).toBe(false);
      expect(await r.snapshot('x')).toEqual(before);
    });

    it('Studio\'s cancel answers done, not cancelled, and writes nothing', async () => {
      const r = await rig(make);
      await end(r);
      const before = await r.snapshot('x');
      expect(await cancelWorkflowRunFromStudio(r.journal, 'x')).toEqual({ outcome: 'done', cancelled: false });
      expect(await r.snapshot('x')).toEqual(before);
    });
  });

  describe.each(['run', 'runResumable', 'runWorkflow'] as const)('a completed run, then the general cancel, then %s again', (door) => {
    it('replays the recorded result; both places still say completed; no step runs', async () => {
      const r = await rig(make);
      r.st.fail = false;
      expect(await r.w.run({}, { runId: 'x', journal: r.journal })).toBe('out');
      await cancelAgentRun(r.journal as never, 'x', { reason: 'too late' });
      r.st.ran.length = 0;
      const again = door === 'run' ? await r.w.run({}, { runId: 'x', journal: r.journal })
        : door === 'runResumable' ? await r.w.runResumable({}, { runId: 'x', journal: r.journal })
          : await r.gnl.runWorkflow('w', {}, { runId: 'x' });
      if (door === 'run') expect(again).toBe('out');
      else if (door === 'runResumable') expect(again).toEqual({ status: 'completed', output: 'out' });
      else expect(again).toMatchObject({ runId: 'x', canceled: false, suspended: false, output: 'out' });
      expect(r.st.ran).toEqual([]);
      const after = await r.snapshot('x');
      expect(after.outcome?.status).toBe('completed');
      expect(after.listed?.status).toBe('completed');
      expect(after.workflow?.status).toBe('completed');
    });
  });

  it('a canceled run canceled again: true, the second reason is kept (unchanged)', async () => {
    const r = await rig(make);
    expect(await r.susp.runResumable({}, { runId: 'c', journal: r.journal })).toMatchObject({ status: 'suspended' });
    expect(await cancelWorkflowRun(r.journal, 'c', { reason: 'first' })).toBe(true);
    expect(await cancelWorkflowRun(r.journal, 'c', { reason: 'second' })).toBe(true);
    expect(await r.snapshot('c')).toMatchObject({ outcome: { status: 'canceled' }, listed: { status: 'canceled' }, workflow: { status: 'canceled', reason: 'second' } });
  });

  it('a run that failed after a suspend reads failed in the run row and in its workflow status', async () => {
    const r = await rig(make);
    await ENDED[1]![1](r);
    const s = await r.snapshot('x');
    expect(s.outcome?.status).toBe('failed');
    expect(s.listed?.status).toBe('failed');
    expect(s.workflow?.status).toBe('failed');
  });

  it('the general cancel of a failed run nobody runs changes nothing and says so, and a later re-run runs and completes', async () => {
    const r = await rig(make);
    await expect(r.w.run({}, { runId: 'x', journal: r.journal })).rejects.toThrow('declined');
    const before = await r.snapshot('x');
    expect(await cancelAgentRun(r.journal as never, 'x', { reason: 'too late' })).toEqual({ canceled: false, ended: 'failed' });
    expect(await r.snapshot('x')).toEqual(before);
    r.st.fail = false;
    r.st.ran.length = 0;
    expect(await r.w.run({}, { runId: 'x', journal: r.journal })).toBe('out');
    expect(r.st.ran).toEqual(['b']);
    expect((await r.snapshot('x')).outcome?.status).toBe('completed');
  });
});

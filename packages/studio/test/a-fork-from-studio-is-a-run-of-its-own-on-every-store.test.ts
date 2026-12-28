// A workflow run forked from Studio is listed as `forked` from the moment it exists, says which run and step it came
// from, and never takes an id that already names a run: that would put two runs' records under one id. Refused, it
// writes nothing, whatever state the other run is in.
import { describe, it, expect } from 'vitest';
import { readRunOutcome, runDurable, workflowRunStatusOf, type Storage } from '@gnldev/durable';
import { listWorkflowRuns } from '@gnldev/workflow';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { latch, workflowStudio } from './workflow-studio-rig.js';

const forkedFrom = async (journal: never, runId: string) => (await workflowRunStatusOf(journal, runId))?.forkedFrom;

describe.each(STORES)('a workflow run forked from Studio — %s', (_name, make: () => Promise<Storage>) => {
  it('is listed as forked at once, under its workflow, and says where it came from', async () => {
    const s = await workflowStudio(make);
    await s.make.failed('wf-w-1');
    expect(await s.fork('wf-w-1', { upto: 1, newRunId: 'wf-w-2' })).toEqual({ status: 200, body: { ok: true, newRunId: 'wf-w-2', copied: 1, keptSteps: ['prepare'] } });
    expect((await listWorkflowRuns(s.journal)).find((r) => r.runId === 'wf-w-2')).toMatchObject({ status: 'forked', workflowName: 'w', forkedFrom: { runId: 'wf-w-1', fromStepId: 'approval' } });
    expect((await s.get('/workflows/runs?status=forked')).map((r: { runId: string }) => r.runId)).toEqual(['wf-w-2']);
    expect((await s.get('/workflows/w/runs')).map((r: { runId: string; status: string }) => `${r.runId} ${r.status}`).sort()).toEqual(['wf-w-1 failed', 'wf-w-2 forked']);
  });

  it('no step kept: it runs from the first; every step kept: no step is named', async () => {
    const s = await workflowStudio(make);
    await s.make.completed('src');
    await s.fork('src', { upto: 0, newRunId: 'none' });
    await s.fork('src', { upto: 3, newRunId: 'all' });
    expect(await forkedFrom(s.journal, 'none')).toEqual({ runId: 'src', fromStepId: 'prepare' });
    const all = await forkedFrom(s.journal, 'all');
    expect(all).toEqual({ runId: 'src' });
    expect(all).not.toHaveProperty('fromStepId'); // absent, not undefined or null
    const listed = (await s.get('/workflows/runs?status=forked')) as Array<{ runId: string; forkedFrom?: object }>;
    expect(listed.map((r) => r.runId).sort()).toEqual(['all', 'none']);
  });

  it('it runs from there: the kept step does not run again, and it reads as any run does', async () => {
    const s = await workflowStudio(make);
    await s.make.failed('src');
    await s.fork('src', { upto: 1, newRunId: 'again' });
    s.ran.length = 0;
    expect((await s.run('again')).body).toMatchObject({ suspended: true, stepId: 'approval' });
    expect((await s.state('again')).status).toBe('suspended');
    expect((await s.resume('again', true)).body).toMatchObject({ output: 'acted' });
    expect(s.ran).toEqual(['act']);
    expect((await s.state('again')).status).toBe('completed');
    expect((await s.state('src')).status).toBe('failed'); // the source is as it was
  });

  describe('into an id that already names a run: 409, and not one record of either run changes', () => {
    const refused = async (s: Awaited<ReturnType<typeof workflowStudio>>, id: string) => {
      const before = await everythingButTheAudit(s.storage);
      for (const upto of [0, 1, 3]) {
        const r = await s.fork('src', { upto, newRunId: id });
        expect(r.status, `upto ${upto}`).toBe(409);
        expect(r.body.error).toContain(id);
      }
      expect(await everythingButTheAudit(s.storage)).toEqual(before);
    };

    it.each(['suspended', 'paused', 'completed', 'failed', 'canceled'] as const)('a %s one', async (state) => {
      const s = await workflowStudio(make);
      await s.make.completed('src');
      await s.make[state]('taken');
      await refused(s, 'taken');
      expect((await s.state('taken')).status).toBe(state);
    });

    it('a fork that has not run, and the source itself', async () => {
      const s = await workflowStudio(make);
      await s.make.completed('src');
      await s.fork('src', { upto: 1, newRunId: 'taken' });
      await refused(s, 'taken');
      await refused(s, 'src');
    });

    it('an agent run', async () => {
      const s = await workflowStudio(make);
      await s.make.completed('src');
      await runDurable({ runId: 'taken', journal: s.journal, prompt: 'hi', model: createMockModel(async () => finalTextResult('ok')) } as never);
      await refused(s, 'taken');
      expect((await readRunOutcome(s.journal, 'taken'))?.status).toBe('completed');
    });

    // Such a run has neither a workflow status nor a step's output yet: it is known by its row alone. A fork over it was
    // accepted, and the run went on with the source's output for its own.
    it('one whose first step runs now', async () => {
      const s = await workflowStudio(make);
      await s.make.completed('src');
      s.st.gate = latch();
      const going = s.run('taken');
      await s.st.gate.entered;
      try { await refused(s, 'taken'); } finally { s.st.gate.open(); await going; }
    });
  });
});

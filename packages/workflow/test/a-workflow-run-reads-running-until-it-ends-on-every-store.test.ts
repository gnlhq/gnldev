// A workflow run reads `running` while it executes, through every door (`Workflow.run()`, `runResumable`,
// `createGnl().runWorkflow`), in the general run row (`listRuns`) and its recorded outcome, and then what its ending
// says: completed, failed, canceled, suspended (then resumed to completed), paused by `maxSteps`, or a non-failure error
// (a drain, which ends nothing). A FAILED run run again with the same runId is a new attempt: it reads `running` again
// until that attempt ends, its finished steps do not run again, and a cancel during it lands.
//
// ORDER, NOT TIMING: every read "while it executes" and every cancel happens while a step waits on a latch the test
// opens afterwards.
//
//   GNL_PG_URL=… GNL_MYSQL_URL=… GNL_MARIADB_URL=… GNL_MONGO_URL=… npx vitest run packages/workflow/test/a-workflow-run-reads-running-until-it-ends-on-every-store.test.ts
import { describe, it, expect } from 'vitest';
import { workflow, step, suspendWorkflow, cancelWorkflowRun, getWorkflowRunStatus, RunCanceledError, type JournalLike } from '../src/index.js';
import type { Storage } from '../../durable/src/index.js';
import { createGnl, cancelAgentRun, readRunOutcome, RunDrainedError } from '../../durable/src/index.js';
import { toJournal } from '../../durable/src/storage.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { rowOf } from '../../durable/test/store/admission/fixture.js';

function latch() {
  let enter!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const opened = new Promise<void>((r) => { open = r; });
  return { entered, open, pass: async () => { enter(); await opened; } };
}

type Mode = 'ok' | 'latch' | 'fail' | 'latch-fail' | 'drain';
const DOORS = ['run', 'runResumable', 'runWorkflow'] as const;
type Door = (typeof DOORS)[number];

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as unknown as JournalLike;
  const st = { mode: 'ok' as Mode, g: latch(), ran: [] as string[] };
  const w = workflow()
    .then(step('a', async () => { st.ran.push('a'); return 1; }))
    .then(step('s', async (_i: unknown, ctx: { runId: string }) => {
      st.ran.push('s');
      const m = st.mode;
      if (m === 'latch' || m === 'latch-fail') await st.g.pass();
      if (m === 'fail' || m === 'latch-fail') throw new Error('declined');
      if (m === 'drain') throw new RunDrainedError(ctx.runId);
      return 'ok';
    }))
    .then(step('t', async () => { st.ran.push('t'); return 'done'; }));
  const susp = workflow()
    .then(step('wait', async (_i: unknown, ctx: any) => { const v = await ctx.resumeData('go'); if (v === undefined) suspendWorkflow('go'); return v; }))
    .then(step('after', async () => { st.ran.push('after'); return 'resumed'; }));
  const gnl = createGnl({ storage, workflows: { w, susp } } as never) as unknown as { runWorkflow(n: string, i: unknown, o: Record<string, unknown>): Promise<any> };
  /** The door's answer, or the error it threw. */
  const go = (door: Door, runId: string, o: Record<string, unknown> = {}, name: 'w' | 'susp' = 'w'): Promise<any> => {
    const wf = name === 'w' ? w : susp;
    const p = door === 'run' ? wf.run({}, { runId, journal })
      : door === 'runResumable' ? wf.runResumable({}, { runId, journal }, o)
        : gnl.runWorkflow(name, {}, { runId, ...o });
    return (p as Promise<unknown>).catch((e: unknown) => e);
  };
  /** What both places say: the run's own outcome, the general run row as listed, and the workflow status. */
  const state = async (runId: string) => ({
    outcome: (await readRunOutcome(journal as never, runId))?.status,
    listed: (await storage.runs.listRuns({ limit: 50 } as never)).items.find((r) => r.runId === runId)?.status,
    workflow: (await getWorkflowRunStatus(journal, runId))?.status,
  });
  /** The run's attempt epoch, read from its row (no public read carries it). */
  const epochOf = async (runId: string) => {
    const s = await scopeOf(journal, 'epochOf');
    const org = (s.at as { orgId?: string }).orgId ?? '';
    return (await rowOf(s.store as never, 'runs', { org_id: org, run_id: runId }, { attempt_epoch: 'int' }))?.attempt_epoch as number;
  };
  return { storage, journal, st, go, state, epochOf };
}

const RUNNING = { outcome: 'running', listed: 'running', workflow: undefined };

describe.each(STORES)('a workflow run reads running until it ends — %s', (_name, make) => {
  describe.each(DOORS)('%s', (door) => {
    it('while its first step executes it reads running; then completed', async () => {
      const { st, go, state } = await rig(make);
      st.mode = 'latch';
      const p = go(door, 'A');
      await st.g.entered;
      expect(await state('A')).toEqual(RUNNING);
      st.g.open();
      const r = await p;
      if (door === 'run') expect(r).toBe('done');
      else if (door === 'runResumable') expect(r).toEqual({ status: 'completed', output: 'done' });
      else expect(r).toMatchObject({ runId: 'A', suspended: false, paused: false, canceled: false, output: 'done' });
      expect(st.ran).toEqual(['a', 's', 't']);
      expect(await state('A')).toEqual({ outcome: 'completed', listed: 'completed', workflow: 'completed' });
    });

    it('a failure ends it failed', async () => {
      const { st, go, state } = await rig(make);
      st.mode = 'fail';
      const r = await go(door, 'C');
      expect(r).toBeInstanceOf(Error);
      expect((r as Error).message).toBe('declined');
      expect(st.ran).toEqual(['a', 's']);
      expect(await state('C')).toEqual({ outcome: 'failed', listed: 'failed', workflow: 'failed' });
    });

    it('a cancel while it executes ends it canceled', async () => {
      const { journal, st, go, state } = await rig(make);
      st.mode = 'latch';
      const p = go(door, 'D');
      await st.g.entered;
      expect(await cancelWorkflowRun(journal, 'D', { reason: 'stop' })).toBe(true);
      st.g.open();
      const r = await p;
      if (door === 'run') expect(r).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'D', reason: 'stop' });
      else if (door === 'runResumable') expect(r).toEqual({ status: 'canceled', stepId: 't', reason: 'stop' });
      else expect(r).toMatchObject({ runId: 'D', canceled: true, suspended: false });
      expect(st.ran).toEqual(['a', 's']);
      expect(await state('D')).toEqual({ outcome: 'canceled', listed: 'canceled', workflow: 'canceled' });
    });

    it('a non-failure error (a drain) ends nothing: it reads running, nobody ended it', async () => {
      const { st, go, state } = await rig(make);
      st.mode = 'drain';
      const r = await go(door, 'G');
      expect(r).toBeInstanceOf(RunDrainedError);
      expect(st.ran).toEqual(['a', 's']);
      expect(await state('G')).toEqual(RUNNING);
    });

    if (door !== 'run') {
      // `run()` has no suspend (a suspending step needs `runResumable`) and no `maxSteps`.
      it('a suspend reads suspended; resumed, it completes', async () => {
        const { st, go, state } = await rig(make);
        const first = await go(door, 'E', {}, 'susp');
        if (door === 'runResumable') expect(first).toEqual({ status: 'suspended', stepId: 'wait', waitId: 'go' });
        else expect(first).toMatchObject({ runId: 'E', suspended: true, canceled: false });
        expect(await state('E')).toEqual({ outcome: 'running', listed: 'suspended', workflow: 'suspended' });
        const second = await go(door, 'E', { resume: { go: 1 } }, 'susp');
        if (door === 'runResumable') expect(second).toEqual({ status: 'completed', output: 'resumed' });
        else expect(second).toMatchObject({ runId: 'E', suspended: false, canceled: false, output: 'resumed' });
        expect(st.ran).toEqual(['after']);
        expect(await state('E')).toEqual({ outcome: 'completed', listed: 'completed', workflow: 'completed' });
      });

      it('paused by maxSteps: reads paused, and suspended in the run row (nobody executes it)', async () => {
        const { st, go, state } = await rig(make);
        const r = await go(door, 'F', { maxSteps: 1 });
        if (door === 'runResumable') expect(r).toEqual({ status: 'paused', stepId: 's', partial: 1 });
        else expect(r).toMatchObject({ runId: 'F', paused: true, suspended: false, canceled: false });
        expect(st.ran).toEqual(['a']);
        expect(await state('F')).toEqual({ outcome: 'running', listed: 'suspended', workflow: 'paused' });
      });
    }

    describe('a failed run run again with the same runId is a new attempt', () => {
      it('it reads running while the new attempt executes, then completed; its finished step does not run again', async () => {
        const { st, go, state, epochOf } = await rig(make);
        st.mode = 'fail';
        await go(door, 'H');
        expect(await state('H')).toEqual({ outcome: 'failed', listed: 'failed', workflow: 'failed' });
        const e1 = await epochOf('H');
        st.mode = 'latch';
        const p = go(door, 'H');
        await st.g.entered;
        expect(await state('H')).toEqual(RUNNING);
        expect(await epochOf('H'), 'the entry of a failed run is a new attempt').toBe(e1 + 1);
        st.g.open();
        const r = await p;
        if (door === 'run') expect(r).toBe('done');
        else if (door === 'runResumable') expect(r).toEqual({ status: 'completed', output: 'done' });
        else expect(r).toMatchObject({ runId: 'H', canceled: false, output: 'done' });
        expect(st.ran, 'step a ran once, in the first attempt').toEqual(['a', 's', 's', 't']);
        expect(await state('H')).toEqual({ outcome: 'completed', listed: 'completed', workflow: 'completed' });
        expect(await epochOf('H')).toBe(e1 + 1);
      });

      it('it reads running while the new attempt executes, then failed when it fails again', async () => {
        const { st, go, state, epochOf } = await rig(make);
        st.mode = 'fail';
        await go(door, 'H2');
        const e1 = await epochOf('H2');
        st.mode = 'latch-fail';
        const p = go(door, 'H2');
        await st.g.entered;
        expect(await state('H2')).toEqual(RUNNING);
        expect(await epochOf('H2')).toBe(e1 + 1);
        st.g.open();
        expect(((await p) as Error).message).toBe('declined');
        expect(st.ran).toEqual(['a', 's', 's']);
        expect(await state('H2')).toEqual({ outcome: 'failed', listed: 'failed', workflow: 'failed' });
      });

      describe.each(['cancelWorkflowRun', 'cancelAgentRun'] as const)('a cancel during the new attempt, by %s', (source) => {
        it('lands: the later step does not run, the door answers canceled, both places say canceled', async () => {
          const { journal, st, go, state } = await rig(make);
          st.mode = 'fail';
          await go(door, 'I');
          st.mode = 'latch';
          const p = go(door, 'I');
          await st.g.entered;
          if (source === 'cancelWorkflowRun') expect(await cancelWorkflowRun(journal, 'I', { reason: 'stop' })).toBe(true);
          else expect(await cancelAgentRun(journal as never, 'I', { reason: 'stop' })).toEqual({ canceled: true });
          st.g.open();
          const r = await p;
          if (door === 'run') {
            expect(r).toBeInstanceOf(RunCanceledError);
            expect(r).toMatchObject({ code: 'run_canceled', runId: 'I', reason: 'stop' });
          } else if (door === 'runResumable') expect(r).toEqual({ status: 'canceled', stepId: 't', reason: 'stop' });
          else expect(r).toMatchObject({ runId: 'I', canceled: true, suspended: false });
          expect(st.ran).toEqual(['a', 's', 's']);
          expect(await state('I')).toEqual({ outcome: 'canceled', listed: 'canceled', workflow: 'canceled' });
        });
      });
    });
  });
});

// A canceled workflow run runs no further step, on every store. Both doors (`run`, `runResumable`) read the run's
// durable cancel before every top-level step: the step that would run next does not run, and the run is `canceled` in
// both places (the workflow status and the general run row), never `completed`. A cancel that lands during the last
// step is the run's ending too: the step ran and its output stays recorded, but the door answers canceled, as the record does. `cancelWorkflowRun` reaches a run that is executing
// and has not suspended yet, through the bare journal, `createGnl().runWorkflow` and Studio's cancel door; it still
// refuses a run that does not exist, a run of another kind and a workflow record opened ahead of its work.
// A run canceled BEFORE the door is called is refused by both doors (`RunCanceledError`), with its status left as it was.
//
// ORDER, NOT TIMING: every cancel lands at a point a latch fixes (the step awaits a gate the test opens after the
// cancel); nothing here waits on a clock.
//
//   GNL_PG_URL=… GNL_MYSQL_URL=… GNL_MARIADB_URL=… GNL_MONGO_URL=… npx vitest run packages/workflow/test/a-canceled-workflow-run-runs-no-further-step-on-every-store.test.ts
import { describe, it, expect } from 'vitest';
import { workflow, step, sleep, cancelWorkflowRun, getWorkflowRunStatus, RunCanceledError, RunNotFoundError, type JournalLike } from '../src/index.js';
import type { Storage } from '../../durable/src/index.js';
import { createGnl, cancelAgentRun, cancelWorkflowRunFromStudio, forkWorkflowRunFromStudio, runDurable } from '../../durable/src/index.js';
import { toJournal } from '../../durable/src/storage.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { outputOf } from './fixtures/store-journal.js';

/** The general run row's status, as the store lists it. */
const listed = async (storage: Storage, runId: string) =>
  (await storage.runs.listRuns({ limit: 50 } as never)).items.find((r) => r.runId === runId)?.status;

/** A gate a step awaits: `entered` resolves when the step reaches it, the step goes on when the test calls `open`. */
function latch() {
  let enter!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const opened = new Promise<void>((r) => { open = r; });
  return { entered, open, pass: async () => { enter(); await opened; } };
}

const FAR = () => Date.now() + 3_600_000; // a sleep that never wakes during the test

const SOURCES = ['cancelWorkflowRun', 'cancelAgentRun'] as const;
type Source = (typeof SOURCES)[number];
/** The cancel, by the door named: `cancelWorkflowRun` answers true (it canceled); the general run cancel `{ canceled: true }`. */
async function cancelBy(source: Source, journal: JournalLike, runId: string): Promise<void> {
  if (source === 'cancelWorkflowRun') expect(await cancelWorkflowRun(journal, runId, { reason: 'stop' })).toBe(true);
  else expect(await cancelAgentRun(journal as never, runId, { reason: 'stop' })).toEqual({ canceled: true });
}

describe.each(STORES)('a canceled workflow run runs no further step — %s', (_name, make) => {
  async function rig() {
    const storage = await make();
    const journal = toJournal(storage.runs as never) as unknown as JournalLike;
    return { storage, journal };
  }

  describe.each(['run', 'runResumable'] as const)('%s', (door) => {
    /** How the door ended: `{ status: 'completed', output }` for `run()`'s output, its result, or the error it threw. */
    const go = (w: { run: Function; runResumable: Function }, runId: string, journal: JournalLike): Promise<any> => (door === 'run'
      ? (w.run({}, { runId, journal }) as Promise<unknown>).then((output) => ({ status: 'completed', output }))
      : (w.runResumable({}, { runId, journal }) as Promise<unknown>)).catch((e: unknown) => e);

    it('canceled while suspended, before the door is called again: no step runs, the run stays canceled (and again)', async () => {
      const { storage, journal } = await rig();
      const ran: string[] = [];
      const w = workflow()
        .then(step('a', async () => { ran.push('a'); return 1; }))
        .then(sleep('nap', FAR()))
        .then(step('charge', async () => { ran.push('charge'); return 'charged'; }));
      expect(await w.runResumable({}, { runId: 's', journal })).toMatchObject({ status: 'suspended', stepId: 'nap' });
      expect(await cancelWorkflowRun(journal, 's', { reason: 'operator' })).toBe(true);
      ran.length = 0;

      for (const _again of [1, 2]) {
        const r = await go(w, 's', journal);
        expect(r).toBeInstanceOf(RunCanceledError);
        expect(r).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 's', reason: 'operator' });
        expect(ran).toEqual([]);
        expect((await getWorkflowRunStatus(journal, 's'))?.status).toBe('canceled');
        expect(await listed(storage, 's')).toBe('canceled');
      }
    });

    describe.each(SOURCES)('canceled by %s', (source) => {
      it('between two steps: the next step does not run, the run is canceled in both places; a second call runs no step', async () => {
        const { storage, journal } = await rig();
        const ran: string[] = [];
        const g = latch();
        const w = workflow()
          .then(step('a', async () => { ran.push('a'); await g.pass(); return 1; }))
          .then(step('b', async () => { ran.push('b'); return 2; }))
          .then(step('c', async () => { ran.push('c'); return 3; }));
        const p = go(w, 'm', journal);
        await g.entered;
        await cancelBy(source, journal, 'm');
        g.open();
        const r = await p;

        if (door === 'run') {
          expect(r).toBeInstanceOf(RunCanceledError);
          expect(r).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'm', reason: 'stop' });
        } else {
          expect(r).toEqual({ status: 'canceled', stepId: 'b', reason: 'stop' });
        }
        expect(ran).toEqual(['a']);
        expect(await outputOf(journal, 'm', 'a')).toEqual({ output: 1 });
        expect(await outputOf(journal, 'm', 'b')).toBeUndefined();
        expect(await getWorkflowRunStatus(journal, 'm')).toMatchObject({ status: 'canceled', stepId: 'b' });
        expect(await listed(storage, 'm')).toBe('canceled');

        // The same run id again, through either door: refused, no step runs, the run stays canceled.
        const again = await go(w, 'm', journal);
        expect(again).toBeInstanceOf(RunCanceledError);
        expect(again).toMatchObject({ code: 'run_canceled', runId: 'm', reason: 'stop' });
        expect(ran).toEqual(['a']);
        expect((await getWorkflowRunStatus(journal, 'm'))?.status).toBe('canceled');
        expect(await listed(storage, 'm')).toBe('canceled');
      });

      it('during the last step: the door answers canceled as the record does, the last step ran once and its output stays recorded', async () => {
        const { storage, journal } = await rig();
        const ran: string[] = [];
        const g = latch();
        const w = workflow()
          .then(step('a', async () => { ran.push('a'); return 1; }))
          .then(step('last', async () => { ran.push('last'); await g.pass(); return 'out'; }));
        const p = go(w, 'l', journal);
        await g.entered;
        await cancelBy(source, journal, 'l');
        g.open();
        const r = await p;
        if (door === 'run') {
          expect(r).toBeInstanceOf(RunCanceledError);
          expect(r).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'l', reason: 'stop' });
        } else {
          // No step would run next: the answer carries no `stepId`.
          expect(r).toEqual({ status: 'canceled', reason: 'stop' });
          expect('stepId' in r).toBe(false);
        }
        expect(ran).toEqual(['a', 'last']);
        expect(await outputOf(journal, 'l', 'last')).toEqual({ output: 'out' });
        const status = await getWorkflowRunStatus(journal, 'l');
        // The status the boundary after the last step writes: no step would run next, so it names none.
        expect(status).toEqual({ runId: 'l', status: 'canceled', reason: 'stop', suspendSeq: 0, updatedAt: expect.any(Number) });
        expect('stepId' in status!).toBe(false);
        expect(await listed(storage, 'l')).toBe('canceled');

        // Called again, through the same door: refused, no step runs, and the status is the one the run ended with.
        const again = await go(w, 'l', journal);
        expect(again).toBeInstanceOf(RunCanceledError);
        expect(again).toMatchObject({ code: 'run_canceled', runId: 'l', reason: 'stop' });
        expect(ran).toEqual(['a', 'last']);
        expect(await getWorkflowRunStatus(journal, 'l')).toEqual(status);
        expect(await listed(storage, 'l')).toBe('canceled');
      });
    });
  });

  describe('cancelWorkflowRun on a run executing before its first suspend', () => {
    function gated() {
      const ran: string[] = [];
      const g = latch();
      const w = workflow()
        .then(step('a', async () => { ran.push('a'); await g.pass(); return 1; }))
        .then(step('charge', async () => { ran.push('charge'); return 'charged'; }));
      return { ran, g, w };
    }

    it('through createGnl().runWorkflow: the cancel is taken, the next step does not run, the run ends canceled', async () => {
      const { storage, journal } = await rig();
      const { ran, g, w } = gated();
      const gnl = createGnl({ storage, workflows: { job: w } } as never) as unknown as { runWorkflow(n: string, i: unknown, o: { runId: string }): Promise<any> };
      const p = gnl.runWorkflow('job', {}, { runId: 'G1' });
      await g.entered;
      expect(await getWorkflowRunStatus(journal, 'G1'), 'no workflow status before the first suspend').toBeUndefined();
      expect(await cancelWorkflowRun(journal, 'G1', { reason: 'stop' })).toBe(true);
      g.open();
      const r = await p;
      expect(r.canceled).toBe(true);
      expect(r.output).toBeUndefined();
      expect(ran).toEqual(['a']);
      expect((await getWorkflowRunStatus(journal, 'G1'))?.status).toBe('canceled');
      expect(await listed(storage, 'G1')).toBe('canceled');
    });

    it('through createGnl().runWorkflow, a cancel during the last step: canceled, the run row canceled, not completed', async () => {
      const { storage, journal } = await rig();
      const ran: string[] = [];
      const g = latch();
      const w = workflow()
        .then(step('a', async () => { ran.push('a'); return 1; }))
        .then(step('last', async () => { ran.push('last'); await g.pass(); return 'out'; }));
      const gnl = createGnl({ storage, workflows: { job: w } } as never) as unknown as { runWorkflow(n: string, i: unknown, o: { runId: string }): Promise<any> };
      const p = gnl.runWorkflow('job', {}, { runId: 'GL' });
      await g.entered;
      expect(await cancelWorkflowRun(journal, 'GL', { reason: 'stop' })).toBe(true);
      g.open();
      const r = await p;
      // Canceled, no output, no next step; the recorded steps are both finished ones.
      expect(r).toEqual({
        runId: 'GL', canceled: true, suspended: false, paused: false, reason: 'stop', stepId: undefined, output: undefined,
        steps: [{ id: 'a', kind: 'step', output: 1 }, { id: 'last', kind: 'step', output: 'out' }],
      });
      expect(ran).toEqual(['a', 'last']);
      expect(await outputOf(journal, 'GL', 'last')).toEqual({ output: 'out' });
      const status = await getWorkflowRunStatus(journal, 'GL');
      expect(status).toEqual({ runId: 'GL', status: 'canceled', reason: 'stop', workflowName: 'job', suspendSeq: 0, updatedAt: expect.any(Number) });
      expect('stepId' in status!).toBe(false);
      expect(await listed(storage, 'GL')).toBe('canceled');
    });

    it('through Studio\'s cancel door: done and canceled, the next step does not run', async () => {
      const { storage, journal } = await rig();
      const { ran, g, w } = gated();
      const p = w.runResumable({}, { runId: 'S1', journal });
      await g.entered;
      expect(await cancelWorkflowRunFromStudio(journal, 'S1')).toEqual({ outcome: 'done', cancelled: true });
      g.open();
      // Studio's cancel carries no reason: the store's reason for a reasonless cancel is 'signal'.
      expect(await p).toEqual({ status: 'canceled', stepId: 'charge', reason: 'signal' });
      expect(ran).toEqual(['a']);
      expect((await getWorkflowRunStatus(journal, 'S1'))?.status).toBe('canceled');
      expect(await listed(storage, 'S1')).toBe('canceled');
    });
  });

  describe('the refusals that remain', () => {
    it('a run that does not exist: RunNotFoundError, nothing written', async () => {
      const { storage, journal } = await rig();
      const e = await cancelWorkflowRun(journal, 'nope', { reason: 'x' }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RunNotFoundError);
      expect(e).toMatchObject({ name: 'RunNotFoundError', code: 'run_not_found', runId: 'nope' });
      expect(await listed(storage, 'nope')).toBeUndefined();
      expect(await getWorkflowRunStatus(journal, 'nope')).toBeUndefined();
      expect(await cancelWorkflowRunFromStudio(journal, 'nope')).toEqual({ outcome: 'not-found' });
    });

    it('an agent run: RunNotFoundError, the run is left as it was', async () => {
      const { storage, journal } = await rig();
      const model = createMockModel(async () => finalTextResult('done'));
      await runDurable({ runId: 'ag', journal, model, prompt: 'hi' } as never);
      expect(await listed(storage, 'ag')).toBe('completed');
      const e = await cancelWorkflowRun(journal, 'ag', { reason: 'x' }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(RunNotFoundError);
      expect(e).toMatchObject({ code: 'run_not_found', runId: 'ag' });
      expect(await cancelWorkflowRunFromStudio(journal, 'ag')).toEqual({ outcome: 'not-found' });
      expect(await listed(storage, 'ag')).toBe('completed');
      expect(await getWorkflowRunStatus(journal, 'ag')).toBeUndefined();
    });

    it('a Studio fork keeping no step, not run yet, is `forked`: canceled, and it never runs', async () => {
      const { storage, journal } = await rig();
      const ran: string[] = [];
      const w = workflow()
        .then(step('a', async () => { ran.push('a'); return 1; }))
        .then(step('b', async () => { ran.push('b'); return 2; }));
      expect(await w.runResumable({}, { runId: 'src', journal })).toEqual({ status: 'completed', output: 2 });
      expect(await forkWorkflowRunFromStudio(journal as never, { sourceRunId: 'src', workflowName: 'w', keptStepIds: [], topLevelStepIds: ['a', 'b'], newRunId: 'ahead' }))
        .toEqual({ outcome: 'forked', newRunId: 'ahead', copied: 0 });
      expect(await listed(storage, 'ahead')).toBe('pending');
      expect(await getWorkflowRunStatus(journal, 'ahead')).toMatchObject({ status: 'forked', forkedFrom: { runId: 'src' } });

      expect(await cancelWorkflowRun(journal, 'ahead', { reason: 'x' })).toBe(true);
      expect(await listed(storage, 'ahead')).toBe('canceled');
      expect(await getWorkflowRunStatus(journal, 'ahead')).toMatchObject({ status: 'canceled' });
      ran.length = 0;
      await w.runResumable({}, { runId: 'ahead', journal }).catch(() => undefined);
      expect(ran).toEqual([]);
    });
  });
});

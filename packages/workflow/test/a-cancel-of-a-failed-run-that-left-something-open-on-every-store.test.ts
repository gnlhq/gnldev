// KARAR K3 (the narrow addition): a run that FAILED but left something open (a delegated run that waits, a grandchild under a failed
// child, a step in doubt) can be canceled for good, from each of the four doors: it ends `canceled` with its error kept, the cancel
// goes down to what is open, and the run never runs again. A failed run that left nothing open, and a completed run (even over a
// waiting child), are unchanged by a cancel: it says so and writes nothing. A cancel and a start of the same run at the same moment:
// one wins, never `canceled` with an attempt running on. Reasoned on the old code (it answered `false`, 24-7.before.out).
import { describe, it, expect } from 'vitest';
import { cancelWorkflowRun, RunCanceledError, workflow, step } from '../src/index.js';
import { cancelAgentRun, cancelWorkflowRunFromStudio, createGnl, readRunOutcome, pendingWork, createAgentTool, toolContextFor, runDurable } from '../../durable/src/index.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { everything, holdBeforeCommit, ENTRY } from '../../durable/test/flagged-run.js';
import { createMockModel, toolCallResult } from '../../durable/test/mock.js';
import { askingFlow, asker, childOf, doubtfulAndFailingFlow, pay, settled, worldOf, type World } from './fixtures/endings-rig.js';

const boom = () => step('boom', async () => { throw new Error('boom'); });
type Flow = ReturnType<typeof workflow<any>>;
/** The failed (or completed) run `W` each case leaves, and what its children read after a cancel. */
interface Case { flow: (w: World) => Flow; open: boolean; before: Record<string, string>; after: Record<string, string> }
const CASES: Record<string, Case> = {
  'over a waiting child': { flow: (w) => askingFlow(w.journal, () => 'failed'), open: true, before: { W: 'failed', 'agent:W:ask': 'suspended' }, after: { W: 'canceled', 'agent:W:ask': 'canceled' } },
  'over a failed child over a waiting one': {
    flow: (w) => workflow<any>().then(step('mid', async (_i: unknown, c: any) => {
      const low = asker(w.journal);
      const mid = createAgentTool({ journal: w.journal as never, tools: { low }, model: createMockModel(async () => toolCallResult('low', 'm', { task: 't' })) } as never);
      await (mid as any).execute({ task: 't' }, { toolCallId: 'mid', parentRunId: c.runId, gnl: toolContextFor(c.identity), messages: [] });
      await w.fail(childOf(c.runId, 'mid'));
    })).then(boom()),
    open: true, before: { W: 'failed', 'agent:W:mid': 'failed', '*grandchild': 'suspended' }, after: { W: 'canceled', 'agent:W:mid': 'failed', '*grandchild': 'canceled' },
  },
  'a step in doubt': { flow: () => doubtfulAndFailingFlow(), open: true, before: { W: 'failed' }, after: { W: 'canceled' } },
  'nothing open': { flow: () => workflow<any>().then(boom()), open: false, before: { W: 'failed' }, after: { W: 'failed' } },
  'a completed run over a waiting child': { flow: (w) => askingFlow(w.journal, () => 'completed'), open: false, before: { W: 'completed', 'agent:W:ask': 'suspended' }, after: { W: 'completed', 'agent:W:ask': 'suspended' } },
};
const DOORS: Record<string, { cancel: (w: World, id: string) => Promise<unknown>; canceled: unknown; unchanged: unknown }> = {
  cancelWorkflowRun: { cancel: (w, id) => cancelWorkflowRun(w.journal, id, { reason: 'given up' } as never), canceled: true, unchanged: false },
  cancelAgentRun: { cancel: (w, id) => cancelAgentRun(w.journal as never, id, { reason: 'given up' } as never), canceled: { canceled: true }, unchanged: expect.objectContaining({ canceled: false }) },
  'gnl.cancel': { cancel: (w, id) => (createGnl({ storage: w.storage, agents: { a: { model: createMockModel(async () => toolCallResult('x', 'x', {})) } } } as never) as any).cancel(id, { reason: 'given up' }), canceled: 'recorded', unchanged: expect.objectContaining({ ended: expect.any(String) }) },
  'Studio workflow cancel': { cancel: (w, id) => cancelWorkflowRunFromStudio(w.journal as never, id), canceled: { outcome: 'done', cancelled: true }, unchanged: { outcome: 'done', cancelled: false } },
};
/** The run ids and statuses, with the grandchild (an id with a generated suffix) named `*grandchild`. */
const readAll = async (w: World): Promise<Record<string, string>> => {
  const all = await w.runs(); const out: Record<string, string> = {};
  for (const r of all) out[r.parentRunId && r.parentRunId.startsWith('agent:') ? '*grandchild' : r.runId] = r.status;
  return out;
};

describe.each(STORES)('a cancel of a failed run that left something open — %s', (_name, make) => {
  describe.each(Object.entries(CASES))('%s', (_case, c) => {
    describe.each(Object.entries(DOORS))('through %s', (_door, door) => {
      it(c.open ? 'cancels it for good: the cancel goes down, the error is kept, it never runs again' : 'changes nothing, and says so', async () => {
        const w = await worldOf(make); const flow = c.flow(w);
        await settled(flow.runResumable({}, { runId: 'W', journal: w.journal } as never));
        expect(await readAll(w)).toEqual(c.before);
        const outcomeBefore = await readRunOutcome(w.journal as never, 'W'); const rowsBefore = await everything(w.journal as never);
        expect(await door.cancel(w, 'W')).toEqual(c.open ? door.canceled : door.unchanged);
        expect(await readAll(w)).toEqual(c.after);
        expect(await w.wrongs()).toEqual([]);
        const outcome = await readRunOutcome(w.journal as never, 'W');
        if (c.open) {
          expect(outcome).toMatchObject({ status: 'canceled' });
          expect((outcome as { error?: unknown }).error, 'the error the run failed with is kept').toEqual((outcomeBefore as { error?: unknown }).error);
          expect((outcome as { error?: unknown }).error).toBeTruthy();
          expect(await door.cancel(w, 'W'), 'canceled again: the same answer').toEqual(door.canceled);
          const again = await settled(flow.runResumable({}, { runId: 'W', journal: w.journal } as never));
          expect((again as { threw?: Error }).threw, 'started again: refused').toBeInstanceOf(RunCanceledError);
          expect(await readAll(w), 'and nothing ran').toEqual(c.after);
        } else {
          expect(await everything(w.journal as never), 'a cancel that says nothing was open writes nothing').toEqual(rowsBefore);
          expect(outcome).toEqual(outcomeBefore);
        }
      });
    });
  });

  describe('a cancel and a start of the same failed run at the same moment', () => {
    const failedOverWaitingChild = async () => {
      const w = await worldOf(make); const st = { end: 0 }; let hold: Promise<void> = Promise.resolve();
      const flow = () => workflow<any>().then(step('ask', async (_i: unknown, c: any) => (await (asker(w.journal) as any).execute({ task: 't' }, { toolCallId: 'ask', parentRunId: c.runId, gnl: toolContextFor(c.identity), messages: [] })).status))
        .then(step('end', async () => { st.end++; await hold; if (st.end === 1) throw new Error('boom'); return 1; }));
      await settled(flow().runResumable({}, { runId: 'W', journal: w.journal } as never));
      expect(await w.statusOf('W')).toBe('failed');
      return { w, st, flow, gate: (p: Promise<void>) => { hold = p; } };
    };
    const running = async (w: World) => (await pendingWork(w.journal as never)).running.map((x: { runId: string }) => x.runId);

    it('the start holds the row first: the cancel lands on the new attempt and the run ends canceled, its child with it, nothing left running', async () => {
      const { w, flow, gate } = await failedOverWaitingChild();
      let open!: () => void; gate(new Promise<void>((r) => { open = r; }));
      // The cancel's first transaction over a failed run that left something open is the workflow's own ('workflow.cancelRun', store/workflow/paths.ts
      // `cancelPath`); 'cancel.cancelRun' follows only when that one answers false. Waiting for the second alone never fires on a server store.
      const race = await holdBeforeCommit(w.journal as never, 'admitRun', ['workflow.cancelRun', 'cancel.cancelRun']);
      const start = settled(flow().runResumable({}, { runId: 'W', journal: w.journal } as never));
      await race.held;
      const canceled = cancelWorkflowRun(w.journal, 'W', { reason: 'raced' } as never);
      await race.asked; race.release(); open();
      expect(await canceled).toBe(true);
      await start;
      expect(await readAll(w)).toEqual({ W: 'canceled', 'agent:W:ask': 'canceled' });
      expect(await running(w), 'no attempt of W runs on').not.toContain('W');
      expect(await w.wrongs()).toEqual([]);
    });

    it('the cancel holds the row first: it cancels, and the start is refused: the end step never runs again', async () => {
      const { w, st, flow } = await failedOverWaitingChild();
      const race = await holdBeforeCommit(w.journal as never, 'cancel.cancelRun', ENTRY);
      const canceled = cancelAgentRun(w.journal as never, 'W', { reason: 'raced' } as never);
      await race.held;
      const start = settled(flow().runResumable({}, { runId: 'W', journal: w.journal } as never));
      await race.asked; race.release();
      expect(await canceled).toEqual({ canceled: true });
      expect((await start as { threw?: Error }).threw).toBeInstanceOf(RunCanceledError);
      expect(st.end, 'the step after the wait ran only in the first, failed start').toBe(1);
      expect(await readAll(w)).toEqual({ W: 'canceled', 'agent:W:ask': 'canceled' });
      expect(await running(w)).not.toContain('W');
      expect(await w.wrongs()).toEqual([]);
    });
  });
});
void pay; void runDurable;

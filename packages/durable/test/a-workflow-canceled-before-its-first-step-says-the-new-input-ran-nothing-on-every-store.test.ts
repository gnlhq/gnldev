// A workflow run asked for again with OTHER input, and canceled between the call's entry and its first step boundary: no
// step runs, and the one word about the new input says why — "The run was canceled; no step runs for the new input." A
// cancel that was there before the call is refused at its entry, with nothing said about the input, and a run nobody
// canceled continues, which is the other sentence.
//
// ORDER, NOT TIMING: the cancel is made in front of the first read of the run's cancel flag, which is the boundary's own.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import { createGnl, toJournal, cancelAgentRun, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { STORES } from './cancel-test-stores.js';
import { runRow } from './flagged-run.js';
import { setRunState } from './store/admission/fixture.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';

const SENTENCE = 'The run was canceled; no step runs for the new input.';
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });

const DOORS = ['gnl.runWorkflow', 'runResumable', 'run'] as const;

async function rig(make: () => Promise<Storage>, door: (typeof DOORS)[number]) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const ran: number[] = [];
  const wf = workflow<{ amount: number }>().then(step('charge', async (i: { amount: number }) => { ran.push(i.amount); if (i.amount === 1) throw new Error('first'); return i.amount; }));
  const gnl = createGnl({ storage, workflows: { wf } } as never) as any;
  const go = (amount: number): Promise<any> => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('wf', { amount }, { runId: 'x' }) : (wf as any)[door]({ amount }, { runId: 'x', journal }));
  // An attempt that stopped with its run still open: its first step failed, and no ending is recorded.
  await go(1).catch(() => undefined);
  const s = await scopeOf(journal, 'cancel-sentence');
  await setRunState(s.store as never, (s.at as { orgId?: string }).orgId ?? '', 'x', { outcome: 'running' });
  ran.length = 0;
  w.clear();
  const cancel = async () => expect(await cancelAgentRun(journal, 'x', { reason: 'op' })).toMatchObject({ canceled: true });
  return { journal, ran, go, cancel, flags: (s.store as unknown as { cancel: { readCancelFlag(i: unknown): Promise<unknown> } }).cancel };
}
const settled = (p: Promise<any>) => p.then((v) => v, (e: unknown) => e);

describe.each(STORES)('a workflow run called again with other input — %s', (_store, make) => {
  describe.each(DOORS)('%s', (door) => {
    it('canceled between the call\'s entry and its first step: no step runs, and that is what is said, once', async () => {
      const r = await rig(make, door);
      const read = r.flags.readCancelFlag.bind(r.flags);
      let landed = false;
      r.flags.readCancelFlag = async (i) => { if (!landed) { landed = true; await r.cancel(); } return read(i); };
      const got = await settled(r.go(2));
      expect(landed).toBe(true);
      if (door === 'run') expect(got).toMatchObject({ name: 'RunCanceledError', runId: 'x', reason: 'op' });
      else expect(door === 'runResumable' ? got.status : got.canceled).toBe(door === 'runResumable' ? 'canceled' : true);
      expect(r.ran).toEqual([]);
      expect(w.k7b()).toEqual([expect.stringContaining(SENTENCE)]);
      expect(w.k7b()[0]).not.toMatch(/continues from its recorded steps/);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled' });
    });

    it('canceled before the call: refused, no step runs and nothing is said', async () => {
      const r = await rig(make, door);
      await r.cancel();
      expect(await settled(r.go(2))).toMatchObject({ name: 'RunCanceledError', runId: 'x', reason: 'op' });
      expect(r.ran).toEqual([]);
      expect(w.k7b()).toEqual([]);
    });

    it('never canceled: it runs with the new input, and is told it continues', async () => {
      const r = await rig(make, door);
      await r.go(2);
      expect(r.ran).toEqual([2]);
      expect(w.k7b()).toHaveLength(1);
      expectNotFinishedSentence(w.k7b()[0]!, 'x');
      expect(w.k7b()[0]).not.toContain(SENTENCE);
    });
  });
});

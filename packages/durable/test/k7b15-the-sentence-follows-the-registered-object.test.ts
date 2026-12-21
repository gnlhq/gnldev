// K-7b round 13, B97 + B98 (findings 4 and 5 of `k7b-dogrulama-6.md`; B88, B71).
// B97: the sentence is chosen ONCE, by the registry, from the object REGISTERED under the name: not the engine's own
//      workflow -> B82's sentence ("receives the new input and decides itself what to do with it"), whatever runs inside
//      it. An adapter that hands its context to an inner engine workflow (the verifier's `adapt-count.mts` and
//      `adapt6.mts`) is such an object; the inner workflow's `ended()` never changes the outer warning.
// B98: any refusal before the workflow's body runs (here a plain `WorkflowLike` called with `maxSteps`, which it cannot
//      step through) gives no warning and does not use it up; the next admitted call with other input is warned once.
// Measured on the base (2cf7b992): no warning at all; the same results and errors. EXPECTED RED on the tip 7466225b:
// every B97 cell (the sentence turns into B75) and the B98 refusal cell (it is warned, and the next call is silent).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectPlainSentence } from './k7b14/sentences.js';
import { journalStores, settle, unique } from './k7b15/rig.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

describe.each(journalStores(ends))('K-7b B97: an adapter that hands its context to an inner engine workflow gets B82\'s sentence — %s', (_store, make) => {
  const mk = (seen: unknown[]) => {
    const inner = workflow<any>().then(step('charge', async (o: any) => { seen.push({ charge: o.amount }); return { charged: o.amount, m: o.m }; }));
    const adapters: Array<[string, any, (amount: number) => unknown]> = [
      ['picks a field out of the input', { build: () => inner.build(), run: (i: any, c: any) => inner.run(i.order, c) }, (amount) => ({ order: { amount, m: 'x' } })],
      ['adds a default to the input', { build: () => inner.build(), run: (i: any, c: any) => inner.run({ currency: 'EUR', ...i }, c) }, (amount) => ({ amount, m: 'x' })],
      ['has its own runResumable that calls the inner one', { build: () => inner.build(), run: (i: any, c: any) => inner.run(i, c), runResumable: (i: any, c: any, o: any) => inner.runResumable({ ...i, currency: 'EUR' }, c, o) }, (amount) => ({ amount, m: 'x' })],
      ['runs its own code first, then the inner workflow', { build: () => inner.build(), run: async (i: any, c: any) => { seen.push({ adapterSent: i.amount }); return inner.run(i, c); } }, (amount) => ({ amount, m: 'x' })],
      ['starts the inner workflow under a run id of its own per input version', { build: () => inner.build(), run: (i: any, c: any) => inner.run(i, { ...c, runId: `${c.runId}-v${i.amount}` }) }, (amount) => ({ amount, m: 'x' })],
    ];
    return adapters;
  };
  const labels = mk([]).map(([l]) => l);
  for (let n = 0; n < labels.length; n++) {
    it(`an adapter that ${labels[n]}: other input — B82's sentence, once`, async () => {
      const seen: unknown[] = []; const [, wf, input] = mk(seen)[n]!;
      const j = await make(); const id = `k7b15-adapter-${n}-${unique()}`;
      const gnl = createGnl({ journal: j, workflows: { wf } as never });
      const r1 = await settle(gnl.runWorkflow('wf', input(5), { runId: id } as never));
      expect(r1.status, 'UNCHANGED: the first call runs').toBe('completed');
      w.clear();
      const r2 = await settle(gnl.runWorkflow('wf', input(9), { runId: id } as never));
      expect(r2.status, 'UNCHANGED: the second call is not refused').not.toBe('error');
      const said = w.about(id);
      expect(said.length, 'warned once').toBe(1);
      expectPlainSentence(said[0]!, id);
    });
  }
});

describe.each(journalStores(ends))('K-7b B98: a refusal before the body runs gives no warning and does not use it up — %s', (_store, make) => {
  it('a plain WorkflowLike called again with other input AND maxSteps: refused, silent; the next admitted call with other input is warned once', async () => {
    const seen: unknown[] = [];
    const plain = { build: () => [{ id: 'x' }], run: async (i: any) => { seen.push(i); return { got: i }; } };
    const j = await make(); const id = `k7b15-maxsteps-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { plain } as never });
    const r1 = await settle(gnl.runWorkflow('plain', { v: 1 }, { runId: id } as never));
    expect(r1.status).toBe('completed');
    w.clear();
    const refused = await settle(gnl.runWorkflow('plain', { v: 2 }, { runId: id, maxSteps: 1 } as never));
    expect(refused, 'UNCHANGED (as on the base): the usage error').toEqual({ status: 'error', error: 'Error' });
    expect(seen, 'UNCHANGED: the body did not run').toEqual([{ v: 1 }]);
    expect(w.about(id), 'B98: a refusal before the body runs says nothing').toEqual([]);
    const r3 = await settle(gnl.runWorkflow('plain', { v: 2 }, { runId: id } as never));
    expect(r3.status, 'UNCHANGED: admitted, the plain workflow decides itself').toBe('completed');
    const said = w.about(id);
    expect(said.length, 'B98: the next admitted call with other input is warned — once').toBe(1);
    expectPlainSentence(said[0]!, id);
  });

  it('control: the engine\'s own workflow called with maxSteps and other input is admitted — warned once', async () => {
    const seen: unknown[] = [];
    const wf = workflow<any>().then(step('a', async (i: any) => { seen.push({ a: i.v }); return i; })).then(step('b', async (i: any) => { seen.push({ b: i.v }); return i; }));
    const j = await make(); const id = `k7b15-maxsteps-eng-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf } as never });
    await settle(gnl.runWorkflow('wf', { v: 1 }, { runId: id } as never));
    w.clear();
    await settle(gnl.runWorkflow('wf', { v: 2 }, { runId: id, maxSteps: 1 } as never));
    expect(w.about(id).length, 'an admitted call is warned once').toBe(1);
  });
});

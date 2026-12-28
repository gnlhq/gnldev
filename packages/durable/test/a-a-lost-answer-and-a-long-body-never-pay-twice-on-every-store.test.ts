// MONEY, on every store. A side effect happens at most once unless a person or `recover()` says otherwise:
//  1. a step whose answer was lost never reaches the fallback of a `retry` (the run waits for a person; the fallback does not pay);
//  2. a body that outlives its claim's life is not run by a second caller, and "never fired" is refused while it runs;
//  3. an unmarked step does not run twice when an answer or a restart comes while another leg works.
// ORDER, NOT TIMING: calls are ordered by gates the bodies wait on.
import { describe, it, expect } from 'vitest';
import { workflow, step, retry, asStep, waitForResume, resolveWorkflowStep, failedStepsOf, getWorkflowRunStatus, WorkflowSuspended } from '@gnldev/workflow';
import { STORES } from './cancel-test-stores.js';
import { rigOf, latch, signal, turns, caught } from './karar-a/rig.js';

describe.each(STORES)('a lost answer and a long body never pay twice — %s', (_name, make) => {
  describe('a lost answer never reaches the fallback', () => {
    const shapes: Array<[string, (c: { charged: number; fallback: number }) => ReturnType<typeof workflow<any>>, string]> = [
      ['the step itself under retry', (c) => workflow<any>().then(retry(
        step('charge', async () => { c.charged++; throw new Error('answer lost'); }, { sideEffect: true }),
        { attempts: 3, backoffMs: 0, fallback: step('chargeOther', async () => { c.fallback++; return 'receipt-2'; }, { sideEffect: true }) })), 'wf:charge'],
      ['a nested workflow of one step, under retry', (c) => workflow<any>().then(retry(
        asStep('pay', workflow<any>().then(step('charge', async () => { c.charged++; throw new Error('answer lost'); }, { sideEffect: true }))),
        { attempts: 3, backoffMs: 0, fallback: step('chargeOther', async () => { c.fallback++; return 'receipt-2'; }, { sideEffect: true }) })), 'wf:pay:charge'],
    ];
    it.each(shapes)('%s: the run waits for a person, the first was charged once, the fallback never', async (_n, build, stepKey) => {
      const r = await rigOf(make);
      const c = { charged: 0, fallback: 0 };
      const wf = build(c);
      const got = await wf.runResumable({}, { runId: 'x', journal: r.journal });
      expect(got).toMatchObject({ status: 'suspended', reason: { kind: 'outcome', message: expect.stringContaining('answer lost') } });
      expect(c).toEqual({ charged: 1, fallback: 0 });
      // again and again: still waiting, still one charge
      for (let i = 0; i < 2; i++) expect(await wf.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'suspended', reason: { kind: 'outcome' } });
      expect(c).toEqual({ charged: 1, fallback: 0 });
      expect(await getWorkflowRunStatus(r.journal, 'x')).toMatchObject({ status: 'suspended' });
      // the person says it landed: the fallback is no stand-in for a step that did happen
      expect(await resolveWorkflowStep(r.journal, { runId: 'x', stepKey }, { kind: 'landed', output: 'receipt-1' })).toBe(true);
      expect(await wf.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'completed', output: 'receipt-1' });
      expect(c).toEqual({ charged: 1, fallback: 0 });
    });

    it('`run()` throws the wait, not an error; a person saying "never fired" lets the step run again, and still no fallback', async () => {
      const r = await rigOf(make);
      const c = { charged: 0, fallback: 0 };
      const wf = shapes[0]![1](c);
      await expect(wf.run({}, { runId: 'y', journal: r.journal })).rejects.toBeInstanceOf(WorkflowSuspended);
      expect(await resolveWorkflowStep(r.journal, { runId: 'y', stepKey: 'wf:charge' }, { kind: 'never-fired' })).toBe(true);
      expect(await wf.runResumable({}, { runId: 'y', journal: r.journal })).toMatchObject({ status: 'suspended', reason: { kind: 'outcome' } });
      expect(c).toEqual({ charged: 2, fallback: 0 }); // it ran again by the person's word, was lost again, and the run waits again
    });
  });

  describe('a body that outlives its claim', () => {
    it('is not run by a second caller, "never fired" is refused while it runs, and it is paid once', async () => {
      const r = await rigOf(make);
      let paid = 0; const inside = signal(); const hold = latch(); let recoverAsked = 0;
      const wf = workflow<any>().then(step('pay', async () => { paid++; inside.fire(); await hold.opened; return 'receipt'; }, {
        sideEffect: true, claimTtlMs: 1000,
        recover: async () => { recoverAsked++; return { done: false }; }, // an honest-looking "it did not happen"
      }));
      const first = wf.runResumable({}, { runId: 'x', journal: r.journal });
      await inside.fired;
      // the body outlives the claim's first life when the claim is renewed: the row's claim time moves while the body works
      const stamp = async () => JSON.stringify((await r.row('x', 'wf:pay'))?.claimStartedAt, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      const claimed = await stamp();
      for (let i = 0; i < 100_000 && (await stamp()) === claimed; i++) await turns(2);
      expect(await stamp(), 'the claim was renewed while the body works').not.toBe(claimed);

      // the caller's short ttl does not shorten the row's own claim life
      expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }))).toMatchObject({ name: 'RunBusyError' });
      expect(await resolveWorkflowStep(r.journal, { runId: 'x', stepKey: 'wf:pay', claimTtlMs: 1 }, { kind: 'never-fired' })).toBe(false);
      expect(await resolveWorkflowStep(r.journal, { runId: 'x', stepKey: 'wf:pay', claimTtlMs: 1 }, { kind: 'landed', output: 'guess' })).toBe(false);
      expect(await r.row('x', 'wf:pay')).toMatchObject({ state: 'running' });
      hold.open();
      expect(await first).toMatchObject({ status: 'completed', output: 'receipt' });
      expect(paid).toBe(1);
      expect(recoverAsked).toBe(0);
      expect(await r.row('x', 'wf:pay')).toMatchObject({ state: 'succeeded', output: { value: 'receipt' } });
    });
  });

  describe('an unmarked step does not run twice while another leg works', () => {
    it('an answer that comes meanwhile is kept and used, the step ran once', async () => {
      const r = await rigOf(make);
      let ran = 0; const inside = signal(); const hold = latch();
      const wf = workflow<any>().parallel([
        step('work', async () => { ran++; inside.fire(); await hold.opened; return 'worked'; }),
        waitForResume('ok'),
      ], 'p').then(step('end', async (x: any) => ({ end: x })));
      const first = wf.runResumable({}, { runId: 'x', journal: r.journal });
      await inside.fired;
      const refused = await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }, { resume: { ok: 'yes' } }));
      expect(refused).toMatchObject({ name: 'RunBusyError', answersKept: ['ok'] });
      hold.open();
      expect(await first).toMatchObject({ status: 'completed' });
      expect(ran).toBe(1);
    });

    it('a restart that comes meanwhile is refused; the run then ends failed, a start after it does not run the finished leg again', async () => {
      const r = await rigOf(make);
      let ran = 0; let fails = 0; const inside = signal(); const hold = latch();
      const wf = workflow<any>().parallel([
        step('bad', async () => { fails++; throw new Error('bad down'); }),
        step('work', async () => { ran++; inside.fire(); await hold.opened; return 'worked'; }),
      ], 'p');
      const first = caught(wf.runResumable({}, { runId: 'x', journal: r.journal }));
      await inside.fired;
      await turns();
      expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }))).toMatchObject({ name: 'RunBusyError' });
      expect(ran).toBe(1);
      hold.open();
      const ended = await first;
      expect(ended).toMatchObject({ message: expect.stringContaining('bad down') });
      expect(failedStepsOf(ended).map((f) => f.stepId)).toEqual(['bad']);
      // started again: `bad` is tried again, `work` has its output and does not run
      expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }))).toMatchObject({ message: expect.stringContaining('bad down') });
      expect(fails).toBe(2);
      expect(ran).toBe(1);
    });
  });
});

// ONE CALL AT A TIME, on every store: a second call on a run another call executes is refused (RunBusyError), runs no step and
// writes nothing; an answer it brings is kept (`answersKept`) and the working call uses it. An answer, or a
// `resolveWorkflowStep` verdict, that lands just before or just after the transaction that suspends the run is not lost.
// ORDER, NOT TIMING: the calls are ordered by gates, and the suspend transaction is wrapped to run the other call at its edge.
import { describe, it, expect } from 'vitest';
import { workflow, step, waitForResume, resolveWorkflowStep, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { rigOf, latch, signal, caught, type KRig } from './karar-a/rig.js';

/**
 * A call made from OUTSIDE the call at work (a call made from inside it, even through a hook, is part of it): started here, run when
 * `go()` is called, answered by `result`.
 */
function outsideCall<T>(call: () => Promise<T>) {
  const start = signal();
  const result = start.fired.then(() => caught(call()));
  return { go: () => { start.fire(); return result; } };
}

/** Runs `before` / `after` around the store's suspend transaction (once for each suspend). */
function aroundSuspend(r: KRig, hooks: { before?: () => Promise<void>; after?: () => Promise<void> }) {
  const w = r.store.workflow as any;
  const real = w.suspendRun.bind(w);
  w.suspendRun = async (i: unknown) => { await hooks.before?.(); const out = await real(i); await hooks.after?.(); return out; };
}

describe.each(STORES)('one call at a time — %s', (_name, make) => {
  describe('a second call while one works', () => {
    it.each(['run', 'runResumable', 'gnl.runWorkflow'] as const)('through %s: refused as busy, no step runs, nothing is written', async (door) => {
      const r = await rigOf(make);
      let ran = 0; const inside = signal(); const hold = latch();
      const wf = workflow<any>().then(step('a', async () => { ran++; inside.fire(); await hold.opened; return 'a'; })).then(step('b', async () => 'b'));
      const gnl = createGnl({ storage: r.storage, workflows: { wf } } as never) as any;
      const call = (): Promise<unknown> => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('wf', {}, { runId: 'x' }) : (wf as any)[door]({}, { runId: 'x', journal: r.journal }));
      const first = call();
      await inside.fired;
      const before = await everything(r.journal);
      expect(await caught(call())).toMatchObject({ name: 'RunBusyError', runId: 'x', atLockAcquisition: true });
      expect(await everything(r.journal)).toEqual(before);
      expect(ran).toBe(1);
      hold.open();
      await first;
      expect(ran).toBe(1);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed' });
    });
  });

  it('the answer a refused call brought is kept and used by the call at work', async () => {
    const r = await rigOf(make);
    let ended = 0; const inside = signal(); const hold = latch();
    const wf = workflow<any>()
      .then(step('work', async () => { inside.fire(); await hold.opened; return 1; }))
      .then(waitForResume('ok'))
      .then(step('end', async (said: any) => { ended++; return { said }; }));
    const first = wf.runResumable({}, { runId: 'x', journal: r.journal });
    await inside.fired;
    expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }, { resume: { ok: 'yes' } }))).toMatchObject({ name: 'RunBusyError', answersKept: ['ok'] });
    hold.open();
    expect(await first).toMatchObject({ status: 'completed', output: { said: expect.anything() } });
    expect(JSON.stringify((await first as any).output)).toContain('yes');
    expect(ended).toBe(1);
  });

  describe('an answer landing at the edge of the suspend transaction', () => {
    const flow = (ran: { end: number }) => workflow<any>()
      .then(step('work', async () => 1))
      .then(waitForResume('ok'))
      .then(step('end', async (said: unknown) => { ran.end++; return { said }; }));

    it('just BEFORE it: the suspend finds the answer and the run goes on, to its end once', async () => {
      const r = await rigOf(make);
      const ran = { end: 0 }; const wf = flow(ran);
      const other = outsideCall(() => wf.runResumable({}, { runId: 'x', journal: r.journal }, { resume: { ok: 'yes' } }));
      let refused: unknown;
      aroundSuspend(r, { before: async () => { refused = await other.go(); } });
      const got = await wf.runResumable({}, { runId: 'x', journal: r.journal }) as any;
      expect(refused).toMatchObject({ name: 'RunBusyError', answersKept: ['ok'] });
      expect(got).toMatchObject({ status: 'completed' });
      expect(JSON.stringify(got.output)).toContain('yes');
      expect(ran.end).toBe(1);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed' });
    });

    it('just AFTER it: the second call is let in, uses the answer, ends the run once; the first call says suspended', async () => {
      const r = await rigOf(make);
      const ran = { end: 0 }; const wf = flow(ran);
      const other = outsideCall(() => wf.runResumable({}, { runId: 'x', journal: r.journal }, { resume: { ok: 'yes' } }));
      let second: any;
      aroundSuspend(r, { after: async () => { second = await other.go(); } });
      const got = await wf.runResumable({}, { runId: 'x', journal: r.journal }) as any;
      expect(got).toMatchObject({ status: 'suspended' });
      expect(second).toMatchObject({ answered: { status: 'completed' } });
      expect(JSON.stringify(second.answered.output)).toContain('yes');
      expect(ran.end).toBe(1);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed' });
    });
  });

  describe('a person\'s verdict on a doubtful step, at the edge of the suspend transaction', () => {
    const flow = (c: { paid: number; end: number }) => workflow<any>()
      .parallel([
        step('pay', async () => { c.paid++; throw new Error('answer lost'); }, { sideEffect: true }),
        step('other', async () => 'other'),
      ], 'p')
      .then(step('end', async () => { c.end++; return 'done'; }));
    const say = (r: KRig) => resolveWorkflowStep(r.journal, { runId: 'x', stepKey: 'wf:p/pay' }, { kind: 'landed', output: 'receipt' });

    it('just BEFORE it: the run does not wait for an answer it already has', async () => {
      const r = await rigOf(make);
      const c = { paid: 0, end: 0 }; const wf = flow(c);
      let said: unknown;
      aroundSuspend(r, { before: async () => { said = await say(r); } });
      const got = await wf.runResumable({}, { runId: 'x', journal: r.journal }) as any;
      expect(said).toBe(true);
      if (got.status === 'suspended') expect(await wf.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'completed' });
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed' });
      expect(c).toEqual({ paid: 1, end: 1 });
    });

    it('just AFTER it: the run waits, the next start takes the verdict, nothing is paid again', async () => {
      const r = await rigOf(make);
      const c = { paid: 0, end: 0 }; const wf = flow(c);
      let said: unknown;
      aroundSuspend(r, { after: async () => { said = await say(r); } });
      const got = await wf.runResumable({}, { runId: 'x', journal: r.journal }) as any;
      expect(got).toMatchObject({ status: 'suspended', reason: { kind: 'outcome' } });
      expect(said).toBe(true);
      expect(await wf.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'completed' });
      expect(await getWorkflowRunStatus(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect(c).toEqual({ paid: 1, end: 1 });
    });
  });
});

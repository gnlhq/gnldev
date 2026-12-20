// The workflow run's races on every store, by THE INTERLEAVING STEPPER at every statement of the first call (plan A6,
// THE WORKFLOW ROWS): two suspends of one run give one `suspend_seq` step each (THE SUSPEND'S LOCK, PL55b); a resume
// payload sent while the run suspends at that wait is kept and the wait ends `waiting` (A WAIT THAT CAME AHEAD, W24);
// a cancel racing a completion: the one that commits first wins (a completion first → the cancel answers `false` and
// writes nothing); two failed attempts counted at once accumulate (THE COUNTER's one atomic add). SQLite has one
// writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { eachLeg, rowOf, waitsOf, wfCols, wfRun } from './fixture.js';

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

eachLeg('workflow: races', (leg, it) => {
  it('two suspends of one run stepped at every statement of the first: each its own `suspend_seq` step, the first point left `woken`', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const suspend = (o: string, k: string) => () => s.workflow.suspendRun({ orgId: o, runId: 'w', stepId: k, waitKey: k, reason: { kind: 'resume' } });
    await wfRun(s, 'scratch', 'w');
    const N = await statementsOf(r, 'workflow.suspendRun', suspend('scratch', 'a'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await wfRun(s, o, 'w');
      const out = await stepAt(r, 'workflow.suspendRun', n, suspend(o, 'a'), suspend(o, 'b'));
      expect([out.first.status, out.second.status], `n=${n}`).toEqual(['fulfilled', 'fulfilled']);
      const seqs = [out.first, out.second].map((x) => (x as PromiseFulfilledResult<{ suspendSeq: number }>).value.suspendSeq).sort();
      expect(seqs, `n=${n}`).toEqual([1, 2]);
      expect((await wfCols(s, o, 'w'))?.suspend_seq, `n=${n}`).toBe(2);
      const w = await waitsOf(s, o, 'w');
      expect(Object.values(w).map((x) => `${x.state}@${x.suspendSeq}`).sort(), `n=${n}`).toEqual(['waiting@2', 'woken@1']);
    }
    await s.close();
  }, 600_000);

  it('a resume payload sent at every statement of the suspend at its wait: kept, and the wait ends `waiting` at its point', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const suspend = (o: string) => () => s.workflow.suspendRun({ orgId: o, runId: 'w', stepId: 'a', waitKey: 'a', reason: { kind: 'resume' } });
    await wfRun(s, 'scratch', 'w');
    const N = await statementsOf(r, 'workflow.suspendRun', suspend('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await wfRun(s, o, 'w');
      const out = await stepAt(r, 'workflow.suspendRun', n, suspend(o), () => s.workflow.putResumePayload({ orgId: o, runId: 'w', waitKey: 'a', payload: { yes: n } }));
      expect([out.first.status, out.second.status], `n=${n}`).toEqual(['fulfilled', 'fulfilled']);
      expect(await s.workflow.readResumePayload({ orgId: o, runId: 'w', waitKey: 'a' }), `n=${n}`).toEqual({ payload: { yes: n } });
      expect((await waitsOf(s, o, 'w')).a, `n=${n}`).toEqual({ state: 'waiting', suspendSeq: 1 });
    }
    await s.close();
  }, 600_000);

  for (const first of ['cancel', 'complete'] as const) {
    it(`a workflow cancel and a completion, the ${first} stepped at every statement: the one that commits first wins`, async () => {
      const r = await openRecorded(await leg.fresh());
      const s = r.store;
      const op = first === 'cancel' ? 'workflow.cancelRun' : 'workflow.completeRun';
      const prep = async (o: string) => { await wfRun(s, o, 'w'); await s.workflow.suspendRun({ orgId: o, runId: 'w', stepId: 'a', waitKey: 'a' }); };
      const cancel = (o: string) => () => s.workflow.cancelRun({ orgId: o, runId: 'w', reason: 'stop' });
      const complete = (o: string) => () => s.workflow.completeRun({ orgId: o, runId: 'w' });
      await prep('scratch');
      const N = await statementsOf(r, op, first === 'cancel' ? cancel('scratch') : complete('scratch'));
      for (let n = 1; n <= N; n++) {
        const o = `o-${n}`;
        await prep(o);
        const out = first === 'cancel' ? await stepAt(r, op, n, cancel(o), complete(o)) : await stepAt(r, op, n, complete(o), cancel(o));
        const c = first === 'cancel' ? out.first : out.second;
        expect(c.status, `n=${n}`).toBe('fulfilled');
        const flag = await rowOf(s, 'runs', { org_id: o, run_id: 'w' }, { canceled_at: 'time', wf_status: 'text' });
        if ((c as PromiseFulfilledResult<boolean>).value === false) expect(flag, `n=${n}`).toEqual({ canceled_at: null, wf_status: 'completed' });
        else expect(flag?.canceled_at, `n=${n}`).not.toBeNull();
      }
      await s.close();
    }, 600_000);
  }

  it('two failed attempts counted at once, the first stepped at every statement: the counter accumulates (1 and 2)', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const count = (o: string) => () => s.workflow.countAttempt({ orgId: o, runId: 'w', stepKey: 'wf:a' });
    await wfRun(s, 'scratch', 'w');
    const N = await statementsOf(r, 'workflow.countAttempt', count('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await wfRun(s, o, 'w');
      const out = await stepAt(r, 'workflow.countAttempt', n, count(o), count(o));
      const got = [out.first, out.second].map((x) => (x as PromiseFulfilledResult<number>).value).sort();
      expect(got, `n=${n}`).toEqual([1, 2]);
      expect((await s.workflow.readStep({ orgId: o, runId: 'w', stepKey: 'wf:a' }))?.state, `n=${n}`).toBe('released');
    }
    await s.close();
  }, 600_000);
});

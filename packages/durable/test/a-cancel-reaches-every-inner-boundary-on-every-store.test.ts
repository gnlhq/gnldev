// A cancel is read before every step that has not run, at EVERY boundary inside a run, on every store: a parallel leg, a step of
// a nested workflow, the next round of a loop, the next attempt of a retry, its fallback. The step at work is not interrupted; the
// one that would run next does not; the answer is canceled (never an error of the retry or the loop, never `completed`), the run
// row and the workflow status say canceled, and a suspend never overwrites a run that is canceled or completed.
// ORDER, NOT TIMING: the cancel is made from inside the step at work.
import { describe, it, expect } from 'vitest';
import { workflow, step, asStep, retry, waitForResume, cancelWorkflowRun, getWorkflowRunStatus } from '@gnldev/workflow';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { rigOf, type KRig } from './karar-a/rig.js';

const CANCELED = { status: 'canceled', reason: 'stop' };

describe.each(STORES)('a cancel reaches every inner boundary — %s', (_name, make) => {
  const cancel = (r: KRig) => async () => { expect(await cancelWorkflowRun(r.journal, 'x', { reason: 'stop' })).toBe(true); };
  const ends = async (r: KRig, answer: unknown) => {
    expect(answer).toMatchObject(CANCELED);
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', status: 'canceled', wf_status: 'canceled' });
    expect((await getWorkflowRunStatus(r.journal, 'x'))?.status).toBe('canceled');
  };

  it('a parallel leg: canceled before the step, no leg runs', async () => {
    const r = await rigOf(make); const ran: string[] = [];
    const wf = workflow<any>().then(step('a', async () => { ran.push('a'); await cancel(r)(); return 1; }))
      .parallel([step('l1', async () => { ran.push('l1'); return 1; }), step('l2', async () => { ran.push('l2'); return 2; })], 'p');
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect(ran).toEqual(['a']);
  });

  it('a parallel leg at work when the cancel lands: no leg is cut off, the step after the parallel does not run', async () => {
    const r = await rigOf(make); const ran: string[] = [];
    const wf = workflow<any>().parallel([
      step('l1', async () => { ran.push('l1'); await cancel(r)(); return 1; }),
      step('l2', async () => { ran.push('l2'); return 2; }),
    ], 'p').then(step('after', async () => { ran.push('after'); return 3; }));
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect(ran).toContain('l1'); expect(ran).not.toContain('after');
  });

  it('a step of a nested workflow: the next nested step does not run', async () => {
    const r = await rigOf(make); const ran: string[] = [];
    const inner = workflow<any>().then(step('n1', async () => { ran.push('n1'); await cancel(r)(); return 1; })).then(step('n2', async () => { ran.push('n2'); return 2; }));
    const wf = workflow<any>().then(asStep('n', inner)).then(step('after', async () => { ran.push('after'); return 3; }));
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect(ran).toEqual(['n1']);
  });

  it('a loop round: the next round does not run, the loop does not run out of rounds', async () => {
    const r = await rigOf(make); const rounds: number[] = [];
    const wf = workflow<any>().loop(async (i: number, n: number) => { rounds.push(n); if (n === 1) await cancel(r)(); return i + 1; }, () => true, { maxIters: 5 });
    await ends(r, await wf.runResumable(0, { runId: 'x', journal: r.journal }));
    expect(rounds).toEqual([0, 1]);
  });

  it('a retry attempt: the next attempt does not run, no fallback, no RetryExhaustedError', async () => {
    const r = await rigOf(make); let tries = 0; let fell = 0;
    const wf = workflow<any>().then(retry(step('t', async () => { tries++; if (tries === 2) await cancel(r)(); throw new Error(`down ${tries}`); }),
      { attempts: 5, backoffMs: 0, fallback: step('fb', async () => { fell++; return 'fb'; }) }));
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect({ tries, fell }).toEqual({ tries: 2, fell: 0 });
  });

  it('a retry\'s fallback: a cancel in the last attempt means the fallback does not start', async () => {
    const r = await rigOf(make); let fell = 0;
    const wf = workflow<any>().then(retry(step('t', async () => { await cancel(r)(); throw new Error('down'); }),
      { attempts: 1, fallback: step('fb', async () => { fell++; return 'fb'; }) }));
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect(fell).toBe(0);
  });

  it('a fallback at work when the cancel lands: it finishes, the run reads canceled, not completed', async () => {
    const r = await rigOf(make); let fell = 0;
    const wf = workflow<any>().then(retry(step('t', async () => { throw new Error('down'); }),
      { attempts: 1, fallback: step('fb', async () => { fell++; await cancel(r)(); return 'fb'; }) })).then(step('after', async () => 'after'));
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect(fell).toBe(1);
  });

  it('a wait beside a leg that cancels: the run is canceled, the suspend does not overwrite it', async () => {
    const r = await rigOf(make);
    const wf = workflow<any>().parallel([step('l1', async () => { await cancel(r)(); return 1; }), waitForResume('ok')], 'p');
    await ends(r, await wf.runResumable({}, { runId: 'x', journal: r.journal }));
  });

  it('the store\'s suspend on a canceled or a completed run writes nothing and says why', async () => {
    const r = await rigOf(make);
    const w = r.store.workflow as any;
    const done = workflow<any>().then(step('a', async () => 1));
    await done.runResumable({}, { runId: 'c', journal: r.journal });
    const before = await everything(r.journal);
    expect(await w.suspendRun({ ...r.at, runId: 'c', stepId: 'a', waitKey: 'w' })).toEqual({ outcome: 'completed' });
    expect(await everything(r.journal)).toEqual(before);

    const g = workflow<any>().then(step('a', async () => { await cancelWorkflowRun(r.journal, 'k', { reason: 'stop' }); return 1; })).then(step('b', async () => 2));
    await g.runResumable({}, { runId: 'k', journal: r.journal });
    const mid = await everything(r.journal);
    expect(await w.suspendRun({ ...r.at, runId: 'k', stepId: 'b', waitKey: 'w' })).toMatchObject({ outcome: 'canceled', reason: 'stop' });
    expect(await everything(r.journal)).toEqual(mid);
    expect(await runRow(r.journal, 'k')).toMatchObject({ outcome: 'canceled' });
  });
});

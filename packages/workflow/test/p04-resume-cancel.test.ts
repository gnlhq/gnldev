// P0.4 (AUDIT-R2): typed HITL resume (waitForResume/ctx.resumeData) + durable cross-process
// cancel (cancelWorkflowRun) + the suspended-run registry (getWorkflowRunStatus/listWorkflowRuns).
import { describe, it, expect } from 'vitest';
import {
  workflow, step, asStep, waitForResume,
  cancelWorkflowRun, getWorkflowRunStatus, listWorkflowRuns,
} from '../src/index.js';
import { storeJournal, outputOf, putResume } from './fixtures/store-journal.js';

const memJournal = storeJournal;

describe('@gnldev/workflow P0.4 — waitForResume', () => {
  it('(a) suspends carrying waitId; runResumable({resume}) completes with the payload AS the step output', async () => {
    const journal = memJournal();
    const wf = workflow<string>()
      .then(step('prepare', async (s: string) => s + '!'))
      .then(waitForResume<{ ok: boolean }>('approval'));
    const ctx = { runId: 'r-a', journal };

    const r1 = await wf.runResumable('hey', ctx);
    expect(r1).toEqual({ status: 'suspended', stepId: 'approval', waitId: 'approval', reason: { kind: 'resume' } });
    // prepare already ran and is journaled — resume must not re-run it.
    expect(await outputOf(journal, 'r-a', 'prepare')).toEqual({ output: 'hey!' });

    const r2 = await wf.runResumable('hey', ctx, { resume: { approval: { ok: true } } });
    expect(r2).toEqual({ status: 'completed', output: { ok: true } });
  });

  it('(b) a validate() throw does NOT consume the payload — overwriting it and re-resuming succeeds', async () => {
    const journal = memJournal();
    const wf = workflow<string>().then(
      waitForResume<{ ok: boolean }>('approval', {
        validate: (v: any) => {
          if (typeof v?.ok !== 'boolean') throw new Error('bad payload: ok must be boolean');
          return v;
        },
      }),
    );
    const ctx = { runId: 'r-b', journal };
    await wf.runResumable('hey', ctx); // suspends

    await expect(wf.runResumable('hey', ctx, { resume: { approval: { ok: 'nope' } } })).rejects.toThrow('bad payload');
    // not consumed: no journaled step output, and the run is still resumable (not terminal).
    expect(await outputOf(journal, 'r-b', 'approval')).toBeUndefined();

    // the operator overwrites the payload with a corrected one — the SAME waitId, delivered again.
    const r2 = await wf.runResumable('hey', ctx, { resume: { approval: { ok: true } } });
    expect(r2).toEqual({ status: 'completed', output: { ok: true } });
  });

  it('(c) crash-sim: a resume payload delivered but never consumed survives for a later runResumable call (same journal, fresh ctx object)', async () => {
    const journal = memJournal();
    const wf = workflow<string>().then(waitForResume<{ ok: boolean }>('approval'));
    const ctx1 = { runId: 'r-c', journal };
    await wf.runResumable('hey', ctx1); // suspends

    // Simulate: an operator/process delivers the resume payload directly into the journal (the documented
    // store's own write of a resume payload, the one runResumable({resume}) makes) and then "crashes" WITHOUT
    // the delivering runResumable call ever consuming it (here: we never even ran runResumable with
    // `resume` — we write the exact same record runResumable({resume}) would have written).
    await putResume(journal, 'r-c', 'approval', { ok: true });

    // A brand-new process picks it up: a FRESH ctx object (same journal instance), no `resume` option at all.
    const ctx2 = { runId: 'r-c', journal };
    const r2 = await wf.runResumable('hey', ctx2);
    expect(r2).toEqual({ status: 'completed', output: { ok: true } });
  });
});

describe('@gnldev/workflow P0.4 — cancelWorkflowRun', () => {
  it('(d) cancels a suspended run FOREVER — a resume is refused as canceled, again on a second attempt; canceling an already-completed run is a no-op (false)', async () => {
    const journal = memJournal();
    const wf = workflow<string>().then(waitForResume('approval'));
    const ctx = { runId: 'r-d', journal };
    const r1 = await wf.runResumable('hey', ctx);
    expect(r1.status).toBe('suspended');

    const cancelled = await cancelWorkflowRun(journal, 'r-d', { reason: 'operator abort' });
    expect(cancelled).toBe(true);

    const refusal = { name: 'RunCanceledError', code: 'run_canceled', runId: 'r-d', reason: 'operator abort' };
    await expect(wf.runResumable('hey', ctx, { resume: { approval: { ok: true } } })).rejects.toMatchObject(refusal);

    // FOREVER: a second resume attempt (even with a fresh ctx object) stays canceled.
    await expect(wf.runResumable('hey', { runId: 'r-d', journal }, { resume: { approval: { ok: true } } })).rejects.toMatchObject(refusal);

    const status = await getWorkflowRunStatus(journal, 'r-d');
    expect(status).toMatchObject({ status: 'canceled', stepId: 'approval', reason: 'operator abort' });

    // Canceling an already-COMPLETED run is a no-op.
    const journal2 = memJournal();
    const wf2 = workflow<number>().then(step('a', async (n: number) => n + 1));
    const ctx2 = { runId: 'r-d2', journal: journal2 };
    const done = await wf2.runResumable(1, ctx2);
    expect(done.status).toBe('completed');
    const cancelledAfterDone = await cancelWorkflowRun(journal2, 'r-d2');
    expect(cancelledAfterDone).toBe(false);
    const status2 = await getWorkflowRunStatus(journal2, 'r-d2');
    expect(status2?.status).toBe('completed'); // stays completed, not clobbered into 'canceled'
  });

  it('(e) an aborted signal cancels BETWEEN steps and durably writes the flag — a later call without any signal is refused as canceled', async () => {
    const journal = memJournal();
    const wf = workflow<number>()
      .then(step('a', async (n: number) => n + 1))
      .then(step('b', async (n: number) => n * 10));
    const ctx = { runId: 'r-e', journal };
    const ctrl = new AbortController();
    ctrl.abort();

    const r1 = await wf.runResumable(1, ctx, { signal: ctrl.signal });
    expect(r1).toEqual({ status: 'canceled', stepId: 'a', reason: 'signal' });
    // step 'a' never actually ran — the cancel check fires BEFORE the step at that position.
    expect(await outputOf(journal, 'r-e', 'a')).toBeUndefined();

    // the durable cancel now applies even to a call WITHOUT any signal at all.
    await expect(wf.runResumable(1, ctx)).rejects.toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'r-e', reason: 'signal' });
    expect((await getWorkflowRunStatus(journal, 'r-e'))?.status).toBe('canceled');
    expect(await outputOf(journal, 'r-e', 'a')).toBeUndefined(); // still never ran
  });
});

describe('@gnldev/workflow P0.4 — listWorkflowRuns / getWorkflowRunStatus registry', () => {
  it('(f) filters by status with stepId/waitId; a completed run moves out of "suspended" into "completed"; is refused on an object with no store port', async () => {
    const journal = memJournal();
    const wf = workflow<string>().then(waitForResume('approval'));
    const ctx = { runId: 'r-f', journal };
    await wf.runResumable('hey', ctx);

    const suspendedList = await listWorkflowRuns(journal, { status: 'suspended' });
    expect(suspendedList).toHaveLength(1);
    expect(suspendedList[0]).toMatchObject({ runId: 'r-f', status: 'suspended', stepId: 'approval', waitId: 'approval' });

    await wf.runResumable('hey', ctx, { resume: { approval: { ok: true } } });

    const completedList = await listWorkflowRuns(journal, { status: 'completed' });
    expect(completedList.map((r) => r.runId)).toContain('r-f');
    const suspendedAfter = await listWorkflowRuns(journal, { status: 'suspended' });
    expect(suspendedAfter.find((r) => r.runId === 'r-f')).toBeUndefined();

    // no filter → both would show up across multiple runs; sanity check unfiltered call works too.
    const all = await listWorkflowRuns(journal);
    expect(all.some((r) => r.runId === 'r-f' && r.status === 'completed')).toBe(true);

    // an object with no store port (a hand-made { get, put, listKeys }) → a clear, explicit error, not a silent empty list
    // (CHANGELOG: "An object without the link ... is refused at run time with `StorePortMissingError` ... `listWorkflowRuns` ... take the same object").
    const handMade = { get: async () => undefined, put: async () => undefined, listKeys: async () => [] };
    await expect(listWorkflowRuns(handMade as any, {})).rejects.toMatchObject({ name: 'StorePortMissingError' });
  });
});

describe('FLOW-08 — workflowName mirrored into the wfrun: status record', () => {
  it('(a) opts.workflowName is written into the wfrun: record and returned by getWorkflowRunStatus/listWorkflowRuns', async () => {
    const journal = memJournal();
    const wf = workflow<string>().then(waitForResume('approval'));
    const ctx = { runId: 'r-flow08-a', journal };

    await wf.runResumable('hey', ctx, { workflowName: 'my-workflow' });

    const status = await getWorkflowRunStatus(journal, 'r-flow08-a');
    expect(status?.workflowName).toBe('my-workflow');

    const list = await listWorkflowRuns(journal, { status: 'suspended' });
    expect(list.find((r) => r.runId === 'r-flow08-a')?.workflowName).toBe('my-workflow');

    // reaches 'completed' too.
    await wf.runResumable('hey', ctx, { resume: { approval: { ok: true } }, workflowName: 'my-workflow' });
    const completedStatus = await getWorkflowRunStatus(journal, 'r-flow08-a');
    expect(completedStatus).toEqual({
      runId: 'r-flow08-a',
      status: 'completed',
      workflowName: 'my-workflow',
      updatedAt: completedStatus!.updatedAt,
      suspendSeq: 1, // suspended once, then completed: the counter is carried over
    });
  });

  it('(b) omitted workflowName → the status is exactly the pre-FLOW-08 shape (no workflowName key at all)', async () => {
    const journal = memJournal();
    const wf = workflow<string>().then(waitForResume('approval'));
    const ctx = { runId: 'r-flow08-b', journal };

    await wf.runResumable('hey', ctx); // no workflowName passed

    const raw = (await getWorkflowRunStatus(journal, 'r-flow08-b')) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('workflowName');
    expect(raw).toEqual({
      runId: 'r-flow08-b',
      status: 'suspended',
      stepId: 'approval',
      waitId: 'approval',
      reason: { kind: 'resume' },
      updatedAt: raw.updatedAt,
      suspendSeq: 1,
    });

    const status = await getWorkflowRunStatus(journal, 'r-flow08-b');
    expect(status?.workflowName).toBeUndefined();
  });
});

describe('@gnldev/workflow P0.4 — nested asStep + waitForResume', () => {
  it('(g) an inner waitForResume suspends OUTWARD; the resume payload (addressed by waitId, per-run namespace) reaches the inner step', async () => {
    const journal = memJournal();
    const inner = workflow<string>().then(waitForResume<{ approved: boolean }>('innerApproval'));
    const outer = workflow<string>()
      .then(step('outerPrep', async (s: string) => s + '-prepped'))
      .then(asStep('inner', inner))
      .then(step('outerFinish', async (v: any) => ({ finished: v })));
    const ctx = { runId: 'r-g', journal };

    const r1 = await outer.runResumable('start', ctx);
    expect(r1).toEqual({ status: 'suspended', stepId: 'inner', waitId: 'innerApproval', reason: { kind: 'resume' } });
    // the outer step BEFORE the nested workflow already ran and is journaled.
    expect(await outputOf(journal, 'r-g', 'outerPrep')).toEqual({ output: 'start-prepped' });

    const r2 = await outer.runResumable('start', ctx, { resume: { innerApproval: { approved: true } } });
    expect(r2).toEqual({ status: 'completed', output: { finished: { approved: true } } });
    // outerPrep did NOT re-run (still the same journaled value; no way to observe a re-run here directly,
    // but the nested step's namespaced key proves the resume reached the INNER step, not a top-level one).
    expect(await outputOf(journal, 'r-g', 'inner:innerApproval')).toEqual({ output: { approved: true } });
  });
});

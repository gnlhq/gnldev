// D3-A (AUDIT-R2 surface): studio's durable-flag-only cancel affordances — the studio-side
// counterparts of @gnldev/server's POST /runs/:id/cancel (P0.3/P2-cancel) and POST /workflows/runs/:id/cancel
// (P0.4). Studio keeps no in-process AbortController registry (see server.ts's own JSDoc on both routes),
// so both endpoints are the durable-flag path only: cancelAgentRun's cross-worker flag for agent runs,
// and the same `${runId}:wf:_canceled` + `wfrun:<runId>` write @gnldev/workflow's cancelWorkflowRun performs
// for workflow runs (see workflow-p04.test.ts's comment on this exact key shape).
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, claimRunOwner, STAFF, workflowRunStatusOf } from '@gnldev/durable';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createStudioApi, type WorkflowDef } from '../src/server.js';
import { call } from './call.js';

const post = (app: any, path: string, body: unknown = {}) =>
  call(app, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('POST /runs/:id/cancel (durable-flag only)', () => {
  it('writes the cancelAgentRun flag, audits, reports capability — idempotent', async () => {
    const journal = new InMemoryJournal();
    await claimRunOwner(journal, 'r1', STAFF, { prompt: 'hi' }); // the run is born on the store, with its input
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    expect((await (await call(app, '/capabilities')).json()).runCancel).toBe(true);

    const res = await post(app, '/runs/r1/cancel');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, durable: true });

    // Key shape is an implementation detail of @gnldev/durable's cancel.ts — assert via its own public reader.
    const { agentRunCanceled } = await import('@gnldev/durable');
    expect(await agentRunCanceled(journal, 'r1')).toMatchObject({ reason: 'studio-cancel' });

    const audit = await (await call(app, '/audit?action=run.cancel')).json();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({ target: 'r1', detail: { durable: true } });

    // idempotent: canceling again never errors.
    const again = await post(app, '/runs/r1/cancel');
    expect(again.status).toBe(200);
  });

  it('unknown run id → 404 (no existence leak); without a writable journal → 501', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await post(app, '/runs/does-not-exist/cancel');
    expect(res.status).toBe(404);

    const readOnlyApp = createStudioApi({
      allowOpenAccess: true,
      reader: { listRuns: async () => [], readRun: async () => [] } as any,
    });
    const res2 = await post(readOnlyApp, '/runs/r1/cancel');
    expect(res2.status).toBe(501);
  });
});

describe('POST /workflows/runs/:id/cancel (durable-flag only, mirrors @gnldev/server P0.4)', () => {
  // A real two-step workflow (a step, then a wait for a person's answer): its runs are born, suspended and ended by the
  // engine on the store, so the status the cancel door reads is the status the engine wrote.
  function makeApp(journal: InMemoryJournal) {
    const defs = new Map<string, WorkflowDef>([['order', { name: 'order', steps: [] }]]);
    return createStudioApi({
      allowOpenAccess: true,
      reader: journal,
      gnl: { listAgents: () => [], run: async () => ({ text: 'unused' }) },
      workflowStore: { list: () => [...defs.values()], get: (n) => defs.get(n), set: (d) => { defs.set(d.name, d); }, delete: (n) => { defs.delete(n); } },
      compileWorkflow: (() => workflow<string>()
        .then(step('step-a', async (s: string) => s + '!'))
        .then(waitForResume<{ ok: boolean }>('step-b'))) as any,
    });
  }

  it('cancels a suspended workflow run: the run is canceled on the store and the cancel stops its next step', async () => {
    const journal = new InMemoryJournal();
    const app = makeApp(journal);
    const first = await (await post(app, '/workflows/order/run', { input: 'hi', runId: 'wf-1' })).json();
    expect(first.suspended).toBe(true);
    expect(first.stepId).toBe('step-b');
    expect((await workflowRunStatusOf(journal, 'wf-1'))?.status, 'the run is suspended before the cancel').toBe('suspended');

    expect((await (await call(app, '/capabilities')).json()).workflowRunCancel).toBe(true);

    const res = await post(app, '/workflows/runs/wf-1/cancel');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: true });

    const reg = await workflowRunStatusOf(journal, 'wf-1');
    expect(reg?.status).toBe('canceled');
    expect(reg?.stepId).toBe('step-b');

    const listed = await (await call(app, '/workflows/runs?status=canceled')).json();
    expect(listed.map((r: any) => r.runId)).toContain('wf-1');

    // The cancel does its work: the answer that would have resumed the run is refused, and the run stays canceled.
    const resumed = await post(app, '/workflows/order/run', { input: 'hi', runId: 'wf-1', resume: { 'step-b': { ok: true } } });
    expect(resumed.status).toBe(409);
    expect(await resumed.json()).toMatchObject({ code: 'run_canceled' });
    expect(await workflowRunStatusOf(journal, 'wf-1')).toEqual(reg);

    const audit = await (await call(app, '/audit?action=workflow.cancel')).json();
    expect(audit.items[0]).toMatchObject({ target: 'wf-1', detail: { cancelled: true } });
  });

  // Kept as its own case: 0.18 asserted the canceled registry record still named its wait. Today the canceled run keeps
  // its step id but the status read names no wait (the wait leaves its point as `canceled`); no CHANGELOG line states
  // that change, so the assertion stays as it was and this case is red until the change is ruled on.
  it('a canceled workflow run still names the wait it was suspended on', async () => {
    const journal = new InMemoryJournal();
    const app = makeApp(journal);
    await post(app, '/workflows/order/run', { input: 'hi', runId: 'wf-w' });
    expect((await workflowRunStatusOf(journal, 'wf-w'))?.waitId, 'the suspended run names its wait before the cancel').toBe('step-b');
    expect((await post(app, '/workflows/runs/wf-w/cancel')).status).toBe(200);
    expect((await workflowRunStatusOf(journal, 'wf-w'))?.waitId).toBe('step-b');
  });

  it('a run that is already completed → no-op (cancelled:false)', async () => {
    const journal = new InMemoryJournal();
    const app = makeApp(journal);
    await post(app, '/workflows/order/run', { input: 'hi', runId: 'wf-done' });
    const done = await (await post(app, '/workflows/order/run', { input: 'hi', runId: 'wf-done', resume: { 'step-b': { ok: true } } })).json();
    expect(done.suspended).toBe(false);
    expect((await workflowRunStatusOf(journal, 'wf-done'))?.status, 'the run is completed before the cancel').toBe('completed');

    const res = await post(app, '/workflows/runs/wf-done/cancel');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: false, note: 'run already completed' });
    expect((await workflowRunStatusOf(journal, 'wf-done'))?.status).toBe('completed');
  });

  it('unknown/never-suspended run id → 404 (no existence leak)', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await post(app, '/workflows/runs/does-not-exist/cancel');
    expect(res.status).toBe(404);
  });

  it('a reader with no store behind it → 501 "requires a store", nothing written', async () => {
    // CHANGELOG: "a reader without a port is read-only (the purge, retention, orphan, scheduler and workflow-run
    // routes answer 501 "requires a store")."
    const noCapApp = createStudioApi({ allowOpenAccess: true, reader: { listRuns: async () => [], readRun: async () => [] } as any });
    const res2 = await post(noCapApp, '/workflows/runs/wf-x/cancel');
    expect(res2.status).toBe(501);
  });
});

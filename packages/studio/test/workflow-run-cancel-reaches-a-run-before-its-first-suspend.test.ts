// Studio's POST /workflows/runs/:id/cancel on a workflow run that is executing and has not suspended yet (no workflow
// status): it is canceled (200), the next step does not run, and the run ends canceled. A run that does not exist is
// still 404.
//
// ORDER, NOT TIMING: the cancel lands while the run's first step waits on a latch the test opens after the cancel.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, workflowRunStatusOf } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import { createStudioApi, type WorkflowDef } from '../src/server.js';
import { call } from './call.js';

const post = (app: any, path: string, body: unknown = {}) =>
  call(app, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function latch() {
  let enter!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const opened = new Promise<void>((r) => { open = r; });
  return { entered, open, pass: async () => { enter(); await opened; } };
}

function rig() {
  const journal = new InMemoryJournal();
  const g = latch();
  const ran: string[] = [];
  const defs = new Map<string, WorkflowDef>([['order', { name: 'order', steps: [] }]]);
  const app = createStudioApi({
    allowOpenAccess: true,
    reader: journal,
    gnl: { listAgents: () => [], run: async () => ({ text: 'unused' }) },
    workflowStore: { list: () => [...defs.values()], get: (n) => defs.get(n), set: (d) => { defs.set(d.name, d); }, delete: (n) => { defs.delete(n); } },
    compileWorkflow: (() => workflow<string>()
      .then(step('step-a', async (s: string) => { ran.push('step-a'); await g.pass(); return s + '!'; }))
      .then(step('step-b', async (s: string) => { ran.push('step-b'); return s + '?'; }))) as any,
  });
  return { journal, app, g, ran };
}

describe('Studio POST /workflows/runs/:id/cancel — a run executing before its first suspend', () => {
  it('is canceled: 200 cancelled, the next step does not run, the run ends canceled', async () => {
    const { journal, app, g, ran } = rig();
    const running = post(app, '/workflows/order/run', { input: 'hi', runId: 'wf-live' });
    await g.entered;
    expect(await workflowRunStatusOf(journal, 'wf-live'), 'no workflow status before the first suspend').toBeUndefined();
    const res = await post(app, '/workflows/runs/wf-live/cancel');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: true });
    g.open();
    const body = await (await running).json();
    expect(body.canceled).toBe(true);
    expect(ran).toEqual(['step-a']);
    expect((await workflowRunStatusOf(journal, 'wf-live'))?.status).toBe('canceled');
    const listed = await (await call(app, '/workflows/runs?status=canceled')).json();
    expect(listed.map((r: any) => r.runId)).toEqual(['wf-live']);
  });

  it('a run that does not exist is still 404', async () => {
    const { app } = rig();
    expect((await post(app, '/workflows/runs/does-not-exist/cancel')).status).toBe(404);
  });
});

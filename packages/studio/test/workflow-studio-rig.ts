// A Studio over one store, with one workflow (`prepare`, a wait at `approval`, `act`) every way a run can end is made
// with. `st.gate` holds `prepare` open: the test decides when the step goes on, so no test waits for a time.
import { createGnl, toJournal, type Storage } from '@gnldev/durable';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { createStudioRunner } from '../src/runner.js';
import { call } from './call.js';

export const latch = () => {
  let enter!: () => void; let open!: () => void;
  const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; });
  return { entered, enter, opened, open };
};

export async function workflowStudio(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const ran: string[] = [];
  const st = { gate: undefined as ReturnType<typeof latch> | undefined };
  const w = workflow()
    .then(step('prepare', async (input: string) => { ran.push('prepare'); if (st.gate) { st.gate.enter(); await st.gate.opened; } return `${input}!`; }))
    .then(waitForResume('approval'))
    .then(step('act', async (a: { ok: boolean }) => { ran.push('act'); if (!a.ok) throw new Error('the payment provider refused'); return 'acted'; }));
  const cfg = { storage, workflows: { w } } as never;
  const app = createStudioApi({ allowOpenAccess: true, reader: journal, gnl: createStudioRunner(createGnl(cfg), cfg, { toJsonSchema: () => ({}) } as never) } as never);
  const post = (path: string, body: unknown = {}) => call(app as never, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
  const get = async (path: string) => (await (await call(app as never, path)).json()) as any;
  const run = async (runId: string, extra: Record<string, unknown> = {}) => json(await post('/workflows/w/run', { runId, input: 'x', ...extra }));
  const resume = (runId: string, ok: boolean) => run(runId, { resume: { approval: { ok } } });
  const cancel = async (runId: string) => { const r = await json(await post(`/workflows/runs/${runId}/cancel`)); if (r.body.cancelled !== true) throw new Error(`not canceled: ${JSON.stringify(r)}`); };
  return {
    storage, journal, ran, st, app, get, run, resume, cancel,
    state: (runId: string) => get(`/workflows/run/${runId}`),
    /** The events of `run-stream`, whole once the run's call has returned. */
    stream: async (runId: string) => {
      const text = await (await post('/workflows/w/run-stream', { runId, input: 'x' })).text();
      return text.split('\n\n').filter((e) => e.trim()).map((e) => ({ event: /^event: ?(.*)$/m.exec(e)![1]!, data: JSON.parse(/^data: ?(.*)$/m.exec(e)![1]!) as Record<string, any> }));
    },
    fork: async (runId: string, body: Record<string, unknown>) => json(await post(`/workflows/w/runs/${runId}/fork`, body)),
    /** One run in each state its call can leave it in. */
    make: {
      suspended: async (id: string) => { await run(id); },
      paused: async (id: string) => { await run(id, { maxSteps: 1 }); },
      completed: async (id: string) => { await run(id); await resume(id, true); },
      failed: async (id: string) => { await run(id); await resume(id, false); },
      canceled: async (id: string) => { await run(id); await cancel(id); },
    } as Record<'suspended' | 'paused' | 'completed' | 'failed' | 'canceled', (id: string) => Promise<void>>,
  };
}

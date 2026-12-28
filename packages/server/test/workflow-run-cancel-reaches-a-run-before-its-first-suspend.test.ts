// POST /workflows/runs/:id/cancel on a workflow run that is executing and has not suspended yet (it has no workflow
// status): the run is canceled (200), its next step does not run, and it ends canceled. The visibility rules stay: a run
// that does not exist is 404, and a run of another organization or of another end user is refused with the very same
// 404 a missing run gets (no more is revealed), and that run goes on to completed, untouched.
//
// ORDER, NOT TIMING: the cancel lands while the run's first step waits on a latch the test opens after the cancel.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, readRunOutcome, agentRunCanceled, withOrg } from '@gnldev/durable';
import { workflow, step, getWorkflowRunStatus } from '@gnldev/workflow';
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { asEndUsers } from './end-users.js';
import { call } from './call.js';

function latch() {
  let enter!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const opened = new Promise<void>((r) => { open = r; });
  return { entered, open, pass: async () => { enter(); await opened; } };
}

/** A two-step workflow whose first step waits on the latch: no suspend, so the run has no workflow status while it waits. */
function gatedWf() {
  const g = latch();
  const ran: string[] = [];
  const w = workflow<string>()
    .then(step('prepare', async (s: string) => { ran.push('prepare'); await g.pass(); return s + '!'; }))
    .then(step('charge', async (s: string) => { ran.push('charge'); return `charged ${s}`; }));
  return { g, ran, w };
}

const postJson = (api: any, path: string, headers: Record<string, string>, body?: unknown) =>
  call(api, path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe('POST /workflows/runs/:id/cancel — a run executing before its first suspend (organizations)', () => {
  function rig() {
    const journal = new InMemoryJournal();
    const { g, ran, w } = gatedWf();
    const api = createRestApi({ journal, workflows: { wf: w } } as never, { allowOpenAccess: true, org: {} } as never);
    return { journal, api, g, ran };
  }

  it('its own organization cancels it: 200 cancelled, the next step does not run, the run ends canceled', async () => {
    const { api, g, ran } = rig();
    const running = postJson(api, '/workflows/wf/run', { 'x-gnl-org': 'acme' }, { runId: 'wf-1', input: 'hi' });
    await g.entered;
    const res = await postJson(api, '/workflows/runs/wf-1/cancel', { 'x-gnl-org': 'acme' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: true });
    g.open();
    const run = await running;
    expect(run.status).toBe(200);
    const body = await run.json();
    expect(body.canceled).toBe(true);
    expect(body.output).toBeUndefined();
    expect(ran).toEqual(['prepare']);
    const canceled = await (await call(api, '/workflows/runs?status=canceled', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(canceled.map((r: any) => [r.runId, r.status])).toEqual([['wf-1', 'canceled']]);
    const completed = await (await call(api, '/workflows/runs?status=completed', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(completed).toEqual([]);
  });

  it('a missing run is 404; another organization\'s run in flight gets the same 404 and goes on to completed', async () => {
    const { journal, api, g, ran } = rig();
    const missing = await postJson(api, '/workflows/runs/does-not-exist/cancel', { 'x-gnl-org': 'globex' });
    expect(missing.status).toBe(404);
    const missingBody = await missing.json();

    const running = postJson(api, '/workflows/wf/run', { 'x-gnl-org': 'acme' }, { runId: 'wf-acme', input: 'hi' });
    await g.entered;
    const cross = await postJson(api, '/workflows/runs/wf-acme/cancel', { 'x-gnl-org': 'globex' });
    expect(cross.status).toBe(404);
    expect(await cross.json(), 'the same answer as a run that does not exist').toEqual(missingBody);
    g.open();
    const body = await (await running).json();
    expect(body.canceled).not.toBe(true);
    expect(body.output).toBe('charged hi!');
    expect(ran).toEqual(['prepare', 'charge']);
    const acme = await (await call(api, '/workflows/runs?status=completed', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(acme.map((r: any) => [r.runId, r.status])).toEqual([['wf-acme', 'completed']]);
    void journal;
  });
});

describe('POST /workflows/runs/:id/cancel — a run executing before its first suspend (end users)', () => {
  const MALLORY = 'Basic ' + Buffer.from('mallory:p').toString('base64');
  function rig() {
    const journal = new InMemoryJournal();
    const { g, ran, w } = gatedWf();
    const api = createRestApi(
      { journal, workflows: { w } } as never,
      { auth: asEndUsers(roleAuth({ client: { token: 'C' }, superAdmin: { token: 'A' }, admin: { user: 'mallory', pass: 'p' } }), ['mallory']) } as never,
    );
    return { journal, api, g, ran };
  }

  it('another end user cannot cancel it (the 404 of a missing run); the run goes on to completed', async () => {
    const { journal, api, g, ran } = rig();
    const missing = await postJson(api, '/workflows/runs/does-not-exist/cancel', { authorization: MALLORY });
    expect(missing.status).toBe(404);
    const missingBody = await missing.json();

    const running = postJson(api, '/workflows/w/run', { authorization: 'Bearer C' }, { runId: 'wf-ayse', resourceId: 'u-ayse', input: 'hi' });
    await g.entered;
    const res = await postJson(api, '/workflows/runs/wf-ayse/cancel', { authorization: MALLORY });
    expect(res.status).toBe(404);
    expect(await res.json(), 'the same answer as a run that does not exist').toEqual(missingBody);
    g.open();
    const body = await (await running).json();
    expect(body.output).toBe('charged hi!');
    expect(ran).toEqual(['prepare', 'charge']);
    expect((await getWorkflowRunStatus(journal as never, 'wf-ayse'))?.status).toBe('completed');
  });

  it('the run\'s own end user cancels it: 200, the next step does not run, the run ends canceled', async () => {
    const { journal, api, g, ran } = rig();
    const running = postJson(api, '/workflows/w/run', { authorization: MALLORY }, { runId: 'wf-mal', input: 'hi' });
    await g.entered;
    const res = await postJson(api, '/workflows/runs/wf-mal/cancel', { authorization: MALLORY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: true });
    g.open();
    expect((await (await running).json()).canceled).toBe(true);
    expect(ran).toEqual(['prepare']);
    expect((await getWorkflowRunStatus(journal as never, 'wf-mal'))?.status).toBe('canceled');
  });
});

describe('POST /workflows/runs/:id/cancel — a run that has ended and nobody runs: answered, nothing written', () => {
  function rig() {
    const journal = new InMemoryJournal();
    let fail = true;
    const w = workflow<string>()
      .then(step('prepare', async (s: string) => s + '!'))
      .then(step('charge', async (s: string) => { if (fail) throw new Error('declined'); return `charged ${s}`; }));
    const api = createRestApi({ journal, workflows: { w } } as never, { allowOpenAccess: true, org: {} } as never);
    return { journal, api, succeed: () => { fail = false; } };
  }
  /** Everything a cancel could write, compared whole: the run's outcome, its workflow status and its cancel flag. */
  const snapshot = async (journal: InMemoryJournal, org: string, runId: string) => {
    const j = withOrg(journal, org) as never;
    return { outcome: await readRunOutcome(j, runId), workflow: await getWorkflowRunStatus(j, runId), flag: await agentRunCanceled(j, runId) };
  };

  it.each([['failed', 'run already failed'], ['completed', 'run already completed']] as const)('a %s run: 200, cancelled false, "%s"; nothing changes; another organization gets the 404 of a missing run', async (ending, note) => {
    const { journal, api, succeed } = rig();
    if (ending === 'completed') succeed();
    await postJson(api, '/workflows/w/run', { 'x-gnl-org': 'acme' }, { runId: 'wf-end', input: 'hi' });
    const before = await snapshot(journal, 'acme', 'wf-end');
    expect(before.outcome?.status).toBe(ending);
    expect(before.flag).toBeUndefined();

    const missing = await postJson(api, '/workflows/runs/does-not-exist/cancel', { 'x-gnl-org': 'globex' });
    const cross = await postJson(api, '/workflows/runs/wf-end/cancel', { 'x-gnl-org': 'globex' });
    expect(cross.status).toBe(404);
    expect(await cross.json()).toEqual(await missing.json());

    const res = await postJson(api, '/workflows/runs/wf-end/cancel', { 'x-gnl-org': 'acme' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: false, note });
    expect(await snapshot(journal, 'acme', 'wf-end')).toEqual(before);
  });
});

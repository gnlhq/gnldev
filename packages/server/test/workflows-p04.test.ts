// P0.4 (AUDIT-R2): GET /workflows/runs (wfrun: registry query, ?status= filter, org-scoped)
// and POST /workflows/runs/:id/cancel (durable cross-process cancel, write-gated, audited to the ROOT
// journal) — see runs-cancel.test.ts (P0.3) for the sibling agent-run cancel this mirrors.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, readAuditPage } from '@gnldev/durable';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

/** A tiny suspend-on-first-call workflow: 'prepare' runs once, 'approval' waits for a typed resume payload. */
function makeWf() {
  return workflow<string>()
    .then(step('prepare', async (s: string) => s + '!'))
    .then(waitForResume<{ ok: boolean }>('approval'));
}

const runWf = (api: any, runId: string, org: string, extra: Record<string, unknown> = {}) =>
  call(api, '/workflows/wf/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gnl-org': org },
    body: JSON.stringify({ runId, input: 'hi', ...extra }),
  });

describe('@gnldev/server GET /workflows/runs (P0.4)', () => {
  it('?status= filters; org-scoped — org A does not see org B\'s workflow runs', async () => {
    const journal = new InMemoryJournal();
    const api = createRestApi({ journal, workflows: { wf: makeWf() } }, { allowOpenAccess: true, org: {} });

    const r1 = await runWf(api, 'wf-acme-1', 'acme');
    expect(r1.status).toBe(200);
    expect((await r1.json()).suspended).toBe(true);
    const r2 = await runWf(api, 'wf-globex-1', 'globex');
    expect((await r2.json()).suspended).toBe(true);

    const acmeRuns = await (await call(api, '/workflows/runs', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(acmeRuns.map((r: any) => r.runId)).toEqual(['wf-acme-1']);
    expect(acmeRuns[0]).toMatchObject({ status: 'suspended', stepId: 'approval', waitId: 'approval' });

    const globexRuns = await (await call(api, '/workflows/runs', { headers: { 'x-gnl-org': 'globex' } })).json();
    expect(globexRuns.map((r: any) => r.runId)).toEqual(['wf-globex-1']);

    // ?status=suspended matches both (from their own org's perspective); ?status=completed matches neither yet.
    const acmeSuspended = await (await call(api, '/workflows/runs?status=suspended', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(acmeSuspended.map((r: any) => r.runId)).toEqual(['wf-acme-1']);
    const acmeCompleted = await (await call(api, '/workflows/runs?status=completed', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(acmeCompleted).toEqual([]);

    // resume acme's run to completion → it moves from suspended to completed, globex is unaffected.
    const resumed = await runWf(api, 'wf-acme-1', 'acme', { resume: { approval: { ok: true } } });
    expect((await resumed.json()).output).toEqual({ ok: true });
    const acmeCompletedAfter = await (await call(api, '/workflows/runs?status=completed', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(acmeCompletedAfter.map((r: any) => r.runId)).toEqual(['wf-acme-1']);
    const globexStillSuspended = await (await call(api, '/workflows/runs?status=suspended', { headers: { 'x-gnl-org': 'globex' } })).json();
    expect(globexStillSuspended.map((r: any) => r.runId)).toEqual(['wf-globex-1']);
  });

  it('a run that failed, before or after a wait, and one stopped by maxSteps are listed under their own status and under no other', async () => {
    const journal = new InMemoryJournal();
    const declines = workflow<string>().then(waitForResume<{ ok: boolean }>('approval')).then(step('charge', async () => { throw new Error('declined'); }));
    const plain = workflow<string>().then(step('charge', async () => { throw new Error('declined'); }));
    const api = createRestApi({ journal, workflows: { wf: makeWf(), declines, plain } }, { allowOpenAccess: true });
    await expect(plain.run('hi', { runId: 'failed-1', journal: journal as never })).rejects.toThrow('declined');
    await declines.runResumable('hi', { runId: 'failed-2', journal: journal as never });
    await expect(declines.runResumable('hi', { runId: 'failed-2', journal: journal as never }, { resume: { approval: { ok: true } } })).rejects.toThrow('declined');
    await makeWf().runResumable('hi', { runId: 'paused-1', journal: journal as never }, { maxSteps: 1 });
    const listed = async (status: string) => ((await (await call(api, `/workflows/runs?status=${status}`)).json()) as Array<{ runId: string }>).map((r) => r.runId).sort();
    expect(await listed('failed')).toEqual(['failed-1', 'failed-2']);
    expect(await listed('paused')).toEqual(['paused-1']);
    for (const s of ['suspended', 'completed', 'canceled', 'forked']) expect(await listed(s), s).toEqual([]);
    expect((await (await call(api, '/workflows/runs')).json()).map((r: any) => [r.runId, r.status]).sort()).toEqual([['failed-1', 'failed'], ['failed-2', 'failed'], ['paused-1', 'paused']]);
  });

  it('invalid ?status= → 400', async () => {
    const journal = new InMemoryJournal();
    const api = createRestApi({ journal, workflows: { wf: makeWf() } }, { allowOpenAccess: true });
    const res = await call(api, '/workflows/runs?status=bogus');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/invalid status/);
  });
});

describe('@gnldev/server POST /workflows/runs/:id/cancel (P0.4)', () => {
  it('cancels a suspended run — a later resume attempt with the SAME runId is refused, 409 run_canceled; the audit line is filed under the organization it is about', async () => {
    const journal = new InMemoryJournal();
    const api = createRestApi({ journal, workflows: { wf: makeWf() } }, { allowOpenAccess: true, org: {} });
    await runWf(api, 'wf-acme-2', 'acme');

    const cancelRes = await call(api, '/workflows/runs/wf-acme-2/cancel', { method: 'POST', headers: { 'x-gnl-org': 'acme' } });
    expect(cancelRes.status).toBe(200);
    const cancelBody = await cancelRes.json();
    expect(cancelBody).toMatchObject({ ok: true, cancelled: true });

    // a subsequent run with the SAME runId (a resume attempt) is refused as canceled.
    const after = await runWf(api, 'wf-acme-2', 'acme', { resume: { approval: { ok: true } } });
    expect(after.status).toBe(409);
    expect(await after.json()).toMatchObject({ code: 'run_canceled' });

    // idempotent: canceling again is still 200 (cancelWorkflowRun is idempotent while non-completed).
    const again = await call(api, '/workflows/runs/wf-acme-2/cancel', { method: 'POST', headers: { 'x-gnl-org': 'acme' } });
    expect(again.status).toBe(200);

    // audit: the 'workflow.cancel' line is a row of the store's audit table, filed under the organization it is about
    // (CHANGELOG: "A line is filed under the organization it is about (the root when none)"); the operator's view on the
    // root's journal merges every organization's lines.
    const acmeLines = (await readAuditPage(journal, { limit: 100, orgId: 'acme' })).items;
    const entry = acmeLines.find((it) => it.action === 'workflow.cancel' && it.target === 'wf-acme-2');
    expect(entry).toBeDefined();
    expect(entry!.org).toBe('acme');
    const operatorView = (await readAuditPage(journal, { limit: 100 })).items;
    expect(operatorView.some((it) => it.action === 'workflow.cancel' && it.target === 'wf-acme-2')).toBe(true);
    // Another organization's scope does not hold acme's line.
    const globexLines = (await readAuditPage(journal, { limit: 100, orgId: 'globex' })).items;
    expect(globexLines.some((it) => it.target === 'wf-acme-2')).toBe(false);
  });

  it('unknown run id / a run belonging to a different organization → 404 (no existence leak)', async () => {
    const journal = new InMemoryJournal();
    const api = createRestApi({ journal, workflows: { wf: makeWf() } }, { allowOpenAccess: true, org: {} });
    await runWf(api, 'wf-acme-3', 'acme');

    const unknown = await call(api, '/workflows/runs/does-not-exist/cancel', { method: 'POST', headers: { 'x-gnl-org': 'acme' } });
    expect(unknown.status).toBe(404);

    // globex cannot see/cancel acme's run — same 404, no existence leak.
    const crossOrg = await call(api, '/workflows/runs/wf-acme-3/cancel', { method: 'POST', headers: { 'x-gnl-org': 'globex' } });
    expect(crossOrg.status).toBe(404);

    // acme itself can cancel its own run.
    const ownScope = await call(api, '/workflows/runs/wf-acme-3/cancel', { method: 'POST', headers: { 'x-gnl-org': 'acme' } });
    expect(ownScope.status).toBe(200);
  });
});

// A workflow run nobody owns is staff's work: an end user can neither approve it, nor cancel it, nor
// read its steps through the approval, nor become its owner by trying. The hole was that such a run
// left no `<runId>:input`, and the write gates read "no record" as "not started yet — go ahead".
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, createGnl, scopeConfigToOrg, withOrg, runOwnerOf } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createRestApi } from '../src/index.js';
import { scheduleWorkflow, pollScheduler } from '../../scheduler/src/index.js';
import { call } from './call.js';
import { served018 } from '../../durable/test/store/upgrade/fixture.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

// ONE copy of durable: the store reads this file asks and the code under test that writes them share one store link, so
// `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));
vi.mock('@gnldev/durable/contract', async () => await import('../../durable/src/contract.js'));
vi.mock('@gnldev/durable/scheduler-store', async () => await import('../../durable/src/scheduler-store.js'));

/** A workflow run's stored status, read from the store's run row in `org` (`undefined`: no workflow run there). */
async function statusOf(journal: object, org: string, runId: string): Promise<string | undefined> {
  const s = await scopeOf(withOrg(journal as never, org), 'ownerless-workflow-writes');
  return (await s.store.workflow.readStatus({ ...s.at, runId }))?.status;
}
/**
 * The run row's workflow status column, read below the store's workflow reads: the upgrade files a 0.18 run that has no
 * `:input` record as kind `other`, which `workflow.readStatus` does not answer for (see the report).
 */
async function statusColumnOf(journal: object, org: string, runId: string): Promise<string | undefined> {
  const s = await scopeOf(journal, 'ownerless-workflow-writes');
  const e: any = engineOf(s.store);
  const rows: Array<{ wf_status: string | null }> = (await e.query(`SELECT wf_status FROM ${e.dialect.table('runs')} WHERE org_id = $1 AND run_id = $2`, [org, runId])).rows;
  return rows[0]?.wf_status ?? undefined;
}
/** The user a run in `org` is owned by (`undefined`: staff's or nobody's); the run must exist. */
async function ownerIdOf(journal: object, org: string, runId: string): Promise<string | undefined> {
  const o = await runOwnerOf(withOrg(journal as never, org), runId);
  expect(o.state, `the run ${runId} exists in ${org}`).toBe('owned');
  return o.state === 'owned' && o.owner.kind === 'user' ? o.owner.id : undefined;
}

const PRINCIPALS: Record<string, any> = {
  ayse: { kind: 'subject', id: 'ayse', orgId: 'acme', roles: ['admin'] },
  staff: { kind: 'operator', id: 'ops', orgId: 'acme', roles: ['admin'] },
};
const auth = {
  authenticate: (req: Request) => PRINCIPALS[req.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null,
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: true, users: false }),
};
const post = (api: never, path: string, who: string, body: unknown) =>
  call(api, path, { method: 'POST', headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const mkWf = (secret: string) => workflow<unknown>().then(step('draft', async () => secret)).then(waitForResume<{ ok: boolean }>('approve'));
const refused = (s: number) => s === 403 || s === 404;

async function staffStarted(runId: string) {
  const journal = new InMemoryJournal();
  const api = createRestApi({ journal, workflows: { report: mkWf('STAFF-SECRET') } } as any, { auth } as never) as never;
  expect((await post(api, '/workflows/report/run', 'staff', { runId, input: {} })).status).toBe(200);
  return { journal, api };
}

describe('an ownerless workflow run, as seen by an end user', () => {
  it('cannot be approved, leaks no step, and is not claimed by trying', async () => {
    const { journal, api } = await staffStarted('nightly-1');
    const res = await post(api, '/workflows/report/run', 'ayse', { runId: 'nightly-1', resume: { approve: { ok: true } } });
    expect(refused(res.status), `status ${res.status}`).toBe(true);
    expect(await res.text()).not.toContain('STAFF-SECRET');
    expect((await statusOf(journal, 'acme', 'nightly-1'))).toBe('suspended');
    expect(await ownerIdOf(journal, 'acme', 'nightly-1')).toBeUndefined();
  });

  it('cannot be cancelled', async () => {
    const { journal, api } = await staffStarted('nightly-2');
    const res = await post(api, '/workflows/runs/nightly-2/cancel', 'ayse', {});
    expect(refused(res.status), `status ${res.status}`).toBe(true);
    expect((await statusOf(journal, 'acme', 'nightly-2'))).toBe('suspended');
  });

  it('a system trigger\'s run is the same: staff\'s', async () => {
    const journal = new InMemoryJournal();
    const config = { journal, workflows: { report: mkWf('SYS-SECRET') } } as any;
    const trigger = await scheduleWorkflow(journal as never, { id: 'rep', name: 'report', input: {}, at: 0, orgId: 'acme' }, 0);
    const runId = `sched:${trigger}:0`;
    await pollScheduler(journal as never, createGnl(config), 1, { runnerForOrg: (o) => createGnl(scopeConfigToOrg(config, o).config) });
    const api = createRestApi(config, { auth } as never) as never;
    const res = await post(api, '/workflows/report/run', 'ayse', { runId, resume: { approve: { ok: true } } });
    expect(refused(res.status), `status ${res.status}`).toBe(true);
    expect((await statusOf(journal, 'acme', runId))).toBe('suspended');
  });

  it('a run written before owner records existed (no :input, but a trace) is ownerless, not new', async () => {
    // A 0.18 run whose `:input` is gone but whose workflow rows are there: today's store cannot write that, so the published
    // 0.18.0 writes it and the store is upgraded and served.
    const old = await legacy018();
    const oldWf = (await old.load('workflow')) as { workflow: any; step: any; waitForResume: any };
    const wf018 = oldWf.workflow().then(oldWf.step('draft', async () => 'STAFF-SECRET')).then(oldWf.waitForResume('approve'));
    const w = await served018(async (j) => {
      const scoped = old.withOrg(j, 'acme');
      await old.durable.createGnl({ journal: scoped, workflows: { report: wf018 } }).runWorkflow('report', {}, { runId: 'legacy-1', caller: old.durable.staff('acme') });
      await scoped.deletePrefix('legacy-1:input');
    });
    try {
      const api = createRestApi({ storage: w.storage, workflows: { report: mkWf('STAFF-SECRET') } } as any, { auth } as never) as never;
      expect(await statusColumnOf(w.journal, 'acme', 'legacy-1'), 'the upgraded run is there, waiting').toBe('suspended');
      const approve = await post(api, '/workflows/report/run', 'ayse', { runId: 'legacy-1', resume: { approve: { ok: true } } });
      expect(refused(approve.status), `approve ${approve.status}`).toBe(true);
      const cancel = await post(api, '/workflows/runs/legacy-1/cancel', 'ayse', {});
      expect(refused(cancel.status), `cancel ${cancel.status}`).toBe(true);
      expect(await statusColumnOf(w.journal, 'acme', 'legacy-1')).toBe('suspended');
      expect(await ownerIdOf(w.journal, 'acme', 'legacy-1'), 'she did not become its owner').toBeUndefined();
    } finally {
      await w.close();
    }
  });

  it('staff still approve their own; an owner still approves theirs', async () => {
    const { api } = await staffStarted('nightly-3');
    expect((await post(api, '/workflows/report/run', 'staff', { runId: 'nightly-3', resume: { approve: { ok: true } } })).status).toBe(200);
    expect((await post(api, '/workflows/report/run', 'ayse', { runId: 'mine-1', input: {} })).status).toBe(200);
    expect((await post(api, '/workflows/report/run', 'ayse', { runId: 'mine-1', resume: { approve: { ok: true } } })).status).toBe(200);
  });
});

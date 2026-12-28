// Studio's POST /runs/:id/cancel on a run that has ENDED: 200 with `durable: false` and how it ended, nothing written; on
// a run still open the cancel lands, and a second one writes nothing. An ended run of another organization gets the 404
// of a run that does not exist. Agent and workflow runs, on every store.
import { describe, it, expect } from 'vitest';
import { claimRunOwner, readRunOutcome, runDurable, STAFF, toJournal, withOrg, agentRunCanceled, type Storage } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { call } from './call.js';

const auth = {
  authenticate: (req: Request) => {
    const t = req.headers.get('authorization')?.replace('Bearer ', '');
    return t === 'acme' || t === 'beta' ? { kind: 'operator', roles: ['admin'], id: `u-${t}`, orgId: t } : null;
  },
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const app = createStudioApi({ reader: journal, auth, org: {} } as never);
  const cancel = async (who: string, id = 'x') => {
    const r = await call(app as never, `/runs/${id}/cancel`, { method: 'POST', headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: '{}' });
    return { status: r.status, body: await r.json() };
  };
  return { storage, acme: withOrg(journal, 'acme') as never, cancel };
}

describe.each(STORES)('Studio POST /runs/:id/cancel — %s', (_name, make) => {
  it.each((['agent', 'workflow'] as const).flatMap((k) => (['completed', 'failed'] as const).map((e) => [k, e] as const)))('an %s run that %s: 200, how it ended, nothing written; another organization gets the 404 of a missing run', async (kind, ending) => {
    const r = await rig(make);
    const work = () => { if (ending === 'failed') throw new Error('declined'); };
    await (kind === 'agent'
      ? runDurable({ runId: 'x', journal: r.acme, model: createMockModel(async () => { work(); return finalTextResult('out'); }), prompt: 'p' } as never)
      : workflow().then(step('s', async () => { work(); return 'out'; })).run({}, { runId: 'x', journal: r.acme })).catch(() => undefined);
    expect((await readRunOutcome(r.acme, 'x'))?.status).toBe(ending);
    const missing = await r.cancel('beta', 'nope');
    const before = await everythingButTheAudit(r.storage);
    expect(missing).toEqual({ status: 404, body: { error: "run 'nope' not found" } });
    expect(await r.cancel('beta')).toEqual({ status: 404, body: { error: "run 'x' not found" } });
    expect(await r.cancel('acme')).toEqual({ status: 200, body: { ok: true, durable: false, ended: ending, note: `run already ${ending}: nothing was changed` } });
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });

  it('a run still open: the cancel lands; a second one answers the same and writes nothing', async () => {
    const r = await rig(make);
    await claimRunOwner(r.acme, 'x', STAFF, { prompt: 'hi' });
    expect(await r.cancel('acme')).toEqual({ status: 200, body: { ok: true, durable: true } });
    expect((await readRunOutcome(r.acme, 'x'))?.status).toBe('canceled');
    expect(await agentRunCanceled(r.acme, 'x')).toMatchObject({ reason: 'studio-cancel' });
    const before = await everythingButTheAudit(r.storage);
    expect(await r.cancel('acme')).toEqual({ status: 200, body: { ok: true, durable: true } });
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });
});

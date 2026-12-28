// POST /runs/:id/cancel on a run that has ENDED: 200 with `cancel: 'none'` and how it ended, nothing written; on a
// canceled run, 'recorded' and nothing written; on a run in flight the cancel lands. The new answer reveals nothing: an
// ended run of another organization, or of another end user, gets the very 404 a run that does not exist gets.
// Agent and workflow runs, on every store. A run is held in flight by a latch, never by time.
import { describe, it, expect } from 'vitest';
import { readRunOutcome, toJournal, withOrg, agentRunCanceled, type Storage } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import { roleAuth, type AuthProvider, type Principal } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { asEndUsers } from './end-users.js';
import { call } from './call.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
type Kind = 'agent' | 'workflow';

const PEOPLE: Record<string, Principal> = {
  acme: { kind: 'operator', id: 'a-adm', roles: ['admin'], orgId: 'acme' },
  beta: { kind: 'operator', id: 'b-adm', roles: ['admin'], orgId: 'beta' },
};
const byOrganization: AuthProvider = {
  authenticate: (req) => PEOPLE[req.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null,
  authorize: (p) => (p ? { allow: true } : { allow: false, status: 401, reason: 'unauthenticated' }),
  capabilities: () => ({ multiOrganization: true }),
};
const byPerson = () => asEndUsers(roleAuth({ client: { token: 'C' }, superAdmin: { token: 'A' }, admin: { user: 'mallory', pass: 'p' } }), ['mallory']);
const MALLORY = `Basic ${Buffer.from('mallory:p').toString('base64')}`;

async function rig(make: () => Promise<Storage>, opts: Record<string, unknown>) {
  const storage = await make();
  const st = { fail: false, gate: undefined as ReturnType<typeof latch> | undefined };
  const work = async () => {
    if (st.gate) { st.gate.enter(); await st.gate.opened; }
    if (st.fail) throw new Error('declined');
  };
  const w = workflow().then(step('s', async () => { await work(); return 'out'; })).then(step('t', async () => 'out'));
  const api = createRestApi({ storage, agents: { a: { model: createMockModel(async () => { await work(); return finalTextResult('out'); }) } }, workflows: { w } } as never, { protectionsBanner: false, ...opts } as never);
  const post = (path: string, authorization: string, body: unknown = {}) => call(api as never, path, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const start = (kind: Kind, who: string, extra: Record<string, unknown> = {}) => post(kind === 'agent' ? '/agents/a/run' : '/workflows/w/run', who, { runId: 'x', ...(kind === 'agent' ? { prompt: 'p' } : { input: {} }), ...extra });
  const cancel = async (who: string, id = 'x') => { const r = await post(`/runs/${id}/cancel`, who); return { status: r.status, body: await r.json() }; };
  return { storage, st, start, cancel, acme: withOrg(toJournal(storage.runs as never) as never, 'acme') as never };
}

describe.each(STORES)('POST /runs/:id/cancel — %s', (_name, make) => {
  const KINDS: Kind[] = ['agent', 'workflow'];

  it.each(KINDS.flatMap((k) => (['completed', 'failed'] as const).map((e) => [k, e] as const)))('an %s run that %s: 200, none, how it ended, nothing written; another organization gets the 404 of a missing run', async (kind, ending) => {
    const r = await rig(make, { auth: byOrganization, org: {} });
    r.st.fail = ending === 'failed';
    await r.start(kind, 'Bearer acme');
    expect((await readRunOutcome(r.acme, 'x'))?.status).toBe(ending);
    const missing = await r.cancel('Bearer beta', 'nope');
    const before = await everythingButTheAudit(r.storage);
    expect(missing.status).toBe(404);
    expect(await r.cancel('Bearer beta')).toEqual(missing);
    expect(await r.cancel('Bearer acme')).toEqual({ status: 200, body: { ok: true, cancel: 'none', ended: ending, note: `run already ${ending}: nothing was changed` } });
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });

  it.each(KINDS)('an %s run in flight: the cancel lands; canceled again, it is recorded already and nothing is written', async (kind) => {
    const r = await rig(make, { auth: byOrganization, org: {} });
    r.st.gate = latch();
    const running = r.start(kind, 'Bearer acme');
    await r.st.gate.entered;
    expect(await r.cancel('Bearer acme')).toMatchObject({ status: 200, body: { ok: true, cancel: kind === 'agent' ? 'delivered' : 'recorded' } });
    r.st.gate.open();
    await running;
    expect((await readRunOutcome(r.acme, 'x'))?.status).toBe('canceled');
    expect(await agentRunCanceled(r.acme, 'x')).toMatchObject({ reason: 'api-cancel' });
    const before = await everythingButTheAudit(r.storage);
    expect(await r.cancel('Bearer acme')).toMatchObject({ status: 200, body: { ok: true, cancel: 'recorded' } });
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });

  it.each(KINDS)('another end user\'s ended %s run: the 404 of a missing run, nothing written; its organization\'s staff reads how it ended', async (kind) => {
    const r = await rig(make, { auth: byPerson() });
    expect((await r.start(kind, 'Bearer C', { resourceId: 'u-ayse' })).status).toBe(200);
    const missing = await r.cancel(MALLORY, 'nope');
    const before = await everythingButTheAudit(r.storage);
    expect(missing.status).toBe(404);
    expect(await r.cancel(MALLORY)).toEqual(missing);
    expect((await r.cancel('Bearer A')).body).toMatchObject({ cancel: 'none', ended: 'completed' });
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });
});

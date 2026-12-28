// POST /workflows/:name/run with the id of a run that is ALREADY canceled: 409 `run_canceled`, no step runs, nothing
// written, with an answer for its wait or without. Canceled WHILE the request runs it, the request still answers 200
// `canceled: true`. The refusal says nothing to whoever may not see the run: another end user gets the very answer a run of
// that person's that was never canceled gets, and in another organization the id is free, as a missing one is.
import { describe, it, expect } from 'vitest';
import { readRunOutcome, toJournal, withOrg, type Storage } from '@gnldev/durable';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { roleAuth, type AuthProvider, type Principal } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { asEndUsers } from './end-users.js';
import { call } from './call.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };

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
  const ran: string[] = [];
  const st = { gate: undefined as ReturnType<typeof latch> | undefined };
  const w = workflow()
    .then(step('a', async () => { ran.push('a'); if (st.gate) { st.gate.enter(); await st.gate.opened; } return 1; }))
    .then(waitForResume('ok'))
    .then(step('z', async () => { ran.push('z'); return 2; }));
  const api = createRestApi({ storage, workflows: { w } } as never, { protectionsBanner: false, ...opts } as never);
  const post = async (path: string, authorization: string, body: unknown = {}) => {
    const r = await call(api as never, path, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  return {
    storage, ran, st, acme: withOrg(toJournal(storage.runs as never) as never, 'acme') as never,
    run: (who: string, id = 'x', extra: Record<string, unknown> = {}) => post('/workflows/w/run', who, { runId: id, input: {}, ...extra }),
    cancel: async (who: string, id = 'x', door = '/workflows/runs') => expect((await post(`${door}/${id}/cancel`, who)).status).toBe(200),
  };
}

describe.each(STORES)('POST /workflows/:name/run of a canceled run — %s', (_name, make) => {
  it.each(['/workflows/runs', '/runs'])('canceled by %s/:id/cancel while it waited: 409 run_canceled, nothing runs, nothing written; with an answer too', async (door) => {
    const r = await rig(make, { auth: byOrganization, org: {} });
    expect((await r.run('Bearer acme')).body).toMatchObject({ suspended: true });
    await r.cancel('Bearer acme', 'x', door);
    r.ran.length = 0;
    const before = await everythingButTheAudit(r.storage);
    for (const extra of [{}, { resume: { ok: 1 } }]) {
      const got = await r.run('Bearer acme', 'x', extra);
      expect(got.status).toBe(409);
      expect(got.body).toMatchObject({ code: 'run_canceled', error: expect.stringContaining('was canceled') });
      expect(got.body).not.toHaveProperty('output');
    }
    expect(r.ran).toEqual([]);
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });

  it('canceled while the request runs it: 200, canceled, no output; asked again it is refused', async () => {
    const r = await rig(make, { auth: byOrganization, org: {} });
    r.st.gate = latch();
    const running = r.run('Bearer acme');
    await r.st.gate.entered;
    await r.cancel('Bearer acme');
    r.st.gate.open();
    const got = await running;
    expect(got).toMatchObject({ status: 200, body: { runId: 'x', canceled: true, suspended: false } });
    expect(got.body.output).toBeUndefined();
    expect((await readRunOutcome(r.acme, 'x'))?.status).toBe('canceled');
    expect((await r.run('Bearer acme')).status).toBe(409);
    expect(r.ran).toEqual(['a']);
  });

  it('in another organization the id is free, as one that no run has: it runs there, and the canceled run keeps every row', async () => {
    const r = await rig(make, { auth: byOrganization, org: {} });
    await r.run('Bearer acme');
    await r.cancel('Bearer acme');
    const ofAcme = async () => (await everythingButTheAudit(r.storage)).filter((l) => l.includes('org_id=acme'));
    const before = await ofAcme();
    const got = await r.run('Bearer beta');
    const missing = await r.run('Bearer beta', 'nope');
    expect(got.status).toBe(200);
    expect(got).toEqual({ status: missing.status, body: { ...missing.body, runId: 'x' } });
    expect(await ofAcme()).toEqual(before);
  });

  it('another end user is not told it was canceled: the answer is the one for a run of that person\'s that still waits, nothing written', async () => {
    const r = await rig(make, { auth: byPerson() });
    for (const id of ['x', 'open']) expect((await r.run('Bearer C', id, { resourceId: 'u-ayse' })).status).toBe(200);
    await r.cancel('Bearer A');
    const before = await everythingButTheAudit(r.storage);
    const [canceled, open] = [await r.run(MALLORY, 'x'), await r.run(MALLORY, 'open')];
    expect(canceled.status).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(JSON.stringify(canceled).replaceAll("'x'", '<id>').replaceAll('"x"', '"<id>"'))).toEqual(JSON.parse(JSON.stringify(open).replaceAll("'open'", '<id>').replaceAll('"open"', '"<id>"')));
    expect(JSON.stringify(canceled)).not.toMatch(/cancel/i);
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });
});

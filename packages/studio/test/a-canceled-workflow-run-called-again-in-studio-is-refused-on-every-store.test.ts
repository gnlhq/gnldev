// Studio's POST /workflows/:name/run with the id of a run that is ALREADY canceled: 409 `run_canceled`, no step runs and
// nothing is written, for a workflow of the host's code and for one Studio keeps. Canceled WHILE the request runs it, the
// request still answers 200 `canceled: true`. In another organization the id is free, as a missing one is.
import { describe, it, expect } from 'vitest';
import { createGnl, readRunOutcome, toJournal, withOrg, type Storage } from '@gnldev/durable';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { createStudioRunner } from '../src/runner.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { call } from './call.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
const auth = {
  authenticate: (req: Request) => {
    const t = req.headers.get('authorization')?.replace('Bearer ', '');
    return t === 'acme' || t === 'beta' ? { kind: 'operator', roles: ['admin'], id: `u-${t}`, orgId: t } : null;
  },
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};

async function rig(make: () => Promise<Storage>, kind: 'code' | 'managed') {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const ran: string[] = [];
  const st = { gate: undefined as ReturnType<typeof latch> | undefined };
  const w = workflow()
    .then(step('a', async () => { ran.push('a'); if (st.gate) { st.gate.enter(); await st.gate.opened; } return 1; }))
    .then(waitForResume('ok'))
    .then(step('z', async () => { ran.push('z'); return 2; }));
  const cfg = { storage, workflows: { w } } as never;
  const def = { name: 'w', steps: [] };
  const app = createStudioApi({
    reader: journal, auth, org: {},
    ...(kind === 'code'
      ? { gnl: createStudioRunner(createGnl(cfg), cfg, { toJsonSchema: () => ({}) } as never) }
      : { gnl: { listAgents: () => [], run: async () => ({}) }, workflowStore: () => ({ list: () => [def], get: (n: string) => (n === 'w' ? def : undefined), set: () => undefined, delete: () => undefined }), compileWorkflow: () => w }),
  } as never);
  const post = async (path: string, who: string, body: unknown = {}) => {
    const r = await call(app as never, path, { method: 'POST', headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (path.endsWith('-stream') ? { events: await r.text() } : await r.json()) as Record<string, unknown> };
  };
  return {
    storage, ran, st, acme: withOrg(journal, 'acme') as never,
    run: (who: string, id = 'x', extra: Record<string, unknown> = {}) => post('/workflows/w/run', who, { runId: id, input: {}, ...extra }),
    stream: (who: string) => post('/workflows/w/run-stream', who, { runId: 'x', input: {} }),
    cancel: async (door: string) => expect((await post(`${door}/x/cancel`, 'acme')).status).toBe(200),
  };
}

describe.each(STORES)('Studio POST /workflows/:name/run of a canceled run — %s', (_name, make) => {
  describe.each(['code', 'managed'] as const)('a %s workflow', (kind) => {
    it.each(['/workflows/runs', '/runs'])('canceled by %s/:id/cancel while it waited: 409 run_canceled, nothing runs, nothing written; with an answer too', async (door) => {
      const r = await rig(make, kind);
      expect((await r.run('acme')).body).toMatchObject({ suspended: true });
      await r.cancel(door);
      r.ran.length = 0;
      const before = await everythingButTheAudit(r.storage);
      for (const extra of [{}, { resume: { ok: 1 } }]) {
        const got = await r.run('acme', 'x', extra);
        expect(got.status).toBe(409);
        expect(got.body).toMatchObject({ code: 'run_canceled', error: expect.stringContaining('was canceled') });
      }
      // The streaming door answers its refusal as an error event.
      const events = String((await r.stream('acme')).body.events);
      expect(events).toMatch(/event: error\ndata: .*was canceled/);
      expect(events).not.toMatch(/event: (done|suspended)/); // the steps it recorded before are shown, as for any past run
      expect(r.ran).toEqual([]);
      expect(await everythingButTheAudit(r.storage)).toEqual(before);
    });

    it('canceled while the request runs it: 200, canceled, no output; asked again it is refused', async () => {
      const r = await rig(make, kind);
      r.st.gate = latch();
      const running = r.run('acme');
      await r.st.gate.entered;
      await r.cancel('/workflows/runs');
      r.st.gate.open();
      const got = await running;
      expect(got).toMatchObject({ status: 200, body: { canceled: true, suspended: false } });
      expect(got.body.output).toBeUndefined();
      expect((await readRunOutcome(r.acme, 'x'))?.status).toBe('canceled');
      expect((await r.run('acme')).status).toBe(409);
      expect(r.ran).toEqual(['a']);
    });

    it('in another organization the id is free, as one that no run has; the canceled run keeps every row', async () => {
      const r = await rig(make, kind);
      await r.run('acme');
      await r.cancel('/runs');
      const ofAcme = async () => (await everythingButTheAudit(r.storage)).filter((l) => l.includes('org_id=acme'));
      const before = await ofAcme();
      const got = await r.run('beta');
      const missing = await r.run('beta', 'nope');
      expect(got.status).toBe(200);
      expect(got).toEqual({ status: missing.status, body: { ...missing.body, ...('runId' in missing.body ? { runId: 'x' } : {}) } });
      expect(await ofAcme()).toEqual(before);
    });
  });
});

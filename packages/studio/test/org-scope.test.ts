// Studio org scope (v1 read-only audit): x-gnl-org → the read surface is scoped to the org;
// writes in an org context return 403; an orgless request runs in the shared space (existing behavior).
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, withOrg } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes, the helper that seeds it and the code under test that reads it
// must share one store link (a second copy refuses the first copy's journal by design), so `@gnldev/durable` is the
// source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

/** Two runs the store holds: acme's (admitted in its scope) and one in the shared space, each with its answered step. */
async function seed(journal: InMemoryJournal) {
  await seedModelStep(withOrg(journal, 'acme'), 'r-acme', { content: [{ type: 'text', text: 'acme' }], finishReason: 'stop' });
  await seedModelStep(journal, 'r-shared', { content: [{ type: 'text', text: 'shared' }], finishReason: 'stop' });
}

describe('@gnldev/studio org scope (read-only)', () => {
  it('GET /runs is isolated to the org; an orgless request sees the shared space', async () => {
    const journal = new InMemoryJournal();
    await seed(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    const acme = await (await call(app, '/runs', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(acme.map((r: any) => r.runId)).toEqual(['r-acme']);

    const shared = await (await call(app, '/runs')).json();
    // The root scope hides every organization's runs (ADR-0001): acme's is not listed as 'org:acme:r-acme'.
    expect(shared.map((r: any) => r.runId)).toEqual(['r-shared']);
  });

  it('API-01: GET /runs?limit= in an org context does not crash and stays isolated (countRunsByStatus is not bridged per-org)', async () => {
    // InMemoryJournal offers BOTH listRunsPaged and countRunsByStatus, so the org-scoped reader here
    // hits the listRunsPaged push-down branch (see server.ts GET /runs) — but under an active org the
    // countRunsByStatus bridge resolves to `undefined` SYNCHRONOUSLY (organization.ts deliberately
    // doesn't bridge it per-org), which must be handled without throwing (regression guard for the
    // `.catch()`-on-undefined crash).
    const journal = new InMemoryJournal();
    await seed(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    const res = await call(app, '/runs?limit=10', { headers: { 'x-gnl-org': 'acme' } });
    expect(res.status).toBe(200);
    const page = await res.json();
    expect(page.items.map((r: any) => r.runId)).toEqual(['r-acme']);
    expect(page.total).toBe(1);
  });

  it('a write (POST) in an org context returns 403; orgless write behavior is unchanged', async () => {
    const journal = new InMemoryJournal();
    await seed(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    const res = await call(app, '/runs/r-acme/fork', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gnl-org': 'acme' },
      body: JSON.stringify({ step: 0 }),
    });
    expect(res.status).toBe(403);

    // An orgless POST doesn't hit the middleware (fork isn't configured with resume → 501, NOT 403)
    const res2 = await call(app, '/runs/r-shared/fork', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ step: 0 }),
    });
    expect(res2.status).toBe(501);
  });

  it('header-based org resolution: x-gnl-org', async () => {
    const journal = new InMemoryJournal();
    await seed(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    const viaOrgHeader = await (await call(app, '/runs', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(viaOrgHeader.map((r: any) => r.runId)).toEqual(['r-acme']);
  });

  it('capabilities reports the org flag; full backward-compat if org is not given', async () => {
    const journal = new InMemoryJournal();
    const withT = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    expect((await (await call(withT, '/capabilities')).json()).org).toBe(true);

    const without = createStudioApi({ allowOpenAccess: true, reader: journal });
    const caps = await (await call(without, '/capabilities')).json();
    expect(caps.org).toBe(false);
    // even if the header is sent, it has no effect while org scoping is off (regression guard)
    const runs = await (await call(without, '/runs', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(Array.isArray(runs)).toBe(true);
  });
});

// Invariant (ADR-0001): in the root scope, every organization's rows are hidden — RUNS included.
//
// Studio's root reader was the raw journal: `GET /runs` with no organization listed `org:acme:r-acme`,
// and the run views (`/runs/:id`, `/runs/:id/state`, `/runs/:id/trace`, the regression diff) read
// acme's journal by its physical id. The organization's scope (`x-gnl-org`) is the way through, and
// root-level management that is defined over every organization (retention sweep, run purge) keeps
// reaching every organization's rows.
import { describe, it, expect, vi } from 'vitest';
import { toJournal, withOrg, InMemoryStorage } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes (and the helper that seeds it) and the code under test that reads it
// must share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const SECRET = 'ACME-SECRET-RUN';

/** A store-made journal holding one root run and one acme run (an organization's run is born through its own view). */
async function seed() {
  const journal = toJournal(new InMemoryStorage());
  await seedModelStep(withOrg(journal, 'acme'), 'r-acme', { content: [{ type: 'text', text: SECRET }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  await seedModelStep(journal, 'r-root', { content: [{ type: 'text', text: 'root' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  return journal;
}
const ids = async (r: Response) => {
  const body = await r.json();
  return (Array.isArray(body) ? body : body.items).map((x: { runId: string }) => x.runId).sort();
};
const ACME_ID = encodeURIComponent('org:acme:r-acme');

describe('studio: root-scope run reads hide every organization\'s runs', () => {
  it('GET /runs (array and paged) lists the root\'s runs only', async () => {
    const app = createStudioApi({ allowOpenAccess: true, reader: await seed(), org: {} });
    expect(await ids(await call(app, '/runs'))).toEqual(['r-root']);
    expect(await ids(await call(app, '/runs?limit=10'))).toEqual(['r-root']);
  });

  it.each([`/runs/${ACME_ID}`, `/runs/${ACME_ID}/state`, `/runs/${ACME_ID}/trace`, `/runs/${ACME_ID}/regression/r-root`])(
    '%s carries nothing of acme\'s run',
    async (path) => {
      const app = createStudioApi({ allowOpenAccess: true, reader: await seed(), org: {} });
      const r = await call(app, path);
      expect(await r.text()).not.toContain(SECRET);
    },
  );

  it('WAY THROUGH: acme\'s scope (x-gnl-org) reads acme\'s run', async () => {
    const app = createStudioApi({ allowOpenAccess: true, reader: await seed(), org: {} });
    expect(await ids(await call(app, '/runs', { headers: { 'x-gnl-org': 'acme' } }))).toEqual(['r-acme']);
    expect(await (await call(app, '/runs/r-acme', { headers: { 'x-gnl-org': 'acme' } })).text()).toContain(SECRET);
  });

  it('root management defined over every organization still reaches them: DELETE /runs/:id purges acme\'s run by its physical id', async () => {
    const journal = await seed();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const r = await call(app, `/runs/${ACME_ID}`, { method: 'DELETE' });
    expect(r.status).toBe(200);
    expect(await withOrg(journal, 'acme').readRun('r-acme')).toEqual([]);
  });
});

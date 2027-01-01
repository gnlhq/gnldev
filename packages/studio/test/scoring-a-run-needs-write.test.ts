// `POST /runs/:id/score` keeps the score on the run and a judge scorer calls a model (it costs money): it needs
// `run:write`, like forking or resuming a run. Reading the scores back (`GET /runs/:id/scores`) stays a read.
import { describe, it, expect, vi } from 'vitest';
// ONE copy of durable: the journal this file seeds and the code under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));
import { InMemoryJournal, scoreRunMemoized } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';
import { seedModelStep } from '../../durable/test/store-seed.js';

async function setup() {
  const journal = new InMemoryJournal();
  const scored: string[] = [];
  const app = createStudioApi({
    reader: journal,
    auth: roleAuth({ admin: { token: 'adm' }, viewer: { token: 'view' } }),
    scorers: { score: async (id: string) => { scored.push(id); return { scores: [{ name: 'len', score: 1 }] }; } },
  } as never);
  await seedModelStep(journal, 'r1', { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop' });
  return { app, journal, scored };
}
const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

describe('POST /runs/:id/score needs write', () => {
  it('a viewer is refused and the scorer is not run', async () => {
    const { app, scored } = await setup();
    const res = await call(app, '/runs/r1/score', { method: 'POST', headers: as('view'), body: '{}' });
    expect(res.status).toBe(403);
    expect(scored, 'a viewer started a scorer').toEqual([]);
  });

  it('an admin scores the run', async () => {
    const { app, scored } = await setup();
    const res = await call(app, '/runs/r1/score', { method: 'POST', headers: as('adm'), body: '{}' });
    expect(res.status).toBe(200);
    expect(scored).toEqual(['r1']);
  });

  it('a viewer can still read the scores', async () => {
    const { app, journal } = await setup();
    await scoreRunMemoized(journal as never, 'r1', { name: 'len', score: () => ({ score: 3 }) }, { output: 'ok' } as never);
    const res = await call(app, '/runs/r1/scores', { headers: { authorization: 'Bearer view' } });
    expect(res.status).toBe(200);
    expect((await res.json()).scores.len).toEqual({ score: 3 });
  });
});

// K-7a, ruling T6: a removed option is refused BY NAME on every surface. `tombstones` was the 0.18 opt-in of
// `sweepRuns`; tombstones are now always written. Studio's `POST /retention/sweep` must refuse a body carrying
// `tombstones` (and any other unknown name), saying which — not ignore it with a 200. With `tombstoneTtlMs`
// valid it works; an invalid one is refused by name (ruling T5).
//
// PROPOSED SURFACE: none new. A refusal is a 4xx whose body names the option.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InMemoryJournal, runDurable, runOwnerOf } from '@gnldev/durable';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { createStudioApi } from '../src/server.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const HOUR = 3_600_000;
async function setup() {
  const journal = new InMemoryJournal();
  await runDurable({ journal, runId: 'sw-1', model: createMockModel(async () => finalTextResult('x')), prompt: 'x' } as never);
  const app: any = createStudioApi({ allowOpenAccess: true, reader: journal, retention: { olderThanMs: HOUR } } as never);
  const sweep = async (body: unknown) => {
    const res = await app(new Request('http://localhost/retention/sweep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return { status: res.status as number, text: await res.text() };
  };
  return { journal, sweep };
}

describe('POST /retention/sweep', () => {
  it('a body carrying `tombstones` (a removed option) is refused by name and sweeps nothing', async () => {
    const { journal, sweep } = await setup();
    expect((await runOwnerOf(journal as never, 'sw-1')).state, 'the run is on the store before the sweep').toBe('owned');
    expect((await journal.listRuns()).map((r) => r.runId), 'the run is listed before the sweep').toEqual(['sw-1']);
    const r = await sweep({ olderThanMs: 1, tombstones: true });
    expect(r.status, `body: ${r.text.slice(0, 160)}`).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(r.text, 'the refusal names the option').toContain('tombstones');
    expect((await runOwnerOf(journal as never, 'sw-1')).state, 'nothing was swept').toBe('owned');
    expect((await journal.listRuns()).map((r) => r.runId), 'nothing was swept').toEqual(['sw-1']);
  });

  it('a body carrying any unknown name is refused by name', async () => {
    const { sweep } = await setup();
    const r = await sweep({ olderThanMs: 1, tombstoneTtl: 5 });
    expect(r.status, `body: ${r.text.slice(0, 160)}`).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(r.text).toContain('tombstoneTtl');
  });

  it('an invalid `tombstoneTtlMs` (0) is refused by name', async () => {
    const { sweep } = await setup();
    const r = await sweep({ olderThanMs: 1, tombstoneTtlMs: 0 });
    expect(r.status, `body: ${r.text.slice(0, 160)}`).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(r.text).toContain('tombstoneTtlMs');
  });

  it('SIBLING: with a valid `tombstoneTtlMs` the sweep works (and the refusal of unknown names did not break the known ones)', async () => {
    const { sweep } = await setup();
    const r = await sweep({ olderThanMs: 1, tombstoneTtlMs: 5 * 365 * 24 * HOUR });
    expect(r.status, `body: ${r.text.slice(0, 160)}`).toBe(200);
    expect(JSON.parse(r.text).ok).toBe(true);
  });

  it('SIBLING: a body with only known names works', async () => {
    const { sweep } = await setup();
    const r = await sweep({ olderThanMs: 1, keepSuspended: true });
    expect(r.status).toBe(200);
  });
});

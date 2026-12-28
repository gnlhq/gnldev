// listRuns() is oldest first. Two Studio routes cap how many runs they read; both must keep the TAIL:
//   GET /semantic-guard      scans the newest 500 runs (it took the oldest 500: past 500 runs a new incident was invisible)
//   GET /metrics/runs?limit  returns the N newest, still in ascending order (it returned the N oldest)
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, claimRunOwner, recordIncident, STAFF } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// One copy of durable for the whole module graph of this file (see metrics-endpoint.test.ts).
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const id = (i: number) => `run-${String(i).padStart(4, '0')}`;
const incident = (toolCallId: string, message: string) =>
  ({ at: Date.now(), source: 'semantic-guard' as const, action: 'suspend' as const, toolName: 'refund', toolCallId, message });

async function journalOf(n: number) {
  const journal = new InMemoryJournal();
  for (let i = 0; i < n; i++) await claimRunOwner(journal, id(i), STAFF);
  return journal;
}

describe('GET /semantic-guard scans the newest 500 runs', () => {
  it('600 runs: an incident on the newest run is reported; one on the oldest (outside the window) is not; the counts are exact', async () => {
    const journal = await journalOf(600);
    await recordIncident(journal, id(0), incident('old', 'oldest run'));
    await recordIncident(journal, id(599), incident('new', 'newest run'));
    const order = (await journal.listRuns()).map((r) => r.runId);
    expect([order[0], order.at(-1)]).toEqual([id(0), id(599)]); // the premise: oldest first

    const body: any = await (await call(createStudioApi({ allowOpenAccess: true, reader: journal }), '/semantic-guard')).json();
    expect(body.scannedRuns).toBe(500);
    expect(body.totalRuns).toBe(600);
    expect(body.totals).toEqual({ suspend: 1, warn: 0 });
    expect(body.recent.map((r: any) => [r.runId, r.message])).toEqual([[id(599), 'newest run']]);
  });

  it('an incident on the 100th run (the oldest one inside the window of 600) is seen, on the 99th it is not', async () => {
    const journal = await journalOf(600);
    await recordIncident(journal, id(99), incident('a', 'just outside'));
    await recordIncident(journal, id(100), incident('b', 'just inside'));
    const body: any = await (await call(createStudioApi({ allowOpenAccess: true, reader: journal }), '/semantic-guard')).json();
    expect(body.totals.suspend).toBe(1);
    expect(body.recent.map((r: any) => r.runId)).toEqual([id(100)]);
  });

  it('fewer runs than the cap: nothing is cut, scannedRuns equals totalRuns, the oldest incident is counted', async () => {
    const journal = await journalOf(40);
    await recordIncident(journal, id(0), incident('old', 'oldest run'));
    await recordIncident(journal, id(39), incident('new', 'newest run'));
    const body: any = await (await call(createStudioApi({ allowOpenAccess: true, reader: journal }), '/semantic-guard')).json();
    expect(body.scannedRuns).toBe(40);
    expect(body.totalRuns).toBe(40);
    expect(body.totals.suspend).toBe(2);
    expect(body.recent.map((r: any) => r.runId).sort()).toEqual([id(0), id(39)]);
  });
});

describe('GET /metrics/runs?limit=N returns the N newest runs, oldest of them first', () => {
  async function seeded(n: number) {
    const journal = new InMemoryJournal();
    for (let i = 0; i < n; i++) {
      await seedModelStep(journal, id(i), { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }, { spend: { inputTokens: 5, outputTokens: 5 } });
    }
    return createStudioApi({ allowOpenAccess: true, reader: journal });
  }
  const idsOf = async (api: any, q: string) => ((await (await call(api, `/metrics/runs${q}`)).json()).runs as { runId: string }[]).map((r) => r.runId);

  it('12 runs, limit=3: exactly the three newest, ascending', async () => {
    const api = await seeded(12);
    expect(await idsOf(api, '?limit=3')).toEqual([id(9), id(10), id(11)]);
  });

  it('limit=1 is the newest run alone; a limit larger than the store returns every run in order', async () => {
    const api = await seeded(5);
    expect(await idsOf(api, '?limit=1')).toEqual([id(4)]);
    expect(await idsOf(api, '?limit=1000')).toEqual([id(0), id(1), id(2), id(3), id(4)]);
  });

  it('no limit returns all runs, ascending (unchanged)', async () => {
    const api = await seeded(5);
    expect(await idsOf(api, '')).toEqual([id(0), id(1), id(2), id(3), id(4)]);
  });
});

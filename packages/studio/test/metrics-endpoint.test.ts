// P1.6 (AUDIT-R2): GET /metrics + /metrics/runs. B5-S2: the counters and every run's metrics row live on the store, so
// a store-backed journal always answers `source: 'materialized'` (an empty store included) and the per-run scan is only
// the path of a journal with no store port. Tests seed through the store's own operations (seedModelStep).
import { describe, it, expect, vi } from 'vitest';
import {
  InMemoryJournal, withOrg, JOURNAL_GUARANTEES } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { recordRunScores } from '../../durable/src/metrics.js';
import { failRunOnStore } from '../../durable/src/outcome.js';
import { admitIn, STAFF } from '../../durable/src/run-identity.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';
import { registerOrganizationOnStore } from '@gnldev/durable';

// ONE copy of durable: the journal this file makes, the helper that seeds it and the code under test that reads it
// must share one store link (a second copy refuses the first copy's journal by design), so `@gnldev/durable` is the
// source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));


async function seedRun(journal: InMemoryJournal, runId: string, tokens: number, opts: Parameters<typeof seedModelStep>[3] = {}) {
  await seedModelStep(journal, runId, { usage: { inputTokens: tokens / 2, outputTokens: tokens / 2, totalTokens: tokens } },
    { spend: { inputTokens: Math.ceil(tokens / 2), outputTokens: Math.floor(tokens / 2) }, ...opts });
}

describe('GET /metrics', () => {
  it('source: "materialized" with a store behind the journal, even before any run has ended (zeros, never a scan)', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const res = await (await call(app, '/metrics')).json();
    expect(res.source).toBe('materialized');
    expect(res.total).toBe(0);
    expect(res.tokens).toBe(0);
  });

  it('a journal with no store port is refused loudly with its reason (500, code store_port_missing) — nothing is scanned', async () => {
    const journal = new InMemoryJournal();
    const portless = {
      ...Object.fromEntries(JOURNAL_GUARANTEES.filter((m) => typeof (journal as any)[m] === 'function').map((m) => [m, (journal as any)[m].bind(journal)])),
      listRuns: async () => [], readRun: async () => [],
    };
    const app = createStudioApi({ allowOpenAccess: true, reader: portless as any });
    const res = await call(app, '/metrics');
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.code).toBe('store_port_missing');
    expect(body.error).toMatch(/did not make .*no port/);
    expect(body.source).toBeUndefined();
  });

  it('source: "materialized" once a run has ended; the figures are the store\'s; byDay is present (default 14 days)', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const res = await (await call(app, '/metrics')).json();
    expect(res.source).toBe('materialized');
    expect(res.total).toBe(1);
    expect(res.tokens).toBe(10);
    expect(res.byStatus.completed).toBe(1);
    expect(Array.isArray(res.byDay)).toBe(true);
    expect(res.byDay).toHaveLength(14);
  });

  it('?days=N controls the byDay window; out-of-range values are clamped to 1..90', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const small = await (await call(app, '/metrics?days=3')).json();
    expect(small.byDay).toHaveLength(3);

    const tooBig = await (await call(app, '/metrics?days=999')).json();
    expect(tooBig.byDay).toHaveLength(90);

    const tooSmall = await (await call(app, '/metrics?days=0')).json();
    expect(tooSmall.byDay).toHaveLength(1);
  });

  // P1.6b: total/byStatus driven by the push-down countRunsByStatus aggregate instead of materializing every RunSummary
  // via listRuns() just to count them. The old test compared a hand-made reader WITHOUT the aggregate (a plain object,
  // which carries no store port and is refused by design now) against the real one. The same fact is asserted on ONE
  // store-backed journal: its own aggregate is shadowed (an own property over the method; the store link stays) for the
  // baseline, then removed.
  it('total/byStatus via countRunsByStatus: listRuns is called no more than the no-aggregate fallback', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    await seedRun(journal, 'r2', 20, { end: 'suspended' }); // r2 → suspended

    const listRunsSpy = vi.spyOn(journal, 'listRuns');
    const proto = (journal as any).countRunsByStatus;
    (journal as any).countRunsByStatus = undefined; // the no-aggregate baseline: server.ts counts by the listRuns scan
    const resNoAgg = await (await call(createStudioApi({ allowOpenAccess: true, reader: journal }), '/metrics')).json();
    const callsNoAgg = listRunsSpy.mock.calls.length;
    expect(resNoAgg.total).toBe(2);
    expect(resNoAgg.byStatus).toEqual({ completed: 1, suspended: 1 });
    expect(callsNoAgg).toBeGreaterThan(0); // confirms the fallback really did scan

    delete (journal as any).countRunsByStatus; // the prototype's aggregate again
    expect((journal as any).countRunsByStatus).toBe(proto);
    listRunsSpy.mockClear();
    const resAgg = await (await call(createStudioApi({ allowOpenAccess: true, reader: journal }), '/metrics')).json();
    const callsAgg = listRunsSpy.mock.calls.length;
    expect(resAgg.total).toBe(2);
    expect(resAgg.byStatus).toEqual({ completed: 1, suspended: 1 });

    expect(callsAgg).toBeLessThanOrEqual(callsNoAgg); // never MORE listRuns calls than the fallback baseline
  });

  it('countRunsByStatus omitted → the counts come from the listRuns scan, the figures still the store\'s', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    (journal as any).countRunsByStatus = undefined;
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/metrics')).json();
    expect(res.source).toBe('materialized');
    expect(res.total).toBe(1);
    expect(res.tokens).toBe(10);
    expect(res.byStatus.completed).toBe(1);
  });

  // P2-skor (AUDIT-R2): server.ts needs NO code change for this — readMetricsSummary derives `score:<name>:avg` onto every
  // day/all bundle it reads back, and `byDay` is returned as-is. The score count is written through the store
  // (recordRunScores: once per run, onto the run's day, its agent and all time).
  it('a score:<name>:avg field appears in the materialized byDay response once a run\'s scores are counted', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    expect(await recordRunScores(journal, 'r1', undefined, { quality: { score: 0.8 } })).toBe(true);
    const today = new Date().toISOString().slice(0, 10);

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/metrics')).json();
    expect(res.source).toBe('materialized');
    const todayBucket = res.byDay.find((d: any) => d.day === today);
    expect(todayBucket.fields['score:quality:avg']).toBeCloseTo(0.8, 10);
  });
});

describe('GET /metrics/runs', () => {
  it('reads the run\'s own store row for a finished run — does NOT call readRun for it', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10, { entityName: 'support' });

    const readRunSpy = vi.spyOn(journal, 'readRun');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/metrics/runs')).json();

    expect(res.runs).toHaveLength(1);
    expect(res.runs[0]).toMatchObject({ runId: 'r1', status: 'completed', totalTokens: 10, modelSteps: 1 });
    expect(readRunSpy).not.toHaveBeenCalled();
  });

  // The old test: a run WITHOUT a materialized row (in flight, or pre-P1.6 legacy) fell back to readRun+getRunCost.
  // Every run has its row now (the run's own `runs` row, written by its admission and steps), so the fact left is that an
  // in-flight run is served from its row too: its spend so far, no duration yet, and no per-run scan.
  it('an in-flight run is served from its row too: spend so far, no duration yet, no readRun', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'live', 20, { end: 'open' });
    const readRunSpy = vi.spyOn(journal, 'readRun');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/metrics/runs')).json();

    expect(res.runs).toHaveLength(1);
    expect(res.runs[0]).toMatchObject({ runId: 'live', status: 'running', totalTokens: 20 });
    expect(readRunSpy).not.toHaveBeenCalled();
  });

  it('response shape is backward-compatible: finished and in-flight rows in the same call carry the same keys', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'fast', 10);
    await seedRun(journal, 'slow', 5, { end: 'open' });

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/metrics/runs')).json();
    const byId = Object.fromEntries(res.runs.map((r: any) => [r.runId, r]));
    expect(byId.fast.totalTokens).toBe(10);
    expect(byId.slow.totalTokens).toBe(5);
    for (const row of res.runs) {
      expect(row).toHaveProperty('runId');
      expect(row).toHaveProperty('status');
      expect(row).toHaveProperty('modelSteps');
      expect(row).toHaveProperty('toolCalls');
      expect(row).toHaveProperty('startTs');
      expect(row).toHaveProperty('durationMs');
      expect(row).toHaveProperty('costUsd');
      expect(row).toHaveProperty('totalTokens');
    }
  });

  // P1.6b: ONE round-trip for every row instead of a per-run get loop. Now every row is ONE store read of the scope:
  // the per-run metrics rows are read once from the store, and no run is read.
  it('every run\'s row comes in one store read — no per-key get, no getMany, no readRun', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    await seedRun(journal, 'r2', 20);

    // The rows are the store's: ONE read of the scope's per-run metrics rows (a spy on the store the journal's port points at).
    const sc = await scopeOf(journal, 'rows');
    const rowsRead = vi.spyOn(sc.store.reads, 'listMetricsRuns');
    const readRunSpy = vi.spyOn(journal, 'readRun');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/metrics/runs')).json();

    expect(res.runs).toHaveLength(2);
    expect(rowsRead, 'every run\'s row in one store read').toHaveBeenCalledTimes(1);
    expect(readRunSpy).not.toHaveBeenCalled();
  });

  // D5: the two endpoints Observability shows on ONE screen — the runs list and the metrics table — must not disagree
  // about the same run. The row's status is live now, and a finished run's ending is final: a later failing attempt
  // cannot re-decide a completed run, so both endpoints keep saying what the run's ending says.
  it('a finished run\'s status is the same on /runs and /metrics/runs; a later failing attempt does not re-decide it', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    const again = (await admitIn(journal, { runId: 'r1', caller: STAFF, kind: 'agent' })).attemptEpoch;
    await failRunOnStore(journal, 'r1', again, new Error('401 invalid api key'));
    await seedRun(journal, 'r2', 10, { outcome: 'failed' });

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const runs = await (await call(app, '/runs')).json();
    const metricsRuns = (await (await call(app, '/metrics/runs')).json()).runs;

    expect(runs.find((r: any) => r.runId === 'r1').status).toBe('completed');
    expect(metricsRuns.find((r: any) => r.runId === 'r1').status).toBe('completed');
    expect(runs.find((r: any) => r.runId === 'r2').status).toBe('failed');
    expect(metricsRuns.find((r: any) => r.runId === 'r2').status).toBe('failed'); // the aggregate agrees with the list
    expect(metricsRuns.find((r: any) => r.runId === 'r1').totalTokens).toBe(10); // cost/tokens come off the run's row
  });

  // The vocabulary grew ('canceled', 'running') AFTER this fast path was written — a run in either state
  // must not be flattened into a finalize-time verdict.
  it('canceled and running runs keep their live status through the row path', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'gone', 10, { outcome: 'canceled' }); // operator canceled it
    await seedRun(journal, 'live', 20, { end: 'open' }); // in flight — write-ahead, no ending recorded

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const runs = await (await call(app, '/runs')).json();
    const byIdRuns = Object.fromEntries(runs.map((r: any) => [r.runId, r.status]));
    const metricsRuns = (await (await call(app, '/metrics/runs')).json()).runs;
    const byIdMetrics = Object.fromEntries(metricsRuns.map((r: any) => [r.runId, r.status]));

    expect(byIdRuns).toMatchObject({ gone: 'canceled', live: 'running' });
    expect(byIdMetrics).toEqual(byIdRuns); // same journal, same answer — on every status in the vocabulary
  });

  // P1.6b: ?limit= — clamped 1..1000, slicing the run list BEFORE fetching rows.
  it('?limit= clamps to 1..1000', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 5; i++) await seedRun(journal, `r${i}`, 10);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const limited = await (await call(app, '/metrics/runs?limit=2')).json();
    expect(limited.runs).toHaveLength(2);

    const zero = await (await call(app, '/metrics/runs?limit=0')).json();
    expect(zero.runs).toHaveLength(1); // clamped UP to 1

    const huge = await (await call(app, '/metrics/runs?limit=99999')).json();
    expect(huge.runs).toHaveLength(5); // clamped down to at most 1000 — only 5 runs exist anyway

    const none = await (await call(app, '/metrics/runs')).json();
    expect(none.runs).toHaveLength(5); // no ?limit= → unchanged (all runs)
  });
});

/**
 * How many counter reads a page costs, pinned — because the waste here was invisible.
 *
 * Every logical counter is spread over `METRICS_SHARDS` physical rows plus the unsuffixed key, so
 * reading one bucket is 17 point reads at the default. `readMetricsSummary` builds `all` plus 14
 * daily buckets: 255 reads. `GET /organizations` wanted two fields out of `all` and discarded the
 * other 238 — per organization, on every load. Fifty organizations came to 12,750 reads against the
 * caller's own database to render one page.
 *
 * The count is the assertion because nothing else notices: the response was correct either way, the
 * endpoint was never slow enough locally to look wrong, and the cost only shows up on a real
 * database under a real number of organizations. A read budget is the only thing that fails when
 * somebody reintroduces the full summary.
 */
describe('GET /organizations — counter read budget', () => {
  it('reads the running totals only, not fourteen daily buckets nobody asked for', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', 10);
    await seedModelStep(withOrg(journal, 'acme'), 'r-x', { usage: { totalTokens: 4 } });
    await registerOrganizationOnStore(journal, 'acme');

    // The counters are the store's rows now (`daily_stats` / `daily_scores`, shards summed inside the store), so a counter
    // read is one `readDailyStats` of the store. The spy sits on the store the journal's port points at.
    const sc = await scopeOf(journal, 'budget');
    const counterReads = vi.spyOn(sc.store.metrics, 'readDailyStats');

    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const res = await (await call(app, '/organizations')).json();
    expect(res.organizations.length).toBeGreaterThan(0);

    // One logical bucket per organization. The bound is deliberately loose — it is a budget, not a
    // fingerprint of the shard count — but 255-per-org cannot hide under it.
    expect(counterReads).toHaveBeenCalled(); // the spy is on the path the endpoint reads
    const perOrg = counterReads.mock.calls.length / res.organizations.length;
    expect(perOrg, `${counterReads.mock.calls.length} counter reads for ${res.organizations.length} org(s)`).toBeLessThanOrEqual(40);
  });
});

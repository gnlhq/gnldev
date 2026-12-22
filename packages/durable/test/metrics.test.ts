// P1.6 (AUDIT-R2): materialized metrics layer. B5-S2: the counters live on the store — every run's ending counts itself
// into `daily_stats` in its ending transaction, and a run's metrics row is its own `runs` row (`listRunMetrics`).
// Tests seed through the store's own operations and read the store's counters back (see metrics.ts).
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import type { Journal, JournalReader } from '../src/journal.js';
import { withOrg } from '../src/organization.js';
import { completeRunOnStore, failRunOnStore } from '../src/outcome.js';
import { admitIn, STAFF } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { seedModelStep, seedToolCall } from './store-seed.js';
import { setInputAt } from './store/endings/fixture.js';
import {
  backfillMetrics, rebuildMetrics, readMetricsSummary, listRunMetrics,
  METRICS_ALL_KEY, metricsDayKey, metricsAgentDayKey,
  readCounter,
} from '../src/metrics.js';

const today = () => new Date().toISOString().slice(0, 10);

/** A model-step record with the given total token usage (the shape getRunCost/usageAndCostFromModelValue reads). */
function modelUsage(totalTokens: number) {
  return { usage: { inputTokens: totalTokens / 2, outputTokens: totalTokens / 2, totalTokens } };
}
/** The step's spend as the store counts it (the run row's tokens come from here). */
const spendOf = (totalTokens: number) => ({ spend: { inputTokens: Math.ceil(totalTokens / 2), outputTokens: Math.floor(totalTokens / 2) } });

describe('metrics.ts — a run\'s ending counts itself (was recordRunMetrics)', () => {
  it('the ending writes the counters and the run\'s row once; a repeated ending is a no-op (no double count)', async () => {
    const journal = new InMemoryJournal();
    const epoch = await seedModelStep(journal, 'r1', modelUsage(1500), { ...spendOf(1500), end: 'open', entityName: 'support' });
    await seedToolCall(journal, 'r1', epoch, 'c1');
    expect(await completeRunOnStore(journal, 'r1', epoch)).toBe('completed'); // the run ends after its call

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.runs).toBe(1);
    expect(all?.tokens).toBe(1500);
    expect(all?.modelSteps).toBe(1);
    expect(all?.toolCalls).toBe(1);

    const rows = await listRunMetrics(journal);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: 'r1', status: 'completed', totalTokens: 1500, modelSteps: 1, toolCalls: 1 });

    await completeRunOnStore(journal, 'r1', epoch); // the same ending asked again
    const allAfter = await readCounter(journal, METRICS_ALL_KEY);
    expect(allAfter?.runs).toBe(1); // unchanged — NOT double-counted
    expect(allAfter?.tokens).toBe(1500);
  });

  it('day bucketing: the run lands in its ending day\'s counter and in the all-time counter (the store keys the day by its own clock)', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'run-a', modelUsage(10), spendOf(10));
    await seedModelStep(journal, 'run-b', modelUsage(20), spendOf(20));

    const day = await readCounter(journal, metricsDayKey(today()));
    expect(day).toEqual(expect.objectContaining({ runs: 2, tokens: 30 }));
    expect(await readCounter(journal, metricsDayKey('2000-01-01'))).toBeUndefined(); // no other day has a row

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.runs).toBe(2);
    expect(all?.tokens).toBe(30);
  });

  it('duration histogram: exactly one bucket incremented per run (a 3s run lands in durLt5s)', async () => {
    const journal = new InMemoryJournal();
    const epoch = await seedModelStep(journal, 'r1', modelUsage(10), { ...spendOf(10), end: 'open' });
    await seedToolCall(journal, 'r1', epoch, 'c1');
    // The run's start is the input's freeze instant; it is moved 3s before the store's clock, then the run ends.
    const s = await scopeOf(journal, 'test');
    await setInputAt(s.store, s.at.orgId ?? '', 'r1', 3_000);
    await completeRunOnStore(journal, 'r1', epoch);

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.durLt5s).toBe(1);
    expect(all?.durLt1s ?? 0).toBe(0);
    expect(all?.durLt15s ?? 0).toBe(0);
    expect(all?.durLt60s ?? 0).toBe(0);
    expect(all?.durGte60s ?? 0).toBe(0);
    expect((await listRunMetrics(journal))[0]!.durationMs).toBeGreaterThanOrEqual(3_000);
  });

  it('per-agent per-day counter is written only for a run that has an agent name; a name with \':\' is sanitized', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'r1', modelUsage(10), { ...spendOf(10), entityName: 'billing:v2' });
    const agentDay = await readCounter(journal, metricsAgentDayKey('billing:v2', today()));
    expect(agentDay?.runs).toBe(1);

    await seedModelStep(journal, 'r2', modelUsage(5), spendOf(5)); // no agent name → no per-agent counter
    expect((await readCounter(journal, metricsAgentDayKey('billing:v2', today())))?.runs).toBe(1);
    expect((await readCounter(journal, METRICS_ALL_KEY))?.runs).toBe(2);
  });

  // D5 (re-aimed): the row used to hold a finalize-time verdict that a later outcome never rewrote, so Studio's
  // /metrics/runs could disagree with GET /runs. Now the row is the run's own `runs` row and its status is LIVE
  // (CHANGELOG: `MetricsRunRow` now carries the live `status`), so the two cannot disagree; and a finished run's ending
  // is final, so a re-run that fails does not rewrite a completed ending.
  it('the metrics row\'s status is the run\'s live status, the same one the run list answers', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'r1', modelUsage(10), { ...spendOf(10), end: 'open' });
    expect((await listRunMetrics(journal)).find((r) => r.runId === 'r1')?.status).toBe('running');
    const epoch = (await admitIn(journal, { runId: 'r1', caller: STAFF, kind: 'agent' })).attemptEpoch;
    await completeRunOnStore(journal, 'r1', epoch);
    expect((await listRunMetrics(journal)).find((r) => r.runId === 'r1')?.status).toBe('completed');

    // A later failing attempt cannot re-decide a completed run: the ending is final, the row and the list agree.
    const again = (await admitIn(journal, { runId: 'r1', caller: STAFF, kind: 'agent' })).attemptEpoch;
    expect(await failRunOnStore(journal, 'r1', again, new Error('boom'))).not.toBe('failed');
    expect((await listRunMetrics(journal)).find((r) => r.runId === 'r1')?.status).toBe('completed');
    expect((await journal.listRuns()).find((r) => r.runId === 'r1')?.status).toBe('completed');
    expect((await readCounter(journal, METRICS_ALL_KEY))?.runs).toBe(1);
  });

  it('a failed run\'s row says failed, and so does the run list', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'rf', modelUsage(10), { ...spendOf(10), outcome: 'failed' });
    expect((await listRunMetrics(journal)).find((r) => r.runId === 'rf')?.status).toBe('failed');
    expect((await journal.listRuns()).find((r) => r.runId === 'rf')?.status).toBe('failed');
    expect((await readMetricsSummary(journal)).all?.failed).toBe(1);
  });

  it('a suspended run\'s row says \'suspended\' and the run is not counted as ended', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'r1', modelUsage(10), { ...spendOf(10), end: 'suspended' });
    expect((await listRunMetrics(journal)).find((r) => r.runId === 'r1')?.status).toBe('suspended');
    expect((await readMetricsSummary(journal)).all?.completed ?? 0).toBe(0);
  });

  // P1.6b: money is accumulated as INTEGER micro-USD (costUsdMicros); readMetricsSummary derives the float `costUsd` back.
  // The old legacy-fold half (a plain journal `costUsd` float added via incrBy, expected to fold into the summary) is
  // removed on purpose: CHANGELOG (B5-S2) says "`readMetricsSummary` ... read[s] the store" and the `__metrics__`
  // journal counters "are no longer written" or read; there is no journal counter left to fold.
  it('costUsdMicros is an integer counter; readMetricsSummary derives costUsd back', async () => {
    const journal = new InMemoryJournal();
    // 1000 input + 1000 output tokens @ claude-sonnet-4 ($3/$15 per 1M) = 0.003 + 0.015 = 0.018 USD.
    await seedModelStep(journal, 'r1', {
      usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 },
      response: { modelId: 'claude-sonnet-4' },
    }, { spend: { inputTokens: 1000, outputTokens: 1000, costUsd: '0.018', model: 'claude-sonnet-4' } });

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.costUsdMicros).toBe(18000); // Math.round(0.018 * 1e6) — an INTEGER, not a float
    expect(Number.isInteger(all!.costUsdMicros)).toBe(true);

    const summary = await readMetricsSummary(journal);
    expect(summary.all?.costUsd).toBeCloseTo(0.018, 10);
  });

  // P1.6b atomicity (was: a stub that throws on the sequential incrBy/putIfAbsent path). The fact: a run's count is ONE
  // atomic, exactly-once write. On the store the count rides the ending's own transaction, so two executors ending the
  // same run at once count it once and the counters stay whole (runs, tokens, steps agree).
  it('atomicity: concurrent endings of one run count it exactly once, the counters whole', async () => {
    const journal = new InMemoryJournal();
    const epoch = await seedModelStep(journal, 'r1', modelUsage(10), { ...spendOf(10), end: 'open' });
    const ends = await Promise.all(Array.from({ length: 6 }, () => completeRunOnStore(journal, 'r1', epoch)));
    expect(ends.every((x) => x === 'completed' || x === 'ended')).toBe(true);
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.runs).toBe(1);
    expect((await readMetricsSummary(journal)).all?.completed).toBe(1);
    expect(all?.tokens).toBe(10);
    expect(all?.modelSteps).toBe(1);
  });
});

describe('metrics.ts — backfillMetrics', () => {
  // Every ending counts itself, so a backfill records nothing new: it restores scores only and reports the completed runs as skipped.
  it('records nothing (every ending counted itself), skips the completed runs, and re-running changes nothing', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'done-1', modelUsage(10), spendOf(10));
    await seedModelStep(journal, 'done-2', modelUsage(20), spendOf(20));
    await seedModelStep(journal, 'susp-1', modelUsage(5), { ...spendOf(5), end: 'suspended' });

    const first = await backfillMetrics(journal);
    expect(first).toEqual({ recorded: 0, skipped: 2, scoresRestored: 0 });

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.runs).toBe(2);
    expect(all?.tokens).toBe(30);

    const second = await backfillMetrics(journal);
    expect(second).toEqual({ recorded: 0, skipped: 2, scoresRestored: 0 });

    const allAfter = await readCounter(journal, METRICS_ALL_KEY);
    expect(allAfter?.runs).toBe(2); // unchanged
  });
});

describe('metrics.ts — rebuildMetrics', () => {
  it('recounts the daily stats from the runs: a corrupted counter row returns to the exact values, and a second rebuild converges', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'r1', modelUsage(10), spendOf(10));
    await seedModelStep(journal, 'r2', modelUsage(20), spendOf(20));
    const before = await readCounter(journal, METRICS_ALL_KEY);
    expect(before?.runs).toBe(2);

    // Tamper directly with the store's counter rows (simulates drift/corruption): one more row lands in the all-time stats.
    const s = await scopeOf(journal, 'test');
    const e: any = engineOf(s.store);
    const d = e.dialect;
    await e.query(`UPDATE ${d.table('daily_stats')} SET runs = runs + 999, total_tokens = total_tokens - 12345 WHERE org_id = $1`, [s.at.orgId ?? '']);
    const tampered = await readCounter(journal, METRICS_ALL_KEY);
    expect(tampered?.runs).not.toBe(before?.runs);

    const result = await rebuildMetrics(journal);
    expect(result).toMatchObject({ recorded: 2, skipped: 0, scoresRestored: 0 });

    const after = await readCounter(journal, METRICS_ALL_KEY);
    expect(after).toEqual(before);
    await rebuildMetrics(journal);
    expect(await readCounter(journal, METRICS_ALL_KEY)).toEqual(before);
  });
});

describe('metrics.ts — org isolation', () => {
  it('an organization\'s ending counts under its own scope; another org reads nothing', async () => {
    const shared = new InMemoryJournal();
    const acme = withOrg(shared, 'acme') as unknown as Journal & JournalReader;
    const globex = withOrg(shared, 'globex') as unknown as Journal & JournalReader;

    await seedModelStep(acme, 'r1', modelUsage(10), spendOf(10));

    const acmeAll = await readCounter(acme, METRICS_ALL_KEY);
    expect(acmeAll?.runs).toBe(1);
    const globexAll = await readCounter(globex, METRICS_ALL_KEY);
    expect(globexAll).toBeUndefined(); // isolation — globex sees nothing
    expect(await listRunMetrics(globex)).toHaveLength(0);
    expect((await listRunMetrics(acme)).map((r) => r.runId)).toEqual(['r1']);
  });
});

describe('metrics.ts — readMetricsSummary', () => {

  it('returns all-time totals + N day buckets (default 14, clamped 0..90)', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'r1', modelUsage(10), spendOf(10));

    const summary = await readMetricsSummary(journal);
    expect(summary.all?.runs).toBe(1);
    expect(summary.byDay).toHaveLength(14);
    // Today's bucket (last entry, oldest-first order) should carry the run just recorded.
    expect(summary.byDay.at(-1)?.fields?.runs).toBe(1);

    // `days: 0` means zero buckets, not one: a caller that only wants the running totals (GET /organizations) must not pay
    // for day buckets it discards. `GET /metrics?days=0` still answers with today's bucket — that clamp is in the route.
    const noDays = await readMetricsSummary(journal, { days: 0 });
    expect(noDays.byDay).toHaveLength(0);
    expect(noDays.all?.runs).toBe(1); // the totals still come back — that is the point of asking
    const clampedNegative = await readMetricsSummary(journal, { days: -5 });
    expect(clampedNegative.byDay).toHaveLength(0);
    const clampedHigh = await readMetricsSummary(journal, { days: 1000 });
    expect(clampedHigh.byDay).toHaveLength(90);
  });
});

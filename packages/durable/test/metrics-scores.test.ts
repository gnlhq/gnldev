// P2-skor (AUDIT-R2): "score trends into materialized metrics counters" — a run's scorer results are counted ONCE
// into the store's `daily_scores` rows (the run's day, its agent and all time), fed by registry.ts's C4 scorer block.
// B5-S2: the counters live on the store, so every test admits a run (seedRun) and reads the store back
// (`readCounter` / `readMetricsSummary` / `store.metrics.readDailyScores`). The agent a score lands under is the run's
// own `entity_name` (set at admission), not an argument.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { createGnl } from '../src/registry.js';
import { createMockModel, finalTextResult } from './mock.js';
import {
  recordRunScores, readMetricsSummary, rebuildMetrics, backfillMetrics,
  METRICS_ALL_KEY, metricsDayKey, metricsAgentDayKey,
  readCounter,
} from '../src/metrics.js';
import { scopeOf } from '../src/store-scope.js';
import { seedScoreMemo } from './fixtures/network-records.js';
import { seedRun, seedModelStep, modelRecord } from './store-seed.js';

const today = () => new Date().toISOString().slice(0, 10);

describe('metrics.ts — recordRunScores', () => {
  it('writes score:<name>:sumMilli/count/bucket onto the all-time counter on the first call; a second call is a no-op (no double count)', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', { entityName: 'support' });
    const first = await recordRunScores(journal, 'r1', 'support', { quality: { score: 0.8 } });
    expect(first).toBe(true);

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:quality:sumMilli']).toBe(800);
    expect(all?.['score:quality:count']).toBe(1);
    expect(all?.['score:quality:gte75']).toBe(1);
    expect(all?.['score:quality:lt75'] ?? 0).toBe(0);

    const second = await recordRunScores(journal, 'r1', 'support', { quality: { score: 0.8 } });
    expect(second).toBe(false); // claim already held — no-op

    const allAfter = await readCounter(journal, METRICS_ALL_KEY);
    expect(allAfter?.['score:quality:sumMilli']).toBe(800); // unchanged — NOT double-counted
    expect(allAfter?.['score:quality:count']).toBe(1);
  });

  it('accepts a bare numeric score (not just { score }) — same field shape either way', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r-bare');
    await recordRunScores(journal, 'r-bare', undefined, { relevancy: 0.4 });
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:relevancy:sumMilli']).toBe(400);
    expect(all?.['score:relevancy:count']).toBe(1);
    expect(all?.['score:relevancy:lt50']).toBe(1);
  });

  it('writes to day + per-agent-day counters too (the store keys the day by its own clock, the agent by the run\'s name)', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', { entityName: 'billing' });
    await recordRunScores(journal, 'r1', 'billing', { quality: { score: 0.9 } });

    const day = await readCounter(journal, metricsDayKey(today()));
    expect(day?.['score:quality:sumMilli']).toBe(900);
    const agentDay = await readCounter(journal, metricsAgentDayKey('billing', today()));
    expect(agentDay?.['score:quality:count']).toBe(1);
    // The store rows themselves: all-time ('') and the agent's own rows.
    const s = await scopeOf(journal, 'test');
    const rows = await s.store.metrics.readDailyScores({ ...s.at, agent: 'billing' });
    expect(rows.find((r) => r.scoreName === 'quality')?.count).toBe(1);
  });

  it('scorer names are sanitized (":" -> "_") — same defensive posture as agent names', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1');
    await recordRunScores(journal, 'r1', undefined, { 'weird:name': { score: 0.5 } });
    const summary = await readMetricsSummary(journal);
    expect(summary.all?.['score:weird_name:count']).toBe(1);
  });

  it('non-numeric/NaN scores are silently skipped per-name; other scorers in the same call still record', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1');
    const ok = await recordRunScores(journal, 'r1', undefined, {
      good: { score: 0.6 },
      bad: { score: NaN } as any,
      alsoBad: 'not-a-number' as any,
      missing: {} as any,
    });
    expect(ok).toBe(true); // the claim still lands — best-effort per-scorer skip, not a batch failure
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:good:count']).toBe(1);
    expect(all?.['score:bad:count']).toBeUndefined();
    expect(all?.['score:alsoBad:count']).toBeUndefined();
    expect(all?.['score:missing:count']).toBeUndefined();
  });

  it('histogram buckets: exactly one of lt25/lt50/lt75/gte75 per (run, scorer)', async () => {
    const journal = new InMemoryJournal();
    for (const id of ['r-a', 'r-b', 'r-c', 'r-d']) await seedRun(journal, id);
    await recordRunScores(journal, 'r-a', undefined, { s: { score: 0.1 } });
    await recordRunScores(journal, 'r-b', undefined, { s: { score: 0.3 } });
    await recordRunScores(journal, 'r-c', undefined, { s: { score: 0.6 } });
    await recordRunScores(journal, 'r-d', undefined, { s: { score: 0.99 } });

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:s:lt25']).toBe(1);
    expect(all?.['score:s:lt50']).toBe(1);
    expect(all?.['score:s:lt75']).toBe(1);
    expect(all?.['score:s:gte75']).toBe(1);
    expect(all?.['score:s:count']).toBe(4);
  });

  it('exactly-once claim: the run\'s own mark answers a repeated count false, and a run that was never admitted counts nothing', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1');
    expect(await recordRunScores(journal, 'r1', undefined, { s: { score: 0.5 } })).toBe(true);
    expect(await recordRunScores(journal, 'r1', undefined, { s: { score: 0.5 } })).toBe(false);
    expect(await recordRunScores(journal, 'never-born', undefined, { s: { score: 0.5 } })).toBe(false);
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:s:count']).toBe(1);
  });

  it('milli-integer accumulation across runs with DIFFERENT scorer sets: avg only reflects the runs that scored that name', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1');
    await seedRun(journal, 'r2');
    await recordRunScores(journal, 'r1', undefined, { quality: { score: 0.8 }, relevancy: { score: 0.4 } });
    await recordRunScores(journal, 'r2', undefined, { quality: { score: 0.6 } }); // no relevancy this run

    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:quality:sumMilli']).toBe(1400); // 800 + 600
    expect(all?.['score:quality:count']).toBe(2);
    expect(all?.['score:relevancy:sumMilli']).toBe(400);
    expect(all?.['score:relevancy:count']).toBe(1); // only r1 contributed

    const summary = await readMetricsSummary(journal);
    expect(summary.all?.['score:quality:avg']).toBeCloseTo(0.7, 10); // 1.4/2
    expect(summary.all?.['score:relevancy:avg']).toBeCloseTo(0.4, 10); // 0.4/1
  });

  // The old test pinned "one applyBatch, never the sequential incrBy/putIfAbsent path" with a stub. The fact behind it:
  // a run's score count is ONE atomic, exactly-once write. On the store that is one transaction behind the run's own
  // claim, so concurrent callers for the same run count it exactly once, and all of the run's scorers land together.
  it('atomicity: concurrent counts of one run land exactly once, all of the run\'s scorers together', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1', { entityName: 'a' });
    const answers = await Promise.all(Array.from({ length: 8 }, () =>
      recordRunScores(journal, 'r1', undefined, { s: { score: 0.75 }, t: { score: 0.2 } })));
    expect(answers.filter((x) => x === true)).toHaveLength(1);
    expect(answers.filter((x) => x === false)).toHaveLength(7);
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:s:count']).toBe(1);
    expect(all?.['score:s:gte75']).toBe(1);
    expect(all?.['score:t:count']).toBe(1);
    expect(all?.['score:t:lt25']).toBe(1);
  });
});

describe('metrics.ts — score counters survive rebuildMetrics (P2-skor repair path, review finding)', () => {
  it('rebuildMetrics restores score aggregates from the recorded score memos (exact values, no double count)', async () => {
    const journal = new InMemoryJournal();
    // A completed run the way the engine ends it, plus the C4 memoization records (the run's score memos on the store).
    await seedModelStep(journal, 'r-rb', modelRecord(10), { entityName: 'support' });
    await seedScoreMemo(journal, 'r-rb', 'quality', 'seed', { score: 0.8 });
    await seedScoreMemo(journal, 'r-rb', 'tone', 'seed', { score: 0.3 });
    await recordRunScores(journal, 'r-rb', 'support', { quality: { score: 0.8 }, tone: { score: 0.3 } });

    const before = await readCounter(journal, METRICS_ALL_KEY);
    expect(before?.['score:quality:sumMilli']).toBe(800);

    // Tamper: another run's bogus scores are counted into the same all-time rows. The rebuild resets the scores and
    // counts them again from the memo rows, so the tamper is gone and the memo-backed values come back exactly.
    await seedRun(journal, 'r-bogus');
    await recordRunScores(journal, 'r-bogus', undefined, { quality: { score: 1 } });
    expect((await readCounter(journal, METRICS_ALL_KEY))?.['score:quality:sumMilli']).toBe(1800);

    const res = await rebuildMetrics(journal);
    expect(res.scoresRestored).toBe(1);

    const after = await readCounter(journal, METRICS_ALL_KEY);
    expect(after?.['score:quality:sumMilli']).toBe(800); // tamper gone, exact value back
    expect(after?.['score:quality:count']).toBe(1);
    expect(after?.['score:tone:sumMilli']).toBe(300);
    expect(after?.['score:tone:lt50']).toBe(1);
    // A second rebuild converges to the same values (never double-added).
    await rebuildMetrics(journal);
    const again = await readCounter(journal, METRICS_ALL_KEY);
    expect(again?.['score:quality:sumMilli']).toBe(800);
    expect(again?.['score:quality:count']).toBe(1);
  });

  it('backfillMetrics restores a completed run whose score count is missing, once (a second pass restores nothing)', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'r-bf', modelRecord(10), { entityName: 'support' });
    await seedScoreMemo(journal, 'r-bf', 'quality', 'seed', { score: 0.8 });
    expect((await readCounter(journal, METRICS_ALL_KEY))?.['score:quality:count']).toBeUndefined();

    const res = await backfillMetrics(journal);
    expect(res.scoresRestored).toBe(1);
    expect(res.recorded).toBe(0);
    expect((await readCounter(journal, METRICS_ALL_KEY))?.['score:quality:sumMilli']).toBe(800);
    expect((await backfillMetrics(journal)).scoresRestored).toBe(0);
    expect((await readCounter(journal, METRICS_ALL_KEY))?.['score:quality:count']).toBe(1);
  });
});

describe('metrics.ts — recordRunScores integration with registry.ts C4 scoring (sampling bias)', () => {
  function mkGnl(journal: InMemoryJournal, rate: number) {
    return createGnl({
      journal,
      agents: {
        a: {
          model: createMockModel(async () => finalTextResult('final answer')),
          scorers: [{ name: 'len', score: ({ output }) => ({ score: output.length > 0 ? 0.9 : 0 }) }],
          scorerSampling: { rate },
        },
      },
    });
  }

  it('sampled-out (rate=0): no scorers run, and recordRunScores contributes NOTHING to the counters', async () => {
    const journal = new InMemoryJournal();
    const gnl = mkGnl(journal, 0);
    const r: any = await gnl.run('a', { runId: 'sampled-out-1', prompt: 'x' });
    expect(r.scores).toBeUndefined();

    // Give any (incorrectly) fire-and-forget recordRunScores call a tick to land, then assert nothing did.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:len:count'] ?? 0).toBe(0);
  });

  it('sampled-in (rate=1): scorers run and recordRunScores materializes the score:len:* counters', async () => {
    const journal = new InMemoryJournal();
    const gnl = mkGnl(journal, 1);
    const r: any = await gnl.run('a', { runId: 'sampled-in-1', prompt: 'x' });
    expect(r.scores.len.score).toBe(0.9);

    // recordRunScores is fired best-effort (`.catch(() => {})`, not awaited by run()) — give it a tick.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const all = await readCounter(journal, METRICS_ALL_KEY);
    expect(all?.['score:len:count']).toBe(1);
    expect(all?.['score:len:sumMilli']).toBe(900);
    expect(all?.['score:len:gte75']).toBe(1);

    const summary = await readMetricsSummary(journal);
    expect(summary.all?.['score:len:avg']).toBeCloseTo(0.9, 10);
  });

  it('per-agent counter carries the agent name ("a") for the sampled-in run', async () => {
    const journal = new InMemoryJournal();
    const gnl = mkGnl(journal, 1);
    await gnl.run('a', { runId: 'sampled-in-agent', prompt: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const today = new Date().toISOString().slice(0, 10);
    const agentDay = await readCounter(journal, metricsAgentDayKey('a', today));
    expect(agentDay?.['score:len:count']).toBe(1);
  });
});

describe('metrics.ts — readMetricsSummary score derivation edge cases', () => {
  it('no score rows present → no score:*:avg fields appear (no phantom scorers)', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1');
    const summary = await readMetricsSummary(journal);
    expect(Object.keys(summary.all ?? {}).some((k) => k.endsWith(':avg'))).toBe(false);
  });

  it('a scorer every score of which was skipped has no count and no avg (no divide by zero)', async () => {
    const journal = new InMemoryJournal();
    await seedRun(journal, 'r1');
    await recordRunScores(journal, 'r1', undefined, { orphan: { score: NaN } as any });
    const summary = await readMetricsSummary(journal);
    expect(summary.all?.['score:orphan:avg']).toBeUndefined();
  });
});

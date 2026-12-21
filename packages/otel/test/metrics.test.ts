// @gnldev/otel/metrics — the journal's materialized counters as an OTLP/HTTP JSON metrics body.
//
// Written before the implementation, from a review round whose job was to find how a metrics
// exporter is silently wrong. Every case below corresponds to a specific way the numbers can look
// plausible and be false, and the comment on each says which.
//
// Two rules the fixtures obey, because breaking either makes the whole file decorative:
//
//   1. NEVER run these with `GNL_METRICS_SHARDS=1`. At one shard `shardSuffix` returns '' and
//      `sumShards` reads no shard keys, so a correct implementation and one that calls
//      `getCounters` directly produce byte-identical output. The shard bug is invisible at that
//      setting, and the setting is read once at module load (counter-shard.ts), so `vi.stubEnv`
//      cannot change it either.
//   2. Never assert on a SINGLE run. With 16 shards a single run lands on one shard, and a broken
//      reader that happens to look at that shard gets the right answer 1 time in 16.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, rebuildMetrics, withOrg, METRICS_ALL_KEY, readCounter, purgeRun } from '@gnldev/durable';
import type { Journal } from '@gnldev/durable';
import { completeRunOnStore } from '../../durable/src/outcome.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';
import { seedModelStep, seedToolCall } from '../../durable/test/store-seed.js';
import { setInputAt } from '../../durable/test/store/endings/fixture.js';
import { toOtlpMetricsJson, nextEpoch } from '../src/metrics.js';

// ONE copy of durable (see failed-run-export.test.ts): the journals this file makes, the store helpers that seed them
// and the exporter that reads them must share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

/**
 * A completed run with known usage, written through the STORE's own operations (what the engine writes — the counters
 * are the store's `daily_stats`, counted by the run's ending in its own transaction). No `ai` import — see otel.test.ts.
 * `durationMs` moves the run's start (the input's freeze) that far before the store's clock, so the ending measures it.
 */
async function seedRun(journal: Journal, runId: string, opts: { tokens: number; durationMs?: number; agent?: string; costUsd?: string } = { tokens: 10 }) {
  const epoch = await seedModelStep(journal, runId, { content: [] }, {
    end: 'open',
    ...(opts.agent ? { entityName: opts.agent } : {}),
    spend: { inputTokens: Math.ceil(opts.tokens / 2), outputTokens: Math.floor(opts.tokens / 2), ...(opts.costUsd ? { costUsd: opts.costUsd } : {}) },
  });
  await seedToolCall(journal, runId, epoch, 'c0');
  if (opts.durationMs !== undefined) {
    const s = await scopeOf(journal, 'otel-test');
    await setInputAt(s.store, s.at.orgId ?? '', runId, opts.durationMs);
  }
  await completeRunOnStore(journal as never, runId, epoch);
}

/** Metrics are keyed by name in the payload; this is how every assertion below reaches one. */
function metricByName(payload: any, name: string) {
  const metrics = payload?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics ?? [];
  return metrics.find((m: any) => m.name === name);
}
function resourceAttrs(payload: any): Record<string, any> {
  return Object.fromEntries((payload?.resourceMetrics?.[0]?.resource?.attributes ?? []).map((a: any) => [a.key, a.value]));
}

const EPOCH = 1_700_000_000_000;
const T1 = EPOCH + 60_000;
const T2 = EPOCH + 120_000;

describe('toOtlpMetricsJson — counter semantics', () => {
  /**
   * The shard trap, and the reason the fixture uses 32 runs rather than one.
   *
   * A logical counter is spread over `METRICS_SHARDS` physical rows; `getCounters(key)` answers for
   * ONE of them. Reading it directly reports roughly a sixteenth of the traffic — low, but not
   * absurd, which is exactly why nobody would question the dashboard.
   */
  it('sums every shard — a direct getCounters read would report a fraction', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 32; i++) await seedRun(journal, `r${i}`, { tokens: 10 });

    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 });
    expect(metricByName(payload, 'gnl.runs').sum.dataPoints[0].asInt).toBe('32');

    // The same read done wrong, pinned so the difference is visible rather than argued: the store keeps the counter in
    // several physical `daily_stats` rows (one per shard); any ONE of them holds a fraction of 32, never all of it.
    const s = await scopeOf(journal, 'otel-test');
    const e: any = engineOf(s.store);
    const rows: Array<{ runs: number | string }> = (await e.query(
      `SELECT shard, SUM(runs) AS runs FROM ${e.dialect.table('daily_stats')} WHERE org_id = $1 AND agent = '' AND day = '' GROUP BY shard`, [s.at.orgId ?? ''],
    )).rows;
    expect(rows.length, 'the counter must be spread over more than one physical row').toBeGreaterThan(1);
    for (const r of rows) expect(Number(r.runs)).toBeLessThan(32);
    expect(rows.reduce((n, r) => n + Number(r.runs), 0)).toBe(32);
  });

  /**
   * Cumulative, monotonic, and — the part that actually breaks dashboards — a start time that does
   * not move. A collector reading a new `startTimeUnixNano` on the same series treats it as a
   * counter reset and charges the entire accumulated total to one interval: a spike that never
   * happened, every time the process restarts.
   */
  it('is cumulative, and the start time is identical across exports', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 20; i++) await seedRun(journal, `r${i}`, { tokens: 5 });

    const first = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 });
    for (let i = 20; i < 23; i++) await seedRun(journal, `r${i}`, { tokens: 5 });
    const second = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T2 });

    const a = metricByName(first, 'gnl.runs').sum;
    const b = metricByName(second, 'gnl.runs').sum;

    expect(a.aggregationTemporality).toBe(2); // CUMULATIVE — delta would double-count on every round
    expect(a.isMonotonic).toBe(true);
    expect(a.dataPoints[0].asInt).toBe('20');
    expect(b.dataPoints[0].asInt).toBe('23'); // the running total, not the 3 that happened since

    expect(b.dataPoints[0].startTimeUnixNano).toBe(a.dataPoints[0].startTimeUnixNano);
    expect(b.dataPoints[0].timeUnixNano).not.toBe(a.dataPoints[0].timeUnixNano);
  });

  /**
   * uint64 fields are strings in OTLP/JSON (the protobuf JSON mapping), and `otlp.ts` already
   * treats that as a contract. Emitting them as numbers survives every small fixture and silently
   * corrupts token totals past 2^53 — the one place this would ever matter is a real deployment.
   */
  it('encodes integer points as strings, not numbers', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 4; i++) await seedRun(journal, `r${i}`, { tokens: 10 });

    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 });
    for (const name of ['gnl.runs', 'gnl.tokens', 'gnl.model_steps', 'gnl.tool_calls']) {
      const dp = metricByName(payload, name).sum.dataPoints[0];
      expect(typeof dp.asInt, `${name} must carry a string asInt`).toBe('string');
      expect(dp).not.toHaveProperty('asDouble');
    }
  });
});

describe('toOtlpMetricsJson — money', () => {
  /**
   * Cost accumulates as integer micro-USD on purpose (metrics.ts refuses to accumulate a float).
   * The export has to divide exactly once, on the way out.
   *
   * The fixture uses a fractional, non-unit cost deliberately: at exactly 1 USD, micros are
   * 1,000,000 and a loose `toBeCloseTo` cannot tell a correct export from one that forgot to divide.
   */
  it('sends derived USD once, and does not also send raw micros', async () => {
    const journal = new InMemoryJournal();
    // 4 runs whose combined cost is a fraction of a cent, recorded as the step's own spend so the amount
    // is exact rather than whatever a pricing table happens to produce; the store counts it as micro-USD.
    await seedRun(journal, 'r0', { tokens: 10, costUsd: '0.000123' });
    for (let i = 1; i < 4; i++) await seedRun(journal, `r${i}`, { tokens: 10 });
    expect((await readCounter(journal, METRICS_ALL_KEY))?.costUsdMicros).toBe(123);

    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 });
    const usd = metricByName(payload, 'gnl.cost.usd');
    expect(usd.sum.dataPoints[0].asDouble).toBeCloseTo(0.000123, 9);
    expect(usd.unit).toBe('USD');

    // Both would be worse than either: a dashboard summing "everything named cost" adds micros to
    // dollars and reports 123.000123 — two units in one dimension, and no single number is wrong.
    expect(metricByName(payload, 'gnl.cost.usd_micros')).toBeUndefined();

    // The store's counter record carries the integer micros AND the exact USD sum it derived itself; the export divides
    // the integer micros exactly once and never sends the store's derived `costUsd` as a second series.
    const stored = await readCounter(journal, METRICS_ALL_KEY);
    expect(stored?.costUsdMicros).toBe(123);
    expect(stored?.costUsd).toBeCloseTo(0.000123, 9);
    expect(usd.sum.dataPoints[0].asDouble).toBe(stored!.costUsdMicros! / 1_000_000);
  });
});

describe('toOtlpMetricsJson — duration', () => {
  /**
   * The counters hold bucket COUNTS, never individual observations — which is why this is written
   * by hand rather than through the OTel SDK, whose histogram API only accepts recorded values.
   */
  it('builds one histogram from the bucket counts, not five separate counters', async () => {
    const journal = new InMemoryJournal();
    // Ten runs whose durations the store measures (the input's freeze to the ending): 4 under 1s, 3 under 5s,
    // 2 under 15s, 1 under 60s, none over.
    const ages = [100, 200, 300, 400, 2_000, 3_000, 4_000, 8_000, 12_000, 30_000];
    for (const [i, ms] of ages.entries()) await seedRun(journal, `d${i}`, { tokens: 2, durationMs: ms });

    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 });
    const h = metricByName(payload, 'gnl.run.duration');
    expect(h.histogram.aggregationTemporality).toBe(2);
    const dp = h.histogram.dataPoints[0];

    expect(dp.explicitBounds).toEqual([1000, 5000, 15000, 60000]);
    // One more bucket than bounds — the `+Inf` bucket is implicit and must be present.
    expect(dp.bucketCounts).toHaveLength(dp.explicitBounds.length + 1);
    expect(dp.bucketCounts).toEqual(['4', '3', '2', '1', '0']);
    // The three have to agree, or the dashboard's average latency is invented.
    expect(dp.count).toBe('10');
    // The sum is the store's own measured total (each run lasted its start offset plus the real time the test took).
    const stored = await readCounter(journal, METRICS_ALL_KEY);
    expect(dp.sum).toBe(stored?.durMs);
    expect(dp.sum).toBeGreaterThanOrEqual(ages.reduce((a, b) => a + b, 0));
    expect(dp.bucketCounts.reduce((s: number, c: string) => s + Number(c), 0)).toBe(Number(dp.count));

    // The buckets must not ALSO appear as their own counters — that is the shape the raw fields
    // would take if they were mapped mechanically, and it double-reports every run.
    expect(metricByName(payload, 'gnl.durLt1s')).toBeUndefined();
  });
});

describe('toOtlpMetricsJson — scope and cardinality', () => {
  /**
   * Every label multiplies the series a backend has to keep. `runId` is the catastrophic one: it is
   * unbounded, and it is right there in the per-run rows the Studio reads, so mapping "whatever is
   * in the record" would ship it.
   */
  it('carries no unbounded label — a run id must never reach a metric', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 30; i++) await seedRun(journal, `run-${i}`, { tokens: 10, agent: i % 3 === 0 ? 'a' : 'b' });

    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1, orgId: 'acme' });
    const body = JSON.stringify(payload);
    expect(body).not.toMatch(/run-\d/);
    expect(body).not.toMatch(/#\d/); // shard suffixes are physical, never a dimension

    // Org identifies the whole stream, so it belongs on the resource — not on every data point,
    // where it would be repeated per metric and invite per-org series inside one export.
    expect(resourceAttrs(payload)['gnl.org.id']).toEqual({ stringValue: 'acme' });

    for (const m of payload.resourceMetrics[0].scopeMetrics[0].metrics) {
      const points = m.sum?.dataPoints ?? m.histogram?.dataPoints ?? [];
      for (const dp of points) expect(dp.attributes ?? []).toEqual([]);
    }
  });

  it('names the emitting scope so a collector can tell where the series came from', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 3; i++) await seedRun(journal, `r${i}`, { tokens: 1 });
    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1, serviceName: 'checkout' });
    expect(payload.resourceMetrics[0].scopeMetrics[0].scope.name).toBe('@gnldev/otel');
    expect(resourceAttrs(payload)['service.name']).toEqual({ stringValue: 'checkout' });
  });
});

describe('toOtlpMetricsJson — organizations', () => {
  /**
   * Counters live under the journal handle's prefix, so which journal you hand this decides whose
   * numbers you send. Both ways of getting it wrong are silent: the root handle reads a key nobody
   * writes and reports zero, and an engine-level scan over the counter table sums every tenant.
   *
   * `organization.ts` already refuses to bridge `countRunsByStatus` for this exact reason.
   */
  it('reports one organization s counters, not the sum of all of them', async () => {
    const journal = new InMemoryJournal();
    const a = withOrg(journal, 'a') as unknown as Journal;
    const b = withOrg(journal, 'b') as unknown as Journal;
    for (let i = 0; i < 5; i++) await seedRun(a, `ra${i}`, { tokens: 10 });
    for (let i = 0; i < 40; i++) await seedRun(b, `rb${i}`, { tokens: 10 });

    // Every counter read the export makes, captured at the STORE — where the organization is either present or
    // missing. Asserting only the total would be a tripwire and nothing more; checking the scope of each read catches
    // the reachable half: reading the ROOT scope (no organization) from an org handle, which returns zero and looks
    // like a quiet tenant, or the other tenant's scope, which reports its traffic under this name.
    const scoped = withOrg(journal, 'a') as unknown as Journal;
    const asked: unknown[] = [];
    const s = await scopeOf(scoped, 'otel-test');
    const reads = s.store.reads as unknown as { readMetricsCounter: (a: { via: unknown; key: string }) => unknown };
    const real = reads.readMetricsCounter.bind(reads);
    reads.readMetricsCounter = (a) => { asked.push(a.via); return real(a); };

    const payload = await toOtlpMetricsJson(scoped, { startTime: EPOCH, now: T1, orgId: 'a' });
    expect(metricByName(payload, 'gnl.runs').sum.dataPoints[0].asInt).toBe('5'); // not 45

    expect(asked.length).toBeGreaterThan(0);
    for (const k of asked) expect(k, 'a counter read escaped the organization scope').toBe(s.at.via);
    reads.readMetricsCounter = real;

    // The other tenant, read the same way, reports its own 40 — and the root handle reports neither.
    expect(metricByName(await toOtlpMetricsJson(b, { startTime: EPOCH, now: T1 }), 'gnl.runs').sum.dataPoints[0].asInt).toBe('40');
    expect(metricByName(await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 }), 'gnl.runs').sum.dataPoints[0].asInt).toBe('0');
  });

  /**
   * The label comes from the handle, so there is nothing left to keep in sync.
   *
   * The numbers are decided by which journal you pass and the label is what the dashboard believes.
   * As two separate inputs they could disagree, and the result would be one tenant's traffic drawn
   * under another tenant's name — a wrong answer no consumer could detect, because both halves are
   * internally consistent.
   */
  it('takes the organization from the journal itself, not from a second argument', async () => {
    const journal = new InMemoryJournal();
    const acme = withOrg(journal, 'acme') as unknown as Journal;
    for (let i = 0; i < 6; i++) await seedRun(acme, `r${i}`, { tokens: 10 });

    const payload = await toOtlpMetricsJson(acme, { startTime: EPOCH, now: T1 }); // no orgId given
    expect(resourceAttrs(payload)['gnl.org.id']).toEqual({ stringValue: 'acme' });
  });

  it('refuses a label that contradicts the journal it was handed', async () => {
    const journal = new InMemoryJournal();
    const acme = withOrg(journal, 'acme') as unknown as Journal;
    for (let i = 0; i < 3; i++) await seedRun(acme, `r${i}`, { tokens: 10 });

    await expect(toOtlpMetricsJson(acme, { startTime: EPOCH, now: T1, orgId: 'globex' }))
      .rejects.toThrow(/scoped to organization 'acme'.*'globex'/s);
  });
});

describe('toOtlpMetricsJson — empty and reset', () => {
  /**
   * A journal with no runs must still produce a zero, not nothing. "No data" and "0 runs" look the
   * same on a graph and mean opposite things: a rate() over a series that starts at its first
   * non-zero value reads that first value as a jump, and an alert on absence can never be written.
   */
  it('reports zero rather than silence when nothing has run yet', async () => {
    const journal = new InMemoryJournal();
    const payload = await toOtlpMetricsJson(journal, { startTime: EPOCH, now: T1 });
    expect(metricByName(payload, 'gnl.runs').sum.dataPoints[0].asInt).toBe('0');
  });

  /**
   * The mirror of the stability rule, and the reason it is a separate function.
   *
   * `toOtlpMetricsJson` is a pure transform: it is told the start time, it does not decide one.
   * Deciding requires memory of the previous export, which belongs to whoever is running the loop —
   * so the rule lives in `nextEpoch`, where it can be tested without a journal at all.
   *
   * The rule has two halves and they pull in opposite directions. A total that grew, or held, must
   * keep the same start time: renewing it tells the collector the counter reset and it charges the
   * whole accumulated value to one interval. A total that FELL really is a reset — `rebuildMetrics`
   * recomputes from the journal and the number can legitimately drop after a purge — and there the
   * start time has to move, or the collector sees a monotonic series go backwards and invents a
   * rate out of the wraparound.
   */
  it('keeps the epoch while the total grows, and moves it when the total falls', () => {
    const first = nextEpoch(undefined, 10, EPOCH);
    expect(first.startTime).toBe(EPOCH);

    const grew = nextEpoch(first, 23, T1);
    expect(grew.startTime).toBe(EPOCH); // unchanged — this is the common case and the dangerous one
    const held = nextEpoch(grew, 23, T2);
    expect(held.startTime).toBe(EPOCH);

    const fell = nextEpoch(held, 5, T2);
    expect(fell.startTime).toBe(T2); // a rebuild happened; the series starts again here
    expect(nextEpoch(fell, 6, T2 + 1_000).startTime).toBe(T2); // and then holds again
  });

  /** The same rule, driven by a real rebuild rather than by hand-picked numbers. */
  it('a rebuild that lowers the total is a reset', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 10; i++) await seedRun(journal, `r${i}`, { tokens: 10 });

    let epoch = nextEpoch(undefined, Number((await readCounter(journal, METRICS_ALL_KEY))?.runs ?? 0), EPOCH);
    const before = await toOtlpMetricsJson(journal, { startTime: epoch.startTime, now: T1 });
    expect(metricByName(before, 'gnl.runs').sum.dataPoints[0].asInt).toBe('10');

    // Half the runs are purged, then the counters are rebuilt from what is left.
    for (let i = 0; i < 5; i++) await purgeRun(journal, `r${i}`);
    await rebuildMetrics(journal);

    epoch = nextEpoch(epoch, Number((await readCounter(journal, METRICS_ALL_KEY))?.runs ?? 0), T2);
    const after = await toOtlpMetricsJson(journal, { startTime: epoch.startTime, now: T2 });
    const dp = metricByName(after, 'gnl.runs').sum.dataPoints[0];
    expect(Number(dp.asInt)).toBeLessThan(10);
    expect(dp.startTimeUnixNano).not.toBe(metricByName(before, 'gnl.runs').sum.dataPoints[0].startTimeUnixNano);
  });
});

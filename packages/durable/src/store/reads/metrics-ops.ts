// The read side's metrics records (plan A14b; design §9g.4 (2)): today's counter records (`__metrics__:all`,
// `__metrics__:d:<day>`, `__metrics__:agent:<a>:d:<day>`) rebuilt from the metrics domain's own readers
// (`store.metrics.readDailyStats`, `readDailyScores`, shards summed there), field by field as today's `getCounters`
// returns them. They are an organization's figures: refused through a person's port (as `readUsage`). Studio's
// `GET /metrics`, `GET /organizations` (`days: 0`) and the OTLP export read `all` of `readMetricsSummary`.
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import type { DailyScoresRow, DailyStatsRow } from '../metrics/types.js';
import type { Store } from '../port.js';
import { describeRestriction, hasPerson, readScope } from '../restriction.js';
import { orgView, rootView } from '../views.js';
import { moneyToNano, type Money } from '../values.js';
import type { ReadScopeHelpers } from './records-ops.js';
import type { Scoped } from './types.js';

/** A counter record as today's `getCounters` returns it (each field a number). */
export type MetricsFields = Record<string, number>;
export interface MetricsSummary {
  /** The all-time record; undefined when no row of the key exists. */
  readonly all: MetricsFields | undefined;
  /** The last `days` UTC days, OLDEST FIRST; `fields` undefined for a day with no row. */
  readonly byDay: Array<{ readonly day: string; readonly fields: MetricsFields | undefined }>;
}
export interface MetricsReadsOps {
  /** `readMetricsSummary(journal, { days? })` (§9g.4 (2)): `days` default 14, clamped 0..90; the day list from the process clock, as today. */
  readMetricsSummary(i: Scoped & { readonly days?: number }): Promise<MetricsSummary>;
  /**
   * `readCounter(journal, key)` of ANY counter key, as today: a METRICS key (§9g.4 (2) THE KEYS) from the metrics
   * domain's rows (refused through a person's port); any other key is a developer's counter, read as the system
   * domain's `getCounters` reads it (its person rule included).
   */
  readMetricsCounter(i: Scoped & { readonly key: string }): Promise<MetricsFields | undefined>;
}

const BUCKETS = [['durLt1s', 'durLt1s'], ['durLt5s', 'durLt5s'], ['durLt15s', 'durLt15s'], ['durLt60s', 'durLt60s'], ['durGte60s', 'durGte60s']] as const;
const SCORE_BUCKETS = ['lt25', 'lt50', 'lt75', 'gte75'] as const;

/** The record of one key from its rows: the run fields whenever a stats row exists (0 included), a bucket only when hit; the scores by row. */
export function metricsRecord(stats: DailyStatsRow | undefined, scores: readonly DailyScoresRow[]): MetricsFields | undefined {
  if (!stats && !scores.length) return undefined;
  const out: MetricsFields = {};
  if (stats) {
    const nano = moneyToNano(stats.costUsd as Money);
    // `costUsdMicros` = ROUND(SUM(cost_usd) × 1,000,000), half up (no spend is negative); `costUsd` the exact sum.
    out.runs = stats.runs;
    out.costUsdMicros = Number((nano + 500n) / 1000n);
    out.costUsd = Number(stats.costUsd);
    out.tokens = stats.totalTokens;
    out.modelSteps = stats.modelSteps;
    out.toolCalls = stats.toolCalls;
    out.durMs = stats.durMs;
    for (const [field, col] of BUCKETS) if (stats[col] !== 0) out[field] = stats[col];
  }
  for (const s of scores) {
    const p = `score:${s.scoreName}:`;
    out[`${p}sumMilli`] = s.sumMilli;
    out[`${p}count`] = s.count;
    for (const b of SCORE_BUCKETS) if (s[b] !== 0) out[`${p}${b}`] = s[b];
    if (s.count > 0) out[`${p}avg`] = s.sumMilli / 1000 / s.count;
  }
  return out;
}

/** The UTC day (`YYYY-MM-DD`) of epoch ms (today's `dayKeyFor`). */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A metrics key's row key (THE KEYS): `all` → ('', ''), `d:<day>` → ('', day), `agent:<a>:d:<day>` → (a, day). */
export function metricsKeyOf(key: string): { readonly agent: string; readonly day: string } | undefined {
  if (!key.startsWith('__metrics__:')) return undefined;
  const rest = key.slice('__metrics__:'.length);
  if (rest === 'all') return { agent: '', day: '' };
  let m = /^d:(\d{4}-\d{2}-\d{2})$/.exec(rest);
  if (m) return { agent: '', day: m[1]! };
  m = /^agent:(.+):d:(\d{4}-\d{2}-\d{2})$/.exec(rest);
  return m ? { agent: m[1]!, day: m[2]! } : undefined;
}

export function metricsReadsOps(store: () => Store, h: Pick<ReadScopeHelpers, 'portOf' | 'viewOf'>): MetricsReadsOps {
  /** The organization of a metrics read; refused through a person's port. */
  const orgOf = (i: Scoped, where: string): string | 'nothing' => {
    const r = h.portOf(i.via, where).restriction;
    if (hasPerson(r)) throw new StoreViewRefusedError(where, describeRestriction(r), 'an organization\'s metrics are not an end user\'s; nothing was read.');
    const v = h.viewOf(i, where);
    return v === 'nothing' ? 'nothing' : v.orgId;
  };
  const record = async (orgId: string, agent: string, day: string): Promise<MetricsFields | undefined> => {
    const [stats, scores] = await Promise.all([
      store().metrics.readDailyStats({ orgId, agent, day }),
      store().metrics.readDailyScores({ orgId, agent, day }),
    ]);
    return metricsRecord(stats.find((x) => x.agent === agent && x.day === day), scores.filter((x) => x.agent === agent && x.day === day));
  };
  return {
    async readMetricsSummary(i) {
      if (i.days !== undefined && !Number.isFinite(i.days)) throw new StoreValueError('days', `must be a number, got ${i.days}`);
      const days = Math.max(0, Math.min(90, i.days ?? 14));
      const orgId = orgOf(i, 'readMetricsSummary');
      const nowMs = Date.now();
      const list = Array.from({ length: Math.trunc(days) }, (_, n) => dayOf(nowMs - (Math.trunc(days) - 1 - n) * 86_400_000));
      if (orgId === 'nothing') return { all: undefined, byDay: list.map((day) => ({ day, fields: undefined })) };
      const [all, ...each] = await Promise.all([record(orgId, '', ''), ...list.map((d) => record(orgId, '', d))]);
      return { all, byDay: list.map((day, n) => ({ day, fields: each[n] })) };
    },
    async readMetricsCounter(i) {
      if (typeof i.key !== 'string') throw new StoreValueError('key', `must be a string, got ${typeof i.key}`);
      const k = metricsKeyOf(i.key);
      if (!k) {
        // A developer's counter: the system domain's read, on the port of the call (the raw store: the named organization's).
        const v = h.viewOf(i, 'readMetricsCounter');
        if (v === 'nothing') return undefined;
        const unbound = readScope(h.portOf(i.via, 'readMetricsCounter').restriction).org.kind === 'any';
        const via = unbound ? (v.orgId === '' ? rootView(store()) : orgView(store(), v.orgId)) : i.via;
        return store().system.getCounters({ via, key: i.key });
      }
      const orgId = orgOf(i, 'readMetricsCounter');
      return orgId === 'nothing' ? undefined : record(orgId, k.agent, k.day);
    },
  };
}

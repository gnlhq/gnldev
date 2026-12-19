// P1.6 materialized metrics layer — Studio's `/metrics` and `/metrics/runs`
// used to re-read EVERY run's full journal on EVERY request (getRunCost does a `readRun` per run) —
// O(runs × entries) per page view, which collapses at a few thousand runs. The counters live on the store
// (B5-S2): every run's ending counts itself into `daily_stats` (and `org_usage`) in its ending transaction,
// a run's scores are counted once into `daily_scores`, and a run's metrics row is its own `runs` row. This
// file is the read side over them, plus the score count and the store's repairs. The `__metrics__` journal
// keys below name the counters only (`readCounter`); nothing writes them on the journal any more.
import type { Journal, RunStatus } from './journal.js';
import { scopeOf } from './store-scope.js';
import { refuseUnknownNames } from '@gnldev/options';
import { METRICS_SUMMARY_NAMES } from './option-names.js';

/**
 * P1.6b: money is accumulated as INTEGER micro-USD (`costUsdMicros = round(usd × 1e6)`) — float
 * counters (SQLite REAL / PG DOUBLE) drift over millions of increments; integers
 * don't. `readMetricsSummary` derives a `costUsd` float back out for consumers (and still folds in a
 * legacy `costUsd` float field if counters predate this switch, so no rebuild is forced).
 */
const USD_MICROS = 1_000_000;

// ── Key schema ──────────────────────────────────────────────────────────
// The counter keys (`__metrics__:*`) name a store row for `readCounter`: `all`, `d:<day>`, `agent:<a>:d:<day>`.
// `__metrics__run:`, `__metrics__done:` and `__metrics__scores:` are 0.18's per-run journal rows; nothing writes
// them now and they are not exported. A run's purge still deletes what a 0.18 store left of them (model.ts): the
// upgrade deletes only the ones it carried (a moved run's claims, and its run row only beside a `done` claim), so a
// run row with no claim, or the rows of a run it did not move, stay in the journal.

/** All-time totals. */
export const METRICS_ALL_KEY = '__metrics__:all';
/** Prefix covering every counter key (`all` + every `d:*` + every `agent:*:d:*`). */
export const METRICS_COUNTERS_PRE = '__metrics__:';
/** 0.18's per-run row prefix (`__metrics__run:<runId>`; no longer written). */
const METRICS_RUN_PRE = '__metrics__run:';

/** Per-UTC-day totals key: `__metrics__:d:<YYYY-MM-DD>`. */
export function metricsDayKey(day: string): string {
  return `${METRICS_COUNTERS_PRE}d:${day}`;
}

/**
 * Per-agent per-day totals key: `__metrics__:agent:<agentName>:d:<YYYY-MM-DD>`. `agentName` is
 * sanitized (':' → '_') so it can never fabricate a fake key boundary and stays trivially parseable —
 * same defensive posture as `assertNoColonInToolName` in journal.ts, but sanitize-not-throw (an agent
 * name is caller-supplied display text, not a protocol identifier — throwing here would turn a cosmetic
 * name choice into a run-breaking error on the best-effort metrics path).
 */
export function metricsAgentDayKey(agentName: string, day: string): string {
  const safe = agentName.replace(/:/g, '_');
  return `${METRICS_COUNTERS_PRE}agent:${safe}:d:${day}`;
}

/**
 * Reads ONE logical counter (`METRICS_ALL_KEY`, `metricsDayKey`, `metricsAgentDayKey`) from the store's metrics rows
 * (`daily_stats`, `daily_scores`, shards summed by the store), field by field as a counter record; any other key is a
 * developer's counter, read as `getCounters` reads it. Undefined when no row of the key exists.
 */
export async function readCounter(journal: Journal, key: string): Promise<Record<string, number> | undefined> {
  const s = await scopeOf(journal, 'readCounter');
  return s.store.reads.readMetricsCounter({ ...s.at, key });
}

/** 0.18's per-run row key `__metrics__run:<runId>` (no longer written; a leftover is deleted with its run). @internal */
export function metricsRunKey(runId: string): string {
  return `${METRICS_RUN_PRE}${runId}`;
}


/** 0.18's score claim marker prefix (no longer written; a run's score count is its row's `scores_counted` mark). */
const METRICS_SCORES_DONE_PRE = '__metrics__scores:';

/** 0.18's score claim marker key `__metrics__scores:<runId>` (no longer written; a leftover is deleted with its run). @internal */
export function metricsScoresDoneKey(runId: string): string {
  return `${METRICS_SCORES_DONE_PRE}${runId}`;
}

/** UTC day bucket (`YYYY-MM-DD`) for a given epoch-ms timestamp. */
function dayKeyFor(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * P2-skor: score is accumulated as INTEGER milli-score (`round(score * 1000)`) — same float-drift
 * rationale as `costUsdMicros` above (see USD_MICROS). `readMetricsSummary` derives the float `avg`
 * back out per scorer.
 */
const SCORE_MILLI = 1_000;

/** Sanitizes a scorer name the same way `metricsAgentDayKey` sanitizes agent names (':' → '_') — a
 *  scorer name is caller-supplied display text (ScorerLike.name), not a protocol identifier, and must
 *  never fabricate a fake `score:<name>:<field>` key-schema boundary. */
function sanitizeScorerName(name: string): string {
  return name.replace(/:/g, '_');
}

/**
 * One run's metrics row (Studio's `GET /metrics/runs`), read from the run's own row on the store: its live status,
 * its counts, its cost and tokens, its start (the input's freeze) and its duration up to its ending. Written by the
 * run's admission, steps and ending; nothing is recorded for it separately.
 */
export interface MetricsRunRow {
  runId: string;
  status: RunStatus;
  workKey?: string;
  modelSteps: number;
  toolCalls: number;
  startTs: number | null;
  durationMs: number | null;
  costUsd: number;
  totalTokens: number;
}

/** Every run of the journal's scope with its metrics row, in `(created_at, run_id)` order: one store read, no run scanned. */
export async function listRunMetrics(journal: Journal): Promise<MetricsRunRow[]> {
  const s = await scopeOf(journal, 'listRunMetrics');
  return (await s.store.reads.listMetricsRuns({ ...s.at })).map((m) => ({
    runId: m.runId, status: m.status as RunStatus, ...(m.workKey !== undefined ? { workKey: m.workKey } : {}),
    modelSteps: m.modelSteps, toolCalls: m.toolCalls, startTs: m.startTs, durationMs: m.durationMs,
    costUsd: Number(m.costUsd), totalTokens: m.totalTokens,
  }));
}

/**
 * Counts ONE completed run's scorer output into the store's `daily_scores` (the run's day, its agent and all time),
 * once per run: the first call counts and answers true, every later one answers false. Called from registry.ts's
 * scorers block after scoring completes. Per scorer: `sumMilli` (integer `round(score * 1000)`), `count`, and one
 * of the `lt25` / `lt50` / `lt75` / `gte75` buckets; `readMetricsSummary` derives `score:<name>:avg`.
 *
 * SAMPLING BIAS (AgentConfig.scorerSampling): only a sampled-in run is counted, so `score:<name>:avg` is the
 * sampled subset's average and `score:<name>:count` its denominator. A result that is not a finite number (nor
 * `{ score: number }`) is skipped for that scorer only.
 *
 * REPAIR: `backfillMetrics` and `rebuildMetrics` count the scores again from the run's score memos.
 */
export async function recordRunScores(
  journal: Journal,
  runId: string,
  _agentName: string | undefined,
  scores: Record<string, number | { score: number }>,
): Promise<boolean> {
  // "count a run's scores" on the store (B5-S2): ONE transaction, first claim wins (the run's `scores_counted` mark), the
  // `daily_scores` rows of the run's day, its agent (`entity_name`) and all time. Once per run, however often it is asked.
  const s = await scopeOf(journal, 'recordRunScores');
  return (await s.store.metrics.countRunScores({ ...s.at, runId, scores })) === 'counted';
}

/**
 * Catch-up of the store's metrics: every run's ending counts itself, so what is left to restore is the scores of a
 * completed run whose count is missing, from its score memos (`proc:eval:<name>` rows). Self-deduplicating.
 */
export async function backfillMetrics(journal: Journal): Promise<{ recorded: number; skipped: number; scoresRestored: number }> {
  const s = await scopeOf(journal, 'backfillMetrics');
  return s.store.metrics.backfillMetrics({ ...s.at });
}

/**
 * Deterministic repair of the store's metrics: the organization's `daily_stats` recounted from its runs, its scores
 * reset and counted again from their memo rows. Rerun after a kill, it converges to the same rows.
 */
export async function rebuildMetrics(journal: Journal): Promise<{ recorded: number; skipped: number; scoresRestored: number }> {
  const s = await scopeOf(journal, 'rebuildMetrics');
  return s.store.metrics.rebuildMetrics({ ...s.at });
}

/** One day's (or all-time's) materialized counter fields, as read back via `getCounters` (undefined = no data yet for that bucket). */
export interface MetricsDayEntry {
  day: string;
  fields: Record<string, number> | undefined;
}

/**
 * Reads the materialized summary: all-time totals + the last `opts.days` (default 14, clamped 1..90)
 * UTC day buckets, oldest first. Pure `getCounters` point-reads (`all` + N explicit day keys) — NO
 * `listKeys` scan needed, so this is O(1 + days) regardless of run-history size. Returns `all: undefined`
 * (and an empty `byDay`) if the journal doesn't implement `getCounters` at all — the caller (Studio) uses
 * that to fall back to the legacy full-scan story (`source: 'scan'`).
 */
export async function readMetricsSummary(
  journal: Journal,
  opts: { days?: number } = {},
): Promise<{ all: Record<string, number> | undefined; byDay: MetricsDayEntry[] }> {
  refuseUnknownNames('readMetricsSummary', opts, METRICS_SUMMARY_NAMES);
  /**
   * `days: 0` asks for the `all` bucket and nothing else — for a caller that wants the running
   * totals and never looks at the daily series.
   *
   * The cost is the reason it exists. Every bucket is `1 + METRICS_SHARDS` point reads (17 at the
   * default), so the standard 14-day summary is 255 of them. The organization list wanted `tokens`
   * and `costUsd` from `all` and threw the other 238 away — per organization, on every page load:
   * 50 organizations came to 12,750 reads to use 850 of them.
   *
   * The floor used to be 1, which quietly rounded a request for "no days" up to one day. Zero is a
   * meaningful answer here and 0 reads is a meaningful cost.
   */
  const days = Math.max(0, Math.min(90, opts.days ?? 14));
  // The store's materialized counters (B5-S2): the organization's `daily_stats` and `daily_scores` rows (`agent = ''`),
  // shards summed by the store; `day = ''` is all time. Two reads, whatever the history's size.
  const st = await scopeOf(journal, 'readMetricsSummary');
  const [stats, scores] = await Promise.all([
    st.store.metrics.readDailyStats({ ...st.at, agent: '' }),
    st.store.metrics.readDailyScores({ ...st.at, agent: '' }),
  ]);
  const fieldsOf = (day: string): Record<string, number> | undefined => {
    const r = stats.find((x) => x.day === day);
    const sc = scores.filter((x) => x.day === day);
    if (!r && sc.length === 0) return undefined;
    const out: Record<string, number> = {};
    if (r) {
      const cost = Number(r.costUsd);
      Object.assign(out, {
        runs: r.runs, completed: r.completed, failed: r.failed, canceled: r.canceled,
        inputTokens: r.inputTokens, outputTokens: r.outputTokens, tokens: r.totalTokens,
        costUsdMicros: Math.round(cost * USD_MICROS), costUsd: cost,
        modelSteps: r.modelSteps, toolCalls: r.toolCalls, durMs: r.durMs,
        durLt1s: r.durLt1s, durLt5s: r.durLt5s, durLt15s: r.durLt15s, durLt60s: r.durLt60s, durGte60s: r.durGte60s,
      });
    }
    for (const x of sc) {
      const name = sanitizeScorerName(x.scoreName);
      Object.assign(out, {
        [`score:${name}:sumMilli`]: x.sumMilli, [`score:${name}:count`]: x.count,
        [`score:${name}:lt25`]: x.lt25, [`score:${name}:lt50`]: x.lt50, [`score:${name}:lt75`]: x.lt75, [`score:${name}:gte75`]: x.gte75,
      });
    }
    return withDerivedScores(out);
  };
  const all = fieldsOf('');
  const byDay: MetricsDayEntry[] = [];
  const nowMs = Date.now();
  const msPerDay = 24 * 60 * 60 * 1000;
  for (let i = days - 1; i >= 0; i--) {
    const day = dayKeyFor(nowMs - i * msPerDay);
    byDay.push({ day, fields: fieldsOf(day) });
  }
  return { all, byDay };
}

/** Matches a `score:<name>:sumMilli` field key — `<name>` (group 1) drives the `score:<name>:avg` lookup below. */
const SCORE_SUM_FIELD_RE = /^score:(.+):sumMilli$/;

/**
 * P2-skor: expose `score:<name>:avg` (float) DERIVED from the integer `score:<name>:sumMilli` /
 * `score:<name>:count` counter pair, for every scorer name present in the fields — same
 * derive-on-read posture as `costUsd`. A scorer with `count === 0` (should not
 * happen — `recordRunScores` never writes a `sumMilli` field without also incrementing `count`) is
 * skipped rather than dividing by zero.
 */
function withDerivedScores(fields: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!fields) return undefined;
  const out = { ...fields };
  for (const key of Object.keys(fields)) {
    const m = SCORE_SUM_FIELD_RE.exec(key);
    if (!m) continue;
    const name = m[1];
    const count = fields[`score:${name}:count`] ?? 0;
    if (count > 0) out[`score:${name}:avg`] = fields[key] / SCORE_MILLI / count;
  }
  return out;
}

// The metrics domain's rules, once for every store (plan A5, THE METRICS AT EVERY ENDING; design §8b "`daily_stats`
// at an ending", THE ONCE-ONLY RULE AND THE OUTCOME MOVE, WHICH ROWS, AND THE LOCK ORDER; §6). Pure functions: the
// rows an ending writes and what each row gets, from the run's row as its ending read it under its lock.
//
// Today's helpers (`metrics.ts` `dayKeyFor`, `durationBucketField`, `scoreBucketField`, `sanitizeScorerName`,
// `extractNumericScore`) are module-private there; their rules are restated here, unchanged.
import { shardSuffix } from '../../counter-shard.js';
import { moneyToNano, nanoToMoney, type Money } from '../values.js';

/** `daily_stats` and `daily_scores` have 16 shards (§6); the shard is FNV-1a over the run id (`counter-shard.ts`). */
export const METRIC_SHARDS = 16;
export const metricShard = (runId: string): number => Number(shardSuffix(runId, METRIC_SHARDS).slice(1));

/** A UTC day `YYYY-MM-DD` of a time in milliseconds (today `dayKeyFor`, `metrics.ts:102-104`). */
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** THE KEYS (§9g.4 (2)): an agent or scorer name with every `:` replaced by `_` (`metricsAgentDayKey`, `sanitizeScorerName`). */
export const agentKey = (name: string): string => name.replace(/:/g, '_');

export type DurationBucket = 'dur_lt1s' | 'dur_lt5s' | 'dur_lt15s' | 'dur_lt60s' | 'dur_gte60s';
/** Exactly one bucket per counted run (`durationBucketField`, `metrics.ts:107-113`). */
export function durationBucket(ms: number): DurationBucket {
  if (ms < 1_000) return 'dur_lt1s';
  if (ms < 5_000) return 'dur_lt5s';
  if (ms < 15_000) return 'dur_lt15s';
  if (ms < 60_000) return 'dur_lt60s';
  return 'dur_gte60s';
}
export const DURATION_BUCKETS: readonly DurationBucket[] = ['dur_lt1s', 'dur_lt5s', 'dur_lt15s', 'dur_lt60s', 'dur_gte60s'];

/** THE DURATION (PL115a): `ended_at − run_details.input_at`, never below 0; no `input_at` → 0 (the first bucket). */
export const durationOf = (endedAtMs: number, inputAtMs: number | null): number => (inputAtMs === null ? 0 : Math.max(0, endedAtMs - inputAtMs));

export type CountedOutcome = 'completed' | 'failed' | 'canceled';

/** The run's row as an ending read it (FOR UPDATE), the counters and what was counted of them. */
export interface CountRow {
  readonly kind: string | null;
  readonly entityName: string | null;
  readonly endedAtMs: number;
  readonly inputAtMs: number | null;
  readonly counters: Counters;
  readonly counted: Counters;
  readonly countedOnce: boolean;
  readonly countedOutcome: CountedOutcome | null;
  readonly countedDay: string | null;
  readonly countedAgent: string | null;
}
export interface Counters {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: Money;
  readonly modelSteps: number;
  readonly toolCalls: number;
}

/** The changes one upsert writes on one `daily_stats` row (every column a number to add; money as nanos). */
export interface StatsDelta {
  runs: number; completed: number; failed: number; canceled: number; input_tokens: number; output_tokens: number; total_tokens: number; cost_nano: bigint;
  tool_calls: number; model_steps: number; dur_ms: number; dur_lt1s: number; dur_lt5s: number; dur_lt15s: number; dur_lt60s: number; dur_gte60s: number;
}
const zeroDelta = (): StatsDelta => ({
  runs: 0, completed: 0, failed: 0, canceled: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_nano: 0n, tool_calls: 0, model_steps: 0, dur_ms: 0,
  dur_lt1s: 0, dur_lt5s: 0, dur_lt15s: 0, dur_lt60s: 0, dur_gte60s: 0,
});
export const STATS_INT_COLS = ['runs', 'completed', 'failed', 'canceled', 'input_tokens', 'output_tokens', 'total_tokens', 'tool_calls', 'model_steps', 'dur_ms', ...DURATION_BUCKETS] as const;

export interface StatsRow { readonly agent: string; readonly day: string; readonly shard: number; readonly delta: StatsDelta }

/** What an ending writes: the `org_usage` change, the `daily_stats` rows in THE LOCK ORDER, and the run's new marks. */
export interface EndingCount {
  readonly usage: { readonly runs: number; readonly input: number; readonly output: number; readonly total: number; readonly cost: Money };
  readonly stats: readonly StatsRow[];
  readonly marks: { readonly countedOutcome: CountedOutcome | null; readonly countedDay: string | null; readonly countedAgent: string | null };
}

/** The spend and steps since the last count (THE DIFFERENCES); never below 0 (a counter is never below what was counted). */
export function differences(r: Pick<CountRow, 'counters' | 'counted'>) {
  const pos = (a: number, b: number) => Math.max(0, a - b);
  const cost = moneyToNano(r.counters.costUsd) - moneyToNano(r.counted.costUsd);
  return {
    input: pos(r.counters.inputTokens, r.counted.inputTokens), output: pos(r.counters.outputTokens, r.counted.outputTokens), total: pos(r.counters.totalTokens, r.counted.totalTokens),
    cost: cost > 0n ? cost : 0n, steps: pos(r.counters.modelSteps, r.counted.modelSteps), calls: pos(r.counters.toolCalls, r.counted.toolCalls),
  };
}

/**
 * THE ONCE-ONLY RULE AND THE OUTCOME MOVE (§8b, PL111, PL113a, PL115, PL115a; the owner's decision on [9g.4-2]):
 * (1) the counting ending (`counted_outcome` NULL): `runs + 1`, `+1` in this outcome's column, the duration and its
 * bucket, on the three rows of this ending's day; (2) a later ending with another outcome: `−1` in the old column and
 * `+1` in the new on the rows of `counted_day` that hold the run's 1 (the agent row only when `counted_agent` is set);
 * (3) the same outcome: nothing but THE DIFFERENCES, which go at every ending to the rows of THIS ending's day. Only a
 * run with `kind = 'agent'` is in `daily_stats` (THE COUNTED SET); `org_usage` counts every ending, `runs + 1` only
 * while `counted_once` is false (THE TWO GUARDS). Each row once, all its changes in one upsert, the rows in ascending
 * `(agent, day, shard)`: the all-time row first.
 */
export function endingCount(r: CountRow, outcome: CountedOutcome, shard: number, spentAtMs?: number): EndingCount {
  const diff = differences(r);
  const usage = { runs: r.countedOnce ? 0 : 1, input: diff.input, output: diff.output, total: diff.total, cost: nanoToMoney(diff.cost) };
  if (r.kind !== 'agent') return { usage, stats: [], marks: { countedOutcome: r.countedOutcome, countedDay: r.countedDay, countedAgent: r.countedAgent } };
  const today = dayOf(r.endedAtMs);
  const agent = r.entityName === null ? null : agentKey(r.entityName);
  const rows = new Map<string, StatsRow>();
  const row = (a: string, day: string): StatsDelta => {
    const k = `${a}\u0000${day}`;
    let x = rows.get(k);
    if (!x) { x = { agent: a, day, shard, delta: zeroDelta() }; rows.set(k, x); }
    return x.delta;
  };
  const todays = [row('', ''), row('', today), ...(agent !== null ? [row(agent, today)] : [])];
  // THE DAY IT WAS SPENT (MC4): a spend added after the ending (a builder's call on an ended run) lands on the day it
  // was spent, not the ending's; the run, its outcome and its duration stay on the ending's day.
  const spentDay = spentAtMs === undefined ? today : dayOf(spentAtMs);
  const spent = spentDay === today ? todays : [row('', ''), row('', spentDay), ...(agent !== null ? [row(agent, spentDay)] : [])];
  for (const d of spent) {
    d.input_tokens += diff.input; d.output_tokens += diff.output; d.total_tokens += diff.total; d.cost_nano += diff.cost; d.model_steps += diff.steps; d.tool_calls += diff.calls;
  }
  let marks: EndingCount['marks'];
  if (r.countedOutcome === null) {
    const dur = durationOf(r.endedAtMs, r.inputAtMs);
    const bucket = durationBucket(dur);
    for (const d of todays) { d.runs += 1; d[outcome] += 1; d.dur_ms += dur; d[bucket] += 1; }
    marks = { countedOutcome: outcome, countedDay: today, countedAgent: agent };
  } else if (r.countedOutcome !== outcome) {
    const held = [row('', ''), row('', r.countedDay!), ...(r.countedAgent !== null ? [row(r.countedAgent, r.countedDay!)] : [])];
    for (const d of held) { d[r.countedOutcome] -= 1; d[outcome] += 1; }
    marks = { countedOutcome: outcome, countedDay: r.countedDay, countedAgent: r.countedAgent };
  } else marks = { countedOutcome: r.countedOutcome, countedDay: r.countedDay, countedAgent: r.countedAgent };
  // THE LOCK ORDER: ascending `(agent, day, shard)`, byte for byte (`day` is `YYYY-MM-DD`, '' first).
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const stats = [...rows.values()].filter((x) => !isZero(x.delta)).sort((a, b) => cmp(a.agent, b.agent) || cmp(a.day, b.day));
  return { usage, stats, marks };
}

/** A counted run as the rebuild reads it (§9g.4 (2) the rebuild row): its marks, its `counted_*`, its ending and input times. */
export interface RebuildRun {
  readonly runId: string;
  readonly countedOutcome: CountedOutcome;
  readonly countedDay: string;
  readonly countedAgent: string | null;
  readonly counted: Counters;
  readonly endedAtMs: number | null;
  readonly inputAtMs: number | null;
}

/**
 * THE REBUILD'S ROWS (§9g.4 (2) `backfillMetrics`, `rebuildMetrics`): every counted run is one run of `counted_day` in
 * the column of `counted_outcome`, its `counted_*` its tokens, cost, steps and calls, its duration `ended_at − input_at`
 * (never below 0; 0 when `input_at` is NULL) and that bucket when `ended_at` is set, 0 in `dur_lt1s` when it is not; on
 * the all-time row, the organization's row of that day and the agent's (only when `counted_agent` is set); each row by
 * the run's shard. Ascending `(agent, day, shard)`.
 */
export function rebuildRows(runs: readonly RebuildRun[]): StatsRow[] {
  const rows = new Map<string, StatsRow>();
  const row = (agent: string, day: string, shard: number): StatsDelta => {
    const k = `${agent}\u0000${day}\u0000${shard}`;
    let x = rows.get(k);
    if (!x) { x = { agent, day, shard, delta: zeroDelta() }; rows.set(k, x); }
    return x.delta;
  };
  for (const r of runs) {
    const shard = metricShard(r.runId);
    const dur = r.endedAtMs === null ? 0 : durationOf(r.endedAtMs, r.inputAtMs);
    const bucket = r.endedAtMs === null ? 'dur_lt1s' : durationBucket(dur);
    const targets = [row('', '', shard), row('', r.countedDay, shard), ...(r.countedAgent !== null ? [row(r.countedAgent, r.countedDay, shard)] : [])];
    for (const d of targets) {
      d.runs += 1; d[r.countedOutcome] += 1;
      d.input_tokens += r.counted.inputTokens; d.output_tokens += r.counted.outputTokens; d.total_tokens += r.counted.totalTokens;
      d.cost_nano += moneyToNano(r.counted.costUsd); d.model_steps += r.counted.modelSteps; d.tool_calls += r.counted.toolCalls;
      d.dur_ms += dur; d[bucket] += 1;
    }
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...rows.values()].sort((a, b) => cmp(a.agent, b.agent) || cmp(a.day, b.day) || a.shard - b.shard);
}

const isZero = (d: StatsDelta) => d.cost_nano === 0n && STATS_INT_COLS.every((c) => d[c] === 0);

// ── scores (§8 "count a run's scores") ───────────────────────────────────────────────────────────

/** One score's bucket (`scoreBucketField`, `metrics.ts:123-128`). */
export function scoreBucket(score: number): 'lt25' | 'lt50' | 'lt75' | 'gte75' {
  if (score < 0.25) return 'lt25';
  if (score < 0.5) return 'lt50';
  if (score < 0.75) return 'lt75';
  return 'gte75';
}
/** A finite number or `{ score: number }`; anything else is skipped for that name only (`extractNumericScore`). */
export function numericScore(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : raw && typeof raw === 'object' && typeof (raw as { score?: unknown }).score === 'number' ? (raw as { score: number }).score : undefined;
  return n !== undefined && Number.isFinite(n) ? n : undefined;
}
export interface ScoreValues { sum_milli: number; count: number; lt25: number; lt50: number; lt75: number; gte75: number }
/** The values per SANITIZED name, summed (X22: two raw names that sanitize to one add up). Sorted by name. */
export function scoreValues(scores: Record<string, unknown>): Array<[string, ScoreValues]> {
  const out = new Map<string, ScoreValues>();
  for (const [raw, v] of Object.entries(scores)) {
    const n = numericScore(v);
    if (n === undefined) continue;
    const name = agentKey(raw);
    const x = out.get(name) ?? { sum_milli: 0, count: 0, lt25: 0, lt50: 0, lt75: 0, gte75: 0 };
    x.sum_milli += Math.round(n * 1000); x.count += 1; x[scoreBucket(n)] += 1;
    out.set(name, x);
  }
  return [...out.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
export const SCORE_COLS = ['sum_milli', 'count', 'lt25', 'lt50', 'lt75', 'gte75'] as const;

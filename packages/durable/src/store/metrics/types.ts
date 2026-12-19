// The metrics domain's typed inputs and results (plan A5, second slice "A5b"): `org_usage`, `daily_stats`,
// `daily_scores`, and "count a run's scores" (`runs.scores_counted_at`). The counts an ENDING writes are not an
// operation of their own: they are statements of the ending's transaction (sql.ts `countEndingIn`), called by every
// ending (THE ENDING PACKAGE's counter writes, §8).
import type { Scoped } from '../owners/types.js';

export type { Scoped } from '../owners/types.js';

/** `org_usage` (§6): all time, one row per organization. */
export interface OrgUsageRow { readonly runs: number; readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly costUsd: string }

/** One logical `daily_stats` row (its 16 shards summed). `agent = ''` is the organization, `day = ''` all time. */
export interface DailyStatsRow {
  readonly agent: string; readonly day: string;
  readonly runs: number; readonly completed: number; readonly failed: number; readonly canceled: number;
  readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly costUsd: string;
  readonly toolCalls: number; readonly modelSteps: number; readonly durMs: number;
  readonly durLt1s: number; readonly durLt5s: number; readonly durLt15s: number; readonly durLt60s: number; readonly durGte60s: number;
}

/** One logical `daily_scores` row (its shards summed). */
export interface DailyScoresRow { readonly agent: string; readonly day: string; readonly scoreName: string; readonly sumMilli: number; readonly count: number; readonly lt25: number; readonly lt50: number; readonly lt75: number; readonly gte75: number }

/** "count a run's scores" (§8; today `recordRunScores`): the scores of a completed run, by scorer name. */
export interface CountScoresInput extends Scoped {
  readonly runId: string;
  readonly scores: Readonly<Record<string, unknown>>;
}
/** `counted`: this call won the claim; `counted-before`: the claim was there; `no-run`: the run's row is gone (not counted). */
export type CountScoresAnswer = 'counted' | 'counted-before' | 'no-run';

export interface StatsQuery extends Scoped { readonly agent?: string; readonly day?: string }

/** The metrics domain (`store.metrics`). */
/** `backfillMetrics` / `rebuildMetrics` (§9g.4 (2)): today's `{ recorded, skipped, scoresRestored }`. */
export interface MetricsRepair { readonly recorded: number; readonly skipped: number; readonly scoresRestored: number }

export interface MetricsOps {
  /** `backfillMetrics`: the scores of completed runs not yet counted, restored from their memo rows (every ending counts its own run). */
  backfillMetrics(i: Scoped): Promise<MetricsRepair>;
  /** `rebuildMetrics`: the organization's `daily_stats` recounted from its runs, its scores reset and restored from their memo rows. */
  rebuildMetrics(i: Scoped): Promise<MetricsRepair>;
  countRunScores(i: CountScoresInput): Promise<CountScoresAnswer>;
  /**
   * The organization's `org_usage` row; `across: true` (the raw store only) sums every organization's row with the root's
   * (today's root journal reads every organization's usage). Undefined when no row is there.
   */
  readOrgUsage(i: Scoped & { readonly across?: true }): Promise<OrgUsageRow | undefined>;
  /** The organization's `daily_stats` rows, shards summed, by `(agent, day)`; filtered by `agent` and `day` when given. */
  readDailyStats(i: StatsQuery): Promise<DailyStatsRow[]>;
  readDailyScores(i: StatsQuery): Promise<DailyScoresRow[]>;
}

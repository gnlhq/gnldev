// The metrics domain's operations (plan A5b, §2.2 `store/<domain>/ops.ts`): the store-kind dispatch to sql.ts or
// mongo.ts, THE ORGANIZATION FROM THE BOUND PORT, the id gate, and the refusal of a person's port where it writes.
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import { portOfGiven } from '../link.js';
import { describeRestriction, readScope } from '../restriction.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { gateId, moneyToNano, nanoToMoney, type Money } from '../values.js';
import type { CountScoresAnswer, DailyScoresRow, DailyStatsRow, MetricsOps, OrgUsageRow } from './types.js';

export interface MetricsImpl {
  countScores(orgId: string, runId: string, scores: Readonly<Record<string, unknown>>): Promise<CountScoresAnswer>;
  readOrgUsage(orgId: string): Promise<OrgUsageRow | undefined>;
  /** Every organization's row (the root's among them). */
  readEveryOrgUsage(): Promise<OrgUsageRow[]>;
  readStats(orgId: string, agent?: string, day?: string): Promise<DailyStatsRow[]>;
  readScores(orgId: string, agent?: string, day?: string): Promise<DailyScoresRow[]>;
  /** The rebuild of `daily_stats` (one transaction): the organization's rows deleted and recounted from the counted runs. */
  rebuildStats(orgId: string): Promise<{ readonly recounted: number; readonly skipped: number }>;
  /** The scores' reset (one transaction): `daily_scores` deleted, every run's `scores_counted_at` NULL. */
  resetScores(orgId: string): Promise<void>;
  /** The completed runs and the scores their memo rows hold, by run. */
  scoreSources(orgId: string): Promise<{ readonly completed: readonly string[]; readonly scores: ReadonlyMap<string, Record<string, unknown>> }>;
}

const gateKey = (field: string, v: string | undefined) => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new StoreValueError(field, 'must be a text');
  return v === '' ? '' : gateId(field, v);
};

export function metricsOps(store: () => Store, impl: MetricsImpl): MetricsOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  /** THE SCORES' REPAIR: each completed run's scores counted from its memo rows ("count a run's scores", its own transaction each). */
  async function restoreScores(orgId: string): Promise<{ completed: number; restored: number }> {
    const src = await impl.scoreSources(orgId);
    let restored = 0;
    for (const runId of src.completed) {
      const scores = src.scores.get(runId);
      if (scores && Object.keys(scores).length && (await impl.countScores(orgId, runId, scores)) === 'counted') restored++;
    }
    return { completed: src.completed.length, restored };
  }
  return {
    async backfillMetrics(i) {
      // Every ending counts itself (THE ENDING PACKAGE), so no run is left to record: what a backfill still restores is
      // the scores of a completed run whose count marker is not set (today's claim marker missing).
      const { orgId } = at(i, 'backfillMetrics', true);
      const s = await restoreScores(orgId);
      return { recorded: 0, skipped: s.completed, scoresRestored: s.restored };
    },
    async rebuildMetrics(i) {
      // (1) `daily_stats` recounted from the runs (one transaction); (2) the scores reset (one transaction); (3) each
      // completed run's scores counted again from its memo rows. Rerun after a kill, it converges to the same rows.
      const { orgId } = at(i, 'rebuildMetrics', true);
      const stats = await impl.rebuildStats(orgId);
      await impl.resetScores(orgId);
      const s = await restoreScores(orgId);
      return { recorded: stats.recounted, skipped: stats.skipped, scoresRestored: s.restored };
    },
    async countRunScores(i) {
      const { orgId } = at(i, 'countRunScores', true);
      if (typeof i.scores !== 'object' || i.scores === null || Array.isArray(i.scores)) throw new StoreValueError('scores', 'must be the scores by scorer name (an object)');
      return impl.countScores(orgId, gateId('runId', i.runId), i.scores);
    },
    async readOrgUsage(i) {
      if (i.across === true) {
        const port = portOfGiven(i.via ?? store(), 'readOrgUsage');
        if (port.store !== store()) throw new StoreViewRefusedError('readOrgUsage', describeRestriction(port.restriction), 'it is a view of another store.');
        const s = readScope(port.restriction);
        if (s.org.kind !== 'any' || s.persons.length > 0) throw new StoreViewRefusedError('readOrgUsage', describeRestriction(port.restriction), 'a read across organizations is the raw store\'s own; nothing was read.');
        if (i.orgId !== undefined) throw new StoreValueError('orgId', 'is not taken by readOrgUsage across organizations');
        const rows = await impl.readEveryOrgUsage();
        if (rows.length === 0) return undefined;
        let cost = 0n;
        const sum = { runs: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        for (const x of rows) {
          sum.runs += x.runs; sum.inputTokens += x.inputTokens; sum.outputTokens += x.outputTokens; sum.totalTokens += x.totalTokens;
          cost += moneyToNano(x.costUsd as Money);
        }
        return { ...sum, costUsd: nanoToMoney(cost) } satisfies OrgUsageRow;
      }
      const l = at(i, 'readOrgUsage');
      return l.person ? undefined : impl.readOrgUsage(l.orgId);
    },
    async readDailyStats(i) {
      const l = at(i, 'readDailyStats');
      return l.person ? [] : impl.readStats(l.orgId, gateKey('agent', i.agent), gateKey('day', i.day));
    },
    async readDailyScores(i) {
      const l = at(i, 'readDailyScores');
      return l.person ? [] : impl.readScores(l.orgId, gateKey('agent', i.agent), gateKey('day', i.day));
    },
  };
}

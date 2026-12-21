// FROZEN COPIES of what 0.18 wrote and read for the run metrics and the organization usage, as they were before B5-S2 moved
// them onto the store (`recordRunMetrics` / `recordRunScores` / `recordRunUsage` and the journal-counter readers, last in
// commits d7a7d070^ and e8acd093^): the upgrade test writes its 0.18 world with them and compares the upgraded store's answers
// with their readers (the live `readMetricsSummary` / `readCounter` / `getOrgUsage` now read the store). They take the run's
// numbers as arguments instead of deriving them from the run's records (the run's records are not what the upgrade reads).
// Not for use outside this test.
import { METRICS_SHARDS, shardSuffix, sumShards } from '../../../../src/counter-shard.js';

interface J018 {
  get<T = unknown>(key: string): Promise<T | undefined>;
  now(): Promise<number>;
  incrBy(key: string, fields: Record<string, number>): Promise<unknown>;
  getCounters(key: string): Promise<Record<string, number> | undefined>;
  putIfAbsent(key: string, value: unknown): Promise<boolean>;
  applyBatch(batch: { claim: { key: string; value: unknown }; incrs: Array<{ key: string; fields: Record<string, number> }>; puts?: Array<{ key: string; value: unknown }> }): Promise<boolean>;
}

const USD_MICROS = 1_000_000;
const SCORE_MILLI = 1_000;
const ALL = '__metrics__:all';
const dayKey = (day: string) => `__metrics__:d:${day}`;
const agentDayKey = (agent: string, day: string) => `__metrics__:agent:${agent.replace(/:/g, '_')}:d:${day}`;
const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const USAGE_KEY = '__usage__';

const bucket = (ms: number) => ms < 1_000 ? 'durLt1s' : ms < 5_000 ? 'durLt5s' : ms < 15_000 ? 'durLt15s' : ms < 60_000 ? 'durLt60s' : 'durGte60s';
const scoreBucket = (s: number) => s < 0.25 ? 'lt25' : s < 0.5 ? 'lt50' : s < 0.75 ? 'lt75' : 'gte75';

/** 0.18's `recordRunMetrics` for a completed run: the claim `__metrics__done:`, the sharded counters and the run's `__metrics__run:` row, in one batch. */
export async function recordRunMetrics018(journal: J018, runId: string, run: { tokens: number; modelSteps: number; toolCalls: number; agentName?: string; durationMs?: number }): Promise<boolean> {
  if ((await journal.get(`__metrics__done:${runId}`)) !== undefined) return false;
  const durationMs = run.durationMs ?? 0;
  const now = await journal.now();
  const day = dayOf(now);
  const fields: Record<string, number> = {
    runs: 1, costUsdMicros: 0, tokens: run.tokens, modelSteps: run.modelSteps, toolCalls: run.toolCalls, durMs: durationMs, [bucket(durationMs)]: 1,
  };
  const sfx = shardSuffix(runId, METRICS_SHARDS);
  return journal.applyBatch({
    claim: { key: `__metrics__done:${runId}`, value: { at: Date.now() } },
    incrs: [
      { key: ALL + sfx, fields }, { key: dayKey(day) + sfx, fields },
      ...(run.agentName ? [{ key: agentDayKey(run.agentName, day) + sfx, fields }] : []),
    ],
    puts: [{ key: `__metrics__run:${runId}`, value: {
      runId, ...(run.agentName ? { agentName: run.agentName } : {}), status: 'completed', costUsd: 0, totalTokens: run.tokens,
      modelSteps: run.modelSteps, toolCalls: run.toolCalls, startTs: now - durationMs, durationMs, finalizedAt: now,
    } }],
  });
}

/** 0.18's `recordRunScores`: the claim `__metrics__scores:` and the sharded score counters. */
export async function recordRunScores018(journal: J018, runId: string, agentName: string | undefined, scores: Record<string, number | { score: number }>): Promise<boolean> {
  if ((await journal.get(`__metrics__scores:${runId}`)) !== undefined) return false;
  const day = dayOf(await journal.now());
  const fields: Record<string, number> = {};
  for (const [rawName, raw] of Object.entries(scores)) {
    const n = typeof raw === 'number' ? raw : raw.score;
    const name = rawName.replace(/:/g, '_');
    fields[`score:${name}:sumMilli`] = (fields[`score:${name}:sumMilli`] ?? 0) + Math.round(n * SCORE_MILLI);
    fields[`score:${name}:count`] = (fields[`score:${name}:count`] ?? 0) + 1;
    const b = `score:${name}:${scoreBucket(n)}`;
    fields[b] = (fields[b] ?? 0) + 1;
  }
  const sfx = shardSuffix(runId, METRICS_SHARDS);
  return journal.applyBatch({
    claim: { key: `__metrics__scores:${runId}`, value: { at: Date.now() } },
    incrs: [{ key: ALL + sfx, fields }, { key: dayKey(day) + sfx, fields }, ...(agentName ? [{ key: agentDayKey(agentName, day) + sfx, fields }] : [])],
  });
}

/** 0.18's `recordRunUsage` of a completed run: its `usage-counted` claim and the organization's `__usage__` counter. */
export async function recordRunUsage018(journal: J018, runId: string, run: { tokens: number }): Promise<void> {
  if (!(await journal.putIfAbsent(`${runId}:usage-counted`, true))) return;
  await journal.incrBy(USAGE_KEY, { runs: 1, tokens: run.tokens, costUsd: 0 });
}

/** 0.18's `readCounter`: one logical counter, its shards summed. */
export const readCounter018 = (journal: J018, key: string) => sumShards((k) => journal.getCounters(k), key, METRICS_SHARDS);

const derive = (fields: Record<string, number> | undefined): Record<string, number> | undefined => {
  if (!fields) return undefined;
  const withCost = { ...fields, costUsd: (fields.costUsd ?? 0) + (fields.costUsdMicros ?? 0) / USD_MICROS };
  const out = { ...withCost };
  for (const key of Object.keys(withCost)) {
    const m = /^score:(.+):sumMilli$/.exec(key);
    const count = m ? withCost[`score:${m[1]}:count`] ?? 0 : 0;
    if (m && count > 0) out[`score:${m[1]}:avg`] = withCost[key]! / SCORE_MILLI / count;
  }
  return out;
};

/** 0.18's `readMetricsSummary`: all-time and the last `days` UTC days (oldest first), from the journal's counters. */
export async function readMetricsSummary018(journal: J018, opts: { days?: number } = {}) {
  const days = Math.max(0, Math.min(90, opts.days ?? 14));
  const all = derive(await readCounter018(journal, ALL));
  const byDay: Array<{ day: string; fields: Record<string, number> | undefined }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = dayOf(Date.now() - i * 24 * 60 * 60 * 1000);
    byDay.push({ day, fields: derive(await readCounter018(journal, dayKey(day))) });
  }
  return { all, byDay };
}

/** 0.18's `getOrgUsage` answer from the `__usage__` counter (the counted path; no open run holds a cost in this world). */
export async function getOrgUsage018(journal: J018): Promise<{ runs: number; tokens: number; costUsd: number }> {
  const legacy = await journal.get<{ runs?: number; tokens?: number; costUsd?: number }>(USAGE_KEY);
  const ctr = await journal.getCounters(USAGE_KEY);
  const sum = (a?: number, b?: number) => Math.max(0, (a ?? 0) + (b ?? 0));
  return { runs: sum(legacy?.runs, ctr?.runs), tokens: sum(legacy?.tokens, ctr?.tokens), costUsd: sum(legacy?.costUsd, ctr?.costUsd) };
}

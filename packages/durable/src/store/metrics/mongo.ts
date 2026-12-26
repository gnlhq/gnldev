// The metrics domain's MongoDB implementation (plan A5b; the same rules as sql.ts, the same lock record). An add-upsert
// is one `$inc` of EVERY column (the validator requires each on the insert) with `upsert: true`; the run's document is
// already fenced by its ending's FOR UPDATE read, so `countEndingInMongo` reads it plainly in the transaction.
import { literal, mongoLong, mongoMoney, readMongoMoney, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { displayMillis } from '../time.js';
import { moneyToNano, nanoToMoney, payloadOf, type Money } from '../values.js';
import type { KeyRing } from '../keys.js';
import { SCORE_COLS, STATS_INT_COLS, agentKey, dayOf, endingCount, metricShard, rebuildRows, scoreValues, type CountRow, type CountedOutcome, type EndingCount, type RebuildRun } from './rules.js';
import type { MetricsImpl } from './ops.js';
import type { DailyScoresRow, DailyStatsRow } from './types.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
const ms = (v: unknown): number | null => { const t = readMongoTime(v); return t ? displayMillis(t) : null; };
const money = (v: unknown): Money => readMongoMoney(v) ?? ('0.000000000' as Money);

/**
 * THE ENDING'S COUNTS on MongoDB (sql.ts `countEndingIn`): the marks, then `org_usage`, then `daily_stats` in order.
 * `run`: the run's document as this transaction last wrote it, when the caller has it whole.
 */
export async function countEndingInMongo(tx: MongoTx, orgId: string, runId: string, outcome: CountedOutcome, spentAtMs?: number, run?: Doc): Promise<EndingCount | undefined> {
  const r = run ?? (await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, ses(tx))) as Doc | null;
  if (!r) return undefined;
  const x = (await tx.coll('run_details').findOne({ org_id: orgId, run_id: runId }, { ...ses(tx), projection: { input_at: 1 } })) as Doc | null;
  const ended = ms(r.ended_at);
  if (ended === null) throw new TypeError('@gnldev/durable: an ending is counted after its outcome write sets ended_at');
  const n = (v: unknown) => readMongoWhole(v) ?? 0;
  const row: CountRow = {
    kind: r.kind ?? null, entityName: r.entity_name ?? null, endedAtMs: ended, inputAtMs: x ? ms(x.input_at) : null,
    counters: { inputTokens: n(r.input_tokens), outputTokens: n(r.output_tokens), totalTokens: n(r.total_tokens), costUsd: money(r.cost_usd), modelSteps: n(r.model_steps), toolCalls: n(r.tool_calls) },
    counted: { inputTokens: n(r.counted_input_tokens), outputTokens: n(r.counted_output_tokens), totalTokens: n(r.counted_total_tokens), costUsd: money(r.counted_cost_usd), modelSteps: n(r.counted_model_steps), toolCalls: n(r.counted_tool_calls) },
    countedOnce: r.counted_once === true, countedOutcome: r.counted_outcome ?? null, countedDay: r.counted_day ?? null, countedAgent: r.counted_agent ?? null,
  };
  const c = endingCount(row, outcome, metricShard(runId), spentAtMs);
  // The pairing CHECKs of the SQL stores are held here by this statement: the three marks are written together.
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: {
    counted_input_tokens: '$input_tokens', counted_output_tokens: '$output_tokens', counted_total_tokens: '$total_tokens', counted_cost_usd: '$cost_usd',
    counted_model_steps: '$model_steps', counted_tool_calls: '$tool_calls', counted_once: literal(true),
    counted_outcome: literal(c.marks.countedOutcome), counted_day: literal(c.marks.countedDay), counted_agent: literal(c.marks.countedAgent),
  } }], ses(tx));
  const u = c.usage;
  if (u.runs !== 0 || u.input !== 0 || u.output !== 0 || u.total !== 0 || u.cost !== '0.000000000') {
    tx.locks.note('org_usage', [orgId], 'exclusive');
    await tx.coll('org_usage').updateOne({ org_id: orgId }, { $inc: { runs: lng(u.runs), input_tokens: lng(u.input), output_tokens: lng(u.output), total_tokens: lng(u.total), cost_usd: mongoMoney(u.cost) } }, { upsert: true, ...ses(tx) });
  }
  const stats = c.stats.map((s) => {
    tx.locks.note('daily_stats', [orgId, s.agent, s.day, s.shard], 'exclusive');
    const inc: Doc = { cost_usd: mongoMoney(nanoToMoney(s.delta.cost_nano)) };
    for (const k of STATS_INT_COLS) inc[k] = lng(s.delta[k]);
    return { updateOne: { filter: { org_id: orgId, agent: s.agent, day: s.day, shard: lng(s.shard) }, update: { $inc: inc }, upsert: true } };
  });
  if (stats.length) await tx.coll('daily_stats').bulkWrite(stats, { ordered: true, ...ses(tx) });
  return c;
}

export function mongoMetrics(engine: MongoEngine, _keys: KeyRing): MetricsImpl {
  const c = (s: string) => engine.coll(s);
  const match = (orgId: string, agent?: string, day?: string): Doc => ({ org_id: orgId, ...(agent !== undefined ? { agent } : {}), ...(day !== undefined ? { day } : {}) });
  const sumUp = async (table: string, filter: Doc, by: readonly string[], cols: readonly string[]): Promise<Doc[]> => {
    const out = new Map<string, Doc>();
    for (const x of await c(table).find(filter).toArray()) {
      const k = by.map((b) => x[b]).join('\u0000');
      const acc = out.get(k) ?? Object.fromEntries([...by.map((b) => [b, x[b]]), ...cols.map((col) => [col, 0]), ['cost_nano', 0n]]);
      for (const col of cols) acc[col] += readMongoWhole(x[col]) ?? 0;
      if (x.cost_usd !== undefined) acc.cost_nano += moneyToNano(money(x.cost_usd));
      out.set(k, acc);
    }
    return [...out.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((e) => e[1]);
  };
  return {
    async countScores(orgId, runId, scores) {
      const pre = (await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { scores_counted_at: 1 } })) as Doc | null;
      if (!pre) return 'no-run';
      if (pre.scores_counted_at !== null && pre.scores_counted_at !== undefined) return 'counted-before';
      const values = scoreValues(scores);
      return engine.transaction(async (q) => {
        q.locks.note('runs', [orgId, runId], 'exclusive');
        const u = await q.coll('runs').updateOne({ org_id: orgId, run_id: runId, $and: [{ scores_counted_at: null }] }, [{ $set: { scores_counted_at: '$$NOW' } }], ses(q));
        if (u.matchedCount !== 1) return (await q.coll('runs').findOne({ org_id: orgId, run_id: runId }, ses(q))) ? 'counted-before' as const : 'no-run' as const;
        const back = (await q.coll('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(q), projection: { scores_counted_at: 1, entity_name: 1 } })) as Doc;
        const day = dayOf(ms(back.scores_counted_at)!);
        const name: string | null = back.entity_name ?? null;
        const shard = metricShard(runId);
        const targets = [['', ''], ['', day], ...(name !== null ? [[agentKey(name), day]] : [])].sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1));
        for (const [agent, dd] of targets) {
          for (const [score, v] of values) {
            q.locks.note('daily_scores', [orgId, agent, dd, shard, score], 'exclusive');
            const inc: Doc = {};
            for (const k of SCORE_COLS) inc[k] = lng(v[k]);
            await q.coll('daily_scores').updateOne({ org_id: orgId, agent, day: dd, shard: lng(shard), score_name: score }, { $inc: inc }, { upsert: true, ...ses(q) });
          }
        }
        return 'counted' as const;
      }, { label: 'metrics.countRunScores' });
    },

    async readOrgUsage(orgId) {
      const x = (await c('org_usage').findOne({ org_id: orgId })) as Doc | null;
      if (!x) return undefined;
      return { runs: readMongoWhole(x.runs)!, inputTokens: readMongoWhole(x.input_tokens)!, outputTokens: readMongoWhole(x.output_tokens)!, totalTokens: readMongoWhole(x.total_tokens)!, costUsd: money(x.cost_usd) };
    },
    async readEveryOrgUsage() {
      return ((await c('org_usage').find({}).toArray()) as Doc[]).map((x) => ({
        runs: readMongoWhole(x.runs)!, inputTokens: readMongoWhole(x.input_tokens)!, outputTokens: readMongoWhole(x.output_tokens)!, totalTokens: readMongoWhole(x.total_tokens)!, costUsd: money(x.cost_usd),
      }));
    },

    async readStats(orgId, agent, day) {
      return (await sumUp('daily_stats', match(orgId, agent, day), ['agent', 'day'], STATS_INT_COLS)).map((x): DailyStatsRow => ({
        agent: x.agent, day: x.day, runs: x.runs, completed: x.completed, failed: x.failed, canceled: x.canceled, inputTokens: x.input_tokens, outputTokens: x.output_tokens,
        totalTokens: x.total_tokens, costUsd: nanoToMoney(x.cost_nano), toolCalls: x.tool_calls, modelSteps: x.model_steps, durMs: x.dur_ms,
        durLt1s: x.dur_lt1s, durLt5s: x.dur_lt5s, durLt15s: x.dur_lt15s, durLt60s: x.dur_lt60s, durGte60s: x.dur_gte60s,
      }));
    },

    async readScores(orgId, agent, day) {
      return (await sumUp('daily_scores', match(orgId, agent, day), ['agent', 'day', 'score_name'], SCORE_COLS)).map((x): DailyScoresRow => ({
        agent: x.agent, day: x.day, scoreName: x.score_name, sumMilli: x.sum_milli, count: x.count, lt25: x.lt25, lt50: x.lt50, lt75: x.lt75, gte75: x.gte75,
      }));
    },
    // ── THE REPAIR PATH (sql.ts) ──
    rebuildStats: (orgId) => engine.transaction(async (q) => {
      q.locks.note('daily_stats', [orgId], 'exclusive');
      await q.coll('daily_stats').deleteMany({ org_id: orgId }, ses(q));
      const xs = (await q.coll('runs').find({ $and: [{ org_id: orgId }, { kind: 'agent' }, { counted_outcome: { $ne: null } }] }, ses(q)).toArray()) as Doc[];
      const details = new Map<string, Doc>();
      if (xs.length) {
        for (const x of (await q.coll('run_details').find({ $and: [{ org_id: orgId }, { run_id: { $in: xs.map((r) => r.run_id) } }] }, { ...ses(q), projection: { run_id: 1, input_at: 1 } }).toArray()) as Doc[]) details.set(x.run_id, x);
      }
      const all = await q.coll('runs').countDocuments({ org_id: orgId }, ses(q));
      const n = (v: unknown) => readMongoWhole(v) ?? 0;
      const runs: RebuildRun[] = xs.map((r) => ({
        runId: r.run_id, countedOutcome: r.counted_outcome as CountedOutcome, countedDay: r.counted_day ?? '', countedAgent: r.counted_agent ?? null,
        counted: { inputTokens: n(r.counted_input_tokens), outputTokens: n(r.counted_output_tokens), totalTokens: n(r.counted_total_tokens), costUsd: money(r.counted_cost_usd), modelSteps: n(r.counted_model_steps), toolCalls: n(r.counted_tool_calls) },
        endedAtMs: ms(r.ended_at), inputAtMs: details.has(r.run_id) ? ms(details.get(r.run_id)!.input_at) : null,
      }));
      for (const s of rebuildRows(runs)) {
        q.locks.note('daily_stats', [orgId, s.agent, s.day, s.shard], 'exclusive');
        const inc: Doc = { cost_usd: mongoMoney(nanoToMoney(s.delta.cost_nano)) };
        for (const k of STATS_INT_COLS) inc[k] = lng(s.delta[k]);
        await q.coll('daily_stats').updateOne({ org_id: orgId, agent: s.agent, day: s.day, shard: lng(s.shard) }, { $inc: inc }, { upsert: true, ...ses(q) });
      }
      return { recounted: runs.length, skipped: all - runs.length };
    }, { label: 'metrics.rebuildStats' }),

    resetScores: (orgId) => engine.transaction(async (q) => {
      q.locks.note('daily_scores', [orgId], 'exclusive');
      await q.coll('daily_scores').deleteMany({ org_id: orgId }, ses(q));
      await q.coll('runs').updateMany({ $and: [{ org_id: orgId }, { scores_counted_at: { $ne: null } }] }, { $set: { scores_counted_at: null } }, ses(q));
    }, { label: 'metrics.resetScores' }),

    async scoreSources(orgId) {
      const runs = (await c('runs').find({ $and: [{ org_id: orgId }, { outcome: 'completed' }] }, { projection: { run_id: 1 } }).sort({ run_id: 1 }).toArray()) as Doc[];
      const evals = (await c('steps').find({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { kind: 'eval' }] }).toArray()) as Doc[];
      const scores = new Map<string, Record<string, unknown>>();
      for (const x of evals) {
        const key = String(x.step_key);
        const raw = x.payload;
        const v = raw === null || raw === undefined ? undefined : (payloadOf(raw) as { v?: unknown } | null)?.v; // a step's payload: the payload codec (PL132)
        if (!key.startsWith('proc:eval:') || v === undefined) continue;
        scores.set(x.owner_id, { ...(scores.get(x.owner_id) ?? {}), [key.slice('proc:eval:'.length)]: v });
      }
      return { completed: runs.map((x) => String(x.run_id)), scores };
    },
  };
}

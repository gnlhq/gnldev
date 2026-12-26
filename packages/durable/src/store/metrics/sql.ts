// The metrics domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: plan
// A5b's `org_usage`, `daily_stats`, `daily_scores` and "count a run's scores".
//
// THE ENDING'S COUNTER WRITES (§8 THE ENDING PACKAGE; P5-9, P5-14): `countEndingIn` is a part of every ending's
// transaction, called after the ending's outcome write (which set `ended_at`) and every lock the ending takes, under
// the run's row `FOR UPDATE`: the run's `counted_*` marks moved up to its counters, then `org_usage`, then the
// `daily_stats` rows in ascending `(agent, day, shard)`. `org_run_counts` and `run_changes` follow, the ending's own.
import type { SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { later } from '../sql-dialect/dialect.js';
import { displayMillis } from '../time.js';
import { payloadOf, nanoToMoney, type Money } from '../values.js';
import type { KeyRing } from '../keys.js';
import { SCORE_COLS, STATS_INT_COLS, dayOf, endingCount, metricShard, agentKey, rebuildRows, scoreValues, type CountRow, type CountedOutcome, type EndingCount, type RebuildRun } from './rules.js';
import type { MetricsImpl } from './ops.js';
import type { DailyScoresRow, DailyStatsRow, OrgUsageRow } from './types.js';

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';

/** An add-upsert: insert the values, or add each to the stored column (MySQL `VALUES()`, else `excluded`). */
function addUpsert(d: SqlDialect, table: string, key: readonly string[], cols: readonly string[], money: readonly string[]): string {
  const all = [...key, ...cols];
  const vals = all.map((c, n) => (money.includes(c) ? d.moneyBind(`$${n + 1}`) : `$${n + 1}`));
  const add = cols.map((c) => (isMysql(d) ? `${d.id(c)} = ${d.id(c)} + VALUES(${d.id(c)})` : `${d.id(c)} = ${d.table(table)}.${d.id(c)} + excluded.${d.id(c)}`)).join(', ');
  const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE ${add}` : `ON CONFLICT (${key.map((c) => d.id(c)).join(', ')}) DO UPDATE SET ${add}`;
  return `INSERT INTO ${d.table(table)} (${all.map((c) => d.id(c)).join(', ')}) VALUES (${vals.join(', ')}) ${tail}`;
}

const STATS_COLS = [...STATS_INT_COLS, 'cost_usd'] as const;

/** The run's row as its ending reads it (already `FOR UPDATE`: a plain read of the locked row), with its `input_at`. */
export async function countRowIn(tx: SqlTx, orgId: string, runId: string): Promise<CountRow | undefined> {
  const d = tx.dialect;
  const r = await tx.query(
    `SELECT r.${d.id('kind')} AS ${d.id('kind')}, r.entity_name, ${d.exactTimeRead('r.ended_at')} AS ended_at, ${d.exactTimeRead('x.input_at')} AS input_at, r.input_tokens, r.output_tokens, r.total_tokens, r.cost_usd, r.model_steps, r.tool_calls, `
    + `r.counted_input_tokens, r.counted_output_tokens, r.counted_total_tokens, r.counted_cost_usd, r.counted_model_steps, r.counted_tool_calls, r.counted_once, r.counted_outcome, r.counted_day, r.counted_agent `
    + `FROM ${d.table('runs')} r LEFT JOIN ${d.table('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id WHERE r.org_id = $1 AND r.run_id = $2`,
    [orgId, runId],
  );
  const x = r.rows[0];
  if (!x) return undefined;
  const ended = d.readTime(x.ended_at);
  const input = d.readTime(x.input_at);
  if (!ended) throw new TypeError('@gnldev/durable: an ending is counted after its outcome write sets ended_at');
  const n = (v: unknown) => d.readInt(v)!;
  return {
    kind: d.readText(x.kind), entityName: d.readText(x.entity_name), endedAtMs: displayMillis(ended), inputAtMs: input ? displayMillis(input) : null,
    counters: { inputTokens: n(x.input_tokens), outputTokens: n(x.output_tokens), totalTokens: n(x.total_tokens), costUsd: d.readMoney(x.cost_usd)!, modelSteps: n(x.model_steps), toolCalls: n(x.tool_calls) },
    counted: { inputTokens: n(x.counted_input_tokens), outputTokens: n(x.counted_output_tokens), totalTokens: n(x.counted_total_tokens), costUsd: d.readMoney(x.counted_cost_usd)!, modelSteps: n(x.counted_model_steps), toolCalls: n(x.counted_tool_calls) },
    countedOnce: d.readBool(x.counted_once)!, countedOutcome: d.readText(x.counted_outcome) as CountedOutcome | null, countedDay: d.readText(x.counted_day), countedAgent: d.readText(x.counted_agent),
  };
}

/**
 * THE ENDING'S COUNTS (§8b "`daily_stats` at an ending", "`org_usage.runs` counts a run once"; §4.1 "end"), inside the
 * ending's transaction after its outcome write: (1) the run's marks (`counted_*` = the counters, `counted_once`,
 * `counted_outcome`, `counted_day`, `counted_agent`) in ONE update of the locked row; (2) `org_usage` by the
 * differences (`runs + 1` only while `counted_once` was false); (3) the `daily_stats` rows of `endingCount`, each one
 * upsert, in ascending `(agent, day, shard)`. Returns what it wrote (the tests read it).
 */
export async function countEndingIn(tx: SqlTx, orgId: string, runId: string, outcome: CountedOutcome, spentAtMs?: number, read?: CountRow): Promise<EndingCount | undefined> {
  const d = tx.dialect;
  const row = read ?? await countRowIn(tx, orgId, runId);
  if (!row) return undefined;
  const c = endingCount(row, outcome, metricShard(runId), spentAtMs);
  await later(tx, tx.query(
    `UPDATE ${d.table('runs')} SET counted_input_tokens = input_tokens, counted_output_tokens = output_tokens, counted_total_tokens = total_tokens, counted_cost_usd = cost_usd, `
    + `counted_model_steps = model_steps, counted_tool_calls = tool_calls, counted_once = ${d.boolParam('$3')}, counted_outcome = $4, counted_day = $5, counted_agent = $6 WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId, d.bindBool(true), c.marks.countedOutcome, c.marks.countedDay, c.marks.countedAgent],
  ), { rows: 1 });
  const u = c.usage;
  if (u.runs !== 0 || u.input !== 0 || u.output !== 0 || u.total !== 0 || u.cost !== '0.000000000') {
    tx.locks.note('org_usage', [orgId], 'exclusive');
    await later(tx, tx.query(addUpsert(d, 'org_usage', ['org_id'], ['runs', 'input_tokens', 'output_tokens', 'total_tokens', 'cost_usd'], ['cost_usd']),
      [orgId, d.bindInt(u.runs), d.bindInt(u.input), d.bindInt(u.output), d.bindInt(u.total), d.bindMoney(u.cost)]), { rows: 'any' }); // an upsert: MySQL counts an updated row as 2
  }
  const sql = addUpsert(d, 'daily_stats', ['org_id', 'agent', 'day', 'shard'], STATS_COLS, ['cost_usd']);
  for (const s of c.stats) {
    tx.locks.note('daily_stats', [orgId, s.agent, s.day, s.shard], 'exclusive');
    await later(tx, tx.query(sql, [orgId, s.agent, s.day, d.bindInt(s.shard), ...STATS_INT_COLS.map((k) => d.bindInt(s.delta[k])), d.bindMoney(nanoToMoney(s.delta.cost_nano))]), { rows: 'any' });
  }
  return c;
}

// ── the domain ────────────────────────────────────────────────────────────────────────────────────

export function sqlMetrics(engine: SqlEngine, _keys: KeyRing): MetricsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const sumOf = (cols: readonly string[]) => cols.map((c) => `SUM(${d.id(c)}) AS ${d.id(c)}`).join(', ');
  const filter = (agent?: string, day?: string) => {
    const where = ['org_id = $1'];
    const params: unknown[] = [];
    if (agent !== undefined) { params.push(agent); where.push(`agent = $${params.length + 1}`); }
    if (day !== undefined) { params.push(day); where.push(`${d.id('day')} = $${params.length + 1}`); }
    return { where: where.join(' AND '), params };
  };
  const int = (v: unknown) => Number(d.readInt(v) ?? 0);
  const sumMoney = (v: unknown): Money => (v === null || v === undefined ? '0.000000000' as Money : d.readMoney(v)!);
  return {
    async countScores(orgId, runId, scores) {
      // (1) A plain read of the claim, before computing anything (`metrics.ts:311`).
      const pre = await engine.query(`SELECT scores_counted_at, entity_name FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      if (!pre.rows[0]) return 'no-run';
      if (pre.rows[0].scores_counted_at !== null && pre.rows[0].scores_counted_at !== undefined) return 'counted-before';
      const values = scoreValues(scores);
      return engine.transaction(async (q) => {
        // (3) THE CLAIM, first wins, the first statement (it takes the run's row lock); no feed row (PL55c).
        q.locks.note('runs', [orgId, runId], 'exclusive');
        const u = await q.query(`UPDATE ${t('runs')} SET scores_counted_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND scores_counted_at IS NULL`, [orgId, runId]);
        if (u.rowCount !== 1) {
          const there = await q.query(`SELECT 1 AS x FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          return there.rows[0] ? 'counted-before' as const : 'no-run' as const;
        }
        const back = await q.query(`SELECT ${d.exactTimeRead('scores_counted_at')} AS at, entity_name FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        const day = dayOf(displayMillis(d.readTime(back.rows[0]!.at)!));
        const name = d.readText(back.rows[0]!.entity_name);
        const shard = metricShard(runId);
        const targets = [['', ''], ['', day], ...(name !== null ? [[agentKey(name), day]] : [])].sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1));
        const sql = addUpsert(d, 'daily_scores', ['org_id', 'agent', 'day', 'shard', 'score_name'], SCORE_COLS, []);
        for (const [agent, dd] of targets) {
          for (const [score, v] of values) {
            q.locks.note('daily_scores', [orgId, agent, dd, shard, score], 'exclusive');
            await q.query(sql, [orgId, agent, dd, d.bindInt(shard), score, ...SCORE_COLS.map((k) => d.bindInt(v[k]))]);
          }
        }
        return 'counted' as const;
      }, { label: 'metrics.countRunScores' });
    },

    async readOrgUsage(orgId) {
      const r = await engine.query(`SELECT runs, input_tokens, output_tokens, total_tokens, cost_usd FROM ${t('org_usage')} WHERE org_id = $1`, [orgId]);
      const x = r.rows[0];
      if (!x) return undefined;
      return { runs: int(x.runs), inputTokens: int(x.input_tokens), outputTokens: int(x.output_tokens), totalTokens: int(x.total_tokens), costUsd: d.readMoney(x.cost_usd)! } satisfies OrgUsageRow;
    },

    async readEveryOrgUsage() {
      const r = await engine.query(`SELECT runs, input_tokens, output_tokens, total_tokens, cost_usd FROM ${t('org_usage')}`, []);
      return r.rows.map((x) => ({ runs: int(x.runs), inputTokens: int(x.input_tokens), outputTokens: int(x.output_tokens), totalTokens: int(x.total_tokens), costUsd: d.readMoney(x.cost_usd)! }) satisfies OrgUsageRow);
    },

    async readStats(orgId, agent, day) {
      const f = filter(agent, day);
      const r = await engine.query(`SELECT agent, ${d.id('day')}, ${sumOf(STATS_COLS)} FROM ${t('daily_stats')} WHERE ${f.where} GROUP BY agent, ${d.id('day')} ORDER BY agent, ${d.id('day')}`, [orgId, ...f.params]);
      return r.rows.map((x): DailyStatsRow => ({
        agent: d.readText(x.agent)!, day: d.readText(x.day)!, runs: int(x.runs), completed: int(x.completed), failed: int(x.failed), canceled: int(x.canceled),
        inputTokens: int(x.input_tokens), outputTokens: int(x.output_tokens), totalTokens: int(x.total_tokens), costUsd: sumMoney(x.cost_usd),
        toolCalls: int(x.tool_calls), modelSteps: int(x.model_steps), durMs: int(x.dur_ms),
        durLt1s: int(x.dur_lt1s), durLt5s: int(x.dur_lt5s), durLt15s: int(x.dur_lt15s), durLt60s: int(x.dur_lt60s), durGte60s: int(x.dur_gte60s),
      }));
    },

    async readScores(orgId, agent, day) {
      const f = filter(agent, day);
      const r = await engine.query(`SELECT agent, ${d.id('day')}, score_name, ${sumOf(SCORE_COLS)} FROM ${t('daily_scores')} WHERE ${f.where} GROUP BY agent, ${d.id('day')}, score_name ORDER BY agent, ${d.id('day')}, score_name`, [orgId, ...f.params]);
      return r.rows.map((x): DailyScoresRow => ({
        agent: d.readText(x.agent)!, day: d.readText(x.day)!, scoreName: d.readText(x.score_name)!, sumMilli: int(x.sum_milli), count: int(x.count), lt25: int(x.lt25), lt50: int(x.lt50), lt75: int(x.lt75), gte75: int(x.gte75),
      }));
    },
    // ── THE REPAIR PATH (§9g.4 (2) the rebuild row; §8 "count a run's scores" THE REPAIR PATH) ──
    rebuildStats: (orgId) => engine.transaction(async (q) => {
      // ONE transaction: the organization's rows deleted and recounted from the `runs` rows (a kill leaves the old rows or the new).
      q.locks.note('daily_stats', [orgId], 'exclusive');
      await q.query(`DELETE FROM ${t('daily_stats')} WHERE org_id = $1`, [orgId]);
      const r = await q.query(
        `SELECT r.run_id, r.counted_outcome, r.counted_day, r.counted_agent, r.counted_input_tokens, r.counted_output_tokens, r.counted_total_tokens, r.counted_cost_usd, `
        + `r.counted_model_steps, r.counted_tool_calls, ${d.exactTimeRead('r.ended_at')} AS ended_at, ${d.exactTimeRead('x.input_at')} AS input_at `
        + `FROM ${t('runs')} r LEFT JOIN ${t('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id `
        + `WHERE r.org_id = $1 AND r.${d.id('kind')} = 'agent' AND r.counted_outcome IS NOT NULL`,
        [orgId],
      );
      const all = await q.query(`SELECT COUNT(*) AS n FROM ${t('runs')} WHERE org_id = $1`, [orgId]);
      const n = (v: unknown) => d.readInt(v) ?? 0;
      const runs: RebuildRun[] = r.rows.map((x) => {
        const ended = d.readTime(x.ended_at);
        const input = d.readTime(x.input_at);
        return {
          runId: d.readText(x.run_id)!, countedOutcome: d.readText(x.counted_outcome) as CountedOutcome, countedDay: d.readText(x.counted_day) ?? '', countedAgent: d.readText(x.counted_agent),
          counted: { inputTokens: n(x.counted_input_tokens), outputTokens: n(x.counted_output_tokens), totalTokens: n(x.counted_total_tokens), costUsd: d.readMoney(x.counted_cost_usd) ?? '0.000000000' as Money, modelSteps: n(x.counted_model_steps), toolCalls: n(x.counted_tool_calls) },
          endedAtMs: ended ? displayMillis(ended) : null, inputAtMs: input ? displayMillis(input) : null,
        };
      });
      const sql = addUpsert(d, 'daily_stats', ['org_id', 'agent', 'day', 'shard'], STATS_COLS, ['cost_usd']);
      for (const s of rebuildRows(runs)) {
        q.locks.note('daily_stats', [orgId, s.agent, s.day, s.shard], 'exclusive');
        await q.query(sql, [orgId, s.agent, s.day, d.bindInt(s.shard), ...STATS_INT_COLS.map((k) => d.bindInt(s.delta[k])), d.bindMoney(nanoToMoney(s.delta.cost_nano))]);
      }
      return { recounted: runs.length, skipped: Number(all.rows[0]!.n) - runs.length };
    }, { label: 'metrics.rebuildStats' }),

    resetScores: (orgId) => engine.transaction(async (q) => {
      // The organization's `daily_scores` rows and every run's count marker, in one transaction (no feed row: PL55c, as the marker's own write).
      q.locks.note('daily_scores', [orgId], 'exclusive');
      await q.query(`DELETE FROM ${t('daily_scores')} WHERE org_id = $1`, [orgId]);
      await q.query(`UPDATE ${t('runs')} SET scores_counted_at = NULL WHERE org_id = $1 AND scores_counted_at IS NOT NULL`, [orgId]);
    }, { label: 'metrics.resetScores' }),

    async scoreSources(orgId) {
      // The completed runs, and their scores' memo rows (`proc:eval:<scorer>`, row "a score's memo").
      const runs = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND outcome = 'completed' ORDER BY run_id`, [orgId]);
      const evals = await engine.query(`SELECT owner_id, step_key, ${d.jsonRead('payload')} FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND ${d.id('kind')} = 'eval'`, [orgId]);
      const scores = new Map<string, Record<string, unknown>>();
      for (const x of evals.rows) {
        const key = d.readText(x.step_key)!;
        if (!key.startsWith('proc:eval:')) continue;
        const raw = d.readText(x.payload);
        const v = raw === null ? undefined : (payloadOf(raw) as { v?: unknown } | null)?.v; // a step's payload: the payload codec (PL132)
        if (v === undefined) continue;
        const id = d.readText(x.owner_id)!;
        scores.set(id, { ...(scores.get(id) ?? {}), [key.slice('proc:eval:'.length)]: v });
      }
      return { completed: runs.rows.map((x) => d.readText(x.run_id)!), scores };
    },
  };
}

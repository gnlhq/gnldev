// The endings, messages and metrics domains' test fixture (plan A5b). Runs, threads, calls and steps are seeded through
// the store's own operations; written here, the same way on every store (the dialect layer's statements on SQL, the
// driver on MongoDB), only what no A5b operation writes:
//   - a run's `run_details.input_at` moved into the past (an input frozen some time before its ending);
//   - a run's count moved to an earlier day (`counted_day` and the `daily_stats` rows that hold it): a run counted on
//     an earlier day, as a run that ended yesterday leaves it;
//   - a run's `counted_*` marks as THE UPGRADE FROM 0.18 OF THE COUNTERS writes them (§4.1), and today's counters
//     carried into `daily_stats` rows (§9g.4 (2) THE 0.18 RUNS);
//   - a completed run entered again: `running` written over `completed` and `ended_at` cleared (today's `runStarted`
//     of a re-entry, R5; its writer is a later slice's).
import { user } from '../../../src/contract/identity.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoLong, mongoMoney, type MongoEngine } from '../../../src/store/mongo-engine.js';
import { metricShard } from '../../../src/store/metrics/rules.js';
import type { Money } from '../../../src/store/values.js';
import type { DailyStatsRow } from '../../../src/store/metrics/types.js';

export { admitRun, claimed, facts } from '../tool-calls/fixture.js';
import { storeNowMs } from '../admission/fixture.js';
export { countRows, eachLeg, freezeInput, rowOf, runCounts, setRunState, setThreadState, storeNowMs, tick } from '../admission/fixture.js';
export { answerRecord, emit, seedLock, setExec, spend } from '../steps/fixture.js';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** A run admitted on a thread of its own (the thread born with it). */
export async function admitOnThread(s: Store, orgId: string, runId: string, threadId: string, extra: Record<string, unknown> = {}): Promise<number> {
  const a = await s.admission.admit({ orgId, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper', threadId, ...extra } as never);
  return a.attemptEpoch;
}

/** `run_details.input_at` set `msAgo` before the store's clock (the row must exist). */
export async function setInputAt(s: Store, orgId: string, runId: string, msAgo: number): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('run_details').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { input_at: { $subtract: ['$$NOW', msAgo] } } }]); return; }
  const d = e.dialect;
  await e.query(`UPDATE ${d.table('run_details')} SET input_at = ${d.plusMs(d.storeNow, String(-msAgo))} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
}

/** The run's count moved from its day to `day`: `counted_day` and the organization's `daily_stats` rows of the old day. */
export async function moveCountedDay(s: Store, orgId: string, runId: string, day: string): Promise<void> {
  const e = sql(s);
  if (!e) {
    const r = (await mongo(s).coll('runs').findOne({ org_id: orgId, run_id: runId }))!;
    await mongo(s).coll('daily_stats').updateMany({ org_id: orgId, day: r.counted_day }, { $set: { day } });
    await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { counted_day: day } });
    return;
  }
  const d = e.dialect;
  const r = await e.query(`SELECT counted_day FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
  const old = d.readText(r.rows[0]!.counted_day);
  await e.query(`UPDATE ${d.table('daily_stats')} SET ${d.id('day')} = $1 WHERE org_id = $2 AND ${d.id('day')} = $3`, [day, orgId, old]);
  await e.query(`UPDATE ${d.table('runs')} SET counted_day = $1 WHERE org_id = $2 AND run_id = $3`, [day, orgId, runId]);
}

/** The upgrade's `counted_*` of an ended 0.18 run: the counters as counted, `counted_once`, and the metrics marks given. */
export async function setUpgraded(s: Store, orgId: string, runId: string, m: { outcome: 'completed' | null; day: string | null; agent: string | null }): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: {
      counted_input_tokens: '$input_tokens', counted_output_tokens: '$output_tokens', counted_total_tokens: '$total_tokens', counted_cost_usd: '$cost_usd', counted_model_steps: '$model_steps',
      counted_tool_calls: '$tool_calls', counted_once: true, counted_outcome: { $literal: m.outcome }, counted_day: { $literal: m.day }, counted_agent: { $literal: m.agent },
    } }]);
    return;
  }
  const d = e.dialect;
  await e.query(
    `UPDATE ${d.table('runs')} SET counted_input_tokens = input_tokens, counted_output_tokens = output_tokens, counted_total_tokens = total_tokens, counted_cost_usd = cost_usd, `
    + `counted_model_steps = model_steps, counted_tool_calls = tool_calls, counted_once = $1, counted_outcome = $2, counted_day = $3, counted_agent = $4 WHERE org_id = $5 AND run_id = $6`,
    [d.bindBool(true), m.outcome, m.day, m.agent, orgId, runId],
  );
}

/** A `daily_stats` row as today's counters carried it (`runs`, `completed` and spend), on the run's shard. */
export async function seedStats(s: Store, orgId: string, runId: string, agent: string, day: string, v: { runs: number; completed: number }): Promise<void> {
  const shard = metricShard(runId);
  const ints = ['runs', 'completed', 'failed', 'canceled', 'input_tokens', 'output_tokens', 'total_tokens', 'tool_calls', 'model_steps', 'dur_ms', 'dur_lt1s', 'dur_lt5s', 'dur_lt15s', 'dur_lt60s', 'dur_gte60s'];
  const val = (c: string) => (c === 'runs' ? v.runs : c === 'completed' ? v.completed : c === 'dur_lt1s' ? v.runs : 0);
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('daily_stats').insertOne({ org_id: orgId, agent, day, shard: mongoLong('shard', shard), ...Object.fromEntries(ints.map((c) => [c, mongoLong(c, val(c))])), cost_usd: mongoMoney('0.000000000' as Money) });
    return;
  }
  const d = e.dialect;
  const cols = ['org_id', 'agent', 'day', 'shard', ...ints, 'cost_usd'];
  await e.query(`INSERT INTO ${d.table('daily_stats')} (${cols.map((c) => d.id(c)).join(', ')}) VALUES (${cols.map((c, n) => (c === 'cost_usd' ? d.moneyBind(`$${n + 1}`) : `$${n + 1}`)).join(', ')})`,
    [orgId, agent, day, d.bindInt(shard), ...ints.map((c) => d.bindInt(val(c))), d.bindMoney('0.000000000' as Money)]);
}

/** A completed run entered again: `running` over `completed`, `ended_at` cleared (today's re-entry `runStarted`). */
export async function reenter(s: Store, orgId: string, runId: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { outcome: 'running', status: 'running', ended_at: null } }); return; }
  await e.query(`UPDATE ${e.dialect.table('runs')} SET outcome = 'running', ended_at = NULL WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
}

/** A run's organization rows by `(agent, day)`, the columns a test reads (shards summed by the store's read). */
export async function stats(s: Store, orgId: string): Promise<Record<string, Pick<DailyStatsRow, 'runs' | 'completed' | 'failed' | 'canceled' | 'totalTokens' | 'modelSteps' | 'durMs' | 'durLt1s'>>> {
  const out: Record<string, Pick<DailyStatsRow, 'runs' | 'completed' | 'failed' | 'canceled' | 'totalTokens' | 'modelSteps' | 'durMs' | 'durLt1s'>> = {};
  for (const r of await s.metrics.readDailyStats({ orgId })) {
    out[`${r.agent}|${r.day}`] = { runs: r.runs, completed: r.completed, failed: r.failed, canceled: r.canceled, totalTokens: r.totalTokens, modelSteps: r.modelSteps, durMs: r.durMs, durLt1s: r.durLt1s };
  }
  return out;
}

/** Every `daily_stats` column of the organization is 0 or more (NO COLUMN GOES BELOW 0), read row by row (every shard). */
export async function noColumnBelowZero(s: Store, orgId: string): Promise<boolean> {
  const cols = ['runs', 'completed', 'failed', 'canceled', 'input_tokens', 'output_tokens', 'total_tokens', 'tool_calls', 'model_steps', 'dur_ms', 'dur_lt1s', 'dur_lt5s', 'dur_lt15s', 'dur_lt60s', 'dur_gte60s'];
  const e = sql(s);
  if (!e) return (await mongo(s).coll('daily_stats').find({ org_id: orgId }).toArray()).every((x: Record<string, unknown>) => cols.every((c) => Number(x[c]) >= 0));
  const r = await e.query(`SELECT COUNT(*) AS n FROM ${e.dialect.table('daily_stats')} WHERE org_id = $1 AND (${cols.map((c) => `${e.dialect.id(c)} < 0`).join(' OR ')})`, [orgId]);
  return e.dialect.readInt(r.rows[0]!.n) === 0;
}

/** A call's row moved to a state no A5b operation writes (`given_back`, a running row with no holder), its holder cleared. */
export async function setCallState(s: Store, orgId: string, callId: string, state: string): Promise<void> {
  const e = sql(s);
  if (!e) { await mongo(s).coll('tool_calls').updateOne({ org_id: orgId, call_id: callId }, { $set: { state, holder_hold_id: null, holder_process_id: null } }); return; }
  await e.query(`UPDATE ${e.dialect.table('tool_calls')} SET state = $1, holder_hold_id = NULL, holder_process_id = NULL WHERE org_id = $2 AND call_id = $3`, [state, orgId, callId]);
}

/** Today's UTC day by the store's clock. */
export const storeDay = async (s: Store): Promise<string> => new Date(await storeNowMs(s)).toISOString().slice(0, 10);

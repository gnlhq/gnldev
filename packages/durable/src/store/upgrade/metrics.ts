// THE METRICS (plan A15 U-6; design §9g.4 (2) THE 0.18 RUNS, §8b "`daily_stats` at an ending" THE TWO GUARDS, §9b 3
// FIX (b); PL113a, PL115 minor 2 and 3, PL117a, PL120c), the step `legacy-metrics`, after `legacy-runs`:
//   (1) TODAY'S COUNTER RECORDS AS THEY ARE: each `__metrics__:all`, `__metrics__:d:<day>`, `__metrics__:agent:<a>:d:<day>`
//       record (`metrics.ts:33-56`; the shard suffix `#<n>`, `counter-shard.ts`) into the `daily_stats` row of the same
//       key and shard: `runs` into `runs` AND `completed` (today counts completions only, MT:207, 262), `failed` and
//       `canceled` 0; `tokens` into `total_tokens` (today's record holds no split: `input_tokens`, `output_tokens` 0);
//       `costUsdMicros / 1e6` plus the legacy float `costUsd` into `cost_usd` (carried whole, §9g.4 (2) the `costUsd` row);
//       `modelSteps`, `toolCalls`, `durMs` and the five buckets as they are. The `score:<n>:*` fields into the
//       `daily_scores` row of score `<n>`. A shard past the 16 shards (`GNL_METRICS_SHARDS` set higher) or an
//       unsuffixed record lands on shard `n mod 16` (0 for none): only the shards' sum is ever read (`sumShards`).
//       A record with no run field writes no `daily_stats` row (a key today has only by its score fields).
//       No old run is recounted.
//   (2) THE RUN'S MARKS: a moved run with today's claim `__metrics__done:<run>` gets `counted_outcome = 'completed'`,
//       `counted_day` = the UTC day of its metrics run row's `finalizedAt` (else of the claim's `at`), `counted_agent` =
//       the row's `agentName` with every `:` replaced by `_` (NULL when none); every other run keeps NULL (§4.1 THE
//       UPGRADE FROM 0.18 OF THE COUNTERS). A run with today's scores claim `__metrics__scores:<run>` gets
//       `scores_counted_at` = the claim's `at` (I:63; the store's time when the claim holds none).
//   (3) `org_usage` (§9b 3 FIX (b), PL117a, PL120c; the U-1 note: `legacy-runs` set `counted_*` and `counted_once` but
//       wrote no `org_usage`): per scope, `runs` = the surviving `kind = 'agent'` runs with `ended_at` set; the tokens
//       and the cost = the sums of `counted_*` of the surviving runs (zero on a run not ended). Today's `__usage__`
//       counter is NOT carried (it holds completions only, less the purged runs): its value is listed beside the
//       carried one where the two differ.
// RESUMABLE: (1) one transaction per logical key (all its shards and scores, first wins per row); (2) one statement
// per run, guarded by `counted_outcome IS NULL` / `scores_counted_at IS NULL`; (3) one first-wins insert per scope.
import { mongoLong, mongoMoney, mongoTime, readMongoMoney, type MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { moneyOfUsd } from '../steps/rules.js';
import { STORE_NOW } from '../time.js';
import { moneyToNano, nanoToMoney, type Money } from '../values.js';
import { agentKey, dayOf, METRIC_SHARDS, SCORE_COLS, STATS_INT_COLS } from '../metrics/rules.js';
import { carriedTime, scopeOf, scopedKey } from './carry.js';
import { journalValue, legacyTableExists, readLegacyPage, readLegacyRange, LEGACY_PAGE } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

const PRE = '__metrics__:';
const DONE = '__metrics__done:';
const RUN_ROW = '__metrics__run:';
const SCORES = '__metrics__scores:';

/** A counter key of today's metrics family (`counters.ts` leaves it to this step). */
export const isMetricsCounterKey = (rest: string): boolean => rest.startsWith(PRE);

/** Today's `<runId>:usage-counted` marker: its successor is `runs.counted_once`, which `legacy-runs` writes (I:31). */
export const placesUsageRecord = (rest: string): boolean => rest === 'usage-counted';

export interface MetricsTarget { readonly orgId: string; readonly logical: string; readonly agent: string; readonly day: string; readonly shard: number }

/** Where one 0.18 metrics counter key goes (`org:<o>:` scope, the logical key, the row key and shard), or undefined. */
export function metricsTarget(key: string): MetricsTarget | undefined {
  const { orgId, rest } = scopeOf(key);
  if (!rest.startsWith(PRE)) return undefined;
  const m = /^(.*)#(\d+)$/.exec(rest);
  const logical = m ? m[1]! : rest;
  const shard = m ? Number(m[2]) % METRIC_SHARDS : 0;
  const body = logical.slice(PRE.length);
  if (body === 'all') return { orgId, logical, agent: '', day: '', shard };
  let x = /^d:(\d{4}-\d{2}-\d{2})$/.exec(body);
  if (x) return { orgId, logical, agent: '', day: x[1]!, shard };
  x = /^agent:(.*):d:(\d{4}-\d{2}-\d{2})$/.exec(body);
  if (x) return { orgId, logical, agent: x[1]!, day: x[2]!, shard };
  return undefined;
}

const RUN_FIELDS = new Set(['runs', 'costUsdMicros', 'costUsd', 'tokens', 'modelSteps', 'toolCalls', 'durMs', 'durLt1s', 'durLt5s', 'durLt15s', 'durLt60s', 'durGte60s']);
const BUCKET: Record<string, string> = { durLt1s: 'dur_lt1s', durLt5s: 'dur_lt5s', durLt15s: 'dur_lt15s', durLt60s: 'dur_lt60s', durGte60s: 'dur_gte60s' };
const SCORE_FIELD = /^score:(.+):(sumMilli|count|lt25|lt50|lt75|gte75)$/;
const SCORE_COL: Record<string, string> = { sumMilli: 'sum_milli', count: 'count', lt25: 'lt25', lt50: 'lt50', lt75: 'lt75', gte75: 'gte75' };

export interface PlannedStats { readonly shard: number; readonly ints: Record<string, number>; readonly costNano: bigint }
export interface PlannedScore { readonly shard: number; readonly scoreName: string; readonly ints: Record<string, number> }

/**
 * The rows of one logical key from its physical records (each `{ shard, fields }`): one `daily_stats` row per shard
 * that holds a run field, one `daily_scores` row per shard and score. Pure; the unknown fields are returned.
 */
export function planMetricsKey(records: ReadonlyArray<{ shard: number; fields: Record<string, number> }>): { stats: PlannedStats[]; scores: PlannedScore[]; unknown: string[] } {
  const byShard = new Map<number, Record<string, number>>();
  for (const r of records) {
    const f = byShard.get(r.shard) ?? {};
    for (const [k, v] of Object.entries(r.fields)) f[k] = (f[k] ?? 0) + v;
    byShard.set(r.shard, f);
  }
  const stats: PlannedStats[] = [];
  const scores: PlannedScore[] = [];
  const unknown = new Set<string>();
  for (const [shard, f] of [...byShard.entries()].sort((a, b) => a[0] - b[0])) {
    const names = Object.keys(f);
    if (names.some((n) => RUN_FIELDS.has(n))) {
      const ints: Record<string, number> = Object.fromEntries(STATS_INT_COLS.map((c) => [c, 0]));
      ints.runs = f.runs ?? 0; ints.completed = f.runs ?? 0;
      ints.total_tokens = f.tokens ?? 0; ints.model_steps = f.modelSteps ?? 0; ints.tool_calls = f.toolCalls ?? 0; ints.dur_ms = f.durMs ?? 0;
      for (const [field, col] of Object.entries(BUCKET)) ints[col] = f[field] ?? 0;
      const costNano = BigInt(Math.round(f.costUsdMicros ?? 0)) * 1000n + moneyToNano(moneyOfUsd(f.costUsd ?? 0));
      stats.push({ shard, ints, costNano });
    }
    const perScore = new Map<string, Record<string, number>>();
    for (const n of names) {
      const m = SCORE_FIELD.exec(n);
      if (!m) { if (!RUN_FIELDS.has(n)) unknown.add(n); continue; }
      const s = perScore.get(m[1]!) ?? Object.fromEntries(SCORE_COLS.map((c) => [c, 0]));
      s[SCORE_COL[m[2]!]!] = f[n]!;
      perScore.set(m[1]!, s);
    }
    for (const [scoreName, ints] of [...perScore.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) scores.push({ shard, scoreName, ints });
  }
  return { stats, scores, unknown: [...unknown].sort() };
}

/** The marks of one run from today's claim, its metrics run row and its scores claim (pure). */
export function runMarks(done: unknown, row: unknown, scores: unknown): { outcome: 'completed' | null; day: string | null; agent: string | null; scoresAt: number | null | undefined } {
  const at = (v: unknown) => (v && typeof v === 'object' && typeof (v as { at?: unknown }).at === 'number' ? (v as { at: number }).at : undefined);
  const r = row && typeof row === 'object' ? (row as { finalizedAt?: unknown; agentName?: unknown }) : undefined;
  let outcome: 'completed' | null = null, day: string | null = null, agent: string | null = null;
  if (done !== undefined) {
    const when = typeof r?.finalizedAt === 'number' ? r.finalizedAt : at(done);
    outcome = 'completed';
    day = dayOf(when ?? 0);
    agent = typeof r?.agentName === 'string' ? agentKey(r.agentName) : null;
  }
  // undefined: no scores claim; null: a claim without a time (the store's time is written).
  return { outcome, day, agent, scoresAt: scores === undefined ? undefined : at(scores) ?? null };
}

export interface MetricsReport {
  /** Logical counter keys carried (each all its shards). */
  readonly keys: number;
  readonly statsRows: number;
  readonly scoreRows: number;
  /** Fields of a metrics record that are neither a run field nor a score field (not carried), by logical key. */
  readonly unknownFields: Readonly<Record<string, readonly string[]>>;
  /** Runs given `counted_outcome = 'completed'` from today's claim. */
  readonly countedRuns: number;
  readonly scoredRuns: number;
  /** `org_usage` rows written. */
  readonly usageRows: number;
  /** Scopes whose carried `org_usage` differs from today's `__usage__` counter (which is not carried). */
  readonly usageDiffers: ReadonlyArray<{ readonly orgId: string; readonly today: Readonly<Record<string, number>>; readonly carried: { readonly runs: number; readonly totalTokens: number; readonly costUsd: string } }>;
}

async function journalAt(engine: Engine, key: string): Promise<unknown> {
  const [x] = await readLegacyRange(engine, 'run_journal', key, true);
  return x ? journalValue(x) : undefined;
}

/** (1) the counter records, one logical key at a time. */
async function carryCounters(engine: Engine, out: { keys: number; statsRows: number; scoreRows: number; unknownFields: Record<string, string[]> }): Promise<void> {
  if (!(await legacyTableExists(engine, 'counters'))) return;
  const seen = new Set<string>();
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'counters', after, LEGACY_PAGE);
    for (const r of page.rows) {
      const t = metricsTarget(String(r.key));
      if (!t) continue;
      const id = `${t.orgId}\u0000${t.logical}`;
      if (seen.has(id)) continue;
      seen.add(id);
      // Every physical record of the logical key (its shards and the unsuffixed one), read by the key's range.
      const fields = new Map<string, Record<string, number>>();
      for (const c of await readLegacyRange(engine, 'counters', scopedKey(t.orgId, t.logical))) {
        const x = metricsTarget(String(c.key));
        if (!x || x.orgId !== t.orgId || x.logical !== t.logical) continue;
        const f = fields.get(String(c.key)) ?? {};
        f[String(c.field)] = Number(c.value);
        fields.set(String(c.key), f);
      }
      const plan = planMetricsKey([...fields.entries()].map(([k, f]) => ({ shard: metricsTarget(k)!.shard, fields: f })));
      if (plan.unknown.length) out.unknownFields[scopedKey(t.orgId, t.logical)] = plan.unknown;
      const won = engine.family === 'mongo'
        ? await engine.transaction((tx) => writeKeyMongo(tx, t, plan), { label: 'upgrade.metrics' })
        : await engine.transaction((tx) => writeKeySql(tx, t, plan), { label: 'upgrade.metrics' });
      out.keys++; out.statsRows += won.stats; out.scoreRows += won.scores;
    }
    after = page.next;
  } while (after !== undefined);
}

async function writeKeySql(tx: SqlTx, t: MetricsTarget, plan: ReturnType<typeof planMetricsKey>): Promise<{ stats: number; scores: number }> {
  const d = tx.dialect;
  let stats = 0, scores = 0;
  for (const s of plan.stats) {
    const w = await firstWinsInsert(tx, {
      table: 'daily_stats', key: { org_id: t.orgId, agent: t.agent, day: t.day, shard: d.bindInt(s.shard) },
      values: { ...Object.fromEntries(STATS_INT_COLS.map((c) => [c, d.bindInt(s.ints[c] ?? 0)])), cost_usd: d.bindMoney(nanoToMoney(s.costNano)) },
    });
    if (w === 'inserted') stats++;
  }
  for (const s of plan.scores) {
    const w = await firstWinsInsert(tx, {
      table: 'daily_scores', key: { org_id: t.orgId, agent: t.agent, day: t.day, shard: d.bindInt(s.shard), score_name: s.scoreName },
      values: Object.fromEntries(SCORE_COLS.map((c) => [c, d.bindInt(s.ints[c] ?? 0)])),
    });
    if (w === 'inserted') scores++;
  }
  return { stats, scores };
}

/** The MongoDB documents of one logical key (whole numbers as BSON Long, the money as Decimal128). Exported for the validator test. */
export function metricsDocs(t: MetricsTarget, plan: ReturnType<typeof planMetricsKey>): { stats: Array<{ key: Record<string, unknown>; values: Record<string, unknown> }>; scores: Array<{ key: Record<string, unknown>; values: Record<string, unknown> }> } {
  return {
    stats: plan.stats.map((s) => ({
      key: { org_id: t.orgId, agent: t.agent, day: t.day, shard: mongoLong('shard', s.shard) },
      values: { ...Object.fromEntries(STATS_INT_COLS.map((c) => [c, mongoLong(c, s.ints[c] ?? 0)])), cost_usd: mongoMoney(nanoToMoney(s.costNano)) },
    })),
    scores: plan.scores.map((s) => ({
      key: { org_id: t.orgId, agent: t.agent, day: t.day, shard: mongoLong('shard', s.shard), score_name: s.scoreName },
      values: Object.fromEntries(SCORE_COLS.map((c) => [c, mongoLong(c, s.ints[c] ?? 0)])),
    })),
  };
}

async function writeKeyMongo(tx: MongoTx, t: MetricsTarget, plan: ReturnType<typeof planMetricsKey>): Promise<{ stats: number; scores: number }> {
  const docs = metricsDocs(t, plan);
  let stats = 0, scores = 0;
  for (const s of docs.stats) if ((await mongoInsertIfAbsent(tx, { table: 'daily_stats', ...s })) === 'inserted') stats++;
  for (const s of docs.scores) if ((await mongoInsertIfAbsent(tx, { table: 'daily_scores', ...s })) === 'inserted') scores++;
  return { stats, scores };
}

/** The moved runs, page by page in `(org_id, run_id)` order. */
async function* movedRuns(engine: Engine): AsyncGenerator<{ orgId: string; runId: string }> {
  let after: [string, string] | undefined;
  for (;;) {
    let page: Array<{ orgId: string; runId: string }>;
    if (engine.family === 'mongo') {
      const filter = after ? { $or: [{ org_id: { $gt: after[0] } }, { org_id: after[0], run_id: { $gt: after[1] } }] } : {};
      page = (await engine.db.collection('gnl_runs').find(filter, { projection: { org_id: 1, run_id: 1 } }).sort({ org_id: 1, run_id: 1 }).limit(LEGACY_PAGE).toArray())
        .map((x: { org_id: string; run_id: string }) => ({ orgId: x.org_id, runId: x.run_id }));
    } else {
      const d = engine.dialect;
      const r = await engine.query(`SELECT org_id, run_id FROM ${d.table('runs')}${after ? ' WHERE (org_id, run_id) > ($1, $2)' : ''} ORDER BY org_id, run_id LIMIT ${LEGACY_PAGE}`, after ? [...after] : []);
      page = r.rows.map((x) => ({ orgId: d.readText(x.org_id)!, runId: d.readText(x.run_id)! }));
    }
    for (const x of page) yield x;
    if (page.length < LEGACY_PAGE) return;
    after = [page[page.length - 1]!.orgId, page[page.length - 1]!.runId];
  }
}

/** (2) each moved run's marks from today's claims. */
async function carryMarks(engine: Engine, out: { countedRuns: number; scoredRuns: number }): Promise<void> {
  for await (const { orgId, runId } of movedRuns(engine)) {
    const done = await journalAt(engine, scopedKey(orgId, DONE + runId));
    const scores = await journalAt(engine, scopedKey(orgId, SCORES + runId));
    if (done === undefined && scores === undefined) continue;
    const row = done === undefined ? undefined : await journalAt(engine, scopedKey(orgId, RUN_ROW + runId));
    const m = runMarks(done, row, scores);
    const scoresAt = m.scoresAt === undefined ? undefined : m.scoresAt === null ? STORE_NOW : carriedTime(engine, m.scoresAt);
    // THE MOVED KEYS (moved-keys.ts): the claims the run's marks hold, and the metrics run row their day and agent come
    // from (its numbers are in the counter records carried by (1)). A claim of a run not moved stays.
    const moved = [...(done !== undefined ? [scopedKey(orgId, DONE + runId)] : []), ...(done !== undefined && row !== undefined ? [scopedKey(orgId, RUN_ROW + runId)] : []), ...(scores !== undefined ? [scopedKey(orgId, SCORES + runId)] : [])];
    if (engine.family === 'mongo') {
      await engine.transaction(async (tx) => {
        if (m.outcome) {
          const u = await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId, counted_outcome: null }, { $set: { counted_outcome: m.outcome, counted_day: m.day, counted_agent: m.agent } }, { session: tx.session });
          if (u.modifiedCount === 1) out.countedRuns++;
        }
        if (scoresAt !== undefined) {
          const at = scoresAt === STORE_NOW ? new Date() : mongoTime(scoresAt);
          const u = await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId, scores_counted_at: null }, { $set: { scores_counted_at: at } }, { session: tx.session });
          if (u.modifiedCount === 1) out.scoredRuns++;
        }
        await recordMovedMongo(tx, moved);
      }, { label: 'upgrade.metrics-marks' });
      continue;
    }
    await engine.transaction(async (tx) => {
      const d = tx.dialect;
      if (m.outcome) {
        const u = await tx.query(`UPDATE ${d.table('runs')} SET counted_outcome = $3, counted_day = $4, counted_agent = $5 WHERE org_id = $1 AND run_id = $2 AND counted_outcome IS NULL`, [orgId, runId, m.outcome, m.day, m.agent]);
        if (u.rowCount === 1) out.countedRuns++;
      }
      if (scoresAt !== undefined) {
        const set = scoresAt === STORE_NOW ? d.storeNow : d.exactTimeBind('$3');
        const u = await tx.query(`UPDATE ${d.table('runs')} SET scores_counted_at = ${set} WHERE org_id = $1 AND run_id = $2 AND scores_counted_at IS NULL`, scoresAt === STORE_NOW ? [orgId, runId] : [orgId, runId, d.bindTime(scoresAt)]);
        if (u.rowCount === 1) out.scoredRuns++;
      }
      await recordMovedSql(tx, moved);
    }, { label: 'upgrade.metrics-marks' });
  }
}

interface UsageSum { orgId: string; runs: number; input: number; output: number; total: number; cost: Money }

/** The sums `org_usage` is set from, per scope (pure over the rows read). */
async function usageSums(engine: Engine): Promise<UsageSum[]> {
  if (engine.family === 'mongo') {
    const rows = await engine.db.collection('gnl_runs').aggregate([
      { $group: {
        _id: '$org_id',
        runs: { $sum: { $cond: [{ $and: [{ $eq: ['$kind', 'agent'] }, { $ne: [{ $ifNull: ['$ended_at', null] }, null] }] }, 1, 0] } },
        input: { $sum: '$counted_input_tokens' }, output: { $sum: '$counted_output_tokens' }, total: { $sum: '$counted_total_tokens' }, cost: { $sum: '$counted_cost_usd' },
      } },
      { $sort: { _id: 1 } },
    ]).toArray();
    const n = (v: unknown) => (v === null || v === undefined ? 0 : typeof (v as { toNumber?: unknown }).toNumber === 'function' ? (v as { toNumber(): number }).toNumber() : Number(v));
    return rows.map((x: Record<string, unknown>) => ({ orgId: String(x._id), runs: n(x.runs), input: n(x.input), output: n(x.output), total: n(x.total), cost: mongoSumMoney(x.cost) }));
  }
  const d = engine.dialect;
  const r = await engine.query(
    `SELECT org_id, SUM(CASE WHEN ${d.id('kind')} = 'agent' AND ended_at IS NOT NULL THEN 1 ELSE 0 END) AS runs, SUM(counted_input_tokens) AS input, SUM(counted_output_tokens) AS output, `
    + `SUM(counted_total_tokens) AS total, SUM(counted_cost_usd) AS cost FROM ${d.table('runs')} GROUP BY org_id ORDER BY org_id`,
  );
  return r.rows.map((x) => ({
    orgId: d.readText(x.org_id)!, runs: Number(d.readInt(x.runs) ?? 0), input: Number(d.readInt(x.input) ?? 0), output: Number(d.readInt(x.output) ?? 0), total: Number(d.readInt(x.total) ?? 0),
    cost: x.cost === null || x.cost === undefined ? nanoToMoney(0n) : d.readMoney(x.cost)!,
  }));
}

/**
 * A `$sum` of Decimal128 money as money text, read as every MongoDB money is (`readMongoMoney`: Decimal128's text may
 * be in exponent form, `0E-9`, `1.5E+3`). A `$sum` over no Decimal128 value is the integer 0.
 */
function mongoSumMoney(v: unknown): Money {
  return (v as { _bsontype?: string } | null)?._bsontype === 'Decimal128' ? readMongoMoney(v)! : nanoToMoney(0n);
}

/** (3) `org_usage` per scope, and today's `__usage__` beside it. */
async function carryUsage(engine: Engine, out: { usageRows: number; usageDiffers: MetricsReport['usageDiffers'][number][] }): Promise<void> {
  const hasCounters = await legacyTableExists(engine, 'counters');
  for (const u of await usageSums(engine)) {
    if (u.runs === 0 && u.input === 0 && u.output === 0 && u.total === 0 && moneyToNano(u.cost) === 0n) continue;
    const won = engine.family === 'mongo'
      ? await engine.transaction((tx) => mongoInsertIfAbsent(tx, { table: 'org_usage', key: { org_id: u.orgId }, values: {
        runs: mongoLong('runs', u.runs), input_tokens: mongoLong('input_tokens', u.input), output_tokens: mongoLong('output_tokens', u.output), total_tokens: mongoLong('total_tokens', u.total), cost_usd: mongoMoney(u.cost),
      } }), { label: 'upgrade.org-usage' })
      : await engine.transaction((tx) => {
        const d = tx.dialect;
        return firstWinsInsert(tx, { table: 'org_usage', key: { org_id: u.orgId }, values: {
          runs: d.bindInt(u.runs), input_tokens: d.bindInt(u.input), output_tokens: d.bindInt(u.output), total_tokens: d.bindInt(u.total), cost_usd: d.bindMoney(u.cost),
        } });
      }, { label: 'upgrade.org-usage' });
    if (won === 'inserted') out.usageRows++;
    if (!hasCounters) continue;
    const today: Record<string, number> = {};
    for (const c of await readLegacyRange(engine, 'counters', scopedKey(u.orgId, '__usage__'), true)) today[String(c.field)] = Number(c.value);
    const costUsd = u.cost.replace(/\.?0+$/, '') || '0';
    if (today.runs !== u.runs || today.tokens !== u.total || moneyToNano(moneyOfUsd(today.costUsd ?? 0)) !== moneyToNano(u.cost)) {
      out.usageDiffers.push({ orgId: u.orgId, today, carried: { runs: u.runs, totalTokens: u.total, costUsd } });
    }
  }
}

/** The step `legacy-metrics` (see the file's head). */
export async function moveLegacyMetrics(engine: Engine): Promise<MetricsReport> {
  const out = { keys: 0, statsRows: 0, scoreRows: 0, unknownFields: {} as Record<string, string[]>, countedRuns: 0, scoredRuns: 0, usageRows: 0, usageDiffers: [] as MetricsReport['usageDiffers'][number][] };
  await carryCounters(engine, out);
  if (await legacyTableExists(engine, 'run_journal')) await carryMarks(engine, out);
  await carryUsage(engine, out);
  return out;
}


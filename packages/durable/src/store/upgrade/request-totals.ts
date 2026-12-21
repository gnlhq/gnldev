// THE REQUEST'S SPEND (plan A15c; design §4.4 `request_totals`: "at upgrade today's row is copied as it is … seats = 0",
// ruling G6), the step `legacy-request-totals`, after `legacy-runs`. For each moved request root (a run whose
// `request_root_id` is its own id), one first-wins insert of its `request_totals` row:
//   - today's kept total (`<root>:proc:__gnl_limits_request`, the `incrBy` counter with `created` set, `limits.ts:847-858`)
//     copied as it is: `total_tokens`, `cost_usd`, `succeeded_tool_calls`;
//   - a request an earlier version started keeps no total (today `requestSpend` walks its runs, `limits.ts:885-892`):
//     the sums of the moved runs of the request (`runs.total_tokens`, `cost_usd`, `succeeded_tool_calls`), which is
//     what the walk adds (the root's own counters plus each run under it);
//   - `seats = 0` (no live worker holds a seat at the upgrade), `slot_version = 0`.
import { mongoLong, mongoMoney, readMongoMoney } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { moneyOfUsd } from '../steps/rules.js';
import { moneyToNano, nanoToMoney } from '../values.js';
import { scopeOf, scopedKey } from './carry.js';
import { legacyTableExists, readLegacyPage, readLegacyRange, LEGACY_PAGE } from './legacy.js';

export interface RequestTotalsReport {
  /** Rows written from today's kept total. */
  readonly kept: number;
  /** Rows written from the sums of the request's runs (a request with no kept total). */
  readonly summed: number;
}

const REQUEST = 'proc:__gnl_limits_request';

/** The run record this module places (not counted as `deferred` by `legacy-runs`). */
export const placesRequestTotalRecord = (rest: string): boolean => rest === REQUEST;


/** The step `legacy-request-totals` (see the file's head). */
export async function moveLegacyRequestTotals(engine: Engine): Promise<RequestTotalsReport> {
  const out = { kept: 0, summed: 0 };
  if (!(await legacyTableExists(engine, 'runs'))) return out;
  const hasCounters = await legacyTableExists(engine, 'counters');
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'runs', after, LEGACY_PAGE);
    for (const row of page.rows) {
      const { orgId, rest: runId } = scopeOf(String(row.run_id));
      const f: Record<string, number> = {};
      if (hasCounters) for (const c of await readLegacyRange(engine, 'counters', `${scopedKey(orgId, runId)}:${REQUEST}`, true)) f[String(c.field)] = Number(c.value);
      const kept = Number(f.created ?? 0) > 0;
      const r = engine.family === 'mongo'
        ? await engine.transaction(async (tx) => {
          const run = await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: tx.session });
          if (!run || run.request_root_id !== runId) return 'none' as const;
          let tokens = 0, calls = 0, cost: bigint = 0n;
          if (kept) { tokens = f.totalTokens ?? 0; calls = f.succeededToolCalls ?? 0; cost = moneyToNano(moneyOfUsd(f.costUsd ?? 0)); }
          else {
            for (const x of await tx.coll('runs').find({ org_id: orgId, request_root_id: runId }, { session: tx.session }).toArray()) {
              tokens += Number(x.total_tokens ?? 0); calls += Number(x.succeeded_tool_calls ?? 0); cost += moneyToNano(readMongoMoney(x.cost_usd) ?? nanoToMoney(0n));
            }
          }
          return (await mongoInsertIfAbsent(tx, { table: 'request_totals', key: { org_id: orgId, request_root_id: runId }, values: {
            total_tokens: mongoLong('total_tokens', tokens), cost_usd: mongoMoney(nanoToMoney(cost)), succeeded_tool_calls: mongoLong('succeeded_tool_calls', calls),
            seats: mongoLong('seats', 0), slot_version: mongoLong('slot_version', 0),
          } })) === 'inserted' ? 'inserted' as const : 'none' as const;
        }, { label: 'upgrade.request-totals' })
        : await engine.transaction(async (tx) => {
          const d = tx.dialect;
          const [run] = (await tx.query(`SELECT request_root_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows;
          if (!run || d.readText(run.request_root_id) !== runId) return 'none' as const;
          let tokens = 0, calls = 0, cost: bigint = 0n;
          if (kept) { tokens = f.totalTokens ?? 0; calls = f.succeededToolCalls ?? 0; cost = moneyToNano(moneyOfUsd(f.costUsd ?? 0)); }
          else {
            for (const x of (await tx.query(`SELECT total_tokens, cost_usd, succeeded_tool_calls FROM ${d.table('runs')} WHERE org_id = $1 AND request_root_id = $2`, [orgId, runId])).rows) {
              tokens += d.readInt(x.total_tokens) ?? 0; calls += d.readInt(x.succeeded_tool_calls) ?? 0; cost += moneyToNano(d.readMoney(x.cost_usd) ?? nanoToMoney(0n));
            }
          }
          const n = (v: number) => d.bindInt(Math.trunc(v));
          return (await firstWinsInsert(tx, { table: 'request_totals', key: { org_id: orgId, request_root_id: runId }, values: {
            total_tokens: n(tokens), cost_usd: d.bindMoney(nanoToMoney(cost)), succeeded_tool_calls: n(calls), seats: n(0), slot_version: n(0),
          } })) === 'inserted' ? 'inserted' as const : 'none' as const;
        }, { label: 'upgrade.request-totals' });
      if (r === 'inserted') { if (kept) out.kept++; else out.summed++; }
    }
    after = page.next;
  } while (after !== undefined);
  return out;
}

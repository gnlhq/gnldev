// The builders' steps, recall and the person's erasure part of the conversation-and-memory domain on SQL (plan A11b;
// §3b P5 step 2, P6, MB20, IN5, P9, P14).
//
// THE OBSERVER'S AND THE REFLECTOR'S STEP is a thread-owned `steps` row (`owner_kind = 'thread'`, key `observe:<n>` or
// `reflect:<m>`, kind `processor`, §4.3). ITS CLAIM, one transaction: the triggering run's `runs` row FOR SHARE first
// (it reads `canceled_at`, MC8; a pass with no run takes none), then `threads` FOR SHARE with the step's own condition
// (`state = 'live' AND om_observe_seq = :n`, or `om_reflect_seq = :m`), then the step row. ITS ANSWER, a FACT, in R13's
// order: the triggering run FOR UPDATE (its counters move); `threads` FOR SHARE with the same condition; the step row,
// first wins (`payload IS NULL`); the winner's spend on the run (never `model_steps`) and its request's
// `request_totals`; every other call's spend through its late-report row on the triggering run, key
// `om:<thread>:<incarnation>:<key>` (MC10, MD8), first wins; an ENDED run's added spend also reaches `org_usage`, the
// run's `counted_*` and `daily_stats` through the ending's own count (MB21, MC4); a run deleted under the call puts the
// spend on its request root's late-report row (NR10, the own-token guard MD3). The feed's row LAST.
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, displayMillis } from '../time.js';
import type { KeyRing } from '../keys.js';
import { payloadText, moneyToNano } from '../values.js';
import { recordRunChangeIn } from '../admission/sql.js';
import { countEndingIn } from '../metrics/sql.js';
import { STATS_INT_COLS, dayOf, metricShard, type CountedOutcome } from '../metrics/rules.js';
import { stepKeyHash } from '../steps/rules.js';
import { builderLateKey, type BuilderSpend, type MemoryImpl } from './ops.js';
import { payloadJson, payloadParse, jsonText, lockThreadIn, parse } from './sql.js';
import type { MessageRead } from './types.js';
import { canceledRow } from '../admission/rules.js';

type BuildersImpl = Pick<MemoryImpl, 'builderLimit' | 'builderStored' | 'builderClaim' | 'builderAnswer' | 'vecMemoRead' | 'vecMemoWrite' | 'recallCandidates' | 'messageSpan'>;

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
const WHERE_STEP = `org_id = $1 AND owner_kind = 'thread' AND owner_id = $2 AND step_key = $3`;

/** A spend added to a run's counters (never `model_steps`: a builder call is not one of the run's steps). */
async function addToRunIn(q: SqlTx, orgId: string, runId: string, s: BuilderSpend): Promise<void> {
  const d = q.dialect;
  await q.query(`UPDATE ${d.table('runs')} SET input_tokens = input_tokens + $3, output_tokens = output_tokens + $4, total_tokens = total_tokens + $5, cost_usd = cost_usd + ${d.moneyBind('$6')} WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId, d.bindInt(s.input), d.bindInt(s.output), d.bindInt(s.total), d.bindMoney(s.cost)]);
}
async function addToRequestIn(q: SqlTx, orgId: string, root: string, s: BuilderSpend): Promise<void> {
  if (s.total === 0 && moneyToNano(s.cost) === 0n) return;
  const d = q.dialect;
  q.locks.note('request_totals', [orgId, root], 'exclusive');
  await q.query(`UPDATE ${d.table('request_totals')} SET total_tokens = total_tokens + $1, cost_usd = cost_usd + ${d.moneyBind('$2')} WHERE org_id = $3 AND request_root_id = $4`, [d.bindInt(s.total), d.bindMoney(s.cost), orgId, root]);
}
/** One add-upsert (insert, or add each column), as the metrics domain writes `org_usage` and `daily_stats`. */
async function addUpsertIn(q: SqlTx, table: string, key: Record<string, unknown>, add: Record<string, unknown>, money: readonly string[]): Promise<void> {
  const d = q.dialect;
  const cols = [...Object.keys(key), ...Object.keys(add)];
  const vals = cols.map((c, n) => (money.includes(c) ? d.moneyBind(`$${n + 1}`) : `$${n + 1}`));
  const set = Object.keys(add).map((c) => (isMysql(d) ? `${d.id(c)} = ${d.id(c)} + VALUES(${d.id(c)})` : `${d.id(c)} = ${d.table(table)}.${d.id(c)} + excluded.${d.id(c)}`)).join(', ');
  const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE ${set}` : `ON CONFLICT (${Object.keys(key).map((c) => d.id(c)).join(', ')}) DO UPDATE SET ${set}`;
  q.locks.note(table, Object.values(key), 'exclusive');
  await q.query(`INSERT INTO ${d.table(table)} (${cols.map((c) => d.id(c)).join(', ')}) VALUES (${vals.join(', ')}) ${tail}`, [...Object.values(key), ...Object.values(add)]);
}
/**
 * THE DELETED RUN's spend on the organization (MC9, MC16): `org_usage` and the all-time and today's `daily_stats` rows of
 * the organization (`agent = ''`; the deleted run's agent is not known any more), last in R13's order.
 */
async function addOrgSpendIn(q: SqlTx, orgId: string, runId: string, s: BuilderSpend): Promise<void> {
  const d = q.dialect;
  await addUpsertIn(q, 'org_usage', { org_id: orgId }, { runs: d.bindInt(0), input_tokens: d.bindInt(s.input), output_tokens: d.bindInt(s.output), total_tokens: d.bindInt(s.total), cost_usd: d.bindMoney(s.cost) }, ['cost_usd']);
  const shard = metricShard(runId);
  for (const day of ['', dayOf(Date.now())]) {
    const add: Record<string, unknown> = {};
    for (const c of STATS_INT_COLS) add[c] = d.bindInt(c === 'input_tokens' ? s.input : c === 'output_tokens' ? s.output : c === 'total_tokens' ? s.total : 0);
    add.cost_usd = d.bindMoney(s.cost);
    await addUpsertIn(q, 'daily_stats', { org_id: orgId, agent: '', day, shard: d.bindInt(shard) }, add, ['cost_usd']);
  }
}

/** THE PERSON'S ERASURE, package 6's part (P14, A13 calls it in its table-by-table pass): the person's vectors and working memory. */
export async function erasePersonMemoryIn(q: SqlTx, orgId: string, subjectId: string): Promise<{ vectors: number; workingMemory: number }> {
  const d = q.dialect;
  q.locks.note('vectors', [orgId, 'subject', subjectId], 'exclusive');
  const vectors = (await q.query(`DELETE FROM ${d.table('vectors')} WHERE org_id = $1 AND subject_id = $2`, [orgId, subjectId])).rowCount;
  q.locks.note('working_memory', [orgId, 'subject', subjectId], 'exclusive');
  const workingMemory = (await q.query(`DELETE FROM ${d.table('working_memory')} WHERE org_id = $1 AND scope_kind = 'subject' AND scope_id = $2`, [orgId, subjectId])).rowCount;
  return { vectors, workingMemory };
}

export function sqlBuilders(engine: SqlEngine, _keys: KeyRing): BuildersImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (q: SqlTx) => Promise<T>) => engine.transaction(fn, { label });
  /** `threads` FOR SHARE and the step's own condition (R12): `live`, the builder's counter at `:n`. The row, or undefined. */
  const liveAt = async (q: SqlTx, orgId: string, p: { threadId: string; builder: 'observe' | 'reflect'; n: number }) => {
    const th = await lockThreadIn(q, orgId, p.threadId, 'shared');
    if (!th || th.state !== 'live' || (p.builder === 'observe' ? th.omObserveSeq : th.omReflectSeq) !== p.n) return undefined;
    return th;
  };
  const stepRow = async (q: SqlTx, orgId: string, threadId: string, key: string, mode: 'shared' | 'exclusive') => {
    const r = await lockedRead(q, { table: 'steps', key: { org_id: orgId, owner_kind: 'thread', owner_id: threadId, step_key: key }, mode, columns: ['attempts', d.jsonRead('payload'), 'answered_hold_id'] });
    return r ? { attempts: d.readInt(r.attempts)!, payload: payloadParse(d.readText(r.payload)), answeredHoldId: d.readText(r.answered_hold_id) } : undefined;
  };
  const late = (q: SqlTx, orgId: string, ownerId: string, stepRunId: string, stepKey: string, claimNo: number, s: BuilderSpend) =>
    firstWinsInsert(q, { table: 'step_late_reports', key: { org_id: orgId, owner_kind: 'run', owner_id: ownerId, step_run_id: stepRunId, step_key_hash: d.bindBytes(stepKeyHash(stepKey)), claim_no: d.bindInt(claimNo) }, values: {
      step_key: stepKey, tokens_in: d.bindInt(s.input), tokens_out: d.bindInt(s.output), cost: d.bindMoney(s.cost), model: s.model, reported_at: STORE_NOW,
    } });
  const msgCols = (q?: string) => `${q ? `${q}.` : ''}thread_id, ${q ? `${q}.` : ''}seq, ${q ? `${q}.` : ''}${d.id('role')}, ${d.jsonRead('content', q)}, ${q ? `${q}.` : ''}${d.id('text')}, ${d.jsonRead('embedding', q)}, ${d.jsonRead('metadata', q)}, ${d.exactTimeRead(`${q ? `${q}.` : ''}created_at`)} AS created_at`;
  const msgOf = (x: Row): MessageRead => {
    const emb = parse(d.readText(x.embedding)); const meta = payloadParse(d.readText(x.metadata));
    return {
      threadId: d.readText(x.thread_id)!, seq: d.readInt(x.seq)!, role: d.readText(x.role)!, message: payloadParse(d.readText(x.content)), ...(d.readText(x.text) !== null ? { text: d.readText(x.text)! } : {}),
      ...(Array.isArray(emb) ? { embedding: emb as number[] } : {}), ...(meta !== null ? { metadata: meta as Record<string, unknown> } : {}), ts: displayMillis(d.readTime(x.created_at)!),
    };
  };

  return {
    async builderLimit(orgId, runId) {
      // THE LIMIT CHECK (MB20): plain reads of the run's limits and its request's totals, the "before" test of a run's step.
      const r = await engine.query(`SELECT r.canceled_at, r.outcome, r.request_root_id, x.run_id AS detail, x.max_cost_usd, x.max_tokens FROM ${t('runs')} r LEFT JOIN ${t('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id WHERE r.org_id = $1 AND r.run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      if (!x || x.detail === null || x.detail === undefined) return 'no-run';
      if (canceledRow(x.canceled_at, d.readText(x.outcome))) return 'canceled';
      const maxTokens = d.readInt(x.max_tokens);
      const maxCost = d.readMoney(x.max_cost_usd);
      if (maxTokens === null && maxCost === null) return 'ok';
      const tot = (await engine.query(`SELECT total_tokens, cost_usd FROM ${t('request_totals')} WHERE org_id = $1 AND request_root_id = $2`, [orgId, d.readText(x.request_root_id)])).rows[0];
      if (!tot) return 'ok';
      if (maxTokens !== null && d.readInt(tot.total_tokens)! >= maxTokens) return 'exceeded';
      if (maxCost !== null && moneyToNano(d.readMoney(tot.cost_usd)!) >= moneyToNano(maxCost)) return 'exceeded';
      return 'ok';
    },

    async builderStored(orgId, threadId, key) {
      const r = await engine.query(`SELECT ${d.jsonRead('payload')} FROM ${t('steps')} WHERE ${WHERE_STEP}`, [orgId, threadId, key]);
      const v = r.rows[0] ? payloadParse(d.readText(r.rows[0].payload)) : null;
      return v === null || v === undefined ? undefined : { record: v };
    },

    builderClaim: (orgId, p) => tx(`memory.claimBuilderStep`, async (q) => {
      if (p.trigger !== null) {
        const run = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: p.trigger }, mode: 'shared', columns: ['canceled_at', 'outcome'] });
        if (!run || canceledRow(run.canceled_at, d.readText(run.outcome))) return { outcome: 'canceled' as const };
      }
      const th = await liveAt(q, orgId, p);
      if (!th) return { outcome: 'moved' as const };
      const key = { org_id: orgId, owner_kind: 'thread', owner_id: p.threadId, step_key: p.key };
      const won = await firstWinsInsert(q, { table: 'steps', key, values: {
        kind: 'processor', state: 'running', claim_started_at: STORE_NOW, renewed_at: STORE_NOW, holder_process_id: p.processId, holder_hold_id: p.holdId, attempts: d.bindInt(1),
        trigger_run_id: p.trigger, created_at: STORE_NOW, partial: false, estimate_charged: false,
      } });
      if (won === 'inserted') return { outcome: 'taken' as const, attempts: 1, incarnation: th.incarnation };
      const row = (await stepRow(q, orgId, p.threadId, p.key, 'exclusive'))!;
      if (row.payload !== null) return { outcome: 'answered' as const, record: row.payload, incarnation: th.incarnation };
      // A claim not answered (a crash, a holder that stopped): taken over as read, a NEW token, as a run's model step.
      const u = await q.query(`UPDATE ${t('steps')} SET state = 'running', holder_hold_id = $4, holder_process_id = $5, trigger_run_id = $6, attempts = attempts + 1, claim_started_at = ${d.storeNow}, renewed_at = ${d.storeNow} WHERE ${WHERE_STEP} AND attempts = $7 AND payload IS NULL`,
        [orgId, p.threadId, p.key, p.holdId, p.processId, p.trigger, d.bindInt(row.attempts)]);
      if (u.rowCount !== 1) return { outcome: 'moved' as const };
      return { outcome: 'taken' as const, attempts: row.attempts + 1, incarnation: th.incarnation };
    }),

    builderAnswer: (orgId, p) => tx('memory.answerBuilderStep', async (q) => {
      const stepKey = builderLateKey(p.threadId, p.inc, p.key);
      const store = async (): Promise<boolean> => {
        // Steps 2–3: `threads` FOR SHARE with the step's condition, then the first answer wins.
        if (!(await liveAt(q, orgId, p))) return false;
        q.locks.note('steps', [orgId, 'thread', p.threadId, p.key], 'exclusive');
        const u = await q.query(`UPDATE ${t('steps')} SET payload = $4, answered_hold_id = $5, trigger_run_id = $6, state = 'succeeded' WHERE ${WHERE_STEP} AND payload IS NULL`,
          [orgId, p.threadId, p.key, payloadText(p.record), p.holdId, p.trigger?.runId ?? null]);
        return u.rowCount === 1;
      };
      const own = async () => (await stepRow(q, orgId, p.threadId, p.key, 'shared'))?.answeredHoldId === p.holdId;
      if (p.trigger === null) {
        // A pass with no run: no limit, no count (as today).
        if (await store()) return { outcome: 'won' as const };
        return (await own()) ? { outcome: 'own' as const } : { outcome: 'lost' as const, counted: false };
      }
      // 1: the triggering run FOR UPDATE.
      const run = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: p.trigger.runId }, mode: 'exclusive', columns: ['request_root_id', 'ended_at', 'counted_outcome'] });
      if (!run) {
        // THE DELETED RUN (NR10): the root FOR SHARE, the step when its condition holds, THE OWN-TOKEN GUARD (MD3), the root's row.
        const rootId = p.trigger.rootId;
        const root = rootId !== null && rootId !== p.trigger.runId ? await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: rootId }, mode: 'shared', columns: ['run_id'] }) : undefined;
        const stored = await store();
        // Winner or not, the spend goes to the root's late-report row; only a retry of a winner whose commit it did not see counts nothing.
        if ((!stored && (await own())) || !p.spend || !root) return { outcome: 'run-deleted' as const, stored, counted: false };
        const counted = (await late(q, orgId, rootId!, p.trigger.runId, stepKey, p.claimNo, p.spend)) === 'inserted';
        if (counted) { await addToRequestIn(q, orgId, rootId!, p.spend); await addOrgSpendIn(q, orgId, p.trigger.runId, p.spend); }
        return { outcome: 'run-deleted' as const, stored, counted };
      }
      const rootId = d.readText(run.request_root_id)!;
      const ended = run.ended_at !== null && run.ended_at !== undefined;
      const outcome = d.readText(run.counted_outcome) as CountedOutcome | null;
      const count = async (s: BuilderSpend) => {
        await addToRunIn(q, orgId, p.trigger!.runId, s);
        await addToRequestIn(q, orgId, rootId, s);
        // MB21, MC4: an ENDED run's added spend reaches `org_usage`, its `counted_*` and `daily_stats` now (the ending's count of
        // the differences), on THE DAY IT WAS SPENT (today), not the ending's (as the deleted run's spend, `addOrgSpendIn`).
        if (ended && outcome !== null) await countEndingIn(q, orgId, p.trigger!.runId, outcome, Date.now());
        await recordRunChangeIn(q, orgId, p.trigger!.runId);
      };
      if (await store()) {
        if (p.spend) await count(p.spend);
        return { outcome: 'won' as const };
      }
      if (await own()) return { outcome: 'own' as const };
      // 5: NOT STORED: the late-report row on the triggering run, first wins, and only then the counters.
      if (!p.spend) return { outcome: 'lost' as const, counted: false };
      const counted = (await late(q, orgId, p.trigger.runId, p.trigger.runId, stepKey, p.claimNo, p.spend)) === 'inserted';
      if (counted) await count(p.spend);
      return { outcome: 'lost' as const, counted };
    }),

    async vecMemoRead(orgId, threadId, key) {
      const r = await engine.query(`SELECT ${d.jsonRead('payload')} FROM ${t('steps')} WHERE ${WHERE_STEP}`, [orgId, threadId, key]);
      const v = (payloadParse(d.readText(r.rows[0]?.payload ?? null)) as { v?: unknown } | null)?.v;
      return Array.isArray(v) ? (v as number[]) : undefined;
    },
    vecMemoWrite: (orgId, threadId, key, v) => tx('memory.observationEmbedding', async (q) => {
      // IN5: under the thread FOR SHARE (not `live` refuses), the memo's row first wins; a second writer reads the first's.
      const th = await lockThreadIn(q, orgId, threadId, 'shared');
      if (!th || th.state !== 'live') return 'not-live' as const;
      const k = { org_id: orgId, owner_kind: 'thread', owner_id: threadId, step_key: key };
      const won = await firstWinsInsert(q, { table: 'steps', key: k, values: {
        kind: 'processor', state: 'succeeded', claim_started_at: STORE_NOW, attempts: d.bindInt(1), payload: payloadJson({ v }), created_at: STORE_NOW, partial: false, estimate_charged: false,
      } });
      if (won === 'inserted') return [...v];
      const row = await stepRow(q, orgId, threadId, key, 'shared');
      const stored = (row?.payload as { v?: unknown } | null)?.v;
      if (Array.isArray(stored)) return stored as number[];
      await q.query(`UPDATE ${t('steps')} SET payload = $4, state = 'succeeded' WHERE ${WHERE_STEP} AND payload IS NULL`, [orgId, threadId, key, payloadJson({ v })]);
      return [...v];
    }),

    async recallCandidates(orgId, q) {
      // P9: thread scope, the run's own thread; person scope, the person's live threads by the "my threads" index.
      const r = 'threadId' in q
        ? await engine.query(`SELECT ${msgCols()} FROM ${t('messages')} WHERE org_id = $1 AND thread_id = $2 AND embedding IS NOT NULL ORDER BY seq`, [orgId, q.threadId])
        : await engine.query(`SELECT ${msgCols('m')} FROM ${t('messages')} m JOIN ${t('threads')} h ON h.org_id = m.org_id AND h.thread_id = m.thread_id `
          + `WHERE h.org_id = $1 AND h.owner_subject_id = $2 AND h.state = 'live' AND m.embedding IS NOT NULL ORDER BY m.thread_id, m.seq`, [orgId, q.subjectId]);
      return r.rows.map(msgOf);
    },
    async messageSpan(orgId, threadId, from, to) {
      const r = await engine.query(`SELECT ${msgCols()} FROM ${t('messages')} WHERE org_id = $1 AND thread_id = $2 AND seq >= $3 AND seq <= $4 ORDER BY seq`, [orgId, threadId, d.bindInt(Math.max(1, from)), d.bindInt(Math.max(1, to))]);
      return r.rows.map(msgOf);
    },
  };
}

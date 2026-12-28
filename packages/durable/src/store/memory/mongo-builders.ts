// The builders' steps, recall and the person's erasure part on MongoDB (plan A11b; the same rules and order as
// sql-builders.ts). The triggering run's `runs` row FOR UPDATE writes its `fence`; a FOR SHARE read writes nothing; the
// step row (no `fence` in its validator) is written by updates conditional on `payload` and `attempts`, so a racing
// writer meets a write conflict and runs again. Every whole number a Long, every money a Decimal128.
import { mongoLockedRead } from '../sql-helpers.js';
import { literal, mongoBytes, mongoLong, mongoMoney, readMongoMoney, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { STORE_NOW, displayMillis } from '../time.js';
import type { KeyRing } from '../keys.js';
import { payloadText, moneyToNano, type Money } from '../values.js';
import { recordRunChangeInMongo } from '../admission/mongo.js';
import { countEndingInMongo } from '../metrics/mongo.js';
import { STATS_INT_COLS, dayOf, metricShard, type CountedOutcome } from '../metrics/rules.js';
import { stepKeyHash } from '../steps/rules.js';
import { builderLateKey, type BuilderSpend, type MemoryImpl } from './ops.js';
import { payloadParse, lockThreadInMongo } from './mongo.js';
import { insertIfAbsentMongo } from './mongo-copies.js';
import type { MessageRead } from './types.js';
import { canceledRow } from '../admission/rules.js';

type Doc = Record<string, any>;
type BuildersImpl = Pick<MemoryImpl, 'builderLimit' | 'builderStored' | 'builderClaim' | 'builderAnswer' | 'vecMemoRead' | 'vecMemoWrite' | 'recallCandidates' | 'messageSpan'>;

const lng = (n: number) => mongoLong('value', n);
const ses = (q: MongoTx) => ({ session: q.session });
const and = (...c: Doc[]): Doc => ({ $and: c });
const stepF = (orgId: string, threadId: string, key: string) => and({ org_id: orgId }, { owner_kind: 'thread' }, { owner_id: threadId }, { step_key: key });

async function addToRunInMongo(q: MongoTx, orgId: string, runId: string, s: BuilderSpend): Promise<void> {
  await q.coll('runs').updateOne(and({ org_id: orgId }, { run_id: runId }), [{ $set: {
    input_tokens: { $add: ['$input_tokens', lng(s.input)] }, output_tokens: { $add: ['$output_tokens', lng(s.output)] }, total_tokens: { $add: ['$total_tokens', lng(s.total)] },
    cost_usd: { $add: ['$cost_usd', mongoMoney(s.cost)] },
  } }], ses(q));
}
async function addToRequestInMongo(q: MongoTx, orgId: string, root: string, s: BuilderSpend): Promise<void> {
  if (s.total === 0 && moneyToNano(s.cost) === 0n) return;
  q.locks.note('request_totals', [orgId, root], 'exclusive');
  await q.coll('request_totals').updateOne(and({ org_id: orgId }, { request_root_id: root }), [{ $set: { total_tokens: { $add: ['$total_tokens', lng(s.total)] }, cost_usd: { $add: ['$cost_usd', mongoMoney(s.cost)] } } }], ses(q));
}
/** One add-upsert: the key's fields, each added column from 0 (or its Decimal128 zero) plus the value. */
async function addUpsertInMongo(q: MongoTx, table: string, key: Doc, ints: Record<string, number>, money: Record<string, Money>): Promise<void> {
  q.locks.note(table, Object.values(key), 'exclusive');
  const set: Doc = {};
  for (const [k, v] of Object.entries(key)) set[k] = literal(v);
  for (const [k, v] of Object.entries(ints)) set[k] = { $add: [{ $ifNull: [`$${k}`, lng(0)] }, lng(v)] };
  for (const [k, v] of Object.entries(money)) set[k] = { $add: [{ $ifNull: [`$${k}`, mongoMoney('0.000000000' as Money)] }, mongoMoney(v)] };
  await q.coll(table).updateOne(and(...Object.entries(key).map(([k, v]) => ({ [k]: v }))), [{ $set: set }], { upsert: true, ...ses(q) });
}
async function addOrgSpendInMongo(q: MongoTx, orgId: string, runId: string, s: BuilderSpend): Promise<void> {
  await addUpsertInMongo(q, 'org_usage', { org_id: orgId }, { runs: 0, input_tokens: s.input, output_tokens: s.output, total_tokens: s.total }, { cost_usd: s.cost });
  const shard = metricShard(runId);
  for (const day of ['', dayOf(Date.now())]) {
    const ints: Record<string, number> = {};
    for (const c of STATS_INT_COLS) ints[c] = c === 'input_tokens' ? s.input : c === 'output_tokens' ? s.output : c === 'total_tokens' ? s.total : 0;
    await addUpsertInMongo(q, 'daily_stats', { org_id: orgId, agent: '', day, shard: lng(shard) }, ints, { cost_usd: s.cost });
  }
}

/** THE PERSON'S ERASURE, package 6's part (P14; A13 calls it): the person's vectors and working memory. */
export async function erasePersonMemoryInMongo(q: MongoTx, orgId: string, subjectId: string): Promise<{ vectors: number; workingMemory: number }> {
  q.locks.note('vectors', [orgId, 'subject', subjectId], 'exclusive');
  const vectors = (await q.coll('vectors').deleteMany(and({ org_id: orgId }, { subject_id: subjectId }), ses(q))).deletedCount as number;
  q.locks.note('working_memory', [orgId, 'subject', subjectId], 'exclusive');
  const workingMemory = (await q.coll('working_memory').deleteMany(and({ org_id: orgId }, { scope_kind: 'subject' }, { scope_id: subjectId }), ses(q))).deletedCount as number;
  return { vectors, workingMemory };
}

function msgOf(x: Doc): MessageRead {
  return {
    threadId: x.thread_id, seq: readMongoWhole(x.seq)!, role: x.role, message: payloadParse(x.content), ...(x.text != null ? { text: String(x.text) } : {}),
    ...(Array.isArray(x.embedding) ? { embedding: x.embedding as number[] } : {}), ...(x.metadata != null ? { metadata: payloadParse(x.metadata) as Record<string, unknown> } : {}), ts: displayMillis(readMongoTime(x.created_at)!),
  };
}

export function mongoBuilders(engine: MongoEngine, _keys: KeyRing): BuildersImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (q: MongoTx) => Promise<T>) => engine.transaction(fn, { label });
  const liveAt = async (q: MongoTx, orgId: string, p: { threadId: string; builder: 'observe' | 'reflect'; n: number }) => {
    const th = await lockThreadInMongo(q, orgId, p.threadId, 'shared');
    if (!th || th.state !== 'live' || (p.builder === 'observe' ? th.omObserveSeq : th.omReflectSeq) !== p.n) return undefined;
    return th;
  };
  const late = (q: MongoTx, orgId: string, ownerId: string, stepRunId: string, stepKey: string, claimNo: number, s: BuilderSpend) =>
    insertIfAbsentMongo(q, 'step_late_reports', { org_id: orgId, owner_kind: 'run', owner_id: ownerId, step_run_id: stepRunId, step_key_hash: mongoBytes(stepKeyHash(stepKey)), claim_no: lng(claimNo) }, {
      step_key: stepKey, tokens_in: lng(s.input), tokens_out: lng(s.output), cost: mongoMoney(s.cost), model: s.model, reported_at: STORE_NOW,
    });

  return {
    async builderLimit(orgId, runId) {
      const run = (await c('runs').findOne(and({ org_id: orgId }, { run_id: runId }))) as Doc | null;
      const det = run ? ((await c('run_details').findOne(and({ org_id: orgId }, { run_id: runId }))) as Doc | null) : null;
      if (!run || !det) return 'no-run';
      if (canceledRow(run.canceled_at, run.outcome)) return 'canceled';
      const maxTokens = readMongoWhole(det.max_tokens);
      const maxCost = readMongoMoney(det.max_cost_usd);
      if (maxTokens === null && maxCost === null) return 'ok';
      const tot = (await c('request_totals').findOne(and({ org_id: orgId }, { request_root_id: run.request_root_id }))) as Doc | null;
      if (!tot) return 'ok';
      if (maxTokens !== null && readMongoWhole(tot.total_tokens)! >= maxTokens) return 'exceeded';
      if (maxCost !== null && moneyToNano(readMongoMoney(tot.cost_usd)!) >= moneyToNano(maxCost)) return 'exceeded';
      return 'ok';
    },

    async builderStored(orgId, threadId, key) {
      const r = (await c('steps').findOne(stepF(orgId, threadId, key))) as Doc | null;
      return r && r.payload !== null && r.payload !== undefined ? { record: payloadParse(r.payload) } : undefined;
    },
    builderClaim: (orgId, p) => tx('memory.claimBuilderStep', async (q) => {
      if (p.trigger !== null) {
        const run = await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: p.trigger }, mode: 'shared' });
        if (!run || canceledRow(run.canceled_at, run.outcome)) return { outcome: 'canceled' as const };
      }
      const th = await liveAt(q, orgId, p);
      if (!th) return { outcome: 'moved' as const };
      const won = await insertIfAbsentMongo(q, 'steps', { org_id: orgId, owner_kind: 'thread', owner_id: p.threadId, step_key: p.key }, {
        kind: 'processor', state: 'running', claim_started_at: STORE_NOW, renewed_at: STORE_NOW, holder_process_id: p.processId, holder_hold_id: p.holdId, attempts: lng(1),
        payload: null, trigger_run_id: p.trigger, created_at: STORE_NOW, partial: false, estimate_charged: false,
      });
      if (won === 'inserted') return { outcome: 'taken' as const, attempts: 1, incarnation: th.incarnation };
      const row = (await q.coll('steps').findOne(stepF(orgId, p.threadId, p.key), ses(q))) as Doc;
      if (row.payload !== null && row.payload !== undefined) return { outcome: 'answered' as const, record: payloadParse(row.payload), incarnation: th.incarnation };
      const attempts = readMongoWhole(row.attempts)!;
      const u = await q.coll('steps').updateOne(and(stepF(orgId, p.threadId, p.key), { attempts: lng(attempts) }, { payload: null }), [{ $set: {
        state: literal('running'), holder_hold_id: literal(p.holdId), holder_process_id: literal(p.processId), trigger_run_id: literal(p.trigger), attempts: literal(lng(attempts + 1)), claim_started_at: '$$NOW', renewed_at: '$$NOW',
      } }], ses(q));
      if (u.matchedCount !== 1) return { outcome: 'moved' as const };
      return { outcome: 'taken' as const, attempts: attempts + 1, incarnation: th.incarnation };
    }),

    builderAnswer: (orgId, p) => tx('memory.answerBuilderStep', async (q) => {
      const stepKey = builderLateKey(p.threadId, p.inc, p.key);
      const store = async (): Promise<boolean> => {
        if (!(await liveAt(q, orgId, p))) return false;
        q.locks.note('steps', [orgId, 'thread', p.threadId, p.key], 'exclusive');
        const u = await q.coll('steps').updateOne(and(stepF(orgId, p.threadId, p.key), { payload: null }), [{ $set: {
          payload: literal(payloadText(p.record)), answered_hold_id: literal(p.holdId), trigger_run_id: literal(p.trigger?.runId ?? null), state: literal('succeeded'),
        } }], ses(q));
        return u.matchedCount === 1;
      };
      const own = async () => ((await q.coll('steps').findOne(stepF(orgId, p.threadId, p.key), ses(q))) as Doc | null)?.answered_hold_id === p.holdId;
      if (p.trigger === null) {
        if (await store()) return { outcome: 'won' as const };
        return (await own()) ? { outcome: 'own' as const } : { outcome: 'lost' as const, counted: false };
      }
      const run = (await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: p.trigger.runId }, mode: 'exclusive' })) as Doc | null;
      if (!run) {
        const rootId = p.trigger.rootId;
        const root = rootId !== null && rootId !== p.trigger.runId ? await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: rootId }, mode: 'shared' }) : null;
        const stored = await store();
        // Winner or not, the spend goes to the root's late-report row; only a retry of a winner whose commit it did not see counts nothing.
        if ((!stored && (await own())) || !p.spend || !root) return { outcome: 'run-deleted' as const, stored, counted: false };
        const counted = (await late(q, orgId, rootId!, p.trigger.runId, stepKey, p.claimNo, p.spend)) === 'inserted';
        if (counted) { await addToRequestInMongo(q, orgId, rootId!, p.spend); await addOrgSpendInMongo(q, orgId, p.trigger.runId, p.spend); }
        return { outcome: 'run-deleted' as const, stored, counted };
      }
      const rootId = String(run.request_root_id);
      const ended = run.ended_at instanceof Date;
      const outcome = (run.counted_outcome ?? null) as CountedOutcome | null;
      const count = async (s: BuilderSpend) => {
        await addToRunInMongo(q, orgId, p.trigger!.runId, s);
        await addToRequestInMongo(q, orgId, rootId, s);
        // MC4: on THE DAY IT WAS SPENT (today), not the ending's.
        if (ended && outcome !== null) await countEndingInMongo(q, orgId, p.trigger!.runId, outcome, Date.now());
        await recordRunChangeInMongo(q, orgId, p.trigger!.runId);
      };
      if (await store()) {
        if (p.spend) await count(p.spend);
        return { outcome: 'won' as const };
      }
      if (await own()) return { outcome: 'own' as const };
      if (!p.spend) return { outcome: 'lost' as const, counted: false };
      const counted = (await late(q, orgId, p.trigger.runId, p.trigger.runId, stepKey, p.claimNo, p.spend)) === 'inserted';
      if (counted) await count(p.spend);
      return { outcome: 'lost' as const, counted };
    }),

    async vecMemoRead(orgId, threadId, key) {
      const r = (await c('steps').findOne(stepF(orgId, threadId, key))) as Doc | null;
      const v = (payloadParse(r?.payload) as { v?: unknown } | null)?.v;
      return Array.isArray(v) ? (v as number[]) : undefined;
    },
    vecMemoWrite: (orgId, threadId, key, v) => tx('memory.observationEmbedding', async (q) => {
      const th = await lockThreadInMongo(q, orgId, threadId, 'shared');
      if (!th || th.state !== 'live') return 'not-live' as const;
      const won = await insertIfAbsentMongo(q, 'steps', { org_id: orgId, owner_kind: 'thread', owner_id: threadId, step_key: key }, {
        kind: 'processor', state: 'succeeded', claim_started_at: STORE_NOW, attempts: lng(1), payload: payloadText({ v: [...v] }), created_at: STORE_NOW, partial: false, estimate_charged: false,
      });
      if (won === 'inserted') return [...v];
      const row = (await q.coll('steps').findOne(stepF(orgId, threadId, key), ses(q))) as Doc | null;
      const stored = (payloadParse(row?.payload) as { v?: unknown } | null)?.v;
      if (Array.isArray(stored)) return stored as number[];
      await q.coll('steps').updateOne(and(stepF(orgId, threadId, key), { payload: null }), [{ $set: { payload: literal(payloadText({ v: [...v] })), state: literal('succeeded') } }], ses(q));
      return [...v];
    }),

    async recallCandidates(orgId, q) {
      if ('threadId' in q) {
        return ((await c('messages').find(and({ org_id: orgId }, { thread_id: q.threadId }, { embedding: { $ne: null } })).sort({ seq: 1 }).toArray()) as Doc[]).map(msgOf);
      }
      const threads = ((await c('threads').find(and({ org_id: orgId }, { owner_subject_id: q.subjectId }, { state: 'live' }), { projection: { thread_id: 1 } }).toArray()) as Doc[]).map((x) => String(x.thread_id));
      if (!threads.length) return [];
      return ((await c('messages').find(and({ org_id: orgId }, { thread_id: { $in: threads } }, { embedding: { $ne: null } })).sort({ thread_id: 1, seq: 1 }).toArray()) as Doc[]).map(msgOf);
    },
    async messageSpan(orgId, threadId, from, to) {
      return ((await c('messages').find(and({ org_id: orgId }, { thread_id: threadId }, { seq: { $gte: lng(Math.max(1, from)) } }, { seq: { $lte: lng(Math.max(1, to)) } })).sort({ seq: 1 }).toArray()) as Doc[]).map(msgOf);
    },
  };
}

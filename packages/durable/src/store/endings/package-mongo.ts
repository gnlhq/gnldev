// THE ENDING PACKAGE on MongoDB (package-sql.ts, the same rules and the same lock record). Every filter ANDs each of
// its conditions as its own clause; the run's document is fenced by the ending's FOR UPDATE read before these run;
// `status` is written with `suspended_count` by R5's shared function.
import { launchingHold } from '../launching.js';
import { literal, mongoLong, readMongoWhole, type MongoTx } from '../mongo-engine.js';
import { moveRunCountInMongo, recordRunChangeInMongo } from '../admission/mongo.js';
import { deriveStatus, mongoStatusExpr } from '../admission/rules.js';
import type { RunStatus } from '../admission/types.js';
import { relistIn } from '../tool-calls/mongo.js';
import { notRunSidesInMongo } from '../tool-calls/side-mongo.js';
import { inDoubt } from '../tool-calls/side-rules.js';
import type { KeyRing } from '../keys.js';
import { countEndingInMongo } from '../metrics/mongo.js';
import type { CountedOutcome, EndingCount } from '../metrics/rules.js';
import type { FinalEndingReport, PendingEnding, SidesByCall } from './package-sql.js';
import { outcomeErrorValue } from '../steps/rules.js';
import { payloadText, payloadTextOrNull } from '../values.js';
import { appliedOutcomesInMongo } from './outcome-mongo.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });

/** THE ENDING PACKAGE, level 2, on MongoDB (package-sql.ts `finalEndingIn`). */
export async function finalEndingInMongo(tx: MongoTx, keys: KeyRing, orgId: string, runId: string, sides: SidesByCall = {}): Promise<FinalEndingReport> {
  const c = (s: string) => tx.coll(s);
  tx.locks.note('questions', [orgId, runId], 'exclusive');
  const open = { $and: [{ org_id: orgId }, { run_id: runId }, { kind: { $ne: 'outcome' } }, { status: { $in: ['pending', 'answered'] } }] };
  const qs = (await c('questions').find(open, { ...ses(tx), projection: { call_id: 1 } }).toArray()) as Doc[];
  const voided = new Set(qs.map((x) => x.call_id as string));
  const vq = voided.size === 0 ? 0 : (await c('questions').updateMany(open, { $set: { status: 'void', listed: false } }, ses(tx))).modifiedCount;
  tx.locks.note('tool_calls', [orgId, runId], 'exclusive');
  const rows = (await c('tool_calls').find({ $and: [{ org_id: orgId }, { run_id: runId }, { source_scope_kind: null }, { $or: [{ state: 'given_back' }, { $and: [{ state: 'running' }, { holder_hold_id: null }] }, { state: 'suspended' }] }] }, ses(tx))
    .sort({ call_id: 1 }).toArray()) as Doc[];
  const calls = rows.filter((x) => x.state !== 'suspended' || voided.has(x.tool_call_id));
  const canceled: Doc[] = [];
  const seatsBack = new Map<string, number>();
  for (const x of calls) {
    const u = await c('tool_calls').updateOne({ $and: [{ org_id: orgId }, { call_id: x.call_id }, { state: x.state }, { claim_epoch: x.claim_epoch }] }, [{ $set: {
      state: literal('canceled'), settled_at: '$$NOW', claim_epoch: { $add: ['$claim_epoch', lng(1)] }, holder_hold_id: null, holder_process_id: null,
      seat_state: { $cond: [{ $eq: ['$seat_state', 'held'] }, 'none', '$seat_state'] },
    } }], ses(tx));
    if (u.matchedCount !== 1) continue;
    canceled.push(x);
    if (x.seat_state === 'held') seatsBack.set(x.request_root_id, (seatsBack.get(x.request_root_id) ?? 0) + 1);
  }
  // (2') AN OUTCOME DECISION ALREADY RECORDED (Y7, B5), before the recount.
  const applied = await appliedOutcomesInMongo(tx, keys, orgId, runId, sides);
  const released: string[] = [];
  for (const x of canceled) {
    const s = sides[x.call_id];
    if (!s?.length || inDoubt({ state: x.state, sideEffect: x.side_effect === true, didNotRun: x.did_not_run ?? null, attempt: readMongoWhole(x.attempt) })) continue;
    await notRunSidesInMongo(tx, keys, orgId, x.call_id, s, true);
    released.push(x.call_id);
  }
  for (const [root, n] of [...seatsBack.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    tx.locks.note('request_totals', [orgId, root], 'exclusive');
    await c('request_totals').updateOne({ $and: [{ org_id: orgId }, { request_root_id: root }, { seats: { $gte: lng(n) } }] }, { $inc: { seats: lng(-n) } }, ses(tx));
  }
  for (const x of canceled) {
    tx.locks.note('request_slots', [orgId, x.request_root_id, x.call_id], 'exclusive');
    await c('request_slots').deleteOne({ org_id: orgId, request_root_id: x.request_root_id, holder_call_id: x.call_id }, ses(tx));
  }
  tx.locks.note('run_waits', [orgId, runId], 'exclusive');
  const w = await c('run_waits').updateMany({ $and: [{ org_id: orgId }, { run_id: runId }, { state: 'waiting' }] }, { $set: { state: 'canceled' } }, ses(tx));
  const suspended = await c('tool_calls').countDocuments({ $and: [{ org_id: orgId }, { run_id: runId }, { state: 'suspended' }] }, ses(tx));
  await c('runs').updateOne({ org_id: orgId, run_id: runId }, [
    { $set: { exec_status: { $cond: [{ $in: [{ $ifNull: ['$exec_status', null] }, ['parked', 'released']] }, null, { $ifNull: ['$exec_status', null] }] }, awaits_next_at: null, suspended_count: { $add: [{ $ifNull: ['$waiting_children', lng(0)] }, lng(suspended)] }, last_activity_at: '$$NOW' } },
    { $set: { status: mongoStatusExpr } },
  ], ses(tx));
  const back = (await c('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(tx), projection: { suspended_count: 1 } })) as Doc;
  return { voidedQuestions: vq, canceledCalls: canceled.map((x) => x.call_id as string), releasedClaims: released, canceledWaits: w.modifiedCount, suspended: readMongoWhole(back.suspended_count)!, appliedOutcomes: applied.applied, reaskedOutcomes: applied.reasked };
}

/** THE TAIL of every ending, on MongoDB (package-sql.ts `endingTailIn`). */
export async function endingTailInMongo(tx: MongoTx, orgId: string, runId: string, outcome: CountedOutcome, from: RunStatus): Promise<{ owed: boolean; count: EndingCount | undefined }> {
  // An ending recorded inside the start's own launch is not the execution's end (launching.ts).
  const running = { $and: [{ $eq: [{ $ifNull: ['$exec_status', null] }, 'running'] }, { $ne: [{ $ifNull: ['$holder_hold_id', null] }, literal(launchingHold())] }] };
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: {
    completion_owed_at: { $cond: [running, '$$NOW', { $ifNull: ['$completion_owed_at', null] }] }, exec_at: { $cond: [running, '$$NOW', { $ifNull: ['$exec_at', null] }] },
    awaits_next_at: null, exec_status: { $cond: [running, 'ending', { $ifNull: ['$exec_status', null] }] },
  } }], ses(tx));
  const x = (await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(tx), projection: { exec_status: 1, outcome: 1, suspended_count: 1, admitted_at: 1 } })) as Doc;
  const to = deriveStatus(x.outcome ?? null, readMongoWhole(x.suspended_count)!, x.admitted_at !== null && x.admitted_at !== undefined);
  if (from === 'suspended' && to !== 'suspended') await relistIn(tx, orgId, runId, false);
  const count = await countEndingInMongo(tx, orgId, runId, outcome);
  await moveRunCountInMongo(tx, orgId, runId, from, to);
  await recordRunChangeInMongo(tx, orgId, runId);
  return { owed: x.exec_status === 'ending', count };
}

/** package-sql.ts `endPendingIn` on MongoDB: a `pending` record (never admitted, no outcome) takes its job's ending, then THE TAIL. */
export async function endPendingInMongo(tx: MongoTx, orgId: string, runId: string, ending: PendingEnding): Promise<boolean> {
  const error = ending.status === 'failed' ? payloadText(outcomeErrorValue({ error: ending.error })) : null;
  const r = await tx.coll('runs').updateOne(
    { $and: [{ org_id: orgId }, { run_id: runId }, { admitted_at: null }, { outcome: null }] },
    [{ $set: {
      outcome: literal(ending.status), outcome_at: '$$NOW', outcome_error: literal(error), last_activity_at: '$$NOW', ended_at: '$$NOW',
      ...(ending.status === 'canceled' && ending.reason !== undefined ? { canceled_at: '$$NOW', cancel_reason: literal(payloadTextOrNull(ending.reason)) } : {}),
    } }, { $set: { status: mongoStatusExpr } }],
    ses(tx),
  );
  if (r.matchedCount !== 1) return false;
  await endingTailInMongo(tx, orgId, runId, ending.status, 'pending');
  return true;
}

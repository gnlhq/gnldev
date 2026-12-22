// A PERSON'S DECISIONS, THE SAME IN AN ENDED RUN, on MongoDB (outcome-sql.ts: the same rules, the same order, the same
// lock record). Every filter ANDs each of its conditions as its own clause; a read SQL takes `FOR UPDATE` writes the
// document's `fence`.
import { literal, mongoLong, readMongoWhole, type MongoTx } from '../mongo-engine.js';
import { mongoLockedRead } from '../sql-helpers.js';
import { deriveStatus } from '../admission/rules.js';
import type { KeyRing } from '../keys.js';
import { closeQuestionsIn, deleteSlotIn, flipSeatIn, leaveSuspendedIn, wakeParkedOnCallIn, type RunState } from '../tool-calls/mongo.js';
import { notRunSidesInMongo, successSidesInMongo } from '../tool-calls/side-mongo.js';
import { displayMillis } from '../time.js';
import { mongoBytes, readMongoBytes, readMongoTime, type MongoEngine } from '../mongo-engine.js';
import type { SeatState } from '../tool-calls/types.js';
import { payloadJson, outcomeDecision } from '../tool-calls/rules.js';
import type { SideKey } from '../tool-calls/side-types.js';
import type { OutcomeCall } from './outcome-sql.js';
import type { EndedCallAnswer, EndedCallInput, ErasedClaimAnswer, ErasedClaimInput, ErasedClaimRow, OutcomeVerdict } from './types.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
const and = (...c: Doc[]) => ({ $and: c });

export async function outcomeRunInMongo(tx: MongoTx, orgId: string, runId: string, held = false): Promise<RunState | undefined> {
  const key = { org_id: orgId, run_id: runId };
  const r = (held ? await tx.coll('runs').findOne(key, ses(tx)) : await mongoLockedRead(tx, { table: 'runs', key, mode: 'exclusive' })) as Doc | null;
  if (!r) return undefined;
  const outcome = r.outcome ?? null;
  const suspended = readMongoWhole(r.suspended_count)!;
  const canceled = r.canceled_at !== null && r.canceled_at !== undefined;
  return {
    epoch: readMongoWhole(r.attempt_epoch)!, final: canceled || outcome === 'completed', canceled, compensated: r.compensated_at !== null && r.compensated_at !== undefined, nextOrd: readMongoWhole(r.next_ord)!, suspended, outcome, admitted: r.admitted_at !== null && r.admitted_at !== undefined, status: deriveStatus(outcome, suspended, r.admitted_at !== null && r.admitted_at !== undefined),
    owner: { ownerKind: r.owner_kind, subjectId: r.subject_id ?? null },
  };
}

async function outcomeCallInMongo(tx: MongoTx, orgId: string, callId: string): Promise<OutcomeCall | undefined> {
  const x = (await mongoLockedRead(tx, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode: 'exclusive' })) as Doc | null;
  if (!x) return undefined;
  const [live] = await tx.coll('tool_calls').aggregate([{ $match: { org_id: orgId, call_id: callId } }, { $limit: 1 }, { $project: { live: {
    $and: [{ $ne: [{ $ifNull: ['$holder_hold_id', null] }, null] }, { $ne: [{ $ifNull: ['$renewed_at', null] }, null] }, { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }],
  } } }], ses(tx)).toArray();
  return {
    callId: x.call_id, runId: x.run_id, toolCallId: x.tool_call_id, state: x.state, claimEpoch: readMongoWhole(x.claim_epoch)!, seatState: x.seat_state as SeatState, root: x.request_root_id,
    windowed: x.source_scope_kind !== null && x.source_scope_kind !== undefined, holder: x.holder_hold_id ? { processId: x.holder_process_id ?? null, holdId: x.holder_hold_id } : null, liveByAge: live?.live === true,
  };
}

async function settleOutcomeInMongo(
  tx: MongoTx, keys: KeyRing, orgId: string, run: RunState, row: OutcomeCall, v: OutcomeVerdict, notRunSides: readonly SideKey[] = [], afterCall: () => Promise<void> = async () => undefined,
): Promise<boolean> {
  const filter = and({ org_id: orgId }, { call_id: row.callId }, { state: row.state }, { claim_epoch: lng(row.claimEpoch) });
  const common = { settled_at: '$$NOW', claim_epoch: { $add: ['$claim_epoch', lng(1)] }, holder_hold_id: null, holder_process_id: null };
  if (v.ran) {
    const by = v.declaredBy;
    const u = await tx.coll('tool_calls').updateOne(filter, [{ $set: {
      state: literal('succeeded'), result: literal(payloadJson(v.result)), error: null, did_not_run: null, ...common, resolved_call_ids: literal([row.toolCallId]),
      resolved_by: literal([{ runId: row.runId, toolCallId: row.toolCallId }]), side_records_due: literal(v.sides !== undefined ? null : true),
      ...(by ? { declared_by: literal(by.by), declared_at: '$$NOW', declared_note: literal(by.note ?? null) } : {}),
    } }], ses(tx));
    if (u.matchedCount !== 1) return false;
    await afterCall();
    if (v.sides?.length) await successSidesInMongo(tx, keys, orgId, row.callId, v.sides, run.owner, v.isLiveSide ?? ((r) => r.liveByAge));
    await flipSeatIn(tx, orgId, { callId: row.callId, requestRootId: row.root, seatState: row.seatState }, true);
  } else {
    const u = await tx.coll('tool_calls').updateOne(filter, [{ $set: { state: literal('canceled'), declared_not_done: literal(v.declared ?? null), ...common } }], ses(tx));
    if (u.matchedCount !== 1) return false;
    await afterCall();
    const sides = v.sides ?? notRunSides;
    if (sides.length) await notRunSidesInMongo(tx, keys, orgId, row.callId, sides, true);
    await flipSeatIn(tx, orgId, { callId: row.callId, requestRootId: row.root, seatState: row.seatState }, false);
  }
  await deleteSlotIn(tx, orgId, row.root, row.callId);
  return true;
}

export async function endedCallInMongo(tx: MongoTx, keys: KeyRing, orgId: string, i: EndedCallInput & { mode: 'answer' | 'recover' }): Promise<EndedCallAnswer> {
  const run = await outcomeRunInMongo(tx, orgId, i.runId);
  if (!run) return { outcome: 'no-run' };
  const ended = run.final || run.outcome === 'failed' || run.outcome === 'canceled';
  if (i.mode === 'recover' ? !run.final : !ended) return { outcome: 'not-ended' };
  const row = await outcomeCallInMongo(tx, orgId, i.callId);
  if (!row || row.runId !== i.runId) return { outcome: 'no-call' };
  if (row.windowed) return { outcome: 'windowed' };
  if (i.mode === 'answer' ? row.state !== 'suspended' : row.state !== 'suspended' && row.state !== 'running') return { outcome: 'not-open' };
  tx.locks.note('questions', [orgId, i.runId, row.toolCallId], 'exclusive');
  const q = await tx.coll('questions').findOne(and({ org_id: orgId }, { run_id: i.runId }, { call_id: row.toolCallId }, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }), ses(tx));
  if (i.mode === 'answer' && !q) return { outcome: 'no-question' };
  if (i.seenClaimEpoch !== undefined && row.claimEpoch !== i.seenClaimEpoch) return { outcome: 'moved' };
  const alive = row.holder && (row.state === 'running' || row.state === 'suspended') ? (i.isLive ? await i.isLive(row.holder) : row.liveByAge) : false;
  if (alive) return { outcome: 'still-running' };
  if (!(await settleOutcomeInMongo(tx, keys, orgId, run, row, i.verdict, [], () => closeQuestionsIn(tx, orgId, i.runId, row.toolCallId)))) return { outcome: 'moved' };
  if (row.state === 'suspended') await leaveSuspendedIn(tx, orgId, i.runId, run);
  await wakeParkedOnCallIn(tx, orgId, i.runId, row.toolCallId);
  return { outcome: i.verdict.ran ? 'ran' : 'not-run' };
}

/** THE ENDING PACKAGE, level 2, AN OUTCOME DECISION ALREADY RECORDED, on MongoDB (outcome-sql.ts `appliedOutcomesIn`). */
export async function appliedOutcomesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, runId: string, sides: Readonly<Record<string, readonly SideKey[]>>): Promise<{ applied: string[]; reasked: string[] }> {
  const qs = (await tx.coll('questions').find(and({ org_id: orgId }, { run_id: runId }, { kind: 'outcome' }, { status: 'answered' }), ses(tx)).sort({ call_id: 1 }).toArray()) as Doc[];
  const out = { applied: [] as string[], reasked: [] as string[] };
  if (!qs.length) return out;
  const run = (await outcomeRunInMongo(tx, orgId, runId, true))!;
  for (const x of qs) {
    const c = (await tx.coll('tool_calls').findOne(and({ org_id: orgId }, { run_id: runId }, { tool_call_id: x.call_id }), ses(tx))) as Doc | null;
    const row = c ? await outcomeCallInMongo(tx, orgId, c.call_id) : undefined;
    if (!row || row.windowed || row.state !== 'suspended') continue;
    if (row.holder && row.liveByAge) {
      const answer = x.answer && typeof x.answer === 'object' && !Array.isArray(x.answer) ? Object.fromEntries(Object.entries(x.answer).filter(([k]) => k !== 'actor')) : x.answer ?? null;
      await tx.coll('questions').updateOne(and({ org_id: orgId }, { run_id: runId }, { call_address_hash: x.call_address_hash }, { question_no: x.question_no }, { status: 'answered' }),
        [{ $set: { status: 'pending', answer_decision: null, answered_by: null, answered_as: null, answer: literal(answer) } }], ses(tx));
      out.reasked.push(row.callId);
      continue;
    }
    const by = typeof x.answered_by === 'string' ? x.answered_by : 'unknown';
    const v: OutcomeVerdict = outcomeDecision(x.answer_decision === true, by, x.answer ?? null);
    if (!(await settleOutcomeInMongo(tx, keys, orgId, run, row, v, sides[row.callId] ?? [], () => closeQuestionsIn(tx, orgId, runId, row.toolCallId)))) continue;
    out.applied.push(row.callId);
  }
  return out;
}

/** A DELEGATED CHILD at its cancel or its deletion, on MongoDB (outcome-sql.ts `delegatedChildIn`). */
export async function delegatedChildInMongo(tx: MongoTx, orgId: string, childRunId: string, atMs?: number): Promise<'settled' | 'none'> {
  const x = (await tx.coll('runs').findOne({ org_id: orgId, run_id: childRunId }, ses(tx))) as Doc | null;
  const parent: string | null = x?.parent_run_id ?? null;
  const parentCall: string | null = x?.parent_call_id ?? null;
  const delegated = x ? ['sub_agent', 'workflow_tool', 'network_step'].includes(x.started_by) : false;
  const ids = [childRunId, ...(delegated && parent && parent !== childRunId ? [parent] : [])].sort();
  const runs = new Map<string, RunState | undefined>();
  for (const id of ids) runs.set(id, await outcomeRunInMongo(tx, orgId, id));
  if (!delegated || !parent || !parentCall) return 'none';
  const p = runs.get(parent);
  if (!p) return 'none';
  tx.locks.note('tool_calls', [orgId, parent, parentCall], 'exclusive');
  const u = await tx.coll('tool_calls').updateOne(and({ org_id: orgId }, { run_id: parent }, { tool_call_id: parentCall }, { state: 'suspended' }), [{ $set: {
    state: literal('failed'), error: literal(payloadJson('sub-agent canceled')), result: null, settled_at: '$$NOW', claim_epoch: { $add: ['$claim_epoch', lng(1)] }, holder_hold_id: null, holder_process_id: null,
  } }], ses(tx));
  if (u.matchedCount !== 1) return 'none';
  await leaveSuspendedIn(tx, orgId, parent, p, { toolCallId: parentCall, wake: true, ...(atMs !== undefined ? { atMs } : {}) });
  return 'settled';
}

/** AN ERASED CLAIM WITH NO CALL ROW, recovered by its key, on MongoDB (outcome-sql.ts `erasedClaimIn`: the same rules). */
export async function erasedClaimInMongo(tx: MongoTx, orgId: string, i: ErasedClaimInput): Promise<ErasedClaimAnswer> {
  const k = i.key;
  const key = { org_id: orgId, kind: k.kind, scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: mongoBytes(Buffer.from(k.keyHash, 'hex')) };
  const row = (await mongoLockedRead(tx, { table: 'call_claims', key, mode: 'exclusive' })) as Doc | null;
  if (!row) return { outcome: 'no-claim' };
  if (row.state !== 'erased') return { outcome: 'not-erased' };
  if (row.settled_at !== null && row.settled_at !== undefined) return { outcome: 'settled' };
  const still = and(...Object.entries(key).map(([c, v]) => ({ [c]: v })), { state: 'erased' }, { settled_at: null });
  if (i.ran) {
    const u = await tx.coll('call_claims').updateOne(still, [{ $set: {
      settled_at: '$$NOW', holder_process_id: null, holder_hold_id: null, claim_ttl_ms: null, renewed_at: null, rev: { $add: ['$rev', mongoLong('rev', 1)] },
    } }], ses(tx));
    return { outcome: u.matchedCount === 1 ? 'ran' : 'settled' };
  }
  if (row.holder_hold_id) {
    const [age] = await tx.coll('call_claims').aggregate([{ $match: key }, { $limit: 1 }, { $project: { live: {
      $and: [{ $ne: [{ $ifNull: ['$renewed_at', null] }, null] }, { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }],
    } } }], ses(tx)).toArray();
    const alive = i.isLive ? await i.isLive({ processId: row.holder_process_id ?? null, holdId: row.holder_hold_id }) : age?.live === true;
    if (alive) return { outcome: 'still-running' };
  }
  const n = (await tx.coll('call_claims').deleteOne(still, ses(tx))).deletedCount;
  return { outcome: n === 1 ? 'not-run' : 'settled' };
}

/** The org's erased claims in doubt on MongoDB (outcome-sql.ts `erasedClaimsRead`). */
export async function erasedClaimsReadMongo(engine: MongoEngine, orgId: string): Promise<ErasedClaimRow[]> {
  const xs = (await engine.coll('call_claims').aggregate([
    { $match: and({ org_id: orgId }, { kind: { $in: ['dup', 'xid', 'sem'] } }, { state: 'erased' }, { settled_at: null }, { windowed_call: false }) },
    { $sort: { kind: 1, scope_kind: 1, scope_id: 1, tool_name: 1, key_hash: 1 } },
    { $addFields: { live: { $and: [{ $ne: [{ $ifNull: ['$holder_hold_id', null] }, null] }, { $ne: [{ $ifNull: ['$renewed_at', null] }, null] },
      { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }] } } },
  ]).toArray()) as Doc[];
  return xs.map((x) => {
    const at = readMongoTime(x.at);
    return {
      kind: x.kind, scopeKind: x.scope_kind, scopeId: x.scope_id, toolName: x.tool_name, keyHash: readMongoBytes(x.key_hash)!.toString('hex'),
      runId: x.run_id ?? null, ownerKind: x.owner_kind ?? null, subjectId: x.subject_id ?? null,
      holder: x.holder_hold_id ? { processId: x.holder_process_id ?? null, holdId: x.holder_hold_id } : null, liveByAge: x.live === true, atMs: at ? displayMillis(at) : null,
    };
  });
}

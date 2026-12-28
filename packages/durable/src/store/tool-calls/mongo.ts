// The tool-calls domain's MongoDB implementation (the full command set, §9e), the call-mode half of plan A4. Every write
// of more than one document is one multi-document transaction; a read SQL takes `FOR UPDATE` (the run's row, the
// call's row, a first-wins key that exists) WRITES the document's `fence` (MONGODB'S FOR UPDATE, sql-helpers.ts
// `mongoLockedRead`); a SHARED read writes nothing. `request_totals` is moved by atomic increments that return the
// document (§4.4: "the document store uses an atomic increment that returns the document"), so two takers of one
// request conflict on it. `status` is written with `suspended_count` by R5's shared function (`mongoStatusExpr`).
// The same rules as sql.ts (rules.ts), the same lock record.
import { createHash, randomUUID } from 'node:crypto';
import { literal, mongoBytes, mongoLong, mongoMoney, mongoTime, readMongoMoney, readMongoBytes, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFenceUpdate, mongoFirstWins, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { STORE_NOW } from '../time.js';
import { nanoToMoney } from '../values.js';
import { moveRunCountInMongo, recordRunChangeInMongo } from '../admission/mongo.js';
import { deriveStatus, mongoStatusExpr, canceledRow } from '../admission/rules.js';
import { tombstoneCheckInMongo } from '../owners/mongo.js';
import type { KeyRing } from '../keys.js';
import type { WindowKey } from './window-types.js';
import { RunErasedError } from '../../erasure-fence.js';
import type { RunStatus } from '../admission/types.js';
import type { GatedFacts, ToolCallsImpl } from './ops.js';
import { mongoWindow } from './window-mongo.js';
import { completionValue, declinedRepeatOutput, inDoubt, inFlightValue, plannedSideKeys, semProvisionalValue, willNotRunAgain } from './side-rules.js';
import type { SideOwner } from './side-sql.js';
import {
  deleteSideInMongo, giveBackSidesInMongo, insertMarkInMongo, insertSideInMongo, markInMongo, notRunSidesInMongo, renewOutlivedInMongo, renewSidesInMongo,
  settleOutlivedInMongo, sideInMongo, sideKeyOfMongo, sideReadMongo, semRowsReadMongo, successSidesInMongo, updateSideInMongo,
} from './side-mongo.js';
import type { SideKey, SideOutcome } from './side-types.js';
import { ANSWERS, callHasRun, NOT_APPROVAL_KINDS, CHAIN_CAS_ATTEMPTS, LISTED, countable, historyOver, isSeatOnly, mergedProvenance, nextAttempt, nextChain, payloadJson, payloadRead, sameAsSettled, seatFlip } from './rules.js';
import type { CountersRead, RequestTotals, RunCounters } from './types.js';
import type { CompClaimAnswer, CompensationRow, AnswerAnswer, AskAnswer, CallEnding, CallRow, CallState, ClaimAnswer, DecideCallInput, EndAnswer, LateReport, LoopChain, RunAnswer, RunCallRow, QuestionKind, QuestionRow, RunTaintRow, SeatState, SettleCallAnswer, ThreadTaintRow } from './types.js';
import { runIdFamilyOf, runRecordPrefix } from '../../run-id-grammar.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
/** THE CALL'S ADDRESS DIGEST (§4.3, as `ops.ts` computes it). */
const callAddressHash = (address: string): Buffer => createHash('sha256').update(address, 'utf8').digest();
const ses = (tx: MongoTx) => ({ session: tx.session });
class Rollback<T> { constructor(readonly answer: T) {} }

/** A `$set` stage of values (STORE_NOW as `$$NOW`, an ExactTime as its Date, every other value a literal). */
const setOf = (values: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = mongoValue(v);
  return out;
};
const json = (v: unknown): unknown => (v === undefined ? null : v);
const none = (v: unknown): unknown => (v === null ? undefined : v);
// The opaque call payloads (result, error, prompt, answer, task spec, late output, compensation result) are the payload
// codec's text (PL132), as today's `mongo-storage.ts` keeps a value (`v: serialize(value)`); the lists and the store's own
// records (declared, override, resolved ids) stay documents.
const pjson = (v: unknown): string | null => payloadJson(v);
const pnone = (v: unknown): unknown => payloadRead(v);

function callOf(x: Doc): CallRow & { subjectId: string | null } {
  const hash = readMongoBytes(x.args_hash);
  return {
    callId: x.call_id, runId: x.run_id ?? null, toolCallId: x.tool_call_id, toolName: x.tool_name, requestRootId: x.request_root_id, subjectId: x.subject_id ?? null,
    state: x.state as CallState, dedupe: x.dedupe, argsHash: hash ? hash.toString('hex') : null, idempotencyKey: x.idempotency_key ?? null,
    claimEpoch: readMongoWhole(x.claim_epoch)!, attempt: readMongoWhole(x.attempt), holdId: x.holder_hold_id ?? null, processId: x.holder_process_id ?? null,
    claimTtlMs: readMongoWhole(x.claim_ttl_ms), renewedAt: readMongoTime(x.renewed_at), startedAt: readMongoTime(x.started_at)!, settledAt: readMongoTime(x.settled_at),
    liveByAge: x.live === true, seatState: x.seat_state as SeatState, seatHolders: Array.isArray(x.seat_holders) ? x.seat_holders : null, ord: readMongoWhole(x.ord), result: pnone(x.result), error: pnone(x.error),
    sideEffect: x.side_effect === true, delegation: x.delegation === true, didNotRun: x.did_not_run ?? null, resolvedCallIds: x.resolved_call_ids ?? null,
    resolvedBy: x.resolved_by ?? null, eventSeq: readMongoWhole(x.event_seq), concludedDead: x.concluded_dead_at !== null && x.concluded_dead_at !== undefined,
    concludedDeadAt: readMongoTime(x.concluded_dead_at), declaredNotDone: none(x.declared_not_done), declaredNotDoneAttempts: readMongoWhole(x.declared_not_done_attempts),
    answers: Array.isArray(x.answers) ? x.answers : null, overruledAnswer: none(x.overruled_answer), priorFailure: none(x.prior_failure),
    sideRecordsDue: x.side_records_due === true, sideRecords: none(x.side_records), override: none(x.override),
  };
}

/** The fields a write that REPLACES the row sets for its history (rules.ts `historyOver`), as sql.ts `historySet`. */
function historySet(row: Pick<CallRow, 'answers' | 'declaredNotDone' | 'declaredNotDoneAttempts'>, overrule: boolean): Record<string, unknown> {
  const h = historyOver(row, overrule);
  return { answers: json(h.answers), declared_not_done: null, declared_not_done_attempts: null, ...(overrule ? { overruled_answer: json(h.overruled) } : {}) };
}

export interface RunState { epoch: number; final: boolean; canceled: boolean; compensated: boolean; nextOrd: number; suspended: number; outcome: string | null; admitted: boolean; status: RunStatus; owner: SideOwner }
async function runIn(tx: MongoTx, orgId: string, runId: string, mode: 'shared' | 'exclusive'): Promise<RunState | undefined> {
  const r = (await mongoLockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode })) as Doc | null;
  if (!r) return undefined;
  const outcome = r.outcome ?? null;
  const suspended = readMongoWhole(r.suspended_count)!;
  const canceled = canceledRow(r.canceled_at, outcome);
  return {
    epoch: readMongoWhole(r.attempt_epoch)!, final: canceled || outcome === 'completed', canceled, compensated: r.compensated_at !== null && r.compensated_at !== undefined, nextOrd: readMongoWhole(r.next_ord)!, suspended, outcome, admitted: r.admitted_at !== null && r.admitted_at !== undefined, status: deriveStatus(outcome, suspended, r.admitted_at !== null && r.admitted_at !== undefined),
    owner: { ownerKind: r.owner_kind, subjectId: r.subject_id ?? null },
  };
}

async function callIn(tx: MongoTx, orgId: string, callId: string, mode: 'shared' | 'exclusive') {
  const r = await mongoLockedRead(tx, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode });
  return r ? callOf(r) : undefined;
}

async function update(tx: MongoTx, table: string, filter: Doc, set: Record<string, unknown>): Promise<number> {
  const r = await tx.coll(table).updateOne(filter, [{ $set: setOf(set) }], ses(tx));
  return r.matchedCount;
}

export async function moveTotalsIn(tx: MongoTx, orgId: string, root: string, seats: number, succeeded: number): Promise<void> {
  if (seats === 0 && succeeded === 0) return;
  tx.locks.note('request_totals', [orgId, root], 'exclusive');
  await tx.coll('request_totals').updateOne({ org_id: orgId, request_root_id: root }, { $inc: { seats: lng(seats), succeeded_tool_calls: lng(succeeded) } }, ses(tx));
}

export async function flipSeatIn(tx: MongoTx, orgId: string, row: Pick<CallRow, 'callId' | 'requestRootId' | 'seatState'>, counts: boolean): Promise<boolean> {
  const f = seatFlip(row.seatState, counts);
  if (!f) return false;
  // Every flip leaves `held`: no pass holds the seat after it (`seat_holders` null).
  if ((await update(tx, 'tool_calls', { org_id: orgId, call_id: row.callId, seat_state: row.seatState }, { seat_state: f.to, seat_holders: null })) !== 1) return false;
  await moveTotalsIn(tx, orgId, row.requestRootId, f.seats, f.succeeded);
  return f.to === 'counted';
}

/** The seat's holders written as a plain list (no pipeline: a token is never read as an expression). */
async function setHoldersIn(tx: MongoTx, orgId: string, callId: string, holders: readonly string[]): Promise<void> {
  await tx.coll('tool_calls').updateOne({ org_id: orgId, call_id: callId, seat_state: 'held' }, { $set: { seat_holders: [...holders] } }, ses(tx));
}

/** The end of ONE PASS with no count: as sql.ts `passEndsIn`. */
export async function passEndsIn(tx: MongoTx, orgId: string, row: Pick<CallRow, 'callId' | 'requestRootId' | 'seatState' | 'seatHolders'>, token: string | undefined): Promise<boolean> {
  if (token !== undefined && row.seatState === 'held' && row.seatHolders && row.seatHolders.length > 0) {
    const rest = row.seatHolders.filter((x) => x !== token);
    if (rest.length > 0) {
      if (rest.length !== row.seatHolders.length) await setHoldersIn(tx, orgId, row.callId, rest);
      return false;
    }
  }
  await flipSeatIn(tx, orgId, row, false);
  await deleteSlotIn(tx, orgId, row.requestRootId, row.callId);
  return true;
}

export async function deleteSlotIn(tx: MongoTx, orgId: string, root: string, callId: string): Promise<void> {
  tx.locks.note('request_slots', [orgId, root, callId], 'exclusive');
  await tx.coll('request_slots').deleteOne({ org_id: orgId, request_root_id: root, holder_call_id: callId }, ses(tx));
}

/** A call's own result settles it: a run parked on THIS call is woken in the same transaction (see sql.ts `wakeParkedOnCallIn`). */
export async function wakeParkedOnCallIn(tx: MongoTx, orgId: string, runId: string, toolCallId: string): Promise<void> {
  const w = await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId, exec_status: 'parked', awaits_call_id: toolCallId },
    [{ $set: { awaits_woken: literal(true), awaits_next_at: '$$NOW', last_activity_at: '$$NOW' } }], ses(tx));
  if (w.matchedCount === 1) await recordRunChangeInMongo(tx, orgId, runId);
}

/** See sql.ts `leaveSuspendedIn`: `last_activity_at` is the server's clock, or `atMs` (a retention pass's `now`). */
export async function leaveSuspendedIn(tx: MongoTx, orgId: string, runId: string, run: RunState, call?: { toolCallId: string; wake?: boolean; atMs?: number }): Promise<void> {
  if (call) await closeQuestionsIn(tx, orgId, runId, call.toolCallId);
  const wake = call?.wake ? { awaits_next_at: { $cond: [{ $eq: ['$exec_status', 'parked'] }, '$$NOW', '$awaits_next_at'] } } : {};
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId, $expr: { $gt: ['$suspended_count', { $ifNull: ['$waiting_children', 0] }] } },
    [{ $set: { suspended_count: { $subtract: ['$suspended_count', lng(1)] }, last_activity_at: { $cond: [{ $eq: [{ $ifNull: ['$ended_at', null] }, null] }, call?.atMs !== undefined ? new Date(Math.trunc(call.atMs)) : '$$NOW', '$last_activity_at'] }, ...wake } }, { $set: { status: mongoStatusExpr } }], ses(tx));
  const to = deriveStatus(run.outcome, Math.max(0, run.suspended - 1), run.admitted);
  await moveRunCountInMongo(tx, orgId, runId, run.status, to);
  if (run.status === 'suspended' && to !== 'suspended') await relistIn(tx, orgId, runId, false);
  await recordRunChangeInMongo(tx, orgId, runId);
}

export async function closeQuestionsIn(tx: MongoTx, orgId: string, runId: string, toolCallId: string): Promise<void> {
  tx.locks.note('questions', [orgId, runId, toolCallId], 'exclusive');
  await tx.coll('questions').updateMany({ org_id: orgId, run_id: runId, call_id: toolCallId, status: { $in: ['pending', 'answered'] } }, { $set: { status: 'closed', listed: false } }, ses(tx));
}

/** `listed` per LD8 on the run's questions, when the run moves into or out of `suspended`. */
export async function relistIn(tx: MongoTx, orgId: string, runId: string, suspended: boolean): Promise<void> {
  await tx.coll('questions').updateMany({ org_id: orgId, run_id: runId },
    [{ $set: { listed: { $and: [{ $in: ['$status', ['pending', 'answered']] }, { $ne: ['$kind', 'nested'] }, { $or: [{ $eq: ['$kind', 'outcome'] }, suspended] }] } } }], ses(tx));
}

const isOwn = (row: CallRow | undefined, h: { claimEpoch: number; holdId: string }): row is CallRow =>
  row !== undefined && (row.state === 'running' || row.state === 'suspended') && row.claimEpoch === h.claimEpoch && row.holdId === h.holdId && row.declaredNotDone === undefined;

/**
 * A windowed call's holder is still its own: THE ROW it took names its hold, `running`, and no person said "it did not
 * run" (W26). A shared read on MongoDB is the `fence` write (window-mongo's `shared-fenced`): a renewal, a takeover or an
 * ending of THE ROW conflicts with this transaction.
 */
async function holdsWindowInMongo(q: MongoTx, keys: KeyRing, orgId: string, k: WindowKey, h: { holdId: string }): Promise<boolean> {
  const key = { org_id: orgId, kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: mongoBytes(keys.claimDigest(k.digest)) };
  q.locks.note('call_claims', Object.values(key), 'shared');
  const x = await q.coll('call_claims').findOneAndUpdate(key, mongoFenceUpdate(), { session: q.session, returnDocument: 'after' });
  return x !== null && x.state === 'running' && x.holder_hold_id === h.holdId && (x.declared_not_done ?? null) === null;
}

function newCallDoc(runId: string, c: GatedFacts, v: Record<string, unknown>): Record<string, unknown> {
  return {
    run_id: runId, request_root_id: c.requestRootId, call_address: c.callAddress, tool_call_id: c.toolCallId, subject_id: c.subjectId ?? null, tool_name: c.toolName,
    args_hash: mongoBytes(c.argsHash), dedupe: 'call', idempotency_key: c.idempotencyKey ?? null, side_effect: c.sideEffect, delegation: c.delegation,
    seat_state: 'none', started_at: STORE_NOW, window_pointed: false, ...v,
  };
}

function endingSet(row: Pick<CallRow, 'runId' | 'toolCallId'>, e: CallEnding): Record<string, unknown> {
  const lists = LISTED.has(e.state) ? { resolved_call_ids: [row.toolCallId], resolved_by: [{ runId: row.runId, toolCallId: row.toolCallId }] } : { resolved_call_ids: null, resolved_by: null };
  if (e.state === 'failed') return { state: 'failed', error: pjson(e.error), result: null, did_not_run: e.didNotRun === true ? true : null, settled_at: STORE_NOW, ...lists };
  return { state: e.state, result: pjson(e.result), error: null, did_not_run: null, settled_at: STORE_NOW, ...lists };
}

const liveExpr = {
  $and: [{ $eq: ['$state', 'running'] }, { $ne: [{ $ifNull: ['$holder_hold_id', null] }, null] }, { $ne: [{ $ifNull: ['$renewed_at', null] }, null] },
    { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }],
};

export function mongoToolCalls(engine: MongoEngine, keys: KeyRing): ToolCallsImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (tx: MongoTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });
  /** The loop chain's four fields of the run's document, a plain read (undefined: no run). */
  const readChainOf = async (orgId: string, runId: string): Promise<LoopChain | undefined> => {
    const x = await c('runs').findOne({ org_id: orgId, run_id: runId });
    if (!x) return undefined;
    const h = readMongoBytes(x.loop_last_args_hash);
    return { lastTool: x.loop_last_tool ?? null, lastArgsHash: h ? h.toString('hex') : null, repeats: readMongoWhole(x.loop_repeats)!, reflected: x.loop_reflected === true };
  };
  const ownFilter = (orgId: string, h: { callId: string; claimEpoch: number; holdId: string }) => ({ org_id: orgId, call_id: h.callId, claim_epoch: lng(h.claimEpoch), holder_hold_id: h.holdId, state: { $in: ['running', 'suspended'] }, declared_not_done: null });
  const appendIn = (q: MongoTx, orgId: string, runId: string, seq: number, payload: string) =>
    mongoFirstWins(q, { table: 'run_events', key: { org_id: orgId, run_id: runId, seq: lng(seq) }, values: { v: lng(1), payload, created_at: STORE_NOW } });
  const lateIn = async (q: MongoTx, orgId: string, row: CallRow & { subjectId: string | null }, attempt: number, outcome: 'succeeded' | 'failed', output: unknown): Promise<string> => {
    const reportId = randomUUID();
    await mongoFirstWins(q, { table: 'tool_call_late_reports', key: { org_id: orgId, report_id: reportId }, values: {
      call_id: row.callId, attempt: lng(attempt), outcome, result: outcome === 'succeeded' ? pjson(output) : null, same_as_settled: outcome === 'succeeded' ? sameAsSettled(row, output) : null,
      reported_at: STORE_NOW, run_id: row.runId, subject_id: row.subjectId,
    } });
    return reportId;
  };
  const totalsInsert = (q: MongoTx, orgId: string, root: string, seats: number, version: number) => mongoFirstWins(q, { table: 'request_totals', key: { org_id: orgId, request_root_id: root }, values: {
    total_tokens: lng(0), cost_usd: mongoMoney(nanoToMoney(0n)), succeeded_tool_calls: lng(0), seats: lng(seats), slot_version: lng(version),
  } });

  const compRead = async (q: MongoTx | undefined, orgId: string, callId: string): Promise<CompensationRow | undefined> => {
    const [x] = await c('tool_calls').aggregate([{ $match: { org_id: orgId, call_id: callId } }, { $limit: 1 },
      { $addFields: { fresh: { $and: [{ $eq: ['$comp_state', 'running'] }, { $gte: [{ $add: ['$comp_started_at', 30_000] }, '$$NOW'] }] } } }], q ? ses(q) : {}).toArray();
    return x ? { state: x.comp_state ?? null, fresh: x.fresh === true, claimEpoch: readMongoWhole(x.comp_claim_epoch), attempts: readMongoWhole(x.comp_attempts), providerKey: x.comp_provider_key ?? null, idempotencyKey: x.idempotency_key ?? null } : undefined;
  };

  type Start = { go: false; answer: { outcome: 'no-run' | 'stale' | 'ended' } | { outcome: 'busy'; row: CallRow } } | { go: true; run: RunState; row: (CallRow & { subjectId: string | null }) | undefined };
  /** A gate-3 decision's start (today `decide`): the run's row FOR UPDATE, THE RUN'S FENCE, no final ending, the call's row as read. */
  const decisionStart = async (q: MongoTx, orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; over?: { state: string; claimEpoch: number } }): Promise<Start> => {
    const run = await runIn(q, orgId, i.runId, 'exclusive');
    if (!run) return { go: false, answer: { outcome: 'no-run' } };
    if (run.epoch !== i.attemptEpoch) return { go: false, answer: { outcome: 'stale' } };
    if (run.final) return { go: false, answer: { outcome: 'ended' } };
    const row = await callIn(q, orgId, i.call.callId, 'exclusive');
    if (row && !isSeatOnly(row) && !(i.over && i.over.state === row.state && i.over.claimEpoch === row.claimEpoch)) return { go: false, answer: { outcome: 'busy', row } };
    return { go: true, run, row };
  };
  /** A decision written over no record (the call's first write, `ord` taken) or over the row as read; its own lists. */
  const decideIn = async (q: MongoTx, orgId: string, run: RunState, runId: string, row: CallRow | undefined, call: GatedFacts, set: { state: DecideCallInput['state']; result: unknown }): Promise<number> => {
    const ord = row?.ord ?? run.nextOrd + 1;
    const values = { state: set.state, result: set.result, settled_at: STORE_NOW, resolved_call_ids: [call.toolCallId], resolved_by: [{ runId, toolCallId: call.toolCallId }] };
    if (!row) await mongoFirstWins(q, { table: 'tool_calls', key: { org_id: orgId, call_id: call.callId }, values: newCallDoc(runId, call, { ...values, claim_epoch: lng(0), ord: lng(ord) }) });
    else if ((await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) }, { ...values, ...historySet(row, false), ord: lng(ord) })) !== 1) throw new Rollback({ outcome: 'busy', row });
    const counted = row === undefined || row.ord === null;
    if (counted) await c('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { next_ord: literal(lng(ord)), tool_calls: { $add: ['$tool_calls', lng(1)] }, last_activity_at: '$$NOW' } }], ses(q));
    if (row) await flipSeatIn(q, orgId, row, false);
    // The feed LAST (P5-12): `tool_calls` moved (a shown column), or the suspended count with it.
    if (row?.state === 'suspended') await leaveSuspendedIn(q, orgId, runId, run, { toolCallId: row.toolCallId });
    else if (counted) await recordRunChangeInMongo(q, orgId, runId);
    return ord;
  };

  /** The call's row under its lock, with THE HOLDER IS ALIVE by the store's clock (`liveByAge`). */
  const liveCallIn = async (q: MongoTx, orgId: string, callId: string): Promise<CallRow | undefined> => {
    if (!(await callIn(q, orgId, callId, 'exclusive'))) return undefined;
    const [x] = await c('tool_calls').aggregate([{ $match: { org_id: orgId, call_id: callId } }, { $limit: 1 }, { $addFields: { live: liveExpr } }], ses(q)).toArray();
    return x ? callOf(x) : undefined;
  };

  /** A person's "no" standing for the call: its latest approval question answered no (a `suspended` row), or a kept "no" over an attempt answered "it did not run". */
  const standingNo = async (q: MongoTx, orgId: string, runId: string, row: CallRow, callAddress: string): Promise<boolean> => {
    const h = callAddressHash(callAddress);
    if (row.state === 'suspended') {
      const [x] = await c('questions').find({ org_id: orgId, run_id: runId, call_address_hash: mongoBytes(h), kind: { $nin: [...NOT_APPROVAL_KINDS] } }, ses(q)).sort({ question_no: -1 }).limit(1).toArray();
      return x !== undefined && x.status === 'answered' && x.answer_decision === false;
    }
    if (row.declaredNotDone === undefined || row.declaredNotDone === null) return false;
    return (await c('call_denials').findOne({ org_id: orgId, run_id: runId, call_address_hash: mongoBytes(h) }, ses(q))) !== null;
  };

  const impl: Omit<ToolCallsImpl, 'window'> = {
    // The run's row read first (see sql.ts): a run that is gone takes no event.
    appendRunEvent: (orgId, runId, seq, payload) => tx('toolCalls.appendRunEvent', async (q) => {
      if (!(await runIn(q, orgId, runId, 'shared'))) return 'lost' as const;
      return (await appendIn(q, orgId, runId, seq, payload)) === 'inserted' ? 'appended' as const : 'lost' as const;
    }),

    takeSeat: (orgId, i) => tx('toolCalls.takeSeat', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      if (run.final) return { outcome: 'ended' };
      await mongoFirstWins(q, { table: 'tool_calls', key: { org_id: orgId, call_id: i.call.callId }, values: newCallDoc(i.runId, i.call, { state: 'running', claim_epoch: lng(0) }) });
      // The pass's token registers on the seat it takes or finds held (`seat_holders`), under the call row's lock.
      const mine = i.passToken === null ? undefined : await callIn(q, orgId, i.call.callId, 'exclusive');
      if (mine && mine.seatState === 'held' && mine.state !== 'canceled') {
        // A seat held by a pass that registered no token (unknown holders) stays so: no release may free it.
        if (mine.seatHolders && !mine.seatHolders.includes(i.passToken!)) await setHoldersIn(q, orgId, i.call.callId, [...mine.seatHolders, i.passToken!]);
        return { outcome: 'kept' };
      }
      if ((await update(q, 'tool_calls', { org_id: orgId, call_id: i.call.callId, seat_state: 'none', state: { $ne: 'canceled' } }, { seat_state: 'held' })) !== 1) return { outcome: 'kept' };
      if (i.passToken !== null) await setHoldersIn(q, orgId, i.call.callId, [i.passToken]);
      const root = i.call.requestRootId;
      // A refusal is decided on the transaction's snapshot and writes nothing to the request's totals: a MongoDB write
      // conflict is a rollback, not a wait, so N takers past the ceiling that each incremented the one document would
      // roll one another back about N times. The snapshot is taken inside this call, so the refusal is ordered at it
      // (a seat freed after it is a later event); a taker the snapshot leaves room for still increments, and the
      // conflict on that increment keeps the ceiling exact.
      const seen = await c('request_totals').findOne({ org_id: orgId, request_root_id: root }, ses(q));
      if (seen && readMongoWhole(seen.succeeded_tool_calls)! + readMongoWhole(seen.seats)! + 1 > i.maxToolCalls) throw new Rollback({ outcome: 'refused' });
      q.locks.note('request_totals', [orgId, root], 'exclusive');
      let after = await c('request_totals').findOneAndUpdate({ org_id: orgId, request_root_id: root }, { $inc: { seats: lng(1) } }, { returnDocument: 'after', ...ses(q) });
      if (!after) {
        if (!i.placeholderRoot) throw new Rollback({ outcome: 'no-request' });
        await totalsInsert(q, orgId, root, 1, 0);
        after = { succeeded_tool_calls: 0, seats: 1 };
      }
      if (readMongoWhole(after.succeeded_tool_calls)! + readMongoWhole(after.seats)! > i.maxToolCalls) throw new Rollback({ outcome: 'refused' });
      return { outcome: 'taken' };
    }),

    takeSlot: (orgId, i) => tx('toolCalls.takeSlot', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      q.locks.note('request_totals', [orgId, i.requestRootId], 'exclusive');
      const u = await c('request_totals').updateOne({ org_id: orgId, request_root_id: i.requestRootId }, { $inc: { slot_version: lng(1) } }, ses(q));
      if (u.matchedCount === 0) {
        if (!i.placeholderRoot) throw new Rollback({ outcome: 'no-request' });
        await totalsInsert(q, orgId, i.requestRootId, 0, 1);
      }
      q.locks.note('request_slots', [orgId, i.requestRootId], 'exclusive');
      await c('request_slots').deleteMany({ org_id: orgId, request_root_id: i.requestRootId, $expr: { $lte: ['$expires_at', '$$NOW'] } }, ses(q));
      const n = await c('request_slots').countDocuments({ org_id: orgId, request_root_id: i.requestRootId, holder_call_id: { $ne: i.callId } }, ses(q));
      if (n >= i.maxConcurrency) throw new Rollback({ outcome: 'full' });
      q.locks.note('request_slots', [orgId, i.requestRootId, i.callId], 'exclusive');
      await c('request_slots').updateOne({ org_id: orgId, request_root_id: i.requestRootId, holder_call_id: i.callId },
        [{ $set: { org_id: literal(orgId), request_root_id: literal(i.requestRootId), holder_call_id: literal(i.callId), run_id: literal(i.runId), taken_at: '$$NOW', expires_at: { $add: ['$$NOW', i.claimTtlMs] } } }],
        { upsert: true, ...ses(q) });
      return { outcome: 'taken' };
    }),

    takeClaim: (orgId, i) => tx('toolCalls.takeClaim', async (q): Promise<ClaimAnswer> => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      // A CONDEMNED RUN takes no claim (as sql.ts): the run's document is fenced above (exclusive), so the condemnation's
      // write of `compensated_at` conflicts with this take and one of them runs again.
      if (run.compensated || (runIdFamilyOf(i.runId) === 'task' && (await c('tool_calls').findOne({ org_id: orgId, task_run_id: i.runId, task_condemned_at: { $ne: null } }, ses(q))) !== null)) {
        return { outcome: 'condemned' };
      }
      const row = await callIn(q, orgId, i.call.callId, 'exclusive');
      if (run.final) {
        if (row && !ANSWERS.has(row.state) && row.state !== 'canceled' && !(row.state === 'running' && row.holdId !== null)) {
          await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) }, { state: 'canceled', settled_at: STORE_NOW });
          await flipSeatIn(q, orgId, row, false);
          await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
          if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
        }
        return { outcome: 'ended' };
      }
      const takesOver = row !== undefined && !isSeatOnly(row);
      if (takesOver && !(i.over && i.over.state === row.state && i.over.claimEpoch === row.claimEpoch)) return { outcome: 'busy', row };
      // A PERSON'S STANDING "NO" FENCES THE TAKEOVER (as sql.ts): the answer and this take serialize on the run's document.
      if (takesOver && i.refusal !== null && (await standingNo(q, orgId, i.runId, row, i.call.callAddress))) {
        return { outcome: 'refused', ord: await decideIn(q, orgId, run, i.runId, row, i.call, { state: 'denied', result: i.refusal }) };
      }
      const attempt = nextAttempt(row);
      const ord = row?.ord ?? run.nextOrd + 1;
      const claim = {
        state: 'running', holder_hold_id: i.holdId, holder_process_id: i.processId, claim_ttl_ms: lng(i.claimTtlMs), attempt: lng(attempt), renewed_at: STORE_NOW,
        settled_at: null, result: null, error: null, did_not_run: null, concluded_dead_at: null, declared_not_done: null, declared_not_done_attempts: null,
        resolved_call_ids: null, resolved_by: null, event_seq: null, ord: lng(ord),
        // The attempt's planned side records, as today's running stamp carries them (a takeover's own plan, or none).
        side_records: i.sideRecords === null ? null : JSON.parse(i.sideRecords),
      };
      const epoch = (row?.claimEpoch ?? 0) + 1;
      if (!row) {
        await mongoFirstWins(q, { table: 'tool_calls', key: { org_id: orgId, call_id: i.call.callId }, values: newCallDoc(i.runId, i.call, { ...claim, claim_epoch: lng(1) }) });
      } else {
        const n = await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) },
          { ...claim, ...historySet(row, false), claim_epoch: lng(epoch), idempotency_key: row.idempotencyKey ?? i.call.idempotencyKey ?? null });
        if (n !== 1) return { outcome: 'busy', row };
      }
      if (row === undefined || row.ord === null) {
        await c('runs').updateOne({ org_id: orgId, run_id: i.runId }, [{ $set: { next_ord: literal(lng(ord)), tool_calls: { $add: ['$tool_calls', lng(1)] }, last_activity_at: '$$NOW' } }], ses(q));
      }
      if (row?.state === 'suspended') {
        await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
      } else if (row === undefined || row.ord === null) {
        // The first write moves `tool_calls` on the run's row: the feed records the change (THE RULE, P5-12), last.
        await recordRunChangeInMongo(q, orgId, i.runId);
      }
      return { outcome: 'taken', ord, holder: { callId: i.call.callId, claimEpoch: epoch, holdId: i.holdId, attempt }, ...(row ? { prior: row } : {}) };
    }),

    renewClaim: (orgId, i) => tx('toolCalls.renewClaim', async (q) => {
      if (!(await runIn(q, orgId, i.runId, 'shared'))) {
        if (!i.sides?.length) return { outcome: 'no-run' };
        return (await renewOutlivedInMongo(q, keys, orgId, i.holder.holdId, i.sides)) > 0 ? { outcome: 'outlived' } : { outcome: 'no-run' };
      }
      q.locks.note('tool_calls', [orgId, i.holder.callId], 'exclusive');
      const doc = await c('tool_calls').findOneAndUpdate(ownFilter(orgId, i.holder), [{ $set: { renewed_at: '$$NOW', concluded_dead_at: null } }], { returnDocument: 'after', ...ses(q) });
      if (!doc) return { outcome: 'lost' };
      if (i.sides?.length) await renewSidesInMongo(q, keys, orgId, i.holder, i.sides);
      if (i.slotRequestRootId !== undefined) {
        const key = { org_id: orgId, request_root_id: i.slotRequestRootId, holder_call_id: i.holder.callId };
        q.locks.note('request_slots', Object.values(key), 'exclusive');
        const ttl = readMongoWhole(doc.claim_ttl_ms) ?? 0;
        const s = await c('request_slots').updateOne(key, [{ $set: { expires_at: { $add: ['$$NOW', ttl] } } }], ses(q));
        if (s.matchedCount === 0) await c('request_slots').updateOne(key, [{ $set: { ...setOf(key), run_id: literal(i.runId), taken_at: '$$NOW', expires_at: { $add: ['$$NOW', ttl] } } }], { upsert: true, ...ses(q) });
      }
      return { outcome: 'renewed' };
    }),

    async endCall(orgId, i): Promise<EndAnswer> {
      const succeeded = i.ending.state === 'succeeded';
      const isLiveSide = i.isLiveSide ?? ((r: { liveByAge: boolean }) => r.liveByAge);
      const fact = await tx('toolCalls.endCall', async (q): Promise<EndAnswer | 'miss'> => {
        const run = await runIn(q, orgId, i.runId, 'exclusive');
        if (!run) {
          if (!i.sides?.length) return { outcome: 'no-run' };
          return { outcome: 'no-run', outlived: await settleOutlivedInMongo(q, keys, orgId, i.holder.holdId, i.sides, succeeded) };
        }
        const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
        if (!isOwn(row, i.holder)) return 'miss';
        let sides: SideOutcome[] | undefined;
        if (succeeded && i.sides?.length) sides = await successSidesInMongo(q, keys, orgId, row.callId, i.sides, run.owner, isLiveSide);
        if ((await update(q, 'tool_calls', ownFilter(orgId, i.holder), endingSet(row, i.ending))) !== 1) throw new Rollback('miss');
        if (!succeeded && i.sides?.length && !i.keepSides) sides = await giveBackSidesInMongo(q, keys, orgId, i.holder, i.runId, i.sides.filter((s) => s.kind !== 'sem'));
        if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId, wake: true });
        await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
        // A count is the call's; an end with no count ends this pass only (`passEndsIn`).
        let counted = false;
        if (countable(i.ending, row)) {
          counted = await flipSeatIn(q, orgId, row, true);
          await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
        } else await passEndsIn(q, orgId, row, i.holder.holdId);
        return { outcome: 'written', counted, ...(sides ? { sides } : {}) };
      });
      if (fact !== 'miss') return fact;
      const output = i.ending.state === 'succeeded' ? i.ending.result : undefined;
      for (let round = 0; round < 3; round++) {
        const seen = await impl.readCall(orgId, { callId: i.holder.callId });
        if (!seen) return { outcome: 'lost' };
        const late = (): Promise<EndAnswer> => tx('toolCalls.endCall', async (q): Promise<EndAnswer> => {
          if (!(await runIn(q, orgId, i.runId, 'exclusive'))) return { outcome: 'no-run' };
          const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
          if (!row) return { outcome: 'lost' };
          const reportId = await lateIn(q, orgId, row, i.holder.attempt, i.ending.state === 'succeeded' ? 'succeeded' : 'failed', output);
          await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
          const counted = row.seatState !== 'counted' ? await flipSeatIn(q, orgId, row, true) : false;
          return { outcome: 'late', reportId, counted };
        });
        if (i.ending.state !== 'succeeded') return countable(i.ending, seen) ? late() : { outcome: 'lost' };
        const live = seen.state === 'running' && seen.holdId !== null && (i.isLive ? await i.isLive(seen) : seen.liveByAge);
        if (ANSWERS.has(seen.state) || live) return late();
        const over = await tx('toolCalls.endCall', async (q): Promise<EndAnswer | 'again'> => {
          const run = await runIn(q, orgId, i.runId, 'exclusive');
          if (!run) return { outcome: 'no-run' };
          const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
          if (!row) return { outcome: 'lost' };
          if (row.state !== seen.state || row.claimEpoch !== seen.claimEpoch) return 'again';
          const sides = i.sides?.length ? await successSidesInMongo(q, keys, orgId, row.callId, i.sides, run.owner, isLiveSide) : undefined;
          if ((await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: seen.state, claim_epoch: lng(seen.claimEpoch) }, { ...endingSet(row, i.ending), ...historySet(row, true) })) !== 1) throw new Rollback('again');
          if (seen.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId, wake: true });
          await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
          return { outcome: 'written-over', counted: await flipSeatIn(q, orgId, row, countable(i.ending, row)), ...(sides ? { sides } : {}) };
        });
        if (over !== 'again') return over;
      }
      return { outcome: 'lost' };
    },

    recordSettledEvent: (orgId, i) => tx('toolCalls.recordSettledEvent', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.eventSeq !== null) return { outcome: 'already' };
      if ((await appendIn(q, orgId, i.runId, i.seq, i.payload)) === 'existed') throw new Rollback({ outcome: 'lost' });
      await update(q, 'tool_calls', { org_id: orgId, call_id: i.callId }, { event_seq: lng(i.seq) });
      if ((row.state === 'succeeded' && !row.delegation) || (row.state === 'failed' && row.sideEffect)) {
        await c('runs').updateOne({ org_id: orgId, run_id: i.runId }, [{ $set: { succeeded_tool_calls: { $add: ['$succeeded_tool_calls', lng(1)] }, last_activity_at: '$$NOW' } }], ses(q));
        await recordRunChangeInMongo(q, orgId, i.runId);
      }
      return { outcome: 'appended' };
    }),

    giveBack: (orgId, i) => tx('toolCalls.giveBack', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
      if (!row || row.state !== 'running' || !isOwn(row, i.holder)) return { outcome: 'lost' };
      const p = i.prior && i.prior.state !== 'given_back' && !isSeatOnly(i.prior) ? i.prior : undefined;
      const back: Record<string, unknown> = run.final ? { state: 'canceled', settled_at: STORE_NOW }
        : p ? {
          state: p.state, attempt: p.attempt === null ? null : lng(p.attempt), result: pjson(p.result), error: pjson(p.error), did_not_run: p.didNotRun,
          resolved_call_ids: p.resolvedCallIds, resolved_by: p.resolvedBy, settled_at: p.settledAt, declared_not_done: json(p.declaredNotDone),
          side_records: json(p.sideRecords),
          // VERBATIM (W14), as sql.ts: the prior attempt's own lease and history.
          holder_hold_id: p.holdId, holder_process_id: p.processId, claim_ttl_ms: p.claimTtlMs === null ? null : lng(p.claimTtlMs), renewed_at: p.renewedAt,
          concluded_dead_at: p.concludedDeadAt, declared_not_done_attempts: p.declaredNotDoneAttempts === null ? null : lng(p.declaredNotDoneAttempts),
          answers: p.answers ?? null, overruled_answer: json(p.overruledAnswer), prior_failure: json(p.priorFailure), side_records_due: p.sideRecordsDue ? true : null,
        }
          : { state: 'given_back', settled_at: STORE_NOW };
      if ((await update(q, 'tool_calls', { ...ownFilter(orgId, i.holder), state: 'running' }, back)) !== 1) return { outcome: 'lost' };
      if (i.sides?.length) await giveBackSidesInMongo(q, keys, orgId, i.holder, i.runId, i.sides);
      await passEndsIn(q, orgId, row, run.final ? undefined : i.holder.holdId);
      return { outcome: run.final ? 'canceled' : 'given-back' };
    }),

    decideCall: (orgId, i) => tx('toolCalls.decideCall', async (q) => {
      const pre = await decisionStart(q, orgId, i);
      if (!pre.go) return pre.answer;
      return { outcome: 'decided', ord: await decideIn(q, orgId, pre.run, i.runId, pre.row, i.call, { state: i.state, result: i.result }) };
    }),

    concludeDead: (orgId, i) => tx('toolCalls.concludeDead', async (q) => {
      // As sql.ts: over the claim as read, its renewal stamp included (a renewal since the read refuses).
      const n = await update(q, 'tool_calls', { org_id: orgId, call_id: i.callId, state: 'running', claim_epoch: lng(i.claimEpoch), holder_hold_id: i.holdId, renewed_at: i.renewedAt === null ? null : mongoTime(i.renewedAt), concluded_dead_at: null }, { concluded_dead_at: STORE_NOW });
      return n === 1 ? 'marked' : 'unchanged';
    }),

    markNotRun: (orgId, i) => tx('toolCalls.markNotRun', async (q) => {
      const n = await update(q, 'tool_calls', { org_id: orgId, call_id: i.callId, state: 'failed', claim_epoch: lng(i.claimEpoch), did_not_run: { $ne: true } }, { did_not_run: true });
      return n === 1 ? 'marked' : 'unchanged';
    }),

    settleCall: (orgId, i) => tx('toolCalls.settleCall', async (q): Promise<SettleCallAnswer> => {
      // T-LAD (W4), as sql.ts: the run's document, the call's, its side rows (THE ONE RULE), the seat and the slot.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row) return { outcome: 'gone' };
      if (row.state !== i.judged.state || row.claimEpoch !== i.judged.claimEpoch || row.attempt !== i.judged.attempt || ANSWERS.has(row.state)) return { outcome: 'moved', row };
      // A person's "it did not run" that landed after the judgement (X4): the record is not the one judged.
      if ((row.declaredNotDone === null || row.declaredNotDone === undefined ? null : row.declaredNotDoneAttempts) !== i.judged.declaredNotDoneAttempts) return { outcome: 'moved', row };
      if (row.state === 'running' && row.holdId !== null) {
        // THE HOLDER IS ALIVE by the store's clock, read in this transaction (a locked read carries no `live`).
        const [x] = await c('tool_calls').aggregate([{ $match: { org_id: orgId, call_id: row.callId } }, { $limit: 1 }, { $addFields: { live: liveExpr } }], ses(q)).toArray();
        const seen = { ...row, liveByAge: x?.live === true };
        if (i.isLive ? await i.isLive(seen) : seen.liveByAge) return { outcome: 'moved', row: seen };
      }
      const isLiveSide = i.isLiveSide ?? ((r: { liveByAge: boolean }) => r.liveByAge);
      const sides = i.sides?.length ? await successSidesInMongo(q, keys, orgId, row.callId, i.sides, run.owner, isLiveSide) : undefined;
      const attempt = row.state === 'suspended' ? row.attempt : (row.attempt ?? 1);
      const n = await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) }, {
        ...endingSet(row, { state: 'succeeded', result: undefined }), result: i.result, attempt: attempt === null ? null : lng(attempt),
        prior_failure: i.priorFailure === null ? null : JSON.parse(i.priorFailure), side_records: i.sideRecords === null ? null : JSON.parse(i.sideRecords), ...historySet(row, true),
        ...(i.declaredBy ? { declared_by: i.declaredBy.by, declared_at: STORE_NOW, declared_note: i.declaredBy.note } : {}),
      });
      if (n !== 1) throw new Rollback({ outcome: 'moved', row });
      if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
      // A person's "it ran" (or recover()'s) settles the call: a run parked on it is woken in the same transaction.
      await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
      const counted = await flipSeatIn(q, orgId, row, countable({ state: 'succeeded', result: undefined }, row));
      await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
      return { outcome: 'settled', counted, ...(sides ? { sides } : {}) };
    }),

    settleCallDue: (orgId, i) => tx('toolCalls.settleCallDue', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return 'no-run';
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.state !== 'succeeded' || !row.sideRecordsDue) return 'moved';
      if (i.sides?.length) await successSidesInMongo(q, keys, orgId, row.callId, i.sides, run.owner, i.isLiveSide ?? ((r: { liveByAge: boolean }) => r.liveByAge));
      await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: 'succeeded' }, { side_records_due: null });
      return 'written';
    }),

    releasePass: (orgId, i) => tx('toolCalls.releasePass', async (q) => {
      if (!(await runIn(q, orgId, i.runId, 'shared'))) return 'no-run';
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.seatState !== 'held' || !row.seatHolders || !row.seatHolders.includes(i.passToken)) return 'none';
      const rest = row.seatHolders.filter((x) => x !== i.passToken);
      const claimed = row.state === 'running' && row.holdId !== null && row.holdId !== i.passToken;
      if (rest.length > 0 || claimed) {
        await setHoldersIn(q, orgId, row.callId, rest);
        return 'kept';
      }
      await flipSeatIn(q, orgId, row, false);
      await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
      return 'freed';
    }),

    async readCall(orgId, by) {
      const match = 'callId' in by ? { org_id: orgId, call_id: by.callId } : { org_id: orgId, run_id: by.runId, tool_call_id: by.toolCallId };
      const [x] = await c('tool_calls').aggregate([{ $match: match }, { $limit: 1 }, { $addFields: { live: liveExpr } }]).toArray();
      return x ? callOf(x) : undefined;
    },

    async listRunCalls(orgId, runId): Promise<RunCallRow[]> {
      if (!(await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 } }))) return []; // sql-helpers.ts `whileRunIs`
      const xs = await c('tool_calls').aggregate([{ $match: { $and: [{ org_id: orgId }, { run_id: runId }] } }, { $addFields: { live: liveExpr } }]).toArray();
      return xs.map((x: Doc) => {
        const call = callOf(x);
        const sk = typeof x.source_scope_kind === 'string' ? x.source_scope_kind : null;
        return {
          ...call, windowPointed: x.window_pointed === true,
          source: sk === null ? null : { scopeKind: sk as 'request' | 'thread' | 'org', scopeId: x.source_scope_id, toolName: x.source_tool_name, digest: call.argsHash ?? '' },
        };
      });
    },

    async readLateReports(orgId, callId): Promise<LateReport[]> {
      const xs = await c('tool_call_late_reports').find({ org_id: orgId, call_id: callId }).sort({ reported_at: 1, report_id: 1 }).toArray();
      return xs.map((x: Doc) => ({ reportId: x.report_id, attempt: readMongoWhole(x.attempt), outcome: x.outcome, result: pnone(x.result), sameAsSettled: x.same_as_settled ?? null, reportedAt: readMongoTime(x.reported_at)! }));
    },

    recordTaint: (orgId, i) => tx('toolCalls.recordTaint', async (q) => {
      if (!(await runIn(q, orgId, i.runId, 'exclusive'))) return { run: 'no-run' };
      const values = { at: STORE_NOW, source: i.source, tool_call_id: i.toolCallId, tool_name: i.toolName, reason: i.reason };
      const run = await mongoFirstWins(q, { table: 'run_taints', key: { org_id: orgId, run_id: i.runId, slot: 'first' }, values });
      if (i.threadId === null) return { run: run === 'inserted' ? 'written' : 'kept' };
      const direct = i.source !== 'inherited' ? await mongoFirstWins(q, { table: 'run_taints', key: { org_id: orgId, run_id: i.runId, slot: 'direct' }, values }) : undefined;
      q.locks.note('threads', [orgId, i.threadId], 'exclusive');
      const th = await c('threads').updateOne({ org_id: orgId, thread_id: i.threadId, state: 'live', taint_at: null },
        [{ $set: { taint_at: '$$NOW', taint_source: literal(i.source), taint_tool_call_id: literal(i.toolCallId), taint_tool_name: literal(i.toolName), taint_reason: literal(i.reason) } }], ses(q));
      return { run: run === 'inserted' ? 'written' : 'kept', thread: th.matchedCount === 1 ? 'written' : 'kept', ...(direct ? { direct: direct === 'inserted' ? 'written' as const : 'kept' as const } : {}) };
    }),

    async readTaint(orgId, runId, slot): Promise<RunTaintRow | undefined> {
      const x = await c('run_taints').findOne({ org_id: orgId, run_id: runId, slot });
      if (!x) return undefined;
      return { at: readMongoTime(x.at)!, source: x.source, toolCallId: x.tool_call_id, toolName: x.tool_name, ...(x.reason !== null && x.reason !== undefined ? { reason: x.reason } : {}) };
    },

    claimJudgeSlot: (orgId, runId, slotNo, toolCallId) => tx('toolCalls.claimJudgeSlot', async (q) => {
      if (!(await runIn(q, orgId, runId, 'shared'))) return 'no-run';
      const won = await mongoFirstWins(q, { table: 'judge_slots', key: { org_id: orgId, run_id: runId, slot_no: lng(slotNo) }, values: { tool_call_id: toolCallId, at: STORE_NOW } });
      return won === 'inserted' ? 'claimed' : 'taken';
    }),

    async readThreadTaint(orgId, threadId): Promise<ThreadTaintRow | undefined> {
      const x = await c('threads').findOne({ org_id: orgId, thread_id: threadId });
      if (!x) return undefined;
      const at = readMongoTime(x.taint_at);
      return {
        ...(at ? { mark: { at, source: x.taint_source, toolCallId: x.taint_tool_call_id, toolName: x.taint_tool_name, ...(x.taint_reason !== null && x.taint_reason !== undefined ? { reason: x.taint_reason } : {}) } } : {}),
        ...(Array.isArray(x.taint_prov) ? { provenance: { hashes: x.taint_prov as string[], ...(x.taint_prov_overflow === true ? { overflow: true as const } : {}) } } : {}),
      };
    },

    mergeTaintProvenance: (orgId, threadId, hashes) => tx('toolCalls.mergeTaintProvenance', async (q) => {
      // The thread's document fenced (MONGODB'S FOR UPDATE), its own two fields read and written (R12).
      const row = await mongoLockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive' }) as Doc | null;
      if (!row || row.state !== 'live') return 'no-thread';
      const next = mergedProvenance(Array.isArray(row.taint_prov) ? { hashes: row.taint_prov as string[], overflow: row.taint_prov_overflow === true } : undefined, hashes);
      await c('threads').updateOne({ org_id: orgId, thread_id: threadId, state: 'live' }, [{ $set: { taint_prov: literal(next.hashes), taint_prov_overflow: literal(next.overflow) } }], ses(q));
      return 'merged';
    }),

    readLoopChain: (orgId, runId) => readChainOf(orgId, runId),
    readRunEpoch: async (orgId, runId) => {
      const x = await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { attempt_epoch: 1 } });
      return x ? readMongoWhole(x.attempt_epoch)! : undefined;
    },

    async readCounters(orgId, runId, requestRootId): Promise<CountersRead> {
      // Two plain reads (the run's row, then its request's row): each part is its row as it stands; today's limits
      // read the run's counters and the request's total as two separate gets too.
      const x = await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { request_root_id: 1, model_steps: 1, tool_calls: 1, succeeded_tool_calls: 1, input_tokens: 1, output_tokens: 1, total_tokens: 1, cost_usd: 1 } });
      const root = x ? (x.request_root_id as string) : requestRootId;
      const run: RunCounters | undefined = x ? {
        modelSteps: readMongoWhole(x.model_steps)!, toolCalls: readMongoWhole(x.tool_calls)!, succeededToolCalls: readMongoWhole(x.succeeded_tool_calls)!,
        inputTokens: readMongoWhole(x.input_tokens)!, outputTokens: readMongoWhole(x.output_tokens)!, totalTokens: readMongoWhole(x.total_tokens)!, costUsd: readMongoMoney(x.cost_usd)!,
      } : undefined;
      const q = root === undefined ? null : await c('request_totals').findOne({ org_id: orgId, request_root_id: root });
      const request: RequestTotals | undefined = q ? {
        requestRootId: q.request_root_id as string, totalTokens: readMongoWhole(q.total_tokens)!, costUsd: readMongoMoney(q.cost_usd)!,
        succeededToolCalls: readMongoWhole(q.succeeded_tool_calls)!, seats: readMongoWhole(q.seats)!,
      } : undefined;
      return { ...(run ? { run } : {}), ...(request ? { request } : {}) };
    },

    async recordLoopChain(orgId, i): Promise<LoopChain | undefined> {
      const read = () => readChainOf(orgId, i.runId);
      const bytes = (h: string | null) => (h === null ? null : mongoBytes(Buffer.from(h, 'hex')));
      const write = (cur: LoopChain, next: LoopChain, compare: boolean) => tx('toolCalls.recordLoopChain', async (q) => {
        q.locks.note('runs', [orgId, i.runId], 'exclusive');
        const filter: Doc = { org_id: orgId, run_id: i.runId, ...(compare ? { loop_last_tool: cur.lastTool, loop_last_args_hash: bytes(cur.lastArgsHash), loop_repeats: lng(cur.repeats), loop_reflected: cur.reflected } : {}) };
        const u = await c('runs').updateOne(filter, [{ $set: { loop_last_tool: literal(next.lastTool), loop_last_args_hash: literal(bytes(next.lastArgsHash)), loop_repeats: literal(lng(next.repeats)), loop_reflected: literal(next.reflected) } }], ses(q));
        if (u.matchedCount === 1) await recordRunChangeInMongo(q, orgId, i.runId);
        return u.matchedCount === 1;
      });
      for (let attempt = 0; attempt < CHAIN_CAS_ATTEMPTS; attempt++) {
        const cur = await read();
        if (!cur) return undefined;
        const next = nextChain(cur, i.toolName, i.argsHash, i.status);
        if (await write(cur, next, true)) return next;
      }
      const cur = await read();
      if (!cur) return undefined;
      const next = nextChain(cur, i.toolName, i.argsHash, i.status);
      return (await write(cur, next, false)) ? next : undefined;
    },

    askPerson: (orgId, i) => tx('toolCalls.askPerson', async (q): Promise<AskAnswer> => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      const row = await callIn(q, orgId, i.call.callId, 'exclusive');
      if (i.holder && !isOwn(row, i.holder)) return { outcome: 'lost' };
      if (i.kind !== 'outcome' && run.final) {
        if (row && !ANSWERS.has(row.state) && row.state !== 'canceled' && (i.holder !== undefined || !(row.state === 'running' && row.holdId !== null))) {
          await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) }, { state: 'canceled', settled_at: STORE_NOW });
          await flipSeatIn(q, orgId, row, false);
          await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
          if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
        }
        return { outcome: 'ended' };
      }
      if (!i.holder && row && !isSeatOnly(row) && row.state !== 'suspended' && !(i.over && i.over.state === row.state && i.over.claimEpoch === row.claimEpoch)) return { outcome: 'busy', row };
      const ord = row?.ord ?? run.nextOrd + 1;
      const firstWrite = row === undefined || row.ord === null;
      const cah = mongoBytes(i.callAddressHash);
      const writeRow = async (set: Record<string, unknown>): Promise<boolean> => {
        if (!row) {
          await mongoFirstWins(q, { table: 'tool_calls', key: { org_id: orgId, call_id: i.call.callId }, values: newCallDoc(i.runId, i.call, { ...set, claim_epoch: lng(0), ord: lng(ord) }) });
          return true;
        }
        return (await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) }, { ...set, ...historySet(row, false), ord: lng(ord) })) === 1;
      };
      const takeOrd = async () => {
        if (firstWrite) await c('runs').updateOne({ org_id: orgId, run_id: i.runId }, [{ $set: { next_ord: literal(lng(ord)), tool_calls: { $add: ['$tool_calls', lng(1)] }, last_activity_at: '$$NOW' } }], ses(q));
      };
      // A delegation's proxy question (`nested`) is the child's: no "no" given before it applies (Y10).
      if (i.kind !== 'outcome' && i.kind !== 'nested') {
        q.locks.note('call_denials', [orgId, i.runId, i.callAddressHash.toString('hex')], 'shared');
        if (await c('call_denials').findOne({ org_id: orgId, run_id: i.runId, call_address_hash: cah }, ses(q))) {
          if (!(await writeRow({ state: 'denied', result: i.denial, settled_at: STORE_NOW, resolved_call_ids: [i.call.toolCallId], resolved_by: [{ runId: i.runId, toolCallId: i.call.toolCallId }] }))) return { outcome: 'busy', row: row! };
          await takeOrd();
          if (i.pass === 'gate8' && i.holder && i.sides?.length) await giveBackSidesInMongo(q, keys, orgId, i.holder, i.runId, i.sides);
          if (i.pass === 'gate8' && row) await passEndsIn(q, orgId, row, i.holder?.holdId);
          else if (row) await flipSeatIn(q, orgId, row, false);
          if (i.pass === 'gate8' && !row) await deleteSlotIn(q, orgId, i.call.requestRootId, i.call.callId);
          // The feed LAST (P5-12): the first write moved `tool_calls`, or the suspended count with it.
          if (row?.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
          else if (firstWrite) await recordRunChangeInMongo(q, orgId, i.runId);
          return { outcome: 'denied', ord };
        }
      }
      const again = row?.state === 'suspended';
      if (!(await writeRow({ state: 'suspended', result: i.sentinel }))) return { outcome: 'busy', row: row! };
      await takeOrd();
      if (again) await closeQuestionsIn(q, orgId, i.runId, i.call.toolCallId);
      const to = again ? run.status : deriveStatus(run.outcome, run.suspended + 1, run.admitted);
      q.locks.note('questions', [orgId, i.runId, i.callAddressHash.toString('hex')], 'exclusive');
      const [last] = await c('questions').find({ org_id: orgId, run_id: i.runId, call_address_hash: cah }, ses(q)).sort({ question_no: -1 }).limit(1).toArray();
      const questionNo = (last ? readMongoWhole(last.question_no)! : 0) + 1;
      await mongoFirstWins(q, { table: 'questions', key: { org_id: orgId, run_id: i.runId, call_address_hash: cah, question_no: lng(questionNo) }, values: {
        call_address: i.call.callAddress, question_id: i.questionId, call_id: i.call.toolCallId, subject_id: i.call.subjectId ?? null, kind: i.kind, status: 'pending',
        needs: i.needs, prompt: i.prompt, asked_at: STORE_NOW, created_at: STORE_NOW, listed: i.kind !== 'nested' && (i.kind === 'outcome' || to === 'suspended'),
      } });
      if (row && i.pass === 'gate8') {
        if (i.holder && i.sides?.length) await giveBackSidesInMongo(q, keys, orgId, i.holder, i.runId, i.sides);
        await passEndsIn(q, orgId, row, i.holder?.holdId);
      }
      if (row && i.pass === 'before-claim' && i.kind === 'outcome') await flipSeatIn(q, orgId, row, true);
      if (!again) {
        await c('runs').updateOne({ org_id: orgId, run_id: i.runId },
          [{ $set: { suspended_count: { $add: ['$suspended_count', lng(1)] }, last_activity_at: '$$NOW' } }, { $set: { status: mongoStatusExpr } }], ses(q));
        await moveRunCountInMongo(q, orgId, i.runId, run.status, to);
        if (run.status !== 'suspended' && to === 'suspended') await relistIn(q, orgId, i.runId, true);
        await recordRunChangeInMongo(q, orgId, i.runId);
      } else if (firstWrite) await recordRunChangeInMongo(q, orgId, i.runId);
      return { outcome: 'asked', questionNo, ord };
    }),

    answerQuestion: (orgId, i) => tx('toolCalls.answerQuestion', async (q): Promise<AnswerAnswer> => {
      // The run's document first (it may set `awaits_next_at`), then the call's (§4.4's order): whether the call has run
      // is read under the lock its take writes under.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const own = (await c('tool_calls').findOne({ org_id: orgId, run_id: i.runId, tool_call_id: i.toolCallId }, { projection: { call_id: 1, source_scope_kind: 1, source_scope_id: 1, source_tool_name: 1 }, ...ses(q) })) as Doc | null;
      const row = own ? await liveCallIn(q, orgId, own.call_id) : undefined;
      const windowOf = typeof own?.source_scope_kind === 'string' && row?.argsHash ? { scopeKind: own.source_scope_kind as WindowKey['scopeKind'], scopeId: own.source_scope_id as string, toolName: own.source_tool_name as string, digest: row.argsHash } : undefined;
      const cah = mongoBytes(i.callAddressHash);
      q.locks.note('questions', [orgId, i.runId, i.callAddressHash.toString('hex')], 'exclusive');
      // The approval question the answer names: never an outcome question (time-limit included) nor a delegation's proxy.
      const [cur] = await c('questions').find({ org_id: orgId, run_id: i.runId, call_address_hash: cah, ...(i.questionId !== null ? { question_id: i.questionId } : {}), kind: i.about === 'outcome' ? 'outcome' : { $nin: [...NOT_APPROVAL_KINDS] } }, ses(q)).sort({ question_no: -1 }).limit(1).toArray();
      if (cur?.status === 'void') return { outcome: 'run-ended' };
      if (cur?.status === 'pending' || cur?.status === 'answered') {
        // A question still waiting (its call `suspended`): the answer, or a change of mind; an authorised yes replaces a consent yes.
        const upgrade = i.decision && i.grants === 'approve' && cur.answer_grants === 'confirm';
        if (cur.status === 'answered' && cur.answer_decision === i.decision && !upgrade) return { outcome: 'unchanged' };
        // A windowed call's own row stays `suspended` (its mirror) while the pass its yes released holds THE ROW: that
        // yes is acted on, and a differing answer is the same as one to a call that has run (E7).
        if (cur.status === 'answered' && cur.answer_decision !== i.decision && windowOf && row?.holdId && (await holdsWindowInMongo(q, keys, orgId, windowOf, { holdId: row.holdId }))) return { outcome: 'final' };
        await c('questions').updateOne({ org_id: orgId, run_id: i.runId, call_address_hash: cah, question_no: cur.question_no }, [{ $set: {
          status: 'answered', answer_decision: literal(i.decision), answered_by: literal(i.answeredBy), answered_as: literal(i.answeredAs), answer: literal(i.answer === null ? null : JSON.parse(i.answer)),
          answer_request_hash: literal(i.requestHash === null ? null : mongoBytes(i.requestHash)), answer_grants: literal(i.decision ? i.grants : null), answered_at: '$$NOW',
        } }], ses(q));
        const w = await c('runs').updateOne({ org_id: orgId, run_id: i.runId, exec_status: 'parked' },
          [{ $set: { awaits_next_at: '$$NOW', awaits_woken: { $cond: [{ $eq: ['$awaits_call_id', i.toolCallId] }, true, '$awaits_woken'] }, last_activity_at: '$$NOW' } }], ses(q));
        if (w.matchedCount === 1) await recordRunChangeInMongo(q, orgId, i.runId);
        return { outcome: cur.status === 'answered' ? 'changed' : 'answered' };
      }
      // No question waits (closed, or never asked): a yes is dropped; a "no" to a delegating call's own id is dropped (Y10);
      // a "no" stands while the call has NOT RUN, kept first wins.
      if (i.about === 'outcome') return { outcome: cur ? 'final' : 'dropped' };
      if (i.decision) return { outcome: 'dropped' };
      if (!cur && (i.delegation || row?.delegation === true)) return { outcome: 'dropped' };
      if (callHasRun(row)) return { outcome: 'final' };
      const won = await mongoFirstWins(q, { table: 'call_denials', key: { org_id: orgId, run_id: i.runId, call_address_hash: cah }, values: {
        call_address: i.callAddress, denied_by: i.answeredBy, denied_as: i.answeredAs, actor: i.actor, request_hash: i.requestHash === null ? null : mongoBytes(i.requestHash), at: STORE_NOW,
      } });
      return { outcome: won === 'inserted' ? 'denial-kept' : 'denial-exists' };
    }),

    refuseSuspended: (orgId, i) => tx('toolCalls.refuseSuspended', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return 'no-run';
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.state !== 'suspended') return 'settled';
      const n = await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: 'suspended' },
        { state: 'denied', result: i.result, settled_at: STORE_NOW, resolved_call_ids: [row.toolCallId], resolved_by: [{ runId: row.runId, toolCallId: row.toolCallId }], ...historySet(row, false) });
      if (n !== 1) return 'settled';
      if (i.declined) await insertMarkInMongo(q, keys, orgId, { kind: 'declined', scopeKind: 'request', scopeId: i.declined.requestRootId, toolName: i.declined.toolName, digest: i.declined.digest }, row.callId, row.toolCallId, run.owner);
      await flipSeatIn(q, orgId, row, false);
      await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
      return 'denied';
    }),

    async readQuestions(orgId, runId, cah): Promise<QuestionRow[]> {
      const xs = await c('questions').find({ org_id: orgId, run_id: runId, call_address_hash: mongoBytes(cah) }).sort({ question_no: 1 }).toArray();
      return xs.map((x: Doc) => ({
        questionNo: readMongoWhole(x.question_no)!, questionId: x.question_id, kind: x.kind as QuestionKind, status: x.status, needs: x.needs, listed: x.listed === true,
        decision: x.answer_decision ?? null, prompt: pnone(x.prompt), grants: x.answer_grants ?? null,
        requestHash: readMongoBytes(x.answer_request_hash)?.toString('hex') ?? null, answer: x.answer ?? null,
        answeredBy: typeof x.answered_by === 'string' ? x.answered_by : null, answeredAs: typeof x.answered_as === 'string' ? x.answered_as : null,
      }));
    },

    async readAnswers(orgId, runId): Promise<RunAnswer[]> {
      // An approval question's LATEST answer per question id (a re-ask under the same id answers anew), then the kept "no"s.
      const xs = await c('questions').find({ org_id: orgId, run_id: runId, answer_decision: { $ne: null }, kind: { $nin: [...NOT_APPROVAL_KINDS] } }).sort({ question_no: 1 }).toArray();
      const latest = new Map<string, RunAnswer>();
      for (const x of xs as Doc[]) {
        if (typeof x.answer_decision !== 'boolean') continue;
        latest.set(x.question_id, { id: x.question_id, decision: x.answer_decision, grants: x.answer_grants ?? null, requestHash: readMongoBytes(x.answer_request_hash)?.toString('hex') ?? null, actor: typeof x.answer?.actor === 'string' ? x.answer.actor : null, answeredBy: typeof x.answered_by === 'string' ? x.answered_by : null, answeredAs: typeof x.answered_as === 'string' ? x.answered_as : null, from: 'question' });
      }
      const prefix = runRecordPrefix(runId, 'tool');
      const den = await c('call_denials').find({ org_id: orgId, run_id: runId }).toArray();
      const denials = (den as Doc[]).map((x): RunAnswer => ({
        id: String(x.call_address).startsWith(prefix) ? String(x.call_address).slice(prefix.length) : String(x.call_address),
        decision: false, grants: null, requestHash: readMongoBytes(x.request_hash)?.toString('hex') ?? null, actor: x.actor ?? null, answeredBy: typeof x.denied_by === 'string' ? x.denied_by : null, answeredAs: typeof x.denied_as === 'string' ? x.denied_as : null, from: 'denial',
      }));
      return [...latest.values(), ...denials];
    },

    recordTaskSpec: (orgId, i) => tx('toolCalls.recordTaskSpec', async (q) => {
      const parent = await runIn(q, orgId, i.runId, 'shared');
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      const n = parent ? await update(q, 'tool_calls', { org_id: orgId, call_id: i.callId, task_spec: null }, { task_spec: i.spec, task_run_id: i.taskRunId }) : 0;
      if (n === 1) return 'recorded';
      if (parent && (await c('tool_calls').findOne({ org_id: orgId, call_id: i.callId }, ses(q)))) return 'kept';
      const tomb = await tombstoneCheckInMongo(q, keys, orgId, i.runId, false);
      if (tomb.own?.kind === 'erased') throw new RunErasedError(i.taskRunId);
      throw new Error(`@gnldev/durable: run '${i.runId}' has no owner for its background call`);
    }),

    async readTaskSpec(orgId, callId) {
      const x = await c('tool_calls').findOne({ org_id: orgId, call_id: callId });
      if (!x || x.task_spec === null || x.task_spec === undefined) return undefined;
      return { spec: pnone(x.task_spec), taskRunId: x.task_run_id, condemned: x.task_condemned_at !== null && x.task_condemned_at !== undefined };
    },

    condemnTask: (orgId, runId, callId) => tx('toolCalls.condemnTask', async (q) => {
      await runIn(q, orgId, runId, 'shared');
      // (b) the launcher's call document: its `fence` written (an exclusive read), so a task's admission conflicts with it.
      const row = await mongoLockedRead(q, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode: 'exclusive' }) as Doc | null;
      if (!row) return { mark: 'no-call' as const, task: 'not-born' as const };
      const mark = await update(q, 'tool_calls', { org_id: orgId, call_id: callId, task_condemned_at: null }, { task_condemned_at: STORE_NOW });
      const taskRunId: string | null = row.task_run_id ?? null;
      let task: 'written' | 'kept' | 'not-born' = 'not-born';
      if (taskRunId !== null) {
        q.locks.note('runs', [orgId, taskRunId], 'exclusive');
        const u = await c('runs').updateOne({ org_id: orgId, run_id: taskRunId, compensated_at: null }, [{ $set: { compensated_at: '$$NOW' } }], ses(q));
        if (u.matchedCount === 1) { await recordRunChangeInMongo(q, orgId, taskRunId); task = 'written'; }
        else if (await c('runs').findOne({ org_id: orgId, run_id: taskRunId }, ses(q))) task = 'kept';
      }
      return { mark: mark === 1 ? 'written' as const : 'kept' as const, task };
    }),

    async runCompensated(orgId, runId) {
      const r = await c('runs').findOne({ org_id: orgId, run_id: runId });
      if (r && r.compensated_at !== null && r.compensated_at !== undefined) return true;
      // Only a task's id (`task:`) is ever a launcher's `task_run_id` (registry.ts startTask).
      if (runIdFamilyOf(runId) !== 'task') return false;
      const ls = await c('tool_calls').find({ org_id: orgId, task_run_id: runId }).toArray();
      return ls.some((x: Doc) => x.task_condemned_at !== null && x.task_condemned_at !== undefined);
    },

    async readJudge(orgId, k) {
      const x = await c('semantic_pairs').findOne({ org_id: orgId, thread_id: k.threadId, tool_name: k.toolName, kind: 'judge', prior_digest: mongoBytes(k.lo), new_digest: mongoBytes(k.hi) });
      return x ? { verdict: x.verdict, judgeModel: x.judge_model, promptVersion: x.judge_prompt_version, rulesetVersion: x.ruleset_version } : undefined;
    },

    writeJudge: (orgId, k, v) => tx('toolCalls.recordJudgeVerdict', async (q) => {
      const key = { org_id: orgId, thread_id: k.threadId, tool_name: k.toolName, kind: 'judge', prior_digest: mongoBytes(k.lo), new_digest: mongoBytes(k.hi) };
      const values = { verdict: v.verdict, judge_model: v.stamp.judgeModel, judge_prompt_version: v.stamp.promptVersion, ruleset_version: v.stamp.rulesetVersion, by_call_ref: v.byCallRef, at: STORE_NOW, digest_alg: 'hmac-sha256' };
      if (v.over) {
        q.locks.note('semantic_pairs', Object.values(key), 'exclusive');
        const n = await update(q, 'semantic_pairs', { ...key, verdict: v.over.verdict, judge_model: v.over.judgeModel, judge_prompt_version: v.over.promptVersion, ruleset_version: v.over.rulesetVersion }, values);
        if (n === 1) return v.verdict;
      } else if ((await mongoFirstWins(q, { table: 'semantic_pairs', key, values })) === 'inserted') return v.verdict;
      const x = await c('semantic_pairs').findOne(key, ses(q));
      return (x?.verdict as string | undefined) ?? v.verdict;
    }),

    condemnRun: (orgId, runId) => tx('toolCalls.condemnRun', async (q) => {
      if (!(await runIn(q, orgId, runId, 'exclusive'))) return 'no-run';
      const u = await c('runs').updateOne({ org_id: orgId, run_id: runId, compensated_at: null }, [{ $set: { compensated_at: '$$NOW' } }], ses(q));
      if (u.matchedCount !== 1) return 'kept';
      await recordRunChangeInMongo(q, orgId, runId);
      return 'written';
    }),

    readCompensation: (orgId, callId) => compRead(undefined, orgId, callId),

    claimCompensation: (orgId, i) => tx('toolCalls.claimCompensation', async (q): Promise<CompClaimAnswer> => {
      await runIn(q, orgId, i.runId, 'shared');
      const seen = await compRead(q, orgId, i.callId);
      if (!seen) return { outcome: 'no-call' };
      if (seen.state === 'compensated') return { outcome: 'already-compensated' };
      if (seen.state === 'running' && seen.fresh) return { outcome: 'busy' };
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      const filter = seen.state === null ? { org_id: orgId, call_id: i.callId, comp_state: null } : { org_id: orgId, call_id: i.callId, comp_state: seen.state, comp_claim_epoch: lng(seen.claimEpoch ?? 0) };
      const set = seen.state === null
        ? { comp_state: 'running', comp_started_at: '$$NOW', comp_holder_process_id: literal(i.processId), comp_claim_epoch: literal(lng(1)), comp_provider_key: { $ifNull: ['$comp_provider_key', i.providerKey] } }
        : { comp_state: 'running', comp_started_at: '$$NOW', comp_holder_process_id: literal(i.processId), comp_claim_epoch: { $add: ['$comp_claim_epoch', lng(1)] }, comp_result: null, comp_error: null };
      const doc = await c('tool_calls').findOneAndUpdate(filter, [{ $set: set }], { returnDocument: 'after', ...ses(q) });
      if (!doc) return { outcome: 'busy' };
      return { outcome: 'claimed', claimEpoch: readMongoWhole(doc.comp_claim_epoch)!, providerKey: doc.comp_provider_key, nextAttempts: seen.state === 'comp-failed' ? (seen.attempts ?? 0) + 1 : 1 };
    }),

    settleCompensation: (orgId, i) => tx('toolCalls.settleCompensation', async (q) => {
      await runIn(q, orgId, i.runId, 'shared');
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      const o = i.outcome;
      const r = 'result' in o
        ? await c('tool_calls').updateOne({ org_id: orgId, call_id: i.callId }, [{ $set: { comp_state: 'compensated', comp_result: literal(o.result), comp_settled_at: '$$NOW' } }], ses(q))
        : await c('tool_calls').updateOne({ org_id: orgId, call_id: i.callId, comp_state: 'running', comp_claim_epoch: lng(i.claimEpoch) }, [{ $set: { comp_state: 'comp-failed', comp_error: literal(o.error), comp_attempts: literal(lng(o.attempts)) } }], ses(q));
      return r.matchedCount === 1 ? 'written' : 'lost';
    }),

    // ── The side and mark rows of a call-mode call (A4a2) ───────────────────────────────────────────────────────

    readSide: (orgId, k) => sideReadMongo(engine, keys, orgId, k),
    listSemRows: (orgId, i) => semRowsReadMongo(engine, orgId, i.threadId, i.toolName),

    readMark: (orgId, k) => markInMongo(engine, undefined, keys, orgId, k),

    claimSide: (orgId, i) => tx('toolCalls.claimSide', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      const own = await callIn(q, orgId, i.holder.callId, 'exclusive');
      // A windowed call's ownership is THE ROW's (its mirror's state is the record's, not the pass's): read in the window
      // ops' order, `runs` → the call → THE ROW → the side row.
      if (i.window ? !(own && (await holdsWindowInMongo(q, keys, orgId, i.window, i.holder))) : !isOwn(own, i.holder)) return { outcome: 'lost' };
      const cur = await sideInMongo(q, keys, orgId, i.side, 'exclusive');
      const values = (from?: Parameters<typeof inFlightValue>[3]) => inFlightValue(i.side.kind, i.holder, { runId: i.runId, toolCallId: i.toolCallId, processId: i.processId, claimTtlMs: i.claimTtlMs, ...(i.xid ? { xid: i.xid } : {}), windowed: i.windowed === true }, from);
      if (!cur) {
        if ((await insertSideInMongo(q, keys, orgId, i.side, values(), run.owner, i.threadId)) === 'inserted') return { outcome: 'claimed' };
        return { outcome: 'busy', row: (await sideInMongo(q, keys, orgId, i.side, 'exclusive'))! };
      }
      if (i.over && i.over.rev === cur.rev && (await updateSideInMongo(q, keys, orgId, i.side, values(i.takeOver ? cur : undefined), { rev: cur.rev })) === 1) return { outcome: 'claimed' };
      return { outcome: 'busy', row: cur };
    }),

    repairSide: (orgId, i) => tx('toolCalls.repairSide', async (q) => {
      const cur = await sideInMongo(q, keys, orgId, i.side, 'exclusive');
      if (!cur || cur.rev !== i.seen.rev) return 'moved';
      return (await updateSideInMongo(q, keys, orgId, i.side, completionValue(cur, i.holderRan), { rev: cur.rev })) === 1 ? 'repaired' : 'moved';
    }),

    releaseSides: (orgId, i) => tx('toolCalls.releaseSides', async (q) => {
      if (!(await runIn(q, orgId, i.runId, 'shared'))) return { outcome: 'no-run' };
      return { outcome: 'released', sides: await giveBackSidesInMongo(q, keys, orgId, i.holder, i.runId, i.sides) };
    }),

    declareNotRun: (orgId, i) => tx('toolCalls.declareNotRun', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.state !== i.seen.state || row.claimEpoch !== i.seen.claimEpoch) return { outcome: 'moved' };
      if (!inDoubt(row)) return { outcome: 'not-in-doubt' };
      if (row.holdId !== null && (row.state === 'running' || row.state === 'suspended')) {
        const [x] = await c('tool_calls').aggregate([{ $match: { org_id: orgId, call_id: row.callId } }, { $limit: 1 }, { $addFields: { live: { $and: liveExpr.$and.slice(1) } } }], ses(q)).toArray();
        if (i.isLive ? await i.isLive(row) : x?.live === true) return { outcome: 'still-running' };
      }
      const n = await update(q, 'tool_calls', { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: lng(row.claimEpoch) }, { declared_not_done: JSON.parse(i.declared), declared_not_done_attempts: lng(row.attempt ?? 1) });
      if (n !== 1) return { outcome: 'moved' };
      await notRunSidesInMongo(q, keys, orgId, row.callId, i.sides === 'row' ? plannedSideKeys(row.sideRecords) : i.sides, willNotRunAgain(run, i.laterStep));
      // A run parked on THIS call is woken in the same transaction (see sql.ts).
      await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
      return { outcome: 'declared' };
    }),

    sidesAfterNotRun: (orgId, i) => tx('toolCalls.sidesAfterNotRun', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return 'no-run';
      let sides: readonly SideKey[];
      if (i.sides === 'row') {
        // The plan the call's row keeps, read under its lock (no row: nothing planned is known).
        const row = await callIn(q, orgId, i.callId, 'exclusive');
        sides = row ? plannedSideKeys(row.sideRecords) : [];
      } else {
        q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
        sides = i.sides;
      }
      await notRunSidesInMongo(q, keys, orgId, i.callId, sides, willNotRunAgain(run, i.laterStep));
      // An answer's "it did not happen" wakes the run parked on that call, in this transaction.
      if (i.wake !== undefined) await wakeParkedOnCallIn(q, orgId, i.runId, i.wake);
      return 'written';
    }),

    nudge: (orgId, i) => tx('toolCalls.nudge', async (q) => {
      const pre = await decisionStart(q, orgId, i);
      if (!pre.go) return pre.answer;
      const won = (await insertMarkInMongo(q, keys, orgId, { kind: i.gate === 'duplicate' ? 'dup_nudge' : 'taint_nudge', scopeKind: 'run', scopeId: i.runId, toolName: i.call.toolName, digest: i.digest }, i.call.callId, i.call.toolCallId, pre.run.owner)) === 'inserted';
      if (i.marker) {
        await updateSideInMongo(q, keys, orgId, i.marker.side, { nudged: true }, { rev: i.marker.seen.rev });
        if (!won || i.marker.seen.nudged) return { outcome: 'block' };
      } else if (!won) return { outcome: 'warn' };
      return { outcome: 'nudged', ord: await decideIn(q, orgId, pre.run, i.runId, pre.row, i.call, { state: 'reflected', result: i.result }) };
    }),

    denyRepeat: (orgId, i) => tx('toolCalls.denyRepeat', async (q) => {
      const pre = await decisionStart(q, orgId, i);
      if (!pre.go) return pre.answer;
      const mark = await markInMongo(engine, q, keys, orgId, { kind: 'declined', scopeKind: 'request', scopeId: i.call.requestRootId, toolName: i.call.toolName, digest: i.digest });
      if (!mark) return { outcome: 'none' };
      const ord = await decideIn(q, orgId, pre.run, i.runId, pre.row, i.call, { state: 'denied', result: payloadJson(declinedRepeatOutput(i.call.toolName)) });
      return { outcome: 'denied', ord, declinedAs: mark.toolCallId };
    }),

    writeSemProvisional: (orgId, i) => tx('toolCalls.writeSemProvisional', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return undefined;
      const k: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: i.threadId, toolName: i.toolName, digest: i.draft.argsHash };
      const value = semProvisionalValue(i);
      const cur = await sideInMongo(q, keys, orgId, k, 'exclusive');
      if (!cur) await insertSideInMongo(q, keys, orgId, k, value, run.owner, i.threadId);
      else {
        if (cur.state === 'erased' || cur.state === 'released') return undefined;
        if (cur.state === 'succeeded') {
          if (i.ttlMs === null) return undefined;
          const [x] = await c('call_claims').aggregate([{ $match: sideKeyOfMongo(keys, orgId, k) }, { $limit: 1 }, { $project: { past: { $lt: [{ $add: ['$at', i.ttlMs] }, '$$NOW'] } } }], ses(q)).toArray();
          if (x?.past !== true) return undefined;
        }
        if ((await updateSideInMongo(q, keys, orgId, k, value, { rev: cur.rev })) !== 1) return undefined;
      }
      return { at: (await sideInMongo(q, keys, orgId, k, 'shared'))!.at };
    }),

    commitSemProvisional: (orgId, i) => tx('toolCalls.commitSemProvisional', async (q) => {
      const k: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: i.threadId, toolName: i.toolName, digest: i.argsHash };
      return (await updateSideInMongo(q, keys, orgId, k, { committed: true }, { state: 'provisional', holder_call_id: i.callId, at: i.at })) === 1 ? 'committed' : 'moved';
    }),

    removeSemProvisional: (orgId, i) => tx('toolCalls.removeSemProvisional', async (q) => {
      const k: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: i.threadId, toolName: i.toolName, digest: i.argsHash };
      return (await deleteSideInMongo(q, keys, orgId, k, { state: 'provisional', holder_call_id: i.callId, run_id: i.runId })) === 1 ? 'removed' : 'left';
    }),

    recordOverride: (orgId, i) => tx('toolCalls.recordOverride', async (q) => {
      await runIn(q, orgId, i.runId, 'shared');
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      return (await update(q, 'tool_calls', { org_id: orgId, call_id: i.callId }, { override: JSON.parse(i.override) })) === 1 ? 'written' : 'no-call';
    }),

    recordSemanticTomb: (orgId, i) => tx('toolCalls.recordSemanticTomb', async (q) => {
      const won = await mongoFirstWins(q, { table: 'semantic_pairs', key: { org_id: orgId, thread_id: i.threadId, tool_name: i.toolName, kind: 'tomb', prior_digest: mongoBytes(i.prior), new_digest: mongoBytes(i.next) },
        values: { by_call_ref: i.byCallRef, at: STORE_NOW, digest_alg: 'hmac-sha256' } });
      return won === 'inserted' ? 'recorded' : 'kept';
    }),

    async hasSemanticTomb(orgId, i) {
      const a = mongoBytes(i.a), b = mongoBytes(i.b);
      const x = await c('semantic_pairs').findOne({ org_id: orgId, thread_id: i.threadId, tool_name: i.toolName, kind: 'tomb', $or: [{ prior_digest: a, new_digest: b }, { prior_digest: b, new_digest: a }] });
      return x !== null;
    },

    deleteCrossRunBatch: (orgId, b) => tx('toolCalls.deleteCrossRunWindow', async (q) => {
      const xs = await c('call_claims').find({ org_id: orgId, scope_kind: 'org' }, ses(q)).sort({ scope_id: 1, tool_name: 1, key_hash: 1, kind: 1 }).limit(b).toArray();
      for (const x of xs) {
        q.locks.note('call_claims', [orgId, x.kind, 'org', x.scope_id, x.tool_name, readMongoBytes(x.key_hash)], 'exclusive');
        await c('tool_call_late_reports').deleteMany({ org_id: orgId, claim_kind: x.kind, scope_kind: 'org', scope_id: x.scope_id, claim_tool_name: x.tool_name, claim_key_hash: x.key_hash }, ses(q));
        await c('call_claims').deleteOne({ org_id: orgId, kind: x.kind, scope_kind: 'org', scope_id: x.scope_id, tool_name: x.tool_name, key_hash: x.key_hash }, ses(q));
      }
      return xs.length;
    }),
  };
  return { ...impl, ...mongoWindow(engine, keys) };
}

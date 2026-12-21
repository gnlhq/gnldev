// THE WINDOW'S WRITES on MongoDB: the in-transaction statements of window-paths.ts as multi-document transactions. A
// read SQL takes `FOR UPDATE` writes the document's `fence` (MONGODB'S FOR UPDATE); a read SQL takes `FOR SHARE` on
// THE ROW for a late report, a park's after-check or W6′ writes `fence` too (A SHARED READ ON MONGODB: `fence`, never
// `rev`, so a holder's OSF does not miss); a plain shared read writes nothing. A JSON column is written in
// `stableStringify`'s key order and compared by `$expr` equality on the same form; a NULL test is `{ col: null }`
// (the field NULL or absent); `renewed_at` is the BSON Date read and bound as it is; every update of THE ROW moves `rev`.
import { createHash, randomUUID } from 'node:crypto';
import { stableStringify } from '../../hash.js';
import { literal, mongoBytes, mongoLong, mongoTime, readMongoBigInt, readMongoBytes, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFenceUpdate, mongoFirstWins, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { STORE_NOW, isExactTime } from '../time.js';
import type { KeyRing } from '../keys.js';
import { deriveStatus, mongoStatusExpr } from '../admission/rules.js';
import { moveRunCountInMongo, recordRunChangeInMongo } from '../admission/mongo.js';
import type { RunStatus } from '../admission/types.js';
import { tombstoneCheckInMongo } from '../owners/mongo.js';
import { closeQuestionsIn, deleteSlotIn, flipSeatIn, leaveSuspendedIn, relistIn, wakeParkedOnCallIn, type RunState } from './mongo.js';
import { giveBackSidesInMongo, insertMarkInMongo, insertSideInMongo, notRunSidesInMongo, renewSidesInMongo, sideInMongo, successSidesInMongo, updateSideInMongo } from './side-mongo.js';
import { markKey } from './side-sql.js';
import { CALL_KINDS, OP, ROW_COLUMNS, ROW_KINDS, isExpr, type ColKind, type Cond } from './window-rules.js';
import { WindowRollback, windowPaths, type WindowEngine, type WindowImpl, type WindowRun, type WindowTx } from './window-paths.js';
import type { IdemState, WindowCallRow, WindowKey, WindowLateReport, WindowRow } from './window-types.js';
import type { SeatState } from './types.js';
import { payloadOf, payloadText } from '../values.js';
import { runIdFamilyOf } from '../../run-id-grammar.js';

type Doc = Record<string, any>;
const ses = (tx: MongoTx) => ({ session: tx.session });
const lng = (n: number | bigint) => mongoLong('value', n);
const callHash = (address: string): Buffer => createHash('sha256').update(address, 'utf8').digest();
/** A JSON value in `stableStringify`'s key order (the one serializer, so a document compares equal field by field). */
const ordered = (v: unknown): unknown => (v === null || v === undefined ? null : JSON.parse(stableStringify(v)));

/** A logical value as the document stores it. */
function store(kind: ColKind | undefined, v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (v === STORE_NOW) return v;
  if (isExactTime(v)) return mongoTime(v);
  if (typeof v === 'bigint') return lng(v);
  switch (kind) {
    case 'json': return ordered(v);
    case 'payload': return payloadText(v);
    case 'int': return lng(v as number);
    case 'bytes': return mongoBytes(typeof v === 'string' ? Buffer.from(v, 'hex') : (v as Buffer));
    default: return v;
  }
}

/** A `$set` stage of an update pipeline (Expr over the document's own fields, all read from the document as it was). */
function setStage(kinds: Readonly<Record<string, ColKind>>, set: Record<string, unknown>): Doc {
  const out: Doc = {};
  for (const [c, v] of Object.entries(set)) {
    if (isExpr(v)) {
      if (v[OP] === 'keep') out[c] = `$${c}`;
      else if (v[OP] === 'coalesce') out[c] = { $ifNull: [`$${c}`, literal(store(kinds[c], v.v))] };
      else out[c] = { $cond: [{ $eq: [{ $ifNull: ['$owner_kind', null] }, null] }, literal(store(kinds[c], v.v)), `$${c}`] };
    } else out[c] = v === STORE_NOW ? '$$NOW' : literal(store(kinds[c], v));
  }
  return out;
}

/** A condition as a filter: a NULL test `{ col: null }`; a JSON equality by `$expr` on the stored form. */
function filterOf(kinds: Readonly<Record<string, ColKind>>, cond: Cond): Doc {
  // Every condition is its own clause of one `$and`, as the SQL form ANDs them: two conditions on one column (the
  // path's own `state` and THE TRIPLE's) must BOTH hold, never the later replacing the earlier in one object.
  const clauses: Doc[] = [];
  const exprs: unknown[] = [];
  for (const t of cond) {
    const c = t[0];
    if (t[1] === 'notTrue') clauses.push({ [c]: { $ne: true } });
    else if (t[1] === 'true') clauses.push({ [c]: true });
    else if (t[1] === 'in') clauses.push({ [c]: { $in: t[2] } });
    else if (t[2] === null || t[2] === undefined) clauses.push({ [c]: null });
    else if (c !== 'rev' && (kinds[c] === 'json' || kinds[c] === 'payload')) exprs.push({ $eq: [`$${c}`, literal(store(kinds[c], t[2]))] });
    else clauses.push({ [c]: store(c === 'rev' ? 'int' : kinds[c], t[2]) });
  }
  if (exprs.length) clauses.push({ $expr: { $and: exprs } });
  return clauses.length ? { $and: clauses } : {};
}

const rowLive = {
  $and: [{ $eq: ['$state', 'running'] }, { $ne: [{ $ifNull: ['$holder_hold_id', null] }, null] }, { $ne: [{ $ifNull: ['$renewed_at', null] }, null] },
    { $eq: [{ $ifNull: ['$concluded_dead_at', null] }, null] }, { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }],
};

function readCol(kind: ColKind, v: unknown): unknown {
  if (v === undefined || v === null) return null;
  switch (kind) {
    case 'int': return readMongoWhole(v);
    case 'time': return readMongoTime(v);
    case 'bytes': { const b = readMongoBytes(v); return b ? b.toString('hex') : null; }
    case 'payload': return payloadOf(v);
    default: return v;
  }
}

export function windowRowOfMongo(x: Doc, digest: string): WindowRow {
  const v = (c: string) => readCol(ROW_KINDS[c]!, x[c]);
  const rbr = v('ran_by_run_id') as string | null;
  return {
    key: { scopeKind: x.scope_kind, scopeId: x.scope_id, toolName: x.tool_name, digest },
    state: v('state') as IdemState, holderCallId: v('holder_call_id') as string | null, holderClaimEpoch: v('holder_claim_epoch') as number | null,
    holderProcessId: v('holder_process_id') as string | null, holderHoldId: v('holder_hold_id') as string | null, claimTtlMs: v('claim_ttl_ms') as number | null,
    renewedAt: v('renewed_at') as WindowRow['renewedAt'], at: v('at') as WindowRow['at'], notStarted: x.not_started === true, ownerKind: v('owner_kind') as string | null,
    subjectId: v('subject_id') as string | null, ownerOrgId: v('owner_org_id') as string | null, attempts: v('attempts') as number | null, result: v('result'), error: v('error'),
    argsHash: v('args_hash') as string | null, idempotencyKey: v('idempotency_key') as string | null, ranBy: rbr === null ? null : { runId: rbr, toolCallId: x.ran_by_tool_call_id },
    sideEffect: v('side_effect') as boolean | null, didNotRun: v('did_not_run') as boolean | null, concludedDeadAt: v('concluded_dead_at') as WindowRow['concludedDeadAt'],
    declaredNotDone: v('declared_not_done'), declaredNotDoneAttempts: v('declared_not_done_attempts') as number | null, declaredBy: v('declared_by') as string | null,
    declaredAt: v('declared_at') as WindowRow['declaredAt'], declaredNote: v('declared_note') as string | null, answers: v('answers'), overruledAnswer: v('overruled_answer'),
    priorFailure: v('prior_failure'), sideRecords: v('side_records'), sideRecordsDue: v('side_records_due') as boolean | null, suspendKind: v('suspend_kind') as string | null,
    suspendCallId: v('suspend_call_id') as string | null, suspendInDoubt: v('suspend_in_doubt') as string | null, resolvedCallIds: v('resolved_call_ids') as string[] | null,
    resolvedBy: v('resolved_by') as WindowRow['resolvedBy'], rest: v('record_rest'), rev: readMongoBigInt(x.rev)!, liveByAge: x.live === true,
  };
}

function callOfMongo(x: Doc): WindowCallRow & { requestRootId: string } {
  const v = (c: string) => readCol(CALL_KINDS[c] ?? 'text', x[c]);
  const rbr = (x.ran_by_run_id ?? null) as string | null;
  return {
    callId: x.call_id, runId: x.run_id ?? null, toolCallId: x.tool_call_id, toolName: x.tool_name, state: x.state, ord: v('ord') as number | null, windowPointed: x.window_pointed === true,
    source: x.source_scope_kind ? { scopeKind: x.source_scope_kind, scopeId: x.source_scope_id, toolName: x.source_tool_name, digest: (v('args_hash') as string | null) ?? '' } : null,
    result: v('result'), error: v('error'), argsHash: v('args_hash') as string | null, dedupe: x.dedupe, attempt: v('attempt') as number | null,
    idempotencyKey: x.idempotency_key ?? null, ranBy: rbr === null ? null : { runId: rbr, toolCallId: x.ran_by_tool_call_id }, resolvedCallIds: x.resolved_call_ids ?? null,
    resolvedBy: x.resolved_by ?? null, claimEpoch: v('claim_epoch') as number, holdId: x.holder_hold_id ?? null, seatState: x.seat_state, sideEffect: x.side_effect === true,
    delegation: x.delegation === true, didNotRun: x.did_not_run ?? null, declaredNotDone: x.declared_not_done ?? null, priorFailure: x.prior_failure ?? null,
    renewedAt: v('renewed_at') as WindowCallRow['renewedAt'], requestRootId: x.request_root_id,
  };
}

const LEGACY = [
  'state', 'request_root_id', 'holder_process_id', 'holder_hold_id', 'claim_ttl_ms', 'renewed_at', 'attempt', 'result', 'error', 'args_hash', 'idempotency_key', 'ran_by_run_id',
  'ran_by_tool_call_id', 'side_effect', 'did_not_run', 'concluded_dead_at', 'declared_not_done', 'declared_not_done_attempts', 'declared_by', 'declared_at', 'declared_note',
  'answers', 'overruled_answer', 'prior_failure', 'side_records_due', 'resolved_call_ids', 'resolved_by', 'delegation',
];

export function mongoWindow(engine: MongoEngine, keys: KeyRing): WindowImpl {
  const c = (s: string) => engine.coll(s);
  return {
    window(orgId) {
      const kw = (k: WindowKey): Doc => ({ org_id: orgId, kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: mongoBytes(keys.claimDigest(k.digest)) });
      const lateKey = (k: WindowKey): Doc => ({ org_id: orgId, claim_kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, claim_tool_name: k.toolName, claim_key_hash: mongoBytes(keys.claimDigest(k.digest)) });
      const readIn = async (q: MongoTx | undefined, k: WindowKey): Promise<WindowRow | undefined> => {
        const [x] = await c('call_claims').aggregate([{ $match: kw(k) }, { $limit: 1 }, { $addFields: { live: rowLive } }], q ? ses(q) : {}).toArray();
        return x ? windowRowOfMongo(x as Doc, k.digest) : undefined;
      };
      const txOf = (q: MongoTx): WindowTx => {
        const runState = (r: WindowRun): RunState => ({ epoch: r.epoch, final: r.final, canceled: false, compensated: false, nextOrd: r.nextOrd, suspended: r.suspended, outcome: r.outcome, admitted: r.admitted, status: r.status, owner: r.owner });
        return {
          async run(runId, mode) {
            const r = (await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode })) as Doc | null;
            if (!r) return undefined;
            const outcome = r.outcome ?? null;
            const suspended = readMongoWhole(r.suspended_count)!;
            const canceled = r.canceled_at !== null && r.canceled_at !== undefined;
            return {
              epoch: readMongoWhole(r.attempt_epoch)!, requestRootId: r.request_root_id ?? runId, final: canceled || outcome === 'completed', nextOrd: readMongoWhole(r.next_ord)!,
              suspended, outcome, admitted: r.admitted_at !== null && r.admitted_at !== undefined, status: deriveStatus(outcome, suspended, r.admitted_at !== null && r.admitted_at !== undefined) as RunStatus, owner: { ownerKind: r.owner_kind, subjectId: r.subject_id ?? null },
              // A task's launcher mark is read plain: the mark and the task's `compensated_at` are written in one transaction.
              compensated: (r.compensated_at !== null && r.compensated_at !== undefined)
                || (runIdFamilyOf(runId) === 'task' && (await c('tool_calls').findOne({ org_id: orgId, task_run_id: runId, task_condemned_at: { $ne: null } }, ses(q))) !== null),
            };
          },
          async call(callId, mode) {
            const r = (await mongoLockedRead(q, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode })) as Doc | null;
            return r ? callOfMongo(r) : undefined;
          },
          insertCall: (callId, cols) => mongoFirstWins(q, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, values: Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, store(CALL_KINDS[k], v)])) }),
          async setCall(callId, set) {
            q.locks.note('tool_calls', [orgId, callId], 'exclusive');
            return (await c('tool_calls').updateOne({ org_id: orgId, call_id: callId }, [{ $set: setStage(CALL_KINDS, set) }], ses(q))).matchedCount;
          },
          async takeOrd(runId, ord) {
            await c('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { next_ord: literal(lng(ord)), tool_calls: { $add: ['$tool_calls', lng(1)] }, last_activity_at: '$$NOW' } }], ses(q));
          },
          feed: (runId) => recordRunChangeInMongo(q, orgId, runId),
          async enterSuspended(runId, run) {
            const to = deriveStatus(run.outcome, run.suspended + 1, run.admitted);
            await c('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { suspended_count: { $add: ['$suspended_count', lng(1)] }, last_activity_at: '$$NOW' } }, { $set: { status: mongoStatusExpr } }], ses(q));
            await moveRunCountInMongo(q, orgId, runId, run.status, to);
            if (run.status !== 'suspended' && to === 'suspended') await relistIn(q, orgId, runId, true);
            await recordRunChangeInMongo(q, orgId, runId);
          },
          leaveSuspended: (runId, run, toolCallId, wake) => leaveSuspendedIn(q, orgId, runId, runState(run), { toolCallId, wake }),
          closeQuestions: (runId, toolCallId) => closeQuestionsIn(q, orgId, runId, toolCallId),
          async questionNo(runId, callAddress) {
            const h = callHash(callAddress);
            q.locks.note('questions', [orgId, runId, h.toString('hex')], 'exclusive');
            const [last] = await c('questions').find({ org_id: orgId, run_id: runId, call_address_hash: mongoBytes(h) }, ses(q)).sort({ question_no: -1 }).limit(1).toArray();
            return (last ? readMongoWhole(last.question_no)! : 0) + 1;
          },
          async insertQuestion(runId, no, call, qn, listed) {
            await mongoFirstWins(q, { table: 'questions', key: { org_id: orgId, run_id: runId, call_address_hash: mongoBytes(callHash(call.callAddress)), question_no: lng(no) }, values: {
              call_address: call.callAddress, question_id: qn.questionId, call_id: call.toolCallId, subject_id: call.subjectId, kind: qn.kind, status: 'pending', needs: qn.needs,
              prompt: payloadText(qn.prompt), asked_at: STORE_NOW, created_at: STORE_NOW, listed,
            } });
          },
          async hasDenial(runId, callAddress) {
            const h = callHash(callAddress);
            q.locks.note('call_denials', [orgId, runId, h.toString('hex')], 'shared');
            return (await c('call_denials').findOne({ org_id: orgId, run_id: runId, call_address_hash: mongoBytes(h) }, ses(q))) !== null;
          },
          flipSeat: (row, counts) => flipSeatIn(q, orgId, { callId: row.callId, requestRootId: row.requestRootId, seatState: row.seatState as SeatState }, counts),
          deleteSlot: (root, callId) => deleteSlotIn(q, orgId, root, callId),
          async renewSlot(root, callId, runId, ttlMs) {
            q.locks.note('request_slots', [orgId, root, callId], 'exclusive');
            const expires = { $add: ['$$NOW', ttlMs] };
            const s = await c('request_slots').updateOne({ org_id: orgId, request_root_id: root, holder_call_id: callId }, [{ $set: { expires_at: expires } }], ses(q));
            if (s.matchedCount === 0) await c('request_slots').updateOne({ org_id: orgId, request_root_id: root, holder_call_id: callId }, [{ $set: { org_id: orgId, request_root_id: root, holder_call_id: callId, run_id: runId, taken_at: '$$NOW', expires_at: expires } }], { upsert: true, ...ses(q) });
          },
          async wake(runId) {
            await c('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { awaits_next_at: { $cond: [{ $eq: ['$exec_status', 'parked'] }, '$$NOW', '$awaits_next_at'] } } }], ses(q));
          },
          wakeParkedOn: (runId, toolCallId) => wakeParkedOnCallIn(q, orgId, runId, toolCallId),
          keyHash: (digest) => keys.claimDigest(digest),
          async row(k, mode) {
            if (mode === 'exclusive') { if (!(await mongoLockedRead(q, { table: 'call_claims', key: kw(k), mode }))) return undefined; }
            else if (mode === 'shared-fenced') {
              // A SHARED READ ON MONGODB: the `fence` write, so a delete or an exclusive write of the document conflicts with this reader.
              q.locks.note('call_claims', Object.values(kw(k)), 'shared');
              if (!(await c('call_claims').findOneAndUpdate(kw(k), mongoFenceUpdate(), { ...ses(q), returnDocument: 'after' }))) return undefined;
            } else q.locks.note('call_claims', Object.values(kw(k)), 'shared');
            return readIn(q, k);
          },
          async insertRow(k, cols) {
            const values = Object.fromEntries(Object.entries(cols).map(([col, v]) => [col, col === 'rev' ? lng(v as bigint) : store(ROW_KINDS[col], v)]));
            return mongoFirstWins(q, { table: 'call_claims', key: kw(k), values });
          },
          async writeRow(k, set, cond) {
            q.locks.note('call_claims', Object.values(kw(k)), 'exclusive');
            const r = await c('call_claims').updateOne({ ...kw(k), ...filterOf(ROW_KINDS, cond) }, [{ $set: { ...setStage(ROW_KINDS, set), rev: { $add: ['$rev', lng(1)] } } }], ses(q));
            return r.matchedCount;
          },
          async rowVersion(k) {
            const x = (await c('call_claims').findOne(kw(k), ses(q))) as Doc;
            return { rev: readMongoBigInt(x.rev)!, renewedAt: readMongoTime(x.renewed_at) };
          },
          async deleteRow(k) {
            q.locks.note('call_claims', Object.values(kw(k)), 'exclusive');
            return (await c('call_claims').deleteOne(kw(k), ses(q))).deletedCount;
          },
          async deleteLate(k) {
            q.locks.note('tool_call_late_reports', [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName], 'exclusive');
            return (await c('tool_call_late_reports').deleteMany(lateKey(k), ses(q))).deletedCount;
          },
          async insertLate(k, v) {
            const reportId = randomUUID();
            await mongoFirstWins(q, { table: 'tool_call_late_reports', key: { org_id: orgId, report_id: reportId }, values: {
              ...lateKey(k), call_id: null, attempt: lng(v.attempt), outcome: 'succeeded', result: v.result === undefined ? null : payloadText(v.result), same_as_settled: v.sameAsSettled, reported_at: STORE_NOW,
              run_id: null, subject_id: null, writer_subject_id: null,
            } });
            return reportId;
          },
          async legacyArgs(runId, toolName, digest) {
            q.locks.note('tool_calls', [orgId, runId, 'args', toolName, digest], 'shared');
            const x = (await c('tool_calls').findOne({ org_id: orgId, run_id: runId, dedupe: 'args', tool_name: toolName, args_hash: mongoBytes(Buffer.from(digest, 'hex')) }, ses(q))) as Doc | null;
            if (!x) return undefined;
            return Object.fromEntries(LEGACY.map((col) => [col, readCol(CALL_KINDS[col] ?? 'text', x[col])]));
          },
          async siblings(toolName, notDigest, limit) {
            const xs = await c('call_claims').find({ org_id: orgId, kind: 'idem', scope_kind: 'org', scope_id: '', tool_name: toolName, key_hash: { $ne: mongoBytes(keys.claimDigest(notDigest)) } }, ses(q))
              .sort({ key_hash: 1 }).limit(limit).toArray();
            return xs.map((x: Doc) => ({ state: x.state, argsHash: (readCol('bytes', x.args_hash) as string | null) }));
          },
          async storeMillis() {
            const [x] = await c('runs').aggregate([{ $limit: 1 }, { $project: { _id: 0, t: { $toLong: '$$NOW' } } }], ses(q)).toArray();
            return x ? Number(readMongoWhole((x as Doc).t)) : Date.now();
          },
          async fenced(runIds) {
            for (const id of runIds) if ((await tombstoneCheckInMongo(q, keys, orgId, id, false)).own?.kind === 'erased') return true;
            return false;
          },
          insertMark: (kind, scopeKind, scopeId, toolName, digest, callId, toolCallId, owner) => insertMarkInMongo(q, keys, orgId, markKey(kind, scopeKind, scopeId, toolName, digest), callId, toolCallId, owner),
          setSide: (side, set, cond) => updateSideInMongo(q, keys, orgId, side, set, { rev: cond.rev }),
          successSides: (callId, sides, owner, isLive) => successSidesInMongo(q, keys, orgId, callId, sides, owner, isLive),
          giveBackSides: (holder, runId, held) => giveBackSidesInMongo(q, keys, orgId, holder, runId, held),
          renewSides: (holder, sides) => renewSidesInMongo(q, keys, orgId, holder, sides),
          side: (k, mode) => sideInMongo(q, keys, orgId, k, mode),
          insertSide: (k, cols, owner, threadId) => insertSideInMongo(q, keys, orgId, k, cols, owner, threadId),
          notRunSides: (callId, sides, notAgain) => notRunSidesInMongo(q, keys, orgId, callId, sides, notAgain),
        };
      };
      const e: WindowEngine = {
        tx: <T>(label: string, fn: (w: WindowTx) => Promise<T>) => engine.transaction((q) => fn(txOf(q)), { label }).catch((err: unknown) => {
          if (err instanceof WindowRollback) return err.answer as T;
          throw err;
        }),
        readRow: (k) => readIn(undefined, k),
        async readLate(k): Promise<WindowLateReport[]> {
          const xs = await c('tool_call_late_reports').find(lateKey(k)).sort({ reported_at: 1, report_id: 1 }).toArray();
          return xs.map((x: Doc) => ({
            reportId: x.report_id, attempt: readMongoWhole(x.attempt), outcome: x.outcome, result: x.result === null || x.result === undefined ? null : payloadOf(x.result), sameAsSettled: x.same_as_settled ?? null, reportedAt: readMongoTime(x.reported_at)!,
            callId: x.call_id ?? null, runId: x.run_id ?? null, subjectId: x.subject_id ?? null, writerSubjectId: x.writer_subject_id ?? null,
          }));
        },
        async readCall(callId) {
          const x = (await c('tool_calls').findOne({ org_id: orgId, call_id: callId })) as Doc | null;
          return x ? callOfMongo(x) : undefined;
        },
      };
      void ROW_COLUMNS;
      return windowPaths(e);
    },
  };
}

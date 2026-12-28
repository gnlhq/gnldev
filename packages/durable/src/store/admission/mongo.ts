// The admission domain's MongoDB implementation (the full command set, §9e). Every write of more than one document is
// one multi-document transaction; a read takes no lock, so what fences a document against a concurrent writer is the
// transaction's write conflict: every read SQL takes `FOR UPDATE` (the caller's lock row, the `runs` row, the thread
// row, `run_details`, a first-wins key that exists) WRITES the document's `fence` in its place (MONGODB'S FOR UPDATE,
// sql-helpers.ts `mongoLockedRead`), so two admissions of one run conflict and one runs again whole. A SHARED read
// (the marks, a parent's row, a sub-agent's thread) writes nothing (A2's first-use insert reads first and inserts
// only when absent). `status` is written in the same write as
// `outcome` and `suspended_count`, by R5's shared function (rules.ts `mongoStatusExpr`).
import { randomUUID } from 'node:crypto';
import { RunBusyError, runBusyMessage } from '../../errors.js';
import { RunHeldError } from '../errors.js';
import { entersFinal, refuseOtherInput, canceledRow } from './rules.js';
import { decideRunAccess, runOwnerRefusal, type RunKind } from '../../run-identity.js';
import type { Caller } from '../../identity-types.js';
import { RunOwnerDeletedError, RunParentEndedError, ThreadNotLiveError } from '../errors.js';
import { CompensatedRunError } from '../../compensation.js';
import type { KeyRing } from '../keys.js';
import { literal, mongoBytes, mongoLong, mongoMoney, mongoTime, readMongoBytes, readMongoMoney, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFenceUnlessMade, mongoFenceUpdate, mongoFirstWins, mongoFirstWinsOr, mongoLockedRead, mongoMadeAt } from '../sql-helpers.js';
import { STORE_NOW, StoreNowPlus, displayMillis } from '../time.js';
import { payloadOrAbsent, nanoToMoney, type Money } from '../values.js';
import { readOwnerMarksInMongo, tombstoneCheckInMongo } from '../owners/mongo.js';
import { runDigestsOf } from '../owners/rules.js';
import type { OwnerMarks } from '../owners/types.js';
import {
  DELEGATED, LIMIT_COLUMNS, deriveStatus, mongoStatusExpr, ownerColumns, ownerOfRow, runShard, startedByOfId, threadOwnerDecision, tombstoneAnswer,
} from './rules.js';
import type { AdmissionImpl, AdmitPlan, HoldKey, ListPlan, OwnerRow } from './ops.js';
import type { RunLineage } from './sql.js';
import { executingHere } from '../executing.js';
import { relistIn as relistInMongo } from '../tool-calls/mongo.js';
import type { Admitted, Birth, Executor, FrozenRequest, HoldTake, HoldTakeover, LimitsWrite, RunLimitColumns, RunListItem, RunStatus, TurnAnswer } from './types.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });

/** A typed value for a document field (a bigint as a Long, money as Decimal128). */
function typed(v: unknown, money = false): unknown {
  if (money) return mongoMoney(v as Money);
  if (typeof v === 'bigint') return lng(v);
  return v === undefined ? null : v;
}
const setOf = (values: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = v === STORE_NOW ? '$$NOW' : literal(v);
  return out;
};

/** The executor's record back to "none". */
export const NO_EXECUTOR = {
  holder_process_id: null, holder_hold_id: null, completion_owed_at: null, parked_reason: null, awaits_call_id: null, awaits_asks: null, events_from_seq: null, exec_last_holder: null,
  awaits_person: false, awaits_woken: false, exec_status: null,
};

// ── the feed and the count ───────────────────────────────────────────────────────────────────────

/** "record a run's change for Studio's live feed" on MongoDB: a document upsert by `(org_id, run_id)`, the last write. */
export async function recordRunChangeInMongo(tx: MongoTx, orgId: string, runId: string): Promise<void> {
  tx.locks.note('run_changes', [orgId, runId], 'exclusive');
  await tx.coll('run_changes').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { org_id: literal(orgId), run_id: literal(runId), changed_at: '$$NOW' } }], { upsert: true, ...ses(tx) });
}

/** A status change's count on MongoDB (ascending `(status, shard)`), the parent moved first (sql.ts `moveRunCountIn`). */
export async function moveRunCountInMongo(tx: MongoTx, orgId: string, runId: string, from: RunStatus | undefined, to: RunStatus | undefined, lineage?: RunLineage): Promise<void> {
  if (from === to) return;
  await carryWaitInMongo(tx, orgId, runId, from === 'suspended', to === 'suspended', lineage);
  const shard = runShard(runId);
  const moves = [...(from ? [[from, -1] as const] : []), ...(to ? [[to, 1] as const] : [])].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (moves.length === 0) return;
  for (const [status] of moves) tx.locks.note('org_run_counts', [orgId, status, shard], 'exclusive');
  await tx.coll('org_run_counts').bulkWrite(moves.map(([status, delta]) => ({ updateOne: { filter: { org_id: orgId, status, shard: lng(shard) }, update: { $inc: { count: lng(delta) } }, upsert: true } })), { ordered: true, ...ses(tx) });
}

/** A PARENT WAITS WITH ITS CHILD on MongoDB (sql.ts `carryWaitIn`): the parent's document moved by one, `status` in the same write. */
export async function carryWaitInMongo(tx: MongoTx, orgId: string, runId: string, was: boolean, is: boolean, lineage?: RunLineage): Promise<void> {
  if (was === is) return;
  let line = lineage;
  if (!line) {
    const x = (await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: tx.session, projection: { started_by: 1, parent_run_id: 1 } })) as Record<string, any> | null;
    if (!x) return;
    line = { startedBy: x.started_by, parentRunId: x.parent_run_id ?? null };
  }
  const parent = line.parentRunId;
  if (parent === null || parent === runId || !DELEGATED.has(line.startedBy as never)) return;
  const p = (await mongoLockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: parent }, mode: 'exclusive' })) as Record<string, any> | null;
  if (!p) return;
  const n = readMongoWhole(p.suspended_count)!;
  if (!is && (readMongoWhole(p.waiting_children) ?? 0) === 0) return;
  const by = lng(is ? 1 : -1);
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: parent }, [
    { $set: { suspended_count: { $add: ['$suspended_count', by] }, waiting_children: { $add: [{ $ifNull: ['$waiting_children', lng(0)] }, by] } } },
    { $set: { status: mongoStatusExpr } },
  ], { session: tx.session });
  const outcome = p.outcome ?? null;
  const admitted = p.admitted_at !== null && p.admitted_at !== undefined;
  const from = deriveStatus(outcome, n, admitted);
  const to = deriveStatus(outcome, is ? n + 1 : n - 1, admitted);
  if (from !== to) {
    if ((from === 'suspended') !== (to === 'suspended')) await relistInMongo(tx, orgId, parent, to === 'suspended');
    await moveRunCountInMongo(tx, orgId, parent, from, to);
  }
  // The feed on every move: its summary says how many delegated runs wait, which a status that stays does not tell.
  await recordRunChangeInMongo(tx, orgId, parent);
}

// ── holds ────────────────────────────────────────────────────────────────────────────────────────

const slotOf = (h: HoldKey) => (h.kind === 'host' ? h.processId! : '');
const holdFilter = (orgId: string, h: HoldKey) => ({ org_id: orgId, run_id: h.runId, kind: h.kind, holder_slot: slotOf(h) });

/** "a hold's id and start time" on MongoDB: the same rule as sql.ts `takeHoldIn`. */
export async function takeHoldInMongo(tx: MongoTx, orgId: string, h: HoldKey, take: HoldTake, takeover: HoldTakeover = 'expired'): Promise<'taken' | 'taken-over' | 'held'> {
  const key = holdFilter(orgId, h);
  const holdId = h.kind !== 'host' && take.processId !== undefined ? take.holdId ?? null : null;
  const expires = { $add: ['$$NOW', take.ttlMs] };
  const fields = { owner: literal(take.owner), process_id: literal(take.processId ?? null), hold_id: literal(holdId), token: literal(take.token), expires_at: expires, acquired_at: '$$NOW' };
  if (typeof takeover === 'object') {
    // The row the caller read, and only it (sql.ts `takeHoldIn`).
    tx.locks.note('run_holds', [orgId, h.runId, h.kind, slotOf(h)], 'exclusive');
    const u = await tx.coll('run_holds').updateOne(
      { ...key, token: takeover.token, expires_at: mongoTime(takeover.expiresAt), ...(takeover.holderDead ? {} : { $expr: { $lt: ['$expires_at', '$$NOW'] } }) },
      [{ $set: fields }], ses(tx),
    );
    return u.matchedCount === 1 ? 'taken-over' : 'held';
  }
  const found = await mongoFirstWinsOr(tx, { table: 'run_holds', key, values: { owner: take.owner, process_id: take.processId ?? null, hold_id: holdId, token: take.token, expires_at: new StoreNowPlus(take.ttlMs), acquired_at: STORE_NOW } });
  if (!found) return 'taken';
  if (takeover === 'never') return 'held';
  const u = await tx.coll('run_holds').updateOne({ ...key, token: found.token, $expr: { $lt: ['$expires_at', '$$NOW'] } }, [{ $set: fields }], ses(tx));
  return u.matchedCount === 1 ? 'taken-over' : 'held';
}

// ── the rows ─────────────────────────────────────────────────────────────────────────────────────

export function newRunDoc(v: { kind: RunKind | null; startedBy: string; entityName: string | null; parentRunId: string | null; parentCallId: string | null; requestRootId: string; familyRootId: string; caller: Caller; threadId: string | null; outcome: string | null; admitted: boolean; epoch: number; executor?: Executor }): Record<string, unknown> {
  const z = lng(0);
  const m0 = mongoMoney(nanoToMoney(0n));
  return {
    kind: v.kind, started_by: v.startedBy, entity_name: v.entityName, parent_run_id: v.parentRunId, parent_call_id: v.parentCallId,
    request_root_id: v.requestRootId, family_root_id: v.familyRootId, ...ownerColumns(v.caller), thread_id: v.threadId,
    status: deriveStatus(v.outcome, 0, v.admitted), outcome: v.outcome, outcome_at: v.outcome !== null ? STORE_NOW : null, outcome_attempt: v.outcome !== null ? STORE_NOW : null, suspended_count: z, waiting_children: z, admitted_at: v.admitted ? STORE_NOW : null, attempt_epoch: lng(v.epoch),
    awaits_person: false, awaits_woken: false, model_steps: z, tool_calls: z, succeeded_tool_calls: z, input_tokens: z, output_tokens: z, total_tokens: z,
    cost_usd: m0, loop_repeats: z, loop_reflected: false, user_append_state: 'none', produced_append_state: 'none',
    counted_input_tokens: z, counted_output_tokens: z, counted_total_tokens: z, counted_model_steps: z, counted_tool_calls: z, counted_cost_usd: m0,
    counted_once: false, suspend_seq: z, next_ord: z, created_at: STORE_NOW, last_activity_at: STORE_NOW, held_by_owner: false, owner_recorded: true,
    ...(v.executor ? { holder_process_id: v.executor.processId, holder_hold_id: v.executor.holdId, exec_status: 'running', exec_at: STORE_NOW, events_from_seq: lng(v.executor.eventsFromSeq) } : {}),
  };
}

export function refuseMarked(orgId: string, marks: OwnerMarks, subjectId: string | undefined): void {
  if (marks.person?.state === 'erasing') throw new RunOwnerDeletedError(orgId, subjectId!, 'erasing');
  if (marks.organization && marks.organization.status !== 'active') throw new RunOwnerDeletedError(orgId, '', marks.organization.status);
}

const readJson = (v: unknown): unknown => (v === null || v === undefined ? undefined : v);

// ── the domain ───────────────────────────────────────────────────────────────────────────────────

export function mongoAdmission(engine: MongoEngine, keys: KeyRing): AdmissionImpl {
  const c = (s: string) => engine.coll(s);

  /** The limit columns of a `run_details` document (absent when NULL). */
  function limitsOfDoc(x: Doc): RunLimitColumns {
    const out: Record<string, unknown> = {};
    for (const [col, f, kind] of LIMIT_COLUMNS) {
      const v = x[col];
      if (v === null || v === undefined) continue;
      out[f] = kind === 'money' ? Number(readMongoMoney(v)) : kind === 'int' ? readMongoWhole(v) : v;
    }
    return out as RunLimitColumns;
  }

  /** The run_details upsert that fills only the fields still NULL, in one statement; its insert sets `created_at`. */
  async function upsertDetails(tx: MongoTx, orgId: string, runId: string, cols: Record<string, unknown>): Promise<void> {
    const key = { org_id: orgId, run_id: runId };
    tx.locks.note('run_details', [orgId, runId], 'exclusive');
    const fill = Object.fromEntries(Object.entries(setOf(cols)).map(([k, v]) => [k, { $ifNull: [`$${k}`, v] }]));
    // `$created_at` of a document that is there is its own, also when it has none.
    await tx.coll('run_details').updateOne(key, [{ $set: { ...setOf(key), ...fill, ...mongoMadeAt('created_at'), ...mongoFenceUnlessMade() } }], { upsert: true, ...ses(tx) });
  }

  function detailCols(p: AdmitPlan, insertsRun: boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [col, v] of p.limits) out[col] = col === 'side_effect_duplicates' ? JSON.parse(v as string) : typed(v, col === 'max_cost_usd');
    // `recorded_at` (§4.2 Limits columns: "All limit columns are written by the admission transaction"): the store's clock, with the limits.
    if (p.limits.length) out.recorded_at = STORE_NOW;
    if (insertsRun) {
      if (p.actor !== undefined) out.actor = p.actor;
      if (p.starter !== undefined) out.starter = p.starter;
      if (p.workKey !== undefined) { out.work_key = p.workKey; out.work_key_hash = mongoBytes(p.workKeyHash!); }
      if (p.workScope !== undefined) { out.work_scope = p.workScope; out.work_scope_kind = p.workScopeKind ?? null; }
      if (p.inputHash) { out.input_hash = mongoBytes(p.inputHash.hash); out.input_hash_form = p.inputHash.form; }
    }
    // "a workflow run's input fingerprint": filled where NULL by this same upsert (first wins), on a new or an existing row.
    if (p.wfInputHash) out.wf_input_hash = mongoBytes(p.wfInputHash);
    return out;
  }

  /** The fingerprint read back in the transaction: another hash refuses, and the whole admission rolls back (PL56i, W14). */
  async function fingerprintIn(tx: MongoTx, orgId: string, p: AdmitPlan): Promise<void> {
    if (!p.wfInputHash) return;
    const x = await tx.coll('run_details').findOne({ org_id: orgId, run_id: p.runId }, ses(tx));
    refuseOtherInput(p.runId, readMongoBytes(x?.wf_input_hash), p.wfInputHash);
  }

  async function requestTotals(tx: MongoTx, orgId: string, runId: string): Promise<void> {
    const z = lng(0);
    await mongoFirstWins(tx, { table: 'request_totals', key: { org_id: orgId, request_root_id: runId }, values: { total_tokens: z, cost_usd: mongoMoney(nanoToMoney(0n)), succeeded_tool_calls: z, seats: z, slot_version: z } });
  }

  async function threadStep(tx: MongoTx, orgId: string, p: AdmitPlan, acting: Caller): Promise<string | undefined> {
    const key = { org_id: orgId, thread_id: p.threadId! };
    const mode = p.threadAccess === 'sub_agent' ? 'shared' : 'exclusive';
    let row = (await mongoLockedRead(tx, { table: 'threads', key, mode })) as Doc | null;
    if (!row) {
      const owner = acting.kind === 'user' ? { owner_kind: 'user', owner_subject_id: acting.id } : { owner_kind: acting.kind === 'staff' ? 'staff' : 'anonymous', owner_subject_id: null };
      const z = lng(0);
      const won = await mongoFirstWins(tx, { table: 'threads', key, values: {
        state: 'live', ...owner, owner_backfilled: false, owner_underivable: false, owner_assigned: false, title: null, metadata: null, parent_thread_id: null,
        incarnation: randomUUID(), created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW, turn_run_id: null, turn_parent_run_id: null, turn_at: null,
        next_seq: lng(1), om_observed_seq: z, om_observe_seq: z, om_reflect_seq: z, om_next_pos: z,
      } });
      if (won === 'inserted') return undefined;
      row = (await mongoLockedRead(tx, { table: 'threads', key, mode })) as Doc | null;
    }
    if (row!.state !== 'live') throw new ThreadNotLiveError(p.threadId!, String(row!.state));
    const decision = threadOwnerDecision(p.threadId!, { ownerKind: row!.owner_kind, subjectId: row!.owner_subject_id ?? null }, acting);
    if (decision.write && mode === 'exclusive') {
      const w = decision.write;
      // The claim of an anonymous row moves `updated_at` (§3b.1), as today's ownerless record takes its owner (AM:1043).
      await tx.coll('threads').updateOne({ $and: [{ org_id: key.org_id }, { thread_id: key.thread_id }, { owner_kind: 'anonymous' }] }, [{ $set: {
        owner_kind: literal(w.ownerKind), owner_subject_id: literal(w.subjectId), updated_at: '$$NOW', ...(w.flags ? { owner_backfilled: true, owner_underivable: true } : {}),
      } }], ses(tx));
    }
    return decision.threadUser;
  }

  return {
    admit(orgId, p) {
      return engine.transaction(async (tx): Promise<Admitted> => {
        if (p.lock && (await takeHoldInMongo(tx, orgId, { runId: p.runId, kind: 'lock' }, p.lock)) === 'held') {
          throw new RunBusyError(runBusyMessage(`run '${p.runId}' is already running — it is locked by another process`), { runId: p.runId, atLockAcquisition: true });
        }
        const subjectId = p.caller.kind === 'user' ? p.caller.id : undefined;
        const marks = await readOwnerMarksInMongo(tx, orgId, subjectId);
        refuseMarked(orgId, marks, subjectId);
        let parentGone = false; // sql.ts: a delegated child whose parent has no row
        if (p.parentRunId !== null && DELEGATED.has(p.startedBy)) {
          // The parent's `fence` WRITTEN (the share lock of a snapshot store, as the task's call document below): a plain
          // read of a snapshot taken before the cancel's STEP 1 commits sees no flag and writes nothing STEP 1 writes, so
          // the child could commit after the cascade read the children and live on under a canceled parent. With the
          // fence, the cancel's flag and this admission write one document: one of them conflicts and runs again.
          const pkey = { org_id: orgId, run_id: p.parentRunId };
          tx.locks.note('runs', Object.values(pkey), 'shared');
          const parent = await c('runs').findOneAndUpdate(pkey, mongoFenceUpdate(), { returnDocument: 'after', ...ses(tx) });
          if (parent && (canceledRow(parent.canceled_at, parent.outcome) || parent.outcome === 'completed')) throw new RunParentEndedError(p.runId, p.parentRunId);
          parentGone = !parent;
        }
        // (3') A TASK'S ADMISSION (PL56e, PL61a): the launcher's run shared; its call document's `fence` written (the share
        // lock of a snapshot store: a condemnation writing the same document conflicts, and one transaction runs again).
        // A CONDEMNED LAUNCHER RUN (`compensated_at`) starts no task: its document's `fence` written too, so the
        // condemnation's write of the same document conflicts with this birth and one of them runs again.
        if (p.startedBy === 'task' && p.parentRunId !== null && p.parentCallId !== null) {
          const pkey = { org_id: orgId, run_id: p.parentRunId };
          tx.locks.note('runs', Object.values(pkey), 'shared');
          const launcherRun = await c('runs').findOneAndUpdate(pkey, mongoFenceUpdate(), { returnDocument: 'after', ...ses(tx) });
          if (launcherRun && launcherRun.compensated_at !== null && launcherRun.compensated_at !== undefined) throw new CompensatedRunError(p.runId);
          const key = { org_id: orgId, run_id: p.parentRunId, tool_call_id: p.parentCallId };
          tx.locks.note('tool_calls', Object.values(key), 'shared');
          const launcher = await c('tool_calls').findOneAndUpdate(key, mongoFenceUpdate(), { returnDocument: 'after', ...ses(tx) });
          if (launcher && launcher.task_condemned_at !== null && launcher.task_condemned_at !== undefined) throw new CompensatedRunError(p.runId);
        }
        const runKey = { org_id: orgId, run_id: p.runId };
        for (;;) {
          const row = (await mongoLockedRead(tx, { table: 'runs', key: runKey, mode: 'exclusive' })) as Doc | null;
          const tomb = tombstoneAnswer(p.runId, await tombstoneCheckInMongo(tx, keys, orgId, p.runId, marks.organization?.adoptedRoot ?? false), row !== null, p.again);
          if (!row) {
            // A child is never born under a deleted parent (sql.ts): its parent's own tombstone refuses it.
            if (parentGone) tombstoneAnswer(p.parentRunId!, await tombstoneCheckInMongo(tx, keys, orgId, p.parentRunId!, marks.organization?.adoptedRoot ?? false), false, false);
            if (tomb.deleteOwn) {
              const digests = runDigestsOf(keys, orgId, p.runId);
              for (const g of digests) tx.locks.note('run_tombstones', [orgId, g.toString('hex')], 'exclusive');
              await tx.coll('run_tombstones').deleteMany({ org_id: orgId, run_digest: { $in: digests.map(mongoBytes) }, kind: 'swept' }, ses(tx));
            }
            const won = await mongoFirstWins(tx, { table: 'runs', key: runKey, values: { ...newRunDoc({
              kind: p.kind, startedBy: p.startedBy, entityName: p.entityName, parentRunId: p.parentRunId, parentCallId: p.parentCallId,
              requestRootId: p.requestRootId ?? p.runId, familyRootId: p.familyRootId ?? p.runId, caller: p.caller, threadId: p.threadId,
              outcome: p.writesOutcome ? 'running' : null, admitted: true, epoch: 1, executor: p.executor,
            }), ...(p.call && !p.executor ? { holder_process_id: p.call.processId ?? null, holder_hold_id: p.call.holdId } : {}) } });
            if (won === 'existed') continue;
            let acting = p.caller;
            if (p.threadId !== null) {
              const threadUser = await threadStep(tx, orgId, p, acting);
              if (threadUser !== undefined && acting.kind === 'staff') {
                acting = ownerOfRow(orgId, 'user', threadUser);
                await tx.coll('runs').updateOne(runKey, [{ $set: { owner_kind: 'user', subject_id: literal(threadUser), last_activity_at: '$$NOW' } }], ses(tx));
              }
            }
            await upsertDetails(tx, orgId, p.runId, detailCols(p, true));
            await fingerprintIn(tx, orgId, p);
            if ((p.requestRootId ?? p.runId) === p.runId) await requestTotals(tx, orgId, p.runId);
            const status = deriveStatus(p.writesOutcome ? 'running' : null, 0, true);
            await moveRunCountInMongo(tx, orgId, p.runId, undefined, status);
            await recordRunChangeInMongo(tx, orgId, p.runId);
            return { outcome: 'born', acting, attemptEpoch: 1, status, ...(tomb.deleteOwn ? { ranAgain: 'deleted' as const } : tomb.passedRoot ? { ranAgain: 'passed' as const } : {}) };
          }
          const owner = ownerOfRow(orgId, row.owner_kind, row.subject_id ?? null);
          if (decideRunAccess({ state: 'owned', owner, kind: 'other', recorded: true }, p.caller) === 'deny') throw runOwnerRefusal(p.runId, owner, p.caller);
          const admitted = row.admitted_at != null;
          const epoch = readMongoWhole(row.attempt_epoch)!;
          if (entersFinal(p.kind, { admitted, canceled: canceledRow(row.canceled_at, row.outcome), outcome: row.outcome ?? null })) {
            await fingerprintIn(tx, orgId, p);
            // The caller's lock is given back, as sql.ts says (ruling (b), decision 13).
            if (p.lock) {
              tx.locks.note('run_holds', [orgId, p.runId, 'lock', ''], 'exclusive');
              await tx.coll('run_holds').deleteOne({ ...holdFilter(orgId, { runId: p.runId, kind: 'lock' }), token: p.lock.token }, ses(tx));
            }
            return { outcome: 'final', acting: owner, attemptEpoch: epoch, status: row.status };
          }
          // A workflow run another call executes is not entered, nothing written (sql.ts).
          if (p.call && row.exec_status == null && row.holder_hold_id != null && row.holder_hold_id !== p.call.over) throw new RunHeldError(p.runId, { ...(row.holder_process_id != null ? { processId: row.holder_process_id } : {}), holdId: row.holder_hold_id });
          const s: Record<string, unknown> = { attempt_epoch: { $add: ['$attempt_epoch', lng(1)] }, last_activity_at: '$$NOW' };
          if (p.writesOutcome) {
            // The write-ahead `running` of this attempt (today's `runStarted`): its time, its attempt's start, no error. THE FINAL
            // ENDING stays whole: a recorded `canceled` or `completed` is never replaced (the entry of a finished run replays it).
            const keep = (col: string, v: unknown) => ({ $cond: [{ $in: ['$outcome', ['canceled', 'completed']] }, `$${col}`, v] });
            Object.assign(s, { outcome: keep('outcome', 'running'), outcome_at: keep('outcome_at', '$$NOW'), outcome_attempt: keep('outcome_attempt', '$$NOW'), outcome_error: keep('outcome_error', null),
              // What the previous ending left goes with it (sql.ts): the run has not ended, and its next ending has its own notice.
              ended_at: keep('ended_at', null), completion_delivered_at: keep('completion_delivered_at', null) });
          }
          if (!admitted) {
            Object.assign(s, { admitted_at: '$$NOW', ended_at: null, kind: { $ifNull: ['$kind', literal(p.kind)] }, entity_name: { $ifNull: ['$entity_name', literal(p.entityName)] }, thread_id: { $ifNull: ['$thread_id', literal(p.threadId)] } });
            if (p.parentRunId !== null) Object.assign(s, { parent_run_id: literal(p.parentRunId), parent_call_id: literal(p.parentCallId), request_root_id: literal(p.requestRootId ?? p.parentRunId), family_root_id: literal(p.familyRootId ?? p.parentRunId) });
          }
          // A failed run runs again while its ending is still owed (as sql.ts); a detached start entering a row another caller bore
          // writes its executor's record where the row has none, or in the place of the one that is dropped.
          // A failed or paused workflow run runs again: its status goes, a pause's 1 off the suspension (sql.ts).
          if (p.writesOutcome && (row.wf_status === 'failed' || row.wf_status === 'paused')) Object.assign(s, { wf_status: null, wf_step_id: null });
          if (p.writesOutcome && row.wf_status === 'paused') s.suspended_count = { $cond: [{ $gt: ['$suspended_count', { $ifNull: ['$waiting_children', lng(0)] }] }, { $subtract: ['$suspended_count', lng(1)] }, '$suspended_count'] };
          const own = p.writesOutcome && row.canceled_at == null && row.outcome === 'failed' ? executingHere(row.holder_hold_id ?? null) : undefined;
          if (own) own.ranAgain = true;
          const owed = p.writesOutcome && row.exec_status === 'ending' && row.canceled_at == null && row.outcome === 'failed';
          const mine = p.executor ? { holder_process_id: literal(p.executor.processId), holder_hold_id: literal(p.executor.holdId), events_from_seq: literal(lng(p.executor.eventsFromSeq)), exec_at: '$$NOW', exec_status: literal('running') } : undefined;
          if (owed) Object.assign(s, own ? { completion_owed_at: null, exec_status: literal('running') } : { ...setOf(NO_EXECUTOR), ...mine });
          else if (mine && row.exec_status == null) Object.assign(s, mine);
          if (p.call && !p.executor && row.exec_status == null) Object.assign(s, { holder_process_id: literal(p.call.processId ?? null), holder_hold_id: literal(p.call.holdId) });
          const u = await tx.coll('runs').updateOne({ ...runKey, attempt_epoch: row.attempt_epoch }, [{ $set: s }, { $set: { status: mongoStatusExpr } }], ses(tx));
          if (u.matchedCount !== 1) throw new TypeError('@gnldev/durable: the run document changed in its transaction');
          // A failed workflow run started again gives its unfinished steps their attempts back (sql.ts).
          if (row.kind === 'workflow' && row.outcome === 'failed' && p.writesOutcome && row.canceled_at == null) {
            tx.locks.note('steps', [orgId, 'run', p.runId], 'exclusive');
            await tx.coll('steps').updateMany({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: p.runId }, { kind: 'workflow' }, { payload: null }, { fallback_step_key: null }, { attempts: { $gt: lng(0) } }] }, [{ $set: { attempts: literal(lng(0)) } }], ses(tx));
          }
          if (p.threadId !== null) await threadStep(tx, orgId, p, owner);
          await upsertDetails(tx, orgId, p.runId, detailCols(p, false));
          await fingerprintIn(tx, orgId, p);
          const after = (await tx.coll('runs').findOne(runKey, ses(tx)))!;
          if (!admitted && p.parentRunId === null && after.request_root_id === p.runId) await requestTotals(tx, orgId, p.runId);
          if ((row.status === 'suspended') !== (after.status === 'suspended')) await relistInMongo(tx, orgId, p.runId, after.status === 'suspended'); // (sql.ts)
          await moveRunCountInMongo(tx, orgId, p.runId, row.status, after.status);
          await recordRunChangeInMongo(tx, orgId, p.runId);
          return { outcome: admitted ? 'entered' : 'admitted', acting: owner, attemptEpoch: epoch + 1, status: after.status, priorOutcome: row.outcome ?? null, ...(tomb.passedRoot ? { ranAgain: 'passed' as const } : {}) };
        }
      }, { label: 'admitRun' });
    },

    async birth(orgId, runId, caller, gate, executor): Promise<Birth> {
      if (await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 } })) return { outcome: 'existed' };
      if (gate) await gate(runId);
      return engine.transaction(async (tx): Promise<Birth> => {
        const subjectId = caller.kind === 'user' ? caller.id : undefined;
        const marks = await readOwnerMarksInMongo(tx, orgId, subjectId);
        refuseMarked(orgId, marks, subjectId);
        tombstoneAnswer(runId, await tombstoneCheckInMongo(tx, keys, orgId, runId, marks.organization?.adoptedRoot ?? false), false, false);
        const won = await mongoFirstWins(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: newRunDoc({
          kind: null, startedBy: startedByOfId(runId), entityName: null, parentRunId: null, parentCallId: null, requestRootId: runId, familyRootId: runId,
          caller, threadId: null, outcome: null, admitted: false, epoch: 0, executor,
        }) });
        if (won === 'existed') {
          const r = (await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, ses(tx)))!;
          const owner = ownerOfRow(orgId, r.owner_kind, r.subject_id ?? null);
          if (decideRunAccess({ state: 'owned', owner, kind: 'other', recorded: true }, caller) === 'deny') throw runOwnerRefusal(runId, owner, caller);
          return { outcome: 'lost', owner };
        }
        await moveRunCountInMongo(tx, orgId, runId, undefined, 'pending');
        await recordRunChangeInMongo(tx, orgId, runId);
        const oc = ownerColumns(caller);
        return { outcome: 'born', owner: ownerOfRow(orgId, oc.owner_kind, oc.subject_id) };
      }, { label: 'birthIfMissing' });
    },

    takeHold: (orgId, h, take, takeover) => engine.transaction((tx) => takeHoldInMongo(tx, orgId, h, take, takeover), { label: 'takeHold' }),
    async releaseHold(orgId, h, token) {
      const u: any = await engine.transaction((tx) => {
        tx.locks.note('run_holds', [orgId, h.runId, h.kind, slotOf(h)], 'exclusive');
        return tx.coll('run_holds').deleteOne({ ...holdFilter(orgId, h), token }, ses(tx));
      }, { label: 'releaseHold' });
      return u.deletedCount === 1;
    },
    async renewHold(orgId, h, token, ttlMs) {
      const u: any = await engine.transaction((tx) => {
        tx.locks.note('run_holds', [orgId, h.runId, h.kind, slotOf(h)], 'exclusive');
        return tx.coll('run_holds').updateOne({ ...holdFilter(orgId, h), token }, [{ $set: { expires_at: { $add: ['$$NOW', ttlMs] } } }], ses(tx));
      }, { label: 'renewHold' });
      return u.matchedCount === 1;
    },
    async readHold(orgId, h) {
      const x: Doc | null = await c('run_holds').findOne(holdFilter(orgId, h));
      if (!x) return undefined;
      return { owner: x.owner, token: x.token, ...(x.hold_id != null ? { holdId: x.hold_id } : {}), ...(x.process_id != null ? { processId: x.process_id } : {}), acquiredAt: readMongoTime(x.acquired_at)!, expiresAt: readMongoTime(x.expires_at)! };
    },
    async hostHolds(orgId) {
      const f: Doc = orgId === undefined ? { kind: 'host' } : { org_id: orgId, kind: 'host' };
      const rows = (await c('run_holds').find(f).sort({ org_id: 1, run_id: 1, holder_slot: 1 }).toArray()) as Doc[];
      return rows.map((x) => ({
        orgId: x.org_id, runId: x.run_id, processId: x.process_id, owner: x.owner, token: x.token,
        acquiredAt: readMongoTime(x.acquired_at)!, expiresAt: readMongoTime(x.expires_at)!,
      }));
    },

    async recordModelChoice(orgId, runId, spec) {
      const u: any = await engine.transaction((tx) => {
        tx.locks.note('run_details', [orgId, runId], 'exclusive');
        return tx.coll('run_details').updateOne({ org_id: orgId, run_id: runId, model_config: null }, [{ $set: { model_config: literal({ spec }) } }], ses(tx));
      }, { label: 'recordModelChoice' });
      return u.modifiedCount === 1 ? 'written' : 'kept';
    },
    async readModelChoice(orgId, runId) {
      const x: Doc | null = await c('run_details').findOne({ org_id: orgId, run_id: runId }, { projection: { model_config: 1 } });
      const v = x?.model_config as { spec?: unknown } | null | undefined;
      return typeof v?.spec === 'string' ? v.spec : undefined;
    },

    async listRuns(orgId, l: ListPlan) {
      const f: Doc = { org_id: orgId };
      if (l.persons.length) { f.owner_kind = 'user'; f.$and = l.persons.map((p) => ({ subject_id: p })); }
      if (l.agent !== undefined) { f.entity_name = l.agent; f.kind = 'agent'; }
      if (l.status !== undefined) f.status = l.status;
      const cmp = l.order === 'desc' ? '$lt' : '$gt';
      if (l.after) {
        const at = mongoTime(l.after.createdAt);
        f.$or = [{ created_at: { [cmp]: at } }, { created_at: at, run_id: { [cmp]: l.after.runId } }];
      }
      const dir = l.order === 'desc' ? -1 : 1;
      let cur = c('runs').find(f).sort({ created_at: dir, run_id: dir });
      if (l.limit !== undefined) cur = cur.limit(l.limit + 1);
      const rows = ((await cur.toArray()) as Doc[]).map((x): RunListItem => ({
        runId: x.run_id, status: x.status, ...(x.kind != null ? { kind: x.kind } : {}), ...(x.entity_name != null ? { entityName: x.entity_name } : {}),
        ownerKind: x.owner_kind, ...(x.subject_id != null ? { subjectId: x.subject_id } : {}), ...(x.thread_id != null ? { threadId: x.thread_id } : {}),
        ...(x.parent_run_id != null ? { parentRunId: x.parent_run_id } : {}), createdAt: readMongoTime(x.created_at)!, admitted: x.admitted_at != null,
      }));
      const more = l.limit !== undefined && rows.length > l.limit;
      const items = more ? rows.slice(0, l.limit) : rows;
      const last = items[items.length - 1];
      return { items, ...(more && last ? { next: { createdAt: last.createdAt, runId: last.runId } } : {}) };
    },

    async readOwnerRow(orgId, runId): Promise<OwnerRow | undefined> {
      const r: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId });
      if (!r) return undefined;
      const x: Doc | null = await c('run_details').findOne({ org_id: orgId, run_id: runId });
      // The frozen input is an opaque payload: the payload codec's text (PL132); it is frozen when the field is not null.
      const input = payloadOrAbsent(x?.input) as FrozenRequest['input'];
      const inputHash = readMongoBytes(x?.input_hash);
      const inputAt = readMongoTime(x?.input_at);
      const frozen: FrozenRequest = {
        ...(x?.actor != null ? { actor: x.actor } : {}), ...(x?.starter != null ? { starter: x.starter } : {}), ...(x?.origin != null ? { origin: x.origin } : {}),
        hasInput: x?.input !== null && x?.input !== undefined, ownerRecorded: r.owner_recorded === true, ...(input !== undefined ? { input } : {}), ...(inputHash ? { inputHash, ...(x?.input_hash_form != null ? { inputHashForm: x.input_hash_form } : {}) } : {}),
        ...(r.kind != null ? { kind: r.kind } : {}), ...(r.wf_status != null ? { wfStatus: r.wf_status } : {}),
        ...(readMongoBytes(x?.wf_input_hash) ? { wfInputHash: Buffer.from(readMongoBytes(x?.wf_input_hash)!).toString('hex') } : {}),
      };
      const limits = x ? limitsOfDoc(x) : {};
      return {
        ...(Object.keys(limits).length ? { limits } : {}), ...(x?.memory_layout != null ? { memoryLayout: x.memory_layout } : {}),
        admitted: r.admitted_at != null, carried: readMongoWhole(r.attempt_epoch) === 0, outcome: r.outcome ?? null, canceled: canceledRow(r.canceled_at, r.outcome), ownerKind: r.owner_kind, subjectId: r.subject_id ?? null, threadId: r.thread_id ?? null, kind: r.kind ?? null, entityName: r.entity_name ?? null,
        parentRunId: r.parent_run_id ?? null, frozen, workKey: x?.work_key ?? null, workScope: x?.work_scope ?? null, workScopeKind: x?.work_scope_kind ?? null,
        inputHashForm: x?.input_hash_form ?? null, inputAtMs: inputAt ? displayMillis(inputAt) : null,
      };
    },

    async readLimits(orgId, runId): Promise<RunLimitColumns | undefined> {
      const x: Doc | null = await c('run_details').findOne({ org_id: orgId, run_id: runId });
      return x ? limitsOfDoc(x) : undefined;
    },

    /** "write a run's limits": one conditional update under the document's fence; no match is a stale version, or no row. */
    writeLimits: (orgId, runId, cols, source, expected) => engine.transaction(async (tx): Promise<LimitsWrite> => {
      tx.locks.note('run_details', [orgId, runId], 'exclusive');
      const next = (expected ?? 0n) + 1n;
      const set: Doc = {};
      for (const [col, v] of cols) set[col] = literal(v === null ? null : col === 'side_effect_duplicates' ? JSON.parse(v as string) : typed(v, col === 'max_cost_usd'));
      set.limits_source = literal(source);
      set.limits_version = literal(lng(next));
      set.recorded_at = '$$NOW';
      const u = await tx.coll('run_details').updateOne({ org_id: orgId, run_id: runId, limits_version: expected === null ? null : lng(expected) }, [{ $set: set }], ses(tx));
      if (u.matchedCount === 1) return { outcome: 'written', version: Number(next) };
      const there = await tx.coll('run_details').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 }, ...ses(tx) });
      return there ? { outcome: 'stale' } : { outcome: 'no-run' };
    }, { label: 'writeRunLimits' }),

    async turnRound(orgId, i): Promise<TurnAnswer> {
      const th: Doc | null = await c('threads').findOne({ org_id: orgId, thread_id: i.threadId });
      if (!th) throw new ThreadNotLiveError(i.threadId, 'absent');
      if (th.state !== 'live') throw new ThreadNotLiveError(i.threadId, String(th.state));
      const holder: string | null = th.turn_run_id ?? null;
      if (holder !== i.runId) {
        const parent: string | null = th.turn_parent_run_id ?? null;
        const free = holder === null || (i.judge ? await i.judge.holderFree({ runId: holder, parentRunId: parent }) : await holderFree(orgId, holder, parent));
        if (!free) return { outcome: 'wait', why: 'held' };
        const u: any = await engine.transaction((tx) => {
          tx.locks.note('threads', [orgId, i.threadId], 'exclusive');
          return tx.coll('threads').updateOne({ org_id: orgId, thread_id: i.threadId, state: 'live', turn_run_id: holder, turn_at: th.turn_at ?? null },
            [{ $set: { turn_run_id: literal(i.runId), turn_parent_run_id: literal(i.parentRunId), turn_at: '$$NOW' } }], ses(tx));
        }, { label: 'takeThreadTurn' });
        if (u.matchedCount !== 1) return { outcome: 'wait', why: 'lost' };
      }
      if (i.judge) {
        const others = (await c('runs').find({ org_id: orgId, thread_id: i.threadId, run_id: { $ne: i.runId } }, { projection: { run_id: 1 } }).toArray()) as Doc[];
        const ids = others.map((x) => String(x.run_id)); // the `task:` ids are left out by the judge's wrapper (ops.ts)
        return (await i.judge.executing(ids)) ? { outcome: 'wait', why: 'executing' } : { outcome: 'taken' };
      }
      const busy = await c('runs').findOne({ org_id: orgId, thread_id: i.threadId, run_id: { $ne: i.runId, $not: /^task:/ }, exec_status: { $in: ['running', 'ending'] } }, { projection: { _id: 1 } });
      return busy ? { outcome: 'wait', why: 'executing' } : { outcome: 'taken' };
    },
  };

  async function holderFree(orgId: string, holder: string, parent: string | null): Promise<boolean> {
    const row: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: holder });
    if (!row) {
      for (const id of [holder, ...(parent ? [parent] : [])]) if ((await tombstoneCheckInMongo({ coll: c }, keys, orgId, id, false)).own) return true;
      return false;
    }
    // The write-ahead `running` is free only once an execution claimed the run (`exec_at`): see sql.ts `turnHolderFree`.
    return row.exec_status !== 'running' && row.exec_status !== 'ending' && row.outcome != null && (row.outcome !== 'running' || row.exec_at != null);
  }
}

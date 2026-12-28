// The steps domain's MongoDB implementation (plan A5a; the full command set, §9e). Every write of more than one
// document is one multi-document transaction; a read SQL takes `FOR UPDATE` (the run's row, the step's row, a first-
// wins key that exists) WRITES the document's `fence` (MONGODB'S FOR UPDATE, sql-helpers.ts `mongoLockedRead`); a
// SHARED read writes nothing. Every filter ANDs each of its conditions as its own clause. `status` is written with
// `outcome` by R5's shared function (`mongoStatusExpr`). There is no SKIP LOCKED: a takeover that meets a concurrent
// writer of the row meets a write conflict, and the transaction helper runs it again. The same rules as sql.ts, the
// same lock record.
import { literal, mongoBytes, mongoLong, mongoMoney, mongoTime, readMongoBytes, readMongoMoney, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { FinalEventTakenError, appendRunEventInMongo, mongoFirstWins, mongoFirstWinsOr, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { STORE_NOW, displayMillis, type ExactTime } from '../time.js';
import { moveRunCountInMongo, recordRunChangeInMongo, takeHoldInMongo } from '../admission/mongo.js';
import { DELEGATED, deriveStatus, mongoStatusExpr, canceledRow } from '../admission/rules.js';
import { endingTailInMongo } from '../endings/package-mongo.js';
import { relistIn } from '../tool-calls/mongo.js';
import type { ByCall, RunStatus, StartedBy } from '../admission/types.js';
import { takenFrom } from './sql.js';
import type { KeyRing } from '../keys.js';
import { payloadOrAbsent, payloadText, type Money } from '../values.js';
import type { FailPlan, GatedSpend, ResumePlan, StepsImpl } from './ops.js';
import { declaredForHeldAttempt } from './rules.js';
import { estimateOf, mergeByOrd, modelStepKey, moneyOfUsd, outcomeErrorValue, parkDelayMs, stepKeyHash, toolEntryKey, toolEntryValue, type CallEntryRow } from './rules.js';
import type { AdoptEventAnswer, AnswerStepAnswer, ChargeEstimateAnswer, ClaimStepAnswer, DueWait, ModelStepRow, OutcomeWrite, PartialCopyAnswer, RunEntry, StepClaim, StepLateReport, WaitKind, WaitRow } from './types.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
const SETTLED_CALL = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused']);
class Rollback<T> { constructor(readonly answer: T) {} }
const setOf = (values: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = mongoValue(v);
  return out;
};
const none = (v: unknown): unknown => (v === null ? undefined : v);
const isNull = (f: string) => ({ $eq: [{ $ifNull: [f, null] }, null] });
const msOf = (v: unknown): number | null => { const t = readMongoTime(v); return t ? displayMillis(t) : null; };

// ── the run's row ─────────────────────────────────────────────────────────────────────────────────

export interface StepRun {
  epoch: number; final: boolean; canceled: boolean; outcome: string | null; suspended: number; admitted: boolean; status: RunStatus; nextOrd: number; root: string; execStatus: string | null;
  holderProcessId: string | null; holdId: string | null; suspendSeq: number; startedBy: StartedBy; parentRunId: string | null; awaitsCallId: string | null; awaitsAsks: number | null; workflow: boolean; wfStatus: string | null;
}
/** A WORKFLOW'S SUSPENSION in the run's status (sql.ts `moveWorkflowSuspensionIn`); the caller holds the run's row exclusive. */
export async function moveWorkflowSuspensionInMongo(tx: MongoTx, orgId: string, runId: string, by: number): Promise<RunStatus | undefined> {
  if (by === 0) return undefined;
  const x = (await tx.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: tx.session, projection: { outcome: 1, suspended_count: 1, waiting_children: 1, admitted_at: 1 } })) as Doc | null;
  if (!x) return undefined;
  const outcome = x.outcome ?? null;
  const n = readMongoWhole(x.suspended_count) ?? 0;
  const admitted = x.admitted_at !== null && x.admitted_at !== undefined;
  const next = Math.max(readMongoWhole(x.waiting_children) ?? 0, n + by); // never below the waiting children's part (sql.ts)
  if (next === n) return undefined;
  tx.locks.note('runs', [orgId, runId], 'exclusive');
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { suspended_count: literal(mongoLong('value', next)) } }, { $set: { status: mongoStatusExpr } }], { session: tx.session });
  const from = deriveStatus(outcome, n, admitted);
  const to = deriveStatus(outcome, next, admitted);
  await moveRunCountInMongo(tx, orgId, runId, from, to);
  if ((from === 'suspended') !== (to === 'suspended')) await relistIn(tx, orgId, runId, to === 'suspended');
  return to;
}
/** A WORKFLOW RUN LEAVES ITS SUSPEND POINT because it ended there (sql.ts `leaveWorkflowPointIn`). */
export async function leaveWorkflowPointInMongo(tx: MongoTx, orgId: string, runId: string, at: { readonly wfStatus: string | null; readonly suspendSeq: number }, to: 'canceled' | 'woken'): Promise<RunStatus | undefined> {
  if (at.wfStatus === 'paused') return moveWorkflowSuspensionInMongo(tx, orgId, runId, -1);
  if (at.wfStatus !== 'suspended') return undefined;
  tx.locks.note('run_waits', [orgId, runId], 'exclusive');
  const left = (await tx.coll('run_waits').updateMany({ $and: [{ org_id: orgId }, { run_id: runId }, { suspend_seq: lng(at.suspendSeq) }, { state: 'waiting' }] }, [{ $set: { state: literal(to) } }], ses(tx))).matchedCount;
  return moveWorkflowSuspensionInMongo(tx, orgId, runId, -left);
}
/** A WORKFLOW RUN'S OWN STATUS WITH ITS ENDING (sql.ts `workflowEndedIn`). */
export async function workflowEndedInMongo(tx: MongoTx, orgId: string, runId: string, run: StepRun, ended: 'completed' | 'failed'): Promise<RunStatus> {
  if (!run.workflow) return run.status;
  await leaveWorkflowPointInMongo(tx, orgId, runId, run, 'woken'); // the status count has not moved (sql.ts)
  tx.locks.note('runs', [orgId, runId], 'exclusive');
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { wf_status: ended, wf_step_id: null } }], ses(tx));
  return run.status;
}

export async function stepRunIn(tx: MongoTx, orgId: string, runId: string, mode: 'shared' | 'exclusive'): Promise<StepRun | undefined> {
  const r = (await mongoLockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode })) as Doc | null;
  if (!r) return undefined;
  const outcome = r.outcome ?? null;
  const suspended = readMongoWhole(r.suspended_count)!;
  const admitted = r.admitted_at !== null && r.admitted_at !== undefined;
  const canceled = canceledRow(r.canceled_at, outcome);
  return {
    epoch: readMongoWhole(r.attempt_epoch)!, final: canceled || outcome === 'completed', canceled, outcome, suspended, admitted, status: deriveStatus(outcome, suspended, admitted),
    nextOrd: readMongoWhole(r.next_ord)!, root: r.request_root_id, execStatus: r.exec_status ?? null, holderProcessId: r.holder_process_id ?? null, holdId: r.holder_hold_id ?? null, suspendSeq: readMongoWhole(r.suspend_seq) ?? 0,
    startedBy: r.started_by, parentRunId: r.parent_run_id ?? null, awaitsCallId: r.awaits_call_id ?? null, awaitsAsks: readMongoWhole(r.awaits_asks), workflow: r.kind === 'workflow', wfStatus: r.wf_status ?? null,
  };
}

// ── write a run's outcome (R5) ────────────────────────────────────────────────────────────────────

/** Takes the call `holdId` off a workflow run's row (sql.ts `leaveCallIn`). */
export async function leaveCallInMongo(tx: MongoTx, orgId: string, runId: string, holdId: string): Promise<boolean> {
  tx.locks.note('runs', [orgId, runId], 'exclusive');
  return (await tx.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { exec_status: null }, { holder_hold_id: holdId }] }, { $set: { holder_process_id: null, holder_hold_id: null } }, ses(tx))).matchedCount === 1;
}
/** The holder fields of a run whose call `by` is over with this write (sql.ts `callOver`). */
export function callOverMongo(by: ByCall | undefined): Doc {
  if (by === undefined) return {};
  const mine = { $and: [{ $eq: [{ $ifNull: ['$exec_status', null] }, null] }, { $eq: ['$holder_hold_id', literal(by.holdId)] }] };
  return {
    holder_process_id: { $cond: [mine, null, { $ifNull: ['$holder_process_id', null] }] },
    holder_hold_id: { $cond: [mine, null, { $ifNull: ['$holder_hold_id', null] }] },
  };
}

/** "write a run's outcome" on MongoDB: R5's six rules as the filter of ONE update of the run's document (sql.ts `writeOutcomeIn`). */
export async function writeOutcomeInMongo(tx: MongoTx, orgId: string, runId: string, w: Omit<OutcomeWrite, 'attemptStart'> & { attemptStart?: ExactTime | 'now'; by?: ByCall }, extra: Record<string, unknown> = {}): Promise<boolean> {
  const attempt = w.attemptStart === 'now' ? '$$NOW' : w.attemptStart ? literal(mongoTime(w.attemptStart)) : null;
  const cond: Doc[] = [];
  if (w.fillOnly) cond.push({ $expr: false });
  else {
    if (w.notAfterTerminal) cond.push({ outcome: 'running' });
    if (attempt !== null) cond.push({ $expr: { $or: [{ $and: [isNull('$outcome_attempt'), isNull('$outcome_at')] }, { $gte: [attempt, { $ifNull: ['$outcome_attempt', '$outcome_at'] }] }] } });
    cond.push({ $expr: { $or: [isNull('$outcome_at'), { $lte: ['$outcome_at', '$$NOW'] }] } });
    if (w.status === 'running') cond.push({ outcome: { $ne: 'canceled' } }, { $expr: { $or: [isNull('$outcome_at'), { $ne: ['$outcome_at', '$$NOW'] }, { $eq: ['$outcome', 'running'] }] } });
  }
  const error = w.status === 'failed' && w.error ? payloadText(outcomeErrorValue(w.error)) : null;
  const r = await tx.coll('runs').updateOne(
    { org_id: orgId, run_id: runId, $or: [{ outcome: null }, { $and: cond }] },
    [{ $set: { outcome: literal(w.status), outcome_at: '$$NOW', outcome_attempt: attempt, outcome_error: literal(error), last_activity_at: '$$NOW', ...(w.status === 'running' ? {} : callOverMongo(w.by)), ...extra } }, { $set: { status: mongoStatusExpr } }],
    ses(tx),
  );
  return r.matchedCount === 1;
}

/** THE ENDING PACKAGE, level 1 rows of this slice, on MongoDB (sql.ts `endingLevel1In`). */
export async function endingLevel1InMongo(tx: MongoTx, orgId: string, runId: string, lockToken?: string): Promise<void> {
  tx.locks.note('run_holds', [orgId, runId, 'lock', ''], 'exclusive');
  await tx.coll('run_holds').deleteOne({ org_id: orgId, run_id: runId, kind: 'lock', holder_slot: '', ...(lockToken !== undefined ? { token: lockToken } : {}) }, ses(tx));
}

// ── the counters ──────────────────────────────────────────────────────────────────────────────────

async function addToRunIn(tx: MongoTx, orgId: string, runId: string, s: { input: number; output: number; total: number; cost: Money }, extra: { steps?: number; nextOrd?: number } = {}): Promise<void> {
  await tx.coll('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: {
    input_tokens: { $add: ['$input_tokens', lng(s.input)] }, output_tokens: { $add: ['$output_tokens', lng(s.output)] }, total_tokens: { $add: ['$total_tokens', lng(s.total)] },
    cost_usd: { $add: ['$cost_usd', mongoMoney(s.cost)] }, ...(extra.steps ? { model_steps: { $add: ['$model_steps', lng(1)] } } : {}),
    ...(extra.nextOrd !== undefined ? { next_ord: literal(lng(extra.nextOrd)) } : {}), last_activity_at: '$$NOW',
  } }], ses(tx));
}

async function addToRequestIn(tx: MongoTx, orgId: string, root: string, total: number, cost: Money): Promise<void> {
  if (total === 0 && cost === '0.000000000') return;
  tx.locks.note('request_totals', [orgId, root], 'exclusive');
  await tx.coll('request_totals').updateOne({ org_id: orgId, request_root_id: root }, [{ $set: { total_tokens: { $add: ['$total_tokens', lng(total)] }, cost_usd: { $add: ['$cost_usd', mongoMoney(cost)] } } }], ses(tx));
}

const ZERO = { input: 0, output: 0, total: 0, cost: '0.000000000' as Money };

// ── the step's row ────────────────────────────────────────────────────────────────────────────────

interface StepRow { state: string; attempts: number; holdId: string | null; processId: string | null; record: unknown; partial: boolean; charged: boolean; ord: number | null; answeredHoldId: string | null; eventSeq: number | null; reqHash: Buffer | null }
const stepOf = (x: Doc): StepRow => ({
  state: x.state, attempts: readMongoWhole(x.attempts)!, holdId: x.holder_hold_id ?? null, processId: x.holder_process_id ?? null, record: payloadOrAbsent(x.payload), partial: x.partial === true,
  charged: x.estimate_charged === true, ord: readMongoWhole(x.ord), answeredHoldId: x.answered_hold_id ?? null, eventSeq: readMongoWhole(x.event_seq), reqHash: readMongoBytes(x.req_hash),
});
const stepKeyOf = (orgId: string, runId: string, step: number) => ({ org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: modelStepKey(step) });
async function stepIn(tx: MongoTx, orgId: string, runId: string, step: number, mode: 'shared' | 'exclusive'): Promise<StepRow | undefined> {
  const r = await mongoLockedRead(tx, { table: 'steps', key: stepKeyOf(orgId, runId, step), mode });
  return r ? stepOf(r) : undefined;
}
const BARE = (): Record<string, unknown> => ({ kind: 'model', state: 'running', claim_started_at: STORE_NOW, attempts: lng(0), created_at: STORE_NOW, partial: false, estimate_charged: false });

export function mongoSteps(engine: MongoEngine, _keys: KeyRing): StepsImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (tx: MongoTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });

  const lateIn = async (q: MongoTx, orgId: string, ownerId: string, stepRunId: string, step: number, claimNo: number, s: GatedSpend): Promise<boolean> => {
    const key = modelStepKey(step);
    return (await mongoFirstWins(q, { table: 'step_late_reports', key: { org_id: orgId, owner_kind: 'run', owner_id: ownerId, step_run_id: stepRunId, step_key_hash: mongoBytes(stepKeyHash(key)), claim_no: lng(claimNo) }, values: {
      step_key: key, tokens_in: lng(s.input), tokens_out: lng(s.output), cost: mongoMoney(s.cost), model: s.model, reported_at: STORE_NOW,
    } })) === 'inserted';
  };
  const appendEventIn = (q: MongoTx, orgId: string, runId: string, seq: number, payload: string) =>
    mongoFirstWins(q, { table: 'run_events', key: { org_id: orgId, run_id: runId, seq: lng(seq) }, values: { v: lng(1), payload, created_at: STORE_NOW } });
  const setStep = async (q: MongoTx, filter: Doc, set: Record<string, unknown>) => (await q.coll('steps').updateOne(filter, [{ $set: setOf(set) }], ses(q))).matchedCount;
  const bareIfAbsent = async (q: MongoTx, orgId: string, runId: string, step: number): Promise<StepRow> => {
    const found = await mongoFirstWinsOr(q, { table: 'steps', key: stepKeyOf(orgId, runId, step), values: BARE() });
    if (found) return stepOf(found);
    return (await stepIn(q, orgId, runId, step, 'exclusive'))!;
  };
  const answerFilter = (orgId: string, runId: string, step: number, holdId: string) => ({ ...stepKeyOf(orgId, runId, step), $or: [{ payload: null }, { $and: [{ partial: true }, { answered_hold_id: holdId }] }] });

  return {
    claim: (orgId, p) => tx('steps.claimModelStep', async (q): Promise<ClaimStepAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' };
      if (run.final) return { outcome: 'ended' };
      const key = stepKeyOf(orgId, p.runId, p.step);
      const ttl = p.exclusive ? lng(p.exclusive.ttlMs) : null;
      const reqHash = p.reqHash ? mongoBytes(p.reqHash) : null;
      const found = await mongoFirstWinsOr(q, { table: 'steps', key, values: {
        kind: 'model', state: 'running', claim_started_at: STORE_NOW, renewed_at: STORE_NOW, claim_ttl_ms: ttl, holder_process_id: p.processId, holder_hold_id: p.holdId, req_hash: reqHash,
        attempts: lng(1), created_at: STORE_NOW, partial: false, estimate_charged: false,
      } });
      if (!found) return { outcome: 'taken', attempts: 1 };
      const row = stepOf(found);
      if (row.record !== undefined) return { outcome: 'answered', record: row.record, partial: row.partial };
      const claimOf = async (): Promise<StepClaim> => {
        const [x] = await q.coll('steps').aggregate([{ $match: key }, { $limit: 1 }, { $project: { live: { $and: [{ $ne: [{ $ifNull: ['$renewed_at', null] }, null] }, { $ne: [{ $ifNull: ['$claim_ttl_ms', null] }, null] }, { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }] } } }], ses(q)).toArray();
        return { holdId: row.holdId, processId: row.processId, attempts: row.attempts, liveByAge: x?.live === true };
      };
      if (p.exclusive && row.state === 'running') {
        const claim = await claimOf();
        if (p.exclusive.isLive ? await p.exclusive.isLive(claim) : claim.liveByAge) return { outcome: 'busy', claim };
      }
      const u = await q.coll('steps').updateOne({ ...key, $and: [{ attempts: lng(row.attempts) }, { payload: null }] }, [{ $set: {
        state: literal('running'), holder_hold_id: literal(p.holdId), holder_process_id: literal(p.processId), claim_ttl_ms: literal(ttl), req_hash: literal(reqHash),
        attempts: { $add: ['$attempts', lng(1)] }, claim_started_at: '$$NOW', renewed_at: '$$NOW',
      } }], ses(q));
      if (u.matchedCount !== 1) return { outcome: 'busy', claim: await claimOf() };
      return { outcome: 'taken', attempts: row.attempts + 1 };
    }),

    renew: (orgId, runId, step, holdId) => tx('steps.renewModelStep', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'shared'))) return 'no-run';
      q.locks.note('steps', Object.values(stepKeyOf(orgId, runId, step)), 'exclusive');
      return (await setStep(q, { ...stepKeyOf(orgId, runId, step), $and: [{ holder_hold_id: holdId }, { state: 'running' }] }, { renewed_at: STORE_NOW })) === 1 ? 'renewed' : 'lost';
    }),

    settle: (orgId, runId, step, holdId, state) => tx('steps.settleModelStep', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'shared'))) return 'no-run';
      q.locks.note('steps', Object.values(stepKeyOf(orgId, runId, step)), 'exclusive');
      return (await setStep(q, { ...stepKeyOf(orgId, runId, step), $and: [{ holder_hold_id: holdId }, { state: 'running' }] }, { state })) === 1 ? 'written' : 'lost';
    }),

    partial: (orgId, p) => tx('steps.recordPartialCopy', async (q): Promise<PartialCopyAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await bareIfAbsent(q, orgId, p.runId, p.step);
      if (row.record !== undefined && !(row.partial && row.answeredHoldId === p.holdId)) return { outcome: 'lost' };
      const first = row.record === undefined && row.ord === null;
      const ord = row.ord ?? run.nextOrd + 1;
      if ((await setStep(q, answerFilter(orgId, p.runId, p.step, p.holdId), { payload: payloadText(p.record), partial: true, answered_hold_id: p.holdId, seq: lng(p.step), ord: lng(ord) })) !== 1) return { outcome: 'lost' };
      if (first) {
        await addToRunIn(q, orgId, p.runId, ZERO, { steps: 1, nextOrd: ord });
        await recordRunChangeInMongo(q, orgId, p.runId);
      }
      return { outcome: 'written', first, ord };
    }),

    answer: (orgId, p) => tx('steps.answerModelStep', async (q): Promise<AnswerStepAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) {
        if (!p.spend || p.requestRootId === p.runId || !(await stepRunIn(q, orgId, p.requestRootId, 'shared'))) return { outcome: 'run-deleted', counted: false };
        const counted = await lateIn(q, orgId, p.requestRootId, p.runId, p.step, p.claimNo, p.spend);
        if (counted) await addToRequestIn(q, orgId, p.requestRootId, p.spend.total, p.spend.cost);
        return { outcome: 'run-deleted', counted };
      }
      const row = await bareIfAbsent(q, orgId, p.runId, p.step);
      const overOwnCopy = row.record !== undefined && row.partial && row.answeredHoldId === p.holdId;
      if (row.record === undefined || overOwnCopy) {
        const ord = row.ord ?? run.nextOrd + 1;
        if ((await setStep(q, answerFilter(orgId, p.runId, p.step, p.holdId), { payload: payloadText(p.record), partial: false, answered_hold_id: p.holdId, seq: lng(p.step), ord: lng(ord), ...(row.holdId === p.holdId && row.state === 'running' ? { state: 'succeeded' } : {}) })) === 1) {
          const spend = p.spend && !(overOwnCopy && row.charged) ? p.spend : ZERO;
          await addToRunIn(q, orgId, p.runId, spend, row.ord === null ? { steps: 1, nextOrd: ord } : {});
          let event: 'appended' | 'not-appended' = 'not-appended';
          if (p.event && run.epoch === p.attemptEpoch && row.eventSeq === null && (await appendEventIn(q, orgId, p.runId, p.event.seq, p.event.payload)) === 'inserted') {
            await setStep(q, { ...stepKeyOf(orgId, p.runId, p.step), event_seq: null }, { event_seq: lng(p.event.seq) });
            event = 'appended';
          }
          await addToRequestIn(q, orgId, run.root, spend.total, spend.cost);
          await recordRunChangeInMongo(q, orgId, p.runId);
          return { outcome: 'won', ord, event };
        }
      }
      if (row.answeredHoldId === p.holdId && !row.partial) return { outcome: 'own', ord: row.ord! };
      let counted = false;
      if (p.spend) {
        counted = await lateIn(q, orgId, p.runId, p.runId, p.step, p.claimNo, p.spend);
        if (counted) {
          await addToRunIn(q, orgId, p.runId, p.spend);
          await addToRequestIn(q, orgId, run.root, p.spend.total, p.spend.cost);
          await recordRunChangeInMongo(q, orgId, p.runId);
        }
      }
      return { outcome: 'lost', recorded: row.record, counted };
    }),

    adopt: (orgId, p) => tx('steps.adoptStepEvent', async (q): Promise<AdoptEventAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' };
      const row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      if (!row || row.record === undefined) return { outcome: 'no-answer' };
      if (row.eventSeq !== null) return { outcome: 'already' };
      if ((await appendEventIn(q, orgId, p.runId, p.seq, p.payload)) === 'existed') throw new Rollback({ outcome: 'seq-taken' });
      await setStep(q, { ...stepKeyOf(orgId, p.runId, p.step), event_seq: null }, { event_seq: lng(p.seq) });
      return { outcome: 'appended' };
    }),

    charge: (orgId, p) => tx('steps.chargePartialEstimate', async (q): Promise<ChargeEstimateAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      if (!row || row.record === undefined) return { outcome: 'no-step' };
      if (!row.partial) return { outcome: 'not-partial' };
      if (row.charged) return { outcome: 'charged-before' };
      const earlier = await q.coll('steps').find({ org_id: orgId, owner_kind: 'run', owner_id: p.runId, kind: 'model', $and: [{ seq: { $lt: lng(p.step) } }, { payload: { $ne: null } }] }, ses(q)).sort({ seq: 1 }).toArray();
      const est = estimateOf(row.record, earlier.map((x: Doc) => ({ record: payloadOrAbsent(x.payload), partial: x.partial === true })), p.pricing);
      if ((await setStep(q, { ...stepKeyOf(orgId, p.runId, p.step), $and: [{ partial: true }, { estimate_charged: false }] }, { estimate_charged: true })) !== 1) return { outcome: 'charged-before' };
      const usage = est ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
      const cost = moneyOfUsd(usage.costUsd);
      await addToRunIn(q, orgId, p.runId, { input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens, cost });
      await addToRequestIn(q, orgId, run.root, usage.totalTokens, cost);
      await recordRunChangeInMongo(q, orgId, p.runId);
      return { outcome: 'charged', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, costUsd: usage.costUsd };
    }),

    async readStep(orgId, runId, step) {
      const x = await c('steps').findOne(stepKeyOf(orgId, runId, step));
      if (!x) return undefined;
      const s = stepOf(x);
      return {
        state: s.state as ModelStepRow['state'], attempts: s.attempts, ...(s.record !== undefined ? { record: s.record } : {}), partial: s.partial, estimateCharged: s.charged, ord: s.ord,
        ...(s.reqHash ? { reqHash: s.reqHash.toString('hex') } : {}), holdId: s.holdId, answeredHoldId: s.answeredHoldId, eventSeq: s.eventSeq,
      };
    },

    async readRunning(orgId, runId) {
      const docs = await c('steps').find({ org_id: orgId, owner_kind: 'run', owner_id: runId, state: 'running', $or: [{ payload: null }, { partial: true }] }).sort({ step_key: 1 }).toArray();
      return docs.map((x: Doc) => ({ stepKey: String(x.step_key), kind: String(x.kind) }));
    },

    async readLate(orgId, runId) {
      const docs = await c('step_late_reports').find({ org_id: orgId, owner_kind: 'run', $or: [{ owner_id: runId }, { step_run_id: runId }] }).sort({ step_key: 1, claim_no: 1 }).toArray();
      return docs.map((x: Doc): StepLateReport => ({
        ownerId: x.owner_id, stepRunId: x.step_run_id, stepKey: x.step_key, claimNo: readMongoWhole(x.claim_no)!, tokensIn: readMongoWhole(x.tokens_in)!, tokensOut: readMongoWhole(x.tokens_out)!,
        cost: readMongoMoney(x.cost)!, ...(x.model ? { model: x.model } : {}),
      }));
    },

    suspend: (orgId, p) => tx('steps.suspendStep', async (q) => {
      const run = await stepRunIn(q, orgId, p.runId, p.park ? 'exclusive' : 'shared');
      if (!run) return { outcome: 'no-run' as const };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' as const };
      if (run.final) return { outcome: 'ended' as const };
      if (p.park && !(run.execStatus === 'running' && run.holderProcessId === p.park.processId)) return { outcome: 'not-holder' as const };
      q.locks.note('run_waits', [orgId, p.runId, p.waitKey], 'exclusive');
      const key = { org_id: orgId, run_id: p.runId, wait_key: p.waitKey };
      await q.coll('run_waits').updateOne(key, [{ $set: {
        ...setOf(key), state: literal('waiting'), wake_at: literal(p.wakeAtMs === null ? null : new Date(p.wakeAtMs)), step_id: literal(p.stepId), reason: literal(p.reason === undefined || p.reason === null ? null : payloadText(p.reason)),
        wait_kind: literal(p.waitKind), suspend_seq: literal(lng(run.suspendSeq)),
      } }], { upsert: true, ...ses(q) });
      if (!p.park) return { outcome: 'waiting' as const, suspendSeq: run.suspendSeq, parked: false };
      let extra: Record<string, unknown> = {};
      if (p.park.kind === 'outcome') {
        const asks = p.park.person ? 0 : run.awaitsCallId === p.park.callId ? (run.awaitsAsks ?? 0) + 1 : 0;
        extra = {
          parked_reason: literal("waiting for a call's outcome"), awaits_call_id: literal(p.park.callId), awaits_person: literal(p.park.person), awaits_woken: literal(false), awaits_asks: literal(lng(asks)),
          awaits_next_at: { $add: ['$$NOW', parkDelayMs(p.park.person, asks, p.park.outcomeAskMs)] },
        };
      }
      const u = await q.coll('runs').updateOne(
        { org_id: orgId, run_id: p.runId, $and: [{ holder_process_id: p.park.processId }, { attempt_epoch: lng(p.attemptEpoch) }, { exec_status: 'running' }] },
        [{ $set: { exec_last_holder: '$holder_process_id', holder_process_id: null, holder_hold_id: null, exec_status: literal('parked'), exec_at: '$$NOW', last_activity_at: '$$NOW', ...extra } }],
        ses(q),
      );
      if (u.matchedCount !== 1) throw new TypeError('@gnldev/durable: the run row changed under its lock');
      // (c) THE RE-CHECK under the park's own run write (see sql.ts): a person's question already settled wakes the park now.
      if (p.park.kind === 'outcome' && p.park.person) {
        const call = await q.coll('tool_calls').findOne({ org_id: orgId, run_id: p.runId, tool_call_id: p.park.callId }, { ...ses(q), projection: { state: 1, attempt: 1, declared_not_done: 1, declared_not_done_attempts: 1 } });
        if (call && (SETTLED_CALL.has(String(call.state)) || declaredForHeldAttempt(call.declared_not_done, readMongoWhole(call.declared_not_done_attempts), readMongoWhole(call.attempt)))) {
          await q.coll('runs').updateOne({ org_id: orgId, run_id: p.runId }, [{ $set: { awaits_woken: literal(true), awaits_next_at: '$$NOW' } }], ses(q));
        }
      }
      await recordRunChangeInMongo(q, orgId, p.runId);
      return { outcome: 'waiting' as const, suspendSeq: run.suspendSeq, parked: true };
    }),

    woken: (orgId, runId, waitKey, suspendSeq) => tx('steps.markWaitWoken', async (q) => {
      // The owner row FOR UPDATE: the mark may take a workflow's suspension off it (sql.ts).
      const run = await stepRunIn(q, orgId, runId, 'exclusive');
      if (!run) return 'no-run' as const;
      q.locks.note('run_waits', [orgId, runId, waitKey], 'exclusive');
      const u = await q.coll('run_waits').updateOne({ org_id: orgId, run_id: runId, wait_key: waitKey, $and: [{ suspend_seq: lng(suspendSeq) }, { state: 'waiting' }] }, { $set: { state: 'woken' } }, ses(q));
      if (u.matchedCount !== 1) return 'moved' as const;
      const w = (await q.coll('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(q), projection: { wf_status: 1 } })) as Doc | null;
      if (w?.wf_status === 'suspended' && run.suspendSeq === suspendSeq) {
        await moveWorkflowSuspensionInMongo(q, orgId, runId, -1);
        await recordRunChangeInMongo(q, orgId, runId);
      }
      return 'woken' as const;
    }),

    async pick(orgs, nowMs, evented) {
      const now = nowMs === null ? '$$NOW' : literal(new Date(nowMs));
      const due: Doc[] = [{ $and: [{ wait_kind: 'time' }, { wake_at: { $ne: null } }, { $expr: { $lte: ['$wake_at', now] } }] }];
      if (evented) due.push({ wait_kind: { $in: ['event', 'resume'] } });
      const docs = await c('run_waits').aggregate([
        { $match: { org_id: { $in: [...orgs] }, $and: [{ state: 'waiting' }, { $or: due }] } },
        { $lookup: { from: 'gnl_runs', let: { o: '$org_id', r: '$run_id' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$org_id', '$$o'] }, { $eq: ['$run_id', '$$r'] }] } } }, { $project: { wf_status: 1, suspend_seq: 1 } }], as: 'run' } },
        { $unwind: '$run' },
        { $match: { $and: [{ 'run.wf_status': 'suspended' }, { $expr: { $eq: ['$suspend_seq', '$run.suspend_seq'] } }] } },
        { $sort: { org_id: 1, run_id: 1, wait_key: 1 } },
      ]).toArray();
      return docs.map((x: Doc): DueWait => ({ orgId: x.org_id, runId: x.run_id, waitKey: x.wait_key, suspendSeq: readMongoWhole(x.suspend_seq)!, waitKind: x.wait_kind, ...(x.step_id ? { stepId: x.step_id } : {}) }));
    },

    async readWaits(orgId, runId) {
      const docs = await c('run_waits').find({ org_id: orgId, run_id: runId }).sort({ wait_key: 1 }).toArray();
      return docs.map((x: Doc): WaitRow => ({
        waitKey: x.wait_key, state: x.state, ...(x.wait_kind ? { waitKind: x.wait_kind as WaitKind } : {}), suspendSeq: readMongoWhole(x.suspend_seq),
        ...(x.step_id ? { stepId: x.step_id } : {}), ...(x.reason !== null && x.reason !== undefined ? { reason: payloadOrAbsent(x.reason) } : {}), ...(x.wake_at ? { wakeAtMs: msOf(x.wake_at)! } : {}),
      }));
    },

    takeOver: async (orgId, p) => {
      const taken = await tx('steps.takeOver', async (q) => {
        q.locks.note('runs', [orgId, p.runId], 'exclusive');
        if (!(await q.coll('runs').findOne({ org_id: orgId, run_id: p.runId }, ses(q)))) return { outcome: 'lost' as const };
        const [ev] = await q.coll('run_events').find({ org_id: orgId, run_id: p.runId }, ses(q)).sort({ seq: -1 }).limit(1).toArray();
        const from = ev ? readMongoWhole(ev.seq)! : 0;
        if (p.mode === 'none') {
          const u = await q.coll('runs').updateOne({ org_id: orgId, run_id: p.runId, $and: [{ attempt_epoch: lng(p.seenEpoch) }, { exec_status: null }] }, [{ $set: {
            holder_process_id: literal(p.holder.processId), holder_hold_id: literal(p.holder.holdId), exec_status: literal('running'), exec_at: '$$NOW', events_from_seq: literal(lng(from)), last_activity_at: '$$NOW',
          } }], ses(q));
          if (u.matchedCount !== 1) return { outcome: 'lost' as const };
          const back = await q.coll('runs').findOne({ org_id: orgId, run_id: p.runId }, { ...ses(q), projection: { outcome_attempt: 1, created_at: 1 } });
          await recordRunChangeInMongo(q, orgId, p.runId);
          return { outcome: 'taken' as const, attemptEpoch: p.seenEpoch, attemptStart: readMongoTime(back.outcome_attempt ?? back.created_at)!, eventsFromSeq: from };
        }
        const which = p.mode === 'released' ? [{ exec_status: 'released' }] : p.mode === 'parked' ? [{ exec_status: 'parked' }] : [{ holder_process_id: p.dead }, { exec_status: 'running' }];
        const u = await q.coll('runs').updateOne({ org_id: orgId, run_id: p.runId, $and: [{ attempt_epoch: lng(p.seenEpoch) }, ...which] }, [{ $set: {
          holder_process_id: literal(p.holder.processId), holder_hold_id: literal(p.holder.holdId), attempt_epoch: { $add: ['$attempt_epoch', lng(1)] }, exec_status: literal('running'),
          outcome_attempt: '$$NOW', exec_at: '$$NOW', events_from_seq: literal(lng(from)), last_activity_at: '$$NOW',
        } }], ses(q));
        if (u.matchedCount !== 1) return { outcome: 'lost' as const };
        const back = await q.coll('runs').findOne({ org_id: orgId, run_id: p.runId }, { ...ses(q), projection: { outcome_attempt: 1 } });
        await recordRunChangeInMongo(q, orgId, p.runId);
        return { outcome: 'taken' as const, attemptEpoch: p.seenEpoch + 1, attemptStart: readMongoTime(back.outcome_attempt)!, eventsFromSeq: from };
      });
      if (taken.outcome !== 'taken') return taken;
      let lockDeleted = false;
      if (p.dead !== null) {
        lockDeleted = await tx('steps.takeOver.lock', async (q) => {
          q.locks.note('run_holds', [orgId, p.runId, 'lock', ''], 'exclusive');
          return (await q.coll('run_holds').deleteOne({ org_id: orgId, run_id: p.runId, kind: 'lock', holder_slot: '', process_id: p.dead }, ses(q))).deletedCount > 0;
        });
      }
      return { ...taken, lockDeleted };
    },

    release: (orgId, runId, attemptEpoch, processId) => tx('steps.releaseExecution', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      const u = await q.coll('runs').updateOne({ org_id: orgId, run_id: runId, $and: [{ holder_process_id: processId }, { attempt_epoch: lng(attemptEpoch) }, { exec_status: 'running' }] },
        [{ $set: { exec_last_holder: '$holder_process_id', holder_process_id: null, holder_hold_id: null, exec_status: literal('released'), exec_at: '$$NOW', last_activity_at: '$$NOW' } }], ses(q));
      if (u.matchedCount !== 1) return 'not-holder' as const;
      await recordRunChangeInMongo(q, orgId, runId);
      return 'released' as const;
    }),

    settleExec: (orgId, runId, holdId, to, final) => tx('steps.settleExecution', async (q) => {
      const run = await stepRunIn(q, orgId, runId, 'exclusive');
      if (!run) return 'no-run' as const;
      const filter = { org_id: orgId, run_id: runId, $and: [{ holder_hold_id: holdId }, { exec_status: 'running' }] };
      let set: Record<string, unknown>;
      if (to === 'released') set = { exec_last_holder: '$holder_process_id', holder_process_id: null, holder_hold_id: null, exec_status: literal('released'), exec_at: '$$NOW', last_activity_at: '$$NOW' };
      else if (to === 'cleared') {
        set = {
          holder_process_id: null, holder_hold_id: null, completion_owed_at: null, parked_reason: null, awaits_call_id: null, awaits_asks: null, awaits_next_at: null,
          events_from_seq: null, exec_last_holder: null, awaits_person: literal(false), awaits_woken: literal(false), exec_status: null, exec_at: '$$NOW',
        };
      } else {
        const asks = (run.awaitsAsks ?? 0) + 1;
        set = {
          exec_last_holder: '$holder_process_id', holder_process_id: null, holder_hold_id: null, exec_status: literal('parked'), parked_reason: literal(to.parked), exec_at: '$$NOW', last_activity_at: '$$NOW',
          ...(run.awaitsCallId !== null ? { awaits_asks: literal(lng(asks)), awaits_next_at: { $add: ['$$NOW', parkDelayMs(false, asks, to.outcomeAskMs)] } } : {}),
        };
      }
      const u = await q.coll('runs').updateOne(filter, [{ $set: set }], ses(q));
      if (u.matchedCount !== 1) return 'not-holder' as const;
      // THE FINAL EVENT, in the clear's transaction: a follower that reads the record gone finds it (FinalEventInput).
      if (final && (await appendRunEventInMongo(q, orgId, runId, final.seq, final.payload)) !== 'inserted') throw new FinalEventTakenError(runId, final.seq);
      await recordRunChangeInMongo(q, orgId, runId);
      return 'settled' as const;
    }),

    fail: (orgId, p: FailPlan) => tx('steps.failRun', async (q) => {
      await endingLevel1InMongo(q, orgId, p.runId, p.lockToken);
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) throw new Rollback({ outcome: 'no-run' as const });
      if (run.epoch !== p.attemptEpoch) throw new Rollback({ outcome: 'stale' as const });
      // THE FINAL ENDING: a recorded `completed` or `canceled` is never replaced; the fail yields to it.
      if (run.final) return { outcome: 'yielded' as const };
      if (takenFrom(run, p.by)) throw new Rollback({ outcome: 'taken' as const });
      const wrote = await writeOutcomeInMongo(q, orgId, p.runId, { status: 'failed', error: p.error, ...(p.by ? { by: p.by } : {}), ...(p.attemptStart ? { attemptStart: p.attemptStart } : {}) }, { ended_at: '$$NOW' });
      if (!wrote) return { outcome: 'yielded' as const };
      await endingTailInMongo(q, orgId, p.runId, 'failed', await workflowEndedInMongo(q, orgId, p.runId, run, 'failed'));
      return { outcome: 'failed' as const };
    }),

    resume: (orgId, p: ResumePlan) => tx('steps.resumeFailedRun', async (q) => {
      if (p.lock && (await takeHoldInMongo(q, orgId, { runId: p.runId, kind: 'lock' }, p.lock)) === 'held') throw new Rollback({ outcome: 'held' as const });
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) throw new Rollback({ outcome: 'no-run' as const });
      if (run.final) throw new Rollback({ outcome: 'ended' as const });
      if (run.outcome !== 'failed') throw new Rollback({ outcome: 'not-failed' as const });
      if (run.execStatus === 'ending') throw new Rollback({ outcome: 'busy' as const });
      let up: { startedBy: StartedBy; parent: string | null } = { startedBy: run.startedBy, parent: run.parentRunId };
      while (DELEGATED.has(up.startedBy) && up.parent !== null) {
        const x = await q.coll('runs').findOne({ org_id: orgId, run_id: up.parent }, ses(q));
        if (!x) break;
        if (canceledRow(x.canceled_at, x.outcome) || x.outcome === 'completed') throw new Rollback({ outcome: 'ended' as const });
        up = { startedBy: x.started_by, parent: x.parent_run_id ?? null };
      }
      const h = p.holder;
      await q.coll('runs').updateOne({ org_id: orgId, run_id: p.runId }, [{ $set: {
        attempt_epoch: { $add: ['$attempt_epoch', lng(1)] }, ended_at: null, outcome_attempt: '$$NOW', last_activity_at: '$$NOW', wf_status: { $cond: [{ $eq: ['$wf_status', 'failed'] }, null, { $ifNull: ['$wf_status', null] }] },
        ...(h ? { holder_process_id: literal(h.processId), holder_hold_id: literal(h.holdId), exec_status: literal('running'), exec_at: '$$NOW' } : {}),
      } }], ses(q));
      const back = await q.coll('runs').findOne({ org_id: orgId, run_id: p.runId }, { ...ses(q), projection: { outcome_attempt: 1 } });
      const attemptStart = readMongoTime(back.outcome_attempt)!;
      const wrote = await writeOutcomeInMongo(q, orgId, p.runId, { status: 'running', attemptStart });
      const now = deriveStatus(wrote ? 'running' : run.outcome, run.suspended, run.admitted);
      if ((run.status === 'suspended') !== (now === 'suspended')) await relistIn(q, orgId, p.runId, now === 'suspended');
      await moveRunCountInMongo(q, orgId, p.runId, run.status, now);
      await recordRunChangeInMongo(q, orgId, p.runId);
      return { outcome: 'resumed' as const, attemptEpoch: run.epoch + 1, attemptStart };
    }),

    async readModelSteps(orgId, runIds) {
      const steps = await c('steps').find({ org_id: orgId, owner_kind: 'run', owner_id: { $in: [...runIds] }, kind: 'model', $and: [{ ord: { $ne: null } }, { payload: { $ne: null } }] }).toArray();
      return steps.map((x: Doc) => ({ runId: String(x.owner_id), value: payloadOrAbsent(x.payload) }));
    },

    async readRun(orgId, runId) {
      if (!(await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { _id: 1 } }))) return []; // sql-helpers.ts `whileRunIs`
      const steps = await c('steps').find({ org_id: orgId, owner_kind: 'run', owner_id: runId, kind: 'model', $and: [{ ord: { $ne: null } }, { payload: { $ne: null } }] }).toArray();
      const calls = await c('tool_calls').find({ org_id: orgId, run_id: runId, ord: { $ne: null } }).toArray();
      type E = { ord: number; entry: Omit<RunEntry, 'seq'> };
      const model: E[] = steps.map((x: Doc) => ({ ord: readMongoWhole(x.ord)!, entry: { key: `${runId}:${x.step_key}`, runId, kind: 'model', value: payloadOrAbsent(x.payload), ts: msOf(x.created_at)! } }));
      const tool: E[] = calls.map((x: Doc) => {
        const hash = readMongoBytes(x.args_hash);
        const row: CallEntryRow = {
          runId, toolCallId: x.tool_call_id, toolName: x.tool_name, dedupe: x.dedupe, state: x.state, argsHash: hash ? hash.toString('hex') : null, result: payloadOrAbsent(x.result),
          error: payloadOrAbsent(x.error), attempt: readMongoWhole(x.attempt), startedAtMs: msOf(x.started_at)!, claimTtlMs: readMongoWhole(x.claim_ttl_ms), concludedDeadAtMs: msOf(x.concluded_dead_at),
          declaredNotDone: none(x.declared_not_done ?? null), declaredNotDoneAttempts: readMongoWhole(x.declared_not_done_attempts), sideEffect: x.side_effect === true, didNotRun: x.did_not_run ?? null,
          delegation: x.delegation === true, ranByRunId: x.ran_by_run_id ?? null, ranByToolCallId: x.ran_by_tool_call_id ?? null, idempotencyKey: x.idempotency_key ?? null, answers: x.answers ?? null,
          overruledAnswer: x.overruled_answer ?? null, priorFailure: x.prior_failure ?? null, resolvedCallIds: x.resolved_call_ids ?? null, resolvedBy: x.resolved_by ?? null,
          declaredBy: x.declared_by ?? null, declaredAtMs: msOf(x.declared_at), declaredNote: x.declared_note ?? null, ord: readMongoWhole(x.ord)!,
          source: x.source_scope_kind ? { scopeKind: x.source_scope_kind, scopeId: x.source_scope_id ?? '', toolName: x.source_tool_name } : null,
        };
        return { ord: row.ord, entry: { key: toolEntryKey(row), runId, kind: 'tool', value: toolEntryValue(row), ts: row.startedAtMs } };
      });
      return mergeByOrd(model, tool).map((e, seq) => ({ ...e.entry, seq }));
    },
  };
}

// The steps domain's operations (plan A5a, §2.2 `store/<domain>/ops.ts`): one function per §8 row of the slice, with
// its typed input and result, and the store-kind dispatch to sql.ts or mongo.ts. Here, once for every store: THE
// ORGANIZATION FROM THE BOUND PORT, the id gate, the refusal of a person's port where an operation writes, and the
// spend's units.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { digestBytes, gateId, money, payloadText, type Money } from '../values.js';
import type { RunCostOptions } from '../../cost.js';
import type { ByCall, HoldTake } from '../admission/types.js';
import { gateByCall } from '../admission/ops.js';
import type { ExactTime } from '../time.js';
import { totalOf, waitKindOf } from './rules.js';
import { gateFinalEvent } from '../tool-calls/ops.js';
import type {
  AdoptEventAnswer, AnswerStepAnswer, ClaimStepAnswer, ChargeEstimateAnswer, DueWait, ExecHolder, FailRunAnswer, ModelStepRow, OutcomeError, ParkInput,
  PartialCopyAnswer, ResumeFailedAnswer, RunEntry, StepClaim, StepLateReport, StepsOps, SuspendStepAnswer, TakeOverAnswer, WaitKind, WaitRow,
} from './types.js';

/** A spend gated: whole tokens, the total resolved, money exact. */
export interface GatedSpend { readonly input: number; readonly output: number; readonly total: number; readonly cost: Money; readonly model: string | null }

export interface ClaimPlan {
  readonly runId: string; readonly step: number; readonly attemptEpoch: number; readonly holdId: string; readonly processId: string | null; readonly reqHash: Buffer | null;
  readonly exclusive?: { readonly ttlMs: number; readonly isLive?: (c: StepClaim) => boolean | Promise<boolean> };
}
export interface AnswerPlan {
  readonly runId: string; readonly step: number; readonly holdId: string; readonly attemptEpoch: number; readonly claimNo: number; readonly record: object;
  readonly spend?: GatedSpend; readonly event?: { readonly seq: number; readonly payload: string }; readonly requestRootId: string;
}
export interface SuspendPlan {
  readonly runId: string; readonly attemptEpoch: number; readonly waitKey: string; readonly stepId: string | null; readonly reason: unknown; readonly waitKind: WaitKind;
  readonly wakeAtMs: number | null; readonly park?: ParkInput;
}
export interface TakeOverPlan { readonly runId: string; readonly seenEpoch: number; readonly dead: string | null; readonly holder: ExecHolder; readonly mode: 'dead' | 'released' | 'none' | 'parked' }
export interface FailPlan { readonly runId: string; readonly attemptEpoch: number; readonly error: OutcomeError; readonly attemptStart?: ExactTime; readonly lockToken?: string; readonly by?: ByCall }
export interface ResumePlan { readonly runId: string; readonly holder?: ExecHolder; readonly lock?: HoldTake }

/** What sql.ts and mongo.ts implement, with the organization resolved and every id gated. */
export interface StepsImpl {
  claim(orgId: string, p: ClaimPlan): Promise<ClaimStepAnswer>;
  renew(orgId: string, runId: string, step: number, holdId: string): Promise<'renewed' | 'lost' | 'no-run'>;
  settle(orgId: string, runId: string, step: number, holdId: string, state: 'succeeded' | 'failed'): Promise<'written' | 'lost' | 'no-run'>;
  partial(orgId: string, p: { runId: string; step: number; holdId: string; record: object }): Promise<PartialCopyAnswer>;
  answer(orgId: string, p: AnswerPlan): Promise<AnswerStepAnswer>;
  adopt(orgId: string, p: { runId: string; step: number; attemptEpoch: number; seq: number; payload: string }): Promise<AdoptEventAnswer>;
  charge(orgId: string, p: { runId: string; step: number; pricing?: RunCostOptions }): Promise<ChargeEstimateAnswer>;
  readStep(orgId: string, runId: string, step: number): Promise<ModelStepRow | undefined>;
  readRunning(orgId: string, runId: string): Promise<Array<{ stepKey: string; kind: string }>>;
  readLate(orgId: string, runId: string): Promise<StepLateReport[]>;
  suspend(orgId: string, p: SuspendPlan): Promise<SuspendStepAnswer>;
  woken(orgId: string, runId: string, waitKey: string, suspendSeq: number): Promise<'woken' | 'moved' | 'no-run'>;
  pick(orgs: readonly string[], nowMs: number | null, evented: boolean): Promise<DueWait[]>;
  readWaits(orgId: string, runId: string): Promise<WaitRow[]>;
  takeOver(orgId: string, p: TakeOverPlan): Promise<TakeOverAnswer>;
  release(orgId: string, runId: string, attemptEpoch: number, processId: string): Promise<'released' | 'not-holder' | 'no-run'>;
  /** A parked settle of a row that awaits a call backs its next ask off as `parkDelayMs(person, asks + 1, outcomeAskMs)`. */
  settleExec(orgId: string, runId: string, holdId: string, to: 'released' | 'cleared' | { readonly parked: string; readonly outcomeAskMs: number | undefined }, final?: { seq: number; payload: string }): Promise<'settled' | 'not-holder' | 'no-run'>;
  fail(orgId: string, p: FailPlan): Promise<FailRunAnswer>;
  resume(orgId: string, p: ResumePlan): Promise<ResumeFailedAnswer>;
  readRun(orgId: string, runId: string): Promise<RunEntry[]>;
  readModelSteps(orgId: string, runIds: readonly string[]): Promise<Array<{ runId: string; value: unknown }>>;
}

const gate = (field: string, v: unknown) => gateId(field, v);
const LONG = Number.MAX_SAFE_INTEGER;

function whole(field: string, v: number, min = 0): number {
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}

function gateSpend(s: { inputTokens: number; outputTokens: number; totalTokens?: number; costUsd: string; model?: string }): GatedSpend {
  const input = whole('spend.inputTokens', s.inputTokens);
  const output = whole('spend.outputTokens', s.outputTokens);
  return {
    input, output, total: whole('spend.totalTokens', totalOf({ inputTokens: input, outputTokens: output, ...(s.totalTokens !== undefined ? { totalTokens: s.totalTokens } : {}) })),
    cost: money('spend.costUsd', s.costUsd), model: s.model === undefined ? null : gateId('spend.model', s.model, LONG),
  };
}

function gateRecord(field: string, r: unknown): object {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) throw new StoreValueError(field, 'must be the step\'s record (an object)');
  return r;
}

function eventPayload(e: { kind: string; data?: unknown; step?: number }): string {
  if (typeof e?.kind !== 'string' || e.kind === '') throw new StoreValueError('event.kind', 'must be a text');
  return payloadText({ kind: e.kind, ...(e.data !== undefined ? { data: e.data } : {}), ...(e.step !== undefined ? { step: e.step } : {}) });
}

function gateHolder(h: ExecHolder): ExecHolder {
  return { processId: gate('holder.processId', h.processId), holdId: gate('holder.holdId', h.holdId) };
}

function gateError(e: OutcomeError): OutcomeError {
  if (typeof e?.error !== 'string') throw new StoreValueError('error.error', 'must be the failure\'s message (a text)');
  return e;
}

/** The steps domain of `store`, over its implementation. */
export function stepsOps(store: () => Store, impl: StepsImpl): StepsOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  const ref = (i: { runId: string; step: number }) => [gate('runId', i.runId), whole('step', i.step)] as const;
  return {
    async claimModelStep(i) {
      const { orgId } = at(i, 'claimModelStep', true);
      const [runId, step] = ref(i);
      if (i.exclusive && !(Number.isSafeInteger(i.exclusive.ttlMs) && i.exclusive.ttlMs > 0)) throw new StoreValueError('exclusive.ttlMs', `must be a whole number of milliseconds above 0, got ${i.exclusive.ttlMs}`);
      return impl.claim(orgId, {
        // A primitive's birth record (not yet admitted) is at attempt 0, as the call ops take it.
        runId, step, attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 0), holdId: gate('holdId', i.holdId), processId: i.processId === undefined ? null : gate('processId', i.processId),
        reqHash: i.reqHash === undefined ? null : digestBytes('reqHash', i.reqHash), ...(i.exclusive ? { exclusive: i.exclusive } : {}),
      });
    },
    async renewModelStep(i) {
      const { orgId } = at(i, 'renewModelStep', true);
      const [runId, step] = ref(i);
      return impl.renew(orgId, runId, step, gate('holdId', i.holdId));
    },
    async settleModelStep(i) {
      const { orgId } = at(i, 'settleModelStep', true);
      if (i.state !== 'succeeded' && i.state !== 'failed') throw new StoreValueError('state', 'must be succeeded or failed');
      const [runId, step] = ref(i);
      return impl.settle(orgId, runId, step, gate('holdId', i.holdId), i.state);
    },
    async recordPartialCopy(i) {
      const { orgId } = at(i, 'recordPartialCopy', true);
      const [runId, step] = ref(i);
      return impl.partial(orgId, { runId, step, holdId: gate('holdId', i.holdId), record: gateRecord('record', i.record) });
    },
    async answerModelStep(i) {
      const { orgId } = at(i, 'answerModelStep', true);
      const [runId, step] = ref(i);
      return impl.answer(orgId, {
        runId, step, holdId: gate('holdId', i.holdId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 0), claimNo: whole('claimNo', i.claimNo), record: gateRecord('record', i.record),
        ...(i.spend ? { spend: gateSpend(i.spend) } : {}), ...(i.event ? { event: { seq: whole('event.seq', i.event.seq), payload: eventPayload(i.event.event) } } : {}),
        requestRootId: i.requestRootId === undefined ? runId : gate('requestRootId', i.requestRootId),
      });
    },
    async adoptStepEvent(i) {
      const { orgId } = at(i, 'adoptStepEvent', true);
      const [runId, step] = ref(i);
      return impl.adopt(orgId, { runId, step, attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), seq: whole('event.seq', i.event.seq), payload: eventPayload(i.event.event) });
    },
    async chargePartialEstimate(i) {
      const { orgId } = at(i, 'chargePartialEstimate', true);
      const [runId, step] = ref(i);
      return impl.charge(orgId, { runId, step, ...(i.pricing ? { pricing: i.pricing } : {}) });
    },
    async readModelStep(i) {
      const l = at(i, 'readModelStep');
      const [runId, step] = ref(i);
      return l.person ? undefined : impl.readStep(l.orgId, runId, step);
    },
    async readRunningSteps(i) {
      const l = at(i, 'readRunningSteps');
      return l.person ? [] : impl.readRunning(l.orgId, gate('runId', i.runId));
    },
    async readStepLateReports(i) {
      const l = at(i, 'readStepLateReports');
      return l.person ? [] : impl.readLate(l.orgId, gate('runId', i.runId));
    },
    async suspendStep(i) {
      const { orgId } = at(i, 'suspendStep', true);
      if (i.wakeAtMs !== undefined && !Number.isSafeInteger(Math.trunc(i.wakeAtMs))) throw new StoreValueError('wakeAtMs', `must be a time in milliseconds, got ${i.wakeAtMs}`);
      const kind = waitKindOf(i.reason);
      let park: ParkInput | undefined;
      if (i.park) {
        if (i.park.kind === 'approval') park = { kind: 'approval', processId: gate('park.processId', i.park.processId) };
        else if (i.park.kind === 'outcome') park = { kind: 'outcome', processId: gate('park.processId', i.park.processId), callId: gate('park.callId', i.park.callId), person: i.park.person === true, ...(i.park.outcomeAskMs !== undefined ? { outcomeAskMs: whole('park.outcomeAskMs', i.park.outcomeAskMs, 1) } : {}) };
        else throw new StoreValueError('park.kind', 'must be approval or outcome');
      }
      return impl.suspend(orgId, {
        runId: gate('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), waitKey: gateId('waitKey', i.waitKey, LONG), stepId: i.stepId === undefined ? null : gateId('stepId', i.stepId, LONG),
        reason: i.reason, waitKind: kind,
        // `wake_at` is the `untilMs` of a `time` wait whose `untilMs` is a number; else NULL (§8 "a workflow suspends").
        wakeAtMs: kind === 'time' && i.wakeAtMs !== undefined ? Math.trunc(i.wakeAtMs) : null, ...(park ? { park } : {}),
      });
    },
    async markWaitWoken(i) {
      const { orgId } = at(i, 'markWaitWoken', true);
      return impl.woken(orgId, gate('runId', i.runId), gateId('waitKey', i.waitKey, LONG), whole('suspendSeq', i.suspendSeq));
    },
    async pickDueWaits(i) {
      const l = at(i, 'pickDueWaits');
      if (l.person) return [];
      const orgs = [...new Set([l.orgId, ...(i.orgs ?? []).map((o, n) => (o === '' ? '' : gate(`orgs[${n}]`, o)))])];
      return impl.pick(orgs, i.now === undefined ? null : Math.trunc(i.now), i.wakeEvented === true);
    },
    async readWaits(i) {
      const l = at(i, 'readWaits');
      return l.person ? [] : impl.readWaits(l.orgId, gate('runId', i.runId));
    },
    async takeOver(i) {
      const { orgId } = at(i, 'takeOver', true);
      const dead = 'deadProcessId' in i.from ? gate('from.deadProcessId', i.from.deadProcessId) : null;
      const mode = dead !== null ? 'dead' as const : 'released' in i.from && i.from.released === true ? 'released' as const
        : 'none' in i.from && i.from.none === true ? 'none' as const : 'parked' in i.from && i.from.parked === true ? 'parked' as const : undefined;
      if (mode === undefined) throw new StoreValueError('from', 'names a dead holder, a released row, a row with no executor record or a parked row');
      return impl.takeOver(orgId, { runId: gate('runId', i.runId), seenEpoch: whole('seenEpoch', i.seenEpoch), dead, holder: gateHolder(i.holder), mode });
    },
    async releaseExecution(i) {
      const { orgId } = at(i, 'releaseExecution', true);
      return impl.release(orgId, gate('runId', i.runId), whole('attemptEpoch', i.attemptEpoch, 1), gate('processId', i.processId));
    },
    async settleExecution(i) {
      const { orgId } = at(i, 'settleExecution', true);
      const to = i.to;
      let plan: 'released' | 'cleared' | { parked: string; outcomeAskMs: number | undefined };
      if (to === 'released' || to === 'cleared') plan = to;
      else if (typeof to === 'object' && to !== null && typeof to.parked === 'string') plan = { parked: to.parked, outcomeAskMs: to.outcomeAskMs === undefined ? undefined : whole('to.outcomeAskMs', to.outcomeAskMs, 1) };
      else throw new StoreValueError('to', 'must be released, cleared or { parked: <reason> }');
      if (i.finalEvent !== undefined && plan !== 'cleared') throw new StoreValueError('finalEvent', 'is written only with the clear (to: cleared)');
      return impl.settleExec(orgId, gate('runId', i.runId), gate('holdId', i.holdId), plan, gateFinalEvent(i.finalEvent));
    },
    async failRun(i) {
      const { orgId } = at(i, 'failRun', true);
      return impl.fail(orgId, {
        runId: gate('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), error: gateError(i.error), ...gateByCall(i.by),
        ...(i.attemptStart ? { attemptStart: i.attemptStart } : {}), ...(i.lockToken !== undefined ? { lockToken: gate('lockToken', i.lockToken) } : {}),
      });
    },
    async resumeFailedRun(i) {
      const { orgId } = at(i, 'resumeFailedRun', true);
      const l = i.lock;
      if (l && !(Number.isSafeInteger(l.ttlMs) && l.ttlMs > 0)) throw new StoreValueError('lock.ttlMs', `must be a whole number of milliseconds above 0, got ${l.ttlMs}`);
      const lock = l ? { owner: gate('lock.owner', l.owner), token: gate('lock.token', l.token), ttlMs: l.ttlMs, ...(l.processId !== undefined ? { processId: gate('lock.processId', l.processId) } : {}), ...(l.holdId !== undefined ? { holdId: gate('lock.holdId', l.holdId) } : {}) } : undefined;
      return impl.resume(orgId, { runId: gate('runId', i.runId), ...(i.holder ? { holder: gateHolder(i.holder) } : {}), ...(lock ? { lock } : {}) });
    },
    async readRun(i) {
      const l = at(i, 'readRun');
      // A person's port reads a run only through its runs' owner (the run read of A14); here the organization's rows.
      return l.person ? [] : impl.readRun(l.orgId, gate('runId', i.runId));
    },
    async readModelSteps(i) {
      const l = at(i, 'readModelSteps');
      const ids = [...new Set(i.runIds.map((r) => gate('runId', r)))];
      if (l.person || ids.length === 0) return [];
      // A page of ids per statement: bound parameters stay well under every engine's limit.
      const out: Array<{ runId: string; value: unknown }> = [];
      for (let k = 0; k < ids.length; k += 500) out.push(...await impl.readModelSteps(l.orgId, ids.slice(k, k + 500)));
      return out;
    },
  };
}


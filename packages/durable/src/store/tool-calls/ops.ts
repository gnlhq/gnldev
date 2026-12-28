// The tool-calls domain's operations (plan A4a, §2.2 `store/<domain>/ops.ts`): one function per §8 row of the call-mode
// half, with its typed input and result, and the store-kind dispatch to sql.ts or mongo.ts. Here, once for every
// store: THE ORGANIZATION FROM THE BOUND PORT, the id gate, the refusal of a person's port where an operation decides,
// and today's retry-then-loud-error discipline of the taint mark.
import { createHash } from 'node:crypto';
import { stableStringify } from '../../hash.js';
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { isExactTime, type ExactTime } from '../time.js';
import { digestBytes, gateId, payloadText } from '../values.js';
import { CROSS_RUN_BATCH } from './rules.js';
import { gateDigest, gateHeld, gateSideKey, gateSuccessSide, sideOps, type SideImpl } from './side-ops.js';
import type { HeldSide, SideKey, SuccessSide } from './side-types.js';
import type { WindowImpl } from './window-paths.js';
import { windowOps } from './window-ops.js';
import type {
  AnswerAnswer, AskAnswer, CompClaimAnswer, CountersRead, DecideCallAnswer, DecideCallInput, ReleasePassAnswer, CompensationRow, JudgePair, JudgeStamp, AskInput, AppendEventInput, FinalEventInput, CallFacts, CallRow, RunCallRow, QuestionKind, QuestionRow, ClaimAnswer, EndAnswer, EndCallInput, GiveBackAnswer, Holder, LateReport, LoopChain, LoopChainInput,
  RecordTaintInput, RenewAnswer, RunAnswer, RunTaintRow, SeatAnswer, SettleCallAnswer, SettleCallDueInput, SettleCallInput, SettledEventAnswer, SlotAnswer, TaintAnswer, ThreadTaintRow, ToolCallsOps,
} from './types.js';

/** A call's first-write facts, gated: every id checked, the digest as its 8 bytes. */
export interface GatedFacts extends Omit<CallFacts, 'argsHash' | 'requestRootId' | 'delegation'> {
  readonly argsHash: Buffer;
  readonly requestRootId: string;
  readonly delegation: boolean;
}

/** What sql.ts and mongo.ts implement, with the organization resolved and every id gated. */
export interface ToolCallsImpl extends SideImpl, WindowImpl {
  appendRunEvent(orgId: string, runId: string, seq: number, payload: string): Promise<'appended' | 'lost'>;
  takeSeat(orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; maxToolCalls: number; placeholderRoot: boolean; passToken: string | null }): Promise<SeatAnswer>;
  decideCall(orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; state: DecideCallInput['state']; result: string; over?: { state: string; claimEpoch: number } }): Promise<DecideCallAnswer>;
  concludeDead(orgId: string, i: { callId: string; claimEpoch: number; holdId: string; renewedAt: ExactTime | null }): Promise<'marked' | 'unchanged'>;
  markNotRun(orgId: string, i: { callId: string; claimEpoch: number }): Promise<'marked' | 'unchanged'>;
  releasePass(orgId: string, i: { runId: string; callId: string; passToken: string }): Promise<ReleasePassAnswer>;
  settleCall(orgId: string, i: { runId: string; callId: string; judged: { state: string; claimEpoch: number; attempt: number | null; declaredNotDoneAttempts: number | null }; result: string; priorFailure: string | null; sideRecords: string | null; sides?: readonly SuccessSide[]; declaredBy?: { by: string; note: string | null }; isLive?: SettleCallInput['isLive']; isLiveSide?: SettleCallInput['isLiveSide'] }): Promise<SettleCallAnswer>;
  settleCallDue(orgId: string, i: { runId: string; callId: string; sides?: readonly SuccessSide[]; isLiveSide?: SettleCallDueInput['isLiveSide'] }): Promise<'written' | 'moved' | 'no-run'>;
  takeSlot(orgId: string, i: { runId: string; attemptEpoch: number; callId: string; requestRootId: string; maxConcurrency: number; claimTtlMs: number; placeholderRoot: boolean }): Promise<SlotAnswer>;
  takeClaim(orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; claimTtlMs: number; holdId: string; processId: string | null; sideRecords: string | null; over?: { state: string; claimEpoch: number }; refusal: string | null }): Promise<ClaimAnswer>;
  renewClaim(orgId: string, i: { runId: string; holder: Holder; slotRequestRootId?: string; sides?: readonly SideKey[] }): Promise<RenewAnswer>;
  endCall(orgId: string, i: { runId: string; holder: Holder; ending: EndCallInput['ending']; isLive?: EndCallInput['isLive']; sides?: readonly SuccessSide[]; keepSides?: boolean; isLiveSide?: EndCallInput['isLiveSide'] }): Promise<EndAnswer>;
  recordSettledEvent(orgId: string, i: { runId: string; attemptEpoch: number; callId: string; seq: number; payload: string }): Promise<SettledEventAnswer>;
  giveBack(orgId: string, i: { runId: string; holder: Holder; prior?: CallRow; sides?: readonly HeldSide[] }): Promise<GiveBackAnswer>;
  readCall(orgId: string, by: { callId: string } | { runId: string; toolCallId: string }): Promise<CallRow | undefined>;
  readLateReports(orgId: string, callId: string): Promise<LateReport[]>;
  listRunCalls(orgId: string, runId: string): Promise<RunCallRow[]>;
  recordTaint(orgId: string, i: { runId: string; source: RecordTaintInput['source']; toolCallId: string; toolName: string; reason: string | null; threadId: string | null }): Promise<TaintAnswer>;
  readTaint(orgId: string, runId: string, slot: 'first' | 'direct'): Promise<RunTaintRow | undefined>;
  readThreadTaint(orgId: string, threadId: string): Promise<ThreadTaintRow | undefined>;
  mergeTaintProvenance(orgId: string, threadId: string, hashes: readonly string[]): Promise<'merged' | 'no-thread'>;
  readLoopChain(orgId: string, runId: string): Promise<LoopChain | undefined>;
  readRunEpoch(orgId: string, runId: string): Promise<number | undefined>;
  readCounters(orgId: string, runId: string, requestRootId: string | undefined): Promise<CountersRead>;
  claimJudgeSlot(orgId: string, runId: string, slotNo: number, toolCallId: string): Promise<'claimed' | 'taken' | 'no-run'>;
  recordLoopChain(orgId: string, i: { runId: string; toolName: string; argsHash: string; status: LoopChainInput['status'] }): Promise<LoopChain | undefined>;
  deleteCrossRunBatch(orgId: string, batchSize: number): Promise<number>;
  askPerson(orgId: string, i: AskPlan): Promise<AskAnswer>;
  answerQuestion(orgId: string, i: AnswerPlan): Promise<AnswerAnswer>;
  refuseSuspended(orgId: string, i: { runId: string; callId: string; result: string; declined?: { requestRootId: string; toolName: string; digest: string } }): Promise<'denied' | 'settled' | 'no-run'>;
  readQuestions(orgId: string, runId: string, callAddressHash: Buffer): Promise<QuestionRow[]>;
  readAnswers(orgId: string, runId: string): Promise<RunAnswer[]>;
  recordTaskSpec(orgId: string, i: { runId: string; callId: string; taskRunId: string; spec: string }): Promise<'recorded' | 'kept'>;
  readTaskSpec(orgId: string, callId: string): Promise<{ spec: unknown; taskRunId: string; condemned: boolean } | undefined>;
  condemnTask(orgId: string, runId: string, callId: string): Promise<{ mark: 'written' | 'kept' | 'no-call'; task: 'written' | 'kept' | 'not-born' }>;
  runCompensated(orgId: string, runId: string): Promise<boolean>;
  readJudge(orgId: string, k: JudgeKey): Promise<(JudgeStamp & { verdict: string }) | undefined>;
  writeJudge(orgId: string, k: JudgeKey, v: { verdict: string; stamp: JudgeStamp; byCallRef: string; over?: JudgeStamp & { verdict: string } }): Promise<string>;
  condemnRun(orgId: string, runId: string): Promise<'written' | 'kept' | 'no-run'>;
  readCompensation(orgId: string, callId: string): Promise<CompensationRow | undefined>;
  claimCompensation(orgId: string, i: { runId: string; callId: string; processId: string; providerKey: string }): Promise<CompClaimAnswer>;
  settleCompensation(orgId: string, i: { runId: string; callId: string; claimEpoch: number; outcome: { result: string } | { error: string; attempts: number } }): Promise<'written' | 'lost'>;
}

/** An ask, gated: the call's facts, its address digest (sha256 of `call_address`, §4.3), the JSON values as text. */
export interface AskPlan {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: GatedFacts;
  readonly callAddressHash: Buffer;
  readonly pass: AskInput['pass'];
  readonly holder?: Holder;
  readonly over?: { state: string; claimEpoch: number };
  readonly kind: QuestionKind;
  readonly needs: 'confirm' | 'approve';
  readonly questionId: string;
  readonly prompt: string;
  readonly sentinel: string;
  /** Today's output of a found denial, `{ __denied: true, reason }`, as text. */
  readonly denial: string;
  readonly sides?: readonly HeldSide[];
}

/** An answer, gated. */
export interface AnswerPlan {
  readonly runId: string;
  readonly callAddress: string;
  readonly callAddressHash: Buffer;
  readonly toolCallId: string;
  /** The question id answered; null: the call's latest question of the kind. */
  readonly questionId: string | null;
  readonly grants: 'confirm' | 'approve' | null;
  readonly about: 'approval' | 'outcome';
  readonly decision: boolean;
  readonly answeredBy: string | null;
  readonly answeredAs: string;
  readonly answer: string | null;
  readonly actor: string | null;
  readonly requestHash: Buffer | null;
  readonly delegation: boolean;
}

/** A judge pair's key: its thread and tool, the two digests SORTED (`lo`, `hi`; the question is symmetric). */
export interface JudgeKey { readonly threadId: string; readonly toolName: string; readonly lo: Buffer; readonly hi: Buffer }

/** THE CALL'S ADDRESS DIGEST (§4.3: sha256, fixed length, computed by the engine): every key in the address's place. */
export const callAddressHash = (address: string): Buffer => createHash('sha256').update(address, 'utf8').digest();

const gate = (field: string, v: unknown) => gateId(field, v);
function gateGrants(v: unknown): 'confirm' | 'approve' {
  if (v !== 'confirm' && v !== 'approve') throw new StoreValueError('grants', `must be confirm or approve, got ${String(v)}`);
  return v;
}
function judgeKey(i: JudgePair): JudgeKey {
  const a = digestBytes('digests[0]', i.digests[0]);
  const b = digestBytes('digests[1]', i.digests[1]);
  const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
  return { threadId: gateId('threadId', i.threadId), toolName: gateId('toolName', i.toolName), lo, hi };
}
const gateStamp = (s: JudgeStamp): JudgeStamp => ({ judgeModel: gateId('judgeModel', s.judgeModel), promptVersion: gateId('promptVersion', s.promptVersion), rulesetVersion: gateId('rulesetVersion', s.rulesetVersion) });
const KINDS: ReadonlySet<string> = new Set(['guard', 'confirm', 'approve', 'duplicate', 'semantic', 'taint', 'outcome', 'nested']);
const gateOpt = (field: string, v: string | undefined): string | undefined => (v === undefined ? undefined : gateId(field, v));
const LONG = Number.MAX_SAFE_INTEGER;
/**
 * The lowest run epoch a call's write names: 0 is a run BORN by a primitive's first write (`birthIfMissing`, never
 * entered), whose calls a primitive (`durableTool` on a hand-made ctx) still writes, as it wrote them before B4 S2.2.
 * The fence is unchanged: the statement compares it with the run row's own `attempt_epoch`.
 */
const RUN_EPOCH_MIN = 0;
const STATES: ReadonlySet<string> = new Set(['running', 'succeeded', 'failed', 'denied', 'skipped', 'reflected', 'refused', 'suspended', 'given_back', 'canceled']);
const ENDINGS: ReadonlySet<string> = new Set(['succeeded', 'failed', 'denied', 'reflected', 'refused']);
const SOURCES: ReadonlySet<string> = new Set(['tool', 'processor', 'inherited']);

function whole(field: string, v: number, min = 0): number {
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}

function gateFacts(runId: string, c: CallFacts): GatedFacts {
  if (typeof c.sideEffect !== 'boolean') throw new StoreValueError('call.sideEffect', 'must be true or false');
  return {
    callId: gate('call.callId', c.callId), toolCallId: gate('call.toolCallId', c.toolCallId), toolName: gate('call.toolName', c.toolName),
    requestRootId: c.requestRootId === undefined ? runId : gate('call.requestRootId', c.requestRootId),
    callAddress: gateId('call.callAddress', c.callAddress, LONG), argsHash: digestBytes('call.argsHash', c.argsHash, 8),
    ...(c.subjectId !== undefined ? { subjectId: gate('call.subjectId', c.subjectId) } : {}),
    sideEffect: c.sideEffect, delegation: c.delegation === true,
    ...(c.idempotencyKey !== undefined ? { idempotencyKey: gateId('call.idempotencyKey', c.idempotencyKey, LONG) } : {}),
  };
}

function gateHolder(h: Holder): Holder {
  return { callId: gate('holder.callId', h.callId), claimEpoch: whole('holder.claimEpoch', h.claimEpoch, 1), holdId: gate('holder.holdId', h.holdId), attempt: whole('holder.attempt', h.attempt, 1) };
}

/** A final event (FinalEventInput) gated as an append's: its number and its payload text. */
export function gateFinalEvent(f: FinalEventInput | undefined): { seq: number; payload: string } | undefined {
  return f === undefined ? undefined : { seq: whole('finalEvent.seq', f.seq, 1), payload: payloadOf(f.event) };
}

/** The event's payload as today's executor stores it: `kind`, `data`, `step` (`run-events.ts:86-92`). */
function payloadOf(e: AppendEventInput['event']): string {
  if (typeof e?.kind !== 'string' || e.kind === '') throw new StoreValueError('event.kind', 'must be a text');
  return payloadText({ kind: e.kind, ...(e.data !== undefined ? { data: e.data } : {}), ...(e.step !== undefined ? { step: e.step } : {}) });
}

/** The tool-calls domain of `store`, over its implementation. */
export function toolCallsOps(store: () => Store, impl: ToolCallsImpl): ToolCallsOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  const heldOf = (sides: readonly HeldSide[] | undefined) => (sides ? { sides: sides.map((s, n) => gateHeld(`sides[${n}]`, s)) } : {});
  return {
    ...sideOps(impl, { at, gateFacts, gateHolder, whole }),
    ...windowOps(impl, { at, gateFacts, whole }),
    async appendRunEvent(i) {
      const { orgId } = at(i, 'appendRunEvent', true);
      return impl.appendRunEvent(orgId, gate('runId', i.runId), whole('seq', i.seq), payloadOf(i.event));
    },
    async takeSeat(i) {
      const { orgId } = at(i, 'takeSeat', true);
      const runId = gate('runId', i.runId);
      return impl.takeSeat(orgId, {
        runId, attemptEpoch: whole('attemptEpoch', i.attemptEpoch, RUN_EPOCH_MIN), call: gateFacts(runId, i.call), maxToolCalls: whole('maxToolCalls', i.maxToolCalls), placeholderRoot: i.placeholderRoot === true,
        passToken: gateOpt('passToken', i.passToken) ?? null,
      });
    },
    async decideCall(i) {
      const { orgId } = at(i, 'decideCall', true);
      const runId = gate('runId', i.runId);
      if (i.state !== 'denied' && i.state !== 'skipped' && i.state !== 'reflected') throw new StoreValueError('state', `must be denied, skipped or reflected, got ${String(i.state)}`);
      if (i.over && !STATES.has(i.over.state)) throw new StoreValueError('over.state', `is not a call state: ${String(i.over.state)}`);
      return impl.decideCall(orgId, {
        runId, attemptEpoch: whole('attemptEpoch', i.attemptEpoch, RUN_EPOCH_MIN), call: gateFacts(runId, i.call), state: i.state, result: payloadText(i.result),
        ...(i.over ? { over: { state: i.over.state, claimEpoch: whole('over.claimEpoch', i.over.claimEpoch) } } : {}),
      });
    },
    async concludeDead(i) {
      const { orgId } = at(i, 'concludeDead', true);
      // The renewal stamp as read (exact): a renewal since the read is a claim the mark was not judged over.
      const renewedAt = i.seen?.renewedAt;
      if (renewedAt !== null && !isExactTime(renewedAt)) throw new StoreValueError('seen.renewedAt', 'is the claim\'s renewal stamp as read (an exact time, or null)');
      return impl.concludeDead(orgId, { callId: gate('callId', i.callId), claimEpoch: whole('seen.claimEpoch', i.seen.claimEpoch, 1), holdId: gate('seen.holdId', i.seen.holdId), renewedAt });
    },
    async markNotRun(i) {
      const { orgId } = at(i, 'markNotRun', true);
      return impl.markNotRun(orgId, { callId: gate('callId', i.callId), claimEpoch: whole('seen.claimEpoch', i.seen.claimEpoch) });
    },
    async releasePass(i) {
      const { orgId } = at(i, 'releasePass', true);
      return impl.releasePass(orgId, { runId: gate('runId', i.runId), callId: gate('callId', i.callId), passToken: gate('passToken', i.passToken) });
    },
    async settleCall(i) {
      const { orgId } = at(i, 'settleCall', true);
      if (!STATES.has(i.judged?.state)) throw new StoreValueError('judged.state', `is not a call state: ${String(i.judged?.state)}`);
      if (i.priorFailure !== undefined && typeof i.priorFailure.error !== 'string') throw new StoreValueError('priorFailure.error', 'must be a text');
      const by = i.declaredBy === undefined ? undefined
        : { by: gateId('declaredBy.by', i.declaredBy.by), note: i.declaredBy.note === undefined ? null : gateId('declaredBy.note', i.declaredBy.note, Number.MAX_SAFE_INTEGER) };
      return impl.settleCall(orgId, {
        runId: gate('runId', i.runId), callId: gate('callId', i.callId),
        judged: { state: i.judged.state, claimEpoch: whole('judged.claimEpoch', i.judged.claimEpoch), attempt: i.judged.attempt === null ? null : whole('judged.attempt', i.judged.attempt),
          declaredNotDoneAttempts: i.judged.declaredNotDoneAttempts === undefined || i.judged.declaredNotDoneAttempts === null ? null : whole('judged.declaredNotDoneAttempts', i.judged.declaredNotDoneAttempts) },
        result: payloadText(i.result), priorFailure: i.priorFailure === undefined ? null : stableStringify({ error: i.priorFailure.error }),
        sideRecords: i.sideRecords === undefined || i.sideRecords === null ? null : stableStringify(i.sideRecords), ...(by ? { declaredBy: by } : {}),
        ...(i.sides ? { sides: i.sides.map((s, n) => gateSuccessSide(`sides[${n}]`, s)) } : {}), ...(i.isLive ? { isLive: i.isLive } : {}), ...(i.isLiveSide ? { isLiveSide: i.isLiveSide } : {}),
      });
    },
    async settleCallDue(i) {
      const { orgId } = at(i, 'settleCallDue', true);
      return impl.settleCallDue(orgId, {
        runId: gate('runId', i.runId), callId: gate('callId', i.callId),
        ...(i.sides ? { sides: i.sides.map((s, n) => gateSuccessSide(`sides[${n}]`, s)) } : {}), ...(i.isLiveSide ? { isLiveSide: i.isLiveSide } : {}),
      });
    },
    async takeSlot(i) {
      const { orgId } = at(i, 'takeSlot', true);
      // A cap of 0 refuses at once and never waits (ruling V16).
      if (i.maxConcurrency === 0) throw new StoreValueError('maxConcurrency', 'is 0: no tool call of this request may run (a cap of 0 refuses every call)');
      return impl.takeSlot(orgId, {
        runId: gate('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, RUN_EPOCH_MIN), callId: gate('callId', i.callId), requestRootId: gate('requestRootId', i.requestRootId),
        maxConcurrency: whole('maxConcurrency', i.maxConcurrency, 1), claimTtlMs: whole('claimTtlMs', i.claimTtlMs, 1), placeholderRoot: i.placeholderRoot === true,
      });
    },
    async takeClaim(i) {
      const { orgId } = at(i, 'takeClaim', true);
      const runId = gate('runId', i.runId);
      if (i.over && !STATES.has(i.over.state)) throw new StoreValueError('over.state', `is not a call state: ${String(i.over.state)}`);
      return impl.takeClaim(orgId, {
        runId, attemptEpoch: whole('attemptEpoch', i.attemptEpoch, RUN_EPOCH_MIN), call: gateFacts(runId, i.call), claimTtlMs: whole('claimTtlMs', i.claimTtlMs, 1),
        holdId: gate('holdId', i.holdId), processId: gateOpt('processId', i.processId) ?? null,
        sideRecords: i.sideRecords === undefined || i.sideRecords === null ? null : stableStringify(i.sideRecords),
        ...(i.over ? { over: { state: i.over.state, claimEpoch: whole('over.claimEpoch', i.over.claimEpoch) } } : {}),
        refusal: i.refusal === undefined ? null : payloadText(i.refusal),
      });
    },
    async renewClaim(i) {
      const { orgId } = at(i, 'renewClaim', true);
      return impl.renewClaim(orgId, {
        runId: gate('runId', i.runId), holder: gateHolder(i.holder), ...(i.slotRequestRootId !== undefined ? { slotRequestRootId: gate('slotRequestRootId', i.slotRequestRootId) } : {}),
        ...(i.sides ? { sides: i.sides.map((s, n) => gateSideKey(`sides[${n}]`, s)) } : {}),
      });
    },
    async endCall(i) {
      const { orgId } = at(i, 'endCall', true);
      if (!ENDINGS.has(i.ending?.state)) throw new StoreValueError('ending.state', `must be one of ${[...ENDINGS].join(', ')}, got ${String(i.ending?.state)}`);
      if (i.ending.state === 'failed' && typeof i.ending.error !== 'string') throw new StoreValueError('ending.error', 'must be a text');
      return impl.endCall(orgId, {
        runId: gate('runId', i.runId), holder: gateHolder(i.holder), ending: i.ending, ...(i.isLive ? { isLive: i.isLive } : {}),
        ...(i.sides ? { sides: i.sides.map((s, n) => gateSuccessSide(`sides[${n}]`, s)) } : {}), ...(i.keepSides ? { keepSides: true } : {}), ...(i.isLiveSide ? { isLiveSide: i.isLiveSide } : {}),
      });
    },
    async recordSettledEvent(i) {
      const { orgId } = at(i, 'recordSettledEvent', true);
      return impl.recordSettledEvent(orgId, { runId: gate('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, RUN_EPOCH_MIN), callId: gate('callId', i.callId), seq: whole('seq', i.seq), payload: payloadOf(i.event) });
    },
    async giveBack(i) {
      const { orgId } = at(i, 'giveBack', true);
      return impl.giveBack(orgId, { runId: gate('runId', i.runId), holder: gateHolder(i.holder), ...(i.prior ? { prior: i.prior } : {}), ...heldOf(i.sides) });
    },
    async readCall(i) {
      const l = at(i, 'readCall');
      return l.person ? undefined : impl.readCall(l.orgId, { callId: gate('callId', i.callId) });
    },
    async readCallOf(i) {
      const l = at(i, 'readCallOf');
      return l.person ? undefined : impl.readCall(l.orgId, { runId: gate('runId', i.runId), toolCallId: gate('toolCallId', i.toolCallId) });
    },
    async listRunCalls(i) {
      const l = at(i, 'listRunCalls');
      if (l.person) return [];
      const rows = await impl.listRunCalls(l.orgId, gate('runId', i.runId));
      // `tool_call_id` byte order (today's listing walks `<run>:tool:<id>` keys in key order).
      return rows.sort((a, b) => Buffer.compare(Buffer.from(a.toolCallId, 'utf8'), Buffer.from(b.toolCallId, 'utf8')));
    },
    async readLateReports(i) {
      const l = at(i, 'readLateReports');
      return l.person ? [] : impl.readLateReports(l.orgId, gate('callId', i.callId));
    },
    async recordTaint(i) {
      const { orgId } = at(i, 'recordTaint', true);
      if (!SOURCES.has(i.source)) throw new StoreValueError('source', `must be tool, processor or inherited, got ${String(i.source)}`);
      const plan = {
        runId: gate('runId', i.runId), source: i.source, toolCallId: gate('toolCallId', i.toolCallId), toolName: gate('toolName', i.toolName),
        reason: i.reason === undefined ? null : gateId('reason', i.reason, LONG), threadId: gateOpt('threadId', i.threadId) ?? null,
      };
      // Today's discipline (`claimTaint`, `taint.ts:85-101`): retried, then said LOUDLY, never thrown — the mark is
      // written at the untrusted tool's invocation, and throwing would kill that tool.
      let last: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try { return await impl.recordTaint(orgId, plan); } catch (e) { last = e; }
      }
      console.error(
        `@gnldev/durable: FAILED to persist run taint for '${plan.runId}' after 3 attempts — the prompt-injection defense may be DISARMED. ` +
        `Last error: ${String((last as Error)?.message ?? last)}`,
      );
      return { run: 'failed' };
    },
    async readTaint(i) {
      const l = at(i, 'readTaint');
      return l.person ? undefined : impl.readTaint(l.orgId, gate('runId', i.runId), i.slot ?? 'first');
    },
    async readThreadTaint(i) {
      const l = at(i, 'readThreadTaint');
      return l.person ? undefined : impl.readThreadTaint(l.orgId, gate('threadId', i.threadId));
    },
    async mergeTaintProvenance(i) {
      const { orgId } = at(i, 'mergeTaintProvenance', true);
      const threadId = gate('threadId', i.threadId);
      if (!Array.isArray(i.hashes)) throw new StoreValueError('hashes', 'must be a list of texts');
      const hashes = i.hashes.map((h, n) => gateId(`hashes[${n}]`, h));
      if (hashes.length === 0) return 'merged';
      // Today's discipline (`recordTaintProvenance`, `taint.ts:179-197`): retried, then said LOUDLY, never thrown. A
      // MISSING record is the safe side (the expiry keeps the taint); a PARTIAL one could expire it early.
      let last: unknown;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try { return await impl.mergeTaintProvenance(orgId, threadId, hashes); } catch (e) { last = e; }
      }
      console.error(
        `@gnldev/durable: FAILED to record taint content provenance for thread '${threadId}' after 3 attempts — ` +
        `if an OLDER provenance record exists, the content-window taint may EXPIRE EARLY while this run's ` +
        `poisoned content is still visible. Last error: ${String((last as Error)?.message ?? last)}`,
      );
      return 'failed';
    },
    async readLoopChain(i) {
      const l = at(i, 'readLoopChain');
      return l.person ? undefined : impl.readLoopChain(l.orgId, gate('runId', i.runId));
    },
    async readRunEpoch(i) {
      const l = at(i, 'readRunEpoch');
      return l.person ? undefined : impl.readRunEpoch(l.orgId, gate('runId', i.runId));
    },
    async readCounters(i) {
      const l = at(i, 'readCounters');
      return l.person ? {} : impl.readCounters(l.orgId, gate('runId', i.runId), gateOpt('requestRootId', i.requestRootId));
    },
    async claimJudgeSlot(i) {
      const { orgId } = at(i, 'claimJudgeSlot', true);
      return impl.claimJudgeSlot(orgId, gate('runId', i.runId), whole('slotNo', i.slotNo), gate('toolCallId', i.toolCallId));
    },
    async recordLoopChain(i) {
      const { orgId } = at(i, 'recordLoopChain', true);
      if (!STATES.has(i.status)) throw new StoreValueError('status', `is not a call state: ${String(i.status)}`);
      digestBytes('argsHash', i.argsHash, 8);
      return impl.recordLoopChain(orgId, { runId: gate('runId', i.runId), toolName: gate('toolName', i.toolName), argsHash: i.argsHash, status: i.status });
    },
    async askPerson(i) {
      const { orgId } = at(i, 'askPerson', true);
      const runId = gate('runId', i.runId);
      if (!KINDS.has(i.kind)) throw new StoreValueError('kind', `is not a question kind: ${String(i.kind)}`);
      if (i.needs !== 'confirm' && i.needs !== 'approve') throw new StoreValueError('needs', 'must be confirm or approve');
      if (!['before-claim', 'gate8', 'time-limit'].includes(i.pass)) throw new StoreValueError('pass', `must be before-claim, gate8 or time-limit, got ${String(i.pass)}`);
      if (i.pass !== 'before-claim' && !i.holder) throw new StoreValueError('holder', `is required by a question asked at ${i.pass}`);
      if (i.pass === 'time-limit' && i.kind !== 'outcome') throw new StoreValueError('kind', 'of a time-limit question is outcome');
      if (i.kind === 'nested' && i.pass !== 'gate8') throw new StoreValueError('kind', 'nested is a question the body returned: asked at gate8 only');
      if (i.prompt === undefined || i.sentinel === undefined) throw new StoreValueError('prompt', 'and the sentinel are written with every question');
      const call = gateFacts(runId, i.call);
      return impl.askPerson(orgId, {
        runId, attemptEpoch: whole('attemptEpoch', i.attemptEpoch, RUN_EPOCH_MIN), call, callAddressHash: callAddressHash(call.callAddress), pass: i.pass,
        ...(i.holder ? { holder: gateHolder(i.holder) } : {}), ...(i.over ? { over: { state: i.over.state, claimEpoch: whole('over.claimEpoch', i.over.claimEpoch) } } : {}),
        kind: i.kind, needs: i.needs, questionId: gate('questionId', i.questionId), prompt: payloadText(i.prompt), sentinel: payloadText(i.sentinel),
        denial: payloadText({ __denied: true, reason: gateId('denialReason', i.denialReason, LONG) }), ...heldOf(i.sides),
      });
    },
    async answerQuestion(i) {
      const { orgId } = at(i, 'answerQuestion', true);
      if (typeof i.decision !== 'boolean') throw new StoreValueError('decision', 'must be true or false');
      const callAddress = gateId('call.callAddress', i.call.callAddress, LONG);
      return impl.answerQuestion(orgId, {
        runId: gate('runId', i.runId), callAddress, callAddressHash: callAddressHash(callAddress), toolCallId: gate('call.toolCallId', i.call.toolCallId), decision: i.decision,
        questionId: i.questionId === undefined ? null : gateId('questionId', i.questionId, LONG),
        grants: i.grants === undefined ? null : gateGrants(i.grants),
        about: i.about === undefined || i.about === 'approval' ? 'approval' : i.about === 'outcome' ? 'outcome' : (() => { throw new StoreValueError('about', 'must be approval or outcome'); })(),
        answeredBy: gateOpt('answeredBy', i.answeredBy) ?? null, answeredAs: gate('answeredAs', i.answeredAs), answer: i.answer === undefined ? null : stableStringify(i.answer),
        actor: i.actor === undefined ? null : gateId('actor', i.actor, LONG), requestHash: i.requestHash === undefined ? null : digestBytes('requestHash', i.requestHash),
        delegation: i.delegation === true,
      });
    },
    async refuseSuspended(i) {
      const { orgId } = at(i, 'refuseSuspended', true);
      return impl.refuseSuspended(orgId, {
        runId: gate('runId', i.runId), callId: gate('callId', i.callId), result: payloadText(i.result),
        ...(i.declined ? { declined: { requestRootId: gate('declined.requestRootId', i.declined.requestRootId), toolName: gate('declined.toolName', i.declined.toolName), digest: gateDigest('declined.digest', i.declined.digest) } } : {}),
      });
    },
    async readAnswers(i) {
      const l = at(i, 'readAnswers');
      return l.person ? [] : impl.readAnswers(l.orgId, gate('runId', i.runId));
    },
    async readQuestions(i) {
      const l = at(i, 'readQuestions');
      return l.person ? [] : impl.readQuestions(l.orgId, gate('runId', i.runId), callAddressHash(gateId('callAddress', i.callAddress, LONG)));
    },
    async recordTaskSpec(i) {
      const { orgId } = at(i, 'recordTaskSpec', true);
      if (i.spec === undefined) throw new StoreValueError('spec', 'is required');
      return impl.recordTaskSpec(orgId, { runId: gate('runId', i.runId), callId: gate('callId', i.callId), taskRunId: gate('taskRunId', i.taskRunId), spec: payloadText(i.spec) });
    },
    async readTaskSpec(i) {
      const l = at(i, 'readTaskSpec');
      return l.person ? undefined : impl.readTaskSpec(l.orgId, gate('callId', i.callId));
    },
    async condemnTask(i) {
      const { orgId } = at(i, 'condemnTask', true);
      return impl.condemnTask(orgId, gate('runId', i.runId), gate('callId', i.callId));
    },
    async runCompensated(i) {
      const { orgId } = at(i, 'runCompensated');
      return impl.runCompensated(orgId, gate('runId', i.runId));
    },
    async readJudgeVerdict(i) {
      const l = at(i, 'readJudgeVerdict');
      if (l.person) return { state: 'none' };
      const row = await impl.readJudge(l.orgId, judgeKey(i));
      if (!row) return { state: 'none' };
      const same = row.judgeModel === i.stamp.judgeModel && row.promptVersion === i.stamp.promptVersion && row.rulesetVersion === i.stamp.rulesetVersion;
      return same ? { state: 'fresh', verdict: row.verdict } : { state: 'stale', seen: row };
    },
    async recordJudgeVerdict(i) {
      const { orgId } = at(i, 'recordJudgeVerdict', true);
      return impl.writeJudge(orgId, judgeKey(i), { verdict: gate('verdict', i.verdict), stamp: gateStamp(i.stamp), byCallRef: gate('byCallRef', i.byCallRef), ...(i.over ? { over: { ...gateStamp(i.over), verdict: i.over.verdict } } : {}) });
    },
    async condemnRun(i) {
      const { orgId } = at(i, 'condemnRun', true);
      return impl.condemnRun(orgId, gate('runId', i.runId));
    },
    async readCompensation(i) {
      const l = at(i, 'readCompensation');
      return l.person ? undefined : impl.readCompensation(l.orgId, gate('callId', i.callId));
    },
    async claimCompensation(i) {
      const { orgId } = at(i, 'claimCompensation', true);
      return impl.claimCompensation(orgId, { runId: gate('runId', i.runId), callId: gate('callId', i.callId), processId: gate('processId', i.processId), providerKey: gateId('providerKey', i.providerKey, LONG) });
    },
    async settleCompensation(i) {
      const { orgId } = at(i, 'settleCompensation', true);
      const o = 'result' in i.outcome ? { result: payloadText(i.outcome.result ?? null) } : { error: gateId('error', i.outcome.error, LONG), attempts: whole('attempts', i.outcome.attempts, 1) };
      return impl.settleCompensation(orgId, { runId: gate('runId', i.runId), callId: gate('callId', i.callId), claimEpoch: whole('claimEpoch', i.claimEpoch, 1), outcome: o });
    },
    async deleteCrossRunWindow(i) {
      const { orgId } = at(i, 'deleteCrossRunWindow', true);
      const b = i.batchSize === undefined ? CROSS_RUN_BATCH : whole('batchSize', i.batchSize, 1);
      let deleted = 0;
      let batches = 0;
      // Each batch its own transaction, until a batch deletes fewer than B.
      for (;;) {
        const n = await impl.deleteCrossRunBatch(orgId, b);
        deleted += n;
        batches++;
        if (n < b) return { deleted, batches };
      }
    },
  };
}

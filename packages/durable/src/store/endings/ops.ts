// The endings domain's operations (plan A5b, §2.2 `store/<domain>/ops.ts`): the dispatch to sql.ts or mongo.ts, THE
// ORGANIZATION FROM THE BOUND PORT, the id gate, the refusal of a person's port where it writes.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { gateId, payloadText } from '../values.js';
import type { ExactTime } from '../time.js';
import type { ByCall } from '../admission/types.js';
import { gateByCall } from '../admission/ops.js';
import type { TurnHalf } from '../messages/types.js';
import { gateHalf, gateHashes } from '../messages/ops.js';
import { gateFinalEvent } from '../tool-calls/ops.js';
import type { SideKey } from '../tool-calls/side-types.js';
import type { CompleteRunAnswer, CompletionRow, EndedCallAnswer, EndedCallInput, EndingsOps, ErasedClaimAnswer, ErasedClaimInput, ErasedClaimRow, FinishEndingAnswer, OwedEnding, TakeOverEndingAnswer } from './types.js';

export interface CompletePlan {
  runId: string; attemptEpoch: number; attemptStart?: ExactTime; lockToken?: string; by?: ByCall;
  thread?: { threadId: string; user?: TurnHalf; produced: TurnHalf; taintHashes?: readonly string[] };
  sides: Readonly<Record<string, readonly SideKey[]>>;
  output?: { text: string; processed: boolean };
}
export interface TakeOverEndingPlan { runId: string; seenEpoch: number; dead: string | null; holder: { processId: string; holdId: string } }

export interface EndingsImpl {
  complete(orgId: string, p: CompletePlan): Promise<CompleteRunAnswer>;
  readCompletion(orgId: string, runId: string): Promise<CompletionRow | undefined>;
  finish(orgId: string, runId: string, holdId: string, delivered: boolean, final?: { seq: number; payload: string }, endedAt?: ExactTime): Promise<FinishEndingAnswer>;
  giveBack(orgId: string, runId: string, holdId: string, delivered: boolean): Promise<'given-back' | 'not-holder' | 'no-run'>;
  park(orgId: string, runId: string, holdId: string, reason: string): Promise<'parked' | 'not-holder' | 'no-run'>;
  pickOwed(orgs: readonly string[], limit: number): Promise<OwedEnding[]>;
  takeOver(orgId: string, p: TakeOverEndingPlan): Promise<TakeOverEndingAnswer>;
  endedCall(orgId: string, i: EndedCallInput & { mode: 'answer' | 'recover' }): Promise<EndedCallAnswer>;
  erasedClaim(orgId: string, i: ErasedClaimInput): Promise<ErasedClaimAnswer>;
  erasedClaims(orgId: string): Promise<ErasedClaimRow[]>;
}

function whole(field: string, v: number, min = 0): number {
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}

function ended(i: EndedCallInput): EndedCallInput {
  const v = i.verdict as { ran?: unknown; declaredBy?: { by?: unknown; note?: unknown } } | undefined;
  if (!v || typeof v.ran !== 'boolean') throw new StoreValueError('verdict', 'must say whether the call ran');
  if (v.declaredBy !== undefined) {
    gateId('verdict.declaredBy.by', v.declaredBy.by);
    if (v.declaredBy.note !== undefined) gateId('verdict.declaredBy.note', v.declaredBy.note, Number.MAX_SAFE_INTEGER);
  }
  if (i.seenClaimEpoch !== undefined) whole('seenClaimEpoch', i.seenClaimEpoch);
  return { ...i, runId: gateId('runId', i.runId), callId: gateId('callId', i.callId) };
}

/** An erased claim's key: a side row of a call-mode call (`dup`, `xid`, `sem`) named by its `key_hash`; the window's row and the marks are never kept `erased`. */
function erasedKey(i: ErasedClaimInput): ErasedClaimInput {
  if (typeof i.ran !== 'boolean') throw new StoreValueError('ran', 'must say whether the call ran');
  const k = i.key as Partial<ErasedClaimInput['key']> | undefined;
  if (!k || (k.kind !== 'dup' && k.kind !== 'xid' && k.kind !== 'sem')) throw new StoreValueError('key.kind', "must be 'dup', 'xid' or 'sem'");
  const scopes: readonly string[] = ['request', 'thread', 'subject', 'org', 'run'];
  if (typeof k.scopeKind !== 'string' || !scopes.includes(k.scopeKind)) throw new StoreValueError('key.scopeKind', `must be one of ${scopes.join(', ')}`);
  if (typeof k.keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(k.keyHash)) throw new StoreValueError('key.keyHash', 'must be the 64 hex characters of the claim\'s key_hash');
  return { ...i, key: { kind: k.kind, scopeKind: k.scopeKind, scopeId: gateId('key.scopeId', k.scopeId), toolName: gateId('key.toolName', k.toolName), keyHash: k.keyHash } };
}

/** The run's output as stored (`run_details.output`): the text, payload-encoded (no character is refused). */
function outputText(v: unknown): string {
  if (typeof v !== 'string') throw new StoreValueError('output.text', `must be a string, got ${v === null ? 'null' : typeof v}`);
  return payloadText(v);
}

export function endingsOps(store: () => Store, impl: EndingsImpl): EndingsOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  return {
    async completeRun(i) {
      const { orgId } = at(i, 'completeRun', true);
      const th = i.thread;
      const thread = th ? {
        threadId: gateId('thread.threadId', th.threadId), produced: gateHalf('thread.produced', th.produced), ...(th.user ? { user: gateHalf('thread.user', th.user) } : {}),
        ...(th.taintHashes !== undefined ? { taintHashes: gateHashes(th.taintHashes) } : {}),
      } : undefined;
      if (thread?.user && thread.user.batchKey === thread.produced.batchKey) throw new StoreValueError('thread.produced.batchKey', 'must differ from the user half\'s');
      return impl.complete(orgId, {
        runId: gateId('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), ...gateByCall(i.by), ...(i.attemptStart ? { attemptStart: i.attemptStart } : {}),
        ...(i.lockToken !== undefined ? { lockToken: gateId('lockToken', i.lockToken) } : {}), ...(thread ? { thread } : {}), sides: i.sides ?? {},
        ...(i.output !== undefined ? { output: { text: outputText(i.output.text), processed: i.output.processed === true } } : {}),
      });
    },
    async readCompletion(i) {
      const l = at(i, 'readCompletion');
      return l.person ? undefined : impl.readCompletion(l.orgId, gateId('runId', i.runId));
    },
    async finishEnding(i) {
      const { orgId } = at(i, 'finishEnding', true);
      return impl.finish(orgId, gateId('runId', i.runId), gateId('holdId', i.holdId), i.delivered === true, gateFinalEvent(i.finalEvent), i.endedAt);
    },
    async giveBackEnding(i) {
      const { orgId } = at(i, 'giveBackEnding', true);
      return impl.giveBack(orgId, gateId('runId', i.runId), gateId('holdId', i.holdId), i.delivered === true);
    },
    async parkEnding(i) {
      const { orgId } = at(i, 'parkEnding', true);
      if (typeof i.reason !== 'string') throw new StoreValueError('reason', 'must be the park\'s reason');
      return impl.park(orgId, gateId('runId', i.runId), gateId('holdId', i.holdId), i.reason);
    },
    async pickOwedEndings(i) {
      const l = at(i, 'pickOwedEndings');
      if (l.person) return [];
      const orgs = [...new Set([l.orgId, ...(i.orgs ?? []).map((o, n) => (o === '' ? '' : gateId(`orgs[${n}]`, o)))])];
      return impl.pickOwed(orgs, whole('limit', i.limit ?? 100, 1));
    },
    async takeOverEnding(i) {
      const { orgId } = at(i, 'takeOverEnding', true);
      const dead = 'deadProcessId' in i.from ? gateId('from.deadProcessId', i.from.deadProcessId) : null;
      if (dead === null && !('noHolder' in i.from && i.from.noHolder === true)) throw new StoreValueError('from', 'names a dead holder or a row with no holder');
      return impl.takeOver(orgId, { runId: gateId('runId', i.runId), seenEpoch: whole('seenEpoch', i.seenEpoch), dead, holder: { processId: gateId('holder.processId', i.holder.processId), holdId: gateId('holder.holdId', i.holder.holdId) } });
    },
    async answerEndedOutcome(i) {
      const { orgId } = at(i, 'answerEndedOutcome', true);
      return impl.endedCall(orgId, { ...ended(i), mode: 'answer' });
    },
    async recoverEndedCall(i) {
      const { orgId } = at(i, 'recoverEndedCall', true);
      return impl.endedCall(orgId, { ...ended(i), mode: 'recover' });
    },
    async recoverErasedClaim(i) {
      const { orgId } = at(i, 'recoverErasedClaim', true);
      return impl.erasedClaim(orgId, erasedKey(i));
    },
    async listErasedClaims(i) {
      const { orgId } = at(i, 'listErasedClaims');
      return impl.erasedClaims(orgId);
    },
  };
}

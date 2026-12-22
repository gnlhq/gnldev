// The side-row operations of the tool-calls domain (plan A4, "A4a2"), once for every store: the organization from the
// bound port, the id gate, a person's port refused where an operation decides, today's best-effort discipline of the
// semantic layer (an error loses one future question, never the call), and the dispatch to sql.ts or mongo.ts.
import { stableStringify } from '../../hash.js';
import { StoreValueError } from '../errors.js';
import type { ExactTime } from '../time.js';
import { payloadText, gateId } from '../values.js';
import { gateWindowKey } from './window-ops.js';
import type { WindowKey } from './window-types.js';
import type { GatedFacts } from './ops.js';
import type {
  ClaimSideAnswer, DeclareNotRunAnswer, DenyRepeatAnswer, HeldSide, MarkKind, MarkRow, NudgeAnswer, SemDraftValues, SideKey, SideOps, SideOutcome, SideRow,
  SuccessSide, XidValues,
} from './side-types.js';
import type { CallFacts, CallRow, Holder } from './types.js';

/** What sql.ts and mongo.ts implement for the side rows, with the organization resolved and every value gated. */
export interface SideImpl {
  readSide(orgId: string, k: SideKey): Promise<SideRow | undefined>;
  listSemRows(orgId: string, i: { threadId: string; toolName: string }): Promise<SideRow[]>;
  readMark(orgId: string, k: { kind: MarkKind; scopeKind: SideKey['scopeKind']; scopeId: string; toolName: string; digest: string }): Promise<MarkRow | undefined>;
  claimSide(orgId: string, i: { runId: string; holder: Holder; processId: string | null; claimTtlMs: number; side: SideKey & { kind: 'dup' | 'xid' }; toolCallId: string; threadId: string | null; xid?: XidValues; over?: { rev: bigint }; takeOver: boolean; windowed?: boolean; window?: WindowKey }): Promise<ClaimSideAnswer>;
  repairSide(orgId: string, i: { side: SideKey; seen: SideRow; holderRan: boolean }): Promise<'repaired' | 'moved'>;
  releaseSides(orgId: string, i: { runId: string; holder: Holder; sides: readonly HeldSide[] }): Promise<{ outcome: 'released'; sides: SideOutcome[] } | { outcome: 'no-run' }>;
  declareNotRun(orgId: string, i: { runId: string; callId: string; seen: { state: string; claimEpoch: number }; declared: string; sides: readonly SideKey[] | 'row'; laterStep: boolean; isLive?: (row: CallRow) => boolean | Promise<boolean> }): Promise<DeclareNotRunAnswer>;
  sidesAfterNotRun(orgId: string, i: { runId: string; callId: string; sides: readonly SideKey[] | 'row'; laterStep: boolean; wake?: string }): Promise<'written' | 'no-run'>;
  nudge(orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; gate: 'duplicate' | 'taint'; digest: string; marker?: { side: SideKey; seen: SideRow }; over?: { state: string; claimEpoch: number }; result: string }): Promise<NudgeAnswer>;
  denyRepeat(orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; digest: string; over?: { state: string; claimEpoch: number } }): Promise<DenyRepeatAnswer>;
  writeSemProvisional(orgId: string, i: { runId: string; callId: string; toolCallId: string; callKey: string | null; threadId: string; toolName: string; draft: SemDraftValues; ttlMs: number | null }): Promise<{ at: ExactTime } | undefined>;
  commitSemProvisional(orgId: string, i: { threadId: string; toolName: string; argsHash: string; runId: string; callId: string; at: ExactTime }): Promise<'committed' | 'moved'>;
  removeSemProvisional(orgId: string, i: { threadId: string; toolName: string; argsHash: string; runId: string; callId: string }): Promise<'removed' | 'left'>;
  recordOverride(orgId: string, i: { runId: string; callId: string; override: string }): Promise<'written' | 'no-call'>;
  recordSemanticTomb(orgId: string, i: { threadId: string; toolName: string; prior: Buffer; next: Buffer; byCallRef: string }): Promise<'recorded' | 'kept'>;
  hasSemanticTomb(orgId: string, i: { threadId: string; toolName: string; a: Buffer; b: Buffer }): Promise<boolean>;
}

/** A keyed digest (§7d) given in hex. */
function keyedHex(field: string, v: string): Buffer {
  if (typeof v !== 'string' || !/^([0-9a-f]{2})+$/.test(v)) throw new StoreValueError(field, 'must be a keyed digest in hex');
  return Buffer.from(v, 'hex');
}

const SIDE_KINDS: ReadonlySet<string> = new Set(['dup', 'xid', 'sem']);
const SCOPES: ReadonlySet<string> = new Set(['request', 'run', 'thread', 'subject', 'org']);
const LONG = Number.MAX_SAFE_INTEGER;

/** Today's digest `d` of a claim: the first 16 hex characters of sha256 (`argsHash`, `hash.ts:400-413`). */
export function gateDigest(field: string, v: unknown): string {
  if (typeof v !== 'string' || !/^[0-9a-f]{16}$/.test(v)) throw new StoreValueError(field, `must be today's claim digest, 16 lower-case hex characters, got ${String(v)}`);
  return v;
}

export function gateSideKey(field: string, k: SideKey): SideKey {
  if (!SIDE_KINDS.has(k?.kind)) throw new StoreValueError(`${field}.kind`, `must be dup, xid or sem, got ${String(k?.kind)}`);
  if (!SCOPES.has(k.scopeKind)) throw new StoreValueError(`${field}.scopeKind`, `is not a scope kind: ${String(k.scopeKind)}`);
  return { kind: k.kind, scopeKind: k.scopeKind, scopeId: gateId(`${field}.scopeId`, k.scopeId), toolName: gateId(`${field}.toolName`, k.toolName), digest: gateDigest(`${field}.digest`, k.digest) };
}

export const gateHeld = (field: string, s: HeldSide): HeldSide => ({ ...gateSideKey(field, s), ...(s.prior ? { prior: s.prior } : {}) });

export function gateSuccessSide(field: string, s: SuccessSide): SuccessSide {
  const ref = { runId: gateId(`${field}.ref.runId`, s.ref?.runId), toolCallId: gateId(`${field}.ref.toolCallId`, s.ref?.toolCallId), ...(s.ref.key !== undefined ? { key: gateId(`${field}.ref.key`, s.ref.key, LONG) } : {}) };
  if (s.kind === 'sem' && !s.sem) throw new StoreValueError(`${field}.sem`, 'is the draft a semantic record is written from');
  return { ...gateHeld(field, s), ref, ...(s.xid ? { xid: s.xid } : {}), ...(s.sem ? { sem: { ...gateDraft(`${field}.sem`, s.sem), threadId: gateId(`${field}.sem.threadId`, s.sem.threadId) } } : {}) };
}

function gateDraft(field: string, d: SemDraftValues): SemDraftValues {
  if (typeof d?.canonical !== 'string') throw new StoreValueError(`${field}.canonical`, 'must be a text');
  return { ...d, argsHash: gateDigest(`${field}.argsHash`, d.argsHash), embedModelId: gateId(`${field}.embedModelId`, d.embedModelId), templateVersion: gateId(`${field}.templateVersion`, d.templateVersion) };
}

const semKey = (i: { threadId: string; toolName: string; argsHash: string }): SideKey => ({ kind: 'sem', scopeKind: 'thread', scopeId: gateId('threadId', i.threadId), toolName: gateId('toolName', i.toolName), digest: gateDigest('argsHash', i.argsHash) });

/** Today's best-effort discipline (`semantic-dup.ts`, `durable-tool.ts:2493-2535`): an error is swallowed. */
async function bestEffort<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try { return await fn(); } catch { return undefined; }
}

interface Deps {
  at(i: { via?: unknown; orgId?: string }, where: string, decides?: boolean): { orgId: string; person: boolean };
  gateFacts(runId: string, c: CallFacts): GatedFacts;
  gateHolder(h: Holder): Holder;
  whole(field: string, v: number, min?: number): number;
}

export function sideOps(impl: SideImpl, x: Deps): SideOps {
  const { at } = x;
  const seenOf = (o: { state: string; claimEpoch: number } | undefined) => (o ? { state: o.state, claimEpoch: x.whole('over.claimEpoch', o.claimEpoch) } : undefined);
  return {
    async readSide(i) {
      const l = at(i, 'readSide');
      return l.person ? undefined : impl.readSide(l.orgId, gateSideKey('side', i));
    },
    async listSemRows(i) {
      const l = at(i, 'listSemRows');
      return l.person ? [] : impl.listSemRows(l.orgId, { threadId: gateId('threadId', i.threadId), toolName: gateId('toolName', i.toolName) });
    },
    async readMark(i) {
      const l = at(i, 'readMark');
      if (!['declined', 'dup_nudge', 'taint_nudge'].includes(i.kind)) throw new StoreValueError('kind', `is not a mark kind: ${String(i.kind)}`);
      if (l.person) return undefined;
      // A mark's scope is its own: `declined` the request's root, the nudges the run (§8).
      return impl.readMark(l.orgId, { kind: i.kind, scopeKind: i.kind === 'declined' ? 'request' : 'run', scopeId: gateId('scopeId', i.scopeId), toolName: gateId('toolName', i.toolName), digest: gateDigest('digest', i.digest) });
    },
    async claimSide(i) {
      const { orgId } = at(i, 'claimSide', true);
      const side = gateSideKey('side', i.side);
      if (side.kind === 'sem') throw new StoreValueError('side.kind', 'is dup or xid: a semantic record is written by writeSemProvisional');
      if (i.over && typeof i.over.rev !== 'bigint') throw new StoreValueError('over.rev', 'must be the row version read (a bigint)');
      return impl.claimSide(orgId, {
        runId: gateId('runId', i.runId), holder: x.gateHolder(i.holder), processId: i.processId === undefined ? null : gateId('processId', i.processId), claimTtlMs: x.whole('claimTtlMs', i.claimTtlMs, 1),
        side: side as SideKey & { kind: 'dup' | 'xid' }, toolCallId: gateId('toolCallId', i.toolCallId), threadId: i.threadId === undefined ? null : gateId('threadId', i.threadId),
        ...(i.xid ? { xid: i.xid } : {}), ...(i.over ? { over: { rev: i.over.rev } } : {}), takeOver: i.takeOver === true,
        // A claim under THE ROW the call holds is a windowed call's: its side row is a window's (`windowed_call`, PL128d).
        windowed: i.windowed === true || i.window !== undefined, ...(i.window ? { window: gateWindowKey('window', i.window) } : {}),
      });
    },
    async repairSide(i) {
      const { orgId } = at(i, 'repairSide', true);
      const side = gateSideKey('side', i.side);
      if (side.kind === 'sem') throw new StoreValueError('side.kind', 'is dup or xid: a semantic row has no completion beside it');
      if (i.seen?.state !== 'in_flight' || i.seen.completedBy === null) throw new StoreValueError('seen', 'is an in-flight row with a completion beside it');
      return impl.repairSide(orgId, { side, seen: i.seen, holderRan: i.holderRan === true });
    },
    async releaseSides(i) {
      const { orgId } = at(i, 'releaseSides', true);
      return impl.releaseSides(orgId, { runId: gateId('runId', i.runId), holder: x.gateHolder(i.holder), sides: i.sides.map((s, n) => gateHeld(`sides[${n}]`, s)) });
    },
    async declareNotRun(i) {
      const { orgId } = at(i, 'declareNotRun', true);
      const declared = stableStringify({ by: gateId('by', i.by), at: Date.now(), ...(i.note ? { note: gateId('note', i.note, LONG) } : {}) });
      return impl.declareNotRun(orgId, {
        runId: gateId('runId', i.runId), callId: gateId('callId', i.callId), seen: seenOf(i.seen)!, declared, sides: i.sides === undefined ? 'row' : i.sides.map((s, n) => gateSideKey(`sides[${n}]`, s)),
        laterStep: i.laterStep === true, ...(i.isLive ? { isLive: i.isLive } : {}),
      });
    },
    async sidesAfterNotRun(i) {
      const { orgId } = at(i, 'sidesAfterNotRun', true);
      return impl.sidesAfterNotRun(orgId, { runId: gateId('runId', i.runId), callId: gateId('callId', i.callId), sides: i.sides === undefined ? 'row' as const : i.sides.map((s, n) => gateSideKey(`sides[${n}]`, s)), laterStep: i.laterStep === true, ...(i.wake !== undefined ? { wake: gateId('wake', i.wake) } : {}) });
    },
    async nudge(i) {
      const { orgId } = at(i, 'nudge', true);
      const runId = gateId('runId', i.runId);
      if (i.gate !== 'duplicate' && i.gate !== 'taint') throw new StoreValueError('gate', 'must be duplicate or taint');
      if (i.gate === 'duplicate' && !i.marker) throw new StoreValueError('marker', 'is the completed marker the duplicate guard read');
      if (i.result === undefined) throw new StoreValueError('result', "is the gate's reflected output");
      return impl.nudge(orgId, {
        runId, attemptEpoch: x.whole('attemptEpoch', i.attemptEpoch, 0), call: x.gateFacts(runId, i.call), gate: i.gate, digest: gateDigest('digest', i.digest),
        ...(i.marker ? { marker: { side: gateSideKey('marker.side', i.marker.side), seen: i.marker.seen } } : {}), ...(i.over ? { over: seenOf(i.over)! } : {}), result: payloadText(i.result),
      });
    },
    async denyRepeat(i) {
      const { orgId } = at(i, 'denyRepeat', true);
      const runId = gateId('runId', i.runId);
      return impl.denyRepeat(orgId, { runId, attemptEpoch: x.whole('attemptEpoch', i.attemptEpoch, 0), call: x.gateFacts(runId, i.call), digest: gateDigest('digest', i.digest), ...(i.over ? { over: seenOf(i.over)! } : {}) });
    },
    async writeSemProvisional(i) {
      const { orgId } = at(i, 'writeSemProvisional', true);
      const p = {
        runId: gateId('runId', i.runId), callId: gateId('callId', i.callId), toolCallId: gateId('toolCallId', i.toolCallId), callKey: i.callKey === undefined ? null : gateId('callKey', i.callKey, LONG),
        threadId: gateId('threadId', i.threadId), toolName: gateId('toolName', i.toolName), draft: gateDraft('draft', i.draft), ttlMs: i.ttlMs === undefined ? null : x.whole('ttlMs', i.ttlMs),
      };
      return bestEffort(() => impl.writeSemProvisional(orgId, p));
    },
    async commitSemProvisional(i) {
      const { orgId } = at(i, 'commitSemProvisional', true);
      const k = semKey(i);
      return bestEffort(() => impl.commitSemProvisional(orgId, { threadId: k.scopeId, toolName: k.toolName, argsHash: k.digest, runId: gateId('runId', i.runId), callId: gateId('callId', i.callId), at: i.at }));
    },
    async removeSemProvisional(i) {
      const { orgId } = at(i, 'removeSemProvisional', true);
      const k = semKey(i);
      return bestEffort(() => impl.removeSemProvisional(orgId, { threadId: k.scopeId, toolName: k.toolName, argsHash: k.digest, runId: gateId('runId', i.runId), callId: gateId('callId', i.callId) }));
    },
    async recordOverride(i) {
      const { orgId } = at(i, 'recordOverride', true);
      // Today `{ at, reason?, kind, channel? }` (`durable-tool.ts:2507-2522`), an overwrite.
      const override = stableStringify({ at: Date.now(), ...(i.reason !== undefined ? { reason: i.reason } : {}), kind: gateId('kind', i.kind), ...(i.channel !== undefined ? { channel: gateId('channel', i.channel) } : {}) });
      return bestEffort(() => impl.recordOverride(orgId, { runId: gateId('runId', i.runId), callId: gateId('callId', i.callId), override }));
    },
    async recordSemanticTomb(i) {
      const { orgId } = at(i, 'recordSemanticTomb', true);
      const p = { threadId: gateId('threadId', i.threadId), toolName: gateId('toolName', i.toolName), prior: keyedHex('priorDigest', i.priorDigest), next: keyedHex('newDigest', i.newDigest), byCallRef: gateId('byCallRef', i.byCallRef) };
      return bestEffort(() => impl.recordSemanticTomb(orgId, p));
    },
    async hasSemanticTomb(i) {
      const l = at(i, 'hasSemanticTomb');
      if (l.person) return false;
      return impl.hasSemanticTomb(l.orgId, { threadId: gateId('threadId', i.threadId), toolName: gateId('toolName', i.toolName), a: keyedHex('digests[0]', i.digests[0]), b: keyedHex('digests[1]', i.digests[1]) });
    },
  };
}

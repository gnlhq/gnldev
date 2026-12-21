// THE WINDOW'S WRITES as operations of the tool-calls domain (plan A4 "A4b"), once for every store: the organization
// from the bound port, the id gate, a person's port refused where an operation decides, and the dispatch to the
// paths of window-paths.ts over the store's engine family.
import { StoreValueError } from '../errors.js';
import { isExactTime } from '../time.js';
import { gateId } from '../values.js';
import type { GatedFacts } from './ops.js';
import { gateDigest, gateHeld, gateSideKey, gateSuccessSide } from './side-ops.js';
import type { CallFacts } from './types.js';
import type { WindowImpl } from './window-paths.js';
import type { AloneCall, WindowCall, WindowKey, WindowOps, WindowOwner, WindowStamp } from './window-types.js';

const SCOPES: ReadonlySet<string> = new Set(['request', 'thread', 'org']);
const OWNERS: ReadonlySet<string> = new Set(['user', 'staff', 'unknown', 'system']);
const LONG = Number.MAX_SAFE_INTEGER;

export function gateWindowKey(field: string, k: WindowKey): WindowKey {
  if (!SCOPES.has(k?.scopeKind)) throw new StoreValueError(`${field}.scopeKind`, `must be request, thread or org, got ${String(k?.scopeKind)}`);
  // The cross-run window is one per organization: its scope id is the empty text.
  if (k.scopeKind === 'org' && k.scopeId !== '') throw new StoreValueError(`${field}.scopeId`, "is '' for the cross-run window");
  return { scopeKind: k.scopeKind, scopeId: k.scopeKind === 'org' ? '' : gateId(`${field}.scopeId`, k.scopeId), toolName: gateId(`${field}.toolName`, k.toolName), digest: gateDigest(`${field}.digest`, k.digest) };
}

function gateOwner(o: WindowOwner): WindowOwner {
  if (!OWNERS.has(o?.kind)) throw new StoreValueError('owner.kind', `must be user, staff, unknown or system, got ${String(o?.kind)}`);
  return { kind: o.kind, subjectId: o.subjectId == null ? null : gateId('owner.subjectId', o.subjectId), orgId: o.orgId == null ? null : gateId('owner.orgId', o.orgId) };
}

interface Deps {
  at(i: { via?: unknown; orgId?: string }, where: string, decides?: boolean): { orgId: string; person: boolean };
  gateFacts(runId: string, c: CallFacts): GatedFacts;
  whole(field: string, v: number, min?: number): number;
}

export function windowOps(impl: WindowImpl, x: Deps): WindowOps {
  const { at } = x;
  const gateCall = (c: WindowCall): WindowCall => {
    const runId = gateId('call.runId', c?.runId);
    const f = x.gateFacts(runId, c);
    return { ...c, ...f, argsHash: f.argsHash.toString('hex'), runId, attemptEpoch: x.whole('call.attemptEpoch', c.attemptEpoch, 0) };
  };
  const gateStamp = (s: WindowStamp): WindowStamp => {
    if (!isExactTime(s?.renewedAt)) throw new StoreValueError('stamp.renewedAt', 'is the exact time the take or the last renewal returned');
    return { ...s, holdId: gateId('stamp.holdId', s.holdId), callId: gateId('stamp.callId', s.callId), attempts: x.whole('stamp.attempts', s.attempts, 1), claimTtlMs: x.whole('stamp.claimTtlMs', s.claimTtlMs, 1), claimEpoch: x.whole('stamp.claimEpoch', s.claimEpoch, 1) };
  };
  const paths = (orgId: string) => impl.window(orgId);
  // T-SA: the stand-alone helper's call, its ids gated; no run, no epoch (the run-bound paths keep `gateCall`).
  const gateAlone = (c: AloneCall): AloneCall => ({
    runId: gateId('call.runId', c?.runId), toolCallId: gateId('call.toolCallId', c?.toolCallId), callId: gateId('call.callId', c?.callId), toolName: gateId('call.toolName', c?.toolName),
  });
  const gateTake = <T extends { holdId: string; claimTtlMs: number; processId?: string; idempotencyKey?: string; over?: { rev: bigint } }>(i: T): T => {
    if (i.over && typeof i.over.rev !== 'bigint') throw new StoreValueError('over.rev', 'must be the row version read (a bigint)');
    return {
      ...i, holdId: gateId('holdId', i.holdId), claimTtlMs: x.whole('claimTtlMs', i.claimTtlMs, 1),
      ...(i.processId !== undefined ? { processId: gateId('processId', i.processId) } : {}), ...(i.idempotencyKey !== undefined ? { idempotencyKey: gateId('idempotencyKey', i.idempotencyKey, LONG) } : {}),
    };
  };
  const gateEnding = (e: { state: string; argsHash?: string; attempts?: number }): void => {
    if (e.state === 'succeeded') gateDigest('ending.argsHash', e.argsHash as string);
    if (e.state === 'failed') x.whole('ending.attempts', e.attempts as number, 1);
  };
  const sides = <T extends { sides?: readonly unknown[] }>(i: T) => (i.sides ? { sides: (i.sides as Parameters<typeof gateSuccessSide>[1][]).map((s, n) => gateSuccessSide(`sides[${n}]`, s)) } : {});
  const held = (h: Parameters<typeof gateHeld>[1][] | undefined) => (h ? { held: h.map((s, n) => gateHeld(`held[${n}]`, s)) } : {});
  return {
    async readWindow(i) {
      const l = at(i, 'readWindow');
      return l.person ? undefined : paths(l.orgId).readRow(gateWindowKey('key', i.key));
    },
    async readWindowLateReports(i) {
      const l = at(i, 'readWindowLateReports');
      return l.person ? [] : paths(l.orgId).readLate(gateWindowKey('key', i.key));
    },
    async readWindowCall(i) {
      const l = at(i, 'readWindowCall');
      return l.person ? undefined : paths(l.orgId).readCall(gateId('callId', i.callId));
    },
    async pointWindow(i) {
      const { orgId } = at(i, 'pointWindow', true);
      return paths(orgId).point({ call: gateCall(i.call), key: gateWindowKey('key', i.key) });
    },
    async parkOnWindow(i) {
      const { orgId } = at(i, 'parkOnWindow', true);
      return paths(orgId).park({ runId: gateId('runId', i.runId), toolCallId: gateId('toolCallId', i.toolCallId), callId: gateId('callId', i.callId), key: gateWindowKey('key', i.key) });
    },
    async adoptLegacyWindow(i) {
      const { orgId } = at(i, 'adoptLegacyWindow', true);
      const key = gateWindowKey('key', i.key);
      if (key.scopeKind !== 'request') throw new StoreValueError('key.scopeKind', 'is request: only a request window adopts a legacy record (W1)');
      return paths(orgId).adopt({ runId: gateId('runId', i.runId), key });
    },
    async decideWindow(i) {
      const { orgId } = at(i, 'decideWindow', true);
      if (i.record.state === 'running') throw new StoreValueError('record.state', 'is a decision, never running (a take is takeWindow)');
      if (i.record.state === 'suspended' && !i.question) throw new StoreValueError('question', 'is asked with every suspended decision');
      return paths(orgId).decide({
        ...i, call: gateCall(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner),
        ...(i.declined ? { declined: { digest: gateDigest('declined.digest', i.declined.digest) } } : {}),
        ...(i.nudge?.marker ? { nudge: { ...i.nudge, marker: { side: gateSideKey('nudge.marker.side', i.nudge.marker.side), seen: i.nudge.marker.seen } } } : {}),
      });
    },
    async consumeWindow(i) {
      const { orgId } = at(i, 'consumeWindow', true);
      return paths(orgId).consume({ ...i, call: gateCall(i.call), key: gateWindowKey('key', i.key) });
    },
    async takeWindow(i) {
      const { orgId } = at(i, 'takeWindow', true);
      if (i.over && typeof i.over.rev !== 'bigint') throw new StoreValueError('over.rev', 'must be the row version read (a bigint)');
      return paths(orgId).take({
        ...i, call: gateCall(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner), holdId: gateId('holdId', i.holdId), claimTtlMs: x.whole('claimTtlMs', i.claimTtlMs, 1),
        ...(i.processId !== undefined ? { processId: gateId('processId', i.processId) } : {}), ...(i.idempotencyKey !== undefined ? { idempotencyKey: gateId('idempotencyKey', i.idempotencyKey, LONG) } : {}),
      });
    },
    async renewWindow(i) {
      const { orgId } = at(i, 'renewWindow', true);
      return paths(orgId).renew({
        ...i, ...(i.runId !== undefined ? { runId: gateId('runId', i.runId) } : {}), key: gateWindowKey('key', i.key), stamp: gateStamp(i.stamp),
        ...(i.sides ? { sides: i.sides.map((s, n) => gateSideKey(`sides[${n}]`, s)) } : {}),
      });
    },
    async endWindow(i) {
      const { orgId } = at(i, 'endWindow', true);
      if (i.ending.state === 'succeeded') gateDigest('ending.argsHash', i.ending.argsHash);
      if (i.ending.state === 'failed') x.whole('ending.attempts', i.ending.attempts, 1);
      return paths(orgId).end({ ...i, call: gateCall(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner), stamp: gateStamp(i.stamp), ...sides(i), ...held(i.held as never) });
    },
    async giveBackWindow(i) {
      const { orgId } = at(i, 'giveBackWindow', true);
      return paths(orgId).giveBack({ ...i, call: gateCall(i.call), key: gateWindowKey('key', i.key), stamp: gateStamp(i.stamp), ...held(i.held as never), ...(i.refused ? { refused: { ...i.refused, owner: gateOwner(i.refused.owner) } } : {}) });
    },
    async settleWindowDue(i) {
      const { orgId } = at(i, 'settleWindowDue', true);
      return paths(orgId).settleDue({ ...i, runId: gateId('runId', i.runId), key: gateWindowKey('key', i.key), settler: gateId('settler', i.settler), ...sides(i) });
    },
    async settleWindowWith(i) {
      const { orgId } = at(i, 'settleWindowWith', true);
      // T-SA: the helper's call has no run and no epoch: its ids gated, the run-bound gate kept for every other caller.
      const call = i.alone ? ({ ...i.call, ...gateAlone(i.call), attemptEpoch: 0 } as WindowCall) : gateCall(i.call);
      return paths(orgId).settleWith({ ...i, call, key: gateWindowKey('key', i.key), owner: gateOwner(i.owner), ...(i.alone ? { alone: { owner: gateOwner(i.alone.owner) } } : {}), ...sides(i) });
    },
    async markWindowDead(i) {
      const { orgId } = at(i, 'markWindowDead', true);
      return paths(orgId).markDead({ ...i, runId: gateId('runId', i.runId), key: gateWindowKey('key', i.key) });
    },
    async markWindowNotRun(i) {
      const { orgId } = at(i, 'markWindowNotRun', true);
      return paths(orgId).markNotRun({ ...i, runId: gateId('runId', i.runId), key: gateWindowKey('key', i.key) });
    },
    async windowSidesNotRun(i) {
      const { orgId } = at(i, 'windowSidesNotRun', true);
      return paths(orgId).sidesNotRun({ ...i, runId: gateId('runId', i.runId), key: gateWindowKey('key', i.key), callId: gateId('callId', i.callId), sides: i.sides.map((s, n) => gateSideKey(`sides[${n}]`, s)) });
    },
    async answerWindowPending(i) {
      const { orgId } = at(i, 'answerWindowPending', true);
      if (typeof i.reread !== 'bigint') throw new StoreValueError('reread', 'must be the row version of the re-read (a bigint)');
      return paths(orgId).pending({ ...i, runId: gateId('runId', i.runId), key: gateWindowKey('key', i.key), ...(i.toolCallId !== undefined ? { toolCallId: gateId('toolCallId', i.toolCallId) } : {}) });
    },
    async releaseFailedWindow(i) {
      const { orgId } = at(i, 'releaseFailedWindow', true);
      if (i.scopeKind !== 'thread' && i.scopeKind !== 'org') throw new StoreValueError('scopeKind', 'must be thread or org');
      return paths(orgId).release({ ...i, scopeId: i.scopeKind === 'org' ? '' : gateId('scopeId', i.scopeId), toolName: gateId('toolName', i.toolName), digest: gateDigest('digest', i.digest), releasedAt: x.whole('releasedAt', i.releasedAt) });
    },
    async claimWindowOwner(i) {
      const { orgId } = at(i, 'claimWindowOwner', true);
      return paths(orgId).claimOwner({ call: gateCall(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner) });
    },
    async takeWindowAlone(i) {
      const { orgId } = at(i, 'takeWindowAlone', true);
      return paths(orgId).takeAlone({ ...gateTake(i), call: gateAlone(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner) });
    },
    async decideWindowAlone(i) {
      const { orgId } = at(i, 'decideWindowAlone', true);
      if (i.record.state === 'running') throw new StoreValueError('record.state', 'is a decision, never running (a take is takeWindowAlone)');
      return paths(orgId).decideAlone({ ...i, call: gateAlone(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner) });
    },
    async consumeWindowAlone(i) {
      const { orgId } = at(i, 'consumeWindowAlone', true);
      return paths(orgId).consumeAlone({ ...i, call: gateAlone(i.call), key: gateWindowKey('key', i.key) });
    },
    async endWindowAlone(i) {
      const { orgId } = at(i, 'endWindowAlone', true);
      gateEnding(i.ending as never);
      return paths(orgId).endAlone({ ...i, call: gateAlone(i.call), key: gateWindowKey('key', i.key), owner: gateOwner(i.owner), stamp: gateStamp(i.stamp), ...sides(i), ...held(i.held as never) });
    },
    async giveBackWindowAlone(i) {
      const { orgId } = at(i, 'giveBackWindowAlone', true);
      return paths(orgId).giveBackAlone({
        ...i, call: gateAlone(i.call), key: gateWindowKey('key', i.key), stamp: gateStamp(i.stamp), ...held(i.held as never),
        ...(i.refused ? { refused: { ...i.refused, owner: gateOwner(i.refused.owner) } } : {}),
      });
    },
    async claimSideAlone(i) {
      const { orgId } = at(i, 'claimSideAlone', true);
      if (i.side?.kind !== 'dup' && i.side?.kind !== 'xid') throw new StoreValueError('side.kind', 'must be dup or xid (a claim in flight)');
      if (i.over && typeof i.over.rev !== 'bigint') throw new StoreValueError('over.rev', 'must be the row version read (a bigint)');
      return paths(orgId).claimSideAlone({
        ...i, key: gateWindowKey('key', i.key), stamp: gateStamp(i.stamp), runId: gateId('runId', i.runId), toolCallId: gateId('toolCallId', i.toolCallId), owner: gateOwner(i.owner),
        side: gateSideKey('side', i.side) as typeof i.side, takeOver: i.takeOver === true,
      });
    },
    async releaseSidesAlone(i) {
      const { orgId } = at(i, 'releaseSidesAlone', true);
      return paths(orgId).releaseSidesAlone({ ...i, runId: gateId('runId', i.runId), stamp: gateStamp(i.stamp), sides: i.sides.map((s, n) => gateHeld(`sides[${n}]`, s)) });
    },
    async endWindowPass(i) {
      const { orgId } = at(i, 'endWindowPass', true);
      return paths(orgId).endPass({ ended: i.ended.map((e, n) => ({ key: gateWindowKey(`ended[${n}].key`, e.key), runId: gateId(`ended[${n}].runId`, e.runId), ...(e.lineage ? { lineage: e.lineage.map((r, m) => gateId(`ended[${n}].lineage[${m}]`, r)) } : {}) })) });
    },
  };
}

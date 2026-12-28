// Crash at every statement of each write path of A4a2 (the side and mark rows) and of the A4a paths whose kill tests
// were owed (`condemnTask`, `claimCompensation`, `deleteCrossRunWindow`, `recordLoopChain`), by the pattern of
// crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before it is sent (`throw`) or
// after the server ran it (`throw-after`), for EVERY N of the path; the store is closed and reopened (as after a
// SIGKILL), nothing of the operation is there, and the same call then succeeds once with exactly N statements. N is
// RECORDED per store from the same call on the same path in a scratch organization. A best-effort path (the semantic
// record) answers `undefined` where the others throw.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { SideKey, SideRow } from '../../../src/store/tool-calls/side-types.js';
import type { Holder } from '../../../src/store/tool-calls/types.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { admitRun, ageClaim, claimRows, claimed, countRows, eachLeg, facts, hash, rowOf, seedClaim } from './fixture.js';

const RUN = 'k-run';
const DUP: SideKey & { kind: 'dup' } = { kind: 'dup', scopeKind: 'request', scopeId: RUN, toolName: 'charge', digest: hash(7) };
const DRAFT = { argsHash: hash(7), canonical: 'charge', embedModelId: 'm1', templateVersion: '1', identity: {}, amounts: {}, discriminators: {} };
const ref = (t: string) => ({ runId: RUN, toolCallId: t, key: `${RUN}:tool:${t}` });

interface Ctx { epoch: number; holder?: Holder; seen?: SideRow }
interface Path {
  readonly name: string;
  readonly op: string;
  prepare(s: Store, orgId: string): Promise<Ctx>;
  call(s: Store, orgId: string, c: Ctx): Promise<unknown>;
  readonly answer: unknown;
  readonly atLeast: number;
  /** A best-effort path: a killed call answers `undefined` instead of throwing. */
  readonly bestEffort?: boolean;
}

async function snapshot(s: Store, orgId: string): Promise<unknown> {
  const call = (t: string) => rowOf(s, 'tool_calls', { org_id: orgId, call_id: `c-${RUN}-${t}` }, {
    state: 'text', ord: 'int', seat_state: 'text', result: 'text', declared_not_done: 'text', task_condemned_at: 'time', comp_state: 'text', comp_claim_epoch: 'int', override: 'text',
  });
  return {
    claims: await claimRows(s, orgId), t1: await call('t1'), t2: await call('t2'),
    run: await rowOf(s, 'runs', { org_id: orgId, run_id: RUN }, { next_ord: 'int', tool_calls: 'int', suspended_count: 'int', loop_repeats: 'int', loop_last_tool: 'text', compensated_at: 'time' }),
    totals: await rowOf(s, 'request_totals', { org_id: orgId, request_root_id: RUN }, { seats: 'int', succeeded_tool_calls: 'int' }),
    denials: await countRows(s, 'call_denials', { org_id: orgId }), pairs: await countRows(s, 'semantic_pairs', { org_id: orgId }),
    late: await countRows(s, 'tool_call_late_reports', { org_id: orgId }), questions: await countRows(s, 'questions', { org_id: orgId }),
  };
}

const admitted = async (s: Store, o: string): Promise<Ctx> => ({ epoch: await admitRun(s, o, RUN, { threadId: 'k-th' }) });
const holding = async (s: Store, o: string, ttl = 60_000): Promise<Ctx> => {
  const c = await admitted(s, o);
  return { ...c, holder: await claimed(s, o, RUN, c.epoch, facts(RUN, 't1'), ttl) };
};
const holdingSide = async (s: Store, o: string, ttl = 60_000): Promise<Ctx> => {
  const c = await holding(s, o, ttl);
  await s.toolCalls.claimSide({ orgId: o, runId: RUN, holder: c.holder!, claimTtlMs: ttl, side: DUP, toolCallId: 't1' });
  return c;
};
const askDup = (s: Store, o: string, c: Ctx) => s.toolCalls.askPerson({ orgId: o, runId: RUN, attemptEpoch: c.epoch, call: facts(RUN, 't1'), pass: 'before-claim', kind: 'duplicate', needs: 'confirm', questionId: 'q1', prompt: { t: 'again?' }, sentinel: { __gnl_suspend: { toolCallId: 't1' } }, denialReason: 'x' });
const refuse = (s: Store, o: string) => s.toolCalls.refuseSuspended({ orgId: o, runId: RUN, callId: `c-${RUN}-t1`, result: { __denied: true, reason: 'no' }, declined: { requestRootId: RUN, toolName: 'charge', digest: hash(7) } });

const PATHS: readonly Path[] = [
  { name: 'the in-flight claim of a side row', op: 'toolCalls.claimSide', atLeast: 4, answer: { outcome: 'claimed' }, prepare: (s, o) => holding(s, o),
    call: (s, o, c) => s.toolCalls.claimSide({ orgId: o, runId: RUN, holder: c.holder!, claimTtlMs: 60_000, side: DUP, toolCallId: 't1' }) },
  { name: 'the holder\'s give-back of its side row (THE RELEASED FORM)', op: 'toolCalls.releaseSides', atLeast: 3, answer: { outcome: 'released', sides: ['given-back'] }, prepare: (s, o) => holdingSide(s, o),
    call: (s, o, c) => s.toolCalls.releaseSides({ orgId: o, runId: RUN, holder: c.holder!, sides: [DUP] }) },
  { name: 'a success landing on its side row (THE ONE RULE)', op: 'toolCalls.endCall', atLeast: 6, answer: { outcome: 'written', sides: ['succeeded'] }, prepare: (s, o) => holdingSide(s, o),
    call: (s, o, c) => s.toolCalls.endCall({ orgId: o, runId: RUN, holder: c.holder!, ending: { state: 'succeeded', result: 1 }, sides: [{ ...DUP, ref: ref('t1') }] }) },
  { name: 'the reader\'s repair (a completion beside an ended holder becomes the row)', op: 'toolCalls.repairSide', atLeast: 2, answer: 'repaired',
    prepare: async (s, o) => {
      const c = await holdingSide(s, o);
      const h2 = await claimed(s, o, RUN, c.epoch, facts(RUN, 't2'));
      await s.toolCalls.endCall({ orgId: o, runId: RUN, holder: h2, ending: { state: 'succeeded', result: 2 }, sides: [{ ...DUP, ref: ref('t2') }] });
      return { ...c, seen: (await s.toolCalls.readSide({ orgId: o, ...DUP }))! };
    },
    call: (s, o, c) => s.toolCalls.repairSide({ orgId: o, side: DUP, seen: c.seen!, holderRan: true }) },
  { name: '"did not run" with its side rows given back', op: 'toolCalls.declareNotRun', atLeast: 5, answer: { outcome: 'declared' },
    prepare: async (s, o) => { const c = await holdingSide(s, o, 1_000); await ageClaim(s, o, c.holder!.callId, 10_000); return c; },
    call: (s, o, c) => s.toolCalls.declareNotRun({ orgId: o, runId: RUN, callId: c.holder!.callId, seen: { state: 'running', claimEpoch: 1 }, by: 'pat', sides: [DUP], laterStep: true }) },
  { name: 'the side rows after a "not done" recover', op: 'toolCalls.sidesAfterNotRun', atLeast: 3, answer: 'written', prepare: (s, o) => holdingSide(s, o),
    call: (s, o, c) => s.toolCalls.sidesAfterNotRun({ orgId: o, runId: RUN, callId: c.holder!.callId, sides: [DUP], laterStep: true }) },
  { name: 'the duplicate guard\'s one-time nudge (the call `reflected`)', op: 'toolCalls.nudge', atLeast: 6, answer: { outcome: 'nudged' },
    prepare: async (s, o) => {
      const c = await admitted(s, o);
      const h0 = await claimed(s, o, RUN, c.epoch, facts(RUN, 't0'));
      await s.toolCalls.endCall({ orgId: o, runId: RUN, holder: h0, ending: { state: 'succeeded', result: 1 }, sides: [{ ...DUP, ref: ref('t0') }] });
      return { ...c, seen: (await s.toolCalls.readSide({ orgId: o, ...DUP }))! };
    },
    call: (s, o, c) => s.toolCalls.nudge({ orgId: o, runId: RUN, attemptEpoch: c.epoch, call: facts(RUN, 't1'), gate: 'duplicate', digest: hash(7), marker: { side: DUP, seen: c.seen! }, result: { reflected: true } }) },
  { name: 'a "no" to a duplicate question with the request\'s `declined` mark', op: 'toolCalls.refuseSuspended', atLeast: 5, answer: 'denied',
    prepare: async (s, o) => { const c = await admitted(s, o); await askDup(s, o, c); return c; }, call: (s, o) => refuse(s, o) },
  { name: 'the declined repeat\'s `denied` (its first write)', op: 'toolCalls.denyRepeat', atLeast: 4, answer: { outcome: 'denied' },
    prepare: async (s, o) => { const c = await admitted(s, o); await askDup(s, o, c); await refuse(s, o); return c; },
    call: (s, o, c) => s.toolCalls.denyRepeat({ orgId: o, runId: RUN, attemptEpoch: c.epoch, call: facts(RUN, 't2'), digest: hash(7) }) },
  { name: 'the provisional semantic record (best-effort)', op: 'toolCalls.writeSemProvisional', atLeast: 3, answer: { at: expect.anything() }, bestEffort: true, prepare: (s, o) => holding(s, o),
    call: (s, o, c) => s.toolCalls.writeSemProvisional({ orgId: o, runId: RUN, callId: c.holder!.callId, toolCallId: 't1', threadId: 'k-th', toolName: 'charge', draft: DRAFT }) },
  { name: 'the semantic tomb of a yes (best-effort)', op: 'toolCalls.recordSemanticTomb', atLeast: 1, answer: 'recorded', bestEffort: true, prepare: (s, o) => admitted(s, o),
    call: (s, o) => s.toolCalls.recordSemanticTomb({ orgId: o, threadId: 'k-th', toolName: 'charge', priorDigest: 'aa'.repeat(32), newDigest: 'bb'.repeat(32), byCallRef: 'c1' }) },
  { name: 'the condemnation of a background call\'s task', op: 'toolCalls.condemnTask', atLeast: 3, answer: { mark: 'written', task: 'not-born' },
    prepare: async (s, o) => {
      const c = await holding(s, o);
      await s.toolCalls.endCall({ orgId: o, runId: RUN, holder: c.holder!, ending: { state: 'succeeded', result: { started: true } } });
      await s.toolCalls.recordTaskSpec({ orgId: o, runId: RUN, callId: c.holder!.callId, taskRunId: `task:${RUN}:t1`, spec: { gnlTask: 1 } });
      return c;
    },
    call: (s, o, c) => s.toolCalls.condemnTask({ orgId: o, runId: RUN, callId: c.holder!.callId }) },
  { name: 'the compensation\'s claim', op: 'toolCalls.claimCompensation', atLeast: 3, answer: { outcome: 'claimed', claimEpoch: 1 },
    prepare: async (s, o) => { const c = await holding(s, o); await s.toolCalls.endCall({ orgId: o, runId: RUN, holder: c.holder!, ending: { state: 'succeeded', result: 1 } }); return c; },
    call: (s, o, c) => s.toolCalls.claimCompensation({ orgId: o, runId: RUN, callId: c.holder!.callId, processId: 'p1', providerKey: `${RUN}:comp:t1` }) },
  { name: 'the deletion of the cross-run window (one batch)', op: 'toolCalls.deleteCrossRunWindow', atLeast: 3, answer: { deleted: 2, batches: 1 },
    prepare: async (s, o) => { const c = await admitted(s, o); await seedClaim(s, o, 'idem', 'org', '', 'charge', 1); await seedClaim(s, o, 'xid', 'org', '', 'charge', 2);
      // The window's late report is there to go with it (the state below counts it).
      expect(await countRows(s, 'tool_call_late_reports', { org_id: o })).toBe(1); return c; },
    call: (s, o) => s.toolCalls.deleteCrossRunWindow({ orgId: o, batchSize: 10 }) },
  { name: 'the loop chain at a tool outcome', op: 'toolCalls.recordLoopChain', atLeast: 2, answer: { repeats: 1, lastTool: 'charge' }, prepare: (s, o) => admitted(s, o),
    call: (s, o) => s.toolCalls.recordLoopChain({ orgId: o, runId: RUN, toolName: 'charge', argsHash: hash(7), status: 'succeeded' }) },
];

const matches = (v: unknown, answer: unknown) => expect(v).toEqual(typeof answer === 'string' ? answer : expect.objectContaining(answer as object));

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  let ctx = await path.prepare(r.store, scratch);
  let m = r.mark();
  matches(await path.call(r.store, scratch, ctx), path.answer);
  const N = r.since(path.op, m).length;
  expect(N).toBeGreaterThanOrEqual(path.atLeast);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    ctx = await path.prepare(r.store, org);
    const before = await snapshot(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org, ctx).then((value) => ({ value }), (error: unknown) => ({ error }));
    const killed = 'error' in out || (path.bestEffort === true && out.value === undefined);
    if (!killed) {
      expect(n - 1, `the kill at ${n} did not fire: the path has ${r.since(path.op, m).length} statements, recorded ${N}`).toBe(N);
      expect(r.since(path.op, m)).toHaveLength(N);
      matches((out as { value: unknown }).value, path.answer);
      break;
    }
    if ('error' in out) expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    expect(await snapshot(r.store, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual(before);
    m = r.mark();
    matches(await path.call(r.store, org, ctx), path.answer);
    expect(r.since(path.op, m), `the path run again after the kill at ${n}`).toHaveLength(N);
  }
  await r.store.close();
}

eachLeg('tool calls crash (side rows and the owed paths)', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing; the call then succeeds once`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 300_000);
    }
  }
});

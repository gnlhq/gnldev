// A kill at every statement of each write of THE WINDOW'S ROW that commits a fact, on every store (plan §2.8 "Crash"),
// by the pattern of crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before it is
// sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the store is closed and the
// database reopened (as after a SIGKILL), and the invariant is read: nothing of the operation is there (every row it
// writes reads as before the call), and the same call then succeeds once with exactly N statements. N is RECORDED per
// store from the same call on the same path in a scratch organization prepared the same way.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { WindowKey, WindowRow, WindowStamp } from '../../../src/store/tool-calls/window-types.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { ANN, admitRun, ageWindow, claimRows, countRows, eachLeg, hash, rowOf, seedArgs, took, wcall, xreq, xrun } from './window-fixture.js';

const RUN = 'w-run';
const K: WindowKey = xreq(RUN);
const X: WindowKey = xrun();
const Q = { kind: 'approve' as const, needs: 'approve' as const, questionId: 'q1', prompt: { t: 1 } };
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });

interface Ctx { epoch: number; stamp?: WindowStamp; seen?: WindowRow; prior?: WindowRow }
interface Path { readonly name: string; readonly op: string; prepare(s: Store, o: string): Promise<Ctx>; call(s: Store, o: string, c: Ctx): Promise<unknown>; readonly answer: unknown }

async function snapshot(s: Store, o: string): Promise<unknown> {
  return {
    claims: await claimRows(s, o),
    calls: await Promise.all(['t1', 't2'].map((t) => rowOf(s, 'tool_calls', { org_id: o, call_id: `c-${RUN}-${t}` }, { state: 'text', ord: 'int', claim_epoch: 'int', holder_hold_id: 'text', seat_state: 'text', window_pointed: 'bool', result: 'json', resolved_call_ids: 'json' }))),
    run: await rowOf(s, 'runs', { org_id: o, run_id: RUN }, { next_ord: 'int', tool_calls: 'int', suspended_count: 'int' }),
    questions: await countRows(s, 'questions', { org_id: o }),
    late: await countRows(s, 'tool_call_late_reports', { org_id: o }),
    slots: await countRows(s, 'request_slots', { org_id: o }),
  };
}

const admitted = async (s: Store, o: string): Promise<Ctx> => ({ epoch: await admitRun(s, o, RUN) });
const holding = (k: WindowKey) => async (s: Store, o: string): Promise<Ctx> => { const c = await admitted(s, o); return { ...c, stamp: await took(s, wcall(RUN, c.epoch, 't1'), k, { orgId: o }) }; };
const stale = (k: WindowKey) => async (s: Store, o: string): Promise<Ctx> => {
  const c = await holding(k)(s, o);
  await ageWindow(s, o, 'charge', 120_000);
  const seen = (await s.toolCalls.readWindow({ orgId: o, key: k }))!;
  return { ...c, stamp: { ...c.stamp!, renewedAt: seen.renewedAt! }, seen };
};
const succeeded = async (s: Store, o: string): Promise<Ctx> => {
  const c = await holding(K)(s, o);
  await s.toolCalls.endWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: K, owner: ANN, stamp: c.stamp!, ending: { state: 'succeeded', result: 1, argsHash: K.digest } });
  return c;
};
const end = (ending: Parameters<Store['toolCalls']['endWindow']>[0]['ending'], k = K) => (s: Store, o: string, c: Ctx) =>
  s.toolCalls.endWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: k, owner: ANN, stamp: c.stamp!, ending });

const PATHS: readonly Path[] = [
  { name: 'W2 a question before the claim (THE ROW inserted, the mirror, the question, the run suspended)', op: 'toolCalls.decideWindow', answer: { outcome: 'written', ord: 1 }, prepare: admitted,
    call: (s, o, c) => s.toolCalls.decideWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: X, owner: ANN, seen: null, record: { state: 'suspended', result: { s: 1 }, suspendKind: 'approve', suspendCallId: 't1' }, question: Q }) },
  { name: 'W8 the take', op: 'toolCalls.takeWindow', answer: { outcome: 'taken' }, prepare: admitted,
    call: (s, o, c) => s.toolCalls.takeWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: K, owner: ANN, holdId: 'h1', claimTtlMs: 60_000 }) },
  { name: 'W10 the takeover', op: 'toolCalls.takeWindow', answer: { outcome: 'taken' }, prepare: stale(X),
    call: (s, o, c) => s.toolCalls.takeWindow({ orgId: o, call: wcall(RUN, c.epoch, 't2'), key: X, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: c.seen!.rev, takeover: true, attempts: 1 } }) },
  { name: 'W11 the renewal (the slot re-dated)', op: 'toolCalls.renewWindow', answer: { outcome: 'renewed' }, prepare: holding(K),
    call: (s, o, c) => s.toolCalls.renewWindow({ orgId: o, runId: RUN, key: K, stamp: c.stamp!, slotRequestRootId: RUN }) },
  { name: 'W17 the success (the mirror, the seat)', op: 'toolCalls.endWindow', answer: { outcome: 'written' }, prepare: holding(K), call: end({ state: 'succeeded', result: { ok: 1 }, argsHash: K.digest }) },
  { name: 'W19 the failure', op: 'toolCalls.endWindow', answer: { outcome: 'written' }, prepare: holding(K), call: end({ state: 'failed', error: 'x', attempts: 1, sideEffect: true }) },
  { name: 'W12 the gate-8 question', op: 'toolCalls.endWindow', answer: { outcome: 'written', questionNo: 1 }, prepare: holding(K),
    call: end({ state: 'suspended', result: { s: 1 }, suspendKind: 'duplicate', suspendCallId: 't1', question: Q }) },
  { name: 'W18 a lost attempt\'s success written over by REV', op: 'toolCalls.endWindow', answer: { outcome: 'written-over' }, prepare: stale(K),
    call: (s, o, c) => end({ state: 'succeeded', result: 'late', argsHash: K.digest })(s, o, { ...c, stamp: { ...c.stamp!, holdId: 'not-mine' } }) },
  { name: 'W21 a late report over an answer', op: 'toolCalls.endWindow', answer: { outcome: 'late' },
    prepare: async (s, o) => { const c = await succeeded(s, o); return { ...c, stamp: { ...c.stamp!, holdId: 'other' } }; }, call: end({ state: 'succeeded', result: 2, argsHash: K.digest }) },
  { name: 'W14 the give-back', op: 'toolCalls.giveBackWindow', answer: { outcome: 'given-back' }, prepare: holding(K),
    call: (s, o, c) => s.toolCalls.giveBackWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: K, stamp: c.stamp!, prior: undefined }) },
  { name: 'W15 `refused()` (the owner cleared, C\'s row refused)', op: 'toolCalls.giveBackWindow', answer: { outcome: 'refused' }, prepare: holding(X),
    call: (s, o, c) => s.toolCalls.giveBackWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: X, stamp: c.stamp!, prior: undefined, refused: { result: { r: 1 }, owner: ANN } }) },
  { name: 'W7 the consume (the append, the mirror)', op: 'toolCalls.consumeWindow', answer: { outcome: 'consumed', appended: true }, prepare: succeeded,
    call: (s, o, c) => s.toolCalls.consumeWindow({ orgId: o, call: wcall(RUN, c.epoch, 't2'), key: K }) },
  { name: 'W4 settleWith', op: 'toolCalls.settleWindowWith', answer: { outcome: 'written' }, prepare: stale(K),
    call: (s, o, c) => s.toolCalls.settleWindowWith({ orgId: o, call: wcall(RUN, c.epoch, 't2'), key: K, owner: ANN, judged: { ...triple(c.seen!), rev: c.seen!.rev }, record: { state: 'succeeded', result: 1, sideRecordsDue: true } }) },
  { name: 'W5 the dead mark', op: 'toolCalls.markWindowDead', answer: { outcome: 'written' }, prepare: stale(K),
    call: (s, o, c) => s.toolCalls.markWindowDead({ orgId: o, runId: RUN, key: K, judged: triple(c.seen!) }) },
  { name: 'W26 "it did not run"', op: 'toolCalls.answerWindowPending', answer: { outcome: 'written' }, prepare: stale(K),
    call: (s, o, c) => s.toolCalls.answerWindowPending({ orgId: o, key: K, runId: RUN, listed: triple(c.seen!), reread: c.seen!.rev, answer: { kind: 'not-run', listedRow: c.seen!, declared: { by: 'pat' } } }) },
  { name: 'W24 "it happened"', op: 'toolCalls.answerWindowPending', answer: { outcome: 'written' }, prepare: stale(K),
    call: (s, o, c) => s.toolCalls.answerWindowPending({ orgId: o, key: K, runId: RUN, listed: triple(c.seen!), reread: c.seen!.rev, answer: { kind: 'happened', record: { state: 'succeeded', result: { declaredDone: true }, declaredAt: 'now' }, settler: 't1' } }) },
  { name: 'W6 `did_not_run`', op: 'toolCalls.markWindowNotRun', answer: { outcome: 'written' },
    prepare: async (s, o) => { const c = await holding(K)(s, o); await end({ state: 'failed', error: 'x', attempts: 1, sideEffect: false })(s, o, c); return { ...c, seen: (await s.toolCalls.readWindow({ orgId: o, key: K }))! }; },
    call: (s, o, c) => s.toolCalls.markWindowNotRun({ orgId: o, runId: RUN, key: K, judged: triple(c.seen!) }) },
  { name: 'W3 the side records due cleared', op: 'toolCalls.settleWindowDue', answer: { outcome: 'written' },
    prepare: async (s, o) => {
      const c = await stale(K)(s, o);
      await s.toolCalls.settleWindowWith({ orgId: o, call: wcall(RUN, c.epoch, 't2'), key: K, owner: ANN, judged: { ...triple(c.seen!), rev: c.seen!.rev }, record: { state: 'succeeded', result: 1, sideRecordsDue: true } });
      return c;
    },
    call: (s, o) => s.toolCalls.settleWindowDue({ orgId: o, runId: RUN, key: K, settler: 't2' }) },
  { name: 'the park (A PARK ROW)', op: 'toolCalls.parkOnWindow', answer: { outcome: 'parked' }, prepare: admitted,
    call: (s, o) => s.toolCalls.parkOnWindow({ orgId: o, runId: RUN, toolCallId: 't1', callId: `c-${RUN}-t1`, key: X }) },
  { name: 'W27 releaseFailedClaim', op: 'toolCalls.releaseFailedWindow', answer: { outcome: 'released' },
    prepare: async (s, o) => { const c = await holding(X)(s, o); await end({ state: 'failed', error: 'x', attempts: 1, sideEffect: false }, X)(s, o, c); return c; },
    call: (s, o) => s.toolCalls.releaseFailedWindow({ orgId: o, scopeKind: 'org', scopeId: '', toolName: 'charge', digest: X.digest, releasedAt: 5 }) },
  { name: 'W1 the adoption', op: 'toolCalls.adoptLegacyWindow', answer: 'adopted',
    prepare: async (s, o) => { const c = await admitted(s, o); await seedArgs(s, o, RUN, hash(7), 'succeeded', { result: 1 }); return c; },
    call: (s, o) => s.toolCalls.adoptLegacyWindow({ orgId: o, runId: RUN, key: K }) },
  { name: 'the pointer', op: 'toolCalls.pointWindow', answer: 'pointed', prepare: admitted, call: (s, o, c) => s.toolCalls.pointWindow({ orgId: o, call: wcall(RUN, c.epoch, 't1'), key: K }) },
  { name: 'THE PASS\'S END (a fenced ROW deleted with its late reports)', op: 'toolCalls.endWindowPass', answer: { deleted: 1 },
    prepare: async (s, o) => { const c = await succeeded(s, o); await s.owners.writeTombstone({ orgId: o, runId: RUN, kind: 'erased' }); return c; },
    call: (s, o) => s.toolCalls.endWindowPass({ orgId: o, ended: [{ key: K, runId: RUN }] }) },
];

const like = (a: unknown) => (typeof a === 'string' ? a : expect.objectContaining(a as object));

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openRecorded(target);
  const scratch = `${mode}-scratch`;
  let ctx = await path.prepare(r.store, scratch);
  let m = r.mark();
  expect(await path.call(r.store, scratch, ctx)).toEqual(like(path.answer));
  const N = r.since(path.op, m).length;
  expect(N).toBeGreaterThanOrEqual(1);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    ctx = await path.prepare(r.store, org);
    const before = await snapshot(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org, ctx).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: the path has ${r.since(path.op, m).length} statements, recorded ${N}`).toBe(N);
      expect(out.value).toEqual(like(path.answer));
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target);
    expect(await snapshot(r.store, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual(before);
    m = r.mark();
    expect(await path.call(r.store, org, ctx)).toEqual(like(path.answer));
    expect(r.since(path.op, m), `the path run again after the kill at ${n}`).toHaveLength(N);
  }
  await r.store.close();
}

eachLeg('the window\'s row: crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing; the call then succeeds once`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 300_000);
    }
  }
});

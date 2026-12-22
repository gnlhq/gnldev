// The side and mark rows of a call-mode call (plan A4, "A4a2"), on every store: the in-flight claim of a `dup` / `xid`
// row and its give-back (THE RELEASED FORM, the completion, the prior row), THE ONE RULE's five cases, the renewal and
// the claim that outlived its run (PG2, PG3), "answer"'s "did not run" with its side rows, the one-time nudge, the
// declined repeat, the delegation's "no", the semantic record, and the yes's override and tomb. Each case names the
// 0.18 test whose behaviour it holds.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { stepAt } from '../stepper.js';
import type { Store } from '../../../src/store/port.js';
import type { SideKey, SuccessSide } from '../../../src/store/tool-calls/side-types.js';
import type { Holder } from '../../../src/store/tool-calls/types.js';
import { admitRun, ageClaim, ageSide, claimRows, claimed, countRows, eachLeg, eraseSides, facts, hash, rowOf, setRunState, tick } from './fixture.js';

const O = 'org-a';
const DUP: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };
const XID: SideKey = { kind: 'xid', scopeKind: 'subject', scopeId: 'ann', toolName: 'charge', digest: hash(9) };
const SEM: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: 'th1', toolName: 'charge', digest: hash(7) };
const DRAFT = { argsHash: hash(7), canonical: 'charge ann 5 usd', embedModelId: 'm1', templateVersion: '1', identity: { who: 'ann' }, amounts: { usd: 5 }, discriminators: {} };

const ref = (runId: string, t: string) => ({ runId, toolCallId: t, key: `${runId}:tool:${t}` });
const dupSuccess = (runId: string, t: string, k: SideKey = DUP): SuccessSide => ({ ...k, ref: ref(runId, t) });

async function holder(s: Store, epoch: number, runId: string, t: string, ttl = 60_000): Promise<Holder> {
  return claimed(s, O, runId, epoch, facts(runId, t), ttl);
}
const claimDup = (s: Store, runId: string, h: Holder, t: string, extra: Record<string, unknown> = {}) =>
  s.toolCalls.claimSide({ orgId: O, runId, holder: h, claimTtlMs: 60_000, side: DUP as SideKey & { kind: 'dup' }, toolCallId: t, ...extra });
const succeed = (s: Store, runId: string, h: Holder, sides: SuccessSide[]) => s.toolCalls.endCall({ orgId: O, runId, holder: h, ending: { state: 'succeeded', result: { ok: h.callId } }, sides });
const side = async (s: Store, k: SideKey = DUP) => (await s.toolCalls.readSide({ orgId: O, ...k }))!;

eachLeg('tool calls: side rows', (leg, it) => {
  // 0.18: a-live-attempt-keeps-its-duplicate-marker.test.ts, a-call-is-never-a-duplicate-of-itself.test.ts.
  it('the in-flight claim: a call-mode row (`windowed_call` false), the run\'s owner, the plain values; a live one is busy; a REPLACE over the row as read', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    expect(await claimDup(s, 'r1', h1, 't1')).toEqual({ outcome: 'claimed' });
    expect(await side(s)).toMatchObject({ state: 'in_flight', holderCallId: h1.callId, holderClaimEpoch: 1, holderHoldId: h1.holdId, windowedCall: false, ownerKind: 'user', subjectId: 'ann', rest: { firstToolCallId: 't1', firstRunId: 'r1' }, liveByAge: true, nudged: false, committed: false });
    const h2 = await holder(s, e, 'r1', 't2');
    const busy = await claimDup(s, 'r1', h2, 't2');
    expect(busy).toMatchObject({ outcome: 'busy', row: { holderCallId: h1.callId } });
    // A stale read is not taken over; the row as read is.
    const seen = await side(s);
    expect(await claimDup(s, 'r1', h2, 't2', { over: { rev: seen.rev + 1n } })).toMatchObject({ outcome: 'busy' });
    expect(await claimDup(s, 'r1', h2, 't2', { over: { rev: seen.rev } })).toEqual({ outcome: 'claimed' });
    expect(await side(s)).toMatchObject({ holderCallId: h2.callId, rest: { firstToolCallId: 't2', firstRunId: 'r1' } });
    // A call no longer its own claims nothing (today `AttemptLost`).
    await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h1 });
    expect(await claimDup(s, 'r1', h1, 't1', { over: { rev: (await side(s)).rev } })).toEqual({ outcome: 'lost' });
  }));

  // 0.18: a-give-back-never-frees-the-id-or-semantic-record-of-a-call-that-succeeded.test.ts (THE RELEASED FORM, PL128a).
  it('the holder\'s give-back writes THE RELEASED FORM: only the first call kept, `identity` / `amounts` `{}`, no channel, no lease', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    expect(await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h1, claimTtlMs: 60_000, side: XID as SideKey & { kind: 'xid' }, toolCallId: 't1', xid: { identity: { order: 1 }, amounts: { usd: 5 }, channel: 'web' } })).toEqual({ outcome: 'claimed' });
    expect(await side(s, XID)).toMatchObject({ identity: { order: 1 }, amounts: { usd: 5 }, channel: 'web', rest: { first: { runId: 'r1', toolCallId: 't1' } } });
    expect(await s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: h1, sides: [DUP, XID] })).toEqual({ outcome: 'released', sides: ['given-back', 'given-back'] });
    expect(await side(s)).toMatchObject({ state: 'released', holderCallId: h1.callId, rest: { firstToolCallId: 't1', firstRunId: 'r1' }, holderHoldId: null, renewedAt: null, claimTtlMs: null, nudged: false, windowedCall: false });
    expect(await side(s, XID)).toMatchObject({ state: 'released', identity: {}, amounts: {}, channel: null, rest: { first: { runId: 'r1', toolCallId: 't1' } } });
    // Given back once: a second give-back finds the row no longer the holder's.
    expect(await s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: h1, sides: [DUP] })).toEqual({ outcome: 'released', sides: ['not-held'] });
  }));

  // 0.18: an-approval-never-runs-beside-a-twin-the-person-has-not-seen.test.ts (K12-39: the approval's takeover gives back the prior holder).
  it('an approval\'s takeover of a stale row is given back as the prior row, verbatim', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    await ageSide(s, O, 120_000);
    const prior = await side(s);
    expect(prior.liveByAge).toBe(false);
    const h3 = await holder(s, e, 'r1', 't3');
    expect(await claimDup(s, 'r1', h3, 't3', { over: { rev: prior.rev }, takeOver: true })).toEqual({ outcome: 'claimed' });
    expect(await s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: h3, sides: [{ ...DUP, prior }] })).toEqual({ outcome: 'released', sides: ['prior'] });
    const back = await side(s);
    expect({ ...back, rev: 0n }).toEqual({ ...prior, rev: 0n });
    expect(back.rev).not.toBe(prior.rev);
  }));

  // 0.18: a-success-lands-on-every-side-record-by-one-rule.test.ts, a-success-never-erases-the-marker-of-a-call-running-right-now.test.ts,
  // a-success-over-a-dead-or-unknown-holder-is-never-lost-when-the-holder-did-not-run.test.ts.
  it('THE ONE RULE: (a) no row, (b) its own claim, (d) beside a live holder, then the completion at the give-back, (e) over a dead holder, (c) a completed row stays', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    // (a) no row.
    const h0 = await holder(s, e, 'r1', 't0');
    const k0: SideKey = { ...DUP, digest: hash(1) };
    expect(await succeed(s, 'r1', h0, [dupSuccess('r1', 't0', k0)])).toMatchObject({ outcome: 'written', sides: ['succeeded'] });
    const a = await side(s, k0);
    expect(a).toMatchObject({ state: 'succeeded', holderCallId: h0.callId, windowedCall: false, ownerKind: 'user', rest: { firstToolCallId: 't0', firstRunId: 'r1', callKey: 'r1:tool:t0' } });
    expect(a.settledAt).not.toBeNull();
    // (b) its own claim.
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    expect(await succeed(s, 'r1', h1, [dupSuccess('r1', 't1')])).toMatchObject({ outcome: 'written', sides: ['succeeded'] });
    expect(await side(s)).toMatchObject({ state: 'succeeded', holderCallId: h1.callId, holderHoldId: null, renewedAt: null });
    // (c) a completed row stays (first success wins).
    const h2 = await holder(s, e, 'r1', 't2');
    expect(await succeed(s, 'r1', h2, [dupSuccess('r1', 't2')])).toMatchObject({ sides: ['kept'] });
    expect(await side(s)).toMatchObject({ holderCallId: h1.callId });
    // (d) beside a live holder, and the completion becomes the row when the holder gives back.
    const kd: SideKey = { ...DUP, digest: hash(2) };
    const h3 = await holder(s, e, 'r1', 't3');
    await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h3, claimTtlMs: 60_000, side: kd as SideKey & { kind: 'dup' }, toolCallId: 't3' });
    const h4 = await holder(s, e, 'r1', 't4');
    expect(await succeed(s, 'r1', h4, [dupSuccess('r1', 't4', kd)])).toMatchObject({ sides: ['beside'] });
    expect(await side(s, kd)).toMatchObject({ state: 'in_flight', holderCallId: h3.callId, completedBy: { callId: h4.callId }, rest: { firstToolCallId: 't3', completedBy: ref('r1', 't4') } });
    expect(await s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: h3, sides: [kd] })).toMatchObject({ sides: ['completion'] });
    expect(await side(s, kd)).toMatchObject({ state: 'succeeded', holderCallId: h4.callId, completedBy: null, priorHolder: null, windowedCall: false, rest: { firstToolCallId: 't4', firstRunId: 'r1', callKey: 'r1:tool:t4' } });
    // (e) over a dead holder: the success is the row, the displaced holder kept.
    const ke: SideKey = { ...DUP, digest: hash(3) };
    const h5 = await holder(s, e, 'r1', 't5');
    await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h5, claimTtlMs: 60_000, side: ke as SideKey & { kind: 'dup' }, toolCallId: 't5' });
    await ageSide(s, O, 120_000);
    const h6 = await holder(s, e, 'r1', 't6');
    expect(await succeed(s, 'r1', h6, [dupSuccess('r1', 't6', ke)])).toMatchObject({ sides: ['succeeded'] });
    expect(await side(s, ke)).toMatchObject({ state: 'succeeded', holderCallId: h6.callId, priorHolder: { callId: h5.callId }, rest: { firstToolCallId: 't6', priorHolder: { runId: 'r1', toolCallId: 't5' } } });
  }));

  // 0.18: a-success-lands-on-every-side-record-by-one-rule.test.ts (K12-44, the table for the cross-channel id: the same rule as the marker's).
  it('THE ONE RULE for the cross-channel id: empty, a released slot, its own claim, beside a live holder, over a dead holder (displaced kept; "did not run" takes off only it), a completed id stays', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const xidVals = { identity: { order: 1 }, amounts: { usd: 5 }, channel: 'web' };
    const key = (n: number): SideKey => ({ ...XID, digest: hash(20 + n) });
    const claim = (h: Holder, t: string, k: SideKey) => s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h, claimTtlMs: 60_000, side: k as SideKey & { kind: 'xid' }, toolCallId: t, xid: xidVals });
    const win = (t: string, k: SideKey): SuccessSide => ({ ...k, ref: ref('r1', t), xid: xidVals });
    // empty: the success.
    const k0 = key(0); const h0 = await holder(s, e, 'r1', 't0');
    expect(await succeed(s, 'r1', h0, [win('t0', k0)])).toMatchObject({ sides: ['succeeded'] });
    expect(await side(s, k0)).toMatchObject({ state: 'succeeded', holderCallId: h0.callId, rest: { first: { runId: 'r1', toolCallId: 't0' } } });
    // a released slot: the success replaces it.
    const k1 = key(1); const h1 = await holder(s, e, 'r1', 't1');
    await claim(h1, 't1', k1);
    expect(await s.toolCalls.releaseSides({ orgId: O, runId: 'r1', holder: h1, sides: [k1] })).toMatchObject({ sides: ['given-back'] });
    expect(await side(s, k1)).toMatchObject({ state: 'released' });
    const h2 = await holder(s, e, 'r1', 't2');
    expect(await succeed(s, 'r1', h2, [win('t2', k1)])).toMatchObject({ sides: ['succeeded'] });
    expect(await side(s, k1)).toMatchObject({ state: 'succeeded', holderCallId: h2.callId });
    // its own claim: completed by its own success.
    const k2 = key(2); const h3 = await holder(s, e, 'r1', 't3');
    await claim(h3, 't3', k2);
    expect(await succeed(s, 'r1', h3, [win('t3', k2)])).toMatchObject({ sides: ['succeeded'] });
    expect(await side(s, k2)).toMatchObject({ state: 'succeeded', holderCallId: h3.callId, holderHoldId: null });
    // a completed id stays (first success wins).
    const h4 = await holder(s, e, 'r1', 't4');
    expect(await succeed(s, 'r1', h4, [win('t4', k2)])).toMatchObject({ sides: ['kept'] });
    expect(await side(s, k2)).toMatchObject({ holderCallId: h3.callId });
    // beside a live holder: the holder stays in flight, the completion recorded beside it.
    const k3 = key(3); const h5 = await holder(s, e, 'r1', 't5');
    await claim(h5, 't5', k3);
    const h6 = await holder(s, e, 'r1', 't6');
    expect(await succeed(s, 'r1', h6, [win('t6', k3)])).toMatchObject({ sides: ['beside'] });
    expect(await side(s, k3)).toMatchObject({ state: 'in_flight', holderCallId: h5.callId, completedBy: { callId: h6.callId } });
    // over a dead holder: the success is the row, the displaced holder kept as the prior one; "did not run" for it takes off only that.
    const k4 = key(4); const h7 = await holder(s, e, 'r1', 't7');
    await claim(h7, 't7', k4);
    await ageSide(s, O, 120_000);
    const h8 = await holder(s, e, 'r1', 't8');
    expect(await succeed(s, 'r1', h8, [win('t8', k4)])).toMatchObject({ sides: ['succeeded'] });
    expect(await side(s, k4)).toMatchObject({ state: 'succeeded', holderCallId: h8.callId, priorHolder: { callId: h7.callId } });
    await s.toolCalls.sidesAfterNotRun({ orgId: O, runId: 'r1', callId: h7.callId, sides: [k4], laterStep: false });
    expect(await side(s, k4)).toMatchObject({ state: 'succeeded', holderCallId: h8.callId, priorHolder: null });
  }));

  // 0.18: a-side-record-is-read-through-its-call-record.test.ts, a-success-never-erases-the-marker-of-a-call-running-right-now.test.ts
  // (A COMPLETION BESIDE A HOLDER THAT ENDED, the reader's repair; §11 item 1: `windowed_call` is the completion's call's mode).
  it('the reader\'s repair: a completion beside an ended holder becomes the row, the holder kept or not; its mode is the completion\'s call\'s; a moved row is left', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    const h2 = await holder(s, e, 'r1', 't2');
    // A completion of a WINDOWED call beside the holder (its stored key a request window's).
    await succeed(s, 'r1', h2, [{ ...DUP, ref: { runId: 'r1', toolCallId: 't2', key: `xreq:r1:args-charge-${hash(7)}` } }]);
    const seen = await side(s);
    expect(await s.toolCalls.repairSide({ orgId: O, side: DUP, seen: { ...seen, rev: seen.rev + 1n }, holderRan: true })).toBe('moved');
    expect(await s.toolCalls.repairSide({ orgId: O, side: DUP, seen, holderRan: true })).toBe('repaired');
    expect(await side(s)).toMatchObject({ state: 'succeeded', holderCallId: h2.callId, windowedCall: true, priorHolder: { callId: h1.callId }, completedBy: null,
      rest: { firstToolCallId: 't2', firstRunId: 'r1', callKey: `xreq:r1:args-charge-${hash(7)}`, priorHolder: { runId: 'r1', toolCallId: 't1' } } });
    // A holder settled as not run: no displaced holder kept.
    const k: SideKey = { ...DUP, digest: hash(5) };
    const h3 = await holder(s, e, 'r1', 't3');
    await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h3, claimTtlMs: 60_000, side: k as SideKey & { kind: 'dup' }, toolCallId: 't3' });
    await succeed(s, 'r1', await holder(s, e, 'r1', 't4'), [dupSuccess('r1', 't4', k)]);
    expect(await s.toolCalls.repairSide({ orgId: O, side: k, seen: await side(s, k), holderRan: false })).toBe('repaired');
    expect(await side(s, k)).toMatchObject({ state: 'succeeded', windowedCall: false, priorHolder: null, rest: { firstToolCallId: 't4' } });
  }));

  // 0.18: a-semantic-records-keep-their-meaning-where-the-engine-leaves-them.test.ts (THE ONE RULE (c) for `sem`).
  it('a success on a semantic row writes its draft; a completed one takes the newer draft and keeps its call', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1', { threadId: 'th1' });
    const h1 = await holder(s, e, 'r1', 't1');
    expect(await succeed(s, 'r1', h1, [{ ...SEM, ref: ref('r1', 't1'), sem: { ...DRAFT, threadId: 'th1' } }])).toMatchObject({ sides: ['succeeded'] });
    expect(await side(s, SEM)).toMatchObject({ state: 'succeeded', holderCallId: h1.callId, runId: 'r1', threadId: 'th1', canonical: 'charge ann 5 usd', rest: { firstToolCallId: 't1', argsHash: hash(7) } });
    const h2 = await holder(s, e, 'r1', 't2');
    expect(await succeed(s, 'r1', h2, [{ ...SEM, ref: ref('r1', 't2'), sem: { ...DRAFT, canonical: 'charge ann five usd', threadId: 'th1' } }])).toMatchObject({ sides: ['kept'] });
    expect(await side(s, SEM)).toMatchObject({ holderCallId: h1.callId, canonical: 'charge ann five usd' });
  }));

  // Plan A4 DONE: "no side row after a lost call write" (0.18: a-success-never-erases-the-marker-of-a-call-running-right-now.test.ts).
  it('a success that loses its call to a live takeover writes no side row (a late report)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1', 1_000);
    await ageClaim(s, O, h1.callId, 10_000);
    const taken = await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 60_000, holdId: 'h-b', over: { state: 'running', claimEpoch: 1 } });
    expect(taken.outcome).toBe('taken');
    expect(await succeed(s, 'r1', h1, [dupSuccess('r1', 't1')])).toMatchObject({ outcome: 'late' });
    expect(await claimRows(s, O)).toEqual([]);
  }));

  // 0.18: a-side-effecting-tool-that-throws-is-asked-about-not-retried.test.ts (the attempt's markers given back at its failure), call-outcome `refused()`.
  it('a failure gives back the call\'s rows (kept with `keepSides`); a give-back of the claim gives them back and removes its semantic row', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1', { threadId: 'th1' });
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h1, ending: { state: 'failed', error: 'boom' }, sides: [dupSuccess('r1', 't1')] })).toMatchObject({ outcome: 'written', sides: ['given-back'] });
    expect(await side(s)).toMatchObject({ state: 'released' });
    const h2 = await holder(s, e, 'r1', 't2');
    await claimDup(s, 'r1', h2, 't2', { over: { rev: (await side(s)).rev } });
    await s.toolCalls.endCall({ orgId: O, runId: 'r1', holder: h2, ending: { state: 'failed', error: 'boom' }, sides: [dupSuccess('r1', 't2')], keepSides: true });
    expect(await side(s)).toMatchObject({ state: 'in_flight', holderCallId: h2.callId });
    const h3 = await holder(s, e, 'r1', 't3');
    const k3: SideKey = { ...DUP, digest: hash(4) };
    await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h3, claimTtlMs: 60_000, side: k3 as SideKey & { kind: 'dup' }, toolCallId: 't3' });
    expect(await s.toolCalls.writeSemProvisional({ orgId: O, runId: 'r1', callId: h3.callId, toolCallId: 't3', threadId: 'th1', toolName: 'charge', draft: DRAFT })).toMatchObject({ at: expect.anything() });
    expect(await s.toolCalls.giveBack({ orgId: O, runId: 'r1', holder: h3, sides: [k3, SEM] })).toEqual({ outcome: 'given-back' });
    expect(await side(s, k3)).toMatchObject({ state: 'released', holderCallId: h3.callId });
    expect(await s.toolCalls.readSide({ orgId: O, ...SEM })).toBeUndefined();
  }));

  // 0.18: a-question-in-flight-beside-a-claim-leaves-the-claims-session.test.ts (ruling Y4: a "no" or a question at gate 8 releases the claim's rows).
  it('a question at gate 8 gives back the side rows in its transaction', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    const asked = await s.toolCalls.askPerson({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), pass: 'gate8', holder: h1, kind: 'confirm', needs: 'confirm', questionId: 'q1',
      prompt: { title: 'ok?' }, sentinel: { __gnl_suspend: { toolCallId: 't1' } }, denialReason: 'Confirmation denied.', sides: [DUP] });
    expect(asked.outcome).toBe('asked');
    expect(await side(s)).toMatchObject({ state: 'released', holderCallId: h1.callId });
  }));

  // 0.18: a-holder-cut-off-from-the-store-keeps-its-call-when-it-renews.test.ts, a-timed-out-claim-outlives-its-timeout.test.ts (PG2, PG3).
  it('the renewal re-dates the in-flight rows; over a run that is gone, the kept `erased` claim is renewed and the ending settles it', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    await ageSide(s, O, 120_000);
    expect((await side(s)).liveByAge).toBe(false);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'r1', holder: h1, sides: [DUP] })).toEqual({ outcome: 'renewed' });
    expect((await side(s)).liveByAge).toBe(true);
    // The run deleted with the body still running: the row kept `erased`, its holder columns kept (Z7, PG1).
    await eraseSides(s, O);
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'gone', holder: h1, sides: [DUP] })).toEqual({ outcome: 'outlived' });
    expect(await s.toolCalls.renewClaim({ orgId: O, runId: 'gone', holder: { ...h1, holdId: 'other' }, sides: [DUP] })).toEqual({ outcome: 'no-run' });
    // Another hold's ending misses; the holder's success sets `settled_at` and clears the holder.
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'gone', holder: { ...h1, holdId: 'other' }, ending: { state: 'succeeded', result: 1 }, sides: [dupSuccess('r1', 't1')] })).toEqual({ outcome: 'no-run', outlived: 0 });
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'gone', holder: h1, ending: { state: 'succeeded', result: 1 }, sides: [dupSuccess('r1', 't1')] })).toEqual({ outcome: 'no-run', outlived: 1 });
    const r = await side(s);
    expect(r).toMatchObject({ state: 'erased', holderCallId: h1.callId, holderHoldId: null, holderProcessId: null, renewedAt: null, claimTtlMs: null });
    expect(r.settledAt).not.toBeNull();
  }));

  it('the ending of a failed body over its kept `erased` claim clears the holder and leaves `settled_at` NULL (outcome unknown)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    await eraseSides(s, O);
    expect(await s.toolCalls.endCall({ orgId: O, runId: 'gone', holder: h1, ending: { state: 'failed', error: 'x' }, sides: [dupSuccess('r1', 't1')] })).toEqual({ outcome: 'no-run', outlived: 1 });
    expect(await side(s)).toMatchObject({ state: 'erased', settledAt: null, holderHoldId: null });
  }));

  // 0.18: the test of settlers that ask the stores' liveness themselves, a-did-not-run-failure-is-attempted-again-when-the-call-is-met-again.test.ts,
  // a-consumed-failure-answered-did-not-run-lets-a-duplicate-run.test.ts, a-did-not-run-answer-to-a-consumed-failure-runs-nothing.test.ts.
  it('"did not run": refused while the body runs; accepted over a dead one; its side rows stay while the call will run again, given back when it will not', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1', { threadId: 'th1' });
    const h1 = await holder(s, e, 'r1', 't1', 1_000);
    await claimDup(s, 'r1', h1, 't1');
    const ask = (extra: Record<string, unknown> = {}) => s.toolCalls.declareNotRun({ orgId: O, runId: 'r1', callId: h1.callId, seen: { state: 'running', claimEpoch: 1 }, by: 'pat', sides: [DUP, SEM], laterStep: false, ...extra });
    expect(await ask({ isLive: () => true })).toEqual({ outcome: 'still-running' });
    expect(await ask({ seen: { state: 'running', claimEpoch: 2 } })).toEqual({ outcome: 'moved' });
    await ageClaim(s, O, h1.callId, 10_000);
    expect(await ask()).toEqual({ outcome: 'declared' });
    expect((await s.toolCalls.readCall({ orgId: O, callId: h1.callId }))!.declaredNotDone).toMatchObject({ by: 'pat' });
    expect(await rowOf(s, 'tool_calls', { org_id: O, call_id: h1.callId }, { declared_not_done_attempts: 'int' })).toEqual({ declared_not_done_attempts: 1 });
    // The run will attempt it again: the row stays as its dead attempt left it.
    expect(await side(s)).toMatchObject({ state: 'in_flight', holderCallId: h1.callId });
    // A later model step consumed it: given back (the take-off first, then THE RELEASED FORM), the semantic row removed.
    await s.toolCalls.writeSemProvisional({ orgId: O, runId: 'r1', callId: h1.callId, toolCallId: 't1', threadId: 'th1', toolName: 'charge', draft: DRAFT });
    expect(await s.toolCalls.sidesAfterNotRun({ orgId: O, runId: 'r1', callId: h1.callId, sides: [DUP, SEM], laterStep: true })).toBe('written');
    expect(await side(s)).toMatchObject({ state: 'released', holderCallId: h1.callId });
    expect(await s.toolCalls.readSide({ orgId: O, ...SEM })).toBeUndefined();
    // A succeeded call is not in doubt.
    const h2 = await holder(s, e, 'r1', 't2');
    await succeed(s, 'r1', h2, []);
    expect(await s.toolCalls.declareNotRun({ orgId: O, runId: 'r1', callId: h2.callId, seen: { state: 'succeeded', claimEpoch: 1 }, by: 'pat', sides: [], laterStep: false })).toEqual({ outcome: 'not-in-doubt' });
  }));

  // 0.18: a-recover-not-done-leaves-side-records-in-the-controls-form.test.ts, two-it-ran-answers-at-once-keep-the-completion-for-the-next-caller.test.ts (TAKE-OFFS).
  it('"did not run" takes off the completion that names the call (the claim stays) and the call as a displaced holder (the success stays); an ended run gives back', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h1 = await holder(s, e, 'r1', 't1');
    await claimDup(s, 'r1', h1, 't1');
    const h2 = await holder(s, e, 'r1', 't2');
    await succeed(s, 'r1', h2, [dupSuccess('r1', 't2')]);
    expect(await side(s)).toMatchObject({ completedBy: { callId: h2.callId } });
    await s.toolCalls.sidesAfterNotRun({ orgId: O, runId: 'r1', callId: h2.callId, sides: [DUP], laterStep: true });
    expect(await side(s)).toMatchObject({ state: 'in_flight', holderCallId: h1.callId, completedBy: null, rest: { firstToolCallId: 't1', firstRunId: 'r1' } });
    // The displaced holder taken off; the success stays.
    const ke: SideKey = { ...DUP, digest: hash(3) };
    const h5 = await holder(s, e, 'r1', 't5');
    await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: h5, claimTtlMs: 60_000, side: ke as SideKey & { kind: 'dup' }, toolCallId: 't5' });
    await ageSide(s, O, 120_000);
    const h6 = await holder(s, e, 'r1', 't6');
    await succeed(s, 'r1', h6, [dupSuccess('r1', 't6', ke)]);
    await s.toolCalls.sidesAfterNotRun({ orgId: O, runId: 'r1', callId: h5.callId, sides: [ke], laterStep: false });
    expect(await side(s, ke)).toMatchObject({ state: 'succeeded', holderCallId: h6.callId, priorHolder: null, rest: { firstToolCallId: 't6' } });
    // An ended run: the call will not run again (no later step needed).
    await setRunState(s, O, 'r1', { outcome: 'failed' });
    await s.toolCalls.sidesAfterNotRun({ orgId: O, runId: 'r1', callId: h1.callId, sides: [DUP], laterStep: false });
    expect(await side(s)).toMatchObject({ state: 'released', holderCallId: h1.callId });
  }));

  // 0.18: reflect-nudge-atomic.test.ts (ONE NUDGE PER (run, tool, arguments)), d25-u2-args-vs-duplicate-guard.test.ts.
  it('the duplicate guard\'s nudge: the first repeat `reflected` (its first write, `ord`), the marker `nudged`; the next one blocks; the taint gate warns', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h0 = await holder(s, e, 'r1', 't0');
    await succeed(s, 'r1', h0, [dupSuccess('r1', 't0')]);
    const nudge = async (t: string, gate: 'duplicate' | 'taint' = 'duplicate') => s.toolCalls.nudge({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', t), gate, digest: hash(7),
      ...(gate === 'duplicate' ? { marker: { side: DUP as SideKey & { kind: 'dup' }, seen: await side(s) } } : {}), result: { reflected: true, toolCallId: t } });
    expect(await nudge('t1')).toEqual({ outcome: 'nudged', ord: 2 });
    expect(await s.toolCalls.readCall({ orgId: O, callId: `c-r1-t1` })).toMatchObject({ state: 'reflected', result: { reflected: true, toolCallId: 't1' }, dedupe: 'call', argsHash: hash(7), ord: 2, resolvedCallIds: ['t1'] });
    expect(await side(s)).toMatchObject({ nudged: true, holderCallId: h0.callId });
    expect(await s.toolCalls.readMark({ orgId: O, kind: 'dup_nudge', scopeId: 'r1', toolName: 'charge', digest: hash(7) })).toMatchObject({ holderCallId: 'c-r1-t1', toolCallId: 't1' });
    expect(await nudge('t2')).toEqual({ outcome: 'block' });
    expect(await s.toolCalls.readCall({ orgId: O, callId: 'c-r1-t2' })).toBeUndefined();
    expect(await nudge('t3', 'taint')).toMatchObject({ outcome: 'nudged' });
    expect(await nudge('t4', 'taint')).toEqual({ outcome: 'warn' });
  }));

  // 0.18: reflect-nudge-atomic.test.ts ("two concurrent identical repeats: exactly one nudge").
  it('8 identical repeats nudged at once over one marker as read: exactly one `reflected`, the others block', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await succeed(s, 'r1', await holder(s, e, 'r1', 't0'), [dupSuccess('r1', 't0')]);
    const seen = await side(s);
    const out = await Promise.all(Array.from({ length: 8 }, (_, i) => s.toolCalls.nudge({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', `n${i}`), gate: 'duplicate', digest: hash(7), marker: { side: DUP as SideKey & { kind: 'dup' }, seen }, result: { reflected: true } })));
    expect(out.filter((o) => o.outcome === 'nudged')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'block')).toHaveLength(7);
    expect(await countRows(s, 'tool_calls', { org_id: O, state: 'reflected' })).toBe(1);
  }), 120_000);

  // 0.18: d25-p5-16-duplicate-question-text.test.ts, a-sub-agent-born-after-an-approval-in-another-process-is-held-to-its-parent-runs-limits.test.ts (the declined repeat).
  it('a "no" to a duplicate question leaves the request\'s `declined` mark; the same repeat is `denied` with today\'s text and no question; another request is not', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.askPerson({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), pass: 'before-claim', kind: 'duplicate', needs: 'confirm', questionId: 'q1', prompt: { t: 'again?' }, sentinel: { __gnl_suspend: { toolCallId: 't1' } }, denialReason: 'x' });
    expect(await s.toolCalls.refuseSuspended({ orgId: O, runId: 'r1', callId: 'c-r1-t1', result: { __denied: true, reason: 'no' }, declined: { requestRootId: 'r1', toolName: 'charge', digest: hash(7) } })).toBe('denied');
    expect(await s.toolCalls.readMark({ orgId: O, kind: 'declined', scopeId: 'r1', toolName: 'charge', digest: hash(7) })).toMatchObject({ holderCallId: 'c-r1-t1', toolCallId: 't1' });
    expect(await s.toolCalls.denyRepeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2'), digest: hash(7) })).toEqual({ outcome: 'denied', ord: 2, declinedAs: 't1' });
    expect(await s.toolCalls.readCall({ orgId: O, callId: 'c-r1-t2' })).toMatchObject({ state: 'denied', dedupe: 'call', ord: 2, result: {
      __denied: true, reason: "A human already refused repeating this identical 'charge' call in this request — it did NOT run, and was not asked about again.",
    } });
    const e2 = await admitRun(s, O, 'r2');
    expect(await s.toolCalls.denyRepeat({ orgId: O, runId: 'r2', attemptEpoch: e2, call: facts('r2', 't2'), digest: hash(7) })).toEqual({ outcome: 'none' });
    expect(await s.toolCalls.readCall({ orgId: O, callId: 'c-r2-t2' })).toBeUndefined();
  }));

  // 0.18: nested-suspend-visibility.test.ts, delegation-identity.test.ts (ruling Y10: a "no" to a delegating call's own id is dropped).
  it('a "no" to a delegating call\'s own id is dropped: no `call_denials` row', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const no = (t: string, delegation?: boolean) => s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: facts('r1', t), decision: false, answeredBy: 'pat', answeredAs: 'confirm', ...(delegation ? { delegation } : {}) });
    expect(await no('t1', true)).toEqual({ outcome: 'dropped' });
    await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't2', { delegation: true }), claimTtlMs: 60_000, holdId: 'h2' });
    expect(await no('t2')).toEqual({ outcome: 'dropped' });
    expect(await countRows(s, 'call_denials', { org_id: O })).toBe(0);
    expect(await no('t3')).toEqual({ outcome: 'denial-kept' });
  }));

  // 0.18: a-provisional-semantic-record-lives-while-the-outcome-is-open.test.ts, semantic-dup.test.ts.
  it('the provisional semantic record: written, committed over its own write, replaced by another call\'s, removed only by its own; a final one inside its window stays', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1', { threadId: 'th1' });
    const w = (callId: string, t: string, ttlMs?: number) => s.toolCalls.writeSemProvisional({ orgId: O, runId: 'r1', callId, toolCallId: t, threadId: 'th1', toolName: 'charge', draft: DRAFT, ...(ttlMs !== undefined ? { ttlMs } : {}) });
    const ref1 = { orgId: O, threadId: 'th1', toolName: 'charge', argsHash: hash(7), runId: 'r1' };
    const a = (await w('c1', 't1'))!;
    expect(await side(s, SEM)).toMatchObject({ state: 'provisional', holderCallId: 'c1', runId: 'r1', committed: false, windowedCall: false, ownerKind: 'user', rest: { firstToolCallId: 't1', argsHash: hash(7) } });
    expect(await s.toolCalls.commitSemProvisional({ ...ref1, callId: 'c1', at: a.at })).toBe('committed');
    expect((await side(s, SEM)).committed).toBe(true);
    await tick();
    const b = (await w('c2', 't2'))!;
    expect(await s.toolCalls.commitSemProvisional({ ...ref1, callId: 'c1', at: a.at })).toBe('moved');
    expect(await side(s, SEM)).toMatchObject({ holderCallId: 'c2', committed: false });
    expect(await s.toolCalls.removeSemProvisional({ ...ref1, callId: 'c1' })).toBe('left');
    expect(await s.toolCalls.removeSemProvisional({ ...ref1, callId: 'c2' })).toBe('removed');
    expect(b.at).toBeDefined();
    // A final record: left inside its window, replaced past it.
    const e = await admitRun(s, O, 'r9', { threadId: 'th1' });
    await succeed(s, 'r9', await holder(s, e, 'r9', 't9'), [{ ...SEM, ref: ref('r9', 't9'), sem: { ...DRAFT, threadId: 'th1' } }]);
    expect(await w('c3', 't3', 60_000)).toBeUndefined();
    await tick(10);
    expect(await w('c3', 't3', 1)).toMatchObject({ at: expect.anything() });
    expect(await side(s, SEM)).toMatchObject({ state: 'provisional', holderCallId: 'c3' });
  }));

  // 0.18: nested-suspend-visibility.test.ts, profil-matrisi.test.ts, semantic-dup.test.ts (THE PERSON'S YES LEAVES TWO MARKS).
  it('a yes leaves the override (an overwrite) and the semantic tomb (first wins, the order kept)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.takeClaim({ orgId: O, runId: 'r1', attemptEpoch: e, call: facts('r1', 't1'), claimTtlMs: 60_000, holdId: 'h1' });
    expect(await s.toolCalls.recordOverride({ orgId: O, runId: 'r1', callId: 'c-r1-t1', kind: 'duplicate', reason: 'same again?' })).toBe('written');
    expect(await s.toolCalls.recordOverride({ orgId: O, runId: 'r1', callId: 'c-r1-t1', kind: 'semantic' })).toBe('written');
    const o = await rowOf(s, 'tool_calls', { org_id: O, call_id: 'c-r1-t1' }, { override: 'json' });
    expect(o!.override).toMatchObject({ kind: 'semantic' });
    expect(await s.toolCalls.recordOverride({ orgId: O, runId: 'r1', callId: 'nobody', kind: 'other' })).toBe('no-call');
    const tomb = { orgId: O, threadId: 'th1', toolName: 'charge', priorDigest: 'aa'.repeat(32), newDigest: 'bb'.repeat(32), byCallRef: 'c-r1-t1' };
    expect(await s.toolCalls.recordSemanticTomb(tomb)).toBe('recorded');
    expect(await s.toolCalls.recordSemanticTomb({ ...tomb, byCallRef: 'c-r1-t2' })).toBe('kept');
    expect(await s.toolCalls.recordSemanticTomb({ ...tomb, priorDigest: tomb.newDigest, newDigest: tomb.priorDigest })).toBe('recorded');
    expect(await countRows(s, 'semantic_pairs', { org_id: O, kind: 'tomb' })).toBe(2);
  }));

  // 0.18: a-live-attempt-keeps-its-duplicate-marker.test.ts, k3-claims.test.ts (two duplicate calls at once: one marker holder).
  it('10 duplicate calls claim one marker at once: one holder, the others busy', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const hs = await Promise.all(Array.from({ length: 10 }, (_, i) => holder(s, e, 'r1', `t${i}`)));
    const out = await Promise.all(hs.map((h, i) => claimDup(s, 'r1', h, `t${i}`)));
    expect(out.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'busy')).toHaveLength(9);
    expect((await claimRows(s, O)).filter((r) => r.kind === 'dup')).toHaveLength(1);
  }), 120_000);

  // 0.18: a-success-never-erases-the-marker-of-a-call-running-right-now.test.ts, two-it-ran-answers-at-once-keep-the-completion-for-the-next-caller.test.ts.
  it('a takeover of a side row while its holder completes, stepped at every statement of the success: the success is on the row or beside the taker, never lost', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e = await admitRun(s, O, 'r1');
    const prepare = async (n: number) => {
      const k: SideKey = { ...DUP, digest: hash(100 + n) };
      const a = await holder(s, e, 'r1', `a${n}`);
      await s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: a, claimTtlMs: 60_000, side: k as SideKey & { kind: 'dup' }, toolCallId: `a${n}` });
      const b = await holder(s, e, 'r1', `b${n}`);
      return { k, a, b, seen: await side(s, k) };
    };
    const scratch = await prepare(0);
    let m = r.mark();
    await succeed(s, 'r1', scratch.a, [dupSuccess('r1', 'a0', scratch.k)]);
    const N = r.since('toolCalls.endCall', m).length;
    expect(N).toBeGreaterThanOrEqual(5);
    for (let n = 1; n <= N; n++) {
      const p = await prepare(n);
      const out = await stepAt(r, 'toolCalls.endCall', n,
        () => succeed(s, 'r1', p.a, [dupSuccess('r1', `a${n}`, p.k)]),
        () => s.toolCalls.claimSide({ orgId: O, runId: 'r1', holder: p.b, claimTtlMs: 60_000, side: p.k as SideKey & { kind: 'dup' }, toolCallId: `b${n}`, over: { rev: p.seen.rev }, takeOver: true }));
      if (out.first.status === 'rejected') throw out.first.reason;
      if (out.second.status === 'rejected') throw out.second.reason;
      expect(out.first.value).toMatchObject({ outcome: 'written' });
      const row = await side(s, p.k);
      if (out.second.value.outcome === 'claimed') {
        expect(out.first.value, `n=${n}`).toMatchObject({ sides: ['beside'] });
        expect(row, `n=${n}`).toMatchObject({ state: 'in_flight', holderCallId: p.b.callId, completedBy: { callId: p.a.callId } });
      } else {
        expect(out.second.value.outcome, `n=${n}`).toBe('busy');
        expect(row, `n=${n}`).toMatchObject({ state: 'succeeded', holderCallId: p.a.callId });
      }
    }
    m = r.mark();
    await s.close();
  }, 300_000);
});

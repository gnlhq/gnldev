// THE STAND-ALONE HELPER'S WINDOW WRITES (B4 S4.0; design "the window's row" §2.1, T-SA: THE ROW only, no `runs`, no
// mirror, no pointer), on every store: `withIdempotency` has no run, so its take, decision, consume, ending and
// give-back write THE ROW alone, under the same compare as the run-bound writes; two writers race to one winner;
// a give-back after a crash puts the prior back with its owner; the run-bound paths still refuse a call with no run.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { StoreValueError } from '../../../src/store/errors.js';
import type { AloneCall, WindowKey, WindowRow, WindowStamp } from '../../../src/store/tool-calls/window-types.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { ANN, BOB, O, admitRun, ageWindow, countRows, eachLeg, hash, show, wcall, xreq, xrun } from './window-fixture.js';

const row = async (s: Store, k: WindowKey): Promise<WindowRow | undefined> => s.toolCalls.readWindow({ orgId: O, key: k });
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });
const value = <T>(o: PromiseSettledResult<T>): T => { if (o.status === 'rejected') throw o.reason; return o.value; };
/** A call of the stand-alone helper: its scope name is no run (`ambient`). */
const alone = (t: string, runId = 'ambient'): AloneCall => ({ runId, toolCallId: t, callId: `sa-${runId}-${t}`, toolName: 'charge' });

async function takeAlone(s: Store, call: AloneCall, k: WindowKey, extra: Record<string, unknown> = {}): Promise<WindowStamp> {
  const out = await s.toolCalls.takeWindowAlone({ orgId: O, call, key: k, owner: ANN, holdId: `h-${call.callId}-${Math.random().toString(36).slice(2, 8)}`, claimTtlMs: 60_000, ...extra });
  if (out.outcome !== 'taken') throw new Error(`not taken: ${show(out)}`);
  return out.stamp;
}

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

async function tablesLocked(s: Store, label: string, fn: () => Promise<unknown>): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed`).toBeGreaterThanOrEqual(1);
  return t[t.length - 1]!.locks.map((l: LockEntry) => l.table);
}

eachLeg('the window\'s row: the stand-alone helper (T-SA)', (leg, it) => {
  it('a take with no run is taken: THE ROW holds it, no call row, no run row; the run-bound take of the same call is no-run', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    const st = await takeAlone(s, alone('t1'), k);
    expect(st.attempts).toBe(1);
    expect(await row(s, k)).toMatchObject({ state: 'running', holderCallId: 'sa-ambient-t1', holderHoldId: st.holdId, ownerKind: 'user', subjectId: 'ann', ownerOrgId: 'acme' });
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(0);
    expect(await countRows(s, 'runs', { org_id: O })).toBe(0);
    // gateCall keeps its run: the run-bound path refuses a call whose run does not exist, writing nothing.
    expect((await s.toolCalls.takeWindow({ orgId: O, call: wcall('ambient', 1, 't2'), key: xrun(hash(8)), owner: ANN, holdId: 'h2', claimTtlMs: 60_000 })).outcome).toBe('no-run');
    expect(await row(s, xrun(hash(8)))).toBeUndefined();
  }));

  it('its five writes lock THE ROW only, never `runs` or a call\'s rows', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    const only = (t: string[]) => expect(t.filter((x) => x !== 'call_claims'), show(t)).toEqual([]);
    let st!: WindowStamp;
    only(await tablesLocked(s, 'toolCalls.takeWindowAlone', async () => { st = await takeAlone(s, alone('t1'), k); }));
    only(await tablesLocked(s, 'toolCalls.giveBackWindowAlone', () => s.toolCalls.giveBackWindowAlone({ orgId: O, call: alone('t1'), key: k, stamp: st, prior: undefined })));
    const st2 = await takeAlone(s, alone('t1'), k, { over: { rev: (await row(s, k))!.rev, takeover: false } });
    only(await tablesLocked(s, 'toolCalls.endWindowAlone', () => s.toolCalls.endWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, stamp: st2, ending: { state: 'succeeded', result: { n: 1 }, argsHash: k.digest } })));
    only(await tablesLocked(s, 'toolCalls.consumeWindowAlone', () => s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t2'), key: k })));
    const k2 = xrun(hash(9));
    only(await tablesLocked(s, 'toolCalls.decideWindowAlone', () => s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t3'), key: k2, owner: ANN, seen: null, record: { state: 'denied', result: 'no' } })));
  }));

  it('two stand-alone takes of one window, stepped at every statement of the first: one taken, the other lost; one holder', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const N = await statementsOf(r, 'toolCalls.takeWindowAlone', () => takeAlone(s, alone('scratch'), xrun(hash(0xfff))));
    expect(N).toBeGreaterThanOrEqual(2);
    for (let n = 1; n <= N; n++) {
      const k = xrun(hash(n));
      const out = await stepAt(r, 'toolCalls.takeWindowAlone', n,
        () => s.toolCalls.takeWindowAlone({ orgId: O, call: alone(`a${n}`), key: k, owner: ANN, holdId: `ha${n}`, claimTtlMs: 60_000 }),
        () => s.toolCalls.takeWindowAlone({ orgId: O, call: alone(`b${n}`), key: k, owner: ANN, holdId: `hb${n}`, claimTtlMs: 60_000 }));
      expect(out.reachedHold).toBe(true);
      const outs = [value(out.first).outcome, value(out.second).outcome].sort();
      expect(outs, `n=${n}`).toEqual(['lost', 'taken']);
      const winner = value(out.first).outcome === 'taken' ? `sa-ambient-a${n}` : `sa-ambient-b${n}`;
      expect((await row(s, k))!.holderCallId).toBe(winner);
    }
    await s.close();
  }, 300_000);

  it('a stand-alone take and a run\'s take of one cross-run window, stepped at every statement of the first: exactly one wins', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e = await admitRun(s, O, 'r1');
    const N = await statementsOf(r, 'toolCalls.takeWindowAlone', () => takeAlone(s, alone('scratch'), xrun(hash(0xffe))));
    for (let n = 1; n <= N; n++) {
      const k = xrun(hash(0x100 + n));
      const out = await stepAt(r, 'toolCalls.takeWindowAlone', n,
        () => s.toolCalls.takeWindowAlone({ orgId: O, call: alone(`a${n}`), key: k, owner: ANN, holdId: `ha${n}`, claimTtlMs: 60_000 }),
        () => s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, `b${n}`), key: k, owner: ANN, holdId: `hb${n}`, claimTtlMs: 60_000 }));
      expect(out.reachedHold).toBe(true);
      const outs = [value(out.first).outcome, value(out.second).outcome].sort();
      expect(outs, `n=${n}`).toEqual(['lost', 'taken']);
    }
    await s.close();
  }, 300_000);

  it('two stand-alone takeovers of one stale ROW, by the REV both read: exactly one; the counter goes on', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    await takeAlone(s, alone('t1'), k);
    await ageWindow(s, O, 'charge', 120_000);
    const j = (await row(s, k))!;
    expect(j.liveByAge).toBe(false);
    const over = { rev: j.rev, takeover: true, attempts: 1 };
    const outs = await Promise.all([
      s.toolCalls.takeWindowAlone({ orgId: O, call: alone('t2'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over }),
      s.toolCalls.takeWindowAlone({ orgId: O, call: alone('t3'), key: k, owner: ANN, holdId: 'h3', claimTtlMs: 60_000, over }),
    ]);
    expect(outs.map((o) => o.outcome).sort()).toEqual(['lost', 'taken']);
    const won = outs.find((o) => o.outcome === 'taken') as Extract<(typeof outs)[number], { outcome: 'taken' }>;
    expect(won.attempt).toBe(2);
    expect(won.prior).toMatchObject({ state: 'running', holderCallId: 'sa-ambient-t1' });
  }));

  it('an ending by its own stamp: succeeded with its lists and ranBy; a stale stamp loses; a lost success over an answer is a late report', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    const st = await takeAlone(s, alone('t1'), k);
    const out = await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, stamp: st, ending: { state: 'succeeded', result: { n: 1 }, argsHash: k.digest } });
    expect(out).toMatchObject({ outcome: 'written', outOfRun: true, counted: false });
    expect(out).not.toHaveProperty('ended');
    expect(await row(s, k)).toMatchObject({ state: 'succeeded', result: { n: 1 }, attempts: 1, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'ambient', toolCallId: 't1' }], ranBy: { runId: 'ambient', toolCallId: 't1' } });
    // The same stamp again: the row is an answer now, so the success is kept beside it as a late report, the same as settled.
    const again = await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, stamp: st, ending: { state: 'succeeded', result: { n: 1 }, argsHash: k.digest } });
    expect(again).toMatchObject({ outcome: 'late', counted: false });
    expect((await s.toolCalls.readWindowLateReports({ orgId: O, key: k }))[0]).toMatchObject({ sameAsSettled: true, outcome: 'succeeded' });
    // A failure under a stamp that is not the holder's writes nothing.
    const k2 = xrun(hash(2));
    const st2 = await takeAlone(s, alone('t2'), k2);
    const lost = await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t2'), key: k2, owner: ANN, stamp: { ...st2, holdId: 'not-mine' }, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: true } });
    expect(lost).toEqual({ outcome: 'lost' });
    expect((await row(s, k2))!.state).toBe('running');
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(0);
  }));

  it('a give-back after a crash puts the prior back verbatim, owner kept; a stale holder\'s give-back writes nothing', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    const first = await takeAlone(s, alone('t1'), k);
    await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, stamp: first, ending: { state: 'failed', error: 'boom', attempts: 1, sideEffect: true } });
    const failed = (await row(s, k))!;
    // A takeover of the failed ROW, then its holder crashes and the give-back runs.
    const got = await s.toolCalls.takeWindowAlone({ orgId: O, call: alone('t2'), key: k, owner: BOB, holdId: 'h2', claimTtlMs: 60_000, over: { rev: failed.rev, takeover: true, attempts: 1 } });
    if (got.outcome !== 'taken') throw new Error(show(got));
    expect((await s.toolCalls.giveBackWindowAlone({ orgId: O, call: alone('t2'), key: k, stamp: { ...got.stamp, holdId: 'stale' }, prior: got.prior })).outcome).toBe('lost');
    expect((await row(s, k))!.holderHoldId).toBe('h2');
    expect(await s.toolCalls.giveBackWindowAlone({ orgId: O, call: alone('t2'), key: k, stamp: got.stamp, prior: got.prior })).toEqual({ outcome: 'given-back', outOfRun: true });
    const back = (await row(s, k))!;
    expect({ ...triple(back), error: back.error, ownerKind: back.ownerKind, subjectId: back.subjectId, ownerOrgId: back.ownerOrgId })
      .toEqual({ ...triple(failed), error: 'boom', ownerKind: 'user', subjectId: 'ann', ownerOrgId: 'acme' });
  }));

  it('`refused()` over a window free before the claim clears the caller\'s own owner only; the ROW is released, not started', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    const st = await takeAlone(s, alone('t1'), k);
    expect(await s.toolCalls.giveBackWindowAlone({ orgId: O, call: alone('t1'), key: k, stamp: st, prior: undefined, refused: { result: 'no', owner: ANN } })).toEqual({ outcome: 'refused', outOfRun: true });
    expect(await row(s, k)).toMatchObject({ state: 'released', notStarted: true, ownerKind: null, subjectId: null, ownerOrgId: null });
    // Someone else's owner stays.
    const k2 = xrun(hash(2));
    const st2 = await takeAlone(s, alone('t2'), k2);
    await s.toolCalls.giveBackWindowAlone({ orgId: O, call: alone('t2'), key: k2, stamp: st2, prior: undefined, refused: { result: 'no', owner: BOB } });
    expect(await row(s, k2)).toMatchObject({ state: 'released', ownerKind: 'user', subjectId: 'ann' });
  }));

  it('a decision: inserted first wins; over THE TRIPLE read; a moved row is not written; a gone row is busy', () => withFreshStore(leg, async (s) => {
    const k = xreq('ambient');
    expect(await s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, seen: null, record: { state: 'suspended', result: { __gnl_suspend: { reason: 'ok?' } } } }))
      .toEqual({ outcome: 'written', state: 'suspended' });
    const sus = (await row(s, k))!;
    expect(sus).toMatchObject({ state: 'suspended', ownerKind: 'user', subjectId: null });
    // A second first-write meets the row: moved, nothing written.
    const again = await s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t2'), key: k, owner: ANN, seen: null, record: { state: 'denied', result: 'no' } });
    expect(again.outcome).toBe('moved');
    // Over the triple it read: written.
    expect((await s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, seen: triple(sus), record: { state: 'denied', result: 'refused' } })).outcome).toBe('written');
    expect((await row(s, k))!).toMatchObject({ state: 'denied', result: 'refused' });
    // A stale triple: moved.
    expect((await s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, seen: triple(sus), record: { state: 'denied', result: 'x' } })).outcome).toBe('moved');
    // The gates read a row that is gone now: busy.
    expect(await s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t3'), key: xreq('ambient', hash(3)), owner: ANN, seen: triple(sus), record: { state: 'denied', result: 'x' } })).toEqual({ outcome: 'busy' });
    await expect(s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, seen: null, record: { state: 'running' } })).rejects.toBeInstanceOf(StoreValueError);
    expect(await countRows(s, 'questions', { org_id: O })).toBe(0);
  }));

  it('a consume appends the call to the lists once; a suspended ROW is said, unwritten; gone is gone', () => withFreshStore(leg, async (s) => {
    const k = xrun();
    const st = await takeAlone(s, alone('t1'), k);
    expect((await s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t2'), key: k })).outcome).toBe('not-an-answer');
    await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, stamp: st, ending: { state: 'succeeded', result: 7, argsHash: k.digest } });
    const c1 = await s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t2'), key: k });
    expect(c1).toMatchObject({ outcome: 'consumed', appended: true, row: { resolvedCallIds: ['t1', 't2'] } });
    const c2 = await s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t2'), key: k });
    expect(c2).toMatchObject({ outcome: 'consumed', appended: false, row: { resolvedCallIds: ['t1', 't2'] } });
    // Two appends at once: both land.
    await Promise.all([s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t3'), key: k }), s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t4'), key: k })]);
    expect([...(await row(s, k))!.resolvedCallIds!].sort()).toEqual(['t1', 't2', 't3', 't4']);
    const ks = xrun(hash(5));
    await s.toolCalls.decideWindowAlone({ orgId: O, call: alone('t5'), key: ks, owner: ANN, seen: null, record: { state: 'suspended', result: {} } });
    expect((await s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t6'), key: ks })).outcome).toBe('suspended');
    expect(await s.toolCalls.consumeWindowAlone({ orgId: O, call: alone('t7'), key: xrun(hash(6)) })).toEqual({ outcome: 'gone' });
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(0);
  }));

  it('the stand-alone call\'s ids are gated', () => withFreshStore(leg, async (s) => {
    await expect(s.toolCalls.takeWindowAlone({ orgId: O, call: { ...alone('t1'), callId: undefined as never }, key: xrun(), owner: ANN, holdId: 'h', claimTtlMs: 60_000 })).rejects.toBeInstanceOf(StoreValueError);
    await expect(s.toolCalls.takeWindowAlone({ orgId: O, call: alone('t1'), key: xrun(), owner: ANN, holdId: 'h', claimTtlMs: 0 })).rejects.toBeInstanceOf(StoreValueError);
  }));

  // THE HELPER'S SIDE ROWS (0.18's journal claims of the same scope: its request `ambient`'s duplicate marker, the caller's id record).
  const DUP: SideKey & { kind: 'dup' } = { kind: 'dup', scopeKind: 'request', scopeId: 'ambient', toolName: 'charge', digest: hash(7) };
  const sideOf = async (s: Store, k: SideKey = DUP) => s.toolCalls.readSide({ orgId: O, ...k });
  const ref = (t: string, k: WindowKey) => ({ runId: 'ambient', toolCallId: t, key: k.scopeKind === 'org' ? `xrun:args-charge-${k.digest}` : `xreq:ambient:args-charge-${k.digest}` });

  it('a side claim under the helper\'s claim of THE ROW: claimed, windowed, its owner the caller; not by a stamp that does not hold THE ROW; no run row', () => withFreshStore(leg, async (s) => {
    const k = xreq('ambient');
    const st = await takeAlone(s, alone('t1'), k);
    expect(await s.toolCalls.claimSideAlone({ orgId: O, key: k, stamp: st, runId: 'ambient', toolCallId: 't1', owner: ANN, side: DUP })).toEqual({ outcome: 'claimed' });
    expect(await sideOf(s)).toMatchObject({ state: 'in_flight', windowedCall: true, holderCallId: st.callId, holderHoldId: st.holdId });
    expect(await countRows(s, 'runs', { org_id: O })).toBe(0);
    // A second claim of the same marker: busy, the row as it stands.
    const k2 = xreq('ambient', hash(8));
    const st2 = await takeAlone(s, alone('t2'), k2);
    const busy = await s.toolCalls.claimSideAlone({ orgId: O, key: k2, stamp: st2, runId: 'ambient', toolCallId: 't2', owner: ANN, side: DUP });
    expect(busy).toMatchObject({ outcome: 'busy', row: { holderCallId: st.callId } });
    // A stamp that does not hold THE ROW claims nothing.
    expect(await s.toolCalls.claimSideAlone({ orgId: O, key: k, stamp: { ...st, holdId: 'not-mine' }, runId: 'ambient', toolCallId: 't1', owner: ANN, side: { ...DUP, digest: hash(9) } })).toEqual({ outcome: 'lost' });
    expect(await sideOf(s, { ...DUP, digest: hash(9) })).toBeUndefined();
  }));

  it('two helper calls claim one marker at once: exactly one claimed', () => withFreshStore(leg, async (s) => {
    const ka = xreq('ambient', hash(1));
    const kb = xreq('ambient', hash(2));
    const a = await takeAlone(s, alone('a'), ka);
    const b = await takeAlone(s, alone('b'), kb);
    const outs = await Promise.all([
      s.toolCalls.claimSideAlone({ orgId: O, key: ka, stamp: a, runId: 'ambient', toolCallId: 'a', owner: ANN, side: DUP }),
      s.toolCalls.claimSideAlone({ orgId: O, key: kb, stamp: b, runId: 'ambient', toolCallId: 'b', owner: ANN, side: DUP }),
    ]);
    expect(outs.map((o) => o.outcome).sort()).toEqual(['busy', 'claimed']);
  }));

  it('THE ONE RULE in the helper\'s ending: its success lands on its marker with THE ROW; a failure gives it back; release gives it back', () => withFreshStore(leg, async (s) => {
    const k = xreq('ambient');
    const st = await takeAlone(s, alone('t1'), k);
    await s.toolCalls.claimSideAlone({ orgId: O, key: k, stamp: st, runId: 'ambient', toolCallId: 't1', owner: ANN, side: DUP });
    const out = await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t1'), key: k, owner: ANN, stamp: st, ending: { state: 'succeeded', result: 1, argsHash: k.digest }, sides: [{ ...DUP, ref: ref('t1', k) }] });
    expect(out).toMatchObject({ outcome: 'written', sides: ['succeeded'] });
    expect(await sideOf(s)).toMatchObject({ state: 'succeeded', windowedCall: true });
    // A failure gives the held marker back (its prior: none → released).
    const D2 = { ...DUP, digest: hash(3) };
    const k2 = xreq('ambient', hash(3));
    const st2 = await takeAlone(s, alone('t2'), k2);
    await s.toolCalls.claimSideAlone({ orgId: O, key: k2, stamp: st2, runId: 'ambient', toolCallId: 't2', owner: ANN, side: D2 });
    await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t2'), key: k2, owner: ANN, stamp: st2, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: true }, held: [D2] });
    expect((await sideOf(s, D2))?.state ?? 'absent').not.toBe('in_flight');
    // releaseSidesAlone: the held marker of a call that did not start, given back by its own holder only.
    const D3 = { ...DUP, digest: hash(4) };
    const k3 = xreq('ambient', hash(4));
    const st3 = await takeAlone(s, alone('t3'), k3);
    await s.toolCalls.claimSideAlone({ orgId: O, key: k3, stamp: st3, runId: 'ambient', toolCallId: 't3', owner: ANN, side: D3 });
    const other = await s.toolCalls.releaseSidesAlone({ orgId: O, runId: 'ambient', stamp: { ...st3, holdId: 'x', callId: 'sa-other' }, sides: [D3] });
    expect(other.sides).toEqual(['not-held']);
    expect((await sideOf(s, D3))!.state).toBe('in_flight');
    const mine = await s.toolCalls.releaseSidesAlone({ orgId: O, runId: 'ambient', stamp: st3, sides: [D3] });
    expect(mine.outcome).toBe('released');
    expect((await sideOf(s, D3))?.state ?? 'absent').not.toBe('in_flight');
  }));

  it('the ladder for the helper (W3–W6′) reads no run, even a run that bears the helper\'s scope name; nothing is mirrored into it', () => withFreshStore(leg, async (s) => {
    // A real run named like the helper's scope (`withIdempotency({ runId })` is the caller's choice).
    await admitRun(s, O, 'ambient');
    const k = xrun();
    await takeAlone(s, alone('t1'), k);
    await ageWindow(s, O, 'charge', 120_000);
    const j = (await row(s, k))!;
    const only = (t: string[]) => expect(t.filter((x) => x !== 'call_claims'), show(t)).toEqual([]);
    const A = { alone: { owner: ANN } };
    only(await tablesLocked(s, 'toolCalls.markWindowDead', () => s.toolCalls.markWindowDead({ orgId: O, runId: 'ambient', key: k, judged: triple(j), ...A })));
    expect((await row(s, k))!.concludedDeadAt).not.toBeNull();
    const j2 = (await row(s, k))!;
    const call = { ...alone('t1'), callAddress: 'ambient:tool:t1', argsHash: k.digest, sideEffect: true, attemptEpoch: 0 } as never;
    only(await tablesLocked(s, 'toolCalls.settleWindowWith', () => s.toolCalls.settleWindowWith({
      orgId: O, call, key: k, owner: ANN, judged: { ...triple(j2), rev: j2.rev }, ...A,
      record: { state: 'succeeded', result: 'recovered', argsHash: k.digest, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'ambient', toolCallId: 't1' }] },
    })));
    expect((await row(s, k))!).toMatchObject({ state: 'succeeded', result: 'recovered' });
    expect(await countRows(s, 'tool_calls', { org_id: O })).toBe(0);
    // A failed ROW marked "did not run".
    const k2 = xrun(hash(2));
    const st = await takeAlone(s, alone('t2'), k2);
    await s.toolCalls.endWindowAlone({ orgId: O, call: alone('t2'), key: k2, owner: ANN, stamp: st, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: true } });
    const f = (await row(s, k2))!;
    only(await tablesLocked(s, 'toolCalls.markWindowNotRun', () => s.toolCalls.markWindowNotRun({ orgId: O, runId: 'ambient', key: k2, judged: triple(f), ...A })));
    expect((await row(s, k2))!.didNotRun).toBe(true);
  }));
});

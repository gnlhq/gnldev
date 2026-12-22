// THE WINDOW'S ROW's writes (plan A4 "A4b"; design §8.1 THE WRITES), on every store: one test per write, each failing
// if its COMPARE (OSF, THE TRIPLE, REV) or its GONE clause were wrong, with the row's state, its record and the call's
// mirror after the write as today's record and mirror for the same run.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import type { Store } from '../../../src/store/port.js';
import type { WindowKey, WindowRow, WindowStamp } from '../../../src/store/tool-calls/window-types.js';
import { ANN, BOB, O, admitRun, ageWindow, countRows, dropRun, eachLeg, hash, runRow, seedArgs, show, took, wcall, xreq, xrun, xthr } from './window-fixture.js';

const row = async (s: Store, k: WindowKey): Promise<WindowRow> => (await s.toolCalls.readWindow({ orgId: O, key: k }))!;
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });
const Q = { kind: 'approve' as const, needs: 'approve' as const, questionId: 'q1', prompt: { title: 'charge?' } };
const sentinel = (t: string) => ({ __gnl_suspend: { toolCallId: t, toolName: 'charge', kind: 'approve', needs: 'approve' } });
const succeed = (s: Store, runId: string, t: string, epoch: number, k: WindowKey, stamp: WindowStamp, result: unknown = { ok: t }) =>
  s.toolCalls.endWindow({ orgId: O, call: wcall(runId, epoch, t), key: k, owner: ANN, stamp, ending: { state: 'succeeded', result, argsHash: k.digest } });

eachLeg('the window\'s row: the writes', (leg, it) => {
  // W8: the take inserts THE ROW, first wins; REV a random start; the pass columns on the call's own row, no mirror.
  it('W8 the take: an INSERT, first wins (N racers one winner); the stamp\'s exact `renewed_at`; the call\'s pass columns but no `ord`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const out = await Promise.all(Array.from({ length: 8 }, (_, n) => s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, `t${n}`), key: k, owner: ANN, holdId: `h${n}`, claimTtlMs: 60_000 })));
    expect(out.filter((o) => o.outcome === 'taken')).toHaveLength(1);
    const won = out.find((o) => o.outcome === 'taken')! as Extract<typeof out[number], { outcome: 'taken' }>;
    const r = await row(s, k);
    expect(r).toMatchObject({ state: 'running', attempts: 1, holderCallId: won.stamp.callId, holderClaimEpoch: 1, holderHoldId: won.stamp.holdId, ownerKind: 'user', subjectId: 'ann', ownerOrgId: 'acme', liveByAge: true, notStarted: false });
    expect(r.rev > 0n && r.rev < (1n << 62n)).toBe(true);
    // THE EXACT TIME: the stored `renewed_at` comes back as the store wrote it.
    expect(r.renewedAt).toEqual(won.stamp.renewedAt);
    const mine = (await s.toolCalls.readWindowCall({ orgId: O, callId: won.stamp.callId }))!;
    expect(mine).toMatchObject({ state: 'running', ord: null, claimEpoch: 1, holdId: won.stamp.holdId, dedupe: 'call', argsHash: k.digest, source: { scopeKind: 'org', scopeId: '', toolName: 'charge' } });
    expect(await runRow(s, O, 'r1')).toMatchObject({ next_ord: 0, tool_calls: 0 });
  }));

  it('W8 over a `released` row: by REV; a stale REV loses; GONE: the row deleted since the read → lost (the loop inserts)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const st = await took(s, wcall('r1', e, 't1'), k);
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, stamp: st, prior: undefined })).toEqual({ outcome: 'given-back', outOfRun: false });
    const rel = await row(s, k);
    expect(rel).toMatchObject({ state: 'released', notStarted: true, holderCallId: null, holderHoldId: null, renewedAt: null, rest: { toolName: 'charge' } });
    const stale = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: rel.rev - 1n, takeover: false } });
    expect(stale.outcome).toBe('lost');
    const ok = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: rel.rev, takeover: false } });
    expect(ok.outcome).toBe('taken');
    expect((await row(s, k)).attempts).toBe(1);
  }));

  it('W10 the takeover: REV of the judged row; `attempts` = attemptsInDoubt + 1; the key and `answers` kept; the prior as its statement read it; an answer is not taken over', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 't1'), k, { idempotencyKey: 'K1' });
    await ageWindow(s, O, 'charge', 120_000);
    const judged = await row(s, k);
    expect(judged.liveByAge).toBe(false);
    const moved = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: BOB, holdId: 'hb', claimTtlMs: 60_000, idempotencyKey: 'K2', over: { rev: judged.rev + 5n, takeover: true, attempts: 1 } });
    expect(moved.outcome).toBe('lost');
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: BOB, holdId: 'hb', claimTtlMs: 60_000, idempotencyKey: 'K2', over: { rev: judged.rev, takeover: true, attempts: 1 } });
    if (b.outcome !== 'taken') throw new Error(show(b));
    expect(b.stamp).toMatchObject({ attempts: 2, idempotencyKey: 'K1' });
    expect(b.prior).toMatchObject({ state: 'running', holderHoldId: a.holdId, renewedAt: judged.renewedAt });
    // No Owner on a takeover: the cross-run owner stays the first writer's.
    expect(await row(s, k)).toMatchObject({ state: 'running', holderCallId: `c-r1-t2`, holderHoldId: 'hb', attempts: 2, subjectId: 'ann' });
    // A's success over B's live hold: a late report (W21), nothing written on THE ROW.
    expect(await succeed(s, 'r1', 't1', e, k, a)).toMatchObject({ outcome: 'late' });
    expect((await row(s, k)).state).toBe('running');
    await succeed(s, 'r1', 't2', e, k, b.stamp);
    const done = await row(s, k);
    const again = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't3'), key: k, owner: ANN, holdId: 'h3', claimTtlMs: 60_000, over: { rev: done.rev, takeover: true, attempts: 2 } });
    expect(again.outcome).toBe('lost');
  }));

  it('W11 the renewal: by OSF only; over the engine\'s dead mark it lands and clears it; another stamp loses and leaves the mark; GONE: lost', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xthr('th1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    const r0 = await row(s, k);
    expect(await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(r0) })).toEqual({ outcome: 'written' });
    expect((await row(s, k)).concludedDeadAt).not.toBeNull();
    // 0.18 a-renewal-with-another-stamp-leaves-the-engines-mark: a renewal with another stamp misses, the mark stays.
    expect(await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: { ...a, holdId: 'other' } })).toEqual({ outcome: 'lost' });
    expect((await row(s, k)).concludedDeadAt).not.toBeNull();
    const n = await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: a });
    if (n.outcome !== 'renewed') throw new Error(show(n));
    const r1 = await row(s, k);
    expect(r1.concludedDeadAt).toBeNull();
    expect(r1.renewedAt).toEqual(n.stamp.renewedAt);
    // The old stamp no longer fences: OSF binds the exact time its last write returned.
    expect(await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: a })).toEqual({ outcome: 'lost' });
    expect((await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: n.stamp })).outcome).toBe('renewed');
    // A person's "it did not run" (declared_not_done) makes the holder lose (OSF tests it NULL).
    const listed = await row(s, k);
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(listed), reread: listed.rev, answer: { kind: 'not-run', listedRow: listed, declared: { by: 'pat', at: 1 } } })).toEqual({ outcome: 'written', woke: true });
    expect(await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: (await row(s, k)).renewedAt ? { ...n.stamp } : n.stamp })).toEqual({ outcome: 'lost' });
  }));

  it('W17 the success by OSF: the record whole, the mirror stamped with `ord`, the seat; a lost OSF writes nothing; GONE (the row deleted): nothing, no report', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k, { idempotencyKey: 'K' });
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: { ...a, attempts: 9 }, ending: { state: 'succeeded', result: 1, argsHash: k.digest } }))
      .toMatchObject({ outcome: 'late' });
    expect((await row(s, k)).state).toBe('running');
    expect(await succeed(s, 'r1', 't1', e, k, a, { paid: 5 })).toMatchObject({ outcome: 'written', outOfRun: false });
    const r = await row(s, k);
    expect(r).toMatchObject({ state: 'succeeded', result: { paid: 5 }, argsHash: k.digest, attempts: 1, ranBy: { runId: 'r1', toolCallId: 't1' }, resolvedCallIds: ['t1'], idempotencyKey: 'K', holderCallId: 'c-r1-t1', holderHoldId: null, renewedAt: null });
    const m = (await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t1' }))!;
    expect(m).toMatchObject({ state: 'succeeded', result: { paid: 5 }, attempt: 1, ord: 1, ranBy: { runId: 'r1', toolCallId: 't1' }, resolvedCallIds: ['t1'], idempotencyKey: 'K', argsHash: k.digest, dedupe: 'call' });
    expect(await runRow(s, O, 'r1')).toMatchObject({ next_ord: 1, tool_calls: 1 });
    // GONE: a body still running when its row was deleted: nothing is written, no late report.
    const k2 = xreq('r1', hash(8));
    const b = await took(s, wcall('r1', e, 't2'), k2);
    await s.toolCalls.endWindowPass({ orgId: O, ended: [] });
    await deleteRow(s, k2);
    expect(await succeed(s, 'r1', 't2', e, k2, b)).toEqual({ outcome: 'lost' });
    expect(await s.toolCalls.readWindowLateReports({ orgId: O, key: k2 })).toEqual([]);
  }));

  it('W18 a lost attempt\'s success over a row neither answered nor live: written by REV, `overruled_answer` kept; over a live hold or an answer: W21, `call_id` and the person columns NULL', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 't1'), k);
    await ageWindow(s, O, 'charge', 120_000);
    const j = await row(s, k);
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: ANN, holdId: 'hb', claimTtlMs: 60_000, over: { rev: j.rev, takeover: true, attempts: 1 } });
    if (b.outcome !== 'taken') throw new Error(show(b));
    // B's hold aged too (its process died): A's late success is written over it by REV (W18).
    await ageWindow(s, O, 'charge', 120_000);
    expect(await succeed(s, 'r1', 't1', e, k, a, 'A')).toMatchObject({ outcome: 'written-over' });
    expect(await row(s, k)).toMatchObject({ state: 'succeeded', result: 'A', ranBy: { runId: 'r1', toolCallId: 't1' } });
    // B's success now meets an answer: a late report keyed by THE ROW, `same_as_settled` false.
    expect(await succeed(s, 'r1', 't2', e, k, b.stamp, 'B')).toMatchObject({ outcome: 'late' });
    const late = await s.toolCalls.readWindowLateReports({ orgId: O, key: k });
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ outcome: 'succeeded', result: 'B', sameAsSettled: false, attempt: 2, callId: null, runId: null, subjectId: null, writerSubjectId: null });
    // A windowed call's late FAILURE writes no report.
    const k2 = xrun(hash(9));
    const c = await took(s, wcall('r1', e, 't3'), k2);
    await ageWindow(s, O, 'charge', 120_000);
    const j2 = await row(s, k2);
    const d = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't4'), key: k2, owner: ANN, holdId: 'hd', claimTtlMs: 60_000, over: { rev: j2.rev, takeover: true, attempts: 1 } });
    expect(d.outcome).toBe('taken');
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't3'), key: k2, owner: ANN, stamp: c, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: true } })).toEqual({ outcome: 'lost' });
    expect(await s.toolCalls.readWindowLateReports({ orgId: O, key: k2 })).toEqual([]);
  }));

  it('W19 the failure by OSF: `attempts` as the gate read them + 1, the executor pair, `side_effect`; the mirror `failed`; W6 `did_not_run` by THE TRIPLE; W5 by THE TRIPLE', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'failed', error: { message: 'boom' }, attempts: 1, sideEffect: true } }))
      .toMatchObject({ outcome: 'written', counted: true });
    const f = await row(s, k);
    expect(f).toMatchObject({ state: 'failed', error: { message: 'boom' }, attempts: 1, sideEffect: true, ranBy: { runId: 'r1', toolCallId: 't1' }, holderCallId: 'c-r1-t1' });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t1' })).toMatchObject({ state: 'failed', error: { message: 'boom' }, attempt: 1, ord: 1 });
    // W6: a triple that moved misses; the right one lands once (`did_not_run IS NOT TRUE`).
    expect(await s.toolCalls.markWindowNotRun({ orgId: O, runId: 'r1', key: k, judged: { ...triple(f), attempts: 2 } })).toMatchObject({ outcome: 'moved' });
    expect(await s.toolCalls.markWindowNotRun({ orgId: O, runId: 'r1', key: k, judged: triple(f) })).toEqual({ outcome: 'written' });
    expect(await s.toolCalls.markWindowNotRun({ orgId: O, runId: 'r1', key: k, judged: triple(f) })).toMatchObject({ outcome: 'moved' });
    expect((await row(s, k)).didNotRun).toBe(true);
    // W5 only over `running`; GONE answers 'gone'.
    expect(await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(f) })).toMatchObject({ outcome: 'moved' });
    expect(await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: xreq('r1', hash(3)), judged: triple(f) })).toEqual({ outcome: 'gone' });
  }));

  it('W14 the give-back by OSF: the prior VERBATIM (its exact times, its holder) or the released form; over the engine\'s dead mark it lands (CGB1); a lost one writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 't1'), k);
    await ageWindow(s, O, 'charge', 120_000);
    const j = await row(s, k);
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: ANN, holdId: 'hb', claimTtlMs: 60_000, over: { rev: j.rev, takeover: true, attempts: 1 } });
    if (b.outcome !== 'taken') throw new Error(show(b));
    const r = await row(s, k);
    await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(r) });
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, stamp: b.stamp, prior: b.prior })).toEqual({ outcome: 'given-back', outOfRun: false });
    const back = await row(s, k);
    expect(back).toMatchObject({ state: 'running', holderCallId: 'c-r1-t1', holderHoldId: a.holdId, attempts: 1, renewedAt: j.renewedAt, concludedDeadAt: null });
    // A's stamp matches again (WHY A RESTORED STAMP MATCHES): A renews.
    // (the fixture aged the stored stamp: A's own bind is that value, as a real clock leaves it unchanged)
    expect((await s.toolCalls.renewWindow({ orgId: O, runId: 'r1', key: k, stamp: { ...a, renewedAt: j.renewedAt! } })).outcome).toBe('renewed');
    // B's give-back again: lost (its stamp is gone), nothing written.
    const before = await row(s, k);
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k, stamp: b.stamp, prior: b.prior })).toEqual({ outcome: 'lost' });
    expect((await row(s, k)).rev).toBe(before.rev);
  }));

  it('W15 `refused()`: owner cleared only when it is C\'s and the prior was absent, in ONE transaction with the give-back (a lost give-back keeps the owner, CHANGELOG B47); C\'s row `refused`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const a = await took(s, wcall('r1', e, 't1'), k);
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, stamp: { ...a, attempts: 7 }, prior: undefined, refused: { result: { refused: true }, owner: ANN } })).toEqual({ outcome: 'lost' });
    expect(await row(s, k)).toMatchObject({ state: 'running', ownerKind: 'user', subjectId: 'ann', ownerOrgId: 'acme' });
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, stamp: a, prior: undefined, refused: { result: { refused: true }, owner: BOB } })).toMatchObject({ outcome: 'refused' });
    // BOB is not the owner: the owner stays (today's whole-value compare).
    expect(await row(s, k)).toMatchObject({ state: 'released', ownerKind: 'user', subjectId: 'ann' });
    const k2 = xrun(hash(9));
    const c = await took(s, wcall('r1', e, 't2'), k2);
    expect(await s.toolCalls.giveBackWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, stamp: c, prior: undefined, refused: { result: { refused: true }, owner: ANN } })).toMatchObject({ outcome: 'refused' });
    expect(await row(s, k2)).toMatchObject({ state: 'released', notStarted: true, ownerKind: null, subjectId: null, ownerOrgId: null });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t2' })).toMatchObject({ state: 'refused', result: { refused: true }, resolvedCallIds: ['t2'], source: { scopeKind: 'org' } });
  }));

  it('W12 a gate-8 question by OSF: THE ROW `suspended` with its sentinel, the mirror `suspended`, its question, `suspended_count` + 1; W13 a declined repeat `denied`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    const out = await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'suspended', result: sentinel('t1'), suspendKind: 'duplicate', suspendCallId: 't1', question: Q } });
    expect(out).toMatchObject({ outcome: 'written', questionNo: 1 });
    expect(await row(s, k)).toMatchObject({ state: 'suspended', suspendKind: 'duplicate', suspendCallId: 't1', holderCallId: 'c-r1-t1', holderHoldId: null, renewedAt: null });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t1' })).toMatchObject({ state: 'suspended', result: sentinel('t1'), ord: 1 });
    expect(await runRow(s, O, 'r1')).toMatchObject({ suspended_count: 1 });
    expect(await s.toolCalls.readQuestions({ orgId: O, runId: 'r1', callAddress: 'r1:tool:t1' })).toHaveLength(1);
    const k2 = xreq('r1', hash(8));
    const b = await took(s, wcall('r1', e, 't2'), k2);
    expect(await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, stamp: b, ending: { state: 'denied', result: { __denied: true, reason: 'A human already refused repeating' } } }))
      .toMatchObject({ outcome: 'written' });
    expect(await row(s, k2)).toMatchObject({ state: 'denied', resolvedCallIds: ['t2'], resolvedBy: [{ runId: 'r1', toolCallId: 't2' }] });
  }));

  it('W2 a decision: an INSERT over no row; THE TRIPLE over the gates\' read; cell C on a moved row; GONE (read a row, none now) → busy; the question and `suspended_count`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    const ask = await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, seen: null, record: { state: 'suspended', result: sentinel('t1'), suspendKind: 'approve', suspendCallId: 't1' }, question: Q });
    expect(ask).toMatchObject({ outcome: 'written', ord: 1, questionNo: 1, state: 'suspended' });
    const sus = await row(s, k);
    expect(sus).toMatchObject({ state: 'suspended', holderCallId: null, ownerKind: 'user', subjectId: 'ann' });
    expect(await runRow(s, O, 'r1')).toMatchObject({ suspended_count: 1, next_ord: 1 });
    // A stale triple: cell C, nothing written.
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, seen: { ...triple(sus), state: 'running' }, record: { state: 'denied', result: 'no' } })).toMatchObject({ outcome: 'moved' });
    // W2a: the "no" over the suspended row: `denied`, the mirror, its question closed, `suspended_count − 1`.
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, seen: triple(sus), record: { state: 'denied', result: { __denied: true, reason: 'A human REFUSED this call' }, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'r1', toolCallId: 't1' }] }, declined: { digest: k.digest } }))
      .toMatchObject({ outcome: 'written', ord: 1, state: 'denied' });
    expect(await row(s, k)).toMatchObject({ state: 'denied', suspendKind: null, resolvedCallIds: ['t1'] });
    expect(await runRow(s, O, 'r1')).toMatchObject({ suspended_count: 0 });
    expect((await s.toolCalls.readQuestions({ orgId: O, runId: 'r1', callAddress: 'r1:tool:t1' }))[0]).toMatchObject({ status: 'closed' });
    expect(await s.toolCalls.readMark({ orgId: O, kind: 'declined', scopeId: 'r1', toolName: 'charge', digest: k.digest })).toMatchObject({ toolCallId: 't1' });
    // GONE: the gates read a row that is gone now: busy, nothing written.
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't9'), key: xrun(hash(3)), owner: ANN, seen: triple(sus), record: { state: 'denied', result: 'x' } })).toEqual({ outcome: 'busy' });
    expect(await countRows(s, 'call_claims', { org_id: O, scope_kind: 'org' })).toBe(1);
  }));

  it('W2 over a standing "no" (`call_denials`) becomes `denied`, nobody asked; N3: a run that is gone writes nothing (T-DEC, T-CON, T-TAKE)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: { callAddress: 'r1:tool:t1', toolCallId: 't1' }, decision: false, answeredBy: 'pat', answeredAs: 'approve' });
    const k = xreq('r1');
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't1'), key: k, owner: ANN, seen: null, record: { state: 'suspended', result: sentinel('t1') }, question: Q, standingNo: { state: 'denied', result: { __denied: true, reason: 'no' } } }))
      .toMatchObject({ outcome: 'written', state: 'denied' });
    expect((await row(s, k)).state).toBe('denied');
    expect(await runRow(s, O, 'r1')).toMatchObject({ suspended_count: 0 });
    await dropRun(s, O, 'r1');
    const k2 = xreq('r1', hash(8));
    expect(await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, seen: null, record: { state: 'denied', result: 'x' } })).toEqual({ outcome: 'no-run' });
    expect(await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k2, owner: ANN, holdId: 'h', claimTtlMs: 1000 })).toEqual({ outcome: 'no-run' });
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k })).toEqual({ outcome: 'no-run' });
    expect(await s.toolCalls.readWindow({ orgId: O, key: k2 })).toBeUndefined();
  }));

  it('W7 the consume: the append under THE ROW\'s lock by REV, once per call; the mirror THE ROW after the append, whole; GONE: no append', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    await succeed(s, 'r1', 't1', e, k, a, 'paid');
    const c2 = await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k });
    expect(c2).toMatchObject({ outcome: 'consumed', ord: 2, appended: true });
    expect(await row(s, k)).toMatchObject({ resolvedCallIds: ['t1', 't2'], resolvedBy: [{ runId: 'r1', toolCallId: 't1' }, { runId: 'r1', toolCallId: 't2' }] });
    // C1's mirror keeps `[C1]` (no other mirror is rewritten); C2's is THE ROW after its append.
    expect((await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t1' }))!.resolvedCallIds).toEqual(['t1']);
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t2' })).toMatchObject({ state: 'succeeded', result: 'paid', resolvedCallIds: ['t1', 't2'], ord: 2, ranBy: { runId: 'r1', toolCallId: 't1' } });
    const rev = (await row(s, k)).rev;
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k })).toMatchObject({ outcome: 'consumed', ord: 2, appended: false });
    expect((await row(s, k)).rev).toBe(rev);
    expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('r1', e, 't3'), key: xreq('r1', hash(5)) })).toEqual({ outcome: 'gone' });
  }));

  it('W3 the side records due: by REV of the locked read, only over `succeeded` with the flag; W4 settleWith by THE TRIPLE and REV; GONE', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xreq('r1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    await ageWindow(s, O, 'charge', 120_000);
    const judged = await row(s, k);
    const rec = { state: 'succeeded' as const, result: 'late', argsHash: k.digest, attempts: 1, ranBy: { runId: 'r1', toolCallId: 't2' }, resolvedCallIds: ['t2'], resolvedBy: [{ runId: 'r1', toolCallId: 't2' }], sideRecordsDue: true };
    expect(await s.toolCalls.settleWindowWith({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: ANN, judged: { ...triple(judged), rev: judged.rev + 1n }, record: rec })).toMatchObject({ outcome: 'moved' });
    expect(await s.toolCalls.settleWindowWith({ orgId: O, call: wcall('r1', e, 't2'), key: k, owner: ANN, judged: { ...triple(judged), rev: judged.rev }, record: rec })).toMatchObject({ outcome: 'written', ord: 1 });
    expect(await row(s, k)).toMatchObject({ state: 'succeeded', result: 'late', holderCallId: 'c-r1-t1', sideRecordsDue: true });
    expect(await s.toolCalls.settleWindowDue({ orgId: O, runId: 'r1', key: k, settler: 't2' })).toEqual({ outcome: 'written' });
    expect((await row(s, k)).sideRecordsDue).toBeNull();
    expect(await s.toolCalls.settleWindowDue({ orgId: O, runId: 'r1', key: k, settler: 't2' })).toMatchObject({ outcome: 'moved' });
    expect(await s.toolCalls.settleWindowDue({ orgId: O, runId: 'r1', key: xreq('r1', hash(4)), settler: 't2' })).toEqual({ outcome: 'gone' });
    // The holder's success after that: OSF misses on the answer: a late report.
    expect(await succeed(s, 'r1', 't1', e, k, a, 'late')).toMatchObject({ outcome: 'late' });
    expect((await s.toolCalls.readWindowLateReports({ orgId: O, key: k }))[0]).toMatchObject({ sameAsSettled: true });
  }));

  it('W24 / W26 `gnl pending`: THE TRIPLE = listed AND REV = the re-read; W26 writes THE ROW as listed plus the answer (the key and `answers` from the re-read); GONE: moved', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xthr('th1');
    await took(s, wcall('r1', e, 't1'), k, { idempotencyKey: 'K' });
    await ageWindow(s, O, 'charge', 120_000);
    const listed = await row(s, k);
    // W5 between the listing and the answer keeps THE TRIPLE: the answer writes the LISTED value (the mark dropped), as today.
    await s.toolCalls.markWindowDead({ orgId: O, runId: 'r1', key: k, judged: triple(listed) });
    const reread = await row(s, k);
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(listed), reread: listed.rev, answer: { kind: 'not-run', listedRow: listed, declared: { by: 'pat' } } })).toEqual({ outcome: 'moved' });
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(listed), reread: reread.rev, answer: { kind: 'not-run', listedRow: listed, declared: { by: 'pat' } } })).toEqual({ outcome: 'written', woke: true });
    expect(await row(s, k)).toMatchObject({ state: 'running', declaredNotDone: { by: 'pat' }, declaredNotDoneAttempts: 1, concludedDeadAt: null, idempotencyKey: 'K', renewedAt: listed.renewedAt });
    const r2 = await row(s, k);
    const happened = { state: 'succeeded' as const, result: { declaredDone: true, by: 'pat' }, attempts: 1, resolvedCallIds: ['t1'], resolvedBy: [{ runId: 'r1', toolCallId: 't1' }], declaredBy: 'pat', declaredAt: 'now' as const };
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: k, runId: 'r1', listed: triple(r2), reread: r2.rev, answer: { kind: 'happened', record: happened, settler: 't1' } })).toEqual({ outcome: 'written', woke: true });
    expect(await row(s, k)).toMatchObject({ state: 'succeeded', declaredBy: 'pat', ranBy: null, idempotencyKey: 'K', holderCallId: 'c-r1-t1' });
    expect(await s.toolCalls.answerWindowPending({ orgId: O, key: xthr('th2'), runId: 'r1', listed: triple(r2), reread: r2.rev, answer: { kind: 'happened', record: happened, settler: 't1' } })).toEqual({ outcome: 'moved' });
  }));

  it('W27 releaseFailedClaim: REV of the locked read, only over `failed`; absent: the key looked for and the siblings of exactly that tool name, a digest not stored printed so (CHANGELOG B51, B53)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    for (const [tool, d] of [['charge', hash(1)], ['charge', hash(2)], ['charge-v2', hash(3)]] as const) await took(s, wcall('r1', e, `t-${tool}-${d}`, { toolName: tool }), xrun(d, tool));
    const a = await took(s, wcall('r1', e, 'tf'), xrun(hash(4)));
    await s.toolCalls.endWindow({ orgId: O, call: wcall('r1', e, 'tf'), key: xrun(hash(4)), owner: ANN, stamp: a, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: false } });
    const absent = await s.toolCalls.releaseFailedWindow({ orgId: O, scopeKind: 'org', scopeId: '', toolName: 'charge', digest: hash(9), releasedAt: 1000 });
    expect(absent).toMatchObject({ outcome: 'absent', lookedFor: `xrun:args-charge-${hash(9)}`, more: false });
    if (absent.outcome !== 'absent') throw new Error(show(absent));
    expect([...absent.siblings].sort()).toEqual(['xrun:args-charge-(digest not stored, failed)', 'xrun:args-charge-(digest not stored, running)', 'xrun:args-charge-(digest not stored, running)']);
    expect(await s.toolCalls.releaseFailedWindow({ orgId: O, scopeKind: 'org', scopeId: '', toolName: 'charge', digest: hash(1), releasedAt: 1000 })).toEqual({ outcome: 'not-failed', state: 'running' });
    expect(await s.toolCalls.releaseFailedWindow({ orgId: O, scopeKind: 'org', scopeId: '', toolName: 'charge', digest: hash(4), releasedAt: 1000 })).toEqual({ outcome: 'released' });
    expect(await row(s, xrun(hash(4)))).toMatchObject({ state: 'released', notStarted: false, rest: { previous: 'failed', releasedAt: 1000, toolName: 'charge' }, error: null, holderCallId: 'c-r1-tf', ownerKind: 'user' });
  }));

  it('W1 the adoption: the legacy `\'args\'` row copied as the request ROW, column by column; first wins; none → nothing', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect(await s.toolCalls.adoptLegacyWindow({ orgId: O, runId: 'r1', key: xreq('r1') })).toBe('none');
    await seedArgs(s, O, 'r1', hash(7), 'succeeded', { result: { paid: 1 }, attempt: 2, delegation: true });
    await seedArgs(s, O, 'r1', hash(8), 'given_back');
    expect(await s.toolCalls.adoptLegacyWindow({ orgId: O, runId: 'r1', key: xreq('r1') })).toBe('adopted');
    expect(await s.toolCalls.adoptLegacyWindow({ orgId: O, runId: 'r1', key: xreq('r1') })).toBe('present');
    expect(await row(s, xreq('r1'))).toMatchObject({ state: 'succeeded', result: { paid: 1 }, attempts: 2, argsHash: hash(7), holderCallId: null, ownerKind: 'user', subjectId: null, rest: { delegation: true } });
    expect(await s.toolCalls.adoptLegacyWindow({ orgId: O, runId: 'r1', key: xreq('r1', hash(8)) })).toBe('adopted');
    expect(await row(s, xreq('r1', hash(8)))).toMatchObject({ state: 'released', notStarted: true, argsHash: null, rest: { toolName: 'charge' } });
  }));

  it('the pointer and the park: A POINTER ROW and A PARK ROW column by column; the pointer over a park row sets the tool\'s own two columns; nothing on THE ROW', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    expect(await s.toolCalls.parkOnWindow({ orgId: O, runId: 'r1', toolCallId: 't1', callId: 'c-r1-t1', key: k })).toEqual({ outcome: 'parked', row: undefined });
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t1' })).toMatchObject({ state: 'running', ord: null, windowPointed: false, sideEffect: false, delegation: false, argsHash: k.digest, source: { scopeKind: 'org', toolName: 'charge', digest: k.digest } });
    expect(await s.toolCalls.pointWindow({ orgId: O, call: wcall('r1', e, 't1', { delegation: true }), key: k })).toBe('pointed');
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t1' })).toMatchObject({ windowPointed: true, sideEffect: true, delegation: true, ord: null });
    expect(await s.toolCalls.pointWindow({ orgId: O, call: wcall('r1', e, 't2'), key: k })).toBe('pointed');
    expect(await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-r1-t2' })).toMatchObject({ windowPointed: true, state: 'running', ord: null, claimEpoch: 0, seatState: 'none' });
    expect(await countRows(s, 'call_claims', { org_id: O })).toBe(0);
    expect(await runRow(s, O, 'r1')).toMatchObject({ next_ord: 0 });
  }));

  it('T-OUT and THE PASS\'S END: a holder whose run is gone writes THE ROW by OSF with nothing of its run (N1); the ENDED SET deleted once at the pass\'s end when FENCED, left when not; a nested run fenced through its lineage', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'root');
    const e2 = await admitRun(s, O, 'child', { requestRootId: 'root' } as never);
    const k1 = xreq('root', hash(1));
    const k2 = xreq('root', hash(2));
    const a = await took(s, wcall('child', e2, 't1', { requestRootId: 'root' }), k1);
    const b = await took(s, wcall('child', e2, 't2', { requestRootId: 'root' }), k2);
    await dropRun(s, O, 'child');
    const out = await s.toolCalls.endWindow({ orgId: O, call: wcall('child', e2, 't1', { requestRootId: 'root' }), key: k1, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 1, argsHash: k1.digest } });
    expect(out).toMatchObject({ outcome: 'written', outOfRun: true, ended: k1 });
    expect((await row(s, k1)).state).toBe('succeeded');
    // N1: nothing of the run's own rows (its mirror keeps its pass columns only, no `ord`).
    expect((await s.toolCalls.readWindowCall({ orgId: O, callId: 'c-child-t1' }))!.ord).toBeNull();
    // UNFENCED (no tombstone): the pass's end deletes nothing.
    expect(await s.toolCalls.endWindowPass({ orgId: O, ended: [{ key: k1, runId: 'child' }] })).toEqual({ deleted: 0, fenced: 0 });
    // FENCED through its lineage (the parent's `erased` tombstone): deleted once, with its late reports.
    const out2 = await s.toolCalls.endWindow({ orgId: O, call: wcall('child', e2, 't2', { requestRootId: 'root' }), key: k2, owner: ANN, stamp: b, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: true } });
    expect(out2).toMatchObject({ outcome: 'written', ended: k2 });
    await s.owners.writeTombstone({ orgId: O, runId: 'root', kind: 'erased' });
    expect(await s.toolCalls.endWindowPass({ orgId: O, ended: [{ key: k1, runId: 'child', lineage: ['root'] }, { key: k2, runId: 'child', lineage: ['root'] }] })).toEqual({ deleted: 2, fenced: 2 });
    expect(await s.toolCalls.readWindow({ orgId: O, key: k1 })).toBeUndefined();
    expect(await s.toolCalls.endWindowPass({ orgId: O, ended: [{ key: k1, runId: 'child', lineage: ['root'] }] })).toEqual({ deleted: 0, fenced: 1 });
    void e;
  }));
});

/** A ROW deleted by a removal (the removal's writer is A6's; the pass's end's statement stands in for it here). */
async function deleteRow(s: Store, k: WindowKey): Promise<void> {
  await s.owners.writeTombstone({ orgId: O, runId: `gone-${k.digest}`, kind: 'erased' });
  await s.toolCalls.endWindowPass({ orgId: O, ended: [{ key: k, runId: `gone-${k.digest}` }] });
}

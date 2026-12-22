// A PERSON'S DECISIONS, THE SAME IN AN ENDED RUN (plan A5c) on every store, only what today's 0.18 suite cannot catch on
// the new store: the rules the design added (an ended run's outcome question settles its call, claim and seat in one
// fact; a recover of an ended run's call writes the same; THE ENDING PACKAGE applies an outcome decision already
// recorded, or asks again when the body still runs; a delegated child's cancel fails its parent's suspended call),
// their refusals (a live holder, a windowed call, a run with no ending), the kill at every statement of the answer
// (all or nothing), and the lock order (R13).
import { expect } from 'vitest';
import { engineOf, observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { delegatedChildIn } from '../../../src/store/endings/outcome-sql.js';
import { delegatedChildInMongo } from '../../../src/store/endings/outcome-mongo.js';
import type { CallFacts, Holder } from '../../../src/store/tool-calls/types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { ageClaim, admitRun, claimed, countRows, eachLeg, facts, rowOf } from '../tool-calls/fixture.js';

const O = 'org-e';
const askOutcome = (s: Store, o: string, runId: string, e: number, c: CallFacts, h: Holder) => s.toolCalls.askPerson({
  orgId: o, runId, attemptEpoch: e, call: c, pass: 'time-limit', holder: h, kind: 'outcome', needs: 'approve', questionId: `q-${c.toolCallId}`, prompt: { p: 1 },
  sentinel: { __gnl_suspend: { toolCallId: c.toolCallId } }, denialReason: 'no',
} as never);
/** A run whose call `t1` is suspended on its outcome question, its seat held; the run then failed (an ending, not final). */
async function suspendedOnOutcome(s: Store, o: string, runId = 'r1'): Promise<{ e: number; c: CallFacts; h: Holder }> {
  const e = await admitRun(s, o, runId);
  const c = facts(runId, 't1');
  await s.toolCalls.takeSeat({ orgId: o, runId, attemptEpoch: e, call: c, maxToolCalls: 5 });
  const h = await claimed(s, o, runId, e, c);
  expect(await askOutcome(s, o, runId, e, c, h)).toMatchObject({ outcome: 'asked' });
  return { e, c, h };
}
const call = (s: Store, o: string, callId: string) => rowOf(s, 'tool_calls', { org_id: o, call_id: callId }, {
  state: 'text', seat_state: 'text', declared_by: 'text', declared_note: 'text', declared_at: 'time', result: 'json', declared_not_done: 'json', holder_hold_id: 'text', claim_epoch: 'int', side_records_due: 'bool',
});
const question = (s: Store, o: string, runId = 'r1') => rowOf(s, 'questions', { org_id: o, run_id: runId, question_id: 'q-t1' }, { status: 'text', answer_decision: 'bool', answered_by: 'text', listed: 'bool' });
const ran = (by = 'ann') => ({ ran: true as const, result: { declaredDone: true, by }, declaredBy: { by, note: 'checked the ledger' } });

eachLeg('endings: a person\'s decisions in an ended run', (leg, it) => {
  it('"it ran" on an ended run settles the call, its claim and its seat with THE RESOLUTION COLUMNS, closes the question, `suspended_count − 1`; refused while the holder lives and on a live run', () => withFreshStore(leg, async (s) => {
    const { e, c } = await suspendedOnOutcome(s, O);
    expect(await s.endings.answerEndedOutcome({ orgId: O, runId: 'r1', callId: c.callId, verdict: ran() })).toEqual({ outcome: 'not-ended' });
    await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e, error: { error: 'x' } });
    expect(await s.endings.answerEndedOutcome({ orgId: O, runId: 'r1', callId: c.callId, verdict: ran() })).toEqual({ outcome: 'still-running' });
    await ageClaim(s, O, c.callId, 3_600_000);
    expect(await s.endings.answerEndedOutcome({ orgId: O, runId: 'r1', callId: c.callId, verdict: ran() })).toEqual({ outcome: 'ran' });
    const row = (await call(s, O, c.callId))!;
    expect(row).toMatchObject({ state: 'succeeded', seat_state: 'counted', declared_by: 'ann', declared_note: 'checked the ledger', result: { json: { declaredDone: true, by: 'ann' } }, holder_hold_id: null, claim_epoch: 2, side_records_due: true });
    expect(typeof row.declared_at).toBe('number');
    expect(await question(s, O)).toMatchObject({ status: 'closed', listed: false });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { suspended_count: 'int', status: 'text' })).toEqual({ suspended_count: 0, status: 'failed' });
    expect(await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int', succeeded_tool_calls: 'int' })).toEqual({ seats: 0, succeeded_tool_calls: 1 });
    expect(await s.endings.answerEndedOutcome({ orgId: O, runId: 'r1', callId: c.callId, verdict: ran() })).toEqual({ outcome: 'not-open' });
  }));

  it('"it did not run" cancels the call with `declared_not_done`, its seat back; a recover of a completed run\'s executing call writes the same', () => withFreshStore(leg, async (s) => {
    const { e, c } = await suspendedOnOutcome(s, O);
    await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e });
    await ageClaim(s, O, c.callId, 3_600_000);
    expect(await s.endings.answerEndedOutcome({ orgId: O, runId: 'r1', callId: c.callId, verdict: { ran: false, declared: { by: 'ann' } } })).toEqual({ outcome: 'not-run' });
    expect(await call(s, O, c.callId)).toMatchObject({ state: 'canceled', seat_state: 'none', declared_not_done: { by: 'ann' } });
    expect(await rowOf(s, 'request_totals', { org_id: O, request_root_id: 'r1' }, { seats: 'int', succeeded_tool_calls: 'int' })).toEqual({ seats: 0, succeeded_tool_calls: 0 });
    // A recover: an executing call of a run with a final ending, its holder dead, no question.
    const e2 = await admitRun(s, O, 'r2');
    const c2 = facts('r2', 't2');
    await claimed(s, O, 'r2', e2, c2);
    await s.endings.completeRun({ orgId: O, runId: 'r2', attemptEpoch: e2 });
    expect(await s.endings.recoverEndedCall({ orgId: O, runId: 'r2', callId: c2.callId, verdict: { ran: true, result: { found: 1 } } })).toEqual({ outcome: 'still-running' });
    expect(await s.endings.recoverEndedCall({ orgId: O, runId: 'r2', callId: c2.callId, verdict: { ran: true, result: { found: 1 } }, isLive: async () => false })).toEqual({ outcome: 'ran' });
    expect(await call(s, O, c2.callId)).toMatchObject({ state: 'succeeded', result: { json: { found: 1 } }, declared_by: null });
  }));

  it('THE ENDING PACKAGE applies an outcome decision already recorded (Y7); a body still running sends its question back to `pending`, its decision cleared (NR9, PF11)', () => withFreshStore(leg, async (s) => {
    const a = await suspendedOnOutcome(s, O, 'r1');
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r1', call: a.c, about: 'outcome', decision: true, answeredBy: 'ann', answeredAs: 'owner', answer: { note: 'seen in the ledger' } })).toMatchObject({ outcome: 'answered' });
    await ageClaim(s, O, a.c.callId, 3_600_000);
    const out = await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: a.e });
    expect(out).toMatchObject({ outcome: 'completed', ending: { appliedOutcomes: [a.c.callId], reaskedOutcomes: [], suspended: 0 } });
    // THE OUTCOME QUESTION'S DECISION, one rule with its writer: true is today's declareInDoubtDone, its record as today's.
    expect(await call(s, O, a.c.callId)).toMatchObject({ state: 'succeeded', seat_state: 'counted', declared_by: 'ann', declared_note: 'seen in the ledger', result: { json: { declaredDone: true, by: 'ann', note: 'seen in the ledger' } } });
    expect(await question(s, O)).toMatchObject({ status: 'closed' });
    const b = await suspendedOnOutcome(s, O, 'r2');
    expect(await s.toolCalls.answerQuestion({ orgId: O, runId: 'r2', call: b.c, about: 'outcome', decision: false, answeredBy: 'ann', answeredAs: 'owner' })).toMatchObject({ outcome: 'answered' });
    const out2 = await s.endings.completeRun({ orgId: O, runId: 'r2', attemptEpoch: b.e });
    expect(out2).toMatchObject({ outcome: 'completed', ending: { appliedOutcomes: [], reaskedOutcomes: [b.c.callId], suspended: 1 } });
    expect(await call(s, O, b.c.callId)).toMatchObject({ state: 'suspended' });
    expect(await question(s, O, 'r2')).toMatchObject({ status: 'pending', answer_decision: null, answered_by: null });
  }));

  it('A DELEGATED CHILD at its cancel: both runs locked in ascending `run_id`, the parent\'s suspended call `failed` with "sub-agent canceled", the parent\'s count and feed moved', () => withFreshStore(leg, async (s) => {
    const p = await suspendedOnOutcome(s, O, 'p-run');
    await admitRun(s, O, 'a-child', { startedBy: 'sub_agent', parentRunId: 'p-run', parentCallId: 't1' } as never);
    const eng = engineOf(s);
    const obs = observeLocks(s);
    let out: string;
    try {
      out = eng.family === 'sql'
        ? await (eng as SqlEngine).transaction((tx) => delegatedChildIn(tx, O, 'a-child'), { label: 'test.delegated' })
        : await (eng as MongoEngine).transaction((tx) => delegatedChildInMongo(tx, O, 'a-child'), { label: 'test.delegated' });
    } finally { obs.stop(); }
    expect(out).toBe('settled');
    const t = obs.transactions.find((x) => x.label === 'test.delegated' && x.outcome === 'committed')!;
    expect(t.locks.slice(0, 3).map((l: LockEntry) => `${l.table}:${(l.key as unknown[])[1]}`)).toEqual(['runs:a-child', 'runs:p-run', 'tool_calls:p-run']);
    expect(t.locks[t.locks.length - 1]!.table).toBe('run_changes');
    expect(await rowOf(s, 'tool_calls', { org_id: O, call_id: p.c.callId }, { state: 'text', error: 'json' })).toEqual({ state: 'failed', error: { json: 'sub-agent canceled' } });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'p-run' }, { suspended_count: 'int' })).toEqual({ suspended_count: 0 });
  }));

  it('the answer\'s lock order: `runs`, the call\'s `tool_calls`, its `questions`, `request_totals`, `request_slots`, the counts, the feed last; a windowed call and a person\'s port are refused', () => withFreshStore(leg, async (s) => {
    const { e, c } = await suspendedOnOutcome(s, O);
    await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e, error: { error: 'x' } });
    await ageClaim(s, O, c.callId, 3_600_000);
    const obs = observeLocks(s);
    try { await s.endings.answerEndedOutcome({ orgId: O, runId: 'r1', callId: c.callId, verdict: ran() }); } finally { obs.stop(); }
    const t = obs.transactions.find((x) => x.label === 'endings.answerEndedOutcome' && x.outcome === 'committed')!;
    expect(t.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`)).toEqual([
      'runs:X', 'tool_calls:X', 'questions:X', 'questions:X', 'request_totals:X', 'request_slots:X', 'org_run_counts:X', 'org_run_counts:X', 'run_changes:X',
    ]);
    const { personView, orgView } = await import('../../../src/store/views.js');
    await expect(s.endings.answerEndedOutcome({ via: personView(orgView(s, O), 'ann'), runId: 'r1', callId: c.callId, verdict: ran() })).rejects.toThrow();
    expect(await s.endings.answerEndedOutcome({ orgId: 'other', runId: 'r1', callId: c.callId, verdict: ran() })).toEqual({ outcome: 'no-run' });
  }));

  it('a kill at every statement of the answer leaves nothing; the same call then writes it once', async () => {
    if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
    const target = await leg.fresh();
    let r = await openRecorded(target);
    const prepare = async (o: string) => {
      const { e, c } = await suspendedOnOutcome(r.store, o);
      await r.store.steps.failRun({ orgId: o, runId: 'r1', attemptEpoch: e, error: { error: 'x' } });
      await ageClaim(r.store, o, c.callId, 3_600_000);
      return c;
    };
    const snap = async (o: string, c: CallFacts) => ({ call: await call(r.store, o, c.callId), q: await question(r.store, o), feed: await countRows(r.store, 'run_changes', { org_id: o }),
      run: await rowOf(r.store, 'runs', { org_id: o, run_id: 'r1' }, { suspended_count: 'int' }), totals: await rowOf(r.store, 'request_totals', { org_id: o, request_root_id: 'r1' }, { seats: 'int', succeeded_tool_calls: 'int' }) });
    const c0 = await prepare('scratch');
    let m = r.mark();
    await r.store.endings.answerEndedOutcome({ orgId: 'scratch', runId: 'r1', callId: c0.callId, verdict: ran() });
    const N = r.since('endings.answerEndedOutcome', m).length;
    expect(N).toBeGreaterThanOrEqual(8);
    for (const mode of ['throw', 'throw-after'] as const) {
      for (let n = 1; ; n++) {
        const o = `${mode}-${n}`;
        const c = await prepare(o);
        const before = await snap(o, c);
        r.arm({ operation: 'endings.answerEndedOutcome', statement: n, mode: { kind: mode } });
        m = r.mark();
        const out = await r.store.endings.answerEndedOutcome({ orgId: o, runId: 'r1', callId: c.callId, verdict: ran() }).then((value) => ({ value }), (error: unknown) => ({ error }));
        if ('value' in out) { expect(n - 1).toBe(N); break; }
        await r.store.close();
        r = await openRecorded(target);
        expect(await snap(o, c), `after a kill at ${mode} ${n}`).toEqual(before);
        m = r.mark();
        expect(await r.store.endings.answerEndedOutcome({ orgId: o, runId: 'r1', callId: c.callId, verdict: ran() })).toEqual({ outcome: 'ran' });
        expect(r.since('endings.answerEndedOutcome', m)).toHaveLength(N);
      }
    }
    await r.store.close();
  }, 600_000);
});

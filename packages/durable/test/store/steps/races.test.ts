// The steps domain's races on every store (plan A5 DONE "race" on a step claim and answer: one answer stored, spend
// counted once per model call that returned, NR7; THE PARTIAL COPY: two attempts' copies raced under the stepper leave
// one attempt's copy; a takeover against the holder's answer). N racers where a first-wins row closes the race, and
// THE INTERLEAVING STEPPER at every statement of the shorter path where a lock does. SQLite has one writer: its
// interleaving is its own serialization.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { admitRun, answerRecord, copyRecord, countRows, eachLeg, rowOf, setExec, spend } from './fixture.js';

const O = 'org-a';

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

eachLeg('steps: races', (leg, it) => {
  // 0.18: a-model-step-is-answered-once.test.ts (one answer per step), NR7 (every model call that returned counted once).
  it('8 attempts answer one step at once: one answer stored, the others lost; each call\'s spend counted once; one step', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h0' });
    const out = await Promise.all(Array.from({ length: 8 }, (_, i) => s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: `h${i}`, attemptEpoch: e, claimNo: i + 1, record: answerRecord(`a${i}`), spend: spend(i + 1) })));
    expect(out.filter((o) => o.outcome === 'won')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'lost' && o.counted)).toHaveLength(7);
    const sum = Array.from({ length: 8 }, (_, i) => i + 1).reduce((a, b) => a + b, 0);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { model_steps: 'int', input_tokens: 'int', total_tokens: 'int', next_ord: 'int' })).toEqual({ model_steps: 1, input_tokens: sum, total_tokens: 2 * sum, next_ord: 1 });
    expect(await countRows(s, 'step_late_reports', { org_id: O })).toBe(7);
  }), 120_000);

  it('two attempts\' partial copies, stepped at every statement of the first: one attempt\'s copy stands, the other is told it lost', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const e0 = await admitRun(s, O, 'scratch');
    await s.steps.claimModelStep({ orgId: O, runId: 'scratch', step: 0, attemptEpoch: e0, holdId: 'a' });
    const N = await statementsOf(r, 'steps.recordPartialCopy', () => s.steps.recordPartialCopy({ orgId: O, runId: 'scratch', step: 0, holdId: 'a', record: copyRecord('ta') }));
    expect(N).toBeGreaterThanOrEqual(5);
    for (let n = 1; n <= N; n++) {
      const run = `r-${n}`;
      const e = await admitRun(s, O, run);
      await s.steps.claimModelStep({ orgId: O, runId: run, step: 0, attemptEpoch: e, holdId: 'a' });
      const out = await stepAt(r, 'steps.recordPartialCopy', n,
        () => s.steps.recordPartialCopy({ orgId: O, runId: run, step: 0, holdId: 'a', record: copyRecord('ta') }),
        () => s.steps.recordPartialCopy({ orgId: O, runId: run, step: 0, holdId: 'b', record: copyRecord('tb') }));
      expect(out.reachedHold).toBe(true);
      const [a, b] = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value; });
      expect([a!.outcome, b!.outcome].sort(), `n=${n}`).toEqual(['lost', 'written']);
      const row = (await s.steps.readModelStep({ orgId: O, runId: run, step: 0 }))!;
      expect(row.answeredHoldId).toBe(a!.outcome === 'written' ? 'a' : 'b');
      expect(await rowOf(s, 'runs', { org_id: O, run_id: run }, { model_steps: 'int', next_ord: 'int' })).toEqual({ model_steps: 1, next_ord: 1 });
    }
    await s.close();
  }, 300_000);

  it('a takeover against the holder\'s answer, stepped at every statement of the answer: the answer lands once; its event only while its attempt is current', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const prepare = async (run: string) => {
      const e = await admitRun(s, O, run);
      await setExec(s, O, run, { status: 'running', processId: 'p1', holdId: 'x' });
      await s.steps.claimModelStep({ orgId: O, runId: run, step: 0, attemptEpoch: e, holdId: 'h1' });
      return e;
    };
    const answer = (run: string, e: number) => s.steps.answerModelStep({ orgId: O, runId: run, step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('x'), spend: spend(2), event: { seq: 1, event: { kind: 'step' } } });
    const e0 = await prepare('scratch');
    const N = await statementsOf(r, 'steps.answerModelStep', () => answer('scratch', e0));
    expect(N).toBeGreaterThanOrEqual(8);
    for (let n = 1; n <= N; n++) {
      const run = `r-${n}`;
      const e = await prepare(run);
      const out = await stepAt(r, 'steps.answerModelStep', n, () => answer(run, e),
        () => s.steps.takeOver({ orgId: O, runId: run, seenEpoch: e, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'h2' } }));
      expect(out.reachedHold).toBe(true);
      const [a, t] = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value; });
      // The answer is a FACT: it lands whatever the takeover did; its spend once.
      expect(a, `n=${n}`).toMatchObject({ outcome: 'won', ord: 1 });
      expect(await rowOf(s, 'runs', { org_id: O, run_id: run }, { model_steps: 'int', total_tokens: 'int' })).toEqual({ model_steps: 1, total_tokens: 4 });
      // The event goes with the answer only when the takeover had not committed before the answer read the run's row.
      const taken = (t as { outcome: string }).outcome === 'taken';
      if ((a as { event: string }).event === 'appended') expect(await countRows(s, 'run_events', { org_id: O, run_id: run })).toBe(1);
      else expect(taken).toBe(true);
      // SQLite and the row-locking stores serialize them; a takeover that met a locked row (SKIP LOCKED) is skipped, never half-done.
      expect(['taken', 'skipped']).toContain((t as { outcome: string }).outcome);
    }
    await s.close();
  }, 300_000);
});

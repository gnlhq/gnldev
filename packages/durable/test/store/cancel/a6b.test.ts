// Plan A6's second half on the cancel domain, on every store: only what today's 0.18 suite cannot catch on the new store.
// "nothing starts after a cancel" (B1) for the gates the races file does not step: the model step, the wait, the
// question, each stepped at every statement of the cancel (BL4; the parking is the wait's statement with `park`, its
// final-ending test the same one, before the park); BL28 (A HOLDER WITHOUT A RUN and THE
// PASS'S END: after an operator's purge the run is FENCED, the pass's end deletes THE ROW once; after a sweep it is
// UNFENCED, the row written stays and there is no second delete); BL23 (a score count skips a run deleted before it; a
// run deleted by retention while its ending is owed gets no notice); and today's `suspendedTtlMs` rule (ruled 29 Nov
// 2026: a waiting run past that TTL is removed even inside the run horizon, `retention.ts:714-722`) with the tombstone
// sweep the run sweep runs at its end, as today (`sweepLeftovers`).
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { eachLeg, setRunState } from '../admission/fixture.js';
import { admitRun, facts } from '../tool-calls/fixture.js';
import { ANN, O as WO, took, wcall, xthr } from '../tool-calls/window-fixture.js';
import { age, cancelCols, countRows, tombOf } from './fixture.js';

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

type Gate = { name: string; start(s: RecordedStore['store'], o: string, e: number, n: number): Promise<{ outcome: string }>; started: (a: { outcome: string }) => boolean };
const GATES: readonly Gate[] = [
  { name: 'the model step\'s claim', start: (s, o, e, n) => s.steps.claimModelStep({ orgId: o, runId: 'p', step: n, attemptEpoch: e, holdId: `h${n}` }), started: (a) => a.outcome === 'taken' },
  { name: 'the wait', start: (s, o, e, n) => s.steps.suspendStep({ orgId: o, runId: 'p', attemptEpoch: e, waitKey: `w${n}` }), started: (a) => a.outcome === 'waiting' },
  { name: 'the question', start: (s, o, e, n) => s.toolCalls.askPerson({ orgId: o, runId: 'p', attemptEpoch: e, call: facts('p', `q${n}`), pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: `q${n}`, prompt: { ok: '?' }, sentinel: { __gnl_suspend: { toolCallId: `q${n}` } }, denialReason: 'no' } as never), started: (a) => a.outcome === 'asked' },
];

eachLeg('cancel: A6b', (leg, it) => {
  for (const g of GATES) {
    it(`nothing starts after a cancel (B1): ${g.name} stepped at every statement of the cancel is refused after the flag`, async () => {
      const r = await openRecorded(await leg.fresh());
      const s = r.store;
      const cancel = (o: string) => () => s.cancel.cancelRun({ orgId: o, runId: 'p' });
      expect(g.started(await g.start(s, 'live', await admitRun(s, 'live', 'p'), 1)), 'on a run nobody canceled it starts').toBe(true);
      await admitRun(s, 'scratch', 'p');
      const N = await statementsOf(r, 'cancel.cancelRun', cancel('scratch'));
      for (let n = 1; n <= N; n++) {
        const o = `o-${n}`;
        const e = await admitRun(s, o, 'p');
        const out = await stepAt(r, 'cancel.cancelRun', n, cancel(o), () => g.start(s, o, e, 1));
        expect(out.first.status, `n=${n}`).toBe('fulfilled');
        // Whatever the race gave the first one, the next one after the flag is refused.
        const after = await g.start(s, o, e, 2).catch((err: unknown) => ({ outcome: `threw ${String(err)}` }));
        expect(g.started(after), `n=${n} ${JSON.stringify(after)}`).toBe(false);
        expect((await cancelCols(s, o, 'p'))?.outcome, `n=${n}`).toBe('canceled');
      }
      await s.close();
    }, 600_000);
  }

  it('BL28 after an operator\'s purge: the run is FENCED; the late holder writes nothing of its run, the pass\'s end deletes THE ROW once', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, WO, 'r1');
    const k = xthr('th1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    await s.cancel.purgeRun({ orgId: WO, runId: 'r1', allowUnfinished: true });
    expect(await tombOf(s, WO, 'r1')).toBe('erased');
    await s.toolCalls.endWindow({ orgId: WO, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 'A', argsHash: k.digest } });
    for (const t of ['runs', 'tool_calls', 'run_changes']) expect(await countRows(s, t, { org_id: WO, run_id: 'r1' }), t).toBe(0);
    await s.toolCalls.endWindowPass({ orgId: WO, ended: [{ key: k, runId: 'r1' }] });
    expect(await s.toolCalls.readWindow({ orgId: WO, key: k })).toBeUndefined();
    await s.toolCalls.endWindowPass({ orgId: WO, ended: [{ key: k, runId: 'r1' }] });
    expect(await countRows(s, 'call_claims', { org_id: WO })).toBe(0);
  }));

  it('BL28 after a sweep: the run is UNFENCED; the row the late holder wrote stays and the pass\'s end deletes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, WO, 'r1');
    const k = xthr('th1');
    const a = await took(s, wcall('r1', e, 't1'), k);
    await age(s, WO, 'r1', 3_600_000);
    await s.cancel.sweepRuns({ orgId: WO, olderThanMs: 60_000, keepUnfinished: false, tombstoneTtlMs: 86_400_000, mode: 'delete' });
    expect(await tombOf(s, WO, 'r1')).toBe('swept');
    await s.toolCalls.endWindow({ orgId: WO, call: wcall('r1', e, 't1'), key: k, owner: ANN, stamp: a, ending: { state: 'succeeded', result: 'A', argsHash: k.digest } });
    await s.toolCalls.endWindowPass({ orgId: WO, ended: [{ key: k, runId: 'r1' }] });
    expect((await s.toolCalls.readWindow({ orgId: WO, key: k }))?.state).toBe('succeeded');
  }));

  it('BL23: a score count skips a run deleted before it, and a run deleted by retention while its ending is owed gets no notice', () => withFreshStore(leg, async (s) => {
    await admitRun(s, 'o', 'gone');
    await s.cancel.purgeRun({ orgId: 'o', runId: 'gone', allowUnfinished: true });
    expect(await s.metrics.countRunScores({ orgId: 'o', runId: 'gone', scores: { q: 1 } })).toBe('no-run');
    const e = await admitRun(s, 'o', 'owed');
    await setRunState(s, 'o', 'owed', { execStatus: 'released' });
    expect((await s.steps.takeOver({ orgId: 'o', runId: 'owed', seenEpoch: e, from: { released: true }, holder: { processId: 'p1', holdId: 'h' } })).outcome).toBe('taken');
    // A cancel of a held run leaves it `ending` with its notice owed (BL24): the pass would deliver it.
    await s.cancel.cancelRun({ orgId: 'o', runId: 'owed' });
    expect((await s.endings.pickOwedEndings({ orgId: 'o' })).map((x) => x.runId)).toContain('owed');
    await age(s, 'o', 'owed', 3_600_000, ['ended_at', 'last_activity_at', 'created_at']);
    await s.cancel.sweepRuns({ orgId: 'o', olderThanMs: 60_000, tombstoneTtlMs: 86_400_000 });
    expect(await countRows(s, 'runs', { org_id: 'o', run_id: 'owed' })).toBe(0);
    expect((await s.endings.pickOwedEndings({ orgId: 'o' })).map((x) => x.runId)).not.toContain('owed');
  }));

  it('TODAY\'S suspendedTtlMs RULE: a waiting run past the TTL is removed inside the run horizon; a busy one stays', () => withFreshStore(leg, async (s) => {
    for (const id of ['wait-live', 'wait-ended', 'busy']) await admitRun(s, 'o', id);
    await setRunState(s, 'o', 'wait-live', { suspendedCount: 1 });
    await setRunState(s, 'o', 'wait-ended', { suspendedCount: 1, outcome: 'failed' });
    await age(s, 'o', 'wait-ended', 0, ['ended_at']);
    for (const id of ['wait-live', 'wait-ended', 'busy']) await age(s, 'o', id, 120_000, ['last_activity_at']);
    // The horizon is a day; the TTL a minute: only the waiting runs go.
    const out = await s.cancel.sweepRuns({ orgId: 'o', olderThanMs: 86_400_000, suspendedTtlMs: 60_000, tombstoneTtlMs: 86_400_000 });
    expect(out.ended).toEqual(['wait-live']);
    expect(out.purged).toEqual(['wait-ended']);
    expect((await cancelCols(s, 'o', 'wait-live'))).toMatchObject({ outcome: 'canceled', canceled_by: 'retention', cancel_reason: { json: { kind: 'approval_expired', by: 'retention' } } });
    expect(await countRows(s, 'runs', { org_id: 'o', run_id: 'busy' })).toBe(1);
    const del = await s.cancel.sweepRuns({ orgId: 'o', olderThanMs: 86_400_000, suspendedTtlMs: 60_000, tombstoneTtlMs: 86_400_000, mode: 'delete' });
    expect(del.purged).toEqual([]);
  }));

  it('the run sweep ends with the tombstone sweep, as today: an erasure fence past the horizon is turned `swept` and counted', () => withFreshStore(leg, async (s) => {
    await admitRun(s, 'o', 'r');
    await s.cancel.purgeRun({ orgId: 'o', runId: 'r', allowUnfinished: true });
    await new Promise((res) => setTimeout(res, 20));
    const out = await s.cancel.sweepRuns({ orgId: 'o', olderThanMs: 1, tombstoneTtlMs: 86_400_000 });
    expect(out).toMatchObject({ fencesSwept: 1, keptNoTs: 0 });
    expect(await tombOf(s, 'o', 'r')).toBe('swept');
  }));
});

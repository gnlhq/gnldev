// THE METRICS AT EVERY ENDING (plan A5, THE READS AND REVISION 22; design §8b "`daily_stats` at an ending", THE
// ONCE-ONLY RULE AND THE OUTCOME MOVE, THE TWO GUARDS; the owner's decision on [9g.4-2], rulings PL111, PL113a, PL115,
// PL115a, PL117a): rules today's code does not have (today only a run's first clean completion is counted), so these
// are behaviour tests of the new store, on every store. Each fails if the rule is broken.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import {
  admitRun, answerRecord, eachLeg, freezeInput, moveCountedDay, noColumnBelowZero, reenter, rowOf, seedStats, setInputAt, setUpgraded, spend, stats, storeDay,
} from './fixture.js';

const O = 'org-m';
const step = async (s: Store, run: string, epoch: number, n: number, tokens: number) => {
  await s.steps.claimModelStep({ orgId: O, runId: run, step: n, attemptEpoch: epoch, holdId: `h${run}${n}${epoch}` });
  await s.steps.answerModelStep({ orgId: O, runId: run, step: n, holdId: `h${run}${n}${epoch}`, attemptEpoch: epoch, claimNo: 1, record: answerRecord('a'), spend: spend(tokens) });
};
const fail = (s: Store, run: string, epoch: number) => s.steps.failRun({ orgId: O, runId: run, attemptEpoch: epoch, error: { error: 'boom' } });
const resume = async (s: Store, run: string) => {
  const r = await s.steps.resumeFailedRun({ orgId: O, runId: run });
  if (r.outcome !== 'resumed') throw new Error(JSON.stringify(r));
  return r.attemptEpoch;
};
const complete = (s: Store, run: string, epoch: number) => s.endings.completeRun({ orgId: O, runId: run, attemptEpoch: epoch });

eachLeg('endings: the counting rule', (leg, it) => {
  it('a failed run is counted at its fail: runs 1, failed 1, on the day, the organization and the agent; org_usage runs 1', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await step(s, 'r1', e, 0, 3);
    expect(await fail(s, 'r1', e)).toEqual({ outcome: 'failed' });
    const day = await storeDay(s);
    const st = await stats(s, O);
    for (const k of ['|', `|${day}`, `helper|${day}`]) expect(st[k], k).toMatchObject({ runs: 1, failed: 1, completed: 0, totalTokens: 6, modelSteps: 1 });
    expect(await s.metrics.readOrgUsage({ orgId: O })).toMatchObject({ runs: 1, inputTokens: 3, outputTokens: 3, totalTokens: 6, costUsd: '0.030000000' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { counted_outcome: 'text', counted_day: 'text', counted_agent: 'text', counted_once: 'bool', counted_total_tokens: 'int' }))
      .toEqual({ counted_outcome: 'failed', counted_day: day, counted_agent: 'helper', counted_once: true, counted_total_tokens: 6 });
  }));

  it('failed, resumed and completed: ONE run, in `completed` on its first day, `failed` given back; all spend once; org_usage runs 1', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await step(s, 'r1', e, 0, 2);
    await fail(s, 'r1', e);
    // The fail's day becomes an earlier day: the move must land on THAT day's rows, the spend since on today's.
    await moveCountedDay(s, O, 'r1', '2026-01-01');
    const e2 = await resume(s, 'r1');
    await step(s, 'r1', e2, 1, 5);
    expect(await complete(s, 'r1', e2)).toMatchObject({ outcome: 'completed' });
    const day = await storeDay(s);
    const st = await stats(s, O);
    expect(st['|']).toMatchObject({ runs: 1, completed: 1, failed: 0, totalTokens: 14, modelSteps: 2 });
    expect(st['|2026-01-01']).toMatchObject({ runs: 1, completed: 1, failed: 0, totalTokens: 4, modelSteps: 1 });
    expect(st['helper|2026-01-01']).toMatchObject({ runs: 1, completed: 1, failed: 0, totalTokens: 4 });
    // Today's rows carry the later spend and steps only: the run is not counted again.
    expect(st[`|${day}`]).toMatchObject({ runs: 0, completed: 0, failed: 0, totalTokens: 10, modelSteps: 1 });
    expect(st[`helper|${day}`]).toMatchObject({ runs: 0, completed: 0, totalTokens: 10 });
    expect(await s.metrics.readOrgUsage({ orgId: O })).toMatchObject({ runs: 1, totalTokens: 14 });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { counted_outcome: 'text', counted_day: 'text' })).toEqual({ counted_outcome: 'completed', counted_day: '2026-01-01' });
    expect(await noColumnBelowZero(s, O)).toBe(true);
  }));

  it('a completed run entered again and failed moves to `failed` on its first day; an equal later ending adds only its spend', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await complete(s, 'r1', e);
    await reenter(s, O, 'r1');
    expect(await fail(s, 'r1', e)).toEqual({ outcome: 'failed' });
    const day = await storeDay(s);
    let st = await stats(s, O);
    for (const k of ['|', `|${day}`, `helper|${day}`]) expect(st[k], k).toMatchObject({ runs: 1, completed: 0, failed: 1 });
    // (3): the same outcome again moves nothing but the differences.
    await reenter(s, O, 'r1');
    await step(s, 'r1', e, 0, 1);
    await fail(s, 'r1', e);
    st = await stats(s, O);
    expect(st['|']).toMatchObject({ runs: 1, completed: 0, failed: 1, totalTokens: 2 });
    expect(await s.metrics.readOrgUsage({ orgId: O })).toMatchObject({ runs: 1, totalTokens: 2 });
  }));

  it('a run counted with no `input_at` has duration 0, in the first bucket; with one, `ended_at − input_at`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r0');
    await fail(s, 'r0', e);
    expect((await stats(s, O))['|']).toMatchObject({ runs: 1, durMs: 0, durLt1s: 1 });
    const e1 = await admitRun(s, O, 'r1');
    await freezeInput(s, O, 'r1', { messages: [] });
    await setInputAt(s, O, 'r1', 7_000);
    await complete(s, 'r1', e1);
    const all = (await s.metrics.readDailyStats({ orgId: O, agent: '', day: '' }))[0]!;
    expect(all.runs).toBe(2);
    expect(all.durLt1s + all.durLt5s + all.durLt15s + all.durLt60s + all.durGte60s).toBe(2);
    expect(all.durLt15s).toBe(1);
    expect(all.durMs).toBeGreaterThanOrEqual(7_000);
    expect(all.durMs).toBeLessThan(15_000);
  }));

  it('only `kind = agent` runs are in daily_stats; org_usage counts every ending', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'w1', { kind: 'workflow' });
    await fail(s, 'w1', e);
    expect(await s.metrics.readDailyStats({ orgId: O })).toEqual([]);
    expect(await s.metrics.readOrgUsage({ orgId: O })).toMatchObject({ runs: 1 });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'w1' }, { counted_outcome: 'text', counted_once: 'bool' })).toEqual({ counted_outcome: null, counted_once: true });
  }));

  it('a run with no agent name writes the all-time and day rows only', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1', { entityName: undefined });
    await fail(s, 'r1', e);
    const keys = Object.keys(await stats(s, O)).sort();
    expect(keys).toEqual(['|', `|${await storeDay(s)}`]);
  }));

  it('a 0.18 run carried: completed with no agent key moves only the rows that hold it; a 0.18 failed run resumed and completed is counted once, org_usage.runs unchanged', () => withFreshStore(leg, async (s) => {
    // (a) A carried completion (`counted_outcome = 'completed'`, `counted_agent` NULL), entered again and failed.
    const e = await admitRun(s, O, 'old');
    await step(s, 'old', e, 0, 2);
    await reenterAsEnded(s, 'old');
    await setUpgraded(s, O, 'old', { outcome: 'completed', day: '2025-06-01', agent: null });
    await seedStats(s, O, 'old', '', '', { runs: 1, completed: 1 });
    await seedStats(s, O, 'old', '', '2025-06-01', { runs: 1, completed: 1 });
    await reenter(s, O, 'old');
    await fail(s, 'old', e);
    let st = await stats(s, O);
    expect(st['|']).toMatchObject({ runs: 1, completed: 0, failed: 1 });
    expect(st['|2025-06-01']).toMatchObject({ runs: 1, completed: 0, failed: 1 });
    expect(st['helper|2025-06-01']).toBeUndefined();
    expect(await noColumnBelowZero(s, O)).toBe(true);
    // org_usage: the upgrade summed it already (counted_once true): no run added, no spend (nothing since).
    expect(await s.metrics.readOrgUsage({ orgId: O })).toBeUndefined();
    // (b) A carried FAILED run (`counted_once` true, `counted_outcome` NULL) resumed and completed: a counting ending.
    const f = await admitRun(s, O, 'oldf');
    await step(s, 'oldf', f, 0, 4);
    await fail(s, 'oldf', f);
    await resetCounts(s);
    await setUpgraded(s, O, 'oldf', { outcome: null, day: null, agent: null });
    const f2 = await resume(s, 'oldf');
    await step(s, 'oldf', f2, 1, 1);
    await complete(s, 'oldf', f2);
    st = await stats(s, O);
    const day = await storeDay(s);
    expect(st[`helper|${day}`]).toMatchObject({ runs: 1, completed: 1, totalTokens: 2, modelSteps: 1 });
    expect(await s.metrics.readOrgUsage({ orgId: O })).toMatchObject({ runs: 0, totalTokens: 2 });
  }));
});

// Helpers of the carried-run case: an ended run (`ended_at` set by a fail), then the counter tables emptied so the
// rows the upgrade would carry are the only ones.
async function reenterAsEnded(s: Store, run: string): Promise<void> {
  const e = (await rowOf(s, 'runs', { org_id: O, run_id: run }, { attempt_epoch: 'int' }))!.attempt_epoch as number;
  await fail(s, run, e);
  await resetCounts(s);
}
async function resetCounts(s: Store): Promise<void> {
  const { engineOf } = await import('../../../src/store/port.js');
  const eng = engineOf(s);
  if (eng.family === 'sql') {
    await eng.query(`DELETE FROM ${eng.dialect.table('daily_stats')} WHERE org_id = $1`, [O]);
    await eng.query(`DELETE FROM ${eng.dialect.table('org_usage')} WHERE org_id = $1`, [O]);
  } else {
    await eng.coll('daily_stats').deleteMany({ org_id: O });
    await eng.coll('org_usage').deleteMany({ org_id: O });
  }
}

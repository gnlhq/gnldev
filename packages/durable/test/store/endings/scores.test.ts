// "count a run's scores" (plan A5 revision 6's rows; §8; PL53b, X22) on every store: THE CLAIM is a column
// (`runs.scores_counted_at`, first wins, in the transaction that adds to `daily_scores`), raced by 8 counters it counts
// once; a run whose row is gone counts nothing; the names are summed by their sanitized form.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { admitRun, countRows, eachLeg, rowOf, storeDay } from './fixture.js';

const O = 'org-s';

eachLeg('metrics: a run\'s scores', (leg, it) => {
  it('8 counters at once: one count; the three rows; names summed after `:` → `_`; a non-number skipped for its name only; no feed row', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    const feed = await countRows(s, 'run_changes', { org_id: O });
    const scores = { 'a:b': 0.8, a_b: { score: 0.1 }, bad: 'x', c: 0.5 };
    const out = await Promise.all(Array.from({ length: 8 }, () => s.metrics.countRunScores({ orgId: O, runId: 'r1', scores })));
    expect(out.filter((x) => x === 'counted')).toHaveLength(1);
    expect(out.filter((x) => x === 'counted-before')).toHaveLength(7);
    const day = await storeDay(s);
    const rows = await s.metrics.readDailyScores({ orgId: O });
    expect(rows.map((r) => [r.agent, r.day, r.scoreName, r.sumMilli, r.count, r.lt25, r.lt50, r.lt75, r.gte75])).toEqual([
      ['', '', 'a_b', 900, 2, 1, 0, 0, 1], ['', '', 'c', 500, 1, 0, 0, 1, 0],
      ['', day, 'a_b', 900, 2, 1, 0, 0, 1], ['', day, 'c', 500, 1, 0, 0, 1, 0],
      ['helper', day, 'a_b', 900, 2, 1, 0, 0, 1], ['helper', day, 'c', 500, 1, 0, 0, 1, 0],
    ]);
    expect((await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { scores_counted_at: 'time' }))!.scores_counted_at).not.toBeNull();
    expect(await countRows(s, 'run_changes', { org_id: O })).toBe(feed);
  }), 120_000);

  it('a run whose row is gone is not counted; another organization\'s run of the same id is apart', () => withFreshStore(leg, async (s) => {
    expect(await s.metrics.countRunScores({ orgId: O, runId: 'gone', scores: { a: 1 } })).toBe('no-run');
    await admitRun(s, 'org-x', 'r1');
    expect(await s.metrics.countRunScores({ orgId: O, runId: 'r1', scores: { a: 1 } })).toBe('no-run');
    expect(await s.metrics.readDailyScores({ orgId: O })).toEqual([]);
  }));
});

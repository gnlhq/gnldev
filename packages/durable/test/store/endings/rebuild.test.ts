// `rebuildMetrics` / `backfillMetrics` as writes of the metrics domain (plan A14c; §9g.4 (2) the rebuild row; §8 "count
// a run's scores" THE REPAIR PATH), on every store: the rebuild recounts `daily_stats` from the counted runs (each on its
// `counted_day`, its `counted_*` values) and equals the live count where no spend came later; the scores are reset and
// restored from their memo rows, never twice; and A KILL AT EVERY STATEMENT of the rebuild (before it is sent and after it
// ran), the store reopened, then the rebuild again, ends in the rows an uninterrupted rebuild leaves (rules today's
// code lacks: today a rebuild is a key wipe and a backfill through the journal).
import { expect, vi } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { openWithFaults } from '../faults.js';
import { withFreshStore, type Target } from '../harness.js';
import { admitRun, eachLeg, setRunState, stats } from './fixture.js';

const O = 'org-r';

/** Two failed runs (counted at their endings), one admitted and not ended, one completed with a score memo. */
async function seed(s: Store, orgId: string): Promise<void> {
  for (const id of ['m1', 'm2']) {
    const e = await admitRun(s, orgId, id);
    expect((await s.steps.failRun({ orgId, runId: id, attemptEpoch: e, error: { error: 'x' } })).outcome).toBe('failed');
  }
  await admitRun(s, orgId, 'open');
  await admitRun(s, orgId, 'done');
  await setRunState(s, orgId, 'done', { outcome: 'completed' });
  await s.records.scoreMemo({ orgId, runId: 'done', scorer: 'q', basis: 'b1', compute: async () => ({ score: 0.8 }) });
}
const scores = async (s: Store, orgId: string) => (await s.metrics.readDailyScores({ orgId })).map((r) => [r.agent, r.day, r.scoreName, r.sumMilli, r.count]);

eachLeg('metrics: the repair path', (leg, it) => {
  it('the rebuild equals the live count; the scores restored once; a backfill restores only what is not counted', () => withFreshStore(leg, async (s) => {
    await seed(s, O);
    expect(await s.metrics.countRunScores({ orgId: O, runId: 'done', scores: { q: { score: 0.8 } } })).toBe('counted');
    const live = await stats(s, O);
    const liveScores = await scores(s, O);
    expect(Object.values(live).every((x) => x.failed === 2)).toBe(true);
    // A drifted row: the rebuild puts it back.
    await s.metrics.countRunScores({ orgId: O, runId: 'm1', scores: { q: 0.1 } });
    expect(await s.metrics.rebuildMetrics({ orgId: O })).toEqual({ recorded: 2, skipped: 2, scoresRestored: 1 });
    expect(await stats(s, O)).toEqual(live);
    expect(await scores(s, O)).toEqual(liveScores);
    // Again: the same rows (nothing counted twice).
    expect(await s.metrics.rebuildMetrics({ orgId: O })).toEqual({ recorded: 2, skipped: 2, scoresRestored: 1 });
    expect(await stats(s, O)).toEqual(live);
    expect(await scores(s, O)).toEqual(liveScores);
    // A backfill: the counted run is skipped; another organization untouched.
    expect(await s.metrics.backfillMetrics({ orgId: O })).toEqual({ recorded: 0, skipped: 1, scoresRestored: 0 });
    expect(await scores(s, O)).toEqual(liveScores);
    await seed(s, 'org-other');
    expect(await scores(s, 'org-other')).toEqual([]);
    expect(await s.metrics.backfillMetrics({ orgId: 'org-other' })).toEqual({ recorded: 0, skipped: 1, scoresRestored: 1 });
    expect((await scores(s, 'org-other')).map((x) => x[4])).toEqual([1, 1, 1]);
    expect(await scores(s, O)).toEqual(liveScores);
  }));

  for (const mode of ['throw', 'throw-after'] as const) {
    it(`a kill at every statement of the rebuild (${mode === 'throw' ? 'before it is sent' : 'after it ran'}), the store reopened: the rebuild again ends as an uninterrupted one`, async () => {
      if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
      const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try { await killEach(await leg.fresh(), mode); } finally { quiet.mockRestore(); }
    }, 300_000);
  }
});

async function killEach(target: Target, mode: 'throw' | 'throw-after'): Promise<void> {
  const op = 'metrics.rebuildMetrics';
  let f = await openWithFaults(target);
  const state = async (orgId: string) => ({ stats: await stats(f.store, orgId), scores: await scores(f.store, orgId) });
  await seed(f.store, 'ref');
  const before = f.of(op).length;
  await f.store.metrics.rebuildMetrics({ orgId: 'ref' });
  const N = f.of(op).length - before;
  expect(N).toBeGreaterThanOrEqual(5);
  const want = await state('ref');
  for (let n = 1; ; n++) {
    const org = `${mode}-o${n}`;
    await seed(f.store, org);
    f.arm({ operation: op, statement: n, mode: { kind: mode } });
    const from = f.of(op).length;
    const out = await f.store.metrics.rebuildMetrics({ orgId: org }).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: the path has ${f.of(op).length - from} statements, recorded ${N}`).toBe(N);
      expect(await state(org)).toEqual(want);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await f.store.close();
    f = await openWithFaults(target);
    await f.store.metrics.rebuildMetrics({ orgId: org });
    expect(await state(org), `the rebuild again after the kill at ${mode} ${n}`).toEqual(want);
  }
  await f.store.close();
}

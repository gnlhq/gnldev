// Plan A5c's races on every store, by THE INTERLEAVING STEPPER at every statement of the first call (plan §2.8
// "Races"): two forks into one id (first wins on every copied row: the fork holds each row once, `ord` and the seeds
// moved once per row, as a single fork leaves it), and two handoffs of one run (one next period, both callers given
// it). SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { eachLeg } from '../admission/fixture.js';
import { argsHashOf, countRows, forkSnapshot, rowOf, seedSource } from './fixture.js';

const settled = <T>(o: PromiseSettledResult<T>): T => { if (o.status === 'rejected') throw o.reason; return o.value; };
async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}
const strip = (f: any) => ({ ...f, row: f.row && { ...f.row, renewedAt: undefined }, details: f.details && { ...f.details, input_at: typeof f.details.input_at }, feed: undefined });
const seed = (text: string) => async () => ({ messages: [{ role: 'user', content: text }], inputHash: { hash: 'ab'.repeat(32), form: 'json' as const } });

eachLeg('lineage: races', (leg, it) => {
  it('two forks into one id, stepped at every statement of the first: each row copied once, `ord` and the seeds as one fork leaves them', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const fork = (o: string) => () => s.lineage.forkRun({ orgId: o, sourceRunId: 'src', step: 1, newRunId: 'f1', argsHashOf });
    await seedSource(s, 'scratch');
    const N = await statementsOf(r, 'lineage.forkRun', fork('scratch'));
    const clean = strip(await forkSnapshot(s, 'scratch', 'f1'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await seedSource(s, o);
      const out = await stepAt(r, 'lineage.forkRun', n, fork(o), fork(o));
      expect(settled(out.first), `n=${n}`).toEqual({ newRunId: 'f1', copiedModel: 1, copiedTool: 2 });
      expect(settled(out.second), `n=${n}`).toEqual({ newRunId: 'f1', copiedModel: 1, copiedTool: 2 });
      expect(strip(await forkSnapshot(s, o, 'f1')), `n=${n}`).toEqual(clean);
    }
    await s.close();
  }, 600_000);

  it('two handoffs of one run with two ids, stepped at every statement of the first: one next period is marked and both callers get it', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const hand = (o: string, id: string) => () => s.lineage.rolloverRun({ orgId: o, sourceRunId: 'src', newRunId: id, seed: seed(id) });
    await seedSource(s, 'scratch');
    const N = await statementsOf(r, 'lineage.rolloverRun', hand('scratch', 'a'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await seedSource(s, o);
      const out = await stepAt(r, 'lineage.rolloverRun', n, hand(o, 'a'), hand(o, 'b'));
      const a = settled(out.first);
      const b = settled(out.second);
      const marked = (await rowOf(s, 'runs', { org_id: o, run_id: 'src' }, { rolled_over_to: 'text' }))!.rolled_over_to as string;
      expect([a.newRunId, b.newRunId], `n=${n}`).toEqual([marked, marked]);
      expect(a.messages).toEqual(b.messages);
      // Of two racing explicit ids the loser's born id may hold a seed nothing points to, as today (`rollover.ts:293-294`).
      expect(await countRows(s, 'runs', { org_id: o, rolled_from_run_id: 'src' })).toBeGreaterThanOrEqual(1);
    }
    await s.close();
  }, 600_000);
});


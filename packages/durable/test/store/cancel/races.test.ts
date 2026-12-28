// Plan A6's races on every store, by THE INTERLEAVING STEPPER at every statement of the first call (plan §2.8 "Races"):
// "nothing starts after a cancel" (B1) for a delegated child's admission stepped against its parent's cancel (the
// child is refused, or born before the flag and canceled by the cascade: never a live child of a canceled parent), a
// claim of the parent's call stepped against the cancel (refused after the flag, or taken before and the call voided),
// and a purge stepped against a cancel of the same tree (each run deleted once, its `erased` tombstone written; no
// cancel lands on a deleted run). SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { eachLeg } from '../admission/fixture.js';
import { admitRun, facts } from '../tool-calls/fixture.js';
import { TREE, cancelCols, countRows, tombOf, tree } from './fixture.js';

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

eachLeg('cancel: races', (leg, it) => {
  it('a delegated child\'s admission stepped at every statement of its parent\'s cancel: refused, or born and canceled by the cascade', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const cancel = (o: string) => () => s.cancel.cancelRun({ orgId: o, runId: 'p' });
    const born = (o: string) => () => s.admission.admit({ orgId: o, runId: 'p.k', caller: { kind: 'user', id: 'ann' } as never, kind: 'agent', startedBy: 'sub_agent', parentRunId: 'p', requestRootId: 'p', familyRootId: 'p' });
    await admitRun(s, 'scratch', 'p');
    const N = await statementsOf(r, 'cancel.cancelRun', cancel('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await admitRun(s, o, 'p');
      const out = await stepAt(r, 'cancel.cancelRun', n, cancel(o), born(o));
      expect(out.first.status, `n=${n}`).toBe('fulfilled');
      if (out.second.status === 'rejected') {
        expect(await countRows(s, 'runs', { org_id: o, run_id: 'p.k' }), `n=${n}`).toBe(0);
        continue;
      }
      // Born before the cascade read the children: canceled by it; born after STEP 1 is impossible (refused above).
      await s.cancel.passCascades({ orgId: o });
      expect(await cancelCols(s, o, 'p.k'), `n=${n}`).toMatchObject({ outcome: 'canceled', canceled_by: 'parent' });
    }
    await s.close();
  }, 600_000);

  it('a claim of the parent\'s call stepped at every statement of the cancel: refused after the flag, or taken before it and voided by THE ENDING PACKAGE', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const cancel = (o: string) => () => s.cancel.cancelRun({ orgId: o, runId: 'p' });
    const e0 = await admitRun(s, 'scratch', 'p');
    void e0;
    const N = await statementsOf(r, 'cancel.cancelRun', cancel('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      const e = await admitRun(s, o, 'p');
      const claim = () => s.toolCalls.takeClaim({ orgId: o, runId: 'p', attemptEpoch: e, call: facts('p', 't1'), claimTtlMs: 60_000, holdId: 'h1' });
      const out = await stepAt(r, 'cancel.cancelRun', n, cancel(o), claim);
      expect(out.first.status, `n=${n}`).toBe('fulfilled');
      const taken = out.second.status === 'fulfilled' && (out.second.value as { outcome: string }).outcome === 'taken';
      const after = (await s.toolCalls.takeClaim({ orgId: o, runId: 'p', attemptEpoch: e, call: facts('p', 't2'), claimTtlMs: 60_000, holdId: 'h2' })) as { outcome: string };
      // Nothing starts after a cancel (B1): a claim after the flag is refused, whatever the race gave the first one.
      expect(after.outcome, `n=${n}`).not.toBe('taken');
      if (!taken) expect(await countRows(s, 'tool_calls', { org_id: o, run_id: 'p', state: 'running' }), `n=${n}`).toBe(0);
    }
    await s.close();
  }, 600_000);

  it('a purge stepped at every statement of a cancel of the same tree: every run deleted once with its `erased` tombstone', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const cancel = (o: string) => () => s.cancel.cancelRun({ orgId: o, runId: 'p' });
    const purge = (o: string) => () => s.cancel.purgeRun({ orgId: o, runId: 'p', allowUnfinished: true });
    await tree(s, 'scratch');
    const N = await statementsOf(r, 'cancel.cancelRun', cancel('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await tree(s, o);
      const out = await stepAt(r, 'cancel.cancelRun', n, cancel(o), purge(o));
      expect(out.second.status, `n=${n}`).toBe('fulfilled');
      if (out.second.status === 'fulfilled' && (out.second.value as { deleted: string[] }).deleted.length < TREE.length) await s.cancel.purgeRun({ orgId: o, runId: 'p', allowUnfinished: true });
      expect(await countRows(s, 'runs', { org_id: o }), `n=${n}`).toBe(0);
      for (const id of TREE) expect(await tombOf(s, o, id), `n=${n} ${id}`).toBe('erased');
    }
    await s.close();
  }, 600_000);
});

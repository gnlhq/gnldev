// Plan A8's races on every store, by THE INTERLEAVING STEPPER at every statement of the first call (plan §2.8
// "Races"): two pollers of one due fire (exactly-once: one hold, one birth, one `trigger_fires` row); a fire's birth
// stepped against the trigger's remove (no run is left held or running behind a removed trigger, and no hold is
// kept); a fire's commit stepped against the remove (exactly one of them writes the fire's end, the run goes back
// to retention); a registration stepped against a person's erasure mark (a trigger is never registered behind the
// mark). SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { setRunState } from '../admission/fixture.js';
import { eachLeg } from '../owners/fixture.js';
import { EXTRA, O, countRows, entered, read, ref, register, runRow, triggerRow } from './fixture.js';

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}

/** One poll of one trigger: the read, the hold, the birth. */
const poll = (s: Store, id: string, owner: string) => async () => {
  const row = await read(s, ref(O, id));
  const h = await s.scheduler.holdFire({ ref: ref(O, id), seen: row.seen, slotAt: row.nextRunAtMs, resumeAt: row.nextRunAtMs + 60_000, ttlMs: 30_000, processId: owner, holdId: owner });
  if (!h) return 'not-held';
  const b = await s.scheduler.birthFire({ ref: ref(O, id), token: h.token, seen: (await read(s, ref(O, id))).seen, ttlMs: 30_000 });
  return b.kind;
};

eachLeg('scheduler: races', (leg, it) => {
  for (const op of ['scheduler.holdFire', 'scheduler.birthFire'] as const) {
    it(`two pollers of one due fire, stepped at every statement of the first's ${op.split('.')[1]}: one hold, one birth`, async () => {
      const r = await openRecorded(await leg.fresh(), EXTRA);
      const s = r.store;
      await register(s, ref(O, 'scratch'));
      const N = await statementsOf(r, op, poll(s, 'scratch', 'p0'));
      for (let n = 1; n <= N; n++) {
        const id = `t${n}`;
        await register(s, ref(O, id));
        const out = await stepAt(r, op, n, poll(s, id, 'p1'), poll(s, id, 'p2'));
        const kinds = [out.first, out.second].map((x) => (x.status === 'fulfilled' ? x.value : `error: ${String(x.reason)}`));
        expect(kinds.filter((k) => k === 'born'), `n=${n} ${kinds.join(', ')}`).toHaveLength(1);
        expect(await countRows(s, 'trigger_fires', { org_id: O, trigger_id: id }), `n=${n}`).toBe(1);
        expect(await countRows(s, 'runs', { org_id: O, run_id: `sched:~o~${O}:ann:${id}:0` }), `n=${n}`).toBe(1);
        expect(await triggerRow(s, ref(O, id)), `n=${n}`).toMatchObject({ fire_count: 0, slot_born: true });
      }
      await s.close();
    }, 600_000);
  }

  it('a fire\'s birth stepped at every statement against the remove: no run is left held behind a removed trigger, no hold is kept', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    await register(s, ref(O, 'scratch'));
    const N = await statementsOf(r, 'scheduler.birthFire', poll(s, 'scratch', 'p0'));
    for (let n = 1; n <= N; n++) {
      const id = `t${n}`;
      await register(s, ref(O, id));
      const remove = () => s.scheduler.removeTrigger({ orgId: O, ownerKey: 'ann', triggerId: id });
      const out = await stepAt(r, 'scheduler.birthFire', n, poll(s, id, 'p1'), remove);
      expect(out.second.status, `n=${n}`).toBe('fulfilled');
      expect(await triggerRow(s, ref(O, id)), `n=${n}`).toMatchObject({ status: 'removed', fire_token: null, slot_born: false });
      const run = await runRow(s, `sched:~o~${O}:ann:${id}:0`);
      if (run) expect(run, `n=${n}`).toMatchObject({ held_by_owner: false, outcome: 'canceled' });
      expect(await countRows(s, 'trigger_fires', { org_id: O, trigger_id: id }), `n=${n}`).toBe(run ? 1 : 0);
    }
    await s.close();
  }, 600_000);

  it('a fire\'s commit stepped at every statement against the remove: exactly one ends the fire, the run goes back to retention', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    const prep = async (id: string) => {
      await register(s, ref(O, id));
      const f = await entered(s, ref(O, id));
      await setRunState(s, O, f.runId, { outcome: 'completed' });
      return f;
    };
    const f0 = await prep('scratch');
    const N = await statementsOf(r, 'scheduler.commitFire', () => s.scheduler.commitFire({ ref: ref(O, 'scratch'), token: f0.hold.token, seen: f0.seen, outcome: { kind: 'completed' } }));
    for (let n = 1; n <= N; n++) {
      const id = `t${n}`;
      const f = await prep(id);
      const commit = () => s.scheduler.commitFire({ ref: ref(O, id), token: f.hold.token, seen: f.seen, outcome: { kind: 'completed' } });
      const out = await stepAt(r, 'scheduler.commitFire', n, commit, () => s.scheduler.removeTrigger({ orgId: O, ownerKey: 'ann', triggerId: id }));
      const c = out.first.status === 'fulfilled' ? out.first.value.kind : 'error';
      const t = await triggerRow(s, ref(O, id));
      expect(t, `n=${n}`).toMatchObject({ status: 'removed', fire_token: null, slot_born: false });
      // The commit won: the fire ended (`fire_count + 1`); the remove won: the commit lost, the count stayed.
      expect(t!.fire_count, `n=${n} ${c}`).toBe(c === 'committed' ? 1 : 0);
      expect(await runRow(s, f.runId), `n=${n}`).toMatchObject({ held_by_owner: false, outcome: 'completed' });
    }
    await s.close();
  }, 600_000);

  it('a registration stepped at every statement against the person\'s erasure mark: no trigger is registered behind the mark', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    const N = await statementsOf(r, 'scheduler.registerTrigger', () => register(s, ref('scratch')));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await register(s, ref(o, 'warm'));
      const out = await stepAt(r, 'scheduler.registerTrigger', n, () => register(s, ref(o)), () => s.owners.beginPersonErasure({ orgId: o, subjectId: 'ann', erasureId: `e-${n}` }));
      // Either the registration committed first (the erasure's trigger batch, which waits on the row, then deletes
      // it), or it read the mark (or its intent) and was refused: never a row written after the mark.
      if (out.first.status === 'rejected') expect(await countRows(s, 'triggers', { org_id: o, trigger_id: 't' }), `n=${n}`).toBe(0);
      expect(out.second.status, `n=${n}`).toBe('fulfilled');
    }
    await s.close();
  }, 600_000);
});

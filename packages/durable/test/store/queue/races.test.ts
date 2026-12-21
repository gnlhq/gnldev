// Plan A7's races on every store, by THE INTERLEAVING STEPPER at every statement of the first call (plan §2.8
// "Races"): two takes of one job (exactly-once: one holder, one attempt, one lease), an enqueue stepped against a
// person's erasure (THE BARRIER: no job of the person is left after the jobs batches), a holder's retry stepped
// against the reclaim of its lease (THE HOLDER'S GATE: one of them writes, never both), a `cancelJob` stepped against
// the take (the job is cancelled, or taken and cancelled while running; never a lost cancel), and a batch's plan
// stepped against `purgeBatch` (after the purge nothing of the batch is left but its tombstone, and no plan gets past
// it). SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { eachLeg } from '../owners/fixture.js';
import { countRows, end, expireLease, jobRow, runRow } from './fixture.js';

const EXTRA = { packages: ['queue' as const] };

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call();
  return r.since(op, m).length;
}
async function drain(s: Store): Promise<void> {
  for (let i = 0; i < 4; i++) if (!(await s.queue.takeJob({ owner: 'drain', leaseMs: 30_000 })).job) return;
}
const enq = (s: Store, o: string, jobId = 'j', extra = {}) => s.queue.enqueueJob({ orgId: o, ownerKind: 'staff', jobId, kind: 'mail', payload: 1, ...extra });
const takeOne = (s: Store, owner: string) => () => s.queue.takeJob({ owner, leaseMs: 30_000 });

eachLeg('queue: races', (leg, it) => {
  it('two takes of one job stepped at every statement of the first: one holder, one attempt, one lease', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    await enq(s, 'scratch');
    const N = await statementsOf(r, 'queue.takeJob', takeOne(s, 'w0'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await drain(s);
      await enq(s, o);
      const out = await stepAt(r, 'queue.takeJob', n, takeOne(s, 'w1'), takeOne(s, 'w2'));
      const jobs = [out.first, out.second].map((x) => (x.status === 'fulfilled' ? x.value.job : undefined)).filter((j) => j && j.orgId === o);
      expect(jobs.length, `n=${n}`).toBe(1);
      expect((await jobRow(s, 'j', o))!.attempts, `n=${n}`).toBe(1);
      expect(await countRows(s, 'run_holds', { org_id: o, kind: 'lease' }), `n=${n}`).toBe(1);
    }
    await s.close();
  }, 600_000);

  it('an enqueue of a person\'s job stepped at every statement against the person\'s erasure: no job of the person is left', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    const mine = (o: string) => () => enq(s, o, 'j', { ownerKey: 'ann', ownerKind: 'user' });
    const N = await statementsOf(r, 'queue.enqueueJob', mine('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await enq(s, o, 'warm'); // the lane exists, as for any organization that enqueued before
      const erase = async () => {
        await s.owners.beginPersonErasure({ orgId: o, subjectId: 'ann', erasureId: `e-${n}` });
        await s.queue.eraseSubjectJobs({ orgId: o, subjectId: 'ann' });
      };
      await stepAt(r, 'queue.enqueueJob', n, mine(o), erase);
      expect(await countRows(s, 'jobs', { org_id: o, owner_key: 'ann' }), `n=${n}`).toBe(0);
    }
    await s.close();
  }, 600_000);

  it('a holder\'s retry stepped at every statement against the reclaim of its expired lease: exactly one of them writes', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    const prep = async (o: string) => {
      await drain(s);
      await enq(s, o);
      const j = (await s.queue.takeJob({ owner: 'w', leaseMs: 30_000 })).job!;
      await expireLease(s, j);
      return j;
    };
    const j0 = await prep('scratch');
    const N = await statementsOf(r, 'queue.endJob', () => end(s, j0, { kind: 'retry', backoffMs: 3_600_000 }));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      const j = await prep(o);
      const out = await stepAt(r, 'queue.endJob', n, () => end(s, j, { kind: 'retry', backoffMs: 3_600_000 }), () => s.queue.reclaimJobs({ maxAttempts: 5, backoffMs: 3_600_000 }));
      expect(out.first.status, `n=${n}`).toBe('fulfilled');
      const holder = out.first.status === 'fulfilled' ? out.first.value : undefined;
      const reclaimed = out.second.status === 'fulfilled' && out.second.value.putBack.includes('j');
      expect([holder === 'written', reclaimed].filter(Boolean).length, `n=${n}`).toBe(1);
      const row = (await jobRow(s, 'j', o))!;
      expect([row.status, row.attempts], `n=${n}`).toEqual(['waiting', 1]);
      expect(await countRows(s, 'run_holds', { org_id: o, kind: 'lease' }), `n=${n}`).toBe(0);
    }
    await s.close();
  }, 600_000);

  it('cancelJob stepped at every statement of a take: the job ends cancelled either way, and its run is held only while it runs', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    await enq(s, 'scratch');
    const N = await statementsOf(r, 'queue.takeJob', takeOne(s, 'w0'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await drain(s);
      await enq(s, o);
      const out = await stepAt(r, 'queue.takeJob', n, takeOne(s, 'w1'), () => s.queue.cancelJob({ orgId: o, jobId: 'j' }));
      expect(out.second, `n=${n}`).toMatchObject({ status: 'fulfilled', value: true });
      expect((await jobRow(s, 'j', o))!.status, `n=${n}`).toBe('cancelled');
      const t = out.first.status === 'fulfilled' ? out.first.value.job : undefined;
      if (t && t.orgId === o) {
        // Cancelled while running: the holder learns it at its renewal, and its ending clears the run's flag (D6).
        expect(await s.queue.renewJobLease({ orgId: o, jobId: 'j', runId: t.runId, token: t.token, leaseMs: 30_000 })).toBe('cancelled');
        await end(s, t, { kind: 'fail', error: 'aborted' });
      }
      const runId = (await jobRow(s, 'j', o))!.run_id as string;
      expect((await runRow(s, runId, o))?.held_by_owner ?? false, `n=${n}`).toBe(false);
    }
    await s.close();
  }, 600_000);

  it('a batch\'s plan stepped at every statement against purgeBatch: nothing of the batch is left but its tombstone, and a plan after it is refused', async () => {
    const r = await openRecorded(await leg.fresh(), EXTRA);
    const s = r.store;
    const plan = (o: string) => () => s.queue.planBatch({ orgId: o, batchId: 'b', ownerKind: 'staff', token: 't', items: [{ itemKey: 'k1', runId: 'batch:b:k1' }] });
    const N = await statementsOf(r, 'queue.planBatch', plan('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await stepAt(r, 'queue.planBatch', n, plan(o), () => s.queue.purgeBatch({ orgId: o, batchId: 'b' }));
      await s.queue.passBatchPurges({ orgId: o });
      expect([await countRows(s, 'batches', { org_id: o }), await countRows(s, 'batch_items', { org_id: o }), await countRows(s, 'batch_tombstones', { org_id: o })], `n=${n}`).toEqual([0, 0, 1]);
      await expect(plan(o)(), `n=${n}`).rejects.toThrow(/was purged/);
    }
    await s.close();
  }, 600_000);
});

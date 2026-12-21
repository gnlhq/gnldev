// The admission domain's races on every store: N racers admit one run id (exactly one birth); a person's erasure
// racing an admission under THE INTERLEAVING STEPPER at every statement of both (no new run for the erasing person);
// N racers of a primitive's first write (one birth record); two "run a swept id again" admissions under the stepper
// (one run); N racers of the model choice (one value). SQLite has one writer: its interleaving is its own serialization.
import { expect } from 'vitest';
import { RunSweptError } from '../../../src/errors.js';
import { user } from '../../../src/contract/identity.js';
import { OwnerMarkPendingError, RunOwnerDeletedError } from '../../../src/store/errors.js';
import type { AdmitRunInput } from '../../../src/store/admission/types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { countRows, eachLeg, rowOf, runCounts } from './fixture.js';

const O = 'org-a';
const agent = (runId: string, subject: string, extra: Partial<AdmitRunInput> = {}): AdmitRunInput => ({ orgId: O, runId, caller: user(subject), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...extra });

async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call().catch(() => undefined);
  return r.since(op, m).length;
}

eachLeg('admission races', (leg, it) => {
  it('2, 4, 8 and 20 racers admit one run id: exactly one birth, one row, one count, one feed row, one request', () => withFreshStore(leg, async (s) => {
    for (const n of [2, 4, 8, 20]) {
      const id = `race-${n}`;
      const out = await Promise.allSettled(Array.from({ length: n }, () => s.admission.admit(agent(id, 'ann'))));
      const ok = out.flatMap((o) => (o.status === 'fulfilled' ? [o.value] : []));
      expect(out.filter((o) => o.status === 'rejected').map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);
      expect(ok.filter((a) => a.outcome === 'born')).toHaveLength(1);
      expect(ok.filter((a) => a.outcome === 'entered')).toHaveLength(n - 1);
      expect(await countRows(s, 'runs', { org_id: O, run_id: id })).toBe(1);
      expect(await countRows(s, 'run_changes', { org_id: O, run_id: id })).toBe(1);
      expect(await countRows(s, 'request_totals', { org_id: O, request_root_id: id })).toBe(1);
      expect((await rowOf(s, 'runs', { org_id: O, run_id: id }, { attempt_epoch: 'int' }))!.attempt_epoch).toBe(n);
    }
    expect(await runCounts(s, O)).toEqual({ running: 4 });
  }));

  it('the admission gate: a person\'s erasure racing an admission, stepped at every statement of both: no run born after the mark', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    // The organization's first use first: the stepped calls below run in an organization that exists, for a new
    // person each, so N is counted on that same path (on MongoDB the organization's first-use insert is two more
    // statements, a read and an insert, that only its first admission issues).
    await s.admission.admit(agent('warm', 'warm-person'));
    const admN = await statementsOf(r, 'admission.admit', () => s.admission.admit(agent('scratch', 'scratch-a')));
    const eraN = await statementsOf(r, 'owners.beginPersonErasure', () => s.owners.beginPersonErasure({ orgId: O, subjectId: 'scratch-b', erasureId: 'x' }));
    expect(admN).toBeGreaterThan(5);
    expect(eraN).toBeGreaterThan(2);
    const check = async (runId: string, person: string, adm: PromiseSettledResult<unknown>, era: PromiseSettledResult<unknown>) => {
      expect(era.status, String((era as PromiseRejectedResult).reason)).toBe('fulfilled');
      const mark = (await rowOf(s, 'subjects', { org_id: O, subject_id: person }, { state: 'text', erasing_since: 'time' }))!;
      expect(mark.state).toBe('erasing');
      const run = await rowOf(s, 'runs', { org_id: O, run_id: runId }, { created_at: 'time' });
      if (adm.status === 'rejected') {
        expect(adm.reason instanceof RunOwnerDeletedError || adm.reason instanceof OwnerMarkPendingError, String(adm.reason)).toBe(true);
        expect(run).toBeUndefined();
        expect(await countRows(s, 'run_changes', { org_id: O, run_id: runId })).toBe(0);
      } else {
        // Born while the person was not marked: its birth is not later than the mark (the erasure then deletes it).
        expect(run).toBeDefined();
        expect(run!.created_at as number).toBeLessThanOrEqual(mark.erasing_since as number);
      }
    };
    for (let n = 1; n <= admN; n++) {
      const p = `adm-first-${n}`;
      const out = await stepAt(r, 'admission.admit', n, () => s.admission.admit(agent(`ra-${n}`, p)), () => s.owners.beginPersonErasure({ orgId: O, subjectId: p, erasureId: `e-${n}` }));
      expect(out.reachedHold).toBe(true);
      await check(`ra-${n}`, p, out.first, out.second);
    }
    for (let n = 1; n <= eraN; n++) {
      const p = `era-first-${n}`;
      const out = await stepAt(r, 'owners.beginPersonErasure', n, () => s.owners.beginPersonErasure({ orgId: O, subjectId: p, erasureId: `e-${n}` }), () => s.admission.admit(agent(`re-${n}`, p)));
      expect(out.reachedHold).toBe(true);
      await check(`re-${n}`, p, out.second, out.first);
    }
    await s.close();
  });

  it('a primitive\'s first write under 2 and 8 racers births one birth record; the others continue it or lose to it', () => withFreshStore(leg, async (s) => {
    for (const n of [2, 8]) {
      const id = `prim-${n}`;
      const out = await Promise.all(Array.from({ length: n }, () => s.admission.birthIfMissing({ orgId: O, runId: id, caller: user('ann') })));
      expect(out.filter((b) => b.outcome === 'born')).toHaveLength(1);
      expect(out.every((b) => b.outcome === 'born' || b.outcome === 'lost' || b.outcome === 'existed')).toBe(true);
      expect(await countRows(s, 'runs', { org_id: O, run_id: id })).toBe(1);
      expect(await rowOf(s, 'runs', { org_id: O, run_id: id }, { admitted_at: 'time', outcome: 'text', kind: 'text', attempt_epoch: 'int', owner_recorded: 'bool' }))
        .toEqual({ admitted_at: null, outcome: null, kind: null, attempt_epoch: 0, owner_recorded: true });
    }
    // Never admitted: each birth record reads (and is counted) `pending`.
    expect(await runCounts(s, O)).toEqual({ pending: 2 });
    // A run that exists: nothing is written (the feed row keeps its time, no count moves).
    const before = await rowOf(s, 'run_changes', { org_id: O, run_id: 'prim-2' }, { changed_at: 'time' });
    expect(await s.admission.birthIfMissing({ orgId: O, runId: 'prim-2', caller: user('ann') })).toEqual({ outcome: 'existed' });
    expect(await rowOf(s, 'run_changes', { org_id: O, run_id: 'prim-2' }, { changed_at: 'time' })).toEqual(before);
    expect(await runCounts(s, O)).toEqual({ pending: 2 });
  }));

  it('run a swept id again: two such admissions, stepped at every statement of the first, give one run', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await s.admission.admit(agent('warm', 'ann')); // the organization's and the person's first use (see above)
    await s.owners.writeTombstone({ orgId: O, runId: 'scratch', kind: 'swept' });
    const n0 = await statementsOf(r, 'admission.admit', () => s.admission.admit(agent('scratch', 'ann', { tombstonePolicy: 'ignore' })));
    for (let n = 1; n <= n0; n++) {
      const id = `again-${n}`;
      await s.owners.writeTombstone({ orgId: O, runId: id, kind: 'swept' });
      const out = await stepAt(r, 'admission.admit', n, () => s.admission.admit(agent(id, 'ann', { tombstonePolicy: 'ignore' })), () => s.admission.admit(agent(id, 'ann', { tombstonePolicy: 'ignore' })));
      const vals = [out.first, out.second].map((o) => { if (o.status === 'rejected') throw o.reason; return o.value; });
      expect(vals.filter((v) => v.outcome === 'born'), `n=${n}`).toHaveLength(1);
      expect(await countRows(s, 'runs', { org_id: O, run_id: id })).toBe(1);
      expect(await s.owners.checkTombstone({ orgId: O, id })).toEqual({});
    }
    // Without 'ignore' the id is still refused while its tombstone stands.
    await s.owners.writeTombstone({ orgId: O, runId: 'still', kind: 'swept' });
    await expect(s.admission.admit(agent('still', 'ann'))).rejects.toBeInstanceOf(RunSweptError);
    await s.close();
  });

  it('the model choice: N racers write one value, the later ones nothing', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('mc', 'ann'));
    const cands = ['m-0', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7'];
    const out = await Promise.all(cands.map((spec) => s.admission.recordModelChoice({ orgId: O, runId: 'mc', spec, candidates: cands })));
    expect(out.filter((x) => x === 'written')).toHaveLength(1);
    const winner = cands[out.indexOf('written')]!;
    expect(await s.admission.readModelChoice({ orgId: O, runId: 'mc', candidates: cands })).toBe(winner);
  }));
});

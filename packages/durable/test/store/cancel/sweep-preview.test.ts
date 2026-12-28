// THE SWEEP'S PREVIEW (ruling R3) on every store: `cancel.previewSweep` lists exactly what `cancel.sweepRuns` with the same
// input then deletes (same order, same counts), writes nothing, answers the same twice, and is empty after the pass; it is
// refused for a mode it cannot equal; and one pass has ONE clock (a parent a pass settles is judged and dated by the pass).
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { SweepPreviewRefusedError } from '../../../src/store/errors.js';
import { withFreshStore } from '../harness.js';
import { eachLeg } from '../admission/fixture.js';
import { setRunState } from '../admission/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { O, age, child, countRows, rowOf, setFlag } from './fixture.js';

const DAY = 86_400_000;
const ALL = ['ended_at', 'last_activity_at', 'created_at', 'admitted_at'] as const;
const TABLES = ['runs', 'run_details', 'run_tombstones', 'run_changes', 'run_events', 'tool_calls', 'questions', 'run_holds', 'run_waits'];
const rowCounts = async (s: Store) => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await countRows(s, t, { org_id: O })])));
const done = async (s: Store, id: string, ageMs?: number) => { await setRunState(s, O, id, { outcome: 'completed' }); if (ageMs) await age(s, O, id, ageMs, ALL); };

/** Done-old, done-fresh, a suspended old run, a stale parent with a stale child, one with a fresh child, a held old run, a ghost old run. */
async function mixed(s: Store): Promise<void> {
  await admitRun(s, O, 'done-old'); await done(s, 'done-old', 40 * DAY);
  await admitRun(s, O, 'done-fresh'); await done(s, 'done-fresh');
  await admitRun(s, O, 'susp-old'); await setRunState(s, O, 'susp-old', { suspendedCount: 1 }); await age(s, O, 'susp-old', 40 * DAY, ALL);
  await admitRun(s, O, 'dp'); await child(s, O, 'dp.c', 'dp', 'dp'); await done(s, 'dp.c', 40 * DAY); await done(s, 'dp', 40 * DAY);
  await admitRun(s, O, 'dy'); await child(s, O, 'dy.c', 'dy', 'dy'); await done(s, 'dy.c'); await done(s, 'dy', 40 * DAY);
  await admitRun(s, O, 'held-old'); await done(s, 'held-old', 40 * DAY); await setFlag(s, O, 'held-old', 'held_by_owner', true);
  await admitRun(s, O, 'ghost'); await done(s, 'ghost', 40 * DAY); await setFlag(s, O, 'ghost', 'owner_recorded', false);
}

eachLeg('cancel: the retention sweep\'s preview', (leg, it) => {
  for (const [label, extra] of [['default', {}], ['include suspended', { keepSuspended: false }], ['a suspended horizon', { suspendedTtlMs: 10 * DAY }]] as const) {
    it(`preview == the pass (${label}): the same list in the same order and the same counts; twice the same; no row written; empty after the pass`, () => withFreshStore(leg, async (s) => {
      await mixed(s);
      const input = { orgId: O, mode: 'delete' as const, olderThanMs: 30 * DAY, now: Date.now(), ...extra };
      const before = await rowCounts(s);
      const first = await s.cancel.previewSweep(input);
      const second = await s.cancel.previewSweep(input);
      expect(second).toEqual(first);
      expect(await rowCounts(s), 'the preview wrote nothing').toEqual(before);
      const real = await s.cancel.sweepRuns({ ...input, limit: 1000 } as never);
      expect(first.wouldPurge.map((r) => r.runId)).toEqual([...real.purged]);
      expect(first.scanned).toBe(real.scanned);
      expect(first.keptSuspended).toBe(real.keptSuspended);
      expect(first.keptNoTs).toBe(real.keptNoTs);
      expect(first.skippedGhosts ?? []).toEqual([...(real.skippedGhosts ?? [])]);
      // What each is: the stale delegated child goes with its stale parent (children first), a fresh one keeps its parent; the held and the ghost stay in both.
      expect(real.purged).toEqual(expect.arrayContaining(['dp.c', 'dp', 'done-old']));
      expect(real.purged).not.toContain('held-old');
      expect(real.purged).not.toContain('ghost');
      expect(real.purged).not.toContain('done-fresh');
      for (const id of ['dy', 'dy.c']) expect(real.purged, id).not.toContain(id);
      expect(first.skippedGhosts).toEqual(['ghost']);
      expect((await s.cancel.previewSweep(input)).wouldPurge, 'after the pass the preview is empty').toEqual([]);
    }));
  }

  it('a mode the preview cannot equal is refused by name, and nothing is read as an answer', () => withFreshStore(leg, async (s) => {
    await mixed(s);
    await expect(s.cancel.previewSweep({ orgId: O, mode: 'end-first', olderThanMs: DAY } as never)).rejects.toBeInstanceOf(SweepPreviewRefusedError);
  }));

  /** A suspended parent `p` with a suspended delegating call, its delegated child `p.k` completed (or canceled, its cascade PENDING); `unrelated` adds a stale run `u`. */
  async function suspendedParent(s: Store, o: { unrelated: boolean; aged: boolean; parentOutcome?: string; childCanceled?: boolean }) {
    const e = await admitRun(s, O, 'p');
    const c = { callId: 'c-p-d1', toolCallId: 'd1', toolName: 'helper', callAddress: 'p:tool:d1', argsHash: '0000000000000007', sideEffect: false, delegation: true, subjectId: 'ann' };
    const h = await s.toolCalls.takeClaim({ orgId: O, runId: 'p', attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h-d1' } as never);
    if (h.outcome !== 'taken') throw new Error('claim not taken');
    await s.admission.admit({ orgId: O, runId: 'p.k', caller: { kind: 'user', id: 'ann' }, kind: 'agent', startedBy: 'sub_agent', parentRunId: 'p', parentCallId: 'd1', requestRootId: 'p', familyRootId: 'p' } as never);
    await s.toolCalls.askPerson({ orgId: O, runId: 'p', attemptEpoch: e, call: c, pass: 'time-limit', holder: h.holder, kind: 'outcome', needs: 'approve', questionId: 'q-d1', prompt: {}, sentinel: {}, denialReason: 'no' } as never);
    await setRunState(s, O, 'p.k', o.childCanceled ? { outcome: 'canceled', canceled: true } : { outcome: 'completed' });
    if (o.parentOutcome) await setRunState(s, O, 'p', { outcome: o.parentOutcome });
    if (o.unrelated) await admitRun(s, O, 'u');
    if (o.aged) {
      await age(s, O, 'p.k', 2 * DAY, ALL);
      await age(s, O, 'p', 2 * DAY, ['last_activity_at', 'created_at', 'admitted_at']);
      if (o.parentOutcome) await age(s, O, 'p', 0, ['ended_at']); // ended just now: its last activity is stale, its end is not
      if (o.unrelated) await age(s, O, 'u', 2 * DAY, ['last_activity_at', 'created_at', 'admitted_at']);
    }
  }

  for (const unrelated of [false, true]) for (const given of [true, false]) {
    const unended = unrelated ? { keepUnfinished: false } : {}; // `u` has no recorded ending: it goes only when asked for
    it(`ONE CLOCK: a suspended parent, its suspended delegating call and a stale delegated child (include suspended): preview == pass == the child, then its parent${unrelated ? ', and the unrelated stale run' : ''}; no run of them is left — now ${given ? 'given (far future)' : 'not given (rows aged past the horizon)'}`, () => withFreshStore(leg, async (s) => {
      const world = { unrelated, aged: !given };
      const input = { orgId: O, mode: 'delete' as const, olderThanMs: DAY, keepSuspended: false, ...unended, ...(given ? { now: Date.now() + 10 * DAY } : {}) };
      // The preview on one world, the pass on an identical one (the preview of a world never changes it).
      await suspendedParent(s, world);
      const before = await rowCounts(s);
      const preview = await s.cancel.previewSweep(input);
      expect(await rowCounts(s), 'the preview wrote nothing').toEqual(before);
      const real = await s.cancel.sweepRuns({ ...input, limit: 1000 } as never);
      const expected = unrelated ? ['p', 'p.k', 'u'] : ['p', 'p.k']; // both past the horizon: the tree goes whole
      expect([...preview.wouldPurge.map((r) => r.runId)].sort()).toEqual(expected);
      expect(preview.wouldPurge.map((r) => r.runId)).toEqual([...real.purged]);
      expect(real.purged.indexOf('p.k')).toBeLessThan(real.purged.indexOf('p'));
      expect(await countRows(s, 'runs', { org_id: O })).toBe(0);
    }));

    // The one write a pass makes on a run it keeps: a canceled child's PENDING cascade, run before the removal, settles its
    // parent's call, and dates that parent by the pass's own clock.
    it(`ONE CLOCK: the same with the child canceled, its cascade PENDING${unrelated ? ', and the unrelated stale run' : ''}: preview == pass; both keep the parent and the child; the pass leaves the parent with no suspended call — now ${given ? 'given (far future)' : 'not given (rows aged past the horizon)'}`, () => withFreshStore(leg, async (s) => {
      const input = { orgId: O, mode: 'delete' as const, olderThanMs: DAY, keepSuspended: false, ...unended, ...(given ? { now: Date.now() + 10 * DAY } : {}) };
      await suspendedParent(s, { unrelated, aged: !given, childCanceled: true });
      const before = await rowCounts(s);
      const preview = await s.cancel.previewSweep(input);
      expect(await rowCounts(s), 'the preview wrote nothing').toEqual(before);
      const real = await s.cancel.sweepRuns({ ...input, limit: 1000 } as never);
      expect(preview.wouldPurge.map((r) => r.runId)).toEqual([...real.purged]);
      expect(real.purged).toEqual(unrelated ? ['u'] : []);
      expect(await rowOf(s, 'runs', { org_id: O, run_id: 'p' }, { suspended_count: 'int' }), 'the parent is kept and no longer waits on the canceled child').toEqual({ suspended_count: 0 });
    }));
  }

  it('an ENDED parent with a suspended call whose stale delegated child was canceled, its cascade PENDING: the pass settles the call, keeps both, and the parent\'s last activity does not move (PL63a)', () => withFreshStore(leg, async (s) => {
    await suspendedParent(s, { unrelated: false, aged: true, parentOutcome: 'failed', childCanceled: true });
    const at = await rowOf(s, 'runs', { org_id: O, run_id: 'p' }, { last_activity_at: 'text' });
    // The parent ended just now: only the pick of runs that wait past `suspendedTtlMs` takes it up.
    const input = { orgId: O, mode: 'delete' as const, olderThanMs: DAY, suspendedTtlMs: DAY };
    const preview = await s.cancel.previewSweep(input);
    const real = await s.cancel.sweepRuns({ ...input, limit: 1000 } as never);
    expect(preview.wouldPurge.map((r) => r.runId)).toEqual([...real.purged]);
    expect(real.purged, 'a parent that no longer waits is not due, and its tree stays with it').toEqual([]);
    const call = await rowOf(s, 'tool_calls', { org_id: O, call_id: 'c-p-d1' }, { state: 'text' });
    expect(call?.state, 'the call is no longer waiting').not.toBe('suspended');
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'p' }, { last_activity_at: 'text' }), 'the settled call did not date the parent').toEqual(at);
  }));

  it('a held or ghost DESCENDANT: the preview and the pass agree, and neither removes the held or ghost child', () => withFreshStore(leg, async (s) => {
    for (const [flag, col] of [['held', 'held_by_owner'], ['ghost', 'owner_recorded']] as const) {
      const p = `p-${flag}`; const k = `${p}.k`;
      await admitRun(s, O, p); await child(s, O, k, p, p);
      await done(s, k, 40 * DAY); await done(s, p, 40 * DAY);
      await setFlag(s, O, k, col, col === 'owner_recorded' ? false : true);
    }
    const input = { orgId: O, mode: 'delete' as const, olderThanMs: 30 * DAY };
    const preview = await s.cancel.previewSweep(input);
    const real = await s.cancel.sweepRuns({ ...input, limit: 1000 } as never);
    expect(preview.wouldPurge.map((r) => r.runId)).toEqual([...real.purged]);
    expect(preview.skippedGhosts ?? []).toEqual([...(real.skippedGhosts ?? [])]);
    for (const id of ['p-held.k', 'p-ghost.k']) expect(real.purged, id).not.toContain(id);
  }));
});

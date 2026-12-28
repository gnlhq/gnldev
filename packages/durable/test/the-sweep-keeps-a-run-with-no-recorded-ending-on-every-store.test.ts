// The retention sweep deletes ENDED runs. A run whose fate is not known (no recorded ending, waiting, or with an effect a
// person has yet to tell) is kept with its whole tree, however old, and said so in the answer: its rows may be the only
// record of what it did. The sweep used to delete a `running` run that was idle past the horizon, though its worker may
// have died after a payment nobody recorded. It goes by age only on the caller's word for that kind.
//
// Old times are written on the rows (unfinished-runs.ts), never waited for. "Kept" is every column of every row.
import { describe, it, expect } from 'vitest';
import { sweepRuns, previewSweepRuns, createRetentionSweeper, type Storage } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { everything } from './flagged-run.js';
import { DAY, HORIZON, KINDS, OLD, WAITS_OF, unfinishedRig, waitsThroughChild, waitsToBeResumed, type UnfinishedRig } from './unfinished-runs.js';
import { setFlag } from './store/cancel/fixture.js';

const LONG = 900_000;
const rig = (make: () => Promise<Storage>) => unfinishedRig(make);

/** One pass of the public sweep; its preview said exactly what it did, twice the same, and wrote nothing. */
async function pass(r: UnfinishedRig, extra: Record<string, unknown> = {}) {
  const opts = { ...HORIZON, ...extra };
  const before = await everything(r.journal);
  const said = await previewSweepRuns(r.journal, opts);
  expect(await previewSweepRuns(r.journal, opts)).toEqual(said);
  expect(await everything(r.journal)).toEqual(before);
  const did = await sweepRuns(r.journal, opts);
  const { wouldPurge, ...counts } = said;
  const { purged, deletedEntries: _n, ...real } = did;
  expect({ purged: wouldPurge.map((x) => x.runId), ...counts }).toEqual({ purged, ...real });
  return did;
}

describe.each(STORES)('the retention sweep and a run whose fate is not known — %s', (_name, make) => {
  describe.each(KINDS.map((k) => [k.name, k] as const))('%s', (_kind, k) => {
    const report = k.reported === 'unfinished'
      ? { keptSuspended: 0, keptUnfinished: 1, unfinishedRuns: k.open('x').map((o) => o.runId) }
      : { keptSuspended: 1, keptUnfinished: 0, unfinishedRuns: [] };

    it('kept with every row, and reported; an ended run beside it goes', async () => {
      const r = await rig(make);
      await k.make(r, 'x');
      const alone = await everything(r.journal);
      expect(await pass(r)).toMatchObject({ purged: [], ...report });
      expect(await everything(r.journal)).toEqual(alone);
      for (const id of ['a', 'z']) await r.ended(id);
      const kept = await r.rowsOfTree('x');
      expect(await pass(r)).toMatchObject({ purged: ['a', 'z'], ...report });
      await r.expectGone('swept', 'a', 'z');
      expect(await r.rowsOfTree('x')).toEqual(kept);
      expect(kept.length).toBeGreaterThan(0);
    });

    it('a pass that ends old runs first (`"end-first"`) does not end it: every row is as it was', async () => {
      const r = await rig(make);
      await k.make(r, 'x');
      const before = await everything(r.journal);
      expect(await r.store.cancel.sweepRuns({ orgId: r.org, ...HORIZON, mode: 'end-first' })).toMatchObject({ ended: [], purged: [], ...report, ...(k.reported === 'suspended' ? { keptSuspended: k.open('x').length + (k.name === 'an ended parent over a child that waits' ? 1 : 0) } : {}) }); // a child that waits is judged by itself too; its ended parent is kept with it, and counted
      expect(await everything(r.journal)).toEqual(before);
    });

    it.each(k.notEnough.map((w) => [Object.keys(w).join(), w] as const))('%s: false alone is not the word for it: kept', async (_w, word) => {
      const r = await rig(make);
      await k.make(r, 'x');
      const before = await everything(r.journal);
      expect((await pass(r, word)).purged).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
    });

    it('with the caller\'s word it goes whole, once it is old enough', async () => {
      const r = await rig(make);
      await k.make(r, 'x');
      const before = await everything(r.journal);
      expect((await pass(r, { ...k.word, olderThanMs: OLD + DAY })).purged).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await pass(r, k.word)).toMatchObject({ purged: k.tree('x'), keptSuspended: 0, keptUnfinished: 0, unfinishedRuns: [] });
      await r.expectGone('swept', ...k.tree('x'));
    });

    it('seven of them in front of five due runs, limit 3: the due ones go in two passes, the seven keep every row', async () => {
      const r = await rig(make);
      for (let n = 0; n < 7; n++) await k.make(r, `a${n}`);
      for (let n = 0; n < 5; n++) await r.ended(`z${n}`);
      const kept = async () => (await everything(r.journal)).filter((l) => /=a\d\b/.test(l));
      const before = await kept();
      const input = { orgId: r.org, ...HORIZON, mode: 'delete', limit: 3 } as const;
      const purged: string[][] = [];
      for (let n = 0; n < 3; n++) {
        const said = await r.store.cancel.previewSweep(input);
        const did = await r.store.cancel.sweepRuns(input);
        expect({ purged: said.wouldPurge.map((x) => x.runId), unfinished: said.unfinishedRuns, more: said.moreUnfinished, waits: said.keptSuspended }).toEqual({ purged: did.purged, unfinished: did.unfinishedRuns, more: did.moreUnfinished, waits: did.keptSuspended });
        purged.push([...did.purged]);
      }
      expect(purged).toEqual([['z0', 'z1', 'z2'], ['z3', 'z4'], []]);
      expect(await kept()).toEqual(before);
    });
  });

  it('the report reads `limit` of them and says there are more; with room for all it names every one', async () => {
    const r = await rig(make);
    for (let n = 0; n < 4; n++) { await r.born(`a${n}`); await r.age(`a${n}`); }
    const at = (limit: number) => r.store.cancel.sweepRuns({ orgId: r.org, ...HORIZON, mode: 'delete', limit });
    expect(await at(3)).toMatchObject({ keptUnfinished: 3, unfinishedRuns: ['a0', 'a1', 'a2'], moreUnfinished: true });
    const all = await at(4);
    expect(all).toMatchObject({ keptUnfinished: 4, unfinishedRuns: ['a0', 'a1', 'a2', 'a3'] });
    expect(all).not.toHaveProperty('moreUnfinished');
  });

  // THE RUNS KEPT BECAUSE THEY WAIT, and what each waits for (`waitingRuns`): `keptSuspended` counts the same runs.
  describe('the runs it keeps because they wait are named, and what each waits for', () => {
    const kind = (name: string) => KINDS.find((k) => k.name === name)!;
    const asleep = (r: UnfinishedRig, id: string) => kind('waiting for a timer').make(r, id);
    const approval = (r: UnfinishedRig, id: string) => kind('waiting for an approval').make(r, id);
    const doubt = (r: UnfinishedRig, id: string) => kind('awaiting a person\'s answer about an effect in doubt').make(r, id);

    it.each(Object.entries(WAITS_OF))('%s: named, with %j; preview and pass say the same', async (name, waitsFor) => {
      const r = await rig(make);
      await kind(name).make(r, 'x');
      const did = await pass(r);
      expect(did).toMatchObject({ keptSuspended: 1, waitingRuns: [{ runId: 'x', waitsFor }] });
      expect(did).not.toHaveProperty('moreWaiting');
    });

    it('suspended with nothing asked and nothing timed: it waits for someone to resume it', async () => {
      const r = await rig(make);
      await waitsToBeResumed(r, 'x');
      const did = await pass(r);
      expect(did).toMatchObject({ keptSuspended: 1, waitingRuns: [{ runId: 'x', waitsFor: ['resume'] }] });
      expect(did).not.toHaveProperty('moreWaiting');
    });

    it('a parent shows what its waiting delegated run waits for (it has nothing of its own: not "resume")', async () => {
      const r = await rig(make);
      await waitsThroughChild(r, 'x');
      const did = await pass(r);
      expect(did).toMatchObject({ keptSuspended: 1, waitingRuns: [{ runId: 'x', waitsFor: ['approval'] }] });
    });

    it('with an effect in doubt come first, though they are the newest and last by id; the rest follow', async () => {
      const r = await rig(make);
      for (const id of ['a0', 'a1']) await approval(r, id);
      await asleep(r, 'a2');
      await doubt(r, 'z');
      await r.age('z', 31 * DAY);
      const did = await pass(r);
      expect(did.keptSuspended).toBe(4);
      expect(did.waitingRuns).toEqual([{ runId: 'z', waitsFor: ['effect'] }, { runId: 'a0', waitsFor: ['approval'] }, { runId: 'a1', waitsFor: ['approval'] }, { runId: 'a2', waitsFor: ['timer'] }]);
    });

    it('more than the bound: those in doubt are still named and `moreWaiting` is true; `keptSuspended` counts them all; preview equals pass', async () => {
      const r = await rig(make);
      for (let n = 0; n < 5; n++) await approval(r, `a${n}`);
      for (const id of ['y', 'z']) await doubt(r, id);
      const input = { orgId: r.org, ...HORIZON, mode: 'delete', limit: 3 } as const;
      const said = await r.store.cancel.previewSweep(input);
      const did = await r.store.cancel.sweepRuns(input);
      expect(did.keptSuspended).toBe(7);
      expect(did.waitingRuns).toEqual([{ runId: 'y', waitsFor: ['effect'] }, { runId: 'z', waitsFor: ['effect'] }, { runId: 'a0', waitsFor: ['approval'] }]);
      expect(did.moreWaiting).toBe(true);
      expect({ n: said.keptSuspended, w: said.waitingRuns, m: said.moreWaiting }).toEqual({ n: 7, w: did.waitingRuns, m: true });
    });

    it('as many in doubt as the bound: only they are named, and more is said for the others', async () => {
      const r = await rig(make);
      await approval(r, 'a0');
      for (const id of ['x1', 'x2', 'x3']) await doubt(r, id);
      const did = await r.store.cancel.sweepRuns({ orgId: r.org, ...HORIZON, mode: 'delete', limit: 3 });
      expect(did.waitingRuns.map((w) => w.runId)).toEqual(['x1', 'x2', 'x3']);
      expect(did.moreWaiting).toBe(true);
    });

    it('as many as the bound and no more: all named, and `moreWaiting` is absent', async () => {
      const r = await rig(make);
      for (const id of ['a0', 'a1']) await approval(r, id);
      await doubt(r, 'z');
      const input = { orgId: r.org, ...HORIZON, mode: 'delete', limit: 3 } as const;
      for (const did of [await r.store.cancel.previewSweep(input), await r.store.cancel.sweepRuns(input)]) {
        expect(did.waitingRuns.map((w) => w.runId)).toEqual(['z', 'a0', 'a1']);
        expect(did).not.toHaveProperty('moreWaiting');
      }
    });

    it('`keepSuspended: false` names none: they go', async () => {
      const r = await rig(make);
      await approval(r, 'x');
      const did = await pass(r, { keepSuspended: false });
      expect(did).toMatchObject({ purged: ['x'], keptSuspended: 0, waitingRuns: [] });
    });
  });

  describe('`moreUnfinished`: there is an unfinished run the sweep did not name', () => {
    const at = (r: UnfinishedRig, limit: number) => r.store.cancel.sweepRuns({ orgId: r.org, ...HORIZON, mode: 'delete', limit });
    const idle = async (r: UnfinishedRig, id: string) => { await r.born(id); await r.age(id); };

    it('absent when every one is named although a held run was kept too (it is not one to name)', async () => {
      const r = await rig(make);
      for (const id of ['a1', 'a2', 'a3', 'h']) await idle(r, id);
      await setFlag(r.store, r.org, 'h', 'held_by_owner', true);
      const did = await at(r, 3);
      expect(did).toMatchObject({ keptUnfinished: 3, unfinishedRuns: ['a1', 'a2', 'a3'], skippedHeld: 1 });
      expect(did).not.toHaveProperty('moreUnfinished');
    });

    it('strict at the limit: as many as the limit is not "more", one more is', async () => {
      const r = await rig(make);
      for (const id of ['a1', 'a2', 'a3']) await idle(r, id);
      expect(await at(r, 3)).not.toHaveProperty('moreUnfinished');
      await idle(r, 'a4');
      expect(await at(r, 3)).toMatchObject({ keptUnfinished: 3, unfinishedRuns: ['a1', 'a2', 'a3'], moreUnfinished: true });
    });

    it('a run of a kept tree counts toward the limit, and is not "more" on its own account', async () => {
      const r = await rig(make);
      for (const id of ['a1', 'a2', 'a3']) await idle(r, id);
      await r.ended('z');
      await r.ended('z.m', { parent: 'z' });
      await r.born('z.m.k', { parent: 'z.m', root: 'z' }); await r.age('z.m.k');
      const at3 = await at(r, 3);
      const at4 = await at(r, 4);
      expect(at3.keptUnfinished).toBe(3);
      expect(at3.moreUnfinished).toBe(true);
      expect(at4.unfinishedRuns).toHaveLength(4);
      expect(at4).not.toHaveProperty('moreUnfinished');
    });
  });

  it('more of them in front than a page of a pick reads: the due run behind them goes in the first pass', async () => {
    const r = await rig(make);
    for (let n = 0; n < 120; n++) { const id = `a${String(n).padStart(3, '0')}`; await r.ended(id); await r.born(`${id}.c`, { parent: id }); await r.age(`${id}.c`); }
    await r.ended('z');
    expect(await r.store.cancel.sweepRuns({ orgId: r.org, ...HORIZON, mode: 'delete', limit: 1 })).toMatchObject({ purged: ['z'] });
    expect(await r.ids()).toHaveLength(240);
  }, LONG);

  it('one that is not old yet is not reported', async () => {
    const r = await rig(make);
    await r.born('young');
    expect(await pass(r)).toMatchObject({ purged: [], keptUnfinished: 0, unfinishedRuns: [] });
  });

  it('it goes by itself once it is canceled and old', async () => {
    const r = await rig(make);
    await r.born('x');
    await r.age('x');
    expect((await pass(r)).unfinishedRuns).toEqual(['x']);
    await r.store.cancel.cancelRun({ orgId: r.org, runId: 'x' });
    await r.age('x', OLD, true);
    expect(await pass(r)).toMatchObject({ purged: ['x'], keptUnfinished: 0, unfinishedRuns: [] });
  });

  it('the periodic sweeper keeps it, and its round names it', async () => {
    const r = await rig(make);
    await r.born('x');
    await r.age('x');
    await r.ended('z');
    const before = await r.rowsOfTree('x');
    const errors: unknown[] = [];
    const sweeper = createRetentionSweeper(r.journal, { sweep: HORIZON, onError: (e: unknown) => errors.push(e) } as never);
    expect(await sweeper.runOnce()).toMatchObject({ purgedRuns: 1, unfinishedRuns: ['x'] });
    expect(errors).toEqual([]);
    expect(await r.rowsOfTree('x')).toEqual(before);
  });
});

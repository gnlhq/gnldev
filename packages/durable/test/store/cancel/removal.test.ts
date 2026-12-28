// "purge a run" and the retention sweep (plan A6) on every store: only what today's 0.18 suite cannot catch on the new
// store (the owner's decision of 29 Nov 2026): THE TOMBSTONE RULE (an `erased` tombstone for EVERY run an operator's
// purge removes, in flight or not, and none of kind `erased` by a retention sweep: PL118f); the rules today's code does
// not have (the held refusal, THE GHOST SKIP, `"end-first"`, a birth record's direct delete with its child rows and the
// pick's whole condition, the orphan `run_details` sweep, the fence conversion, no deletion subtracts a counter: B21);
// THE WINDOW'S ROW AT A REMOVAL, one case per row 3.1–4.3 of the design's table against today's column (1); and the
// KNOWN LIMITS K1 and K2 pinned as today's behaviour (not promises), so that a later fix is seen.
import { expect } from 'vitest';
import { RunHeldByOwnerError } from '../../../src/store/errors.js';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import { eachLeg, runCounts } from '../admission/fixture.js';
import { stats } from '../endings/fixture.js';
import { ANN, admitRun, claimed, facts, hash, took, wcall, xreq, xrun, xthr } from '../tool-calls/window-fixture.js';
import { argsHashOf, seedSource } from '../lineage/fixture.js';
import { NONE_LEFT, O, TREE, age, child, countRows, leftRows, orphan, rowOf, setFlag, setRunState, tombOf, tree } from './fixture.js';

const H = 3_600_000;
const SWEEP = { olderThanMs: 60_000, tombstoneTtlMs: 86_400_000 } as const;
const sweep = (s: Store, extra: Record<string, unknown> = {}) => s.cancel.sweepRuns({ orgId: O, ...SWEEP, ...extra });
const ended = async (s: Store, runId: string) => { await setRunState(s, O, runId, { outcome: 'completed' }); await age(s, O, runId, H, ['ended_at', 'last_activity_at', 'created_at']); };
const row = (s: Store, k: ReturnType<typeof xreq>) => s.toolCalls.readWindow({ orgId: O, key: k });

/** A windowed call of `runId` that took `key` and, unless `open`, ended it `succeeded`. */
async function windowed(s: Store, runId: string, e: number, t: string, key: ReturnType<typeof xreq>, open = false): Promise<void> {
  const c = wcall(runId, e, t);
  const st = await took(s, c, key, { orgId: O });
  if (!open) await s.toolCalls.endWindow({ orgId: O, call: c, key, owner: ANN, stamp: st, ending: { state: 'succeeded', result: { ok: t }, argsHash: key.digest } });
}

eachLeg('cancel: purge a run and retention', (leg, it) => {
  it('THE TOMBSTONE RULE: an operator\'s purge writes `erased` for EVERY run it removes, children first, in flight or completed; no row is left and no id is born again', () => withFreshStore(leg, async (s) => {
    const e = await tree(s, O);
    await claimed(s, O, 'p.c1', e['p.c1']!, facts('p.c1', 't1'));
    await setRunState(s, O, 'p.c1.g', { outcome: 'completed' });
    const out = await s.cancel.purgeRun({ orgId: O, runId: 'p', allowUnfinished: true });
    expect(out.deleted).toEqual(['p.c1.g', 'p.c1', 'p.c2', 'p.t', 'p']);
    for (const id of TREE) expect(await tombOf(s, O, id)).toBe('erased');
    expect(await leftRows(s, O, TREE)).toEqual(NONE_LEFT);
    // The status counts: every run's count taken back (the fixture's direct `failed` moved none, so the sum is the test).
    expect(Object.values(await runCounts(s, O)).reduce((a, b) => a + b, 0)).toBe(0);
    await expect(admitRun(s, O, 'p.c1')).rejects.toThrow();
    await expect(admitRun(s, O, 'p', { tombstonePolicy: 'ignore' })).rejects.toThrow();
  }));

  it('a retention sweep writes `swept`, never `erased`, and subtracts no counter (B21); the swept id passes under `tombstonePolicy: \'ignore\'`', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e });
    const before = await stats(s, O);
    await age(s, O, 'r1', H, ['ended_at', 'last_activity_at', 'created_at']);
    expect((await sweep(s)).purged).toEqual(['r1']);
    expect(await tombOf(s, O, 'r1')).toBe('swept');
    expect(await stats(s, O)).toEqual(before);
    expect(await countRows(s, 'org_usage', { org_id: O })).toBeGreaterThanOrEqual(0);
    await expect(admitRun(s, O, 'r1')).rejects.toThrow();
    await admitRun(s, O, 'r1', { tombstonePolicy: 'ignore' });
  }));

  it('asked for the unfinished too, `"end-first"` ends a never-ended run past the horizon (the flag by retention, its cascade) and a later pass deletes it; `"delete"` deletes it at once', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'old');
    await child(s, O, 'old.c', 'old', 'old');
    await age(s, O, 'old', H);
    const first = await sweep(s, { keepUnfinished: false });
    expect(first).toMatchObject({ ended: ['old'], purged: [] });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'old' }, { outcome: 'text', canceled_by: 'text', cancel_reason: 'json' })).toEqual({ outcome: 'canceled', canceled_by: 'retention', cancel_reason: { json: { kind: 'abandoned', by: 'retention' } } });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'old.c' }, { canceled_by: 'text' })).toEqual({ canceled_by: 'parent' });
    for (const id of ['old', 'old.c']) await age(s, O, id, H, ['ended_at', 'last_activity_at', 'created_at']);
    expect((await sweep(s)).purged).toEqual(['old.c', 'old']);
    await admitRun(s, O, 'gone');
    await age(s, O, 'gone', H);
    expect(await sweep(s, { mode: 'delete', keepUnfinished: false })).toMatchObject({ ended: [], purged: ['gone'] });
  }));

  it('a held run: the purge is refused before anything is deleted (the owner named), and retention leaves it out; THE GHOST SKIP names an unstamped run', () => withFreshStore(leg, async (s) => {
    await tree(s, O);
    await setFlag(s, O, 'p.c2', 'held_by_owner', true);
    await expect(s.cancel.purgeRun({ orgId: O, runId: 'p' })).rejects.toBeInstanceOf(RunHeldByOwnerError);
    expect(await countRows(s, 'runs', { org_id: O })).toBe(5);
    for (const id of ['p.c1.g', 'p.c1', 'p.c2', 'p']) await ended(s, id); // every run of the tree is due: only the hold keeps it
    await admitRun(s, O, 'ghost');
    await setFlag(s, O, 'ghost', 'owner_recorded', false);
    await ended(s, 'ghost');
    expect(await sweep(s)).toMatchObject({ purged: [], skippedHeld: 1, skippedGhosts: ['ghost'] });
    expect(await countRows(s, 'runs', { org_id: O })).toBe(6);
    await setFlag(s, O, 'p.c2', 'held_by_owner', false);
    expect((await s.cancel.purgeRun({ orgId: O, runId: 'p', allowUnfinished: true })).deleted).toHaveLength(5); // `p.t` is still running
  }));

  it('a fork\'s birth record past the horizon goes with its copied rows; one that ran inside the horizon stays (PL61b, PL62d, PL64e)', () => withFreshStore(leg, async (s) => {
    await seedSource(s, O);
    for (const f of ['f1', 'f2']) await s.lineage.forkRun({ orgId: O, sourceRunId: 'src', step: 1, newRunId: f, argsHashOf });
    await age(s, O, 'f1', H);
    await age(s, O, 'f2', H, ['created_at']);
    expect((await sweep(s)).purged).toEqual(['f1']);
    expect(await leftRows(s, O, ['f1'])).toEqual(NONE_LEFT);
    expect(await tombOf(s, O, 'f1')).toBe('swept');
    expect(await countRows(s, 'tool_calls', { org_id: O, run_id: 'f2' })).toBe(2);
  }));

  it('THE ORPHAN `run_details` SWEEP: an old row with no run goes, with no tombstone; a young one stays', () => withFreshStore(leg, async (s) => {
    await orphan(s, O, 'o-old', H);
    await orphan(s, O, 'o-new', 0);
    expect((await sweep(s)).orphans).toBe(1);
    expect(await countRows(s, 'run_details', { org_id: O, run_id: 'o-old' })).toBe(0);
    expect(await countRows(s, 'run_details', { org_id: O, run_id: 'o-new' })).toBe(1);
    expect(await tombOf(s, O, 'o-old')).toBeUndefined();
  }));

  it('the tombstone sweep: an expired row goes; an `erased` row older than the horizon becomes `swept` (PL52a)', () => withFreshStore(leg, async (s) => {
    await s.owners.writeTombstone({ orgId: O, runId: 'gone', kind: 'swept', ttlMs: 1 });
    await s.owners.writeTombstone({ orgId: O, runId: 'fenced', kind: 'erased' });
    await new Promise((r) => setTimeout(r, 20));
    expect(await s.cancel.sweepTombstones({ orgId: O, olderThanMs: 5 })).toEqual({ tombstonesSwept: 1, fencesSwept: 1 });
    expect(await tombOf(s, O, 'gone')).toBeUndefined();
    expect(await tombOf(s, O, 'fenced')).toBe('swept');
  }));

  // THE WINDOW'S ROW AT A REMOVAL: rows 3.1–3.3 (an operator's purge) and 4.1–4.3 (retention), today's column (1).
  for (const event of ['purge', 'sweep'] as const) {
    const n = event === 'purge' ? 3 : 4;
    /** `tree`: what the sweep takes with it, each past the horizon, children first. */
    const remove = async (s: Store, runId: string, root = false, tree: readonly string[] = [runId]) => {
      if (event === 'purge') { await s.cancel.purgeRun({ orgId: O, runId, allowUnfinished: true }); return; }
      if (root) { for (const id of ['p', 'p.c']) await age(s, O, id, H); await sweep(s, { mode: 'delete', keepUnfinished: false }); return; }
      for (const id of tree) await ended(s, id);
      expect((await sweep(s)).purged).toEqual(tree);
    };
    it(`row ${n}.1: the request rooted at the removed run (SCOPE GONE): its ROW deleted, \`running\` included`, () => withFreshStore(leg, async (s) => {
      const e = await admitRun(s, O, 'p');
      const ec = await child(s, O, 'p.c', 'p', 'p');
      await windowed(s, 'p', e, 'w1', xreq('p', hash(1)), true);
      await windowed(s, 'p.c', ec, 'w2', xreq('p', hash(2)));
      await remove(s, 'p', true);
      expect(await row(s, xreq('p', hash(1)))).toBeUndefined();
      expect(await row(s, xreq('p', hash(2)))).toBeUndefined();
    }));
    it(`row ${n}.2: a request rooted elsewhere: the ROW the removed sub-agent EXECUTED deleted, one it did not left`, () => withFreshStore(leg, async (s) => {
      const e = await admitRun(s, O, 'p');
      // A sweep takes a tree by its top: here `m`, whose own parent has no row, so the request's root `p` is outside it.
      if (event === 'sweep') await child(s, O, 'm', 'gone', 'p');
      const ec = await child(s, O, 'p.c', event === 'sweep' ? 'm' : 'p', 'p');
      await windowed(s, 'p.c', ec, 'w2', xreq('p', hash(2)));
      await windowed(s, 'p', e, 'w3', xreq('p', hash(3)));
      await remove(s, 'p.c', false, ['p.c', 'm']);
      expect(await row(s, xreq('p', hash(2)))).toBeUndefined();
      expect(await row(s, xreq('p', hash(3)))).toMatchObject({ state: 'succeeded' });
    }));
    it(`row ${n}.3: a thread ROW and a cross-run ROW the removed run executed are left untouched`, () => withFreshStore(leg, async (s) => {
      await admitRun(s, O, 'p');
      const ec = await child(s, O, 'p.c', 'p', 'p');
      await windowed(s, 'p.c', ec, 'w4', xthr('th-1', hash(4)));
      await windowed(s, 'p.c', ec, 'w5', xrun(hash(5)));
      await remove(s, 'p.c', false, ['p.c', 'p']);
      expect(await row(s, xthr('th-1', hash(4)))).toMatchObject({ state: 'succeeded' });
      expect(await row(s, xrun(hash(5)))).toMatchObject({ state: 'succeeded' });
    }));
  }

  /** c1 executed attempt 1 of a request-window call and failed plainly; c2 took the ROW over (and, for K2, succeeded). */
  async function takeover(s: Store, succeed: boolean): Promise<ReturnType<typeof xreq>> {
    await admitRun(s, O, 'p');
    const e1 = await child(s, O, 'p.c1', 'p', 'p');
    const e2 = await child(s, O, 'p.c2', 'p', 'p');
    const k = xreq('p', hash(6));
    const a = await took(s, wcall('p.c1', e1, 'C1'), k, { orgId: O });
    await s.toolCalls.endWindow({ orgId: O, call: wcall('p.c1', e1, 'C1'), key: k, owner: ANN, stamp: a, ending: { state: 'failed', error: 'x', attempts: 1, sideEffect: false } });
    const f = (await row(s, k))!;
    const b = await s.toolCalls.takeWindow({ orgId: O, call: wcall('p.c2', e2, 'C2'), key: k, owner: ANN, holdId: 'h2', claimTtlMs: 60_000, over: { rev: f.rev, takeover: true, attempts: 1 } });
    if (b.outcome !== 'taken') throw new Error(`not taken: ${b.outcome}`);
    if (succeed) await s.toolCalls.endWindow({ orgId: O, call: wcall('p.c2', e2, 'C2'), key: k, owner: ANN, stamp: b.stamp, ending: { state: 'succeeded', result: 2, argsHash: k.digest } });
    expect(await row(s, k)).toMatchObject({ state: succeed ? 'succeeded' : 'running' });
    return k;
  }
  it('KNOWN LIMIT K1 (today\'s behaviour, not a promise): the removal of a run that executed an earlier attempt deletes THE ROW under another run\'s live body', () => withFreshStore(leg, async (s) => {
    const k = await takeover(s, false);
    await s.cancel.purgeRun({ orgId: O, runId: 'p.c1', allowUnfinished: true });
    expect(await row(s, k)).toBeUndefined();
  }));
  it('KNOWN LIMIT K2 (today\'s behaviour, not a promise): the removal of a run whose attempt failed deletes the success another run wrote since', () => withFreshStore(leg, async (s) => {
    const k = await takeover(s, true);
    await s.cancel.purgeRun({ orgId: O, runId: 'p.c1', allowUnfinished: true });
    expect(await row(s, k)).toBeUndefined();
  }));
});

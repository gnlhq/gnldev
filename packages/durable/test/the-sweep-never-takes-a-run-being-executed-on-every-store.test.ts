// The retention sweep (`sweepRuns`) never deletes a run being executed. A failed run is entered again under its own id,
// so a run whose first ending is long past the horizon may be running now: the sweep used to pick it by that ending and
// delete its rows under the running attempt (its result lost, its next write refused), its run lock held or not.
//
//   - a run entered again has no ending: it is kept, and its NEW ending's time decides when it goes;
//   - a run whose lock or lease is held is kept; a run and its delegated descendants go together or not at all while one
//     of them is executing; a removal that is refused writes nothing (the caller's lock row included);
//   - what nobody runs still goes, and the preview lists exactly the runs the sweep deletes;
//   - a sweep racing an entry of the same run is one of two clean ends: kept whole, or deleted whole and the entry refused.
//
// ORDER, NOT TIMING: a run is held inside its work by a latch, a race by a transaction held before its commit
// (flagged-run.ts) or before it begins (below). Old times are written on the column, on the store's own clock.
import { describe, it, expect } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import {
  createGnl, toJournal, runDurable, sweepRuns, previewSweepRuns, purgeRun, acquireRunLock, completeRunOnStore, type Storage,
} from '../src/index.js';
import { RunSweptError } from '../src/errors.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { createMockModel, finalTextResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { ENTRY, SWEEP, everything, holdBeforeCommit, rowsOfRun, runRow, watchWrites } from './flagged-run.js';
import { setFlag, tombOf } from './store/cancel/fixture.js';
import { setAgo } from './store/queue/fixture.js';

const DAY = 86_400_000;
const HORIZON = { olderThanMs: 30 * DAY };
const OLD = 40 * DAY;
const ABANDONED = { keepUnfinished: false };
const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };

const KINDS = ['agent', 'agent with a run lock', 'agent of the registry', 'workflow', 'network'] as const;
type Kind = (typeof KINDS)[number];

/** Holds the `nth` transaction labelled `label` BEFORE it begins: nothing of it is read or locked yet, on any store. */
async function holdBeforeBegin(given: object, label: string, nth = 1) {
  const engine = engineOf((await scopeOf(given, 'sweep-test')).store) as unknown as { transaction(fn: unknown, o?: { label?: string }): Promise<unknown> };
  const transaction = engine.transaction.bind(engine);
  const l = latch();
  let seen = 0;
  engine.transaction = async (fn, o) => {
    if (o?.label === label && ++seen === nth) { l.enter(); await l.opened; }
    return transaction(fn, o);
  };
  return { reached: l.entered, go: l.open };
}

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'sweep-test');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const writes = await watchWrites(journal);
  const st = { fail: false, gate: undefined as ReturnType<typeof latch> | undefined, worked: 0 };
  const work = async () => {
    st.worked++;
    if (st.gate) { st.gate.enter(); await st.gate.opened; }
    if (st.fail) throw new Error('declined');
  };
  const model = createMockModel(async () => { await work(); return finalTextResult('out'); });
  const router = createMockModel(async () => { await work(); return finalTextResult(JSON.stringify({ action: 'final', answer: 'out' })); });
  const w = workflow().then(step('s', async () => { await work(); return 'out'; }));
  const gnl = createGnl({ storage, agents: { a: { model } }, workflows: { w }, networks: { n: { router, agents: ['a'] } } } as never) as any;
  const go = (kind: Kind, runId = 'x', more: Record<string, unknown> = {}): Promise<unknown> => {
    if (kind === 'agent') return runDurable({ runId, journal, model, prompt: 'p', ...more } as never);
    if (kind === 'agent with a run lock') return runDurable({ runId, journal, model, prompt: 'p', lock: { owner: 'me', ttlMs: 60_000 }, ...more } as never);
    if (kind === 'agent of the registry') return gnl.run('a', { runId, prompt: 'p', ...more });
    if (kind === 'workflow') return gnl.runWorkflow('w', {}, { runId, ...more });
    return gnl.runNetwork('n', { runId, task: 't', ...more });
  };
  /** A run's times moved into the past: its ending's (when it has one) and its last activity's. */
  const age = async (runId: string, ms = OLD, cols: string[] = ['ended_at', 'last_activity_at']) => {
    for (const c of cols) await setAgo(store, 'runs', { org_id: org, run_id: runId }, c, ms);
  };
  const fail = async (kind: Kind, runId = 'x') => { st.fail = true; await expect(go(kind, runId)).rejects.toThrow('declined'); st.fail = false; };
  /** A run that failed `OLD` ago. */
  const failedLongAgo = async (kind: Kind, runId = 'x') => { await fail(kind, runId); await age(runId); };
  /** Enters the run and returns once its work is entered: `end` lets it finish and gives its result. */
  const enter = async (kind: Kind, runId = 'x') => {
    const gate = latch();
    st.gate = gate;
    const p = go(kind, runId);
    p.catch(() => undefined);
    await Promise.race([gate.entered, p]);
    st.gate = undefined;
    await writes.atRest(); // the events of its start are written: what a caller reads next is the store as the attempt left it
    return { end: () => { gate.open(); return p; } };
  };
  /** `more`: `ABANDONED` takes the runs with no recorded ending by their age too; one being executed is kept all the same. */
  const sweep = async (more = {}) => (await sweepRuns(journal, { ...HORIZON, ...more })).purged;
  const preview = async (more = {}) => (await previewSweepRuns(journal, { ...HORIZON, ...more })).wouldPurge.map((r) => r.runId);
  /** The expiry of a run's hold moved into the past: its holder is gone. */
  const expire = (runId: string) => setAgo(store, 'run_holds', { org_id: org, run_id: runId }, 'expires_at', DAY);
  /** Every row that names the run in any column. */
  const naming = async (runId: string) => (await everything(journal)).filter((l) => l.slice(l.indexOf('|') + 1).split(' ¦ ').some((c) => c.endsWith(`=${runId}`)));
  /** A delegated child admitted under `parent`: `running`, active now. Its attempt. */
  const delegated = async (runId: string, parent: string, root = parent): Promise<number> =>
    (await store.admission.admit({ orgId: org, runId, caller: { kind: 'unknown' }, kind: 'agent', startedBy: 'sub_agent', entityName: 'a', parentRunId: parent, requestRootId: root, familyRootId: root })).attemptEpoch;
  return { storage, journal, store, org, st, gnl, go, age, fail, failedLongAgo, enter, sweep, preview, expire, naming, delegated };
}

describe.each(STORES)('the retention sweep and a run being executed — %s', (_name, make) => {
  describe.each(KINDS)('%s', (kind) => {
    it('failed long ago, run again and executing: kept with every row, and it completes; its new ending decides when it goes', async () => {
      const r = await rig(make);
      await r.failedLongAgo(kind);
      const again = await r.enter(kind);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'running', status: 'running', ended_at: null });
      const before = await everything(r.journal);
      expect(await rowsOfRun(r.journal, 'x')).not.toEqual([]);
      expect(await r.preview()).toEqual([]);
      expect(await r.sweep()).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await again.end();
      expect(r.st.worked).toBe(2);
      const ended = (await runRow(r.journal, 'x'))!;
      expect(ended).toMatchObject({ outcome: 'completed', status: 'completed' });
      expect(ended.ended_at).not.toBeNull();

      // The new ending's time, not the first one's, and not the last activity's.
      await r.age('x', OLD, ['last_activity_at']);
      expect(await r.sweep()).toEqual([]);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed' });
      await r.age('x', 29 * DAY, ['ended_at']);
      expect(await r.sweep()).toEqual([]);
      await r.age('x', 31 * DAY, ['ended_at']);
      expect(await r.preview()).toEqual(['x']);
      expect(await r.sweep()).toEqual(['x']);
      expect(await r.naming('x')).toEqual([]);
    });

    it('run again and failed again: the second ending decides', async () => {
      const r = await rig(make);
      await r.failedLongAgo(kind);
      await r.fail(kind);
      expect(await r.sweep()).toEqual([]);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'failed', status: 'failed' });
      await r.age('x');
      expect(await r.sweep()).toEqual(['x']);
    });

    it('the sweep picked it, then it is entered again before the removal begins: kept with every row, and it completes', async () => {
      const r = await rig(make);
      await r.failedLongAgo(kind);
      const removal = await holdBeforeBegin(r.journal, 'cancel.removeRun');
      const swept = r.sweep();
      await removal.reached;
      const again = await r.enter(kind);
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await again.end();
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed', status: 'completed' });
    });

    it('the entry holds the row first: the sweep keeps the run, and it completes', async () => {
      const r = await rig(make);
      await r.failedLongAgo(kind);
      const gate = latch(); // the new attempt's work waits until the sweep has answered
      r.st.gate = gate;
      const race = await holdBeforeCommit(r.journal, 'admitRun', SWEEP);
      const again = r.go(kind);
      again.catch(() => undefined);
      await race.held;
      const swept = r.sweep();
      await race.behind(swept); // it answers without waiting for the held row, or (one connection) asks first
      race.release();
      expect(await swept).toEqual([]);
      gate.open();
      await again;
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed', status: 'completed', canceled_at: null });
      expect(r.st.worked).toBe(2);
    });

    it('the sweep holds the row first: the run is deleted whole and the entry is refused as swept, its work never entered', async () => {
      const r = await rig(make);
      await r.failedLongAgo(kind);
      const race = await holdBeforeCommit(r.journal, 'cancel.removeRun', ENTRY);
      const swept = r.sweep();
      await race.held;
      const again = r.go(kind).then(() => 'ran', (e: unknown) => e);
      await race.asked;
      race.release();
      expect(await swept).toEqual(['x']);
      expect(await again).toBeInstanceOf(RunSweptError);
      expect(r.st.worked).toBe(1);
      expect(await r.naming('x')).toEqual([]);
      expect(await tombOf(r.store, r.org, 'x')).toBe('swept');
    });
  });

  describe('a run whose lock or lease is held', () => {
    it('failed long ago, its lock held by a caller about to enter: kept, the lock still the caller\'s; deleted once it is released', async () => {
      const r = await rig(make);
      await r.failedLongAgo('agent');
      const lock = (await acquireRunLock(r.journal, 'x', 'me', 60_000))!;
      const before = await everything(r.journal);
      expect(await r.preview()).toEqual([]);
      expect(await r.sweep()).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await lock.renew(60_000)).toBe(true);
      await lock.release();
      expect(await r.preview()).toEqual(['x']);
      expect(await r.sweep()).toEqual(['x']);
      expect(await r.naming('x')).toEqual([]);
    });

    it('the lock is taken after the sweep picked the run: kept, the lock still the caller\'s', async () => {
      const r = await rig(make);
      await r.failedLongAgo('agent');
      const removal = await holdBeforeBegin(r.journal, 'cancel.removeRun');
      const swept = r.sweep();
      await removal.reached;
      const lock = (await acquireRunLock(r.journal, 'x', 'me', 60_000))!;
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await lock.renew(60_000)).toBe(true);
      await lock.release();
    });

    it('its lease held: kept; its holder gone (expired): deleted with the lease\'s row', async () => {
      const r = await rig(make);
      await r.failedLongAgo('agent');
      expect(await r.store.admission.takeHold({ orgId: r.org, runId: 'x', kind: 'lease', owner: 'worker', token: 't', ttlMs: 60_000, takeover: 'never' } as never)).toBe('taken');
      const before = await everything(r.journal);
      expect(await r.preview()).toEqual([]);
      expect(await r.sweep()).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await r.expire('x');
      expect(await r.preview()).toEqual(['x']);
      expect(await r.sweep()).toEqual(['x']);
      expect(await r.naming('x')).toEqual([]);
    });
  });

  describe('a parent past the horizon and its delegated descendants', () => {
    it('a child executing: both kept; the child ended and old: both go, the child first', async () => {
      const r = await rig(make);
      await r.fail('agent', 'p');
      const epoch = await r.delegated('p.c', 'p');
      await r.age('p');
      const before = await everything(r.journal);
      expect(await r.preview()).toEqual([]);
      expect(await r.sweep()).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await completeRunOnStore(r.journal, 'p.c', epoch)).toBe('completed');
      await r.age('p.c');
      expect(await r.preview()).toEqual(['p.c', 'p']);
      expect(await r.sweep()).toEqual(['p.c', 'p']);
      expect([...await r.naming('p'), ...await r.naming('p.c')]).toEqual([]);
    });

    it('a grandchild executing: the whole tree kept', async () => {
      const r = await rig(make);
      await r.fail('agent', 'p');
      const epoch = await r.delegated('p.c', 'p');
      await r.delegated('p.c.g', 'p.c', 'p');
      expect(await completeRunOnStore(r.journal, 'p.c', epoch)).toBe('completed');
      await r.age('p');
      await r.age('p.c');
      const before = await everything(r.journal);
      expect(await r.preview()).toEqual([]);
      expect(await r.sweep()).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
    });

    it('a child idle past the horizon but its lock held: both kept; released: both go', async () => {
      const r = await rig(make);
      await r.fail('agent', 'p');
      await r.delegated('p.c', 'p');
      await r.age('p');
      await r.age('p.c', OLD, ['last_activity_at']);
      const lock = (await acquireRunLock(r.journal, 'p.c', 'me', 60_000))!;
      const before = await everything(r.journal);
      expect(await r.sweep(ABANDONED)).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await lock.release();
      expect((await r.sweep(ABANDONED)).sort()).toEqual(['p', 'p.c']);
    });

    it('a failed child entered again after the sweep judged it: both kept', async () => {
      const r = await rig(make);
      await r.fail('agent', 'p');
      await r.delegated('p.c', 'p');
      await r.fail('agent', 'p.c');
      await r.age('p');
      await r.age('p.c');
      const removal = await holdBeforeBegin(r.journal, 'cancel.removeRun');
      const swept = r.sweep();
      await removal.reached;
      const again = await r.enter('agent', 'p.c');
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await again.end();
      expect(await runRow(r.journal, 'p.c')).toMatchObject({ outcome: 'completed' });
      expect(await runRow(r.journal, 'p')).toMatchObject({ outcome: 'failed' });
    });
  });

  describe('a refused removal leaves every row as it was, the lock\'s row included', () => {
    it('retention: the run was entered again without the lock, over the row a gone holder left', async () => {
      const r = await rig(make);
      await r.failedLongAgo('agent');
      await acquireRunLock(r.journal, 'x', 'gone', 60_000);
      await r.expire('x');
      const removal = await holdBeforeBegin(r.journal, 'cancel.removeRun');
      const swept = r.sweep();
      await removal.reached;
      const again = await r.enter('agent');
      const before = await everything(r.journal);
      // The gone holder's row. On a store other processes read, the attempt has a row of its own beside it (`host`: this process runs it).
      expect(before.filter((l) => l.startsWith('run_holds|') && l.includes('run_id=x') && l.includes('kind=lock'))).toHaveLength(1);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await again.end();
    });

    it('an operator\'s purge: an owner took the run after the purge judged it', async () => {
      const r = await rig(make);
      await r.failedLongAgo('agent');
      await acquireRunLock(r.journal, 'x', 'me', 60_000);
      const removal = await holdBeforeBegin(r.journal, 'cancel.removeRun');
      const purged = purgeRun(r.journal, 'x').then(() => 'purged', (e: Error) => e.name);
      await removal.reached;
      await setFlag(r.store, r.org, 'x', 'held_by_owner', true);
      const before = await everything(r.journal);
      removal.go();
      expect(await purged).toBe('RunHeldByOwnerError');
      expect(await everything(r.journal)).toEqual(before);
    });
  });

  it('what nobody runs still goes, what somebody runs stays, and the preview lists the very runs the sweep deletes', async () => {
    const r = await rig(make);
    // Goes: ended long ago; failed long ago; left `running` and idle past the horizon; its holder gone; a tree nobody runs.
    await r.go('agent', 'old-completed'); await r.age('old-completed');
    await r.go('workflow', 'old-workflow'); await r.age('old-workflow');
    await r.failedLongAgo('agent', 'old-failed');
    await r.delegated('abandoned', 'nobody'); await r.age('abandoned', OLD, ['last_activity_at']);
    await r.failedLongAgo('agent', 'old-dead-lock'); await acquireRunLock(r.journal, 'old-dead-lock', 'gone', 60_000); await r.expire('old-dead-lock');
    await r.fail('agent', 'old-parent'); await r.delegated('old-parent.c', 'old-parent'); await r.fail('agent', 'old-parent.c'); await r.age('old-parent'); await r.age('old-parent.c');
    // An earlier version left the first ending's time on a run it entered again: idle since, it is an abandoned run.
    await r.delegated('left-idle', 'nobody'); await r.age('left-idle');
    // Stays: young ones; one executing over an old ending; the same as an earlier version left it; a held one; a parent of an executing child.
    await r.go('agent', 'young-completed');
    await r.fail('agent', 'young-failed');
    await r.failedLongAgo('agent', 'again');
    const again = await r.enter('agent', 'again');
    await r.delegated('left-active', 'nobody'); await r.age('left-active', OLD, ['ended_at']);
    await r.failedLongAgo('agent', 'locked'); const lock = (await acquireRunLock(r.journal, 'locked', 'me', 60_000))!;
    await r.fail('agent', 'parent'); await r.delegated('parent.c', 'parent'); await r.age('parent');
    const goes = ['abandoned', 'left-idle', 'old-completed', 'old-dead-lock', 'old-failed', 'old-parent', 'old-parent.c', 'old-workflow'];
    const stays = ['again', 'left-active', 'locked', 'parent', 'parent.c', 'young-completed', 'young-failed'];

    const before = await everything(r.journal);
    const listed = await r.preview(ABANDONED);
    expect(await everything(r.journal)).toEqual(before);
    const kept = await Promise.all(stays.map((id) => rowsOfRun(r.journal, id)));
    const swept = await r.sweep(ABANDONED);
    expect([...listed].sort()).toEqual(goes);
    expect(swept).toEqual(listed);
    for (const id of goes) expect(await r.naming(id), id).toEqual([]);
    expect(await Promise.all(stays.map((id) => rowsOfRun(r.journal, id)))).toEqual(kept);
    expect(await r.preview(ABANDONED)).toEqual([]);
    expect(await r.sweep(ABANDONED)).toEqual([]);
    await again.end();
    await lock.release();
  });

  describe('the sweep of an old run against the start of a new one', () => {
    /** Attempts of the SQL servers' transactions that were rolled back: a deadlock the retry hid from the caller. MongoDB's write conflicts are ordinary. */
    const rolledBack = (r: Awaited<ReturnType<typeof rig>>) => {
      const e = engineOf(r.store) as unknown as SqlEngine;
      const seen = e.log.observe();
      return () => { seen.stop(); return e.family === 'sql' ? seen.transactions.filter((t) => t.outcome === 'rolled-back').map((t) => t.label) : []; };
    };
    const ORDERS = [['the sweep', 'cancel.removeRun', 'admitRun'], ['the start', 'admitRun', 'cancel.removeRun']] as const;

    it.each(ORDERS)('%s holds its locks first: the old run goes, the new one completes, no transaction is rolled back', async (_first, first, second) => {
      const r = await rig(make);
      await r.failedLongAgo('agent with a run lock', 'k5');
      const conflicts = rolledBack(r);
      const race = await holdBeforeCommit(r.journal, first, second);
      const start = () => r.go('agent with a run lock', 'k6');
      const one = first === 'admitRun' ? start() : r.sweep();
      await race.held;
      const two = first === 'admitRun' ? r.sweep() : start();
      await race.asked;
      race.release();
      const [a, b] = await Promise.all([one, two]);
      expect(first === 'admitRun' ? b : a).toEqual(['k5']);
      expect(conflicts()).toEqual([]);
      expect(await runRow(r.journal, 'k6')).toMatchObject({ outcome: 'completed' });
      expect(await r.naming('k5')).toEqual([]);
    });

    it('many old runs swept while new ones start and some of the old are entered again: each is deleted whole and refused, or kept and completed', async () => {
      const r = await rig(make);
      const old = Array.from({ length: 12 }, (_, i) => `m${String(i * 2).padStart(2, '0')}`);
      const fresh = Array.from({ length: 6 }, (_, i) => `m${String(i * 4 + 1).padStart(2, '0')}`);
      for (const id of old) await r.failedLongAgo('agent with a run lock', id);
      const entered = old.filter((_, i) => i % 2 === 1).reverse();
      const answer = (id: string) => r.go('agent with a run lock', id).then(() => 'completed', (e: Error) => e.name);
      const [purged, again, started] = await Promise.all([r.sweep(), Promise.all(entered.map(answer)), Promise.all(fresh.map(answer))]);
      expect(started).toEqual(fresh.map(() => 'completed'));
      expect(again).toEqual(entered.map((id) => (purged.includes(id) ? 'RunSweptError' : 'completed')));
      for (const id of old) {
        if (purged.includes(id)) expect(await r.naming(id), id).toEqual([]);
        else { expect(entered).toContain(id); expect(await runRow(r.journal, id), id).toMatchObject({ outcome: 'completed' }); }
      }
    });
  });
});

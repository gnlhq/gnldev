// The retention sweep (`sweepRuns`) deletes a run and its delegated descendants WHOLE OR NOT AT ALL. It used to delete a
// tree one run per transaction, children first: a parent entered again between two of them was kept over a child already
// deleted and stayed `running`, a child born after the tree was read lived on under a deleted parent, and a kill left half
// a tree.
//
//   - an entry on any run of the tree comes before the removal (nothing is deleted, and it completes) or after it (it is
//     refused as swept, its work never entered): no third end, and no run is left `running`;
//   - the youngest run of a tree decides when it is due, each by its own time;
//   - a row another transaction holds keeps the tree for a later pass: the removal does not wait for it;
//   - a child is never left under a deleted parent: one born in time keeps the tree, one born too late is refused;
//   - a removal stopped at any statement leaves the tree whole, is named in the sweep's result (`failedTrees`) and not thrown,
//     and the next sweep takes it;
//   - a tree of any depth and width goes in one transaction; a held or unstamped descendant keeps it, and is reported;
//   - the preview says exactly what the sweep does; nobody else's rows are touched.
//
// ORDER, NOT TIMING: a run is held inside its work by a latch, a removal before it begins, before its commit
// (flagged-run.ts), or before a chosen statement (store/faults.ts). Old times are written on the column, on the store's clock.
import { describe, it, expect, vi } from 'vitest';
import {
  createGnl, toJournal, runDurable, sweepRuns, previewSweepRuns, purgeRun, acquireRunLock, completeRunOnStore, withOrg, type Storage,
} from '../src/index.js';
import { RunSweptError } from '../src/errors.js';
import { RunErasedError } from '../src/erasure-fence.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine, SqlTx } from '../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { ENTRY, everything, holdBeforeCommit, runRow, watchWrites } from './flagged-run.js';
import { faultSeams, type FaultMode } from './store/faults.js';
import { runCounts } from './store/admission/fixture.js';
import { setFlag, setRunState, tombOf } from './store/cancel/fixture.js';
import { setAgo } from './store/queue/fixture.js';
import { lockedRead, mongoLockedRead } from '../src/store/sql-helpers.js';
import { hash, took, wcall, xreq, xrun, xthr } from './store/tool-calls/window-fixture.js';

const DAY = 86_400_000;
// The trees born here have no recorded ending: they are asked for, so only what each cell is about keeps them. That a sweep
// keeps them unasked: the-sweep-keeps-a-run-with-no-recorded-ending-on-every-store.test.ts.
const HORIZON = { olderThanMs: 30 * DAY, keepUnfinished: false };
const OLD = 40 * DAY;
const REMOVAL = 'cancel.removeRun';
/** A cell that walks every statement of a removal, or a tree of hundreds: many small operations, on a server each a round trip. */
const LONG = 900_000;
const INJECTED = expect.stringMatching(/^injected fault: /);
const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };

type Engine = { family: string; dialect?: { name: string }; query(...a: unknown[]): Promise<unknown>; transaction(fn: unknown, o?: { label?: string }): Promise<unknown> };

/** Two real trees of the engine: a network and its member's run, an agent and its sub-agent's run. */
const SHAPES = ['network', 'agent'] as const;
type Shape = (typeof SHAPES)[number];
const WHO = ['parent', 'child'] as const;
type Who = (typeof WHO)[number];
/** The parent's and the child's outcomes after an entry that completed: an agent run again replays its failed sub-agent's recorded answer, a network runs its member again. */
const ended = (shape: Shape, who: Who) => (who === 'child' ? ['failed', 'completed'] : ['completed', shape === 'network' ? 'completed' : 'failed']);
/**
 * How an entry of a deleted run is refused: as swept. A delegated run's id is the engine's own (`net:…`), which a caller
 * may continue but never begin: once its row is gone, the public door refuses it by that rule before it asks the store.
 */
const REFUSED: Record<Who, readonly string[]> = { parent: ['RunSweptError'], child: ['RunSweptError', 'RunOwnerMismatchError'] };
interface Tree { readonly shape: Shape; readonly parent: string; readonly child: string }

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'tree-sweep-test');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const engine = engineOf(store) as unknown as Engine;
  const writes = await watchWrites(journal);
  const st = { fail: false, gate: undefined as ReturnType<typeof latch> | undefined, worked: 0 };
  /** The trees whose member has answered: what the router and the parent agent decide by. */
  const answered = new Set<string>();
  const treeIn = (o: unknown): string => /tree-\d+/.exec(JSON.stringify((o as { prompt: unknown }).prompt))![0];
  const work = async () => {
    st.worked++;
    if (st.gate) { st.gate.enter(); await st.gate.opened; }
    if (st.fail) throw new Error('declined');
  };
  const b = createMockModel(async (o) => { await work(); answered.add(treeIn(o)); return finalTextResult('child out'); });
  const router = createMockModel(async (o) => finalTextResult(JSON.stringify(answered.has(treeIn(o)) ? { action: 'final', answer: 'done' } : { action: 'route', agent: 'b', task: treeIn(o) })));
  const lead = createMockModel(async (o) => {
    if (!o.prompt.some((m: { role: string }) => m.role === 'tool')) return toolCallResult('agent_b', 'call_0', { task: treeIn(o) });
    await work();
    return finalTextResult('done');
  });
  const plain = createMockModel(async () => finalTextResult('out'));
  const gnl = createGnl({ storage, agents: { b: { model: b }, lead: { model: lead, agents: ['b'] }, plain: { model: plain } }, networks: { n: { router, agents: ['b'] } } } as never) as any;

  const age = async (runId: string, ms = OLD, cols: string[] = ['ended_at', 'last_activity_at']) => {
    for (const c of cols) await setAgo(store, 'runs', { org_id: org, run_id: runId }, c, ms);
  };
  /** The runs of the store, by id, with what their rows say of the tree. */
  const runs = async (): Promise<Record<string, { outcome: string; parent: string }>> => Object.fromEntries((await everything(journal)).filter((l) => l.startsWith('runs|')).map((l) => {
    const cell = (c: string) => l.slice(5).split(' ¦ ').find((x) => x.startsWith(`${c}=`))!.slice(c.length + 1);
    return [cell('run_id'), { outcome: cell('outcome'), parent: cell('parent_run_id') }];
  }));
  const began = new Map<string, number>();
  const gave = new Map<string, number>();
  const giveBack = store.steps.settleExecution.bind(store.steps);
  (store.steps as { settleExecution: typeof giveBack }).settleExecution = async (i) => { const r = await giveBack(i); if (i.to === 'released') gave.set(i.runId, (gave.get(i.runId) ?? 0) + 1); return r; };
  const goParent = (shape: Shape, id: string): Promise<unknown> => {
    if (shape === 'network') return gnl.runNetwork('n', { runId: id, task: id });
    began.set(id, (began.get(id) ?? 0) + 1);
    return gnl.run('lead', { runId: id, prompt: id });
  };
  const go = (t: Tree, who: Who): Promise<unknown> => (who === 'parent' ? goParent(t.shape, t.parent) : runDurable({ runId: t.child, journal, model: b, prompt: t.parent } as never));
  /**
   * When an execution the executor started ends, its `finally` gives the record back (`steps.settleExecution`, `released`) once,
   * after the caller has its answer; that write locks the run's row. Rows cannot tell a give-back that has not begun from one
   * that is not owed (a holder is already clear by then), so wait for the event: as many give-backs resolved as executions began.
   */
  const settled = async (...ids: string[]) => {
    await vi.waitFor(() => {
      for (const id of ids) {
        const [owed, done] = [began.get(id) ?? 0, gave.get(id) ?? 0];
        if (done < owed) throw new Error(`the give-back of run ${id} is still owed: ${done} resolved of ${owed} executions begun`);
      }
    }, { timeout: 10_000, interval: 25 });
  };
  let made = 0;
  /** A tree whose parent and child both failed `OLD` ago. */
  const failedTree = async (shape: Shape): Promise<Tree> => {
    const parent = `tree-${++made}`;
    st.fail = true;
    await goParent(shape, parent).then(() => { throw new Error('the parent was to fail'); }, () => undefined);
    st.fail = false;
    const mine = Object.entries(await runs()).filter(([id, r]) => id === parent || r.parent === parent);
    expect(mine.map(([, r]) => r.outcome)).toEqual(['failed', 'failed']);
    const child = mine.find(([id]) => id !== parent)![0];
    await settled(parent, child);
    await age(parent);
    await age(child);
    return { shape, parent, child };
  };
  /** Enters a run of the tree and returns once the work is entered: `end` lets it finish. */
  const enter = async (t: Tree, who: Who) => {
    const gate = latch();
    st.gate = gate;
    const p = go(t, who);
    p.catch(() => undefined);
    await Promise.race([gate.entered, p]);
    st.gate = undefined;
    await writes.atRest(); // the events of its start are written: what a caller reads next is the store as the attempt left it
    return { end: () => { gate.open(); return p; } };
  };
  const sweep = async () => (await sweepRuns(journal, HORIZON)).purged;
  /** The same pass, with what it could not delete. */
  const sweepWhole = async () => { const { purged, failedTrees } = await sweepRuns(journal, HORIZON); return { purged, failedTrees }; };
  const preview = async () => (await previewSweepRuns(journal, HORIZON)).wouldPurge.map((r) => r.runId);
  /** Every row that names one of the runs in any column. */
  const naming = async (...ids: string[]) => { const ends = ids.map((id) => `=${id}`); return (await everything(journal)).filter((l) => l.slice(l.indexOf('|') + 1).split(' ¦ ').some((c) => ends.some((e) => c.endsWith(e)))); };
  const outcomes = async (...ids: string[]) => { const all = await runs(); return ids.map((id) => all[id]?.outcome ?? 'none'); };
  /** The tree is gone: no row names it, and each id's tombstone says `swept`. */
  const expectGone = async (...ids: string[]) => {
    // A refused entry gives its `run_holds` row back in a chain after the call returned: wait for those rows by the rows
    // themselves (a hold that never goes stays red), then compare everything as strictly as before.
    const holds = async () => (await naming(...ids)).filter((l) => /^(gnl_)?run_holds\|/.test(l));
    await vi.waitFor(async () => { const held = await holds(); if (held.length) throw new Error(`a hold is still there: ${held.join(' / ')}`); }, { timeout: 10_000, interval: 25 });
    expect(await naming(...ids)).toEqual([]);
    for (const id of ids) expect(await tombOf(store, org, id), id).toBe('swept');
  };
  /** A run admitted by the store as the engine admits a delegated one: `running`, active now. Its attempt. */
  const born = async (runId: string, parent: string | null, root = parent ?? runId, startedBy = 'sub_agent', orgId = org): Promise<number> =>
    (await store.admission.admit({ orgId, runId, caller: { kind: 'unknown' }, kind: 'agent', startedBy: parent === null ? 'direct' : startedBy, entityName: 'b', ...(parent === null ? {} : { parentRunId: parent, requestRootId: root, familyRootId: root }) } as never)).attemptEpoch;
  /** A run of its own that failed. */
  const failedRoot = async (runId: string) => { await born(runId, null); await setRunState(store, org, runId, { outcome: 'failed' }); await setAgo(store, 'runs', { org_id: org, run_id: runId }, 'ended_at', 0); };
  /** `p` with `p.c` with `p.c.g`, and `p.d`: failed, left `running` and idle, completed. All `OLD`. */
  const deep = async (p = 'p') => {
    await failedRoot(p);
    await born(`${p}.c`, p);
    const g = await born(`${p}.c.g`, `${p}.c`, p);
    const d = await born(`${p}.d`, p);
    expect(await completeRunOnStore(journal, `${p}.c.g`, g)).toBe('completed');
    expect(await completeRunOnStore(journal, `${p}.d`, d)).toBe('completed');
    for (const id of [p, `${p}.c.g`, `${p}.d`]) await age(id);
    await age(`${p}.c`, OLD, ['last_activity_at']);
    return [`${p}.c.g`, `${p}.c`, `${p}.d`, p];
  };
  return { storage, journal, store, org, engine, st, gnl, go, age, runs, failedTree, settled, enter, sweep, sweepWhole, preview, naming, outcomes, expectGone, born, failedRoot, deep };
}
type Rig = Awaited<ReturnType<typeof rig>>;

/** Holds the next removal BEFORE it begins: the tree is judged, nothing of it is read or locked by the removal yet. */
function holdRemoval(r: Rig) {
  const transaction = r.engine.transaction.bind(r.engine);
  const l = latch();
  let seen = false;
  r.engine.transaction = async (fn, o) => {
    if (o?.label === REMOVAL && !seen) { seen = true; l.enter(); await l.opened; }
    return transaction(fn, o);
  };
  return { reached: l.entered, go: l.open };
}

/** The repository's fault seams under the store's removals: `arm(n, mode)` acts on statement `n` of the next one. */
function faultyRemovals(r: Rig) {
  const f = faultSeams();
  const real = r.engine as unknown as SqlEngine & MongoEngine;
  const transaction = r.engine.transaction.bind(r.engine);
  // The seams wrap an engine; this one is the store's own with its first `transaction`, so the seams call through to it.
  const base = Object.create(real, { transaction: { value: transaction } });
  const wrapped = f.seams.engine(base) as unknown as Engine;
  let removals = 0;
  r.engine.transaction = (fn, o) => { if (o?.label !== REMOVAL) return transaction(fn, o); removals++; return wrapped.transaction(fn, o); };
  return {
    arm: (n: number, mode: FaultMode) => f.arm({ operation: `tx:${REMOVAL}`, statement: n, mode }),
    fired: () => f.statements.filter((s) => s.fault).length,
    removals: () => removals,
    statements: f.statements,
  };
}

/** Tells when somebody else asks the store for something behind a held transaction: an entry of a run (on SQLite, any statement). */
function whenAsked(r: Rig) {
  const l = latch();
  const { transaction, query } = r.engine;
  const sqlite = r.engine.dialect?.name === 'sqlite';
  r.engine.transaction = (fn, o) => { if (sqlite || (ENTRY as readonly (string | undefined)[]).includes(o?.label)) l.enter(); return transaction.call(r.engine, fn, o); };
  if (sqlite) r.engine.query = (...a) => { l.enter(); return query.call(r.engine, ...a); };
  return { asked: l.entered, stop: () => { r.engine.transaction = transaction; r.engine.query = query; } };
}

/** The SQL servers' transactions rolled back until asked, by label: a deadlock the retry hid from the caller, or a removal that refused. MongoDB's write conflicts are ordinary. */
function rolledBack(r: Rig) {
  const e = engineOf(r.store) as unknown as SqlEngine;
  const seen = e.log.observe();
  return () => { seen.stop(); return e.family === 'sql' ? seen.transactions.filter((t) => t.outcome === 'rolled-back').map((t) => t.label) : []; };
}
/** The one removal refused behind an entry that held the row, when the sweep asked for it. SQLite's sweep waits before it judges the tree, so it asks for none. */
const refusedOnce = (r: Rig) => (r.engine.family === 'sql' && r.engine.dialect!.name !== 'sqlite' ? [REMOVAL] : []);

describe.each(STORES)('the retention sweep and a tree of delegated runs — %s', (name, make) => {
  describe.each(SHAPES)('%s and its delegated run, both failed long ago', (shape) => {
    it('nobody enters it: both go, the child first; the preview says so', async () => {
      const r = await rig(make);
      const t = await r.failedTree(shape);
      expect(await r.preview()).toEqual([t.child, t.parent]);
      expect(await r.sweep()).toEqual([t.child, t.parent]);
      await r.expectGone(t.parent, t.child);
    });

    describe.each(WHO)('the %s entered again', (who) => {
      /** The entry won: what it ran completed, and what it did not run is as it was. */
      const completed = (r: Rig, t: Tree) => r.outcomes(t.parent, t.child).then((o) => expect(o).toEqual(ended(shape, who)));

      it('before the sweep, and executing: the tree is kept with every row, it completes, and later both go', async () => {
        const r = await rig(make);
        const t = await r.failedTree(shape);
        const again = await r.enter(t, who);
        const before = await everything(r.journal);
        expect(await r.preview()).toEqual([]);
        expect(await r.sweep()).toEqual([]);
        expect(await everything(r.journal)).toEqual(before);
        await again.end();
        await completed(r, t);
        await r.settled(t.parent, t.child);
        await r.age(t.parent);
        await r.age(t.child);
        expect(await r.sweep()).toEqual([t.child, t.parent]);
        await r.expectGone(t.parent, t.child);
      });

      it('after the sweep judged the tree, before its removal begins: kept with every row, and it completes', async () => {
        const r = await rig(make);
        const t = await r.failedTree(shape);
        const removal = holdRemoval(r);
        const swept = r.sweep();
        await removal.reached;
        const again = await r.enter(t, who);
        const before = await everything(r.journal);
        removal.go();
        expect(await swept).toEqual([]);
        expect(await everything(r.journal)).toEqual(before);
        await again.end();
        await completed(r, t);
      });

      it('and ended again, all between the judgement and the removal: kept with every row', async () => {
        const r = await rig(make);
        const t = await r.failedTree(shape);
        const removal = holdRemoval(r);
        const swept = r.sweep();
        await removal.reached;
        await r.go(t, who);
        await r.settled(t.parent, t.child);
        await r.age(t.parent);
        await r.age(t.child);
        const before = await everything(r.journal);
        removal.go();
        // Every run is old and nobody executes one: only the attempt says it is not the run the sweep judged.
        expect(await swept).toEqual([]);
        expect(await everything(r.journal)).toEqual(before);
        await completed(r, t);
      });

      it('its entry holds the row first: the tree is kept, and it completes; only a removal that was asked for and refused is rolled back', async () => {
        const r = await rig(make);
        const t = await r.failedTree(shape);
        const gate = latch(); // the new attempt's work waits until the sweep has answered
        r.st.gate = gate;
        const back = rolledBack(r);
        const race = await holdBeforeCommit(r.journal, 'admitRun', REMOVAL);
        const again = r.go(t, who);
        again.catch(() => undefined);
        await race.held;
        const swept = r.sweep();
        // It answers without waiting for the held row (the entering attempt is a living call of this process, so the sweep keeps the tree
        // before it asks for the removal), or asks for the removal first and is refused it (where the entry's row is held).
        const how = await race.behind(swept);
        race.release();
        expect(await swept).toEqual([]);
        gate.open();
        await again;
        expect(back(), how).toEqual(how === 'asked' ? refusedOnce(r) : []);
        await completed(r, t);
      });

      it('the removal holds the rows first: both are deleted, the entry is refused as swept, its work never entered; nothing is rolled back but the entry', async () => {
        const r = await rig(make);
        const t = await r.failedTree(shape);
        const worked = r.st.worked;
        const back = rolledBack(r);
        const race = await holdBeforeCommit(r.journal, REMOVAL, ENTRY);
        const swept = r.sweep();
        await race.held;
        const again = r.go(t, who).then(() => 'completed', (e: Error) => e.name);
        await race.asked;
        race.release();
        expect(await swept).toEqual([t.child, t.parent]);
        expect(REFUSED[who]).toContain(await again);
        expect(back().filter((l) => l !== 'admitRun')).toEqual([]);
        expect(r.st.worked).toBe(worked);
        await r.expectGone(t.parent, t.child);
      });

      it('after the sweep: refused as swept, with nothing written', async () => {
        const r = await rig(make);
        const t = await r.failedTree(shape);
        await r.sweep();
        const before = await everything(r.journal);
        expect(REFUSED[who]).toContain(await r.go(t, who).then(() => 'completed', (e: Error) => e.name));
        // The store's own door, which every entry passes, whoever composed the id.
        await expect(who === 'parent' ? r.born(t.parent, null) : r.born(t.child, t.parent)).rejects.toBeInstanceOf(RunSweptError);
        expect(await everything(r.journal)).toEqual(before);
      });

      it('while the removal waits before each of its statements: the tree goes whole and the entry is refused, or it stays whole and the entry completes', async () => {
        const r = await rig(make);
        const f = faultyRemovals(r);
        const back = rolledBack(r);
        const ends = { swept: 0, kept: 0 };
        for (let n = 1; ; n++) {
          const t = await r.failedTree(shape);
          const at = latch();
          f.arm(n, { kind: 'hold', reached: at.enter, release: at.opened });
          const fired = f.fired();
          const swept = r.sweep();
          await Promise.race([at.entered, swept]);
          if (f.fired() === fired) { expect(await swept).toEqual([t.child, t.parent]); expect(n).toBeGreaterThan(10); break; }
          const other = whenAsked(r);
          const again = r.go(t, who).then(() => 'completed', (e: Error) => e.name);
          await Promise.race([other.asked, again]);
          other.stop();
          at.open();
          const [purged, answer] = await Promise.all([swept, again]);
          if (purged.length) {
            ends.swept++;
            expect(purged, `statement ${n}`).toEqual([t.child, t.parent]);
            expect(REFUSED[who], `statement ${n}`).toContain(answer);
            await r.expectGone(t.parent, t.child);
          } else {
            ends.kept++;
            expect(answer, `statement ${n}`).toBe('completed');
            await completed(r, t);
            await r.settled(t.parent, t.child);
            await r.age(t.parent, 0); // a parent nobody ran is old still: the next sweep is another tree's
          }
        }
        console.log(`[a tree's removal held at each statement] ${name}, ${shape}, ${who}: ${JSON.stringify(ends)}, rolled back ${JSON.stringify(tally(back()))}`);
      }, LONG);
    });
  });

  describe('a child born while its tree is swept', () => {
    it.each([['the parent', 'p'], ['a child of it', 'p.c'], ['a grandchild', 'p.c.g']])('under %s, after the sweep judged the tree: the whole tree is kept with every row; later all go', async (_what, under) => {
      const r = await rig(make);
      const tree = await r.deep();
      await setRunState(r.store, r.org, under, { outcome: 'failed' }); // an ending a run may be entered again after
      await r.age(under);
      const removal = holdRemoval(r);
      const swept = r.sweep();
      await removal.reached;
      const epoch = await r.born('z.new', under, 'p');
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await r.sweep()).toEqual([]); // it is being executed
      expect(await completeRunOnStore(r.journal, 'z.new', epoch)).toBe('completed');
      expect(await r.sweep()).toEqual([]); // it ended just now
      await r.age('z.new');
      expect((await r.sweep()).sort()).toEqual([...tree, 'z.new'].sort());
      await r.expectGone(...tree, 'z.new');
    });

    it('its birth holds the parent first: the tree is kept, and the child lives', async () => {
      const r = await rig(make);
      const tree = await r.deep();
      const race = await holdBeforeCommit(r.journal, 'admitRun', REMOVAL);
      const birth = r.born('p.new', 'p');
      await race.held;
      const swept = r.sweep();
      await race.asked;
      race.release();
      await birth;
      expect(await swept).toEqual([]);
      expect(await r.outcomes(...tree, 'p.new')).toEqual(['completed', 'running', 'completed', 'failed', 'running']);
    });

    it('the removal holds the parent first: the tree goes, and the birth is refused with the parent\'s swept id', async () => {
      const r = await rig(make);
      const tree = await r.deep();
      const race = await holdBeforeCommit(r.journal, REMOVAL, ENTRY);
      const swept = r.sweep();
      await race.held;
      const birth = r.born('p.new', 'p').then(() => 'born', (e: unknown) => e);
      await race.asked;
      race.release();
      expect(await swept).toEqual(tree);
      const refused = await birth;
      expect(refused).toBeInstanceOf(RunSweptError);
      expect((refused as RunSweptError).detail.runId).toBe('p');
      await r.expectGone(...tree);
      expect(await r.naming('p.new')).toEqual([]);
      expect(await tombOf(r.store, r.org, 'p.new')).toBeUndefined();
    });

    it('while the removal waits before each of its statements: born and the tree kept, or the tree gone and the birth refused; never an orphan', async () => {
      const r = await rig(make);
      const f = faultyRemovals(r);
      const ends = { swept: 0, kept: 0 };
      for (let n = 1; ; n++) {
        const p = `s${n}`;
        await r.failedRoot(p); await r.age(p);
        await r.born(`${p}.c`, p); await r.age(`${p}.c`, OLD, ['last_activity_at']);
        const at = latch();
        f.arm(n, { kind: 'hold', reached: at.enter, release: at.opened });
        const fired = f.fired();
        const swept = r.sweep();
        await Promise.race([at.entered, swept]);
        if (f.fired() === fired) { expect(await swept).toEqual([`${p}.c`, p]); expect(n).toBeGreaterThan(10); break; }
        const other = whenAsked(r);
        const birth = r.born(`${p}.new`, p).then(() => 'born', (e: Error) => e.name);
        await Promise.race([other.asked, birth]);
        other.stop();
        at.open();
        const [purged, answer] = await Promise.all([swept, birth]);
        if (purged.length) {
          ends.swept++;
          expect([purged, answer], `statement ${n}`).toEqual([[`${p}.c`, p], 'RunSweptError']);
          expect(await r.naming(p, `${p}.c`, `${p}.new`)).toEqual([]);
        } else {
          ends.kept++;
          expect(answer, `statement ${n}`).toBe('born');
          expect(await r.outcomes(p, `${p}.c`, `${p}.new`), `statement ${n}`).toEqual(['failed', 'running', 'running']);
        }
      }
      console.log(`[a birth while a removal is held at each statement] ${name}: ${JSON.stringify(ends)}`);
    }, LONG);

    it.each(['sub_agent', 'workflow_tool', 'network_step'])('under a parent already swept (%s): refused, nothing written; under a parent the store never held it is born', async (startedBy) => {
      const r = await rig(make);
      await r.failedRoot('p');
      await r.age('p');
      expect(await r.sweep()).toEqual(['p']);
      const before = await everything(r.journal);
      await expect(r.born('late', 'p', 'p', startedBy)).rejects.toBeInstanceOf(RunSweptError);
      expect(await everything(r.journal)).toEqual(before);
      await r.born('other', 'nobody', 'nobody', startedBy);
      expect(await r.outcomes('late', 'other')).toEqual(['none', 'running']);
    });

    it('under a parent an operator purged: refused as erased, nothing written', async () => {
      const r = await rig(make);
      await r.failedRoot('p');
      await purgeRun(r.journal, 'p');
      const before = await everything(r.journal);
      await expect(r.born('late', 'p')).rejects.toBeInstanceOf(RunErasedError);
      expect(await everything(r.journal)).toEqual(before);
    });
  });

  describe('a removal stopped at any statement', () => {
    it.each([['before it is sent', 'throw'], ['after it ran', 'throw-after']] as const)('%s: every row of the tree is as it was, and the next sweep takes it whole', async (_when, kind) => {
      const r = await rig(make);
      const f = faultyRemovals(r);
      for (let n = 1; ; n++) {
        const t = await r.failedTree('network');
        const before = await everything(r.journal);
        const fired = f.fired();
        f.arm(n, { kind });
        const swept = await r.sweepWhole();
        if (f.fired() === fired) { expect(swept).toEqual({ purged: [t.child, t.parent], failedTrees: undefined }); expect(n).toBeGreaterThan(10); break; }
        expect(swept, `statement ${n}`).toEqual({ purged: [], failedTrees: [{ runId: t.parent, runs: 2, reason: INJECTED }] });
        expect(await everything(r.journal), `statement ${n}`).toEqual(before);
        expect(await r.sweep(), `statement ${n}`).toEqual([t.child, t.parent]);
        await r.expectGone(t.parent, t.child);
      }
      expect(Object.values(await runCounts(r.store, r.org)).every((c) => c === 0)).toBe(true);
    }, LONG);

    it('its commit\'s answer is lost: the tree is gone whole, and the next sweep finds nothing', async () => {
      const r = await rig(make);
      const tree = await r.deep();
      const transaction = r.engine.transaction.bind(r.engine);
      r.engine.transaction = async (fn, o) => { const out = await transaction(fn, o); if (o?.label === REMOVAL) throw new Error('answer lost'); return out; };
      expect(await r.sweepWhole()).toEqual({ purged: [], failedTrees: [{ runId: tree.at(-1), runs: tree.length, reason: 'answer lost' }] });
      r.engine.transaction = transaction;
      await r.expectGone(...tree);
      expect(await r.sweep()).toEqual([]);
    });
  });

  describe('the size of a tree', () => {
    it('children of children: all in one transaction, each child before its parent; one of them entered again keeps them all', async () => {
      const r = await rig(make);
      const tree = await r.deep();
      const f = faultyRemovals(r);
      expect(await r.preview()).toEqual(tree);
      await setRunState(r.store, r.org, 'p.c.g', { outcome: 'failed' });
      const removal = holdRemoval(r);
      const swept = r.sweep();
      await removal.reached;
      const epoch = await r.born('p.c.g', 'p.c', 'p');
      expect(epoch).toBe(2);
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await completeRunOnStore(r.journal, 'p.c.g', epoch)).toBe('completed');
      await r.age('p.c.g');
      const already = f.removals();
      expect(await r.sweep()).toEqual(tree);
      expect(f.removals() - already).toBe(1);
      await r.expectGone(...tree);
    });

    it('fifty children go in one transaction of one sweep, also when a pick reads one run only', async () => {
      const r = await rig(make);
      const wide = async (p: string) => {
        await r.failedRoot(p);
        const kids = Array.from({ length: 50 }, (_, i) => `${p}.${String(i).padStart(2, '0')}`);
        for (const k of kids) await r.born(k, p);
        await setAgo(r.store, 'runs', { org_id: r.org }, 'last_activity_at', OLD);
        await r.age(p);
        return [...kids, p];
      };
      const f = faultyRemovals(r);
      const a = await wide('a');
      expect(await r.sweep()).toEqual(a);
      expect(f.removals()).toBe(1);
      const b = await wide('b');
      // The pick's bound counts what it picks, the tops of trees: it never cuts a tree.
      const out = await r.store.cancel.sweepRuns({ orgId: r.org, mode: 'delete', ...HORIZON, limit: 1 });
      expect(out).toMatchObject({ scanned: 1, purged: b });
      expect(f.removals()).toBe(2);
      expect(await r.naming(...a, ...b)).toEqual([]);
    }, LONG);

    it('more children than one read of them names (500): a child born under the last keeps the tree; then all go in one transaction', async () => {
      const r = await rig(make);
      await r.failedRoot('p');
      const kids = Array.from({ length: 505 }, (_, i) => `p.${String(i).padStart(3, '0')}`);
      for (const k of kids) await r.born(k, 'p');
      await setAgo(r.store, 'runs', { org_id: r.org }, 'last_activity_at', OLD);
      await r.age('p');
      const f = faultyRemovals(r);
      const removal = holdRemoval(r);
      const swept = r.sweep();
      await removal.reached;
      await r.born('late', 'p.504', 'p');
      removal.go();
      expect(await swept).toEqual([]);
      expect(Object.keys(await r.runs())).toHaveLength(507);
      await setAgo(r.store, 'runs', { org_id: r.org }, 'last_activity_at', OLD);
      const already = f.removals();
      const t0 = Date.now();
      expect(await r.sweep()).toEqual([...kids.slice(0, 504), 'late', 'p.504', 'p']);
      console.log(`[a tree of 507 runs] ${name}: swept in ${Date.now() - t0} ms`);
      expect(f.removals() - already).toBe(1);
      expect(await r.runs()).toEqual({});
    }, LONG);
  });

  describe('a descendant the sweep must not delete', () => {
    /** The store's own answer, which counts the held ones too; the preview's must say the same. */
    const both = async (r: Rig) => {
      const input = { orgId: r.org, mode: 'delete' as const, ...HORIZON };
      const before = await everything(r.journal);
      const said = await r.store.cancel.previewSweep(input);
      expect(await everything(r.journal)).toEqual(before);
      const did = await r.store.cancel.sweepRuns(input);
      expect(said.wouldPurge.map((x) => x.runId)).toEqual(did.purged);
      const report = (x: typeof said | typeof did) => ({ scanned: x.scanned, skippedHeld: x.skippedHeld, skippedGhosts: x.skippedGhosts ?? [], keptSuspended: x.keptSuspended });
      expect(report(said)).toEqual(report(did));
      return { purged: did.purged, ...report(did) };
    };
    const REASONS = [
      ['held by its owner', 'held_by_owner', true, { skippedHeld: 1, skippedGhosts: [] as string[] }],
      ['of no recorded owner', 'owner_recorded', false, { skippedHeld: 0, skippedGhosts: ['p.c.g'] }],
    ] as const;

    it.each(REASONS)('%s: the whole tree is kept with every row and reported, another tree goes; the preview equals the sweep; then it goes', async (_what, col, v, report) => {
      const r = await rig(make);
      const tree = await r.deep('p');
      const other = await r.deep('q');
      await setFlag(r.store, r.org, 'p.c.g', col, v);
      const kept = await r.naming(...tree);
      expect(await both(r)).toMatchObject({ purged: other, ...report });
      expect(await r.naming(...tree)).toEqual(kept);
      await r.expectGone(...other);
      await setFlag(r.store, r.org, 'p.c.g', col, !v);
      expect(await both(r)).toMatchObject({ purged: tree, skippedHeld: 0, skippedGhosts: [] });
      await r.expectGone(...tree);
    });

    it.each(REASONS)('%s since the sweep judged the tree: kept with every row', async (_what, col, v) => {
      const r = await rig(make);
      await r.deep();
      const removal = holdRemoval(r);
      const swept = r.sweep();
      await removal.reached;
      await setFlag(r.store, r.org, 'p.c.g', col, v);
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
    });

    it('its lock held, by a caller about to enter it, before or after the sweep judged the tree: kept, and the lock is still the caller\'s', async () => {
      const r = await rig(make);
      const tree = await r.deep();
      const first = (await acquireRunLock(r.journal, 'p.c.g', 'me', 60_000))!;
      expect((await both(r)).purged).toEqual([]);
      expect(await first.renew(60_000)).toBe(true);
      await first.release();
      const removal = holdRemoval(r);
      const swept = r.sweep();
      await removal.reached;
      const second = (await acquireRunLock(r.journal, 'p.c.g', 'me', 60_000))!;
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      expect(await second.renew(60_000)).toBe(true);
      await second.release();
      expect((await both(r)).purged).toEqual(tree);
    });

    it('an old child is never taken by itself while its parent is young or executing; it goes with it. A child whose parent has no row goes by its own time', async () => {
      const r = await rig(make);
      await r.failedRoot('young');
      const c = await r.born('young.c', 'young');
      await completeRunOnStore(r.journal, 'young.c', c);
      await r.age('young.c');
      const busy = await r.born('busy', null);
      const k = await r.born('busy.c', 'busy');
      await completeRunOnStore(r.journal, 'busy.c', k);
      await r.age('busy.c');
      await r.born('alone', 'nobody');
      await r.age('alone', OLD, ['last_activity_at']);
      const kept = await r.naming('young', 'young.c', 'busy', 'busy.c');
      expect((await both(r)).purged).toEqual(['alone']);
      expect(await r.naming('young', 'young.c', 'busy', 'busy.c')).toEqual(kept);
      await completeRunOnStore(r.journal, 'busy', busy);
      await r.age('young');
      await r.age('busy');
      expect((await both(r)).purged).toEqual(['busy.c', 'busy', 'young.c', 'young']);
    });
  });

  describe('the youngest run of a tree decides', () => {
    const lists = async (r: Rig, extra: Record<string, unknown> = {}) => {
      const said = (await previewSweepRuns(r.journal, { ...HORIZON, ...extra })).wouldPurge.map((x) => x.runId);
      const did = (await sweepRuns(r.journal, { ...HORIZON, ...extra })).purged;
      expect(said).toEqual(did);
      return did;
    };

    it.each(['p.c.g', 'p.c', 'p.d'])('a parent that ended 40 days ago, a descendant (%s) 5 days ago: all kept with every row; once it is past the horizon all go', async (young) => {
      const r = await rig(make);
      const tree = await r.deep();
      await r.age(young, 5 * DAY, young === 'p.c' ? ['last_activity_at'] : ['ended_at']);
      const before = await everything(r.journal);
      expect(await lists(r)).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
      await r.age(young, 31 * DAY, young === 'p.c' ? ['last_activity_at'] : ['ended_at']);
      expect(await lists(r)).toEqual(tree);
      await r.expectGone(...tree);
    });

    it('a run that waits past `suspendedTtlMs`: a descendant finished since the horizon keeps it, however long past that TTL; one that waits past it too goes with it', async () => {
      const r = await rig(make);
      const ttl = { suspendedTtlMs: 7 * DAY };
      const waiting = async (id: string) => { await setRunState(r.store, r.org, id, { suspendedCount: 1 }); await r.age(id, 10 * DAY, ['last_activity_at']); };
      for (const [p, how] of [['f', 'finished'], ['w', 'waits']] as const) {
        await r.born(p, null);
        const c = await r.born(`${p}.c`, p);
        if (how === 'finished') { await completeRunOnStore(r.journal, `${p}.c`, c); await r.age(`${p}.c`, 10 * DAY); } else await waiting(`${p}.c`);
        await waiting(p);
      }
      const kept = await r.naming('f', 'f.c');
      expect(await lists(r)).toEqual([]);
      expect(await lists(r, ttl)).toEqual(['w.c', 'w']);
      expect(await r.naming('f', 'f.c')).toEqual(kept);
      await r.age('f.c', 31 * DAY);
      expect(await lists(r, ttl)).toEqual(['f.c', 'f']);
    });

    it('a descendant ends anew between the judgement and the removal, under the same attempt: the removal asks its age again and keeps all', async () => {
      const r = await rig(make);
      await r.deep();
      const removal = holdRemoval(r);
      const swept = r.sweep();
      await removal.reached;
      await r.age('p.c.g', 5 * DAY, ['ended_at']);
      const before = await everything(r.journal);
      removal.go();
      expect(await swept).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
    });
  });

  describe('locks taken in two orders', () => {
    it.each([['the parent\'s', 'p', 'exclusive'], ['a grandchild\'s', 'p.c.g', 'exclusive'], ['the parent\'s, shared,', 'p', 'shared']] as const)('%s row held by another transaction: the removal skips the tree without waiting, and the next pass takes it', async (_whose, id, mode) => {
      const r = await rig(make);
      const tree = await r.deep();
      const race = await holdBeforeCommit(r.journal, 'somebody', REMOVAL);
      const what = { table: 'runs', key: { org_id: r.org, run_id: id }, mode };
      const holder = r.engine.transaction((tx: unknown) => (r.engine.family === 'sql' ? lockedRead(tx as never, { ...what, columns: ['run_id'] } as never) : mongoLockedRead(tx as never, what as never)), { label: 'somebody' });
      await race.held;
      const before = await everythingBeside(r);
      const swept = r.sweep();
      if (r.engine.family === 'sql' && r.engine.dialect!.name !== 'sqlite') {
        // The holder has not let go: an answer now is an answer that waited for nobody.
        expect(await swept).toEqual([]);
        expect(await everything(r.journal)).toEqual(before);
        race.release();
        await holder;
        expect(await r.sweep()).toEqual(tree);
      } else {
        // SQLite has one writer, and MongoDB runs the conflicting transaction again: both answer once the holder is done.
        await race.asked;
        race.release();
        await holder;
        expect(await swept).toEqual(tree);
      }
      await r.expectGone(...tree);
    });

    it('a child entered again under its parent holds the parent and asks for the child, the removal holds the child and asks for the parent: both callers get an answer, the tree is whole or gone', async () => {
      const r = await rig(make);
      const f = faultyRemovals(r);
      // `c` before `p`: the removal takes a tree's rows in the order of their ids, an entry of a child its parent's first.
      const failed = async (p: string, c: string) => {
        await r.failedRoot(p);
        await r.born(c, p);
        await setRunState(r.store, r.org, c, { outcome: 'failed' });
        await r.age(p);
        await r.age(c);
      };
      // The removal's statement that takes the parent's row: the one before its read of the tree's children.
      await failed('p0', 'c0');
      expect(await r.sweep()).toEqual(['c0', 'p0']);
      const children = f.statements.findIndex((s) => (r.engine.family === 'sql' ? s.text.includes('parent_run_id IN (') : s.text === 'runs.find'));
      expect(children).toBeGreaterThan(1);
      const parentLock = f.statements[children - 1]!;
      expect(parentLock.tables).toEqual(['runs']);
      expect(JSON.stringify(parentLock.params)).toContain('p0');

      await failed('p', 'c');
      const back = rolledBack(r);
      const at = latch();
      f.arm(parentLock.n, { kind: 'hold', reached: at.enter, release: at.opened });
      const swept = r.sweep();
      await at.entered;
      // On the SQL servers: asked once the entry holds the parent's row and sends for the child's. Elsewhere: once it asks to begin.
      const crossed = latch();
      const server = r.engine.family === 'sql' && r.engine.dialect!.name !== 'sqlite';
      const other = whenAsked(r);
      if (server) {
        const transaction = r.engine.transaction;
        r.engine.transaction = (fn, o) => (o?.label !== 'admitRun' ? transaction(fn, o) : transaction((tx: SqlTx) => {
          let rows = 0;
          const query: SqlTx['query'] = (sql, params) => { const sent = tx.query(sql, params); if (/[`"]gnl_runs[`"].* (FOR UPDATE|FOR SHARE|LOCK IN SHARE MODE)/s.test(sql) && ++rows === 2) crossed.enter(); return sent; };
          // As the fault seams wrap one: each statement is awaited (no `defer`).
          return (fn as (t: SqlTx) => Promise<unknown>)({ dialect: tx.dialect, locks: tx.locks, attempt: tx.attempt, query, mayFail: tx.mayFail });
        }, o));
      }
      const again = r.born('c', 'p').then((epoch) => `attempt ${epoch}`, (e: Error) => e.name);
      await Promise.race([server ? crossed.entered : other.asked, again]);
      at.open();
      const [purged, answer] = await Promise.all([swept, again]);
      const back2 = back();
      console.log(`[a child's entry across a removal] ${name}: ${purged.length ? 'swept' : 'kept'}, rolled back ${JSON.stringify(tally(back2))}`);
      // The entry holds the parent, so the removal skips the row, refuses once and deletes nothing: no deadlock for either.
      if (server) expect([purged, back2]).toEqual([[], [REMOVAL]]);
      if (purged.length) {
        expect([purged, answer]).toEqual([['c', 'p'], 'RunSweptError']);
        await r.expectGone('c', 'p');
      } else {
        expect(answer).toBe('attempt 2');
        expect(await r.outcomes('p', 'c')).toEqual(['failed', 'running']);
      }
    });

    it('many trees swept while other runs start, and old ones are entered again and canceled: every caller gets an answer of its own, every tree is whole or gone, nothing is left running', async () => {
      const r = await rig(make);
      const trees: Tree[] = [];
      for (let i = 0; i < 12; i++) trees.push(await r.failedTree(i % 2 ? 'agent' : 'network'));
      const idle = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6'];
      for (const p of idle) { await r.born(p, null); await r.born(`${p}.c`, p); await r.age(p, OLD, ['last_activity_at']); await r.age(`${p}.c`, OLD, ['last_activity_at']); }
      const back = rolledBack(r);
      const answer = (p: Promise<unknown>) => p.then(() => 'completed', (e: Error) => e.name);
      const parents = trees.filter((_, i) => i % 3 === 1).reverse();
      const children = trees.filter((_, i) => i % 3 === 2).reverse();
      const stopped = idle.slice(0, 4).reverse();
      const [purged, again, childAgain, started, canceled] = await Promise.all([
        r.sweep(),
        Promise.all(parents.map((t) => answer(r.go(t, 'parent')))),
        Promise.all(children.map((t) => answer(r.go(t, 'child')))),
        Promise.all(Array.from({ length: 8 }, (_, i) => answer(r.gnl.run('plain', { runId: `m${i}`, prompt: 'p' })))),
        Promise.all(stopped.map((p) => r.store.cancel.cancelRun({ orgId: r.org, runId: p, reason: 'stop' }).then((a) => a.outcome))),
      ]);
      console.log(`[rolled back in the storm of trees] ${name}: ${JSON.stringify(tally(back()))}; purged ${purged.length} runs`);
      const gone = (id: string) => purged.includes(id);
      expect(started).toEqual(started.map(() => 'completed'));
      expect(again).toEqual(parents.map((t) => (gone(t.parent) ? 'RunSweptError' : 'completed')));
      for (const [i, t] of children.entries()) expect(gone(t.child) ? REFUSED.child : ['completed'], t.child).toContain(childAgain[i]);
      expect(canceled).toEqual(stopped.map((p) => (gone(p) ? 'no-run' : 'canceled')));
      for (const [i, t] of trees.entries()) {
        expect(gone(t.child), t.parent).toBe(gone(t.parent));
        if (gone(t.parent)) await r.expectGone(t.parent, t.child);
        else expect(await r.outcomes(t.parent, t.child), t.parent).toEqual(ended(t.shape, i % 3 === 1 ? 'parent' : 'child'));
        if (i % 3 === 0) expect(gone(t.parent), 'nobody entered it').toBe(true);
      }
      for (const p of idle) {
        expect(gone(`${p}.c`), p).toBe(gone(p));
        expect(await r.outcomes(p, `${p}.c`), p).toEqual(gone(p) ? ['none', 'none'] : ['canceled', 'canceled']);
        if (!stopped.includes(p)) expect(gone(p), 'nobody canceled it').toBe(true);
      }
    }, LONG);
  });

  describe('what is not the tree\'s', () => {
    it('other runs, a task the tree started, another organization\'s runs of the same ids, and the claims it shares: untouched to the last column', async () => {
      const r = await rig(make);
      const orgs = ['acme', 'globex'];
      for (const o of orgs) {
        await r.born('p', null, 'p', 'sub_agent', o);
        await r.born('p.c', 'p', 'p', 'sub_agent', o);
        await setAgo(r.store, 'runs', { org_id: o }, 'last_activity_at', OLD);
      }
      await r.failedRoot('p');
      const c = await r.born('p.c', 'p');
      await r.born('p.t', 'p', 'p', 'task');
      await r.failedRoot('p.other');
      const keys = { request: xreq('p', hash(1)), otherRequest: xreq('elsewhere', hash(2)), thread: xthr('th-1', hash(3)), organization: xrun(hash(4)) };
      const other = await r.born('other', null);
      await took(r.store, wcall('p.c', c, 'w1'), keys.request, { orgId: r.org });
      await took(r.store, wcall('other', other, 'w2'), keys.otherRequest, { orgId: r.org });
      await took(r.store, wcall('p.c', c, 'w3'), keys.thread, { orgId: r.org });
      await took(r.store, wcall('p.c', c, 'w4'), keys.organization, { orgId: r.org });
      await r.age('p');
      await r.age('p.c', OLD, ['last_activity_at']);

      const all = await everything(r.journal);
      const of = (lines: string[], o: string) => lines.filter((l) => l.slice(l.indexOf('|') + 1).split(' ¦ ').includes(`org_id=${o}`));
      const others = await r.naming('p.t', 'p.other', 'other');
      const claims = (lines: string[]) => of(lines, r.org).filter((l) => l.startsWith('call_claims|') && l.includes('kind=idem'));
      expect(claims(all)).toHaveLength(4);
      expect((await r.store.cancel.sweepRuns({ orgId: r.org, mode: 'delete', ...HORIZON })).purged).toEqual(['p.c', 'p']);
      const after = await everything(r.journal);
      for (const o of orgs) expect(of(after, o)).toEqual(of(all, o));
      // A row of the others that names the tree (`parent_run_id`) stays as it is too.
      expect(await r.naming('p.t', 'p.other', 'other')).toEqual(others);
      expect(claims(after)).toEqual(claims(all).filter((l) => !l.slice(l.indexOf('|') + 1).split(' ¦ ').includes('scope_id=p')));
      expect(claims(after)).toHaveLength(3);

      // One organization's sweep, by its own view: the other's tree of the same ids stays, and a child is still born in it.
      expect((await sweepRuns(withOrg(r.journal, 'acme') as never, HORIZON)).purged).toEqual(['p.c', 'p']);
      expect(of(await everything(r.journal), 'globex')).toEqual(of(all, 'globex'));
      await expect(r.born('p.d', 'p', 'p', 'sub_agent', 'acme')).rejects.toBeInstanceOf(RunSweptError);
      await r.born('p.d', 'p', 'p', 'sub_agent', 'globex');
    });
  });
});

/** The whole store as others read it while a transaction is held; SQLite's one connection is the holder's, so nothing is read there. */
const everythingBeside = async (r: Rig): Promise<string[]> => (r.engine.dialect?.name === 'sqlite' ? [] : everything(r.journal));

/** Labels with how often each came. */
function tally(labels: readonly (string | undefined)[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of labels) out[l ?? 'unlabelled'] = (out[l ?? 'unlabelled'] ?? 0) + 1;
  return out;
}

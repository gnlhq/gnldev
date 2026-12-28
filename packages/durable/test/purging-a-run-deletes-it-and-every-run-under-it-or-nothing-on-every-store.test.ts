// `purgeRun` deletes a run and every run under it, whatever its kind (a sub-agent, a task it started), in ONE transaction:
// all of them with their `erased` tombstones, or none. It used to delete one run per transaction, children first: a kill
// between two of them, or an owner's hold met half way, left a parent over deleted children, and a run born under the tree
// after it was read lived on under a deleted parent.
//
// ORDER, NOT TIMING: a removal is stopped or held before a chosen statement (store/faults.ts), or held before it begins.
import { describe, it, expect } from 'vitest';
import { toJournal, purgeRun, failRunOnStore, type Storage } from '../src/index.js';
import { RunErasedError } from '../src/erasure-fence.js';
import { RunHeldByOwnerError } from '../src/store/errors.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { STORES } from './cancel-test-stores.js';
import { everything } from './flagged-run.js';
import { faultSeams, InjectedFault, type FaultMode } from './store/faults.js';
import { runCounts } from './store/admission/fixture.js';
import { setFlag, tombOf } from './store/cancel/fixture.js';

const REMOVAL = 'cancel.removeRun';
/** A cell that walks every statement of a removal: many small operations, on a server each a round trip. */
const LONG = 900_000;
const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
type Engine = { family: string; dialect?: { name: string }; query(...a: unknown[]): Promise<unknown>; transaction(fn: unknown, o?: { label?: string }): Promise<unknown> };

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'purge-test');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const engine = engineOf(store) as unknown as Engine;
  const born = async (runId: string, parent: string | null, root = parent ?? runId, startedBy = 'sub_agent'): Promise<number> =>
    (await store.admission.admit({ orgId: org, runId, caller: { kind: 'unknown' }, kind: 'agent', startedBy: parent === null ? 'direct' : startedBy, entityName: 'b',
      ...(parent === null ? {} : { parentRunId: parent, ...(startedBy === 'task' ? {} : { requestRootId: root, familyRootId: root }) }) } as never)).attemptEpoch;
  const ended = async (runId: string, parent: string | null, root?: string, startedBy?: string) =>
    expect(await failRunOnStore(journal, runId, await born(runId, parent, root, startedBy), new Error('declined'))).toBe('failed');
  /** `p` over `p.a`, over `p.z` with its task `p.z.y`: all failed (a completed run starts no other). */
  const tree = async (p = 'p') => {
    await ended(p, null);
    await ended(`${p}.a`, p);
    await ended(`${p}.z`, p);
    await ended(`${p}.z.y`, `${p}.z`, p, 'task');
    return [p, `${p}.a`, `${p}.z`, `${p}.z.y`];
  };
  const ids = async () => (await everything(journal)).filter((l) => l.startsWith('runs|')).map((l) => l.slice(5).split(' ¦ ').find((x) => x.startsWith('run_id='))!.slice(7)).sort();
  /** Not one row names one of the runs in any column, and each id says it was erased. */
  const expectGone = async (...runs: string[]) => {
    const tails = runs.map((id) => `=${id}`);
    expect((await everything(journal)).filter((l) => l.slice(l.indexOf('|') + 1).split(' ¦ ').some((c) => tails.some((e) => c.endsWith(e))))).toEqual([]);
    for (const id of runs) expect(await tombOf(store, org, id), id).toBe('erased');
  };
  return { journal, store, org, engine, born, ended, tree, ids, expectGone, purge: (id = 'p') => purgeRun(journal, id) };
}
type Rig = Awaited<ReturnType<typeof rig>>;

/** Acts before each removal's transaction begins (the tree is read, nothing of it is locked yet); how many were asked for. */
function beforeRemovals(r: Rig, act: (nth: number) => Promise<unknown>) {
  const transaction = r.engine.transaction.bind(r.engine);
  let n = 0;
  r.engine.transaction = async (fn, o) => { if (o?.label === REMOVAL) await act(++n); return transaction(fn, o); };
  return () => n;
}

/** The repository's fault seams under the store's removals: `arm(n, mode)` acts on statement `n` of the next one. */
function faultyRemovals(r: Rig) {
  const f = faultSeams();
  const real = r.engine as unknown as SqlEngine & MongoEngine;
  const transaction = r.engine.transaction.bind(r.engine);
  const base = Object.create(real, { transaction: { value: transaction } });
  const wrapped = f.seams.engine(base) as unknown as Engine;
  r.engine.transaction = (fn, o) => (o?.label !== REMOVAL ? transaction(fn, o) : wrapped.transaction(fn, o));
  return { arm: (n: number, mode: FaultMode) => f.arm({ operation: `tx:${REMOVAL}`, statement: n, mode }), fired: () => f.statements.filter((s) => s.fault).length };
}

describe.each(STORES)('a purge of a run and the runs under it — %s', (_name, make) => {
  it('all go in one transaction, each with its tombstone; another tree and another run keep every row', async () => {
    const r = await rig(make);
    await r.ended('q', null);
    await r.ended('q.a', 'q');
    const others = await everything(r.journal);
    const tree = await r.tree();
    const removals = beforeRemovals(r, async () => undefined);
    expect(await r.purge()).toBe(4);
    expect(removals()).toBe(1);
    await r.expectGone(...tree);
    const now = await everything(r.journal);
    for (const table of ['runs|', 'run_details|', 'run_changes|', 'steps|']) expect(now.filter((l) => l.startsWith(table))).toEqual(others.filter((l) => l.startsWith(table)));
    expect(await runCounts(r.store, r.org)).toEqual({ failed: 2 });
  });

  it('a run in the middle of a tree: it and what is under it go, its parent and its sibling stay', async () => {
    const r = await rig(make);
    await r.tree();
    expect(await r.purge('p.z')).toBe(2);
    await r.expectGone('p.z.y');
    expect(await r.ids()).toEqual(['p', 'p.a']);
    expect(await runCounts(r.store, r.org)).toEqual({ failed: 2 });
  });

  it.each([['before it is sent', 'throw'], ['after it ran', 'throw-after']] as const)('stopped at any statement, %s: every row is as it was, and the same call then deletes all', async (_when, kind) => {
    const r = await rig(make);
    const f = faultyRemovals(r);
    for (let n = 1; ; n++) {
      const tree = await r.tree(`p${n}`);
      const before = await everything(r.journal);
      const fired = f.fired();
      f.arm(n, { kind });
      const got = await r.purge(`p${n}`).then((deleted) => ({ deleted }), (error: unknown) => ({ error }));
      if (f.fired() === fired) { expect(got).toEqual({ deleted: 4 }); expect(n).toBeGreaterThan(10); break; }
      expect('error' in got && got.error, `statement ${n}`).toBeInstanceOf(InjectedFault);
      expect(await everything(r.journal), `statement ${n}`).toEqual(before);
      expect(await r.purge(`p${n}`), `statement ${n}`).toBe(4);
      await r.expectGone(...tree);
    }
    expect(await runCounts(r.store, r.org)).toEqual({});
  }, LONG);

  it('its commit\'s answer is lost: the tree is gone whole, and the same call finds nothing', async () => {
    const r = await rig(make);
    const tree = await r.tree();
    const transaction = r.engine.transaction.bind(r.engine);
    r.engine.transaction = async (fn, o) => { const out = await transaction(fn, o); if (o?.label === REMOVAL) throw new Error('answer lost'); return out; };
    await expect(r.purge()).rejects.toThrow('answer lost');
    r.engine.transaction = transaction;
    await r.expectGone(...tree);
    expect(await r.purge()).toBe(0);
  });

  describe.each(['p', 'p.a', 'p.z', 'p.z.y'])('%s held by an owner', (held) => {
    it('before the purge: refused, naming it, with nothing written; released, all go', async () => {
      const r = await rig(make);
      const tree = await r.tree();
      await setFlag(r.store, r.org, held, 'held_by_owner', true);
      const before = await everything(r.journal);
      const e = await r.purge().then(() => undefined, (x: unknown) => x);
      expect(e).toBeInstanceOf(RunHeldByOwnerError);
      expect(String(e)).toContain(`'${held}'`);
      expect(await everything(r.journal)).toEqual(before);
      await setFlag(r.store, r.org, held, 'held_by_owner', false);
      expect(await r.purge()).toBe(4);
      await r.expectGone(...tree);
    });

    it('since the purge read the tree: refused under the locks, with nothing written', async () => {
      const r = await rig(make);
      await r.tree();
      let before: string[] = [];
      beforeRemovals(r, async (n) => { if (n === 1) { await setFlag(r.store, r.org, held, 'held_by_owner', true); before = await everything(r.journal); } });
      await expect(r.purge()).rejects.toBeInstanceOf(RunHeldByOwnerError);
      expect(before.length).toBeGreaterThan(0);
      expect(await everything(r.journal)).toEqual(before);
    });
  });

  describe('a run born under the tree since the purge read it', () => {
    it.each([['sub_agent', 'p'], ['workflow_tool', 'p.a'], ['network_step', 'p.z'], ['task', 'p'], ['task', 'p.z.y']])('a %s under %s: the purge starts over and it goes too', async (startedBy, under) => {
      const r = await rig(make);
      const tree = await r.tree();
      const removals = beforeRemovals(r, async (n) => { if (n === 1) await r.ended('new', under, 'p', startedBy); });
      expect(await r.purge()).toBe(5);
      expect(removals()).toBe(2);
      await r.expectGone('new', ...tree);
      expect(await runCounts(r.store, r.org)).toEqual({});
    });

    it('one born before every try of it: the purge gives up, with nothing deleted', async () => {
      const r = await rig(make);
      const tree = await r.tree();
      const removals = beforeRemovals(r, (n) => r.ended(`new${n}`, 'p'));
      await expect(r.purge()).rejects.toThrow('deleted nothing');
      expect(removals()).toBeGreaterThan(1);
      expect(await r.ids()).toEqual([...tree, ...Array.from({ length: removals() }, (_, k) => `new${k + 1}`)].sort());
      expect(await tombOf(r.store, r.org, 'p')).toBeUndefined();
    });

    it('while the removal waits before each of its statements: it goes too, or its birth is refused as erased; never an orphan', async () => {
      const r = await rig(make);
      const f = faultyRemovals(r);
      const sqlite = r.engine.dialect?.name === 'sqlite';
      for (let n = 1; ; n++) {
        const p = `p${n}`;
        const tree = await r.tree(p);
        const at = latch();
        f.arm(n, { kind: 'hold', reached: at.enter, release: at.opened });
        const fired = f.fired();
        const purged = r.purge(p);
        purged.catch(() => undefined);
        await Promise.race([at.entered, purged]);
        if (f.fired() === fired) { expect(await purged).toBe(4); expect(n).toBeGreaterThan(10); break; }
        // The birth is let go once it has asked the store: SQLite has one connection, there any statement is its asking.
        const asked = latch();
        const { transaction, query } = r.engine;
        r.engine.transaction = (fn, o) => { if (sqlite || o?.label === 'admitRun') asked.enter(); return transaction.call(r.engine, fn, o); };
        if (sqlite) r.engine.query = (...a) => { asked.enter(); return query.call(r.engine, ...a); };
        const birth = r.born(`${p}.new`, `${p}.z`, p).then(() => 'born', (e: unknown) => e);
        await Promise.race([asked.entered, birth]);
        r.engine.transaction = transaction; r.engine.query = query;
        at.open();
        const [deleted, b] = await Promise.all([purged.catch((e: Error) => e), birth]);
        if (b === 'born') {
          // Born first: it went with its tree (purged though it had not ended), or its tree is there whole.
          const left = (await r.ids()).filter((id) => id.startsWith(`${p}.`) || id === p);
          expect([[], [...tree, `${p}.new`].sort()], `statement ${n}: ${String(deleted)}`).toContainEqual(left);
          if (left.length) await r.store.cancel.purgeRun({ orgId: r.org, runId: p, allowUnfinished: true } as never);
        } else {
          expect(b, `statement ${n}`).toBeInstanceOf(RunErasedError);
          expect(deleted, `statement ${n}`).toBe(4);
          await r.expectGone(...tree);
        }
      }
      expect(await r.ids()).toEqual([]);
      expect(await runCounts(r.store, r.org)).toEqual({});
    }, LONG);
  });
});

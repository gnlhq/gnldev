// THE ERASURE FENCE UNDER A RACE (erasure-fence.ts): the fence is the store's `erased` tombstone, written in the same
// transaction as the deletion. Two interleavings of a running worker and a deletion, on every store this file reaches
// (in-memory, SQLite, and real Postgres when GNL_PG_URL is set; the other servers run the store-layer cases of
// store/cancel/erasure-atomic.test.ts):
//
//  1. the worker reads its fence ("not deleted"), THEN the erasure commits: the worker's later writes are taken
//     back by its own settle, which reads the fence once more and closes the run as deleted by its own tombstone
//     (`own`) — nothing of the run, or of its turn in the thread, is left on the store.
//  2. a child whose PARENT is erased while it runs (`lineage`): its settle deletes the child's rows and writes the
//     child's own `erased` tombstone in one store call (`cancel.eraseRuns`), so the child's id is refused afterwards.
import { describe, it, expect, vi } from 'vitest';
import { STORES, unique } from './audit-r2/stores.js';
import { BasicMemory, toJournal } from '../src/index.js';
import { runDurable } from '../src/run.js';
import { runIdentity } from '../src/run-identity.js';
import { user } from '../src/contract/identity.js';
import { scopeOf } from '../src/store-scope.js';
import { erasureCause } from '../src/erasure-fence.js';
import { storeRunErased, readRunInput } from '../src/store-run-view.js';
import { createMockModel, finalTextResult } from './mock.js';

/**
 * The store the journal carries, with `onRead` run right AFTER the worker's read of `runId`'s fence returns (the
 * worker has its answer; whatever `onRead` does happens after it). Armed by the test's model, i.e. after its last step.
 */
async function afterFenceRead(journal: object, runId: string, onRead: () => Promise<void>) {
  const s = await scopeOf(journal, 'fault injection');
  const owners = s.store.owners as any;
  const real = owners.readRunErased.bind(owners);
  let armed = false;
  owners.readRunErased = async (i: { runId: string }) => {
    const answer = await real(i);
    if (armed && i.runId === runId) { armed = false; await onRead(); }
    return answer;
  };
  return { arm: () => { armed = true; }, s };
}

describe.each(STORES)('an erasure racing a running run — %s', (_name, make) => {
  it('the worker read its fence, then the erasure committed: nothing is written back, and the settle closes it as `own`', async () => {
    const storage = await make();
    const root = toJournal(storage.runs);
    const runId = `r-${unique()}`;
    const threadId = `T-${unique()}`;
    const { arm, s } = await afterFenceRead(root, runId, async () => {
      const erased = await s.store.cancel.eraseRuns({ ...s.at, runIds: [runId] });
      expect(erased, 'the erasure took the run').toContain(runId);
    });
    const erase = vi.spyOn(s.store.cancel, 'eraseRuns');
    const memory = new BasicMemory(root);
    const model = createMockModel(async () => { arm(); return finalTextResult('THE-ANSWER'); });
    const out = await runDurable({ runId, journal: root, model, memory, prompt: 'question', threadId, caller: user('ayse') } as any).then(() => 'completed', (e) => e?.name);
    expect(out, 'a run deleted under its worker does not complete').toBe('RunErasedError');
    expect(await erasureCause(root, runId, undefined), 'the fence is its own tombstone').toBe('own');
    expect(await storeRunErased(root, runId)).toBe(true);
    expect(erase, 'the settle took it as its own erasure: it did not erase it a second time').toHaveBeenCalledTimes(1);
    // Nothing of the run came back: no store row of it, no run entry, and its turn is not in the thread.
    expect(await readRunInput(root, runId)).toBeUndefined();
    expect((await (root as any).readRun(runId)).map((e: { key: string }) => e.key)).toEqual([]);
    expect(JSON.stringify(await memory.getMessages(threadId))).not.toContain('THE-ANSWER');
  });

  it('a child whose parent is erased while it runs (lineage): its settle removes its rows and writes its own tombstone in one call', async () => {
    const storage = await make();
    const root = toJournal(storage.runs);
    const u = unique();
    const parent = `p-${u}`;
    const child = `p-${u}:c`;
    const s = await scopeOf(root, 'test');
    const erase = vi.spyOn(s.store.cancel, 'eraseRuns');
    const model = createMockModel(async () => {
      // The parent is erased while the child is mid-run: only the PARENT's tombstone exists.
      const gone = await s.store.cancel.eraseRuns({ ...s.at, runIds: [parent] });
      if (!gone.includes(parent)) await s.store.owners.writeTombstone({ ...s.at, runId: parent, kind: 'erased' });
      return finalTextResult('CHILD-ANSWER');
    });
    erase.mockClear();
    const out = await runDurable({ runId: child, journal: root, model, prompt: 'q', caller: runIdentity(user('ayse'), parent) } as any).then(() => 'completed', (e) => e?.name);
    expect(out).toBe('RunErasedError');
    expect(await storeRunErased(root, parent)).toBe(true);
    // The settle erased the child by its parent's lineage: one `eraseRuns` call naming the child alone…
    const named = erase.mock.calls.map((c) => (c[0] as { runIds: string[] }).runIds).filter((ids) => ids.includes(child));
    expect(named).toEqual([[child]]);
    // …whose rows are gone and whose own tombstone stands: the child's id is refused by itself, not only through its parent.
    expect(await readRunInput(root, child)).toBeUndefined();
    expect((await (root as any).readRun(child)).map((e: { key: string }) => e.key)).toEqual([]);
    expect(await storeRunErased(root, child)).toBe(true);
    const again = await runDurable({ runId: child, journal: root, model: createMockModel(async () => finalTextResult('x')), prompt: 'q', caller: runIdentity(user('ayse'), `other-${u}`) } as any).then(() => 'ran', (e) => e?.name);
    expect(again, 'the id is refused by its own tombstone, whatever parent it names').toBe('RunErasedError');
  });
});

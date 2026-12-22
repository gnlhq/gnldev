// 0.7.0 release panel D-3: a thread upgraded from 0.6 has no owner record. When its runs were deleted
// and its messages remain, no owner can be derived — and the first named user who named it became its
// owner, with the history: mallory read AYSE-SECRET-HISTORY, the record became hers, ayse was refused.
//
// A thread with history and no derivable owner is now CLOSED to end users: it is staff's until an
// operator gives it to a user (`assignThreadOwner`). The one exception stays open on purpose — a thread
// whose only runs were born `unknown` in this release (an anonymous first turn, R11) is claimed by the
// first named user, as before.
import { describe, it, expect, afterEach } from 'vitest';
import { InMemoryStorage, BasicMemory, createGnl, user, toJournal, threadOwnerOf, admitThreadRun, assignThreadOwner, withSubjectMemory, STAFF } from '../src/index.js';
import { stampFormat } from '../src/format.js';
import { runDurable } from '../src/run.js';
import { createMockModel, finalTextResult } from './mock.js';
import { served018 } from './store/upgrade/fixture.js';
import { basic018 } from './store/upgrade/fixtures/memory-log-0.18.js';

// PL135: a 0.18 thread whose owner cannot be derived is the UPGRADE's: a 0.18 file written through today's storage
// class, upgraded by the new module (the thread's row is what the upgrade derives), then the engine's own entry
// (`runDurable`) on the upgraded store. The journal keys the old gate read (`<id>:input`, `thread:<id>:owner`) are
// not read at runtime any more (IN4).
const opened: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const s of opened.splice(0)) await s.close().catch(() => undefined); });
async function upgradedWorld(write: (j: any) => Promise<void>) {
  const served = await served018(async (j, st) => {
    // The memory tables of the 0.18 store (the upgrade moves them): written by one unrelated thread of another person.
    await (st.memory as any).upsertThread({ id: 'unrelated', resourceId: 'zed', createdAt: 1, updatedAt: 1 });
    await write(j);
  });
  opened.push(served);
  // PL135 review finding 8: served as a process of this version serves it (`served018`), the engine's own entry runs
  // on it: a real `runDurable` with the thread's memory and a model that records every prompt it is handed. An
  // admission that should have been refused reaches the model, and `seen` then holds what it was shown — the
  // no-SECRET assertions are not vacuous.
  const j = served.journal as any;
  const seen: string[] = [];
  const model = createMockModel(async ({ prompt }: any) => { seen.push(JSON.stringify(prompt)); return finalTextResult('ok'); });
  const memory = new BasicMemory(j);
  const gnl = {
    run: async (_name: string, o: { runId: string; threadId: string; caller: any; prompt?: string }) =>
      runDurable({ runId: o.runId, journal: j, memory, model, prompt: o.prompt ?? 'hi', threadId: o.threadId, caller: o.caller } as any),
  };
  return { seen, gnl, j, memory };
}

function world() {
  const storage = new InMemoryStorage();
  const seen: string[] = [];
  const model = createMockModel(async ({ prompt }: any) => { seen.push(JSON.stringify(prompt)); return finalTextResult('ok'); });
  const memory = new BasicMemory(storage.runs as never);
  const gnl = createGnl({ storage, memory, agents: { a: { model } } } as never);
  return { storage, seen, gnl, memory, j: toJournal(storage.runs as never) as any };
}
const attempt = (gnl: any, o: object) => gnl.run('a', o).then(() => 'ADMITTED', (e: Error) => `REFUSED:${e.name}`);

describe('D-3: a thread with history and no derivable owner is closed to end users', () => {
  // OWNER DECISION (4 Dec 2026, kararlar-ek.md "orphan data with no store row is closed to staff") and the coordinator's
  // ruling on it ("orphan data is the UPGRADE's"): such a thread exists only in an upgraded 0.18 store, so the 0.18
  // world is written and upgraded (`upgradedWorld`); the upgrade gives the thread its STAFF row. Assertions unchanged.
  it('messages only (0.6 thread, runs deleted): the first named user does not become its owner', async () => {
    const { gnl, seen, memory, j } = await upgradedWorld(async (w) => {
      await basic018(w).append('T', [{ role: 'user', content: 'AYSE-SECRET-HISTORY' }, { role: 'assistant', content: 'ok' }] as never);
    });
    expect(await attempt(gnl, { runId: 'm1', prompt: 'hi', threadId: 'T', caller: user('u-mallory') })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(seen.join('')).not.toContain('AYSE-SECRET-HISTORY');
    expect(await threadOwnerOf(j, memory, 'T')).toEqual({ exists: true, staffClaimed: true });
    // nobody's claim moved it: ayse is refused too, until an operator says it is hers
    expect(await attempt(gnl, { runId: 'a1', prompt: 'mine?', threadId: 'T', caller: user('u-ayse') })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(await withSubjectMemory(memory as never, 'u-mallory', { journal: j }).getMessages('T')).toEqual([]);
  });

  it('staff still reaches it, and an operator\'s assignment gives it to the user', async () => {
    const { gnl, seen, memory, j } = world();
    await memory.append('T', [{ role: 'user', content: 'AYSE-SECRET-HISTORY' }] as never);
    expect(await attempt(gnl, { runId: 's1', prompt: 'x', threadId: 'T', caller: STAFF })).toBe('ADMITTED');
    await assignThreadOwner(j, 'T', 'u-ayse');
    expect(await threadOwnerOf(j, memory, 'T')).toEqual({ exists: true, owner: 'u-ayse' });
    seen.length = 0;
    expect(await attempt(gnl, { runId: 'a1', prompt: 'hi', threadId: 'T', caller: user('u-ayse') })).toBe('ADMITTED');
    expect(seen.join('')).toContain('AYSE-SECRET-HISTORY');
    expect(await attempt(gnl, { runId: 'm1', prompt: 'hi', threadId: 'T', caller: user('u-mallory') })).toBe('REFUSED:ThreadOwnerMismatchError');
  });

  it('sibling: runs remain but name two users (no record) — closed, not the first claimant\'s', async () => {
    const { gnl, seen, j } = await upgradedWorld(async (w) => {
      await w.put('r-a:input', stampFormat({ _v: 2, at: 1, resourceId: 'u-ayse', threadId: 'T2', prompt: 'AYSE-SECRET' }));
      await w.put('r-a:model:0', { text: 'x' });
      await w.put('r-b:input', stampFormat({ _v: 2, at: 2, resourceId: 'u-bob', threadId: 'T2', prompt: 'BOB-SECRET' }));
      await w.put('r-b:model:0', { text: 'x' });
      await basic018(w).append('T2', [{ role: 'user', content: 'AYSE-SECRET' }], 'mem-user-appended:r-a'); // the thread's history
    });
    expect(await threadOwnerOf(j, undefined, 'T2')).toEqual({ exists: true, staffClaimed: true });
    expect(await attempt(gnl, { runId: 'm1', prompt: 'hi', threadId: 'T2', caller: user('u-mallory') })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(await attempt(gnl, { runId: 'a1', prompt: 'hi', threadId: 'T2', caller: user('u-ayse') })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(seen.join('')).not.toContain('SECRET');
    // The harness is not blind (finding 8): staff is admitted on the closed thread, and its model IS handed the history.
    expect(await attempt(gnl, { runId: 's1', prompt: 'hi', threadId: 'T2', caller: STAFF })).toBe('ADMITTED');
    expect(seen.join('')).toContain('AYSE-SECRET');
  });

  it('sibling: runs remain but are ownerless staff runs (no record) — closed', async () => {
    const { gnl } = await upgradedWorld(async (w) => {
      await w.put('r-s:input', stampFormat({ _v: 2, at: 1, ownerKind: 'staff', threadId: 'T3', prompt: 'STAFF-NOTE' }));
      await w.put('r-s:model:0', { text: 'x' });
      await basic018(w).append('T3', [{ role: 'user', content: 'STAFF-NOTE' }], 'mem-user-appended:r-s');
    });
    expect(await attempt(gnl, { runId: 'm1', prompt: 'hi', threadId: 'T3', caller: user('u-mallory') })).toBe('REFUSED:ThreadOwnerMismatchError');
  });

  it('control (R11): an anonymous first turn in this release is still claimed by the first named user', async () => {
    const { gnl, j } = world();
    await gnl.run('a', { runId: 'r0', prompt: 'welcome', threadId: 'T4' });
    expect(await attempt(gnl, { runId: 'r1', prompt: 'my PIN', threadId: 'T4', caller: user('u-ayse') })).toBe('ADMITTED');
    expect((await threadOwnerOf(j, undefined, 'T4')).owner).toBe('u-ayse'); // the thread's store row names her
    expect(await attempt(gnl, { runId: 'r2', prompt: 'x', threadId: 'T4', caller: user('u-mallory') })).toBe('REFUSED:ThreadOwnerMismatchError');
  });

  it('control (R12): one derivable owner is still written as the record', async () => {
    const { gnl, j } = world();
    // A store from before the record existed: one run, one derivable owner (the upgrade's derivation, written as the row).
    const w = await upgradedWorld(async (o) => { await o.put('r1:input', stampFormat({ _v: 2, at: 1, resourceId: 'u-ayse', threadId: 'T5', prompt: 'x' })); await o.put('r1:model:0', { text: 'x' }); await basic018(o).append('T5', [{ role: 'user', content: 'x' }], 'mem-user-appended:r1'); });
    expect(await threadOwnerOf(w.j, undefined, 'T5')).toEqual({ exists: true, owner: 'u-ayse' });
  });
});

// ADR-0002 point 6: `threadOwnerOf` stays the single thread owner, and every door asks it the same
// question with the same arguments — the engine's gate, the listing, the reading and the erasure
// (R13). An ownerless record does not override the owner a memory knows (R11, S1b); a legacy thread's
// derived owner is written to the record the first time it is read, so a sweep cannot move it (R12);
// and the run's owner comes from the RECORD, not from the memory (R14).
import { describe, it, expect } from 'vitest';
import * as D from '@gnldev/durable';
import { AgentMemory } from '../../memory/src/index.js';
import { createMockModel, finalTextResult } from './mock.js';
import { STAFF, UNKNOWN, runOwnerOf } from '@gnldev/durable';
import { scopeOf } from '../dist/store-scope.js';
import { seedRun, upgraded018 } from './store-seed-dist.js';
import { basic018 } from './store/upgrade/fixtures/memory-log-0.18.js';

const { InMemoryStorage, BasicMemory, createGnl, toJournal, purgeResource, sweepRuns, withSubjectMemory, threadOwnerOf, admitThreadRun } = D;

// A thread's owner record is the store's `threads` row, read through `threadOwnerOf` (no `thread:<id>:owner`).
const recordOwner = async (j: any, t: string) => (await threadOwnerOf(j, undefined, t)).owner;
/** A `threads` row of the given caller, written by the store (what an earlier release's record of that kind was). */
const rowFor = async (j: any, t: string, caller: any) => { const s = await scopeOf(j, 'test'); await (s.store as any).memory.createThread({ ...s.at, threadId: t, caller }); };

function world(memKind: 'basic' | 'agent') {
  const storage = new InMemoryStorage();
  const seen: string[] = [];
  const model = createMockModel(async ({ prompt }: any) => { seen.push(JSON.stringify(prompt)); return finalTextResult('ok'); });
  const memory: any = memKind === 'basic' ? new BasicMemory(storage.runs) : new AgentMemory({ storage: storage as never });
  const gnl = createGnl({ storage, memory, agents: { a: { model } } } as never);
  const j = toJournal(storage.runs) as any;
  return { storage, seen, gnl, j, memory };
}
const attempt = (gnl: any, o: object) => gnl.run('a', o).then(() => 'ADMITTED', (e: Error) => `REFUSED:${e.name}`);

describe('R11: an anonymous first turn does not pin the thread ownerless', () => {
  for (const kind of ['basic', 'agent'] as const) {
    it(`anonymous turn, then Ayşe, then a stranger (${kind} memory)`, async () => {
      const { gnl, seen, j } = world(kind);
      await gnl.run('a', { runId: 'r0', prompt: 'welcome', threadId: 't' });
      await gnl.run('a', { runId: 'r1', prompt: 'my PIN is 4417', threadId: 't', resourceId: 'ayse' });
      seen.length = 0;
      expect(await attempt(gnl, { runId: 'r2', prompt: 'what did she say?', threadId: 't', resourceId: 'mallory' })).toBe('REFUSED:ThreadOwnerMismatchError');
      expect(seen.join('')).not.toContain('4417');
      expect((await threadOwnerOf(j, undefined, 't')).owner).toBe('ayse'); // the store's thread row names her
    });
  }

  it('S1b: an ownerless record left by an older release does not override the owner the memory knows', async () => {
    const { gnl, seen, j } = world('agent');
    await rowFor(j, 't', UNKNOWN); // what 2a569018 wrote for an anonymous first turn: a thread row naming nobody
    // The memory that knows her is a developer's own: the built-in AgentMemory keeps its threads on the store's row, so
    // it cannot disagree with it (writing her thread there would name her on the row at once).
    const memory = { getMessages: async () => [{ role: 'user', content: 'my PIN is 4417' }], append: async () => {}, getThreadResource: async () => 'ayse' } as any;
    expect(await memory.getThreadResource('t')).toBe('ayse');
    expect(await recordOwner(j, 't'), 'the row still names nobody').toBeUndefined();
    expect(await threadOwnerOf(j, memory, 't')).toEqual({ exists: true, owner: 'ayse' });
    expect(await threadOwnerOf(j, undefined, 't')).toEqual({ exists: true, owner: 'ayse' }); // and the store holds it
    seen.length = 0;
    expect(await attempt(gnl, { runId: 'r2', prompt: 'x', threadId: 't', resourceId: 'mallory' })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(seen.join('')).not.toContain('4417');
  });

  it('S1b sibling: a thread staff CLAIMED stays staff\'s, whatever the memory says', async () => {
    const { j, gnl } = world('agent');
    await gnl.run('a', { runId: 'r1', prompt: 'x', threadId: 't', caller: STAFF }); // staff claims the thread
    const drifted = { getMessages: async () => [], append: async () => {}, getThreadResource: async () => 'ayse' } as any;
    expect(await threadOwnerOf(j, drifted, 't')).toEqual({ exists: true, staffClaimed: true });
    expect(await attempt(gnl, { runId: 'r2', prompt: 'x', threadId: 't', resourceId: 'ayse' })).toBe('REFUSED:ThreadOwnerMismatchError');
  });
});

describe('R12: a legacy thread\'s derived owner becomes its record on first read; a sweep never moves it', () => {
  // A legacy thread (runs, no owner record) is a 0.18 file's: the store's upgrade moves its derived owner once.
  it('owner from runs, then the runs are swept, then a stranger arrives', async () => {
    const { storage, journal: j } = await upgraded018(async (o, st) => {
      await (st.memory as any).upsertThread({ id: 'unrelated', resourceId: 'zed', createdAt: 1, updatedAt: 1 }); // the 0.18 memory tables
      await o.put('r1:input', { _v: 1, threadId: 't', resourceId: 'ayse', prompt: 'my PIN is 4417' });
      await o.put('r1:model:0', { text: 'x' });
      // Her turn is in the thread's memory, so a stranger's prompt not carrying the PIN is not vacuous.
      await basic018(o).append('t', [{ role: 'user', content: 'my PIN is 4417' }, { role: 'assistant', content: 'ok' }] as never, 'mem-user-appended:r1');
    });
    const seen: string[] = [];
    const model = createMockModel(async ({ prompt }: any) => { seen.push(JSON.stringify(prompt)); return finalTextResult('ok'); });
    const gnl = createGnl({ storage, memory: new BasicMemory(storage.runs), agents: { a: { model } } } as never);
    expect(await threadOwnerOf(j, undefined, 't')).toEqual({ exists: true, owner: 'ayse' }); // the moved owner
    expect(await recordOwner(j, 't')).toBe('ayse');
    await sweepRuns(j, { olderThanMs: 0 }); // everything older than now (a negative age is refused)
    expect(await threadOwnerOf(j, undefined, 't')).toEqual({ exists: true, owner: 'ayse' });
    expect(await attempt(gnl, { runId: 'r2', prompt: 'hi', threadId: 't', resourceId: 'mallory' })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(seen.join('')).not.toContain('4417');
  });

  it('sibling: owner from the memory (no record, no runs) is written too', async () => {
    const { j } = world('basic');
    const memory = { getMessages: async () => [], append: async () => {}, getThreadResource: async () => 'ayse' } as any;
    expect(await threadOwnerOf(j, memory, 'old')).toEqual({ exists: true, owner: 'ayse' });
    expect(await threadOwnerOf(j, undefined, 'old')).toEqual({ exists: true, owner: 'ayse' }); // written to the store: no memory needed now
  });
});

describe('R13: gate, listing, reading and erasure ask the same question with the same arguments', () => {
  it('memory says Ayşe, the only surviving run is Bob\'s: all four say Ayşe; Bob\'s erasure keeps her messages', async () => {
    // A thread of a 0.18 file: her messages and the memory's thread row (Ayşe's) are 0.18's, the only run on it is Bob's.
    const { storage, journal: j } = await upgraded018(async (o, st) => {
      await (st.memory as any).upsertThread({ id: 't', resourceId: 'ayse', createdAt: 1, updatedAt: 1 });
      await basic018(o).append('t', [{ role: 'user', content: 'AYSE-SECRET' }] as never, 'mem-user-appended:r-bob');
      await o.put('r-bob:input', { _v: 2, at: 1, resourceId: 'bob', threadId: 't', prompt: 'x' });
      await o.put('r-bob:model:0', { text: 'x' });
    });
    const held = new BasicMemory(storage.runs);
    const memory = {
      getMessages: async (t: string) => held.getMessages(t),
      append: async () => {},
      getThreadResource: async (t: string) => (t === 't' ? 'ayse' : undefined),
      listThreads: async (o: { resourceId: string }) => (o.resourceId === 'ayse' ? [{ id: 't', resourceId: 'ayse' }] : []),
    } as any;
    expect(JSON.stringify(await held.getMessages('t')), 'her message is on the store before the erasure').toContain('AYSE-SECRET');
    // Erasure first (the order that used to disagree), with the memory — the same arguments as the gate.
    await purgeResource(j, 'bob', { memory });
    expect(JSON.stringify(await held.getMessages('t'))).toContain('AYSE-SECRET');
    await expect(admitThreadRun(j, memory, 't', D.user('bob'))).rejects.toMatchObject({ name: 'ThreadOwnerMismatchError' });
    expect(JSON.stringify(await withSubjectMemory(memory, 'ayse', { journal: j }).getMessages('t'))).toContain('AYSE-SECRET');
    expect(await withSubjectMemory(memory, 'bob', { journal: j }).getMessages('t')).toEqual([]);
  });

  it('after an anonymous first turn (AgentMemory): listed ⇔ readable, and her erasure takes the PIN', async () => {
    const { gnl, j, memory, storage } = world('agent');
    await gnl.run('a', { runId: 'r0', prompt: 'welcome', threadId: 't' });
    await gnl.run('a', { runId: 'r1', prompt: 'my PIN is 4417', threadId: 't', resourceId: 'ayse' });
    const ayse = withSubjectMemory(memory, 'ayse', { journal: j });
    const listed = (await ayse.listThreads!({ resourceId: 'ayse' })).map((r: any) => r.id);
    expect(listed).toEqual(['t']);
    expect((await ayse.getMessages('t')).length).toBeGreaterThan(0);
    await D.eraseSubject(storage, 'ayse');
    expect(JSON.stringify(await memory.getMessages('t'))).not.toContain('4417');
  });

  it('sibling: a thread the memory lists for a user but the record gives to someone else is neither listed nor readable', async () => {
    const { j } = world('basic');
    await seedRun(j, 'r-ayse', { caller: D.user('ayse'), threadId: 't' }); // the store's thread row names her
    const memory = {
      getMessages: async () => [{ content: 'AYSE-SECRET' }], append: async () => {},
      getThreadResource: async () => 'mallory', listThreads: async () => [{ id: 't', resourceId: 'mallory' }],
    } as any;
    const mallory = withSubjectMemory(memory, 'mallory', { journal: j });
    expect(await mallory.listThreads!({ resourceId: 'mallory' })).toEqual([]);
    expect(await mallory.getMessages('t')).toEqual([]);
  });
});

describe('R14: the run\'s owner comes from the thread RECORD, not the memory', () => {
  it('staff starting a run on Ayşe\'s thread acts for Ayşe, even when the memory has drifted', async () => {
    const storage = new InMemoryStorage();
    const j = toJournal(storage.runs) as any;
    const memory = { getMessages: async () => [], append: async () => {}, getThreadResource: async () => 'someone-else' } as any;
    await seedRun(j, 'r-ayse', { caller: D.user('ayse'), threadId: 't' }); // the store's thread row names her
    const gnl = createGnl({ storage, memory, agents: { a: { model: createMockModel(async () => finalTextResult('ok')) } } } as never);
    await gnl.run('a', { runId: 'r', prompt: 'x', threadId: 't', caller: STAFF });
    expect(((await runOwnerOf(j, 'r')) as any).record?.resourceId).toBe('ayse'); // the frozen owner, on the store
    const o = await runOwnerOf(j, 'r');
    expect(o.state === 'owned' && o.owner.kind === 'user' ? o.owner.id : undefined).toBe('ayse');
  });

  it('sibling: a call naming nobody on an owned thread is refused (unknown is closed)', async () => {
    const { gnl } = world('basic');
    await gnl.run('a', { runId: 'r1', prompt: 'x', threadId: 't', resourceId: 'ayse' });
    expect(await attempt(gnl, { runId: 'r2', prompt: 'x', threadId: 't' })).toBe('REFUSED:ThreadOwnerMismatchError');
  });
});

describe('concurrency and clones', () => {
  for (const kind of ['basic', 'agent'] as const) {
    it(`two first claims at once have one winner (${kind})`, async () => {
      const { gnl, j } = world(kind);
      const rs = await Promise.all([
        attempt(gnl, { runId: 'ra', prompt: 'A-SECRET', threadId: 'tc', resourceId: 'ayse' }),
        attempt(gnl, { runId: 'rm', prompt: 'M', threadId: 'tc', resourceId: 'mallory' }),
      ]);
      expect(rs.filter((r) => r === 'ADMITTED')).toHaveLength(1);
      const owner = (await threadOwnerOf(j, undefined, 'tc')).owner;
      expect(rs[owner === 'ayse' ? 0 : 1]).toBe('ADMITTED');
    });
  }

  it('a clone the app gives to Bob is Bob\'s: Ayşe running on it first is refused', async () => {
    const { gnl, seen, memory } = world('agent');
    await gnl.run('a', { runId: 'r1', prompt: 'BOB-SECRET', threadId: 'src', resourceId: 'bob' });
    await memory.cloneThread('src', { newThreadId: 'dst', resourceId: 'bob' });
    seen.length = 0;
    expect(await attempt(gnl, { runId: 'r2', prompt: 'hi', threadId: 'dst', resourceId: 'ayse' })).toBe('REFUSED:ThreadOwnerMismatchError');
    expect(seen.join('')).not.toContain('BOB-SECRET');
  });
});

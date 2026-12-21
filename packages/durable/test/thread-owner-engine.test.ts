// The engine's own thread gate — the one a door without a server in front of it relies on (the
// standalone chat and AG-UI routes). It used to fire only for a memory that can name a thread's owner,
// so with BasicMemory a second user's run on the first user's thread went through and the model was
// handed her history.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, BasicMemory, createGnl, ThreadOwnerMismatchError } from '../src/index.js';
import { user, STAFF } from '../src/contract/identity.js';
import { memoryScopeOf } from '../src/store-scope.js';
import { seedRun } from './store-seed.js';
import { createMockModel, finalTextResult } from './mock.js';

function setup() {
  const storage = new InMemoryStorage();
  const seen: string[] = [];
  const model = createMockModel(async ({ prompt }: any) => { seen.push(JSON.stringify(prompt)); return finalTextResult('ok'); });
  const gnl = createGnl({ storage, memory: new BasicMemory(storage.runs), agents: { a: { model } } } as never);
  return { gnl, seen };
}

describe('the engine refuses a thread that belongs to someone else, whatever the memory', () => {
  it('BasicMemory: a second user cannot run on the first user\'s thread, and the model never sees her history', async () => {
    const { gnl, seen } = setup();
    await gnl.run('a', { runId: 'r-ayse', prompt: 'my PIN is 4417', threadId: 't-ayse', resourceId: 'ayse' } as never);
    seen.length = 0;
    await expect(gnl.run('a', { runId: 'r-mal', prompt: 'what did I say?', threadId: 't-ayse', resourceId: 'mallory' } as never))
      .rejects.toBeInstanceOf(ThreadOwnerMismatchError);
    expect(seen.join('')).not.toContain('4417');
  });

  it('the owner continues her own thread', async () => {
    const { gnl } = setup();
    await gnl.run('a', { runId: 'r1', prompt: 'hi', threadId: 't-ayse', resourceId: 'ayse' } as never);
    await expect(gnl.run('a', { runId: 'r2', prompt: 'again', threadId: 't-ayse', resourceId: 'ayse' } as never)).resolves.toBeDefined();
  });

  it('the workflow door asks the same question', async () => {
    const storage = new InMemoryStorage();
    const gnl = createGnl({
      storage, memory: new BasicMemory(storage.runs),
      agents: { a: { model: createMockModel(async () => finalTextResult('ok')) } },
      workflows: { w: { build: () => [{ id: 's' }], run: async () => ({ ok: true }) } },
    } as never);
    await gnl.run('a', { runId: 'r1', prompt: 'hi', threadId: 't-ayse', resourceId: 'ayse' } as never);
    await expect(gnl.runWorkflow!('w', {}, { runId: 'wf-m', threadId: 't-ayse', resourceId: 'mallory' } as never))
      .rejects.toBeInstanceOf(ThreadOwnerMismatchError);
  });
});

describe('erasing a person takes their threads, and only theirs', () => {
  // B5-S3: a thread is a row of the store (its owner, its messages); a person's run on it is a run row with that
  // thread. No journal keys (`thread:<id>:owner`, `mem:<id>:messages`, `resthr:`) are read or written.
  async function world() {
    const { toJournal } = await import('../src/index.js');
    const j = toJournal(new InMemoryStorage().runs) as any;
    const s = await memoryScopeOf(j, 'test');
    const born = (threadId: string, caller: any) => s.store.memory.createThread({ ...s.at, threadId, caller });
    const say = (threadId: string, text: string) => s.store.messages.append({ ...s.at, threadId, messages: [{ role: 'user', content: text }] });
    const rows = (threadId: string) => s.store.messages.readMessages({ ...s.at, threadId });
    const exists = async (threadId: string) => (await s.store.memory.threadOwnership({ ...s.at, threadId })).exists;
    const ownership = (threadId: string) => s.store.memory.threadOwnership({ ...s.at, threadId });
    return { j, born, say, rows, exists, ownership };
  }

  it('a thread recorded as someone else\'s is left alone, even with a run of theirs on it', async () => {
    const { purgeResource } = await import('../src/index.js');
    const { j, born, say, rows, exists, ownership } = await world();
    await born('t-ayse', user('ayse'));
    await say('t-ayse', 'AYSE');
    // Mallory's own run, on a thread of her own: erasing her takes that, never ayse's thread.
    await born('t-mal', user('mallory'));
    await seedRun(j, 'r-mal', { caller: user('mallory'), threadId: 't-mal' });
    await purgeResource(j, 'mallory');
    expect(await rows('t-ayse')).toHaveLength(1);
    expect(await exists('t-ayse')).toBe(true);
    expect((await ownership('t-ayse')).owner).toBe('ayse'); // still hers, not re-owned by the erasure
    expect(await exists('t-mal')).toBe(false);
  });

  it('with no record and two people\'s traces on a thread, neither erasure takes it', async () => {
    const { purgeResource } = await import('../src/index.js');
    const { j, born, say, rows, exists } = await world();
    // A thread nobody owns (born staff's, as a memory that names no owner makes it). The store no longer lets a
    // person's run onto it (the traces the old journal kept for two people on one thread cannot arise), and
    // erasing either person leaves it.
    await born('shared', STAFF);
    await say('shared', 'k');
    await expect(seedRun(j, 'r-p1', { caller: user('p-1'), threadId: 'shared' })).rejects.toBeInstanceOf(ThreadOwnerMismatchError);
    await expect(seedRun(j, 'r-p2', { caller: user('p-2'), threadId: 'shared' })).rejects.toBeInstanceOf(ThreadOwnerMismatchError);
    await purgeResource(j, 'p-1');
    await purgeResource(j, 'p-2');
    expect(await exists('shared')).toBe(true);
    expect(await rows('shared')).toHaveLength(1);
  });

  it('their own thread goes, owner record included', async () => {
    const { purgeResource } = await import('../src/index.js');
    const { j, born, say, rows, exists } = await world();
    await born('t-m', user('mallory'));
    await say('t-m', 'M');
    expect(await rows('t-m')).toHaveLength(1); // precondition: there is something to take
    await purgeResource(j, 'mallory');
    expect(await rows('t-m')).toEqual([]);
    expect(await exists('t-m')).toBe(false);
  });
});

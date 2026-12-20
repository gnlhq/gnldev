// Invariant: an observation's embedding is computed once and kept as the THREAD's step on the store (`proc:vec:<level>:<seq>`),
// never as a step of an `om:` pseudo-run (the run-id grammar refuses that family, so indexing used to throw). A second call, and
// two concurrent calls, do not embed again and get the first stored vector; a thread that is not live is refused and nothing is
// written (neither a vector nor an embedding step).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, createGnl, user, type Observation } from '@gnldev/durable';
import { memoryPreset } from '../src/index.js';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
const usage = { inputTokens: { total: 1, text: 1 }, outputTokens: { total: 1, text: 1, reasoning: undefined }, totalTokens: 2 };
const echo: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'e', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
};

const obs: Observation = { id: 'obs-0', text: 'the user owns a car', createdAt: 1, sourceIds: ['0'], level: 0, threadId: 't-1', fromSeq: 0, toSeq: 0 };

function setup() {
  const storage = new InMemoryStorage();
  const calls: string[][] = [];
  let n = 0;
  // Every call returns a DIFFERENT vector, so "got the first stored one" is distinguishable from "embedded again".
  const embed = async (texts: string[]) => { calls.push(texts); n += 1; return texts.map(() => [n, 1, 0]); };
  const mem: any = memoryPreset(storage as any, 'chat', { observationalMemory: { observerModel: echo, omVectors: { store: storage.vectors!, embed } } as any });
  const gnl = createGnl({ storage, memory: mem, agents: { a: { model: echo } } } as any);
  // A thread is live once a run has written to it.
  const live = (id: string) => gnl.run('a', { runId: `run-${id}`, prompt: 'hi', threadId: id, caller: user('u1') });
  return { storage, mem, calls, live };
}
const stored = async (storage: InMemoryStorage) =>
  (await storage.vectors!.query([1, 1, 0], 10)).map((m) => ({ id: m.id, embedding: (m as any).embedding }));

describe('observation embedding is the thread\'s step on the store', () => {
  it('a second call does not embed again; the vector row holds the first embedding', async () => {
    const { storage, mem, calls, live } = setup();
    await live('t-1');
    await (mem as any).indexObservationVector('t-1', 0, 0, obs);
    expect(calls).toHaveLength(1);
    const first = await stored(storage);
    expect(first.map((v) => v.id)).toEqual(['om:t-1:0:0']);
    await (mem as any).indexObservationVector('t-1', 0, 0, obs);
    expect(calls).toHaveLength(1); // memoized: embed was not called again
    expect(await stored(storage)).toEqual(first);
  });

  it('two concurrent calls on the same (level, seq) embed at most once between them and leave one vector, the first stored', async () => {
    const { storage, mem, calls, live } = setup();
    await live('t-1');
    await Promise.all([(mem as any).indexObservationVector('t-1', 0, 0, obs), (mem as any).indexObservationVector('t-1', 0, 0, obs)]);
    const rows = await stored(storage);
    expect(rows.map((v) => v.id)).toEqual(['om:t-1:0:0']);
    // Whichever writer's embedding was stored first is the one both used: the row equals what a later call reads back.
    const before = calls.length;
    await (mem as any).indexObservationVector('t-1', 0, 0, obs);
    expect(calls.length).toBe(before);
    expect(await stored(storage)).toEqual(rows);
    const vectors = new Set(rows.map((r) => JSON.stringify(r.embedding)));
    expect(vectors.size).toBe(1);
  });

  it('another (level, seq) is its own step: it embeds', async () => {
    const { storage, mem, calls, live } = setup();
    await live('t-1');
    await (mem as any).indexObservationVector('t-1', 0, 0, obs);
    await (mem as any).indexObservationVector('t-1', 1, 0, { ...obs, id: 'obs-r0', level: 1 });
    expect(calls).toHaveLength(2);
  });

  it('a thread that is not live: ThreadMissingError, no embedding stored, no vector written', async () => {
    const { storage, mem, calls, live } = setup();
    await expect((mem as any).indexObservationVector('ghost', 0, 0, { ...obs, threadId: 'ghost' })).rejects.toMatchObject({ name: 'ThreadMissingError' });
    expect(await stored(storage)).toEqual([]);
    // Nothing was kept as the thread's step: once the thread exists, the embed runs (the refused call memoized nothing).
    const before = calls.length;
    await live('ghost');
    await (mem as any).indexObservationVector('ghost', 0, 0, { ...obs, threadId: 'ghost' });
    expect(calls).toHaveLength(before + 1); // embedded again: the refused call left no stored step to reuse
    expect((await stored(storage)).map((v) => v.id)).toEqual(['om:ghost:0:0']);
  });
});

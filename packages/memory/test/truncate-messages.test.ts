// FLOW-10: AgentMemory.truncateMessagesAfter — index→seq conversion on top of the store's truncation (positions start at 1).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { AgentMemory } from '../src/index.js';
import { convOf } from './store-rows.js';

const u = (content: string) => ({ role: 'user', content });

describe('FLOW-10 AgentMemory.truncateMessagesAfter', () => {
  it('afterIndex=1 on a 5-message thread: removes 3, keeps the first 2, getMessages reflects it', async () => {
    const mem = new AgentMemory({ storage: new InMemoryStorage() });
    await mem.append('t', [u('m0'), u('m1'), u('m2'), u('m3'), u('m4')]);

    const removed = await mem.truncateMessagesAfter('t', 1);
    expect(removed).toBe(3);

    const left = await mem.getMessages('t');
    expect(left).toEqual([u('m0'), u('m1')]);
  });

  it('afterIndex=-1: clears the entire thread history', async () => {
    const mem = new AgentMemory({ storage: new InMemoryStorage() });
    await mem.append('t', [u('m0'), u('m1'), u('m2')]);

    const removed = await mem.truncateMessagesAfter('t', -1);
    expect(removed).toBe(3);
    expect(await mem.getMessages('t')).toEqual([]);
  });

  it('afterIndex out of range (>= displayed length) is a no-op: returns 0, nothing removed', async () => {
    const mem = new AgentMemory({ storage: new InMemoryStorage() });
    await mem.append('t', [u('m0'), u('m1')]);

    expect(await mem.truncateMessagesAfter('t', 5)).toBe(0);
    expect(await mem.getMessages('t')).toEqual([u('m0'), u('m1')]);
  });

  it('afterIndex < -1 is a no-op: returns 0, nothing removed', async () => {
    const mem = new AgentMemory({ storage: new InMemoryStorage() });
    await mem.append('t', [u('m0'), u('m1')]);

    expect(await mem.truncateMessagesAfter('t', -2)).toBe(0);
    expect(await mem.getMessages('t')).toEqual([u('m0'), u('m1')]);
  });

  it('index base matches getMessages(threadId) (no opts) exactly, including the recentN window', async () => {
    // recentN=2 → getMessages(threadId) with no opts returns only the LAST 2 messages (see agent-memory.ts).
    // afterIndex must be relative to THAT windowed list, not the full underlying history.
    const mem = new AgentMemory({ storage: new InMemoryStorage(), recentN: 2 });
    await mem.append('t', [u('m0'), u('m1'), u('m2'), u('m3')]);
    expect(await mem.getMessages('t')).toEqual([u('m2'), u('m3')]); // the windowed list Studio would show

    // afterIndex=0 → keep displayed[0] ('m2', real seq 2), drop everything after it (only 'm3', seq 3).
    // 3 messages remain (m0, m1, m2); with recentN=2, getMessages(threadId) again returns only the last 2.
    const removed = await mem.truncateMessagesAfter('t', 0);
    expect(removed).toBe(1);
    expect(await mem.getMessages('t')).toEqual([u('m1'), u('m2')]);
  });

  it('the store always truncates: a memory store without deleteMessagesAfter changes nothing, and the answer is never null', async () => {
    const storage = new InMemoryStorage();
    // The legacy memory port's optional capability is not what AgentMemory truncates through any more.
    (storage.memory as any).deleteMessagesAfter = undefined;
    const mem = new AgentMemory({ storage });
    await mem.append('t', [u('m0'), u('m1')]);

    const result = await mem.truncateMessagesAfter('t', 0);
    expect(result).toBe(1);
    expect(await mem.getMessages('t')).toEqual([u('m0')]);
  });
});

// Observational memory after a truncation. The cursor used to stay past the cut; the store hands the
// next messages the freed positions, so the next turn sat BELOW the cursor and never reached the model.
describe('truncateMessagesAfter brings observational memory back in line', () => {
  const om = { enabled: true, observerModel: {} };
  const ctxTexts = async (mem: AgentMemory) =>
    ((await mem.loadContext('t', {})).messages ?? []).map((m: any) => (typeof m.content === 'string' ? m.content : ''));

  it('a turn written after the cut reaches the context, and a summary of deleted messages does not', async () => {
    const storage = new InMemoryStorage();
    const mem = new AgentMemory({ storage, observationalMemory: om });
    await mem.append('t', [u('m0'), u('m1'), u('m2'), u('m3')]);
    const c = await convOf(storage);
    await c.memory.commitObservation({ ...c.at, threadId: 't', n: 0, fromSeq: 1, toSeq: 4, text: 'SUMMARY-0-3', sourceSeqs: [1, 2, 3, 4] });

    expect(await mem.truncateMessagesAfter('t', 0)).toBe(3);
    await mem.append('t', [u('NEW')]);

    const texts = await ctxTexts(mem);
    expect(texts).toContain('NEW');
    expect(texts).toContain('m0'); // covered by the dropped observation, so shown raw again
    expect(texts.join('\n')).not.toContain('SUMMARY-0-3');
  });

  it('an observation wholly before the cut is kept, and so is the cursor', async () => {
    const storage = new InMemoryStorage();
    const mem = new AgentMemory({ storage, observationalMemory: om });
    await mem.append('t', [u('m0'), u('m1'), u('m2'), u('m3')]);
    const c = await convOf(storage);
    await c.memory.commitObservation({ ...c.at, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'SUMMARY-0-1', sourceSeqs: [1, 2] });

    await mem.truncateMessagesAfter('t', 2); // displayed = all 4 (recentN 6) → cut at seq 3
    expect((await c.memory.omState({ ...c.at, threadId: 't' }))!.observedSeq).toBe(2);
    const texts = await ctxTexts(mem);
    expect(texts[0]).toContain('SUMMARY-0-1');
    expect(texts.slice(1)).toEqual(['m2']);
  });

  it('a dropped reflection gives back the observations it condensed that survive the cut', async () => {
    const storage = new InMemoryStorage();
    const mem = new AgentMemory({ storage, observationalMemory: om });
    await mem.append('t', [u('m0'), u('m1'), u('m2'), u('m3')]);
    const c = await convOf(storage);
    await c.memory.commitObservation({ ...c.at, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'A-0-1', sourceSeqs: [1, 2] });
    await c.memory.commitObservation({ ...c.at, threadId: 't', n: 1, fromSeq: 3, toSeq: 4, text: 'B-2-3', sourceSeqs: [3, 4] });
    await c.memory.commitReflection({ ...c.at, threadId: 't', m: 0, text: 'R-0-3', sourceIds: ['obs-0', 'obs-1'], fromSeq: 1, toSeq: 4 });

    await mem.truncateMessagesAfter('t', 1); // cut at seq 2: b and r go, a comes back
    const texts = (await ctxTexts(mem)).join('\n');
    expect(texts).toContain('A-0-1');
    expect(texts).not.toContain('B-2-3');
    expect(texts).not.toContain('R-0-3');
    expect((await c.memory.omState({ ...c.at, threadId: 't' }))!.observedSeq).toBe(2);
  });
});

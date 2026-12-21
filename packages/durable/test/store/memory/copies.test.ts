// The copies (plan A11b; §3b P12 clone, P13 import), on every store: the rules today's code does not have, and the
// resume cases. Today a clone copies everything at once with no identity, no owner rule and no observation vectors
// (`memory/src/agent-memory.ts:1011-1033`), and an import is one append (`durable/src/contract/storage.ts:226-241`).
//   - THE OWNER RULE (MB3): a source that names a person is cloned only to that person; nothing is written otherwise.
//   - THE LAST TRANSACTION (P12 step 4): observations wholly below `:hi`, `condensed` kept only when a copied
//     reflection names the row, the counters derived from the rows copied, the observation vectors under new ids,
//     the thread's working memory; the destination `live`; a turn on it takes the number after the copy.
//   - THE SOURCE PURGED AND RE-CREATED UNDER ITS ID DURING A RESUMED CLONE (MC2, NB1): the clone stops with the typed
//     error, nothing of the new owner's is read, the destination stays `building`, refused to turns, and purgeable.
//   - THE ITEMS, CHECKED BEFORE ANY WRITE (MD7), and positions into an existing thread refused (MD4): nothing written.
//   - THE OWNER CLAIMED BETWEEN CHUNKS OF AN IMPORT (MD1), after a kill: the call again writes nothing more.
import { expect } from 'vitest';
import { UNKNOWN, staff, user } from '../../../src/contract/identity.js';
import { ImportItemsError, ThreadCopyConflictError, ThreadCopyStoppedError } from '../../../src/store/memory/errors.js';
import { countRows, eachLeg, messagesBy, openMemory, runOn, setRunState, threadWith, type MemoryStore } from './fixture.js';

/** The statement number of the first statement of the k-th transaction labelled `label` in a recorded call of `op`. */
function firstOf(f: MemoryStore, op: string, label: string, k: number, mark: number): number {
  const rows = f.since(op, mark);
  const ids = [...new Set(rows.filter((r) => r.tx?.label === label).map((r) => r.tx!.id))];
  const id = ids[k - 1];
  return rows.findIndex((r) => r.tx?.id === id) + 1;
}

async function seeded(f: MemoryStore, o: string, who = 'ann'): Promise<void> {
  const m = f.memory;
  await threadWith(f.store, o, 't', 5, who);
  await setRunState(f.store, o, 'run-t', { outcome: 'completed' });
  await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2], vectorPending: true });
  await m.writeObservationVector({ orgId: o, threadId: 't', level: 0, seq: 0, embedding: [1, 0] });
  await m.commitObservation({ orgId: o, threadId: 't', n: 1, fromSeq: 3, toSeq: 4, text: 'b', sourceSeqs: [3, 4] });
  await m.commitReflection({ orgId: o, threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0'], fromSeq: 1, toSeq: 2 });
  // A reflection that reaches the source's next number is not copied, so its sources stay active.
  await m.commitReflection({ orgId: o, threadId: 't', m: 1, text: 'r2', sourceIds: ['obs-1'] });
  await m.setWorkingMemory({ orgId: o, key: 'thread:t', data: { k: 1 } });
}

eachLeg('memory copies', (leg, it) => {
  it('a clone: the owner rule refuses another person; the last transaction copies what is below :hi and derives the counters', async () => {
    const f = await openMemory(await leg.fresh());
    const m = f.memory;
    await seeded(f, 'o');
    await expect(m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'c', resourceId: 'bob' })).rejects.toBeInstanceOf(ThreadCopyConflictError);
    expect(await countRows(f.store, 'threads', { org_id: 'o', thread_id: 'c' })).toBe(0);
    const out = await m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'c', chunk: 2 });
    expect(out).toMatchObject({ resumed: false, already: false, record: { id: 'c', resourceId: 'ann', parentThreadId: 't' } });
    expect((await m.portGetMessages({ orgId: 'o', threadId: 'c' })).items.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5]);
    const obs = await m.getObservations({ orgId: 'o', threadId: 'c' });
    // obs-r1 (no range) is not copied, so obs-1, which it condensed, is active again; obs-0 stays condensed by obs-r0.
    expect(obs.map((x) => [x.id, x.condensed === true])).toEqual([['obs-0', true], ['obs-1', false], ['obs-r0', false]]);
    expect(await m.omState({ orgId: 'o', threadId: 'c' })).toMatchObject({ observedSeq: 4, observeSeq: 2, reflectSeq: 1, nextPos: 3 });
    expect(await m.getWorkingMemory({ orgId: 'o', key: 'thread:c' })).toEqual({ k: 1 });
    expect((await m.queryVectors({ orgId: 'o', embedding: [1, 0], threadId: 'c' })).map((v) => v.id)).toEqual(['om:c:0:0']);
    // Called again: finished, nothing written (MC7); a turn on the copy takes the number after it.
    expect(await m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'c' })).toMatchObject({ already: true });
    const e = await runOn(f.store, 'o', 'run-c', 'c');
    await messagesBy(f.store, 'o', 'run-c', e, 'c', ['next']);
    expect((await m.portGetMessages({ orgId: 'o', threadId: 'c' })).items.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    await f.store.close();
  }, 60_000);

  it('the source purged and re-created under its id by another person during a resumed clone: stopped, nothing of theirs copied', async () => {
    const f = await openMemory(await leg.fresh());
    const m = f.memory;
    await seeded(f, 'ref');
    const mk = f.mark();
    await m.cloneThread({ orgId: 'ref', srcThreadId: 't', newThreadId: 'c', chunk: 2 });
    const n = firstOf(f, 'memory.cloneThread', 'memory.cloneChunk', 2, mk);
    expect(n).toBeGreaterThan(1);
    await seeded(f, 'o');
    f.arm({ operation: 'memory.cloneThread', statement: n, mode: { kind: 'throw' } });
    await expect(m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'c', chunk: 2 })).rejects.toThrow(/injected fault/);
    await m.purgeThread({ orgId: 'o', threadId: 't' });
    // Bob's new thread under the same id (a new run: the purge left run-t's `erased` tombstone, BL16).
    const e = await runOn(f.store, 'o', 'run-bob', 't', 'bob');
    await messagesBy(f.store, 'o', 'run-bob', e, 't', ['b1', 'b2', 'b3', 'b4']);
    await expect(m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'c', chunk: 2 })).rejects.toBeInstanceOf(ThreadCopyStoppedError);
    // D holds only ann's first chunk, stays `building`, is refused to turns and read as no thread, and is purged whole.
    expect(await countRows(f.store, 'messages', { org_id: 'o', thread_id: 'c' })).toBe(2);
    expect(await m.getThread({ orgId: 'o', threadId: 'c' })).toBeUndefined();
    await expect(runOn(f.store, 'o', 'run-c', 'c')).rejects.toThrow(/c/);
    expect((await m.purgeThread({ orgId: 'o', threadId: 'c' })).found).toBe(true);
    expect(await countRows(f.store, 'messages', { org_id: 'o', thread_id: 'c' })).toBe(0);
    await f.store.close();
  }, 60_000);

  it('an import: the items checked before any write, positions only into a new thread, an export built then live', async () => {
    const f = await openMemory(await leg.fresh());
    const m = f.memory;
    const at = (seq: number) => ({ seq, role: 'user', content: `x${seq}`, text: `x${seq}` });
    const refused = [
      { items: [at(1), at(1)] },
      { items: [at(1), { role: 'user', content: 'no seq' }] },
      { items: [at(1), at(2)], observations: [{ id: 'obs-0', level: 0, text: 'o', createdAt: 1, sourceIds: [], fromSeq: 1, toSeq: 3 }] },
      { items: [at(1), at(2), at(3)], observations: [{ id: 'obs-r0', level: 1, text: 'r', createdAt: 1, sourceIds: ['obs-7'] }] },
      { items: [{ role: 'user', content: 'a' }], observations: [{ id: 'obs-0', level: 0, text: 'o', createdAt: 1, sourceIds: [], fromSeq: 1, toSeq: 1 }] },
    ];
    for (const r of refused) await expect(m.importMessages({ orgId: 'o', threadId: 'i', importKey: 'k', caller: user('ann'), ...r } as never)).rejects.toBeInstanceOf(ImportItemsError);
    expect(await countRows(f.store, 'threads', { org_id: 'o', thread_id: 'i' })).toBe(0);
    await threadWith(f.store, 'o', 't', 2);
    await expect(m.importMessages({ orgId: 'o', threadId: 't', importKey: 'k', caller: user('ann'), items: [at(1)] })).rejects.toBeInstanceOf(ImportItemsError);
    expect(await countRows(f.store, 'messages', { org_id: 'o', thread_id: 't' })).toBe(2);
    const out = await m.importMessages({ orgId: 'o', threadId: 'i', importKey: 'k', caller: user('ann'), chunk: 2, items: [at(2), at(5), at(7)],
      observations: [{ id: 'obs-0', level: 0, text: 'o', createdAt: 1, sourceIds: ['2', '5'], fromSeq: 2, toSeq: 5, condensed: true }, { id: 'obs-r0', level: 1, text: 'r', createdAt: 1, sourceIds: ['obs-0'] }] });
    expect(out.record).toMatchObject({ id: 'i', resourceId: 'ann' });
    expect((await m.portGetMessages({ orgId: 'o', threadId: 'i' })).items.map((x) => x.seq)).toEqual([2, 5, 7]);
    expect(await m.omState({ orgId: 'o', threadId: 'i' })).toMatchObject({ observedSeq: 5, observeSeq: 1, reflectSeq: 1, nextPos: 2 });
    expect(await m.importMessages({ orgId: 'o', threadId: 'i', importKey: 'k', caller: user('ann'), items: [at(2), at(5), at(7)] })).toMatchObject({ already: true });
    // Into a live thread: the numbers from `next_seq`, a staff caller on the person's thread.
    await m.importMessages({ orgId: 'o', threadId: 't', importKey: 'k2', caller: staff(), items: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] });
    expect((await m.portGetMessages({ orgId: 'o', threadId: 't' })).items.map((x) => x.seq)).toEqual([1, 2, 3, 4]);
    await f.store.close();
  }, 60_000);

  it('the owner claimed between two chunks of an import (after a kill): the call again writes nothing more into the claimed thread', async () => {
    const f = await openMemory(await leg.fresh());
    const m = f.memory;
    const items = [1, 2, 3, 4].map((n) => ({ role: 'user', content: `x${n}` }));
    await m.createThread({ orgId: 'ref', threadId: 'a', caller: UNKNOWN });
    const mk = f.mark();
    await m.importMessages({ orgId: 'ref', threadId: 'a', importKey: 'k', caller: UNKNOWN, items, chunk: 1 });
    const n = firstOf(f, 'memory.importMessages', 'memory.importChunk', 2, mk);
    await m.createThread({ orgId: 'o', threadId: 'a', caller: UNKNOWN });
    f.arm({ operation: 'memory.importMessages', statement: n, mode: { kind: 'throw' } });
    await expect(m.importMessages({ orgId: 'o', threadId: 'a', importKey: 'k', caller: UNKNOWN, items, chunk: 1 })).rejects.toThrow(/injected fault/);
    expect(await countRows(f.store, 'messages', { org_id: 'o', thread_id: 'a' })).toBe(1);
    await runOn(f.store, 'o', 'run-p', 'a', 'pat');
    await expect(m.importMessages({ orgId: 'o', threadId: 'a', importKey: 'k', caller: UNKNOWN, items, chunk: 1 })).rejects.toThrow();
    await expect(m.importMessages({ orgId: 'o', threadId: 'a', importKey: 'k', caller: staff(), items, chunk: 1 })).rejects.toBeInstanceOf(ThreadCopyStoppedError);
    expect(await countRows(f.store, 'messages', { org_id: 'o', thread_id: 'a' })).toBe(1);
    await f.store.close();
  }, 60_000);
});

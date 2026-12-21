// The rules of package 6 that today's code does not have (plan A11; the owner's decision of 29 Nov 2026: only what the
// 0.18 suite cannot catch on the new store), on every store:
//   - THE OBSERVATIONS' POSITION (PL108d): `pos` from `om_next_pos`, the read ordered by it, `putObservations` setting
//     the counter to the array's length; an un-condensed observation carries no `condensed: false` (F27);
//   - WORKING MEMORY'S KEYS (F28): a key of neither form reads `undefined`, a write refuses it;
//   - THE NAMESPACE RULE and the label check (P8, F29): NULL and a named namespace apart, `''` refused, an id under
//     other labels refused and never relabelled; an observation vector has no owner and is not `visibleTo` its person;
//   - THE THREAD RECORD (F24, F25, F26): `assignThreadOwner` names only a thread with no person; `updated_at` moves at a
//     record's own writes and not at an append; the two list orders; `createThread`'s owner rule (MB16);
//   - truncation: `seq_to` inclusive (a batch ending at the cut stays), the observation vectors go with their rows;
//   - the two optional `Memory` members (PL108b): a page newest first with `nextBefore`, no total; `afterSeq = 0`;
//   - a `building` thread refused by every write and purged by the cleaner past its horizon only (MC12);
//   - ISOLATION: one organization's call never reads or writes another's thread, memory or vector.
import { expect } from 'vitest';
import { user, staff, type UnknownCaller } from '../../../src/contract/identity.js';

const unknown = (): UnknownCaller => ({ kind: 'unknown' });
import { ThreadOwnerMismatchError } from '../../../src/errors.js';
import { ThreadAlreadyOwnedError, ThreadMissingError, VectorLabelConflictError } from '../../../src/store/memory/errors.js';
import { countRows, eachLeg, messagesBy, openMemory, runOn, setThread, threadWith, tick, type MemoryStore } from './fixture.js';

const O = 'org-m';

eachLeg('memory: package 6 rules', (leg, it) => {
  const fresh = async (): Promise<MemoryStore> => openMemory(await leg.fresh());

  it('THE OBSERVATIONS\' POSITION: a reflection sits between the rows it condensed and the next observation; putObservations renumbers 1..n and lowers the counter, and the next insert does not collide', async () => {
    const { store: s, memory: m } = await fresh();
    await threadWith(s, O, 't', 6);
    expect(await m.commitObservation({ orgId: O, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2] })).toBe('committed');
    expect(await m.commitObservation({ orgId: O, threadId: 't', n: 1, fromSeq: 3, toSeq: 4, text: 'b', sourceSeqs: [3, 4] })).toBe('committed');
    expect(await m.commitReflection({ orgId: O, threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0', 'obs-1'], fromSeq: 1, toSeq: 4 })).toBe('committed');
    expect(await m.commitObservation({ orgId: O, threadId: 't', n: 2, fromSeq: 5, toSeq: 6, text: 'c', sourceSeqs: [5, 6] })).toBe('committed');
    // A stale builder (the counter moved): nothing written.
    expect(await m.commitObservation({ orgId: O, threadId: 't', n: 2, fromSeq: 5, toSeq: 6, text: 'c2', sourceSeqs: [5, 6] })).toBe('moved');
    const obs = await m.getObservations({ orgId: O, threadId: 't' });
    expect(obs.map((o) => o.id)).toEqual(['obs-0', 'obs-1', 'obs-r0', 'obs-2']);
    expect(obs.map((o) => o.condensed)).toEqual([true, true, undefined, undefined]);
    expect(obs[2]).toMatchObject({ level: 1, sourceIds: ['obs-0', 'obs-1'], fromSeq: 1, toSeq: 4, threadId: 't' });
    expect(await m.omState({ orgId: O, threadId: 't' })).toMatchObject({ observedSeq: 6, observeSeq: 3, reflectSeq: 1, nextPos: 4 });
    await m.putObservations({ orgId: O, threadId: 't', observations: [obs[3]!, obs[0]!] });
    expect((await m.getObservations({ orgId: O, threadId: 't' })).map((o) => o.id)).toEqual(['obs-2', 'obs-0']);
    expect((await m.omState({ orgId: O, threadId: 't' }))!.nextPos).toBe(2);
    const e = await runOn(s, O, 'r7', 't');
    await messagesBy(s, O, 'r7', e, 't', ['7']);
    expect(await m.commitObservation({ orgId: O, threadId: 't', n: 3, fromSeq: 7, toSeq: 7, text: 'd', sourceSeqs: [7] })).toBe('committed');
    expect((await m.getObservations({ orgId: O, threadId: 't' })).map((o) => o.id)).toEqual(['obs-2', 'obs-0', 'obs-3']);
    await s.close();
  }, 60_000);

  it('truncation: observations over a deleted message go with their vectors, a deleted reflection gives its rows back with no `condensed: false`, and a turn batch ending exactly at the cut stays (inclusive `seq_to`)', async () => {
    const { store: s, memory: m } = await fresh();
    const e = await runOn(s, O, 'r1', 't');
    await messagesBy(s, O, 'r1', e, 't', ['1', '2']);
    const e2 = await runOn(s, O, 'r2', 't');
    await messagesBy(s, O, 'r2', e2, 't', ['3', '4']);
    await m.commitObservation({ orgId: O, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2] });
    await m.commitObservation({ orgId: O, threadId: 't', n: 1, fromSeq: 3, toSeq: 4, text: 'b', sourceSeqs: [3, 4], vectorPending: true });
    expect(await m.writeObservationVector({ orgId: O, threadId: 't', level: 0, seq: 1, embedding: [1, 0] })).toBe('written');
    expect(await m.writeObservationVector({ orgId: O, threadId: 't', level: 0, seq: 1, embedding: [1, 0] })).toBe('done');
    await m.commitReflection({ orgId: O, threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0', 'obs-1'], fromSeq: 1, toSeq: 4 });
    expect(await m.truncateAfterSeq({ orgId: O, threadId: 't', afterSeq: 2 })).toBe(2);
    const obs = await m.getObservations({ orgId: O, threadId: 't' });
    expect(obs.map((o) => o.id)).toEqual(['obs-0']);
    expect('condensed' in obs[0]!).toBe(false);
    expect(await countRows(s, 'vectors', { org_id: O, thread_id: 't' })).toBe(0);
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 't', batchKey: 'mem-user-appended:r1' })).toEqual({ seqFrom: 1, seqTo: 2 });
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 't', batchKey: 'mem-user-appended:r2' })).toBeUndefined();
    expect(await m.omState({ orgId: O, threadId: 't' })).toMatchObject({ observedSeq: 2, observeSeq: 3, reflectSeq: 2 });
    // `afterSeq = 0` clears the thread (the published index -1): the numbers are never reused.
    expect(await m.truncateAfterIndex({ orgId: O, threadId: 't', afterIndex: -1, recentN: 6 })).toBe(2);
    expect(await m.getObservations({ orgId: O, threadId: 't' })).toEqual([]);
    const e3 = await runOn(s, O, 'r3', 't');
    await messagesBy(s, O, 'r3', e3, 't', ['5']);
    expect((await m.recentMessages({ orgId: O, threadId: 't', n: 6 })).map((x) => x.seq)).toEqual([5]);
    await s.close();
  }, 60_000);

  it('getMessagesPage: the full history newest first, `nextBefore` while older rows remain, no total; the kept port\'s getMessages pages by offset with `total`', async () => {
    const { store: s, memory: m } = await fresh();
    await threadWith(s, O, 't', 5);
    const p1 = await m.getMessagesPage({ orgId: O, threadId: 't', limit: 2 });
    expect(p1.items.map((x) => x.seq)).toEqual([5, 4]);
    expect(p1.nextBefore).toBe(4);
    expect('total' in p1).toBe(false);
    const p3 = await m.getMessagesPage({ orgId: O, threadId: 't', limit: 2, before: 2 });
    expect(p3.items.map((x) => x.seq)).toEqual([1]);
    expect(p3.nextBefore).toBeUndefined();
    const port = await m.portGetMessages({ orgId: O, threadId: 't', limit: 2, cursor: '2' });
    expect(port).toMatchObject({ total: 5, nextCursor: '4' });
    expect(port.items.map((x) => x.seq)).toEqual([3, 4]);
    await s.close();
  }, 60_000);

  it('WORKING MEMORY\'S KEYS: `thread:<t>` and `resource:<p>` are the two scopes; any other key reads undefined and a write refuses it with a TypeError', async () => {
    const { store: s, memory: m } = await fresh();
    await threadWith(s, O, 't', 1);
    await m.setWorkingMemory({ orgId: O, key: 'thread:t', data: { a: 1 } });
    await m.setWorkingMemory({ orgId: O, key: 'resource:ann', data: 'text' });
    expect(await m.getWorkingMemory({ orgId: O, key: 'thread:t' })).toEqual({ a: 1 });
    expect(await m.getWorkingMemory({ orgId: O, key: 'resource:ann' })).toBe('text');
    for (const k of ['res:ann', 't', 'thread:', 'org:x:thread:t']) {
      expect(await m.getWorkingMemory({ orgId: O, key: k })).toBeUndefined();
      await expect(m.setWorkingMemory({ orgId: O, key: k, data: 1 })).rejects.toBeInstanceOf(TypeError);
      await expect(m.deleteWorkingMemory({ orgId: O, key: k })).rejects.toBeInstanceOf(TypeError);
    }
    expect(await m.updateWorkingMemory({ orgId: O, scope: { kind: 'thread', id: 't' }, merge: (c) => ({ ...(c as object), b: 2 }) })).toEqual({ a: 1, b: 2 });
    expect(await m.deleteWorkingMemory({ orgId: O, key: 'thread:t' })).toBe(true);
    await expect(m.setWorkingMemory({ orgId: O, key: 'thread:nope', data: 1 })).rejects.toBeInstanceOf(ThreadMissingError);
    await s.close();
  }, 60_000);

  it('THE NAMESPACE RULE and the label check: NULL and a named namespace are two partitions, `\'\'` is refused and matches nothing; an id under other labels is refused, never relabelled; an observation vector has no owner and is not visibleTo its person', async () => {
    const { store: s, memory: m } = await fresh();
    await m.writeVector({ orgId: O, vectorId: 'a', embedding: [1, 0], text: 'A' });
    await m.writeVector({ orgId: O, vectorId: 'b', embedding: [0.9, 0.1], text: 'B', namespace: 'docs', subjectId: 'ann' });
    await expect(m.writeVector({ orgId: O, vectorId: 'c', embedding: [1, 0], namespace: '' })).rejects.toBeInstanceOf(TypeError);
    await expect(m.writeVector({ orgId: O, vectorId: 'b', embedding: [1, 0], namespace: 'docs', subjectId: 'bob' })).rejects.toBeInstanceOf(VectorLabelConflictError);
    await m.writeVector({ orgId: O, vectorId: 'b', embedding: [0, 1], text: 'B2', namespace: 'docs', subjectId: 'ann' });
    const all = await m.queryVectors({ orgId: O, embedding: [1, 0], topK: 10 });
    expect(all.map((x) => [x.id, x.namespace, x.owner])).toEqual([['a', undefined, undefined], ['b', 'docs', 'ann']]);
    expect((await m.queryVectors({ orgId: O, embedding: [1, 0], namespace: 'docs' })).map((x) => x.text)).toEqual(['B2']);
    expect(await m.queryVectors({ orgId: O, embedding: [1, 0], namespace: '' })).toEqual([]);
    await threadWith(s, O, 't', 2, 'ann');
    await m.commitObservation({ orgId: O, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'o', sourceSeqs: [1, 2], vectorPending: true });
    await m.writeObservationVector({ orgId: O, threadId: 't', level: 0, seq: 0, embedding: [1, 0], text: 'o' });
    const om = await m.queryVectors({ orgId: O, embedding: [1, 0], threadId: 't' });
    expect(om).toHaveLength(1);
    expect(om[0]).not.toHaveProperty('owner');
    expect((await m.queryVectors({ orgId: O, embedding: [1, 0], visibleTo: 'ann', topK: 10 })).map((x) => x.id)).toEqual(['b']);
    await s.close();
  }, 60_000);

  it('THE THREAD RECORD: assignThreadOwner names a thread with no person (listed under them, `createdAt` kept) and refuses one that names a person; `updated_at` moves at a record\'s write, not at an append; the two list orders', async () => {
    const { store: s, memory: m } = await fresh();
    const a = await m.createThread({ orgId: O, threadId: 'anon', caller: unknown(), title: 'x' });
    expect(a.created).toBe(true);
    expect(a.record).toMatchObject({ id: 'anon', resourceId: '', title: 'x' });
    await tick(5);
    expect(await m.assignThreadOwner({ orgId: O, threadId: 'anon', subjectId: 'ann' })).toBe('assigned');
    const got = (await m.getThread({ orgId: O, threadId: 'anon' }))!;
    expect(got).toMatchObject({ resourceId: 'ann', createdAt: a.record.createdAt, updatedAt: a.record.updatedAt });
    expect((await m.listThreads({ orgId: O, resourceId: 'ann' })).map((t) => t.id)).toEqual(['anon']);
    await expect(m.assignThreadOwner({ orgId: O, threadId: 'anon', subjectId: 'bob' })).rejects.toBeInstanceOf(ThreadAlreadyOwnedError);
    expect(await m.assignThreadOwner({ orgId: O, threadId: 'none', subjectId: 'bob' })).toBe('gone');
    // `updated_at`: an append does not move it; updateThread does. The port lists by it, the memory by activity.
    await threadWith(s, O, 't1', 1);
    await tick(5);
    await threadWith(s, O, 't2', 1);
    const before = (await m.getThread({ orgId: O, threadId: 't1' }))!;
    await tick(5);
    const e = await runOn(s, O, 'more', 't1');
    await messagesBy(s, O, 'more', e, 't1', ['x']);
    expect((await m.getThread({ orgId: O, threadId: 't1' }))!.updatedAt).toBe(before.updatedAt);
    expect((await m.listAllThreads({ orgId: O })).map((t) => t.id)).toEqual(['t1', 't2', 'anon']);
    await tick(5);
    const u = await m.updateThread({ orgId: O, threadId: 't2', title: 'T' });
    expect(u.updatedAt).toBeGreaterThan(before.updatedAt);
    const port = await m.portListThreads({ orgId: O, limit: 2 });
    expect(port.items.map((t) => t.id)).toEqual(['t2', 't1']);
    expect(port).toMatchObject({ total: 3, nextCursor: '2' });
    expect((await m.portListThreads({ orgId: O, resourceId: '' })).total).toBe(0);
    expect(await m.listThreads({ orgId: O, resourceId: '' })).toEqual([]);
    await s.close();
  }, 60_000);

  it('createThread (MB16): the same owner gets the row unchanged, an anonymous row is claimed by a named caller, another person is refused; no write upserts the record', async () => {
    const { store: s, memory: m } = await fresh();
    const a = await m.createThread({ orgId: O, threadId: 't', caller: user('ann'), title: 'first', metadata: { k: 1 } });
    const again = await m.createThread({ orgId: O, threadId: 't', caller: user('ann'), title: 'second' });
    expect(again).toMatchObject({ created: false, record: { title: 'first', metadata: { k: 1 }, updatedAt: a.record.updatedAt } });
    await expect(m.createThread({ orgId: O, threadId: 't', caller: user('bob') })).rejects.toBeInstanceOf(ThreadOwnerMismatchError);
    expect((await m.createThread({ orgId: O, threadId: 't', caller: staff() })).created).toBe(false);
    await m.createThread({ orgId: O, threadId: 'u', caller: unknown() });
    expect((await m.createThread({ orgId: O, threadId: 'u', caller: user('bob') })).record.resourceId).toBe('bob');
    await s.close();
  }, 60_000);

  it('a `building` thread: every write refuses it; the cleaner purges it only past its horizon (MC12)', async () => {
    const { store: s, memory: m } = await fresh();
    await m.createThread({ orgId: O, threadId: 'b', caller: user('ann') });
    await setThread(s, O, 'b', { state: 'building' });
    await expect(m.updateThread({ orgId: O, threadId: 'b', title: 'x' })).rejects.toThrow(/being built|copy not finished/);
    await expect(m.setWorkingMemory({ orgId: O, key: 'thread:b', data: 1 })).rejects.toBeInstanceOf(ThreadMissingError);
    await expect(m.truncateAfterSeq({ orgId: O, threadId: 'b', afterSeq: 0 })).rejects.toBeInstanceOf(ThreadMissingError);
    expect(await m.commitObservation({ orgId: O, threadId: 'b', n: 0, fromSeq: 1, toSeq: 1, text: 'o', sourceSeqs: [1] })).toBe('moved');
    expect(await m.getThread({ orgId: O, threadId: 'b' })).toBeUndefined();
    expect((await m.sweepBuildingThreads({ orgId: O, horizonMs: 3_600_000 })).purged).toEqual([]);
    await setThread(s, O, 'b', { ageMs: 2 * 3_600_000 });
    expect((await m.sweepBuildingThreads({ orgId: O, horizonMs: 3_600_000 })).purged).toEqual(['b']);
    expect(await countRows(s, 'threads', { org_id: O, thread_id: 'b' })).toBe(0);
    await s.close();
  }, 60_000);

  it('ISOLATION: one organization never reads, writes or purges another\'s thread, working memory, observations or vectors under the same ids', async () => {
    const { store: s, memory: m } = await fresh();
    for (const o of ['oa', 'ob']) {
      await threadWith(s, o, 't', 2);
      await m.setWorkingMemory({ orgId: o, key: 'thread:t', data: o });
      await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: o, sourceSeqs: [1, 2] });
      await m.writeVector({ orgId: o, vectorId: 'v', embedding: [1, 0], text: o });
    }
    await m.truncateAfterSeq({ orgId: 'oa', threadId: 't', afterSeq: 1 });
    expect((await m.portGetMessages({ orgId: 'ob', threadId: 't' })).total).toBe(2);
    expect((await m.getObservations({ orgId: 'ob', threadId: 't' })).map((x) => x.text)).toEqual(['ob']);
    expect((await m.queryVectors({ orgId: 'ob', embedding: [1, 0] })).map((x) => x.text)).toEqual(['ob']);
    await m.purgeThread({ orgId: 'oa', threadId: 't', allowInFlight: true });
    expect(await m.getThread({ orgId: 'oa', threadId: 't' })).toBeUndefined();
    expect(await m.getWorkingMemory({ orgId: 'ob', key: 'thread:t' })).toBe('ob');
    expect(await m.getThread({ orgId: 'ob', threadId: 't' })).toBeDefined();
    expect(await countRows(s, 'runs', { org_id: 'ob', thread_id: 't' })).toBe(1);
    await s.close();
  }, 60_000);
});

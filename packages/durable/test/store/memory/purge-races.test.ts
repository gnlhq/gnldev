// The thread purge against the writers of its runs, under THE INTERLEAVING STEPPER (plan A11 DONE, A11b), and the
// scope rules today's code does not have, on every store:
//   - QB1: the purge stepped at every statement against an enqueue that names a run of the thread: the purge refuses
//     (the run is held by the job), or the enqueue is refused; never a job holding a run of a purged thread.
//   - BL15: the purge ("in flight allowed") stepped at every statement against the turn's "complete": the completion
//     rolls back on `deleting` or a missing run; no message is ever left in the purged thread.
//   - `sweepThreads` (THE TOMBSTONE RULE): an idle thread is removed with NO tombstone (its run id may start again),
//     a young one and one with a run in flight are kept.
//   - P9 THE SCOPE PROMISE: thread scope returns the thread's own rows, person scope only the person's live threads,
//     never another person's or another organization's.
//   - P14, the person's part: their vectors and working memory, nothing of anyone else.
import { expect } from 'vitest';
import { engineOf } from '../../../src/store/port.js';
import { erasePersonMemoryIn } from '../../../src/store/memory/sql-builders.js';
import { erasePersonMemoryInMongo } from '../../../src/store/memory/mongo-builders.js';
import { stepAt } from '../stepper.js';
import { tombOf } from '../cancel/fixture.js';
import { countRows, eachLeg, openMemory, runOn, setRunState, setThread, threadWith, type MemoryStore } from './fixture.js';

async function statementsOf(r: MemoryStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call().catch(() => undefined);
  return r.since(op, m).length;
}
const half = (key: string, ...texts: string[]) => ({ batchKey: key, messages: texts.map((t) => ({ role: 'assistant', content: [{ type: 'text', text: t }], text: t })) });

eachLeg('memory purge races and scopes', (leg, it) => {
  it('QB1: the purge stepped at every statement against an enqueue naming a run of the thread: one of them refuses', async () => {
    const r = await openMemory(await leg.fresh(), { packages: ['memory', 'queue'] });
    const prep = async (o: string) => { await threadWith(r.store, o, 't', 1); await setRunState(r.store, o, 'run-t', { outcome: 'completed' }); };
    const purge = (o: string) => r.memory.purgeThread({ orgId: o, threadId: 't' });
    const enqueue = (o: string) => r.store.queue.enqueueJob({ orgId: o, ownerKind: 'staff', jobId: 'j', kind: 'mail', payload: {}, runId: 'run-t' });
    await prep('scratch');
    const N = await statementsOf(r, 'memory.purgeThread', () => purge('scratch'));
    expect(N).toBeGreaterThanOrEqual(10);
    for (let n = 1; n <= N; n++) {
      const o = `q${n}`;
      await prep(o);
      const out = await stepAt(r, 'memory.purgeThread', n, () => purge(o), () => enqueue(o));
      expect([out.first.status, out.second.status].sort(), `at statement ${n}`).toEqual(['fulfilled', 'rejected']);
      if (out.first.status === 'fulfilled') expect(await countRows(r.store, 'jobs', { org_id: o })).toBe(0);
      else expect(await countRows(r.store, 'runs', { org_id: o, run_id: 'run-t' })).toBe(1);
    }
    await r.store.close();
  }, 300_000);

  it('BL15: the purge (in flight allowed) stepped at every statement against the turn\'s completion: no message left in the purged thread', async () => {
    const r = await openMemory(await leg.fresh());
    const prep = async (o: string) => runOn(r.store, o, 'run-x', 't');
    const purge = (o: string) => r.memory.purgeThread({ orgId: o, threadId: 't', allowInFlight: true });
    const complete = (o: string, e: number) => r.store.endings.completeRun({ orgId: o, runId: 'run-x', attemptEpoch: e, thread: { threadId: 't', produced: half('mem-appended:run-x', 'a') } });
    const e0 = await prep('scratch');
    const N = await statementsOf(r, 'memory.purgeThread', () => purge('scratch'));
    void e0;
    for (let n = 1; n <= N; n++) {
      const o = `b${n}`;
      const e = await prep(o);
      const out = await stepAt(r, 'memory.purgeThread', n, () => purge(o), () => complete(o, e));
      expect(out.first.status, `the purge at ${n}`).toBe('fulfilled');
      if (out.second.status === 'fulfilled') expect(['completed', 'thread-not-live', 'no-run']).toContain((out.second.value as { outcome: string }).outcome);
      expect(await countRows(r.store, 'messages', { org_id: o, thread_id: 't' }), `messages after a purge stepped at ${n}`).toBe(0);
      expect(await countRows(r.store, 'threads', { org_id: o, thread_id: 't' })).toBe(0);
    }
    await r.store.close();
  }, 300_000);

  it('sweepThreads: an idle thread removed with no tombstone, a young one and one with a run in flight kept', async () => {
    const r = await openMemory(await leg.fresh());
    const m = r.memory;
    for (const t of ['old', 'busy', 'young']) await threadWith(r.store, 'o', t, 1);
    await setRunState(r.store, 'o', 'run-old', { outcome: 'completed' });
    await setThread(r.store, 'o', 'old', { ageMs: 60_000 });
    await setThread(r.store, 'o', 'busy', { ageMs: 60_000 });
    const out = await m.sweepThreads({ orgId: 'o', olderThanMs: 10_000 });
    expect(out).toMatchObject({ purged: ['old'], keptInFlight: ['busy'], keptNoTs: 0 });
    expect(await tombOf(r.store, 'o', 'run-old')).toBeUndefined();
    expect(await countRows(r.store, 'threads', { org_id: 'o' })).toBe(2);
    // No tombstone: the run id starts again (a `purgeThread` would have refused it, BL16).
    await runOn(r.store, 'o', 'run-old', 'old2');
    await r.store.close();
  }, 60_000);

  it('P9 THE SCOPE PROMISE and P14\'s person part: recall never crosses a person or an organization; the erasure deletes only the person\'s rows', async () => {
    const r = await openMemory(await leg.fresh());
    const m = r.memory;
    const say = async (o: string, run: string, t: string, who: string, texts: Array<[string, number[]]>) => {
      const e = await runOn(r.store, o, run, t, who);
      await r.store.messages.writeAhead({ orgId: o, runId: run, attemptEpoch: e, threadId: t, user: { batchKey: `mem-user-appended:${run}`, messages: texts.map(([x, v]) => ({ role: 'user', content: x, text: x, embedding: v })) } });
    };
    await say('o', 'r1', 'a1', 'ann', [['ann one', [1, 0]], ['ann two', [0.9, 0.1]]]);
    await say('o', 'r2', 'a2', 'ann', [['ann three', [0.8, 0.2]]]);
    await say('o', 'r3', 'b1', 'bob', [['bob secret', [1, 0]]]);
    await say('p', 'r4', 'a1', 'ann', [['other org', [1, 0]]]);
    const texts = (xs: Array<{ text?: string }>) => xs.map((x) => x.text).sort();
    expect(texts(await m.recallMessages({ orgId: 'o', threadId: 'a1', embedding: [1, 0], topK: 10 }))).toEqual(['ann one', 'ann two']);
    expect(texts(await m.recallMessages({ orgId: 'o', threadId: 'a1', embedding: [1, 0], subjectId: 'ann', topK: 10 }))).toEqual(['ann one', 'ann three', 'ann two']);
    expect(texts(await m.portRecall({ orgId: 'o', threadId: 'a1', embedding: [1, 0], opts: { scope: 'resource', resourceId: 'ann', topK: 10 } }))).toEqual(['ann one', 'ann three', 'ann two']);
    expect((await m.recallMessages({ orgId: 'o', threadId: 'a1', embedding: [1, 0], topK: 1, messageRange: 1 })).map((x) => [x.text, x.score !== undefined])).toEqual([['ann one', true], ['ann two', false]]);
    // The person's erasure part: ann's vectors and working memory in `o`, nothing of bob's or of `p`.
    for (const [o, who] of [['o', 'ann'], ['o', 'bob'], ['p', 'ann']] as const) {
      await m.writeVector({ orgId: o, vectorId: `v-${who}`, embedding: [1, 0], subjectId: who });
      await m.setWorkingMemory({ orgId: o, key: `resource:${who}`, data: { who } });
    }
    const e = engineOf(r.store);
    const out = e.family === 'sql' ? await e.transaction((q) => erasePersonMemoryIn(q, 'o', 'ann'), { label: 'test.erase' }) : await e.transaction((q) => erasePersonMemoryInMongo(q, 'o', 'ann'), { label: 'test.erase' });
    expect(out).toEqual({ vectors: 1, workingMemory: 1 });
    expect(await countRows(r.store, 'vectors', { org_id: 'o' })).toBe(1);
    expect(await m.getWorkingMemory({ orgId: 'o', key: 'resource:bob' })).toEqual({ who: 'bob' });
    expect(await m.getWorkingMemory({ orgId: 'p', key: 'resource:ann' })).toEqual({ who: 'ann' });
    await r.store.close();
  }, 60_000);
});

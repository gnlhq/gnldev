// The conversation-and-memory domain under a kill at EVERY statement (plan §2.8 "Crash"; A11): for each path, the
// statements are counted from a recorded run on the store; then, for every N, the call is killed before statement N is
// sent and after it ran, the store is closed and opened again (a process that died), the thread's claims are checked,
// and the call again must end exactly as the uninterrupted one: a truncation, a builder's commit, a reflection, a
// working-memory merge, a vector write, and the thread purge (its start, the run batches, the tables, threads last;
// partial and resumable: a mark once written is never put back, and the purge called again finishes it).
import { expect, vi } from 'vitest';
import type { MemoryOps } from '../../../src/store/memory/types.js';
import type { Target } from '../harness.js';
import { tombOf } from '../cancel/fixture.js';
import { countRows, eachLeg, openMemory, runOn, setRunState, setThread, spendOf, threadRows, threadWith, type MemoryStore } from './fixture.js';
import { user } from '../../../src/contract/identity.js';
import { clearData } from '../reset.js';

interface Path {
  readonly name: string;
  readonly op: string;
  readonly atLeast: number;
  /** A call again after an unseen commit moves the builders' counters once more (a truncation is not a no-op the second time; stated). */
  readonly loose?: boolean;
  prepare(f: MemoryStore, org: string): Promise<void>;
  call(m: MemoryOps, org: string): Promise<unknown>;
  /** What else the path writes (a copy's destination, a run's spend). */
  extra?(f: MemoryStore, org: string): Promise<unknown>;
}

/** A thread other than `t` as one value: its record (no times), messages, observations, counters, working memory, vectors. */
async function threadState(f: MemoryStore, o: string, id: string): Promise<unknown> {
  const m = f.memory;
  const rec = await m.getThread({ orgId: o, threadId: id });
  const om = await m.omState({ orgId: o, threadId: id });
  return {
    record: rec ? { ...rec, createdAt: 0, updatedAt: 0 } : null, state: (await countRows(f.store, 'threads', { org_id: o, thread_id: id })),
    om: om ? { ...om, incarnation: 'x' } : null,
    messages: (await m.portGetMessages({ orgId: o, threadId: id, limit: 100 })).items.map((x) => ({ seq: x.seq, role: x.role, message: x.message, text: x.text ?? null })),
    observations: (await m.getObservations({ orgId: o, threadId: id })).map((x) => ({ ...x, createdAt: 0 })),
    wm: await m.getWorkingMemory({ orgId: o, key: `thread:${id}` }),
    vectors: await countRows(f.store, 'vectors', { org_id: o, thread_id: id }),
  };
}

const ITEMS = [1, 2, 3, 4, 5].map((n) => ({ seq: n, role: 'user', content: `i${n}`, text: `i${n}` }));

const PATHS: readonly Path[] = [
  { name: 'a truncation (messages, batches, observations, their vectors, steps, the counters)', op: 'memory.truncateAfterSeq', atLeast: 8, loose: true,
    prepare: async ({ store: s, memory: m }, o) => {
      await threadWith(s, o, 't', 4);
      await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 4, text: 'a', sourceSeqs: [1, 2, 3, 4], vectorPending: true });
      await m.writeObservationVector({ orgId: o, threadId: 't', level: 0, seq: 0, embedding: [1, 0] });
    },
    call: (m, o) => m.truncateAfterSeq({ orgId: o, threadId: 't', afterSeq: 2 }) },
  { name: 'a builder\'s commit', op: 'memory.commitObservation', atLeast: 3,
    prepare: async ({ store: s }, o) => { await threadWith(s, o, 't', 2); },
    call: (m, o) => m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2] }) },
  { name: 'a reflection with its condensing', op: 'memory.commitReflection', atLeast: 4,
    prepare: async ({ store: s, memory: m }, o) => { await threadWith(s, o, 't', 2); await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2] }); },
    call: (m, o) => m.commitReflection({ orgId: o, threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0'], fromSeq: 1, toSeq: 2 }) },
  { name: 'a working-memory merge of a person (the marks, the insert)', op: 'memory.updateWorkingMemory', atLeast: 4,
    prepare: async () => undefined,
    call: (m, o) => m.updateWorkingMemory({ orgId: o, scope: { kind: 'subject', id: 'ann' }, merge: (c) => ({ ...(c as object | undefined), a: true }) }) },
  { name: 'a document vector (the marks, the labelled update, the insert)', op: 'memory.writeVector', atLeast: 4,
    prepare: async () => undefined,
    call: (m, o) => m.writeVector({ orgId: o, vectorId: 'v', embedding: [1, 0], text: 'doc', subjectId: 'ann', namespace: 'docs' }) },
  { name: 'the thread purge (start, two run batches, every table, threads last)', op: 'memory.purgeThread', atLeast: 20,
    prepare: async ({ store: s, memory: m }, o) => {
      await threadWith(s, o, 't', 2);
      await runOn(s, o, 'run-b', 't');
      await setRunState(s, o, 'run-t', { outcome: 'completed' });
      await setRunState(s, o, 'run-b', { outcome: 'completed' });
      await m.setWorkingMemory({ orgId: o, key: 'thread:t', data: 1 });
      await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2] });
    },
    call: (m, o) => m.purgeThread({ orgId: o, threadId: 't', batchSize: 1 }) },
  // A11b: the copies (P12, P13), resumable; the call again finishes them (B4, B5).
  { name: 'a clone in chunks (start, chunks, the last transaction with observations, working memory and vectors)', op: 'memory.cloneThread', atLeast: 12,
    prepare: async ({ store: s, memory: m }, o) => {
      await threadWith(s, o, 't', 5);
      await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2], vectorPending: true });
      await m.writeObservationVector({ orgId: o, threadId: 't', level: 0, seq: 0, embedding: [1, 0] });
      await m.commitReflection({ orgId: o, threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0'], fromSeq: 1, toSeq: 2 });
      await m.setWorkingMemory({ orgId: o, key: 'thread:t', data: { k: 1 } });
    },
    call: (m, o) => m.cloneThread({ orgId: o, srcThreadId: 't', newThreadId: 'c', chunk: 2 }),
    extra: (f, o) => threadState(f, o, 'c') },
  { name: 'an import of an export into a new thread (positions and observations)', op: 'memory.importMessages', atLeast: 10,
    prepare: async () => undefined,
    call: (m, o) => m.importMessages({ orgId: o, threadId: 'i', importKey: 'k', caller: user('ann'), items: ITEMS, chunk: 2,
      observations: [{ id: 'obs-0', level: 0, text: 'o', createdAt: 1, sourceIds: ['1', '2'], fromSeq: 1, toSeq: 2 }] }),
    extra: (f, o) => threadState(f, o, 'i') },
  { name: 'an import appended to a live thread in chunks', op: 'memory.importMessages', atLeast: 8,
    prepare: async ({ store: s }, o) => { await threadWith(s, o, 't', 2); },
    call: (m, o) => m.importMessages({ orgId: o, threadId: 't', importKey: 'k', caller: user('ann'), items: ITEMS.map(({ seq: _s, ...x }) => x), chunk: 2 }),
    extra: (f, o) => threadState(f, o, 't') },
  { name: 'a builder\'s answer with its spend on the triggering run and its request', op: 'memory.answerBuilderStep', atLeast: 5,
    prepare: async ({ store: s, memory: m }, o) => {
      await threadWith(s, o, 't', 2);
      await m.claimBuilderStep({ orgId: o, threadId: 't', builder: 'observe', n: 0, holdId: 'h1', trigger: { runId: 'run-t' } });
    },
    call: async (m, o) => m.answerBuilderStep({ orgId: o, threadId: 't', builder: 'observe', n: 0, holdId: 'h1', claimNo: 1, incarnation: (await m.omState({ orgId: o, threadId: 't' }))!.incarnation,
      record: { text: 's', fromSeq: 1, toSeq: 2 }, spend: { inputTokens: 3, outputTokens: 4, costUsd: '0.5' }, trigger: { runId: 'run-t' } }),
    extra: (f, o) => spendOf(f.store, o, 'run-t') },
  { name: 'a thread sweep (the start with its pick, the run batch with no tombstone, every table)', op: 'memory.sweepThreads', atLeast: 15,
    prepare: async ({ store: s }, o) => {
      await threadWith(s, o, 't', 2);
      await setRunState(s, o, 'run-t', { outcome: 'completed' });
      await setThread(s, o, 't', { ageMs: 60_000 });
    },
    call: (m, o) => m.sweepThreads({ orgId: o, olderThanMs: 1_000 }) },
];

/** What a path may change, as one value (no times, no random ids). */
async function stateOf(f: MemoryStore, o: string, loose = false, path?: Path): Promise<unknown> {
  const m = f.memory;
  const om = await m.omState({ orgId: o, threadId: 't' });
  return {
    extra: path?.extra ? await path.extra(f, o) : null,
    rows: await threadRows(f.store, o, 't'),
    thread: om ? { ...om, incarnation: 'x', ...(loose ? { observeSeq: 0, reflectSeq: 0 } : {}) } : null,
    observations: (await m.getObservations({ orgId: o, threadId: 't' })).map((x) => ({ ...x, createdAt: 0 })),
    messages: (await m.portGetMessages({ orgId: o, threadId: 't' })).total,
    wm: await m.getWorkingMemory({ orgId: o, key: 'resource:ann' }),
    vectors: await countRows(f.store, 'vectors', { org_id: o }),
    runs: await countRows(f.store, 'runs', { org_id: o }),
    tomb: (await tombOf(f.store, o, 'run-t')) ?? null,
  };
}

/** THE THREAD'S CLAIMS at any moment, after a kill included: positions unique and under the counter, the observed mark below the next number. */
async function claims(f: MemoryStore, o: string): Promise<string[]> {
  const out: string[] = [];
  const st = await f.memory.omState({ orgId: o, threadId: 't' });
  if (!st) return out;
  const n = (await f.memory.getObservations({ orgId: o, threadId: 't' })).length;
  if (n > st.nextPos) out.push(`${n} observations above the position counter ${st.nextPos}`);
  if ((await countRows(f.store, 'messages', { org_id: o, thread_id: 't' })) > 0 && (await countRows(f.store, 'threads', { org_id: o, thread_id: 't' })) === 0) out.push('messages with no thread');
  return out;
}

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let f = await openMemory(target);
  await path.prepare(f, 'ref');
  let mk = f.mark();
  await path.call(f.memory, 'ref');
  const N = f.since(path.op, mk).length;
  expect(N).toBeGreaterThanOrEqual(path.atLeast);
  const want = await stateOf(f, 'ref', path.loose, path);
  for (let n = 1; ; n++) {
    const org = `${mode}-o${n}`;
    // MongoDB: every kill starts from an empty database (a purge's tombstones and receipts are scanned by every reopen's boot check, so an
    // iteration got dearer with each kill before it). A SQL iteration does not grow (0.3 to 0.6 s a kill alone), and deleting 65 tables costs more than it saves.
    if (target.leg.name === 'mongodb') await clearData(f.store);
    await path.prepare(f, org);
    f.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    mk = f.mark();
    const out = await path.call(f.memory, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: ${f.since(path.op, mk).length} statements, recorded ${N}`).toBe(N);
      expect(await stateOf(f, org, path.loose, path)).toEqual(want);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await f.store.close();
    f = await openMemory(target);
    expect(await claims(f, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual([]);
    await path.call(f.memory, org);
    expect(await stateOf(f, org, path.loose, path), `${path.name}: the call again after the kill at ${n}`).toEqual(want);
  }
  await f.store.close();
}

eachLeg('memory crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}): the call again ends as an uninterrupted one`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try { await killEach(await leg.fresh(), path, mode); } finally { quiet.mockRestore(); }
      }, leg.name.startsWith('sqlite') ? 300_000 : 900_000); // a server's iteration is a reopen over the network (0.3 to 1.5 s a kill, up to ~120 kills)
    }
  }
});

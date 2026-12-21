// THE LOCK ORDER of package 6's write paths (R13, §3b.3; plan §2.8 "Lock record"), read from the store layer's lock
// record on every store: each memory transaction takes a subset of `mark_intents` → `subjects` → `organizations` (a
// write that names an owner, the marks first) → `runs` (FOR SHARE) → `threads` → the thread's child rows, in that order.
// The purge's table batches each hold one table and never `threads` until the last (P14: the batches never lock it).
import { expect } from 'vitest';
import { observeLocks } from '../../../src/store/port.js';
import { user } from '../../../src/contract/identity.js';
import { eachLeg, openMemory, setRunState, threadWith } from './fixture.js';

const CHILD = 5;
const RANK: Record<string, number> = {
  mark_intents: 0, subjects: 1, organizations: 2, runs: 3, threads: 4,
  observations: CHILD, working_memory: CHILD, vectors: CHILD, messages: CHILD, message_batches: CHILD, steps: CHILD,
};

eachLeg('memory lock order', (leg, it) => {
  it('every memory transaction takes its rows in THE LOCK ORDER; the purge\'s batches lock one table each, threads last', async () => {
    const { store: s, memory: m } = await openMemory(await leg.fresh());
    await threadWith(s, 'o', 't', 4);
    const rec = observeLocks(s);
    await m.createThread({ orgId: 'o', threadId: 'u', caller: user('bob'), title: 'x' });
    await m.updateThread({ orgId: 'o', threadId: 'u', title: 'y' });
    await m.assignThreadOwner({ orgId: 'o', threadId: 't', subjectId: 'ann' }).catch(() => undefined);
    await m.updateWorkingMemory({ orgId: 'o', scope: { kind: 'thread', id: 't' }, runId: 'run-t', merge: () => ({ a: 1 }) });
    await m.updateWorkingMemory({ orgId: 'o', scope: { kind: 'subject', id: 'ann' }, merge: () => ({ a: 1 }) });
    await m.commitObservation({ orgId: 'o', threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2], vectorPending: true });
    await m.writeObservationVector({ orgId: 'o', threadId: 't', level: 0, seq: 0, embedding: [1, 0] });
    await m.commitReflection({ orgId: 'o', threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0'], fromSeq: 1, toSeq: 2 });
    await m.writeVector({ orgId: 'o', vectorId: 'v', embedding: [1, 0], subjectId: 'ann' });
    await m.putObservations({ orgId: 'o', threadId: 't', observations: await m.getObservations({ orgId: 'o', threadId: 't' }) });
    await m.truncateAfterSeq({ orgId: 'o', threadId: 't', afterSeq: 1 });
    await setRunState(s, 'o', 'run-t', { outcome: 'completed' });
    await m.purgeThread({ orgId: 'o', threadId: 't', batchSize: 1 });
    rec.stop();
    const txs = rec.transactions.filter((t) => t.outcome === 'committed' && t.label?.startsWith('memory.'));
    expect(txs.length).toBeGreaterThan(15);
    for (const t of txs.filter((x) => !x.label!.startsWith('memory.purge.'))) {
      const ranks = t.locks.map((l) => RANK[l.table]).filter((r) => r !== undefined);
      expect(ranks, `${t.label}: ${t.locks.map((l) => l.table).join(' → ')}`).toEqual([...ranks].sort((a, b) => a! - b!));
    }
    for (const t of txs.filter((x) => x.label!.startsWith('memory.purge.'))) {
      expect(new Set(t.locks.map((l) => l.table)).size, `${t.label}: one table`).toBeLessThanOrEqual(1);
      if (t.label !== 'memory.purge.threads') expect(t.locks.some((l) => l.table === 'threads'), `${t.label} locks threads`).toBe(false);
    }
    const order = txs.filter((x) => x.label!.startsWith('memory.purge.')).map((x) => x.label);
    expect(order[order.length - 1]).toBe('memory.purge.threads');
    await s.close();
  });

  it('A11b: the copies and the builders\' steps in THE LOCK ORDER; a chunk locks one thread, the clone\'s last transaction two in ascending id', async () => {
    const { store: s, memory: m } = await openMemory(await leg.fresh());
    await threadWith(s, 'o', 't', 4);
    await m.commitObservation({ orgId: 'o', threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2], vectorPending: true });
    await m.writeObservationVector({ orgId: 'o', threadId: 't', level: 0, seq: 0, embedding: [1, 0] });
    const rank: Record<string, number> = { ...RANK, step_late_reports: 6, request_totals: 7, org_usage: 8, daily_stats: 9 };
    const rec = observeLocks(s);
    // `a` sorts before `t`: the last transaction locks the destination first; `z` after: the source first.
    await m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'a', chunk: 2 });
    await m.cloneThread({ orgId: 'o', srcThreadId: 't', newThreadId: 'z', chunk: 2 });
    await m.importMessages({ orgId: 'o', threadId: 'i', importKey: 'k', caller: user('ann'), items: [1, 2, 3].map((n) => ({ seq: n, role: 'user', content: n })), chunk: 2 });
    await m.importMessages({ orgId: 'o', threadId: 't', importKey: 'k', caller: user('ann'), items: [{ role: 'user', content: 'x' }] });
    const a = await m.claimBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 1, holdId: 'h1', trigger: { runId: 'run-t' } });
    const b = await m.claimBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 1, holdId: 'h2', trigger: { runId: 'run-t' } });
    if (a.outcome !== 'taken' || b.outcome !== 'taken') throw new Error('not taken');
    const spend = { inputTokens: 1, outputTokens: 1, costUsd: '0.1' };
    await m.answerBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 1, holdId: 'h1', claimNo: 1, incarnation: a.incarnation, record: { t: 1 }, spend, trigger: { runId: 'run-t' } });
    await m.answerBuilderStep({ orgId: 'o', threadId: 't', builder: 'observe', n: 1, holdId: 'h2', claimNo: 2, incarnation: b.incarnation, record: { t: 2 }, spend, trigger: { runId: 'run-t' } });
    await m.observationEmbedding({ orgId: 'o', threadId: 't', level: 0, seq: 9, compute: async () => [1, 1] });
    rec.stop();
    const txs = rec.transactions.filter((t) => t.outcome === 'committed' && t.label?.startsWith('memory.'));
    expect(new Set(txs.map((t) => t.label))).toEqual(new Set(['memory.cloneStart', 'memory.cloneChunk', 'memory.cloneFinish', 'memory.importStart', 'memory.importChunk', 'memory.importFinish', 'memory.claimBuilderStep', 'memory.answerBuilderStep', 'memory.observationEmbedding']));
    for (const t of txs) {
      const ranks = t.locks.map((l) => rank[l.table]).filter((r) => r !== undefined);
      expect(ranks, `${t.label}: ${t.locks.map((l) => l.table).join(' → ')}`).toEqual([...ranks].sort((x, y) => x! - y!));
      const threads = t.locks.filter((l) => l.table === 'threads').map((l) => String(l.key[1]));
      if (t.label === 'memory.cloneFinish') expect(threads).toEqual([...threads].sort());
      else if (t.label === 'memory.cloneChunk' || t.label === 'memory.importChunk') expect(new Set(threads).size, `${t.label}: one thread`).toBe(1);
    }
    expect(txs.filter((t) => t.label === 'memory.cloneFinish').map((t) => t.locks.filter((l) => l.table === 'threads').map((l) => `${String(l.key[1])}:${l.mode}`)))
      .toEqual([['a:exclusive', 't:shared'], ['t:shared', 'z:exclusive']]);
    await s.close();
  });
});

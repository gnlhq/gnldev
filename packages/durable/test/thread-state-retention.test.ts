// THREAD STATE vs RETENTION — what reaches `xthr:` and what does not.
//
// `xthr:<threadId>:` holds five families: the thread idempotency window (`args-`), dup markers
// (`dup-`), semantic records (`sem-`, which carry the canonical sentence built from the caller's
// identity values), tombstones (`semtomb-`) and judge verdicts (`semjudge-`). `purgeThread` takes all
// of them in one sweep and that part works — the gap is DISCOVERY, and it is pinned here rather than
// quietly closed, because the fix direction is "delete more data" and that is the caller's call.
//
//   sweepThreads   the only AGE-based sweep, finds threads by listing `mem:`  → misses everything else
//   purgeResource  the person-erasure surface, finds threads through the person's RUNS → decays once
//                  sweepRuns has removed them
//   ttlMs          a read-side filter; expired records stop being candidates and stay on disk
//
// What changed: none of those deletions moved. `sweepThreads` now REPORTS what it cannot reach
// (`orphanThreadState`), so "I swept nothing" and "I could not see it" stop producing identical
// numbers. Every "still there" assertion below is deliberate, not an aspiration.
import { describe, it, expect } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { sweepThreads, sweepRuns, purgeResource, purgeThread, listOrphanThreadState } from '../src/retention.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { threadStateOnStore, dropThreadRow, threadRowsOnStore, sideRowsSnapshot } from './store-side-rows.js';
import { BasicMemory } from '../src/memory.js';

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map((t) => {
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
    const v = new Array(32).fill(0); v[h % 32] = 1; v[(h >> 5) % 32] += 0.5; return v;
  });

const limits = (extra: Record<string, unknown> = {}) => ({
  sideEffectDuplicates: {
    action: 'suspend' as const, scope: 'thread' as const, ...extra,
    semantic: { embed: fakeEmbed, embedModelId: 'ret' },
  },
});
const tools = { createRecord: { sideEffect: true, semanticIdentity: { keys: ['sku'] }, execute: async () => ({ ok: 1 }) } };
const model = (args: unknown) =>
  createMockModel(async ({ prompt }: any) =>
    countToolResults(prompt) === 0 ? toolCallResult('createRecord', 'c1', args) : finalTextResult('ok'));

/**
 * What a thread still holds — the PII surface, counted: the store's side rows of the thread's scope (a call-mode call's
 * dup marker and semantic record) and their canonical sentences. `keys` is the number of rows (the old name of the count).
 */
async function threadState(journal: any, threadId: string) {
  const onStore = await threadStateOnStore(journal, threadId);
  return { keys: onStore.rows, canonicals: onStore.canonicals };
}

const snapshot = (rows: unknown): string => JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const FAR_FUTURE = () => Date.now() + 10_000_000;

describe('sweepThreads and thread state it cannot discover', () => {
  it('a thread with no message is swept by its last activity (CHANGELOG: an empty thread is swept, `keptNoTs` is 0); the state of a thread no row names is named once, not swept', async () => {
    // A run with a threadId births the thread's ROW on the store, so the sweep sees the thread; it dates it by its last
    // activity, so a thread with no message is swept whole. The state of a thread no row names (the row is gone) is what
    // `orphanThreadState` reports: 'nothing to sweep' and 'could not see it' stay two different reports.
    const st = new InMemoryStorage();
    const journal: any = toJournal(st.runs);
    await runDurable({ runId: 'r1', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'th-A',
      limits: limits(), tools, model: model({ sku: 'PATIENT-123' }) } as any);
    expect(await threadRowsOnStore(journal)).toEqual([':th-A']);
    expect((await threadState(journal, 'th-A')).keys, 'the dup marker and the semantic record exist before the sweep').toBe(2);

    const seen = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(seen.scanned).toBe(1);
    expect(seen.keptNoTs).toBe(0);
    expect(seen.purged).toEqual(['th-A']);
    expect(seen.orphanThreadState).toEqual([]);
    expect((await threadState(journal, 'th-A')).keys).toBe(0);
    expect(await threadRowsOnStore(journal)).toEqual([]);

    // A thread whose ROW is gone: nothing to scan, its state is named and stays (this sweep does not delete what no row names).
    await runDurable({ runId: 'r1b', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'th-A2',
      limits: limits(), tools, model: model({ sku: 'PATIENT-124' }) } as any);
    await dropThreadRow(journal, 'th-A2');
    const res = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(res.scanned).toBe(0);
    expect(res.purged).toEqual([]);
    expect(res.orphanThreadState).toEqual(['th-A2']);
    const after = await threadState(journal, 'th-A2');
    expect(after.keys).toBe(2);
    expect(after.canonicals).toEqual(['createRecord: patient-124']);
  });

  it('a thread with a store row and side state but no message is known: listOrphanThreadState does not name it, and the sweep takes it whole', async () => {
    // The orphan report names state no thread row names. A thread whose ROW stands is known whatever else it holds: it has
    // no message, and its state is not an orphan (CHANGELOG: `listOrphanThreadState` knows the threads `sweepThreads` knows).
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r-known', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'th-K',
      limits: limits(), tools, model: model({ sku: 'KNOWN-1' }) } as any);
    // The preconditions, so the absence below is not vacuous: a row, side state, no message.
    expect(await threadRowsOnStore(journal)).toEqual([':th-K']);
    expect((await threadState(journal, 'th-K')).keys).toBe(2);
    expect(await new BasicMemory(journal).getMessages('th-K')).toEqual([]);

    expect((await listOrphanThreadState(journal)).threadIds).toEqual([]);
    const swept = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(swept.orphanThreadState).toEqual([]);
    expect(swept.keptNoTs).toBe(0);
    expect(swept.purged).toEqual(['th-K']);
    expect((await threadState(journal, 'th-K')).keys).toBe(0);
  });

  it('CONTROL: a thread WITH messages is swept whole, and is not reported as orphaned', async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r2', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'th-B',
      limits: limits(), tools, model: model({ sku: 'ABC' }) } as any);
    // The run births the thread's row (staff-owned: the run names no person); its message log is the store's.
    await new BasicMemory(journal).append('th-B', [{ role: 'user', content: 'selam' }]);

    const res = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(res.purged).toEqual(['th-B']);
    expect(res.orphanThreadState).toEqual([]); // a thread purged in THIS round is not an orphan
    expect((await threadState(journal, 'th-B')).keys).toBe(0);
  });

  it('ttlMs expires a record for READING; it does not delete it', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 'r3', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'th-C',
      limits: limits({ ttlMs: 1 }), tools, model: model({ sku: 'SECRET-9' }) } as any);
    const after = await threadState(journal, 'th-C');
    expect(after.keys).toBe(2);
    expect(after.canonicals).toEqual(['createRecord: secret-9']); // a short ttl is not a retention policy
  });

  it("a threadId containing ':' is reported whole, not split on the separator", async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r6', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'tenant:7:chat',
      limits: limits(), tools, model: model({ sku: 'X' }) } as any);
    await dropThreadRow(journal, 'tenant:7:chat');
    const res = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(res.orphanThreadState).toEqual(['tenant:7:chat']);
  });
});

describe('person erasure after run retention', () => {
  it('purgeResource AFTER sweepRuns reaches the thread anyway — the ownership trace outlives the run', async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r4', journal, stopWhen: stepCountIs(6), prompt: 'x',
      threadId: 'th-D', resourceId: 'person-1', limits: limits(), tools, model: model({ sku: 'IBAN-TR55' }) } as any);

    // Normal operation: age-based retention removes the runs first; the thread's state stays (not vacuous: it is there).
    await sweepRuns(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(await threadRowsOnStore(journal), 'her thread row outlives her run').toEqual(['person-1:th-D']);
    expect((await threadState(journal, 'th-D')).canonicals).toEqual(['createRecord: iban-tr55']);
    // Then the erasure request arrives. purgeResource finds threads THROUGH the person's runs — and
    // those are gone. This used to end here: the measured residue was `keys: 2` carrying
    // 'createRecord: iban-tr55', a person's own argument surviving their erasure request because
    // two correct operations ran in the wrong order.
    await purgeResource(journal, 'person-1');

    const after = await threadState(journal, 'th-D');
    expect(after.keys, 'the thread is reachable through the trace the sweep left').toBe(0);
    expect(after.canonicals).toEqual([]);
    // The thread's row names a person, so it must not outlive them either; and no table keeps her id.
    expect(await threadRowsOnStore(journal)).toEqual([]);
    expect(snapshot(await sideRowsSnapshot(journal))).not.toContain('person-1');
    // Nothing orphaned: the sweep has nothing left to report for this thread.
    const res = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(res.orphanThreadState).toEqual([]);
  });

  it('a run with NO resourceId leaves a staff-owned thread no erasure request can reach — and orphanThreadState names its state once no row does', async () => {
    // The thread's owner is its ROW's owner. An anonymous run (no resourceId) births a thread whose row names no
    // person (`resourceId` ''), so there is nobody to erase it BY; its state survives the run sweep. While the row
    // stands the sweep sees the thread (kept for want of a message), and when the row is gone the state is exactly
    // what `orphanThreadState` is for: it covers precisely what ownership cannot.
    const st = new InMemoryStorage();
    const journal: any = toJournal(st.runs);
    await runDurable({ runId: 'r6', journal, stopWhen: stepCountIs(6), prompt: 'x',
      threadId: 'th-F', limits: limits(), tools, model: model({ sku: 'ANON-1' }) } as any);
    await sweepRuns(journal, { olderThanMs: 0, now: FAR_FUTURE() });

    expect(await threadRowsOnStore(journal), 'the thread row survives its run and names no person').toEqual([':th-F']);
    expect((await threadState(journal, 'th-F')).keys).toBeGreaterThan(0);
    // An erasure of any person leaves it alone.
    await purgeResource(journal, 'someone');
    expect((await threadState(journal, 'th-F')).keys).toBeGreaterThan(0);
    expect(await threadRowsOnStore(journal), 'an erasure of someone else left the row').toEqual([':th-F']);

    await dropThreadRow(journal, 'th-F');
    const res = await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    expect(res.orphanThreadState, 'an ownerless, row-less thread is exactly what this field is for').toEqual(['th-F']);
  });

  it('CONTROL: purgeResource BEFORE the runs age out clears the thread state completely', async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r5', journal, stopWhen: stepCountIs(6), prompt: 'x',
      threadId: 'th-E', resourceId: 'person-2', limits: limits(), tools, model: model({ sku: 'IBAN-TR66' }) } as any);

    expect((await threadState(journal, 'th-E')).keys, 'the thread holds state before the erasure').toBe(2);
    await purgeResource(journal, 'person-2');
    expect((await threadState(journal, 'th-E')).keys).toBe(0);
  });

  it('listOrphanThreadState reports the same threads WITHOUT deleting anything', async () => {
    // The field exists to name what no sweep can reach; a number you can only obtain by running a
    // DELETE is not readable in any useful sense. This pins the read-only half: same answer as the
    // sweep, and the journal is byte-identical afterwards.
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r7', journal, stopWhen: stepCountIs(6), prompt: 'x',
      threadId: 'th-G', limits: limits(), tools, model: model({ sku: 'ANON-2' }) } as any);
    await sweepRuns(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    await dropThreadRow(journal, 'th-G');

    const before = snapshot(await sideRowsSnapshot(journal));
    const stateBefore = await threadState(journal, 'th-G');
    expect(stateBefore.keys, 'there is state to delete').toBeGreaterThan(0);
    const orphans = await listOrphanThreadState(journal);
    const after = snapshot(await sideRowsSnapshot(journal));

    expect(orphans.threadIds).toEqual(['th-G']);
    expect(after, 'a read-only listing deleted rows').toEqual(before);
    expect(await threadState(journal, 'th-G'), 'a read-only listing deleted the store rows').toEqual(stateBefore);
    // …and it agrees with the sweep, which is what makes it safe to read instead.
    expect((await sweepThreads(journal, { olderThanMs: 0, now: FAR_FUTURE() })).orphanThreadState)
      .toEqual(orphans.threadIds);
  });

  it('a purged thread takes its owner with it — the owner outlives the run, not the thread', async () => {
    // The thread's row names its owner, so an erasure request still reaches a thread whose runs retention deleted. Once the
    // THREAD itself is purged it identifies nothing: its row (and the person it names) goes with it, and the other
    // person's thread is left standing, owner and state intact.
    const st = new InMemoryStorage();
    const journal: any = toJournal(st.runs);
    for (const [person, thread] of [['p-1', 'th-1'], ['p-2', 'th-2']]) {
      await runDurable({ runId: `r-${person}`, journal, stopWhen: stepCountIs(6), prompt: 'x',
        threadId: thread, resourceId: person, limits: limits(), tools, model: model({ sku: `S-${person}` }) } as any);
    }
    await sweepRuns(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    const owners = () => threadRowsOnStore(journal);
    expect(await owners()).toEqual(['p-1:th-1', 'p-2:th-2']);

    await purgeThread(journal, 'th-1');
    expect(await owners(), "the purged thread's row stayed behind").toEqual(['p-2:th-2']);
    expect((await threadState(journal, 'th-1')).keys).toBe(0);

    // AND the one still standing is left alone: its row is what carries an erasure request there.
    expect((await threadState(journal, 'th-2')).keys).toBeGreaterThan(0);
  });

  it('a threadId that is a PREFIX of another keeps its neighbour intact', async () => {
    // One person owns `th-1` and `th-10`; `th-1` is a prefix of `th-10`. Purging the shorter must not take the longer's
    // row, owner or state with it — that person's erasure request would then walk past their own data. The same
    // one-character boundary the backend matrix tests, one level up.
    const st = new InMemoryStorage();
    const journal: any = toJournal(st.runs);
    for (const [person, thread] of [['p-1', 'th-1'], ['p-1', 'th-10']]) {
      await runDurable({ runId: `rx-${thread}`, journal, stopWhen: stepCountIs(6), prompt: 'x',
        threadId: thread, resourceId: person, limits: limits(), tools, model: model({ sku: `S-${thread}` }) } as any);
    }
    await sweepRuns(journal, { olderThanMs: 0, now: FAR_FUTURE() });
    await purgeThread(journal, 'th-1');
    expect(await threadRowsOnStore(journal), 'purging th-1 took th-10 with it').toEqual(['p-1:th-10']);
    expect((await threadState(journal, 'th-10')).keys).toBeGreaterThan(0);
  });
});

describe('a thread id is not a prefix — purging one must not take its descendants', () => {
  // ':' is legal in a thread id on purpose (memory.ts says so, and thread-id-boundary.test.ts pins
  // it), so 'tenant:7' and 'tenant:7:chat' are two legitimate conversations whose names nest. The
  // thread's rows are the store's, matched by the whole thread id: purging 'tenant:7' takes its row, messages and
  // side state and nothing of the neighbour's. (0.18 deleted by key prefix; the key prefixes are gone with the key port.)
  const seed = async (j: any) => {
    for (const [thread, text] of [['tenant:7', 'PARENT'], ['tenant:7:chat', 'CHILD']]) {
      await runDurable({ runId: `r-${thread}`, journal: j, stopWhen: stepCountIs(6), prompt: 'x', threadId: thread,
        limits: limits(), tools, model: model({ sku: text }) } as any);
      await new BasicMemory(j).append(thread, [{ role: 'user', content: text }]);
    }
    // The preconditions, so the survivors below are not vacuous: both threads have a row, side state and a message.
    expect(await threadRowsOnStore(j)).toEqual([':tenant:7', ':tenant:7:chat']);
    expect((await threadState(j, 'tenant:7')).keys).toBeGreaterThan(0);
    expect((await threadState(j, 'tenant:7:chat')).keys).toBeGreaterThan(0);
    expect(JSON.stringify(await new BasicMemory(j).getMessages('tenant:7'))).toContain('PARENT');
  };

  it('purgeThread takes its own rows and leaves the descendant whole', async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await seed(journal);

    await purgeThread(journal, 'tenant:7');

    expect(await threadRowsOnStore(journal)).toEqual([':tenant:7:chat']);
    expect((await threadState(journal, 'tenant:7')).keys, 'its own side state went').toBe(0);
    expect(await new BasicMemory(journal).getMessages('tenant:7')).toEqual([]);
    // The data itself, not just the row: a surviving row with a lost value is the same loss.
    expect((await threadState(journal, 'tenant:7:chat')).keys).toBeGreaterThan(0);
    expect(JSON.stringify(await new BasicMemory(journal).getMessages('tenant:7:chat'))).toContain('CHILD');
  });

  it('the DESCENDANT can still be purged on its own, and the parent survives that', async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await seed(journal);

    await purgeThread(journal, 'tenant:7:chat');

    expect(await threadRowsOnStore(journal)).toEqual([':tenant:7']);
    expect((await threadState(journal, 'tenant:7:chat')).keys).toBe(0);
    expect((await threadState(journal, 'tenant:7')).keys).toBeGreaterThan(0);
    expect(JSON.stringify(await new BasicMemory(journal).getMessages('tenant:7'))).toContain('PARENT');
  });

  it('CONTROL: a thread with no descendant is purged whole and nothing else changes', async () => {
    const journal: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r-solo', journal, stopWhen: stepCountIs(6), prompt: 'x', threadId: 'solo',
      limits: limits(), tools, model: model({ sku: 'SOLO' }) } as any);
    await new BasicMemory(journal).append('solo', [{ role: 'user', content: 'x' }]);
    expect(await threadRowsOnStore(journal)).toEqual([':solo']);
    expect((await threadState(journal, 'solo')).keys).toBeGreaterThan(0);

    await purgeThread(journal, 'solo');
    expect(await threadRowsOnStore(journal)).toEqual([]);
    expect((await threadState(journal, 'solo')).keys).toBe(0);
    expect(await new BasicMemory(journal).getMessages('solo')).toEqual([]);
  });
});

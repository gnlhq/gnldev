// Invariant: a SemanticMemory thread goes with its thread — erasing its owner and sweeping it by age
// leave none of its messages in the store (B5-S3: its `messages` rows; 0.18 kept a journal log under `sem:<thread>:log`).
//
// Measured before: SemanticMemory keeps its log under `sem:<thread>:log`, and `purgeThread`,
// `sweepThreads` and `eraseSubject` knew only `mem:`/`om:`/`xthr:`. Erasing the owner listed the thread
// in `unreachedThreads` and left every message; the sweep never saw the thread at all. Data written by
// the current code, not only 0.9.0's.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, InMemoryJournal, createGnl, assignThreadOwner, eraseSubject, sweepThreads, toJournal } from '@gnldev/durable';
import { echoModel } from '@gnldev/durable/mock';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { engineOf } from '../../durable/dist/store/port.js';
import { SemanticMemory } from '../src/index.js';

const embed = async (t: string) => [t.length, 1, 1];

describe('SemanticMemory and the thread lifecycle', () => {
  it("erasing the thread's owner removes its SemanticMemory log, and reports nothing unreached", async () => {
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const sm = new SemanticMemory({ journal, embed });
    await sm.append('t-u1', [{ role: 'user', content: 'U1 secret' }]);
    await sm.append('t-u2', [{ role: 'user', content: 'U2 keeps this' }]);
    await assignThreadOwner(journal, 't-u1', 'u1');
    await assignThreadOwner(journal, 't-u2', 'u2');
    const report = await eraseSubject(storage, 'u1');
    expect(report.unreachedThreads).toEqual([]);
    expect(await sm.getMessages('t-u1')).toEqual([]); // its rows are gone from the store
    expect((await sm.getMessages('t-u2')).map((m) => m.content)).toEqual(['U2 keeps this']);
  });

  it('the retention sweep removes a SemanticMemory thread idle longer than the window and keeps a recent one', async () => {
    // CHANGELOG: "a thread whose `last_activity_at` (its last turn, append or change) is older than `olderThanMs` goes with
    // its runs and every row ... a message's own `ts`/`at`/`createdAt` no longer dates it" — so the idle thread is aged in the store.
    const journal = toJournal(new InMemoryStorage().runs);
    const sm = new SemanticMemory({ journal, embed });
    await sm.append('old', [{ role: 'user', content: 'old' }]);
    await sm.append('new', [{ role: 'user', content: 'new' }]);
    const e: any = engineOf((await scopeOf(journal, 'semantic-memory-erasure')).store);
    const d = e.dialect;
    expect(((await e.query(`SELECT COUNT(*) AS n FROM ${d.table('threads')} WHERE thread_id IN ('old', 'new')`, [])).rows[0] as any).n).toEqual(2n); // both rows exist before the sweep
    await e.query(`UPDATE ${d.table('threads')} SET last_activity_at = ${d.plusMs(d.storeNow, String(-200 * 86_400_000))} WHERE thread_id = 'old'`, []);
    const r = await sweepThreads(journal, { olderThanMs: 90 * 86_400_000 });
    expect(r.purged).toEqual(['old']);
    expect(await sm.getMessages('old')).toEqual([]);
    expect((await sm.getMessages('new')).map((m) => m.content)).toEqual(['new']);
  });

  it("a real agent turn's messages (no timestamp of their own) are dated by their append: swept once old, kept while young", async () => {
    // Measured before: the engine stores the AI SDK message as given — no time field — so every agent
    // turn's thread counted as `keptNoTs` and no sweep ever removed one.
    const journal = new InMemoryJournal();
    const sm = new SemanticMemory({ journal, embed });
    const gnl = createGnl({ journal, memory: sm, agents: { a: { model: echoModel() } } } as never);
    await gnl.run('a', { runId: 'r1', prompt: 'hello', threadId: 't1' } as never);
    expect((await sweepThreads(journal, { olderThanMs: 60_000, now: Date.now() })).purged).toEqual([]);
    const r = await sweepThreads(journal, { olderThanMs: 60_000, now: Date.now() + 86_400_000 });
    expect(r).toMatchObject({ purged: ['t1'], keptNoTs: 0 });
    expect(await sm.getMessages('t1')).toEqual([]);
  });

  it("a deleted run's worker takes back the turn it appended (`retract` by the run's batch key), and only that turn", async () => {
    // The settle of a run deleted while it ran (durable's erasure-fence.ts) calls `Memory.retract` with the
    // run's markers; without it a turn appended in that moment stayed in the thread for good (c-erasure CE-2).
    const journal = toJournal(new InMemoryStorage().runs);
    const sm = new SemanticMemory({ journal, embed });
    await sm.append('t1', [{ role: 'user', content: 'kept' }], 'mem-appended:r-1');
    await sm.append('t1', [{ role: 'user', content: 'AYSE-SECRET' }, { role: 'assistant', content: 'AYSE-ANSWER' }], 'mem-appended:r-2');
    await sm.append('t1', [{ role: 'user', content: 'unnamed, kept' }]);
    await sm.retract('t1', 'mem-appended:r-2');
    expect((await sm.getMessages('t1')).map((m) => m.content)).toEqual(['kept', 'unnamed, kept']);
    await sm.retract('t1', 'mem-appended:r-unknown'); // nothing of that name: nothing changes
    expect((await sm.getMessages('t1')).map((m) => m.content)).toEqual(['kept', 'unnamed, kept']);
  });
});

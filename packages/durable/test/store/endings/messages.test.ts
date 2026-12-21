// The write-ahead of the user's message, THE FREEZE and THE APPEND MARKERS (plan A5b; §3b P1, §8 "write-ahead of the
// user's message", §4.1 message append, §9g.3 (2)), on every store: the rows and the engine's values (JSON, NULL,
// numbers) and the fences, which today's suite cannot see.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { admitOnThread, admitRun, countRows, eachLeg, rowOf, setRunState, setThreadState } from './fixture.js';

const O = 'org-w';
const MEM = { packages: ['memory'] } as const;
const user = (run: string, ...texts: string[]) => ({ batchKey: `mem-user-appended:${run}`, messages: texts.map((t) => ({ role: 'user', content: { parts: [t, null, 1.5] }, text: t, embedding: [0.25, -1], metadata: { k: null } })) });

eachLeg('messages: the write-ahead', (leg, it) => {
  it('one transaction: the batch, the messages numbered from `next_seq`, the thread advanced and titled, the input frozen; a retry stores nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    const freeze = { input: { messages: [{ role: 'user', content: 'hi' }] }, memoryLayout: { window: 3 }, actor: 'ann', starter: 'ann', origin: 'host' as const, workKey: 'k1', workScope: 'ws' };
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: user('r1', 'hi', 'there'), title: 'hi there', freeze }))
      .toEqual({ outcome: 'stored', seqFrom: 1, seqTo: 2, frozen: true });
    const m = await s.messages.readMessages({ orgId: O, threadId: 'th1' });
    // JSON whole (a NULL inside, a fraction), the embedding as numbers, a NULL-valued key kept.
    expect(m.map((x) => [x.seq, x.role, x.content, x.embedding, x.metadata, x.runId])).toEqual([
      [1, 'user', { parts: ['hi', null, 1.5] }, [0.25, -1], { k: null }, 'r1'], [2, 'user', { parts: ['there', null, 1.5] }, [0.25, -1], { k: null }, 'r1'],
    ]);
    expect(await rowOf(s, 'threads', { org_id: O, thread_id: 'th1' }, { next_seq: 'int', title: 'text' })).toEqual({ next_seq: 3, title: 'hi there' });
    expect(await rowOf(s, 'run_details', { org_id: O, run_id: 'r1' }, { input: 'json', memory_layout: 'json', actor: 'text', origin: 'text', work_key: 'text', input_at: 'time' }))
      .toMatchObject({ input: { json: freeze.input }, memory_layout: { window: 3 }, actor: 'ann', origin: 'host', work_key: 'k1' });
    // P3: the same half again: its batch found, nothing stored, the frozen input kept (first wins).
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: user('r1', 'other'), title: 'x', freeze: { input: { changed: true } } }))
      .toEqual({ outcome: 'already', seqFrom: 1, seqTo: 2, frozen: false });
    expect(await countRows(s, 'messages', { org_id: O })).toBe(2);
    expect(await rowOf(s, 'run_details', { org_id: O, run_id: 'r1' }, { input: 'json' })).toEqual({ input: { json: freeze.input } });
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 'th1', batchKey: 'mem-user-appended:r1' })).toEqual({ seqFrom: 1, seqTo: 2 });
    // A second run of the thread numbers after the first; the title stays the first one.
    const e2 = await admitOnThread(s, O, 'r2', 'th1');
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r2', attemptEpoch: e2, threadId: 'th1', user: user('r2', 'again'), title: 'again' })).toMatchObject({ seqFrom: 3, seqTo: 3 });
    expect(await rowOf(s, 'threads', { org_id: O, thread_id: 'th1' }, { title: 'text', next_seq: 'int' })).toEqual({ title: 'hi there', next_seq: 4 });
  }, MEM));

  it('fenced: a stale attempt, a final ending, a thread not `live` write nothing; a NULL text and no embedding are NULL', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e + 1, threadId: 'th1', user: user('r1', 'a') })).toEqual({ outcome: 'stale' });
    await setThreadState(s, O, 'th1', 'building');
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: user('r1', 'a') })).toEqual({ outcome: 'thread-not-live' });
    expect(await countRows(s, 'message_batches', { org_id: O })).toBe(0);
    await setThreadState(s, O, 'th1', 'live');
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: { batchKey: 'mem-user-appended:r1', messages: [{ role: 'user', content: 'plain' }] } })).toMatchObject({ outcome: 'stored' });
    const [m] = await s.messages.readMessages({ orgId: O, threadId: 'th1' });
    expect(m).toEqual({ seq: 1, runId: 'r1', role: 'user', content: 'plain', createdAtMs: expect.any(Number) });
    const e2 = await admitOnThread(s, O, 'r2', 'th1');
    await setRunState(s, O, 'r2', { outcome: 'completed' });
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r2', attemptEpoch: e2, threadId: 'th1', user: user('r2', 'late') })).toEqual({ outcome: 'ended' });
    expect(await countRows(s, 'messages', { org_id: O })).toBe(1);
    // Another organization's port reads none of these messages.
    expect(await s.messages.readMessages({ orgId: 'org-other', threadId: 'th1' })).toEqual([]);
  }, MEM));

  it('the input freeze of a run without memory: first wins, by its attempt only', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.messages.freezeInput({ orgId: O, runId: 'r1', attemptEpoch: e + 1, freeze: { input: { a: 1 } } })).toBe('stale');
    expect(await s.messages.freezeInput({ orgId: O, runId: 'r1', attemptEpoch: e, freeze: { input: { a: 1 }, origin: 'door' } })).toBe('frozen');
    expect(await s.messages.freezeInput({ orgId: O, runId: 'r1', attemptEpoch: e, freeze: { input: { a: 2 } } })).toBe('kept');
    expect(await rowOf(s, 'run_details', { org_id: O, run_id: 'r1' }, { input: 'json', origin: 'text' })).toEqual({ input: { json: { a: 1 } }, origin: 'door' });
  }));

  it('THE APPEND MARKERS: none → pending (claimed) → done; a fresh pending of another attempt is busy; no feed row', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const feed = await countRows(s, 'run_changes', { org_id: O });
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'user' })).toBe('claimed');
    expect(await s.messages.readAppendState({ orgId: O, runId: 'r1', half: 'user' })).toBe('pending');
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'user' })).toBe('busy');
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e + 1, half: 'user' })).toBe('stale');
    expect(await s.messages.finishAppend({ orgId: O, runId: 'r1', half: 'user' })).toBe('done');
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'user' })).toBe('done');
    expect(await s.messages.readAppendState({ orgId: O, runId: 'r1', half: 'produced' })).toBe('none');
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { user_append_at: 'time', user_append_state: 'text' })).toEqual({ user_append_at: null, user_append_state: 'done' });
    expect(await countRows(s, 'run_changes', { org_id: O })).toBe(feed);
  }));
});

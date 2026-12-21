// B5-S3: a thread's messages live on the store (`messages`, `message_batches`); the run's two append halves are marked on
// the run's row. The promises, on every store (in-memory SQLite always; Postgres, MySQL, MariaDB, MongoDB when their
// URLs are given): a half is appended ONCE however many attempts reach it, a crash between the append and its mark
// repeats nothing, a plain append names its batch (first wins) and a take-back removes exactly that batch, and a
// completion racing the thread's purge is refused whole.
import { expect } from 'vitest';
import { withFreshStore } from './store/harness.js';
import { admitOnThread, countRows, eachLeg, setThreadState } from './store/endings/fixture.js';
import { ageMarkOn } from './append-marks.js';
import { producedHalfKey, userHalfKey } from '../src/store/messages/types.js';

const O = 'org-b5s3';
const MEM = { packages: ['memory'] } as const;
const say = (...texts: string[]) => texts.map((t) => ({ role: 'user', content: t, text: t }));
const half = (key: string, ...texts: string[]) => ({ batchKey: key, messages: say(...texts) });
const texts = async (s: any, threadId: string) => (await s.messages.readMessages({ orgId: O, threadId })).map((m: any) => [m.seq, m.text]);

eachLeg('b5s3: a thread\'s messages on the store', (leg, it) => {
  it('(a) two attempts append the same run half: one claims, the other is told busy then done; the thread holds it once', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    // The claim (a developer's own memory appends under it): one attempt claims, the other finds it in flight.
    const claims = await Promise.all([
      s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'user' }),
      s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'user' }),
    ]);
    expect([...claims].sort()).toEqual(['busy', 'claimed']);
    expect(await s.messages.readAppendState({ orgId: O, runId: 'r1', half: 'user' })).toBe('pending');
    await s.messages.finishAppend({ orgId: O, runId: 'r1', half: 'user' });
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'user' })).toBe('done');
    // The store-kept memory's half: two attempts racing the write-ahead of the SAME half write it once.
    const wa = () => s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: half(userHalfKey('r1'), 'one', 'two') });
    const outcomes = (await Promise.all([wa(), wa()])).map((a) => a.outcome);
    expect([...outcomes].sort()).toEqual(['already', 'stored']);
    expect(await texts(s, 'th1')).toEqual([[1, 'one'], [2, 'two']]);
    expect(await countRows(s, 'message_batches', { org_id: O })).toBe(1);
  }, MEM));

  it('(b) a crash between the append and the half\'s mark: the retry takes the stale claim over and writes nothing twice', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'produced' })).toBe('claimed');
    // The append lands (its identity commits with its rows), the process dies before `finishAppend`.
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: half(producedHalfKey('r1'), 'answer') })).toMatchObject({ outcome: 'stored' });
    // A fresh claim is another worker in flight: not taken over.
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'produced' })).toBe('busy');
    await ageMarkOn(s, 'r1', 'produced', 61_000, O);
    // The retry: the stale claim is taken over, the half's batch is found, nothing is written again.
    expect(await s.messages.claimAppend({ orgId: O, runId: 'r1', attemptEpoch: e, half: 'produced' })).toBe('claimed');
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: half(producedHalfKey('r1'), 'answer') })).toMatchObject({ outcome: 'already' });
    await s.messages.finishAppend({ orgId: O, runId: 'r1', half: 'produced' });
    expect(await s.messages.readAppendState({ orgId: O, runId: 'r1', half: 'produced' })).toBe('done');
    expect(await texts(s, 'th1')).toEqual([[1, 'answer']]);
    expect(await countRows(s, 'message_batches', { org_id: O })).toBe(1);
  }, MEM));

  it('(c) a plain append names its batch (first wins), a take-back removes exactly that batch, the numbers are not reused', () => withFreshStore(leg, async (s) => {
    // A thread with no row is born staff's.
    expect(await s.memory.threadOwnership({ orgId: O, threadId: 'th-new' })).toMatchObject({ exists: false });
    expect(await s.messages.append({ orgId: O, threadId: 'th-new', messages: say('a1', 'a2'), batchKey: 'batch-a' })).toEqual({ outcome: 'stored', seqFrom: 1, seqTo: 2 });
    expect(await s.memory.threadOwnership({ orgId: O, threadId: 'th-new' })).toMatchObject({ exists: true });
    // The same key again: first wins, nothing written.
    expect(await s.messages.append({ orgId: O, threadId: 'th-new', messages: say('other'), batchKey: 'batch-a' })).toMatchObject({ outcome: 'already' });
    expect(await s.messages.append({ orgId: O, threadId: 'th-new', messages: say('b1'), batchKey: 'batch-b' })).toEqual({ outcome: 'stored', seqFrom: 3, seqTo: 3 });
    expect(await texts(s, 'th-new')).toEqual([[1, 'a1'], [2, 'a2'], [3, 'b1']]);
    // Exactly batch-a goes; batch-b and its number stay.
    expect(await s.messages.retractBatch({ orgId: O, threadId: 'th-new', batchKey: 'batch-a' })).toBe(2);
    expect(await texts(s, 'th-new')).toEqual([[3, 'b1']]);
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 'th-new', batchKey: 'batch-a' })).toBeUndefined();
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 'th-new', batchKey: 'batch-b' })).toEqual({ seqFrom: 3, seqTo: 3 });
    // Taking back what is not there takes nothing; a new append numbers after the highest ever given.
    expect(await s.messages.retractBatch({ orgId: O, threadId: 'th-new', batchKey: 'batch-a' })).toBe(0);
    expect(await s.messages.append({ orgId: O, threadId: 'th-new', messages: say('c1'), batchKey: 'batch-c' })).toEqual({ outcome: 'stored', seqFrom: 4, seqTo: 4 });
    // The key of a taken-back batch is free again.
    expect(await s.messages.append({ orgId: O, threadId: 'th-new', messages: say('a1 again'), batchKey: 'batch-a' })).toMatchObject({ outcome: 'stored', seqFrom: 5 });
    expect(await texts(s, 'th-new')).toEqual([[3, 'b1'], [4, 'c1'], [5, 'a1 again']]);
  }, MEM));

  it('(d) a completion racing the thread\'s purge is refused whole: thread-not-live, nothing half-written', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    await setThreadState(s, O, 'th1', 'deleting'); // the purge has begun
    const r = await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, thread: { threadId: 'th1', user: half(userHalfKey('r1'), 'q'), produced: half(producedHalfKey('r1'), 'a') } });
    expect(r).toEqual({ outcome: 'thread-not-live' });
    expect(await countRows(s, 'messages', { org_id: O })).toBe(0);
    expect(await countRows(s, 'message_batches', { org_id: O })).toBe(0);
    // The run did not end: it can complete once the thread is live again, whole.
    await setThreadState(s, O, 'th1', 'live');
    expect(await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e, thread: { threadId: 'th1', user: half(userHalfKey('r1'), 'q'), produced: half(producedHalfKey('r1'), 'a') } }))
      .toMatchObject({ messages: { produced: { stored: true } } });
    expect(await texts(s, 'th1')).toEqual([[1, 'q'], [2, 'a']]);
  }, MEM));

  it('(e) the write-ahead of the user half and the input freeze land together; a refused write-ahead leaves neither', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th1');
    await setThreadState(s, O, 'th1', 'building');
    const freeze = { input: { messages: [{ role: 'user', content: 'hi' }] }, origin: 'host' as const };
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: half(userHalfKey('r1'), 'hi'), freeze })).toEqual({ outcome: 'thread-not-live' });
    expect((await s.admission.readFrozenRequest({ orgId: O, runId: 'r1' }))?.input).toBeUndefined();
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 'th1', batchKey: userHalfKey('r1') })).toBeUndefined();
    await setThreadState(s, O, 'th1', 'live');
    expect(await s.messages.writeAhead({ orgId: O, runId: 'r1', attemptEpoch: e, threadId: 'th1', user: half(userHalfKey('r1'), 'hi'), freeze })).toMatchObject({ outcome: 'stored', frozen: true });
    expect((await s.admission.readFrozenRequest({ orgId: O, runId: 'r1' }))?.input).toEqual(freeze.input);
    expect(await s.messages.readTurnBatch({ orgId: O, threadId: 'th1', batchKey: userHalfKey('r1') })).toEqual({ seqFrom: 1, seqTo: 1 });
  }, MEM));
});

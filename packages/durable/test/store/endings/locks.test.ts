// THE LOCK RECORD of plan A5b's transactions (plan §2.8 "Lock record"; R13, P5-14), on every store. R13's order of
// an ending: the caller's lock row; `runs`; `threads` and the turn's `message_batches` and `messages`; the run's own
// child rows (`questions`, `tool_calls`), `call_claims`, `request_totals`, `request_slots`, `run_waits`; then
// `org_usage`, `daily_stats` in ascending `(agent, day, shard)` (the all-time row first), `daily_scores`,
// `org_run_counts` in ascending `(status, shard)`, and `run_changes` LAST.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { metricShard } from '../../../src/store/metrics/rules.js';
import { withFreshStore } from '../harness.js';
import { admitOnThread, answerRecord, eachLeg, facts, moveCountedDay, seedLock, setExec, spend, storeDay } from './fixture.js';

const O = 'org-l';
const MEM = { packages: ['memory'] } as const;

async function locksOf(s: Store, label: string, fn: () => Promise<unknown>, keyed = false): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed once`).toBe(1);
  return t[0]!.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}${keyed && l.table === 'daily_stats' ? `:${(l.key as unknown[]).slice(1, 3).join('/')}` : ''}`);
}

const step = async (s: Store, run: string, epoch: number, n: number) => {
  await s.steps.claimModelStep({ orgId: O, runId: run, step: n, attemptEpoch: epoch, holdId: `h${n}${epoch}` });
  await s.steps.answerModelStep({ orgId: O, runId: run, step: n, holdId: `h${n}${epoch}`, attemptEpoch: epoch, claimNo: 1, record: answerRecord('a'), spend: spend(2) });
};

eachLeg('endings: the lock order', (leg, it) => {
  it('complete, the write-ahead, the executor\'s record, the scores and the markers take their rows in R13\'s order', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r1', 'th');
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'x1' });
    await seedLock(s, O, 'r1', 'p1', 'tok');
    await step(s, 'r1', e, 0);
    const c = facts('r1', 't1');
    await s.toolCalls.takeSeat({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, maxToolCalls: 5 });
    await s.toolCalls.askPerson({ orgId: O, runId: 'r1', attemptEpoch: e, call: c, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'q1', prompt: {}, sentinel: {}, denialReason: 'no' } as never);
    const e2 = await admitOnThread(s, O, 'r2', 'th');
    expect(await locksOf(s, 'messages.writeAhead', () => s.messages.writeAhead({ orgId: O, runId: 'r2', attemptEpoch: e2, threadId: 'th', user: { batchKey: 'u2', messages: [{ role: 'user', content: 'q' }] }, freeze: { input: 1 } })))
      .toEqual(['runs:S', 'threads:X', 'message_batches:X', 'messages:X', 'run_details:X']);
    expect(await locksOf(s, 'endings.completeRun', () => s.endings.completeRun({
      orgId: O, runId: 'r1', attemptEpoch: e, lockToken: 'tok',
      thread: { threadId: 'th', user: { batchKey: 'u1', messages: [{ role: 'user', content: 'q' }] }, produced: { batchKey: 'p1', messages: [{ role: 'assistant', content: 'a' }] } },
    }))).toEqual([
      'run_holds:X', 'runs:X', 'threads:X', 'message_batches:X', 'messages:X', 'message_batches:X', 'messages:X', 'questions:X', 'tool_calls:X', 'request_totals:X', 'request_slots:X', 'run_waits:X',
      'org_usage:X', 'daily_stats:X', 'daily_stats:X', 'daily_stats:X', 'org_run_counts:X', 'org_run_counts:X', 'run_changes:X',
    ]);
    expect(await locksOf(s, 'endings.giveBackEnding', () => s.endings.giveBackEnding({ orgId: O, runId: 'r1', holdId: 'x1' }))).toEqual(['runs:X', 'run_changes:X']);
    expect(await locksOf(s, 'endings.takeOverEnding', () => s.endings.takeOverEnding({ orgId: O, runId: 'r1', seenEpoch: e, from: { noHolder: true }, holder: { processId: 'p2', holdId: 'y' } }))).toEqual(['runs:X', 'run_changes:X']);
    expect(await locksOf(s, 'endings.finishEnding', () => s.endings.finishEnding({ orgId: O, runId: 'r1', holdId: 'y', delivered: true }))).toEqual(['runs:X', 'run_changes:X']);
    expect(await locksOf(s, 'metrics.countRunScores', () => s.metrics.countRunScores({ orgId: O, runId: 'r1', scores: { b: 1, a: 0 } }))).toEqual(['runs:X', ...Array(6).fill('daily_scores:X')]);
    expect(await locksOf(s, 'messages.claimAppend', () => s.messages.claimAppend({ orgId: O, runId: 'r2', attemptEpoch: e2, half: 'user' }))).toEqual(['runs:X']);
  }, MEM));

  it('a later ending that moves the run on an earlier day writes FIVE `daily_stats` rows, all-time first, then by agent and day ascending', () => withFreshStore(leg, async (s) => {
    const e = await admitOnThread(s, O, 'r2', 'th');
    await s.steps.failRun({ orgId: O, runId: 'r2', attemptEpoch: e, error: { error: 'x' } });
    await moveCountedDay(s, O, 'r2', '2026-01-01');
    const r = (await s.steps.resumeFailedRun({ orgId: O, runId: 'r2' })) as { attemptEpoch: number };
    await step(s, 'r2', r.attemptEpoch, 0);
    const day = await storeDay(s);
    expect(metricShard('r2')).toBeGreaterThanOrEqual(0);
    expect(await locksOf(s, 'endings.completeRun', () => s.endings.completeRun({ orgId: O, runId: 'r2', attemptEpoch: r.attemptEpoch }), true)).toEqual([
      'run_holds:X', 'runs:X', 'questions:X', 'tool_calls:X', 'run_waits:X', 'org_usage:X',
      'daily_stats:X:/', 'daily_stats:X:/2026-01-01', `daily_stats:X:/${day}`, 'daily_stats:X:helper/2026-01-01', `daily_stats:X:helper/${day}`,
      'org_run_counts:X', 'org_run_counts:X', 'run_changes:X',
    ]);
  }, MEM));
});

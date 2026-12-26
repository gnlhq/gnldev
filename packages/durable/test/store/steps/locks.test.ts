// THE LOCK RECORD of the steps domain's transactions (plan §2.8 "Lock record"; R13): each committed transaction's row
// locks, in the order taken, on every store. R13's order here: the caller's lock row first where a row takes or
// deletes it; `runs`; `steps`; `step_late_reports`; `run_events`; `run_waits`; `request_totals`; `org_run_counts`;
// the feed's `run_changes` last.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { withFreshStore } from '../harness.js';
import { admitRun, answerRecord, copyRecord, eachLeg, seedLock, setExec, spend } from './fixture.js';

const O = 'org-a';

async function locksOf(s: Store, label: string, fn: () => Promise<unknown>): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed once`).toBe(1);
  return t[0]!.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`);
}

eachLeg('steps: the lock order', (leg, it) => {
  it('every transaction of the slice takes its rows in R13\'s order', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    // The claim of a new step: the SQL stores read its row (`steps:X`) and then insert it (`steps:X`); MongoDB makes it in ONE statement
    // that makes the row or fences the one there (`steps:X` once).
    expect(await locksOf(s, 'steps.claimModelStep', () => s.steps.claimModelStep({ orgId: O, runId: 'r1', step: 0, attemptEpoch: e, holdId: 'h1' })))
      .toEqual(leg.name === 'mongodb' ? ['runs:S', 'steps:X'] : ['runs:S', 'steps:X', 'steps:X']);
    expect(await locksOf(s, 'steps.renewModelStep', () => s.steps.renewModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1' }))).toEqual(['runs:S', 'steps:X']);
    expect(await locksOf(s, 'steps.recordPartialCopy', () => s.steps.recordPartialCopy({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', record: copyRecord('t') })))
      .toEqual(['runs:X', 'steps:X', 'run_changes:X']);
    expect(await locksOf(s, 'steps.chargePartialEstimate', () => s.steps.chargePartialEstimate({ orgId: O, runId: 'r1', step: 0 })))
      .toEqual(['runs:X', 'steps:X', 'request_totals:X', 'run_changes:X']);
    expect(await locksOf(s, 'steps.answerModelStep', () => s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h1', attemptEpoch: e, claimNo: 1, record: answerRecord('a'), spend: spend(1), event: { seq: 1, event: { kind: 'step' } } })))
      .toEqual(['runs:X', 'steps:X', 'run_events:X', 'run_changes:X']);
    expect(await locksOf(s, 'steps.answerModelStep', () => s.steps.answerModelStep({ orgId: O, runId: 'r1', step: 0, holdId: 'h2', attemptEpoch: e, claimNo: 2, record: answerRecord('b'), spend: spend(1) })))
      .toEqual(['runs:X', 'steps:X', 'step_late_reports:X', 'request_totals:X', 'run_changes:X']);
    expect(await locksOf(s, 'steps.suspendStep', () => s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'w', reason: { kind: 'resume' } }))).toEqual(['runs:S', 'run_waits:X']);
    expect(await locksOf(s, 'steps.markWaitWoken', () => s.steps.markWaitWoken({ orgId: O, runId: 'r1', waitKey: 'w', suspendSeq: 0 }))).toEqual(['runs:X', 'run_waits:X']);
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'x' });
    expect(await locksOf(s, 'steps.suspendStep', () => s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'w2', park: { kind: 'approval', processId: 'p1' } })))
      .toEqual(['runs:X', 'run_waits:X', 'run_changes:X']);
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'x' });
    await seedLock(s, O, 'r1', 'p1', 'tok');
    expect(await locksOf(s, 'steps.takeOver', () => s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'h2' } }))).toEqual(['runs:X', 'run_changes:X']);
    expect(await locksOf(s, 'steps.takeOver.lock', () => s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e + 1, from: { deadProcessId: 'p2' }, holder: { processId: 'p3', holdId: 'h3' } }))).toEqual(['run_holds:X']);
    expect(await locksOf(s, 'steps.releaseExecution', () => s.steps.releaseExecution({ orgId: O, runId: 'r1', attemptEpoch: e + 2, processId: 'p3' }))).toEqual(['runs:X', 'run_changes:X']);
    // A5b: THE ENDING'S COUNTS after the outcome write (`org_usage`, the three `daily_stats` rows in order), then the status count and the feed.
    expect(await locksOf(s, 'steps.failRun', () => s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e + 2, error: { error: 'x' } })))
      .toEqual(['run_holds:X', 'runs:X', 'org_usage:X', 'daily_stats:X', 'daily_stats:X', 'daily_stats:X', 'org_run_counts:X', 'org_run_counts:X', 'run_changes:X']);
    expect(await locksOf(s, 'steps.resumeFailedRun', () => s.steps.resumeFailedRun({ orgId: O, runId: 'r1', lock: { owner: 'o', token: 't', ttlMs: 60_000 } })))
      .toEqual(['run_holds:X', 'runs:X', 'org_run_counts:X', 'org_run_counts:X', 'run_changes:X']);
  }));
});

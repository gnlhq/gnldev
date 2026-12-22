// THE LOCK ORDER of the queue's and the batches' transactions (plan A7, §2.8 "Lock record"; design §5 THE LOCK ORDER,
// R13): job rows → the lane row (an enqueue first, a put-back after its job) → the owner's marks → `runs` → `threads`
// → the run's lease row → `job_type_slots`; `batches` → `batch_items` → the marks → `runs`. Every transaction's lock
// record is read from A1's store layer and compared with that order, on every store.
import { expect } from 'vitest';
import { observeLocks, type Store } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { user } from '../../../src/contract/identity.js';
import { eachLeg } from '../owners/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { O, end, enqueue, expireLease, taken, withQueue } from './fixture.js';

async function locksOf(s: Store, label: string, fn: () => Promise<unknown>): Promise<string[]> {
  const obs = observeLocks(s);
  try { await fn(); } finally { obs.stop(); }
  const t = obs.transactions.filter((x) => x.label === label && x.outcome === 'committed');
  expect(t.length, `${label} committed`).toBeGreaterThanOrEqual(1);
  // Consecutive locks of one table are one place in the order.
  return t[0]!.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`).filter((x, i, a) => i === 0 || a[i - 1] !== x);
}

const orgMarks = (ownerKey?: string) => (ownerKey ? ['subjects:S', 'subjects:S', 'organizations:S'] : ['organizations:S']).filter((x, i, a) => i === 0 || a[i - 1] !== x);

eachLeg('queue: the lock order', (leg, it) => {
  it('every transaction of the package takes its rows in R13\'s order', () => withQueue(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect(await locksOf(s, 'queue.enqueueJob', () => enqueue(s, 'a', { runId: 'r1' })))
      .toEqual(['job_lanes:X', ...orgMarks(), 'jobs:X', 'runs:X', 'run_changes:X']);
    await enqueue(s, 'b');
    const a = await locksOf(s, 'queue.takeJob', () => taken(s, { limits: { mail: 2 } }));
    // The take of `a`, whose run exists (admitted): the job, the marks, the run, its feed, the lease, the slot.
    expect(a).toEqual(['jobs:X', ...orgMarks(), 'runs:X', 'run_changes:X', 'run_holds:X', 'job_type_slots:X']);
  }));

  it('the endings, the reclaim, the cancel and the batches take their rows in order', () => withQueue(leg, async (s) => {
    await enqueue(s, 'a');
    await enqueue(s, 'b');
    const a = await taken(s, { limits: { mail: 2 } });
    expect(await locksOf(s, 'queue.endJob', () => end(s, a, { kind: 'retry', backoffMs: 60_000 })))
      .toEqual(['jobs:X', 'job_lanes:X', 'run_holds:X', 'job_type_slots:X']);
    const b = await taken(s, { limits: { mail: 2 } });
    // A `done` ending gives the run record the job's ending and counts it (org_usage, org_run_counts), between the run and its feed.
    expect(await locksOf(s, 'queue.endJob', () => end(s, b, { kind: 'done' })))
      .toEqual(['jobs:X', 'runs:X', 'org_usage:X', 'org_run_counts:X', 'run_changes:X', 'run_holds:X', 'job_type_slots:X']);
    await enqueue(s, 'c');
    const c = await taken(s);
    await expireLease(s, c);
    expect(await locksOf(s, 'queue.reclaimJobs', () => s.queue.reclaimJobs({ maxAttempts: 5, backoffMs: 0 })))
      .toEqual(['jobs:X', 'job_lanes:X', 'runs:X', 'run_holds:X', 'job_type_slots:X']);
    await enqueue(s, 'd');
    expect(await locksOf(s, 'queue.cancelJob', () => s.queue.cancelJob({ orgId: O, jobId: 'd' }))).toEqual(['jobs:X', 'runs:X']);
    expect(await locksOf(s, 'queue.planBatch', () => s.queue.planBatch({ orgId: O, batchId: 'b', ownerKind: 'staff', token: 't', items: [{ itemKey: 'k', runId: 'batch:b:k' }] })))
      .toEqual(['batches:X', ...orgMarks(), 'batch_items:X']);
    expect(await locksOf(s, 'queue.birthBatchItem', () => s.queue.birthBatchItem({ orgId: O, batchId: 'b', itemKey: 'k', caller: user('ann', O) })))
      .toEqual(['batches:S', 'batch_items:X', ...orgMarks('ann'), 'runs:X', 'org_run_counts:X', 'run_changes:X']);
    expect(await locksOf(s, 'queue.purgeBatch', () => s.queue.purgeBatch({ orgId: O, batchId: 'b' })))
      .toEqual(['batches:X', ...orgMarks(), 'batch_tombstones:X']);
  }));
});

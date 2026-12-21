// Crash at every statement of the queue's and the batches' multi-statement paths (plan A7, §2.8 "Crash"), on every
// store, by the pattern of tool-calls/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at
// statement N, before it is sent (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path; the
// store is closed and the database reopened (as after a SIGKILL). Every path is one transaction (or, for `purgeBatch`,
// a resumable chain of them), so the invariant is: a kill leaves the rows a call never made, or a resumable step,
// and THE SAME CALL AGAIN gives exactly the rows of a call never killed. N is RECORDED per store from the same call in
// a scratch organization prepared the same way. The take, the reclaim and the presence are fleet-wide: each seed first
// drains what an earlier organization left (a take that finds nothing recomputes the empty lanes), so every N meets
// the same statements.
import { expect } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import type { Store } from '../../../src/store/port.js';
import type { TakenJob } from '../../../src/store/queue/types.js';
import type { Target } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { eachLeg } from '../owners/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { countRows, end, expireLease, jobRow, rowOf } from './fixture.js';

const held = new Map<string, TakenJob>();
const LIMITS = { mail: 1 };

async function drain(s: Store): Promise<void> {
  for (let i = 0; i < 3; i++) if (!(await s.queue.takeJob({ owner: 'drain', leaseMs: 30_000, limits: LIMITS })).job) return;
  throw new Error('the seed found work an earlier organization left');
}
const enq = (s: Store, o: string, jobId = 'j', extra = {}) => s.queue.enqueueJob({ orgId: o, ownerKind: 'staff', jobId, kind: 'mail', payload: { o }, ...extra });
async function seedTaken(s: Store, o: string): Promise<void> {
  await drain(s);
  await enq(s, o);
  const a = await s.queue.takeJob({ owner: 'w', leaseMs: 30_000, limits: LIMITS });
  if (!a.job || a.job.orgId !== o) throw new Error('the seed took another job');
  held.set(o, a.job);
}

async function jobState(s: Store, o: string, jobId = 'j') {
  const r = await jobRow(s, jobId, o);
  const run = r ? await rowOf(s, 'runs', { org_id: o, run_id: r.run_id as string }, { held_by_owner: 'bool', ended_at: 'time' }) : undefined;
  return {
    job: r ? { status: r.status, attempts: r.attempts, last_error: r.last_error, finished: r.finished_at !== null, backoff: r.backoff_until !== null, seq: r.seq } : null,
    run: run ? { held: run.held_by_owner, ended: run.ended_at !== null } : null,
    leases: await countRows(s, 'run_holds', { org_id: o, kind: 'lease' }),
    slots: await countRows(s, 'job_type_slots', { lease_org_id: o }),
    lane: (await rowOf(s, 'job_lanes', { org_id: o }, { next_seq: 'int' }))?.next_seq ?? null,
  };
}
async function batchState(s: Store, o: string) {
  return {
    batches: await countRows(s, 'batches', { org_id: o }), items: await countRows(s, 'batch_items', { org_id: o }),
    runs: await countRows(s, 'runs', { org_id: o }), tombs: await countRows(s, 'batch_tombstones', { org_id: o }),
    runTombs: await countRows(s, 'run_tombstones', { org_id: o }),
    item: (await rowOf(s, 'batch_items', { org_id: o, batch_id: 'b', item_key: 'k1' }, { outcome: 'text' }))?.outcome ?? null,
  };
}
const plan = (s: Store, o: string) => s.queue.planBatch({ orgId: o, batchId: 'b', ownerKind: 'staff', token: 't', items: [{ itemKey: 'k1', runId: 'batch:b:k1' }, { itemKey: 'k2', runId: 'batch:b:k2' }] });

interface Path {
  readonly name: string;
  readonly op: string;
  seed(s: Store, o: string): Promise<void>;
  call(s: Store, o: string): Promise<unknown>;
  state(s: Store, o: string): Promise<unknown>;
}

const PATHS: readonly Path[] = [
  { name: 'enqueue a job naming an existing run (lane, marks, tombstone, first wins, depth, insert, the run\'s hold)', op: 'queue.enqueueJob',
    seed: async (s, o) => { await admitRun(s, o, `r-${o}`); },
    call: (s, o) => enq(s, o, 'j', { runId: `r-${o}`, maxDepth: 5 }),
    state: (s, o) => jobState(s, o) },
  { name: 'take a job with a kind limit (claim, marks, birth, tombstone, lease, slot)', op: 'queue.takeJob',
    // A kind of its own per organization: the earlier organizations' running jobs keep their slots.
    seed: async (s, o) => { await drain(s); await enq(s, o, 'j', { kind: `m-${o}` }); },
    call: (s, o) => s.queue.takeJob({ owner: 'w', leaseMs: 30_000, limits: { [`m-${o}`]: 1 } }),
    state: (s, o) => jobState(s, o) },
  { name: 'a retry with a backoff (the job, the lane, THE HOLDER\'S GATE, the slot)', op: 'queue.endJob',
    seed: seedTaken,
    call: (s, o) => end(s, held.get(o)!, { kind: 'retry', backoffMs: 3_600_000 }),
    state: (s, o) => jobState(s, o) },
  { name: 'a dead letter (the job, the run\'s write, the gate, the slot)', op: 'queue.endJob',
    seed: seedTaken,
    call: (s, o) => end(s, held.get(o)!, { kind: 'fail', error: 'boom' }),
    state: (s, o) => jobState(s, o) },
  { name: 'the reclaim of a dead holder\'s lease, ending in-doubt', op: 'queue.reclaimJobs',
    seed: async (s, o) => { await seedTaken(s, o); await expireLease(s, held.get(o)!); },
    call: (s) => s.queue.reclaimJobs({ maxAttempts: 1, backoffMs: 0 }),
    state: (s, o) => jobState(s, o) },
  { name: 'cancelJob of a pending job (the job, the run\'s write)', op: 'queue.cancelJob',
    seed: async (s, o) => { await admitRun(s, o, `r-${o}`); await enq(s, o, 'j', { runId: `r-${o}` }); },
    call: (s, o) => s.queue.cancelJob({ orgId: o, jobId: 'j' }),
    state: (s, o) => jobState(s, o) },
  { name: 'a batch\'s plan (the row, the marks, the tombstone read, the items)', op: 'queue.planBatch',
    seed: async () => undefined,
    call: (s, o) => plan(s, o),
    state: batchState },
  { name: 'an item\'s birth (the batch shared, the item, the marks, the run, the tombstone)', op: 'queue.birthBatchItem',
    seed: async (s, o) => { await plan(s, o); },
    call: (s, o) => s.queue.birthBatchItem({ orgId: o, batchId: 'b', itemKey: 'k1', caller: user('ann', o) }),
    state: batchState },
  { name: 'purgeBatch (step 1, each item run with its row, the end with the tombstone\'s expiry)', op: 'queue.purgeBatch',
    seed: async (s, o) => {
      await plan(s, o);
      for (const k of ['k1', 'k2']) await s.queue.birthBatchItem({ orgId: o, batchId: 'b', itemKey: k, caller: user('ann', o) });
    },
    call: (s, o) => s.queue.purgeBatch({ orgId: o, batchId: 'b', tombstoneTtlMs: 86_400_000 }),
    state: batchState },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  const extra = { packages: ['queue' as const] };
  let r = await openRecorded(target, extra);
  const scratch = `${mode}-scratch`;
  await path.seed(r.store, scratch);
  let m = r.mark();
  await path.call(r.store, scratch);
  const N = r.since(path.op, m).length;
  const clean = await path.state(r.store, scratch);
  expect(N).toBeGreaterThanOrEqual(3);
  for (let n = 1; ; n++) {
    const org = `${mode}-${n}`;
    await path.seed(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r.store, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: recorded ${N}`).toBe(N);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openRecorded(target, extra);
    await path.call(r.store, org);
    expect(await path.state(r.store, org), `${path.name}: the call again after a kill at ${mode} ${n}`).toEqual(clean);
  }
  await r.store.close();
}

eachLeg('queue crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}): the same call again gives a clean call's rows`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 600_000);
    }
  }
});

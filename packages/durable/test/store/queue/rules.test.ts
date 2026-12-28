// The queue domain's NEW rules (plan A7), on every store: only what today's 0.18 suite cannot catch when it runs on the
// new store later — the held runs (BL5, BL7 for jobs and batch items), THE HOLDER'S GATE after a reclaim (D1, P37),
// the defer's new place (D4), the depth of LIVE jobs, a birth record's end with its job (F9), the slot's hold id
// (BL20), a purged batch refuses a re-run (D13) and an unfinished purge refuses every plan (QC2), THE BATCH TOMBSTONE
// SWEEP (BL19), presence on the store's clock, admission of the take's birth record (BL14), one limit on every store,
// fair share between lanes, and the isolation of one id in two organizations and the root.
import { expect } from 'vitest';
import { RunErasedError } from '../../../src/erasure-fence.js';
import { BatchPlanMismatchError } from '../../../src/errors.js';
import { BatchPurgedError, BatchPurgeUnfinishedError, JobDepthRefusedError, RunHeldByOwnerError, RunOwnerDeletedError, StoreValueError } from '../../../src/store/errors.js';
import { user } from '../../../src/contract/identity.js';
import { eachLeg, tick } from '../owners/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { O, ageRows, countRows, end, enqueue, expireLease, jobRow, rowOf, runRow, setAgo, take, taken, withQueue } from './fixture.js';

eachLeg('queue rules', (leg, it) => {
  it('BL5/BL7 for a job: purgeRun of a run a job holds is refused with the owner kind; after the job ends it goes through', () => withQueue(leg, async (s) => {
    await enqueue(s, 'j1');
    const j = await taken(s);
    expect((await runRow(s, j.runId))!.held_by_owner).toBe(true);
    const err = await s.cancel.purgeRun({ orgId: O, runId: j.runId }).catch((e) => e);
    expect(err).toBeInstanceOf(RunHeldByOwnerError);
    expect((err as RunHeldByOwnerError).held).toEqual([{ runId: j.runId, owner: 'job' }]);
    // Retention skips it too (BL7).
    const swept = await s.cancel.sweepRuns({ orgId: O, olderThanMs: 0, mode: 'delete', tombstoneTtlMs: 60_000 });
    expect(swept.purged).not.toContain(j.runId);
    expect(await end(s, j, { kind: 'done' })).toBe('written');
    // F9: a run that has only its birth record ends with its job; the flag is cleared.
    const r = (await runRow(s, j.runId))!;
    expect(r.held_by_owner).toBe(false);
    expect(r.ended_at).not.toBeNull();
    expect((await s.cancel.purgeRun({ orgId: O, runId: j.runId })).deleted).toEqual([j.runId]);
  }));

  it('BL5/BL7 for a batch item: its run is refused to purgeRun (a batch item), and purgeBatch removes it with its row', () => withQueue(leg, async (s) => {
    await s.queue.planBatch({ orgId: O, batchId: 'b1', ownerKind: 'staff', token: 't1', items: [{ itemKey: 'k1', runId: 'batch:b1:k1' }] });
    expect(await s.queue.birthBatchItem({ orgId: O, batchId: 'b1', itemKey: 'k1', caller: user('ann', O) })).toBe('born');
    const err = await s.cancel.purgeRun({ orgId: O, runId: 'batch:b1:k1' }).catch((e) => e);
    expect((err as RunHeldByOwnerError).held).toEqual([{ runId: 'batch:b1:k1', owner: 'batch item' }]);
    expect((await s.queue.purgeBatch({ orgId: O, batchId: 'b1' })).deleted).toEqual(['batch:b1:k1']);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'batch:b1:k1' })).toBe(0);
    expect(await countRows(s, 'batch_items', { org_id: O, batch_id: 'b1' })).toBe(0);
    expect(await countRows(s, 'batches', { org_id: O, batch_id: 'b1' })).toBe(0);
  }));

  it('THE HOLDER\'S GATE: after a reclaim, the old holder\'s retry writes nothing; its late done is a fact', () => withQueue(leg, async (s) => {
    await enqueue(s, 'j1');
    const h1 = await taken(s);
    await expireLease(s, h1);
    const rc = await s.queue.reclaimJobs({ maxAttempts: 5, backoffMs: 0 });
    expect(rc.putBack).toEqual(['j1']);
    const h2 = await taken(s, { owner: 'w2' });
    expect(h2.attempts).toBe(2);
    const before = await jobRow(s, 'j1');
    expect(await end(s, h1, { kind: 'retry', backoffMs: 0 })).toBe('lost');
    expect(await jobRow(s, 'j1')).toEqual(before);
    expect(await countRows(s, 'run_holds', { org_id: O, run_id: h2.runId, kind: 'lease', token: h2.token })).toBe(1);
    expect(await end(s, h1, { kind: 'done' })).toBe('written');
    expect((await jobRow(s, 'j1'))!.status).toBe('done');
    // The newer holder learns it at its renewal, and its ending frees its own lease.
    expect(await s.queue.renewJobLease({ orgId: O, jobId: 'j1', runId: h2.runId, token: h2.token, leaseMs: 30_000 })).toBe('done');
    expect(await end(s, h2, { kind: 'fail', error: 'x' })).toBe('kept');
    expect(await countRows(s, 'run_holds', { org_id: O, run_id: h2.runId })).toBe(0);
  }));

  it('the reclaim at maxAttempts ends the job in-doubt with today\'s text, and clears the run\'s flag', () => withQueue(leg, async (s) => {
    await enqueue(s, 'j1');
    const h = await taken(s);
    await expireLease(s, h);
    expect((await s.queue.reclaimJobs({ maxAttempts: 1, backoffMs: 0 })).inDoubt).toEqual(['j1']);
    const r = (await jobRow(s, 'j1'))!;
    expect(r.status).toBe('in-doubt');
    expect(r.last_error).toMatch(/did not report in 1 attempts/);
    expect((await runRow(s, h.runId))!.held_by_owner).toBe(false);
  }));

  it('a defer takes a new place behind the lane\'s due jobs (D4); a release keeps its place; neither spends an attempt', () => withQueue(leg, async (s) => {
    await enqueue(s, 'a');
    await tick();
    await enqueue(s, 'b');
    const a = await taken(s);
    expect(a.jobId).toBe('a');
    expect(await end(s, a, { kind: 'defer', leaseMs: 600_000 })).toBe('written');
    expect((await jobRow(s, 'a'))!.attempts).toBe(0);
    const next = await taken(s, { cursor: undefined });
    expect(next.jobId).toBe('b');
    expect(await end(s, next, { kind: 'release' })).toBe('written');
    const again = await taken(s);
    expect([again.jobId, (await jobRow(s, 'b'))!.status]).toEqual(['b', 'running']);
  }));

  it('maxDepth counts LIVE jobs only: a finished job frees its place', () => withQueue(leg, async (s) => {
    await enqueue(s, 'a', { maxDepth: 1 });
    expect(await enqueue(s, 'b', { maxDepth: 1 }).catch((e) => e)).toBeInstanceOf(JobDepthRefusedError);
    await s.queue.cancelJob({ orgId: O, jobId: 'a' });
    expect((await enqueue(s, 'b', { maxDepth: 1 })).outcome).toBe('enqueued');
  }));

  it('an owner being erased or purged refuses the enqueue, nothing written (no job after the barrier)', () => withQueue(leg, async (s) => {
    await s.owners.beginPersonErasure({ orgId: O, subjectId: 'ann', erasureId: 'e1' });
    expect(await enqueue(s, 'a', { ownerKey: 'ann', ownerKind: 'user' }).catch((e) => e)).toBeInstanceOf(RunOwnerDeletedError);
    await s.owners.registerOrganization({ orgId: 'org-p' });
    await s.owners.beginOrganizationPurge({ orgId: 'org-p' });
    expect(await s.queue.enqueueJob({ orgId: 'org-p', ownerKind: 'staff', jobId: 'x', kind: 'k', payload: 1 }).catch((e) => e)).toBeInstanceOf(RunOwnerDeletedError);
    expect(await countRows(s, 'jobs', {})).toBe(0);
  }));

  it('a take that meets an erased tombstone ends the job cancelled with run_erased, and bears no run', () => withQueue(leg, async (s) => {
    await enqueue(s, 'j1');
    const runId = (await jobRow(s, 'j1'))!.run_id as string;
    await s.owners.writeTombstone({ orgId: O, runId, kind: 'erased' });
    const a = await take(s);
    expect(a.job).toBeUndefined();
    expect(a.ended).toEqual([{ orgId: O, ownerKey: '', jobId: 'j1', reason: 'run_erased' }]);
    expect((await jobRow(s, 'j1'))).toMatchObject({ status: 'cancelled', last_error: 'run_erased' });
    expect(await countRows(s, 'runs', { org_id: O, run_id: runId })).toBe(0);
    // A re-enqueue of a fenced run id is refused at enqueue (K9).
    expect(await enqueue(s, 'j2', { runId }).catch((e) => e)).toBeInstanceOf(RunErasedError);
  }));

  it('BL20: a slot\'s take writes its hold id and start time; a renewal moves neither; a full kind is passed', () => withQueue(leg, async (s) => {
    await enqueue(s, 'a');
    await enqueue(s, 'b');
    const a = await taken(s, { processId: 'p1', holdId: 'h1', limits: { mail: 1 } });
    expect(a.slot).toBe(0);
    const slot = (await rowOf(s, 'job_type_slots', { kind: 'mail' }, { hold_id: 'text', acquired_at: 'time', token: 'text' }))!;
    expect([slot.hold_id, slot.token]).toEqual(['h1', a.token]);
    await tick(5);
    expect(await s.queue.renewJobLease({ orgId: O, jobId: 'a', runId: a.runId, token: a.token, leaseMs: 30_000 })).toBe('renewed');
    expect((await rowOf(s, 'job_type_slots', { kind: 'mail' }, { acquired_at: 'time' }))!.acquired_at).toBe(slot.acquired_at);
    const none = await take(s, { limits: { mail: 1 } });
    expect([none.job, none.fullKinds]).toEqual([undefined, ['mail']]);
    expect(await end(s, a, { kind: 'done' })).toBe('written');
    expect(await countRows(s, 'job_type_slots', {})).toBe(0);
    expect((await taken(s, { limits: { mail: 1 } })).jobId).toBe('b');
  }));

  it('BL14: the admission sets admitted_at on the birth record the take wrote, and the run is still held', () => withQueue(leg, async (s) => {
    await enqueue(s, 'j1');
    const j = await taken(s);
    expect((await runRow(s, j.runId))!.admitted_at).toBeNull();
    await admitRun(s, O, j.runId, { caller: j.caller, startedBy: 'job' as never });
    const r = (await runRow(s, j.runId))!;
    expect(r.admitted_at).not.toBeNull();
    expect(r.held_by_owner).toBe(true);
    expect(await end(s, j, { kind: 'done' })).toBe('written');
    // An admitted run ends by its own ending (R5): its job's end writes no ended_at.
    expect((await runRow(s, j.runId))!.ended_at).toBeNull();
  }));

  it('D13: a purged batch refuses a re-run; an unfinished purge refuses every plan and item birth, and the pass finishes it', () => withQueue(leg, async (s) => {
    const plan = (token: string) => s.queue.planBatch({ orgId: O, batchId: 'b1', ownerKind: 'staff', token, items: [{ itemKey: 'k1', runId: 'batch:b1:k1' }] });
    expect(await plan('t1')).toBe('planned');
    expect(await plan('t1')).toBe('replay');
    expect(await plan('t2').catch((e) => e)).toBeInstanceOf(BatchPlanMismatchError);
    // An unfinished purge: step (1) alone (a placeholder for a batch nobody ran).
    await s.queue.purgeBatch({ orgId: O, batchId: 'b1', tombstoneTtlMs: 60_000 });
    expect(await plan('t1').catch((e) => e)).toBeInstanceOf(BatchPurgedError);
    expect(await countRows(s, 'batches', { org_id: O, batch_id: 'b1' })).toBe(0);
    const ex = await rowOf(s, 'batch_tombstones', { org_id: O }, { expires_at: 'time' });
    expect(ex!.expires_at).not.toBeNull();
    // A `purging` row (a purge stopped after its step 1): every plan and birth refused; the pass finishes it.
    await s.queue.planBatch({ orgId: O, batchId: 'b2', ownerKind: 'staff', token: 't', items: [{ itemKey: 'k', runId: 'batch:b2:k' }] });
    await s.queue.birthBatchItem({ orgId: O, batchId: 'b2', itemKey: 'k', caller: user('ann', O) });
    await setPurging(s, 'b2');
    expect(await s.queue.planBatch({ orgId: O, batchId: 'b2', ownerKind: 'staff', token: 't', items: [] }).catch((e) => e)).toBeInstanceOf(BatchPurgeUnfinishedError);
    expect(await s.queue.birthBatchItem({ orgId: O, batchId: 'b2', itemKey: 'k', caller: user('ann', O) }).catch((e) => e)).toBeInstanceOf(BatchPurgeUnfinishedError);
    expect((await s.queue.passBatchPurges({ orgId: O })).finished).toEqual(['b2']);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'batch:b2:k' })).toBe(0);
    // A late report after the purge writes nothing (THE REPORT IS AN UPDATE).
    expect(await s.queue.reportBatch({ orgId: O, batchId: 'b2', items: [{ itemKey: 'k', outcome: 'done' }] })).toBe(false);
    expect(await countRows(s, 'batches', {})).toBe(0);
  }));

  it('BL19: the tombstone sweep deletes expired batch tombstones and never one whose purge is unfinished (expires_at NULL)', () => withQueue(leg, async (s) => {
    await s.queue.purgeBatch({ orgId: O, batchId: 'done1', tombstoneTtlMs: 1 });
    await s.queue.planBatch({ orgId: O, batchId: 'open1', ownerKind: 'staff', token: 't', items: [] });
    await setPurging(s, 'open1');
    await insertOpenTombstone(s, 'open1');
    await tick(5);
    const r = await s.cancel.sweepTombstones({ orgId: O, olderThanMs: 86_400_000 });
    expect(r.batchTombstonesSwept).toBe(1);
    expect(await countRows(s, 'batch_tombstones', { org_id: O })).toBe(1);
  }));

  it('worker presence on the store\'s clock: live rows count; a stopped worker\'s row is gone; a killed one stops counting after its ttl and is pruned', () => withQueue(leg, async (s) => {
    expect(await s.queue.anyWorkerLive()).toBe(false);
    await s.queue.announceWorker({ owner: 'w1', ttlMs: 30_000, packageVersion: 3 });
    await s.queue.announceWorker({ owner: 'w2', ttlMs: 30_000, packageVersion: 3 });
    await s.queue.removeWorker({ owner: 'w2' });
    expect(await countRows(s, 'queue_workers', {})).toBe(1);
    expect(await s.queue.anyWorkerLive()).toBe(true);
    await ageRows(s, 'queue_workers', { owner: 'w1' }, 'at', 60_000);
    expect(await s.queue.anyWorkerLive()).toBe(false);
    await s.queue.announceWorker({ owner: 'w3', ttlMs: 30_000, packageVersion: 3 });
    expect(await countRows(s, 'queue_workers', { owner: 'w1' })).toBe(0);
  }));

  it('one limit on every store: a runAt past 9999 and an id above 191 characters are refused before any write', () => withQueue(leg, async (s) => {
    expect(await enqueue(s, 'a', { runAt: Date.UTC(10000, 0, 1) }).catch((e) => e)).toBeInstanceOf(TypeError);
    expect(await enqueue(s, 'x'.repeat(192)).catch((e) => e)).toBeInstanceOf(StoreValueError);
    expect(await countRows(s, 'jobs', {})).toBe(0);
  }));

  it('fair share: a quiet lane is taken within one cycle of a flooded lane', () => withQueue(leg, async (s) => {
    for (let n = 0; n < 12; n++) await enqueue(s, `f${n}`);
    await tick();
    await s.queue.enqueueJob({ orgId: 'org-quiet', ownerKind: 'staff', jobId: 'q', kind: 'mail', payload: 1 });
    let cursor: Awaited<ReturnType<typeof take>>['cursor'];
    const order: string[] = [];
    for (let n = 0; n < 4; n++) {
      const a = await take(s, cursor ? { cursor } : {});
      cursor = a.cursor;
      order.push(a.job!.orgId);
    }
    expect(order.indexOf('org-quiet')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('org-quiet')).toBeLessThanOrEqual(1);
  }));

  it('isolation: one job id in two organizations and in the root scope never mixes', () => withQueue(leg, async (s) => {
    for (const orgId of [O, 'org-2', '']) await s.queue.enqueueJob({ orgId, ownerKind: 'staff', jobId: 'same', kind: 'mail', payload: orgId });
    expect(await s.queue.cancelJob({ orgId: 'org-2', jobId: 'same' })).toBe(true);
    expect((await jobRow(s, 'same', O))!.status).toBe('pending');
    expect((await jobRow(s, 'same', ''))!.status).toBe('pending');
    const runs = await Promise.all([O, 'org-2', ''].map(async (o) => (await jobRow(s, 'same', o))!.run_id));
    expect(new Set(runs).size).toBe(3);
    // The erasure of a person reaches only that person's jobs in that organization.
    await s.queue.enqueueJob({ orgId: O, ownerKey: 'ann', ownerKind: 'user', jobId: 'same', kind: 'mail', payload: 1 });
    await s.queue.enqueueJob({ orgId: 'org-2', ownerKey: 'ann', ownerKind: 'user', jobId: 'same', kind: 'mail', payload: 1 });
    expect(await s.queue.eraseSubjectJobs({ orgId: O, subjectId: 'ann' })).toBe(1);
    expect(await countRows(s, 'jobs', { org_id: 'org-2', owner_key: 'ann' })).toBe(1);
    expect(await countRows(s, 'jobs', { org_id: O, owner_key: '' })).toBe(1);
  }));

  it('a retried dead letter holds the dead letter\'s run again before its take; a swept job id answers null', () => withQueue(leg, async (s) => {
    await enqueue(s, 'j1');
    const j = await taken(s);
    expect(await end(s, j, { kind: 'fail', error: 'boom' })).toBe('written');
    expect((await runRow(s, j.runId))!.held_by_owner).toBe(false);
    const id = await s.queue.retryJob({ orgId: O, jobId: 'j1' });
    expect(id).toEqual(expect.any(String));
    expect((await runRow(s, j.runId))!.held_by_owner).toBe(true);
    expect((await jobRow(s, id!))!.run_id).toBe(j.runId);
    await setAgo(s, 'jobs', { org_id: O, job_id: 'j1' }, 'finished_at', 3_600_000);
    expect(await s.queue.sweepJobs({ orgId: O, deadHorizonMs: 60_000 })).toBe(1);
    expect(await s.queue.retryJob({ orgId: O, jobId: 'j1' })).toBeNull();
  }));
});

/** A `batches` row left `purging` with its tombstone, as a `purgeBatch` stopped after its step (1) leaves it. */
async function setPurging(s: Parameters<typeof countRows>[0], batchId: string): Promise<void> {
  const { engineOf } = await import('../../../src/store/port.js');
  const e = engineOf(s);
  if (e.family === 'sql') await e.query(`UPDATE ${e.dialect.table('batches')} SET state = 'purging' WHERE org_id = $1 AND batch_id = $2`, [O, batchId]);
  else await e.coll('batches').updateOne({ org_id: O, batch_id: batchId }, { $set: { state: 'purging' } });
}

/** The tombstone as `purgeBatch` writes one: a keyed digest under the store's current key, no expiry while the purge is unfinished. */
async function insertOpenTombstone(s: Parameters<typeof countRows>[0], batchId: string): Promise<void> {
  const { engineOf } = await import('../../../src/store/port.js');
  const { createHash } = await import('node:crypto');
  const g = createHash('sha256').update(batchId).digest();
  const e = engineOf(s);
  if (e.family === 'sql') {
    const d = e.dialect;
    await e.query(`INSERT INTO ${d.table('batch_tombstones')} (org_id, batch_digest, digest_alg, key_id, ${d.id('at')}, expires_at) VALUES ($1, $2, 'hmac-sha256', $3, ${d.storeNow}, NULL)`, [O, d.bindBytes(g), s.keys.currentKeyId]);
  } else {
    const { mongoBytes } = await import('../../../src/store/mongo-engine.js');
    await e.coll('batch_tombstones').insertOne({ org_id: O, batch_digest: mongoBytes(g), digest_alg: 'hmac-sha256', key_id: s.keys.currentKeyId, at: new Date(), expires_at: null });
  }
}

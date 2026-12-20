// A queued job's run record is opened ahead of its work. Until the run is admitted it reads `pending`, and when the
// job ends without starting the run, the record takes the job's ending (CHANGELOG 0.19, Fixed: "A run that never
// started says so, and takes its job's ending"):
//   - dead-lettered (`fail`) → `failed` with the job's error; reclaimed in doubt → `failed` with the in-doubt text;
//   - cancelled → `canceled`; a plain job that ends `done` without starting its run → `completed`;
//   - moved → the old record `canceled` with `{ kind: 'job_moved', to: <copy's run> }`, the copy `pending`, and the
//     copy takes the copy's own ending;
//   - a batch item born and not yet started reads `pending` (its endings: test/a-batch-items-run-record-takes-the-items-ending);
//   - a lease reclaimed after its job's row is gone → `canceled` with `{ kind: 'job_removed' }`.
// Each ending is counted as that ending (`org_run_counts`). Every leg the store suite has (SQLite here; Postgres,
// MySQL, MariaDB and MongoDB where their servers are configured).
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { user } from '../../../src/run-identity.js';
import { eachLeg } from '../owners/fixture.js';
import { runCounts } from '../admission/fixture.js';
import { O, end, enqueue, expireLease, jobRow, rowOf, take, taken, withQueue } from './fixture.js';

/** The run record's columns; `outcome_error` and `cancel_reason` are stored as the store's payload (`{ json: … }`), read back unwrapped. */
async function record(s: Store, runId: string, orgId = O): Promise<Record<string, unknown> | undefined> {
  const r = await rowOf(s, 'runs', { org_id: orgId, run_id: runId }, {
    status: 'text', outcome: 'text', outcome_error: 'json', cancel_reason: 'json', admitted_at: 'time', ended_at: 'time',
  });
  if (!r) return r;
  const un = (v: unknown) => (v && typeof v === 'object' && 'json' in (v as object) ? (v as { json: unknown }).json : v);
  return { ...r, outcome_error: un(r.outcome_error), cancel_reason: un(r.cancel_reason) };
}

eachLeg('a never-started run record takes its job\'s ending', (leg, it) => {
  it('taken, its record reads `pending`; an ending the lease refuses changes nothing; given back, it waits `pending`', () => withQueue(leg, async (s) => {
    await enqueue(s, 'f1');
    const runId = (await jobRow(s, 'f1'))!.run_id as string;
    const j = await taken(s);
    expect(j.runId).toBe(runId);
    expect(await record(s, runId)).toMatchObject({ status: 'pending', outcome: null, admitted_at: null, ended_at: null });
    expect(await runCounts(s, O)).toEqual({ pending: 1 });
    // An ending the lease refuses writes nothing to the record.
    expect(await end(s, j, { kind: 'fail', error: 'x' }, 'not-the-holder')).toBe('lost');
    expect(await record(s, runId)).toMatchObject({ status: 'pending', outcome: null });
    expect(await runCounts(s, O)).toEqual({ pending: 1 });
    expect(await end(s, j, { kind: 'release' })).toBe('written');
    expect((await jobRow(s, 'f1'))!.status).toBe('pending');
    expect(await record(s, runId)).toMatchObject({ status: 'pending', outcome: null, admitted_at: null });
    expect(await runCounts(s, O)).toEqual({ pending: 1 });
  }));

  it('dead-lettered (`fail`) → `failed` with the job\'s error, counted `failed`', () => withQueue(leg, async (s) => {
    await enqueue(s, 'f2');
    const j = await taken(s);
    expect(await record(s, j.runId)).toMatchObject({ status: 'pending', outcome: null, admitted_at: null });
    expect(await end(s, j, { kind: 'fail', error: 'mailbox full' })).toBe('written');
    expect(await record(s, j.runId)).toMatchObject({ status: 'failed', outcome: 'failed', outcome_error: { error: 'mailbox full' }, admitted_at: null });
    expect(await runCounts(s, O)).toEqual({ failed: 1 });
  }));

  it('a plain job ending `done` without starting its run → `completed`, counted `completed`', () => withQueue(leg, async (s) => {
    await enqueue(s, 'd1');
    const j = await taken(s);
    expect(await end(s, j, { kind: 'done' })).toBe('written');
    expect(await record(s, j.runId)).toMatchObject({ status: 'completed', outcome: 'completed', outcome_error: null });
    expect(await runCounts(s, O)).toEqual({ completed: 1 });
  }));

  it('a retry keeps it `pending`; a cancel of the waiting job → `canceled`', () => withQueue(leg, async (s) => {
    await enqueue(s, 'c1');
    const j = await taken(s);
    expect(await end(s, j, { kind: 'retry', backoffMs: 60_000 })).toBe('written');
    expect(await record(s, j.runId)).toMatchObject({ status: 'pending', outcome: null });
    expect(await s.queue.cancelJob({ orgId: O, ownerKey: '', jobId: 'c1' })).toBe(true);
    expect(await record(s, j.runId)).toMatchObject({ status: 'canceled', outcome: 'canceled' });
    expect(await runCounts(s, O)).toEqual({ canceled: 1 });
  }));

  for (const ending of ['release', 'fail', 'done'] as const) {
    it(`a running job cancelled: the record stays \`pending\`; the holder's \`${ending}\` gives it the job's ending`, () => withQueue(leg, async (s) => {
      await enqueue(s, 'c2');
      const j = await taken(s);
      expect(await s.queue.cancelJob({ orgId: O, ownerKey: '', jobId: 'c2' })).toBe(true);
      expect(await record(s, j.runId)).toMatchObject({ status: 'pending' });
      await end(s, j, ending === 'done' ? { kind: 'done' } : ending === 'fail' ? { kind: 'fail', error: 'stopped' } : { kind: 'release' });
      if (ending === 'done') {
        // `done` is a fact (K5): it lands over the cancel, the job is done and its run, never started, is its work.
        expect((await jobRow(s, 'c2'))!.status).toBe('done');
        expect(await record(s, j.runId)).toMatchObject({ status: 'completed', outcome: 'completed' });
        expect(await runCounts(s, O)).toEqual({ completed: 1 });
      } else {
        // A holder that finds its job cancelled writes the record as the job's final ending.
        expect((await jobRow(s, 'c2'))!.status).toBe('cancelled');
        expect(await record(s, j.runId)).toMatchObject({ status: 'canceled', outcome: 'canceled' });
        expect(await runCounts(s, O)).toEqual({ canceled: 1 });
      }
    }));
  }

  it('reclaimed in doubt → `failed` with the in-doubt text', () => withQueue(leg, async (s) => {
    await enqueue(s, 'i1');
    const j = await taken(s);
    await expireLease(s, j);
    const r = await s.queue.reclaimJobs({ maxAttempts: 1, backoffMs: 0 });
    expect(r.inDoubt).toEqual(['i1']);
    const rec = (await record(s, j.runId))!;
    expect(rec).toMatchObject({ status: 'failed', outcome: 'failed' });
    expect((rec.outcome_error as { error: string }).error).toBe((await jobRow(s, 'i1'))!.last_error);
    expect(await runCounts(s, O)).toEqual({ failed: 1 });
  }));

  it('a lease reclaimed after its job\'s row is gone → `canceled` with `{ kind: \'job_removed\' }`', () => withQueue(leg, async (s) => {
    await enqueue(s, 'g1');
    const j = await taken(s);
    // The job is cancelled while it runs (its record waits for the holder) and swept; the holder never comes back.
    expect(await s.queue.cancelJob({ orgId: O, ownerKey: '', jobId: 'g1' })).toBe(true);
    expect(await s.queue.sweepJobs({ orgId: O, doneHorizonMs: 0 })).toBe(1);
    expect(await rowOf(s, 'jobs', { org_id: O, owner_key: '', job_id: 'g1' }, { status: 'text' })).toBeUndefined();
    expect(await record(s, j.runId)).toMatchObject({ status: 'pending' });
    await expireLease(s, j);
    const r = await s.queue.reclaimJobs({ maxAttempts: 5, backoffMs: 0 });
    expect(r.freed).toEqual([j.runId]);
    expect(await record(s, j.runId)).toMatchObject({ status: 'canceled', outcome: 'canceled', cancel_reason: { kind: 'job_removed' } });
    expect(await runCounts(s, O)).toEqual({ canceled: 1 });
  }));

  it('a batch item born and not yet started reads `pending`, counted `pending`', () => withQueue(leg, async (s) => {
    await s.queue.planBatch({ orgId: O, batchId: 'b1', ownerKind: 'staff', token: 't1', items: [{ itemKey: 'k1', runId: 'batch:b1:k1' }, { itemKey: 'k2', runId: 'batch:b1:k2' }] });
    expect(await s.queue.birthBatchItem({ orgId: O, batchId: 'b1', itemKey: 'k1', caller: user('ann', O) })).toBe('born');
    expect(await record(s, 'batch:b1:k1')).toMatchObject({ status: 'pending', outcome: null, admitted_at: null, ended_at: null });
    expect(await runCounts(s, O)).toEqual({ pending: 1 });
  }));

  for (const how of ['waiting', 'running'] as const) {
    it(`a moved job (${how}): the old record \`canceled\` naming the copy's run; the copy \`pending\`, then the copy's ending`, () => withQueue(leg, async (s) => {
      await enqueue(s, `m-${how}`, { orgId: '' });
      const first = await take(s);
      const old = first.job!;
      if (how === 'waiting') expect(await s.queue.endJob({ orgId: '', ownerKey: '', jobId: old.jobId, runId: old.runId, kind: old.kind, token: old.token, ending: { kind: 'release' } })).toBe('written');
      expect(await record(s, old.runId, '')).toMatchObject({ status: 'pending' });
      expect(await s.queue.moveJob({ jobId: old.jobId, to: { orgId: O, ownerKey: '', ownerKind: 'staff' } })).toBe(old.jobId);
      const c = await taken(s);
      expect(c.orgId).toBe(O);
      expect(c.runId).not.toBe(old.runId);
      expect(await record(s, old.runId, '')).toMatchObject({ status: 'canceled', outcome: 'canceled', cancel_reason: { kind: 'job_moved', to: c.runId } });
      expect(await runCounts(s, '')).toEqual({ canceled: 1 });
      expect(await record(s, c.runId)).toMatchObject({ status: 'pending', outcome: null, admitted_at: null });
      expect(await runCounts(s, O)).toEqual({ pending: 1 });
      expect(await end(s, c, { kind: 'fail', error: 'copy failed' })).toBe('written');
      expect(await record(s, c.runId)).toMatchObject({ status: 'failed', outcome_error: { error: 'copy failed' } });
      expect(await runCounts(s, O)).toEqual({ failed: 1 });
      // The old record is not touched by the copy's ending.
      expect(await record(s, old.runId, '')).toMatchObject({ status: 'canceled', cancel_reason: { kind: 'job_moved', to: c.runId } });
    }));
  }
});

// A job whose handler drives a workflow run: a run that WAITS on a step in doubt is not a failed attempt: the job ends its
// delivery (`waits`), nothing is reported and the doubtful step is not run again. (A run another call executes is `deferred` for a
// job only when it is the job's own run: m2-what-counts-as-an-attempt.test.ts; for a fire it is in the scheduler's test below.)
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { workflow, step } from '../../workflow/dist/index.js';
import { enqueue, createWorker } from '../src/index.js';
import { listAllJobs as listJobs } from './fixtures/k5-list-all.js';

const STORES: Array<[string, () => Storage]> = [['in-memory', () => new InMemoryStorage()], ['sqlite', () => new SqliteStorage(':memory:') as unknown as Storage]];
async function statusOf(storage: Storage, id: string) {
  const j = (await listJobs(storage.work!)).find((x) => x.id === id)!;
  return { status: j.status, attempts: j.attempts };
}

describe.each(STORES)('a job whose workflow run waits or is busy — %s', (_name, make) => {
  it('a run that waits on a step in doubt: the job is delivered, not failed, not retried, nothing reported', async () => {
    const storage = make();
    const id = await enqueue(storage.work!, 't', {});
    const errors: unknown[] = []; let paid = 0;
    const wf = workflow<any>().then(step('pay', async () => { paid++; throw new Error('answer lost'); }, { sideEffect: true }));
    const worker = createWorker(storage, { t: async (_p, ctx) => { await wf.run({}, { runId: `job:${ctx.jobId}`, journal: toJournal(storage.runs) }); } }, { maxAttempts: 3, onError: (e) => errors.push(e) });
    await worker.runOnce();
    expect(errors).toEqual([]);
    expect((await statusOf(storage, id)).status).toBe('done');
    await worker.runOnce(); // nothing is due: the doubt waits for a person, it is not run again
    expect(paid).toBe(1);
  });
});

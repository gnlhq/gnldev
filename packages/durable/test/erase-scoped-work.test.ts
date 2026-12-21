// E2: an organization-scoped work store handed to an erasure. Owned jobs and events live in the ROOT
// work log (their owner, organization included, is in their id), so an organization's view of the work
// store holds none of them, and its `deleteIdPrefix` could not be scoped anyway: the port deletes by id
// prefix in EVERY namespace. Forwarding it would erase other organizations' records; ignoring it would
// report an erasure that did nothing. It is refused — naming the remedy, as `emit` and `enqueue` do for
// the same handed-in store.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, withOrgStorage, toJournal, eraseSubject } from '@gnldev/durable';
import { enqueue, jobEraser } from '../../queue/src/index.js';
import { listAllJobs } from '../../queue/test/fixtures/k5-list-all.js';
import { emit, eventEraser } from '../../events/src/index.js';

const REMEDY = /root storage/;

async function world() {
  const storage = new InMemoryStorage();
  await enqueue(storage.work!, 'j', { note: 'JOB-ayse-acme' }, { resourceId: 'ayse', orgId: 'acme' });
  await emit(storage.work!, 't', { note: 'EVT-ayse-acme' }, { resourceId: 'ayse', orgId: 'acme' });
  return { storage, acme: withOrgStorage(storage, 'acme') };
}

describe('an organization-scoped work store is refused by eraseSubject and eventEraser, with the remedy', () => {
  it('eraseSubject', async () => {
    const { storage, acme } = await world();
    await expect(eraseSubject(acme, 'ayse', { orgId: 'acme' })).rejects.toThrow(REMEDY);
  });

  // CHANGELOG: "`jobEraser` accepts an organization's storage ... the erasure runs and stays in that organization (it cannot
  // reach the root's or another organization's jobs). `eraseSubject` and `eventEraser` still take the root storage with `{ orgId }`."
  it('jobEraser accepts it, and its erasure stays in that organization', async () => {
    const { storage, acme } = await world();
    await enqueue(storage.work!, 'j', { note: 'JOB-ayse-globex' }, { resourceId: 'ayse', orgId: 'globex' });
    await enqueue(storage.work!, 'j', { note: 'JOB-ayse-root' }, { resourceId: 'ayse' });
    const jobsOf = async () => (await listAllJobs(storage.work!)).filter((j) => j.resourceId === 'ayse').length;
    expect(await jobsOf(), 'her jobs exist in acme, globex and the root').toBe(3);
    await jobEraser(acme).erase({ resourceId: 'ayse', orgId: 'acme' });
    expect(await jobsOf(), 'only acme\'s job went').toBe(2);
  });

  it('eventEraser', async () => {
    const { acme } = await world();
    await expect(eventEraser(acme.work!).erase({ resourceId: 'ayse', orgId: 'acme' })).rejects.toThrow(REMEDY);
  });

  it('control: the root store with { orgId } erases her jobs and events', async () => {
    const { storage } = await world();
    const r = await eraseSubject(storage, 'ayse', { orgId: 'acme', erasers: [jobEraser(storage), eventEraser(storage.work!)] });
    expect(r.workRecords).toBeGreaterThan(0);
  });
});

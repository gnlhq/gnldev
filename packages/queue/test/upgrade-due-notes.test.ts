// The notes a package leaves when it meets data its upgrade step has not moved (@gnldev/durable `markUpgradeDue`).
// What remains for the queue: a worker on a store this version wrote leaves no note. (The queue's own notes, for 0.16's
// one log, went with the steps `queue/lanes` and `queue/lanes-cleanup`; the generic "a step nobody registered is
// reported, the step clears its note" is asserted over a stand-in package by durable's upgrade-registry.test.ts and
// the CLI's upgrade-package-steps.test.ts. The scheduler's notes: packages/scheduler/test/upgrade-due-notes.test.ts.)
import { describe, it, expect } from 'vitest';
import { markUpgradeDue, InMemoryStorage, type Storage } from '@gnldev/durable';
import { createWorker, enqueue } from '../src/index.js';
import { upgradeNotesOf } from './fixtures/queue-store-view.js';

async function runOnceOf(s: Storage): Promise<unknown> {
  const w = createWorker(s, { t: async () => undefined }, { ttlMs: 10_000, heartbeat: false });
  try { return await w.runOnce(); } catch (e) { return e; } finally { await w.close(); }
}

describe('queue: a worker on a store this version wrote leaves no upgrade note', () => {
  it('a store this version wrote gets no note — and the reader does see a note that is left', async () => {
    const left = new InMemoryStorage();
    await markUpgradeDue(left, 'fakeA/step1', { by: '@gnldev/queue', register: 'registerUpgradeSteps(storage, [queueUpgrade])' });
    expect(await upgradeNotesOf(left), 'the reader sees a note that exists').toEqual(['fakeA/step1']);

    const s = new InMemoryStorage();
    await enqueue(s.work, 't', {}, { id: 'j' });
    expect(await runOnceOf(s)).toBe(true); // the worker ran the job: it met the store's own data
    expect(await upgradeNotesOf(s)).toEqual([]);
  });
});

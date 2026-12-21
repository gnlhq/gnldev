// Audit B (queue): a late report of a job whose owner is erased must not leave anything of the job behind. A handler
// that returned after its worker lost the job reports `done` (a fact, written whoever holds the job now); the erasure
// lands after the other worker took the job over and before that report. The report is one transaction of the store,
// so the erasure is either before it or after it; here it is before, the case that once wrote a record under the erased
// person's id. No row of any table names the person afterwards.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, eraseSubject, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, createWorker, jobEraser } from '../../src/index.js';
import { everyRow, lineOf } from '../fixtures/every-row.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const namingAlice = async (s: Storage) => (await everyRow(s.work)).map(lineOf).filter((l) => l.includes('alice'));

describe.each([
  ['in-memory', () => new InMemoryStorage() as unknown as Storage],
  ['sqlite', () => new SqliteStorage(':memory:') as unknown as Storage],
] as const)('a late report racing the owner\'s erasure — %s', (_n, make) => {
  it('leaves no row of an erased person\'s job', async () => {
    const warn = console.warn; console.warn = () => undefined;
    try {
      const storage = make();
      await enqueue(storage.work!, 't', {}, { id: 'late', resourceId: 'alice' });
      let starts = 0;
      let releaseFirst!: () => void;
      const handlers = {
        t: async () => {
          starts++;
          if (starts === 1) { await new Promise<void>((r) => { releaseFirst = r; }); return; }
          await sleep(300);
        },
      };
      void createWorker(storage, handlers, { ttlMs: 60, heartbeat: false, maxAttempts: 3 }).runOnce();
      await sleep(150);
      // The second worker takes the job over (the first's lease is stale) and holds it.
      const second = createWorker(storage, handlers, { ttlMs: 60, heartbeat: false, maxAttempts: 3 }).runOnce();
      await sleep(15);
      expect(starts, 'the second worker holds the job').toBe(2);
      expect((await namingAlice(storage)).length, 'rows name the person before the erasure').toBeGreaterThan(0);
      await eraseSubject(storage, 'alice', { erasers: [jobEraser(storage)] });
      expect(await namingAlice(storage), 'the erasure took them').toEqual([]);
      releaseFirst();
      await second;
      await sleep(100);
      expect(await namingAlice(storage), 'the late report and the second worker\'s ending left none').toEqual([]);
    } finally {
      console.warn = warn;
    }
  });
});

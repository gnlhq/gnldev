// A thread's owner record goes EXACTLY with it. Thread ids may contain ':' (memory.ts keeps it legal), so
// `thread:x:owner` — thread x's record — is a key prefix of thread `x:owner:y`'s (`thread:x:owner:y:owner`).
// Measured on 35b70348: `purgeThread('x')` deleted it by prefix and took y's owner record with x's,
// leaving y ungated — the next caller to name it became its owner, with y's history in it.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, admitThreadRun, threadOwnerOf, user, type Storage } from '../src/index.js';
import { admitIn, UNKNOWN } from '../src/run-identity.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { purgeThread } from '../src/retention.js';
import { seedModelStep, modelRecord } from './store-seed.js';

for (const [name, make] of [['InMemory', () => new InMemoryStorage()], ['Sqlite', () => new SqliteStorage(':memory:') as unknown as Storage]] as const) {
  describe(`a thread's records go exactly with it — ${name}`, () => {
    it("deleting thread x leaves thread x:owner:y's owner record and mark, and y stays its owner's", async () => {
      const j = toJournal((make as () => Storage)().runs);
      // The gate asks and the run's admission claims (PL135): each thread is claimed by a run admitted on it. The old
      // layout's owner record and `seen` mark are the store's `threads` row (owner / anonymous).
      await admitThreadRun(j, undefined, 'x', user('ayse'));
      // rx has ended: a thread whose run is still in flight is not deleted (`purgeThread` refuses first), and this test is about WHICH records go.
      await seedModelStep(j, 'rx', modelRecord(2), { caller: user('ayse'), threadId: 'x' });
      expect(await threadOwnerOf(j, undefined, 'x')).toEqual({ exists: true, owner: 'ayse' });
      await admitThreadRun(j, undefined, 'x:owner:y', user('bob'));
      await admitIn(j, { runId: 'ry', caller: user('bob'), kind: 'agent', newRun: true, threadId: 'x:owner:y' });
      await admitIn(j, { runId: 'rz', caller: UNKNOWN, kind: 'agent', newRun: true, threadId: 'x:seen:z' });
      await purgeThread(j, 'x');
      expect(await threadOwnerOf(j, undefined, 'x:owner:y')).toEqual({ exists: true, owner: 'bob' });
      expect(await threadOwnerOf(j, undefined, 'x:seen:z')).toEqual({ exists: true, staffClaimed: false });
      await expect(admitThreadRun(j, undefined, 'x:owner:y', user('mallory'))).rejects.toThrow(/belongs to/);
      // LEFT for B6 (retention: `purgeThread` still deletes journal keys, not the store's `threads` row): thread x's own record goes.
      expect(await threadOwnerOf(j, undefined, 'x')).toEqual({ exists: false });
    });
  });
}

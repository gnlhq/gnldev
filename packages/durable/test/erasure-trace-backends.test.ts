// Erasure reaches a thread whose runs retention already deleted. 0.18 found it through an ownership trace
// (`resthr:<person>:<thread>`) that `purgeRun` left; nothing writes one any more, and the store's `threads` rows carry the
// owner for as long as the thread exists, so the thread is found by the owner column. This measures that on every storage
// rather than arguing it from one.
//
// The neighbour is the point of the matrix. `p-1` and `p-1X` differ by one character at the boundary, which is the shape a
// prefix match gets wrong: erasing one person must not touch the next one along, whose thread id even EXTENDS the purged
// one's (`th:a` / `th:a:b`).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import type { Storage } from '../src/storage.js';
import { toJournal } from '../src/index.js';
import { purgeResource } from '../src/retention.js';
import { freshPostgresDatabase } from './real-backends.js';
import { threadRowsOnStore } from './store-side-rows.js';

const PG_URL = process.env.GNL_PG_URL;
const backends: [string, () => Promise<Storage>][] = [
  ['InMemoryStorage', async () => new InMemoryStorage()],
  ['SqliteStorage', async () => new SqliteStorage(':memory:')],
  ...(PG_URL ? [['PostgresStorage (real)', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }) as Storage] as [string, () => Promise<Storage>]] : []),
];

for (const [name, make] of backends) {
  describe(`erasure through the thread's owner row — ${name}`, () => {
    it('follows the owner to the thread (no run left), erases its messages too, and stops at the next person', async () => {
      const storage = await make();
      await storage.init?.();
      const m = storage.memory!;
      // A threadId containing ':' — everything after the person's boundary is the threadId, colons and all. No run was ever
      // admitted on either thread: the rows are what the person's erasure has to find.
      await m.upsertThread({ id: 'th:a', resourceId: 'p-1' });
      await m.appendMessages('th:a', [{ role: 'user', message: { role: 'user', content: 'pay: iban-tr55' } }] as never);
      // The neighbour whose id EXTENDS the purged one.
      await m.upsertThread({ id: 'th:a:b', resourceId: 'p-1X' });
      await m.appendMessages('th:a:b', [{ role: 'user', message: { role: 'user', content: 'pay: someone-else' } }] as never);
      const journal = toJournal(storage.runs);
      expect(await threadRowsOnStore(journal), 'both threads were seeded').toEqual(['p-1:th:a', 'p-1X:th:a:b']);
      expect((await m.getMessages('th:a')).items.length, 'her message was seeded').toBe(1);

      await purgeResource(journal, 'p-1');

      expect(await threadRowsOnStore(journal), "the person's own thread survived their erasure request; the next person's thread must stay").toEqual(['p-1X:th:a:b']);
      expect((await m.getMessages('th:a')).items, "the person's own message survived their erasure request").toEqual([]);
      expect((await m.getMessages('th:a:b')).items.length, 'erasing one person swept the next one along').toBe(1);
    });
  });
}

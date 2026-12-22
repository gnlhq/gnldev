// Concurrent appends to one thread lose nothing in the journal-kept memory (`BasicMemory`).
//
// `append` read the thread's log, awaited, and wrote the log back: two turns on one thread both read
// the same log and the second write erased the first's messages. Measured before the fix: 10
// concurrent appends kept 1 when any await sat between the read and the write, and the @gnldev/memory
// README promised "concurrent turns on one thread are safe" — true for `AgentMemory`, whose store
// assigns the position inside a write serialised per thread, and not for this class.
//
// The fix (B5-S3): a thread's messages are the store's `messages` rows, appended in one transaction under the thread's
// lock (`store.messages.append`), so the store assigns the position and two turns on one thread cannot erase each other
// (the cross-process proof is in multi-process-race.test.ts). A journal wrapper the store did not make has no port and is
// refused loudly (the last test), never answered with a quiet in-process queue.
import { describe, it, expect } from 'vitest';
import { BasicMemory, InMemoryJournal, withOrg, type Journal } from '../src/index.js';
import { StorePortMissingError } from '../src/store/errors.js';
import { SqliteStorage } from '../src/sqlite-storage.js';

const journals: [string, () => Journal][] = [
  ['InMemoryJournal', () => new InMemoryJournal()],
  ['SqliteStorage.runs', () => new SqliteStorage(':memory:').runs as unknown as Journal],
];
const tick = () => new Promise((r) => setTimeout(r, 1));

/** A journal whose `get` yields before answering, the way a network store does: a wrapper the store did not make. */
function slowGet(j: Journal): Journal {
  return new Proxy(j, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (p === 'get') return async (k: string) => { const r = await (v as Journal['get']).call(t, k); await tick(); return r; };
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
/** The stores' own journals answer through the store's transaction, which is itself asynchronous: no wrapper is needed to yield. */
const same = (j: Journal): Journal => j;

for (const [name, make] of journals) {
  describe(`BasicMemory concurrent appends (${name})`, () => {
    for (const n of [2, 10, 100]) {
      it(`${n} concurrent appends to one thread keep all ${n} messages`, async () => {
        const mem = new BasicMemory(same(make()));
        await Promise.all(Array.from({ length: n }, (_, i) => mem.append('t1', [{ role: 'user', content: `m${i}` }])));
        const got = await mem.getMessages('t1');
        expect(got).toHaveLength(n);
        expect(new Set(got.map((m) => m.content)).size).toBe(n);
      });
    }

    it('mixed appends and reads: nothing lost', async () => {
      const mem = new BasicMemory(same(make()));
      const seen: number[] = [];
      const ops: Promise<unknown>[] = [];
      for (let i = 0; i < 50; i++) {
        ops.push(mem.append('t1', [{ role: 'user', content: `m${i}` }]));
        ops.push(mem.getMessages('t1').then((r) => seen.push(r.length)));
      }
      await Promise.all(ops);
      expect(await mem.getMessages('t1')).toHaveLength(50);
      expect(seen).toHaveLength(50); // reads are not queued behind appends, and none failed
    });

    it('two memory instances over one journal (two request handlers) lose nothing', async () => {
      const j = same(make());
      const a = new BasicMemory(j);
      const b = new BasicMemory(j);
      await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).append('t1', [{ role: 'user', content: `m${i}` }])));
      expect(await a.getMessages('t1')).toHaveLength(20);
    });

    it('through an organization-scoped journal (a new wrapper per request) nothing is lost', async () => {
      const root = make();
      await Promise.all(Array.from({ length: 20 }, (_, i) => new BasicMemory(same(withOrg(root, 'acme'))).append('t1', [{ role: 'user', content: `m${i}` }])));
      expect(await new BasicMemory(withOrg(root, 'acme')).getMessages('t1')).toHaveLength(20);
    });
  });
}

describe('BasicMemory over a journal the store did not make', () => {
  it('is refused by name, never answered with a quiet in-process queue', async () => {
    const mem = new BasicMemory(slowGet(new InMemoryJournal()));
    await expect(mem.append('t1', [{ role: 'user', content: 'x' }])).rejects.toBeInstanceOf(StorePortMissingError);
  });
});

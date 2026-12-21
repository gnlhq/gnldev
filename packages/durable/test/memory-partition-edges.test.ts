// Invariant: an organization's view lists and recalls exactly its own threads — whatever characters its
// id holds, and whatever sits between the view and the store — and the root's erasure says when it
// could not reach a thread of the person's.
//
// Three edges the review panel measured (review2-A m-partition.test.ts):
//   - "outside the BMP": the partition condition wrote the prefix's JS length (UTF-16 code units) into
//     SQL `substring`, which counts code points. For `🚀team` the prefix `org:🚀team:` is 11 units and
//     10 code points, so SQLite and Postgres compared 11 characters against a 10-character prefix and
//     the organization listed and recalled NOTHING of its own;
//   - "pass-through": a wrapper store that rebuilds the options (logging, metrics, RPC) drops the
//     Symbol-keyed `MEMORY_PARTITION`, the store scans the root, and the organization's view comes back
//     empty — no error, no warning;
//   - "0.9 root thread": 0.9 let the root name a thread `org:…`; such a thread is now unreachable from
//     the root, and the root erasure of its owner said nothing about it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryStorage, withOrgStorage, eraseSubject, type Storage, type MemoryStore } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores } from './real-backends.js';

const engines: [string, () => Promise<Storage>][] = [
  ['InMemoryStorage', async () => new InMemoryStorage()],
  ['SqliteStorage', async () => new SqliteStorage(':memory:') as unknown as Storage],
];
if (process.env.GNL_PG_URL) {
  engines.push(['PostgresStorage (real)', async () => {
    const s = new PostgresStorage({ connectionString: process.env.GNL_PG_URL! });
    await s.init();
    return s as unknown as Storage;
  }]);
}

for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) engines.push([`MysqlStorage ${name}`, async () => { const s = await make(); await s.init(); return s as unknown as Storage; }]);

const E = [1, 0, 0];
async function seed(mem: MemoryStore, id: string, resourceId: string, text: string) {
  await mem.upsertThread({ id, resourceId, createdAt: 1, updatedAt: 1 });
  await mem.appendMessages(id, [{ threadId: id, role: 'user', text, message: { role: 'user', content: text }, embedding: E, ts: 1 }]);
}
const RUN = Date.now().toString(36);

afterEach(() => { vi.restoreAllMocks(); });

describe.each(engines)('memory partition edges (%s)', (_n, make) => {
  it('an organization id outside the BMP (or with LIKE wildcards) lists and recalls exactly its own threads', async () => {
    const s = await make();
    const bases = ['acme', 'café', '🚀team', '𠀀x', '50%_off'];
    for (const base of bases) {
      const org = `${base}-${RUN}`;
      const v = withOrgStorage(s, org).memory!;
      await seed(v, 't', `u-${RUN}`, `OWN-${org}`);
      const listed = (await v.listThreads({ resourceId: `u-${RUN}` })).items.map((t) => t.id);
      const recalled = (await v.recall('t', E, { scope: 'resource', resourceId: `u-${RUN}`, topK: 10 })).map((m) => m.text);
      expect([org, listed, recalled]).toEqual([org, ['t'], [`OWN-${org}`]]);
    }
  });

  it('deleting a non-ASCII organization\'s memory partition leaves none of its rows, and no other organization\'s', async () => {
    const s = await make();
    if (!s.memory?.deletePartition) return;
    const org = `café-del-${RUN}`;
    const other = `cafe-del-${RUN}`;
    await seed(withOrgStorage(s, org).memory!, 't', `u-${RUN}`, `OWN-${org}`);
    await seed(withOrgStorage(s, other).memory!, 't', `u-${RUN}`, `OWN-${other}`);
    const removed = await s.memory.deletePartition(`org:${org}:`);
    const left = (await withOrgStorage(s, org).memory!.listThreads({ resourceId: `u-${RUN}` })).items.map((t) => t.id);
    const kept = (await withOrgStorage(s, other).memory!.listThreads({ resourceId: `u-${RUN}` })).items.map((t) => t.id);
    expect({ removedSome: removed > 0, left, kept }).toEqual({ removedSome: true, left: [], kept: ['t'] });
  });

  // CHANGELOG: "`withOrgStorage` is the store bound to the organization; a hand-made storage is refused ... A storage the store layer
  // did not make (a hand-made object, a `Proxy`, or one whose handles belong to another store) is refused with a `TypeError` naming
  // the bundled stores, instead of being wrapped by an `org:<id>:` key prefix." The Symbol-keyed partition option a wrapper could
  // drop (and the warning that named it) is gone with the key prefix: a wrapper can no longer scope an organization at all.
  it('a wrapper store in front of the memory store (options rebuilt, partition dropped) is refused: it never scopes an organization to the root', async () => {
    const s = await make();
    await seed(withOrgStorage(s, `wrap-${RUN}`).memory!, 't-a', `u-${RUN}`, 'ACME-OWN');
    const inner = s.memory!;
    const wrapped: MemoryStore = {
      ...Object.fromEntries(['upsertThread', 'getThread', 'deleteThread', 'appendMessages', 'getMessages', 'getWorkingMemory', 'setWorkingMemory', 'deleteWorkingMemory', 'getObservations', 'putObservations']
        .map((k) => [k, (inner as any)[k].bind(inner)])),
      listThreads: (q: any) => inner.listThreads({ resourceId: q.resourceId, limit: q.limit, cursor: q.cursor }),
      recall: (t: string, e: number[], o: any) => inner.recall(t, e, JSON.parse(JSON.stringify(o))),
    } as MemoryStore;
    expect(() => withOrgStorage({ ...s, memory: wrapped } as Storage, `wrap-${RUN}`)).toThrow(/storage the store did not make/);
    // the organization's rows are untouched and read through the store's own view
    expect((await withOrgStorage(s, `wrap-${RUN}`).memory!.listThreads({ resourceId: `u-${RUN}` })).items.map((t) => t.id)).toEqual(['t-a']);
  });

  it('CONTROL: a wrapper that forwards the options ({ ...q }) is refused too, and the store\'s own view sees the organization\'s rows', async () => {
    const s = await make();
    await seed(withOrgStorage(s, `fwd-${RUN}`).memory!, 't-a', `u-${RUN}`, 'ACME-OWN');
    const inner = s.memory!;
    const wrapped = Object.assign(Object.create(inner), {
      listThreads: (q: any) => inner.listThreads({ ...q }),
      recall: (t: string, e: number[], o: any) => inner.recall(t, e, { ...o }),
    }) as MemoryStore;
    expect(() => withOrgStorage({ ...s, memory: wrapped } as Storage, `fwd-${RUN}`)).toThrow(/storage the store did not make/);
    const v = withOrgStorage(s, `fwd-${RUN}`).memory!;
    expect((await v.listThreads({ resourceId: `u-${RUN}` })).items.map((t) => t.id)).toEqual(['t-a']);
    expect((await v.recall('t-a', E, { scope: 'resource', resourceId: `u-${RUN}`, topK: 5 })).map((m) => m.text)).toEqual(['ACME-OWN']);
  });

  // CHANGELOG (erasure): "A root thread under an `org:` id in a memory store kept outside the store is erased by the root only when no
  // organization's view could have written it; anything else is listed in `unreachedThreads`" and the lead ruling that
  // `unreachedThreads` lists only the threads the erasure could not delete. On the store, the root's `org:…` threads are the root
  // scope's own rows (an organization's rows are its own, never `org:`-prefixed ids), so all three are deleted and none is unreached.
  it('a 0.9 root thread named org:…: the root erasure deletes it with the person\'s other threads; unreachedThreads is empty (it lists only what could not be deleted)', async () => {
    const s = await make();
    const who = `u09-${RUN}`;
    const ids3 = [`org:123-${RUN}`, `org:acme-${RUN}:support`, `mine-${RUN}`];
    await seed(s.memory!, ids3[0]!, who, 'ROOT-PRIVATE-1');
    await seed(s.memory!, ids3[1]!, who, 'ROOT-PRIVATE-2');
    await seed(s.memory!, ids3[2]!, who, 'ROOT-OWN');
    for (const id of ids3) expect(await s.memory!.getThread(id), `${id} existed before the erasure`).toBeDefined();
    const report = await eraseSubject(s, who);
    expect(report.memoryThreads).toBe(3);
    expect(report.unreachedThreads).toEqual([]);
    for (const id of ids3) expect(await s.memory!.getThread(id), `${id} is gone`).toBeUndefined();
    expect((await s.memory!.listThreads({ resourceId: who })).items).toEqual([]);
  });
});

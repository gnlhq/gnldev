// A deleted thread leaves no record naming its owner.
//
// `MemoryStore.deleteThread` soft-deleted the thread record: it kept the row with `resource_id` and the
// thread's id, and a `deleted_at`. Nothing read it — `getThread`, `listThreads` and `recall` all skip a
// deleted row — so after `eraseSubject('ayse')` the one thing left of her in the store was that row,
// naming her (measured on InMemory, Sqlite and Postgres — c-erasure CE-3). The record now goes with the
// rest of the thread.
//
// Siblings: the same through `eraseSubject` (the erasure door), and a thread id reused after the delete
// starts empty — no batch marker of the old thread answers the new one's append.
//
// Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, eraseSubject, purgeThread, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

/** Every thread row the store holds, as `id/owner`, read raw from the store's `threads` table (any engine). */
type Rows = () => Promise<string[]>;
async function threadRowsOf(s: Storage): Promise<string[]> {
  const store = (await scopeOf(toJournal(s.runs), 'a deleted thread keeps no record')).store;
  const e = engineOf(store);
  const d = (e as any).dialect;
  const r = await (e as any).query(`SELECT ${d.id('thread_id')} AS thread_id, ${d.id('owner_subject_id')} AS owner FROM ${d.table('threads')}`, []);
  const text = (v: unknown) => (v && typeof v === 'object' ? Buffer.from(v as Uint8Array).toString('utf8') : String(v));
  return (r.rows as any[]).map((x) => `${x.thread_id}/${text(x.owner)}`);
}
const STORES: Array<[string, () => Promise<{ s: Storage; threadRows: Rows }>]> = [
  ['in-memory', async () => {
    const s = new InMemoryStorage();
    return { s, threadRows: () => threadRowsOf(s) };
  }],
  ['sqlite', async () => {
    const s = new SqliteStorage(':memory:') as unknown as Storage;
    return { s, threadRows: () => threadRowsOf(s) };
  }],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    await s.init();
    ends.push(() => s.close());
    return { s: s as unknown as Storage, threadRows: () => threadRowsOf(s as unknown as Storage) };
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function threadOf(s: Storage, id: string, who: string): Promise<void> {
  await s.memory!.upsertThread({ id, resourceId: who, title: `ayse's first message`, createdAt: 1, updatedAt: 1 });
  await s.memory!.appendMessagesOnce!(id, [{ threadId: id, role: 'user', text: 'hi', ts: 1, message: { role: 'user', content: 'hi' } }], `b-${id}`);
}

describe.each(STORES)('a deleted thread keeps no record naming its owner — %s', (_name, make) => {
  it('MemoryStore.deleteThread through purgeThread: no row of the thread, no row naming her', async () => {
    const { s, threadRows } = await make();
    const id = unique();
    const who = `ayse-${id}`;
    await threadOf(s, `T-${id}`, who);
    expect((await threadRows()).filter((r) => r.includes(id)), 'precondition: the thread row names her').toEqual([`T-${id}/${who}`]);
    await purgeThread(toJournal(s.runs), `T-${id}`, { memory: s.memory! });
    expect((await threadRows()).filter((r) => r.includes(id))).toEqual([]);
    expect(await s.memory!.getThread(`T-${id}`)).toBeUndefined();
  });

  it('sibling: eraseSubject leaves no thread row naming her', async () => {
    const { s, threadRows } = await make();
    const id = unique();
    const who = `ayse-${id}`;
    await threadOf(s, `T-${id}`, who);
    // The thread's owner is the thread row's own column (the root's upsertThread makes it); no separate owner record is written.
    expect((await threadRows()).filter((r) => r.includes(id)), 'precondition: the thread row names her').toEqual([`T-${id}/${who}`]);
    await eraseSubject(s, who);
    expect((await threadRows()).filter((r) => r.includes(id))).toEqual([]);
  });

  it('sibling: the id reused after the delete starts empty, and its first batch is not answered as already applied', async () => {
    const { s } = await make();
    const id = unique();
    await threadOf(s, `T-${id}`, `ayse-${id}`);
    await s.memory!.deleteThread(`T-${id}`);
    await s.memory!.upsertThread({ id: `T-${id}`, resourceId: `bob-${id}`, createdAt: 2, updatedAt: 2 });
    expect(await s.memory!.getThread(`T-${id}`)).toMatchObject({ resourceId: `bob-${id}` });
    expect((await s.memory!.getMessages(`T-${id}`)).items).toEqual([]);
    expect(await s.memory!.appendMessagesOnce!(`T-${id}`, [{ threadId: `T-${id}`, role: 'user', text: 'x', ts: 2, message: { role: 'user', content: 'x' } }], `b-T-${id}`)).toBe(true);
  });
});

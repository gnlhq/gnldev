// An organization's thread carries the organization's owner from the moment it exists, WHOEVER wrote it.
// (0.9 told it apart from a root thread under the same physical id by an owner record; the store now keeps the two
// apart by `org_id`, and `findReservedRootThreads` is removed.)
//
// It used to be written by `AgentMemory` alone. A thread created through the organization's memory
// port by anything else — a host writing the store directly, an import, a migration — had no record:
// listed as undecided, and the root's erasure of a person with the same user id reported it as theirs
// (measured on in-memory, SQLite and Postgres). The record is now written where every writer passes:
// `withOrgStorage(...).memory.upsertThread`.
import { describe, it, expect, afterAll } from 'vitest';
// The durable package comes from its built entry (`@gnldev/durable`), the one `@gnldev/memory` itself loads: a store made by
// this test's own copy of the source would be "an object the store did not make" to the memory's copy.
import { InMemoryStorage, withOrgStorage, withOrg, eraseSubject, threadOwnerOf, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { threadOnStore } from '../../memory/test/store-rows.js';
import { mysqlStores, mongoStores } from './real-backends-dist.js';
import { AgentMemory } from '../../memory/src/index.js';

const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
// Postgres: real only — pg-mem has no advisory locks, so its memory store refuses to append.
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    const db = `org_owner_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(PG_URL); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString() }); await s.init();
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    return s;
  }]);
}
for (const [name, make] of [...mysqlStores(' (real)'), ...mongoStores(' (real)')]) STORES.push([name.toLowerCase(), async () => { const s = await make(); await s.init(); ends.push(() => s.close()); return s; }]);
const E = [1, 0, 0];
const embed = async () => E;
// PL135: the organization's owner record is the organization's `threads` row, read through `threadOwnerOf` on the
// organization's journal (the old `org:<o>:thread:<id>:owner` key is no longer written). `created: true` of that key's
// record was the writer's own mark; the row's owner is the same fact the engine's gate and erasure read.
const orgOwnership = (s: Storage, org: string, id: string) => threadOwnerOf(withOrg(toJournal(s.runs), org), undefined, id);

async function writeThroughPort(s: Storage, org: string, id: string, resourceId: string, text: string): Promise<void> {
  const mem = withOrgStorage(s, org).memory!;
  await mem.upsertThread({ id, resourceId, createdAt: 1, updatedAt: 1, title: text });
  await mem.appendMessages(id, [{ threadId: id, role: 'user', text, message: { role: 'user', content: text }, embedding: E, ts: 1 } as never]);
}

describe.each(STORES)("an organization's thread and its owner record — %s", (_name, make) => {
  it('a thread written through the organization\'s memory port is the organization\'s: not undecided, not the root person\'s on erasure', async () => {
    const s = await make();
    await writeThroughPort(s, 'acme', 'via-port', 'u1', 'ACME-PORT');
    expect(await threadOnStore(withOrgStorage(s, 'acme'), 'via-port')).toMatchObject({ resourceId: 'u1' });
    expect(await orgOwnership(s, 'acme', 'via-port')).toEqual({ exists: true, owner: 'u1' });
    const report = await eraseSubject(s, 'u1');
    expect((report as { unreachedThreads?: string[] }).unreachedThreads ?? []).not.toContain('org:acme:via-port');
    // The organization's thread is untouched by the ROOT's erasure.
    expect((await withOrgStorage(s, 'acme').memory!.getMessages('via-port', { limit: 10 })).items.map((m) => m.text)).toEqual(['ACME-PORT']);
  });

  it('SIBLING — AgentMemory on the organization still gets the record (now from the port it writes through), for a created and a cloned thread', async () => {
    const s = await make();
    const m = new AgentMemory({ storage: withOrgStorage(s, 'acme'), embed, recentN: 5 });
    await m.createThread({ id: 'fresh', resourceId: 'u1' });
    await m.append('fresh', [{ role: 'user', content: 'ACME' }]);
    await m.cloneThread('fresh', { newThreadId: 'copy' });
    const acme = withOrgStorage(s, 'acme');
    expect(await threadOnStore(acme, 'fresh')).toMatchObject({ resourceId: 'u1' });
    expect(await threadOnStore(acme, 'copy')).toMatchObject({ resourceId: 'u1' });
    expect(await orgOwnership(s, 'acme', 'fresh')).toEqual({ exists: true, owner: 'u1' });
    expect(await orgOwnership(s, 'acme', 'copy')).toEqual({ exists: true, owner: 'u1' });
  });

  it('SIBLING — the record is first-write-wins: a later upsert naming another user does not move the thread', async () => {
    const s = await make();
    await writeThroughPort(s, 'acme', 't', 'u1', 'FIRST');
    // Design MB16 (veritabani-tasarimi.md §3b.1, `createThread`): the store REFUSES an upsert naming another person for a
    // thread that names one (0.18 ignored it silently); the thread does not move.
    await expect(withOrgStorage(s, 'acme').memory!.upsertThread({ id: 't', resourceId: 'u2', createdAt: 1, updatedAt: 2 }))
      .rejects.toMatchObject({ name: 'ThreadOwnerMismatchError', message: expect.stringMatching(/different resourceId/) });
    expect(await threadOnStore(withOrgStorage(s, 'acme'), 't')).toMatchObject({ resourceId: 'u1' });
    expect(await orgOwnership(s, 'acme', 't')).toEqual({ exists: true, owner: 'u1' });
  });

  // CHANGELOG: "the root's `upsertThread` with a `resourceId` makes that person the thread's owner" (the root used to leave the
  // owner to its first run). The organization's own record does not see the root's thread: the store keeps the two apart.
  it('SIBLING — the ROOT memory port names the owner in the root\'s thread row, and the organization has no such thread', async () => {
    const s = await make();
    await s.memory!.upsertThread({ id: 'root-t', resourceId: 'u1', createdAt: 1, updatedAt: 1 });
    expect((await threadOwnerOf(toJournal(s.runs), undefined, 'root-t')).owner).toBe('u1');
    expect(await orgOwnership(s, 'acme', 'root-t')).toEqual({ exists: false });
  });
});

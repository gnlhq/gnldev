// Invariant: a root thread whose id looks like an organization's (`org:acme:support`) keeps its OWN owner index entry —
// its owner's erasure lists it at the root, and acme's owner index never lists it. (0.9's `migrateReservedRootThreads`
// moved such threads to a new id and copied the owner record; the function is gone — the 0.18 upgrade places them, U-5,
// covered in packages/durable/test/store/upgrade/memory.test.ts — so this states the store fact the move relied on.)
import { it, expect } from 'vitest';
import { InMemoryStorage, withOrg, threadOwnerOf, toJournal, conversationStoreOf } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';

// The owner index is the store's `threads` rows (owner columns, `org_id`): the 0.18 `thread:<id>:owner` record is no longer written.
const idsOf = async (journal: unknown, who: string) => {
  const c = await conversationStoreOf(journal, 'test');
  return (await c.memory.listThreads({ ...c.at, resourceId: who })).map((t: { id: string }) => t.id);
};

for (const [name, make] of [['memory', () => new InMemoryStorage()], ['sqlite', () => new SqliteStorage()]] as const) {
  it(`${name}: a root thread's owner record is listed for its owner at the root, and never in acme's index`, async () => {
    const s = make();
    await s.memory!.upsertThread({ id: 'org:acme:support', resourceId: 'u1', createdAt: 1, updatedAt: 1 });
    expect(await threadOwnerOf(toJournal(s.runs), undefined, 'org:acme:support')).toEqual({ exists: true, owner: 'u1' });
    expect(await idsOf(toJournal(s.runs), 'u1')).toEqual(['org:acme:support']);
    expect(await idsOf(withOrg(toJournal(s.runs), 'acme'), 'u1')).toEqual([]);
    expect((await threadOwnerOf(withOrg(toJournal(s.runs), 'acme'), undefined, 'org:acme:support')).exists).toBe(false);
  });
}

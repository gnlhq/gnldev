// Invariant: a root thread row whose id is shaped like an organization's (`org:acme:support`) is the root's alone.
//
// 0.9's root AgentMemory accepted any thread id, and 0.9 stored an organization's threads under the same physical id
// (`org:<id>:<t>`), so acme's view read the root's `org:acme:support` (review panel A "0.9 root thread"). The store keeps
// organizations apart by `org_id`, so since B12a there is nothing to migrate in a running store: the root's row is not
// acme's, whatever its id looks like. Where the 0.18 upgrade places such threads is covered in
// packages/durable/test/store/upgrade/memory.test.ts (U-5) — not repeated here.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, withOrgStorage, ReservedThreadIdError, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { AgentMemory } from '../src/index.js';
import { messagesOnStore } from './store-rows.js';

const E = [1, 0, 0];
const embed = async () => E;

const engines: [string, () => Storage][] = [
  ['InMemoryStorage', () => new InMemoryStorage()],
  ['SqliteStorage', () => new SqliteStorage(':memory:') as unknown as Storage],
];

describe.each(engines)('a root thread row shaped like an organization\'s (%s)', (_n, make) => {
  async function world() {
    const s = make();
    await s.init?.();
    // The root's raw row, written through the root port: id `org:acme:support`, owner u1.
    await s.memory!.upsertThread({ id: 'org:acme:support', resourceId: 'u1', createdAt: 1, updatedAt: 1 });
    await s.memory!.appendMessages('org:acme:support', [{ threadId: 'org:acme:support', role: 'user', text: 'ROOT-SECRET-SUPPORT', message: { role: 'user', content: 'ROOT-SECRET-SUPPORT' }, embedding: E, ts: 1 }]);
    const acme = new AgentMemory({ storage: withOrgStorage(s, 'acme'), embed, recentN: 5 });
    const root = new AgentMemory({ storage: s, embed, recentN: 5 });
    return { s, acme, root };
  }

  it('acme\'s view does not read or list it, and acme\'s getThreadById(\'support\') is undefined (the "null" of the ruling)', async () => {
    const { s, acme } = await world();
    expect(await acme.getThreadById('support')).toBeUndefined();
    expect(JSON.stringify(await acme.getMessages('support'))).not.toContain('ROOT-SECRET');
    expect(await acme.listThreads({ resourceId: 'u1' })).toEqual([]);
    // The row is still the root's, at the id it was written under.
    expect(await s.memory!.getThread('org:acme:support')).toBeDefined();
    expect(JSON.stringify(await s.memory!.getMessages('org:acme:support'))).toContain('ROOT-SECRET-SUPPORT');
  });

  it('the root AgentMemory refuses that id (ReservedThreadIdError)', async () => {
    const { root } = await world();
    await expect(root.getMessages('org:acme:support')).rejects.toBeInstanceOf(ReservedThreadIdError);
    await expect(root.getThreadById('org:acme:support')).rejects.toBeInstanceOf(ReservedThreadIdError);
  });

  it('acme\'s own thread of the same name is a different thread, and neither shows the other\'s text', async () => {
    const { s, acme } = await world();
    await acme.createThread({ id: 'support', resourceId: 'u1' });
    await acme.append('support', [{ role: 'user', content: 'ACME-OWN' }]);
    expect((await acme.getMessages('support')).map((m: { content: string }) => m.content)).toEqual(['ACME-OWN']);
    expect(JSON.stringify(await messagesOnStore(s, 'org:acme:support'))).not.toContain('ACME-OWN');
  });
});

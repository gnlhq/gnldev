// An organization's deletion takes its own and its members' jobs — the records, their markers and locks.
//
// Owned jobs live in the ROOT work log under their owner's name (`~o~<org>:<user>:…`), outside the
// organization's partition, and what the queue keeps of them (markers, `qown`, lease locks) is in its own
// format. `purgeOrganization` used to reach none of it (c-erasure CE-1); now the plan deletes the owned
// records by the organization's prefix and hands the queue's eraser the organization
// (`jobEraser(storage).eraseOrganization`).
//
// Siblings: on Sqlite as in memory; another organization's (`acme2`, a prefix-sharing id) and the root's
// jobs stay; an eraser that cannot erase an organization is refused before anything is deleted.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, purgeOrganization, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, createWorker, jobEraser } from '../src/index.js';
import { everyRow, lineOf } from './fixtures/every-row.js';

/** Every row of every table of the store, as one line of text each. */
const everything = async (storage: Storage): Promise<string[]> => (await everyRow(storage.work)).map(lineOf);

const stores: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['sqlite', () => new SqliteStorage(':memory:') as unknown as Storage],
];

describe.each(stores)('purgeOrganization and the queue — %s', (_name, make) => {
  async function seed(storage: Storage) {
    for (const owner of [{ orgId: 'acme', resourceId: 'ayse' }, { orgId: 'acme' }, { orgId: 'acme2', resourceId: 'ayse' }, { resourceId: 'ayse' }]) {
      await enqueue(storage.work!, 't', { who: JSON.stringify(owner) }, owner);
    }
    await createWorker(storage, { t: async () => {} }).drain(); // markers and locks, as a worker leaves them
  }

  it("takes every job owned under acme, its members' too, and leaves acme2's and the root's", async () => {
    const storage = make();
    await seed(storage);
    const before = await everything(storage);
    expect(before.some((x) => x.includes('~o~acme:'))).toBe(true);
    expect(before.filter((x) => x.startsWith('gnl_jobs acme ')).length, 'acme has its two jobs (the member\'s and its own) as rows before').toBe(2);
    const report = await purgeOrganization(storage, 'acme', { erasers: [jobEraser(storage)] });
    const after = await everything(storage);
    expect(after.filter((x) => x.includes('~o~acme:'))).toEqual([]);
    expect(after.filter((x) => x.startsWith('gnl_jobs acme ')), 'no job row of acme is left').toEqual([]);
    expect(before.filter((x) => x.includes('~o~acme2:') || x.includes('~o~:ayse:')).filter((x) => !after.includes(x))).toEqual([]);
    // CHANGELOG: "Each eraser's `eraseOrganization` runs after the store has deleted the organization's runs, triggers, jobs and
    // events, so with a bundled store their `byEraser` counts are 0." The deletion is the rows' absence above.
    expect(report.byEraser.jobs ?? 0).toBe(0);
  });

  it('sibling: an eraser without eraseOrganization is refused, and nothing is deleted', async () => {
    const storage = make();
    await seed(storage);
    const before = await everything(storage);
    const personOnly = { name: 'tickets', erase: async () => 0 };
    await expect(purgeOrganization(storage, 'acme', { erasers: [jobEraser(storage), personOnly] })).rejects.toThrow(/'tickets' cannot erase an organization/);
    expect((await everything(storage)).sort()).toEqual(before.sort());
  });
});

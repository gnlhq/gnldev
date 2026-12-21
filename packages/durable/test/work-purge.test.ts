// FAZ-9 — WorkStore.deletePrefix and the organization erasure it completes.
//
// The gap this closes was documented, not hypothetical: `purgeOrganization` swept the Journal and
// left everything @gnldev/queue and @gnldev/events had written, because the WorkStore port had no
// delete at all. The legal brief listed that as a promise the framework could not keep.
//
// The same contract runs against all four adapters, because a purge that works in memory and misses
// rows on Postgres is worse than no purge — the operator has a green run and a live record.
import { describe, it, expect, afterAll } from 'vitest';
import { InMemoryStorage, purgeOrganization, withOrgStorage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { freshPostgresDatabase } from './real-backends.js';
import { seedModelStep, modelRecord } from './store-seed.js';
import type { Storage } from '../src/index.js';

const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers.splice(0)) await c().catch(() => {}); });

const backends: Array<[string, () => Promise<Storage> | Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['sqlite', () => new SqliteStorage(':memory:')],
];
// Postgres: a real database of its own (pg-mem is refused by name); only where GNL_PG_URL is set.
if (process.env.GNL_PG_URL) {
  const url = process.env.GNL_PG_URL;
  backends.push(['postgres', async () => {
    const p = new PostgresStorage({ connectionString: await freshPostgresDatabase(url) });
    await p.init();
    closers.push(() => p.close());
    return p;
  }]);
}

// `deletePrefix` and the key-value family (`put`/`get`) of the work store are gone (CHANGELOG K34, PL74a): an organization's
// work records are its own rows (`withOrgStorage(root, o).work`), so the boundary between 'acme' and 'acme2' is a column, not a
// string prefix, and `purgeOrganization` deletes the rows of the organization.
for (const [name, make] of backends) {
  describe(`purgeOrganization, the work store half — ${name}`, () => {
    it('erases the organization\'s log records and ready marks and respects the boundary (acme never takes acme2, or the root)', async () => {
      const root = await make();
      const acme = withOrgStorage(root, 'acme').work!;
      const acme2 = withOrgStorage(root, 'acme2').work!;
      await acme.append('events:order', { id: 1 }, 'e1');
      await acme.append('jobs:mail', { id: 2 }, 'j1');
      await acme2.append('events:order', { id: 3 }, 'e2');
      await root.work!.append('events:order', { id: 4 }, 'e3');
      expect(await acme.ackOnce('ack:1')).toBe(true);
      expect(await acme2.ackOnce('ack:9')).toBe(true);
      expect((await acme.list('events:order')).items, 'the records exist before the purge').toHaveLength(1);

      const { deleted } = await purgeOrganization(root, 'acme');
      expect(deleted).toBeGreaterThanOrEqual(2);

      expect((await acme.list('events:order')).items).toHaveLength(0);
      expect((await acme.list('jobs:mail')).items).toHaveLength(0);
      // The neighbour organization and the root are untouched.
      expect((await acme2.list('events:order')).items).toHaveLength(1);
      expect(await acme2.ackOnce('ack:9'), 'acme2\'s mark still stands').toBe(false);
      expect((await root.work!.list('events:order')).items).toHaveLength(1);
    });

    it('an erased namespace can be written again (delete, not tombstone)', async () => {
      const root = await make();
      const acme = withOrgStorage(root, 'acme').work!;
      await acme.append('events:x', { v: 1 }, 'a');
      // ackOnce is a CAS marker: after erasure the first ack must win again, or a re-created
      // organization would inherit the previous tenancy's "already handled" answers.
      expect(await acme.ackOnce('ack:1')).toBe(true);
      expect(await acme.ackOnce('ack:1'), 'the mark stands before the purge').toBe(false);
      await purgeOrganization(root, 'acme');
      await acme.append('events:x', { v: 2 }, 'a'); // same id, fresh log
      expect((await acme.list('events:x')).items).toHaveLength(1);
      expect(await acme.ackOnce('ack:1')).toBe(true);
    });
  });
}

describe('purgeOrganization — the work store half of an organization', () => {
  it("rejects an org id containing ':' — the same boundary rule for every store", async () => {
    const root = new InMemoryStorage();
    await expect(purgeOrganization(root, 'a:b')).rejects.toThrow(/must not contain/);
  });

  it('one call leaves nothing of the organization in its runs or its work store', async () => {
    const root = new InMemoryStorage();
    const acme = withOrgStorage(root, 'acme');
    await seedModelStep(acme.runs, 'r1', modelRecord(2));
    await acme.work!.append('jobs:mail', { to: 'a@b' }, 'j1');
    expect(await acme.runs.countRuns({ runIdPrefix: 'r' }), 'the run exists before the purge').toBe(1);
    expect((await acme.work!.list('jobs:mail')).items, 'the record exists before the purge').toHaveLength(1);

    await purgeOrganization(root, 'acme');

    expect(await acme.runs.countRuns({ runIdPrefix: 'r' })).toBe(0);
    expect((await acme.work!.list('jobs:mail')).items).toHaveLength(0);
  });
});

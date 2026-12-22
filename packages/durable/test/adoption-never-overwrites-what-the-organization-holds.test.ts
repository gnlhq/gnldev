// `adoptIntoOrg` moves the root's data into an organization. When the organization already held an
// entry under an adopted id, the stores disagreed (audit AR-2b):
//  - InMemory silently OVERWROTE it: an organization thread's owner record became the root's person
//    (`orgUser` → `rootUser`), and an organization's usage counter lost its own total;
//  - Sqlite and Postgres failed with a raw UNIQUE / 23505 error.
// The rule now, the same on every store (adoption.ts `onAdoptionCollision`):
//  - a record (journal record, run, thread and its rows, meta, a log record's id) REFUSES the adoption
//    before anything moves, with `AdoptionConflictError` naming the colliding ids — no store overwrites;
//  - a counter is SUMMED into the organization's, in the same transaction as the move;
//  - a content-addressed cache entry is the organization's already: the root's copy is dropped.
// Stores: InMemory, Sqlite; with GNL_PG_URL a real Postgres (pg-mem cannot hold the store), one fresh database per store.
// The organization's data is seeded through its own store view (`withOrgStorage`), the root's through the root, and read back
// through the store's reads; a collision names `<table>:<key>` (CHANGELOG).
import { describe, it, expect, afterAll } from 'vitest';
import {
  InMemoryStorage, toJournal, withOrgStorage, threadOwnerOf, AdoptionConflictError, ADOPTION_ERROR_CODES,
  type Storage,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { user } from '../src/run-identity.js';
import { registerOrganizationOnStore } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { freshPostgresDatabase } from './real-backends.js';
import { seedModelStep, modelRecord } from './store-seed.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['InMemory', async () => new InMemoryStorage()],
  ['Sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['Postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    ends.push(() => s.close());
    return s;
  }]);
}

/** A run on a thread, admitted the way production does (the store's admission claims the thread's owner). */
async function admitRun(j: any, runId: string, threadId: string, who: string): Promise<void> {
  const s = await scopeOf(j, 'adoption-never-overwrites');
  await s.store.admission.admit({ ...s.at, runId, caller: user(who), kind: 'agent', startedBy: 'direct', threadId } as never);
}

async function world(make: () => Promise<Storage>) {
  const s = await make();
  const root = toJournal(s.runs) as any;
  await registerOrganizationOnStore(root, 'acme');
  const orgStorage = withOrgStorage(s, 'acme');
  return { s, root, acme: toJournal(orgStorage.runs) as any, orgStorage };
}

/** The run ids a journal view lists. */
async function runIds(j: any): Promise<string[]> {
  const page = (await j.listRuns({ limit: 1000 })) as Array<{ runId: string }> | { items: Array<{ runId: string }> };
  return (Array.isArray(page) ? page : page.items).map((r) => r.runId).sort();
}

/** The refusal adoption gives, or the raw error / `'ok'` it gave instead. */
async function adopt(s: Storage, dryRun = false): Promise<AdoptionConflictError | string> {
  try {
    await s.adoptIntoOrg!('acme', { allowInFlight: true, dryRun });
    return 'ok';
  } catch (e) {
    if (e instanceof AdoptionConflictError) return e;
    return `raw: ${String((e as Error).message).slice(0, 80)}`;
  }
}

for (const [name, make] of STORES) {
  describe(`adoption never overwrites what the organization holds — ${name}`, () => {
    it('a thread both scopes own: refused by name, nothing moved, the organization\'s owner stays', async () => {
      const { s, root, acme } = await world(make);
      // The thread's owner row is born by a run's admission (the store's).
      await admitRun(root, 'rt', 'T', 'rootUser');
      await admitRun(acme, 'ot', 'T', 'orgUser');
      await seedModelStep(root, 'plain', modelRecord(2)); // movable data beside the collision
      for (const dryRun of [true, false]) {
        const r = await adopt(s, dryRun);
        expect(r, `dryRun=${dryRun}`).toBeInstanceOf(AdoptionConflictError);
        const e = r as AdoptionConflictError;
        expect(e.code).toBe(ADOPTION_ERROR_CODES.AdoptionConflictError);
        expect(e.detail.keys).toContain('threads:T');
        expect(e.detail.orgId).toBe('acme');
      }
      expect(await threadOwnerOf(acme, undefined, 'T')).toEqual({ exists: true, owner: 'orgUser' });
      expect(await threadOwnerOf(root, undefined, 'T')).toEqual({ exists: true, owner: 'rootUser' });
      expect((await runIds(root)), 'nothing moved').toContain('plain');
      expect(await runIds(acme)).not.toContain('plain');
    });

    it('a run id both scopes hold (different records): refused, naming the run', async () => {
      const { s, root, acme } = await world(make);
      await seedModelStep(root, 'R', modelRecord(2));
      await seedModelStep(acme, 'R', modelRecord(4));
      const r = await adopt(s);
      expect(r).toBeInstanceOf(AdoptionConflictError);
      expect((r as AdoptionConflictError).detail.keys).toEqual(['runs:R']);
      expect(await runIds(root), 'the root\'s run is still at the root').toContain('R');
      expect(await runIds(acme), 'the organization\'s run is still its own').toEqual(['R']);
    });

    it('a memory thread both scopes hold: refused', async () => {
      const { s, orgStorage } = await world(make);
      const t = { resourceId: 'u', createdAt: 1, updatedAt: 1 };
      await s.memory!.upsertThread({ id: 't1', ...t });
      await orgStorage.memory!.upsertThread({ id: 't1', ...t });
      const r = await adopt(s);
      expect(r).toBeInstanceOf(AdoptionConflictError);
      expect((r as AdoptionConflictError).detail.keys).toEqual(['threads:t1']);
    });

    it('the list is capped and counted', async () => {
      const { s, root, acme } = await world(make);
      for (let i = 0; i < 25; i++) {
        const id = `k${String(i).padStart(2, '0')}`;
        await seedModelStep(root, id, modelRecord(2));
        await seedModelStep(acme, id, modelRecord(2));
      }
      const r = await adopt(s);
      expect(r).toBeInstanceOf(AdoptionConflictError);
      expect((r as AdoptionConflictError).detail.count).toBe(25);
      expect((r as AdoptionConflictError).detail.keys).toHaveLength(20);
    });

    it('a usage counter both scopes hold is summed into the organization\'s', async () => {
      const { s, root, acme } = await world(make);
      await root.incrBy('__usage__:2026-10', { tokens: 5, runs: 1 });
      await acme.incrBy('__usage__:2026-10', { tokens: 7 });
      expect(await adopt(s)).toBe('ok');
      expect(await acme.getCounters('__usage__:2026-10')).toEqual({ tokens: 12, runs: 1 });
      expect(await root.getCounters('__usage__:2026-10')).toBeUndefined();
    });

    it('a cache entry both scopes hold stays the organization\'s; the root\'s copy goes', async () => {
      const { s, orgStorage } = await world(make);
      await s.cache!.set('h1', { v: 'root' });
      await orgStorage.cache!.set('h1', { v: 'org' });
      expect(await adopt(s)).toBe('ok');
      expect(await orgStorage.cache!.get('h1')).toEqual({ v: 'org' });
      expect(await s.cache!.get('h1')).toBeUndefined();
    });
  });
}

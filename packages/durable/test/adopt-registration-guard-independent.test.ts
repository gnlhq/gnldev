// The typo guard: `adoptIntoOrg` refuses an organization that was never registered.
//
// The organization id is a bare argument and `orgPrefix` validates only its SHAPE, so `'acmee'` is as
// valid as `'acme'`. Measured before the guard existed:
//
//   adoptIntoOrg('acmee')        -> every row under org:acmee:, and acme sees nothing
//   adoptIntoOrg('acme') after   -> 0 moved, alreadyScoped: 1
//
// One keystroke, and the tool cannot undo it: the second run finds the rows already prefixed and
// declines. The dry run does not help either — it prints `acmee` and reads as an ordinary success.
//
// WHY THIS FILE EXISTS SEPARATELY. Registering the organization is the real upgrade flow, so every
// other adoption fixture registers it — which makes the guard invisible: those suites pass whether the
// check is there or not. Measured: removing `assertOrgRegistered` from the in-memory adapter left the
// durable suite at 1284 passed, 0 failed. A guard nothing can see is a guard nobody will keep.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import type { Storage } from '../src/storage.js';
import { registerOrganizationOnStore, purgeOrganization, toJournal, withOrgStorage } from '../src/index.js';
import { freshPostgresDatabase } from './real-backends.js';
import { seedModelStep, modelRecord } from './store-seed.js';

// pg-mem cannot hold the store (CHANGELOG: "this Postgres pool is pg-mem, which cannot hold the store"): the Postgres cell is a real
// database on the server (GNL_PG_URL), a fresh one per case.
const PG_URL = process.env.GNL_PG_URL;

const ADAPTERS: Array<[string, () => Promise<Storage>]> = [
  ['InMemoryStorage', async () => new InMemoryStorage()],
  ['SqliteStorage', async () => new SqliteStorage(':memory:')],
  ...(PG_URL ? [['PostgresStorage (real)', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }) as Storage] as [string, () => Promise<Storage>]] : []),
];

/**
 * A store with one ordinary row, and `acme` in the state the case under test needs: `undefined` (never registered), `'registered'`
 * (the store's `organizations` row), `'deleted'` (registered, then purged: the purge clears the registration) or
 */
async function withRegistration(make: () => Promise<Storage>, state: 'registered' | 'deleted' | undefined) {
  const s = await make();
  await s.init?.();
  await seedModelStep(s.runs, 'r-1', modelRecord(2)); // a finished run at the root (a run still executing there blocks adoption)
  if (state === 'registered' || state === 'deleted') await registerOrganizationOnStore(toJournal(s.runs), 'acme');
  if (state === 'deleted') await purgeOrganization(s, 'acme');
  return s;
}

/** The run ids the store lists at the root, and in organization `org`'s own view. */
const idsOf = async (runs: unknown): Promise<string[]> => {
  const page = (await (runs as any).listRuns({ limit: 1000 })) as Array<{ runId: string }> | { items: Array<{ runId: string }> };
  return (Array.isArray(page) ? page : page.items).map((r) => r.runId);
};
const rootRuns = (s: Storage) => idsOf(s.runs);
const orgRuns = (s: Storage, org: string) => idsOf(withOrgStorage(s, org).runs);

describe('an unregistered organization is refused', () => {
  it.each(ADAPTERS)('%s refuses it', async (_name, make) => {
    const s = await withRegistration(make, undefined);
    await expect(s.adoptIntoOrg!('acme'),
      'a typo in the organization name would move every row somewhere nothing reads them, irreversibly')
      .rejects.toThrow(/found no organization/);
    await s.close?.();
  }, 60_000);

  // The refusal must happen BEFORE anything is written, or a half-migrated store is the result of the
  // very guard meant to prevent one.
  it.each(ADAPTERS)('%s moves nothing when it refuses', async (_name, make) => {
    const s = await withRegistration(make, undefined);
    await s.adoptIntoOrg!('acme').catch(() => undefined);

    expect(await orgRuns(s, 'acme'), 'rows were moved before the registration check ran').toEqual([]);
    expect(await rootRuns(s), 'the original row was disturbed').toContain('r-1');
    await s.close?.();
  }, 60_000);

  it.each(ADAPTERS)('%s refuses a dry run too, rather than reporting a plausible plan', async (_name, make) => {
    const s = await withRegistration(make, undefined);
    await expect(s.adoptIntoOrg!('acme', { dryRun: true }),
      'the dry run reported a plan for an unregistered organization — which is exactly how a typo reads '
      + 'as an ordinary success before it is run for real')
      .rejects.toThrow(/found no organization/);
    await s.close?.();
  }, 60_000);
});

describe('a registered organization is unaffected', () => {
  it.each(ADAPTERS)('%s adopts normally', async (_name, make) => {
    const s = await withRegistration(make, 'registered');
    const result = await s.adoptIntoOrg!('acme');

    expect(result.moved.runs, 'a registered organization was not adopted').toBeGreaterThan(0);
    expect(await orgRuns(s, 'acme'), 'the row did not move').toContain('r-1');
    expect(await rootRuns(s), 'the row was copied rather than moved').not.toContain('r-1');
    await s.close?.();
  }, 60_000);
});

describe('allowUnregistered is the explicit way out', () => {
  it.each(ADAPTERS)('%s adopts when the caller opts out', async (_name, make) => {
    const s = await withRegistration(make, undefined);
    const result = await s.adoptIntoOrg!('acme', { allowUnregistered: true });

    expect(result.moved.runs, 'the opt-out did not get through — a deployment with no registration path '
      + 'has no way to migrate at all').toBeGreaterThan(0);
    await s.close?.();
  }, 60_000);

  it.each(ADAPTERS)('%s still refuses without it, so the opt-out is what carries it', async (_name, make) => {
    const s = await withRegistration(make, undefined);
    await expect(s.adoptIntoOrg!('acme', { allowUnregistered: false })).rejects.toThrow(/found no organization/);
    await s.close?.();
  }, 60_000);
});

/**
 * The half you asked about: a DELETED organization must be refused as firmly as one that never existed.
 *
 * A deleted organization's registration is cleared by its purge (the store's `organizations` row), so the guard sees it as absent:
 *
 *   never registered / registered then purged  -> refused
 *   registered                                 -> adopted
 *
 * Adopting into a deleted organization would put every row under a prefix whose registration record
 * says the organization is gone — invisible to studio's list, and irreversible by the same argument as
 * the typo.
 */
describe('a deleted organization is refused like an absent one', () => {
  it.each(ADAPTERS)('%s refuses a deletion tombstone', async (_name, make) => {
    const s = await withRegistration(make, 'deleted');
    await expect(s.adoptIntoOrg!('acme'),
      'adoption into a DELETED organization was allowed — the rows land under a prefix studio no longer '
      + 'lists, which is the typo failure with a registration record attached')
      .rejects.toThrow(/is purged/);
    await s.close?.();
  }, 60_000);
});

/**
 * A configuration error outranks a data error. CHANGELOG: "Neither a connection string nor a usable pool (one with `query` and
 * `connect`) is refused at construction": a pool that cannot give a transaction never reaches the registration read — the
 * operator is told about the pool, at the first place it is wrong, not that an organization is missing.
 */
describe('a configuration error outranks a data error', () => {
  it('a pool without connect() is refused at construction, so no registration message can stand in its place', () => {
    expect(() => new PostgresStorage({ pool: { query: async () => ({ rows: [] }) } } as never),
      'the pool was accepted, so a mis-configured pool would be met later as "organization not registered"')
      .toThrow(/usable pool/);
  });
});

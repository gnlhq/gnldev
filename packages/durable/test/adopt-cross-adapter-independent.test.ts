// The same migration, on all four adapters, judged by what an operator would see afterwards.
//
// `adoptIntoOrg` is one store operation run by three very different engines — a Map, SQLite and
// Postgres. Three implementations of one contract is three chances for one to disagree, and
// the disagreement that matters is not "the SQL differs" but "the rows afterwards differ". So the
// property is stated once and run against every adapter: seed the same runs, adopt, compare what the root and the
// organization list afterwards. (pg-mem cannot hold the store: the Postgres cell is a real database, GNL_PG_URL.)
//
// In-memory is the reference precisely because it is the fast one — the contract has somewhere to be
// checked against that costs nothing to run.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import type { Storage } from '../src/storage.js';
import { registerOrganizationOnStore, toJournal, withOrgStorage } from '../src/index.js';
import { freshPostgresDatabase } from './real-backends.js';
import { seedModelStep, modelRecord } from './store-seed.js';

const PG_URL = process.env.GNL_PG_URL;

/** Every adapter that implements the contract, each on a throwaway engine. */
const ADAPTERS: Array<[string, () => Promise<Storage>]> = [
  ['InMemoryStorage', async () => new InMemoryStorage()],
  ['SqliteStorage', async () => new SqliteStorage(':memory:')],
  ...(PG_URL ? [['PostgresStorage (real)', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }) as Storage] as [string, () => Promise<Storage>]] : []),
];

/** What the store lists of the runs afterwards: the root's, and organization `org`'s. */
async function idsOf(runs: unknown): Promise<string[]> {
  const page = (await (runs as any).listRuns({ limit: 1000 })) as Array<{ runId: string }> | { items: Array<{ runId: string }> };
  return (Array.isArray(page) ? page : page.items).map((r) => r.runId).sort();
}

/** Two finished runs at the root, a run of another organization (`globex`), and the counter of `acme`'s usage. */
async function seed(s: Storage): Promise<void> {
  await s.init?.();
  await seedModelStep(s.runs, 'r-1', modelRecord(2));
  await seedModelStep(s.runs, 'r-2', modelRecord(2));
  await registerOrganizationOnStore(toJournal(s.runs), 'globex');
  await seedModelStep(withOrgStorage(s, 'globex').runs, 'r-g', modelRecord(2));
  // Registered first — `adoptIntoOrg` refuses an unregistered organization, because adopting into a
  // mistyped id is irreversible.
  await registerOrganizationOnStore(toJournal(s.runs), 'acme');
}

async function adoptOn(make: () => Promise<Storage>) {
  const s = await make();
  await seed(s);
  const result = await s.adoptIntoOrg!('acme');
  const out = { result, root: await idsOf(s.runs), acme: await idsOf(withOrgStorage(s, 'acme').runs), globex: await idsOf(withOrgStorage(s, 'globex').runs) };
  await s.close?.();
  return out;
}

describe('all adapters agree on what adoption does', () => {
  it.each(ADAPTERS)('%s produces the reference outcome', async (_name, make) => {
    const reference = await adoptOn(async () => new InMemoryStorage());
    const actual = await adoptOn(make);

    expect(reference.acme, 'the reference adopted nothing — the comparison is vacuous').toEqual(['r-1', 'r-2']);
    expect(actual.acme, 'this adapter adopted different runs than the in-memory reference').toEqual(reference.acme);
    expect(actual.globex, 'another organization\'s run was touched').toEqual(['r-g']);
    expect(actual.result.moved, 'this adapter reports a different count than the in-memory reference').toEqual(reference.result.moved);
  }, 60_000);

  it.each(ADAPTERS)('%s is idempotent and never nests', async (_name, make) => {
    const s = await make();
    await seed(s);
    const first = await s.adoptIntoOrg!('acme');
    const second = await s.adoptIntoOrg!('acme');
    const ids = await idsOf(s.runs);
    await s.close?.();

    const total = (r: { moved: Record<string, number> }) => Object.values(r.moved).reduce((a, b) => a + b, 0);
    expect(total(first), 'the first adoption moved nothing on this adapter').toBeGreaterThan(0);
    expect(total(second), 'a second run moved rows again — not idempotent on this adapter').toBe(0);
    expect(ids.filter((k) => /^org:[^:]+:org:/.test(k)), 'this adapter produced a nested prefix').toEqual([]);
  }, 60_000);

  it.each(ADAPTERS)('%s leaves an already-scoped row where it was', async (_name, make) => {
    const { globex, acme } = await adoptOn(make);
    expect(globex, 'another organization\'s row was adopted or moved').toEqual(['r-g']);
    expect(acme).not.toContain('r-g');
  }, 60_000);

  it.each(ADAPTERS)('%s refuses an invalid organization id', async (_name, make) => {
    const s = await make();
    await seed(s);
    await expect(s.adoptIntoOrg!(''), 'an empty organization id was accepted').rejects.toThrow();
    await expect(s.adoptIntoOrg!('a:b'), "an id containing ':' was accepted").rejects.toThrow();
    expect(await idsOf(s.runs), 'rows moved before the id was rejected').toContain('r-1');
    await s.close?.();
  }, 60_000);
});

/**
 * THE HONEST LIMITS, pinned rather than trusted. CHANGELOG: "Neither a connection string nor a usable pool (one with `query` and
 * `connect`) is refused at construction": a Postgres pool that cannot give a transaction never reaches an adoption — BEGIN/COMMIT
 * through a pool is not a transaction.
 */
describe('the limits the implementation documents', () => {
  it('Postgres refuses a pool that cannot give it a transaction, at construction', () => {
    const poolWithoutConnect = { query: async () => ({ rows: [] }) };
    expect(() => new PostgresStorage({ pool: poolWithoutConnect } as never),
      'a pool with no connect() was accepted — a partial failure would leave the store half-migrated')
      .toThrow(/usable pool/);
  });

  it('a store says which ports it touched rather than reporting a silent zero', async () => {
    // The store's report lists the families that moved rows (a run's rows count in `runs`), and nothing it did not touch.
    const s = new InMemoryStorage();
    await seedModelStep(s.runs, 'r-1', modelRecord(2));
    await registerOrganizationOnStore(toJournal(s.runs), 'acme');
    const { moved } = await s.adoptIntoOrg!('acme');
    expect(Object.keys(moved), 'the report does not name the stores it touched').toContain('runs');
    expect(moved.runs, 'it moved a run and reports no rows').toBeGreaterThan(0);
    expect(Object.keys(moved), 'it reports a family it did not touch').not.toContain('cache');
  }, 30_000);
});

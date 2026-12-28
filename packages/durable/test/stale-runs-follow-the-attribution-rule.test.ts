// Every store dates the same runs for retention: an outcome-only run, a run with only its birth, and a run with steps are all
// aged by the run's own record on the store and are all swept.
//
// A run canceled before it started has one record, its ending. The SQL stores list it (its ending creates its row) and date it;
// the in-memory store's stale-run scan once kept its own copy of the record → run rule, without the outcome, so that run was
// never stale there and retention never swept it. The rule has one owner on the store now (a run is a `runs` row, dated by the
// store's clock), and retention (`sweepRuns`) reads it. (`listStaleRuns` and the journal's lock keys are gone with the key-value
// port, CHANGELOG "its key methods are gone (K34), as are `listStaleRuns`": there is no key that is not a run.)
// Stores: InMemory, Sqlite; with GNL_PG_URL a real Postgres (pg-mem is refused), one fresh database per store.
import { it, expect } from 'vitest';
import { InMemoryStorage, sweepRuns } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { seedRun, seedModelStep } from './store-seed.js';
import { age } from './store/cancel/fixture.js';
import { freshPostgresDatabase } from './real-backends.js';

const STORES: Array<[string, () => any]> = [
  ['InMemory', () => new InMemoryStorage()],
  ['Sqlite', () => new SqliteStorage(':memory:')],
];
if (process.env.GNL_PG_URL) STORES.push(['Postgres (real)', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(process.env.GNL_PG_URL!) })]);

it.each(STORES)('%s: an outcome-only run, a run with only its birth and a run with steps are all dated and swept', async (_name, make) => {
  const storage = await make();
  const j = storage.runs;
  const s = await scopeOf(j, 'test');
  // An outcome-only run: admitted, then canceled before any step.
  await seedRun(j, 'never');
  await s.store.cancel.cancelRun({ ...s.at, runId: 'never' } as never);
  // A run with only its birth.
  await seedRun(j, 'early');
  // A run with a step.
  await seedModelStep(j, 'steps', { content: [], finishReason: 'stop' }, { end: 'open' });
  for (const runId of ['never', 'early', 'steps']) await age(s.store, s.at.orgId ?? '', runId, 60_000, ['last_activity_at', 'created_at', 'ended_at']);
  const listed = (await j.listRuns({ limit: 100 })).items.map((r: any) => r.runId).sort();
  expect(listed, 'the three runs existed').toEqual(['early', 'never', 'steps']);
  const res = await sweepRuns(j, { olderThanMs: 1_000, keepSuspended: false, keepUnfinished: false });
  expect(res.purged.sort()).toEqual(['early', 'never', 'steps']);
  expect((await j.listRuns({ limit: 100 })).items).toEqual([]);
});

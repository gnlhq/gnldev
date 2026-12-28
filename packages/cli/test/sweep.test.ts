// gnl sweep: the preview (previewSweepCore, dry-run, never writes) is the store's read of the real sweep's selection
// (sweepRunsCore), so on every store it lists exactly the runs the real sweep then deletes. `now` is given explicitly
// (a store ages its runs by its own clock, so fake timers cannot age them); the runs' ages are set on the store.
import { describe, it, expect, afterEach } from 'vitest';
import * as Durable from '../../durable/src/index.js';
import { InMemoryStorage, InMemoryJournal, toJournal, withOrg, registerOrganizationOnStore, previewSweepRuns, sweepRuns } from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { freshPostgresDatabase, mysqlStores, mongoStores } from '../../durable/test/real-backends.js';
import { countRows } from '../../durable/test/store/owners/fixture.js';
import { setRunState } from '../../durable/test/store/admission/fixture.js';
import { admitRun } from '../../durable/test/store/tool-calls/fixture.js';
import { age, child, setFlag } from '../../durable/test/store/cancel/fixture.js';
import { previewSweepCore, sweepRunsCore } from '../src/commands/sweep.js';
import { STORE_LEGS, writeRealRun, approvePay, shape } from './real-run.js';

const DAY = 86_400_000;
const ALL = ['ended_at', 'last_activity_at', 'created_at', 'admitted_at'] as const;
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });

interface Leg { name: string; make: () => Promise<{ config: any; journal: any }> }
const fromStorage = (mk: () => Promise<any> | any) => async () => { const s = await mk(); ends.push(async () => s.close?.()); const journal = toJournal(s.runs); return { config: { storage: s }, journal }; };
const LEGS: Leg[] = [
  { name: 'in-memory storage', make: fromStorage(() => new InMemoryStorage()) },
  { name: 'in-memory journal', make: async () => { const journal = new InMemoryJournal(); return { config: { journal }, journal }; } },
  { name: 'sqlite', make: fromStorage(() => new SqliteStorage(':memory:')) },
  ...(process.env.GNL_PG_URL ? [{ name: 'postgres', make: fromStorage(async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(process.env.GNL_PG_URL!) })) }] : []),
  ...mysqlStores().map(([name, mk]) => ({ name, make: fromStorage(mk) })),
  ...mongoStores().map(([name, mk]) => ({ name, make: fromStorage(mk) })),
];

const TABLES = ['runs', 'run_details', 'run_tombstones', 'run_changes', 'run_events', 'tool_calls', 'questions', 'run_holds'];
const rowCounts = async (journal: any, orgs = ['']) => {
  const s = (await scopeOf(journal, 'rows')).store;
  const out: Record<string, number> = {};
  for (const o of orgs) for (const t of TABLES) out[`${o}/${t}`] = await countRows(s, t, { org_id: o });
  return out;
};
const done = async (s: any, o: string, id: string, ageMs?: number) => { await setRunState(s, o, id, { outcome: 'completed' }); if (ageMs) await age(s, o, id, ageMs, ALL); };

/** Stale done, fresh done, a stale suspended, a stale delegated parent with a stale child, one with a fresh child, a held stale run, a ghost stale run. */
async function world(journal: any): Promise<void> {
  const s = (await scopeOf(journal, 'world')).store;
  await admitRun(s, '', 'old-1'); await done(s, '', 'old-1', 40 * DAY);
  await admitRun(s, '', 'fresh-1'); await done(s, '', 'fresh-1');
  await admitRun(s, '', 'old-suspended'); await setRunState(s, '', 'old-suspended', { suspendedCount: 1 }); await age(s, '', 'old-suspended', 40 * DAY, ALL);
  await admitRun(s, '', 'dp'); await child(s, '', 'dp.c', 'dp', 'dp'); await done(s, '', 'dp.c', 40 * DAY); await done(s, '', 'dp', 40 * DAY);
  await admitRun(s, '', 'dy'); await child(s, '', 'dy.c', 'dy', 'dy'); await done(s, '', 'dy.c'); await done(s, '', 'dy', 40 * DAY);
  await admitRun(s, '', 'held'); await done(s, '', 'held', 40 * DAY); await setFlag(s, '', 'held', 'held_by_owner', true);
  await admitRun(s, '', 'ghost'); await done(s, '', 'ghost', 40 * DAY); await setFlag(s, '', 'ghost', 'owner_recorded', false);
}

describe.each(LEGS)('gnl sweep — %s', (leg) => {
  for (const [label, opts] of [['keeps suspended (default)', { keepSuspended: true }], ['--include-suspended', { keepSuspended: false }]] as const) {
    it(`${label}: the preview lists exactly what the real sweep purges, twice the same, writing nothing; after the sweep it is empty`, async () => {
      const { config, journal } = await leg.make();
      await world(journal);
      const o = { olderThanMs: 30 * DAY, now: Date.now(), ...opts };
      const before = await rowCounts(journal);
      const p1 = await previewSweepCore(config, Durable, o);
      const p2 = await previewSweepCore(config, Durable, o);
      expect(p2).toEqual(p1);
      expect(await rowCounts(journal), 'dry-run never writes').toEqual(before);
      const real = await sweepRunsCore(config, Durable, o);
      expect(p1.wouldPurge.map((r) => r.runId), 'preview == the purged list, in the sweep\'s order').toEqual([...real.purged]);
      expect(p1.keptSuspended).toBe(real.keptSuspended);
      expect(p1.scanned).toBe(real.scanned);
      // The stale delegated child goes with its stale parent, the old run goes; the fresh, held and ghost runs stay, and a stale parent with its fresh child.
      expect(real.purged).toEqual(expect.arrayContaining(['old-1', 'dp', 'dp.c']));
      for (const kept of ['fresh-1', 'held', 'ghost', 'dy', 'dy.c']) expect(real.purged, kept).not.toContain(kept);
      expect(real.purged.includes('old-suspended')).toBe(!opts.keepSuspended);
      expect(p1.skippedGhosts).toEqual(['ghost']);
      expect((await previewSweepCore(config, Durable, o)).wouldPurge, 'after the sweep the preview is empty').toEqual([]);
    });
  }

  it('a root sweep and the root preview take every organization\'s runs (registered or not); an organization\'s view takes only its own', async () => {
    const { journal } = await leg.make();
    await registerOrganizationOnStore(journal, 'reg');
    const s = (await scopeOf(journal, 'world')).store;
    for (const [o, id] of [['', 'root-old'], ['reg', 'reg-old'], ['unreg', 'unreg-old']] as const) { await admitRun(s, o, id); await done(s, o, id, 40 * DAY); }
    const o = { olderThanMs: 30 * DAY, now: Date.now() };
    const own = await previewSweepRuns(withOrg(journal, 'reg') as never, o);
    expect(own.wouldPurge.map((r) => r.runId)).toEqual(['reg-old']);
    const root = await previewSweepRuns(journal, o);
    expect(root.wouldPurge.map((r) => r.runId).sort()).toEqual(['org:reg:reg-old', 'org:unreg:unreg-old', 'root-old']);
    const before = await rowCounts(journal, ['', 'reg', 'unreg']);
    expect(await previewSweepRuns(journal, o)).toEqual(root);
    expect(await rowCounts(journal, ['', 'reg', 'unreg'])).toEqual(before);
    const real = await sweepRuns(journal, o);
    expect(root.wouldPurge.map((r) => r.runId)).toEqual([...real.purged]);
    expect((await previewSweepRuns(journal, o)).wouldPurge).toEqual([]);
  });
});

// REAL runs (written by the engine on each store, then aged on the store): a run that ended after its question was
// answered, and a run still suspended on its question. The preview lists the aged ended run and writes nothing; the sweep
// removes it, with its calls; the suspended run stays by default.
describe.each(STORE_LEGS)('gnl sweep on real runs — $name', (leg) => {
  it('previews and removes the aged ended run (calls and all); keeps the suspended one unless asked', async () => {
    const { storage, close } = await leg.make(); ends.push(close);
    const config = { storage };
    const { journal } = await writeRealRun(storage, 'sw-ended');
    await approvePay(storage, 'sw-ended');
    await writeRealRun(storage, 'sw-asking');
    const ended = await journal.readRun('sw-ended');
    expect(ended.filter((e: any) => e.kind === 'tool').map((e: any) => [e.value.toolName, e.value.status]).sort(), 'the ended run: pay was approved and ran').toEqual([['look', 'succeeded'], ['pay', 'succeeded'], ['wipe', 'denied']]);
    const asking = shape(await journal.readRun('sw-asking'), 'sw-asking');

    const s = (await scopeOf(journal, 'sw')).store;
    for (const id of ['sw-ended', 'sw-asking']) await age(s, '', id, 40 * DAY, ALL);
    const o = { olderThanMs: 30 * DAY, now: Date.now(), keepSuspended: true };
    const before = await rowCounts(journal);
    const p = await previewSweepCore(config, Durable, o);
    expect(p.wouldPurge.map((r) => r.runId)).toEqual(['sw-ended']);
    expect(p.keptSuspended).toBe(1);
    expect(await rowCounts(journal), 'the preview writes nothing').toEqual(before);
    expect((await journal.readRun('sw-ended')).length, 'the preview left the run whole').toBe(ended.length);

    const real = await sweepRunsCore(config, Durable, o);
    expect(real.purged).toEqual(['sw-ended']);
    expect(real.keptSuspended).toBe(1);
    expect(await journal.readRun('sw-ended')).toEqual([]);
    expect(await Durable.isRealRun(journal, 'sw-ended')).toBe(false);
    expect(shape(await journal.readRun('sw-asking'), 'sw-asking'), 'the suspended run is whole').toEqual(asking);
    expect((await previewSweepCore(config, Durable, o)).wouldPurge).toEqual([]);

    const all = await sweepRunsCore(config, Durable, { ...o, keepSuspended: false });
    expect(all.purged).toEqual(['sw-asking']);
    expect(await journal.readRun('sw-asking')).toEqual([]);
  });
});

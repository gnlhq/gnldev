// K-7a, ruling X2, in the 0.18 store's terms: 0.18's plain-id tombstones (`<runId>:swept`) are carried by the upgrade's
// `legacy-tombstones` step (CHANGELOG: the per-birth marker and the `run-tombstones` step are gone; a database holding
// 0.18's tables is refused until `upgrade()`). A step asked for by name must RUN and convert whatever it finds (the store's
// own tombstone row per 0.18 key); afterwards those ids are refused with `RunSweptError`. The dry run lists the step as
// pending while the 0.18 tombstones are there.
//
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set.
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { newDueStore, seedRuns, attempt, tombstoneRows, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });

// A step needs the steps before it done first: they are named too.
const UP_TO_TOMBSTONES = ['legacy-rename', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones'];
const step = (report: any) => report.steps.find((x: any) => x.name === 'legacy-tombstones');
/** The root's `run_tombstones` rows read on a raw connection (no store is opened, so an unfinished upgrade does not refuse it). */
const rawTombstones = async (store: DueStore) => Number((await store.rows(`SELECT COUNT(*) AS n FROM gnl_run_tombstones WHERE org_id = ''`))[0]!.n);
describe.each(kindsAvailable())('the step asked for by name repairs plain-id tombstones — %s', (kind: Kind) => {
  async function legacyStoreWithPlainTombstones() {
    const store = await newDueStore(kind); stores.push(store);
    const swept = ['imp-swept-1', 'imp-swept-2', 'imp-swept-3'];
    await seedRuns(store, { live: ['imp-live-1'], swept }, { upgrade: false });
    // Precondition of every cell: the store is 0.18's and holds the plain-id tombstones.
    expect((await store.rows(`SELECT key FROM gnl_run_journal WHERE key LIKE '%:swept'`)).length, 'plain-id tombstones are in the store').toBe(swept.length);
    return { store, swept };
  }

  it('the dry run lists the step as pending while the 0.18 tombstones are there', async () => {
    const { store } = await legacyStoreWithPlainTombstones();
    const s = store.open();
    try { expect(step(await (s as any).upgrade({ dryRun: true })), 'the dry-run answer for legacy-tombstones').toMatchObject({ pending: true }); } finally { await store.release(); }
  });

  it('`upgrade({ only: [\'legacy-tombstones\'] })` runs, converts them, and afterwards those ids are refused with RunSweptError', { timeout: 120_000 }, async () => {
    const { store, swept } = await legacyStoreWithPlainTombstones();
    const s = store.open();
    let report: any;
    try { report = await (s as any).upgrade({ only: UP_TO_TOMBSTONES }); } finally { await store.release(); }
    expect(step(report), 'a step asked for by name always runs').toMatchObject({ ran: true });
    // The upgrade has not finished: the store is not served for work (unconverted 0.18 runs must not run twice).
    const early = await attempt(store, 'imp-early');
    expect([early.outcome, early.added], 'a birth before the upgrade has finished').toEqual(['StoreUpgradeRequiredError', 0]);
    // What the step converted, read raw (the store is not served yet); the rest of the upgrade must not change it.
    const converted = await rawTombstones(store);
    expect(converted, 'one store tombstone per 0.18 key, written by the step').toBe(swept.length);
    // The rest of the upgrade, as a real upgraded store has had: the repair is of a store whose upgrade otherwise finished.
    const rest = store.open();
    try { await (rest as any).upgrade(); } finally { await store.release(); }
    expect(await tombstoneRows(store), 'one store tombstone per 0.18 key').toBe(swept.length);
    for (const id of swept) {
      const a = await attempt(store, id);
      expect([a.outcome, a.added], `${id} after the repair`).toEqual(['RunSweptError', 0]);
    }
    expect(await attempt(store, 'imp-fresh'), 'a fresh id still runs').toMatchObject({ outcome: 'ran', added: 1 });
  });

  it('SIBLING: asking for the step by name on a store with nothing to convert runs and changes nothing', async () => {
    const store = await newDueStore(kind); stores.push(store);
    await seedRuns(store, { live: ['only-live'], swept: [] }, { upgrade: false });
    const s = store.open();
    try { expect(step(await (s as any).upgrade({ only: UP_TO_TOMBSTONES }))).toMatchObject({ ran: true }); } finally { await store.release(); }
    // The rest of the upgrade carries the live run; nothing was converted into a tombstone, and the run replays.
    const rest = store.open();
    try { await (rest as any).upgrade(); } finally { await store.release(); }
    expect(await tombstoneRows(store), 'no tombstone was made').toBe(0);
    expect(await attempt(store, 'only-live')).toMatchObject({ outcome: 'ran', added: 0 });
  });
});

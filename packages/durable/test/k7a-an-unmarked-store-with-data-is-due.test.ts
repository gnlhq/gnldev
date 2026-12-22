// K-7a, ruling X1: a store that already holds run data but carries no "current" marker is DUE, however its meta looks.
// The marker must not be inferred from "the meta table is new": a 0.18 store whose meta was emptied, or that was restored
// without its meta table (this version recreates the table on open), still holds 0.18 tombstones nothing reads yet.
//
//   a  meta table EMPTIED on a store holding runs and 0.18 tombstones;
//   b  meta table DROPPED (restored without it; this version recreates it on open);
// In both: a new process's every birth (a swept id, a live id, a fresh id) is refused with the `gnl upgrade`
// instruction, the side effect (one INSERT into a ledger table with no unique constraint) does not run, and after the
// REAL step the swept ids are refused as swept, live ids replay, a fresh id runs.
// SIBLINGS (green today): a truly empty store this version creates serves at once; three processes creating the schema
// of a brand-new database at the same moment all serve (no false refusal).
//
// PROPOSED SURFACE: none new. "Refused with the instruction" = an error whose message names `gnl upgrade`.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set. MySQL was not run (no container was started).
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { newDueStore, seedRuns, attempt, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { newPlace, freshBirth } from './k7a/store-fixtures.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });

describe.each(kindsAvailable())('an unmarked store with data is due — %s', (kind: Kind) => {
  // 0.18's marker row is gone (CHANGELOG: "A store of an earlier format is not served at all"): the store is due because it
// holds 0.18's tables, whatever its meta looks like. 0.18's own `gnl_meta` is emptied or dropped to prove the refusal does not read it.
  for (const [label, damage] of [['as 0.18 left it', ''], ['its 0.18 meta table emptied', 'DELETE FROM gnl_meta'], ['restored without its 0.18 meta table', 'DROP TABLE gnl_meta']] as const) {
    it(`a store holding runs and 0.18 tombstones, ${label}: every birth is refused with the \`gnl upgrade\` instruction and nothing runs; after the step it serves`, { timeout: 120_000 }, async () => {
      const store = await newDueStore(kind); stores.push(store);
      const swept = ['old-swept-1', 'old-swept-2', 'old-swept-3']; const live = ['old-live-1', 'old-live-2'];
      await seedRuns(store, { live, swept }, { upgrade: false });
      const rowsBefore = await store.ledger.count();
      if (damage) await store.sql(damage);
      expect((await store.rows('SELECT * FROM gnl_runs')).length, 'the 0.18 store holds its runs').toBeGreaterThan(0);
      for (const id of [swept[0]!, swept[1]!, live[0]!, 'fresh-id-1']) {
        const a = await attempt(store, id);
        expect(a.added, `${id}: side effects added on a store that holds data and no marker`).toBe(0);
        expect(a.message, `${id}: what the birth said`).toMatch(/gnl upgrade/);
      }
      expect(await store.ledger.count(), 'ledger rows after every refused birth').toBe(rowsBefore);
      if (damage === 'DROP TABLE gnl_meta') {
        // Without its 0.18 meta the database is no longer a complete 0.18 store: the step names what to do first and writes nothing.
        const t = store.open();
        try { await expect((t as any).upgrade(), 'the step on a store with no 0.18 meta').rejects.toThrow(/Upgrade to 0.18 first/); } finally { await store.release(); }
        expect(await store.ledger.count(), 'ledger rows after the refused step').toBe(rowsBefore);
        return;
      }
      // The real step, then served.
      const s = store.open();
      try { await (s as any).upgrade(); } finally { await store.release(); }
      expect((await attempt(store, swept[2]!)).outcome, 'a swept id after the step').toBe('RunSweptError');
      const replay = await attempt(store, live[1]!);
      expect([replay.outcome, replay.added], 'a live id after the step replays its record').toEqual(['ran', 0]);
      expect(await attempt(store, 'fresh-id-2'), 'a fresh id after the step runs once').toMatchObject({ outcome: 'ran', added: 1 });
    });
  }

  it('SIBLING: a truly empty store created by this version serves at once, with no upgrade run by anybody', async () => {
    const store = await newDueStore(kind); stores.push(store);
    expect(await attempt(store, 'first-ever')).toMatchObject({ outcome: 'ran', added: 1 });
    expect(await attempt(store, 'second')).toMatchObject({ outcome: 'ran', added: 1 });
  });

  it('SIBLING: three processes creating the schema of a brand-new database at the same moment all serve (no false refusal)', { timeout: 120_000 }, async () => {
    for (let round = 0; round < 3; round++) {
      const place = await newPlace(kind);
      try {
        const answers = await Promise.all([1, 2, 3].map((i) => freshBirth(place.kind, place.url, `race-${round}-${i}`)));
        expect(answers.map((a) => a.error), `round ${round}`).toEqual([null, null, null]);
      } finally { await place.drop(); }
    }
  });
});

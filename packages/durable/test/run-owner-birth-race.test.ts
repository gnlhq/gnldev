// Two processes start the same run id at once. The loser reads the owner before the winner has written
// it, and then — a moment later — sees the winner's rows. Read in that order, "no record, rows present"
// was the shape of a run from before owners were recorded, and the loser was told the run was staff's:
// RunOwnerMismatchError instead of RunBusyError. Measured on the public release CI and locally
// (2 races in 21 with two real OS processes on one SQLite journal): detail `owner: (staff)`,
// `requested: (unknown)`. The record is always written before a row, so once rows exist, a second
// read of the record finds the owner.
//
// PL135: the owner is the store's `runs` row now (B3), read by ONE statement, so the old two-read shape cannot
// arise: a read that lands before the winner's birth says `missing` (never a legacy staff owner), the one after
// it names the winner. RULED (kararlar-ek.md, B3 closing, difference (1)): an id with rows but no `runs` row is
// `missing`; 0.18 read it as staff's.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { runOwnerOf, claimRunOwner, user, UNKNOWN, type Caller } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { seedModelStep, modelRecord } from './store-seed.js';

/** A journal where the winner's birth lands right after the loser's first read of the owner (the store's own, so it keeps its port). */
async function racing(runId: string, winner: Caller): Promise<InMemoryJournal> {
  const j = new InMemoryJournal();
  const engine = engineOf((await scopeOf(j, 'test')).store) as unknown as { query: (sql: string, p?: readonly unknown[]) => Promise<unknown> };
  const send = engine.query.bind(engine);
  let first = true;
  engine.query = async (sql, p) => {
    const out = await send(sql, p);
    if (first && /SELECT r\.owner_kind/.test(sql)) {
      first = false;
      // the winner is born between the loser's two reads: owner record first, then a row
      await claimRunOwner(j as never, runId, winner, { agent: 'a' });
      await seedModelStep(j, runId, modelRecord(2), { caller: winner, end: 'none' });
    }
    return out;
  };
  return j;
}

describe('runOwnerOf during a birth race: rows that appear after a missing record are a new run, not a legacy one', () => {
  it('an unknown-born run read mid-birth is unknown\'s, not staff\'s', async () => {
    const j = await racing('race-1', UNKNOWN);
    expect(await runOwnerOf(j as never, 'race-1')).toEqual({ state: 'missing' }); // read before the birth: nobody's, never staff's
    expect(await runOwnerOf(j as never, 'race-1')).toMatchObject({ state: 'owned', owner: { kind: 'unknown' } });
  });

  it('a user-born run read mid-birth is that user\'s', async () => {
    const j = await racing('race-2', user('ayse', 'acme'));
    expect(await runOwnerOf(j as never, 'race-2')).toEqual({ state: 'missing' });
    expect(await runOwnerOf(j as never, 'race-2')).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' } });
  });

  it('rows that never had a `runs` row are no run: read as missing (ruled: presence = the runs row)', async () => {
    // The store's step rows hang on a `runs` row, so rows without one cannot be written any more; the nearest shape
    // is a run whose id merely starts with the asked id: its rows are not the asked id's.
    const j = new InMemoryJournal();
    await seedModelStep(j, 'legacy-1:other', modelRecord(2), { end: 'none' });
    expect(await runOwnerOf(j as never, 'legacy-1')).toEqual({ state: 'missing' });
  });
});

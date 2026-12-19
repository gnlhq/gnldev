// K-7a round R3 (k7a-kararlar.md "Round R3", R-C1, R-C2, R-C8, R-C9): `gnl upgrade` from 0.18.0 mirrors 0.18's own gate and
// deletes nothing.
//
// 0.18 refuses a run id X exactly when the key `X:swept` exists (registry.ts:2101 on main). The fixtures are written by the published
// 0.18.0 (generate/0.18.0-r3.mjs): `r3-world` — the third verification's 34 swept ids (family words inside ids, `x` + `x:cfg:1`,
// `a` + `a:b` + `a:b:c`, organizations `comp` / `net`), the engine's `wf:` / `net:` children, `a1` + `a1:m1`, `d1` three deep,
// organizations `cfg` / `lease`, live / finished / suspended neighbours born after the sweep, ids never born; `r3-half` — 0.18's own
// sweep SIGKILLed at the write after which `d1` is half-swept (no input, records left, no tombstone; the write is in the notes).
// What 0.18 answered for each id, asked with its own gate on a store loaded from the fixture, is in notes-r3-<backend>.json; the
// current code upgrades a store loaded from the same fixture and is asked the same ids.
//
// R-C8: an id 0.18 ran is run (the same answer, the same side effects); an id 0.18 refused is refused — RunSweptError when it has
// a tombstone, otherwise the error 0.18 gave. R-C9: a run 0.18 left half-swept and refuses stays refused.
// MEASURED on tip 73398499 (third verification): 23 of the 34 swept ids run again (+1) or get RunOwnerMismatchError.
import { describe, it, expect, beforeAll } from 'vitest';
import { R, kinds, notesOf, restore, open, dump, upgrade, rootOf, closeAll, mismatches, stop, d, type Kind, type Answer } from './support-r3.js';

describe.each(kinds(true))('K-7a R3: after `gnl upgrade` from 0.18.0, every id answers as 0.18 did — %s', (kind: Kind) => {
  const notes = notesOf(kind);
  const v018: Record<string, Answer> = notes.world.answers;
  const now: Record<string, Answer> = {};
  let before: Awaited<ReturnType<typeof dump>>; let after: Awaited<ReturnType<typeof dump>>; let again: Awaited<ReturnType<typeof dump>>;

  beforeAll(async () => {
    const s = await open(await restore(kind, 'r3-world'));
    before = await dump(s);
    await upgrade(s);
    after = await dump(s);
    await upgrade(s, true);
    again = await dump(s);
    const { call } = R.rig(d, stop);
    for (const [sc, id, p] of R.PROBES) now[R.tag(sc, id)] = await call(rootOf(s), sc, id, p);
    await closeAll();
  }, 600_000);

  it('precondition: 0.18 wrote the world and refused with RunSweptError every id whose `<id>:swept` key existed', () => {
    expect(notes.world.notBorn, 'ids 0.18 could not be born with').toEqual([]);
    expect(Object.keys(before.rows).filter((k) => k.endsWith(':swept')).sort(), 'the fixture holds the tombstones the notes name').toEqual(notes.world.sweptKeys);
    expect(Object.entries(v018).filter(([, a]) => a.exactKey && a.outcome !== 'RunSweptError').map(([t]) => t), "0.18's gate").toEqual([]);
    expect(notes.world.sweptKeys.length, 'the world has 0.18 tombstones').toBeGreaterThanOrEqual(34);
  });

  it('R-C1/R-C8: every id 0.18 refused with a tombstone is refused with RunSweptError, and its side effect does not run again', () => {
    expect(mismatches(v018, now, 'tombstone')).toEqual([]);
  });

  it('R-C8: every id 0.18 refused without a tombstone is refused with the error 0.18 gave, and runs nothing', () => {
    expect(mismatches(v018, now, 'other')).toEqual([]);
  });

  it('R-C8: every id 0.18 ran is run — the same answer, the same side effects', () => {
    expect(mismatches(v018, now, 'ran')).toEqual([]);
  });

  it('R-C2: the upgrade deletes nothing — every key 0.18 left is still there with the same value', () => {
    expect(Object.keys(before.rows).filter((k) => !(k in after.rows)), 'keys the upgrade deleted').toEqual([]);
    expect(Object.keys(before.rows).filter((k) => k in after.rows && after.rows[k] !== before.rows[k]), 'keys the upgrade changed').toEqual([]);
    expect(after.marker, 'the upgrade finished (marker written last)').toBeDefined();
  });

  it('R-C2: the step asked again by name changes nothing', () => {
    expect(again.rows).toEqual(after.rows);
  });
});

describe.each(kinds())('K-7a R-C9: a run 0.18 left half-swept stays refused after `gnl upgrade` — %s', (kind: Kind) => {
  const notes = notesOf(kind).half;
  const now: Record<string, Answer> = {};
  let before: Awaited<ReturnType<typeof dump>>;

  beforeAll(async () => {
    const s = await open(await restore(kind, 'r3-half'));
    before = await dump(s);
    await upgrade(s);
    const { call } = R.rig(d, stop);
    for (const [sc, id, p] of R.HALF_PROBES) now[R.tag(sc, id)] = await call(rootOf(s), sc, id, p);
    await closeAll();
  }, 300_000);

  it(`precondition: the fixture holds the half-swept run 0.18's sweep left when killed (at the write the notes name), and 0.18 refuses it`, () => {
    expect(notes.halfIds.length, `kill point ${notes.crashAt} of ${notes.writes}`).toBeGreaterThan(0);
    expect(R.halfSwept(Object.keys(before.rows), R.HALF), 'half-swept in the fixture').toEqual(notes.halfIds);
    for (const id of notes.halfIds) expect(notes.answers[R.tag('', id)].outcome, `0.18's answer for ${id}`).not.toMatch(/^(ran|asked)$/);
  });

  it('R-C9: every half-swept id is refused as 0.18 refused it, and its side effect does not run again; the other ids answer as on 0.18', () => {
    expect([...mismatches(notes.answers, now, 'tombstone'), ...mismatches(notes.answers, now, 'other'), ...mismatches(notes.answers, now, 'ran')]).toEqual([]);
  });
});

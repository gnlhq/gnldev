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
import { R, kinds, notesOf, restore, open, dump, upgrade, rootOf, closeAll, mismatches, stop, d, storeRows, storeOf, scopeOfKey, tombstoneMismatches, type Kind, type Answer } from './support-r3.js';

describe.each(kinds(true))('K-7a R3: after `gnl upgrade` from 0.18.0, every id answers as 0.18 did — %s', (kind: Kind) => {
  const notes = notesOf(kind);
  const v018: Record<string, Answer> = notes.world.answers;
  const now: Record<string, Answer> = {};
  let before: Awaited<ReturnType<typeof dump>>; let after: Awaited<ReturnType<typeof dump>>; let again: Awaited<ReturnType<typeof dump>>;
  let tombs: Array<Record<string, unknown>>; let tombsAgain: Array<Record<string, unknown>>; let runs: Array<Record<string, unknown>>; let runsAgain: Array<Record<string, unknown>>;
  let pendingAfter: string[];

  beforeAll(async () => {
    const s = await open(await restore(kind, 'r3-world'));
    before = await dump(s);
    await upgrade(s);
    after = await dump(s);
    tombs = await storeRows(storeOf(s), 'run_tombstones');
    runs = await storeRows(storeOf(s), 'runs');
    pendingAfter = (await s.upgrade({ dryRun: true })).steps.filter((x: any) => x.pending).map((x: any) => x.name);
    await upgrade(s, true);
    again = await dump(s);
    tombsAgain = await storeRows(storeOf(s), 'run_tombstones');
    runsAgain = await storeRows(storeOf(s), 'runs');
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

  // CHANGELOG: "A run id that is a colon-prefix of another run's id is a different run, not its family. In 0.18 a run was the
  // records under its id as a key prefix ... A run is now its own row, keyed by its exact id": an id 0.18 refused only because a
  // neighbour's record fell under `<id>:` (never born itself, no tombstone) is a run of its own now — it runs, once.
  const collided = (t: string): boolean => {
    const [sc, id] = [t.slice(0, t.indexOf('/')), t.slice(t.indexOf('/') + 1)];
    const prefix = `${sc ? `org:${sc}:` : ''}${id}:`;
    return !Object.keys(before.rows).some((k) => k === `${prefix}input`) && Object.keys(before.rows).some((k) => k.startsWith(prefix));
  };

  it('R-C8: every id 0.18 refused without a tombstone is refused with the error 0.18 gave, and runs nothing', () => {
    const own = Object.fromEntries(Object.entries(v018).filter(([t]) => !collided(t)));
    expect(mismatches(own, now, 'other')).toEqual([]);
  });

  it('R-C8: an id 0.18 refused only for a colon-prefix neighbour (never born, no tombstone) is its own run now: it runs once', () => {
    const neighbourOnly = Object.entries(v018).filter(([t, a]) => !a.exactKey && !/^(ran|asked)$/.test(a.outcome) && collided(t));
    expect(neighbourOnly.length, 'the world has such ids').toBeGreaterThan(0);
    expect(neighbourOnly.map(([t, a]) => `${t}: 0.18 ${a.outcome}`).filter((x) => !/RunOwnerMismatchError/.test(x)), "0.18's answer was the prefix collision").toEqual([]);
    expect(neighbourOnly.map(([t]) => `${t}: ${now[t]!.outcome}+${now[t]!.effects}`)).toEqual(neighbourOnly.map(([t]) => `${t}: ran+1`));
  });

  it('R-C8: every id 0.18 ran is run — the same answer, the same side effects', () => {
    expect(mismatches(v018, now, 'ran')).toEqual([]);
  });

  // CHANGELOG: "`gnl upgrade` is one-way: it removes the 0.18 journal rows it moved ... A row the upgrade does not move ... stays
  // where it was." So "deletes nothing" is now: every key 0.18 left is either still there with its value, or held by the
  // store's rows — a `<id>:swept` key by its tombstone row, a run's record by that run's row.
  it('R-C2: the upgrade loses nothing — every key 0.18 left is unchanged, or carried into the store\'s rows', () => {
    expect(Object.keys(before.rows).filter((k) => k in after.rows && after.rows[k] !== before.rows[k]), 'keys the upgrade changed').toEqual([]);
    const gone = Object.keys(before.rows).filter((k) => !(k in after.rows));
    expect(gone.length, 'the upgrade moved 0.18 rows').toBeGreaterThan(0);
    const swept = Object.fromEntries(gone.filter((k) => k.endsWith(':swept')).map((k) => [k, before.rows[k]!]));
    expect(Object.keys(swept).sort(), 'every 0.18 tombstone was moved').toEqual(notes.world.sweptKeys);
    expect(tombstoneMismatches(swept, tombs), 'a 0.18 tombstone without its store row').toEqual([]);
    expect(tombs.length, 'one tombstone row per 0.18 tombstone').toBe(Object.keys(swept).length);
    const runIds = runs.map((r) => `${r.org_id ? `org:${String(r.org_id)}:` : ''}${String(r.run_id)}:`);
    expect(runIds.length, 'the runs 0.18 left are rows').toBeGreaterThan(0);
    // A run's own record `<id>:…`, or its metrics marks `__metrics__(run|done|scores):<id>` (step `legacy-metrics`: onto the run's row).
    const runKey = (k: string): string => { const [o, rest] = scopeOfKey(k); const m = /^__metrics__(?:run|done|scores):(.*)$/s.exec(rest); return m ? `${o ? `org:${o}:` : ''}${m[1]}:` : k; };
    const unheld = gone.filter((k) => !k.endsWith(':swept')).filter((k) => !runIds.some((p) => runKey(k).startsWith(p)));
    expect(unheld, 'a moved 0.18 record no run row holds').toEqual([]);
    expect(pendingAfter, 'the upgrade finished: nothing is pending').toEqual([]);
  });

  it('R-C2: the step asked again by name changes nothing', () => {
    expect(again.rows).toEqual(after.rows);
    expect(tombsAgain).toEqual(tombs);
    expect(runsAgain).toEqual(runs);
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

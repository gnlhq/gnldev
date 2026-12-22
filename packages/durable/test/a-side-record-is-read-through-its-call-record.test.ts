// AC2(a) and AC10 (K-1 round 8; X4 stated in full): EVERY side record that names a call whose record exists is read
// through that record, whatever the side record's own form; only a `succeeded` record lets anything say "already
// succeeded"; a record in any other state is NOT "unknown" ("unknown" is only an ABSENT record).
//
// Each world starts from the 0.18 engine's own torn window, as a REAL 0.18 database (call-record-truth/world-018.ts): the
// published 0.18.0 engine ran A's call (its body landed the effect; its conversation marker and cross-channel id were
// written in their completed form and name A's call), then A's run is as a process killed after those side records leaves
// it — its end and the call's `succeeded` record never written (ruling Y10/AA2). Today's engine writes a call's side rows and
// its success in one transaction, so this window exists only in a 0.18 database; today's `upgrade()` then carries it, and
// D (the same work from another run) meets it. Then:
//
//   open            nothing more: the call is open (listed). D (the same work from another run) is met exactly as in
//                   the in-flight control (A died inside its body, no side record completed). This is the reader's
//                   'open' branch; for the cross-channel id it is the cell mutation M2 (xid.ts xidAsItsCallSays lets a
//                   completed id over an open call speak) must turn red; for the marker, M1's.
//   failed, ended   A's record is set to a plain failure (`failed`, `didNotRun`: it did not run) and A's run is
//                   canceled: the call will never run again, the side records are stale (Y1, AC2: "a run that has
//                   ended … with the call not succeeded … makes its side records stale"). D runs as after a call that
//                   did not run (as D alone in a fresh store), and is not told "already succeeded". This is the
//                   reader's branch that reads a `failed` record (call-standing.ts standingOfCall) — mutation M15
//                   (a `failed` record read as 'unknown') must turn it red.
//   suspended       A's record is set to an approval question (`suspended`, kind approval) — a state the reader
//   denied          does not name as succeeded; likewise a `denied` record. D must not be told "already succeeded"
//                   (AC2: "a `suspended` or other non-succeeded record never lets a side record speak as completed").
//                   What D meets otherwise is not ruled here and not asserted.
//
// How the hand-written states are reached (ruling Z2: a built but reachable state, said in a comment): the side
// records are 0.18's own; only A's call record is rewritten, through 0.18's journal. A completed side record over a call that
// ended without succeeding is what a settler leaves when it loses a race (X4: "a settler that loses the race also
// removes what it wrote, best effort" — the loser killed before that cleanup) and the winner's answer is followed by a
// plain failure of the next attempt and the run's end. The `suspended`/`denied` cells are the shapes E1 produced on
// aa09d608 (a question written over the call); they pin the reading rule for any non-succeeded state.
//
// Layers: 'thread' (D in A's conversation) and 'xid' (D in another conversation). Actions: suspend, skip.
// Real Postgres, D in a process of its own. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, callRecordOf, sideRecords, formOf, listing, inDoubtOf, cancel,
  normalise, textOf, pool, SAYS_COMPLETED, type Db,
} from './call-record-truth/harness.js';
import { torn018World } from './call-record-truth/world-018.js';

afterAll(cleanupAll);

type Layer = 'thread' | 'xid';
type Action = 'suspend' | 'skip';
type State = 'open' | 'failed-ended' | 'suspended' | 'denied';
const threadOfD = (layer: Layer) => (layer === 'xid' ? 'th-t8-other' : 'th-t8');
const T = { timeout: 300_000 };

/** The status A's call record reads with in each world (a hand-written state over 0.18's record; `open` is 0.18's running claim). */
const RECORD_STATUS: Record<State, string> = { open: 'running', 'failed-ended': 'failed', suspended: 'suspended', denied: 'denied' };

interface Seen { setup: string[]; d: any; effectsBefore: number; effectsAfterD: number; recStatus?: string; sideForms: string[] }
async function stateWorld(layer: Layer, action: Action, state: State): Promise<Seen> {
  const tag = `srt-${layer.slice(0, 2)}-${action.slice(0, 2)}-${state.slice(0, 4)}`;
  const db: Db = freshDb(tag);
  const A = `${tag}-a`, D = `${tag}-d`;
  const setup: string[] = [];
  try { await torn018World(db, { runId: A, action, state }); } catch (e) { setup.push(`the 0.18 world is not carried by upgrade(): ${String((e as Error)?.message ?? e).slice(0, 300)}`); }
  const found = await callRecordOf(db, A);
  if (found?.rec?.status !== RECORD_STATUS[state]) setup.push(`A's record is not ${RECORD_STATUS[state]} after the 0.18 world is upgraded: ${textOf(found?.rec)}`);
  const sides = await sideRecords(db);
  const mine = sides.filter((s) => textOf(s.value).includes(A));
  if (mine.length < 2 || mine.some((s) => formOf(s.value) !== 'completed')) setup.push(`the upgraded side records are not both completed over A's call: ${textOf(sides)}`);
  if (state === 'failed-ended') { const c = await cancel(db, A); if (c !== 'canceled') setup.push(`cancel: ${c}`); }
  if (state === 'open' && !inDoubtOf(await listing(db), A)) setup.push('the open call is not listed');
  const effectsBefore = await effects(db);
  const d = await turn(db, { runId: D, action, threadId: threadOfD(layer), start: true, body: 'ok' });
  const after = await callRecordOf(db, A);
  return { setup, d: normalise(d.result ?? { noResult: d.stderr.slice(-300) }, [A, D]), effectsBefore, effectsAfterD: await effects(db), recStatus: after?.rec?.status, sideForms: (await sideRecords(db)).filter((s) => textOf(s.value).includes(A)).map((s) => `${s.key.replace(/[0-9a-f]{16}/, 'H')}=${formOf(s.value)}`) };
}
/** In-flight control: A dies inside its body (nothing completed), D. */
async function inFlightControl(layer: Layer, action: Action): Promise<{ d: any; effectsAfterD: number }> {
  const tag = `srt-${layer.slice(0, 2)}-${action.slice(0, 2)}-ifc`;
  const db = freshDb(tag); const A = `${tag}-a`, D = `${tag}-d`;
  const died = await turn(db, { runId: A, action, start: true, body: 'crash' });
  if (died.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die inside its body: ${died.stderr.slice(-300)}`);
  const d = await turn(db, { runId: D, action, threadId: threadOfD(layer), start: true, body: 'ok' });
  return { d: normalise(d.result, [A, D]), effectsAfterD: await effects(db) };
}
/** "A call that did not run": D alone in a fresh store. */
async function aloneControl(layer: Layer, action: Action): Promise<{ d: any; effectsAfterD: number }> {
  const tag = `srt-${layer.slice(0, 2)}-${action.slice(0, 2)}-alone`;
  const db = freshDb(tag); const A = `${tag}-a`, D = `${tag}-d`;
  const d = await turn(db, { runId: D, action, threadId: threadOfD(layer), start: true, body: 'ok' });
  return { d: normalise(d.result, [A, D]), effectsAfterD: await effects(db) };
}

describe.skipIf(!PG)('AC2(a)/AC10 · a side record is read through its call record; only a succeeded record lets it say "already succeeded"', () => {
  for (const layer of ['thread', 'xid'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      describe(`layer '${layer}', action '${action}'`, () => {
        const seen = new Map<State, Seen>();
        let ifc: { d: any; effectsAfterD: number }; let alone: { d: any; effectsAfterD: number };
        it('setup: the worlds and the controls', T, async () => {
          const states: State[] = ['open', 'failed-ended', 'suspended', 'denied'];
          const [ws, c1, c2] = await Promise.all([pool(states, 2, (s) => stateWorld(layer, action, s)), inFlightControl(layer, action), aloneControl(layer, action)]);
          states.forEach((s, i) => seen.set(s, ws[i]!));
          ifc = c1; alone = c2;
          for (const [s, w] of seen) console.log(`[t8-srt] ${layer}/${action} ${s} setup=${textOf(w.setup)} D=${textOf(w.d).slice(0, 360)} effects ${w.effectsBefore}->${w.effectsAfterD} rec=${w.recStatus} sides=${w.sideForms.join(' ')}`);
          console.log(`[t8-srt] ${layer}/${action} IN-FLIGHT CONTROL D=${textOf(ifc.d).slice(0, 360)} effects=${ifc.effectsAfterD}`);
          console.log(`[t8-srt] ${layer}/${action} ALONE CONTROL D=${textOf(alone.d).slice(0, 200)} effects=${alone.effectsAfterD}`);
        });
        it('open (the engine killed before its success): D is met exactly as in the in-flight control (guards M1 / M2)', () => {
          const w = seen.get('open')!;
          expect(w.setup, 'setup').toEqual([]);
          expect(w.effectsAfterD, `D ran its body over an open call whose effect landed: ${textOf(w.d)}`).toBe(1);
          expect(textOf(w.d), 'X4: a completed side record over an open call does not say "already succeeded"').not.toMatch(SAYS_COMPLETED);
          expect(w.d, `X4: met as before the answer.\n  in-flight control: ${textOf(ifc.d)}\n  got:               ${textOf(w.d)}`).toEqual(ifc.d);
        });
        it('failed and its run ended: the side records are stale; D runs as after a call that did not run (guards M15)', () => {
          const w = seen.get('failed-ended')!;
          expect(w.setup, 'setup').toEqual([]);
          expect(textOf(w.d), `AC2: a failed record never lets a side record say "already succeeded": ${textOf(w.d)}`).not.toMatch(SAYS_COMPLETED);
          expect(w.effectsAfterD, `Y1/AC2: the call will never run again, so D runs its body once: ${textOf(w.d)}`).toBe(w.effectsBefore + 1);
          expect(w.d, `D is met as D alone in a fresh store.\n  alone: ${textOf(alone.d)}\n  got:   ${textOf(w.d)}`).toEqual(alone.d);
        });
        for (const s of ['suspended', 'denied'] as const) {
          it(`${s}: the call record is not succeeded, so D is never told "already succeeded"`, () => {
            const w = seen.get(s)!;
            expect(w.setup, 'setup').toEqual([]);
            expect(textOf(w.d), `AC2: a '${s}' record let a completed side record speak as completed: ${textOf(w.d)}`).not.toMatch(SAYS_COMPLETED);
          });
        }
      });
    }
  }
});

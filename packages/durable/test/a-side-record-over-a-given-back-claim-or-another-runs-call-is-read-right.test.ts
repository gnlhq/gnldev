// AG7 (K-1 round 10; verifier finding G6): two reading rules no test held.
//
//   M3 — a claim given back before its body (Attempt.giveBack: the record `{ status: 'released', notStarted: true }`)
//        read through its side record: nothing ran and the call is free (call-standing.ts: 'not-run'), so a completed
//        side record that names it is stale; D (the same work from another run) runs as after a call that did not run —
//        exactly as D alone in a fresh store. Read as an open attempt instead, D would be asked / refused with nothing
//        listed to answer (R20's spirit).
//   M5 — "a call is never a duplicate of itself" (AC1) recognises the call by its RUN and its id: a completed marker
//        naming (run A, the id D's call will mint) is NOT D's own index entry. The store holds no call row under that
//        name (A's real call is under its own id), so the record is ABSENT and only an absent record is unknown
//        (call-standing.ts: "the side record speaks as before", as in 0.18): the completed marker speaks. D is met as after
//        a normal success of A — told the work completed, its body does not run — not as the duplicate of an open call.
//
// Both worlds start from the 0.18 engine's torn window, as a REAL 0.18 database (call-record-truth/world-018.ts): the
// published 0.18.0 engine ran A's call, its side records are written completed and name A's call, and the call's
// `succeeded` record and the run's end are not (a process killed after its side records, Y10). Today's engine writes a call's
// side rows and its success in one transaction, so the window exists only in a 0.18 database; today's `upgrade()` carries
// it, then D meets it. By hand over 0.18's own record (a built state, ruling Z2):
//   M3: A's call record is set to a claim given back before its body (the shape Attempt.giveBack leaves);
//   M5: the conversation marker's `firstToolCallId` is set to the id the engine will mint for D's call (run and call
//       key still A's): two runs' calls with one id — what a reused or colliding provider id leaves (G2's family).
// The M5 control is a normal success of A on today's engine (its marker completed, its call row `succeeded`).
// Layer: the conversation marker (D in A's conversation); actions suspend and skip. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, callRecordOf, sideRecords, formOf, normalise, textOf, pool, SAYS_COMPLETED, type Db,
} from './call-record-truth/harness.js';
import { torn018World } from './call-record-truth/world-018.js';
import { mintCallId } from '../src/index.js';

afterAll(cleanupAll);
/** Every `twinCalls` entry anywhere in a result (a question's twin list). */
function twinEntries(v: unknown, out: any[] = []): any[] {
  if (Array.isArray(v)) v.forEach((x) => twinEntries(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'twinCalls' && Array.isArray(x)) out.push(...x); twinEntries(x, out); }
  return out;
}
/** The same result with `key` taken off each `twinCalls` entry (an entry carries a key only when it names a record of its own work). */
function withoutTwinKeys(v: any): any {
  if (Array.isArray(v)) return v.map(withoutTwinKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'twinCalls' && Array.isArray(x)
      ? x.map((e: any) => { const { key: _key, ...rest } = withoutTwinKeys(e); return rest; })
      : withoutTwinKeys(x)]));
  }
  return v;
}
type Action = 'suspend' | 'skip';
type Case = 'given-back' | 'other-runs-call' | 'in-flight-control' | 'success-control' | 'alone';

interface Seen { setup: string[]; d: any; effectsBefore: number; effectsAfterD: number }
async function world(action: Action, c: Case): Promise<Seen> {
  const tag = `ag7-${action.slice(0, 2)}-${c.slice(0, 6)}`;
  const db: Db = freshDb(tag); const A = `${tag}-a`, D = `${tag}-d`; const setup: string[] = [];
  if (c === 'in-flight-control') {
    const a = await turn(db, { runId: A, action, start: true, body: 'crash' });
    if (a.signal !== 'SIGKILL') setup.push('A did not die in its body');
  } else if (c === 'success-control') {
    const a = await turn(db, { runId: A, action, start: true, body: 'ok' });
    if (!a.result?.ok) setup.push(`A's normal run did not succeed: ${textOf(a.result)} ${a.stderr.slice(-300)}`);
  } else if (c !== 'alone') {
    // A world today's upgrade cannot carry is said in `setup` (its own cell fails, the other worlds still run), never stepped around.
    try { await torn018World(db, { runId: A, action, state: c, otherRunsCallId: mintCallId(`call-${D}`, D, 0, 0) }); } catch (e) { setup.push(`the 0.18 world is not carried by upgrade(): ${String((e as Error)?.message ?? e).slice(0, 300)}`); }
    const found = await callRecordOf(db, A);
    if (c === 'other-runs-call' && found?.rec?.status !== 'running') setup.push(`A's record is not running after the 0.18 world is upgraded: ${textOf(found?.rec)}`);
    const marker = (await sideRecords(db)).find((s) => s.key.startsWith('dup ') && formOf(s.value) === 'completed');
    if (!marker) setup.push('no completed conversation marker');
    if (c === 'other-runs-call' && marker && marker.value?.rest?.firstToolCallId !== mintCallId(`call-${D}`, D, 0, 0)) setup.push(`the marker does not name D's id: ${textOf(marker.value)}`);
  }
  const effectsBefore = await effects(db);
  const d = await turn(db, { runId: D, action, start: true, body: 'ok' });
  return { setup, d: normalise(d.result ?? { noResult: d.stderr.slice(-300) }, [A, D]), effectsBefore, effectsAfterD: await effects(db) };
}

describe.skipIf(!PG)('AG7 · a side record over a claim given back, or over another run\'s call with the same id, is read right', () => {
  for (const action of ['suspend', 'skip'] as const) {
    describe(`action '${action}'`, () => {
      const seen = new Map<Case, Seen>();
      it('setup: the worlds and the controls', { timeout: 300_000 }, async () => {
        const cases: Case[] = ['given-back', 'other-runs-call', 'in-flight-control', 'success-control', 'alone'];
        const res = await pool(cases, 2, (c) => world(action, c));
        cases.forEach((c, i) => seen.set(c, res[i]!));
        for (const [c, s] of seen) console.log(`[t10-ag7] ${action}/${c} setup=${textOf(s.setup)} effects ${s.effectsBefore}->${s.effectsAfterD} D=${textOf(s.d).slice(0, 300)}`);
      });
      it('M3: over a claim given back before its body, D runs as after a call that did not run', () => {
        const w = seen.get('given-back')!; const ctl = seen.get('alone')!;
        expect(w.setup, 'setup').toEqual([]);
        expect(textOf(w.d), `nothing ran: D is not told it completed: ${textOf(w.d)}`).not.toMatch(SAYS_COMPLETED);
        expect(w.effectsAfterD, `the call is free: D runs its body once: ${textOf(w.d)}`).toBe(w.effectsBefore + 1);
        expect(w.d, `met as D alone.\n  alone: ${textOf(ctl.d)}\n  got:   ${textOf(w.d)}`).toEqual(ctl.d);
      });
      it('M5: a completed marker naming (run A, the id D\'s call mints), with no call row of that name, speaks: D is met as after a normal success of A', () => {
        const w = seen.get('other-runs-call')!; const ctl = seen.get('success-control')!;
        expect(w.setup, 'setup').toEqual([]);
        expect(ctl.setup, 'setup (control)').toEqual([]);
        expect(textOf(ctl.d), `control: after a normal success D is told the work completed: ${textOf(ctl.d)}`).toMatch(SAYS_COMPLETED);
        expect(w.effectsAfterD, `AC1 is per run and call: D took the marker's call for its own and ran its body: ${textOf(w.d)}`).toBe(w.effectsBefore);
        // A twin carries a `key` only when it names a record of THIS call's own work: the control's twin names A's own record,
        // the world's twin has no record under that name, so it carries no key. Everything else is as after a normal success.
        const ctlTwins = twinEntries(ctl.d); const wTwins = twinEntries(w.d);
        if (action === 'suspend') expect(ctlTwins.length, `control: the duplicate question names its twin: ${textOf(ctl.d)}`).toBeGreaterThan(0);
        for (const t of ctlTwins) expect(typeof t.key === 'string' && t.key.length > 0, `control: the twin names A's own record (a key): ${textOf(t)}`).toBe(true);
        expect(wTwins.length, `the same twins are named: ${textOf(w.d)}`).toBe(ctlTwins.length);
        for (const t of wTwins) expect(t.key, `the twin names no record of this call's own work: no key: ${textOf(t)}`).toBeUndefined();
        expect(w.d, `met as after a normal success, but for the twin's key.\n  success control: ${textOf(ctl.d)}\n  got:             ${textOf(w.d)}`).toEqual(withoutTwinKeys(ctl.d));
      });
    });
  }
});

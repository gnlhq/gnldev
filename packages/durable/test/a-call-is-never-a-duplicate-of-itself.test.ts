// AC1, AC2(a), AC3 (K-1 round 8; verifier finding E1, E10): A CALL IS NEVER A DUPLICATE OF ITSELF.
//
// The window: the engine's success path writes the call's side records first (cross-channel id, conversation marker)
// and the call's `succeeded` record last (Y10). A process SIGKILLed between them leaves completed side records that
// name the call over a record that is still `running`. The call is listed (its outcome is open); a person answers "it
// did not run". The run's continuation must then go on as its own record says (R12.4): the body runs once more — it
// is never asked about itself, never refused as its own concurrent duplicate, under every `sideEffectDuplicates`
// action (AC1). Measured on aa09d608 by the verifier: under 'suspend' the continuation asks a person about its own call
// ("started earlier … has not finished") and writes that question over the answer; under 'skip' it throws
// DuplicateSideEffectError at its own run.
//
// After the continuation, another run's duplicate D (the same work) is met exactly as in the control below; in
// particular it is never told "already succeeded" unless the call's record is `succeeded` (AC2(a)). And the person's
// answer stays on the call's record as history after the next attempt's success (AC3, Q2/T1): who, when, what, over
// which attempt count — the late-report path already keeps it as `overruledAnswer`; the test matches loosely
// (call-record-truth/harness.ts `answerKept`).
//
// The control is the same story without the window: A dies INSIDE its body (no side record completed), the person
// answers "it did not run", A's continuation runs the body once more, then D. Every kill point k after the body
// (0 .. the success write, from the trace of a normal run) must end exactly like the control.
//
// Layers: 'thread' (D in A's conversation, the marker) and 'xid' (D in another conversation, the cross-channel id).
// Actions: suspend, skip, block, reflect. Real Postgres, real processes (exact pid, SIGKILL).
// The semantic layer is not here: what a semantically-same call meets over an open call is K-12's (AC5, AB1).
//
// PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, callRecordOf, sideRecords, formOf, answer, listing, inDoubtOf, normalise, textOf, pool, answerKept,
  SAYS_COMPLETED, type Db, type Trace,
} from './call-record-truth/harness.js';

afterAll(cleanupAll);

type Layer = 'thread' | 'xid';
const ACTIONS = ['suspend', 'skip', 'block', 'reflect'] as const;
type Action = (typeof ACTIONS)[number];
const threadOfD = (layer: Layer) => (layer === 'xid' ? 'th-t8-other' : 'th-t8');
const MAX_POINTS = 6;

interface World {
  k: number; signal: string | null; listed: boolean; notDone: string; by: string;
  resumed: any; effectsAfterResume: number; rec: any; d: any; effectsAfterD: number;
}

/** A dies (inside its body, or at kill point k after it); "it did not run"; A's continuation; D. */
async function world(layer: Layer, action: Action, k: number | 'body'): Promise<World> {
  const tag = `self-${layer}-${action}-${k === 'body' ? 'ctl' : `k${k}`}`;
  const db: Db = freshDb(tag.slice(0, 24));
  const A = `${tag}-a`, D = `${tag}-d`, by = `op-${tag}`;
  const died = await turn(db, { runId: A, action, start: true, body: k === 'body' ? 'crash' : 'ok', ...(k === 'body' ? {} : { killAfterBody: k }) });
  const listed = !!inDoubtOf(await listing(db), A);
  const notDone = await answer(db, A, 'not-done', by);
  const r = await turn(db, { runId: A, action, start: false, body: 'ok' });
  const resumed = normalise(r.result ?? { noResult: r.stderr.slice(-300) }, [A, D]);
  const effectsAfterResume = await effects(db);
  const rec = (await callRecordOf(db, A))?.rec;
  const d = await turn(db, { runId: D, action, threadId: threadOfD(layer), start: true, body: 'ok' });
  return { k: k === 'body' ? -1 : k, signal: died.signal, listed, notDone, by, resumed, effectsAfterResume, rec, d: normalise(d.result ?? { noResult: d.stderr.slice(-300) }, [A, D]), effectsAfterD: await effects(db) };
}

describe.skipIf(!PG)('AC1 · a call is never a duplicate of itself: after "it did not run" its continuation runs the body once more', () => {
  for (const layer of ['thread', 'xid'] as const) {
    for (const action of ACTIONS) {
      describe(`layer '${layer}', action '${action}'`, () => {
        let ctl: World; let order: Trace[] = []; let successAt = -1;
        const worlds: World[] = [];
        const sequence = () => order.map((w, i) => `#${i} ${w.kind} ${w.keys.join(',')}${w.side ? ' [side]' : ''}${w.success ? ' [success]' : ''}`).join(' | ');

        it('setup: the engine write order after the body, the control, and one world per kill point', async () => {
          const ndb = freshDb(`self-${layer}-${action}-n`.slice(0, 24));
          const normal = await turn(ndb, { runId: `self-${layer}-${action}-n-a`, action, start: true, body: 'ok' });
          expect(normal.result?.ok && normal.result.text === 'paid', `setup: a normal run succeeds: ${textOf(normal.result)} ${normal.stderr.slice(-300)}`).toBe(true);
          order = normal.writes;
          successAt = order.findIndex((w) => w.success);
          console.log(`[t8-self] ${layer}/${action} write order after the body: ${sequence()}`);
          expect(successAt, `the engine writes the success after its body: ${sequence()}`).toBeGreaterThanOrEqual(0);
          // The side records and the success are ONE store call today: `toolCalls.endCall` writes the side rows first, under the call row's lock,
          // then the call's `succeeded`, in one transaction (src/store/tool-calls/sql.ts:497 `tx('toolCalls.endCall')`, mongo.ts:416), so a kill
          // point BETWEEN them no longer exists. What is left is the two ends: a kill before the write leaves neither (the world below at k = 0),
          // a kill after it leaves both (asserted here on a normal run).
          expect(order[successAt]!.side, `the success write carries the side records (one store call): ${sequence()}`).toBe(true);
          expect(order.slice(0, successAt).some((w) => w.side), `no side-only write stands before the success: ${sequence()}`).toBe(false);
          const left = await callRecordOf(ndb, `self-${layer}-${action}-n-a`);
          expect(left?.rec?.status, `after the write: the call is succeeded: ${textOf(left?.rec)}`).toBe('succeeded');
          expect((await sideRecords(ndb)).some((x) => formOf(x.value) === 'completed'), 'after the write: a completed side record names it').toBe(true);
          expect(successAt, `this test covers kill points 0..${MAX_POINTS - 1}`).toBeLessThan(MAX_POINTS);
          const ks = Array.from({ length: successAt + 1 }, (_, i) => i);
          const [c, ws] = await Promise.all([world(layer, action, 'body'), pool(ks, 2, (k) => world(layer, action, k))]);
          ctl = c; worlds.push(...ws);
          for (const x of [ctl, ...worlds]) console.log(`[t8-self] ${layer}/${action} ${x.k < 0 ? 'CONTROL(in-body)' : `KILL#${x.k} (before ${order[x.k]?.kind} ${order[x.k]?.keys.join(',')})`} signal=${x.signal} listed=${x.listed} notDone=${x.notDone} resumed=${textOf(x.resumed)} effects=${x.effectsAfterResume} rec=${textOf(x.rec).slice(0, 400)} D=${textOf(x.d).slice(0, 400)} effectsD=${x.effectsAfterD}`);
          expect(ctl.signal, 'control: A died inside its body').toBe('SIGKILL');
          expect(ctl.listed, 'control: the call is listed').toBe(true);
          expect(ctl.notDone, 'control: "it did not run" was recorded').toBe('true');
        }, 900_000);

        it('control (A died inside its body): the continuation runs the body once more, the call succeeds, and the answer stays on its record (AC3)', () => {
          expect(ctl.effectsAfterResume, `R12.4: "it did not run" -> the body runs once more. resumed: ${textOf(ctl.resumed)}`).toBe(2);
          expect({ ok: ctl.resumed?.ok, text: ctl.resumed?.text, interrupts: ctl.resumed?.interrupts }, 'the continuation completes, unasked').toEqual({ ok: true, text: 'paid', interrupts: [] });
          expect(ctl.rec?.status, 'the call record after the continuation').toBe('succeeded');
          const kept = answerKept(ctl.rec, ctl.by);
          expect(kept.found, `AC3: the person's answer (by ${ctl.by}) is kept on the record after the next attempt's success: ${textOf(ctl.rec)}`).toBe(true);
        });

        for (let k = 0; k < MAX_POINTS; k++) {
          const label = `kill before write #${k} after the body`;
          it(`${label}: "it did not run", then the continuation runs the body once more and is never met as its own duplicate`, (ctx) => {
            const x = worlds.find((w) => w.k === k);
            if (!x) return ctx.skip();
            const trail = `engine writes (normal run): ${sequence()}`;
            expect(x.signal, `setup: the owner died by SIGKILL at point ${k}`).toBe('SIGKILL');
            expect(x.listed, `setup: the success was not written, the call is listed.\n  ${trail}`).toBe(true);
            expect(x.notDone, 'setup: "it did not run" was recorded').toBe('true');
            const said = textOf(x.resumed);
            expect(said, `AC1: the continuation was met as a duplicate of its own call.\n  resumed: ${said}\n  ${trail}`).not.toMatch(/DuplicateSideEffect|duplicate|already executing|has not finished|started earlier/i);
            expect(x.effectsAfterResume, `AC1/R12.4: the body runs once more (control: ${ctl.effectsAfterResume}).\n  resumed: ${said}\n  ${trail}`).toBe(2);
            expect(x.resumed, `AC1: the continuation ends as in the control.\n  control: ${textOf(ctl.resumed)}\n  got:     ${said}\n  ${trail}`).toEqual(ctl.resumed);
            expect(x.rec?.status, `the call record after the continuation: ${textOf(x.rec)}`).toBe('succeeded');
          });
          it(`${label}: the person's answer stays on the call record (AC3)`, (ctx) => {
            const x = worlds.find((w) => w.k === k);
            if (!x) return ctx.skip();
            expect(answerKept(x.rec, x.by).found, `AC3/Q2: the answer (by ${x.by}) is kept on the record as history: ${textOf(x.rec)}`).toBe(true);
          });
          it(`${label}: another run's duplicate is met as in the control, and "already succeeded" only over a succeeded record (AC2(a))`, (ctx) => {
            const x = worlds.find((w) => w.k === k);
            if (!x) return ctx.skip();
            const said = textOf(x.d);
            if (SAYS_COMPLETED.test(said)) expect(x.rec?.status, `AC2(a): D was told the work completed over a call whose record is not succeeded.\n  D: ${said}`).toBe('succeeded');
            expect(x.effectsAfterD, `D's effect count as in the control (${ctl.effectsAfterD})`).toBe(ctl.effectsAfterD);
            // After the continuation's success, D does not run its body and is told so (the control is the same story).
            expect(x.effectsAfterD, `D ran its body over a call that succeeded: ${said}`).toBe(2);
            expect(said, `D is met as after a success: ${said}`).toMatch(SAYS_COMPLETED);
            expect(x.d, `D is met as in the control.\n  control: ${textOf(ctl.d)}\n  got:     ${said}`).toEqual(ctl.d);
          });
        }
      });
    }
  }
});

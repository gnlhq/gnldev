// AC2(b) (K-1 round 8; verifier finding E4; Y1 second case): a call answered "it did not run" while its run is still
// open keeps its side records for the run's next attempt (Y1, first case). If the run then ENDS without attempting it
// — here an operator cancels it (cancelAgentRun) — the call will never run again: its side records are stale at the
// next read, whenever the run ended (AC2: "a run that has ended (completed, failed, canceled) with the call not
// succeeded and answered 'it did not run' makes its side records stale at the next read"). A duplicate B (the same work
// from another run) then runs exactly as after a call that did not run — as B alone in a fresh store — and nothing is
// stuck: nothing about A's call is listed, and B is neither refused nor asked.
//
// Measured on aa09d608 by the verifier (A killed inside its body): the in-flight markers stay with their TTL and are
// never given back; B throws DuplicateSideEffectError under 'skip' and is asked "has not finished" under 'suspend'.
//
// Two forms of A's death before the answer: 'in-body' (A died inside its body: in-flight markers) and
// 'before-the-write' (the engine died after its body, before the ONE write that lands the side records and the success:
// `toolCalls.endCall` is one transaction, src/store/tool-calls/sql.ts:497, so AA2's window between them no longer exists:
// a kill before the write leaves neither, a kill after it leaves both, see a-call-is-never-a-duplicate-of-itself).
// Layers: 'thread' (B in A's conversation) and 'xid' (B in another conversation). Actions: suspend, skip.
// Not here (recorded NOT in K-1): a call never answered whose run is then canceled.
// Real Postgres, real processes, exact-pid SIGKILL. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, listing, inDoubtOf, answer, cancel, runStatus, sideRecords, formOf, normalise,
  textOf, pool, SAYS_COMPLETED, type Db,
} from './call-record-truth/harness.js';

afterAll(cleanupAll);

type Layer = 'thread' | 'xid';
type Action = 'suspend' | 'skip';
type Form = 'in-body' | 'before-the-write';
const threadOfB = (layer: Layer) => (layer === 'xid' ? 'th-t8-other' : 'th-t8');
const T = { timeout: 300_000 };
/** The engine's write after the body is ONE call (side records + success, `toolCalls.endCall`): the trace of a normal run puts it at #0. Checked in each world below. */
const LAST_POINT = 0;

interface Seen { setup: string[]; listedAfter: string[]; b: any; effectsBefore: number; effectsAfterB: number; sides: string }
async function world(layer: Layer, action: Action, form: Form): Promise<Seen> {
  const tag = `cnl-${layer.slice(0, 2)}-${action.slice(0, 2)}-${form === 'in-body' ? 'body' : 'wr'}`;
  const db: Db = freshDb(tag); const A = `${tag}-a`, B = `${tag}-b`;
  const setup: string[] = [];
  const died = await turn(db, form === 'in-body' ? { runId: A, action, start: true, body: 'crash' } : { runId: A, action, start: true, body: 'ok', killAfterBody: LAST_POINT });
  if (died.signal !== 'SIGKILL') setup.push(`A did not die: ${died.stderr.slice(-300)}`);
  if (form === 'before-the-write' && !(died.writes[LAST_POINT]?.side && died.writes[LAST_POINT]?.success)) setup.push(`the write the kill came before is not the one that lands the side records and the success: ${textOf(died.writes)}`);
  if (!inDoubtOf(await listing(db), A)) setup.push('A is not listed before the answer');
  const nd = await answer(db, A, 'not-done', `op-${tag}`);
  if (nd !== 'true') setup.push(`"it did not run": ${nd}`);
  const c = await cancel(db, A);
  if (c !== 'canceled') setup.push(`cancel: ${c}`);
  const st = await runStatus(db, A);
  if (st !== 'canceled') setup.push(`A's run status after the cancel: ${st}`);
  const l = await listing(db);
  const listedAfter = [...l.inDoubt, ...l.awaiting, ...l.running].filter((x: any) => String(x.runId ?? '').includes(A)).map((x: any) => textOf(x).slice(0, 200));
  const sides = (await sideRecords(db)).map((s) => `${s.key.replace(/[0-9a-f]{16}/, 'H')}=${formOf(s.value)}`).join(' ');
  const effectsBefore = await effects(db);
  const b = await turn(db, { runId: B, action, threadId: threadOfB(layer), start: true, body: 'ok' });
  return { setup, listedAfter, b: normalise(b.result ?? { noResult: b.stderr.slice(-300) }, [A, B]), effectsBefore, effectsAfterB: await effects(db), sides };
}
async function alone(layer: Layer, action: Action): Promise<{ b: any }> {
  const tag = `cnl-${layer.slice(0, 2)}-${action.slice(0, 2)}-alone`;
  const db = freshDb(tag); const A = `${tag}-a`, B = `${tag}-b`;
  const b = await turn(db, { runId: B, action, threadId: threadOfB(layer), start: true, body: 'ok' });
  return { b: normalise(b.result, [A, B]) };
}

describe.skipIf(!PG)('AC2(b) · "it did not run", then the run is canceled: the call never runs again, a duplicate runs, nothing is stuck', () => {
  for (const layer of ['thread', 'xid'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      describe(`layer '${layer}', action '${action}'`, () => {
        const seen = new Map<Form, Seen>(); let ctl: { b: any };
        it('setup: the worlds and the control (B alone in a fresh store)', T, async () => {
          const forms: Form[] = ['in-body', 'before-the-write'];
          const [ws, c] = await Promise.all([pool(forms, 2, (f) => world(layer, action, f)), alone(layer, action)]);
          forms.forEach((f, i) => seen.set(f, ws[i]!)); ctl = c;
          for (const [f, w] of seen) console.log(`[t8-cnl] ${layer}/${action} ${f} setup=${textOf(w.setup)} listedAfter=${textOf(w.listedAfter)} sides(before B)=${w.sides} B=${textOf(w.b).slice(0, 360)} effects ${w.effectsBefore}->${w.effectsAfterB}`);
          console.log(`[t8-cnl] ${layer}/${action} ALONE B=${textOf(ctl.b).slice(0, 200)}`);
        });
        for (const form of ['in-body', 'before-the-write'] as const) {
          it(`A ${form === 'in-body' ? 'died inside its body' : 'died after its body, before the one write that lands its side records and its success'}: after the cancel nothing about the call is listed, and B runs as after a call that did not run`, () => {
            const w = seen.get(form)!;
            expect(w.setup, 'setup').toEqual([]);
            expect(w.listedAfter, 'R21: a canceled run has no open question; nothing about A\'s call is listed').toEqual([]);
            const said = textOf(w.b);
            expect(said, `B was told the earlier call completed: ${said}`).not.toMatch(SAYS_COMPLETED);
            expect(said, `AC2(b)/E4: B was refused or asked over a call that will never run again (side records before B: ${w.sides}): ${said}`).not.toMatch(/DuplicateSideEffect|has not finished|may have run|started earlier/i);
            expect(w.effectsAfterB, `B runs its body once: ${said}`).toBe(w.effectsBefore + 1);
            expect(w.b, `B is met as B alone in a fresh store.\n  alone: ${textOf(ctl.b)}\n  got:   ${said}`).toEqual(ctl.b);
          });
        }
      });
    }
  }
});

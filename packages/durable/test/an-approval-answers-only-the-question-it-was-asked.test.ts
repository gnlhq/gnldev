// K-12 round 3 (K12-15, K12-16, K12-17, K12-21): AN APPROVAL ANSWERS THE QUESTION AS IT WAS ASKED, AND ONLY THAT QUESTION.
//
// When any approval of a side-effecting call arrives (`resumeRun`, the door `gnl resume` and REST use), the engine runs the
// duplicate gate again — exact AND semantic — before B runs:
//   K12-15  a twin that appeared since the question was asked (alive, dead, completed): B does not run on that approval; a new
//           question (a new identity) names the twin.
//   K12-16  the semantic gate's own question follows the same rule as a confirm question: twin unchanged and its holder dead or
//           unknown -> the approval stands (B runs once); twin completed since, or its holder known alive -> asked again.
//   K12-17  an approval binds to the QUESTION's identity, never to the provider's call id alone: the client's real wire shape
//           (`{ <providerCallId>: true }`), re-sent after a re-ask, never lets B run.
//   K12-21  the wording is "is running right now", without "earlier".
//
// Real processes on a real store (a SQLite file; Postgres when GNL_PG_URL is set): the first call A is held inside its body in one
// process (alive), SIGKILLed there (dead) or released (completed); B's question and approval are turns of processes of their own.
// Read only through what a person or caller sees: B's results, its questions, the effect count.
import { describe, it, expect, afterAll } from 'vitest';
import { PG, runCleanups, freshWorld, effects, turn, THREAD, USER, A_REF, B_REF, reasonOf, show, startHeld, endHeld, releaseHeld, askedOf,
  RUNNING_NOW, RUNNING_NOW_EARLIER, COMPLETED_WORDS, UNFINISHED_WORDS, MAY_HAVE_RUN_WORDS, type TwinEnd } from './semantic-in-doubt/harness.js';

afterAll(runCleanups, 120_000);
const T = { timeout: 240_000 };
const PLAIN_QUESTION = /not (yet )?finished|ALREADY COMPLETED|already succeeded|running right now/i;

let n = 0;
const ids = (tag: string) => { const k = `${tag}${n++}`; return { A: `k12r3-${k}-a`, B: `k12r3-${k}-b` }; };
const baseOf = (confirm: boolean, extra: Record<string, unknown> = {}) => ({ threadId: THREAD, resourceId: USER, ...(confirm ? { confirm: true } : {}), ...extra });

/** What B's question must say for each end of the twin. */
function expectNamesTwin(question: { reason: string }, end: TwinEnd, what: string) {
  if (end === 'alive') {
    expect(question.reason, `${what}: the question must say the earlier call is running right now`).toMatch(RUNNING_NOW);
    expect(question.reason, `${what}: K12-21 — "is running right now", without "earlier"`).not.toMatch(RUNNING_NOW_EARLIER);
    expect(question.reason, `${what}: the earlier call has not completed: the question must not say so`).not.toMatch(/ALREADY COMPLETED|already succeeded/i);
  } else if (end === 'dead') {
    expect(question.reason, `${what}: the question must say the earlier call has not finished`).toMatch(UNFINISHED_WORDS);
    expect(question.reason, `${what}: the question must say the earlier call may have run`).toMatch(MAY_HAVE_RUN_WORDS);
    expect(question.reason, `${what}: the earlier call did not succeed: the question must not say so`).not.toMatch(/ALREADY COMPLETED|already succeeded/i);
  } else {
    expect(question.reason, `${what}: the question must say the earlier work completed`).toMatch(COMPLETED_WORDS);
  }
}

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`an approval answers only the question it was asked (${kind})`, () => {

    // ---- K12-15: a plain confirm question asked when NO twin existed ----------------------------------------------------------
    // B is asked (nothing else exists: a plain confirmation). Then the same work starts in another run — in other words
    // (semantic layer on) or byte for byte — and only then does B's approval arrive.
    for (const same of ['other words', 'identical'] as const) {
      for (const end of ['alive', 'dead', 'completed'] as const) {
        it(`K12-15: B asked with no twin; then A (${same}) is ${end}; B's approval does not run B — a new question names A`, T, async () => {
          const w = freshWorld(kind);
          const { A, B } = ids(`15${same[0]}${end[0]}`);
          const bRef = same === 'identical' ? A_REF : B_REF;
          const b1 = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok' });
          const q1 = askedOf(b1.result);
          expect(q1.needs, `setup: B's first question: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
          expect(q1.reason, `setup: no twin exists yet, B's question names none: ${q1.reason}`).not.toMatch(PLAIN_QUESTION);
          const held = await startHeld(w, { runId: A, confirm: true });
          await endHeld(held, end);
          expect(effects(w), 'setup: A\'s effect landed, B has not run').toBe(1);

          const b2 = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok', start: false, approvals: { [q1.id!]: true } });
          const during = effects(w);
          if (end === 'alive') await releaseHeld(held);
          expect(during, `B ran on an approval of a question that named no twin, beside a twin that is ${end}: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe(1);
          const q2 = askedOf(b2.result);
          expect(b2.result?.interrupts?.length, `B must be asked again: ${show(b2.result)}`).toBe(1);
          expect(q2.needs, show(b2.result)).toBe('confirm');
          expect(q2.id, `the new question carries a new identity (old: ${q1.id}): ${show(b2.result)}`).not.toBe(q1.id);
          expectNamesTwin(q2, end, 'the new question');

          if (end === 'alive') return; // an alive twin keeps asking; released above
          // The twin is as the new question said (dead, or completed): approving THE NEW QUESTION stands and runs B once.
          const b3 = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok', start: false, approvals: { [q2.id!]: true } });
          expect(b3.result?.text, `approving the new question over an unchanged twin must run B: ${show(b3.result)} ${b3.stderr.slice(-300)}`).toBe('paid');
          expect(effects(w), 'A and B, one effect each').toBe(2);
        });
      }
    }

    it('K12-15: the exact gate on its own — B (identical) asked with no twin, A (identical) completes, the semantic layer is OFF when the approval arrives: B does not run', T, async () => {
      const w = freshWorld(kind);
      const { A, B } = ids('15off');
      const b1 = await turn(w, { ...baseOf(true), runId: B, ref: A_REF, body: 'ok', semantic: false });
      const q1 = askedOf(b1.result);
      expect(q1.needs, `setup: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
      const held = await startHeld(w, { runId: A, confirm: true, semantic: false });
      await endHeld(held, 'completed');
      const b2 = await turn(w, { ...baseOf(true), runId: B, ref: A_REF, body: 'ok', semantic: false, start: false, approvals: { [q1.id!]: true } });
      expect(effects(w), `B ran on an approval of a question that no longer describes the situation: ${show(b2.result)}`).toBe(1);
      expect(b2.result?.interrupts?.length, show(b2.result)).toBe(1);
      expect(reasonOf(b2.result), show(b2.result)).toMatch(COMPLETED_WORDS);
    });

    // ---- K12-16: the semantic gate's OWN question (a tool that does not ask to confirm) ---------------------------------------
    // A is unfinished; B (other words) is stopped by the semantic gate: "has not finished — it may have run". The person approves.
    describe('K12-16: the semantic gate\'s own question', () => {
      const ENDS: Array<[TwinEnd, boolean]> = [['alive', false], ['dead', true], ['completed', false], ['did-not-run', true]];
      for (const [end, stands] of ENDS) {
        it(`twin ${end} when the approval arrives: ${stands ? 'the approval stands, B runs once' : 'B does not run, it is asked again'}`, T, async () => {
          const w = freshWorld(kind);
          const { A, B } = ids(`16${end[0]}${end.length}`);
          const held = await startHeld(w, { runId: A, confirm: false, ...(end === 'did-not-run' ? { body: 'hold-did-not-run' as const } : {}) });
          const b1 = await turn(w, { ...baseOf(false), runId: B, ref: B_REF, body: 'ok' });
          const q1 = askedOf(b1.result);
          expect(q1.needs, `setup: the semantic gate asks: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBeTruthy();
          expect(q1.reason, `setup: the question says the earlier attempt has not finished`).toMatch(UNFINISHED_WORDS);
          const before = effects(w);
          await endHeld(held, end);
          const b2 = await turn(w, { ...baseOf(false), runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q1.id!]: true } });
          const during = effects(w);
          if (end === 'alive') await releaseHeld(held);
          if (stands) {
            expect(b2.result?.text, `the twin is ${end}: the approval of the unchanged situation stands and B runs: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
            expect(b2.result?.interrupts ?? [], show(b2.result)).toEqual([]);
            expect(during, 'B ran once').toBe(before + 1);
          } else {
            expect(during, `B ran on an approval that no longer describes the situation (the twin is ${end}): ${show(b2.result)}`).toBe(before);
            expect(b2.result?.interrupts?.length, `B must be asked again: ${show(b2.result)}`).toBe(1);
            const q2 = askedOf(b2.result);
            expect(q2.id, `the new question carries a new identity: ${show(b2.result)}`).not.toBe(q1.id);
            expectNamesTwin(q2, end, 'the new question');
          }
        });
      }

      it('twin alive, approval given again and again: B never runs while its holder is alive; once the holder is dead the new question\'s approval runs B once', T, async () => {
        const w = freshWorld(kind);
        const { A, B } = ids('16loop');
        const held = await startHeld(w, { runId: A, confirm: false });
        const b1 = await turn(w, { ...baseOf(false), runId: B, ref: B_REF, body: 'ok' });
        let q = askedOf(b1.result);
        expect(q.id, `setup: ${show(b1.result)}`).toBeTruthy();
        for (let i = 0; i < 2; i++) {
          const r = await turn(w, { ...baseOf(false), runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q.id!]: true } });
          expect(effects(w), `round ${i}: B ran beside a twin that is alive: ${show(r.result)}`).toBe(1);
          const next = askedOf(r.result);
          expect(next.id, `round ${i}: B is asked again, under a new identity: ${show(r.result)}`).toBeTruthy();
          expect(next.id).not.toBe(q.id);
          expectNamesTwin(next, 'alive', `round ${i}`);
          q = next;
        }
        await endHeld(held, 'dead');
        const last = await turn(w, { ...baseOf(false), runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q.id!]: true } });
        expect(last.result?.text, `the holder is dead and the question was asked about an unfinished twin: the approval stands: ${show(last.result)}`).toBe('paid');
        expect(effects(w), 'A\'s effect and B\'s, once each').toBe(2);
      });

      it('a store without process liveness: the holder cannot be judged, the approval of the unchanged situation stands (B runs once)', T, async () => {
        const w = freshWorld(kind);
        const { A, B } = ids('16nol');
        const held = await startHeld(w, { runId: A, confirm: false, noLiveness: true });
        const b1 = await turn(w, { ...baseOf(false, { noLiveness: true }), runId: B, ref: B_REF, body: 'ok' });
        const q1 = askedOf(b1.result);
        expect(q1.reason, `setup: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toMatch(UNFINISHED_WORDS);
        const b2 = await turn(w, { ...baseOf(false, { noLiveness: true }), runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q1.id!]: true } });
        const during = effects(w);
        await releaseHeld(held);
        expect(b2.result?.text, `no liveness: the approval stands: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
        expect(during, 'A (held) and B: two effects').toBe(2);
      });
    });

    // ---- K12-17: the client's real wire shape — approvals keyed by the PROVIDER's call id ---------------------------------------
    // An AI-SDK-style client sends `{ "call-<runId>": true }` and sends the same map again with its next request.
    for (const [end, why] of [['completed', 'the twin completed after B was asked'], ['alive', 'the twin is alive in its body']] as const) {
      for (const same of ['other words', 'identical'] as const) {
        it(`K12-17: ${why} (${same}): {providerId: true} re-asked once, then re-sent — B never runs; the new question's own approval is the only one that counts`, T, async () => {
          const w = freshWorld(kind);
          const { A, B } = ids(`17${end[0]}${same[0]}`);
          const bRef = same === 'identical' ? A_REF : B_REF;
          const provider = `call-${B}`;
          const held = await startHeld(w, { runId: A, confirm: true });
          const b1 = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok' });
          const q1 = askedOf(b1.result);
          expect(q1.reason, `setup: B's question names the unfinished twin: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toMatch(UNFINISHED_WORDS);
          await endHeld(held, end === 'completed' ? 'completed' : 'alive');

          const wire = { [provider]: true };
          const b2 = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok', start: false, approvals: wire });
          expect(effects(w), `the first {providerId: true} ran B: ${show(b2.result)}`).toBe(1);
          const q2 = askedOf(b2.result);
          expect(b2.result?.interrupts?.length, `B must be asked again: ${show(b2.result)}`).toBe(1);
          expect(q2.id, `the re-asked question carries a new identity: ${show(b2.result)}`).not.toBe(q1.id);
          expectNamesTwin(q2, end, 'the re-asked question');

          // The client sends the SAME map again (a stateless client resends its approvals with the next request), twice, and with the
          // old question's own identity beside it: none of them is an answer to the question asked now.
          for (const [label, again] of [['the same map again', wire], ['the same map a third time', wire], ['the map and the OLD identity', { ...wire, [q1.id!]: true }]] as const) {
            const r = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok', start: false, approvals: again });
            expect(effects(w), `${label}: an approval for an earlier question answered a later one — B ran: ${show(r.result)}`).toBe(1);
            expect(r.result?.interrupts?.length, `${label}: the question stays open: ${show(r.result)}`).toBe(1);
          }
          if (end === 'alive') { await releaseHeld(held); return; }
          // Only the new question's own identity answers it.
          const b3 = await turn(w, { ...baseOf(true), runId: B, ref: bRef, body: 'ok', start: false, approvals: { [q2.id!]: true } });
          expect(b3.result?.text, `approving the question as it stands runs B: ${show(b3.result)} ${b3.stderr.slice(-300)}`).toBe('paid');
          expect(effects(w), 'A and B, one effect each').toBe(2);
        });
      }
    }

    it('K12-17: a bare provider id sent for a question that is the FIRST one still answers it (the compatibility path keeps working)', T, async () => {
      const w = freshWorld(kind);
      const { B } = ids('17first');
      const b1 = await turn(w, { ...baseOf(true), runId: B, ref: B_REF, body: 'ok' });
      expect(askedOf(b1.result).needs, `setup: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
      const b2 = await turn(w, { ...baseOf(true), runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [`call-${B}`]: true } });
      expect(b2.result?.text, `the provider-id answer to the only open question runs B: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
      expect(effects(w)).toBe(1);
    });
  });
}

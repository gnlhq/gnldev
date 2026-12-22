// K-12 K12-34 (Y1 of the third verification): A QUESTION CARRIES EVERY TWIN IT HAS SHOWN. With two twins A and C, the approval
// of the question naming A found C, the approval of the question naming C found A, and so on without end: a legitimate approval
// was blocked forever. The ruling: the question carries a list of every twin any question in its re-ask chain has named, with
// the state each had when named. On approval, a twin NOT in the list re-asks (and joins the list); a twin IN the list re-asks
// only if its state WORSENED since it was named (in flight -> completed, or its holder now known alive, K12-10); otherwise the
// approval stands (K12-16) and the call runs once.
//
// The scenario is K12-28's own, continued past the first re-ask (a `confirm` tool, the semantic layer on, the caller's identity):
//   1. A ('Order 0042') is approved and dies in its body (SIGKILL): its effect landed, its outcome is open.
//   2. B ('order 42', the same order in other words) is asked; the question names A (has not finished).
//   3. C ('order 0042', A's business identity) is approved and runs: it completes; or it is alive in its body when B's first
//      approval arrives and completes after; or it too dies in its body (SIGKILL).
//   4. The person approves every question B is shown. B runs exactly once, after a bounded chain: one re-ask for the twin the
//      first question did not name (C), plus one for each named twin whose state worsened.
//
// Also (K12-10, two-twin variant): a twin already in the list whose state worsens since it was named still re-asks — A, named
// in-flight by B's first question, is settled "it ran" by a person after the chain has moved on to C.
//
// The direct door (`resumeRun` with the approvals map), one process per turn. SQLite always; Postgres with GNL_PG_URL; MySQL with
// GNL_MYSQL_URL. The client, REST and `gnl resume` doors: packages/server/test/a-question-carries-every-twin-it-has-shown-at-every-door.test.ts.
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pendingWork, declareInDoubtDone } from '../src/index.js';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, untilFileO, runOrderCleanups, withOrderStorage, type OWorld } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 600_000 };
const UNFINISHED = /not (yet )?finished/i;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const base = { threadId: 'th-y1', resourceId: 'u-y1', confirm: true };
/** More approvals than any correct chain needs: a loop shows up as "B never ran" instead of a hang. */
const MAX_APPROVALS = 6;

const bOf = (w: OWorld) => effectRuns(w).filter((r) => r === 'B').length;

/** A dead in its body, B asked naming A, C asked. Returns B's and C's first questions. */
async function setup(w: OWorld) {
  const a1 = await oturn(w, { ...base, runId: 'A', ref: 'Order 0042', body: 'ok' });
  expect(qidOf(a1), `setup: A's own confirm question: ${briefR(a1)}`).toBeTruthy();
  const a2 = await oturn(w, { ...base, runId: 'A', ref: 'Order 0042', body: 'die-after-effect', start: false, approvals: { [qidOf(a1)!]: true } });
  expect(a2.signal, `setup: A died in its body: ${briefR(a2)}`).toBe('SIGKILL');
  const b1 = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok' });
  expect(reasonOfR(b1), `setup: B's question names A, unfinished: ${briefR(b1)}`).toMatch(UNFINISHED);
  const c1 = await oturn(w, { ...base, runId: 'C', ref: 'order 0042', body: 'ok' });
  expect(qidOf(c1), `setup: C is asked: ${briefR(c1)}`).toBeTruthy();
  return { b1, c1 };
}

/**
 * Approve B's newest question until B runs (or MAX_APPROVALS is spent). Every turn that did not run B must be a NEW question
 * and must not have landed B's effect. Returns the number of re-asks and the trail.
 */
async function approveUntilRun(w: OWorld, first: any, already: number, trail: string[]) {
  let q = qidOf(first)!; let r: any = first; let reasks = already;
  const seen = new Set<string>([q]);
  for (let i = 0; i < MAX_APPROVALS; i++) {
    r = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [q]: true } });
    trail.push(`approve ${q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} ${reasonOfR(r).slice(0, 140)} effects=${effectRuns(w).join(',')}`);
    if (ranOf(r)) break;
    expect(bOf(w), `B's effect landed though the turn ended on a question: ${trail.join('\n')}`).toBe(0);
    const next = qidOf(r);
    expect(next, `an approval of B's question neither ran B nor asked a new question: ${briefR(r)}\n${trail.join('\n')}`).toBeTruthy();
    expect(seen.has(next!), `the re-asked question has a new identity: ${trail.join('\n')}`).toBe(false);
    seen.add(next!); reasks++; q = next!;
  }
  return { r, reasks };
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`a question carries every twin it has shown (${kind})`, () => {
    // The bound: one re-ask for C (not named by B's first question), plus one when C worsened from in flight to completed.
    const cases = [
      { cEnd: 'completed', firstWords: COMPLETED, bound: 1 },
      { cEnd: 'alive-then-completed', firstWords: RUNNING_NOW, bound: 2 },
      { cEnd: 'killed', firstWords: UNFINISHED, bound: 1 },
    ] as const;
    for (const { cEnd, firstWords, bound } of cases) {
      it(`K12-34: two twins (A dead in its body; C ${cEnd}); the person approves every question B is shown — B runs exactly once, after at most ${bound} re-ask(s)`, T, async () => {
        const w = await orderWorld(kind);
        const { b1, c1 } = await setup(w);
        const hold = { holdReady: join(w.dir, 'c-in-body'), holdRelease: join(w.dir, 'c-release') };
        let c2: Promise<any> = Promise.resolve();
        if (cEnd === 'killed') {
          const ck = await oturn(w, { ...base, runId: 'C', ref: 'order 0042', body: 'die-after-effect', start: false, approvals: { [qidOf(c1)!]: true } });
          expect(ck.signal, `setup: C died in its body: ${briefR(ck)}`).toBe('SIGKILL');
        } else {
          c2 = oturn(w, { ...base, runId: 'C', ref: 'order 0042', body: 'hold', ...hold, start: false, approvals: { [qidOf(c1)!]: true } });
          await Promise.race([untilFileO(hold.holdReady), c2.then((r) => { throw new Error(`setup: C's approval did not run C: ${briefR(r)}`); })]);
          if (cEnd === 'completed') { writeFileSync(hold.holdRelease, 'go'); const r = await c2; expect(ranOf(r), `setup: C completed: ${briefR(r)}`).toBe(true); }
        }
        const trail: string[] = [`b1 ${qidOf(b1)} ${reasonOfR(b1).slice(0, 140)}`];
        // K12-28: the approval of the question about A does not run B while C (not named) is there; B is asked again, naming C.
        const r1 = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qidOf(b1)!]: true } });
        trail.push(`approve ${qidOf(b1)} -> ran=${ranOf(r1)} next=${qidOf(r1) ?? '-'} ${reasonOfR(r1).slice(0, 140)} effects=${effectRuns(w).join(',')}`);
        expect(bOf(w), `B ran on an approval of a question about A, though C is there: ${trail.join('\n')}`).toBe(0);
        expect(qidOf(r1), `B is asked again: ${briefR(r1)}`).toBeTruthy();
        expect(qidOf(r1), 'a new identity').not.toBe(qidOf(b1));
        expect(reasonOfR(r1), `the new question names C (${cEnd}): ${briefR(r1)}`).toMatch(firstWords);
        if (cEnd === 'alive-then-completed') { writeFileSync(hold.holdRelease, 'go'); const r = await c2; expect(ranOf(r), `setup: C completed: ${briefR(r)}`).toBe(true); }
        const { r, reasks } = await approveUntilRun(w, r1, 1, trail);
        if (cEnd === 'alive-then-completed') {
          // C was named in flight; it completed since: that is a worsening (K12-10), so the next question names it completed.
          expect(trail[2] ?? '', `C completed since it was named in flight: the approval re-asks with the duplicate warning:\n${trail.join('\n')}`).toMatch(COMPLETED);
        }
        expect(ranOf(r), `B never ran though the person approved every question (${MAX_APPROVALS + 1} approvals):\n${trail.join('\n')}`).toBe(true);
        expect(bOf(w), `B's effect count:\n${trail.join('\n')}`).toBe(1);
        expect(reasks, `the re-ask chain is bounded (one per twin not named before, one per worsening):\n${trail.join('\n')}`).toBeLessThanOrEqual(bound);
        expect(effectRuns(w).filter((x) => x === 'A' || x === 'C'), 'A and C each landed once').toEqual(['A', 'C']);
      });
    }

    it('K12-34 + K12-10: a twin already in the list whose state worsened since it was named still re-asks — A (named in flight) is settled "it ran" after the chain moved on to C', T, async () => {
      const w = await orderWorld(kind);
      const { b1, c1 } = await setup(w);
      const c2 = await oturn(w, { ...base, runId: 'C', ref: 'order 0042', body: 'ok', start: false, approvals: { [qidOf(c1)!]: true } });
      expect(ranOf(c2), `setup: C completed: ${briefR(c2)}`).toBe(true);
      const trail: string[] = [`b1 ${qidOf(b1)} ${reasonOfR(b1).slice(0, 140)}`];
      const r1 = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qidOf(b1)!]: true } });
      trail.push(`approve ${qidOf(b1)} -> ${qidOf(r1) ?? '-'} ${reasonOfR(r1).slice(0, 140)}`);
      expect(bOf(w), `B ran though C appeared since: ${trail.join('\n')}`).toBe(0);
      expect(reasonOfR(r1), `the re-ask names C, completed: ${briefR(r1)}`).toMatch(COMPLETED);
      // A person settles A's open outcome: it ran. A, named in flight by B's first question, is now completed.
      const settled = await withOrderStorage(w, async (s) => {
        const seen = await pendingWork(s.runs);
        const a = seen.inDoubt.find((c) => c.runId === 'A');
        expect(a, `setup: A is listed in doubt: ${JSON.stringify(seen.inDoubt)}`).toBeTruthy();
        return declareInDoubtDone(s.runs, a!, { by: 'operator' });
      });
      expect(settled, 'setup: A settled as done').toBe(true);
      const r2 = await oturn(w, { ...base, runId: 'B', ref: 'order 42', body: 'ok', start: false, approvals: { [qidOf(r1)!]: true } });
      trail.push(`approve ${qidOf(r1)} -> ran=${ranOf(r2)} ${qidOf(r2) ?? '-'} ${reasonOfR(r2).slice(0, 140)}`);
      expect(bOf(w), `B ran on an approval of a question that named A in flight, though A completed since:\n${trail.join('\n')}`).toBe(0);
      expect(qidOf(r2), `B is asked again (A worsened): ${briefR(r2)}`).toBeTruthy();
      expect(qidOf(r2), 'a new identity').not.toBe(qidOf(r1));
      expect(reasonOfR(r2), `the new question carries the duplicate warning (A completed): ${briefR(r2)}`).toMatch(COMPLETED);
      const { r, reasks } = await approveUntilRun(w, r2, 2, trail);
      expect(ranOf(r), `B never ran though the person approved every question:\n${trail.join('\n')}`).toBe(true);
      expect(bOf(w), `B's effect count:\n${trail.join('\n')}`).toBe(1);
      expect(reasks, `two re-asks: C (new), A (worsened):\n${trail.join('\n')}`).toBe(2);
    });
  });
}

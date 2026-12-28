// K-12 round 3, K12-22: behaviour the first verification found no test pinned (its mutations M13, M15, M18, M19). Each cell is
// green on the K-12 tip and turns red when the mechanism it names is broken.
//
//   M13  "these two are different work" is about the PAIR: once B was approved over A, A's new attempt (after a person said "it did
//        not run") is not asked about B.
//   M15  K12-7: a byte-identical unfinished twin is asked "has not finished"; the approval of THAT question, the twin still
//        unfinished and its holder dead or unknown, lets B run once — the same question does not come back with the same identity.
//   M18  `ttlMs` counts from the success, not from the attempt's start: on a normal success after a long body (a), and on the success
//        an "it ran" answer wrote (the answer itself writes the record) (b).
//   M19  a provisional record whose call's record is gone (the run erased) stands for nothing: a later paraphrase is not told that
//        work "already succeeded" that never finished.
//
// Real processes (SQLite file; Postgres with GNL_PG_URL). Read through what a person sees: results, questions, the effect count.
import { describe, it, expect, afterAll } from 'vitest';
import { purgeRun, pendingWork, declareInDoubtNotDone, declareInDoubtDone } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { displayMillis } from '../src/store/time.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from './outcome-unknown/harness.js';
import { PG, runCleanups, freshWorld, effects, turn, untilFile, withStorage, THREAD, USER, A_REF, B_REF, C_REF, show, askedOf, startHeld, endHeld, releaseHeld,
  UNFINISHED_WORDS, MAY_HAVE_RUN_WORDS, COMPLETED_WORDS, type World } from './semantic-in-doubt/harness.js';

afterAll(runCleanups, 120_000);
const T = { timeout: 240_000 };
const base = { threadId: THREAD, resourceId: USER } as const;

const settleNotRun = (w: World, runId: string) => withStorage(w, async (s) => {
  const call = (await pendingWork(s.runs)).inDoubt.find((c: any) => c.runId === runId || String(c.key).startsWith(`${runId}:`));
  if (!call) return 'not-listed';
  return String(await declareInDoubtNotDone(s.runs, call, { by: 'k12-test' }));
});
const erase = (w: World, runId: string) => withStorage(w, (s) => purgeRun(s.runs, runId, undefined, { allowUnfinished: true })); // a run whose call's outcome nobody knows

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`semantic records keep their meaning (${kind})`, () => {
    it('M13: B approved over A, then A "did not run" and its run continues: A\'s new attempt is not asked about B (the pair was ruled different work)', T, async () => {
      const w = freshWorld(kind);
      const A = 'k12r3-m13-a', B = 'k12r3-m13-b';
      const a1 = await turn(w, { ...base, runId: A, ref: A_REF, body: 'die-after-effect' });
      expect(a1.signal, `setup: A died inside its body: ${a1.code}`).toBe('SIGKILL');
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      const q1 = askedOf(b1.result);
      expect(q1.reason, `setup: B is asked about the unfinished A: ${show(b1.result)}`).toMatch(UNFINISHED_WORDS);
      const b2 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q1.id!]: true } });
      expect(b2.result?.text, `setup: A's holder is dead, B's approval stands: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
      expect(effects(w), 'setup: A\'s effect and B\'s').toBe(2);
      expect(await settleNotRun(w, A), 'setup: the person answers that A did not run').toBe('true');
      const a2 = await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok', start: false });
      expect(a2.result?.interrupts ?? [], `A's new attempt was asked about B, a pair a person already ruled different work: ${show(a2.result)}`).toEqual([]);
      expect(a2.result?.text, `A's new attempt runs: ${show(a2.result)} ${a2.stderr.slice(-300)}`).toBe('paid');
      expect(effects(w), 'A (before), B, and A\'s new attempt').toBe(3);
    });

    // K12-7: the approval of "the earlier identical call has not finished" lets B run once when the holder is dead or unknown.
    for (const confirm of [false, true]) {
      it(`M15 / K12-7: a byte-identical unfinished twin (${confirm ? 'a confirm tool' : 'a tool that does not ask'}), its process dead: the approval of the "has not finished" question lets B run once`, T, async () => {
        const w = freshWorld(kind);
        const A = `k12r3-m15-${confirm}-a`, B = `k12r3-m15-${confirm}-b`;
        const held = await startHeld(w, { runId: A, confirm });
        await endHeld(held, 'dead');
        const b1 = await turn(w, { ...base, ...(confirm ? { confirm: true } : {}), runId: B, ref: A_REF, body: 'ok' });
        const q1 = askedOf(b1.result);
        expect(q1.reason, `setup: B is asked about the unfinished twin: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toMatch(UNFINISHED_WORDS);
        expect(q1.reason, 'setup: the question says it may have run').toMatch(MAY_HAVE_RUN_WORDS);
        const b2 = await turn(w, { ...base, ...(confirm ? { confirm: true } : {}), runId: B, ref: A_REF, body: 'ok', start: false, approvals: { [q1.id!]: true } });
        expect(b2.result?.text, `the twin's process is dead and it is still unfinished: the approval stands and B runs. B was asked the same question again: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
        expect(b2.result?.interrupts ?? [], show(b2.result)).toEqual([]);
        expect(effects(w), 'A\'s effect and B\'s, once each').toBe(2);
      });
    }

    it('M15 / K12-7: a byte-identical unfinished twin alive in another process on a store without liveness: the approval stands, B runs once', T, async () => {
      const w = freshWorld(kind);
      const A = 'k12r3-m15-nol-a', B = 'k12r3-m15-nol-b';
      const held = await startHeld(w, { runId: A, confirm: false, noLiveness: true });
      const nb = { ...base, noLiveness: true } as const;
      const b1 = await turn(w, { ...nb, runId: B, ref: A_REF, body: 'ok' });
      const q1 = askedOf(b1.result);
      expect(q1.reason, `setup: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toMatch(UNFINISHED_WORDS);
      const b2 = await turn(w, { ...nb, runId: B, ref: A_REF, body: 'ok', start: false, approvals: { [q1.id!]: true } });
      const during = effects(w);
      await releaseHeld(held);
      expect(b2.result?.text, `no liveness: the holder cannot be judged, the approval stands: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
      expect(during, 'A (held) and B').toBe(2);
    });

    it('M19: A dies inside its body and its run is erased: the provisional record stands for nothing — a later paraphrase is not told "already succeeded"', T, async () => {
      const w = freshWorld(kind);
      const A = 'k12r3-m19-a';
      const a1 = await turn(w, { ...base, runId: A, ref: A_REF, body: 'die-after-effect' });
      expect(a1.signal, `setup: A died inside its body: ${a1.code}`).toBe('SIGKILL');
      const before = await turn(w, { ...base, runId: 'k12r3-m19-probe', ref: C_REF, body: 'ok' });
      expect(askedOf(before.result).reason, `setup: while A's call exists a paraphrase is asked about it as unfinished: ${show(before.result)}`).toMatch(UNFINISHED_WORDS);
      await erase(w, A);
      const c = await turn(w, { ...base, runId: 'k12r3-m19-c', ref: C_REF, body: 'ok' });
      expect(c.result?.interrupts ?? [], `a paraphrase was asked about a call that no longer exists (${askedOf(c.result).reason.slice(0, 120)})`).toEqual([]);
      expect(c.result?.text, `with the call erased nothing stands for it, the paraphrase runs: ${show(c.result)} ${c.stderr.slice(-300)}`).toBe('paid');
    });

    // M18, moved (kararlar-ek.md ~4927, R29 / AD2 / T5): "the journal refused the final semantic record and the process died right after
    // the success" cannot happen in call mode: the semantic row lands in the SAME store op (`endCall`) as the success. The fact M18
    // pinned, `ttlMs` counts from the SUCCESS and not from the attempt's start, is pinned on the two paths that remain.
    const alone = { threadWindow: true, noResource: true };
    const TTL = 12_000;

    it('M18 (a): a normal success after a body that outlasted `ttlMs` counts `ttlMs` from the success: a paraphrase within it is asked as completed work', T, async () => {
      const w = freshWorld(kind);
      const A = 'k12r3-m18a-a';
      const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
      const aRun = turn(w, { ...base, runId: A, ref: A_REF, body: 'hold', hold, extra: { ...alone } });
      await untilFile(hold.ready);
      await sleep(TTL + 500);
      writeFileSync(hold.release, 'go');
      const a = await aRun;
      expect(a.result?.text, `setup: A succeeds after its long body: ${show(a.result)} ${a.stderr.slice(-300)}`).toBe('paid');
      expect(effects(w), 'setup: A ran once').toBe(1);
      const c = await turn(w, { ...base, runId: 'k12r3-m18a-c', ref: C_REF, body: 'ok', extra: { ...alone, ttlMs: TTL } });
      expect(effects(w), `the record counted from the attempt's start: the paraphrase ran a second payment: ${show(c.result)}`).toBe(1);
      expect(askedOf(c.result).reason, `the paraphrase is asked, with the words for succeeded work: ${show(c.result)}`).toMatch(COMPLETED_WORDS);
    });

    it('M18 (b): a success answered "it ran" (the answer itself writes the semantic record): `ttlMs` counts from that answer, not from the attempt\'s start', T, async () => {
      const w = freshWorld(kind);
      const A = 'k12r3-m18b-a';
      // A larger TTL than (a): the answer must leave the whole TTL for A's replay and C's start, even on a loaded server.
      const TTL_B = 30_000;
      // A dies in its body after its effect. We wait TTL_B + 1 s before the answer, so a record counted from the attempt's start
      // would already be expired when the answer comes; a record counted from the answer has the whole TTL_B left.
      const attemptStart = Date.now();
      const a1 = await turn(w, { ...base, runId: A, ref: A_REF, body: 'die-after-effect', extra: { ...alone } });
      expect(a1.signal, `setup: A died in its body: ${a1.code} ${a1.stderr.slice(-300)}`).toBe('SIGKILL');
      await sleep(TTL_B + 1000);
      const beforeAnswer = Date.now();
      const ran = await withStorage(w, async (s) => {
        const call = (await pendingWork(s.runs)).inDoubt.find((c: any) => c.runId === A || String(c.key).startsWith(`${A}:`));
        return call ? String(await declareInDoubtDone(s.runs, call, { by: 'k12-test' })) : 'not-listed';
      });
      expect(ran, 'setup: the person answers that A ran').toBe('true');
      // The stored row, read straight after the answer: succeeded, and stamped at the answer (store clock, 2 s of skew allowed),
      // not at the attempt's start.
      const rows = await withStorage(w, async (s) => {
        const sc: any = await scopeOf(s.runs, 'k12r3-m18b-read');
        return await sc.store.toolCalls.listSemRows({ ...sc.at, threadId: THREAD, toolName: 'pay' });
      });
      expect(rows.length, `the answer left one semantic record for A's call: ${JSON.stringify(rows, (_k, v) => typeof v === 'bigint' ? String(v) : v)}`).toBe(1);
      expect(rows[0].state, 'the answer wrote the record as succeeded').toBe('succeeded');
      const at = displayMillis(rows[0].at);
      expect(at, `the record is stamped at the answer, not at the attempt's start (${at - attemptStart} ms after the start)`).toBeGreaterThanOrEqual(beforeAnswer - 2000);
      expect(at, 'the record is stamped later than the attempt start plus the TTL').toBeGreaterThan(attemptStart + TTL_B);
      // A's run is replayed from the answered success; the record is not rewritten and nothing runs again.
      const a2 = await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok', start: false, extra: alone });
      expect(a2.result?.text, `setup: A's run continues from the answered success: ${show(a2.result)} ${a2.stderr.slice(-300)}`).toBe('paid');
      expect(effects(w), 'setup: A ran once').toBe(1);
      const c = await turn(w, { ...base, runId: 'k12r3-m18b-c', ref: C_REF, body: 'ok', extra: { ...alone, ttlMs: TTL_B } });
      expect(effects(w), `the record counted from the attempt's start: the paraphrase ran a second payment: ${show(c.result)}`).toBe(1);
      expect(askedOf(c.result).reason, `the paraphrase is asked, with the words for succeeded work: ${show(c.result)}`).toMatch(COMPLETED_WORDS);
    });
  });
}

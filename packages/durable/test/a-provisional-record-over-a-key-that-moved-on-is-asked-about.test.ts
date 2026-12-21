// K-12 round 3: the provisional semantic record of an attempt is written when the attempt starts — also where the key it would
// use is held by something that no longer counts, or moves to another attempt while a gate is looking.
//
//   K12-19 (O1) `ttlMs` window: a final record whose window has passed holds the key. A new attempt of the SAME arguments must
//          still leave its provisional record (it replaces the expired one), so a paraphrase that arrives while that attempt is in
//          its body is asked — effects 1 for X2 (and X1's), not a third payment.
//   K12-20 (D1) A4's race scan: two runs asking for the same work in other words at about the same time — effects 1. A key a gate saw
//          as "no candidate" (the provisional record a plain failure left, its writer killed before its removal) can be taken
//          over by a live attempt of that call before the race check; the check must read it again, not skip it by name.
//
// Real processes, real stores (a SQLite file; Postgres with GNL_PG_URL). Forced orders, no sleeps for ordering: a paused write, a
// file the test creates.
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PG, runCleanups, freshWorld, effects, turn, untilFile, THREAD, USER, A_REF, B_REF, reasonOf, show, startHeld, releaseHeld, askedOf, withStorage, UNFINISHED_WORDS, MAY_HAVE_RUN_WORDS, type World } from './semantic-in-doubt/harness.js';
import { ageSideRows, semRecordsOnStore, threadMarkersOnStore } from './store-side-rows.js';

afterAll(runCleanups, 120_000);
const T = { timeout: 240_000 };
const base = { threadId: THREAD, resourceId: USER } as const;

/** Moves every duplicate-window record `runId` left (its thread's duplicate marker and semantic record, its cross-channel id)
 *  `ms` into the past: every time a window can count from (`at`, a completion's and a displaced holder's `at`, and the
 *  success's `settled_at` — K12-26). A call-mode call's records are the store's side rows (B4 S2.2 (c)): the passage of time
 *  is written on those rows by the store's clock, as the store's own tests age a row. A controlled clock, with no wait.
 *  The rows of the thread and of the person are aged whole: the precondition is that `runId` is the only run that left any. */
async function ageWindowRecords(w: World, runId: string, ms: number): Promise<void> {
  const TIMES = ['at', 'settled_at', 'completed_by_at', 'prior_holder_at'] as const;
  await withStorage(w, async (s) => {
    const sems = await semRecordsOnStore(s.runs, THREAD, 'pay');
    expect(sems.filter((r) => r.firstRunId === runId).length, `setup: ${runId}'s semantic record exists to be aged`).toBe(1);
    expect(sems.every((r) => r.firstRunId === runId), `setup: only ${runId} left a semantic record on the thread`).toBe(true);
    const marks = await threadMarkersOnStore(s.runs, THREAD, 'pay');
    expect(marks.every((m) => m.firstRunId === runId), `setup: only ${runId} left a duplicate marker on the thread: ${JSON.stringify(marks)}`).toBe(true);
    await ageSideRows(s.runs, { kinds: ['dup', 'sem'], scopeKind: 'thread', scopeId: THREAD }, ms, TIMES);
    await ageSideRows(s.runs, { kinds: ['xid'], scopeKind: 'subject', scopeId: USER }, ms, TIMES);
  });
}

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`provisional record over a key that moved on (${kind})`, () => {
    it('K12-19: a ttlMs-expired final record, a new attempt of the same arguments: a paraphrase during that attempt is asked, effects stay 1 beyond it', T, async () => {
      // K12-30 (D1): the window is wide (no process start under load can outlast it) and X1's record is aged by the test — a
      // controlled clock, not a sleep — so Y's scan never races the window it is meant to fall inside.
      const TTL = 60_000;
      const w = freshWorld(kind);
      const extra = { ttlMs: TTL };
      const x1 = await turn(w, { ...base, runId: 'k12r3-ttl-x1', ref: A_REF, body: 'ok', extra });
      expect(x1.result?.text, `setup: X1 succeeds: ${show(x1.result)} ${x1.stderr.slice(-300)}`).toBe('paid');
      await ageWindowRecords(w, 'k12r3-ttl-x1', 2 * TTL); // the window X1's record counts from has passed
      const x2 = await startHeld(w, { runId: 'k12r3-ttl-x2', confirm: false, ref: A_REF, extra });
      expect(effects(w), 'setup: X1 and X2 (the same arguments, past the window) have each run').toBe(2);
      const y = await turn(w, { ...base, runId: 'k12r3-ttl-y', ref: B_REF, body: 'ok', extra });
      const during = effects(w);
      await releaseHeld(x2);
      expect(during, `Y (the same work in other words) ran beside X2, an attempt in its body: ${show(y.result)} ${y.stderr.slice(-300)}`).toBe(2);
      const q = askedOf(y.result);
      expect(y.result?.interrupts?.length, `Y must be asked: ${show(y.result)}`).toBe(1);
      expect(q.reason, `the question says the earlier attempt has not finished`).toMatch(UNFINISHED_WORDS);
      expect(q.reason, `the question says the earlier attempt may have run`).toMatch(MAY_HAVE_RUN_WORDS);
    });

    it('K12-20: a key the race scan saw as "no candidate" moves to a live attempt: of the two runs one is asked, effects 1', T, async () => {
      const w = freshWorld(kind);
      // A's body says it did not run; the process is killed right after that failed write, before its provisional record is removed.
      const a1 = await turn(w, { ...base, runId: 'k12r3-sk-a', ref: A_REF, body: 'throw-did-not-run', extra: { killOn: { when: 'after', op: 'toolCalls.endCall', input: { runId: 'k12r3-sk-a' }, inputIncludes: '"didNotRun":true' } } });
      expect(a1.signal, `setup: A was killed after its failed write: ${a1.code} ${a1.stderr.slice(-300)}`).toBe('SIGKILL');
      // Y (the same work in other words) passes its gate — the key reads "no candidate" — and pauses before its own provisional write.
      const unpause = join(w.dir, 'y-unpause');
      const y = turn(w, { ...base, runId: 'k12r3-sk-y', ref: B_REF, body: 'ok', extra: { pauseBefore: { op: 'toolCalls.writeSemProvisional', input: { runId: 'k12r3-sk-y' }, file: unpause } } });
      await untilFile(`${unpause}.paused`);
      // A's run continues: its new attempt writes its provisional record at that key and goes into its body.
      const hold = { ready: join(w.dir, 'a-ready'), release: join(w.dir, 'a-release') };
      const a2 = turn(w, { ...base, runId: 'k12r3-sk-a', ref: A_REF, body: 'hold', hold, start: false });
      await Promise.race([untilFile(hold.ready), a2]);
      writeFileSync(unpause, 'go'); // Y continues
      const yr = await y;
      const during = effects(w);
      writeFileSync(hold.release, 'go');
      const ar = await a2;
      const asked = [yr.result, ar.result].filter((r) => (r?.interrupts?.length ?? 0) > 0);
      expect(effects(w), `both runs ran the same work: Y ${show(yr.result)} A ${show(ar.result)} ${yr.stderr.slice(-200)} ${ar.stderr.slice(-200)}`).toBe(1);
      expect(during, 'the effect count never passed 1').toBe(1);
      expect(asked.length, `exactly one of the two is asked (not both, not neither): Y ${show(yr.result)} A ${show(ar.result)}`).toBe(1);
      expect(reasonOf(asked[0]).length, 'the question has words').toBeGreaterThan(0);
    });
  });
}

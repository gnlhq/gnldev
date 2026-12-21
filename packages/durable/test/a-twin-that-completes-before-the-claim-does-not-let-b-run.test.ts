// K-12 round 3, K12-18 (D2): CLOSE THE WINDOW BY ORDER. When a question's approval arrives, B takes its claim FIRST and then
// re-reads the twin; if the twin completed (or its holder is alive) B gives its claim back before its body and is asked again.
// Without that order the twin can complete in the milliseconds between the approval's re-read and B's claim, and B runs after it.
//
// The setting is the one where an approval stands over an unfinished twin: a store without process liveness (no holder can be
// judged), the first call A held in its body in one process, B's question naming it unfinished, then A released and B's approval
// sent at the same moment.
//
//   1. a forced order (no race): B's process is paused just before its claim write, A is released and completes, B continues —
//      B must not run;
//   2. focused contention: per round, B's process is booted and waiting; B and A's release are started a random few milliseconds
//      apart. Per store, ROUNDS rounds (default 200, GNL_K12_ROUNDS to change). Measured at B's claim write: the twin's standing,
//      read just before the write is made. B running with the twin already completed there is the failure; the target is 0.
//
// Real processes, SQLite (a file) and Postgres (GNL_PG_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mintCallId } from '../src/call-identity.js';
import { PG, runCleanups, freshWorld, effects, turn, untilFile, limited, THREAD, USER, B_REF, A_REF, show, askedOf, startHeld, endHeld, UNFINISHED_WORDS, COMPLETED_WORDS } from './semantic-in-doubt/harness.js';

afterAll(runCleanups, 300_000);
const ROUNDS = Number(process.env.GNL_K12_ROUNDS ?? 200);
const PAR = Number(process.env.GNL_K12_PAR ?? 3);
// How far apart (ms, at random) B's start and A's release are spread: B's claim comes a few hundred ms after its start, later on Postgres.
const spreadFor = (kind: 'sqlite' | 'pg') => Number(process.env.GNL_K12_SPREAD_MS ?? (kind === 'pg' ? 600 : 250));
const base = { threadId: THREAD, resourceId: USER, noLiveness: true } as const;

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`a twin that completed before B's claim does not let B run (${kind})`, () => {
    it('forced order: the twin completes while B is paused just before its claim write — B does not run, it is asked again', { timeout: 240_000 }, async () => {
      const w = freshWorld(kind);
      const A = 'k12r3-ord-a', B = 'k12r3-ord-b';
      const held = await startHeld(w, { runId: A, confirm: false, noLiveness: true });
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      const q1 = askedOf(b1.result);
      expect(q1.reason, `setup: B's question names the unfinished twin: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toMatch(UNFINISHED_WORDS);
      const resume = join(w.dir, 'b-claim-resume');
      const b2 = turn(w, { ...base, runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q1.id!]: true }, extra: { pauseBefore: { op: 'toolCalls.takeClaim', input: { runId: B }, file: resume } } });
      await Promise.race([untilFile(`${resume}.paused`), b2.then((r) => { throw new Error(`setup: B never reached its claim write: ${show(r.result)} ${r.stderr.slice(-300)}`); })]);
      await endHeld(held, 'completed'); // A completes while B waits to claim
      writeFileSync(resume, 'go');
      const r = await b2;
      expect(effects(w), `B ran after its twin completed: ${show(r.result)} ${r.stderr.slice(-300)}`).toBe(1);
      expect(r.result?.interrupts?.length, `B must be asked again: ${show(r.result)}`).toBe(1);
      expect(askedOf(r.result).reason, `the new question says the earlier work completed`).toMatch(COMPLETED_WORDS);
    });

    it(`focused contention: ${ROUNDS} rounds, 0 runs of B after its twin completed`, { timeout: 3_600_000 }, async () => {
      const w = freshWorld(kind);
      const tally: Record<string, number> = {};
      const bad: string[] = [];
      const note = (k: string) => { tally[k] = (tally[k] ?? 0) + 1; };
      // Each round has a thread of its own, so rounds never see one another's records.
      const rounds = Array.from({ length: ROUNDS }, (_, i) => async () => {
        const dir = join(w.dir, `r${i}`); mkdirSync(dir);
        const A = `k12r3-c${i}-a`, B = `k12r3-c${i}-b`, th = `${THREAD}-c${i}`, log = join(dir, 'log.jsonl');
        writeFileSync(log, '');
        const rb = { threadId: th, resourceId: `${USER}-c${i}`, noLiveness: true } as const;
        const hold = { ready: join(dir, 'a-ready'), release: join(dir, 'a-release') };
        const aRun = turn(w, { ...rb, runId: A, ref: A_REF, body: 'hold', hold });
        const early = await Promise.race([untilFile(hold.ready, 90_000).then(() => undefined), aRun]);
        if (early) { note('setup: A did not reach its body'); return; }
        const b1 = await turn(w, { ...rb, runId: B, ref: B_REF, body: 'ok' });
        const q1 = askedOf(b1.result);
        if (!UNFINISHED_WORDS.test(q1.reason)) { note('setup: B was not asked about an unfinished twin'); writeFileSync(hold.release, 'go'); await aRun; return; }
        const go = join(dir, 'b-go'), goReady = join(dir, 'b-ready');
        const aId = mintCallId(`call-${A}`, A, 0, 0);
        const bRun = turn(w, { ...rb, runId: B, ref: B_REF, body: 'ok', start: false, approvals: { [q1.id!]: true }, extra: { go, goReady, twin: { runId: A, toolCallId: aId }, log } }, 120_000);
        await Promise.race([untilFile(goReady, 90_000), bRun]);
        writeFileSync(go, 'go');
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * spreadFor(kind))));
        writeFileSync(hold.release, 'go');
        const [, b2] = await Promise.all([aRun, bRun]);
        const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        const claim = lines.find((l) => l.ev === 'claim');
        const ran = b2.result?.text === 'paid';
        if (!ran) { note(b2.result?.interrupts?.length ? 'B asked again' : `B other: ${show(b2.result).slice(0, 80)}`); return; }
        note(`B ran; twin at its claim: ${claim?.twin}`);
        if (claim?.twin === 'succeeded') bad.push(`round ${i}: B ran with its twin completed at its claim write (${JSON.stringify(claim)})`);
      });
      await limited(PAR, rounds);
      // eslint-disable-next-line no-console
      console.info(`[K12-18 ${kind}] ${ROUNDS} rounds: ${JSON.stringify(tally)}`);
      expect(tally['setup: A did not reach its body'] ?? 0, `the contention setup held: ${JSON.stringify(tally)}`).toBe(0);
      const effective = Object.entries(tally).filter(([k]) => k.startsWith('B ran') || k === 'B asked again').reduce((a, [, v]) => a + v, 0);
      expect(effective, `at least 90% of the rounds reached B's approval (the rest failed in their setup): ${JSON.stringify(tally)}`).toBeGreaterThanOrEqual(Math.ceil(ROUNDS * 0.9));
      expect(bad, `B ran after its twin completed in ${bad.length} of ${ROUNDS} rounds: ${JSON.stringify(tally)}\n${bad.slice(0, 5).join('\n')}`).toEqual([]);
    });
  });
}

// K-12, A7 across two processes on one store (K12-6): the first call A is approved and holds inside its body in one process;
// its twin B (the same work in other words) is asked in a second process; A completes; B's approval then arrives in a
// third turn. An approval answers the question as it was asked: B must not run on it — it is asked again, with the
// duplicate warning. SQLite (a file shared by the processes) and Postgres (GNL_PG_URL; skipped without it).
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mintCallId } from '../src/call-identity.js';
import { PG, runCleanups, freshWorld, effects, turn, untilFile, THREAD, USER, A_REF, B_REF, reasonOf, show } from './semantic-in-doubt/harness.js';

afterAll(runCleanups, 60_000);
const gid = (runId: string) => mintCallId(`call-${runId}`, runId, 0, 0);
const WARNING = /ALREADY COMPLETED/;
// K12-14: asked again over a twin known alive in its body: the question says it "is running right now".
const RUNNING_NOW = /is running right now/i;

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`A7 across two processes (${kind})`, () => {
    it('B, approved after A completed in another process, does not run: it is asked again with the duplicate warning', { timeout: 180_000 }, async () => {
      const w = freshWorld(kind);
      const A = `k12-a7p-${kind}-a`, B = `k12-a7p-${kind}-b`;
      const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
      const base = { threadId: THREAD, resourceId: USER, confirm: true } as const;
      const a1 = await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok' });
      expect(a1.result?.interrupts?.[0]?.needs, `setup: A's own confirm question: ${show(a1.result)} ${a1.stderr.slice(-300)}`).toBe('confirm');
      const aDone = turn(w, { ...base, runId: A, ref: A_REF, body: 'hold', hold, approvals: { [gid(A)]: true } });
      await untilFile(hold.ready);
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      expect(b1.result?.interrupts?.[0]?.needs, `setup: B's first question: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
      expect(effects(w), 'setup: only A has run').toBe(1);
      writeFileSync(hold.release, 'go');
      const a2 = await aDone;
      expect(a2.result?.text, `setup: A completes: ${show(a2.result)}`).toBe('paid');
      const b2 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok', approvals: { [gid(B)]: true } });
      expect(effects(w), `an approval of a question that no longer describes the situation ran a second payment: ${show(b2.result)}`).toBe(1);
      expect(b2.result?.interrupts?.length, `B must be asked again: ${show(b2.result)}`).toBe(1);
      expect(reasonOf(b2.result), `the new question must carry the duplicate warning: ${show(b2.result)}`).toMatch(WARNING);
    });

    it('K12-10 (a): B, approved while A (another process) is alive in its body: B does not run; it is asked again, saying the earlier call is running now', { timeout: 180_000 }, async () => {
      const w = freshWorld(kind);
      const A = `k12-a7r-${kind}-a`, B = `k12-a7r-${kind}-b`;
      const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
      const base = { threadId: THREAD, resourceId: USER, confirm: true } as const;
      await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok' });
      const aDone = turn(w, { ...base, runId: A, ref: A_REF, body: 'hold', hold, approvals: { [gid(A)]: true } });
      await untilFile(hold.ready);
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      expect(b1.result?.interrupts?.[0]?.needs, `setup: B's first question: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
      // The person answers while A is still inside its body, its process alive.
      const b2 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok', approvals: { [gid(B)]: true } });
      const during = effects(w);
      writeFileSync(hold.release, 'go');
      const a2 = await aDone;
      expect(during, `B ran on an approval beside its twin that is alive in another process: ${show(b2.result)}`).toBe(1);
      expect(b2.result?.interrupts?.length, `B must be asked again: ${show(b2.result)}`).toBe(1);
      expect(reasonOf(b2.result), `the new question must say the earlier call is running now: ${show(b2.result)}`).toMatch(RUNNING_NOW);
      expect(reasonOf(b2.result), 'K12-21: "is running right now", without "earlier"').not.toMatch(/running right now\s+earlier/i);
      expect(reasonOf(b2.result), 'the earlier call has not completed: the question must not say so').not.toMatch(WARNING);
      expect(a2.result?.text, `setup: A completes: ${show(a2.result)}`).toBe('paid');
      expect(effects(w), 'A alone has paid').toBe(1);
    });

    it('K12-10 (b): B, approved after A (another process) was SIGKILLed inside its body: the holder is dead, the approval stands and B runs once', { timeout: 180_000 }, async () => {
      const w = freshWorld(kind);
      const A = `k12-a7d-${kind}-a`, B = `k12-a7d-${kind}-b`;
      const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
      const base = { threadId: THREAD, resourceId: USER, confirm: true } as const;
      await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok' });
      const aDone = turn(w, { ...base, runId: A, ref: A_REF, body: 'hold', hold, approvals: { [gid(A)]: true } });
      await untilFile(hold.ready);
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      expect(b1.result?.interrupts?.[0]?.needs, `setup: B's first question: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
      const aPid = Number(readFileSync(hold.ready, 'utf8').trim());
      expect(Number.isInteger(aPid) && aPid > 0, `setup: A's pid: ${aPid}`).toBe(true);
      process.kill(aPid, 'SIGKILL');
      const a2 = await aDone;
      expect(a2.signal, `setup: A died by SIGKILL (code ${a2.code}): ${a2.stderr.slice(-300)}`).toBe('SIGKILL');
      expect(effects(w), 'setup: only A\'s effect landed').toBe(1);
      const b2 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok', approvals: { [gid(B)]: true } });
      expect(b2.result?.text, `the twin's holder is dead: the approval stands and B runs: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
      expect(b2.result?.interrupts ?? [], show(b2.result)).toEqual([]);
      expect(effects(w), 'A\'s effect and B\'s, once each').toBe(2);
    });

    it('K12-10 (b), K12-13: a store without process liveness (A in another process, still in its body): the holder is unknown, the approval stands and B runs', { timeout: 180_000 }, async () => {
      const w = freshWorld(kind);
      const A = `k12-a7n-${kind}-a`, B = `k12-a7n-${kind}-b`;
      const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
      const base = { threadId: THREAD, resourceId: USER, confirm: true, noLiveness: true } as const;
      await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok' });
      const aDone = turn(w, { ...base, runId: A, ref: A_REF, body: 'hold', hold, approvals: { [gid(A)]: true } });
      await untilFile(hold.ready);
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      expect(b1.result?.interrupts?.[0]?.needs, `setup: B's first question: ${show(b1.result)} ${b1.stderr.slice(-300)}`).toBe('confirm');
      const b2 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok', approvals: { [gid(B)]: true } });
      const during = effects(w);
      writeFileSync(hold.release, 'go'); await aDone;
      expect(b2.result?.text, `no liveness: the holder cannot be judged, the approval stands and B runs: ${show(b2.result)} ${b2.stderr.slice(-300)}`).toBe('paid');
      expect(b2.result?.interrupts ?? [], show(b2.result)).toEqual([]);
      expect(during, 'A (held) and B: two effects').toBe(2);
    });

    it('B asked while A (another process) is unfinished: the question names the unfinished attempt', { timeout: 180_000 }, async () => {
      const w = freshWorld(kind);
      const A = `k12-a7q-${kind}-a`, B = `k12-a7q-${kind}-b`;
      const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
      const base = { threadId: THREAD, resourceId: USER, confirm: true } as const;
      await turn(w, { ...base, runId: A, ref: A_REF, body: 'ok' });
      const aDone = turn(w, { ...base, runId: A, ref: A_REF, body: 'hold', hold, approvals: { [gid(A)]: true } });
      await untilFile(hold.ready);
      const b1 = await turn(w, { ...base, runId: B, ref: B_REF, body: 'ok' });
      writeFileSync(hold.release, 'go'); await aDone;
      expect(effects(w), `B ran unasked: ${show(b1.result)}`).toBe(1);
      expect(reasonOf(b1.result), show(b1.result)).toMatch(/not (yet )?finished/i);
      expect(reasonOf(b1.result), show(b1.result)).toMatch(/may have run/i);
    });
  });
}

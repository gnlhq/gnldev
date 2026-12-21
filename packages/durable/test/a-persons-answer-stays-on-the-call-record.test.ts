// AC3 (K-1 round 8; verifier finding E10; Q2/T1): THE PERSON'S ANSWER IS NEVER ERASED. A record written over an answered
// call — the success of the next attempt, a failure, a question — keeps the answer as history: who, when, what, over
// which attempt count (as the late-report path already does with `overruledAnswer`). The test matches the answer
// loosely (call-record-truth/harness.ts `answerKept`: an object anywhere in the record whose `by` is the answerer, with
// a numeric `at` and `attempts`, that says "not done" / "did not run" in its key or contents): the ruling names what
// is kept, not the field.
//
// Every world: A's process dies inside the side-effecting body (`pay`, after the effect); the call is listed; a person
// answers "it did not run" (by a name unique to the world); A's run continues (R12.4: the body runs once more) and that
// next attempt
//   succeeds                 -> the success record keeps the answer (E10: measured erased on aa09d608);
//   fails, it did not run    -> ToolDidNotRunError: the failure record keeps the answer;
//   throws after its effect  -> an unknown outcome again: whatever record stands (a failure, a question) keeps it;
//   dies inside its body     -> then the run is continued again and asks the outcome question of attempt 2: the
//                               record that stands keeps the first answer (over attempt 1).
// The duplicate layer is the conversation marker under 'suspend' (A's own continuation is never its own duplicate,
// AC1). Real Postgres, real processes, exact-pid SIGKILL. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, callRecordOf, answer, listing, inDoubtOf, textOf, pool, answerKept, type Body,
} from './call-record-truth/harness.js';

afterAll(cleanupAll);
const T = { timeout: 300_000 };

type Next = 'succeeds' | 'did-not-run' | 'throws' | 'dies-again';
const bodyOf: Record<Next, Body> = { succeeds: 'ok', 'did-not-run': 'did-not-run', throws: 'throw', 'dies-again': 'crash' };
interface Seen { setup: string[]; by: string; next: any; rec: any; effects: number; listedAfter: boolean }

async function world(next: Next): Promise<Seen> {
  const tag = `ans-${next}`;
  const db = freshDb(tag); const A = `${tag}-a`, by = `op-${tag}-${Date.now().toString(36)}`;
  const setup: string[] = [];
  const died = await turn(db, { runId: A, action: 'suspend', start: true, body: 'crash' });
  if (died.signal !== 'SIGKILL') setup.push(`A did not die in its body: ${died.stderr.slice(-300)}`);
  if (!inDoubtOf(await listing(db), A)) setup.push('A is not listed');
  const nd = await answer(db, A, 'not-done', by);
  if (nd !== 'true') setup.push(`"it did not run": ${nd}`);
  const before = (await callRecordOf(db, A))?.rec;
  if (!answerKept(before, by).found) setup.push(`the answer is not on the record right after it was given: ${textOf(before)}`);
  const n = await turn(db, { runId: A, action: 'suspend', start: false, body: bodyOf[next] });
  let last = n;
  if (next === 'dies-again') {
    if (n.signal !== 'SIGKILL') setup.push(`the second attempt did not die in its body: ${textOf(n.result)} ${n.stderr.slice(-300)}`);
    last = await turn(db, { runId: A, action: 'suspend', start: false, body: 'ok' });
  }
  const rec = (await callRecordOf(db, A))?.rec;
  return { setup, by, next: last.result ?? { signal: last.signal, stderr: last.stderr.slice(-200) }, rec, effects: await effects(db), listedAfter: !!inDoubtOf(await listing(db), A) };
}

describe.skipIf(!PG)('AC3 · the person\'s answer stays on the call record, whatever is written over it next', () => {
  const seen = new Map<Next, Seen>();
  const all: Next[] = ['succeeds', 'did-not-run', 'throws', 'dies-again'];
  it('setup: one world per next attempt', T, async () => {
    const ws = await pool(all, 2, world);
    all.forEach((x, i) => seen.set(x, ws[i]!));
    for (const [x, w] of seen) console.log(`[t8-ans] ${x} setup=${textOf(w.setup)} next=${textOf(w.next).slice(0, 300)} effects=${w.effects} listedAfter=${w.listedAfter} rec=${textOf(w.rec).slice(0, 700)}`);
  });
  it('the next attempt succeeds: the success record keeps the answer (E10)', () => {
    const w = seen.get('succeeds')!;
    expect(w.setup, 'setup').toEqual([]);
    expect(w.rec?.status, `setup: the next attempt succeeded: ${textOf(w.next)}`).toBe('succeeded');
    expect(w.effects, 'setup: the body ran once more (R12.4)').toBe(2);
    expect(answerKept(w.rec, w.by).found, `AC3: the answer (by ${w.by}) is kept on the success record: ${textOf(w.rec)}`).toBe(true);
  });
  it('the next attempt fails, it did not run: the failure record keeps the answer', () => {
    const w = seen.get('did-not-run')!;
    expect(w.setup, 'setup').toEqual([]);
    expect(w.rec?.status, `setup: the next attempt failed: ${textOf(w.next)}`).toBe('failed');
    expect(answerKept(w.rec, w.by).found, `AC3: the answer (by ${w.by}) is kept on the failure record: ${textOf(w.rec)}`).toBe(true);
  });
  it('the next attempt throws after its effect (an unknown outcome again): the record that stands keeps the answer', () => {
    const w = seen.get('throws')!;
    expect(w.setup, 'setup').toEqual([]);
    expect(w.rec?.status, `setup: the record is not a success: ${textOf(w.next)}`).not.toBe('succeeded');
    expect(answerKept(w.rec, w.by).found, `AC3: the answer (by ${w.by}) is kept on the record written over it ('${w.rec?.status}'): ${textOf(w.rec)}`).toBe(true);
  });
  it('the next attempt dies again; the run asks the outcome question of attempt 2: the record that stands keeps the first answer', () => {
    const w = seen.get('dies-again')!;
    expect(w.setup, 'setup').toEqual([]);
    expect(w.listedAfter, `setup: attempt 2's outcome is open, the call is listed again: ${textOf(w.next)}`).toBe(true);
    expect(answerKept(w.rec, w.by).found, `AC3: the first answer (by ${w.by}) is kept on the record that stands ('${w.rec?.status}'): ${textOf(w.rec)}`).toBe(true);
  });
});

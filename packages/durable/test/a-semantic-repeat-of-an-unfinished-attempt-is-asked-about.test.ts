// K-12 — the semantic duplicate layer sees an attempt whose outcome is in doubt.
//
// Today the semantic record of a side-effecting call is written only when the call SUCCEEDS. Run A's body
// lands its effect and its process dies (or the body throws after the effect, or it is simply still in its
// body): nothing is left for the semantic layer to compare against, and run B in the same conversation that
// asks for the same work in other words ("Order 0042" vs "order 42") runs the body again — two effects. A
// byte-identical B is already stopped by the thread's duplicate marker, which is written before the body.
//
// The decision (option (a)): the semantic record is written when the attempt starts, marked provisional;
// a later call the layer judges the same as a provisional record is stopped and a person is asked, in
// words that say the earlier one has not finished and may have run; on success the record becomes today's
// final record; when the attempt is settled as "did not run" the provisional record is removed.
//
// Cells, each on a SQLite file and on a real Postgres database (real processes, a real SIGKILL of the exact
// pid inside the body), plus an in-process cell on the in-memory journal:
//   RED today   A killed after its effect → B (other words) is asked, not run; effects stay 1
//               A's body threw after its effect (the outcome question, K-1 R12) → B is asked, not run
//               A still in its body (another process / the same process) → B is asked, not run
//   GREEN       A succeeded → B is asked with today's "already succeeded" words (and after an in-flight A
//               finishes, a later repeat gets those words, not the unfinished ones)
//               A settled as "did not run" (ToolDidNotRunError; recover() "not done"; a person's
//               declareInDoubtNotDone) → B runs, without a question about A
//               semantic layer off / different work / byte-identical B / another conversation: as today
//
// The assertions read only what a caller and a person see (B's result and question, the effect count,
// gnl pending's listing) — never a record key — so any storage of the provisional record satisfies them.
//
// PROPOSED SURFACE: none beyond today's API. The question is today's suspend interrupt (`interrupts[0]`
// with `needs` and `reason`); its words are matched loosely (/not (yet )?finished/ and /may have run/).
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable, gnlTool, pendingWork, declareInDoubtNotDone } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import {
  PG, runCleanups, freshWorld, effects, turn, withStorage, untilFile, limited, THREAD, USER, A_REF, B_REF, C_REF,
  reasonOf, show, expectAskedAsUnfinished, expectRanWithoutQuestion, SUCCEEDED_WORDS, IDENTICAL_IN_FLIGHT,
  type StoreKind, type Body,
} from './semantic-in-doubt/harness.js';

afterAll(runCleanups, 60_000);

interface Seen { b: any; effectsAfterA: number; effectsAfterB: number; extra?: Record<string, any> }

/** A runs with `body`, then B (another run, other process) asks for `bRef` in `bThread` as `bUser`. */
async function aThenB(kind: StoreKind, tag: string, o: { body: Body; bRef?: string; bThread?: string; bUser?: string; semantic?: boolean; settle?: 'person-not-done' }): Promise<Seen> {
  const w = freshWorld(kind);
  const A = `k12-${tag}-a`, B = `k12-${tag}-b`;
  const a = await turn(w, { runId: A, threadId: THREAD, resourceId: USER, ref: A_REF, body: o.body, semantic: o.semantic });
  const dies = o.body === 'die-after-effect' || o.body === 'die-before-effect';
  if (dies && a.signal !== 'SIGKILL') throw new Error(`setup(${tag}): A was meant to die inside its body: ${show(a.result)} ${a.stderr.slice(-400)}`);
  if (!dies && !a.result) throw new Error(`setup(${tag}): A wrote no result: ${a.stderr.slice(-400)}`);
  const extra: Record<string, any> = { a: a.result };
  if (o.settle === 'person-not-done') {
    extra.settled = await withStorage(w, async (s) => {
      const p = await pendingWork(s.runs);
      const call = p.inDoubt.find((c: any) => c.runId === A);
      if (!call) throw new Error(`setup(${tag}): gnl pending does not list A's call in doubt: ${show(p.inDoubt.map((c: any) => [c.runId, c.toolCallId]))}`);
      return declareInDoubtNotDone(s.runs, call, { by: 'operator' });
    });
  }
  const effectsAfterA = effects(w);
  const b = await turn(w, { runId: B, threadId: o.bThread ?? THREAD, resourceId: o.bUser ?? USER, ref: o.bRef ?? B_REF, body: 'ok', semantic: o.semantic });
  if (!b.result) throw new Error(`setup(${tag}): B wrote no result: ${b.stderr.slice(-400)}`);
  return { b: b.result, effectsAfterA, effectsAfterB: effects(w), extra };
}

/** A holds inside its body (alive, another process); B arrives meanwhile; then A finishes; then C repeats. */
async function inFlight(kind: StoreKind, tag: string): Promise<Seen> {
  const w = freshWorld(kind);
  const A = `k12-${tag}-a`, B = `k12-${tag}-b`, C = `k12-${tag}-c`;
  const hold = { ready: join(w.dir, 'a-in-body'), release: join(w.dir, 'a-release') };
  const aDone = turn(w, { runId: A, threadId: THREAD, resourceId: USER, ref: A_REF, body: 'hold', hold });
  await untilFile(hold.ready);
  const effectsAfterA = effects(w);
  const b = await turn(w, { runId: B, threadId: THREAD, resourceId: USER, ref: B_REF, body: 'ok' });
  const effectsAfterB = effects(w);
  writeFileSync(hold.release, 'go');
  const a = await aDone;
  const effectsBeforeC = effects(w);
  const c = await turn(w, { runId: C, threadId: THREAD, resourceId: USER, ref: C_REF, body: 'ok' });
  return { b: b.result, effectsAfterA, effectsAfterB, extra: { a: a.result, c: c.result, effectsBeforeC, effectsAfterC: effects(w) } };
}

const CELLS = {
  killedAfterEffect: (k: StoreKind) => aThenB(k, 'killed', { body: 'die-after-effect' }),
  threwAfterEffect: (k: StoreKind) => aThenB(k, 'threw', { body: 'throw-after-effect' }),
  inFlight: (k: StoreKind) => inFlight(k, 'inflight'),
  succeeded: (k: StoreKind) => aThenB(k, 'ok', { body: 'ok' }),
  didNotRunError: (k: StoreKind) => aThenB(k, 'dnr', { body: 'throw-did-not-run' }),
  recoverNotDone: (k: StoreKind) => aThenB(k, 'recnd', { body: 'throw-recover-not-done' }),
  personNotDone: (k: StoreKind) => aThenB(k, 'pnd', { body: 'die-before-effect', settle: 'person-not-done' }),
  semanticOff: (k: StoreKind) => aThenB(k, 'off', { body: 'die-after-effect', semantic: false }),
  differentWork: (k: StoreKind) => aThenB(k, 'diff', { body: 'die-after-effect', bRef: 'Order 0043' }),
  byteIdentical: (k: StoreKind) => aThenB(k, 'ident', { body: 'die-after-effect', bRef: A_REF }),
  otherThread: (k: StoreKind) => aThenB(k, 'othth', { body: 'die-after-effect', bThread: 'th-k12-other' }),
  otherThreadControl: (k: StoreKind) => aThenB(k, 'oththok', { body: 'ok', bThread: 'th-k12-other' }),
  otherUser: (k: StoreKind) => aThenB(k, 'othus', { body: 'die-after-effect', bUser: 'u-k12-other' }),
  otherUserControl: (k: StoreKind) => aThenB(k, 'othusok', { body: 'ok', bUser: 'u-k12-other' }),
} as const;

/**
 * The scope of the provisional record is the final record's: whatever a SUCCEEDED A does to this B (the
 * control), an unfinished A does too — refused the same way, run the same way, or asked (then with the
 * unfinished words).
 */
function expectSameScope(ctl: Seen, s: Seen, what: string) {
  if (ctl.b?.ok !== true) {
    expect({ name: s.b?.name, code: s.b?.code }, `${what}: B is refused differently from the control.\n  control: ${show(ctl.b)}\n  killed:  ${show(s.b)}`).toEqual({ name: ctl.b?.name, code: ctl.b?.code });
    expect(s.effectsAfterB).toBe(ctl.effectsAfterB);
  } else if ((ctl.b.interrupts ?? []).length === 0) {
    expectRanWithoutQuestion(s.b, s.effectsAfterB, 1, `${what}, A killed (the control ran B)`);
  } else {
    expect(reasonOf(ctl.b), `${what} control`).toMatch(SUCCEEDED_WORDS);
    expectAskedAsUnfinished(s.b, s.effectsAfterB, `${what}, A killed (the control asked)`);
  }
}
type Cell = keyof typeof CELLS;

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`a semantic repeat of an unfinished attempt is asked about (${kind})`, () => {
    const seen = {} as Record<Cell, Seen>;
    it('setup: every world (real processes; A dies by SIGKILL of its own pid inside the body where it dies)', async () => {
      const names = Object.keys(CELLS) as Cell[];
      const all = await limited(3, names.map((n) => () => CELLS[n](kind)));
      names.forEach((n, i) => { seen[n] = all[i]!; });
      for (const n of names) if (n !== 'personNotDone' && n !== 'didNotRunError' && n !== 'recoverNotDone') {
        expect(seen[n].effectsAfterA, `${n}: A's effect must have landed exactly once before B`).toBe(1);
      }
      for (const n of ['didNotRunError', 'recoverNotDone', 'personNotDone'] as const) {
        expect(seen[n].effectsAfterA, `${n}: A's body stopped before its effect`).toBe(0);
      }
      expect(seen.personNotDone.extra!.settled, "declareInDoubtNotDone must accept the listed call").toBe(true);
    }, 300_000);

    // ── 1. RED today: an attempt whose outcome is in doubt ──
    it('A killed after its effect: a semantically same call in other words is asked about as unfinished, and does not run', () => {
      const s = seen.killedAfterEffect;
      expectAskedAsUnfinished(s.b, s.effectsAfterB, 'killed A');
    });
    it("A's body threw after its effect (an outcome question is open): a semantically same call is asked about as unfinished, and does not run", () => {
      const s = seen.threwAfterEffect;
      expectAskedAsUnfinished(s.b, s.effectsAfterB, 'thrown A');
    });

    // ── 2. RED today: an attempt still in its body, B from another process ──
    it('A still in its body in another process: a semantically same call is asked about as unfinished, and does not run', () => {
      const s = seen.inFlight;
      expectAskedAsUnfinished(s.b, s.effectsAfterB, 'in-flight A');
    });
    // ── 3. GREEN: the provisional record becomes today's final record on success ──
    it('after the in-flight A succeeds, a later repeat is asked with the words for a SUCCEEDED call', () => {
      const s = seen.inFlight;
      expect(s.extra!.a?.ok && s.extra!.a?.text === 'paid', `A must finish once released: ${show(s.extra!.a)}`).toBe(true);
      expect(s.extra!.effectsAfterC, 'the later repeat ran the body again').toBe(s.extra!.effectsBeforeC);
      expect(reasonOf(s.extra!.c), `C: ${show(s.extra!.c)}`).toMatch(SUCCEEDED_WORDS);
    });
    it('A succeeded: a semantically same call is asked with the words for a succeeded call, as on the base', () => {
      const s = seen.succeeded;
      expect(s.effectsAfterB, 'the repeat after a success ran the body again').toBe(1);
      expect(s.b?.interrupts?.length, show(s.b)).toBe(1);
      expect(reasonOf(s.b)).toMatch(SUCCEEDED_WORDS);
    });

    // ── 4. GREEN: settled as "did not run" → the provisional record is gone ──
    it('A threw ToolDidNotRunError: a semantically same call runs, with no question about A', () => {
      const s = seen.didNotRunError;
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 0, 'ToolDidNotRunError');
    });
    it("A threw and its recover() answered 'not done': a semantically same call runs, with no question about A", () => {
      const s = seen.recoverNotDone;
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 0, "recover() 'not done'");
    });
    it("A killed, a person answered 'it did not run', A never read again: a semantically same call runs, with no question about A", () => {
      const s = seen.personNotDone;
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 0, "a person's 'it did not run'");
    });

    // ── 5. GREEN: what must not change ──
    it('semantic layer off: nothing changes — the same call in other words runs, as today', () => {
      const s = seen.semanticOff;
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 1, 'semantic off');
    });
    it('semantically different work is not stopped by an unfinished attempt', () => {
      const s = seen.differentWork;
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 1, 'different work');
    });
    it('a byte-identical repeat of an unfinished attempt keeps its existing question, word for word', () => {
      const s = seen.byteIdentical;
      expect(s.effectsAfterB, 'the byte-identical repeat ran the body').toBe(1);
      expect(s.b?.interrupts?.length, show(s.b)).toBe(1);
      expect(reasonOf(s.b)).toBe(IDENTICAL_IN_FLIGHT);
    });
    it("another conversation keeps today's scope: the unfinished attempt does not stop it, as a finished one does not", () => {
      const ctl = seen.otherThreadControl;
      const s = seen.otherThread;
      // The control: a SUCCEEDED A in another conversation does not stop B (the layer answers "in this conversation").
      expectRanWithoutQuestion(ctl.b, ctl.effectsAfterB, 1, 'other thread, A succeeded (control)');
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 1, 'other thread, A killed');
    });
    it("another user in the same conversation keeps today's scope: the unfinished attempt is met as a finished one is", () => {
      expectSameScope(seen.otherUserControl, seen.otherUser, 'other user');
    });
  });
}

// ── In one process, on the in-memory journal: B arrives while A is still in its body ──
// A fake fix that only works on the stores or only across processes fails here; one that only works in one
// process fails the cells above.
describe('a semantic repeat of an unfinished attempt is asked about (in-memory, one process)', () => {
  const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
  const limits = { sideEffectDuplicates: { action: 'suspend' as const, scope: 'thread' as const, semantic: { embed, embedModelId: 'fake-embed', rules: true } } };
  const modelFor = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) =>
    countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));
  const run = (journal: InMemoryJournal, pay: any, runId: string, ref: string) =>
    runDurable({ journal, model: modelFor(runId, ref), tools: { pay }, limits, runId, prompt: 'pay', threadId: THREAD, resourceId: USER } as any);
  const result = (r: any) => ({ ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, needs: i.needs, reason: i.reason })) });

  /** A tool whose FIRST execution holds inside its body until released; `n` counts bodies that ran. */
  function holdingPay() {
    const st = { n: 0 };
    let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let holdFirst = true;
    const pay = gnlTool({
      description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
      execute: async () => { st.n++; if (holdFirst) { holdFirst = false; entered(); await released; } return { paid: true }; },
    } as any, { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as any);
    return { pay, st, inBody, release };
  }

  it('A still in its body in this process: a semantically same call is asked about as unfinished, and does not run', async () => {
    const journal = new InMemoryJournal();
    const h = holdingPay();
    const aDone = run(journal, h.pay, 'k12-mem-a', A_REF);
    await h.inBody;
    const b = result(await run(journal, h.pay, 'k12-mem-b', B_REF));
    const afterB = h.st.n;
    h.release();
    await aDone;
    expectAskedAsUnfinished(b, afterB, 'in-memory in-flight A');
  });

  it('once the in-flight A succeeds in this process, a later repeat is asked with the words for a SUCCEEDED call', async () => {
    const journal = new InMemoryJournal();
    const h = holdingPay();
    const aDone = run(journal, h.pay, 'k12-mem-p-a', A_REF);
    await h.inBody;
    h.release();
    const a = result(await aDone);
    expect(a.text, `A finishes once released: ${show(a)}`).toBe('paid');
    const c = result(await run(journal, h.pay, 'k12-mem-p-c', C_REF));
    expect(h.st.n, 'the later repeat ran the body again').toBe(1);
    expect(reasonOf(c), show(c)).toMatch(SUCCEEDED_WORDS);
  });

  for (const route of ['ToolDidNotRunError', "recover() 'not done'"] as const) {
    it(`A settled as "did not run" by ${route}: a semantically same call runs, with no question about A`, async () => {
      const journal = new InMemoryJournal();
      const { ToolDidNotRunError } = await import('../src/index.js');
      let n = 0; let first = true;
      const opts: Record<string, unknown> = { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } };
      if (route !== 'ToolDidNotRunError') opts.recover = async () => ({ done: false as const });
      const pay = gnlTool({
        description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
        execute: async () => {
          if (first) { first = false; if (route === 'ToolDidNotRunError') throw new ToolDidNotRunError('refused before charging'); throw new Error('connection reset'); }
          n++; return { paid: true };
        },
      } as any, opts as any);
      const a = result(await run(journal, pay, 'k12-mem-dnr-a', A_REF));
      expect(a.interrupts, `A's failure must be a plain failure handed to the model, not a question: ${show(a)}`).toEqual([]);
      const b = result(await run(journal, pay, 'k12-mem-dnr-b', B_REF));
      expectRanWithoutQuestion(b, n, 0, route);
    });
  }
});

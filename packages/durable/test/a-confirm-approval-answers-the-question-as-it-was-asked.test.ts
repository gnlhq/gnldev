// K-12, A7: an approval answers the question AS IT WAS ASKED. A `confirm` tool's duplicate B is asked while its twin
// A is still running; if A completes before the person answers, that approval must not run B (a second payment):
// the engine re-reads the twin, and B is asked again, this time with the duplicate warning. A twin that is still
// unfinished when B is asked is named as unfinished in the question.
//
// Read only through what a caller sees: B's results (text, interrupts, their reasons), the effect count.
// Every store: in-memory, SQLite, Postgres (GNL_PG_URL; skipped without it).
import { describe, it, expect } from 'vitest';
import { stepCountIs } from 'ai';
import { runDurable, user, ToolDidNotRunError } from '../src/index.js';
import { mintCallId } from '../src/call-identity.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { inProcessStore } from './semantic-in-doubt/in-process-store.js';
import { PG, THREAD, USER, A_REF, B_REF, reasonOf, show } from './semantic-in-doubt/harness.js';

const gid = (runId: string) => mintCallId(`call-${runId}`, runId, 0, 0);
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const limitsFor = (semantic: boolean) => ({ sideEffectDuplicates: { action: 'suspend' as const, scope: 'thread' as const, ...(semantic ? { semantic: { embed, embedModelId: 'fake-embed', rules: true as const } } : {}) } });
const result = (r: any) => ({ ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName, needs: i.needs, reason: i.reason })) });
const oneCall = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));

/** A `confirm` tool whose FIRST body holds until released; `st.n` counts bodies that ran. */
function holdingConfirm(firstEnds: 'succeeds' | 'did-not-run' = 'succeeds') {
  const st = { n: 0 };
  let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
  let release!: () => void; const released = new Promise<void>((r) => { release = r; });
  let holdFirst = true;
  const pay = {
    sideEffect: true, confirm: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
    execute: async () => {
      st.n++;
      if (holdFirst) { holdFirst = false; entered(); await released; if (firstEnds === 'did-not-run') { st.n--; throw new ToolDidNotRunError('the provider refused before charging'); } }
      return { paid: true };
    },
  };
  const until = (aDone: Promise<unknown>) => Promise.race([
    inBody,
    aDone.then((r) => { throw new Error(`setup: A's run ended without reaching its body: ${show(result(r))}`); }),
  ]);
  return { tools: { pay }, st, until, release };
}

const WARNING = /ALREADY COMPLETED/;
const UNFINISHED = /not (yet )?finished/i;
const MAY_HAVE_RUN = /may have run/i;
// K12-14: the question asked again over a twin known alive in its body says it "is running right now".
const RUNNING_NOW = /is running right now/i;

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  for (const semantic of [false, true]) {
    const bRef = semantic ? B_REF : A_REF; // the same work: byte-identical, or in other words
    const label = `${kind}, ${semantic ? 'semantic layer on, other words' : 'identical arguments'}`;
    const run = (store: { journal: any }, tools: any, runId: string, ref: string, extra: Record<string, unknown> = {}) =>
      runDurable({ journal: store.journal, model: oneCall(runId, ref), tools, limits: limitsFor(semantic), runId, prompt: 'pay', threadId: THREAD, resourceId: USER, caller: user(USER), stopWhen: stepCountIs(6), ...extra } as any);

    describe.skipIf(kind === 'pg' && !PG)(`A7 (${label})`, () => {
      /** A is approved and holds in its body; B is asked (its first turn). */
      async function aHoldsBAsked(store: { journal: any }, tag: string) {
        const h = holdingConfirm();
        const A = `k12-a7-${tag}-a`, B = `k12-a7-${tag}-b`;
        const first = result(await run(store, h.tools, A, A_REF));
        expect(first.interrupts[0]?.needs, `setup: A's own confirm question: ${show(first)}`).toBe('confirm');
        const aDone = run(store, h.tools, A, A_REF, { approvals: { [gid(A)]: true } });
        await h.until(aDone);
        const asked = result(await run(store, h.tools, B, bRef));
        return { h, A, B, aDone, asked };
      }

      it('an unfinished twin is named as unfinished in the question B is asked', async () => {
        const store = await inProcessStore(kind, 'a7');
        try {
          const { h, aDone, asked, B } = await aHoldsBAsked(store, 'u1');
          h.release(); await aDone;
          expect(h.st.n, `B must not have run unasked: ${show(asked)}`).toBe(1);
          expect(asked.interrupts.length, `B must be asked: ${show(asked)}`).toBe(1);
          expect(asked.interrupts[0]!.needs).toBe('confirm');
          const reason = reasonOf({ interrupts: asked.interrupts });
          expect(reason, `B's question must say the earlier attempt has not finished (${B})`).toMatch(UNFINISHED);
          expect(reason, 'B\'s question must say the earlier attempt may have run').toMatch(MAY_HAVE_RUN);
          expect(reason, 'the earlier attempt has not completed: the question must not say so').not.toMatch(WARNING);
        } finally { await store.close(); }
      }, 120_000);

      it('the twin completed after B was asked: an approval of that question does not run B; B is asked again, with the duplicate warning', async () => {
        const store = await inProcessStore(kind, 'a7');
        try {
          const { h, B, aDone, asked } = await aHoldsBAsked(store, 'c1');
          expect(asked.interrupts[0]?.needs, `setup: B's first question: ${show(asked)}`).toBe('confirm');
          h.release();
          const a = result(await aDone);
          expect(a.text, `setup: A completes: ${show(a)}`).toBe('paid');
          expect(h.st.n, 'setup: A ran once').toBe(1);
          // The person answers the question as it was asked — before A completed.
          const b = result(await run(store, h.tools, B, bRef, { approvals: { [gid(B)]: true } }));
          expect(h.st.n, `an approval of a question that no longer describes the situation ran a second payment: ${show(b)}`).toBe(1);
          expect(b.interrupts.length, `B must be asked again: ${show(b)}`).toBe(1);
          expect(b.interrupts[0]!.needs, show(b)).toBe('confirm');
          expect(reasonOf({ interrupts: b.interrupts }), `the new question must carry the duplicate warning: ${show(b)}`).toMatch(WARNING);
        } finally { await store.close(); }
      }, 120_000);

      // K12-10 (a), K12-13: an attempt running in this very process is known alive (the engine sees it in flight), on every store.
      it('K12-10 (a): the twin is unfinished and its holder is known alive: the approval does not run B; B is asked again, saying the earlier call is running now', async () => {
        const store = await inProcessStore(kind, 'a7');
        try {
          const { h, B, aDone, asked } = await aHoldsBAsked(store, 's1');
          expect(asked.interrupts[0]?.needs, `setup: B's question: ${show(asked)}`).toBe('confirm');
          const b = result(await run(store, h.tools, B, bRef, { approvals: { [gid(B)]: true } }));
          const during = h.st.n;
          h.release(); const a = result(await aDone);
          expect(during, `B ran on an approval beside its twin that is alive in its body: ${show(b)}`).toBe(1);
          expect(b.interrupts.length, `B must be asked again: ${show(b)}`).toBe(1);
          expect(b.interrupts[0]!.needs, show(b)).toBe('confirm');
          expect(reasonOf({ interrupts: b.interrupts }), `the new question must say the earlier call is running now: ${show(b)}`).toMatch(RUNNING_NOW);
          expect(reasonOf({ interrupts: b.interrupts }), 'K12-21: "is running right now", without "earlier"').not.toMatch(/running right now\s+earlier/i);
          expect(reasonOf({ interrupts: b.interrupts }), 'the earlier call has not completed: the question must not say so').not.toMatch(WARNING);
          expect(a.text, `setup: A completes: ${show(a)}`).toBe('paid');
          expect(h.st.n, 'A alone has paid').toBe(1);
        } finally { await store.close(); }
      }, 120_000);

      it('K12-1: the twin was settled "did not run" since the question: the approval stands and B runs', async () => {
        const store = await inProcessStore(kind, 'a7');
        try {
          const h = holdingConfirm('did-not-run');
          const A = `k12-a7-${kind}-${semantic}-nr-a`, B = `k12-a7-${kind}-${semantic}-nr-b`;
          const first = result(await run(store, h.tools, A, A_REF));
          expect(first.interrupts[0]?.needs, `setup: A's own confirm question: ${show(first)}`).toBe('confirm');
          const aDone = run(store, h.tools, A, A_REF, { approvals: { [gid(A)]: true } });
          await h.until(aDone);
          const asked = result(await run(store, h.tools, B, bRef));
          expect(asked.interrupts[0]?.needs, `setup: B's question: ${show(asked)}`).toBe('confirm');
          h.release();
          await aDone.catch(() => undefined); // A's body threw ToolDidNotRunError: the call is settled as not run
          const b = result(await run(store, h.tools, B, bRef, { approvals: { [gid(B)]: true } }));
          expect(b.text, `the twin did not run: the approval stands and B runs: ${show(b)}`).toBe('paid');
          expect(b.interrupts, show(b)).toEqual([]);
          expect(h.st.n, 'one effect: B\'s (A did not run)').toBe(1);
        } finally { await store.close(); }
      }, 120_000);

      it('K12-2: the question asked again carries a NEW approval identity; the old approval never lets B run, the new one does', async () => {
        const store = await inProcessStore(kind, 'a7');
        try {
          const { h, B, aDone, asked } = await aHoldsBAsked(store, 'id');
          const oldId = asked.interrupts[0]?.toolCallId;
          expect(oldId, `setup: B's first question names its approval identity: ${show(asked)}`).toBeTruthy();
          h.release(); await aDone;
          const again = result(await run(store, h.tools, B, bRef, { approvals: { [oldId!]: true } }));
          expect(h.st.n, `the old approval ran B: ${show(again)}`).toBe(1);
          const newId = again.interrupts[0]?.toolCallId;
          expect(again.interrupts.length, `B must be asked again: ${show(again)}`).toBe(1);
          expect(newId, `the new question needs a new approval identity (old: ${oldId}): ${show(again)}`).toBeTruthy();
          expect(newId, 'the re-asked question must not reuse the consumed identity').not.toBe(oldId);
          // The old approval, offered again, is spent: B still does not run.
          const stale = result(await run(store, h.tools, B, bRef, { approvals: { [oldId!]: true } }));
          expect(h.st.n, `the consumed approval ran B on a later turn: ${show(stale)}`).toBe(1);
          // The new approval — given to the question that carries the warning — runs B.
          const fresh = result(await run(store, h.tools, B, bRef, { approvals: { [newId!]: true } }));
          expect(fresh.text, `approving the re-asked question must run B: ${show(fresh)}`).toBe('paid');
          expect(h.st.n, 'A and B, one payment each').toBe(2);
        } finally { await store.close(); }
      }, 120_000);

      it('control: B asked after the twin completed carries the duplicate warning, and its approval runs B once', async () => {
        const store = await inProcessStore(kind, 'a7');
        try {
          const h = holdingConfirm();
          const A = `k12-a7-${kind}-${semantic}-ctl-a`, B = `k12-a7-${kind}-${semantic}-ctl-b`;
          const first = result(await run(store, h.tools, A, A_REF));
          expect(first.interrupts[0]?.needs, `setup: A's own confirm question: ${show(first)}`).toBe('confirm');
          h.release();
          const a = result(await run(store, h.tools, A, A_REF, { approvals: { [gid(A)]: true } }));
          expect(a.text, show(a)).toBe('paid');
          const asked = result(await run(store, h.tools, B, bRef));
          expect(asked.interrupts.length, show(asked)).toBe(1);
          expect(reasonOf({ interrupts: asked.interrupts }), show(asked)).toMatch(WARNING);
          const b = result(await run(store, h.tools, B, bRef, { approvals: { [gid(B)]: true } }));
          expect(b.text, `the approval of a question that was true must run B: ${show(b)}`).toBe('paid');
          expect(h.st.n, 'A and B, one payment each').toBe(2);
        } finally { await store.close(); }
      }, 120_000);
    });
  }
}

// K-12 control: an application that has NOT turned the semantic layer on sees no behaviour change.
//
// Two configurations — the duplicate check with no `semantic` key, and no duplicate check at all — over an earlier call A that
// has not finished (in its body) or has succeeded, in every in-process store. Asserted from what a caller sees:
//   - the same work in other words (B) runs, unasked, once (effects 2): there is no semantic layer to stop it;
//   - no semantic record of any kind is in the store afterwards (no `sem-` key, no "different work" record), neither
//     provisional nor final: the layer writes nothing where it is off;
//   - where the duplicate check is on, a byte-identical repeat of the unfinished A keeps today's question, word for word.
// The cells are green on `main` and on the K-1 tip; they stay green after K-12.
import { describe, it, expect } from 'vitest';
import { stepCountIs } from 'ai';
import { runDurable } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { inProcessStore } from './semantic-in-doubt/in-process-store.js';
import { PG, THREAD, USER, A_REF, B_REF, reasonOf, show, IDENTICAL_IN_FLIGHT } from './semantic-in-doubt/harness.js';

const result = (r: any) => ({ ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, needs: i.needs, reason: i.reason })) });
const oneCall = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));

function holding() {
  const st = { n: 0 };
  let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
  let release!: () => void; const released = new Promise<void>((r) => { release = r; });
  let holdFirst = true;
  const pay = {
    sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
    execute: async () => { st.n++; if (holdFirst) { holdFirst = false; entered(); await released; } return { paid: true }; },
  };
  const until = (aDone: Promise<unknown>) => Promise.race([inBody, aDone.then((r) => { throw new Error(`setup: A's run ended without reaching its body: ${show(result(r))}`); })]);
  return { tools: { pay }, st, until, release };
}

const CONFIGS: Array<[string, Record<string, unknown> | undefined]> = [
  ['the duplicate check on, no semantic layer', { sideEffectDuplicates: { action: 'suspend', scope: 'thread' } }],
  ['no duplicate check', undefined],
];

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  for (const [name, limits] of CONFIGS) {
    describe.skipIf(kind === 'pg' && !PG)(`semantic layer off (${kind}; ${name})`, () => {
      const go = (store: { journal: any }, h: { tools: any }, runId: string, ref: string) =>
        runDurable({ journal: store.journal, model: oneCall(runId, ref), tools: h.tools, ...(limits ? { limits } : {}), runId, prompt: 'pay', threadId: THREAD, resourceId: USER, stopWhen: stepCountIs(6) } as any);
      // The semantic records the store can hold, of any kind: a `sem` side row (provisional or final) in `call_claims`, and any
      // `semantic_pairs` row (a "different work" tombstone, a judge verdict). Both are read whole; the runs' own rows are
      // asserted to be there first, so an empty answer is a finding about the semantic rows, not about the read.
      const semanticRows = async (store: { journal: any }, runs: number) => {
        const e: any = engineOf((await scopeOf(store.journal, 'k12-off')).store);
        const all = async (table: string): Promise<Array<Record<string, unknown>>> => e.family === 'sql' ? (await e.query(`SELECT * FROM ${e.dialect.table(table)}`, [])).rows : await e.coll(table).find({}).toArray();
        expect((await all('runs')).length, 'setup: the runs are on the store').toBe(runs);
        return [...(await all('call_claims')).filter((r) => r.kind === 'sem').map((r) => ({ table: 'call_claims', kind: r.kind })), ...(await all('semantic_pairs')).map((r) => ({ table: 'semantic_pairs', kind: r.kind }))];
      };

      it('the same work in other words runs unasked while the earlier call is unfinished; nothing semantic is stored', async () => {
        const store = await inProcessStore(kind, 'off');
        try {
          const h = holding();
          const aDone = go(store, h, 'k12-off-a', A_REF);
          await h.until(aDone);
          const b = result(await go(store, h, 'k12-off-b', B_REF));
          const afterB = h.st.n;
          h.release(); await aDone;
          expect(b.interrupts, `B must not be asked where the semantic layer is off: ${show(b)}`).toEqual([]);
          expect(b.text).toBe('paid');
          expect(afterB, "B's body ran").toBe(2);
          expect(await semanticRows(store, 2), 'no semantic record of any kind where the layer is off').toEqual([]);
        } finally { await store.close(); }
      }, 120_000);

      it('the same work in other words runs unasked after the earlier call succeeded; nothing semantic is stored', async () => {
        const store = await inProcessStore(kind, 'off');
        try {
          const h = holding(); h.release();
          await go(store, h, 'k12-off2-a', A_REF);
          const b = result(await go(store, h, 'k12-off2-b', B_REF));
          expect(b.interrupts, show(b)).toEqual([]);
          expect(h.st.n, 'A and B, one body each').toBe(2);
          expect(await semanticRows(store, 2), 'no semantic record of any kind where the layer is off').toEqual([]);
        } finally { await store.close(); }
      }, 120_000);

      if (limits) {
        it('a byte-identical repeat of the unfinished call keeps today\'s question, word for word', async () => {
          const store = await inProcessStore(kind, 'off');
          try {
            const h = holding();
            const aDone = go(store, h, 'k12-off3-a', A_REF);
            await h.until(aDone);
            const b = result(await go(store, h, 'k12-off3-b', A_REF));
            const afterB = h.st.n;
            h.release(); await aDone;
            expect(afterB, `B's body must not have run: ${show(b)}`).toBe(1);
            expect(reasonOf({ interrupts: b.interrupts }), show(b)).toBe(IDENTICAL_IN_FLIGHT);
          } finally { await store.close(); }
        }, 120_000);
      }
    });
  }
}

// K-12 K12-34 (Y1 of the third verification, scenario 2): TWO COMPLETED TWINS DO NOT KEEP AN APPROVAL FROM RUNNING.
//
// P1 ('Order 0042') completed; P2 ('ORDER 0042 ', the same order, approved deliberately over P1) completed too. B ('order 42',
// other words) is asked: under a `confirm` tool, the confirm question with the duplicate warning; without it, the semantic gate's
// own question. The person approves every question B is shown. Both twins really completed; nothing changes while the person
// answers. B runs exactly once — after at most one re-ask (for the twin B's first question did not name). Before the fix each
// approval found "the other" twin and asked again, without end: no way to have the work done.
//
// In-process; the in-memory journal, SQLite, and Postgres with GNL_PG_URL.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { stepCountIs } from 'ai';
import { runDurable, resumeRun, user, gnlTool } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { inProcessStore, type InProc } from './semantic-in-doubt/in-process-store.js';
import { PG } from './semantic-in-doubt/harness.js';

const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const limits = { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true } } };
const brief = (r: any) => JSON.stringify({ text: r?.text, q: (r?.interrupts ?? []).map((i: any) => [i.toolCallId, String(i.reason).slice(0, 160)]) });
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const MAX_APPROVALS = 6;

for (const kind of ['memory', 'sqlite', 'pg'] as InProc[]) {
  describe.skipIf(kind === 'pg' && !PG)(`two completed twins do not keep an approval from running (${kind})`, () => {
    for (const confirm of [true, false]) {
      const asker = confirm ? 'the confirm question' : "the semantic gate's own question";
      it(`K12-34 under ${asker}: B approved at every question runs exactly once, after at most one re-ask`, { timeout: 120_000 }, async () => {
        const store = await inProcessStore(kind, 'k12t5c');
        const journal = store.journal;
        const ran: string[] = [];
        const pay = gnlTool({ description: 'pay', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: async ({ ref }: any) => { ran.push(ref); return { paid: true }; } } as any,
          { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, ...(confirm ? { confirm: true } : {}) } as any);
        const model = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));
        const start = (runId: string, ref: string) => runDurable({ journal, model: model(runId, ref), tools: { pay }, limits, runId, prompt: 'pay', threadId: 'th-t5', resourceId: 'u-t5', caller: user('u-t5'), stopWhen: stepCountIs(6) } as any);
        const resume = (runId: string, ref: string, approvals: Record<string, boolean>) => resumeRun(runId, { journal, model: model(runId, ref), tools: { pay }, limits, approvals, caller: user('u-t5'), stopWhen: stepCountIs(6) } as any);
        const runToEnd = async (runId: string, ref: string) => {
          let r: any = await start(runId, ref);
          for (let i = 0; i < 3 && r?.interrupts?.length; i++) r = await resume(runId, ref, { [r.interrupts[0].toolCallId]: true });
          return r;
        };
        try {
          const p1 = await runToEnd('P1', 'Order 0042');
          const p2 = await runToEnd('P2', 'ORDER 0042 ');
          expect(ran, `setup: both twins completed: P1 ${brief(p1)} P2 ${brief(p2)}`).toEqual(['Order 0042', 'ORDER 0042 ']);
          let b: any = await start('B', 'order 42');
          const trail: string[] = [`B ${brief(b)}`];
          expect(b?.interrupts?.[0]?.reason, `setup: B is asked, naming a completed twin: ${brief(b)}`).toMatch(COMPLETED);
          const seen = new Set<string>([b.interrupts[0].toolCallId]);
          let reasks = 0;
          for (let i = 0; i < MAX_APPROVALS && b?.interrupts?.length; i++) {
            b = await resume('B', 'order 42', { [b.interrupts[0].toolCallId]: true });
            trail.push(brief(b));
            if (!b?.interrupts?.length) break;
            expect(ran.filter((x) => x === 'order 42'), `B's body ran though the turn ended on a question:\n${trail.join('\n')}`).toEqual([]);
            expect(seen.has(b.interrupts[0].toolCallId), `the re-asked question has a new identity:\n${trail.join('\n')}`).toBe(false);
            seen.add(b.interrupts[0].toolCallId); reasks++;
          }
          expect(ran.filter((x) => x === 'order 42').length, `B never ran though the person approved every question:\n${trail.join('\n')}`).toBe(1);
          expect(b?.text, `B's run finished:\n${trail.join('\n')}`).toBe('paid');
          expect(reasks, `at most one re-ask (the twin the first question did not name):\n${trail.join('\n')}`).toBeLessThanOrEqual(1);
        } finally { await store.close(); }
      });
    }
  });
}

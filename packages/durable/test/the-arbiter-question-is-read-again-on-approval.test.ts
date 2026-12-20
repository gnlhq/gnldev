// K-12 round 4 (K12-29, K12-16): the semantic gate's ARBITER arm (a gray candidate a qualified judge model called "the same")
// carries its twin like every other question, and is read again when the approval arrives.
//
// A ('coupon code invalid') is in its body in this process. B ('discount code not working': other identity, a gray pair the judge
// calls SAME) is asked through the arbiter arm while A is unfinished. Then:
//   completed  A completes before B's approval: the twin completed since the question → B does not run; asked again (new identity),
//              with the words for work that completed.
//   alive      A is still in its body when B's approval arrives (its holder known alive: the same process) → B does not run; asked
//              again, "is running right now".
//
// In-memory journal; SQLite and Postgres (GNL_PG_URL) in this process too.
import { describe, it, expect } from 'vitest';
import { stepCountIs } from 'ai';
import { runDurable } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { inProcessStore } from './semantic-in-doubt/in-process-store.js';
import { PG } from './semantic-in-doubt/harness.js';

const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const limits = { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed', rules: true, judge: {
  complete: async () => 'SAME', judgeModelId: 'jm',
  qualification: { v: 1 as const, fixtureSetId: 'fx', judgeModelId: 'jm', judgePromptVersion: '1', paraphraseRecall: 0.9, nearMissFp: 0.02, paraphrasePairs: 20, nearMissAnswered: 20, passedAt: Date.now() },
} } } };
const oneCall = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));
const go = (journal: any, tools: any, runId: string, ref: string, approvals?: Record<string, boolean>) =>
  runDurable({ journal, model: oneCall(runId, ref), tools, limits, runId, prompt: 'pay', threadId: 'th-j', resourceId: 'uj', stopWhen: stepCountIs(6), ...(approvals ? { approvals } : {}) } as any);
const brief = (r: any) => JSON.stringify({ text: r?.text, q: (r?.interrupts ?? []).map((i: any) => [i.toolCallId, String(i.reason).slice(0, 160)]) });
const UNFINISHED = /not (yet )?finished/i;
const RUNNING_NOW = /is running right now/i;
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`the arbiter arm's question is read again on approval (${kind})`, () => {
    for (const end of ['completed', 'alive'] as const) {
      it(`K12-29: B asked through the arbiter about an unfinished A; A is ${end} when the approval arrives — B does not run, it is asked again`, { timeout: 60_000 }, async () => {
        const store = await inProcessStore(kind, 'k12r4j');
        const journal = store.journal;
        const st = { ran: [] as string[] };
        let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
        let release!: () => void; const released = new Promise<void>((r) => { release = r; });
        let first = true;
        const tools = { pay: { sideEffect: true, semanticIdentity: { keys: ['ref'], describe: () => 'pay' }, execute: async ({ ref }: any) => { st.ran.push(ref); if (first) { first = false; entered(); await released; } return { paid: true }; } } };
        try {
          const aDone = go(journal, tools, 'A', 'coupon code invalid');
          await inBody;
          const b1: any = await go(journal, tools, 'B', 'discount code not working');
          expect(b1.interrupts?.length, `setup: B is asked through the arbiter: ${brief(b1)}`).toBe(1);
          expect(b1.interrupts[0].reason, `setup: the question says A has not finished (or is running): ${brief(b1)}`).toMatch(new RegExp(`${UNFINISHED.source}|${RUNNING_NOW.source}`, 'i'));
          if (end === 'completed') { release(); await aDone; }
          const b2: any = await go(journal, tools, 'B', 'discount code not working', { [b1.interrupts[0].toolCallId]: true });
          const ran = [...st.ran];
          if (end === 'alive') { release(); await aDone; }
          expect(ran, `B ran on an approval of a question about an unfinished twin that is now ${end}: ${brief(b2)}`).toEqual(['coupon code invalid']);
          expect(b2.interrupts?.length, `B is asked again: ${brief(b2)}`).toBe(1);
          expect(b2.interrupts[0].toolCallId, 'under a new identity').not.toBe(b1.interrupts[0].toolCallId);
          expect(b2.interrupts[0].reason, `the new question says what A is now (${end}): ${brief(b2)}`).toMatch(end === 'completed' ? COMPLETED : RUNNING_NOW);
        } finally { release(); await store.close(); }
      });
    }
  });
}

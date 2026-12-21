// K-7b — the agent and workflows that wrote `fixtures/base-2cf7b992.db`, shared by the generator and the test so
// the test replays the same definitions the records were written with.
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createMockModel, finalTextResult } from '../mock.js';

export const BASE = {
  commit: '2cf7b9923d3429f72a7ec712fd58f5a0220f246f', // 0.18.0 (7cfef901) + K-7a; K-7a changed neither fingerprint
  agentRun: 'base-agent-1',
  agentPrompt: 'K7B-BASE-PROMPT-A book a table for two',
  agentAnswer: 'BASE-ANSWER#1',
  wfDone: 'base-wf-1',
  wfWaiting: 'base-wf-wait',
  wfInput: { amount: 100, note: 'K7B-BASE-WF-NOTE' },
} as const;

/** A model whose n-th real call answers BASE-ANSWER#n. */
export function baseModel(state: { calls: number }) {
  return createMockModel(async () => { state.calls++; return finalTextResult(`BASE-ANSWER#${state.calls}`); });
}

/** `charge` runs its body once per real execution (counted); the waiting one stops at `approve` first. */
export function baseWorkflows(state: { charges: number }) {
  const charge = step('charge', async (i: { amount: number }) => { state.charges++; return { charged: i.amount }; });
  return {
    pay: workflow<{ amount: number; note?: string }>().then(charge),
    payAfterApproval: workflow<{ amount: number; note?: string }>().then(waitForResume('approve')).then(step('charge', async (i: unknown) => { state.charges++; return { charged: 'approved', i }; })),
  };
}

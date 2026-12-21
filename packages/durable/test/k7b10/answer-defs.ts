// K-7b B64 — the agent and the requests behind `fixtures/base-answered-2cf7b992.db`, shared by the generator (base
// code) and the tests (tip code). A run asks a confirm question; the answer is sent (a) with the SAME content as the
// run's recorded input, or (b) with a GROWN body (the chat-client shape, as in faz4-critical K18).
import { z } from 'zod';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

export const ANSWER = {
  sameRun: 'base-answer-same',
  grownRun: 'base-answer-grown',
  first: [{ role: 'user', content: 'K7B10 book a table' }],
  grown: [{ role: 'user', content: 'K7B10 book a table' }, { role: 'assistant', content: 'May I book slot 9?' }],
} as const;

export function answerRig() {
  const st = { booked: 0 };
  const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'call_0', { slot: 9 }) : finalTextResult('Booked.')));
  const tools = { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true as const, execute: async () => { st.booked++; return { ok: 1 }; } } };
  return { st, model, tools };
}

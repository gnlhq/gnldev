// K-7b B82 — the plain-WorkflowLike sentence, checked by meaning (positively).
import { expect } from 'vitest';

const freshExample = (message: string, id: string) => {
  const ex = [...message.matchAll(/runId\s*[:=]\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
  expect(ex.some((v) => v !== id), `an example with a fresh runId (found ${JSON.stringify(ex)})`).toBe(true);
};

/** B82: "this workflow receives the new input and decides itself what to do with it. To start fresh, use a new runId, e.g. …" */
export function expectPlainSentence(message: string, id: string): void {
  expect(message, 'B82: "this workflow receives the new input"').toMatch(/\breceives the new input\b/i);
  expect(message, 'B82: "and decides itself what to do with it"').toMatch(/\bdecides itself what to do with it\b/i);
  expect(message, 'B82: "To start fresh, use a new runId"').toMatch(/\bto start fresh\b[\s\S]{0,30}\buse a new runId\b/i);
  freshExample(message, id);
  expect(message, 'B82: no claim about recorded steps (that is the engine workflow\'s sentence)').not.toMatch(/\bcontinues from its recorded steps\b|\bsteps already recorded\b|\breturns its recorded output\b/i);
}

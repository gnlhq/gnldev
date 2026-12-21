// K-7b B75 — the one sentence for a workflow run that had not finished, checked by meaning (shared by the B75 cells).
import { expect } from 'vitest';

/** The B75 sentence, by meaning. */
export function expectNotFinishedSentence(message: string, id: string): void {
  expect(message, 'B75: "A workflow continues from its recorded steps"').toMatch(/\bcontinues from its recorded steps\b/i);
  expect(message, 'B75: "steps already recorded keep their results"').toMatch(/\bsteps already recorded keep their results\b/i);
  expect(message, 'B75: "steps that had not completed may run with the new input"').toMatch(/\bsteps that had not completed may run with the new input\b/i);
  expect(message, 'B75: "To start fresh with new input, use a new runId"').toMatch(/\bto start fresh with new input, use a new runId\b/i);
  const ex = [...message.matchAll(/runId\s*[:=]\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
  expect(ex.some((v) => v !== id), `B75: an example with a fresh runId (found ${JSON.stringify(ex)})`).toBe(true);
  expect(message, 'B75: it never says which steps ran or took the input (B68/B73/B74 withdrawn)').not.toMatch(/\bran with it\b|\breplayed from its record\b|\bsteps that ran in this call\b|\bran no step\b|\bnew input was (not )?used\b|\b\d+\s+steps?\s+ran\b|\bfirst step will run\b/i);
  expect(message, 'B75: a run not finished is not told it returns its recorded output').not.toMatch(/\breturns its recorded output\b/i);
}


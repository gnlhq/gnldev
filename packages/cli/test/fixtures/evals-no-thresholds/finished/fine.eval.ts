// A suite with NO thresholds in which every case finishes (even with a low score): it still passes.
import { defineEval, contains } from '@gnldev/evals';

export default defineEval({
  dataset: { id: 'fine', cases: [{ id: 'c1', input: 'a' }, { id: 'c2', input: 'b' }] },
  run: async (input: string) => `out:${input}`,
  scorers: [contains('nothing-like-this')],
});

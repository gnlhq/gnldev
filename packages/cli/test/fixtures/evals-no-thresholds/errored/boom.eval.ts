// A suite with NO thresholds in which every case throws.
import { defineEval, contains } from '@gnldev/evals';

export default defineEval({
  dataset: { id: 'boom', cases: [{ id: 'c1', input: 'a' }, { id: 'c2', input: 'b' }] },
  run: async (): Promise<string> => { throw new Error('model unreachable'); },
  scorers: [contains('x')],
});

// `gnl eval` loads @gnldev/evals from the project and hands it to evalCore (`evals`), so evalCore with a
// stand-in `evals` is the level where the installed version can be substituted honestly. The stand-in is
// an older @gnldev/evals: its checkEvalThresholds needs thresholds (Object.entries) and ignores cases
// that did not finish. The exit decision must still be the same.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import * as Evals from '@gnldev/evals';
import { evalCore } from '../src/commands/eval.js';

const FIX = join(__dirname, 'fixtures', 'evals-no-thresholds');
const boom = join(FIX, 'errored', 'boom.eval.ts');
const fine = join(FIX, 'finished', 'fine.eval.ts');
const OLD = { ...Evals, checkEvalThresholds: (_r: unknown, t: Record<string, unknown>) => { Object.entries(t); return { pass: true, failures: [] }; } } as unknown as typeof Evals;

const listed = (o: { failures: Array<{ caseId?: string }> }) => o.failures.map((f) => f.caseId);

describe('the exit decision does not depend on the installed evals', () => {
  for (const [name, evals] of [['an older evals', OLD], ['the current evals', Evals]] as const) {
    it(`${name}: a suite with no thresholds and errored cases fails and names each case exactly once`, async () => {
      const { outcomes, pass } = await evalCore({ files: [boom], evals, invocation: 't' });
      expect(pass).toBe(false);
      expect(outcomes[0]!.error).toBeUndefined();
      expect(outcomes[0]!.failures).toEqual([
        { scorer: '*', rule: 'case-error', caseId: 'c1', reason: 'model unreachable' },
        { scorer: '*', rule: 'case-error', caseId: 'c2', reason: 'model unreachable' },
      ]);
      expect(listed(outcomes[0]!)).toEqual(['c1', 'c2']);
    });

    it(`${name}: a suite whose cases all finished passes`, async () => {
      const { outcomes, pass } = await evalCore({ files: [fine], evals, invocation: 't' });
      expect(pass).toBe(true);
      expect(outcomes[0]!.failures).toEqual([]);
    });
  }
});

// K2-11 (decision K-2, round 3): a sub-agent's protections come from its parent RUN's record — the limits and
// protections the parent was born with — tightened by the child's own options; never from the options of the call
// that happens to run in this process.
//
// The case that breaks it: the parent is born with a limit, its first step asks for the sub-agent, and the process
// dies before the sub-agent's run is born. A second process with NO limits of its own takes the parent over and
// begins the sub-agent from the options IT holds (the takeover's), not from the parent's record. Measured on
// e174197b (k2-dogrulama-1.md Y1): 8 side effects (the sub-agent's maxSteps) where the same run alone makes 2.
//
// Real things: two OS processes (fixtures/k2-limits-node.ts, K2_SUB=1), SIGKILL of the exact pid at a named journal
// write, a real SQLite file and a real Postgres database (GNL_PG_URL). The sub-agent's model never stops asking for a
// side-effecting tool; the side effect is one line in a file outside the database. The rule measured is the one
// every K-2 cell uses (K2-8): never more side effects than the same run makes alone, measured in the same test.
import { describe, it, expect } from 'vitest';
import { PG_BASE, crashThenTakeover, undisturbed } from './detached/k2-limits.js';

const SUB = { K2_SUB: '1' };
// Two points where the parent's first model step is recorded and the sub-agent is not yet born: the step's claim
// (putIfAbsent) and its answer (putIfMatch). The sub-agent's own keys are `agent:r1:…`, so they never match these.
const BEFORE_CHILD = ['steps.recordPartialCopy@0:1:after', 'steps.answerModelStep@0:1:after'];
// maxTokens: the fixture's step reports 10 + 5 tokens, so 40 lets the run alone make one side effect.
const CELLS: Array<[string, Record<string, unknown>]> = [['maxToolCalls: 2', { maxToolCalls: 2 }], ['maxTokens: 40', { maxTokens: 40 }]];

for (const kind of ['sqlite', 'postgres'] as const) {
  const gate = it.skipIf(kind === 'postgres' && !PG_BASE);
  describe(`a sub-agent born after a takeover is held to its parent run's recorded limits (${kind})`, () => {
    for (const [name, limits] of CELLS) {
      for (const crashStore of BEFORE_CHILD) {
        gate(`parent born with ${name}, killed at '${crashStore}' before the sub-agent is born, taken over by a process with no limits: no more side effects than the run alone`, { timeout: 120_000 }, async () => {
          const alone = await undisturbed({ perCall: { limits }, envA: SUB, kind });
          expect(alone.effects, 'the run alone is stopped by its limit (the baseline)').toBeGreaterThan(0);
          expect(alone.effects, 'the run alone is stopped by its limit before the sub-agent\'s own maxSteps (8)').toBeLessThan(8);
          const o = await crashThenTakeover({ perCall: { limits }, crashStore, envA: SUB, envB: SUB, kind });
          expect(o.killed, 'the first process died at the named point').toBe(true);
          expect(o.carriedWhenTaken, 'there was a run for the second process to take over').toBe(true);
          expect(o.effects, `side effects after the takeover (the run alone made ${alone.effects}; limits ${JSON.stringify(limits)} recorded with the parent)`).toBeLessThanOrEqual(alone.effects);
        });
      }
    }
  });
}

// K2-20 (a) (decision K-2, round 4; the K2-11 rule on another path): a sub-agent born after an approval that was
// answered in ANOTHER process is held to its parent RUN's record — the limits the parent was born with — never to
// the options of the call that carried the approval.
//
// The scenario: the parent agent's first call (`gate`) waits for a person; only its NEXT step delegates to the
// sub-agent, whose model never stops asking for a side-effecting tool. The first process begins the run with a
// limit and the run parks on the question; that process is then killed with SIGKILL (exact pid). The answer reaches
// a second process with NO limits of its own, through a call that names no limits (as a door passes an approval).
// The sub-agent is born in that second process.
//
// The rule measured is the one every K-2 cell uses (K2-8): never more side effects than the same run makes alone,
// measured in the same test — the same run, approved in the process that began it, the limits named again.
//
// Real things: two OS processes (fixtures/k2-limits-node.ts, K2_SUB=1 K2_SUB_GATE=1), SIGKILL of the exact pid, a
// real SQLite file and a real Postgres database (GNL_PG_URL). The side effect is one line in a file outside the
// database; the gate itself writes none.
import { describe, it, expect, afterEach } from 'vitest';
import { PG_BASE, Rig, RUN, callIdOf, post, carried, waitFor, untilEnded, effectCount, linesOf, type Node } from './detached/k2-limits.js';

const SUB = { K2_SUB: '1', K2_SUB_GATE: '1', K2_SWEEP_MS: '200' };
// The fixture's step reports 10 + 5 tokens: the parent's two steps take 30, so 60 leaves the sub-agent two.
const CELLS: Array<[string, Record<string, unknown>]> = [['maxToolCalls: 3', { maxToolCalls: 3 }], ['maxTokens: 60', { maxTokens: 60 }]];
const APPROVE = { [callIdOf('g0')]: true };

const rig = new Rig();
afterEach(() => rig.done());

const parked = (n: Node) => waitFor(async () => !(await carried(n)), 20_000, 'the run to wait for its gate to be approved');

for (const kind of ['sqlite', 'postgres'] as const) {
  const gate = it.skipIf(kind === 'postgres' && !PG_BASE);
  describe(`a sub-agent born after an approval answered in another process is held to its parent run's limits (${kind})`, () => {
    for (const [name, limits] of CELLS) {
      gate(`parent born with ${name}, parked on its gate, its process SIGKILLed; the approval reaches a process with no limits and names none: no more side effects than the run alone`, { timeout: 120_000 }, async () => {
        // The run alone: begun and approved in the same process, the limits named again with the approval.
        const s0 = rig.store(kind);
        const a0 = await rig.node(s0, SUB);
        await post(a0, '/run', { runId: RUN, limits });
        await parked(a0);
        await post(a0, '/run', { runId: RUN, limits, approvals: APPROVE });
        await untilEnded(a0, 'the run alone to end');
        const alone = effectCount(s0);
        expect(alone, 'the run alone is stopped by its limit (the baseline)').toBeGreaterThan(0);
        expect(alone, "the run alone is stopped before the sub-agent's own maxSteps (8)").toBeLessThan(8);

        const s = rig.store(kind);
        const a = await rig.node(s, SUB);
        await post(a, '/run', { runId: RUN, limits });
        await parked(a);
        expect(effectCount(s), 'nothing ran before the approval').toBe(0);
        a.kill('SIGKILL');
        await a.exited;
        const b = await rig.node(s, SUB);
        const answered = await post(b, '/run', { runId: RUN, approvals: APPROVE });
        await untilEnded(b, 'the run to end after the approval');
        const subSteps = linesOf(`${s.effects}.modelcalls`).length;
        console.log(`[K2-20a ${kind}] ${name}: alone ${alone}, after the approval in another process ${effectCount(s)}`);
        expect(effectCount(s), `side effects after the approval in the other process (the run alone made ${alone}; limits ${JSON.stringify(limits)} recorded with the parent; approval answered ${answered.status}; ${subSteps} model steps)`).toBeLessThanOrEqual(alone);
        expect(effectCount(s), 'the sub-agent was born and ran after the approval').toBeGreaterThan(0);
      });
    }
  });
}

// Scoping the sub-agent runId to its parent changed the SHAPE of a key that two subsystems re-derive
// rather than observe: limits.ts sums a sub-run's cost into the parent's ceiling, and retention.ts
// cascades a purge into it. Both now look for `agent:<parentRunId>:<toolCallId>`.
//
// A journal written before that change holds the bare `agent:<toolCallId>`. If the derivation sites
// only knew the new shape, an existing deployment would silently stop counting sub-agent spend toward
// its budget (the limit-BREACH direction) and stop purging sub-agent PII (a GDPR obligation, missed
// quietly). So both sites check both shapes; this pins that, because a comment cannot fail.
import { describe, it, expect } from 'vitest';
import { runDurable, runKeys, purgeRun, RunLimitExceededError } from '../src/index.js';
import { STAFF } from '../src/run-identity.js';
import { streamFromGenerate } from './mock.js';
import { upgraded018 } from './store-seed.js';
import { stampFormat } from '../src/format.js';

const usage = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };

function plainModel() {
  return {
    specificationVersion: 'v2', provider: 'scripted', modelId: 'plain', supportedUrls: {},
    doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }),
    doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); },
  } as any;
}

/**
 * A request 0.18 started, as the upgrade carries it. CHANGELOG: "A run's limits count only what the store counted ... the journal
 * keys `<runId>:proc:__gnl_limits_counters` and `__gnl_limits_state` ... and the walk of registered sub-runs are gone ... A request
 * started by 0.18 is counted from the total `gnl upgrade` carries onto the store." The 0.18 request total already holds the
 * sub-agent's spend, so the carried total is what the ceiling reads.
 */
async function legacyRequestWorld(parentRunId: string, tokens: number) {
  return upgraded018(async (j) => {
    await j.put(runKeys.input(parentRunId), stampFormat({ prompt: 'go' }));
    await j.incrBy(`${parentRunId}:proc:__gnl_limits_request`, { created: 1, totalTokens: tokens, costUsd: 0, succeededToolCalls: 0 });
  });
}

describe('a journal written before sub-agent runIds were parent-scoped', () => {
  it("still counts the tokens a 0.18 request had spent (a sub-agent's among them) toward the parent's ceiling", async () => {
    // 500 tokens already spent by the request (a sub-agent's among them) in 0.18's total; the parent's own step adds 10.
    const { journal } = await legacyRequestWorld('legacy-cost', 500);

    await expect(
      runDurable({
        runId: 'legacy-cost', caller: STAFF, journal, model: plainModel(), prompt: 'go',
        limits: { maxTokens: 100 },
      } as any),
    ).rejects.toBeInstanceOf(RunLimitExceededError);
  });

  it('still cascades a purge into the legacy nested journal', async () => {
    // A 0.18 store: the parent's tool entry names the toolCallId; the child journal sits under the OLD shape. The
    // upgrade moves both onto the store once, and the purge (the engine, reading only the store) cascades into the child.
    const parent = 'legacy-purge';
    const { journal } = await upgraded018(async (j) => {
      await j.put(runKeys.input(parent), stampFormat({ prompt: 'go' }));
      await j.put(runKeys.tool(parent, 'old-call'), { status: 'succeeded', output: { text: 'x' } });
      await j.put(runKeys.model(`agent:old-call`, 0), { content: ['sub-agent PII'] });
    });

    const child = () => journal.readRun('agent:old-call');
    expect((await child()).length).toBeGreaterThan(0);
    await purgeRun(journal, parent);
    expect(await child(), 'legacy child must not be left behind').toEqual([]);
  });
});

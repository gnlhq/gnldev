// A parent's ceiling must keep seeing a sub-agent's spend as the sub-agent works.
//
// The request's tokens and cost are the store's `request_totals` (the parent's model steps and every sub-agent's, each
// written once, in the step's own transaction); `enforceStepLimits` reads that one total on every model step. There is
// no per-sub-run probe (the old walk over `subRunIds` and its miss-cache are gone), so what is guarded here is the
// other half: a total that is read again on a later step must not be frozen at what it was the first time — a ceiling
// that stops rising while the spend does. (That the work per step does not grow with the step count is
// limits-perf.test.ts.) Nothing in the suite covered a growing sub-agent between two checks of ONE run's steps.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, RunLimitExceededError } from '../src/index.js';
import { enforceStepLimits } from '../src/limits.js';
import { admitIn, STAFF } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { seedRun, modelRecord } from './store-seed.js';
import { streamFromGenerate } from './mock.js';

const NESTED = 'sub-1';
/** The sub-agent's attempt epoch, by its parent. */
const epochs = new Map<string, number>();

/** A parent run, and a sub-agent of it (the parent's request) that spent `tokens` in its model step `step`, written as the engine writes it. */
async function sub(journal: object, parentRunId: string, tokens: number, step = 0): Promise<void> {
  const s = await scopeOf(journal, 'sub');
  await seedRun(journal, parentRunId);
  if (step === 0) epochs.set(parentRunId, (await admitIn(journal, { runId: NESTED, caller: STAFF, kind: 'agent', newRun: true, parentRunId, requestRootId: parentRunId } as never)).attemptEpoch);
  const epoch = epochs.get(parentRunId)!;
  const holdId = `seed-${NESTED}-${step}`;
  await s.store.steps.claimModelStep({ ...s.at, runId: NESTED, step, attemptEpoch: epoch, holdId } as never);
  await s.store.steps.answerModelStep({ ...s.at, runId: NESTED, step, holdId, attemptEpoch: epoch, claimNo: 1, record: modelRecord(tokens), spend: { costUsd: '0', inputTokens: tokens / 2, outputTokens: tokens / 2 } } as never);
}

describe('sub-run cost summing', () => {
  it('sees a sub-agent that GROWS between two steps', async () => {
    // The invariant a read total must not break. A sub-agent suspended for approval, or simply still
    // being read on a later step, has spend that keeps moving; freezing it at whatever it was the first
    // time would give the parent a ceiling that stops rising while the spend does.
    const journal = new InMemoryStorage().runs;
    await sub(journal, 'grow-1', 10);

    // Under the ceiling on the first check.
    await expect(
      enforceStepLimits(journal as never, 'grow-1', { maxTokens: 1000 } as never, {}, 'grow-1'),
    ).resolves.toBeUndefined();

    // The sub-agent keeps working.
    await sub(journal, 'grow-1', 5000, 1);

    await expect(
      enforceStepLimits(journal as never, 'grow-1', { maxTokens: 1000 } as never, {}, 'grow-1'),
      'the sub-agent grew past the ceiling and the parent did not notice',
    ).rejects.toBeInstanceOf(RunLimitExceededError);
  });

  it('still counts a sub-run present from the very first check', async () => {
    // A real sub-agent is counted on step one, not skipped and never looked at again.
    const journal = new InMemoryStorage().runs;
    await sub(journal, 'hit-1', 5000);

    await expect(
      enforceStepLimits(journal as never, 'hit-1', { maxTokens: 1000 } as never, {}, 'hit-1'),
      'a sub-run with spend already on the store was not counted at all',
    ).rejects.toBeInstanceOf(RunLimitExceededError);
  });
});

// The same invariant through the real API, not hand-seeded keys.
//
// run-limits.test.ts already pins that a sub-agent's spend counts toward the parent's ceiling, but it
// fires on the step immediately after the hand-off — the FIRST read of the nested counter, where a
// cache cannot show up yet. That is why an over-eager cache passed it. Here the parent keeps working
// for several more steps first, so the nested counter has to be read again after the miss-cache has
// been populated by the parent's own noop calls.
describe('fan-out spend after the parent keeps working', () => {
  it('the sub-agent\'s cost is still counted many steps later', async () => {
    const { runDurable, createAgentTool, gnlTool } = await import('../src/index.js');
    const { stepCountIs } = await import('ai');
    const { z } = await import('zod');
    const journal = new InMemoryStorage().runs;

    const bigUsage = { inputTokens: 300_000, outputTokens: 300_000, totalTokens: 600_000 };
    const childModel: any = {
      specificationVersion: 'v2', provider: 'mock', modelId: 'gpt-4o', supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'sub' }], finishReason: 'stop',
        usage: bigUsage, warnings: [], response: { modelId: 'gpt-4o' },
      }),
      doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); },
    };
    // A ceiling the sub-agent alone does not hit, so it completes and leaves its counters behind.
    const expert = createAgentTool({ journal, model: childModel, limits: { maxCostUsd: 1000 } } as never);
    const noop = gnlTool({ description: 'noop', inputSchema: z.object({}), execute: async () => ({ ok: true }) } as never);

    let step = 0;
    const parentModel: any = {
      specificationVersion: 'v2', provider: 'mock', modelId: 'gpt-4o', supportedUrls: {},
      doGenerate: async () => {
        step++;
        const small = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
        if (step === 1) {
          return { content: [{ type: 'tool-call', toolCallId: 'call-sub', toolName: 'agent_expert', input: JSON.stringify({ task: 'go' }) }], finishReason: 'tool-calls', usage: small, warnings: [], response: { modelId: 'gpt-4o' } };
        }
        if (step <= 6) {
          return { content: [{ type: 'tool-call', toolCallId: `noop-${step}`, toolName: 'noop', input: '{}' }], finishReason: 'tool-calls', usage: small, warnings: [], response: { modelId: 'gpt-4o' } };
        }
        return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage: small, warnings: [], response: { modelId: 'gpt-4o' } };
      },
      doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); },
    };

    // A ceiling high enough that the run completes — the point is what is VISIBLE afterwards.
    await runDurable({
      runId: 'fan-1', journal, model: parentModel, tools: { agent_expert: expert, noop },
      // The default duplicate ladder is now 'suspend'; the parent's repeated noop calls are what this
      // test needs, so the ladder stays at 'warn' — the subject is the fan-out spend, not duplicates.
      prompt: 'delegate', stopWhen: stepCountIs(12), limits: { maxCostUsd: 1000, sideEffectDuplicates: 'warn' },
    } as never);
    expect(step, 'the parent should have kept working after the hand-off').toBeGreaterThan(5);

    // 600k tokens at gpt-4o rates is $3.75; the parent's own steps add cents.
    await expect(
      enforceStepLimits(journal as never, 'fan-1', { maxCostUsd: 1 } as never, {}),
      'after several later steps the sub-agent\'s spend was no longer visible to the ceiling',
    ).rejects.toBeInstanceOf(RunLimitExceededError);
  });
});

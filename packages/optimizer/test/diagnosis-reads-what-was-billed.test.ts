// Where an agent's money went, read from what the provider billed: the opening each later step
// re-sent (and how much of it was already read from cache), the same instructions re-sent run after
// run, and the tool output carried past its use.
import { describe, it, expect } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { runDurable, gnlTool, InMemoryJournal } from '@gnldev/durable';
import { createMockModel } from '../../durable/test/mock.js';
import { diagnoseAgent } from '../src/index.js';
// The run's start is the store's clock (`runs.created_at`), which a test cannot fake: the passage of time between
// runs is written to the rows, through the same durable copy (the built one) the engine and the diagnosis use.
import { scopeOf } from '../../durable/dist/store-scope.js';
import { engineOf } from '../../durable/dist/store/port.js';
import type { SqlEngine } from '../../durable/dist/store/sql-dialect/dialect.js';

async function startedAgo(journal: unknown, runId: string, ms: number): Promise<void> {
  const s = await scopeOf(journal, 'startedAgo');
  const e = engineOf(s.store) as SqlEngine;
  const d = e.dialect;
  await e.query(`UPDATE ${d.table('runs')} SET created_at = ${d.plusMs(d.storeNow, String(-ms))} WHERE org_id = $1 AND run_id = $2`, [s.at.orgId ?? '', runId]);
}

type Step = { input: number; cached?: number; call?: { toolName: string; args: unknown } };
function scripted(steps: Step[]) {
  let i = 0;
  const m = createMockModel(async () => {
    const s = steps[Math.min(i++, steps.length - 1)]!;
    const usage = { inputTokens: s.input, outputTokens: 50, cachedInputTokens: s.cached ?? 0 };
    const response = { modelId: 'big-model' };
    return s.call
      ? { content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName: s.call.toolName, input: JSON.stringify(s.call.args) }], finishReason: 'tool-calls', usage, response }
      : { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, response };
  });
  m.modelId = 'big-model';
  return m;
}
const pricing = { 'big-model': { inputPer1M: 10, outputPer1M: 40, cachedInputPer1M: 1, cacheWritePer1M: 12.5 } };
const tools = {
  lookup: gnlTool(tool({ description: 'Look up', inputSchema: z.object({ id: z.string() }), execute: async () => 'x'.repeat(4000) }), { sideEffect: false }),
  refund: gnlTool(tool({ description: 'Refund', inputSchema: z.object({ id: z.string() }), execute: async () => 'ok' }), { sideEffect: true }),
};
const threeSteps = (cached = 0): Step[] => [
  { input: 2000, call: { toolName: 'lookup', args: { id: 'a' } } },
  { input: 3100, cached, call: { toolName: 'refund', args: { id: 'a' } } },
  { input: 3200, cached },
];

describe('a diagnosis reads what the provider billed', () => {
  it('the re-sent opening, the cache saving after one write per run, and the old tool output', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 's1', journal, prompt: 'refund a', model: scripted(threeSteps()), tools, agentName: 'support' } as any);
    await runDurable({ runId: 'o1', journal, prompt: 'other', model: scripted(threeSteps()), tools, agentName: 'other' } as any);
    const d = await diagnoseAgent({ journal, agent: 'support', pricing, keepLast: 1 });
    expect(d.runs).toBe(1);
    expect(d.modelSteps).toBe(3);
    expect(d.inputTokens).toBe(8300);
    // Steps 2 and 3 each re-sent the 2,000-token opening; nothing was read from cache.
    expect(d.repeatedPrefix).toMatchObject({ tokens: 4000, uncachedTokens: 4000, cacheableUncachedTokens: 4000, medianOpening: 2000 });
    expect(d.repeatedPrefix.share).toBeCloseTo(4000 / 8300, 9);
    // Saved 4,000 x (10 - 1) per 1M = 0.036; one write of the opening costs 2,000 x (12.5 - 10) per 1M = 0.005.
    const cache = d.findings.find((f) => f.lever === 'cache')!;
    expect(cache.estimatedSavingUsd).toBeCloseTo(0.031, 9);
    expect(cache.needsReplay).toBe(false);
    // The lookup's 4,000 characters (~1,000 tokens) ride in step 3, two steps after it was produced.
    expect(d.oldToolOutput.estimatedTokens).toBe(1000);
    const mask = d.findings.find((f) => f.lever === 'mask-old-tool-output')!;
    expect(mask.estimatedSavingUsd).toBeCloseTo(0.01, 9);
    expect(mask.needsReplay).toBe(true);
    expect(d.findings[0]!.lever).toBe('cache');
  });

  it('an opening the provider already reads from cache leaves nothing to save there', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 's2', journal, prompt: 'refund a', model: scripted(threeSteps(2000)), tools, agentName: 'support' } as any);
    const d = await diagnoseAgent({ journal, agent: 'support', pricing });
    expect(d.repeatedPrefix).toMatchObject({ tokens: 4000, uncachedTokens: 0 });
    expect(d.findings.some((f) => f.lever === 'cache')).toBe(false);
  });

  it('an opening shorter than a provider caches is not counted as cacheable', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 's3', journal, prompt: 'refund a', model: scripted([{ input: 500, call: { toolName: 'refund', args: { id: 'a' } } }, { input: 600 }]), tools, agentName: 'support' } as any);
    const d = await diagnoseAgent({ journal, agent: 'support', pricing });
    expect(d.repeatedPrefix.tokens).toBe(500);
    expect(d.findings.some((f) => f.lever === 'cache')).toBe(false);
    expect(d.notes.join(' ')).toMatch(/median 500 tokens\) are shorter than a provider caches \(1024\)/);
  });

  it('a model missing from the price table still gets its findings, in tokens, with no dollar figure', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 's4', journal, prompt: 'refund a', model: scripted(threeSteps()), tools, agentName: 'support' } as any);
    const d = await diagnoseAgent({ journal, agent: 'support', pricing: {}, keepLast: 1 });
    const cache = d.findings.find((f) => f.lever === 'cache')!;
    expect(cache).toMatchObject({ tokens: 4000 });
    expect(cache.estimatedSavingUsd).toBeUndefined();
    expect(cache.why).toMatch(/not in the price table/);
    expect(d.findings.find((f) => f.lever === 'mask-old-tool-output')!.estimatedSavingUsd).toBeUndefined();
  });

  it('a misspelled option is refused', async () => {
    await expect(diagnoseAgent({ journal: new InMemoryJournal(), agent: 'support', keeplast: 2 } as any)).rejects.toThrow(/keeplast/);
  });
});

describe('the same instructions, re-sent run after run', () => {
  // ~1,500 tokens of instructions (6,000 characters), in a 2,000-token first step.
  const system = 'Rule. '.repeat(1000);
  async function runsAt(minutesApart: number[], opts: { cached?: number; system?: string } = {}) {
    const journal = new InMemoryJournal();
    const starts = [0];
    for (const gap of minutesApart) starts.push(starts[starts.length - 1]! + gap);
    for (const [i] of starts.entries()) {
      await runDurable({ runId: `r${i}`, journal, system: opts.system ?? system, prompt: `question ${i}`, model: scripted([{ input: 2000, cached: i === 0 ? 0 : opts.cached ?? 0 }]), agentName: 'support' } as any);
    }
    // The first run is the oldest: run i started (last start - its start) minutes before the last one did.
    const last = starts[starts.length - 1]!;
    for (const [i, at] of starts.entries()) await startedAgo(journal, `r${i}`, (last - at) * 60_000 + 1000);
    return diagnoseAgent({ journal, agent: 'support', pricing });
  }

  it('runs that start within five minutes of one another: the instructions are a cache finding (measured: a third of the cost on a paid key)', async () => {
    const d = await runsAt([1, 1, 1]);
    // Three of the four runs re-sent the ~1,500-token instructions; none read them from cache.
    expect(d.sharedInstructions).toMatchObject({ runs: 3, estimatedTokens: 4500, cacheableUncachedTokens: 4500 });
    const cache = d.findings.find((f) => f.lever === 'cache')!;
    expect(cache.tokens).toBe(4500);
    // Saved 4,500 x (10 - 1) per 1M = 0.0405; one write for the burst costs 1,500 x (12.5 - 10) per 1M = 0.00375.
    expect(cache.estimatedSavingUsd).toBeCloseTo(0.03675, 9);
    expect(cache.why).toMatch(/same instructions in 3 runs that started within 5 minutes of another/);
  });

  it('runs further apart than a provider keeps a cache are not counted', async () => {
    const d = await runsAt([6, 6, 6]);
    expect(d.sharedInstructions.runs).toBe(0);
    expect(d.findings.some((f) => f.lever === 'cache')).toBe(false);
  });

  it('instructions the provider already reads from cache leave nothing to save', async () => {
    const d = await runsAt([1, 1, 1], { cached: 1792 });
    expect(d.sharedInstructions).toMatchObject({ runs: 3, cacheableUncachedTokens: 0 });
    expect(d.findings.some((f) => f.lever === 'cache')).toBe(false);
  });

  it('instructions shorter than a provider caches are a note, not a finding', async () => {
    const d = await runsAt([1, 1], { system: 'Be brief. '.repeat(200) });
    expect(d.findings.some((f) => f.lever === 'cache')).toBe(false);
    expect(d.notes.join(' ')).toMatch(/same instructions run after run, but they are shorter than a provider caches \(1024\)/);
  });
});

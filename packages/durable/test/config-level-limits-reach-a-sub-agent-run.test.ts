// Ruling R26 (K-1, round 4; verifier finding O4, mutation M5): the config-level limits rule
// (`createGnl({ limits })`, rulings note 5 and R5) is applied in one place per entry, every copy that carries
// load is pinned by a test, and a copy that carries none is removed. The verifier removed the copy in
// `runAgent` (registry.ts, the birth of a SUB-AGENT run and of a network step's run) and every limits test
// stayed green (`.verify2/mut/M5-limits.log`): the direct entries go through `startFollowed`/`streamArgs`.
//
// This file pins the entry `runAgent` serves: a run born one frame below another — an agent delegating to a
// sub-agent (`agents: ['child']`, the `agent_child` tool) — gets the instance's limits, and a per-call value
// given to the parent's call overrides them field by field down to the child (the rule `timeouts` follows).
// In process, in memory: the claim is about which limits a run is born with, not about a process boundary.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { createGnl, InMemoryStorage } from '../src/index.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const call = (id: string, name: string, input: unknown) => ({ content: [{ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify(input) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] });
const text = (t: string) => ({ content: [{ type: 'text', text: t }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });
const toolResults = (prompt: any[]) => (prompt ?? []).filter((m: any) => m.role === 'tool').length;

/** The parent delegates once, then answers. */
const parentModel = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'parent', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => (toolResults(prompt) === 0 ? call('del-1', 'agent_child', { task: 'ping three times' }) : text('parent done')),
});
/** The child calls `ping` three times, one call per turn, then answers. */
const childModel = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'child', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => { const n = toolResults(prompt); return n < 3 ? call(`ping-${n}`, 'ping', { n }) : text('child done'); },
});

function setup(limits?: Record<string, unknown>) {
  const counter = { n: 0 };
  const ping: any = { description: 'ping', sideEffect: false, execute: async () => { counter.n++; return { pong: true }; } };
  const gnl: any = createGnl({
    storage: new InMemoryStorage(),
    ...(limits ? { limits } : {}),
    agents: {
      parent: { model: parentModel(), agents: ['child'], maxSteps: 4 },
      child: { model: childModel(), tools: { ping }, maxSteps: 6 },
    },
  } as any);
  return { counter, gnl };
}

describe("createGnl({ limits }) reaches a sub-agent's run (the runAgent birth)", () => {
  it('control: without config-level limits the child calls ping three times', async () => {
    const { counter, gnl } = setup();
    await gnl.run('parent', { runId: 'r26-none', prompt: 'go' }).catch(() => undefined);
    expect(counter.n).toBe(3);
  });

  it('an instance made with limits { maxToolCalls: 1 }: the child run is held to it', async () => {
    const { counter, gnl } = setup({ maxToolCalls: 1 });
    await gnl.run('parent', { runId: 'r26-config', prompt: 'go' }).catch(() => undefined);
    expect(counter.n, `the config-level maxToolCalls: 1 did not reach the sub-agent's run: ping ran ${counter.n} times`).toBeLessThanOrEqual(1);
  });

  it("the parent call's own limits override the instance's field by field, down to the child", async () => {
    const { counter, gnl } = setup({ maxToolCalls: 1 });
    await gnl.run('parent', { runId: 'r26-override', prompt: 'go', limits: { maxToolCalls: 10 } }).catch(() => undefined);
    expect(counter.n, 'the per-call maxToolCalls: 10 must win over the instance\'s 1').toBe(3);
  });
});

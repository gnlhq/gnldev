// Ruling R5 (K-1, round 2): `createGnl({ limits })` — the project file's `limits` — is the default of every
// run, `gnl resume` included. Measured on the branch (verifier, `.verify/E/e7-studio-cli.ts`): a run started
// under a config with `maxToolCalls: 1` and continued with `gnl resume` (resumeRunCore, the command's core)
// with that same config ran the tool 3 times.
//
// The run is born through the instance (`createGnl(config).run`) and continued with the SAME config, so the
// question of limits recorded at birth (decision K-2) does not enter: the config never changed.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { z } from 'zod';
import * as Durable from '@gnldev/durable';
import { InMemoryStorage, createGnl, gnlTool, STAFF } from '@gnldev/durable';
import { resumeRunCore } from '../src/commands/resume.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** Calls `ping` three times, one call per turn, then answers. */
const thrice = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'thrice', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const done = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
    return done < 3
      ? { content: [{ type: 'tool-call', toolCallId: `ping-${done}`, toolName: 'ping', input: JSON.stringify({ n: done }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }
      : { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
  },
});

describe('gnl resume applies the config-level limits', () => {
  it('a run born under createGnl({ limits: { maxToolCalls: 1 } }) and continued by gnl resume with the same config runs the tool once', async () => {
    const counter = { n: 0 };
    const ping = gnlTool({ description: 'ping', inputSchema: z.object({ n: z.number() }), execute: async () => { counter.n++; return { pong: true }; } } as any, { sideEffect: false } as any);
    // The first call asks a person, so the run stops and is continued by `gnl resume`.
    const guard = ({ toolCallId }: { toolCallId: string }) => (toolCallId.startsWith('ping-0') ? { action: 'require-approval' as const, reason: 'first call' } : { action: 'allow' as const });
    const config: any = { storage: new InMemoryStorage(), limits: { maxToolCalls: 1 }, agents: { a: { model: thrice(), tools: { ping }, guard, maxSteps: 8 } } };
    const asked = await createGnl(config).run('a', { runId: 'resume-limits', prompt: 'go', caller: STAFF } as any);
    expect(asked.interrupts?.length, 'setup: the run stops on its first call').toBe(1);
    expect(counter.n).toBe(0);

    const outcome = await resumeRunCore(config, Durable, 'resume-limits', 'a', { approvals: { [asked.interrupts![0]!.toolCallId]: true } })
      .then((r) => `resumed: ${r.status}`, (e: Error) => e.message);
    expect(counter.n, `gnl resume ignored the config-level maxToolCalls: 1 — the tool ran ${counter.n} times (${outcome})`).toBe(1);
    expect(outcome).toMatch(/maxToolCalls/);
  });

  it('control: the same run continued through the instance (gnl.run with the approval) is held to the limit today', async () => {
    const counter = { n: 0 };
    const ping = gnlTool({ description: 'ping', inputSchema: z.object({ n: z.number() }), execute: async () => { counter.n++; return { pong: true }; } } as any, { sideEffect: false } as any);
    const guard = ({ toolCallId }: { toolCallId: string }) => (toolCallId.startsWith('ping-0') ? { action: 'require-approval' as const, reason: 'first call' } : { action: 'allow' as const });
    const config: any = { storage: new InMemoryStorage(), limits: { maxToolCalls: 1 }, agents: { a: { model: thrice(), tools: { ping }, guard, maxSteps: 8 } } };
    const gnl: any = createGnl(config);
    const asked = await gnl.run('a', { runId: 'run-limits', prompt: 'go', caller: STAFF });
    const outcome = await gnl.run('a', { runId: 'run-limits', prompt: 'go', caller: STAFF, approvals: { [asked.interrupts[0].toolCallId]: true } })
      .then(() => 'completed', (e: Error) => e.message);
    expect(counter.n).toBe(1);
    expect(outcome).toMatch(/maxToolCalls/);
  });
});

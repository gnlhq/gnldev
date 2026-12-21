// Two option-level consequences of the decision that an approval answers only "may this call run?"
// (F-01; the process-level tests are in an-approved-call-whose-process-died-is-asked-about-not-re-run.test.ts):
//
//   1. `limits.approvalScope` is gone. It chose how far an approval reached after a crash ('call' or
//      'attempt'); after the decision no approval reaches a crashed call at all, so the option has nothing
//      to choose. 0.x, no shim: a run that still passes it is refused by name, like any name gnl does not
//      take — not accepted and ignored.
//   2. `createGnl({ limits })` is applied or refused, never silently ignored. Measured on 0.18.0: limits at
//      the config level are accepted (they are a project-file name) and have no effect on any run.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, createGnl, runDurable } from '../src/index.js';
import { streamFromGenerate } from './mock.js';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
/** Calls `t` three times, one call per turn, then answers. */
const thrice = (): any => ({
  specificationVersion: 'v2', provider: 'm', modelId: 'm', supportedUrls: {},
  doStream: async function (this: any, o: any) { return streamFromGenerate(this, o); },
  doGenerate: async ({ prompt }: any) => prompt.filter((m: any) => m.role === 'tool').length >= 3
    ? { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] }
    : { content: [{ type: 'tool-call', toolCallId: `c${prompt.length}`, toolName: 't', input: JSON.stringify({ n: prompt.length }) }], finishReason: 'tool-calls', usage, warnings: [] },
});

describe('limits.approvalScope is no longer an option', () => {
  it('runDurable refuses it by name instead of accepting a setting that decides nothing', async () => {
    let ran = 0;
    const t = { description: 't', inputSchema: z.object({ n: z.number() }), execute: async () => { ran++; return { ok: true }; } };
    const run = runDurable({ runId: 'scope-gone', journal: new InMemoryStorage().runs, model: thrice(), tools: { t }, prompt: 'go', limits: { approvalScope: 'attempt' } } as any);
    await expect(run, 'approvalScope is accepted although it no longer exists').rejects.toThrow(/approvalScope/);
    expect(ran).toBe(0);
  });

  it('createGnl().run refuses it by name too', async () => {
    let ran = 0;
    const t = { description: 't', inputSchema: z.object({ n: z.number() }), execute: async () => { ran++; return { ok: true }; } };
    const gnl = createGnl({ storage: new InMemoryStorage(), agents: { a: { model: thrice(), tools: { t } } } } as any);
    await expect(gnl.run('a', { runId: 'scope-gone-gnl', prompt: 'go', limits: { approvalScope: 'call' } } as any), 'approvalScope is accepted although it no longer exists').rejects.toThrow(/approvalScope/);
    expect(ran).toBe(0);
  });
});

describe('createGnl({ limits }) is applied or refused, never ignored', () => {
  it('a config-level maxToolCalls: 1 either stops the run after one call or is refused when the config is made', async () => {
    let ran = 0;
    const t = { description: 't', inputSchema: z.object({ n: z.number() }), execute: async () => { ran++; return { ok: true }; } };
    let gnl: any;
    try {
      gnl = createGnl({ storage: new InMemoryStorage(), agents: { a: { model: thrice(), tools: { t } } }, limits: { maxToolCalls: 1 } } as any);
    } catch (refused) {
      // Refused: it must say which name, so the person moves it where it applies.
      expect(String((refused as Error).message)).toMatch(/limits/);
      return;
    }
    const outcome = await gnl.run('a', { runId: 'config-limits', prompt: 'go' }).then(() => 'completed', (e: Error) => e.message);
    expect(ran, `createGnl accepted limits.maxToolCalls: 1 and the tool ran ${ran} times (run: ${outcome})`).toBe(1);
    expect(outcome).toMatch(/maxToolCalls/);
  });
});

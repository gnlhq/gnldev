// Ruling X6 (K-1, round 6 continued; verifier D6): `maxRetries` must be a finite integer >= 1. Anything else
// (`Infinity`, `NaN`, a string, 0, a negative, a fraction) is refused WHERE THE TOOL IS DEFINED, with an error that says
// so (the message names `maxRetries`). `1` and `3` are accepted. Measured today by the verifier: `Infinity` loops
// inside the step without a bound.
//
// Where tools are defined in this codebase (read in src/types.ts `gnlTool`, src/durable-tool.ts, src/registry.ts):
//   1. `gnlTool(tool, durability)` - the helper that attaches `maxRetries`; it already refuses unknown names there.
//   2. a RAW tool object (a plain object with `maxRetries`, no helper) handed to `runDurable({ tools })`, where the
//      engine first wraps it (`durableTools`); refused before the model is called.
//   3. `createGnl({ agents: { a: { tools } } })` - the agents' tool sets are defined at construction; refused there.
// Each definition point is a cell; every bad value is a case. Accepted values are controls (GREEN today).
// In-process: the claim is about a refusal at definition, nothing crosses a process boundary.
//
// PROPOSED SURFACE: none. The refusal's error class is not named by the ruling: the tests match the message
// (`/maxRetries/`) only, and, for the bad values, that the message also says what is wrong (loosely: "integer" or
// "finite" or ">= 1").
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, runDurable, gnlTool, createGnl, type Journal } from '../src/index.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const model = () => {
  const state = { calls: 0 };
  const m: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'x6', supportedUrls: {},
    doGenerate: async () => { state.calls++; return { content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }; },
  };
  return { m, state };
};
const BAD: Array<[string, unknown]> = [['Infinity', Infinity], ['NaN', NaN], ["'3'", '3'], ['0', 0], ['-1', -1], ['1.5', 1.5]];
const GOOD: Array<[string, number]> = [['1', 1], ['3', 3]];
const SAYS = /integer|finite|>=\s*1|at least 1/i;
const rawTool = (maxRetries: unknown) => ({ description: 't', inputSchema: z.object({}), idempotent: true, maxRetries, execute: async () => ({ ok: 1 }) });
let ids = 0;

describe('X6 · gnlTool(tool, { idempotent, maxRetries })', () => {
  for (const [label, v] of BAD) {
    it(`maxRetries ${label} is refused by gnlTool, with a message that names maxRetries and says what is wrong`, () => {
      let err: any;
      try { gnlTool({ description: 't', inputSchema: z.object({}), execute: async () => 1 } as any, { idempotent: true, maxRetries: v } as any); } catch (e) { err = e; }
      expect(err, `gnlTool accepted maxRetries ${label} (X6: refused where the tool is defined)`).toBeDefined();
      expect(String(err?.message), 'the message names maxRetries').toMatch(/maxRetries/);
      expect(String(err?.message), 'and says what is wrong').toMatch(SAYS);
    });
  }
  for (const [label, v] of GOOD) {
    it(`maxRetries ${label} is accepted (control)`, () => {
      expect(() => gnlTool({ description: 't', inputSchema: z.object({}), execute: async () => 1 } as any, { idempotent: true, maxRetries: v } as any)).not.toThrow();
    });
  }
});

describe('X6 · a raw tool object handed to runDurable (the engine wraps it there)', () => {
  for (const [label, v] of BAD) {
    it(`maxRetries ${label}: runDurable refuses before the model is called, naming maxRetries`, async () => {
      const { m, state } = model();
      let err: any;
      try { await runDurable({ runId: `x6-raw-${ids++}`, journal: new InMemoryStorage().runs as unknown as Journal, model: m, tools: { t: rawTool(v) }, prompt: 'x' } as any); } catch (e) { err = e; }
      expect(err, `runDurable accepted a raw tool with maxRetries ${label} (model called ${state.calls}x)`).toBeDefined();
      expect(String(err?.message), 'the message names maxRetries').toMatch(/maxRetries/);
      expect(String(err?.message), 'and says what is wrong').toMatch(SAYS);
      expect(state.calls, 'the model was not called: the tool definition was refused first').toBe(0);
    });
  }
  for (const [label, v] of GOOD) {
    it(`maxRetries ${label} is accepted (control)`, async () => {
      const { m } = model();
      const r: any = await runDurable({ runId: `x6-raw-ok-${ids++}`, journal: new InMemoryStorage().runs as unknown as Journal, model: m, tools: { t: rawTool(v) }, prompt: 'x' } as any);
      expect(r.text).toBe('ok');
    });
  }
});

describe('X6 · createGnl({ agents: { a: { tools } } })', () => {
  for (const [label, v] of BAD) {
    it(`maxRetries ${label}: createGnl refuses at construction, naming maxRetries`, () => {
      const { m } = model();
      let err: any;
      try { createGnl({ storage: new InMemoryStorage(), agents: { a: { model: m, tools: { t: rawTool(v) }, maxSteps: 2 } } } as any); } catch (e) { err = e; }
      expect(err, `createGnl accepted an agent whose tool has maxRetries ${label}`).toBeDefined();
      expect(String(err?.message), 'the message names maxRetries').toMatch(/maxRetries/);
      expect(String(err?.message), 'and says what is wrong').toMatch(SAYS);
    });
  }
  for (const [label, v] of GOOD) {
    it(`maxRetries ${label} is accepted (control)`, () => {
      const { m } = model();
      expect(() => createGnl({ storage: new InMemoryStorage(), agents: { a: { model: m, tools: { t: rawTool(v) }, maxSteps: 2 } } } as any)).not.toThrow();
    });
  }
});

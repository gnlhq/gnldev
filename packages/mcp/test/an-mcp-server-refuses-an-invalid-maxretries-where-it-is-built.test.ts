// AC9 (K-1 round 8; verifier finding E9; X6/Y3): an MCP server refuses an invalid `maxRetries` WHERE IT IS BUILT, like
// the other definition doors (gnlTool, a raw tool handed to runDurable, createGnl). `maxRetries` must be a finite
// integer >= 1; anything else (`Infinity`, `NaN`, a string, 0, a negative, a fraction) is refused with an error that
// names `maxRetries` and says what is wrong. Measured on aa09d608 by the verifier: `createMcpServer` builds with
// `maxRetries: Infinity` and every `callTool` is then refused by durableTool.
// In-process. PROPOSED SURFACE: none (the error class is not named by the ruling; the message is matched loosely, as in
// durable/test/a-tools-maxretries-must-be-a-finite-integer-where-it-is-defined.test.ts).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { createMcpServer } from '../src/server.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const BAD: Array<[string, unknown]> = [['Infinity', Infinity], ['NaN', NaN], ["'3'", '3'], ['0', 0], ['-1', -1], ['1.5', 1.5]];
const GOOD: Array<[string, number | undefined]> = [['1', 1], ['3', 3], ['unset', undefined]];
const SAYS = /integer|finite|>=\s*1|at least 1/i;
const toolWith = (maxRetries: unknown, counter: { bodies: number }) => ({
  description: 't', idempotent: true, ...(maxRetries === undefined ? {} : { maxRetries }), inputSchema: { type: 'object' },
  execute: async () => { counter.bodies++; return { ok: true }; },
});

describe('AC9 · createMcpServer refuses an invalid maxRetries where the server is built', () => {
  for (const [label, v] of BAD) {
    it(`maxRetries ${label} is refused by createMcpServer, with a message that names maxRetries and says what is wrong`, () => {
      const counter = { bodies: 0 };
      let err: any;
      try { createMcpServer({ journal: new InMemoryJournal(), tools: { t: toolWith(v, counter) } } as any); } catch (e) { err = e; }
      expect(err, `createMcpServer built a server whose tool has maxRetries ${label} (AC9: refused where it is built)`).toBeDefined();
      expect(String(err?.message), 'the message names maxRetries').toMatch(/maxRetries/);
      expect(String(err?.message), 'and says what is wrong').toMatch(SAYS);
      expect(counter.bodies, 'no body ran').toBe(0);
    });
  }
  for (const [label, v] of GOOD) {
    it(`maxRetries ${label} is accepted, and a call runs (control)`, async () => {
      const counter = { bodies: 0 };
      const srv: any = createMcpServer({ journal: new InMemoryJournal(), tools: { t: toolWith(v, counter) } } as any);
      const r = await srv.callTool({ name: 't', arguments: {}, idempotencyKey: `ac9-${label}` });
      expect(JSON.stringify(r), 'the call is answered').not.toMatch(/maxRetries/);
      expect(counter.bodies, 'the body ran once').toBe(1);
    });
  }
});

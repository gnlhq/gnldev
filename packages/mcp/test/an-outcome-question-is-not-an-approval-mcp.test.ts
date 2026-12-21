// Ruling X7 (K-1 round 6, finding D7) at the MCP server door. MEASURED GREEN (`.impl/t6-x7-measure.log`, X7M line):
// the MCP server door has no `interrupts` and no approve affordance of its own — a tool call is one request with one
// answer. A side-effecting tool that THREW after its body started comes back as a tool error whose text starts with
// `[outcome_unknown]` (the code `blockedErrorCode` gives it; the same code REST and A2A answer with); repeating the
// call with the same `idempotencyKey` gives the same answer and never runs the body again (effect stays 1). The
// text says an earlier approval does not answer it.
//
// These tests pin that, and that an ordinary tool is untouched (control).
//
// In-process (real createMcpServer over InMemoryJournal, no transport): the claim is about the answer's shape and the
// effect count, not about a process boundary.
//
// PROPOSED SURFACE: none — the door already has a truthful value (the `[outcome_unknown]` tool error).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { createMcpServer } from '../src/server.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const setup = (body: () => unknown) => {
  const effects = { n: 0 };
  const srv: any = createMcpServer({
    journal: new InMemoryJournal(),
    tools: { pay: { description: 'pay', sideEffect: true, inputSchema: { type: 'object' }, execute: async () => { effects.n++; return body(); } } },
  } as any);
  const call = (key: string) => srv.callTool({ name: 'pay', arguments: { p: 1 }, idempotencyKey: key });
  return { effects, call };
};
const text = (r: any): string => r?.content?.[0]?.text ?? '';

describe('MCP server: an outcome question is not presented as an approval', () => {
  it('a tool that threw after its effect: a tool error `[outcome_unknown]` that offers no approval, on the first call and on every repeat', async () => {
    const { effects, call } = setup(() => { throw new Error('gateway 502 after charge'); });
    for (let i = 0; i < 3; i++) {
      const r = await call('k1');
      expect(r.isError, `call ${i + 1} is an error`).toBe(true);
      expect(text(r)).toMatch(/^\[outcome_unknown\]/);
      expect(text(r), 'it does not tell the client to approve').not.toMatch(/approve (it|the call)|send an approval|approvals?:\s*\{/i);
      expect(text(r)).toMatch(/An earlier approval does not answer it/);
    }
    expect(effects.n, 'the body ran once however often it was asked').toBe(1);
  });

  it('CONTROL (green): an ordinary side-effecting tool that succeeds answers once and a repeat with the same key is the recorded answer', async () => {
    const { effects, call } = setup(() => ({ paid: true }));
    const a = await call('k2');
    const b = await call('k2');
    expect(a.isError).toBeUndefined();
    expect(b).toEqual(a);
    expect(effects.n).toBe(1);
  });
});

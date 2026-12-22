// Ruling X8 (K-1, round 6 continued; the mutation that stayed green): an `idempotent` tool whose body always throws
// makes three attempts inside its step (maxRetries 3). `recover()` is asked before every attempt after the first
// (V3). When `recover()` itself THROWS once, the throw is "no answer" and the body runs (the idempotent rung); it is
// asked again before the next attempt: before attempt 2 AND before attempt 3. Pinned with a call-order log (one
// ordered list shared by the body and recover(), so the order, not only the counts, is read).
//   - throws once, then answers "not done":  body, recover, body, recover, body
//   - throws every time:                      body, recover, body, recover, body  (a throw never disarms it for the call)
//   - answers "not done" every time (control): the same order
// recover() is never asked before attempt 1.
//
// In-process (InMemoryStorage): one step's behaviour, nothing crosses a process boundary (the kill variant of V3 is in
// an-idempotent-tool-is-retried-inside-its-step.test.ts).
//
// PROPOSED SURFACE: none.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, runDurable, gnlTool, type Journal } from '../src/index.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
let ids = 0;

async function order(recoverBehaviour: (askedBefore: number) => unknown): Promise<{ seq: string; text: string; err?: any }> {
  const seq: string[] = [];
  let asked = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { seq.push('body'); throw new Error('boom'); } } as any, {
    idempotent: true,
    recover: async () => { seq.push('recover'); return recoverBehaviour(asked++); },
  } as any);
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'x8', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => (prompt ?? []).some((m: any) => m.role === 'tool')
      ? { content: [{ type: 'text', text: 'done' }], finishReason: fin('stop'), usage, warnings: [] }
      : { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) }], finishReason: fin('tool-calls'), usage, warnings: [] },
  };
  try {
    const r: any = await runDurable({ runId: `x8-${process.pid}-${ids++}`, journal: new InMemoryStorage().runs as unknown as Journal, model, tools: { charge: tool }, prompt: 'charge o-1' } as any);
    return { seq: seq.join(' '), text: r.text };
  } catch (err) { return { seq: seq.join(' '), text: '', err }; }
}
const WANT = 'body recover body recover body';

describe('X8 · recover() is asked before attempt 2 AND before attempt 3', () => {
  it('recover() throws once, then answers "not done": body, recover, body, recover, body', { timeout: 30_000 }, async () => {
    const r = await order((n) => { if (n === 0) throw new Error('recover down'); return { done: false }; });
    expect(r.seq, `the order of body / recover() calls (a recover() that threw before attempt 2 must still be asked before attempt 3): ${r.err?.message ?? ''}`).toBe(WANT);
    expect(r.text, 'the run completes with the model told the failure').toBe('done');
  });
  it('recover() throws every time: still asked before each later attempt', { timeout: 30_000 }, async () => {
    const r = await order(() => { throw new Error('recover down'); });
    expect(r.seq, `the order of body / recover() calls: ${r.err?.message ?? ''}`).toBe(WANT);
  });
  it('control: recover() answers "not done" every time', { timeout: 30_000 }, async () => {
    const r = await order(() => ({ done: false }));
    expect(r.seq).toBe(WANT);
  });
});

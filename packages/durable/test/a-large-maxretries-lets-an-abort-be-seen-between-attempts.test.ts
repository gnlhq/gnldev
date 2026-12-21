// AC8 (K-1 round 8; verifier finding E8; Q6/X6): the in-step retry loop gives the event loop one turn between attempts
// (no wait, no backoff), so an abort or a timer is seen while a call is being attempted again and again. No upper
// bound on `maxRetries` is added: a large finite value stays valid (X6).
//
// The world (in-process, in-memory store): an idempotent tool with a valid large `maxRetries` whose body throws
// SYNCHRONOUSLY every time; a 50 ms timer records how many bodies had started when it fired and aborts the run's
// signal. Measured on aa09d608 by the verifier (maxRetries 100000): the timer never fired until all 100000 bodies had
// run (18 s, `bodiesAtAbort: 0` — the loop never yielded). Here maxRetries is 20000 so a red run stays bounded (a few
// seconds); a loop that yields sees the timer after a handful of bodies.
//
// PROPOSED SURFACE: none. What the run returns or throws after the abort is not asserted (not ruled here); that the
// timer fires during the attempts, and that the abort is seen (no further attempts run to the ceiling), are.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { InMemoryStorage, runDurable, gnlTool, type Journal } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const MAX = 20_000;

for (const shape of ['sync', 'async'] as const) {
  describe(`AC8 · a valid large maxRetries with a ${shape === 'sync' ? 'synchronously throwing' : 'rejecting (no await)'} body`, () => {
    it('a timer fires during the attempts, and the abort it sends is seen before the ceiling', { timeout: 60_000 }, async () => {
      let bodies = 0;
      let bodiesAtTimer = -1;
      const execute = shape === 'sync'
        ? () => { bodies++; throw new Error(`down ${bodies}`); }
        : async () => { bodies++; throw new Error(`down ${bodies}`); };
      const t = gnlTool({ description: 't', inputSchema: (await import('zod')).z.object({}), execute } as any, { idempotent: true, maxRetries: MAX } as any);
      const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('t', 'c1', {}) : finalTextResult('end')));
      const ac = new AbortController();
      const started = Date.now();
      const timer = setTimeout(() => { bodiesAtTimer = bodies; ac.abort(); }, 50);
      let outcome: string;
      try {
        const r: any = await runDurable({ runId: `ac8-${shape}`, journal: new InMemoryStorage().runs as unknown as Journal, model, tools: { t }, prompt: 'x', abortSignal: ac.signal } as any);
        outcome = `returned ${JSON.stringify(r?.text)}`;
      } catch (e: any) { outcome = `threw ${e?.name}: ${String(e?.message).slice(0, 120)}`; }
      clearTimeout(timer);
      const ms = Date.now() - started;
      console.log(`[t8-ac8] ${shape} bodies=${bodies} bodiesAtTimer=${bodiesAtTimer} ms=${ms} ${outcome}`);
      expect(bodiesAtTimer, `AC8: the 50 ms timer fired only after the loop ended (bodies started when it fired: ${bodiesAtTimer}; total ${bodies}; ${ms} ms)`).toBeGreaterThanOrEqual(0);
      expect(bodiesAtTimer, `AC8: the timer must fire DURING the attempts, not after all ${MAX} (fired at ${bodiesAtTimer}, ${ms} ms)`).toBeLessThan(MAX);
      expect(bodies, `AC8: the abort is seen — the attempts do not run on to the ceiling (${bodies} bodies; the timer fired at ${bodiesAtTimer})`).toBeLessThan(MAX);
    });
  });
}

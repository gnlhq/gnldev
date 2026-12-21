// Ruling T7, second half (K-1, round 5; finding D3 of the third verification, `.verify3/D-r31-cost.log`): R31's
// read of the run (is a later model step recorded after the one that issued this call?) happens at most once per
// continuation of a run (cached), not once per failed call. Measured on the tip before: a continuation of a run
// with five consumed failed side-effect-free calls made 9 `readRun` calls, the same run on `main` 4, and the
// control with five successful calls 4 (the engine's own reads); every failed call added one full read of the
// run's records.
//
// Scenario (in process, InMemoryJournal behind a counting wrapper — the claim is about the store's read count,
// not a process boundary): a side-effect-free tool `look` fails; the model's next step is recorded, asks for
// `ship` (confirm) and the run suspends; the run is continued with the approval, and the reads made during that
// ONE continuation are counted: `readRun` calls + the store's read statements (PL135, review finding 5: a run's
// admission, details and lock are read through the store, not the Journal; test/store-statements.ts) and, for
// information, `get` calls.
// Shapes: N failing calls in ONE step (1 and 5), N failing calls in N steps (1 and 5), and control runs with
// successful calls (same shapes).
// Asserts: reads(5 failed) <= reads(1 failed), i.e. independent of the number of calls, and
// reads(5 failed) <= reads(5 successful, control) + 1.
//
// PROPOSED SURFACE: none (a per-continuation cache inside the engine; nothing public).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { z } from 'zod';
import { gnlTool, runDurable, InMemoryJournal } from '../src/index.js';
import { ownJournal } from './own-journal.js';
import { countStoreStatements } from './store-statements.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterAll(() => { vi.restoreAllMocks(); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });

type Shape = 'one-step' | 'n-steps';
async function continuationReads(fail: boolean, n: number, shape: Shape): Promise<{ readRun: number; get: number; text: string }> {
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'r31-cost', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      const steps = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
      if (shape === 'one-step') {
        if (steps === 0) return { content: Array.from({ length: n }, (_, i) => ({ type: 'tool-call', toolCallId: `look-${i}`, toolName: 'look', input: JSON.stringify({ i }) })), finishReason: fin('tool-calls'), usage, warnings: [] };
        if (steps === 1) return { content: [{ type: 'tool-call', toolCallId: 'ship', toolName: 'ship', input: '{}' }], finishReason: fin('tool-calls'), usage, warnings: [] };
      } else {
        if (steps < n) return { content: [{ type: 'tool-call', toolCallId: `look-${steps}`, toolName: 'look', input: JSON.stringify({ i: steps }) }], finishReason: fin('tool-calls'), usage, warnings: [] };
        if (steps === n) return { content: [{ type: 'tool-call', toolCallId: 'ship', toolName: 'ship', input: '{}' }], finishReason: fin('tool-calls'), usage, warnings: [] };
      }
      return { content: [{ type: 'text', text: 'done' }], finishReason: fin('stop'), usage, warnings: [] };
    },
  };
  const look = gnlTool({ description: 'look', inputSchema: z.object({}).passthrough(), execute: async () => { if (fail) throw new Error('404'); return { ok: 1 }; } } as any, { sideEffect: false } as any);
  const ship = gnlTool({ description: 'ship', inputSchema: z.object({}).passthrough(), execute: async () => ({ shipped: 1 }) } as any, { sideEffect: true, confirm: true } as any);
  const j = new InMemoryJournal();
  let readRun = 0; let get = 0;
  // A store-made journal of its own over the store, its two reads counted (a hand-made Proxy has no port, PL75d).
  const counted = ownJournal(j, (real) => ({
    readRun: async (...a: unknown[]) => { readRun++; return real.readRun!(...a); },
    get: async (...a: unknown[]) => { get++; return real.get!(...a); },
  }));
  const base = { runId: 'cost', journal: counted, model, tools: { look, ship }, prompt: 'x', maxSteps: n + 4 } as any;
  const first: any = await runDurable(base);
  const id = first.interrupts?.[0]?.toolCallId;
  expect(String(id), `setup: the run suspends on ship: ${JSON.stringify(first.interrupts)}`).toMatch(/^ship/);
  readRun = 0; get = 0;
  const store = await countStoreStatements(counted);
  let second: any;
  try { second = await runDurable({ ...base, approvals: { [id]: true } }); } finally { store.stop(); }
  // The run's reads in the store layer (PL135): what the engine reads of the run through the port is no Journal call.
  // The store holds each call as its own row, and every call's row is read once per call (the control's five successful
  // calls read them too): those reads grow with N whatever R31 does. What R31 caches is the READ OF THE RUN (the run's
  // steps and its calls' state, once), so it is counted apart: everything but the per-call row reads.
  const perCall = Object.entries(store.bySql).filter(([sql]) => sql.startsWith('SELECT "call_id", "run_id"')).reduce((n, [, c]) => n + c, 0);
  expect(perCall, 'setup: the per-call row reads are seen').toBeGreaterThan(0);
  return { readRun, storeReads: store.reads, perCall, reads: readRun + store.reads - perCall, get, text: String(second.text) };
}

describe('T7 · R31 reads the run at most once per continuation, whatever the number of failed calls', () => {
  for (const shape of ['one-step', 'n-steps'] as const) {
    it(`${shape === 'one-step' ? 'N failed calls in ONE step' : 'N failed calls in N steps'}: five failed calls cost no more reads than one, and at most one more than five successful calls`, async () => {
      const one = await continuationReads(true, 1, shape);
      const five = await continuationReads(true, 5, shape);
      const control = await continuationReads(false, 5, shape);
      console.log(`[r31-cost] ${shape}: continuation readRun calls — 1 failed call: ${one.readRun}, 5 failed calls: ${five.readRun}, control (5 successful calls): ${control.readRun}; store reads — ${one.storeReads} / ${five.storeReads} / ${control.storeReads} (per-call row reads ${one.perCall} / ${five.perCall} / ${control.perCall}); get calls — ${one.get} / ${five.get} / ${control.get}`);
      expect([one.text, five.text, control.text], 'setup: all three continuations finish the run').toEqual(['done', 'done', 'done']);
      // The reads compared: readRun calls + the store's read statements of the continuation (PL135, review finding 5),
      // less the per-call row reads (one per call, in the control too).
      expect(five.reads, `five consumed failed calls read the run ${five.reads} times in one continuation (readRun ${five.readRun} + store ${five.storeReads}), one failed call ${one.reads} (readRun ${one.readRun} + store ${one.storeReads}): the read must happen once per continuation (cached), not once per failed call`).toBeLessThanOrEqual(one.reads);
      expect(five.reads, `five failed calls read the run ${five.reads} times (readRun ${five.readRun} + store ${five.storeReads}), the control with five successful calls ${control.reads} (readRun ${control.readRun} + store ${control.storeReads}): at most one extra read of the run (R31's, once: its readRun, its steps read and its calls' state read = 3 statements in store units) is allowed`).toBeLessThanOrEqual(control.reads + 3);
    });
  }
});

// (audit — the O(steps³) finding) performance proof: limits.ts used to pull the run's ENTIRE record set via `readRun(runId)` on
// EVERY call to `checkToolGate`/`enforceStepLimits`/`scopedUsage` (+ RECURSIVELY for sub-runs) → in an N-step run, an O(N)
// scan per step × N steps = O(N²) (worse with fan-out). This file PROVES that the work the limits add per step does NOT
// GROW with the number of steps already taken: the run's limits and its counters are the store's (the request's total, one
// read), so every step costs the same number of store statements whether it is the 10th or the 60th, and the limits'
// own share of it is a fixed few statements. Counted in the store's units (test/store-statements.ts: reads, writes and
// BEGIN/COMMIT), with a run WITHOUT limits as the baseline — the same method as the `countingJournal` pattern in
// journal-growth.test.ts.
import { describe, it, expect } from 'vitest';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { ownJournal } from './own-journal.js';
import { countStoreStatements } from './store-statements.js';

// PL135 (review finding 5): the run's limits (`cfg:limits` → `run_details`), its admission and its lock moved from Journal
// keys onto the store, so the count is `readRun` calls + the store's statements (test/store-statements.ts; reads, writes and
// BEGIN/COMMIT), in the same window: a limit check that moved its per-step reads into store statements is counted.
// NOT counted: the store's reads of the PRICING document (`ext_records` `registry:pricing`), read live where a step is
// priced (pricing.ts readPricing). On the base (2cf7b992) that read was a Journal `get('__pricing__')`, which this test
// never counted (it counts `readRun`, the run's full record set, not point reads); counting it now would add a fact the
// test did not hold. It is a point read of a document, not of the run.
const isPricingRead = (sql: string, params: unknown[]): boolean => /\bgnl_ext_records\b/.test(sql) && params.includes('registry:pricing');
// (Since PL135 the counts are read through the counter object: the destructured `readRunCalls` this file used before
// copied the getter's value at creation, 0, so the readRun assertions below compared 0 with 0.)

/**
 * Wraps the journal with a counter: counts `readRun` calls (behavior is delegated as-is — the SAME pattern as
 * journal-growth.test.ts) and the store's statements (see above). Read the counts through the returned object (getters).
 */
async function countReadRun(inner: InMemoryJournal) {
  let readRunCalls = 0;
  // A store-made journal of its own over `inner`, `readRun` counted on the instance (a spread copy has no port,
  // PL75d); every other member is the store's, as the copy's forwarded ones were.
  const j = ownJournal(inner, (real) => ({
    readRun: (r: string) => { readRunCalls++; return real.readRun!(r); },
  }));
  const store = await countStoreStatements(j, { ignore: isPricingRead });
  return {
    j, store,
    get readRunCalls() { return readRunCalls; },
    /** readRun calls + the store's statements. */
    get total() { return readRunCalls + store.statements; },
  };
}

/** A K-step tool-call storm: the model calls `work` with a DIFFERENT argument each time
 *  (so it doesn't trigger the loopDetection chain), then writes final text. */
function buildAgent(k: number) {
  let realRuns = 0;
  const work = tool({
    description: 'work',
    inputSchema: z.object({ i: z.number() }),
    execute: async () => {
      realRuns++;
      return { ok: true };
    },
  });
  const model = createMockModel(async ({ prompt }: any) => {
    const done = countToolResults(prompt);
    if (done < k) return toolCallResult('work', `call-${done}`, { i: done }); // a DIFFERENT arg at each step
    return finalTextResult('done');
  });
  return { work, model, calls: () => realRuns };
}

const LOOSE = { maxTokens: 1_000_000, maxCostUsd: 1_000, maxToolCalls: 1_000, loopDetection: { maxRepeats: 1_000 } };
// MEASURED on this branch (in-memory store, mock model; the same on every run): a step of the storm costs 55 statements without
// limits and 76 with them (all four limit kinds ON): the limits' own share is 21 statements a step; a delegated sub-agent costs
// 116 without limits and 125 with them: 9 a sub-agent.
const LIMITS_PER_STEP = 21;
const LIMITS_PER_SUB_AGENT = 9;

/** The statements (readRun calls + the store's) of one K-step storm run, with limits ON or OFF. */
async function stormTotal(k: number, on: boolean): Promise<{ total: number; readRun: number }> {
  const c = await countReadRun(new InMemoryJournal());
  const { work, model, calls } = buildAgent(k);
  const res = await runDurable({
    runId: `perf-${k}-${on ? 'on' : 'off'}`, journal: c.j as any, model, tools: { work }, prompt: 'start', stopWhen: stepCountIs(k + 5),
    ...(on ? { limits: LOOSE } : {}),
  } as any);
  expect((res as any).text).toContain('done');
  expect(calls()).toBe(k); // all K tool calls ACTUALLY ran (no limit blocked incorrectly)
  const out = { total: c.total, readRun: c.readRunCalls };
  console.log(`[limits-perf] ${k} steps, limits ${on ? 'ON' : 'OFF'}: readRun ${c.readRunCalls} + store statements ${c.store.statements} (reads ${c.store.reads}, writes ${c.store.writes}, tx ${c.store.tx}; pricing reads not counted ${c.store.ignored})`);
  c.store.stop();
  return out;
}

describe('performance proof — limits cost O(1) per step (independent of the steps already taken)', () => {
  it('a 60-step run: with limits ON, a step costs the SAME statements at step 10 as at step 60, and the limits add a fixed few', async () => {
    // ALL limit types (maxTokens/maxCostUsd/maxToolCalls/loopDetection) ON at the same time — previously checkToolGate ITSELF did
    // 2 separate readRuns (loop scan + scopedUsage) and enforceStepLimits 1 readRun on EVERY model step (+1 per sub-run under
    // fan-out), so a 60-step run produced dozens-to-hundreds of readRuns. The limits are deliberately LOOSE so none is exceeded
    // (only performance is being measured).
    const on = { 10: await stormTotal(10, true), 30: await stormTotal(30, true), 60: await stormTotal(60, true) };
    const off = { 10: await stormTotal(10, false), 60: await stormTotal(60, false) };
    const slope = (a: { total: number }, b: { total: number }, steps: number) => (b.total - a.total) / steps;

    // PROOF OF O(1) PER STEP: the cost of the steps 10→30 and of the steps 30→60 is the same per step — it did NOT GROW with
    // the number of steps already taken (an O(N) scan per step would make the second slope larger).
    expect(slope(on[30], on[60], 30), `totals ${on[10].total} / ${on[30].total} / ${on[60].total}`).toBe(slope(on[10], on[30], 20));
    // The limits' own share of a step is a fixed few statements, whatever the length of the run.
    const share = slope(on[10], on[60], 50) - slope(off[10], off[60], 50);
    expect(share, `limits share of a step: ON ${slope(on[10], on[60], 50)} - OFF ${slope(off[10], off[60], 50)}`).toBeLessThanOrEqual(LIMITS_PER_STEP);
    // The run's whole record set is never pulled: at most the replay cache's ONE bulk read per run (run.ts loadReplayCache).
    expect(on[60].readRun, 'readRun calls of the 60-step run').toBeLessThanOrEqual(2);
  });

  it('with fan-out (sub-agents) too, the cost is proportional to the sub-agent COUNT, NOT step count', async () => {
    // The parent delegates to a sub-agent N times (each running a step in its own run): the cost grows by the same number of
    // statements for every sub-agent added, and the limits' share of a sub-agent is a fixed few.
    const { createAgentTool } = await import('../src/agent-tool.js');
    const fanOut = async (N: number, on: boolean) => {
      const c = await countReadRun(new InMemoryJournal());
      const limits = { maxTokens: 1_000_000, maxCostUsd: 1_000 };
      const childModel = createMockModel(async () => finalTextResult('expert answer'));
      const expert = createAgentTool({ journal: c.j as any, model: childModel, ...(on ? { limits } : {}) }, { description: 'delegate' });
      const parentModel = createMockModel(async ({ prompt }: any) => {
        const done = countToolResults(prompt);
        if (done < N) return toolCallResult('agent_expert', `call-${done}`, { task: `question-${done}` });
        return finalTextResult('all done');
      });
      const res = await runDurable({
        runId: 'perf-parent', journal: c.j as any, model: parentModel, tools: { agent_expert: expert }, prompt: 'delegate',
        stopWhen: stepCountIs(N + 5), ...(on ? { limits } : {}),
      } as any);
      expect((res as any).text).toContain('all done');
      console.log(`[limits-perf] fan-out ${N}, limits ${on ? 'ON' : 'OFF'}: readRun ${c.readRunCalls} + store statements ${c.store.statements} (reads ${c.store.reads}, writes ${c.store.writes}, tx ${c.store.tx}; pricing reads not counted ${c.store.ignored})`);
      c.store.stop();
      return { total: c.total, readRun: c.readRunCalls };
    };
    const on = { 2: await fanOut(2, true), 5: await fanOut(5, true), 10: await fanOut(10, true) };
    const off = { 2: await fanOut(2, false), 10: await fanOut(10, false) };
    expect((on[10].total - on[5].total) / 5, `totals ${on[2].total} / ${on[5].total} / ${on[10].total}`).toBe((on[5].total - on[2].total) / 3);
    const share = (on[10].total - on[2].total) / 8 - (off[10].total - off[2].total) / 8;
    expect(share, 'the limits\' share of one sub-agent').toBeLessThanOrEqual(LIMITS_PER_SUB_AGENT);
    expect(on[10].readRun, 'readRun calls (ceiling: the replay cache of the parent and of each sub-agent)').toBeLessThanOrEqual(2 + 10 * 2);
  });
});

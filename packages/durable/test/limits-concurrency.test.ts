// AUDIT (Finding A): the count of succeeded tool calls must not lose updates under concurrency. The AI SDK runs a model
// step's tools in PARALLEL via `Promise.all`, so several calls end at once; a read-then-write count would let the second
// write clobber the first's increment (succeededToolCalls undercounted → maxToolCalls silently UNDER-enforced, a
// limit-BYPASS direction). The count is the store's `request_totals`, written in each call's own ending transaction
// (`endCall`); this test proves that ALL concurrent succeeded endings are counted — through the store's ending and the
// EXPORTED `checkToolGate`, without touching its rows (black-box verification).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage } from '../src/index.js';
import { checkToolGate } from '../src/limits.js';
import { scopeOf } from '../src/store-scope.js';
import { argsHash } from '../src/hash.js';
import { seedRun } from './store-seed.js';

// A call's argument digest as the engine computes it (`argsHash`, 16 lower-case hex).
const h = (s: string): string => argsHash({ s });

/** `n` calls of the run, each claimed through the store; returns a way to END each one (the store's own counting write). */
async function claimed(journal: object, runId: string, n: number) {
  const s = await scopeOf(journal, 'limits-concurrency');
  const epoch = await seedRun(journal, runId);
  const holders: Array<{ call: Record<string, unknown>; holder: unknown }> = [];
  for (let i = 0; i < n; i++) {
    const call = { callId: `c-${runId}-call-${i}`, toolCallId: `call-${i}`, toolName: 'noop', callAddress: `${runId}:tool:call-${i}`, argsHash: h(String(i)), sideEffect: false };
    const taken: any = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${call.callId}` } as never);
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    holders.push({ call, holder: taken.holder });
  }
  const end = (i: number, ending: unknown) => s.store.toolCalls.endCall({ ...s.at, runId, holder: holders[i]!.holder, ending } as never) as Promise<any>;
  return { end };
}

describe('AUDIT Finding A — a call counted at its ending does NOT lose updates under concurrency', () => {
  it('10 parallel succeeded endings → succeededToolCalls EXACTLY 10 (no lost update)', async () => {
    const journal = new InMemoryStorage().runs;
    const runId = 'concurrent-run';
    const c = await claimed(journal, runId, 10);

    // The endings of 10 tool calls land concurrently — the SAME load pattern as the real AI SDK executing
    // parallel tools of the same model step via Promise.all.
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => c.end(i, { state: 'succeeded', result: i })));
    expect(answers.map((a) => a.outcome), 'setup: every ending was written').toEqual(Array(10).fill('written'));

    // Verify the count only through the EXPORTED `checkToolGate` (maxToolCalls) API — black-box verification.
    const atExactly10 = await checkToolGate(journal, runId, 'noop', h('next'), { maxToolCalls: 10 });
    expect(atExactly10).toBeDefined(); // if all 10 tools were REALLY counted, it REACHED 10 → the NEXT call must be blocked
    expect(atExactly10?.kind).toBe('maxToolCalls');
    expect(atExactly10?.detail).toMatchObject({ value: 10, limit: 10 });

    const under11 = await checkToolGate(journal, runId, 'noop', h('next'), { maxToolCalls: 11 });
    expect(under11).toBeUndefined(); // 10 < 11 → should not be blocked yet (a lost update would be < 10; the assertion above is the real proof)
  });

  it('20 concurrent calls mixing succeeded + failed → only succeeded ones are counted, none is lost', async () => {
    const journal = new InMemoryStorage().runs;
    const runId = 'concurrent-run-2';
    const c = await claimed(journal, runId, 20);

    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      c.end(i, i % 2 === 0 ? { state: 'succeeded', result: i } : { state: 'failed', error: 'boom', sideEffect: false })));

    // 10 succeeded (even indices) → maxToolCalls=10 should be reached EXACTLY.
    const gate = await checkToolGate(journal, runId, 'noop', h('next'), { maxToolCalls: 10 });
    expect(gate).toBeDefined();
    expect(gate?.detail).toMatchObject({ value: 10, limit: 10 });
  });
});

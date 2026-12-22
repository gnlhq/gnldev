// K1 — THE BLOCKED SENTINEL: the AI SDK's executeTools swallows the error thrown from tool.execute
// and converts it to 'tool-error' → the run does NOT stop. If block errors (OutcomeUnknown/RetryLimit/RunBusy)
// were THROWN inside the loop, the model would see the error text and could produce a NEW
// toolCallId with the SAME arguments — since a fresh key means a fresh record, the exactly-once protection would be BREACHED (double charge).
// Solution: inside runDurable a sentinel (__gnl_blocked) is returned → composeStopWhen stops the loop →
// runDurableInner converts it to the real typed error and throws. This file locks down that contract:
//   - a stubborn model (retrying with a new toolCallId after seeing the error) CANNOT get around the protection,
//   - runDurable throws the OLD typed error to the caller (the external contract doesn't change) — except for an
//     idempotent call at its ceiling, which is a failed call answered with its recorded error, not a failed run (X1),
//   - behavior for direct durableTool users (MCP server, manual wrapping) does NOT change: throw.
import { describe, it, expect } from 'vitest';
import {
  InMemoryJournal,
  runKeys,
  runDurable,
  durableTool,
  RetryLimitExceededError,
  OutcomeUnknownError,
  RunBusyError,
  declareInDoubtNotDone,
  pendingWork,
} from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { mintCallId } from '../src/call-identity.js';
import { modelRecord, seedRunningCall, seedModelStep, readToolEntry } from './store-seed.js';
import { UNKNOWN as NOBODY } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';

const STALE_MS = 60_000; // above CLAIM_TTL_MS (30s) — definitely stale

/** The run's model step 0 (answered through the store: it asked for the call `call-1`), so a resumed run is at its tool call. */
async function steppedRun(journal: InMemoryJournal, runId: string, withCall = true): Promise<number> {
  const content = withCall ? [{ type: 'tool-call', toolCallId: mintCallId('call-1', runId, 0, 0), toolName: 'chargeCard', input: JSON.stringify({ amount: 20 }) }] : [];
  return seedModelStep(journal, runId, modelRecord(2, { content, finishReason: 'tool-calls' }), { end: 'open', caller: NOBODY });
}

/** Crash window: the side effect HAS RUN (counter is 1) but the call's claim is still 'running', unrenewed (through the store). */
async function crashWindow(journal: InMemoryJournal, runId: string, toolCallId: string, ageMs = STALE_MS, withCall = true) {
  await seedRunningCall(journal, runId, await steppedRun(journal, runId, withCall), toolCallId, { toolName: 'chargeCard', claimTtlMs: 30_000, ageMs });
}

/** A call whose attempt ended `failed` (side-effecting, undeclared: a timeout that may have gone through), through the store. */
async function failedCall(journal: InMemoryJournal, runId: string, toolCallId: string) {
  const s = await scopeOf(journal, 'blocked-sentinel');
  const epoch = await steppedRun(journal, runId);
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: 'chargeCard', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true };
  const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 30_000, holdId: `h-${call.callId}` } as never);
  if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
  await s.store.toolCalls.endCall({ ...s.at, runId, holder: taken.holder, ending: { state: 'failed', error: 'timeout' } } as never);
}

/** Stubborn model: call-1 on the first turn; if it sees a tool result (including an error) it tries call-2 with the SAME arguments. */
function stubbornModel(gen: { calls: number }) {
  return createMockModel(async ({ prompt }: any) => {
    gen.calls++;
    const done = countToolResults(prompt);
    if (done === 0) return toolCallResult('chargeCard', 'call-1', { amount: 20 });
    return toolCallResult('chargeCard', 'call-2', { amount: 20 }); // bypass attempt
  });
}

describe('K1 — blocked sentinel: the model cannot bypass the protection', () => {
  it('stale running + stubborn model: the loop STOPS, call-2 is never produced, a typed error is thrown', async () => {
    const journal = new InMemoryJournal();
    let charges = 1; // the card was charged BEFORE the crash (the essence of the window)
    await crashWindow(journal, 'k1', mintCallId('call-1', 'k1', 0, 0));
    const gen = { calls: 0 };

    await expect(
      runDurable({
        model: stubbornModel(gen),
        journal,
        runId: 'k1',
        prompt: 'issue a refund',
        tools: {
          chargeCard: { execute: async () => { charges++; return { charged: 20 }; } } as any,
        },
      }),
    ).rejects.toThrow(OutcomeUnknownError);

    expect(charges).toBe(1); // ✅ NO double charge — the promise itself
    expect(gen.calls).toBe(0); // the first turn is the store's record (replayed), and the model never made it to a SECOND turn (composeStopWhen stopped it)
    // the bypass call never came into existence: the run's calls hold call-1 only, none for call-2
    const sc = await scopeOf(journal, 'k1');
    const calls = await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: 'k1' } as never);
    expect(calls.length, 'setup: the call in doubt is on the store').toBeGreaterThan(0);
    expect(JSON.stringify(calls, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(mintCallId('call-2', 'k1', 1, 0));
  });

  it('failed record (side-effecting, undeclared): runDurable throws OutcomeUnknownError', async () => {
    const journal = new InMemoryJournal();
    let charges = 0;
    await failedCall(journal, 'k2', mintCallId('call-1', 'k2', 0, 0));
    const gen = { calls: 0 };

    await expect(
      runDurable({
        model: stubbornModel(gen),
        journal,
        runId: 'k2',
        prompt: 'issue a refund',
        tools: {
          chargeCard: { execute: async () => { charges++; return { charged: 20 }; } } as any,
        },
      }),
    ).rejects.toThrow(OutcomeUnknownError);
    expect(charges).toBe(0);
    expect(gen.calls, 'the first turn is the store\'s record; the model is not asked again').toBe(0);
  });

  // Ruling X1 (K-1 round 6; AA3 round 7): an idempotent call that reached its ceiling is a FAILED CALL, not a failed
  // run. Its step executed again (here: a fresh runDurable over the call's record, before any later step consumed the
  // failure) answers the call with its RECORDED final error, the body does not run, and the run goes on. The ceiling
  // still holds for a DIRECT caller of the tool: RetryLimitExceededError, the recorded error as its `cause` (Y2).
  // The record is the one the engine itself writes at the ceiling: three in-step attempts of a direct call (Q6.1).
  async function atTheCeiling(runId: string, bodies: { n: number }) {
    const journal = new InMemoryJournal();
    await steppedRun(journal, runId);
    const direct = durableTool(
      { idempotent: true, execute: async () => { bodies.n++; throw new Error('boom'); } },
      { journal, runId },
      'chargeCard',
    );
    await expect(direct.execute!({ amount: 20 }, { toolCallId: mintCallId('call-1', runId, 0, 0) })).rejects.toThrow('boom');
    expect(bodies.n, 'setup: three attempts inside one call (the default maxRetries)').toBe(3);
    const record = await readToolEntry(journal, runId, runKeys.tool(runId, mintCallId('call-1', runId, 0, 0)));
    expect({ status: record?.status, attempts: record?.attempts }, 'setup: the call is failed at its ceiling').toEqual({ status: 'failed', attempts: 3 });
    return { journal, direct };
  }

  it('idempotent tool with maxRetries exhausted: the run goes on, the model is told the recorded error, no body runs (X1)', async () => {
    const bodies = { n: 0 };
    const { journal } = await atTheCeiling('k3', bodies);
    const told: string[] = [];
    const gen = { calls: 0 };
    const model = createMockModel(async ({ prompt }: any) => {
      gen.calls++;
      if (countToolResults(prompt) === 0) return toolCallResult('chargeCard', 'call-1', { amount: 20 });
      for (const m of prompt) {
        if (m.role !== 'tool') continue;
        for (const p of m.content ?? []) if (p?.type === 'tool-result') told.push(JSON.stringify(p.output ?? p.result ?? p));
      }
      return finalTextResult('gave up on the card');
    });

    const result = await runDurable({
      model,
      journal,
      runId: 'k3',
      prompt: 'try',
      tools: {
        chargeCard: { idempotent: true, execute: async () => { bodies.n++; return { ok: true }; } } as any,
      },
    });

    expect(result.text, 'the run went on to the model\'s answer (no RetryLimitExceededError at the run)').toBe('gave up on the card');
    expect(bodies.n, 'no body ran over the recorded ceiling').toBe(3);
    expect(told, 'the model was handed exactly one tool result').toHaveLength(1);
    expect(told[0], 'the model was told the recorded final error').toMatch(/boom/);
    expect(told[0], 'with the attempt count in its text').toMatch(/\b3\b[^"]{0,40}attempt|attempt[^"]{0,40}\b3\b/i);
    expect(gen.calls, 'turn 1 is the store\'s record (replayed); the model is asked once, after the recorded error').toBe(1);
  });

  it('idempotent tool with maxRetries exhausted, DIRECT caller: RetryLimitExceededError with the recorded error as its cause (X1/Y2)', async () => {
    const bodies = { n: 0 };
    const { direct } = await atTheCeiling('k3d', bodies);
    let refused: unknown;
    try {
      await direct.execute!({ amount: 20 }, { toolCallId: mintCallId('call-1', 'k3d', 0, 0) });
    } catch (err) { refused = err; }
    expect(refused, 'a further direct call is refused').toBeInstanceOf(RetryLimitExceededError);
    const cause = (refused as Error).cause as { message?: string } | undefined;
    expect(String(cause?.message ?? cause ?? ''), 'the refusal\'s cause is the recorded final error').toMatch(/boom/);
    expect(bodies.n, 'no body ran over the ceiling').toBe(3);
  });

  it('FRESH running (another executor in-flight): throws with type RunBusyError, execute does not run', async () => {
    const journal = new InMemoryJournal();
    let charges = 0;
    await crashWindow(journal, 'k4', mintCallId('call-1', 'k4', 0, 0), 0); // a claim renewed just now: its holder is alive
    const gen = { calls: 0 };

    await expect(
      runDurable({
        model: stubbornModel(gen),
        journal,
        runId: 'k4',
        prompt: 'issue a refund',
        tools: {
          chargeCard: { execute: async () => { charges++; return { charged: 20 }; } } as any,
        },
      }),
    ).rejects.toThrow(RunBusyError);
    expect(charges).toBe(0);
    expect(gen.calls, 'the first turn is the store\'s record; the model is not asked again').toBe(0);
  });

  it('resume after a person answered "it did not run": deliberate re-run + final answer (the approval alone does not)', async () => {
    const journal = new InMemoryJournal();
    let charges = 1;
    await crashWindow(journal, 'k5', mintCallId('call-1', 'k5', 0, 0));
    const gen = { calls: 0 };
    const model = createMockModel(async ({ prompt }: any) => {
      gen.calls++;
      if (countToolResults(prompt) === 0) return toolCallResult('chargeCard', 'call-1', { amount: 20 });
      return finalTextResult('refund complete');
    });

    const args = {
      model,
      journal,
      runId: 'k5',
      prompt: 'issue a refund',
      approvals: { [mintCallId('call-1', 'k5', 0, 0)]: true },
      tools: {
        chargeCard: { execute: async () => { charges++; return { charged: 20 }; } } as any,
      },
    };
    await expect(runDurable(args)).rejects.toThrow(OutcomeUnknownError);
    expect(charges).toBe(1);
    const key = runKeys.tool('k5', mintCallId('call-1', 'k5', 0, 0));
    // The call as the operator reads it (`gnl pending`'s in-doubt list), the form a person's answer is given on.
    const call = (await pendingWork(journal)).inDoubt.find((c) => c.key === key);
    expect(call, 'the call in doubt is listed').toBeDefined();
    expect(await declareInDoubtNotDone(journal, call!, { by: 'operator' })).toBe(true);
    const result = await runDurable(args);
    expect(result.text).toBe('refund complete');
    expect(charges).toBe(2); // by human decision, and ONLY once more
    expect(result.interrupts).toEqual([]);
  });

  it('direct durableTool (outside the loop) contract UNCHANGED: throw', async () => {
    const journal = new InMemoryJournal();
    let charges = 1;
    await crashWindow(journal, 'k6', 'call-1', STALE_MS, false);
    const dt = durableTool(
      { execute: async () => { charges++; return { charged: 20 }; } },
      { journal, runId: 'k6' }, // NO blockedAsSentinel → old behavior
      'chargeCard',
    );
    await expect(dt.execute!({ amount: 20 }, { toolCallId: 'call-1' })).rejects.toThrow(
      OutcomeUnknownError,
    );
    expect(charges).toBe(1);
  });
});

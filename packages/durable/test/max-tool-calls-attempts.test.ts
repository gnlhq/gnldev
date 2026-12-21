// AUDIT C3 — `maxToolCalls` must bound side-effect ATTEMPTS, not only SUCCESSES.
//
// The hole: a side-effecting tool that is invoked and then fails with a plain failure (ToolDidNotRunError;
// any other throw is an unknown outcome and stops the run) records 'failed'. The old counter incremented ONLY for
// 'succeeded' records, so a flaky side-effect tool could run an UNBOUNDED number of REAL executions
// (real charges) while `succeededToolCalls` stayed at 0 → `maxToolCalls` never fired.
//
// The fix (protection-hardening, backward-compatible in spirit — it can only make the limit STRICTER):
// a SIDE-EFFECT tool whose execute was actually INVOKED counts toward maxToolCalls whether it ends
// 'succeeded' OR 'failed'. A read-only tool (idempotent:true / sideEffect:false) that fails does NOT
// count (it did no side effect).
import { describe, it, expect } from 'vitest';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { RunLimitExceededError } from '../src/limits.js';
import { ToolDidNotRunError } from '../src/index.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

describe('AUDIT C3 — maxToolCalls bounds side-effect ATTEMPTS (not only successes)', () => {
  it('a side-effect tool that is INVOKED then FAILS (ToolDidNotRunError) is bounded by maxToolCalls (each failed attempt counts)', async () => {
    const journal = new InMemoryJournal();
    let realCharges = 0;
    // A flaky side-effect tool: it is INVOKED (the attempt is counted) and then fails with the body's own
    // "I did not run" (ToolDidNotRunError) → the AI SDK swallows the throw into a 'tool-error' part and the
    // model calls it again. (A side-effecting body that throws anything else is an unknown outcome — R12 —
    // and stops the run on the outcome question, so it could never loop here.)
    // No idempotent/sideEffect flag → treated as a side effect by default (safe default).
    const chargeCard = tool({
      description: 'charge the customer card',
      inputSchema: z.object({ amount: z.number() }),
      execute: async () => {
        realCharges++; // the attempt was invoked: it counts toward maxToolCalls
        throw new ToolDidNotRunError('gateway refused the charge before posting it');
      },
    });
    // The model keeps calling chargeCard (a fresh toolCallId + fresh args each time → each is a genuine
    // new charge attempt, no duplicate/loop guard involved), until it "gives up" after many attempts.
    const model = createMockModel(async ({ prompt }: any) => {
      const done = countToolResults(prompt);
      if (done < 8) return toolCallResult('chargeCard', `call-${done + 1}`, { amount: done + 1 });
      return finalTextResult('Giving up.');
    });

    // maxToolCalls:3 → after 3 real charge ATTEMPTS the gate must block the 4th BEFORE it executes.
    await expect(
      runDurable({
        runId: 'c3-run', journal, model, tools: { chargeCard },
        prompt: 'charge the card', stopWhen: stepCountIs(20),
        limits: { maxToolCalls: 3 },
      }),
    ).rejects.toBeInstanceOf(RunLimitExceededError);

    // The heart of C3: EXACTLY 3 real charges happened — NOT 8. Before the fix the counter stayed 0 and
    // all 8 attempts (8 real charges) executed while the "limit" never fired.
    expect(realCharges).toBe(3);
    // The 4th call was blocked PROSPECTIVELY — nothing written for it.
    // (Read through the store: the three attempted calls have rows, the fourth has none.)
    const toolRows = (await journal.readRun('c3-run')).filter((e) => e.key.startsWith('c3-run:tool:'));
    expect(toolRows).toHaveLength(3);
  });

  it('a READ-ONLY (idempotent) tool that fails does NOT count toward maxToolCalls (no side effect done)', async () => {
    const journal = new InMemoryJournal();
    let attempts = 0;
    // idempotent:true → read-only. Failing it did no side effect, so a failure must NOT consume the budget.
    const flakyRead = tool({
      description: 'read a value (idempotent, no side effect)',
      inputSchema: z.object({ q: z.number() }),
      idempotent: true,
      execute: async () => {
        attempts++;
        if (attempts <= 4) throw new Error('transient read error');
        return { ok: true };
      },
    });
    // Q6.1: an idempotent tool is attempted again by the engine inside the SAME step (up to maxRetries = 3),
    // so the 4 failures and the success are spread over two model calls: call-1 fails 3 attempts (the model
    // is handed the error), call-2 fails its 4th attempt and succeeds on its 5th. Then the model finishes.
    const model = createMockModel(async ({ prompt }: any) => {
      const done = countToolResults(prompt);
      if (done < 2) return toolCallResult('flakyRead', `call-${done + 1}`, { q: done + 1 });
      return finalTextResult('Read done.');
    });

    // maxToolCalls:1 — with ONLY 1 success allowed. The 4 read FAILURES must not count; only the single
    // success counts. So the run completes (the success is the 1st and only counted call).
    const res = await runDurable({
      runId: 'c3-read', journal, model, tools: { flakyRead },
      prompt: 'read', stopWhen: stepCountIs(20),
      limits: { maxToolCalls: 1 },
    });
    expect(res.text).toContain('Read done.');
    expect(attempts).toBe(5); // 4 failed + 1 succeeded, none of the failures were blocked (3 in call-1, 1 + the success in call-2)
  });
});

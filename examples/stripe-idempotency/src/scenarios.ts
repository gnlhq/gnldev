// The three scenarios, as functions that MEASURE and return numbers.
//
// They used to live inline in demo.ts, computing counts into module-scope variables and printing
// them. That made the proof unusable as a test: the only way to run it was to print it. Since this
// example is the README's only evidence that the guarantee reaches the PROVIDER — not just the
// journal — "nothing runs it" was the gap worth closing. demo.ts still prints, and
// test/stripe-idempotency.test.ts asserts, from these same functions.
//
// Every scenario has the same shape: the charge succeeds at the provider, then the process "crashes"
// before the result is durably recorded.
import { InMemoryJournal, durableTool, runIdentity, STAFF } from '@gnldev/durable';
import type { DurableCtx } from '@gnldev/durable';
import { MockStripe } from './mock-stripe.js';

export interface Outcome {
  /** How many times the tool's own `execute` body ran. */
  executeCalls: number;
  /** How many charges the provider actually recorded. */
  charges: number;
  /** What the second attempt returned, when the scenario has one. */
  result?: unknown;
  /** The error the crashing first attempt threw, for the demo to print. */
  firstAttemptError?: string;
  /** The idempotency key each execution of the body received, in order (scenario B). */
  keys?: string[];
  /** The approvals the run's context carried (scenario B: none). */
  approvals?: Record<string, boolean>;
  /** How many times the scenario's own code called the tool's `execute` (scenario B: once — the retry is the engine's). */
  callsFromExample?: number;
}

/**
 * A) Unprotected — no @gnldev/durable at all.
 *
 * The naive retry mints a FRESH idempotency key, so Stripe sees two unrelated requests. This is the
 * incident, and the test asserts it still reproduces: without it the comparison below proves nothing.
 */
export async function scenarioUnprotected(): Promise<Outcome> {
  const stripe = new MockStripe();
  let executeCalls = 0;
  const chargeNaive = async (amount: number) => {
    executeCalls++;
    return stripe.chargesCreate(
      { amount, currency: 'usd' },
      { idempotencyKey: `naive-${executeCalls}-${Math.random().toString(36).slice(2)}` },
    );
  };
  await chargeNaive(2000); // original attempt (succeeds at Stripe)
  await chargeNaive(2000); // crash+resume → naive retry, NEW key
  return { executeCalls, charges: stripe.chargeCount };
}

/**
 * B) With GNL, the tool declared `idempotent: true`, NO recover() hook, NO approval.
 *
 * A side-effecting tool that throws is an unknown outcome: gnl does not run it again on its own — unless the
 * tool says a repeat is harmless. This one does (`idempotent: true`): it hands gnl's key to a provider that
 * dedups by it. So when the body throws, the ENGINE attempts it again inside the same call, at once, with the
 * SAME key, within `maxRetries`, and nobody is asked. The example calls `execute` once; the body genuinely runs
 * a second time; the provider collapses it onto the first charge — the key is deterministic
 * (`${runId}:${toolCallId}`).
 */
export async function scenarioIdempotentRetry(): Promise<Outcome> {
  const stripe = new MockStripe();
  let executeCalls = 0;
  const keys: string[] = [];
  const chargeCard = {
    // A payment IS a side effect; `idempotent: true` says repeating it with the same key is harmless.
    sideEffect: true,
    idempotent: true,
    execute: async (input: { amount: number }, options: any) => {
      executeCalls++;
      keys.push(options.idempotencyKey);
      // Real Stripe SDK: stripe.charges.create({ amount, currency: 'usd' }, { idempotencyKey: options.idempotencyKey });
      const charge = await stripe.chargesCreate({ amount: input.amount, currency: 'usd' }, { idempotencyKey: options.idempotencyKey });
      if (executeCalls === 1) throw new Error('CRASH: Stripe committed the charge but the connection dropped BEFORE the response reached the process');
      return charge;
    },
  };
  // Who the charge runs for: the checkout service itself (staff), said out loud. No approvals.
  const approvals: Record<string, boolean> = {};
  const ctx: DurableCtx = { journal: new InMemoryJournal(), runId: 'order-77', identity: runIdentity(STAFF, 'order-77'), approvals };
  const dt = durableTool(chargeCard as any, ctx, 'chargeCard');

  // The example's own calls of the tool, counted: ONE. Attempt 1 throws AFTER Stripe commits; the engine
  // attempts it again inside that call, with the same key.
  let callsFromExample = 0;
  const call = (args: { amount: number }) => { callsFromExample++; return dt.execute!(args, { toolCallId: 'call-charge' } as any); };
  const result = await call({ amount: 2000 });
  return { executeCalls, charges: stripe.chargeCount, result, keys, approvals, callsFromExample };
}

/**
 * C) With GNL + a `recover()` hook (the H9 ladder).
 *
 * Asks the provider "did this idempotencyKey already succeed?" before retrying, so `execute` never
 * runs a second time and no human approval is needed. The strongest of the three: one execute, one
 * charge.
 */
export async function scenarioRecover(): Promise<Outcome> {
  const stripe = new MockStripe();
  let executeCalls = 0;
  const chargeCard = {
    sideEffect: true,
    execute: async (input: { amount: number }, options: any) => {
      executeCalls++;
      const charge = await stripe.chargesCreate({ amount: input.amount, currency: 'usd' }, { idempotencyKey: options.idempotencyKey });
      if (executeCalls === 1) throw new Error('CRASH: Stripe committed the charge but the connection dropped BEFORE the response reached the process');
      return charge;
    },
    recover: async (_input: unknown, { idempotencyKey }: { idempotencyKey: string }) => {
      const existing = await stripe.findByIdempotencyKey(idempotencyKey);
      return existing ? { done: true, output: existing } : { done: false };
    },
  };
  const ctx: DurableCtx = { journal: new InMemoryJournal(), runId: 'order-78', identity: runIdentity(STAFF, 'order-78') }; // NO approvals — recover() resolves it
  const dt = durableTool(chargeCard as any, ctx, 'chargeCard');

  let firstAttemptError: string | undefined;
  try {
    await dt.execute!({ amount: 2000 }, { toolCallId: 'call-charge' } as any);
  } catch (e: any) {
    firstAttemptError = e.message;
  }
  const result = await dt.execute!({ amount: 2000 }, { toolCallId: 'call-charge' } as any); // recover() answers
  return { executeCalls, charges: stripe.chargeCount, result, firstAttemptError };
}

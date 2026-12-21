// Provider-side exactly-once, asserted instead of printed.
//
// This example is the README's only evidence for the strongest claim in the project: that the
// guarantee does not stop at the journal but reaches the PROVIDER, through the `idempotencyKey`
// `durable-tool.ts` injects into every tool's `execute` options. Until now nothing ran it —
// `pnpm demo` printed a table for a human, typecheck proved it compiles, and CI did neither. A
// regression in that injection would have left the cited proof silently wrong.
//
// No Stripe account and no network: `MockStripe` implements the same Idempotency-Key contract the
// real SDK does — a repeated key returns the FIRST charge instead of creating a second.
//
// The scenarios are the same functions `demo.ts` calls, so the printed table and these assertions
// cannot disagree.
import { describe, it, expect } from 'vitest';
//
// PROPOSED SURFACE for scenario B (Q6, answered 2026-11-15: an `idempotent: true` tool that throws is retried by the
// ENGINE, inside the same step, at once, with the same idempotency key, up to `maxRetries`, and nobody is asked).
// `src/scenarios.ts` exports `scenarioIdempotentRetry(): Promise<Outcome>` where the tool is declared
// `idempotent: true`, the run's context carries NO approvals, the scenario calls `execute` ONCE, and `Outcome` carries:
// `callsFromExample?: number` — how many times the scenario's own code called the tool's `execute` (1 here; the
// retry is the engine's, not the example's) — beside `executeCalls` (body runs), `keys?: string[]` (the key each body
// run received, in order) and `approvals?: Record<string, boolean>` (the approvals the context carried).
import * as scenarios from '../src/scenarios.js';
import { scenarioUnprotected, scenarioRecover } from '../src/scenarios.js';

describe('the exactly-once guarantee reaches the payment provider', () => {
  // The control. Without a reproducing incident the other two prove nothing — they would just be
  // two ways of charging once on a code path that never double-charges.
  it('A) unprotected: a naive retry with a fresh key charges TWICE', async () => {
    const r = await scenarioUnprotected();
    expect(r.executeCalls).toBe(2);
    expect(r.charges, 'the unprotected path no longer reproduces the double charge').toBe(2);
  }, 30_000);

  // The interesting one: the tool is declared `idempotent: true` — it hands gnl's key to a provider that dedups
  // by it — so when the body throws the ENGINE runs it again by itself, within `maxRetries`, with the SAME key and
  // without asking anyone. The example's code calls `execute` once; the body genuinely runs a second time; the
  // provider collapses it onto the first charge.
  it('B) idempotent retry: the example calls execute ONCE, the engine runs the body twice with the same key and no approval, the provider records ONE charge', async () => {
    const scenario = (scenarios as Record<string, unknown>).scenarioIdempotentRetry as undefined | (() => Promise<any>);
    expect(typeof scenario, 'the example must export scenarioIdempotentRetry (the tool declared idempotent: true; ruling S2)').toBe('function');
    const r = await scenario!();
    expect(r.callsFromExample, 'the example\'s own code must call execute exactly once: the retry is the engine\'s (Q6)').toBe(1);
    expect(r.executeCalls, 'the engine did not run the idempotent tool\'s body again after its throw').toBe(2);
    expect(r.charges, 'the injected idempotencyKey stopped reaching the provider').toBe(1);
    expect(r.keys, 'each execution reports the idempotency key it received').toHaveLength(2);
    expect(new Set(r.keys).size, `the retry must carry the SAME idempotency key: ${JSON.stringify(r.keys)}`).toBe(1);
    expect(r.firstAttemptError, 'the failed first attempt never reaches the example: the engine retried inside the call').toBeUndefined();
    expect(Object.keys(r.approvals ?? {}), 'no approval is involved in an idempotent retry').toEqual([]);
    expect(r.result, 'the call returned the charge').toBeDefined();
  }, 30_000);

  // The strongest: `recover()` asks the provider whether the key already succeeded, so the tool is
  // never called again and no human approval is needed.
  it('C) recover(): the tool is never re-run, and there is still ONE charge', async () => {
    const r = await scenarioRecover();
    expect(r.executeCalls, 'recover() did not prevent the second execute').toBe(1);
    expect(r.charges).toBe(1);
    expect(r.result, 'recover() returned nothing to replay').toBeDefined();
  }, 30_000);
});

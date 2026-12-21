// Run: pnpm demo   (no API key needed — mock Stripe, no network calls)
//
// Shows that GNL's exactly-once guarantee extends BEYOND the framework, all the way to a real
// payment provider — via the `idempotencyKey` durable-tool.ts injects into every tool's `execute`
// options (see packages/durable/src/durable-tool.ts, `execOpts = { ...options, idempotencyKey }`).
//
// Three scenarios, same crash+resume shape (charge succeeds at the provider, then the process
// "crashes" before the result is durably recorded):
//   A) unprotected — no @gnldev/durable at all, naive retry with a FRESH key each attempt → Stripe sees
//                    two unrelated requests → 2 charges.
//   B) with GNL    — durableTool, the tool declared `idempotent: true`, NO recover() hook, NO approval.
//                    The example calls `execute` once; after the throw the ENGINE attempts it again inside
//                    that call (within maxRetries) with the SAME key, so the body genuinely runs twice — and
//                    because the injected idempotencyKey is
//                    DETERMINISTIC (`${runId}:${toolCallId}`), Stripe collapses the second request onto
//                    the first charge. A side-effecting tool NOT declared idempotent is not retried at all:
//                    its outcome is unknown and a person is asked (see C for the automatic answer).
//   C) with GNL    — durableTool + a `recover()` hook (H9 ladder): asks Stripe "did this idempotencyKey
//      (bonus)       already succeed?" BEFORE retrying — `execute` doesn't even run a second time, no
//                    human approval needed.
import { scenarioUnprotected, scenarioIdempotentRetry, scenarioRecover } from './scenarios.js';

function section(title: string): void {
  console.log(`\n— ${title} —`);
}

console.log('Provider-side exactly-once (mock Stripe) — crash+resume\n');
console.log('GNL injects a stable idempotencyKey into every tool execute() (durable-tool.ts). This demo');
console.log('threads it to a mock Stripe client that mirrors the real SDK\'s Idempotency-Key contract:');
console.log("  await stripe.charges.create({ amount, currency }, { idempotencyKey });  // real Stripe SDK\n");

// The scenarios live in scenarios.ts and are asserted by test/stripe-idempotency.test.ts. This file
// only prints them, so what CI checks and what a reader sees here cannot drift apart.
section('Scenario A: unprotected (no GNL)');
const a = await scenarioUnprotected();
console.log(`  execute ran ${a.executeCalls} times → Stripe recorded ${a.charges} charge(s)`);

section('Scenario B: with GNL (idempotencyKey injected, tool declared idempotent: true, no recover, no approval)');
const b = await scenarioIdempotentRetry();
const sameKey = new Set(b.keys ?? []).size === 1;
console.log(`  the example called execute ${b.callsFromExample} time(s); the body ran ${b.executeCalls} times (the engine attempted the idempotent tool again inside that call, ${Object.keys(b.approvals ?? {}).length} approvals) with ${sameKey ? 'the SAME' : 'DIFFERENT'} key → Stripe has ${b.charges} charge(s)`);
console.log(`  result: ${JSON.stringify(b.result)}`);

section('Scenario C (bonus): with GNL + recover() hook — automatic, no approval needed');
const c = await scenarioRecover();
if (c.firstAttemptError) console.log(`  attempt 1: ${c.firstAttemptError}`);
console.log(`  execute ran only ${c.executeCalls} time(s) (recover() asked Stripe, the tool was NOT called a 2nd time) → Stripe has ${c.charges} charge(s)`);
console.log(`  recovered result: ${JSON.stringify(c.result)}`);

console.log('\n=== SUMMARY ===');
console.log('| scenario                                   | execute calls   | Stripe charge count   |');
console.log('|-------------------------------------------|-----------------|-----------------------|');
console.log(`| A) unprotected                             | ${a.executeCalls}               | ${a.charges}                     |`);
console.log(`| B) GNL (idempotent: true, automatic retry) | ${b.executeCalls}               | ${b.charges}                     |`);
console.log(`| C) GNL (idempotencyKey + recover)          | ${c.executeCalls}               | ${c.charges}                     |`);

const ok = a.charges === 2 && b.charges === 1 && b.executeCalls === 2 && b.callsFromExample === 1 && sameKey && c.charges === 1 && c.executeCalls === 1;
console.log(ok
  ? '\n✅ The card was charged ONLY ONCE with GNL (scenarios B and C) — the unprotected scenario charged it twice (scenario A).'
  : '\n❌ UNEXPECTED RESULT');
if (!ok) process.exitCode = 1;

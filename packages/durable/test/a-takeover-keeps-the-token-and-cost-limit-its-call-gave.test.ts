// The sibling of a-takeover-keeps-the-tool-call-limit-its-call-gave.test.ts for the two limits that count what the
// MODEL step reported (decision K-2): `maxTokens` and `maxCostUsd` given with the call belong to the run, so a
// process that takes the run over — after a crash or after a SIGTERM + drain — carries it under them.
//
// SCOPE: every cell here runs WITH CONSTANT PER-STEP USAGE — the mock model reports the same usage on every step.
// The bounds asserted below ("at most one step over", "does not pass at all") hold for that usage model only and stay
// as regression guards for it (decision K2-18). They are NOT the general promise: when per-step usage varies and a
// crash cuts a streamed step whose usage is unknown, `maxTokens`/`maxCostUsd` can be passed by SEVERAL steps, and
// only `maxSteps` bounds it (decision K2-17). That case is pinned in
// a-crash-cut-step-can-pass-a-token-or-cost-limit-by-several-steps.test.ts.
//
// The mock model reports a fixed usage per step; the model id it names ('claude-opus-4', priced in the package's
// table) makes `maxCostUsd` real. What is measured against is the run nobody disturbed: how many side effects the
// limit lets through (it must be fewer than the agent's own step cap, or the test could not tell a held limit
// from a run that simply ended). With constant per-step usage, after a takeover the count must not be higher — with
// ONE exception (decision K2-10): a step cut off by a crash has unknown usage and is charged the largest step the run
// recorded before it, which under constant usage is exactly that step's cost. Only a run's FIRST step has no earlier
// step to learn from; it is charged a char/4 estimate, so with constant usage, if that step is cut and cost more than
// the estimate, the limit may be passed by that one step. Which crash cut the first step is read from the journal
// (the cut record), never from a crash index.
import { describe, it, expect } from 'vitest';
import { PG_BASE, drainThenTakeover, sweepPoints, sweep, undisturbed, crashThenTakeover } from './detached/k2-limits.js';

const gate = it.skipIf(!PG_BASE);
// The step usage the first-step cell and the later-step cell run on: far above what a char/4 estimate of the request gives.
const BIG = { perCall: { limits: { maxTokens: 3500 } }, env: { K2_USAGE_IN: '1000', K2_USAGE_OUT: '0' } };
// 105 tokens a step against a ceiling of 150.
const TOKENS = { perCall: { limits: { maxTokens: 150 } }, env: { K2_USAGE_IN: '100', K2_USAGE_OUT: '5' }, perStep: '105 tokens a step' };
// 100 000 input tokens of 'claude-opus-4' at 15 USD per million = 1.50 USD a step, against a ceiling of 2.50 USD.
const COST = { perCall: { limits: { maxCostUsd: 2.5 } }, env: { K2_USAGE_IN: '100000', K2_USAGE_OUT: '0', K2_MODEL_ID: 'claude-opus-4' }, perStep: '1.50 USD (100000 input tokens of claude-opus-4) a step' };
const AGENT_STEP_CAP = 8; // K2_MAX_STEPS default in the fixture: what an unlimited run would do

describe.each([['maxTokens', TOKENS], ['maxCostUsd', COST]] as const)('%s given with the call holds across a takeover, with constant per-step usage', (name, c) => {
  gate(`the undisturbed run is stopped by ${name} before the agent's own step cap (the baseline)`, { timeout: 60_000 }, async () => {
    const base = await undisturbed({ perCall: c.perCall, envA: c.env });
    expect(base.effects, 'side effects of a run nobody disturbed').toBeGreaterThanOrEqual(1);
    expect(base.effects, `${name} must stop the run before the step cap`).toBeLessThan(AGENT_STEP_CAP);
  });

  gate(`process killed after writes of the run (every write with GNL_K2_FULL_SWEEP=1), a second process takes over: with constant per-step usage, no more side effects than the undisturbed run, except one step when the run's FIRST step was cut`, { timeout: 900_000 }, async () => {
    const base = await undisturbed({ perCall: c.perCall, envA: c.env });
    const r = await sweep({ perCall: c.perCall, writes: base.writes, allowed: base.effects, firstStepAllowed: base.effects + 1, envA: c.env, envB: c.env,
      // On a red cell the implementer sees: the crash point, the model steps charged, what one step costs, the limit.
      describeCharge: (steps) => `${steps} steps charged at ${c.perStep} against ${name}; the undisturbed run did ${base.effects} side effects in ${base.writes} writes` });
    for (const cell of r.firstStepCells) console.log(`[documented first-step case] ${name}: ${cell}`);
    expect(r.killedPoints, 'points where the first process really died').toBeGreaterThan(sweepPoints(base.writes).length - 3);
    expect(r.firstStepCells.length, 'crash points that cut the run\'s first step (the documented case must be visited)').toBeGreaterThan(0);
    expect(r.over, 'crash points where the takeover went past what the limit allows (one step more only where the first step was cut)').toEqual([]);
  });

  gate(`SIGTERM + drain after the first side effect, a second process continues: no more side effects than the undisturbed run`, { timeout: 60_000 }, async () => {
    const base = await undisturbed({ perCall: c.perCall, envA: c.env });
    const o = await drainThenTakeover({ perCall: c.perCall, after: 1, env: c.env });
    expect(o.drained, 'the first process drained before it left').toBe(true);
    expect(o.effects, 'side effects after the hand-over').toBeLessThanOrEqual(base.effects);
  });

  gate(`holds when the takeover process was started with a different default configuration (preset 'headless')`, { timeout: 60_000 }, async () => {
    const base = await undisturbed({ perCall: c.perCall, envA: c.env });
    const o = await crashThenTakeover({ perCall: c.perCall, crash: '38:after', envA: c.env, envB: { ...c.env, K2_PRESET: 'headless' } });
    expect(o.killed).toBe(true);
    expect(o.effects, 'side effects after the takeover').toBeLessThanOrEqual(base.effects);
  });
});

// The two sides of K2-10 on their own, at a named crash point (the first write of the step's record, which is the step cut
// off at its tool call, usage not yet known) instead of a sweep. The model reports 1000 tokens a step; a char/4 estimate
// of its short request is a few tens, so the estimate is far below what the step really cost.
describe('a step cut off by a crash is charged by what the run already showed, with constant per-step usage', () => {
  const crashAt = (step: number) => ({ perCall: BIG.perCall, crashStore: `steps.recordPartialCopy@${step}:1:after`, envA: BIG.env, envB: BIG.env, inspectCut: true });

  gate('with constant per-step usage, the first step cut and costing far more than its estimate: the limit passes by at most that one step', { timeout: 90_000 }, async () => {
    const base = await undisturbed({ perCall: BIG.perCall, envA: BIG.env });
    expect(base.effects, 'the limit must stop the undisturbed run before the step cap').toBeLessThan(AGENT_STEP_CAP - 1);
    const o = await crashThenTakeover(crashAt(0));
    expect(o.killed, 'the first process died at the step record').toBe(true);
    expect(o.cutStep, 'the crash cut the run\'s FIRST step (read from the journal)').toBe(0);
    console.log(`[documented first-step case] maxTokens 3500, 1000 tokens a step: ${o.effects} side effects after the takeover, ${base.effects} for the run alone`);
    expect(o.effects, 'side effects after the takeover: at most one step over the run alone').toBeLessThanOrEqual(base.effects + 1);
  });

  gate('with constant per-step usage, a LATER step cut: charged the largest step already recorded, so the limit does not pass at all', { timeout: 90_000 }, async () => {
    const base = await undisturbed({ perCall: BIG.perCall, envA: BIG.env });
    const o = await crashThenTakeover(crashAt(1));
    expect(o.killed, 'the first process died at the step record').toBe(true);
    expect(o.cutStep, 'the crash cut a step after the first one (read from the journal)').toBe(1);
    expect(o.effects, 'side effects after the takeover: no more than the run alone').toBeLessThanOrEqual(base.effects);
  });
});

// K2-17 (decision K-2, round 3; the product owner kept the K2-10 accounting): the documented behaviour of a step a crash
// cuts off. Its usage is unknown, so a takeover charges it the largest step the run recorded before it (a first step: a
// char/4 estimate of the request). When the steps of a run differ in size that charge can be far below what the step
// really cost, and the run goes on to do MORE side effects than the same run undisturbed: not one step more but SEVERAL,
// whether the cut step is the first or a later one. Only the agent's `maxSteps` bounds it.
//
// Measured (k2-dogrulama-1.md Y3, the verifier's probe): spike 10,10,300,10,10 with maxTokens 100: +5 (a later step cut);
// first step 500 then 10 with maxTokens 300: +7 (the first step cut). These two cells pin the same shapes at a named crash
// point (the first write of the step's record, usage not yet known): the overshoot EXISTS (more than the run alone) and
// stays at or below `maxSteps` (8 in the fixture: an agent never does more than that).
// Real stores: SQLite and Postgres, real processes, SIGKILL.
import { describe, it, expect } from 'vitest';
import { PG_BASE, undisturbed, crashThenTakeover } from './detached/k2-limits.js';

const MAX_STEPS = 8; // K2_MAX_STEPS default in the fixture
const KINDS: Array<['sqlite' | 'postgres', boolean]> = [['sqlite', true], ['postgres', !!PG_BASE]];

describe.each(KINDS)('a step cut off by a crash can pass a token limit by several steps (%s)', (kind, on) => {
  const gate = it.skipIf(!on);

  gate('a LATER step cut (spike 10,10,300,10,10 against maxTokens 100): the takeover does more side effects than the run alone, and no more than maxSteps', { timeout: 120_000 }, async () => {
    const env = { K2_USAGE_SEQ: '10,10,300,10,10', K2_USAGE_OUT: '0' };
    const perCall = { limits: { maxTokens: 100 } };
    const alone = await undisturbed({ perCall, envA: env, kind });
    const o = await crashThenTakeover({ perCall, crashStore: 'steps.recordPartialCopy@2:1:after', envA: env, envB: env, inspectCut: true, kind });
    expect(o.killed, 'the first process died at the step record').toBe(true);
    expect(o.cutStep, 'the crash cut a LATER step (read from the journal)').toBe(2);
    console.log(`[documented overshoot, later step cut] ${kind}: ${o.effects} side effects after the takeover, ${alone.effects} for the run alone`);
    expect(o.effects, 'the overshoot exists: more than the run alone').toBeGreaterThan(alone.effects);
    expect(o.effects, 'and only maxSteps bounds it').toBeLessThanOrEqual(MAX_STEPS);
  });

  gate('the FIRST step cut (500 then 10 against maxTokens 300): the takeover does more side effects than the run alone, and no more than maxSteps', { timeout: 120_000 }, async () => {
    const env = { K2_USAGE_SEQ: '500,10', K2_USAGE_OUT: '0' };
    const perCall = { limits: { maxTokens: 300 } };
    const alone = await undisturbed({ perCall, envA: env, kind });
    const o = await crashThenTakeover({ perCall, crashStore: 'steps.recordPartialCopy@0:1:after', envA: env, envB: env, inspectCut: true, kind });
    expect(o.killed, 'the first process died at the step record').toBe(true);
    expect(o.cutStep, 'the crash cut the run\'s FIRST step (read from the journal)').toBe(0);
    console.log(`[documented overshoot, first step cut] ${kind}: ${o.effects} side effects after the takeover, ${alone.effects} for the run alone`);
    expect(o.effects, 'the overshoot exists: more than the run alone').toBeGreaterThan(alone.effects);
    expect(o.effects, 'and only maxSteps bounds it').toBeLessThanOrEqual(MAX_STEPS);
  });
});

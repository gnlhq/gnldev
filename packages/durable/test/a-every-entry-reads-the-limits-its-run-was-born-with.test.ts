// Decision K-2, the entries beyond the registry's takeover: a limit given with the CALL belongs to the run, so
// every way a run is executed again or further reads it from the run's record when the caller passed none.
//   E1 an APPROVAL that arrives in a different process than the one that began the run (the door passes the
//      approval and no limits: a run waiting for a person is continued by whoever receives the answer)
//   E2 the CONTINUATION run a finished background task wakes (registry.ts continuationFor → streamArgs, no limits)
//   E3 the background TASK run (registry.ts taskArgs → streamArgs, no limits)
//
// Where these entries are (searched in packages/durable/src/registry.ts): an approval is an ordinary `run`/`stream`
// call with `approvals` and no `limits` (streamArgs :1789); the task is built by taskArgs (:1413-1424), the
// continuation by continuationFor (:1463-1471), a takeover of either by resumeLaunch (:1321-1337). Each builds its
// arguments with `streamArgs(name, { runId, caller, … })` — none of them is handed `limits`.
//
// What a continuation is held to: it is the agent's own run in the SAME request as the parent (its identity names
// the parent and the request), so the request's budget may leave it less than a run of its own would get. These
// tests assert only the bound that holds either way: no more side effects than the same limit allows a run alone.
//   maxToolCalls: 2          → at most 2
//   maxTokens / maxCostUsd   → at most what the SAME run alone does (ruling K2-8): each such cell runs that run
//   alone first — same model script, same limits, no approval, no continuation, no takeover — and takes its
//   effect count as the bound. The engine checks a limit after a step, so the number is measured, never a
//   hand-counted constant.
//
// E3 states an assumption (see the report, question A): a background tool's body is a tool call of the request,
// so under `maxToolCalls: 1` the launcher uses the whole budget and the body must not run.
import { describe, it, expect, afterEach } from 'vitest';
import { undisturbed, Rig, PG_BASE, RUN, callIdOf, post, waitFor, untilEnded, carried, effectCount, linesOf, sleep } from './detached/k2-limits.js';

const rig = new Rig();
afterEach(() => rig.done());
const gate = it.skipIf(!PG_BASE);

const TOKENS = { limits: { maxTokens: 400 }, env: { K2_USAGE_IN: '100', K2_USAGE_OUT: '5' } };
const COST = { limits: { maxCostUsd: 5 }, env: { K2_USAGE_IN: '100000', K2_USAGE_OUT: '0', K2_MODEL_ID: 'claude-opus-4' } };
const CALLS = { limits: { maxToolCalls: 2 }, env: {} as Record<string, string> };
/** A number is a fixed bound (the maxToolCalls cells); 'alone' is what the same run does by itself in this test (K2-8). */
const CASES = [['maxToolCalls: 2', CALLS, 2], ['maxTokens: 400', TOKENS, 'alone'], ['maxCostUsd: 5', COST, 'alone']] as const;
const aloneEffects = (c: { limits: Record<string, unknown>; env: Record<string, string> }) => undisturbed({ perCall: { limits: c.limits }, envA: c.env }).then((b) => b.effects);

describe('E1 an approval that arrives in a different process continues the run under its limits', () => {
  // The first charge waits for a person. The first process begins the run and leaves it waiting; the answer reaches
  // ANOTHER process, which is given no limits (as a door gives none).
  const APPROVAL = [
    ['maxToolCalls: 2', { limits: { maxToolCalls: 2 }, env: {} as Record<string, string> }, 2],
    ['maxTokens: 150', { limits: { maxTokens: 150 }, env: { K2_USAGE_IN: '100', K2_USAGE_OUT: '5' } }, 'alone'],
    ['maxCostUsd: 2.5', { limits: { maxCostUsd: 2.5 }, env: COST.env }, 'alone'],
  ] as const;
  for (const [name, c, allowed] of APPROVAL) {
    gate(`${name}: approved in another process with no limits passed → at most ${allowed === 'alone' ? 'what the same run alone does' : allowed} side effect(s)`, { timeout: 60_000 }, async () => {
      const bound = allowed === 'alone' ? await aloneEffects(c) : allowed;
      const s = rig.store();
      const env = { K2_CONFIRM_FIRST: '1', K2_SWEEP_MS: '200', ...c.env };
      const a = await rig.node(s, env);
      await post(a, '/run', { runId: RUN, limits: c.limits });
      await waitFor(async () => !(await carried(a)), 20_000, 'the run to wait for its approval');
      expect(effectCount(s), 'nothing ran before the approval').toBe(0);
      const b = await rig.node(s, env);
      await post(b, '/run', { runId: RUN, approvals: { [callIdOf('k0')]: true } });
      await untilEnded(b, 'the run to end after the approval');
      expect(effectCount(s), `side effects after the approval (bound ${bound}${allowed === 'alone' ? ': the same run alone, no approval' : ''})`).toBeLessThanOrEqual(bound);
      expect(effectCount(s), 'the approved call itself ran').toBeGreaterThanOrEqual(1);
    });
  }

  gate('sibling (green today): the approval carrying the same limits again holds them', { timeout: 60_000 }, async () => {
    const s = rig.store();
    const env = { K2_CONFIRM_FIRST: '1', K2_SWEEP_MS: '200' };
    const a = await rig.node(s, env);
    await post(a, '/run', { runId: RUN, limits: { maxToolCalls: 2 } });
    await waitFor(async () => !(await carried(a)), 20_000, 'the run to wait for its approval');
    const b = await rig.node(s, env);
    await post(b, '/run', { runId: RUN, limits: { maxToolCalls: 2 }, approvals: { [callIdOf('k0')]: true } });
    await untilEnded(b, 'the run to end after the approval');
    expect(effectCount(s)).toBe(2);
  });
});

describe('E2 the continuation run a background task wakes holds the limits its parent was born with', () => {
  const contId = `cont:${RUN}:${callIdOf('p0')}`;
  for (const [name, c, allowed] of CASES) {
    gate(`${name}: the woken continuation does at most ${allowed === 'alone' ? 'what the same run alone does' : allowed} side effect(s)`, { timeout: 60_000 }, async () => {
      const bound = allowed === 'alone' ? await aloneEffects(c) : allowed;
      const s = rig.store();
      const a = await rig.node(s, { K2_MODE: 'bg', K2_TASK_MS: '300', K2_SWEEP_MS: '200', ...c.env });
      await post(a, '/run', { runId: RUN, limits: c.limits });
      await waitFor(() => linesOf(`${s.effects}.modelcalls`).some((l) => l.endsWith(' cont')), 30_000, 'the continuation to start');
      await untilEnded(a, 'the continuation to end', 40_000).catch(() => undefined);
      await waitFor(async () => !(await carried(a, contId)), 40_000, 'the continuation to end');
      expect(effectCount(s), `side effects of the continuation (the parent makes none; bound ${bound})`).toBeLessThanOrEqual(bound);
    });

    gate(`${name}: the process that began the continuation dies after its first side effect, another takes it over: at most ${allowed === 'alone' ? 'what the same run alone does' : allowed}`, { timeout: 60_000 }, async () => {
      const bound = allowed === 'alone' ? await aloneEffects(c) : allowed;
      const s = rig.store();
      const env = { K2_MODE: 'bg', K2_TASK_MS: '300', K2_SWEEP_MS: '200', ...c.env };
      const a = await rig.node(s, { ...env, K2_CRASH_STORE: 'toolCalls.endCall~*:1:after' });
      await post(a, '/run', { runId: RUN, limits: c.limits }).catch(() => undefined);
      await waitFor(() => linesOf(`${s.effects}.killed`).length > 0, 30_000, 'the kill in the continuation');
      await a.exited;
      const b = await rig.node(s, env);
      await waitFor(async () => !(await carried(b, contId)) && effectCount(s) >= 1, 40_000, 'the continuation to end elsewhere');
      await sleep(500);
      expect(effectCount(s), `side effects of the continuation after the takeover (bound ${bound})`).toBeLessThanOrEqual(bound);
    });
  }
});

describe('E3 the background task run is bound by the limits of the request that started it', () => {
  gate('maxToolCalls: 1: the launcher used the budget — the task body does not run', { timeout: 60_000 }, async () => {
    const s = rig.store();
    const a = await rig.node(s, { K2_MODE: 'bg', K2_TASK_MS: '100', K2_SWEEP_MS: '200', K2_MAX_STEPS: '3' });
    await post(a, '/run', { runId: RUN, limits: { maxToolCalls: 1 } });
    // Either the body ran, or the task ended without it and the agent was woken to say so.
    await waitFor(() => linesOf(`${s.effects}.bgbody`).length > 0 || linesOf(`${s.effects}.modelcalls`).some((l) => l.endsWith(' cont')), 15_000, 'the task to end').catch(() => undefined);
    await sleep(500);
    expect(linesOf(`${s.effects}.bgbody`).length, 'executions of the background body').toBe(0);
  });
});

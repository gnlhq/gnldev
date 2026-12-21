// A limit given with the CALL belongs to the RUN (decision K-2): a process that takes the run over — after a crash
// or after the first process was stopped on purpose — carries it to the end under the limits it was born with.
//
// Today a limit lives only in the process that handled the call. The registry's takeover (resumeLaunch) starts the
// run without it; only an explicit `resumeRun` reads the recorded limits back. Measured with
// `maxToolCalls: 2`: a THIRD side effect happened at 52 of 61 crash points, and after a graceful SIGTERM + drain.
//
// Real things: real OS processes (fixtures/k2-limits-node.ts), real SIGKILL / SIGTERM of an exact pid, one real
// Postgres database (the gate every Postgres test here uses: GNL_PG_URL). The model is a mock that NEVER stops
// asking for a side-effecting tool, so the only thing that can end the run early is the limit. The side effect is
// one line in a file outside the database.
//
// Promised here:
//   T1 `maxToolCalls: 2`, process killed after EVERY write of the run, another process takes over → ≤ 2 side effects
//   T2 the same with SIGTERM + drain instead of a crash (at the first and at the second side effect)
//   T3 the limit holds when the takeover runs under a DIFFERENT default configuration than the process that began
//      the run (a fix that reads the record only when the second process has no limits of its own passes T1, not this)
//   T4 sibling (green today, must stay green): an explicit resume that passes no limits keeps the recorded ones
//   T5 sibling (green today, must stay green): protections the registry's PRESET sets survive a takeover
//
// QUESTIONS FOR THE ARCHITECT (decide nothing here; see the report that came with these tests):
//   Q1 a caller that passes NEW limits on an explicit resume: which wins, the recorded or the newly passed?
//   Q2 what do limits recorded under one preset mean to a process whose default configuration is another preset?
import { describe, it, expect, afterEach } from 'vitest';
import { drainThenTakeover, sweepPoints, Rig, PG_BASE, RUN, crashThenTakeover, undisturbed, sweep, untilEnded, carried, post, waitFor, effectCount, linesOf, sleep } from './detached/k2-limits.js';

const rig = new Rig();
afterEach(() => rig.done());
const LIMITS = { maxToolCalls: 2 };
const gate = it.skipIf(!PG_BASE);

describe('T1 maxToolCalls: 2 holds across a takeover at every crash point', () => {
  gate('the undisturbed run stops at 2 side effects (the baseline the sweep is measured against)', { timeout: 60_000 }, async () => {
    const base = await undisturbed({ perCall: { limits: LIMITS } });
    expect(base.effects, 'side effects of a run nobody disturbed').toBe(2);
    expect(base.writes, 'writes naming the run (journal writes and the store operations that write its rows)').toBeGreaterThan(30);
  });

  gate('process killed after writes of the run (every write with GNL_K2_FULL_SWEEP=1), a second process takes over: never more than 2 side effects', { timeout: 600_000 }, async () => {
    const { writes } = await undisturbed({ perCall: { limits: LIMITS } });
    const r = await sweep({ perCall: { limits: LIMITS }, writes, allowed: 2 });
    expect(r.killedPoints, 'points where the first process really died').toBeGreaterThan(sweepPoints(writes).length - 3);
    expect(r.carriedPoints, 'points where there was a run for the second process to take over').toBeGreaterThan(sweepPoints(writes).length / 2);
    expect(r.over, 'crash points where the takeover went past the limit').toEqual([]);
  });

  gate('killed right after the SECOND call is recorded (the limit is reached, the model asks for a third): the takeover refuses it', { timeout: 60_000 }, async () => {
    const o = await crashThenTakeover({ perCall: { limits: LIMITS }, crashStore: 'toolCalls.endCall:2:after' });
    expect(o.killed, 'the first process died at the named point').toBe(true);
    expect(o.effects, 'side effects after the takeover').toBe(2);
  });
});

describe('T2 the same when the first process is stopped on purpose (SIGTERM + drain), not killed', () => {
  for (const after of [1, 2]) {
    gate(`SIGTERM + drain once ${after} side effect(s) happened, a second process continues: never more than 2 side effects`, { timeout: 60_000 }, async () => {
      const o = await drainThenTakeover({ perCall: { limits: LIMITS }, after });
      expect(o.drained, 'the first process drained before it left').toBe(true);
      expect(o.effects, 'side effects after the hand-over').toBeLessThanOrEqual(2);
    });
  }
});

describe('T3 the limit holds under a different default configuration in the process that takes over', () => {
  // The first process began the run with no preset; the second one was started with preset 'headless', whose
  // defaults add their own (sideEffectDuplicates) limits to every run it starts. A takeover that "uses the
  // recorded limits only when it has none" has some here and would drop maxToolCalls.
  // The crash points, NAMED (B4 S2.2 (c)): they were the run's 30th, 38th and 43rd journal write when a call-mode call's
  // duplicate marker was a journal key; since the marker is a store row (a store statement, not a journal write) the
  // numbers no longer name the same moments. Each is named by what it is: right after the SECOND call's marker is
  // claimed in flight (before its body), right after the third model step is recorded, right after the event that
  // follows it (the 19th event the store appends for the run: `appendRunEvent:19:after`).
  const POINTS: Array<{ name: string; at: { crashStore: string } }> = [
    { name: "the second call's duplicate marker claimed (write 30)", at: { crashStore: 'claimSide:2:after' } },
    { name: 'the third model step recorded (write 38)', at: { crashStore: 'steps.answerModelStep@2:1:after' } },
    { name: 'the event after it written (write 43)', at: { crashStore: 'appendRunEvent:19:after' } },
  ];
  for (const point of POINTS) {
    gate(`first process: no preset; takeover process: preset 'headless'; killed after ${point.name}: never more than 2 side effects`, { timeout: 60_000 }, async () => {
      const o = await crashThenTakeover({ perCall: { limits: LIMITS }, ...point.at, envB: { K2_PRESET: 'headless' } });
      expect(o.killed).toBe(true);
      expect(o.effects, 'side effects after the takeover').toBeLessThanOrEqual(2);
    });
  }

  gate('first process: preset \'headless\'; takeover process: preset \'assistant\'; killed after the third model step is recorded (write 38): never more than 2 side effects', { timeout: 60_000 }, async () => {
    const o = await crashThenTakeover({ perCall: { limits: LIMITS }, crashStore: 'steps.answerModelStep@2:1:after', envA: { K2_PRESET: 'headless' }, envB: { K2_PRESET: 'assistant' } });
    expect(o.killed).toBe(true);
    expect(o.effects, 'side effects after the takeover').toBeLessThanOrEqual(2);
  });
});

describe('T4 sibling: an explicit resume that passes no limits keeps the recorded ones (green today)', () => {
  gate('process killed after the second call is recorded, the run is resumed explicitly with no limits: never more than 2 side effects', { timeout: 60_000 }, async () => {
    const s = rig.store();
    const a = await rig.node(s, { K2_SWEEP_MS: '0', K2_CRASH_STORE: 'toolCalls.endCall:2:after' });
    await post(a, '/run', { runId: RUN, limits: LIMITS }).catch(() => undefined);
    await a.exited;
    expect(linesOf(`${s.effects}.killed`).length, 'the first process died at the named point').toBe(1);
    // This process never takes anything over: the only way the run continues is the explicit resume below.
    const b = await rig.node(s, { K2_SWEEP_MS: '0' });
    expect(await carried(b), 'the dead process left the run behind').toBe(true);
    const r = await (await post(b, '/resume', { runId: RUN })).json();
    // Reaching the limit is how a held limit ends the run: that error is the protection working.
    if (r.threw !== undefined) expect(r.threw, `the resume failed for another reason: ${r.msg}`).toBe('RunLimitExceededError');
    expect(effectCount(s), 'side effects after the explicit resume (the limit was already reached)').toBe(2);
  });
});

describe('T5 sibling: protections the preset sets still hold on a takeover (green today)', () => {
  // preset 'critical' makes an identical repeated side effect a human question on every repeat. The model here
  // asks for the SAME call every step; the run must wait at the question (one effect), also when a second
  // process (same preset) carried it past a crash.
  gate("preset 'critical': the repeat is a question after a takeover too — one side effect, run waits", { timeout: 60_000 }, async () => {
    const env = { K2_PRESET: 'critical', K2_ITEM_MODE: 'same' };
    const o = await crashThenTakeover({ perCall: { threadId: 'th1' }, crashStore: 'toolCalls.endCall:1:after', envA: env, envB: env });
    expect(o.killed, 'the first process died').toBe(true);
    expect(o.effects, 'side effects: the identical repeat was not run').toBe(1);
    expect(o.parked, 'the run waits at the question').toBe(true);
  });
});

void sleep;

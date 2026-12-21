// Decision K-2, two consequences settled by the architect (k2-kararlar.md, answers 1 and 2):
//   O  Limits a caller passes on an EXPLICIT resume apply to that execution, and are written to the run's record,
//      so a process that takes the run over afterwards continues under the OVERRIDDEN values, not the birth ones.
//      (Today `cfg:limits` is a first-writer-wins claim: the record keeps the birth values.)
//   P  For a run that already exists, the RECORDED protections win over the default configuration of the process
//      that takes it over — including what a preset expanded to when the run was born. A process's own defaults
//      apply only to runs born in it. Measured against the run nobody disturbed: after the takeover the run must
//      end the way it would have under the configuration it was born with.
import { describe, it, expect, afterEach } from 'vitest';
import { Rig, PG_BASE, RUN, crashThenTakeover, undisturbed, untilEnded, carried, post, waitFor, effectCount, linesOf } from './detached/k2-limits.js';

const rig = new Rig();
afterEach(() => rig.done());
const gate = it.skipIf(!PG_BASE);
/** Right after the run's call k ends, in the process that started the run (the endings it commits are counted). */
const AFTER_CALL = (k: number) => `toolCalls.endCall:${k + 1}:after`;

describe('O an explicit override of the limits is the run\'s limit from then on', () => {
  gate('(green today) an explicit resume with new limits: they apply to that execution', { timeout: 60_000 }, async () => {
    const s = rig.store();
    // Born with maxToolCalls 5; the first process dies after its first call. The resume says 2.
    const a = await rig.node(s, { K2_SWEEP_MS: '0', K2_CRASH_STORE: AFTER_CALL(0) });
    await post(a, '/run', { runId: RUN, limits: { maxToolCalls: 5 } }).catch(() => undefined);
    await a.exited;
    const b = await rig.node(s, { K2_SWEEP_MS: '0' });
    const r = await (await post(b, '/resume', { runId: RUN, limits: { maxToolCalls: 2 } })).json();
    if (r.threw !== undefined) expect(r.threw, `the resume failed for another reason: ${r.msg}`).toBe('RunLimitExceededError');
    expect(effectCount(s), 'side effects: the first call plus one under the new limit, not the five of the birth').toBeLessThanOrEqual(2);
  });

  gate('after an override, the resuming process dies and another takes over: the takeover keeps the OVERRIDDEN limit', { timeout: 60_000 }, async () => {
    const s = rig.store();
    const a = await rig.node(s, { K2_SWEEP_MS: '0', K2_CRASH_STORE: AFTER_CALL(0) });
    await post(a, '/run', { runId: RUN, limits: { maxToolCalls: 5 } }).catch(() => undefined);
    await a.exited;
    // The resuming process: overrides to 2, and dies right after the SECOND call is recorded (the override's limit is reached).
    // K2_CRASH_STORE counts the endings THIS process commits: the run's second call is the first one it ends (A ended the first).
    const b = await rig.node(s, { K2_SWEEP_MS: '0', K2_CRASH_STORE: 'toolCalls.endCall:1:after' });
    await post(b, '/resume', { runId: RUN, limits: { maxToolCalls: 2 } }).catch(() => undefined);
    await b.exited;
    expect(effectCount(s), 'side effects when the resuming process died').toBe(2);
    // A third process takes the run over; it is given nothing. Under the birth limit (5) it would do three more.
    const c = await rig.node(s, { K2_SWEEP_MS: '200' });
    await untilEnded(c, 'the takeover to end the run');
    expect(effectCount(s), 'side effects after the takeover (override 2, birth 5)').toBeLessThanOrEqual(2);
  });
});

describe('P the recorded protections win over the default configuration of the process that takes over', () => {
  // The model asks for the SAME side effect every step, on a thread. preset 'critical' turns the repeat into a
  // question for a person (the run parks); with no preset the repeat is answered from the record.
  const same = { K2_ITEM_MODE: 'same' };
  const point = AFTER_CALL(0);
  const perCall = { threadId: 'th1' };

  gate("born under 'critical', taken over by a process configured 'headless': the run ends as under 'critical'", { timeout: 90_000 }, async () => {
    const base = await undisturbed({ perCall, envA: { ...same, K2_PRESET: 'critical' } });
    const o = await crashThenTakeover({ perCall, crashStore: point, envA: { ...same, K2_PRESET: 'critical' }, envB: { ...same, K2_PRESET: 'headless' } });
    expect(o.killed, 'the first process died').toBe(true);
    expect({ effects: o.effects, parked: o.parked }, 'how the run ended after the takeover').toEqual({ effects: base.effects, parked: base.parked });
  });

  gate("born under 'critical', taken over by a process with no preset: the run ends as under 'critical'", { timeout: 90_000 }, async () => {
    const base = await undisturbed({ perCall, envA: { ...same, K2_PRESET: 'critical' } });
    const o = await crashThenTakeover({ perCall, crashStore: point, envA: { ...same, K2_PRESET: 'critical' }, envB: { ...same } });
    expect(o.killed).toBe(true);
    expect({ effects: o.effects, parked: o.parked }).toEqual({ effects: base.effects, parked: base.parked });
  });

  gate("born with no preset, taken over by a process configured 'critical': the recorded (weaker) values hold", { timeout: 90_000 }, async () => {
    const base = await undisturbed({ perCall, envA: { ...same } });
    const o = await crashThenTakeover({ perCall, crashStore: point, envA: { ...same }, envB: { ...same, K2_PRESET: 'critical' } });
    expect(o.killed).toBe(true);
    expect({ effects: o.effects, parked: o.parked }, 'how the run ended after the takeover').toEqual({ effects: base.effects, parked: base.parked });
  });

  gate("born under 'headless', taken over by a process configured 'critical': the recorded values hold", { timeout: 90_000 }, async () => {
    const base = await undisturbed({ perCall, envA: { ...same, K2_PRESET: 'headless' } });
    const o = await crashThenTakeover({ perCall, crashStore: point, envA: { ...same, K2_PRESET: 'headless' }, envB: { ...same, K2_PRESET: 'critical' } });
    expect(o.killed).toBe(true);
    expect({ effects: o.effects, parked: o.parked }).toEqual({ effects: base.effects, parked: base.parked });
  });
});

void carried; void waitFor; void linesOf;

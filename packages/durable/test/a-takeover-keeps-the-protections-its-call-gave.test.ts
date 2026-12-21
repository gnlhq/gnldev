// Protections other than limits that a call can carry (decision K-2): `toolPolicy`, `strictInput`, `conflictLedger`,
// `tombstonePolicy`, `replayDisclosure`. The decision: every per-call protection setting is written to the run's
// record when the run is born, and every execution entry — takeover included — reads it back when the caller
// passed none.
//
// AUDIT, measured (report, section "audit"): a run born with all five set writes ONE record of settings, `cfg:limits`
// (and only when `limits` is given); none of the five is recorded, so none comes back on a takeover.
//
// Only `toolPolicy` has an effect a takeover can show: its check is made when a process STARTS a run on a tool set,
// so a process whose tools differ from the first process's (a deploy shipped a tool that declares no side-effect
// intent) is the case where the recorded setting decides. The other four have no behaviour a takeover reaches with
// the harness's means (strictInput / conflictLedger / tombstonePolicy act on a NEW call's admission, which a
// takeover does not make; replayDisclosure acts on a replay of another run's record): they are written down as
// questions for the architect in the report, not guessed here.
//
// PROPOSED SURFACE: none new. The test uses the existing per-call option `toolPolicy: 'strict'` and the existing
// refusal of an undeclared tool under it; the only thing asserted is that the undeclared tool did not run.
import { describe, it, expect } from 'vitest';
import { PG_BASE, crashThenTakeover } from './detached/k2-limits.js';

const gate = it.skipIf(!PG_BASE);
// After the first call is recorded: nothing is in flight, the second process meets a run between two steps.
const BETWEEN_STEPS = 'toolCalls.endCall:1:after';
const ENV = { K2_MAX_STEPS: '4' };

describe("toolPolicy 'strict' given with the call is enforced by the process that takes the run over", () => {
  gate('control: no toolPolicy — the second process, whose tool declares no intent, carries the run on (so the next test can tell)', { timeout: 60_000 }, async () => {
    const o = await crashThenTakeover({ perCall: {}, crashStore: BETWEEN_STEPS, envA: ENV, envB: { ...ENV, K2_UNDECLARED: '1' } });
    expect(o.killed, 'the first process died between two steps').toBe(true);
    expect(o.effects, 'side effects: the second process ran the remaining steps').toBeGreaterThan(1);
  });

  gate("toolPolicy 'strict': the second process refuses the undeclared tool — it never runs", { timeout: 60_000 }, async () => {
    const o = await crashThenTakeover({ perCall: { toolPolicy: 'strict' }, crashStore: BETWEEN_STEPS, envA: ENV, envB: { ...ENV, K2_UNDECLARED: '1' } });
    expect(o.killed, 'the first process died between two steps').toBe(true);
    expect(o.effects, 'side effects: only the first process\'s call; the undeclared tool must not run').toBe(1);
  });
});

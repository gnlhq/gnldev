// A LAUNCH IS NOT YET THE EXECUTION (store/launching.ts). An engine ending recorded inside the launch of the start that holds the
// row (completed, failed, canceled) records the run's outcome and leaves the row `running` under its holder, nothing owed. The
// same ending after the launch returned, or inside the launch of ANOTHER hold, goes to `ending` and is owed as always. And the
// start's own `takeOver { none: true }` takes only a row with no record (it answers `lost` over an `ending` one, its own hold's too).
// Every store the harness has a server for. (Replaces the cells of the reopening design of 23f9a72b, whose mechanism is gone.)
import { expect } from 'vitest';
import { inLaunch } from '../../../src/store/launching.js';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import { admitRun, eachLeg, rowOf, setExec } from './fixture.js';

const O = 'org-a';
const COLS = { exec_status: 'text', holder_process_id: 'text', holder_hold_id: 'text', outcome: 'text', attempt_epoch: 'int', completion_owed_at: 'time' } as const;
const row = (s: Store, runId: string) => rowOf(s, 'runs', { org_id: O, run_id: runId }, COLS);
const err = { error: 'boom', errorName: 'TypeError' };

type Ending = { name: string; outcome: string; end: (s: Store, runId: string, epoch: number) => Promise<unknown> };
const ENDINGS: Ending[] = [
  { name: 'completed', outcome: 'completed', end: (s, runId, epoch) => s.endings.completeRun({ orgId: O, runId, attemptEpoch: epoch }) },
  { name: 'failed', outcome: 'failed', end: (s, runId, epoch) => s.steps.failRun({ orgId: O, runId, attemptEpoch: epoch, error: err }) },
  { name: 'canceled', outcome: 'canceled', end: (s, runId) => s.cancel.cancelRun({ orgId: O, runId }) },
];

/** A run whose row names an executor `running` under hold `h1`, as a start's birth writes it. */
async function held(s: Store, runId: string): Promise<number> {
  const e = await admitRun(s, O, runId);
  await setExec(s, O, runId, { status: 'running', processId: 'p1', holdId: 'h1' });
  return e;
}

eachLeg('an ending inside the start\'s own launch', (leg, it) => {
  for (const ending of ENDINGS) {
    it(`${ending.name}, inside the launch of the holder's start: the outcome is recorded, the row stays \`running\` under its holder, nothing owed`, () => withFreshStore(leg, async (s) => {
      const e = await held(s, 'r1');
      await inLaunch({ holdId: 'h1', open: true }, () => ending.end(s, 'r1', e));
      expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p1', holder_hold_id: 'h1', outcome: ending.outcome, completion_owed_at: null });
    }));

    it(`${ending.name}, after the launch has returned: \`ending\`, the holder kept, the notice owed`, () => withFreshStore(leg, async (s) => {
      const e = await held(s, 'r1');
      await inLaunch({ holdId: 'h1', open: false }, () => ending.end(s, 'r1', e));
      expect(await row(s, 'r1')).toMatchObject({ exec_status: 'ending', holder_hold_id: 'h1', outcome: ending.outcome });
      expect((await row(s, 'r1'))!.completion_owed_at, 'owed').not.toBeNull();
    }));

    it(`${ending.name}, inside the launch of ANOTHER hold's start: \`ending\` and owed, as always`, () => withFreshStore(leg, async (s) => {
      const e = await held(s, 'r1');
      await inLaunch({ holdId: 'someone-else', open: true }, () => ending.end(s, 'r1', e));
      expect(await row(s, 'r1')).toMatchObject({ exec_status: 'ending', holder_hold_id: 'h1', outcome: ending.outcome });
      expect((await row(s, 'r1'))!.completion_owed_at).not.toBeNull();
    }));

    it(`${ending.name}, outside any launch: \`ending\` and owed, as always`, () => withFreshStore(leg, async (s) => {
      const e = await held(s, 'r1');
      await ending.end(s, 'r1', e);
      expect(await row(s, 'r1')).toMatchObject({ exec_status: 'ending', outcome: ending.outcome });
      expect((await row(s, 'r1'))!.completion_owed_at).not.toBeNull();
    }));
  }

  it('the start\'s record `takeOver { none: true }` takes a row with no record, and answers `lost` over any other, an `ending` of its own hold too, writing nothing', () => withFreshStore(leg, async (s) => {
    const start = (runId: string, epoch: number) => s.steps.takeOver({ orgId: O, runId, seenEpoch: epoch, from: { none: true }, holder: { processId: 'p1', holdId: 'h1' } });
    const e0 = await admitRun(s, O, 'free');
    expect(await start('free', e0)).toMatchObject({ outcome: 'taken' });
    const e1 = await held(s, 'ended');
    await inLaunch({ holdId: 'h1', open: false }, () => s.endings.completeRun({ orgId: O, runId: 'ended', attemptEpoch: e1 }));
    const before = await row(s, 'ended');
    expect(await start('ended', e1)).toEqual({ outcome: 'lost' });
    expect(await row(s, 'ended')).toEqual(before);
  }));
});

// THE ADMISSION OF A RUN WHOSE FAILURE'S ENDING IS STILL OWED (`exec_status = 'ending'`, outcome `failed`): the attempt that runs the failed
// run again settles that ending (store/executing.ts). Inside `executingAs` with the row's own hold (its holder's launch or stream runs the run
// again) the record goes back to `running` with nothing owed, the holder kept; inside one with ANOTHER hold, or outside any, the run is another
// caller's and the executor's record is cleared whole. An ending of a run that COMPLETED or was CANCELED is no failure that runs again: untouched.
// Every store the harness has a server for.
import { expect } from 'vitest';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { executingAs, type Executing } from '../../../src/store/executing.js';
import { user } from '../../../src/contract/identity.js';
import { withFreshStore } from '../harness.js';
import { admitRun, eachLeg, rowOf, setExec, setRunState } from '../steps/fixture.js';

const O = 'org-a';
const COLS = {
  exec_status: 'text', holder_process_id: 'text', holder_hold_id: 'text', completion_owed_at: 'time', events_from_seq: 'int', exec_last_holder: 'text', parked_reason: 'text', awaits_call_id: 'text', awaits_asks: 'int', outcome: 'text',
} as const;
const row = (s: Store, runId: string) => rowOf(s, 'runs', { org_id: O, run_id: runId }, COLS);
const enter = (s: Store, runId: string) => s.admission.admit({ orgId: O, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper' });

/** The ending's debt on the row, as the ending writes it. */
async function owe(s: Store, runId: string): Promise<void> {
  const e = engineOf(s);
  // The owed ending, and what an old record may still carry: a parked reason, a call it awaited, the holder before it.
  if (e.family === 'sql') { const q = e as SqlEngine; await q.query(`UPDATE ${q.dialect.table('runs')} SET completion_owed_at = ${q.dialect.storeNow}, events_from_seq = $3, parked_reason = 'old', awaits_call_id = 'c0', awaits_asks = $4, exec_last_holder = 'p0' WHERE org_id = $1 AND run_id = $2`, [O, runId, q.dialect.bindInt(4), q.dialect.bindInt(2)]); return; }
  const { mongoLong } = await import('../../../src/store/mongo-engine.js');
  await (e as MongoEngine).coll('runs').updateOne({ org_id: O, run_id: runId }, { $set: { completion_owed_at: new Date(), events_from_seq: mongoLong('events_from_seq', 4), parked_reason: 'old', awaits_call_id: 'c0', awaits_asks: mongoLong('awaits_asks', 2), exec_last_holder: 'p0' } });
}
/** A run in `ending` under holder p1 / hold h1, owing its notice, with the given outcome. */
async function owed(s: Store, runId: string, outcome: 'failed' | 'completed' | 'canceled'): Promise<void> {
  await admitRun(s, O, runId);
  await setExec(s, O, runId, { status: 'ending', processId: 'p1', holdId: 'h1' });
  await setRunState(s, O, runId, { outcome, ...(outcome === 'canceled' ? { canceled: true } : {}) });
  await owe(s, runId);
}
const NONE = { exec_status: null, holder_process_id: null, holder_hold_id: null, completion_owed_at: null, events_from_seq: null, exec_last_holder: null, parked_reason: null, awaits_call_id: null, awaits_asks: null };
const START = { processId: 'p2', holdId: 'h2', eventsFromSeq: 6 };
const enterAsStart = (s: Store, runId: string) => s.admission.admit({ orgId: O, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper', executor: START });

eachLeg('admission over an owed ending', (leg, it) => {
  it('a failed run, entered INSIDE the execution that holds its ending (its own hold): the record is `running` again, nothing owed, the holder kept; the execution is told it ran again', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    const before = await row(s, 'r1');
    expect(before!.completion_owed_at, 'setup: the ending is owed').not.toBeNull();
    const executing: Executing = { holdId: 'h1', ranAgain: false };
    await executingAs(executing, () => enter(s, 'r1'));
    expect(executing.ranAgain, 'the admission says the execution ran its failed run again').toBe(true);
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p1', holder_hold_id: 'h1', completion_owed_at: null, outcome: 'running' });
  }));

  it('a failed run, entered inside ANOTHER execution (another hold): the executor\'s record is cleared whole, and that execution is not told it ran again', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    const executing: Executing = { holdId: 'h9', ranAgain: false };
    await executingAs(executing, () => enter(s, 'r1'));
    expect(executing.ranAgain).toBe(false);
    expect(await row(s, 'r1')).toMatchObject({ ...NONE, outcome: 'running' });
  }));

  it('a failed run, entered OUTSIDE any execution (a direct caller): the executor\'s record is cleared whole', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    await enter(s, 'r1');
    expect(await row(s, 'r1')).toMatchObject({ ...NONE, outcome: 'running' });
  }));

  it('a failed run whose ending was GIVEN BACK (no holder), entered by a direct caller: cleared', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    expect(await s.endings.giveBackEnding({ orgId: O, runId: 'r1', holdId: 'h1' }), 'setup').toBe('given-back');
    await enter(s, 'r1');
    expect(await row(s, 'r1')).toMatchObject({ ...NONE, outcome: 'running' });
  }));

  // A DETACHED START that brings its executor (start-seat.ts) and enters the owed ending of a failed run that ANOTHER holder owes: its own executor takes the
  // place of the record that is dropped (the holder columns the start's, `running`, nothing owed, the awaits and parked columns empty).
  it('a detached start entering a failed run\'s ending that another holder owes: its executor takes the place of the dropped record', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    await enterAsStart(s, 'r1');
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p2', holder_hold_id: 'h2', events_from_seq: 6, completion_owed_at: null, parked_reason: null, awaits_call_id: null, awaits_asks: null, exec_last_holder: null, outcome: 'running' });
  }));

  it('the same start entering the owed ending that was GIVEN BACK (no holder): the same', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    expect(await s.endings.giveBackEnding({ orgId: O, runId: 'r1', holdId: 'h1' }), 'setup').toBe('given-back');
    await enterAsStart(s, 'r1');
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p2', holder_hold_id: 'h2', events_from_seq: 6, completion_owed_at: null, parked_reason: null, awaits_call_id: null, awaits_asks: null });
  }));

  it('the same start entering a run whose row has NO executor: its executor is written', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect((await row(s, 'r1'))!.exec_status, 'setup').toBeNull();
    await enterAsStart(s, 'r1');
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p2', holder_hold_id: 'h2', events_from_seq: 6 });
  }));

  it('the same start entering a run that a LIVE executor holds `running`: that record is untouched', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'h1' });
    const before = await row(s, 'r1');
    await enterAsStart(s, 'r1');
    const { outcome: _a, ...kept } = (await row(s, 'r1'))!;
    const { outcome: _b, ...was } = before!;
    expect(kept, 'the holder, its hold, its status and the rest of the record').toEqual(was);
  }));

  it('the same start entering the failed run\'s ending that is the HOLDER\'S OWN (inside its execution): the holder\'s record stays, `running`, whatever executor the start brings', () => withFreshStore(leg, async (s) => {
    await owed(s, 'r1', 'failed');
    const executing: Executing = { holdId: 'h1', ranAgain: false };
    await executingAs(executing, () => enterAsStart(s, 'r1'));
    expect(executing.ranAgain).toBe(true);
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p1', holder_hold_id: 'h1', completion_owed_at: null });
  }));

  for (const outcome of ['completed', 'canceled'] as const) {
    for (const [how, run] of [['inside the holder\'s execution', (fn: () => Promise<unknown>) => executingAs({ holdId: 'h1', ranAgain: false }, fn)], ['outside any', (fn: () => Promise<unknown>) => fn()]] as const) {
      it(`an ending of a run that ${outcome}, entered ${how}: the executor's columns are untouched`, () => withFreshStore(leg, async (s) => {
        await owed(s, 'r1', outcome);
        const before = await row(s, 'r1');
        await run(() => enter(s, 'r1')).catch(() => undefined); // an admission of a finished run may be refused: the record is the question
        const after = await row(s, 'r1');
        const { outcome: _a, ...kept } = after!;
        const { outcome: _b, ...was } = before!;
        expect(kept, 'exec_status, holder, hold, completion_owed_at, events_from_seq, exec_last_holder and parked_reason').toEqual(was);
      }));
    }
  }
});

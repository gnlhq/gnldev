// takeOverEnding, by what the run's row says IN THE SAME TRANSACTION. A run that ENDED (completed, failed, canceled) is taken, and
// the answer says how it ended. A run that has NOT ended (it runs again: a caller retried it before its earlier attempt's
// ending was closed) is no ending: with a DEAD holder the row goes back to an execution under that gone holder
// (`running`, nothing owed), which a takeover continues (`reopened`); with NO holder (an execution that was over gave the ending
// back) the executor's record is cleared (`cleared`) and the run is the caller's who runs it now. Every store the harness has a
// server for.
import { expect } from 'vitest';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { withFreshStore } from '../harness.js';
import { admitRun, eachLeg, rowOf, setExec, setRunState } from '../steps/fixture.js';

const O = 'org-a';
const COLS = { exec_status: 'text', holder_process_id: 'text', holder_hold_id: 'text', outcome: 'text', attempt_epoch: 'int', completion_owed_at: 'time', events_from_seq: 'int', parked_reason: 'text' } as const;
const row = (s: Store, runId: string) => rowOf(s, 'runs', { org_id: O, run_id: runId }, COLS);

/** The ending's debt on the row, as the ending writes it. */
async function owe(s: Store, runId: string): Promise<void> {
  const e = engineOf(s);
  if (e.family === 'sql') { const q = e as SqlEngine; await q.query(`UPDATE ${q.dialect.table('runs')} SET completion_owed_at = ${q.dialect.storeNow} WHERE org_id = $1 AND run_id = $2`, [O, runId]); return; }
  await (e as MongoEngine).coll('runs').updateOne({ org_id: O, run_id: runId }, { $set: { completion_owed_at: new Date() } });
}
/** A run in `ending` under holder p1 (or none), owing its notice, with the given outcome ('running': it runs again). */
async function ending(s: Store, runId: string, outcome: string, holder: 'p1' | 'none'): Promise<number> {
  const e = await admitRun(s, O, runId);
  await setExec(s, O, runId, { status: 'ending', processId: holder === 'p1' ? 'p1' : null, holdId: holder === 'p1' ? 'h1' : null });
  await setRunState(s, O, runId, { outcome });
  await owe(s, runId);
  return e;
}
/** A run the executor p1/h1 holds, ENDED by the store's own operation: its outcome, its moment and the notice it owes. `none`: the holder gave the ending back. */
async function ended(s: Store, runId: string, how: 'completed' | 'failed' | 'canceled', holder: 'p1' | 'none') {
  const { attemptEpoch } = await s.admission.admit({ orgId: O, runId, caller: { kind: 'user', id: 'ann' } as never, kind: 'agent', startedBy: 'direct', entityName: 'helper', executor: { processId: 'p1', holdId: 'h1', eventsFromSeq: 0 } });
  if (how === 'completed') expect(await s.endings.completeRun({ orgId: O, runId, attemptEpoch })).toMatchObject({ outcome: 'completed', owed: true });
  else if (how === 'failed') expect(await s.steps.failRun({ orgId: O, runId, attemptEpoch, error: { error: 'declined' } })).toEqual({ outcome: 'failed' });
  else await s.cancel.cancelRun({ orgId: O, runId, reason: 'stop' });
  if (holder === 'none') await s.endings.giveBackEnding({ orgId: O, runId, holdId: 'h1' });
  const at = (await s.endings.readCompletion({ orgId: O, runId }))!;
  expect(at).toMatchObject({ execStatus: 'ending', outcome: how, holderHoldId: holder === 'p1' ? 'h1' : null, owedAtMs: expect.any(Number) });
  expect(at.endedAt).not.toBeNull();
  return { epoch: attemptEpoch, endedAt: at.endedAt };
}
/** The ending's moment taken off the row: an ending an older version recorded with none. */
async function noMoment(s: Store, runId: string): Promise<void> {
  const e = engineOf(s);
  if (e.family === 'sql') { const q = e as SqlEngine; await q.query(`UPDATE ${q.dialect.table('runs')} SET ended_at = NULL WHERE org_id = $1 AND run_id = $2`, [O, runId]); return; }
  await (e as MongoEngine).coll('runs').updateOne({ org_id: O, run_id: runId }, { $set: { ended_at: null } });
}
const take = (s: Store, runId: string, epoch: number, from: { deadProcessId: string } | { noHolder: true }) => s.endings.takeOverEnding({ orgId: O, runId, seenEpoch: epoch, from, holder: { processId: 'p2', holdId: 'h2' } });

eachLeg('endings: taking over an ending by what the run\'s row says', (leg, it) => {
  for (const how of ['completed', 'failed', 'canceled'] as const) {
    it(`a run that ${how}, with a dead holder: taken, the answer says how and when it ended`, () => withFreshStore(leg, async (s) => {
      const { epoch: e, endedAt } = await ended(s, 'r1', how, 'p1');
      expect(await take(s, 'r1', e, { deadProcessId: 'p1' })).toEqual({ outcome: 'taken', attemptEpoch: e + 1, ended: how, endedAt });
      expect((await s.endings.readCompletion({ orgId: O, runId: 'r1' }))!.endedAt).toEqual(endedAt);
      expect(await row(s, 'r1')).toMatchObject({ exec_status: 'ending', holder_process_id: 'p2', holder_hold_id: 'h2', attempt_epoch: e + 1 });
    }));
    it(`a run that ${how}, given back (no holder): taken, the answer says how and when it ended`, () => withFreshStore(leg, async (s) => {
      const { epoch: e, endedAt } = await ended(s, 'r1', how, 'none');
      expect(await take(s, 'r1', e, { noHolder: true })).toEqual({ outcome: 'taken', attemptEpoch: e + 1, ended: how, endedAt });
      expect((await s.endings.readCompletion({ orgId: O, runId: 'r1' }))!.endedAt).toEqual(endedAt);
    }));
  }

  it('an ending an older version recorded with no moment: taken, its moment answered as none', () => withFreshStore(leg, async (s) => {
    const { epoch: e } = await ended(s, 'r1', 'failed', 'p1');
    await noMoment(s, 'r1');
    expect(await take(s, 'r1', e, { deadProcessId: 'p1' })).toEqual({ outcome: 'taken', attemptEpoch: e + 1, ended: 'failed', endedAt: null });
  }));

  it('a run that runs again (outcome `running`), dead holder: `reopened`, back to `running` under its gone holder, nothing owed, the attempt as it was', () => withFreshStore(leg, async (s) => {
    const e = await ending(s, 'r1', 'running', 'p1');
    expect(await take(s, 'r1', e, { deadProcessId: 'p1' })).toEqual({ outcome: 'reopened' });
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p1', holder_hold_id: 'h1', outcome: 'running', attempt_epoch: e, completion_owed_at: null });
  }));

  it('a run that runs again, no holder (given back): `cleared`, the executor\'s record is gone, nobody is told anything', () => withFreshStore(leg, async (s) => {
    const e = await ending(s, 'r1', 'running', 'none');
    expect(await take(s, 'r1', e, { noHolder: true })).toEqual({ outcome: 'cleared' });
    expect(await row(s, 'r1')).toMatchObject({ exec_status: null, holder_process_id: null, holder_hold_id: null, completion_owed_at: null, outcome: 'running', attempt_epoch: e });
    expect(await s.endings.pickOwedEndings({ orgId: O })).toEqual([]);
  }));

  it('two takers at once on a run that runs again (dead holder): one `reopened`, the other lost or skipped, nothing overwritten', () => withFreshStore(leg, async (s) => {
    const e = await ending(s, 'r1', 'running', 'p1');
    const out = await Promise.all([take(s, 'r1', e, { deadProcessId: 'p1' }), take(s, 'r1', e, { deadProcessId: 'p1' })]);
    expect(out.filter((o) => o.outcome === 'reopened')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'lost' || o.outcome === 'skipped')).toHaveLength(1);
    expect(await row(s, 'r1')).toMatchObject({ exec_status: 'running', holder_process_id: 'p1', holder_hold_id: 'h1', attempt_epoch: e, completion_owed_at: null });
  }));

  it('two takers at once on a given-back run that runs again: one `cleared`, the other lost or skipped', () => withFreshStore(leg, async (s) => {
    const e = await ending(s, 'r1', 'running', 'none');
    const out = await Promise.all([take(s, 'r1', e, { noHolder: true }), take(s, 'r1', e, { noHolder: true })]);
    expect(out.filter((o) => o.outcome === 'cleared')).toHaveLength(1);
    expect(out.filter((o) => o.outcome === 'lost' || o.outcome === 'skipped')).toHaveLength(1);
    expect(await row(s, 'r1')).toMatchObject({ exec_status: null });
  }));

  it('a stale seenEpoch: lost, the row untouched', () => withFreshStore(leg, async (s) => {
    for (const [runId, outcome, holder] of [['a', 'running', 'p1'], ['b', 'running', 'none'], ['c', 'completed', 'p1']] as const) {
      const e = await ending(s, runId, outcome, holder);
      const before = await row(s, runId);
      expect(await take(s, runId, e + 5, holder === 'p1' ? { deadProcessId: 'p1' } : { noHolder: true }), `${runId}`).toEqual({ outcome: 'lost' });
      expect(await row(s, runId), `${runId}: untouched`).toEqual(before);
    }
  }));

  it('another process named as the dead holder: lost, the row untouched (a run that runs again too)', () => withFreshStore(leg, async (s) => {
    const e = await ending(s, 'r1', 'running', 'p1');
    const before = await row(s, 'r1');
    expect(await take(s, 'r1', e, { deadProcessId: 'p9' })).toEqual({ outcome: 'lost' });
    expect(await row(s, 'r1')).toEqual(before);
  }));

  it('a run whose row is gone: lost', () => withFreshStore(leg, async (s) => {
    expect(await take(s, 'nope', 1, { noHolder: true })).toEqual({ outcome: 'lost' });
  }));
});

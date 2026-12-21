// The run's own rows of plan A5a on every store: "take over", the executor's park and release with
// `exec_last_holder`, "fail", "resume a failed run", "write a run's outcome" (R5's six rules), "suspend a step",
// "mark a wait woken" and THE WAKER'S PICK. Each case FAILS if the row is wrong and names the 0.18 test it mirrors.
import { expect } from 'vitest';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { writeOutcomeIn } from '../../../src/store/steps/sql.js';
import { writeOutcomeInMongo } from '../../../src/store/steps/mongo.js';
import type { OutcomeWrite } from '../../../src/store/steps/types.js';
import { withFreshStore } from '../harness.js';
import { admitRun, countRows, eachLeg, emit, rowOf, runCounts, seedLock, setExec, setRunState, setSuspendPoint, tick } from './fixture.js';

const O = 'org-a';
const EXEC = { exec_status: 'text', holder_process_id: 'text', holder_hold_id: 'text', exec_last_holder: 'text', attempt_epoch: 'int', events_from_seq: 'int', exec_at: 'time' } as const;
// `outcome_error` is an opaque payload: the raw column holds the payload codec's document (`{ json, meta? }`, PL132).
const OUT = { outcome: 'text', status: 'text', ended_at: 'time', outcome_attempt: 'time', outcome_error: 'json' } as const;
const err = { error: 'boom', errorName: 'TypeError' };

eachLeg('steps: take over, park, release', (leg, it) => {
  // 0.18: a-takeover-never-takes-a-live-claim.test.ts (only a dead holder's row), detached.ts's sweep take (`{ ...cur, owner, hold, status: 'running', from }`).
  it('a takeover of a dead holder\'s row: the taker, a new attempt, `running`, `exec_at`, `events_from_seq`; the dead holder\'s lock row deleted; a second taker loses', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await setExec(s, O, 'r1', { status: 'running', processId: 'dead', holdId: 'x' });
    await seedLock(s, O, 'r1', 'dead', 'tok');
    await emit(s, O, 'r1', 1);
    await emit(s, O, 'r1', 2);
    const out = await s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e, from: { deadProcessId: 'dead' }, holder: { processId: 'p2', holdId: 'h2' } });
    expect(out).toMatchObject({ outcome: 'taken', attemptEpoch: e + 1, eventsFromSeq: 2, lockDeleted: true });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, EXEC)).toMatchObject({ exec_status: 'running', holder_process_id: 'p2', holder_hold_id: 'h2', exec_last_holder: null, attempt_epoch: e + 1, events_from_seq: 2, exec_at: expect.any(Number) });
    expect(await countRows(s, 'run_holds', { org_id: O })).toBe(0);
    expect(await s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e, from: { deadProcessId: 'dead' }, holder: { processId: 'p3', holdId: 'h3' } })).toEqual({ outcome: 'lost' });
    // A live holder (the taker names another process than the one holding) is not taken.
    expect(await s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e + 1, from: { deadProcessId: 'dead' }, holder: { processId: 'p3', holdId: 'h3' } })).toEqual({ outcome: 'lost' });
  }));

  // 0.18: detached.ts (f): a released record is taken at the next round, whatever the releaser's liveness.
  it('a release clears the holder into `exec_last_holder`; a `released` row is taken at once; a release by another process writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'h1' });
    expect(await s.steps.releaseExecution({ orgId: O, runId: 'r1', attemptEpoch: e, processId: 'p9' })).toBe('not-holder');
    expect(await s.steps.releaseExecution({ orgId: O, runId: 'r1', attemptEpoch: e, processId: 'p1' })).toBe('released');
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, EXEC)).toMatchObject({ exec_status: 'released', holder_process_id: null, holder_hold_id: null, exec_last_holder: 'p1' });
    expect(await s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e, from: { released: true }, holder: { processId: 'p2', holdId: 'h2' } })).toMatchObject({ outcome: 'taken', lockDeleted: false });
    // A takeover leaves `exec_last_holder` (PL98h).
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, EXEC)).toMatchObject({ exec_status: 'running', holder_process_id: 'p2', exec_last_holder: 'p1' });
  }));

  // 0.18: a-run-parked-on-an-outcome-question-costs-nothing-while-it-waits.test.ts (the park's backoff), detached.ts:1033-1047.
  it('a wait that parks: holder state, the holder into `exec_last_holder`, the awaits columns; the asks back off for the same call; a park by a non-holder writes nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'h1' });
    expect(await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'w', park: { kind: 'approval', processId: 'p9' } })).toEqual({ outcome: 'not-holder' });
    expect(await s.steps.readWaits({ orgId: O, runId: 'r1' })).toEqual([]);
    expect(await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'outcome:c1', reason: { kind: 'outcome' }, park: { kind: 'outcome', processId: 'p1', callId: 'c1', person: false } }))
      .toEqual({ outcome: 'waiting', suspendSeq: 0, parked: true });
    const park = { parked_reason: 'text', awaits_call_id: 'text', awaits_person: 'bool', awaits_woken: 'bool', awaits_asks: 'int', awaits_next_at: 'time', exec_at: 'time' } as const;
    const r = (await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { ...EXEC, ...park }))!;
    expect(r).toMatchObject({ exec_status: 'parked', holder_process_id: null, exec_last_holder: 'p1', parked_reason: "waiting for a call's outcome", awaits_call_id: 'c1', awaits_person: false, awaits_woken: false, awaits_asks: 0 });
    expect((r.awaits_next_at as number) - (r.exec_at as number)).toBeGreaterThanOrEqual(1_900);
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1', holdId: 'h1' });
    await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'outcome:c1', reason: { kind: 'outcome' }, park: { kind: 'outcome', processId: 'p1', callId: 'c1', person: false } });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, park)).toMatchObject({ awaits_asks: 1 });
  }));
});

eachLeg('steps: fail, resume a failed run, the outcome\'s rules', (leg, it) => {
  // 0.18: running-status.test.ts / outcome.ts `runFailed`: the failure's record, with its error fields.
  it('a fail: `failed` by R5 with today\'s error fields, `ended_at`, the count moved, the caller\'s lock row deleted (level 1)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await seedLock(s, O, 'r1', 'p1', 'tok');
    expect(await runCounts(s, O)).toEqual({ running: 1 });
    expect(await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e, error: err, lockToken: 'tok' })).toEqual({ outcome: 'failed' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, OUT)).toMatchObject({ outcome: 'failed', status: 'failed', ended_at: expect.any(Number), outcome_error: { json: err } });
    expect(await runCounts(s, O)).toEqual({ failed: 1 });
    expect(await countRows(s, 'run_holds', { org_id: O })).toBe(0);
  }));

  it('a fenced-out attempt\'s fail writes nothing at all (its lock deletion rolled back with it)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await seedLock(s, O, 'r1', 'p1', 'tok');
    expect(await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e + 1, error: err, lockToken: 'tok' })).toEqual({ outcome: 'stale' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, OUT)).toMatchObject({ outcome: 'running', ended_at: null });
    expect(await countRows(s, 'run_holds', { org_id: O })).toBe(1);
  }));

  // 0.18: an-older-attempts-verdict-does-not-replace-a-newer-one.test.ts (R5 rule 3: the attempt start, restamped by the takeover).
  it('an older attempt\'s verdict does not replace a newer one: after a takeover restamped the attempt, the old attempt\'s fail yields', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await setExec(s, O, 'r1', { status: 'running', processId: 'p1' });
    const first = await s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: e, from: { deadProcessId: 'p1' }, holder: { processId: 'p2', holdId: 'h2' } });
    if (first.outcome !== 'taken') throw new Error('not taken');
    await tick();
    const second = await s.steps.takeOver({ orgId: O, runId: 'r1', seenEpoch: first.attemptEpoch, from: { deadProcessId: 'p2' }, holder: { processId: 'p3', holdId: 'h3' } });
    if (second.outcome !== 'taken') throw new Error('not taken');
    // The second attempt's own fail lands; the first attempt's (an older start) would never replace it.
    expect(await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: second.attemptEpoch, error: err, attemptStart: first.attemptStart })).toEqual({ outcome: 'yielded' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, OUT)).toMatchObject({ outcome: 'running' });
    expect(await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: second.attemptEpoch, error: err, attemptStart: second.attemptStart })).toEqual({ outcome: 'failed' });
  }));

  // 0.18: the resume of a failed run (Z10): `run.ts` `replaysFailedRun`; a canceled or completed run is not resumed.
  it('a failed run is resumed: a new attempt and holder, `running` by R5, `ended_at` cleared, the count moved back', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e, error: err });
    await tick();
    const out = await s.steps.resumeFailedRun({ orgId: O, runId: 'r1', holder: { processId: 'p2', holdId: 'h2' }, lock: { owner: 'o', token: 't2', ttlMs: 60_000, processId: 'p2' } });
    expect(out).toMatchObject({ outcome: 'resumed', attemptEpoch: e + 1 });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { ...OUT, ...EXEC })).toMatchObject({ outcome: 'running', status: 'running', ended_at: null, outcome_error: null, attempt_epoch: e + 1, holder_process_id: 'p2', exec_status: 'running' });
    expect(await runCounts(s, O)).toEqual({ running: 1 });
    expect(await countRows(s, 'run_holds', { org_id: O, kind: 'lock' })).toBe(1);
    // Not failed now: refused, nothing written.
    expect(await s.steps.resumeFailedRun({ orgId: O, runId: 'r1' })).toEqual({ outcome: 'not-failed' });
  }));

  it('a resume is refused on a FINAL ENDING (the cancel flag, a completion) and when a run up the delegated chain has one; a held lock refuses', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await s.steps.failRun({ orgId: O, runId: 'r1', attemptEpoch: e, error: err });
    await seedLock(s, O, 'r1', 'p1', 'tok');
    expect(await s.steps.resumeFailedRun({ orgId: O, runId: 'r1', lock: { owner: 'o', token: 't2', ttlMs: 60_000 } })).toEqual({ outcome: 'held' });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.steps.resumeFailedRun({ orgId: O, runId: 'r1' })).toEqual({ outcome: 'ended' });
    // A delegated child whose parent is canceled.
    await admitRun(s, O, 'p');
    const ce = await admitRun(s, O, 'c', { parentRunId: 'p', startedBy: 'sub_agent' });
    await s.steps.failRun({ orgId: O, runId: 'c', attemptEpoch: ce, error: err });
    await setRunState(s, O, 'p', { canceled: true });
    expect(await s.steps.resumeFailedRun({ orgId: O, runId: 'c' })).toEqual({ outcome: 'ended' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'c' }, OUT)).toMatchObject({ outcome: 'failed' });
    expect(await s.steps.resumeFailedRun({ orgId: O, runId: 'none' })).toEqual({ outcome: 'no-run' });
  }));
});

/** "write a run's outcome" inside a transaction of the store's own helper, as its callers run it. */
function writeOutcome(s: Store, runId: string, w: OutcomeWrite): Promise<boolean> {
  const e = engineOf(s);
  if (e.family === 'sql') return (e as SqlEngine).transaction((tx) => writeOutcomeIn(tx, O, runId, w));
  return (e as MongoEngine).transaction((tx) => writeOutcomeInMongo(tx, O, runId, w));
}

eachLeg('steps: write a run\'s outcome (R5\'s rules)', (leg, it) => {
  // 0.18: audit-p0-regressions.test.ts (`runFailedIfUnrecorded` fills only absence; `runCanceled` never relabels an ending;
  // a start never buries a cancel), outcome.ts:164-210.
  it('fill-only fills only an empty outcome; a cancel lands only over `running`; a start never buries a cancel; an ending replaces a start', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect(await writeOutcome(s, 'r1', { status: 'failed', error: err, fillOnly: true })).toBe(false);
    await s.admission.birthIfMissing({ orgId: O, runId: 'b1', caller: { kind: 'unknown' } });
    expect(await writeOutcome(s, 'b1', { status: 'failed', error: err, fillOnly: true })).toBe(true);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'b1' }, OUT)).toMatchObject({ outcome: 'failed', outcome_error: { json: err } });
    await tick();
    expect(await writeOutcome(s, 'r1', { status: 'completed' })).toBe(true);
    await tick();
    expect(await writeOutcome(s, 'r1', { status: 'canceled', notAfterTerminal: true })).toBe(false);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, OUT)).toMatchObject({ outcome: 'completed', status: 'completed', outcome_error: null });
    await admitRun(s, O, 'r2');
    await tick();
    expect(await writeOutcome(s, 'r2', { status: 'canceled', notAfterTerminal: true })).toBe(true);
    await tick();
    expect(await writeOutcome(s, 'r2', { status: 'running' })).toBe(false);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r2' }, OUT)).toMatchObject({ outcome: 'canceled', status: 'canceled' });
  }));
});

eachLeg('steps: a step\'s wait and the waker', (leg, it) => {
  // 0.18: scheduler/test/workflow-waker.test.ts (only the current suspend point, the due test, `other` never picked).
  it('a wait is written `waiting` at the run\'s suspend point; the waker picks only due waits of the current point; the woken mark is per point', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await setSuspendPoint(s, O, 'r1', 'suspended', 3);
    const past = Date.now() - 60_000;
    expect(await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'sleep', stepId: 's1', reason: { kind: 'time', untilMs: past }, wakeAtMs: past })).toEqual({ outcome: 'waiting', suspendSeq: 3, parked: false });
    await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'ev', reason: { kind: 'event' } });
    await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'mine', reason: { kind: 'mine' } });
    expect((await s.steps.readWaits({ orgId: O, runId: 'r1' })).map((w) => [w.waitKey, w.waitKind, w.state, w.suspendSeq])).toEqual([['ev', 'event', 'waiting', 3], ['mine', 'other', 'waiting', 3], ['sleep', 'time', 'waiting', 3]]);
    expect((await s.steps.pickDueWaits({ orgId: O })).map((w) => w.waitKey)).toEqual(['sleep']);
    expect((await s.steps.pickDueWaits({ orgId: O, wakeEvented: true })).map((w) => w.waitKey)).toEqual(['ev', 'sleep']);
    // `tick(now)`: the given clock decides; before the due time nothing is picked.
    expect(await s.steps.pickDueWaits({ orgId: O, now: past - 1 })).toEqual([]);
    // A new suspend point: the old wait is no longer the run's current one.
    await setSuspendPoint(s, O, 'r1', 'suspended', 4);
    expect(await s.steps.pickDueWaits({ orgId: O })).toEqual([]);
    expect(await s.steps.markWaitWoken({ orgId: O, runId: 'r1', waitKey: 'sleep', suspendSeq: 4 })).toBe('moved');
    expect(await s.steps.markWaitWoken({ orgId: O, runId: 'r1', waitKey: 'sleep', suspendSeq: 3 })).toBe('woken');
    expect((await s.steps.readWaits({ orgId: O, runId: 'r1' })).find((w) => w.waitKey === 'sleep')).toMatchObject({ state: 'woken' });
    // Another organization's waits are not this one's pick; named in `orgs` they are.
    const e2 = await admitRun(s, 'org-b', 'r1');
    await setSuspendPoint(s, 'org-b', 'r1', 'suspended', 0);
    await s.steps.suspendStep({ orgId: 'org-b', runId: 'r1', attemptEpoch: e2, waitKey: 'sleep', reason: { kind: 'time' }, wakeAtMs: past });
    expect(await s.steps.pickDueWaits({ orgId: O })).toEqual([]);
    expect((await s.steps.pickDueWaits({ orgId: O, orgs: ['org-b'] })).map((w) => [w.orgId, w.waitKey])).toEqual([['org-b', 'sleep']]);
  }));

  it('a wait is refused after a final ending and for a fenced-out attempt; nothing written', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e + 1, waitKey: 'w' })).toEqual({ outcome: 'stale' });
    await setRunState(s, O, 'r1', { canceled: true });
    expect(await s.steps.suspendStep({ orgId: O, runId: 'r1', attemptEpoch: e, waitKey: 'w' })).toEqual({ outcome: 'ended' });
    expect(await countRows(s, 'run_waits', { org_id: O })).toBe(0);
  }));
});

// "cancel" in its two steps and its cascade (plan A6) on every store: only what today's 0.18 suite cannot catch on the
// new store (the owner's decision of 29 Nov 2026): the rules today's code does not have (THE CANCEL REACHES DELEGATED
// CHILDREN, failed ones included, at every depth, and not a task; THE CASCADE MARK and the maintenance pass that
// finishes a pending cascade; A DELEGATED CHILD's parent call failed; a birth record canceled reads `canceled`; an
// executor-held run left `ending` with its notice owed), the lock order of a cascade batch (R13: the caller's lock rows,
// then the `runs` rows in ascending `run_id`), and the isolation of organizations and persons.
import { expect } from 'vitest';
import { observeLocks } from '../../../src/store/port.js';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { eachLeg } from '../admission/fixture.js';
import { setExec } from '../steps/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { O, TREE, cancelCols, rowOf, setRunState, tree } from './fixture.js';

eachLeg('cancel: two steps and the cascade', (leg, it) => {
  it('THE CANCEL REACHES DELEGATED CHILDREN: every depth, the failed child flagged with its outcome kept, the task untouched; each run stamped', () => withFreshStore(leg, async (s) => {
    await tree(s, O);
    const out = await s.cancel.cancelRun({ orgId: O, runId: 'p', reason: 'stop it' });
    expect(out).toMatchObject({ outcome: 'canceled', flagged: true, ended: true });
    if (out.outcome !== 'canceled') return;
    expect([...out.cascade.canceled].sort()).toEqual(['p.c1', 'p.c1.g', 'p.c2']);
    expect([...out.cascade.stamped].sort()).toEqual(['p', 'p.c1', 'p.c1.g', 'p.c2']);
    expect(await cancelCols(s, O, 'p')).toMatchObject({ outcome: 'canceled', status: 'canceled', canceled_by: 'caller', cancel_reason: { json: 'stop it' } });
    for (const id of ['p.c1', 'p.c1.g']) expect(await cancelCols(s, O, id)).toMatchObject({ outcome: 'canceled', canceled_by: 'parent', cancel_reason: { json: { kind: 'parent_canceled' } } });
    // R5 rule 2: a failed run gets the flag and keeps its outcome.
    expect(await cancelCols(s, O, 'p.c2')).toMatchObject({ outcome: 'failed', canceled_by: 'parent' });
    const task = (await cancelCols(s, O, 'p.t'))!;
    expect(task).toMatchObject({ outcome: 'running', canceled_by: null, canceled_at: null });
    for (const id of TREE.filter((x) => x !== 'p.t')) expect((await cancelCols(s, O, id))!.cancel_cascade_at).not.toBeNull();
    // A second cancel: first wins, nothing moves.
    const again = await s.cancel.cancelRun({ orgId: O, runId: 'p', reason: 'later' });
    expect(again).toMatchObject({ outcome: 'canceled', flagged: false, cascade: { canceled: [], stamped: [] } });
    expect(await cancelCols(s, O, 'p')).toMatchObject({ cancel_reason: { json: 'stop it' } });
  }));

  it('a birth record canceled reads `canceled` (PL57f); an executor-held run is left `ending` with its notice owed (BL24)', () => withFreshStore(leg, async (s) => {
    await s.admission.birthIfMissing({ orgId: O, runId: 'b1', caller: { kind: 'user', id: 'ann' } as never });
    await s.cancel.cancelRun({ orgId: O, runId: 'b1' });
    expect(await cancelCols(s, O, 'b1')).toMatchObject({ outcome: 'canceled', status: 'canceled' });
    await admitRun(s, O, 'x1');
    await setExec(s, O, 'x1', { status: 'running', processId: 'proc-1', holdId: 'hold-1' });
    await s.cancel.cancelRun({ orgId: O, runId: 'x1' });
    const x = (await cancelCols(s, O, 'x1'))!;
    expect(x).toMatchObject({ outcome: 'canceled', exec_status: 'ending' });
    expect(x.completion_owed_at).not.toBeNull();
  }));

  it('THE CASCADE MARK: a flag left PENDING (a crash between the steps) is finished by the maintenance pass; a run already stamped is not picked', () => withFreshStore(leg, async (s) => {
    await tree(s, O);
    await setRunState(s, O, 'p', { canceled: true });
    const out = await s.cancel.passCascades({ orgId: O });
    expect(out.finished).toEqual(['p']);
    for (const id of ['p.c1', 'p.c1.g', 'p.c2']) expect((await cancelCols(s, O, id))!.canceled_by).toBe('parent');
    expect((await s.cancel.passCascades({ orgId: O })).finished).toEqual([]);
  }));

  it('A DELEGATED CHILD canceled alone: its parent\'s suspended delegating call leaves `suspended` as failed', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'p');
    const c = { callId: 'c-p-d1', toolCallId: 'd1', toolName: 'helper', callAddress: 'p:tool:d1', argsHash: '0000000000000007', sideEffect: false, delegation: true, subjectId: 'ann' };
    const h = await s.toolCalls.takeClaim({ orgId: O, runId: 'p', attemptEpoch: e, call: c as never, claimTtlMs: 60_000, holdId: 'h-d1' });
    expect(h.outcome).toBe('taken');
    await s.admission.admit({ orgId: O, runId: 'p.k', caller: { kind: 'user', id: 'ann' } as never, kind: 'agent', startedBy: 'sub_agent', parentRunId: 'p', parentCallId: 'd1', requestRootId: 'p', familyRootId: 'p' });
    await s.toolCalls.askPerson({ orgId: O, runId: 'p', attemptEpoch: e, call: c, pass: 'time-limit', holder: (h as unknown as { holder: never }).holder, kind: 'outcome', needs: 'approve', questionId: 'q-d1', prompt: {}, sentinel: {}, denialReason: 'no' } as never);
    await s.cancel.cancelRun({ orgId: O, runId: 'p.k' });
    expect(await rowOf(s, 'tool_calls', { org_id: O, call_id: 'c-p-d1' }, { state: 'text', error: 'json' })).toEqual({ state: 'failed', error: { json: 'sub-agent canceled' } });
  }));

  it('a cascade batch locks the caller\'s lock rows, then the `runs` rows in ascending `run_id`: a child that sorts before its parent first', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'm');
    for (const id of ['a', 'z']) await s.admission.admit({ orgId: O, runId: id, caller: { kind: 'user', id: 'ann' } as never, kind: 'agent', startedBy: 'sub_agent', parentRunId: 'm', requestRootId: 'm', familyRootId: 'm' });
    const obs = observeLocks(s);
    await s.cancel.cancelRun({ orgId: O, runId: 'm' });
    obs.stop();
    const batch = obs.transactions.find((t) => t.label === 'cancel.cascade' && t.outcome === 'committed')!;
    const runs = batch.locks.filter((l) => l.table === 'runs').map((l) => l.key[1]);
    expect(runs.slice(0, 3)).toEqual(['a', 'm', 'z']);
    const firstRuns = batch.locks.findIndex((l) => l.table === 'runs');
    expect(batch.locks.slice(0, firstRuns).every((l) => l.table === 'run_holds')).toBe(true);
  }));

  it('organizations and persons: a cancel in one organization leaves the same id in another; a person\'s port is refused, nothing written', () => withFreshStore(leg, async (s) => {
    await tree(s, O);
    await tree(s, 'org-other');
    await s.cancel.cancelRun({ via: orgView(s, O), runId: 'p' });
    for (const id of TREE) expect((await cancelCols(s, 'org-other', id))!.canceled_at).toBeNull();
    await expect(s.cancel.cancelRun({ via: personView(orgView(s, 'org-other'), 'ann'), runId: 'p' })).rejects.toThrow();
    await expect(s.cancel.purgeRun({ via: personView(orgView(s, 'org-other'), 'ann'), runId: 'p' })).rejects.toThrow();
    expect((await cancelCols(s, 'org-other', 'p'))!.canceled_at).toBeNull();
  }));
});

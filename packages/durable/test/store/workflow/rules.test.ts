// The workflow run's rows (plan A6) on every store: ONLY the rules today's code does not have (the owner's decision of
// 29 Nov 2026), each a CHANGELOG line or a ruling of the design: KIND (PL56h: a source or run of another kind is refused
// by both fork doors and both cancels), THE CANCEL AND ITS ENDING (W34: a workflow cancel ends the run and reaches its
// delegated children), THE STATUS STORED (PL56a: one counter run-wide, `suspended_count` untouched, LEAVING A SUSPEND
// POINT), THE ORDER OF THE LIST (B30: the run's birth, newest first), THE REFUSED START (PL56i: the whole admission
// rolled back, no attempt, the ledger line kept), the fork's status LAST (PL56a), and "resolve a workflow step by hand"
// (PL72e, a new function: each verdict and each guard miss).
import { expect } from 'vitest';
import { RunInputMismatchError, RunNotFoundError } from '../../../src/errors.js';
import { withFreshStore } from '../harness.js';
import { admitRun } from '../tool-calls/fixture.js';
import { child } from '../cancel/fixture.js';
import { STEPS, countRows, eachLeg, rowOf, waitsOf, wfCols, wfRun, wfWithSteps } from './fixture.js';

const O = 'org-w';
const ORDER = [...STEPS];

eachLeg('workflow: rules', (leg, it) => {
  it('KIND: a non-workflow run is refused by both cancels and both fork doors, and an agent destination by the fork; nothing written', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'agent');
    await wfWithSteps(s, O, 'src', 2);
    await expect(s.workflow.cancelRun({ orgId: O, runId: 'agent' })).rejects.toBeInstanceOf(RunNotFoundError);
    expect(await s.workflow.cancelFromStudio({ orgId: O, runId: 'agent' })).toEqual({ outcome: 'not-found' });
    await expect(s.workflow.forkRun({ orgId: O, sourceRunId: 'agent', fromStepId: 'b', topLevelStepIds: ORDER, dstRunId: 'f1' })).rejects.toThrow(/not a workflow run/);
    await expect(s.workflow.forkRun({ orgId: O, sourceRunId: 'src', fromStepId: 'b', topLevelStepIds: ORDER, dstRunId: 'agent' })).rejects.toThrow(/not a workflow run/);
    expect(await s.workflow.forkFromStudio({ orgId: O, sourceRunId: 'agent', workflowName: 'wf', keptStepIds: ['a'], topLevelStepIds: ORDER, newRunId: 'f2' })).toEqual({ outcome: 'not-found' });
    for (const id of ['f1', 'f2']) expect(await countRows(s, 'runs', { org_id: O, run_id: id })).toBe(0);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'agent' }, { canceled_at: 'time' })).toEqual({ canceled_at: null });
    // A Studio fork that kept no step and has not run is a workflow run with a status (`forked`): it is canceled as one.
    expect(await s.workflow.forkFromStudio({ orgId: O, sourceRunId: 'src', workflowName: 'wf', keptStepIds: [], topLevelStepIds: ORDER, newRunId: 'ahead' })).toMatchObject({ outcome: 'forked', newRunId: 'ahead' });
    expect(await wfCols(s, O, 'ahead')).toMatchObject({ wf_status: 'forked', outcome: null, canceled_by: null });
    expect(await s.workflow.cancelRun({ orgId: O, runId: 'ahead' })).toBe(true);
    expect(await wfCols(s, O, 'ahead')).toMatchObject({ wf_status: 'canceled', outcome: 'canceled', canceled_by: 'caller' });
    // An ADMITTED workflow run with none of those records is a run executing its first step (before its first suspend):
    // it is canceled (fix 8d4faf96/fb0df464; this line pinned RunNotFoundError before).
    await wfRun(s, O, 'bare');
    expect(await s.workflow.cancelRun({ orgId: O, runId: 'bare' })).toBe(true);
    expect(await wfCols(s, O, 'bare')).toMatchObject({ wf_status: 'canceled', outcome: 'canceled', canceled_by: 'caller' });
  }));

  it('THE CANCEL AND ITS ENDING (W34): the workflow cancel ends an open run, reaches its delegated child, and a second cancel overwrites the reason', () => withFreshStore(leg, async (s) => {
    await wfRun(s, O, 'w');
    await s.workflow.suspendRun({ orgId: O, runId: 'w', stepId: 'a', waitKey: 'a', reason: { kind: 'resume' } });
    await s.admission.admit({ orgId: O, runId: 'w.c', caller: { kind: 'user', id: 'ann' } as never, kind: 'agent', startedBy: 'workflow_tool', parentRunId: 'w', requestRootId: 'w', familyRootId: 'w' });
    expect(await s.workflow.cancelRun({ orgId: O, runId: 'w', reason: 'first' })).toBe(true);
    expect(await wfCols(s, O, 'w')).toMatchObject({ wf_status: 'canceled', wf_step_id: 'a', outcome: 'canceled', canceled_by: 'caller', cancel_reason: { json: 'first' } }); // the payload codec's document (PL132)
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'w.c' }, { outcome: 'text', canceled_by: 'text' })).toEqual({ outcome: 'canceled', canceled_by: 'parent' });
    expect((await waitsOf(s, O, 'w')).a).toMatchObject({ state: 'canceled' });
    expect(await s.workflow.cancelRun({ orgId: O, runId: 'w', reason: 'second' })).toBe(true);
    expect((await s.cancel.readCancelFlag({ orgId: O, runId: 'w' }))?.reason).toBe('second');
    // The boundary keeps the second reason (COALESCE), and a resume of a canceled run reads `canceled` from it.
    expect(await s.workflow.cancelAtBoundary({ orgId: O, runId: 'w', stepId: 'b' })).toEqual({ reason: 'second' });
    expect(await s.workflow.readStatus({ orgId: O, runId: 'w' })).toMatchObject({ status: 'canceled', stepId: 'b', reason: 'second' });
  }));

  it('THE CANCEL FLAG\'S READERS (B44): a cancel through either door is seen at the boundary and by the agent\'s gate', () => withFreshStore(leg, async (s) => {
    const e = await wfRun(s, O, 'w');
    await s.cancel.cancelRun({ orgId: O, runId: 'w', reason: 'agent door' });
    expect(await s.cancel.readCancelFlag({ orgId: O, runId: 'w' })).toMatchObject({ reason: 'agent door', by: 'caller' });
    expect(await s.workflow.cancelAtBoundary({ orgId: O, runId: 'w', stepId: 'a' })).toEqual({ reason: 'agent door' });
    expect((await s.steps.claimModelStep({ orgId: O, runId: 'w', step: 1, attemptEpoch: e, holdId: 'h' })).outcome).toBe('ended');
    // The signal with no flag writes STEP 1 with `"signal"`.
    await wfRun(s, O, 'w2');
    expect(await s.workflow.cancelAtBoundary({ orgId: O, runId: 'w2', stepId: 'a' })).toEqual({ reason: 'signal' });
    expect(await wfCols(s, O, 'w2')).toMatchObject({ wf_status: 'canceled', canceled_by: 'caller', cancel_reason: { json: 'signal' }, outcome: 'canceled' });
  }));

  it('THE STATUS STORED: one suspend counter run-wide, `suspended_count` counts the one waiting wait (1, never more, back to 0 when it is left), a passed point\'s wait never stays `waiting`', () => withFreshStore(leg, async (s) => {
    await wfRun(s, O, 'w');
    await s.workflow.putResumePayload({ orgId: O, runId: 'w', waitKey: 'b', payload: { ok: 1 } });
    expect((await waitsOf(s, O, 'w')).b).toEqual({ state: 'ahead', suspendSeq: null });
    expect(await s.workflow.suspendRun({ orgId: O, runId: 'w', stepId: 'a', waitKey: 'a', reason: { kind: 'time', untilMs: 1 } })).toEqual({ suspendSeq: 1 });
    expect(await s.workflow.suspendRun({ orgId: O, runId: 'w', stepId: 'b', waitKey: 'b', reason: { kind: 'event' } })).toEqual({ suspendSeq: 2 });
    expect(await waitsOf(s, O, 'w')).toEqual({ a: { state: 'woken', suspendSeq: 1 }, b: { state: 'waiting', suspendSeq: 2 } });
    expect(await s.workflow.readResumePayload({ orgId: O, runId: 'w', waitKey: 'b' })).toEqual({ payload: { ok: 1 } });
    expect(await wfCols(s, O, 'w')).toMatchObject({ wf_status: 'suspended', wf_step_id: 'b', suspend_seq: 2, suspended_count: 1, outcome: null });
    expect(await s.workflow.readStatus({ orgId: O, runId: 'w' })).toMatchObject({ status: 'suspended', stepId: 'b', waitId: 'b', reason: { kind: 'event' }, workflowName: 'wf', suspendSeq: 2 });
    expect(await s.workflow.completeRun({ orgId: O, runId: 'w' })).toBe(true);
    expect((await waitsOf(s, O, 'w')).b).toEqual({ state: 'woken', suspendSeq: 2 });
    expect(await wfCols(s, O, 'w')).toMatchObject({ suspended_count: 0 });
    expect(await s.workflow.readStatus({ orgId: O, runId: 'w' })).toMatchObject({ status: 'completed', suspendSeq: 2 });
    expect(await s.workflow.cancelRun({ orgId: O, runId: 'w' })).toBe(false);
  }));

  it('THE ORDER OF THE LIST (B30): by the run\'s birth, newest first, unpaged and paged', () => withFreshStore(leg, async (s) => {
    for (const id of ['w1', 'w2', 'w3']) { await wfRun(s, O, id); await new Promise((r) => setTimeout(r, 5)); }
    // Status writes in the other order: the list does not follow them.
    for (const id of ['w3', 'w1', 'w2']) await s.workflow.completeRun({ orgId: O, runId: id });
    expect((await s.workflow.listRuns({ orgId: O })).items.map((x) => x.runId)).toEqual(['w3', 'w2', 'w1']);
    const p1 = await s.workflow.listRuns({ orgId: O, limit: 2 });
    expect(p1.items.map((x) => x.runId)).toEqual(['w3', 'w2']);
    expect((await s.workflow.listRuns({ orgId: O, limit: 2, cursor: p1.nextCursor! })).items.map((x) => x.runId)).toEqual(['w1']);
  }));

  it('THE REFUSED START (PL56i): another input rolls the whole admission back (no attempt), and its ledger line is kept', () => withFreshStore(leg, async (s) => {
    const start = (h: string) => s.admission.admit({ orgId: O, runId: 'w', caller: { kind: 'user', id: 'ann' } as never, kind: 'workflow', startedBy: 'direct', writesOutcome: false, details: { wfInputHash: h } });
    const a = await start('aa'.repeat(32));
    await expect(start('bb'.repeat(32))).rejects.toBeInstanceOf(RunInputMismatchError);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'w' }, { attempt_epoch: 'int' })).toEqual({ attempt_epoch: a.attemptEpoch });
    expect(await s.owners.countLog({ orgId: O, namespace: 'idem:conflict' })).toBe(1);
    expect((await start('aa'.repeat(32))).attemptEpoch).toBe(a.attemptEpoch + 1);
    // A fresh id refused by a twin that won is the same statement: nothing of the loser is kept but its line.
    await expect(s.admission.admit({ orgId: O, runId: 'w9', caller: { kind: 'user', id: 'ann' } as never, kind: 'workflow', startedBy: 'direct', writesOutcome: false, details: { wfInputHash: 'cc'.repeat(32) } })).resolves.toBeTruthy();
  }));

  it('THE FORK\'S STATUS LAST: copied rows before the step, the marker with its own attempts, `forked` with its step, by both doors', () => withFreshStore(leg, async (s) => {
    await wfWithSteps(s, O, 'src', 3);
    await s.workflow.countAttempt({ orgId: O, runId: 'src', stepKey: 'wf:a' });
    await s.workflow.countAttempt({ orgId: O, runId: 'src', stepKey: 'wf:b' });
    await s.workflow.markFallback({ orgId: O, runId: 'src', stepKey: 'wf:b', fallbackStepKey: 'wf:b-fb' });
    const f = await s.workflow.forkRun({ orgId: O, sourceRunId: 'src', fromStepId: 'c', topLevelStepIds: ORDER, dstRunId: 'f' });
    expect(f).toEqual({ dstRunId: 'f', copiedSteps: ['a', 'b'] });
    expect(await s.workflow.readStep({ orgId: O, runId: 'f', stepKey: 'wf:a' })).toMatchObject({ state: 'succeeded', attempts: 0, output: { value: { v: 'a' } } });
    expect(await s.workflow.readStep({ orgId: O, runId: 'f', stepKey: 'wf:a:inner' })).toMatchObject({ output: { value: { v: 'inner' } } });
    expect(await s.workflow.readStep({ orgId: O, runId: 'f', stepKey: 'wf:b' })).toMatchObject({ attempts: 1, fallbackStepKey: 'wf:b-fb' });
    expect(await s.workflow.readStep({ orgId: O, runId: 'f', stepKey: 'wf:c' })).toBeUndefined();
    expect(await s.workflow.readStatus({ orgId: O, runId: 'f' })).toMatchObject({ status: 'forked', forkedFrom: { runId: 'src', fromStepId: 'c' } });
    await expect(s.workflow.forkRun({ orgId: O, sourceRunId: 'src', fromStepId: 'c', topLevelStepIds: ORDER, dstRunId: 'f' })).rejects.toThrow(/already holds workflow state/);
    const st = await s.workflow.forkFromStudio({ orgId: O, sourceRunId: 'src', workflowName: 'wf', keptStepIds: ['a'], topLevelStepIds: ORDER, newRunId: 'g' });
    expect(st).toEqual({ outcome: 'forked', newRunId: 'g', copied: 2 });
    expect(await s.workflow.readStatus({ orgId: O, runId: 'g' })).toMatchObject({ status: 'forked', forkedFrom: { runId: 'src', fromStepId: 'b' } });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'g' }, { kind: 'text', entity_name: 'text', started_by: 'text' })).toEqual({ kind: 'workflow', entity_name: 'wf', started_by: 'fork' });
  }));

  it('RESOLVE A STEP BY HAND (PL72e): each verdict lands on an unresolved step; every guard miss writes nothing', () => withFreshStore(leg, async (s) => {
    await wfRun(s, O, 'w');
    const key = (k: string) => ({ orgId: O, runId: 'w', stepKey: `wf:${k}` });
    const claim = async (k: string, ttl = 60_000) => { expect((await s.workflow.claimStep({ ...key(k), claimTtlMs: ttl })).outcome).toBe('claimed'); return (await s.workflow.readStep(key(k)))!; };
    // failed → landed; an old running claim → never fired; a nested step by its prefixed key.
    const f = await claim('f');
    expect(await s.workflow.stampStep({ ...key('f'), stamp: 'failed', mine: f.claimStartedAt })).toBe(true);
    expect(await s.workflow.resolveStep({ ...key('f'), claimTtlMs: 60_000, verdict: { kind: 'landed', output: { done: true } } })).toBe(true);
    expect(await s.workflow.readStep(key('f'))).toMatchObject({ state: 'succeeded', output: { value: { done: true } } });
    // the row's OWN claim life decides whether its body may still run, not the caller's `claimTtlMs`: a life of 1 ms is over
    await claim('n:inner', 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(await s.workflow.resolveStep({ ...key('n:inner'), claimTtlMs: 60_000, verdict: { kind: 'never-fired' } })).toBe(true);
    expect((await s.workflow.readStep(key('n:inner')))?.state).toBe('released');
    // Misses: answered, released (adopted), in flight (a caller's short ttl does not shorten the row's life), gone.
    expect(await s.workflow.resolveStep({ ...key('f'), claimTtlMs: 60_000, verdict: { kind: 'never-fired' } })).toBe(false);
    expect(await s.workflow.resolveStep({ ...key('n:inner'), claimTtlMs: 1, verdict: { kind: 'landed', output: 1 } })).toBe(false);
    await claim('live');
    expect(await s.workflow.resolveStep({ ...key('live'), claimTtlMs: 1, verdict: { kind: 'never-fired' } })).toBe(false);
    expect(await s.workflow.resolveStep({ ...key('gone'), claimTtlMs: 1, verdict: { kind: 'never-fired' } })).toBe(false);
    expect(await countRows(s, 'run_changes', { org_id: O, run_id: 'w' })).toBe(1);
  }));

  it('A DELEGATED CHILD OF A WORKFLOW: the cancel cascade reaches it once the run is canceled from Studio', () => withFreshStore(leg, async (s) => {
    await wfRun(s, O, 'w');
    await s.workflow.suspendRun({ orgId: O, runId: 'w', stepId: 'a', waitKey: 'a' });
    await child(s, O, 'w.k', 'w', 'w');
    expect(await s.workflow.cancelFromStudio({ orgId: O, runId: 'w' })).toEqual({ outcome: 'done', cancelled: true });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'w.k' }, { outcome: 'text' })).toEqual({ outcome: 'canceled' });
    expect(await wfCols(s, O, 'w')).toMatchObject({ wf_status: 'canceled', cancel_reason: null });
  }));
});

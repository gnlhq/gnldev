// A background call's task on every store (plan A4a): "record a background call's task spec and start the task",
// "condemn a background call's task", `runCompensated` of a task condemned and never born, and THE CONDEMN AGAINST THE
// TASK'S ADMISSION under THE INTERLEAVING STEPPER, both orders, at every statement (PL59c, PL61a).
import { expect } from 'vitest';
import { CompensatedRunError } from '../../../src/compensation.js';
import { RunErasedError } from '../../../src/erasure-fence.js';
import { user } from '../../../src/contract/identity.js';
import type { Store } from '../../../src/store/port.js';
import { withFreshStore } from '../harness.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { admitRun, claimed, countRows, eachLeg, facts, rowOf } from './fixture.js';

const O = 'org-a';
const spec = (parent: string, id: string, input: unknown) => ({ gnlTask: 1, tool: 'report', parentRunId: parent, toolCallId: id, requestRunId: parent, input });
const taskId = (parent: string, id: string) => `task:${parent}:${id}`;
const admitTask = (s: Store, parent: string, id: string) =>
  s.admission.admit({ orgId: O, runId: taskId(parent, id), caller: user('ann'), kind: 'agent', startedBy: 'task', entityName: 'report', parentRunId: parent, parentCallId: id });

/** A launcher run with its background call claimed and its spec recorded. */
async function launched(s: Store, parent: string, id = 'bg1'): Promise<string> {
  const e = await admitRun(s, O, parent);
  const h = await claimed(s, O, parent, e, facts(parent, id));
  expect(await s.toolCalls.recordTaskSpec({ orgId: O, runId: parent, callId: h.callId, taskRunId: taskId(parent, id), spec: spec(parent, id, { n: 1 }) })).toBe('recorded');
  return h.callId;
}

eachLeg('tool calls: a background call\'s task', (leg, it) => {
  // 0.18: m3/a-background-call-is-unwound-as-its-task.test.ts, audit-b/b5-compensating-a-background-call.test.ts:12-29 (the stored spec runs).
  it('the spec is first-wins on the launcher\'s row: a replayed call runs the spec the first one recorded', () => withFreshStore(leg, async (s) => {
    const callId = await launched(s, 'p1');
    expect(await s.toolCalls.recordTaskSpec({ orgId: O, runId: 'p1', callId, taskRunId: taskId('p1', 'bg1'), spec: spec('p1', 'bg1', { n: 2 }) })).toBe('kept');
    expect(await s.toolCalls.readTaskSpec({ orgId: O, callId })).toEqual({ spec: spec('p1', 'bg1', { n: 1 }), taskRunId: 'task:p1:bg1', condemned: false });
  }));

  // registry.ts:1494-1501 (`parentRecordOf`: `assertNotErased`, else "has no owner for its background call").
  it('a spec under a parent that is gone refuses the start with today\'s error; under an erased parent, RunErasedError', () => withFreshStore(leg, async (s) => {
    await expect(s.toolCalls.recordTaskSpec({ orgId: O, runId: 'gone', callId: 'c-gone-bg1', taskRunId: 'task:gone:bg1', spec: spec('gone', 'bg1', {}) }))
      .rejects.toThrow("run 'gone' has no owner for its background call");
    await s.owners.writeTombstone({ orgId: O, runId: 'erased-parent', kind: 'erased' });
    await expect(s.toolCalls.recordTaskSpec({ orgId: O, runId: 'erased-parent', callId: 'c-x', taskRunId: 'task:erased-parent:bg1', spec: spec('erased-parent', 'bg1', {}) }))
      .rejects.toBeInstanceOf(RunErasedError);
  }));

  // compensation.ts:125-127 (`runCompensated` of a task condemned and never born answers true); run.ts:3230 (`assertNotCompensated`).
  it('a task condemned before its birth: its admission is refused (CompensatedRunError), no row; `runCompensated(<task id>)` answers true', () => withFreshStore(leg, async (s) => {
    const callId = await launched(s, 'p1');
    expect(await s.toolCalls.runCompensated({ orgId: O, runId: 'task:p1:bg1' })).toBe(false);
    expect(await s.toolCalls.condemnTask({ orgId: O, runId: 'p1', callId })).toEqual({ mark: 'written', task: 'not-born' });
    expect(await s.toolCalls.condemnTask({ orgId: O, runId: 'p1', callId })).toEqual({ mark: 'kept', task: 'not-born' });
    await expect(admitTask(s, 'p1', 'bg1')).rejects.toBeInstanceOf(CompensatedRunError);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'task:p1:bg1' })).toBe(0);
    expect(await s.toolCalls.runCompensated({ orgId: O, runId: 'task:p1:bg1' })).toBe(true);
    expect((await s.toolCalls.readTaskSpec({ orgId: O, callId }))!.condemned).toBe(true);
  }));

  // 0.18: m3/a-background-call-is-unwound-as-its-task.test.ts:57-71 (a task born and running is refused mid-flight by the same mark).
  it('a task condemned after its birth: its `compensated_at` is written with the mark, once', () => withFreshStore(leg, async (s) => {
    const callId = await launched(s, 'p1');
    expect((await admitTask(s, 'p1', 'bg1')).outcome).toBe('born');
    expect(await s.toolCalls.condemnTask({ orgId: O, runId: 'p1', callId })).toEqual({ mark: 'written', task: 'written' });
    expect((await rowOf(s, 'runs', { org_id: O, run_id: 'task:p1:bg1' }, { compensated_at: 'time' }))!.compensated_at).not.toBeNull();
    expect(await s.toolCalls.condemnTask({ orgId: O, runId: 'p1', callId })).toEqual({ mark: 'kept', task: 'kept' });
    expect(await s.toolCalls.runCompensated({ orgId: O, runId: 'task:p1:bg1' })).toBe(true);
  }));

  // Plan A4 DONE: THE CONDEMN AGAINST THE TASK'S ADMISSION, both interleavings under the stepper, on every store.
  it('the condemnation against the task\'s admission, stepped at every statement of each: the admission refuses, or the task\'s row is condemned', async () => {
    const r: RecordedStore = await openRecorded(await leg.fresh());
    const s = r.store;
    const statements = async (op: string, fn: () => Promise<unknown>) => { const m = r.mark(); await fn(); return r.since(op, m).length; };
    await launched(s, 'scratch-a');
    const admN = await statements('admission.admit', () => admitTask(s, 'scratch-a', 'bg1'));
    const c1 = await launched(s, 'scratch-b');
    const conN = await statements('toolCalls.condemnTask', () => s.toolCalls.condemnTask({ orgId: O, runId: 'scratch-b', callId: c1 }));
    expect(admN).toBeGreaterThan(5);
    expect(conN).toBeGreaterThanOrEqual(4);
    const check = async (parent: string, adm: PromiseSettledResult<{ outcome: string }>, con: PromiseSettledResult<unknown>, n: number) => {
      if (con.status === 'rejected') throw con.reason;
      const task = await rowOf(s, 'runs', { org_id: O, run_id: taskId(parent, 'bg1') }, { compensated_at: 'time' });
      if (adm.status === 'rejected') {
        expect(adm.reason, `n=${n}`).toBeInstanceOf(CompensatedRunError);
        expect(task, `n=${n}`).toBeUndefined();
      } else {
        expect(adm.value.outcome).toBe('born');
        expect(task!.compensated_at, `n=${n}: a born task is condemned`).not.toBeNull();
      }
      expect(await s.toolCalls.runCompensated({ orgId: O, runId: taskId(parent, 'bg1') })).toBe(true);
    };
    for (let n = 1; n <= admN; n++) {
      const parent = `pa-${n}`;
      const callId = await launched(s, parent);
      const out = await stepAt(r, 'admission.admit', n, () => admitTask(s, parent, 'bg1'), () => s.toolCalls.condemnTask({ orgId: O, runId: parent, callId }));
      expect(out.reachedHold).toBe(true);
      await check(parent, out.first, out.second, n);
    }
    for (let n = 1; n <= conN; n++) {
      const parent = `pc-${n}`;
      const callId = await launched(s, parent);
      const out = await stepAt(r, 'toolCalls.condemnTask', n, () => s.toolCalls.condemnTask({ orgId: O, runId: parent, callId }), () => admitTask(s, parent, 'bg1'));
      expect(out.reachedHold).toBe(true);
      await check(parent, out.second, out.first, n);
    }
    await s.close();
  }, 300_000);
});

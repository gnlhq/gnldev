// A job IS its own run (`job:<id>`). When that run is canceled or erased, whoever did it, no attempt can run it again: the
// job ends `cancelled`, with no retry and no dead letter. It used to end `failed`, a dead letter for somebody's own cancel.
// Another run the handler calls is the handler's own business: canceled, it fails the attempt as any error does.
//
// ORDER, NOT TIMING: a handler is held by a latch while its run is canceled; a retry is due at once (`retryDelayMs: 0`).
import { describe, it, expect } from 'vitest';
import { cancelAgentRun, createGnl, purgeResource, purgeRun, runDurable, toJournal, user, type Storage } from '@gnldev/durable';
import { workflow, step, cancelWorkflowRun } from '../../workflow/dist/index.js';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { STORES } from '../../durable/test/cancel-test-stores-dist.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { enqueue, createWorker, type JobCtx } from '../src/index.js';
import { listAllJobs } from './fixtures/k5-list-all.js';

const ann = user('ann');
/** The job's own run: `job:<job id>`, the person's id in it. */
const RUN = 'job:~o~:ann:j';
const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
const CANCELS = [
  ['cancelAgentRun', async (j: never) => expect(await cancelAgentRun(j, RUN, { reason: 'stop' })).toEqual({ canceled: true })],
  ['cancelWorkflowRun', async (j: never) => expect(await cancelWorkflowRun(j, RUN, { reason: 'stop' })).toBe(true)],
] as const;

async function rig(make: () => Promise<Storage>, body: (ctx: JobCtx, attempt: number) => Promise<unknown>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const scope = await scopeOf(journal as object, 'job-cancel-test');
  const st = { started: 0, errors: [] as string[] };
  const worker = createWorker(storage, { t: async (_p: unknown, ctx: JobCtx) => body(ctx, ++st.started) }, { maxAttempts: 3, retryDelayMs: 0, onError: (e: unknown) => st.errors.push(String((e as Error)?.message ?? e)) } as never);
  expect(`job:${await enqueue(storage.work!, 't', {}, { id: 'j', caller: ann })}`).toBe(RUN);
  const job = async () => (await listAllJobs(storage.work!))[0];
  /** The job ended by the cancel: no attempt but `attempts`, no later one, nothing left to do. */
  const endedCancelled = async (attempts: number) => {
    expect(await job()).toMatchObject({ status: 'cancelled', attempts });
    expect(await worker.drain()).toBe(0);
    expect(st.started).toBe(attempts);
    expect(await job()).toMatchObject({ status: 'cancelled', attempts });
  };
  const outcome = async () => (await (scope.store as any).reads.readRunOutcome({ ...scope.at, runId: RUN }))?.status;
  return { storage, journal, store: scope.store as any, at: scope.at as any, st, worker, job, endedCancelled, outcome };
}
const model = (work: () => Promise<unknown> = async () => undefined) => createMockModel(async () => { await work(); return finalTextResult('out'); });

describe.each(STORES)('a job whose own run is canceled or erased — %s', (_name, make) => {
  describe('before its next attempt starts', () => {
    it('canceled (cancelAgentRun): the handler is not started again', async () => {
      const r = await rig(make, async () => { throw new Error('transient'); });
      expect(await r.worker.runOnce()).toBe(true);
      expect(await r.job()).toMatchObject({ status: 'pending', attempts: 1 });
      await CANCELS[0][1](r.journal);
      await r.worker.drain();
      await r.endedCancelled(1);
      expect(await r.outcome()).toBe('canceled');
      expect(r.st.errors).toHaveLength(2);
      expect(r.st.errors[0]).toBe('transient');
      expect(r.st.errors[1]).toContain('was ended cancelled: its run was canceled');
    });

    it('erased with its person: cancelled by the erasure, nothing reported', async () => {
      const r = await rig(make, async () => { throw new Error('transient'); });
      await r.worker.runOnce();
      await purgeResource(r.journal, 'ann');
      await r.endedCancelled(1);
      expect(r.st.errors).toEqual(['transient']);
    });

    it.each([['erased', 'cancelled'], ['swept', 'failed']] as const)('its run\'s id is found %s at the take: %s, the handler not started', async (kind, status) => {
      const r = await rig(make, async () => undefined);
      await r.store.owners.writeTombstone({ ...r.at, runId: RUN, kind });
      await r.worker.drain();
      expect(r.st.started).toBe(0);
      expect(await r.job()).toMatchObject({ status });
      expect(r.st.errors).toHaveLength(1);
      expect(r.st.errors[0]).toContain(`was ended ${status}: its run was ${kind}`);
    });
  });

  describe('while it runs', () => {
    it('canceled by cancelAgentRun, its agent at work: one attempt', async () => {
      const at = latch();
      const r = await rig(make, (ctx) => ctx.run({ model: model(async () => { at.enter(); await at.opened; }), prompt: 'p' } as never));
      const worked = r.worker.runOnce();
      await Promise.race([at.entered, worked]);
      expect(r.st.errors.join()).toBe('');
      await CANCELS[0][1](r.journal);
      at.open();
      await worked;
      await r.endedCancelled(1);
      expect(await r.outcome()).toBe('canceled');
      expect(r.st.errors).toHaveLength(1);
    });

    it('canceled by cancelWorkflowRun, its workflow at work: one attempt', async () => {
      const at = latch();
      const ran: string[] = [];
      const w = workflow().then(step('a', async () => { at.enter(); await at.opened; ran.push('a'); })).then(step('b', async () => { ran.push('b'); }));
      const r = await rig(make, async (ctx) => {
        const gnl = createGnl({ storage: ctx.storage, workflows: { w } } as never) as any;
        const out = await gnl.runWorkflow('w', {}, { runId: ctx.runId, caller: ctx.caller });
        if (out.canceled) throw new Error('stopped half way');
      });
      const worked = r.worker.runOnce();
      await Promise.race([at.entered, worked]);
      expect(r.st.errors.join()).toBe('');
      await CANCELS[1][1](r.journal);
      at.open();
      await worked;
      await r.endedCancelled(1);
      expect(ran).toEqual(['a']);
      expect(await r.outcome()).toBe('canceled');
    });

    it.each(['calls its run after the cancel', 'fails with an error of its own'])('canceled by the cascade of the run it was delegated by; the handler %s: one attempt', async (then) => {
      const at = latch();
      const r = await rig(make, async (ctx) => {
        at.enter(); await at.opened;
        if (then === 'fails with an error of its own') throw new Error('own error');
        await ctx.run({ model: model(), prompt: 'p' } as never);
      });
      await r.store.admission.admit({ ...r.at, runId: 'parent', caller: ann, kind: 'agent', startedBy: 'direct', entityName: 'b' });
      await r.store.admission.admit({ ...r.at, runId: RUN, caller: ann, kind: 'agent', startedBy: 'sub_agent', parentRunId: 'parent', requestRootId: 'parent', familyRootId: 'parent', entityName: 'b' });
      const worked = r.worker.runOnce();
      await Promise.race([at.entered, worked]);
      expect(r.st.errors.join()).toBe('');
      expect(await cancelAgentRun(r.journal, 'parent', { reason: 'stop' })).toEqual({ canceled: true });
      expect(await r.outcome()).toBe('canceled');
      at.open();
      await worked;
      await r.endedCancelled(1);
    });

    it('erased with its person: one attempt, cancelled', async () => {
      const at = latch();
      const r = await rig(make, async (ctx) => { at.enter(); await at.opened; await ctx.run({ model: model(), prompt: 'p' } as never); });
      const worked = r.worker.runOnce();
      await Promise.race([at.entered, worked]);
      expect(r.st.errors.join()).toBe('');
      await purgeResource(r.journal, 'ann');
      at.open();
      await worked;
      await r.endedCancelled(1);
    });
  });

  it('its handler finished although its run was canceled: the job is done, as it did its work', async () => {
    const at = latch();
    const r = await rig(make, async () => { at.enter(); await at.opened; });
    const worked = r.worker.runOnce();
    await Promise.race([at.entered, worked]);
    expect(r.st.errors.join()).toBe('');
    await CANCELS[0][1](r.journal);
    at.open();
    await worked;
    expect(await r.job()).toMatchObject({ status: 'done', attempts: 1 });
  });

  it.each(['canceled', 'erased'] as const)('its handler only called ANOTHER run that is %s: ordinary failures, retried, then a dead letter', async (how) => {
    const r = await rig(make, async (ctx) => { await runDurable({ runId: 'other', journal: toJournal(ctx.journal as never), caller: ctx.caller, model: model(), prompt: 'p' } as never); });
    await r.store.admission.admit({ ...r.at, runId: 'other', caller: ann, kind: 'agent', startedBy: 'direct', entityName: 'b' });
    if (how === 'canceled') expect(await cancelAgentRun(r.journal, 'other')).toEqual({ canceled: true });
    else await purgeRun(r.journal, 'other', undefined, { allowUnfinished: true });
    await r.worker.runOnce();
    expect(await r.job()).toMatchObject({ status: 'pending', attempts: 1 });
    await r.worker.drain();
    expect(await r.job()).toMatchObject({ status: 'failed', attempts: 3 });
    expect(r.st.started).toBe(3);
    expect(r.st.errors).toHaveLength(3);
  });
});

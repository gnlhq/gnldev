// The scheduler and the waker never run a canceled run again. A fire whose run was canceled before the fire entered it (as
// it was born, or as its continuation came due) ends canceled: its workflow does not run, no attempt is spent, and the
// calendar goes on. A run canceled while it waits is not asked by the waker; one that an older version left waiting under
// its cancel is asked once, refused, and not asked again.
//
// ORDER, NOT TIMING: the cancel is made by the runner itself, right before it calls the workflow; a continuation is due at
// once (`retryMs: 0`), and the waker is asked for the waits that no clock decides (`wakeEvented`).
import { describe, it, expect } from 'vitest';
import { createGnl, cancelAgentRun, readRunOutcome, toJournal, type Storage } from '@gnldev/durable';
import { workflow, step, sleep, waitForResume, cancelWorkflowRun, getWorkflowRunStatus } from '@gnldev/workflow';
import { scheduleWorkflow, pollScheduler, listTriggers, createWorkflowWaker, type WorkflowRunner } from '../src/index.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { engineOf } from '../../durable/dist/store/port.js';

const NOTHING = { fired: 0, rescheduled: 0, retrying: 0, waiting: 0, runDeleted: 0, missed: 0, failed: 0, skipped: 0, canceled: 0 };
const ASKED_NONE = { resumed: 0, skipped: 0, busy: 0, errored: 0 };
const CANCELS = [
  ['cancelWorkflowRun', (j: any, id: string) => cancelWorkflowRun(j, id, { reason: 'stop' })],
  ['cancelAgentRun', (j: any, id: string) => cancelAgentRun(j, id, { reason: 'stop' })],
] as const;

async function rig(make: () => Promise<Storage>, w: unknown) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const gnl = createGnl({ storage, workflows: { job: w } } as never) as any;
  const st: { before?: (runId: string) => Promise<unknown> } = {};
  const entries: string[] = [];
  const runner: WorkflowRunner = { runWorkflow: async (name, input, o) => { entries.push(o!.runId!); await st.before?.(o!.runId!); return gnl.runWorkflow(name, input, o); } };
  const poll = () => pollScheduler(journal, runner, Date.now(), { retryMs: 0 } as never);
  /** The trigger went on: pending at a later occurrence, one fire counted, no attempt spent, no error kept. */
  const wentOn = async (due: number) => {
    const [t] = await listTriggers(journal);
    expect(t).toMatchObject({ id: 't', status: 'pending', fireCount: 1, attempts: 0 });
    expect(t!.lastError).toBeUndefined();
    expect(t!.nextRunAt).toBeGreaterThan(due);
    expect(await poll()).toEqual(NOTHING);
    expect((await readRunOutcome(journal, 'sched:t:0'))?.status).toBe('canceled');
  };
  const schedule = async () => { await scheduleWorkflow(journal, { id: 't', name: 'job', every: 3_600_000 } as never, Date.now() - 3_600_000); return (await listTriggers(journal))[0]!.nextRunAt; };
  return { storage, journal, gnl, st, entries, poll, schedule, wentOn };
}

describe.each(STORES)('a canceled run, a fire and the waker — %s', (_name, make) => {
  // A workflow with step boundaries of its own would stop at the first one; a plain one has none, so only the entry can refuse it.
  describe.each(['the engine\'s', 'a plain'] as const)('%s workflow', (kind) => {
    it('its fire\'s run canceled before the fire entered it: the workflow does not run, the fire ends canceled, no attempt spent, and it is not fired again', async () => {
      const ran: string[] = [];
      const work = async () => { ran.push('work'); return 1; };
      const r = await rig(make, kind === 'a plain' ? { build: () => [], run: work } : workflow().then(step('work', work)));
      const due = await r.schedule();
      r.st.before = async (id) => { expect(await cancelAgentRun(r.journal, id, { reason: 'stop' })).toEqual({ canceled: true }); };
      expect(await r.poll()).toEqual({ ...NOTHING, canceled: 1 });
      expect(ran).toEqual([]);
      await r.wentOn(due);
      expect(r.entries).toEqual(['sched:t:0']);
    });
  });

  describe.each(CANCELS)('canceled by %s', (_by, cancel) => {
    const waits = (ran: string[]) => workflow()
      .then(step('first', async () => { ran.push('first'); return 1; }))
      .then(sleep('nap', Date.now() + 3_600_000))
      .then(step('second', async () => { ran.push('second'); return 2; }));

    it.each(['while it waited', 'as its continuation was about to enter it'])('a suspended fire\'s run, %s: canceled once, not rescheduled, no step runs, no attempt spent', async (when) => {
      const ran: string[] = [];
      const r = await rig(make, waits(ran));
      const due = await r.schedule();
      expect(await r.poll()).toEqual({ ...NOTHING, rescheduled: 1, waiting: 1 });
      if (when === 'while it waited') await cancel(r.journal, 'sched:t:0');
      else r.st.before = (id) => cancel(r.journal, id);
      expect(await r.poll()).toEqual({ ...NOTHING, canceled: 1 });
      expect(ran).toEqual(['first']);
      await r.wentOn(due);
      expect(r.entries).toHaveLength(when === 'while it waited' ? 1 : 2);
      expect((await getWorkflowRunStatus(r.journal, 'sched:t:0'))?.status).toBe('canceled');
    });

    it('a run canceled while it waits is not asked by the waker, and nothing is written', async () => {
      const w = workflow().then(waitForResume('ok')).then(step('z', async () => 2));
      const r = await rig(make, w);
      for (const id of ['x', 'open']) await w.runResumable({}, { runId: id, journal: r.journal });
      await cancel(r.journal, 'x');
      const asked: string[] = [];
      const waker = createWorkflowWaker({ journal: r.journal, wakeEvented: true, resume: async (id) => { asked.push(id); return w.runResumable({}, { runId: id, journal: r.journal }); } });
      const ofX = async () => (await everythingButTheAudit(r.storage)).filter((l) => l.includes('run_id=x'));
      const before = await ofX();
      expect(await waker.tick()).toEqual({ ...ASKED_NONE, resumed: 1 });
      expect(await waker.tick()).toMatchObject({ errored: 0 });
      expect(new Set(asked)).toEqual(new Set(['open']));
      expect(await ofX()).toEqual(before);
    });
  });

  it('a canceled run an older version left waiting: the waker asks it once, is refused, reports no error and asks it no more', async () => {
    const ran: string[] = [];
    const w = workflow().then(waitForResume('ok')).then(step('z', async () => { ran.push('z'); return 2; }));
    const r = await rig(make, w);
    await w.runResumable({}, { runId: 'x', journal: r.journal });
    // What that version's general cancel wrote: the flag and the outcome, the workflow's status and its wait as they were.
    const e = engineOf((await scopeOf(r.journal, 'waker-test')).store) as any;
    if (e.family === 'sql') await e.query(`UPDATE ${e.dialect.table('runs')} SET canceled_at = ${e.dialect.storeNow}, outcome = 'canceled' WHERE run_id = $1`, ['x']);
    else await e.coll('runs').updateOne({ run_id: 'x' }, [{ $set: { canceled_at: '$$NOW', outcome: 'canceled', status: 'canceled' } }]);
    expect((await getWorkflowRunStatus(r.journal, 'x'))?.status).toBe('suspended');
    const asked: string[] = []; const errors: unknown[] = [];
    const waker = createWorkflowWaker({ journal: r.journal, wakeEvented: true, onError: (_id, x) => { errors.push(x); }, resume: async (id) => { asked.push(id); return w.runResumable({}, { runId: id, journal: r.journal }, { resume: { ok: 1 } }); } });
    expect(await waker.tick()).toEqual({ ...ASKED_NONE, resumed: 1 });
    expect(await waker.tick()).toEqual(ASKED_NONE);
    expect(asked).toEqual(['x']);
    expect(errors).toEqual([]);
    expect(ran).toEqual([]);
  });
});

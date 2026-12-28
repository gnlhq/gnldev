// What a workflow run says once a step's error ended it (`failed`) or a step limit stopped it (`paused`), on every store
// and through every door: its workflow status, its own row, the counts, and every list by status. The status `failed` is
// written with the ending, whether the run had waited before or not; the wait it was at is closed, so no waker runs a
// failed run again. Running it again is a new attempt that reads as a first one does. An error that ends nothing marks
// nothing. A failed child of a canceled parent keeps `failed`. A paused run reads `suspended` in its row (nobody executes
// it, and it is not over) and leaves that when it goes on, fails or is canceled.
//
// ORDER, NOT TIMING: what a run reads "while it executes" is read while its step waits on a latch.
import { describe, it, expect, vi } from 'vitest';
import { workflow, step, waitFor, waitForResume, cancelWorkflowRun, getWorkflowRunStatus, listWorkflowRuns } from '@gnldev/workflow';
import { createWorkflowWaker } from '../../scheduler/src/index.js';
import { createGnl, toJournal, cancelAgentRun, sweepRuns, previewSweepRuns, RunDrainedError, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { runCounts } from './store/admission/fixture.js';
import { setAgo } from './store/queue/fixture.js';

// The waker comes from the scheduler's source, which imports the built @gnldev/durable: one process holds one copy, so here
// that name is the source these stores are made by.
vi.mock('@gnldev/durable', () => import('../src/index.js'));
vi.mock('@gnldev/durable/contract', () => import('../src/contract.js'));
vi.mock('@gnldev/durable/scheduler-store', () => import('../src/scheduler-store.js'));

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, open, pass: async () => { enter(); await opened; } }; };
const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }), (e: unknown) => e);
const STATUSES = ['suspended', 'paused', 'completed', 'failed', 'canceled', 'forked'] as const;
const DAY = 86_400_000;

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'failed-or-paused');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const ran: string[] = [];
  const st: { act?: (step: string) => Promise<unknown>; ready: boolean } = { ready: false };
  const mark = (id: string) => step(id, async () => { ran.push(id); await st.act?.(id); return id; });
  /** `plain` never waits; `asks` waits for an answer; `polls` waits for a condition a waker asks again. */
  const flows = {
    plain: workflow().then(mark('a')).then(mark('z')),
    asks: workflow().then(mark('a')).then(waitForResume('ok')).then(mark('z')),
    polls: workflow().then(mark('a')).then(waitFor('evt', async () => (st.ready ? { got: 1 } : null))).then(mark('z')),
    three: workflow().then(mark('a')).then(mark('b')).then(mark('c')),
  };
  const gnl = createGnl({ storage, workflows: flows } as never) as any;
  /** Every place that says what the run is. */
  const says = async (id: string) => {
    const row = await runRow(journal, id);
    const s = await getWorkflowRunStatus(journal, id);
    const inWorkflowLists: string[] = [];
    for (const q of STATUSES) if ((await listWorkflowRuns(journal, { status: q })).some((r) => r.runId === id)) inWorkflowLists.push(q);
    const inRunLists: string[] = [];
    for (const q of ['pending', 'running', 'suspended', 'failed', 'completed', 'canceled'] as const) if ((await storage.runs.listRuns({ status: q, limit: 50 } as never)).items.some((r) => r.runId === id)) inRunLists.push(q);
    return {
      outcome: row?.outcome, row: row?.status, ended: typeof row?.ended_at === 'number', workflow: s?.status, at: s?.stepId, waitId: s?.waitId,
      listed: (await storage.runs.listRuns({ limit: 50 } as never)).items.find((r) => r.runId === id)?.status, inRunLists, inWorkflowLists,
    };
  };
  const waits = async (id: string) => (await everything(journal)).filter((l) => l.startsWith('run_waits|') && l.includes(`run_id=${id} `)).map((l) => /state=(\w+)/.exec(l)![1]);
  const waker = (resumed: string[], name: keyof typeof flows) => createWorkflowWaker({ journal, wakeEvented: true, onError: () => {}, resume: (id: string) => { resumed.push(id); return flows[name].runResumable({}, { runId: id, journal }); } } as never);
  return { storage, journal, store, org, ran, st, flows, gnl, says, waits, waker };
}
type Rig = Awaited<ReturnType<typeof rig>>;
type Flow = keyof Rig['flows'];
type Door = 'run' | 'runResumable' | 'gnl.runWorkflow';
const DOORS: Door[] = ['run', 'runResumable', 'gnl.runWorkflow'];
const go = (r: Rig, door: Door, flow: Flow, id = 'x', o: Record<string, unknown> = {}): Promise<unknown> => (door === 'run' ? r.flows[flow].run({}, { runId: id, journal: r.journal })
  : door === 'runResumable' ? r.flows[flow].runResumable({}, { runId: id, journal: r.journal }, o as never) : r.gnl.runWorkflow(flow, {}, { runId: id, ...o }));

const FAILED = { outcome: 'failed', row: 'failed', ended: true, workflow: 'failed', at: undefined, waitId: undefined, listed: 'failed', inRunLists: ['failed'], inWorkflowLists: ['failed'] };
const COMPLETED = { outcome: 'completed', row: 'completed', ended: true, workflow: 'completed', at: undefined, waitId: undefined, listed: 'completed', inRunLists: ['completed'], inWorkflowLists: ['completed'] };
const EXECUTING = { outcome: 'running', row: 'running', ended: false, workflow: undefined, at: undefined, waitId: undefined, listed: 'running', inRunLists: ['running'], inWorkflowLists: [] };
const PAUSED = (at: string) => ({ outcome: 'running', row: 'suspended', ended: false, workflow: 'paused', at, waitId: undefined, listed: 'suspended', inRunLists: ['suspended'], inWorkflowLists: ['paused'] });
const declines = async (id: string) => { if (id === 'z') throw new Error('declined'); };

/** How run `x` came to its failure at step `z`: the flow, whether it had waited, and the call that ended it. */
const FAILURES: Array<[string, { flow: Flow; waited: boolean; doors: Door[]; fail(r: Rig, door: Door): Promise<unknown> }]> = [
  ['that never waited', { flow: 'plain', waited: false, doors: DOORS, fail: (r, door) => go(r, door, 'plain') }],
  ['answered after a wait', { flow: 'asks', waited: true, doors: ['runResumable', 'gnl.runWorkflow'], async fail(r, door) {
    await go(r, door, 'asks');
    expect(await r.says('x')).toMatchObject({ row: 'suspended', workflow: 'suspended', at: 'ok', waitId: 'ok' });
    return go(r, door, 'asks', 'x', { resume: { ok: 1 } });
  } }],
  ['called again after its condition was met', { flow: 'polls', waited: true, doors: ['runResumable', 'gnl.runWorkflow'], async fail(r, door) {
    await go(r, door, 'polls');
    expect(await r.says('x')).toMatchObject({ row: 'suspended', workflow: 'suspended', at: 'evt' });
    r.st.ready = true;
    return go(r, door, 'polls');
  } }],
];

describe.each(STORES)('a workflow run that failed or was paused — %s', (_name, make) => {
  for (const [how, f] of FAILURES) {
    describe.each(f.doors)(`a run ${how}, failed through %s`, (door) => {
      const failed = async () => {
        const r = await rig(make);
        r.st.act = declines;
        expect(await caught(f.fail(r, door))).toMatchObject({ message: 'declined' });
        return r;
      };

      it('its status, its row, the counts and every list say failed; its wait is closed; no waker runs it again', async () => {
        const r = await failed();
        expect(await r.says('x')).toEqual(FAILED);
        expect(await runCounts(r.store, r.org)).toEqual({ failed: 1 });
        expect(await r.waits('x')).toEqual(f.waited ? ['woken'] : []);
        const before = await everything(r.journal);
        const resumed: string[] = [];
        const waker = r.waker(resumed, f.flow);
        for (let i = 0; i < 4; i++) expect(await waker.tick(Date.now() + 365 * DAY)).toEqual({ resumed: 0, skipped: 0, busy: 0, errored: 0 });
        expect(resumed).toEqual([]);
        expect(await everything(r.journal)).toEqual(before);
      });

      describe.each(f.waited ? (['runResumable', 'gnl.runWorkflow'] as const) : DOORS)('run again through %s', (again) => {
        it.each(['completed', 'failed', 'canceled'] as const)('it is a new attempt that reads as a first one while it executes, then ends %s; no finished step runs twice', async (end) => {
          const r = await failed();
          const epoch = (await runRow(r.journal, 'x'))!.attempt_epoch as number;
          // The reading of a first attempt, to compare with.
          const other = await rig(make);
          const first = latch();
          other.st.act = async (id) => { if (id === 'z') await first.pass(); };
          const p1 = caught(go(other, again, 'plain'));
          await first.entered;
          const reads = await other.says('x');
          first.open();
          await p1;
          expect(reads).toEqual(EXECUTING);

          r.ran.length = 0;
          const g = latch();
          r.st.act = async (id) => { if (id === 'z') { await g.pass(); if (end === 'failed') throw new Error('declined again'); } };
          const p = caught(go(r, again, f.flow));
          await g.entered;
          expect(await r.says('x')).toEqual(reads);
          expect(await runCounts(r.store, r.org)).toEqual({ running: 1 });
          expect((await runRow(r.journal, 'x'))!.attempt_epoch).toBe(epoch + 1);
          if (end === 'canceled') expect(await cancelWorkflowRun(r.journal, 'x', { reason: 'stop' })).toBe(true);
          g.open();
          const got = await p;
          expect(r.ran).toEqual(['z']);
          if (end === 'completed') { expect(got).toHaveProperty('answered'); expect(await r.says('x')).toEqual(COMPLETED); }
          if (end === 'failed') { expect(got).toMatchObject({ message: 'declined again' }); expect(await r.says('x')).toEqual(FAILED); }
          if (end === 'canceled') expect(await r.says('x')).toMatchObject({ outcome: 'canceled', row: 'canceled', workflow: 'canceled', inRunLists: ['canceled'], inWorkflowLists: ['canceled'] });
          expect(await runCounts(r.store, r.org)).toEqual({ [end]: 1 });
          expect(await r.waits('x')).toEqual(f.waited ? ['woken'] : []);
        });
      });

      it('an error that ends nothing (a drain) at the same step marks nothing: not failed anywhere, and called again it completes', async () => {
        const r = await rig(make);
        r.st.act = async (id) => { if (id === 'z') throw new RunDrainedError('x'); };
        expect(await caught(f.fail(r, door))).toBeInstanceOf(RunDrainedError);
        const now = await r.says('x');
        expect(now).toMatchObject({ outcome: 'running', ended: false });
        expect([now.row, now.listed, now.workflow, ...now.inRunLists, ...now.inWorkflowLists]).not.toContain('failed');
        r.st.act = undefined;
        await go(r, f.waited && door === 'run' ? 'runResumable' : door, f.flow);
        expect(await r.says('x')).toEqual(COMPLETED);
        expect(await runCounts(r.store, r.org)).toEqual({ completed: 1 });
      });
    });
  }

  it('a run its waker wakes and whose next step fails ends failed there: later ticks do not touch it, though its condition holds', async () => {
    const r = await rig(make);
    await go(r, 'runResumable', 'polls');
    r.st.act = declines;
    const resumed: string[] = [];
    const waker = r.waker(resumed, 'polls');
    await waker.tick();
    expect(await r.says('x')).toMatchObject({ row: 'suspended', workflow: 'suspended' });
    r.st.ready = true;
    expect(await waker.tick()).toMatchObject({ resumed: 1, errored: 1 });
    expect(await r.says('x')).toEqual(FAILED);
    const before = await everything(r.journal);
    const calls = resumed.length;
    for (let i = 0; i < 4; i++) expect(await waker.tick(Date.now() + 365 * DAY)).toEqual({ resumed: 0, skipped: 0, busy: 0, errored: 0 });
    expect(resumed).toHaveLength(calls);
    expect(r.ran).toEqual(['a', 'z']);
    expect(await everything(r.journal)).toEqual(before);
  });

  describe.each(FAILURES.map(([how, f]) => [how, f] as const))('a delegated run %s and failed, under a parent that is then canceled', (_how, f) => {
    /** `x` is the workflow run `boss` delegated and waits for; it fails; then `boss` is canceled. */
    async function family(shape?: (r: Rig) => Promise<void>) {
      const r = await rig(make);
      const born = (runId: string, more: object) => r.store.admission.admit({ orgId: r.org, runId, caller: { kind: 'unknown' }, ...more } as never);
      await born('boss', { kind: 'agent', entityName: 'b', startedBy: 'direct' });
      await born('x', { kind: 'workflow', entityName: f.flow, startedBy: 'sub_agent', parentRunId: 'boss', requestRootId: 'boss', familyRootId: 'boss' });
      r.st.act = declines;
      expect(await caught(f.fail(r, 'runResumable'))).toMatchObject({ message: 'declined' });
      expect(await r.says('x')).toEqual(FAILED);
      await shape?.(r);
      expect(await cancelAgentRun(r.journal, 'boss', { reason: 'stop' })).toEqual({ canceled: true });
      expect(await runRow(r.journal, 'x'), 'the cancel reached it').toMatchObject({ canceled_by: 'parent' });
      return r;
    }

    it('keeps failed everywhere, its wait closed; it is not entered again', async () => {
      const r = await family();
      expect(await r.says('x')).toEqual(FAILED);
      expect(await r.waits('x')).toEqual(f.waited ? ['woken'] : []);
      expect(await runCounts(r.store, r.org)).toEqual({ canceled: 1, failed: 1 });
      r.ran.length = 0;
      expect(await caught(go(r, 'runResumable', f.flow))).toMatchObject({ code: 'run_canceled' });
      expect(r.ran).toEqual([]);
      expect(await r.says('x')).toEqual(FAILED);
    });

    it('one 0.19 left without a workflow status (it wrote none for a failure) is given failed, not canceled', async () => {
      const r = await family(async (x) => {
        const e = engineOf(x.store);
        if (e.family === 'sql') await (e as SqlEngine).query(`UPDATE ${(e as SqlEngine).dialect.table('runs')} SET wf_status = NULL WHERE org_id = $1 AND run_id = $2`, [x.org, 'x']);
        else await (e as MongoEngine).coll('runs').updateOne({ org_id: x.org, run_id: 'x' }, { $set: { wf_status: null } });
        expect((await x.says('x')).workflow).toBeUndefined();
      });
      expect(await r.says('x')).toEqual(FAILED);
    });
  });

  describe('a run stopped by maxSteps', () => {
    const paused = async (door: 'runResumable' | 'gnl.runWorkflow' = 'runResumable') => {
      const r = await rig(make);
      const got = await go(r, door, 'three', 'x', { maxSteps: 1 });
      if (door === 'runResumable') expect(got).toEqual({ status: 'paused', stepId: 'b', partial: 'a' });
      else expect(got).toMatchObject({ runId: 'x', paused: true, suspended: false, canceled: false, stepId: 'b' });
      expect(r.ran).toEqual(['a']);
      return r;
    };

    it.each(['runResumable', 'gnl.runWorkflow'] as const)('through %s: paused at the step that runs next, suspended in its row and in the counts, with no wait; no waker touches it', async (door) => {
      const r = await paused(door);
      expect(await r.says('x')).toEqual(PAUSED('b'));
      expect(await runCounts(r.store, r.org)).toEqual({ suspended: 1 });
      expect(await r.waits('x')).toEqual([]);
      const before = await everything(r.journal);
      const resumed: string[] = [];
      const waker = r.waker(resumed, 'three');
      for (let i = 0; i < 4; i++) await waker.tick(Date.now() + 365 * DAY);
      expect(resumed).toEqual([]);
      expect(await everything(r.journal)).toEqual(before);
    });

    it.each(DOORS)('continued through %s: it reads as an executing run, then completed; the counts move with it', async (door) => {
      const r = await paused();
      const g = latch();
      r.st.act = async (id) => { if (id === 'b') await g.pass(); };
      const p = go(r, door, 'three');
      await g.entered;
      expect(await r.says('x')).toEqual(EXECUTING);
      expect(await runCounts(r.store, r.org)).toEqual({ running: 1 });
      g.open();
      await p;
      expect(r.ran).toEqual(['a', 'b', 'c']);
      expect(await r.says('x')).toEqual(COMPLETED);
      expect(await runCounts(r.store, r.org)).toEqual({ completed: 1 });
      // A step limit over the ended run: its recorded result, and not one column written of its status.
      expect(await go(r, 'runResumable', 'three', 'x', { maxSteps: 1 })).toEqual({ status: 'completed', output: 'c' });
      expect(await r.says('x')).toEqual(COMPLETED);
    });

    it('paused a second time, further on: one suspension in all, and it still completes', async () => {
      const r = await paused();
      expect(await go(r, 'runResumable', 'three', 'x', { maxSteps: 2 })).toEqual({ status: 'paused', stepId: 'c', partial: 'b' });
      expect(await go(r, 'runResumable', 'three', 'x', { maxSteps: 2 })).toEqual({ status: 'paused', stepId: 'c', partial: 'b' });
      expect(await r.says('x')).toEqual(PAUSED('c'));
      expect(await runCounts(r.store, r.org)).toEqual({ suspended: 1 });
      await go(r, 'runResumable', 'three');
      expect(r.ran).toEqual(['a', 'b', 'c']);
      expect(await runCounts(r.store, r.org)).toEqual({ completed: 1 });
    });

    it('failed after it: failed, no longer paused; paused again from there, it is not failed', async () => {
      const r = await paused();
      r.st.act = async (id) => { if (id === 'b') throw new Error('declined'); };
      expect(await caught(go(r, 'runResumable', 'three'))).toMatchObject({ message: 'declined' });
      expect(await r.says('x')).toEqual(FAILED);
      expect(await runCounts(r.store, r.org)).toEqual({ failed: 1 });
      r.st.act = undefined;
      expect(await go(r, 'runResumable', 'three', 'x', { maxSteps: 1 })).toMatchObject({ status: 'paused', stepId: 'b' });
      expect(await r.says('x')).toEqual(PAUSED('b'));
      expect(await runCounts(r.store, r.org)).toEqual({ suspended: 1 });
    });

    it.each([
      ['cancelWorkflowRun', (r: Rig) => cancelWorkflowRun(r.journal, 'x', { reason: 'stop' }), true],
      ['cancelAgentRun', (r: Rig) => cancelAgentRun(r.journal, 'x', { reason: 'stop' }), { canceled: true }],
    ] as const)('canceled by %s: canceled everywhere, the step it stood at kept; it is not continued', async (_by, cancel, answer) => {
      const r = await paused();
      expect(await cancel(r)).toEqual(answer);
      expect(await r.says('x')).toMatchObject({ outcome: 'canceled', row: 'canceled', workflow: 'canceled', at: 'b', inRunLists: ['canceled'], inWorkflowLists: ['canceled'] });
      expect(await runCounts(r.store, r.org)).toEqual({ canceled: 1 });
      expect(await caught(go(r, 'runResumable', 'three', 'x', { maxSteps: 1 }))).toMatchObject({ code: 'run_canceled' });
      expect(r.ran).toEqual(['a']);
    });

    it('over a run that waits: a limit it does not pass the wait with leaves the wait; past the wait, the wait is closed and the run is paused', async () => {
      const r = await rig(make);
      await go(r, 'runResumable', 'asks');
      expect(await go(r, 'runResumable', 'asks', 'x', { maxSteps: 1 })).toMatchObject({ status: 'suspended', stepId: 'ok' });
      expect(await r.says('x')).toMatchObject({ row: 'suspended', workflow: 'suspended', at: 'ok', waitId: 'ok' });
      expect(await r.waits('x')).toEqual(['waiting']);
      expect(await go(r, 'runResumable', 'asks', 'x', { maxSteps: 2, resume: { ok: 1 } })).toMatchObject({ status: 'paused', stepId: 'z' });
      expect(await r.says('x')).toEqual(PAUSED('z'));
      expect(await r.waits('x')).toEqual(['woken']);
      expect(await runCounts(r.store, r.org)).toEqual({ suspended: 1 });
      await go(r, 'runResumable', 'asks');
      expect(await r.says('x')).toEqual(COMPLETED);
      expect(await runCounts(r.store, r.org)).toEqual({ completed: 1 });
    });

    it('the retention sweep keeps it, however old, and says so; it goes only on the caller\'s word', async () => {
      const r = await paused();
      for (const c of ['last_activity_at', 'created_at', 'admitted_at']) await setAgo(r.store, 'runs', { org_id: r.org, run_id: 'x' }, c, 40 * DAY);
      const before = await everything(r.journal);
      const said = await previewSweepRuns(r.journal, { olderThanMs: 30 * DAY });
      expect(said).toMatchObject({ wouldPurge: [], keptSuspended: 1, keptUnfinished: 0 });
      expect(said.waitingRuns.map((w) => w.runId)).toEqual(['x']);
      expect(await sweepRuns(r.journal, { olderThanMs: 30 * DAY })).toMatchObject({ purged: [], keptSuspended: 1 });
      expect(await everything(r.journal)).toEqual(before);
      expect(await sweepRuns(r.journal, { olderThanMs: 30 * DAY, keepSuspended: false } as never)).toMatchObject({ purged: ['x'] });
      expect(await r.says('x')).toMatchObject({ row: undefined, workflow: undefined });
    });
  });
});

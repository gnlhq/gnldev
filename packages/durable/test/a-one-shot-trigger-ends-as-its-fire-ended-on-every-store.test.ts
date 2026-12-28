// How a one-shot (`at`) trigger ends, on every store: as its one fire ended. `done` when the run completed, `canceled` when
// the run was canceled, `failed` when the fire was given up (its process kept stopping), its run was deleted, or its
// attempts ran out; the last two kinds say why in `lastError`. A calendar trigger goes on after each of them but the last.
//
// THE WORK IS NOT DONE TWICE: boot code registers its one-shots at every start, and a retention sweep deletes the ended
// ones. Whatever the order and the horizons of the sweeps, registering again never fires a one-shot whose fire was born,
// except one whose attempts ran out: every attempt of it is known to have failed, so once swept it is a new trigger.
//
// ORDER, NOT TIMING: a fire is "under way" while its runner waits on a latch; old times are written on the rows.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import { createGnl, toJournal, cancelAgentRun, purgeResource, type Storage } from '../src/index.js';
import { schedulerOf } from '../src/scheduler-store.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import { scheduleWorkflow, pollScheduler, listTriggers, pauseTrigger, resumeTrigger, type WorkflowRunner } from '../../scheduler/src/index.js';
import { STORES } from './cancel-test-stores.js';
import { rowOf } from './store/admission/fixture.js';
import { ageRows, setAgo } from './store/queue/fixture.js';

// One process holds one copy of @gnldev/durable: here the scheduler's source gets the source these stores are made by.
vi.mock('@gnldev/durable', () => import('../src/index.js'));
vi.mock('@gnldev/durable/contract', () => import('../src/contract.js'));
vi.mock('@gnldev/durable/scheduler-store', () => import('../src/scheduler-store.js'));
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterAll(() => { vi.restoreAllMocks(); });

const HOUR = 3_600_000;
const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, open, pass: async () => { enter(); await opened; } }; };

type Ending = 'completed' | 'canceled' | 'given up' | 'run deleted' | 'attempts spent';
const ENDINGS: Ending[] = ['completed', 'canceled', 'given up', 'run deleted', 'attempts spent'];
const STATUS: Record<Ending, string> = { completed: 'done', canceled: 'canceled', 'given up': 'failed', 'run deleted': 'failed', 'attempts spent': 'failed' };
const SAYS: Record<Ending, RegExp | undefined> = {
  completed: undefined, canceled: /^the fire's run was canceled$/, 'given up': /^the fire was given up after more than 1 entries/,
  'run deleted': /^the fire's run was deleted \(run_deleted\).*whether it did its work is not known$/, 'attempts spent': /^declined$/,
};

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'one-shot-endings');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const sched = schedulerOf(journal, 'one-shot-endings');
  const fires: string[] = [];
  const st: { act?: (runId: string) => Promise<unknown> } = {};
  const work = workflow().then(step('work', async (_i: unknown, ctx: { runId: string }) => { fires.push(ctx.runId); await st.act?.(ctx.runId); return 'ok'; })).then(step('after', async () => 'after'));
  const gnl = createGnl({ storage, workflows: { work } } as never) as unknown as WorkflowRunner;
  const poll = () => pollScheduler(journal, gnl);
  const at = Date.now() - 50 * HOUR;
  /** What boot code does at every start. */
  const register = (kind: 'at' | 'every' = 'at') => scheduleWorkflow(journal, { id: 't', name: 'work', resourceId: 'ann', maxAttempts: 1, ...(kind === 'at' ? { at } : { every: 24 * HOUR }) });
  const info = async () => (await listTriggers(journal)).find((t) => t.id === 't' || t.id.endsWith(':t'));
  const row = () => rowOf(store, 'triggers', { org_id: org, trigger_id: 't' }, { status: 'text', last_error: 'text', attempts: 'int', fire_count: 'int', finished_at: 'time' });
  const due = () => setAgo(store, 'triggers', { org_id: org, trigger_id: 't' }, 'next_run_at', 1000);
  /** Fires the registered trigger once and brings that fire to its ending. */
  async function end(how: Ending): Promise<void> {
    await due();
    if (how === 'completed') { expect(await poll()).toMatchObject({ fired: 1 }); return; }
    if (how === 'canceled') {
      st.act = async (id) => { expect(await cancelAgentRun(journal, id, { reason: 'stop' })).toEqual({ canceled: true }); };
      expect(await poll()).toMatchObject({ fired: 0, canceled: 1, failed: 0 });
    } else if (how === 'attempts spent') {
      st.act = async () => { throw new Error('declined'); };
      expect(await poll()).toMatchObject({ fired: 0, failed: 1 });
    } else {
      // The process stops while the fire is under way: its hold is let go, and the next poll finds the fire born and entered.
      const g = latch();
      st.act = async () => { await g.pass(); };
      const first = poll();
      await g.entered;
      const ref = { orgId: org, ownerKey: 'ann', triggerId: 't' };
      const seen = await sched.readTrigger(ref);
      expect(await sched.releaseFireHold({ ref })).toBe('released');
      if (how === 'given up') { await due(); expect(await poll()).toMatchObject({ fired: 0, failed: 1 }); } else {
        const { runId } = { runId: fires.at(-1)! };
        const h = await sched.holdFire({ ref, seen: (await sched.readTrigger(ref))!.seen, slotAt: seen!.slotMs!, resumeAt: seen!.resumeAtMs, ttlMs: 60_000 });
        expect(await sched.commitFire({ ref, token: h!.token, seen: (await sched.readTrigger(ref))!.seen, outcome: { kind: 'run-deleted' } }), runId).toMatchObject({ kind: 'committed', as: 'run-deleted' });
      }
      g.open();
      await first; // its own commit comes too late, and changes nothing
    }
    st.act = undefined;
  }
  const age = (ms: number) => ageRows(store, 'triggers', { org_id: org }, 'finished_at', ms);
  const sweep = (o: { doneHorizonMs?: number; failedHorizonMs?: number }) => sched.sweepTriggers({ orgId: org, ...o });
  return { storage, journal, store, org, sched, fires, st, poll, register, info, row, end, age, sweep, due };
}

describe.each(STORES)('how a one-shot trigger ends — %s', (_name, make) => {
  it.each(ENDINGS)('%s: the status, the reason, one fire; polled, resumed or registered again it does not fire', async (how) => {
    const r = await rig(make);
    await r.register();
    await r.end(how);
    const t = (await r.info())!;
    expect(t.status).toBe(STATUS[how]);
    if (SAYS[how]) expect(t.lastError).toMatch(SAYS[how]!); else expect(t.lastError).toBeUndefined();
    expect(typeof (await r.row())!.finished_at).toBe('number');
    expect(r.fires).toHaveLength(1);
    for (const _start of [1, 2]) {
      await r.register();
      expect(await pauseTrigger(r.journal, { id: 't', resourceId: 'ann' })).toBe(false);
      expect(await resumeTrigger(r.journal, { id: 't', resourceId: 'ann' })).toBe(false);
      expect(await r.poll()).toEqual({ fired: 0, rescheduled: 0, retrying: 0, waiting: 0, runDeleted: 0, missed: 0, failed: 0, skipped: 0, canceled: 0 });
    }
    expect(await r.info()).toMatchObject({ status: STATUS[how] });
    expect(r.fires).toHaveLength(1);
  });

  it('its run really deleted after a failed attempt: failed, and it says the run was deleted, not that it was canceled', async () => {
    const r = await rig(make);
    await scheduleWorkflow(r.journal, { id: 't', name: 'work', resourceId: 'ann', at: Date.now() - 1000 });
    r.st.act = async () => { throw new Error('declined'); };
    expect(await r.poll()).toMatchObject({ rescheduled: 1, retrying: 1, waiting: 0, runDeleted: 0, missed: 0 });
    await purgeResource(r.journal, 'ann');
    r.st.act = undefined;
    await r.due();
    expect(await r.poll()).toMatchObject({ fired: 0, failed: 1, canceled: 0 });
    expect(await r.info()).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/run was deleted \(run_deleted\)/) });
    expect(r.fires).toHaveLength(1);
  });

  it('why a calendar trigger did not finish this time is counted by its own name, and `rescheduled` is their sum', async () => {
    const none = { fired: 0, rescheduled: 1, retrying: 0, waiting: 0, runDeleted: 0, missed: 0, failed: 0, skipped: 0, canceled: 0 };
    const every = (r: Awaited<ReturnType<typeof rig>>, more = {}) => scheduleWorkflow(r.journal, { id: 't', name: 'work', resourceId: 'ann', every: 24 * HOUR, ...more } as never);
    const threw = await rig(make);
    await every(threw);
    await threw.due();
    threw.st.act = async () => { throw new Error('declined'); };
    expect(await threw.poll()).toEqual({ ...none, retrying: 1 });
    await purgeResource(threw.journal, 'ann');
    await threw.due();
    expect(await threw.poll()).toEqual({ ...none, runDeleted: 1 });

    const missed = await rig(make);
    await every(missed, { misfire: 'none' });
    await setAgo(missed.store, 'triggers', { org_id: missed.org, trigger_id: 't' }, 'next_run_at', 50 * HOUR);
    expect(await missed.poll()).toEqual({ ...none, missed: 1 });
    expect(missed.fires).toEqual([]);

    const waits = await rig(make);
    await every(waits);
    await waits.due();
    const runner: WorkflowRunner = { runWorkflow: async (_n, _i, o) => ({ runId: o!.runId!, suspended: true }) };
    expect(await pollScheduler(waits.journal, runner)).toEqual({ ...none, waiting: 1 });
  });

  it('canceled while the trigger is paused: it ends canceled, it is not left paused', async () => {
    const r = await rig(make);
    await r.register();
    await r.due();
    r.st.act = async (id) => { expect(await pauseTrigger(r.journal, { id: 't', resourceId: 'ann' })).toBe(true); await cancelAgentRun(r.journal, id); };
    await r.poll();
    expect(await r.info()).toMatchObject({ status: 'canceled' });
  });

  describe('swept and registered again', () => {
    /** Each pass: the ended trigger grows older, one sweep, then a start of the process (register, poll). */
    type Pass = { olderBy: number; done?: number; failed?: number };
    const PASSES: Array<[string, Pass[]]> = [
      ['failed only, no done horizon ever', [{ olderBy: 2, failed: 1 }, { olderBy: 40, failed: 1 }]],
      ['failed only, a horizon of 0', [{ olderBy: 0, failed: 0 }, { olderBy: 5, failed: 0 }]],
      ['done first, then failed', [{ olderBy: 2, done: 10 }, { olderBy: 0, failed: 1 }, { olderBy: 12, failed: 1 }, { olderBy: 0, done: 10 }]],
      ['failed first, then done', [{ olderBy: 2, failed: 1 }, { olderBy: 0, done: 10 }, { olderBy: 12, done: 10 }, { olderBy: 0, failed: 1 }]],
      ['both at once, the failed one shorter', [{ olderBy: 2, done: 10, failed: 1 }, { olderBy: 12, done: 10, failed: 1 }]],
      ['both at once, the done one shorter', [{ olderBy: 2, done: 1, failed: 10 }, { olderBy: 12, done: 1, failed: 10 }]],
      ['a long done horizon, then a shorter one', [{ olderBy: 12, done: 30, failed: 1 }, { olderBy: 0, done: 2 }, { olderBy: 0, failed: 1 }]],
      ['done only', [{ olderBy: 2, done: 1 }, { olderBy: 40, done: 1 }]],
    ];
    const sweepAll = async (r: Awaited<ReturnType<typeof rig>>, passes: Pass[], atEach?: (p: Pass, swept: boolean) => void) => {
      for (const p of passes) {
        if (p.olderBy) await r.age(p.olderBy * HOUR);
        await r.sweep({ ...(p.done !== undefined ? { doneHorizonMs: p.done * HOUR } : {}), ...(p.failed !== undefined ? { failedHorizonMs: p.failed * HOUR } : {}) });
        atEach?.(p, (await r.row()) === undefined);
        await r.register();
        await r.poll();
      }
    };

    it.each(ENDINGS.filter((e) => e !== 'attempts spent').flatMap((e) => PASSES.map(([order, passes]) => [e, order, passes] as const)))('%s; %s: it never fires again', async (how, _order, passes) => {
      const r = await rig(make);
      await r.register();
      await r.end(how);
      await sweepAll(r, passes);
      expect(r.fires).toHaveLength(1);
      expect(['done', STATUS[how]]).toContain((await r.info())!.status);
    });

    it('attempts spent, swept with no done horizon ever: the name is forgotten, and the same registration is a new trigger that fires', async () => {
      const r = await rig(make);
      await r.register();
      await r.end('attempts spent');
      const swept: boolean[] = [];
      await sweepAll(r, [{ olderBy: 2, failed: 1 }], (_p, s) => swept.push(s));
      expect(swept).toEqual([true]);
      expect(r.fires).toHaveLength(2);
      expect(new Set(r.fires).size, 'under a run id of its own').toBe(2);
      expect(await r.info()).toMatchObject({ status: 'done' });
    });

    it('attempts spent, once a done horizon the one-shot is older than was swept with: written done, it fires nothing', async () => {
      const r = await rig(make);
      await r.register();
      await r.end('attempts spent');
      await sweepAll(r, [{ olderBy: 2, done: 10, failed: 1 }]);
      expect(r.fires).toHaveLength(1);
      expect(await r.info()).toMatchObject({ status: 'done' });
    });

    it('given up or its run deleted, never swept past a done horizon: the row stays, with its reason, however old', async () => {
      for (const how of ['given up', 'run deleted'] as const) {
        const r = await rig(make);
        await r.register();
        await r.end(how);
        await r.age(400 * HOUR);
        expect(await r.sweep({ failedHorizonMs: 0 })).toBe(0);
        expect((await r.info())!.lastError).toMatch(SAYS[how]!);
        // …and does not lower the floor for the late one-shots of other names.
        await scheduleWorkflow(r.journal, { id: 'late', name: 'work', resourceId: 'ann', at: Date.now() - 50 * HOUR });
        expect(await r.poll()).toMatchObject({ fired: 1 });
      }
    });
  });

  it.each(ENDINGS)('a calendar trigger after a fire that ended %s: it goes on with its next occurrence, unless its attempts ran out', async (how) => {
    const r = await rig(make);
    await r.register('every');
    await r.end(how);
    const t = (await r.info())!;
    if (how === 'attempts spent') { expect(t).toMatchObject({ status: 'failed', lastError: 'declined' }); return; }
    expect(t).toMatchObject({ status: 'pending', attempts: 0, fireCount: 1 });
    expect(t.lastError).toBeUndefined();
    if (how === 'canceled' || how === 'run deleted') expect((await r.row())!.last_error).toMatch(/; the calendar goes on$/);
    expect(await r.sweep({ doneHorizonMs: HOUR, failedHorizonMs: 0 })).toBe(0);
    await r.due();
    expect(await r.poll()).toMatchObject({ fired: 1 });
    expect(r.fires).toHaveLength(2);
    expect(new Set(r.fires).size).toBe(2);
  });
});

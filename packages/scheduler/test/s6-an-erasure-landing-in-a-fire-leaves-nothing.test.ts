// CONFORMANCE (was: the known limits of the key-value phase, round 6 verifier F-1, F-2). CHANGELOG 0.18 ("A refused trigger and a
// refused detached launch back off"): "The new tables in this release close all of it: a birth and every record a worker writes become
// writes of the job/trigger row, which an erasure deletes first." So the cases assert the OPPOSITE of the old limits: an erasure
// (of a person or an organization) landing inside a fire leaves nothing that names the person or the organization.
//   after-freeze: the erasure lands right after the fire's freeze (the hold) and before its birth: no run is born, the body never runs.
//   fail / budget-skip: the erasure lands right before the fire's outcome is committed: the outcome is not written back.
// Erasure goes through the real entry points (`eraseSubject` / `purgeOrganization`) and the rows are read raw from every table.
// REAL time: the store's clock (SQLite `julianday('now')`, Postgres `clock_timestamp()`) judges a trigger due and fake timers cannot steer it,
// so the trigger is registered already due and the scheduler polls on real timers; the cell waits on events (the erasure returned, the fire ended).
// SQLite always, Postgres when GNL_PG_URL is set.
import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import { toJournal, endDrain, eraseSubject, purgeOrganization, withOrgStorage } from '@gnldev/durable';
import { user } from '@gnldev/durable/contract';
import { scheduleWorkflow, createScheduler, triggerEraser, type ScheduleSpec } from '../src/index.js';
import { places, closePlaces, settled } from './s3-places.js';
import { SLOT, runnerOf, warnLines } from './s4-h.js';
// The built package's module: the one instance the test's `@gnldev/durable` imports share.
import { scopeOf } from '../../durable/dist/store-scope.js';

afterAll(async () => { await closePlaces(); endDrain(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Mode = 'after-freeze' | 'fail' | 'budget-skip';
const CELLS: Array<[string, Mode, 'person' | 'org']> = [
  ['an erasure landing after a fire\'s freeze and before its birth stops the fire: no run is born, the body never runs, no row names the person (person)', 'after-freeze', 'person'],
  ['an erasure landing after a fire\'s freeze and before its birth stops the fire: no run is born, the body never runs, no row names the organization (organization)', 'after-freeze', 'org'],
  ['an erasure landing before the fail outcome of a fire is committed is not written back: no row names the person (person)', 'fail', 'person'],
  ['an erasure landing before the fail outcome of a fire is committed is not written back: no row names the organization (organization)', 'fail', 'org'],
  ['an erasure landing before the budget-skip outcome of a fire is committed is not written back: no row names the person (person)', 'budget-skip', 'person'],
  ['an erasure landing before the budget-skip outcome of a fire is committed is not written back: no row names the organization (organization)', 'budget-skip', 'org'],
];

describe.each(places)('s6 an erasure landing in a fire leaves nothing (%s)', (_kind, mk) => {
  it.each(CELLS)('%s', { timeout: 240_000 }, async (_name, mode, who) => {
    const place = await mk();
    let stop = () => {};
    const needle = who === 'person' ? 'alice' : 'acme';
    try {
      warnLines();
      await (place.open() as any).upgrade();
      await scheduleWorkflow(toJournal(place.open().runs), { id: 'pa', name: 'wf', every: SLOT, maxAttempts: mode === 'fail' ? 1 : 3, caller: user('alice', 'acme') } as ScheduleSpec, Date.now() - SLOT - 1_000);
      await place.release();
      const s: any = place.open();
      const other: any = place.open();
      const eraser = [triggerEraser(toJournal(other.runs))];
      const erase = async () => { who === 'person' ? await eraseSubject(other, 'alice', { orgId: 'acme', erasers: eraser }) : await purgeOrganization(other, 'acme', { erasers: eraser }); };
      const real = toJournal(s.runs) as any;
      // `begun` guards the landing (one erasure); `done` is set only once the erasure has RETURNED and the dump after it is taken.
      let begun = false; let done = false; let afterErasure: string[] = []; let beforeErasure: string[] = [];
      // The erasure runs inside the scheduler's state CAS, as ONE operation for `advance`: no fake time passes while it runs, so
      // the cell cannot run out of fake time (and stop, assert, drop) with the erasure, and so the fire, still under way.
      const doErase = () => place.busy(async () => { beforeErasure = await place.dump(); await erase(); afterErasure = await place.dump(); done = true; });
      // THE FIRE, seen by its held unit (@gnldev/durable `holdWhile`): its shadow (the store's `host` hold) is taken before its work
      // starts and released after the work has settled. The first fire of the trigger is the one the erasure lands in.
      // `ended` = that release has returned: the fire is over, its outcome and its records written.
      const fire = { key: undefined as string | undefined, ended: false };
      const { store } = await scopeOf(real, 'test');
      const admission = store.admission as any;
      const take = admission.takeHold.bind(admission);
      admission.takeHold = async (i: { kind?: string; runId: string }) => {
        if (i.kind === 'host' && fire.key === undefined && i.runId.startsWith('sched:')) fire.key = i.runId;
        return take(i);
      };
      const release = admission.releaseHold.bind(admission);
      admission.releaseHold = async (i: { kind?: string; runId: string }) => {
        try { return await release(i); } finally { if (i.kind === 'host' && fire.key !== undefined && i.runId === fire.key) fire.ended = true; }
      };
      // The erasure lands inside the scheduler's own store call: right AFTER the hold that freezes the occurrence (`after-freeze`), or
      // right BEFORE the commit of the fire's outcome (`fail`, `budget-skip`). The store's scheduler domain is patched in place.
      const sched = store.scheduler as any;
      const holdFire = sched.holdFire.bind(sched);
      const commitFire = sched.commitFire.bind(sched);
      if (mode === 'after-freeze') {
        sched.holdFire = async (...a: unknown[]) => { const h = await holdFire(...a); if (h && !begun) { begun = true; await doErase(); } return h; };
      } else {
        sched.commitFire = async (...a: unknown[]) => { if (!begun) { begun = true; await doErase(); } return commitFire(...a); };
      }
      const wrapped = real;
      const bodies: string[] = [];
      const bodyOpts = { fail: mode === 'fail' };
      const runner = runnerOf(s, bodies, bodyOpts);
      const orgRunner = runnerOf(withOrgStorage(s, 'acme') as any, bodies, bodyOpts);
      const sch = createScheduler(wrapped, runner, { pollMs: 20, owner: 'X', runnerForOrg: () => orgRunner, ...(mode === 'budget-skip' ? { budgetGuard: () => { throw new Error('over budget'); } } : {}) } as any);
      stop = () => sch.stop(); sch.start();
      // Nothing is stopped, asserted or dropped before the erasure has returned and the fire has finished (real-time ceiling).
      await settled({ 'the erasure began': () => begun, 'the erasure returned': () => done, 'the fire began': () => fire.key !== undefined, 'the fire finished': () => fire.ended });
      stop(); stop = () => {};
      expect(done, 'setup: the erasure landed at the planned point (it returned)').toBe(true);
      const after = await place.dump();
      // What may name the owner afterwards: nothing for a person; for an organization exactly its purge mark, the one registry row with
      // `status: purged` (CHANGELOG: the purge mark is `organizations.purged_at` of that id). Any other row naming it is a leak.
      const named = (rows: string[]) => rows.filter((r) => r.includes(needle)).map((r) => (r.startsWith('gnl_organizations|') && who === 'org' ? `purge mark: ${(JSON.parse(r.slice(r.indexOf('|') + 1)) as { org_id: string; status: string }).status}` : r));
      const left = who === 'org' ? ['purge mark: purged'] : [];
      // A mechanism that is not there proves nothing: the erasure had rows to delete (the trigger of the person / organization).
      expect(named(beforeErasure).length, 'setup: before the erasure the store held rows naming the owner').toBeGreaterThan(0);
      expect(named(afterErasure), 'right after the erasure no row of any table names the owner (but the purge mark of an organization)').toEqual(left);
      expect(named(after), 'after the fire has ended no row of any table names the owner (but the purge mark of an organization)').toEqual(left);
      if (mode === 'after-freeze') expect(bodies, 'the body never ran: the fire was stopped by the erasure').toEqual([]);
    } finally { stop(); await place.drop(); }
  });
});

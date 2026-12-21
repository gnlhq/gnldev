// THE UPGRADE OF THE SCHEDULER (plan A15, "A15e" item 2; the owner's test policy: one test per record SHAPE): a 0.18
// store whose triggers were written through the PUBLISHED 0.18 `@gnldev/scheduler` (scheduleWorkflow, pollScheduler with a
// runner, pauseTrigger, unscheduleWorkflow) on the published 0.18 SqliteStorage, upgraded by the new module, read back through the
// new store (`store.scheduler.listTriggers`, `readTrigger`) and compared with 0.18's own `listTriggers` on the same file;
// a fire in flight (its run held), the fires, `upgradeTriggers`' 0.16 records. Then a kill at every statement of
// `legacy-triggers` resumes to the same rows. SQLite; the other engines run these on the servers.
import { describe, expect, it } from 'vitest';
import { legacy018 } from '../../legacy-018.js';
import { nextCronTime } from '../../../../scheduler/src/cron.js';
import { stampFormat } from '../../../src/format.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const T0 = Date.now() - 3_600_000;
const MIN = 60_000;
const CRON = '*/5 * * * *';

const world = () => write018(async (j) => {
  const { pauseTrigger, pollScheduler, scheduleWorkflow, unscheduleWorkflow } = await legacy018().then((o) => o.load('scheduler'));
  // A recurring trigger fired once (its fire's run and slot), an `at` fired (done), a cron fire that suspended (in flight),
  // a paused one, a removed one, an organization's person's trigger, and a 0.16 `misfire: 'skip'` record.
  await scheduleWorkflow(j, { id: 'tick', name: 'tick', every: MIN }, T0);
  await scheduleWorkflow(j, { id: 'once', name: 'once', at: T0 + 5_000 }, T0);
  const firstCron = nextCronTime(CRON, T0);
  await scheduleWorkflow(j, { id: 'wait', name: 'wait', cron: CRON, input: { k: 1 } }, T0);
  await scheduleWorkflow(j, { id: 'held', name: 'held', every: MIN }, T0);
  await pauseTrigger(j, { id: 'held' });
  await scheduleWorkflow(j, { id: 'gone', name: 'gone', every: MIN }, T0);
  await unscheduleWorkflow(j, { id: 'gone' });
  await scheduleWorkflow(j, { name: 'mail', every: MIN, orgId: 'acme', resourceId: 'alice' }, T0);
  await scheduleWorkflow(j, { id: 'old', name: 'old', every: MIN }, T0);
  const def = await j.get('sched:def:old');
  await j.put('sched:def:old', { ...(def as object), misfire: 'skip' });
  const runner = {
    async runWorkflow(name: string, _input: unknown, o?: { runId?: string }) {
      return { runId: o!.runId!, ...(name === 'wait' ? { suspended: true } : {}) };
    },
  };
  await pollScheduler(j, runner as never, Math.max(T0 + MIN, firstCron));
  // The fire's run was born by the poller (0.18: its `:input` birth record, staff's). The poller now births it on the new
  // store, which a 0.18 file does not hold, so the birth record 0.18 wrote is put as an earlier version left it.
  for (const runId of ['sched:wait:0', 'sched:tick:0']) await j.put(`${runId}:input`, stampFormat({ at: Math.max(T0 + MIN, firstCron), ownerKind: 'staff' }));
});

function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}
const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
/** 0.18's own journal and scheduler on the 0.18 file, before the upgrade. */
async function today<T>(path: string, f: (j: any, sched: Record<string, any>) => Promise<T>): Promise<T> {
  const old = await legacy018();
  const st = new old.SqliteStorage(path);
  try { return await f(old.toJournal(st.runs), await old.load('scheduler')); } finally { await st.close(); }
}
const opts = (path: string, extra = {}) => ({ store: sqliteOptions(path, extra), slotAfterCron: nextCronTime });

describe('the upgrade from 0.18: the scheduler (SQLite)', () => {
  it('EVERY TRIGGER SHAPE: listTriggers reads 0.18\'s list (id, schedule, state, owner, misfire as upgradeTriggers leaves it)', async () => {
    const path = await world();
    const was: Array<Record<string, any>> = await today(path, (j, q) => q.listTriggers(j));
    const wouldMigrate: { migrated: unknown } = await today(path, (j, q) => q.upgradeTriggers(j, { dryRun: true }));
    const report = await upgradeFrom018(opts(path));
    const s = await openNew(path);
    const now = await s.scheduler.listTriggers();
    expect(now.map((x) => x.id)).toEqual(was.map((x) => x.id));
    for (const w of was) {
      const n = now.find((x) => x.id === w.id)!;
      // `input`: today's list shows an absent input as `undefined`, the new store's row holds the domain's `null`.
      const { movedTo: _m, input, ...want } = w as any;
      const { input: nowInput, ...got } = n as any;
      // The one exception (CHANGELOG "The upgrade never fires a trigger's run id a second time"): 0.18 fired the
      // one-shot `once` under `sched:once:0` without moving its counter, so its list says 0; the upgrade carries the
      // counter past that used fire number, so the id can never fire `sched:once:0` again.
      if (w.id === 'once') {
        expect(want.fireCount, 'once: 0.18 left its counter on the fire it used').toBe(0);
        want.fireCount = 1;
      }
      expect(got, w.id).toEqual(want);
      expect(nowInput ?? null, w.id).toEqual(input ?? null);
    }
    expect(detail(report, 'legacy-triggers')).toMatchObject({ misfireUpgraded: wouldMigrate.migrated, stateless: [], unplaced: [] });
  });

  it('A FIRE IN FLIGHT: slot_born, born_next continue, slot its fire:at, resume_at the next occurrence on the grid, entry_epoch, the run held; the fires carried', async () => {
    const path = await world();
    const slot = await today(path, (j) => j.get('sched:wait:0:fire:at'));
    const tickSlot = await today(path, (j) => j.get('sched:tick:0:fire:at'));
    expect(typeof slot).toBe('number');
    await upgradeFrom018(opts(path));
    const [w] = rows(path, `SELECT status, slot, resume_at, slot_born, born_next, entry_epoch, fire_count, fire_entries, fire_token FROM gnl_triggers WHERE trigger_id = 'wait'`);
    expect(w).toEqual({ status: 'pending', slot, resume_at: nextCronTime(CRON, slot as number), slot_born: 1, born_next: 'continue', entry_epoch: 0, fire_count: 0, fire_entries: 0, fire_token: null });
    expect(rows(path, `SELECT held_by_owner FROM gnl_runs WHERE run_id = 'sched:wait:0'`)).toEqual([{ held_by_owner: 1 }]);
    // A fire that ended: its run is not held, its fire row carries its slot.
    expect(rows(path, `SELECT held_by_owner FROM gnl_runs WHERE run_id = 'sched:tick:0'`)).toEqual([{ held_by_owner: 0 }]);
    expect(rows(path, `SELECT trigger_id, fire_no, run_id, scheduled_for FROM gnl_trigger_fires WHERE trigger_id = 'tick'`)).toEqual([{ trigger_id: 'tick', fire_no: 0, run_id: 'sched:tick:0', scheduled_for: tickSlot }]);
    // A finished one-shot and a removed trigger: no fire, finished.
    expect(rows(path, `SELECT trigger_id, status, slot_born, finished_at IS NOT NULL AS fin FROM gnl_triggers WHERE trigger_id IN ('once', 'gone') ORDER BY trigger_id`)).toEqual([
      { trigger_id: 'gone', status: 'removed', slot_born: 0, fin: 1 }, { trigger_id: 'once', status: 'done', slot_born: 0, fin: 1 },
    ]);
  });

  it('a state written before `resumeAt` existed: without today\'s cron grid a cron fire in flight stops the step, naming the option; with it, the next occurrence', async () => {
    const path = await world();
    await today(path, async (j) => { const { resumeAt: _r, ...st } = (await j.get('sched:state:wait')) as any; await j.put('sched:state:wait', st); });
    const slot = await today(path, (j) => j.get('sched:wait:0:fire:at'));
    await expect(upgradeFrom018({ store: sqliteOptions(path) })).rejects.toThrow(/'wait'.*slotAfterCron/);
    await upgradeFrom018(opts(path));
    expect(rows(path, `SELECT resume_at FROM gnl_triggers WHERE trigger_id = 'wait'`)).toEqual([{ resume_at: nextCronTime(CRON, slot as number) }]);
  });

  it('a kill at every statement of legacy-triggers resumes to the same rows', async () => {
    const TABLES = ['triggers', 'trigger_fires', 'runs'];
    const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(finished_at|updated_at|last_activity_at)\\":\d+/g, '')]));
    const source = await world();
    const clean = cloneFile(source);
    const f0 = faultSeams();
    await upgradeFrom018(opts(clean, { seams: { faults: f0.seams } }));
    const want = strip(checksumOf(clean, TABLES));
    const n = f0.statements.filter((x) => x.operation === 'upgrade.legacy-triggers').length;
    expect(n).toBeGreaterThan(0);
    for (let k = 1; k <= n; k++) {
      const path = cloneFile(source);
      const f = faultSeams([{ operation: 'upgrade.legacy-triggers', statement: k, mode: { kind: 'throw' } }]);
      await expect(upgradeFrom018(opts(path, { seams: { faults: f.seams } }))).rejects.toThrow();
      await upgradeFrom018(opts(path));
      expect(strip(checksumOf(path, TABLES)), `kill at ${k}`).toEqual(want);
    }
  }, 600_000);
});

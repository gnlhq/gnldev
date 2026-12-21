// A misfire nobody asked for is stored as "the default", not as a value: the default may change, and a
// stored copy of it would then look like a different spec on the next boot. Triggers 0.16 stored as
// 'skip' (given or not, it could not tell) read as the default too, with or without the migration.
//
// A trigger is one row of the store's `triggers` table (CHANGELOG: "A trigger is one row of `triggers` and each fire one row
// of `trigger_fires`"), so "no concrete value stored" is the row's `misfire` column holding NULL. A trigger 0.16 stored as
// 'skip' can only be a 0.18 world, written with the real 0.18 packages: refused until `upgrade()` (CHANGELOG: "A 0.18 database
// is refused at open until `upgrade()`"), then served.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { InMemoryJournal, InMemoryStorage, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';
import { scheduleWorkflow, pollScheduler, upgradeTriggers, listTriggers, schedulerUpgrade, type WorkflowRunner } from '../src/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const ends: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const e of ends.splice(0).reverse()) await e(); });

function recorder() {
  const slots: number[] = [];
  const runner: WorkflowRunner = {
    async runWorkflow(_name, _input, opts) {
      slots.push(opts!.scheduledFor!);
      return { runId: opts!.runId! };
    },
  };
  return { slots, runner };
}
async function drain(j: any, runner: WorkflowRunner) {
  for (let p = 0; p < 100; p++) {
    const r = await pollScheduler(j, runner);
    if (!r.fired && !r.rescheduled) break;
  }
}
const rowsOf = (file: string, sql: string): any[] => { const db = new DatabaseSync(file); try { return db.prepare(sql).all(); } finally { db.close(); } };
/** The file as it is (main file and its log): equal before and after means nothing was written. */
const fingerprint = (file: string) => createHash('sha256').update(readFileSync(file)).update(existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`) : '').digest('hex');

/** A fresh store on a SQLite file. */
function fresh() {
  const dir = tmpDir('misfire-default'); const file = join(dir, 'store.db');
  const s = new SqliteStorage(file) as unknown as Storage;
  ends.push(() => { void (s as any).close?.(); removeNow(dir); });
  return { file, j: toJournal(s.runs) as any };
}

/** A trigger as 0.16 wrote it: `misfire: 'skip'` on the definition whether the caller gave one or not, state stamped for it. */
async function world(ids: string[], opts: { start?: number; stateless?: boolean; kept?: Record<string, unknown> } = {}) {
  const old = await legacy018();
  const sched = await old.load('scheduler');
  const start = opts.start ?? Date.now() - 5500;
  const path = await write018(async (j) => {
    for (const id of ids) {
      await sched.scheduleWorkflow(j, { id, name: 'wf', every: 1000 }, start);
      expect(await j.get(`sched:state:${id}`), 'the 0.18 world holds the state').toBeDefined();
      const def = { ...(await j.get<Record<string, unknown>>(`sched:def:${id}`))!, misfire: 'skip' };
      const state = { ...(await j.get<Record<string, unknown>>(`sched:state:${id}`))!, of: old.durable.argsHash(def) };
      await j.put(`sched:def:${id}`, def);
      await j.put(`sched:state:${id}`, state);
      if (opts.stateless) await j.deletePrefix(`sched:state:${id}`);
    }
    if (opts.kept) await sched.scheduleWorkflow(j, { id: 'b', name: 'wf', every: 1000, misfire: 'catchup' }, start); // not 'skip'
  });
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const storage = new SqliteStorage(path);
  ends.push(async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
  return { path, storage, start, j: toJournal(storage.runs as never) as any, refused: () => expect(storage.memory.getThread('refused-before-the-upgrade')).rejects.toThrow(/upgrade/i) };
}
async function upgraded(ids: string[], opts: Parameters<typeof world>[1] = {}) {
  const w = await world(ids, opts);
  await w.refused();
  const report = await w.storage.upgrade();
  return { ...w, report };
}

describe('a misfire that was not given is stored as the default', () => {
  it('writes no concrete value, and the same call again is a no-op', async () => {
    const { file, j } = fresh();
    await scheduleWorkflow(j, { id: 'a', name: 'wf', every: 1000 }, 0);
    expect(rowsOf(file, "SELECT misfire FROM gnl_triggers WHERE trigger_id = 'a'"), 'the trigger row exists').toEqual([{ misfire: null }]);
    const before = rowsOf(file, 'SELECT * FROM gnl_triggers');
    const listedBefore = await listTriggers(j);
    await scheduleWorkflow(j, { id: 'a', name: 'wf', every: 1000 }, 5000);
    expect(rowsOf(file, 'SELECT * FROM gnl_triggers')).toEqual(before);
    expect(await listTriggers(j)).toEqual(listedBefore);
    expect((await listTriggers(j))[0]!.misfire).toBe('latest');
  });

  it('a stored default and an explicit value are different specs: refused (and an explicit one is not equal to a call without)', async () => {
    const j = new InMemoryJournal();
    await scheduleWorkflow(j, { id: 'a', name: 'wf', every: 1000 }, 0);
    await expect(scheduleWorkflow(j, { id: 'a', name: 'wf', every: 1000, misfire: 'earliest' }, 0)).rejects.toThrow(/already scheduled with a different spec \(differs in misfire\)/);
    await scheduleWorkflow(j, { id: 'b', name: 'wf', every: 1000, misfire: 'earliest' }, 0);
    await expect(scheduleWorkflow(j, { id: 'b', name: 'wf', every: 1000 }, 0)).rejects.toThrow(/differs in misfire/);
  });

  it("'skip' is still an unknown value for a caller", async () => {
    const { file, j } = fresh();
    await expect(scheduleWorkflow(j, { id: 'x', name: 'w', every: 1000, misfire: 'skip' } as never, 0)).rejects.toThrow(/misfire must be 'latest', 'earliest', 'none' or 'catchup', got "skip"/);
    expect(await listTriggers(j)).toEqual([]);
    await scheduleWorkflow(j, { id: 'y', name: 'w', every: 1000 }, 0); // the tables exist now: the refused call left no row beside it
    expect(rowsOf(file, 'SELECT trigger_id FROM gnl_triggers')).toEqual([{ trigger_id: 'y' }]);
  });

  it('a boot after the default changed finds no difference: the record says "default", not a value', async () => {
    const { file, j } = fresh();
    await scheduleWorkflow(j, { id: 'a', name: 'wf', every: 1000 }, 0);
    // Whatever the default is later, the record holds none of it.
    const [row] = rowsOf(file, "SELECT misfire FROM gnl_triggers WHERE trigger_id = 'a'");
    expect(row, 'the trigger row exists').toBeDefined();
    expect(JSON.stringify(row)).not.toMatch(/latest|earliest|none'|catchup|skip/);
  });
});

describe('a trigger 0.16 stored as "skip"', () => {
  it('is refused until the upgrade (no opening error is possible before it: the 0.18 database is not served)', async () => {
    const w = await world(['a']);
    await expect(scheduleWorkflow(w.j, { id: 'a', name: 'wf', every: 1000 }, 0)).rejects.toThrow(/upgrade/i);
  });

  it('after the upgrade, scheduling without a misfire is a no-op (no opening error)', async () => {
    const w = await upgraded(['a']);
    const before = rowsOf(w.path, 'SELECT * FROM gnl_triggers');
    expect(before, 'the carried trigger is there').toHaveLength(1);
    await scheduleWorkflow(w.j, { id: 'a', name: 'wf', every: 1000 }, 0);
    expect(rowsOf(w.path, 'SELECT * FROM gnl_triggers')).toEqual(before);
  });

  it("after the upgrade, scheduling with an explicit value differs; the stored 'skip' is not named in the refusal as a value", async () => {
    const w = await upgraded(['a']);
    await expect(scheduleWorkflow(w.j, { id: 'a', name: 'wf', every: 1000, misfire: 'earliest' }, 0)).rejects.toThrow(/differs in misfire/);
  });

  it('after the upgrade the poller does not fail it: it fires like the default (the latest missed occurrence), for its own slot', async () => {
    const w = await upgraded(['a']);
    const { slots, runner } = recorder();
    const from = Date.now();
    await drain(w.j, runner);
    const to = Date.now();
    // Under load the drain can run past a slot boundary and fire the next occurrence, which came due while it was
    // draining. The missed occurrences are the slots already due at `from`: exactly one of them fires (the latest).
    const missed = slots.filter((s) => s <= from);
    expect(missed).toHaveLength(1);
    const slot = missed[0]!;
    expect(slots[0], 'the missed occurrence fires first').toBe(slot);
    for (const s of slots) expect((s - w.start) % 1000, 'a slot of its own calendar').toBe(0);
    expect(slots[slots.length - 1]!).toBeLessThanOrEqual(to);
    expect(slot + 1000, 'the latest occurrence that was due, not an older one').toBeGreaterThan(from);
    // Any slot after the missed one is a later calendar occurrence, fired once and in order.
    slots.slice(1).forEach((s, i) => expect(s).toBe(slot + 1000 * (i + 1)));
    const [info] = await listTriggers(w.j);
    expect(info!.status).toBe('pending');
    expect(info!.misfire).toBe('latest');
    expect(info!.nextRunAt).toBe(slots[slots.length - 1]! + 1000);
  });
});

describe('upgradeTriggers: stored misfire "skip" becomes the default', () => {
  // CHANGELOG: "`upgradeTriggers(journal, { dryRun })` keeps its name, option and result: it runs the upgrade's
  // `legacy-triggers` step, and `migrated` lists the triggers 0.16 stored as `misfire: 'skip'`, carried as 'none named'."
  // and "A step named in `only` needs the steps before it ... `upgradeTriggers` refuse a step whose earlier steps ... are
  // neither done nor named ...; nothing is written": the migration is run by the whole upgrade.
  it('the upgrade rewrites the definition and its state together (the row names no misfire, its next time kept); a second run changes nothing', async () => {
    const w = await world(['a'], { kept: {} });
    await w.refused();
    const report = await w.storage.upgrade();
    const step = report.steps.find((s) => s.name === 'legacy-triggers');
    expect((step?.detail as any)?.misfireUpgraded).toEqual(['a']);
    const rows = rowsOf(w.path, 'SELECT trigger_id, misfire, next_run_at FROM gnl_triggers ORDER BY trigger_id');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ trigger_id: 'a', misfire: null });
    expect(Number(rows[0].next_run_at)).toBe(w.start + 1000);
    expect(rows[1]).toMatchObject({ trigger_id: 'b', misfire: 'catchup' }); // not touched
    const afterFirst = rowsOf(w.path, 'SELECT * FROM gnl_triggers');
    expect(await upgradeTriggers(w.j)).toEqual({ dryRun: false, migrated: [] });
    expect(rowsOf(w.path, 'SELECT * FROM gnl_triggers')).toEqual(afterFirst);
  });

  it('dryRun reports the same triggers and writes nothing', async () => {
    const w = await world(['a']);
    await w.refused();
    const before = fingerprint(w.path);
    expect(await upgradeTriggers(w.j, { dryRun: true })).toEqual({ dryRun: true, migrated: ['a'] });
    expect(fingerprint(w.path), 'the file is as it was').toBe(before);
    await w.refused(); // still not upgraded
  });

  it('a trigger with no state yet (its definition only) is migrated too', async () => {
    const w = await world(['a'], { stateless: true });
    await w.refused();
    expect((await upgradeTriggers(w.j, { dryRun: true })).migrated).toEqual(['a']);
  });
});

describe('schedulerUpgrade: the step a storage registers', () => {
  it('is named legacy-triggers (replacing scheduler/misfire-default); it is not `afterOlderGone`', () => {
    const steps = [schedulerUpgrade(new InMemoryStorage())].flat();
    expect(steps.map((s) => s.name)).toEqual(['legacy-triggers']);
    // CHANGELOG: "The scheduler's step is no longer `afterOlderGone`: the whole upgrade from 0.18 already requires every 0.18 process stopped".
    expect(steps[0]!.afterOlderGone, 'the step does not wait on older processes on its own').toBeFalsy();
    expect(steps[0]!.description, 'the description states the default policy a 0.16 skip trigger follows').toMatch(/follows the default/);
  });

  it('pending() / plan() / run() report and run the upgrade: a second run finds nothing, plan writes nothing', async () => {
    const memory = [schedulerUpgrade(new InMemoryStorage())].flat()[0]!;
    expect(await memory.pending()).toBe(false);
    expect(await memory.plan()).toEqual({ triggers: [] });

    const w = await world(['a', 'b']);
    await w.refused();
    const step = [schedulerUpgrade(w.storage as never)].flat()[0]!;
    const before = fingerprint(w.path);
    expect(await step.pending()).toBe(true);
    expect(await step.plan()).toEqual({ triggers: ['a', 'b'] });
    expect(fingerprint(w.path), 'plan wrote nothing').toBe(before);
    // CHANGELOG: a step named alone needs the steps before it; nothing is written.
    await expect(step.run()).rejects.toThrow(/needs the steps before it/);
    expect(fingerprint(w.path), 'a refused run wrote nothing').toBe(before);
    await w.storage.upgrade();
    expect(await step.pending()).toBe(false);
    expect(await step.plan()).toEqual({ triggers: [] });
  });
});

// A trigger 0.16 stored as 'skip' is carried as "none named" by the scheduler's upgrade step (`legacy-triggers`, CHANGELOG: "`schedulerUpgrade`
// the scheduler's (`legacy-triggers`, replacing `scheduler/misfire-default`) ... `upgradeTriggers(journal, { dryRun })` keeps its name, option
// and result: it runs the upgrade's `legacy-triggers` step, and `migrated` lists the triggers 0.16 stored as `misfire: 'skip'`, carried as
// "none named""). (The queue's notes: packages/queue/test/upgrade-due-notes.test.ts.)
//
// REMOVED with the mechanism (CHANGELOG: "`scheduler/misfire-default`" is replaced by `legacy-triggers`; "The upgrade notes are the store's
// rows ... the `__upgrade_due__:<step>` journal keys are no longer written or read"): the two cells "a poller that reads a 0.16 'skip'
// trigger notes `scheduler/misfire-default`" (noted on the poll, reported by an upgrade() with nothing registered, cleared by the step;
// `upgradeTriggers` on its own clears it too). A poller no longer reads a 0.16 record: a store that is not upgraded refuses it. What they
// guarded, "`upgradeTriggers`: a dry run changes nothing, the real call carries the 'skip' triggers", is the second cell below and
// packages/durable/test/store/upgrade/scheduler.test.ts ("EVERY TRIGGER SHAPE": `wouldMigrate.migrated` = `misfireUpgraded`).
import { describe, it, expect, afterAll } from 'vitest';
import { toJournal, InMemoryStorage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scheduleWorkflow, pollScheduler, upgradeTriggers, listTriggers } from '../src/index.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { write018, objectsOf } from '../../durable/test/store/upgrade/fixture.js';

const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers.reverse()) await c(); });
const runner = { async runWorkflow(_n: string, _i: unknown, o?: { runId?: string }) { return { runId: o!.runId! }; } };

describe("scheduler: a trigger 0.16 stored as 'skip'", () => {
  it('upgradeTriggers: a dry run lists it and writes nothing; the real call carries it, and it follows the default', async () => {
    const path = await write018(async (j) => {
      await j.put('sched:def:a', { name: 'wf', input: undefined, kind: 'every', value: 1000, maxAttempts: 5, misfire: 'skip' });
      await j.put('sched:state:a', { nextRunAt: Date.now() - 1000, attempts: 0, fireCount: 0, status: 'pending' });
    });
    const was = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = 'test-key-0123456789abcdef-0123456789';
    const storage = new SqliteStorage(path);
    closers.push(async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
    const objects = objectsOf(path);
    expect(await upgradeTriggers(toJournal(storage.runs as never), { dryRun: true })).toEqual({ dryRun: true, migrated: ['a'] });
    expect(objectsOf(path), 'a dry run writes nothing').toEqual(objects);
    await storage.upgrade();
    const [t] = await listTriggers(toJournal(storage.runs as never));
    expect(t).toMatchObject({ id: 'a', status: 'pending', misfire: 'latest' });
  });

  it('a trigger this version stored leaves no upgrade note', async () => {
    const s = new InMemoryStorage();
    await scheduleWorkflow(toJournal(s.runs), { id: 'b', name: 'wf', every: 1000 }, Date.now() - 1000);
    expect((await pollScheduler(toJournal(s.runs), runner, 0)).fired, 'setup: the poll fired it').toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    const at = await scopeOf(s.runs, 'test');
    expect(await at.store.reads.readUpgradeNotes({ via: at.at.via })).toEqual([]);
  });
});

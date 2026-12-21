// A trigger definition with no state was invisible: the poller skipped it and listTriggers dropped it as a
// "partial record", so Studio did not show it either. Measured: 0.9.0 left one for a cron it refused after
// writing the definition ('99 * * * *', 'hello'), and a too-wide purge leaves one for a valid trigger —
// none fired, none was listed. Now an invalid one is failed by the poller with its reason, and a valid one
// is listed as failed with the way out, its repair left to the registration that does it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { toJournal, registerUpgradeSteps } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { legacy018 } from '../../durable/test/legacy-018.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { TEST_KEY } from '../../durable/test/store/harness.js';
import { listTriggers, pollScheduler, scheduleWorkflow, schedulerUpgrade } from '../src/index.js';

const ends: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const e of ends.splice(0).reverse()) await e(); });
const runner = () => { const fired: string[] = []; return { fired, r: { runWorkflow: async (n: string) => { fired.push(n); return { runId: 'x' }; } } as any }; };

/**
 * A 0.18 database written by the real 0.18 packages (`write`: its root journal and its `@gnldev/scheduler`), refused until
 * `upgrade()`, then upgraded and served by today's store. Today's store holds a trigger as one row, so a definition with no
 * state can only come from a 0.18 database.
 */
async function upgraded(write: (j: any, sched: Record<string, any>) => Promise<void>) {
  const old = await legacy018();
  const sched = await old.load('scheduler');
  const path = await write018(async (j) => { await write(j, sched); });
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const storage = new SqliteStorage(path);
  // The scheduler's upgrade step (with today's cron grid) is registered before the upgrade: a bad cron is told from lost state.
  registerUpgradeSteps(storage as never, [schedulerUpgrade]);
  ends.push(async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
  await expect(storage.memory.getThread('refused-before-the-upgrade')).rejects.toThrow(/upgrade/i);
  const report = await storage.upgrade();
  return { j: toJournal(storage.runs as never) as any, report };
}

describe('a definition without state', () => {
  for (const cron of ['99 * * * *', 'hello']) {
    it(`0.9's invalid cron '${cron}' with no state is failed and shown with its reason; a valid spec for the id replaces it`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { j } = await upgraded(async (j0, sched) => {
        await j0.put('sched:def:t', { name: 'w', kind: 'cron', value: cron, input: {}, maxAttempts: 3 });
        await sched.scheduleWorkflow(j0, { id: 'n', name: 'neighbour', every: 1_000 }, 999_000);
        expect(await j0.get('sched:state:t')).toBeUndefined(); // the 0.18 world holds the definition and no state
      });
      const { fired, r } = runner();
      const res = await pollScheduler(j as any, r, 1_000_000);
      expect(res.failed).toBe(1);
      expect(fired).toEqual(['neighbour']);
      const t = (await listTriggers(j as any)).find((x) => x.id === 't');
      expect(t).toMatchObject({ status: 'failed' });
      expect(t?.lastError).toMatch(/cannot fire.*scheduleWorkflow again with a valid spec/s);
      await scheduleWorkflow(j as any, { id: 't', name: 'w', cron: '*/5 * * * *' }, 1_000_000);
      expect((await listTriggers(j as any)).find((x) => x.id === 't')?.status).toBe('pending');
    });
  }

  it('a valid definition whose state was purged is listed as failed with the way out; the poller writes nothing; registration repairs it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { j } = await upgraded(async (j0, sched) => {
      await sched.scheduleWorkflow(j0, { id: 't', name: 'w', every: 60_000 }, 0);
      expect(await j0.get('sched:state:t')).toBeDefined(); // the state existed before the purge
      await j0.deletePrefix('sched:state:t'); // a too-wide purge
      expect(await j0.get('sched:state:t')).toBeUndefined();
    });
    const listed = (await listTriggers(j as any)).find((x) => x.id === 't');
    expect(listed).toMatchObject({ status: 'failed' });
    expect(listed?.lastError).toMatch(/state is missing.*scheduleWorkflow for this id repairs it/s);
    const { fired, r } = runner();
    await pollScheduler(j as any, r, 1_000_000);
    expect(fired).toEqual([]);
    await scheduleWorkflow(j as any, { id: 't', name: 'w', every: 60_000 }, 1_000_000);
    expect((await listTriggers(j as any)).find((x) => x.id === 't')).toMatchObject({ status: 'pending', nextRunAt: 1_060_000 });
  });
});

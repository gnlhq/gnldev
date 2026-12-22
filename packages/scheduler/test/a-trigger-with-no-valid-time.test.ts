// A stored trigger the poller cannot fire is answered on the first poll that sees it, whatever its time
// says — "can it fire" is asked before "is it time".
//
// The store no longer holds a time as a loose value (a trigger's next time is a typed column only the store writes), so
// these records can only come from a 0.18 database: each case writes the 0.18 record with the real 0.18 package
// (`legacy-018.ts`), upgrades it, and reads what the store made of it.
// - An invalid DEFINITION (only 0.9.0 could store one) is failed with the reason. 0.9.0 wrote
//   `nextRunAt: NaN` for `every: 0`, and `now >= NaN` is false, which once left such a trigger pending
//   forever (caught by the 0.9.0 upgrade suite; pinned here so the main run does too).
// - A VALID definition whose stored next time is not a number (a foreign writer, a hand edit) is never
//   fired from that state: a fire computes the next slot from the stored time, so an `every` fired on
//   every poll and an `at` fired before its time (measured, 15 of 15). By default it is failed, visible
//   in listTriggers/Studio with the way out — registering the same spec, which a restart does — and
//   `onInvalidTime: 'repair'` sets the time from the definition instead.
import { describe, it, expect, afterAll } from 'vitest';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { toJournal } from '@gnldev/durable';
import { createScheduler, listTriggers, pollScheduler } from '../src/index.js';
import { write018 } from '../../durable/test/store/upgrade/fixture.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const warn = console.warn; console.warn = () => undefined;
  try { return await f(); } finally { console.warn = warn; }
};
const recorder = () => {
  const fired: string[] = [];
  return { fired, runner: { runWorkflow: async (n: string) => { fired.push(n); return { runId: 'x' }; } } as any };
};

const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers.reverse()) await c(); });

/** The 0.18 world written by the real 0.18 package, then opened by this copy of durable (refused until `upgrade()`) and upgraded. */
async function upgraded(write: Parameters<typeof write018>[0]) {
  const path = await write018(write);
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = 'test-key-0123456789abcdef-0123456789';
  const storage = new SqliteStorage(path);
  let refusal: unknown;
  try { await storage.memory.getThread('refused-before-the-upgrade'); } catch (e) { refusal = e; }
  expect(refusal, 'a 0.18 database is refused until the upgrade').toBeDefined();
  const report = await storage.upgrade();
  closers.push(async () => { await storage.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
  const detail = report.steps.find((x: any) => (x.step ?? x.name) === 'legacy-triggers')!.detail as Record<string, any>;
  return { j: toJournal(storage.runs as never) as any, detail };
}

describe('a trigger with an invalid definition', () => {
  for (const nextRunAt of [NaN, Infinity]) {
    it(`nextRunAt ${nextRunAt} on an every:0 definition → not carried, listed with the reason, nothing fired`, async () => {
      const { j, detail } = await upgraded(async (o) => {
        await o.put('sched:def:zero', { name: 'w', kind: 'every', value: 0, input: {}, maxAttempts: 3 });
        await o.put('sched:state:zero', { nextRunAt, attempts: 0, fireCount: 1, status: 'pending' });
      });
      expect(detail.unplaced.map((x: any) => x.id)).toEqual(['zero']);
      expect(detail.unplaced[0].reason).toBeTruthy();
      const { fired, runner } = recorder();
      await quiet(() => pollScheduler(j, runner, Date.now()));
      expect(fired).toEqual([]);
      expect((await listTriggers(j)).find((x) => x.id === 'zero')).toBeUndefined();
    });
  }

  it('is not carried even when its time is far away (maxAttempts: 0, an unknown misfire)', async () => {
    for (const bad of [{ maxAttempts: 0 }, { misfire: 'sometimes' }]) {
      const { j, detail } = await upgraded(async (o) => {
        await o.put('sched:def:t', { name: 'w', kind: 'every', value: 60_000, input: {}, maxAttempts: 3, ...bad });
        await o.put('sched:state:t', { nextRunAt: 9_000_000_000_000, attempts: 0, fireCount: 0, status: 'pending' });
      });
      expect(detail.unplaced.map((x: any) => x.id), JSON.stringify(bad)).toEqual(['t']);
      const { fired, runner } = recorder();
      await quiet(() => pollScheduler(j, runner, Date.now()));
      expect(fired, JSON.stringify(bad)).toEqual([]);
      expect((await listTriggers(j)).find((x) => x.id === 't'), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe('a valid trigger whose stored next time is not a number', () => {
  const now = Date.now();
  const KINDS = [['every', { every: 3_600_000 }], ['cron', { cron: '0 0 1 1 *' }], ['at', { at: now + 3_600_000 }]] as const;
  const BAD = [NaN, null, Infinity, undefined, 'abc'];

  async function broken(spec: object, bad: unknown) {
    return upgraded(async (o) => {
      const { scheduleWorkflow } = await legacy018().then((x) => x.load('scheduler'));
      await scheduleWorkflow(o, { id: 't', name: 'broken', ...spec } as any, now);
      await scheduleWorkflow(o, { id: 'n', name: 'neighbour', every: 1_000 }, now - 5_000);
      const st: any = await o.get('sched:state:t');
      expect(typeof st.nextRunAt, 'the 0.18 record held a time before it was broken').toBe('number');
      await o.put('sched:state:t', { ...st, nextRunAt: bad });
    });
  }

  for (const [kind, spec] of KINDS) {
    for (const bad of BAD) {
      it(`${kind}, nextRunAt ${String(bad)}: not fired before its time, and visible; the neighbour fires`, async () => {
        const { j, detail } = await broken(spec, bad);
        const { fired, runner } = recorder();
        for (let k = 0; k < 3; k++) await quiet(() => pollScheduler(j, runner, Date.now()));
        expect(fired.filter((n) => n === 'broken'), JSON.stringify(detail)).toEqual([]);
        expect(fired.filter((n) => n === 'neighbour').length).toBeGreaterThanOrEqual(1);
        const t = (await listTriggers(j)).find((x) => x.id === 't');
        const listed = detail.unplaced.some((x: any) => x.id === 't');
        expect(t !== undefined || listed, 'visible: a trigger row or the upgrade report lists it').toBe(true);
      });
    }
  }

  it('an onInvalidTime that is neither fail nor repair is refused when the scheduler is built, naming the values', async () => {
    const { j } = await upgraded(async () => {});
    const { runner } = recorder();
    expect(() => createScheduler(j, runner, { onInvalidTime: 'repiar' as any })).toThrow(/onInvalidTime must be 'fail' or 'repair', got "repiar"/);
    await expect(pollScheduler(j, runner, 1, { onInvalidTime: 'heal' as any })).rejects.toThrow(/onInvalidTime/);
  });
});

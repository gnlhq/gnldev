// What a trigger does with the occurrences it missed (the machine slept, every process was down) —
// one option, four values, one reading (`slotToFire`). Each fire says which occurrence it is for.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner, type ScheduleSpec } from '../src/index.js';

const MIN = 60_000;
const DAY = 1440 * MIN;
// CHANGELOG: "A trigger is due by the store's clock, and the misfire calendar is read on it; `pollScheduler`'s/`poll`'s `now`
// is only the time handed to `budgetGuard`." The calendar is therefore laid on the present: `minuteStart()` is the start of
// the present minute (a start in the last 10 s of a minute waits for the next, so no minute turns during a test), and every
// test registers its trigger in the past of that minute. The shapes (5 missed occurrences, 1440, 200 due) are as before.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function minuteStart() {
  if (Date.now() % MIN > 50_000) await sleep(MIN - (Date.now() % MIN) + 50);
  return Math.floor(Date.now() / MIN) * MIN;
}
afterEach(() => vi.restoreAllMocks());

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

/** Polls at one instant until nothing fires any more — what a scheduler does on its next ticks. */
async function drain(j: InMemoryJournal, runner: WorkflowRunner): Promise<number> {
  let fired = 0;
  for (let p = 0; p < 5000; p++) {
    const r = await pollScheduler(j, runner);
    if (!r.fired && !r.rescheduled) break;
    fired += r.fired;
  }
  return fired;
}

// "The server missed 5 occurrences": scheduled 5 minutes before the present minute M; the five occurrences M-4..M are due and
// the next is M+1.
async function kinds() {
  const M = await minuteStart();
  const slots = [-4, -3, -2, -1, 0].map((n) => M + n * MIN);
  return {
    every: { spec: { every: MIN } as Partial<ScheduleSpec>, start: M - 5 * MIN, slots, next: M + MIN },
    cron: { spec: { cron: '* * * * *' } as Partial<ScheduleSpec>, start: M - 5 * MIN, slots, next: M + MIN },
  };
}
const EXPECT: Record<string, (s: number[]) => { fired: number[]; }> = {
  latest: (s) => ({ fired: [s[4]!] }),
  earliest: (s) => ({ fired: [s[0]!] }),
  none: () => ({ fired: [] }),
  catchup: (s) => ({ fired: s }),
};

describe('misfire: 5 occurrences missed', () => {
  for (const kind of ['every', 'cron'] as const) {
    for (const misfire of ['latest', 'earliest', 'none', 'catchup'] as const) {
      it(`${kind} / ${misfire}: fires ${EXPECT[misfire]!(Array.from({ length: 5 }, () => 0)).fired.length} time(s), each for its own occurrence, and the calendar goes on`, async () => {
        const k = (await kinds())[kind];
        const j = new InMemoryJournal();
        const { slots, runner } = recorder();
        await scheduleWorkflow(j, { id: 't', name: 'wf', misfire, ...k.spec } as ScheduleSpec, k.start);
        await drain(j, runner);
        expect(slots).toEqual(EXPECT[misfire]!(k.slots).fired);
        expect((await listTriggers(j))[0]!.nextRunAt).toBe(k.next);
      });
    }

    it(`${kind} / no misfire given: 'latest' — the last missed occurrence fires once`, async () => {
      const k = (await kinds())[kind];
      const j = new InMemoryJournal();
      const { slots, runner } = recorder();
      await scheduleWorkflow(j, { id: 't', name: 'wf', ...k.spec } as ScheduleSpec, k.start);
      await drain(j, runner);
      expect(slots).toEqual([k.slots[4]]);
      expect((await listTriggers(j))[0]!.misfire).toBe('latest');
    });
  }

  it("'none' still fires an occurrence that is simply due (polled within its own period)", async () => {
    const j = new InMemoryJournal();
    const { slots, runner } = recorder();
    const start = Date.now() - 1200; // registered 1.2 periods ago: its first occurrence is due, the next 0.8 s ahead
    await scheduleWorkflow(j, { id: 't', name: 'wf', every: 1000, misfire: 'none' }, start);
    await drain(j, runner);
    expect(slots).toEqual([start + 1000]);
    expect((await listTriggers(j))[0]!.nextRunAt).toBe(start + 2000);
  });

  it("'earliest' keeps the schedule on its grid: the occurrence after the missed ones, not 'now plus a period'", async () => {
    const j = new InMemoryJournal();
    const { runner } = recorder();
    // The periods are 10 times longer (15 s): the occurrence after the missed ones is then 5 s ahead of the store's clock.
    const start = Date.now() - 70_000;
    await scheduleWorkflow(j, { id: 't', name: 'wf', every: 15_000, misfire: 'earliest' }, start);
    await drain(j, runner); // slots 15 30 45 60 s missed; next on the grid is 75 s
    expect((await listTriggers(j))[0]!.nextRunAt).toBe(start + 75_000);
  });
});

describe("the old name 'skip' is gone", () => {
  it('is refused like any unknown misfire value, before anything is written', async () => {
    const j = new InMemoryJournal();
    await expect(scheduleWorkflow(j, { id: 'x', name: 'w', every: 1000, misfire: 'skip' } as never, 0)).rejects.toThrow(/misfire must be 'latest', 'earliest', 'none' or 'catchup', got "skip"/);
    expect(await listTriggers(j)).toEqual([]);
  });
});

describe('maxCatchup', () => {
  for (const [kind, spec] of Object.entries({ every: { every: MIN }, cron: { cron: '* * * * *' } })) {
    it(`${kind}: not given — a day asleep on a minute trigger fires every missed occurrence (1440)`, async () => {
      const j = new InMemoryJournal();
      const { slots, runner } = recorder();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const T0 = await minuteStart();
      await scheduleWorkflow(j, { id: 't', name: 'wf', misfire: 'catchup', ...spec } as ScheduleSpec, T0 - DAY);
      const fired = await drain(j, runner);
      expect(fired).toBe(1440);
      expect(slots[0]).toBe(T0 - DAY + MIN);
      expect(slots.at(-1)).toBe(T0);
      expect(warn).not.toHaveBeenCalled();
    }, 60_000);

    it(`${kind}: maxCatchup 10 — 10 fires (the latest ones) and exactly one warning with the count and the oldest dropped time`, async () => {
      const j = new InMemoryJournal();
      const { slots, runner } = recorder();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const T0 = await minuteStart();
      await scheduleWorkflow(j, { id: 't', name: 'wf', misfire: 'catchup', maxCatchup: 10, ...spec } as ScheduleSpec, T0 - DAY);
      const fired = await drain(j, runner);
      expect(fired).toBe(10);
      expect(slots).toEqual(Array.from({ length: 10 }, (_, i) => T0 - 9 * MIN + i * MIN));
      const warned = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('maxCatchup'));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain("trigger t");
      expect(warned[0]).toContain('1430'); // 1440 missed, 10 kept
      expect(warned[0]).toContain(new Date(T0 - DAY + MIN).toISOString()); // the oldest dropped
    }, 60_000);
  }

  it('no warning when nothing was dropped by the limit', async () => {
    const j = new InMemoryJournal();
    const { runner } = recorder();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const T0 = await minuteStart();
    await scheduleWorkflow(j, { id: 't', name: 'wf', every: MIN, misfire: 'catchup', maxCatchup: 10 }, T0 - 5 * MIN);
    expect(await drain(j, runner)).toBe(5);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('maxCatchup'))).toHaveLength(0);
  });
});

describe('concurrency', () => {
  async function burst(n: number, opts: { concurrency?: number }) {
    const j = new InMemoryJournal();
    let inFlight = 0, max = 0;
    const runner: WorkflowRunner = {
      async runWorkflow(_n, _i, o) {
        max = Math.max(max, ++inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight--;
        return { runId: o!.runId! };
      },
    };
    const at = Date.now() - 1000;
    for (let i = 0; i < n; i++) await scheduleWorkflow(j, { id: `t${i}`, name: 'wf', at }, at - 1000);
    const r = await pollScheduler(j, runner, undefined, opts);
    return { max, fired: r.fired };
  }
  it('not given: no limit — a burst of 200 due triggers runs at once', async () => {
    const r = await burst(200, {});
    expect(r.fired).toBe(200);
    expect(r.max).toBeGreaterThanOrEqual(200);
  });
  it('concurrency: 10 — never more than 10 at once, and the rest still fire on later polls', async () => {
    const r = await burst(200, { concurrency: 10 });
    expect(r.max).toBeLessThanOrEqual(10);
    expect(r.fired).toBe(10);
  });
});

// S-3 B-3 GUARD (kept): a fire RELEASED BY A DRAIN (`RunDrainedError`) was born and is in flight; it keeps its slot and its run is
// continued under the SAME run id: finished exactly once, no new run id for its slot, no body of it twice, no attempt spent.
// The other half of this file (a fire refused by the scheduler's OWN store's gate at its birth keeps no slot, outcome equals the
// downtime control, one cell per misfire policy) is removed: the gate is gone and a poll on an un-upgraded store meets the refusal
// at its first read and writes nothing (CHANGELOG: "A store of an earlier format is not served at all" ... "a scheduler's poll
// meet[s] the refusal at [its] first store read and write[s] nothing"; the promise that such a store is changed only by its upgrade is
// asserted by packages/durable/test/an-earlier-store-is-changed-only-by-its-upgrade.test.ts W1/W5).
// A trigger is due by the store's clock, which a test cannot move (CHANGELOG: "A trigger is due by the store's clock, and the misfire
// calendar is read on it"): the trigger is registered one slot (+ 50 ms) in the past on that clock, so its first slot is the one the
// first drained poll freezes, and the 5 drained polls are spaced one slot apart in real time, so the later slots really pass while the
// fire is held. The slot is 1 s, not 60 s, only because the store's clock cannot be advanced (the same 5 drained polls, the same
// frozen first slot, the same single latest slot afterwards).
// Real stores: SQLite always, Postgres (a database of its own) when GNL_PG_URL is set.
import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import { createGnl, toJournal, endDrain, RunDrainedError, type Storage } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';
import { places, closePlaces } from './s3-places.js';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

afterAll(async () => { await closePlaces(); endDrain(); });
const T = { timeout: 60_000 };
const SLOT = 1_000;
const SLOTS_MISSED = 5;

describe.each(places)('S-3 B-3 GUARD: a fire released by a drain keeps its slot — %s', (_kind, mk) => {
  it('GUARD: a fire released by a drain keeps its slot and its run is continued under the same run id: finished once, no new run id for its slot, no body twice', T, async () => {
    const place = await mk();
    try {
      await (place.open() as any).upgrade();
      const T0 = Date.now() - SLOT - 50; // slot T0+SLOT has just fallen due on the store's clock
      const at = (ms: number | undefined) => (ms === undefined ? 'undefined' : `T0+${(ms - T0) / 1000}s`);
      await scheduleWorkflow(toJournal(place.open().runs), { id: 'every', name: 'wf', every: SLOT, maxAttempts: 2 }, T0);
      await place.release();
      const s = place.open(); const j = toJournal(s.runs);
      let draining = true;
      const drainedIds: string[] = [];
      const drainedSlots: Array<number | undefined> = [];
      const finished: Array<{ runId: string; scheduledFor: number | undefined }> = [];
      const bodyRuns = new Map<string, number>();
      const runner = {
        async runWorkflow(_n: string, _i: unknown, o: any) {
          if (draining) { drainedIds.push(o.runId); drainedSlots.push(o.scheduledFor); throw new RunDrainedError(o.runId); }
          bodyRuns.set(o.runId, (bodyRuns.get(o.runId) ?? 0) + 1);
          finished.push({ runId: o.runId, scheduledFor: o.scheduledFor });
          return { runId: o.runId };
        },
      } as unknown as WorkflowRunner;
      for (let i = 0; i < SLOTS_MISSED; i++) { await pollScheduler(j, runner, Date.now()).catch(() => undefined); await new Promise((res) => setTimeout(res, SLOT)); }
      expect(drainedIds.length, 'setup: the fires were released by a drain (their runs were born)').toBe(SLOTS_MISSED);
      expect(new Set(drainedIds).size, 'setup: every poll continued the one frozen fire').toBe(1);
      const drainedRun = drainedIds[0]!;
      // The first drained poll freezes the first slot the store's clock had due then (T0+SLOT, or a later one on a loaded server
      // where the first poll came late): the drained fire keeps THAT slot, whatever it was.
      const frozenSlot = drainedSlots[0];
      expect(frozenSlot, 'setup: the drained call carries its slot').toBeTypeOf('number');
      expect(new Set(drainedSlots).size, 'setup: every drained poll carried the one frozen slot').toBe(1);
      draining = false;
      const before = Date.now();
      for (let i = 0; i < 12; i++) { const res = await pollScheduler(j, runner, Date.now()); if (res.fired === 0) break; }
      const first = finished[0];
      expect(first?.runId, 'the drained run is the first to finish: continued under its own run id').toBe(drainedRun);
      expect(first?.scheduledFor, 'the drained run keeps its slot').toBe(frozenSlot);
      for (const [id, n] of bodyRuns) expect(n, `no run finishes twice (${id})`).toBe(1);
      expect(finished.filter((f) => f.scheduledFor === frozenSlot).length, 'no second run id was started for the drained slot').toBe(1);
      const slotAt = (t: number) => T0 + Math.floor((t - T0) / SLOT) * SLOT;
      const after = Date.now();
      // After the drained slot the misfire policy fires one latest slot. A slot is 1 s, so on a slow store a further slot can
      // really fall due while these polls run: each such fire is a new slot, later than the one before, never a missed one run late.
      const later = finished.slice(1).map((f) => f.scheduledFor!);
      expect(later.length, 'the drained slot, then the misfire policy\'s one latest slot').toBeGreaterThanOrEqual(1);
      expect(later[0], 'the second is the latest slot on the store\'s clock when it fired').toBeGreaterThanOrEqual(slotAt(before));
      expect(later[0], 'the second is the latest slot on the store\'s clock when it fired').toBeLessThanOrEqual(slotAt(after));
      expect(later[0]! - T0, 'the later slots passed while the fire was held: the latest is past the first five').toBeGreaterThan(frozenSlot! - T0 + SLOT * (SLOTS_MISSED - 1));
      later.slice(1).forEach((slot, k) => {
        expect(slot, 'a further fire is a slot that fell due during these polls').toBeGreaterThan(later[k]!);
        expect(slot, 'a further fire is a slot that fell due during these polls').toBeLessThanOrEqual(slotAt(after));
      });
      expect(later.length - 1, 'no more fires than slots that fell due during these polls').toBeLessThanOrEqual((slotAt(after) - slotAt(before)) / SLOT);
      expect(finished.map((f) => at(f.scheduledFor))[0]).toBe(at(frozenSlot));
      expect((await listTriggers(j)).find((x) => x.id === 'every')?.attempts, 'a drain spends no attempt').toBe(0);
    } finally { endDrain(); await place.drop(); }
  });
});

// Retry SPACING (K3). `maxAttempts` counts polls, not time — with a 200ms poll interval the whole
// attempt budget used to burn in about a second, so a one-second downstream blip quarantined every
// in-flight event permanently. An attempt budget is only meaningful if the attempts are spread out.
//
// The schedule mirrors @gnldev/scheduler's `backoff()` (packages/scheduler/src/index.ts:104 —
// `Math.min(base * 2 ** (attempts - 1), cap)`), with an events-sized base/cap: 60s → 1h, 8 attempts,
// ~2h of tolerance for a broken downstream before anything is given up on.
//
// B13: the store's times are the STORE'S clock, written inside the statement (design §1 THE TIME TYPE AND `STORE_NOW()`; events
// POLL/RELEASE: "every `now` ... never a process's clock"), so a test's fake `Date.now()` does not reach them. The schedule is
// asserted where the engine hands it over (the `retryDelayMs` each failure passes to the store, exact), and the passing of time is
// the store's own fixture's way (events/fixture.ts `ageRows`): the stored times move back, `advance(work, ms)`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { deliveryOf, eventsRowsOf, openedEventsOf } from './_store-view.js';
import { emit, createConsumer, listDeadEvents, retryDeadEvent } from '../src/index.js';

/** Time passes by `ms` for the store: every stored time of the deliveries is that much earlier. */
const advance = (work: unknown, ms: number) =>
  eventsRowsOf(work, 'UPDATE @event_deliveries SET next_at = next_at - $1, first_at = first_at - $1 WHERE next_at IS NOT NULL OR first_at IS NOT NULL', [ms]);

/** The delays the engine hands the store, one per failure, in order. */
async function delaysHandedOver(work: unknown): Promise<number[]> {
  const ops = (await openedEventsOf(work)) as any;
  const real = ops.fail.bind(ops);
  const out: number[] = [];
  vi.spyOn(ops, 'fail').mockImplementation(async (i: any) => { out.push(i.retryDelayMs); return real(i); });
  return out;
}

describe('@gnldev/events — delay between retry attempts', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
    vi.restoreAllMocks();
  });

  it('a failed event is not re-handed to the handler until its delay elapses — and the bookmark stays frozen meanwhile', async () => {
    const work = new InMemoryStorage().work;
    const handedOver = await delaysHandedOver(work);
    let calls = 0;
    const c = createConsumer(work, 'freeze', (p: any) => {
      if (p.id === 'e3') { calls++; throw new Error('boom'); }
    }, { name: 'A' });
    for (let i = 0; i < 60; i++) await emit(work, 'freeze', { id: `e${i}` }, { id: `e${i}` }); // 2 pages

    expect(await c.poll()).toBe(59); // e3 fails, the other 59 are delivered (head-of-line fix)
    expect(calls).toBe(1);

    // Polls inside the delay window must NOT call the handler again...
    await c.poll();
    await c.poll();
    expect(calls).toBe(1);
    // ...but the event is still RETRYABLE, so its delivery row stays open. Waiting is not giving up: if the row closed
    // here, e3 would never be delivered again = silent loss.
    const e3 = await deliveryOf(work, 'freeze', 'A', 'e3');
    expect(e3?.is_open).toBe(1);
    expect(e3?.status).not.toBe('delivered');

    expect(handedOver).toEqual([60_000]); // the delay the engine asked the store for, exactly (the old test's 59_999 / 60_000 edge)
    await advance(work, 55_000); // short of the first delay (60s)
    await c.poll();
    expect(calls).toBe(1);

    await advance(work, 5_000); // due
    await c.poll();
    expect(calls).toBe(2);
  });

  it('the attempt record carries n/firstAt/nextAt (not a bare count)', async () => {
    const work = new InMemoryStorage().work;
    const delays = await delaysHandedOver(work);
    const c = createConsumer(work, 'shape', () => { throw new Error('boom'); }, { name: 'A' });
    await emit(work, 'shape', { id: 'p' }, { id: 'p' });

    await c.poll();
    const one = await deliveryOf(work, 'shape', 'A', 'p');
    expect(one).toMatchObject({ attempts: 1 });
    expect(delays).toEqual([60_000]);
    expect(one!.next_at - one!.first_at).toBeGreaterThanOrEqual(60_000); // the wait runs from the failure, on the store's clock
    expect(one!.next_at - one!.first_at).toBeLessThan(62_000);

    await advance(work, 61_000);
    await c.poll();
    // firstAt is the start of the failure streak (for "how long has this been broken"), not the last attempt.
    const two = await deliveryOf(work, 'shape', 'A', 'p');
    expect(two).toMatchObject({ attempts: 2, first_at: one!.first_at - 61_000 });
    expect(delays).toEqual([60_000, 120_000]);
    expect(two!.next_at - two!.first_at).toBeGreaterThanOrEqual(120_000);
  });

  it('default schedule: 8 attempts, exponential from 60s, capped at 1h → ~2h before quarantine', async () => {
    const work = new InMemoryStorage().work;
    const handed = await delaysHandedOver(work);
    let calls = 0;
    const c = createConsumer(work, 'sched', () => { calls++; throw new Error('boom'); }, { name: 'A' });
    await emit(work, 'sched', { id: 'p' }, { id: 'p' });

    await c.poll();
    expect(calls).toBe(1);

    // 60s, 120s, 240s, 480s, 960s, 1920s, then the 1h CAP (3840s would be next without it).
    const delays = [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000];
    let elapsed = 0;
    for (const d of delays) {
      const before = calls;
      await advance(work, d - 5_000);
      await c.poll();
      expect(calls).toBe(before); // still early
      await advance(work, 5_000);
      await c.poll();
      expect(calls).toBe(before + 1);
      elapsed += d;
    }

    expect(handed.slice(0, 7)).toEqual(delays); // the schedule the engine asks the store for, exactly (the 8th failure quarantines; its delay is unused)
    expect(calls).toBe(8); // default maxAttempts
    expect(elapsed).toBe(7_380_000); // sum of the 7 waits
    expect(elapsed).toBeGreaterThan(2 * 3_600_000); // a downstream outage has ~2 hours, not ~1 second

    const dead = await listDeadEvents(work, 'sched', 'A');
    expect(dead).toHaveLength(1);
    expect(dead[0]!.attempts).toBe(8);
    expect(dead[0]!.status).toBe('quarantined');

    // And it stays quarantined — the delay never expires into a 9th attempt.
    await advance(work, 24 * 3_600_000);
    await c.poll();
    expect(calls).toBe(8);
  });

  it('retryDelayMs as a number → fixed spacing', async () => {
    const work = new InMemoryStorage().work;
    const handed = await delaysHandedOver(work);
    let calls = 0;
    const c = createConsumer(work, 'fixed', () => { calls++; throw new Error('boom'); }, {
      name: 'A', retryDelayMs: 5_000, maxAttempts: 3,
    });
    await emit(work, 'fixed', { id: 'p' }, { id: 'p' });

    await c.poll();
    await advance(work, 3_000);
    await c.poll();
    expect(calls).toBe(1);
    await advance(work, 2_000);
    await c.poll();
    await advance(work, 3_000);
    await c.poll();
    expect(calls).toBe(2); // fixed 5s, not doubled to 10s
    await advance(work, 2_000);
    await c.poll();
    expect(calls).toBe(3);
    expect(handed.slice(0, 2)).toEqual([5_000, 5_000]);
    expect((await listDeadEvents(work, 'fixed', 'A'))[0]!.status).toBe('quarantined');
  });

  it('retryDelayMs as a function → the caller owns the schedule (attempt number is passed in)', async () => {
    const work = new InMemoryStorage().work;
    const handed = await delaysHandedOver(work);
    const asked: number[] = [];
    let calls = 0;
    const c = createConsumer(work, 'fn', () => { calls++; throw new Error('boom'); }, {
      name: 'A',
      retryDelayMs: (attempt) => { asked.push(attempt); return attempt * 1_000; },
    });
    await emit(work, 'fn', { id: 'p' }, { id: 'p' });

    await c.poll();
    expect(asked).toEqual([1]); // "1 failure so far" → wait before attempt 2
    await advance(work, 1_000);
    await c.poll();
    expect(calls).toBe(2);
    expect(asked).toEqual([1, 2]);
    await advance(work, 500);
    await c.poll();
    expect(calls).toBe(2); // second wait is 2s, not 1s
    await advance(work, 1_500);
    await c.poll();
    expect(calls).toBe(3);
    expect(handed.slice(0, 2)).toEqual([1_000, 2_000]);
  });

  it('retryDelayMs: 0 → back-to-back retries (the pre-backoff behavior, opt-in)', async () => {
    const work = new InMemoryStorage().work;
    let calls = 0;
    const c = createConsumer(work, 'zero', () => { calls++; throw new Error('boom'); }, {
      name: 'A', retryDelayMs: 0, maxAttempts: 4,
    });
    await emit(work, 'zero', { id: 'p' }, { id: 'p' });

    for (let i = 0; i < 4; i++) await c.poll(); // no clock movement at all
    expect(calls).toBe(4);
    expect((await listDeadEvents(work, 'zero', 'A'))[0]!.attempts).toBe(4);
  });

  it('maxAttempts: Infinity keeps retrying on the delay schedule and never quarantines', async () => {
    const work = new InMemoryStorage().work;
    let calls = 0;
    const c = createConsumer(work, 'inf', () => { calls++; throw new Error('boom'); }, {
      name: 'A', maxAttempts: Infinity, retryDelayMs: 1_000,
    });
    await emit(work, 'inf', { id: 'p' }, { id: 'p' });

    for (let i = 1; i <= 12; i++) {
      await c.poll();
      expect(calls).toBe(i);
      await advance(work, 1_000);
    }
    expect(await listDeadEvents(work, 'inf', 'A')).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it('a release clears the delay too — a released event is due immediately, not one hour later', async () => {
    const work = new InMemoryStorage().work;
    let broken = true;
    let calls = 0;
    const c = createConsumer(work, 'rel', (p: any) => {
      calls++;
      if (broken) throw new Error('boom');
    }, { name: 'A', maxAttempts: 2, retryDelayMs: 1_000 });
    await emit(work, 'rel', { id: 'p' }, { id: 'p' });

    await c.poll();
    await advance(work, 1_000);
    await c.poll();
    expect(calls).toBe(2);
    expect((await listDeadEvents(work, 'rel', 'A'))[0]!.status).toBe('quarantined');

    broken = false;
    expect(await retryDeadEvent(work, 'rel', 'A', 'p')).toBe(true);
    expect(await c.poll()).toBe(1); // no clock movement — the release is the operator saying "now"
    expect(calls).toBe(3);
  });

  it('a stored attempt count with no delay recorded is honoured: due now, and the stored count is READ, not discarded', async () => {
    const work = new InMemoryStorage().work;
    let calls = 0;
    const c = createConsumer(work, 'legacy', () => { calls++; throw new Error('boom'); }, {
      name: 'A', maxAttempts: 5, retryDelayMs: 1_000,
    });
    await emit(work, 'legacy', { id: 'p' }, { id: 'p' });
    await c.poll();
    expect(calls).toBe(1);
    // B13: the pre-K3 bare count (`evtatt` = 4, no nextAt) is the delivery row at 4 attempts with no delay recorded
    await eventsRowsOf(work, "UPDATE @event_deliveries SET attempts = 4, next_at = NULL WHERE topic = 'legacy' AND consumer = 'A'");

    await c.poll(); // no next_at to honour → due now
    expect(calls).toBe(2);
    const dead = await listDeadEvents(work, 'legacy', 'A');
    expect(dead[0]!.attempts).toBe(5); // 4 + this one → the old count was READ, not discarded
    expect(dead[0]!.status).toBe('quarantined');
  });
});

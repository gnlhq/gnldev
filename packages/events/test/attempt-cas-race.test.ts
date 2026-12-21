// The ATTEMPT counter under concurrency, plus the two ways the caller's own `retryDelayMs` can take the poll loop down with it.
//
// WHY THIS FILE EXISTS: `quarantine-cas-race.test.ts` pinned the race on the dead record. The write right before it — the attempt
// counter — had a WIDER window: the value it overwrote was read BEFORE the handler ran, so a `retryDeadEvent` landing anywhere in the
// handler's lifetime was silently undone; the budget and the backoff the release handed out did not survive.
//
// B13: on the new store the attempt counter is the delivery row's `attempts`, counted by the TAKE (inside the statement that takes
// the hold), the failure is written under the hold's token (`fail` answers `lost` when the row changed under the attempt), and a
// release matches a QUARANTINED row only (design §5 RELEASE), so a release cannot land inside an attempt: it is told false. The
// outcomes this file pinned are kept: a release still buys a FULL budget and means NOW, a lost write does not lose or skip the
// event, the caller's schedule cannot take the pass down. The moment of an interleaving is chosen at the store's operation boundary
// (the events domain's `fail`), or by a second consumer of the same name; the stored times are moved the store fixture's way.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { emit, createConsumer, listDeadEvents, retryDeadEvent } from '../src/index.js';
import { deliveryOf, eventsRowsOf, openedEventsOf, takeHoldElsewhere } from './_store-view.js';

/** Time passes by `ms` for the store: every stored time of the deliveries is that much earlier. */
const advance = (work: unknown, ms: number) =>
  eventsRowsOf(work, 'UPDATE @event_deliveries SET next_at = next_at - $1, first_at = first_at - $1 WHERE next_at IS NOT NULL OR first_at IS NOT NULL', [ms]);

/** Runs `before()` ahead of the store's `fail` on its `nth` call (1-based), once; the consumer, the store and the release are real. */
async function beforeNthFail(work: unknown, nth: number, before: () => Promise<void>): Promise<{ injected: () => number }> {
  const ops = (await openedEventsOf(work)) as any;
  const real = ops.fail.bind(ops);
  let n = 0;
  let injected = 0;
  vi.spyOn(ops, 'fail').mockImplementation(async (i: any) => {
    if (++n === nth) { injected++; await before(); }
    return real(i);
  });
  return { injected: () => injected };
}

/** What `fail` is handed as the retry delay, one per failure. */
async function delaysHandedOver(work: unknown): Promise<number[]> {
  const ops = (await openedEventsOf(work)) as any;
  const real = ops.fail.bind(ops);
  const out: number[] = [];
  vi.spyOn(ops, 'fail').mockImplementation(async (i: any) => { out.push(i.retryDelayMs); return real(i); });
  return out;
}

describe('@gnldev/events — the attempt counter vs. a concurrent release', () => {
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

  it('a release landing during the failed attempt still buys a FULL budget, not one attempt', async () => {
    const TOPIC = 'attbudget';
    const CONSUMER = 'A';
    const POISON = 'p1';
    const work = new InMemoryStorage().work;

    let calls = 0;
    const c = createConsumer(work, TOPIC, () => { calls++; throw new Error('poison'); },
      { name: CONSUMER, maxAttempts: 3, retryDelayMs: 0 });
    await emit(work, TOPIC, { n: 1 }, { id: POISON });

    await c.poll(); await c.poll(); await c.poll(); // budget of 3 burned → quarantined
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');

    expect(await retryDeadEvent(work, TOPIC, CONSUMER, POISON)).toBe(true); // release #1
    await c.poll(); await c.poll(); // 2 of the new budget's 3 attempts used

    // The third failure. Mid-write, an operator releases it AGAIN. The attempt holds the row, so that release matches nothing
    // and is told false; the failure quarantines the row; the operator's next release buys the fresh budget of 3.
    let answer: boolean | undefined;
    const hook = await beforeNthFail(work, 1, async () => { answer = await retryDeadEvent(work, TOPIC, CONSUMER, POISON); });
    await c.poll();
    expect(hook.injected()).toBe(1); // the interleaving really happened
    expect(answer).toBe(false);
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');
    expect(await retryDeadEvent(work, TOPIC, CONSUMER, POISON)).toBe(true); // release #2

    // How many attempts did the operator's release ACTUALLY buy? Count them.
    calls = 0;
    for (let i = 0; i < 10; i++) {
      if ((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status === 'quarantined') break;
      await c.poll();
    }
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');
    expect(calls).toBe(3); // 1 = the release was silently downgraded to a single retry
  });

  it('a release landing during the failed attempt means NOW, not one hour later', async () => {
    const TOPIC = 'attdelay';
    const CONSUMER = 'A';
    const POISON = 'p1';
    const work = new InMemoryStorage().work;

    let broken = true;
    const c = createConsumer(work, TOPIC, () => { if (broken) throw new Error('poison'); },
      { name: CONSUMER, maxAttempts: 2, retryDelayMs: 3_600_000 });
    await emit(work, TOPIC, { n: 1 }, { id: POISON });

    await c.poll(); // attempt 1
    await advance(work, 3_600_000);
    await c.poll(); // attempt 2 → quarantined
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');

    expect(await retryDeadEvent(work, TOPIC, CONSUMER, POISON)).toBe(true); // release #1 → due now

    // It fails twice more under the one-hour backoff; at the quarantining failure a release is attempted mid-write (told false).
    // A release clears the backoff — that is the whole point of retry-delay.test.ts's "a release clears the delay too". It has to
    // hold when the release is concurrent with the attempt, or it only holds when nothing else is happening.
    await c.poll(); // new budget, attempt 1 → pending an hour out
    await advance(work, 3_600_000);
    let answer: boolean | undefined;
    const hook = await beforeNthFail(work, 1, async () => { answer = await retryDeadEvent(work, TOPIC, CONSUMER, POISON); });
    await c.poll(); // attempt 2 → quarantined
    expect(hook.injected()).toBe(1);
    expect(answer).toBe(false);
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');

    // No clock movement at all: the operator said "now".
    expect(await retryDeadEvent(work, TOPIC, CONSUMER, POISON)).toBe(true);
    broken = false;
    expect(await c.poll()).toBe(1); // 0 = the release was pushed an hour into the future
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('delivered');
  });

  // Mutation-driven (X2): the branch reached when another writer moved the attempt under us — the discarded attempt's event is still
  // LIVE, so it may not be passed over: without that, a pass would finish a page, see no failure it admits to, and move the bookmark
  // beyond a never-delivered, never-quarantined event: the silent loss this package refuses, through the one branch nothing watched.
  // B13: the other writer's move is a new hold on the delivery row (another taker after an expiry); our failure write then answers
  // `lost` and writes nothing. The event is on page 1 of several.
  it('an attempt whose write was lost still keeps the event live — it is not scanned past', async () => {
    const work = new InMemoryStorage().work;
    const N = 120; // page size 50 → 3 pages
    const POISON = 'e3'; // page 1
    let broken = true;
    let armed = false;
    let raced = false;
    const seen: string[] = [];
    const p1 = createConsumer(work, 'attfrozen', async (_p, meta) => {
      if (meta.id === POISON && armed && !raced) {
        raced = true;
        await takeHoldElsewhere(work, 'attfrozen', 'A'); // another taker of the same consumer name moved the attempt mid-handler
      }
      if (meta.id === POISON && broken) throw new Error('poison');
      seen.push(meta.id);
    }, { name: 'A', maxAttempts: 5, retryDelayMs: 0 });
    for (let i = 0; i < N; i++) await emit(work, 'attfrozen', { id: `e${i}` }, { id: `e${i}` });

    // Pass 1: no race yet. The event's attempt count goes 0 → 1.
    expect(await p1.poll()).toBe(N - 1);
    expect(await deliveryOf(work, 'attfrozen', 'A', POISON)).toMatchObject({ attempts: 1 });

    // Pass 2: P1's take counts 2, the other taker moves it to 3 mid-handler, P1's failure write therefore loses.
    armed = true;
    expect(await p1.poll()).toBe(0);
    expect(raced).toBe(true);
    expect(await deliveryOf(work, 'attfrozen', 'A', POISON)).toMatchObject({ attempts: 3, hold_token: 'another-taker' }); // the other write stands, not P1's

    // The event was neither delivered nor given up on, so it must still be reachable once that hold is over.
    broken = false;
    await eventsRowsOf(work, "UPDATE @event_deliveries SET lease_until = 0 WHERE topic = 'attfrozen' AND status = 'held'");
    expect(await p1.poll()).toBe(1); // 0 = the event was passed over
    expect(seen).toContain(POISON);
    // ...and nothing recorded that it had been skipped, which is what makes the loss silent.
    expect(await listDeadEvents(work, 'attfrozen', 'A')).toEqual([]);
  });

  it('a retryDelayMs that throws does not kill the pass — the default schedule takes over', async () => {
    const work = new InMemoryStorage().work;
    const handed = await delaysHandedOver(work);
    const seen: string[] = [];
    const c = createConsumer(work, 'delaythrow',
      (_p, meta) => { if (meta.id === 'e1') throw new Error('poison'); seen.push(meta.id); },
      { name: 'A', retryDelayMs: () => { throw new Error('user delay fn exploded'); } });
    for (let i = 0; i < 10; i++) await emit(work, 'delaythrow', { i }, { id: `e${i}` });

    // Caller code throwing inside the catch block used to escape poll() entirely: 1 event
    // delivered out of 10, no attempt counter written, and every later poll died in the same
    // place — the head-of-line blocking this package exists to remove, through another door.
    expect(await c.poll()).toBe(9);
    expect(seen).toEqual(['e0', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9']);
    // The counter must NOT be skipped, or the event retries forever with no budget burn.
    const one = await deliveryOf(work, 'delaythrow', 'A', 'e1');
    expect(one).toMatchObject({ attempts: 1 });
    expect(handed).toEqual([60_000]);
    expect(one!.next_at - one!.first_at).toBeGreaterThanOrEqual(60_000);

    await advance(work, 60_000);
    expect(await c.poll()).toBe(0); // still broken, but the pass runs
    expect(await deliveryOf(work, 'delaythrow', 'A', 'e1')).toMatchObject({ attempts: 2 });
    expect(handed).toEqual([60_000, 120_000]); // the default schedule's second wait
  });

  it('a non-finite retryDelayMs is rejected — the same behavior on every adapter', async () => {
    // Infinity/NaN do not survive the JSON round-trip a SQLite/Postgres WorkStore does
    // (Infinity → null → 0 = due IMMEDIATELY), while InMemory keeps it and the event becomes
    // undue FOREVER. Same code, same options, opposite behavior per store. Reject it instead.
    for (const [topic, retryDelayMs] of [
      ['inf-fn', () => Infinity],
      ['inf-num', Infinity],
      ['nan-fn', () => NaN],
    ] as const) {
      const work = new InMemoryStorage().work;
      const handed = await delaysHandedOver(work);
      let calls = 0;
      const c = createConsumer(work, topic, () => { calls++; throw new Error('boom'); },
        { name: 'A', maxAttempts: 3, retryDelayMs: retryDelayMs as any });
      await emit(work, topic, { id: 'p' }, { id: 'p' });

      await c.poll();
      expect(calls).toBe(1);
      const att: any = await deliveryOf(work, topic, 'A', 'p');
      expect(Number.isFinite(att.next_at)).toBe(true); // Infinity/NaN never reaches the store
      expect(handed).toEqual([60_000]); // fell back to the default schedule

      await advance(work, 60_000);
      await c.poll();
      expect(calls).toBe(2); // 1 = the event is undue forever on this adapter and due at once on the next
    }
  });

  it('an event another process already delivered is not quarantined behind its back', async () => {
    const work = new InMemoryStorage().work;
    // Two processes, ONE consumer name (the supported way to scale a consumer horizontally).
    // While P1's attempt runs it HOLDS the event, so P2 does not deliver it — first pinned below. Once
    // P1 has held it for longer than `maxHoldMs` the hold runs out: P2 delivers and acks, and P1's
    // failure then arrives late.
    // maxAttempts 2: the attempt that ran out of hold counted, so P2's delivery is the second.
    const p2 = createConsumer(work, 'dup', () => {}, { name: 'A', maxAttempts: 2, retryDelayMs: 0, leaseMs: 30, maxHoldMs: 30 });
    const seenByP2: number[] = [];
    let raced = false;
    const p1 = createConsumer(work, 'dup', async () => {
      if (!raced) {
        raced = true;
        seenByP2.push(await p2.poll()); // held while it runs → 0
        await new Promise((r) => setTimeout(r, 80)); // past maxHoldMs: the hold has run out
        seenByP2.push(await p2.poll()); // → 1, delivered and acked
      }
      throw new Error('p1 lost the race');
    }, { name: 'A', maxAttempts: 2, retryDelayMs: 0, leaseMs: 30, maxHoldMs: 30 });
    await emit(work, 'dup', { id: 'p' }, { id: 'p' });

    expect(await p1.poll()).toBe(0); // P2 already marked it; P1 counts nothing
    expect(seenByP2).toEqual([0, 1]);
    expect((await deliveryOf(work, 'dup', 'A', 'p'))?.status).toBe('delivered'); // the event WAS delivered
    // ...so there is nothing to give up on. A dead-letter record here is a page at 3am for an
    // event that succeeded, and permanent audit history for a failure that never happened.
    expect(await listDeadEvents(work, 'dup', 'A')).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it('a store that offers no compare-and-set (the old documented fallback) is gone: the real in-memory store counts, quarantines and releases', async () => {
    // B13 (PL135): the hand-made WorkStore without `putIfMatch` had no port; it becomes the real in-memory store, and the facts the
    // fallback test pinned (the counter still advances, the quarantine still happens, the release still gets it delivered) are
    // asserted on it. A hand-made work store itself is refused with the store layer's no-port error (s2-… E6 guard).
    const work = new InMemoryStorage().work;
    let broken = true;
    let calls = 0;
    const c = createConsumer(work, 'nocas', () => { calls++; if (broken) throw new Error('boom'); },
      { name: 'A', maxAttempts: 2, retryDelayMs: 0 });
    await emit(work, 'nocas', { id: 'p' }, { id: 'p' });

    await c.poll();
    expect(await deliveryOf(work, 'nocas', 'A', 'p')).toMatchObject({ attempts: 1 }); // the counter still advances
    await c.poll();
    const dead = await listDeadEvents(work, 'nocas', 'A');
    expect(dead).toHaveLength(1);
    expect(dead[0]!.status).toBe('quarantined'); // ...and the quarantine still happens
    expect(dead[0]!.attempts).toBe(2);

    broken = false;
    expect(await retryDeadEvent(work, 'nocas', 'A', 'p')).toBe(true);
    expect(await c.poll()).toBe(1); // and the release still gets it delivered
    expect(calls).toBe(3);
  });
});

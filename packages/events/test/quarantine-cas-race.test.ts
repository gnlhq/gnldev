// The quarantine write and the release under a REAL interleaving, on the new store.
//
// B13: before the move the race was a one-`await`-wide window between a read of the dead record and a compare-and-set write
// (`evtdead:*`, `putIfMatch`), scheduled by a wrapper around the work store. The new store has no such window: an attempt HOLDS its
// delivery row (a hold token), the failure write is conditional on that token (`fail` answers `lost` when the row changed under
// it), and a release matches a QUARANTINED row only (design §5 RELEASE: `UPDATE … WHERE … status = 'quarantined'`; "a release is a
// STATUS, never a rewind"). The race outcome is the fact kept here: whatever lands concurrently stands, nothing is clobbered, the
// counter never loses a release, and the event stays live. The interleaving is scheduled at the store's operation boundary (the
// events domain's `fail`), the consumer, the release and the store being the real thing.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { emit, createConsumer, listDeadEvents, retryDeadEvent } from '../src/index.js';
import { openedEventsOf } from './_store-view.js';

const TOPIC = 'casrace';
const CONSUMER = 'A';
const POISON = 'p1';

describe('@gnldev/events — quarantine write vs. a concurrent release', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { error.mockRestore(); vi.restoreAllMocks(); });

  it('a release landing AFTER the attempt took its hold still survives: nothing is clobbered, the counter is not rolled back', async () => {
    const work = new InMemoryStorage().work;
    const seen: string[] = [];
    let broken = true;
    const c = createConsumer(work, TOPIC, async (_p, meta) => {
      if (broken && meta.id === POISON) throw new Error('poison');
      seen.push(meta.id);
    }, { name: CONSUMER, maxAttempts: 1, retryDelayMs: 0 });
    await emit(work, TOPIC, { n: 1 }, { id: POISON });

    // Pass 1 — first failure quarantines.
    await c.poll();
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');

    // Operator releases it. releases: 1.
    expect(await retryDeadEvent(work, TOPIC, CONSUMER, POISON)).toBe(true);
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.releases).toBe(1);

    // Pass 2 — the event comes back, fails again, and tries to re-quarantine. At the one moment the write cannot see it coming
    // (just before the store's failure write) a SECOND release is attempted through the real public function.
    const ops = (await openedEventsOf(work)) as any;
    const realFail = ops.fail.bind(ops);
    let injected = 0;
    let injectedAnswer: boolean | undefined;
    vi.spyOn(ops, 'fail').mockImplementation(async (i: any) => {
      injected++;
      injectedAnswer = await retryDeadEvent(work, TOPIC, CONSUMER, POISON);
      return realFail(i);
    });
    await c.poll();
    expect(injected).toBe(1); // the interleaving really happened

    // The attempt holds the row, so the concurrent release matches nothing (told false: no release is claimed that did not
    // happen), and the failure write quarantines the row again with the count it had: the release before stands, nothing rewinds.
    expect(injectedAnswer).toBe(false);
    const rec = (await listDeadEvents(work, TOPIC, CONSUMER))[0]!;
    expect(rec.status).toBe('quarantined');
    expect(rec.releases).toBe(1);

    // The release the operator IS told succeeded is real: the event is live and delivers once fixed.
    broken = false;
    expect(await retryDeadEvent(work, TOPIC, CONSUMER, POISON)).toBe(true);
    await c.poll();
    expect(seen).toContain(POISON);
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.releases).toBe(2);
  });
});

// The OTHER side of the same window: two releases landing together (an operator double-clicking, two panels, a retry script and a
// human). Today's engine counted both (a read → modify → put per release, later a CAS). The store's release is ONE conditional
// statement on a quarantined row: of two at once one matches, so `releases` counts each release once; the other is told false
// (design §5 RELEASE: "Of two releases at once one matches ... CHOSEN BY THE WRITER: a second release of a row that is still
// `released` returns `false`").
describe('@gnldev/events — retryDeadEvent vs. a concurrent retryDeadEvent', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { error.mockRestore(); });

  it('two releases landing together: exactly one takes effect and is counted once — `releases` is never wrong', async () => {
    const work = new InMemoryStorage().work;
    let broken = true;
    const seen: string[] = [];
    const c = createConsumer(work, TOPIC, (_p, meta) => {
      if (broken && meta.id === POISON) throw new Error('poison');
      seen.push(meta.id);
    }, { name: CONSUMER, maxAttempts: 1, retryDelayMs: 0 });
    await emit(work, TOPIC, { n: 1 }, { id: POISON });

    await c.poll(); // first failure → quarantined
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.status).toBe('quarantined');

    const answers = await Promise.all([retryDeadEvent(work, TOPIC, CONSUMER, POISON), retryDeadEvent(work, TOPIC, CONSUMER, POISON)]);
    expect(answers.filter(Boolean)).toHaveLength(1); // the release told true is the one that happened
    expect((await listDeadEvents(work, TOPIC, CONSUMER))[0]!.releases).toBe(1); // each effective release counted once

    // And the release is still a release: the event comes back and delivers.
    broken = false;
    expect(await c.poll()).toBe(1);
    expect(seen).toContain(POISON);
    const after = (await listDeadEvents(work, TOPIC, CONSUMER))[0]!;
    expect(after.status).toBe('delivered');
    expect(after.releases).toBe(1); // the count survives delivery — it is audit history
  });

  it('`releases` is monotonic across a re-quarantine + release cycle', async () => {
    const work = new InMemoryStorage().work;
    let broken = true;
    const c = createConsumer(work, 'monotonic', (_p, meta) => { if (broken && meta.id === POISON) throw new Error('poison'); },
      { name: CONSUMER, maxAttempts: 1, retryDelayMs: 0 });
    await emit(work, 'monotonic', { n: 1 }, { id: POISON });

    await c.poll();
    for (let expected = 1; expected <= 3; expected++) {
      expect(await retryDeadEvent(work, 'monotonic', CONSUMER, POISON)).toBe(true);
      expect((await listDeadEvents(work, 'monotonic', CONSUMER))[0]!.releases).toBe(expected);
      await c.poll(); // fails again → re-quarantined, carrying the count forward
    }
    expect((await listDeadEvents(work, 'monotonic', CONSUMER))[0]!.status).toBe('quarantined');

    broken = false;
    expect(await retryDeadEvent(work, 'monotonic', CONSUMER, POISON)).toBe(true);
    expect(await c.poll()).toBe(1);
    expect((await listDeadEvents(work, 'monotonic', CONSUMER))[0]!.releases).toBe(4);
  });
});

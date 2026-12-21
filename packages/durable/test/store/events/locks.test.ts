// THE LOCK ORDER of the events tables (design §5, plan §2.8 "Lock record"), read from the store layer's lock record on
// every store: each events transaction takes a subset of `mark_intents`/`subjects` → `organizations` (emit only, the
// marks first) → `event_consumers` → `event_topics` → `events` → `event_deliveries`, in that order, and event rows
// in ascending `(topic, seq)` when several are taken by `seq`.
import { expect } from 'vitest';
import { observeLocks } from '../../../src/store/port.js';
import { ageRows, drain, eachLeg, openEvents } from './fixture.js';

const RANK: Record<string, number> = { mark_intents: 0, subjects: 1, organizations: 2, event_consumers: 3, event_topics: 4, events: 5, event_deliveries: 6 };

eachLeg('events lock order', (leg, it) => {
  it('every events transaction takes its rows in THE LOCK ORDER, event rows by ascending seq', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    const rec = observeLocks(store);
    for (let i = 0; i < 4; i++) await ev.emit({ topic: 't', payload: i, orgId: 'o', resourceId: `p${i % 2}`, maxDepth: 100 });
    await ev.readPage({ topic: 't', consumer: 'c', pageSize: 2 });
    await drain(ev, 't', 'c');
    await ev.readPage({ topic: 't', consumer: 'q' });
    for (const row of await ev.dueDeliveries({ topic: 't', consumer: 'q' })) {
      const t = await ev.take({ topic: 't', consumer: 'q', due: row, maxAttempts: 1, leaseMs: 60_000 });
      if (t.outcome === 'held') await ev.fail({ holder: t.holder, maxAttempts: 1, retryDelayMs: 0, error: 'x' });
    }
    const [dead] = await ev.listDeadEvents({ topic: 't', consumer: 'q' });
    await ev.retryDeadEvent({ topic: 't', consumer: 'q', eventId: dead!.id });
    await ev.removeConsumer({ topic: 't', consumer: 'q', batchSize: 2 });
    await ageRows(store, 'events', 'created_at', 't', 3_600_000);
    await ev.sweepEvents({ deliveredHorizonMs: 60_000, batchSize: 3 });
    await ev.emit({ topic: 't', payload: 'x', orgId: 'o', resourceId: 'p0' });
    await ev.eraseEvents({ orgId: 'o', subjectId: 'p0' });
    rec.stop();
    const txs = rec.transactions.filter((t) => t.outcome === 'committed' && t.label?.startsWith('events.'));
    expect(new Set(txs.map((t) => t.label))).toEqual(new Set(['events.emit', 'events.number', 'events.page', 'events.release', 'events.retire', 'events.removeDeliveries', 'events.removeConsumer', 'events.sweep', 'events.erase']));
    for (const t of txs) {
      const ranks = t.locks.map((l) => RANK[l.table]);
      expect(ranks.every((r) => r !== undefined), `${t.label} names ${t.locks.map((l) => l.table)}`).toBe(true);
      expect(ranks, `${t.label}: ${t.locks.map((l) => l.table).join(' → ')}`).toEqual([...ranks].sort((a, b) => a! - b!));
      const bySeq = t.locks.filter((l) => l.table === 'events' && l.key.length === 2).map((l) => l.key[1] as number);
      expect(bySeq, `${t.label}: event rows by seq`).toEqual([...bySeq].sort((a, b) => a - b));
    }
    // The page that created a consumer took the consumer's key, then the topic's counter, then the events, then its rows.
    const creation = txs.find((t) => t.label === 'events.page' && t.locks.some((l) => l.table === 'event_topics'))!;
    expect([...new Set(creation.locks.map((l) => l.table))]).toEqual(['event_consumers', 'event_topics', 'events', 'event_deliveries']);
    await store.close();
  });
});

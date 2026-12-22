// Test helper (B13): what today's tests read from the work store's `evt*` keys, read from the events tables of the new store.
import { eventsRowsOf, openedEventsOf } from '@gnldev/durable/events-store';

export { eventsRowsOf, openedEventsOf };

/** The delivery row of one event for one consumer (`undefined` when none). Event ids are the visible ids of system events. */
export async function deliveryOf(work: unknown, topic: string, consumer: string, eventId: string): Promise<Record<string, any> | undefined> {
  const r = await eventsRowsOf(work,
    'SELECT d.* FROM @event_deliveries d JOIN @events e ON e.topic = d.topic AND e.seq = d.seq WHERE d.topic = $1 AND d.consumer = $2 AND e.event_id = $3',
    [topic, consumer, eventId]);
  return r[0];
}

/** Another poll's start after an expiry: the hold on the delivery row is now another taker's (a new token, one more attempt). */
export async function takeHoldElsewhere(work: unknown, topic: string, consumer: string): Promise<void> {
  await eventsRowsOf(work, "UPDATE @event_deliveries SET hold_token = 'another-taker', attempts = attempts + 1 WHERE topic = $1 AND consumer = $2 AND status = 'held'", [topic, consumer]);
}

/** What the old `evtatt` record said: `{ n }`, the attempts started for the event; `undefined` when none was spent. */
export async function attRecOf(s: { work?: unknown }, topic: string, consumer: string, id: string): Promise<{ n: number; firstAt: number | undefined; gen: number } | undefined> {
  const d = await deliveryOf(s.work, topic, consumer, id);
  // A server engine hands BIGINT columns back as strings; the record's numbers are numbers on every engine.
  return d && Number(d.attempts) > 0 ? { n: Number(d.attempts), firstAt: d.first_at == null ? undefined : Number(d.first_at), gen: Number(d.releases) } : undefined;
}

/** Whether the consumer's delivery of the event was acknowledged. */
export async function ackedRowOf(s: { work?: unknown }, topic: string, consumer: string, id: string): Promise<boolean> {
  return (await deliveryOf(s.work, topic, consumer, id))?.status === 'delivered';
}

/** Everything the consumer left for the topic in the new tables, as one string (to compare before and after a pass). */
export async function consumerSnapshot(s: { work?: unknown }, topic: string, consumer: string): Promise<string> {
  const c = await eventsRowsOf(s.work, 'SELECT * FROM @event_consumers WHERE topic = $1 AND consumer = $2', [topic, consumer]);
  const d = await eventsRowsOf(s.work, 'SELECT * FROM @event_deliveries WHERE topic = $1 AND consumer = $2 ORDER BY seq', [topic, consumer]);
  return JSON.stringify([c, d]);
}

/** The consumer's row: its cursor over the numbered log, status, last poll. */
export async function consumerOf(work: unknown, topic: string, consumer: string): Promise<Record<string, any> | undefined> {
  return (await eventsRowsOf(work, 'SELECT * FROM @event_consumers WHERE topic = $1 AND consumer = $2', [topic, consumer]))[0];
}

/** Counts the polls of consumers on `work`: each poll reads its page through the events domain's `readPage`. Returns the counter and the restore. */
export async function countReads(work: unknown, vi: { spyOn: (o: any, m: string) => any }, delayMs = 0): Promise<{ readonly times: number[]; restore(): void }> {
  const ops = (await openedEventsOf(work)) as any;
  const orig = ops.readPage.bind(ops);
  const times: number[] = [];
  const spy = vi.spyOn(ops, 'readPage').mockImplementation(async (...a: any[]) => {
    times.push(Date.now());
    const r = await orig(...a);
    if (delayMs > 0) await new Promise((res) => setTimeout(res, delayMs));
    return r;
  });
  return { times, restore: () => spy.mockRestore() };
}

// The events domain's NEW rules (plan A12; design §5 events, §9g.2 (8), (9)), the ones today's 0.18 suite cannot catch
// because today's code does not have them: the marks at emit (EventOwnerDeletedError), the backlog count of `maxDepth`
// and its refusal's names, THE ID REBUILD over a plain stored id (isolation of the same id in two owners), the release as
// a status (a second release is `false`), the two retention horizons and their floors, `removeConsumer`, the dead
// letters' store clock and order, the port scope of the global log. On every store.
import { expect } from 'vitest';
import { EventBacklogRefusedError, EventOwnerDeletedError } from '../../../src/store/events/errors.js';
import { orgView, personView } from '../../../src/store/views.js';
import { StoreViewRefusedError } from '../../../src/store/errors.js';
import type { EventsOps } from '../../../src/store/events/types.js';
import { ageRows, countRows, drain, eachLeg, logClaims, logState, openEvents, tick } from './fixture.js';

/** One delivery taken and failed until it is quarantined (maxAttempts 1). */
async function quarantine(ev: EventsOps, topic: string, consumer: string): Promise<void> {
  await ev.readPage({ topic, consumer });
  for (const row of await ev.dueDeliveries({ topic, consumer })) {
    const t = await ev.take({ topic, consumer, due: row, maxAttempts: 1, leaseMs: 60_000 });
    if (t.outcome === 'held') expect(await ev.fail({ holder: t.holder, maxAttempts: 1, retryDelayMs: 0, error: 'boom' })).toBe('quarantined');
  }
}

eachLeg('events rules', (leg, it) => {
  it('emit: the id is today\'s owned form rebuilt from the key; the same id in two owners and in the root scope is three events', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    const a = await ev.emit({ topic: 't', payload: { n: 1 }, id: 'x', orgId: 'acme' });
    await tick();
    const b = await ev.emit({ topic: 't', payload: { n: 2 }, id: 'x', orgId: 'beta', resourceId: 'ann' });
    await tick();
    const c = await ev.emit({ topic: 't', payload: { n: 3 }, id: 'x' });
    await tick();
    const p = await ev.emit({ topic: 't', payload: { n: 4 }, id: 'x', resourceId: 'ann' });
    await tick();
    expect([a, b, c, p]).toEqual([
      { id: '~o~acme::x', written: true }, { id: '~o~beta:ann:x', written: true }, { id: 'x', written: true }, { id: '~o~:ann:x', written: true },
    ]);
    // A repeat in its owner returns the same id and writes nothing (while retained, E9).
    expect(await ev.emit({ topic: 't', payload: { n: 9 }, id: 'x', orgId: 'acme' })).toEqual({ id: '~o~acme::x', written: false });
    expect(await countRows(store, 'events', { topic: 't' })).toBe(4);
    // A system event emitted with no id gets a UUID (PL101d), on every store.
    expect((await ev.emit({ topic: 't', payload: null })).id).toMatch(/^[0-9a-f-]{36}$/);
    // The handler's meta: the rebuilt id and the owner parts, absent when ''.
    await ev.readPage({ topic: 't', consumer: 'c' });
    const seen = [];
    for (const row of await ev.dueDeliveries({ topic: 't', consumer: 'c' })) {
      const t = await ev.take({ topic: 't', consumer: 'c', due: row, maxAttempts: 8, leaseMs: 60_000 });
      if (t.outcome === 'held') seen.push(t.event);
    }
    expect(seen.slice(0, 4)).toEqual([
      { id: '~o~acme::x', topic: 't', payload: { n: 1 }, orgId: 'acme' },
      { id: '~o~beta:ann:x', topic: 't', payload: { n: 2 }, orgId: 'beta', resourceId: 'ann' },
      { id: 'x', topic: 't', payload: { n: 3 } },
      { id: '~o~:ann:x', topic: 't', payload: { n: 4 }, resourceId: 'ann' },
    ]);
    await store.close();
  });

  it('emit for a person being erased, or an organization being purged, is refused with the permanent EventOwnerDeletedError; a repeat of a stored id too', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    await ev.emit({ topic: 't', payload: 1, id: 'kept', orgId: 'o', resourceId: 'p' });
    await store.owners.beginPersonErasure({ orgId: 'o', subjectId: 'p', erasureId: 'e1' });
    await expect(ev.emit({ topic: 't', payload: 2, orgId: 'o', resourceId: 'p' })).rejects.toMatchObject({ name: 'EventOwnerDeletedError', reason: 'erasing', retryable: false });
    await expect(ev.emit({ topic: 't', payload: 2, id: 'kept', orgId: 'o', resourceId: 'p' })).rejects.toBeInstanceOf(EventOwnerDeletedError);
    // Another person of the organization, and the same person in the root scope (H9), are not marked.
    expect((await ev.emit({ topic: 't', payload: 3, orgId: 'o', resourceId: 'q' })).written).toBe(true);
    expect((await ev.emit({ topic: 't', payload: 4, resourceId: 'p' })).written).toBe(true);
    await ev.emit({ topic: 't', payload: 5, orgId: 'gone' });
    await store.owners.beginOrganizationPurge({ orgId: 'gone' });
    await expect(ev.emit({ topic: 't', payload: 6, orgId: 'gone' })).rejects.toMatchObject({ name: 'EventOwnerDeletedError', reason: 'purging' });
    await expect(ev.emit({ topic: 't', payload: 6, orgId: 'gone', resourceId: 'z' })).rejects.toMatchObject({ reason: 'purging' });
    expect(await countRows(store, 'events', { topic: 't' })).toBe(4);
    // A never-seen organization gets its row at its first emit (X1).
    await ev.emit({ topic: 't', payload: 7, orgId: 'fresh' });
    expect(await countRows(store, 'organizations', { org_id: 'fresh' })).toBe(1);
    await store.close();
  });

  it('maxDepth counts the organization\'s BACKLOG behind the slowest caught-up consumer, not everything written; its refusal names that consumer', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    for (let i = 0; i < 3; i++) await ev.emit({ topic: 't', payload: i, orgId: 'o', maxDepth: 3 });
    // No consumer: every retained event counts (E2).
    await expect(ev.emit({ topic: 't', payload: 3, orgId: 'o', maxDepth: 3 })).rejects.toThrow(/no consumer/);
    // Another organization's backlog is its own.
    expect((await ev.emit({ topic: 't', payload: 0, orgId: 'other', maxDepth: 3 })).written).toBe(true);
    expect(await drain(ev, 't', 'slow')).toBe(4);
    // Read: the backlog is empty again, although 3 events are stored (today: refused, it counts all ever written).
    for (let i = 0; i < 3; i++) await ev.emit({ topic: 't', payload: i, orgId: 'o', maxDepth: 3 });
    const e = await ev.emit({ topic: 't', payload: 9, orgId: 'o', maxDepth: 3 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(EventBacklogRefusedError);
    expect((e as EventBacklogRefusedError).detail).toMatchObject({ depth: 4, maxDepth: 3, unnumbered: 4, floor: { consumer: 'slow' } });
    expect(String((e as Error).message)).toMatch(/'slow'/);
    // A repeat of a stored id is never refused by the count (it writes nothing).
    await ev.emit({ topic: 't', payload: 9, id: 'r', orgId: 'r' });
    expect(await ev.emit({ topic: 't', payload: 9, id: 'r', orgId: 'r', maxDepth: 0 })).toEqual({ id: '~o~r::r', written: false });
    expect(await countRows(store, 'events', { topic: 't' })).toBe(8);
    await store.close();
  });

  it('release is a STATUS: the cursor never moves back, a second release of a still-released row is false and counts nothing', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    const { id } = await ev.emit({ topic: 't', payload: 'p', orgId: 'o', resourceId: 'u' });
    await tick();
    await ev.emit({ topic: 't', payload: 'q', id: 'q' });
    await quarantine(ev, 't', 'c');
    const cursor = (await logState(store, 't')).consumers[0]!.cursor;
    expect(await ev.retryDeadEvent({ topic: 't', consumer: 'c', eventId: id })).toBe(true);
    expect(await ev.retryDeadEvent({ topic: 't', consumer: 'c', eventId: id })).toBe(false);
    // A plain id does not name an owned event (the owner is in the key).
    expect(await ev.retryDeadEvent({ topic: 't', consumer: 'c', eventId: id.split(':').pop()! })).toBe(false);
    const st = await logState(store, 't');
    expect(st.consumers[0]!.cursor).toBe(cursor);
    expect(st.deliveries.find((d) => d.status === 'released')).toMatchObject({ attempts: 0, releases: 1, dead: true });
    const dead = await ev.listDeadEvents({ topic: 't', consumer: 'c' });
    expect(dead.map((d) => [d.id, d.status, d.releases])).toEqual([[id, 'released', 1], ['q', 'quarantined', undefined]]);
    expect(dead[1]!.releasedAt).toBeUndefined();
    // The released row is found by the open index at the next poll; delivered, it stays a dead letter, `delivered`.
    expect(await drain(ev, 't', 'c')).toBe(1);
    expect((await ev.listDeadEvents({ topic: 't', consumer: 'c' })).map((d) => d.status)).toEqual(['delivered', 'quarantined']);
    expect(await ev.retryDeadEvent({ topic: 't', consumer: 'c', eventId: id })).toBe(false);
    await store.close();
  });

  it('a dead letter\'s time is the store\'s clock; the list is in seq order; re-quarantined after a release, releasedAt is absent', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    const a = await ev.emit({ topic: 't', payload: 1 });
    await tick();
    const b = await ev.emit({ topic: 't', payload: 2 });
    await quarantine(ev, 't', 'c');
    // After a's second quarantine, b's is the older one: the dead index's dead_at order is not the list's order.
    await ageRows(store, 'event_deliveries', 'dead_at', 't', 3_600_000);
    expect(await ev.retryDeadEvent({ topic: 't', consumer: 'c', eventId: a.id })).toBe(true);
    await quarantine(ev, 't', 'c');
    const dead = await ev.listDeadEvents({ topic: 't', consumer: 'c' });
    expect(dead.map((d) => d.id)).toEqual([a.id, b.id]);
    expect(dead[0]).toMatchObject({ status: 'quarantined', releases: 1, attempts: 1, error: 'boom' });
    expect(dead[0]!.releasedAt).toBeUndefined();
    expect(Math.abs(dead[0]!.at - Date.now())).toBeLessThan(60_000);
    await store.close();
  });

  it('retention: the delivered horizon deletes only events below every active cursor with no open row of any consumer and no dead row', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    for (let i = 0; i < 6; i++) await ev.emit({ topic: 't', payload: i, id: `e${i}` });
    expect(await drain(ev, 't', 'fast')).toBe(6);
    // `slow` reads a page of 2 (its rows open), `dead` quarantines everything.
    await ev.readPage({ topic: 't', consumer: 'slow', pageSize: 2 });
    await quarantine(ev, 't', 'dead');
    await ageRows(store, 'events', 'created_at', 't', 3_600_000);
    expect((await ev.sweepEvents({ deliveredHorizonMs: 60_000 })).deleted).toBe(0);
    expect(await drain(ev, 't', 'slow')).toBe(6);
    // `dead`'s rows are dead letters: the delivered horizon keeps them (the dead horizon is unset).
    expect((await ev.sweepEvents({ deliveredHorizonMs: 60_000 })).deleted).toBe(0);
    await ageRows(store, 'event_deliveries', 'dead_at', 't', 3_600_000);
    // The dead horizon counts from dead_at (H10): every dead row older than it.
    expect((await ev.sweepEvents({ deliveredHorizonMs: 60_000, deadHorizonMs: 60_000 })).deleted).toBe(6);
    const st = await logState(store, 't');
    expect(st.events).toEqual([]);
    expect(st.deliveries).toEqual([]);
    // The cursors and the counter stay: a gap is safe; an id after retention makes a new event (E9).
    expect(st.counter).toBe(6);
    expect(await ev.emit({ topic: 't', payload: 'again', id: 'e0' })).toEqual({ id: 'e0', written: true });
    await store.close();
  });

  it('retention\'s floor is held by an active consumer behind, even one still catching up, and released by removeConsumer', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    for (let i = 0; i < 4; i++) await ev.emit({ topic: 't', payload: i });
    expect(await drain(ev, 't', 'a')).toBe(4);
    await ev.readPage({ topic: 't', consumer: 'b', pageSize: 1 });
    await ev.dueDeliveries({ topic: 't', consumer: 'b' }).then(async (rows) => {
      for (const row of rows) { const t = await ev.take({ topic: 't', consumer: 'b', due: row, maxAttempts: 8, leaseMs: 60_000 }); if (t.outcome === 'held') await ev.acknowledge({ holder: t.holder }); }
    });
    await ageRows(store, 'events', 'created_at', 't', 3_600_000);
    const r = await ev.sweepEvents({ deliveredHorizonMs: 60_000, idleAfterMs: 0 });
    expect(r.deleted).toBe(1);
    expect(r.idle.find((c) => c.consumer === 'b')).toMatchObject({ cursorSeq: 1, holds: ['retention'] });
    // b's one delivery row went with its event (deliveries go with their event).
    expect(await ev.removeConsumer({ topic: 't', consumer: 'b' })).toEqual({ removed: true, deliveries: 0 });
    expect((await ev.sweepEvents({ deliveredHorizonMs: 60_000 })).deleted).toBe(3);
    // A removed name polled again is a NEW consumer at the head of what is retained.
    expect(await ev.readPage({ topic: 't', consumer: 'b' })).toMatchObject({ outcome: 'read', created: true, read: 0 });
    await store.close();
  });

  it('removeConsumer deletes held rows too: the holder\'s renewal and late acknowledgement match nothing; a retired name delivers nothing', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    await ev.emit({ topic: 't', payload: 1 });
    await ev.readPage({ topic: 't', consumer: 'c' });
    const [row] = await ev.dueDeliveries({ topic: 't', consumer: 'c' });
    const t = await ev.take({ topic: 't', consumer: 'c', due: row!, maxAttempts: 8, leaseMs: 60_000 });
    if (t.outcome !== 'held') throw new Error('not held');
    expect(await ev.removeConsumer({ topic: 't', consumer: 'c' })).toEqual({ removed: true, deliveries: 1 });
    expect(await ev.renew({ holder: t.holder, leaseMs: 60_000 })).toBe(false);
    // The name made again: a new row with another row_id, so the old holder's acknowledgement matches nothing (H1).
    await ev.readPage({ topic: 't', consumer: 'c' });
    expect(await ev.acknowledge({ holder: t.holder })).toBe(false);
    expect(await ev.removeConsumer({ topic: 't', consumer: 'none' })).toEqual({ removed: false, deliveries: 0 });
    expect(logClaims(await logState(store, 't'))).toEqual([]);
    await store.close();
  });

  it('a removal that stopped at its mark is finished by the sweep; until then the retired name delivers nothing', async () => {
    const f = await openEvents(await leg.fresh());
    const ev = f.events;
    await ev.emit({ topic: 't', payload: 1 });
    await ev.readPage({ topic: 't', consumer: 'c' });
    // The removal stops after its mark's transaction (its two statements): the first statement of the batches fails.
    f.arm({ operation: 'events.removeConsumer', statement: 3, mode: { kind: 'throw' } });
    await expect(ev.removeConsumer({ topic: 't', consumer: 'c' })).rejects.toThrow(/injected/);
    expect(await ev.readPage({ topic: 't', consumer: 'c' })).toEqual({ outcome: 'retired' });
    expect((await ev.sweepEvents()).finishedRemovals).toBe(1);
    expect((await logState(f.store, 't')).consumers).toEqual([]);
    expect((await logState(f.store, 't')).deliveries).toEqual([]);
    await f.store.close();
  });

  it('the global log is read through the store itself: an organization\'s port is refused, and narrows the dead letters to its own', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    const mine = await ev.emit({ topic: 't', payload: 1, orgId: 'acme', resourceId: 'ann' });
    const theirs = await ev.emit({ topic: 't', payload: 2, orgId: 'beta' });
    await quarantine(ev, 't', 'c');
    const acme = orgView(store, 'acme');
    await expect(ev.readPage({ via: acme, topic: 't', consumer: 'c' })).rejects.toBeInstanceOf(StoreViewRefusedError);
    await expect(ev.sweepEvents({ via: acme })).rejects.toBeInstanceOf(StoreViewRefusedError);
    expect((await ev.listDeadEvents({ via: acme, topic: 't', consumer: 'c' })).map((d) => d.id)).toEqual([mine.id]);
    expect((await ev.listDeadEvents({ via: personView(acme, 'bob'), topic: 't', consumer: 'c' }))).toEqual([]);
    expect(await ev.retryDeadEvent({ via: acme, topic: 't', consumer: 'c', eventId: theirs.id })).toBe(false);
    expect(await ev.retryDeadEvent({ via: acme, topic: 't', consumer: 'c', eventId: mine.id })).toBe(true);
    // An emit through the organization's port is REFUSED, as today's (the log is one for every organization); nothing is written.
    const before = await logState(store, 't');
    await expect(ev.emit({ via: acme, topic: 't', payload: 3, id: 'v' })).rejects.toThrow(/@gnldev\/events: emit was handed organization 'acme''s work store.*Pass the root storage's work with \{ orgId \}\./);
    expect(await logState(store, 't')).toEqual(before);
    expect((await ev.emit({ topic: 't', payload: 3, id: 'v', orgId: 'acme' })).id).toBe('~o~acme::v');
    await store.close();
  });

  it('the eraser deletes the person\'s events with their delivery rows (dead errors included), not the cursors or the counter', async () => {
    const { store, events: ev } = await openEvents(await leg.fresh());
    await ev.emit({ topic: 't', payload: 1, orgId: 'o', resourceId: 'p' });
    await tick();
    await ev.emit({ topic: 't', payload: 2, orgId: 'o', resourceId: 'q' });
    await tick();
    await ev.emit({ topic: 't', payload: 3, resourceId: 'p' });
    await quarantine(ev, 't', 'c');
    await ev.emit({ topic: 'u', payload: 4, orgId: 'o', resourceId: 'p' }); // not numbered yet
    expect(await ev.eraseEvents({ orgId: 'o', subjectId: 'p' })).toEqual({ deleted: 2 });
    const st = await logState(store, 't');
    expect(st.events.map((e) => [e.org, e.owner])).toEqual([['', 'p'], ['o', 'q']]);
    expect(st.deliveries.map((d) => d.seq)).toEqual([2, 3]);
    expect(st.consumers[0]!.cursor).toBe(3);
    expect(logClaims(st)).toEqual([]);
    expect(await ev.eraseEvents({ orgId: 'o' })).toEqual({ deleted: 1 });
    await store.close();
  });
});

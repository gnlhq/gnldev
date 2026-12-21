// The events domain's races under THE INTERLEAVING STEPPER (plan §2.8 "Races", A12 DONE; stepper.ts): one call held
// before its statement N, for EVERY N of its path (counted by the recorder on a scratch call), while the other runs
// inside the window; then released. On every store (SQLite, one writer, runs the second after the first's window).
//   - two emitters of one event id: one row, one `written`, the same owned id to both;
//   - numbering held while a page is read: no cursor passes a `seq` that commits later, and every event is delivered;
//   - two takers of one delivery: one holder token;
//   - a sweep batch against a new consumer's creation on one topic: nothing deleted under the consumer, no orphan row;
//   - `removeConsumer` against a page of the same consumer: gone whole, or active with its rows;
//   - an emit against the person's erasure mark, both ways: committed before the mark (and the eraser reaches it), or refused.
import { expect } from 'vitest';
import { stepAt } from '../stepper.js';
import { ageRows, countRows, drain, eachLeg, logClaims, logState, openEvents, type EventsStore } from './fixture.js';

async function statementsOf(r: EventsStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call().catch(() => undefined);
  return r.since(op, m).length;
}
const value = <T>(s: PromiseSettledResult<T>): T => { if (s.status === 'rejected') throw s.reason; return s.value; };

eachLeg('events races', (leg, it) => {
  it('two emitters of one event id, stepped at every statement: one row, one written, the same owned id', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    const N = await statementsOf(r, 'events.emit', () => ev.emit({ topic: 'scratch', payload: 1, id: 'k', orgId: 'scratch', resourceId: 'p' }));
    expect(N).toBeGreaterThanOrEqual(5);
    for (let n = 1; n <= N; n++) {
      const orgId = `o${n}`;
      const out = await stepAt(r, 'events.emit', n, () => ev.emit({ topic: 't', payload: 'a', id: 'k', orgId, resourceId: 'p' }), () => ev.emit({ topic: 't', payload: 'b', id: 'k', orgId, resourceId: 'p' }));
      expect(out.reachedHold).toBe(true);
      const a = value(out.first);
      const b = value(out.second);
      expect([a.id, b.id]).toEqual([`~o~${orgId}:p:k`, `~o~${orgId}:p:k`]);
      expect([a.written, b.written].filter(Boolean)).toHaveLength(1);
      expect(await countRows(r.store, 'events', { topic: 't', org_id: orgId })).toBe(1);
      expect(await countRows(r.store, 'subjects', { org_id: orgId, subject_id: 'p' })).toBe(1);
    }
    await r.store.close();
  }, 120_000);

  it('numbering held at every statement while a page is read: no cursor passes a seq that commits later; every event is delivered', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    await ev.emit({ topic: 'scratch', payload: 0 });
    await ev.numberEvents({ topic: 'scratch' });
    await ev.emit({ topic: 'scratch', payload: 1 });
    const N = await statementsOf(r, 'events.numberEvents', () => ev.numberEvents({ topic: 'scratch' }));
    expect(N).toBeGreaterThanOrEqual(5);
    for (let n = 1; n <= N; n++) {
      const topic = `t${n}`;
      for (let i = 0; i < 3; i++) await ev.emit({ topic, payload: i });
      await drain(ev, topic, 'c');
      await ev.emit({ topic, payload: 'late' });
      const out = await stepAt(r, 'events.numberEvents', n, () => ev.numberEvents({ topic }), () => ev.readPage({ topic, consumer: 'c' }));
      expect(out.reachedHold).toBe(true);
      value(out.first);
      value(out.second);
      expect(logClaims(await logState(r.store, topic))).toEqual([]);
      await drain(ev, topic, 'c');
      const st = await logState(r.store, topic);
      expect(logClaims(st)).toEqual([]);
      expect(st.events.map((e) => e.seq).sort()).toEqual([1, 2, 3, 4]);
      expect(st.deliveries.map((d) => [d.seq, d.status])).toEqual([[1, 'delivered'], [2, 'delivered'], [3, 'delivered'], [4, 'delivered']]);
    }
    await r.store.close();
  }, 120_000);

  it('two takers of one delivery, stepped at every statement: one holder token', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    const take = async (topic: string) => { const [row] = await ev.dueDeliveries({ topic, consumer: 'c' }); return row!; };
    await ev.emit({ topic: 'scratch', payload: 0 });
    await ev.readPage({ topic: 'scratch', consumer: 'c' });
    const due0 = await take('scratch');
    const N = await statementsOf(r, 'events.take', () => ev.take({ topic: 'scratch', consumer: 'c', due: due0, maxAttempts: 8, leaseMs: 60_000 }));
    // The conditional update, then the event read with the holder's lease: one join on SQL, two finds on MongoDB.
    expect(N).toBe(leg.name === 'mongodb' ? 3 : 2);
    for (let n = 1; n <= N; n++) {
      const topic = `t${n}`;
      await ev.emit({ topic, payload: n });
      await ev.readPage({ topic, consumer: 'c' });
      const due = await take(topic);
      const call = () => ev.take({ topic, consumer: 'c', due, maxAttempts: 8, leaseMs: 60_000 });
      const out = await stepAt(r, 'events.take', n, call, call);
      const outcomes = [value(out.first).outcome, value(out.second).outcome].sort();
      expect(outcomes).toEqual(['held', 'lost']);
      expect((await logState(r.store, topic)).deliveries).toEqual([{ consumer: 'c', seq: 1, status: 'held', attempts: 1, releases: 0, dead: false }]);
    }
    await r.store.close();
  }, 120_000);

  it('a sweep against a new consumer\'s creation on one topic, stepped at every statement both ways: nothing deleted under it, no orphan row', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    // Topics sort so that each round's topic is the sweep's first: its statements are the same in every round.
    const topicOf = (k: number) => `t${String(900 - k).padStart(3, '0')}`;
    const prepare = async (topic: string) => {
      for (let i = 0; i < 3; i++) await ev.emit({ topic, payload: i });
      await drain(ev, topic, 'a');
      await ageRows(r.store, 'events', 'created_at', topic, 3_600_000);
    };
    const scratch = await openEvents(await leg.fresh());
    for (let i = 0; i < 3; i++) await scratch.events.emit({ topic: 's', payload: i });
    await drain(scratch.events, 's', 'a');
    await ageRows(scratch.store, 'events', 'created_at', 's', 3_600_000);
    const sweepN = await statementsOf(scratch, 'events.sweepEvents', () => scratch.events.sweepEvents({ deliveredHorizonMs: 60_000 }));
    for (let i = 0; i < 3; i++) await scratch.events.emit({ topic: 's2', payload: i });
    await drain(scratch.events, 's2', 'a');
    const pageN = await statementsOf(scratch, 'events.readPage', () => scratch.events.readPage({ topic: 's2', consumer: 'b' }));
    await scratch.store.close();
    expect(sweepN).toBeGreaterThan(5);
    let k = 0;
    const check = async (topic: string) => {
      const st = await logState(r.store, topic);
      expect(logClaims(st)).toEqual([]);
      // Whatever survived is below b's cursor with b's row, or b reads it next: b loses nothing retained after it.
      await drain(ev, topic, 'b');
      const after = await logState(r.store, topic);
      expect(logClaims(after)).toEqual([]);
      for (const e of after.events) expect(after.deliveries.some((d) => d.consumer === 'b' && d.seq === e.seq)).toBe(true);
    };
    for (let n = 1; n <= sweepN; n++) {
      const topic = topicOf(++k);
      await prepare(topic);
      const out = await stepAt(r, 'events.sweepEvents', n, () => ev.sweepEvents({ deliveredHorizonMs: 60_000 }), () => ev.readPage({ topic, consumer: 'b' }));
      value(out.first); value(out.second);
      await check(topic);
    }
    for (let n = 1; n <= pageN; n++) {
      const topic = topicOf(++k);
      await prepare(topic);
      const out = await stepAt(r, 'events.readPage', n, () => ev.readPage({ topic, consumer: 'b' }), () => ev.sweepEvents({ deliveredHorizonMs: 60_000 }));
      value(out.first); value(out.second);
      await check(topic);
    }
    await r.store.close();
  }, 300_000);

  it('removeConsumer against a page of the same consumer, stepped at every statement: gone whole, or active with its rows', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    await ev.emit({ topic: 'scratch', payload: 0 });
    await ev.readPage({ topic: 'scratch', consumer: 'c' });
    const N = await statementsOf(r, 'events.removeConsumer', () => ev.removeConsumer({ topic: 'scratch', consumer: 'c' }));
    expect(N).toBeGreaterThanOrEqual(5);
    for (let n = 1; n <= N; n++) {
      const topic = `t${n}`;
      await ev.emit({ topic, payload: 1 });
      await ev.readPage({ topic, consumer: 'c' });
      await ev.emit({ topic, payload: 2 });
      const out = await stepAt(r, 'events.removeConsumer', n, () => ev.removeConsumer({ topic, consumer: 'c' }), () => ev.readPage({ topic, consumer: 'c' }));
      expect(value(out.first).removed).toBe(true);
      const page = value(out.second);
      const st = await logState(r.store, topic);
      expect(logClaims(st)).toEqual([]);
      if (st.consumers.length === 0) expect(st.deliveries).toEqual([]);
      else {
        // The page ran after the removal ended: a NEW consumer at the head of what is retained.
        expect(page).toMatchObject({ outcome: 'read', created: true });
        expect(st.consumers).toEqual([expect.objectContaining({ consumer: 'c', status: 'active', cursor: 2 })]);
      }
    }
    await r.store.close();
  }, 120_000);

  it('an emit against the person\'s erasure mark, stepped at every statement both ways: committed before the mark and erased, or refused', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    const emitN = await statementsOf(r, 'events.emit', () => ev.emit({ topic: 't', payload: 0, orgId: 'scratch', resourceId: 'p' }));
    // Each count from the state its loop starts in: an organization with nothing of the person (on MongoDB a mark over
    // an existing `subjects` row sends other statements than the mark of a person with no row yet).
    const markN = await statementsOf(r, 'owners.beginPersonErasure', () => r.store.owners.beginPersonErasure({ orgId: 'scratch-mark', subjectId: 'p', erasureId: 'e' }));
    const check = async (orgId: string, emitted: PromiseSettledResult<unknown>, marked: PromiseSettledResult<unknown>) => {
      value(marked);
      if (emitted.status === 'rejected') expect((emitted.reason as Error).name).toMatch(/^(EventOwnerDeletedError|OwnerMarkPendingError)$/);
      // The eraser's batches reach every event the emit committed (it committed before the mark).
      await ev.eraseEvents({ orgId, subjectId: 'p' });
      expect(await countRows(r.store, 'events', { topic: 't', org_id: orgId })).toBe(0);
      await expect(ev.emit({ topic: 't', payload: 'late', orgId, resourceId: 'p' })).rejects.toMatchObject({ name: expect.stringMatching(/EventOwnerDeletedError|OwnerMarkPendingError/) });
    };
    for (let n = 1; n <= emitN; n++) {
      const orgId = `e${n}`;
      const out = await stepAt(r, 'events.emit', n, () => ev.emit({ topic: 't', payload: n, orgId, resourceId: 'p' }), () => r.store.owners.beginPersonErasure({ orgId, subjectId: 'p', erasureId: `x${n}` }));
      expect(out.reachedHold).toBe(true);
      await check(orgId, out.first, out.second);
    }
    for (let n = 1; n <= markN; n++) {
      const orgId = `m${n}`;
      const out = await stepAt(r, 'owners.beginPersonErasure', n, () => r.store.owners.beginPersonErasure({ orgId, subjectId: 'p', erasureId: `y${n}` }), () => ev.emit({ topic: 't', payload: n, orgId, resourceId: 'p' }));
      expect(out.reachedHold).toBe(true);
      await check(orgId, out.second, out.first);
    }
    await r.store.close();
  }, 120_000);
});

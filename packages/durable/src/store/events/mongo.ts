// The events domain on MongoDB (design §5 events, LOCK ORDER's MongoDB paragraph): no row locks; two transactions
// conflict only when both write one document, and one of the two runs again whole. So:
//   - the delivery insert and the release WRITE the event document's `fence` (E4), and a delete of the event conflicts;
//   - numbering upserts and moves the counter document, a consumer's creation and every sweep batch write it too
//     (`fence`, I1), so a numbering, a creation and a sweep batch of one topic conflict and run in turn;
//   - a FOR UPDATE read writes the document's `fence` (MONGODB'S FOR UPDATE, sql-helpers.ts); a shared read writes
//     nothing; the candidate and owner reads take no lock (the delete's write conflict decides);
//   - a duplicate key aborts the transaction, and the emit and the page are retried whole (U-10, H2): the emit's second
//     run reads the key first and returns the stored id.
// Every whole number is written as a Long (`mongoLong`), every time as the server's clock (`$$NOW`) or a Date read from
// the store; every filter ANDs its conditions as separate clauses (`$and`).
import type { KeyRing } from '../keys.js';
import { literal, mongoLong, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { readOwnerMarksInMongo } from '../owners/mongo.js';
import { mongoFenceMany, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { mongoTime } from '../mongo-engine.js';
import { STORE_NOW } from '../time.js';
import { attemptsBound, deliveredOf, random128, type EventsImpl } from './ops.js';
import type { Counter, DeliveryState, EventKey, EventsEngine, EventsTx } from './paths.js';
import { POLLED_EVERY_MS, type DeadEvent, type DueDelivery } from './types.js';
import { payloadOf } from '../values.js';

type Doc = Record<string, any>;
const and = (...c: Record<string, unknown>[]): Record<string, unknown> => ({ $and: c });
const lng = (field: string, n: number) => mongoLong(field, n);
const keyFilter = (topic: string, k: EventKey) => and({ topic }, { org_id: k.orgId }, { owner_key: k.ownerKey }, { event_id: k.eventId });
const keyOf = (x: Doc): EventKey => ({ orgId: x.org_id, ownerKey: x.owner_key, eventId: x.event_id });
const ago = (msAgo: number) => ({ $subtract: ['$$NOW', Math.trunc(msAgo)] });
const setStage = (values: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = mongoValue(v);
  return [{ $set: out }];
};
/** The due condition (§5 POLL step 4), by the server's clock. */
const dueFilter = () => ({
  $or: [
    and({ status: { $in: ['pending', 'released'] } }, { $or: [{ next_at: null }, { $expr: { $lte: ['$next_at', '$$NOW'] } }] }),
    and({ status: 'held' }, { $expr: { $lte: ['$lease_until', '$$NOW'] } }),
  ],
});
const whole = (v: unknown): number => readMongoWhole(v)!;

/** A new delivery row: every field the validator names, whole numbers as Longs. */
export function newDelivery(topic: string, consumer: string, seq: number, rowId: string): Doc {
  return {
    topic, consumer, seq: lng('seq', seq), status: 'pending', is_open: true, row_id: rowId, attempts: lng('attempts', 0), hold_token: null, lease_until: null,
    next_at: null, first_at: null, dead_error: null, dead_at: null, dead_attempts: null, releases: lng('releases', 0), released_at: null,
  };
}

function txOf(tx: MongoTx): EventsTx {
  const c = (s: string) => tx.coll(s);
  const o = { session: tx.session };
  return {
    marks: (orgId, ownerKey) => readOwnerMarksInMongo(tx, orgId, ownerKey === '' ? undefined : ownerKey),
    async insertEvent(topic, k, payload) {
      tx.locks.note('events', [topic, k.orgId, k.ownerKey, k.eventId], 'exclusive');
      // CHOSEN BY THE WRITER (§5 EMIT step 2): the key read before the insert, so a rerun after a duplicate key returns the stored id.
      if (await c('events').findOne(keyFilter(topic, k), o)) return false;
      await c('events').updateOne(keyFilter(topic, k), setStage({ topic, org_id: k.orgId, owner_key: k.ownerKey, event_id: k.eventId, seq: null, payload, created_at: STORE_NOW }),
        { ...o, upsert: true });
      return true;
    },
    async depthFloor(topic) {
      const x: Doc | null = await c('event_consumers').findOne(and({ topic }, { status: 'active' }, { caught_up_at: { $ne: null } }), { ...o, sort: { cursor_seq: 1, consumer: 1 } });
      return x ? { consumer: x.consumer, cursorSeq: whole(x.cursor_seq), lastPolledAt: (x.last_polled_at as Date).getTime() } : undefined;
    },
    async hasActiveConsumer(topic) {
      return (await c('event_consumers').findOne(and({ topic }, { status: 'active' }), o)) !== null;
    },
    async countBacklog(orgId, topic, after, cap) {
      const seq = after === null ? { seq: null } : { seq: { $gt: lng('seq', after) } };
      return c('events').countDocuments(and({ org_id: orgId }, { topic }, seq), { ...o, limit: Math.trunc(cap) });
    },
    async counter(topic): Promise<Counter> {
      // Every holder writes the counter document (its fence), so two of them conflict: nothing is ever "taken" here.
      const x = await mongoLockedRead(tx, { table: 'event_topics', key: { topic }, mode: 'exclusive' });
      return x ? { kind: 'held', lastSeq: whole(x.last_seq) } : { kind: 'absent' };
    },
    async insertCounter(topic) {
      tx.locks.note('event_topics', [topic], 'exclusive');
      await c('event_topics').insertOne({ topic, last_seq: lng('last_seq', 0) }, o);
    },
    async pickUnnumbered(topic, limit) {
      const rows: Doc[] = await c('events').find(and({ topic }, { seq: null }), { ...o, sort: { created_at: 1, org_id: 1, owner_key: 1, event_id: 1 }, limit: Math.trunc(limit), projection: { org_id: 1, owner_key: 1, event_id: 1 } }).toArray();
      const out = rows.map(keyOf);
      for (const k of out) tx.locks.note('events', [topic, k.orgId, k.ownerKey, k.eventId], 'exclusive');
      return out;
    },
    async setSeq(topic, k, seq) {
      await c('events').updateOne(and(keyFilter(topic, k), { seq: null }), { $set: { seq: lng('seq', seq) } }, o);
    },
    async setCounter(topic, lastSeq) {
      await c('event_topics').updateOne({ topic }, { $set: { last_seq: lng('last_seq', lastSeq) } }, o);
    },
    async lockConsumer(topic, consumer) {
      const x = await mongoLockedRead(tx, { table: 'event_consumers', key: { topic, consumer }, mode: 'exclusive' });
      return x ? { status: x.status as 'active' | 'retired', cursorSeq: whole(x.cursor_seq), catchUpSeq: whole(x.catch_up_seq), caughtUp: x.caught_up_at != null } : undefined;
    },
    async insertConsumer(topic, consumer, catchUpSeq, caughtUp) {
      // The key was taken by the creation's read (`lockConsumer`); the insert is noted there.
      await c('event_consumers').updateOne(and({ topic }, { consumer }), setStage({
        topic, consumer, cursor_seq: lng('cursor_seq', 0), status: 'active', last_polled_at: STORE_NOW, retired_at: null, catch_up_seq: lng('catch_up_seq', catchUpSeq), caught_up_at: caughtUp ? STORE_NOW : null,
      }), { ...o, upsert: true });
    },
    async pageEvents(topic, after, limit) {
      const rows: Doc[] = await c('events').find(and({ topic }, { seq: { $gt: lng('seq', after) } }), { ...o, sort: { seq: 1 }, limit: Math.trunc(limit), projection: { seq: 1 } }).toArray();
      const seqs = rows.map((x) => whole(x.seq));
      for (const s of seqs) tx.locks.note('events', [topic, s], 'shared');
      // The key-share lock's MongoDB form (E4): the fence write, so a delete of the event conflicts with this insert.
      if (seqs.length) await mongoFenceMany(tx, 'events', and({ topic }, { seq: { $in: seqs.map((s) => lng('seq', s)) } }));
      return seqs;
    },
    async insertDeliveries(topic, consumer, seqs) {
      for (const s of seqs) tx.locks.note('event_deliveries', [topic, consumer, s], 'exclusive');
      const have: Doc[] = await c('event_deliveries').find(and({ topic }, { consumer }, { seq: { $in: seqs.map((s) => lng('seq', s)) } }), { ...o, projection: { seq: 1 } }).toArray();
      const seen = new Set(have.map((x) => whole(x.seq)));
      const docs = seqs.filter((s) => !seen.has(s)).map((s) => newDelivery(topic, consumer, s, random128()));
      if (docs.length) await c('event_deliveries').insertMany(docs, o);
    },
    async moveCursor(topic, consumer, to, caughtUp) {
      if (to !== undefined) {
        await c('event_consumers').updateOne(and({ topic }, { consumer }, { cursor_seq: { $lt: lng('cursor_seq', to) } }),
          [{ $set: { cursor_seq: literal(lng('cursor_seq', to)), ...(caughtUp ? { caught_up_at: { $ifNull: ['$caught_up_at', '$$NOW'] } } : {}) } }], o);
      } else if (caughtUp) {
        await c('event_consumers').updateOne(and({ topic }, { consumer }, { caught_up_at: null }), [{ $set: { caught_up_at: '$$NOW' } }], o);
      }
    },
    async eventByKey(topic, k) {
      tx.locks.note('events', [topic, k.orgId, k.ownerKey, k.eventId], 'shared');
      // A release reopens a row: like the insert, it writes the event document's fence (E4).
      const x: Doc | null = await c('events').findOneAndUpdate(keyFilter(topic, k), { $inc: { fence: lng('fence', 1) } }, { ...o, returnDocument: 'after' });
      return x ? { seq: x.seq == null ? null : whole(x.seq) } : undefined;
    },
    async release(topic, consumer, seq) {
      tx.locks.note('event_deliveries', [topic, consumer, seq], 'exclusive');
      const r = await c('event_deliveries').updateOne(and({ topic }, { consumer }, { seq: lng('seq', seq) }, { status: 'quarantined' }), [{ $set: {
        status: literal('released'), is_open: literal(true), attempts: literal(lng('attempts', 0)), first_at: literal(null), next_at: literal(null),
        released_at: '$$NOW', releases: { $add: [{ $toLong: '$releases' }, literal(lng('releases', 1))] },
      } }], o);
      return r.modifiedCount === 1;
    },
    async retire(topic, consumer) {
      const x = await mongoLockedRead(tx, { table: 'event_consumers', key: { topic, consumer }, mode: 'exclusive' });
      if (!x) return 'absent';
      if (x.status === 'retired') return 'was-retired';
      await c('event_consumers').updateOne(and({ topic }, { consumer }), [{ $set: { status: literal('retired'), retired_at: '$$NOW' } }], o);
      return 'retired';
    },
    async deliveryBatch(topic, consumer, limit) {
      const rows: Doc[] = await c('event_deliveries').find(and({ topic }, { consumer }), { ...o, sort: { seq: 1 }, limit: Math.trunc(limit), projection: { seq: 1 } }).toArray();
      const seqs = rows.map((x) => whole(x.seq));
      for (const s of seqs) tx.locks.note('event_deliveries', [topic, consumer, s], 'exclusive');
      return seqs;
    },
    async deleteDeliveries(topic, consumer, seqs) {
      const r = await c('event_deliveries').deleteMany(and({ topic }, { consumer }, { seq: { $in: seqs.map((s) => lng('seq', s)) } }), o);
      return r.deletedCount;
    },
    async deleteConsumer(topic, consumer) {
      tx.locks.note('event_consumers', [topic, consumer], 'exclusive');
      await c('event_consumers').deleteOne(and({ topic }, { consumer }, { status: 'retired' }), o);
    },
    async lockCandidates(topic, seqs, deliveredHorizonMs) {
      const age = deliveredHorizonMs === undefined ? [] : [{ $expr: { $lte: ['$created_at', ago(deliveredHorizonMs)] } }];
      const rows: Doc[] = await c('events').find(and({ topic }, { seq: { $in: seqs.map((s) => lng('seq', s)) } }, ...age), { ...o, sort: { seq: 1 }, projection: { seq: 1 } }).toArray();
      const out = rows.map((x) => whole(x.seq));
      for (const s of out) tx.locks.note('events', [topic, s], 'exclusive');
      return out;
    },
    retentionFloor: (topic) => floorOf(c, topic, o),
    async deliveryState(topic, seqs, deadHorizonMs) {
      // With no dead horizon no dead row is young: the field is left out (`x.young` absent reads false). MongoDB 8 folds a
      // constant `{ $literal: false }` in an inclusion `$project` into an EXCLUSION and refuses the stage.
      const young = deadHorizonMs === undefined ? {} : { young: { $and: [{ $ne: [{ $ifNull: ['$dead_at', null] }, null] }, { $gt: ['$dead_at', ago(deadHorizonMs)] }] } };
      const rows: Doc[] = await c('event_deliveries').aggregate([
        { $match: and({ topic }, { seq: { $in: seqs.map((s) => lng('seq', s)) } }) },
        { $project: { seq: 1, status: 1, dead: { $ne: [{ $ifNull: ['$dead_at', null] }, null] }, ...young } },
      ], o).toArray();
      const out = new Map<number, DeliveryState>();
      for (const x of rows) {
        const s = whole(x.seq);
        const prev = out.get(s) ?? { open: false, dead: false, youngDead: false };
        out.set(s, { open: prev.open || ['pending', 'held', 'released'].includes(x.status), dead: prev.dead || x.dead === true, youngDead: prev.youngDead || x.young === true });
      }
      return out;
    },
    async deleteEvents(topic, seqs) {
      const inSeq = { seq: { $in: seqs.map((s) => lng('seq', s)) } };
      await c('event_deliveries').deleteMany(and({ topic }, inSeq), o);
      return (await c('events').deleteMany(and({ topic }, inSeq), o)).deletedCount;
    },
    async lockOwnerEvents(orgId, subjectId, limit) {
      const f = subjectId === undefined ? and({ org_id: orgId }) : and({ org_id: orgId }, { owner_key: subjectId }, { owner_key: { $ne: '' } });
      const rows: Doc[] = await c('events').find(f, { ...o, sort: { org_id: 1, owner_key: 1, topic: 1, seq: 1 }, limit: Math.trunc(limit), projection: { topic: 1, seq: 1, org_id: 1, owner_key: 1, event_id: 1 } }).toArray();
      const out = rows.map((x) => ({ topic: x.topic as string, seq: x.seq == null ? null : whole(x.seq), key: keyOf(x) }));
      for (const x of out) tx.locks.note('events', [x.topic, x.key.orgId, x.key.ownerKey, x.key.eventId], 'exclusive');
      return out;
    },
    async deleteOwnerEvents(rows) {
      const byTopic = new Map<string, number[]>();
      for (const x of rows) if (x.seq !== null) byTopic.set(x.topic, [...(byTopic.get(x.topic) ?? []), x.seq]);
      for (const [topic, seqs] of byTopic) await c('event_deliveries').deleteMany(and({ topic }, { seq: { $in: seqs.map((s) => lng('seq', s)) } }), o);
      let n = 0;
      for (const x of rows) n += (await c('events').deleteOne(keyFilter(x.topic, x.key), o)).deletedCount;
      return n;
    },
  };
}

async function floorOf(c: (s: string) => any, topic: string, o: Record<string, unknown>): Promise<number | null> {
  const x: Doc | null = await c('event_consumers').findOne(and({ topic }, { status: 'active' }), { ...o, sort: { cursor_seq: 1 }, projection: { cursor_seq: 1 } });
  return x ? whole(x.cursor_seq) : null;
}

/** The events domain on MongoDB. */
export function mongoEvents(engine: MongoEngine, _keys: KeyRing): EventsImpl {
  const c = (s: string) => engine.coll(s);
  const rowKey = (topic: string, consumer: string, seq: number) => [{ topic }, { consumer }, { seq: lng('seq', seq) }];
  const ev: EventsEngine = {
    tx: (label, fn) => engine.transaction((tx) => fn(txOf(tx)), { label }),
    async probeUnnumbered(topic) {
      return (await c('events').findOne(and({ topic }, { seq: null }), { projection: { _id: 1 } })) !== null;
    },
    async touchPolled(topic, consumer) {
      await c('event_consumers').updateOne(and({ topic }, { consumer }, { $expr: { $lt: ['$last_polled_at', ago(POLLED_EVERY_MS)] } }), [{ $set: { last_polled_at: '$$NOW' } }]);
    },
    async due(topic, consumer, limit) {
      const rows: Doc[] = await c('event_deliveries').find(and({ topic }, { consumer }, { is_open: true }, dueFilter()), { sort: { seq: 1 }, limit: Math.trunc(limit), projection: { seq: 1, row_id: 1, attempts: 1, status: 1 } }).toArray();
      return rows.map((x): DueDelivery => ({ seq: whole(x.seq), rowId: x.row_id, attempts: whole(x.attempts), status: x.status }));
    },
    async nextTopic(after) {
      const x: Doc | null = await c('events').findOne(after === undefined ? {} : { topic: { $gt: after } }, { sort: { topic: 1 }, projection: { topic: 1 } });
      return x ? (x.topic as string) : undefined;
    },
    floorOf: (topic) => floorOf(c, topic, {}),
    async walkDelivered(topic, after, floor, horizonMs, limit) {
      const rows: Doc[] = await c('events').aggregate([
        { $match: and({ topic }, { seq: { $gt: lng('seq', after) } }, ...(floor === null ? [] : [{ seq: { $lte: lng('seq', floor) } }])) },
        { $sort: { seq: 1 } }, { $limit: Math.trunc(limit) },
        { $project: { seq: 1, old: { $lte: ['$created_at', ago(horizonMs)] } } },
      ]).toArray();
      return rows.map((x) => ({ seq: whole(x.seq), old: x.old === true }));
    },
    async walkDead(topic, after, floor, horizonMs, limit) {
      const rows: Doc[] = await c('event_deliveries').aggregate([
        { $match: and({ topic }, { dead_at: { $ne: null } }, { $expr: { $lte: ['$dead_at', ago(horizonMs)] } }, { seq: { $gt: lng('seq', after) } }, ...(floor === null ? [] : [{ seq: { $lte: lng('seq', floor) } }])) },
        { $group: { _id: '$seq' } }, { $sort: { _id: 1 } }, { $limit: Math.trunc(limit) },
      ]).toArray();
      return rows.map((x) => whole(x._id));
    },
    async retired(limit) {
      const rows: Doc[] = await c('event_consumers').find({ status: 'retired' }, { sort: { topic: 1, consumer: 1 }, limit: Math.trunc(limit) }).toArray();
      return rows.map((x) => ({ topic: x.topic as string, consumer: x.consumer as string }));
    },
    async activeConsumers(idleAfterMs) {
      const rows: Doc[] = await c('event_consumers').aggregate([
        { $match: { status: 'active' } }, { $sort: { topic: 1, consumer: 1 } },
        { $project: { topic: 1, consumer: 1, cursor_seq: 1, last_polled_at: 1, caught: { $ne: [{ $ifNull: ['$caught_up_at', null] }, null] }, idle: { $lte: ['$last_polled_at', ago(idleAfterMs)] } } },
      ]).toArray();
      return rows.map((x) => ({ topic: x.topic, consumer: x.consumer, cursorSeq: whole(x.cursor_seq), lastPolledAt: (x.last_polled_at as Date).getTime(), caughtUp: x.caught === true, idle: x.idle === true }));
    },
    async listDead(topic, consumer, scope) {
      const rows: Doc[] = await c('event_deliveries').aggregate([
        { $match: and({ topic }, { consumer }, { dead_at: { $ne: null } }) },
        { $sort: { seq: 1 } },
        { $lookup: { from: 'gnl_events', let: { t: '$topic', s: '$seq' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$topic', '$$t'] }, { $eq: ['$seq', '$$s'] }] } } }], as: 'ev' } },
        { $unwind: '$ev' },
        ...(scope ? [{ $match: and({ 'ev.org_id': scope.orgId }, ...(scope.persons ? [{ 'ev.owner_key': scope.persons[0] }] : [])) }] : []),
      ]).toArray();
      return rows.map((x): DeadEvent => {
        const shown: DeadEvent['status'] = x.status === 'delivered' ? 'delivered' : x.status === 'quarantined' ? 'quarantined' : 'released';
        const releases = whole(x.releases);
        return {
          ...deliveredOf(topic, keyOf(x.ev), payloadOf(x.ev.payload)),
          consumer,
          error: x.dead_error ?? '',
          attempts: readMongoWhole(x.dead_attempts) ?? 0,
          at: (x.dead_at as Date).getTime(),
          ...(x.released_at != null && shown !== 'quarantined' ? { releasedAt: (x.released_at as Date).getTime() } : {}),
          ...(releases > 0 ? { releases } : {}),
          status: shown,
        };
      });
    },
  };
  return {
    engine: ev,
    async take(topic, consumer, due, maxAttempts, leaseMs, token, deadError) {
      const max = attemptsBound(maxAttempts);
      const base = [...rowKey(topic, consumer, due.seq), { row_id: due.rowId }, { is_open: true }, dueFilter()];
      if (due.attempts < max) {
        const r = await c('event_deliveries').updateOne(and(...base, { attempts: { $lt: lng('attempts', max) } }, { attempts: lng('attempts', due.attempts) }), [{ $set: {
          status: literal('held'), is_open: literal(true), attempts: { $add: [{ $toLong: '$attempts' }, literal(lng('attempts', 1))] }, hold_token: literal(token),
          lease_until: { $add: ['$$NOW', leaseMs] }, first_at: { $ifNull: ['$first_at', '$$NOW'] },
        } }]);
        return r.modifiedCount === 1 ? 'held' : 'lost';
      }
      const r = await c('event_deliveries').updateOne(and(...base, { attempts: { $gte: lng('attempts', max) } }, { attempts: lng('attempts', due.attempts) }), [{ $set: {
        status: literal('quarantined'), is_open: literal(false), lease_until: literal(null), dead_error: literal(deadError), dead_at: '$$NOW', dead_attempts: { $toLong: '$attempts' },
      } }]);
      return r.modifiedCount === 1 ? 'quarantined' : 'lost';
    },
    async readTaken(topic, consumer, seq, token) {
      const e: Doc | null = await c('events').findOne(and({ topic }, { seq: lng('seq', seq) }));
      if (!e) return undefined;
      const d: Doc | null = await c('event_deliveries').findOne(and(...rowKey(topic, consumer, seq), { hold_token: token }), { projection: { lease_until: 1 } });
      const leaseUntil = d ? readMongoTime(d.lease_until) : null;
      return leaseUntil ? { key: keyOf(e), payload: payloadOf(e.payload), leaseUntil } : undefined;
    },
    async renew(h, leaseMs, maxHoldMs) {
      const next = { $add: ['$$NOW', leaseMs] };
      const value = maxHoldMs === undefined ? next : { $min: [next, literal(new Date(mongoTime(h.takenLease).getTime() + maxHoldMs - leaseMs))] };
      const r = await c('event_deliveries').updateOne(and(...rowKey(h.topic, h.consumer, h.seq), { status: 'held' }, { hold_token: h.holdToken }), [{ $set: { lease_until: value } }]);
      return r.matchedCount === 1;
    },
    async acknowledge(h) {
      const r = await c('event_deliveries').updateOne(and(...rowKey(h.topic, h.consumer, h.seq), { row_id: h.rowId }, { status: { $ne: 'delivered' } }),
        [{ $set: { status: literal('delivered'), is_open: literal(false), lease_until: literal(null) } }]);
      return r.modifiedCount === 1;
    },
    async giveBack(h, delayMs) {
      const r = await c('event_deliveries').updateOne(and(...rowKey(h.topic, h.consumer, h.seq), { status: 'held' }, { hold_token: h.holdToken }, { attempts: { $gt: lng('attempts', 0) } }),
        [{ $set: { status: literal('pending'), is_open: literal(true), lease_until: literal(null), attempts: { $subtract: [{ $toLong: '$attempts' }, literal(lng('attempts', 1))] }, next_at: { $add: ['$$NOW', Math.trunc(delayMs)] } } }]);
      return r.modifiedCount === 1;
    },
    async fail(h, maxAttempts, delayMs, error) {
      const max = attemptsBound(maxAttempts);
      const held = [...rowKey(h.topic, h.consumer, h.seq), { status: 'held' }, { hold_token: h.holdToken }];
      if (h.attempts < max) {
        const r = await c('event_deliveries').updateOne(and(...held, { attempts: { $lt: lng('attempts', max) } }),
          [{ $set: { status: literal('pending'), is_open: literal(true), lease_until: literal(null), next_at: { $add: ['$$NOW', Math.trunc(delayMs)] } } }]);
        return r.modifiedCount === 1 ? 'pending' : 'lost';
      }
      const r = await c('event_deliveries').updateOne(and(...held, { attempts: { $gte: lng('attempts', max) } }),
        [{ $set: { status: literal('quarantined'), is_open: literal(false), lease_until: literal(null), dead_error: literal(error), dead_at: '$$NOW', dead_attempts: { $toLong: '$attempts' } } }]);
      return r.modifiedCount === 1 ? 'quarantined' : 'lost';
    },
  };
}

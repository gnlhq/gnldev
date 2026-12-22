// The events domain's write paths (design §5 events; §8 "emit an event", "number new events", "read a page of events",
// "release a dead event", "remove a consumer", "sweep events", "erase a person's events, purge an organization's"),
// ONCE for every store, over the statements of one engine family (`EventsTx` and `EventsEngine`: sql.ts for Postgres,
// MySQL, MariaDB and SQLite; mongo.ts for MongoDB). The path decides; the engine family binds and runs the statements.
//
// THE LOCK ORDER of the events tables (§5): `event_consumers` → `event_topics` → `events` (ascending `(topic, seq)`) →
// `event_deliveries`. Each transaction below takes a subset of it in that order; `emit` takes the owner's marks first
// (`subjects` → `organizations`, shared, R13), then only its new event row.
import { EventBacklogRefusedError, EventOwnerDeletedError } from './errors.js';
import type { OwnerMarks } from '../owners/types.js';
import { NUMBERING_BATCH, NUMBERING_K, type DeadEvent, type DueDelivery, type IdleConsumer, type NumberingResult, type ReadPageResult, type RemoveConsumerResult, type SweepEventsResult } from './types.js';

/** An event's key beside its topic: `(org_id, owner_key, event_id)`. */
export interface EventKey { readonly orgId: string; readonly ownerKey: string; readonly eventId: string }

/** The topic's counter row as a numbering, a creation or a sweep batch takes it. */
export type Counter = { readonly kind: 'held'; readonly lastSeq: number } | { readonly kind: 'taken' } | { readonly kind: 'absent' };

/** A delivery row's state as the sweep reads it after its candidate lock. */
export interface DeliveryState { readonly open: boolean; readonly dead: boolean; readonly youngDead: boolean }

/** The statements of one transaction. */
export interface EventsTx {
  /** THE MARK INTENT and the marks (A2's `readOwnerMarksIn`): the person when `ownerKey <> ''`, the organization when `orgId <> ''`. */
  marks(orgId: string, ownerKey: string): Promise<OwnerMarks>;
  /** The event's insert, `seq` NULL, first wins on the key; false: a repeat, nothing written. */
  insertEvent(topic: string, key: EventKey, payload: string): Promise<boolean>;
  /** `maxDepth`'s floor: the lowest caught-up active consumer, plain read. */
  depthFloor(topic: string): Promise<{ consumer: string; cursorSeq: number; lastPolledAt: number } | undefined>;
  hasActiveConsumer(topic: string): Promise<boolean>;
  /** A bounded count of the organization's events on the topic: unnumbered (`after` null) or numbered above `after`. */
  countBacklog(orgId: string, topic: string, after: number | null, cap: number): Promise<number>;
  /** `skip`: FOR UPDATE SKIP LOCKED (numbering, a sweep batch: one holder per topic); `wait`: FOR UPDATE (a creation). */
  counter(topic: string, how: 'skip' | 'wait' | 'sweep'): Promise<Counter>;
  insertCounter(topic: string): Promise<void>;
  pickUnnumbered(topic: string, limit: number): Promise<EventKey[]>;
  setSeq(topic: string, key: EventKey, seq: number): Promise<void>;
  setCounter(topic: string, lastSeq: number): Promise<void>;
  lockConsumer(topic: string, consumer: string): Promise<{ status: 'active' | 'retired'; cursorSeq: number; catchUpSeq: number; caughtUp: boolean } | undefined>;
  insertConsumer(topic: string, consumer: string, catchUpSeq: number, caughtUp: boolean): Promise<void>;
  /** The page, key-share locked (MongoDB: each event document's `fence` written). */
  pageEvents(topic: string, after: number, limit: number): Promise<number[]>;
  insertDeliveries(topic: string, consumer: string, seqs: readonly number[]): Promise<void>;
  /** FORWARD ONLY: `to` is written only above the stored cursor; `caughtUp` sets `caught_up_at` once. */
  moveCursor(topic: string, consumer: string, to: number | undefined, caughtUp: boolean): Promise<void>;
  /** The event by its key, key-share locked; its `seq` (null: not numbered). */
  eventByKey(topic: string, key: EventKey): Promise<{ seq: number | null } | undefined>;
  /** `quarantined → released`; true when it matched. */
  release(topic: string, consumer: string, seq: number): Promise<boolean>;
  /** The consumer's row `FOR UPDATE`, set `retired` when active. */
  retire(topic: string, consumer: string): Promise<'retired' | 'was-retired' | 'absent'>;
  deliveryBatch(topic: string, consumer: string, limit: number): Promise<number[]>;
  deleteDeliveries(topic: string, consumer: string, seqs: readonly number[]): Promise<number>;
  deleteConsumer(topic: string, consumer: string): Promise<void>;
  /** The candidates `FOR UPDATE SKIP LOCKED`, ascending; `deliveredHorizonMs` repeats the delivered pick's age test. */
  lockCandidates(topic: string, seqs: readonly number[], deliveredHorizonMs: number | undefined): Promise<number[]>;
  /** RETENTION'S FLOOR: the lowest cursor of every active consumer; null when the topic has none. */
  retentionFloor(topic: string): Promise<number | null>;
  /** Every delivery row of these events, of every consumer, merged per event. */
  deliveryState(topic: string, seqs: readonly number[], deadHorizonMs: number | undefined): Promise<Map<number, DeliveryState>>;
  /** The events' delivery rows, then the events; the events deleted. */
  deleteEvents(topic: string, seqs: readonly number[]): Promise<number>;
  /** The owner's events `FOR UPDATE`, by the erasure index (a person) or the backlog index (an organization). */
  lockOwnerEvents(orgId: string, subjectId: string | undefined, limit: number): Promise<Array<{ topic: string; seq: number | null; key: EventKey }>>;
  deleteOwnerEvents(rows: ReadonlyArray<{ topic: string; seq: number | null; key: EventKey }>): Promise<number>;
}

/** The engine family: its transactions, and the statements that run on their own. */
export interface EventsEngine {
  tx<T>(label: string, fn: (t: EventsTx) => Promise<T>): Promise<T>;
  /** NUMBERING step 1: a plain probe of the unnumbered index. */
  probeUnnumbered(topic: string): Promise<boolean>;
  /** POLL step 1: `last_polled_at`, at most once a minute. */
  touchPolled(topic: string, consumer: string): Promise<void>;
  due(topic: string, consumer: string, limit: number): Promise<DueDelivery[]>;
  nextTopic(after: string | undefined): Promise<string | undefined>;
  /** A plain read of retention's floor (it only bounds a walk; each batch reads it again). */
  floorOf(topic: string): Promise<number | null>;
  walkDelivered(topic: string, after: number, floor: number | null, horizonMs: number, limit: number): Promise<Array<{ seq: number; old: boolean }>>;
  walkDead(topic: string, after: number, floor: number | null, horizonMs: number, limit: number): Promise<number[]>;
  retired(limit: number): Promise<Array<{ topic: string; consumer: string }>>;
  /** Every active consumer, `idle` when its `last_polled_at` is at least `idleAfterMs` old (the store's clock). */
  activeConsumers(idleAfterMs: number): Promise<Array<{ topic: string; consumer: string; cursorSeq: number; lastPolledAt: number; caughtUp: boolean; idle: boolean }>>;
  listDead(topic: string, consumer: string, scope: { orgId: string; persons?: readonly string[] } | undefined): Promise<DeadEvent[]>;
}

/** The marks' refusal (EMIT step 1): permanent, named, with the owner. */
function refuseMarked(m: OwnerMarks, orgId: string, ownerKey: string): void {
  if (m.person?.state === 'erasing') throw new EventOwnerDeletedError('erasing', { orgId, subjectId: ownerKey });
  const s = m.organization?.status;
  if (s === 'purging' || s === 'purged') throw new EventOwnerDeletedError(s, { orgId, subjectId: '' });
}

/** EMIT (§5): the marks first, the insert, then (only for a new row with `maxDepth`) the backlog. True: written. */
export function emitPath(e: EventsEngine, topic: string, key: EventKey, payload: string, maxDepth: number | undefined): Promise<boolean> {
  return e.tx('events.emit', async (t) => {
    refuseMarked(await t.marks(key.orgId, key.ownerKey), key.orgId, key.ownerKey);
    const written = await t.insertEvent(topic, key, payload);
    // CHOSEN BY THE WRITER (§5 step 3): the count after the insert, so a repeated emit of a stored id is never refused by it.
    if (!written || maxDepth === undefined) return written;
    const floor = await t.depthFloor(topic);
    const n1 = await t.countBacklog(key.orgId, topic, null, maxDepth + 1);
    const n2 = n1 < maxDepth + 1 ? await t.countBacklog(key.orgId, topic, floor ? floor.cursorSeq : 0, maxDepth + 1 - n1) : 0;
    if (n1 + n2 > maxDepth) {
      const noFloor = floor ? undefined : (await t.hasActiveConsumer(topic)) ? 'none-caught-up' as const : 'no-consumer' as const;
      throw new EventBacklogRefusedError({ topic, orgId: key.orgId, depth: n1 + n2, maxDepth, unnumbered: n1, ...(floor ? { floor } : {}), ...(noFloor ? { noFloor } : {}) });
    }
    return true;
  });
}

/**
 * A NUMBERING STEP (§5 NUMBERING): at most K batches of B, one transaction each, the counter row locked FIRST (one holder
 * per topic: a taken row skips numbering), the committed unnumbered rows picked in `created_at` order and given the next
 * numbers, `last_seq` moved. A batch never gives a number another batch gave: they run one after another on the counter.
 */
export async function numberingStep(e: EventsEngine, topic: string): Promise<NumberingResult> {
  let numbered = 0;
  for (let k = 0; k < NUMBERING_K; k++) {
    if (!(await e.probeUnnumbered(topic))) break;
    const r = await e.tx('events.number', async (t) => {
      const c = await t.counter(topic, 'skip');
      if (c.kind === 'taken') return { n: 0, skipped: true };
      let last = 0;
      if (c.kind === 'absent') await t.insertCounter(topic);
      else last = c.lastSeq;
      const picked = await t.pickUnnumbered(topic, NUMBERING_BATCH);
      for (let i = 0; i < picked.length; i++) await t.setSeq(topic, picked[i]!, last + i + 1);
      if (picked.length) await t.setCounter(topic, last + picked.length);
      return { n: picked.length, skipped: false };
    });
    if (r.skipped) return { numbered, skipped: true };
    numbered += r.n;
    if (r.n < NUMBERING_BATCH) break;
  }
  return { numbered, skipped: false };
}

/**
 * "read a page of events" (§5 POLL steps 1–3; the gate, step 0, is the engine's): `last_polled_at`; a numbering step;
 * THE PAGE in one transaction: the consumer row `FOR UPDATE` (absent: its CREATION, which takes the counter row
 * `FOR UPDATE` and reads `catch_up_seq` from it, H7), the page key-share locked, one `pending` delivery row per event,
 * the cursor moved FORWARD ONLY to the page's highest `seq`, `caught_up_at` once. A crash leaves both or neither.
 */
export async function pagePath(e: EventsEngine, topic: string, consumer: string, pageSize: number): Promise<ReadPageResult> {
  await e.touchPolled(topic, consumer);
  const numbering = await numberingStep(e, topic);
  return e.tx('events.page', async (t) => {
    const row = await t.lockConsumer(topic, consumer);
    let cursor = 0;
    let catchUp: number;
    let caughtUp: boolean;
    if (!row) {
      const c = await t.counter(topic, 'wait');
      let last = 0;
      if (c.kind === 'held') last = c.lastSeq;
      else await t.insertCounter(topic);
      await t.insertConsumer(topic, consumer, last, last === 0);
      catchUp = last;
      caughtUp = last === 0;
    } else {
      if (row.status === 'retired') return { outcome: 'retired' as const };
      cursor = row.cursorSeq;
      catchUp = row.catchUpSeq;
      caughtUp = row.caughtUp;
    }
    const seqs = await t.pageEvents(topic, cursor, pageSize);
    if (seqs.length) await t.insertDeliveries(topic, consumer, seqs);
    const top = seqs.length ? seqs[seqs.length - 1]! : cursor;
    const catchNow = !caughtUp && (top >= catchUp || seqs.length < pageSize);
    if (top > cursor || catchNow) await t.moveCursor(topic, consumer, top > cursor ? top : undefined, catchNow);
    return { outcome: 'read' as const, created: !row, read: seqs.length, cursor: top, numbering };
  });
}

/** RELEASE (§5, `retryDeadEvent`): the event by its key, key-share locked; its delivery row `quarantined → released`. */
export function releasePath(e: EventsEngine, topic: string, consumer: string, key: EventKey): Promise<boolean> {
  return e.tx('events.release', async (t) => {
    const ev = await t.eventByKey(topic, key);
    if (!ev || ev.seq === null) return false;
    return t.release(topic, consumer, ev.seq);
  });
}

/**
 * `removeConsumer` (§5 CONSUMERS): the mark (`retired`, `retired_at`) in its own transaction; the delivery rows in
 * batches by `(topic, consumer)`, one transaction each, `held` rows included; then the consumer row. A crash midway
 * leaves the mark, and the sweep finishes the removal from it.
 */
export async function removePath(e: EventsEngine, topic: string, consumer: string, batch: number): Promise<RemoveConsumerResult> {
  const mark = await e.tx('events.retire', (t) => t.retire(topic, consumer));
  if (mark === 'absent') return { removed: false, deliveries: 0 };
  let deliveries = 0;
  for (;;) {
    const n = await e.tx('events.removeDeliveries', async (t) => {
      const seqs = await t.deliveryBatch(topic, consumer, batch);
      return seqs.length ? t.deleteDeliveries(topic, consumer, seqs) : 0;
    });
    deliveries += n;
    if (n < batch) break;
  }
  await e.tx('events.removeConsumer', (t) => t.deleteConsumer(topic, consumer));
  return { removed: true, deliveries };
}

type Pick = { readonly kind: 'delivered'; readonly horizonMs: number } | { readonly kind: 'dead'; readonly horizonMs: number };

/**
 * One sweep batch (§5 RETENTION, I1, N6): the counter row first (one sweeper per topic: taken → the topic is left for
 * the next pass, OE11); the candidates `FOR UPDATE SKIP LOCKED` ascending; retention's floor read AGAIN and every
 * candidate above it dropped (H6); the candidates' delivery rows read and every one with an open row (any consumer),
 * or under the delivered pick a dead row, or under the dead pick a young dead row, dropped; the rest deleted with their
 * delivery rows in the same transaction.
 */
function sweepBatch(e: EventsEngine, topic: string, cands: readonly number[], pick: Pick): Promise<number | 'skip'> {
  return e.tx('events.sweep', async (t) => {
    const c = await t.counter(topic, 'sweep');
    if (c.kind === 'taken') return 'skip' as const;
    if (c.kind === 'absent') return 0;
    let locked = await t.lockCandidates(topic, cands, pick.kind === 'delivered' ? pick.horizonMs : undefined);
    const floor = await t.retentionFloor(topic);
    if (floor !== null) locked = locked.filter((s) => s <= floor);
    if (!locked.length) return 0;
    const st = await t.deliveryState(topic, locked, pick.kind === 'dead' ? pick.horizonMs : undefined);
    const gone = locked.filter((s) => {
      const x = st.get(s);
      if (!x) return pick.kind === 'delivered';
      if (x.open) return false;
      return pick.kind === 'delivered' ? !x.dead : x.dead && !x.youngDead;
    });
    return gone.length ? t.deleteEvents(topic, gone) : 0;
  });
}

/** Walks one group of a topic from the lowest `seq`, in batches; false when the topic was left (counter taken). */
async function sweepGroup(e: EventsEngine, topic: string, pick: Pick, batch: number, out: { deleted: number }): Promise<boolean> {
  let after = 0;
  for (;;) {
    const floor = await e.floorOf(topic);
    let cands: number[];
    let stop = false;
    let last: number;
    if (pick.kind === 'delivered') {
      const walk = await e.walkDelivered(topic, after, floor, pick.horizonMs, batch);
      if (!walk.length) return true;
      // Stop at the first event newer than the horizon, so the walk does not read the young part of the log.
      const young = walk.findIndex((w) => !w.old);
      cands = (young < 0 ? walk : walk.slice(0, young)).map((w) => w.seq);
      stop = young >= 0 || walk.length < batch;
      last = walk[walk.length - 1]!.seq;
    } else {
      cands = await e.walkDead(topic, after, floor, pick.horizonMs, batch);
      if (!cands.length) return true;
      stop = cands.length < batch;
      last = cands[cands.length - 1]!;
    }
    if (cands.length) {
      const r = await sweepBatch(e, topic, cands, pick);
      if (r === 'skip') return false;
      out.deleted += r;
    }
    if (stop) return true;
    after = last;
  }
}

/** "sweep events" (§5 RETENTION, CONSUMERS): per topic a numbering step, then the two groups; then the unfinished removals; then the signals. */
export async function sweepPath(e: EventsEngine, o: { deliveredHorizonMs?: number; deadHorizonMs?: number; batch: number; idleAfterMs?: number; topicLimit: number }): Promise<SweepEventsResult> {
  const out = { deleted: 0 };
  const skipped: string[] = [];
  let topics = 0;
  let after: string | undefined;
  while (topics < o.topicLimit) {
    const topic = await e.nextTopic(after);
    if (topic === undefined) break;
    after = topic;
    topics++;
    // FIRST a numbering step, so a topic with no active consumer is numbered and its horizons can delete (E2, B2).
    await numberingStep(e, topic);
    let kept = true;
    if (o.deliveredHorizonMs !== undefined) kept = await sweepGroup(e, topic, { kind: 'delivered', horizonMs: o.deliveredHorizonMs }, o.batch, out);
    if (kept && o.deadHorizonMs !== undefined) kept = await sweepGroup(e, topic, { kind: 'dead', horizonMs: o.deadHorizonMs }, o.batch, out);
    if (!kept) skipped.push(topic);
  }
  let finishedRemovals = 0;
  for (const r of await e.retired(o.topicLimit)) {
    await removePath(e, r.topic, r.consumer, o.batch);
    finishedRemovals++;
  }
  const idle: IdleConsumer[] = [];
  if (o.idleAfterMs !== undefined) {
    const all = await e.activeConsumers(o.idleAfterMs);
    const floors = new Map<string, { retention: number; depth: number | null }>();
    for (const c of all) {
      const f = floors.get(c.topic) ?? { retention: c.cursorSeq, depth: null };
      f.retention = Math.min(f.retention, c.cursorSeq);
      if (c.caughtUp) f.depth = f.depth === null ? c.cursorSeq : Math.min(f.depth, c.cursorSeq);
      floors.set(c.topic, f);
    }
    for (const c of all) {
      if (!c.idle) continue;
      const f = floors.get(c.topic)!;
      const holds: ('retention' | 'maxDepth')[] = [];
      if (c.cursorSeq === f.retention) holds.push('retention');
      if (c.caughtUp && c.cursorSeq === f.depth) holds.push('maxDepth');
      idle.push({ topic: c.topic, consumer: c.consumer, cursorSeq: c.cursorSeq, lastPolledAt: c.lastPolledAt, caughtUp: c.caughtUp, holds });
    }
  }
  return { topics, deleted: out.deleted, skippedTopics: skipped, finishedRemovals, idle };
}

/**
 * The events eraser (§5 ERASURE AND PURGE), its own transactions: the owner's events `FOR UPDATE` by the erasure index
 * (a person: `owner_key = :subject AND owner_key <> ''`) or the backlog index (an organization), their delivery rows by
 * `(topic, seq)`, then the events. The consumers' cursors and `event_topics` are not touched.
 */
export async function erasePath(e: EventsEngine, orgId: string, subjectId: string | undefined, batch: number): Promise<number> {
  let deleted = 0;
  for (;;) {
    const n = await e.tx('events.erase', async (t) => {
      const rows = await t.lockOwnerEvents(orgId, subjectId, batch);
      return rows.length ? t.deleteOwnerEvents(rows) : 0;
    });
    deleted += n;
    if (n < batch) return deleted;
  }
}

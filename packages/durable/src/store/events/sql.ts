// The events domain's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer, for the
// paths (paths.ts) and the one-statement writes of a delivery row (ops.ts `EventsImpl`).
//
// Per dialect (design §5 events): Postgres and MySQL run READ COMMITTED (the dialect's sessions); SQLite runs every
// write transaction `BEGIN IMMEDIATE` (one writer, no row lock: no lock clause and nothing to skip). The key-share lock
// of the page and the release is Postgres `FOR KEY SHARE`, MySQL `FOR SHARE`, MariaDB `LOCK IN SHARE MODE`. The event
// insert and the delivery insert are `INSERT … ON CONFLICT DO NOTHING` (Postgres, SQLite) or `INSERT IGNORE` (MySQL,
// MariaDB: K6, OE9; the door checks every value before, so IGNORE only meets the duplicate key). EVERY QUERY THAT A
// PARTIAL INDEX SERVES REPEATS ITS PREDICATE WORD FOR WORD (E5): `seq IS NULL`, `owner_key <> ''`, `is_open`
// (MySQL `is_open = 1`), `dead_at IS NOT NULL`. A time is the store's clock, inside the statement that writes or
// compares it (`STORE_NOW()`), never a process's.
import type { KeyRing } from '../keys.js';
import { readOwnerMarksIn } from '../owners/sql.js';
import { lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { displayMillis } from '../time.js';
import { attemptsBound, deliveredOf, random128, type EventsImpl } from './ops.js';
import type { Counter, DeliveryState, EventKey, EventsEngine, EventsTx } from './paths.js';
import { POLLED_EVERY_MS, type DeadEvent, type DueDelivery } from './types.js';
import { payloadOf } from '../values.js';

type Q = Pick<SqlTx, 'dialect' | 'query'>;

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
/** The open-rows index's predicate, word for word (Postgres and SQLite partial `WHERE is_open`; MySQL its equality prefix). */
const openTerm = (d: SqlDialect, a = '') => (isMysql(d) ? `${a}is_open = 1` : `${a}is_open`);
/** The key-share lock of an event row (the delivery insert, the release). */
const keyShare = (d: SqlDialect) => (d.name === 'postgres' ? ' FOR KEY SHARE' : d.lockSuffix('shared'));
/** One holder at a time, the others skip (Postgres, MySQL); SQLite has one writer, nothing to skip. */
const skipLocked = (d: SqlDialect) => (d.name === 'sqlite' ? '' : `${d.lockSuffix('exclusive')} SKIP LOCKED`);
/** `INSERT … ON CONFLICT (<key>) DO NOTHING`, or MySQL's `INSERT IGNORE`. */
const insertIgnore = (d: SqlDialect, table: string, cols: string, values: string, key: string) =>
  (isMysql(d) ? `INSERT IGNORE INTO ${d.table(table)} (${cols}) VALUES ${values}` : `INSERT INTO ${d.table(table)} (${cols}) VALUES ${values} ON CONFLICT (${key}) DO NOTHING`);
const ago = (d: SqlDialect, msAgo: number) => d.plusMs(d.storeNow, String(-Math.trunc(msAgo)));
/** `$first …` placeholders for a list, bound with `bind`. */
function list(d: SqlDialect, vals: readonly number[], params: unknown[]): string {
  return vals.map((v) => { params.push(d.bindInt(v)); return `$${params.length}`; }).join(', ');
}
// An event's payload is an opaque payload: the payload codec's text (PL132), written by `ops.ts`.
const parseJson = (v: unknown): unknown => payloadOf(v);
const keyOf = (d: SqlDialect, r: Row): EventKey => ({ orgId: d.readText(r.org_id)!, ownerKey: d.readText(r.owner_key)!, eventId: d.readText(r.event_id)! });
/** The due condition (§5 POLL step 4): `pending`/`released` with `next_at` NULL or past, or `held` with `lease_until` past. */
const dueCond = (d: SqlDialect) =>
  `((status IN ('pending', 'released') AND (next_at IS NULL OR next_at <= ${d.storeNow})) OR (status = 'held' AND lease_until <= ${d.storeNow}))`;

function txOf(tx: SqlTx): EventsTx {
  const d = tx.dialect;
  const t = (s: string) => d.table(s);
  return {
    marks: (orgId, ownerKey) => readOwnerMarksIn(tx, orgId, ownerKey === '' ? undefined : ownerKey),
    async insertEvent(topic, k, payload) {
      tx.locks.note('events', [topic, k.orgId, k.ownerKey, k.eventId], 'exclusive');
      const r = await tx.query(insertIgnore(d, 'events', 'topic, org_id, owner_key, event_id, seq, payload, created_at', `($1, $2, $3, $4, NULL, $5, ${d.storeNow})`, 'topic, org_id, owner_key, event_id'),
        [topic, k.orgId, k.ownerKey, k.eventId, payload]);
      return r.rowCount === 1;
    },
    async depthFloor(topic) {
      const r = await tx.query(`SELECT consumer, cursor_seq, ${d.exactTimeRead('last_polled_at')} AS last_polled_at FROM ${t('event_consumers')} `
        + `WHERE topic = $1 AND status = 'active' AND caught_up_at IS NOT NULL ORDER BY cursor_seq, consumer LIMIT 1`, [topic]);
      const x = r.rows[0];
      return x ? { consumer: d.readText(x.consumer)!, cursorSeq: d.readInt(x.cursor_seq)!, lastPolledAt: displayMillis(d.readTime(x.last_polled_at)!) } : undefined;
    },
    async hasActiveConsumer(topic) {
      return (await tx.query(`SELECT 1 AS x FROM ${t('event_consumers')} WHERE topic = $1 AND status = 'active' LIMIT 1`, [topic])).rows.length > 0;
    },
    async countBacklog(orgId, topic, after, cap) {
      // EACH COUNT IS A LIMITED SUBQUERY (OE6, M7) over `(org_id, topic, seq)`.
      const cond = after === null ? 'seq IS NULL' : 'seq > $3';
      const r = await tx.query(`SELECT COUNT(*) AS n FROM (SELECT 1 AS x FROM ${t('events')} WHERE org_id = $1 AND topic = $2 AND ${cond} LIMIT ${Math.trunc(cap)}) c`,
        after === null ? [orgId, topic] : [orgId, topic, d.bindInt(after)]);
      return d.readInt(r.rows[0]!.n)!;
    },
    async counter(topic, how): Promise<Counter> {
      if (how === 'wait') {
        const row = await lockedRead(tx, { table: 'event_topics', key: { topic }, mode: 'exclusive', columns: ['last_seq'] });
        return row ? { kind: 'held', lastSeq: d.readInt(row.last_seq)! } : { kind: 'absent' };
      }
      tx.locks.note('event_topics', [topic], 'exclusive');
      const r = await tx.query(`SELECT last_seq FROM ${t('event_topics')} WHERE topic = $1${skipLocked(d)}`, [topic]);
      if (r.rows[0]) return { kind: 'held', lastSeq: d.readInt(r.rows[0].last_seq)! };
      if (d.name === 'sqlite') return { kind: 'absent' };
      // No row back: a plain read tells "taken by another holder" from "absent".
      const seen = await tx.query(`SELECT 1 AS x FROM ${t('event_topics')} WHERE topic = $1`, [topic]);
      return seen.rows.length ? { kind: 'taken' } : { kind: 'absent' };
    },
    async insertCounter(topic) {
      // A duplicate key (another first numberer, or a creation) rolls the transaction back; it is run again whole (U11, H2).
      tx.locks.note('event_topics', [topic], 'exclusive');
      await tx.query(`INSERT INTO ${t('event_topics')} (topic, last_seq) VALUES ($1, 0)`, [topic]);
    },
    async pickUnnumbered(topic, limit) {
      const r = await tx.query(`SELECT org_id, owner_key, event_id FROM ${t('events')} WHERE topic = $1 AND seq IS NULL `
        + `ORDER BY created_at, org_id, owner_key, event_id LIMIT ${Math.trunc(limit)}${skipLocked(d)}`, [topic]);
      const out = r.rows.map((x) => keyOf(d, x));
      for (const k of out) tx.locks.note('events', [topic, k.orgId, k.ownerKey, k.eventId], 'exclusive');
      return out;
    },
    async setSeq(topic, k, seq) {
      await tx.query(`UPDATE ${t('events')} SET seq = $1 WHERE topic = $2 AND org_id = $3 AND owner_key = $4 AND event_id = $5 AND seq IS NULL`, [d.bindInt(seq), topic, k.orgId, k.ownerKey, k.eventId]);
    },
    async setCounter(topic, lastSeq) {
      await tx.query(`UPDATE ${t('event_topics')} SET last_seq = $1 WHERE topic = $2`, [d.bindInt(lastSeq), topic]);
    },
    async lockConsumer(topic, consumer) {
      const row = await lockedRead(tx, { table: 'event_consumers', key: { topic, consumer }, mode: 'exclusive',
        columns: ['status', 'cursor_seq', 'catch_up_seq', 'CASE WHEN caught_up_at IS NULL THEN 0 ELSE 1 END AS caught'] });
      return row ? { status: d.readText(row.status) as 'active' | 'retired', cursorSeq: d.readInt(row.cursor_seq)!, catchUpSeq: d.readInt(row.catch_up_seq)!, caughtUp: d.readInt(row.caught) === 1 } : undefined;
    },
    async insertConsumer(topic, consumer, catchUpSeq, caughtUp) {
      // A duplicate key (two first pollers of one name) rolls the page back; it is run again whole and reads the winner's row.
      await tx.query(`INSERT INTO ${t('event_consumers')} (topic, consumer, cursor_seq, status, last_polled_at, retired_at, catch_up_seq, caught_up_at) `
        + `VALUES ($1, $2, 0, 'active', ${d.storeNow}, NULL, $3, ${caughtUp ? d.storeNow : 'NULL'})`, [topic, consumer, d.bindInt(catchUpSeq)]);
    },
    async pageEvents(topic, after, limit) {
      const r = await tx.query(`SELECT seq FROM ${t('events')} WHERE topic = $1 AND seq > $2 ORDER BY seq LIMIT ${Math.trunc(limit)}${keyShare(d)}`, [topic, d.bindInt(after)]);
      const seqs = r.rows.map((x) => d.readInt(x.seq)!);
      for (const s of seqs) tx.locks.note('events', [topic, s], 'shared');
      return seqs;
    },
    async insertDeliveries(topic, consumer, seqs) {
      const params: unknown[] = [topic, consumer, d.bindBool(true)];
      const rows = seqs.map((s) => {
        tx.locks.note('event_deliveries', [topic, consumer, s], 'exclusive');
        params.push(d.bindInt(s), random128());
        return `($1, $2, $${params.length - 1}, 'pending', $3, $${params.length}, 0, 0)`;
      });
      await tx.query(insertIgnore(d, 'event_deliveries', 'topic, consumer, seq, status, is_open, row_id, attempts, releases', rows.join(', '), 'topic, consumer, seq'), params);
    },
    async moveCursor(topic, consumer, to, caughtUp) {
      // FORWARD ONLY (F14): no statement moves the cursor back.
      if (to !== undefined) {
        await tx.query(`UPDATE ${t('event_consumers')} SET cursor_seq = $1${caughtUp ? `, caught_up_at = COALESCE(caught_up_at, ${d.storeNow})` : ''} WHERE topic = $2 AND consumer = $3 AND cursor_seq < $1`,
          [d.bindInt(to), topic, consumer]);
      } else if (caughtUp) {
        await tx.query(`UPDATE ${t('event_consumers')} SET caught_up_at = ${d.storeNow} WHERE topic = $1 AND consumer = $2 AND caught_up_at IS NULL`, [topic, consumer]);
      }
    },
    async eventByKey(topic, k) {
      tx.locks.note('events', [topic, k.orgId, k.ownerKey, k.eventId], 'shared');
      const r = await tx.query(`SELECT seq FROM ${t('events')} WHERE topic = $1 AND org_id = $2 AND owner_key = $3 AND event_id = $4${keyShare(d)}`, [topic, k.orgId, k.ownerKey, k.eventId]);
      return r.rows[0] ? { seq: d.readInt(r.rows[0].seq) } : undefined;
    },
    async release(topic, consumer, seq) {
      tx.locks.note('event_deliveries', [topic, consumer, seq], 'exclusive');
      const r = await tx.query(`UPDATE ${t('event_deliveries')} SET status = 'released', is_open = $1, attempts = 0, first_at = NULL, next_at = NULL, `
        + `released_at = ${d.storeNow}, releases = releases + 1 WHERE topic = $2 AND consumer = $3 AND seq = $4 AND status = 'quarantined'`, [d.bindBool(true), topic, consumer, d.bindInt(seq)]);
      return r.rowCount === 1;
    },
    async retire(topic, consumer) {
      const row = await lockedRead(tx, { table: 'event_consumers', key: { topic, consumer }, mode: 'exclusive', columns: ['status'] });
      if (!row) return 'absent';
      if (d.readText(row.status) === 'retired') return 'was-retired';
      await tx.query(`UPDATE ${t('event_consumers')} SET status = 'retired', retired_at = ${d.storeNow} WHERE topic = $1 AND consumer = $2`, [topic, consumer]);
      return 'retired';
    },
    async deliveryBatch(topic, consumer, limit) {
      const r = await tx.query(`SELECT seq FROM ${t('event_deliveries')} WHERE topic = $1 AND consumer = $2 ORDER BY seq LIMIT ${Math.trunc(limit)}${d.lockSuffix('exclusive')}`, [topic, consumer]);
      const seqs = r.rows.map((x) => d.readInt(x.seq)!);
      for (const s of seqs) tx.locks.note('event_deliveries', [topic, consumer, s], 'exclusive');
      return seqs;
    },
    async deleteDeliveries(topic, consumer, seqs) {
      const params: unknown[] = [topic, consumer];
      const r = await tx.query(`DELETE FROM ${t('event_deliveries')} WHERE topic = $1 AND consumer = $2 AND seq IN (${list(d, seqs, params)})`, params);
      return r.rowCount;
    },
    async deleteConsumer(topic, consumer) {
      tx.locks.note('event_consumers', [topic, consumer], 'exclusive');
      await tx.query(`DELETE FROM ${t('event_consumers')} WHERE topic = $1 AND consumer = $2 AND status = 'retired'`, [topic, consumer]);
    },
    async lockCandidates(topic, seqs, deliveredHorizonMs) {
      const params: unknown[] = [topic];
      const age = deliveredHorizonMs === undefined ? '' : ` AND created_at <= ${ago(d, deliveredHorizonMs)}`;
      const r = await tx.query(`SELECT seq FROM ${t('events')} WHERE topic = $1 AND seq IN (${list(d, seqs, params)})${age} ORDER BY seq${skipLocked(d)}`, params);
      const out = r.rows.map((x) => d.readInt(x.seq)!);
      for (const s of out) tx.locks.note('events', [topic, s], 'exclusive');
      return out;
    },
    retentionFloor: (topic) => floorIn(tx, topic),
    async deliveryState(topic, seqs, deadHorizonMs) {
      const params: unknown[] = [topic];
      const young = deadHorizonMs === undefined ? '0' : `CASE WHEN dead_at IS NOT NULL AND dead_at > ${ago(d, deadHorizonMs)} THEN 1 ELSE 0 END`;
      const r = await tx.query(`SELECT seq, status, CASE WHEN dead_at IS NULL THEN 0 ELSE 1 END AS dead, ${young} AS young FROM ${t('event_deliveries')} WHERE topic = $1 AND seq IN (${list(d, seqs, params)})`, params);
      const out = new Map<number, DeliveryState>();
      for (const x of r.rows) {
        const s = d.readInt(x.seq)!;
        const st = d.readText(x.status)!;
        const prev = out.get(s) ?? { open: false, dead: false, youngDead: false };
        out.set(s, { open: prev.open || st === 'pending' || st === 'held' || st === 'released', dead: prev.dead || d.readInt(x.dead) === 1, youngDead: prev.youngDead || d.readInt(x.young) === 1 });
      }
      return out;
    },
    async deleteEvents(topic, seqs) {
      const p1: unknown[] = [topic];
      await tx.query(`DELETE FROM ${t('event_deliveries')} WHERE topic = $1 AND seq IN (${list(d, seqs, p1)})`, p1);
      const p2: unknown[] = [topic];
      return (await tx.query(`DELETE FROM ${t('events')} WHERE topic = $1 AND seq IN (${list(d, seqs, p2)})`, p2)).rowCount;
    },
    async lockOwnerEvents(orgId, subjectId, limit) {
      const r = subjectId === undefined
        ? await tx.query(`SELECT topic, seq, org_id, owner_key, event_id FROM ${t('events')} WHERE org_id = $1 ORDER BY topic, seq LIMIT ${Math.trunc(limit)}${d.lockSuffix('exclusive')}`, [orgId])
        : await tx.query(`SELECT topic, seq, org_id, owner_key, event_id FROM ${t('events')} WHERE org_id = $1 AND owner_key = $2 AND owner_key <> '' ORDER BY topic, seq LIMIT ${Math.trunc(limit)}${d.lockSuffix('exclusive')}`, [orgId, subjectId]);
      const out = r.rows.map((x) => ({ topic: d.readText(x.topic)!, seq: d.readInt(x.seq), key: keyOf(d, x) }));
      for (const x of out) tx.locks.note('events', [x.topic, x.key.orgId, x.key.ownerKey, x.key.eventId], 'exclusive');
      return out;
    },
    async deleteOwnerEvents(rows) {
      const byTopic = new Map<string, number[]>();
      for (const x of rows) if (x.seq !== null) byTopic.set(x.topic, [...(byTopic.get(x.topic) ?? []), x.seq]);
      for (const [topic, seqs] of byTopic) {
        const p: unknown[] = [topic];
        await tx.query(`DELETE FROM ${t('event_deliveries')} WHERE topic = $1 AND seq IN (${list(d, seqs, p)})`, p);
      }
      let n = 0;
      for (const x of rows) {
        n += (await tx.query(`DELETE FROM ${t('events')} WHERE topic = $1 AND org_id = $2 AND owner_key = $3 AND event_id = $4`, [x.topic, x.key.orgId, x.key.ownerKey, x.key.eventId])).rowCount;
      }
      return n;
    },
  };
}

async function floorIn(q: Q, topic: string): Promise<number | null> {
  const r = await q.query(`SELECT MIN(cursor_seq) AS f FROM ${q.dialect.table('event_consumers')} WHERE topic = $1 AND status = 'active'`, [topic]);
  return q.dialect.readInt(r.rows[0]?.f ?? null);
}

/** The events domain on a SQL engine. */
export function sqlEvents(engine: SqlEngine, _keys: KeyRing): EventsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const q: Q = { dialect: d, query: engine.query };
  const keyWhere = 'topic = $1 AND consumer = $2 AND seq = $3';
  const ev: EventsEngine = {
    tx: (label, fn) => engine.transaction((tx) => fn(txOf(tx)), { label }),
    async probeUnnumbered(topic) {
      return (await engine.query(`SELECT 1 AS x FROM ${t('events')} WHERE topic = $1 AND seq IS NULL LIMIT 1`, [topic])).rows.length > 0;
    },
    async touchPolled(topic, consumer) {
      await engine.query(`UPDATE ${t('event_consumers')} SET last_polled_at = ${d.storeNow} WHERE topic = $1 AND consumer = $2 AND last_polled_at < ${ago(d, POLLED_EVERY_MS)}`, [topic, consumer]);
    },
    async due(topic, consumer, limit) {
      const r = await engine.query(`SELECT seq, row_id, attempts, status FROM ${t('event_deliveries')} WHERE topic = $1 AND consumer = $2 AND ${openTerm(d)} AND ${dueCond(d)} ORDER BY seq LIMIT ${Math.trunc(limit)}`, [topic, consumer]);
      return r.rows.map((x): DueDelivery => ({ seq: d.readInt(x.seq)!, rowId: d.readText(x.row_id)!, attempts: d.readInt(x.attempts)!, status: d.readText(x.status) as DueDelivery['status'] }));
    },
    async nextTopic(after) {
      const r = after === undefined
        ? await engine.query(`SELECT topic FROM ${t('events')} ORDER BY topic LIMIT 1`)
        : await engine.query(`SELECT topic FROM ${t('events')} WHERE topic > $1 ORDER BY topic LIMIT 1`, [after]);
      return r.rows[0] ? d.readText(r.rows[0].topic)! : undefined;
    },
    floorOf: (topic) => floorIn(q, topic),
    async walkDelivered(topic, after, floor, horizonMs, limit) {
      const params: unknown[] = [topic, d.bindInt(after)];
      const upTo = floor === null ? '' : (params.push(d.bindInt(floor)), ' AND seq <= $3');
      const r = await engine.query(`SELECT seq, CASE WHEN created_at <= ${ago(d, horizonMs)} THEN 1 ELSE 0 END AS old FROM ${t('events')} WHERE topic = $1 AND seq > $2${upTo} ORDER BY seq LIMIT ${Math.trunc(limit)}`, params);
      return r.rows.map((x) => ({ seq: d.readInt(x.seq)!, old: d.readInt(x.old) === 1 }));
    },
    async walkDead(topic, after, floor, horizonMs, limit) {
      const params: unknown[] = [topic, d.bindInt(after)];
      const upTo = floor === null ? '' : (params.push(d.bindInt(floor)), ' AND seq <= $3');
      const r = await engine.query(`SELECT DISTINCT seq FROM ${t('event_deliveries')} WHERE topic = $1 AND dead_at IS NOT NULL AND dead_at <= ${ago(d, horizonMs)} AND seq > $2${upTo} ORDER BY seq LIMIT ${Math.trunc(limit)}`, params);
      return r.rows.map((x) => d.readInt(x.seq)!);
    },
    async retired(limit) {
      const r = await engine.query(`SELECT topic, consumer FROM ${t('event_consumers')} WHERE status = 'retired' ORDER BY topic, consumer LIMIT ${Math.trunc(limit)}`);
      return r.rows.map((x) => ({ topic: d.readText(x.topic)!, consumer: d.readText(x.consumer)! }));
    },
    async activeConsumers(idleAfterMs) {
      const r = await engine.query(`SELECT topic, consumer, cursor_seq, ${d.exactTimeRead('last_polled_at')} AS last_polled_at, CASE WHEN caught_up_at IS NULL THEN 0 ELSE 1 END AS caught, `
        + `CASE WHEN last_polled_at <= ${ago(d, idleAfterMs)} THEN 1 ELSE 0 END AS idle FROM ${t('event_consumers')} WHERE status = 'active' ORDER BY topic, consumer`);
      return r.rows.map((x) => ({
        topic: d.readText(x.topic)!, consumer: d.readText(x.consumer)!, cursorSeq: d.readInt(x.cursor_seq)!, lastPolledAt: displayMillis(d.readTime(x.last_polled_at)!),
        caughtUp: d.readInt(x.caught) === 1, idle: d.readInt(x.idle) === 1,
      }));
    },
    async listDead(topic, consumer, scope) {
      const params: unknown[] = [topic, consumer];
      let narrow = '';
      if (scope) {
        params.push(scope.orgId);
        narrow = ` AND e.org_id = $${params.length}`;
        if (scope.persons) { params.push(scope.persons[0]); narrow += ` AND e.owner_key = $${params.length}`; }
      }
      // The dead index, `dead_at IS NOT NULL` carried; the result in `seq` order, today's (§9g.2 (9)); not paged.
      const r = await engine.query(`SELECT d.seq, d.status, d.dead_error, d.dead_attempts, ${d.exactTimeRead('d.dead_at')} AS dead_at, ${d.exactTimeRead('d.released_at')} AS released_at, d.releases, `
        + `e.org_id, e.owner_key, e.event_id, ${d.jsonRead('payload', 'e')} FROM ${t('event_deliveries')} d JOIN ${t('events')} e ON e.topic = d.topic AND e.seq = d.seq `
        + `WHERE d.topic = $1 AND d.consumer = $2 AND d.dead_at IS NOT NULL${narrow} ORDER BY d.seq`, params);
      return r.rows.map((x): DeadEvent => {
        const status = d.readText(x.status)!;
        const shown: DeadEvent['status'] = status === 'delivered' ? 'delivered' : status === 'quarantined' ? 'quarantined' : 'released';
        const released = d.readTime(x.released_at);
        const releases = d.readInt(x.releases)!;
        const k = keyOf(d, x);
        return {
          ...deliveredOf(topic, k, parseJson(x.payload)),
          consumer,
          error: d.readText(x.dead_error) ?? '',
          attempts: d.readInt(x.dead_attempts) ?? 0,
          at: displayMillis(d.readTime(x.dead_at)!),
          ...(released && shown !== 'quarantined' ? { releasedAt: displayMillis(released) } : {}),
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
      const base = `WHERE ${keyWhere} AND row_id = $4 AND ${openTerm(d)} AND ${dueCond(d)}`;
      const key = [topic, consumer, d.bindInt(due.seq), due.rowId];
      if (due.attempts < max) {
        // Two statements with disjoint conditions (CHOSEN BY THE WRITER, §5 step 5): the take ...
        const r = await engine.query(`UPDATE ${t('event_deliveries')} SET status = 'held', is_open = $5, attempts = attempts + 1, hold_token = $6, `
          + `lease_until = ${d.plusMs(d.storeNow, String(leaseMs))}, first_at = COALESCE(first_at, ${d.storeNow}) ${base} AND attempts < $7 AND attempts = $8`,
        [...key, d.bindBool(true), token, d.bindInt(max), d.bindInt(due.attempts)]);
        return r.rowCount === 1 ? 'held' : 'lost';
      }
      // ... or the quarantine of a row whose whole budget started and nothing quarantined it (E7, B8).
      const r = await engine.query(`UPDATE ${t('event_deliveries')} SET status = 'quarantined', is_open = $5, lease_until = NULL, dead_error = $6, dead_at = ${d.storeNow}, `
        + `dead_attempts = attempts ${base} AND attempts >= $7 AND attempts = $8`, [...key, d.bindBool(false), deadError, d.bindInt(max), d.bindInt(due.attempts)]);
      return r.rowCount === 1 ? 'quarantined' : 'lost';
    },
    async readTaken(topic, consumer, seq, token) {
      const r = await engine.query(`SELECT e.org_id, e.owner_key, e.event_id, ${d.jsonRead('payload', 'e')}, ${d.exactTimeRead('x.lease_until')} AS lease_until `
        + `FROM ${t('events')} e JOIN ${t('event_deliveries')} x ON x.topic = e.topic AND x.seq = e.seq WHERE e.topic = $1 AND e.seq = $2 AND x.consumer = $3 AND x.hold_token = $4`, [topic, d.bindInt(seq), consumer, token]);
      const x = r.rows[0];
      const leaseUntil = x ? d.readTime(x.lease_until) : null;
      return x && leaseUntil ? { key: keyOf(d, x), payload: parseJson(x.payload), leaseUntil } : undefined;
    },
    async renew(h, leaseMs, maxHoldMs) {
      const next = d.plusMs(d.storeNow, String(leaseMs));
      const params: unknown[] = [h.topic, h.consumer, d.bindInt(h.seq), h.holdToken];
      let value = next;
      if (maxHoldMs !== undefined) {
        // Capped at the attempt's start plus `maxHoldMs`: the take wrote start + `leaseMs`.
        params.push(d.bindTime(h.takenLease));
        const cap = d.plusMs(d.exactTimeBind(`$${params.length}`), String(maxHoldMs - leaseMs));
        value = `CASE WHEN ${next} < ${cap} THEN ${next} ELSE ${cap} END`;
      }
      const r = await engine.query(`UPDATE ${t('event_deliveries')} SET lease_until = ${value} WHERE ${keyWhere} AND status = 'held' AND hold_token = $4`, params);
      return r.rowCount === 1;
    },
    async acknowledge(h) {
      // NOT conditioned on the token (a handler that finished has delivered the event), conditioned on the row's id (H1, N1).
      const r = await engine.query(`UPDATE ${t('event_deliveries')} SET status = 'delivered', is_open = $5, lease_until = NULL WHERE ${keyWhere} AND row_id = $4 AND status <> 'delivered'`,
        [h.topic, h.consumer, d.bindInt(h.seq), h.rowId, d.bindBool(false)]);
      return r.rowCount === 1;
    },
    async giveBack(h, delayMs) {
      const r = await engine.query(`UPDATE ${t('event_deliveries')} SET status = 'pending', is_open = $5, lease_until = NULL, attempts = attempts - 1, next_at = ${d.plusMs(d.storeNow, String(delayMs))} `
        + `WHERE ${keyWhere} AND status = 'held' AND hold_token = $4 AND attempts > 0`, [h.topic, h.consumer, d.bindInt(h.seq), h.holdToken, d.bindBool(true)]);
      return r.rowCount === 1;
    },
    async fail(h, maxAttempts, delayMs, error) {
      const max = attemptsBound(maxAttempts);
      const key = [h.topic, h.consumer, d.bindInt(h.seq), h.holdToken];
      const held = `WHERE ${keyWhere} AND status = 'held' AND hold_token = $4`;
      if (h.attempts < max) {
        const r = await engine.query(`UPDATE ${t('event_deliveries')} SET status = 'pending', is_open = $5, lease_until = NULL, next_at = ${d.plusMs(d.storeNow, String(delayMs))} ${held} AND attempts < $6`,
          [...key, d.bindBool(true), d.bindInt(max)]);
        return r.rowCount === 1 ? 'pending' : 'lost';
      }
      const r = await engine.query(`UPDATE ${t('event_deliveries')} SET status = 'quarantined', is_open = $5, lease_until = NULL, dead_error = $6, dead_at = ${d.storeNow}, dead_attempts = attempts ${held} AND attempts >= $7`,
        [...key, d.bindBool(false), error, d.bindInt(max)]);
      return r.rowCount === 1 ? 'quarantined' : 'lost';
    },
  };
}


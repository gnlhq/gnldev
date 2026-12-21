// THE EVENTS (plan A15e; design §5 `events`, `event_topics`, `event_consumers`, `event_deliveries`, §9g.2 (8)), the step
// `legacy-events`. Today's events (`@gnldev/events` 0.18) are records of the work store: one log per topic
// (`evt:<enc(topic)>`, `events/src/index.ts:344`), a consumer's cursor (`evtcursor:<topic>:<consumer>`, `:366`) and its
// per-event markers (`evtack`, `evtatt`, `evtdead`, `:338-357`; an owned event's keyed by its id first). Per topic:
//   - THE EVENTS: one row per log record in today's read order (the log's `(seq, ts, id)`, as for the queue), `seq`
//     1… in that order (NUMBERING's numbers: the order every consumer reads), the key `(org_id, owner_key, event_id)`
//     from today's id by `ownerOfName`, `payload` the record's (the domain's writer), `created_at` its `ts`;
//     `event_topics.last_seq` the count.
//   - THE CONSUMERS: every `(topic, consumer)` a cursor or a marker names. `active`, `last_polled_at` and
//     `caught_up_at` the upgrade's time, `catch_up_seq` 0 (an upgraded consumer has read before: `maxDepth`'s floor
//     treats it as caught up). `cursor_seq` = the longest prefix of the topic's events that each have a delivery row of
//     this consumer (THE MEANING of `cursor_seq`, §5): the events past it get theirs from the consumer's next page.
//   - A DELIVERY ROW per (event, consumer) with a marker, by today's readers (`listDeadEvents`, `:750-772`; the
//     poll, `:512-700`): `evtack` → `delivered` (a dead record kept beside it: its `dead_*`, as today's history);
//     `evtdead` with `releasedAt` → `released` (`attempts` 0, `released_at`, `releases`); `evtdead` alone →
//     `quarantined` (`dead_error`, `dead_at`, `dead_attempts`, `releases`); `evtatt` alone → `pending`, `attempts` its
//     `n`, `next_at` its `nextAt` (0 → NULL: due now; a hold of a process that is gone is due at its end, as today),
//     `first_at` its `firstAt` (0 → NULL). No row is `held` (no consumer runs during the upgrade). `row_id` a new
//     random value.
//   - NOT CARRIED: the depth logs (`evtdepth`), the rescan flags (`evtrescan`: a release is a status now, F14), the
//     cursors' own text (rebuilt above from the markers), counted.
// RESUMABLE: per topic, its events by pages of LEGACY_PAGE (one transaction each, first wins), then per consumer its
// row and delivery rows in one transaction (first wins), the topic's counter row last.
import { randomBytes } from 'node:crypto';
import { ownerOfName } from '../../contract/owned-name.js';
import { deserialize } from '../../serialize.js';
import type { MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { insertRowsMongo, insertRowsSql, type Cell, type PlannedRow } from './calls.js';
import { carriedTime } from './carry.js';
import { legacyFirstKeys, legacyTableExists, readLegacyRange, LEGACY_PAGE } from './legacy.js';
import { notNullJson } from './triggers.js';

export interface EventsReport {
  readonly topics: number;
  readonly events: number;
  readonly consumers: number;
  /** Delivery rows by the status written. */
  readonly deliveries: Readonly<Record<string, number>>;
  /** Today's records not carried, by family. */
  readonly notCarried: Readonly<Record<string, number>>;
  /** Markers naming an event no topic log holds (its event is gone), not carried, by key. */
  readonly orphanMarkers: readonly string[];
}

/** The owned-name marker (`contract/owned-name.ts:20`). */
const OWNED = '~o~';
const enc = (part: string) => part.replace(/%/g, '%25').replace(/:/g, '%3A');
const dec = (part: string) => part.replace(/%3A/g, ':').replace(/%25/g, '%');
const isOwnedId = (id: string) => { const o = ownerOfName(id); return o.orgId !== undefined || o.resourceId !== undefined; };
const markerKey = (fam: string, topic: string, consumer: string, id: string) =>
  isOwnedId(id) ? `${fam}:${enc(id)}:${enc(topic)}:${enc(consumer)}` : `${fam}:${enc(topic)}:${enc(consumer)}:${enc(id)}`;
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const readSuper = (v: unknown): unknown => { if (typeof v !== 'string') return undefined; try { return deserialize(v); } catch { return undefined; } };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The (topic, consumer, event id) a marker key names, either shape. Pure. */
export function parseMarker(key: string): { fam: string; topic: string; consumer: string; id: string } | undefined {
  const parts = key.split(':');
  if (parts.length !== 4) return undefined;
  const [fam, a, b, c] = parts as [string, string, string, string];
  return dec(a).startsWith(OWNED) ? { fam, id: dec(a), topic: dec(b), consumer: dec(c) } : { fam, topic: dec(a), consumer: dec(b), id: dec(c) };
}

/** One delivery row from today's three markers of an (event, consumer), or none when no marker is there. Pure. */
export function planDelivery(topic: string, consumer: string, seq: number, m: { ack?: unknown; att?: unknown; dead?: unknown }, t: (ms: number) => unknown): PlannedRow | undefined {
  if (m.ack === undefined && m.att === undefined && m.dead === undefined) return undefined;
  const dead = obj(m.dead);
  const att = typeof m.att === 'number' ? { n: m.att, firstAt: 0, nextAt: 0 } : obj(m.att);
  const status = m.ack !== undefined ? 'delivered' : dead ? (num(dead.releasedAt) > 0 ? 'released' : 'quarantined') : 'pending';
  const T = (ms: number): Cell => ['time', ms > 0 ? t(ms) : null];
  return { table: 'event_deliveries', key: { topic: ['text', topic], consumer: ['text', consumer], seq: ['int', seq] }, values: {
    status: ['text', status], is_open: ['bool', status === 'pending' || status === 'released'], row_id: ['text', randomBytes(16).toString('hex')],
    attempts: ['int', status === 'pending' ? num(att?.n) : 0], hold_token: ['text', null], lease_until: ['time', null],
    next_at: status === 'pending' ? T(num(att?.nextAt)) : ['time', null], first_at: status === 'pending' ? T(num(att?.firstAt)) : ['time', null],
    dead_error: ['text', dead && typeof dead.error === 'string' ? dead.error : null], dead_at: dead ? T(num(dead.at)) : ['time', null],
    dead_attempts: ['int', dead ? num(dead.attempts) : null], releases: ['int', dead ? num(dead.releases) : 0], released_at: dead ? T(num(dead.releasedAt)) : ['time', null],
  } };
}

async function kv(engine: Engine, key: string): Promise<unknown> {
  const [r] = await readLegacyRange(engine, 'work_kv', key, true);
  return r ? readSuper(r.value) : undefined;
}

async function write(engine: Engine, rows: PlannedRow[]): Promise<void> {
  if (!rows.length) return;
  if (engine.family === 'mongo') await engine.transaction((tx: MongoTx) => insertRowsMongo(tx, engine, rows), { label: 'upgrade.events' });
  else await engine.transaction((tx: SqlTx) => insertRowsSql(tx, rows), { label: 'upgrade.events' });
}

/** The step `legacy-events` (see the file's head). */
export async function moveLegacyEvents(engine: Engine): Promise<EventsReport> {
  const out = { topics: 0, events: 0, consumers: 0, deliveries: {} as Record<string, number>, notCarried: {} as Record<string, number>, orphanMarkers: [] as string[] };
  if (!(await legacyTableExists(engine, 'work_log'))) return out;
  const topics: string[] = [];
  for await (const ns of legacyFirstKeys(engine, 'work_log')) {
    if (ns.startsWith('evt:')) topics.push(dec(ns.slice('evt:'.length)));
    else if (ns.startsWith('evtdepth:') || ns.includes(':evtdepth:')) out.notCarried.evtdepth = (out.notCarried.evtdepth ?? 0) + 1;
  }
  // The consumers a cursor or a marker names, per topic.
  const consumers = new Map<string, Set<string>>();
  const add = (topic: string, consumer: string) => { if (!consumers.has(topic)) consumers.set(topic, new Set()); consumers.get(topic)!.add(consumer); };
  const markerIds = new Map<string, Set<string>>();
  for (const r of await readLegacyRange(engine, 'work_kv', 'evtcursor:')) {
    const [, a, b] = String(r.key).split(':');
    if (a !== undefined && b !== undefined) add(dec(a), dec(b));
  }
  out.notCarried.evtcursor = consumers.size ? [...consumers.values()].reduce((n, s) => n + s.size, 0) : 0;
  for (const fam of ['evtack', 'evtatt', 'evtdead']) {
    for (const r of await readLegacyRange(engine, 'work_kv', `${fam}:`)) {
      const m = parseMarker(String(r.key));
      if (!m) continue;
      add(m.topic, m.consumer);
      const k = `${m.topic}\u0000${m.consumer}`;
      if (!markerIds.has(k)) markerIds.set(k, new Set());
      markerIds.get(k)!.add(m.id);
      if (!topics.includes(m.topic)) out.orphanMarkers.push(String(r.key));
    }
  }
  const rescans = (await readLegacyRange(engine, 'work_kv', 'evtrescan:')).length;
  if (rescans) out.notCarried.evtrescan = rescans;
  if (!out.notCarried.evtcursor) delete out.notCarried.evtcursor;
  const t = (ms: number) => carriedTime(engine, ms);
  for (const topic of topics.sort(cmp)) {
    const recs = (await readLegacyRange(engine, 'work_log', `evt:${enc(topic)}`, true))
      .sort((a, b) => ((Number(a.seq) || Number.POSITIVE_INFINITY) - (Number(b.seq) || Number.POSITIVE_INFINITY)) || Number(a.ts) - Number(b.ts) || cmp(String(a.id), String(b.id)));
    const events = recs.map((r, k) => {
      const id = String(r.id);
      const o = ownerOfName(id);
      return { id, seq: k + 1, row: { table: 'events', key: { topic: ['text', topic], org_id: ['text', o.orgId ?? ''], owner_key: ['text', o.resourceId ?? ''], event_id: ['text', o.name] }, values: {
        seq: ['int', k + 1], payload: notNullJson(engine, readSuper(r.payload)), created_at: ['time', t(Number(r.ts ?? 0))],
      } } as PlannedRow };
    });
    for (let k = 0; k < events.length; k += LEGACY_PAGE) await write(engine, events.slice(k, k + LEGACY_PAGE).map((e) => e.row));
    const known = new Set(events.map((e) => e.id));
    for (const consumer of [...(consumers.get(topic) ?? [])].sort(cmp)) {
      for (const id of markerIds.get(`${topic}\u0000${consumer}`) ?? []) if (!known.has(id)) out.orphanMarkers.push(`${topic}/${consumer}/${id}`);
      const rows: PlannedRow[] = [];
      let cursor = 0;
      let prefix = true;
      for (const e of events) {
        const row = planDelivery(topic, consumer, e.seq, {
          ack: await kv(engine, markerKey('evtack', topic, consumer, e.id)), att: await kv(engine, markerKey('evtatt', topic, consumer, e.id)), dead: await kv(engine, markerKey('evtdead', topic, consumer, e.id)),
        }, t);
        if (row) { rows.push(row); if (prefix) cursor = e.seq; } else prefix = false;
      }
      const consumerRow: PlannedRow = { table: 'event_consumers', key: { topic: ['text', topic], consumer: ['text', consumer] }, values: {
        cursor_seq: ['int', cursor], status: ['text', 'active'], last_polled_at: ['time', STORE_NOW], retired_at: ['time', null], catch_up_seq: ['int', 0], caught_up_at: ['time', STORE_NOW],
      } };
      for (let k = 0; k < rows.length || k === 0; k += LEGACY_PAGE) await write(engine, k === 0 ? [consumerRow, ...rows.slice(0, LEGACY_PAGE)] : rows.slice(k, k + LEGACY_PAGE));
      out.consumers++;
      for (const r of rows) { const s = String(r.values.status![1]); out.deliveries[s] = (out.deliveries[s] ?? 0) + 1; }
    }
    await write(engine, [{ table: 'event_topics', key: { topic: ['text', topic] }, values: { last_seq: ['int', events.length] } }]);
    out.topics++;
    out.events += events.length;
  }
  out.orphanMarkers.sort(cmp);
  return out;
}

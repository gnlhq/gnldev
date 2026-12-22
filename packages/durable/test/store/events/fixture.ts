// The events domain's test fixture. The domain is not yet wired into `openStore` (the judge wires `eventsOps` after
// A12), so a test builds it through its factory over a store the harness opened, with THE STORE LAYER'S FAULT INJECTION
// in the connection (faults.ts): the events operations are wrapped by the same seams as the store's own domains, so the
// recorder counts their statements and the stepper holds them (`events.<operation>`), beside `owners.<operation>`.
// Plus: the store's clock moved back on a row (an old event, an old quarantine, an old poll), and THE LOG'S STATE as
// one value per topic (what a crash test compares), on every store.
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import type { OpenStoreOptions } from '../../../src/store/open.js';
import { eventsOps } from '../../../src/store/events/ops.js';
import { sqlEvents } from '../../../src/store/events/sql.js';
import { mongoEvents } from '../../../src/store/events/mongo.js';
import type { EventsOps } from '../../../src/store/events/types.js';
import { faultSeams, type Fault, type StatementRecord } from '../faults.js';
import type { Target } from '../harness.js';

export { countRows, eachLeg, tick } from '../owners/fixture.js';

export interface EventsStore {
  readonly store: Store;
  readonly events: EventsOps;
  readonly statements: StatementRecord[];
  arm(f: Fault): void;
  mark(): number;
  since(op: string, mark?: number): StatementRecord[];
  /** The statements of one operation (the stepper's `FaultyStore` shape). */
  of(op: string): StatementRecord[];
}

/** The target's store with the events tables, the fault seams, and the events domain built through its factory. */
export async function openEvents(target: Target, extra: Partial<OpenStoreOptions> = {}): Promise<EventsStore> {
  const f = faultSeams();
  const store = await target.open({ packages: ['events'], ...extra, seams: { faults: f.seams } });
  const e = engineOf(store);
  const impl = e.family === 'sql' ? sqlEvents(e, store.keys) : mongoEvents(e, store.keys);
  const events = f.seams.domain('events', eventsOps(() => store, impl));
  return {
    store, events, statements: f.statements, arm: f.arm,
    mark: () => f.statements.length,
    since: (op, m = 0) => f.statements.slice(m).filter((s) => s.operation === op),
    of: (op) => f.statements.filter((s) => s.operation === op),
  };
}

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** Moves a time column of a topic's rows back by `byMs` (the store's clock, as an old write would have left it). */
export async function ageRows(s: Store, table: 'events' | 'event_deliveries' | 'event_consumers', column: string, topic: string, byMs: number): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll(table).updateMany({ $and: [{ topic }, { [column]: { $ne: null } }] }, [{ $set: { [column]: { $subtract: [`$${column}`, byMs] } } }]);
    return;
  }
  const d = e.dialect;
  await e.query(`UPDATE ${d.table(table)} SET ${d.id(column)} = ${d.plusMs(d.id(column), String(-byMs))} WHERE topic = $1 AND ${d.id(column)} IS NOT NULL`, [topic]);
}

export interface LogState {
  readonly events: Array<{ org: string; owner: string; id: string; seq: number | null }>;
  readonly counter: number | null;
  readonly consumers: Array<{ consumer: string; cursor: number; status: string; catchUp: number; caughtUp: boolean }>;
  readonly deliveries: Array<{ consumer: string; seq: number; status: string; attempts: number; releases: number; dead: boolean }>;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** THE LOG'S STATE of one topic, as one value (no times, no random ids), sorted. */
export async function logState(s: Store, topic: string): Promise<LogState> {
  const e = sql(s);
  let ev: Array<Record<string, unknown>>; let ct: Array<Record<string, unknown>>; let cs: Array<Record<string, unknown>>; let ds: Array<Record<string, unknown>>;
  if (!e) {
    const m = mongo(s);
    ev = await m.coll('events').find({ topic }).toArray();
    ct = await m.coll('event_topics').find({ topic }).toArray();
    cs = (await m.coll('event_consumers').find({ topic }).toArray()).map((x: any) => ({ ...x, caught: x.caught_up_at == null ? 0 : 1 }));
    ds = (await m.coll('event_deliveries').find({ topic }).toArray()).map((x: any) => ({ ...x, dead: x.dead_at == null ? 0 : 1 }));
  } else {
    const d = e.dialect;
    ev = (await e.query(`SELECT org_id, owner_key, event_id, seq FROM ${d.table('events')} WHERE topic = $1`, [topic])).rows;
    ct = (await e.query(`SELECT last_seq FROM ${d.table('event_topics')} WHERE topic = $1`, [topic])).rows;
    cs = (await e.query(`SELECT consumer, cursor_seq, status, catch_up_seq, CASE WHEN caught_up_at IS NULL THEN 0 ELSE 1 END AS caught FROM ${d.table('event_consumers')} WHERE topic = $1`, [topic])).rows;
    ds = (await e.query(`SELECT consumer, seq, status, attempts, releases, CASE WHEN dead_at IS NULL THEN 0 ELSE 1 END AS dead FROM ${d.table('event_deliveries')} WHERE topic = $1`, [topic])).rows;
  }
  const str = (v: unknown) => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v));
  return {
    events: ev.map((x) => ({ org: str(x.org_id), owner: str(x.owner_key), id: str(x.event_id), seq: num(x.seq) })).sort((a, b) => cmp(`${a.org}\0${a.owner}\0${a.id}`, `${b.org}\0${b.owner}\0${b.id}`)),
    counter: ct[0] ? num(ct[0].last_seq) : null,
    consumers: cs.map((x) => ({ consumer: str(x.consumer), cursor: num(x.cursor_seq)!, status: str(x.status), catchUp: num(x.catch_up_seq)!, caughtUp: Number(x.caught) === 1 })).sort((a, b) => a.consumer.localeCompare(b.consumer)),
    deliveries: ds.map((x) => ({ consumer: str(x.consumer), seq: num(x.seq)!, status: str(x.status), attempts: num(x.attempts)!, releases: num(x.releases)!, dead: Number(x.dead) === 1 }))
      .sort((a, b) => a.consumer.localeCompare(b.consumer) || a.seq - b.seq),
  };
}

/**
 * The claims of THE LOG at any moment (after a kill included): `seq` unique and never above the counter; every
 * delivery row has its event (no orphan, the soft reference); a cursor passes an event only when it has that consumer's
 * delivery row (THE CURSOR RULE; an erased or swept event is gone from both).
 */
export function logClaims(st: LogState): string[] {
  const out: string[] = [];
  const seqs = st.events.map((e) => e.seq).filter((x): x is number => x !== null);
  if (new Set(seqs).size !== seqs.length) out.push(`a seq is given twice: ${seqs}`);
  if (seqs.some((x) => st.counter === null || x > st.counter)) out.push(`a seq above the counter ${st.counter}: ${seqs}`);
  const have = new Set(seqs);
  for (const d of st.deliveries) if (!have.has(d.seq)) out.push(`delivery ${d.consumer}/${d.seq} has no event`);
  for (const c of st.consumers.filter((x) => x.status === 'active')) {
    for (const s of seqs) if (s <= c.cursor && !st.deliveries.some((d) => d.consumer === c.consumer && d.seq === s)) out.push(`${c.consumer} passed ${s} with no delivery row`);
  }
  return out;
}

/** Delivers every due event of a consumer through the store's own operations (read, take, acknowledge), as a poll does. */
export async function drain(ev: EventsOps, topic: string, consumer: string, handler: (payload: unknown) => void = () => undefined): Promise<number> {
  let n = 0;
  for (;;) {
    const page = await ev.readPage({ topic, consumer });
    if (page.outcome !== 'read') return n;
    const due = await ev.dueDeliveries({ topic, consumer });
    for (const row of due) {
      const t = await ev.take({ topic, consumer, due: row, maxAttempts: 8, leaseMs: 60_000 });
      if (t.outcome !== 'held') continue;
      handler(t.event.payload);
      if (await ev.acknowledge({ holder: t.holder })) n++;
    }
    if (page.read === 0 && !due.length) return n;
  }
}

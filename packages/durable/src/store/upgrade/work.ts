// THE WORK HANDLE'S 0.18 RECORDS (B18, lead ruling): what a developer wrote through `storage.work` — log records in
// their own namespaces, ready entries of their own sets, `ackOnce` marks — carried into `work_log`, `work_ready` and
// `work_acks`, in the organization each one belonged to (0.18's organization view prefixed the namespace, the set and
// the key with `org:<o>:`). The queue's and the events' own namespaces and markers are `legacy-jobs`'s and
// `legacy-events`'s; a key-value record (`work.put`, a member that is gone, K34) is counted, not carried. Rides on
// `legacy-events` (after the queue's and the events' steps). Run again, it writes nothing twice (each record first wins).
import { parseOrganizationKey } from '../../organization.js';
import { deserialize } from '../../serialize.js';
import type { Store } from '../port.js';
import type { Engine } from '../port.js';
import { legacyTableExists, readLegacyPage, readLegacyRange, type LegacyRow } from './legacy.js';

/** The queue's and the events' namespaces, sets and markers (`legacy-jobs`, `legacy-events` read them). */
const CLAIMED = /^(qlane|qjob|qready|qown|qlate|qdepth|qcursor|qworkers|qmove|evt|evtdepth|evtcursor|evtrescan|evtack|evtdead)(:|$)|^__q/;

export interface WorkReport { records: number; readyEntries: number; acks: number; notCarried: Record<string, number> }

const split = (name: string): { orgId: string; rest: string } => parseOrganizationKey(name) ?? { orgId: '', rest: name };
const text = (v: unknown): string => (typeof v === 'string' ? v : String(v));

async function* all(engine: Engine, table: 'work_log' | 'work_kv' | 'work_ready'): AsyncGenerator<LegacyRow> {
  let after: readonly unknown[] | undefined;
  for (;;) {
    const page = await readLegacyPage(engine, table, after);
    for (const r of page.rows) yield r;
    if (!page.next) return;
    after = page.next;
  }
}

export async function moveLegacyWork(engine: Engine, store: Store): Promise<WorkReport> {
  const out: WorkReport = { records: 0, readyEntries: 0, acks: 0, notCarried: {} };
  const count = (k: string) => { out.notCarried[k] = (out.notCarried[k] ?? 0) + 1; };
  if (await legacyTableExists(engine, 'work_log')) {
    // A namespace's records in their 0.18 order (`seq`, `ts`, `id`; an unnumbered one after), numbered again in that order.
    const lanes = new Map<string, Array<{ id: string; payload: string; seq: number; ts: number }>>();
    for await (const r of all(engine, 'work_log')) {
      const ns = text(r.ns);
      if (CLAIMED.test(split(ns).rest)) continue;
      let l = lanes.get(ns);
      if (!l) lanes.set(ns, (l = []));
      l.push({ id: text(r.id), payload: text(r.payload), seq: Number(r.seq ?? 0) || Number.MAX_SAFE_INTEGER, ts: Number(r.ts ?? 0) });
    }
    for (const [ns, recs] of lanes) {
      recs.sort((a, b) => a.seq - b.seq || a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const { orgId, rest } = split(ns);
      for (let i = 0; i < recs.length; i += 200) {
        const part = recs.slice(i, i + 200);
        const existed = await store.queue.workAppend({ orgId, records: part.map((x) => ({ ns: rest, id: x.id, payload: x.payload })) });
        out.records += existed.filter((x) => !x).length;
      }
    }
  }
  if (await legacyTableExists(engine, 'work_ready')) {
    const sets = new Map<string, Array<{ id: string; ns: string; kind: string; notBefore: number; rnk: number }>>();
    for await (const r of all(engine, 'work_ready')) {
      const set = text(r.rset);
      if (CLAIMED.test(split(set).rest)) continue;
      let l = sets.get(set);
      if (!l) sets.set(set, (l = []));
      l.push({ id: text(r.id), ns: text(r.ns), kind: text(r.kind), notBefore: Number(r.not_before ?? 0), rnk: Number(r.rnk ?? 0) });
    }
    for (const [set, entries] of sets) {
      entries.sort((a, b) => a.rnk - b.rnk);
      const { orgId, rest } = split(set);
      for (const e of entries) {
        const lane = split(e.ns).rest;
        const rec = await store.queue.workRead({ orgId, ns: lane, id: e.id });
        if (!rec) { count('readyWithoutRecord'); continue; }
        await store.queue.workAppend({ orgId, records: [{ ns: lane, id: e.id, payload: rec.payload }], ready: { set: rest, now: 0, entries: [{ id: e.id, ns: lane, kind: e.kind, notBefore: e.notBefore }] } });
        out.readyEntries++;
      }
    }
  }
  if (await legacyTableExists(engine, 'work_kv')) {
    for await (const r of all(engine, 'work_kv')) {
      const key = text(r.key);
      if (CLAIMED.test(split(key).rest)) continue;
      let v: unknown;
      try { v = deserialize(text(r.value)); } catch { v = undefined; }
      // `ackOnce` wrote `true`; any other value is a key-value record (`work.put`), a member that is gone.
      if (v !== true) { count('keyValue'); continue; }
      const { orgId, rest } = split(key);
      if (await store.queue.workAckOnce({ orgId, key: rest })) out.acks++;
    }
  }
  return out;
}

// THE 0.18 WORK STORE'S ROWS AFTER THE MOVE (one-way upgrade, owner ruling of 8 Dec 2026): with `legacy-journal-delete`,
// once every step is done, so a person's job, event or record is held in one place (the store's tables) and the
// store's erasure reaches all of it. Deleted page by page, one transaction per page:
//   - `gnl_work_ready`: the queue's ready set (`qready`: its order is the jobs' `seq` now) and a developer's entry whose
//     record is in the work log (carried); an entry whose record is gone (`readyWithoutRecord`) stays. Before the log.
//   - `gnl_work_log`: the queue's lanes (`qlane`) and depth logs (`qdepth`), the events' logs (`evt`) and depth logs
//     (`evtdepth`), and a developer's records (each carried); a lane record that is no job record (`legacy-jobs`
//     lists it `unreadable`) stays.
//   - `gnl_work_kv`: the queue's and the events' markers (carried into the job and delivery rows, or the state those
//     were derived from; a lease `qown` and a late report `qlate` name their job) and a developer's `ackOnce` mark
//     (carried); a key-value record (`work.put`, counted `keyValue`, not carried) stays.
// The tables keep their names. Run again, it finds nothing more to delete.
const DELETED_LOGS = /^(qlane|qdepth|evt|evtdepth)(:|$)/;
/** The job and delivery markers `legacy-jobs` and `legacy-events` read by key (jobs.ts, events.ts), beside CLAIMED's. */
const CARRIED_MARKERS = /^(qdone|qfail|qcancel|qtry|qatt|evtatt):/;
const DELETE_PAGE = 200;

export interface WorkClearReport { readonly log: number; readonly kv: number; readonly readyEntries: number }

async function deleteWorkRows(engine: Engine, table: 'work_log' | 'work_kv' | 'work_ready', keys: ReadonlyArray<readonly string[]>): Promise<number> {
  let n = 0;
  for (let i = 0; i < keys.length; i += DELETE_PAGE) {
    const part = keys.slice(i, i + DELETE_PAGE);
    if (engine.family === 'mongo') {
      const filter = table === 'work_log' ? { $or: part.map(([ns, id]) => ({ ns, id })) }
        : table === 'work_kv' ? { _id: { $in: part.map(([k]) => k) } }
          : { $or: part.map(([set, id]) => ({ set, id })) };
      n += await engine.transaction(async (tx) => (await tx.db.collection(`gnl_${table}`).deleteMany(filter, { session: tx.session })).deletedCount ?? 0, { label: 'upgrade.work-delete' });
      continue;
    }
    const d = engine.dialect;
    const cols = table === 'work_log' ? ['ns', 'id'] : table === 'work_kv' ? ['key'] : ['rset', 'id'];
    const params: string[] = [];
    const where = part.map((k) => `(${cols.map((c, j) => { params.push(k[j]!); return `${d.id(c)} = $${params.length}`; }).join(' AND ')})`).join(' OR ');
    n += await engine.transaction(async (tx) => (await tx.query(`DELETE FROM ${d.id(`gnl_${table}`)} WHERE ${where}`, params)).rowCount ?? 0, { label: 'upgrade.work-delete' });
  }
  return n;
}

const decoded = (v: unknown): unknown => { if (typeof v !== 'string') return undefined; try { return deserialize(v); } catch { return undefined; } };

/** Deletes the 0.18 work store's rows the upgrade moved (see above). */
export async function clearLegacyWork(engine: Engine): Promise<WorkClearReport> {
  const out = { log: 0, kv: 0, readyEntries: 0 };
  const hasLog = await legacyTableExists(engine, 'work_log');
  if (await legacyTableExists(engine, 'work_ready')) {
    const gone: string[][] = [];
    for await (const r of all(engine, 'work_ready')) {
      const set = text(r.rset);
      const rest = split(set).rest;
      const ns = text(r.ns);
      const carried = !CLAIMED.test(rest) && hasLog && (await readLegacyRange(engine, 'work_log', ns, true)).some((x) => text(x.id) === text(r.id));
      if (rest === 'qready' || carried) gone.push([set, text(r.id)]);
    }
    out.readyEntries = await deleteWorkRows(engine, 'work_ready', gone);
  }
  if (hasLog) {
    const gone: string[][] = [];
    for await (const r of all(engine, 'work_log')) {
      const ns = text(r.ns);
      const rest = split(ns).rest;
      if (rest === 'qlane' || rest.startsWith('qlane:')) {
        const rec = decoded(r.payload);
        if (!rec || typeof rec !== 'object' || typeof (rec as { type?: unknown }).type !== 'string') continue;
      } else if (CLAIMED.test(rest) && !DELETED_LOGS.test(rest)) continue;
      gone.push([ns, text(r.id)]);
    }
    out.log = await deleteWorkRows(engine, 'work_log', gone);
  }
  if (await legacyTableExists(engine, 'work_kv')) {
    const gone: string[][] = [];
    for await (const r of all(engine, 'work_kv')) {
      const key = text(r.key);
      const rest = split(key).rest;
      if (!CLAIMED.test(rest) && !CARRIED_MARKERS.test(rest) && decoded(r.value) !== true) continue;
      gone.push([key]);
    }
    out.kv = await deleteWorkRows(engine, 'work_kv', gone);
  }
  return out;
}

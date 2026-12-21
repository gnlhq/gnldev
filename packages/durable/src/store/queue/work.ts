// THE WORK HANDLE'S RECORDS (B18, lead ruling; design §9f item 2 THE HANDLES, D:7860-7871). The kept `WorkStore`
// members — `append`, `list`, `read`, `appendReady`, `appendMany`, `deferReady`, `dropReady`, `ackOnce`,
// `deleteIdPrefix`, `listNamespaces` — keep 0.18's meaning (`sqlite-storage.ts` / `postgres-storage.ts` WorkStore at
// 6981171c) over the tables `work_records`, `work_record_seq`, `work_ready_set` and `work_acks` (names 0.18 did not use) (package `queue`), in the organization
// the handle's port names. A record is first wins by `(ns, id)`; it is numbered in its namespace in the transaction that
// appends it (0.18 numbered it on the first `list` after); a ready entry's rank is THE RANK RULE (`readyRank`).
import type { SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { firstWinsInsert, mongoFirstWins } from '../sql-helpers.js';
import { mongoDouble, mongoLong, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { landing } from '../landing.js';
import type { Store } from '../port.js';
import { gateId } from '../values.js';
import { StoreValueError } from '../errors.js';
import { readyRank } from '../../storage.js';
import { knowOrganizationIn } from '../owners/sql.js';
import { mongoKnowOrganizationIn } from '../owners/mongo.js';

export interface WorkRecordIn { readonly ns: string; readonly id: string; readonly payload: string }
export interface WorkReadyIn { readonly id: string; readonly ns: string; readonly kind: string; readonly notBefore: number; readonly step?: number }
export interface WorkRow { readonly id: string; readonly payload: string; readonly ts: number; readonly seq: number }
export interface WorkAfter { readonly seq: number; readonly ts: number; readonly id: string }
/** Who takes a ready entry (`takeReadyHeld`): its hold, the process stamp, the take's TTL. */
export interface WorkHolderIn { readonly hold: string; readonly proc?: string; readonly ttlMs: number }
/** A held ready entry, with its holder's stamp (`reclaimReady`). */
export interface WorkHeldRow { readonly id: string; readonly hold: string; readonly proc?: string; readonly at: number; readonly ttlMs: number }

export interface WorkImpl {
  /** One transaction: each record first wins (`existed` per record, in order), then the ready entries not in the set. */
  append(orgId: string, records: readonly WorkRecordIn[], ready?: { set: string; now: number; entries: readonly WorkReadyIn[] }): Promise<boolean[]>;
  read(orgId: string, ns: string, id: string): Promise<WorkRow | undefined>;
  list(orgId: string, ns: string, after: WorkAfter | undefined, limit: number): Promise<WorkRow[]>;
  deferReady(orgId: string, set: string, id: string, notBefore: number, hold?: string): Promise<void>;
  /** The lowest-ranked ready entry nobody holds (not before `now`, kind not skipped), held by `holder`: one taker wins it. */
  takeReady(orgId: string, set: string, now: number, holder: WorkHolderIn, skipKinds: readonly string[]): Promise<{ ns: string; id: string } | undefined>;
  /** The set's held entries, with their holders' stamps. */
  heldReady(orgId: string, set: string): Promise<WorkHeldRow[]>;
  dropReady(orgId: string, set: string, id: string): Promise<void>;
  ackOnce(orgId: string, key: string): Promise<boolean>;
  deleteIdPrefix(orgId: string, prefix: string): Promise<number>;
  listNamespaces(orgId: string, prefix: string, after: string | undefined, limit: number): Promise<string[]>;
}

/** The work domain's operations, on the `queue` domain (`store.queue.work*`). */
export interface WorkOps {
  workAppend(i: { via?: unknown; orgId?: string; records: readonly WorkRecordIn[]; ready?: { set: string; now: number; entries: readonly WorkReadyIn[] } }): Promise<boolean[]>;
  workRead(i: { via?: unknown; orgId?: string; ns: string; id: string }): Promise<WorkRow | undefined>;
  workList(i: { via?: unknown; orgId?: string; ns: string; after?: WorkAfter; limit: number }): Promise<WorkRow[]>;
  workDeferReady(i: { via?: unknown; orgId?: string; set: string; id: string; notBefore: number; hold?: string }): Promise<void>;
  workDropReady(i: { via?: unknown; orgId?: string; set: string; id: string }): Promise<void>;
  workTakeReady(i: { via?: unknown; orgId?: string; set: string; now: number; holder: WorkHolderIn; skipKinds?: readonly string[] }): Promise<{ ns: string; id: string } | undefined>;
  workHeldReady(i: { via?: unknown; orgId?: string; set: string }): Promise<WorkHeldRow[]>;
  workAckOnce(i: { via?: unknown; orgId?: string; key: string }): Promise<boolean>;
  workDeleteIdPrefix(i: { via?: unknown; orgId?: string; prefix: string }): Promise<number>;
  workListNamespaces(i: { via?: unknown; orgId?: string; prefix: string; after?: string; limit: number }): Promise<string[]>;
}

const LONG = Number.MAX_SAFE_INTEGER;
const whole = (field: string, v: number) => { if (!Number.isSafeInteger(v)) throw new StoreValueError(field, `must be a whole number, got ${v}`); return v; };

export function workOps(store: () => Store, impl: WorkImpl): WorkOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true).orgId;
  const read = (i: { via?: unknown; orgId?: string }, where: string) => { const l = landing(store(), i, where); return l.person ? undefined : l.orgId; };
  return {
    async workAppend(i) {
      const orgId = at(i, 'work.append');
      const records = i.records.map((r, n) => ({ ns: gateId(`records[${n}].ns`, r.ns, LONG), id: gateId(`records[${n}].id`, r.id, LONG), payload: r.payload }));
      const ready = i.ready && { set: gateId('set', i.ready.set, LONG), now: whole('now', i.ready.now), entries: i.ready.entries.map((e) => ({ ...e, id: gateId('id', e.id, LONG), ns: gateId('ns', e.ns, LONG), kind: gateId('kind', e.kind, LONG), notBefore: whole('notBefore', e.notBefore) })) };
      return impl.append(orgId, records, ready);
    },
    async workRead(i) { const o = read(i, 'work.read'); return o === undefined ? undefined : impl.read(o, gateId('ns', i.ns, LONG), gateId('id', i.id, LONG)); },
    async workList(i) { const o = read(i, 'work.list'); return o === undefined ? [] : impl.list(o, gateId('ns', i.ns, LONG), i.after, Math.max(1, whole('limit', i.limit))); },
    async workDeferReady(i) { await impl.deferReady(at(i, 'work.deferReady'), gateId('set', i.set, LONG), gateId('id', i.id, LONG), whole('notBefore', i.notBefore), i.hold); },
    async workDropReady(i) { await impl.dropReady(at(i, 'work.dropReady'), gateId('set', i.set, LONG), gateId('id', i.id, LONG)); },
    async workTakeReady(i) {
      const holder = { hold: gateId('hold', i.holder.hold, LONG), ...(i.holder.proc !== undefined ? { proc: gateId('proc', i.holder.proc, LONG) } : {}), ttlMs: whole('ttlMs', i.holder.ttlMs) };
      return impl.takeReady(at(i, 'work.takeReady'), gateId('set', i.set, LONG), whole('now', i.now), holder, (i.skipKinds ?? []).map((k) => gateId('skipKinds', k, LONG)));
    },
    async workHeldReady(i) { const o = read(i, 'work.heldReady'); return o === undefined ? [] : impl.heldReady(o, gateId('set', i.set, LONG)); },
    async workAckOnce(i) { return impl.ackOnce(at(i, 'work.ackOnce'), gateId('key', i.key, LONG)); },
    async workDeleteIdPrefix(i) { return i.prefix === '' ? 0 : impl.deleteIdPrefix(at(i, 'work.deleteIdPrefix'), i.prefix); },
    async workListNamespaces(i) { const o = read(i, 'work.listNamespaces'); return o === undefined ? [] : impl.listNamespaces(o, i.prefix, i.after, Math.max(1, whole('limit', i.limit))); },
  };
}

/** The first text after every text that starts with `p`, in code-unit (byte) order; undefined: none (a run of U+FFFF). */
function upperOf(p: string): string | undefined {
  let s = p;
  while (s.length) {
    const c = s.charCodeAt(s.length - 1);
    if (c < 0xffff) return s.slice(0, -1) + String.fromCharCode(c + 1);
    s = s.slice(0, -1);
  }
  return undefined;
}

// ── SQL ─────────────────────────────────────────────────────────────────────────────────────────────────

export function sqlWork(engine: SqlEngine): WorkImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const range = (col: string, prefix: string, params: unknown[]): string => {
    params.push(prefix);
    let w = `${col} >= $${params.length}`;
    const up = upperOf(prefix);
    if (up !== undefined) { params.push(up); w += ` AND ${col} < $${params.length}`; }
    return w;
  };
  const rowOf = (x: Record<string, unknown>): WorkRow => ({ id: d.readText(x.record_id)!, payload: d.readText(x.payload)!, ts: d.readInt(x.ts)!, seq: d.readInt(x.seq)! });
  const nextSeq = async (q: SqlTx, orgId: string, ns: string): Promise<number> => {
    const won = await firstWinsInsert(q, { table: 'work_record_seq', key: { org_id: orgId, ns }, values: { seq: d.bindInt(1) } });
    if (won === 'inserted') return 1;
    await q.query(`UPDATE ${t('work_record_seq')} SET seq = seq + 1 WHERE org_id = $1 AND ns = $2`, [orgId, ns]);
    return d.readInt((await q.query(`SELECT seq FROM ${t('work_record_seq')} WHERE org_id = $1 AND ns = $2`, [orgId, ns])).rows[0]!.seq)!;
  };
  return {
    append: (orgId, records, ready) => engine.transaction(async (q) => {
      const existed: boolean[] = [];
      const ts = Date.now();
      await knowOrganizationIn(q, orgId); // the organization the records are of is one the store knows (its purge reaches them)
      for (const r of records) {
        q.locks.note('work_records', [orgId, r.ns, r.id], 'exclusive');
        const there = (await q.query(`SELECT 1 AS one FROM ${t('work_records')} WHERE org_id = $1 AND ns = $2 AND record_id = $3`, [orgId, r.ns, r.id])).rows.length > 0;
        if (!there) {
          const seq = await nextSeq(q, orgId, r.ns);
          const won = await firstWinsInsert(q, { table: 'work_records', key: { org_id: orgId, ns: r.ns, record_id: r.id }, values: { seq: d.bindInt(seq), payload: r.payload, ts: d.bindInt(ts) } });
          existed.push(won === 'existed');
        } else existed.push(true);
      }
      if (ready && ready.entries.length) {
        const f = await q.query(`SELECT MIN(rnk) AS floor FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2 AND not_before <= $3 AND hold IS NULL`, [orgId, ready.set, d.bindInt(ready.now)]);
        const floor = f.rows[0]?.floor == null ? undefined : Number(f.rows[0]!.floor);
        // The set's append order (`entry_seq`): an entry follows every entry of the set it finds, so of two entries of
        // one rank the one appended first is taken first (0.18's `(rnk, seq)`); two appended at once are not ordered.
        const last = await q.query(`SELECT MAX(entry_seq) AS last FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2`, [orgId, ready.set]);
        let entrySeq = last.rows[0]?.last == null ? 0 : Number(last.rows[0]!.last);
        const tops = new Map<string, number | undefined>();
        for (const e of ready.entries) {
          if ((await q.query(`SELECT 1 AS one FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2 AND record_id = $3`, [orgId, ready.set, e.id])).rows.length) continue;
          if (!tops.has(e.ns)) {
            const top = await q.query(`SELECT MAX(rnk) AS top FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2 AND ns = $3`, [orgId, ready.set, e.ns]);
            tops.set(e.ns, top.rows[0]?.top == null ? undefined : Number(top.rows[0]!.top));
          }
          const rank = readyRank(floor, tops.get(e.ns), e.step);
          tops.set(e.ns, rank);
          await firstWinsInsert(q, { table: 'work_ready_set', key: { org_id: orgId, rset: ready.set, record_id: e.id }, values: { ns: e.ns, kind: e.kind, not_before: d.bindInt(e.notBefore), rnk: rank, entry_seq: d.bindInt(++entrySeq) } });
        }
      }
      return existed;
    }, { label: 'work.append' }),
    async read(orgId, ns, id) {
      const r = await engine.query(`SELECT record_id, ${d.jsonRead('payload')}, ts, seq FROM ${t('work_records')} WHERE org_id = $1 AND ns = $2 AND record_id = $3`, [orgId, ns, id]);
      return r.rows[0] ? rowOf(r.rows[0]) : undefined;
    },
    async list(orgId, ns, after, limit) {
      const params: unknown[] = [orgId, ns];
      let w = '';
      if (after) {
        params.push(d.bindInt(after.seq), d.bindInt(after.ts), after.id);
        w = ' AND (seq > $3 OR (seq = $3 AND (ts > $4 OR (ts = $4 AND record_id > $5))))';
      }
      params.push(d.bindInt(limit));
      const r = await engine.query(`SELECT record_id, ${d.jsonRead('payload')}, ts, seq FROM ${t('work_records')} WHERE org_id = $1 AND ns = $2${w} ORDER BY seq, ts, record_id LIMIT $${params.length}`, params);
      return r.rows.map(rowOf);
    },
    deferReady: async (orgId, set, id, notBefore, hold) => {
      const params: unknown[] = [d.bindInt(notBefore), orgId, set, id];
      if (hold !== undefined) params.push(hold);
      await engine.query(`UPDATE ${t('work_ready_set')} SET not_before = $1, hold = NULL, hproc = NULL, hat = NULL, httl = NULL WHERE org_id = $2 AND rset = $3 AND record_id = $4${hold !== undefined ? ' AND hold = $5' : ''}`, params);
    },
    async takeReady(orgId, set, now, holder, skipKinds) {
      // The candidate, then a write that lands only while nobody holds it: of two takers of one entry one wins, the
      // other reads the next candidate (0.18's one-statement take, written so every dialect keeps it). A lost write
      // means another taker won that entry, so every round makes progress: the loop ends when nothing is left, and
      // a taker never answers "nothing" while an entry it may take is there.
      for (;;) {
        const params: unknown[] = [orgId, set, d.bindInt(now)];
        const skip = skipKinds.map((k) => { params.push(k); return `$${params.length}`; });
        const c = await engine.query(`SELECT record_id, ns FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2 AND not_before <= $3 AND hold IS NULL${skip.length ? ` AND kind NOT IN (${skip.join(', ')})` : ''} ORDER BY rnk, entry_seq, record_id LIMIT 1`, params);
        const row = c.rows[0];
        if (!row) return undefined;
        const id = d.readText(row.record_id)!;
        const won = await engine.query(`UPDATE ${t('work_ready_set')} SET hold = $1, hproc = $2, hat = $3, httl = $4 WHERE org_id = $5 AND rset = $6 AND record_id = $7 AND hold IS NULL`,
          [holder.hold, holder.proc ?? null, d.bindInt(now), d.bindInt(holder.ttlMs), orgId, set, id]);
        if (won.rowCount > 0) return { ns: d.readText(row.ns)!, id };
      }
    },
    async heldReady(orgId, set) {
      const r = await engine.query(`SELECT record_id, hold, hproc, hat, httl FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2 AND hold IS NOT NULL ORDER BY record_id`, [orgId, set]);
      return r.rows.map((x) => { const proc = d.readText(x.hproc); return { id: d.readText(x.record_id)!, hold: d.readText(x.hold)!, ...(proc != null ? { proc } : {}), at: d.readInt(x.hat)!, ttlMs: d.readInt(x.httl)! }; });
    },
    dropReady: async (orgId, set, id) => { await engine.query(`DELETE FROM ${t('work_ready_set')} WHERE org_id = $1 AND rset = $2 AND record_id = $3`, [orgId, set, id]); },
    ackOnce: (orgId, key) => engine.transaction(async (q) => {
      await knowOrganizationIn(q, orgId);
      return (await firstWinsInsert(q, { table: 'work_acks', key: { org_id: orgId, ack_key: key }, values: {} })) === 'inserted';
    }, { label: 'work.ackOnce' }),
    deleteIdPrefix: (orgId, prefix) => engine.transaction(async (q) => {
      const p1: unknown[] = [orgId];
      const n = (await q.query(`DELETE FROM ${t('work_records')} WHERE org_id = $1 AND ${range('record_id', prefix, p1)}`, p1)).rowCount;
      const p2: unknown[] = [orgId];
      await q.query(`DELETE FROM ${t('work_ready_set')} WHERE org_id = $1 AND ${range('record_id', prefix, p2)}`, p2);
      return n;
    }, { label: 'work.deleteIdPrefix' }),
    async listNamespaces(orgId, prefix, after, limit) {
      const params: unknown[] = [orgId];
      let w = prefix === '' ? '1 = 1' : range('ns', prefix, params);
      if (after !== undefined) { params.push(after); w += ` AND ns > $${params.length}`; }
      params.push(d.bindInt(limit));
      const r = await engine.query(`SELECT DISTINCT ns FROM ${t('work_records')} WHERE org_id = $1 AND ${w} ORDER BY ns LIMIT $${params.length}`, params);
      return r.rows.map((x) => d.readText(x.ns)!);
    },
  };
}

// ── MongoDB ─────────────────────────────────────────────────────────────────────────────────────────────

type Doc = Record<string, any>;
const lng = (n: number) => mongoLong('value', n);

/**
 * THE NAMESPACE QUEUE (MongoDB only): appends of one namespace in this process wait for each other instead of racing.
 * Every append of a namespace writes its counter document (`work_record_seq`), and a MongoDB transaction that meets
 * a document another one wrote is refused at once, not made to wait as the SQL stores' row lock makes it wait: N
 * appends at once roll back about N²/2 times before the last commits (100 appends of one namespace ran ~55 s). So
 * they take turns here, by namespace (several namespaces in sorted order, so two appends never wait on each other).
 * Appends from other processes still meet the conflict and run again: the counter's write conflict is what keeps
 * the rank rule, and it is untouched; this only stops one process racing itself.
 */
function namespaceQueue(): <T>(keys: readonly string[], fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>();
  return async (keys, fn) => {
    const releases: Array<() => void> = [];
    try {
      for (const key of [...new Set(keys)].sort()) {
        const before = tails.get(key) ?? Promise.resolve();
        let release!: () => void;
        const mine = new Promise<void>((r) => { release = r; });
        const tail = before.then(() => mine);
        tails.set(key, tail);
        releases.push(() => { release(); if (tails.get(key) === tail) tails.delete(key); });
        await before;
      }
      return await fn();
    } finally { for (const r of releases) r(); }
  };
}

export function mongoWork(engine: MongoEngine): WorkImpl {
  const c = (s: string) => engine.coll(s);
  const ses = (q: MongoTx) => ({ session: q.session });
  const rangeOf = (prefix: string): Doc => { const up = upperOf(prefix); return up === undefined ? { $gte: prefix } : { $gte: prefix, $lt: up }; };
  const rowOf = (x: Doc): WorkRow => ({ id: x.record_id, payload: x.payload, ts: readMongoWhole(x.ts)!, seq: readMongoWhole(x.seq)! });
  const inTurn = namespaceQueue();
  return {
    append: (orgId, records, ready) => inTurn(records.map((r) => `${orgId}\u0000${r.ns}`), () => engine.transaction(async (q) => {
      const existed: boolean[] = [];
      const ts = Date.now();
      await mongoKnowOrganizationIn(q, orgId);
      for (const r of records) {
        q.locks.note('work_records', [orgId, r.ns, r.id], 'exclusive');
        if (await q.coll('work_records').findOne({ org_id: orgId, ns: r.ns, record_id: r.id }, ses(q))) { existed.push(true); continue; }
        const s = await q.coll('work_record_seq').findOneAndUpdate({ org_id: orgId, ns: r.ns }, { $inc: { seq: lng(1) } }, { upsert: true, returnDocument: 'after', ...ses(q) });
        const seq = readMongoWhole((s as Doc | null)?.seq ?? (s as Doc)?.value?.seq)!;
        existed.push((await mongoFirstWins(q, { table: 'work_records', key: { org_id: orgId, ns: r.ns, record_id: r.id }, values: { seq: lng(seq), payload: r.payload, ts: lng(ts) } })) === 'existed');
      }
      if (ready && ready.entries.length) {
        const f = (await q.coll('work_ready_set').find({ org_id: orgId, rset: ready.set, not_before: { $lte: lng(ready.now) }, hold: null }, ses(q)).sort({ rnk: 1 }).limit(1).toArray()) as Doc[];
        const floor = f[0] ? Number(f[0].rnk) : undefined;
        // The set's append order, as the SQL store's (`entry_seq`).
        const last = (await q.coll('work_ready_set').find({ org_id: orgId, rset: ready.set }, ses(q)).sort({ entry_seq: -1 }).limit(1).toArray()) as Doc[];
        let entrySeq = last[0] ? readMongoWhole(last[0].entry_seq)! : 0;
        const tops = new Map<string, number | undefined>();
        for (const e of ready.entries) {
          if (await q.coll('work_ready_set').findOne({ org_id: orgId, rset: ready.set, record_id: e.id }, ses(q))) continue;
          if (!tops.has(e.ns)) {
            const top = (await q.coll('work_ready_set').find({ org_id: orgId, rset: ready.set, ns: e.ns }, ses(q)).sort({ rnk: -1 }).limit(1).toArray()) as Doc[];
            tops.set(e.ns, top[0] ? Number(top[0].rnk) : undefined);
          }
          const rank = readyRank(floor, tops.get(e.ns), e.step);
          tops.set(e.ns, rank);
          await mongoFirstWins(q, { table: 'work_ready_set', key: { org_id: orgId, rset: ready.set, record_id: e.id }, values: { ns: e.ns, kind: e.kind, not_before: lng(e.notBefore), rnk: mongoDouble(rank), entry_seq: lng(++entrySeq), hold: null } });
        }
      }
      return existed;
    }, { label: 'work.append' })),
    async read(orgId, ns, id) {
      const x = (await c('work_records').findOne({ org_id: orgId, ns, record_id: id })) as Doc | null;
      return x ? rowOf(x) : undefined;
    },
    async list(orgId, ns, after, limit) {
      const f: Doc = { org_id: orgId, ns };
      if (after) f.$or = [{ seq: { $gt: lng(after.seq) } }, { seq: lng(after.seq), ts: { $gt: lng(after.ts) } }, { seq: lng(after.seq), ts: lng(after.ts), record_id: { $gt: after.id } }];
      return ((await c('work_records').find(f).sort({ seq: 1, ts: 1, record_id: 1 }).limit(limit).toArray()) as Doc[]).map(rowOf);
    },
    deferReady: async (orgId, set, id, notBefore, hold) => {
      await c('work_ready_set').updateOne({ org_id: orgId, rset: set, record_id: id, ...(hold !== undefined ? { hold } : {}) }, { $set: { not_before: lng(notBefore), hold: null, hproc: null, hat: null, httl: null } });
    },
    async takeReady(orgId, set, now, holder, skipKinds) {
      const x = (await c('work_ready_set').findOneAndUpdate(
        { org_id: orgId, rset: set, not_before: { $lte: lng(now) }, hold: null, ...(skipKinds.length ? { kind: { $nin: [...skipKinds] } } : {}) },
        { $set: { hold: holder.hold, hproc: holder.proc ?? null, hat: lng(now), httl: lng(holder.ttlMs) } },
        { sort: { rnk: 1, entry_seq: 1, record_id: 1 }, returnDocument: 'after' },
      )) as Doc | null;
      // The driver answers the document (v6) or `{ value }` (v5).
      const got = (x && !('record_id' in x) && 'value' in x ? x.value : x) as Doc | null;
      return got ? { ns: got.ns, id: got.record_id } : undefined;
    },
    async heldReady(orgId, set) {
      const rows = (await c('work_ready_set').find({ org_id: orgId, rset: set, hold: { $ne: null } }).sort({ record_id: 1 }).toArray()) as Doc[];
      return rows.map((x) => ({ id: x.record_id, hold: x.hold, ...(x.hproc != null ? { proc: x.hproc } : {}), at: readMongoWhole(x.hat)!, ttlMs: readMongoWhole(x.httl)! }));
    },
    dropReady: async (orgId, set, id) => { await c('work_ready_set').deleteOne({ org_id: orgId, rset: set, record_id: id }); },
    ackOnce: (orgId, key) => engine.transaction(async (q) => {
      await mongoKnowOrganizationIn(q, orgId);
      return (await mongoFirstWins(q, { table: 'work_acks', key: { org_id: orgId, ack_key: key }, values: {} })) === 'inserted';
    }, { label: 'work.ackOnce' }),
    deleteIdPrefix: (orgId, prefix) => engine.transaction(async (q) => {
      const n = (await q.coll('work_records').deleteMany({ org_id: orgId, record_id: rangeOf(prefix) }, ses(q))).deletedCount as number;
      await q.coll('work_ready_set').deleteMany({ org_id: orgId, record_id: rangeOf(prefix) }, ses(q));
      return n;
    }, { label: 'work.deleteIdPrefix' }),
    async listNamespaces(orgId, prefix, after, limit) {
      const ns: Doc = prefix === '' ? {} : rangeOf(prefix);
      if (after !== undefined) ns.$gt = after;
      const names = ((await c('work_records').distinct('ns', { org_id: orgId, ...(Object.keys(ns).length ? { ns } : {}) })) as string[]).sort();
      return names.slice(0, limit);
    },
  };
}

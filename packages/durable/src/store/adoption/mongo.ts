// The adoption's statements on MongoDB, the same statements as sql.ts: a move is `updateMany({ org_id: '' }, { $set:
// { org_id: :o } })` per collection (the key is a unique index beside `_id`, so no document is written again under a
// new `_id`); a twin read pages the root documents' keys and asks :o for them; a counter twin is `$inc`. The real run
// is ONE multi-document transaction, refused whole when it outlasts the server's transaction lifetime (as today); a
// dry run reads outside any.
import { STORE_NOW } from '../time.js';
import { mongoFirstUseInsert, mongoLockedRead } from '../sql-helpers.js';
import { mongoBytes, readMongoBytes, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { tablesOf } from '../scheduler/installed.js';
import { waitsInMongo } from '../cancel/mongo.js';
import type { AdoptionEngine, AdoptionQ, RootRow } from './paths.js';
import type { Cond, Pass, TableShape } from './rules.js';

type Doc = Record<string, any>;

/** Root keys asked of :o per query. */
const TWIN_PAGE = 200;

export function mongoAdoption(engine: MongoEngine): AdoptionEngine {
  return {
    tables: () => tablesOf(engine),
    run(dryRun, fn) {
      if (dryRun) return fn(statements((s) => engine.coll(s), undefined));
      return engine.transaction((tx) => fn(statements((s) => tx.coll(s), tx)), { label: 'adoption.adoptRoot' });
    },
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function statements(coll: (s: string) => any, tx: MongoTx | undefined): AdoptionQ {
  const o = tx ? { session: tx.session } : {};

  /** The root documents meeting the conditions, each condition its own clause. */
  const filter = (conds: readonly Cond[], root = 'org_id'): Doc => {
    const and: Doc[] = [{ [root]: '' }];
    for (const c of conds) {
      if ('notIn' in c) { and.push({ [c.col]: { $nin: [...c.notIn] } }); continue; }
      if ('nullOrIn' in c) { and.push({ [c.col]: { $in: [null, ...c.nullOrIn] } }); continue; }
      if ('youngerThanMs' in c) { and.push({ $expr: { $gt: ['$' + c.col, { $subtract: ['$$NOW', c.youngerThanMs] }] } }); continue; }
      if ('cols' in c) {
        if (c.notRows.length) and.push({ $nor: c.notRows.map((r) => Object.fromEntries(c.cols.map((k, i) => [k, r[i]]))) });
      } else if ('eq' in c) and.push({ [c.col]: c.eq });
      else if ('in' in c) and.push({ [c.col]: { $in: [...c.in] } });
      else if ('notNull' in c) and.push({ [c.col]: { $ne: null } });
      else and.push({ [c.col]: { $not: new RegExp(`^${escapeRe(c.notPrefix)}`) } });
    }
    return { $and: and };
  };
  const keyDoc = (shape: TableShape, key: readonly unknown[]): Doc => Object.fromEntries(shape.key.map((k, i) => [k, key[i]]));

  return {
    dryRun: tx === undefined,
    async readOrganization(orgId, firstUse) {
      if (!tx) {
        const r: Doc | null = await coll('organizations').findOne({ org_id: orgId });
        return r ? { status: String(r.status) } : undefined;
      }
      if (firstUse) {
        await mongoFirstUseInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: { status: 'active', created_at: STORE_NOW, purged_at: null, label: null, registered_at: null, adopted_root: false } });
      }
      const r = await mongoLockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'shared' });
      return r ? { status: String(r.status) } : undefined;
    },
    async firstBlocking(b) {
      const sort = Object.fromEntries(b.name.map((c) => [c, 1]));
      const r: Doc | null = await coll(b.table).findOne(filter(b.conds, b.root), { ...o, sort });
      return r ? b.name.map((c) => r[c]) : undefined;
    },
    async inFlightRuns() {
      // The engine's one rule (model.ts `runsInFlight` with `hasRunningClaim`, `subjectRuns`), as sql.ts reads it, over the
      // root's runs that are not completed: `running` and not waiting on a person, or a claim `running`. A parked run moves.
      const runs: Doc[] = await coll('runs').find({ $and: [{ org_id: '' }, { status: { $ne: 'completed' } }] }, o).sort({ run_id: 1 }).toArray();
      const claimed = async (r: Doc): Promise<boolean> => {
        if (await coll('steps').findOne({ $and: [{ org_id: '' }, { owner_kind: 'run' }, { owner_id: r.run_id }, { state: 'running' }, { $or: [{ payload: null }, { partial: true }] }] }, o)) return true;
        if (await coll('tool_calls').findOne({ $and: [{ org_id: '' }, { run_id: r.run_id }, { source_claim_kind: null }, { state: 'running' }, { holder_hold_id: { $ne: null } }] }, o)) return true;
        for (const p of (await coll('tool_calls').find({ $and: [{ org_id: '' }, { run_id: r.run_id }, { source_claim_kind: { $ne: null } }] }, o).toArray()) as Doc[]) {
          const w: Doc | null = await coll('call_claims').findOne({ $and: [{ org_id: '' }, { kind: p.source_claim_kind }, { scope_kind: p.source_scope_kind }, { scope_id: p.source_scope_id },
            { tool_name: p.source_tool_name }, { key_hash: p.source_key_hash }, { state: 'running' }] }, o);
          if (w && (p.window_pointed === true || w.holder_call_id === p.call_id)) return true;
        }
        return false;
      };
      const inFlight: string[] = [];
      let parked = 0;
      for (const r of runs) {
        const waits = await waitsInMongo(coll, '', r, tx?.session);
        if ((r.status === 'running' && !waits) || (await claimed(r))) inFlight.push(String(r.run_id));
        else if (waits) parked++;
      }
      return { inFlight, parked };
    },
    async markAdopted(orgId) {
      tx!.locks.note('organizations', [orgId], 'exclusive');
      await coll('organizations').updateOne({ org_id: orgId }, { $set: { adopted_root: true } }, o);
    },
    async twins(orgId, pass: Pass) {
      const { shape } = pass;
      const sums = pass.twin === 'sum' ? (pass.sums ?? []) : [];
      const projection = Object.fromEntries([...shape.key, ...sums].map((k) => [k, 1]));
      const roots: Doc[] = await coll(shape.table).find(filter(pass.conds), { ...o, projection }).toArray();
      const out: RootRow[] = [];
      for (let i = 0; i < roots.length; i += TWIN_PAGE) {
        const page = roots.slice(i, i + TWIN_PAGE);
        const q = shape.key.length ? { $and: [{ org_id: orgId }, { $or: page.map((r) => keyDoc(shape, shape.key.map((k) => r[k]))) }] } : { org_id: orgId };
        const held: Doc[] = await coll(shape.table).find(q, { ...o, projection: Object.fromEntries(shape.key.map((k) => [k, 1])) }).toArray();
        const sig = (d: Doc) => JSON.stringify(shape.key.map((k) => sigOf(d[k])));
        const at = new Set(held.map(sig));
        for (const r of page) {
          if (!at.has(sig(r))) continue;
          out.push({ key: shape.key.map((k) => r[k]), ...(sums.length ? { sums: sums.map((s) => r[s]) } : {}) });
        }
      }
      return out;
    },
    async count(shape, conds, scope) {
      return coll(shape.table).countDocuments(scope === 'scoped' ? { org_id: { $ne: '' } } : filter(conds), o);
    },
    async distinct(shape, col, conds) {
      return coll(shape.table).distinct(col, filter(conds), o);
    },
    async rows(shape, cols, conds) {
      const found: Doc[] = await coll(shape.table).find(filter(conds), { ...o, projection: Object.fromEntries(cols.map((c) => [c, 1])) }).toArray();
      return found.map((d) => cols.map((c) => d[c]));
    },
    async tombstoned(orgId, digests) {
      if (!digests.length) return [];
      const found: Doc[] = await coll('run_tombstones').find({ $and: [{ org_id: orgId }, { run_digest: { $in: digests.map((g) => mongoBytes(g)) } }] }, { ...o, projection: { run_digest: 1 } }).toArray();
      return found.map((d) => readMongoBytes(d.run_digest)!);
    },
    async deleteRoot(shape, rows) {
      let n = 0;
      for (const r of rows) n += (await coll(shape.table).deleteOne({ $and: [{ org_id: '' }, keyDoc(shape, r.key)] }, o)).deletedCount as number;
      return n;
    },
    async addInto(orgId, pass, row) {
      const inc = Object.fromEntries((pass.sums ?? []).map((s, i) => [s, row.sums![i]]));
      await coll(pass.shape.table).updateOne({ $and: [{ org_id: orgId }, keyDoc(pass.shape, row.key)] }, { $inc: inc }, o);
    },
    async move(orgId, shape, conds) {
      return (await coll(shape.table).updateMany(filter(conds), { $set: { org_id: orgId } }, o)).modifiedCount as number;
    },
    async moveWorkLog(orgId) {
      let n = 0;
      for (const ns of (await coll('work_records').distinct('ns', { org_id: '' }, o)) as string[]) {
        const top = readMongoWhole((await coll('work_record_seq').findOne({ org_id: orgId, ns }, o))?.seq) ?? 0;
        n += (await coll('work_records').updateMany({ org_id: '', ns }, [{ $set: { org_id: orgId, seq: { $add: ['$seq', { $toLong: top }] } } }], o)).modifiedCount as number;
      }
      return n;
    },
    async copyThreads(orgId) {
      // No foreign key on MongoDB: the root's threads move as any other table's rows.
      return (await coll('threads').updateMany({ org_id: '' }, { $set: { org_id: orgId } }, o)).modifiedCount as number;
    },
    async dropRootThreads() { /* moved already */ },
  };
}

/** A key value's identity for a comparison (BinData by its bytes, a Long by its value). */
function sigOf(v: unknown): string {
  const b = v as { _bsontype?: string } | null;
  if (b && b._bsontype === 'Binary') return `b:${readMongoBytes(v)!.toString('hex')}`;
  if (b && (b._bsontype === 'Long' || b._bsontype === 'Int32')) return `n:${readMongoWhole(v)}`;
  if (typeof v === 'number') return `n:${v}`;
  return `s:${JSON.stringify(v)}`;
}

// A TREE'S REMOVAL ON MONGODB (tree-sql.ts): the same statements, one for each collection and for each 500 runs. A
// transaction ends at 60 seconds there. A lock is the document's `fence`, written; a conflict runs the whole again.
import type { KeyRing } from '../keys.js';
import { literal, mongoBytes, mongoLong, readMongoBytes, type MongoTx } from '../mongo-engine.js';
import { mongoFenceMany } from '../sql-helpers.js';
import { runShard } from '../admission/rules.js';
import { closeTombstonesInMongo, dropTombstonesInMongo, writeTombstonesInMongo } from '../owners/mongo.js';
import type { CancelRun, RowKey, TreeTx } from './paths.js';
import { NOW_TABLES, REMOVED_TABLES, type RemovedTable } from './rules.js';

type Doc = Record<string, any>;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** `list`, 500 at a time. */
export const pagesOf = <T>(list: readonly T[]): T[][] => Array.from({ length: Math.ceil(list.length / 500) }, (_, n) => list.slice(n * 500, (n + 1) * 500));

/** One collection's documents of the listed runs, by the field that names the run there (tree-sql.ts `whereOf`). */
export const filterOf = (orgId: string, x: RemovedTable, ids: readonly string[]): Doc => ({
  $and: [{ org_id: orgId }, ...(x.of === 'owner_id' ? [{ owner_kind: 'run' }] : []), ...(x.of === 'scope_id' ? [{ scope_kind: { $in: ['request', 'run'] } }] : []),
    { [x.of]: { $in: [...ids] } }, ...(x.table === 'run_holds' ? [{ kind: { $ne: 'named' } }] : [])],
});

export function treeTxOfMongo(q: MongoTx, keys: KeyRing, orgId: string, runOf: (x: Doc) => CancelRun): TreeTx {
  const c = (s: string) => q.coll(s);
  const ses = { session: q.session };
  const of = (ids: readonly string[], ...more: Doc[]): Doc => ({ $and: [{ org_id: orgId }, { run_id: { $in: [...ids] } }, ...more] });
  const deleteRowsOf = async (ids: readonly string[], which: readonly RemovedTable[]) => {
    for (const x of which) {
      for (const id of ids) q.locks.note(x.table, [orgId, ...(x.of === 'owner_id' ? ['run'] : []), id], 'exclusive');
      for (const some of pagesOf(ids)) await c(x.table).deleteMany(filterOf(orgId, x, some), ses);
    }
  };
  return {
    async heldAny(ids) {
      const holds: Doc = { kind: { $in: ['lock', 'lease'] } };
      let held = false;
      for (const some of pagesOf(ids)) {
        for (const id of some) for (const kind of ['lease', 'lock']) q.locks.note('run_holds', [orgId, id, kind, ''], 'exclusive');
        await mongoFenceMany(q, 'run_holds', of(some, holds));
        held ||= (await c('run_holds').findOne(of(some, holds, { $expr: { $gt: ['$expires_at', '$$NOW'] } }), ses)) !== null;
      }
      return held;
    },
    async dropLocks(ids) { for (const some of pagesOf(ids)) await c('run_holds').deleteMany(of(some, { kind: 'lock' }, { holder_slot: '' }), ses); },
    async lockTree(ids) {
      const out = new Map<string, CancelRun>();
      for (const some of pagesOf(ids)) {
        for (const id of some) q.locks.note('runs', [orgId, id], 'exclusive');
        await mongoFenceMany(q, 'runs', of(some)); // a fence met by another transaction's is a conflict at once, never a wait
        for (const x of (await c('runs').find(of(some), ses).toArray()) as Doc[]) out.set(x.run_id, runOf(x));
      }
      return out;
    },
    async endsOutside(ids) {
      const mine = new Set(ids);
      const out = new Set<string>();
      for (const some of pagesOf(ids)) {
        for (const x of (await c('questions').find(of(some, { kind: 'outcome' }, { status: 'answered' }), { projection: { run_id: 1 }, ...ses }).toArray()) as Doc[]) out.add(x.run_id);
        for (const x of (await c('tool_calls').find(of(some, { source_scope_kind: null }, { state: { $in: ['given_back', 'running', 'suspended'] } }), { projection: { run_id: 1, request_root_id: 1 }, ...ses }).toArray()) as Doc[]) if (!mine.has(x.request_root_id)) out.add(x.run_id);
      }
      return [...out].sort();
    },
    async executedOutside(ids) {
      const mine = new Set(ids);
      const out: RowKey[] = [];
      for (const some of pagesOf(ids)) {
        const rows: Doc[] = await c('tool_calls').find(of(some, { source_scope_kind: 'request' }, { $expr: { $and: [{ $eq: ['$ran_by_run_id', '$run_id'] }, { $eq: ['$ran_by_tool_call_id', '$tool_call_id'] }] } }), ses).toArray();
        for (const x of rows) if (!mine.has(x.source_scope_id)) out.push({ scopeKind: x.source_scope_kind, scopeId: x.source_scope_id, toolName: x.source_tool_name, keyHash: readMongoBytes(x.source_key_hash)! });
      }
      return out;
    },
    async worksOf(ids) {
      const out = new Map<string, { workKey: string | null; workScopeKind: string | null }>();
      for (const some of pagesOf(ids)) {
        for (const x of (await c('run_details').find(of(some, { work_key: { $ne: null } }), { projection: { run_id: 1, work_key: 1, work_scope_kind: 1 }, ...ses }).toArray()) as Doc[]) out.set(x.run_id, { workKey: x.work_key, workScopeKind: x.work_scope_kind ?? null });
      }
      return out;
    },
    async deleteTreeRows(ids, later) {
      if (!later) return deleteRowsOf(ids, REMOVED_TABLES);
      await deleteRowsOf(ids, NOW_TABLES);
      for (const some of pagesOf(ids)) {
        await c('steps').deleteMany({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: { $in: some } }, { kind: 'eval' }] }, ses);
        // THE MARK of rows still to go (tree-sql.ts): a run without a `run_details` document gets one.
        const there = new Set(((await c('run_details').find(of(some), { projection: { run_id: 1 }, ...ses }).toArray()) as Doc[]).map((x) => x.run_id as string));
        const bare = some.filter((id) => !there.has(id));
        if (bare.length) await c('run_details').bulkWrite(bare.map((id) => ({ updateOne: { filter: { org_id: orgId, run_id: id }, update: [{ $set: { org_id: literal(orgId), run_id: literal(id), created_at: '$$NOW' } }], upsert: true } })), { ordered: true, ...ses });
      }
    },
    async deleteRows(list) {
      const sorted = [...list].sort((a, b) => cmp(a.scopeId, b.scopeId) || cmp(a.toolName, b.toolName) || Buffer.compare(a.keyHash, b.keyHash));
      for (let n = 0; n < sorted.length; n += 100) {
        const some = sorted.slice(n, n + 100);
        for (const k of some) q.locks.note('call_claims', [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName, k.keyHash.toString('hex')], 'exclusive');
        await c('call_claims').deleteMany({ $or: some.map((k) => ({ org_id: orgId, kind: 'idem', scope_kind: 'request', scope_id: k.scopeId, tool_name: k.toolName, key_hash: mongoBytes(k.keyHash) })) }, ses);
        await c('tool_call_late_reports').deleteMany({ $or: some.map((k) => ({ org_id: orgId, claim_kind: 'idem', scope_kind: 'request', scope_id: k.scopeId, claim_tool_name: k.toolName, claim_key_hash: mongoBytes(k.keyHash) })) }, ses);
      }
    },
    async deleteRunRows(ids, retention) {
      let n = 0;
      for (const some of pagesOf(ids)) n += (await c('runs').deleteMany(of(some, ...(retention ? [{ held_by_owner: false }, { owner_recorded: true }] : [])), ses)).deletedCount as number;
      return n;
    },
    async uncount(runs) {
      const by = new Map<string, number>();
      for (const r of runs) { const k = JSON.stringify([r.status, runShard(r.runId)]); by.set(k, (by.get(k) ?? 0) + 1); }
      const moves = [...by].map(([k, n]) => [...(JSON.parse(k) as [string, number]), n] as const).sort((a, b) => cmp(a[0], b[0]) || a[1] - b[1]);
      if (!moves.length) return;
      for (const [status, shard] of moves) q.locks.note('org_run_counts', [orgId, status, shard], 'exclusive');
      await c('org_run_counts').bulkWrite(moves.map(([status, shard, n]) => ({ updateOne: { filter: { org_id: orgId, status, shard: mongoLong('shard', shard) }, update: { $inc: { count: mongoLong('count', -n) } }, upsert: true } })), { ordered: true, ...ses });
    },
    tombstones: (list) => writeTombstonesInMongo(q, keys, orgId, list),
    deleteDetails: (ids) => deleteRowsOf(ids, [{ table: 'run_details', of: 'run_id' }]),
    closeTombstones: (list) => closeTombstonesInMongo(q, keys, orgId, list),
    dropTombstones: (ids) => dropTombstonesInMongo(q, keys, orgId, ids),
  };
}

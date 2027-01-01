// The queue domain's MongoDB implementation (full command set, D:7531): the statements of paths.ts's `QueueTx` and
// `QueueEngine` as MongoDB writes them. MongoDB has no row lock: a FOR UPDATE read WRITES the document (its `fence`,
// MONGODB'S FOR UPDATE), the lane is locked by writing the lane document (`$inc: {next_seq: 1}`, never a no-op),
// a SHARE read of a `threads` or `batches` row that must fence a concurrent writer writes its `fence` too (QC5), and
// every filter ANDs each condition as its own clause. A NULL `next_due_at` is an ABSENT field (the partial index).
import type { Caller } from '../../contract/identity.js';
import type { KeyRing } from '../keys.js';
import { literal, mongoBytes, mongoLong, readMongoBytes, readMongoTime, readMongoWhole, mongoTime, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { moveRunCountInMongo, newRunDoc, recordRunChangeInMongo, takeHoldInMongo } from '../admission/mongo.js';
import { canceledRow, startedByOfId } from '../admission/rules.js';
import { cancelInsideInMongo, mongoCancel } from '../cancel/mongo.js';
import { removeItemRunPath } from '../cancel/paths.js';
import { endPendingInMongo } from '../endings/package-mongo.js';
import { readOwnerMarksInMongo, tombstoneCheckInMongo } from '../owners/mongo.js';
import { mongoFenceUpdate, mongoFirstWins, mongoLockedRead } from '../sql-helpers.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { BATCH_DIGEST_TAG, LIVE, batchDigestsOf, rootBatchDigestsOf, type Place, type PutTime } from './rules.js';
import type { Candidate, FullKey, JobRow, LeaseRow, QueueEngine, QueueTx } from './paths.js';
import type { QueueImpl } from './ops.js';
import type { JobOwnerKind, JobStatus, LaneCursor } from './types.js';
import { payloadOf, payloadText } from '../values.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
const keyFilter = (k: FullKey): Doc[] => [{ org_id: k.orgId }, { owner_key: k.ownerKey }, { job_id: k.jobId }];
const jobOf = (x: Doc): JobRow => ({
  orgId: x.org_id, ownerKey: x.owner_key, jobId: x.job_id, ownerKind: x.owner_kind as JobOwnerKind, kind: x.kind, payload: x.payload === null || x.payload === undefined ? null : payloadOf(x.payload),
  payloadFp: readMongoBytes(x.payload_fp), runId: x.run_id, status: x.status as JobStatus, attempts: readMongoWhole(x.attempts)!,
});
const nowPlus = (ms: number) => ({ $add: ['$$NOW', Math.trunc(ms)] });
const putTime = (col: string, t: PutTime): unknown => (t === 'kept' ? `$${col}` : t === 'now' ? '$$NOW' : nowPlus(t.plusMs));
const due = (field: string) => ({ $expr: { $lte: [`$${field}`, '$$NOW'] } });
const isNew = { $eq: [{ $type: '$created_at' }, 'missing'] };
// A function, not a constant: a constant would load the `mongodb` driver (an optional peer) on every import of this package.
const fenceNext = () => ({ $add: [{ $ifNull: ['$fence', lng(0)] }, lng(1)] });
const leaseLive = async (c: (s: string) => any, s: Doc, session?: unknown): Promise<boolean> =>
  !!(await c('run_holds').findOne({ $and: [{ org_id: s.lease_org_id }, { run_id: s.lease_run_id }, { kind: 'lease' }, { token: s.token }] }, session ? { session } : {}));

function batchTombFilter(keys: KeyRing, orgId: string, batchId: string, adopted: boolean): Doc {
  const own = { $and: [{ org_id: orgId }, { batch_digest: { $in: batchDigestsOf(keys, orgId, batchId).map(mongoBytes) } }] };
  return adopted && orgId !== '' ? { $or: [own, { $and: [{ org_id: '' }, { batch_digest: { $in: rootBatchDigestsOf(keys, batchId).map(mongoBytes) } }] }] } : own;
}

export function queueTxOfMongo(q: MongoTx, keys: KeyRing): QueueTx {
  const c = (s: string) => q.coll(s);
  // A row this transaction holds already (its FOR UPDATE read, or an earlier write) is not noted again: the lock
  // record lists each row once, in the place it was first locked.
  const heldKeys = new Set<string>();
  const once = (table: string, key: readonly unknown[]) => { const k = `${table}\u0000${JSON.stringify(key)}`; if (heldKeys.has(k)) return false; heldKeys.add(k); return true; };
  const note = (table: string, key: unknown[]) => { if (once(table, key)) q.locks.note(table, key, 'exclusive'); };
  return {
    async laneEnqueue(orgId, dueMs, lower) {
      note('job_lanes', [orgId]);
      const at = dueMs === null ? '$$NOW' : { $max: ['$$NOW', new Date(dueMs)] };
      const set: Doc = { next_seq: { $add: ['$next_seq', lng(1)] } };
      if (lower) set.next_due_at = { $cond: [{ $or: [{ $eq: [{ $type: '$next_due_at' }, 'missing'] }, { $eq: ['$next_due_at', null] }, { $gt: ['$next_due_at', at] }] }, at, '$next_due_at'] };
      const before: Doc | null = await c('job_lanes').findOneAndUpdate({ org_id: orgId }, [{ $set: set }], { ...ses(q), returnDocument: 'before' });
      return before ? readMongoWhole(before.next_seq)! : undefined;
    },
    async lockLane(orgId) {
      note('job_lanes', [orgId]);
      await c('job_lanes').updateOne({ org_id: orgId }, { $inc: { next_seq: lng(1) } }, ses(q));
    },
    async lowerLane(k, column) {
      note('job_lanes', [k.orgId]);
      const x: Doc | null = await c('jobs').findOne({ $and: keyFilter(k) }, ses(q));
      if (x) await c('job_lanes').updateOne({ org_id: k.orgId }, { $min: { next_due_at: x[column] } }, ses(q));
    },
    async readJob(k) {
      const x: Doc | null = await c('jobs').findOne({ $and: keyFilter(k) }, ses(q));
      return x ? jobOf(x) : undefined;
    },
    async lockJob(k) {
      const x = await mongoLockedRead(q, { table: 'jobs', key: { org_id: k.orgId, owner_key: k.ownerKey, job_id: k.jobId }, mode: 'exclusive' });
      once('jobs', [k.orgId, k.ownerKey, k.jobId]);
      return x ? jobOf(x) : undefined;
    },
    async depth(orgId, limit) {
      let n = 0;
      for (const s of LIVE) n += await c('jobs').countDocuments({ $and: [{ status: s }, { org_id: orgId }] }, { ...ses(q), limit: limit + 1 });
      return Math.min(limit + 1, n);
    },
    async insertJob(v) {
      note('jobs', [v.orgId, v.ownerKey, v.jobId]);
      const runAt = v.runAtMs === null ? null : new Date(v.runAtMs);
      const set: Doc = {
        org_id: literal(v.orgId), owner_key: literal(v.ownerKey), job_id: literal(v.jobId), owner_kind: literal(v.ownerKind), kind: literal(v.kind),
        payload: literal(payloadText(v.payload)), payload_fp: literal(v.payloadFp ? mongoBytes(v.payloadFp) : null), run_id: literal(v.runId),
        last_error: null, status: 'pending', finished_at: null, attempts: literal(lng(0)), due_at: runAt ? literal(runAt) : '$$NOW',
        order_at: runAt ? { $max: ['$$NOW', runAt] } : '$$NOW', seq: literal(lng(v.seq)), enqueued_at: '$$NOW', run_at: literal(runAt), backoff_until: null,
      };
      if (v.copy) {
        const src: Doc = (await c('jobs').findOne({ $and: keyFilter(v.copy.from) }, ses(q)))!;
        set.status = literal(v.copy.status);
        set.attempts = literal(lng(v.copy.attempts));
        set.backoff_until = literal(src.backoff_until ?? null);
        if (v.copy.status !== 'pending') set.finished_at = literal(src.finished_at ?? null);
      }
      await c('jobs').updateOne({ $and: keyFilter(v) }, [{ $set: set }], { ...ses(q), upsert: true });
    },
    async claim(k, read) {
      const col = read === 'waiting' ? 'due_at' : 'order_at';
      note('jobs', [k.orgId, k.ownerKey, k.jobId]);
      const seen: Doc | null = await c('jobs').findOne({ $and: keyFilter(k) }, ses(q));
      if (!seen) return undefined;
      if (await c('run_holds').findOne({ $and: [{ org_id: k.orgId }, { run_id: seen.run_id }, { kind: 'lease' }] }, ses(q))) return undefined;
      // The try's first write: the job's update (another worker's take of the row meets a write conflict).
      const x: Doc | null = await c('jobs').findOneAndUpdate({ $and: [...keyFilter(k), { status: read }, due(col)] }, { $set: { status: 'running' }, $inc: { attempts: lng(1) } }, { ...ses(q), returnDocument: 'after' });
      return x ? jobOf(x) : undefined;
    },
    async putBack(k, p: Place) {
      note('jobs', [k.orgId, k.ownerKey, k.jobId]);
      const backoff = p.backoff === 'kept' ? '$backoff_until' : p.backoff === 'null' ? null : nowPlus(p.backoff.plusMs);
      const r = await c('jobs').updateOne({ $and: [...keyFilter(k), { status: 'running' }] }, [{ $set: {
        status: p.status, order_at: putTime('order_at', p.orderAt), due_at: putTime('due_at', p.dueAt), attempts: { $add: ['$attempts', lng(p.attemptsDelta)] }, backoff_until: backoff,
      } }], ses(q));
      return r.matchedCount === 1;
    },
    async finish(k, from, to, o = {}) {
      note('jobs', [k.orgId, k.ownerKey, k.jobId]);
      const set: Doc = { status: to, finished_at: '$$NOW' };
      if (o.lastError !== undefined) set.last_error = literal(o.lastError);
      if (o.backoffMs !== undefined) set.backoff_until = o.backoffMs > 0 ? nowPlus(o.backoffMs) : null;
      const r = await c('jobs').updateOne({ $and: [...keyFilter(k), { status: { $in: [...from] } }] }, [{ $set: set }], ses(q));
      return r.matchedCount === 1;
    },
    marks: (orgId, subjectId) => readOwnerMarksInMongo(q, orgId, subjectId),
    tombstone: (orgId, runId, adopted) => tombstoneCheckInMongo(q, keys, orgId, runId, adopted),
    async holdRun(orgId, runId) {
      note('runs', [orgId, runId]);
      const x: Doc | null = await c('runs').findOneAndUpdate({ $and: [{ org_id: orgId }, { run_id: runId }] }, { $set: { held_by_owner: true } }, { ...ses(q), returnDocument: 'after' });
      if (!x) return undefined;
      await recordRunChangeInMongo(q, orgId, runId);
      return { threadId: x.thread_id ?? null };
    },
    async threadState(orgId, threadId) {
      // No share lock on MongoDB: the enqueue WRITES the thread's `fence`, so it and the purge's mark conflict (R13).
      const x = await mongoLockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive' });
      return x ? String(x.state) : undefined;
    },
    async birthRun(orgId, runId, caller: Caller) {
      const won = await mongoFirstWins(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: { ...newRunDoc({
        kind: null, startedBy: startedByOfId(runId), entityName: null, parentRunId: null, parentCallId: null, requestRootId: runId, familyRootId: runId,
        caller, threadId: null, outcome: null, admitted: false, epoch: 0,
      }), held_by_owner: true } });
      if (won === 'inserted') await moveRunCountInMongo(q, orgId, runId, undefined, 'pending');
      else await c('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }] }, { $set: { held_by_owner: true } }, ses(q));
      await recordRunChangeInMongo(q, orgId, runId);
      return won === 'inserted' ? 'born' : 'existed';
    },
    async runCanceled(orgId, runId) {
      return (await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, { $or: [{ outcome: 'canceled' }, { $and: [{ canceled_at: { $ne: null } }, { outcome: { $ne: 'completed' } }] }] }] }, { ...ses(q), projection: { _id: 1 } })) !== null;
    },
    async lastJobOfRun(orgId, runId) {
      const x: Doc | null = await c('jobs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }] }, { ...ses(q), sort: { finished_at: -1, seq: -1 } });
      return x ? { status: x.status as JobStatus, lastError: (x.last_error as string | null | undefined) ?? null } : undefined;
    },
    async lockRun(orgId, runId) {
      once('runs', [orgId, runId]);
      await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive' });
    },
    async endRun(orgId, runId, ending) {
      const run = once('runs', [orgId, runId])
        ? await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive' })
        : await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }] }, ses(q));
      if (!run) return;
      if (await c('jobs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, { status: { $in: [...LIVE] } }] }, ses(q))) return;
      // A record the job never started (`pending`) takes the job's ending (`endPendingInMongo`); a job's end that gives
      // none (a live or moved last job) leaves it `pending` with its `ended_at` (F9).
      const unset = (f: string) => ({ $eq: [{ $ifNull: [`$${f}`, null] }, null] });
      const set: Record<string, unknown> = { held_by_owner: false };
      if (!ending) set.ended_at = { $cond: [{ $and: [unset('admitted_at'), unset('ended_at')] }, '$$NOW', '$ended_at'] };
      await c('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }] }, [{ $set: set }], ses(q));
      if (ending && (await endPendingInMongo(q, orgId, runId, ending))) return;
      // The job is canceled and its run had started: the run is canceled with it (sql.ts `endRun`).
      if (ending?.status === 'canceled' && ending.reason === undefined && run.outcome !== 'completed' && !canceledRow(run.canceled_at, run.outcome)
        && (await cancelInsideInMongo(q, keys, orgId, runId, { kind: 'job_canceled' }, 'caller'))) return;
      await recordRunChangeInMongo(q, orgId, runId);
    },
    takeLease: (orgId, runId, take) => takeHoldInMongo(q, orgId, { runId, kind: 'lease' }, take),
    async dropLease(orgId, runId, token, reclaim) {
      note('run_holds', [orgId, runId, 'lease', '']);
      const and: Doc[] = [{ org_id: orgId }, { run_id: runId }, { kind: 'lease' }, { holder_slot: '' }, { token }];
      if (reclaim) {
        const expired = { $expr: { $lt: ['$expires_at', '$$NOW'] } };
        and.push(reclaim.dead ? { $or: [expired, { expires_at: mongoTime(reclaim.expiresAt) }] } : expired);
      }
      return (await c('run_holds').deleteOne({ $and: and }, ses(q))).deletedCount === 1;
    },
    async renewLease(orgId, runId, token, ttlMs) {
      note('run_holds', [orgId, runId, 'lease', '']);
      const r = await c('run_holds').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { kind: 'lease' }, { holder_slot: '' }, { token }] }, [{ $set: { expires_at: nowPlus(ttlMs) } }], ses(q));
      return r.matchedCount === 1;
    },
    async slots(kind) {
      const rows: Doc[] = await c('job_type_slots').find({ kind }, ses(q)).toArray();
      const out = [];
      for (const s of rows) out.push({ slot: readMongoWhole(s.slot_no)!, token: s.token as string, live: await leaseLive(c, s, q.session) });
      return out;
    },
    async takeSlot(kind, slot, seen, l) {
      const holdId = l.processId !== undefined ? l.holdId ?? null : null;
      const values = { lease_org_id: l.orgId, lease_run_id: l.runId, token: l.token, owner: l.owner, process_id: l.processId ?? null, hold_id: holdId, acquired_at: STORE_NOW };
      if (seen === undefined) return (await mongoFirstWins(q, { table: 'job_type_slots', key: { kind, slot_no: lng(slot) }, values })) === 'inserted';
      note('job_type_slots', [kind, slot]);
      const cur: Doc | null = await c('job_type_slots').findOne({ $and: [{ kind }, { slot_no: lng(slot) }, { token: seen }] }, ses(q));
      if (!cur || (await leaseLive(c, cur, q.session))) return false;
      const r = await c('job_type_slots').updateOne({ $and: [{ kind }, { slot_no: lng(slot) }, { token: seen }] }, [{ $set: {
        lease_org_id: literal(l.orgId), lease_run_id: literal(l.runId), token: literal(l.token), owner: literal(l.owner), process_id: literal(l.processId ?? null), hold_id: literal(holdId), acquired_at: '$$NOW',
      } }], ses(q));
      return r.matchedCount === 1;
    },
    async dropSlot(kind, token) {
      note('job_type_slots', [kind ?? '*', token]);
      await c('job_type_slots').deleteMany({ $and: [...(kind !== undefined ? [{ kind }] : []), { token }] }, ses(q));
    },
    async takeBatch(orgId, batchId, v) {
      note('batches', [orgId, batchId]);
      // The plan's first write: the `batches` document (its birth fields only when new, `updated_at` and `fence` always).
      const keep = (f: string, val: unknown) => ({ $cond: [isNew, literal(val), `$${f}`] });
      const r = await c('batches').updateOne({ $and: [{ org_id: orgId }, { batch_id: batchId }] }, [{ $set: {
        org_id: literal(orgId), batch_id: literal(batchId), subject_id: keep('subject_id', v.subjectId), owner_kind: keep('owner_kind', v.ownerKind), token: keep('token', v.token),
        state: keep('state', 'live'), created_at: { $cond: [isNew, '$$NOW', '$created_at'] }, updated_at: '$$NOW', fence: fenceNext(),
      } }], { ...ses(q), upsert: true });
      const x: Doc = (await c('batches').findOne({ $and: [{ org_id: orgId }, { batch_id: batchId }] }, ses(q)))!;
      return { inserted: r.upsertedCount === 1, state: x.state, token: x.token ?? null };
    },
    async shareBatch(orgId, batchId) {
      // A SHARED READ ON MONGODB: SQL's `FOR SHARE`, recorded as shared; the `fence` write is its stand-in, so the
      // purge's write of the document conflicts with this reader.
      const key = { org_id: orgId, batch_id: batchId };
      q.locks.note('batches', Object.values(key), 'shared');
      const x = await c('batches').findOneAndUpdate(key, mongoFenceUpdate(), { ...ses(q), returnDocument: 'after' });
      return x ? { state: String(x.state) } : undefined;
    },
    async batchTombstone(orgId, batchId, adopted) {
      const live = { $or: [{ expires_at: null }, { $expr: { $gt: ['$expires_at', '$$NOW'] } }] };
      return !!(await c('batch_tombstones').findOne({ $and: [batchTombFilter(keys, orgId, batchId, adopted), live] }, ses(q)));
    },
    async insertItem(orgId, batchId, item) {
      await mongoFirstWins(q, { table: 'batch_items', key: { org_id: orgId, batch_id: batchId, item_key: item.itemKey }, values: {
        run_id: item.runId, subject_id: item.subjectId ?? null, preflight: item.preflight === undefined ? null : item.preflight, outcome: null, detail: null, updated_at: STORE_NOW,
      } });
    },
    async lockItem(orgId, batchId, itemKey) {
      const x = await mongoLockedRead(q, { table: 'batch_items', key: { org_id: orgId, batch_id: batchId, item_key: itemKey }, mode: 'exclusive' });
      return x ? { runId: String(x.run_id) } : undefined;
    },
    async touchBatch(orgId, batchId) {
      note('batches', [orgId, batchId]);
      return (await c('batches').updateOne({ $and: [{ org_id: orgId }, { batch_id: batchId }] }, [{ $set: { updated_at: '$$NOW' } }], ses(q))).matchedCount === 1;
    },
    async reportItem(orgId, batchId, itemKey, outcome, detail) {
      note('batch_items', [orgId, batchId, itemKey]);
      await c('batch_items').updateOne({ $and: [{ org_id: orgId }, { batch_id: batchId }, { item_key: itemKey }] }, [{ $set: { outcome: literal(outcome), detail: literal(detail), updated_at: '$$NOW' } }], ses(q));
    },
    async purgingBatch(orgId, batchId) {
      note('batches', [orgId, batchId]);
      const keep = (f: string, val: unknown) => ({ $cond: [isNew, literal(val), `$${f}`] });
      await c('batches').updateOne({ $and: [{ org_id: orgId }, { batch_id: batchId }] }, [{ $set: {
        org_id: literal(orgId), batch_id: literal(batchId), subject_id: keep('subject_id', null), owner_kind: keep('owner_kind', 'unknown'), token: keep('token', null),
        state: 'purging', created_at: { $cond: [isNew, '$$NOW', '$created_at'] }, updated_at: '$$NOW', fence: fenceNext(),
      } }], { ...ses(q), upsert: true });
    },
    async insertBatchTombstone(orgId, batchId) {
      const k = keys.digest(BATCH_DIGEST_TAG, orgId, batchId);
      await mongoFirstWins(q, { table: 'batch_tombstones', key: { org_id: orgId, batch_digest: mongoBytes(k.digest) }, values: { digest_alg: 'hmac-sha256', key_id: k.keyId, at: STORE_NOW, expires_at: null } });
    },
    async endBatchPurge(orgId, batchId, ttlMs) {
      note('batches', [orgId, batchId]);
      await c('batches').deleteOne({ $and: [{ org_id: orgId }, { batch_id: batchId }] }, ses(q));
      note('batch_tombstones', [orgId, batchId]);
      await c('batch_tombstones').updateMany({ $and: [batchTombFilter(keys, orgId, batchId, false), { expires_at: null }] }, [{ $set: { expires_at: ttlMs === undefined ? null : nowPlus(ttlMs) } }], ses(q));
    },
  };
}

const leaseOf = (x: Doc): LeaseRow => ({ orgId: x.org_id, runId: x.run_id, token: x.token, processId: x.process_id ?? null, expiresAt: readMongoTime(x.expires_at)! });

export function mongoQueue(engine: MongoEngine, keys: KeyRing): QueueImpl {
  const c = (s: string) => engine.coll(s);
  const cancel = mongoCancel(engine, keys);
  const barrier = (orgId: string, label: string) => engine.transaction(async (q) => {
    q.locks.note('job_lanes', [orgId], 'exclusive');
    await q.coll('job_lanes').updateOne({ org_id: orgId }, { $inc: { next_seq: lng(1) } }, ses(q));
  }, { label });
  const deleteJobsBy = async (label: string, filter: Doc[], sort: Doc, batch: number): Promise<number> => {
    let n = 0;
    for (;;) {
      const page: Doc[] = await c('jobs').find({ $and: filter }, { sort, limit: batch, projection: { org_id: 1, owner_key: 1, job_id: 1 } }).toArray();
      if (!page.length) return n;
      n += await engine.transaction(async (q) => {
        let k = 0;
        for (const x of page) {
          q.locks.note('jobs', [x.org_id, x.owner_key, x.job_id], 'exclusive');
          k += (await q.coll('jobs').deleteOne({ $and: [...filter, { owner_key: x.owner_key }, { job_id: x.job_id }] }, ses(q))).deletedCount as number;
        }
        return k;
      }, { label });
      if (page.length < batch) return n;
    }
  };
  const live = { $and: [{ $gte: [{ $add: ['$at', '$ttl_ms'] }, '$$NOW'] }, { $lte: ['$at', { $add: ['$$NOW', '$ttl_ms'] }] }] };
  const at = (x: ExactTime) => mongoTime(x);
  const queueEngine: QueueEngine = {
    tx: (label, fn) => engine.transaction((q) => fn(queueTxOfMongo(q, keys)), { label }),
    async ensureLane(orgId) {
      const org: Doc | null = orgId === '' ? null : await c('organizations').findOne({ org_id: orgId });
      if (org?.status === 'purging') return;
      await c('job_lanes').updateOne({ org_id: orgId }, { $setOnInsert: { org_id: orgId, next_seq: lng(1) } }, { upsert: true });
    },
    async readJob(k) {
      const x: Doc | null = await c('jobs').findOne({ $and: keyFilter(k) });
      return x ? jobOf(x) : undefined;
    },
    async fullKinds(limits) {
      const out: string[] = [];
      for (const [kind, limit] of Object.entries(limits)) {
        let n = 0;
        for (const s of (await c('job_type_slots').find({ kind }).toArray()) as Doc[]) if (await leaseLive(c, s)) n++;
        if (n >= limit) out.push(kind);
      }
      return out;
    },
    async dueLanes(o) {
      const and: Doc[] = [{ next_due_at: { $exists: true } }, { next_due_at: { $ne: null } }, due('next_due_at')];
      if (o.after) and.push({ $or: [{ next_due_at: { $gt: at(o.after.at) } }, { $and: [{ next_due_at: at(o.after.at) }, { org_id: { $gt: o.after.orgId } }] }] });
      if (o.atMost) and.push({ $or: [{ next_due_at: { $lt: at(o.atMost.at) } }, { $and: [{ next_due_at: at(o.atMost.at) }, { org_id: { $lte: o.atMost.orgId } }] }] });
      const rows: Doc[] = await c('job_lanes').find({ $and: and }, { sort: { next_due_at: 1, org_id: 1 }, limit: o.limit }).toArray();
      return rows.map((x): LaneCursor => ({ at: readMongoTime(x.next_due_at)!, orgId: x.org_id }));
    },
    async candidates(orgId, full, cn) {
      // The candidate window: the two branches, each in its claim index's order, then the take's total order.
      const window = cn * 2;
      const branch = async (status: 'waiting' | 'pending', col: string) => (await c('jobs').find({ $and: [{ status }, { org_id: orgId }, due(col), ...(full.length ? [{ kind: { $nin: [...full] } }] : [])] },
        { sort: { [col]: 1, seq: 1 }, limit: window }).toArray() as Doc[]).map((x) => ({ x, status, t: (x[col] as Date).getTime(), seq: readMongoWhole(x.seq)! }));
      const all = [...await branch('waiting', 'due_at'), ...await branch('pending', 'order_at')];
      const held = new Set(((await c('run_holds').find({ $and: [{ org_id: orgId }, { kind: 'lease' }, { run_id: { $in: all.map((a) => a.x.run_id) } }] }).toArray()) as Doc[]).map((h) => h.run_id));
      return all.filter((a) => !held.has(a.x.run_id))
        .sort((a, b) => a.t - b.t || a.seq - b.seq || (a.status === b.status ? 0 : a.status === 'waiting' ? -1 : 1))
        .map((a): Candidate => ({ ownerKey: a.x.owner_key, jobId: a.x.job_id, kind: a.x.kind, status: a.status }));
    },
    async recompute(orgId) {
      await engine.transaction(async (q) => {
        q.locks.note('job_lanes', [orgId], 'exclusive');
        const min = async (status: string, col: string) => ((await q.coll('jobs').findOne({ $and: [{ status }, { org_id: orgId }] }, { ...ses(q), sort: { [col]: 1 } })) as Doc | null)?.[col] as Date | undefined;
        const p = await min('pending', 'order_at');
        const w = await min('waiting', 'due_at');
        const least = p && w ? (p < w ? p : w) : p ?? w;
        await q.coll('job_lanes').updateOne({ org_id: orgId }, least ? { $set: { next_due_at: least }, $inc: { next_seq: lng(1) } } : { $unset: { next_due_at: '' }, $inc: { next_seq: lng(1) } }, ses(q));
      }, { label: 'queue.recomputeLane' });
    },
    async expiredLeases(limit) {
      return ((await c('run_holds').find({ $and: [{ kind: 'lease' }, { $expr: { $lt: ['$expires_at', '$$NOW'] } }] }, { sort: { expires_at: 1 }, limit }).toArray()) as Doc[]).map(leaseOf);
    },
    async leaseProcesses() {
      return ((await c('run_holds').distinct('process_id', { $and: [{ kind: 'lease' }, { process_id: { $ne: null } }] })) as string[]).filter((p) => typeof p === 'string');
    },
    async leasesOfProcess(p, limit) {
      return ((await c('run_holds').find({ $and: [{ process_id: p }, { kind: 'lease' }] }, { limit }).toArray()) as Doc[]).map(leaseOf);
    },
    async runningJobOf(orgId, runId) {
      const x: Doc | null = await c('jobs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, { status: 'running' }] });
      return x ? { orgId, ownerKey: x.owner_key, jobId: x.job_id } : undefined;
    },
    async batchItems(orgId, batchId) {
      return ((await c('batch_items').find({ $and: [{ org_id: orgId }, { batch_id: batchId }] }, { sort: { item_key: 1 } }).toArray()) as Doc[]).map((x) => ({ itemKey: x.item_key, runId: x.run_id }));
    },
    async purgingBatches(orgId, limit) {
      return ((await c('batches').find({ $and: [{ org_id: orgId }, { state: 'purging' }] }, { sort: { batch_id: 1 }, limit }).toArray()) as Doc[]).map((x) => x.batch_id as string);
    },
    async removeItemRun(orgId, batchId, itemKey, runId, sides, ttlMs) {
      const r = await removeItemRunPath(cancel.engine(orgId), runId, batchId, itemKey, sides, ttlMs);
      if (r === 'gone') {
        await engine.transaction(async (q) => {
          q.locks.note('batch_items', [orgId, batchId, itemKey], 'exclusive');
          await q.coll('batch_items').deleteOne({ $and: [{ org_id: orgId }, { batch_id: batchId }, { item_key: itemKey }] }, ses(q));
        }, { label: 'cancel.removeRun' });
      }
      return r;
    },
  };
  return {
    engine: queueEngine,
    async sweepJobs(orgId, statuses, horizonMs, batch) {
      let n = 0;
      for (const s of statuses) {
        n += await deleteJobsBy('queue.sweepJobs', [{ org_id: orgId }, { status: s }, { finished_at: { $ne: null } }, { $expr: { $lte: ['$finished_at', { $subtract: ['$$NOW', Math.trunc(horizonMs)] }] } }], { finished_at: 1 }, batch);
      }
      return n;
    },
    async eraseSubjectJobs(orgId, subjectId, batch) {
      await barrier(orgId, 'queue.eraseSubjectJobs');
      return deleteJobsBy('queue.eraseSubjectJobs', [{ org_id: orgId }, { owner_key: subjectId }], { owner_key: 1, job_id: 1 }, batch);
    },
    async purgeOrgJobs(orgId, batch) {
      await barrier(orgId, 'queue.purgeOrgJobs');
      const n = await deleteJobsBy('queue.purgeOrgJobs', [{ org_id: orgId }], { owner_key: 1, job_id: 1 }, batch);
      await engine.transaction(async (q) => {
        q.locks.note('job_type_slots', [orgId], 'exclusive');
        await q.coll('job_type_slots').deleteMany({ lease_org_id: orgId }, ses(q));
      }, { label: 'queue.purgeOrgJobs' });
      await engine.transaction(async (q) => {
        q.locks.note('job_lanes', [orgId], 'exclusive');
        await q.coll('job_lanes').deleteOne({ org_id: orgId }, ses(q));
      }, { label: 'queue.purgeOrgJobs' });
      return n;
    },
    async announceWorker(owner, ttlMs, version) {
      await engine.transaction(async (q) => {
        q.locks.note('queue_workers', [owner], 'exclusive');
        await q.coll('queue_workers').updateOne({ owner }, [{ $set: { owner: literal(owner), at: '$$NOW', ttl_ms: literal(lng(ttlMs)), package_version: literal(lng(version)) } }], { ...ses(q), upsert: true });
        await q.coll('queue_workers').deleteMany({ $expr: { $not: [live] } }, ses(q));
      }, { label: 'queue.announceWorker' });
    },
    async removeWorker(owner) {
      await engine.transaction(async (q) => {
        q.locks.note('queue_workers', [owner], 'exclusive');
        await q.coll('queue_workers').deleteOne({ owner }, ses(q));
      }, { label: 'queue.removeWorker' });
    },
    async anyWorkerLive() {
      return !!(await c('queue_workers').findOne({ $expr: live }));
    },
  };
}

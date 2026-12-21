// The cancel domain's statements on MongoDB, for the one path (paths.ts), the same statements as sql.ts. A FOR UPDATE
// read writes the document's `fence` (`mongoLockedRead`); a shared read only reads. A filter ANDs every condition as
// its own clause (`$and`), so no condition replaces another. A time test is against the server's clock (`$$NOW`).
import type { KeyRing } from '../keys.js';
import { payloadOrAbsent, payloadTextOrNull } from '../values.js';
import { literal, mongoBytes, mongoLong, readMongoBytes, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoLockedRead } from '../sql-helpers.js';
import { moveRunCountInMongo, recordRunChangeInMongo } from '../admission/mongo.js';
import { deriveStatus } from '../admission/rules.js';
import type { StartedBy } from '../admission/types.js';
import { endingLevel1InMongo, writeOutcomeInMongo } from '../steps/mongo.js';
import { endingTailInMongo, finalEndingInMongo } from '../endings/package-mongo.js';
import { delegatedChildInMongo } from '../endings/outcome-mongo.js';
import { relistIn } from '../tool-calls/mongo.js';
import { awaitsAnswerInMongo } from '../tool-calls/doubt.js';
import { deleteSideInMongo, sideInMongo, updateSideInMongo } from '../tool-calls/side-mongo.js';
import { writeTombstoneInMongo } from '../owners/mongo.js';
import type { SidesByCall } from '../endings/package-sql.js';
import { cancelInsideIn as insidePath, type CancelEngine, type CancelRun, type CancelTx, type Candidate, type Repeat, type RowKey } from './paths.js';
import type { CancelImpl } from './ops.js';
import type { CanceledBy } from './types.js';
import { ERASED_BLANK, OWN_TABLES } from './rules.js';

type Doc = Record<string, any>;
const ses = (tx: MongoTx) => ({ session: tx.session });
const DELEGATED = ['sub_agent', 'workflow_tool', 'network_step'];
const ORPHAN_BATCH = 1000;
const set = (v: unknown) => v !== null && v !== undefined;
/** `field` before the horizon: the server's clock, or the caller's `now` (epoch milliseconds, today's `SweepOptions.now`), less `ms`. */
const before = (field: string, ms: number, nowMs?: number) => ({ $expr: { $lte: [`$${field}`, nowMs !== undefined ? new Date(nowMs - ms) : { $subtract: ['$$NOW', ms] }] } });
/** A `swept` tombstone past its `tombstoneTtlMs`: strictly older than it (K-7a ruling T5: one exactly that old stays), as sql.ts. */
const beforeTtl = (ms: number, nowMs?: number) => ({ $expr: { $lt: ['$at', nowMs !== undefined ? new Date(nowMs - ms) : { $subtract: ['$$NOW', ms] }] } });

function runOf(x: Doc): CancelRun {
  const outcome = x.outcome ?? null;
  const suspended = readMongoWhole(x.suspended_count)!;
  return {
    runId: x.run_id, canceled: set(x.canceled_at), cascadeDone: set(x.cancel_cascade_at), outcome, suspended, waitingChildren: readMongoWhole(x.waiting_children) ?? 0, status: deriveStatus(outcome, suspended, set(x.admitted_at)),
    startedBy: x.started_by as StartedBy, parentRunId: x.parent_run_id ?? null, requestRootId: x.request_root_id, familyRootId: x.family_root_id,
    held: x.held_by_owner === true, ownerRecorded: x.owner_recorded === true, admitted: set(x.admitted_at),
  };
}

/** The pick's whole condition, each clause its own (THE DELETE CARRIES THE PICK'S WHOLE CONDITION). */
function repeatClauses(r: Repeat): Doc[] {
  if (r.kind === 'purge' || r.kind === 'owner') return [];
  const base: Doc[] = [{ held_by_owner: false }, { owner_recorded: true }];
  if (r.kind === 'descendant') return base;
  const n = r.nowMs;
  if (r.pick === 'ended') return [...base, { ended_at: { $ne: null } }, before('ended_at', r.horizonMs, n)];
  if (r.pick === 'live') return [...base, { ended_at: null }, { admitted_at: { $ne: null } }, before('last_activity_at', r.horizonMs, n)];
  // The waiting pick's last clause (suspended, or an open outcome question) is `waitsInMongo`'s, read in the same session.
  if (r.pick === 'waiting') return [...base, { admitted_at: { $ne: null } }, before('last_activity_at', r.horizonMs, n)];
  return [...base, { admitted_at: null }, before('last_activity_at', r.horizonMs, n), before('created_at', r.horizonMs, n)];
}
const pickClauses = (kind: 'ended' | 'live' | 'birth' | 'waiting', h: number, n?: number): Doc[] =>
  (kind === 'ended' ? [{ ended_at: { $ne: null } }, before('ended_at', h, n)]
    : kind === 'live' ? [{ ended_at: null }, { admitted_at: { $ne: null } }, before('last_activity_at', h, n)]
      : kind === 'waiting' ? [{ admitted_at: { $ne: null } }, before('last_activity_at', h, n)]
        : [{ admitted_at: null }, before('created_at', h, n), before('last_activity_at', h, n)]);

/** A run that waits on a person (sql.ts `waitsCond`): suspended, or an outcome question open. */
export async function waitsInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown): Promise<boolean> {
  if (deriveStatus(x.outcome ?? null, readMongoWhole(x.suspended_count)!, set(x.admitted_at)) === 'suspended') return true;
  return openInMongo(coll, orgId, x, session);
}

/** An outcome question open on the run (sql.ts `openCond`): a `questions` row of kind `outcome`, or a call that awaits an answer (R21). */
async function openInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown): Promise<boolean> {
  if ((await coll('questions').findOne({ $and: [{ org_id: orgId }, { run_id: x.run_id }, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }] }, { projection: { _id: 1 }, ...(session ? { session } : {}) })) !== null) return true;
  return awaitsAnswerInMongo(coll, orgId, x, session);
}

export function cancelTxOfMongo(q: MongoTx, keys: KeyRing, orgId: string): CancelTx {
  const c = (s: string) => q.coll(s);
  const del = async (table: string, filter: Doc, lockKey: unknown[]) => {
    q.locks.note(table, lockKey, 'exclusive');
    return (await c(table).deleteMany(filter, ses(q))).deletedCount as number;
  };
  const statusOf = async (runId: string) => {
    const x = await c('runs').findOne({ org_id: orgId, run_id: runId }, ses(q));
    return x ? deriveStatus(x.outcome ?? null, readMongoWhole(x.suspended_count)!, set(x.admitted_at)) : undefined;
  };
  return {
    async endOthersJobs(runIds, subjectId) {
      if (!runIds.length) return 0;
      const rows: Doc[] = await c('jobs').find({ $and: [{ org_id: orgId }, { run_id: { $in: [...runIds] } }, { status: { $in: ['waiting', 'pending', 'running'] } }] }, { ...ses(q), sort: { owner_key: 1, job_id: 1 } }).toArray();
      let n = 0;
      for (const x of rows) {
        if (subjectId !== null && x.owner_key === subjectId) continue;
        q.locks.note('jobs', [orgId, x.owner_key, x.job_id], 'exclusive');
        const u = await c('jobs').updateOne({ $and: [{ org_id: orgId }, { owner_key: x.owner_key }, { job_id: x.job_id }, { status: x.status }] },
          [{ $set: { status: 'failed', finished_at: '$$NOW', last_error: literal('run_erased'), backoff_until: null, fence: { $add: [{ $ifNull: ['$fence', mongoLong('fence', 0)] }, 1] } } }], ses(q));
        n += u.modifiedCount as number;
      }
      return n;
    },
    async deleteBatchItem(batchId, itemKey) {
      await del('batch_items', { $and: [{ org_id: orgId }, { batch_id: batchId }, { item_key: itemKey }] }, [orgId, batchId, itemKey]);
    },
    async lockRuns(ids) {
      const out = new Map<string, CancelRun>();
      for (const id of [...new Set(ids)].sort()) {
        const r = (await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: id }, mode: 'exclusive' })) as Doc | null;
        if (r) out.set(id, runOf(r));
      }
      return out;
    },
    dropLock: (runId) => endingLevel1InMongo(q, orgId, runId),
    async flag(runId, reason, by, overwrite) {
      const r = await c('runs').updateOne(
        { $and: [{ org_id: orgId }, { run_id: runId }, ...(overwrite ? [] : [{ canceled_at: null }])] },
        [{ $set: { canceled_at: '$$NOW', cancel_reason: literal(payloadTextOrNull(reason)), canceled_by: overwrite ? { $ifNull: ['$canceled_by', by] } : literal(by) } }],
        ses(q),
      );
      return r.matchedCount === 1;
    },
    endCanceled: (runId) => writeOutcomeInMongo(q, orgId, runId, { status: 'canceled', notAfterTerminal: true }, { ended_at: '$$NOW' }),
    finalEnding: (runId, sides) => finalEndingInMongo(q, keys, orgId, runId, sides),
    async tail(runId, from) { await endingTailInMongo(q, orgId, runId, 'canceled', from); },
    async settle(runId, from) {
      const to = await statusOf(runId);
      if (to === undefined) return;
      if (from === 'suspended' && to !== 'suspended') await relistIn(q, orgId, runId, false);
      await moveRunCountInMongo(q, orgId, runId, from, to);
      await recordRunChangeInMongo(q, orgId, runId);
    },
    delegatedChild: (id, at) => delegatedChildInMongo(q, orgId, id, at),
    async stamp(runId) {
      await c('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { cancel_cascade_at: null }] }, [{ $set: { cancel_cascade_at: '$$NOW' } }], ses(q));
    },
    async stillPicked(runId, repeat) {
      const x: Doc | null = await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, ...repeatClauses(repeat)] }, ses(q));
      if (!x) return false;
      return repeat.kind === 'pick' && repeat.pick === 'waiting' ? waitsInMongo(c, orgId, x, q.session) : true;
    },
    eraseSides: (runId, sides, root) => eraseSidesInMongo(q, keys, orgId, runId, sides, root),
    async executedKeys(runId) {
      const rows: Doc[] = await c('tool_calls').find({ $and: [{ org_id: orgId }, { run_id: runId }, { source_scope_kind: 'request' }, { ran_by_run_id: runId }, { $expr: { $eq: ['$ran_by_tool_call_id', '$tool_call_id'] } }] }, ses(q)).toArray();
      return rows.map((x) => ({ scopeKind: x.source_scope_kind, scopeId: x.source_scope_id, toolName: x.source_tool_name, keyHash: readMongoBytes(x.source_key_hash)! }));
    },
    async deleteOwnRows(run) {
      for (const [table, owner] of OWN_TABLES) {
        if (owner) await del(table, { org_id: orgId, owner_kind: 'run', owner_id: run.runId }, [orgId, 'run', run.runId]);
        // A named lease (`run_holds` kind `named`) is keyed by its name, not by a run: a run of the same id never takes it.
        else await del(table, table === 'run_holds' ? { org_id: orgId, run_id: run.runId, kind: { $ne: 'named' } } : { org_id: orgId, run_id: run.runId }, [orgId, run.runId]);
      }
      // A fire's row goes WITH ITS RUN (plan A8, BL8, BL13); a delete of an absent collection is a no-op on MongoDB.
      await del('trigger_fires', { $and: [{ org_id: orgId }, { run_id: run.runId }] }, [orgId, run.runId]);
    },
    async deleteRows(list) {
      let n = 0;
      const sortedKeys = [...list].sort((a, b) => cmp(a.scopeKind, b.scopeKind) || cmp(a.scopeId, b.scopeId) || cmp(a.toolName, b.toolName) || Buffer.compare(a.keyHash, b.keyHash));
      for (const k of sortedKeys) {
        n += await del('call_claims', { org_id: orgId, kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: mongoBytes(k.keyHash) },
          [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName, k.keyHash.toString('hex')]);
        await del('tool_call_late_reports', { org_id: orgId, claim_kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, claim_tool_name: k.toolName, claim_key_hash: mongoBytes(k.keyHash) },
          [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName]);
      }
      return n;
    },
    async deleteScope(scopeKind, scopeId) {
      const n = await del('call_claims', { org_id: orgId, scope_kind: scopeKind, scope_id: scopeId }, [orgId, scopeKind, scopeId]);
      await del('tool_call_late_reports', { org_id: orgId, scope_kind: scopeKind, scope_id: scopeId }, [orgId, scopeKind, scopeId]);
      return n;
    },
    async deleteRootRows(run) {
      if (run.requestRootId === run.runId) {
        await del('request_totals', { org_id: orgId, request_root_id: run.runId }, [orgId, run.runId]);
        await del('request_slots', { org_id: orgId, request_root_id: run.runId }, [orgId, run.runId]);
      }
      if (run.familyRootId === run.runId) await del('ext_records', { org_id: orgId, family_root_id: run.runId }, [orgId, run.runId]);
      await del('run_details', { org_id: orgId, run_id: run.runId }, [orgId, run.runId]);
      await del('run_changes', { org_id: orgId, run_id: run.runId }, [orgId, run.runId]);
    },
    async workOf(runId) {
      const x = await c('run_details').findOne({ org_id: orgId, run_id: runId }, ses(q));
      return { workKey: x?.work_key ?? null, workScopeKind: x?.work_scope_kind ?? null };
    },
    async deleteRun(runId, repeat) {
      const from = await statusOf(runId);
      if (from === undefined) return false;
      const x = (await c('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(q), projection: { started_by: 1, parent_run_id: 1 } })) as Doc;
      const lineage = { startedBy: x.started_by as string, parentRunId: (x.parent_run_id ?? null) as string | null };
      const r = await c('runs').deleteOne({ $and: [{ org_id: orgId }, { run_id: runId }, ...repeatClauses(repeat)] }, ses(q));
      if (r.deletedCount !== 1) return false;
      await moveRunCountInMongo(q, orgId, runId, from, undefined, lineage);
      return true;
    },
    async tombstone(w) { await writeTombstoneInMongo(q, keys, orgId, w); },
  };
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Z7's DELETION PART on MongoDB (sql.ts `eraseSidesIn`). */
async function eraseSidesInMongo(q: MongoTx, keys: KeyRing, orgId: string, runId: string, sides: SidesByCall, root: string | null): Promise<void> {
  for (const callId of Object.keys(sides).sort()) {
    for (const k of sides[callId] ?? []) {
      if ((k.scopeKind === 'request' && k.scopeId === root) || (k.scopeKind === 'run' && k.scopeId === runId)) continue;
      const row = await sideInMongo(q, keys, orgId, k, 'exclusive');
      if (!row || row.holderCallId !== callId || row.windowedCall !== false) continue;
      if (row.state === 'released') await deleteSideInMongo(q, keys, orgId, k, { holder_call_id: callId });
      else if (row.state !== 'erased') {
        await updateSideInMongo(q, keys, orgId, k, { state: 'erased', ...ERASED_BLANK, ...(k.scopeKind === 'org' ? {} : { subject_id: null }) }, { holder_call_id: callId });
      }
    }
  }
}

/** "a cancel written inside another transaction" (D:6149), in the caller's MongoDB transaction. */
export function cancelInsideInMongo(q: MongoTx, keys: KeyRing, orgId: string, runId: string, reason: unknown, by: CanceledBy, sides: SidesByCall = {}): Promise<boolean> {
  return insidePath(cancelTxOfMongo(q, keys, orgId), runId, reason, by, sides);
}

export function mongoCancel(engine: MongoEngine, keys: KeyRing): CancelImpl {
  const c = (s: string) => engine.coll(s);
  const impl: CancelImpl = {
    engine(orgId): CancelEngine {
      return {
        async read(runId) {
          const x = await c('runs').findOne({ org_id: orgId, run_id: runId });
          return x ? runOf(x as Doc) : undefined;
        },
        async children(runId, delegatedOpen) {
          const open: Doc[] = delegatedOpen ? [{ started_by: { $in: DELEGATED } }, { canceled_at: null }, { outcome: { $ne: 'completed' } }] : [];
          const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { parent_run_id: runId }, { run_id: { $ne: runId } }, ...open] }, { projection: { run_id: 1 }, sort: { run_id: 1 } }).toArray();
          return rows.map((x) => x.run_id as string);
        },
        async delegatedChildren(runId) {
          const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { parent_run_id: runId }, { run_id: { $ne: runId } }, { started_by: { $in: DELEGATED } }] }, { projection: { run_id: 1 }, sort: { run_id: 1 } }).toArray();
          return rows.map((x) => x.run_id as string);
        },
        async pick(kind, horizonMs, suspendedTtlMs, limit, nowMs) {
          const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, ...pickClauses(kind, horizonMs, nowMs)] }, { sort: { run_id: 1 }, limit }).toArray();
          const out: Candidate[] = [];
          for (const x of rows) {
            const suspended = deriveStatus(x.outcome ?? null, readMongoWhole(x.suspended_count)!, set(x.admitted_at)) === 'suspended';
            const open = await openInMongo(c, orgId, x);
            const past = suspendedTtlMs !== undefined && (await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: x.run_id }, before('last_activity_at', suspendedTtlMs, nowMs)] }, { projection: { _id: 1 } })) !== null;
            if (kind === 'waiting' && !(suspended || open)) continue;
            out.push({ runId: x.run_id, held: x.held_by_owner === true, ownerRecorded: x.owner_recorded === true, suspended, waits: suspended || open, pastSuspendedTtl: past, ended: set(x.ended_at) });
          }
          return out;
        },
        async orphans(horizonMs, nowMs) {
          let n = 0;
          let after = '';
          for (;;) {
            const page: Doc[] = await c('run_details').find({ $and: [{ org_id: orgId }, { run_id: { $gt: after } }] }, { projection: { run_id: 1 }, sort: { run_id: 1 }, limit: ORPHAN_BATCH }).toArray();
            if (!page.length) return n;
            const ids = page.map((x) => x.run_id as string);
            after = ids[ids.length - 1]!;
            n += await engine.transaction(async (q) => {
              let k = 0;
              for (const id of ids) {
                // Each delete repeats the NOT EXISTS (the run's document read in the transaction) and the age test.
                if (await q.coll('runs').findOne({ org_id: orgId, run_id: id }, { ...ses(q), projection: { _id: 1 } })) continue;
                q.locks.note('run_details', [orgId, id], 'exclusive');
                k += (await q.coll('run_details').deleteOne({ $and: [{ org_id: orgId }, { run_id: id }, before('created_at', horizonMs, nowMs)] }, ses(q))).deletedCount as number;
              }
              return k;
            }, { label: 'cancel.sweepOrphans' });
            if (ids.length < ORPHAN_BATCH) return n;
          }
        },
        async flagOf(runId) {
          const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { canceled_at: 1, cancel_reason: 1, canceled_by: 1 } });
          if (!x || !set(x.canceled_at)) return undefined;
          return { atMs: (x.canceled_at as Date).getTime(), reason: payloadOrAbsent(x.cancel_reason), by: x.canceled_by ?? null };
        },
        async settlesParent(runId) {
          // See sql.ts: the parent whose `suspended` delegating call this run's removal would settle (`delegatedChildInMongo`).
          const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { parent_run_id: 1, parent_call_id: 1, started_by: 1 } });
          if (!x || !DELEGATED.includes(x.started_by) || !x.parent_run_id || !x.parent_call_id) return undefined;
          const p: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: x.parent_run_id }, { projection: { ended_at: 1 } });
          if (p === null) return undefined;
          const call = await c('tool_calls').findOne({ org_id: orgId, run_id: x.parent_run_id, tool_call_id: x.parent_call_id, state: 'suspended' }, { projection: { _id: 1 } });
          return call ? { parentRunId: x.parent_run_id as string, callId: x.parent_call_id as string, parentEnded: set(p.ended_at) } : undefined;
        },
        async awaitsAnswer(runId) {
          const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId });
          return x ? awaitsAnswerInMongo(c, orgId, x) : false;
        },
        async openOutcomeCalls(runId) {
          const rows: Doc[] = await c('questions').find({ $and: [{ org_id: orgId }, { run_id: runId }, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }] }, { projection: { call_id: 1 } }).toArray();
          return rows.map((x) => (x.call_id as string | null) ?? '');
        },
        async clock() {
          // The server's clock, as the store's `$$NOW` writes it (mongo-storage.ts `now`).
          return ((await engine.db.admin().command({ hello: 1 })).localTime as Date).getTime();
        },
        async lastActivity(runId) {
          const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { last_activity_at: 1 } });
          return x && set(x.last_activity_at) ? (x.last_activity_at as Date).getTime() : undefined;
        },
        sweepTombstones: (h, ttl, nowMs) => impl.sweepTombstones(orgId, h, ttl, nowMs),
        tx: (label, fn) => engine.transaction((q) => fn(cancelTxOfMongo(q, keys, orgId)), { label }),
      };
    },
    async pending(orgs, limit) {
      const out: { orgId: string; runId: string }[] = [];
      for (const orgId of orgs) {
        const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { canceled_at: { $ne: null } }, { cancel_cascade_at: null }] }, { projection: { run_id: 1 }, sort: { run_id: 1 }, limit }).toArray();
        out.push(...rows.map((x) => ({ orgId, runId: x.run_id as string })));
      }
      return out;
    },
    async sweepTombstones(orgId, olderThanMs, ttlMs, nowMs) {
      const fences = await engine.transaction(async (q) => {
        q.locks.note('run_tombstones', [orgId], 'exclusive');
        const r = await q.coll('run_tombstones').updateMany({ $and: [{ org_id: orgId }, { kind: 'erased' }, before('at', olderThanMs, nowMs)] },
          [{ $set: { kind: 'swept', at: '$$NOW', expires_at: ttlMs === undefined ? null : { $add: ['$$NOW', ttlMs] } } }], ses(q));
        return r.modifiedCount as number;
      }, { label: 'cancel.sweepTombstones' });
      // THE TOMBSTONE SWEEP, global, by `expires_at`, in batches of 1,000: the run tombstones, then the batch
      // tombstones (THE BATCH TOMBSTONE SWEEP, plan A7, BL19; a row with `expires_at` NULL, a purge not finished, never).
      const sweep = async (table: string, digest: string): Promise<number> => {
        let swept = 0;
        for (;;) {
          const page: Doc[] = await c(table).find({ $and: [{ expires_at: { $ne: null } }, { $expr: { $lte: ['$expires_at', '$$NOW'] } }] }, { sort: { expires_at: 1 }, limit: 1000 }).toArray();
          if (!page.length) break;
          swept += await engine.transaction(async (q) => {
            let k = 0;
            for (const x of page) {
              q.locks.note(table, [x.org_id, readMongoBytes(x[digest])!.toString('hex')], 'exclusive');
              k += (await q.coll(table).deleteOne({ $and: [{ org_id: x.org_id }, { [digest]: x[digest] }, { expires_at: { $ne: null } }, { $expr: { $lte: ['$expires_at', '$$NOW'] } }] }, ses(q))).deletedCount as number;
            }
            return k;
          }, { label: 'cancel.sweepTombstones' });
          if (page.length < 1000) break;
        }
        return swept;
      };
      // THE TOMBSTONE HORIZON (`tombstoneTtlMs`): as sql.ts, the organization's `swept` tombstones older than it, in
      // batches of 1,000 through `(org_id, run_digest)`, the condition repeated in each delete.
      let aged = 0;
      if (ttlMs !== undefined) {
        let after: unknown;
        for (;;) {
          const page: Doc[] = await c('run_tombstones').find({ $and: [{ org_id: orgId }, ...(after !== undefined ? [{ run_digest: { $gt: after } }] : []), { kind: 'swept' }, beforeTtl(ttlMs, nowMs)] },
            { sort: { org_id: 1, run_digest: 1 }, limit: 1000, projection: { run_digest: 1 } }).toArray();
          if (!page.length) break;
          aged += await engine.transaction(async (q) => {
            let k = 0;
            for (const x of page) {
              q.locks.note('run_tombstones', [orgId, readMongoBytes(x.run_digest)!.toString('hex')], 'exclusive');
              k += (await q.coll('run_tombstones').deleteOne({ $and: [{ org_id: orgId }, { run_digest: x.run_digest }, { kind: 'swept' }, beforeTtl(ttlMs, nowMs)] }, ses(q))).deletedCount as number;
            }
            return k;
          }, { label: 'cancel.sweepTombstones' });
          if (page.length < 1000) break;
          after = page[page.length - 1]!.run_digest;
        }
      }
      const swept = aged + await sweep('run_tombstones', 'run_digest');
      const batchSwept = await sweep('batch_tombstones', 'batch_digest');
      return { tombstonesSwept: swept, fencesSwept: fences, ...(batchSwept > 0 ? { batchTombstonesSwept: batchSwept } : {}) };
    },
  };
  return impl;
}

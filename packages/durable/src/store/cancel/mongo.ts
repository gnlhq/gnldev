// The cancel domain's statements on MongoDB, for the one path (paths.ts), the same statements as sql.ts. A FOR UPDATE
// read writes the document's `fence` (`mongoLockedRead`); a shared read only reads. A filter ANDs every condition as
// its own clause (`$and`), so no condition replaces another. A time test is against the server's clock (`$$NOW`).
import type { KeyRing } from '../keys.js';
import { payloadOrAbsent, payloadTextOrNull } from '../values.js';
import { literal, mongoBytes, mongoLong, readMongoBytes, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoLockedRead } from '../sql-helpers.js';
import { carryWaitInMongo, moveRunCountInMongo, recordRunChangeInMongo } from '../admission/mongo.js';
import { deriveStatus, canceledRow, mongoStatusExpr, stillWaits } from '../admission/rules.js';
import type { StartedBy } from '../admission/types.js';
import { endingLevel1InMongo, leaveWorkflowPointInMongo, writeOutcomeInMongo } from '../steps/mongo.js';
import { endingTailInMongo, finalEndingInMongo } from '../endings/package-mongo.js';
import { delegatedChildInMongo } from '../endings/outcome-mongo.js';
import { relistIn } from '../tool-calls/mongo.js';
import { awaitsAnswerInMongo, doubtCallsInMongo, doubtStepFilter } from '../tool-calls/doubt.js';
import { deleteSideInMongo, sideInMongo, updateSideInMongo } from '../tool-calls/side-mongo.js';
import { fencedInMongo } from '../owners/mongo.js';
import type { SidesByCall } from '../endings/package-sql.js';
import { cancelInsideIn as insidePath, type CancelEngine, type CancelRun, type CancelTx, type Candidate, type PickKind, type Repeat } from './paths.js';
import type { CancelImpl } from './ops.js';
import type { CanceledBy } from './types.js';
import { ERASED_BLANK, LATER_TABLES, waitsTally } from './rules.js';
import { filterOf, pagesOf, treeTxOfMongo } from './tree-mongo.js';

type Doc = Record<string, any>;
const ses = (tx: MongoTx) => ({ session: tx.session });
const DELEGATED = ['sub_agent', 'workflow_tool', 'network_step'];
const ORPHAN_BATCH = 1000;
const set = (v: unknown) => v !== null && v !== undefined;
/** `field` before the horizon: the server's clock, or the caller's `now` (epoch milliseconds, today's `SweepOptions.now`), less `ms`. */
const before = (field: string, ms: number, nowMs?: number) => ({ $expr: { $lte: [`$${field}`, nowMs !== undefined ? new Date(nowMs - ms) : { $subtract: ['$$NOW', ms] }] } });

function runOf(x: Doc): CancelRun {
  const outcome = x.outcome ?? null;
  const suspended = readMongoWhole(x.suspended_count)!;
  return {
    runId: x.run_id, workflow: x.kind === 'workflow', canceled: set(x.canceled_at), cascadeDone: set(x.cancel_cascade_at), outcome, suspended, waitingChildren: readMongoWhole(x.waiting_children) ?? 0, status: deriveStatus(outcome, suspended, set(x.admitted_at)),
    startedBy: x.started_by as StartedBy, parentRunId: x.parent_run_id ?? null, requestRootId: x.request_root_id, familyRootId: x.family_root_id,
    held: x.held_by_owner === true, ownerRecorded: x.owner_recorded === true, admitted: set(x.admitted_at), endedAt: set(x.ended_at),
    epoch: readMongoWhole(x.attempt_epoch)!, hold: x.holder_hold_id ?? null, lastActivity: (x.last_activity_at as Date).getTime(),
  };
}

/** Never-ended and ended, for retention (sql.ts `NEVER_ENDED`, `HAS_ENDED`): a run that is `running` again has not ended. */
const NEVER_ENDED: Doc = { $or: [{ ended_at: null }, { outcome: 'running' }] };
const HAS_ENDED: Doc[] = [{ ended_at: { $ne: null } }, { outcome: { $ne: 'running' } }];
/** Started, and no ending recorded (sql.ts `openRun`); and such a run that waits on nothing and carries no cancel (sql.ts `noEndingCond`). */
const OPEN_RUN: Doc = { $and: [{ admitted_at: { $ne: null } }, { $or: [{ outcome: 'running' }, { $and: [{ outcome: null }, { ended_at: null }] }] }] };
const NO_ENDING: Doc = { $and: [{ canceled_at: null }, { suspended_count: 0 }, OPEN_RUN] };
/** A cancel whose cascade is still to end the run's delegated runs. */
const CASCADE_OWED: Doc = { $and: [{ canceled_at: { $ne: null } }, { cancel_cascade_at: null }] };
/** A run a caller holds now (sql.ts `HELD`): its lock or its lease, not expired on the server's clock. */
const heldFilter = (orgId: string, runId: string): Doc => ({ $and: [{ org_id: orgId }, { run_id: runId }, { kind: { $in: ['lock', 'lease'] } }, { $expr: { $gt: ['$expires_at', '$$NOW'] } }] });

/** A run due by its own ending or, never ended, its last activity (paths.ts `Due`). */
const ageClause = (h: number, n?: number): Doc => ({ $or: [{ $and: [...HAS_ENDED, before('ended_at', h, n)] }, { $and: [NEVER_ENDED, before('last_activity_at', h, n)] }] });

/** The pick's whole condition, each clause its own (THE DELETE CARRIES THE PICK'S WHOLE CONDITION). */
function repeatClauses(r: Repeat): Doc[] {
  if (r.kind === 'purge' || r.kind === 'owner') return [];
  const base: Doc[] = [{ held_by_owner: false }, { owner_recorded: true }];
  if (r.kind === 'descendant') return [...base, ...(r.due ? [ageClause(r.due.horizonMs, r.due.nowMs)] : [])];
  const n = r.nowMs;
  if (r.pick === 'ended') return [...base, ...HAS_ENDED, before('ended_at', r.horizonMs, n)];
  if (r.pick === 'live') return [...base, NEVER_ENDED, { admitted_at: { $ne: null } }, before('last_activity_at', r.horizonMs, n)];
  // The waiting pick's last clause (suspended, or an open outcome question) is `waitsInMongo`'s, read in the same session.
  if (r.pick === 'waiting') return [...base, { admitted_at: { $ne: null } }, before('last_activity_at', r.horizonMs, n)];
  return [...base, { admitted_at: null }, before('last_activity_at', r.horizonMs, n), before('created_at', r.horizonMs, n)];
}
const pickClauses = (kind: PickKind, h: number, n?: number): Doc[] =>
  (kind === 'ended' ? [...HAS_ENDED, before('ended_at', h, n)]
    : kind === 'live' || kind === 'unended' ? [NEVER_ENDED, { admitted_at: { $ne: null } }, before('last_activity_at', h, n), ...(kind === 'unended' ? [NO_ENDING] : [])]
      : kind === 'waiting' ? [{ admitted_at: { $ne: null } }, before('last_activity_at', h, n)]
        : [{ admitted_at: null }, before('created_at', h, n), before('last_activity_at', h, n)]);

/** A run that waits on a person, or over one that does (sql.ts `waitsCond`), by its counters; or an outcome question open. */
export async function waitsInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown, ended = false): Promise<boolean> {
  if (stillWaits(x.outcome, readMongoWhole(x.suspended_count)!)) return true;
  return openInMongo(coll, orgId, x, session, ended);
}

/** An outcome question open on the run (sql.ts `openCond`): a `questions` row of kind `outcome`, or a call or a workflow's step that awaits an answer (R21). */
async function openInMongo(coll: (s: string) => any, orgId: string, x: Doc, session?: unknown, ended = true): Promise<boolean> {
  if ((await coll('questions').findOne({ $and: [{ org_id: orgId }, { run_id: x.run_id }, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }] }, { projection: { _id: 1 }, ...(session ? { session } : {}) })) !== null) return true;
  return awaitsAnswerInMongo(coll, orgId, x, session, ended);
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
    ...treeTxOfMongo(q, keys, orgId, runOf),
    async endOthersJobs(runIds, subjectId) {
      if (!runIds.length) return 0;
      const rows: Doc[] = await c('jobs').find({ $and: [{ org_id: orgId }, { run_id: { $in: [...runIds] } }, { status: { $in: ['waiting', 'pending', 'running'] } }] }, { ...ses(q), sort: { owner_key: 1, job_id: 1 } }).toArray();
      let n = 0;
      for (const x of rows) {
        if (subjectId !== null && x.owner_key === subjectId) continue;
        q.locks.note('jobs', [orgId, x.owner_key, x.job_id], 'exclusive');
        const u = await c('jobs').updateOne({ $and: [{ org_id: orgId }, { owner_key: x.owner_key }, { job_id: x.job_id }, { status: x.status }] },
          [{ $set: { status: 'cancelled', finished_at: '$$NOW', last_error: literal('run_erased'), backoff_until: null, fence: { $add: [{ $ifNull: ['$fence', mongoLong('fence', 0)] }, 1] } } }], ses(q));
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
    async childrenOf(ids, delegatedOnly) {
      // The transaction's snapshot: a child admitted after it wrote its parent's fence, which this transaction's own fence
      // on that parent meets as a write conflict, and the whole runs again.
      const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { parent_run_id: { $in: [...ids] } }, ...(delegatedOnly ? [{ started_by: { $in: DELEGATED } }] : [])] }, { projection: { run_id: 1 }, ...ses(q) }).toArray();
      return rows.map((x) => x.run_id as string);
    },
    dropLock: (runId) => endingLevel1InMongo(q, orgId, runId),
    async held(runId) {
      for (const kind of ['lease', 'lock']) await mongoLockedRead(q, { table: 'run_holds', key: { org_id: orgId, run_id: runId, kind, holder_slot: '' }, mode: 'exclusive' });
      return (await c('run_holds').findOne(heldFilter(orgId, runId), ses(q))) !== null;
    },
    async flag(runId, reason, by, overwrite) {
      const r = await c('runs').updateOne(
        { $and: [{ org_id: orgId }, { run_id: runId }, ...(overwrite ? [] : [{ canceled_at: null }])] },
        [{ $set: { canceled_at: '$$NOW', cancel_reason: literal(payloadTextOrNull(reason)), canceled_by: overwrite ? { $ifNull: ['$canceled_by', by] } : literal(by) } }],
        ses(q),
      );
      return r.matchedCount === 1;
    },
    endCanceled: (runId) => writeOutcomeInMongo(q, orgId, runId, { status: 'canceled', notAfterTerminal: true }, { ended_at: '$$NOW' }),
    async endFailedCanceled(runId) {
      return (await c('runs').updateOne({ org_id: orgId, run_id: runId, outcome: 'failed' }, [{ $set: { outcome: 'canceled', outcome_at: '$$NOW', ended_at: '$$NOW', last_activity_at: '$$NOW' } }, { $set: { status: mongoStatusExpr } }], ses(q))).matchedCount === 1;
    },
    async endWorkflow(runId, to) {
      const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(q), projection: { wf_status: 1, suspend_seq: 1 } });
      if (!x || x.wf_status === 'canceled' || x.wf_status === 'completed' || x.wf_status === to) return;
      await leaveWorkflowPointInMongo(q, orgId, runId, { wfStatus: x.wf_status ?? null, suspendSeq: readMongoWhole(x.suspend_seq) ?? 0 }, 'canceled');
      await c('runs').updateOne({ org_id: orgId, run_id: runId }, [{ $set: { wf_status: literal(to) } }], ses(q));
    },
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
      const read = (r: Repeat, ...more: Doc[]): Promise<Doc | null> => c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, ...repeatClauses(r), ...more] }, ses(q));
      const x = await read(repeat);
      if (!x && repeat.kind === 'descendant' && repeat.due?.waitingMs !== undefined) {
        // Not due by its own ending or activity: due all the same as a run that waits on a person past its TTL.
        const { due, ...rest } = repeat;
        const w = await read(rest, { admitted_at: { $ne: null } }, before('last_activity_at', due.waitingMs!, due.nowMs));
        return w !== null && waitsInMongo(c, orgId, w, q.session);
      }
      if (!x) return false;
      return repeat.kind === 'pick' && repeat.pick === 'waiting' ? waitsInMongo(c, orgId, x, q.session) : true;
    },
    async allPicked(ids, repeat) {
      for (const some of pagesOf(ids)) {
        const mine: Doc = { $and: [{ org_id: orgId }, { run_id: { $in: some } }] };
        const picked = new Set(((await c('runs').find({ $and: [mine, ...repeatClauses(repeat)] }, { projection: { run_id: 1 }, ...ses(q) }).toArray()) as Doc[]).map((x) => x.run_id as string));
        // Not due by its own ending or activity: due all the same as a run that waits (`stillPicked`). They are few: the walk judged them due.
        for (const x of (await c('runs').find({ $and: [mine, { run_id: { $nin: [...picked] } }] }, { projection: { run_id: 1 }, ...ses(q) }).toArray()) as Doc[]) if (!(await this.stillPicked(x.run_id, repeat))) return false;
      }
      return true;
    },
    leaveParent: (run) => carryWaitInMongo(q, orgId, run.runId, run.status === 'suspended', false, { startedBy: run.startedBy, parentRunId: run.parentRunId }),
    eraseSides: (runId, sides, root) => eraseSidesInMongo(q, keys, orgId, runId, sides, root),
  };
}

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
      /** Of these `runs` documents, those that may have an outcome question open (`openInMongo` decides): the others have no row it reads. */
      const mayBeOpen = async (rows: readonly Doc[]): Promise<Set<string>> => {
        if (!rows.length) return new Set();
        const of: Doc = { $and: [{ org_id: orgId }, { run_id: { $in: rows.map((x) => x.run_id) } }] };
        const asked: string[] = await c('questions').distinct('run_id', { $and: [of, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }] });
        const called: string[] = await c('tool_calls').distinct('run_id', { $and: [of, { $or: [{ state: { $in: ['running', 'failed'] } }, { window_pointed: true }] }] });
        const steps: string[] = await c('steps').distinct('owner_id', doubtStepFilter(orgId, rows.filter((x) => x.kind === 'workflow').map((x) => x.run_id as string)));
        return new Set([...asked, ...called, ...steps]);
      };
      /** Of `ids`, those no `runs` document has. */
      const withoutRun = async (coll: (s: string) => any, ids: readonly string[], session?: unknown): Promise<string[]> => {
        if (!ids.length) return [];
        const there = new Set(((await coll('runs').find({ $and: [{ org_id: orgId }, { run_id: { $in: [...ids] } }] }, { projection: { run_id: 1 }, ...(session ? { session } : {}) }).toArray()) as Doc[]).map((x) => x.run_id as string));
        return ids.filter((id) => !there.has(id));
      };
      /** The pick's documents in `run_id` order, a page at a time: a delegated run whose parent's document is there is left out (sql.ts `tops`). */
      async function* picked(kind: PickKind, horizonMs: number, ttlMs: number | undefined, nowMs: number | undefined, ends: boolean, limit: number, from: string, keepsUnfinished: boolean): AsyncGenerator<Doc> {
        // What sql.ts `kept` leaves out: a run with no ending of its own (`live`), and an ended one over a delegated run with none.
        const own: Doc[] = keepsUnfinished && kind === 'live' ? [{ $nor: [NO_ENDING] }] : [];
        const under = (x: Doc): boolean => DELEGATED.includes(x.started_by) && x.parent_run_id != null && x.parent_run_id !== x.run_id
          && !(ends && (kind === 'live' || (kind === 'waiting' && (x.ended_at == null || x.outcome === 'running'))));
        for (let after = from; ;) {
          const page: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { run_id: { $gt: after } }, ...pickClauses(kind, horizonMs, nowMs), ...own] }, { sort: { run_id: 1 }, limit }).toArray();
          const parents = [...new Set(page.filter(under).map((x) => x.parent_run_id as string))];
          const rows: Doc[] = parents.length ? await c('runs').find({ $and: [{ org_id: orgId }, { run_id: { $in: parents } }, ...(kind === 'unended' ? [{ $or: [CASCADE_OWED, OPEN_RUN] }] : [])] }, { projection: { run_id: 1 } }).toArray() : [];
          const there = new Set(rows.map((x) => x.run_id as string));
          const over = new Set<string>();
          if (keepsUnfinished && kind === 'ended' && page.length) {
            const kids: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { parent_run_id: { $in: page.map((x) => x.run_id) } }, { started_by: { $in: DELEGATED } }, NO_ENDING,
              ...(ttlMs === undefined ? [] : [{ $nor: [before('last_activity_at', ttlMs, nowMs)] }])] }, { projection: { run_id: 1, parent_run_id: 1 } }).toArray();
            for (const k of kids) if (k.run_id !== k.parent_run_id) over.add(k.parent_run_id as string);
          }
          // Asked for the page at once, so that a store of runs with no ending is not read run by run for the few in doubt.
          if (kind === 'unended') { const maybe = await mayBeOpen(page); for (const x of page) x.may_be_open = maybe.has(x.run_id); }
          for (const x of page) if (!(under(x) && there.has(x.parent_run_id)) && !(over.has(x.run_id) && !(set(x.canceled_at) && !set(x.cancel_cascade_at)))) yield x;
          if (page.length < limit) return;
          after = page[page.length - 1]!.run_id;
        }
      }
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
        async readMany(runIds) {
          const out = new Map<string, CancelRun>();
          for (const some of pagesOf(runIds)) for (const x of (await c('runs').find({ $and: [{ org_id: orgId }, { run_id: { $in: some } }] }).toArray()) as Doc[]) out.set(x.run_id, runOf(x));
          return out;
        },
        async childrenMany(runIds, delegatedOnly) {
          const out: Array<{ runId: string; parentRunId: string }> = [];
          for (const some of pagesOf(runIds)) {
            const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { parent_run_id: { $in: some } }, ...(delegatedOnly ? [{ started_by: { $in: DELEGATED } }] : [])] }, { projection: { run_id: 1, parent_run_id: 1 }, sort: { run_id: 1 } }).toArray();
            for (const x of rows) if (x.run_id !== x.parent_run_id) out.push({ runId: x.run_id, parentRunId: x.parent_run_id });
          }
          return out;
        },
        async pick(kind, horizonMs, suspendedTtlMs, limit, nowMs, ends, from, keepsUnfinished, doubt) {
          const out: Candidate[] = [];
          for await (const x of picked(kind, horizonMs, suspendedTtlMs, nowMs, ends, limit, from, keepsUnfinished)) {
            if (out.length === limit) break;
            const suspended = stillWaits(x.outcome, readMongoWhole(x.suspended_count)!);
            const open = doubt !== undefined && !(x as Doc).may_be_open ? false : await openInMongo(c, orgId, x, undefined, kind !== 'waiting');
            const past = suspendedTtlMs !== undefined && (await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: x.run_id }, before('last_activity_at', suspendedTtlMs, nowMs)] }, { projection: { _id: 1 } })) !== null;
            if (kind === 'waiting' && !(suspended || open)) continue;
            if (doubt !== undefined && (open && !past) !== (doubt === 'only')) continue;
            out.push({ runId: x.run_id, held: x.held_by_owner === true, ownerRecorded: x.owner_recorded === true, suspended, waits: suspended || open, inDoubt: open, pastSuspendedTtl: past, ended: set(x.ended_at) && x.outcome !== 'running' });
          }
          return out;
        },
        async waitingChildren(runIds) {
          const kids: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { parent_run_id: { $in: [...runIds] } }, { started_by: { $in: DELEGATED } }, { canceled_at: null }] }, { sort: { run_id: 1 } }).toArray();
          const rows = kids.filter((x) => x.run_id !== x.parent_run_id);
          const maybe = await mayBeOpen(rows);
          const out: Array<{ runId: string; parentRunId: string; inDoubt: boolean }> = [];
          for (const x of rows) {
            const inDoubt = maybe.has(x.run_id) && (await openInMongo(c, orgId, x));
            if (inDoubt || stillWaits(x.outcome, readMongoWhole(x.suspended_count)!)) out.push({ runId: x.run_id, parentRunId: x.parent_run_id, inDoubt });
          }
          return out;
        },
        async waitsFor(runIds) {
          const told = waitsTally();
          const of: Doc = { $and: [{ org_id: orgId }, { run_id: { $in: [...runIds] } }] };
          for (const x of (await c('questions').find({ $and: [of, { status: { $in: ['pending', 'answered'] } }] }, { projection: { run_id: 1, kind: 1, status: 1 } }).toArray()) as Doc[]) told.question(x.run_id, x.kind, x.status);
          const rows: Doc[] = await c('runs').find(of).toArray();
          const maybe = await mayBeOpen(rows);
          for (const x of rows) if (maybe.has(x.run_id) && (await awaitsAnswerInMongo(c, orgId, x, undefined, true))) told.call(x.run_id);
          for (const x of (await c('run_waits').find({ $and: [of, { state: 'waiting' }] }, { projection: { run_id: 1, wait_kind: 1 } }).toArray()) as Doc[]) told.wait(x.run_id, x.wait_kind ?? null);
          return told.all;
        },
        async orphans(horizonMs, nowMs, after) {
          const page: Doc[] = await c('run_details').aggregate([{ $match: { $and: [{ org_id: orgId }, { run_id: { $gt: after } }] } }, { $sort: { run_id: 1 } }, { $limit: ORPHAN_BATCH }, { $project: { run_id: 1, past: before('created_at', horizonMs, nowMs).$expr } }]).toArray();
          const past = new Map(page.map((x) => [x.run_id as string, x.past === true]));
          // The orphans alone (sql.ts): a page with none opens no transaction and writes nothing.
          const rows = (await withoutRun(c, [...past.keys()])).map((runId) => ({ runId, past: past.get(runId)! }));
          return { rows, ...(page.length === ORPHAN_BATCH ? { next: page[page.length - 1]!.run_id as string } : {}) };
        },
        dropOrphans: (runIds, horizonMs, nowMs) => engine.transaction(async (q) => {
          // Asked again in the transaction. An admission that comes between writes the same document: a conflict, and the whole runs again.
          const gone = await withoutRun((s) => q.coll(s), runIds, q.session);
          for (const id of gone) q.locks.note('run_details', [orgId, id], 'exclusive');
          return (await q.coll('run_details').deleteMany({ $and: [{ org_id: orgId }, { run_id: { $in: gone } }, before('created_at', horizonMs, nowMs)] }, ses(q))).deletedCount as number;
        }, { label: 'cancel.sweepOrphans' }),
        fenced: (ids) => fencedInMongo(c, keys, orgId, ids),
        async deleteLeft(ids) {
          // Outside a transaction, which would end at 60 seconds however little of it were left: nobody reads or writes these.
          for (const x of LATER_TABLES) for (const some of pagesOf(ids)) await c(x.table).deleteMany(filterOf(orgId, x, some), { writeConcern: { w: 'majority' } });
        },
        async weigh(runIds, cap) {
          let n = 0;
          for (const some of pagesOf(runIds)) {
            for (const [table, of] of [['steps', 'owner_id'], ['run_events', 'run_id'], ['tool_calls', 'run_id']] as const) {
              if (n > cap) return n;
              n += await c(table).countDocuments(filterOf(orgId, { table, of }, some), { limit: cap + 1 });
            }
          }
          return n;
        },
        async flagOf(runId) {
          const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { canceled_at: 1, cancel_reason: 1, canceled_by: 1, outcome: 1, outcome_at: 1 } });
          if (!x || !canceledRow(x.canceled_at, x.outcome)) return undefined;
          return { atMs: ((x.canceled_at ?? x.outcome_at) as Date | null)?.getTime() ?? 0, reason: payloadOrAbsent(x.cancel_reason), by: x.canceled_by ?? null };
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
        async doubtCalls(runId, ended) {
          const x: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId });
          return x ? doubtCallsInMongo(c, orgId, x, undefined, false, ended) : [];
        },
        async openOutcomeCalls(runId) {
          const rows: Doc[] = await c('questions').find({ $and: [{ org_id: orgId }, { run_id: runId }, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }] }, { projection: { call_id: 1 } }).toArray();
          return rows.map((x) => (x.call_id as string | null) ?? '');
        },
        async clock() {
          // The server's clock, as the store's `$$NOW` writes it (mongo-storage.ts `now`).
          return ((await engine.db.admin().command({ hello: 1 })).localTime as Date).getTime();
        },
        async executingOf(runIds, horizonMs, nowMs) {
          const out = new Set<string>();
          for (const some of pagesOf(runIds)) {
            const of: Doc = { $and: [{ org_id: orgId }, { run_id: { $in: some } }] };
            for (const x of (await c('runs').find({ $and: [of, { outcome: 'running' }, { $nor: [before('last_activity_at', horizonMs, nowMs)] }] }, { projection: { run_id: 1 } }).toArray()) as Doc[]) out.add(x.run_id);
            for (const x of (await c('run_holds').find({ $and: [of, { kind: { $in: ['lock', 'lease'] } }, { $expr: { $gt: ['$expires_at', '$$NOW'] } }] }, { projection: { run_id: 1 } }).toArray()) as Doc[]) out.add(x.run_id);
          }
          return out;
        },
        async holdersOf(runIds) {
          const host = new Map<string, string[]>();
          const executor = new Map<string, string>();
          const call = new Map<string, { processId?: string; holdId: string }>();
          for (const some of pagesOf(runIds)) {
            const of: Doc = { $and: [{ org_id: orgId }, { run_id: { $in: some } }] };
            for (const x of (await c('run_holds').find({ $and: [of, { kind: 'host' }] }, { projection: { run_id: 1, process_id: 1 } }).toArray()) as Doc[]) host.set(x.run_id, [...(host.get(x.run_id) ?? []), x.process_id]);
            for (const x of (await c('runs').find({ $and: [of, { $or: [{ $and: [{ exec_status: 'running' }, { holder_process_id: { $ne: null } }] }, { $and: [{ exec_status: null }, { holder_hold_id: { $ne: null } }] }] }] }, { projection: { run_id: 1, exec_status: 1, holder_process_id: 1, holder_hold_id: 1 } }).toArray()) as Doc[]) {
              if (x.exec_status == null) call.set(x.run_id, { ...(x.holder_process_id != null ? { processId: x.holder_process_id } : {}), holdId: x.holder_hold_id });
              else executor.set(x.run_id, x.holder_process_id);
            }
          }
          return runIds.map((runId) => ({ runId, host: host.get(runId) ?? [], ...(executor.has(runId) ? { executor: executor.get(runId)! } : {}), ...(call.has(runId) ? { call: call.get(runId)! } : {}) }));
        },
        async effectsOf(runIds) {
          const calls = new Map<string, Set<string>>();
          const put = (id: string, call: string) => { const has = calls.get(id); if (has) has.add(call); else calls.set(id, new Set([call])); };
          for (const some of pagesOf(runIds)) {
            const of: Doc = { $and: [{ org_id: orgId }, { run_id: { $in: some } }] };
            for (const x of (await c('questions').find({ $and: [of, { kind: 'outcome' }, { status: { $in: ['pending', 'answered'] } }] }, { projection: { run_id: 1, call_id: 1 } }).toArray()) as Doc[]) put(x.run_id, x.call_id ?? '');
            const rows: Doc[] = await c('runs').find(of).toArray();
            const maybe = await mayBeOpen(rows);
            for (const x of rows) if (maybe.has(x.run_id)) for (const call of await doubtCallsInMongo(c, orgId, x, undefined, false, true)) put(x.run_id, call);
          }
          return new Map([...calls].map(([id, of]) => [id, of.size]));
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
      // THE TOMBSTONE HORIZON (`tombstoneTtlMs`): as sql.ts, the organization's `swept` tombstones at least that old, in
      // batches of 1,000 through `(org_id, run_digest)`, the condition repeated in each delete.
      let aged = 0;
      if (ttlMs !== undefined) {
        let after: unknown;
        for (;;) {
          const page: Doc[] = await c('run_tombstones').find({ $and: [{ org_id: orgId }, ...(after !== undefined ? [{ run_digest: { $gt: after } }] : []), { kind: 'swept' }, before('at', ttlMs, nowMs)] },
            { sort: { org_id: 1, run_digest: 1 }, limit: 1000, projection: { run_digest: 1 } }).toArray();
          if (!page.length) break;
          aged += await engine.transaction(async (q) => {
            let k = 0;
            for (const x of page) {
              q.locks.note('run_tombstones', [orgId, readMongoBytes(x.run_digest)!.toString('hex')], 'exclusive');
              k += (await q.coll('run_tombstones').deleteOne({ $and: [{ org_id: orgId }, { run_digest: x.run_digest }, { kind: 'swept' }, before('at', ttlMs, nowMs)] }, ses(q))).deletedCount as number;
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

// The workflow domain's statements on MongoDB, for the one path (paths.ts), the same statements as sql.ts. A FOR UPDATE
// read writes the document's `fence` (`mongoLockedRead`); a shared read only reads. A filter ANDs every condition as its
// own clause (`$and`), so no condition replaces another. A time test is against the server's clock (`$$NOW`).
import type { KeyRing } from '../keys.js';
import { literal, mongoLong, mongoTime, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFirstWins, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { STORE_NOW, displayMillis, type ExactTime } from '../time.js';
import { payloadOf, payloadOrAbsent, payloadText } from '../values.js';
import { recordRunChangeInMongo } from '../admission/mongo.js';
import { cancelTxOfMongo } from '../cancel/mongo.js';
import { mongoLineage } from '../lineage/mongo.js';
import { callOverMongo, leaveCallInMongo, moveWorkflowSuspensionInMongo, stepRunIn, writeOutcomeInMongo } from '../steps/mongo.js';
import { endingTailInMongo } from '../endings/package-mongo.js';
import type { SourceStep, WfRun, WorkflowEngine, WorkflowTx } from './paths.js';
import { againKey } from './paths.js';
import { failureOf, type OutcomeErrorRecord } from './rules.js';
import type { WorkflowImpl } from './ops.js';
import type { WorkflowRunListItem, WorkflowRunStatus, WorkflowStepOutputRow, WorkflowStepRow } from './types.js';

type Doc = Record<string, any>;
const ses = (tx: MongoTx) => ({ session: tx.session });
const lng = (n: number) => mongoLong('value', n);
const setOf = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, mongoValue(v)]));
const has = (v: unknown): boolean => v !== null && v !== undefined;

function runOf(r: Doc): WfRun {
  return { kind: r.kind ?? null, forkedFrom: r.forked_from_run_id ?? null, wfStatus: r.wf_status ?? null, wfStepId: r.wf_step_id ?? null, suspendSeq: readMongoWhole(r.suspend_seq) ?? 0, canceled: has(r.canceled_at), cancelReason: payloadOrAbsent(r.cancel_reason), admitted: has(r.admitted_at), outcome: r.outcome ?? null, call: has(r.exec_status) ? undefined : r.holder_hold_id ?? null };
}
function stepOf(x: Doc): WorkflowStepRow {
  const started = readMongoTime(x.claim_started_at)!;
  return {
    state: x.state, claimStartedAt: started, attempts: readMongoWhole(x.attempts)!, ageMs: (x.now_at as Date).getTime() - displayMillis(started),
    ...(has(x.payload) ? { output: { value: payloadOf(x.payload) } } : {}), ...(has(x.fallback_step_key) ? { fallbackStepKey: x.fallback_step_key } : {}), ...(has(x.claim_ttl_ms) ? { claimTtlMs: readMongoWhole(x.claim_ttl_ms)! } : {}),
  };
}
/** The unresolved state's guard (§8 "resolve a workflow step by hand"), each condition its own clause: by the claim's own life, `ttlMs` for a row that keeps none. */
const guardOf = (ttlMs: number): Doc[] => [{ payload: null }, { $or: [{ state: 'failed' }, { $and: [{ state: 'running' }, { $expr: { $lte: ['$claim_started_at', { $subtract: ['$$NOW', { $ifNull: ['$claim_ttl_ms', ttlMs] }] }] } }] }] }];

function statusOf(r: Doc, waits: readonly Doc[]): WorkflowRunStatus {
  const wait = waits[0] ?? null;
  const status = r.wf_status as WorkflowRunStatus['status'];
  // The reasons and payloads are opaque payloads: the payload codec's text (PL132).
  const reason = status === 'suspended' ? payloadOrAbsent(wait?.reason) : status === 'canceled' ? payloadOrAbsent(r.cancel_reason) : undefined;
  return {
    runId: r.run_id, status, ...(has(r.wf_step_id) ? { stepId: r.wf_step_id } : {}), ...((status === 'suspended' || status === 'canceled') && wait ? { waitId: wait.wait_key } : {}),
    ...(reason !== undefined && reason !== null ? { reason } : {}), ...(status === 'failed' ? failureOf(payloadOrAbsent(r.outcome_error) as OutcomeErrorRecord | undefined) : {}), ...(has(r.entity_name) ? { workflowName: r.entity_name } : {}),
    ...(status === 'suspended' && waits.length > 1 ? { waits: waits.map((w) => { const why = payloadOrAbsent(w.reason); return { waitId: w.wait_key, ...(has(w.step_id) ? { stepId: w.step_id } : {}), ...(why !== undefined && why !== null ? { reason: why } : {}) }; }) } : {}),
    ...(status === 'forked' ? { forkedFrom: { runId: r.forked_from_run_id, ...(r.forked_from_step_id != null ? { fromStepId: r.forked_from_step_id } : {}) } } : {}),
    updatedAt: (r.last_activity_at as Date).getTime(), suspendSeq: readMongoWhole(r.suspend_seq) ?? 0,
  };
}

export function mongoWorkflow(engine: MongoEngine, keys: KeyRing): WorkflowImpl {
  const lineage = mongoLineage(engine, keys);
  const c = (s: string) => engine.coll(s);

  const txOf = (q: MongoTx, orgId: string): WorkflowTx => {
    const k = (runId: string, key: string) => ({ org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: key });
    const where = (runId: string, key: string, more: Doc[] = []) => ({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { step_key: key }, ...more] });
    const update = async (table: string, filter: Doc, set: Doc, lock: unknown[]) => {
      q.locks.note(table, lock, 'exclusive');
      return (await q.coll(table).updateOne(filter, [{ $set: set }], ses(q))).matchedCount === 1;
    };
    /** The step's claim, still the one started at that time. */
    const heldAt = (mine: ExactTime): Doc[] => [{ state: 'running' }, { claim_started_at: mongoTime(mine) }, { payload: null }];
    const stepLock = (runId: string, key: string) => [orgId, 'run', runId, key];
    const withNow = async (filter: Doc): Promise<Doc | null> => (await q.coll('steps').aggregate([{ $match: filter }, { $addFields: { now_at: '$$NOW' } }], ses(q)).toArray())[0] ?? null;
    return {
      async run(runId, mode) {
        const r = (await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode })) as Doc | null;
        return r ? runOf(r) : undefined;
      },
      takeCall: (runId, x) => update('runs', { $and: [
        { org_id: orgId }, { run_id: runId }, { kind: 'workflow' }, { exec_status: null }, { outcome: { $nin: ['completed', 'canceled'] } }, { holder_hold_id: x.over === undefined ? null : { $in: [null, x.over] } },
      ] }, { holder_process_id: literal(x.processId ?? null), holder_hold_id: literal(x.holdId) }, [orgId, runId]),
      async callOn(runId) {
        const x = (await q.coll('runs').aggregate([{ $match: { $and: [{ org_id: orgId }, { run_id: runId }, { kind: 'workflow' }] } }, { $project: { exec_status: 1, holder_process_id: 1, holder_hold_id: 1 } }], ses(q)).toArray())[0] as Doc | undefined;
        if (!x) return { outcome: 'no-run' };
        if (!has(x.holder_hold_id) || has(x.exec_status)) return { outcome: 'ended' };
        return { outcome: 'held', holder: { ...(has(x.holder_process_id) ? { processId: x.holder_process_id } : {}), holdId: x.holder_hold_id } };
      },
      leaveCall: (runId, holdId) => leaveCallInMongo(q, orgId, runId, holdId),
      async step(runId, key) {
        if (!(await mongoLockedRead(q, { table: 'steps', key: k(runId, key), mode: 'exclusive' }))) return undefined;
        const x = await withNow(k(runId, key));
        return x ? stepOf(x) : undefined;
      },
      insertStep: (runId, key, v) => mongoFirstWins(q, { table: 'steps', key: k(runId, key), values: {
        kind: 'workflow', state: v.state, claim_started_at: STORE_NOW, created_at: STORE_NOW, attempts: lng(v.attempts), payload: v.payload === undefined ? null : payloadText(v.payload), ...(v.claimTtlMs !== undefined ? { claim_ttl_ms: lng(v.claimTtlMs) } : {}), partial: false, estimate_charged: false,
      } }),
      setOutput: (runId, key, payload, ttl) => update('steps', where(runId, key, ttl === undefined ? [{ payload: null }] : guardOf(ttl)), { payload: literal(payloadText(payload)), state: literal('succeeded') }, stepLock(runId, key)),
      async touch(runId) { await update('runs', { $and: [{ org_id: orgId }, { run_id: runId }] }, { last_activity_at: '$$NOW' }, [orgId, runId]); },
      adopt: (runId, key, seen, ttl) => update('steps', where(runId, key, [{ state: seen.state }, { claim_started_at: mongoTime(seen.claimStartedAt) }, { payload: null }]),
        { state: literal('running'), claim_started_at: '$$NOW', ...(ttl === undefined ? {} : { claim_ttl_ms: literal(lng(ttl)) }) }, stepLock(runId, key)),
      async renew(runId, key, mine) {
        if (!(await update('steps', where(runId, key, [{ state: 'running' }, { claim_started_at: mongoTime(mine) }]), { claim_started_at: '$$NOW' }, stepLock(runId, key)))) return undefined;
        const x: Doc | null = await q.coll('steps').findOne(k(runId, key), { ...ses(q), projection: { claim_started_at: 1 } });
        return readMongoTime(x!.claim_started_at)!;
      },
      stamp: (runId, key, stamp, mine) => update('steps', where(runId, key, [{ state: 'running' }, { claim_started_at: mongoTime(mine) }]), { state: literal(stamp) }, stepLock(runId, key)),
      async addAttempt(runId, key, mine) {
        const count = async () => { const x: Doc | null = await q.coll('steps').findOne(k(runId, key), ses(q)); return readMongoWhole(x!.attempts)!; };
        // A claimed step has its row: added over the caller's own claim, or not at all.
        if (mine !== undefined) return (await update('steps', where(runId, key, heldAt(mine)), { attempts: { $add: ['$attempts', 1] } }, stepLock(runId, key))) ? count() : undefined;
        const won = await mongoFirstWins(q, { table: 'steps', key: k(runId, key), values: {
          kind: 'workflow', state: 'released', claim_started_at: STORE_NOW, created_at: STORE_NOW, attempts: lng(1), payload: null, partial: false, estimate_charged: false,
        } });
        if (won === 'existed') await update('steps', where(runId, key), { attempts: { $add: ['$attempts', 1] } }, stepLock(runId, key));
        return count();
      },
      setFallback: (runId, key, fb, mine) => update('steps', where(runId, key, mine === undefined ? [] : heldAt(mine)), { fallback_step_key: literal(fb) }, stepLock(runId, key)),
      releaseUnresolved: (runId, key, ttl) => update('steps', where(runId, key, guardOf(ttl)), { state: literal('released'), attempts: literal(lng(0)) }, stepLock(runId, key)),
      async putResume(runId, waitKey, payload) {
        q.locks.note('run_waits', [orgId, runId, waitKey], 'exclusive');
        const key = { org_id: orgId, run_id: runId, wait_key: waitKey };
        // LAST WRITE WINS on the payload; a wait the run has not reached is kept `ahead` (PL52d).
        await q.coll('run_waits').updateOne(key, [{ $set: { ...setOf(key), state: { $ifNull: ['$state', 'ahead'] }, resume_payload: literal(payloadText(payload)) } }], { upsert: true, ...ses(q) });
      },
      async answer(runId, waitKey) {
        const rows: Doc[] = await q.coll('run_waits').find({ org_id: orgId, run_id: runId, wait_key: { $in: [waitKey, againKey(waitKey)] } }, { ...ses(q), projection: { wait_key: 1, resume_payload: 1 } }).toArray();
        const own = rows.find((x) => x.wait_key === waitKey);
        return { ...(own && has(own.resume_payload) ? { given: { payload: payloadOf(own.resume_payload) } } : {}), again: rows.length > (own ? 1 : 0) };
      },
      async dropAgain(runId, waitKeys) {
        if (!waitKeys.length) return;
        q.locks.note('run_waits', [orgId, runId], 'exclusive');
        await q.coll('run_waits').deleteMany({ org_id: orgId, run_id: runId, wait_key: { $in: waitKeys.map(againKey) } }, ses(q));
      },
      async upsertWait(runId, w) {
        q.locks.note('run_waits', [orgId, runId, w.waitKey], 'exclusive');
        const key = { org_id: orgId, run_id: runId, wait_key: w.waitKey };
        await q.coll('run_waits').updateOne(key, [{ $set: {
          ...setOf(key), state: literal('waiting'), wake_at: literal(w.wakeAtMs === null ? null : new Date(w.wakeAtMs)), step_id: literal(w.stepId), reason: literal(w.reason === undefined ? null : payloadText(w.reason)),
          wait_kind: literal(w.waitKind), suspend_seq: literal(lng(w.suspendSeq)),
        } }], { upsert: true, ...ses(q) });
      },
      async leavePoint(runId, seen, to) {
        q.locks.note('run_waits', [orgId, runId], 'exclusive');
        return (await q.coll('run_waits').updateMany({ $and: [{ org_id: orgId }, { run_id: runId }, { suspend_seq: lng(seen) }, { state: 'waiting' }] }, [{ $set: { state: literal(to) } }], ses(q))).matchedCount;
      },
      async suspension(runId, by) { await moveWorkflowSuspensionInMongo(q, orgId, runId, by); },
      writeStatus(runId, seen, w, by) {
        // The call that makes this write is over with it (sql.ts).
        const set: Doc = { wf_status: literal(w.status), last_activity_at: '$$NOW', ...callOverMongo(by) };
        if (w.stepId !== 'keep') set.wf_step_id = literal(w.stepId);
        if (w.suspends) set.suspend_seq = { $add: ['$suspend_seq', 1] };
        if (w.forkedFromStepId !== undefined) set.forked_from_step_id = literal(w.forkedFromStepId);
        if (w.signalReason) set.cancel_reason = { $ifNull: ['$cancel_reason', literal(payloadText('signal'))] };
        if (w.workflowName !== undefined) set.entity_name = { $ifNull: ['$entity_name', literal(w.workflowName)] };
        return update('runs', { $and: [{ org_id: orgId }, { run_id: runId }, { kind: 'workflow' }, { suspend_seq: lng(seen) }] }, set, [orgId, runId]);
      },
      async complete(runId, by) {
        const run = await stepRunIn(q, orgId, runId, 'exclusive');
        // A canceled run has its FINAL ENDING, and a completed one its own: no second ending over either.
        if (!run || run.final) return false;
        if (!(await writeOutcomeInMongo(q, orgId, runId, { status: 'completed', ...(by ? { by } : {}) }, { ended_at: '$$NOW' }))) return false;
        await endingTailInMongo(q, orgId, runId, 'completed', run.status);
        return true;
      },
      async cancelReason(runId) {
        const r: Doc | null = await q.coll('runs').findOne({ org_id: orgId, run_id: runId }, { ...ses(q), projection: { cancel_reason: 1 } });
        return payloadOrAbsent(r?.cancel_reason);
      },
      feed: (runId) => recordRunChangeInMongo(q, orgId, runId),
      async copyStep(sourceRunId, row, dstRunId) {
        const src: Doc | null = await q.coll('steps').findOne(k(sourceRunId, row.stepKey), ses(q));
        if (!src || !has(src.payload)) return;
        const attempts = lng(row.fallbackStepKey !== null ? row.attempts : 0);
        const won = await mongoFirstWins(q, { table: 'steps', key: k(dstRunId, row.stepKey), values: {
          kind: 'workflow', state: 'succeeded', claim_started_at: STORE_NOW, created_at: STORE_NOW, attempts, payload: src.payload, fallback_step_key: row.fallbackStepKey, partial: false, estimate_charged: false,
        } });
        if (won === 'inserted') return;
        await update('steps', where(dstRunId, row.stepKey), {
          payload: literal(src.payload), fallback_step_key: literal(row.fallbackStepKey), attempts: literal(attempts), state: literal('succeeded'), claim_started_at: '$$NOW', holder_process_id: null, holder_hold_id: null,
        }, stepLock(dstRunId, row.stepKey));
      },
    };
  };

  return {
    lineage: (orgId) => lineage.engine(orgId),
    engine(orgId): WorkflowEngine {
      // The current waits of a `suspended` run, by their keys; for a `canceled` one, those the cancel took it off (left `canceled`).
      const currentWaits = async (r: Doc): Promise<Doc[]> => {
        if (r.wf_status !== 'suspended' && r.wf_status !== 'canceled') return [];
        const state = r.wf_status === 'suspended' ? { state: { $ne: 'ahead' } } : { state: 'canceled' };
        return c('run_waits').find({ $and: [{ org_id: orgId }, { run_id: r.run_id }, { suspend_seq: r.suspend_seq }, state] }).sort({ wait_key: 1 }).toArray();
      };
      return {
        async run(runId) {
          const r: Doc | null = await c('runs').findOne({ org_id: orgId, run_id: runId });
          return r ? runOf(r) : undefined;
        },
        async step(runId, key) {
          const x = (await c('steps').aggregate([{ $match: { $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { step_key: key }] } }, { $addFields: { now_at: '$$NOW' } }]).toArray())[0];
          return x ? stepOf(x) : undefined;
        },
        async entry(runId, key, by) {
          const x: Doc | undefined = (await c('runs').aggregate([
            { $match: { $and: [{ org_id: orgId }, { run_id: runId }] } },
            { $lookup: { from: c('steps').collectionName, pipeline: [{ $match: { $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { step_key: key }] } }], as: 'step' } },
            { $project: { canceled_at: 1, outcome: 1, wf_status: 1, cancel_reason: 1, exec_status: 1, holder_hold_id: 1, step: 1, now_at: '$$NOW' } },
          ]).toArray())[0];
          if (!x) return {};
          const canceled = has(x.canceled_at) && x.outcome !== 'completed' && x.wf_status !== 'completed';
          return { ...(x.step[0] ? { step: stepOf({ ...x.step[0], now_at: x.now_at }) } : {}), ...(canceled ? { canceled: { reason: payloadOrAbsent(x.cancel_reason) } } : {}),
            ...(by && !has(x.exec_status) && x.holder_hold_id !== by.holdId ? { taken: true as const } : {}) };
        },
        async resume(runId, waitKey) {
          const x: Doc | null = await c('run_waits').findOne({ org_id: orgId, run_id: runId, wait_key: waitKey });
          return x && has(x.resume_payload) ? { payload: payloadOf(x.resume_payload) } : undefined;
        },
        async status(runId) {
          const r: Doc | null = await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, { kind: 'workflow' }, { wf_status: { $ne: null } }] });
          return r ? statusOf(r, await currentWaits(r)) : undefined;
        },
        async list(i) {
          const filter: Doc[] = [{ org_id: orgId }, { kind: 'workflow' }, { wf_status: { $ne: null } }];
          if (i.status !== undefined) filter.push({ wf_status: i.status });
          if (i.subjectId !== undefined) filter.push({ subject_id: i.subjectId });
          const from = i.cursor ?? 0;
          let cur = c('runs').find({ $and: filter }).sort({ created_at: -1, run_id: -1 });
          if (i.limit !== undefined) cur = cur.skip(from).limit(i.limit + 1);
          const rows: Doc[] = await cur.toArray();
          const page = i.limit === undefined ? rows : rows.slice(0, i.limit);
          const items: WorkflowRunListItem[] = [];
          for (const r of page) {
            const x: Doc | null = await c('run_details').findOne({ org_id: orgId, run_id: r.run_id }, { projection: { work_key: 1 } });
            items.push({ ...statusOf(r, await currentWaits(r)), ownerKind: r.owner_kind, ...(has(r.subject_id) ? { subjectId: r.subject_id } : {}), ...(has(x?.work_key) ? { workKey: x!.work_key } : {}) });
          }
          return { items, ...(i.limit !== undefined && rows.length > i.limit ? { nextCursor: from + i.limit } : {}) };
        },
        async records(runId) {
          const one = async (table: string, f: Doc[]) => (await c(table).findOne({ $and: f }, { projection: { _id: 1 } })) !== null;
          return {
            steps: await one('steps', [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { kind: 'workflow' }]),
            waits: await one('run_waits', [{ org_id: orgId }, { run_id: runId }]),
            waitsNotAhead: await one('run_waits', [{ org_id: orgId }, { run_id: runId }, { state: { $ne: 'ahead' } }]),
            inputHash: await one('run_details', [{ org_id: orgId }, { run_id: runId }, { wf_input_hash: { $ne: null } }]),
          };
        },
        async outputs(runId) {
          const rows: Doc[] = await c('steps').find({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { kind: 'workflow' }, { payload: { $ne: null } }] }, { projection: { step_key: 1, state: 1, payload: 1, claim_started_at: 1 }, sort: { claim_started_at: 1, step_key: 1 } }).toArray();
          return rows.map((x): WorkflowStepOutputRow => ({ stepKey: x.step_key, state: x.state, output: payloadOf(x.payload), at: displayMillis(readMongoTime(x.claim_started_at)!) }));
        },
        async sourceSteps(runId) {
          const rows: Doc[] = await c('steps').find({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { kind: 'workflow' }, { payload: { $ne: null } }] }, { projection: { step_key: 1, fallback_step_key: 1, attempts: 1 }, sort: { step_key: 1 } }).toArray();
          return rows.map((x): SourceStep => ({ stepKey: x.step_key, fallbackStepKey: x.fallback_step_key ?? null, attempts: readMongoWhole(x.attempts)! }));
        },
        async hasOutput(runId, keyList) {
          if (!keyList.length) return false;
          return (await c('steps').findOne({ $and: [{ org_id: orgId }, { owner_kind: 'run' }, { owner_id: runId }, { step_key: { $in: [...keyList] } }, { payload: { $ne: null } }] }, { projection: { _id: 1 } })) !== null;
        },
        tx: (label, fn) => engine.transaction((q) => fn(txOf(q, orgId), cancelTxOfMongo(q, keys, orgId)), { label }),
      };
    },
  };
}

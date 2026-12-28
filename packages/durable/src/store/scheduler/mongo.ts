// The scheduler domain's MongoDB implementation (full command set, D:7531): the statements of paths.ts's
// `SchedulerTx` and `SchedulerEngine` as MongoDB writes them. MongoDB has no row lock: a FOR UPDATE read WRITES the
// document (its `fence`, MONGODB'S FOR UPDATE), so a concurrent delete or write of the trigger row conflicts with the
// birth, the commit, remove and registration; every filter ANDs each condition as its own clause; every whole
// number is written as a Long (also a value just read), every time as a Date; a cleared hold is written as `null`
// (the partial indexes' `fire_token: null` equality).
import { endPendingInMongo } from '../endings/package-mongo.js';
import type { PendingEnding } from '../endings/package-sql.js';
import type { Caller } from '../../contract/identity.js';
import { ownerOfName } from '../../contract/owned-name.js';
import type { KeyRing } from '../keys.js';
import { literal, mongoBytes, mongoLong, mongoTime, readMongoBytes, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { moveRunCountInMongo, newRunDoc, recordRunChangeInMongo } from '../admission/mongo.js';
import { startedByOfId } from '../admission/rules.js';
import { cancelInsideInMongo } from '../cancel/mongo.js';
import { readOwnerMarksInMongo, tombstoneCheckInMongo } from '../owners/mongo.js';
import { insertFactInMongo } from '../schema/mongo.js';
import { mongoFirstWins, mongoLockedRead } from '../sql-helpers.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { DONE_FLOOR_KEY, fireRunId, highestFire } from './rules.js';
import { onceLocked, tablesOf } from './installed.js';
import type { CommitSet, HeldRow, HoldValues, SchedulerEngine, SchedulerTx } from './paths.js';
import type { SchedulerImpl, SweptRows } from './ops.js';
import type { BornNext, MisfirePolicy, TriggerDefinition, TriggerKind, TriggerOwnerKind, TriggerRef, TriggerRow, TriggerSeen, TriggerStatus } from './types.js';
import { payloadOf, payloadText } from '../values.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
const keyFilter = (r: TriggerRef): Doc[] => [{ org_id: r.orgId }, { owner_key: r.ownerKey }, { trigger_id: r.triggerId }];
const keyDoc = (r: TriggerRef) => ({ org_id: r.orgId, owner_key: r.ownerKey, trigger_id: r.triggerId });
const UNDER_WAY: Doc = { $or: [{ status: 'pending' }, { $and: [{ status: 'paused' }, { born_next: 'continue' }] }] };
const HOLD_NULL: Doc = { fire_run_id: null, fire_process_id: null, fire_hold_id: null, fire_token: null, fire_expires_at: null };
const nowPlus = (ms: number) => ({ $add: ['$$NOW', Math.trunc(ms)] });
const dateOf = (v: ExactTime | number): Date => (typeof v === 'number' ? new Date(Math.trunc(v)) : mongoTime(v));
const seenOf = (field: string, v: ExactTime | null): Doc => ({ [field]: v === null ? null : mongoTime(v) });
const seenConds = (s: TriggerSeen, o: { next?: boolean; resume?: boolean; entries?: boolean }): Doc[] => [
  { fire_count: lng(s.fireCount) }, { attempts: lng(s.attempts) }, ...(o.entries ? [{ fire_entries: lng(s.fireEntries) }] : []),
  ...(o.next ? [{ next_run_at: mongoTime(s.nextRunAt) }] : []), { definition_hash: mongoBytes(s.definitionHash) }, seenOf('slot', s.slot),
  ...(o.resume ? [seenOf('resume_at', s.resumeAt)] : []),
];
const unset = (f: string) => ({ $eq: [{ $ifNull: [`$${f}`, null] }, null] });
const ms = (t: ExactTime | null) => (t === null ? null : (t.raw as Date).getTime());

function rowOf(x: Doc): TriggerRow {
  const time = (c: string) => readMongoTime(x[c]);
  const kind = x.kind as TriggerKind;
  const definition: TriggerDefinition = {
    ownerKind: x.owner_kind as TriggerOwnerKind, workflowName: x.workflow_name, input: x.input === null || x.input === undefined ? null : payloadOf(x.input), kind,
    ...(kind === 'at' ? { atMs: ms(time('at_time'))! } : kind === 'every' ? { everyMs: readMongoWhole(x.every_ms)! } : { cronExpr: x.cron_expr, ...(x.tz != null ? { tz: x.tz } : {}) }),
    maxAttempts: readMongoWhole(x.max_attempts)!, ...(x.misfire != null ? { misfire: x.misfire as MisfirePolicy } : {}),
    ...(x.max_catchup != null ? { maxCatchup: readMongoWhole(x.max_catchup)! } : {}),
  };
  const seen: TriggerSeen = {
    fireCount: readMongoWhole(x.fire_count)!, attempts: readMongoWhole(x.attempts)!, fireEntries: readMongoWhole(x.fire_entries)!,
    nextRunAt: time('next_run_at')!, slot: time('slot'), resumeAt: time('resume_at'), definitionHash: readMongoBytes(x.definition_hash)!,
  };
  return {
    orgId: x.org_id, ownerKey: x.owner_key, triggerId: x.trigger_id, definition, status: x.status as TriggerStatus, finishedAtMs: ms(time('finished_at')),
    nextRunAtMs: ms(seen.nextRunAt)!, slotMs: ms(seen.slot), resumeAtMs: ms(seen.resumeAt), slotBorn: x.slot_born === true, bornNext: (x.born_next ?? null) as BornNext | null,
    attempts: seen.attempts, fireEntries: seen.fireEntries, entryEpoch: readMongoWhole(x.entry_epoch), fireCount: seen.fireCount, fireRunId: x.fire_run_id ?? null,
    fireProcessId: x.fire_process_id ?? null, fireToken: x.fire_token ?? null, fireExpiresAtMs: ms(time('fire_expires_at')), deferrals: readMongoWhole(x.deferrals) ?? 0,
    lastDeferralAtMs: ms(time('last_deferral_at')), lastError: x.last_error ?? null, lastErrorAtMs: ms(time('last_error_at')), firesGivenUp: readMongoWhole(x.fires_given_up) ?? 0, seen,
  };
}

/** The definition fields, as update-pipeline values. */
function definitionDoc(def: TriggerDefinition, hash: Buffer): Doc {
  return {
    owner_kind: literal(def.ownerKind), workflow_name: literal(def.workflowName), input: literal(payloadText(def.input)), kind: literal(def.kind),
    at_time: literal(def.atMs !== undefined ? new Date(def.atMs) : null), every_ms: literal(def.everyMs !== undefined ? lng(def.everyMs) : null),
    cron_expr: literal(def.cronExpr ?? null), tz: literal(def.tz ?? null), max_attempts: literal(lng(def.maxAttempts)), misfire: literal(def.misfire ?? null),
    max_catchup: literal(def.maxCatchup !== undefined ? lng(def.maxCatchup) : null), definition_hash: literal(mongoBytes(hash)),
  };
}

async function runHoldOff(q: MongoTx, orgId: string, runId: string, end: boolean, ending?: PendingEnding): Promise<void> {
  q.locks.note('runs', [orgId, runId], 'exclusive');
  const set: Doc = { held_by_owner: false };
  if (end && !ending) set.ended_at = { $cond: [{ $and: [unset('admitted_at'), unset('ended_at')] }, '$$NOW', '$ended_at'] };
  await q.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }] }, [{ $set: set }], ses(q));
  if (!(ending && (await endPendingInMongo(q, orgId, runId, ending)))) await recordRunChangeInMongo(q, orgId, runId);
}

export function schedulerTxOfMongo(q0: MongoTx, keys: KeyRing): SchedulerTx {
  const q = onceLocked(q0);
  const c = (s: string) => q.coll(s);
  const update = async (ref: TriggerRef, set: Doc, where: Doc[]) => {
    q.locks.note('triggers', [ref.orgId, ref.ownerKey, ref.triggerId], 'exclusive');
    const r = await c('triggers').updateOne({ $and: [...keyFilter(ref), ...where] }, [{ $set: { ...set, updated_at: '$$NOW' } }], ses(q));
    return r.matchedCount === 1;
  };
  const runRead = async (orgId: string, runId: string, lock: boolean) => {
    const x: Doc | null = lock
      ? await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive' })
      : await c('runs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }] }, ses(q));
    return x ? { outcome: (x.outcome ?? null) as string | null, attemptEpoch: readMongoWhole(x.attempt_epoch) ?? 0 } : undefined;
  };
  return {
    async lockTrigger(ref) {
      const x = await mongoLockedRead(q, { table: 'triggers', key: keyDoc(ref), mode: 'exclusive' });
      return x ? rowOf(x) : undefined;
    },
    async insertTrigger(ref, def, hash, firstRunAt) {
      const d = definitionDoc(def, hash);
      const values: Doc = {};
      for (const [k, v] of Object.entries(d)) values[k] = (v as { $literal: unknown }).$literal;
      return mongoFirstWins(q, { table: 'triggers', key: keyDoc(ref), values: {
        ...values, status: 'pending', next_run_at: new Date(firstRunAt), slot_born: false, attempts: lng(0), fire_entries: lng(0), fire_count: lng(0),
        deferrals: lng(0), fires_given_up: lng(0), finished_at: null, slot: null, resume_at: null, born_next: null, entry_epoch: null, ...HOLD_NULL,
        last_deferral_at: null, last_error: null, last_error_at: null, created_at: STORE_NOW, updated_at: STORE_NOW,
      } });
    },
    async repairFireCount(ref) {
      const prefix = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, 0).slice(0, -1);
      const xs: Doc[] = await q.coll('runs').find({ $and: [{ org_id: ref.orgId }, { run_id: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } }] }, { ...ses(q), projection: { run_id: 1 } }).toArray();
      const n = highestFire(prefix, xs.map((x) => String(x.run_id))) + 1;
      if (n > 0) await q.coll('triggers').updateOne({ ...keyDoc(ref), fire_count: { $lt: lng(n) } }, { $set: { fire_count: lng(n) } }, ses(q));
      return n;
    },
    repairRow: (ref, firstRunAt, seenHash) => update(ref, {
      status: 'pending', next_run_at: literal(new Date(firstRunAt)), attempts: literal(lng(0)), fire_entries: literal(lng(0)), slot: null, resume_at: null,
      slot_born: false, born_next: null, finished_at: null, last_error: null, last_error_at: null,
    }, [{ status: 'failed' }, { finished_at: null }, { definition_hash: mongoBytes(seenHash) }]),
    marks: (orgId, subjectId) => readOwnerMarksInMongo(q, orgId, subjectId),
    async doneFloor() {
      const x: Doc | null = await c('store_facts').findOne({ fact_key: DONE_FLOOR_KEY }, ses(q));
      return x ? readMongoWhole(x.value_number) ?? undefined : undefined;
    },
    missedGuard: (ref, hmin) => update(ref, { status: 'done', finished_at: '$$NOW' }, [{ $expr: { $lte: ['$at_time', { $subtract: ['$$NOW', Math.trunc(hmin)] }] } }]),
    async writeDefinition(ref, mode, def, hash, firstRunAt, seenHash, hmin) {
      const missed = hmin !== undefined && def.atMs !== undefined ? { $lte: [new Date(def.atMs), { $subtract: ['$$NOW', Math.trunc(hmin)] }] } : undefined;
      const live = mode === 'replace' ? { $cond: [{ $eq: ['$status', 'paused'] }, 'paused', 'pending'] } : 'pending';
      return update(ref, {
        ...definitionDoc(def, hash), next_run_at: literal(new Date(firstRunAt)), attempts: literal(lng(0)), fire_entries: literal(lng(0)), slot: null, resume_at: null,
        slot_born: false, born_next: null, status: missed ? { $cond: [missed, 'done', live] } : live, finished_at: missed ? { $cond: [missed, '$$NOW', null] } : null,
      }, mode === 'replace' ? [{ definition_hash: mongoBytes(seenHash) }, { status: { $ne: 'removed' } }] : [{ status: 'removed' }]);
    },
    removeRow: (ref) => update(ref, { status: 'removed', finished_at: '$$NOW', slot: null, resume_at: null, slot_born: false, born_next: null, ...HOLD_NULL }, [{ status: { $ne: 'removed' } }]),
    async deleteTrigger(ref) {
      q.locks.note('triggers', [ref.orgId, ref.ownerKey, ref.triggerId], 'exclusive');
      return ((await q.coll('triggers').deleteOne({ $and: keyFilter(ref) }, { session: q.session })).deletedCount as number) > 0;
    },
    async lockCallerLock(orgId, runId) {
      await mongoLockedRead(q, { table: 'run_holds', key: { org_id: orgId, run_id: runId, kind: 'lock', holder_slot: '' }, mode: 'exclusive' });
    },
    lockRun: (orgId, runId) => runRead(orgId, runId, true),
    readRun: (orgId, runId) => runRead(orgId, runId, false),
    tombstone: (orgId, runId, adopted) => tombstoneCheckInMongo(q, keys, orgId, runId, adopted),
    cancelInside: (orgId, runId, kind, by, sides) => cancelInsideInMongo(q, keys, orgId, runId, { kind, by }, 'scheduler', sides),
    releaseRunHold: (orgId, runId) => runHoldOff(q, orgId, runId, false),
    async endRunHold(orgId, runId, ending) {
      if (!(await runRead(orgId, runId, true))) return;
      await runHoldOff(q, orgId, runId, true, ending);
    },
    async clearRefused(ref, token) { await update(ref, { slot: null, resume_at: null, ...HOLD_NULL }, [{ fire_token: token }]); },
    skipFire: (ref, token, nextRunId, ttlMs) => update(ref, { fire_count: { $add: ['$fire_count', lng(1)] }, fire_run_id: literal(nextRunId), fire_expires_at: nowPlus(ttlMs) }, [{ fire_token: token }]),
    async birthRun(orgId, runId, caller: Caller) {
      const won = await mongoFirstWins(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: { ...newRunDoc({
        kind: null, startedBy: startedByOfId(runId), entityName: null, parentRunId: null, parentCallId: null, requestRootId: runId, familyRootId: runId,
        caller, threadId: null, outcome: null, admitted: false, epoch: 0,
      }), held_by_owner: true } });
      if (won === 'inserted') await moveRunCountInMongo(q, orgId, runId, undefined, 'pending');
      await recordRunChangeInMongo(q, orgId, runId);
      return 0;
    },
    async insertFire(ref, fireNo, runId, scheduledFor) {
      await mongoFirstWins(q, { table: 'trigger_fires', key: { ...keyDoc(ref), fire_no: lng(fireNo) }, values: { run_id: runId, scheduled_for: scheduledFor, created_at: STORE_NOW } });
    },
    markBorn: (ref, token) => update(ref, { slot_born: true, born_next: 'continue', entry_epoch: null }, [{ fire_token: token }]),
    async commit(ref, token, seen, s: CommitSet) {
      const atSeen = (v: unknown) => ({ $cond: [{ $eq: ['$next_run_at', mongoTime(seen.nextRunAt)] }, v, '$next_run_at'] });
      const set: Doc = {};
      // `next_run_at` reads the row's own `resume_at` in the same stage, before it is cleared (one `$set` stage reads the old document).
      if (s.nextRunAt === 'resume') set.next_run_at = atSeen({ $ifNull: ['$resume_at', '$next_run_at'] });
      else if (s.nextRunAt !== 'keep') set.next_run_at = atSeen('atMs' in s.nextRunAt ? literal(new Date(s.nextRunAt.atMs)) : nowPlus(s.nextRunAt.plusMs));
      set.fire_count = { $add: ['$fire_count', lng(s.fireCountPlus)] };
      set.attempts = literal(lng(s.attempts));
      set.fire_entries = literal(lng(s.fireEntries));
      if (s.endsFire) Object.assign(set, { slot: null, resume_at: null, slot_born: false, born_next: null });
      else set.born_next = literal(s.bornNext!);
      set.status = s.status === 'pending' ? { $cond: [{ $eq: ['$status', 'paused'] }, 'paused', 'pending'] } : literal(s.status);
      if (s.status !== 'pending') set.finished_at = '$$NOW';
      if (s.deferral) Object.assign(set, { deferrals: { $add: ['$deferrals', lng(1)] }, last_deferral_at: '$$NOW' });
      if (s.lastError !== undefined) Object.assign(set, { last_error: literal(s.lastError), last_error_at: '$$NOW' });
      if (s.givenUp) set.fires_given_up = { $add: ['$fires_given_up', lng(1)] };
      Object.assign(set, HOLD_NULL);
      return update(ref, set, [{ fire_token: token }, ...seenConds(seen, { entries: true }), { slot_born: true }, { status: { $in: ['pending', 'paused'] } }]);
    },
  };
}

function statementsOfMongo(engine: MongoEngine): Omit<SchedulerEngine, 'tx' | 'read' | 'due' | 'heldProcesses' | 'holdsOfProcess' | 'expiredHolds' | 'holdOf' | 'ownerTriggers'> {
  const one = (label: string, ref: TriggerRef, set: Doc, where: Doc[]) => engine.transaction(async (q) => {
    q.locks.note('triggers', [ref.orgId, ref.ownerKey, ref.triggerId], 'exclusive');
    const r = await q.coll('triggers').updateOne({ $and: [...keyFilter(ref), ...where] }, [{ $set: { ...set, updated_at: '$$NOW' } }], ses(q));
    return r.matchedCount === 1;
  }, { label });
  return {
    hold: (ref, seen, v: HoldValues) => one('scheduler.holdFire', ref, {
      fire_run_id: literal(v.runId), fire_process_id: literal(v.processId), fire_hold_id: literal(v.holdId), fire_token: literal(v.token), fire_expires_at: nowPlus(v.ttlMs),
      slot: literal(dateOf(v.slot)), resume_at: literal(v.resumeAt === null ? null : dateOf(v.resumeAt)),
    }, [UNDER_WAY, ...seenConds(seen, { next: true, resume: true }), { fire_token: null }]),
    calendar: (ref, seen, resumeAt) => one('scheduler.calendarGoesOn', ref, { next_run_at: literal(new Date(resumeAt)) }, [{ status: 'pending' }, ...seenConds(seen, { next: true, resume: true }), { fire_token: null }]),
    fail: (ref, seen, error) => one('scheduler.failTrigger', ref, { status: 'failed', finished_at: null, last_error: literal(error), last_error_at: '$$NOW' },
      [{ status: 'pending' }, { slot_born: false }, ...seenConds(seen, { next: true, resume: true }), { fire_token: null }]),
    entry: (ref, token, seen, epoch) => one('scheduler.countEntry', ref, { fire_entries: { $add: ['$fire_entries', lng(1)] }, born_next: 'continue', entry_epoch: literal(lng(epoch)) },
      [{ fire_token: token }, UNDER_WAY, { slot_born: true }, ...seenConds(seen, { entries: true }), { $expr: { $lt: ['$fire_entries', '$max_attempts'] } }]),
    renew: (ref, token, ttlMs) => one('scheduler.renewFire', ref, { fire_expires_at: nowPlus(ttlMs) }, [{ fire_token: token }]),
    // An entry GIVEN BACK (`entered`) takes back what it left on its run too: `entry_epoch` moves to the run's current
    // `attempt_epoch` (read after the trigger row, the fire's lock order), so a failure that entry wrote reads as "the old
    // one, entered again" (`continueDecision`), not as a fresh failed attempt.
    release: (ref, token, entered) => {
      if (entered === undefined) return one('scheduler.releaseFire', ref, { ...HOLD_NULL }, [{ fire_token: token }]);
      return engine.transaction(async (q) => {
        q.locks.note('triggers', [ref.orgId, ref.ownerKey, ref.triggerId], 'exclusive');
        const held = await q.coll('triggers').findOne({ $and: [...keyFilter(ref), { fire_token: token }] }, { ...ses(q), projection: { fire_run_id: 1 } });
        if (!held) return false;
        const run = typeof held.fire_run_id === 'string'
          ? await q.coll('runs').findOne({ org_id: ref.orgId, run_id: held.fire_run_id }, { ...ses(q), projection: { attempt_epoch: 1 } }) : null;
        const given = { $and: [{ $eq: ['$fire_entries', lng(entered)] }, { $gt: ['$fire_entries', lng(0)] }] };
        const set: Doc = { ...HOLD_NULL, fire_entries: { $cond: [given, { $subtract: ['$fire_entries', lng(1)] }, '$fire_entries'] } };
        if (run && run.attempt_epoch !== undefined && run.attempt_epoch !== null) set.entry_epoch = { $cond: [given, literal(run.attempt_epoch), '$entry_epoch'] };
        const r = await q.coll('triggers').updateOne({ $and: [...keyFilter(ref), { fire_token: token }] }, [{ $set: { ...set, updated_at: '$$NOW' } }], ses(q));
        return r.matchedCount === 1;
      }, { label: 'scheduler.releaseFire' });
    },
    pause: (ref) => one('scheduler.pauseTrigger', ref, { status: 'paused' }, [{ status: 'pending' }]),
    resume: (ref, seen, resumedAt) => one('scheduler.resumeTrigger', ref, {
      status: 'pending', next_run_at: { $cond: ['$slot_born', '$next_run_at', literal(new Date(resumedAt))] }, slot: { $cond: ['$slot_born', '$slot', null] },
      resume_at: { $cond: ['$slot_born', literal(new Date(resumedAt)), null] },
    }, [{ status: 'paused' }, { next_run_at: mongoTime(seen.nextRunAt) }, { definition_hash: mongoBytes(seen.definitionHash) }]),
    freeHold: (ref, token, expiresAt, backoff) => one('scheduler.reclaimFires', ref, {
      next_run_at: { $cond: [{ $and: ['$slot_born', { $gt: ['$fire_entries', lng(0)] }] }, { $max: ['$next_run_at', nowPlus(backoff)] }, '$next_run_at'] }, ...HOLD_NULL,
    }, [{ fire_token: token }, { fire_expires_at: mongoTime(expiresAt) }]),
  };
}

const heldOf = (x: Doc): HeldRow => ({
  ref: { orgId: x.org_id, ownerKey: x.owner_key, triggerId: x.trigger_id }, token: x.fire_token, expiresAt: readMongoTime(x.fire_expires_at)!, fireEntries: readMongoWhole(x.fire_entries) ?? 0,
});

async function liveFireOfMongo(q: MongoTx, orgId: string, runId: string): Promise<boolean> {
  const m = /^sched:(.+):(\d+)$/.exec(runId);
  if (!m) return false;
  const owner = ownerOfName(m[1]!);
  if ((owner.orgId ?? '') !== orgId) return false;
  const x = await q.coll('triggers').findOne({ $and: [{ org_id: orgId }, { owner_key: owner.resourceId ?? '' }, { trigger_id: owner.name }, { fire_count: lng(Number(m[2])) }, { slot_born: true }, { status: { $in: ['pending', 'paused'] } }] }, ses(q));
  return !!x;
}

export function mongoScheduler(engine: MongoEngine, keys: KeyRing): SchedulerImpl {
  const c = (s: string) => engine.coll(s);
  const schedulerEngine: SchedulerEngine = {
    tx: (label, fn) => engine.transaction((q) => fn(schedulerTxOfMongo(q, keys)), { label }),
    async ownerTriggers(orgId, ownerKey, limit) {
      const owner = ownerKey === undefined ? [] : [{ owner_key: ownerKey }];
      const rows: Doc[] = await c('triggers').find({ $and: [{ org_id: orgId }, ...owner, { $nor: [{ $and: [{ org_id: '' }, { owner_key: '' }] }] }] }, { projection: { owner_key: 1, trigger_id: 1 } })
        .sort({ owner_key: 1, trigger_id: 1 }).limit(Math.trunc(limit)).toArray();
      return rows.map((x) => ({ orgId, ownerKey: String(x.owner_key), triggerId: String(x.trigger_id) }));
    },
    async read(ref) {
      const x: Doc | null = await c('triggers').findOne({ $and: keyFilter(ref) });
      return x ? rowOf(x) : undefined;
    },
    async due(limit) {
      const n = Math.trunc(limit);
      const due = { $expr: { $lte: ['$next_run_at', '$$NOW'] } };
      const a: Doc[] = await c('triggers').find({ $and: [{ status: 'pending' }, { fire_token: null }, due] }).sort({ next_run_at: 1 }).limit(n).toArray();
      const b: Doc[] = await c('triggers').find({ $and: [{ status: 'paused' }, { born_next: 'continue' }, { fire_token: null }, due] }).sort({ next_run_at: 1 }).limit(n).toArray();
      return [...a, ...b].map(rowOf);
    },
    ...statementsOfMongo(engine),
    async heldProcesses() {
      const ps: unknown[] = await c('triggers').distinct('fire_process_id', { $and: [{ fire_process_id: { $type: 'string' } }, { fire_expires_at: { $type: 'date' } }] });
      return ps.filter((p): p is string => typeof p === 'string');
    },
    async holdsOfProcess(p, limit) {
      return (await c('triggers').find({ $and: [{ fire_process_id: p }, { fire_expires_at: { $type: 'date' } }] }).limit(Math.trunc(limit)).toArray() as Doc[]).map(heldOf);
    },
    async expiredHolds(limit) {
      return (await c('triggers').find({ $and: [{ fire_process_id: null }, { fire_expires_at: { $type: 'date' } }, { $expr: { $lt: ['$fire_expires_at', '$$NOW'] } }] })
        .sort({ fire_expires_at: 1 }).limit(Math.trunc(limit)).toArray() as Doc[]).map(heldOf);
    },
    async holdOf(ref) {
      const x: Doc | null = await c('triggers').findOne({ $and: [...keyFilter(ref), { fire_token: { $type: 'string' } }] });
      return x ? heldOf(x) : undefined;
    },
  };
  return {
    engine: schedulerEngine,
    async sweep(orgId, status, horizonMs, which, batch) {
      const SWEPT: Readonly<Record<SweptRows, Doc[]>> = {
        all: [], 'one-shots': [{ kind: 'at' }],
        'attempts-spent': [{ $or: [{ kind: { $ne: 'at' } }, { $expr: { $gte: ['$attempts', '$max_attempts'] } }] }],
        'one-shots-unspent': [{ kind: 'at' }, { $expr: { $lt: ['$attempts', '$max_attempts'] } }],
      };
      const cond: Doc[] = [{ org_id: orgId }, { status }, { finished_at: { $type: 'date' } }, { $expr: { $lte: ['$finished_at', { $subtract: ['$$NOW', Math.trunc(horizonMs)] }] } },
        { fire_token: null }, ...SWEPT[which]];
      let n = 0;
      for (;;) {
        const k = await engine.transaction(async (q) => {
          const rows: Doc[] = await q.coll('triggers').find({ $and: cond }, ses(q)).sort({ finished_at: 1, owner_key: 1, trigger_id: 1 }).limit(Math.trunc(batch)).toArray();
          let k = 0;
          for (const x of rows) {
            q.locks.note('triggers', [orgId, x.owner_key, x.trigger_id], 'exclusive');
            k += (await q.coll('triggers').deleteOne({ $and: [...cond, { owner_key: x.owner_key }, { trigger_id: x.trigger_id }] }, ses(q))).deletedCount;
          }
          return { k, page: rows.length };
        }, { label: 'scheduler.sweepTriggers' });
        n += k.k;
        if (k.page < batch) return n;
      }
    },
    async readFloor() {
      const x: Doc | null = await c('store_facts').findOne({ fact_key: DONE_FLOOR_KEY });
      return x ? readMongoWhole(x.value_number) ?? undefined : undefined;
    },
    async lowerFloor(h) {
      await engine.transaction(async (q) => {
        if ((await insertFactInMongo(q, DONE_FLOOR_KEY, { valueNumber: Math.trunc(h) })) === 'existed') {
          await q.coll('store_facts').updateOne({ $and: [{ fact_key: DONE_FLOOR_KEY }, { value_number: { $gt: lng(h) } }] }, [{ $set: { value_number: literal(lng(h)), updated_at: '$$NOW' } }], ses(q));
        }
      }, { label: 'scheduler.sweepTriggers' });
    },
    async raiseFloor(msv) {
      return engine.transaction(async (q) => {
        q.locks.note('store_facts', [DONE_FLOOR_KEY], 'exclusive');
        const r = await q.coll('store_facts').updateOne({ $and: [{ fact_key: DONE_FLOOR_KEY }, { value_number: { $lt: lng(msv) } }] }, [{ $set: { value_number: literal(lng(msv)), updated_at: '$$NOW' } }], ses(q));
        return r.matchedCount === 1;
      }, { label: 'scheduler.raiseDoneFloor' });
    },
    async heldRuns(orgId, owner, limit) {
      const by = owner === 'scheduler' ? { started_by: 'fire' } : { started_by: { $nin: ['fire', 'batch_item'] } };
      const rows: Doc[] = await c('runs').find({ $and: [{ org_id: orgId }, { held_by_owner: true }, by] }).sort({ run_id: 1 }).limit(Math.trunc(limit)).toArray();
      return rows.map((x) => x.run_id);
    },
    async countHeld(owner) {
      const by = owner === 'scheduler' ? { started_by: 'fire' } : { started_by: { $nin: ['fire', 'batch_item'] } };
      const rows: Doc[] = await c('runs').aggregate([{ $match: { $and: [{ held_by_owner: true }, by] } }, { $group: { _id: '$org_id', n: { $sum: 1 } } }]).toArray();
      const out: Record<string, number> = {};
      for (const x of rows) out[String(x._id ?? '')] = Number(x.n);
      return out;
    },
    async releaseHeld(orgId, runId, owner) {
      const tables = await tablesOf(engine);
      return engine.transaction(async (q) => {
        const run = await mongoLockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive' });
        if (!run || run.held_by_owner !== true) return 'gone' as const;
        if (owner === 'queue' && tables.has('jobs')
          && (await q.coll('jobs').findOne({ $and: [{ org_id: orgId }, { run_id: runId }, { status: { $in: ['waiting', 'pending', 'running'] } }] }, ses(q)))) return 'refused' as const;
        if (owner === 'scheduler' && tables.has('triggers') && (await liveFireOfMongo(q, orgId, runId))) return 'refused' as const;
        await runHoldOff(q, orgId, runId, false);
        return 'released' as const;
      }, { label: 'scheduler.releaseHeldRuns' });
    },
    async scheduledFor(orgId, runId) {
      const x: Doc | null = await c('trigger_fires').findOne({ $and: [{ org_id: orgId }, { run_id: runId }] });
      return x ? ms(readMongoTime(x.scheduled_for)) ?? undefined : undefined;
    },
    async list() {
      return (await c('triggers').find({ status: { $ne: 'removed' } }).toArray() as Doc[]).map(rowOf);
    },
  };
}

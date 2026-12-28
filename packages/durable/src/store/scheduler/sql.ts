// The scheduler domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: the
// statements of paths.ts's `SchedulerTx` and `SchedulerEngine`, the retention sweep with the one-shot floor, "release
// held runs" and the reads. Every row lock is noted in the transaction's lock record; every statement that writes a
// `runs` row records the run's change for the feed (`recordRunChangeIn`) after it. A SEEN compare of a time binds back
// the `ExactTime` the store read; a time from the caller's calendar is bound from epoch ms.
import type { Caller } from '../../contract/identity.js';
import { ownerOfName } from '../../contract/owned-name.js';
import type { KeyRing } from '../keys.js';
import { moveRunCountIn, newRunValues, recordRunChangeIn } from '../admission/sql.js';
import { startedByOfId } from '../admission/rules.js';
import { cancelInsideIn } from '../cancel/sql.js';
import { readOwnerMarksIn, tombstoneCheckIn } from '../owners/sql.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import { insertFactIn } from '../schema/sql.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { atMs } from '../steps/sql.js';
import { endPendingIn, type PendingEnding } from '../endings/package-sql.js';
import { STORE_NOW, displayMillis, type ExactTime } from '../time.js';
import { DONE_FLOOR_KEY, fireRunId, highestFire } from './rules.js';
import { onceLocked, tablesOf } from './installed.js';
import type { CommitSet, HeldRow, HoldValues, SchedulerEngine, SchedulerTx } from './paths.js';
import type { SchedulerImpl, SweptRows } from './ops.js';
import type { BornNext, TriggerDefinition, TriggerKind, TriggerOwnerKind, TriggerRef, TriggerRow, TriggerSeen, TriggerStatus, MisfirePolicy } from './types.js';
import { payloadOf, payloadText } from '../values.js';

type Q = Pick<SqlTx, 'dialect' | 'query'>;
const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
const KEY = 'org_id = $1 AND owner_key = $2 AND trigger_id = $3';
const keyParams = (r: TriggerRef): unknown[] => [r.orgId, r.ownerKey, r.triggerId];
const UNDER_WAY = (d: SqlDialect) => `(${d.id('status')} = 'pending' OR (${d.id('status')} = 'paused' AND born_next = 'continue'))`;
const HOLD_NULL = 'fire_run_id = NULL, fire_process_id = NULL, fire_hold_id = NULL, fire_token = NULL, fire_expires_at = NULL';
const TIMES = ['at_time', 'finished_at', 'next_run_at', 'slot', 'resume_at', 'fire_expires_at', 'last_deferral_at', 'last_error_at'];

const cols = (d: SqlDialect) => [
  'org_id', 'owner_key', 'trigger_id', 'owner_kind', 'workflow_name', d.jsonRead('input'), d.id('kind'), 'every_ms', 'cron_expr', 'tz', 'max_attempts', 'misfire',
  'max_catchup', 'definition_hash', d.id('status'), 'slot_born', 'born_next', 'attempts', 'fire_entries', 'entry_epoch', 'fire_count', 'fire_run_id',
  'fire_process_id', 'fire_token', 'deferrals', 'last_error', 'fires_given_up',
  ...TIMES.map((c) => `${d.exactTimeRead(d.id(c))} AS ${d.id(c)}`),
].join(', ');

const ms = (t: ExactTime | null) => (t === null ? null : displayMillis(t));

function rowOf(d: SqlDialect, x: Row): TriggerRow {
  const time = (c: string) => d.readTime(x[c]);
  const kind = d.readText(x.kind) as TriggerKind;
  const input = d.readText(x.input);
  const tz = d.readText(x.tz);
  const misfire = d.readText(x.misfire);
  const maxCatchup = d.readInt(x.max_catchup);
  const definition: TriggerDefinition = {
    ownerKind: d.readText(x.owner_kind) as TriggerOwnerKind, workflowName: d.readText(x.workflow_name)!, input: input === null ? null : payloadOf(input), kind,
    ...(kind === 'at' ? { atMs: ms(time('at_time'))! } : kind === 'every' ? { everyMs: d.readInt(x.every_ms)! } : { cronExpr: d.readText(x.cron_expr)!, ...(tz !== null ? { tz } : {}) }),
    maxAttempts: d.readInt(x.max_attempts)!, ...(misfire !== null ? { misfire: misfire as MisfirePolicy } : {}), ...(maxCatchup !== null ? { maxCatchup } : {}),
  };
  const seen: TriggerSeen = {
    fireCount: d.readInt(x.fire_count)!, attempts: d.readInt(x.attempts)!, fireEntries: d.readInt(x.fire_entries)!,
    nextRunAt: time('next_run_at')!, slot: time('slot'), resumeAt: time('resume_at'), definitionHash: d.readBytes(x.definition_hash)!,
  };
  return {
    orgId: d.readText(x.org_id)!, ownerKey: d.readText(x.owner_key)!, triggerId: d.readText(x.trigger_id)!, definition,
    status: d.readText(x.status) as TriggerStatus, finishedAtMs: ms(time('finished_at')), nextRunAtMs: ms(seen.nextRunAt)!, slotMs: ms(seen.slot), resumeAtMs: ms(seen.resumeAt),
    slotBorn: d.readBool(x.slot_born)!, bornNext: d.readText(x.born_next) as BornNext | null, attempts: seen.attempts, fireEntries: seen.fireEntries,
    entryEpoch: d.readInt(x.entry_epoch), fireCount: seen.fireCount, fireRunId: d.readText(x.fire_run_id), fireProcessId: d.readText(x.fire_process_id),
    fireToken: d.readText(x.fire_token), fireExpiresAtMs: ms(time('fire_expires_at')), deferrals: d.readInt(x.deferrals)!, lastDeferralAtMs: ms(time('last_deferral_at')),
    lastError: d.readText(x.last_error), lastErrorAtMs: ms(time('last_error_at')), firesGivenUp: d.readInt(x.fires_given_up)!, seen,
  };
}

/** A parameter list that renders a bound value as `$n`. */
function binder(d: SqlDialect, params: unknown[]) {
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  return {
    p,
    /** An exact time read back, or a calendar time from epoch ms. */
    time: (v: ExactTime | number) => (typeof v === 'number' ? atMs(d, p(Math.trunc(v))) : d.exactTimeBind(p(d.bindTime(v)))),
    /** SEEN(x): the null-safe compare with the value read. */
    seen: (col: string, v: ExactTime | null) => (v === null ? `${col} IS NULL` : `${col} = ${d.exactTimeBind(p(d.bindTime(v)))}`),
    bool: (b: boolean) => d.boolParam(p(d.bindBool(b))),
    int: (n: number) => p(d.bindInt(n)),
    plus: (msv: number) => d.plusMs(d.storeNow, String(Math.trunc(msv))),
  };
}

/** The definition columns' values, bound. */
function definitionValues(d: SqlDialect, b: ReturnType<typeof binder>, def: TriggerDefinition, hash: Buffer): [string, string][] {
  return [
    ['owner_kind', b.p(def.ownerKind)], ['workflow_name', b.p(def.workflowName)], ['input', b.p(payloadText(def.input))], [d.id('kind'), b.p(def.kind)],
    ['at_time', def.atMs !== undefined ? b.time(def.atMs) : 'NULL'], ['every_ms', def.everyMs !== undefined ? b.int(def.everyMs) : 'NULL'],
    ['cron_expr', def.cronExpr !== undefined ? b.p(def.cronExpr) : 'NULL'], ['tz', def.tz !== undefined ? b.p(def.tz) : 'NULL'], ['max_attempts', b.int(def.maxAttempts)],
    ['misfire', def.misfire !== undefined ? b.p(def.misfire) : 'NULL'], ['max_catchup', def.maxCatchup !== undefined ? b.int(def.maxCatchup) : 'NULL'],
    ['definition_hash', b.p(d.bindBytes(hash))],
  ];
}

/**
 * The fire's end on its run (`end`), or the hold given back (remove, replace). A record the fire never started takes
 * `ending` when the fire's end gives one (`endPendingIn`); an end that gives none leaves it `pending` with its `ended_at`.
 */
async function runHoldOff(q: SqlTx, orgId: string, runId: string, end: boolean, ending?: PendingEnding): Promise<void> {
  const d = q.dialect;
  const ended = end && !ending ? `, ended_at = CASE WHEN admitted_at IS NULL AND ended_at IS NULL THEN ${d.storeNow} ELSE ended_at END` : '';
  q.locks.note('runs', [orgId, runId], 'exclusive');
  await q.query(`UPDATE ${d.table('runs')} SET held_by_owner = ${d.boolParam('$3')}${ended} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindBool(false)]);
  if (!(ending && (await endPendingIn(q, orgId, runId, ending)))) await recordRunChangeIn(q, orgId, runId);
}

/** The statements of one SQL transaction. */
export function schedulerTxOf(q0: SqlTx, keys: KeyRing): SchedulerTx {
  const q = onceLocked(q0);
  const d = q.dialect;
  const t = (s: string) => d.table(s);
  const note = (ref: TriggerRef) => q.locks.note('triggers', keyParams(ref), 'exclusive');
  const update = async (ref: TriggerRef, set: string, where: string, params: unknown[]) => {
    note(ref);
    return (await q.query(`UPDATE ${t('triggers')} SET ${set}, updated_at = ${d.storeNow} WHERE ${KEY}${where ? ` AND ${where}` : ''}`, params)).rowCount === 1;
  };
  const runRead = async (orgId: string, runId: string, lock: boolean) => {
    const r = lock
      ? await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns: ['outcome', 'attempt_epoch'] })
      : (await q.query(`SELECT outcome, attempt_epoch FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0];
    return r ? { outcome: d.readText(r.outcome), attemptEpoch: d.readInt(r.attempt_epoch)! } : undefined;
  };
  return {
    async lockTrigger(ref) {
      const r = await lockedRead(q, { table: 'triggers', key: { org_id: ref.orgId, owner_key: ref.ownerKey, trigger_id: ref.triggerId }, mode: 'exclusive', columns: [cols(d)] });
      return r ? rowOf(d, r) : undefined;
    },
    async insertTrigger(ref, def, hash, firstRunAt) {
      const params = [...keyParams(ref)];
      const b = binder(d, params);
      const vals = definitionValues(d, b, def, hash);
      const first = b.time(firstRunAt);
      const all = [...vals, [d.id('status'), `'pending'`], ['next_run_at', first], ['slot_born', b.bool(false)], ['attempts', '0'], ['fire_entries', '0'], ['fire_count', '0'],
        ['deferrals', '0'], ['fires_given_up', '0'], ['created_at', d.storeNow], ['updated_at', d.storeNow]];
      const sql = `INSERT INTO ${t('triggers')} (org_id, owner_key, trigger_id, ${all.map((x) => x[0]).join(', ')}) VALUES ($1, $2, $3, ${all.map((x) => x[1]).join(', ')})`;
      if (d.firstWins === 'on-conflict') {
        note(ref);
        return (await q.query(`${sql} ON CONFLICT (org_id, owner_key, trigger_id) DO NOTHING`, params)).rowCount === 1 ? 'inserted' : 'existed';
      }
      // LOCK-FIRST (SN3): the row's lock read first; absent, a plain insert (a duplicate key retries the whole transaction).
      const found = await lockedRead(q, { table: 'triggers', key: { org_id: ref.orgId, owner_key: ref.ownerKey, trigger_id: ref.triggerId }, mode: 'exclusive', columns: ['1 AS found'] });
      if (found) return 'existed';
      await q.query(sql, params);
      return 'inserted';
    },
    async repairFireCount(ref) {
      const prefix = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, 0).slice(0, -1);
      const r = await q.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND SUBSTR(run_id, 1, ${[...prefix].length}) = $2`, [ref.orgId, prefix]);
      const n = highestFire(prefix, r.rows.map((x) => d.readText(x.run_id) ?? '')) + 1;
      if (n > 0) await q.query(`UPDATE ${t('triggers')} SET fire_count = $4 WHERE org_id = $1 AND owner_key = $2 AND trigger_id = $3 AND fire_count < $4`, [...keyParams(ref), d.bindInt(n)]);
      return n;
    },
    async repairRow(ref, firstRunAt, seenHash) {
      const params = [...keyParams(ref)];
      const b = binder(d, params);
      const set = [`${d.id('status')} = 'pending'`, `next_run_at = ${b.time(firstRunAt)}`, 'attempts = 0', 'fire_entries = 0', `${d.id('slot')} = NULL`, 'resume_at = NULL',
        `slot_born = ${b.bool(false)}`, 'born_next = NULL', 'finished_at = NULL', 'last_error = NULL', 'last_error_at = NULL'].join(', ');
      return update(ref, set, `${d.id('status')} = 'failed' AND finished_at IS NULL AND definition_hash = ${b.p(d.bindBytes(seenHash))}`, params);
    },
    marks: (orgId, subjectId) => readOwnerMarksIn(q, orgId, subjectId),
    async doneFloor() {
      const r = await q.query(`SELECT value_number FROM ${t('store_facts')} WHERE fact_key = $1`, [DONE_FLOOR_KEY]);
      return r.rows[0] ? d.readInt(r.rows[0].value_number) ?? undefined : undefined;
    },
    async missedGuard(ref, hmin) {
      return update(ref, `${d.id('status')} = 'done', finished_at = ${d.storeNow}`, `at_time <= ${d.plusMs(d.storeNow, String(-Math.trunc(hmin)))}`, keyParams(ref));
    },
    async writeDefinition(ref, mode, def, hash, firstRunAt, seenHash, hmin) {
      const params = [...keyParams(ref)];
      const b = binder(d, params);
      const vals = definitionValues(d, b, def, hash);
      const missed = hmin !== undefined && def.atMs !== undefined ? `${b.time(def.atMs)} <= ${d.plusMs(d.storeNow, String(-Math.trunc(hmin)))}` : undefined;
      const live = mode === 'replace' ? `CASE WHEN ${d.id('status')} = 'paused' THEN 'paused' ELSE 'pending' END` : `'pending'`;
      const status = missed ? `CASE WHEN ${missed} THEN 'done' ELSE ${live} END` : live;
      const finished = missed ? `CASE WHEN ${missed} THEN ${d.storeNow} ELSE NULL END` : 'NULL';
      const set = [...vals.map(([c, v]) => `${c} = ${v}`), `next_run_at = ${b.time(firstRunAt)}`, 'attempts = 0', 'fire_entries = 0', `${d.id('slot')} = NULL`, 'resume_at = NULL',
        `slot_born = ${b.bool(false)}`, 'born_next = NULL', `${d.id('status')} = ${status}`, `finished_at = ${finished}`].join(', ');
      const where = mode === 'replace' ? `definition_hash = ${b.p(d.bindBytes(seenHash))} AND ${d.id('status')} <> 'removed'` : `${d.id('status')} = 'removed'`;
      return update(ref, set, where, params);
    },
    async removeRow(ref) {
      const params = keyParams(ref);
      const b = binder(d, params);
      return update(ref, `${d.id('status')} = 'removed', finished_at = ${d.storeNow}, ${d.id('slot')} = NULL, resume_at = NULL, slot_born = ${b.bool(false)}, born_next = NULL, ${HOLD_NULL}`, `${d.id('status')} <> 'removed'`, params);
    },
    async deleteTrigger(ref) {
      q.locks.note('triggers', keyParams(ref), 'exclusive');
      return (await q.query(`DELETE FROM ${t('triggers')} WHERE ${KEY}`, keyParams(ref))).rowCount > 0;
    },
    async lockCallerLock(orgId, runId) {
      await lockedRead(q, { table: 'run_holds', key: { org_id: orgId, run_id: runId, kind: 'lock', holder_slot: '' }, mode: 'exclusive', columns: ['run_id'] });
    },
    lockRun: (orgId, runId) => runRead(orgId, runId, true),
    readRun: (orgId, runId) => runRead(orgId, runId, false),
    tombstone: (orgId, runId, adopted) => tombstoneCheckIn(q, keys, orgId, runId, adopted),
    cancelInside: (orgId, runId, kind, by, sides) => cancelInsideIn(q, keys, orgId, runId, { kind, by }, 'scheduler', sides),
    releaseRunHold: (orgId, runId) => runHoldOff(q, orgId, runId, false),
    async endRunHold(orgId, runId, ending) {
      if (!(await runRead(orgId, runId, true))) return;
      await runHoldOff(q, orgId, runId, true, ending);
    },
    async clearRefused(ref, token) {
      await update(ref, `${d.id('slot')} = NULL, resume_at = NULL, ${HOLD_NULL}`, 'fire_token = $4', [...keyParams(ref), token]);
    },
    async skipFire(ref, token, nextRunId, ttlMs) {
      return update(ref, `fire_count = fire_count + 1, fire_run_id = $5, fire_expires_at = ${d.plusMs(d.storeNow, String(Math.trunc(ttlMs)))}`, 'fire_token = $4', [...keyParams(ref), token, nextRunId]);
    },
    async birthRun(orgId, runId, caller: Caller) {
      const won = await firstWinsInsert(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: { ...newRunValues(q, {
        kind: null, startedBy: startedByOfId(runId), entityName: null, parentRunId: null, parentCallId: null, requestRootId: runId, familyRootId: runId,
        caller, threadId: null, outcome: null, admitted: false, epoch: 0,
      }), held_by_owner: true } });
      if (won === 'inserted') await moveRunCountIn(q, orgId, runId, undefined, 'pending');
      await recordRunChangeIn(q, orgId, runId);
      return 0;
    },
    async insertFire(ref, fireNo, runId, scheduledFor) {
      await firstWinsInsert(q, { table: 'trigger_fires', key: { org_id: ref.orgId, owner_key: ref.ownerKey, trigger_id: ref.triggerId, fire_no: BigInt(fireNo) }, values: {
        run_id: runId, scheduled_for: scheduledFor, created_at: STORE_NOW,
      } });
    },
    async markBorn(ref, token) {
      const params = [...keyParams(ref), token];
      const b = binder(d, params);
      return update(ref, `slot_born = ${b.bool(true)}, born_next = 'continue', entry_epoch = NULL`, 'fire_token = $4', params);
    },
    async commit(ref, token, seen, s: CommitSet) {
      const params = [...keyParams(ref), token];
      const b = binder(d, params);
      const set: string[] = [];
      const atSeen = (v: string) => `CASE WHEN next_run_at = ${d.exactTimeBind(b.p(d.bindTime(seen.nextRunAt)))} THEN ${v} ELSE next_run_at END`;
      // `next_run_at` FIRST: MySQL applies SET items left to right, and `resume_at` is cleared after it.
      if (s.nextRunAt === 'resume') set.push(`next_run_at = ${atSeen('COALESCE(resume_at, next_run_at)')}`);
      else if (s.nextRunAt !== 'keep') set.push(`next_run_at = ${atSeen('atMs' in s.nextRunAt ? b.time(s.nextRunAt.atMs) : b.plus(s.nextRunAt.plusMs))}`);
      set.push(`fire_count = fire_count + ${s.fireCountPlus}`, `attempts = ${b.int(s.attempts)}`, `fire_entries = ${b.int(s.fireEntries)}`);
      if (s.endsFire) set.push(`${d.id('slot')} = NULL`, 'resume_at = NULL', `slot_born = ${b.bool(false)}`, 'born_next = NULL');
      else set.push(`born_next = ${b.p(s.bornNext!)}`);
      set.push(`${d.id('status')} = ${s.status === 'pending' ? `CASE WHEN ${d.id('status')} = 'paused' THEN 'paused' ELSE 'pending' END` : `'${s.status}'`}`);
      if (s.status !== 'pending') set.push(`finished_at = ${d.storeNow}`);
      if (s.deferral) set.push('deferrals = deferrals + 1', `last_deferral_at = ${d.storeNow}`);
      if (s.lastError !== undefined) set.push(`last_error = ${b.p(s.lastError)}`, `last_error_at = ${d.storeNow}`);
      if (s.givenUp) set.push('fires_given_up = fires_given_up + 1');
      set.push(HOLD_NULL);
      const where = `fire_token = $4 AND fire_count = ${b.int(seen.fireCount)} AND attempts = ${b.int(seen.attempts)} AND fire_entries = ${b.int(seen.fireEntries)} `
        + `AND slot_born = ${b.bool(true)} AND ${b.seen(d.id('slot'), seen.slot)} AND definition_hash = ${b.p(d.bindBytes(seen.definitionHash))} AND ${d.id('status')} IN ('pending', 'paused')`;
      return update(ref, set.join(', '), where, params);
    },
  };
}

/** The single statements of the trigger row, each its own transaction. */
function statementsOf(engine: SqlEngine): Omit<SchedulerEngine, 'tx' | 'read' | 'due' | 'heldProcesses' | 'holdsOfProcess' | 'expiredHolds' | 'holdOf' | 'ownerTriggers'> {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const one = (label: string, ref: TriggerRef, build: (b: ReturnType<typeof binder>) => { set: string; where: string }, extra: unknown[] = []) =>
    engine.transaction(async (q) => {
      const params = [...keyParams(ref), ...extra];
      const b = binder(d, params);
      const { set, where } = build(b);
      q.locks.note('triggers', keyParams(ref), 'exclusive');
      return (await q.query(`UPDATE ${t('triggers')} SET ${set}, updated_at = ${d.storeNow} WHERE ${KEY} AND ${where}`, params)).rowCount === 1;
    }, { label });
  const st = d.id('status');
  return {
    hold: (ref, seen, v: HoldValues) => one('scheduler.holdFire', ref, (b) => ({
      set: `fire_run_id = ${b.p(v.runId)}, fire_process_id = ${b.p(v.processId)}, fire_hold_id = ${b.p(v.holdId)}, fire_token = ${b.p(v.token)}, `
        + `fire_expires_at = ${b.plus(v.ttlMs)}, ${d.id('slot')} = ${b.time(v.slot)}, resume_at = ${v.resumeAt === null ? 'NULL' : b.time(v.resumeAt)}`,
      where: `${UNDER_WAY(d)} AND fire_count = ${b.int(seen.fireCount)} AND attempts = ${b.int(seen.attempts)} AND ${b.seen('next_run_at', seen.nextRunAt)} `
        + `AND definition_hash = ${b.p(d.bindBytes(seen.definitionHash))} AND ${b.seen(d.id('slot'), seen.slot)} AND ${b.seen('resume_at', seen.resumeAt)} AND fire_token IS NULL`,
    })),
    calendar: (ref, seen, resumeAt) => one('scheduler.calendarGoesOn', ref, (b) => ({
      set: `next_run_at = ${b.time(resumeAt)}`,
      where: `${st} = 'pending' AND fire_count = ${b.int(seen.fireCount)} AND attempts = ${b.int(seen.attempts)} AND ${b.seen('next_run_at', seen.nextRunAt)} `
        + `AND definition_hash = ${b.p(d.bindBytes(seen.definitionHash))} AND ${b.seen(d.id('slot'), seen.slot)} AND ${b.seen('resume_at', seen.resumeAt)} AND fire_token IS NULL`,
    })),
    fail: (ref, seen, error) => one('scheduler.failTrigger', ref, (b) => ({
      set: `${st} = 'failed', finished_at = NULL, last_error = ${b.p(error)}, last_error_at = ${d.storeNow}`,
      where: `${st} = 'pending' AND slot_born = ${b.bool(false)} AND fire_count = ${b.int(seen.fireCount)} AND attempts = ${b.int(seen.attempts)} AND ${b.seen('next_run_at', seen.nextRunAt)} `
        + `AND definition_hash = ${b.p(d.bindBytes(seen.definitionHash))} AND fire_token IS NULL`,
    })),
    entry: (ref, token, seen, epoch) => one('scheduler.countEntry', ref, (b) => ({
      set: `fire_entries = fire_entries + 1, born_next = 'continue', entry_epoch = ${b.int(epoch)}`,
      where: `fire_token = ${b.p(token)} AND ${UNDER_WAY(d)} AND slot_born = ${b.bool(true)} AND fire_count = ${b.int(seen.fireCount)} AND attempts = ${b.int(seen.attempts)} `
        + `AND fire_entries = ${b.int(seen.fireEntries)} AND ${b.seen(d.id('slot'), seen.slot)} AND definition_hash = ${b.p(d.bindBytes(seen.definitionHash))} AND fire_entries < max_attempts`,
    })),
    renew: (ref, token, ttlMs) => one('scheduler.renewFire', ref, (b) => ({ set: `fire_expires_at = ${b.plus(ttlMs)}`, where: `fire_token = ${b.p(token)}` })),
    // An entry GIVEN BACK (`entered`) takes back what it left on its run too: `entry_epoch` moves to the run's current
    // `attempt_epoch`, so a failure that entry wrote reads as "the old one, entered again" (`continueDecision`), not as a
    // fresh failed attempt. Written FIRST: MySQL reads a later assignment's columns as already set (`fire_run_id`).
    release: (ref, token, entered) => one('scheduler.releaseFire', ref, (b) => {
      if (entered === undefined) return { set: HOLD_NULL, where: `fire_token = ${b.p(token)}` };
      const given = `fire_entries = ${b.int(entered)} AND fire_entries > 0`;
      const runEpoch = `(SELECT r.attempt_epoch FROM ${t('runs')} r WHERE r.org_id = ${t('triggers')}.org_id AND r.run_id = ${t('triggers')}.fire_run_id)`;
      return {
        set: `entry_epoch = CASE WHEN ${given} THEN COALESCE(${runEpoch}, entry_epoch) ELSE entry_epoch END, ${HOLD_NULL}, `
          + `fire_entries = CASE WHEN ${given} THEN fire_entries - 1 ELSE fire_entries END`,
        where: `fire_token = ${b.p(token)}`,
      };
    }),
    pause: (ref) => one('scheduler.pauseTrigger', ref, () => ({ set: `${st} = 'paused'`, where: `${st} = 'pending'` })),
    resume: (ref, seen, resumedAt) => one('scheduler.resumeTrigger', ref, (b) => {
      const born = `slot_born = ${b.bool(true)}`;
      const r1 = b.time(resumedAt);
      const r2 = b.time(resumedAt);
      return {
        set: `${st} = 'pending', next_run_at = CASE WHEN ${born} THEN next_run_at ELSE ${r1} END, ${d.id('slot')} = CASE WHEN ${born} THEN ${d.id('slot')} ELSE NULL END, `
          + `resume_at = CASE WHEN ${born} THEN ${r2} ELSE NULL END`,
        where: `${st} = 'paused' AND ${b.seen('next_run_at', seen.nextRunAt)} AND definition_hash = ${b.p(d.bindBytes(seen.definitionHash))}`,
      };
    }),
    freeHold: (ref, token, expiresAt, backoff) => one('scheduler.reclaimFires', ref, (b) => {
      const later = d.plusMs(d.storeNow, String(Math.trunc(backoff)));
      const greatest = d.name === 'sqlite' ? `max(next_run_at, ${later})` : `GREATEST(next_run_at, ${later})`;
      return {
        // `next_run_at` first (MySQL left to right): A CRASH RE-ENTRY WAITS A BACKOFF (SP9).
        set: `next_run_at = CASE WHEN slot_born = ${b.bool(true)} AND fire_entries > 0 THEN ${greatest} ELSE next_run_at END, ${HOLD_NULL}`,
        where: `fire_token = ${b.p(token)} AND fire_expires_at = ${d.exactTimeBind(b.p(d.bindTime(expiresAt)))}`,
      };
    }),
  };
}

const heldOf = (d: SqlDialect, x: Row): HeldRow => ({
  ref: { orgId: d.readText(x.org_id)!, ownerKey: d.readText(x.owner_key)!, triggerId: d.readText(x.trigger_id)! },
  token: d.readText(x.fire_token)!, expiresAt: d.readTime(x.fire_expires_at)!, fireEntries: d.readInt(x.fire_entries)!,
});

/** A run of the scheduler held by a live fire: the trigger of its id with this fire in flight. */
async function liveFireOf(q: Q, orgId: string, runId: string): Promise<boolean> {
  const d = q.dialect;
  const m = /^sched:(.+):(\d+)$/.exec(runId);
  if (!m) return false;
  const owner = ownerOfName(m[1]!);
  if ((owner.orgId ?? '') !== orgId) return false;
  const r = await q.query(
    `SELECT 1 AS x FROM ${d.table('triggers')} WHERE ${KEY} AND fire_count = $4 AND slot_born = ${d.boolParam('$5')} AND ${d.id('status')} IN ('pending', 'paused')`,
    [orgId, owner.resourceId ?? '', owner.name, d.bindInt(Number(m[2])), d.bindBool(true)],
  );
  return r.rows.length > 0;
}

export function sqlScheduler(engine: SqlEngine, keys: KeyRing): SchedulerImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const st = d.id('status');
  const holdCols = `org_id, owner_key, trigger_id, fire_token, ${d.exactTimeRead('fire_expires_at')} AS fire_expires_at, fire_entries`;
  const force = (idx: string) => (isMysql(d) ? ` FORCE INDEX (${d.id(idx)})` : '');
  const schedulerEngine: SchedulerEngine = {
    tx: (label, fn) => engine.transaction((q) => fn(schedulerTxOf(q, keys)), { label }),
    async ownerTriggers(orgId, ownerKey, limit) {
      const r = ownerKey === undefined
        ? await engine.query(`SELECT owner_key, trigger_id FROM ${t('triggers')} WHERE org_id = $1 AND NOT (org_id = '' AND owner_key = '') ORDER BY owner_key, trigger_id LIMIT ${Math.trunc(limit)}`, [orgId])
        : await engine.query(`SELECT owner_key, trigger_id FROM ${t('triggers')} WHERE org_id = $1 AND owner_key = $2 AND NOT (org_id = '' AND owner_key = '') ORDER BY trigger_id LIMIT ${Math.trunc(limit)}`, [orgId, ownerKey]);
      return r.rows.map((x) => ({ orgId, ownerKey: d.readText(x.owner_key)!, triggerId: d.readText(x.trigger_id)! }));
    },
    async read(ref) {
      const r = await engine.query(`SELECT ${cols(d)} FROM ${t('triggers')} WHERE ${KEY}`, keyParams(ref));
      return r.rows[0] ? rowOf(d, r.rows[0]) : undefined;
    },
    async due(limit) {
      const n = Math.trunc(limit);
      const a = await engine.query(`SELECT ${cols(d)} FROM ${t('triggers')}${force('gnl_triggers_due_new')} WHERE ${st} = 'pending' AND fire_token IS NULL AND next_run_at <= ${d.storeNow} ORDER BY next_run_at LIMIT ${n}`);
      const b = await engine.query(`SELECT ${cols(d)} FROM ${t('triggers')}${force('gnl_triggers_due_paused')} WHERE ${st} = 'paused' AND born_next = 'continue' AND fire_token IS NULL AND next_run_at <= ${d.storeNow} ORDER BY next_run_at LIMIT ${n}`);
      return [...a.rows, ...b.rows].map((x) => rowOf(d, x));
    },
    ...statementsOf(engine),
    async heldProcesses() {
      const r = await engine.query(`SELECT DISTINCT fire_process_id FROM ${t('triggers')} WHERE fire_process_id IS NOT NULL`);
      return r.rows.map((x) => d.readText(x.fire_process_id)!).filter((p) => p !== null);
    },
    async holdsOfProcess(p, limit) {
      const r = await engine.query(`SELECT ${holdCols} FROM ${t('triggers')} WHERE fire_process_id = $1 LIMIT ${Math.trunc(limit)}`, [p]);
      return r.rows.filter((x) => x.fire_token !== null).map((x) => heldOf(d, x));
    },
    async expiredHolds(limit) {
      const r = await engine.query(`SELECT ${holdCols} FROM ${t('triggers')} WHERE fire_process_id IS NULL AND fire_expires_at < ${d.storeNow} ORDER BY fire_expires_at LIMIT ${Math.trunc(limit)}`);
      return r.rows.map((x) => heldOf(d, x));
    },
    async holdOf(ref) {
      const r = await engine.query(`SELECT ${holdCols} FROM ${t('triggers')} WHERE ${KEY} AND fire_token IS NOT NULL`, keyParams(ref));
      return r.rows[0] ? heldOf(d, r.rows[0]) : undefined;
    },
  };
  return {
    engine: schedulerEngine,
    async sweep(orgId, status, horizonMs, which, batch) {
      const SWEPT: Readonly<Record<SweptRows, string>> = {
        all: '', 'one-shots': ` AND ${d.id('kind')} = 'at'`,
        'attempts-spent': ` AND (${d.id('kind')} <> 'at' OR attempts >= max_attempts)`,
        'one-shots-unspent': ` AND ${d.id('kind')} = 'at' AND attempts < max_attempts`,
      };
      const cond = `org_id = $1 AND ${st} = $2 AND finished_at IS NOT NULL AND finished_at <= ${d.plusMs(d.storeNow, String(-Math.trunc(horizonMs)))} AND fire_token IS NULL${SWEPT[which]}`;
      let n = 0;
      for (;;) {
        const k = await engine.transaction(async (q) => {
          const r = await q.query(`SELECT owner_key, trigger_id FROM ${t('triggers')} WHERE ${cond} ORDER BY finished_at, owner_key, trigger_id LIMIT ${Math.trunc(batch)}${d.lockSuffix('exclusive')}`, [orgId, status]);
          let k = 0;
          for (const x of r.rows) {
            const key = [orgId, d.readText(x.owner_key), d.readText(x.trigger_id)];
            q.locks.note('triggers', key, 'exclusive');
            // The delete repeats the pick's whole condition.
            k += (await q.query(`DELETE FROM ${t('triggers')} WHERE ${cond} AND owner_key = $3 AND trigger_id = $4`, [orgId, status, key[1], key[2]])).rowCount;
          }
          return { k, page: r.rows.length };
        }, { label: 'scheduler.sweepTriggers' });
        n += k.k;
        if (k.page < batch) return n;
      }
    },
    async readFloor() {
      const r = await engine.query(`SELECT value_number FROM ${t('store_facts')} WHERE fact_key = $1`, [DONE_FLOOR_KEY]);
      return r.rows[0] ? d.readInt(r.rows[0].value_number) ?? undefined : undefined;
    },
    async lowerFloor(h) {
      await engine.transaction(async (q) => {
        if ((await insertFactIn(q, DONE_FLOOR_KEY, { valueNumber: Math.trunc(h) })) === 'existed') await q.query(`UPDATE ${t('store_facts')} SET value_number = $2, updated_at = ${d.storeNow} WHERE fact_key = $1 AND value_number > $2`, [DONE_FLOOR_KEY, d.bindInt(Math.trunc(h))]);
      }, { label: 'scheduler.sweepTriggers' });
    },
    async raiseFloor(msv) {
      return engine.transaction(async (q) => {
        q.locks.note('store_facts', [DONE_FLOOR_KEY], 'exclusive');
        return (await q.query(`UPDATE ${t('store_facts')} SET value_number = $2, updated_at = ${d.storeNow} WHERE fact_key = $1 AND value_number < $2`, [DONE_FLOOR_KEY, d.bindInt(Math.trunc(msv))])).rowCount === 1;
      }, { label: 'scheduler.raiseDoneFloor' });
    },
    async heldRuns(orgId, owner, limit) {
      const by = owner === 'scheduler' ? `started_by = 'fire'` : `started_by NOT IN ('fire', 'batch_item')`;
      const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND held_by_owner = ${d.boolParam('$2')} AND ${by} ORDER BY run_id LIMIT ${Math.trunc(limit)}`, [orgId, d.bindBool(true)]);
      return r.rows.map((x) => d.readText(x.run_id)!);
    },
    async countHeld(owner) {
      const by = owner === 'scheduler' ? `started_by = 'fire'` : `started_by NOT IN ('fire', 'batch_item')`;
      const r = await engine.query(`SELECT org_id, COUNT(*) AS n FROM ${t('runs')} WHERE held_by_owner = ${d.boolParam('$1')} AND ${by} GROUP BY org_id`, [d.bindBool(true)]);
      const out: Record<string, number> = {};
      for (const x of r.rows) out[d.readText(x.org_id) ?? ''] = Number(x.n);
      return out;
    },
    async releaseHeld(orgId, runId, owner) {
      const tables = await tablesOf(engine);
      return engine.transaction(async (q) => {
        const run = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns: ['held_by_owner'] });
        if (!run || !d.readBool(run.held_by_owner)) return 'gone' as const;
        // A NEW statement after the run's lock: the owner package's live row, where its tables exist.
        if (owner === 'queue' && tables.has('jobs')) {
          const j = await q.query(`SELECT 1 AS x FROM ${t('jobs')} WHERE org_id = $1 AND run_id = $2 AND ${st} IN ('waiting', 'pending', 'running') LIMIT 1`, [orgId, runId]);
          if (j.rows.length) return 'refused' as const;
        }
        if (owner === 'scheduler' && tables.has('triggers') && (await liveFireOf(q, orgId, runId))) return 'refused' as const;
        await runHoldOff(q, orgId, runId, false);
        return 'released' as const;
      }, { label: 'scheduler.releaseHeldRuns' });
    },
    async scheduledFor(orgId, runId) {
      const r = await engine.query(`SELECT ${d.exactTimeRead('scheduled_for')} AS scheduled_for FROM ${t('trigger_fires')} WHERE org_id = $1 AND run_id = $2 LIMIT 1`, [orgId, runId]);
      return r.rows[0] ? ms(d.readTime(r.rows[0].scheduled_for)) ?? undefined : undefined;
    },
    async list() {
      const r = await engine.query(`SELECT ${cols(d)} FROM ${t('triggers')} WHERE ${st} <> 'removed'`);
      return r.rows.map((x) => rowOf(d, x));
    },
  };
}

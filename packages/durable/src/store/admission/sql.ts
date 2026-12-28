// The admission domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer.
// Every statement's organization is the one ops.ts resolved from the caller's bound port.
//
// THE LOCK ORDER OF AN ADMISSION (R13; §8 "admit a run"): the caller's lock row (its first write), the owner's
// marks (THE MARK INTENT's plain read, the first-use inserts, the share reads: A2's `readOwnerMarksIn`), a delegated
// child's parent `runs` row (shared), the run's `runs` row, its `threads` row; then the leaf rows (`run_details`,
// `request_totals`), `org_run_counts` in ascending `(status, shard)`, and `run_changes` LAST.
//
// The in-transaction parts later packages call inside their own transactions are exported: `recordRunChangeIn`
// (the feed's upsert), `moveRunCountIn` (a status change's count) and `takeHoldIn` ("a hold's id and start time").
import { randomUUID } from 'node:crypto';
import { RunBusyError, runBusyMessage, ThreadOwnerMismatchError } from '../../errors.js';
import { RunHeldError } from '../errors.js';
import { entersFinal, refuseOtherInput, canceledRow } from './rules.js';
import { decideRunAccess, runOwnerRefusal, type RunKind } from '../../run-identity.js';
import type { Caller } from '../../identity-types.js';
import { RunOwnerDeletedError, RunParentEndedError, ThreadNotLiveError } from '../errors.js';
import { CompensatedRunError } from '../../compensation.js';
import type { KeyRing } from '../keys.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { later, whicheverItWas } from '../sql-dialect/dialect.js';
import { STORE_NOW, StoreNowPlus, displayMillis } from '../time.js';
import { payloadOrAbsent, nanoToMoney } from '../values.js';
import { readOwnerMarksIn, tombstoneCheckIn } from '../owners/sql.js';
import { runDigestsOf } from '../owners/rules.js';
import type { OwnerMarks } from '../owners/types.js';
import { relistIn } from '../tool-calls/sql.js';
import {
  DELEGATED, LIMIT_COLUMNS, deriveStatus, ownerColumns, ownerOfRow, runShard, startedByOfId, threadOwnerDecision, tombstoneAnswer,
} from './rules.js';
import { executingHere } from '../executing.js';
import type { AdmissionImpl, AdmitPlan, HoldKey, ListPlan, OwnerRow } from './ops.js';
import type { Admitted, Birth, Executor, FrozenRequest, HoldTake, HoldTakeover, LimitsWrite, RunLimitColumns, RunListItem, RunListPage, RunStatus, TurnAnswer } from './types.js';

type Q = Pick<SqlTx, 'dialect' | 'query'>;

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
/** A JSON column read back as its value (Postgres and MySQL parse it; MariaDB and SQLite give its text). */
const readJson = (v: unknown): unknown => (v === null || v === undefined ? undefined : typeof v === 'string' ? JSON.parse(v) : Buffer.isBuffer(v) ? JSON.parse(v.toString('utf8')) : v);

// ── the feed and the count (the leaf rows, last in every `runs` transaction) ──────────────────────

/** "record a run's change for Studio's live feed": the upsert of `run_changes`, the LAST write of a `runs` transaction. */
export async function recordRunChangeIn(tx: SqlTx, orgId: string, runId: string): Promise<void> {
  const d = tx.dialect;
  tx.locks.note('run_changes', [orgId, runId], 'exclusive');
  const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE changed_at = ${d.storeNow}` : 'ON CONFLICT (org_id, run_id) DO UPDATE SET changed_at = excluded.changed_at';
  await later(tx, tx.query(`INSERT INTO ${d.table('run_changes')} (org_id, run_id, changed_at) VALUES ($1, $2, ${d.storeNow}) ${tail}`, [orgId, runId]), { rows: 'any' });
}

/** Where a run hangs: its kind of start and the run it was made for (read from its row when not given). */
export interface RunLineage { startedBy: string; parentRunId: string | null }

/**
 * A status change's count (§6): −1 under the old status, +1 under the new, in ascending `(status, shard)`. A change
 * into or out of `suspended` first moves the run's parent (`carryWaitIn`). `lineage`: the run's own, given by a caller
 * whose row is already gone (a deletion).
 */
export async function moveRunCountIn(tx: SqlTx, orgId: string, runId: string, from: RunStatus | undefined, to: RunStatus | undefined, lineage?: RunLineage): Promise<void> {
  if (from === to) return;
  await carryWaitIn(tx, orgId, runId, from === 'suspended', to === 'suspended', lineage);
  const d = tx.dialect;
  const shard = runShard(runId);
  const moves = [...(from ? [[from, -1] as const] : []), ...(to ? [[to, 1] as const] : [])].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  for (const [status, delta] of moves) {
    tx.locks.note('org_run_counts', [orgId, status, shard], 'exclusive');
    const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE ${d.id('count')} = ${d.id('count')} + $4` : `ON CONFLICT (org_id, status, shard) DO UPDATE SET ${d.id('count')} = ${d.table('org_run_counts')}.${d.id('count')} + excluded.${d.id('count')}`;
    await later(tx, tx.query(`INSERT INTO ${d.table('org_run_counts')} (org_id, status, shard, ${d.id('count')}) VALUES ($1, $2, $3, $4) ${tail}`, [orgId, status, d.bindInt(shard), d.bindInt(delta)]), { rows: 'any' });
  }
}

/**
 * A PARENT WAITS WITH ITS CHILD (owner, 19 Dec 2026): a delegated run (`DELEGATED`: a sub-agent's, a workflow tool's,
 * a network step's) whose status enters `suspended` adds one to its parent's `waiting_children` and `suspended_count`;
 * one that leaves it (answered, canceled, timed out, ended, deleted) takes that one off. So the status keeps its one
 * source (`suspended_count`, R5) and a parent THAT HAS NOT ENDED reads `suspended` while any run down its chain waits on a
 * person; one that has ended reads its ending, leaves its own parent's wait, and keeps the number (`waiting_children`). Exact
 * under concurrency: each move is a relative write on the parent's row, read and written under its exclusive lock in
 * the transaction that moves the child's status (its caller holds the child's row), so two children moving at once
 * serialize on the parent; never below 0 (a −1 on a parent of no counted child writes nothing); never stuck, as every
 * status change of the child passes here (the count, `moveRunCountIn`). The parent's own status change is one like any
 * other (its questions' listing, its count, its feed), and it moves the grandparent the same way: one write per level
 * whose status changes, stopping at the first that does not. Only a parent in the child's own organization is moved
 * (the key holds it). An ending's recount (`suspended_count` from the calls) adds `waiting_children` back.
 */
export async function carryWaitIn(tx: SqlTx, orgId: string, runId: string, was: boolean, is: boolean, lineage?: RunLineage): Promise<void> {
  if (was === is) return;
  const d = tx.dialect;
  const t = d.table('runs');
  let line = lineage;
  if (!line) {
    const r = await tx.query(`SELECT started_by, parent_run_id FROM ${t} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
    const x = r.rows[0];
    if (!x) return;
    line = { startedBy: d.readText(x.started_by)!, parentRunId: d.readText(x.parent_run_id) };
  }
  const parent = line.parentRunId;
  if (parent === null || parent === runId || !DELEGATED.has(line.startedBy as never)) return;
  const p = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: parent }, mode: 'exclusive', columns: ['outcome', 'suspended_count', 'waiting_children', 'admitted_at'] });
  if (!p) return;
  const n = d.readInt(p.suspended_count)!;
  if (!is && d.readInt(p.waiting_children)! === 0) return;
  const op = is ? '+' : '-';
  await tx.query(`UPDATE ${t} SET suspended_count = suspended_count ${op} 1, waiting_children = waiting_children ${op} 1 WHERE org_id = $1 AND run_id = $2`, [orgId, parent]);
  const outcome = d.readText(p.outcome);
  const admitted = p.admitted_at !== null && p.admitted_at !== undefined;
  const from = deriveStatus(outcome, n, admitted);
  const to = deriveStatus(outcome, is ? n + 1 : n - 1, admitted);
  if (from !== to) {
    if ((from === 'suspended') !== (to === 'suspended')) await relistIn(tx, orgId, parent, to === 'suspended');
    await moveRunCountIn(tx, orgId, parent, from, to);
  }
  // The feed on every move: its summary says how many delegated runs wait, which a status that stays does not tell.
  await recordRunChangeIn(tx, orgId, parent);
}

// ── holds ────────────────────────────────────────────────────────────────────────────────────────

const slotOf = (h: HoldKey) => (h.kind === 'host' ? h.processId! : '');

/** A free hold's row, with its life from the store's clock: one insert, first wins. */
function insertHoldIn(tx: SqlTx, orgId: string, h: HoldKey, take: HoldTake): Promise<'inserted' | 'existed'> {
  return firstWinsInsert(tx, {
    table: 'run_holds', key: { org_id: orgId, run_id: h.runId, kind: h.kind, holder_slot: slotOf(h) },
    values: {
      owner: take.owner, process_id: take.processId ?? null, hold_id: h.kind !== 'host' && take.processId !== undefined ? take.holdId ?? null : null,
      token: take.token, expires_at: new StoreNowPlus(take.ttlMs), acquired_at: STORE_NOW,
    },
  });
}

/**
 * "a hold's id and start time" (§8): the insert of a `run_holds` row, or the takeover of an expired one
 * (`WHERE token = :seen AND expires_at < STORE_NOW()`), writes `acquired_at = STORE_NOW()` and `hold_id` (NULL for a
 * `host` row and without a process) in that statement. `held`: a live hold is someone else's (nothing written).
 * `takeover` (types.ts `HoldTakeover`): `never` inserts only; a `HoldOver` takes over exactly the row the caller read.
 */
export async function takeHoldIn(tx: SqlTx, orgId: string, h: HoldKey, take: HoldTake, takeover: HoldTakeover = 'expired'): Promise<'taken' | 'taken-over' | 'held'> {
  const d = tx.dialect;
  const t = d.table('run_holds');
  const key = { org_id: orgId, run_id: h.runId, kind: h.kind, holder_slot: slotOf(h) };
  const holdId = h.kind !== 'host' && take.processId !== undefined ? take.holdId ?? null : null;
  const expires = d.plusMs(d.storeNow, String(take.ttlMs));
  const where = 'org_id = $1 AND run_id = $2 AND kind = $3 AND holder_slot = $4';
  const k = [orgId, h.runId, h.kind, key.holder_slot];
  if (typeof takeover === 'object') {
    // The row the caller read, and only it: its token and its expiry as read (a renewal since moved `expires_at`), and
    // its life passed on the store's clock unless the caller judged its holder's process dead.
    tx.locks.note('run_holds', k, 'exclusive');
    const u = await tx.query(
      `UPDATE ${t} SET owner = $5, process_id = $6, hold_id = $7, token = $8, expires_at = ${expires}, acquired_at = ${d.storeNow} `
      + `WHERE ${where} AND token = $9 AND expires_at = ${d.exactTimeBind('$10')}${takeover.holderDead ? '' : ` AND expires_at < ${d.storeNow}`}`,
      [...k, take.owner, take.processId ?? null, holdId, take.token, takeover.token, d.bindTime(takeover.expiresAt)],
    );
    return u.rowCount === 1 ? 'taken-over' : 'held';
  }
  if ((await insertHoldIn(tx, orgId, h, take)) === 'inserted') return 'taken';
  if (takeover === 'never') return 'held';
  const cur = await lockedRead(tx, { table: 'run_holds', key, mode: 'exclusive', columns: ['token'] });
  if (!cur) return 'held';
  const u = await tx.query(
    `UPDATE ${t} SET owner = $5, process_id = $6, hold_id = $7, token = $8, expires_at = ${expires}, acquired_at = ${d.storeNow} WHERE ${where} AND token = $9 AND expires_at < ${d.storeNow}`,
    [...k, take.owner, take.processId ?? null, holdId, take.token, d.readText(cur.token)],
  );
  return u.rowCount === 1 ? 'taken-over' : 'held';
}

/** The caller's lock given back by its own token (today's `release()`: a lock another acquisition holds is not touched). */
async function releaseLockIn(tx: SqlTx, orgId: string, runId: string, token: string): Promise<void> {
  tx.locks.note('run_holds', [orgId, runId, 'lock', ''], 'exclusive');
  await tx.query(`DELETE FROM ${tx.dialect.table('run_holds')} WHERE org_id = $1 AND run_id = $2 AND kind = 'lock' AND holder_slot = '' AND token = $3`, [orgId, runId, token]);
}

// ── the rows ─────────────────────────────────────────────────────────────────────────────────────

const RUN_COLS = ['admitted_at', 'owner_kind', 'subject_id', 'kind', 'outcome', 'status', 'canceled_at', 'attempt_epoch', 'thread_id', 'exec_status', 'holder_process_id', 'holder_hold_id', 'wf_status'];

interface RunRow { admitted: boolean; ownerKind: string; subjectId: string | null; kind: string | null; outcome: string | null; status: RunStatus; canceled: boolean; epoch: number; execStatus: string | null; processId: string | null; holdId: string | null; wfStatus: string | null }
const runRowOf = (d: SqlDialect, r: Row): RunRow => ({
  admitted: r.admitted_at !== null && r.admitted_at !== undefined, ownerKind: d.readText(r.owner_kind)!, subjectId: d.readText(r.subject_id),
  kind: d.readText(r.kind), outcome: d.readText(r.outcome), status: d.readText(r.status) as RunStatus, canceled: canceledRow(r.canceled_at, d.readText(r.outcome)),
  epoch: d.readInt(r.attempt_epoch)!, execStatus: d.readText(r.exec_status), processId: d.readText(r.holder_process_id), holdId: d.readText(r.holder_hold_id), wfStatus: d.readText(r.wf_status),
});

/** The executor's record back to "none" (`no`: the place of a bound false), in an UPDATE's SET; `exec_status` last, MySQL assigning left to right. */
export const noExecutor = (d: SqlDialect, no: string): string =>
  'holder_process_id = NULL, holder_hold_id = NULL, completion_owed_at = NULL, parked_reason = NULL, awaits_call_id = NULL, awaits_asks = NULL, '
  + `events_from_seq = NULL, exec_last_holder = NULL, awaits_person = ${d.boolParam(no)}, awaits_woken = ${d.boolParam(no)}, exec_status = NULL`;

/** A new `runs` row's values: the NOT NULL columns at their start, the identity and owner given (a fork's and a rollover's birth record add their own columns over it). */
export function newRunValues(tx: SqlTx, v: { kind: RunKind | null; startedBy: string; entityName: string | null; parentRunId: string | null; parentCallId: string | null; requestRootId: string; familyRootId: string; caller: Caller; threadId: string | null; outcome: string | null; admitted: boolean; epoch: number; executor?: Executor }): Record<string, unknown> {
  const d = tx.dialect;
  const zero = d.bindInt(0);
  const money0 = d.bindMoney(nanoToMoney(0n));
  return {
    kind: v.kind, started_by: v.startedBy, entity_name: v.entityName, parent_run_id: v.parentRunId, parent_call_id: v.parentCallId,
    request_root_id: v.requestRootId, family_root_id: v.familyRootId, ...ownerColumns(v.caller), thread_id: v.threadId, outcome: v.outcome,
    // A run admitted with its write-ahead `running` holds that verdict's time and its attempt's start (today's
    // `runStarted`, `outcome.ts:251-257`): read back, it is `{ status: 'running', at, attempt }`.
    outcome_at: v.outcome !== null ? STORE_NOW : null, outcome_attempt: v.outcome !== null ? STORE_NOW : null,
    suspended_count: zero, waiting_children: zero, admitted_at: v.admitted ? STORE_NOW : null, attempt_epoch: d.bindInt(v.epoch), awaits_person: false, awaits_woken: false,
    model_steps: zero, tool_calls: zero, succeeded_tool_calls: zero, input_tokens: zero, output_tokens: zero, total_tokens: zero, cost_usd: money0,
    loop_repeats: zero, loop_reflected: false, user_append_state: 'none', produced_append_state: 'none',
    counted_input_tokens: zero, counted_output_tokens: zero, counted_total_tokens: zero, counted_model_steps: zero, counted_tool_calls: zero, counted_cost_usd: money0,
    counted_once: false, suspend_seq: zero, next_ord: zero, created_at: STORE_NOW, last_activity_at: STORE_NOW, held_by_owner: false, owner_recorded: true,
    ...(v.executor ? { holder_process_id: v.executor.processId, holder_hold_id: v.executor.holdId, exec_status: 'running', exec_at: STORE_NOW, events_from_seq: d.bindInt(v.executor.eventsFromSeq) } : {}),
  };
}

async function statusIn(q: Q, orgId: string, runId: string): Promise<RunStatus> {
  const r = await q.query(`SELECT status FROM ${q.dialect.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
  return q.dialect.readText(r.rows[0]!.status) as RunStatus;
}

/** An `erasing` person or a `purging`/`purged` organization refuses the birth (I3), nothing written. */
export function refuseMarked(orgId: string, marks: OwnerMarks, subjectId: string | undefined): void {
  if (marks.person?.state === 'erasing') throw new RunOwnerDeletedError(orgId, subjectId!, 'erasing');
  if (marks.organization && marks.organization.status !== 'active') throw new RunOwnerDeletedError(orgId, '', marks.organization.status);
}

// ── the domain ───────────────────────────────────────────────────────────────────────────────────

export function sqlAdmission(engine: SqlEngine, keys: KeyRing): AdmissionImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);

  /** The limit columns of a `run_details` row (absent when NULL). */
  function limitsOfRow(x: Row): RunLimitColumns {
    const out: Record<string, unknown> = {};
    for (const [c, f, kind] of LIMIT_COLUMNS) {
      const v = x[c];
      if (v === null || v === undefined) continue;
      out[f] = kind === 'money' ? Number(d.readMoney(v)) : kind === 'int' ? d.readInt(v) : kind === 'bool' ? d.readBool(v) : kind === 'json' ? readJson(v) : d.readText(v);
    }
    return out as RunLimitColumns;
  }

  /** The run_details upsert that fills only the columns still NULL; its insert sets `created_at`. */
  async function upsertDetails(tx: SqlTx, orgId: string, runId: string, cols: Record<string, unknown>): Promise<void> {
    const names = Object.keys(cols);
    const insert = () => firstWinsInsert(tx, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values: { ...cols, created_at: STORE_NOW } });
    if (!names.length) return later(tx, insert(), whicheverItWas); // nothing to fill: whether the row was there decides nothing
    if ((await insert()) === 'inserted') return;
    const params: unknown[] = [];
    const sets = names.map((c) => { if (cols[c] === STORE_NOW) return `${d.id(c)} = COALESCE(${d.id(c)}, ${d.storeNow})`; params.push(cols[c] === undefined ? null : typeof cols[c] === 'boolean' ? d.bindBool(cols[c] as boolean) : typeof cols[c] === 'bigint' ? d.bindInt(cols[c] as bigint) : cols[c]); return `${d.id(c)} = COALESCE(${d.id(c)}, $${params.length})`; });
    const u = await tx.query(`UPDATE ${t('run_details')} SET ${sets.join(', ')} WHERE org_id = $${params.length + 1} AND run_id = $${params.length + 2}`, [...params, orgId, runId]);
    // The row was there and is not: a retention pass deleted it as an orphan (cancel/sql.ts `deleteOrphansIn`) while this waited.
    if (u.rowCount === 0) await insert();
  }

  function detailCols(p: AdmitPlan, insertsRun: boolean): Record<string, unknown> {
    const c: Record<string, unknown> = {};
    for (const [col, v] of p.limits) c[col] = col === 'max_cost_usd' ? d.bindMoney(v as never) : v;
    // `recorded_at` (§4.2 Limits columns: "All limit columns are written by the admission transaction"): the store's clock, with the limits.
    if (p.limits.length) c.recorded_at = STORE_NOW;
    if (insertsRun) {
      if (p.actor !== undefined) c.actor = p.actor;
      if (p.starter !== undefined) c.starter = p.starter;
      if (p.workKey !== undefined) { c.work_key = p.workKey; c.work_key_hash = d.bindBytes(p.workKeyHash!); }
      if (p.workScope !== undefined) { c.work_scope = p.workScope; c.work_scope_kind = p.workScopeKind ?? null; }
      if (p.inputHash) { c.input_hash = d.bindBytes(p.inputHash.hash); c.input_hash_form = p.inputHash.form; }
    }
    // "a workflow run's input fingerprint": filled where NULL by this same upsert (first wins), on a new or an existing row.
    if (p.wfInputHash) c.wf_input_hash = d.bindBytes(p.wfInputHash);
    return c;
  }

  /** The fingerprint read back under the run's lock: another hash refuses, and the whole admission rolls back (PL56i, W14). */
  async function fingerprintIn(tx: SqlTx, orgId: string, p: AdmitPlan): Promise<void> {
    if (!p.wfInputHash) return;
    const r = await tx.query(`SELECT wf_input_hash FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
    refuseOtherInput(p.runId, d.readBytes(r.rows[0]?.wf_input_hash), p.wfInputHash);
  }

  /** The thread step: insert, or read `FOR UPDATE` (`FOR SHARE` for a sub-agent); not `live` refuses; the owner rule. */
  async function threadStep(tx: SqlTx, orgId: string, p: AdmitPlan, acting: Caller): Promise<string | undefined> {
    const key = { org_id: orgId, thread_id: p.threadId! };
    const mode = p.threadAccess === 'sub_agent' ? 'shared' : 'exclusive';
    let row = await lockedRead(tx, { table: 'threads', key, mode, columns: ['state', 'owner_kind', 'owner_subject_id'] });
    if (!row) {
      const owner = acting.kind === 'user' ? { owner_kind: 'user', owner_subject_id: acting.id } : { owner_kind: acting.kind === 'staff' ? 'staff' : 'anonymous', owner_subject_id: null };
      const won = await firstWinsInsert(tx, { table: 'threads', key, values: {
        state: 'live', ...owner, owner_backfilled: false, owner_underivable: false, owner_assigned: false, incarnation: randomUUID(),
        created_at: STORE_NOW, updated_at: STORE_NOW, last_activity_at: STORE_NOW,
      } });
      if (won === 'inserted') return undefined;
      row = await lockedRead(tx, { table: 'threads', key, mode, columns: ['state', 'owner_kind', 'owner_subject_id'] });
    }
    const state = d.readText(row!.state)!;
    if (state !== 'live') throw new ThreadNotLiveError(p.threadId!, state);
    const decision = threadOwnerDecision(p.threadId!, { ownerKind: d.readText(row!.owner_kind)!, subjectId: d.readText(row!.owner_subject_id) }, acting);
    if (decision.write && mode === 'exclusive') {
      // The claim of an anonymous row moves `updated_at` (§3b.1), as today's ownerless record takes its owner (AM:1043).
      const w = decision.write;
      await tx.query(
        `UPDATE ${t('threads')} SET owner_kind = $1, owner_subject_id = $2, updated_at = ${d.storeNow}${w.flags ? `, owner_backfilled = $5, owner_underivable = $5` : ''} WHERE org_id = $3 AND thread_id = $4 AND owner_kind = 'anonymous'`,
        [w.ownerKind, w.subjectId, orgId, p.threadId, ...(w.flags ? [d.bindBool(true)] : [])],
      );
    }
    return decision.threadUser;
  }

  return {
    admit(orgId, p) {
      return engine.transaction(async (tx): Promise<Admitted> => {
        // (1) the caller's lock: the first write.
        if (p.lock && (await takeHoldIn(tx, orgId, { runId: p.runId, kind: 'lock' }, p.lock)) === 'held') {
          throw new RunBusyError(runBusyMessage(`run '${p.runId}' is already running — it is locked by another process`), { runId: p.runId, atLockAcquisition: true });
        }
        // (2) the owner's marks.
        const subjectId = p.caller.kind === 'user' ? p.caller.id : undefined;
        const marks = await readOwnerMarksIn(tx, orgId, subjectId);
        refuseMarked(orgId, marks, subjectId);
        // (3) a delegated child: the parent's row, shared, first; a parent with a final ending refuses (W2). A parent with no
        // row may have been deleted (a sweep, an erasure) under the execution that starts this child: asked at its birth.
        let parentGone = false;
        if (p.parentRunId !== null && DELEGATED.has(p.startedBy)) {
          const parent = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: p.parentRunId }, mode: 'shared', columns: ['canceled_at', 'outcome'] });
          if (parent && (canceledRow(parent.canceled_at, d.readText(parent.outcome)) || d.readText(parent.outcome) === 'completed')) throw new RunParentEndedError(p.runId, p.parentRunId);
          parentGone = !parent;
        }
        // (3') A TASK'S ADMISSION (PL56e; plan A4 "record a background call's task spec and start the task"): the launcher's
        // `runs` row shared, then its `tool_calls` row share-locked to commit while `task_condemned_at` is read; a condemned
        // task is refused before its row (today `assertNotCompensated` under the task's id). The condemnation takes the same
        // two rows in the same order, then the task's row. A CONDEMNED LAUNCHER RUN (`compensated_at`, read under the same
        // share lock that "unwind a run"'s condemnation takes exclusive) starts no task: refused before its row, so a
        // condemnation racing the birth either refuses it here or finds the born task's launcher row and condemns it.
        if (p.startedBy === 'task' && p.parentRunId !== null && p.parentCallId !== null) {
          const launcherRun = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: p.parentRunId }, mode: 'shared', columns: ['compensated_at'] });
          if (launcherRun && launcherRun.compensated_at !== null && launcherRun.compensated_at !== undefined) throw new CompensatedRunError(p.runId);
          const launcher = await lockedRead(tx, { table: 'tool_calls', key: { org_id: orgId, run_id: p.parentRunId, tool_call_id: p.parentCallId }, mode: 'shared', columns: ['task_condemned_at'] });
          if (launcher && launcher.task_condemned_at !== null && launcher.task_condemned_at !== undefined) throw new CompensatedRunError(p.runId);
        }
        // (4) the run's row, then THE TOMBSTONE CHECK (a plain read) on what it found.
        const runKey = { org_id: orgId, run_id: p.runId };
        for (;;) {
          // Sent together, run in this order: the tombstones are read once the row's lock is held.
          const [r, tombs] = await Promise.all([
            lockedRead(tx, { table: 'runs', key: runKey, mode: 'exclusive', columns: RUN_COLS }),
            tombstoneCheckIn(tx, keys, orgId, p.runId, marks.organization?.adoptedRoot ?? false),
          ]);
          const row = r ? runRowOf(d, r) : undefined;
          const tomb = tombstoneAnswer(p.runId, tombs, row !== undefined, p.again);
          if (!row) {
            // A CHILD IS NEVER BORN UNDER A DELETED PARENT: its parent's own tombstone refuses it, as it refuses the parent.
            if (parentGone) tombstoneAnswer(p.parentRunId!, await tombstoneCheckIn(tx, keys, orgId, p.parentRunId!, marks.organization?.adoptedRoot ?? false), false, false);
            if (tomb.deleteOwn) {
              const digests = runDigestsOf(keys, orgId, p.runId);
              for (const g of digests) tx.locks.note('run_tombstones', [orgId, g.toString('hex')], 'exclusive');
              await tx.query(`DELETE FROM ${t('run_tombstones')} WHERE org_id = $1 AND run_digest IN (${digests.map((_, i) => `$${i + 2}`).join(', ')}) AND kind = 'swept'`, [orgId, ...digests.map((g) => d.bindBytes(g))]);
            }
            const won = await firstWinsInsert(tx, { table: 'runs', key: runKey, values: { ...newRunValues(tx, {
              kind: p.kind, startedBy: p.startedBy, entityName: p.entityName, parentRunId: p.parentRunId, parentCallId: p.parentCallId,
              requestRootId: p.requestRootId ?? p.runId, familyRootId: p.familyRootId ?? p.runId, caller: p.caller, threadId: p.threadId,
              outcome: p.writesOutcome ? 'running' : null, admitted: true, epoch: 1, executor: p.executor,
            }), ...(p.call && !p.executor ? { holder_process_id: p.call.processId ?? null, holder_hold_id: p.call.holdId } : {}) } });
            if (won === 'existed') continue; // another admission won: entered as the run it made
            let acting = p.caller;
            if (p.threadId !== null) {
              const threadUser = await threadStep(tx, orgId, p, acting);
              // Staff starting a NEW run on a user's thread acts for that user (`run.ts` admitAgentEntry).
              if (threadUser !== undefined && acting.kind === 'staff') {
                acting = ownerOfRow(orgId, 'user', threadUser);
                await tx.query(`UPDATE ${t('runs')} SET owner_kind = 'user', subject_id = $1, last_activity_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3`, [threadUser, orgId, p.runId]);
              }
            }
            await upsertDetails(tx, orgId, p.runId, detailCols(p, true));
            await fingerprintIn(tx, orgId, p);
            if ((p.requestRootId ?? p.runId) === p.runId) {
              const zero = d.bindInt(0);
              await later(tx, firstWinsInsert(tx, { table: 'request_totals', key: { org_id: orgId, request_root_id: p.runId }, values: { total_tokens: zero, cost_usd: d.bindMoney(nanoToMoney(0n)), succeeded_tool_calls: zero, seats: zero, slot_version: zero } }), whicheverItWas);
            }
            const status = await statusIn(tx, orgId, p.runId);
            await moveRunCountIn(tx, orgId, p.runId, undefined, status);
            await recordRunChangeIn(tx, orgId, p.runId);
            return { outcome: 'born', acting, attemptEpoch: 1, status, ...(tomb.deleteOwn ? { ranAgain: 'deleted' as const } : tomb.passedRoot ? { ranAgain: 'passed' as const } : {}) };
          }
          // The run exists: it acts for its recorded owner; a caller who may not act on it is refused.
          const owner = ownerOfRow(orgId, row.ownerKind, row.subjectId);
          if (decideRunAccess({ state: 'owned', owner, kind: 'other', recorded: true }, p.caller) === 'deny') throw runOwnerRefusal(p.runId, owner, p.caller);
          // A run with a final ending (`entersFinal`: a workflow run's, a canceled network run's, or a cancel flag over an outcome that does not say `canceled`) is entered without a write of the run (W12). The caller's lock taken
          // at (1) is given back in this transaction (ruling (b), decision 13): today's entry takes the lock, replays
          // the ended run and releases the lock in its `finally` (`registry.ts` runWorkflow), so after the entry
          // the lock is free; it never stays until its life ends.
          if (entersFinal(p.kind, row)) {
            await fingerprintIn(tx, orgId, p);
            if (p.lock) await releaseLockIn(tx, orgId, p.runId, p.lock.token);
            return { outcome: 'final', acting: owner, attemptEpoch: row.epoch, status: row.status };
          }
          // A WORKFLOW RUN ANOTHER CALL EXECUTES is not entered: nothing is written (the caller asks whether that call lives).
          if (p.call && row.execStatus === null && row.holdId !== null && row.holdId !== p.call.over) throw new RunHeldError(p.runId, { ...(row.processId !== null ? { processId: row.processId } : {}), holdId: row.holdId });
          // The write-ahead `running` of this attempt (today's `runStarted`): its time, its attempt's start, no error.
          // THE FINAL ENDING stays whole: a recorded `canceled` or `completed` is never replaced (the entry of a finished
          // run replays it). Each CASE reads `outcome`, which is the same ending before and after the first assignment
          // alike (MySQL assigns left to right), so every column agrees.
          // WHAT THE PREVIOUS ENDING LEFT GOES WITH IT: a run that is `running` again has not ended (`ended_at`: retention would
          // take the executing run as an ended one), and its next ending has its own completion notice to deliver. What was
          // counted stays (`counted_*`: a run counts once, a later ending moves it), and so do its scores' and steps' records.
          const keep = (col: string, v: string) => `${col} = CASE WHEN outcome IN ('canceled', 'completed') THEN ${col} ELSE ${v} END`;
          const outcomeSet = p.writesOutcome
            ? `, ${keep('outcome', "'running'")}, ${keep('outcome_at', d.storeNow)}, ${keep('outcome_attempt', d.storeNow)}, ${keep('outcome_error', 'NULL')}${row.admitted ? `, ${keep('ended_at', 'NULL')}, ${keep('completion_delivered_at', 'NULL')}` : ''}`
            : '';
          const params: unknown[] = [orgId, p.runId, d.bindInt(row.epoch)];
          let extra = '';
          if (!row.admitted) {
            // A birth record admitted: `admitted_at` set and `ended_at` cleared in one statement; `kind` once; a supplied parent.
            params.push(p.kind, p.entityName, p.threadId);
            extra = `, admitted_at = ${d.storeNow}, ended_at = NULL, kind = COALESCE(kind, $4), entity_name = COALESCE(entity_name, $5), thread_id = COALESCE(thread_id, $6)`;
            if (p.parentRunId !== null) {
              params.push(p.parentRunId, p.parentCallId, p.requestRootId ?? p.parentRunId, p.familyRootId ?? p.parentRunId);
              extra += ', parent_run_id = $7, parent_call_id = $8, request_root_id = $9, family_root_id = $10';
            }
          }
          // A FAILED RUN RUNS AGAIN while its ending is still owed (executing.ts): nothing is owed any more. Its holder's own attempt
          // keeps the record, `running` again; another caller's drops it, or a sweep would close, or continue, a run that caller works on.
          // A FAILED OR PAUSED WORKFLOW RUN RUNS AGAIN: its status goes, and reads as a run's first attempt does while it executes:
          // none until it waits or ends. The pause's 1 comes off the suspension (`waiting_children` is not its part).
          const again = p.writesOutcome && (row.wfStatus === 'failed' || row.wfStatus === 'paused');
          if (again) extra += ', wf_status = NULL, wf_step_id = NULL';
          if (again && row.wfStatus === 'paused') extra += ', suspended_count = CASE WHEN suspended_count > waiting_children THEN suspended_count - 1 ELSE suspended_count END';
          const own = p.writesOutcome && !row.canceled && row.outcome === 'failed' ? executingHere(row.holdId) : undefined;
          if (own) own.ranAgain = true;
          const owed = p.writesOutcome && row.execStatus === 'ending' && !row.canceled && row.outcome === 'failed';
          if (owed && own) extra += `, completion_owed_at = NULL, exec_status = 'running'`;
          else if (owed) {
            params.push(d.bindBool(false));
            const no = `$${params.length}`;
            if (p.executor) {
              // A detached start that enters it: its own record takes the place of the one that is dropped.
              params.push(p.executor.processId, p.executor.holdId, d.bindInt(p.executor.eventsFromSeq));
              const n = params.length;
              extra += `, holder_process_id = $${n - 2}, holder_hold_id = $${n - 1}, completion_owed_at = NULL, parked_reason = NULL, awaits_call_id = NULL, awaits_asks = NULL, `
                + `events_from_seq = $${n}, exec_last_holder = NULL, awaits_person = ${d.boolParam(no)}, awaits_woken = ${d.boolParam(no)}, exec_at = ${d.storeNow}, exec_status = 'running'`;
            } else extra += `, ${noExecutor(d, no)}`;
          } else if (p.executor) {
            // A detached start entering a row another caller bore: its executor's record where the row has none. `exec_status`
            // last: MySQL assigns left to right, and every CASE tests it.
            const free = (col: string, v: unknown) => { params.push(v); return `, ${col} = CASE WHEN exec_status IS NULL THEN $${params.length} ELSE ${col} END`; };
            extra += free('holder_process_id', p.executor.processId) + free('holder_hold_id', p.executor.holdId) + free('events_from_seq', d.bindInt(p.executor.eventsFromSeq))
              + `, exec_at = CASE WHEN exec_status IS NULL THEN ${d.storeNow} ELSE exec_at END, exec_status = COALESCE(exec_status, 'running')`;
          }
          if (p.call && !p.executor && row.execStatus === null) {
            params.push(p.call.processId ?? null, p.call.holdId);
            extra += `, holder_process_id = $${params.length - 1}, holder_hold_id = $${params.length}`;
          }
          tx.locks.note('runs', [orgId, p.runId], 'exclusive');
          const u = await tx.query(`UPDATE ${t('runs')} SET attempt_epoch = attempt_epoch + 1, last_activity_at = ${d.storeNow}${outcomeSet}${extra} WHERE org_id = $1 AND run_id = $2 AND attempt_epoch = $3`, params);
          if (u.rowCount !== 1) throw new TypeError('@gnldev/durable: the run row changed under its lock');
          // A FAILED WORKFLOW RUN STARTED AGAIN gives its unfinished steps their attempts back (`retry`), whoever starts it. Only here:
          // a run a crash, a wait or a pause left has not failed. A step whose fallback began keeps its count: the fallback stays the way.
          if (row.kind === 'workflow' && row.outcome === 'failed' && p.writesOutcome && !row.canceled) {
            tx.locks.note('steps', [orgId, 'run', p.runId], 'exclusive');
            await tx.query(`UPDATE ${t('steps')} SET attempts = 0 WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'workflow' AND payload IS NULL AND fallback_step_key IS NULL AND attempts > 0`, [orgId, p.runId]);
          }
          if (p.threadId !== null) await threadStep(tx, orgId, p, owner);
          await upsertDetails(tx, orgId, p.runId, detailCols(p, false));
          await fingerprintIn(tx, orgId, p);
          if (!row.admitted && p.parentRunId === null) {
            const r2 = await tx.query(`SELECT request_root_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
            if (d.readText(r2.rows[0]!.request_root_id) === p.runId) {
              const zero = d.bindInt(0);
              await later(tx, firstWinsInsert(tx, { table: 'request_totals', key: { org_id: orgId, request_root_id: p.runId }, values: { total_tokens: zero, cost_usd: d.bindMoney(nanoToMoney(0n)), succeeded_tool_calls: zero, seats: zero, slot_version: zero } }), whicheverItWas);
            }
          }
          const status = await statusIn(tx, orgId, p.runId);
          // A failed run entered again over an open question of its own waits again, and its question is listed again.
          if ((row.status === 'suspended') !== (status === 'suspended')) await relistIn(tx, orgId, p.runId, status === 'suspended');
          await moveRunCountIn(tx, orgId, p.runId, row.status, status);
          await recordRunChangeIn(tx, orgId, p.runId);
          return { outcome: row.admitted ? 'entered' : 'admitted', acting: owner, attemptEpoch: row.epoch + 1, status, priorOutcome: row.outcome, ...(tomb.passedRoot ? { ranAgain: 'passed' as const } : {}) };
        }
      }, { label: 'admitRun' });
    },

    async birth(orgId, runId, caller, gate, executor): Promise<Birth> {
      // (1) A plain read: present → nothing is written.
      const seen = await engine.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      if (seen.rows.length) return { outcome: 'existed' };
      // (2) THE BIRTH: the run-id gate, then one transaction.
      if (gate) await gate(runId);
      return engine.transaction(async (tx): Promise<Birth> => {
        const subjectId = caller.kind === 'user' ? caller.id : undefined;
        const marks = await readOwnerMarksIn(tx, orgId, subjectId);
        refuseMarked(orgId, marks, subjectId);
        tombstoneAnswer(runId, await tombstoneCheckIn(tx, keys, orgId, runId, marks.organization?.adoptedRoot ?? false), false, false);
        const won = await firstWinsInsert(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: newRunValues(tx, {
          kind: null, startedBy: startedByOfId(runId), entityName: null, parentRunId: null, parentCallId: null, requestRootId: runId, familyRootId: runId,
          caller, threadId: null, outcome: null, admitted: false, epoch: 0, executor,
        }) });
        if (won === 'existed') {
          const r = await tx.query(`SELECT owner_kind, subject_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          const owner = ownerOfRow(orgId, d.readText(r.rows[0]!.owner_kind)!, d.readText(r.rows[0]!.subject_id));
          if (decideRunAccess({ state: 'owned', owner, kind: 'other', recorded: true }, caller) === 'deny') throw runOwnerRefusal(runId, owner, caller);
          return { outcome: 'lost', owner };
        }
        await moveRunCountIn(tx, orgId, runId, undefined, 'pending');
        await recordRunChangeIn(tx, orgId, runId);
        return { outcome: 'born', owner: ownerOfRow(orgId, ownerColumns(caller).owner_kind, ownerColumns(caller).subject_id) };
      }, { label: 'birthIfMissing' });
    },

    async takeHold(orgId, h, take, takeover) {
      // A free hold is one insert, on its own where the dialect's first-wins insert is one statement; a row in the way
      // is judged in a transaction.
      if (d.firstWins === 'on-conflict' && typeof takeover !== 'object') {
        if ((await engine.transaction((tx) => insertHoldIn(tx, orgId, h, take), { label: 'takeHold', single: true })) === 'inserted') return 'taken';
        if (takeover === 'never') return 'held';
      }
      return engine.transaction((tx) => takeHoldIn(tx, orgId, h, take, takeover), { label: 'takeHold' });
    },
    async releaseHold(orgId, h, token) {
      const u: any = await engine.transaction((tx) => {
        tx.locks.note('run_holds', [orgId, h.runId, h.kind, slotOf(h)], 'exclusive');
        return tx.query(`DELETE FROM ${t('run_holds')} WHERE org_id = $1 AND run_id = $2 AND kind = $3 AND holder_slot = $4 AND token = $5`, [orgId, h.runId, h.kind, slotOf(h), token]);
      }, { label: 'releaseHold', single: true });
      return u.rowCount === 1;
    },
    async renewHold(orgId, h, token, ttlMs) {
      const u: any = await engine.transaction((tx) => {
        tx.locks.note('run_holds', [orgId, h.runId, h.kind, slotOf(h)], 'exclusive');
        return tx.query(`UPDATE ${t('run_holds')} SET expires_at = ${d.plusMs(d.storeNow, String(ttlMs))} WHERE org_id = $1 AND run_id = $2 AND kind = $3 AND holder_slot = $4 AND token = $5`, [orgId, h.runId, h.kind, slotOf(h), token]);
      }, { label: 'renewHold', single: true });
      return u.rowCount === 1;
    },
    async readHold(orgId, h) {
      const r = await engine.query(`SELECT owner, token, hold_id, process_id, ${d.exactTimeRead('acquired_at')} AS acquired_at, ${d.exactTimeRead('expires_at')} AS expires_at FROM ${t('run_holds')} WHERE org_id = $1 AND run_id = $2 AND kind = $3 AND holder_slot = $4`, [orgId, h.runId, h.kind, slotOf(h)]);
      const x = r.rows[0];
      if (!x) return undefined;
      const holdId = d.readText(x.hold_id);
      const processId = d.readText(x.process_id);
      return { owner: d.readText(x.owner)!, token: d.readText(x.token)!, ...(holdId !== null ? { holdId } : {}), ...(processId !== null ? { processId } : {}), acquiredAt: d.readTime(x.acquired_at)!, expiresAt: d.readTime(x.expires_at)! };
    },
    async hostHolds(orgId) {
      const cols = `org_id, run_id, owner, token, process_id, ${d.exactTimeRead('acquired_at')} AS acquired_at, ${d.exactTimeRead('expires_at')} AS expires_at`;
      const r = orgId === undefined
        ? await engine.query(`SELECT ${cols} FROM ${t('run_holds')} WHERE ${d.id('kind')} = 'host' ORDER BY org_id, run_id, holder_slot`)
        : await engine.query(`SELECT ${cols} FROM ${t('run_holds')} WHERE org_id = $1 AND ${d.id('kind')} = 'host' ORDER BY org_id, run_id, holder_slot`, [orgId]);
      return r.rows.map((x) => ({
        orgId: d.readText(x.org_id)!, runId: d.readText(x.run_id)!, processId: d.readText(x.process_id)!, owner: d.readText(x.owner)!, token: d.readText(x.token)!,
        acquiredAt: d.readTime(x.acquired_at)!, expiresAt: d.readTime(x.expires_at)!,
      }));
    },

    async recordModelChoice(orgId, runId, spec) {
      const u: any = await engine.transaction((tx) => {
        tx.locks.note('run_details', [orgId, runId], 'exclusive');
        return tx.query(`UPDATE ${t('run_details')} SET model_config = $1 WHERE org_id = $2 AND run_id = $3 AND model_config IS NULL`, [JSON.stringify({ spec }), orgId, runId]);
      }, { label: 'recordModelChoice' });
      return u.rowCount === 1 ? 'written' : 'kept';
    },
    async readModelChoice(orgId, runId) {
      const r = await engine.query(`SELECT ${d.jsonRead('model_config')} FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const v = readJson(r.rows[0]?.model_config) as { spec?: unknown } | undefined;
      return typeof v?.spec === 'string' ? v.spec : undefined;
    },

    async listRuns(orgId, l: ListPlan): Promise<RunListPage> {
      const params: unknown[] = [orgId];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      const where = ['org_id = $1'];
      for (const person of l.persons) where.push(`owner_kind = 'user' AND subject_id = ${p(person)}`);
      if (l.agent !== undefined) where.push(`entity_name = ${p(l.agent)} AND kind = 'agent'`);
      if (l.status !== undefined) where.push(`status = ${p(l.status)}`);
      const cmp = l.order === 'desc' ? '<' : '>';
      if (l.after) {
        const at = d.exactTimeBind(p(d.bindTime(l.after.createdAt)));
        where.push(`(created_at ${cmp} ${at} OR (created_at = ${at} AND run_id ${cmp} ${p(l.after.runId)}))`);
      }
      const dir = l.order === 'desc' ? 'DESC' : 'ASC';
      const lim = l.limit === undefined ? '' : ` LIMIT ${l.limit + 1}`;
      const r = await engine.query(
        `SELECT run_id, status, kind, entity_name, owner_kind, subject_id, thread_id, parent_run_id, admitted_at, ${d.exactTimeRead('created_at')} AS created_at FROM ${t('runs')} WHERE ${where.join(' AND ')} ORDER BY created_at ${dir}, run_id ${dir}${lim}`,
        params,
      );
      const rows = r.rows.map((x): RunListItem => {
        const opt = (k: string) => d.readText(x[k]);
        return {
          runId: opt('run_id')!, status: opt('status') as RunStatus, ...(opt('kind') !== null ? { kind: opt('kind') as RunKind } : {}),
          ...(opt('entity_name') !== null ? { entityName: opt('entity_name')! } : {}), ownerKind: opt('owner_kind') as RunListItem['ownerKind'],
          ...(opt('subject_id') !== null ? { subjectId: opt('subject_id')! } : {}), ...(opt('thread_id') !== null ? { threadId: opt('thread_id')! } : {}),
          ...(opt('parent_run_id') !== null ? { parentRunId: opt('parent_run_id')! } : {}), createdAt: d.readTime(x.created_at)!, admitted: x.admitted_at !== null && x.admitted_at !== undefined,
        };
      });
      const more = l.limit !== undefined && rows.length > l.limit;
      const items = more ? rows.slice(0, l.limit) : rows;
      const last = items[items.length - 1];
      return { items, ...(more && last ? { next: { createdAt: last.createdAt, runId: last.runId } } : {}) };
    },

    async readOwnerRow(orgId, runId): Promise<OwnerRow | undefined> {
      const r = await engine.query(
        `SELECT r.owner_kind, r.subject_id, r.thread_id, r.kind, r.entity_name, r.parent_run_id, r.owner_recorded, r.wf_status, r.admitted_at, r.attempt_epoch, r.outcome, r.canceled_at, `
        + `x.org_id AS has_details, x.actor, x.starter, x.origin, ${d.jsonRead('input', 'x')}, ${d.jsonRead('memory_layout', 'x')}, x.input_hash, x.input_hash_form, x.wf_input_hash, x.work_key, x.work_scope, x.work_scope_kind, ${d.exactTimeRead('x.input_at')} AS input_at, `
        + LIMIT_COLUMNS.map(([c]) => (c === 'side_effect_duplicates' ? d.jsonRead(c, 'x') : `x.${d.id(c)}`)).join(', ') + ' '
        + `FROM ${t('runs')} r LEFT JOIN ${t('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id WHERE r.org_id = $1 AND r.run_id = $2`,
        [orgId, runId],
      );
      const x = r.rows[0];
      if (!x) return undefined;
      // The frozen input is an opaque payload: the payload codec (PL132); it is frozen when its column is not NULL.
      const frozenInput = d.readText(x.input);
      const input = payloadOrAbsent(frozenInput) as FrozenRequest['input'];
      const txt = (k: string) => d.readText(x[k]);
      const inputAt = d.readTime(x.input_at);
      const inputHash = d.readBytes(x.input_hash);
      const wfInputHash = d.readBytes(x.wf_input_hash);
      const frozen: FrozenRequest = {
        ...(txt('actor') !== null ? { actor: txt('actor')! } : {}), ...(txt('starter') !== null ? { starter: txt('starter')! } : {}),
        ...(txt('origin') !== null ? { origin: txt('origin') as 'host' | 'door' } : {}), hasInput: frozenInput !== null && frozenInput !== undefined, ownerRecorded: d.readBool(x.owner_recorded)!,
        ...(input !== undefined ? { input } : {}), ...(inputHash ? { inputHash, ...(txt('input_hash_form') !== null ? { inputHashForm: txt('input_hash_form')! } : {}) } : {}), ...(txt('kind') !== null ? { kind: txt('kind') as RunKind } : {}),
        ...(txt('wf_status') !== null ? { wfStatus: txt('wf_status')! } : {}),
        ...(wfInputHash ? { wfInputHash: Buffer.from(wfInputHash).toString('hex') } : {}),
      };
      const limits = limitsOfRow(x);
      const memoryLayout = readJson(x.memory_layout);
      return {
        ...(Object.keys(limits).length ? { limits } : {}), ...(memoryLayout !== undefined && memoryLayout !== null ? { memoryLayout } : {}),
        admitted: x.admitted_at !== null && x.admitted_at !== undefined, carried: d.readInt(x.attempt_epoch) === 0, outcome: txt('outcome'), canceled: canceledRow(x.canceled_at, txt('outcome')), ownerKind: txt('owner_kind')!, subjectId: txt('subject_id'), threadId: txt('thread_id'), kind: txt('kind') as RunKind | null, entityName: txt('entity_name'),
        parentRunId: txt('parent_run_id'), frozen, workKey: txt('work_key'), workScope: txt('work_scope'), workScopeKind: txt('work_scope_kind'),
        inputHashForm: txt('input_hash_form'), inputAtMs: inputAt ? displayMillis(inputAt) : null,
      };
    },

    async readLimits(orgId, runId): Promise<RunLimitColumns | undefined> {
      const cols = LIMIT_COLUMNS.map(([c]) => (c === 'side_effect_duplicates' ? d.jsonRead(c) : d.id(c)));
      const r = await engine.query(`SELECT ${cols.join(', ')} FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      return x ? limitsOfRow(x) : undefined;
    },

    /** "write a run's limits": one conditional UPDATE under the row's lock; 0 rows is a stale version, or no row. */
    writeLimits: (orgId, runId, cols, source, expected) => engine.transaction(async (tx): Promise<LimitsWrite> => {
      tx.locks.note('run_details', [orgId, runId], 'exclusive');
      const params: unknown[] = [];
      const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
      const sets = cols.map(([c, v]) => `${d.id(c)} = ${bind(v === null ? null : c === 'max_cost_usd' ? d.bindMoney(v as never) : typeof v === 'bigint' ? d.bindInt(v) : typeof v === 'boolean' ? d.bindBool(v) : v)}`);
      const next = (expected ?? 0n) + 1n;
      sets.push(`limits_source = ${bind(source)}`, `limits_version = ${bind(d.bindInt(next))}`, `recorded_at = ${d.storeNow}`);
      const where = `org_id = ${bind(orgId)} AND run_id = ${bind(runId)} AND ${expected === null ? 'limits_version IS NULL' : `limits_version = ${bind(d.bindInt(expected))}`}`;
      const u: any = await tx.query(`UPDATE ${t('run_details')} SET ${sets.join(', ')} WHERE ${where}`, params);
      if (u.rowCount === 1) return { outcome: 'written', version: Number(next) };
      const there = await tx.query(`SELECT 1 AS there FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      return there.rows.length ? { outcome: 'stale' } : { outcome: 'no-run' };
    }, { label: 'writeRunLimits' }),

    async turnRound(orgId, i): Promise<TurnAnswer> {
      const r = await engine.query(`SELECT state, turn_run_id, turn_parent_run_id, ${d.exactTimeRead('turn_at')} AS turn_at FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`, [orgId, i.threadId]);
      const th = r.rows[0];
      if (!th) throw new ThreadNotLiveError(i.threadId, 'absent');
      const state = d.readText(th.state)!;
      if (state !== 'live') throw new ThreadNotLiveError(i.threadId, state);
      const holder = d.readText(th.turn_run_id);
      const seenAt = d.readTime(th.turn_at);
      if (holder !== i.runId) {
        const parent = d.readText(th.turn_parent_run_id);
        const free = holder === null || (i.judge ? await i.judge.holderFree({ runId: holder, parentRunId: parent }) : await turnHolderFree(orgId, holder, parent));
        if (!free) return { outcome: 'wait', why: 'held' };
        const u: any = await engine.transaction((tx) => {
          tx.locks.note('threads', [orgId, i.threadId], 'exclusive');
          const seen = holder === null ? 'turn_run_id IS NULL AND turn_at IS NULL' : `turn_run_id = $5 AND turn_at = ${d.exactTimeBind('$6')}`;
          return tx.query(
            `UPDATE ${t('threads')} SET turn_run_id = $1, turn_parent_run_id = $2, turn_at = ${d.storeNow} WHERE org_id = $3 AND thread_id = $4 AND state = 'live' AND ${seen}`,
            [i.runId, i.parentRunId, orgId, i.threadId, ...(holder === null ? [] : [holder, d.bindTime(seenAt!)])],
          );
        }, { label: 'takeThreadTurn' });
        if (u.rowCount !== 1) return { outcome: 'wait', why: 'lost' };
      }
      // (4) the thread's other runs (`task:` ids and the continuation itself left out): any executing → wait.
      if (i.judge) {
        const others = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND thread_id = $2 AND run_id <> $3`, [orgId, i.threadId, i.runId]);
        const ids = others.rows.map((x) => d.readText(x.run_id)!); // the `task:` ids are left out by the judge's wrapper (ops.ts)
        return (await i.judge.executing(ids)) ? { outcome: 'wait', why: 'executing' } : { outcome: 'taken' };
      }
      const busy = await engine.query(
        `SELECT 1 AS busy FROM ${t('runs')} WHERE org_id = $1 AND thread_id = $2 AND run_id <> $3 AND run_id NOT LIKE 'task:%' AND exec_status IN ('running', 'ending') LIMIT 1`,
        [orgId, i.threadId, i.runId],
      );
      return busy.rows.length ? { outcome: 'wait', why: 'executing' } : { outcome: 'taken' };
    },
  };

  /**
   * A turn's holder is FREE: erased (no `runs` row, and a tombstone for it or its parent), or not executing with an
   * `outcome` — the write-ahead `running` only once an execution claimed it (`exec_at`): admitted and not yet claimed,
   * it still holds the turn (deferred.ts `turnIsFree`).
   */
  async function turnHolderFree(orgId: string, holder: string, parent: string | null): Promise<boolean> {
    const r = await engine.query(`SELECT outcome, exec_status, CASE WHEN exec_at IS NULL THEN 0 ELSE 1 END AS begun FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, holder]);
    const row = r.rows[0];
    if (!row) {
      const q = { dialect: d, query: engine.query };
      for (const id of [holder, ...(parent ? [parent] : [])]) {
        const c = await tombstoneCheckIn(q, keys, orgId, id, false);
        if (c.own) return true;
      }
      return false;
    }
    const exec = d.readText(row.exec_status);
    const outcome = d.readText(row.outcome);
    return exec !== 'running' && exec !== 'ending' && outcome !== null && (outcome !== 'running' || Number(row.begun) === 1);
  }
}


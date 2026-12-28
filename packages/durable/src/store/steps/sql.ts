// The steps domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: plan
// A5's first slice ("A5a"). Every statement's organization is the one ops.ts resolved from the bound port.
//
// THE LOCK ORDER (R13): the caller's lock row (`run_holds`, kind `lock`) first where a row takes or deletes it; the
// run's `runs` row; the step's `steps` row; `step_late_reports`; `run_events`; `run_waits`; `request_totals`;
// `org_run_counts` in ascending `(status, shard)`; the feed's `run_changes` LAST (P5-12: every statement of these rows
// that updates the run's row is followed by the feed's upsert).
//
// THE STEP'S HOLDER: a step claim's take is holder state (`attempt_epoch = :mine`, the run's row share-locked); its
// renewal and its settle are fenced only by the claim's own token (Y1). The answer and the partial copy are FACTS:
// the run's row `FOR UPDATE` first; the answer first wins on the step's row (`payload IS NULL`, or this attempt's own
// partial copy, PL98f), with no condition on the holder.
//
// The in-transaction parts later slices call inside their own transactions are exported: `writeOutcomeIn` ("write a
// run's outcome", R5's six rules as one statement) and `endingLevel1In` (THE ENDING PACKAGE's level 1 rows of this
// slice: the caller's lock row; THE EXECUTOR'S RECORD OUTLIVES THE ENDING attaches there).
import { FinalEventTakenError, appendRunEventIn, firstWinsInsert, lockedRead, whileRunIs } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { later } from '../sql-dialect/dialect.js';
import { STORE_NOW, displayMillis, type ExactTime } from '../time.js';
import { moveRunCountIn, recordRunChangeIn, takeHoldIn } from '../admission/sql.js';
import { DELEGATED, deriveStatus, canceledRow } from '../admission/rules.js';
import { endingTailIn } from '../endings/package-sql.js';
import { relistIn } from '../tool-calls/sql.js';
import { declaredForHeldAttempt } from './rules.js';
import type { ByCall, RunStatus, StartedBy } from '../admission/types.js';
import type { KeyRing } from '../keys.js';
import { payloadOrAbsent, payloadText, type Money } from '../values.js';
import type { AnswerPlan, ClaimPlan, FailPlan, GatedSpend, ResumePlan, StepsImpl, SuspendPlan, TakeOverPlan } from './ops.js';
import { estimateOf, mergeByOrd, modelStepKey, moneyOfUsd, outcomeErrorValue, parkDelayMs, stepKeyHash, toolEntryKey, toolEntryValue, type CallEntryRow } from './rules.js';
import type { AdoptEventAnswer, AnswerStepAnswer, ChargeEstimateAnswer, ClaimStepAnswer, DueWait, ModelStepRow, OutcomeWrite, PartialCopyAnswer, RunEntry, StepClaim, StepLateReport, WaitKind, WaitRow } from './types.js';

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
class Rollback<T> { constructor(readonly answer: T) {} }
// Opaque payloads (a model step's record, a wait's reason, the outcome's error) through the payload codec (PL132).
const parseJson = (v: unknown): unknown => payloadOrAbsent(v);
const jsonText = (v: unknown): string | null => (v === undefined || v === null ? null : payloadText(v));

/** A time given in milliseconds since the epoch, as the store's own time expression (`p` a bound whole number). */
export function atMs(d: SqlDialect, p: string): string {
  if (d.name === 'sqlite') return p;
  if (d.name === 'postgres') return d.plusMs(`TIMESTAMPTZ 'epoch'`, `${p}::bigint`);
  return d.plusMs(`TIMESTAMP('1970-01-01 00:00:00.000000')`, p);
}

/**
 * The holder columns of `runs` in an UPDATE that ends the call `by` executing a workflow run (admission `ByCall`): emptied where they
 * name that call, and no detached executor's record (`exec_status`) owns them. Nothing without `by`. The hold
 * last: MySQL assigns left to right, and both CASEs test it.
 */
export function callOver(by: ByCall | undefined, bind: (v: unknown) => string): string[] {
  if (by === undefined) return [];
  const mine = bind(by.holdId);
  return (['holder_process_id', 'holder_hold_id'] as const).map((col) => `${col} = CASE WHEN exec_status IS NULL AND holder_hold_id = ${mine} THEN NULL ELSE ${col} END`);
}

/** Takes the call `holdId` off a workflow run's row, where it is the one there. */
export async function leaveCallIn(tx: SqlTx, orgId: string, runId: string, holdId: string): Promise<boolean> {
  tx.locks.note('runs', [orgId, runId], 'exclusive');
  return (await tx.query(`UPDATE ${tx.dialect.table('runs')} SET holder_process_id = NULL, holder_hold_id = NULL WHERE org_id = $1 AND run_id = $2 AND exec_status IS NULL AND holder_hold_id = $3`, [orgId, runId, holdId])).rowCount === 1;
}

// ── the run's row ─────────────────────────────────────────────────────────────────────────────────

export interface StepRun {
  epoch: number; final: boolean; canceled: boolean; outcome: string | null; suspended: number; admitted: boolean; status: RunStatus; nextOrd: number; root: string;
  execStatus: string | null; holderProcessId: string | null; holdId: string | null; suspendSeq: number; startedBy: StartedBy; parentRunId: string | null; awaitsCallId: string | null; awaitsAsks: number | null;
  /** A workflow run (`kind`), and its workflow status as stored. */
  workflow: boolean; wfStatus: string | null;
}
const RUN_COLS = ['attempt_epoch', 'canceled_at', 'outcome', 'suspended_count', 'admitted_at', 'next_ord', 'request_root_id', 'exec_status', 'holder_process_id', 'holder_hold_id', 'suspend_seq', 'started_by', 'parent_run_id', 'awaits_call_id', 'awaits_asks', 'wf_status'];
function runOf(d: SqlDialect, r: Row): StepRun {
  const outcome = d.readText(r.outcome);
  const suspended = d.readInt(r.suspended_count)!;
  const canceled = canceledRow(r.canceled_at, outcome);
  const admitted = r.admitted_at !== null && r.admitted_at !== undefined;
  return {
    epoch: d.readInt(r.attempt_epoch)!, final: canceled || outcome === 'completed', canceled, outcome, suspended, admitted, status: deriveStatus(outcome, suspended, admitted), nextOrd: d.readInt(r.next_ord)!,
    root: d.readText(r.request_root_id)!, execStatus: d.readText(r.exec_status), holderProcessId: d.readText(r.holder_process_id), holdId: d.readText(r.holder_hold_id), suspendSeq: d.readInt(r.suspend_seq)!,
    startedBy: d.readText(r.started_by) as StartedBy, parentRunId: d.readText(r.parent_run_id), awaitsCallId: d.readText(r.awaits_call_id), awaitsAsks: d.readInt(r.awaits_asks),
    workflow: d.readText(r.kind) === 'workflow', wfStatus: d.readText(r.wf_status),
  };
}
/**
 * A WORKFLOW'S SUSPENSION in the run's status (one source of truth: `suspended_count`): a wait of the workflow's current
 * point (`wf_status = 'suspended'`, the wait's `suspend_seq` the run's) counts 1 while it is `waiting`. The transaction
 * that writes such a wait adds it (`by` 1); the one that takes it out of `waiting` (the run going on past it, a cancel,
 * the waker's mark) takes it off (`by` −n). The count never goes below 0; the status count moved and LD8's `listed` with
 * it. The caller holds the run's row exclusive. The status the counts hold the run under after it, when it moved the count.
 */
export async function moveWorkflowSuspensionIn(tx: SqlTx, orgId: string, runId: string, by: number): Promise<RunStatus | undefined> {
  if (by === 0) return undefined;
  const d = tx.dialect;
  const r = await tx.query(`SELECT outcome, suspended_count, waiting_children, admitted_at FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
  const x = r.rows[0];
  if (!x) return undefined;
  const outcome = d.readText(x.outcome);
  const n = d.readInt(x.suspended_count)!;
  const admitted = x.admitted_at !== null && x.admitted_at !== undefined;
  // Never below the waiting children's part (admission/sql.ts `carryWaitIn`): the workflow's own waits are the rest.
  const next = Math.max(d.readInt(x.waiting_children)!, n + by);
  if (next === n) return undefined;
  tx.locks.note('runs', [orgId, runId], 'exclusive');
  await tx.query(`UPDATE ${d.table('runs')} SET suspended_count = $3 WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindInt(next)]);
  const from = deriveStatus(outcome, n, admitted);
  const to = deriveStatus(outcome, next, admitted);
  await moveRunCountIn(tx, orgId, runId, from, to);
  if ((from === 'suspended') !== (to === 'suspended')) await relistIn(tx, orgId, runId, to === 'suspended');
  return to;
}

/**
 * A WORKFLOW RUN LEAVES THE POINT IT STOPPED AT because it ended there (a cancel, a failure): the wait of point `suspendSeq`,
 * still `waiting`, set `to` and taken off the run's suspension; a pause, which has no wait, taken off it. What `moveWorkflowSuspensionIn` answers; undefined for a
 * run at no point. The caller holds the run's row exclusive and writes the new `wf_status`.
 */
export async function leaveWorkflowPointIn(tx: SqlTx, orgId: string, runId: string, at: { readonly wfStatus: string | null; readonly suspendSeq: number }, to: 'canceled' | 'woken'): Promise<RunStatus | undefined> {
  if (at.wfStatus === 'paused') return moveWorkflowSuspensionIn(tx, orgId, runId, -1);
  if (at.wfStatus !== 'suspended') return undefined;
  const d = tx.dialect;
  tx.locks.note('run_waits', [orgId, runId], 'exclusive');
  const left = (await tx.query(`UPDATE ${d.table('run_waits')} SET state = $3 WHERE org_id = $1 AND run_id = $2 AND suspend_seq = $4 AND state = 'waiting'`, [orgId, runId, to, d.bindInt(at.suspendSeq)])).rowCount;
  return moveWorkflowSuspensionIn(tx, orgId, runId, -left);
}

/**
 * A WORKFLOW RUN'S OWN STATUS WITH ITS ENDING, whichever door ran it: the point it was at is left (its wait `woken`, so no
 * waker runs the ended run again) and `wf_status` says the ending, in the ending's transaction, after its outcome was written:
 * the status and the outcome never disagree. The status the counts hold the run under still, its own before the ending (the tail's `from`). A run of
 * another kind is not touched.
 */
export async function workflowEndedIn(tx: SqlTx, orgId: string, runId: string, run: StepRun, ended: 'completed' | 'failed'): Promise<RunStatus> {
  if (!run.workflow) return run.status;
  // The outcome is written: the run reads its ending whatever the point it leaves counted, so the status count has not moved.
  await leaveWorkflowPointIn(tx, orgId, runId, run, 'woken');
  const d = tx.dialect;
  tx.locks.note('runs', [orgId, runId], 'exclusive');
  await tx.query(`UPDATE ${d.table('runs')} SET wf_status = $3, wf_step_id = NULL WHERE org_id = $1 AND run_id = $2`, [orgId, runId, ended]);
  return run.status;
}

/**
 * Whether the run's call `toolCallId` is SETTLED for a parked run (today `callSettled`, `detached.ts:521-526`): its row
 * holds a result (`succeeded`, `denied`, `reflected`, `refused`), or a person's "it did not run". Read shared, after the
 * run's row (runs → tool_calls).
 */
export async function callSettledIn(tx: SqlTx, orgId: string, runId: string, toolCallId: string): Promise<boolean> {
  const d = tx.dialect;
  const r = await tx.query(`SELECT state, attempt, declared_not_done_attempts, ${d.jsonRead('declared_not_done')} FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [orgId, runId, toolCallId]);
  const x = r.rows[0];
  if (!x) return false;
  const state = d.readText(x.state);
  return SETTLED_CALL.has(String(state)) || declaredForHeldAttempt(x.declared_not_done, d.readInt(x.declared_not_done_attempts), d.readInt(x.attempt));
}
const SETTLED_CALL = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused']);

/** Whether another call took the workflow run over from the one that writes (`ByCall`). A detached executor's record says nothing of it. */
export const takenFrom = (run: StepRun, by: ByCall | undefined): boolean => by !== undefined && run.workflow && run.execStatus === null && run.holdId !== by.holdId;

export async function stepRunIn(tx: SqlTx, orgId: string, runId: string, mode: 'shared' | 'exclusive'): Promise<StepRun | undefined> {
  const r = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode, columns: [...RUN_COLS, tx.dialect.id('kind')] });
  return r ? runOf(tx.dialect, r) : undefined;
}

// ── write a run's outcome (R5) ────────────────────────────────────────────────────────────────────

/**
 * "write a run's outcome" (§8; R5's six rules, today `recordRunOutcome`, `outcome.ts:155-210`): ONE statement of its
 * caller's transaction, after that row's `runs` lock; its error fails the caller's transaction (B34). The conditions:
 * an empty outcome is filled; else (1) a fill-only writer yields; (2) a cancel lands only over `running`; (3) an older
 * attempt never replaces a newer one (the standing attempt start, else its `outcome_at`); (4) a newer `outcome_at`
 * stands; (5) a start never buries a cancel; (6) at an equal `outcome_at` a start never replaces an ending.
 * `attemptStart: 'now'` stamps the attempt that starts in this transaction. `extraSet` is set in the same statement.
 * True when it matched (the outcome written).
 */
export async function writeOutcomeIn(
  tx: SqlTx, orgId: string, runId: string, w: Omit<OutcomeWrite, 'attemptStart'> & { attemptStart?: ExactTime | 'now'; by?: ByCall }, extraSet?: (bind: (v: unknown) => string) => string,
): Promise<boolean> {
  const d = tx.dialect;
  const params: unknown[] = [orgId, runId, w.status, w.status === 'failed' && w.error ? payloadText(outcomeErrorValue(w.error)) : null];
  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
  let attempt = 'NULL';
  if (w.attemptStart === 'now') attempt = d.storeNow;
  else if (w.attemptStart) attempt = d.exactTimeBind(bind(d.bindTime(w.attemptStart)));
  // The call that executed a workflow run is over with its ending (admission `RunCall`); a detached executor's record is the ending package's.
  const over = w.status === 'running' ? '' : callOver(w.by, bind).map((x) => `, ${x}`).join('');
  const extra = `${over}${extraSet ? extraSet(bind) : ''}`;
  const cond: string[] = [];
  if (w.fillOnly) cond.push('1 = 0');
  else {
    if (w.notAfterTerminal) cond.push(`outcome = 'running'`);
    if (w.attemptStart) cond.push(`(COALESCE(outcome_attempt, outcome_at) IS NULL OR ${attempt} >= COALESCE(outcome_attempt, outcome_at))`);
    cond.push(`(outcome_at IS NULL OR outcome_at <= ${d.storeNow})`);
    if (w.status === 'running') cond.push(`outcome <> 'canceled'`, `(outcome_at IS NULL OR outcome_at <> ${d.storeNow} OR outcome = 'running')`);
  }
  const u = await tx.query(
    `UPDATE ${d.table('runs')} SET outcome = $3, outcome_at = ${d.storeNow}, outcome_attempt = ${attempt}, outcome_error = $4, last_activity_at = ${d.storeNow}${extra} `
    + `WHERE org_id = $1 AND run_id = $2 AND (outcome IS NULL OR (${cond.join(' AND ')}))`,
    params,
  );
  return u.rowCount === 1;
}

/**
 * THE ENDING PACKAGE, level 1 (W5), its FIRST row in the ending's lock order: the caller's lock row deleted (by its
 * token when the caller holds one). THE EXECUTOR'S RECORD OUTLIVES THE ENDING and the counts are the tail's
 * (endings/package-sql.ts `endingTailIn`), after the run's row lock and the outcome write.
 */
export async function endingLevel1In(tx: SqlTx, orgId: string, runId: string, lockToken?: string): Promise<void> {
  tx.locks.note('run_holds', [orgId, runId, 'lock', ''], 'exclusive');
  const byToken = lockToken === undefined ? '' : ' AND token = $3';
  await later(tx, tx.query(`DELETE FROM ${tx.dialect.table('run_holds')} WHERE org_id = $1 AND run_id = $2 AND kind = 'lock' AND holder_slot = ''${byToken}`, lockToken === undefined ? [orgId, runId] : [orgId, runId, lockToken]), { rows: 'any' }); // a run taken without a lock has none
}

// ── the counters ──────────────────────────────────────────────────────────────────────────────────

/** A spend added to the run's counters (and `model_steps`, `next_ord` when asked), `last_activity_at` in the statement. */
async function addToRunIn(tx: SqlTx, orgId: string, runId: string, s: { input: number; output: number; total: number; cost: Money }, extra: { steps?: number; nextOrd?: number } = {}): Promise<void> {
  const d = tx.dialect;
  const sets = [
    `input_tokens = input_tokens + $3`, `output_tokens = output_tokens + $4`, `total_tokens = total_tokens + $5`, `cost_usd = cost_usd + ${d.moneyBind('$6')}`,
    ...(extra.steps ? ['model_steps = model_steps + 1'] : []), ...(extra.nextOrd !== undefined ? ['next_ord = $7'] : []), `last_activity_at = ${d.storeNow}`,
  ];
  const params: unknown[] = [orgId, runId, d.bindInt(s.input), d.bindInt(s.output), d.bindInt(s.total), d.bindMoney(s.cost)];
  if (extra.nextOrd !== undefined) params.push(d.bindInt(extra.nextOrd));
  await later(tx, tx.query(`UPDATE ${d.table('runs')} SET ${sets.join(', ')} WHERE org_id = $1 AND run_id = $2`, params), { rows: 1 });
}

/** The request's totals moved by a spend (every run of the request, the root included, §4.4). */
async function addToRequestIn(tx: SqlTx, orgId: string, root: string, total: number, cost: Money): Promise<void> {
  if (total === 0 && cost === '0.000000000') return;
  const d = tx.dialect;
  tx.locks.note('request_totals', [orgId, root], 'exclusive');
  // None when the request's root run was deleted under a run of it: its totals went with it.
  await later(tx, tx.query(`UPDATE ${d.table('request_totals')} SET total_tokens = total_tokens + $1, cost_usd = cost_usd + ${d.moneyBind('$2')} WHERE org_id = $3 AND request_root_id = $4`, [d.bindInt(total), d.bindMoney(cost), orgId, root]), { rows: 'any' });
}

const ZERO = { input: 0, output: 0, total: 0, cost: '0.000000000' as Money };

// ── the step's row ────────────────────────────────────────────────────────────────────────────────

interface StepRow { state: string; attempts: number; holdId: string | null; processId: string | null; liveByAge: boolean; record: unknown; partial: boolean; charged: boolean; ord: number | null; answeredHoldId: string | null; eventSeq: number | null; reqHash: Buffer | null }
function stepCols(d: SqlDialect): string[] {
  const live = `CASE WHEN renewed_at IS NOT NULL AND claim_ttl_ms IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`;
  return ['state', 'attempts', 'holder_hold_id', 'holder_process_id', d.jsonRead('payload'), 'partial', 'estimate_charged', 'ord', 'answered_hold_id', 'event_seq', 'req_hash', live];
}
function stepOf(d: SqlDialect, r: Row): StepRow {
  return {
    state: d.readText(r.state)!, attempts: d.readInt(r.attempts)!, holdId: d.readText(r.holder_hold_id), processId: d.readText(r.holder_process_id), liveByAge: Number(r.live) === 1,
    record: parseJson(d.readText(r.payload)), partial: d.readBool(r.partial)!, charged: d.readBool(r.estimate_charged)!, ord: d.readInt(r.ord),
    answeredHoldId: d.readText(r.answered_hold_id), eventSeq: d.readInt(r.event_seq), reqHash: d.readBytes(r.req_hash),
  };
}
const stepKeyOf = (orgId: string, runId: string, step: number) => ({ org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: modelStepKey(step) });
async function stepIn(tx: SqlTx, orgId: string, runId: string, step: number, mode: 'shared' | 'exclusive'): Promise<StepRow | undefined> {
  const r = await lockedRead(tx, { table: 'steps', key: stepKeyOf(orgId, runId, step), mode, columns: stepCols(tx.dialect) });
  return r ? stepOf(tx.dialect, r) : undefined;
}
const WHERE_STEP = `org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key = $3`;

/** A step row inserted with no claim of its own (a write that found no claim row: the claim's columns at rest). */
async function insertBareStepIn(tx: SqlTx, orgId: string, runId: string, step: number): Promise<void> {
  const d = tx.dialect;
  await firstWinsInsert(tx, { table: 'steps', key: stepKeyOf(orgId, runId, step), values: { kind: 'model', state: 'running', claim_started_at: STORE_NOW, attempts: d.bindInt(0), created_at: STORE_NOW, partial: false, estimate_charged: false } });
}

const appendEventIn = async (tx: SqlTx, orgId: string, runId: string, seq: number, payload: string) =>
  firstWinsInsert(tx, { table: 'run_events', key: { org_id: orgId, run_id: runId, seq: tx.dialect.bindInt(seq) }, values: { v: tx.dialect.bindInt(1), payload, created_at: STORE_NOW } });

// ── the domain ────────────────────────────────────────────────────────────────────────────────────

export function sqlSteps(engine: SqlEngine, _keys: KeyRing): StepsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (tx: SqlTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });

  /** A loser's (or a deleted run's) late-report row, first wins on its key; true when this call inserted it. */
  const lateIn = async (q: SqlTx, orgId: string, ownerId: string, stepRunId: string, step: number, claimNo: number, s: GatedSpend): Promise<boolean> => {
    const key = modelStepKey(step);
    return (await firstWinsInsert(q, { table: 'step_late_reports', key: { org_id: orgId, owner_kind: 'run', owner_id: ownerId, step_run_id: stepRunId, step_key_hash: d.bindBytes(stepKeyHash(key)), claim_no: d.bindInt(claimNo) }, values: {
      step_key: key, tokens_in: d.bindInt(s.input), tokens_out: d.bindInt(s.output), cost: d.bindMoney(s.cost), model: s.model, reported_at: STORE_NOW,
    } })) === 'inserted';
  };

  return {
    claim: (orgId, p) => tx('steps.claimModelStep', async (q): Promise<ClaimStepAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' };
      // Refused after a FINAL ENDING (Z4, W9): a running descendant of a canceled run stops here.
      if (run.final) return { outcome: 'ended' };
      const key = stepKeyOf(orgId, p.runId, p.step);
      let row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      const ttl = p.exclusive ? d.bindInt(p.exclusive.ttlMs) : null;
      if (!row) {
        const won = await firstWinsInsert(q, { table: 'steps', key, values: {
          kind: 'model', state: 'running', claim_started_at: STORE_NOW, renewed_at: STORE_NOW, claim_ttl_ms: ttl, holder_process_id: p.processId, holder_hold_id: p.holdId,
          req_hash: p.reqHash ? d.bindBytes(p.reqHash) : null, attempts: d.bindInt(1), created_at: STORE_NOW, partial: false, estimate_charged: false,
        } });
        if (won === 'inserted') return { outcome: 'taken', attempts: 1 };
        row = (await stepIn(q, orgId, p.runId, p.step, 'exclusive'))!;
      }
      // A claim never resets an answered row (audit 2 #14): the step's record is replayed.
      if (row.record !== undefined) return { outcome: 'answered', record: row.record, partial: row.partial };
      if (p.exclusive && row.state === 'running') {
        const claim: StepClaim = { holdId: row.holdId, processId: row.processId, attempts: row.attempts, liveByAge: row.liveByAge };
        if (p.exclusive.isLive ? await p.exclusive.isLive(claim) : claim.liveByAge) return { outcome: 'busy', claim };
      }
      // STALE running (crash), failed (retry), a released claim: taken over the row as read, a NEW token (PF9).
      const params: unknown[] = [orgId, p.runId, modelStepKey(p.step), p.holdId, p.processId, ttl, p.reqHash ? d.bindBytes(p.reqHash) : null, d.bindInt(row.attempts)];
      const u = await q.query(
        `UPDATE ${t('steps')} SET state = 'running', holder_hold_id = $4, holder_process_id = $5, claim_ttl_ms = $6, req_hash = $7, attempts = attempts + 1, claim_started_at = ${d.storeNow}, renewed_at = ${d.storeNow} `
        + `WHERE ${WHERE_STEP} AND attempts = $8 AND payload IS NULL`,
        params,
      );
      if (u.rowCount !== 1) return { outcome: 'busy', claim: { holdId: row.holdId, processId: row.processId, attempts: row.attempts, liveByAge: row.liveByAge } };
      return { outcome: 'taken', attempts: row.attempts + 1 };
    }),

    renew: (orgId, runId, step, holdId) => tx('steps.renewModelStep', async (q) => {
      // Not holder state of the run (Y1): `runs` share-locked first, fenced only by the claim's own token.
      if (!(await stepRunIn(q, orgId, runId, 'shared'))) return 'no-run';
      q.locks.note('steps', Object.values(stepKeyOf(orgId, runId, step)), 'exclusive');
      const u = await q.query(`UPDATE ${t('steps')} SET renewed_at = ${d.storeNow} WHERE ${WHERE_STEP} AND holder_hold_id = $4 AND state = 'running'`, [orgId, runId, modelStepKey(step), holdId]);
      return u.rowCount === 1 ? 'renewed' : 'lost';
    }),

    settle: (orgId, runId, step, holdId, state) => tx('steps.settleModelStep', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'shared'))) return 'no-run';
      q.locks.note('steps', Object.values(stepKeyOf(orgId, runId, step)), 'exclusive');
      // Over this attempt's own claim only: one that was taken over is the taker's to settle (`settleModelClaim`).
      const u = await q.query(`UPDATE ${t('steps')} SET state = $5 WHERE ${WHERE_STEP} AND holder_hold_id = $4 AND state = 'running'`, [orgId, runId, modelStepKey(step), holdId, state]);
      return u.rowCount === 1 ? 'written' : 'lost';
    }),

    partial: (orgId, p) => tx('steps.recordPartialCopy', async (q): Promise<PartialCopyAnswer> => {
      // A FACT (R13): the run's row FOR UPDATE first (the first copy takes `next_ord` and `model_steps`), then the step.
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      let row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      if (!row) { await insertBareStepIn(q, orgId, p.runId, p.step); row = (await stepIn(q, orgId, p.runId, p.step, 'exclusive'))!; }
      // Over nothing, or over this attempt's own last copy; anything else is another attempt's: this one LOST.
      if (row.record !== undefined && !(row.partial && row.answeredHoldId === p.holdId)) return { outcome: 'lost' };
      const first = row.record === undefined && row.ord === null;
      const ord = row.ord ?? run.nextOrd + 1;
      const u = await q.query(
        `UPDATE ${t('steps')} SET payload = $4, partial = ${d.boolParam('$5')}, answered_hold_id = $6, seq = $7, ord = $8 WHERE ${WHERE_STEP} AND (payload IS NULL OR (partial = ${d.boolParam('$5')} AND answered_hold_id = $6))`,
        [orgId, p.runId, modelStepKey(p.step), payloadText(p.record), d.bindBool(true), p.holdId, d.bindInt(p.step), d.bindInt(ord)],
      );
      if (u.rowCount !== 1) return { outcome: 'lost' };
      if (first) {
        // The model record's FIRST write numbers it and counts it (today the insert's `ord` and `noteWrite`); no spend.
        await addToRunIn(q, orgId, p.runId, ZERO, { steps: 1, nextOrd: ord });
        await recordRunChangeIn(q, orgId, p.runId);
      }
      return { outcome: 'written', first, ord };
    }),

    answer: (orgId, p) => tx('steps.answerModelStep', async (q): Promise<AnswerStepAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) {
        // THE RUN DELETED UNDER THE CALL (NR10): no `steps` row; the spend goes to the root's late-report row.
        if (!p.spend || p.requestRootId === p.runId || !(await stepRunIn(q, orgId, p.requestRootId, 'shared'))) return { outcome: 'run-deleted', counted: false };
        const counted = await lateIn(q, orgId, p.requestRootId, p.runId, p.step, p.claimNo, p.spend);
        if (counted) await addToRequestIn(q, orgId, p.requestRootId, p.spend.total, p.spend.cost);
        return { outcome: 'run-deleted', counted };
      }
      let row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      if (!row) { await insertBareStepIn(q, orgId, p.runId, p.step); row = (await stepIn(q, orgId, p.runId, p.step, 'exclusive'))!; }
      const overOwnCopy = row.record !== undefined && row.partial && row.answeredHoldId === p.holdId;
      if (row.record === undefined || overOwnCopy) {
        const ord = row.ord ?? run.nextOrd + 1;
        // The answer SETTLES this attempt's own claim with it (the row is locked): a claim taken over is the taker's.
        const settles = row.holdId === p.holdId && row.state === 'running' ? `, state = 'succeeded'` : '';
        const u = await q.query(
          `UPDATE ${t('steps')} SET payload = $4, partial = ${d.boolParam('$5')}, answered_hold_id = $6, seq = $7, ord = $8${settles} WHERE ${WHERE_STEP} AND (payload IS NULL OR (partial = ${d.boolParam('$9')} AND answered_hold_id = $6))`,
          [orgId, p.runId, modelStepKey(p.step), payloadText(p.record), d.bindBool(false), p.holdId, d.bindInt(p.step), d.bindInt(ord), d.bindBool(true)],
        );
        if (u.rowCount === 1) {
          // THE WINNER: its spend, `model_steps + 1` and `ord` unless its own partial copy took them (PL98f). A copy whose
          // estimate a replay charged already is not charged again (today the counter walked past it, `limits.ts:1141`).
          const spend = p.spend && !(overOwnCopy && row.charged) ? p.spend : ZERO;
          await addToRunIn(q, orgId, p.runId, spend, row.ord === null ? { steps: 1, nextOrd: ord } : {});
          let event: 'appended' | 'not-appended' = 'not-appended';
          // THE EVENT: only for the current attempt, and only while the mark is NULL (Y3, NR3, PF1).
          if (p.event && run.epoch === p.attemptEpoch && row.eventSeq === null && (await appendEventIn(q, orgId, p.runId, p.event.seq, p.event.payload)) === 'inserted') {
            await q.query(`UPDATE ${t('steps')} SET event_seq = $4 WHERE ${WHERE_STEP} AND event_seq IS NULL`, [orgId, p.runId, modelStepKey(p.step), d.bindInt(p.event.seq)]);
            event = 'appended';
          }
          await addToRequestIn(q, orgId, run.root, spend.total, spend.cost);
          await recordRunChangeIn(q, orgId, p.runId);
          return { outcome: 'won', ord, event };
        }
      }
      // 0 rows: ITS OWN TOKEN (a retry after a commit it never saw, NR5) is a success, never a loser.
      if (row.answeredHoldId === p.holdId && !row.partial) return { outcome: 'own', ord: row.ord! };
      // THE LOSER: its spend still counts, once, through its late-report row (Y2); its answer is kept nowhere (NR8).
      let counted = false;
      if (p.spend) {
        counted = await lateIn(q, orgId, p.runId, p.runId, p.step, p.claimNo, p.spend);
        if (counted) {
          await addToRunIn(q, orgId, p.runId, p.spend);
          await addToRequestIn(q, orgId, run.root, p.spend.total, p.spend.cost);
          await recordRunChangeIn(q, orgId, p.runId);
        }
      }
      return { outcome: 'lost', recorded: row.record, counted };
    }),

    adopt: (orgId, p) => tx('steps.adoptStepEvent', async (q): Promise<AdoptEventAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' };
      const row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      if (!row || row.record === undefined) return { outcome: 'no-answer' };
      if (row.eventSeq !== null) return { outcome: 'already' };
      if ((await appendEventIn(q, orgId, p.runId, p.seq, p.payload)) === 'existed') throw new Rollback({ outcome: 'seq-taken' });
      await q.query(`UPDATE ${t('steps')} SET event_seq = $4 WHERE ${WHERE_STEP} AND event_seq IS NULL`, [orgId, p.runId, modelStepKey(p.step), d.bindInt(p.seq)]);
      return { outcome: 'appended' };
    }),

    charge: (orgId, p) => tx('steps.chargePartialEstimate', async (q): Promise<ChargeEstimateAnswer> => {
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await stepIn(q, orgId, p.runId, p.step, 'exclusive');
      if (!row || row.record === undefined) return { outcome: 'no-step' };
      if (!row.partial) return { outcome: 'not-partial' };
      if (row.charged) return { outcome: 'charged-before' };
      // `prior`: the run's answered model steps below this one, read inside this transaction (`limits.ts:1036-1042`).
      const e = await q.query(`SELECT ${d.jsonRead('payload')}, partial FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'model' AND seq < $3 AND payload IS NOT NULL ORDER BY seq`,
        [orgId, p.runId, d.bindInt(p.step)]);
      const est = estimateOf(row.record, e.rows.map((x) => ({ record: parseJson(d.readText(x.payload)), partial: d.readBool(x.partial)! })), p.pricing);
      const u = await q.query(`UPDATE ${t('steps')} SET estimate_charged = ${d.boolParam('$4')} WHERE ${WHERE_STEP} AND partial = ${d.boolParam('$4')} AND estimate_charged = ${d.boolParam('$5')}`,
        [orgId, p.runId, modelStepKey(p.step), d.bindBool(true), d.bindBool(false)]);
      if (u.rowCount !== 1) return { outcome: 'charged-before' };
      const usage = est ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
      const cost = moneyOfUsd(usage.costUsd);
      await addToRunIn(q, orgId, p.runId, { input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens, cost });
      await addToRequestIn(q, orgId, run.root, usage.totalTokens, cost);
      await recordRunChangeIn(q, orgId, p.runId);
      return { outcome: 'charged', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens, costUsd: usage.costUsd };
    }),

    async readStep(orgId, runId, step) {
      const r = await engine.query(`SELECT ${stepCols(d).join(', ')} FROM ${t('steps')} WHERE ${WHERE_STEP}`, [orgId, runId, modelStepKey(step)]);
      if (!r.rows[0]) return undefined;
      const s = stepOf(d, r.rows[0]);
      return {
        state: s.state as ModelStepRow['state'], attempts: s.attempts, ...(s.record !== undefined ? { record: s.record } : {}), partial: s.partial, estimateCharged: s.charged, ord: s.ord,
        ...(s.reqHash ? { reqHash: s.reqHash.toString('hex') } : {}), holdId: s.holdId, answeredHoldId: s.answeredHoldId, eventSeq: s.eventSeq,
      };
    },

    async readRunning(orgId, runId) {
      const r = await engine.query(`SELECT step_key, ${d.id('kind')} AS step_kind FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('state')} = 'running' AND (payload IS NULL OR partial = ${d.boolParam('$3')}) ORDER BY step_key`, [orgId, runId, d.bindBool(true)]);
      return r.rows.map((x) => ({ stepKey: d.readText(x.step_key)!, kind: d.readText(x.step_kind)! }));
    },

    async readLate(orgId, runId) {
      const r = await engine.query(`SELECT owner_id, step_run_id, step_key, claim_no, tokens_in, tokens_out, cost, model FROM ${t('step_late_reports')} WHERE org_id = $1 AND owner_kind = 'run' AND (owner_id = $2 OR step_run_id = $2) ORDER BY step_key, claim_no`, [orgId, runId]);
      return r.rows.map((x): StepLateReport => ({
        ownerId: d.readText(x.owner_id)!, stepRunId: d.readText(x.step_run_id)!, stepKey: d.readText(x.step_key)!, claimNo: d.readInt(x.claim_no)!, tokensIn: d.readInt(x.tokens_in)!,
        tokensOut: d.readInt(x.tokens_out)!, cost: d.readMoney(x.cost)!, ...(d.readText(x.model) !== null ? { model: d.readText(x.model)! } : {}),
      }));
    },

    suspend: (orgId, p) => tx('steps.suspendStep', async (q) => {
      // A wait that PARKS the run takes its row FOR UPDATE from the start (Y12: a lock is never upgraded); else shared.
      const run = await stepRunIn(q, orgId, p.runId, p.park ? 'exclusive' : 'shared');
      if (!run) return { outcome: 'no-run' as const };
      if (run.epoch !== p.attemptEpoch) return { outcome: 'stale' as const };
      if (run.final) return { outcome: 'ended' as const };
      if (p.park && !(run.execStatus === 'running' && run.holderProcessId === p.park.processId)) return { outcome: 'not-holder' as const };
      q.locks.note('run_waits', [orgId, p.runId, p.waitKey], 'exclusive');
      const cols = ['org_id', 'run_id', 'wait_key', 'state', 'wake_at', 'step_id', 'reason', 'wait_kind', 'suspend_seq'];
      const wake = p.wakeAtMs === null ? 'NULL' : atMs(d, '$8');
      const upd = ['state', 'wake_at', 'step_id', 'reason', 'wait_kind', 'suspend_seq'];
      const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE ${upd.map((c) => `${d.id(c)} = VALUES(${d.id(c)})`).join(', ')}` : `ON CONFLICT (org_id, run_id, wait_key) DO UPDATE SET ${upd.map((c) => `${d.id(c)} = excluded.${d.id(c)}`).join(', ')}`;
      // `resume_payload` is left as it is: a payload that came ahead is kept (PL52d, W24).
      await q.query(`INSERT INTO ${t('run_waits')} (${cols.map((c) => d.id(c)).join(', ')}) VALUES ($1, $2, $3, 'waiting', ${wake}, $4, $5, $6, $7) ${tail}`,
        [orgId, p.runId, p.waitKey, p.stepId, jsonText(p.reason), p.waitKind, d.bindInt(run.suspendSeq), ...(p.wakeAtMs === null ? [] : [d.bindInt(p.wakeAtMs)])]);
      if (!p.park) return { outcome: 'waiting' as const, suspendSeq: run.suspendSeq, parked: false };
      // THE PARK ((b), (c) of "park and wake the executor's record"): HOLDER STATE; the holder columns NULL and
      // `exec_last_holder` the holder it clears (PL98h), in the same statement (assigned first: MySQL sets left to right).
      const params: unknown[] = [orgId, p.runId, p.park.processId, d.bindInt(p.attemptEpoch)];
      let set = '';
      if (p.park.kind === 'outcome') {
        const asks = p.park.person ? 0 : run.awaitsCallId === p.park.callId ? (run.awaitsAsks ?? 0) + 1 : 0;
        params.push(p.park.callId, d.bindBool(p.park.person), d.bindBool(false), d.bindInt(asks), String(parkDelayMs(p.park.person, asks, p.park.outcomeAskMs)));
        set = `, parked_reason = 'waiting for a call''s outcome', awaits_call_id = $5, awaits_person = ${d.boolParam('$6')}, awaits_woken = ${d.boolParam('$7')}, awaits_asks = $8, awaits_next_at = ${d.plusMs(d.storeNow, '$9')}`;
      }
      const u = await q.query(
        `UPDATE ${t('runs')} SET exec_last_holder = holder_process_id, holder_process_id = NULL, holder_hold_id = NULL, exec_status = 'parked', exec_at = ${d.storeNow}, last_activity_at = ${d.storeNow}${set} `
        + `WHERE org_id = $1 AND run_id = $2 AND holder_process_id = $3 AND attempt_epoch = $4 AND exec_status = 'running'`,
        params,
      );
      if (u.rowCount !== 1) throw new TypeError('@gnldev/durable: the run row changed under its lock');
      // (c) THE RE-CHECK under the park's own `runs` lock (runs → tool_calls): a person's question already settled (an
      // answer that landed before this park, whose wake found the row not parked yet) wakes the park now; one landing
      // after it waits for this lock and then wakes the park itself. No wake is lost between the two.
      if (p.park.kind === 'outcome' && p.park.person && (await callSettledIn(q, orgId, p.runId, p.park.callId))) {
        await q.query(`UPDATE ${t('runs')} SET awaits_woken = ${d.boolParam('$3')}, awaits_next_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId, d.bindBool(true)]);
      }
      await recordRunChangeIn(q, orgId, p.runId);
      return { outcome: 'waiting' as const, suspendSeq: run.suspendSeq, parked: true };
    }),

    woken: (orgId, runId, waitKey, suspendSeq) => tx('steps.markWaitWoken', async (q) => {
      // A fact write (R13): the owner row FOR UPDATE (the mark may take a workflow's suspension off it); the mark only on
      // the suspend point it saw (audit 3 #9).
      const run = await stepRunIn(q, orgId, runId, 'exclusive');
      if (!run) return 'no-run' as const;
      q.locks.note('run_waits', [orgId, runId, waitKey], 'exclusive');
      const u = await q.query(`UPDATE ${t('run_waits')} SET state = 'woken' WHERE org_id = $1 AND run_id = $2 AND wait_key = $3 AND suspend_seq = $4 AND state = 'waiting'`, [orgId, runId, waitKey, d.bindInt(suspendSeq)]);
      if (u.rowCount !== 1) return 'moved' as const;
      // The wait of a workflow's current point counted in `suspended_count`: woken, it counts no more.
      const w = await q.query(`SELECT wf_status FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      if (d.readText(w.rows[0]?.wf_status) === 'suspended' && run.suspendSeq === suspendSeq) {
        await moveWorkflowSuspensionIn(q, orgId, runId, -1);
        await recordRunChangeIn(q, orgId, runId);
      }
      return 'woken' as const;
    }),

    async pick(orgs, nowMs, evented) {
      const params: unknown[] = [...orgs];
      const inList = orgs.map((_, n) => `$${n + 1}`).join(', ');
      let now = d.storeNow;
      if (nowMs !== null) { params.push(d.bindInt(nowMs)); now = atMs(d, `$${params.length}`); }
      const due = `(w.wait_kind = 'time' AND w.wake_at IS NOT NULL AND w.wake_at <= ${now})${evented ? ` OR w.wait_kind IN ('event', 'resume')` : ''}`;
      const r = await engine.query(
        `SELECT w.org_id, w.run_id, w.wait_key, w.suspend_seq, w.wait_kind, w.step_id FROM ${t('run_waits')} w JOIN ${t('runs')} r ON r.org_id = w.org_id AND r.run_id = w.run_id `
        + `WHERE w.org_id IN (${inList}) AND w.state = 'waiting' AND r.wf_status = 'suspended' AND w.suspend_seq = r.suspend_seq AND (${due}) ORDER BY w.org_id, w.run_id, w.wait_key`,
        params,
      );
      return r.rows.map((x): DueWait => ({
        orgId: d.readText(x.org_id)!, runId: d.readText(x.run_id)!, waitKey: d.readText(x.wait_key)!, suspendSeq: d.readInt(x.suspend_seq)!, waitKind: d.readText(x.wait_kind) as WaitKind,
        ...(d.readText(x.step_id) !== null ? { stepId: d.readText(x.step_id)! } : {}),
      }));
    },

    async readWaits(orgId, runId) {
      const r = await engine.query(`SELECT wait_key, state, wait_kind, suspend_seq, step_id, ${d.jsonRead('reason')}, ${d.exactTimeRead('wake_at')} AS wake_at FROM ${t('run_waits')} WHERE org_id = $1 AND run_id = $2 ORDER BY wait_key`, [orgId, runId]);
      return r.rows.map((x): WaitRow => {
        const wake = d.readTime(x.wake_at);
        const kind = d.readText(x.wait_kind);
        return {
          waitKey: d.readText(x.wait_key)!, state: d.readText(x.state) as WaitRow['state'], ...(kind !== null ? { waitKind: kind as WaitKind } : {}), suspendSeq: d.readInt(x.suspend_seq),
          ...(d.readText(x.step_id) !== null ? { stepId: d.readText(x.step_id)! } : {}), ...(x.reason !== null && x.reason !== undefined ? { reason: parseJson(d.readText(x.reason)) } : {}),
          ...(wake ? { wakeAtMs: displayMillis(wake) } : {}),
        };
      });
    },

    takeOver: async (orgId, p) => {
      const taken = await tx('steps.takeOver', async (q) => {
        // SKIP LOCKED on Postgres and MySQL (gap 7): a row a frozen holder keeps locked is skipped, retried at the next sweep.
        q.locks.note('runs', [orgId, p.runId], 'exclusive');
        const skip = d.name === 'sqlite' ? '' : `${d.lockSuffix('exclusive')} SKIP LOCKED`;
        const got = await q.query(`SELECT attempt_epoch FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2${skip}`, [orgId, p.runId]);
        if (!got.rows[0]) {
          const there = await q.query(`SELECT 1 AS x FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
          return { outcome: there.rows[0] ? 'skipped' as const : 'lost' as const };
        }
        // (a): `events_from_seq` = the run's last event before this execution, 0 when none.
        const ev = await q.query(`SELECT COALESCE(MAX(seq), 0) AS n FROM ${t('run_events')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
        const from = d.readInt(ev.rows[0]!.n) ?? 0;
        if (p.mode === 'none') {
          // THE START (a): a row with no executor record; no new attempt (the run's admission gives it), `events_from_seq` set.
          const u = await q.query(
            `UPDATE ${t('runs')} SET holder_process_id = $3, holder_hold_id = $4, exec_status = 'running', exec_at = ${d.storeNow}, events_from_seq = $5, last_activity_at = ${d.storeNow} `
            + `WHERE org_id = $1 AND run_id = $2 AND attempt_epoch = $6 AND exec_status IS NULL`,
            [orgId, p.runId, p.holder.processId, p.holder.holdId, d.bindInt(from), d.bindInt(p.seenEpoch)],
          );
          if (u.rowCount !== 1) return { outcome: 'lost' as const };
          const back = await q.query(`SELECT ${d.exactTimeRead('COALESCE(outcome_attempt, created_at)')} AS a FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
          await recordRunChangeIn(q, orgId, p.runId);
          return { outcome: 'taken' as const, attemptEpoch: p.seenEpoch, attemptStart: d.readTime(back.rows[0]!.a)!, eventsFromSeq: from };
        }
        const which = p.mode === 'released' ? `exec_status = 'released'` : p.mode === 'parked' ? `exec_status = 'parked'` : `holder_process_id = $7 AND exec_status = 'running'`;
        // ONE conditional update: the taker as holder, a new attempt, `running`, the attempt start restamped (gap 10), `exec_at` (PL95b).
        const u = await q.query(
          `UPDATE ${t('runs')} SET holder_process_id = $3, holder_hold_id = $4, attempt_epoch = attempt_epoch + 1, exec_status = 'running', outcome_attempt = ${d.storeNow}, exec_at = ${d.storeNow}, `
          + `events_from_seq = $5, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND attempt_epoch = $6 AND ${which}`,
          [orgId, p.runId, p.holder.processId, p.holder.holdId, d.bindInt(from), d.bindInt(p.seenEpoch), ...(p.dead === null ? [] : [p.dead])],
        );
        if (u.rowCount !== 1) return { outcome: 'lost' as const };
        const back = await q.query(`SELECT ${d.exactTimeRead('outcome_attempt')} AS a FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
        await recordRunChangeIn(q, orgId, p.runId);
        return { outcome: 'taken' as const, attemptEpoch: p.seenEpoch + 1, attemptStart: d.readTime(back.rows[0]!.a)!, eventsFromSeq: from };
      });
      if (taken.outcome !== 'taken') return taken;
      // In its own transaction: the dead holder's caller's-lock row, by run, kind `lock` and the dead process (gap 3).
      let lockDeleted = false;
      if (p.dead !== null) {
        lockDeleted = await tx('steps.takeOver.lock', async (q) => {
          q.locks.note('run_holds', [orgId, p.runId, 'lock', ''], 'exclusive');
          const r = await q.query(`DELETE FROM ${t('run_holds')} WHERE org_id = $1 AND run_id = $2 AND kind = 'lock' AND holder_slot = '' AND process_id = $3`, [orgId, p.runId, p.dead]);
          return r.rowCount > 0;
        });
      }
      return { ...taken, lockDeleted };
    },

    release: (orgId, runId, attemptEpoch, processId) => tx('steps.releaseExecution', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // (f): `released`, holder NULL, `exec_last_holder` the holder it clears (PL98h); `parked_reason` and `awaits_*` kept.
      const u = await q.query(
        `UPDATE ${t('runs')} SET exec_last_holder = holder_process_id, holder_process_id = NULL, holder_hold_id = NULL, exec_status = 'released', exec_at = ${d.storeNow}, last_activity_at = ${d.storeNow} `
        + `WHERE org_id = $1 AND run_id = $2 AND holder_process_id = $3 AND attempt_epoch = $4 AND exec_status = 'running'`,
        [orgId, runId, processId, d.bindInt(attemptEpoch)],
      );
      if (u.rowCount !== 1) return 'not-holder' as const;
      await recordRunChangeIn(q, orgId, runId);
      return 'released' as const;
    }),

    settleExec: (orgId, runId, holdId, to, final) => tx('steps.settleExecution', async (q) => {
      const run = await stepRunIn(q, orgId, runId, 'exclusive');
      if (!run) return 'no-run' as const;
      const where = `WHERE org_id = $1 AND run_id = $2 AND holder_hold_id = $3 AND exec_status = 'running'`;
      let u;
      if (to === 'released') {
        u = await q.query(`UPDATE ${t('runs')} SET exec_last_holder = holder_process_id, holder_process_id = NULL, holder_hold_id = NULL, exec_status = 'released', exec_at = ${d.storeNow}, last_activity_at = ${d.storeNow} ${where}`, [orgId, runId, holdId]);
      } else if (to === 'cleared') {
        u = await q.query(
          `UPDATE ${t('runs')} SET holder_process_id = NULL, holder_hold_id = NULL, completion_owed_at = NULL, parked_reason = NULL, awaits_call_id = NULL, awaits_asks = NULL, awaits_next_at = NULL, `
          + `events_from_seq = NULL, exec_last_holder = NULL, awaits_person = ${d.boolParam('$4')}, awaits_woken = ${d.boolParam('$4')}, exec_status = NULL, exec_at = ${d.storeNow} ${where}`,
          [orgId, runId, holdId, d.bindBool(false)],
        );
      } else {
        // (d): parked with its reason; a row awaiting a call counts the ask and backs the next one off as (c).
        const awaits = run.awaitsCallId !== null;
        const asks = (run.awaitsAsks ?? 0) + 1;
        const params: unknown[] = [orgId, runId, holdId, to.parked];
        let set = '';
        if (awaits) { params.push(d.bindInt(asks), String(parkDelayMs(false, asks, to.outcomeAskMs))); set = `, awaits_asks = $5, awaits_next_at = ${d.plusMs(d.storeNow, '$6')}`; }
        u = await q.query(
          `UPDATE ${t('runs')} SET exec_last_holder = holder_process_id, holder_process_id = NULL, holder_hold_id = NULL, exec_status = 'parked', parked_reason = $4, exec_at = ${d.storeNow}, last_activity_at = ${d.storeNow}${set} ${where}`,
          params,
        );
      }
      if (u.rowCount !== 1) return 'not-holder' as const;
      // THE FINAL EVENT, in the clear's transaction: a follower that reads the record gone finds it (FinalEventInput).
      if (final && (await appendRunEventIn(q, orgId, runId, final.seq, final.payload)) !== 'inserted') throw new FinalEventTakenError(runId, final.seq);
      await recordRunChangeIn(q, orgId, runId);
      return 'settled' as const;
    }),

    fail: (orgId, p: FailPlan) => tx('steps.failRun', async (q) => {
      // THE ENDING PACKAGE's order: the caller's lock row first, then the run's row FOR UPDATE.
      await endingLevel1In(q, orgId, p.runId, p.lockToken);
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) throw new Rollback({ outcome: 'no-run' as const });
      // HOLDER STATE (C5): a fenced-out attempt's fail writes nothing at all.
      if (run.epoch !== p.attemptEpoch) throw new Rollback({ outcome: 'stale' as const });
      // THE FINAL ENDING: a recorded `completed` or `canceled` is never replaced; the fail yields to it.
      if (run.final) return { outcome: 'yielded' as const };
      if (takenFrom(run, p.by)) throw new Rollback({ outcome: 'taken' as const });
      const wrote = await writeOutcomeIn(q, orgId, p.runId, { status: 'failed', error: p.error, ...(p.by ? { by: p.by } : {}), ...(p.attemptStart ? { attemptStart: p.attemptStart } : {}) }, () => `, ended_at = ${d.storeNow}`);
      if (!wrote) return { outcome: 'yielded' as const };
      // THE ENDING PACKAGE at level 1 (A5b): the executor's record outlives the ending, the counts, the status, the feed.
      await endingTailIn(q, orgId, p.runId, 'failed', await workflowEndedIn(q, orgId, p.runId, run, 'failed'));
      return { outcome: 'failed' as const };
    }),

    resume: (orgId, p: ResumePlan) => tx('steps.resumeFailedRun', async (q) => {
      // A fresh caller's lock row first (the fail deleted the old one), then the run's row FOR UPDATE.
      if (p.lock && (await takeHoldIn(q, orgId, { runId: p.runId, kind: 'lock' }, p.lock)) === 'held') throw new Rollback({ outcome: 'held' as const });
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) throw new Rollback({ outcome: 'no-run' as const });
      if (run.final) throw new Rollback({ outcome: 'ended' as const });
      if (run.outcome !== 'failed') throw new Rollback({ outcome: 'not-failed' as const });
      // Its ending is still owed (the end hook and the notice of the failure): not resumed until delivered (ruling 1).
      if (run.execStatus === 'ending') throw new Rollback({ outcome: 'busy' as const });
      // The delegated ancestors: point reads by key up the `parent_run_id` chain, stopping at a run that is not delegated.
      let up: { startedBy: StartedBy; parent: string | null } = { startedBy: run.startedBy, parent: run.parentRunId };
      while (DELEGATED.has(up.startedBy) && up.parent !== null) {
        const a = await q.query(`SELECT canceled_at, outcome, started_by, parent_run_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, up.parent]);
        const x = a.rows[0];
        if (!x) break;
        if (canceledRow(x.canceled_at, d.readText(x.outcome)) || d.readText(x.outcome) === 'completed') throw new Rollback({ outcome: 'ended' as const });
        up = { startedBy: d.readText(x.started_by) as StartedBy, parent: d.readText(x.parent_run_id) };
      }
      // A new attempt (J1) and the new holder, `ended_at` cleared, the attempt's start stamped (as a takeover restamps it).
      const h = p.holder;
      const hp: unknown[] = h ? [h.processId, h.holdId] : [];
      await q.query(
        `UPDATE ${t('runs')} SET attempt_epoch = attempt_epoch + 1, ended_at = NULL, outcome_attempt = ${d.storeNow}, last_activity_at = ${d.storeNow}, wf_status = CASE WHEN wf_status = 'failed' THEN NULL ELSE wf_status END`
        + `${h ? `, holder_process_id = $3, holder_hold_id = $4, exec_status = 'running', exec_at = ${d.storeNow}` : ''} WHERE org_id = $1 AND run_id = $2`,
        [orgId, p.runId, ...hp],
      );
      const back = await q.query(`SELECT ${d.exactTimeRead('outcome_attempt')} AS a FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
      const attemptStart = d.readTime(back.rows[0]!.a)!;
      // Then `running` by R5, as today's `runStarted` of the new attempt; a rule that yields (an ending in the same
      // instant, rule 6) leaves the outcome as it stands, as today's yield does, and the attempt goes on.
      const wrote = await writeOutcomeIn(q, orgId, p.runId, { status: 'running', attemptStart });
      const now = deriveStatus(wrote ? 'running' : run.outcome, run.suspended, run.admitted);
      if ((run.status === 'suspended') !== (now === 'suspended')) await relistIn(q, orgId, p.runId, now === 'suspended');
      await moveRunCountIn(q, orgId, p.runId, run.status, now);
      await recordRunChangeIn(q, orgId, p.runId);
      return { outcome: 'resumed' as const, attemptEpoch: run.epoch + 1, attemptStart };
    }),

    async readModelSteps(orgId, runIds) {
      // readRun's model read, for every id of the page in one statement (the steps' key leads with org, owner).
      const ids = runIds.map((_, n) => '$' + String(n + 2)).join(', ');
      const r = await engine.query(`SELECT owner_id, ${d.jsonRead('payload')} FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id IN (${ids}) AND ${d.id('kind')} = 'model' AND ord IS NOT NULL AND payload IS NOT NULL`, [orgId, ...runIds]);
      return r.rows.map((x) => ({ runId: d.readText(x.owner_id)!, value: parseJson(d.readText(x.payload)) }));
    },

    async readRun(orgId, runId) {
      const s = await engine.query(`SELECT step_key, ${d.jsonRead('payload')}, ${d.exactTimeRead('created_at')} AS created_at, ord FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'model' AND ord IS NOT NULL AND payload IS NOT NULL${whileRunIs(d)}`, [orgId, runId]);
      const cols = [
        'tool_call_id', 'tool_name', 'dedupe', 'state', 'args_hash', 'attempt', 'claim_ttl_ms', 'declared_not_done_attempts', 'side_effect', 'did_not_run', 'delegation', 'ran_by_run_id', 'ran_by_tool_call_id',
        'idempotency_key', 'declared_by', 'declared_note', 'ord', 'source_scope_kind', 'source_scope_id', 'source_tool_name',
      ].map((c) => d.id(c));
      const json = ['result', 'error', 'declared_not_done', 'answers', 'overruled_answer', 'prior_failure', 'resolved_call_ids', 'resolved_by'].map((c) => d.jsonRead(c));
      const times = ['started_at', 'concluded_dead_at', 'declared_at'].map((c) => `${d.exactTimeRead(c)} AS ${d.id(c)}`);
      const c = await engine.query(`SELECT ${[...cols, ...json, ...times].join(', ')} FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND ord IS NOT NULL${whileRunIs(d)}`, [orgId, runId]);
      const ms = (v: unknown) => { const x = d.readTime(v); return x ? displayMillis(x) : null; };
      const j = (v: unknown) => parseJson(d.readText(v));
      // The call's decided-on lists are plain JSON (ids, kinds); its result, error and declaration are opaque payloads.
      const plain = (v: unknown) => { const s = d.readText(v); return s === null || s === undefined ? undefined : JSON.parse(String(s)); };
      type E = { ord: number; entry: Omit<RunEntry, 'seq'> };
      const model: E[] = s.rows.map((x) => ({ ord: d.readInt(x.ord)!, entry: { key: `${runId}:${d.readText(x.step_key)}`, runId, kind: 'model', value: j(x.payload), ts: ms(x.created_at)! } }));
      const tool: E[] = c.rows.map((x) => {
        const hash = d.readBytes(x.args_hash);
        const row: CallEntryRow = {
          runId, toolCallId: d.readText(x.tool_call_id)!, toolName: d.readText(x.tool_name)!, dedupe: d.readText(x.dedupe)!, state: d.readText(x.state)!, argsHash: hash ? hash.toString('hex') : null,
          result: j(x.result), error: j(x.error), attempt: d.readInt(x.attempt), startedAtMs: ms(x.started_at)!, claimTtlMs: d.readInt(x.claim_ttl_ms), concludedDeadAtMs: ms(x.concluded_dead_at),
          declaredNotDone: plain(x.declared_not_done), declaredNotDoneAttempts: d.readInt(x.declared_not_done_attempts), sideEffect: d.readBool(x.side_effect)!, didNotRun: d.readBool(x.did_not_run),
          delegation: d.readBool(x.delegation)!, ranByRunId: d.readText(x.ran_by_run_id), ranByToolCallId: d.readText(x.ran_by_tool_call_id), idempotencyKey: d.readText(x.idempotency_key),
          answers: plain(x.answers), overruledAnswer: plain(x.overruled_answer), priorFailure: plain(x.prior_failure), resolvedCallIds: plain(x.resolved_call_ids), resolvedBy: plain(x.resolved_by),
          declaredBy: d.readText(x.declared_by), declaredAtMs: ms(x.declared_at), declaredNote: d.readText(x.declared_note), ord: d.readInt(x.ord)!,
          source: d.readText(x.source_scope_kind) ? { scopeKind: d.readText(x.source_scope_kind)!, scopeId: d.readText(x.source_scope_id) ?? '', toolName: d.readText(x.source_tool_name)! } : null,
        };
        return { ord: row.ord, entry: { key: toolEntryKey(row), runId, kind: 'tool', value: toolEntryValue(row), ts: row.startedAtMs } };
      });
      return mergeByOrd(model, tool).map((e, seq) => ({ ...e.entry, seq }));
    },
  };
}

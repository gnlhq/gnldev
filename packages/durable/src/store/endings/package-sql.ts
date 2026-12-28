// THE ENDING PACKAGE (§8; rulings Z5, Z7, Z9; PL57a), the parts every ending's transaction calls, on the three SQL
// stores. ONE named procedure in TWO LEVELS, written here once:
//   - level 1 (a FAIL, and the start of every ending): the caller's lock row deleted (steps/sql.ts `endingLevel1In`,
//     FIRST in the ending's lock order) and, after the outcome write, THE EXECUTOR'S RECORD OUTLIVES THE ENDING
//     (`endingTailIn` below);
//   - level 2 (a FINAL ENDING: complete; cancel and its cascade, retention's "end-first" and every deletion are later
//     packages' callers): `finalEndingIn`, the voids of what is NOT EXECUTING, after the run's row lock and before the
//     tail.
// THE TAIL (`endingTailIn`), after every lock above, in R13's order: the executor's record (`ending`, owed), THE
// ENDING'S COUNTS (metrics/sql.ts `countEndingIn`: the marks, `org_usage`, `daily_stats` in ascending order), the
// run's status count (`org_run_counts`), and the feed's `run_changes` LAST.
import type { Row, SqlTx } from '../sql-dialect/dialect.js';
import { later } from '../sql-dialect/dialect.js';
import { launchingHold } from '../launching.js';
import { moveRunCountIn, recordRunChangeIn } from '../admission/sql.js';
import { deriveStatus } from '../admission/rules.js';
import type { RunStatus } from '../admission/types.js';
import { relistIn } from '../tool-calls/sql.js';
import { notRunSidesIn } from '../tool-calls/side-sql.js';
import { inDoubt } from '../tool-calls/side-rules.js';
import type { SideKey } from '../tool-calls/side-types.js';
import type { KeyRing } from '../keys.js';
import { countEndingIn, countRowIn } from '../metrics/sql.js';
import { appliedOutcomesIn, decidedOutcomesIn } from './outcome-sql.js';
import type { CountedOutcome, EndingCount } from '../metrics/rules.js';
import { outcomeErrorValue } from '../steps/rules.js';
import { payloadText, payloadTextOrNull } from '../values.js';

/** What the level-2 voids did (the tests and the callers read it). */
export interface FinalEndingReport {
  readonly voidedQuestions: number;
  readonly canceledCalls: readonly string[];
  /** The calls whose side rows were given back by THE CLAIM RULE (known not run). */
  readonly releasedClaims: readonly string[];
  readonly canceledWaits: number;
  /** `suspended_count` after the recount. */
  readonly suspended: number;
  /** The calls whose recorded outcome decision this ending applied (Y7). */
  readonly appliedOutcomes: readonly string[];
  /** The calls whose body still runs: their outcome question back to `pending`, the decision cleared (NR9, PF11). */
  readonly reaskedOutcomes: readonly string[];
}

/** The side rows (`call_claims`) of the run's calls, by `tool_calls.call_id`, as the caller's engine knows them. */
export type SidesByCall = Readonly<Record<string, readonly SideKey[]>>;

interface VoidCall { callId: string; toolCallId: string; state: string; claimEpoch: number; seatState: string; root: string; sideEffect: boolean; didNotRun: boolean | null; attempt: number | null }

/**
 * THE ENDING PACKAGE, level 2 (§8, WHAT IT VOIDS / WHAT IT LEAVES / THE CLAIM RULE), after the run's row `FOR UPDATE`:
 * (1) the run's approval-kind questions (every kind but `outcome`) in `pending` or `answered` → `void`, not listed;
 * (2) their calls, and the calls `given_back` or `running` with no holder, CALL-MODE rows only
 * (`source_scope_kind IS NULL`) → `canceled`, the claim epoch moved and the holder cleared (PF7), the seat
 * `held → none`; (3) THE CLAIM RULE: a canceled call KNOWN NOT RUN (§4.4's in-doubt rule) has its side rows given
 * back by A4's not-run helper; an in-doubt one keeps them; (4) `request_totals.seats` back by the flips that matched,
 * then the canceled calls' `request_slots` rows; (5) `run_waits` in `waiting` → `canceled`; (6) a run no executor
 * holds (`parked`, `released`) has `exec_status` and `awaits_next_at` cleared (an `ending` row keeps `ending`);
 * `suspended_count` recounted from the rows left `suspended`; `listed` per LD8. An EXECUTING call and a call
 * suspended on an OUTCOME question are left as they are.
 */
export async function finalEndingIn(tx: SqlTx, keys: KeyRing, orgId: string, runId: string, sides: SidesByCall = {}): Promise<FinalEndingReport> {
  const d = tx.dialect;
  const t = (s: string) => d.table(s);
  // THE THREE READS, sent together under the run's lock: none reads what a write below changes in its rows.
  tx.locks.note('questions', [orgId, runId], 'exclusive');
  const asked = tx.query(`SELECT call_id FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} <> 'outcome' AND status IN ('pending', 'answered')`, [orgId, runId]);
  const open = tx.query(
    `SELECT call_id, tool_call_id, state, claim_epoch, seat_state, request_root_id, side_effect, did_not_run, ${d.id('attempt')} FROM ${t('tool_calls')} `
    + `WHERE org_id = $1 AND run_id = $2 AND source_scope_kind IS NULL AND (state = 'given_back' OR (state = 'running' AND holder_hold_id IS NULL) OR state = 'suspended') ORDER BY call_id`,
    [orgId, runId],
  );
  const [q, c, decided] = await Promise.all([asked, open, decidedOutcomesIn(tx, orgId, runId)]);
  // (1) The approval-kind questions.
  const voided = new Set(q.rows.map((x) => d.readText(x.call_id)!));
  const vq = voided.size === 0 ? 0 : (await tx.query(
    `UPDATE ${t('questions')} SET status = 'void', listed = ${d.boolParam('$3')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} <> 'outcome' AND status IN ('pending', 'answered')`, [orgId, runId, d.bindBool(false)],
  )).rowCount;
  // (2) The calls it cancels: read under the row lock, each moved by the row as read.
  tx.locks.note('tool_calls', [orgId, runId], 'exclusive');
  const of = (x: Row): VoidCall => ({
    callId: d.readText(x.call_id)!, toolCallId: d.readText(x.tool_call_id)!, state: d.readText(x.state)!, claimEpoch: d.readInt(x.claim_epoch)!, seatState: d.readText(x.seat_state)!,
    root: d.readText(x.request_root_id)!, sideEffect: d.readBool(x.side_effect)!, didNotRun: d.readBool(x.did_not_run), attempt: d.readInt(x.attempt),
  });
  const calls = c.rows.map(of).filter((x) => x.state !== 'suspended' || voided.has(x.toolCallId));
  const canceled: VoidCall[] = [];
  const seatsBack = new Map<string, number>();
  for (const x of calls) {
    const u = await tx.query(
      `UPDATE ${t('tool_calls')} SET state = 'canceled', settled_at = ${d.storeNow}, claim_epoch = claim_epoch + 1, holder_hold_id = NULL, holder_process_id = NULL, `
      + `seat_state = CASE WHEN seat_state = 'held' THEN 'none' ELSE seat_state END WHERE org_id = $1 AND call_id = $2 AND state = $3 AND claim_epoch = $4`,
      [orgId, x.callId, x.state, d.bindInt(x.claimEpoch)],
    );
    if (u.rowCount !== 1) continue;
    canceled.push(x);
    if (x.seatState === 'held') seatsBack.set(x.root, (seatsBack.get(x.root) ?? 0) + 1);
  }
  // (2') AN OUTCOME DECISION ALREADY RECORDED (Y7, B5): applied as an ended run's answer applies it, before the recount.
  const applied = await appliedOutcomesIn(tx, keys, orgId, runId, sides, decided);
  // (3) THE CLAIM RULE over the canceled calls' side rows (A4's not-run helper: the call will not run again).
  const released: string[] = [];
  for (const x of canceled) {
    const s = sides[x.callId];
    if (!s?.length || inDoubt(x)) continue;
    await notRunSidesIn(tx, keys, orgId, x.callId, s, true);
    released.push(x.callId);
  }
  // (4) The seats, then the slots.
  for (const [root, n] of [...seatsBack.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    tx.locks.note('request_totals', [orgId, root], 'exclusive');
    await tx.query(`UPDATE ${t('request_totals')} SET seats = seats - $1 WHERE org_id = $2 AND request_root_id = $3 AND seats >= $1`, [d.bindInt(n), orgId, root]);
  }
  for (const x of canceled) {
    tx.locks.note('request_slots', [orgId, x.root, x.callId], 'exclusive');
    await tx.query(`DELETE FROM ${t('request_slots')} WHERE org_id = $1 AND request_root_id = $2 AND holder_call_id = $3`, [orgId, x.root, x.callId]);
  }
  // (5) The waits.
  tx.locks.note('run_waits', [orgId, runId], 'exclusive');
  const report = { canceledWaits: 0, suspended: 0 };
  await later(tx, tx.query(`UPDATE ${t('run_waits')} SET state = 'canceled' WHERE org_id = $1 AND run_id = $2 AND state = 'waiting'`, [orgId, runId]), (w) => { report.canceledWaits = w.rowCount; });
  // (6) The run's row: the parked marks of a run no executor holds; the recount (a count by the run's key prefix, OM6),
  // its waiting children's part kept (admission/sql.ts `carryWaitIn`).
  await later(tx, tx.query(
    `UPDATE ${t('runs')} SET exec_status = CASE WHEN exec_status IN ('parked', 'released') THEN NULL ELSE exec_status END, awaits_next_at = NULL, `
    + `suspended_count = waiting_children + (SELECT COUNT(*) FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND state = 'suspended'), last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId],
  ), { rows: 1 });
  // `suspended` and `canceledWaits` are the report's alone: filled in before the commit, no statement waits for them.
  await later(tx, tx.query(`SELECT suspended_count FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]), (r) => { report.suspended = d.readInt(r.rows[0]!.suspended_count)!; });
  return Object.assign(report, {
    voidedQuestions: vq, canceledCalls: canceled.map((x) => x.callId), releasedClaims: released,
    appliedOutcomes: applied.applied, reaskedOutcomes: applied.reasked,
  });
}

/**
 * THE TAIL of every ending (both levels), after its outcome write (which set `ended_at`): THE EXECUTOR'S RECORD
 * OUTLIVES THE ENDING (a run an executor holds, `exec_status = 'running'`, keeps its holder columns and goes `ending`
 * with `completion_owed_at`, `exec_at`; `awaits_next_at` cleared at either level), THE ENDING'S COUNTS, the status
 * count from `from` to the run's derived status now, and the feed LAST. `outcome` is the ending's (`completed`,
 * `failed`, `canceled`).
 */
export async function endingTailIn(tx: SqlTx, orgId: string, runId: string, outcome: CountedOutcome, from: RunStatus): Promise<{ owed: boolean; count: EndingCount | undefined }> {
  const d = tx.dialect;
  // An ending recorded inside the start's own launch is not the execution's end (launching.ts).
  const executing = `exec_status = 'running' AND (holder_hold_id IS NULL OR holder_hold_id <> $3)`;
  // MySQL assigns left to right: the columns that test `exec_status` are set before it.
  await later(tx, tx.query(
    `UPDATE ${d.table('runs')} SET completion_owed_at = CASE WHEN ${executing} THEN ${d.storeNow} ELSE completion_owed_at END, `
    + `exec_at = CASE WHEN ${executing} THEN ${d.storeNow} ELSE exec_at END, awaits_next_at = NULL, `
    + `exec_status = CASE WHEN ${executing} THEN 'ending' ELSE exec_status END WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId, launchingHold()],
  ), { rows: 1 });
  const [r, counted] = await Promise.all([
    tx.query(`SELECT exec_status, outcome, suspended_count, admitted_at FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]),
    countRowIn(tx, orgId, runId),
  ]);
  const x = r.rows[0]!;
  const to = deriveStatus(d.readText(x.outcome), d.readInt(x.suspended_count)!, x.admitted_at !== null && x.admitted_at !== undefined);
  // `listed` per LD8 (the run's own child rows, before the counter rows).
  if (from === 'suspended' && to !== 'suspended') await relistIn(tx, orgId, runId, false);
  const count = await countEndingIn(tx, orgId, runId, outcome, undefined, counted);
  await moveRunCountIn(tx, orgId, runId, from, to);
  await recordRunChangeIn(tx, orgId, runId);
  return { owed: d.readText(x.exec_status) === 'ending', count };
}


/**
 * The ending a job (a queued job, a schedule fire, a batch item) gives the run record it opened ahead of its work:
 * `completed` (a job done whose run it never started: the job's run IS its work), `failed` with the job's error text,
 * or `canceled` (the outcome alone cancels the run for every reader, admission/rules.ts `canceledRow`), with `reason` the cancel flag's reason when the ending names one (the flag's `canceled_at` and
 * `cancel_reason` written with it, `canceled_by` left NULL: no caller cancelled it).
 */
export type PendingEnding =
  | { readonly status: 'completed' }
  | { readonly status: 'failed'; readonly error: string }
  | { readonly status: 'canceled'; readonly reason?: unknown };

/**
 * A run record opened ahead of its work whose job ended without starting it (`pending`: never admitted, no outcome)
 * takes the job's ending (`PendingEnding`); `ended_at` with it, then THE TAIL (the ending's counts, the status count
 * from `pending`, the feed). A record admitted, or one with an outcome, is not touched (its run writes its own ending).
 * The caller holds the run's row lock. Whether it wrote.
 */
export async function endPendingIn(tx: SqlTx, orgId: string, runId: string, ending: PendingEnding): Promise<boolean> {
  const d = tx.dialect;
  const error = ending.status === 'failed' ? payloadText(outcomeErrorValue({ error: ending.error })) : null;
  const flag = ending.status === 'canceled' && ending.reason !== undefined;
  const u = await tx.query(
    `UPDATE ${d.table('runs')} SET outcome = $3, outcome_at = ${d.storeNow}, outcome_error = $4, last_activity_at = ${d.storeNow}, ended_at = ${d.storeNow}`
    + (flag ? `, canceled_at = ${d.storeNow}, cancel_reason = $5` : '')
    + ` WHERE org_id = $1 AND run_id = $2 AND admitted_at IS NULL AND outcome IS NULL`,
    [orgId, runId, ending.status, error, ...(flag ? [payloadTextOrNull(ending.reason)] : [])],
  );
  if (u.rowCount !== 1) return false;
  await endingTailIn(tx, orgId, runId, ending.status, 'pending');
  return true;
}

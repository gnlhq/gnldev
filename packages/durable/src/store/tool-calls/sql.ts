// The tool-calls domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: the
// call-mode half of plan A4 ("A4a"). Every statement's organization is the one ops.ts resolved from the bound port.
//
// THE LOCK ORDER (R13; §8 "end a tool call"): `runs` → `tool_calls` → `call_claims` → `request_totals` →
// `request_slots`; `run_events` after the call's row; `run_taints` after the run's row, then the thread's row; the
// feed's `run_changes` LAST, and `org_run_counts` before it, in ascending `(status, shard)`.
//
// THE CALL-MODE HOLDER'S FENCE (THE OWN-STAMP COMPARE of today's `Attempt`, `attempt.ts` `ownValue`,
// `isOwnConcludedDead`, `whyNotOwn`): a holder write lands `WHERE claim_epoch = :mine AND holder_hold_id = :mine AND
// state = 'running' AND declared_not_done IS NULL`. The epoch and the hold are what today's stamp (`attempts`,
// `startedAt`, `hold`) told apart: a takeover mints a new epoch and hold; a settle or a give-back moves the state; a
// person's "it did not run" sets `declared_not_done`; an erasure removes the row. ONE COLUMN IS FREE,
// `concluded_dead_at` (today's `concludedDead`): the holder's own writes land over it, and its renewal clears it.
import { createHash, randomUUID } from 'node:crypto';
import { firstWinsInsert, lockedRead, render, whileRunIs } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { nanoToMoney } from '../values.js';
import { moveRunCountIn, recordRunChangeIn } from '../admission/sql.js';
import { deriveStatus, canceledRow } from '../admission/rules.js';
import { atMs } from '../steps/sql.js';
import { tombstoneCheckIn } from '../owners/sql.js';
import type { KeyRing } from '../keys.js';
import type { WindowKey } from './window-types.js';
import { RunErasedError } from '../../erasure-fence.js';
import type { RunStatus } from '../admission/types.js';
import type { GatedFacts, ToolCallsImpl } from './ops.js';
import { keyOf as windowKeyOf, sqlWindow } from './window-sql.js';
import { completionValue, declinedRepeatOutput, inDoubt, inFlightValue, plannedSideKeys, semProvisionalValue, willNotRunAgain } from './side-rules.js';
import {
  deleteSideIn, giveBackSidesIn, insertMarkIn, insertSideIn, markIn, markKey, notRunSidesIn, renewOutlivedIn, renewSidesIn, settleOutlivedIn, sideIn, sideRead, semRowsRead,
  successSidesIn, updateSideIn, type SideOwner,
} from './side-sql.js';
import type { SideKey, SideOutcome } from './side-types.js';
import { ANSWERS, callHasRun, CHAIN_CAS_ATTEMPTS, LISTED, countable, historyOver, isSeatOnly, jsonText, mergedProvenance, nextAttempt, nextChain, payloadJson, payloadRead, sameAsSettled, seatFlip } from './rules.js';
import type { CountersRead, RequestTotals, RunCounters } from './types.js';
import type { CompClaimAnswer, CompensationRow, AnswerAnswer, AskAnswer, CallEnding, CallRow, CallState, ClaimAnswer, DecideCallInput, EndAnswer, LateReport, LoopChain, RunAnswer, RunCallRow, QuestionKind, QuestionRow, RunTaintRow, SeatState, SettleCallAnswer, ThreadTaintRow } from './types.js';
import { runIdFamilyOf, runRecordPrefix } from '../../run-id-grammar.js';

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';

/** Thrown inside a transaction to roll it back whole with an answer (caught outside it). */
class Rollback<T> { constructor(readonly answer: T) {} }

/** A JSON column as a SELECT expression read back as its TEXT on every dialect (MySQL parses JSON, so it is cast). */
const jsonSel = (d: SqlDialect, c: string) => d.jsonRead(c);
const parseJson = (v: unknown): unknown => (v === null || v === undefined ? undefined : JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));

const CALL_TIME_COLS = ['renewed_at', 'started_at', 'settled_at', 'concluded_dead_at'];
const CALL_JSON_COLS = ['result', 'error', 'resolved_call_ids', 'resolved_by', 'declared_not_done', 'side_records', 'seat_holders', 'answers', 'overruled_answer', 'prior_failure', 'override'];
const CALL_PLAIN_COLS = [
  'call_id', 'run_id', 'tool_call_id', 'tool_name', 'request_root_id', 'subject_id', 'state', 'dedupe', 'args_hash', 'idempotency_key', 'claim_epoch', 'attempt',
  'holder_hold_id', 'holder_process_id', 'claim_ttl_ms', 'seat_state', 'ord', 'side_effect', 'delegation', 'did_not_run', 'event_seq', 'declared_not_done_attempts',
  'side_records_due',
];

function callCols(d: SqlDialect): string[] {
  const live = `CASE WHEN state = 'running' AND holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`;
  return [...CALL_PLAIN_COLS.map((c) => d.id(c)), ...CALL_TIME_COLS.map((c) => `${d.exactTimeRead(c)} AS ${d.id(c)}`), ...CALL_JSON_COLS.map((c) => jsonSel(d, c)), live];
}

function callOf(d: SqlDialect, r: Row): CallRow & { subjectId: string | null } {
  const hash = d.readBytes(r.args_hash);
  return {
    callId: d.readText(r.call_id)!, runId: d.readText(r.run_id), toolCallId: d.readText(r.tool_call_id)!, toolName: d.readText(r.tool_name)!,
    requestRootId: d.readText(r.request_root_id)!, subjectId: d.readText(r.subject_id), state: d.readText(r.state) as CallState, dedupe: d.readText(r.dedupe) as 'call' | 'args',
    argsHash: hash ? hash.toString('hex') : null, idempotencyKey: d.readText(r.idempotency_key), claimEpoch: d.readInt(r.claim_epoch)!, attempt: d.readInt(r.attempt),
    holdId: d.readText(r.holder_hold_id), processId: d.readText(r.holder_process_id), claimTtlMs: d.readInt(r.claim_ttl_ms),
    renewedAt: d.readTime(r.renewed_at), startedAt: d.readTime(r.started_at)!, settledAt: d.readTime(r.settled_at), liveByAge: Number(r.live) === 1,
    seatState: d.readText(r.seat_state) as SeatState, seatHolders: (parseJson(r.seat_holders) as string[] | undefined) ?? null, ord: d.readInt(r.ord), result: payloadRead(d.readText(r.result)), error: payloadRead(d.readText(r.error)),
    sideEffect: d.readBool(r.side_effect)!, delegation: d.readBool(r.delegation)!, didNotRun: d.readBool(r.did_not_run),
    resolvedCallIds: (parseJson(r.resolved_call_ids) as string[] | undefined) ?? null, resolvedBy: (parseJson(r.resolved_by) as CallRow['resolvedBy'] | undefined) ?? null,
    eventSeq: d.readInt(r.event_seq), concludedDead: r.concluded_dead_at !== null && r.concluded_dead_at !== undefined, concludedDeadAt: d.readTime(r.concluded_dead_at),
    declaredNotDone: parseJson(r.declared_not_done), declaredNotDoneAttempts: d.readInt(r.declared_not_done_attempts),
    answers: (parseJson(r.answers) as unknown[] | undefined) ?? null, overruledAnswer: parseJson(r.overruled_answer), priorFailure: parseJson(r.prior_failure),
    sideRecordsDue: d.readBool(r.side_records_due) === true, sideRecords: parseJson(r.side_records), override: parseJson(r.override),
  };
}

/** The columns a write that REPLACES the row sets for its history (rules.ts `historyOver`): the answers kept, the answer cleared. */
function historySet(row: Pick<CallRow, 'answers' | 'declaredNotDone' | 'declaredNotDoneAttempts'>, overrule: boolean): Record<string, unknown> {
  const h = historyOver(row, overrule);
  return { answers: jsonText(h.answers), declared_not_done: null, declared_not_done_attempts: null, ...(overrule ? { overruled_answer: jsonText(h.overruled) } : {}) };
}

/** The run's row as a call's writes read it, under the given lock. */
export interface RunState { epoch: number; final: boolean; canceled: boolean; compensated: boolean; nextOrd: number; suspended: number; outcome: string | null; admitted: boolean; status: RunStatus; owner: SideOwner }
async function runIn(tx: SqlTx, orgId: string, runId: string, mode: 'shared' | 'exclusive'): Promise<RunState | undefined> {
  const d = tx.dialect;
  const r = await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode, columns: ['attempt_epoch', 'canceled_at', 'compensated_at', 'outcome', 'next_ord', 'suspended_count', 'admitted_at', 'owner_kind', 'subject_id'] });
  if (!r) return undefined;
  const outcome = d.readText(r.outcome);
  const suspended = d.readInt(r.suspended_count)!;
  const canceled = canceledRow(r.canceled_at, outcome);
  // THE FINAL ENDING (§4.1's one test): the cancel flag, or a completed outcome.
  return {
    epoch: d.readInt(r.attempt_epoch)!, final: canceled || outcome === 'completed', canceled, compensated: r.compensated_at !== null && r.compensated_at !== undefined, nextOrd: d.readInt(r.next_ord)!, suspended, outcome, admitted: r.admitted_at !== null && r.admitted_at !== undefined, status: deriveStatus(outcome, suspended, r.admitted_at !== null && r.admitted_at !== undefined),
    owner: { ownerKind: d.readText(r.owner_kind)!, subjectId: d.readText(r.subject_id) },
  };
}

async function callIn(tx: SqlTx, orgId: string, callId: string, mode: 'shared' | 'exclusive'): Promise<(CallRow & { subjectId: string | null }) | undefined> {
  const r = await lockedRead(tx, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode, columns: callCols(tx.dialect) });
  return r ? callOf(tx.dialect, r) : undefined;
}

/** An UPDATE by key with rendered values; its matched row count. */
async function update(tx: SqlTx, table: string, set: Record<string, unknown>, where: Record<string, unknown>, extra = ''): Promise<number> {
  const d = tx.dialect;
  const params: unknown[] = [];
  const sets = Object.entries(set).map(([c, v]) => `${d.id(c)} = ${render(tx, v, params)}`).join(', ');
  const w = Object.entries(where).map(([c, v]) => (v === null ? `${d.id(c)} IS NULL` : `${d.id(c)} = ${render(tx, v, params)}`)).join(' AND ');
  return (await tx.query(`UPDATE ${d.table(table)} SET ${sets} WHERE ${w}${extra}`, params)).rowCount;
}

/** The row's request totals moved by a seat flip (`seats`, `succeeded_tool_calls`), only after the flip matched one row. */
export async function moveTotalsIn(tx: SqlTx, orgId: string, root: string, seats: number, succeeded: number): Promise<void> {
  if (seats === 0 && succeeded === 0) return;
  const d = tx.dialect;
  tx.locks.note('request_totals', [orgId, root], 'exclusive');
  await tx.query(`UPDATE ${d.table('request_totals')} SET seats = seats + $1, succeeded_tool_calls = succeeded_tool_calls + $2 WHERE org_id = $3 AND request_root_id = $4`, [d.bindInt(seats), d.bindInt(succeeded), orgId, root]);
}

/** A seat flip of the call's row, conditional on the state read; its counters only when it matched one row. */
export async function flipSeatIn(tx: SqlTx, orgId: string, row: Pick<CallRow, 'callId' | 'requestRootId' | 'seatState'>, counts: boolean): Promise<boolean> {
  const f = seatFlip(row.seatState, counts);
  if (!f) return false;
  // Every flip leaves `held`: no pass holds the seat after it (`seat_holders` NULL).
  if ((await update(tx, 'tool_calls', { seat_state: f.to, seat_holders: null }, { org_id: orgId, call_id: row.callId, seat_state: row.seatState })) !== 1) return false;
  await moveTotalsIn(tx, orgId, row.requestRootId, f.seats, f.succeeded);
  return f.to === 'counted';
}

/**
 * The end of ONE PASS with no count (the ruling of 4 Dec 2026 on the three S2.2 questions, 3): its token leaves the
 * seat's holders; while another pass still holds the seat it stays `held` and the call's slot row stays; with none left
 * the seat goes back (`held → none`, `seats − 1`) and the slot row is deleted. `token` absent, or a row with no
 * registered holder: the seat goes back as before. True when it went back.
 */
export async function passEndsIn(tx: SqlTx, orgId: string, row: Pick<CallRow, 'callId' | 'requestRootId' | 'seatState' | 'seatHolders'>, token: string | undefined): Promise<boolean> {
  if (token !== undefined && row.seatState === 'held' && row.seatHolders && row.seatHolders.length > 0) {
    const rest = row.seatHolders.filter((x) => x !== token);
    if (rest.length > 0) {
      if (rest.length !== row.seatHolders.length) await update(tx, 'tool_calls', { seat_holders: jsonText(rest) }, { org_id: orgId, call_id: row.callId, seat_state: 'held' });
      return false;
    }
  }
  await flipSeatIn(tx, orgId, row, false);
  await deleteSlotIn(tx, orgId, row.requestRootId, row.callId);
  return true;
}

export async function deleteSlotIn(tx: SqlTx, orgId: string, root: string, callId: string): Promise<void> {
  tx.locks.note('request_slots', [orgId, root, callId], 'exclusive');
  await tx.query(`DELETE FROM ${tx.dialect.table('request_slots')} WHERE org_id = $1 AND request_root_id = $2 AND holder_call_id = $3`, [orgId, root, callId]);
}

/**
 * The run leaves a `suspended` call: `suspended_count − 1` (gated by the call's own write), the count moved, the feed last.
 * `last_activity_at` is the store's clock, or `atMs` when the write is a retention pass's (the pass's one clock, its `now`);
 * on a run that has ended it does not move (PL63a).
 */
export async function leaveSuspendedIn(tx: SqlTx, orgId: string, runId: string, run: RunState, call?: { toolCallId: string; wake?: boolean; atMs?: number }): Promise<void> {
  const d = tx.dialect;
  if (call) await closeQuestionsIn(tx, orgId, runId, call.toolCallId);
  // A fact that moves its call out of `suspended` also sets `awaits_next_at = now` for a parked run (W7).
  const wake = call?.wake ? `, awaits_next_at = CASE WHEN exec_status = 'parked' THEN ${d.storeNow} ELSE awaits_next_at END` : '';
  // PL63a: a write after the run's ending does not move its last activity (the count and the call still settle).
  const active = `CASE WHEN ended_at IS NULL THEN ${call?.atMs !== undefined ? atMs(d, String(Math.trunc(call.atMs))) : d.storeNow} ELSE last_activity_at END`;
  await tx.query(`UPDATE ${d.table('runs')} SET suspended_count = suspended_count - 1, last_activity_at = ${active}${wake} WHERE org_id = $1 AND run_id = $2 AND suspended_count > waiting_children`, [orgId, runId]);
  const to = deriveStatus(run.outcome, Math.max(0, run.suspended - 1), run.admitted);
  await moveRunCountIn(tx, orgId, runId, run.status, to);
  if (run.status === 'suspended' && to !== 'suspended') await relistIn(tx, orgId, runId, false);
  await recordRunChangeIn(tx, orgId, runId);
}

/**
 * A call's own result settles it (its body's result, on time or late, or a late report): a run parked on THIS call is
 * woken in the same transaction (`awaits_woken`, its next look `now`), as a person's answer wakes it. A person-parked
 * run is not polled, so without this a body that finished after its time limit left its run parked until the safety look.
 * The `runs` row is already held exclusive by the caller (runs → tool_calls order).
 */
export async function wakeParkedOnCallIn(tx: SqlTx, orgId: string, runId: string, toolCallId: string): Promise<void> {
  const d = tx.dialect;
  const w = await tx.query(
    `UPDATE ${d.table('runs')} SET awaits_woken = ${d.boolParam('$4')}, awaits_next_at = ${d.storeNow}, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND exec_status = 'parked' AND awaits_call_id = $3`,
    [orgId, runId, toolCallId, d.bindBool(true)],
  );
  if (w.rowCount === 1) await recordRunChangeIn(tx, orgId, runId);
}

/** The call's open questions closed (`pending`/`answered` → `closed`, no longer listed): its row left `suspended`. */
export async function closeQuestionsIn(tx: SqlTx, orgId: string, runId: string, toolCallId: string): Promise<void> {
  const d = tx.dialect;
  tx.locks.note('questions', [orgId, runId, toolCallId], 'exclusive');
  await tx.query(`UPDATE ${d.table('questions')} SET status = 'closed', listed = $4 WHERE org_id = $1 AND run_id = $2 AND call_id = $3 AND status IN ('pending', 'answered')`, [orgId, runId, toolCallId, d.bindBool(false)]);
}

/** `listed` per LD8 on the run's questions, when the run moves into or out of `suspended`. */
export async function relistIn(tx: SqlTx, orgId: string, runId: string, suspended: boolean): Promise<void> {
  const d = tx.dialect;
  const t = d.bindBool(true);
  const f = d.bindBool(false);
  // The run's side of the formula is a constant of this write: no parameter whose type a server must guess.
  await tx.query(`UPDATE ${d.table('questions')} SET listed = CASE WHEN status IN ('pending', 'answered') AND ${d.id('kind')} <> 'nested' AND (${d.id('kind')} = 'outcome' OR ${suspended ? '1 = 1' : '1 = 0'}) THEN ${d.boolParam('$3')} ELSE ${d.boolParam('$4')} END WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId, t, f]);
}

/** THE CALL'S ADDRESS DIGEST (§4.3, as `ops.ts` computes it). */
const callAddressHash = (address: string): Buffer => createHash('sha256').update(address, 'utf8').digest();

/** THE CALL-MODE HOLDER'S FENCE as a row test (the statement's `WHERE` is `ownWhere`). */
const isOwn = (row: CallRow | undefined, h: { claimEpoch: number; holdId: string }): row is CallRow =>
  row !== undefined && (row.state === 'running' || row.state === 'suspended') && row.claimEpoch === h.claimEpoch && row.holdId === h.holdId && row.declaredNotDone === undefined;
const OWN_STATES = ` AND state IN ('running', 'suspended')`;

/**
 * A windowed call's holder is still its own: THE ROW it took names its hold, `running`, and no person said "it did not
 * run" (W26). Read shared (a renewal, a takeover or an ending of THE ROW waits for this transaction).
 */
async function holdsWindowIn(q: SqlTx, keys: KeyRing, orgId: string, k: WindowKey, h: { holdId: string }): Promise<boolean> {
  const d = q.dialect;
  const r = await lockedRead(q, { table: 'call_claims', key: windowKeyOf(d, keys, orgId, k), mode: 'shared', columns: ['state', 'holder_hold_id', 'declared_not_done'] });
  return r !== undefined && d.readText(r.state) === 'running' && d.readText(r.holder_hold_id) === h.holdId && r.declared_not_done === null;
}

/** The new row of a call (its first write): `dedupe = 'call'` and today's `argsHash` (PL85a), every NOT NULL column named. */
function newCallValues(tx: SqlTx, runId: string, c: GatedFacts, v: Record<string, unknown>): Record<string, unknown> {
  const d = tx.dialect;
  return {
    run_id: runId, request_root_id: c.requestRootId, call_address: c.callAddress, tool_call_id: c.toolCallId, subject_id: c.subjectId ?? null, tool_name: c.toolName,
    args_hash: d.bindBytes(c.argsHash), dedupe: 'call', idempotency_key: c.idempotencyKey ?? null, side_effect: c.sideEffect, delegation: c.delegation,
    seat_state: 'none', started_at: STORE_NOW, window_pointed: false, ...v,
  };
}

/** The columns an ending writes (§8 "end a tool call"; (iii): `result` of a denial in the same statement; the lists of an answer). */
function endingSet(row: Pick<CallRow, 'runId' | 'toolCallId'>, e: CallEnding): Record<string, unknown> {
  const lists = LISTED.has(e.state)
    ? { resolved_call_ids: jsonText([row.toolCallId]), resolved_by: jsonText([{ runId: row.runId, toolCallId: row.toolCallId }]) }
    : { resolved_call_ids: null, resolved_by: null };
  if (e.state === 'failed') return { state: 'failed', error: payloadJson(e.error), result: null, did_not_run: e.didNotRun === true ? true : null, settled_at: STORE_NOW, ...lists };
  return { state: e.state, result: payloadJson(e.result), error: null, did_not_run: null, settled_at: STORE_NOW, ...lists };
}

/** The plain read of a call's `comp_*` group, on a connection or inside a transaction. */
async function compRead(q: Pick<SqlTx, 'dialect' | 'query'>, orgId: string, callId: string): Promise<CompensationRow | undefined> {
  const d = q.dialect;
  const fresh = `CASE WHEN comp_state = 'running' AND ${d.plusMs('comp_started_at', '30000')} >= ${d.storeNow} THEN 1 ELSE 0 END AS fresh`;
  const r = await q.query(`SELECT comp_state, comp_claim_epoch, comp_attempts, comp_provider_key, idempotency_key, ${fresh} FROM ${d.table('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
  const x = r.rows[0];
  return x ? { state: d.readText(x.comp_state) as CompensationRow['state'], fresh: Number(x.fresh) === 1, claimEpoch: d.readInt(x.comp_claim_epoch), attempts: d.readInt(x.comp_attempts), providerKey: d.readText(x.comp_provider_key), idempotencyKey: d.readText(x.idempotency_key) } : undefined;
}

export function sqlToolCalls(engine: SqlEngine, keys: KeyRing): ToolCallsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (tx: SqlTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });

  /** The loop chain's four columns of the run's row, a plain read (undefined: no run). */
  const readChainOf = async (orgId: string, runId: string): Promise<LoopChain | undefined> => {
    const r = await engine.query(`SELECT loop_last_tool, loop_last_args_hash, loop_repeats, loop_reflected FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
    const x = r.rows[0];
    if (!x) return undefined;
    const h = d.readBytes(x.loop_last_args_hash);
    return { lastTool: d.readText(x.loop_last_tool), lastArgsHash: h ? h.toString('hex') : null, repeats: d.readInt(x.loop_repeats)!, reflected: d.readBool(x.loop_reflected)! };
  };

  const appendIn = async (q: SqlTx, orgId: string, runId: string, seq: number, payload: string) =>
    firstWinsInsert(q, { table: 'run_events', key: { org_id: orgId, run_id: runId, seq: d.bindInt(seq) }, values: { v: d.bindInt(1), payload, created_at: STORE_NOW } });

  /** A late report (§4.4 `tool_call_late_reports`; (i)): a fresh id, first wins on its own key, never lost. */
  const lateIn = async (q: SqlTx, orgId: string, row: CallRow & { subjectId: string | null }, attempt: number, outcome: 'succeeded' | 'failed', output: unknown): Promise<string> => {
    const reportId = randomUUID();
    const same = outcome === 'succeeded' ? sameAsSettled(row, output) : null;
    await firstWinsInsert(q, { table: 'tool_call_late_reports', key: { org_id: orgId, report_id: reportId }, values: {
      call_id: row.callId, attempt: d.bindInt(attempt), outcome, result: outcome === 'succeeded' ? payloadJson(output) : null, same_as_settled: same, reported_at: STORE_NOW,
      run_id: row.runId, subject_id: row.subjectId,
    } });
    return reportId;
  };

  /** THE HOLDER IS ALIVE by the store's clock, for a holder whose call is `suspended` on its time-limit question (its body still runs). */
  const heldLiveByAge = async (q: SqlTx, orgId: string, callId: string): Promise<boolean> => {
    const r = await q.query(`SELECT CASE WHEN holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live FROM ${t('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
    return Number(r.rows[0]?.live) === 1;
  };

  /** A gate-3 decision's start (today `decide`): the run's row FOR UPDATE, THE RUN'S FENCE, no final ending, the call's row as read. */
  type Start = { go: false; answer: { outcome: 'no-run' | 'stale' | 'ended' } | { outcome: 'busy'; row: CallRow } } | { go: true; run: RunState; row: (CallRow & { subjectId: string | null }) | undefined };
  const decisionStart = async (q: SqlTx, orgId: string, i: { runId: string; attemptEpoch: number; call: GatedFacts; over?: { state: string; claimEpoch: number } }): Promise<Start> => {
    const run = await runIn(q, orgId, i.runId, 'exclusive');
    if (!run) return { go: false, answer: { outcome: 'no-run' } };
    if (run.epoch !== i.attemptEpoch) return { go: false, answer: { outcome: 'stale' } };
    if (run.final) return { go: false, answer: { outcome: 'ended' } };
    const row = await callIn(q, orgId, i.call.callId, 'exclusive');
    if (row && !isSeatOnly(row) && !(i.over && i.over.state === row.state && i.over.claimEpoch === row.claimEpoch)) return { go: false, answer: { outcome: 'busy', row } };
    return { go: true, run, row };
  };

  /**
   * A decision written over no record (the call's FIRST WRITE: its row inserted with `result` in the same statement and
   * `ord = runs.next_ord + 1`) or over the row as read; its own lists. Its `ord`.
   */
  const decideIn = async (q: SqlTx, orgId: string, run: RunState, runId: string, row: CallRow | undefined, call: GatedFacts, set: { state: DecideCallInput['state']; result: string | null }): Promise<number> => {
    const ord = row?.ord ?? run.nextOrd + 1;
    const values = { state: set.state, result: set.result, settled_at: STORE_NOW, resolved_call_ids: jsonText([call.toolCallId]), resolved_by: jsonText([{ runId, toolCallId: call.toolCallId }]) };
    if (!row) await firstWinsInsert(q, { table: 'tool_calls', key: { org_id: orgId, call_id: call.callId }, values: newCallValues(q, runId, call, { ...values, claim_epoch: d.bindInt(0), ord: d.bindInt(ord) }) });
    else if ((await update(q, 'tool_calls', { ...values, ...historySet(row, false), ord: d.bindInt(ord) }, { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) })) !== 1) throw new Rollback({ outcome: 'busy', row });
    const counted = row === undefined || row.ord === null;
    if (counted) await q.query(`UPDATE ${t('runs')} SET next_ord = $1, tool_calls = tool_calls + 1, last_activity_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3`, [d.bindInt(ord), orgId, runId]);
    if (row) await flipSeatIn(q, orgId, row, false);
    // The feed LAST (P5-12): `tool_calls` moved (a shown column), or the suspended count with it.
    if (row?.state === 'suspended') await leaveSuspendedIn(q, orgId, runId, run, { toolCallId: row.toolCallId });
    else if (counted) await recordRunChangeIn(q, orgId, runId);
    return ord;
  };

  /** A person's "no" standing for the call: its latest approval question answered no (a `suspended` row), or a kept "no" over an attempt answered "it did not run". */
  const standingNo = async (q: SqlTx, orgId: string, runId: string, row: CallRow, callAddress: string): Promise<boolean> => {
    const cah = d.bindBytes(callAddressHash(callAddress));
    q.locks.note('questions', [orgId, runId, callAddressHash(callAddress).toString('hex')], 'shared');
    if (row.state === 'suspended') {
      const r = await q.query(`SELECT status, answer_decision FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3 AND ${d.id('kind')} NOT IN ('outcome', 'nested') ORDER BY question_no DESC LIMIT 1`, [orgId, runId, cah]);
      return r.rows[0] !== undefined && d.readText(r.rows[0].status) === 'answered' && d.readBool(r.rows[0].answer_decision) === false;
    }
    if (row.declaredNotDone === undefined || row.declaredNotDone === null) return false;
    q.locks.note('call_denials', [orgId, runId, callAddressHash(callAddress).toString('hex')], 'shared');
    return (await q.query(`SELECT 1 AS found FROM ${t('call_denials')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3`, [orgId, runId, cah])).rows.length > 0;
  };

  const impl: Omit<ToolCallsImpl, 'window'> = {
    // The run's row read shared first (the event's owner, R13): a run that is gone (erased) takes no event — no orphan
    // event outlives an erasure; then the first-wins insert of the `seq`.
    appendRunEvent: (orgId, runId, seq, payload) => tx('toolCalls.appendRunEvent', async (q) => {
      if (!(await runIn(q, orgId, runId, 'shared'))) return 'lost' as const;
      return (await appendIn(q, orgId, runId, seq, payload)) === 'inserted' ? 'appended' as const : 'lost' as const;
    }),

    takeSeat: (orgId, i) => tx('toolCalls.takeSeat', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      if (run.final) return { outcome: 'ended' };
      await firstWinsInsert(q, { table: 'tool_calls', key: { org_id: orgId, call_id: i.call.callId }, values: newCallValues(q, i.runId, i.call, { state: 'running', claim_epoch: d.bindInt(0) }) });
      // `none → held`, not over a canceled row (Y13); a call found `held` (an earlier pass died holding it) takes nothing (Z1).
      // The pass's token registers on the seat it takes or finds held (`seat_holders`), under the call row's lock.
      const mine = i.passToken === null ? undefined : await callIn(q, orgId, i.call.callId, 'exclusive');
      if (mine && mine.seatState === 'held' && mine.state !== 'canceled') {
        // A seat held by a pass that registered no token (unknown holders) stays so: no release may free it.
        const holders = mine.seatHolders;
        if (holders && !holders.includes(i.passToken!)) await update(q, 'tool_calls', { seat_holders: jsonText([...holders, i.passToken]) }, { org_id: orgId, call_id: i.call.callId, seat_state: 'held' });
        return { outcome: 'kept' };
      }
      const holders = i.passToken === null ? {} : { seat_holders: jsonText([i.passToken]) };
      if ((await update(q, 'tool_calls', { seat_state: 'held', ...holders }, { org_id: orgId, call_id: i.call.callId, seat_state: 'none' }, ` AND state <> 'canceled'`)) !== 1) return { outcome: 'kept' };
      const root = i.call.requestRootId;
      q.locks.note('request_totals', [orgId, root], 'exclusive');
      const returning = d.name === 'postgres' || d.name === 'sqlite' ? ' RETURNING succeeded_tool_calls, seats' : '';
      const u = await q.query(`UPDATE ${t('request_totals')} SET seats = seats + 1 WHERE org_id = $1 AND request_root_id = $2${returning}`, [orgId, root]);
      let after: Row | undefined;
      if (u.rowCount === 0) {
        if (!i.placeholderRoot) throw new Rollback({ outcome: 'no-request' });
        const zero = d.bindInt(0);
        await firstWinsInsert(q, { table: 'request_totals', key: { org_id: orgId, request_root_id: root }, values: { total_tokens: zero, cost_usd: d.bindMoney(nanoToMoney(0n)), succeeded_tool_calls: zero, seats: d.bindInt(1), slot_version: zero } });
        after = { succeeded_tool_calls: 0, seats: 1 };
      } else {
        after = returning ? u.rows[0] : (await q.query(`SELECT succeeded_tool_calls, seats FROM ${t('request_totals')} WHERE org_id = $1 AND request_root_id = $2`, [orgId, root])).rows[0];
      }
      // Over the cap the transaction rolls back: the call's `seat_state` stays `none` (`limits.ts:574-586`).
      if (d.readInt(after!.succeeded_tool_calls)! + d.readInt(after!.seats)! > i.maxToolCalls) throw new Rollback({ outcome: 'refused' });
      return { outcome: 'taken' };
    }),

    takeSlot: (orgId, i) => tx('toolCalls.takeSlot', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      // 1. The request's takers serialized on its totals row.
      q.locks.note('request_totals', [orgId, i.requestRootId], 'exclusive');
      const u = await q.query(`UPDATE ${t('request_totals')} SET slot_version = slot_version + 1 WHERE org_id = $1 AND request_root_id = $2`, [orgId, i.requestRootId]);
      if (u.rowCount === 0) {
        if (!i.placeholderRoot) throw new Rollback({ outcome: 'no-request' });
        const zero = d.bindInt(0);
        await firstWinsInsert(q, { table: 'request_totals', key: { org_id: orgId, request_root_id: i.requestRootId }, values: { total_tokens: zero, cost_usd: d.bindMoney(nanoToMoney(0n)), succeeded_tool_calls: zero, seats: zero, slot_version: d.bindInt(1) } });
      }
      // 2. The request's rows past their own time limit go; 3. the others counted.
      q.locks.note('request_slots', [orgId, i.requestRootId], 'exclusive');
      await q.query(`DELETE FROM ${t('request_slots')} WHERE org_id = $1 AND request_root_id = $2 AND expires_at <= ${d.storeNow}`, [orgId, i.requestRootId]);
      const c = await q.query(`SELECT COUNT(*) AS n FROM ${t('request_slots')} WHERE org_id = $1 AND request_root_id = $2 AND holder_call_id <> $3`, [orgId, i.requestRootId, i.callId]);
      if (d.readInt(c.rows[0]!.n)! >= i.maxConcurrency) throw new Rollback({ outcome: 'full' });
      const expires = d.plusMs(d.storeNow, String(i.claimTtlMs));
      const tail = isMysql(d)
        ? `ON DUPLICATE KEY UPDATE run_id = VALUES(run_id), taken_at = VALUES(taken_at), expires_at = VALUES(expires_at)`
        : `ON CONFLICT (org_id, request_root_id, holder_call_id) DO UPDATE SET run_id = excluded.run_id, taken_at = excluded.taken_at, expires_at = excluded.expires_at`;
      q.locks.note('request_slots', [orgId, i.requestRootId, i.callId], 'exclusive');
      await q.query(`INSERT INTO ${t('request_slots')} (org_id, request_root_id, holder_call_id, run_id, taken_at, expires_at) VALUES ($1, $2, $3, $4, ${d.storeNow}, ${expires}) ${tail}`, [orgId, i.requestRootId, i.callId, i.runId]);
      return { outcome: 'taken' };
    }),

    takeClaim: (orgId, i) => tx('toolCalls.takeClaim', async (q): Promise<ClaimAnswer> => {
      // The run's row first, FOR UPDATE (it may move `suspended_count` and takes `next_ord`; W11), conditional on THE RUN'S FENCE.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      // A CONDEMNED RUN takes no claim (B4 S6): read under the run's lock "unwind a run" and "condemn a background call's
      // task" write `compensated_at` under, so a condemnation is either seen here or lands after a claim its unwind reads.
      // A task's (`task:` id) launcher's mark is read too (plain: the mark and the task's `compensated_at` are written in one transaction).
      if (run.compensated || (runIdFamilyOf(i.runId) === 'task' && (await q.query(`SELECT 1 AS found FROM ${t('tool_calls')} WHERE org_id = $1 AND task_run_id = $2 AND task_condemned_at IS NOT NULL`, [orgId, i.runId])).rows.length > 0)) {
        return { outcome: 'condemned' };
      }
      const row = await callIn(q, orgId, i.call.callId, 'exclusive');
      if (run.final) {
        // Refused after a final ending (Z4, Z1): no claim; the call `canceled`, its seat back, its slot deleted. An answered
        // call and an EXECUTING one (a running claim of another pass) are not touched: THE ENDING PACKAGE settles those.
        if (row && !ANSWERS.has(row.state) && row.state !== 'canceled' && !(row.state === 'running' && row.holdId !== null)) {
          await update(q, 'tool_calls', { state: 'canceled', settled_at: STORE_NOW }, { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) });
          await flipSeatIn(q, orgId, row, false);
          await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
          if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
        }
        return { outcome: 'ended' };
      }
      const takesOver = row !== undefined && !isSeatOnly(row);
      if (takesOver && !(i.over && i.over.state === row.state && i.over.claimEpoch === row.claimEpoch)) return { outcome: 'busy', row };
      // A PERSON'S STANDING "NO" FENCES THE TAKEOVER: read under the run's and the call's locks the answer writes under,
      // so a "no" and this take are ordered — the answer lands first and the take writes `denied`, or the take lands first
      // and the answer meets a live claim (has run: ignored). Never both.
      if (takesOver && i.refusal !== null && (await standingNo(q, orgId, i.runId, row, i.call.callAddress))) {
        return { outcome: 'refused', ord: await decideIn(q, orgId, run, i.runId, row, i.call, { state: 'denied', result: i.refusal }) };
      }
      const attempt = nextAttempt(row);
      // THE CALL'S ORDER: this claim is the call's first write when its `ord` is still NULL (PL57c).
      const ord = row?.ord ?? run.nextOrd + 1;
      const claim = {
        state: 'running', holder_hold_id: i.holdId, holder_process_id: i.processId, claim_ttl_ms: d.bindInt(i.claimTtlMs), attempt: d.bindInt(attempt), renewed_at: STORE_NOW,
        settled_at: null, result: null, error: null, did_not_run: null, concluded_dead_at: null, declared_not_done: null, declared_not_done_attempts: null,
        resolved_call_ids: null, resolved_by: null, event_seq: null, ord: d.bindInt(ord),
        // The attempt's planned side records, as today's running stamp carries them (a takeover's own plan, or none).
        side_records: i.sideRecords,
      };
      const epoch = (row?.claimEpoch ?? 0) + 1;
      if (!row) {
        await firstWinsInsert(q, { table: 'tool_calls', key: { org_id: orgId, call_id: i.call.callId }, values: newCallValues(q, i.runId, i.call, { ...claim, claim_epoch: d.bindInt(1) }) });
      } else {
        // The take over the row as read (`WHERE` the state and holder it read); the idempotency key once (the first record's).
        // The person's answer the replaced attempt was given stays on the claim as history (AC3, AE2; W10 `answers` kept).
        const n = await update(q, 'tool_calls', { ...claim, ...historySet(row, false), claim_epoch: d.bindInt(epoch), idempotency_key: row.idempotencyKey ?? i.call.idempotencyKey ?? null },
          { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) });
        if (n !== 1) return { outcome: 'busy', row };
      }
      if (row?.ord === null || row === undefined) {
        // The tool record's first write: `next_ord` and the run's record count (§4.1), and `last_activity_at`.
        await q.query(`UPDATE ${t('runs')} SET next_ord = $1, tool_calls = tool_calls + 1, last_activity_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3`, [d.bindInt(ord), orgId, i.runId]);
      }
      if (row?.state === 'suspended') {
        // A resumed call leaves `suspended` here: the count and its question `answered → closed`.
        // `questions.call_id` is the provider's id of the call (today's `approval:<toolCallId>` key).
        await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
      } else if (row === undefined || row.ord === null) {
        // The first write moves `tool_calls` on the run's row: the feed records the change (THE RULE, P5-12), last.
        await recordRunChangeIn(q, orgId, i.runId);
      }
      return { outcome: 'taken', ord, holder: { callId: i.call.callId, claimEpoch: epoch, holdId: i.holdId, attempt }, ...(row ? { prior: row } : {}) };
    }),

    renewClaim: (orgId, i) => tx('toolCalls.renewClaim', async (q) => {
      // NOT holder state of the run (Y1): `runs` share-locked first, fenced only by the claim's own holder and epoch.
      if (!(await runIn(q, orgId, i.runId, 'shared'))) {
        // A RENEWAL THAT OUTLIVED ITS RUN (PG2): the kept claim alone, by its hold; no `runs` lock to take (R13 kept by skipping).
        if (!i.sides?.length) return { outcome: 'no-run' };
        return (await renewOutlivedIn(q, keys, orgId, i.holder.holdId, i.sides)) > 0 ? { outcome: 'outlived' } : { outcome: 'no-run' };
      }
      q.locks.note('tool_calls', [orgId, i.holder.callId], 'exclusive');
      // The holder's renewal outranks the engine's "concluded dead" mark (AG1): it lands over it and clears it.
      const n = await update(q, 'tool_calls', { renewed_at: STORE_NOW, concluded_dead_at: null },
        { org_id: orgId, call_id: i.holder.callId, claim_epoch: d.bindInt(i.holder.claimEpoch), holder_hold_id: i.holder.holdId, declared_not_done: null }, OWN_STATES);
      if (n !== 1) return { outcome: 'lost' };
      // Its side rows in flight age with the claim (`attempt.ts:685-698`): renewed in the same transaction, `call_claims` before the slot.
      if (i.sides?.length) await renewSidesIn(q, keys, orgId, i.holder, i.sides);
      if (i.slotRequestRootId !== undefined) {
        const key = [orgId, i.slotRequestRootId, i.holder.callId];
        q.locks.note('request_slots', key, 'exclusive');
        const ttl = await q.query(`SELECT claim_ttl_ms FROM ${t('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, i.holder.callId]);
        const expires = d.plusMs(d.storeNow, String(d.readInt(ttl.rows[0]!.claim_ttl_ms)));
        const s = await q.query(`UPDATE ${t('request_slots')} SET expires_at = ${expires} WHERE org_id = $1 AND request_root_id = $2 AND holder_call_id = $3`, key);
        // Its row gone (a taker deleted it after a long pause): inserted again WITHOUT the cap check (W12, PG10).
        if (s.rowCount === 0) await q.query(`INSERT INTO ${t('request_slots')} (org_id, request_root_id, holder_call_id, run_id, taken_at, expires_at) VALUES ($1, $2, $3, $4, ${d.storeNow}, ${expires})`, [...key, i.runId]);
      }
      return { outcome: 'renewed' };
    }),

    async endCall(orgId, i): Promise<EndAnswer> {
      // THE FACT: `runs` FOR UPDATE first (W7, W11), then the call's row; the state write fenced by the holder's own claim (NR1, Y14).
      const succeeded = i.ending.state === 'succeeded';
      const isLiveSide = i.isLiveSide ?? ((r: { liveByAge: boolean }) => r.liveByAge);
      const fact = await tx('toolCalls.endCall', async (q): Promise<EndAnswer | 'miss'> => {
        const run = await runIn(q, orgId, i.runId, 'exclusive');
        if (!run) {
          // THE SETTLE OF A CLAIM THAT OUTLIVED ITS RUN (PG3): `call_claims` only, on its kept `erased` claims by its hold.
          if (!i.sides?.length) return { outcome: 'no-run' };
          return { outcome: 'no-run', outlived: await settleOutlivedIn(q, keys, orgId, i.holder.holdId, i.sides, succeeded) };
        }
        const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
        if (!isOwn(row, i.holder)) return 'miss';
        // THE ONE RULE (§8 "a success lands on a side record"): the side rows FIRST, under the call row's lock, then the call's `succeeded`.
        let sides: SideOutcome[] | undefined;
        if (succeeded && i.sides?.length) sides = await successSidesIn(q, keys, orgId, row.callId, i.sides, run.owner, isLiveSide);
        const n = await update(q, 'tool_calls', endingSet(row, i.ending),
          { org_id: orgId, call_id: row.callId, claim_epoch: d.bindInt(i.holder.claimEpoch), holder_hold_id: i.holder.holdId, declared_not_done: null }, OWN_STATES);
        // A call write that matches no row leaves no side row (the whole transaction rolled back).
        if (n !== 1) throw new Rollback('miss');
        // Any other ending gives back the side rows the call holds (today `settle` → `releaseMarkers`), unless the body asked a question.
        if (!succeeded && i.sides?.length && !i.keepSides) sides = await giveBackSidesIn(q, keys, orgId, i.holder, i.runId, i.sides.filter((s) => s.kind !== 'sem'));
        // A body that finished after its time-limit question: the call leaves `suspended`, its question closes, a parked run wakes.
        if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId, wake: true });
        await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
        // The seat flip and the slot's delete only after that update matched (NR1).
        // A count is the call's (every holder's seat is counted); an end with no count ends this pass only (`passEndsIn`).
        let counted = false;
        if (countable(i.ending, row)) {
          counted = await flipSeatIn(q, orgId, row, true);
          await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
        } else await passEndsIn(q, orgId, row, i.holder.holdId);
        return { outcome: 'written', counted, ...(sides ? { sides } : {}) };
      });
      if (fact !== 'miss') return fact;
      // THE MISS (PL125f; today's `Attempt.succeed`, `attempt.ts:463-483`, and `fail`, `:445-454`).
      const output = i.ending.state === 'succeeded' ? i.ending.result : undefined;
      for (let round = 0; round < 3; round++) {
        const seen = await impl.readCall(orgId, { callId: i.holder.callId });
        if (!seen) return { outcome: 'lost' };
        const late = async (): Promise<EndAnswer> => tx('toolCalls.endCall', async (q): Promise<EndAnswer> => {
          if (!(await runIn(q, orgId, i.runId, 'exclusive'))) return { outcome: 'no-run' };
          const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
          if (!row) return { outcome: 'lost' };
          const reportId = await lateIn(q, orgId, row, i.holder.attempt, i.ending.state === 'succeeded' ? 'succeeded' : 'failed', output);
          await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
          // Its only seat write is THE COUNT of a countable outcome (PF3): `none → counted` or `held → counted`.
          const counted = row.seatState !== 'counted' ? await flipSeatIn(q, orgId, row, true) : false;
          return { outcome: 'late', reportId, counted };
        });
        if (i.ending.state !== 'succeeded') {
          // A lost failure writes nothing, except a late report of a countable failure (§4.4 `tool_call_late_reports`).
          return countable(i.ending, seen) ? late() : { outcome: 'lost' };
        }
        const live = seen.state === 'running' && seen.holdId !== null && (i.isLive ? await i.isLive(seen) : seen.liveByAge);
        if (ANSWERS.has(seen.state) || live) return late();
        // Neither an answer nor live: the success is written over the row as read in this round, with no slot delete.
        const over = await tx('toolCalls.endCall', async (q): Promise<EndAnswer | 'again'> => {
          const run = await runIn(q, orgId, i.runId, 'exclusive');
          if (!run) return { outcome: 'no-run' };
          const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
          if (!row) return { outcome: 'lost' };
          if (row.state !== seen.state || row.claimEpoch !== seen.claimEpoch) return 'again';
          // A lost success that is still the call's fact lands on its side rows by THE ONE RULE, before the call's write.
          const sides = i.sides?.length ? await successSidesIn(q, keys, orgId, row.callId, i.sides, run.owner, isLiveSide) : undefined;
          // A success over an attempt a person answered "it did not run" keeps that answer as overruled (W18; today `overruledAnswer`).
          const n = await update(q, 'tool_calls', { ...endingSet(row, i.ending), ...historySet(row, true) }, { org_id: orgId, call_id: row.callId, state: seen.state, claim_epoch: d.bindInt(seen.claimEpoch) });
          if (n !== 1) throw new Rollback('again');
          if (seen.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId, wake: true });
          await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
          const counted = await flipSeatIn(q, orgId, row, countable(i.ending, row));
          return { outcome: 'written-over', counted, ...(sides ? { sides } : {}) };
        });
        if (over !== 'again') return over;
      }
      return { outcome: 'lost' };
    },

    recordSettledEvent: (orgId, i) => tx('toolCalls.recordSettledEvent', async (q) => {
      // The holder's half, conditional on `attempt_epoch = :mine` AND on `event_seq IS NULL` (NR3).
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.eventSeq !== null) return { outcome: 'already' };
      if ((await appendIn(q, orgId, i.runId, i.seq, i.payload)) === 'existed') throw new Rollback({ outcome: 'lost' });
      await update(q, 'tool_calls', { event_seq: d.bindInt(i.seq) }, { org_id: orgId, call_id: i.callId });
      // `runs.succeeded_tool_calls` (display), by the count's rule; a shown counter: the feed last.
      if ((row.state === 'succeeded' && !row.delegation) || (row.state === 'failed' && row.sideEffect)) {
        await q.query(`UPDATE ${t('runs')} SET succeeded_tool_calls = succeeded_tool_calls + 1, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2`, [orgId, i.runId]);
        await recordRunChangeIn(q, orgId, i.runId);
      }
      return { outcome: 'appended' };
    }),

    giveBack: (orgId, i) => tx('toolCalls.giveBack', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await callIn(q, orgId, i.holder.callId, 'exclusive');
      if (!row || row.state !== 'running' || !isOwn(row, i.holder)) return { outcome: 'lost' };
      const p = i.prior && i.prior.state !== 'given_back' && !isSeatOnly(i.prior) ? i.prior : undefined;
      // On a run with a FINAL ENDING the give-back also settles the call `canceled` (B1).
      const back: Record<string, unknown> = run.final ? { state: 'canceled', settled_at: STORE_NOW }
        : p ? {
          // The record that stood before the claim, put back (`attempt.ts:538-541`).
          state: p.state, attempt: p.attempt === null ? null : d.bindInt(p.attempt), result: payloadJson(p.result), error: payloadJson(p.error), did_not_run: p.didNotRun,
          resolved_call_ids: jsonText(p.resolvedCallIds ?? undefined), resolved_by: jsonText(p.resolvedBy ?? undefined), settled_at: p.settledAt, declared_not_done: jsonText(p.declaredNotDone),
          side_records: jsonText(p.sideRecords),
          // VERBATIM (W14): the prior attempt's own lease and history, so a dead claim put back reads as that attempt again —
          // judged by its own stamp, never as this live holder's — and every answer it carried stays with it.
          holder_hold_id: p.holdId, holder_process_id: p.processId, claim_ttl_ms: p.claimTtlMs === null ? null : d.bindInt(p.claimTtlMs), renewed_at: p.renewedAt,
          concluded_dead_at: p.concludedDeadAt, declared_not_done_attempts: p.declaredNotDoneAttempts === null ? null : d.bindInt(p.declaredNotDoneAttempts),
          answers: jsonText(p.answers ?? undefined), overruled_answer: jsonText(p.overruledAnswer), prior_failure: jsonText(p.priorFailure),
          side_records_due: p.sideRecordsDue ? d.bindBool(true) : null,
        }
        // None stood before it: released, not started (today `{ status: 'released', notStarted: true }`).
          : { state: 'given_back', settled_at: STORE_NOW };
      const n = await update(q, 'tool_calls', back, { org_id: orgId, call_id: row.callId, claim_epoch: d.bindInt(i.holder.claimEpoch), holder_hold_id: i.holder.holdId, state: 'running', declared_not_done: null });
      if (n !== 1) return { outcome: 'lost' };
      // The side rows go back with the claim (today `release` → `releaseMarkers`; a `sem` row removed, "the semantic record" (3)).
      if (i.sides?.length) await giveBackSidesIn(q, keys, orgId, i.holder, i.runId, i.sides);
      // After a final ending no later pass comes: the seat goes back whole; else only this pass's hold of it.
      await passEndsIn(q, orgId, row, run.final ? undefined : i.holder.holdId);
      return { outcome: run.final ? 'canceled' : 'given-back' };
    }),

    decideCall: (orgId, i) => tx('toolCalls.decideCall', async (q) => {
      const pre = await decisionStart(q, orgId, i);
      if (!pre.go) return pre.answer;
      return { outcome: 'decided', ord: await decideIn(q, orgId, pre.run, i.runId, pre.row, i.call, { state: i.state, result: i.result }) };
    }),

    concludeDead: (orgId, i) => tx('toolCalls.concludeDead', async (q) => {
      // Over the claim as read only (today a compare-and-set over the record judged), never a second time. The renewal
      // stamp is part of the claim as read (a renewal changes neither epoch nor hold): a renewal since the read refuses.
      const n = await update(q, 'tool_calls', { concluded_dead_at: STORE_NOW },
        { org_id: orgId, call_id: i.callId, state: 'running', claim_epoch: d.bindInt(i.claimEpoch), holder_hold_id: i.holdId, renewed_at: i.renewedAt, concluded_dead_at: null });
      return n === 1 ? 'marked' : 'unchanged';
    }),

    markNotRun: (orgId, i) => tx('toolCalls.markNotRun', async (q) => {
      // Only a `failed` row as read and not marked yet (today `plainFailure`'s compare-and-set over the record it read).
      const n = await update(q, 'tool_calls', { did_not_run: d.bindBool(true) },
        { org_id: orgId, call_id: i.callId, state: 'failed', claim_epoch: d.bindInt(i.claimEpoch) }, ` AND (did_not_run IS NULL OR did_not_run = ${d.name === 'postgres' ? 'false' : '0'})`);
      return n === 1 ? 'marked' : 'unchanged';
    }),

    settleCall: (orgId, i) => tx('toolCalls.settleCall', async (q): Promise<SettleCallAnswer> => {
      // T-LAD (W4): the run's row FOR UPDATE, the call's row, its side rows (THE ONE RULE), then the seat and the slot (R13).
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row) return { outcome: 'gone' };
      // Only over the record as judged (its state, claim epoch and attempt: today's `recordId`), LIVENESS FIRST: a live holder settles its own.
      if (row.state !== i.judged.state || row.claimEpoch !== i.judged.claimEpoch || row.attempt !== i.judged.attempt || ANSWERS.has(row.state)) return { outcome: 'moved', row };
      // A person's "it did not run" that landed after the judgement (X4): the record is not the one judged.
      if ((row.declaredNotDone === null || row.declaredNotDone === undefined ? null : row.declaredNotDoneAttempts) !== i.judged.declaredNotDoneAttempts) return { outcome: 'moved', row };
      if (row.state === 'running' && row.holdId !== null && (i.isLive ? await i.isLive(row) : row.liveByAge)) return { outcome: 'moved', row };
      const isLiveSide = i.isLiveSide ?? ((r: { liveByAge: boolean }) => r.liveByAge);
      const sides = i.sides?.length ? await successSidesIn(q, keys, orgId, row.callId, i.sides, run.owner, isLiveSide) : undefined;
      // `attempt`: the bodies that started (today `attemptsInDoubt`): a question's own counter, else the attempt's (at least 1).
      const attempt = row.state === 'suspended' ? row.attempt : (row.attempt ?? 1);
      const n = await update(q, 'tool_calls', {
        ...endingSet(row, { state: 'succeeded', result: undefined }), result: i.result, attempt: attempt === null ? null : d.bindInt(attempt), prior_failure: i.priorFailure,
        side_records: i.sideRecords, ...historySet(row, true),
        // A person's "it ran": who declared it, when (the store's clock) and the note (THE RESOLUTION COLUMNS).
        ...(i.declaredBy ? { declared_by: i.declaredBy.by, declared_at: STORE_NOW, declared_note: i.declaredBy.note } : {}),
      }, { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) });
      if (n !== 1) throw new Rollback({ outcome: 'moved', row });
      if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
      // A person's "it ran" (or recover()'s) settles the call: a run parked on it is woken in the same transaction.
      await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
      const counted = await flipSeatIn(q, orgId, row, countable({ state: 'succeeded', result: undefined }, row));
      await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
      return { outcome: 'settled', counted, ...(sides ? { sides } : {}) };
    }),

    settleCallDue: (orgId, i) => tx('toolCalls.settleCallDue', async (q) => {
      // T-LAD (W3): the run's row FOR UPDATE, the call's row, its side rows first (THE ONE RULE), then the mark cleared.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return 'no-run';
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.state !== 'succeeded' || !row.sideRecordsDue) return 'moved';
      if (i.sides?.length) await successSidesIn(q, keys, orgId, row.callId, i.sides, run.owner, i.isLiveSide ?? ((r: { liveByAge: boolean }) => r.liveByAge));
      await update(q, 'tool_calls', { side_records_due: null }, { org_id: orgId, call_id: row.callId, state: 'succeeded' });
      return 'written';
    }),

    releasePass: (orgId, i) => tx('toolCalls.releasePass', async (q) => {
      // R13: the run's row (shared), then the call's row FOR UPDATE, then the totals and the slot.
      if (!(await runIn(q, orgId, i.runId, 'shared'))) return 'no-run';
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.seatState !== 'held' || !row.seatHolders || !row.seatHolders.includes(i.passToken)) return 'none';
      const rest = row.seatHolders.filter((x) => x !== i.passToken);
      // Another pass holds the seat, or a live claim holds the call (it settles the seat itself): only this token leaves.
      const claimed = row.state === 'running' && row.holdId !== null && row.holdId !== i.passToken;
      if (rest.length > 0 || claimed) {
        await update(q, 'tool_calls', { seat_holders: jsonText(rest) }, { org_id: orgId, call_id: row.callId, seat_state: 'held' });
        return 'kept';
      }
      await flipSeatIn(q, orgId, row, false);
      await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
      return 'freed';
    }),

    async readCall(orgId, by) {
      const where = 'callId' in by ? ['call_id = $2', [by.callId]] as const : ['run_id = $2 AND tool_call_id = $3', [by.runId, by.toolCallId]] as const;
      const r = await engine.query(`SELECT ${callCols(d).join(', ')} FROM ${t('tool_calls')} WHERE org_id = $1 AND ${where[0]}`, [orgId, ...where[1]]);
      return r.rows[0] ? callOf(d, r.rows[0]) : undefined;
    },

    async listRunCalls(orgId, runId): Promise<RunCallRow[]> {
      // On `tool_calls_run (org_id, run_id)`; the rows whole, with THE WINDOW REFERENCE.
      const r = await engine.query(
        `SELECT ${callCols(d).join(', ')}, window_pointed, source_scope_kind, source_scope_id, source_tool_name FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2${whileRunIs(d)}`,
        [orgId, runId],
      );
      return r.rows.map((x) => {
        const c = callOf(d, x);
        const sk = d.readText(x.source_scope_kind);
        return {
          ...c, windowPointed: d.readBool(x.window_pointed) === true,
          source: sk === null ? null : { scopeKind: sk as 'request' | 'thread' | 'org', scopeId: d.readText(x.source_scope_id)!, toolName: d.readText(x.source_tool_name)!, digest: c.argsHash ?? '' },
        };
      });
    },

    async readLateReports(orgId, callId): Promise<LateReport[]> {
      const r = await engine.query(
        `SELECT report_id, ${d.id('attempt')}, outcome, ${jsonSel(d, 'result')}, same_as_settled, ${d.exactTimeRead('reported_at')} AS reported_at FROM ${t('tool_call_late_reports')} WHERE org_id = $1 AND call_id = $2 ORDER BY reported_at, report_id`,
        [orgId, callId],
      );
      return r.rows.map((x) => ({ reportId: d.readText(x.report_id)!, attempt: d.readInt(x.attempt), outcome: d.readText(x.outcome) as 'succeeded' | 'failed', result: payloadRead(d.readText(x.result)), sameAsSettled: d.readBool(x.same_as_settled), reportedAt: d.readTime(x.reported_at)! }));
    },

    recordTaint: (orgId, i) => tx('toolCalls.recordTaint', async (q) => {
      // A fact write (R13): the run's row locked; `run_taints` first wins; then THE THREAD'S TAINT MARK.
      if (!(await runIn(q, orgId, i.runId, 'exclusive'))) return { run: 'no-run' };
      const values = { at: STORE_NOW, source: i.source, tool_call_id: i.toolCallId, tool_name: i.toolName, reason: i.reason };
      const run = await firstWinsInsert(q, { table: 'run_taints', key: { org_id: orgId, run_id: i.runId, slot: 'first' }, values });
      if (i.threadId === null) return { run: run === 'inserted' ? 'written' : 'kept' };
      // The direct mark of a run (`__gnl_taint_direct`), only for a source that is not `inherited`.
      const direct = i.source !== 'inherited' ? await firstWinsInsert(q, { table: 'run_taints', key: { org_id: orgId, run_id: i.runId, slot: 'direct' }, values }) : undefined;
      q.locks.note('threads', [orgId, i.threadId], 'exclusive');
      const th = await q.query(
        `UPDATE ${t('threads')} SET taint_at = ${d.storeNow}, taint_source = $1, taint_tool_call_id = $2, taint_tool_name = $3, taint_reason = $4 WHERE org_id = $5 AND thread_id = $6 AND state = 'live' AND taint_at IS NULL`,
        [i.source, i.toolCallId, i.toolName, i.reason, orgId, i.threadId],
      );
      return { run: run === 'inserted' ? 'written' : 'kept', thread: th.rowCount === 1 ? 'written' : 'kept', ...(direct ? { direct: direct === 'inserted' ? 'written' as const : 'kept' as const } : {}) };
    }),

    async readTaint(orgId, runId, slot): Promise<RunTaintRow | undefined> {
      const r = await engine.query(`SELECT ${d.exactTimeRead('at')} AS ${d.id('at')}, source, tool_call_id, tool_name, reason FROM ${t('run_taints')} WHERE org_id = $1 AND run_id = $2 AND slot = $3`, [orgId, runId, slot]);
      const x = r.rows[0];
      if (!x) return undefined;
      const reason = d.readText(x.reason);
      return { at: d.readTime(x.at)!, source: d.readText(x.source) as RunTaintRow['source'], toolCallId: d.readText(x.tool_call_id)!, toolName: d.readText(x.tool_name)!, ...(reason !== null ? { reason } : {}) };
    },

    async readThreadTaint(orgId, threadId): Promise<ThreadTaintRow | undefined> {
      const r = await engine.query(
        `SELECT ${d.exactTimeRead('taint_at')} AS taint_at, taint_source, taint_tool_call_id, taint_tool_name, taint_reason, ${d.jsonRead('taint_prov')}, taint_prov_overflow FROM ${t('threads')} WHERE org_id = $1 AND thread_id = $2`,
        [orgId, threadId],
      );
      const x = r.rows[0];
      if (!x) return undefined;
      const at = d.readTime(x.taint_at);
      const reason = d.readText(x.taint_reason);
      const hashes = parseJson(x.taint_prov) as string[] | undefined;
      return {
        ...(at !== null ? { mark: { at, source: d.readText(x.taint_source) as RunTaintRow['source'], toolCallId: d.readText(x.taint_tool_call_id)!, toolName: d.readText(x.taint_tool_name)!, ...(reason !== null ? { reason } : {}) } } : {}),
        ...(Array.isArray(hashes) ? { provenance: { hashes, ...(d.readBool(x.taint_prov_overflow) ? { overflow: true as const } : {}) } } : {}),
      };
    },

    mergeTaintProvenance: (orgId, threadId, hashes) => tx('toolCalls.mergeTaintProvenance', async (q) => {
      // The thread's row locked, its own two columns read and written (R12: never a condition on the whole row).
      const row = await lockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'exclusive', columns: ['state', d.jsonRead('taint_prov'), 'taint_prov_overflow'] });
      if (!row || d.readText(row.state) !== 'live') return 'no-thread';
      const stored = parseJson(row.taint_prov) as string[] | undefined;
      const next = mergedProvenance(Array.isArray(stored) ? { hashes: stored, overflow: d.readBool(row.taint_prov_overflow) === true } : undefined, hashes);
      await q.query(`UPDATE ${t('threads')} SET taint_prov = $1, taint_prov_overflow = $2 WHERE org_id = $3 AND thread_id = $4 AND state = 'live'`, [JSON.stringify(next.hashes), d.bindBool(next.overflow), orgId, threadId]);
      return 'merged';
    }),

    readLoopChain: (orgId, runId) => readChainOf(orgId, runId),
    readRunEpoch: async (orgId, runId) => {
      const r = await engine.query(`SELECT attempt_epoch FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      return r.rows[0] ? d.readInt(r.rows[0].attempt_epoch)! : undefined;
    },

    async readCounters(orgId, runId, requestRootId): Promise<CountersRead> {
      // One statement: the run's row and its request's row (by the run's `request_root_id`, else the given root),
      // so the two parts are read at one point of the store's history.
      const cols = 'model_steps, tool_calls, succeeded_tool_calls, input_tokens, output_tokens, total_tokens, cost_usd';
      const runPart = await engine.query(
        `SELECT r.request_root_id AS run_root, ${cols.split(', ').map((c) => `r.${c} AS r_${c}`).join(', ')}, q.request_root_id AS q_root, q.total_tokens AS q_total_tokens, q.cost_usd AS q_cost_usd, q.succeeded_tool_calls AS q_succeeded_tool_calls, q.seats AS q_seats `
          + `FROM ${t('runs')} r LEFT JOIN ${t('request_totals')} q ON q.org_id = r.org_id AND q.request_root_id = r.request_root_id WHERE r.org_id = $1 AND r.run_id = $2`,
        [orgId, runId],
      );
      const x = runPart.rows[0];
      const requestOf = (y: Row, p: string): RequestTotals | undefined => (d.readText(y[`${p}root`]) === null ? undefined : {
        requestRootId: d.readText(y[`${p}root`])!, totalTokens: d.readInt(y[`${p}total_tokens`])!, costUsd: d.readMoney(y[`${p}cost_usd`])!,
        succeededToolCalls: d.readInt(y[`${p}succeeded_tool_calls`])!, seats: d.readInt(y[`${p}seats`])!,
      });
      if (x) {
        const run: RunCounters = {
          modelSteps: d.readInt(x.r_model_steps)!, toolCalls: d.readInt(x.r_tool_calls)!, succeededToolCalls: d.readInt(x.r_succeeded_tool_calls)!,
          inputTokens: d.readInt(x.r_input_tokens)!, outputTokens: d.readInt(x.r_output_tokens)!, totalTokens: d.readInt(x.r_total_tokens)!, costUsd: d.readMoney(x.r_cost_usd)!,
        };
        const request = requestOf(x, 'q_');
        return request ? { run, request } : { run };
      }
      if (requestRootId === undefined) return {};
      const q = (await engine.query(
        `SELECT request_root_id AS q_root, total_tokens AS q_total_tokens, cost_usd AS q_cost_usd, succeeded_tool_calls AS q_succeeded_tool_calls, seats AS q_seats FROM ${t('request_totals')} WHERE org_id = $1 AND request_root_id = $2`,
        [orgId, requestRootId],
      )).rows[0];
      const request = q ? requestOf(q, 'q_') : undefined;
      return request ? { request } : {};
    },

    claimJudgeSlot: (orgId, runId, slotNo, toolCallId) => tx('toolCalls.claimJudgeSlot', async (q) => {
      if (!(await runIn(q, orgId, runId, 'shared'))) return 'no-run';
      const won = await firstWinsInsert(q, { table: 'judge_slots', key: { org_id: orgId, run_id: runId, slot_no: d.bindInt(slotNo) }, values: { tool_call_id: toolCallId, at: STORE_NOW } });
      return won === 'inserted' ? 'claimed' : 'taken';
    }),

    async recordLoopChain(orgId, i): Promise<LoopChain | undefined> {
      const read = () => readChainOf(orgId, i.runId);
      const write = (cur: LoopChain, next: LoopChain, compare: boolean) => tx('toolCalls.recordLoopChain', async (q) => {
        const params: unknown[] = [next.lastTool, next.lastArgsHash === null ? null : d.bindBytes(Buffer.from(next.lastArgsHash, 'hex')), d.bindInt(next.repeats), d.bindBool(next.reflected), orgId, i.runId];
        let where = 'org_id = $5 AND run_id = $6';
        if (compare) {
          const nd = (c: string, p: string) => (isMysql(d) ? `${c} <=> ${p}` : d.name === 'postgres' ? `${c} IS NOT DISTINCT FROM ${p}` : `${c} IS ${p}`);
          params.push(cur.lastTool, cur.lastArgsHash === null ? null : d.bindBytes(Buffer.from(cur.lastArgsHash, 'hex')), d.bindInt(cur.repeats), d.bindBool(cur.reflected));
          where += ` AND ${nd('loop_last_tool', '$7')} AND ${nd('loop_last_args_hash', '$8')} AND loop_repeats = $9 AND loop_reflected = $10`;
        }
        q.locks.note('runs', [orgId, i.runId], 'exclusive');
        const u = await q.query(`UPDATE ${t('runs')} SET loop_last_tool = $1, loop_last_args_hash = $2, loop_repeats = $3, loop_reflected = $4 WHERE ${where}`, params);
        if (u.rowCount === 1) await recordRunChangeIn(q, orgId, i.runId);
        return u.rowCount === 1;
      });
      // A compare-and-set on the run's row, up to 3 attempts; then today's last resort, one plain read and one update.
      for (let attempt = 0; attempt < CHAIN_CAS_ATTEMPTS; attempt++) {
        const cur = await read();
        if (!cur) return undefined;
        const next = nextChain(cur, i.toolName, i.argsHash, i.status);
        if (await write(cur, next, true)) return next;
      }
      const cur = await read();
      if (!cur) return undefined;
      const next = nextChain(cur, i.toolName, i.argsHash, i.status);
      return (await write(cur, next, false)) ? next : undefined;
    },

    askPerson: (orgId, i) => tx('toolCalls.askPerson', async (q): Promise<AskAnswer> => {
      // Holder state: the run's row FOR UPDATE first, THE RUN'S FENCE, and (every kind but `outcome`) no FINAL ENDING.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      if (run.epoch !== i.attemptEpoch) return { outcome: 'stale' };
      const row = await callIn(q, orgId, i.call.callId, 'exclusive');
      if (i.holder && !isOwn(row, i.holder)) return { outcome: 'lost' };
      if (i.kind !== 'outcome' && run.final) {
        // Refused after a final ending: the call `canceled`, its seat and slot back (a call-mode call; PL125d).
        if (row && !ANSWERS.has(row.state) && row.state !== 'canceled' && (i.holder !== undefined || !(row.state === 'running' && row.holdId !== null))) {
          await update(q, 'tool_calls', { state: 'canceled', settled_at: STORE_NOW }, { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) });
          await flipSeatIn(q, orgId, row, false);
          await deleteSlotIn(q, orgId, row.requestRootId, row.callId);
          if (row.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
        }
        return { outcome: 'ended' };
      }
      // A decision before the claim is written over no record, the seat's row, its own suspension (a re-ask), or the row as read.
      if (!i.holder && row && !isSeatOnly(row) && row.state !== 'suspended' && !(i.over && i.over.state === row.state && i.over.claimEpoch === row.claimEpoch)) return { outcome: 'busy', row };
      const ord = row?.ord ?? run.nextOrd + 1;
      const firstWrite = row === undefined || row.ord === null;
      const cah = d.bindBytes(i.callAddressHash);
      // The call's own row: inserted (the first write, with `result` in the same statement) or moved, by the row as read.
      const writeRow = async (set: Record<string, unknown>): Promise<boolean> => {
        if (!row) {
          await firstWinsInsert(q, { table: 'tool_calls', key: { org_id: orgId, call_id: i.call.callId }, values: newCallValues(q, i.runId, i.call, { ...set, claim_epoch: d.bindInt(0), ord: d.bindInt(ord) }) });
          return true;
        }
        return (await update(q, 'tool_calls', { ...set, ...historySet(row, false), ord: d.bindInt(ord) }, { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) })) === 1;
      };
      const takeOrd = async () => {
        if (firstWrite) await q.query(`UPDATE ${t('runs')} SET next_ord = $1, tool_calls = tool_calls + 1, last_activity_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3`, [d.bindInt(ord), orgId, i.runId]);
      };
      // A delegation's proxy question (`nested`) is the child's: no "no" given before it applies (Y10).
      if (i.kind !== 'outcome' && i.kind !== 'nested') {
        // A "no" given before the question (`call_denials`): `denied` with the gate's output, nobody asked.
        q.locks.note('call_denials', [orgId, i.runId, i.callAddressHash.toString('hex')], 'shared');
        const den = await q.query(`SELECT 1 AS found FROM ${t('call_denials')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3`, [orgId, i.runId, cah]);
        if (den.rows.length > 0) {
          const lists = { resolved_call_ids: jsonText([i.call.toolCallId]), resolved_by: jsonText([{ runId: i.runId, toolCallId: i.call.toolCallId }]) };
          if (!(await writeRow({ state: 'denied', result: i.denial, settled_at: STORE_NOW, ...lists }))) return { outcome: 'busy', row: row! };
          await takeOrd();
          // Gate 8: the side rows the claim took, given back (KNOWN NOT RUN, ruling Y4), `call_claims` before the seat and the slot.
          if (i.pass === 'gate8' && i.holder && i.sides?.length) await giveBackSidesIn(q, keys, orgId, i.holder, i.runId, i.sides);
          if (i.pass === 'gate8' && row) await passEndsIn(q, orgId, row, i.holder?.holdId);
          else if (row) await flipSeatIn(q, orgId, row, false);
          if (i.pass === 'gate8' && !row) await deleteSlotIn(q, orgId, i.call.requestRootId, i.call.callId);
          // The feed LAST (P5-12): the first write moved `tool_calls`, or the suspended count with it.
          if (row?.state === 'suspended') await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
          else if (firstWrite) await recordRunChangeIn(q, orgId, i.runId);
          return { outcome: 'denied', ord };
        }
      }
      // The suspension: `suspended` and today's sentinel in the SAME statement (PL80a, PL82d); the claim's holder untouched.
      const again = row?.state === 'suspended';
      if (!(await writeRow({ state: 'suspended', result: i.sentinel }))) return { outcome: 'busy', row: row! };
      await takeOrd();
      // A re-ask of a call already `suspended` closes the old question instead of moving the count.
      if (again) await closeQuestionsIn(q, orgId, i.runId, i.call.toolCallId);
      const to = again ? run.status : deriveStatus(run.outcome, run.suspended + 1, run.admitted);
      q.locks.note('questions', [orgId, i.runId, i.callAddressHash.toString('hex')], 'exclusive');
      const no = await q.query(`SELECT MAX(question_no) AS n FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3`, [orgId, i.runId, cah]);
      const questionNo = (d.readInt(no.rows[0]?.n ?? null) ?? 0) + 1;
      await firstWinsInsert(q, { table: 'questions', key: { org_id: orgId, run_id: i.runId, call_address_hash: cah, question_no: d.bindInt(questionNo) }, values: {
        call_address: i.call.callAddress, question_id: i.questionId, call_id: i.call.toolCallId, subject_id: i.call.subjectId ?? null, kind: i.kind, status: 'pending',
        needs: i.needs, prompt: i.prompt, asked_at: STORE_NOW, created_at: STORE_NOW, listed: i.kind !== 'nested' && (i.kind === 'outcome' || to === 'suspended'),
      } });
      // Seats: gate 8 is the pass's last transaction (`held → none`, the slot deleted); an outcome question over an attempt that
      // holds its seat counts it (gate 2); the time-limit question keeps both, its body still runs.
      if (row && i.pass === 'gate8') {
        if (i.holder && i.sides?.length) await giveBackSidesIn(q, keys, orgId, i.holder, i.runId, i.sides);
        await passEndsIn(q, orgId, row, i.holder?.holdId);
      }
      if (row && i.pass === 'before-claim' && i.kind === 'outcome') await flipSeatIn(q, orgId, row, true);
      if (!again) {
        // ONLY if the call's write matched one row: `suspended_count + 1`, the status recomputed, the count, LD8, the feed last.
        await q.query(`UPDATE ${t('runs')} SET suspended_count = suspended_count + 1, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2`, [orgId, i.runId]);
        await moveRunCountIn(q, orgId, i.runId, run.status, to);
        if (run.status !== 'suspended' && to === 'suspended') await relistIn(q, orgId, i.runId, true);
        await recordRunChangeIn(q, orgId, i.runId);
      } else if (firstWrite) await recordRunChangeIn(q, orgId, i.runId);
      return { outcome: 'asked', questionNo, ord };
    }),

    answerQuestion: (orgId, i) => tx('toolCalls.answerQuestion', async (q): Promise<AnswerAnswer> => {
      // A fact write: the run's row FOR UPDATE first (it may set `awaits_next_at`), then the call's row (§4.4's order:
      // runs → tool_calls → questions): whether the call has run is read under the lock its take writes under.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const own = await q.query(`SELECT call_id, source_scope_kind, source_scope_id, source_tool_name FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [orgId, i.runId, i.toolCallId]);
      const ownId = own.rows[0] ? d.readText(own.rows[0].call_id) : null;
      const row = ownId ? await callIn(q, orgId, ownId, 'exclusive') : undefined;
      const scopeKind = own.rows[0] ? d.readText(own.rows[0].source_scope_kind) : null;
      const windowOf = scopeKind !== null && row?.argsHash ? { scopeKind: scopeKind as WindowKey['scopeKind'], scopeId: d.readText(own.rows[0]!.source_scope_id)!, toolName: d.readText(own.rows[0]!.source_tool_name)!, digest: row.argsHash } : undefined;
      const cah = d.bindBytes(i.callAddressHash);
      q.locks.note('questions', [orgId, i.runId, i.callAddressHash.toString('hex')], 'exclusive');
      // The approval question the answer names: never an outcome question (time-limit included) nor a delegation's proxy.
      const r = await q.query(
        `SELECT question_no, status, answer_decision, answer_grants FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3 AND (question_id = $4 OR $5 = 0) AND ${i.about === 'outcome' ? `${d.id('kind')} = 'outcome'` : `${d.id('kind')} NOT IN ('outcome', 'nested')`} ORDER BY question_no DESC LIMIT 1${d.lockSuffix('exclusive')}`,
        [orgId, i.runId, cah, i.questionId ?? '', d.bindInt(i.questionId === null ? 0 : 1)],
      );
      const cur = r.rows[0];
      const status = cur ? d.readText(cur.status) : undefined;
      if (status === 'void') return { outcome: 'run-ended' };
      if (status === 'pending' || status === 'answered') {
        // A question still waiting (its call `suspended`): the answer, or a change of mind; an authorised yes replaces a consent yes.
        const before = d.readBool(cur!.answer_decision);
        const upgrade = i.decision && i.grants === 'approve' && d.readText(cur!.answer_grants) === 'confirm';
        if (status === 'answered' && before === i.decision && !upgrade) return { outcome: 'unchanged' };
        // A windowed call's own row stays `suspended` (its mirror) while the pass its yes released holds THE ROW: that
        // yes is acted on, and a differing answer is the same as one to a call that has run (E7).
        if (status === 'answered' && before !== i.decision && windowOf && row?.holdId && (await holdsWindowIn(q, keys, orgId, windowOf, { holdId: row.holdId }))) return { outcome: 'final' };
        await q.query(
          `UPDATE ${t('questions')} SET status = 'answered', answer_decision = $1, answered_by = $2, answered_as = $3, answer = $4, answer_request_hash = $5, answer_grants = $6, answered_at = ${d.storeNow} WHERE org_id = $7 AND run_id = $8 AND call_address_hash = $9 AND question_no = $10`,
          [d.bindBool(i.decision), i.answeredBy, i.answeredAs, i.answer, i.requestHash === null ? null : d.bindBytes(i.requestHash), i.decision ? i.grants : null, orgId, i.runId, cah, cur!.question_no],
        );
        // A parked run is woken: `awaits_next_at = now`, and `awaits_woken` when it is parked on this call; then the feed.
        const w = await q.query(
          `UPDATE ${t('runs')} SET awaits_next_at = ${d.storeNow}, awaits_woken = CASE WHEN awaits_call_id = $3 THEN ${d.boolParam('$4')} ELSE awaits_woken END, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND exec_status = 'parked'`,
          [orgId, i.runId, i.toolCallId, d.bindBool(true)],
        );
        if (w.rowCount === 1) await recordRunChangeIn(q, orgId, i.runId);
        return { outcome: status === 'answered' ? 'changed' : 'answered' };
      }
      // No question waits (closed by the call moving on, or never asked): a yes names nothing open (dropped, as today);
      // a "no" to a delegating call's own id is dropped (Y10); a "no" stands while the call has NOT RUN, kept first wins.
      if (i.about === 'outcome') return { outcome: cur ? 'final' : 'dropped' };
      if (i.decision) return { outcome: 'dropped' };
      if (!cur && (i.delegation || row?.delegation === true)) return { outcome: 'dropped' };
      if (callHasRun(row)) return { outcome: 'final' };
      const won = await firstWinsInsert(q, { table: 'call_denials', key: { org_id: orgId, run_id: i.runId, call_address_hash: cah }, values: {
        call_address: i.callAddress, denied_by: i.answeredBy, denied_as: i.answeredAs, actor: i.actor, request_hash: i.requestHash === null ? null : d.bindBytes(i.requestHash), at: STORE_NOW,
      } });
      return { outcome: won === 'inserted' ? 'denial-kept' : 'denial-exists' };
    }),

    refuseSuspended: (orgId, i) => tx('toolCalls.refuseSuspended', async (q) => {
      // Read under the run's row FOR UPDATE, never from before it (W12, Y2): `denied` by `UPDATE … WHERE state = 'suspended'`.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return 'no-run';
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.state !== 'suspended') return 'settled';
      const n = await update(q, 'tool_calls', { state: 'denied', result: i.result, settled_at: STORE_NOW, resolved_call_ids: jsonText([row.toolCallId]), resolved_by: jsonText([{ runId: row.runId, toolCallId: row.toolCallId }]), ...historySet(row, false) },
        { org_id: orgId, call_id: row.callId, state: 'suspended' });
      if (n !== 1) return 'settled';
      // A "no" to a duplicate question: the request's `declined` mark, first wins, in the `denied` transaction (§4.4 gate 3).
      if (i.declined) await insertMarkIn(q, keys, orgId, markKey('declined', 'request', i.declined.requestRootId, i.declined.toolName, i.declined.digest), row.callId, row.toolCallId, run.owner);
      await flipSeatIn(q, orgId, row, false);
      await leaveSuspendedIn(q, orgId, i.runId, run, { toolCallId: row.toolCallId });
      return 'denied';
    }),

    async readQuestions(orgId, runId, cah): Promise<QuestionRow[]> {
      const r = await engine.query(`SELECT question_no, question_id, ${d.id('kind')}, status, needs, listed, answer_decision, answer_grants, answer_request_hash, answered_by, answered_as, ${jsonSel(d, 'prompt')}, ${jsonSel(d, 'answer')} FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3 ORDER BY question_no`, [orgId, runId, d.bindBytes(cah)]);
      return r.rows.map((x) => ({
        questionNo: d.readInt(x.question_no)!, questionId: d.readText(x.question_id)!, kind: d.readText(x.kind) as QuestionKind, status: d.readText(x.status) as QuestionRow['status'],
        needs: d.readText(x.needs) as QuestionRow['needs'], listed: d.readBool(x.listed)!, decision: d.readBool(x.answer_decision), prompt: payloadRead(d.readText(x.prompt)),
        grants: d.readText(x.answer_grants) as QuestionRow['grants'], requestHash: d.readBytes(x.answer_request_hash)?.toString('hex') ?? null, answer: parseJson(x.answer) ?? null,
        answeredBy: d.readText(x.answered_by) ?? null, answeredAs: d.readText(x.answered_as) ?? null,
      }));
    },

    async readAnswers(orgId, runId): Promise<RunAnswer[]> {
      // An approval question's LATEST answer per question id (a re-ask under the same id answers anew), then the kept "no"s.
      const r = await engine.query(
        `SELECT question_id, question_no, answer_decision, answer_grants, answer_request_hash, answered_by, answered_as, ${jsonSel(d, 'answer')} FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND answer_decision IS NOT NULL AND ${d.id('kind')} NOT IN ('outcome', 'nested') ORDER BY question_no`,
        [orgId, runId],
      );
      const latest = new Map<string, RunAnswer>();
      for (const x of r.rows) {
        const id = d.readText(x.question_id)!;
        const actor = (parseJson(x.answer) as { actor?: unknown } | undefined)?.actor;
        latest.set(id, { id, decision: d.readBool(x.answer_decision)!, grants: d.readText(x.answer_grants) as RunAnswer['grants'], requestHash: d.readBytes(x.answer_request_hash)?.toString('hex') ?? null, actor: typeof actor === 'string' ? actor : null, answeredBy: d.readText(x.answered_by) ?? null, answeredAs: d.readText(x.answered_as) ?? null, from: 'question' });
      }
      const den = await engine.query(`SELECT call_address, request_hash, actor, denied_by, denied_as FROM ${t('call_denials')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const prefix = runRecordPrefix(runId, 'tool');
      const denials = den.rows.map((x): RunAnswer => {
        const address = d.readText(x.call_address)!;
        return { id: address.startsWith(prefix) ? address.slice(prefix.length) : address, decision: false, grants: null, requestHash: d.readBytes(x.request_hash)?.toString('hex') ?? null, actor: d.readText(x.actor), answeredBy: d.readText(x.denied_by) ?? null, answeredAs: d.readText(x.denied_as) ?? null, from: 'denial' };
      });
      return [...latest.values(), ...denials];
    },

    recordTaskSpec: (orgId, i) => tx('toolCalls.recordTaskSpec', async (q) => {
      // THE SPEC, a FACT under the PARENT: its `runs` row shared first, then ONE first-wins statement on the launcher's own row.
      const parent = await runIn(q, orgId, i.runId, 'shared');
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      const n = parent ? await update(q, 'tool_calls', { task_spec: i.spec, task_run_id: i.taskRunId }, { org_id: orgId, call_id: i.callId, task_spec: null }) : 0;
      if (n === 1) return 'recorded';
      // 0 rows: the spec recorded first (not an error), or the launcher's row gone with its run: the start is refused (W32).
      if (parent && (await q.query(`SELECT 1 AS found FROM ${t('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, i.callId])).rows.length > 0) return 'kept';
      const tomb = await tombstoneCheckIn(q, keys, orgId, i.runId, false);
      if (tomb.own?.kind === 'erased') throw new RunErasedError(i.taskRunId);
      throw new Error(`@gnldev/durable: run '${i.runId}' has no owner for its background call`);
    }),

    async readTaskSpec(orgId, callId) {
      const r = await engine.query(`SELECT ${jsonSel(d, 'task_spec')}, task_run_id, task_condemned_at FROM ${t('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
      const x = r.rows[0];
      if (!x || x.task_spec === null || x.task_spec === undefined) return undefined;
      return { spec: payloadRead(d.readText(x.task_spec)), taskRunId: d.readText(x.task_run_id)!, condemned: x.task_condemned_at !== null && x.task_condemned_at !== undefined };
    },

    condemnTask: (orgId, runId, callId) => tx('toolCalls.condemnTask', async (q) => {
      // ONE LOCK ORDER shared with the task's admission: (a) the launcher's run shared, (b) the launcher's call row, held
      // exclusive to commit matched or not, (c) AFTER (b), the task's `runs` row by its own update (no lock upgrade).
      await runIn(q, orgId, runId, 'shared');
      const row = await lockedRead(q, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode: 'exclusive', columns: ['task_run_id', 'task_condemned_at'] });
      if (!row) return { mark: 'no-call' as const, task: 'not-born' as const };
      const mark = await update(q, 'tool_calls', { task_condemned_at: STORE_NOW }, { org_id: orgId, call_id: callId, task_condemned_at: null });
      const taskRunId = d.readText(row.task_run_id);
      let task: 'written' | 'kept' | 'not-born' = 'not-born';
      if (taskRunId !== null) {
        q.locks.note('runs', [orgId, taskRunId], 'exclusive');
        const u = await q.query(`UPDATE ${t('runs')} SET compensated_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND compensated_at IS NULL`, [orgId, taskRunId]);
        if (u.rowCount === 1) { await recordRunChangeIn(q, orgId, taskRunId); task = 'written'; }
        else if ((await q.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, taskRunId])).rows.length > 0) task = 'kept';
      }
      return { mark: mark === 1 ? 'written' as const : 'kept' as const, task };
    }),

    async runCompensated(orgId, runId) {
      const r = await engine.query(`SELECT compensated_at FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      if (r.rows[0] && r.rows[0].compensated_at !== null && r.rows[0].compensated_at !== undefined) return true;
      // A task condemned and never born (W23, PL59h): its launcher's call by `(org_id, task_run_id)`. Only a task's id
      // (`task:`) is ever a launcher's `task_run_id` (registry.ts startTask), so no other run is looked up there.
      if (runIdFamilyOf(runId) !== 'task') return false;
      const l = await engine.query(`SELECT task_condemned_at FROM ${t('tool_calls')} WHERE org_id = $1 AND task_run_id = $2`, [orgId, runId]);
      return l.rows.some((x) => x.task_condemned_at !== null && x.task_condemned_at !== undefined);
    },

    async readJudge(orgId, k) {
      const r = await engine.query(`SELECT verdict, judge_model, judge_prompt_version, ruleset_version FROM ${t('semantic_pairs')} WHERE org_id = $1 AND thread_id = $2 AND tool_name = $3 AND ${d.id('kind')} = 'judge' AND prior_digest = $4 AND new_digest = $5`,
        [orgId, k.threadId, k.toolName, d.bindBytes(k.lo), d.bindBytes(k.hi)]);
      const x = r.rows[0];
      return x ? { verdict: d.readText(x.verdict)!, judgeModel: d.readText(x.judge_model)!, promptVersion: d.readText(x.judge_prompt_version)!, rulesetVersion: d.readText(x.ruleset_version)! } : undefined;
    },

    writeJudge: (orgId, k, v) => tx('toolCalls.recordJudgeVerdict', async (q) => {
      const key = { org_id: orgId, thread_id: k.threadId, tool_name: k.toolName, kind: 'judge', prior_digest: d.bindBytes(k.lo), new_digest: d.bindBytes(k.hi) };
      const values = { verdict: v.verdict, judge_model: v.stamp.judgeModel, judge_prompt_version: v.stamp.promptVersion, ruleset_version: v.stamp.rulesetVersion, by_call_ref: v.byCallRef, at: STORE_NOW, digest_alg: 'hmac-sha256' };
      if (v.over) {
        // A stale verdict replaced CONDITIONALLY on the row as read (today `putIfMatch`); lost → the winner's verdict.
        q.locks.note('semantic_pairs', Object.values(key), 'exclusive');
        const n = await update(q, 'semantic_pairs', values, { ...key, verdict: v.over.verdict, judge_model: v.over.judgeModel, judge_prompt_version: v.over.promptVersion, ruleset_version: v.over.rulesetVersion });
        if (n === 1) return v.verdict;
      } else if ((await firstWinsInsert(q, { table: 'semantic_pairs', key, values })) === 'inserted') return v.verdict;
      const r = await q.query(`SELECT verdict FROM ${t('semantic_pairs')} WHERE org_id = $1 AND thread_id = $2 AND tool_name = $3 AND ${d.id('kind')} = 'judge' AND prior_digest = $4 AND new_digest = $5`, [orgId, k.threadId, k.toolName, key.prior_digest, key.new_digest]);
      return d.readText(r.rows[0]?.verdict ?? null) ?? v.verdict;
    }),

    condemnRun: (orgId, runId) => tx('toolCalls.condemnRun', async (q) => {
      if (!(await runIn(q, orgId, runId, 'exclusive'))) return 'no-run';
      const u = await q.query(`UPDATE ${t('runs')} SET compensated_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND compensated_at IS NULL`, [orgId, runId]);
      if (u.rowCount !== 1) return 'kept';
      await recordRunChangeIn(q, orgId, runId);
      return 'written';
    }),

    readCompensation: (orgId, callId) => compRead(engine, orgId, callId),

    claimCompensation: (orgId, i) => tx('toolCalls.claimCompensation', async (q): Promise<CompClaimAnswer> => {
      // Each statement its own transaction, the row's run's `runs` row share-locked first (R13); the read, then the conditional claim.
      await runIn(q, orgId, i.runId, 'shared');
      const seen = await compRead(q, orgId, i.callId);
      if (!seen) return { outcome: 'no-call' };
      if (seen.state === 'compensated') return { outcome: 'already-compensated' };
      if (seen.state === 'running' && seen.fresh) return { outcome: 'busy' };
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      const n = seen.state === null
        // THE CLAIM, first wins; a key already there is kept (PL59d).
        ? (await q.query(`UPDATE ${t('tool_calls')} SET comp_state = 'running', comp_started_at = ${d.storeNow}, comp_holder_process_id = $1, comp_claim_epoch = 1, comp_provider_key = COALESCE(comp_provider_key, $2) WHERE org_id = $3 AND call_id = $4 AND comp_state IS NULL`, [i.processId, i.providerKey, orgId, i.callId])).rowCount
        // THE RE-CLAIM, conditioned on what it read (CHANGELOG: today a plain `put`).
        : (await q.query(`UPDATE ${t('tool_calls')} SET comp_state = 'running', comp_started_at = ${d.storeNow}, comp_holder_process_id = $1, comp_claim_epoch = comp_claim_epoch + 1, comp_result = NULL, comp_error = NULL WHERE org_id = $2 AND call_id = $3 AND comp_state = $4 AND comp_claim_epoch = $5`, [i.processId, orgId, i.callId, seen.state, d.bindInt(seen.claimEpoch ?? 0)])).rowCount;
      if (n !== 1) return { outcome: 'busy' };
      const after = await q.query(`SELECT comp_claim_epoch, comp_provider_key FROM ${t('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, i.callId]);
      return { outcome: 'claimed', claimEpoch: d.readInt(after.rows[0]!.comp_claim_epoch)!, providerKey: d.readText(after.rows[0]!.comp_provider_key)!, nextAttempts: seen.state === 'comp-failed' ? (seen.attempts ?? 0) + 1 : 1 };
    }),

    settleCompensation: (orgId, i) => tx('toolCalls.settleCompensation', async (q) => {
      await runIn(q, orgId, i.runId, 'shared');
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      const o = i.outcome;
      const n = 'result' in o
        // SUCCESS: unconditional (a refund that happened is a fact, PL59f).
        ? (await q.query(`UPDATE ${t('tool_calls')} SET comp_state = 'compensated', comp_result = $1, comp_settled_at = ${d.storeNow} WHERE org_id = $2 AND call_id = $3`, [o.result, orgId, i.callId])).rowCount
        // FAILURE: only over its own claim (W31).
        : (await q.query(`UPDATE ${t('tool_calls')} SET comp_state = 'comp-failed', comp_error = $1, comp_attempts = $2 WHERE org_id = $3 AND call_id = $4 AND comp_state = 'running' AND comp_claim_epoch = $5`, [jsonText(o.error), d.bindInt(o.attempts), orgId, i.callId, d.bindInt(i.claimEpoch)])).rowCount;
      return n === 1 ? 'written' : 'lost';
    }),

    // ── The side and mark rows of a call-mode call (A4a2) ───────────────────────────────────────────────────────

    readSide: (orgId, k) => sideRead(engine, keys, orgId, k),

    listSemRows: (orgId, i) => semRowsRead(engine, orgId, i.threadId, i.toolName),

    readMark: (orgId, k) => markIn(engine as unknown as SqlTx, keys, orgId, k, ''),

    claimSide: (orgId, i) => tx('toolCalls.claimSide', async (q) => {
      // `runs` shared (a body's hold is not holder state of the run), then the call's own claim FOR UPDATE: a call no longer its own claims nothing.
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return { outcome: 'no-run' };
      const own = await callIn(q, orgId, i.holder.callId, 'exclusive');
      // A windowed call's ownership is THE ROW's (its mirror's state is the record's, not the pass's): read in the window
      // ops' order, `runs` → the call → THE ROW → the side row.
      if (i.window ? !(own && (await holdsWindowIn(q, keys, orgId, i.window, i.holder))) : !isOwn(own, i.holder)) return { outcome: 'lost' };
      const cur = await sideIn(q, keys, orgId, i.side, 'exclusive');
      const values = (from?: Parameters<typeof inFlightValue>[3]) => inFlightValue(i.side.kind, i.holder, { runId: i.runId, toolCallId: i.toolCallId, processId: i.processId, claimTtlMs: i.claimTtlMs, ...(i.xid ? { xid: i.xid } : {}), windowed: i.windowed === true }, from);
      if (!cur) {
        if ((await insertSideIn(q, keys, orgId, i.side, values(), run.owner, i.threadId)) === 'inserted') return { outcome: 'claimed' };
        return { outcome: 'busy', row: (await sideIn(q, keys, orgId, i.side, 'exclusive'))! };
      }
      // A REPLACE over the row as read (today a compare-and-set of the whole new value).
      if (i.over && i.over.rev === cur.rev && (await updateSideIn(q, keys, orgId, i.side, values(i.takeOver ? cur : undefined), { rev: cur.rev })) === 1) return { outcome: 'claimed' };
      return { outcome: 'busy', row: cur };
    }),

    repairSide: (orgId, i) => tx('toolCalls.repairSide', async (q) => {
      // The row read FOR UPDATE and written over the version read; the completion's call names the row's mode (§11 item 1).
      const cur = await sideIn(q, keys, orgId, i.side, 'exclusive');
      if (!cur || cur.rev !== i.seen.rev) return 'moved';
      return (await updateSideIn(q, keys, orgId, i.side, completionValue(cur, i.holderRan), { rev: cur.rev })) === 1 ? 'repaired' : 'moved';
    }),

    releaseSides: (orgId, i) => tx('toolCalls.releaseSides', async (q) => {
      if (!(await runIn(q, orgId, i.runId, 'shared'))) return { outcome: 'no-run' };
      return { outcome: 'released', sides: await giveBackSidesIn(q, keys, orgId, i.holder, i.runId, i.sides) };
    }),

    declareNotRun: (orgId, i) => tx('toolCalls.declareNotRun', async (q) => {
      // A fact write: the run's row FOR UPDATE first, then the call's; the answer lands over the row as listed only.
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return { outcome: 'no-run' };
      const row = await callIn(q, orgId, i.callId, 'exclusive');
      if (!row || row.state !== i.seen.state || row.claimEpoch !== i.seen.claimEpoch) return { outcome: 'moved' };
      if (!inDoubt(row)) return { outcome: 'not-in-doubt' };
      // REFUSED while the call's body still runs (ruling NR2, PF8): executing, or suspended on its time-limit question, its holder alive.
      if (row.holdId !== null && (row.state === 'running' || row.state === 'suspended')) {
        const byAge = row.state === 'running' ? row.liveByAge : await heldLiveByAge(q, orgId, row.callId);
        if (i.isLive ? await i.isLive(row) : byAge) return { outcome: 'still-running' };
      }
      const n = await update(q, 'tool_calls', { declared_not_done: i.declared, declared_not_done_attempts: d.bindInt(row.attempt ?? 1) }, { org_id: orgId, call_id: row.callId, state: row.state, claim_epoch: d.bindInt(row.claimEpoch) });
      if (n !== 1) return { outcome: 'moved' };
      // AFTER "DID NOT RUN", THE SIDE ROWS, in the same transaction, only when the call's write matched.
      await notRunSidesIn(q, keys, orgId, row.callId, i.sides === 'row' ? plannedSideKeys(row.sideRecords) : i.sides, willNotRunAgain(run, i.laterStep));
      // A run parked on THIS call is woken in the same transaction: the answer is what it waits for (the park's re-check
      // reads `declared_not_done` as settled, so a park landing after this wakes itself).
      await wakeParkedOnCallIn(q, orgId, i.runId, row.toolCallId);
      return { outcome: 'declared' };
    }),

    sidesAfterNotRun: (orgId, i) => tx('toolCalls.sidesAfterNotRun', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'exclusive');
      if (!run) return 'no-run';
      let sides: readonly SideKey[];
      if (i.sides === 'row') {
        // The plan the call's row keeps, read under its lock (no row: nothing planned is known).
        const row = await callIn(q, orgId, i.callId, 'exclusive');
        sides = row ? plannedSideKeys(row.sideRecords) : [];
      } else {
        q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
        sides = i.sides;
      }
      await notRunSidesIn(q, keys, orgId, i.callId, sides, willNotRunAgain(run, i.laterStep));
      // An answer's "it did not happen" wakes the run parked on that call, in this transaction.
      if (i.wake !== undefined) await wakeParkedOnCallIn(q, orgId, i.runId, i.wake);
      return 'written';
    }),

    nudge: (orgId, i) => tx('toolCalls.nudge', async (q) => {
      const pre = await decisionStart(q, orgId, i);
      if (!pre.go) return pre.answer;
      const { run, row } = pre;
      // ONE NUDGE PER (run, tool, arguments): the mark, first wins on its key (today `claim`).
      const won = (await insertMarkIn(q, keys, orgId, markKey(i.gate === 'duplicate' ? 'dup_nudge' : 'taint_nudge', 'run', i.runId, i.call.toolName, i.digest), i.call.callId, i.call.toolCallId, run.owner)) === 'inserted';
      if (i.marker) {
        // `nudged = true` on the marker over the row as read, whether the insert won or lost (`durable-tool.ts:2684-2691`).
        await updateSideIn(q, keys, orgId, i.marker.side, { nudged: true }, { rev: i.marker.seen.rev });
        if (!won || i.marker.seen.nudged) return { outcome: 'block' };
      } else if (!won) return { outcome: 'warn' };
      const ord = await decideIn(q, orgId, run, i.runId, row, i.call, { state: 'reflected', result: i.result });
      return { outcome: 'nudged', ord };
    }),

    denyRepeat: (orgId, i) => tx('toolCalls.denyRepeat', async (q) => {
      const pre = await decisionStart(q, orgId, i);
      if (!pre.go) return pre.answer;
      const { run, row } = pre;
      const mark = await markIn(q, keys, orgId, markKey('declined', 'request', i.call.requestRootId, i.call.toolName, i.digest), d.lockSuffix('shared'));
      if (!mark) return { outcome: 'none' };
      const ord = await decideIn(q, orgId, run, i.runId, row, i.call, { state: 'denied', result: payloadJson(declinedRepeatOutput(i.call.toolName)) });
      return { outcome: 'denied', ord, declinedAs: mark.toolCallId };
    }),

    writeSemProvisional: (orgId, i) => tx('toolCalls.writeSemProvisional', async (q) => {
      const run = await runIn(q, orgId, i.runId, 'shared');
      if (!run) return undefined;
      const k: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: i.threadId, toolName: i.toolName, digest: i.draft.argsHash };
      const value = semProvisionalValue(i);
      const cur = await sideIn(q, keys, orgId, k, 'exclusive');
      if (!cur) await insertSideIn(q, keys, orgId, k, value, run.owner, i.threadId);
      else {
        // A final record inside its window: first success wins; a provisional one (any call's) or one past its window is replaced.
        if (cur.state === 'erased' || cur.state === 'released') return undefined;
        if (cur.state === 'succeeded') {
          if (i.ttlMs === null) return undefined;
          const past = await q.query(`SELECT CASE WHEN ${d.plusMs(d.id('at'), String(i.ttlMs))} < ${d.storeNow} THEN 1 ELSE 0 END AS past FROM ${t('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} = 'sem' AND scope_kind = 'thread' AND scope_id = $2 AND tool_name = $3 AND key_hash = $4`,
            [orgId, i.threadId, i.toolName, d.bindBytes(keys.claimDigest(i.draft.argsHash))]);
          if (Number(past.rows[0]?.past) !== 1) return undefined;
        }
        if ((await updateSideIn(q, keys, orgId, k, value, { rev: cur.rev })) !== 1) return undefined;
      }
      return { at: (await sideIn(q, keys, orgId, k, 'shared'))!.at };
    }),

    commitSemProvisional: (orgId, i) => tx('toolCalls.commitSemProvisional', async (q) => {
      const k: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: i.threadId, toolName: i.toolName, digest: i.argsHash };
      return (await updateSideIn(q, keys, orgId, k, { committed: true }, { state: 'provisional', holder_call_id: i.callId, at: i.at })) === 1 ? 'committed' : 'moved';
    }),

    removeSemProvisional: (orgId, i) => tx('toolCalls.removeSemProvisional', async (q) => {
      const k: SideKey = { kind: 'sem', scopeKind: 'thread', scopeId: i.threadId, toolName: i.toolName, digest: i.argsHash };
      return (await deleteSideIn(q, keys, orgId, k, { state: 'provisional', holder_call_id: i.callId, run_id: i.runId })) === 1 ? 'removed' : 'left';
    }),

    recordOverride: (orgId, i) => tx('toolCalls.recordOverride', async (q) => {
      await runIn(q, orgId, i.runId, 'shared');
      q.locks.note('tool_calls', [orgId, i.callId], 'exclusive');
      return (await update(q, 'tool_calls', { override: i.override }, { org_id: orgId, call_id: i.callId })) === 1 ? 'written' : 'no-call';
    }),

    recordSemanticTomb: (orgId, i) => tx('toolCalls.recordSemanticTomb', async (q) => {
      const won = await firstWinsInsert(q, { table: 'semantic_pairs', key: { org_id: orgId, thread_id: i.threadId, tool_name: i.toolName, kind: 'tomb', prior_digest: d.bindBytes(i.prior), new_digest: d.bindBytes(i.next) },
        values: { by_call_ref: i.byCallRef, at: STORE_NOW, digest_alg: 'hmac-sha256' } });
      return won === 'inserted' ? 'recorded' : 'kept';
    }),

    async hasSemanticTomb(orgId, i) {
      const r = await engine.query(`SELECT 1 AS one FROM ${t('semantic_pairs')} WHERE org_id = $1 AND thread_id = $2 AND tool_name = $3 AND ${d.id('kind')} = 'tomb' AND ((prior_digest = $4 AND new_digest = $5) OR (prior_digest = $5 AND new_digest = $4))`,
        [orgId, i.threadId, i.toolName, d.bindBytes(i.a), d.bindBytes(i.b)]);
      return r.rows.length > 0;
    },

    deleteCrossRunBatch: (orgId, b) => tx('toolCalls.deleteCrossRunWindow', async (q) => {
      // B rows of the cross-run window by `(org_id, scope_kind, scope_id)`, whatever their state and kind, each with its late reports.
      const r = await q.query(`SELECT ${d.id('kind')}, scope_id, tool_name, key_hash FROM ${t('call_claims')} WHERE org_id = $1 AND scope_kind = 'org' ORDER BY scope_id, tool_name, key_hash, ${d.id('kind')} LIMIT ${b}${d.lockSuffix('exclusive')}`, [orgId]);
      for (const x of r.rows) {
        const key = [orgId, d.readText(x.kind)!, 'org', d.readText(x.scope_id)!, d.readText(x.tool_name)!, d.bindBytes(d.readBytes(x.key_hash)!)] as const;
        q.locks.note('call_claims', key, 'exclusive');
        await q.query(`DELETE FROM ${t('tool_call_late_reports')} WHERE org_id = $1 AND claim_kind = $2 AND scope_kind = $3 AND scope_id = $4 AND claim_tool_name = $5 AND claim_key_hash = $6`, [...key]);
        await q.query(`DELETE FROM ${t('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} = $2 AND scope_kind = $3 AND scope_id = $4 AND tool_name = $5 AND key_hash = $6`, [...key]);
      }
      return r.rows.length;
    }),
  };
  return { ...impl, ...sqlWindow(engine, keys) };
}

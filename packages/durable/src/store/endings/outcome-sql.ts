// A PERSON'S DECISIONS, THE SAME IN AN ENDED RUN (§8 "answer an outcome question of an ended run", "recover a call of an
// ended run", THE ENDING PACKAGE's AN OUTCOME DECISION ALREADY RECORDED and A DELEGATED CHILD), on the three SQL stores.
// A CALL-MODE call only (`source_scope_kind IS NULL`): a windowed call has no such write and THE ROW is never written
// here (T-END). The order of a fact (R13): the `runs` row `FOR UPDATE`, the call's `tool_calls` row, its `questions`,
// `call_claims` (A4's side helpers), `request_totals` (the seat flip), `request_slots`, then the run's counts and the
// feed LAST (A4's `leaveSuspendedIn`).
//
// "RAN": the call `succeeded` (its result the given output), its claim epoch moved and its holder cleared (PF7), its
// seat `held → counted` or `none → counted`; a person's "it ran" writes THE RESOLUTION COLUMNS `declared_by`,
// `declared_at` (the store's clock), `declared_note`; the side rows by THE ONE RULE when the caller names them, else
// `side_records_due = true`. "DID NOT RUN": the call `canceled` with `declared_not_done`, its claim epoch moved and its
// holder cleared, its seat `held → none`, and AFTER "DID NOT RUN", THE SIDE ROWS with the run not running it again.
// Both delete the call's slot row, close its question, and do `suspended_count − 1` when the call was `suspended`.
// REFUSED while the call's body still runs (its holder alive, §4.4 THE CALL'S CLAIM HOLDER, PF8).
import type { Row, SqlTx } from '../sql-dialect/dialect.js';
import { lockedRead } from '../sql-helpers.js';
import { deriveStatus } from '../admission/rules.js';
import type { KeyRing } from '../keys.js';
import { closeQuestionsIn, deleteSlotIn, flipSeatIn, leaveSuspendedIn, wakeParkedOnCallIn, type RunState } from '../tool-calls/sql.js';
import { notRunSidesIn, successSidesIn } from '../tool-calls/side-sql.js';
import { displayMillis } from '../time.js';
import { jsonText, outcomeDecision, payloadJson } from '../tool-calls/rules.js';
import type { SeatState } from '../tool-calls/types.js';
import type { SideKey } from '../tool-calls/side-types.js';
import type { EndedCallInput, EndedCallAnswer, ErasedClaimAnswer, ErasedClaimInput, ErasedClaimRow, OutcomeVerdict } from './types.js';
import type { SqlEngine } from '../sql-dialect/dialect.js';

/** The call's row as these writes read it. */
export interface OutcomeCall {
  callId: string; runId: string; toolCallId: string; state: string; claimEpoch: number; seatState: SeatState; root: string; windowed: boolean;
  holder: { processId: string | null; holdId: string } | null; liveByAge: boolean;
}

/** The run's row `FOR UPDATE` (`held`: already locked by the caller's transaction, read plainly). */
export async function outcomeRunIn(tx: SqlTx, orgId: string, runId: string, held = false): Promise<RunState | undefined> {
  const d = tx.dialect;
  const columns = ['attempt_epoch', 'canceled_at', 'compensated_at', 'outcome', 'next_ord', 'suspended_count', 'admitted_at', 'owner_kind', 'subject_id'];
  const r = held
    ? (await tx.query(`SELECT ${columns.join(', ')} FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0]
    : await lockedRead(tx, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns });
  if (!r) return undefined;
  const outcome = d.readText(r.outcome);
  const suspended = d.readInt(r.suspended_count)!;
  const canceled = r.canceled_at !== null && r.canceled_at !== undefined;
  return {
    epoch: d.readInt(r.attempt_epoch)!, final: canceled || outcome === 'completed', canceled, compensated: r.compensated_at !== null && r.compensated_at !== undefined, nextOrd: d.readInt(r.next_ord)!, suspended, outcome, admitted: r.admitted_at !== null && r.admitted_at !== undefined, status: deriveStatus(outcome, suspended, r.admitted_at !== null && r.admitted_at !== undefined),
    owner: { ownerKind: d.readText(r.owner_kind)!, subjectId: d.readText(r.subject_id) },
  };
}

const callOf = (tx: SqlTx, x: Row): OutcomeCall => {
  const d = tx.dialect;
  const holdId = d.readText(x.holder_hold_id);
  return {
    callId: d.readText(x.call_id)!, runId: d.readText(x.run_id)!, toolCallId: d.readText(x.tool_call_id)!, state: d.readText(x.state)!, claimEpoch: d.readInt(x.claim_epoch)!,
    seatState: d.readText(x.seat_state) as SeatState, root: d.readText(x.request_root_id)!, windowed: d.readText(x.source_scope_kind) !== null,
    holder: holdId === null ? null : { processId: d.readText(x.holder_process_id), holdId }, liveByAge: Number(x.live) === 1,
  };
};
const callCols = (tx: SqlTx) => {
  const d = tx.dialect;
  return ['call_id', 'run_id', 'tool_call_id', 'state', 'claim_epoch', 'seat_state', 'request_root_id', 'source_scope_kind', 'holder_hold_id', 'holder_process_id',
    `CASE WHEN holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`];
};

export async function outcomeCallIn(tx: SqlTx, orgId: string, callId: string): Promise<OutcomeCall | undefined> {
  const r = await lockedRead(tx, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode: 'exclusive', columns: callCols(tx) });
  return r ? callOf(tx, r) : undefined;
}

/** The call settled by the verdict, over the row as read (its state and claim epoch); true when it matched. Its seat, its side rows. */
export async function settleOutcomeIn(
  tx: SqlTx, keys: KeyRing, orgId: string, run: RunState, row: OutcomeCall, v: OutcomeVerdict, notRunSides: readonly SideKey[] = [], afterCall: () => Promise<void> = async () => undefined,
): Promise<boolean> {
  const d = tx.dialect;
  const t = d.table('tool_calls');
  const common = `settled_at = ${d.storeNow}, claim_epoch = claim_epoch + 1, holder_hold_id = NULL, holder_process_id = NULL`;
  const where = `WHERE org_id = $1 AND call_id = $2 AND state = $3 AND claim_epoch = $4`;
  const key = [orgId, row.callId, row.state, d.bindInt(row.claimEpoch)];
  let n: number;
  if (v.ran) {
    const by = v.declaredBy;
    // A plan known (sides given, even none): written by THE ONE RULE; none planned (a record 0.18 wrote): the run plans them.
    const due = v.sides !== undefined ? null : d.bindBool(true);
    n = (await tx.query(
      `UPDATE ${t} SET state = 'succeeded', result = $5, error = NULL, did_not_run = NULL, ${common}, resolved_call_ids = $6, resolved_by = $7, side_records_due = ${d.boolParam('$8')}`
      + `${by ? `, declared_by = $9, declared_at = ${d.storeNow}, declared_note = $10` : ''} ${where}`,
      [...key, payloadJson(v.result), jsonText([row.toolCallId]), jsonText([{ runId: row.runId, toolCallId: row.toolCallId }]), due, ...(by ? [by.by, by.note ?? null] : [])],
    )).rowCount;
    if (n !== 1) return false;
    await afterCall();
    if (v.sides?.length) await successSidesIn(tx, keys, orgId, row.callId, v.sides, run.owner, v.isLiveSide ?? ((r) => r.liveByAge));
    await flipSeatIn(tx, orgId, { callId: row.callId, requestRootId: row.root, seatState: row.seatState }, true);
  } else {
    n = (await tx.query(`UPDATE ${t} SET state = 'canceled', declared_not_done = $5, ${common} ${where}`, [...key, jsonText(v.declared)])).rowCount;
    if (n !== 1) return false;
    await afterCall();
    const sides = v.sides ?? notRunSides;
    if (sides.length) await notRunSidesIn(tx, keys, orgId, row.callId, sides, true);
    await flipSeatIn(tx, orgId, { callId: row.callId, requestRootId: row.root, seatState: row.seatState }, false);
  }
  await deleteSlotIn(tx, orgId, row.root, row.callId);
  return true;
}

/** The holder test: the caller's process liveness when given (THE HOLDER IS ALIVE), else the holder's renewal by the store's clock. */
async function holderAlive(row: OutcomeCall, isLive: EndedCallInput['isLive']): Promise<boolean> {
  if (!row.holder || (row.state !== 'running' && row.state !== 'suspended')) return false;
  return isLive ? isLive(row.holder) : row.liveByAge;
}

/** "answer an outcome question of an ended run" (`mode: 'answer'`) and "recover a call of an ended run" (`mode: 'recover'`), in the caller's transaction. */
export async function endedCallIn(tx: SqlTx, keys: KeyRing, orgId: string, i: EndedCallInput & { mode: 'answer' | 'recover' }): Promise<EndedCallAnswer> {
  const d = tx.dialect;
  const run = await outcomeRunIn(tx, orgId, i.runId);
  if (!run) return { outcome: 'no-run' };
  // The answer is allowed whatever the run's ending (an outcome question is never voided); a recover needs a FINAL ending.
  const ended = run.final || run.outcome === 'failed' || run.outcome === 'canceled';
  if (i.mode === 'recover' ? !run.final : !ended) return { outcome: 'not-ended' };
  const row = await outcomeCallIn(tx, orgId, i.callId);
  if (!row || row.runId !== i.runId) return { outcome: 'no-call' };
  if (row.windowed) return { outcome: 'windowed' };
  if (i.mode === 'answer' ? row.state !== 'suspended' : row.state !== 'suspended' && row.state !== 'running') return { outcome: 'not-open' };
  tx.locks.note('questions', [orgId, i.runId, row.toolCallId], 'exclusive');
  const q = await tx.query(`SELECT 1 AS found FROM ${d.table('questions')} WHERE org_id = $1 AND run_id = $2 AND call_id = $3 AND ${d.id('kind')} = 'outcome' AND status IN ('pending', 'answered')`, [orgId, i.runId, row.toolCallId]);
  if (i.mode === 'answer' && !q.rows.length) return { outcome: 'no-question' };
  // The side plan the caller read is this attempt's only: a claim or an answer since moved the epoch.
  if (i.seenClaimEpoch !== undefined && row.claimEpoch !== i.seenClaimEpoch) return { outcome: 'moved' };
  if (await holderAlive(row, i.isLive)) return { outcome: 'still-running' };
  // The call's row, then its question (R13's order), then its side rows, seat and slot, then the run's count and feed.
  if (!(await settleOutcomeIn(tx, keys, orgId, run, row, i.verdict, [], () => closeQuestionsIn(tx, orgId, i.runId, row.toolCallId)))) return { outcome: 'moved' };
  if (row.state === 'suspended') await leaveSuspendedIn(tx, orgId, i.runId, run);
  // Every answer wakes: a run parked on this call's outcome is woken by the write that records it (a run with a final
  // ending had its parked marks cleared by THE ENDING PACKAGE, so there this matches no row).
  await wakeParkedOnCallIn(tx, orgId, i.runId, row.toolCallId);
  return { outcome: i.verdict.ran ? 'ran' : 'not-run' };
}

/** The run's outcome questions whose decision is recorded and not applied yet (`appliedOutcomesIn` applies them). */
export async function decidedOutcomesIn(tx: SqlTx, orgId: string, runId: string): Promise<Row[]> {
  const d = tx.dialect;
  return (await tx.query(`SELECT call_id, call_address_hash, question_no, answer_decision, answered_by, ${d.jsonRead('answer')} FROM ${d.table('questions')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'outcome' AND status = 'answered' ORDER BY call_id`, [orgId, runId])).rows;
}

/**
 * THE ENDING PACKAGE, level 2: AN OUTCOME DECISION ALREADY RECORDED (ruling Y7, B5), after the run's row lock and the
 * voids, before the recount. An outcome question in `answered` whose call-mode call is `suspended` is applied as the
 * answer above applies it, by THE OUTCOME QUESTION'S DECISION (tool-calls/rules.ts `outcomeDecision`): `answer_decision`
 * true "ran", today's `{ declaredDone: true, by, note? }` its result, with `side_records_due`; false "did not run", with the
 * call's side rows given back); its question `closed`. A call whose body still runs (its holder renewed within its
 * TTL) is left to its body, and its question goes back `answered → pending` with its decision cleared (NR9, PF11).
 */
export async function appliedOutcomesIn(tx: SqlTx, keys: KeyRing, orgId: string, runId: string, sides: Readonly<Record<string, readonly SideKey[]>>, decided: readonly Row[]): Promise<{ applied: string[]; reasked: string[] }> {
  const d = tx.dialect;
  const t = (s: string) => d.table(s);
  const out = { applied: [] as string[], reasked: [] as string[] };
  if (!decided.length) return out;
  const run = (await outcomeRunIn(tx, orgId, runId, true))!;
  for (const x of decided) {
    const toolCallId = d.readText(x.call_id)!;
    const c = await tx.query(`SELECT call_id FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [orgId, runId, toolCallId]);
    const callId = c.rows[0] ? d.readText(c.rows[0].call_id)! : undefined;
    const row = callId ? await outcomeCallIn(tx, orgId, callId) : undefined;
    if (!row || row.windowed || row.state !== 'suspended') continue;
    if (row.holder && row.liveByAge) {
      const answer = x.answer === null || x.answer === undefined ? null : JSON.parse(String(d.readText(x.answer) ?? x.answer));
      const kept = answer && typeof answer === 'object' && !Array.isArray(answer) ? Object.fromEntries(Object.entries(answer).filter(([k]) => k !== 'actor')) : answer;
      await tx.query(
        `UPDATE ${t('questions')} SET status = 'pending', answer_decision = NULL, answered_by = NULL, answered_as = NULL, answer = $1 WHERE org_id = $2 AND run_id = $3 AND call_address_hash = $4 AND question_no = $5 AND status = 'answered'`,
        [kept === null ? null : JSON.stringify(kept), orgId, runId, x.call_address_hash, x.question_no],
      );
      out.reasked.push(row.callId);
      continue;
    }
    const by = d.readText(x.answered_by) ?? 'unknown';
    const answer = x.answer === null || x.answer === undefined ? null : JSON.parse(String(d.readText(x.answer) ?? x.answer));
    const v: OutcomeVerdict = outcomeDecision(d.readBool(x.answer_decision) === true, by, answer);
    if (!(await settleOutcomeIn(tx, keys, orgId, run, row, v, sides[row.callId] ?? [], () => closeQuestionsIn(tx, orgId, runId, row.toolCallId)))) continue;
    out.applied.push(row.callId);
  }
  return out;
}

/**
 * A DELEGATED CHILD at its CANCEL or its DELETION (ruling Z9): both `runs` rows `FOR UPDATE` in ascending `run_id`
 * (Z12); when the parent's delegating call (`runs.parent_call_id`) is `suspended`, it leaves `suspended` as `failed`
 * with "sub-agent canceled", its claim epoch moved and its holder cleared, the parent's `suspended_count − 1` and
 * `awaits_next_at = now` for a parked parent (A4's `leaveSuspendedIn` with the wake), its counts and its feed. The
 * child's caller (cancel, a deletion: plan A6) runs this FIRST in its transaction, before the child's own rows.
 */
export async function delegatedChildIn(tx: SqlTx, orgId: string, childRunId: string, atMs?: number): Promise<'settled' | 'none'> {
  const d = tx.dialect;
  const t = (s: string) => d.table(s);
  const r = await tx.query(`SELECT started_by, parent_run_id, parent_call_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, childRunId]);
  const x = r.rows[0];
  const parent = x ? d.readText(x.parent_run_id) : null;
  const parentCall = x ? d.readText(x.parent_call_id) : null;
  const delegated = x ? ['sub_agent', 'workflow_tool', 'network_step'].includes(d.readText(x.started_by)!) : false;
  const ids = [childRunId, ...(delegated && parent && parent !== childRunId ? [parent] : [])].sort();
  const runs = new Map<string, RunState | undefined>();
  for (const id of ids) runs.set(id, await outcomeRunIn(tx, orgId, id));
  if (!delegated || !parent || !parentCall) return 'none';
  const p = runs.get(parent);
  if (!p) return 'none';
  tx.locks.note('tool_calls', [orgId, parent, parentCall], 'exclusive');
  const u = await tx.query(
    `UPDATE ${t('tool_calls')} SET state = 'failed', error = $1, result = NULL, settled_at = ${d.storeNow}, claim_epoch = claim_epoch + 1, holder_hold_id = NULL, holder_process_id = NULL `
    + `WHERE org_id = $2 AND run_id = $3 AND tool_call_id = $4 AND state = 'suspended'`,
    [payloadJson('sub-agent canceled'), orgId, parent, parentCall],
  );
  if (u.rowCount !== 1) return 'none';
  await leaveSuspendedIn(tx, orgId, parent, p, { toolCallId: parentCall, wake: true, ...(atMs !== undefined ? { atMs } : {}) });
  return 'settled';
}

/**
 * "recover a call of an ended run", AN ERASED CLAIM WITH NO CALL ROW (ruling NR4; §4.4 READING AN `erased` ROW): the
 * claim's `call_claims` row by its key, FOR UPDATE (no run is left to lock first). "Ran" sets `settled_at` and clears the
 * kept holder columns; "did not run" removes the row, only while `settled_at` is NULL (PH1, read under this lock), and is
 * REFUSED while the kept holder is ALIVE (PF2, PG1, PG2: the caller's process liveness on `holder_process_id` /
 * `holder_hold_id`, else `renewed_at + claim_ttl_ms` by the store's clock). A row that already holds a success is left.
 */
export async function erasedClaimIn(tx: SqlTx, orgId: string, i: ErasedClaimInput): Promise<ErasedClaimAnswer> {
  const d = tx.dialect;
  const k = i.key;
  const key = { org_id: orgId, kind: k.kind, scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: d.bindBytes(Buffer.from(k.keyHash, 'hex')) };
  const where = Object.keys(key).map((c, n) => `${d.id(c)} = $${n + 1}`).join(' AND ');
  const row = await lockedRead(tx, { table: 'call_claims', key, mode: 'exclusive', columns: [
    d.id('state'), 'settled_at', 'holder_process_id', 'holder_hold_id',
    `CASE WHEN renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`,
  ] });
  if (!row) return { outcome: 'no-claim' };
  if (d.readText(row.state) !== 'erased') return { outcome: 'not-erased' };
  if (row.settled_at !== null && row.settled_at !== undefined) return { outcome: 'settled' };
  const still = `${where} AND ${d.id('state')} = 'erased' AND settled_at IS NULL`;
  if (i.ran) {
    const n = (await tx.query(`UPDATE ${d.table('call_claims')} SET settled_at = ${d.storeNow}, holder_process_id = NULL, holder_hold_id = NULL, claim_ttl_ms = NULL, renewed_at = NULL, rev = rev + 1 WHERE ${still}`, Object.values(key))).rowCount;
    return { outcome: n === 1 ? 'ran' : 'settled' };
  }
  const holdId = d.readText(row.holder_hold_id);
  if (holdId !== null) {
    const alive = i.isLive ? await i.isLive({ processId: d.readText(row.holder_process_id), holdId }) : Number(row.live) === 1;
    if (alive) return { outcome: 'still-running' };
  }
  const n = (await tx.query(`DELETE FROM ${d.table('call_claims')} WHERE ${still}`, Object.values(key))).rowCount;
  return { outcome: n === 1 ? 'not-run' : 'settled' };
}

/** The org's erased claims in doubt (`listErasedClaims`): a plain read by the primary key's prefix, in key order. */
export async function erasedClaimsRead(engine: SqlEngine, orgId: string): Promise<ErasedClaimRow[]> {
  const d = engine.dialect;
  const r = await engine.query(
    `SELECT ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash, run_id, owner_kind, subject_id, holder_process_id, holder_hold_id, ${d.exactTimeRead(d.id('at'))} AS ${d.id('at')}, `
    + `CASE WHEN holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live `
    + `FROM ${d.table('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} IN ('dup', 'xid', 'sem') AND ${d.id('state')} = 'erased' AND settled_at IS NULL AND windowed_call = ${d.boolParam('$2')} `
    + `ORDER BY ${d.id('kind')}, scope_kind, scope_id, tool_name, key_hash`,
    [orgId, d.bindBool(false)],
  );
  return r.rows.map((x) => {
    const holdId = d.readText(x.holder_hold_id);
    const at = d.readTime(x.at);
    return {
      kind: d.readText(x.kind) as ErasedClaimRow['kind'], scopeKind: d.readText(x.scope_kind) as ErasedClaimRow['scopeKind'], scopeId: d.readText(x.scope_id)!, toolName: d.readText(x.tool_name)!,
      keyHash: d.readBytes(x.key_hash)!.toString('hex'), runId: d.readText(x.run_id), ownerKind: d.readText(x.owner_kind), subjectId: d.readText(x.subject_id),
      holder: holdId === null ? null : { processId: d.readText(x.holder_process_id), holdId }, liveByAge: Number(x.live) === 1, atMs: at ? displayMillis(at) : null,
    };
  });
}

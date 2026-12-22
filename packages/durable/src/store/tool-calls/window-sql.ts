// THE WINDOW'S WRITES on the SQL engines (Postgres, MySQL/MariaDB, SQLite): the in-transaction statements of
// window-paths.ts, over the dialect layer. THE ROW is read with every time in THE EXACT TIME form (`exactTimeRead`)
// and every JSON column through `jsonRead`; a stored time compared or written back is bound with `exactTimeBind`,
// never through a client Date. THE ROW's JSON columns are compared by today's serialized equality, per engine:
// Postgres `jsonb` equality (`CAST($n AS jsonb)`), MySQL `CAST($n AS JSON)`, MariaDB and SQLite the TEXT written by
// the one serializer (`stableStringify`). A NULL bind is `IS NULL`. Every UPDATE of THE ROW moves `rev`.
import { createHash, randomUUID } from 'node:crypto';
import { stableStringify } from '../../hash.js';
import { firstWinsInsert, lockedRead, render } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, isExactTime } from '../time.js';
import type { KeyRing } from '../keys.js';
import { deriveStatus } from '../admission/rules.js';
import { moveRunCountIn, recordRunChangeIn } from '../admission/sql.js';
import type { RunStatus } from '../admission/types.js';
import { tombstoneCheckIn } from '../owners/sql.js';
import { closeQuestionsIn, deleteSlotIn, flipSeatIn, leaveSuspendedIn, relistIn, wakeParkedOnCallIn, type RunState } from './sql.js';
import { giveBackSidesIn, insertMarkIn, insertSideIn, markKey, notRunSidesIn, renewSidesIn, sideIn, successSidesIn, updateSideIn } from './side-sql.js';
import { CALL_KINDS, OP, ROW_COLUMNS, ROW_KINDS, isExpr, type ColKind, type Cond } from './window-rules.js';
import { WindowRollback, windowPaths, type WindowEngine, type WindowImpl, type WindowRun, type WindowTx } from './window-paths.js';
import type { IdemState, WindowCallRow, WindowKey, WindowLateReport, WindowRow } from './window-types.js';
import type { CallState, SeatState } from './types.js';
import { payloadOf, payloadText } from '../values.js';
import { runIdFamilyOf } from '../../run-id-grammar.js';

const parse = (v: unknown): unknown => (v === null || v === undefined ? null : JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));
const hexOf = (b: Buffer | null) => (b ? b.toString('hex') : null);

/** A SELECT expression of a column by its kind (times exact, JSON as text). */
function sel(d: SqlDialect, c: string, kind: ColKind): string {
  if (kind === 'time') return `${d.exactTimeRead(d.id(c))} AS ${d.id(c)}`;
  if (kind === 'json' || kind === 'payload') return d.jsonRead(c);
  return d.id(c);
}

/** A column's stored value read back as its logical value. */
function readCol(d: SqlDialect, kind: ColKind, v: unknown): unknown {
  switch (kind) {
    case 'text': return d.readText(v);
    case 'int': return d.readInt(v);
    case 'bool': return d.readBool(v);
    case 'time': return d.readTime(v);
    case 'json': return parse(v);
    case 'payload': return v === null || v === undefined ? null : payloadOf(Buffer.isBuffer(v) ? v.toString('utf8') : String(v));
    case 'bytes': return hexOf(d.readBytes(v));
  }
}

/** A logical value bound for its column's kind (an ExactTime and STORE_NOW are left for `render`). */
function bindCol(d: SqlDialect, kind: ColKind | undefined, v: unknown): unknown {
  if (v === undefined || v === null || v === STORE_NOW || isExactTime(v)) return v ?? null;
  if (typeof v === 'bigint') return d.bindInt(v);
  switch (kind) {
    case 'json': return stableStringify(v);
    case 'payload': return payloadText(v);
    case 'int': return d.bindInt(v as number);
    case 'bytes': return d.bindBytes(typeof v === 'string' ? Buffer.from(v, 'hex') : (v as Buffer));
    default: return v;
  }
}

/** The SET list of an UPDATE (Expr over the row's own columns; the owner's CASE first, for MySQL's left-to-right SET). */
function setList(tx: SqlTx, kinds: Readonly<Record<string, ColKind>>, set: Record<string, unknown>, params: unknown[]): string {
  const d = tx.dialect;
  const entries = Object.entries(set).sort(([, a], [, b]) => Number(isExpr(b) && b[OP] === 'ifOwnerNull') - Number(isExpr(a) && a[OP] === 'ifOwnerNull'));
  return entries.map(([c, v]) => {
    const col = d.id(c);
    if (isExpr(v)) {
      if (v[OP] === 'keep') return `${col} = ${col}`;
      const p = render(tx, bindCol(d, kinds[c], v.v), params);
      return v[OP] === 'coalesce' ? `${col} = COALESCE(${col}, ${p})` : `${col} = CASE WHEN owner_kind IS NULL THEN ${p} ELSE ${col} END`;
    }
    return `${col} = ${render(tx, bindCol(d, kinds[c], v), params)}`;
  }).join(', ');
}

/** A condition (THE TRIPLE, OSF, REV, a state), each test NULL-safe, JSON by today's serialized equality. */
function condList(tx: SqlTx, kinds: Readonly<Record<string, ColKind>>, cond: Cond, params: unknown[]): string[] {
  const d = tx.dialect;
  return cond.map((t) => {
    const col = d.id(t[0]);
    if (t[1] === 'notTrue') return `${col} IS NOT TRUE`;
    if (t[1] === 'true') return `${col} IS TRUE`;
    if (t[1] === 'in') return `${col} IN (${t[2].map((v) => render(tx, v, params)).join(', ')})`;
    const v = t[2];
    if (v === null || v === undefined) return `${col} IS NULL`;
    const kind = t[0] === 'rev' ? 'int' : kinds[t[0]];
    const p = render(tx, bindCol(d, kind, v), params);
    if (kind === 'payload' && d.name === 'postgres') return `${col} = ${p}`; // a TEXT column on Postgres (PL132): plain text equality
    if (kind === 'json' || kind === 'payload') return d.name === 'postgres' ? `${col} = CAST(${p} AS jsonb)` : d.name === 'mysql' ? `${col} = CAST(${p} AS JSON)` : `${col} = ${p}`;
    if (kind === 'bool') return `${col} = ${d.boolParam(p)}`;
    return `${col} = ${p}`;
  });
}

export function keyOf(d: SqlDialect, keys: KeyRing, orgId: string, k: WindowKey): Record<string, unknown> {
  return { org_id: orgId, kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: d.bindBytes(keys.claimDigest(k.digest)) };
}

function rowCols(d: SqlDialect): string[] {
  const live = `CASE WHEN state = 'running' AND holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND concluded_dead_at IS NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`;
  return ['scope_kind', 'scope_id', 'tool_name', 'rev', ...ROW_COLUMNS.map((c) => sel(d, c, ROW_KINDS[c]!)), live];
}

/** THE ROW from its stored columns. */
export function windowRowOf(d: SqlDialect, r: Row, digest: string): WindowRow {
  const v = (c: string) => readCol(d, ROW_KINDS[c]!, r[c]);
  const rbr = v('ran_by_run_id') as string | null;
  return {
    key: { scopeKind: d.readText(r.scope_kind) as WindowKey['scopeKind'], scopeId: d.readText(r.scope_id)!, toolName: d.readText(r.tool_name)!, digest },
    state: v('state') as IdemState, holderCallId: v('holder_call_id') as string | null, holderClaimEpoch: v('holder_claim_epoch') as number | null,
    holderProcessId: v('holder_process_id') as string | null, holderHoldId: v('holder_hold_id') as string | null, claimTtlMs: v('claim_ttl_ms') as number | null,
    renewedAt: v('renewed_at') as WindowRow['renewedAt'], at: v('at') as WindowRow['at'], notStarted: v('not_started') === true, ownerKind: v('owner_kind') as string | null,
    subjectId: v('subject_id') as string | null, ownerOrgId: v('owner_org_id') as string | null, attempts: v('attempts') as number | null, result: v('result'),
    error: v('error'), argsHash: v('args_hash') as string | null, idempotencyKey: v('idempotency_key') as string | null,
    ranBy: rbr === null ? null : { runId: rbr, toolCallId: v('ran_by_tool_call_id') as string }, sideEffect: v('side_effect') as boolean | null,
    didNotRun: v('did_not_run') as boolean | null, concludedDeadAt: v('concluded_dead_at') as WindowRow['concludedDeadAt'], declaredNotDone: v('declared_not_done'),
    declaredNotDoneAttempts: v('declared_not_done_attempts') as number | null, declaredBy: v('declared_by') as string | null, declaredAt: v('declared_at') as WindowRow['declaredAt'],
    declaredNote: v('declared_note') as string | null, answers: v('answers'), overruledAnswer: v('overruled_answer'), priorFailure: v('prior_failure'),
    sideRecords: v('side_records'), sideRecordsDue: v('side_records_due') as boolean | null, suspendKind: v('suspend_kind') as string | null,
    suspendCallId: v('suspend_call_id') as string | null, suspendInDoubt: v('suspend_in_doubt') as string | null,
    resolvedCallIds: v('resolved_call_ids') as string[] | null, resolvedBy: v('resolved_by') as WindowRow['resolvedBy'], rest: v('record_rest'),
    rev: d.readBigInt(r.rev)!, liveByAge: Number(r.live) === 1,
  };
}

const CALL_READ = [
  'call_id', 'run_id', 'tool_call_id', 'tool_name', 'state', 'ord', 'window_pointed', 'result', 'error', 'args_hash', 'dedupe', 'attempt', 'idempotency_key', 'ran_by_run_id',
  'ran_by_tool_call_id', 'resolved_call_ids', 'resolved_by', 'claim_epoch', 'holder_hold_id', 'seat_state', 'side_effect', 'delegation', 'did_not_run', 'declared_not_done',
  'prior_failure', 'renewed_at', 'source_scope_kind', 'source_scope_id', 'source_tool_name', 'request_root_id',
];
const CALL_READ_KINDS: Record<string, ColKind> = { ...CALL_KINDS, call_id: 'text', source_key_hash: 'bytes' };
const callCols = (d: SqlDialect) => [...CALL_READ.map((c) => sel(d, c, CALL_READ_KINDS[c] ?? 'text')), 'source_key_hash'];

function callOf(d: SqlDialect, r: Row): WindowCallRow & { requestRootId: string } {
  const v = (c: string) => readCol(d, CALL_READ_KINDS[c] ?? 'text', r[c]);
  const sk = v('source_scope_kind') as string | null;
  const rbr = v('ran_by_run_id') as string | null;
  return {
    callId: v('call_id') as string, runId: v('run_id') as string | null, toolCallId: v('tool_call_id') as string, toolName: v('tool_name') as string, state: v('state') as string,
    ord: v('ord') as number | null, windowPointed: v('window_pointed') === true,
    source: sk === null ? null : { scopeKind: sk as WindowKey['scopeKind'], scopeId: v('source_scope_id') as string, toolName: v('source_tool_name') as string, digest: (v('args_hash') as string | null) ?? '' },
    result: v('result'), error: v('error'), argsHash: v('args_hash') as string | null, dedupe: v('dedupe') as string, attempt: v('attempt') as number | null,
    idempotencyKey: v('idempotency_key') as string | null, ranBy: rbr === null ? null : { runId: rbr, toolCallId: v('ran_by_tool_call_id') as string },
    resolvedCallIds: v('resolved_call_ids') as string[] | null, resolvedBy: v('resolved_by') as WindowCallRow['resolvedBy'], claimEpoch: v('claim_epoch') as number,
    holdId: v('holder_hold_id') as string | null, seatState: v('seat_state') as string, sideEffect: v('side_effect') as boolean, delegation: v('delegation') as boolean,
    didNotRun: v('did_not_run') as boolean | null, declaredNotDone: v('declared_not_done'), priorFailure: v('prior_failure'), renewedAt: v('renewed_at') as WindowCallRow['renewedAt'],
    requestRootId: v('request_root_id') as string,
  };
}

const LEGACY = [
  'state', 'request_root_id', 'holder_process_id', 'holder_hold_id', 'claim_ttl_ms', 'renewed_at', 'attempt', 'result', 'error', 'args_hash', 'idempotency_key', 'ran_by_run_id',
  'ran_by_tool_call_id', 'side_effect', 'did_not_run', 'concluded_dead_at', 'declared_not_done', 'declared_not_done_attempts', 'declared_by', 'declared_at', 'declared_note',
  'answers', 'overruled_answer', 'prior_failure', 'side_records_due', 'resolved_call_ids', 'resolved_by', 'delegation',
];


export function sqlWindow(engine: SqlEngine, keys: KeyRing): WindowImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  return {
    window(orgId) {
      const kw = (k: WindowKey) => keyOf(d, keys, orgId, k);
      const whereOf = (tx: SqlTx, key: Record<string, unknown>, params: unknown[]) => Object.entries(key).map(([c, v]) => `${d.id(c)} = ${render(tx, v, params)}`).join(' AND ');

      const txOf = (q: SqlTx): WindowTx => {
        const runState = (r: WindowRun): RunState => ({ epoch: r.epoch, final: r.final, canceled: false, compensated: false, nextOrd: r.nextOrd, suspended: r.suspended, outcome: r.outcome, admitted: r.admitted, status: r.status, owner: r.owner });
        return {
          async run(runId, mode) {
            const r = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode, columns: ['attempt_epoch', 'canceled_at', 'compensated_at', 'outcome', 'next_ord', 'suspended_count', 'admitted_at', 'owner_kind', 'subject_id', 'request_root_id'] });
            if (!r) return undefined;
            const outcome = d.readText(r.outcome);
            const suspended = d.readInt(r.suspended_count)!;
            const canceled = r.canceled_at !== null && r.canceled_at !== undefined;
            return {
              epoch: d.readInt(r.attempt_epoch)!, requestRootId: d.readText(r.request_root_id) ?? runId, final: canceled || outcome === 'completed', nextOrd: d.readInt(r.next_ord)!,
              suspended, outcome, admitted: r.admitted_at !== null && r.admitted_at !== undefined, status: deriveStatus(outcome, suspended, r.admitted_at !== null && r.admitted_at !== undefined) as RunStatus, owner: { ownerKind: d.readText(r.owner_kind)!, subjectId: d.readText(r.subject_id) },
              // A task's launcher mark is read plain: the mark and the task's `compensated_at` are written in one transaction.
              compensated: (r.compensated_at !== null && r.compensated_at !== undefined)
                || (runIdFamilyOf(runId) === 'task' && (await q.query(`SELECT 1 AS found FROM ${t('tool_calls')} WHERE org_id = $1 AND task_run_id = $2 AND task_condemned_at IS NOT NULL`, [orgId, runId])).rows.length > 0),
            };
          },
          async call(callId, mode) {
            const r = await lockedRead(q, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, mode, columns: callCols(d) });
            return r ? callOf(d, r) : undefined;
          },
          async insertCall(callId, cols) {
            const values: Record<string, unknown> = {};
            for (const [c, v] of Object.entries(cols)) values[c] = bindCol(d, CALL_KINDS[c], v);
            return firstWinsInsert(q, { table: 'tool_calls', key: { org_id: orgId, call_id: callId }, values });
          },
          async setCall(callId, set) {
            const params: unknown[] = [];
            const sets = setList(q, CALL_KINDS, set, params);
            q.locks.note('tool_calls', [orgId, callId], 'exclusive');
            return (await q.query(`UPDATE ${t('tool_calls')} SET ${sets} WHERE org_id = ${render(q, orgId, params)} AND call_id = ${render(q, callId, params)}`, params)).rowCount;
          },
          async takeOrd(runId, ord) {
            await q.query(`UPDATE ${t('runs')} SET next_ord = $1, tool_calls = tool_calls + 1, last_activity_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3`, [d.bindInt(ord), orgId, runId]);
          },
          feed: (runId) => recordRunChangeIn(q, orgId, runId),
          async enterSuspended(runId, run) {
            const to = deriveStatus(run.outcome, run.suspended + 1, run.admitted);
            await q.query(`UPDATE ${t('runs')} SET suspended_count = suspended_count + 1, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
            await moveRunCountIn(q, orgId, runId, run.status, to);
            if (run.status !== 'suspended' && to === 'suspended') await relistIn(q, orgId, runId, true);
            await recordRunChangeIn(q, orgId, runId);
          },
          leaveSuspended: (runId, run, toolCallId, wake) => leaveSuspendedIn(q, orgId, runId, runState(run), { toolCallId, wake }),
          closeQuestions: (runId, toolCallId) => closeQuestionsIn(q, orgId, runId, toolCallId),
          async questionNo(runId, callAddress) {
            const cah = d.bindBytes(callHash(callAddress));
            q.locks.note('questions', [orgId, runId, callHash(callAddress).toString('hex')], 'exclusive');
            const no = await q.query(`SELECT MAX(question_no) AS n FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3`, [orgId, runId, cah]);
            return (d.readInt(no.rows[0]?.n ?? null) ?? 0) + 1;
          },
          async insertQuestion(runId, no, call, qn, listed) {
            await firstWinsInsert(q, { table: 'questions', key: { org_id: orgId, run_id: runId, call_address_hash: d.bindBytes(callHash(call.callAddress)), question_no: d.bindInt(no) }, values: {
              call_address: call.callAddress, question_id: qn.questionId, call_id: call.toolCallId, subject_id: call.subjectId, kind: qn.kind, status: 'pending', needs: qn.needs,
              prompt: payloadText(qn.prompt), asked_at: STORE_NOW, created_at: STORE_NOW, listed,
            } });
          },
          async hasDenial(runId, callAddress) {
            q.locks.note('call_denials', [orgId, runId, callHash(callAddress).toString('hex')], 'shared');
            return (await q.query(`SELECT 1 AS found FROM ${t('call_denials')} WHERE org_id = $1 AND run_id = $2 AND call_address_hash = $3`, [orgId, runId, d.bindBytes(callHash(callAddress))])).rows.length > 0;
          },
          flipSeat: (row, counts) => flipSeatIn(q, orgId, { callId: row.callId, requestRootId: row.requestRootId, seatState: row.seatState as SeatState }, counts),
          deleteSlot: (root, callId) => deleteSlotIn(q, orgId, root, callId),
          async renewSlot(root, callId, runId, ttlMs) {
            const key = [orgId, root, callId];
            q.locks.note('request_slots', key, 'exclusive');
            const expires = d.plusMs(d.storeNow, String(ttlMs));
            const s = await q.query(`UPDATE ${t('request_slots')} SET expires_at = ${expires} WHERE org_id = $1 AND request_root_id = $2 AND holder_call_id = $3`, key);
            if (s.rowCount === 0) await q.query(`INSERT INTO ${t('request_slots')} (org_id, request_root_id, holder_call_id, run_id, taken_at, expires_at) VALUES ($1, $2, $3, $4, ${d.storeNow}, ${expires})`, [...key, runId]);
          },
          async wake(runId) {
            await q.query(`UPDATE ${t('runs')} SET awaits_next_at = CASE WHEN exec_status = 'parked' THEN ${d.storeNow} ELSE awaits_next_at END WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          },
          wakeParkedOn: (runId, toolCallId) => wakeParkedOnCallIn(q, orgId, runId, toolCallId),
          keyHash: (digest) => keys.claimDigest(digest),
          async row(k, mode) {
            const r = await lockedRead(q, { table: 'call_claims', key: kw(k), mode: mode === 'shared-fenced' ? 'shared' : mode, columns: rowCols(d) });
            return r ? windowRowOf(d, r, k.digest) : undefined;
          },
          async insertRow(k, cols) {
            const values: Record<string, unknown> = {};
            for (const [c, v] of Object.entries(cols)) values[c] = bindCol(d, c === 'rev' ? 'int' : ROW_KINDS[c], v);
            return firstWinsInsert(q, { table: 'call_claims', key: kw(k), values });
          },
          async writeRow(k, set, cond) {
            const params: unknown[] = [];
            const sets = setList(q, ROW_KINDS, set, params);
            const where = [whereOf(q, kw(k), params), ...condList(q, ROW_KINDS, cond, params)].join(' AND ');
            q.locks.note('call_claims', Object.values(kw(k)), 'exclusive');
            return (await q.query(`UPDATE ${t('call_claims')} SET ${sets}${sets ? ', ' : ''}rev = rev + 1 WHERE ${where}`, params)).rowCount;
          },
          async rowVersion(k) {
            const params: unknown[] = [];
            const r = await q.query(`SELECT rev, ${d.exactTimeRead('renewed_at')} AS renewed_at FROM ${t('call_claims')} WHERE ${whereOf(q, kw(k), params)}`, params);
            return { rev: d.readBigInt(r.rows[0]!.rev)!, renewedAt: d.readTime(r.rows[0]!.renewed_at) };
          },
          async deleteRow(k) {
            const params: unknown[] = [];
            q.locks.note('call_claims', Object.values(kw(k)), 'exclusive');
            return (await q.query(`DELETE FROM ${t('call_claims')} WHERE ${whereOf(q, kw(k), params)}`, params)).rowCount;
          },
          async deleteLate(k) {
            const h = d.bindBytes(keys.claimDigest(k.digest));
            q.locks.note('tool_call_late_reports', [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName], 'exclusive');
            return (await q.query(`DELETE FROM ${t('tool_call_late_reports')} WHERE org_id = $1 AND claim_kind = 'idem' AND scope_kind = $2 AND scope_id = $3 AND claim_tool_name = $4 AND claim_key_hash = $5`,
              [orgId, k.scopeKind, k.scopeId, k.toolName, h])).rowCount;
          },
          async insertLate(k, v) {
            const reportId = randomUUID();
            await firstWinsInsert(q, { table: 'tool_call_late_reports', key: { org_id: orgId, report_id: reportId }, values: {
              call_id: null, attempt: d.bindInt(v.attempt), outcome: 'succeeded', result: v.result === undefined ? null : payloadText(v.result), same_as_settled: v.sameAsSettled,
              reported_at: STORE_NOW, run_id: null, claim_kind: 'idem', scope_kind: k.scopeKind, scope_id: k.scopeId, claim_tool_name: k.toolName,
              claim_key_hash: d.bindBytes(keys.claimDigest(k.digest)), subject_id: null, writer_subject_id: null,
            } });
            return reportId;
          },
          async legacyArgs(runId, toolName, digest) {
            q.locks.note('tool_calls', [orgId, runId, 'args', toolName, digest], 'shared');
            const r = await q.query(`SELECT ${LEGACY.map((c) => sel(d, c, CALL_KINDS[c] ?? 'text')).join(', ')} FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND dedupe = 'args' AND tool_name = $3 AND args_hash = $4${d.lockSuffix('shared')}`,
              [orgId, runId, toolName, d.bindBytes(Buffer.from(digest, 'hex'))]);
            const x = r.rows[0];
            if (!x) return undefined;
            return Object.fromEntries(LEGACY.map((c) => [c, readCol(d, CALL_KINDS[c] ?? 'text', x[c])]));
          },
          async siblings(toolName, notDigest, limit) {
            const r = await q.query(`SELECT state, args_hash FROM ${t('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} = 'idem' AND scope_kind = 'org' AND scope_id = '' AND tool_name = $2 AND key_hash <> $3 ORDER BY key_hash LIMIT ${limit}`,
              [orgId, toolName, d.bindBytes(keys.claimDigest(notDigest))]);
            return r.rows.map((x) => ({ state: d.readText(x.state)!, argsHash: hexOf(d.readBytes(x.args_hash)) }));
          },
          async storeMillis() {
            const expr = d.name === 'sqlite' ? d.storeNow : d.name === 'postgres' ? `CAST(FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) AS bigint)` : `CAST(FLOOR(UNIX_TIMESTAMP(NOW(6)) * 1000) AS SIGNED)`;
            const r = await q.query(`SELECT ${expr} AS t`, []);
            return Number(r.rows[0]!.t);
          },
          async fenced(runIds) {
            for (const id of runIds) if ((await tombstoneCheckIn(q, keys, orgId, id, false)).own?.kind === 'erased') return true;
            return false;
          },
          insertMark: (kind, scopeKind, scopeId, toolName, digest, callId, toolCallId, owner) => insertMarkIn(q, keys, orgId, markKey(kind, scopeKind, scopeId, toolName, digest), callId, toolCallId, owner),
          setSide: (side, set, cond) => updateSideIn(q, keys, orgId, side, set, { rev: cond.rev }),
          successSides: (callId, sides, owner, isLive) => successSidesIn(q, keys, orgId, callId, sides, owner, isLive),
          giveBackSides: (holder, runId, held) => giveBackSidesIn(q, keys, orgId, holder, runId, held),
          renewSides: (holder, sides) => renewSidesIn(q, keys, orgId, holder, sides),
          side: (k, mode) => sideIn(q, keys, orgId, k, mode),
          insertSide: (k, cols, owner, threadId) => insertSideIn(q, keys, orgId, k, cols, owner, threadId),
          notRunSides: (callId, sides, notAgain) => notRunSidesIn(q, keys, orgId, callId, sides, notAgain),
        };
      };

      const e: WindowEngine = {
        tx: <T>(label: string, fn: (w: WindowTx) => Promise<T>) => engine.transaction((q) => fn(txOf(q)), { label }).catch((err: unknown) => {
          if (err instanceof WindowRollback) return err.answer as T;
          throw err;
        }),
        async readRow(k) {
          const key = kw(k);
          const params = Object.values(key);
          const r = await engine.query(`SELECT ${rowCols(d).join(', ')} FROM ${t('call_claims')} WHERE ${Object.keys(key).map((c, n) => `${d.id(c)} = $${n + 1}`).join(' AND ')}`, params);
          return r.rows[0] ? windowRowOf(d, r.rows[0], k.digest) : undefined;
        },
        async readLate(k): Promise<WindowLateReport[]> {
          const r = await engine.query(
            `SELECT report_id, call_id, run_id, subject_id, writer_subject_id, ${d.id('attempt')}, outcome, ${d.jsonRead('result')}, same_as_settled, ${d.exactTimeRead('reported_at')} AS reported_at FROM ${t('tool_call_late_reports')} WHERE org_id = $1 AND claim_kind = 'idem' AND scope_kind = $2 AND scope_id = $3 AND claim_tool_name = $4 AND claim_key_hash = $5 ORDER BY reported_at, report_id`,
            [orgId, k.scopeKind, k.scopeId, k.toolName, d.bindBytes(keys.claimDigest(k.digest))]);
          return r.rows.map((x) => ({
            reportId: d.readText(x.report_id)!, attempt: d.readInt(x.attempt), outcome: d.readText(x.outcome) as 'succeeded' | 'failed', result: x.result === null || x.result === undefined ? null : payloadOf(String(d.readText(x.result))), sameAsSettled: d.readBool(x.same_as_settled),
            reportedAt: d.readTime(x.reported_at)!, callId: d.readText(x.call_id), runId: d.readText(x.run_id), subjectId: d.readText(x.subject_id), writerSubjectId: d.readText(x.writer_subject_id),
          }));
        },
        async readCall(callId) {
          const r = await engine.query(`SELECT ${callCols(d).join(', ')} FROM ${t('tool_calls')} WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
          return r.rows[0] ? callOf(d, r.rows[0]) : undefined;
        },
      };
      return windowPaths(e);
    },
  };
}

/** THE CALL'S ADDRESS DIGEST (§4.3, ops.ts `callAddressHash`). */
const callHash = (address: string): Buffer => createHash('sha256').update(address, 'utf8').digest();


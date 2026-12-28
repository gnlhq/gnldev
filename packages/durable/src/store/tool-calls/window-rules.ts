// THE WINDOW'S ROW's rules, once for every store (design §8.1 WORDS): THE ROW's columns by kind, REPLACE and MERGE,
// THE KEPT SET, REV's start, THE TRIPLE, THE OWN-STAMP FENCE (OSF) as one condition, the Owner's first-writer-wins
// statement, a record's columns and a mirror's, the released forms, and today's text of a window key. The engine
// layers (window-sql.ts, window-mongo.ts) bind these logical values; the paths (window-paths.ts) name them.
import { STORE_NOW, type ExactTime } from '../time.js';
import { revStart } from './side-rules.js';
import type { ResolvedBy } from './types.js';
import type { IdemState, WindowKey, WindowOwner, WindowRecord, WindowRow, WindowStamp, WindowTriple } from './window-types.js';

export { revStart };

/** A column value that is an expression over the row's own columns (the old values: every engine reads SET's inputs from the row as it was). */
export const OP = Symbol('gnl.window.op');
export type Expr =
  /** `col = COALESCE(col, v)`. */
  | { readonly [OP]: 'coalesce'; readonly v: unknown }
  /** The Owner's three as one value, first writer wins whole (`CASE WHEN owner_kind IS NULL THEN v ELSE col END`). */
  | { readonly [OP]: 'ifOwnerNull'; readonly v: unknown }
  /** `col = col` (a REPLACE that leaves a column as stored, W26's lease). */
  | { readonly [OP]: 'keep' };
export const coalesce = (v: unknown): Expr => ({ [OP]: 'coalesce', v });
export const ifOwnerNull = (v: unknown): Expr => ({ [OP]: 'ifOwnerNull', v });
export const KEEP: Expr = { [OP]: 'keep' };
export const isExpr = (v: unknown): v is Expr => typeof v === 'object' && v !== null && OP in v;

/** One test of a condition: `eq` (NULL-safe: a NULL bind is `IS NULL`), `in`, `notTrue` (`IS NOT TRUE`), `true`. */
export type Test = readonly [col: string, op: 'eq', v: unknown] | readonly [col: string, op: 'in', v: readonly string[]] | readonly [col: string, op: 'notTrue' | 'true'];
export type Cond = readonly Test[];

/** `payload`: an opaque payload, the payload codec's text (PL132); `json`: a plain JSON value the store decides on. */
export type ColKind = 'text' | 'int' | 'bool' | 'time' | 'json' | 'payload' | 'bytes';

/** THE ROW's columns beside its key and `rev`, by kind (§4.4 `call_claims`, 68 columns). */
export const ROW_KINDS: Readonly<Record<string, ColKind>> = {
  state: 'text', holder_call_id: 'text', holder_claim_epoch: 'int', holder_process_id: 'text', holder_hold_id: 'text', claim_ttl_ms: 'int', renewed_at: 'time', at: 'time',
  settled_at: 'time', expires_at: 'time', committed: 'bool', nudged: 'bool', not_started: 'bool', windowed_call: 'bool', completed_by_call_id: 'text', completed_by_at: 'time',
  completed_by_nonce: 'text', completed_by_amounts: 'json', completed_by_channel: 'text', prior_holder_call_id: 'text', prior_holder_at: 'time', digest_alg: 'text',
  owner_kind: 'text', subject_id: 'text', owner_org_id: 'text', thread_id: 'text', run_id: 'text', channel: 'text', identity: 'json', amounts: 'json', discriminators: 'json',
  canonical: 'text', embedding: 'json', embed_model_id: 'text', template_version: 'text', resolved_call_ids: 'json', resolved_by: 'json', attempts: 'int', result: 'payload',
  error: 'payload', args_hash: 'bytes', idempotency_key: 'text', ran_by_run_id: 'text', ran_by_tool_call_id: 'text', side_effect: 'bool', did_not_run: 'bool',
  concluded_dead_at: 'time', declared_not_done: 'json', declared_not_done_attempts: 'int', declared_by: 'text', declared_at: 'time', declared_note: 'text', answers: 'json',
  overruled_answer: 'json', prior_failure: 'json', side_records: 'json', side_records_due: 'bool', suspend_kind: 'text', suspend_call_id: 'text', suspend_in_doubt: 'text',
  record_rest: 'json',
};
export const ROW_COLUMNS: readonly string[] = Object.keys(ROW_KINDS);

/** THE KEPT SET (beside the key and `rev`): a REPLACE never changes these unless it names them. */
const KEPT: ReadonlySet<string> = new Set(['at', 'digest_alg', 'owner_kind', 'subject_id', 'owner_org_id', 'holder_call_id']);
/** The NOT NULL flags with no DEFAULT: a REPLACE binds them `false` itself. */
const FLAGS: ReadonlySet<string> = new Set(['committed', 'nudged', 'not_started']);

/** REPLACE: every column of THE ROW not named set NULL (a flag `false`), THE KEPT SET left unless named. */
export function replace(set: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of ROW_COLUMNS) {
    if (c in set) out[c] = set[c];
    else if (!KEPT.has(c)) out[c] = FLAGS.has(c) ? false : null;
  }
  return out;
}

/** The `tool_calls` columns a windowed call's writes touch, by kind. */
export const CALL_KINDS: Readonly<Record<string, ColKind>> = {
  run_id: 'text', request_root_id: 'text', call_address: 'text', tool_call_id: 'text', subject_id: 'text', tool_name: 'text', args_hash: 'bytes', dedupe: 'text',
  idempotency_key: 'text', state: 'text', holder_process_id: 'text', holder_hold_id: 'text', claim_epoch: 'int', attempt: 'int', claim_ttl_ms: 'int', side_effect: 'bool',
  delegation: 'bool', concluded_dead_at: 'time', declared_not_done: 'json', declared_not_done_attempts: 'int', result: 'payload', source_claim_kind: 'text',
  source_scope_kind: 'text', source_scope_id: 'text', source_tool_name: 'text', source_key_hash: 'bytes', source_subject_id: 'text', error: 'payload', seat_state: 'text',
  started_at: 'time', renewed_at: 'time', settled_at: 'time', did_not_run: 'bool', declared_by: 'text', declared_at: 'time', declared_note: 'text', prior_failure: 'json',
  resolved_call_ids: 'json', resolved_by: 'json', ord: 'int', window_pointed: 'bool', ran_by_run_id: 'text', ran_by_tool_call_id: 'text', ran_by_call_id: 'text',
  answers: 'json', overruled_answer: 'json', side_records_due: 'bool',
};

/** Today's key text of a window (`journal.ts:291-294, 322-330, 344-348`). */
export function windowKeyText(k: WindowKey, digest: string = k.digest): string {
  const tail = `args-${k.toolName}-${digest}`;
  return k.scopeKind === 'request' ? `xreq:${k.scopeId}:${tail}` : k.scopeKind === 'thread' ? `xthr:${k.scopeId}:${tail}` : `xrun:${tail}`;
}

/** A window key's text parsed back (cell J; the park's `awaits.key`); undefined for any other key. */
export function parseWindowKey(text: string): WindowKey | undefined {
  const m = /^(?:xreq:([^:]+):|xthr:([^:]+):|xrun:)args-(.+)-([0-9a-f]{16})$/.exec(text);
  if (!m) return undefined;
  const scopeKind = m[1] !== undefined ? 'request' : m[2] !== undefined ? 'thread' : 'org';
  return { scopeKind, scopeId: m[1] ?? m[2] ?? '', toolName: m[3]!, digest: m[4]! };
}

const lists = (ids: readonly string[] | null | undefined, by: readonly ResolvedBy[] | null | undefined) => ({ resolved_call_ids: ids ?? null, resolved_by: by ?? null });

/** A record's columns on THE ROW (the fields today's record carries; the rest stays NULL under a REPLACE). */
export function recordCols(r: WindowRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { state: r.state };
  const put = (c: string, v: unknown) => { if (v !== undefined) out[c] = v; };
  put('attempts', r.attempts); put('result', r.result); put('error', r.error); put('args_hash', r.argsHash); put('idempotency_key', r.idempotencyKey);
  if (r.ranBy !== undefined) { out.ran_by_run_id = r.ranBy?.runId ?? null; out.ran_by_tool_call_id = r.ranBy?.toolCallId ?? null; }
  put('side_effect', r.sideEffect); put('did_not_run', r.didNotRun); put('declared_not_done', r.declaredNotDone); put('declared_not_done_attempts', r.declaredNotDoneAttempts);
  put('declared_by', r.declaredBy); put('declared_at', r.declaredAt === 'now' ? STORE_NOW : r.declaredAt); put('declared_note', r.declaredNote); put('answers', r.answers);
  put('overruled_answer', r.overruledAnswer); put('prior_failure', r.priorFailure); put('side_records', r.sideRecords); put('side_records_due', r.sideRecordsDue);
  put('suspend_kind', r.suspendKind); put('suspend_call_id', r.suspendCallId); put('suspend_in_doubt', r.suspendInDoubt);
  if (r.resolvedCallIds !== undefined) out.resolved_call_ids = r.resolvedCallIds;
  if (r.resolvedBy !== undefined) out.resolved_by = r.resolvedBy;
  put('record_rest', r.rest); put('not_started', r.notStarted);
  return out;
}

/** THE ROW's every column as stored (W14's prior VERBATIM, every time in THE EXACT TIME form; the KEPT holder included). */
export function priorCols(p: WindowRow): Record<string, unknown> {
  return {
    state: p.state, holder_call_id: p.holderCallId, holder_claim_epoch: p.holderClaimEpoch, holder_process_id: p.holderProcessId, holder_hold_id: p.holderHoldId,
    claim_ttl_ms: p.claimTtlMs, renewed_at: p.renewedAt, not_started: p.notStarted, attempts: p.attempts, result: p.result, error: p.error, args_hash: p.argsHash,
    idempotency_key: p.idempotencyKey, ran_by_run_id: p.ranBy?.runId ?? null, ran_by_tool_call_id: p.ranBy?.toolCallId ?? null, side_effect: p.sideEffect,
    did_not_run: p.didNotRun, concluded_dead_at: p.concludedDeadAt, declared_not_done: p.declaredNotDone, declared_not_done_attempts: p.declaredNotDoneAttempts,
    declared_by: p.declaredBy, declared_at: p.declaredAt, declared_note: p.declaredNote, answers: p.answers, overruled_answer: p.overruledAnswer,
    prior_failure: p.priorFailure, side_records: p.sideRecords, side_records_due: p.sideRecordsDue, suspend_kind: p.suspendKind, suspend_call_id: p.suspendCallId,
    suspend_in_doubt: p.suspendInDoubt, ...lists(p.resolvedCallIds, p.resolvedBy), record_rest: p.rest,
  };
}

/** A running stamp's columns (W8, W10: the attempt's OSF binds, `renewed_at` the store's clock). */
export function stampCols(s: Omit<WindowStamp, 'renewedAt'>): Record<string, unknown> {
  return {
    state: 'running', holder_call_id: s.callId, holder_claim_epoch: s.claimEpoch, holder_process_id: s.processId, holder_hold_id: s.holdId, claim_ttl_ms: s.claimTtlMs,
    renewed_at: STORE_NOW, attempts: s.attempts, idempotency_key: s.idempotencyKey, side_records: s.sideRecords ?? null, answers: s.answers ?? null, not_started: false,
  };
}

/** THE TRIPLE as a condition (`IS NOT DISTINCT FROM`; `renewed_at` by THE EXACT TIME). */
export const tripleCond = (t: WindowTriple): Cond => [['state', 'eq', t.state], ['renewed_at', 'eq', t.renewedAt], ['attempts', 'eq', t.attempts]];

/** The columns OSF tests absent: every field of today's record that a `running` stamp does not carry. */
const OSF_ABSENT = [
  'result', 'error', 'args_hash', 'ran_by_run_id', 'ran_by_tool_call_id', 'side_effect', 'did_not_run', 'declared_not_done', 'declared_not_done_attempts', 'declared_by',
  'declared_at', 'declared_note', 'overruled_answer', 'prior_failure', 'side_records_due', 'suspend_kind', 'suspend_call_id', 'suspend_in_doubt', 'resolved_call_ids',
  'resolved_by', 'record_rest',
];

/**
 * THE OWN-STAMP FENCE (OSF): today's `ownValue` / `isOwnConcludedDead` as one condition. The stored value is the
 * attempt's own stamp, or that stamp with only the engine's dead mark added: `concluded_dead_at` is the one free
 * column; a person's "it did not run" (`declared_not_done`) makes it miss. No REV test.
 */
export function osfCond(s: WindowStamp): Cond {
  return [
    ['state', 'eq', 'running'], ['holder_hold_id', 'eq', s.holdId], ['holder_process_id', 'eq', s.processId], ['renewed_at', 'eq', s.renewedAt], ['attempts', 'eq', s.attempts],
    ['claim_ttl_ms', 'eq', s.claimTtlMs], ['idempotency_key', 'eq', s.idempotencyKey], ['side_records', 'eq', s.sideRecords ?? null], ['answers', 'eq', s.answers ?? null],
    ...OSF_ABSENT.map((c) => [c, 'eq', null] as const),
  ];
}

/** The Owner on a write that today goes through `writeToolTerminal` on the cross-run key: first writer wins, whole. */
export function ownerSet(k: WindowKey, o: WindowOwner): Record<string, unknown> {
  if (k.scopeKind !== 'org') return {};
  return { subject_id: ifOwnerNull(o.subjectId ?? null), owner_org_id: ifOwnerNull(o.orgId ?? null), owner_kind: coalesce(o.kind) };
}

/** The owner columns of THE ROW's insert: the caller's on a cross-run ROW; the writer's kind, no person, on another window's. */
export function ownerInsert(k: WindowKey, o: WindowOwner): Record<string, unknown> {
  return k.scopeKind === 'org' ? { owner_kind: o.kind, subject_id: o.subjectId ?? null, owner_org_id: o.orgId ?? null } : { owner_kind: o.kind, subject_id: null, owner_org_id: null };
}

/** The columns of THE ROW's insert beside a record (`at`, `digest_alg`, REV's random start, the flags, the owner). */
export function insertCols(k: WindowKey, owner: Record<string, unknown>, set: Record<string, unknown>): Record<string, unknown> {
  void k;
  return { ...replace(set), ...owner, at: STORE_NOW, digest_alg: 'hmac-sha256', holder_call_id: set.holder_call_id ?? null, rev: revStart() };
}

/** W27's released form (`idempotent-tools.ts:176`): `{previous:'failed', releasedAt, toolName}`, not "not started". */
export const releasedAfterFailure = (toolName: string, releasedAt: number) => ({ state: 'released', not_started: false, record_rest: { previous: 'failed', releasedAt, toolName } });

/** The answers today's consumers accept (`isAnswer`): the record's lists are appended only over these. */
export const WINDOW_ANSWERS: ReadonlySet<IdemState> = new Set(['succeeded', 'denied', 'reflected']);

/**
 * A WINDOW'S ANSWER BY ITS CALL'S NAME: a duplicate the policy skipped is `denied` on the window's row, whose list of states has
 * no `skipped`; its output says which it is. The call's own row (the mirror) and every record read from the window say `skipped`.
 */
export const callStateOf = <S extends IdemState>(state: S, result: unknown): S | 'skipped' =>
  state === 'denied' && typeof result === 'object' && result !== null && (result as { __gnl_skipped?: unknown }).__gnl_skipped === true ? 'skipped' : state;

/** A mirror's columns from a record as stamped (§4.4 THE MIRROR: NOT `answers`, `overruled_answer`, `side_records`). */
export function mirrorCols(r: Pick<WindowRow, 'state' | 'result' | 'error' | 'attempts' | 'idempotencyKey' | 'ranBy' | 'resolvedCallIds' | 'resolvedBy' | 'didNotRun' | 'declaredNotDone' | 'priorFailure' | 'declaredBy' | 'declaredNote'> & { sideEffect?: boolean | null; declaredAt?: ExactTime | typeof STORE_NOW | null }): Record<string, unknown> {
  return {
    state: callStateOf(r.state, r.result), result: r.result ?? null, error: r.error ?? null, attempt: r.attempts ?? null, idempotency_key: r.idempotencyKey ?? null,
    ran_by_run_id: r.ranBy?.runId ?? null, ran_by_tool_call_id: r.ranBy?.toolCallId ?? null, ...lists(r.resolvedCallIds, r.resolvedBy),
    did_not_run: r.didNotRun ?? null, declared_not_done: r.declaredNotDone ?? null, prior_failure: r.priorFailure ?? null, declared_by: r.declaredBy ?? null,
    declared_at: r.declaredAt ?? null, declared_note: r.declaredNote ?? null, settled_at: r.state === 'suspended' ? null : STORE_NOW,
    ...(typeof r.sideEffect === 'boolean' ? { side_effect: r.sideEffect } : {}),
  };
}

/** A record as a row-shaped value (for a mirror written from a record that is not yet read back). */
export function recordAsRow(r: WindowRecord): Parameters<typeof mirrorCols>[0] {
  return {
    state: r.state, result: r.result, error: r.error, attempts: r.attempts ?? null, idempotencyKey: r.idempotencyKey ?? null, ranBy: r.ranBy ?? null,
    resolvedCallIds: r.resolvedCallIds ?? null, resolvedBy: r.resolvedBy ?? null, didNotRun: r.didNotRun ?? null, declaredNotDone: r.declaredNotDone,
    priorFailure: r.priorFailure, declaredBy: r.declaredBy ?? null, declaredNote: r.declaredNote ?? null, sideEffect: r.sideEffect ?? null,
    declaredAt: r.declaredAt === 'now' ? STORE_NOW : r.declaredAt ?? null,
  };
}

/** A suspended ROW consumed by a call of another run or a later call (A15, A16): the sentinel's `toolCallId` is the consumer's. */
export function sentinelFor(result: unknown, toolCallId: string, suspendCallId: string | null): unknown {
  if (typeof result !== 'object' || result === null) return result;
  const s = (result as { __gnl_suspend?: Record<string, unknown> }).__gnl_suspend;
  if (!s || typeof s !== 'object') return result;
  // The call's own re-ask id (`~q<n>`) keeps the stored one (`durable-tool.ts:1142-1143`).
  if (suspendCallId !== null && suspendCallId.startsWith(`${toolCallId}~q`)) return result;
  return { ...(result as object), __gnl_suspend: { ...s, toolCallId } };
}

/** W27's sibling, printed: its key rebuilt from `args_hash`, or "(digest not stored, <state>)" (CHANGELOG line (7)). */
export const siblingText = (toolName: string, argsHash: string | null, state: string): string =>
  argsHash !== null ? `xrun:args-${toolName}-${argsHash}` : `xrun:args-${toolName}-(digest not stored, ${state})`;

/** A take's attempt count (W8: 1; W10: `attemptsInDoubt(row) + 1`, given by the engine). */
export const takeAttempts = (over: { attempts?: number } | undefined): number => (over?.attempts ?? 0) + 1;

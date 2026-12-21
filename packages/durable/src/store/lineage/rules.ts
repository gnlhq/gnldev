// The lineage domain's rules, the same on every store (plan A5c): the copied call's id in the fork, and what a copied
// call seeds (today's `seedFromHistory`, `limits.ts:784-830`).
import { createHash } from 'node:crypto';
import type { PlanCall } from './paths.js';
import { LIMIT_COLUMNS } from '../admission/rules.js';

/**
 * A copied call's `call_id` in the fork (CHOSEN BY THE WRITER): a digest of the fork's id and the source call's id, so a
 * second fork into the same id after a crash meets the same key and its first-wins insert finds the row already
 * copied (PL59i). Today a copied record is keyed by the fork's run id and the call's provider id, the same one-to-one map.
 */
export function forkCallId(forkRunId: string, sourceCallId: string): string {
  return `fork-${createHash('sha256').update(`${forkRunId}\0${sourceCallId}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/**
 * What a copied call seeds (`seedFromHistory`): every copied call adds 1 to `tool_calls` (PL95d); a call whose answer
 * lives in a window (a mirror: `source_*` set) moves nothing else, since in the fork no copied request-window call
 * executed here and a thread or cross-run window is shared (`:823`); any other adds 1 to `succeeded_tool_calls` when
 * it is `succeeded` and not a delegation, or `failed` with its side effect (`:827`), and moves the loop chain.
 */
export function seedOfCall(c: Pick<PlanCall, 'state' | 'delegation' | 'sideEffect' | 'source'>): { succeeded: boolean; chains: boolean } {
  if (c.source !== null) return { succeeded: false, chains: false };
  return { succeeded: (c.state === 'succeeded' && !c.delegation) || (c.state === 'failed' && c.sideEffect), chains: true };
}

/** A copied call's address in the fork: the source's address with the fork's run id in its place. */
export function addressIn(sourceRunId: string, forkRunId: string, address: string): string {
  return address.startsWith(sourceRunId + ':') ? forkRunId + address.slice(sourceRunId.length) : address;
}

/**
 * The `tool_calls` columns a fork copies AS STORED: every column but the ones the copy sets (`call_id`, `run_id`,
 * `request_root_id`, `call_address`, `ord`, `seat_state`, `source_scope_id`) and the run's own records that are not
 * the call's (the task's spec, the unwind's `comp_*`, `event_seq`: today separate records, not copied).
 */
export const COPIED_CALL_COLUMNS = [
  'tool_call_id', 'subject_id', 'tool_name', 'args_hash', 'dedupe', 'idempotency_key', 'state', 'holder_process_id', 'holder_hold_id', 'claim_epoch', 'attempt',
  'claim_ttl_ms', 'side_effect', 'delegation', 'ran_by_call_id', 'concluded_dead_at', 'declared_not_done', 'declared_not_done_attempts', 'result', 'output_erased_at',
  'source_claim_kind', 'source_scope_kind', 'source_tool_name', 'source_key_hash', 'source_subject_id', 'error', 'started_at', 'renewed_at', 'settled_at', 'did_not_run',
  'declared_by', 'declared_at', 'declared_note', 'side_records_due', 'answers', 'overruled_answer', 'prior_failure', 'resolved_call_ids', 'resolved_by', 'override',
  'window_pointed', 'ran_by_run_id', 'ran_by_tool_call_id',
] as const;

/** The `steps` columns a fork copies as stored; `owner_id`, `created_at`, `ord` and `estimate_charged` are the copy's. */
export const COPIED_STEP_COLUMNS = ['owner_kind', 'step_key', 'kind', 'state', 'claim_started_at', 'req_hash', 'attempts', 'fallback_step_key', 'seq', 'payload', 'partial'] as const;

/**
 * The `run_details` columns a fork copies (§8 THE REQUEST'S FIELDS IN THE COPY, PL95b, PL98a, PL98b; `input_hash` with
 * `input`, as today's whole record). THE RUN'S LIMITS go with them, as stored (`limits_source` and `limits_version`
 * included): today the fork's `:input` is the source's whole record, and its `limits` with it (`time-travel.ts:375-376`),
 * so a fork runs under its source's limits.
 */
export const COPIED_REQUEST_COLUMNS = [
  'input', 'input_hash', 'input_hash_form', 'work_key', 'work_key_hash', 'work_scope', 'work_scope_kind', 'actor', 'starter', 'origin', 'input_at',
  ...LIMIT_COLUMNS.map(([column]) => column),
] as const;

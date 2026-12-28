// The tool-calls domain's rules, decided once for every store (sql.ts and mongo.ts apply them).
import { stableStringify } from '../../hash.js';
import type { CallEnding, CallRow, CallState, LoopChain, SeatState } from './types.js';
import { payloadOrAbsent, payloadTextOrNull } from '../values.js';

/** Today's `RUN_EVENT_VERSION` (`run-events.ts`): the event format's version, written in every `run_events` row (`v`). */
export const RUN_EVENT_VERSION = 1;

/** The states that ANSWER a call for good (a late success over one of them is a late report). */
export const ANSWERS: ReadonlySet<CallState> = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused']);

/**
 * WHETHER A CALL HAS RUN, for a person's answer (today's `hasRunProbe`, `run.ts:1035-1057`): an answer record, or a
 * `running` claim live by the store's clock (the holder renews within its own time limit). A stale claim, a failed
 * attempt, a question, a given-back or seat-only row: not run, so a differing answer still replaces the decision.
 * Read from the row under the lock the answer writes under (ruling 4 Dec 2026, "keeps today's change of mind").
 */
export const callHasRun = (row: Pick<CallRow, 'state' | 'holdId' | 'liveByAge'> | undefined): boolean =>
  row !== undefined && (ANSWERS.has(row.state) || (row.state === 'running' && row.holdId !== null && row.liveByAge));

/** The question kinds an approval never answers: the outcome question (time-limit included) and a delegation's proxy. */
export const NOT_APPROVAL_KINDS = ['outcome', 'nested'] as const;

/** The states whose fact writes the call's own lists (`resolved_call_ids`, `resolved_by`; §8 "end a tool call" (iii)). */
export const LISTED: ReadonlySet<CallState> = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused']);

/**
 * THE COUNT (ruling PF3; today `recordToolOutcome`, `limits.ts:1366`): a success that is not a delegation, or a failure
 * whose effect may have happened (a side-effect tool's), counts toward `maxToolCalls`.
 */
export function countable(ending: CallEnding, row: Pick<CallRow, 'delegation' | 'sideEffect'>): boolean {
  if (ending.state === 'succeeded') return !row.delegation;
  if (ending.state === 'failed') return ending.sideEffect ?? row.sideEffect;
  return false;
}

/**
 * The seat flip of an ending (§4.4 `request_totals`, rulings V2, V3, Z1, PF3): what `seat_state` becomes from what it
 * is, and the two counters it moves, each only when the flip matched one row.
 */
export function seatFlip(from: SeatState, counts: boolean): { to: SeatState; seats: number; succeeded: number } | undefined {
  if (counts) {
    if (from === 'held') return { to: 'counted', seats: -1, succeeded: 1 };
    if (from === 'none') return { to: 'counted', seats: 0, succeeded: 1 };
    return undefined; // counted already: one call, one count
  }
  if (from === 'held') return { to: 'none', seats: -1, succeeded: 0 };
  return undefined;
}

/** The attempt counter a take writes over the row it replaces (today's `attempts`, `journal.ts`). */
export function nextAttempt(row: Pick<CallRow, 'state' | 'attempt' | 'holdId' | 'claimEpoch'> | undefined): number {
  // No record, the seat's row (no claim yet), or a claim given back before its body (read as "no record").
  if (!row || isSeatOnly(row) || row.state === 'given_back') return 1;
  // A question asked before the call ever ran carries no counter; one asked over an attempt carries its counter.
  if (row.state === 'suspended') return (row.attempt ?? 0) + 1;
  return (row.attempt ?? 1) + 1;
}

/**
 * A person's "it did not run" for the attempt a row holds, as today's kept answer (`KeptAnswer`, `journal.ts`):
 * `declared_not_done` with its attempt (`declared_not_done_attempts`). Undefined: the row holds none.
 */
export function declaredEntry(row: Pick<CallRow, 'declaredNotDone' | 'declaredNotDoneAttempts'>): Record<string, unknown> | undefined {
  const d = row.declaredNotDone;
  if (d === null || d === undefined || typeof d !== 'object' || Array.isArray(d)) return undefined;
  return { answer: 'not-done', ...(d as Record<string, unknown>), attempts: row.declaredNotDoneAttempts ?? 1 };
}

/**
 * A PERSON'S ANSWER IS NEVER ERASED (Q2, T1, AC3; today `answersKeptOver`, `durable-tool.ts`): what a write that
 * REPLACES the row keeps of it. The row's own kept `answers`, then its "it did not run" (`declaredEntry`) unless the
 * write keeps that one as `overruled_answer` (a success written over the attempt it answered, `overrule`). The row's
 * `declared_not_done` is cleared: the new record is not the attempt it answered. `answers` NULL when none is kept.
 */
export function historyOver(row: Pick<CallRow, 'answers' | 'declaredNotDone' | 'declaredNotDoneAttempts'>, overrule: boolean): {
  answers: unknown[] | undefined; overruled: Record<string, unknown> | undefined;
} {
  const kept: unknown[] = Array.isArray(row.answers) ? [...row.answers] : [];
  const own = declaredEntry(row);
  if (own && !overrule && !kept.some((k) => stableStringify(k) === stableStringify(own))) kept.push(own);
  return { answers: kept.length ? kept : undefined, overruled: overrule ? own : undefined };
}

/** The row the seat inserted: `running` with no holder and no claim yet (it is no record, `ord` NULL). */
export const isSeatOnly = (row: Pick<CallRow, 'state' | 'holdId' | 'claimEpoch'>): boolean => row.state === 'running' && row.holdId === null && row.claimEpoch === 0;

/** A late report's `same_as_settled` (today `sameAsSettled`, `attempt.ts:486-498`): only over a `succeeded` call. */
export function sameAsSettled(row: Pick<CallRow, 'state' | 'result'> | undefined, output: unknown): boolean | null {
  if (row?.state !== 'succeeded') return null;
  return stableStringify(output) === stableStringify(row.result);
}

/**
 * An OPAQUE call payload (a result, an error, a question's prompt and answer, a task's spec, a late report's output,
 * a compensation's result) as the store writes it: the payload codec's text (PL132), absent as NULL.
 */
export const payloadJson = (v: unknown): string | null => payloadTextOrNull(v);
/** An opaque call payload read back: NULL is absent. */
export const payloadRead = (v: unknown): unknown => payloadOrAbsent(v);

/** A PLAIN JSON value the store decides on (ids, kinds, its own records), as written: `stableStringify`, absent as SQL NULL. */
export const jsonText = (v: unknown): string | null => (v === undefined ? null : stableStringify(v));

/**
 * The loop chain's next values (today `applyToolOutcomeToChain`, `limits.ts:740-775`): `succeeded` with the same tool
 * and digest repeats; with another it restarts at 1; `reflected` with the same marks it reflected; with another it
 * changes nothing; any other status clears it.
 */
export function nextChain(cur: LoopChain, toolName: string, argsHash: string, status: CallState): LoopChain {
  const same = cur.lastTool === toolName && cur.lastArgsHash === argsHash;
  if (status === 'succeeded') return same ? { ...cur, repeats: cur.repeats + 1 } : { lastTool: toolName, lastArgsHash: argsHash, repeats: 1, reflected: false };
  if (status === 'reflected') return same ? { ...cur, reflected: true } : cur;
  return { lastTool: null, lastArgsHash: null, repeats: 0, reflected: false };
}

/** Today's cap on a thread's taint provenance (`TAINT_PROVENANCE_MAX_HASHES`, `taint.ts`). */
export const TAINT_PROVENANCE_MAX_HASHES = 512;

/**
 * A thread's taint provenance after a merge (today `recordTaintProvenance`): the union, the stored hashes first, then
 * the new ones in order; an overflowed record, or one whose union passes the cap, keeps its first 512 hashes and is
 * marked overflowed (the expiry check then never treats the content as absent: the safe side).
 */
export function mergedProvenance(cur: { readonly hashes: readonly string[]; readonly overflow?: boolean } | undefined, incoming: readonly string[]): { hashes: string[]; overflow: boolean } {
  const merged = [...new Set([...(cur?.hashes ?? []), ...incoming])];
  return cur?.overflow || merged.length > TAINT_PROVENANCE_MAX_HASHES
    ? { hashes: merged.slice(0, TAINT_PROVENANCE_MAX_HASHES), overflow: true }
    : { hashes: merged, overflow: false };
}

/** Today's `CHAIN_CAS_ATTEMPTS` (`limits.ts:527`). */
export const CHAIN_CAS_ATTEMPTS = 3;

/** The batch of "delete the cross-run window" when none is given. */
export const CROSS_RUN_BATCH = 500;

/**
 * THE OUTCOME QUESTION'S DECISION, ONE RULE for its writer (`answerQuestion` on a question of kind `outcome`) and its
 * readers (THE ENDING PACKAGE's AN OUTCOME DECISION ALREADY RECORDED, A5c): `answer_decision` true is "it ran" (today
 * `declareInDoubtDone`, `pending-work.ts:476-492`), false is "it did not run" (`declareInDoubtNotDone`,
 * `pending-work.ts:514-538`). What the call is settled with is today's record of that answer: "it ran" makes the
 * call's result `{ declaredDone: true, by, note? }` with the resolution's `declared_by` and `declared_note`; "it did
 * not run" records `declared_not_done = { by, note? }`. `note` is the answer's own `note` member, when a string.
 */
export function outcomeDecision(decision: boolean, by: string, answer: unknown):
  | { readonly ran: true; readonly result: { declaredDone: true; by: string; note?: string }; readonly declaredBy: { by: string; note?: string } }
  | { readonly ran: false; readonly declared: { by: string; note?: string } } {
  const n = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as { note?: unknown }).note : undefined;
  const note = typeof n === 'string' ? { note: n } : {};
  return decision
    ? { ran: true, result: { declaredDone: true, by, ...note }, declaredBy: { by, ...note } }
    : { ran: false, declared: { by, ...note } };
}

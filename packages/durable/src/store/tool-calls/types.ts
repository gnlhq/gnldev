// The tool-calls domain's typed inputs and results (plan A4, first half "A4a": a CALL-MODE call, keyed by its own id,
// `tool_calls.dedupe = 'call'`, no window). Tables written here: `tool_calls`, `tool_call_late_reports`,
// `request_totals` (the seat and the slot version), `request_slots`, `run_events`, `run_taints`, `judge_slots`,
// `call_claims` (the cross-run window's deletion), the `threads` taint columns, and the run's `runs` row where a write
// touches it (`next_ord`, `suspended_count`, `succeeded_tool_calls`, `last_activity_at`, the loop chain).
//
// A WINDOWED call (`args` mode: THE WINDOW'S ROW, the mirror, the pointer and park rows, §8.1) is A4b's, not built
// here; the operations below take a call-mode call and write only its own row, so A4b adds its writes beside them.
//
// Every operation takes `via` (the store, a handle, or a view; the store itself when absent) and reads its
// organization from that object's BOUND PORT, as the owners and admission domains do.
import type { ExactTime } from '../time.js';
import type { Money } from '../values.js';
import type { Scoped } from '../owners/types.js';
import type { HeldSide, SideKey, SideOps, SideOutcome, SideRow, SuccessSide } from './side-types.js';
import type { WindowOps } from './window-types.js';

export type { Scoped } from '../owners/types.js';

/** `tool_calls.state` (§4.4). */
export type CallState = 'running' | 'succeeded' | 'failed' | 'denied' | 'skipped' | 'reflected' | 'refused' | 'suspended' | 'given_back' | 'canceled';

/** `tool_calls.seat_state` (§4.4): the call's seat under `maxToolCalls`. */
export type SeatState = 'none' | 'held' | 'counted';

/** `resolved_by` entries: today's `ResolvedBy` (`journal.ts`). */
export interface ResolvedBy { readonly runId: string; readonly toolCallId: string }

/** What a call-mode call's first write (the seat's insert, the claim's insert) writes on its `tool_calls` row. */
export interface CallFacts {
  /** The engine's id of the call (`tool_calls.call_id`, random). */
  readonly callId: string;
  /** The provider's id of the call (`tool_calls.tool_call_id`). */
  readonly toolCallId: string;
  readonly toolName: string;
  /** The request's root run (default: the run itself). */
  readonly requestRootId?: string;
  /** Today's record key of the call (`<runId>:tool:<toolCallId>`; `tool_calls.call_address`, no key uses it). */
  readonly callAddress: string;
  /** Today's record's `argsHash`: 16 lower-case hex characters (8 bytes). */
  readonly argsHash: string;
  /** The person the call acts for (the run's subject). */
  readonly subjectId?: string;
  /** The tool is a side-effect tool (its failed attempt counts toward `maxToolCalls`). */
  readonly sideEffect: boolean;
  /** A delegation (a sub-agent, a workflow, a network target): it takes no seat and no slot, and its success is not counted. */
  readonly delegation?: boolean;
  /** The call's idempotency key, as the claim decides it. */
  readonly idempotencyKey?: string;
}

/** The holder's fence of a call-mode call: its claim's epoch and hold (THE OWN-STAMP COMPARE, `claim_epoch`, `holder_hold_id`). */
export interface Holder {
  readonly callId: string;
  readonly claimEpoch: number;
  readonly holdId: string;
  /** The attempt counter the take wrote (a late report names it). */
  readonly attempt: number;
}

/** A call's row as the store holds it (`readCall`). */
export interface CallRow {
  readonly callId: string;
  readonly runId: string | null;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly requestRootId: string;
  readonly state: CallState;
  readonly dedupe: 'call' | 'args';
  /** Hex (16 characters), as today's record holds it. */
  readonly argsHash: string | null;
  readonly idempotencyKey: string | null;
  readonly claimEpoch: number;
  readonly attempt: number | null;
  readonly holdId: string | null;
  readonly processId: string | null;
  readonly claimTtlMs: number | null;
  readonly renewedAt: ExactTime | null;
  readonly startedAt: ExactTime;
  readonly settledAt: ExactTime | null;
  /** THE HOLDER IS ALIVE by the store's clock (no process liveness): a `running` row renewed within its own time limit. */
  readonly liveByAge: boolean;
  readonly seatState: SeatState;
  /** The passes that hold the `held` seat (`seat_holders`, their tokens); null: none registered (every back flip frees it). */
  readonly seatHolders: readonly string[] | null;
  readonly ord: number | null;
  readonly result: unknown;
  readonly error: unknown;
  readonly sideEffect: boolean;
  readonly delegation: boolean;
  readonly didNotRun: boolean | null;
  readonly resolvedCallIds: readonly string[] | null;
  readonly resolvedBy: readonly ResolvedBy[] | null;
  readonly eventSeq: number | null;
  /** The engine's "concluded dead" mark (`concluded_dead_at`): evidence only; it never fences the holder. */
  readonly concludedDead: boolean;
  /** When the engine concluded the holder dead (`concluded_dead_at`), as the store holds it; null: not concluded. */
  readonly concludedDeadAt: ExactTime | null;
  /** A person's "it did not run" for the attempt (`declared_not_done`): the holder is no longer its own. */
  readonly declaredNotDone: unknown;
  /** The attempt that answer was about (`declared_not_done_attempts`). */
  readonly declaredNotDoneAttempts: number | null;
  /** The answers given to earlier attempts of the call, kept as history (`answers`; today's record's `answers`, AC3). */
  readonly answers: readonly unknown[] | null;
  /** A success written over an attempt a person answered "it did not run" keeps that answer here (`overruled_answer`). */
  readonly overruledAnswer: unknown;
  /** The failure a later recorded step already received, under a success settled over it (`prior_failure`, W4). */
  readonly priorFailure: unknown;
  /** A success recorded outside the engine whose side records the run still plans and writes (`side_records_due`, W3). */
  readonly sideRecordsDue: boolean;
  /** The side records the attempt planned at its claim (`side_records`; today's record's `sideRecords`, `journal.ts:49, 95, 109, 114`). */
  readonly sideRecords: unknown;
  /** A person's yes to the call's question: its override mark (`override`, `{ at, reason?, kind, channel? }`); undefined: none. */
  readonly override: unknown;
}

/**
 * A run's `tool_calls` row WHOLE (cell K, `gnl pending`): the call's columns, and THE WINDOW REFERENCE (`source_*`,
 * the window key whose digest is the row's `args_hash`) with `window_pointed` (the row is the run's POINTER to THE ROW).
 */
export interface RunCallRow extends CallRow {
  readonly windowPointed: boolean;
  /** THE WINDOW REFERENCE; null on a call-mode row. */
  readonly source: { readonly scopeKind: 'request' | 'thread' | 'org'; readonly scopeId: string; readonly toolName: string; readonly digest: string } | null;
}

/** Why a holder write found nothing to do on the run: its row is gone, or a newer entry holds the run. */
export type RunRefusal = { readonly outcome: 'no-run' } | { readonly outcome: 'stale' };

/** "append a run event" (§8). */
/**
 * A run's FINAL event (its last `status`), written in the same transaction as the clear of the run's executor record
 * (steps.settleExecution `cleared`, endings.finishEnding): a follower that reads the record gone finds it in the log,
 * and a writer that dies between the two loses neither. A number already taken refuses the clear (FinalEventTakenError).
 */
export interface FinalEventInput { readonly seq: number; readonly event: AppendEventInput['event'] }

export interface AppendEventInput extends Scoped {
  readonly runId: string;
  readonly seq: number;
  /** The event as today's executor emits it: `kind`, `data`, `step`. */
  readonly event: { readonly kind: string; readonly data?: unknown; readonly step?: number };
}

/** "take a seat" (§8; gate 5). */
export interface TakeSeatInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: CallFacts;
  readonly maxToolCalls: number;
  /** The stand-alone helper's placeholder root: its `request_totals` row is inserted if absent. */
  readonly placeholderRoot?: boolean;
  /**
   * This pass's token (the hold id its claim will carry): registered on the seat (`seat_holders`) whether the take
   * flips it `none → held` (`taken`) or finds it `held` (`kept`), so a pass that ends before its claim gives back only
   * its own hold (`releasePass`) and the seat goes back when no pass holds it.
   */
  readonly passToken?: string;
}
export type SeatAnswer =
  | { readonly outcome: 'taken' | 'kept' | 'refused' | 'ended' | 'no-request' }
  | RunRefusal;

/** "take a concurrency slot" (§8; gate 6). */
export interface TakeSlotInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly callId: string;
  readonly requestRootId: string;
  readonly maxConcurrency: number;
  /** The holder's own claim time limit: the slot's `expires_at` is `STORE_NOW() + claimTtlMs`. */
  readonly claimTtlMs: number;
  readonly placeholderRoot?: boolean;
}
/** `full`: the cap is reached (nothing written; the caller waits and asks again, as today's loop). */
export type SlotAnswer = { readonly outcome: 'taken' | 'full' | 'no-request' } | RunRefusal;

/** What a take replaces: the row as the taker read it (`readCall`), by its state and claim epoch. */
export interface SeenRow { readonly state: CallState; readonly claimEpoch: number }

/** "take a claim" (§8; gate 7). */
export interface TakeClaimInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: CallFacts;
  readonly claimTtlMs: number;
  /** A fresh hold id (today `newHoldId()` in every running stamp). */
  readonly holdId: string;
  readonly processId?: string;
  /**
   * The side records this attempt plans (today's `PlannedSideRecords`, `durable-tool.ts:567`: `by`, `dupKey`, `xid`,
   * `sem`), kept on the row from the claim (`side_records`) as today's running stamp keeps them, so whoever settles the
   * call (`gnl pending`'s "it did not run" included) reads them from the row. Absent: none planned.
   */
  readonly sideRecords?: unknown;
  /** The row the caller decided to take over (a failed attempt, a stale claim, a given-back claim, an answered question). */
  readonly over?: SeenRow;
  /**
   * A PERSON'S STANDING "NO" FENCES THE TAKEOVER (today's change of mind, ruling 4 Dec 2026): over a `suspended` row whose
   * latest approval question is answered "no", or over a row a person answered "it did not run" with a "no" kept for the
   * call in `call_denials`, the take writes `denied` with this output instead of a claim (`refused`). Absent: not checked.
   */
  readonly refusal?: unknown;
}
export type ClaimAnswer =
  /** `prior`: the row the take replaced, every column as the take's own statement read it under its lock (W14's give-back puts it back). */
  | { readonly outcome: 'taken'; readonly holder: Holder; readonly ord: number; readonly prior?: CallRow }
  /** The row is not the one the caller read (another taker, an answer): nothing written; `row` is what stands. */
  | { readonly outcome: 'busy'; readonly row: CallRow }
  /** The run has a FINAL ENDING: no claim written; the call is `canceled`, its seat given back, its slot deleted. */
  | { readonly outcome: 'ended' }
  /** A person's "no" stood for the call (`refusal`): `denied` written with the given output, no claim. */
  | { readonly outcome: 'refused'; readonly ord: number }
  /** The run is CONDEMNED (`compensated_at`, or a task whose launcher's mark `task_condemned_at` stands): nothing written, the body never runs. */
  | { readonly outcome: 'condemned' }
  | RunRefusal;

/** The renewal of a call-mode claim (§4.4 gate 8; fenced by its own holder only, never by the run's entry). */
export interface RenewInput extends Scoped {
  readonly runId: string;
  readonly holder: Holder;
  /** Its slot's request root, when the call holds a slot. */
  readonly slotRequestRootId?: string;
  /** The side rows the call holds in flight (renewed with the claim; over a run that is gone, the kept `erased` claims, PG2). */
  readonly sides?: readonly SideKey[];
}
/** `outlived`: the run is gone and a kept `erased` side row of the holder was renewed (A RENEWAL THAT OUTLIVED ITS RUN). */
export type RenewAnswer = { readonly outcome: 'renewed' | 'lost' | 'no-run' | 'outlived' };

/** A call's ending fact (§8 "end a tool call"). */
export type CallEnding =
  | { readonly state: 'succeeded'; readonly result: unknown }
  /** `sideEffect`: today's failed record's flag (its effect may have happened); default the tool's (`tool_calls.side_effect`). */
  | { readonly state: 'failed'; readonly error: string; readonly didNotRun?: boolean; readonly sideEffect?: boolean }
  | { readonly state: 'denied' | 'reflected' | 'refused'; readonly result: unknown };

export interface EndCallInput extends Scoped {
  readonly runId: string;
  readonly holder: Holder;
  readonly ending: CallEnding;
  /** Default: the store's clock (a `running` row renewed within its time limit is live). */
  readonly isLive?: (row: CallRow) => boolean | Promise<boolean>;
  /**
   * The call's side rows (its plan): a success lands on each by THE ONE RULE, in this transaction, before the call's
   * `succeeded`; any other ending gives back the `dup` and `xid` rows the call holds (a `sem` row is removed after the
   * failure commits, by `removeSemProvisional`). Over a run that is gone: THE SETTLE OF A CLAIM THAT OUTLIVED ITS RUN (PG3).
   */
  readonly sides?: readonly SuccessSide[];
  /** A question the body itself asked: the side rows stay (today `keepMarkers`). */
  readonly keepSides?: boolean;
  /** THE HOLDER IS ALIVE of another call holding a side row; default the store's clock. */
  readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
}
export type EndAnswer =
  /** The fact landed over the holder's own claim. */
  | { readonly outcome: 'written'; readonly counted: boolean; readonly sides?: readonly SideOutcome[] }
  /** A lost success written over a row that was neither an answer nor live (the MISS). */
  | { readonly outcome: 'written-over'; readonly counted: boolean; readonly sides?: readonly SideOutcome[] }
  /** The attempt lost the call: kept as a late report (a countable outcome). */
  | { readonly outcome: 'late'; readonly reportId: string; readonly counted: boolean }
  /** The attempt lost the call and nothing was written. */
  | { readonly outcome: 'lost' }
  /** `outlived`: the kept `erased` side rows the ending settled (PG3). */
  | { readonly outcome: 'no-run'; readonly outlived?: number };

/** The holder's half of "end a tool call": the display counter and the settled call's event, once (NR3). */
export interface SettledEventInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly callId: string;
  readonly seq: number;
  readonly event: AppendEventInput['event'];
}
export type SettledEventAnswer = { readonly outcome: 'appended' | 'already' | 'lost' } | RunRefusal;

/**
 * A decision written with NO claim (§4.4 gates 3 and 4; today `decide` in `durableTool`): a guard's or a policy's
 * `denied`, the duplicate guard's `skip` (`skipped`: the same work was done already), the loop gate's `reflected`. The call's first write (its row inserted
 * with `ord`) or written over the row as read (`over`); its own lists; a held seat of a dead pass goes back with it.
 */
export interface DecideCallInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: CallFacts;
  readonly state: 'denied' | 'skipped' | 'reflected';
  /** Today's output of the gate, the row's `result`. */
  readonly result: unknown;
  readonly over?: SeenRow;
}
export type DecideCallAnswer =
  | { readonly outcome: 'decided'; readonly ord: number }
  | { readonly outcome: 'busy'; readonly row: CallRow }
  | { readonly outcome: 'ended' }
  | RunRefusal;

/**
 * The engine's "concluded dead" mark (today `concludeDead`, `durable-tool.ts`): `concluded_dead_at` on a `running` claim
 * whose holder the engine judged gone, over the claim as read (its epoch, its hold and its renewal stamp, exact), only
 * when not marked yet. A renewal that landed after the read moved the stamp: 'unchanged', the live holder's claim is
 * not marked. Evidence only: the holder's own renewal clears it.
 */
export interface ConcludeDeadInput extends Scoped { readonly callId: string; readonly seen: { readonly claimEpoch: number; readonly holdId: string; readonly renewedAt: ExactTime | null } }

/**
 * THE LADDER'S SETTLE (W4; today `settleWith` in `durableTool`): a call whose attempt's outcome is unknown (a dead claim,
 * a side-effect failure, a question over either) settled `succeeded` with no claim, by a late report or `recover()`'s
 * "done". Only over the row as judged (its state, claim epoch, attempt and the person's "it did not run" it carried)
 * and only when no live holder holds it. The
 * side rows first (THE ONE RULE), then the row: `attempt` the bodies that started (today `attemptsInDoubt`), the
 * person's "it did not run" kept as `overruled_answer`, the earlier answers kept, `prior_failure` when given; the count.
 */
export interface SettleCallInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  /**
   * The ladder's record: its state, claim epoch and attempt counter as judged, and the attempt a person's "it did not
   * run" named on it (`declared_not_done_attempts`; null: none). An answer that landed after the judgement is a
   * different record: the settle over it is `moved`, never an overrule it did not see (X4).
   */
  readonly judged: SeenRow & { readonly attempt: number | null; readonly declaredNotDoneAttempts: number | null };
  readonly result: unknown;
  /** The failure a later recorded step already received (W4: the model keeps it, the row records the success). */
  readonly priorFailure?: { readonly error: string };
  /** The plan of the call's side records kept on the row (`side_records`): the judged row's own, or one made now. */
  readonly sideRecords?: unknown;
  readonly sides?: readonly SuccessSide[];
  /** A person's "it ran": THE RESOLUTION COLUMNS `declared_by`, `declared_at` (the store's clock), `declared_note`. */
  readonly declaredBy?: { readonly by: string; readonly note?: string };
  /** THE HOLDER IS ALIVE (the engine's process liveness); default the store's clock. */
  readonly isLive?: (row: CallRow) => boolean | Promise<boolean>;
  readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
}
export type SettleCallAnswer =
  | { readonly outcome: 'settled'; readonly counted: boolean; readonly sides?: readonly SideOutcome[] }
  /** The row is not the one judged, or a live holder holds it: nothing written; `row` is what stands. */
  | { readonly outcome: 'moved'; readonly row: CallRow }
  /** No row (its run erased meanwhile): nothing written. */
  | { readonly outcome: 'gone' }
  | { readonly outcome: 'no-run' };

/**
 * A success recorded outside the engine over a record that planned no side records (`side_records_due`, W3): the run
 * writes them from its tool's plan (THE ONE RULE, named by the call that settled it) and clears the mark.
 */
export interface SettleCallDueInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  readonly sides?: readonly SuccessSide[];
  readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
}

/** A failed attempt that recover() says did not land (today `plainFailure`): `did_not_run` on the `failed` row as read. */
export interface MarkNotRunInput extends Scoped { readonly callId: string; readonly seen: { readonly claimEpoch: number } }

/**
 * A pass that ends after its seat (gate 5) and before its claim (gate 7) — its slot wait aborted, a throw between them
 * (today `releaseToolSeat`/`releaseConcurrencySlot` in `durableTool`'s `finally`): its token leaves `seat_holders`; the
 * seat goes back (`held → none`, `seats − 1`) and the call's slot row is deleted only when no pass holds the seat, and
 * never while a live claim holds the call. One transaction.
 */
export interface ReleasePassInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  readonly passToken: string;
}
/** `freed`: the seat (and slot) went back; `kept`: another pass still holds it; `none`: this pass holds nothing here. */
export type ReleasePassAnswer = 'freed' | 'kept' | 'none' | 'no-run';

/** What a give-back puts back: the row the take replaced, as read (`readCall`), or none. */
export interface GiveBackInput extends Scoped {
  readonly runId: string;
  readonly holder: Holder;
  /** The row the claim replaced; absent (or a given-back row): there was none. */
  readonly prior?: CallRow;
  /** The side rows the call holds: given back with the claim (THE GIVE-BACK'S NEW VALUE; a `sem` row removed). */
  readonly sides?: readonly HeldSide[];
}
export type GiveBackAnswer = { readonly outcome: 'given-back' | 'canceled' | 'lost' | 'no-run' };

/** "record a taint" (§8; today `markRunTainted`). */
export interface RecordTaintInput extends Scoped {
  readonly runId: string;
  readonly source: 'tool' | 'processor' | 'inherited';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reason?: string;
  /** Given only under `limits.taintScope: 'thread'`: the thread's taint mark, and the run's `direct` slot. */
  readonly threadId?: string;
}
export interface TaintAnswer {
  readonly run: 'written' | 'kept' | 'no-run' | 'failed';
  readonly thread?: 'written' | 'kept';
  readonly direct?: 'written' | 'kept';
}

/** A run's taint as recorded (`run_taints`). */
export interface RunTaintRow {
  readonly at: ExactTime;
  readonly source: 'tool' | 'processor' | 'inherited';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reason?: string;
}

/**
 * A thread's taint as recorded on its `threads` row (§3: `taint_*`, `taint_prov`, `taint_prov_overflow`): THE THREAD'S
 * TAINT MARK ("record a taint" writes it, first wins) and the content provenance (today `thread:<t>:taintProv`).
 */
export interface ThreadTaintRow {
  /** The mark: the EARLIEST source across the thread's runs; absent when no run marked it. */
  readonly mark?: RunTaintRow;
  /** The content hashes of the messages a directly tainted run appended; absent when none was merged. */
  readonly provenance?: TaintProvenanceRow;
}
/** `taint_prov` (the hashes, first merged first) and `taint_prov_overflow` (the cap was hit: never provably absent). */
export interface TaintProvenanceRow {
  readonly hashes: readonly string[];
  readonly overflow?: true;
}

/** Merge content hashes into a thread's taint provenance (today `recordTaintProvenance`). */
export interface MergeTaintProvenanceInput extends Scoped {
  readonly threadId: string;
  readonly hashes: readonly string[];
}

/** "claim a judge slot" (§8). */
export interface JudgeSlotInput extends Scoped { readonly runId: string; readonly slotNo: number; readonly toolCallId: string }

/** "the loop chain at a tool outcome" (§8; today `recordToolOutcome`'s chain). */
export interface LoopChainInput extends Scoped {
  readonly runId: string;
  readonly toolName: string;
  /** 16 lower-case hex characters. */
  readonly argsHash: string;
  readonly status: CallState;
}
export interface LoopChain {
  readonly lastTool: string | null;
  readonly lastArgsHash: string | null;
  readonly repeats: number;
  readonly reflected: boolean;
}

/**
 * A run's own counters (§4.1 `runs` counters; today `<runId>:proc:__gnl_limits_counters`): for display and the run's
 * own reads. A limit never reads them: every limit of a request reads its `request_totals` row (below).
 */
export interface RunCounters {
  readonly modelSteps: number;
  readonly toolCalls: number;
  readonly succeededToolCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The run's TOKENS (PL105b): the number every token limit reads; need not equal input + output. */
  readonly totalTokens: number;
  readonly costUsd: Money;
}

/**
 * A request's totals (§4.4 `request_totals`; today `<reqRoot>:proc:__gnl_limits_request`): what every run of the
 * request, the root included, has added in the transaction that moved its own counters. ONE row, so no walk over
 * the request's runs (today's `sumSubRuns`) exists or is needed.
 */
export interface RequestTotals {
  readonly requestRootId: string;
  readonly totalTokens: number;
  readonly costUsd: Money;
  /** Calls counted under `maxToolCalls` (a success that is not a delegation, a failure whose effect may have happened). */
  readonly succeededToolCalls: number;
  /** Seats held now under `maxToolCalls` (§4.4 `seat_state = 'held'`). */
  readonly seats: number;
}

/**
 * "read a run's counters" (the limits' read): the run's own counters and its request's totals. The request is the
 * run row's `request_root_id`; with no run row (the stand-alone helper's placeholder root has none) the given
 * `requestRootId`. Each part absent when its row is absent.
 */
export interface CountersRead {
  readonly run?: RunCounters;
  readonly request?: RequestTotals;
}

/** A late report as stored. */
export interface LateReport {
  readonly reportId: string;
  readonly attempt: number | null;
  readonly outcome: 'succeeded' | 'failed';
  readonly result: unknown;
  readonly sameAsSettled: boolean | null;
  readonly reportedAt: ExactTime;
}

/**
 * `questions.kind` (§4.3). `nested`: a delegation's PROXY question (its body returned the child run's suspension,
 * `{ __gnl_suspend: { kind: 'nested', … } }`): the parent's call is `suspended` on it, but the question is the child's
 * (its run holds and lists it), so a `nested` row is NEVER listed and no "no" given before it applies (ruling Y10).
 */
export type QuestionKind = 'guard' | 'confirm' | 'approve' | 'duplicate' | 'semantic' | 'taint' | 'outcome' | 'nested';

/**
 * "ask a person" (§8) for a CALL-MODE call. `pass` says where the question is asked: `before-claim` (gates 2 and 3,
 * a decision before the claim; it may be the call's first write), `gate8` (after the claim: the pass's last
 * transaction, its seat and slot given back, the claim left as gate 7 wrote it), `time-limit` (the outcome question
 * of a body still running: its seat and slot kept, its claim untouched).
 */
export interface AskInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly call: CallFacts;
  readonly pass: 'before-claim' | 'gate8' | 'time-limit';
  /** The claim's holder, for `gate8` and `time-limit`. */
  readonly holder?: Holder;
  /** `before-claim` over a row that stands (a failed attempt, a stale claim): the row as read. */
  readonly over?: SeenRow;
  readonly kind: QuestionKind;
  readonly needs: 'confirm' | 'approve';
  readonly questionId: string;
  /** What is shown to the person (JSON). */
  readonly prompt: unknown;
  /** Today's suspend sentinel of the gate, `{ __gnl_suspend: { toolCallId, toolName, args, reason, kind, needs, … } }`: the row's `result`. */
  readonly sentinel: unknown;
  /** The gate's reason when a "no" given before the question is found (`call_denials`): "Confirmation denied.", the policy's, … */
  readonly denialReason: string;
  /** `gate8`: the side rows the call holds, given back in the same transaction (KNOWN NOT RUN, ruling Y4). */
  readonly sides?: readonly HeldSide[];
}
export type AskAnswer =
  | { readonly outcome: 'asked'; readonly questionNo: number; readonly ord: number }
  /** A "no" stood for the call: `denied` with today's output, nobody asked. */
  | { readonly outcome: 'denied'; readonly ord: number }
  | { readonly outcome: 'busy'; readonly row: CallRow }
  | { readonly outcome: 'lost' }
  | { readonly outcome: 'ended' }
  | RunRefusal;

/** "answer" (§8) of a call-mode call's question, or a "no" before any question (`call_denials`). */
export interface AnswerInput extends Scoped {
  readonly runId: string;
  /** The call the question is about: its own address (`<run>:tool:<toolCallId>`) and provider id. */
  readonly call: Pick<CallFacts, 'callAddress' | 'toolCallId'>;
  /** The question's id the answer names (`questionIdOf`: the call's id, or a re-ask's `~q<n>` id). Absent: the call's latest question of the kind. */
  readonly questionId?: string;
  /** What a yes covers (`approval-authority.ts` grant): `approve` an authorised person's, `confirm` the requester's consent. */
  readonly grants?: 'confirm' | 'approve';
  /**
   * Which question the answer is to: `approval` (default) an approval question only, never an outcome question; `outcome`
   * THE OUTCOME QUESTION only (its decision, below), with no "no" kept for it when none waits.
   */
  readonly about?: 'approval' | 'outcome';
  /**
   * The person's "yes" or "no". On a question of kind `outcome` it is THE OUTCOME QUESTION'S DECISION (rules.ts
   * `outcomeDecision`, the one rule its readers apply): true "it ran" (today `declareInDoubtDone`), false "it did not run"
   * (`declareInDoubtNotDone`); its `note`, when given, is the `answer`'s `note` member.
   */
  readonly decision: boolean;
  /** Who answered (`answered_by` / `denied_by`) and under which authority (`answered_as` / `denied_as`). */
  readonly answeredBy?: string;
  readonly answeredAs: string;
  /** What is kept of the answer for display (`answer`: the actor and the display parts). */
  readonly answer?: unknown;
  readonly actor?: string;
  /** Today's `requestHash`, when the caller passed one (hex). */
  readonly requestHash?: string;
  /** The call is a delegation (a sub-agent, a workflow, a network target): a "no" to its own id is dropped (ruling Y10). */
  readonly delegation?: boolean;
}
/**
 * `answered`/`changed`/`unchanged`: an approval question that still waits (its call `suspended`). With no such question
 * (closed by the call moving on, or never asked) a "no" is kept in `call_denials` while the call has NOT RUN (no live
 * claim, no answer record: today's `hasRun`), `denial-kept`/`denial-exists`; once it has run, `final` (ignored, today's
 * warning); a "yes" is `dropped` (today it names no open question). An outcome question is never answered here.
 */
export type AnswerAnswer = { readonly outcome: 'answered' | 'changed' | 'unchanged' | 'final' | 'run-ended' | 'denial-kept' | 'denial-exists' | 'dropped' | 'no-run' };

/** A recorded answer of a run, as the merge of a resume reads it: an approval question's latest answer, or a kept "no". */
export interface RunAnswer {
  /** The question id answered (`question_id`), or, for a kept "no", the id its address names (`call_address` after `<run>:tool:`). */
  readonly id: string;
  readonly decision: boolean;
  readonly grants: 'confirm' | 'approve' | null;
  /** Hex, the request fingerprint the answer was recorded with; null when none. */
  readonly requestHash: string | null;
  /** The run's ownership stamp the answer was given under (`answer.actor` / `call_denials.actor`); null: none named. */
  readonly actor: string | null;
  /** WHO answered (`answered_by` / `denied_by`): the verified identity the door named; null: none named, or erased with the person. */
  readonly answeredBy: string | null;
  /** Under which authority (`answered_as` / `denied_as`): `'staff'` or `'requester'`; null: a row that names none. */
  readonly answeredAs: string | null;
  readonly from: 'question' | 'denial';
}

/** "resume a suspended call" with a "no" (gate 3): `denied` with today's refusal reason, `WHERE state = 'suspended'`. */
export interface RefuseInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  /** A "no" to a question of kind `duplicate`: the request's `declined` mark (its root, the tool, the call's digest), in the same transaction. */
  readonly declined?: { readonly requestRootId: string; readonly toolName: string; readonly digest: string };
  /** Today's output, `{ __denied: true, reason: "A human REFUSED this call — it did NOT run. …" }`. */
  readonly result: unknown;
}

/** A call's question as stored. */
export interface QuestionRow {
  readonly questionNo: number;
  readonly questionId: string;
  readonly kind: QuestionKind;
  readonly status: 'pending' | 'answered' | 'closed' | 'void';
  readonly needs: 'confirm' | 'approve';
  readonly listed: boolean;
  readonly decision: boolean | null;
  readonly prompt: unknown;
  /** What the yes covers (`answer_grants`); null: no answer, or a no. */
  readonly grants: 'confirm' | 'approve' | null;
  /** Hex (`answer_request_hash`); null when none. */
  readonly requestHash: string | null;
  /** The display part of the answer (`answer`). */
  readonly answer: unknown;
  /** WHO answered (`answered_by`); null: no answer, none named, or erased with the person. */
  readonly answeredBy: string | null;
  /** Under which authority (`answered_as`); null: no answer, or none named. */
  readonly answeredAs: string | null;
}

/** "record a background call's task spec" (§8; today `journalClaim(<parent>:task-spec:<toolCallId>, spec)`). */
export interface TaskSpecInput extends Scoped {
  /** The launcher's (the parent's) run. */
  readonly runId: string;
  /** The launcher call's `call_id`. */
  readonly callId: string;
  /** The task's composed id, `task:<parent>:<toolCallId>` (`deferredTaskRunId`). */
  readonly taskRunId: string;
  /** Today's spec, `{ gnlTask: 1, tool, parentRunId, toolCallId, requestRunId, input }`. */
  readonly spec: unknown;
}

/** "condemn a background call's task" (§8, inside "unwind a run"). */
export interface CondemnInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
}

/** The judge's stamp of a verdict (today `judgeModelId`, `judgePromptVersion`, `rulesetVersion`). */
export interface JudgeStamp { readonly judgeModel: string; readonly promptVersion: string; readonly rulesetVersion: string }

/** A gray pair on a thread: the two keyed argument digests (hex), in either order (the question is symmetric). */
export interface JudgePair extends Scoped {
  readonly threadId: string;
  readonly toolName: string;
  readonly digests: readonly [string, string];
}
export type JudgeRead = { readonly state: 'fresh'; readonly verdict: string } | { readonly state: 'stale'; readonly seen: JudgeStamp & { readonly verdict: string } } | { readonly state: 'none' };

/** The verdict of "the semantic judge's verdict": first wins; a stale one replaced on the row as read. */
export interface JudgeVerdictInput extends JudgePair {
  readonly verdict: string;
  readonly stamp: JudgeStamp;
  /** The call's `call_id`. */
  readonly byCallRef: string;
  /** The stale row as read (`readJudgeVerdict`), when it is to be replaced. */
  readonly over?: JudgeStamp & { readonly verdict: string };
}

/** The compensation group of a call's row (§4.4 `comp_*`), as the unwind reads it. */
export interface CompensationRow {
  readonly state: 'running' | 'compensated' | 'comp-failed' | null;
  /** A `running` claim younger than today's `COMP_CLAIM_TTL_MS` (30 s), by the store's clock. */
  readonly fresh: boolean;
  readonly claimEpoch: number | null;
  readonly attempts: number | null;
  readonly providerKey: string | null;
  readonly idempotencyKey: string | null;
}
export type CompClaimAnswer =
  | { readonly outcome: 'claimed'; readonly claimEpoch: number; readonly providerKey: string; readonly nextAttempts: number }
  | { readonly outcome: 'busy' | 'already-compensated' | 'no-call' };

/** The tool-calls domain (`store.toolCalls`). */
export interface ToolCallsOps extends SideOps, WindowOps {
  /** "append a run event": one first-wins insert of `(org_id, run_id, seq)`; `lost`: another executor holds the run. */
  appendRunEvent(i: AppendEventInput): Promise<'appended' | 'lost'>;
  /** "take a seat" under `maxToolCalls`. */
  takeSeat(i: TakeSeatInput): Promise<SeatAnswer>;
  /** "take a concurrency slot" under `maxConcurrency`. */
  takeSlot(i: TakeSlotInput): Promise<SlotAnswer>;
  /** "take a claim" of a call-mode call. */
  takeClaim(i: TakeClaimInput): Promise<ClaimAnswer>;
  /** The holder's renewal of its claim (and its slot). */
  renewClaim(i: RenewInput): Promise<RenewAnswer>;
  /** "end a tool call": the fact (and its MISS), the seat, the slot. */
  endCall(i: EndCallInput): Promise<EndAnswer>;
  /** The holder's half of "end a tool call". */
  recordSettledEvent(i: SettledEventInput): Promise<SettledEventAnswer>;
  /** A give-back of a claim whose body never started, or a body that did nothing (`refused()` → release). */
  giveBack(i: GiveBackInput): Promise<GiveBackAnswer>;
  /** A decision with no claim: `denied` / `reflected` (gates 3 and 4). */
  decideCall(i: DecideCallInput): Promise<DecideCallAnswer>;
  /** The engine's "concluded dead" mark on a running claim, over the claim as read. */
  concludeDead(i: ConcludeDeadInput): Promise<'marked' | 'unchanged'>;
  /** `did_not_run` on a failed row as read (recover() said the attempt did not land). */
  markNotRun(i: MarkNotRunInput): Promise<'marked' | 'unchanged'>;
  /** The ladder's settle of a call in doubt as `succeeded`, with no claim (W4). */
  settleCall(i: SettleCallInput): Promise<SettleCallAnswer>;
  /** The side records a success recorded outside the engine still owes, written; its `side_records_due` cleared (W3). */
  settleCallDue(i: SettleCallDueInput): Promise<'written' | 'moved' | 'no-run'>;
  /** A pass ending before its claim gives back its own hold of the seat (and the slot when none is left). */
  releasePass(i: ReleasePassInput): Promise<ReleasePassAnswer>;
  /** A call's row by its id. */
  readCall(i: Scoped & { readonly callId: string }): Promise<CallRow | undefined>;
  /** Every `tool_calls` row of a run, whole, in `tool_call_id` byte order (cell K: `gnl pending`'s listing). */
  listRunCalls(i: Scoped & { readonly runId: string }): Promise<RunCallRow[]>;
  /** A call's row by its run and provider id. */
  readCallOf(i: Scoped & { readonly runId: string; readonly toolCallId: string }): Promise<CallRow | undefined>;
  /** A call's late reports, oldest first. */
  readLateReports(i: Scoped & { readonly callId: string }): Promise<LateReport[]>;
  /** "record a taint", with THE THREAD'S TAINT MARK; never throws (today's retry-then-loud-error). */
  recordTaint(i: RecordTaintInput): Promise<TaintAnswer>;
  /** A run's taint slot. */
  readTaint(i: Scoped & { readonly runId: string; readonly slot?: 'first' | 'direct' }): Promise<RunTaintRow | undefined>;
  /** A thread's taint mark and content provenance; undefined when the thread has no row (a person's port reads none). */
  readThreadTaint(i: Scoped & { readonly threadId: string }): Promise<ThreadTaintRow | undefined>;
  /**
   * Merge content hashes into a live thread's taint provenance: the union (first merged first), up to 512 hashes, past
   * which the record is marked overflowed (never shrunk). The thread's row locked; retried, then said LOUDLY and never
   * thrown (today's `recordTaintProvenance`). `no-thread`: no live row, nothing written.
   */
  mergeTaintProvenance(i: MergeTaintProvenanceInput): Promise<'merged' | 'no-thread' | 'failed'>;
  /** The loop chain as it stands on the run's row, read with no write (the tool gate's read); undefined: no run. */
  readLoopChain(i: Scoped & { readonly runId: string }): Promise<LoopChain | undefined>;
  /**
   * The run's `attempt_epoch` as it stands, a plain read (undefined: no run; a person's port reads none). The call-mode
   * takes (seat, slot, claim, decision, question) are fenced by it; an engine pass that holds no entry epoch of its
   * own (the run's entries do not hand it down before B5) reads it here first, as today's claims had no entry fence.
   */
  readRunEpoch(i: Scoped & { readonly runId: string }): Promise<number | undefined>;
  /**
   * A run's own counters and its request's totals, a plain read with no write (the limits' read: `maxTokens`,
   * `maxCostUsd`, `maxToolCalls`). `requestRootId` is read only when the run has no row (a placeholder root).
   * A person's port reads nothing (`{}`).
   */
  readCounters(i: Scoped & { readonly runId: string; readonly requestRootId?: string }): Promise<CountersRead>;
  /** "claim a judge slot": first wins on `(org_id, run_id, slot_no)`, conditional on the run's row. */
  claimJudgeSlot(i: JudgeSlotInput): Promise<'claimed' | 'taken' | 'no-run'>;
  /** "the loop chain at a tool outcome": a compare-and-set on the run's row, up to 3 attempts, then today's last resort. */
  recordLoopChain(i: LoopChainInput): Promise<LoopChain | undefined>;
  /** "ask a person" of a call-mode call. */
  askPerson(i: AskInput): Promise<AskAnswer>;
  /** "answer" of a call-mode call's question; a "no" before any question is kept in `call_denials`. */
  answerQuestion(i: AnswerInput): Promise<AnswerAnswer>;
  /** "resume a suspended call" with a "no": `denied`, its question closed, `suspended_count - 1`. */
  refuseSuspended(i: RefuseInput): Promise<'denied' | 'settled' | 'no-run'>;
  /** A run's recorded answers (approval questions' latest answers and kept "no"s), the merge of a resume reads them. */
  readAnswers(i: Scoped & { readonly runId: string }): Promise<RunAnswer[]>;
  /** A call's questions, oldest first. */
  readQuestions(i: Scoped & { readonly runId: string; readonly callAddress: string }): Promise<QuestionRow[]>;
  /** "record a background call's task spec": first wins on the launcher's row; a gone parent refuses the start. */
  recordTaskSpec(i: TaskSpecInput): Promise<'recorded' | 'kept'>;
  /** The spec the task runs (the STORED one), its id, and whether it is condemned. */
  readTaskSpec(i: Scoped & { readonly callId: string }): Promise<{ readonly spec: unknown; readonly taskRunId: string; readonly condemned: boolean } | undefined>;
  /** "condemn a background call's task": the launcher's mark, then the task's `compensated_at` when it is born. */
  condemnTask(i: CondemnInput): Promise<{ readonly mark: 'written' | 'kept' | 'no-call'; readonly task: 'written' | 'kept' | 'not-born' }>;
  /** `runCompensated(<id>)`: the run's `compensated_at`, else (a task condemned and never born) its launcher's mark. */
  runCompensated(i: Scoped & { readonly runId: string }): Promise<boolean>;
  /** "the semantic judge's verdict", its read: a row whose stamp matches the configuration, a stale one, or none. */
  readJudgeVerdict(i: JudgePair & { readonly stamp: JudgeStamp }): Promise<JudgeRead>;
  /** "the semantic judge's verdict", its write: the verdict that stands after it (the winner's when this one lost). */
  recordJudgeVerdict(i: JudgeVerdictInput): Promise<string>;
  /** "unwind a run" (2) CONDEMN FIRST: `runs.compensated_at` first wins. */
  condemnRun(i: Scoped & { readonly runId: string }): Promise<'written' | 'kept' | 'no-run'>;
  /** "unwind a run" (3): the plain read of the call's `comp_*` group. */
  readCompensation(i: Scoped & { readonly callId: string }): Promise<CompensationRow | undefined>;
  /** "unwind a run" (3): THE CLAIM (first wins) or THE RE-CLAIM (conditional on what it read); `busy` for a second operator. */
  claimCompensation(i: Scoped & { readonly runId: string; readonly callId: string; readonly processId: string; readonly providerKey: string }): Promise<CompClaimAnswer>;
  /** "unwind a run" (3): a SUCCESS (unconditional) or a FAILURE (`WHERE comp_state = 'running' AND comp_claim_epoch = :mine`). */
  settleCompensation(i: Scoped & { readonly runId: string; readonly callId: string; readonly claimEpoch: number; readonly outcome: { readonly result: unknown } | { readonly error: string; readonly attempts: number } }): Promise<'written' | 'lost'>;
  /** "delete the cross-run window": every `call_claims` row with `scope_kind = 'org'` of the bound organization, in batches. */
  deleteCrossRunWindow(i: Scoped & { readonly batchSize?: number }): Promise<{ readonly deleted: number; readonly batches: number }>;
}

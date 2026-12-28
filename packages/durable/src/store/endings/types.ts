// The endings domain's typed inputs and results (plan A5, second slice "A5b"): "complete" with its message half (§8,
// §3b P2), THE ENDING PACKAGE at its final level (package-sql.ts; level 1 is "fail", steps domain), and THE
// EXECUTOR'S RECORD after an ending: the holder's delivery of the completion notice and its clear, the give-back, the
// owed endings' pick and the maintenance pass's takeover of an `ending` row (§8 "deliver a run's completion notice",
// "park and wake the executor's record" (g)).
import type { Scoped } from '../owners/types.js';
import type { ByCall } from '../admission/types.js';
import type { FinalEventInput } from '../tool-calls/types.js';
import type { ExactTime } from '../time.js';
import type { TurnHalf } from '../messages/types.js';
import type { ScopeKind, SideKey, SideRow, SuccessSide } from '../tool-calls/side-types.js';
import type { FinalEndingReport } from './package-sql.js';

export type { Scoped } from '../owners/types.js';
export type { FinalEndingReport } from './package-sql.js';

/** "complete" (§8): HOLDER STATE, `attempt_epoch = :mine`, refused whole when stale. */
export interface CompleteRunInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly attemptStart?: ExactTime;
  /** The caller's lock token, when its preset took the lock (THE ENDING PACKAGE deletes its row). */
  readonly lockToken?: string;
  /** The call whose answer ends a workflow run: taken off the row when it is the one there. A whole answer ends the run whoever holds it. */
  readonly by?: ByCall;
  /** The completion's message half (§3b P2): the run's thread, the user half when the write-ahead did not store it, the produced half. */
  readonly thread?: { readonly threadId: string; readonly user?: TurnHalf; readonly produced: TurnHalf; readonly taintHashes?: readonly string[] };
  /** The side rows (`call_claims`) of the run's calls by `tool_calls.call_id`, for THE CLAIM RULE (A4's not-run helpers). */
  readonly sides?: Readonly<Record<string, readonly SideKey[]>>;
  /**
   * The text the run RETURNED (I:27, `run_details.output`), written in this transaction when the completion is written
   * (not when it yields): `processed` (an output processor changed it) writes it; otherwise it replaces only an output
   * already there (a run re-driven without its processor returns the model's text again), and a run that never had one
   * writes nothing. A run with no `run_details` row has nowhere to keep it.
   */
  readonly output?: { readonly text: string; readonly processed: boolean };
}
export type CompleteRunAnswer =
  | {
    readonly outcome: 'completed';
    /** The executor holds the run: its end hook and notice are owed (`exec_status = 'ending'`). */
    readonly owed: boolean;
    readonly ending: FinalEndingReport;
    readonly messages?: { readonly user?: { stored: boolean; seqFrom: number; seqTo: number }; readonly produced: { stored: boolean; seqFrom: number; seqTo: number } };
  }
  /** R5 kept the standing outcome (an equal-time start, a newer outcome): the message half is stored, nothing else. */
  | { readonly outcome: 'yielded' }
  /** Refused whole: another attempt, a run canceled (a FINAL ENDING), a thread being deleted (C3), no run. */
  | { readonly outcome: 'stale' | 'ended' | 'thread-not-live' | 'no-run' };

/** The executor's record as the holder and the pass read it. */
export interface CompletionRow {
  readonly execStatus: 'running' | 'parked' | 'ending' | 'released' | null;
  readonly holderProcessId: string | null;
  readonly holderHoldId: string | null;
  readonly attemptEpoch: number;
  readonly outcome: string | null;
  /** The run carries a cancel (`canceled_at` is set). */
  readonly canceled: boolean;
  readonly owedAtMs: number | null;
  readonly deliveredAtMs: number | null;
  /**
   * When the ending the row holds was written (`ended_at`, exact); null while the run runs. It names ONE ending: a takeover
   * or a give-back of that ending leaves it (they move `attempt_epoch`), and an attempt that runs the run again clears it.
   */
  readonly endedAt: ExactTime | null;
  /** The record's other columns, as the executor reads its own run (§8 "park and wake the executor's record"). */
  readonly eventsFromSeq: number | null;
  readonly parkedReason: string | null;
  readonly awaitsCallId: string | null;
  readonly awaitsPerson: boolean;
  readonly awaitsWoken: boolean;
  readonly awaitsAsks: number | null;
  readonly awaitsNextAtMs: number | null;
  /** `exec_last_holder`: the holder a park or a release cleared. */
  readonly lastHolder: string | null;
  /** What continues the run elsewhere (today's record `meta`): the agent's name (`entity_name`) and how it was started. */
  readonly entityName: string | null;
  readonly startedBy: string | null;
}

/** Step (3) of "deliver a run's completion notice": (3a) the mark when delivered here, (3b) THE CLEAR, by the holder's hold. */
export interface FinishEndingInput extends Scoped {
  readonly runId: string; readonly holdId: string; readonly delivered: boolean;
  /**
   * The ending that was delivered (`CompletionRow.endedAt`, read before its delivery): the mark is written only while the
   * row still holds it. Absent: only while the run has not been started again.
   */
  readonly endedAt?: ExactTime;
  /** The run's final event, appended in the clear's transaction (FinalEventInput). */
  readonly finalEvent?: FinalEventInput;
}
export type FinishEndingAnswer = 'cleared' | 'not-holder' | 'no-run';

/**
 * Step (4): THE GIVE-BACK of an ending (the end hook threw, the notice was not delivered, or the clear could not be
 * written). `delivered`: the notice went out here; its mark is written with the give-back, so the next close does not
 * deliver it again.
 */
export interface GiveBackEndingInput extends Scoped { readonly runId: string; readonly holdId: string; readonly delivered?: boolean }

/**
 * THE PARK OF AN ENDING whose end hook was refused for good (a background task's wake on a thread being deleted): the
 * record goes from `ending` straight to `parked` with `reason`, by the holder's own hold, in one conditional write (a
 * holder that lost the row changes nothing). Nothing is owed any more; the run waits for a person (`gnl pending`).
 */
export interface ParkEndingInput extends Scoped { readonly runId: string; readonly holdId: string; readonly reason: string }

/** An owed ending, as the pass reads it by `(org_id, completion_owed_at)`. */
export interface OwedEnding { readonly orgId: string; readonly runId: string; readonly attemptEpoch: number; readonly holderProcessId: string | null; readonly owedAtMs: number }

/**
 * THE PASS THAT TAKES AN ENDING OVER: a row in `ending` whose holder is not alive (the caller's liveness judged it). An
 * ending whose run runs again is none. The admission of that attempt settles it (executing.ts); a process of an earlier
 * release leaves such a row, and here:
 *   - its holder is gone: `reopened`, an execution whose holder is gone, which a takeover continues. The row cannot tell a
 *     retry by that execution itself, which died with it, from another caller's: continued rather than lost;
 *   - it was given back by an execution that was over: `cleared`. The run is another caller's, who goes on with it.
 */
export interface TakeOverEndingInput extends Scoped {
  readonly runId: string;
  readonly seenEpoch: number;
  readonly from: { readonly deadProcessId: string } | { readonly noHolder: true };
  readonly holder: { readonly processId: string; readonly holdId: string };
}
export type TakeOverEndingAnswer =
  /** `ended`, `endedAt`: how and when the run ended, as its row says in the same transaction (`CompletionRow.endedAt`). */
  | { readonly outcome: 'taken'; readonly attemptEpoch: number; readonly ended: 'completed' | 'failed' | 'canceled'; readonly endedAt: ExactTime | null }
  | { readonly outcome: 'reopened' | 'cleared' | 'skipped' | 'lost' };

/** The endings domain (`store.endings`). */
export interface EndingsOps {
  completeRun(i: CompleteRunInput): Promise<CompleteRunAnswer>;
  readCompletion(i: Scoped & { readonly runId: string }): Promise<CompletionRow | undefined>;
  finishEnding(i: FinishEndingInput): Promise<FinishEndingAnswer>;
  giveBackEnding(i: GiveBackEndingInput): Promise<'given-back' | 'not-holder' | 'no-run'>;
  parkEnding(i: ParkEndingInput): Promise<'parked' | 'not-holder' | 'no-run'>;
  /** The owed endings of the port's organization and of `orgs` (the host's), oldest owed first (`gnl_runs_completion_owed`). */
  pickOwedEndings(i: Scoped & { readonly orgs?: readonly string[]; readonly limit?: number }): Promise<OwedEnding[]>;
  takeOverEnding(i: TakeOverEndingInput): Promise<TakeOverEndingAnswer>;
  /** "answer an outcome question of an ended run" (a call-mode call's own rows; a windowed call is refused, T-END). */
  answerEndedOutcome(i: EndedCallInput): Promise<EndedCallAnswer>;
  /** "recover a call of an ended run": the verdict of the tool's `recover()` (or the operator's) written as the answer above. */
  recoverEndedCall(i: EndedCallInput): Promise<EndedCallAnswer>;
  /**
   * "recover a call of an ended run", AN ERASED CLAIM WITH NO CALL ROW (ruling NR4): the verdict written on the kept
   * `erased` `call_claims` row by its key, as the owner's answer would (§4.4 READING AN `erased` ROW).
   */
  recoverErasedClaim(i: ErasedClaimInput): Promise<ErasedClaimAnswer>;
  /** The org's claims kept `erased` with no success (`settled_at` NULL), non-windowed `dup`/`xid`/`sem`, in key order: in doubt. */
  listErasedClaims(i: Scoped): Promise<ErasedClaimRow[]>;
}

/**
 * An erased claim's key AS THE STORE HOLDS IT: kind, scope, tool and `key_hash` (64 hex characters). The plain digest
 * is never stored (`key_hash` = HMAC(claim key, digest)), so the claim is named by its hash, read from the listing.
 */
export interface ErasedClaimKey {
  readonly kind: 'dup' | 'xid' | 'sem';
  readonly scopeKind: ScopeKind;
  readonly scopeId: string;
  readonly toolName: string;
  readonly keyHash: string;
}

/** An erased claim in doubt, as `listErasedClaims` reads it. */
export interface ErasedClaimRow extends ErasedClaimKey {
  /** The deleted run the claim's call was in (`run_id`), when the row names it. */
  readonly runId: string | null;
  readonly ownerKind: string | null;
  readonly subjectId: string | null;
  /** The holder the row kept; null: none kept. */
  readonly holder: { readonly processId: string | null; readonly holdId: string } | null;
  /** The kept holder's renewal within its TTL by the store's clock. */
  readonly liveByAge: boolean;
  /** When the claim was taken (`at`), ms. */
  readonly atMs: number | null;
}

/**
 * An `erased` claim (a side row of a call-mode call whose run was deleted while the call was in flight) recovered by its
 * key. "Ran" (`ran: true`): `settled_at` set and the kept holder columns cleared, so later callers read "succeeded,
 * output erased". "Did not run": the row deleted, only while `settled_at` is NULL (PH1), read under its row lock;
 * REFUSED while the holder the row kept is alive (PF2, PG1, PG2). "Ran" is not refused.
 */
export interface ErasedClaimInput extends Scoped {
  readonly key: ErasedClaimKey;
  readonly ran: boolean;
  /** THE HOLDER IS ALIVE (the store kind's process liveness); absent: the kept holder's renewal by the store's clock. */
  readonly isLive?: (holder: { readonly processId: string | null; readonly holdId: string }) => Promise<boolean>;
}

/**
 * `ran` / `not-run`: written. Nothing written: `settled` (the claim already holds a success: the outlived body's own
 * success, or an earlier "ran", set `settled_at` first; the caller reads "succeeded, output erased"), `no-claim` (no row
 * under the key: deleted by an earlier "did not run" or the person's erasure), `not-erased` (the row is not kept
 * `erased`: a live call's claim, answered through its call), `still-running` ("did not run" while the kept holder is alive).
 */
export type ErasedClaimAnswer = { readonly outcome: 'ran' | 'not-run' | 'settled' | 'no-claim' | 'not-erased' | 'still-running' };

/** A verdict on a call whose outcome is not known: "ran" (with the output it is settled with) or "did not run". */
export type OutcomeVerdict =
  | {
    readonly ran: true;
    /** The call's result (a person's "it ran": today `{ declaredDone: true, by, note? }`; a recover: its output). */
    readonly result: unknown;
    /** A person's "it ran": THE RESOLUTION COLUMNS `declared_by`, `declared_at` (the store's clock), `declared_note`. */
    readonly declaredBy?: { readonly by: string; readonly note?: string };
    /**
     * The side rows its attempt planned (THE ONE RULE). Given (even empty): the attempt's plan is known and written by
     * it. Absent: the attempt planned none (a record 0.18 wrote) → `side_records_due = true`, the run plans them.
     */
    readonly sides?: readonly SuccessSide[];
    /** THE HOLDER IS ALIVE for another call's in-flight side row. */
    readonly isLiveSide?: (row: SideRow) => boolean | Promise<boolean>;
  }
  | {
    readonly ran: false;
    /** `declared_not_done`, as the answer records it. */
    readonly declared: unknown;
    /** The call's side rows, given back (the run will not run it again). */
    readonly sides?: readonly SideKey[];
  };

export interface EndedCallInput extends Scoped {
  readonly runId: string;
  readonly callId: string;
  readonly verdict: OutcomeVerdict;
  /** THE HOLDER IS ALIVE (the store kind's process liveness); absent: the holder's renewal by the store's clock. */
  readonly isLive?: (holder: { readonly processId: string | null; readonly holdId: string }) => Promise<boolean>;
  /** The call's claim epoch the caller read its side plan at: the row moved since (another claim or answer) → `moved`. */
  readonly seenClaimEpoch?: number;
}

/**
 * `ran` / `not-run`: written. Refused, nothing written: `not-ended` (the run has no ending: a live run's answer is
 * `toolCalls.answerQuestion`; a recover needs a FINAL ending), `windowed` (T-END), `not-open` (the call is not
 * `suspended`, or for a recover not `running` or `suspended`), `no-question` (no open outcome question),
 * `still-running` (its holder is alive), `moved` (the row changed under its lock).
 */
export type EndedCallAnswer = { readonly outcome: 'ran' | 'not-run' | 'no-run' | 'no-call' | 'not-ended' | 'windowed' | 'not-open' | 'no-question' | 'still-running' | 'moved' };

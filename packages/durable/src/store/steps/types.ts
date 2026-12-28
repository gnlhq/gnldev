// The steps domain's typed inputs and results (plan A5, first slice "A5a"): a run's model steps (`steps`, kind
// `model`, `owner_kind = 'run'`), their late reports (`step_late_reports`), a step's wait (`run_waits`), the takeover,
// the fail and the resume of a failed run, the run's outcome write, and "read a run". Tables written: `steps`,
// `step_late_reports`, `run_waits`, and the `runs` columns these rows move (the counters, `next_ord`, the holder
// columns, `exec_*`, the outcome columns), with `request_totals`, `run_events`, `org_run_counts` and `run_changes`
// through the in-transaction helpers of A3 and A4.
//
// Every operation takes `via` (the store, a handle or a view) and reads its organization from that object's BOUND
// PORT, as every domain does (landing.ts); a write refuses a port bound to a person.
import type { RunCostOptions } from '../../contract/store-shapes.js';
import type { ByCall, HoldTake } from '../admission/types.js';
import type { Scoped } from '../owners/types.js';
import type { FinalEventInput } from '../tool-calls/types.js';
import type { ExactTime } from '../time.js';

export type { Scoped } from '../owners/types.js';

/** A run's model step: its run and its number `n` (step key `model:<n>`, `seq = n`; today `<runId>:model:<n>`). */
export interface ModelStepRef extends Scoped {
  readonly runId: string;
  readonly step: number;
}

/** What one model call cost, as the provider reported it (`flattenUsage`): the counters' units. */
export interface StepSpend {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The provider's total when it reports one; else input + output (§4.1 `total_tokens`, PL105b). */
  readonly totalTokens?: number;
  /** Decimal text with at most nine fraction digits (money is never a double in the store). */
  readonly costUsd: string;
  /** The model the late-report row names. */
  readonly model?: string;
}

/** THE HOLDER IS ALIVE for a step claim found `running`: its row as stored. */
export interface StepClaim {
  readonly holdId: string | null;
  readonly processId: string | null;
  readonly attempts: number;
  /** `renewed_at + claim_ttl_ms > STORE_NOW()` (the store's clock). */
  readonly liveByAge: boolean;
}

/** "a model step, claim" (§8). */
export interface ClaimStepInput extends ModelStepRef {
  readonly attemptEpoch: number;
  /** A NEW token at every take (PF9; today `newHoldId()` at every claim round). */
  readonly holdId: string;
  readonly processId?: string;
  readonly reqHash?: string | Uint8Array;
  /**
   * Today's opt-in `exclusiveStep` (`acquireModelClaim`): a `running` claim another holder keeps alive refuses the
   * take (`busy`). Without it the take writes over any claim, as today's unconditional `put` (the default).
   */
  readonly exclusive?: { readonly ttlMs: number; readonly isLive?: (c: StepClaim) => boolean | Promise<boolean> };
}
export type ClaimStepAnswer =
  | { readonly outcome: 'taken'; readonly attempts: number }
  /** The step has its answer (or a partial copy): nothing written, the caller replays it. */
  | { readonly outcome: 'answered'; readonly record: unknown; readonly partial: boolean }
  | { readonly outcome: 'busy'; readonly claim: StepClaim }
  | { readonly outcome: 'stale' | 'ended' | 'no-run' };

/** The claim's renewal or its settle, by its own token only (Y1). */
export interface StepHolderInput extends ModelStepRef { readonly holdId: string }

/** "a streamed model step's partial copy" (§8; PL98f). */
export interface PartialCopyInput extends StepHolderInput {
  /** `{ parts, rest, partial: true, estimatedInputTokens, configuredModelId? }` with its format stamp, stored whole. */
  readonly record: object;
}
export type PartialCopyAnswer =
  /** `first`: this copy was the step's first write (it took `ord` and `model_steps + 1`). */
  | { readonly outcome: 'written'; readonly first: boolean; readonly ord: number }
  /** Another attempt's copy or answer stands: the caller stops its stream with `AttemptLost`. */
  | { readonly outcome: 'lost' }
  | { readonly outcome: 'no-run' };

/** The step's event, appended with the answer when the writer's attempt is current (Y3, NR3, PF1). */
export interface StepEvent { readonly seq: number; readonly event: { readonly kind: string; readonly data?: unknown; readonly step?: number } }

/** "a model step, answer" (§8). */
export interface AnswerStepInput extends StepHolderInput {
  readonly attemptEpoch: number;
  /** The claim number this writer took (`attempts` as its claim set it): the late-report row's `claim_no`. */
  readonly claimNo: number;
  readonly record: object;
  readonly spend?: StepSpend;
  readonly event?: StepEvent;
  /** The request's root, for a run deleted under the call (NR10); default the run itself. */
  readonly requestRootId?: string;
}
export type AnswerStepAnswer =
  /** This writer's answer is the step's. `event`: appended with it, or not (a fenced-out writer, a mark already set). */
  | { readonly outcome: 'won'; readonly ord: number; readonly event: 'appended' | 'not-appended' }
  /** This writer's own answer was there already (a retry after a commit it never saw, NR5): a success, nothing counted again. */
  | { readonly outcome: 'own'; readonly ord: number }
  /** Another answer stands; this call's spend counted once through its late-report row (`counted`: this call inserted it). */
  | { readonly outcome: 'lost'; readonly recorded: unknown; readonly counted: boolean }
  /** The run was deleted under the call: its spend went to the root's late-report row and `request_totals` (NR10). */
  | { readonly outcome: 'run-deleted'; readonly counted: boolean };

/** The current runner appends the event of an answer whose `event_seq` is NULL (THE EVENT MARK). */
export interface AdoptEventInput extends ModelStepRef { readonly attemptEpoch: number; readonly event: StepEvent }
export type AdoptEventAnswer = { readonly outcome: 'appended' | 'already' | 'stale' | 'seq-taken' | 'no-answer' | 'no-run' };

/** THE CHARGE (PL99b): the replay that reads a partial record charges its estimate once. */
export interface ChargeEstimateInput extends ModelStepRef { readonly pricing?: RunCostOptions }
export type ChargeEstimateAnswer =
  | { readonly outcome: 'charged'; readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly costUsd: number }
  | { readonly outcome: 'charged-before' | 'not-partial' | 'no-step' | 'no-run' };

/** A model step as the engine reads it (§9g.1 (4)): answered = `payload IS NOT NULL`; the divergence reads `req_hash`. */
export interface ModelStepRow {
  readonly state: 'running' | 'succeeded' | 'failed' | 'released';
  readonly attempts: number;
  readonly record?: unknown;
  readonly partial: boolean;
  readonly estimateCharged: boolean;
  readonly ord: number | null;
  readonly reqHash?: string;
  readonly holdId: string | null;
  readonly answeredHoldId: string | null;
  readonly eventSeq: number | null;
}

export interface StepLateReport {
  readonly ownerId: string;
  readonly stepRunId: string;
  readonly stepKey: string;
  readonly claimNo: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly cost: string;
  readonly model?: string;
}

/** A wait's kind as the waker reads it (`reasonKind`): `time`, `event`, `resume`, else `other`. */
export type WaitKind = 'time' | 'event' | 'resume' | 'other';

/** THE PARK of the executor's record in a wait's transaction ((b) approval, (c) a call's outcome; §8 "park and wake"). */
export type ParkInput =
  | { readonly kind: 'approval'; readonly processId: string }
  | { readonly kind: 'outcome'; readonly processId: string; readonly callId: string; readonly person: boolean; readonly outcomeAskMs?: number };

/** "suspend a step (a wait)" (§8). */
export interface SuspendStepInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly waitKey: string;
  readonly stepId?: string;
  /** The suspend reason as given (`{ kind: 'time', untilMs }`, `{ kind: 'event' }`, …): shown, never read to decide. */
  readonly reason?: unknown;
  /** The due time of a `time` wait, in milliseconds since the epoch (today `reason.untilMs`). */
  readonly wakeAtMs?: number;
  readonly park?: ParkInput;
}
export type SuspendStepAnswer = { readonly outcome: 'waiting'; readonly suspendSeq: number; readonly parked: boolean } | { readonly outcome: 'stale' | 'ended' | 'no-run' | 'not-holder' };

/** "mark a wait woken" (§8): after the host's resume returned. */
export interface MarkWokenInput extends Scoped { readonly runId: string; readonly waitKey: string; readonly suspendSeq: number }

/** THE WAKER'S PICK (§8 "mark a wait woken"; PL56d, PL58e, PL62e). */
export interface PickDueInput extends Scoped {
  /** More organizations to scan beside the port's (the host's `orgs`; the root scope is `''`). */
  readonly orgs?: readonly string[];
  /** The due test's clock (`tick(now)`); omitted: the store's clock. */
  readonly now?: number;
  /** Also pick `event` and `resume` waits at every tick (off by default). */
  readonly wakeEvented?: boolean;
}
export interface DueWait { readonly orgId: string; readonly runId: string; readonly waitKey: string; readonly suspendSeq: number; readonly waitKind: WaitKind; readonly stepId?: string }

/** A run's waits as stored. */
export interface WaitRow { readonly waitKey: string; readonly state: 'waiting' | 'woken' | 'canceled' | 'ahead'; readonly waitKind?: WaitKind; readonly suspendSeq: number | null; readonly stepId?: string; readonly reason?: unknown; readonly wakeAtMs?: number }

/** The executor's holder (`runs.holder_process_id`, `holder_hold_id`). */
export interface ExecHolder { readonly processId: string; readonly holdId: string }

/**
 * "take over" (§8): a `running` row whose holder is dead (the caller's liveness judged it), or a `released` row at once.
 * Also the executor's START ("park and wake" (a)): `{ none: true }` takes a row with no executor record
 * (`exec_status IS NULL`: a new run, or one whose last execution was cleared) — no new attempt, the attempt's start
 * kept; `{ parked: true }` takes a PARKED row (an answer arrived, or the sweep continues it), a new attempt as a takeover,
 * `parked_reason` and `awaits_*` kept so a parked call's ask count carries over.
 */
export interface TakeOverInput extends Scoped {
  readonly runId: string;
  readonly seenEpoch: number;
  readonly from: { readonly deadProcessId: string } | { readonly released: true } | { readonly none: true } | { readonly parked: true };
  readonly holder: ExecHolder;
}
export type TakeOverAnswer =
  | { readonly outcome: 'taken'; readonly attemptEpoch: number; readonly attemptStart: ExactTime; readonly eventsFromSeq: number; readonly lockDeleted: boolean }
  /** The row is locked by another transaction (SKIP LOCKED on Postgres and MySQL): retried at the next sweep. */
  | { readonly outcome: 'skipped' }
  /** The row is not as seen (another taker, a live holder, a changed epoch): nothing written. */
  | { readonly outcome: 'lost' };

/**
 * THE EXECUTOR'S OWN SETTLE of an execution that did not end the run, by the holder's hold (HOLDER STATE:
 * `holder_hold_id = :mine AND exec_status = 'running'`): `released` ((f): a drain, a launch its own store refused, a
 * failed give-back), `cleared` (a launch that ran nothing of a run with no past, or of a run that is over: the record's
 * columns back to "no executor record", as THE CLEAR (g)), or `parked` with its reason ((d): a failed launch of a run
 * with a past; a row that awaits a call has its asks counted and its next ask backed off as in (c)).
 */
export interface SettleExecutionInput extends Scoped {
  readonly runId: string;
  readonly holdId: string;
  readonly to: 'released' | 'cleared' | { readonly parked: string; readonly outcomeAskMs?: number };
  /** With `cleared` only: the run's final event, appended in the clear's transaction (FinalEventInput). */
  readonly finalEvent?: FinalEventInput;
}

/** The give-back of a drain (f): `released`, holder cleared, `exec_last_holder` kept. */
export interface ReleaseExecInput extends Scoped { readonly runId: string; readonly attemptEpoch: number; readonly processId: string }

/** Today's failed outcome record's error fields (`messageOf`, `errorNameOf`). */
/** One step that failed in a workflow run: the id its author gave it, its stored key, its error. */
export interface FailedStep { readonly stepId: string; readonly stepKey: string; readonly name?: string; readonly message: string }

export interface OutcomeError {
  /** A workflow run's: every step that failed, when steps that ran together failed (or the one that did). */
  readonly failedSteps?: readonly FailedStep[];
  readonly error: string;
  readonly errorName?: string;
  readonly errorCode?: string;
  readonly errorStatus?: number;
  readonly errorUrl?: string;
  readonly errorBody?: string;
  readonly errorModel?: string;
  readonly errorProvider?: string;
}

/** "write a run's outcome" (§8; R5's six rules): one statement inside its caller's transaction. */
export interface OutcomeWrite {
  readonly status: 'running' | 'completed' | 'failed' | 'canceled';
  /** The attempt's start (`attemptStart`), as the store read it at the takeover or the resume. */
  readonly attemptStart?: ExactTime;
  readonly error?: OutcomeError;
  /** `runFailedIfUnrecorded`: rule (1), only an empty outcome is filled. */
  readonly fillOnly?: boolean;
  /** `runCanceled`: rule (2), only over no outcome or `running`. */
  readonly notAfterTerminal?: boolean;
}

/** "fail" (§8): HOLDER STATE, `attempt_epoch = :mine`; THE ENDING PACKAGE at level 1. */
export interface FailRunInput extends Scoped {
  readonly runId: string;
  readonly attemptEpoch: number;
  readonly error: OutcomeError;
  readonly attemptStart?: ExactTime;
  /** The caller's lock token, when its preset took the lock: its row is deleted (level 1). */
  readonly lockToken?: string;
  /** The call that failed the workflow run. `taken`: another one took the run over from it, nothing written. */
  readonly by?: ByCall;
}
export type FailRunAnswer = { readonly outcome: 'failed' | 'yielded' | 'stale' | 'no-run' | 'taken' };

/** "resume a failed run" (§8). */
export interface ResumeFailedInput extends Scoped {
  readonly runId: string;
  readonly holder?: ExecHolder;
  /** A fresh caller's lock row (only for a preset that takes it). */
  readonly lock?: HoldTake;
}
export type ResumeFailedAnswer =
  | { readonly outcome: 'resumed'; readonly attemptEpoch: number; readonly attemptStart: ExactTime }
  /** The run (or a run up its delegated chain) has a FINAL ENDING. */
  | { readonly outcome: 'ended' }
  | { readonly outcome: 'not-failed' | 'no-run' | 'held' }
  /** The failed run's ending is not delivered yet (`exec_status = 'ending'`): nothing written, the caller retries (RunBusyError). */
  | { readonly outcome: 'busy' };

/** One `readRun` entry (today `JournalEntry`, `contract/journal.ts:146-154`). */
export interface RunEntry {
  readonly key: string;
  readonly runId: string;
  readonly kind: 'model' | 'tool';
  readonly value: unknown;
  readonly seq: number;
  readonly ts?: number;
}

/** The steps domain (`store.steps`). */
export interface StepsOps {
  claimModelStep(i: ClaimStepInput): Promise<ClaimStepAnswer>;
  renewModelStep(i: StepHolderInput): Promise<'renewed' | 'lost' | 'no-run'>;
  /** The claim's outcome over this attempt's own claim only (today `settleModelClaim`). */
  settleModelStep(i: StepHolderInput & { readonly state: 'succeeded' | 'failed' }): Promise<'written' | 'lost' | 'no-run'>;
  recordPartialCopy(i: PartialCopyInput): Promise<PartialCopyAnswer>;
  /** The step's one answer. Won: it also settles (`succeeded`) this attempt's own claim, where that claim still stands. */
  answerModelStep(i: AnswerStepInput): Promise<AnswerStepAnswer>;
  adoptStepEvent(i: AdoptEventInput): Promise<AdoptEventAnswer>;
  chargePartialEstimate(i: ChargeEstimateInput): Promise<ChargeEstimateAnswer>;
  readModelStep(i: ModelStepRef): Promise<ModelStepRow | undefined>;
  /**
   * A run's own steps claimed `running` right now (its model steps and its workflow, network and processor steps; a
   * thread's builder steps are not the run's) whose answer is not recorded yet, or is a stream still being written
   * (`partial`): an answered step asks for nothing more. By step key, in
   * key order: what `hasRunningClaim` reads. A person's port reads none.
   */
  readRunningSteps(i: Scoped & { readonly runId: string }): Promise<Array<{ readonly stepKey: string; readonly kind: string }>>;
  readStepLateReports(i: Scoped & { readonly runId: string }): Promise<StepLateReport[]>;
  suspendStep(i: SuspendStepInput): Promise<SuspendStepAnswer>;
  markWaitWoken(i: MarkWokenInput): Promise<'woken' | 'moved' | 'no-run'>;
  pickDueWaits(i: PickDueInput): Promise<DueWait[]>;
  readWaits(i: Scoped & { readonly runId: string }): Promise<WaitRow[]>;
  takeOver(i: TakeOverInput): Promise<TakeOverAnswer>;
  releaseExecution(i: ReleaseExecInput): Promise<'released' | 'not-holder' | 'no-run'>;
  settleExecution(i: SettleExecutionInput): Promise<'settled' | 'not-holder' | 'no-run'>;
  failRun(i: FailRunInput): Promise<FailRunAnswer>;
  resumeFailedRun(i: ResumeFailedInput): Promise<ResumeFailedAnswer>;
  readRun(i: Scoped & { readonly runId: string }): Promise<RunEntry[]>;
  /**
   * The model steps of several runs of one organization, in one read per page of ids (a listing's costs): each run's
   * recorded model step payloads, as `readRun` gives them (kind `model`). A person's port reads none.
   */
  readModelSteps(i: Scoped & { readonly runIds: readonly string[] }): Promise<Array<{ readonly runId: string; readonly value: unknown }>>;
}

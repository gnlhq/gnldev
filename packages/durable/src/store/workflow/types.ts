// The workflow domain's typed inputs and results (plan A6, "THE WORKFLOW RUN'S ROWS", table 2.7a): "a workflow step"
// (§8: the replay read, a plain step's output, a side-effect step's claim, adoption and stamps), "a workflow step's retry
// counter and fallback marker", "a workflow suspends, is resumed, is canceled" (the entry's birth record, the resume
// payloads, the boundary's cancel read and the in-run cancel, the suspend, `cancelWorkflowRun`), "cancel a workflow run
// from Studio", "a workflow's status" (STORED, PL56a: `runs.wf_status`, `wf_step_id`, `forked_from_step_id`,
// `suspend_seq`, the current wait in `run_waits`), "fork a workflow run" and its Studio door, and "resolve a workflow
// step by hand". "a workflow run's input fingerprint" is decided inside "admit a run" (admission/, `wfInputHash`).
//
// The domain owns no table: it writes `steps` rows of kind `workflow` (`owner_kind = 'run'`, `step_key =
// 'wf:<keyPrefix><step id>'`), the `run_waits` rows of a workflow's suspends and resume payloads, and the workflow
// columns of `runs`; a cancel runs cancel's STEP 1 and its cascade (cancel/), a fork's birth runs "fork a run" (2)
// (lineage/). Every operation takes `via` and reads its organization from that object's BOUND PORT (landing.ts).
import type { Caller } from '../../identity-types.js';
import type { ExactTime } from '../time.js';
import type { Scoped } from '../owners/types.js';
import type { FailedStep, WaitKind } from '../steps/types.js';
import type { ByCall, RunCall } from '../admission/types.js';
import type { WfStatus } from './rules.js';

export type { Scoped } from '../owners/types.js';

/** A workflow step's row: its run and its stored key (`wf:<keyPrefix><step id>`, today `<runId>:wf:<keyPrefix><id>`). */
export interface WorkflowStepRef extends Scoped {
  readonly runId: string;
  readonly stepKey: string;
}

/** What a claim found when the row was there: its state and start, the compare-and-set's `seen` for ADOPT. */
export interface SeenClaim {
  readonly state: 'running' | 'failed' | 'released' | 'succeeded';
  readonly claimStartedAt: ExactTime;
}

/** A workflow step's row as stored. */
export interface WorkflowStepRow extends SeenClaim {
  /** Present when the step's output is recorded (`payload` NOT NULL): the output as written. */
  readonly output?: { readonly value: unknown };
  /** THE COUNTER (`attempts`). */
  readonly attempts: number;
  /** THE FALLBACK MARKER (`fallback_step_key`), the stored key of the fallback step. */
  readonly fallbackStepKey?: string;
  /** `STORE_NOW() - claim_started_at` in milliseconds (the store's clock). */
  readonly ageMs: number;
  /** The life its claim was given (`claim_ttl_ms`): what says it has gone stale, whoever asks. Absent on a row that never held one. */
  readonly claimTtlMs?: number;
}

/** One recorded workflow step of a run (`readRunSteps`): its stored key, its row's state, its output, its time. */
export interface WorkflowStepOutputRow {
  readonly stepKey: string;
  readonly state: 'running' | 'failed' | 'released' | 'succeeded';
  readonly output: unknown;
  /** The row's `claim_started_at`, epoch milliseconds (when the step's row was first written). The rows come in this order; two of one instant (a millisecond on SQLite and MongoDB) by their keys. */
  readonly at: number;
}

/** (2) A PLAIN STEP's output: ONE first-wins write (a FACT). */
export type StepOutputAnswer =
  | { readonly outcome: 'written' }
  /** Another writer's output stood (the loser's is discarded): that output. */
  | { readonly outcome: 'lost'; readonly output: unknown }
  | { readonly outcome: 'no-run' };

/** (3) THE CLAIM BEFORE THE BODY of a side-effect step. */
export type ClaimWorkflowStepAnswer =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'answered'; readonly output: unknown }
  /** A clean suspend's stamp: the caller ADOPTS (`adoptStep` with `seen`). */
  | { readonly outcome: 'released'; readonly seen: SeenClaim }
  /** `running` and younger than the life the claim was given: `StepRetryBlockedError('in-flight')`, nothing written. */
  | { readonly outcome: 'in-flight'; readonly ageMs: number }
  /** THE CRASH WINDOW (`failed`, or `running` older than its life): `recover`, else a person's answer. */
  | { readonly outcome: 'unresolved'; readonly seen: SeenClaim; readonly ageMs: number }
  /** The run is canceled: nothing written, and no body starts. */
  | { readonly outcome: 'canceled'; readonly reason: unknown }
  /** `taken`: another call took the run over from the one that claims (`by`), nothing written. */
  | { readonly outcome: 'no-run' | 'taken' };

/** "resolve a workflow step by hand": the developer's verdict on an unresolved step. */
export type StepVerdict = { readonly kind: 'landed'; readonly output: unknown } | { readonly kind: 'never-fired' };

/** ADOPT's answer: `moved`, another attempt moved the claim meanwhile (or there is no run); `taken`, another call took the run over; `canceled`, the run is: no body starts. */
export type AdoptWorkflowStepAnswer = { readonly outcome: 'adopted' | 'moved' | 'taken' } | { readonly outcome: 'canceled'; readonly reason: unknown };

/** What a step's entry finds (`enterStep`): its row, when it has one, and the run's cancel, when it has one. */
export interface StepEntry {
  readonly step?: WorkflowStepRow;
  /** The run is canceled (never said of a run that had completed first): no body starts. */
  readonly canceled?: { readonly reason: unknown };
  /** Another call took the run over from the one that asks (`by`): no body starts. */
  readonly taken?: true;
  /** The step's claim is no longer the one the caller named (`mine`): no body starts. */
  readonly moved?: true;
}

/** Why an attempt was not counted, or a fallback not begun: the run is canceled, another call took it over, or the step's claim is not `mine` any more. Nothing was written. */
export type AttemptRefusal = { readonly outcome: 'canceled'; readonly reason: unknown } | { readonly outcome: 'taken' | 'moved' };

/** One wait of a suspend point. */
export interface SuspendWait {
  readonly waitKey: string;
  readonly reason?: unknown;
  /**
   * Given when the step asked for this wait's resume payload: what it read, or null when none was there. A payload that
   * differs under the run's lock came while the run still worked: the run does not suspend, it goes on with it.
   */
  readonly asked?: { readonly payload: unknown } | null;
  /** Given for the question about a side-effect step's own effect: a verdict written meanwhile answers it. */
  readonly stepKey?: string;
}

/** What a suspend did: its point, or nothing written, because the run was canceled, had completed, one of its waits was answered meanwhile, or another call took the run over (`taken`). */
export type SuspendWorkflowAnswer =
  | { readonly suspendSeq: number }
  | { readonly outcome: 'canceled'; readonly reason: unknown }
  | { readonly outcome: 'completed' | 'answered' | 'taken' };

/** A workflow's suspend ((3) of "a workflow suspends, is resumed, is canceled"). */
export interface SuspendWorkflowInput extends Scoped {
  readonly by?: ByCall;
  readonly runId: string;
  /** The suspended top-level step (`wf_step_id`, the wait's `step_id`). */
  readonly stepId: string;
  /** The wait's key (`waitId`: the step's id, or `outcome:<key>`). */
  readonly waitKey: string;
  /** The suspend's reason as given (`{ kind: 'time', untilMs }`, `{ kind: 'event' }`, …): shown, its kind stored. */
  readonly reason?: unknown;
  /** Every wait of this suspend point, when steps that ran together wait (`waitKey` and `reason` name the first). All are written at one point. */
  readonly waits?: readonly SuspendWait[];
  /** `runResumable({ workflowName })`: `entity_name = COALESCE(entity_name, :name)`. */
  readonly workflowName?: string;
}

/** A workflow stopped by its step limit (`runResumable({ maxSteps })`). */
export interface PauseWorkflowInput extends Scoped {
  readonly by?: ByCall;
  readonly runId: string;
  /** The next step, not run by this call (`wf_step_id`). */
  readonly stepId: string;
  /** The top-level steps this call went past, in order. */
  readonly passed: readonly string[];
  readonly workflowName?: string;
}
/**
 * `paused`: recorded. Else nothing was written, and the run is what the answer says: `completed` (its recorded result
 * stands), `canceled` (the boundary's cancel answers), or `suspended` at a step this call did not go past (it still waits
 * there, and its waker still asks it), or another call's, which took it over (`taken`).
 */
export type PauseWorkflowAnswer = { readonly outcome: 'paused' | 'completed' | 'canceled' | 'suspended' | 'taken' };

/** The status a reader gets (`WorkflowRunStatus`, `workflow.ts:1263-1283`). */
export interface WorkflowRunStatus {
  readonly runId: string;
  /** A run executing (its first attempt, or a failed run's new one) has no status: the run's own row says `running`. */
  readonly status: WfStatus;
  readonly stepId?: string;
  readonly waitId?: string;
  readonly reason?: unknown;
  /** Suspended on more than one wait: all of them, by their keys (`waitId` and `reason` are the first of these). */
  readonly waits?: readonly { readonly waitId: string; readonly stepId?: string; readonly reason?: unknown }[];
  /** Failed: the error the run ended with. */
  readonly error?: { readonly name?: string; readonly message: string };
  /** Failed: every step that failed, in the order the workflow writes them. */
  readonly failedSteps?: readonly FailedStep[];
  readonly workflowName?: string;
  readonly forkedFrom?: { readonly runId: string; readonly fromStepId?: string };
  /** `last_activity_at` (the store's clock), milliseconds. */
  readonly updatedAt: number;
  readonly suspendSeq: number;
}

/** `listWorkflowRuns` and Studio's `GET /workflows/runs`: by the run's birth, newest first. */
export interface ListWorkflowRunsInput extends Scoped {
  readonly status?: WorkflowRunStatus['status'];
  /** Studio's page (1 to 500); absent: the whole list. */
  readonly limit?: number;
  /** An offset into that order (Studio's `cursor`). */
  readonly cursor?: number;
  /** The server's subject filter (`runs_subject`). */
  readonly subjectId?: string;
}
export interface WorkflowRunListItem extends WorkflowRunStatus {
  /** `run_details.work_key` (Studio's fallback, `withRecordedName`). */
  readonly workKey?: string;
  readonly ownerKind: string;
  readonly subjectId?: string;
}
export interface WorkflowRunList { readonly items: readonly WorkflowRunListItem[]; readonly nextCursor?: number }

/** "fork a workflow run" (`forkWorkflowRun`). */
export interface ForkWorkflowInput extends Scoped {
  readonly sourceRunId: string;
  /** The fork step: one of `topLevelStepIds`. */
  readonly fromStepId: string;
  /** The workflow's top-level step ids, in order (the code's, `:1322-1326`). */
  readonly topLevelStepIds: readonly string[];
  readonly dstRunId: string;
  /** THE RUN-ID GATE (the engine's), asked before the birth's transaction. */
  readonly gate?: (runId: string) => Promise<void>;
}
/** `copiedSteps`: the kept top-level step ids whose own output was copied, as today (`:1374`). */
export interface ForkWorkflowResult { readonly dstRunId: string; readonly copiedSteps: readonly string[] }

/** "fork a workflow run from Studio" (`POST /workflows/:name/runs/:id/fork`). */
export interface ForkFromStudioInput extends Scoped {
  readonly sourceRunId: string;
  readonly workflowName: string;
  /** The kept top-level step ids (the first `upto` of the step order). */
  readonly keptStepIds: readonly string[];
  /** The step order's ids (to find a key's top-level step). */
  readonly topLevelStepIds: readonly string[];
  readonly newRunId?: string;
  /** `pickForkRunId`'s candidates when no id is given. */
  readonly candidates?: (n: number) => string | undefined;
  readonly gate?: (runId: string) => Promise<void>;
}
export type ForkFromStudioResult = { readonly outcome: 'not-found' } | { readonly outcome: 'forked'; readonly newRunId: string; readonly copied: number };

/** A stand-alone workflow's entry (`beginRunIn` → `admitRun`): a BIRTH RECORD for an id with no row. */
export interface BeginWorkflowInput extends Scoped {
  readonly runId: string;
  readonly caller: Caller;
  /** The input's fingerprint (`input_hash`, form `json`), when the call brings input. */
  readonly inputHash?: string | Uint8Array;
  readonly gate?: (runId: string) => Promise<void>;
}
export type BeginWorkflowAnswer =
  | { readonly outcome: 'born' | 'existed' }
  | { readonly outcome: 'lost' }
  /** The run was canceled before this call (its `cancel_reason`): it is not entered, and nothing was written. */
  | { readonly outcome: 'canceled'; readonly reason: unknown };

/** The workflow domain (`store.workflow`). */
export interface WorkflowOps {
  /** THE ENTRY of a stand-alone workflow: a birth record of kind `workflow` (and its `run_details` input digest). */
  beginRun(i: BeginWorkflowInput): Promise<BeginWorkflowAnswer>;
  /**
   * THE CALL THAT EXECUTES THE RUN, where the entry writes nothing else (a run that waited, or one a process left): one
   * conditional update of the run's row. `held`: another call is there (`over` names one judged gone, whose place is taken);
   * `ended`: a run with a final ending is entered with no call (it replays).
   */
  takeRun(i: Scoped & RunCall & { readonly runId: string }): Promise<{ readonly outcome: 'taken' | 'no-run' | 'ended' } | { readonly outcome: 'held'; readonly holder: { readonly processId?: string; readonly holdId: string } }>;
  /** The call on the run's row, or undefined: none, or a detached executor's record. */
  readCall(i: Scoped & { readonly runId: string }): Promise<{ readonly processId?: string; readonly holdId: string } | undefined>;
  /** That call is over with nothing else to write (it stopped with no ending of the run). */
  leaveRun(i: Scoped & { readonly runId: string; readonly holdId: string }): Promise<boolean>;
  /** (1) THE REPLAY READ (also the retry's counter read). */
  readStep(i: WorkflowStepRef): Promise<WorkflowStepRow | undefined>;
  /** A STEP'S ENTRY, one read: its row (the replay read) and the run's cancel, so a cancel stops every step, nested ones too. */
  enterStep(i: WorkflowStepRef & { readonly by?: ByCall; readonly mine?: ExactTime }): Promise<StepEntry>;
  /**
   * A run's recorded workflow steps (every `steps` row of kind `workflow` with an output: top-level, nested, parallel,
   * branch, loop and foreach keys alike), in the order they were written. What Studio's run view and run stream show.
   */
  readRunSteps(i: Scoped & { readonly runId: string }): Promise<WorkflowStepOutputRow[]>;
  /** (2) A PLAIN STEP's output (also the side-effect step's after its body, and `recover()`'s "done"). */
  writeStepOutput(i: WorkflowStepRef & { readonly output: unknown }): Promise<StepOutputAnswer>;
  /** (3) THE CLAIM BEFORE THE BODY. */
  claimStep(i: WorkflowStepRef & { readonly claimTtlMs: number; readonly by?: ByCall }): Promise<ClaimWorkflowStepAnswer>;
  /** (3) ADOPT: one compare-and-set on what the claim saw, with the run's cancel read in its transaction. */
  adoptStep(i: WorkflowStepRef & { readonly seen: SeenClaim; readonly claimTtlMs?: number; readonly by?: ByCall }): Promise<AdoptWorkflowStepAnswer>;
  /**
   * (3) THE CLAIM'S LIFE while its body runs: `claim_started_at` moved to now, on this claim only; its new start, or undefined
   * when the claim is no longer the caller's. A body still at work never reads as one that was cut off.
   */
  renewStep(i: WorkflowStepRef & { readonly mine: ExactTime }): Promise<ExactTime | undefined>;
  /** (3) THE STAMPS: `released` (a suspend) or `failed` (an error), on this claim only. */
  stampStep(i: WorkflowStepRef & { readonly stamp: 'released' | 'failed'; readonly mine: ExactTime }): Promise<boolean>;
  /** THE COUNTER: one atomic add of 1 after a failed attempt; the count after it. Refused to a call that has lost the run (`by`) or the step's claim (`mine`). */
  countAttempt(i: WorkflowStepRef & { readonly by?: ByCall; readonly mine?: ExactTime }): Promise<number | AttemptRefusal>;
  /** THE FALLBACK MARKER on the retried step's row, before the fallback runs. Refused as `countAttempt` is. */
  markFallback(i: WorkflowStepRef & { readonly fallbackStepKey: string; readonly by?: ByCall; readonly mine?: ExactTime }): Promise<boolean | AttemptRefusal>;
  /**
   * "resolve a workflow step by hand": one guarded verdict; true when it was written. Refused (false) while the claim lives, by
   * the life the row was given (`claimTtlMs` answers only for a row that keeps none): its body may still run. `never-fired`
   * gives the step its attempts back in the same write: it is to run again.
   */
  resolveStep(i: WorkflowStepRef & { readonly claimTtlMs: number; readonly verdict: StepVerdict }): Promise<boolean>;
  /**
   * (1) RESUME PAYLOADS: last write wins; a wait not reached yet is kept `ahead`. `meanwhile`: another call executes the run, and an
   * answer that says the same as the last one must still reach it as a new one.
   */
  putResumePayload(i: Scoped & { readonly runId: string; readonly waitKey: string; readonly payload: unknown; readonly meanwhile?: boolean }): Promise<'written' | 'no-run'>;
  /** The caller that gave those answers `meanwhile` executes the run itself after all: its steps read them as they are. */
  dropAnsweredAgain(i: Scoped & { readonly runId: string; readonly waitKeys: readonly string[] }): Promise<void>;
  /** `resumeData(waitId)`: the payload by its key, whatever the wait's state. */
  readResumePayload(i: Scoped & { readonly runId: string; readonly waitKey: string }): Promise<{ readonly payload: unknown } | undefined>;
  /** (2) THE IN-RUN CANCEL at a top-level boundary: STEP 1 when the flag is not set (`"signal"`), then the status `canceled`; a COMPLETED run is never rewritten (`{ ended }`, nothing written). */
  cancelAtBoundary(i: Scoped & { readonly runId: string; readonly stepId: string; readonly workflowName?: string; readonly by?: ByCall }): Promise<{ readonly reason: unknown } | { readonly ended: 'completed' }>;
  /** (3) THE SUSPEND: ONE transaction; its failure THROWS. A canceled or completed run is never written over. */
  suspendRun(i: SuspendWorkflowInput): Promise<SuspendWorkflowAnswer>;
  /**
   * THE PAUSE of a step-through call: the status `paused` with the next step, in ONE transaction; its failure THROWS. The run
   * executes no more and has not ended, so it counts one suspension (`runs.status` reads `suspended`), until its next entry
   * or an ending takes the pause off it.
   */
  pauseRun(i: PauseWorkflowInput): Promise<PauseWorkflowAnswer>;
  /**
   * "a workflow's status" `completed` (`putStatus`; best-effort at the caller). False: not a workflow run. The run's
   * ending `completed` with its counts is written in the same transaction. The door's `runWorkflow` does not call this for a
   * run that completed: its ending package (`endings.completeRun`) writes the status with the ending. A canceled run is never completed: its status is written `canceled` at this last
   * boundary (no next step: `stepId` absent) and the answer is false — the caller reads the status to tell that false
   * from "not a workflow run" (no row, another kind).
   */
  completeRun(i: Scoped & { readonly runId: string; readonly workflowName?: string; readonly by?: ByCall }): Promise<boolean>;
  /**
   * A workflow run's FAILURE: an error that is the run's failure (`classifyRunError`, the rule every run kind ends by)
   * writes the ending `failed` with it (steps' `failRun`: ONE transaction, the outcome and its counts, as an agent run's, and the status `failed`),
   * fenced by the run's current attempt; any other error, or a run of another kind, writes nothing. What it did.
   */
  failRun(i: Scoped & { readonly runId: string; readonly error: unknown; readonly failedSteps?: readonly FailedStep[]; readonly by?: ByCall }): Promise<'failed' | 'not-a-failure' | 'yielded' | 'stale' | 'no-run' | 'taken'>;
  /** (4) `cancelWorkflowRun`: `RunNotFoundError` for no workflow run (a started one counts before its first suspend too); false when the run had ended, completed or failed (nothing written); else canceled (a second cancel overwrites the reason). */
  cancelRun(i: Scoped & { readonly runId: string; readonly reason?: unknown }): Promise<boolean>;
  /** Studio's cancel door: `not-found` (404), or whether it canceled. */
  cancelFromStudio(i: Scoped & { readonly runId: string }): Promise<{ readonly outcome: 'not-found' } | { readonly outcome: 'done'; readonly cancelled: boolean }>;
  /** `getWorkflowRunStatus`. */
  readStatus(i: Scoped & { readonly runId: string }): Promise<WorkflowRunStatus | undefined>;
  /** `listWorkflowRuns` / Studio's list / the server's subject list. */
  listRuns(i: ListWorkflowRunsInput): Promise<WorkflowRunList>;
  forkRun(i: ForkWorkflowInput): Promise<ForkWorkflowResult>;
  forkFromStudio(i: ForkFromStudioInput): Promise<ForkFromStudioResult>;
}

export type { WaitKind };

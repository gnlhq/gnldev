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
import type { WaitKind } from '../steps/types.js';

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
}

/** One recorded workflow step of a run (`readRunSteps`): its stored key, its row's state, its output, its time. */
export interface WorkflowStepOutputRow {
  readonly stepKey: string;
  readonly state: 'running' | 'failed' | 'released' | 'succeeded';
  readonly output: unknown;
  /** The row's `claim_started_at`, epoch milliseconds (when the step's row was first written). */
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
  /** `running` and younger than `claimTtlMs`: `StepRetryBlockedError('in-flight')`, nothing written. */
  | { readonly outcome: 'in-flight'; readonly ageMs: number }
  /** THE CRASH WINDOW (`failed`, or `running` older than `claimTtlMs`): `recover`, else `StepRetryBlockedError('unresolved')`. */
  | { readonly outcome: 'unresolved'; readonly seen: SeenClaim; readonly ageMs: number }
  | { readonly outcome: 'no-run' };

/** "resolve a workflow step by hand": the developer's verdict on an unresolved step. */
export type StepVerdict = { readonly kind: 'landed'; readonly output: unknown } | { readonly kind: 'never-fired' };

/** A workflow's suspend ((3) of "a workflow suspends, is resumed, is canceled"). */
export interface SuspendWorkflowInput extends Scoped {
  readonly runId: string;
  /** The suspended top-level step (`wf_step_id`, the wait's `step_id`). */
  readonly stepId: string;
  /** The wait's key (`waitId`: the step's id, or `outcome:<key>`). */
  readonly waitKey: string;
  /** The suspend's reason as given (`{ kind: 'time', untilMs }`, `{ kind: 'event' }`, …): shown, its kind stored. */
  readonly reason?: unknown;
  /** `runResumable({ workflowName })`: `entity_name = COALESCE(entity_name, :name)`. */
  readonly workflowName?: string;
}

/** The status a reader gets (`WorkflowRunStatus`, `workflow.ts:1263-1283`). */
export interface WorkflowRunStatus {
  readonly runId: string;
  readonly status: 'suspended' | 'completed' | 'canceled' | 'forked';
  readonly stepId?: string;
  readonly waitId?: string;
  readonly reason?: unknown;
  readonly workflowName?: string;
  readonly forkedFrom?: { readonly runId: string; readonly fromStepId: string };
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
export type BeginWorkflowAnswer = { readonly outcome: 'born' | 'existed' } | { readonly outcome: 'lost' };

/** The workflow domain (`store.workflow`). */
export interface WorkflowOps {
  /** THE ENTRY of a stand-alone workflow: a birth record of kind `workflow` (and its `run_details` input digest). */
  beginRun(i: BeginWorkflowInput): Promise<BeginWorkflowAnswer>;
  /** (1) THE REPLAY READ (also the retry's counter read). */
  readStep(i: WorkflowStepRef): Promise<WorkflowStepRow | undefined>;
  /**
   * A run's recorded workflow steps (every `steps` row of kind `workflow` with an output: top-level, nested, parallel,
   * branch, loop and foreach keys alike), in the order they were written. What Studio's run view and run stream show.
   */
  readRunSteps(i: Scoped & { readonly runId: string }): Promise<WorkflowStepOutputRow[]>;
  /** (2) A PLAIN STEP's output (also the side-effect step's after its body, and `recover()`'s "done"). */
  writeStepOutput(i: WorkflowStepRef & { readonly output: unknown }): Promise<StepOutputAnswer>;
  /** (3) THE CLAIM BEFORE THE BODY. */
  claimStep(i: WorkflowStepRef & { readonly claimTtlMs: number }): Promise<ClaimWorkflowStepAnswer>;
  /** (3) ADOPT: one compare-and-set on what the claim saw; false → `in-flight`. */
  adoptStep(i: WorkflowStepRef & { readonly seen: SeenClaim }): Promise<boolean>;
  /** (3) THE STAMPS: `released` (a suspend) or `failed` (an error), on this claim only. */
  stampStep(i: WorkflowStepRef & { readonly stamp: 'released' | 'failed'; readonly mine: ExactTime }): Promise<boolean>;
  /** THE COUNTER: one atomic add of 1 after a failed attempt; the count after it. */
  countAttempt(i: WorkflowStepRef): Promise<number>;
  /** THE FALLBACK MARKER on the retried step's row (after the fallback ran). */
  markFallback(i: WorkflowStepRef & { readonly fallbackStepKey: string }): Promise<boolean>;
  /** "resolve a workflow step by hand": one guarded verdict; true when it landed. */
  resolveStep(i: WorkflowStepRef & { readonly claimTtlMs: number; readonly verdict: StepVerdict }): Promise<boolean>;
  /** (1) RESUME PAYLOADS: last write wins; a wait not reached yet is kept `ahead`. */
  putResumePayload(i: Scoped & { readonly runId: string; readonly waitKey: string; readonly payload: unknown }): Promise<'written' | 'no-run'>;
  /** `resumeData(waitId)`: the payload by its key, whatever the wait's state. */
  readResumePayload(i: Scoped & { readonly runId: string; readonly waitKey: string }): Promise<{ readonly payload: unknown } | undefined>;
  /** (2) THE IN-RUN CANCEL at a top-level boundary: STEP 1 when the flag is not set (`"signal"`), then the status `canceled`. */
  cancelAtBoundary(i: Scoped & { readonly runId: string; readonly stepId: string; readonly workflowName?: string }): Promise<{ readonly reason: unknown }>;
  /** (3) THE SUSPEND: ONE transaction; its failure THROWS. */
  suspendRun(i: SuspendWorkflowInput): Promise<{ readonly suspendSeq: number }>;
  /**
   * "a workflow's status" `completed` (`putStatus`; best-effort at the caller). False: not a workflow run. The run's
   * ending `completed` with its counts is written in the same transaction, unless `callerEnds`: the caller writes the
   * run's ending itself (the door's `runWorkflow`, whose ending package also carries the lock and the run's sides), so
   * this write is the status only.
   */
  completeRun(i: Scoped & { readonly runId: string; readonly workflowName?: string; readonly callerEnds?: boolean }): Promise<boolean>;
  /**
   * A workflow run's FAILURE: an error that is the run's failure (`classifyRunError`, the rule every run kind ends by)
   * writes the ending `failed` with it (steps' `failRun`: ONE transaction, the outcome and its counts, as an agent run's),
   * fenced by the run's current attempt; any other error, or a run of another kind, writes nothing. What it did.
   */
  failRun(i: Scoped & { readonly runId: string; readonly error: unknown }): Promise<'failed' | 'not-a-failure' | 'yielded' | 'stale' | 'no-run'>;
  /** (4) `cancelWorkflowRun`: `RunNotFoundError` for no workflow run; false when completed; else canceled. */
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

// The workflow run's rows (§8, plan A6 table 2.7a), ONCE for every store, over the in-transaction statements of one
// engine family (`WorkflowTx`: sql.ts for Postgres, MySQL, MariaDB and SQLite; mongo.ts for MongoDB). The path decides;
// the engine family only binds and runs the statements.
//
// A WORKFLOW STEP: every statement its own transaction, fenced by the `runs` row (R13: share-locked first, then the
// `steps` row), never by `attempt_epoch` and never at a FINAL ENDING (PL56j: a cancel that lands while a step runs lets
// its claim, adoption, stamps and output through; the run stops at its next top-level boundary). EXCEPT the output
// write, whose transaction takes the run's row `FOR UPDATE` and, when its write lands, moves `last_activity_at` (PL61b;
// no `run_changes` row: that update changes only `last_activity_at`).
//
// EVERY STATUS WRITE (row "a workflow's status", PL56a) is one conditional `UPDATE` of the run's row under that row
// `FOR UPDATE`, in the transaction of the row that makes it: `:seen = suspend_seq` read under the lock, `… AND kind =
// 'workflow' AND suspend_seq = :seen`; LEAVING A SUSPEND POINT first sets the wait of point `:seen` (if still `waiting`)
// `canceled` for a `canceled` write and `woken` for any other (PL56d); `suspended_count` holds the wait of the current
// point while it is `waiting` (a suspend adds it, leaving the point takes it off), and 1 while the status is `paused` (no
// wait row: nothing wakes it, a caller continues it), `org_run_counts` moved with it;
// `last_activity_at` moved; the feed LAST.
//
// A WORKFLOW CANCEL runs cancel's STEP 1 in its own transaction with the status write, and cancel's STEP 2 (the cascade
// with THE ENDING PACKAGE) right after the commit (cancel/paths.ts), as every cancel.
import { createHash } from 'node:crypto';
import { RunNotFoundError } from '../../errors.js';
import type { CancelTx } from '../cancel/paths.js';
import { cancelStep1In, flaggedOpen } from '../cancel/paths.js';
import type { LineageEngine } from '../lineage/paths.js';
import { birthIn, freeId } from '../lineage/paths.js';
import { ownerOfRow, startedByOfId } from '../admission/rules.js';
import { waitKindOf } from '../steps/rules.js';
import type { ExactTime } from '../time.js';
import { payloadText } from '../values.js';
import { SIGNAL, WF, restOf, stepOwnerOf, type StatusWrite } from './rules.js';
import type {
  AdoptWorkflowStepAnswer, AttemptRefusal, BeginWorkflowAnswer, BeginWorkflowInput, ClaimWorkflowStepAnswer, ForkFromStudioInput, ForkFromStudioResult, ForkWorkflowInput, ForkWorkflowResult,
  ListWorkflowRunsInput, PauseWorkflowAnswer, PauseWorkflowInput, SeenClaim, StepEntry, StepOutputAnswer, StepVerdict, SuspendWait, SuspendWorkflowAnswer, SuspendWorkflowInput, WorkflowRunList, WorkflowRunStatus, WorkflowStepOutputRow, WorkflowStepRow,
} from './types.js';
import type { WaitKind } from '../steps/types.js';
import type { ByCall, RunCall } from '../admission/types.js';

/** A workflow run's row as the domain's statements read it. */
export interface WfRun {
  readonly kind: string | null;
  readonly wfStatus: string | null;
  readonly wfStepId: string | null;
  readonly suspendSeq: number;
  readonly canceled: boolean;
  readonly cancelReason: unknown;
  /** `admitted_at` is set: the run has started (a record opened ahead of its work has not, `pending`). */
  readonly admitted: boolean;
  /** The run's own outcome (`running`, `completed`, `failed`, `canceled`, or null). */
  readonly outcome: string | null;
  /** The run it was forked from, or null. */
  readonly forkedFrom: string | null;
  /** The hold of the call that executes it, or null; undefined where the row's holder is a detached executor's record. */
  readonly call: string | null | undefined;
}
/** Whether another call took the run over from the one that writes (admission `ByCall`). */
const takenFrom = (run: WfRun, by: ByCall | undefined): boolean => by !== undefined && run.call !== undefined && run.call !== by.holdId;

/**
 * A COMPLETED run: its own outcome `completed`, or the status `completed` (written before the ending by a caller that
 * writes the ending itself). Final: no cancel rewrites it — a cancel door answers false and writes nothing, and a
 * boundary that finds a cancel flag written after it replays the recorded result.
 */
export const completedRun = (run: WfRun): boolean => run.outcome === 'completed' || run.wfStatus === 'completed';

/**
 * A run that has ENDED and that nobody runs: `completed` (above), or `failed` — a failed run that is run again is a new
 * attempt recorded `running` at its entry (the admission), so a `failed` outcome is an ending nobody is running. A
 * cancel never rewrites one: the cancel doors answer that the run had already ended and write nothing.
 */
const endedRun = (run: WfRun): boolean => completedRun(run) || run.outcome === 'failed';

/** A source step a fork copies (`kind = 'workflow'`, `payload` NOT NULL). */
export interface SourceStep { readonly stepKey: string; readonly fallbackStepKey: string | null; readonly attempts: number }

/** The in-transaction statements of one engine family, for one organization. */
export interface WorkflowTx {
  /** The run's row, `shared` (a plain read on MongoDB) or `exclusive` (`FOR UPDATE`; MongoDB its fence written). */
  run(runId: string, mode: 'shared' | 'exclusive'): Promise<WfRun | undefined>;
  /** The call that executes the run: written where none is, or in the place of `over`; a run with a final ending takes none. */
  takeCall(runId: string, c: RunCall): Promise<boolean>;
  /** Why it was not written: the call there, the run's ending, or no such workflow run. */
  callOn(runId: string): Promise<{ readonly outcome: 'no-run' | 'ended' } | { readonly outcome: 'held'; readonly holder: { readonly processId?: string; readonly holdId: string } }>;
  leaveCall(runId: string, holdId: string): Promise<boolean>;
  /** The step's row (exclusive: `FOR UPDATE`). */
  step(runId: string, stepKey: string): Promise<WorkflowStepRow | undefined>;
  /** THE FIRST-WINS INSERT of a step row (`kind = 'workflow'`, `claim_started_at = created_at = STORE_NOW()`). */
  insertStep(runId: string, stepKey: string, v: { readonly state: 'succeeded' | 'running' | 'released'; readonly payload?: unknown; readonly attempts: number; readonly claimTtlMs?: number }): Promise<'inserted' | 'existed'>;
  /** `payload = :out, state = 'succeeded' WHERE <key> AND payload IS NULL` (and the unresolved guard when `claimTtlMs` is given). */
  setOutput(runId: string, stepKey: string, payload: unknown, guardTtlMs?: number): Promise<boolean>;
  /** `UPDATE runs SET last_activity_at = STORE_NOW()` (no feed: only `last_activity_at` changes). */
  touch(runId: string): Promise<void>;
  /** ADOPT: `state = 'running', claim_started_at = STORE_NOW() WHERE <key> AND state = :seen AND claim_started_at = :seen AND payload IS NULL`. */
  adopt(runId: string, stepKey: string, seen: SeenClaim, claimTtlMs?: number): Promise<boolean>;
  /** THE CLAIM'S LIFE: `claim_started_at = STORE_NOW() WHERE <key> AND state = 'running' AND claim_started_at = :mine`; the new start. */
  renew(runId: string, stepKey: string, mine: ExactTime): Promise<ExactTime | undefined>;
  /** THE STAMPS: `state = :stamp WHERE <key> AND state = 'running' AND claim_started_at = :mine`. */
  stamp(runId: string, stepKey: string, stamp: 'released' | 'failed', mine: ExactTime): Promise<boolean>;
  /** THE COUNTER: an inserted row (`released`, `attempts = 1`) or `attempts + 1`; the count after it. With `mine`, only over that claim (else undefined). */
  addAttempt(runId: string, stepKey: string, mine?: ExactTime): Promise<number | undefined>;
  /** THE FALLBACK MARKER: `fallback_step_key = :fb WHERE <key>`. With `mine`, only over that claim. */
  setFallback(runId: string, stepKey: string, fallbackStepKey: string, mine?: ExactTime): Promise<boolean>;
  /** The verdict "never fired": `state = 'released', attempts = 0 WHERE <key> AND <guard>`. */
  releaseUnresolved(runId: string, stepKey: string, claimTtlMs: number): Promise<boolean>;
  /** A resume payload: the wait's `resume_payload`, LAST WRITE WINS; an absent wait inserted `ahead`. */
  putResume(runId: string, waitKey: string, payload: unknown): Promise<void>;
  /** A wait's stored resume payload, read under the run's lock (undefined when it has none), and whether it was answered AGAIN (`againKey`). One read. */
  answer(runId: string, waitKey: string): Promise<{ readonly given?: { readonly payload: unknown }; readonly again: boolean }>;
  /** Takes the "answered again" of these waits away. */
  dropAgain(runId: string, waitKeys: readonly string[]): Promise<void>;
  /** The suspend's wait: `waiting` with its point, kind and due time, `resume_payload` left as it is. */
  upsertWait(runId: string, w: { readonly waitKey: string; readonly stepId: string; readonly reason: unknown; readonly waitKind: WaitKind; readonly wakeAtMs: number | null; readonly suspendSeq: number }): Promise<void>;
  /** LEAVING A SUSPEND POINT: the wait of point `seen`, if still `waiting`, set `to`; how many waits it moved. */
  leavePoint(runId: string, seenSeq: number, to: 'canceled' | 'woken'): Promise<number>;
  /** THE SUSPENSION in the run's status: `suspended_count` moved by `by` (never below 0), the status count and `listed` with it. */
  suspension(runId: string, by: number): Promise<void>;
  /** THE STATUS WRITE (conditional on `kind = 'workflow' AND suspend_seq = :seen`); true when it matched. */
  writeStatus(runId: string, seenSeq: number, w: StatusWrite, by: ByCall | undefined): Promise<boolean>;
  /**
   * THE RUN'S ENDING `completed` (R5), in the status write's transaction, after the run's row lock: over a run neither
   * canceled nor already completed, the outcome with `ended_at`, then THE ENDING'S TAIL (endings' `endingTailIn`: the
   * executor's record, the ending's counts, the status count, the feed LAST), as an agent run's completion. False when
   * it wrote no ending (the caller writes the feed).
   */
  complete(runId: string, by: ByCall | undefined): Promise<boolean>;
  /** The stored `cancel_reason` (free JSON), read under the run's lock. */
  cancelReason(runId: string): Promise<unknown>;
  feed(runId: string): Promise<void>;
  /** One source step upserted under the fork, the copy overwriting (`state = 'succeeded'`, new claim columns). */
  copyStep(sourceRunId: string, row: SourceStep, dstRunId: string): Promise<void>;
}

/** The plain reads and the transactions of one engine family, for one organization. */
export interface WorkflowEngine {
  run(runId: string): Promise<WfRun | undefined>;
  step(runId: string, stepKey: string): Promise<WorkflowStepRow | undefined>;
  /** The step's row and the run's cancel (absent for a run that had completed first), in ONE read. */
  entry(runId: string, stepKey: string, by: ByCall | undefined): Promise<StepEntry>;
  resume(runId: string, waitKey: string): Promise<{ readonly payload: unknown } | undefined>;
  status(runId: string): Promise<WorkflowRunStatus | undefined>;
  list(i: ListWorkflowRunsInput): Promise<WorkflowRunList>;
  /** Today's workflow records of a run with no status: a `steps` row of kind `workflow`, a wait (any state; `notAhead`: one not `ahead`), `wf_input_hash`. */
  records(runId: string): Promise<{ readonly steps: boolean; readonly waits: boolean; readonly waitsNotAhead: boolean; readonly inputHash: boolean }>;
  /** A run's `steps` rows of kind `workflow` with an output, in the order they were written (`claim_started_at`, then key). */
  outputs(runId: string): Promise<WorkflowStepOutputRow[]>;
  /** The source's `steps` rows of kind `workflow` with an output. */
  sourceSteps(runId: string): Promise<SourceStep[]>;
  /** Whether any of these keys has an output under the run. */
  hasOutput(runId: string, stepKeys: readonly string[]): Promise<boolean>;
  tx<T>(label: string, fn: (t: WorkflowTx, c: CancelTx) => Promise<T>): Promise<T>;
}

/** What a path needs beside its engine: the lineage engine (the births) and the cancel's STEP 2 after a commit. */
export interface WorkflowDeps {
  readonly lineage: LineageEngine;
  cascade(runId: string): Promise<void>;
  /** Whether the run FAILED and left something open at it or under it (cancel's `openUnderPath`): a cancel then gives it up for good. */
  openUnder(runId: string): Promise<boolean>;
}

// ── a workflow step ─────────────────────────────────────────────────────────────────────────────

/** (2) A PLAIN STEP's output: the run's row `FOR UPDATE`, the first-wins insert, else the update over `payload IS NULL`. */
export function writeOutputPath(e: WorkflowEngine, runId: string, stepKey: string, output: unknown): Promise<StepOutputAnswer> {
  return e.tx('workflow.stepOutput', async (t): Promise<StepOutputAnswer> => {
    if (!(await t.run(runId, 'exclusive'))) return { outcome: 'no-run' };
    let wrote = (await t.insertStep(runId, stepKey, { state: 'succeeded', payload: output, attempts: 0 })) === 'inserted';
    if (!wrote) wrote = await t.setOutput(runId, stepKey, output);
    if (!wrote) return { outcome: 'lost', output: (await t.step(runId, stepKey))?.output?.value };
    await t.touch(runId);
    return { outcome: 'written' };
  });
}

/** (3) THE CLAIM BEFORE THE BODY: one first-wins insert; 0 rows → what the row says. */
export function claimPath(e: WorkflowEngine, runId: string, stepKey: string, claimTtlMs: number, by?: ByCall): Promise<ClaimWorkflowStepAnswer> {
  return e.tx('workflow.claimStep', async (t): Promise<ClaimWorkflowStepAnswer> => {
    const run = await t.run(runId, 'shared');
    if (!run) return { outcome: 'no-run' };
    if (run.canceled && !completedRun(run)) return { outcome: 'canceled', reason: run.cancelReason };
    if (takenFrom(run, by)) return { outcome: 'taken' };
    if ((await t.insertStep(runId, stepKey, { state: 'running', attempts: 0, claimTtlMs })) === 'inserted') return { outcome: 'claimed' };
    const row = (await t.step(runId, stepKey))!;
    if (row.output) return { outcome: 'answered', output: row.output.value };
    const seen: SeenClaim = { state: row.state, claimStartedAt: row.claimStartedAt };
    if (row.state === 'released') return { outcome: 'released', seen };
    // By the life its holder gave it: another caller's shorter one does not make a body that still runs a cut-off one.
    if (row.state === 'running' && row.ageMs < (row.claimTtlMs ?? claimTtlMs)) return { outcome: 'in-flight', ageMs: row.ageMs };
    return { outcome: 'unresolved', seen, ageMs: row.ageMs };
  });
}

/**
 * (3) ADOPT: the compare-and-set on what the claim saw, and THE RUN'S CANCEL IN ITS TRANSACTION. Much time may have passed since the
 * step's entry read the cancel (`recover()` asked the other system): a run canceled meanwhile runs no body. The run's row is
 * taken for writing, so a cancel either comes first and is seen here, or comes after the claim was adopted.
 */
export function adoptPath(e: WorkflowEngine, runId: string, stepKey: string, seen: SeenClaim, claimTtlMs?: number, by?: ByCall): Promise<AdoptWorkflowStepAnswer> {
  return e.tx('workflow.adoptStep', async (t): Promise<AdoptWorkflowStepAnswer> => {
    const run = await t.run(runId, 'exclusive');
    if (!run) return { outcome: 'moved' };
    if (run.canceled && !completedRun(run)) return { outcome: 'canceled', reason: run.cancelReason };
    if (takenFrom(run, by)) return { outcome: 'taken' };
    return { outcome: (await t.adopt(runId, stepKey, seen, claimTtlMs)) ? 'adopted' : 'moved' };
  });
}

/** The statements of a step that take the run's row shared first (R13). */
export function sharedStepPath<T>(e: WorkflowEngine, label: string, runId: string, none: T, fn: (t: WorkflowTx) => Promise<T>): Promise<T> {
  return e.tx(label, async (t) => ((await t.run(runId, 'shared')) ? fn(t) : none));
}

/**
 * BETWEEN TWO ATTEMPTS, AND BEFORE A FALLBACK: the run's cancel and the call on it are read with the write (one read of the run's
 * row, which the write takes anyway). A call that was judged gone writes nothing on the row the next one works on.
 */
export function attemptPath<T>(e: WorkflowEngine, label: string, runId: string, by: ByCall | undefined, none: T, fn: (t: WorkflowTx) => Promise<T | undefined>): Promise<T | AttemptRefusal> {
  return e.tx(label, async (t): Promise<T | AttemptRefusal> => {
    const run = await t.run(runId, 'shared');
    if (!run) return none;
    if (run.canceled && !completedRun(run)) return { outcome: 'canceled', reason: run.cancelReason };
    if (takenFrom(run, by)) return { outcome: 'taken' };
    return (await fn(t)) ?? { outcome: 'moved' };
  });
}

/** "resolve a workflow step by hand": each verdict its own transaction, GUARDED to a step in the unresolved state. */
export function resolvePath(e: WorkflowEngine, runId: string, stepKey: string, claimTtlMs: number, verdict: StepVerdict): Promise<boolean> {
  if (verdict.kind === 'landed') {
    return e.tx('workflow.resolveStep', async (t) => {
      if (!(await t.run(runId, 'exclusive'))) return false;
      if (!(await t.setOutput(runId, stepKey, verdict.output, claimTtlMs))) return false;
      await t.touch(runId);
      return true;
    });
  }
  return sharedStepPath(e, 'workflow.resolveStep', runId, false, (t) => t.releaseUnresolved(runId, stepKey, claimTtlMs));
}

// ── the status, the suspend, the cancels ───────────────────────────────────────────────────────

/**
 * THE STATUS WRITE under the run's lock (LEAVING A SUSPEND POINT first, the feed LAST); false when not a workflow run.
 * ONE SOURCE OF TRUTH for the run's status: the wait of the point it leaves (still `waiting`) comes off `suspended_count`,
 * and a suspend's new wait (`enters`, written by the caller in this transaction) goes on it, in this transaction.
 */
async function statusIn(t: WorkflowTx, runId: string, run: WfRun, w: StatusWrite, by: ByCall | undefined, enters = 0): Promise<boolean> {
  if (run.kind !== 'workflow') return false;
  const left = run.wfStatus === 'suspended' ? await t.leavePoint(runId, run.suspendSeq, w.status === 'canceled' ? 'canceled' : 'woken') : run.wfStatus === 'paused' ? 1 : 0;
  if (!(await t.writeStatus(runId, run.suspendSeq, w, by))) throw new TypeError('@gnldev/durable: the run row changed under its lock');
  await t.suspension(runId, enters - left);
  // `completed` is the run's ending too: its outcome and its counts in this transaction (the tail writes the feed LAST).
  if (w.status === 'completed' && (await t.complete(runId, by))) return true;
  await t.feed(runId);
  return true;
}

/**
 * AN ANSWER GIVEN WHILE ANOTHER CALL EXECUTES THE RUN: the payload, and, where the wait had one already, that it was answered again. A step
 * that asked with "no" in hand and is told "no" once more has a new answer, which its payload alone does not show. Kept as a wait's
 * payload that came ahead, under a key of the engine's own (`againKey`), until the suspend uses it up or the caller enters the run
 * itself (`dropAgain`). The run's row is taken for writing: a suspend either finds it or comes first.
 */
export function answerAgainPath(e: WorkflowEngine, runId: string, waitKey: string, payload: unknown): Promise<'written' | 'no-run'> {
  return e.tx('workflow.putResumePayload', async (t) => {
    if (!(await t.run(runId, 'exclusive'))) return 'no-run';
    const { given } = await t.answer(runId, waitKey);
    await t.putResume(runId, waitKey, payload);
    if (given !== undefined) await t.putResume(runId, againKey(waitKey), true);
    return 'written';
  });
}
/** The key that says wait `waitKey` was answered again (a digest: a wait's own key may be as long as a key can be). */
export const againKey = (waitKey: string): string => `gnl:answered-again:${createHash('sha256').update(waitKey).digest('hex')}`;

/**
 * Whether one of the waits was answered while the run still worked: a resume payload other than the one its step read, the same one
 * given again (`answerAgainPath`; it is used up here), or a
 * person's verdict on the side-effect step it asks about. Read under the run's row lock, which both answers' writes take
 * (on MongoDB they write the document this suspend reads for writing), so an answer is either seen here or comes after the suspend.
 */
async function answeredMeanwhile(t: WorkflowTx, runId: string, waits: readonly SuspendWait[]): Promise<boolean> {
  for (const w of waits) {
    if (w.asked !== undefined) {
      const { given, again } = await t.answer(runId, w.waitKey);
      if (again) { await t.dropAgain(runId, [w.waitKey]); return true; }
      if (given !== undefined && (w.asked === null || payloadText(given.payload) !== payloadText(w.asked.payload))) return true;
    }
    if (w.stepKey !== undefined) {
      const row = await t.step(runId, w.stepKey);
      if (row !== undefined && (row.output !== undefined || row.state === 'released')) return true;
    }
  }
  return false;
}

/**
 * (3) THE SUSPEND: ONE transaction, the run's row `FOR UPDATE` at its start; its failure throws. A run that was canceled or
 * had completed keeps its ending, and one whose wait was answered meanwhile goes on: nothing is written, and the answer says so.
 */
export async function suspendPath(e: WorkflowEngine, i: SuspendWorkflowInput): Promise<SuspendWorkflowAnswer> {
  const seen = new Set<string>();
  const waits = (i.waits?.length ? i.waits : [{ waitKey: i.waitKey, reason: i.reason }]).filter((w) => !seen.has(w.waitKey) && seen.add(w.waitKey));
  return e.tx('workflow.suspend', async (t): Promise<SuspendWorkflowAnswer> => {
    const run = await t.run(i.runId, 'exclusive');
    if (!run || run.kind !== 'workflow') throw new RunNotFoundError(i.runId);
    if (completedRun(run)) return { outcome: 'completed' };
    if (run.canceled || run.outcome === 'canceled') return { outcome: 'canceled', reason: run.cancelReason };
    if (takenFrom(run, i.by)) return { outcome: 'taken' };
    if (await answeredMeanwhile(t, i.runId, waits)) return { outcome: 'answered' };
    const seq = run.suspendSeq + 1;
    // The new point's waits (written below, `waiting`) count in the run's status from this transaction on.
    await statusIn(t, i.runId, run, { status: 'suspended', stepId: i.stepId, suspends: true, ...(i.workflowName !== undefined ? { workflowName: i.workflowName } : {}) }, i.by, waits.length);
    for (const w of waits) {
      const kind = waitKindOf(w.reason);
      const until = (w.reason as { untilMs?: unknown } | null | undefined)?.untilMs;
      // A WAIT THAT CAME AHEAD becomes `waiting` with its payload kept (the upsert leaves `resume_payload`).
      await t.upsertWait(i.runId, { waitKey: w.waitKey, stepId: i.stepId, reason: w.reason, waitKind: kind, wakeAtMs: kind === 'time' && typeof until === 'number' && Number.isFinite(until) ? Math.trunc(until) : null, suspendSeq: seq });
    }
    return { suspendSeq: seq };
  });
}

/**
 * THE PAUSE: ONE transaction, the run's row `FOR UPDATE` at its start; its failure throws. A run that has ended is not
 * rewritten, and a suspend point this call did not go past is not left (its timer would never fire again).
 */
export function pausePath(e: WorkflowEngine, i: PauseWorkflowInput): Promise<PauseWorkflowAnswer> {
  return e.tx('workflow.pause', async (t): Promise<PauseWorkflowAnswer> => {
    const run = await t.run(i.runId, 'exclusive');
    if (!run || run.kind !== 'workflow') throw new RunNotFoundError(i.runId);
    if (completedRun(run)) return { outcome: 'completed' };
    if (run.canceled || run.outcome === 'canceled') return { outcome: 'canceled' };
    if (takenFrom(run, i.by)) return { outcome: 'taken' };
    if (run.wfStatus === 'suspended' && !i.passed.includes(run.wfStepId ?? '')) return { outcome: 'suspended' };
    await statusIn(t, i.runId, run, { status: 'paused', stepId: i.stepId, ...(i.workflowName !== undefined ? { workflowName: i.workflowName } : {}) }, i.by, 1);
    return { outcome: 'paused' };
  });
}

/** `completed` (`:1115`): `wf_step_id = NULL`, and the run's ending `completed` with its counts (`statusIn`). */
export function completePath(e: WorkflowEngine, runId: string, workflowName?: string, by?: ByCall): Promise<boolean> {
  return e.tx('workflow.complete', async (t, c) => {
    const run = await t.run(runId, 'exclusive');
    if (!run) return false;
    // A CANCELED RUN IS NEVER COMPLETED: a cancel that landed while the last step ran (its output let through, PL56j)
    // is the run's final ending; the status says `canceled`, never `completed`, written as the boundary's cancel is,
    // at this boundary: no step would have run next, so `wf_step_id = NULL`. The caller reads that status (false). A flag
    // whose run has no recorded ending gets it here too (`flaggedOpen`); its cascade is the cancel's that wrote the flag,
    // or the maintenance pass's.
    if (run.canceled && !completedRun(run)) {
      const open = flaggedOpen(run);
      if (open) await cancelStep1In(c, runId, SIGNAL, 'caller');
      await statusIn(t, runId, open ? (await t.run(runId, 'exclusive'))! : run, { status: 'canceled', stepId: null, ...(workflowName !== undefined ? { workflowName } : {}) }, by);
      return false;
    }
    return statusIn(t, runId, run, { status: 'completed', stepId: null, ...(workflowName !== undefined ? { workflowName } : {}) }, by);
  });
}

/**
 * (2) THE IN-RUN CANCEL at a top-level boundary; the cancel's STEP 2 after the commit when this call wrote the flag or the ending. A
 * run that has COMPLETED is never rewritten by it (a cancel flag written after its ending, by a general cancel, is
 * stray): nothing is written and the answer is `{ ended: 'completed' }` — the caller replays the recorded result.
 */
export async function boundaryCancelPath(e: WorkflowEngine, deps: WorkflowDeps, runId: string, stepId: string, workflowName?: string, by?: ByCall): Promise<{ reason: unknown } | { ended: 'completed' }> {
  const out = await e.tx('workflow.cancelAtBoundary', async (t, c) => {
    const run = await t.run(runId, 'exclusive');
    if (!run || run.kind !== 'workflow') throw new RunNotFoundError(runId);
    if (completedRun(run)) return { ended: 'completed' as const };
    // A CANCELED RUN WHOSE OUTCOME IS `failed` (a failed child its parent's cancel reached, a flag an older version wrote)
    // had ended before this call: the answer is the cancel, the row stays as it is. A status still `suspended` (it failed
    // after a suspend) is the exception: the waker and the inbox read it as waiting, so it leaves that point below.
    if (run.canceled && run.outcome === 'failed' && run.wfStatus !== 'suspended') {
      if (by) await t.leaveCall(runId, by.holdId);
      return { canceledHere: false, reason: run.cancelReason };
    }
    // The signal with no flag: STEP 1 first, `canceled_by = 'caller'`, `cancel_reason = "signal"`. A flag over a run with no
    // recorded ending (`flaggedOpen`: an older version's row): STEP 1 too, which keeps that flag and writes the ending it
    // lacks, so the row says `canceled` as the answer does. A cancel that ended its run is not asked again.
    const step1 = !run.canceled || flaggedOpen(run) ? await cancelStep1In(c, runId, SIGNAL, 'caller') : undefined;
    const now = (await t.run(runId, 'exclusive'))!;
    await statusIn(t, runId, now, { status: 'canceled', stepId, signalReason: true, ...(workflowName !== undefined ? { workflowName } : {}) }, by);
    return { canceledHere: step1 !== undefined && (step1.flagged || step1.ended), reason: await t.cancelReason(runId) };
  });
  if ('ended' in out) return out;
  if (out.canceledHere) await deps.cascade(runId);
  return { reason: out.reason ?? SIGNAL };
}

/**
 * STEP 1 of cancel with the status `canceled` (`wf_step_id` kept) under the run's lock; false when the run had ENDED
 * (`endedRun`: completed or failed, read in this transaction): nothing written. `open`: a failed one that left something open
 * (`WorkflowDeps.openUnder`) is canceled, its error kept.
 */
async function cancelIn(t: WorkflowTx, c: CancelTx, runId: string, reason: unknown, open: boolean): Promise<boolean> {
  const run = await t.run(runId, 'exclusive');
  if (!run || run.kind !== 'workflow') throw new RunNotFoundError(runId);
  if (endedRun(run) && (completedRun(run) || !open)) return false;
  // A SECOND CANCEL overwrites `canceled_at` and `cancel_reason` (PL56j, §4.1's one exception to first wins).
  await cancelStep1In(c, runId, reason, 'caller', true, open);
  await statusIn(t, runId, (await t.run(runId, 'exclusive'))!, { status: 'canceled', stepId: 'keep' }, undefined);
  return true;
}

/**
 * (4) `cancelWorkflowRun`: KIND first (absent, another kind → `RunNotFoundError`). A run with no status is a workflow
 * run when it has started (`admitted`: executing before its first suspend, or ended — answered by `cancelIn`), or has
 * one of today's records (a step, a wait, an input fingerprint). An admitted run whose outcome is NULL (one admitted by
 * an earlier version through the registry door, which wrote no `running`) has no recorded ending and is canceled.
 */
export async function cancelPath(e: WorkflowEngine, deps: WorkflowDeps, runId: string, reason: unknown): Promise<boolean> {
  const run = await e.run(runId);
  if (!run || run.kind !== 'workflow') throw new RunNotFoundError(runId);
  if (run.wfStatus === null && !run.canceled && !run.admitted) {
    const r = await e.records(runId);
    if (!r.steps && !r.waits && !r.inputHash) throw new RunNotFoundError(runId);
  }
  const open = run.outcome === 'failed' && await deps.openUnder(runId);
  const done = await e.tx('workflow.cancelRun', (t, c) => cancelIn(t, c, runId, reason, open));
  if (done) await deps.cascade(runId);
  return done;
}

/** Studio's cancel door: VISIBILITY (a status, a started run, or a wait not `ahead`), then the same cancel with no reason. */
export async function studioCancelPath(e: WorkflowEngine, deps: WorkflowDeps, runId: string): Promise<{ outcome: 'not-found' } | { outcome: 'done'; cancelled: boolean }> {
  const run = await e.run(runId);
  if (!run || run.kind !== 'workflow' || (run.wfStatus === null && !run.admitted && !(await e.records(runId)).waitsNotAhead)) return { outcome: 'not-found' };
  const open = run.outcome === 'failed' && await deps.openUnder(runId);
  const done = await e.tx('workflow.cancelFromStudio', (t, c) => cancelIn(t, c, runId, undefined, open));
  if (done) await deps.cascade(runId);
  return { outcome: 'done', cancelled: done };
}

// ── births and forks ───────────────────────────────────────────────────────────────────────────

/**
 * THE ENTRY of a stand-alone workflow: the run starts here, so its row is ADMITTED in the transaction that makes it (a
 * birth of kind `workflow`, admitted, with its input digest), or — a record opened ahead of it (a fire, a fork) — admitted
 * in its own transaction; a run already admitted is entered as it is. A CANCELED RUN is not entered: nothing is written.
 */
export async function beginPath(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, i: BeginWorkflowInput & { inputHash?: Buffer }): Promise<BeginWorkflowAnswer> {
  const run = await e.run(i.runId);
  if (run) {
    if ((run.canceled || run.outcome === 'canceled') && !completedRun(run)) return { outcome: 'canceled', reason: run.cancelReason };
    if (!run.admitted) await deps.lineage.tx('workflow.beginRun', async (t) => { if (await t.admitBirth(i.runId, 'workflow')) await t.feed(i.runId); });
    return { outcome: 'existed' };
  }
  if (i.gate) await i.gate(i.runId);
  const out = await deps.lineage.tx('workflow.beginRun', (t) => birthIn(t, orgId, i.runId, {
    kind: 'workflow', startedBy: startedByOfId(i.runId), entityName: null, parentRunId: null, requestRootId: i.runId, familyRootId: i.runId, threadId: null,
    owner: i.caller, ownerRecorded: true, admitted: true,
  }, i.inputHash ? () => t.insertBirthDetails(i.runId, i.inputHash!) : undefined));
  return { outcome: out };
}

/** (3) THE COPY: each kept source step its own transaction, the fork's row share-locked first; the kept ids copied. */
async function copyPath(e: WorkflowEngine, sourceRunId: string, dstRunId: string, order: readonly string[], kept: readonly string[]): Promise<{ rows: number; ids: string[] }> {
  const ids = new Set(order);
  const keep = new Set(kept);
  const rows = (await e.sourceSteps(sourceRunId)).filter((r) => {
    const rest = restOf(r.stepKey);
    return rest !== undefined && keep.has(stepOwnerOf(rest, ids) as string);
  });
  for (const r of rows) {
    await e.tx('workflow.forkCopy', async (t) => {
      // A deletion of the fork between its birth and the copy's last write refuses the fork (`settle`).
      const dst = await t.run(dstRunId, 'shared');
      if (!dst) throw new RunNotFoundError(dstRunId);
      refuseStarted(dstRunId, dst);
      await t.copyStep(sourceRunId, r, dstRunId);
    });
  }
  const copied = new Set(rows.map((r) => r.stepKey));
  return { rows: rows.length, ids: kept.filter((id) => copied.has(`${WF}${id}`)) };
}

/** A run id that already names another run cannot be forked into: two histories would be merged. */
export class ForkDestinationError extends Error {
  override readonly name = 'ForkDestinationError';
}

/**
 * A run that has STARTED is no fork's destination, though it holds no status and no step output yet (it may be inside its
 * first step): the source's steps would be its own from then on. Asked under the row's lock in each transaction that writes
 * the fork; an entry admits the row under the same lock. A fork that crashed halfway was never admitted, so it is forked again.
 */
function refuseStarted(runId: string, dst: WfRun): void {
  if (dst.admitted) throw new ForkDestinationError(`@gnldev/durable: forkWorkflowRun: destination run '${runId}' has already started; fork into a fresh runId.`);
}

/** The destination is what this same fork left when it crashed: born of the same source, never started, and holding no step but those kept now. It is gone on with. */
async function halfForked(e: WorkflowEngine, dst: WfRun | undefined, i: { readonly sourceRunId: string; readonly dstRunId: string; readonly order: readonly string[]; readonly kept: readonly string[] }): Promise<boolean> {
  if (!dst || dst.admitted || dst.forkedFrom !== i.sourceRunId) return false;
  const ids = new Set(i.order);
  const keep = new Set(i.kept);
  return (await e.outputs(i.dstRunId)).every((r) => { const rest = restOf(r.stepKey); return rest !== undefined && keep.has(stepOwnerOf(rest, ids) as string); });
}

/**
 * THE FORK, one for every door: THE DESTINATION'S CHECKS, THE BIRTH, THE COPY, THE STATUS LAST. The status is what puts
 * the fork in the lists: a fork with none was a run no reader could find until it ran.
 */
async function forkInto(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, src: NonNullable<Awaited<ReturnType<WorkflowDeps['lineage']['source']>>>, i: {
  readonly sourceRunId: string; readonly dstRunId: string; readonly entityName: string | null; readonly order: readonly string[]; readonly kept: readonly string[];
  /** The step the fork runs from; absent: every step was kept. */
  readonly fromStepId: string | undefined; readonly gate?: (runId: string) => Promise<void>;
}): Promise<{ rows: number; ids: string[] }> {
  const dst = await e.run(i.dstRunId);
  if (dst && dst.kind !== 'workflow') throw new ForkDestinationError(`@gnldev/durable: forkWorkflowRun: run '${i.dstRunId}' exists and is not a workflow run; nothing was written.`);
  if (dst?.wfStatus != null || (await e.hasOutput(i.dstRunId, i.order.map((id) => `${WF}${id}`)) && !(await halfForked(e, dst, i)))) {
    throw new ForkDestinationError(`@gnldev/durable: forkWorkflowRun: destination run '${i.dstRunId}' already holds workflow state; fork into a fresh runId.`);
  }
  if (dst) refuseStarted(i.dstRunId, dst);
  if (i.gate) await i.gate(i.dstRunId);
  const owner = ownerOfRow(orgId, src.ownerKind, src.subjectId);
  await deps.lineage.tx('workflow.forkBirth', (t) => birthIn(t, orgId, i.dstRunId, {
    kind: 'workflow', startedBy: 'fork', entityName: i.entityName, parentRunId: null, requestRootId: i.dstRunId, familyRootId: i.dstRunId, threadId: null, owner,
    forkedFrom: i.sourceRunId, ownerRecorded: !(src.hasDetails && !src.ownerRecorded),
  }));
  const copied = await copyPath(e, i.sourceRunId, i.dstRunId, i.order, i.kept);
  // THE STATUS, LAST: a fork that crashed inside the birth or the copy has no status and can be forked again into the same id.
  await e.tx('workflow.forkStatus', async (t) => {
    const run = await t.run(i.dstRunId, 'exclusive');
    if (!run) throw new RunNotFoundError(i.dstRunId);
    refuseStarted(i.dstRunId, run);
    await statusIn(t, i.dstRunId, run, { status: 'forked', stepId: null, ...(i.fromStepId !== undefined ? { forkedFromStepId: i.fromStepId } : {}) }, undefined);
  });
  return copied;
}

/** "fork a workflow run" (`forkWorkflowRun`): the steps before `fromStepId` kept. */
export async function forkPath(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, i: ForkWorkflowInput): Promise<ForkWorkflowResult> {
  const at = i.topLevelStepIds.indexOf(i.fromStepId);
  if (at < 0) throw new Error(`@gnldev/durable: forkWorkflowRun: '${i.fromStepId}' is not a top-level step of the workflow (${i.topLevelStepIds.join(', ')}).`);
  const src = await deps.lineage.source(i.sourceRunId);
  if (!src) throw new Error(`@gnldev/durable: run '${i.sourceRunId}' does not exist — nothing to derive '${i.dstRunId}' from.`);
  if (src.kind !== 'workflow') throw new Error(`@gnldev/durable: forkWorkflowRun: run '${i.sourceRunId}' is not a workflow run; nothing was written.`);
  const { ids } = await forkInto(e, deps, orgId, src, {
    sourceRunId: i.sourceRunId, dstRunId: i.dstRunId, entityName: null, order: i.topLevelStepIds, kept: i.topLevelStepIds.slice(0, at), fromStepId: i.fromStepId, ...(i.gate ? { gate: i.gate } : {}),
  });
  return { dstRunId: i.dstRunId, copiedSteps: ids };
}

/** "fork a workflow run from Studio": the source (another kind is absent), an id picked when none is given, the workflow's name recorded; then the one fork. */
export async function studioForkPath(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, i: ForkFromStudioInput): Promise<ForkFromStudioResult> {
  const src = await deps.lineage.source(i.sourceRunId);
  if (!src || src.kind !== 'workflow') return { outcome: 'not-found' };
  const newRunId = i.newRunId ?? await freeId(deps.lineage, i.candidates, 'the fork door');
  const kept = new Set(i.keptStepIds);
  const { rows } = await forkInto(e, deps, orgId, src, {
    sourceRunId: i.sourceRunId, dstRunId: newRunId, entityName: i.workflowName, order: i.topLevelStepIds, kept: i.keptStepIds,
    fromStepId: i.topLevelStepIds.find((id) => !kept.has(id)), ...(i.gate ? { gate: i.gate } : {}),
  });
  return { outcome: 'forked', newRunId, copied: rows };
}

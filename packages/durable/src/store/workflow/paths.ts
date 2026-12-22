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
// point while it is `waiting` (a suspend adds it, leaving the point takes it off), `org_run_counts` moved with it;
// `last_activity_at` moved; the feed LAST.
//
// A WORKFLOW CANCEL runs cancel's STEP 1 in its own transaction with the status write, and cancel's STEP 2 (the cascade
// with THE ENDING PACKAGE) right after the commit (cancel/paths.ts), as every cancel.
import { RunNotFoundError } from '../../errors.js';
import type { CancelTx } from '../cancel/paths.js';
import { cancelStep1In } from '../cancel/paths.js';
import type { LineageEngine } from '../lineage/paths.js';
import { birthIn, freeId } from '../lineage/paths.js';
import { ownerOfRow, startedByOfId } from '../admission/rules.js';
import { waitKindOf } from '../steps/rules.js';
import type { ExactTime } from '../time.js';
import { SIGNAL, WF, restOf, stepOwnerOf, type StatusWrite } from './rules.js';
import type {
  BeginWorkflowAnswer, BeginWorkflowInput, ClaimWorkflowStepAnswer, ForkFromStudioInput, ForkFromStudioResult, ForkWorkflowInput, ForkWorkflowResult,
  ListWorkflowRunsInput, SeenClaim, StepOutputAnswer, StepVerdict, SuspendWorkflowInput, WorkflowRunList, WorkflowRunStatus, WorkflowStepOutputRow, WorkflowStepRow,
} from './types.js';
import type { WaitKind } from '../steps/types.js';

/** A workflow run's row as the domain's statements read it. */
export interface WfRun {
  readonly kind: string | null;
  readonly wfStatus: string | null;
  readonly suspendSeq: number;
  readonly canceled: boolean;
  readonly cancelReason: unknown;
  /** `admitted_at` is set: the run has started (a record opened ahead of its work has not, `pending`). */
  readonly admitted: boolean;
}

/** A source step a fork copies (`kind = 'workflow'`, `payload` NOT NULL). */
export interface SourceStep { readonly stepKey: string; readonly fallbackStepKey: string | null; readonly attempts: number }

/** The in-transaction statements of one engine family, for one organization. */
export interface WorkflowTx {
  /** The run's row, `shared` (a plain read on MongoDB) or `exclusive` (`FOR UPDATE`; MongoDB its fence written). */
  run(runId: string, mode: 'shared' | 'exclusive'): Promise<WfRun | undefined>;
  /** The step's row (exclusive: `FOR UPDATE`). */
  step(runId: string, stepKey: string): Promise<WorkflowStepRow | undefined>;
  /** THE FIRST-WINS INSERT of a step row (`kind = 'workflow'`, `claim_started_at = created_at = STORE_NOW()`). */
  insertStep(runId: string, stepKey: string, v: { readonly state: 'succeeded' | 'running' | 'released'; readonly payload?: unknown; readonly attempts: number }): Promise<'inserted' | 'existed'>;
  /** `payload = :out, state = 'succeeded' WHERE <key> AND payload IS NULL` (and the unresolved guard when `claimTtlMs` is given). */
  setOutput(runId: string, stepKey: string, payload: unknown, guardTtlMs?: number): Promise<boolean>;
  /** `UPDATE runs SET last_activity_at = STORE_NOW()` (no feed: only `last_activity_at` changes). */
  touch(runId: string): Promise<void>;
  /** ADOPT: `state = 'running', claim_started_at = STORE_NOW() WHERE <key> AND state = :seen AND claim_started_at = :seen AND payload IS NULL`. */
  adopt(runId: string, stepKey: string, seen: SeenClaim): Promise<boolean>;
  /** THE STAMPS: `state = :stamp WHERE <key> AND state = 'running' AND claim_started_at = :mine`. */
  stamp(runId: string, stepKey: string, stamp: 'released' | 'failed', mine: ExactTime): Promise<boolean>;
  /** THE COUNTER: an inserted row (`released`, `attempts = 1`) or `attempts + 1`; the count after it. */
  addAttempt(runId: string, stepKey: string): Promise<number>;
  /** THE FALLBACK MARKER: `fallback_step_key = :fb WHERE <key>`. */
  setFallback(runId: string, stepKey: string, fallbackStepKey: string): Promise<boolean>;
  /** The verdict "never fired": `state = 'released' WHERE <key> AND <guard>`. */
  releaseUnresolved(runId: string, stepKey: string, claimTtlMs: number): Promise<boolean>;
  /** A resume payload: the wait's `resume_payload`, LAST WRITE WINS; an absent wait inserted `ahead`. */
  putResume(runId: string, waitKey: string, payload: unknown): Promise<void>;
  /** The suspend's wait: `waiting` with its point, kind and due time, `resume_payload` left as it is. */
  upsertWait(runId: string, w: { readonly waitKey: string; readonly stepId: string; readonly reason: unknown; readonly waitKind: WaitKind; readonly wakeAtMs: number | null; readonly suspendSeq: number }): Promise<void>;
  /** LEAVING A SUSPEND POINT: the wait of point `seen`, if still `waiting`, set `to`; how many waits it moved. */
  leavePoint(runId: string, seenSeq: number, to: 'canceled' | 'woken'): Promise<number>;
  /** THE SUSPENSION in the run's status: `suspended_count` moved by `by` (never below 0), the status count and `listed` with it. */
  suspension(runId: string, by: number): Promise<void>;
  /** THE STATUS WRITE (conditional on `kind = 'workflow' AND suspend_seq = :seen`); true when it matched. */
  writeStatus(runId: string, seenSeq: number, w: StatusWrite): Promise<boolean>;
  /**
   * THE RUN'S ENDING `completed` (R5), in the status write's transaction, after the run's row lock: over a run neither
   * canceled nor already completed, the outcome with `ended_at`, then THE ENDING'S TAIL (endings' `endingTailIn`: the
   * executor's record, the ending's counts, the status count, the feed LAST), as an agent run's completion. False when
   * it wrote no ending (the caller writes the feed).
   */
  complete(runId: string): Promise<boolean>;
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
export function claimPath(e: WorkflowEngine, runId: string, stepKey: string, claimTtlMs: number): Promise<ClaimWorkflowStepAnswer> {
  return e.tx('workflow.claimStep', async (t): Promise<ClaimWorkflowStepAnswer> => {
    if (!(await t.run(runId, 'shared'))) return { outcome: 'no-run' };
    if ((await t.insertStep(runId, stepKey, { state: 'running', attempts: 0 })) === 'inserted') return { outcome: 'claimed' };
    const row = (await t.step(runId, stepKey))!;
    if (row.output) return { outcome: 'answered', output: row.output.value };
    const seen: SeenClaim = { state: row.state, claimStartedAt: row.claimStartedAt };
    if (row.state === 'released') return { outcome: 'released', seen };
    if (row.state === 'running' && row.ageMs < claimTtlMs) return { outcome: 'in-flight', ageMs: row.ageMs };
    return { outcome: 'unresolved', seen, ageMs: row.ageMs };
  });
}

/** The statements of a step that take the run's row shared first (R13). */
export function sharedStepPath<T>(e: WorkflowEngine, label: string, runId: string, none: T, fn: (t: WorkflowTx) => Promise<T>): Promise<T> {
  return e.tx(label, async (t) => ((await t.run(runId, 'shared')) ? fn(t) : none));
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
 * `callerEnds`: a `completed` whose run's ending its caller writes (the door's ending package) is the status only.
 */
async function statusIn(t: WorkflowTx, runId: string, run: WfRun, w: StatusWrite, enters = 0, callerEnds = false): Promise<boolean> {
  if (run.kind !== 'workflow') return false;
  const left = run.wfStatus === 'suspended' ? await t.leavePoint(runId, run.suspendSeq, w.status === 'canceled' ? 'canceled' : 'woken') : 0;
  if (!(await t.writeStatus(runId, run.suspendSeq, w))) throw new TypeError('@gnldev/durable: the run row changed under its lock');
  await t.suspension(runId, enters - left);
  // `completed` is the run's ending too: its outcome and its counts in this transaction (the tail writes the feed LAST).
  if (w.status === 'completed' && !callerEnds && (await t.complete(runId))) return true;
  await t.feed(runId);
  return true;
}

/** (3) THE SUSPEND: ONE transaction, the run's row `FOR UPDATE` at its start; its failure throws. */
export async function suspendPath(e: WorkflowEngine, i: SuspendWorkflowInput): Promise<{ suspendSeq: number }> {
  return e.tx('workflow.suspend', async (t) => {
    const run = await t.run(i.runId, 'exclusive');
    if (!run || run.kind !== 'workflow') throw new RunNotFoundError(i.runId);
    const seq = run.suspendSeq + 1;
    // The new point's wait (written below, `waiting`) counts in the run's status from this transaction on.
    await statusIn(t, i.runId, run, { status: 'suspended', stepId: i.stepId, suspends: true, ...(i.workflowName !== undefined ? { workflowName: i.workflowName } : {}) }, 1);
    const kind = waitKindOf(i.reason);
    const until = (i.reason as { untilMs?: unknown } | null | undefined)?.untilMs;
    // A WAIT THAT CAME AHEAD becomes `waiting` with its payload kept (the upsert leaves `resume_payload`).
    await t.upsertWait(i.runId, { waitKey: i.waitKey, stepId: i.stepId, reason: i.reason, waitKind: kind, wakeAtMs: kind === 'time' && typeof until === 'number' && Number.isFinite(until) ? Math.trunc(until) : null, suspendSeq: seq });
    return { suspendSeq: seq };
  });
}

/** `completed` (`:1115`): `wf_step_id = NULL`, and the run's ending `completed` with its counts (`statusIn`) unless its caller writes it. */
export function completePath(e: WorkflowEngine, runId: string, workflowName?: string, callerEnds = false): Promise<boolean> {
  return e.tx('workflow.complete', async (t) => {
    const run = await t.run(runId, 'exclusive');
    if (!run) return false;
    return statusIn(t, runId, run, { status: 'completed', stepId: null, ...(workflowName !== undefined ? { workflowName } : {}) }, 0, callerEnds);
  });
}

/** (2) THE IN-RUN CANCEL at a top-level boundary; the cancel's STEP 2 after the commit when this call wrote the flag. */
export async function boundaryCancelPath(e: WorkflowEngine, deps: WorkflowDeps, runId: string, stepId: string, workflowName?: string): Promise<{ reason: unknown }> {
  const out = await e.tx('workflow.cancelAtBoundary', async (t, c) => {
    const run = await t.run(runId, 'exclusive');
    if (!run || run.kind !== 'workflow') throw new RunNotFoundError(runId);
    // The signal with no flag: STEP 1 first, `canceled_by = 'caller'`, `cancel_reason = "signal"`.
    const flagged = run.canceled ? false : (await cancelStep1In(c, runId, SIGNAL, 'caller'))?.flagged === true;
    const now = (await t.run(runId, 'exclusive'))!;
    await statusIn(t, runId, now, { status: 'canceled', stepId, signalReason: true, ...(workflowName !== undefined ? { workflowName } : {}) });
    return { flagged, reason: await t.cancelReason(runId) };
  });
  if (out.flagged) await deps.cascade(runId);
  return { reason: out.reason ?? SIGNAL };
}

/** STEP 1 of cancel with the status `canceled` (`wf_step_id` kept) under the run's lock; false when completed. */
async function cancelIn(t: WorkflowTx, c: CancelTx, runId: string, reason: unknown): Promise<boolean> {
  const run = await t.run(runId, 'exclusive');
  if (!run || run.kind !== 'workflow') throw new RunNotFoundError(runId);
  if (run.wfStatus === 'completed') return false;
  // A SECOND CANCEL overwrites `canceled_at` and `cancel_reason` (PL56j, §4.1's one exception to first wins).
  await cancelStep1In(c, runId, reason, 'caller', true);
  await statusIn(t, runId, (await t.run(runId, 'exclusive'))!, { status: 'canceled', stepId: 'keep' });
  return true;
}

/** (4) `cancelWorkflowRun`: KIND first (absent, another kind or none of today's records → `RunNotFoundError`). */
export async function cancelPath(e: WorkflowEngine, deps: WorkflowDeps, runId: string, reason: unknown): Promise<boolean> {
  const run = await e.run(runId);
  if (!run || run.kind !== 'workflow') throw new RunNotFoundError(runId);
  if (run.wfStatus === null && !run.canceled) {
    const r = await e.records(runId);
    if (!r.steps && !r.waits && !r.inputHash) throw new RunNotFoundError(runId);
  }
  const done = await e.tx('workflow.cancelRun', (t, c) => cancelIn(t, c, runId, reason));
  if (done) await deps.cascade(runId);
  return done;
}

/** Studio's cancel door: VISIBILITY (a status, or a wait not `ahead`), then the same cancel with no reason. */
export async function studioCancelPath(e: WorkflowEngine, deps: WorkflowDeps, runId: string): Promise<{ outcome: 'not-found' } | { outcome: 'done'; cancelled: boolean }> {
  const run = await e.run(runId);
  if (!run || run.kind !== 'workflow' || (run.wfStatus === null && !(await e.records(runId)).waitsNotAhead)) return { outcome: 'not-found' };
  const done = await e.tx('workflow.cancelFromStudio', (t, c) => cancelIn(t, c, runId, undefined));
  if (done) await deps.cascade(runId);
  return { outcome: 'done', cancelled: done };
}

// ── births and forks ───────────────────────────────────────────────────────────────────────────

/**
 * THE ENTRY of a stand-alone workflow: the run starts here, so its row is ADMITTED in the transaction that makes it (a
 * birth of kind `workflow`, admitted, with its input digest), or — a record opened ahead of it (a fire, a fork) — admitted
 * in its own transaction; a run already admitted is entered as it is.
 */
export async function beginPath(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, i: BeginWorkflowInput & { inputHash?: Buffer }): Promise<BeginWorkflowAnswer> {
  const run = await e.run(i.runId);
  if (run) {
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
      if (!(await t.run(dstRunId, 'shared'))) throw new RunNotFoundError(dstRunId);
      await t.copyStep(sourceRunId, r, dstRunId);
    });
  }
  const copied = new Set(rows.map((r) => r.stepKey));
  return { rows: rows.length, ids: kept.filter((id) => copied.has(`${WF}${id}`)) };
}

/** "fork a workflow run" (`forkWorkflowRun`): THE CHECKS, THE BIRTH, THE COPY, THE STATUS LAST. */
export async function forkPath(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, i: ForkWorkflowInput): Promise<ForkWorkflowResult> {
  const at = i.topLevelStepIds.indexOf(i.fromStepId);
  if (at < 0) throw new Error(`@gnldev/durable: forkWorkflowRun: '${i.fromStepId}' is not a top-level step of the workflow (${i.topLevelStepIds.join(', ')}).`);
  const src = await deps.lineage.source(i.sourceRunId);
  if (!src) throw new Error(`@gnldev/durable: run '${i.sourceRunId}' does not exist — nothing to derive '${i.dstRunId}' from.`);
  if (src.kind !== 'workflow') throw new Error(`@gnldev/durable: forkWorkflowRun: run '${i.sourceRunId}' is not a workflow run; nothing was written.`);
  const dst = await e.run(i.dstRunId);
  if (dst && dst.kind !== 'workflow') throw new Error(`@gnldev/durable: forkWorkflowRun: run '${i.dstRunId}' exists and is not a workflow run; nothing was written.`);
  if (dst?.wfStatus != null || await e.hasOutput(i.dstRunId, i.topLevelStepIds.map((id) => `${WF}${id}`))) {
    throw new Error(`@gnldev/durable: forkWorkflowRun: destination run '${i.dstRunId}' already holds workflow state; fork into a fresh runId.`);
  }
  if (i.gate) await i.gate(i.dstRunId);
  const owner = ownerOfRow(orgId, src.ownerKind, src.subjectId);
  await deps.lineage.tx('workflow.forkBirth', (t) => birthIn(t, orgId, i.dstRunId, {
    kind: 'workflow', startedBy: 'fork', entityName: null, parentRunId: null, requestRootId: i.dstRunId, familyRootId: i.dstRunId, threadId: null, owner,
    forkedFrom: i.sourceRunId, ownerRecorded: !(src.hasDetails && !src.ownerRecorded),
  }));
  const { ids } = await copyPath(e, i.sourceRunId, i.dstRunId, i.topLevelStepIds, i.topLevelStepIds.slice(0, at));
  // (4) THE STATUS, LAST: a fork that crashed inside (2) or (3) has no status and can be forked again into the same id.
  await e.tx('workflow.forkStatus', async (t) => {
    const run = await t.run(i.dstRunId, 'exclusive');
    if (!run) throw new RunNotFoundError(i.dstRunId);
    await statusIn(t, i.dstRunId, run, { status: 'forked', stepId: null, forkedFromStepId: i.fromStepId });
  });
  return { dstRunId: i.dstRunId, copiedSteps: ids };
}

/** "fork a workflow run from Studio": the source (another kind is absent), THE BIRTH with the name, THE COPY, NO STATUS. */
export async function studioForkPath(e: WorkflowEngine, deps: WorkflowDeps, orgId: string, i: ForkFromStudioInput): Promise<ForkFromStudioResult> {
  const src = await deps.lineage.source(i.sourceRunId);
  if (!src || src.kind !== 'workflow') return { outcome: 'not-found' };
  const newRunId = i.newRunId ?? await freeId(deps.lineage, i.candidates, 'the fork door');
  if (i.gate) await i.gate(newRunId);
  const owner = ownerOfRow(orgId, src.ownerKind, src.subjectId);
  await deps.lineage.tx('workflow.forkBirth', (t) => birthIn(t, orgId, newRunId, {
    kind: 'workflow', startedBy: 'fork', entityName: i.workflowName, parentRunId: null, requestRootId: newRunId, familyRootId: newRunId, threadId: null, owner,
    forkedFrom: i.sourceRunId, ownerRecorded: !(src.hasDetails && !src.ownerRecorded),
  }));
  const { rows } = await copyPath(e, i.sourceRunId, newRunId, i.topLevelStepIds, i.keptStepIds);
  return { outcome: 'forked', newRunId, copied: rows };
}

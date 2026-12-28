// P2-cancel DURABLE cross-worker cancellation for AGENT runs — the
// agent-side twin of @gnldev/workflow's `cancelWorkflowRun` (P0.4) and the missing half of the server's
// P0.3 `/runs/:id/cancel` (which only aborts in-flight generation ON THAT INSTANCE; this flag reaches
// every worker and survives restarts).
//
// Mechanism mirrors compensation.ts's condemn tombstone exactly: one journaled flag under a
// `runKeys.proc` key (invisible to RECORD_KEY_RE → reader/time-travel/forkRun see the run's timeline
// unchanged), checked at the run entry points (resume refusal, next to `assertNotCompensated`) AND
// before every FRESH model step (durable-model.ts) — so a run in-flight on ANOTHER worker stops at its
// next model-step boundary. REPLAYED steps deliberately do NOT check the flag: replay is deterministic
// reconstruction of work that already happened — canceling must stop NEW spend, never corrupt or hide
// the existing record (same principle as workflow cancel: journal state is never deleted).
//
// Terminal like compensation: a canceled run refuses to run/resume forever after. Recovery path for a
// mistaken cancel is `forkRun` (time-travel.ts) — fork the completed prefix into a NEW runId, same as
// the compensated-run story. Deliberately NO "uncancel": a cancel may have been ordered for
// safety/compliance reasons and silently reviving the same runId would erase that decision's meaning.
import type { Journal } from './journal.js';
import { existingRun } from './run-identity.js';
import { RunNotFoundError } from './errors.js';
import { orgScopeOf } from './organization.js';
import { scopeOf } from './store-scope.js';
import { refuseUnknownNames } from '@gnldev/options';
import { CANCEL_RUN_NAMES } from './option-names.js';
import { heldByAnotherCall, outsideHeld } from './process-liveness.js';

/** The cancel flag key — a proc-space record (invisible to the run's timeline), runId-prefixed so
 *  `withOrg` isolates it and run-retention sweeps clean it up with the rest of the run. */

/** Thrown when a canceled run is (re)started, resumed, or reaches its next fresh model step. */
export class RunCanceledError extends Error {
  readonly code = 'run_canceled';
  constructor(
    readonly runId: string,
    readonly reason?: unknown,
  ) {
    super(`run '${runId}' was canceled${reason !== undefined ? ` (${typeof reason === 'string' ? reason : JSON.stringify(reason)})` : ''} — a canceled run never resumes; fork the completed prefix into a new runId (forkRun) to continue the work`);
    this.name = 'RunCanceledError';
  }
}

/**
 * What `cancelAgentRun` did. `{ canceled: true }`: the run is canceled — by this call, or by an earlier cancel whose
 * record stands (first wins). `{ canceled: false, ended }`: the run had already ENDED, `completed` or `failed`, before
 * the call, and nothing was changed (no cancel record, no reason, no outcome); `ended` names the ending its outcome
 * records. A failed run is an ending nobody runs: running it again with its runId is a new attempt, which reads
 * `running` until it ends, and a cancel then lands. So it does on a run that a living call works on, whatever its record says,
 * and on a FAILED run that left something open: a delegated run that waits or works, a question, a call or a step whose effect
 * nobody has told. That run ends `canceled` with its error kept, the cancel goes down to what it left, and it never runs again.
 */
export type AgentRunCancel = { readonly canceled: true } | { readonly canceled: false; readonly ended: 'completed' | 'failed' };

/**
 * Durably cancels an agent run: any worker running it stops at its next fresh model step, and every
 * later run/resume attempt throws `RunCanceledError`. Idempotent (re-canceling keeps the FIRST
 * record's reason/timestamp — the original decision is the audit-relevant one). Never deletes journal
 * state — the completed prefix stays replayable/inspectable (studio timeline, diff, fork all work).
 * A run that had already ended (`completed`, `failed`) is never rewritten: nothing is written and the
 * answer says so (`AgentRunCancel`).
 *
 * Also the ONE place a run's 'canceled' OUTCOME is recorded. This is the choke point — every cancel
 * route (server `/runs/:id/cancel?durable`, studio's, a direct call) arrives here, and the flag is what
 * makes every RunCanceledError downstream possible — so recording from the throw sites instead would
 * mean N racing writers for one fact. It is written AFTER the flag: the flag is what stops the run,
 * and an outcome saying 'canceled' for a run nothing had actually canceled would be the worse lie.
 */
export async function cancelAgentRun(journal: Journal, runId: string, opts: { reason?: unknown } = {}): Promise<AgentRunCancel> {
  refuseUnknownNames('cancelAgentRun', opts, CANCEL_RUN_NAMES);
  // A cancel continues a run; it does not begin one. Absent, nothing is written (run-identity.ts).
  await existingRun(journal, runId);
  // The store's "cancel" (B5-S2): the flag (first cancel wins, its moment and reason kept), the outcome `canceled` by R5,
  // THE ENDING PACKAGE, and the cascade to its delegated descendants; over an ending already written, nothing.
  const s = await scopeOf(journal, 'cancelAgentRun');
  const cancel = (working: boolean) => s.store.cancel.cancelRun({ ...s.at, runId, ...(opts.reason !== undefined ? { reason: opts.reason } : {}), ...(working ? { working } : {}) });
  let out = await cancel(false);
  // A run recorded `failed` that a call still works on (its failure was written by a process that could not see that call): the
  // cancel lands, or the work would go on after it.
  if (out.outcome === 'ended' && out.ending === 'failed' && (await outsideHeld(() => heldByAnotherCall(journal, runId)))) out = await cancel(true);
  if (out.outcome === 'ended') return { canceled: false, ended: out.ending };
  // `no-run`: the row went between `existingRun` and the cancel (a purge); nothing was written, as for a run never born.
  if (out.outcome === 'no-run') throw new RunNotFoundError(runId, { orgScoped: orgScopeOf(journal) !== undefined });
  return { canceled: true };
}

/**
 * Whether a FAILED run left something open at it or under it (a delegated run that waits or works, a question, a call or a step
 * in doubt): `cancelAgentRun` and @gnldev/workflow's `cancelWorkflowRun` then cancel it for good. False for any other run.
 */
export async function runLeftOpen(journal: Journal, runId: string): Promise<boolean> {
  const s = await scopeOf(journal, 'runLeftOpen');
  return s.store.cancel.openUnder({ ...s.at, runId });
}

/** Whether the run carries the durable cancel flag (undefined-safe on journals without the record). */
export async function agentRunCanceled(journal: Journal, runId: string): Promise<{ at: number; reason?: unknown } | undefined> {
  const s = await scopeOf(journal, 'agentRunCanceled');
  return s.store.reads.agentRunCanceled({ ...s.at, runId });
}

/** Throws RunCanceledError if the run was canceled (used by runDurable/streamDurable entry — parity
 *  with `assertNotCompensated`; the per-model-step gate lives in durable-model.ts). */
export async function assertNotCanceled(journal: Journal, runId: string): Promise<void> {
  const flag = await agentRunCanceled(journal, runId);
  if (flag !== undefined) throw new RunCanceledError(runId, flag.reason);
}

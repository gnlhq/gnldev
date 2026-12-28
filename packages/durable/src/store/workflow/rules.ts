// The workflow domain's rules, the same on every store (plan A6): the stored step key, the owner of a key among the
// top-level steps (today's ONE rule, `stepOwnerOf`, `workflow.ts:1397-1407`), the status values and the void record.

import type { FailedStep } from '../steps/types.js';

/** THE STEP KEY of a workflow step: `wf:<keyPrefix><step id>` (`wf` on THE STEP KEY's closed list). */
export const WF = 'wf:';

/** The key's part after `wf:` (today's `<rest>` of `<runId>:wf:<rest>`), or undefined for a key of another kind. */
export const restOf = (stepKey: string): string | undefined => (stepKey.startsWith(WF) ? stepKey.slice(WF.length) : undefined);

/**
 * The top-level step a key's rest belongs to (the LONGEST id the rest is, or continues with `:`, `/`, `#` or `[`), or
 * undefined. Today's rule, word for word (`stepOwnerOf`).
 */
export function stepOwnerOf(rest: string, stepIds: ReadonlySet<string>): string | undefined {
  if (stepIds.has(rest)) return rest;
  for (let i = rest.length - 1; i > 0; i--) {
    const ch = rest.charCodeAt(i);
    if (ch !== 58 && ch !== 47 && ch !== 35 && ch !== 91) continue;
    const head = rest.slice(0, i);
    if (stepIds.has(head)) return head;
  }
  return undefined;
}

/**
 * The statuses a workflow run can have on the store (`runs.wf_status`): what its status reads answer and what every list
 * filters by. A run that executes has none; its own row says `running`.
 */
export const WORKFLOW_RUN_STATUSES = ['suspended', 'paused', 'completed', 'failed', 'canceled', 'forked'] as const;
export type WfStatus = (typeof WORKFLOW_RUN_STATUSES)[number];
export const WF_STATUSES: ReadonlySet<string> = new Set(WORKFLOW_RUN_STATUSES);

/** A failed run's `outcome_error` as the status reads it. */
export interface OutcomeErrorRecord { readonly error?: unknown; readonly errorName?: unknown; readonly failedSteps?: readonly FailedStep[] }

/** The status's failure fields. */
export function failureOf(x: OutcomeErrorRecord | null | undefined): { error?: { name?: string; message: string }; failedSteps?: readonly FailedStep[] } {
  if (typeof x?.error !== 'string') return {};
  return { error: { ...(typeof x.errorName === 'string' ? { name: x.errorName } : {}), message: x.error }, ...(Array.isArray(x.failedSteps) ? { failedSteps: x.failedSteps } : {}) };
}

/** The status write's columns (row "a workflow's status"). `failed` is written with the run's ending (steps' `failRun`), not here. */
export interface StatusWrite {
  readonly status: 'suspended' | 'paused' | 'completed' | 'canceled' | 'forked';
  /** `wf_step_id`: a value, NULL, or left as it is (`keep`). */
  readonly stepId: string | null | 'keep';
  /** `suspend_seq = :seen + 1` (a suspend). */
  readonly suspends?: boolean;
  readonly forkedFromStepId?: string;
  /** `cancel_reason = COALESCE(cancel_reason, '"signal"')` (the boundary's cancel). */
  readonly signalReason?: boolean;
  /** `entity_name = COALESCE(entity_name, :name)`. */
  readonly workflowName?: string;
}

/** The signal's reason as stored (`"signal"`, free JSON). */
export const SIGNAL = 'signal';

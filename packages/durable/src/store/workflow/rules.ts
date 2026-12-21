// The workflow domain's rules, the same on every store (plan A6): the stored step key, the owner of a key among the
// top-level steps (today's ONE rule, `stepOwnerOf`, `workflow.ts:1397-1407`), the status values and the void record.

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

/** The four stored values of `wf_status` (`paused` is a result, never stored). */
export const WF_STATUSES: ReadonlySet<string> = new Set(['suspended', 'completed', 'canceled', 'forked']);

/** The status write's columns (row "a workflow's status", TODAY'S FIVE WRITES). */
export interface StatusWrite {
  readonly status: 'suspended' | 'completed' | 'canceled' | 'forked';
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

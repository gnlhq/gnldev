// Governance: general policy that gates tool EXECUTION. Does not cage the LLM's
// reasoning (it sees all tools); it only gates the side effect.

import type { RunTaint } from './taint.js';
import { refuseUnknownNames } from '@gnldev/options';
import { TAINT_GUARDIAN_NAMES } from './option-names.js';

/**
 * What a guard decides about a call. `confirm` and `approve` stop the call and ask a person:
 *   confirm — consent ("are you sure?"): the person who asked for the work answers, an authorised person may too;
 *   approve — permission ("may this happen?"): only an authorised person says yes (approval-authority.ts).
 * `require-approval` is the older name of `approve` and means exactly that.
 */
export type GuardDecision =
  | { action: 'allow' }
  | { action: 'deny'; reason?: string }
  | { action: 'confirm'; reason?: string }
  | { action: 'approve'; reason?: string }
  | { action: 'require-approval'; reason?: string }; // = approve (the original name)

export interface GuardCall {
  toolName: string;
  args: unknown;
  toolCallId: string;
  runId: string;
  /** TAINT PHASE 2 (taint-aware guard): the run's taint mark, populated by the runtime at the guard
   *  call site (durable-tool.ts) — undefined on a clean run. Lets a guard make content-provenance-aware
   *  decisions (see `taintGuardian`). Additive/optional: existing guards that ignore it are unaffected. */
  tainted?: RunTaint;
}

/** A tool call suspended via require-approval (awaiting human approval). */
export interface Interrupt {
  toolCallId: string;
  toolName: string;
  args: unknown;
  reason?: string;
  /** Which question this is: `confirm` (consent — the requester answers) or `approve` (permission — only an authorised person says yes). */
  needs?: 'confirm' | 'approve';
  /** FAZ-6: set when the suspension came from the semantic dup gate — the approval writes the 'different work' tombstone from this. */
  semPair?: { priorHash: string };
  /**
   * Set on a `confirm` question that was put while the same work (identical arguments, the same business identity,
   * or similar work) had a standing in this conversation: `in-flight` (its attempt has not finished and may have run),
   * `completed`, or `none`. An approval answers the question as it was asked — if the work completed after a question
   * that did not say so, the call is asked again, with a new `toolCallId` (K-12).
   */
  twin?: 'none' | 'in-flight' | 'completed';
  /**
   * Set when a sub-agent asked: which one (`agent`, when registered by name) and its run. Kept out of
   * `reason`, which a person reads: the question said "nested run 'agent:<id>:call-<uuid>'" to a nurse
   * approving a dose (measured, in a chat UI). `via` is the next hop when that sub-agent delegated too.
   */
  delegatedTo?: { runId: string; agent?: string; via?: Interrupt['delegatedTo'] };
  /**
   * Set when this is an OUTCOME question ("did this call's effect happen?"), not an approval — a direct call's
   * (the queue's `ctx.run` hands one back this way) or a sub-agent's. No approval answers it, and it has no
   * `needs`: a person does, in `gnl pending` (declareInDoubtDone / declareInDoubtNotDone). `key` is the call's
   * record; once it is answered, re-running the run (or the parent) continues it.
   */
  outcome?: { key: string };
}

/**
 * Whether an interrupt is an OUTCOME question ("did this call's effect happen?"), not an approval: it names its
 * call's record (`outcome`) and asks no `needs`. The one reading every consumer makes (pendingWork, the doors, the
 * chat adapter): no approval answers it, so nothing presents it as one or lists a run as awaiting an approval for it.
 */
export const isOutcomeQuestion = (i: Pick<Interrupt, 'outcome' | 'needs'> | undefined): boolean =>
  typeof i?.outcome?.key === 'string' && i.needs === undefined;

/**
 * A child's interrupt, addressed from the parent: `<delegation toolCallId>/<child toolCallId>`. Two children
 * number their calls independently (`call_0` each), so the child's own id names nothing at the parent —
 * one approval for `call_0` approved both (measured). Deeper levels prefix again on the way up.
 */
export const addressedId = (delegationCallId: string | undefined, id: string): string =>
  delegationCallId === undefined || id.startsWith(`${delegationCallId}/`) ? id : `${delegationCallId}/${id}`;

export const addressedInterrupt = (delegationCallId: string | undefined, i: Interrupt): Interrupt =>
  delegationCallId === undefined ? i : { ...i, toolCallId: addressedId(delegationCallId, i.toolCallId) };

/** The decisions meant for one delegation, in its child's own id space (the inverse of `addressed`). */
export function approvalsForChild(delegationCallId: string | undefined, approvals: Record<string, boolean> | undefined): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!approvals || delegationCallId === undefined) return out;
  const prefix = `${delegationCallId}/`;
  for (const [id, v] of Object.entries(approvals)) if (id.startsWith(prefix)) out[id.slice(prefix.length)] = v;
  return out;
}

/** Suspend signal returned in place of tool execute (the loop stops via stopWhen). */
export interface SuspendSentinel {
  __gnl_suspend: Interrupt;
}

/** General policy hook that runs before every tool call (after the exactly-once check). */
export type Guard = (call: GuardCall) => GuardDecision | Promise<GuardDecision>;

/**
 * TAINT PHASE 2 — ready-made Guard factory: "put a guardian in front of sensitive tools that inspects
 * context when they're called." Routes ONLY the taint × sensitive-tool INTERSECTION to `onTainted`
 * (the developer's decision — a plain `{ action: 'require-approval' }`, or an expensive LLM-judge over
 * `call.args`/`call.tainted` that runs exactly at this intersection and nowhere else). Everything else
 * (clean runs, non-sensitive tools) goes to `otherwise` (default: allow) — so the guardian costs
 * nothing until untrusted content has actually entered AND a sensitive tool is being called.
 * Works with plain single-run taint (an `untrusted: true` tool in THIS run marks it) — the Phase 1
 * `taintScope: 'thread'` opt-in is NOT required, it just widens where the taint can come from.
 */
export function taintGuardian(opts: {
  /** Which tools are sensitive — an explicit list, or a predicate over the tool name. */
  sensitiveTools: string[] | ((toolName: string) => boolean);
  /** Decides the intersection case. Default: `{ action: 'approve' }` — permission, which the requester (who may be the one who planted the content) cannot grant herself. */
  onTainted?: (call: GuardCall & { tainted: RunTaint }) => GuardDecision | Promise<GuardDecision>;
  /** Policy for everything else (clean OR non-sensitive) — compose an existing Guard. Default: allow. */
  otherwise?: Guard;
}): Guard {
  refuseUnknownNames('taintGuardian', opts, TAINT_GUARDIAN_NAMES);
  const sel = opts.sensitiveTools;
  const isSensitive = typeof sel === 'function' ? sel : (name: string) => sel.includes(name);
  return async (call) => {
    if (call.tainted !== undefined && isSensitive(call.toolName)) {
      return opts.onTainted ? opts.onTainted(call as GuardCall & { tainted: RunTaint }) : { action: 'approve' };
    }
    return opts.otherwise ? opts.otherwise(call) : { action: 'allow' };
  };
}

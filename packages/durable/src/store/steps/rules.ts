// The steps domain's rules, once for every store: the step key, the spend's units, THE ESTIMATE of a partial record
// (today's `partialStepUsage` over the run's earlier steps), a wait's kind, the park's backoff, and the `readRun`
// entry of a call (design §9f item 6, THE ENTRY SHAPE).
import { createHash } from 'node:crypto';
import { partialStepUsage, usageAndCostFromModelValue, type RunCostOptions } from '../../cost.js';
import { maskSecrets } from '../../errors.js';
import { money, type Money } from '../values.js';
import type { OutcomeError, StepSpend, WaitKind } from './types.js';
import { windowKeyText } from '../tool-calls/window-rules.js';
import type { WindowScope } from '../tool-calls/window-types.js';

/** A run's model step key (`model:<n>`; today `runKeys.model`, `<runId>:model:<n>`). */
export const modelStepKey = (n: number): string => `model:${n}`;

/** `step_late_reports.step_key_hash`: the plain sha256 of the step key, 32 raw bytes (TC15). */
export const stepKeyHash = (key: string): Buffer => createHash('sha256').update(key, 'utf8').digest();

/** The step's TOTAL (PL105b): the provider's total when it reports one, else input + output (`flattenUsage`). */
export const totalOf = (s: Pick<StepSpend, 'inputTokens' | 'outputTokens' | 'totalTokens'>): number => s.totalTokens ?? s.inputTokens + s.outputTokens;

/** A dollar amount the engine computed as a double (`costOf`), as the store's exact money (nine fraction digits). */
export const moneyOfUsd = (usd: number): Money => money('costUsd', (Number.isFinite(usd) && usd > 0 ? usd : 0).toFixed(9));

/**
 * THE ESTIMATE (§8 "a streamed model step's partial copy", THE CHARGE; today `computeModelStepsDelta`,
 * `limits.ts:1033-1046`, and `partialStepUsage`, `cost.ts:131-150`): the record's own usage, else the largest
 * earlier non-partial step of the run (tokens and cost apart; the model id of the last one read), else
 * `estimatedInputTokens` plus the recorded output by chars/4, priced. `earlier`: the run's answered model steps
 * below this one, in step order, with their `partial` mark.
 */
export function estimateOf(record: unknown, earlier: ReadonlyArray<{ record: unknown; partial: boolean }>, opts: RunCostOptions = {}) {
  let prior: { totalTokens: number; costUsd: number; modelId?: string } | undefined;
  const usage = usageAndCostFromModelValue(record, opts);
  if (!usage) {
    for (const e of earlier) {
      const u = e.partial ? undefined : usageAndCostFromModelValue(e.record, opts);
      if (u) prior = { totalTokens: Math.max(prior?.totalTokens ?? 0, u.totalTokens), costUsd: Math.max(prior?.costUsd ?? 0, u.costUsd), modelId: u.modelId };
    }
  }
  return partialStepUsage(record, opts, prior);
}

/** A wait's kind from its reason (`reasonKind`, `workflow-waker.ts:39-41`): `time`, `event`, `resume`, else `other`. */
export function waitKindOf(reason: unknown): WaitKind {
  const k = (reason as { kind?: unknown } | null | undefined)?.kind;
  return k === 'time' || k === 'event' || k === 'resume' ? k : 'other';
}

/** A person's question parks the run for at most this long before the sweep looks again (`PERSON_SAFETY_MS`). */
export const PERSON_SAFETY_MS = 300_000;
/** A call's outcome is asked again after `min(outcomeAskMs · 2^asks, 300 s)` (`detached.ts:261-268, 517-519`). */
export const OUTCOME_ASK_MS = 2_000;
export const parkDelayMs = (person: boolean, asks: number, outcomeAskMs = OUTCOME_ASK_MS): number =>
  person ? PERSON_SAFETY_MS : Math.min(outcomeAskMs * 2 ** asks, PERSON_SAFETY_MS);

/** `outcome_error` (§8 "write a run's outcome"): today's failed record's error fields. Its text is masked: every reader of the record is told it. */
export function outcomeErrorValue(e: OutcomeError): Record<string, unknown> {
  const out: Record<string, unknown> = { error: maskSecrets(e.error) };
  for (const k of ['errorName', 'errorCode', 'errorStatus', 'errorUrl', 'errorBody', 'errorModel', 'errorProvider'] as const) if (e[k] !== undefined) out[k] = e[k];
  if (e.failedSteps?.length) out.failedSteps = e.failedSteps.map((s) => ({ stepId: s.stepId, stepKey: s.stepKey, ...(s.name !== undefined ? { name: s.name } : {}), message: maskSecrets(s.message) }));
  return out;
}

/** A `tool_calls` row as "read a run" builds its entry from it (every store reads it into this shape). */
export interface CallEntryRow {
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly dedupe: string;
  readonly state: string;
  readonly argsHash: string | null;
  readonly result: unknown;
  readonly error: unknown;
  readonly attempt: number | null;
  readonly startedAtMs: number;
  readonly claimTtlMs: number | null;
  readonly concludedDeadAtMs: number | null;
  readonly declaredNotDone: unknown;
  readonly declaredNotDoneAttempts: number | null;
  readonly sideEffect: boolean;
  readonly didNotRun: boolean | null;
  readonly delegation: boolean;
  readonly ranByRunId: string | null;
  readonly ranByToolCallId: string | null;
  readonly idempotencyKey: string | null;
  readonly answers: unknown;
  readonly overruledAnswer: unknown;
  readonly priorFailure: unknown;
  readonly resolvedCallIds: unknown;
  readonly resolvedBy: unknown;
  readonly declaredBy: string | null;
  readonly declaredAtMs: number | null;
  readonly declaredNote: string | null;
  readonly ord: number;
  /** A windowed call's own row (its mirror): the window it is a copy of (`source_*`); null for a call-mode call. */
  readonly source: { readonly scopeKind: string; readonly scopeId: string; readonly toolName: string } | null;
}

const OUTPUT = new Set(['succeeded', 'denied', 'skipped', 'reflected', 'refused', 'suspended']);
const HASHED = new Set(['succeeded', 'reflected', 'refused']);
const NOT_DONE = new Set(['suspended', 'failed', 'running']);

/** A tool entry's key: today's `runKeys.tool`; an upgraded `'args'` row's key rebuilt from its tool and hash (PL93a). */
export const toolEntryKey = (r: CallEntryRow): string =>
  r.dedupe === 'args' && r.argsHash !== null ? `${r.runId}:tool:args-${r.toolName}-${r.argsHash}` : `${r.runId}:tool:${r.toolCallId}`;

/** A tool entry's `value`, field by column (§9f item 6, THE TABLE): each field only on the statuses that carry it today. */
export function toolEntryValue(r: CallEntryRow): Record<string, unknown> {
  const v: Record<string, unknown> = { status: r.state, toolName: r.toolName };
  if (OUTPUT.has(r.state)) v.output = r.result;
  if (r.state === 'failed') {
    v.error = r.error;
    v.sideEffect = r.sideEffect;
    if (r.didNotRun) v.didNotRun = true;
  }
  if (HASHED.has(r.state) && r.argsHash !== null) v.argsHash = r.argsHash;
  if (r.resolvedCallIds !== undefined && r.resolvedCallIds !== null) v.resolvedToolCallIds = r.resolvedCallIds;
  if (r.resolvedBy !== undefined && r.resolvedBy !== null) v.resolvedBy = r.resolvedBy;
  if (r.attempt !== null) v.attempts = r.attempt;
  if (r.state === 'running') {
    v.startedAt = r.startedAtMs;
    if (r.claimTtlMs !== null) v.claimTtlMs = r.claimTtlMs;
    if (r.concludedDeadAtMs !== null) v.concludedDead = { at: r.concludedDeadAtMs };
  }
  if (NOT_DONE.has(r.state) && r.declaredNotDone !== undefined && r.declaredNotDone !== null) {
    v.declaredNotDone = r.declaredNotDoneAttempts !== null ? { ...(r.declaredNotDone as object), attempts: r.declaredNotDoneAttempts } : r.declaredNotDone;
  }
  if (r.delegation) v.delegation = true;
  if (r.ranByRunId !== null && r.ranByToolCallId !== null) v.ranBy = { runId: r.ranByRunId, toolCallId: r.ranByToolCallId };
  // A windowed call's mirror names the window it copies (today's `mirrorOf`, `journal.ts`), as call-row.ts `readRecordAt`
  // reads it: a run's readers tell a deduplication from the run's own execution by it. A refusal kept none (W15).
  if (r.source !== null && r.state !== 'refused' && r.argsHash !== null) v.mirrorOf = windowKeyText({ ...r.source, scopeKind: r.source.scopeKind as WindowScope, digest: r.argsHash });
  if (r.idempotencyKey !== null) v.idempotencyKey = r.idempotencyKey;
  if (r.answers !== undefined && r.answers !== null) v.answers = r.answers;
  if (r.state === 'succeeded') {
    if (r.overruledAnswer !== undefined && r.overruledAnswer !== null) v.overruledAnswer = r.overruledAnswer;
    if (r.priorFailure !== undefined && r.priorFailure !== null) v.priorFailure = r.priorFailure;
  }
  if (r.declaredBy !== null) v.declaredBy = { by: r.declaredBy, ...(r.declaredAtMs !== null ? { at: r.declaredAtMs } : {}), ...(r.declaredNote !== null ? { note: r.declaredNote } : {}) };
  return v;
}

/** The merge of "read a run": the steps and the calls by `ord` (THE RUN'S ENTRY ORDER), `seq` the index in the list. */
export function mergeByOrd<T extends { ord: number }>(model: readonly T[], tool: readonly T[]): T[] {
  return [...model, ...tool].sort((a, b) => a.ord - b.ord);
}

/**
 * A person's "it did not run" answers the attempt it was given for (`declared_not_done_attempts`), and only while the row
 * still holds that attempt. Kept on the row as history once a later attempt has claimed the call, it answers nothing more:
 * read as an answer, a run parked on the later attempt's own question was woken by it at every park, taken over, replayed
 * and parked again, for ever.
 */
export function declaredForHeldAttempt(declared: unknown, declaredAttempts: number | null | undefined, attempt: number | null | undefined): boolean {
  return declared !== null && declared !== undefined && (declaredAttempts ?? 1) === (attempt ?? 1);
}

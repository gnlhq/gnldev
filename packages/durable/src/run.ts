import { generateText, streamText } from 'ai';
import { createHash, randomUUID } from 'node:crypto';
import { memoryScopeOf, sameStoreScope, scopeOf, type StoreScope } from './store-scope.js';
import { producedHalfKey, producedRestKey, userHalfKey, type FreezeValues, type TurnHalf } from './store/messages/types.js';
import { ThreadNotLiveError, refuseKeyValueJournal } from './store/errors.js';
import { madeKindOf } from './store/link.js';
import type { AnswerAnswer, RunCallRow } from './store/tool-calls/types.js';
import { protectionsRecordOf, startedByOfId } from './store/admission/rules.js';
import type { Admitted } from './store/admission/types.js';
import { admitIn, frozenRequestOf, limitColumnsOf } from './run-identity.js';
import { mintOf } from './run-id-grammar.js';
import type { ToolSchemaRuleLike } from './types.js';
import type { StreamTextResult } from 'ai';
import { withDurableModel } from './durable-model.js';
import { durableTools, owesOutcomeQuestion } from './durable-tool.js';
import { CLAIM_TTL_MS, claimIsLive, journalNow } from './liveness.js';
import { RunDrainedError, isDraining, holdWhile, bindOwnLiveness, heldByAnotherCall } from './process-liveness.js';
import { acquireRunLock } from './run-lock.js';
import { assertMayAnswer, answererOfCaller, startedByOf, needsOfSuspend, type Answerer, type AnsweredAs, type Approvers, type OpenQuestion, type QuestionNeeds } from './approval-authority.js';
import { withoutSignedReasoning, type HistoryProviderOptions } from './signed-reasoning.js';
import { hearRunFailures, runFailedWith } from './run-failures.js';
import { BLOCKED_ERROR_CODES, LIMIT_ERROR_CODES, RunUnfinishedError, AmbiguousApprovalKeyError, RunBusyError, runBusyMessage, SideEffectRetryBlockedError, RetryLimitExceededError, OutcomeUnknownError, RunThreadMismatchError, RunInputMismatchError, RunActorMismatchError, RunOwnerMismatchError, RunSweptError, ThreadOwnerMismatchError } from './errors.js';
import { admitThreadRun } from './thread-owner.js';
import { UNKNOWN, callerFromResourceId, callerOf, userIdOf, user, runIdentity, runOwnerOf, requestOf, actingCaller, assertRunTarget, runOwnerRefusal, ownerLabel, refuseSweptRunId, type Caller, type RunIdentity, type RunOwner, engineBorn } from './run-identity.js';
import { withMintOf, assertRunIdSafe, runRecordKey, isDerivedRunId } from './run-id-grammar.js';
import { warnSameIdDifferentContentAfter, agentRunKind, type IdNamedBy } from './run-input-warning.js';
import { argsHash, rawInputFingerprint, stableStringify, type WorkScope, type WorkScopeKind } from './hash.js';
import { recordIdemConflict } from './idem-ledger.js';
import { createProcessorCtx, composePrepareStep, composeOnStepFinish, durableProcessorStep, ProcessorRetry, RetryExhaustedByProcessorError, type StepHookFailure } from './processor.js';
import { loadReplayCache, runKeys, assertJournalGuarantees, nestedAgentRunId } from './journal.js';
// Statically safe: model-router imports only ./journal, and the provider packages it can reach are
// behind dynamic import(), so this costs the core bundle nothing.
import { resolveModel, setChainToolShaper } from './model-router.js';
import { stampFormat, upgradeFormat } from './format.js';
import type { Journal, JournalReader, DurableCtx, ToolAttempt } from './journal.js';
import type { Guard, Interrupt } from './guard.js';
import { addressedId } from './guard.js';
import { questionIdOf, isAskedAgainId } from './call-identity.js';
import { isGnlCallId, providerIdOf } from './call-identity.js';
import { loadReplayCalls, readRecordAt, recordOfRow, windowPointerOf } from './call-row.js';
import { PROVENANCE_RECENT_CAP, messagePreview, storeKeptOf } from './memory.js';
import type { Memory, MemoryContextProvenance, StoreKept } from './memory.js';
import { buildMemoryLayout, settleProvenance, rowKey, type LayoutSeed, type MemoryLayout, type SystemSpans } from './memory-layout.js';
import type { Processor, ProcessorCtx, ProcessorInput, ProcessorOutput } from './processor.js';
import type { ModelInput, ToolSet } from './types.js';
import { DuplicateSideEffectError, RunLimitExceededError, TaintedSideEffectError, ToolLoopDetectedError } from './limits.js';
import { assertNotCompensated, CompensatedRunError } from './compensation.js';
import { assertNotCanceled, RunCanceledError } from './cancel.js';
import { together } from './store/together.js';
import { assertNotErased, erasureBaseline, runErasedSince, RunErasedError } from './erasure-fence.js';
import { readRunTombstone, sweptRunRefusal } from './run-tombstone.js';
import type { ErasureBaseline } from './erasure-fence.js';
import { settleErasedRun, type RunAppends } from './model.js';
import { markRunTainted, readThreadTaint, readDirectRunTaint, recordTaintProvenance, isThreadTaintExpired, inheritParentTaint, taintContentHash } from './taint.js';
import type { RunLimits } from './limits.js';

import type { LanguageModelV4 } from '@ai-sdk/provider';
import { systemText, finishReasonText, producedMessages, type InstructionsLike } from './sdk-compat.js';
import { importOptionalPeer } from './optional-peer.js';
import { completeRunOnStore, failRunOnStore, leaveRunOnStore, leftToNobody, lostAttempt, classifyRunError, isRunFailure, readRunOutcome } from './outcome.js';
import { recordedInputProblem, type InputOrigin } from './request-body.js';
import { refuseUnknownNames } from '@gnldev/options';
import { refuseDurableArgNames, refuseRunLimitNames, RESUME_NAMES } from './option-names.js';
import { assertStepBound } from './limit-values.js';
import { LIMITS_LOST, PROTECTION_FIELDS, canon, markStepBoundBreach, protectionsOfRecord, stepBound, stepBoundBreachOf, stepBoundOf, tightenLimits, type CallProtections, type RunProtections } from './recorded-protections.js';

type GenerateTextOptions = Parameters<typeof generateText>[0];
type StreamTextOptions = Parameters<typeof streamText>[0];

/** `generateText` arguments + `journal` + `runId` + optional `guard`/`approvals`. */
export type RunDurableArgs = GenerateTextOptions & {
  journal: Journal;
  runId: string;
  /**
   * The host vouches for this run's recorded input. A record written before runs recorded where their
   * input came from, and carrying a system message, is refused on every use — a request may have sent
   * that message. The host's own code may say it wrote it. Ignored on a call a door made.
   */
  trustRecordedInput?: boolean;
  /**
   * @internal Set by the registry: whether this call came through a door (a request) or from the
   * host's own code. Recorded with the input; a door may not continue a run whose recorded input
   * carries a system message the host did not write. Absent means the host.
   */
  origin?: InputOrigin;
  guard?: Guard;
  approvals?: Record<string, boolean>;
  /**
   * WHO answers the `approvals` of this call — the door's reading of its verified principal
   * (@gnldev/auth `answererOf`). The run's `caller` is the run's OWNER (a staff member resuming a customer's
   * run continues it as the customer), so it cannot say who is answering; this does. Absent: derived from
   * `caller` (`user` → the requester, `staff` → staff, nobody → staff, said once). Also recorded as who
   * STARTED the run (`startedBy`), which `approvers` / `fourEyes()` can compare against.
   */
  answerer?: Answerer;
  /** Who may say yes to an approve question; replaces "staff only" (createGnl `approvers`). */
  approvers?: Approvers;
  /**
   * Conversation memory: if provided, thread history is loaded + appended idempotently on completion.
   *
   * `false` means the SAME thing as absent to every branch below — it is falsy, and every memory path
   * is guarded by `memory && threadId`. What it adds is intent: it is how a caller says "no memory, on
   * purpose", which is what silences the `threadId` warning (see warnThreadIgnored). The spelling
   * mirrors `CreateGnlConfig.memory`, which has carried the same `| false` for the same reason.
   */
  memory?: Memory | false;
  threadId?: string;
  /** Phase 14: resource (user) identity — shorthand for `caller: user(resourceId)`. */
  resourceId?: string;
  /**
   * WHO is calling (run-identity.ts): `user(id)`, `STAFF`, `UNKNOWN`, or — for a child run — the
   * parent's `RunIdentity`. With neither this nor `resourceId` the call is `unknown`: closed for end
   * users' data, and refused on any run that is a user's or staff's. Staff must be said out loud
   * (`caller: STAFF`). Re-entering an existing run (resume) runs it as its RECORDED owner.
   */
  caller?: Caller | RunIdentity;
  /** Kanal etiketi — XID origin'i ve tekrar sorularının "nereden" bilgisi (bkz. DurableCtx.channel). */
  channel?: string;
  /** The agent's registry name — frozen into the invisible `:input` entry so studio /runs can LABEL
   *  each run with its agent (surfaced by listRuns, no per-run journal N+1). Optional (direct runDurable
   *  callers may omit it); the registry passes the agent key. */
  agentName?: string;
  /**
   * THE CALLER'S NAME FOR THIS UNIT OF WORK — recorded, and ONLY recorded.
   *
   * Read the sentence twice, because this field's whole design (docs/RUNID-WORKKEY-HEYET-KARARI.md
   * §1) is that a workKey DERIVES the runId — and here it does not. On this surface the runId is
   * still the raw one you passed, the journal prefix is still that id, and nothing about routing,
   * dedup or admission consults this string. It rides into the frozen `:input` entry so the journal
   * can answer "which run was the invoice job?" (`listRunsPaged({ workKey })`) and so studio has a
   * label to show. The gate that turns a workKey into `run1_<digest>` is package #3 and does not
   * exist yet; passing this today buys visibility, not identity.
   *
   * The raw-runId surface (§7) stays raw permanently, by the way — resume and fork cannot reverse a
   * hash, so `runDurable` must always be callable with an id. What changes in #3 is who MINTS it.
   *
   * A workKey is a BUSINESS NAME (the invoice being issued, tonight's reconciliation), not a session
   * id and not a random retry token — and it is echoed in error details and shown on operator
   * screens, so keep sensitive data out of it.
   */
  workKey?: string;
  /**
   * Which address the `workKey` above is unique WITHIN — recorded alongside it, and equally inert on
   * this surface today: the engine does not validate the pair, does not check `value` against
   * `resourceId`, and does not refuse a `'resource'` scope with no owner. Those are the gate's job
   * (§6, package #3), and doing half of them here would be the worse outcome — a check that runs on
   * one door teaches callers a rule the other doors do not keep.
   */
  workScope?: WorkScope;
  /**
   * Replay determinism mode (M2). Default `'lenient'`.
   * HONEST BOUND (audit E2): model-step divergence detection is OFF by default — under `'lenient'` a
   * replayed model step that produces a DIFFERENT request is NOT flagged at all. Even `'strict'` only
   * `console.warn`s the divergence (it does NOT throw for the model step; the hard `DivergenceError` is for
   * tool-argument drift). Set `'strict'` if you want the model-divergence warning surfaced. (Independent of
   * this flag, a generate↔stream entry-point mismatch on the SAME runId always throws a clear error — see
   * runDurable vs streamDurable.)
   */
  replay?: 'strict' | 'lenient';
  /** Opt-in run-level lock (M4): if provided, a concurrent resume of the same runId gets `RunBusyError`. */
  lock?: { owner: string; ttlMs: number };
  /**
   * §5.3 (opt-in): model-step exclusivity. If provided, when a concurrent worker's FRESH 'running'
   * model claim is seen (startedAt newer than ttlMs ago from now; default 30_000),
   * `RunBusyError` is thrown → prevents duplicate `doGenerate` (duplicate token cost). A STALE claim
   * (crashed owner) proceeds with existing behavior — the fast crash-resume window is preserved.
   */
  exclusiveModelStep?: { ttlMs?: number };
  /** H8c (optional): replay-cache RAM threshold (bytes; default 32MB). If the journal is larger than this,
   *  bulk caching is skipped → point-read replay (same correctness, bounded memory). */
  replayCacheMaxBytes?: number;
  /** H10b (opt-in production mode): 'strict' → every tool MUST declare its side-effect intent
   *  (idempotent | sideEffect | recover). An undeclared tool causes a clear error at run start. */
  toolPolicy?: 'strict' | 'strict-critical';
  /** FAZ-4 (critical profile): refuse a runId re-used with DIFFERENT content — the raw caller input
   *  Is fingerprinted at freeze time; a later call whose fingerprint differs gets
   *  RunInputMismatchError (409, no resumable). Exemption: approvals addressing a toolCallId whose
   *  Journal record is genuinely 'suspended' (the chat approval re-POST carries a grown history). */
  strictInput?: boolean;
  /** FAZ-4: append PII-free refusal records (`idem:conflict:*`) for busy/mismatch/swept conflicts — see idem-ledger.ts. */
  conflictLedger?: boolean;
  /** FAZ-7: 'require' makes the ledger append a PRECONDITION of the refusal — its failure propagates
   *  Instead of warning (never refuse unrecorded). Default 'best-effort'. Only meaningful with conflictLedger. */
  auditOnReject?: 'best-effort' | 'require';
  /**
   * Replay-disclosure policy. 'silent' (default): existing behavior — replayed tool results are
   * indistinguishable to the model, only the result envelope (`replayedToolCalls`) carries the fact.
   * 'explain': a TRANSIENT per-step note (never persisted, never in thread memory) tells the model —
   * strictly AFTER the call was already answered from the journal — that the result is the record of
   * earlier work, so it narrates honestly instead of announcing a fresh success. See withReplayDisclosure.
   */
  replayDisclosure?: 'explain' | 'silent';
  /** The developer's sentence for a repeat question (see question-text.ts); the default when absent or when it answers undefined. */
  questionText?: import('./question-text.js').QuestionTextHook;
  /** What a retention-swept runId's repeat does: 'reject' (the default, on every profile) refuses it with
   *  RunSweptError; 'ignore' runs a RAW id once more on purpose (an id derived from a workKey is always refused:
   *  a new workKey is new work). See run-tombstone.ts. */
  tombstonePolicy?: 'ignore' | 'reject';
  /** FAZ-4: opaque caller identity, bound into the frozen input FIRST-WINS — a different actor
   *  Re-driving the runId gets RunActorMismatchError. Absent on either side = no check (auth-less
   *  Profile has no protection here — documented, not silent). */
  actor?: string;
  /** 8.7 Processor pipeline: input/output/tool transformers (PII/moderation/tool-filter). */
  processors?: Processor[];
  /** 8.8 Provider-specific tool-schema compatibility (opt-in): true → default set; array → those rules. */
  schemaCompat?: boolean | ToolSchemaRuleLike[];
  /** W1 (opt-in): per-run cost cap + loop detection. If not provided, no check runs. */
  limits?: RunLimits;
  /**
   * The run's step bound: after this many model steps the run stops, and when its model still asked for tools there it
   * fails with `RunLimitExceededError` (`detail.kind: 'maxSteps'`). Default 12. Recorded with the run; given on a run
   * that exists it REPLACES the recorded bound, as `limits` does: raise it and call again with the same runId, and the
   * run continues after its recorded steps. `stopWhen` is the other kind of stop: a condition of your own, which ends
   * the run completed.
   */
  maxSteps?: number;
  /**
   * Y1/Y3 (opt-in): external call timeouts + claim TTL. `modelStepMs` applies to every model step
   * (up to the first byte in streaming), `toolMs` applies to every tool execute (tool.timeoutMs
   * overrides per-tool); on timeout, StepTimeoutError flows through the existing failed/retry paths.
   * `claimTtlMs` is the staleness threshold for a 'running' claim (default 30s) — raise it for
   * legitimate tools that run longer than 30s.
   */
  timeouts?: { modelStepMs?: number; toolMs?: number; claimTtlMs?: number };
};

/** `streamText` arguments + durable fields (same scope as runDurable). */
export type StreamDurableArgs = StreamTextOptions & {
  journal: Journal;
  runId: string;
  /** @internal See RunDurableArgs.origin. */
  origin?: InputOrigin;
  /** See RunDurableArgs.trustRecordedInput. */
  trustRecordedInput?: boolean;
  guard?: Guard;
  approvals?: Record<string, boolean>;
  /**
   * WHO answers the `approvals` of this call — the door's reading of its verified principal
   * (@gnldev/auth `answererOf`). The run's `caller` is the run's OWNER (a staff member resuming a customer's
   * run continues it as the customer), so it cannot say who is answering; this does. Absent: derived from
   * `caller` (`user` → the requester, `staff` → staff, nobody → staff, said once). Also recorded as who
   * STARTED the run (`startedBy`), which `approvers` / `fourEyes()` can compare against.
   */
  answerer?: Answerer;
  /** Who may say yes to an approve question; replaces "staff only" (createGnl `approvers`). */
  approvers?: Approvers;
  /** Conversation memory: if provided, thread history is loaded + appended idempotently when the stream
   *  ends. `false` = deliberately none — see RunDurableArgs.memory for what that buys. */
  memory?: Memory | false;
  threadId?: string;
  /** Resource (user) identity — shorthand for `caller: user(resourceId)`. */
  resourceId?: string;
  /** Who is calling — see RunDurableArgs.caller. */
  caller?: Caller | RunIdentity;
  /** Kanal etiketi — XID origin'i ve tekrar sorularının "nereden" bilgisi (bkz. DurableCtx.channel). */
  channel?: string;
  /** Agent registry name — frozen into the `:input` entry so studio /runs can label the run (see RunDurableArgs). */
  agentName?: string;
  /** The caller's name for this unit of work + the address it is unique within — frozen into `:input`
   *  for visibility ONLY, exactly as on runDurable (no runId derivation, no validation; see
   *  RunDurableArgs.workKey for the full bound). Carried here because parity is what keeps chat and
   *  agui, which stream, from being the surfaces where the job's name goes missing. */
  workKey?: string;
  workScope?: WorkScope;
  /** Replay determinism mode (M2). Default `'lenient'` — model-step divergence detection is OFF by default
   *  and warn-only even under `'strict'` (see RunDurableArgs.replay for the full honest bound). */
  replay?: 'strict' | 'lenient';
  /**
   * Processor pipeline. Input/tool processors run exactly the same as in run (BEFORE the model).
   * Output processors in streaming are applied ONLY to messages being persisted (memory append) —
   * text-deltas that have already streamed cannot be retroactively transformed.
   */
  processors?: Processor[];
  /** 8.8 Provider-specific tool-schema compatibility (opt-in): true → default set; array → those rules. */
  schemaCompat?: boolean | ToolSchemaRuleLike[];
  /** W1 (opt-in): per-run cost cap + loop detection. If not provided, no check runs. */
  limits?: RunLimits;
  /**
   * The run's step bound: after this many model steps the run stops, and when its model still asked for tools there it
   * fails with `RunLimitExceededError` (`detail.kind: 'maxSteps'`). Default 12. Recorded with the run; given on a run
   * that exists it REPLACES the recorded bound, as `limits` does: raise it and call again with the same runId, and the
   * run continues after its recorded steps. `stopWhen` is the other kind of stop: a condition of your own, which ends
   * the run completed.
   */
  maxSteps?: number;
  /** §5.3 (opt-in): model-step exclusivity — same semantics as runDurable (see RunDurableArgs). */
  exclusiveModelStep?: { ttlMs?: number };
  /**
   * (a) — opt-in run-level lock (same shape as RunDurableArgs.lock): if provided, a concurrent
   * stream/run of the same runId gets `RunBusyError` at start. The lock is acquired BEFORE streaming and
   * RELEASED when the stream finishes (the same `onFinish` lifecycle the memory-append uses; also
   * released on stream error).
   *
   * FAZ-7: the streamed lock SELF-RENEWS on a ttl/2 heartbeat (parity with runDurable's B4 renew).
   * The old objection — a stream's lifecycle is not function-scoped, so an ABANDONED stream (created,
   * never drained, no abort) would renew forever — is answered with a BOUND instead of a refusal:
   * Renewal is hard-capped by `maxHoldMs` (default STREAM_LOCK_MAX_HOLD_MS = 60min); past the cap the
   * beat stops with a loud warn and TTL reclaims. `ttlMs` is therefore the crash-takeover window
   * again, not a worst-case-duration estimate. Renewal is deliberately NOT chunk-liveness-gated: a
   * long tool call emits no chunks, and pausing renewal there would hand the lock to a takeover
   * mid-run — the exact double-execution this lock prevents.
   */
  lock?: { owner: string; ttlMs: number; maxHoldMs?: number };
  /** H8c: replay-cache RAM threshold (see RunDurableArgs). */
  replayCacheMaxBytes?: number;
  /** H10b: strict tool policy (see RunDurableArgs). */
  toolPolicy?: 'strict' | 'strict-critical';
  /** FAZ-4 (critical profile): refuse a runId re-used with DIFFERENT content — the raw caller input
   *  Is fingerprinted at freeze time; a later call whose fingerprint differs gets
   *  RunInputMismatchError (409, no resumable). Exemption: approvals addressing a toolCallId whose
   *  Journal record is genuinely 'suspended' (the chat approval re-POST carries a grown history). */
  strictInput?: boolean;
  /** FAZ-4: append PII-free refusal records (`idem:conflict:*`) for busy/mismatch/swept conflicts — see idem-ledger.ts. */
  conflictLedger?: boolean;
  /** FAZ-7: 'require' makes the ledger append a PRECONDITION of the refusal — its failure propagates
   *  Instead of warning (never refuse unrecorded). Default 'best-effort'. Only meaningful with conflictLedger. */
  auditOnReject?: 'best-effort' | 'require';
  /**
   * Replay-disclosure policy. 'silent' (default): existing behavior — replayed tool results are
   * indistinguishable to the model, only the result envelope (`replayedToolCalls`) carries the fact.
   * 'explain': a TRANSIENT per-step note (never persisted, never in thread memory) tells the model —
   * strictly AFTER the call was already answered from the journal — that the result is the record of
   * earlier work, so it narrates honestly instead of announcing a fresh success. See withReplayDisclosure.
   */
  replayDisclosure?: 'explain' | 'silent';
  /** The developer's sentence for a repeat question (see question-text.ts); the default when absent or when it answers undefined. */
  questionText?: import('./question-text.js').QuestionTextHook;
  /** What a retention-swept runId's repeat does: 'reject' (the default, on every profile) refuses it with
   *  RunSweptError; 'ignore' runs a RAW id once more on purpose (an id derived from a workKey is always refused:
   *  a new workKey is new work). See run-tombstone.ts. */
  tombstonePolicy?: 'ignore' | 'reject';
  /** FAZ-4: opaque caller identity, bound into the frozen input FIRST-WINS — a different actor
   *  Re-driving the runId gets RunActorMismatchError. Absent on either side = no check (auth-less
   *  Profile has no protection here — documented, not silent). */
  actor?: string;
  /** Y1/Y3: timeouts + claim TTL (see RunDurableArgs). */
  timeouts?: { modelStepMs?: number; toolMs?: number; claimTtlMs?: number };
  /**
   * (b) — streaming block/limit VISIBILITY: invoked ONCE at stream finish when a
   * loop/maxToolCalls/duplicate/tainted block or a durable-tool block sentinel fired during the run.
   * Receives the RAW structured breach `{ kind, message, detail }` (the sentinel's own fields — no
   * invented user-facing message; the app decides what to show its users). Advisory callback: a throw
   * from it is swallowed with a console.warn and never breaks the stream or masks the typed error the
   * terminal promises reject with.
   */
  onBlocked?: (breach: StreamBreach) => void | Promise<void>;
};

/** `generateText` result + suspended tool calls (`interrupts`). */
export type DurableResult = Awaited<ReturnType<typeof generateText>> & {
  interrupts: Interrupt[];
  /** Replay-disclosure envelope (out-of-band, ALWAYS stamped when non-empty): tool calls this run
   *  answered from pre-existing journal records instead of executing. UI/adapters may surface it
   *  (badge, signed suffix); it never enters the model's context by itself — see DurableCtx.replayLog. */
  replayedToolCalls?: Array<{ toolCallId: string; toolName?: string; status: string; origin: 'self' | 'window' }>;
  /**
   * Set ONLY on a result handed back by a carrier that treats a run waiting on a call's OUTCOME question
   * ("did this call's effect happen?" — OutcomeUnknownError) like a run suspended on an approval: the queue's
   * `ctx.run` returns this result instead of throwing, so the job ends its delivery without a failed attempt.
   * The wait is also in `interrupts` (an entry with `outcome: { key }` and no `needs`), so a handler that reads an
   * empty `interrupts` as "finished" does not. No approval answers it: a person does, in `gnl pending`
   * (declareInDoubtDone / declareInDoubtNotDone); then re-drive the run. `runDurable` itself throws OutcomeUnknownError and never
   * sets it. Interim surface (K-4 decides the proper one).
   */
  outcomeUnknown?: OutcomeUnknownInfo;
};

/** What a run waits on when its outcome question is open (DurableResult.outcomeUnknown). */
export interface OutcomeUnknownInfo {
  /** The OutcomeUnknownError's message: what happened and how to answer. */
  message: string;
  /** The call's record (what `gnl pending` lists as `key`). */
  key?: string;
  toolCallId?: string;
  toolName?: string;
  /** The attempt the question is about. */
  attempts?: number;
  /** True when a person answers it (the call's process died or its body threw); absent at the retry ceiling. */
  person?: true;
}

/**
 * Replay-disclosure model note (`replayDisclosure: 'explain'`): wraps the (possibly absent)
 * prepareStep so that the step FOLLOWING a consumed pre-existing record carries one TRANSIENT
 * system note — the model can then narrate honestly ("this result is the record of earlier work,
 * nothing ran now") instead of announcing a fresh success or inventing a reason.
 *
 * THE PANEL RULE STAYS INTACT, by construction: the note exists only AFTER the model already chose
 * to call the tool and the engine already answered it — it cannot influence the call decision. And
 * it is prepareStep-only (a per-step INPUT override), so it is never persisted: neither the journal
 * nor thread memory ever sees it, and later turns start clean — the model stays blind at decision
 * time, informed only while narrating.
 *
 * HONEST BOUNDS: (1) a replay consumed on the FINAL step gets no note — there is no following live
 * step to inject into; the envelope is the fallback there. (2) The note rides in the step's
 * INSTRUCTIONS (the head `system` of the prompt), NOT as a message after the tool result. It was a
 * mid-list `system` message first; measured against a real OpenAI-compatible endpoint (NVIDIA
 * mistral-large-4) that answers 400 — Mistral-family servers (and some local ones) accept `system`
 * only at the head — and the 400 landed exactly on the turn that deduplicated a charge, i.e. the one
 * this note exists for. The head is accepted everywhere. The earlier comment here said "measured fine
 * on OpenAI-compatible"; that was a statement about OpenAI's own endpoint, not the family.
 * (3) STREAM surface: the envelope is a LAZY property on the stream result — empty until the
 * stream is consumed, populated for finish-time readers (host onFinish). It is deliberately NOT
 * emitted on the SSE done frame: the SSE sequence is replay-deterministic (W3) and the envelope
 * differs between first run and replay.
 */
function withReplayDisclosure(prev: ((step: any) => any) | undefined, ctx: DurableCtx): (step: any) => Promise<any> {
  let announced = 0;
  return async (step: any) => {
    const base = prev ? await prev(step) : undefined;
    const log = ctx.replayLog ?? [];
    if (log.length <= announced) return base;
    const seen = log.slice(announced);
    announced = log.length;
    // Only FOREIGN, SUCCEEDED records earn the note: 'self' entries are this very request resuming
    // (saying "earlier request" would be false — denetçi K4), and a denied/reflected record must not
    // be narrated as "work already completed". Everything still reaches the envelope, labelled.
    const fresh = seen.filter((f) => f.origin === 'window' && f.status === 'succeeded');
    if (fresh.length === 0) return base;
    const names = [...new Set(fresh.map((f) => f.toolName ?? f.toolCallId))].join(', ');
    return withInstructionsNote(base, step,
      `[gnl] The result(s) of ${names} above were NOT produced by this request — the same work was ` +
      `already completed earlier and the recorded outcome was returned (nothing executed now). ` +
      `Tell the user this explicitly, in their language: the operation was not performed again; ` +
      `what they see is the record of the earlier one.`);
  };
}

/**
 * A step's prepareStep result with one transient system note added to its instructions — the one transport the
 * engine's notes to the model use (the replay-disclosure note, the attempt note): the instructions ride as the head
 * `system` of the prompt, which every provider family accepts (a mid-list one is not: see withReplayDisclosure).
 */
function withInstructionsNote(base: any, step: any, content: string): any {
  // The instructions this step would have gone out with (a prepareStep override wins over the call's own).
  const b = (base ?? {}) as { instructions?: unknown; system?: unknown };
  const cur = b.instructions ?? b.system ?? step.initialInstructions;
  const head = cur === undefined ? [] : Array.isArray(cur) ? cur : [typeof cur === 'string' ? { role: 'system' as const, content: cur } : cur];
  return { ...(base ?? {}), instructions: [...head, { role: 'system' as const, content }] };
}

/**
 * THE ATTEMPT NOTE (Q6.3, V1, Y6): a call whose success came after more than one attempt — an `idempotent` tool the
 * engine attempted again inside its step, or a call recover() or a person settled after it — is told to the model in
 * the step that receives the success, beside the result: the tool result part is byte-identical to a first-attempt
 * success, and the note names the tool, the call and how many attempts it took. Only this run's own attempts (X3).
 * Always on (not
 * behind `replayDisclosure`), only when the call took more than one attempt, and derived from the call's record
 * (`attempts`, collected in `ctx.attemptLog` wherever the record answers the call), so a continuation after a kill
 * between the success and the next step says the same. Transient like the replay note: never journaled.
 */
function withAttemptNote(prev: ((step: any) => any) | undefined, ctx: DurableCtx): (step: any) => Promise<any> {
  let announced = 0;
  return async (step: any) => {
    const base = prev ? await prev(step) : undefined;
    const log = ctx.attemptLog ?? [];
    if (log.length <= announced) return base;
    const seen = log.slice(announced);
    announced = log.length;
    // How many attempts the call took — never that its last body succeeded (Y6): a call recover() or a person settled
    // after its attempts had a result no body of it returned.
    const lines = seen.map((a) =>
      `'${a.toolName ?? 'tool'}' (call ${providerAliasOf(a.toolCallId)}) took ${a.attempts} attempts: ` +
      `an attempt that did not complete was made again with the same idempotency key.`);
    return withInstructionsNote(base, step, `[gnl] ${lines.join(' ')} The result shown is the call's recorded result.`);
  };
}

/**
 * A stream's tool attempts as they end (Q6.2, `ctx.onToolAttempt`), held until the executor that drives the stream
 * subscribes — its event log is where they are visible (`tool-attempt`). Only the executor path has an event log;
 * a stream nobody subscribes to keeps them in memory for the run's length (one entry per attempt).
 */
function attemptFeed(ctx: DurableCtx): (to: (attempt: ToolAttempt) => void) => void {
  const held: ToolAttempt[] = [];
  let to: ((attempt: ToolAttempt) => void) | undefined;
  ctx.onToolAttempt = (a) => { if (to) to(a); else held.push(a); };
  return (listener) => { to = listener; for (const a of held.splice(0)) listener(a); };
}

function hasSuspend(part: any): boolean {
  return part?.type === 'tool-result' && !!part.output?.__gnl_suspend;
}

/**
 * SORUYU SORANIN KİMLİĞİ YÜZEYE ÇIKAR.
 *
 * Bir alt ajan insan kapısına çarptığında ebeveynin kaydı da askıya giriyor (agent-tool.ts'in
 * `kind:'nested'` sentinel'i). O sentinel ZORUNLU olarak EBEVEYNİN çağrı id'siyle anahtarlanır —
 * askı kaydı, replay ve `consumeExistingRecord` hep o id üzerinden çalışır. Ama o id bir VEKİLDİR:
 * ortada onunla cevaplanabilecek bir soru yok.
 *
 * Vekil id'yi yüzeye çıkarmak ölçülen bir tuzaktı. Standart istemci sözleşmesi
 * `approvals[interrupt.toolCallId] = true` göndermek; onu yapan istemci sessiz bir no-op döngüsüne
 * giriyordu — ebeveyn askı kolunu geçiyor, çocuk `{ebeveynId:true}` ile yeniden koşuyor, çocuğun
 * confirm'ü kendi id'sini bulamıyor, yine askı; her turda da sahte bir insan-onayı izi. `false`
 * verildiğinde daha sessiz: ebeveyn 'denied' yazılıyor, çocuk koşumu sonsuza dek yetim kalıyor.
 *
 * Bu yüzden yüzeye ÇOCUĞUN interrupt'ları çıkar: kendi toolCallId'leri, kendi reason'ları, alt-ajan
 * bağlamı reason'a eklenmiş hâlde. Genişletme BURADA — koşumun interrupt'larının toplandığı tek
 * noktada — yapılıyor, sentinel üretiminde değil: journal'daki kayıt (ve onu okuyan askı merdiveni)
 * olduğu gibi kalıyor, değişen yalnız çağırana DÖNEN liste. Çok kademeli devirde de kendiliğinden
 * çalışır: çocuğun `res.interrupts`'i de aynı noktadan geçtiği için torunun kimliği yukarı taşınır.
 *
 * EXPORTED, ve sebebi ölçülmüş bir arızadır: bu dosya koşumun interrupt'larını doğru topluyordu ama
 * ÜÇ yüzey (server/sse.ts + studio/sse.ts `interruptsFromSteps`, studio'nun onay gelen kutusu)
 * interrupt'ı motordan değil kendi başına türetiyordu — step part'larından ya da journal'daki askılı
 * tool kaydından ham `__gnl_suspend` sentinel'ini çekerek. O sentinel ZORUNLU olarak vekilin
 * id'siyle anahtarlıdır (askı kaydı, replay ve `consumeExistingRecord` hep o id üzerinden çalışır),
 * yani o yüzeylerden onaylayan insan tam da durable-tool'un bilinçle yok saydığı kimliği
 * gönderiyordu: sessiz no-op. Dönüşüm ÜÇ yerde kopyalanmaz — ham sentinel'i alıp yüzeye çıkacak
 * listeyi döndüren tek fonksiyon budur. `limitBreachFromSteps`/`blockedFromSteps`'in ihraç
 * edilmesiyle aynı sözleşme: motorun bildiğini yüzeyler yeniden keşfetmesin.
 */
export function surfacedInterrupts(sus: any): Interrupt[] {
  const nested = sus?.kind === 'nested' ? sus.nested : undefined;
  const inner: any[] = nested?.interrupts ?? [];
  if (!inner.length) return [sus as Interrupt];
  return inner.map((i) => ({
    // Addressed from this run (guard.ts addressedId) — a no-op for a record written addressed, the
    // address for one written by a version that stored the child's bare id.
    toolCallId: addressedId(sus.toolCallId, i.toolCallId),
    toolName: i.toolName,
    args: i.args,
    // What a person reads names the sub-agent, not its run id; the id rides in `delegatedTo`.
    reason: `The ${nested.agent ? `'${nested.agent}' ` : ''}sub-agent asks: ${i.reason ?? 'approval required'}`,
    ...(i.semPair ? { semPair: i.semPair } : {}),
    ...(i.needs ? { needs: i.needs } : {}),
    // A descendant's OUTCOME question stays one at every depth (T3): named by its call's record, never an approval.
    ...(i.outcome ? { outcome: i.outcome } : {}),
    delegatedTo: { runId: nested.runId, ...(nested.agent ? { agent: nested.agent } : {}), ...(i.delegatedTo ? { via: i.delegatedTo } : {}) },
  }));
}

// The sentinel returned when durable-tool.ts's loop/maxToolCalls gate is blocked
// (see the limits.ts header — since the AI SDK swallows tool-execute errors, this sentinel is
// used instead of THROWING; the SAME mechanism as suspend, composeStopWhen stops the loop).
function hasLimitExceeded(part: any): boolean {
  return part?.type === 'tool-result' && !!part.output?.__gnl_limit_exceeded;
}

/**
 * Converts the FIRST sentinel found via `hasLimitExceeded` into a real error (see runDurableInner).
 * Decision #2: @gnldev/server sse.ts also uses this at the end of the stream — the sentinel does not
 * leak to the client, the breach is converted into an SSE `error` event ({code, detail}). This is
 * why it is EXPORTED.
 */
export function limitBreachFromSteps(steps: any[]): { kind: 'loop' | 'maxToolCalls' | 'maxSteps' | 'duplicateSideEffect' | 'taintedSideEffect'; message: string; detail: any } | undefined {
  for (const step of steps ?? []) {
    for (const part of step.content ?? []) {
      if (hasLimitExceeded(part)) return part.output.__gnl_limit_exceeded;
    }
    const bound = stepBoundBreachOf(step);
    if (bound) return bound;
  }
  return undefined;
}

/** Whether something in `step` stopped the run before its answer: a suspended call, a limit, a block. */
function stepStopsRun(step: any): boolean {
  return stepBoundBreachOf(step) !== undefined || stoppedByCall(step);
}
function stoppedByCall(step: any): boolean {
  return Array.isArray(step?.content) && step.content.some((p: any) => hasSuspend(p) || hasLimitExceeded(p) || hasBlocked(p));
}

// K1: durable-tool's block sentinel (SideEffectRetryBlocked/RetryLimit/RunBusy) — since the AI SDK
// swallows tool-execute throws, it is NOT thrown, a sentinel is returned instead (see durable-tool blockedOrThrow).
function hasBlocked(part: any): boolean {
  return part?.type === 'tool-result' && !!part.output?.__gnl_blocked;
}

/**
 * K1: return the FIRST `__gnl_blocked` sentinel — SAME contract as limitBreachFromSteps:
 * @gnldev/server sse.ts / @gnldev/agui use this at the end of the stream (the sentinel does not leak
 * to the client, it is converted into an error event). This is why it is EXPORTED.
 */
export function blockedFromSteps(steps: any[]): { toolCallId: string; toolName: string; code: string; message: string; detail?: any } | undefined {
  for (const step of steps ?? []) {
    for (const part of step.content ?? []) {
      if (hasBlocked(part)) return part.output.__gnl_blocked;
    }
  }
  return undefined;
}

// K1: sentinel's code → the original typed error (whatever durable-tool would have thrown outside the loop).
export function errorFromBlocked(b: { code: string; message: string; detail?: any }): Error {
  if (b.code === 'SideEffectRetryBlockedError') return new SideEffectRetryBlockedError(b.message, b.detail);
  if (b.code === 'RetryLimitExceededError') return new RetryLimitExceededError(b.message, b.detail);
  if (b.code === 'OutcomeUnknownError') return new OutcomeUnknownError(b.message, b.detail);
  // A worker already inside the loop when the operator
  // condemned the run — durable-tool refuses the NEW side effect via this sentinel (see the gate there).
  if (b.code === 'CompensatedRunError') return new CompensatedRunError(b.detail?.runId ?? 'unknown');
  if (b.code === 'RunBusyError') return new RunBusyError(b.message);
  // A refusal this version does not know keeps its name: called busy, it asked for the same call again, for ever.
  return Object.assign(new Error(b.message), { name: b.code, detail: b.detail });
}

/**
 * K1/W1 (B): converts the FIRST blocked/limit sentinel in the `steps` array into a real
 * typed error. runDurableInner uses this; it is also EXPORTED for code that consumes streamDurable
 * DIRECTLY (manually reading fullStream, not @gnldev/server sse.ts / @gnldev/agui) — pass it onFinish's
 * `ev.steps`: if a sentinel exists, it returns the TYPED error, otherwise `undefined` (the sentinel
 * itself never leaks outward). Uses the SAME scan order as blockedFromSteps/limitBreachFromSteps —
 * the conversion logic lives in ONE place (no duplication): runDurableInner also calls this function.
 */
export function streamFinishError(steps: any[]): Error | undefined {
  const blocked = blockedFromSteps(steps);
  if (blocked) {
    const err = errorFromBlocked(blocked);
    // A STEP THAT WAITS ON AN OUTCOME QUESTION AND ON AN APPROVAL waits on both (Y8(b), R25): the approvals its other
    // calls asked ride on the error (`alsoAsked`), so a parent delegating to this run surfaces each — the approval as
    // an approval — instead of the outcome question alone (measured: the approval was visible only in pendingWork).
    if (err instanceof OutcomeUnknownError) {
      const asked: Interrupt[] = [];
      for (const step of steps ?? []) for (const part of step.content ?? []) if (hasSuspend(part)) asked.push(...surfacedInterrupts(part.output.__gnl_suspend));
      if (asked.length) Object.defineProperty(err, 'alsoAsked', { value: asked, enumerable: false, configurable: true });
    }
    return err;
  }
  const limitBreach = limitBreachFromSteps(steps);
  if (limitBreach) {
    return limitBreach.kind === 'loop'
      ? new ToolLoopDetectedError(limitBreach.message, limitBreach.detail as any)
      : limitBreach.kind === 'duplicateSideEffect'
        ? new DuplicateSideEffectError(limitBreach.message, limitBreach.detail as any)
        : limitBreach.kind === 'taintedSideEffect'
          ? new TaintedSideEffectError(limitBreach.message, limitBreach.detail as any)
          : new RunLimitExceededError(limitBreach.message, limitBreach.detail as any);
  }
  return undefined;
}

/**
 * The error of a stream stopped by something no answer continues: a limit, a call past its retries. A block that waits
 * (a person's answer, a call's outcome, a call another attempt holds) is none: the run waits. The code is the wire's.
 */
function stoppedForGood(steps: any[]): Error | undefined {
  const blocked = blockedFromSteps(steps);
  if (blocked && blocked.code !== 'RetryLimitExceededError') return undefined;
  const limit = blocked ? undefined : limitBreachFromSteps(steps);
  const err = streamFinishError(steps);
  if (!err || !(blocked || limit)) return undefined;
  return Object.assign(err, { code: blocked ? BLOCKED_ERROR_CODES.RetryLimitExceededError : limit!.kind === 'loop' ? LIMIT_ERROR_CODES.toolLoopDetected : LIMIT_ERROR_CODES.runLimitExceeded });
}

/**
 * (b): the normalized breach handed to `StreamDurableArgs.onBlocked`. ONE shape for both
 * sentinel families, REUSING the existing kinds: a limit sentinel keeps its `kind`
 * ('loop' | 'maxToolCalls' | 'duplicateSideEffect' | 'taintedSideEffect'), a run stopped at its step bound is 'maxSteps'; a durable-tool block
 * sentinel uses its error `code` as the kind ('SideEffectRetryBlockedError' | 'RetryLimitExceededError' |
 * 'CompensatedRunError' | 'RunBusyError'). `message`/`detail` are the sentinel's RAW fields — nothing
 * user-facing is invented here.
 */
export interface StreamBreach {
  kind: 'loop' | 'maxToolCalls' | 'maxSteps' | 'duplicateSideEffect' | 'taintedSideEffect' | (string & {});
  message: string;
  detail?: unknown;
}

// (b): normalize the FIRST sentinel (same scan order as streamFinishError — blocked first)
// into the StreamBreach shape for the onBlocked callback. For a blocked sentinel without `detail`,
// fall back to `{ toolCallId, toolName }` so the app can still identify the blocked call.
function streamBreachFromSteps(steps: any[]): StreamBreach | undefined {
  const blocked = blockedFromSteps(steps);
  if (blocked) return { kind: blocked.code, message: blocked.message, detail: blocked.detail ?? { toolCallId: blocked.toolCallId, toolName: blocked.toolName } };
  const limitBreach = limitBreachFromSteps(steps);
  if (limitBreach) return { kind: limitBreach.kind, message: limitBreach.message, detail: limitBreach.detail };
  return undefined;
}

// (b) — terminal-promise reject: the awaited-result promises a happy-path consumer reads
// (`result.text` first among them) must REJECT with the typed `streamFinishError(steps)` error when a
// block/limit sentinel fired, mirroring runDurable's throw. DELIBERATELY EXCLUDED (they keep the
// sentinel contract): `steps` (@gnldev/server sse.ts, @gnldev/agui and @gnldev/studio `await result.steps`
// WITHOUT a catch and post-scan it — rejecting it would replace their structured terminal error with a
// generic one), `finishReason`/`usage` (@gnldev/studio's pipe awaits them even on the breach path — a
// reject would blank its `done` event), `request`/`warnings` (resolve BEFORE stream finish — gating
// them on `steps` would delay them), and the streams themselves (`fullStream`/`textStream`).
const STREAM_BREACH_REJECT_PROPS = new Set([
  'text', 'reasoningText', 'reasoning', 'sources', 'files', 'content',
  'toolCalls', 'staticToolCalls', 'dynamicToolCalls',
  'toolResults', 'staticToolResults', 'dynamicToolResults',
  'totalUsage', 'response', 'providerMetadata',
]);

// THE PROMISES THAT DESCRIBE THE RUN'S END: those above, and the ones a limit or a block leaves readable. A stream that
// ended with an error rejects every one of them with THAT error (`RunEndingGate.promises`): what they would resolve to
// is what a finished run says, or nothing at all (`finishReason: 'other'`, a usage of undefined counts). `steps` too,
// though each step in it did finish: canceled in its last call, a run's `steps` are a completed run's to the letter.
// What the finished steps did and used is told where nothing claims the run ended: the `finish-step` parts,
// `onStepFinish`, the run's records. Not here: `request` and `warnings`, which say what was asked, not how it ended.
const STREAM_END_PROPS = new Set([...STREAM_BREACH_REJECT_PROPS, 'finishReason', 'rawFinishReason', 'usage', 'steps', 'finalStep', 'responseMessages', 'output', 'experimental_output']);

/**
 * Second job of the same Proxy (see guardStreamTerminalPromises): hand the OUTPUT-PROCESSED value to
 * the caller instead of the model's raw one, for the two properties the processor contract actually
 * covers. Receives the already-resolved raw value plus the run's steps; returns what the getter
 * resolves with, and rejects with what the processor chain threw.
 */
type TerminalMask = (prop: string, value: unknown, steps: any[]) => Promise<unknown>;

/** `responseMessages` as the output processors returned it: the turn's messages are theirs, what came before the turn's steps stays. */
const messagesProcessed = (value: unknown, steps: readonly any[], processed: unknown): unknown =>
  Array.isArray(value) && Array.isArray(processed)
    ? [...value.slice(0, value.length - steps.reduce((n, s) => n + (s?.response?.messages?.length ?? 0), 0)), ...processed]
    : value;

/**
 * The members of a generated result that say the same `{text, messages}` view under another name: `responseMessages`, and
 * `output` when it is the answer's text (no structured output was asked for). A structured `output` is parsed from the
 * model's own text and stays raw, as `steps` and `content` do.
 */
function sameViewProcessed(result: any, pout: ProcessorOutput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(result.responseMessages)) out.responseMessages = messagesProcessed(result.responseMessages, result.steps ?? [], pout.messages);
  let output: unknown;
  try { output = result.output; } catch { /* the library's "no output was generated": left as it is */ }
  if (typeof output === 'string') out.output = pout.text;
  return out;
}

// Wraps the streamText result in a Proxy: the listed promise getters are gated on `steps` (which
// resolves at the same finish point — no dependence on our own callbacks firing, so no new hang path)
// and reject with the typed error if a sentinel is present. Everything else passes through untouched
// (methods bound to the raw result so private state keeps working). Each wrapped promise gets a no-op
// catch attached so merely ACCESSING a property on a breached run never becomes an unhandled rejection.
//
// `mask` (only passed when output processors exist) runs AFTER the breach gate: a breached run keeps
// rejecting with the typed error, and only a clean run's value is transformed.
/** The ending-write errors a caller-facing stream ended with: an executor reads them as `run_ending_not_recorded`. */
const endingRefusals = new WeakSet<object>();
/** Whether `e` is the store's refusal of a run's ending write, as a stream of the run ended with it. @internal */
export function isEndingRefusal(e: unknown): boolean {
  return typeof e === 'object' && e !== null && endingRefusals.has(e);
}

/** How long what a refused stream already holds may wait to be read before the stream errors (an error drops what is unread). */
const UNREAD_BEFORE_ERROR_MS = 5_000;

/** Waits until the reader has read what `controller` holds (or stops reading), so the error that follows drops nothing. */
async function drained(controller: TransformStreamDefaultController<unknown>): Promise<void> {
  const until = Date.now() + UNREAD_BEFORE_ERROR_MS;
  while ((controller.desiredSize ?? 0) < 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
}

/** What a stream result asks of its run's ending. `canceled`: the cancel it ends with, once the run knows it. */
interface RunEndingGate {
  /** Waits for the ending's write: rejects with the store's refusal, or with the run's cancel. */
  recorded(): Promise<void>;
  canceled(): RunCanceledError | undefined;
  /** The error the run failed with, of a run nobody canceled (once its stream has ended). */
  failure(): { error: unknown } | undefined;
  /**
   * What the result's promises reject with, or undefined. Known before the caller's `onFinish`/`onError` is called: one
   * that awaits a promise of the result it was handed is answered (the stream itself ends only after that callback).
   */
  promises(): Promise<{ error: unknown } | undefined>;
}

/** The ending's answer: undefined when recorded (or no ending to wait for), else the store's error, marked. */
async function endingAnswer(ending: () => Promise<void>): Promise<unknown> {
  try {
    await ending();
    return undefined;
  } catch (e) {
    if (typeof e === 'object' && e !== null && !(e instanceof RunCanceledError)) endingRefusals.add(e);
    return e ?? new Error('the run\'s ending was not recorded');
  }
}

/** A stream that breaks (it throws, no last part) breaks for its reader once the run's ending is recorded: with its cancel, if that is how it ended. */
function brokenOnceRecorded(stream: ReadableStream<unknown>, ending: RunEndingGate): ReadableStream<unknown> {
  const reader = stream.getReader();
  return new ReadableStream<unknown>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        await endingAnswer(ending.recorded);
        controller.error(ending.canceled() ?? error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

/**
 * THE RUN'S PART STREAM, GATED ON ITS ENDING: what closes the run is held until the ending is recorded — the `finish`
 * part, and a `finish-step` until a later part shows it was not the last step's. Recorded: they go out and the stream
 * ends. Refused: they never go out; an `error` part with the store's error goes out instead, and the stream then ends
 * with that error (`hard`, a caller's `fullStream`) or closes (`soft`, the source the result's own helpers read — their
 * output is ended with the error by `tailGated`, the outermost layer, so no layer between drops the error part).
 * A run CANCELED while it streamed ends the same way, with `RunCanceledError`; only its `finish` is kept back, its last
 * step did finish. ONE ENDING: an `error` part waits here too, until what follows it, because the run learns whether it
 * is canceled only while that part is handled; of a canceled run it is not sent (the step that found the cancel, a
 * provider that failed after it), the cancel's own is, last. A run that FAILED: its `error` part is the last one too, once,
 * after the `finish-step` the model's stream closed with; its `finish` is not sent, it did not finish.
 */
function partsGated(stream: ReadableStream<unknown>, ending: RunEndingGate, hard: boolean): ReadableStream<unknown> {
  let held: unknown[] = [];
  let errorSent = false;
  const typeOf = (part: unknown) => (part as { type?: unknown } | null)?.type;
  const sendHeld = (controller: TransformStreamDefaultController<unknown>, parts: unknown[]) => {
    for (const h of parts) {
      if (typeOf(h) === 'error') { if (ending.canceled()) continue; errorSent = true; }
      controller.enqueue(h);
    }
    held = [];
  };
  return brokenOnceRecorded(stream, ending).pipeThrough(new TransformStream<unknown, unknown>({
    transform(chunk, controller) {
      const type = typeOf(chunk);
      if (type === 'finish' || type === 'finish-step' || type === 'error') { held.push(chunk); return; }
      sendHeld(controller, held);
      controller.enqueue(chunk);
    },
    async flush(controller) {
      const refused = await endingAnswer(ending.recorded);
      const failed = refused === undefined ? ending.failure() : undefined;
      if (failed) {
        const error = errorSent ? [] : [held.find((h) => typeOf(h) === 'error') ?? { type: 'error', error: failed.error }];
        sendHeld(controller, [...held.filter((h) => typeOf(h) === 'finish-step'), ...error]);
        return;
      }
      if (refused === undefined) { sendHeld(controller, held); return; }
      // What an error of the run's own had already let out is not kept back by the ending's refusal.
      if (refused instanceof RunCanceledError) sendHeld(controller, held.filter((h) => typeOf(h) !== 'finish'));
      else sendHeld(controller, held.slice(0, held.map(typeOf).lastIndexOf('error') + 1));
      controller.enqueue({ type: 'error', error: refused });
      if (!hard) return;
      await drained(controller);
      throw refused;
    },
  }));
}

/**
 * The outermost layer of a stream the caller reads (text, a helper's output, a response body): on a refused ending it
 * ends with the store's error once what it holds is read. `sseDone`: a response body, whose closing `data: [DONE]`
 * (the model library's clean end of a chat stream) is not sent for a run whose ending was refused.
 */
function tailGated(stream: ReadableStream<unknown>, ending: RunEndingGate, sseDone = false): ReadableStream<unknown> {
  let last: unknown;
  let has = false;
  const isDone = (c: unknown) => (typeof c === 'string' ? c : c instanceof Uint8Array ? new TextDecoder().decode(c) : '').trim() === 'data: [DONE]';
  return stream.pipeThrough(new TransformStream<unknown, unknown>({
    transform(chunk, controller) {
      if (!sseDone) { controller.enqueue(chunk); return; }
      if (has) controller.enqueue(last);
      last = chunk; has = true;
    },
    async flush(controller) {
      const refused = await endingAnswer(ending.recorded);
      if (has && !(refused !== undefined && isDone(last))) controller.enqueue(last);
      if (refused === undefined) return;
      await drained(controller);
      throw refused;
    },
  }));
}

/** A `Response` whose body is `tailGated`, the status and headers kept. */
function responseGated(made: Response, ending: RunEndingGate): Response {
  if (!made.body) return made;
  return new Response(tailGated(made.body, ending, true) as ReadableStream<Uint8Array>, { status: made.status, statusText: made.statusText, headers: made.headers });
}

interface NodeResponseLike { writeHead(status: number, headers: Record<string, string>): unknown; write(chunk: Uint8Array, done?: (e?: unknown) => void): unknown; end(): unknown; destroy(error?: unknown): unknown }

/** A gated `Response` piped to a Node response: a body that errors ABORTS it (`destroy`), never ends it as finished. */
function pipeResponse(made: Response, res: NodeResponseLike): void {
  const headers: Record<string, string> = {};
  made.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(made.status, headers);
  // What was written before the error reaches the client first (the error part): the abort waits for the last write.
  let written: Promise<void> = Promise.resolve();
  void (async () => {
    try {
      if (made.body) {
        for await (const chunk of made.body as unknown as AsyncIterable<Uint8Array>) {
          written = new Promise<void>((r) => { res.write(chunk, () => r()); });
        }
      }
      res.end();
    } catch (e) {
      await Promise.race([written, new Promise<void>((r) => setTimeout(r, UNREAD_BEFORE_ERROR_MS))]);
      res.destroy(e);
    }
  })();
}

/**
 * The result's members that hand out its stream, each gated on the run's ending (THE STREAM'S LAST CHUNK WAITS FOR
 * THE RUN'S ENDING). The model library's own helpers build them, reading the `soft` part stream (`this.stream`); the
 * gate wraps only what they hand out. `null`: not one of them.
 */
function streamMember(target: any, prop: string, receiver: any, ending: RunEndingGate): unknown {
  // The result as its own helpers see it: `this.stream` is the soft part stream (made only for a member that reads it).
  const soft = (): any => new Proxy(target, {
    get(t: any, p, r) {
      if (p === 'stream') return partsGated(Reflect.get(t, 'stream', t), ending, false);
      const v = Reflect.get(t, p, r);
      return typeof v === 'function' ? v.bind(r) : v;
    },
  });
  const call = (name: string, args: unknown[]) => (Reflect.get(target, name, target) as (...a: unknown[]) => unknown).apply(soft(), args);
  switch (prop) {
    case 'stream': case 'fullStream': return partsGated(Reflect.get(target, 'stream', target), ending, true);
    case 'textStream': case 'partialOutputStream': case 'experimental_partialOutputStream': case 'elementStream':
      return tailGated(Reflect.get(target, prop, soft()) as ReadableStream<unknown>, ending);
    case 'toUIMessageStream': return (o?: unknown) => tailGated(call('toUIMessageStream', [o]) as ReadableStream<unknown>, ending);
    case 'toUIMessageStreamResponse': return (o?: unknown) => responseGated(call('toUIMessageStreamResponse', [o]) as Response, ending);
    case 'toTextStreamResponse': return (i?: unknown) => responseGated(call('toTextStreamResponse', [i]) as Response, ending);
    case 'pipeUIMessageStreamToResponse': return (res: NodeResponseLike, o?: unknown) => pipeResponse(responseGated(call('toUIMessageStreamResponse', [o]) as Response, ending), res);
    case 'pipeTextStreamToResponse': return (res: NodeResponseLike, i?: unknown) => pipeResponse(responseGated(call('toTextStreamResponse', [i]) as Response, ending), res);
    case 'consumeStream': {
      const f = Reflect.get(target, prop, target) as (...a: unknown[]) => unknown;
      return (...a: unknown[]) => f.apply(receiver, a);
    }
    default: return null;
  }
}

function guardStreamTerminalPromises<T extends object>(raw: T, mask?: TerminalMask, ending?: RunEndingGate): T {
  const cache = new Map<string, Promise<unknown>>();
  return new Proxy(raw, {
    get(target: any, prop, receiver) {
      // THE STREAM'S LAST CHUNK WAITS FOR THE RUN'S ENDING: a caller who reads a stream, or a server or chat UI that reads
      // it through the result's helpers, is told a refused ending write as the stream's error, never a clean finish.
      if (ending && typeof prop === 'string') {
        const member = streamMember(target, prop, receiver, ending);
        if (member !== null) return member;
      }
      if (typeof prop === 'string' && STREAM_END_PROPS.has(prop)) {
        let gated = cache.get(prop);
        if (!gated) {
          gated = (async () => {
            const breachRejects = STREAM_BREACH_REJECT_PROPS.has(prop);
            const masked = mask !== undefined && (prop === 'responseMessages' || prop === 'output'); // read by the mask, readable on a block
            const read = Promise.all([Reflect.get(target, prop, target), breachRejects || masked ? target.steps : undefined]);
            read.catch(() => { /* thrown below, once the ending is known */ });
            // The run's ending, once known, comes before what the steps say: canceled, a write the store refused, the
            // error it failed with (whichever step that was: a late failure has steps behind it, not an answer).
            const ended = await ending?.promises();
            if (ended) throw ended.error;
            const [value, steps] = await read;
            if (!breachRejects) return masked && !streamFinishError(steps ?? []) ? await mask(prop, value, steps ?? []) : value;
            const err = streamFinishError(steps ?? []);
            if (err) throw err;
            return mask ? await mask(prop, value, steps ?? []) : value;
          })();
          gated.catch(() => { /* pre-handled — the rejection is delivered to whoever awaits the getter */ });
          cache.set(prop, gated);
        }
        return gated;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as T;
}

// Query for semantic recall: the text of the most recent user message (string content or text parts).
function lastUserText(messages: any[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      const t = m.content.filter((p: any) => typeof p?.text === 'string').map((p: any) => p.text).join(' ');
      if (t) return t;
    }
  }
  return undefined;
}

/**
 * The caller's callback for the end (`onEnd`, or `onFinish`, its older name), taken out of the options: the engine calls it,
 * once the run's end is known. Left there, an `onEnd` stood in the engine's own finish callback's place in the model
 * library, and the run's end was written by nobody.
 */
function takeFinishCallback(options: any): ((ev: any) => unknown) | undefined {
  const own = options.onEnd ?? options.onFinish;
  delete options.onEnd;
  delete options.onFinish;
  return own;
}

/** The processors' per-step hook, before the caller's own step callback (`onStepEnd`, or `onStepFinish`, its older name). */
function setStepHook(options: any, onStep: (step: any) => Promise<void>): void {
  const own = options.onStepEnd ?? options.onStepFinish;
  delete options.onStepEnd;
  options.onStepFinish = own ? async (step: any) => { await onStep(step); await own(step); } : onStep;
}

/** The engine's step bound for a run that was given neither a bound nor a stop condition. */
const DEFAULT_MAX_STEPS = 12;

/**
 * When the loop stops: at a suspended or refused call, at a step hook's failure, at the caller's own `stopWhen`, or at
 * the run's step bound (its agent's `maxSteps`, `maxSteps` of the call, or the default).
 *
 * ONLY THE BOUND IS A LIMIT. A `stopWhen` is the developer's deliberate stop and the run it ends is complete. The bound
 * is asked last: it is a breach only when nothing else stopped the run at that step. The model library asks at all only
 * when the loop would go on (the step's calls are answered), so a run whose last allowed step is its answer never gets here.
 */
function composeStopWhen(runId: string, stopWhen: any, stepHookFailure?: StepHookFailure): (opts: any) => Promise<boolean> {
  const given: any[] = stopWhen === undefined || stopWhen === null ? [stepBound(DEFAULT_MAX_STEPS)] : Array.isArray(stopWhen) ? stopWhen : [stopWhen];
  const bounds = given.filter((f) => stepBoundOf(f) !== undefined);
  const own = given.filter((f) => stepBoundOf(f) === undefined);
  return async (opts) => {
    const last = opts.steps[opts.steps.length - 1];
    // A per-step hook that threw must end the loop even though the SDK swallowed the throw — without
    // this the run keeps stepping and finishes successfully, which is the opposite of what a blocking
    // processor asked for.
    if (stoppedByCall(last) || stepHookFailure?.error !== undefined) return true;
    if ((await Promise.all(own.map((f) => f(opts)))).some(Boolean)) return true;
    const hit = bounds.find((f) => f(opts));
    if (!hit) return false;
    const limit = stepBoundOf(hit)!;
    markStepBoundBreach(last, {
      kind: 'maxSteps',
      message:
        `@gnldev/durable: run '${runId}' reached its step bound (maxSteps: ${limit}) while its model still asked for tools, so it has no ` +
        `final answer. Every finished step is recorded. To continue it, resume the same runId with a higher \`maxSteps\` ` +
        `(resumeRun, runDurable or streamDurable: it replaces the recorded bound).`,
      detail: { kind: 'maxSteps', value: opts.steps.length, limit },
    });
    return true;
  };
}

/**
 * The journal shape of one human answer, as 0.18 kept it (`<run>:approval:<id>`). The engine no longer reads or writes
 * it: an answer is the store's (`answerQuestion` / `readAnswers`), and `gnl upgrade` carries this shape there
 * (store/upgrade/questions.ts, read with `decisionOf`).
 *
 * WHY IT IS NO LONGER A BARE BOOLEAN. `true` is a decision with no author, no time and no state, and
 * all three were load-bearing:
 *   - WHO: the audit trail could not attribute an approval, and `precision@suspend` counted an
 *     operator's click and the requester's click in the same bucket.
 *   - WHEN: an answer and a leftover row were indistinguishable.
 *   - STATE: first-decision-wins made a not-yet-executed `true` unbeatable, so a later "Deny" lost.
 *     MEASURED: approve → the turn crashed → deny → the card was charged. No attacker involved;
 *     an operator's own two clicks and one ordinary crash.
 *
 * READ COMPATIBILITY IS PART OF THE SHAPE, not an afterthought: journals in the field hold bare
 * booleans and the `attempt`-scope spent sentinel. Both keep their meaning (see `decisionOf`), so
 * this is additive — no migration, no reader that has to know which era a row came from.
 */
export interface ApprovalRecord {
  v: 1;
  decision: boolean;
  at: number;
  /** The run's ownership stamp when the surface knows it (see registry's sealed identity / Studio's actorOf). Not who answered: see `answeredBy`. */
  actor?: string;
  /** WHO answered — the verified identity of the answerer (`operator:veli`, an end user's own id, `slack:T:U`). Absent when the door did not name one. */
  answeredBy?: string;
  /** What the answerer was: `'staff'` (an authorised person) or `'requester'` (the person the work is for). */
  answeredAs?: AnsweredAs;
  /**
   * What this yes covers. `'approve'` — an authorised person's yes, which answers a confirm question too;
   * `'confirm'` — the requester's consent, which does not answer an approve question. Absent on a row from
   * before this field existed: read as `'approve'` (it was given under the rules then in force).
   */
  grants?: QuestionNeeds;
  /**
   * The input fingerprint of the request that carried this answer (K-7b B64), kept on the write that records the
   * answer. A later request with the same approval and the same fingerprint is that request resent (an at-least-once
   * retry after a lost response), not new content. Absent on an answer recorded before this field (B66).
   */
  requestHash?: string;
}

/**
 * The decision inside a row, whichever era wrote it. `undefined` = "no answer yet" (missing row,
 * spent slot, or anything unrecognised — an unreadable row must never read as approval).
 */
export function decisionOf(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw; // legacy row, still a decision
  if (typeof raw === 'object' && raw !== null && (raw as ApprovalRecord).v === 1) {
    const d = (raw as ApprovalRecord).decision;
    return typeof d === 'boolean' ? d : undefined;
  }
  return undefined;
}

/** An id as a person at the parent sees it, each hop reduced to the provider's own id (`<parent>/<child>` hop by hop). */
const providerAliasOf = (id: string): string => id.split('/').map(providerIdOf).join('/');

/**
 * Approvals keyed by a PROVIDER's id (`call_0`), turned into the GNL id of the one open question that
 * carries it. Compatibility, not the contract: the interrupt a caller reads names the GNL id. An answer
 * that names no open question stays as it is (it is then no answer to anything — `resolveApprovals` drops a
 * yes for a question nobody asked); one that names several is refused whole, nothing
 * recorded (`AmbiguousApprovalKeyError`) — a yes must not land on a question it was not meant for.
 */
function bindProviderAliases(open: ReadonlyMap<string, OpenQuestion>, runId: string, approvals: Record<string, boolean>): Record<string, boolean> {
  const aliases = Object.keys(approvals).filter((k) => !isGnlCallId(k));
  if (aliases.length === 0) return approvals;
  const out: Record<string, boolean> = {};
  for (const [key, decision] of Object.entries(approvals)) {
    if (!aliases.includes(key) || open.has(key)) { out[key] = decision; continue; }
    // A question asked again has an identity of its own (K-12): an answer given by the provider's bare id is the first
    // question's, and never answers a later one.
    const hits = [...open.keys()].filter((id) => providerAliasOf(id) === key && !isAskedAgainId(id));
    if (hits.length > 1) throw new AmbiguousApprovalKeyError({ runId, key, candidates: hits });
    const target = hits[0] ?? key;
    // The same question answered under both names: the GNL id's own answer stands.
    if (target !== key && Object.hasOwn(approvals, target)) continue;
    out[target] = decision;
  }
  return out;
}

/**
 * The run's OPEN questions, by id: its suspended tool calls and the questions its sub-agents surfaced
 * through them (addressed `<delegation id>/<child id>`). A call whose attempt's outcome is unknown — left
 * `running` by a process that died, `failed` by a side-effecting body that threw, or a 0.18 gate question
 * over such an attempt — is NOT among them: whether its effect happened is the outcome question, which an
 * approval does not answer (durable-tool owesOutcomeQuestion; answered through pending-work.ts).
 *
 * This is the one place "was this asked?" is answered, and with it "which kind of question is it?"
 * (`needs`: confirm or approve) — what `resolveApprovals` reads to ignore an answer nobody asked for and to
 * decide who may give the one that was asked.
 */
async function openQuestions(journal: Journal, runId: string, max = 500): Promise<Map<string, AskedQuestion>> {
  const out = new Map<string, AskedQuestion>();
  type Sus = { kind?: string; needs?: unknown; toolCallId?: string; toolName?: string; args?: unknown; nested?: { runId?: string; interrupts?: Array<{ toolCallId?: string; toolName?: string; args?: unknown; needs?: unknown; kind?: string }> } };
  type Rec = { status?: string; sideEffect?: boolean; mirrorOf?: string; toolName?: string; input?: unknown; output?: { __gnl_suspend?: Sus } };
  // The run's calls, each its own row in the store (its `result` the question's sentinel, written with the question's
  // row in one transaction): a call-mode call's record, a windowed call's mirror (B4 S4) — a mirror whose row also
  // points at its window is still the call's question (a row with no record yet reads as none).
  const recs: Array<{ id: string; rec: Rec | undefined }> = [];
  const s = await scopeOf(journal, 'openQuestions');
  for (const r of await s.store.toolCalls.listRunCalls({ ...s.at, runId })) {
    if (r.dedupe !== 'call') continue;
    recs.push({ id: r.toolCallId, rec: recordOfRow(r) as Rec | undefined });
  }
  for (const { id, rec } of recs.slice(0, max)) {
    // A call whose attempt's outcome is unknown — its process died, its side-effecting body threw, or a gate's
    // question (0.18) sits over such an attempt — is asked the OUTCOME question first; no approval answers it.
    if (owesOutcomeQuestion({}, true, rec as never)) continue;
    if (rec?.status !== 'suspended') continue;
    const sus = rec.output?.__gnl_suspend;
    if (sus?.kind === 'nested') {
      for (const i of sus.nested?.interrupts ?? []) {
        if (!i?.toolCallId) continue;
        const aid = addressedId(sus.toolCallId, i.toolCallId);
        out.set(aid, { toolCallId: aid, callId: id, ...(typeof sus.nested?.runId === 'string' ? { childRunId: sus.nested.runId } : {}), needs: needsOfSuspend(i), ...(i.toolName !== undefined ? { toolName: i.toolName } : {}), ...(i.args !== undefined ? { args: i.args } : {}) });
      }
    } else {
      const toolName = sus?.toolName ?? rec.toolName;
      // A question asked again (K-12 A7) is answered under its own new identity, not the call's.
      const qid = questionIdOf(id, sus);
      out.set(qid, { toolCallId: qid, callId: id, needs: needsOfSuspend(sus), ...(toolName !== undefined ? { toolName } : {}), ...(sus?.args !== undefined ? { args: sus.args } : {}) });
    }
  }
  // A window claim left failed or running by a call of the same work is the outcome question's too (the
  // ladder asks it under the asking call's id): no approval answers it.
  return out;
}

/** An open question, with the call it is about (`callId`: its record's id) and, for a sub-agent's, the child's run. */
type AskedQuestion = OpenQuestion & { callId: string; childRunId?: string };

/**
 * A person's recorded answer as the resume reads it: the store's (`questions` / `call_denials`, `readAnswers`) for every
 * call (a windowed one's question is its own row's, B4 S4) or a "no" with no question.
 * `spent`: a slot the removed `approvalScope: 'attempt'` consumed — no decision, read only as a resend's base (B66).
 */
interface Recorded { decision: boolean; grants: QuestionNeeds; requestHash?: string; spent?: true }

/** The call a question id is about: a re-ask's `~q<n>` removed (call-identity.ts `askedAgainId`). */
const callOfQuestion = (id: string): string => id.replace(/~q\d+$/, '');

/** How deep a sub-agent's answers are followed (a delegation chain is a handful of levels; a loop must not hang a resume). */
const NESTED_DEPTH = 16;

/** The run's call rows as one read at the start found them (`listRunCalls`), handed on so the start reads them once. */
interface RunCallsSeen { rows?: readonly RunCallRow[] }

/**
 * THE RUN'S RECORDED ANSWERS, by the id they answer (the store's: an approval question's latest answer, a "no" kept for a
 * call, `readAnswers`), and — for a sub-agent's question waiting on one of the run's delegating calls — the answer the
 * CHILD's run holds, under the id the parent surfaces (`<delegation>/<child id>`): one answer, given where the question is
 * (the child's run), releases both (design §4.3; durable-tool `nestedAnswered`). A kept "no" wins over a question's answer.
 */
async function recordedAnswers(journal: Journal, s: StoreScope, runId: string, depth = 0, runCalls?: RunCallsSeen): Promise<Map<string, Recorded>> {
  const out = new Map<string, Recorded>();
  const rows = await s.store.toolCalls.readAnswers({ ...s.at, runId });
  for (const a of rows.filter((r) => r.from === 'question')) out.set(a.id, { decision: a.decision, grants: a.grants ?? 'approve', ...(a.requestHash !== null ? { requestHash: a.requestHash } : {}) });
  for (const a of rows.filter((r) => r.from === 'denial')) out.set(a.id, { decision: false, grants: 'approve', ...(a.requestHash !== null ? { requestHash: a.requestHash } : {}) });
  if (depth >= NESTED_DEPTH) return out;
  for (const p of await delegationsOf(journal, s, runId, runCalls)) {
    for (const [own, a] of await recordedAnswers(journal, s, p.childRunId, depth + 1)) {
      const id = `${p.callId}/${own}`;
      if (a.spent !== true && !out.has(id)) out.set(id, a);
    }
  }
  return out;
}

/**
 * The run's delegating calls (a sub-agent run by a tool call) and the child's run each one runs: the run its suspension
 * names (`nested.runId`), else the engine's id for it (`nestedAgentRunId`). A sub-agent's answer is its own run's; the
 * parent reads it there under the id it surfaces (`<delegation>/<child id>`), as 0.18 kept it under the parent's.
 */
async function delegationsOf(journal: Journal, s: StoreScope, runId: string, runCalls?: RunCallsSeen): Promise<Array<{ callId: string; childRunId: string }>> {
  type Rec = { status?: string; delegation?: boolean; output?: { __gnl_suspend?: { kind?: string; nested?: { runId?: unknown } } } };
  const recs: Array<{ id: string; rec: Rec | undefined }> = [];
  const rows = await s.store.toolCalls.listRunCalls({ ...s.at, runId });
  if (runCalls) runCalls.rows = rows;
  // Each call's own row (a windowed call's mirror too, B4 S4; a row that only points at its window reads as no record).
  for (const r of rows) {
    if (r.dedupe !== 'call' || !r.delegation) continue;
    const rec = recordOfRow(r) as Rec | undefined;
    if (rec === undefined && r.windowPointed) continue;
    recs.push({ id: r.toolCallId, rec: { ...rec, delegation: true } });
  }
  return recs.map(({ id, rec }) => {
    const named = rec?.status === 'suspended' ? rec.output?.__gnl_suspend?.nested?.runId : undefined;
    return { callId: id, childRunId: typeof named === 'string' ? named : nestedAgentRunId(runId, id) };
  });
}

/**
 * A person's answer, recorded where its question is (the store's "answer", `answerQuestion`): a call's own question in
 * this run; a sub-agent's (`<delegation>/<child id>`) in the CHILD's run, followed hop by hop through each delegating
 * call's suspension; a "no" with no question waiting kept for the call while it has not run. Today's change of mind
 * (ruling 4 Dec 2026) is the store's: decided under the call row's lock, not by a probe before the write.
 */
async function recordAnswer(
  journal: Journal, s: StoreScope, runId: string, id: string, decision: boolean,
  how: { grants?: QuestionNeeds; answeredBy?: string; answeredAs: string; actor?: string; requestHash?: string; callId?: string; childRunId?: string; hasRun?: (toolCallId: string) => Promise<boolean> },
  depth = 0,
): Promise<AnswerAnswer['outcome']> {
  const slash = id.indexOf('/');
  if (slash > 0 && depth < NESTED_DEPTH) {
    const head = id.slice(0, slash);
    let child = how.childRunId;
    if (child === undefined) {
      const rec = (await readRecordAt(journal, runKeys.tool(runId, head))).rec as { status?: string; output?: { __gnl_suspend?: { kind?: string; nested?: { runId?: unknown } } } } | undefined;
      const sus = rec?.status === 'suspended' ? rec.output?.__gnl_suspend : undefined;
      if (sus?.kind === 'nested' && typeof sus.nested?.runId === 'string') child = sus.nested.runId;
    }
    if (child !== undefined) {
      // The child's call is the child's: its own run's probe (a windowed child's answer); a call-mode one, the store decides.
      const { childRunId: _c, callId: _d, hasRun: _h, ...rest } = how;
      return recordAnswer(journal, s, child, id.slice(slash + 1), decision, { ...rest, hasRun: hasRunProbe(journal, child) }, depth + 1);
    }
  }
  const callId = how.callId ?? callOfQuestion(id);
  // A windowed call's question is its own row's too (its mirror, B4 S4): one writer for every call's answer.
  const out = await s.store.toolCalls.answerQuestion({
    ...s.at, runId, call: { callAddress: runKeys.tool(runId, callId), toolCallId: callId }, questionId: id, decision,
    ...(decision && how.grants !== undefined ? { grants: how.grants } : {}),
    ...(how.answeredBy !== undefined ? { answeredBy: how.answeredBy } : {}), answeredAs: how.answeredAs,
    ...(how.actor !== undefined ? { actor: how.actor, answer: { actor: how.actor } } : {}),
    ...(how.requestHash !== undefined && /^([0-9a-f]{2})+$/.test(how.requestHash) ? { requestHash: how.requestHash } : {}),
  });
  return out.outcome;
}

/** @internal — engine plumbing shared with the GNL door, memory and rag packages; gnl builds its argument, no host writes it. */
export async function resolveApprovals(
  journal: Journal,
  runId: string,
  approvals: Record<string, boolean> | undefined,
  opts?: {
    actor?: string;
    hasRun?: (toolCallId: string) => Promise<boolean>;
    /** WHO answers, as the door knows it (@gnldev/auth `answererOf`). Absent: derived from `caller` (`answererOfCaller`). */
    answerer?: Answerer;
    /** The caller the call declared — what an answerer is derived from when no door named one. */
    caller?: Caller;
    /** The createGnl `approvers` rule: replaces "staff only" for an approve question. */
    approvers?: Approvers;
    /** Who started the run (what `fourEyes()` compares the answerer with). */
    startedBy?: string;
    /** Filled with what each recorded yes covers (see `ApprovalRecord.grants`). */
    grantsOut?: Record<string, QuestionNeeds>;
    /** The input fingerprint of this request, kept on each answer it records (`ApprovalRecord.requestHash`). */
    requestHash?: string;
    /** Filled with the run's call rows as this resolution last read them (handed to `loadReplayCalls`: one read per start). */
    runCallsOut?: RunCallsSeen;
    /**
     * The entry's admission INSERTED the run's row. Nothing is recorded for it yet: an answer, a kept "no" and a call are
     * written only under that row (the store refuses each with `no-run` before it exists).
     */
    born?: boolean;
  },
): Promise<Record<string, boolean> | undefined> {
  const who = opts?.answerer ?? answererOfCaller(opts?.caller);
  // AN ANSWER NEEDS A QUESTION. An approval is written only for a question that was actually asked and is
  // still waiting (an open question, below). A yes for a call nobody has asked about — the id of the call a
  // run is about to make is predictable — is not an answer: it is ignored, written nowhere, and so cannot
  // release the question when it is finally asked. A NO is kept: it only ever prevents the effect, and
  // the call it was meant for stops when it comes.
  if (opts?.born && !(approvals && Object.keys(approvals).length > 0)) return approvals;
  const s = await scopeOf(journal, 'resolveApprovals');
  let recorded: Map<string, Recorded> | undefined;
  const answersNow = async () => (recorded ??= await recordedAnswers(journal, s, runId, 0, opts?.runCallsOut));
  if (approvals && Object.keys(approvals).length > 0) {
    const open = await openQuestions(journal, runId);
    // The keys of the parameter, as GNL names the calls (call-identity.ts): an answer given under a
    // provider's own id is bound to the question that carries it — here, the one place approvals enter.
    const named = bindProviderAliases(open, runId, approvals);
    const kept: Record<string, boolean> = {};
    // Who may give each yes, decided BEFORE anything is written: one refused yes refuses the request whole.
    const grants = new Map<string, QuestionNeeds>();
    for (const [toolCallId, decision] of Object.entries(named)) {
      const q = open.get(toolCallId);
      if (q === undefined) {
        if (decision === false) { kept[toolCallId] = false; continue; }
        if (!(await answersNow()).has(toolCallId)) {
          console.warn(
            `@gnldev/durable: '${runId}' approval ignored — '${toolCallId}' names no question that is waiting. ` +
              'An approval answers a question the run has asked (an interrupt it returned); one sent before the question exists is not recorded and cannot release it later.',
          );
        }
        continue;
      }
      kept[toolCallId] = decision;
      if (decision === true) {
        grants.set(toolCallId, await assertMayAnswer(q, { runId, answerer: who, ...(opts?.approvers ? { approvers: opts.approvers } : {}), ...(opts?.startedBy !== undefined ? { startedBy: opts.startedBy } : {}) }));
      }
    }
    approvals = kept;
    // (a) every decision of the parameter is recorded where its question is (the store's "answer"). A differing answer
    // replaces an earlier one while the call has NOT run — a change of mind, decided by the store under the call row's
    // lock (no live claim, no answer record: today's `hasRun`); once it has run, the new answer is ignored, said loudly.
    for (const [toolCallId, decision] of Object.entries(kept)) {
      const q = open.get(toolCallId);
      const grant = grants.get(toolCallId);
      const before = (await answersNow()).get(toolCallId)?.decision;
      const out = await recordAnswer(journal, s, runId, toolCallId, decision, {
        ...(grant !== undefined ? { grants: grant } : {}),
        ...(who.answeredBy !== undefined ? { answeredBy: who.answeredBy } : {}), answeredAs: who.answeredAs,
        ...(opts?.actor ? { actor: opts.actor } : {}), ...(opts?.requestHash !== undefined ? { requestHash: opts.requestHash } : {}),
        ...(opts?.hasRun ? { hasRun: opts.hasRun } : {}),
        ...(q ? { callId: q.callId, ...(q.childRunId !== undefined ? { childRunId: q.childRunId } : {}) } : {}),
      });
      if (out === 'final') {
        console.warn(
          `@gnldev/durable: '${runId}' approval conflict — '${toolCallId}' already has a decision${before !== undefined ? ` (${before})` : ''} ` +
            `whose tool call is no longer open to a change of mind (it has finished, or is executing right now); ` +
            `the new answer (${decision}) is ignored.`,
        );
      }
    }
    recorded = undefined;
  }

  // (b) the recorded answers, merged with the parameter (the recorded decision wins).
  const answers = await answersNow();
  if ([...answers.values()].every((a) => a.spent === true)) return approvals;

  const merged: Record<string, boolean> = { ...approvals };
  for (const [toolCallId, a] of answers) {
    if (a.spent === true) continue;
    const paramDecision = approvals?.[toolCallId];
    if (paramDecision !== undefined && paramDecision !== a.decision) {
      console.warn(
        `@gnldev/durable: '${runId}' approval conflict — for toolCallId '${toolCallId}' the parameter approval ` +
          `(${paramDecision}) differs from the RECORDED decision (${a.decision}); ` +
          `the recorded decision wins (in the spirit of exactly-once).`,
      );
    }
    merged[toolCallId] = a.decision;
    if (opts?.grantsOut && a.decision === true) opts.grantsOut[toolCallId] = a.grants;
  }
  return merged;
}

/**
 * The answer to resolveApprovals' "has the work happened?", read from the call's record (its store row). ONE copy, because
 * the question is asked from FOUR call sites now — runDurableInner, streamDurable, batch.ts's
 * mini-runner and Studio's resume endpoint — and two copies of a rule this subtle is two rules a
 * release apart. EXPORTED for exactly that reason: the two outside callers were passing no probe at
 * all, and `undefined` means "assume it ran", so a human's second answer was silently dropped on the
 * two surfaces where a human is the one answering.
 *
 * "Bu çağrı çalıştı mı" sorusunun cevabı zaten journalda: araç kaydına bakılır. Ayrı bir 'consumed'
 * bayrağı EKLEMEDİM — ikinci bir gerçeklik kaynağı, ikinci bir senkron sorunu demek.
 *
 * TERMİNAL sözlüğü: succeeded | denied | reflected. `!== 'suspended'` yazmak yanlıştı — `failed` ve
 * BAYAT `running` kayıtları da terminal değil, devralınıp yeniden koşuluyor (durable-tool.ts'in
 * recover/reclaim merdiveni). Yani yamanın kapatmak istediği hikâyenin ana kolu — "onayla → araç
 * çöktü → reddet → yine çekildi" — açık kalıyordu: ölçüldü, iki çekim.
 *
 * TAZE bir 'running' de "karar uygulanıyor" sayılır, ve bu satır ölçülmüş bir DENETİM İZİ
 * çelişkisini kapatıyor: onay verildi, execute başladı, execute SÜRERKEN ikinci bir çağrı ret
 * getirdi. Kayıt terminal olmadığı için ret onayın YERİNE yazılıyor, araç ise yan etkisini bitirip
 * 'succeeded' yazıyordu. Journal'ın nihai hali "reddedildi ama çalıştı" diyordu. Koşuma zarar yok —
 * zarar denetim izine, ki bu gate'in var oluş sebebi tam olarak odur. Yarışı kaybetmiş bir cevap
 * kararı değiştirmez.
 *
 * BAYAT 'running' (çökmüş bir çağrı) false kalır, ve bu bilinçli: yarım kalmış bir yan etki hakkında
 * insan fikir DEĞİŞTİREBİLMELİ — mevcut davranış, korunuyor. Tazelik eşiği durable-tool'un claim
 * eşiğiyle AYNI (`CLAIM_TTL_MS`, `timeouts.claimTtlMs` ile aynı şekilde geçersiz kılınır): aynı kaydı
 * "canlı" sayan iki farklı eşik, kapatılan çelişkiyi kenarından geri açardı. Saat de aynı sebeple
 * PAYLAŞILAN saat (run-lock ve durable-tool emsali) — `startedAt`'i yazan işçi başka bir makinede
 * olabilir ve bayatlığı yerel saatle ölçmek onu saat kaymasının fonksiyonu yapardı.
 */
export function hasRunProbe(journal: Journal, runId: string, claimTtlMs?: number): (toolCallId: string) => Promise<boolean> {
  const decided = (rec: { status?: string } | undefined) => rec?.status === 'succeeded' || rec?.status === 'denied' || rec?.status === 'skipped' || rec?.status === 'reflected' || rec?.status === 'refused';
  return async (toolCallId) => {
    // The call's record where it is kept: a call-mode call's row in the store (`readCallOf`), a window call's mirror.
    const rec = (await readRecordAt(journal, runKeys.tool(runId, toolCallId))).rec as { status?: string; startedAt?: number; claimTtlMs?: number } | undefined;
    if (decided(rec)) return true;
    // A 'running' with no `startedAt` cannot be dated, so it reads as stale — the SAME verdict
    // durable-tool's reclaim ladder gives it, through the same rule (liveness.ts): the claim's OWN
    // threshold first, stamped by the worker holding it. The run-wide one judged a 2-minute tool's live
    // claim stale at 30 s, and a late "deny" replaced the approval its call was running on
    // (a-a-long-call-keeps-the-answer-it-runs-on.test.ts).
    if (rec?.status === 'running') return claimIsLive(rec, await journalNow(journal), claimTtlMs ?? CLAIM_TTL_MS, journal);
    // A call under an idempotency window claims under the WINDOW's row, not its own: its own row holds only a
    // mirror of the last terminal write (a 'suspended' question while the approved call runs). The row points at
    // that window (`window_pointed`, B4 S4) — read it there. Reading the own row alone, a late "deny" replaced the
    // approval of an 'args' call already in its body (release audit E7).
    const pointed = await windowPointerOf(journal, runId, toolCallId);
    if (pointed === undefined) return false;
    const claimed = (await readRecordAt(journal, pointed)).rec as { status?: string; startedAt?: number; claimTtlMs?: number } | undefined;
    return decided(claimed) || claimIsLive(claimed, await journalNow(journal), claimTtlMs ?? CLAIM_TTL_MS, journal);
  };
}

// Write the run input (prompt/messages/system) to the journal on the first call → resume becomes self-contained.
/**
 * Freeze the `:memctx` provenance next to `:input` — ONCE, first attempt wins (same semantics: it
 * describes the attempt whose input was frozen). Best-effort read-model: a failure to read it later
 * degrades a debugging panel, never the run — but the WRITE is on the run path and not try/caught,
 * matching persistInput (a journal that can't write is a failed run anyway).
 */
// Since B3 the `:memctx` provenance is `run_details.memory_layout`, written by THE FREEZE in the same first-wins
// statement as the input (persistInput below; MB11): only the attempt that froze the input writes it, as before (a
// later attempt's memory read describes TODAY's thread, not what the frozen input was built from), and the turn's
// locator (`:input.turn`) is an expression over it (§9g.1 (1); store/admission/rules.ts `turnOfLayout`), so the
// crash window between two writes the locator existed for is gone.

/**
 * Write the layout into `:memctx` and settle its counts with what the chain left (memory-layout.ts) —
 * against `rest` AFTER the chain, the very value persistInput freezes.
 */
function settleMemoryContext(memCtx: MemoryContextRecord, seed: LayoutSeed, rest: PreparedInput, lost: boolean, incomingInHistory: boolean): void {
  const { layout, systemSpans, survivors } = buildMemoryLayout(seed, rest.messages, systemText(rest.system) || undefined, memCtx.incomingCount, lost, incomingInHistory);
  // The attempt's token, also frozen into `:input.turn`: a reader pairs the two records by it (MemoryLayout.token).
  memCtx.layout = { ...layout, token: randomUUID() };
  if (systemSpans) memCtx.systemSpans = systemSpans;
  settleProvenance(memCtx, seed, survivors);
}

/**
 * THE FREEZE of a run's input (§8; MB11, MC11): `run_details.input` (the processed `prompt`, `messages`, `system`)
 * and, in the same first-wins statement, the frozen request's rule fields (`actor`, `starter`, `origin`), the work
 * key and scope (only where still NULL), the raw request's fingerprint (`input_hash`, form `request`, rebuilt as the
 * record's `hash`), `memory_layout` (today's `:memctx`) and `input_at` (the store's clock). The run's owner, thread,
 * agent and parent are its `runs` row, written by its admission; its protections are its limit columns.
 */
async function persistInput(
  journal: Journal,
  runId: string,
  attemptEpoch: number,
  input: { prompt?: unknown; messages?: unknown; system?: unknown },
  alreadyFrozen: boolean,
  // FAZ-4: the RAW caller input's fingerprint (computed BEFORE memory prep mutates `input.messages` —
  // post-prep content grows with the thread, so a post-prep hash would 409 every legitimate resume)
  // and the opaque actor identity. Both first-wins with the rest of the entry.
  rawInputHash?: string,
  actor?: string,
  // Package #2: the caller's DECLARED name for this work, and the address it is unique within. Passed
  // as one object rather than two more positionals because they are one fact in two halves (see
  // WorkScope) — and because this parameter list has already learned that a long tail of optional
  // strings is how the wrong value ends up in the right slot.
  //
  // RECORDED, NOT OBEYED. This function does not derive `runId` from `work.workKey`, does not compare
  // `work.workScope.value` with `resourceId`, and does not refuse anything: the id it writes under is
  // the one the caller already chose. That derivation is the registry gate (package #3); until then
  // the only thing the journal gains is the ABILITY to answer "which run was that job?" — which is
  // what §1 means by the declared name staying a first-class, queryable field.
  work?: { workKey?: string; workScope?: WorkScope },
  // Who supplied this input: a door (a request) or the host's own code. First-wins with the rest.
  origin: InputOrigin = 'host',
  // The `:memctx` provenance of the attempt that freezes the input (memory runs only): `memory_layout`, in THIS
  // write, so the turn's locator (an expression over it) is never apart from the input it locates.
  memCtx?: MemoryContextRecord,
  // WHO started the run, by the name an answer is attributed with (`answeredBy`): what a four-eyes rule
  // compares an approver with. A staff run has no owner id, so this is where an operator's start is kept.
  startedBy?: string,
  // The turn of a memory whose messages are the store's (`STORE_KEPT`): its user half and THE FREEZE are ONE
  // transaction (§3b P1), so a crash never leaves a frozen input without its user half, or the reverse.
  turn?: { memory: Memory; threadId: string; incoming: any[]; alreadyStored: boolean; limits: RunLimits | undefined; title?: string },
): Promise<boolean> {
  // `alreadyFrozen` is the SAME read, done once by the caller because the frozen-input adoption needs
  // it too (see applyInputProcessors) — first-wins is unchanged, and so is the round-trip count.
  const freeze: FreezeValues | undefined = alreadyFrozen ? undefined : {
      input: { prompt: input.prompt, messages: input.messages, system: input.system },
      ...(memCtx ? { memoryLayout: memCtx } : {}), ...(actor ? { actor } : {}), ...(startedBy ? { starter: startedBy } : {}), origin,
      ...(work?.workKey ? { workKey: work.workKey, workKeyHash: Buffer.from(createHash('sha256').update(work.workKey).digest()) } : {}),
      ...(work?.workScope ? { workScope: work.workScope.value, workScopeKind: work.workScope.kind } : {}),
      ...(rawInputHash ? { inputHash: { hash: rawInputHash, form: 'request' as const } } : {}),
  };
  const kept = turn && !turn.alreadyStored && turn.incoming.length > 0 ? await storeKeptFor(turn.memory, journal) : undefined;
  if (kept) {
    await writeAheadOnStore(journal, kept, runId, attemptEpoch, turn!.threadId, turn!.incoming, turn!.limits, freeze, turn!.title);
    return true;
  }
  if (!freeze) return false;
  const s = await scopeOf(journal, 'persistInput');
  const frozen = await s.store.messages.freezeInput({ ...s.at, runId, attemptEpoch, freeze });
  // `frozen`: this attempt froze it; `kept`: an earlier one had (first wins); `stale`: a later attempt entered the run
  // meanwhile and freezes its own. A run with no row was never admitted: not a run this engine may write.
  if (frozen === 'no-run') throw new Error(`@gnldev/durable: run '${runId}' has no admitted row to freeze its input into`);
  return false;
}

/** FAZ-6: `limits` is FROZEN to the journal and must stay serializable — the semantic block's
 * `embed` closure cannot ride along (structuredClone rejects functions, and a resumed run could not
 * recover a closure from disk anyway). The frozen copy keeps the DECLARATIVE half (embedModelId,
 * thresholds) so introspection stays honest; a resume that recovers limits from the journal runs with
 * the semantic gate INACTIVE (double opt-in unmet: no embed) unless the caller re-supplies it —
 * fail-open, same posture as an unreachable embedder. */
/** @internal — registry.ts records a network run's limits with its birth. */
export function serializableLimits(limits: RunLimits): RunLimits {
  const dup = limits.sideEffectDuplicates;
  if (!dup || typeof dup !== 'object' || !dup.semantic) return limits;
  // FAZ-7: `judge.complete` is a closure too, and it sits one level deeper — leaving it in place
  // would throw on EVERY frozen write of a judge-enabled run (structuredClone rejects functions), so
  // the judge is stripped down to its declarative half by the same rule as `embed`. What stays is
  // pure data (`rules`, `qualification`, model id): a resumed run's introspection still shows which
  // ladder and which certificate were in force, while the gate itself is inactive until the caller
  // re-supplies the closures.
  const { embed: _embed, judge, ...semRest } = dup.semantic;
  const semStripped = judge
    ? { ...semRest, judge: { ...(({ complete: _complete, ...j }) => j)(judge) } as unknown as typeof judge }
    : semRest;
  // `embedStripped` marks the round-trip copy: the validator treats it as "declaratively present,
  // functionally inactive" instead of throwing on the missing closure — WITHOUT the mark, a user who
  // simply forgot `embed` would get silent inactivity (false confidence), so the bare-missing case
  // still throws (denetçi blokeri: the unmarked strip killed EVERY resume of a semantic-active run,
  // including approving the gate's own question).
  return { ...limits, sideEffectDuplicates: { ...dup, semantic: { ...semStripped, embedStripped: true } as unknown as typeof dup.semantic } };
}

/**
 * Does `approvals` answer a question THIS RUN asked and has NOT answered yet (escape 2 below; K-7b B56)? Only then is
 * the request an answer turn, whatever body it carries; an id naming a call that asked nothing, or a question already
 * answered, earns nothing — that request carries content and is compared like any other.
 *
 * A question is open when its call's record says so: `suspended` (it stopped to ask), or left `running` / `failed`
 * after it may have reached the provider (the crash ladder's "it MAY have already run" question, `openQuestions`).
 * Three shapes of answer, each found by the record it names, never by a scan of the run:
 *   - a call's own id (`call_0.gnl-…`, or a record written under a provider's id before 0.17.1): its record;
 *   - the PROVIDER's id of a call (`call_0` — the documented alias `bindProviderAliases` accepts): the record whose
 *     provider id it is, found in the run's tool keys (one listing);
 *   - a sub-agent's question, addressed `<delegation id>/<child id>` (guard.ts `addressedId`, which is what
 *     `surfacedInterrupts` shows): the DELEGATION's record — the parent's `suspended` nested sentinel — with the
 *     question in its list, and no answer recorded for it yet; the delegation id may be its provider alias too.
 * So the cost does not grow with the number of calls the run made. The run's calls are its own rows in the store (one
 * listing by run id), so a neighbour run whose id EXTENDS this one is not read. Reached only for a request that
 * carries content AND answers.
 */
async function answersAQuestionOfThisRun(journal: Journal, runId: string, approvals: Record<string, boolean>, requestHash: string): Promise<boolean> {
  const st = await scopeOf(journal, 'answersAQuestionOfThisRun');
  let listed: string[] | undefined;
  // The run's calls, each its own row in the store: a call-mode call's record, a windowed call's mirror (B4 S4) — a
  // mirror whose row also points at its window is still the call's question (as `openQuestions` reads it).
  const callIds = async () => (listed ??= (await st.store.toolCalls.listRunCalls({ ...st.at, runId })).filter((r) => r.dedupe === 'call').map((r) => r.toolCallId));
  type Rec = { status?: string; sideEffect?: boolean; output?: { __gnl_suspend?: { kind?: string; toolCallId?: string; nested?: { interrupts?: Array<{ toolCallId?: string }> } } } };
  const recordOf = async (id: string) => (await readRecordAt(journal, runKeys.tool(runId, id))).rec as Rec | undefined;
  const asks = (rec: Rec | undefined): boolean =>
    rec !== undefined && (rec.status === 'suspended' || rec.status === 'running' || (rec.status === 'failed' && rec.sideEffect === true));
  // The run's recorded answers (the store's, a sub-agent's under the id the parent surfaces), read once on this path.
  let answers: Map<string, Recorded> | undefined;
  const answersNow = async () => (answers ??= await recordedAnswers(journal, st, runId));
  // AN ANSWER RESENT (B64): the question is answered, and its answer was carried by this very request — the same
  // fingerprint, kept on the answer's own record. An answer recorded before that field existed cannot tell a resend
  // from changed content; it is taken as on the base, a resend (B66).
  const resentAnswer = async (id: string): Promise<boolean> => {
    const ans = (await answersNow()).get(id);
    if (ans === undefined) return false;
    return ans.requestHash === undefined || ans.requestHash === requestHash;
  };
  // An answer given under a provider alias is recorded under the canonical id it named (`bindProviderAliases`): a
  // resend under the alias finds it among the run's answers (one listing, on this path only).
  const resentUnderAlias = async (key: string): Promise<boolean> => {
    for (const id of [...(await answersNow()).keys()].filter((a) => a !== key && providerAliasOf(a) === key)) if (await resentAnswer(id)) return true;
    return false;
  };
  for (const key of Object.keys(approvals)) {
    const slash = key.indexOf('/');
    if (slash < 0) {
      const own = await recordOf(key);
      if (asks(own) && own?.output?.__gnl_suspend?.kind !== 'nested') return true;
      if (own !== undefined && (await resentAnswer(key))) return true;
      if (own === undefined && !isGnlCallId(key)) {
        for (const id of (await callIds()).filter((c) => c !== key && providerIdOf(c) === key)) {
          const rec = await recordOf(id);
          if (asks(rec) && rec?.output?.__gnl_suspend?.kind !== 'nested') return true;
          if (rec !== undefined && (await resentAnswer(id))) return true;
        }
        if (await resentUnderAlias(key)) return true;
      }
      continue;
    }
    const head = key.slice(0, slash);
    const delegations = isGnlCallId(head) ? [head] : [head, ...(await callIds()).filter((id) => id !== head && providerIdOf(id) === head)];
    for (const delegation of delegations) {
      const rec = await recordOf(delegation);
      const sus = rec?.status === 'suspended' ? rec.output?.__gnl_suspend : undefined;
      if (sus?.kind !== 'nested') continue;
      for (const i of sus.nested?.interrupts ?? []) {
        if (!i?.toolCallId) continue;
        const asked = addressedId(sus.toolCallId, i.toolCallId);
        if (asked !== key && providerAliasOf(asked) !== key) continue;
        // The delegation stays suspended until its last question is answered: this one may be answered already.
        if (!(await answersNow()).has(asked)) return true;
      }
    }
    if (await resentAnswer(key)) return true;
    if (!isGnlCallId(key.slice(key.lastIndexOf('/') + 1)) && (await resentUnderAlias(key))) return true;
  }
  return false;
}

/** FAZ-4 admissibility gate — runs right after assertThreadOwnership in BOTH entry points, BEFORE
 * runStarted (a refused attempt must not flip outcome state, same K2/K3 posture as the thread
 * guard). Order: tombstone → actor → owner → input fingerprint. Every refusal optionally lands in the
 * idem-conflict ledger (PII-free) before it is thrown.
 *
 * PACKAGE #3 added the last two rows of that order, and both of them are conditional on ONE thing:
 * whether the runId is one the engine minted from a workKey (`isDerivedRunId`). Inside `run1_` the id
 * is a hash of (agent, scope kind, scope value, workKey), which changes what an id MEANS — it stops
 * being a name the caller invented and becomes a claim about whose work this is and what the work is.
 * Two checks follow from that, and neither one is a flag:
 *
 *   OWNER (§6, condition 2b) — the subject frozen at birth must match the subject asking now.
 *   INPUT (§5, condition 4)  — the fingerprint is verified with or without `strictInput`.
 *
 * Outside `run1_` nothing here changed by a byte: a raw runId is the caller's own name for their own
 * key, `strictInput` stays opt-in, and re-driving one from a different subject stays legal (hosts hand
 * runs between workers under their own rules). The asymmetry is the point — the engine only enforces
 * the promises it made itself. */
async function assertRunAdmissible(
  journal: Journal,
  runId: string,
  frozen: FrozenInput | undefined,
  rawInputHash: string,
  sent: { prompt?: unknown; messages?: unknown; system?: unknown },
  opts: { strictInput?: boolean; conflictLedger?: boolean; auditOnReject?: 'best-effort' | 'require'; tombstonePolicy?: 'ignore' | 'reject'; actor?: string; resourceId?: string; approvals?: Record<string, boolean>; continuesRecorded?: boolean; staffAnswers?: boolean; noNewContent?: boolean; namedBy?: IdNamedBy },
): Promise<(() => Promise<void>) | undefined> {
  // Computed once: three decisions below read it, and it is a regex over a short string either way.
  const derived = isDerivedRunId(runId);
  const refuse = async (err: Error, code: string, detail: Record<string, string | number>): Promise<never> => {
    if (opts.conflictLedger) await recordIdemConflict(journal, { runId, code, ...(opts.actor ? { actor: opts.actor } : {}), detail }, opts.auditOnReject ?? 'best-effort');
    throw err;
  };
  // THE ACTOR LOCK AND THE AUTHORISED ANSWER. An operator answering a question on an end user's run is not
  // "another actor re-driving it": the answer is the authorised person's to give (approval-authority.ts), and the
  // run continues as its owner. So the lock stands aside for exactly that — an AUTHORISED answerer, carrying
  // `approvals`, bringing no new content (nothing, or the recorded content itself). New content under the same
  // runId meets the lock as before.
  const answersOnly = opts.staffAnswers === true && opts.approvals !== undefined && Object.keys(opts.approvals).length > 0
    && (opts.continuesRecorded === true || opts.noNewContent === true || frozen?.hash === rawInputHash);
  if (frozen?.actor && opts.actor && frozen.actor !== opts.actor && !answersOnly) {
    await refuse(
      new RunActorMismatchError(
        // The owner is in `detail`, never the sentence: engine messages reach end users whole on the chat,
        // AG-UI and MCP surfaces, and a refusal that names the owner answers "whose id is this?".
        `@gnldev/durable: run '${runId}' belongs to a different actor — '${opts.actor}' may not re-drive it.`,
        { runId, ownerActor: frozen.actor, requestedActor: opts.actor },
      ),
      'run_actor_mismatch',
      { ownerActor: frozen.actor, requestedActor: opts.actor },
    );
  }
  // THE OWNER OF A DERIVED RUN. `resourceId` was already frozen at birth (persistInput, first-wins);
  // what was missing was anybody comparing it. §6 puts the comparison HERE rather than at the HTTP
  // edge for two reasons the decision measured: the edge's `ownershipDenied` is not unconditional,
  // and an embedded deployment has no edge at all.
  //
  // BOTH SIDES MUST BE PRESENT, exactly like the actor row above. A call with no subject is the
  // operator/org case the whole ownership rule exempts, and a run with no frozen subject never
  // claimed one — refusing either would be inventing an owner in order to enforce ownership. The
  // honest bound of that choice: on the RAW `runDurable` surface a caller may hand a derived id with
  // no resourceId and pass; the surfaces that MINT derived ids (the registry gate, package #3) refuse
  // a scope with no address before they ever get here, which is where fail-closed belongs.
  if (derived && frozen?.resourceId && opts.resourceId && frozen.resourceId !== opts.resourceId) {
    await refuse(
      new RunOwnerMismatchError(
        `@gnldev/durable: run '${runId}' belongs to a different subject — this call names '${opts.resourceId}'. ` +
          'An engine-derived id is a hash of a scope and a workKey, so two callers can compute the same id; ' +
          "the run itself is still one person's. If this work really is shared, declare it in an org workScope " +
          'and give the callers a scope they both belong to.',
        { runId, owner: frozen.resourceId, requested: opts.resourceId },
      ),
      'run_owner_mismatch',
      { owner: frozen.resourceId, requested: opts.resourceId },
    );
  }
  // THE COMPARISON IS MADE ONLY FOR A REQUEST THAT CARRIES CONTENT (K-7b B36), for a run that already has its
  // recorded input (an earlier start). A call with no prompt and no messages brings nothing to compare: a resume
  // (`resumeRun`, REST `/resume`, `client.resume`), an answer turn that carries only `approvals` (an A2A reply on a
  // task, a sub-agent's question answered), the engine's own takeover (CONTINUES_RECORDED_INPUT, which counts only
  // on such a call) — each continues the RECORDED input (adoptFrozenInput) and cannot carry new work past here. So
  // it is not compared, not warned about, not refused (an earlier shape refused it under `strictInput` and for a
  // derived id: "DIFFERENT input" for a call that sent none), and pays no read for this.
  // With content: without `strictInput` a mismatch that passes the escapes below is WARNED about (once per runId per
  // process) and the run goes on as before; with it (or a derived id), refused. The two sets are the same.
  if (!opts.noNewContent && frozen?.hash !== undefined && frozen.hash !== rawInputHash) {
    // ESCAPE 1 — driving the run with the frozen record's OWN stored content is by definition a
    // replay, not new content: resumeRun feeds `:input` back verbatim, and its messages are the
    // POST-prep view while `hash` fingerprints the PRE-prep raw input (see persistInput) — without
    // this, forwarding strictInput through resume would self-409 every memory-backed crash-resume.
    // One extra hash, computed only on the mismatch path.
    if (rawInputHash === argsHash({ prompt: frozen.prompt, messages: frozen.messages, system: frozen.system })) return;
    // ESCAPE 3 — only the agent's own `system` text differs. The system text is SERVER configuration (a clock
    // in it, a deploy that edited it), not the caller's content, and the run continues with the text it began
    // with (`adoptFrozenInput`): refusing would protect nothing and lock the caller out of a turn it sent
    // byte for byte again. The CONTENT is what "one id carries one request" is about — compared under the
    // RECORDED system text; when it differs too, the refusal below stands (and says which part differs).
    const systemChanged = argsHash({ system: sent.system }) !== argsHash({ system: frozen.system });
    if (systemChanged && rawInputFingerprint({ prompt: sent.prompt, messages: sent.messages, system: frozen.system }) === frozen.hash) return;
    // ESCAPE 2 — bound to the JOURNAL's approval trace (heyet İhtilaf B), NOT to the mere presence
    // of an approvals field: the addressed toolCallId must name a question this run ASKED and has NOT
    // answered yet (K-7b B56). An approval naming a call that asked nothing, a question already answered
    // (its record has moved on from `suspended`), or a toolCallId this run never journaled earns nothing:
    // that request carries content and is compared. (This replaces the earlier "any status" rule, under
    // which an at-least-once retry of an answered approval with a grown body replayed under strictInput.)
    //
    // "IN THIS RUN" HAD TO GROW ONE FRAME. A nested suspend surfaces the CHILD's toolCallId — that is
    // the whole point of `surfacedInterrupts`, and nested-suspend-visibility.test.ts pins it: the
    // human must answer with the id they were shown, because the parent's proxy record can stand for
    // several child questions at once. But that id lives in the CHILD's journal, so the lookup above
    // missed every one of them, and a client following the documented contract got a 409 the moment
    // its body grew by a turn — which is exactly what a chat surface's approval round looks like.
    // The escape now also recognises the ids this run PUT ON SCREEN (addressed `<delegation>/<child>`, read from
    // the delegation's own suspended record) and the provider's alias of either (`answersAQuestionOfThisRun`).
    // A made-up id still earns nothing.
    if (opts.approvals !== undefined && Object.keys(opts.approvals).length > 0 && (await answersAQuestionOfThisRun(journal, runId, opts.approvals, rawInputHash))) return;
    if (!(opts.strictInput || derived)) {
      // The sentence is true for the run's state (B46): one read, made only the first time this run is warned about.
      // Handed back, not said here: it is said only once the request is admitted (B71) — a refusal below this gate
      // (the run's owner, a recorded input that cannot be used, a swept id) comes first and says nothing.
      return () => warnSameIdDifferentContentAfter(journal, agentRunKind, runId, async () => ({
        state: (await readRunOutcome(journal, runId))?.status === 'completed' ? 'finished' : 'open',
        ...(opts.namedBy ? { namedBy: opts.namedBy } : {}),
      }));
    }
    // TWO SENTENCES FOR ONE REFUSAL, because the caller of a derived run did not choose this id and
    // cannot "use a fresh" one — the advice would name a thing they never touched. Inside `run1_` the
    // id came from THEIR workKey, so the remedy is stated in the vocabulary they actually hold: a new
    // job needs a new name. (§5's last line asks for exactly this; the hashes stay in `detail` either
    // way, which is what a log correlates on.)
    await refuse(
      new RunInputMismatchError(
        derived
          ? `@gnldev/durable: this workKey already names DIFFERENT work (fingerprint ${frozen.hash} != ${rawInputHash}) — ` +
              'one workKey is one job, and reusing it means "retry that job", never "here is a new one". ' +
              'A new job needs a new workKey; retrying the old one means sending the same content again.' +
              (systemChanged ? " (The agent's system text also changed since this run began; that alone would not have been refused — the content you sent is what differs.)" : '')
          : `@gnldev/durable: run '${runId}' was started with DIFFERENT input (fingerprint ${frozen.hash} != ${rawInputHash}) — one runId carries one request; use a fresh runId for new content.` +
              (systemChanged ? " (The agent's system text also changed since this run began; that alone would not have been refused — the content you sent is what differs.)" : ''),
        { runId, expectedHash: frozen.hash, actualHash: rawInputHash },
      ),
      'run_input_mismatch',
      { expectedHash: frozen.hash, actualHash: rawInputHash },
    );
  }
}

/**
 * (memory-recall half, opt-in `limits.taintScope: 'thread'`): inherit thread taint at RUN
 * START — before any tool executes. Memory recall injects prior-thread messages into a NEW runId with
 * a clean per-run taint slate; if a prior turn on this thread was tainted (thread key claimed by
 * markRunTainted under the same opt-in), mark THIS run tainted now so the `taintedSideEffects` ladder
 * fires for its side effects. Provenance: the ORIGINAL source tool/call is carried, `source` becomes
 * `'inherited'`, and `reason` names the thread. First-wins/idempotent (a resumed run that is already
 * tainted keeps its original mark). No opt-in or no threadId → zero reads, byte-for-byte old behavior.
 * The SINGLE shared hook for runDurable and streamDurable — parity must not be broken.
 *
 * TAINT PHASE 3 (opt-in `limits.taintLifetime: 'content-window'`): before inheriting, check whether
 * the tainting content is STILL VISIBLE to the model this run — present in the messages actually
 * loaded (recent + recalled: `visible.messages` is `rest.messages` AFTER memory/processor prep, which
 * is exactly what goes to the model) or in working memory (lazy read via the attached Memory). Absent
 * everywhere → the thread taint is EXPIRED for this run: do NOT inherit. The thread key is kept
 * LATENT (not cleared) on purpose — a later run whose semantic recall re-surfaces the poisoned
 * message sees it visible again and the taint REVIVES. Every uncertain case keeps the inherit (see
 * isThreadTaintExpired in taint.ts). A RESUMED tainted run is unaffected by expiry: its own run-taint
 * key was already claimed on the original execution, so skipping the inherit changes nothing.
 */
async function inheritDelegatorTaint(journal: Journal, runId: string, identity: RunIdentity): Promise<void> {
  // A delegated child (agent-as-tool, a network's member: an `agent:` run with its parent's identity, agent-tool.ts
  // `runDelegated`) starts with its parent's taint, now that the store holds its row (taint.ts `inheritParentTaint`).
  // The SINGLE shared hook for runDurable and streamDurable, as `inheritThreadTaint` below.
  if (identity.parentRunId && startedByOfId(runId) === 'sub_agent') await inheritParentTaint(journal, identity.parentRunId, runId);
}

async function inheritThreadTaint(
  journal: Journal,
  runId: string,
  threadId: string | undefined,
  limits: RunLimits | undefined,
  visible?: { messages?: any[]; memory?: Memory },
): Promise<void> {
  if (limits?.taintScope !== 'thread' || !threadId) return;
  const threadTaint = await readThreadTaint(journal, threadId);
  if (!threadTaint) return;
  if (limits.taintLifetime === 'content-window') {
    const wm = visible?.memory?.getWorkingMemory;
    const expired = await isThreadTaintExpired(
      journal, threadId, visible?.messages ?? [],
      wm ? () => wm.call(visible!.memory, threadId) : undefined,
    );
    if (expired) return; // poison no longer visible anywhere this run → do not inherit (taint stays latent)
  }
  await markRunTainted(journal, runId, {
    toolCallId: threadTaint.toolCallId,
    toolName: threadTaint.toolName,
    source: 'inherited',
    reason:
      `inherited from prior tainted turn in thread '${threadId}'` +
      (threadTaint.reason ? ` (${threadTaint.reason})` : ''),
  });
}

/**
 * Has anyone already been told that this process throws `threadId`s away? One flag for the lifetime of
 * the module, which is the lifetime of the process.
 *
 * A wiring mistake is worth exactly one sentence. Repeating it per request would put a line in the log
 * for every turn of every conversation, and a warning that appears ten thousand times is one people
 * learn to filter — which leaves the project back where it started, except noisier.
 */
let warnedThreadIgnored = false;

/**
 * A `threadId` arrived and there is no memory to put it in.
 *
 * WHY THIS IS NOT AN ERROR. Every memory branch here is guarded by `memory && threadId`, so the run
 * itself is fine: it does the work, returns the answer, and journals it. What it does not do is
 * remember — and until this sentence existed, nothing anywhere said so. The id was accepted, frozen
 * into `:input`, surfaced on `RunSummary.threadId`, and used by Studio to group runs into a
 * conversation that had no history behind it. Every one of those is a reason to believe threads work.
 *
 * WHY IT IS NOT SILENCEABLE BY ACCIDENT. `memory: false` is the opt-out, and it is a DIFFERENT value
 * from "absent" on purpose: a project that knows it wants no memory writes one word and never sees
 * this again, while a project that simply forgot keeps the sentence. Collapsing the two would have
 * made the warning unsilenceable for the correct case, which is how warnings get turned off wholesale.
 *
 * Shaped as error → note → help: what already happened, what it costs, and a line to copy.
 */
function warnThreadIgnored(threadId: string, memory: Memory | false | undefined): void {
  if (memory !== undefined || warnedThreadIgnored) return;
  warnedThreadIgnored = true;
  console.warn(
    `@gnldev/durable: threadId '${threadId}' was accepted and then ignored — no memory is attached to this run.\n` +
    '  note: the run still works; it just does not remember. Thread history is neither loaded into the\n' +
    '        prompt nor appended when the turn ends, so the second message in this conversation starts\n' +
    '        from nothing — and the id still shows up on the run summary and in Studio, which is why\n' +
    '        this reads as working until someone asks a follow-up question.\n' +
    '  help: `gnl add memory` writes src/memory.ts, then set `memoryFactory` in gnl.config.ts.\n' +
    '        Meant to run without it? Pass `memory: false` (or set it in the config) and this stops.',
  );
}

// Common fields for runDurable/streamDurable (the slice used in memory/processor preparation).
type PreparedInput = { providerOptions?: HistoryProviderOptions; prompt?: unknown; messages?: any[]; system?: InstructionsLike };

/**
 * Load the memory context: thread history + working memory (+ the OM/recall/WM tool on the rich path).
 * Updates `rest` in place; called BEFORE persistInput → the entire context freezes into `:input` = replayable.
 * The SINGLE shared path for runDurable and streamDurable — parity must not be broken.
 */
/**
 * WRITE-AHEAD dedupe input: does the tail of the loaded history already END with exactly the
 * incoming message(s)? True on a retry of a turn whose write-ahead append (see writeAheadIncoming)
 * already stored them — SAME runId (crash between append and completion) or a NEW runId re-sending
 * the identical text (studio playground's retry generates a fresh runId per attempt).
 * Compared by JSON shape: both sides come from the same construction (the caller's message object,
 * roundtripped through the store), so key order is stable. Best-effort on purpose — a false NEGATIVE
 * merely reproduces the pre-write-ahead behavior for that turn (a duplicate row), never worse.
 */
function historyEndsWithIncoming(history: any[], incoming: any[]): boolean {
  if (incoming.length === 0 || history.length < incoming.length) return false;
  const tail = history.slice(-incoming.length);
  for (let i = 0; i < incoming.length; i++) {
    if (JSON.stringify(tail[i]) !== JSON.stringify(incoming[i])) return false;
  }
  return true;
}

/**
 * F1 — durability review: server-owned-history contract, enforced at the core. useChat-style
 * clients POST their ENTIRE message history every turn (see @gnldev/chat-adapter chat-route.ts — the
 * client's UIMessage[] is converted wholesale); with memory+threadId that whole history became
 * `incoming`, so every turn re-persisted and re-prompted the echoed early turns — compounding
 * duplication. Exact-equality dedupe can't catch it: the client's echo of an assistant turn
 * (UIMessage→ModelMessage) is structurally different from the `response.messages` shape memory
 * stored, so JSON comparison never matches.
 *
 * The rule instead keys off ROLES: once a thread HAS stored history, any assistant/tool message
 * inside `incoming` can only be an echo of a previous server turn (in a server-memory conversation
 * the client is not a source of assistant output) — so the genuinely NEW input is the block after
 * the LAST non-user message. A first turn (empty history) is left untouched on purpose: seeding a
 * new thread with a few-shot transcript is legitimate and still persists wholesale.
 *
 * WITH ONE EXCEPTION, measured: an ASSISTANT PREFILL. Ending a turn with a partial assistant message
 * ("Cevap:", a `{` to force JSON) is an ordinary provider-supported pattern, and the role rule read it
 * as an echo of everything — the anchor was the turn's own LAST message, so the slice came out EMPTY
 * and the question vanished with `incomingCount: 0`, no loss stamp and no warning (a thread holding an
 * answer to a question it does not contain). So a TRAILING block of assistant/tool messages is
 * skipped when looking for the echo anchor, which also keeps the full-history + prefill combination
 * right: the anchor is found before the prefill, and the slice carries the question AND the prefill.
 *
 * AND THE EXCEPTION NEEDS EVIDENCE OF ITS OWN, measured after the skip shipped and before it did any
 * harm. "An echoing client never ends its POST with an assistant row" is FALSE for the two things a
 * useChat client does most after asking a question: REGENERATE and "continue generating" re-POST the
 * whole conversation and add NOTHING. The role scan then walked past the trailing assistant row as if
 * it were a prefill, anchored on the PREVIOUS assistant, and read the already-stored last turn as
 * brand new: thread 4 rows → 7, the model shown "ikinci soru" and its answer TWICE, `:memctx`
 * reporting `incomingCount: 2, echoTrimmed: 2` with no warning. A client-side tool result resent on
 * its own has the same shape. The two cases are structurally IDENTICAL —
 * `[…echo, user, assistant]` either way — so no rule about roles or positions can separate them; the
 * only thing that can is whether those rows are ALREADY IN THE THREAD.
 *
 * So the skip is taken only when the rows it would hand over contain something the loaded history
 * does not already hold. Compared by JSON shape, and the comparison is a good deal more reliable here
 * than `historyEndsWithIncoming`'s: the rows being checked are the CLIENT'S OWN user messages, and
 * memory stores those verbatim (writeAheadIncoming appends what the caller sent), so a client
 * re-POSTing its own message matches its stored copy exactly. Assistant rows — the ones that come
 * back from the provider in a different shape than the client renders — are never the evidence.
 *
 * When the POST does NOT end in an assistant/tool block the function is byte-for-byte what it was
 * before the prefill exception existed.
 *
 * THE INPUT CHAIN USED TO BREAK THIS, and the comparison is where it broke. The thread holds what the
 * chain PRODUCED (masked) while the client re-POSTs its own transcript (RAW), and the chain has not
 * run at this point — it cannot, because the boundary computed here is what the chain is then tracked
 * across. So `stored.has(JSON.stringify(row))` never matched, every regenerate under a redactor read
 * as new, and the thread grew. Measured, one regenerate per turn:
 *
 *   no processors : 2 → 3 → 4 → 5 → 6    (+1 each — the new assistant reply, which is the real answer)
 *   redactor      : 2 → 5 → 9 → 14 → 20  (+3, +4, +5, +6)  ← before `compare`
 *
 * The cost GREW per turn, because each unmatched turn left more unmatched history for the next one to
 * re-append — quadratic in the thread store, and more history sent to the model every turn. An earlier
 * note called this "a duplicate row" and left it as a residual; it was neither one row nor bounded.
 *
 * `compare` closes it without moving the chain: the caller passes the rows AS THE CHAIN WILL RENDER
 * THEM (see `makeEchoView`), used for membership only, while the slice returned is still built from
 * `incoming`. Both sides are then the chain's output and match. With no processors `compare` IS
 * `incoming`, so that path is byte-for-byte unchanged. `historyEndsWithIncoming` has the same
 * limitation for the same reason and is NOT covered by this — it compares after the chain has run on
 * a different array, and no measurement here says anything about it.
 */
function dropEchoedHistory(history: any[], incoming: any[], compare: any[] = incoming): any[] {
  if (history.length === 0) return incoming;
  const isEchoable = (m: any) => m?.role === 'assistant' || m?.role === 'tool';
  /** Last assistant/tool index below `limit` — the echo anchor; -1 when the POST is all new. */
  const anchorBelow = (limit: number): number => {
    for (let i = limit - 1; i >= 0; i--) if (isEchoable(incoming[i])) return i;
    return -1;
  };
  let end = incoming.length; // one past the last message that may serve as the echo anchor
  while (end > 0 && isEchoable(incoming[end - 1])) end--;
  if (end === incoming.length) return incoming.slice(anchorBelow(end) + 1); // no trailing block
  // A trailing assistant/tool block is a PREFILL only if the rows in front of it are genuinely new.
  // Compared through `compare` — the same rows as the input chain will render them — because `history`
  // holds what the chain PRODUCED and `incoming` is what the client SENT. `compare` is index-parallel
  // to `incoming` and defaults to it, so a deployment with no input processors compares exactly what
  // it did before.
  // AN ECHO IS A SUFFIX, not a set of rows that each appear somewhere. This was a `Set` over the whole
  // history, so a row counted as "already sent" if it matched ANY stored row at ANY position — and
  // redaction exists to collapse distinct texts onto one token, which makes such a collision ordinary
  // rather than exotic. Measured: turn 1 stored `soru [MASKED_EMAIL]` (from `a@x.com`); turn 2 sent a
  // genuinely new `soru b@y.com` plus a client-side tool round; the new question masked to the same
  // string, matched turn 1's row, and the whole turn was dropped — the model was never shown the
  // question and the thread ended with two assistant rows under one user row. Silent, and worse than
  // the growth the comparison was fixed to stop.
  //
  // Position-by-position against the TAIL is what "the client re-sent what it already has" actually
  // means, and it is strictly narrower: a genuine regenerate still matches, while a new turn that only
  // RESEMBLES an old row no longer does.
  // Compared as role + text rather than by JSON: a stored assistant row holds a parts array while a
  // client posts a plain string, so the two are never JSON-equal. The old check dodged that by looking
  // only at the rows in FRONT of the trailing block — which is what made the collision invisible, since
  // those rows alone cannot tell "the client re-sent the thread and added a tool round" from "the
  // client asked something new that happens to mask identically". The trailing rows are the only thing
  // that distinguishes them, so they have to be comparable, so they are normalised.
  const norm = (m: any): string => {
    const c = m?.content;
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p))).join('')
      : JSON.stringify(c);
    return `${m?.role}\u0000${text}`;
  };
  // Where in the thread this POST starts. A client re-POSTs a SUFFIX of the conversation (often all of
  // it), so every incoming row that lands inside `history` must match at ITS OWN position, and the rows
  // past the end are the new part. An offset only counts if the claimed rows are covered by history —
  // a claimed row beyond the end was never stored, whatever it resembles.
  let isEcho = false;
  for (let o = 0; o <= history.length && !isEcho; o++) {
    let ok = true;
    let matched = 0;
    for (let i = 0; ok && i < incoming.length && o + i < history.length; i++) {
      if (norm(compare[i]) !== norm(history[o + i])) ok = false; else matched++;
    }
    for (let i = anchorBelow(end) + 1; ok && i < end; i++) if (o + i >= history.length) ok = false;
    // AT LEAST ONE ROW HAS TO HAVE ACTUALLY MATCHED. At `o === history.length` the inner loop never
    // runs, so `ok` stayed true and the POST was declared an echo without a single comparison — which
    // any all-echoable `incoming` reaches, because the coverage loop below it is empty too. Measured: a
    // client sending one tool result on its own, for a NEW `toolCallId` whose text matched an older
    // result (`ok`, `true`, `success` — ordinary tool output), had it dropped silently: neither shown
    // to the model nor written to the thread. Vacuous truth is not evidence of an echo.
    isEcho = ok && matched > 0;
  }
  if (!isEcho) return incoming.slice(anchorBelow(end) + 1);
  return incoming.slice(anchorBelow(incoming.length) + 1); // regenerate/continue: nothing is new
}

/**
 * Why a turn could not be re-read out of the post-processor context (see reportIncomingLoss).
 * `messages-dropped` — the chain returned no `messages` array at all (flattened into `prompt`, or a
 * partial ProcessorInput). `boundary-lost` — the chain rebuilt everything, so nothing anchors the
 * history/incoming split. `turn-dropped` — the split is known and the chain removed the turn from it.
 */
export type IncomingLossReason = 'messages-dropped' | 'boundary-lost' | 'turn-dropped';

/** The `:memctx` journal record — MemoryContextProvenance plus the run-side counts (see runKeys.memoryContext). */
export interface MemoryContextRecord extends MemoryContextProvenance {
  v: 1;
  threadId: string;
  /**
   * New message(s) this turn actually contributed (after echo-trim), counted against the FROZEN
   * `:input` — so when input processors changed the count, this is the POST-chain number
   * (see reconcileProcessedIncoming). regression.ts's `stripMemoryContext` slices exactly this many
   * trailing messages off the frozen input, which is only sound if the two agree.
   * FROZEN-INPUT RELATIVE, deliberately: when the chain appended its own rows BEHIND the turn they
   * are part of this trailing block (they were sent to the model) but are NOT persisted to the
   * thread — `chainAppended` says how many, so "what memory holds" is `incomingCount - chainAppended`.
   */
  incomingCount: number;
  /**
   * How many of the trailing `incomingCount` rows were located as INPUT-PROCESSOR OUTPUT sitting
   * behind the turn (a policy reminder, a "[trimmed]" marker) and therefore kept out of thread
   * memory — see trackTurnEnd. Absent when the chain appended nothing (every run without processors,
   * and every processor that only rewrites what it is given).
   */
  chainAppended?: number;
  /**
   * How many of the persisted rows sat INSIDE the turn without the caller having sent them — a
   * just-in-time hint dropped between two of its messages, or an appended note whose own processor
   * rewrote the turn as well and so left nothing for trackTurnEnd to locate. Unlike `chainAppended`
   * these ARE written to the thread; there is no evidence that separates them from caller content
   * (see trackTurnEnd's REJECTED count-as-locator), so they are counted instead of guessed at, and
   * "how much of this turn the caller actually wrote" stays answerable months later. Absent when the
   * chain contributed nothing inside the turn — every run without processors, and every processor
   * that only rewrites what it is given.
   */
  chainInserted?: number;
  /** Client-echoed messages dropEchoedHistory stripped from the request (0 = delta-only client). */
  echoTrimmed: number;
  /**
   * Set when the input-processor chain left NO recoverable copy of this turn, so the thread was
   * stored with an answer and no question (see reportIncomingLoss). Absent on every healthy run.
   */
  incomingUnrecoverable?: IncomingLossReason;
  /**
   * Set when this turn was dropped as a duplicate on the POST-processor shapes only — the raw texts
   * may well have differed and been collapsed by redaction (see reconcileProcessedIncoming's
   * residual note). Absent when the dedupe did not fire.
   */
  incomingDedupedByShape?: true;
  /**
   * Where each part of the FROZEN `:input.messages` came from, as half-open spans (observations /
   * recall / recent / incoming) — computed by the run after the input chain ran, so it is true to what
   * was frozen, or says why it cannot be (see MemoryLayout.status). Read it with `readMemoryLayout`:
   * a record without it reads `absent`, and nothing derives one from the counts.
   *
   * When its status is `exact` or `changed`, `recalled`, `recent`, `recentCount` and `observationCount`
   * above are SETTLED with it (memory-layout.ts settleProvenance): they describe what the model was
   * sent, rows an input processor removed are counted in `layout.droppedByChain`, and
   * `observations + recalled + recentCount + foreign + ambiguous + incomingCount === layout.n` — a check
   * that holds by construction and so proves nothing about the labels (an alignment that called every
   * row foreign would pass it); `unresolved` exists so that case is never written as `changed`. Under every other
   * status they are memory's own report, taken before the input processors ran.
   */
  layout?: MemoryLayout;
  /** Where memory's system text (working memory) sits inside the frozen `:input.system`. */
  systemSpans?: SystemSpans;
}

/**
 * What the input chain WILL make of these rows, for comparison only — never for what is sent or stored.
 *
 * `dropEchoedHistory` asks "did the client just echo back what is already in the thread". The thread
 * holds the chain's OUTPUT (masked), the client re-POSTs its own transcript (raw), and the chain has
 * not run yet at that point — it cannot, because the boundary this function feeds is what the chain is
 * then tracked across. So the two sides were never comparable, every regenerate under a redactor read
 * as new, and the thread grew: measured 2 → 5 → 9 → 14 → 20 rows over four regenerates, against
 * 2 → 3 → 4 → 5 → 6 with no processors. The cost grew per turn because each unmatched turn left more
 * unmatched history for the next one to re-append.
 *
 * Running the chain a second time here is safe for the transform (`processInput` is a pure, repeatable
 * mapping — that is what lets a resumed run reuse the frozen `:input`), but NOT for its journal
 * writes: `recordProcessorReport` is first-wins, so a dry run over the incoming rows ALONE would win
 * the key and report a smaller count than the real pass over history + incoming. It is therefore given
 * a ctx whose journal swallows both halves of that read-then-write.
 *
 * Bails out to the raw rows — i.e. exactly today's behaviour — whenever the answer cannot be trusted:
 * a processor that throws, one that returns no `messages`, or one that changes their COUNT (a
 * summariser legally returns fewer), since the result must stay index-parallel to `incoming`.
 */
function makeEchoView(
  processors: Processor[] | undefined,
  journal: Journal,
  runId: string,
): ((rows: any[], system?: unknown) => Promise<any[] | undefined>) | undefined {
  const chain = (processors ?? []).filter((p) => typeof p.processInput === 'function');
  if (chain.length === 0) return undefined;
  // A PROXY, not `{...journal}`: a Journal is a class instance, so a spread copies its own fields and
  // leaves every prototype method behind. Measured on `InMemoryJournal` — the spread kept `get`/`put`
  // (the two written here) and dropped `putIfAbsent`, `putIfMatch` and `incrBy`. The way in is
  // `ctx.journal`, which is public API a processor may call anything on: such a call throws on the
  // missing method, the catch below swallows it, and the view silently falls back to the raw rows —
  // present, costing a chain run, doing nothing. NOT `ctx.step`, which an earlier version of this
  // comment blamed: it is a get+put memoize and works either way, and the mutation said so. Everything
  // except the two swallowed calls is delegated to the real journal, bound to it so private state
  // still resolves.
  const silent = new Proxy(journal, {
    get (target, prop, receiver) {
      if (prop === 'get') return async () => undefined;
      if (prop === 'put') return async () => {};
      const v = Reflect.get(target, prop, receiver === undefined ? target : target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as Journal;
  // `ctx.step` REFUSES here, rather than running. It exists for decisions that are expensive or not
  // deterministic — the doc names model-based moderation — and journals them so a resume reuses the
  // one answer. A dry run cannot journal (its writes are swallowed, which is the point), so a stepping
  // processor would COMPUTE TWICE per turn: measured, `computeCalls` went 1 → 2. Doubling a moderation
  // call to save a duplicated row is the wrong trade, so the throw lands in the catch below and the
  // view falls back to the raw rows — such a deployment keeps the growth this fix removes, and keeps
  // its one model call. Everything else on `ctx.journal` still works.
  const ctx: ProcessorCtx = {
    ...createProcessorCtx(silent, runId),
    step: () => { throw new Error('gnl: echo view is a dry run — ctx.step is not available here'); },
  };
  return async (rows: any[], system?: unknown): Promise<any[] | undefined> => {
    try {
      let msgs = rows;
      for (const p of chain) {
        // `system` rides along because a processor may READ it and decide differently — measured, one
        // that labelled messages from `i.system` produced a different masked shape in the dry run than
        // in the real pass, the comparison stopped matching, and the growth came back. Passed, not
        // used: whatever the chain returns for `system` is discarded.
        const out = await p.processInput!({ messages: msgs, ...(system !== undefined ? { system } : {}) } as never, ctx);
        if (!Array.isArray(out?.messages) || out.messages.length !== rows.length) return undefined;
        msgs = out.messages;
      }
      // ONLY the rows the INPUT chain is what stored them. A user row reaches the thread through
      // `processInput`, so the masked copy is what to compare against. A model's own reply does NOT: it
      // is stored through `processOutput`, or raw when the processor only defines an input hook — which
      // is exactly what `on: 'input'` means. Masking those here made the comparison miss whenever the
      // MODEL's text contained something the input hook would transform, and the growth came back:
      // measured with an input-only redactor and a reply containing an address, 2 → 5 → 9 → 14. The
      // client holds whatever it was served, so an echoed assistant row already matches the stored one
      // as sent — with `on: 'both'` both sides are masked, with `on: 'input'` both are raw.
      return rows.map((m, i) => (m?.role === 'assistant' || m?.role === 'tool' ? m : msgs[i]));
    } catch {
      return undefined; // a processor that cannot answer is not evidence about the echo (the comparison falls back to the raw rows — the title never does)
    }
  };
}

async function prepareMemoryContext(
  memory: Memory,
  threadId: string,
  resourceId: string | undefined,
  rest: PreparedInput,
  echoView?: (rows: any[], system?: unknown) => Promise<any[] | undefined>,
  trigger?: { runId: string; requestRootId: string },
): Promise<{ incoming: any[]; wmTool?: Record<string, any>; alreadyStored: boolean; provenance?: MemoryContextRecord; historyCount: number; adoptedResourceId?: string; layoutSeed?: LayoutSeed; title?: string }> {
  const rawIncoming: any[] = rest.messages ?? (rest.prompt != null ? [{ role: 'user', content: rest.prompt }] : []);
  delete rest.prompt;
  const echoSystem = rest.system;
  const echoProcessed = echoView ? await echoView(rawIncoming, echoSystem) : rawIncoming;
  const echoCompare = echoProcessed ?? rawIncoming;
  // `:cut`, the title the write-ahead gives a thread with none: cut from the input chain's VIEW of the first user
  // text, never from the raw message. No view (a processor that cannot answer a dry run) leaves the thread untitled:
  // an absent title costs a label, a raw one costs the redaction. The stored message is the chain's REAL output,
  // which may be raw when the chain does not mask — the title still never comes from anything but the view.
  const title = echoProcessed ? cutTitle(echoProcessed) : undefined;
  // Özne beyan edilmemişse thread'in sahibi BENİMSENİR (ve `:input`'a o yazılır — persistInput).
  // Uyuşmazlık KONTROLÜ burada DEĞİL: hiçbir şey yazılmadan önce, çağıranın erken kapısında
  // (runDurableInner/streamDurableInner). İki yerde kontrol iki gerçeklik demek olurdu; burada
  // yapılan tek şey, sahibi bilinen bir thread'de sahibi ADINI vermeyen çağırana onu vermek.
  // Kısa devre korunuyor: özne beyan edilmişse depoya hiç gidilmez.
  //
  // OKUMA HATASI YAYILIR (`.catch` yok, bilerek — registry.ts'teki iş akışı/ağ kapılarıyla aynı
  // karar). Yutulan hata burada "sahibi yok" diye okunuyordu ve `:input` ilk yazan kazandığı için
  // sonucu KALICI: depo bir an arızalandı diye koşum sonsuza dek sahipsiz doğuyor, `ownershipDenied`
  // `!owner` dalında sessizce geçiyor ve `purgeResource` o koşumu hiç bulamıyor.
  // R14: the owner comes from the run's caller, which the thread gate resolved from the RECORD.
  const rid = resourceId;

  if (typeof memory.loadContext === 'function') {
    // Rich path (Phase 14 AgentMemory): composes recall + WM + OM + tool in a single pass.
    // `titleIncoming` is what the thread title (and the title-generating model) may see: the input chain's
    // OUTPUT. The stored message body is masked by `piiRedactor`; the title was cut from the raw text and
    // written to `gnl_threads.title` — plain, listed in Studio, and left behind by a journal-only purge.
    // When the chain's view cannot be computed (`echoProcessed` undefined) the thread is left untitled:
    // an absent title costs a label, a raw one costs the redaction.
    // `runId` and `requestRootId`: THE TRIGGERING RUN of a memory builder pass the load starts (MB20): the builder's model
    // spend counts on this run and its request, and a canceled run starts no builder call (MB22).
    const mc = await memory.loadContext(threadId, {
      query: lastUserText(rawIncoming), resourceId: rid, incoming: rawIncoming, titleIncoming: echoProcessed ?? [],
      ...(trigger ? { runId: trigger.runId, requestRootId: trigger.requestRootId } : {}),
    });
    const history = mc.messages ?? [];
    // F1: strip client-echoed history first (full-history POSTing clients), THEN the retry dedupe.
    const incoming = dropEchoedHistory(history, rawIncoming, echoCompare);
    // Retry dedupe (see historyEndsWithIncoming): when the loaded history already ends with this
    // turn's incoming (a prior attempt write-ahead-appended it), do NOT concat it again — the model
    // would see the user message twice and writeAheadIncoming would store it twice.
    const alreadyStored = historyEndsWithIncoming(history, incoming);
    const sent = withoutSignedReasoning(history, rest.providerOptions); // after the comparisons above: a caller echoes what the thread keeps
    rest.messages = alreadyStored ? [...sent] : [...sent, ...incoming];
    const sysPrefix = systemText(rest.system);
    if (mc.system) rest.system = [sysPrefix, mc.system].filter(Boolean).join('\n\n');
    const layoutSeed: LayoutSeed = {
      observations: (mc.provenance?.observationCount ?? 0) > 0 ? 1 : 0,
      recalled: mc.provenance?.recalled?.length ?? 0,
      recent: mc.provenance?.recentCount ?? history.length,
      history: sent,
      ...(mc.system ? { wm: { text: mc.system, prefix: sysPrefix } } : {}),
    };
    const provenance: MemoryContextRecord = {
      v: 1, threadId,
      recalled: mc.provenance?.recalled ?? [],
      recentCount: mc.provenance?.recentCount ?? history.length,
      ...(mc.provenance?.recent !== undefined ? { recent: mc.provenance.recent } : {}),
      ...(mc.provenance?.observationCount !== undefined ? { observationCount: mc.provenance.observationCount } : {}),
      ...(mc.provenance?.workingMemoryChars !== undefined ? { workingMemoryChars: mc.provenance.workingMemoryChars } : {}),
      incomingCount: incoming.length,
      echoTrimmed: rawIncoming.length - incoming.length,
    };
    // `historyCount` is the history/incoming BOUNDARY inside `rest.messages` — see
    // reconcileProcessedIncoming for why the split has to be recoverable after the input processors ran.
    return { incoming, wmTool: mc.tools, alreadyStored, provenance, historyCount: sent.length, layoutSeed, ...(rid ? { adoptedResourceId: rid } : {}), ...(title !== undefined ? { title } : {}) };
  }
  // Legacy path (BasicMemory / SemanticMemory) — provenance is the limited truth this path can see:
  // everything loaded counts as the recent window (no recall refs, no OM).
  const history = await memory.getMessages(threadId, { query: lastUserText(rawIncoming), resourceId: rid });
  const incoming = dropEchoedHistory(history, rawIncoming, echoCompare);
  const alreadyStored = historyEndsWithIncoming(history, incoming);
  const sent = withoutSignedReasoning(history, rest.providerOptions); // as above
  rest.messages = alreadyStored ? [...sent] : [...sent, ...incoming];
  let wmChars: number | undefined;
  let wmSeed: LayoutSeed['wm'];
  if (memory.getWorkingMemory) {
    const wm = await memory.getWorkingMemory(threadId);
    if (wm) {
      const text = `# Working Memory\n${wm}`;
      wmSeed = { text, prefix: systemText(rest.system) };
      rest.system = [wmSeed.prefix, text].filter(Boolean).join('\n\n');
      wmChars = String(wm).length;
    }
  }
  const layoutSeed: LayoutSeed = { observations: 0, recalled: 0, recent: sent.length, history: sent, ...(wmSeed ? { wm: wmSeed } : {}) };
  // Legacy refs: plain message objects (no store seq) — seq is the array index; preview via the
  // SHARED messagePreview (memory.ts) so tool-call/tool-result rows read structurally, not as "—".
  const provenance: MemoryContextRecord = {
    v: 1, threadId, recalled: [], recentCount: history.length,
    recent: history.slice(-PROVENANCE_RECENT_CAP).map((m: any, i: number) => ({
      threadId, seq: Math.max(0, history.length - PROVENANCE_RECENT_CAP) + i, role: String(m?.role ?? '?'), preview: messagePreview(m),
    })),
    ...(wmChars !== undefined ? { workingMemoryChars: wmChars } : {}),
    incomingCount: incoming.length,
    echoTrimmed: rawIncoming.length - incoming.length,
  };
  return { incoming, alreadyStored, provenance, historyCount: sent.length, layoutSeed, ...(rid ? { adoptedResourceId: rid } : {}), ...(title !== undefined ? { title } : {}) };
}

/**
 * Carry the history/incoming boundary across ONE processor's transform.
 *
 * Needed because a processor is PURE: it returns a new array of new objects, so the `incoming`
 * reference the memory path captured before the chain ran still points at the caller's RAW messages.
 * Persisting that reference is how raw PII reached thread memory while the journal, the prompt and the
 * caller's result were all correctly masked (measured — see processor-memory-redaction.test.ts).
 * The boundary is what lets the memory path re-read this turn's messages out of the array the model
 * actually receives, instead of trusting a stale reference.
 *
 * The signals below are tried STRONGEST FIRST. Each one is EVIDENCE (a surviving object identity, a
 * surviving shape, an unchanged layout) — none of them is a guess about where the boundary
 * "probably" is. The two POSITIONAL signals (unchanged count, boundary 0) are the weakest of the
 * set, because they are true about the array's LENGTH while saying nothing about its indices:
 *
 *   1. LAYOUT UNCHANGED — same count AND the same role at every index. This is the pure text
 *      transform (piiRedactor, safety, moderation), the case the leak was actually reported for, and
 *      it is checked first because it is the hot path: an O(n) role scan, no allocation, and it ends
 *      the search for every processor that rewrites content in place. The role check is what makes
 *      it EVIDENCE rather than a length coincidence — see the counter-example below. COST, re-measured
 *      per processor per turn against the code as it actually ships (Node 22, 200k iterations after
 *      warmup, two runs): ~30-60ns on an empty thread, ~130-250ns at 20 history messages, ~730ns-1µs
 *      at 100, and ~2.9-4.1µs at 400. An earlier version of this note said "1µs at 400", which was
 *      about three times optimistic — 1µs is what ONE HUNDRED history messages costs, not four
 *      hundred. Two things it left out: the scan is O(history), so the number grows with the thread
 *      and not with the turn; and it runs TWICE per processor, once here and once as trackTurnEnd's
 *      E1 (the two scans are 85-95% of the whole span-tracking cost above — the ladders below are
 *      almost free by comparison, because on this path they never run). Still four orders of magnitude
 *      under the model call it rides along with, and end-to-end over the shipped chain (piiRedactor +
 *      moderation + tokenLimit, 100 turns) the difference is noise — but "four orders" is the honest
 *      claim at a realistic thread size, not five.
 *   2. The EARLIEST of the turn's own messages to survive, BY IDENTITY. A processor that removes
 *      messages is written as a filter (tokenLimiter's trim-oldest: `messages.filter(...)`), and a
 *      filter keeps its survivors' object identity, so the boundary is simply where the first of them
 *      ended up — including when the row that did NOT survive is the turn's opening one, which is
 *      exactly what a tight token budget trims. This also absorbs a processor that INSERTS ahead of
 *      the new turn — the insertion lands on the HISTORY side, which is what a just-in-time retrieval
 *      artifact is (regenerated next turn; persisting it compounds).
 *   3. The HISTORY side, by identity: the last loaded-history message that survived — everything
 *      after it is this turn. Covers a chain that rebuilt the new turn but left history alone, and a
 *      chain that summarized/trimmed history down to messages it did not rewrite. It is also a FLOOR
 *      under signal 2 rather than a fallback for it: a caller row hoisted in FRONT of the history
 *      must not drag the boundary back over rows the thread already holds.
 *   4. BOUNDARY 0 → the thread had no history, so whatever the chain produced is entirely this turn.
 *      Below the identity signals on purpose: on an empty thread an INJECTOR's prepended context is
 *      the only other thing in the array, and identity can still tell the two apart. Above the shape
 *      signals on purpose: a first turn is allowed to be a seeded few-shot transcript, where the same
 *      shape may legitimately appear more than once and "all of it is the turn" is the documented rule.
 *   5. The first incoming message BY SHAPE, searched from the END (so a message duplicated earlier in
 *      history cannot win over the live turn). Covers the common summarizer — rewrite the history,
 *      carry the new question through verbatim.
 *   6. The HISTORY side BY SHAPE, likewise searched from the END: the last loaded-history message
 *      that still appears anywhere in the result. Covers the chain that rebuilds every object AND
 *      rewrites the new turn (redact) while leaving some history row textually intact — the net-zero
 *      trim-and-annotate, where signal 1's length is unchanged but nothing is where it was.
 * REMOVED — signal 7, "COUNT UNCHANGED, unguarded" (signal 1's premise without the role evidence),
 * which used to sit at the bottom of this ladder and return the old index. It was kept on the theory
 * that it could never do WORSE than the pure-count rule it replaced; measured, it is a coin flip with
 * counter-examples in BOTH directions, which by this file's own standard is not a rule. Same
 * processor (rewrite every message, same count, one role changed so signal 1 does not apply), two
 * permutations, one thread of [Q1, A1] plus the turn Q2:
 *   rotate LEFT  → [<A1>, <Q1>, <Q2>]: index 2 still holds the turn, so it happened to be right.
 *   rotate RIGHT → [<Q2>, <Q1>, <A1>]: index 2 holds a rewritten ASSISTANT message from the history,
 *                  and the thread stored it as the user's turn — `incomingCount: 1`, no stamp, no
 *                  warning, and the real question nowhere. A silent, wrong-content write.
 * Nothing in the suite exercised it (measured: mutating it to BOUNDARY_LOST left all 1467 durable
 * tests green), and losing the question loudly is this file's documented preference over writing
 * someone else's message quietly. Those shapes now report BOUNDARY_LOST — see reportIncomingLoss.
 *
 * When none of them hold — the chain dropped messages AND rebuilt every survivor, so nothing from
 * before is recognizable after — the boundary is REPORTED LOST (`BOUNDARY_LOST`) instead of being
 * clamped into range. The old clamp was biased to the end of the array: on a shortened array it
 * collapsed onto `msgs.length`, the split came out empty, and the turn was silently NOT persisted —
 * measured on summarizer-shaped chains, a thread holding an answer with no question. Losing the
 * question is not a smaller failure than persisting the wrong message, so neither is chosen silently:
 * see reportIncomingLoss.
 *
 * REJECTED — the original order, with the two positional signals FIRST. Measured: a processor that
 * redacts, drops the oldest message and appends a "[trimmed]" marker changes the count by NET ZERO,
 * so the pure-count rule returned the old index unchanged and the split landed on the marker. The
 * thread stored the processor's own note as the user's turn, the question was gone, and `:memctx`
 * still read `incomingCount: 1` with no loss stamp — a silent, wrong-content write. The identity and
 * shape signals had the right answer available the whole time; they just never ran (pinned in
 * processor-memory-redaction.test.ts, "the history/incoming boundary survives processors that MOVE
 * the turn"). Same defect for `boundary === 0` and an injector on an empty thread.
 *
 * What this function must never do is hand back the PRE-chain array — that is the leak itself. Every
 * value it returns indexes into the POST-chain array, and the lost case returns no index at all.
 *
 * REJECTED — clamping to the tail instead (`after.length - (before.length - boundary)`, "the turn is
 * however many messages it was, counted from the end"): it fixes the summarizer but breaks the chain
 * that DROPS the new turn, where the tail is a history assistant message and persisting it as this
 * turn's incoming corrupts the thread. Measured on both; a rule with counter-examples in both
 * directions is not a rule.
 *
 * REJECTED — letting the processors mutate `incoming` in place (the "just make it the same object"
 * fix): pii.ts is deliberately pure/deterministic, which is what makes "same masking on resume" true
 * and what regression.ts's frozen-input replay assumes; mutation would also silently rewrite the
 * caller's own message array.
 */
const BOUNDARY_LOST = -1;

/**
 * The turn is the frozen `prompt`, not a slice of a `messages` array — the one case where a
 * non-array frozen input still has a recoverable turn (see adoptFrozenInput).
 */
const PROMPT_IS_TURN = -2;

/** What `persistInput` froze under `:input` (plus the format stamp, which readers ignore).
 *  `resourceId` was always WRITTEN here (see persistInput) and simply never listed — the type
 *  described the fields the replay path read. The derived-run ownership gate reads it, so it is spelled
 *  out now rather than reached for through a cast. */
type FrozenInput = { prompt?: unknown; messages?: unknown; system?: unknown; threadId?: string; resourceId?: string; hash?: string; actor?: string; startedBy?: string; workKey?: string; workScope?: WorkScope; origin?: InputOrigin; turn?: FrozenTurn };
/**
 * Where this turn sits in the frozen `messages`: its trailing `count` rows, the last `appended` of them
 * input-processor output behind it. Frozen WITH the input, in the same write, because a re-entry needs
 * it to persist the question — see adoptFrozenInput.
 */
type FrozenTurn = { count: number; appended?: number; token?: string };

/**
 * NOT EVERY `:input` IS A FROZEN AGENT INPUT.
 *
 * The key does two jobs now. On the agent path it holds the frozen request (persistInput). On the
 * workflow (registry.ts), NETWORK (registry.ts) and batch-item (batch.ts) paths it holds an IDENTITY
 * record and nothing else — `{at, resourceId?, actor?, threadId?, workflow|network|batch}` — written
 * there because the ownership gate, `listRunsPaged({resourceId})` and `purgeResource` all read THAT
 * key and nowhere else. Putting the owner anywhere else would have meant rewriting three surfaces.
 *
 * The agent path, meanwhile, decides "this input is already frozen" from the key's TRUTHINESS. So an
 * identity record read as a frozen input, and `adoptFrozenInput` then assigned its (absent)
 * prompt/messages/system onto `rest` — i.e. UNDEFINED. Measured on a workflow runId handed to
 * `runDurable`: an empty request went to the model, and the agent's model/tool rows landed under a
 * runId that already belongs to a workflow. batch.ts's own header had written the invariant down —
 * "resumeRun'la RESUME EDİLMEZ (frozen :input yok)" — and the identity write is what made it false.
 *
 * BOTH HALVES OF THE TEST ARE LOAD-BEARING. The record NAMES ITSELF (`workflow`/`network`/`batch`),
 * and it carries none of prompt/messages/system. Either half alone over-reaches: a run started with
 * `messages` and no `prompt` is a perfectly ordinary frozen input, and a future identity field on a
 * real agent run must not disqualify it. A genuine persistInput record always has one of the three
 * (an agent run with no request at all is not a thing this engine produces).
 *
 * ONE helper, three call sites (runDurable / streamDurable / resumeRun) — a second copy of this
 * predicate is a second definition of what "frozen" means.
 *
 * EXPORTED because retention asks the same question: an identity record leaves NO readable entry
 * behind, so the sweep could not date it and kept it forever (see sweepRuns). "Is this a frozen
 * agent input or a name tag?" must have one answer, not one per module.
 */
export function identityOnlyInput(frozen: FrozenInput | undefined): { kind: 'workflow' | 'network' | 'batch'; name?: string } | undefined {
  if (!frozen || typeof frozen !== 'object') return undefined;
  const f = frozen as FrozenInput & { workflow?: unknown; network?: unknown; batch?: unknown };
  // A LIST rather than a chain of ternaries: this predicate has already lagged the vocabulary once —
  // the network path started writing identity records and the ternary chain didn't know the word, so
  // a network runId walked into the agent door exactly the way a workflow runId used to.
  const KINDS = ['workflow', 'network', 'batch'] as const;
  const kind = KINDS.find((k) => typeof (f as Record<string, unknown>)[k] === 'string');
  if (kind === undefined) return undefined;
  if (f.prompt !== undefined || f.messages !== undefined || f.system !== undefined) return undefined;
  const name = (f as Record<string, unknown>)[kind] as string;
  return { kind, ...(name ? { name } : {}) };
}

/**
 * The turn's span inside the message array: `[start, end)`. `start` is the history/incoming boundary
 * (see trackIncomingBoundary); `end` is one past the turn's LAST message, which is `messages.length`
 * unless the chain put something BEHIND the turn (see trackTurnEnd).
 */
interface IncomingSpan {
  start: number;
  end: number;
}

/** Last index >= `min` whose JSON shape equals `want`, or -1. */
function lastIndexByShape(after: any[], want: string, min = 0): number {
  for (let i = after.length - 1; i >= min; i--) {
    if (JSON.stringify(after[i]) === want) return i;
  }
  return -1;
}

/** Last index >= `min` holding `want` BY OBJECT IDENTITY, or -1. */
function lastIndexByIdentity(after: any[], want: unknown, min = 0): number {
  for (let i = after.length - 1; i >= min; i--) if (after[i] === want) return i;
  return -1;
}

function trackIncomingBoundary(before: any[], after: any[], span: IncomingSpan): number {
  const boundary = span.start;
  if (boundary < 0) return boundary; // already lost — stays lost for the rest of the chain
  const sameCount = after.length === before.length;
  // 1 — layout unchanged (count AND roles): the pure-transform hot path, ended here as before.
  if (sameCount && before.every((m, i) => m?.role === after[i]?.role)) return boundary;
  // 2 — IDENTITY, over the WHOLE turn and not only its first message. `before[boundary]` alone is
  // the weaker half of the same evidence: a chain that DROPS the turn's opening rows keeps the rest
  // by identity (every `filter`-shaped processor does — tokenLimiter's trim-oldest is one, and under
  // a budget tight enough to cut into the turn it drops exactly that first row), and looking only at
  // the row that did not survive threw the surviving ones away. Measured with the shipped
  // tokenLimiter at `maxInputTokens: 20`: `modelRows=1 QUESTION_STORED=false incomingCount=0
  // lost=boundary-lost`, while the turn's own last message sat in `after[0]` under its original
  // identity — the very evidence trackTurnEnd's E2 was already using on the other side of the turn.
  // The EARLIEST survivor is the boundary (a filter preserves order, so nothing of the caller's can
  // precede it), and the search is over the turn only, so its cost is the turn's width — 1-3 rows —
  // not the thread's.
  let firstCaller = -1;
  for (let i = boundary; i < span.end; i++) {
    if (before[i] === undefined) continue; // never let a hole match a hole
    const at = after.indexOf(before[i]);
    if (at >= 0 && (firstCaller < 0 || at < firstCaller)) firstCaller = at;
  }
  let histFloor = -1;
  for (let j = boundary - 1; j >= 0; j--) {
    const at = after.indexOf(before[j]); // 3
    if (at >= 0) { histFloor = at + 1; break; }
  }
  // The history side is a FLOOR under the identity signal, never overridden by it: a chain that
  // hoists a caller row in FRONT of the loaded history (a "system messages first" normalizer) would
  // otherwise pull the boundary to 0 and persist the entire thread as this turn.
  if (firstCaller >= 0) return Math.max(firstCaller, histFloor);
  if (histFloor >= 0) return histFloor;
  if (boundary === 0) return 0; // 4
  const firstIncoming = before[boundary];
  if (firstIncoming !== undefined) {
    const at = lastIndexByShape(after, JSON.stringify(firstIncoming)); // 5
    if (at >= 0) return at;
  }
  for (let j = boundary - 1; j >= 0; j--) {
    const at = lastIndexByShape(after, JSON.stringify(before[j])); // 6
    if (at >= 0) return at + 1;
  }
  return BOUNDARY_LOST;
}

/**
 * Carry the turn's END across ONE processor's transform — the mirror of trackIncomingBoundary, for
 * the other side of the turn.
 *
 * WHY IT EXISTS. The boundary alone says where the turn STARTS; everything after it was taken to be
 * the turn. A processor that appends BEHIND the turn — a compliance/policy reminder, a "[trimmed]"
 * marker — therefore had its own note persisted into the thread as part of the user's turn. Measured
 * with a policy-reminder processor over 10 turns (a `{role:'system'}` row appended every turn):
 * memory grew to 30 rows of which 10 were the processor's note (33% of rows, +83% of characters
 * against the same thread without it), and because the note is stored it is RELOADED as history and
 * a fresh one is appended on top — the model saw the reminder ONCE on turn 1 and TEN TIMES on turn
 * 10, when the processor's intent was "once per turn". `tokenLimiter` makes that worse rather than
 * better: `keepSystem` protects `role:'system'` rows from trimming, so the accumulated notes are the
 * LAST thing evicted while real conversation goes first.
 *
 * WHY IT IS EVIDENCE AND NOT A GUESS. Content that sits AFTER the caller's last message cannot be
 * the caller's, because the caller's contribution ends with the caller's last message. So locating
 * that one message post-chain is enough — no rule about what a note "looks like" is needed:
 *
 *   E1. LAYOUT UNCHANGED (same count AND the same role at every index) — the pure text transform;
 *       the end is where it was. Same hot-path check, and the same evidence, as boundary signal 1.
 *   E2. The turn's LAST message BY IDENTITY, searched from the END and only at indices >= the
 *       (already tracked) start. Identity survives every processor that spreads/filters instead of
 *       rebuilding — which is what an appending processor does, and what a MULTI-processor chain
 *       leaves the appender to work with even when an earlier link rewrote every message (each link
 *       is tracked separately, so redact-then-append is fully covered).
 *   E3. …the same message BY SHAPE, likewise from the END and bounded below by the start. Covers a
 *       chain that rebuilds objects without changing their content.
 *
 * Searched from the END (and never below `start`) for the same reason the boundary's shape signals
 * are: a message repeated earlier in the thread must not win over the live one, and the turn's last
 * message can never sit inside the history.
 *
 * THE COUNT IS A VETO, NEVER A LOCATOR. `span.end - span.start` is how many messages the caller
 * actually contributed — a NUMBER, so using it leaks nothing (unlike the pre-chain messages
 * themselves, which are the unmasked originals and are never read back). It is used ONLY to REFUSE
 * evidence: a narrowed span may never come out SHORTER than the caller's own message count. That
 * kills the one counter-example the identity signal has — a processor that REORDERS the turn (moving
 * a trailing `system` row to the front, say) leaves the caller's "last" message somewhere in the
 * middle, and cutting there would drop genuine caller content. Refusing is safe: the fallback is the
 * old behavior (the turn runs to the end of the array), which over-persists rather than losing anything.
 *
 * REJECTED — using the count as a LOCATOR (`next.slice(0, callerCount)`, "the turn is however many
 * messages the caller sent, counted from the boundary"). Measured counter-example: a processor that
 * inserts a row BETWEEN two messages of a two-message turn. The head-clamp then keeps
 * `[msg1, note]` and DROPS `msg2` — caller content silently replaced by processor output, which is
 * the exact failure class the boundary work removed. Its tail-anchored twin (`next.slice(-count)`)
 * fails symmetrically on an insertion in FRONT of the turn. Counter-examples in both directions, so
 * it is not a rule; as a veto the same number has no counter-example at all.
 *
 * REJECTED — the role heuristic ("a `system` row after a user turn cannot be the user's"). It is a
 * rule about shapes, not evidence about this turn: a caller may legitimately send a trailing
 * per-turn `system` instruction, and an assistant prefill is an ordinary trailing message too.
 * Dropping either would lose caller content in exchange for a case E2 already covers.
 *
 * RESIDUAL, unfixed and measured: when ONE processor both REWRITES every message and appends behind
 * the turn, identity is gone and the shape changed, so nothing locates the turn's last message. What
 * follows from that depends on whether the thread has history, and the two outcomes are NOT the same:
 *
 *   FIRST TURN (empty thread) — the boundary is 0 by signal 4, the end ladder finds nothing and falls
 *   back to the array end, so the note IS persisted with the turn: `["«ilk soru»", "[note]"]`. Linear,
 *   one row per turn, and now stamped `chainInserted: 1` so a reader can tell whose row it is.
 *
 *   THREAD WITH HISTORY — the same processor destroys the boundary's evidence too, not just the end's,
 *   so the turn is not written AT ALL. Measured on turn 2 of such a thread: `boundary-lost`,
 *   `incomingCount: 0`, one `console.warn`, thread `["«ilk soru»","[note 1]","bir","iki"]` — an answer
 *   whose question is missing, reported rather than silent. (With a note whose text repeats every turn
 *   the earlier stored copy matches by shape and it comes out `turn-dropped` instead; same outcome,
 *   different reason.) An older version of this paragraph claimed the first-turn behavior for both
 *   cases, which is what the history case looks like from the boundary's side only.
 *
 * The evidence is genuinely destroyed in that shape; splitting the same work across two processors
 * (redact, then append) is fully tracked, and is the fix to recommend to anyone who hits it.
 */
function trackTurnEnd(before: any[], after: any[], span: IncomingSpan, start: number): number {
  if (after.length === before.length && before.every((m, i) => m?.role === after[i]?.role)) {
    return Math.min(span.end, after.length); // E1
  }
  const lastIncoming = before[span.end - 1];
  if (lastIncoming === undefined) return after.length;
  let at = lastIndexByIdentity(after, lastIncoming, start); // E2
  if (at < 0) at = lastIndexByShape(after, JSON.stringify(lastIncoming), start); // E3
  if (at < 0) return after.length;
  // VETO: the span may not shrink below the number of messages the caller contributed.
  return at + 1 - start < span.end - span.start ? after.length : at + 1;
}

/**
 * The turn's span BEFORE the chain runs: it starts where the loaded history ends and runs to the end
 * of the array (prepareMemoryContext concatenated `[...history, ...incoming]`), so its width is
 * exactly how many messages the caller contributed — the number trackTurnEnd vetoes with.
 */
function incomingSpan(rest: PreparedInput, historyCount: number): IncomingSpan {
  return { start: historyCount, end: Array.isArray(rest.messages) ? rest.messages.length : historyCount };
}

/**
 * Carries the whole turn span across one processor: the boundary ladder, then the end ladder, then
 * the WIDTH VETO that guards both ends at once.
 *
 * WHY THE VETO IS NEEDED ON THIS SIDE TOO. trackTurnEnd already refuses evidence that would pull the
 * turn's END back past the caller's own message count — but only the end. Nothing stopped the START
 * from moving FORWARD, and a span narrowed from the left loses caller content just as thoroughly.
 * Measured with the very processor this file already pins as the reorder counter-example
 * (`instruction-before-question`, which moves a trailing per-turn `system` row ahead of the final
 * user message), on a TWO-message turn instead of three:
 *   3-message turn: everything stored ✓ (the pinned test)
 *   2-message turn: "kısa cevapla" in memory? FALSE — `:memctx {incomingCount: 1}`, warnings: 0.
 * Signal 2 located the caller's FIRST message at index 3 (the swap put it last), so the start jumped
 * the caller's other row onto the HISTORY side and it was silently dropped. The end veto could not
 * see it: from a start of 3 the span [3,4) is a full one message wide.
 *
 * THE VETO, stated once for both ends: a LOCATED, NON-EMPTY span may never come out narrower than the
 * number of messages the caller contributed — UNLESS the shortfall is accounted for. An EMPTY span is
 * exempt on purpose — `end === start` is not a narrowed turn, it is the chain having removed the turn
 * outright, which reconcileProcessedIncoming reports as `turn-dropped` rather than papering over.
 *
 * "UNLESS ACCOUNTED FOR" IS THE CORRECTION, and it is the difference between refusing a bad cut and
 * refusing a good one. The count on its own cannot tell a span that LOST caller rows from a turn the
 * chain legitimately made SHORTER, and shortening is what the ordinary processor does. Four
 * realistic ones, all measured coming out `boundary-lost` with `incomingCount: 0` and the question
 * written nowhere while the model had answered it:
 *
 *   a summarizer merging three question rows into one (3→1), on a thread with history AND on a
 *   first turn; a normalizer hoisting a trailing per-turn `system` row into the `system` FIELD (2→1);
 *   a filter dropping a blank row (2→1); and the SHIPPED tokenLimiter under a budget tight enough to
 *   trim inside the turn (`maxInputTokens: 20` → `modelRows=1 QUESTION_STORED=false`).
 *
 * In every one of them `start` and `end` had been located correctly and the veto threw them away.
 * What separates those from the reorder case below is EVIDENCE, not arithmetic: a caller row that
 * SURVIVED the chain and now sits OUTSIDE the located span is proof the split lost content; a caller
 * row that is simply gone (merged, hoisted, filtered, trimmed) proves nothing, and refusing on its
 * account destroys a turn the chain took care to preserve. Identity is the primary witness; a SHAPE
 * counts only when EVERY copy of it lies outside the span, so a row that also appears inside can
 * never trigger the refusal.
 *
 * WHAT REFUSING FALLS BACK TO. When the count is unchanged, the pre-chain indices are still the only
 * positional statement available and `[span.start, after.length)` is exactly the whole-tail behavior
 * that predates the end ladder: it over-persists (the reordered rows ride along, in the chain's order)
 * rather than losing any of them, which is the same trade trackTurnEnd's veto already makes. When the
 * count CHANGED, that fallback is meaningless — a stale index into an array of a different length —
 * so the boundary is REPORTED LOST instead of guessed.
 *
 * AND THE FALLBACK ITSELF IS CHECKED, for the one thing "over-persist rather than lose" must never
 * mean: persisting the THREAD'S OWN HISTORY back into the thread. `[span.start, after.length)` is
 * only the turn's tail if the chain left the history where it was; a normalizer that hoists a
 * per-turn `system` row to the FRONT of the array (ahead of the loaded history, rather than into the
 * `system` field) shifts everything, and the range then opens on a history row. Measured: the caller's
 * hoisted row dropped, a history message re-persisted as part of turn 2, `incomingCount` reporting
 * success. So the fallback is taken only when no loaded-history message SURVIVES INSIDE it, by
 * identity; otherwise the boundary is reported lost, which is this file's standing preference over a
 * quiet wrong-content write.
 */
/**
 * Did a message the CALLER sent survive the chain and land outside the located `[start, end)`? The
 * only shape in which a narrowed span provably loses caller content — see trackIncomingSpan.
 */
function callerRowOutsideSpan(before: any[], after: any[], span: IncomingSpan, start: number, end: number): boolean {
  for (let i = span.start; i < span.end; i++) {
    const row = before[i];
    if (row === undefined) continue;
    const at = after.indexOf(row);
    if (at >= 0) {
      if (at < start || at >= end) return true;
      continue;
    }
    const want = JSON.stringify(row);
    let seen = false;
    for (let k = 0; k < after.length; k++) {
      if (JSON.stringify(after[k]) !== want) continue;
      if (k >= start && k < end) { seen = false; break; } // a copy INSIDE the span: no evidence of loss
      seen = true;
    }
    if (seen) return true;
  }
  return false;
}

function trackIncomingSpan(before: any[], after: any[], span: IncomingSpan): IncomingSpan {
  const start = trackIncomingBoundary(before, after, span);
  if (start < 0) return { start, end: start }; // lost — stays lost for the rest of the chain
  const end = trackTurnEnd(before, after, span, start);
  const width = span.end - span.start; // how many messages the caller contributed — a veto, never a locator
  if (end === start || end - start >= width) return { start, end };
  // NARROWED — accept it unless a surviving caller row is visibly on the wrong side of the split.
  if (!callerRowOutsideSpan(before, after, span, start, end)) return { start, end };
  if (after.length === before.length && after.length - span.start >= width && !historyInside(before, after, span)) {
    return { start: span.start, end: after.length };
  }
  return { start: BOUNDARY_LOST, end: BOUNDARY_LOST };
}

/** Does a loaded-history message survive INSIDE the whole-tail fallback `[span.start, after.length)`? */
function historyInside(before: any[], after: any[], span: IncomingSpan): boolean {
  for (let j = 0; j < span.start; j++) {
    if (before[j] === undefined) continue; // never let a hole match a hole
    if (after.indexOf(before[j]) >= span.start) return true;
  }
  return false;
}

/**
 * The input is already frozen, so the chain does not run again — therefore `rest` must become the
 * FROZEN input rather than staying the caller's raw one.
 *
 * THE BUG THIS CLOSES, and it is the worst one this file has had. Skipping the chain was always
 * correct (running a processor twice is what `:input` exists to prevent); what was missing is that
 * `rest` had just been REBUILT from the caller's arguments — `prepareMemoryContext` concatenated
 * `[...loaded history, ...raw incoming]` moments earlier — so on any same-runId re-entry with an
 * input-processor chain the run proceeded on UNPROCESSED messages. Not a memory-only leak: that array
 * is what the model is called with. Measured with the shipped `piiRedactor` shape, attempt 1 dying at
 * the provider and attempt 2 retrying the same runId:
 *   attempt 2 prompt: [{"content":"SORU [MASKED_EMAIL]"},{"content":"SORU gizli@ornek.com"}]
 * — the masked copy from the thread AND the raw address, sent to the provider, on a run whose journal,
 * whose `:input` and whose caller-visible result were all correctly masked. With the write-ahead not
 * yet landed (the run died in the window between `persistInput` and `writeAheadIncoming`) the raw copy
 * reached thread MEMORY as well: `RAW PII IN MEMORY? true · MODEL SAW RAW? true`. `resumeRun` was
 * never affected — it reads the masked `:input` back out of the journal and passes THAT in, which is
 * precisely what this function now does for the direct-call path.
 *
 * LOCATING THE TURN INSIDE THE FROZEN ARRAY. The evidence ladders cannot help: they carry a boundary
 * across ONE transform, and here the transform (the whole chain, on a possibly different history) ran
 * in another process, another day. The frozen input's own `turn` is the record of exactly that —
 * written IN THE SAME PUT as the input, and defined as "`count` trailing rows of the frozen input are
 * this turn, `appended` of them are the chain's" (the same numbers `:memctx` carries as
 * `incomingCount`/`chainAppended`, which regression.ts's `stripMemoryContext` reads).
 *
 * It used to be read from `:memctx` alone, the SECOND of two separate puts. A process that died between
 * them left an input no re-entry could locate the turn in: BOUNDARY_LOST, and the thread got the
 * answer with no question — 4 of 4 re-entry shapes (memctx-crash-window.test.ts). Writing `:memctx`
 * first was rejected, as before: it could then outlive an `:input` that never landed. `:memctx` is now
 * read only for an input frozen before `turn` existed. When neither says where the turn is, or the one
 * that does says it was unrecoverable, the honest answer is still BOUNDARY_LOST — stamped and warned
 * by reportIncomingLoss — and NOT the caller's raw array.
 *
 * THE FROZEN INPUT BELONGS TO ONE THREAD, and that has to be checked rather than assumed — this
 * function hands the model a whole conversation, so getting it wrong is a cross-conversation leak
 * and not a bookkeeping error. Measured with one runId reused across two threads (same worker, same
 * journal, different `threadId`):
 *   model saw thread A's private history : LEAK      thread B's own question : stored NOWHERE
 *   thread B: [{"role":"assistant","content":"c"}]   — an answer, no question
 * `persistInput` has frozen `threadId` all along and `MemoryContextRecord` carries its own, so the
 * check costs one comparison each. The collision is REFUSED rather than worked around (see
 * applyInputProcessors), because there is no version of it this engine can serve: not adopting was
 * measured too, and it merely trades the leak for the second half of the same failure — the
 * write-ahead marker `mem-user-appended:<runId>` was already claimed by the first thread, so thread B
 * got its answer appended and its question dropped, which is exactly the shape this whole file exists
 * to prevent.
 *
 * A MISSING `threadId` on EITHER side is not a mismatch. A run frozen without memory has no thread to
 * conflict with (its `prompt`/`messages` are the caller's own), and a retry that simply has no memory
 * attached this time is still the same run of the same conversation — both adopt as before.
 */
async function adoptFrozenInput(
  journal: Journal,
  runId: string,
  frozen: FrozenInput,
  threadId: string | undefined,
  rest: PreparedInput,
  span?: IncomingSpan,
): Promise<IncomingSpan | undefined> {
  rest.system = frozen.system as PreparedInput['system'];
  rest.messages = frozen.messages as PreparedInput['messages'];
  rest.prompt = frozen.prompt as PreparedInput['prompt'];
  if (span === undefined) return undefined; // no memory, or this turn is already stored → nothing to locate
  // `run_details.memory_layout` (today's `:memctx`), frozen in the same write as the input (§9g.1 (1)).
  const rec = (await frozenRequestOf(journal, runId))?.memoryLayout as MemoryContextRecord | undefined;
  // Same identity rule one layer down: a record describing another thread cannot locate this turn.
  // `:input`'s own check (see applyInputProcessors) already covers the common case; this covers a
  // `:memctx` that is stale or miskeyed on its own, where believing `incomingCount` would slice
  // HISTORY rows in as the caller's turn.
  if (rec !== undefined && rec.threadId !== threadId) return { start: BOUNDARY_LOST, end: BOUNDARY_LOST };
  if (!Array.isArray(rest.messages)) {
    // No `messages` array in the frozen input. With a `:memctx` present the attempt that froze it had
    // memory and a chain flattened the turn into `prompt`, which reconcileProcessedIncoming reports as
    // `messages-dropped` exactly as that attempt did. WITHOUT one, the frozen attempt simply ran with
    // no memory attached — and then `prompt` IS the turn, whole and POST-chain (masked), because that
    // is the very thing prepareMemoryContext turns into `[{role:'user', content: prompt}]`. Reporting
    // a loss there stored an answer with no question while a usable copy sat in the frozen input.
    return rec === undefined && frozen.turn === undefined && rest.prompt != null ? { start: PROMPT_IS_TURN, end: PROMPT_IS_TURN } : span;
  }
  const len = rest.messages.length;
  // The locator frozen WITH the input wins; `:memctx` is the second, separate write (a crash can fall
  // between the two) and is read only for an input frozen before the locator existed.
  const loc: FrozenTurn | undefined = frozen.turn ?? (rec ? { count: rec.incomingUnrecoverable ? 0 : rec.incomingCount, ...(rec.chainAppended ? { appended: rec.chainAppended } : {}) } : undefined);
  const count = loc?.count ?? 0;
  const appended = loc?.appended ?? 0;
  if (!(count > appended) || count > len) return { start: BOUNDARY_LOST, end: BOUNDARY_LOST };
  return { start: len - count, end: len - appended };
}

/**
 * A runId owns one conversation: refuse a runId re-used for a DIFFERENT thread than the one its
 * frozen `:input` was written for. Called BEFORE `runStarted`/`resolveApprovals` — deliberately, and
 * not merely for tidiness:
 *
 *   - runStarted writes a WRITE-AHEAD 'running' outcome, which recordRunOutcome then treats as the
 *     current verdict; if the mismatch were caught only afterward (as it used to be, inside
 *     applyInputProcessors — AFTER both writes), the throw reaches runDurable's outer catch, which
 *     stamps 'failed' with `Date.now()` — a STRICTLY NEWER timestamp than whatever the runId's PRIOR,
 *     correctly-scoped attempt recorded. Measured: a runId that had already completed successfully
 *     read 'failed' after a later mismatched call, because recordRunOutcome is monotonic-by-time, not
 *     "don't touch a terminal verdict" — the mismatch is the caller's mistake and must leave the run's
 *     own history alone.
 *
 *     Moving the check here does NOT by itself close that, and an earlier draft of this comment
 *     claimed it did, calling outcome.ts's classification a second belt. Measured by reverting ONE
 *     line at a time: with `RunThreadMismatchError` removed from outcome.ts's NOT_A_RUN_FAILURE and
 *     this ordering left intact, the completed run reads 'failed' again. The throw still reaches the
 *     outer catch — being early only means nothing was written BEFORE it, not that nothing is written
 *     after. So the classification is the load-bearing half for the verdict; this ordering is what
 *     keeps `approvals` (below) out of the journal. Two fixes for two defects, not one with a spare.
 *   - resolveApprovals claims every `approvals[toolCallId]` into the journal — checking the mismatch
 *     first means a rejected call's approvals parameter is never written at all, instead of being
 *     journaled as a decision for a call that was refused before any tool of this attempt ran.
 *
 * `frozen` is the SAME `:input` read the caller needs for persistInput/applyInputProcessors right
 * after — one journal read, shared.
 */
function assertThreadOwnership(frozen: FrozenInput | undefined, runId: string, threadId: string | undefined): void {
  if (frozen?.threadId !== undefined && threadId !== undefined && frozen.threadId !== threadId) {
    throw new RunThreadMismatchError(
      `@gnldev/durable: runId "${runId}" was started for thread "${frozen.threadId}" and is now being run ` +
        `for thread "${threadId}". A runId owns one conversation: its recorded input, its model steps and ` +
        `its memory-append markers all belong to the first thread, so this run can neither adopt that input ` +
        `(it would send the other thread's history to the model) nor write this turn (the append was already ` +
        `claimed). Give each turn its own runId.`,
      { runId, startedForThread: frozen.threadId, requestedThread: threadId },
    );
  }
}

/**
 * 8.7 Input processors: BEFORE persistInput, only if the input hasn't been journaled yet.
 * → the transformed input gets journaled; on resume this block is skipped → the processor does NOT run again.
 *
 * `span` (memory path only) is where this turn's new messages sit inside `rest.messages` — `start` is
 * the end of the loaded thread history, `end` is one past the turn's last message; the tracked value
 * is returned so the caller can recover the masked/transformed incoming block. `undefined` = nothing
 * to track (no memory, or the turn's incoming was already stored) → zero extra work and byte-for-byte
 * the old behavior.
 *
 * `frozen` is read ONCE by the caller and passed down, because persistInput needs the same answer and
 * because the ADOPTION is not conditional on there being a chain (see below) — one journal read on a
 * path that previously did two. The runId/thread OWNERSHIP check itself no longer lives here — see
 * `assertThreadOwnership`, called by the caller before this function (before runStarted/resolveApprovals
 * too) — so by the time `frozen` reaches this function a mismatch is already impossible.
 *
 * ADOPTION IS INDEPENDENT OF THE CHAIN. `:input` exists → the run has an input, and it is the one to
 * use, whether or not THIS process happens to be configured with processors. Measured with attempt 1
 * on a worker that had `piiRedactor` and attempt 2 on one that did not, same runId:
 *   model saw: [user "soru [MASKED_EMAIL]", user "soru gizli@ornek.com"]  ← RAW PII to the provider
 * — the masked copy loaded from the thread AND the caller's raw arguments, because the adoption lived
 * behind the `procCtx` gate. A worker's local processor configuration is not what decides what a
 * frozen run is allowed to send.
 */
/**
 * The RESUME half of the input chain: re-enter every `processInput` with its RETURN VALUE DISCARDED,
 * so a policy gate still fires on the turn that does the work while a transform cannot double-apply.
 *
 * The gap this closes: `processInput` runs before `persistInput`, its output is frozen into `:input`,
 * and a resume adopted that frozen copy without calling the chain at all. Correct for a redactor,
 * silently wrong for a tripwire — and a suspended run's REAL turn is the resume: the human approves,
 * the tool runs, the money moves. Measured with a moderation processor and a user blocked between the
 * two turns: no throw, and the payment went through. That is a governance hook failing open, the same
 * failure `composeOnStepFinish` exists to prevent one layer down.
 *
 * Each gate is handed the SAME effective input rather than the previous gate's output. Chaining would
 * be re-running the transform — precisely what is being avoided — and the frozen text already IS the
 * whole chain's output from attempt 1, so it is what every gate should be judging.
 *
 * The ctx is the REAL one, not the silenced proxy `makeEchoView` uses, and that is the point: a
 * moderation processor routing its decision through `ctx.step` replays attempt 1's verdict from the
 * journal instead of paying for a second model call, and `recordProcessorReport` is first-wins so the
 * report is not written twice. Closing the gate does not cost a judge call per resume.
 *
 * NOT on a run that already ENDED. The gate exists to protect the turn that does fresh work; a
 * re-entry of a 'completed' (or 'canceled') run replays from the journal — no model call, no side
 * effect — so a throw there protects nothing and does real damage: it reaches runDurable's outer
 * catch, and recordRunOutcome is monotonic-by-time, so the victim's 'completed' verdict is
 * overwritten by 'failed' with a strictly newer stamp. Measured: an at-least-once redelivery of a
 * finished run, plus a blocklist change in between, flipped the run's ledger entry to
 * failed:"blocked" while its output sat right there in the timeline — the same corruption class
 * assertThreadOwnership was moved before runStarted to prevent. The caller decides (`gateResume`)
 * because the verdict must be read BEFORE runStarted stamps 'running' over it; by the time this
 * function runs, the prior outcome is already gone.
 */
async function runResumeGates(
  processors: Processor[],
  procCtx: ProcessorCtx | undefined,
  rest: PreparedInput,
): Promise<void> {
  if (procCtx === undefined) return; // no processors configured on this worker
  const gates = processors.filter((p) => typeof p.processInput === 'function' && p.resumeGate !== false);
  if (gates.length === 0) return;
  const gateCtx: ProcessorCtx = { ...procCtx, resume: true };
  // A SHALLOW COPY of `messages`, not the live array. Dropping the return value stops a gate from
  // REPLACING the input; it does not stop one from EDITING it, and `rest.messages` is the very array
  // that goes to the model. A third-party processor written as `input.messages.push(...)` — a
  // perfectly ordinary shape for an attempt-1 transform — therefore appended to the FROZEN thread
  // once per resume, and the text went to the provider: the back door of "the transform is not
  // applied a second time".
  // The copy is deliberately SHALLOW: mutating an element in place is still the processor's own
  // responsibility. A deep copy would mean cloning the entire thread on every resume — a real cost
  // on a long conversation, paid to defend against a narrower mistake than the one measured here.
  const pin: ProcessorInput = {
    system: systemText(rest.system) || undefined,
    messages: Array.isArray(rest.messages) ? [...rest.messages] : rest.messages,
    prompt: rest.prompt,
  };
  // Return value dropped on purpose — `rest` is NOT touched here. A throw (ProcessorTripwire, or any
  // other) propagates to runDurable's outer catch and stamps the run 'failed', which is exactly what
  // the same throw does on attempt 1.
  for (const p of gates) await ofTheRun(() => p.processInput!(pin, gateCtx));
}

/** What an input processor throws is the run's own failure, as what an output processor throws is: not the caller's bad request. */
async function ofTheRun<T>(work: () => T | Promise<T>): Promise<T> {
  try { return await work(); } catch (err) { throw runFailedWith(err); }
}

async function applyInputProcessors(
  processors: Processor[],
  procCtx: ProcessorCtx | undefined,
  journal: Journal,
  runId: string,
  frozen: FrozenInput | undefined,
  threadId: string | undefined,
  rest: PreparedInput,
  span?: IncomingSpan,
  /** False when the run's prior outcome is already an ending — see runResumeGates' "NOT on a run that already ENDED". */
  gateResume = true,
): Promise<IncomingSpan | undefined> {
  if (frozen !== undefined) {
    const adopted = await adoptFrozenInput(journal, runId, frozen, threadId, rest, span);
    // AFTER adoption, deliberately: the gate must judge what the model will ACTUALLY be sent this
    // turn, which on a resume is the frozen input — not the caller's raw body, which was just
    // discarded. A gate reading the body would be vetting a text nobody sends.
    if (gateResume) await runResumeGates(processors, procCtx, rest);
    return adopted;
  }
  if (procCtx === undefined) return span; // nothing frozen to adopt and no chain to run
  let pin: ProcessorInput = { system: systemText(rest.system) || undefined, messages: rest.messages, prompt: rest.prompt };
  let tracked = span;
  for (const p of processors) {
    if (!p.processInput) continue;
    const before = pin.messages;
    const given = pin;
    pin = await ofTheRun(() => p.processInput!(given, procCtx));
    if (tracked !== undefined && Array.isArray(before) && Array.isArray(pin.messages)) {
      tracked = trackIncomingSpan(before, pin.messages, tracked);
    }
  }
  rest.system = pin.system;
  rest.messages = pin.messages;
  rest.prompt = pin.prompt;
  return tracked;
}

/**
 * Re-read this turn's new messages out of the context the model will ACTUALLY see, after the input
 * processors ran — the memory half of the redaction fix (see trackIncomingBoundary for the leak).
 *
 * Also re-runs the write-ahead tail-dedupe on the POST-processor shapes, and that half is not
 * optional: once memory stores the MASKED question, `historyEndsWithIncoming`'s comparison of loaded
 * history against a RAW incoming can never match again, so the playground's fresh-runId retry of the
 * same text would store the question twice. Deduping on the shapes that are actually persisted keeps
 * that guarantee intact (pinned in processor-memory-redaction.test.ts).
 *
 * Only called when input processors exist AND the incoming was not already stored: with no processors
 * the slice is the very array prepareMemoryContext concatenated, so skipping it keeps that path
 * untouched rather than merely equivalent.
 *
 * `loadedHistory` is what MEMORY returned this turn — the second half of the dedupe's evidence, and
 * the reason the dedupe cannot be run against the post-chain array alone (see the branch below).
 */
function reconcileProcessedIncoming(
  rest: PreparedInput,
  span: IncomingSpan,
  incoming: any[],
  loadedHistory: any[],
): { incoming: any[]; trailing: number; alreadyStored: boolean; lost?: IncomingLossReason; dedupedByShape?: true; chainAppended?: number; chainInserted?: number } {
  if (incoming.length === 0) return { incoming, trailing: 0, alreadyStored: false }; // nothing was contributed this turn
  const msgs = rest.messages;
  // The chain took `messages` out of the array shape: it flattened this turn into `prompt`, or it
  // returned a PARTIAL ProcessorInput (all three fields are optional, so this is a legal processor).
  // There is then no post-chain copy of the turn at all — and returning the PRE-chain `incoming` here
  // is precisely the leak this function exists to close. Measured before this branch existed: raw PII
  // in thread memory while the journal, the prompt and the caller's result were all masked.
  if (!Array.isArray(msgs)) {
    // …unless the frozen input's `prompt` IS the turn (adoptFrozenInput's PROMPT_IS_TURN): a run
    // frozen without memory, re-entered with memory attached. `prompt` is post-chain (masked) and is
    // a whole turn by construction — the same `[{role:'user', content: prompt}]` prepareMemoryContext
    // builds — so it is stored rather than reported lost.
    if (span.start === PROMPT_IS_TURN) {
      return { incoming: [{ role: 'user', content: rest.prompt }], trailing: 1, alreadyStored: false };
    }
    return { incoming: [], trailing: 0, alreadyStored: false, lost: 'messages-dropped' };
  }
  // Nothing recognizable survived the chain (see trackIncomingBoundary): same rule, for the same
  // reason. ANY negative start, not just BOUNDARY_LOST: PROMPT_IS_TURN is handled above and cannot
  // reach here with an array, and a sentinel that slipped through would otherwise be clamped to 0 and
  // persist the whole loaded history as the turn — the worst answer available.
  if (span.start < 0) return { incoming: [], trailing: 0, alreadyStored: false, lost: 'boundary-lost' };
  const at = Math.min(Math.max(span.start, 0), msgs.length);
  // `end` bounds the turn on the right: rows BEHIND it were located as chain product (see
  // trackTurnEnd) and are shown to the model but never persisted as the user's turn. Absent
  // evidence it is `msgs.length`, i.e. exactly the old "the turn runs to the end" behavior.
  const endAt = Math.min(Math.max(span.end, at), msgs.length);
  const history = msgs.slice(0, at);
  const next = msgs.slice(at, endAt);
  // `trailing` is measured against the FROZEN INPUT (everything after the history boundary,
  // chain-appended rows included) because that is what `:memctx.incomingCount` promises and what
  // regression.ts's `stripMemoryContext` slices off the frozen input — see MemoryContextRecord.
  const trailing = msgs.length - at;
  const chainAppended = msgs.length - endAt;
  // Rows INSIDE the persisted turn that the caller did not send — a just-in-time hint dropped between
  // two of its messages, or the appended note of a chain whose own rewrite destroyed the evidence
  // trackTurnEnd needs (the residual documented there). Both were already being written into the
  // thread; what was missing is that `:memctx` said nothing about it, so an operator reading a
  // months-old thread could not tell the caller's rows from the chain's. A COUNT, like `chainAppended`
  // and for the same reason: it audits, it never locates.
  const chainInserted = next.length - incoming.length;
  const marks = { ...(chainAppended ? { chainAppended } : {}), ...(chainInserted > 0 ? { chainInserted } : {}) };
  // The chain dropped this turn outright (a trim that could not protect it): there is nothing new to
  // persist. Writing the pre-chain copy instead is exactly the leak.
  if (next.length === 0) return { incoming: next, trailing, alreadyStored: false, lost: 'turn-dropped' };
  // THE DEDUPE NEEDS TWO WITNESSES, not one. `history` here is only "whatever sits before the span in
  // the POST-chain array", which a processor is free to have written itself — so on its own it cannot
  // establish that memory ALREADY HOLDS this turn, which is the entire premise of dropping it.
  // Measured with a chain that rebuilds every object and RESTATES the turn's last message at the end
  // (the "repeat the request last" prompt pattern, in its shape-only form): the boundary landed on the
  // restated copy, the row in front of it was the chain's own first copy, `historyEndsWithIncoming`
  // matched THAT, and the turn was dropped as a retry — thread: ["ilk soru","ilk soru","bir","iki"],
  // i.e. turn 2 answered and its question nowhere, stamped `incomingDedupedByShape: true` which reads
  // as "duplicate", not as "lost". Requiring the LOADED history to end with it as well is the missing
  // witness: it is the only array here that memory actually returned. A false negative costs a
  // duplicate row (historyEndsWithIncoming's own documented safe side); a false positive costs the
  // question.
  if (historyEndsWithIncoming(history, next) && historyEndsWithIncoming(loadedHistory, next)) {
    // RESIDUAL, recorded rather than hidden (`incomingDedupedByShape`): the comparison necessarily
    // runs on the MASKED shapes, so two genuinely different raw questions that redact to the same
    // string are indistinguishable here and the second one is dropped as a retry. Nothing in reach
    // can tell them apart — memory holds only the masked copy, and the earlier attempt's raw text was
    // deliberately never persisted; the model likewise sees one identical string either way, so what
    // is lost is the turn COUNT, not content. Deduping the other way (raw shapes) cannot work at all
    // once memory stores masked text, and NOT deduping brings back the duplicated question the
    // playground's fresh-runId retry produces.
    // Chain-appended rows ride along on the drop: they are regenerated by the same chain next turn
    // (the argument the boundary's insertion case already rests on), so keeping them would show the
    // note twice — the compounding this whole path exists to stop.
    rest.messages = history; // stored copy IS this turn → drop the re-concat (same rule as prepareMemoryContext)
    // `trailing` is re-measured HERE, against the array that was just truncated, and not reused from
    // above: `:memctx.incomingCount` is a promise about the FROZEN INPUT, and the frozen input on this
    // branch is `history` — the chain-appended rows went out with the re-concat. Measured with
    // redact + a policy-note appender on a deduped retry: the stale count was 2 against a 3-row frozen
    // input, so regression.ts's `stripMemoryContext` sliced [assistant "bir", the question] and
    // replayed a message from an EARLIER TURN as part of this one — the exact thing it exists to
    // refuse. On this branch the stored copy IS the tail of `history` (that is what was just proven
    // twice over), so the turn is its last `next.length` rows and nothing else.
    return { incoming: next, trailing: next.length, alreadyStored: true, dedupedByShape: true, ...(chainInserted > 0 ? { chainInserted } : {}) };
  }
  return { incoming: next, trailing, alreadyStored: false, ...marks };
}

/**
 * The three ways an input-processor chain can leave a turn with NO post-chain copy to persist. All
 * three used to be SILENT, and two of them (`messages-dropped`, `boundary-lost`) used to persist the
 * RAW pre-chain messages instead — the leak. They now persist nothing, which is the only safe answer,
 * and say so: a durability engine storing an answer whose question is missing has to be visible.
 *
 * Reported twice on purpose. `console.warn` is what a developer wiring up a new processor sees
 * immediately; the `:memctx` stamp is what an operator reading a months-old thread sees, and it is
 * also what tells regression.ts's `stripMemoryContext` that this run's frozen input has no isolatable
 * turn (`incomingCount: 0` → it refuses instead of replaying a slice of someone else's history).
 */
function reportIncomingLoss(
  runId: string,
  threadId: string,
  memCtx: MemoryContextRecord | undefined,
  lost: IncomingLossReason,
): void {
  if (memCtx) {
    memCtx.incomingUnrecoverable = lost;
    memCtx.incomingCount = 0;
  }
  console.warn(
    `@gnldev/durable: the input processors left no recoverable copy of this turn (${lost}) — run "${runId}" ` +
      `will store its answer in thread "${threadId}" with NO question. The pre-processor messages are ` +
      `deliberately not used as a fallback (they are unmasked). Keep the new turn in \`messages\` as an array ` +
      `to fix this.`,
  );
}

/** 8.7 Tool processors (toolFilter/toolSearch): restrict the tool set the model sees.
 *  `input` is added to the ctx (toolSearch uses the last user message as a signal); async
 *  processors are supported — a non-deterministic selection is journaled via ctx.step (resume gets the same subset). */
async function applyToolProcessors(
  processors: Processor[],
  procCtx: ProcessorCtx,
  tools: Record<string, any>,
  input?: PreparedInput,
): Promise<Record<string, any>> {
  // Same reasoning as applyInputProcessors: a tool processor reading `input.system` as a signal
  // wants text, not a union it has to unwrap.
  const ctx: ProcessorCtx = { ...procCtx, input: input && { ...input, system: systemText(input.system) || undefined } };
  let out = tools;
  for (const p of processors) {
    if (p.processTools) out = await p.processTools(out, ctx);
  }
  return out;
}

// THE APPEND MARKERS of a developer's own memory (design §4.1 `runs.user_append_state` / `produced_append_state`;
// 0.18 kept them in the journal, `mem-user-appended:<run>` / `mem-appended:<run>`): a half's two-phase guard on the
// run's row. `claimAppend` answers `claimed` to one attempt (a fresh claim, or the take-over of a `pending` claim older
// than 60 s by one taker), `busy` to a fresh claim of another, `done` once appended; a fenced attempt (`stale`,
// `ended`, `no-run`) appends nothing. The marker is promoted to `done` AFTER the append succeeds, so a transient error
// leaves it `pending` and a later retry takes it over (review finding A). The residual, stated: a memory with neither
// `appendOnce` nor a store-kept side whose process dies between its append and `finishAppend` appends the half again
// on the take-over, because the marker and the rows are two writes to two stores. A store-kept memory (`STORE_KEPT`)
// and `appendOnce` close that window: the batch's identity commits with its rows.

/** The run's half a batch key names (`userHalfKey` / `producedHalfKey`). */
type MemHalf = 'user' | 'produced';
const halfKey = (runId: string, half: MemHalf): string => (half === 'user' ? userHalfKey(runId) : producedHalfKey(runId));

async function claimMemoryAppend(journal: Journal, runId: string, attemptEpoch: number, half: MemHalf): Promise<boolean> {
  const s = await scopeOf(journal, 'claimMemoryAppend');
  return (await s.store.messages.claimAppend({ ...s.at, runId, attemptEpoch, half })) === 'claimed';
}

async function markMemoryAppendDone(journal: Journal, runId: string, half: MemHalf): Promise<void> {
  const s = await scopeOf(journal, 'markMemoryAppendDone');
  await s.store.messages.finishAppend({ ...s.at, runId, half });
}

async function memoryHalfDone(journal: Journal, runId: string, half: MemHalf): Promise<boolean> {
  const s = await scopeOf(journal, 'readAppendState');
  return (await s.store.messages.readAppendState({ ...s.at, runId, half })) === 'done';
}

/**
 * The memory's store-kept side when it writes THIS run's store scope (the same opened store, the same organization):
 * then the run appends its turn itself, in the store's own transactions. A store-kept memory over another store is a
 * developer's memory like any other (its `append`, under the markers).
 */
async function storeKeptFor(memory: Memory, journal: Journal): Promise<StoreKept | undefined> {
  const kept = storeKeptOf(memory);
  if (!kept || !(await sameStoreScope(kept.journal, journal, 'runDurable'))) return undefined;
  await memoryScopeOf(journal, 'runDurable'); // the conversation tables, created on their first use
  return kept;
}

/**
 * WRITE-AHEAD user-message append: persist this turn's `incoming` message(s) to memory BEFORE the
 * first model call, so a run that dies before its first token keeps the user's own message in the thread; the
 * completion then persists only the PRODUCED messages.
 *
 * Idempotency is two-layered: `alreadyStored` (prepareMemoryContext's tail-dedupe) covers retries across DIFFERENT
 * runIds re-sending the identical text; the user half's batch (a store-kept memory: `message_batches`, first wins,
 * one transaction with the rows) or its marker (a developer's own memory) covers SAME-runId retries.
 *
 * A store-kept memory's write-ahead (§3b P1) is fenced: another attempt, a final ending or a deleted run writes
 * nothing; a thread that is not `live` (being purged, or gone) refuses the attempt before the model runs.
 *
 * DELIBERATELY NOT try/caught: this runs pre-model, so failing the run here is cheap (no tokens
 * spent) and honest — completing a turn whose user message could not be persisted would produce a
 * transcript with an answer but no question.
 */
async function writeAheadIncoming(
  journal: Journal,
  memory: Memory,
  threadId: string,
  runId: string,
  attemptEpoch: number,
  incoming: any[],
  alreadyStored: boolean,
  limits: RunLimits | undefined,
): Promise<void> {
  if (alreadyStored || incoming.length === 0) return;
  // A store-kept memory's write-ahead is THE FREEZE's transaction (`persistInput` → `writeAheadOnStore`).
  if (await storeKeptFor(memory, journal)) return;
  // A memory kept elsewhere opens the thread under the owner this store records for it (the run's admission wrote it),
  // before its first message: its own append would open it ownerless, and that person's erasure would not find it.
  if (memory.createThread) {
    const s = await scopeOf(journal, 'writeAhead');
    const owner = (await s.store.memory.threadOwnership({ ...s.at, threadId })).owner;
    if (owner !== undefined) await memory.createThread({ id: threadId, resourceId: owner });
  }
  const wrote = await appendBatchOnce(memory, journal, runId, attemptEpoch, threadId, 'user', incoming);
  // PHASE 3: provenance stamp for the incoming half — the completion append stamps only `produced`.
  if (wrote) await recordAppendedTaintProvenance(journal, runId, threadId, limits, incoming);
}

/**
 * The content-window taint stamp of appended messages (opt-in `taintLifetime: 'content-window'`, a run that untrusted
 * content entered DIRECTLY): their hashes, merged into the thread's `taint_prov` under the thread's lock by the
 * transaction that appends them (§3b P1 step 5, P2). Undefined when nothing is stamped.
 */
async function appendedTaintHashes(journal: Journal, runId: string, limits: RunLimits | undefined, messages: readonly any[]): Promise<string[] | undefined> {
  if (messages.length === 0 || limits?.taintScope !== 'thread' || limits.taintLifetime !== 'content-window') return undefined;
  if (!(await readDirectRunTaint(journal, runId))) return undefined;
  return messages.map(taintContentHash);
}

/**
 * `:cut` (§3b P1): the first user text of the rows given, runs of white space made one space, cut to 80 characters.
 * Called on the input chain's view only (`prepareMemoryContext`): a title is never cut from the raw message.
 */
function cutTitle(incoming: readonly any[]): string | undefined {
  for (const m of incoming) {
    if (m?.role !== 'user') continue;
    const text = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.filter((p: any) => typeof p?.text === 'string').map((p: any) => p.text).join(' ') : '';
    const cut = text.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (cut) return cut;
  }
  return undefined;
}

/**
 * §3b P1 for a store-kept memory, ONE transaction (holder state): the user half (its batch first wins), the thread's
 * `next_seq`, its title when it has none (`:cut`) and the taint provenance of the appended text, then THE FREEZE of the
 * run's input (first wins; absent when an earlier attempt froze it). A crash leaves both or neither. An attempt fenced
 * out (another attempt, a final ending) writes nothing; a thread being deleted or gone refuses the attempt before the
 * model runs.
 */
async function writeAheadOnStore(
  journal: Journal, kept: StoreKept, runId: string, attemptEpoch: number, threadId: string, incoming: any[], limits: RunLimits | undefined, freeze: FreezeValues | undefined,
  title: string | undefined,
): Promise<void> {
  const messages = await kept.rows(incoming);
  const taintHashes = await appendedTaintHashes(journal, runId, limits, incoming);
  const s = await scopeOf(journal, 'writeAhead');
  const a = await s.store.messages.writeAhead({
    ...s.at, runId, attemptEpoch, threadId, user: { batchKey: userHalfKey(runId), messages },
    ...(title !== undefined ? { title } : {}), ...(taintHashes ? { taintHashes } : {}), ...(freeze ? { freeze } : {}),
  });
  if (a.outcome === 'thread-not-live') throw new ThreadNotLiveError(threadId, 'gone');
  if (a.outcome === 'no-run') throw new Error(`@gnldev/durable: run '${runId}' has no admitted row to freeze its input into`);
}

/**
 * F4 — durability review: a SAME-runId re-entry (resume after suspension, retry) whose
 * write-ahead already landed, but where OTHER turns were appended to the thread in between — the
 * tail-dedupe no longer matches (this run's incoming isn't the thread tail anymore), so the prompt
 * would carry the question twice: once inside the loaded history, once re-concatenated at the end.
 * Memory itself was never at risk (the user half's batch or marker blocks the re-append); this is purely
 * a prompt-fidelity fix. Keyed off the half being stored ("already appended", MB11: the user half's batch for a
 * store-kept memory, its marker `done` otherwise) plus an explicit containment check — if
 * compaction/windowing dropped the stored copy out of the loaded context, the re-concatenated one is
 * KEPT (prompt correctness beats deduplication when the two conflict). Returns the updated
 * `alreadyStored`.
 */
async function dropIncomingIfAppendedEarlier(
  journal: Journal,
  memory: Memory,
  threadId: string,
  runId: string,
  rest: PreparedInput,
  incoming: any[],
  alreadyStored: boolean,
): Promise<boolean> {
  if (alreadyStored || incoming.length === 0 || !rest.messages) return alreadyStored;
  const kept = await storeKeptFor(memory, journal);
  if (kept) {
    const s = await scopeOf(journal, 'readTurnBatch');
    if (!(await s.store.messages.readTurnBatch({ ...s.at, threadId, batchKey: userHalfKey(runId) }))) return alreadyStored;
  } else if (!(await memoryHalfDone(journal, runId, 'user'))) return alreadyStored;
  const history = rest.messages.slice(0, rest.messages.length - incoming.length);
  const needle = incoming.map((m) => JSON.stringify(m));
  outer: for (let i = 0; i + needle.length <= history.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (JSON.stringify(history[i + j]) !== needle[j]) continue outer;
    }
    rest.messages = history; // stored copy is visible in the loaded context → drop the re-concat
    return true;
  }
  return alreadyStored;
}

/**
 * The completion's message half of a store-kept memory (§3b P2), handed to "complete" (`endings.completeRun`'s
 * `thread`): the user half when the write-ahead did not store it, then the produced half, each its batch first wins,
 * in the completion's own transaction. A completion racing the thread's purge is refused whole (`thread-not-live`), as
 * a fenced attempt's. Undefined for any other memory: its append runs before (`appendCompletion`).
 *
 * `overFailed`: this attempt entered a run recorded `failed`. "complete" writes the produced half with the outcome, so one
 * that is there already is what an older version's stream saved of the turn that failed. It stays as it was written, and
 * what the answer has beyond it goes after it, a batch of its own. (A developer's own memory has no such record: its half
 * is marked done, the whole answer's and a part's alike, so nothing is added there.)
 */
async function completionThread(
  memory: Memory, journal: Journal, runId: string, threadId: string, incoming: any[], incomingStored: boolean, produced: any[], limits: RunLimits | undefined, overFailed: boolean,
): Promise<{ threadId: string; user?: TurnHalf; produced: TurnHalf; taintHashes?: string[] } | undefined> {
  const kept = await storeKeptFor(memory, journal);
  if (!kept) return undefined;
  const needIncoming = !incomingStored && incoming.length > 0;
  const taintHashes = await appendedTaintHashes(journal, runId, limits, [...(needIncoming ? incoming : []), ...produced]);
  return {
    threadId, ...(taintHashes ? { taintHashes } : {}),
    ...(needIncoming ? { user: { batchKey: userHalfKey(runId), messages: await kept.rows(incoming) } } : {}),
    produced: await producedHalf(kept, journal, runId, threadId, produced, overFailed),
  };
}

/** The produced half "complete" appends; over a failed turn's saved part, the rest of the answer (see `completionThread`). */
async function producedHalf(kept: StoreKept, journal: Journal, runId: string, threadId: string, produced: any[], overFailed: boolean): Promise<TurnHalf> {
  const messages = await kept.rows(produced);
  const whole = { batchKey: producedHalfKey(runId), messages };
  if (!overFailed) return whole;
  const s = await scopeOf(journal, 'readTurnBatch');
  const saved = await s.store.messages.readTurnBatch({ ...s.at, threadId, batchKey: whole.batchKey });
  if (!saved || saved.seqTo < saved.seqFrom) return whole;
  const rows = (await s.store.messages.readMessages({ ...s.at, threadId, fromSeq: saved.seqFrom })).filter((m) => m.seq <= saved.seqTo);
  const said = (m: { role: string; content: unknown } | undefined) => m && stableStringify([m.role, m.content]);
  let same = 0;
  while (same < rows.length && same < messages.length && said(rows[same]) === said(messages[same])) same++;
  return same === messages.length ? whole : { batchKey: producedRestKey(runId), messages: messages.slice(same) };
}

/**
 * The completion append of a developer's own memory (a store-kept memory's goes into "complete", `completionThread`),
 * which has to be two different shapes for two different mechanisms.
 *
 * With per-batch identity (`appendOnce`) the question and the answer are independent batches: each carries its own
 * key, each returns false if it already landed, and the per-thread lock keeps them in order.
 *
 * Without it, ONE claim on the answer's marker gates a single merged write: the merge is what made that path safe.
 */
async function appendCompletion(
  memory: Memory,
  journal: Journal,
  runId: string,
  attemptEpoch: number,
  threadId: string,
  incoming: any[],
  incomingStored: boolean,
  produced: any[],
  limits: RunLimits | undefined,
): Promise<void> {
  const needIncoming = !incomingStored && incoming.length > 0;
  if (memory.appendOnce) {
    if (needIncoming) {
      const w = await appendBatchOnce(memory, journal, runId, attemptEpoch, threadId, 'user', incoming);
      if (w) await recordAppendedTaintProvenance(journal, runId, threadId, limits, incoming);
    }
    const wrote = await appendBatchOnce(memory, journal, runId, attemptEpoch, threadId, 'produced', produced);
    if (wrote) await recordAppendedTaintProvenance(journal, runId, threadId, limits, produced);
    return;
  }
  if (!(await claimMemoryAppend(journal, runId, attemptEpoch, 'produced'))) return;
  // F5: a write-ahead skipped over ANOTHER worker's pending claim, since gone stale — take it over so
  // the question rides along with the answer instead of being lost. A still-FRESH claim keeps the
  // safe-side skip; that sub-TTL window is the documented residual of this path.
  const userClaimed = needIncoming ? await claimMemoryAppend(journal, runId, attemptEpoch, 'user') : false;
  const appended = userClaimed ? [...incoming, ...produced] : produced;
  // Named by the produced half's key, so a run deleted meanwhile can take it back (`Memory.retract`, `settleErasedRun`).
  await memory.append(threadId, appended, producedHalfKey(runId));
  await recordAppendedTaintProvenance(journal, runId, threadId, limits, appended);
  if (userClaimed) await markMemoryAppendDone(journal, runId, 'user');
  await markMemoryAppendDone(journal, runId, 'produced');
}

async function appendBatchOnce(
  memory: Memory,
  journal: Journal,
  runId: string,
  attemptEpoch: number,
  threadId: string,
  half: MemHalf,
  messages: any[],
): Promise<boolean> {
  if (messages.length === 0) return false;
  if (memory.appendOnce) {
    // Marked done by 0.18's journal marker (the upgrade carries it onto the run's row) → it is already in the thread.
    if (await memoryHalfDone(journal, runId, half)) return false;
    return memory.appendOnce(threadId, messages, halfKey(runId, half));
  }
  if (!(await claimMemoryAppend(journal, runId, attemptEpoch, half))) return false;
  await memory.append(threadId, messages, halfKey(runId, half));
  await markMemoryAppendDone(journal, runId, half);
  return true;
}

/**
 * TAINT PHASE 3 (opt-in `taintLifetime: 'content-window'`): after a successful memory append, stamp
 * the appended messages' content hashes into the thread's provenance record IF untrusted content
 * DIRECTLY entered this run (source 'tool'/'processor' — `readDirectRunTaint`; runs that only
 * INHERITED taint are deliberately NOT stamped, see taint.ts directTaintKey). ALL of the run's
 * appended messages are stamped, not just the untrusted tool result — conservative over-stamping (the
 * model's same-turn output may quote the poison), safe direction. The SINGLE shared hook for the
 * runDurable and streamDurable append sites — parity must not be broken. Runs inside the append
 * marker's `pending` window → written once per run; a crash between append and this write leaves NO
 * provenance, which the expiry check treats as "cannot prove absence" (keeps taint — fail-safe), and
 * the marker-takeover retry re-appends AND re-stamps. Never throws (recordTaintProvenance discipline).
 */
async function recordAppendedTaintProvenance(
  journal: Journal,
  runId: string,
  threadId: string,
  limits: RunLimits | undefined,
  appended: any[],
): Promise<void> {
  if (limits?.taintScope !== 'thread' || limits.taintLifetime !== 'content-window') return;
  if (!(await readDirectRunTaint(journal, runId))) return;
  await recordTaintProvenance(journal, threadId, appended);
}

/**
 * Shadow the AI SDK result's getter-only fields (text/response) with an own data property.
 * If the own field turns out to be non-configurable (an AI SDK version change), defineProperties
 * throws → fall back to a prototype-chained copy: returns a shadow copy without touching the original object.
 */
function shadowProps<T extends object>(obj: T, props: Record<string, unknown>): T {
  const descriptors: PropertyDescriptorMap = {};
  for (const [k, v] of Object.entries(props)) {
    descriptors[k] = { value: v, enumerable: true, configurable: true, writable: true };
  }
  try {
    return Object.defineProperties(obj, descriptors);
  } catch {
    return Object.create(obj, descriptors) as T;
  }
}

// D4-retry bounded TURN-level retry-with-feedback ladder for
// runDurableInner ONLY (see StreamDurableArgs.processors doc / streamDurable body for the honest stream
// bound — a stream that already flushed to the client cannot be retried, that's a different contract).
// A processor's processOutputStep/processOutput may throw ProcessorRetry to mean "this turn's output is
// unacceptable — give the model my feedback and try the WHOLE turn again." We do NOT retry a single
// step inside generateText's own tool loop (we don't own that loop): we catch the throw/rejection,
// append the feedback as a NEW user message to the SAME options.messages the turn started with (the
// rejected attempt's own output is deliberately NOT re-shown — a processor just deemed it unacceptable,
// re-injecting it back into context would undercut the point), and call generateText(options) again.
// `options.model`/`options.tools`/`options.onStepFinish` are built ONCE by the caller and REUSED across
// attempts on purpose: withDurableModel's step counter lives in that one closure, so the retry's model
// steps continue from where the prior attempt left off onto FRESH journal keys — no collision (see
// durable-model.ts). A run with no ProcessorRetry-throwing processor never takes the catch branch below
// → byte-identical to pre-D4-retry behavior, zero new journal keys.
const RETRY_LADDER_GLOBAL_CAP = 3;


function appendRetryFeedback(options: any, feedback: string): void {
  const prior: any[] = Array.isArray(options.messages)
    ? options.messages
    : typeof options.prompt === 'string'
      ? [{ role: 'user', content: options.prompt }]
      : Array.isArray(options.prompt) ? options.prompt : [];
  options.messages = [...prior, { role: 'user', content: [{ type: 'text', text: feedback }] }];
  delete options.prompt;
}

async function runGenerateWithRetryLadder(
  options: any,
  processors: Processor[] | undefined,
  procCtx: ProcessorCtx | undefined,
  journal: Journal,
  runId: string,
  /** Carries an error a per-step hook threw and the SDK swallowed — see composeOnStepFinish. */
  stepHookFailure: StepHookFailure = {},
): Promise<{ result: any; interrupts: Interrupt[]; produced?: any[]; changed?: boolean }> {
  const usedByProcessor: Record<string, number> = {};
  let attempt = 0;

  const honorRetry = async (err: ProcessorRetry): Promise<void> => {
    const usedForProc = usedByProcessor[err.processor] ?? 0;
    const maxForProc = err.opts?.maxRetries ?? 1;
    if (attempt >= RETRY_LADDER_GLOBAL_CAP || usedForProc >= maxForProc) {
      throw new RetryExhaustedByProcessorError(
        `@gnldev/durable: '${runId}' retry ladder exhausted for processor '${err.processor}' (attempt ` +
          `${attempt}/${RETRY_LADDER_GLOBAL_CAP} global, ${usedForProc}/${maxForProc} for this processor) — last feedback: ${err.feedback}`,
        err.processor, err.feedback,
      );
    }
    // Exactly-once + replay-deterministic (durableProcessorStep's memoize): on resume this returns the
    // SAME feedback from the journal instead of trusting the freshly re-thrown value — a replayed step
    // re-runs the processor too (see processOutputStep's REPLAY NOTE), but the decision acted on here is
    // the journaled one, not a fresh re-consultation.
    const decision = await durableProcessorStep(journal, runId, `retry:${attempt}`, () => ({
      feedback: err.feedback, processor: err.processor,
    }));
    usedByProcessor[err.processor] = usedForProc + 1;
    attempt++;
    appendRetryFeedback(options, decision.feedback);
  };

  for (;;) {
    let result: any;
    try {
      result = await generateText(options);
    } catch (err) {
      if (err instanceof ProcessorRetry) { await honorRetry(err); continue; }
      throw err;
    }

    // A per-step processor threw and the SDK swallowed it (see composeOnStepFinish). Raise it here,
    // BEFORE the sentinel checks: the hook asked for the run to stop, and it is the caller's own
    // error type — reporting anything else would mislabel a deliberate block.
    if (stepHookFailure.error !== undefined) throw stepHookFailure.error;

    // K1 + A block sentinel OR a tool-step limit stopped the composeStopWhen loop → convert
    // to a real typed error and throw (unrelated to the retry ladder — never retried).
    const finishError = streamFinishError((result as any).steps ?? []);
    if (finishError) throw finishError;

    const interrupts: Interrupt[] = [];
    for (const step of (result as any).steps ?? []) {
      for (const part of step.content ?? []) {
        if (hasSuspend(part)) interrupts.push(...surfacedInterrupts(part.output.__gnl_suspend));
      }
    }

    // 8.7 Output processors: run ONLY on a completed run (not suspended) — same as before D4-retry,
    // now with a catch for ProcessorRetry.
    if (procCtx && interrupts.length === 0) {
      const changedBy = outputWatch((result as any).text, producedMessages(result));
      let pout: ProcessorOutput = {
        text: (result as any).text,
        messages: producedMessages(result),
        result,
      };
      try {
        for (const p of processors as Processor[]) {
          if (p.processOutput) pout = await p.processOutput(pout, procCtx);
        }
      } catch (err) {
        if (err instanceof ProcessorRetry) { await honorRetry(err); continue; }
        throw err;
      }
      // result.text/response may be getter-only → shadow with an own data property (assign would blow up).
      result = shadowProps(result, {
        text: pout.text,
        response: { ...(result as any).response, messages: pout.messages },
        ...sameViewProcessed(result, pout),
      });
      // …and hand the processed messages back EXPLICITLY, because the shadow above cannot carry them
      // to the memory append. `producedMessages` reads `result.steps[].response.messages` FIRST (AI SDK
      // 7 narrowed `response.messages` to the final step, so tool-call/tool-result rows only exist on
      // the steps), and steps are not shadowed — a flat processed list cannot be redistributed back
      // across them. So re-deriving the messages at the append site silently re-read the UNPROCESSED
      // ones: masked reply to the caller, RAW reply in thread memory (measured). The stream path
      // already carries `pout.messages` forward this way; this makes the two paths agree.
      // KNOWN RESIDUAL, stated rather than hidden: `result.steps` still holds the model's raw output,
      // and so does `result.content` (measured — only `text` and `response` are shadowed above).
      // Nothing PERSISTED reads either one, so this is a caller-visible residual, not a storage leak.
      //
      // It is not an oversight, and it is NOT closable without changing what a processor is. The hook
      // is `processOutput({text, messages}) -> {text, messages}`, called ONCE with the whole turn, and
      // its output arity is unconstrained: a redactor returns N messages for N, a summariser returns
      // one, a filter returns zero (all three are legal and all three exist in the test suite). So
      // there is no total function mapping the returned list back onto `steps[i].response.messages`,
      // and `content`/`steps[].content` are a different structure again — tool-call, tool-result,
      // reasoning, file and source parts that a message-level transform never describes.
      // The two escapes both fail on measurement rather than on taste:
      //   · Distribute by index when the arity happens to match — works for a pure character-wise
      //     redactor, silently does nothing for a summariser. That is a masking ILLUSION, which is
      //     worse than a documented raw field: the caller stops checking.
      //   · Call the hook once per step instead of once per turn — changes the input the hook is
      //     contracted to see, and `ctx.step` memoises on `${runId}:proc:${name}` with NO step
      //     segment (journal.ts runKeys.proc), so every step after the first would silently replay
      //     step 0's decision. A journalled moderation/LLM-judge processor would return the wrong
      //     verdict, not merely an unmasked one.
      // Closing this properly needs a hook that owns step/content records — a processor-contract
      // change, not a patch here. Until then the honest statement belongs where the user reads it:
      // the processor's own docs (@gnldev/processors piiRedactor).
      return { result, interrupts, produced: pout.messages, changed: changedBy(pout) };
    }

    return { result, interrupts };
  }
}

/**
 * Drop-in `generateText`: runs the model + tools through durable wrappers.
 * `resume` = call again with the same `runId` + `journal` (+ `approvals`) → replay from the journal.
 */
/**
 * The run-id gate lives in run-id-grammar.ts — the one table of what a run id may be and what is written
 * under one (record families, engine-composed id families). `assertRunIdSafe` is its spelling half,
 * `admitRunId` the whole gate, asked at the run's birth (`claimRunOwner`), not by the entry points below.
 */
export { assertRunIdSafe };

/**
 * What every agent entry point does to its arguments before the run starts. One function, so a rule
 * added here reaches runDurable AND streamDurable — the two used to carry their own copy, and a fix
 * to one never reached the other.
 *
 * The rule it holds today: `ModelInput` is `LanguageModelV4 | string`. Passing 'nvidia/…' straight
 * to runDurable used to type-check and then die inside the AI SDK with "model.doGenerate is not a
 * function"; 1562c8c6 resolved the string in runDurableInner only, so streamDurable kept dying
 * ("Cannot create proxy with a non-object as target") on the same published type.
 */
/** Where a run appends its turn — what its settle takes back from when the run was deleted under it. */
function appendsOf(args: { memory?: Memory | false; threadId?: string }): RunAppends | undefined {
  return args.memory && args.threadId ? { memory: args.memory, threadId: args.threadId } : undefined;
}

async function normalizeEntryArgs<T extends { model?: unknown }>(args: T): Promise<T> {
  return typeof args.model === 'string' ? { ...args, model: await resolveModel(args.model) } : args;
}

export async function runDurable(args: RunDurableArgs): Promise<DurableResult> {
  refuseDurableArgNames('runDurable', args);
  refuseKeyValueJournal(args.journal, 'runDurable', (g) => madeKindOf(g) !== undefined);
  assertJournalGuarantees(args.journal, 'runDurable');
  // Its claims and its hand name this process, called directly too (process-liveness.ts bindOwnLiveness).
  await bindOwnLiveness(args.journal);
  // Held by the process until it settles: a drain waits for it, and `pendingWork` lists it — from this
  // process, or from the store's shadow in any other (process-liveness.ts `holdWhile`).
  const call = {}; // this call alone, whatever object its arguments are (two calls may share one)
  return holdWhile(() => runDurableHeld(args, call), typeof args.runId === 'string' ? { journal: args.journal, name: args.runId, what: 'the run is executing', call } : undefined);
}

/** What one attempt learns at its admission, read by its failure path: whether it was admitted, and when it began. */
interface Admission { admitted: boolean; epoch?: number; /** This call, as its hold names it (`HandFace.call`). */ call?: object }

/**
 * THE ANSWER OF A RUN CANCELED WHILE THIS CALL EXECUTED IT: `RunCanceledError`, whatever the attempt came back with (an
 * answer, a question, another error). Its record says `canceled`, and the door that ran it says the same, as `gnl.run`
 * does. The ending's own write tells it for free: a healthy run is not asked. Asked only where no ending of this attempt
 * was written: the write was refused, the run waits on a person, or the error is not the run's failure. What the model
 * produced stays in the run's records.
 */
async function runDurableHeld(args: RunDurableArgs, call: object): Promise<DurableResult> {
  // The failure half of the run's outcome record. The success half is written at the completion choke
  // point inside runDurableInner, where "did it actually finish" is already established (a suspended
  // run returns normally with interrupts and must NOT be recorded as completed).
  // BEFORE the try: a bad runId must reject the CALL, not be recorded as this run's failure —
  // `runFailed(journal, args.runId, ...)` would itself write under the very prefix being refused.
  // The outcome record is the ADMITTED run's. An error thrown before admission — an owner record the
  // store could not read, a thread whose owner it could not read, a refusal — is the caller's, not
  // the run's: recording it wrote `failed` under a run the caller had no right to touch. Measured by
  // the conformance registry: with the owner record unreadable, another user's call rejected with
  // EIO and still stamped the owner's run `failed`. An unreadable owner is not written through.
  const admission: Admission = { admitted: false, call };
  // What this attempt knows of its run's deletion when it starts (erasure-fence.ts) — compared at every
  // later check, and once more after the attempt's last write (below).
  const erasure = await erasureBaseline(args.journal, parentOf(args));
  let out: DurableResult;
  try {
    out = await runDurableGuarded(await normalizeEntryArgs(args), admission, erasure);
  } catch (err) {
    if (!admission.admitted) throw err;
    const kind = classifyRunError(err);
    // "fail" on the store, by who may end the run (`failRunOnStore`); a store that refuses the write fails the call with its own error.
    const wrote = (kind !== 'not-a-failure' || lostAttempt(err, args.runId)) && admission.epoch !== undefined && admission.epoch >= 1 ? await failRunOnStore(args.journal, args.runId, admission.epoch, err, call) : undefined;
    if (await settleErasedRun(args.journal, args.runId, erasure, appendsOf(args))) throw err instanceof RunErasedError ? err : new RunErasedError(args.runId);
    throw wrote === 'failed' ? err : (await canceledInstead(args.journal, args.runId, err)) ?? err;
  }
  // AFTER the attempt's last write: a run deleted while it ran is deleted again — the turn it appended to
  // its thread too — and its answer, a deleted person's, is not handed on (erasure-fence.ts).
  if (await settleErasedRun(args.journal, args.runId, erasure, appendsOf(args))) throw new RunErasedError(args.runId);
  // A run that waits on a person wrote no ending that could tell a cancel: asked here, outside the failure path.
  if (out.interrupts.length > 0) await assertNotCanceled(args.journal, args.runId);
  return out;
}

/**
 * The cancel an attempt that threw `err` answers with, or undefined: `err` itself when it is this run's cancel, else the
 * run's cancel record. A record that cannot be read leaves the attempt's own error to stand. A failure the cancel stands
 * in for (the provider's, after the cancel) is its `cause`.
 */
async function canceledInstead(journal: Journal, runId: string, err: unknown): Promise<RunCanceledError | undefined> {
  if (err instanceof RunCanceledError && err.runId === runId) return err;
  try {
    await assertNotCanceled(journal, runId);
  } catch (e) {
    if (e instanceof RunCanceledError) {
      if (err !== undefined && isRunFailure(err)) Object.defineProperty(e, 'cause', { value: err, enumerable: false, configurable: true, writable: true });
      return e;
    }
  }
  return undefined;
}

/** Whether this attempt left the run to another ending: canceled (`ended`), or to another attempt, whose run may be canceled (`stale`, `lost`). */
/** Whether a loop that ended with this finish reason stopped with tool calls to go on from: not the run's whole answer. */
const stoppedEarly = (finishReason: unknown): boolean => finishReasonText(finishReason) === 'tool-calls';

/**
 * Whether the output processors changed what the model produced, its text or its messages, told from what it was before them (one may
 * change the messages it is handed). Such a run's returned text is stored: its model records no longer say what was returned.
 */
function outputWatch(text: unknown, messages: unknown): (out: ProcessorOutput) => boolean {
  const print = (v: unknown): string | undefined => { try { return stableStringify(v); } catch { return undefined; } };
  const before = print(messages);
  return (out) => String(out.text ?? '') !== String(text ?? '') || before === undefined || print(out.messages) !== before;
}

const endedByAnother = (wrote: string): boolean => wrote === 'ended' || wrote === 'stale' || wrote === 'lost';

/** A read started now and awaited below: its failure is the await's to throw, never an unhandled rejection before it. */
function settledLater<T>(p: Promise<T>): Promise<T> { p.catch(() => undefined); return p; }

async function runDurableGuarded(args: RunDurableArgs, admission: Admission, erasure: ErasureBaseline): Promise<DurableResult> {
  // A COMPENSATED (unwound) run refuses to run/resume — replaying memoized successes
  // on top of an already-reverted world would silently "complete" a transaction that was undone.
  // Asked together with the two gates below; its refusal is said first.
  const beside = together(); // on one connection
  const compensated = settledLater(beside(() => assertNotCompensated(args.journal, args.runId)));
  // P2-cancel: same terminal-refusal contract as compensation — a durably-canceled run never
  // (re)starts or resumes (the per-step mid-flight gate lives in durable-model.ts). Nor does a run
  // that was deleted under a live worker (erasure-fence.ts). Its OWN tombstone is the admission's to read (admitAgentEntry
  // → the store's admission, in its transaction, before any write), so the start reads it once; a caller's `lock` is
  // taken (written) before that admission, so with one the entry reads it here too.
  const lock = (args as any).lock;
  const gates = settledLater(beside(() => Promise.all([assertNotCanceled(args.journal, args.runId), assertNotErased(args.journal, args.runId, erasure, { ownAtAdmission: !lock })])));
  await compensated;
  await gates;
  if (lock) {
    const handle = await acquireRunLock(args.journal, args.runId, lock.owner, lock.ttlMs);
    if (!handle) {
      if ((args as any).conflictLedger) await recordIdemConflict(args.journal, { runId: args.runId, code: 'run_busy', ...((args as any).actor ? { actor: (args as any).actor } : {}) }, (args as any).auditOnReject ?? 'best-effort');
      throw new RunBusyError(runBusyMessage(`run '${args.runId}' is already running — it is locked by another process`), { runId: args.runId, atLockAcquisition: true });
    }
    // B4 (heartbeat): the lock was acquired ONCE and never renewed — a run that legitimately outlives
    // `ttlMs` let a second worker take over mid-run (two live runs of the same runId). Renew on a beat
    // shorter than the TTL (ttlMs/2, min 1ms) so the lock stays held for as long as the body runs.
    // Best-effort: a failed renew is swallowed (the next beat retries; a genuine takeover fences it out).
    // The timer is unref'd (never keeps the process alive) and cleared in `finally`; any in-flight renew
    // is awaited BEFORE release so a late renew can't revive the just-released lock.
    let inflight: Promise<unknown> = Promise.resolve();
    const beat = Math.max(1, Math.floor(lock.ttlMs / 2));
    const heartbeat = setInterval(() => { inflight = handle.renew(lock.ttlMs).catch(() => false); }, beat);
    (heartbeat as any).unref?.();
    try {
      return await runDurableInner(args, admission, erasure);
    } finally {
      clearInterval(heartbeat);
      await inflight;
      await handle.release();
    }
  }
  return runDurableInner(args, admission, erasure);
}


/** The caller a direct engine call declared: `caller`, or the `resourceId` shorthand, or `unknown`. */
function declaredCaller(args: { resourceId?: string; caller?: Caller | RunIdentity }): Caller {
  if (args.caller) {
    const c = callerOf(args.caller);
    if (args.resourceId !== undefined && userIdOf(c) !== args.resourceId) {
      throw new TypeError('@gnldev/durable: a run was given both `caller` and a different `resourceId` — one caller per run.');
    }
    return c;
  }
  return callerFromResourceId(args.resourceId);
}
/** A passed identity is either the child's own (same runId: its parentRunId counts) or the parent's. */
function parentOf(args: { runId: string; caller?: Caller | RunIdentity }): string | undefined {
  const id = args.caller as RunIdentity | undefined;
  if (!id?.runId) return undefined;
  return id.runId === args.runId ? id.parentRunId : id.runId;
}
/** The request a passed identity belongs to — the same two readings as `parentOf`. */
function requestOfArgs(args: { runId: string; caller?: Caller | RunIdentity }): string | undefined {
  const id = args.caller as RunIdentity | undefined;
  if (!id?.runId) return undefined;
  return id.runId === args.runId ? id.requestRunId : requestOf(id);
}

/**
 * Continuing an existing run uses the run's RECORDED input, not the call's: the request's own check
 * (registry assertNoCallerSystemMessage) never sees it. A record that may carry a caller's system
 * message (request-body.ts recordedInputProblem) is refused on EVERY use — a door's, a Studio
 * operator's resume callback, the host's — unless the host's own code vouches for it
 * (`trustRecordedInput`, ignored on a door's call). A run that already ended is left alone: its
 * answer is replayed from the journal, no model call.
 */
async function assertRecordedInputUsable(journal: Journal, runId: string, frozen: FrozenInput | undefined, origin: InputOrigin | undefined, trusted: boolean | undefined): Promise<void> {
  if (frozen === undefined || (trusted === true && origin !== 'door')) return;
  const refusal = recordedInputProblem(runId, frozen);
  if (!refusal) return;
  const prior = await readRunOutcome(journal, runId);
  if (prior?.status === 'completed' || prior?.status === 'canceled') return;
  throw refusal;
}

/**
 * THE ENTRY of an agent run (both runDurableInner and streamDurable): ONE read of the owner
 * (run-identity.ts `runOwnerOf` — the record, the `_v` rule, the bounded probe for a record that is
 * gone while rows remain), and the ONE rule on it (`actingCaller`). An unreadable owner propagates
 * the store's error: not knowing is not permission.
 *
 * `frozenInput` is the record only when it holds an input. A record with no input is an agent run
 * that was BORN (its owner written first, see bornAs) and failed before it froze one: it has an
 * owner, and its retry is a first run.
 *
 * The refusal is returned, not thrown, so the older, more specific gates (actor, tombstone) speak first —
 * except the thread gates, whose messages name the run's thread: on a call with a thread the refusal
 * is thrown before them.
 */
async function enterAgentRun(journal: Journal, runId: string, args: { resourceId?: string; caller?: Caller | RunIdentity }): Promise<{
  owner: RunOwner; recorded: unknown; frozenInput: FrozenInput | undefined; caller: Caller; refusal?: RunOwnerMismatchError;
}> {
  const owner = await runOwnerOf(journal, runId);
  if (owner.state === 'unreadable') throw owner.error;
  const recorded = owner.state === 'owned' ? owner.record : undefined;
  const frozenInput = recorded && (recorded.prompt !== undefined || recorded.messages !== undefined) ? (recorded as FrozenInput) : undefined;
  const declared = declaredCaller(args);
  const acting = actingCaller(owner, declared);
  if (acting) return { owner, recorded, frozenInput, caller: acting };
  return {
    owner, recorded, frozenInput, caller: declared,
    refusal: runOwnerRefusal(runId, owner.state === 'owned' ? owner.owner : UNKNOWN, declared),
  };
}


/**
 * What a CALL itself carried, as opposed to what a process's defaults (the registry's `createGnl({ limits })`,
 * its preset) added to it: the registry sets this on the arguments it builds. Only the call's own part may
 * touch a run that already exists; the whole of `limits`/`toolPolicy`/… is for the run that is BORN here.
 * A caller of the engine that does not set it (an embedded `runDurable`) gave everything itself.
 * @internal
 */
export const CALL_PROTECTIONS: unique symbol = Symbol('gnl.callProtections');
/** The fields of the owner record that hold a run's protections. */
function protectionFields(p: RunProtections): Record<string, unknown> {
  return {
    limits: serializableLimits(p.limits),
    ...(p.toolPolicy ? { toolPolicy: p.toolPolicy } : {}),
    ...(p.exclusiveModelStep ? { exclusiveModelStep: p.exclusiveModelStep } : {}),
    ...(p.replayDisclosure ? { replayDisclosure: p.replayDisclosure } : {}),
    ...(p.maxSteps !== undefined ? { maxSteps: p.maxSteps } : {}),
  };
}

/** What a run begun by this call is born with: everything the call and its process give it. */
function birthProtections(args: Record<string | symbol, any>): RunProtections {
  const maxSteps = args.maxSteps ?? stepBoundOf(args.stopWhen);
  return {
    limits: args.limits ?? {},
    ...(args.toolPolicy ? { toolPolicy: args.toolPolicy } : {}),
    ...(args.exclusiveModelStep ? { exclusiveModelStep: args.exclusiveModelStep } : {}),
    ...(args.replayDisclosure ? { replayDisclosure: args.replayDisclosure } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
  };
}

/** What an entry executes the run under, after the record spoke. @internal */
export interface HeldProtections {
  limits: RunLimits | undefined;
  toolPolicy: 'strict' | 'strict-critical' | undefined;
  exclusiveModelStep: { ttlMs?: number } | undefined;
  replayDisclosure: 'explain' | 'silent' | undefined;
  stopWhen: unknown;
  /** The record's form of what is held: what `persistInput` writes so that freezing the input does not take it away. */
  held: RunProtections;
}

/**
 * The protections this execution of the run is held to (recorded-protections.ts). The run's record is the one
 * truth: what it says wins over the process's defaults; the call may tighten a recorded limit (the new value is
 * written back, compare-and-set, so two entries tightening at once keep the stricter) and a call that carries
 * nothing changes nothing. A record that has none (a run born before they were recorded) is read from the legacy
 * `cfg:limits` row, and failing that the process's values hold and are recorded now. A recorded limit that cannot
 * be read refuses the entry (`RunLimitsUnreadableError`) — before anything is written.
 */
/** @internal — exported for its direct test only (the tightening race, B3). */
export async function resolveProtections(journal: Journal, runId: string, args: Record<string | symbol, any>): Promise<HeldProtections> {
  const call: CallProtections = (args[CALL_PROTECTIONS] as CallProtections | undefined) ?? {
    limits: args.limits, toolPolicy: args.toolPolicy, exclusiveModelStep: args.exclusiveModelStep, replayDisclosure: args.replayDisclosure,
  };
  // The host that calls the engine itself (`runDurable`, `streamDurable`, `resumeRun`) names the run's limits: what it passes
  // REPLACES the recorded ones and is recorded — the documented way to continue a run a limit stopped is to raise it and
  // resume. A call that came through the registry (`CALL_PROTECTIONS`: `gnl.run`/`stream`, so REST, the doors, a
  // takeover) may only tighten.
  const override = args[CALL_PROTECTIONS] === undefined && call.limits !== undefined;
  // The step bound the same way: `maxSteps` is named by such a call only (an agent's comes as its `stopWhen`, a process's value).
  const namedBound = args.maxSteps as number | undefined;
  const processBound = stepBoundOf(args.stopWhen);
  // The run's limit columns (§4.2; today the record's protection fields): written by its admission when the run had
  // none (`limits_source = 'birth'`), and by a tightening or an override under `limits_version` (compare-and-set).
  // The legacy `cfg:limits` row is the upgrade's (`legacy_row`); a run whose record said nothing (`legacy_absent`)
  // executes under this process's values, which are not recorded (§4.2: the first entry's record over it, O-1, is not decided).
  const s = await scopeOf(journal, 'resolveProtections');
  let cols = await s.store.admission.readRunLimits({ ...s.at, runId });
  // Ruling O-1: limits recorded and gone (a frozen input beside a NULL `limits_source`, store/admission/rules.ts
  // `rebuildRecord`) refuse the entry like an unreadable record; the frozen request is read only on that rare row.
  if (cols !== undefined && cols.limitsSource === undefined && (await s.store.admission.readFrozenRequest({ ...s.at, runId }))?.hasInput) {
    protectionsOfRecord(runId, { limits: LIMITS_LOST });
  }
  for (let attempt = 0; ; attempt++) {
    const inRecord = protectionsOfRecord(runId, protectionsRecordOf(cols));
    const recorded = inRecord;
    // Nothing else recorded: this process's values hold, and from now on they are the run's.
    const birth = birthProtections(args);
    const merged = recorded ? (override ? call.limits! : tightenLimits(recorded.limits, call.limits)) : birth.limits;
    const pick = <K extends 'toolPolicy' | 'exclusiveModelStep' | 'replayDisclosure'>(k: K): RunProtections[K] | undefined => ((inRecord ? (inRecord[k] ?? call[k]) : birth[k]) as RunProtections[K] | undefined);
    const held: RunProtections = {
      limits: merged,
      ...(pick('toolPolicy') ? { toolPolicy: pick('toolPolicy')! } : {}),
      ...(pick('exclusiveModelStep') ? { exclusiveModelStep: pick('exclusiveModelStep')! } : {}),
      ...(pick('replayDisclosure') ? { replayDisclosure: pick('replayDisclosure')! } : {}),
      ...((namedBound ?? inRecord?.maxSteps ?? processBound) !== undefined ? { maxSteps: (namedBound ?? inRecord?.maxSteps ?? processBound)! } : {}),
    };
    // The record as it must read: the recorded values, tightened. Compared as text, so a run that nothing tightened writes nothing.
    const next = protectionFields(held);
    const stored = protectionFields(inRecord ?? { limits: {} });
    const changed = !inRecord || PROTECTION_FIELDS.some((f) => canon(next[f]) !== canon(stored[f]));
    if (changed && inRecord) {
      const w = await s.store.admission.writeRunLimits({
        ...s.at, runId, limits: limitColumnsOf(next as never), source: override || namedBound !== undefined ? 'override' : 'tightened',
        ...(cols?.limitsVersion !== undefined ? { expectedVersion: cols.limitsVersion } : {}),
      });
      if (w.outcome === 'stale') {
        if (attempt >= 8) throw new Error(`@gnldev/durable: run '${runId}': its record kept changing while its limits were being recorded`);
        cols = await s.store.admission.readRunLimits({ ...s.at, runId });
        continue;
      }
      if (w.outcome === 'no-run') throw new Error(`@gnldev/durable: run '${runId}' has no admitted row to record its limits on`);
    }
    // What executes keeps the closures of the process that executes it, when the recorded declaration is the same one.
    let live = held.limits;
    const dup = live.sideEffectDuplicates;
    const mine = (args.limits as RunLimits | undefined)?.sideEffectDuplicates;
    if (dup && typeof dup === 'object' && (dup as { semantic?: { embedStripped?: boolean } }).semantic?.embedStripped && mine && typeof mine === 'object'
      && canon(serializableLimits({ sideEffectDuplicates: mine }).sideEffectDuplicates) === canon(dup)) live = { ...live, sideEffectDuplicates: mine };
    const bound = held.maxSteps;
    const given = args.stopWhen;
    const stopWhen = bound === undefined ? given
      : given === undefined || stepBoundOf(given) !== undefined ? stepBound(bound)
      : [stepBound(bound), ...(Array.isArray(given) ? given : [given])];
    return {
      limits: Object.keys(live).length > 0 || args.limits !== undefined ? live : undefined,
      toolPolicy: held.toolPolicy, exclusiveModelStep: held.exclusiveModelStep, replayDisclosure: held.replayDisclosure, stopWhen, held,
    };
  }
}

/**
 * The mark of a run the ENGINE continues from its recorded input: the detached executor's takeover
 * (registry `resumeLaunch`), which has no call to rebuild the input from. The input fingerprint guards a
 * CALLER's content — a workKey reused for different work — and a takeover has none: with any recorded
 * input the run adopts it whatever the call carried (adoptFrozenInput). Without this mark a run with a
 * derived id (every workKey run, the authenticated chat's turn) or a `strictInput` run was refused at
 * takeover as "different work" and stayed parked for good (d25 U6). A symbol, so no request body, door
 * or option name can carry it; it counts only on a call with no prompt and no messages.
 *
 * @internal — set by the registry's takeover launch only.
 */
export const CONTINUES_RECORDED_INPUT: unique symbol = Symbol('gnl.continuesRecordedInput');

/** The tombstone rule in front of the agent entry's ownership question, with the conflict-ledger line a refusal leaves. */
async function refuseSweptOrLedger(journal: Journal, runId: string, o: { again: boolean; conflictLedger?: boolean; actor?: string; auditOnReject?: 'best-effort' | 'require' }) {
  try {
    return await refuseSweptRunId(journal, runId, { again: o.again });
  } catch (e) {
    if (o.conflictLedger && e instanceof RunSweptError) await recordIdemConflict(journal, { runId, code: 'run_swept', ...(o.actor ? { actor: o.actor } : {}), detail: { ...(e.detail.sweptAt !== undefined ? { sweptAt: e.detail.sweptAt } : {}), ...(e.detail.workKeyHash ? { workKeyHash: e.detail.workKeyHash } : {}), ...(e.detail.workScope ? { workScope: e.detail.workScope } : {}) } }, o.auditOnReject ?? 'best-effort');
    throw e;
  }
}

/**
 * What the CALLER of a door holds when the door made the run id from it, for the "same runId, different input"
 * warning (run-input-warning.ts `IdNamedBy`; K-7b B41): A2A makes `a2a:<messageId>`, the chat route
 * `<conversation>:<message id>`. The warning then names that (the thing the caller can change), not a `runId` it
 * never sent. A symbol, like the mark above: no request body can carry it. Wording only — it decides nothing.
 *
 * @internal — set by the doors that make ids (`@gnldev/a2a`, `@gnldev/chat-adapter`).
 */
export const RUN_ID_NAMED_BY: unique symbol = Symbol('gnl.runIdNamedBy');

/**
 * Does this call carry content (K-7b B36/B58)? `null` is the same as absent for `prompt` and `messages` — only for
 * this question: the fingerprint is the base formula on exactly what the call holds (B70), and the content itself
 * reaches the model and the record untouched, as on the base.
 */
const carriesContent = (rest: { prompt?: unknown; messages?: unknown }): boolean => rest.prompt != null || rest.messages != null;
const namedByOf = (args: object): IdNamedBy | undefined => {
  const v = (args as Record<symbol, unknown>)[RUN_ID_NAMED_BY] as IdNamedBy | undefined;
  return typeof v === 'object' && v !== null && typeof v.idName === 'string' ? v : undefined;
};

/**
 * THE ADMISSION of an agent run — every gate between "a caller names this run" and "the run is this
 * caller's to act in", in the order that keeps a refusal from writing anything (each gate's reason is
 * at its line). One function, so runDurable, streamDurable and the detached executor's attach
 * (`admitAgentRun`) ask the SAME question and get the same answer — the executor never keeps a rule
 * of its own. Writes only the owner of a NEW run (`bornAs`, first writer wins), and on a refusal at
 * most a PII-free conflict-ledger line.
 */
/**
 * A copy of `value`'s arrays and plain objects (prototype `Object.prototype` or `null`), every other value kept as it is;
 * shared and cyclic parts stay shared and cyclic. What the caller changes in their own arrays and plain objects after
 * this no longer reaches the copy (B57).
 */
function takeStructure<T>(value: T, seen = new Map<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value;
  const had = seen.get(value);
  if (had !== undefined) return had as T;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const x of value) out.push(takeStructure(x, seen));
    return out as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<PropertyKey, unknown> = Object.create(proto);
  seen.set(value, out);
  for (const k of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, k)!;
    if (d.enumerable) out[k] = takeStructure((value as Record<PropertyKey, unknown>)[k], seen);
  }
  return out as T;
}

async function admitAgentEntry(journal: Journal, runId: string, args: RunDurableArgs | StreamDurableArgs, rest: Record<string, any>, askOnly = false) {
  // THE INPUT, TAKEN ONCE (B57): `rest` is this call's own object, but its `prompt`/`messages`/`system` are the caller's
  // values, which the caller may still change while the run is admitted. Their structure, taken here before anything
  // reads it, is what the fingerprint below hashes, what the processors and the memory see and what THE FREEZE writes,
  // so a stored input never carries a fingerprint of other content. Only arrays and plain objects are taken: any other
  // object (a class instance, a Date, bytes) is the caller's own, as the model is given it (B70).
  for (const k of ['prompt', 'messages', 'system'] as const) if (rest[k] !== undefined) rest[k] = takeStructure(rest[k]);
  const { memory, threadId, agentName, workKey, workScope, strictInput, conflictLedger, tombstonePolicy, actor, auditOnReject, approvals, answerer, origin, trustRecordedInput } = args as RunDurableArgs & Record<string, any>;
  const entry = await enterAgentRun(journal, runId, args);
  // A SWEPT ID is refused by THE TOMBSTONE CHECK of the admission below, in its own transaction (the one read of a new
  // id's tombstone; "run a swept id again" deletes the row there), before anything is written; its conflict-ledger line is
  // written at that refusal. A run's BIRTH RECORD (owned, not yet recorded) is the one case the admission does not refuse
  // (its row is there), so that case alone is asked here, in front of the other gates (run-identity.ts `refuseSweptRunId`).
  if (entry.owner.state === 'owned' && !entry.owner.recorded) await refuseSweptOrLedger(journal, runId, { again: tombstonePolicy === 'ignore', conflictLedger, actor, auditOnReject });
  const frozenInput = entry.frozenInput;
  // WHOSE runId IS THIS (run-identity.ts assertRunTarget), on the SAME read and before anything is
  // written: a runId started for another agent, a workflow, a network or a batch item is refused — an
  // agent attempt used to answer from that target's journal, or proceed on an empty request and leave
  // its rows under a workflow's prefix. A caller who may not act on the run meets the owner refusal
  // instead, and learns no target.
  assertRunTarget(entry.recorded, { kind: 'agent', ...(agentName ? { name: agentName } : {}) }, runId, entry.refusal);
  // A run this caller may not act on is refused as THAT before the thread gates below: they name the
  // thread the run was started for, which is the owner's. Answered first, they told a stranger who sent
  // another user's runId which conversation it belongs to — with a thread of their own (the mismatch
  // names the run's) or re-entering the run's own (`resumeRun`; the thread gate names it). Measured on
  // the standalone chat and AG-UI doors, 0.7.0 release panel D-4. Without a thread no gate describes
  // the run, and the refusal keeps its place after the actor/tombstone gates.
  if (entry.refusal && threadId !== undefined) throw entry.refusal;
  try {
    assertThreadOwnership(frozenInput, runId, threadId);
  } catch (e) {
    // FAZ-4 ledger: the flagship conflict leaves a trace too (best-effort, PII-free).
    if (conflictLedger && e instanceof RunThreadMismatchError) await recordIdemConflict(journal, { runId, code: 'run_thread_mismatch', ...(actor ? { actor } : {}) }, auditOnReject ?? 'best-effort');
    throw e;
  }
  // ÖZNE↔THREAD, HİÇBİR ŞEY YAZILMADAN ÖNCE. İlk yazışta bu kontrol prepareMemoryContext'in
  // içindeydi — yani `runStarted` ve `resolveApprovals`'tan SONRA. Sonucu ölçüldü: reddedilen
  // çağıran, kurbanın TAMAMLANMIŞ koşumunun outcome'unu 'failed'a çeviriyor ve journal'a kalıcı bir
  // onay kararı bırakıyordu. Bir yetki reddi, reddettiği kişinin geçmişine yazamaz.
  // Kardeş hata (RunThreadMismatchError) için aynı gerekçe outcome.ts:33-38'de kelimesi kelimesine
  // yazılı ve çözümü iki yarımlı: erken fırlat (burası) + outcome'da "koşum başarısızlığı sayma"
  // listesine gir (NOT_A_RUN_FAILURE).
  //
  // BİLİNMEYEN sahip geçer, OKUNAMAYAN sahip DÜŞÜRÜR. Burada `.catch(() => undefined)` vardı ve o
  // satır iki farklı şeyi tek cevaba indiriyordu: "bu thread'in henüz sahibi yok" ile "sahibinin kim
  // olduğunu okuyamadım". İkincisi yutulunca kapı tam da deposu arızalıyken devre dışı kalıyor —
  // yani en çok gerektiği anda. Aynı gerekçe registry.ts'teki iş akışı ve ağ kapılarında da yazılı.
  // One gate for every memory, asked of the thread's owner RECORD (thread-owner.ts). It used to fire
  // only for a memory that could name an owner, so with BasicMemory it never fired at all.
  // WHO THIS RUN ACTS FOR — decided once, here, from the record and the caller (run-identity.ts).
  let caller = entry.caller;
  if (threadId) {
    const th = await admitThreadRun(journal, memory || undefined, threadId, caller);
    // Staff starting a NEW run on a user's thread acts for that user (the thread RECORD's owner).
    if (caller.kind === 'staff' && th.owner && entry.owner.state === 'missing') caller = user(th.owner);
  }
  const resourceId = userIdOf(caller);
  const identity = runIdentity(caller, runId, { ...(threadId ? { threadId } : {}), ...(parentOf(args) ? { parentRunId: parentOf(args) } : {}), ...(requestOfArgs(args) ? { requestRunId: requestOfArgs(args) } : {}) });
  // FAZ-4: fingerprint the RAW caller input BEFORE memory prep mutates rest.messages (post-prep
  // content grows with the thread — hashing it would 409 every legitimate resume).
  // Taken here, BEFORE anything is written (the birth below), as the base does: content that cannot be fingerprinted
  // fails before the run leaves a record (K-7b B78/B83). The door (`admitAgentRun`) and the executor's entry each take
  // it from the content they hold — the executor from the very content it records, never a value taken earlier
  // (B70) — no more often than the base did (B83).
  const rawInputHash = rawInputFingerprint(rest);
  // Only a call that brings NO content may say it continues the recorded input: the mark cannot carry new work past the check.
  const continuesRecorded = (args as Record<symbol, unknown>)[CONTINUES_RECORDED_INPUT] === true && !carriesContent(rest);
  const sameIdWarning = await assertRunAdmissible(journal, runId, frozenInput, rawInputHash, rest, { strictInput, conflictLedger, auditOnReject, tombstonePolicy, actor, resourceId, approvals, continuesRecorded, noNewContent: !carriesContent(rest), ...(namedByOf(args) ? { namedBy: namedByOf(args) } : {}), staffAnswers: (answerer ?? answererOfCaller((args as { caller?: Caller }).caller)).answeredAs === 'staff' });
  if (entry.refusal) throw entry.refusal;
  // Limits recorded with the run that cannot be read (a 0.18 run the upgrade marked `legacy_unreadable`, ruling K2-1)
  // refuse the entry HERE, before its admission writes anything (`RunLimitsUnreadableError`); never run on defaults.
  if (entry.owner.state === 'owned') protectionsOfRecord(runId, entry.recorded);
  await assertRecordedInputUsable(journal, runId, frozenInput, origin, trustRecordedInput);
  // The parent is recorded with the owner, at the birth: a run continued elsewhere before its input was
  // written (a takeover) still knows the run that made it — its erasure is this one's (erasure-fence.ts).
  const startedBy = startedByOf(answerer, (args as { caller?: Caller }).caller);
  // The run's protections are born WITH it (recorded-protections.ts): the limit columns of its admission, written
  // when the run has none recorded (a new run, or one born by a primitive or another kind before this entry).
  // A run whose record said nothing at the upgrade (`legacy_absent`) is not written over (§4.2, O-1 not decided).
  const born = birthProtections(args as Record<string | symbol, any>);
  const recordedLimits = entry.recorded !== null && typeof entry.recorded === 'object' && 'limits' in (entry.recorded as object);
  const s = await scopeOf(journal, 'admitAgentEntry');
  const legacyAbsent = entry.owner.state === 'owned' && !recordedLimits
    && (await s.store.admission.readRunLimits({ ...s.at, runId }))?.limitsSource === 'legacy_absent';
  // THE ADMISSION (§8 "admit a run"): ONE transaction writes the run's row (born, admitted or entered), its thread's
  // owner (the rule `admitThreadRun` asked above, applied under the thread's row lock), the frozen request's rule
  // fields of a new run (`actor`, `starter`), its work key, and its limits. THE TOMBSTONE CHECK is its own:
  // `tombstonePolicy: 'ignore'` on a raw id is the explicit "run it again" (the store deletes the id's `swept` row in
  // that transaction); a swept id is refused there — the refusal is the admission's, not this door's; only the ledger line is.
  // Asked only (`admitAgentRun`): a run that exists is not entered — every gate above has answered, and today's ask
  // wrote nothing for it. A run that does not exist is born to this caller, as before.
  if (askOnly && entry.owner.state === 'owned') {
    if (sameIdWarning) await sameIdWarning();
    return { entry, frozenInput, caller, resourceId, identity, rawInputHash, startedBy: frozenInput?.startedBy ?? startedBy, attemptEpoch: 0, born: false };
  }
  let admitted: Admitted;
  try {
    admitted = await admitIn(journal, {
      runId, caller, kind: 'agent', ...(agentName ? { entityName: agentName } : {}), ...(parentOf(args) ? { parentRunId: parentOf(args) } : {}),
      ...(requestOfArgs(args) ? { requestRootId: requestOfArgs(args) } : {}),
      ...(threadId ? { threadId, ...(startedByOfId(runId) === 'sub_agent' ? { threadAccess: 'sub_agent' as const } : {}) } : {}),
      details: {
        ...(actor ? { actor } : {}), ...(startedBy ? { starter: startedBy } : {}),
        ...(workKey ? { workKey, workKeyHash: createHash('sha256').update(workKey).digest('hex') } : {}),
        ...(workScope ? { workScope: workScope.value, workScopeKind: workScope.kind } : {}),
        ...(!recordedLimits && !legacyAbsent ? { limits: { ...limitColumnsOf(protectionFields(born) as never), limitsSource: 'birth' as const } } : {}),
      },
      again: tombstonePolicy === 'ignore' && !isDerivedRunId(runId), mint: mintOf(args), newRun: entry.owner.state === 'missing',
    });
  } catch (e) {
    if (conflictLedger && e instanceof RunSweptError) await recordIdemConflict(journal, { runId, code: 'run_swept', ...(actor ? { actor } : {}), detail: { ...(e.detail.sweptAt !== undefined ? { sweptAt: e.detail.sweptAt } : {}), ...(e.detail.workKeyHash ? { workKeyHash: e.detail.workKeyHash } : {}), ...(e.detail.workScope ? { workScope: e.detail.workScope } : {}) } }, auditOnReject ?? 'best-effort');
    throw e;
  }
  // Admitted: only now is a "same id, different content" warning said (B71).
  if (sameIdWarning) await sameIdWarning();
  return { entry, frozenInput, caller, resourceId, identity, rawInputHash, startedBy: frozenInput?.startedBy ?? startedBy, attemptEpoch: admitted.attemptEpoch, priorOutcome: admitted.priorOutcome, born: admitted.outcome === 'born' };
}

/**
 * Asks the run's admission for a caller WITHOUT running anything: what the detached executor
 * (detached.ts) calls before it executes a run or attaches a caller to one. Throws the engine's own
 * refusal (`RunOwnerMismatchError`, `RunActorMismatchError`, `RunThreadMismatchError`, `RunErasedError`,
 * …); a new run is born to this caller (its owner record, first writer wins).
 *
 * @internal — the executor's and the registry's admission; it takes the engine's own run arguments, already checked by the call that built them.
 */
export async function admitAgentRun(args: StreamDurableArgs): Promise<void> {
  await assertNotCompensated(args.journal, args.runId);
  // A canceled run is NOT refused here: whose run it is (below) is asked first, and the executor answers a run
  // that ended canceled with its ending (detached.ts `endedCanceled`) — one with no ending in the log is
  // refused by the launch (`assertNotCanceled` at the entry of the run).
  await assertNotErased(args.journal, args.runId, await erasureBaseline(args.journal, parentOf(args)));
  const { journal, runId, guard: _g, approvals: _a, answerer: _an2, approvers: _ap2, memory: _m, threadId: _t, resourceId: _r, caller: _c, channel: _ch, agentName: _an, workKey: _wk, workScope: _ws, replay: _rp, lock: _l, processors: _p, schemaCompat: _sc, limits: _li, maxSteps: _ms, exclusiveModelStep: _e, replayCacheMaxBytes: _rc, toolPolicy: _tp, timeouts: _to, strictInput: _si, conflictLedger: _cl, tombstonePolicy: _tb, actor: _ac, auditOnReject: _ar, replayDisclosure: _rd, questionText: _qt, model: _mo, tools: _tl, stopWhen: _sw, onBlocked: _ob, origin: _or, trustRecordedInput: _tr, ...rest } =
    args as StreamDurableArgs & Record<string, any>;
  // Asked, not entered: a run that exists is not admitted again here (its attempt is the launch's own admission), so
  // an executor attaching a caller never moves the attempt of the run that executes (THE FREEZE is that attempt's).
  await admitAgentEntry(journal, runId, args, rest, true);
}

async function runDurableInner(args: RunDurableArgs, admission: Admission, erasure: ErasureBaseline): Promise<DurableResult> {
  // `workKey`/`workScope` are pulled OUT of `rest` deliberately: `rest` is both the frozen input and
  // the option bag handed to `generateText`, so a declared name left in it would travel to the
  // provider as an unknown request field and land in `:input` twice under two different meanings.
  const { journal, runId, guard, approvals, answerer, approvers, memory, threadId, resourceId: _declaredResourceId, caller: declaredCaller, channel, agentName, workKey, workScope, replay, lock: _lock, processors, schemaCompat, limits: _givenLimits, maxSteps: _givenBound, exclusiveModelStep: _givenExclusive, replayCacheMaxBytes, toolPolicy: _givenToolPolicy, timeouts, strictInput, conflictLedger, tombstonePolicy, actor, auditOnReject, replayDisclosure: _givenDisclosure, questionText, model, tools, stopWhen: _givenStopWhen, origin, trustRecordedInput, ...rest } =
    args as RunDurableArgs & Record<string, any>;
  // `model` is already a model object here — string ids are resolved in normalizeEntryArgs.
  // ONE read of `:input`, shared by the ownership check, the adoption and persistInput below (see
  // applyInputProcessors). Read + asserted BEFORE runStarted/resolveApprovals — see
  // assertThreadOwnership's own doc for why the order matters (K2/K3 hardening).
  const { entry, frozenInput, caller, resourceId, identity, rawInputHash, startedBy, attemptEpoch, priorOutcome: admittedOver, born } = await admitAgentEntry(journal, runId, args, rest);
  await inheritDelegatorTaint(journal, runId, identity);
  // WHAT THE RUN IS HELD TO is what its record says (recorded-protections.ts); a recorded limit that cannot be read refuses
  // the entry here, before it is admitted and before anything is written to the run.
  const { limits, toolPolicy, exclusiveModelStep, replayDisclosure, stopWhen, held } = await resolveProtections(journal, runId, args as Record<string | symbol, any>);
  // ADMITTED: the run is this caller's to act in. From here on a failure is the run's own (runDurable).
  admission.admitted = true;
  // RESUME-GATE probe, BEFORE runStarted buries the verdict under 'running': a re-entry of a run
  // that already ENDED replays from the journal and must not be judged by the input gates — a throw
  // there overwrites the ending with 'failed' (see runResumeGates). 'failed' is NOT an ending here:
  // its retry does fresh work. Fresh runs (no frozen input) skip the read entirely.
  // What the run WAS when this attempt entered it: the admission's own read, before its write-ahead `running` (read
  // after the admission, a failed run already says `running`, and the entry re-opened it). An entry the admission
  // did not write (asked only) reads the run's outcome as it stands.
  const priorOutcome = frozenInput === undefined ? undefined
    : admittedOver !== undefined ? (admittedOver === null ? undefined : { status: admittedOver }) : await readRunOutcome(journal, runId);
  const gateResume = priorOutcome?.status !== 'completed' && priorOutcome?.status !== 'canceled';
  // WRITE-AHEAD outcome: this attempt has STARTED. A run SIGKILLed anywhere past this line reads
  // 'running' — never 'completed', which is what the absence of any record used to mean. Sits after
  // the lock (the guarded path acquires before calling here), so a caller that never got in never
  // touches the live run's record. Best-effort like every outcome write. The attempt's start is fixed
  // first and carried by every verdict it writes (outcome.ts `attemptStart`).
  // (The admission wrote this attempt's `running` and gave it its epoch: every ending of the attempt is fenced by it.)
  admission.epoch = attemptEpoch;
  // AUDIT (approval first-class): BEFORE ctx is set up — claim the parameter's approvals into the
  // journal + merge with the journal's existing approvals (see the resolveApprovals header).
  // WHO answers: the door's reading of its principal, else what the declared `caller` stands for. Decided once and handed
  // down to a delegation's child run, which reads the same answer.
  const who = answerer ?? answererOfCaller(declaredCaller);
  const approvalGrants: Record<string, QuestionNeeds> = {};
  // The run's call rows, read once by the approvals' resolution and handed to the replay's snapshot below.
  const runCalls: RunCallsSeen = {};
  const resolvedApprovals = await resolveApprovals(journal, runId, approvals, {
    ...(actor ? { actor } : {}),
    answerer: who, ...(approvers ? { approvers } : {}),
    ...(startedBy !== undefined ? { startedBy } : {}), grantsOut: approvalGrants, requestHash: rawInputHash, runCallsOut: runCalls, born,
    // Askıdaki (ve bayat/çökmüş) kayıt terminal DEĞİLDİR, yani fikir değiştirmeye açıktır; taze bir
    // 'running' ise kararın UYGULANDIĞI andır. Tek yardımcı, iki koşum yolu — bkz. hasRunProbe.
    hasRun: hasRunProbe(journal, runId, timeouts?.claimTtlMs),
  });
  // C2: on resume, fetch model/tool entries in a single query → hot replay reads take 1 round-trip instead of N.
  // The run's settled call rows come with it, in one read (call-row.ts loadReplayCalls).
  // A run BORN by this entry has none (each is written under the run's row): not asked.
  const replayCache = born ? undefined : await loadReplayCache(journal, runId, { maxBytes: replayCacheMaxBytes });
  // On the first run there are no entries → undefined (no cache). Consume-once: see ctxGet.
  // Admitted (and so born) above: the primitives do not ask again (run-identity.ts `engineBorn`).
  const ctx: DurableCtx = engineBorn({ journal, runId, threadId, identity, channel, guard, approvals: resolvedApprovals, approvalGrants, answerer: who, replay, limits, toolPolicy, blockedAsSentinel: true, questionText, toolTimeoutMs: timeouts?.toolMs, claimTtlMs: timeouts?.claimTtlMs, toolResultProcessors: processors, replayCache, replayCalls: await loadReplayCalls(journal, runId, replayCache, runCalls.rows), replayLog: [], attemptLog: [], erasure, ...(priorOutcome?.status === 'completed' ? { replaysCompletedRun: true } : {}), ...(priorOutcome?.status === 'failed' ? { replaysFailedRun: true } : {}), ...(priorOutcome?.status === 'running' ? { replaysUnendedRun: true } : {}) });
  const procCtx = processors?.length ? createProcessorCtx(journal, runId) : undefined;

  // Memory: load thread history (prepend to messages) + inject working memory into the system prompt.
  let incoming: any[] = [];
  let wmTool: Record<string, any> | undefined; // Phase 14: rich memory's updateWorkingMemory tool
  let incomingStored = false; // retry dedupe — see prepareMemoryContext/writeAheadIncoming
  let memCtx: MemoryContextRecord | undefined; // ':memctx' provenance — frozen next to ':input' below
  let layoutSeed: LayoutSeed | undefined; // what memory returned, pre-chain — the layout's evidence
  let layoutLost = false;
  let historyCount = 0; // where the loaded history ends inside rest.messages — see reconcileProcessedIncoming
  // Özne beyan edilmediğinde belleğin BENİMSEDİĞİ thread sahibi — `:input`'a o yazılır (aşağıya bak).
  let adoptedResourceId: string | undefined;
  let threadTitle: string | undefined; // `:cut` from the input chain's view — see prepareMemoryContext
  let loadedHistory: any[] = []; // what MEMORY returned this turn — the dedupe's second witness
  // Said HERE rather than at the entry point, because here is where the id is actually dropped — the
  // condition below IS the drop, and a warning that sits next to the branch it describes cannot drift
  // away from it.
  if (threadId) warnThreadIgnored(threadId, memory);
  if (memory && threadId) {
    ({ incoming, wmTool, alreadyStored: incomingStored, provenance: memCtx, historyCount, adoptedResourceId, layoutSeed, title: threadTitle } = await prepareMemoryContext(memory, threadId, resourceId, rest, makeEchoView(processors, journal, runId), { runId, requestRootId: requestOfArgs(args) ?? runId }));
    loadedHistory = Array.isArray(rest.messages) ? rest.messages.slice(0, historyCount) : [];
    // Keys taken BEFORE the chain: a processor may rewrite a row in place (see LayoutSeed.keys).
    if (layoutSeed && processors?.length && frozenInput === undefined) layoutSeed.keys = layoutSeed.history.map(rowKey);
    // F4: same-runId re-entry with interleaved turns — drop the re-concat if the stored copy is visible.
    incomingStored = await dropIncomingIfAppendedEarlier(journal, memory, threadId, runId, rest, incoming, incomingStored);
  }

  // REDACTION: what goes to memory must be what the model saw, so the incoming block is re-read from
  // `rest.messages` AFTER the chain ran (see trackIncomingBoundary/reconcileProcessedIncoming).
  const trackIncoming = memory && threadId && !incomingStored ? incomingSpan(rest, historyCount) : undefined;
  // `frozenInput` was already read (and its thread ownership asserted) above, before runStarted.
  const span = procCtx || frozenInput !== undefined
    ? await applyInputProcessors(processors ?? [], procCtx, journal, runId, frozenInput, threadId, rest, trackIncoming, gateResume)
    : trackIncoming;
  if ((procCtx || frozenInput !== undefined) && span !== undefined) {
    // `span !== undefined` already implies memory && threadId && !incomingStored (see trackIncoming).
    const rec = reconcileProcessedIncoming(rest, span, incoming, loadedHistory);
    incoming = rec.incoming;
    incomingStored = rec.alreadyStored;
    if (rec.lost) { layoutLost = true; reportIncomingLoss(runId, threadId!, memCtx, rec.lost); }
    else if (memCtx) {
      memCtx.incomingCount = rec.trailing; // the chain may have changed the count — keep `:memctx` true to `:input`
      if (rec.chainAppended) memCtx.chainAppended = rec.chainAppended;
      if (rec.chainInserted) memCtx.chainInserted = rec.chainInserted;
      if (rec.dedupedByShape) memCtx.incomingDedupedByShape = true;
    }
  }

  // SAHİP: beyan edilen ya da BENİMSENEN. Özne verilmediğinde bellek zaten thread'in sahibini
  // benimsiyor (prepareMemoryContext) — ama `:input`'a ham değer yazılıyordu, yani koşum bellekte
  // Ayşe'nin, journal'da SAHİPSİZ oluyordu. Sahipsizlik kalıcıdır (`:input` ilk yazan kazanır) ve
  // sahipsiz bir koşumda `ownershipDenied` sessiz geçer: sonradan gelen bir çağrı kendi öznesini
  // beyan edip cevabı kurbanın thread'ine yazdırabiliyordu. Belleğin okuduğu sahiple journal'ın
  // yazdığı sahip AYNI olmalı, yoksa iki farklı gerçeklik olur ve kapı yanlış olanı okur.
  // The layout is computed against `rest` AFTER the chain — the very value persistInput freezes — and
  // BEFORE it, so the attempt token it mints rides in `:input.turn` too (persistInput does not touch `rest`).
  if (memCtx && layoutSeed && frozenInput === undefined) settleMemoryContext(memCtx, layoutSeed, rest, layoutLost, incomingStored);
  const wroteAhead = await persistInput(journal, runId, attemptEpoch, rest, frozenInput !== undefined, rawInputHash, actor, { ...(workKey ? { workKey } : {}), ...(workScope ? { workScope } : {}) }, origin, frozenInput === undefined ? memCtx : undefined, startedBy,
    memory && threadId ? { memory, threadId, incoming, alreadyStored: incomingStored, limits, ...(threadTitle !== undefined ? { title: threadTitle } : {}) } : undefined);
  // The run's limits were written with its birth and are read back by every entry (resolveProtections above).
  // WRITE-AHEAD user message (see writeAheadIncoming): journal `:input` first (the WAL), then memory —
  // a run that fails before its first token keeps the user's message visible in the thread.
  if (memory && threadId && !wroteAhead) await writeAheadIncoming(journal, memory, threadId, runId, attemptEpoch, incoming, incomingStored, limits);
  // (opt-in `taintScope: 'thread'`): if a prior turn on this thread was tainted, mark THIS
  // run tainted BEFORE the agent loop — the taint gate then fires for this run's side effects.
  // PHASE 3: `rest.messages` here is the FINAL visible context (memory + processors already applied)
  // exactly what the model sees, which is what content-window expiry must be judged against.
  await inheritThreadTaint(journal, runId, threadId, limits, { messages: rest.messages, memory: memory || undefined });

  // Phase 14: also merge in rich memory's updateWorkingMemory tool → durableTools wraps it (journaled).
  let effectiveTools = wmTool ? { ...tools, ...wmTool } : tools;
  if (procCtx && effectiveTools) effectiveTools = await applyToolProcessors(processors!, procCtx, effectiveTools, rest);

  // 8.8 Tool-schema compat (opt-in): provider-specific tool-schema transformation. PURE + BEFORE the model
  // call + BEFORE durableTools wraps it → doesn't touch the journal; argsHash is unaffected because the
  // tool still validates with its own schema (see applySchemaCompat).
  if (schemaCompat && effectiveTools) effectiveTools = await applySchemaCompat(schemaCompat, model, effectiveTools);

  const stepHookFailure: StepHookFailure = {};
  const options: any = {
    // AI SDK 7 defaults `allowSystemInMessages` to false and throws AI_InvalidPromptError when a
    // system message appears inside `messages`. Sensible for hand-written calls; wrong here. This
    // engine REPLAYS what happened: thread history loaded from memory, and any journalled message
    // list, is a record. Refusing to send back a system message we ourselves stored turns a faithful
    // replay into a hard failure. `...rest` follows, so a caller can still override this.
    allowSystemInMessages: true,
    ...rest,
    // §5.3 + Y1: exclusiveModelStep/stepTimeoutMs flow into withDurableModel as opt-in (identical to before if not provided).
    model: withDurableModel(model as LanguageModelV4, ctx,
      (exclusiveModelStep || timeouts?.modelStepMs) ? { exclusiveStep: exclusiveModelStep, stepTimeoutMs: timeouts?.modelStepMs } : undefined),
    stopWhen: composeStopWhen(runId, stopWhen, stepHookFailure),
  };
  if (effectiveTools) options.tools = durableTools(effectiveTools, ctx);
  // P2-step: per-step processor hooks (common per-step-processor parity, v1) — bridged to the AI SDK's own per-iteration
  // callbacks. Only set when a processor implements the hook (undefined = zero behavior change).
  if (procCtx && processors?.length) {
    const prep = composePrepareStep(processors as Processor[], procCtx);
    if (prep) options.prepareStep = prep;
    // The holder is read by the stop condition below: AI SDK 7 swallows a throw from onStepFinish,
    // so a processor that blocks a run only takes effect if WE notice and stop.
    const onStep = composeOnStepFinish(processors as Processor[], procCtx, stepHookFailure);
    if (onStep) setStepHook(options, onStep);
  }
  // Replay-disclosure (opt-in): the wrapper composes over whatever prepareStep exists (or none).
  if (replayDisclosure === 'explain') {
    options.prepareStep = withReplayDisclosure(options.prepareStep, ctx);
  }
  // The attempt note (always on): a call that succeeded after more than one attempt is told to the next step.
  options.prepareStep = withAttemptNote(options.prepareStep, ctx);

  // The caller's finish callback waits for the run's end: the model library calls it when the model is done, before the output
  // processors, and a run they refuse did not finish.
  const ownFinish = takeFinishCallback(options);
  let finished: { ev: any } | undefined;
  if (ownFinish) options.onFinish = (ev: any) => { finished = { ev }; };

  // D4-retry: generateText + finishError/suspend handling + the output-processor gate, wrapped in the
  // bounded retry-with-feedback ladder (see runGenerateWithRetryLadder above for the full contract —
  // includes the K1/W1 sentinel-to-error conversion and the 8.7 output-processor pass, byte-for-
  // byte unchanged for a run with no ProcessorRetry-throwing processor).
  const { result: ladderResult, interrupts, produced: processedProduced, changed: outputChanged } = await runGenerateWithRetryLadder(options, processors, procCtx, journal, runId, stepHookFailure);
  let result = ladderResult;

  // A run DELETED while its last step ran writes none of what follows (erasure-fence.ts): its turn's
  // messages land in the thread, outside the run, and its usage and metrics in the shared counters —
  // places the run's own clean-up (runDurable's settle) does not reach.
  if (interrupts.length === 0) await assertNotErased(journal, runId, erasure);

  // Memory: idempotent append on completion (not suspended) — resume/retry does NOT double-write.
  // TWO-PHASE MARKER (review finding A — see claimMemoryAppend/markMemoryAppendDone): if the pending
  // claim is STALE (crash/transient-error), the NEXT retry SELF-HEALS — with the old boolean-claim,
  // if append threw an error the marker stayed permanently 'claimed' and history was lost FOREVER.
  // DELIBERATELY NOT WRAPPED in try/catch: let the error propagate to the CALLER (runDurable rejects)
  // thanks to the pending marker, a legitimate retry with the SAME runId retries the append (see the
  // memory self-heal tests).
  let completedThread: Awaited<ReturnType<typeof completionThread>>;
  // STOPPED BEFORE THE ANSWER (the caller's own `stopWhen`, its last step's tool calls still to go on from): the run's ending only when
  // no other call goes on with it (outcome.ts `completeRunOnStore`).
  const stoppedBy = stoppedEarly((result as any).finishReason) ? admission.call : undefined;
  if (memory && threadId && interrupts.length === 0) {
    // PRODUCED only — `incoming` was already persisted pre-model by writeAheadIncoming (or was found
    // already stored by the tail-dedupe); re-appending it here would duplicate the turn.
    // F3 note (deliberate): under CONCURRENT turns on one thread, messages land in SEND order and
    // answers in COMPLETION order — the transcript reflects what actually happened, rather than the
    // old atomic-pair append that reordered reality into adjacent Q/A pairs.
    // The claim lives INSIDE appendCompletion now; claiming here as well made the inner one lose and
    // skip the append entirely — measured as 2 stored messages where 4 were expected.
    // The output processors' own messages when they ran (redaction/rewrite must reach the thread —
    // see the note at the end of the ladder), otherwise the SDK's, exactly as before.
    const produced = processedProduced ?? producedMessages(result);
    // A store-kept memory's turn goes into "complete" below (§3b P2); any other memory's is appended here.
    completedThread = await completionThread(memory, journal, runId, threadId, incoming, incomingStored, produced, limits, priorOutcome?.status === 'failed');
    if (!completedThread && !(stoppedBy && (await heldByAnotherCall(journal, runId, stoppedBy)))) await appendCompletion(memory, journal, runId, attemptEpoch, threadId, incoming, incomingStored, produced, limits);
  }

  if (interrupts.length === 0) {
    // ONE store transaction ("complete", B5-S2): the outcome over any 'failed' of an earlier attempt, the output this run
    // RETURNS (for every runner that scores it, scoring.ts runScoreSample: when an output processor changed it, the model
    // records no longer say what the caller got), and the ending's counts (usage, daily stats) once per run. Inside the
    // `interrupts.length === 0` branch, so a suspended run is not recorded as finished. A refused write throws.
    const returnedText = String((result as any).text ?? '');
    const wrote = await completeRunOnStore(journal, runId, attemptEpoch, { output: { text: returnedText, processed: outputChanged === true }, ...(completedThread ? { thread: completedThread } : {}), ...(stoppedBy ? { stoppedBy } : {}) });
    // Canceled during the last step (the model call, an output processor): the write says so, and so does the answer.
    if (endedByAnother(wrote)) await assertNotCanceled(journal, runId);
  }
  // (What it throws is its own, as in the model library.)
  if (ownFinish && finished) { try { await ownFinish(finished.ev); } catch { /* not the run's */ } }

  return Object.assign(result, { interrupts, ...(ctx.replayLog?.length ? { replayedToolCalls: ctx.replayLog } : {}) });
}

/** An agent configuration (model/tools/guard) — for resumeRun and studio embed. */
export interface ResumeAgentConfig {
  model: ModelInput;
  tools?: ToolSet;
  guard?: Guard;
  stopWhen?: unknown;
  replay?: 'strict' | 'lenient';
  /**
   * ResumeRun used to FORWARD
   * ONLY model/tools/guard/approvals — a resumed run silently LOST its entire protection config
   * (maxCostUsd/maxTokens ceilings, loopDetection, sideEffectDuplicates, taintedSideEffects all
   * reverted to defaults). The most dangerous shape of that hole: an approvals resume of a SUSPENDED
   * run — the human approves ONE call, and the continuation runs unguarded. Pass the SAME limits the
   * original run used.
   *
   * `limits` alone was not enough — resume also silently dropped `processors` (prompt-injection
   * tool-result redaction/flagging), `lock`, `timeouts`, `exclusiveModelStep`, `schemaCompat`, and
   * `toolPolicy`. The whole protection set must survive resume; pass the SAME config the original run used.
   */
  limits?: RunLimits;
  /** The run's step bound: replaces the recorded one (see RunDurableArgs.maxSteps). Raise it to continue a run its bound stopped. */
  maxSteps?: number;
  /** K5: resume must not silently drop the disclosure policy the original run used. */
  replayDisclosure?: 'explain' | 'silent';
  /** The developer's sentence for a repeat question (see question-text.ts); the default when absent or when it answers undefined. */
  questionText?: import('./question-text.js').QuestionTextHook;
  /** K5: kanal etiketi de resume'da düşmez (XID origin tutarlılığı). */
  channel?: string;
  processors?: Processor[];
  /**
   * `memory` was the next field in that same list, and it was the one that loses DATA rather than
   * protection. runDurable appends the finished turn only when `memory && threadId` are both present
   * and the run did not suspend, so a suspended turn skips the append by design — and a resume with no
   * memory attached never appends it either. The assistant's reply to an approved call is then gone
   * from the thread for good.
   *
   * Measured, same journal, same approval, one difference:
   *
   *   via resumeRun   → thread ['user']                                  the answer vanished
   *   via runDurable  → thread ['user','assistant','tool','assistant']   the turn is there
   *
   * The user asked for a charge, a human approved it, the charge went through, the assistant said so —
   * and the conversation remembers only the request. The next turn's model sees no charge and no
   * answer, which for a money-shaped tool is the setup for doing it again.
   *
   * `threadId` is recovered from `:input` below, so passing `memory` is enough; pass `resourceId` too
   * if the original run used resource-scope recall.
   */
  memory?: Memory;
  resourceId?: string;
  lock?: { owner: string; ttlMs: number };
  timeouts?: { modelStepMs?: number; toolMs?: number; claimTtlMs?: number };
  exclusiveModelStep?: { ttlMs?: number };
  schemaCompat?: boolean | ToolSchemaRuleLike[];
  toolPolicy?: 'strict' | 'strict-critical';
  /** FAZ-4 (critical profile): refuse a runId re-used with DIFFERENT content — the raw caller input
   *  Is fingerprinted at freeze time; a later call whose fingerprint differs gets
   *  RunInputMismatchError (409, no resumable). Exemption: approvals addressing a toolCallId whose
   *  Journal record is genuinely 'suspended' (the chat approval re-POST carries a grown history). */
  strictInput?: boolean;
  /** FAZ-4: append PII-free refusal records (`idem:conflict:*`) for busy/mismatch/swept conflicts — see idem-ledger.ts. */
  conflictLedger?: boolean;
  /** FAZ-7: 'require' makes the ledger append a PRECONDITION of the refusal — its failure propagates
   *  Instead of warning (never refuse unrecorded). Default 'best-effort'. Only meaningful with conflictLedger. */
  auditOnReject?: 'best-effort' | 'require';
  /** What a retention-swept runId's repeat does: 'reject' (the default, on every profile) refuses it with
   *  RunSweptError; 'ignore' runs a RAW id once more on purpose (an id derived from a workKey is always refused:
   *  a new workKey is new work). See run-tombstone.ts. */
  tombstonePolicy?: 'ignore' | 'reject';
  /** FAZ-4: opaque caller identity, bound into the frozen input FIRST-WINS — a different actor
   *  Re-driving the runId gets RunActorMismatchError. Absent on either side = no check (auth-less
   *  Profile has no protection here — documented, not silent). */
  actor?: string;
}

/**
 * Self-contained resume: reads the input (prompt/messages/system) from the journal, calls `runDurable`.
 * No need to pass the prompt again — only `runId` + agent config + approvals.
 */
/**
 * How resumeRun treats each of gnl's own run options. `satisfies Record<DurableOwnKey, …>` makes this
 * TOTAL: a new option added to RunDurableArgs does not compile until someone decides here whether a
 * resume carries it. The hand-written forward list this replaces dropped options silently three times
 * (lock, the protection set, agentName).
 */
type DurableOwnKey = Exclude<keyof RunDurableArgs, keyof GenerateTextOptions>;
const RESUME_POLICY = {
  journal: 'set', runId: 'set', approvals: 'set', limits: 'set', maxSteps: 'forward',
  threadId: 'from-input', resourceId: 'from-input', caller: 'set', agentName: 'from-input',
  workKey: 'from-input', workScope: 'from-input', // frozen in `:input`; the gates read them from there
  origin: 'from-input', // a resume is the host's call; the record keeps who supplied the input
  trustRecordedInput: 'forward',
  guard: 'forward', memory: 'forward', channel: 'forward', replay: 'forward', lock: 'forward',
  processors: 'forward', schemaCompat: 'forward', exclusiveModelStep: 'forward', toolPolicy: 'forward',
  timeouts: 'forward', strictInput: 'forward', conflictLedger: 'forward', tombstonePolicy: 'forward',
  actor: 'forward', auditOnReject: 'forward', replayDisclosure: 'forward', questionText: 'forward', replayCacheMaxBytes: 'forward',
  answerer: 'forward', approvers: 'forward',
} as const satisfies Record<DurableOwnKey, 'set' | 'forward' | 'from-input'>;

export async function resumeRun(
  runId: string,
  opts: ResumeAgentConfig & {
    journal: Journal;
    approvals?: Record<string, boolean>;
    /**
     * WHO is resuming (run-identity.ts). The run continues as its RECORDED owner; this only decides
     * whether the caller may: the owner, or staff (`STAFF`). Absent is `unknown` — refused on a user's
     * or staff's run. `resourceId` is the shorthand for a user.
     */
    caller?: Caller;
    resourceId?: string;
    /** WHO answers `approvals` (see RunDurableArgs.answerer). */
    answerer?: Answerer;
    /** Who may say yes to an approve question (see RunDurableArgs.approvers). */
    approvers?: Approvers;
  },
): Promise<DurableResult> {
  refuseUnknownNames('resumeRun', opts, RESUME_NAMES);
  refuseRunLimitNames('resumeRun: limits', opts.limits);
  assertStepBound('resumeRun', opts.maxSteps);
  // The run's record, rebuilt from its store rows (§9g.1 (1b)): its frozen input, thread, owner and agent.
  const recOwner = await runOwnerOf(opts.journal as never, runId);
  if (recOwner.state === 'unreadable') throw recOwner.error;
  const input = (recOwner.state === 'owned' ? recOwner.record : undefined) as { prompt?: unknown; messages?: unknown; system?: unknown; threadId?: string; resourceId?: string; agent?: string } | undefined;
  if (!input) {
    // A swept run has no input either — and says so as what it is (run-tombstone.ts), not as an unknown id.
    const sc = await scopeOf(opts.journal, 'resumeRun');
    const tomb = (await sc.store.owners.readRunTombstone({ ...sc.at, runId })) as Parameters<typeof sweptRunRefusal>[1] | undefined;
    if (tomb !== undefined) throw sweptRunRefusal(runId, tomb, isDerivedRunId(runId)).error;
    throw new Error(`@gnldev/durable: no recorded input for runId "${runId}" — cannot resume.`);
  }
  // …and the sibling of that refusal, which used to fall through it: the entry EXISTS but is a
  // workflow/batch IDENTITY record, so there is still no recorded input. Addressed rather than
  // silent — the refusal above says what is missing, this one says what the id actually is and
  // which door drives it (see identityOnlyInput).
  assertRunTarget(input, { kind: 'agent' }, runId);
  // `limits` is a runtime value the CLI/embed callers can't re-supply (it isn't part of AgentConfig).
  // The run's limits are its recorded ones (recorded-protections.ts): the entry below reads them from the run's
  // record, so a resume that passes none keeps its cost cap / loop / duplicate / taint gates. A host that passes
  // `limits` here names the run's limits from now on — they replace the recorded ones, and are recorded
  // (raise a limit and resume the run a limit stopped). Any other entry can only tighten.
  const given = opts as unknown as Record<string, unknown>;
  const forwarded: Record<string, unknown> = {};
  for (const [k, how] of Object.entries(RESUME_POLICY)) {
    if (how === 'forward' && given[k] !== undefined) forwarded[k] = given[k];
  }
  return runDurable({
    ...forwarded,
    runId,
    journal: opts.journal,
    model: opts.model,
    tools: opts.tools,
    approvals: opts.approvals,
    stopWhen: opts.stopWhen,
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(input.messages ? { messages: input.messages } : {}),
    ...(input.prompt ? { prompt: input.prompt } : {}),
    ...(input.system ? { system: input.system } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.agent ? { agentName: input.agent } : {}),
    // The run acts for the RECORD's owner (enterAgentRun); the caller is only checked against it.
    ...(opts.caller ? { caller: opts.caller } : {}),
    ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}),
  } as any);
}

/**
 * schemaCompat for one run — shared by runDurable and streamDurable. Every schema decision is made
 * in @gnldev/tool-schema; this only picks WHERE the rules run.
 *
 * A fallback chain shapes per CANDIDATE, at the moment one is chosen (`chainToolCompat`'s `shape` on
 * the wire), rather than once here for whichever model the proxy claims to be: providers disagree
 * (OpenAI's strict mode requires `additionalProperties: false`; Gemini rejects the keyword), so no
 * single shape serves a mixed chain. See setChainToolShaper. A plain model is shaped here, once.
 *
 * On both paths the tool keeps validating with its OWN schema. The two used to disagree: the plain
 * path replaced a zod inputSchema with an unvalidated `jsonSchema(js)` (invalid input reached
 * execute(), `.default()` never ran), and the chain path kept zod verbatim, which then refused the
 * `null` the OpenAI rule had just told the model to send for an optional field. Lazy import: if
 * unused, @gnldev/tool-schema is never loaded (keeps the durable core thin).
 */
async function applySchemaCompat(
  schemaCompat: true | ToolSchemaRuleLike[],
  model: unknown,
  tools: Record<string, any>,
): Promise<Record<string, any>> {
  const { applyToolCompat, chainToolCompat, defaultRules } = await importOptionalPeer<typeof import('@gnldev/tool-schema')>('@gnldev/tool-schema');
  const rules = schemaCompat === true ? defaultRules : schemaCompat;
  // One object owns both halves on the chain path: what each candidate is sent, and the validators
  // that read an invited null back through the record of what it was sent.
  const chain = chainToolCompat(tools, rules);
  if (setChainToolShaper(model, chain.shape)) return chain.tools;
  return applyToolCompat(tools, model, rules);
}

/**
 * The durable counterpart of `streamText` — model/tools are wrapped, input is journaled.
 * Memory + processor scope goes through the SAME helpers as runDurable (parity must not be broken);
 * the only difference: output processors are applied only to messages being persisted (streamed
 * deltas cannot be transformed).
 *
 * K1/W1 NOTE (B) — (b), READ THIS IF YOU CONSUME `fullStream` DIRECTLY: a
 * loop/maxToolCalls/duplicate/tainted BLOCK does NOT throw from the stream — the blocked/limit/suspend
 * SENTINEL (`__gnl_blocked`/`__gnl_limit_exceeded`) leaks into `fullStream` as an internal tool-result
 * part. This is DELIBERATE: @gnldev/server sse.ts / @gnldev/agui rely on it — they skip the sentinel part in
 * `fullStream` and, AFTER the stream ends, scan `steps` (`limitBreachFromSteps`/`blockedFromSteps`) to
 * emit ONE terminal `error` event. Surfacing the breach as a `{type:'error'}` fullStream part instead
 * would make those consumers emit a DOUBLE error event (the injected part + their post-scan), so it is
 * NOT done. (Asymmetry: maxCost/maxTokens DO throw from the stream flush — durable-model — so only the
 * tool-gate blocks are sentinel-only in `fullStream`.) As a DIRECT consumer you catch the breach in one
 * of THREE ways (recommended first):
 *   1. `await result.text` (or any other terminal result promise — content/response/toolCalls/…)
 * REJECTS with the TYPED error when a block/limit fired, mirroring runDurable's throw — a
 *      happy-path consumer cannot silently miss it. EXCEPTIONS that deliberately keep the sentinel
 *      contract and NEVER reject for a breach: `steps`, `finishReason`, `usage`, `request`, `warnings`
 *      and the streams (`fullStream`/`textStream`) — sse.ts/agui/studio post-scan `steps` and must not
 *      get a reject (see guardStreamTerminalPromises).
 *   2. Pass `onBlocked` (StreamDurableArgs / registry RunOptions): invoked once at stream finish with
 *      the RAW structured breach `{ kind, message, detail }` — ideal when you only read `fullStream`
 *      and never await a terminal promise.
 *   3. Manually call `streamFinishError(steps)` (exported here) with onFinish's `ev.steps` (or your
 *      accumulated step list) — returns the TYPED error to throw, `undefined` otherwise. This is what
 *      sse.ts/agui effectively do via `limitBreachFromSteps`/`blockedFromSteps`.
 * Prefer `runDurable` if you don't want to own any of this.
 */
// Declared, not inferred — same reason as createAgentTool: inference names a pnpm-internal
// provider-utils path in the emitted .d.ts (TS2742). `StreamTextResult` comes from `ai`, the peer we
// already require, so the published surface stays describable in terms we actually depend on.
/** FAZ-7: how long a streamed lock keeps self-renewing before TTL is allowed to reclaim it — the
 *  Abandonment bound (a dropped, never-drained stream holds the lock at most this long). */
const STREAM_LOCK_MAX_HOLD_MS = 60 * 60_000;

export async function streamDurable(args: StreamDurableArgs): Promise<StreamTextResult<any, any, any>> {
  assertJournalGuarantees(args.journal, 'streamDurable');
  refuseDurableArgNames('streamDurable', args);
  // R4: bu fonksiyon kapsam DIŞINDA kalmıştı — ve tam da korunması gereken kanal burası.
  // chat-adapter ve agui `gnl.stream` üzerinden buraya iniyor, runId doğrudan istemciden geliyor.
  // Doğrulamayı yalnız runDurable/resumeRun'a koymak, yorumun kendi vaadini ("unutulan hep
  // yüzeyler") tam da unutulan yüzeyde tutmamak demekti.
  // Held by the process for the RUN's life — runDurable's rule (process-liveness.ts `holdWhile`): a drain
  // waits for it and `pendingWork` lists it. The call returns at once with the stream; the unit ends when
  // the run's own stream has ended (`run.ended`: read to its end by the engine, whoever reads the caller's
  // copy), or with a refusal before it began. It used to end on the reader's callbacks (onFinish, onError,
  // onAbort): a reader that cancelled or never read fired none, and the run stayed "executing" for the
  // life of the process — a drain never finished and `gnl pending` listed a run nothing executed (R2-4).
  // Its claims and its hand name this process, as runDurable's do: another process sees that this call works on the run.
  await bindOwnLiveness(args.journal);
  const run: StreamRun = {};
  let handOut!: (r: Promise<StreamTextResult<any, any, any>>) => void;
  const handed = new Promise<StreamTextResult<any, any, any>>((r) => (handOut = r));
  void holdWhile(async () => {
    const started = streamDurableHeld(args, run);
    handOut(started);
    await started;
    await run.ended;
  }, { journal: args.journal, name: args.runId, what: 'the run is executing', call: run }).catch(() => undefined);
  return handed;
}

/** What streamDurable holds until: the run's own stream, read to its end by the engine (`driveRun`). */
interface StreamRun { ended?: Promise<void> }

/**
 * Reads the run's own copy of its stream to the end, so the run goes on to its end whatever its reader
 * does — reads it, cancels it, or never reads it (the reader gets a copy: the result tees its stream for
 * every reader, `fullStream`/`textStream`). Every callback of the run (onFinish, onError, onAbort) is
 * awaited inside the stream before it closes, so the end of this read is the end of the run's completion
 * too. A stream that BREAKS (cut by the provider, stopped by a limit its recorder threw) calls none of them: `broke` ends
 * the run with the error it broke with.
 */
async function driveRun(stream: AsyncIterable<unknown>, broke: (err: unknown) => Promise<void>): Promise<void> {
  try {
    for await (const _ of stream) { /* the run's progress, not its reader's */ }
  } catch (err) {
    try { await broke(err); } catch (e) { console.warn('@gnldev/durable: the ending of a run whose stream broke could not be recorded:', e); }
  }
}

async function streamDurableHeld(args: StreamDurableArgs, run: StreamRun): Promise<StreamTextResult<any, any, any>> {
  args = await normalizeEntryArgs(args);
  // Same refusal as runDurable — a compensated run never streams either.
  const beside = together(); // on one connection
  const compensated = settledLater(beside(() => assertNotCompensated(args.journal, args.runId))); // asked with the gates below, said first
  // P2-cancel: same terminal-refusal contract as compensation — a durably-canceled run never
  // (re)starts or resumes (the per-step mid-flight gate lives in durable-model.ts). Nor does a deleted
  // one (erasure-fence.ts); `erasure` is what this attempt compares against until its last write.
  const erasure = await beside(() => erasureBaseline(args.journal, parentOf(args)));
  const gates = settledLater(beside(() => Promise.all([assertNotCanceled(args.journal, args.runId), assertNotErased(args.journal, args.runId, erasure)])));
  await compensated;
  await gates;
  // Same reason as runDurableInner: the declared name leaves `rest` before `rest` becomes both the
  // frozen input and the `streamText` option bag.
  const { journal, runId, guard, approvals, answerer, approvers, memory, threadId, resourceId: _declaredResourceId, caller: declaredCaller, channel, agentName, workKey, workScope, replay, lock, processors, schemaCompat, limits: _givenLimits, maxSteps: _givenBound, exclusiveModelStep: _givenExclusive, replayCacheMaxBytes, toolPolicy: _givenToolPolicy, timeouts, strictInput, conflictLedger, tombstonePolicy, actor, auditOnReject, replayDisclosure: _givenDisclosure, questionText, model, tools, stopWhen: _givenStopWhen, onBlocked, origin, trustRecordedInput, ...rest } =
    args as StreamDurableArgs & Record<string, any>;
  // (a): opt-in run-lock — acquire BEFORE the setup work (reject a concurrent stream/run of the
  // same runId with RunBusyError). Released on stream finish/error (see the onFinish/onError wrappers).
  // FAZ-7: heartbeat parity with run() — see StreamDurableArgs.lock for the maxHoldMs bound.
  const lockHandle = lock ? await acquireRunLock(journal, runId, lock.owner, lock.ttlMs) : null;
  // FAZ-7 (backlog kapanışı): the streamed lock now SELF-RENEWS — with the bound the OLD design
  // refused it over: an ABANDONED stream (never drained, no abort — no exit callback ever fires)
  // would renew forever. The renewal is therefore HARD-CAPPED (STREAM_LOCK_MAX_HOLD_MS): past the
  // cap the beat stops and TTL reclaims, so abandonment costs a bounded hold, not eternity.
  // Deliberately NOT chunk-liveness-gated: a long tool call emits no chunks, and pausing renewal
  // there would hand the lock to a takeover MID-RUN — the exact double-execution this lock prevents.
  // Same discipline as runDurableGuarded's beat otherwise: ttl/2 interval, unref'd, in-flight renew
  // AWAITED before release. Every exit path releases through ONE function — K8 made structural.
  let hbInflight: Promise<unknown> = Promise.resolve();
  const hbStartedAt = Date.now();
  const hbMaxHold = (lock as { maxHoldMs?: number } | undefined)?.maxHoldMs ?? STREAM_LOCK_MAX_HOLD_MS;
  const hbTimer = lockHandle && lock
    ? setInterval(() => {
        if (Date.now() - hbStartedAt > hbMaxHold) {
          clearInterval(hbTimer!);
          // LOUD (K23): a legitimate stream outliving the cap loses renewal SILENTLY otherwise — the
          // later TTL takeover would then read as an unexplained double-execution.
          console.warn(
            `@gnldev/durable: stream lock for '${runId}' hit its renewal cap (${hbMaxHold}ms) — renewals stopped; ` +
            `TTL (${lock.ttlMs}ms) can now reclaim it. A stream legitimately running this long should raise lock.maxHoldMs.`,
          );
          return;
        }
        hbInflight = lockHandle.renew(lock.ttlMs).catch(() => false);
      }, Math.max(1, Math.floor(lock.ttlMs / 2)))
    : undefined;
  (hbTimer as { unref?: () => void } | undefined)?.unref?.();
  const releaseStreamLock = async (): Promise<void> => {
    if (!lockHandle) return;
    if (hbTimer) clearInterval(hbTimer);
    try { await hbInflight; } catch { /* a failed renew changes nothing about release */ }
    try { await lockHandle.release(); } catch { /* best-effort; TTL reclaims */ }
  };
  if (lock && !lockHandle) {
    if (conflictLedger) await recordIdemConflict(journal, { runId, code: 'run_busy', ...(actor ? { actor } : {}) }, auditOnReject ?? 'best-effort');
    throw new RunBusyError(runBusyMessage(`run '${runId}' is already streaming — it is locked by another process`), { runId, atLockAcquisition: true });
  }
  // (a): EVERYTHING after a successful acquire runs under a release-on-throw guard. The setup awaits
  // below (thread-ownership assert, runStarted, approvals, memory prep, persistInput...) can all
  // throw or reject, and each used to strand the just-acquired lock until TTL: a thread-mismatch
  // told the caller to fix the id with a 409 while run_busy blocked the CORRECT retry for the whole
  // TTL. TTL is the crash insurance, not the wiring for a known exit.
  let admitted = false;
  let admittedEpoch = 0;
  let ownWork = (_err: unknown): boolean => false;
  try {
    return await hearRunFailures((failed) => { ownWork = failed; return afterAcquire(); });
  } catch (err) {
    // THE RUN WAS ADMITTED AND FAILED in its setup, as runDurable records it: a direct call's for any failure, or the run would read
    // `running` with nobody on it. With an executor, or on a run that waits, only when the failure is the run's own (a processor
    // refused the input, or broke on it): for any other the executor gives the run back and starts it again, and the question stays.
    let wrote: string | undefined;
    try { if (admitted && admittedEpoch >= 1 && ((isRunFailure(err) && ownWork(err)) || ((classifyRunError(err) !== 'not-a-failure' || lostAttempt(err, runId)) && (await leftToNobody(journal, runId))))) wrote = await failRunOnStore(journal, runId, admittedEpoch, err, run); } finally { await releaseStreamLock(); }
    throw admitted && wrote !== 'failed' ? (await canceledInstead(journal, runId, err)) ?? err : err;
  }

  async function afterAcquire(): Promise<StreamTextResult<any, any, any>> {
  // ONE read of `:input`, shared with persistInput below — parity with runDurableInner. Read + asserted
  // BEFORE runStarted/resolveApprovals — see assertThreadOwnership's own doc (K2/K3 hardening).
  const { entry, frozenInput, caller, resourceId, identity, rawInputHash, startedBy, attemptEpoch, priorOutcome: admittedOver, born } = await admitAgentEntry(journal, runId, args, rest);
  admitted = true;
  admittedEpoch = attemptEpoch;
  await inheritDelegatorTaint(journal, runId, identity);
  // What the run is held to is what its record says (see runDurableInner).
  const { limits, toolPolicy, exclusiveModelStep, replayDisclosure, stopWhen, held } = await resolveProtections(journal, runId, args as Record<string | symbol, any>);
  // RESUME-GATE probe — the stream twin of runDurableInner's, and it matters MORE here: this is the
  // path chat/agui use, so an at-least-once redelivery of a finished turn arrives on this line.
  // Read BEFORE runStarted buries the verdict (see runResumeGates' "NOT on a run that already ENDED").
  // What the run WAS when this attempt entered it: the admission's own read, before its write-ahead `running` (read
  // after the admission, a failed run already says `running`, and the entry re-opened it). An entry the admission
  // did not write (asked only) reads the run's outcome as it stands.
  const priorOutcome = frozenInput === undefined ? undefined
    : admittedOver !== undefined ? (admittedOver === null ? undefined : { status: admittedOver }) : await readRunOutcome(journal, runId);
  const gateResume = priorOutcome?.status !== 'completed' && priorOutcome?.status !== 'canceled';
  // WRITE-AHEAD outcome — the stream twin of runDurableInner's. A stream abandoned mid-flight (the
  // process died, neither onFinish nor onError ran) reads 'running' instead of 'completed'. The
  // attempt's start, carried by every verdict this stream writes (outcome.ts `attemptStart`).
  // (The admission wrote this attempt's `running` and gave it its epoch, `attemptEpoch`: every ending below is fenced by it.)
  // AUDIT (approval first-class): SAME as runDurableInner — BEFORE ctx is set up (see resolveApprovals).
  // WHO answers: the door's reading of its principal, else what the declared `caller` stands for. Decided once and handed
  // down to a delegation's child run, which reads the same answer.
  const who = answerer ?? answererOfCaller(declaredCaller);
  const approvalGrants: Record<string, QuestionNeeds> = {};
  // The run's call rows, read once by the approvals' resolution and handed to the replay's snapshot below.
  const runCalls: RunCallsSeen = {};
  const resolvedApprovals = await resolveApprovals(journal, runId, approvals, {
    ...(actor ? { actor } : {}),
    answerer: who, ...(approvers ? { approvers } : {}),
    ...(startedBy !== undefined ? { startedBy } : {}), grantsOut: approvalGrants, requestHash: rawInputHash, runCallsOut: runCalls, born,
    // SAME probe as runDurableInner's, from the same helper — the mind-change rule cannot mean one
    // thing on the generate path and another on the path chat/agui actually use (bkz. hasRunProbe).
    hasRun: hasRunProbe(journal, runId, timeouts?.claimTtlMs),
  });
  // C2: on resume, load the replay snapshot (same as runDurableInner).
  // The run's settled call rows come with it, in one read (call-row.ts loadReplayCalls).
  // A run BORN by this entry has none (each is written under the run's row): not asked.
  const replayCache = born ? undefined : await loadReplayCache(journal, runId, { maxBytes: replayCacheMaxBytes });
  // Admitted (and so born) above: the primitives do not ask again (run-identity.ts `engineBorn`).
  const ctx: DurableCtx = engineBorn({ journal, runId, threadId, identity, channel, guard, approvals: resolvedApprovals, approvalGrants, answerer: who, replay, limits, toolPolicy, blockedAsSentinel: true, questionText, toolTimeoutMs: timeouts?.toolMs, claimTtlMs: timeouts?.claimTtlMs, toolResultProcessors: processors, replayCache, replayCalls: await loadReplayCalls(journal, runId, replayCache, runCalls.rows), replayLog: [], attemptLog: [], erasure, ...(priorOutcome?.status === 'completed' ? { replaysCompletedRun: true } : {}), ...(priorOutcome?.status === 'running' ? { replaysUnendedRun: true } : {}) });
  const toolAttempts = attemptFeed(ctx);
  const procCtx = processors?.length ? createProcessorCtx(journal, runId) : undefined;

  // Memory: load thread history + inject into system (BEFORE persistInput → replayable).
  let incoming: any[] = [];
  let wmTool: Record<string, any> | undefined;
  let incomingStored = false; // retry dedupe — see prepareMemoryContext/writeAheadIncoming
  let memCtx: MemoryContextRecord | undefined; // ':memctx' provenance — parity with runDurableInner
  let layoutSeed: LayoutSeed | undefined; // parity with runDurableInner
  let layoutLost = false;
  let historyCount = 0;
  // runDurableInner ile parite: benimsenen thread sahibi `:input`'a yazılır.
  let adoptedResourceId: string | undefined;
  let threadTitle: string | undefined; // `:cut` from the input chain's view — see prepareMemoryContext
  let loadedHistory: any[] = []; // parity with runDurableInner — the dedupe's second witness
  if (threadId) warnThreadIgnored(threadId, memory); // parity with runDurableInner
  if (memory && threadId) {
    ({ incoming, wmTool, alreadyStored: incomingStored, provenance: memCtx, historyCount, adoptedResourceId, layoutSeed, title: threadTitle } = await prepareMemoryContext(memory, threadId, resourceId, rest, makeEchoView(processors, journal, runId), { runId, requestRootId: requestOfArgs(args) ?? runId }));
    loadedHistory = Array.isArray(rest.messages) ? rest.messages.slice(0, historyCount) : [];
    // Keys taken BEFORE the chain: a processor may rewrite a row in place (see LayoutSeed.keys).
    if (layoutSeed && processors?.length && frozenInput === undefined) layoutSeed.keys = layoutSeed.history.map(rowKey);
    // F4: same-runId re-entry with interleaved turns — parity with runDurableInner.
    incomingStored = await dropIncomingIfAppendedEarlier(journal, memory, threadId, runId, rest, incoming, incomingStored);
  }

  // REDACTION: post-processor incoming — parity with runDurableInner (see trackIncomingBoundary).
  const trackIncoming = memory && threadId && !incomingStored ? incomingSpan(rest, historyCount) : undefined;
  // `frozenInput` was already read (and its thread ownership asserted) above, before runStarted.
  const span = procCtx || frozenInput !== undefined
    ? await applyInputProcessors(processors ?? [], procCtx, journal, runId, frozenInput, threadId, rest, trackIncoming, gateResume)
    : trackIncoming;
  if ((procCtx || frozenInput !== undefined) && span !== undefined) {
    // Parity with runDurableInner, loss reporting included — a silent question loss must not depend
    // on which entry point the caller happened to use.
    const rec = reconcileProcessedIncoming(rest, span, incoming, loadedHistory);
    incoming = rec.incoming;
    incomingStored = rec.alreadyStored;
    if (rec.lost) { layoutLost = true; reportIncomingLoss(runId, threadId!, memCtx, rec.lost); }
    else if (memCtx) {
      memCtx.incomingCount = rec.trailing;
      if (rec.chainAppended) memCtx.chainAppended = rec.chainAppended;
      if (rec.chainInserted) memCtx.chainInserted = rec.chainInserted;
      if (rec.dedupedByShape) memCtx.incomingDedupedByShape = true;
    }
  }

  // SAHİP: beyan edilen ya da BENİMSENEN. Özne verilmediğinde bellek zaten thread'in sahibini
  // benimsiyor (prepareMemoryContext) — ama `:input`'a ham değer yazılıyordu, yani koşum bellekte
  // Ayşe'nin, journal'da SAHİPSİZ oluyordu. Sahipsizlik kalıcıdır (`:input` ilk yazan kazanır) ve
  // sahipsiz bir koşumda `ownershipDenied` sessiz geçer: sonradan gelen bir çağrı kendi öznesini
  // beyan edip cevabı kurbanın thread'ine yazdırabiliyordu. Belleğin okuduğu sahiple journal'ın
  // yazdığı sahip AYNI olmalı, yoksa iki farklı gerçeklik olur ve kapı yanlış olanı okur.
  // The layout is computed against `rest` AFTER the chain — the very value persistInput freezes — and
  // BEFORE it, so the attempt token it mints rides in `:input.turn` too (persistInput does not touch `rest`).
  if (memCtx && layoutSeed && frozenInput === undefined) settleMemoryContext(memCtx, layoutSeed, rest, layoutLost, incomingStored);
  const wroteAhead = await persistInput(journal, runId, attemptEpoch, rest, frozenInput !== undefined, rawInputHash, actor, { ...(workKey ? { workKey } : {}), ...(workScope ? { workScope } : {}) }, origin, frozenInput === undefined ? memCtx : undefined, startedBy,
    memory && threadId ? { memory, threadId, incoming, alreadyStored: incomingStored, limits, ...(threadTitle !== undefined ? { title: threadTitle } : {}) } : undefined);
  // WRITE-AHEAD user message (parity with runDurableInner — see writeAheadIncoming). Pre-model, so a
  // memory failure rejects gnl.stream() itself (a clean JSON error) instead of surfacing mid-SSE.
  if (memory && threadId && !wroteAhead) await writeAheadIncoming(journal, memory, threadId, runId, attemptEpoch, incoming, incomingStored, limits);
  // Same run-start thread-taint inheritance as runDurableInner (opt-in; parity).
  // PHASE 3: same content-window visibility input as runDurableInner (parity).
  await inheritThreadTaint(journal, runId, threadId, limits, { messages: rest.messages, memory: memory || undefined });

  let effectiveTools = wmTool ? { ...tools, ...wmTool } : tools;
  if (procCtx && effectiveTools) effectiveTools = await applyToolProcessors(processors!, procCtx, effectiveTools, rest);

  // 8.8 Tool-schema compat (opt-in): see runDurableInner — pure, before the model call + before durableTools.
  if (schemaCompat && effectiveTools) effectiveTools = await applySchemaCompat(schemaCompat, model, effectiveTools);

  const stepHookFailure: StepHookFailure = {};
  const options: any = {
    // Same reason as runDurableInner: a replay must be able to send back what it recorded.
    allowSystemInMessages: true,
    ...rest,
    // §5.3 + Y1: SAME opt-in flow as runDurableInner (see the note there).
    model: withDurableModel(model as LanguageModelV4, ctx,
      (exclusiveModelStep || timeouts?.modelStepMs) ? { exclusiveStep: exclusiveModelStep, stepTimeoutMs: timeouts?.modelStepMs } : undefined),
    stopWhen: composeStopWhen(runId, stopWhen, stepHookFailure),
  };
  if (effectiveTools) options.tools = durableTools(effectiveTools, ctx);
  // P2-step: SAME per-step hook bridging as runDurableInner (parity contract — see the note there).
  // streamText supports the same prepareStep/onStepFinish surface; onFinish wrapping below is untouched.
  if (procCtx && processors?.length) {
    const prep = composePrepareStep(processors as Processor[], procCtx);
    if (prep) options.prepareStep = prep;
    // The holder is read by the stop condition below: AI SDK 7 swallows a throw from onStepFinish,
    // so a processor that blocks a run only takes effect if WE notice and stop.
    const onStep = composeOnStepFinish(processors as Processor[], procCtx, stepHookFailure);
    // Not on the step a provider broke half way once the run is known canceled: runDurable has no such step.
    if (onStep) setStepHook(options, async (step: any) => { if (!canceled) await onStep(step); });
  }
  // Replay-disclosure (opt-in): the wrapper composes over whatever prepareStep exists (or none).
  if (replayDisclosure === 'explain') {
    options.prepareStep = withReplayDisclosure(options.prepareStep, ctx);
  }
  // The attempt note (always on): a call that succeeded after more than one attempt is told to the next step.
  options.prepareStep = withAttemptNote(options.prepareStep, ctx);
  // Stream finish: output processors + idempotent memory append (marker; stream/non-stream do not
  // double-write, replay-safe). AN OUTPUT PROCESSOR THAT THROWS FAILS THE RUN, as runDurable: nothing goes to the
  // thread, the promises reject with its error and the stream ends with it. The live parts are out by then — use an
  // input processor for moderation in streaming.
  // SUSPEND PARITY (audit): IF the run IS SUSPENDED (suspend/limit/block sentinel), completion side
  // effects are NOT processed — same principle as runDurableInner. The old behavior wrote the half
  // conversation to memory and locked the marker → once resume completed, the FINAL answer never made
  // it into memory at all.
  // ONE processOutput pass per turn, shared by the two things that need it: the memory append (in
  // onFinish) and the caller-facing terminal promises (`result.text` / `result.response`, masked in
  // the Proxy below). Memoised SYNCHRONOUSLY on first call, so whichever arrives first computes and
  // the other awaits the same promise — the hook keeps its once-per-turn contract either way.
  //
  // WHY the caller-facing half cannot simply read a value onFinish left behind: measured, the SDK
  // resolves `steps`/`text`/`response` BEFORE our onFinish body finishes (an async processor is still
  // running when they settle). A getter that read a variable set at the end of onFinish would see
  // `undefined` and fall back to raw — non-deterministically. And a getter that WAITED for onFinish
  // would add exactly the "dependence on our own callbacks firing" hang path guardStreamTerminalPromises
  // was written to avoid. The lazy view here is the way out: if onFinish never runs, the getter
  // computes the pass itself from the result's own promises.
  let outputPass: Promise<ProcessorOutput | undefined> | undefined;
  let outputChanged = false;
  const outputProcessed = (view: () => Promise<any>): Promise<ProcessorOutput | undefined> => {
    outputPass ??= (async () => {
      if (!procCtx) return undefined;
      const ev = await view();
      // SUSPEND PARITY with runDurableInner: a suspended/blocked turn is not a finished output, so
      // the chain does not run on it (and the caller gets the raw value, as it does today).
      const stepsArr: any[] = ev?.steps ?? [];
      if (stepsArr.some(stepStopsRun)) return undefined;
      const changedBy = outputWatch(ev?.text, producedMessages(ev));
      let pout: ProcessorOutput = { text: ev?.text ?? '', messages: producedMessages(ev), result: ev };
      for (const p of processors as Processor[]) {
        if (p.processOutput) pout = await p.processOutput(pout, procCtx);
      }
      outputChanged = changedBy(pout);
      return pout;
    })();
    outputPass.catch(() => { /* told to whoever awaits it */ });
    return outputPass;
  };

  let endingSettled!: { resolve: () => void; reject: (e: unknown) => void };
  const endingWritten = new Promise<void>((resolve, reject) => { endingSettled = { resolve, reject }; });
  endingWritten.catch(() => { /* read by the executor (`__gnlEnding`) and by a direct caller's terminal promises */ });
  // Whether the stream's finish callback ran: only then is there an ending to wait for (an errored stream has none).
  let finishStarted = false;
  // THE CANCEL this stream ends with (runDurableHeld's rule): found by one of its steps, or by its ending's write.
  let canceled: RunCanceledError | undefined;
  let toldCanceled = false;
  // THE ERROR this stream ended with, of a run nobody canceled: given to `onError`, sent as the stream's `error` part.
  let failure: { error: unknown } | undefined;
  // Whether how the run ended is settled, before the stream itself has closed (`RunEndingGate.promises`).
  let concluded = false;
  let unrecorded: { error: unknown } | undefined; // the store's refusal of a failure told through `onError`
  let conclude!: () => void;
  // Ends the run whose stream broke with no callback of the model library's (`driveRun`).
  let streamBroke!: (err: unknown) => Promise<void>;
  const conclusion = new Promise<void>((resolve) => { conclude = () => { concluded = true; resolve(); }; });
  {
    // Set by the onError wrapper below; also derived from the finish event itself, because some
    // providers surface a mid-stream failure only as finishReason:'error' without an error part.
    let streamFailed = false;
    let failureRecorded = false;
    // Released by a draining process (process-liveness.ts): the run is neither finished nor failed —
    // another process continues it, so nothing of its completion is written here.
    let drained = false;
    const prevOnFinish = takeFinishCallback(options);
    const prevOnError = options.onError;
    /** The caller's `onError`, given the run's cancel: once, whatever found it, and never a second error beside it. */
    const tellCanceled = async () => {
      if (toldCanceled) return;
      toldCanceled = true;
      conclude();
      if (prevOnError) await prevOnError({ error: canceled });
    };
    // HOW AN ATTEMPT OF THIS STREAM ENDS, the one order for every way it does: the write of its ending, the run's lock given back
    // whether or not the store took that write (kept, it refused every retry with RunBusyError until its time ran out), and
    // what was written into a run deleted meanwhile deleted again (erasure-fence.ts; the stream has already been delivered).
    // A write the store refused is handed back, to be told after all of it.
    const endAttempt = async (write?: () => Promise<string | undefined>): Promise<{ wrote?: string; refused?: { error: unknown } }> => {
      const out: { wrote?: string; refused?: { error: unknown } } = {};
      if (write) { try { out.wrote = await write(); } catch (err) { out.refused = { error: err }; } }
      await releaseStreamLock();
      try { await settleErasedRun(journal, runId, erasure, appendsOf({ memory, threadId })); } catch (err) {
        console.warn(`@gnldev/durable: '${runId}' was deleted while it streamed, and what it wrote since could not be deleted again:`, err);
      }
      return out;
    };
    options.onFinish = async (ev: any) => {
      // THE ENDING'S WRITE, told to the executor that drives this stream (detached.ts `__gnlEnding`): it publishes the
      // run's `completed` only once this write is in the store, and a write the store refused fails it too.
      // The error is NOT thrown back into the model library's callback: from there it may escape the stream as an
      // unhandled rejection, by timing, instead of reaching the caller. It is told through `endingWritten`: to the
      // executor (`__gnlEnding`) and to a direct caller's terminal promises (guardStreamTerminalPromises' `ending`).
      finishStarted = true;
      try { await finishStream(ev); endingSettled.resolve(); } catch (e) { endingSettled.reject(e); }
    };
    const finishStream = async (ev: any) => {
      if (drained) { await releaseStreamLock(); conclude(); return; } // `onError` was given the RunDrainedError
      // THE RUN IS KNOWN TO BE CANCELED (one of its steps found it): what it had produced is no output. As runDurable,
      // whose call has thrown by here: no output processor runs on it, and none of it goes to the thread, processed or
      // not. It stays in the run's records. The cancel wrote the ending.
      if (canceled) {
        await endAttempt();
        await tellCanceled();
        throw canceled;
      }
      const stepsArr: any[] = ev?.steps ?? [];
      // (b): visibility callback — a block/limit sentinel at stream finish → hand the caller
      // the RAW structured breach. Advisory: a throw is swallowed with a console.warn (same policy as
      // the memory-finalization warn below) — it must never break the stream or mask the typed error
      // the terminal promises reject with.
      if (onBlocked) {
        const breach = streamBreachFromSteps(stepsArr);
        if (breach) {
          try { await onBlocked(breach); } catch (err) {
            console.warn(`@gnldev/durable: '${runId}' onBlocked callback threw — swallowed (advisory callback):`, err);
          }
        }
      }
      // A STEP HOOK OF A PROCESSOR THREW: the model library swallows it (composeOnStepFinish) and the loop only stopped. Raised
      // before the sentinels are read, as in runDurable's ladder: the hook asked for the run to stop.
      if (stepHookFailure.error !== undefined) failure ??= { error: stepHookFailure.error };
      const pending = failure === undefined && stepsArr.some(stepStopsRun);
      // Parity with runDurableInner: a run DELETED while its last step streamed writes none of its
      // completion — not its messages into the thread, not its usage or metrics (erasure-fence.ts). A
      // read that FAILS is not "not deleted" either: as runDurableInner's throw does, it writes none of
      // the completion and the run fails with it (it was read as "not deleted", and the turn's messages
      // went into a thread the deletion may just have taken). The settle below reads again.
      let erased = false;
      let ending: (() => Promise<string | undefined>) | undefined; // the write of this attempt's ending, none for a run that waits or is gone
      if (!pending) {
        try { erased = await runErasedSince(journal, runId, erasure); } catch (err) {
          console.warn(`@gnldev/durable: '${runId}' could not read whether it was deleted while it streamed, so its completion was not written (no messages, usage or metrics) and it is recorded failed:`, err);
          failure ??= { error: err ?? new Error('fence read failed') };
        }
      }
      // A FAILURE TOLD ONLY AS THE FINISH REASON is a failure like one with an error part: the stream ends with an error
      // and the promises reject with it (`RunEndingGate.failure`).
      // finishReasonText, NOT ===: AI SDK 7 made finishReason an object ({unified, raw}), so the
      // string comparison is permanently false and a failed stream is journaled as a SUCCESS —
      // the worst possible lie for a durability engine to tell.
      const endedInError = streamFailed || finishReasonText(ev?.finishReason) === 'error'
        || stepsArr.some((st: any) => finishReasonText(st?.finishReason) === 'error');
      if (!pending && !erased && endedInError) failure ??= { error: new RunUnfinishedError(runId, Math.max(stepsArr.length - 1, 0), undefined, 'error') };
      // The output this stream RETURNS, written by its "complete" below (I:27): what `await result.text` answers
      // (maskTerminal reads the same pass). A ProcessorRetry fails the run too — the caller has seen the turn, so it is
      // not streamed again: runDurable is the entry for a processor that needs retry-with-feedback.
      let processed: ProcessorOutput | undefined;
      if (!pending && !erased && failure === undefined) {
        try { processed = await outputProcessed(async () => ev); } catch (err) { failure = { error: err }; }
      }
      if (!pending && !erased && failure === undefined) {
        const returnedText = String((processed ? processed.text : ev?.text) ?? '');
        const stoppedBy = stoppedEarly(ev?.finishReason) ? run : undefined; // (runDurableInner's rule)
        let streamThread: Awaited<ReturnType<typeof completionThread>>;
        try {
          if (memory && threadId) {
            // TWO-PHASE MARKER — SAME pattern/parity as runDurableInner (see claimMemoryAppend).
            // Here INSIDE a try/catch (below) → if append throws, the marker stays 'pending': the
            // NEXT resume/retry (SAME runId) self-heals after the TTL; on this turn the error is
            // made VISIBLE via console.warn but the stream is NOT BROKEN (streamText's own contract).
            // PRODUCED only — `incoming` went in pre-model via writeAheadIncoming. Shared with
            // runDurableInner so the two paths cannot drift.
            const produced = processed ? processed.messages : producedMessages(ev);
            streamThread = await completionThread(memory, journal, runId, threadId, incoming, incomingStored, produced, limits, priorOutcome?.status === 'failed');
            if (!streamThread && !(stoppedBy && (await heldByAnotherCall(journal, runId, stoppedBy)))) await appendCompletion(memory, journal, runId, attemptEpoch, threadId, incoming, incomingStored, produced, limits);
          }
        } catch (err) {
          // NO silent swallowing (audit): history could not be written for this run — surface it, don't break the stream.
          console.warn(`@gnldev/durable: '${runId}' stream memory finalization failed — conversation history may be incomplete:`, err);
        }
        // ONE store transaction (B5-S2): "complete" with the returned output, the turn's messages and the ending's counts.
        ending = () => completeRunOnStore(journal, runId, attemptEpoch, { output: { text: returnedText, processed: outputChanged }, ...(streamThread ? { thread: streamThread } : {}), ...(stoppedBy ? { stoppedBy } : {}) });
      } else if (failure !== undefined && !failureRecorded && !erased) {
        // A FAILED TURN SAVES NOTHING TO THE THREAD but the question, stored before the model ran: the same run again
        // brings its answer, once.
        const { error } = failure;
        ending = async () => { const w = await failRunOnStore(journal, runId, attemptEpoch, error, run); return w === 'yielded' ? 'ended' : w; };
      }
      // STOPPED BY A LIMIT, or by a call whose retries are used up: nothing continues this run by itself, so it failed, as
      // runDurable records it. Its steps still tell it to who reads them, and `onFinish` is called (the post-scan contract).
      const stop = pending ? stoppedForGood(stepsArr) : undefined;
      if (stop) ending = () => failRunOnStore(journal, runId, attemptEpoch, stop, run);
      const { wrote, refused } = await endAttempt(ending);
      if (refused) {
        // The run ends failed for its caller: `onError` is given what it ended with, once.
        if (!streamFailed && prevOnError) await prevOnError({ error: refused.error });
        throw refused.error;
      }
      // A CANCELED RUN DOES NOT FINISH (runDurableHeld's rule): its text may be out already, its end is the cancel. The
      // caller's `onError` is given it, never its `onFinish`. A run that waits wrote no ending that could tell: asked.
      if (!erased && (pending || (wrote !== undefined && endedByAnother(wrote)))) {
        try { await assertNotCanceled(journal, runId); } catch (e) { if (!(e instanceof RunCanceledError)) throw e; canceled = e; }
      }
      if (canceled) {
        await tellCanceled();
        throw canceled;
      }
      conclude();
      // A FAILED RUN DOES NOT FINISH either: the caller's `onError` is given its error, once.
      if (failure !== undefined) { if (!streamFailed && prevOnError) await prevOnError({ error: failure.error }); return; }
      if (prevOnFinish) await prevOnFinish(ev);
    };
    // (a): also release on a stream error (onFinish may not fire on the error path). release()
    // is idempotent, so a later onFinish release is harmless. A reader that goes away is no abandonment of
    // the run: the engine reads the run's stream to its end (`driveRun`), so one of these fires.
    // Previously wrapped ONLY when a lock existed, so an unlocked stream that failed recorded nothing
    // and read back as 'completed'. Now always wrapped; the release stays conditional.
    options.onError = async (ev: any) => {
      const err = (ev as { error?: unknown })?.error ?? ev;
      streamFailed = true; // onFinish still fires after an error — it must not record a success over this
      if (err instanceof RunDrainedError) drained = true;
      const { wrote, refused } = await endAttempt(isRunFailure(err) || lostAttempt(err, runId) ? () => failRunOnStore(journal, runId, attemptEpoch, err, run) : undefined);
      unrecorded = refused; // the finish callback, when one comes, writes it again; else the promises tell it
      if (refused) console.warn(`@gnldev/durable: the failure of '${runId}' could not be recorded:`, refused.error);
      if (wrote !== 'failed') canceled ??= await canceledInstead(journal, runId, err);
      if (canceled) return tellCanceled();
      failure ??= { error: err };
      if (wrote === 'failed') { failureRecorded = true; conclude(); } // recorded; else the finish callback, or the stream's end, settles it
      if (prevOnError) await prevOnError(ev);
    };
    /** Stopped from outside: this attempt writes no ending of its own, only the one another call of the run left to it. */
    const endStopped = async () => {
      const { refused } = await endAttempt(async () => { await leaveRunOnStore(journal, runId, run); return undefined; });
      if (refused) console.warn(`@gnldev/durable: how '${runId}' ended could not be recorded:`, refused.error);
    };
    streamBroke = async (err) => {
      if (finishStarted || streamFailed) return; // told by its callback
      // Stopped from outside (the caller's signal, a process shutting down, whose run another continues): no failure of the run.
      if (options.abortSignal?.aborted !== true && !isDraining()) { await options.onError({ error: err }); return; }
      await endStopped();
      canceled ??= await canceledInstead(journal, runId, undefined);
      if (canceled) await tellCanceled();
      conclude();
    };
    // (a): release on ABORT too — AI SDK 7 fires `onAbort` (NOT onFinish/onError) when the caller's
    // AbortSignal trips mid-stream, so "TTL reclaims on abandonment" was covering a path that is not
    // abandonment at all. With the chat route's default lock + forwarded request signal, "user hit
    // stop / closed the tab" was the COMMON path that stranded the lock: the very next regenerate
    // derives the SAME runId and ate 409 run_busy until the TTL expired.
    const prevOnAbort = (options as any).onAbort;
    (options as any).onAbort = async (ev: any) => {
      await endStopped();
      canceled ??= await canceledInstead(journal, runId, undefined);
      if (canceled) await tellCanceled(); // what the stream ends with; `onAbort` says the caller's signal fired
      conclude();
      if (prevOnAbort) await prevOnAbort(ev);
    };
  }
  let rawStream: any;
  // OUTPUT-PROCESSOR PARITY WITH runDurable. Measured before this existed, with the same redactor
  // installed on both entry points:
  //     runDurable    → result.text  'cevap: [MASKED_EMAIL]'
  //     streamDurable → result.text  'cevap: gizli@ornek.com'     ← RAW
  // Only the messages heading for MEMORY were processed here; everything handed back to the caller
  // was the model's own output. So the caller who uses the stream for its durability and then reads
  // `await result.text` (log it, store it, return it from an HTTP handler) received exactly what an
  // output processor exists to prevent — and the same code under runDurable did not. That asymmetry
  // is the leak; this closes it.
  //
  // SCOPE, stated plainly: `text` and `response.messages` are the `{text, messages}` VIEW the
  // processOutput contract is written in, and they are all that is masked — same line runDurable
  // draws (see the KNOWN RESIDUAL note there). `textStream`/`fullStream` are NOT masked and cannot
  // be: the deltas were already flushed to the client before the turn ended, and a chunk-wise
  // transform is not derivable from a whole-turn hook (a value can straddle two deltas; a
  // summarising processor has no per-chunk meaning at all). So on the stream path an output
  // processor governs what is PERSISTED and what the terminal promises return — not what the client
  // already saw byte-by-byte. Use an INPUT processor, or runDurable, if the delta stream itself must
  // never carry it.
  const maskTerminal: TerminalMask = async (prop, value, steps) => {
    if (prop !== 'text' && prop !== 'response' && prop !== 'responseMessages' && !(prop === 'output' && typeof value === 'string')) return value;
    // A chain that threw rejects the promise with its error (the run failed with it): the raw value is never the answer.
    const pout = await outputProcessed(async () => ({
      text: await Promise.resolve(Reflect.get(rawStream, 'text', rawStream)).catch(() => ''),
      steps,
      response: await Promise.resolve(Reflect.get(rawStream, 'response', rawStream)).catch(() => undefined),
    }));
    if (!pout) return value; // no processors, or a suspended/blocked turn — unchanged
    if (prop === 'text' || prop === 'output') return typeof pout.text === 'string' ? pout.text : value;
    if (prop === 'responseMessages') return messagesProcessed(value, steps, pout.messages);
    return value && typeof value === 'object' ? { ...(value as any), messages: pout.messages } : value;
  };

  // (b): wrap the result so the terminal promises (result.text & friends) REJECT with the
  // typed streamFinishError when a block/limit sentinel fired — see guardStreamTerminalPromises.
  // A synchronous streamText throw is released by afterAcquire's caller-side catch above.
  rawStream = streamText(options);
  // The run's own reader, taken before the caller gets its copy: the run reaches its end — and its
  // callbacks fire — whether the caller reads, cancels, or never reads (streamDurable holds until then).
  run.ended = driveRun(rawStream.fullStream, streamBroke);
  // A terminal promise waits for the run's own reader to end (its finish callback has then run), then for the ending's
  // write when the stream finished: a refused write rejects it with the store's error.
  // A canceled run whose stream had no finish callback (it failed before a step, it was aborted) ends with its cancel too.
  const endingOfRun: RunEndingGate = {
    recorded: async () => { await run.ended?.catch(() => {}); if (finishStarted) await endingWritten; if (canceled) throw canceled; },
    canceled: () => canceled,
    failure: () => failure,
    promises: async () => {
      const recorded = endingAnswer(endingOfRun.recorded);
      await Promise.race([conclusion, recorded]);
      if (canceled) return { error: canceled };
      const refused = concluded ? undefined : await recorded;
      return refused === undefined ? unrecorded ?? failure : { error: refused };
    },
  };
  const guarded = guardStreamTerminalPromises(rawStream, procCtx ? maskTerminal : undefined, endingOfRun);
  // FAZ-7: the replay signal HTTP layers asked for (X-Gnl-Idempotency-Status) — true when this runId
  // had frozen input before this call (a resume/replay), false on a fresh run. A plain property on
  // the result; the proxy forwards reads/writes to the target.
  (guarded as unknown as { __gnlPriorRun?: boolean }).__gnlPriorRun = frozenInput !== undefined;
  // K28 kapanışı: zarf STREAM yüzeyinde de çıkar. LAZY getter — tool replay'leri stream TÜKETİLİRKEN
  // olur, dönüş anında liste boştur; finish'ten sonra okuyan (server'ın done-frame'i, onFinish
  // tüketicileri) dolu listeyi görür. Proxy get'i hedefe iletir; own-property getter önce gelir.
  Object.defineProperty(guarded, 'replayedToolCalls', {
    get: () => (ctx.replayLog?.length ? ctx.replayLog : undefined),
    enumerable: false, configurable: true,
  });
  // The run's tool attempts for the executor that drives this stream (detached.ts writes them as `tool-attempt`).
  Object.defineProperty(guarded, '__gnlToolAttempts', { value: toolAttempts, enumerable: false, configurable: true });
  // The ending's write of a stream that finished (onFinish): settled once it is in the store, rejected when the store refused it.
  Object.defineProperty(guarded, '__gnlEnding', { value: endingWritten, enumerable: false, configurable: true });
  return guarded;
  } // afterAcquire — post-acquire body under the release-on-throw guard
}

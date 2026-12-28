// @gnldev/durable — an exactly-once + deterministic-replay layer for Vercel AI SDK agents.
// Drop-in: generateText -> runDurable. Composable: withDurableModel + durableTools.

export { InMemoryJournal, JOURNAL_GUARANTEES, missingGuarantees, assertJournalGuarantees, type JournalGuarantee, assertThreadId, summarizeRun, claim, runKeys, deriveRunStatus, nestedAgentRunId, listRunsArray, asReaderJournal, runIdOfKey, outcomeStatusOf, runRecordOf, isRunRecorded } from './journal.js';
export { isRunCursor, pageRunsFromArray, type RunOrder } from './run-cursor.js';
// H13 — journal format versioning: an API that keeps old records readable across SDK-major transitions.
export { JOURNAL_FORMAT_VERSION, JournalFormatError, registerFormatUpgrade, stampFormat, upgradeFormat, isVersionedKey } from './format.js';
export { acquireRunLock } from './run-lock.js';
export type { RunLock } from './run-lock.js';
export { reconstructState, forkRun, beginFork, settleModelContent, modelStepFinishReason, listWorkflowRunRows, cancelWorkflowRunFromStudio, forkWorkflowRunFromStudio, workflowStepOutputOf, listWorkflowStepRows, workflowRunStatusOf, WORKFLOW_RUN_STATUSES, type WorkflowRunRow } from './time-travel.js';
export { appendLog, listLog, countLog, consumeOnce } from './durable-log.js';
export type { LogItem } from './durable-log.js';
export type { ReconstructedState, ReconstructSeed, ForkResult } from './time-travel.js';
export type {
  Journal,
  JournalReader,
  OperatorJournal,
  JournalEntry,
  JournalEntryKind,
  RunSummary,
  RunChange,
  DurableCtx,
  ToolJournalRecord,
  RunStatus,
  RunOutcomeRecord,
  RunRecord,
} from './journal.js';
export { BasicMemory, type BasicThread, STORE_KEPT, type StoreKept, keptMessages, type KeptMessages, keptWorkingMemory, type KeptWorkingMemory, PROVENANCE_RECENT_CAP, messagePreview, memKey, MEM_LEAVES, OM_VECTOR_SOURCE, observationEmbedding, conversationStoreOf, type ConversationStore, builderStep, type BuilderStepOutcome } from './memory.js';
export type { Memory, MemoryContextProvenance, RecalledMessageRef, MemLeaf } from './memory.js';
export { getRunCost, getRunCosts, toTraceSpans } from './cost.js';
// Sibling packages (@gnldev/otel's span builder) read the same journal records and hit the same
// AI-SDK shape churn. Exporting the two readers keeps ONE implementation of that knowledge instead
// of a copy per package — the copies are what drift, and drift here is silent.
export { flattenUsage, finishReasonText, type FlatUsage } from './sdk-compat.js';
export type { RunCost, RunCostOptions, TraceSpan } from './cost.js';
export { DEFAULT_PRICING, priceFor, costOf, PRICING_KEY, readPricing, readPricingRecord, writePricing, writePricingIfUnchanged, effectivePricingTable } from './pricing.js';
// Exported for consumers that need the usage/modelId of ONE model step and their own pricing
// decision on top — `getRunCost` prices an unknown model at 0, which is right for a total and wrong
// for a report that has to distinguish "free" from "we have no price for this".
export { usageAndCostFromModelValue, modelRecordFacts } from './cost.js';
export type { ModelPricing, PricingDoc } from './pricing.js';
export {
  DivergenceError, RunBusyError, RunInsideItselfError, SideEffectRetryBlockedError, RetryLimitExceededError, OutcomeUnknownError, ToolDidNotRunError, DuplicateMarkerContendedError,
  SuiteVersionMismatchError, RunThreadMismatchError, RunTargetMismatchError, ThreadRunsInFlightError,
  RunInputMismatchError, RunActorMismatchError, RunOwnerMismatchError, RunNotFoundError, ThreadOwnerMismatchError, IdempotencyOwnerMismatchError, VectorOwnerConflictError, VectorFilterError, VectorDimensionError, RunSweptError, RunUnfinishedError, RunLimitsUnreadableError, InvalidLimitsError, LimitsRecordContendedError, BatchPlanMismatchError, AmbiguousApprovalKeyError, ApprovalNotPermittedError, AdoptionConflictError, AdoptionBlockedError, MemoryNotSplittableError,
  CALLER_CONFLICT_CODES, callerConflictCode, callerConflictAnswer, OWNERSHIP_CONFLICT_CODES, publicConflictDetail, FOREIGN_PARTY_DETAIL_FIELDS,
  BLOCKED_ERROR_CODES, FINISHED_ERROR_CODES, blockedErrorCode, RUN_ERROR_CODES, endAnswerOf, publicEndingOf, withRunHandle, endUserError, upstreamRunHandle, type RunEndAnswer, upstreamFailure, upstreamWire, safeUpstreamUrl, safeUpstreamBody, maskSecrets, errorTextOf, UPSTREAM_ERROR_CODES, LIMIT_ERROR_CODES,
  RESERVED_ID_ERROR_CODES, VISIBILITY_ERROR_CODES, APPROVAL_ERROR_CODES, runNotFound, REQUEST_ERROR_CODES, ADOPTION_ERROR_CODES, DRAIN_ERROR_CODES, UPGRADE_ERROR_CODES, UpgradeRequiredError, requestRefusal,
  // The HTTP status of every wire code, for a client or a door that maps a code to a response.
  WIRE_ERROR_STATUS,
  // The error→note→help formatter. Exported because the refusals a user actually meets are split
  // across packages — @gnldev/server writes the ones that happen before a run starts — and a second
  // hand-rolled copy of this shape is how three surfaces end up teaching three different lessons.
  teachingError, runBusyMessage,
} from './errors.js';
export type { UpstreamFailure, CallerConflictCode, BlockedErrorCode, WireErrorCode } from './errors.js';
// Task 3: opt-in sibling-suite version-skew guard (see suite-consistency.ts).
export { assertSuiteConsistent, versionsEqual } from './suite-consistency.js';
export type { AssertSuiteConsistentOptions } from './suite-consistency.js';
export { StepTimeoutError, withTimeout } from './timeout.js';
export { argsHash, stableStringify } from './hash.js';
export { mintCallId, providerIdOf, isGnlCallId, sameCall, restoreProviderIds } from './call-identity.js';
export { scoreSample, runScoreSample, readRunOutputOf, scorerFingerprint, scoreRunMemoized, inputText, assertDistinctScorerNames, memoizeScoring } from './scoring.js';
export type { FingerprintedScorer } from './scoring.js';
export type { ScoreSampleFields } from './scoring.js';
// The run-identity primitive (docs/RUNID-WORKKEY-HEYET-KARARI.md §3-§4). Exported on its own, ahead
// of any call path that accepts a workKey: package #1 ships the derivation and the reservation so the
// registry gate (#3) has something already covered by collision vectors to build on.
export {
  workDigest,
  derivedRunId,
  executionRunId,
  // Package #4 completes the axis: the third suffix (`#fork-<n>`) and the "strip the suffix" helper
  // the three minting sites (fork/rollover/replay) all needed before they could count anything.
  forkRunId,
  derivedRunIdBase,
  parseDerivedRunId,
  isDerivedRunId,
  WORKKEY_DST,
  DERIVED_RUN_ID_PREFIX,
  // Package #3 puts this one to work: the address an `'org'` job runs under when no organization is
  // configured. Exported because it is a VALUE a reader meets in a run record, not an internal.
  DEPLOYMENT_SCOPE,
  type WorkScopeKind,
  type WorkScope,
  type DerivedRunIdParts,
} from './hash.js';
// Package #2 (the record): the after-the-fact half of a workKey. `workKeyHash` is what a tombstone,
// the conflict ledger and any log line keep once the run itself is gone — see its own doc for the
// pseudonym caveat that has to travel with it.
export { workKeyHash } from './hash.js';
export { serialize, deserialize } from './serialize.js';
export { withDurableModel } from './durable-model.js';
export type { DurableModelOptions, ExclusiveStepOptions } from './durable-model.js';
export { durableTool, durableTools } from './durable-tool.js';
// AI SDK drop-in: LLM-aware idempotency for a plain generateText/streamText loop (no runDurable).
export { withIdempotency, releaseFailedClaim } from './idempotent-tools.js';
export type { WithIdempotencyOptions } from './idempotent-tools.js';
export type { ModelInput, AnyTool, ToolSet } from './types.js';
export { gnlTool } from './types.js';
/** @internal — the one `maxRetries` rule, for a door package that defines tools (an MCP server). */
export { refuseBadMaxRetries } from './types.js';
// Shared with @gnldev/studio: rendering a tool list has no call context, so a dynamic description
// must resolve to nothing rather than to a stringified function.
export { toolDescriptionText } from './types.js';
export type { ToolDurability } from './types.js';
export { fourEyes, answererOfCaller, needsOfSuspend, type Answerer, type AnsweredAs, type Approvers, type ApproverContext, type QuestionNeeds } from './approval-authority.js';
export { runDurable, resumeRun, streamDurable, admitAgentRun, limitBreachFromSteps, blockedFromSteps, surfacedInterrupts, resolveApprovals, decisionOf, hasRunProbe, assertRunIdSafe, type ApprovalRecord } from './run.js';
export type { RunDurableArgs, StreamDurableArgs, DurableResult, OutcomeUnknownInfo, ResumeAgentConfig, StreamBreach, MemoryContextRecord } from './run.js';
export { readMemoryLayout, readRunMemoryLayout, memoryRowsOf, cutWorkingMemory } from './memory-layout.js';
export type { MemoryLayout, MemoryLayoutReading, SystemSpans, Span as MemoryLayoutSpan, LayoutPart as MemoryLayoutPart, MemoryRows } from './memory-layout.js';
// K1/W1 (B): sentinel→error conversion helper for code that consumes streamDurable directly.
export { streamFinishError } from './run.js';
// Greenfield storage contracts (ports + Storage + capability + composite).
// The one reader of a run's limits and of a budget limit, for a door that takes them as its own options.
export { limitValueProblem } from './limit-values.js';
export { refuseRunLimitNames, refuseBudgetLimitNames, refuseConfigNames, PROJECT_CONFIG_NAMES } from './option-names.js';
export { threadRecordOwner, CapabilityError, requireCapability, portOf, storageOf, isStorage, toJournal, storageOfWork, matchFilter, visibleToSubject, SHARED_ONLY, vectorWriteBatch, vectorQueryScope, vectorDeletePlan, vectorDeleteMatcher, vectorInOrganization, VECTOR_OUTSIDE_ORGANIZATIONS_SQL, vectorMetadataMatches, assertVectorFilter, compareVectorMatches, rankVectorMatches, assertVectorDimension, OBSERVATION_VECTOR_KEY, VECTOR_DOCUMENT_KEY, vectorDocumentOf, vectorFilterDocument, vectorItemCopy, assertSameVectorOwner, assertUniformSeq, workingMemoryScope, legacyWorkingMemoryScope, orgVectorId, VECTOR_PARTITION, VECTOR_ALL_PARTITIONS, type VectorAllPartitionsOption, assertRootOutsideOrganizations, ReservedVectorNameError, assertRootVectorNames, type VectorPartitionOption } from './storage.js';
// ADR-0002: the caller a door hands the engine, the one identity channel to tools and child runs, and
// the one answer to "does this run exist, and whose is it" (run-identity.ts).
export {
  STAFF, UNKNOWN, user, staff, userIdOf, sealFieldsOf, resolveCaller, type SealFields, runIdentity, childIdentity, toolContextFor, identityOf,
  runOwnerOf, decideRunAccess, decideDoorRunAccess, decideRun, admitRun, claimRunOwner, refuseRunIdThatCannotBeBorn, inheritRunOwner, existingRun, withBirth, type RunBirth, type RunLease, assertRunTarget, runTargetOf, type RunTarget, SUBJECT_VIEW,
  type Caller, type UserCaller, type StaffCaller, type UnknownCaller, type RunIdentity, type GnlToolContext,
  type RunOwner, type RunKind, type RunDecision, type RawJournal, type OwnerRecord,
} from './run-identity.js';
export type { AdoptIntoOrgResult,
  Page, ListQuery,
  RunJournal, MemoryStore, VectorStore, WorkStore, CacheStore, MetaStore,
  ThreadRecord, MessageRecord, MessageAppend, Observation, RecallOptions,
  VectorDoc, VectorItem, VectorMatch, VectorQueryOptions, VectorDeleteWhere, LogRecord, ReadyEntry, ReadyTake, ReadyItem, ReadyHolder, ReadyHeld, WorkRecord, CreatedRecord,
  Storage, CapabilityLevel, CapabilityMatrix, StoreName,
} from './storage.js';
export { oneExisted, manyExisted } from './storage.js';
export { InMemoryStorage } from './in-memory-storage.js';
export type { Guard, GuardCall, GuardDecision, Interrupt, SuspendSentinel } from './guard.js';
export { taintGuardian, isOutcomeQuestion } from './guard.js';
export { durableProcessorStep, createProcessorCtx, ProcessorTripwire, recordProcessorReport, readProcessorReports } from './processor.js';
// D4-retry turn-level retry-with-feedback ladder (see run.ts).
export { ProcessorRetry, RetryExhaustedByProcessorError } from './processor.js';
export { recordIncident, readIncidents } from './incidents.js';
export { readRunInput, readRunAnswer, readRunMemoryContext } from './store-run-view.js';
export { hearRunFailures } from './run-failures.js';
export { readRunOutcome, completeRunOnStore, failRunOnStore, currentAttemptEpoch, isRunFailure, attemptEndOf } from './outcome.js';
export { executionGrant, ExecutionRevokedError, revokedWhy, continuesElsewhere, type ExecutionGrant, type RevokeWhy, type UnheededText } from './execution-grant.js';
export { acquireLease, releaseLease, readLease } from './lease.js';
export type { Lease } from './lease.js';
export type { RunIncident } from './incidents.js';
export type { Processor, ProcessorInput, ProcessorOutput, ProcessorCtx, ProcessorToolResult, ProcessorToolError, ProcessorReport, ProcessorStepInput, ProcessorStepOverride, ProcessorStepOutput } from './processor.js';
export { createAgentTool, outcomeQuestionOf } from './agent-tool.js';
export type { AgentToolConfig } from './agent-tool.js';
export { createGnl, agentVisibleToOrg, sealRequestContext, serverIdentityOf, GNL_RESOURCE_ID_KEY, GNL_ORG_ID_KEY, GNL_THREAD_ID_KEY, GNL_STAFF_KEY } from './registry.js';
// Package #5: the HTTP surfaces resolve the SAME tuple the doors resolve, because they need the id
// before they call one (gates, cancel registry, `X-Gnl-Run-Id`). See resolveWorkIdentity's own note
// on why this is exported rather than re-derived per adapter.
export { resolveWorkIdentity } from './registry.js';
// How @gnldev/workflow stores a step's output: read a `<runId>:wf:<step>` record back as what the step returned.
export { encodeStepRecord, decodeStepRecord } from './step-record.js';
// The stamped `<runId>:input` record that says WHOSE run this is — exported for the same reason
// resolveWorkIdentity is. Its own note names three doors that do not go through `persistInput` and
// predicts a fourth being added by copying the `claim(...)`, unstamped. @gnldev/mcp is that fourth
// door: a tool call arriving over the protocol never calls `run()`, so without this the journal holds
// the side effect and `listRuns`/`purgeResource` cannot see whose it was. Measured on an MCP-shaped
// call: `purgeResource('user-ayse')` deleted 0 rows and left 2 behind; with this record it deleted 3
// and left none. Exported rather than re-implemented, because a copied claim is how it goes unstamped.
export type { CreateGnlConfig, AgentConfig, RunOptions, WorkflowLike, WorkflowMeta, WorkflowRunResult, RequestContext, DynamicArg, ScorerLike, NetworkConfig, WorkIdentityRequest, ResolvedWorkIdentity } from './registry.js';
// The protection matrix an entry point prints at startup — ONE derivation, so a banner cannot claim
// a protection the config does not carry (see protections.ts for the banner that already did).
export { describeProtections, formatProtections } from './protections.js';
export type { ProtectionRow, ProtectionMark, ProtectionSource, ProtectionContext } from './protections.js';
// Dynamic multi-agent routing (Supervisor/`.network()` parity) — decisions are CAS-frozen.
export { runNetwork, getNetworkTrace, netKeys } from './network.js';
export type { NetworkResult, NetworkStep, NetworkTarget, NetworkChildRun, RouteDecision, RunNetworkOptions } from './network.js';
export { withOrg, withRootScope, orgScopeOf, orgPrefix, isOrganizationKey, parseOrganizationKey, ORG_KEY_PREFIX, isPlatformKey, assertOrgRegistered, isOrganizationRegistered, registeredOrganizations, ADOPTABLE_RESERVED_PREFIXES, ENGINE_META_KEYS } from './organization.js';
export { assertNoRunsInFlight, personRecordKey, personRecordPrefix } from './model.js';
export { withOrgStorage, orgStorageScopeOf, scopeConfigToOrg, splitMemoryForOrganization, assertMemorySplitsByOrganization } from './org-storage.js';
export { MEMORY_PARTITION, assertRootThreadId, ReservedThreadIdError, type MemoryPartition, type MemoryPartitionOption } from './storage.js';
export { withSubjectJournal, withSubjectMemory, type SubjectViewOptions, type SubjectMemoryOptions } from './subject-view.js';
export { threadOwnerOf, admitThreadRun, threadOwnerKey, threadSeenKey, THREAD_RECORDS_KEY, copyThreadOwnership, assignThreadOwner, recordThreadCreated, type ThreadOwnership } from './thread-owner.js';
export { ownedName, ownerOfName, assertSystemName, ownedPrefix, ownerIdProblem, assertOwnerId, OwnerIdError, RESERVED_OWNER_PREFIXES } from './owned-name.js';
export { eraseSubject, subjectRuns, findErasures, assertRootWorkForErasure, type EraseOptions, type EraseReport, type SubjectEraser, type SubjectRun, type ErasureReceipt } from './erase.js';
export { attachVectorStore, detachVectorStore, attachedVectorStore, VectorStoreErasureError, type AttachVectorStoreOptions } from './attached-vectors.js';
export { purgeRun, unfinishedRuns, isRealRun, purgeThread, purgeThreadState, purgeResource, purgeBatch, purgeOrganization, purgeCrossRunClaims, type PurgeCrossRunClaimsOptions, sweepRuns, previewSweepRuns, sweepLog, sweepThreads, listOrphanThreadState, createRetentionSweeper } from './retention.js';
export { PurgeUnfinishedRunError, describeUnfinished } from './store/errors.js';
export { waitingChildrenText } from './states.js';
export type { SweepFailure, UnfinishedRun, WaitingRun, WaitsFor } from './store/cancel/types.js';
export type { PurgeRunOptions, LogSweepTarget, RetentionSweeperOptions, RetentionSweepSummary, RetentionSweeper, OrganizationErasureReport } from './retention.js';
export { recordIdemConflict, readIdemLedger } from './idem-ledger.js';
export { semKey, SEM_TEMPLATE_VERSION } from './semantic-dup.js';
export type { SemanticDupConfig, SemanticIdentity, SemDupRecord, GrayCandidate } from './semantic-dup.js';
// FAZ-7 (v2): the rule ladder is exported so a deployment can unit-test its own gazetteers and
// dictionaries against the same function the engine runs — a dictionary nobody can test is a
// dictionary nobody maintains.
export { runRuleLadder, rulesConfigOf, DEFAULT_RULES, RULE_CLASS, SEM_RULESET_VERSION, charNorm, squash, tokenize } from './semantic-rules.js';
export type { SemanticRulesConfig, RuleId, RuleClass, RuleDir, RuleTrace, LadderOutcome } from './semantic-rules.js';
// The judge's prompt renderer, parser and thresholds are exported for ONE reason: the qualification
// bench (@gnldev/semantic-qualify) must examine a judge with the EXACT question production asks and
// score it against the EXACT numbers the runtime enforces. Two copies would be two contracts.
export {
  renderJudgePrompt, parseJudgeVerdict, validateJudgeConfig,
  JUDGE_PROMPT_VERSION, JUDGE_CANONICAL_MAX, JUDGE_MIN_RECALL, JUDGE_MAX_FP, JUDGE_MIN_PAIRS, JUDGE_CERT_MAX_AGE_MS,
} from './semantic-judge.js';
export type { SemanticJudgeConfig, JudgeCert, JudgeVerdict, JudgeOutcome, JudgeCause } from './semantic-judge.js';
// Heyet matrisi: kullanım profili × yan-etki sınıfı tekrar politikası.
export { PRESET_MATRIX, PRESET_DEFAULT } from './policy-matrix.js';
export { xidKey, xidPlanOf, xidWhen, amountsDifferOf } from './xid.js';
// Batch: planla → tek onay → koş → raporla (heyet wf_b92e393e).
export { createBatch } from './batch.js';
export type { BatchConfig, BatchPlan, BatchReport, BatchItemOutcome } from './batch.js';
export type { XidRecord, XidPlan } from './xid.js';
export type { EffectClass, DupSpec, DupAction } from './policy-matrix.js';
// HERMES v1: approval-gated suggestions/lessons (two switches, evidence discipline, optional promotion).
export { createSuggestions, validateSuggestionsConfig, evidenceQualityOf, normalizeRule } from './suggestions.js';
// The lesson keys `gnl.suggestions.lessons()` and a frozen block's `ids` name (rebuilt from the store's rows).
export { personalLessonKey, orgLessonKey } from './store/system/rules.js';
export { OrganizationNotFoundError } from './store/errors.js';
export type {
  SuggestionsConfig, SuggestionsApi, SuggestionRecord, SuggestionEvidence, LessonRecord, EvidenceQuality,
} from './suggestions.js';
export type { IdemConflictRecord } from './idem-ledger.js';
// Phase 8.1: the common poll-loop core for queue/events/scheduler (a setTimeout chain with backoff).
export { createPollLoop, pollLoopsIdle } from './polling.js';
export type { PollLoopOptions, PollLoop } from './polling.js';
// H3: hand off a long-lived run to a new period (the safe, core-untouched solution for journal compaction).
export { rolloverRun, toModelMessages } from './rollover.js';
export type { RolloverOptions, RolloverResult } from './rollover.js';
export { policyGuard, evaluatePolicy, POLICY_KEY, readPolicy, writePolicy } from './policy.js';
export type { PolicyRule, PolicyDoc } from './policy.js';
export {
  checkBudget, readBudget, readOwnBudget, writeBudget, getOrgUsage, isBudgetExceeded, budgetsEnforceable, assertBudget,
  BudgetExceededError,
  BoundedUsageCostCache, createBoundedUsageCache,
} from './budget.js';
export type { BudgetLimit, OrganizationUsage, BudgetCheck, UsageCostCache } from './budget.js';
// The materialized metrics, read from the store (per-day/per-agent counters, per-run rows) — see metrics.ts.
export {
  recordRunScores, backfillMetrics, rebuildMetrics, readMetricsSummary, readCounter, listRunMetrics,
  metricsDayKey, metricsAgentDayKey, METRICS_ALL_KEY, METRICS_COUNTERS_PRE,
} from './metrics.js';
export type { MetricsRunRow, MetricsDayEntry } from './metrics.js';
export type { SweepOptions, SweepResult, SweepPreview, SweepPreviewRun, LogSweepOptions, LogSweepResult, ThreadSweepOptions, ThreadSweepResult } from './retention.js';
export { DuplicateSideEffectError, RunLimitExceededError, TaintedSideEffectError, ToolLoopDetectedError } from './limits.js';
export { markRunTainted, readRunTaint, readThreadTaint, readTaintProvenance } from './taint.js';
export type { RunTaint, TaintProvenance } from './taint.js';
// `return refused(value)`: "nothing was done in this call" — the answer to that call only, the work key stays free.
export { refused } from './call-outcome.js';
export { compensateRun, assertNotCompensated, runCompensated, CompensatedRunError } from './compensation.js';
export type { CompensationEntry, CompensationReport, SharedEffect } from './compensation.js';
// P2-cancel durable cross-worker agent-run cancel — see cancel.ts.
export { cancelAgentRun, runLeftOpen, agentRunCanceled, assertNotCanceled, RunCanceledError, type AgentRunCancel } from './cancel.js';
export { RunErasedError, orgPurgedAt, registerOrganizationOnStore, listOrganizationsOnStore } from './erasure-fence.js';
export { appendAuditLine, readAuditPage, type AuditLine, type AuditTargetKind, type AuditItem, type AuditPage } from './audit-trail.js';
// "Same id, different content" — the one warning the queue and the MCP door call (run-input-warning.ts). @internal
export { warnSameIdDifferentContentIn, warnSameIdDifferentContent, queueJobKind, mcpCallKind, MAX_WARNED_IDENTITIES, type SameIdKind, type SameIdWording, type IdNamedBy } from './run-input-warning.js';
// The serialised form's fingerprint (workflow input, queue payload) and the doors' "what the caller holds" mark (run.ts). @internal
export { contentFingerprint } from './hash.js';
export { RUN_ID_NAMED_BY } from './run.js';
export { readRunTombstone, sweptRunRefusal, assertTombstoneTtl, RUN_TOMBSTONE_PREFIX } from './run-tombstone.js';
export type { RunTombstone } from './run-tombstone.js';
// Agent approval registry — governance gate for code-defined agents (opt-in via server requireAgentApproval).
export {
  fingerprintAgent, recordAgent, approveAgent, blockAgent, agentApprovalStatus, isAgentServable,
  listAgentRegistry, agentRegistryKey, AGENT_REGISTRY_PRE,
} from './agent-registry.js';
export type { AgentRegistryRecord, AgentApprovalStatus } from './agent-registry.js';
export type { RunLimits, RunLimitKind } from './limits.js';
export { resolveModel, withModelFallback, setChainToolShaper, registerModelProvider, knownModelProviders } from './model-router.js';
export type { FallbackCandidate, ModelProviderFactory } from './model-router.js';
// W2: Replay-based regression core (diffRuns/replayRun/regressionReport) — see regression.ts.
// BuildDecisionSequence: also re-exported for P1.1 — @gnldev/evals' trajectory
// scorer builds a run's tool-call sequence from this same primitive.
export { diffRuns, replayRun, regressionReport, buildDecisionSequence } from './regression.js';
export type {
  DecisionPoint, DiffDetail, DiffEntry, RunDiff,
  ReplayRunConfig, ReplayRunResult,
  RegressionScorer, RegressionReportOptions, RegressionReport,
} from './regression.js';
// Persistent storage: `@gnldev/durable/sqlite` (SqliteStorage) · `@gnldev/durable/postgres`
// (PostgresStorage). For a bare durable run use `new SqliteStorage(path).runs` (RunJournal = journal).
// P2-migrate schema introspection/migration façade — see migrate.ts.
export { UPGRADE_STEPS, FORMAT_STEPS, registerUpgradeSteps, isPackageStep, markUpgradeDue, clearUpgradeDue, UpgradeFailedError, type UpgradeStep, type UpgradeStepFactory, type UpgradeDue, type UpgradeDueTarget, type UpgradeStepName, type UpgradeOptions, type UpgradeReport, type UpgradeStepReport } from './upgrade.js';
export { agentStreamEvents, attachStreamFacts, reachesClient, clientFeedOf, interruptsFromSteps, type AgentStreamEvent, type AgentStreamCodes } from './agent-stream.js';
export type { StreamSurface, StreamSurfaceInput } from './stream-surface.js';
// The one reading of a request body as a JSON object, for every door.
export { readJsonObject, callerMessagesProblem, CallerSystemMessageError, type JsonObjectBody } from './request-body.js';
// Detached execution: a run started by a caller, executed apart from it, followed by anyone from a
// cursor, continued by another process when its own is gone (detached.ts, run-events.ts, process-liveness.ts).
export { DetachedRuns, DrainingError, LivenessRequiredError, pgRunSignal, newRunId, type ExecRecord, type Launch, type LaunchEnd, type RunSignal, type DetachedRunsOptions, type StartState, type Started, type StartRequest, type RunCancelAnswer } from './detached.js';
export { formatCursor, parseCursor, readCursor, InvalidCursorError, type RunCursor } from './run-events.js';
export { RUN_EVENT_VERSION, encodePart, decodeEvent, errorData, errorOf, recordedFailure, type ErrorData } from './event-codec.js';
export { executorFor, drainExecutors } from './executors.js';
export { drainProcess, drainOnSignal, DRAIN_DEADLINE_MS, type DrainOptions, type DrainOnSignalOptions } from './drain.js';
export { pendingWork, outcomeQuestionsOf, effectsRanIn, recoverInDoubt, recoverEndedRunCall, type EndedCallRecovery, recoverErasedClaim, type ErasedClaimRecovery, type ErasedClaimKey, type ErasedClaimInDoubt, declareInDoubtDone, declareInDoubtNotDone, DID_NOT_RUN_CONFIRMATION, cancelPendingRun, resolveStepInDoubt, stepsInDoubt, stepBlocks, type PendingWork, type InDoubtCall, type InDoubtStep, type RunningWork, type AwaitingApproval } from './pending-work.js';
export { followedRun, type FollowedRun, type RunEnding } from './followed-run.js';
export { appendRunEvent, readRunEvents, lastRunEvent, endsFollow, runEventKey, type RunEvent, type RunState } from './run-events.js';
export {
  installProcessLiveness, processLiveness, storeLiveness, bindOwnLiveness, livenessFor, unbindLiveness, inMemoryLiveness, sqliteLiveness, postgresLiveness, beginDrain, isDraining, endDrain,
  holdWhile, settledExceptOwn, releaseHostHolds, type HandFace, RunDrainedError, LivenessUnavailableError, LivenessConflictError, TransactionPoolerError, procLockKey, isProcessLocal, type ProcessLiveness, type PgProcessSession, type PostgresLivenessOptions,
} from './process-liveness.js';
// A ready entry held by the one ownership rule (liveness.ts `stampIsLive`), not a duration: @gnldev/queue's take.
export { takeReadyHeld, letGoReady, reclaimReady, type ReadyTaken } from './ready-hold.js';
// The run-id grammar: every family written under a run id, every family of id the engine composes, and
// the one admission gate (run-id-grammar.ts). The packages on this one spell run keys through it.
export {
  RUN_RECORD_FAMILIES, RUN_ID_FAMILIES, RUN_KEYED_FAMILIES, runRecordKey, runRecordPrefix, composeRunId, rerunRunId, runIdFamilyOf,
  isComposedRunId, composerMark, admitRunId, REPLAYED_SEGMENT_RE,
  type RunRecordFamily, type ListedRunRecordFamily, type RunIdFamily, type RunKeyedFamily,
} from './run-id-grammar.js';
export { requireOptionalPeer, importOptionalPeer } from './optional-peer.js';

/** @internal — the whole-record operations of a handle's store, for evals, optimizer, lab and Studio (also the `./records-store` subpath). */
export { recordsOf, type RecordsStore, type PersonRecordRow } from './records-store.js';
export { checkEvalThresholds, describeEvalFailure, type EvalSuiteScores, type EvalThreshold, type EvalThresholdFailure } from './eval-thresholds.js';

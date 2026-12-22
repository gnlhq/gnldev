// THE B-MAP (PL68a; plan section 2.3 THE B-MAP GATE; A0 item (h)): function -> B package.
//
//   node scripts/build-b-map.mjs              writes packages/durable/test/tripwire/b-map.json, prints the checks
//   node scripts/build-b-map.mjs --pin        also rewrites b-map.open-items.json (the pinned open-items list the test reads)
//   node scripts/build-b-map.mjs --check      writes nothing; exit 1 when b-map.json differs from a fresh derivation
//
// One stated order: (1) the first-cut function lists of plan section 2.12 (B1..B18; transcribed below as FIRST_CUT, because
// the plan states them as prose; every transcribed name is cross-checked against the package's text in the plan when the
// plan file is reachable), (2) test/tripwire/b-map.rulings.json over them (moves between packages, assignments), (3) the
// static scan (static-scan.json) mapped onto the result: "all" is expanded with it, each function gets the builders and
// port methods it calls, and the selection rule is checked both ways.
//
// Checks (each violation is listed and NEVER fixed silently; a violation is an open item for the judge unless
// b-map.rulings.json holds a ruled move or assignment for it):
//   missing     a listed function (or route) does not exist at the base line 8e314608 (grep of `git show 8e314608:<file>`)
//   duplicate   a function is in two lists (not counted: executePlan, listed by branch; the generic key helpers, per caller)
//   unlisted    the static scan selects a function that no list holds
//   vague       a list entry the plan words without a function name ("the registration functions of :85-321"): not resolvable
//   route-sites the scan finds port or key-builder calls inside the route container of a file (`restApiApp`, `studioApiApp`)
//               and the scan names no route: the judge assigns them by line
//
// Not selected by the check (deleted in B18, in no list, 2.12 intro): the six store classes' old port methods, InMemoryJournal's
// old methods, and the definitions of the key builders themselves.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASE = '8e314608';
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const TRIP = join(ROOT, 'packages/durable/test/tripwire');
const PLAN_DEFAULT = '/home/karaca7/Desktop/impl-018/tasarim-16/uygulama-plani.md';

// ---------------------------------------------------------------------------------------------------------------------
// (1) THE FIRST CUT, as the approved plan (section 2.12) states it. Entry forms:
//   fns(file, ...names)             the named functions of the file
//   all(file, names, but)           "all": every function the scan selects in the file, plus the names the plan lists; `but` leaves out
//   routes(file, ...'METHOD /path') route handlers (named `restApiApp/GET /x` in the plan; the scan does not name routes)
//   vague(file, text)               a list entry that names no function
//   none(file)                      the plan says "no function by the selection rule"
//   created(file)                   NEW file
const fns = (file, ...names) => ({ file, names });
const all = (file, names = [], but = []) => ({ file, all: true, names, but });
const routes = (file, ...r) => ({ file, routes: r });
const vague = (file, text) => ({ file, vague: text });
const none = (file) => ({ file, none: true });
const created = (file) => ({ file, created: true });

const D = (f) => `durable/src/${f}`;
const SRV = 'server/src/index.ts';
const STU = 'studio/src/server.ts';

export const FIRST_CUT = {
  B1: [
    fns(D('postgres-storage.ts'), 'PostgresStorage.constructor', 'PostgresStorage.init', 'PostgresStorage.ensureReady'),
    fns(D('mysql-storage.ts'), 'MysqlStorage.constructor', 'MysqlStorage.init', 'MysqlStorage.ensureReady'),
    fns(D('sqlite-storage.ts'), 'SqliteStorage.constructor', 'SqliteStorage.init'),
    fns(D('libsql-storage.ts'), 'LibsqlStorage.constructor'),
    fns(D('mongo-storage.ts'), 'MongoStorage.constructor', 'MongoStorage.init', 'MongoStorage.ensureReady'),
    fns(D('in-memory-storage.ts'), 'InMemoryStorage.constructor'),
    fns(D('journal.ts'), 'InMemoryJournal.constructor'),
    routes(SRV, 'GET /ready'),
    fns('cli/src/journal-util.ts', 'getJournal'),
  ],
  B2: [
    // executePlan's organization-step mark write (model.ts:937): a branch entry, see BRANCHES
    fns(D('organization.ts'), 'registeredOrganizations', 'assertOrgRegistered'),
    vague(D('organization.ts'), 'B2: "the registration functions of :85-321" (organization.ts), no names'),
    fns(D('budget.ts'), 'readBudget', 'createBoundedUsageCache', 'budgetsEnforceable'),
    all(D('erasure-fence.ts'), ['fenceRun', 'runErasedSince', 'fenceThroughLineage', 'sweepRunFences']),
    fns(D('run-tombstone.ts'), 'readRunTombstone', 'retentionScopes', 'sweepRunTombstones', 'markRunsOf', 'assertStoreServes'),
    all(D('durable-log.ts'), ['appendLog', 'listLog', 'countLog', 'consumeOnce']),
    all(D('agent-registry.ts'), ['recordAgent', 'approveAgent', 'blockAgent', 'agentApprovalStatus', 'listAgentRegistry']),
    all(D('pricing.ts'), ['readPricing', 'effectivePricingTable']),
    all(D('policy.ts'), ['evaluatePolicy', 'policyGuard']),
    all(D('idem-ledger.ts'), ['recordIdemConflict', 'readIdemLedger']),
    fns(D('registry.ts'), 'agentVisibleToOrg'),
    all('cli/src/commands/pricing.ts', ['writeDoc']),
    routes(SRV, 'GET /agents/registry', 'POST /agents/registry/:name/approve', 'POST /agents/registry/:name/block'),
    fns(SRV, 'requireRegistration'),
    routes(STU, 'POST /organizations', 'PUT /organizations/:id/budget', 'GET /policy', 'PUT /policy', 'PUT /pricing'),
    vague(STU, 'B2: "the budget alert", "the workflow store /workflows and the agent store routes" (studio/server.ts), no names'),
  ],
  B3: [
    fns(D('journal.ts'), 'executedHere', 'deferredContinuationRunId', 'frozenGet', 'ctxGet', 'relationsOfInput', 'runRecordOf', 'assertThreadId'),
    all(D('run-identity.ts'), ['closeLegacyResourceId', 'assertRaw', 'kindOf', 'rowsPresent', 'runOwnerOf', 'refuseSweptRunId', 'claimRunOwner', 'bornOnFirstWrite', 'birthIfMissing']),
    all(D('run-id-grammar.ts'), ['isBookkeepingRest', 'ownKeysOf', 'admitRunId']),
    all(D('thread-owner.ts'), ['threadSeenKey', 'threadOwnerOf', 'settle', 'threadRecordsComplete', 'writeThreadRecords', 'allBornUnknown', 'recordThreadCreated', 'copyThreadOwnership', 'assignThreadOwner', 'scopeRuns', 'admitThreadRun']),
    all(D('run-lock.ts'), ['lockKey', 'acquireRunLock', 'mkLock']),
    all(D('deferred.ts'), ['taskOutcome', 'continuationPrompt', 'takeThreadTurn']),
    fns(D('run.ts'), 'admitAgentEntry', 'persistInput', 'adoptFrozenInput', 'persistMemoryContext', 'hasRunProbe'),
    fns(D('model-router.ts'), 'withModelFallback'),
  ],
  B4: [
    all(D('durable-tool.ts'), ['blockedOrThrow', 'dupDeclinedKey', 'declinedRepeat', 'dupMarkerKey', 'mirrorUnderRun', 'pointAtWindowClaim', 'claimCrossRunOwner', 'releaseCrossRunOwner', 'writeSideRecords', 'settleWithSideRecords', 'xidOrigin', 'releaseSideRecord', 'setBackMarker', 'callSucceeded', 'setBackSideRecord', 'stillTheAttempt', 'sideRecordsOfACallThatDidNotRun', 'sideRecordsMissing', 'writeToolTerminal', 'trackResolvedToolCallId', 'adoptRecord', 'durableTool']),
    all(D('limits.ts'), ['readChain', 'readCounters', 'incrCounters', 'registerSubRun', 'takeToolSeat', 'releaseToolSeat', 'takeConcurrencySlot', 'releaseConcurrencySlot', 'seedLimits', 'writeChainCas', 'applyToolOutcomeToChain', 'seedFromHistory', 'requestTotals', 'bumpRequest', 'ensureSeeded', 'sumSubRuns', 'computeModelStepsDelta', 'unenforceableProtections', 'enforceStepLimits', 'checkToolGate', 'recordToolOutcome']),
    all(D('idempotent-tools.ts'), ['withIdempotency', 'releaseFailedClaim']),
    all(D('call-outcome.ts'), ['lateReportsOf', 'readCallOutcome', 'keepLateReport']),
    fns(D('call-standing.ts'), 'callRecordOf'),
    all(D('semantic-dup.ts'), ['writeSemDraft', 'writeSemProvisional', 'commitSemProvisional', 'removeSemProvisional', 'scanCandidates']),
    all(D('semantic-judge.ts'), ['takeSlot', 'judgeGrayPair']),
    fns(D('run-events.ts'), 'appendRunEvent'),
    all(D('taint.ts'), ['claimTaint', 'readRunTaint', 'readThreadTaint', 'readDirectRunTaint', 'readTaintProvenance', 'recordTaintProvenance', 'markRunTainted']),
    all(D('xid.ts'), ['writeXid', 'casXid', 'xidAsItsCallSays', 'claimXidInFlight', 'renewXid', 'releaseXid', 'completeOwnXid', 'readXid']),
    all(D('compensation.ts'), ['runCompensated', 'compensateRun']),
    fns(D('registry.ts'), 'createGnl.startTask'),
    all(D('attempt.ts'), ['compareAndSet', 'isUnstartedRelease', 'markerAsItsCallSays', 'claimDupMarker', 'Attempt.succeed', 'Attempt.ownValue', 'Attempt.renew', 'Attempt.releaseHeldDup']),
    fns(D('incidents.ts'), 'recordIncident'),
    fns(D('journal.ts'), 'claim'),
    fns(D('run.ts'), 'openQuestions', 'resolveApprovals', 'answersAQuestionOfThisRun', 'applyToolProcessors', 'resolveProtections'),
    fns(D('side-success.ts'), 'successOverSideRecord'),
    none(D('question-twins.ts')),
    none(D('approval-authority.ts')),
  ],
  B5: [
    fns(D('run-events.ts'), 'readRunEvents', 'lastRunEvent'),
    fns(D('budget.ts'), 'getOrgUsage', 'readUsageCounter', 'openRunsAndCount', 'recordRunUsage', 'addUsage'),
    fns(D('cost.ts'), 'getRunCost'),
    fns(D('journal.ts'), 'loadReplayCache'),
    all(D('rollover.ts'), ['pickNextRunId', 'toModelMessages', 'rolloverRun']),
    all(D('durable-model.ts'), ['journalNow', 'acquireModelClaim', 'answerStep', 'completeIfTruncated', 'withDurableModel']),
    fns(D('process-liveness.ts'), 'shadowOf', 'reclaimDeadShadows', 'holdWhile', 'heldUnits'),
    all(D('lease.ts')),
    fns(D('metrics.ts'), 'recordRunMetrics', 'recordRunScores', 'backfillMetrics', 'rebuildMetrics', 'readCounter'),
    // memory.ts: "all but the reader of I:86's working shape" (BasicMemory.getWorkingMemory moves to B12, revision 8)
    all(D('memory.ts'), ['readJournalLogDated', 'decodeLog', 'retractFromJournalLog', 'casAppend', 'upgradedUncomparable', 'priorParts', 'BasicMemory.setWorkingMemory', 'BasicMemory.listAllThreads', 'readJournalLog', 'BasicMemory.getMessages'], ['BasicMemory.getWorkingMemory']),
    fns(D('memory-layout.ts'), 'readRunMemoryLayout'),
    all(D('detached.ts'), ['runHasPast', 'DetachedRuns.startOnce', 'DetachedRuns.recordMoves', 'DetachedRuns.sweep', 'DetachedRuns.outcomeMoves', 'DetachedRuns.executing', 'DetachedRuns.execute', 'DetachedRuns.giveBackRecord', 'DetachedRuns.finish', 'DetachedRuns.deliverOnce', 'DetachedRuns.erasedRun', 'lastExecutionStart', 'recordedParent']),
    all(D('pending-work.ts'), ['scopesOf', 'toolRecordsOf', 'runStatusIn', 'pendingWork', 'viewOf', 'placeOf']),
    all(D('outcome.ts'), ['recordRunOutcome', 'attemptStart', 'readRunOutcome']),
    all(D('network.ts'), ['runNetworkAdmitted', 'getNetworkTrace']),
    all(D('processor.ts'), ['durableProcessorStep', 'createProcessorCtx', 'readProcessorReports']),
    all(D('scoring.ts'), ['finalModelText', 'recordRunOutput', 'runScoreSample', 'memoizeScoring']),
    all(D('suggestions.ts'), ['eraseSuggestionsOf', 'createSuggestions']),
    all(D('time-travel.ts'), ['settleModelContent', 'reconstructState', 'namespaceTaken', 'beginFork', 'forkRun']),
    none(D('step-record.ts')),
    none(D('exec-record.ts')),
    none(D('recorded-protections.ts')),
    fns(D('incidents.ts'), 'readIncidents'),
    fns(D('model.ts'), 'windowClaimPointerKey', 'hasRunningClaim'),
    fns(D('registry.ts'), 'callProtectionsOf', 'createGnl', 'createGnl.executor'),
    fns(D('run.ts'), 'dropEchoedHistory', 'makeEchoView', 'claimMemoryAppend', 'markMemoryAppendDone', 'writeAheadIncoming', 'dropIncomingIfAppendedEarlier', 'appendCompletion', 'appendBatchOnce', 'runGenerateWithRetryLadder', 'runDurableInner', 'resumeRun', 'streamDurableHeld'),
    created('cli/src/commands/calls.ts'),
  ],
  B6: [
    all(D('cancel.ts'), ['cancelAgentRun', 'agentRunCanceled']),
    fns(D('retention.ts'), 'purgeRun', 'sweepRuns', 'sweepLeftovers', 'isRealRun', 'tombstoneFor', 'requireListKeys', 'purgeSweptRun'),
    fns(D('registry.ts'), 'createGnl.cancel'),
    // executePlan: the run step, a branch entry (BRANCHES); deleteExactKey: generic helper, per caller (HELPERS)
    fns(D('model.ts'), 'requireDelete', 'assertBatchDeleted', 'deleteOwnKeyed', 'purgeOwnNamespace', 'hasTrace', 'usageToSubtract', 'subtractUsage', 'planRun', 'assertNoRunsInFlight', 'runsOnThread', 'writeOwnershipTrace'),
    all(D('regression.ts'), ['diffRuns', 'pickReplayRunId', 'replayRun']),
    all('cli/src/commands/sweep.ts'),
    all('cli/src/commands/rm.ts'),
    all('cli/src/commands/pending.ts'),
    all('cli/src/commands/inspect.ts'),
    all('cli/src/commands/run.ts'),
    all('cli/src/commands/runs.ts'),
    all('cli/src/commands/fork.ts'),
    all('cli/src/commands/resume.ts'),
    fns(SRV, 'stampRunHeaders'),
    routes(SRV, 'POST /agents/:name/resume', 'GET /runs/:id', 'POST /runs/:id/cancel', 'GET /runs/:id/events'),
  ],
  B7: [
    fns(D('upgrade.ts'), 'markUpgradeDue', 'dueNotes'),
    all('queue/src/index.ts', ['attemptsOf', 'isTerminal', 'legacyLogHolds', 'queueDataVersion', 'countUpTo', 'enqueue', 'jobRunsOf', 'jobOf', 'listJobs', 'listAllJobs', 'laneAfter', 'statusesOf', 'recordLateSuccess', 'putJobMarker', 'settleFromLateReport', 'retryJob', 'cancelJob', 'olderWorkersLive', 'setPresence', 'noticeIfUnconsumed', 'createWorker', 'createQueue', 'moveLegacyLog', 'moveLanes', 'cleanUpLanes', 'moveJob', 'jobEraser']),
    all(D('batch.ts'), ['createBatch']),
    fns(D('retention.ts'), 'purgeBatch'),
  ],
  B8: [
    all('workflow/src/workflow.ts', ['beginRunOn', 'readRunStatus', 'writeStatus', 'step', 'claim', 'readStepRecord', 'isLegacyVoidRecord', 'recordStepOutput', 'clockOf', 'adoptClaim', 'runSideEffectStep', 'Workflow.attempt', 'Workflow.runResumable', 'forkWorkflowRun', 'copyForkedSteps', 'cancelWorkflowRun', 'hasStepRecords', 'getWorkflowRunStatus', 'listWorkflowRuns', 'readAttempts', 'bumpAttempts', 'retry']),
    fns(D('registry.ts'), 'assertWorkflowAdmissible', 'enterWorkflowRun', 'runWorkflowInner'),
    fns(D('model.ts'), 'workflowStatusKey'),
    fns(D('subject-view.ts'), 'withSubjectJournal'),
    all(D('journal-view.ts'), ['hidingView']),
    fns(D('organization.ts'), 'withRootScope', 'rootScopeParentOf'),
    fns(SRV, 'priorWork'),
    routes(SRV, 'GET /workflows/runs', 'POST /workflows/runs/:id/cancel'),
    routes(STU, 'GET /workflows/run/:runId', 'GET /workflows/:name/runs', 'GET /workflows/runs', 'POST /workflows/runs/:id/cancel', 'POST /workflows/:name/runs/:id/fork'),
  ],
  B9: [
    // "all" less the upgrade step, which revision 7 (PL65k) moves to B18
    all('scheduler/src/index.ts', ['runWorkflow', 'writeTrigger', 'fireCountAfterLoss', 'fireCountPastSwept', 'scheduleWorkflow', 'fireSlots', 'dispatchDue', 'failTrigger', 'listTriggers', 'transitionTrigger', 'moveTrigger', 'triggerEraser', 'scheduledForOf'], ['upgradeTriggers', 'schedulerUpgrade']),
    all('scheduler/src/root-journal.ts', ['rootJournal']),
    all('scheduler/src/workflow-waker.ts', ['createWorkflowWaker']),
    vague(STU, 'B9: "the scheduler view\'s routes" (studio/server.ts), no names'),
    created('cli/src/commands/triggers.ts'),
  ],
  B10: [
    all('auth-ee/src/user-store.ts', ['createJournalUserStore']),
    all('auth-ee/src/audit.ts', ['createJournalAuditSink', 'readRows']),
    all('auth-ee/src/postgres-user-store.ts'),
    vague('auth-ee/src/license.ts', 'B10: "the seat count\'s store reads and writes" (license.ts), no names'),
  ],
  B11: [
    fns(D('postgres-storage.ts'), 'PgRunJournal.incrBy', 'PgRunJournal.getCounters'),
    fns(D('mysql-storage.ts'), 'MyRunJournal.incrBy', 'MyRunJournal.getCounters'),
    fns(D('sqlite-storage.ts'), 'SqliteRunJournal.incrBy', 'SqliteRunJournal.getCounters'),
    fns(D('mongo-storage.ts'), 'MoRunJournal.incrBy', 'MoRunJournal.getCounters'),
    fns(D('journal.ts'), 'InMemoryJournal.incrBy', 'InMemoryJournal.getCounters'),
    all('cache/src/index.ts', ['createCache']),
    all('mcp/src/firewall.ts', ['matches', 'mcpFirewall']),
    created('cli/src/commands/mcp.ts'),
    fns(D('model.ts'), 'isOwnLessonRest'),
    vague(D('model.ts'), 'B11: "the person record keys\' callers (:473-488, IN2)" (model.ts), no names'),
    vague(D('contract/storage.ts'), 'B11: "the MetaStore implementations\' calls (:719)" (contract/storage.ts), no names'),
    fns(D('retention.ts'), 'sweepLog'),
    vague(SRV, 'B11: "the audit line (:1461)" (server/index.ts), no name'),
    routes(STU, 'GET /audit'),
    vague(STU, 'B11: "the suggestion endpoints" (studio/server.ts), no names'),
  ],
  B12: [
    // executePlan's thread steps: a branch entry (BRANCHES)
    fns(D('model.ts'), 'purgeTracesTo', 'purgeThreadNamespace'),
    fns(D('memory.ts'), 'BasicMemory.getWorkingMemory'),
    all('memory/src/agent-memory.ts', ['genId']),
    none('memory/src/observational.ts'),
    none('memory/src/working-memory.ts'),
    all('memory/src/migrate.ts', ['migrateWorkingMemoryKeys', 'migrateReservedRootThreads', 'moveThread']),
    all('rag/src/semantic-memory.ts', ['SemanticMemory.getWorkingMemory', 'SemanticMemory.setWorkingMemory']),
    fns(D('retention.ts'), 'purgeThread', 'threadIsTheirs', 'purgeThreadState', 'sweepThreads', 'threadIdsFromMemory'),
    vague(D('contract/storage.ts'), 'B12: "the MemoryStore port\'s implementations (:196)" (contract/storage.ts), no names'),
  ],
  B13: [
    all('events/src/index.ts', ['countUpTo', 'emit', 'createConsumer', 'listDeadEvents', 'retryDeadEvent', 'eventEraser']),
  ],
  B14: [
    // executePlan's organization steps (but the mark write): a branch entry (BRANCHES)
    all(D('erase.ts'), ['ownerAsker', 'holdsThread', 'listedThreads', 'reservedThreadsIn', 'findReservedRootThreads', 'memoryHome', 'subjectRuns', 'eraseSubject']),
    fns(D('retention.ts'), 'purgeOrganization', 'organizationTarget', 'purgePersonFamilies', 'xidShape', 'purgeResource'),
    fns(D('model.ts'), 'settleErasedRun'),
    created('cli/src/commands/erasures.ts'),
    created('cli/src/commands/keys.ts'),
    vague(STU, 'B14: "the lines around a person\'s deletion" (studio/server.ts), no names'),
  ],
  B15: [
    fns(STU, 'perOrg'),
    routes(STU, 'GET /organizations', 'GET /runs', 'GET /approvals', 'GET /events', 'GET /threads', 'GET /metrics/runs', 'POST /runs/:id/resume'),
    vague(STU, 'B15: "the live feed" (studio/server.ts), no name'),
    fns(D('metrics.ts'), 'readMetricsSummary'),
    fns(D('journal.ts'), 'runPages', 'isRunRecorded', 'asReaderJournal'),
    vague(D('journal.ts'), 'B15: "the run listings :921-1023" (journal.ts), no names beyond runPages, isRunRecorded, asReaderJournal'),
    routes(SRV, 'GET /runs', 'GET /usage', 'GET /threads', 'GET /threads/:id/messages'),
    vague('otel/src/index.ts', 'B15: "otel/src: its metrics export" (otel), no names'),
    all('cli/src/commands/studio.ts'),
  ],
  B16: [
    all('evals/src/datasets-manager.ts', ['createDatasetsManager']),
    none('evals/src/dataset.ts'),
    all('evals/src/score-run.ts', ['scoreRun']),
    all('optimizer/src/history.ts', ['saveExperiment', 'listExperiments', 'renderReport']),
    all('optimizer/src/diagnose.ts', ['diagnoseAgent']),
    all('optimizer/src/replay-agent.ts', ['replayAgent']),
    all('experiment/src/journal-of.ts', ['readerOf']),
    all('experiment/src/replay.ts', ['recordedResults', 'replayCounterfactual']),
    all('lab/src/journal.ts', ['usageOfRun']),
    all('lab/src/saved-scenarios.ts', ['scenarioOfRun', 'saveScenario', 'listScenarios', 'updateScenario', 'deleteScenario']),
    all('lab/src/studio.ts', ['studioLab']),
    all('lab/src/capsule.ts', ['runCapsule']),
    all('lab/src/thread-diagnose.ts', ['loadRun', 'ownTurnOf', 'threadRuns', 'threadPlan', 'diagnoseTurn']),
    vague(STU, 'B16: "the lab routes and studioApiApp/.../runs/:id/score" (studio/server.ts), no names'),
    all('cli/src/commands/eval.ts'),
  ],
  B17: [
    all('a2a/src/server.ts', ['createA2AServer']),
    none('a2a/src/index.ts'),
    all('channels/src/core.ts', ['channelRuntime', 'approvalRefusalNotice']),
    all('chat-adapter/src/messages.ts', ['textFromContent', 'readUIMessages']),
    all('studio/src/runner.ts', ['createStudioRunner']),
  ],
  B18: [
    fns('scheduler/src/index.ts', 'upgradeTriggers', 'schedulerUpgrade'),
    all('cli/src/commands/upgrade.ts'),
    all('cli/src/commands/doctor.ts'),
    all('cli/src/commands/adopt-org.ts'),
    // upgrade.ts: all but markUpgradeDue and dueNotes (B7)
    all(D('upgrade.ts'), ['isPackageStep', 'registerUpgradeSteps', 'dueJournal', 'clearUpgradeDue', 'ownerAsker', 'upgradeScopes', 'runTombstonesStep', 'runStatusPending'], ['markUpgradeDue', 'dueNotes']),
    none(D('adoption.ts')),
    all(D('org-storage.ts'), ['drainOwned', 'scopedRuns', 'scopedMemory', 'scopedVectors', 'scopedWork', 'scopedMeta', 'withOrgStorage', 'scopeConfigToOrg']),
    fns(D('organization.ts'), 'withOrg', 'prefixSql', 'prefixUpperBound'),
    fns(D('storage.ts'), 'toJournal', 'journalOf', 'composite'),
    fns(D('retention.ts'), 'listOrphanThreadState'),
    all(D('testing.ts'), ['journalConformance', 'requireReader', 'listAll', 'statusesFromRecords', 'runsFromRecords', 'snapshot', 'assertRemoved', 'killable', 'world', 'scope', 'storageConformance']),
  ],
};

// executePlan (model.ts) is listed BY BRANCH (PL66g, PL67d): the run step B6, the thread steps B12, the organization
// steps B14 but the marker write (`case 'org-marker'`), B2. A frame's line tells its branch.
export const BRANCHES = {
  'durable/src/model.ts#executePlan': [
    { branch: "case 'org-marker' (the mark write, model.ts:937)", package: 'B2', plan: 'PL67d' },
    { branch: "case 'run' (the run step, with the ownership-trace write)", package: 'B6', plan: 'PL66g' },
    { branch: "case 'thread-state' | 'thread-vectors' | 'thread-store' | 'thread-records'", package: 'B12', plan: 'PL66g' },
    { branch: "case 'org-partition' | 'org-owned' | 'org-records'", package: 'B14', plan: 'PL66g, PL67f' },
  ],
};

// GENERIC KEY HELPERS (PL69c): listed per caller, never "moved" in one package.
export const HELPERS = {
  'durable/src/model.ts#deleteExactKey': [
    { caller: 'durable/src/model.ts#executePlan (run step)', package: 'B6' },
    { caller: 'durable/src/model.ts#deleteOwnKeyed', package: 'B6' },
    { caller: 'durable/src/model.ts#purgeThreadNamespace', package: 'B12' },
    { caller: 'durable/src/model.ts#executePlan (thread-records step)', package: 'B12' },
    { caller: 'durable/src/model.ts#executePlan (org-records step)', package: 'B14' },
    { caller: 'durable/src/retention.ts#purgePersonFamilies', package: 'B14' },
  ],
};

// "deleted in B18, in no list" (2.12 intro): old port methods of the six store classes and InMemoryJournal.
const STORE_CLASS_FILES = new Set(['durable/src/postgres-storage.ts', 'durable/src/mysql-storage.ts', 'durable/src/sqlite-storage.ts', 'durable/src/libsql-storage.ts', 'durable/src/mongo-storage.ts', 'durable/src/in-memory-storage.ts']);
const ROUTE_CONTAINERS = new Set(['restApiApp', 'studioApiApp']);

// ---------------------------------------------------------------------------------------------------------------------
function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}
const baseCache = new Map();
function baseText(relFile) {
  if (!baseCache.has(relFile)) {
    let t = null;
    try { t = git(['show', `${BASE}:packages/${relFile}`]); } catch { t = null; }
    baseCache.set(relFile, t);
  }
  return baseCache.get(relFile);
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function exists(file, name) {
  const t = baseText(file);
  if (t === null) return `file ${file} does not exist at ${BASE}`;
  const parts = name.split('.');
  const last = parts[parts.length - 1];
  if (!new RegExp(`\\b${esc(last)}\\b`).test(t)) return `no "${last}" in ${file} at ${BASE}`;
  if (parts.length > 1 && !new RegExp(`\\b${esc(parts[0])}\\b`).test(t)) return `no "${parts[0]}" in ${file} at ${BASE}`;
  return null;
}
function routeExists(file, route) {
  const t = baseText(file);
  if (t === null) return `file ${file} does not exist at ${BASE}`;
  const p = route.slice(route.indexOf(' ') + 1);
  return t.includes(p) ? null : `route path "${p}" not in ${file} at ${BASE}`;
}

const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;
const stable = (v) => JSON.stringify(sortKeys(v), null, 1) + '\n';
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const uniq = (a) => [...new Set(a)].sort();

function planBlocks(planPath) {
  if (!existsSync(planPath)) return null;
  const t = readFileSync(planPath, 'utf8').split('\n');
  const start = t.findIndex((l) => l.startsWith('### B1 — '));
  const end = t.findIndex((l) => l.startsWith('### C — Closing'));
  if (start < 0 || end < 0) return null;
  const blocks = {};
  let cur = null, inb = false;
  for (const l of t.slice(start, end)) {
    const m = /^### (B\d+) — /.exec(l);
    if (m) { cur = m[1]; inb = false; blocks[cur] = []; continue; }
    if (cur && l.startsWith('- Engine files')) { inb = true; blocks[cur].push(l); continue; }
    if (inb && /^- \S/.test(l)) inb = false;
    if (inb) blocks[cur].push(l);
  }
  return Object.fromEntries(Object.entries(blocks).map(([k, v]) => [k, v.join('\n')]));
}

// ---------------------------------------------------------------------------------------------------------------------
export function buildBMap(opts = {}) {
  const planPath = opts.planPath ?? process.env.GNL_PLAN ?? PLAN_DEFAULT;
  const scan = readJson(join(TRIP, 'static-scan.json'));
  const rulings = readJson(join(TRIP, 'b-map.rulings.json'));
  try { git(['cat-file', '-e', `${BASE}^{commit}`]); } catch { throw new Error(`base line ${BASE} is not in this repository`); }

  // ---- the static scan: selected functions ---------------------------------------------------------------------------
  const builderDefs = new Set([
    ...Object.entries(scan.keyBuilders.functions).map(([n, f]) => `${f.replace(/^packages\//, '')}#${n}`),
    ...Object.entries(scan.keyBuilders.objectMembers).map(([n, f]) => `${f.replace(/^packages\//, '')}#${n}`),
  ]);
  const selected = new Map(); // key -> { uses:{builders,portMethods}, sites:[line] }
  const containers = new Map(); // file -> { sites }
  const excluded = { storeClasses: new Set(), builderDefinitions: new Set() };
  for (const e of scan.entries) {
    if (e.category === 'port-method' && e.receiverKind === 'other') continue;
    const file = e.file.replace(/^packages\//, '');
    const fn = e.enclosingFunction.replace(/#anon$/, '');
    const key = `${file}#${fn}`;
    if (ROUTE_CONTAINERS.has(fn)) {
      const c = containers.get(file) ?? { sites: [] };
      c.sites.push(`${e.line}:${e.name}`);
      containers.set(file, c);
      continue;
    }
    if (builderDefs.has(key)) { excluded.builderDefinitions.add(key); continue; }
    if (STORE_CLASS_FILES.has(file) || key.startsWith('durable/src/journal.ts#InMemoryJournal.')) {
      excluded.storeClasses.add(key);
      // kept in `selected` too: a first-cut list may name it (constructors, incrBy, ...); removed below when no list does
    }
    const s = selected.get(key) ?? { builders: new Set(), portMethods: new Set(), sites: [] };
    (e.category === 'key-builder' ? s.builders : s.portMethods).add(e.name);
    s.sites.push(e.line);
    selected.set(key, s);
  }

  // ---- (1) the first cut -> packages ------------------------------------------------------------------------------------
  const listed = new Map(); // key -> Set(packages)
  const add = (key, pkg) => { if (!listed.has(key)) listed.set(key, new Set()); listed.get(key).add(pkg); };
  const violations = [];
  const vagueEntries = [];
  const newFiles = [];
  const noneFiles = [];
  const routeEntries = [];
  const listedNotSelected = [];
  const transcription = [];
  const blocks = planBlocks(planPath);

  for (const [pkg, entries] of Object.entries(FIRST_CUT)) {
    const blockText = blocks?.[pkg];
    for (const en of entries) {
      if (en.created) { newFiles.push(`${pkg}: ${en.file}`); continue; }
      if (en.none) { noneFiles.push(`${pkg}: ${en.file}`); continue; }
      if (en.vague) { vagueEntries.push({ package: pkg, file: en.file, text: en.vague }); continue; }
      if (en.routes) {
        for (const r of en.routes) {
          routeEntries.push({ package: pkg, file: en.file, route: r });
          const bad = routeExists(en.file, r);
          if (bad) violations.push({ kind: 'missing', function: `${en.file}#route ${r}`, package: pkg, why: bad });
          if (blockText && !blockText.includes(r.slice(r.indexOf(' ') + 1).split('/').pop())) transcription.push(`${pkg}: route ${r} not in the plan text`);
        }
        continue;
      }
      const names = [...(en.names ?? [])];
      const but = new Set(en.but ?? []);
      const keys = new Set(names.map((n) => `${en.file}#${n}`));
      if (en.all) {
        for (const k of selected.keys()) {
          if (k.startsWith(`${en.file}#`) && !excluded.storeClasses.has(k) && !but.has(k.slice(en.file.length + 1))) keys.add(k);
        }
      }
      for (const k of keys) {
        const name = k.slice(en.file.length + 1);
        if (!selected.has(k) || names.includes(name)) {
          // a listed name: exists at the base line?
          if (names.includes(name)) {
            const bad = exists(en.file, name);
            if (bad) violations.push({ kind: 'missing', function: k, package: pkg, why: bad });
            if (!selected.has(k)) listedNotSelected.push(`${pkg} ${k}`);
            const seg = name.split('.').pop();
            if (blockText && !new RegExp('`[^`]*\\b' + esc(seg) + '\\b[^`]*`').test(blockText)) transcription.push(`${pkg}: ${k} is not backticked in the plan text`);
          }
        }
        add(k, pkg);
      }
      for (const b of but) if (blockText && !new RegExp('`[^`]*\\b' + esc(b.split('.').pop()) + '\\b[^`]*`').test(blockText)) transcription.push(`${pkg}: leave-out ${en.file}#${b} not in the plan text`);
    }
  }

  // ---- (2) the rulings ---------------------------------------------------------------------------------------------------
  const rulingErrors = [];
  const appliedRulings = [];
  for (const mv of rulings.moves ?? []) {
    const key = mv.function;
    if (!mv.ruling) { rulingErrors.push(`move of ${key} names no ruling`); continue; }
    const cur = listed.get(key);
    if (!cur || cur.size !== 1 || !cur.has(mv.from)) { rulingErrors.push(`move of ${key}: not listed only in ${mv.from} (now ${cur ? [...cur].join(',') : 'none'})`); continue; }
    listed.set(key, new Set([mv.to]));
    appliedRulings.push({ kind: 'move', function: key, from: mv.from, to: mv.to, ruling: mv.ruling });
  }
  for (const as of rulings.assign ?? []) {
    if (!as.ruling) { rulingErrors.push(`assignment of ${as.function} names no ruling`); continue; }
    add(as.function, as.package);
    appliedRulings.push({ kind: 'assign', function: as.function, to: as.package, ruling: as.ruling });
  }

  // ---- (3) checks ------------------------------------------------------------------------------------------------------------
  const exempt = new Set([...Object.keys(BRANCHES), ...Object.keys(HELPERS)]);
  for (const k of exempt) if (listed.has(k)) violations.push({ kind: 'duplicate', function: k, package: [...listed.get(k)].join(','), why: 'branch- or helper-listed function also appears in a plain list' });
  for (const [k, pk] of listed) {
    if (pk.size > 1 && !exempt.has(k)) violations.push({ kind: 'duplicate', function: k, package: [...pk].sort().join(','), why: `in ${pk.size} lists` });
  }
  for (const k of [...selected.keys()].sort()) {
    if (listed.has(k) || exempt.has(k)) continue;
    if (excluded.storeClasses.has(k)) continue;
    const s = selected.get(k);
    violations.push({ kind: 'unlisted', function: k, package: '', why: `selected by the static scan (${[...s.portMethods, ...s.builders].sort().slice(0, 6).join(', ')}), in no list` });
  }
  for (const [file, c] of [...containers].sort()) {
    const inFile = new Set(routeEntries.filter((r) => r.file === file).map((r) => r.package));
    violations.push({ kind: 'route-sites', function: `${file}#<route container>`, package: [...inFile].sort().join(','), why: `${c.sites.length} scan sites inside the route container, the scan names no route; packages listing routes of the file: ${[...inFile].sort().join(', ') || 'none'}` });
  }
  for (const v of vagueEntries) violations.push({ kind: 'vague', function: `${v.file}#?`, package: v.package, why: v.text });
  // keep only violations that no ruling answers (an `assign` answers an unlisted function; a `move` answers a duplicate)
  const open = violations.filter((v) => {
    if (v.kind === 'unlisted' && listed.has(v.function)) return false;
    return true;
  });

  // ---- output ---------------------------------------------------------------------------------------------------------------
  const functions = {};
  for (const [k, pk] of [...listed].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const s = selected.get(k);
    if (excluded.storeClasses.has(k) && !s) continue;
    functions[k] = {
      package: pk.size === 1 ? [...pk][0] : [...pk].sort().join('+'),
      ...(s ? { builders: [...s.builders].sort(), portMethods: [...s.portMethods].sort() } : { selectedByScan: false }),
    };
  }
  const perPackage = {};
  for (const p of Object.keys(FIRST_CUT)) perPackage[p] = 0;
  for (const f of Object.values(functions)) if (perPackage[f.package] !== undefined) perPackage[f.package]++;
  for (const b of Object.values(BRANCHES)) for (const x of b) perPackage[x.package] = (perPackage[x.package] ?? 0);
  const openItems = open
    .map((v) => ({ kind: v.kind, function: v.function, package: v.package, why: v.why }))
    .sort((a, b) => (a.kind + a.function + a.package < b.kind + b.function + b.package ? -1 : 1));

  const result = {
    note: 'Generated by scripts/build-b-map.mjs from the first cut of plan 2.12, b-map.rulings.json and static-scan.json; nobody edits it. Families are not in the static scan: each function carries the key builders and port methods the scan finds in its body.',
    baseLine: BASE,
    counts: { functionsListed: Object.keys(functions).length, perPackage, openItems: openItems.length, openItemsByKind: Object.fromEntries(uniq(openItems.map((o) => o.kind)).map((k) => [k, openItems.filter((o) => o.kind === k).length])), selectedByScan: selected.size - excluded.storeClasses.size },
    functions,
    branches: BRANCHES,
    genericKeyHelpers: HELPERS,
    routes: routeEntries.sort((a, b) => (a.package + a.file + a.route < b.package + b.file + b.route ? -1 : 1)),
    newFiles: newFiles.sort(),
    noFunctionBySelectionRule: noneFiles.sort(),
    listedButNotSelectedByScan: uniq(listedNotSelected),
    excludedFromSelection: {
      note: 'deleted in B18, in no list (2.12 intro)',
      storeClassMethodsNotListed: [...excluded.storeClasses].filter((k) => !listed.has(k)).sort().length,
      keyBuilderDefinitions: [...excluded.builderDefinitions].sort().length,
    },
    rulingsApplied: appliedRulings,
    openItems,
  };
  return { result, text: stable(result), transcription, rulingErrors, open, violations };
}

// ---------------------------------------------------------------------------------------------------------------------
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const { result, text, transcription, rulingErrors, openItems = result.openItems } = buildBMap();
  const out = join(TRIP, 'b-map.json');
  const pinFile = join(TRIP, 'b-map.open-items.json');
  if (args.includes('--check')) {
    const cur = existsSync(out) ? readFileSync(out, 'utf8') : '';
    if (cur !== text) { console.error('b-map.json is not what the derivation gives'); process.exit(1); }
  } else {
    writeFileSync(out, text);
    if (args.includes('--pin')) writeFileSync(pinFile, stable(openItems));
  }
  console.log(`B-MAP at ${BASE}: ${result.counts.functionsListed} functions listed (${result.counts.selectedByScan} selected by the scan)`);
  console.log('per package: ' + Object.entries(result.counts.perPackage).map(([p, n]) => `${p}=${n}`).join(' '));
  console.log(`branch-listed: ${Object.keys(BRANCHES).join(', ')}; generic key helpers (per caller): ${Object.keys(HELPERS).join(', ')}`);
  if (transcription.length) { console.log(`\nTRANSCRIPTION vs the plan text (${transcription.length}):`); for (const t of transcription) console.log('  ' + t); }
  if (rulingErrors.length) { console.log(`\nRULING ERRORS (${rulingErrors.length}):`); for (const t of rulingErrors) console.log('  ' + t); }
  console.log(`\nOPEN ITEMS (${openItems.length}) by kind: ${JSON.stringify(result.counts.openItemsByKind)}`);
  for (const o of openItems) console.log(`  [${o.kind}] ${o.function}${o.package ? ` (${o.package})` : ''}: ${o.why}`);
  if (transcription.length || rulingErrors.length) process.exitCode = 1;
}

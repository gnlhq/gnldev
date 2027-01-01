import { AsyncLocalStorage } from 'node:async_hooks';
import { runRecordKey, runRecordPrefix, runIdFamilyOf, runIdentity, UNKNOWN, readRunMemoryLayout, readRunInput, readRunMemoryContext, assertTombstoneTtl, recordsOf, type MemoryLayoutReading } from '@gnldev/durable';
import { randomUUID } from 'node:crypto';
import { toFetchHandler, type FetchHandler } from './handler.js';
import { Hono, type Context } from 'hono';
import type { SSEStreamingApi } from 'hono/streaming';
import { sseResponse } from './sse.js';

import { STUDIO_ERROR_CODES } from './error-codes.js';
import { isOrganizationRegistered, withRootScope, ORG_KEY_PREFIX, parseOrganizationKey, orgPrefix, asReaderJournal, reconstructState, forkRun, beginFork, settleModelContent, getRunCost, withOrg, appendAuditLine, readAuditPage, purgeRun, isRealRun, purgeOrganization, OrganizationNotFoundError, registerOrganizationOnStore, listOrganizationsOnStore, sweepRuns, sweepLog, listOrphanThreadState, readPolicy, writePolicy, writePricing, effectivePricingTable, DEFAULT_PRICING, readPricing, readBudget, readOwnBudget, writeBudget, regressionReport, knownModelProviders, getNetworkTrace, RunLimitExceededError, ToolLoopDetectedError, WIRE_ERROR_STATUS, blockedErrorCode, upstreamFailure, upstreamWire, readProcessorReports, readIncidents, agentVisibleToOrg, readMetricsSummary, listRunMetrics, isRunRecorded, cancelAgentRun, listAgentRegistry, approveAgent, blockAgent, callerConflictCode, endAnswerOf, FINISHED_ERROR_CODES, surfacedInterrupts, isOutcomeQuestion, resolveApprovals as dResolveApprovals, hasRunProbe, runOwnerOf, LIMIT_ERROR_CODES, requestRefusal, splitMemoryForOrganization, MemoryNotSplittableError, eraseSubject, subjectRuns, toJournal, decodeStepRecord, listWorkflowRunRows, cancelWorkflowRunFromStudio, forkWorkflowRunFromStudio, workflowStepOutputOf, listWorkflowStepRows, workflowRunStatusOf, WORKFLOW_RUN_STATUSES, checkEvalThresholds, describeEvalFailure, readRunOutcome, type WorkflowRunRow, InMemoryJournal, readJsonObject, isRunCursor, pageRunsFromArray, userIdOf, threadOwnerOf, errorTextOf, stepsInDoubt, resolveStepInDoubt, runLeftOpen, DID_NOT_RUN_CONFIRMATION } from '@gnldev/durable';
import type { ToolCallState } from '@gnldev/durable/states';
import type { PolicyDoc, PolicyRule, BudgetLimit, PricingDoc, AuditTargetKind } from '@gnldev/durable';
import type { JournalReader, Journal, Memory, WorkflowLike, MetricsRunRow, Caller, Storage, SubjectEraser, RunSummary, RunChange, Interrupt } from '@gnldev/durable';
import { makeGate, normalizeAuth, bindsIdentity, principalOf, isPlatformAdmin, principalScope, assertAssignablePrivileges, isPrincipalKind, callerKind, actorIdOf, engineCallerOf, answererOf, markRefusal, decisionNotRecorded, type AuthProvider, type Principal, type PrincipalKind, type RefusalReason, type EngineAnswerer } from '@gnldev/auth';
import { listTriggers } from '@gnldev/scheduler';
import { mountSpa, notBuiltHtml } from './spa.js';
import { openapiSpec, swaggerHtml } from './swagger.js';
import { pipeAgentStream } from './sse.js';
import { refuseUnknownNames } from '@gnldev/options';
import { CREATE_STUDIO_API_NAMES, CREATE_STUDIO_ADMIN_NAMES, CREATE_STUDIO_APP_NAMES, refuseStudioBagNames, RETENTION_NAMES } from './option-names.js';

/**
 * The request body as a JSON object (@gnldev/durable `readJsonObject`), or the 400 that says it is not
 * one. A body that was not JSON used to be read as `{}` and fail on a field it seemed to lack.
 */
async function jsonBody(c: Context): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  const read = readJsonObject(await c.req.text());
  return read.ok ? read : { ok: false, response: c.json({ error: read.error, code: read.code }, 400) };
}

/**
 * Is this `<runId>:wf:<rest>` key a STEP, or one of the engine's bookkeeping records?
 *
 * The rule belongs to @gnldev/workflow: `isEngineRecordKey(rest)` decides it, and a workflow refuses at
 * build every step whose key it calls an engine record, so this answer and the builder cannot
 * disagree about a step. This is `!isEngineRecordKey(rest)`, written out rather than imported because
 * the studio core does not import @gnldev/workflow (an optional peer — see `@gnldev/studio/workflow`);
 * test/workflow-ghost-steps.test.ts runs both over the same keys so the copy cannot drift.
 *
 * The Studio readers once skipped only the literal `_suspend`, so a run whose retry fell back to a
 * substitute rendered four rows for one step — the output, the counter, the marker, and the substitute.
 */
export function isWorkflowStepKey(rest: string): boolean {
  if (rest.startsWith('_') || rest.includes(':_')) return false;
  return !rest.endsWith(':attempts');
}

/**
 * The keys a workflow fork copies — @gnldev/workflow's `forkedStepKeys`, pinned here for the same
 * reason as `isWorkflowStepKey` above (the core does not import the optional peer), and held to it by
 * test/workflow-fork-parity.test.ts. A key travels when it is a step's (not bookkeeping) and its
 * top-level owner is kept; a `:_fallback` marker travels only with its output.
 *
 * The fork door once decided ownership itself — the FIRST step id the key started with — so a fork
 * keeping `a` took `a:x`, a step of its own, and the fork replayed it instead of running it; and it
 * copied retry counters and side-effect claims the engine's fork leaves behind.
 */
export function forkedWorkflowStepKeys(rests: Iterable<string>, stepIds: readonly string[], kept: Iterable<string>): string[] {
  const ids = new Set(stepIds);
  const keep = new Set(kept);
  const all = new Set(rests);
  const ownerOf = (rest: string): string | undefined => {
    if (ids.has(rest)) return rest;
    for (let i = rest.length - 1; i > 0; i--) {
      const ch = rest.charCodeAt(i);
      if (ch !== 58 && ch !== 47 && ch !== 35 && ch !== 91) continue; // ':' '/' '#' '['
      const head = rest.slice(0, i);
      if (ids.has(head)) return head;
    }
    return undefined;
  };
  const travels = (rest: string) => isWorkflowStepKey(rest) && keep.has(ownerOf(rest) as string);
  const out: string[] = [];
  for (const rest of all) {
    if (rest.endsWith(':_fallback')) {
      const subject = rest.slice(0, -':_fallback'.length);
      if (all.has(subject) && travels(subject)) out.push(rest);
    } else if (travels(rest)) out.push(rest);
  }
  return out;
}
/** Scheduler view trigger row (same shape as @gnldev/scheduler `listTriggers` — see GET /scheduler/triggers). */
export type { TriggerInfo } from '@gnldev/scheduler';

/**
 * `ctx.orgId` is the organization the CALLER is scoped to, when there is one.
 *
 * Studio's read surface is organization-scoped: `GET /runs` lists `r1`, not `org:acme:r1`, because the
 * scoped journal strips the prefix. The host's callback, however, holds the ROOT journal — so handing it
 * the bare `r1` sent it looking for a key that only exists as `org:acme:r1:input`, and the Approve
 * button answered 500 for exactly the multi-org administrator the feature is sold to. Measured:
 * `GET /runs` → [{runId:'r1'}], `POST /runs/r1/resume` → 500 "no recorded input for runId r1".
 *
 * Passing the physical id instead would have leaked the prefix into every host that has no organizations
 * and made the id the host sees depend on who called. The org travels separately, and a host that
 * ignores it behaves exactly as before — which is why this is a third parameter and not a changed one.
 */
/**
 * The caller of a Studio with no principal model — no auth provider (local development), or one that
 * binds no identity (the `{read,write}` pair): whoever got past it is the operator, because nothing
 * else exists. A principal, so it goes through the same mapping (`engineCallerOf`) as every caller.
 */
const SINGLE_OPERATOR: Principal = Object.freeze({ kind: 'operator', roles: [] as string[] });

export interface StudioCallbackCtx {
  orgId?: string;
  /**
   * WHO the engine runs this for — the engine's `Caller`, mapped from the request's principal the one
   * way every door maps it (@gnldev/auth `engineCallerOf`, ADR-0002). Studio admits operators only, so
   * this is staff in the caller's organization — or, when the operator names a user in the request
   * (the playground's `resourceId`), that user: staff speaks FOR her on that request.
   *
   * Pass it to the engine as the call's caller (`createStudioRunner` does: it seals it into the run's
   * context). A host bridge that ignores it runs its calls as nobody (`unknown`), which the engine
   * keeps closed. It is not `actor` below: `actor` names who clicked, `caller` is whose work it is.
   */
  caller?: Caller;
  /**
   * KİM sürüyor — Studio'nun kendi kimliği (`actorOf`: principal id → x-gnl-actor → role:<rol> → 'anon').
   *
   * Motorda zaten bir sahiplik kilidi var (run.ts, RunActorMismatchError): bir koşum `actor` ile
   * damgalanmışsa, FARKLI bir `actor` onu yeniden süremez. Kilit iki ismin de dolu olmasını ister —
   * damga vardı ama Studio kendini hiç tanıtmadığı için kontrol HİÇ ateşlenmiyordu. Host bunu
   * `resumeRun`'a geçirdiğinde ayrım kendiliğinden doğar:
   *   sahipli koşum (müşterinin) + operatör kimliği → reddedilir
   *   sahipsiz koşum (batch/scheduler)             → operatör cevaplayabilir
   * Yeni bir kural değil; var olan kilidin karşı tarafını doldurmak.
   * Host bu alanı yok sayarsa davranış bugünküyle birebir aynı kalır (eklemeli).
   */
  actor?: string;
  /**
   * WHO is answering — the request's principal as the engine's `Answerer` (@gnldev/auth `answererOf`):
   * an operator answers as staff, named `operator:<id>`. `caller` is whose work it is; this is who clicked,
   * and it is what the engine reads to decide whether the answer may be given (`approve` is for staff only)
   * and what the approval record names. Forward it to the engine as the run's `answerer`
   * (`createStudioRunner` does). A bridge that ignores it is read as its `caller`.
   */
  answerer?: EngineAnswerer;
}

export type StudioResume = (
  runId: string,
  approvals: Record<string, boolean>,
  ctx?: StudioCallbackCtx,
) => Promise<{ text?: string; interrupts?: unknown[]; finishReason?: string }>;

export type StudioChat = (
  message: string,
  opts?: { runId?: string },
  /** The calling organization — see StudioAgentRunner.run. */
  ctx?: StudioCallbackCtx,
) => Promise<{ runId?: string; text?: string; interrupts?: unknown[]; finishReason?: string }>;

/** Metadata for a single tool (for the Tools view + agent context panel). */
export interface ToolMeta {
  name: string;
  description?: string;
  /** JSON Schema (if the app supplied `toJsonSchema`); otherwise undefined. */
  inputSchema?: unknown;
  /** True if an agent using this tool has a guard (test-run respects the guard). */
  guarded?: boolean;
}

/** Flat tool list item: which agents use it + whether it's shared. */
export interface ToolListItem extends ToolMeta {
  agents: string[];
  shared: boolean;
}

/** Agent metadata (for the playground selector; the model object is hidden → string id / 'custom'). */
export interface AgentMeta {
  name: string;
  model: string;
  system?: string;
  hasTools: boolean;
  maxSteps: number;
  /** Tools this agent sees (shared + agent-specific); filled in by createStudioRunner. */
  tools?: ToolMeta[];
  /** Orgs this org-scoped agent belongs to (UI label + visibility filter); undefined for global agents. */
  orgs?: string[];
}

/**
 * Playground runner (duck-typed): lets studio run an agent from the browser. Produced from a createGnl
 * instance via `createStudioRunner` — the studio core does not require createGnl at runtime.
 */
export interface StudioAgentRunner {
  listAgents (): Promise<AgentMeta[]> | AgentMeta[];
  /**
   * `ctx.orgId` is the organization the caller is acting for, supplied on every call.
   *
   * These four entry points — `run`, `stream`, `runTool`, `runWorkflow`, plus `StudioChat` and
   * `StudioDatasets.run` below — received NOTHING about the caller, unlike `queue.retry`,
   * `cache.invalidate` and the workflow store, which all take a `StudioCallbackCtx`. So a host runner
   * could not behave differently per organization even if it wanted to, and nothing could prove it had
   * been told which one it was acting for. The journal it writes through is already scoped, so this is
   * not where isolation comes from; it is what makes the runner's own behaviour attributable.
   *
   * Optional, so every existing host implementation stays valid — a function of fewer parameters is
   * assignable to one declaring more.
   */
  run (name: string, opts: { runId: string; prompt?: string; messages?: unknown; threadId?: string; resourceId?: string; actor?: string; approvals?: Record<string, boolean>; model?: string; temperature?: number; topP?: number; system?: string; tools?: string[] }, ctx?: StudioCallbackCtx): Promise<{ text?: string; interrupts?: unknown[]; finishReason?: string }>;
  stream?(name: string, opts: { runId: string; prompt?: string; messages?: unknown; threadId?: string; resourceId?: string; actor?: string; approvals?: Record<string, boolean>; model?: string; temperature?: number; topP?: number; system?: string; tools?: string[]; stream?: { reasoning?: boolean } }, ctx?: StudioCallbackCtx): Promise<any>;
  /** If given, the Tools view shows the tool list. */
  listTools?(): Promise<ToolListItem[]> | ToolListItem[];
  /** If given, tools can be run for TEST purposes (respects the guard; opts.durable → writes to the
   *  journal; opts.approve → approve/deny and resume a suspended durable test). */
  runTool?(
    name: string,
    input: unknown,
    opts?: { durable?: boolean; approve?: { runId: string; toolCallId: string; approved: boolean } },
    ctx?: StudioCallbackCtx,
  ): Promise<{ result?: unknown; error?: string; blocked?: 'deny' | 'approval'; runId?: string }>;
  /** True when runTool's durable mode is supported (a journal exists). */
  toolExecDurable?: boolean;
  /** If given, the Workflows view lists workflow definitions. */
  listWorkflows?(): WorkflowMeta[] | Promise<WorkflowMeta[]>;
  /** If given, workflows can run durably; if opts.runId is given, RESUMES the SAME run.
   * P0.4 opts.resume delivers typed HITL payloads (see @gnldev/workflow's
   *  waitForResume); a canceled run (durable cancel or an aborted signal upstream) reports `canceled`. */
  runWorkflow?(
    name: string,
    input: unknown,
    opts?: { runId?: string; maxSteps?: number; resume?: Record<string, unknown> },
    ctx?: StudioCallbackCtx,
  ): Promise<{ runId: string; output?: unknown; suspended?: boolean; paused?: boolean; canceled?: boolean; stepId?: string; reason?: unknown; steps: { id: string; kind: string; output: unknown }[] }>;
}

/**
 * For the Memory/Threads view (optional): the slice of @gnldev/durable's `Memory` this page calls.
 *
 * PICKED from `Memory`, not restated. This used to be Studio's own interface, and it drifted from the
 * object it describes twice: `listThreads(resourceId?: string)` where AgentMemory reads
 * `opts.resourceId` (every user's threads served under one user's filter), then `truncateMessages`
 * where AgentMemory says `truncateMessagesAfter` (the route answered 501 for every AgentMemory). A
 * shape declared on the caller's side has no one to disagree with; picked from the owner's interface,
 * a rename on either side is a compile error. @gnldev/memory's `AgentMemory` satisfies it as-is, and
 * so do `BasicMemory` and rag's `SemanticMemory` (which have no thread listing — the page shows none).
 */
export type StudioMemory = Pick<Memory, 'getMessages' | 'getWorkingMemory' | 'listThreads' | 'listAllThreads' | 'updateThread' | 'deleteThread' | 'truncateMessagesAfter'>;

/**
 * A host-supplied store, as an object or as a function of the calling organization.
 *
 * The OBJECT form is one store for the whole deployment: it serves the root/operator scope and a
 * single-tenant deployment. For an organization-scoped caller the object is split by the one rule
 * @gnldev/durable owns (`splitMemoryForOrganization`) when it is a `memory` that can be (AgentMemory), and
 * refused otherwise (`memory` — 500 `memory_not_splittable`; every OTHER host object — 403
 * `org_scope_refused`). The FUNCTION form is how an organization's data reaches Studio: Studio calls it once per
 * organization (`orgId` undefined for the root/operator scope), caches the result, and serves each
 * organization's requests only from the store it obtained for that organization.
 *
 * There is deliberately no third way. Every one of these stores used to accept `orgScoped: true` — the
 * host's word that its ONE object honoured the organization it was handed — and that word could not be
 * checked: `memory` is never handed the organization at all (measured: with the flag set, globex read
 * and deleted acme's thread), and the others receive it as a `ctx` argument nothing obliges them to
 * read. A store Studio obtained FOR an organization needs no such promise.
 */
export type StudioScopedOption<T> = T | ((scope: { orgId?: string }) => T);

/**
 * `memory` as an object, or as a function that returns the calling organization's memory (see
 * `StudioScopedOption`). The function form is how an organization's conversations reach Studio:
 * `({ orgId }) => memoryPreset(orgId ? withOrgStorage(storage, orgId) : storage)` — the storage view
 * prefixes every thread id, so one organization cannot name another's thread.
 */
export type StudioMemoryOption = StudioScopedOption<StudioMemory>;

/**
 * Resolves a `StudioScopedOption`: the object itself, or — for the function form — the store the
 * function returns for that organization, built once per organization and kept. A factory that throws
 * caches nothing, so the next request asks again; it never falls back to another organization's store.
 */
function perOrg<T>(opt: StudioScopedOption<T> | undefined): (orgId: string | undefined) => T | undefined {
  if (typeof opt !== 'function') return () => opt;
  const factory = opt as (scope: { orgId?: string }) => T;
  const built = new Map<string | undefined, T>();
  return (orgId) => {
    const key = orgId || undefined;
    if (built.has(key)) return built.get(key);
    const store = factory(key ? { orgId: key } : {});
    built.set(key, store);
    return store;
  };
}

/** Introspection for a single workflow (Workflows view). */
export interface WorkflowMeta {
  name: string;
  steps: { id: string; kind?: string }[];
  /** INPUT metadata the workflow expects; the `/workflows` route fills this from the `workflowInputs` option. */
  input?: { schema?: unknown; example?: unknown; description?: string };
  /** 'code' = defined in code (read-only), 'managed' = managed via the Studio editor. */
  source?: 'code' | 'managed';
  description?: string;
}

/** For the Workflows view (optional). The app extracts its own workflows via `w.build()` and provides them. */
export interface StudioWorkflows {
  listWorkflows (): Promise<WorkflowMeta[]> | WorkflowMeta[];
}

/** A managed workflow step — created/edited via the Studio editor. */
export interface WorkflowStepDef {
  id: string;
  agentName: string;
  /** Prompt template: {{input}} = initial input, {{prev}} = previous step's output. */
  prompt?: string;
}
/** A managed workflow definition — stored persistently via Studio CRUD. */
export interface WorkflowDef {
  name: string;
  description?: string;
  steps: WorkflowStepDef[];
  createdAt?: number;
  updatedAt?: number;
}
/** A single (immutable) version of a managed agent — promote only moves the pointer. */
export interface AgentVersion {
  version: number;
  model: string;
  system?: string;
  maxSteps?: number;
  /** Version note (what changed). */
  note?: string;
  createdAt: number;
}
/** Managed agent record: version history + active (prod) version number (null = never promoted). */
export interface ManagedAgentRecord {
  name: string;
  active: number | null;
  versions: AgentVersion[];
}

/** Managed workflow store — if not given, a writable journal is used automatically. */
export interface StudioWorkflowStore {
  /**
   * Every method is handed the calling organization (`wfStoreFor` binds it), as information. It is
   * not what lets this store serve organizations: one object serves the root/operator scope, and
   * organizations need `workflowStore` as a function of the organization (`StudioScopedOption`).
   * Optional, so a host implementation that ignores it still satisfies the interface.
   */
  list (ctx?: StudioCallbackCtx): Promise<WorkflowDef[]> | WorkflowDef[];
  get (name: string, ctx?: StudioCallbackCtx): Promise<WorkflowDef | undefined> | WorkflowDef | undefined;
  set (def: WorkflowDef, ctx?: StudioCallbackCtx): Promise<void> | void;
  delete (name: string, ctx?: StudioCallbackCtx): Promise<void> | void;
}

/**
 * Compiles a managed WorkflowDef into an executable WorkflowLike. The host passes `compileManagedWorkflow`
 * from `@gnldev/studio/workflow` (the @gnldev/workflow import is isolated there so the studio core stays decoupled).
 * If given, managed workflows run with the SAME engine as code workflows (each step is journaled → exactly-once,
 * suspend/resume, poll-to-stream/history/inspector all work the same way).
 */
export type CompileWorkflowFn = (
  def: WorkflowDef,
  runAgent: (name: string, opts: { runId: string; prompt?: string }) => Promise<{ text?: string }>,
  input: unknown,
) => WorkflowLike;

/** A single score result (Scorers view). */
export interface ScoreRunResultLike {
  output?: string;
  scores: Record<string, { score: number; reason?: string }>;
}

/**
 * For the Scorers/Evals view (optional). The app supplies scorer names + a scoring function
 * (internally calls @gnldev/evals `scoreRun(reader, runId, scorers, {expected})` → studio has no dependency on evals).
 */
export interface StudioScorers {
  list (): Promise<string[]> | string[];
  score (runId: string, scorerNames: string[], opts?: { expected?: string }): Promise<ScoreRunResultLike> | ScoreRunResultLike;
}

/** Eval dataset info (for the Evals view list). */
export interface DatasetMeta { id: string; cases: number; description?: string }
/** A dataset eval suite result (structurally compatible with @gnldev/evals `evalDataset` output). */
export interface EvalDatasetResultLike {
  datasetId: string;
  /** `error`: the case did not finish. Pass it on as `evalDataset` gives it: the promote gate rejects on it. */
  cases: { caseId: string; output: string; scores: Record<string, { score: number; reason?: string }>; error?: string }[];
  aggregate: Record<string, number>;
}
/**
 * For the Evals/datasets view (optional). The app supplies a dataset list + a runner (internally calls
 * @gnldev/evals `evalDataset(...)` → studio has no dependency on evals).
 */
export interface StudioDatasets {
  list (): Promise<DatasetMeta[]> | DatasetMeta[];
  /** `ctx.orgId` is the calling organization — see StudioAgentRunner.run. */
  run (id: string, opts?: { scorers?: string[] }, ctx?: StudioCallbackCtx): Promise<EvalDatasetResultLike> | EvalDatasetResultLike;
}

/** An MCP server's definition as given to studio (MCP Servers view). */
export interface StudioMcpServer {
  id: string;
  name?: string;
  client: { listTools (): Promise<{ tools: { name: string; description?: string; inputSchema?: unknown }[] }> };
}

/** Queue/Jobs view: summary of background jobs (fed by @gnldev/queue listJobs). */
export interface StudioJob { id: string; type: string; status: string; attempts: number; }
export interface StudioQueue {
  /** `ctx.orgId` is the calling organization — supplied on every call, as information (see
   *  `StudioScopedOption` for how a queue serves organizations). */
  listJobs (ctx?: StudioCallbackCtx): Promise<StudioJob[]> | StudioJob[];
  /**
   * If given, `POST /jobs/:id/retry` works (the host typically wraps @gnldev/queue's `retryJob(work, id)`):
   * re-queues a failed (dead-letter/qfail) job as a NEW job with the original type/payload, and returns
   * the new job id. Returns `null` if the job isn't found OR isn't yet terminal-failed (pending/done — to
   * prevent DOUBLE-RUNNING it); the server reflects this as a 409.
   */
  retry?(id: string, ctx?: StudioCallbackCtx): Promise<string | null> | string | null;
}

/**
 * Dead-letter view: one quarantined delivery, shaped exactly like @gnldev/events' `DeadEvent`.
 *
 * Addressed by the TRIPLE `(topic, consumer, id)`, not by an id — a queue hands one job to one
 * worker, but a topic FANS OUT, so the same event is quarantined separately for every consumer whose
 * handler failed on it. An id alone names N records, and releasing "the" one would be a guess.
 */
export interface StudioDeadEvent {
  id: string;
  topic: string;
  consumer: string;
  /**
   * `quarantined` = parked, not being delivered. `released` = handed back, awaiting the next poll.
   * `delivered` = it eventually succeeded; the record survives as history (dead-letter history is
   * permanent for audit, same choice as the queue's `qfail`).
   */
  status: 'quarantined' | 'released' | 'delivered';
  /**
   * The last handler error, as @gnldev/events stringified it — `String(err?.message ?? err)`, the
   * message and nothing else (no stack). NOT configuration: it is text the HOST's handler produced
   * while running on `payload`, so it carries whatever that code chose to say about the data.
   *
   * That is not a hypothetical. Every validation library in common use quotes the value it rejected,
   * and the measured end-to-end answer for a handler that did so was
   * `"ValidationError: ssn '123-45-6789' invalid for customer jane@customer.example"` — the payload,
   * in the field beside the one that withheld the payload. It therefore sits behind the same
   * permission (`payloads:read`); a caller without it gets `errorRestricted: true` instead.
   *
   * Optional on the wire, `string` for a host: the host always supplies it, the SERVER decides
   * whether it leaves the process.
   */
  error?: string;
  /**
   * Set when `error` was withheld for want of `payloads:read` (never present alongside `error`).
   *
   * Same reason `payloadRestricted` exists: an absent `error` on its own is ambiguous — it reads as
   * "no error was recorded", which for a quarantined event is a claim the API would be making up.
   */
  errorRestricted?: boolean;
  attempts: number;
  /** When it was quarantined (epoch ms). */
  at: number;
  /** Set once released — a release does NOT clear the record, it stamps it. */
  releasedAt?: number;
  /** How many times it has been handed back (quarantine → release → quarantine again). */
  releases?: number;
  /**
   * The event body, exactly as the producer emitted it — END-USER DATA, not configuration.
   *
   * The host hands it over because `listDeadEvents` returns it; whether it leaves this process is a
   * SEPARATE decision, taken per request in `GET /dead-events`. It is withheld unless the caller both
   * asks for it (`?payload=1`) and carries `payloads:read`, and it is never in the default response —
   * `catalog:read`, which is all the route itself requires, is the configuration permission and this
   * is not configuration.
   */
  payload?: unknown;
}

/** One `(topic, consumer)` pair the dead-letter view can be pointed at. */
export interface StudioEventTopic { topic: string; consumers: string[] }

/**
 * Events dead-letter view (fed by @gnldev/events `listDeadEvents` / `retryDeadEvent`). Studio has no
 * DEPENDENCY on @gnldev/events — the host wraps its own WorkStore, same pattern as Queue/Cache.
 */
export interface StudioEvents {
  /**
   * Which topics and consumers exist. Optional, but without it the view has nothing to address:
   * `listDead` needs a topic AND a consumer, and an operator who has to remember both by heart is
   * back at the Node REPL this view exists to replace. Omit it and the view falls back to free text.
   */
  topics?(ctx?: StudioCallbackCtx): Promise<StudioEventTopic[]> | StudioEventTopic[];
  /**
   * Quarantined deliveries for ONE `(topic, consumer)` pair — the host typically wraps
   * `listDeadEvents(work, topic, consumer)`.
   *
   * EXPENSIVE by construction: it reads the whole topic log and does a `get` per event. It is a
   * management call, not a feed — studio never polls it, and neither should a host (see the UI's
   * explicit refresh action).
   *
   * `ctx.signal` is fired when Studio gives up waiting (`deadEventScan.timeoutMs`, default 30 s). It
   * is the ONLY member of this interface that gets one, because this is the only call whose failure
   * mode is "never answers": the slot it holds is deployment-wide, so a store that accepts the query
   * and goes quiet used to close the endpoint until a restart. Honouring it (pass it to your driver,
   * to `fetch`) makes the abandonment real instead of merely observed; ignoring it costs one wasted
   * query and nothing else — Studio stops waiting either way.
   */
  listDead(topic: string, consumer: string, ctx?: StudioCallbackCtx & { signal?: AbortSignal }): Promise<StudioDeadEvent[]> | StudioDeadEvent[];
  /**
   * If given, `POST /dead-events/release` works (the host typically wraps `retryDeadEvent(work, topic,
   * consumer, eventId)`): hands a quarantined event back for delivery to that ONE consumer, in place.
   *
   * NOT the queue's retry, and the difference is visible to the operator. `retry` re-enqueues a job
   * under a NEW id, so the list afterwards holds two rows; a release UPDATES the existing record
   * (`status: 'released'`, `releases` incremented) and the list still holds one. It is also
   * per-consumer on purpose — re-emitting the event would redeliver it to every healthy consumer too.
   *
   * Returns `false` when there is nothing to release: the event was never quarantined, or it has
   * since been DELIVERED. The server reflects that as a 409, exactly as it does `retry`'s `null`.
   */
  release?(topic: string, consumer: string, id: string, ctx?: StudioCallbackCtx): Promise<boolean> | boolean;
}

/** Cache view: hit/miss ratio + size (duck-type compatible with @gnldev/cache `stats()`). */
export interface StudioCacheStats { hits: number; misses: number; hitRate: number; size: number; }
/** Cache view contract — studio has no DEPENDENCY on @gnldev/cache; the host wraps its own cache instance
 *  (same pattern as Queue/Vectors: optional, duck-typed interface). */
export interface StudioCache {
  /** `ctx.orgId` is the calling organization — supplied on every call, for the same reason as
   *  `StudioQueue.listJobs`: the sibling `invalidate()` was given one and this was not. */
  stats (ctx?: StudioCallbackCtx): Promise<StudioCacheStats> | StudioCacheStats;
  /**
   * If given, `POST /cache/invalidate` works: if `key` is given, only that key is removed; if not given
   * (best-effort — CacheStore doesn't offer key enumeration), all keys the host KNOWS ABOUT are removed
   * (see @gnldev/cache `invalidate()`). Returns the number of keys removed.
   */
  invalidate?(key?: unknown, ctx?: StudioCallbackCtx): Promise<number> | number;
}

/** Knowledge view: vector store search (the host app wraps its own embed+store). */
export interface StudioVectorMatch { id: string; text: string; score: number; metadata?: Record<string, unknown>; }
export interface StudioVectors {
  search (query: string, topK?: number, ctx?: StudioCallbackCtx): Promise<StudioVectorMatch[]> | StudioVectorMatch[];
}

/** Safe user view exposed to studio (no secrets/tokens). */
export interface StudioUser {
  id: string;
  email?: string;
  name?: string;
  roles: string[];
  /** WHAT the user is (@gnldev/auth `Principal.kind`). A store that does not report it is showing a user. */
  kind?: PrincipalKind;
  /** EXPLICIT fine-grained permissions (overrides role grants). Undefined → permission comes from roles. */
  permissions?: string[];
  orgId?: string;
  createdAt?: number;
  /** The token's expiry (epoch ms). Never expires if not given. */
  expiresAt?: number;
  /** Last successful authenticate time (epoch ms, best-effort). */
  lastUsedAt?: number;
  /** true → the token is revoked (access is cut WITHOUT deleting the user). */
  revoked?: boolean;
}
/** User management contract (paid; implemented by @gnldev/auth-ee createJournalUserStore). */
export interface StudioUserStore {
  list(): Promise<StudioUser[]> | StudioUser[];
  create(input: { email?: string; name?: string; roles?: string[]; permissions?: string[]; orgId?: string; kind?: PrincipalKind; ttlMs?: number; expiresAt?: number }): Promise<{ user: StudioUser; token: string }>;
  remove(id: string): Promise<void>;
  /** Revokes the user's token WITHOUT deleting the user (optional — backward compat). */
  revoke?: (id: string) => Promise<void>;
  /**
   * Updates a user's roles, explicit permissions and/or kind in place (token unchanged). Optional — a host
   * without it returns 501 from PATCH /users/:id. An empty `permissions` array clears the explicit override.
   */
  update?: (id: string, patch: { roles?: string[]; permissions?: string[]; kind?: PrincipalKind }) => Promise<StudioUser>;
}

/** A single fine-grained permission the customer admin can assign to a user (checkbox in the UI). */
export interface PermissionCatalogEntry {
  /** The permission id enforced by the backend (e.g. 'agents:run'). MUST match a real `allowP` call. */
  id: string;
  label: string;
  group?: string;
  description?: string;
}

/**
 * PERMISSION CATALOG — the GNL-team-owned, CODE-DEFINED source of truth for fine-grained permissions.
 * READ-ONLY on purpose: customers do NOT create permission TYPES from Studio. A permission only does
 * anything if a GNL endpoint actually ENFORCES it (via gate.allowP) — so the definition belongs to GNL,
 * not the customer. Extending the catalog = the GNL team adding a new entry HERE *plus* its enforcement
 * (an allowP call) in a release; it is never a runtime/customer action. The customer admin only ASSIGNS
 * these permissions to users (POST/PATCH /users). Exposed read-only at GET /permissions/catalog.
 */
export const PERMISSION_CATALOG: PermissionCatalogEntry[] = [
  { id: 'agents:run', label: 'Run agents', group: 'run', description: 'Execute / stream / resume agents' },
  /**
   * READ, split. `*:read` alone could say who may DO something but never who may SEE something: one
   * grant covered runs, conversation content, spend and the governance log alike, so "let support read
   * runs" and "let support read every customer's messages" were the same decision.
   *
   * `*:read` stays, first, and still grants all of these — `permissionMatches` treats a `*` resource as
   * matching any (@gnldev/auth-ee rbac.ts), so every existing grant keeps working unchanged. The free
   * tier is untouched by construction: the gate reduces anything ending in `:read` to `action: 'read'`,
   * which is exactly what these routes passed before they were named.
   */
  { id: '*:read', label: 'View everything', group: 'read', description: 'All read access (every permission below)' },
  { id: 'runs:read', label: 'View runs', group: 'read', description: 'Runs, traces, steps, approvals, metrics' },
  { id: 'threads:read', label: 'View conversations', group: 'read', description: 'Thread messages, working memory, injected context — end users\' own words' },
  { id: 'money:read', label: 'View spend', group: 'read', description: 'Usage, cost, price table, organization budgets' },
  { id: 'audit:read', label: 'View the audit log', group: 'read', description: 'Who did what, and when' },
  { id: 'users:read', label: 'View users', group: 'read', description: 'The organization\'s user list' },
  /**
   * "No customer data" was the description this permission carried, and it was NOT true.
   *
   * MEASURED with a grant of exactly `['runs:read','catalog:read']`, against a real @gnldev/events
   * quarantine (a handler that threw `ValidationError: ssn '123-45-6789' invalid for customer
   * jane@customer.example`), the DEFAULT `GET /dead-events` answer was:
   *
   *   [{"error":"ValidationError: ssn '123-45-6789' invalid for customer jane@customer.example",
   *     …,"payloadRestricted":true}]
   *
   * The same row that announced the body was withheld handed over the body's contents. The gate is
   * now on `payloads:read` (below) for that field and for the scheduler's.
   *
   * `POST /knowledge/search` was the last route that broke this description: it sat behind THIS
   * permission alone and returned indexed corpus text verbatim — measured, `[{"text":"globex private
   * doc"}]` reaching an acme-bound identity. It is closed the same way, but ROUTE-LEVEL rather than by
   * projection, because the whole response is the corpus and there is no field left to withhold. The
   * description below is now true of every route that reads it, which is the only state worth
   * shipping: it is what an admin makes the grant decision on.
   */
  { id: 'catalog:read', label: 'View configuration', group: 'read', description: 'Agents, tools, workflows, policy, providers, and the operational lists — not the data flowing through them' },
  /**
   * Split out of `catalog:read` rather than folded into `threads:read`, and neither was arbitrary.
   *
   * A quarantined event's PAYLOAD is whatever the producer emitted — an order, an invoice line, a
   * support ticket someone typed. That is customer data, so it cannot sit behind a permission whose
   * own description promises configuration. But it is not a conversation either: the checkbox
   * labelled "View conversations" controlling event bodies would surprise the admin who ticks it.
   *
   * IT IS NOT ONLY THE BODY, and that is why this is `payloads:read` rather than `events:read`. Three
   * fields on two `catalog:read` routes carry data that came from OUTSIDE the configuration, and
   * gating one of them is a patch rather than a rule:
   *   - `StudioDeadEvent.payload`   — the producer's event body.
   *   - `StudioDeadEvent.error`     — `String(err?.message ?? err)` from the host's handler, which ran
   *                                   ON that body. Validation libraries quote the value they
   *                                   rejected, so this field carries the payload by another route.
   *   - `TriggerInfo.input`/`.lastError` (`GET /scheduler/triggers`) — the scheduled workflow's own
   *                                   argument, and the same `String(err?.message ?? err)` about it
   *                                   (the store writes it on the trigger's row, `last_error`).
   * One permission covers all four because they are one thing: the payload a host's code was handed,
   * and the text that code produced from it. An admin who ticks "payloads and failure text" is not
   * surprised by either half.
   *
   * BACKWARD COMPATIBLE by construction: `*:read` matches `payloads:read` through the same wildcard
   * every other named read uses, so every existing grant — and every role preset, all of which start
   * from `*:read` — keeps seeing exactly what it saw. Only an admin who has deliberately narrowed a
   * user to a named subset can now be missing it, which is the point of naming it.
   */
  { id: 'payloads:read', label: 'View payloads and failure text', group: 'read', description: 'Event bodies, scheduled trigger inputs, indexed knowledge text, and the error text a handler produced from them' },
  { id: 'run:write', label: 'Fork/resume runs', group: 'run', description: 'Fork a run, resume an approval or score a run' },
  { id: 'run:delete', label: 'Delete/purge runs', group: 'run', description: 'Permanently purge a run (GDPR)' },
  { id: 'users:write', label: 'Manage users', group: 'admin', description: 'Create / update / delete / revoke users' },
  { id: 'budget:write', label: 'Manage budgets', group: 'admin', description: 'Set per-org budget / quota' },
  { id: 'org:write', label: 'Manage organizations', group: 'admin', description: 'Create / delete organizations' },
  { id: 'policy:write', label: 'Manage policy', group: 'admin', description: 'Edit the global tool policy' },
  { id: 'workflow:write', label: 'Manage workflows', group: 'workflow', description: 'Create / update / delete managed workflows' },
];

/**
 * Role → pre-checked permissions for the Users editor: the UI pre-fills a role's checkboxes from this when a
 * role is picked, and the customer admin can then tick/untick boxes and PATCH the user's explicit
 * permissions. It is a UI PRESET, not the authorization map, and it lists only the roles that editor
 * offers a user (studio-ui `RBAC_ROLES`: viewer, member, admin). The map that decides is @gnldev/auth-ee's
 * `DEFAULT_ROLE_GRANTS`, which this package cannot import at runtime (the paid package is not a dependency
 * of the free one). The roles it has and this does not are not picked here: `client` is a deployment's
 * application credential and `end-user` a token the application signs (both @gnldev/auth roleAuth
 * classes, not user-store users), and `platform-admin` is a scope only a platform admin may grant.
 * A test kept with the paid package, which is not part of this repository, holds each listed role to
 * `DEFAULT_ROLE_GRANTS`, so the two cannot drift.
 */
export const ROLE_PERMISSION_PRESETS: Record<string, string[]> = {
  // UNCHANGED on purpose. The named read permissions exist so a customer admin can UNTICK one — the
  // starting point for each role stays what it has always been, so picking a role never silently takes
  // away access someone had yesterday. The narrower sets are a choice, not a new default.
  viewer: ['*:read'],
  member: ['*:read', 'agents:run'],
  admin: ['*'],
};

/** Role-based access: `read` gates GET (viewer), `write` gates POST resume/fork/chat (admin). Open if not given. */
export interface StudioAuth {
  read?: (req: Request) => boolean | Promise<boolean>;
  write?: (req: Request) => boolean | Promise<boolean>;
}

export interface StudioApiOptions {
  reader: JournalReader;
  /** If given, approval/fork → resume works. */
  resume?: StudioResume;
  /**
   * If given, POST /runs/:id/compensate works — the operator's "unwind this abandoned
   * run" action. The host wires it to @gnldev/durable compensateRun with ITS tool set (the compensate
   * hooks live in code): `compensate: (runId, o) => compensateRun(runId, { journal, tools, ...o })`.
   * IRREVERSIBLE (a condemned run never resumes) → the endpoint is write-gated and audited.
   */
  compensate?: (runId: string, opts?: { dryRun?: boolean }, ctx?: StudioCallbackCtx) => Promise<unknown>;
  /** If given, live chat works. */
  chat?: StudioChat;
  /** If given, the Playground works: pick an agent from the browser + prompt + (streaming) response + approval. */
  gnl?: StudioAgentRunner;
  /** If given, the Memory/Threads view works. An object, or a function of the calling organization (see `StudioMemoryOption`). */
  memory?: StudioMemoryOption;
  /** If `memory` isn't given and reader is a writable Journal, derives StudioMemory from it (CLI/dev default). */
  memoryFactory?: (reader: Journal) => StudioMemory;
  /** If given, the Workflows view works. */
  workflows?: StudioWorkflows;
  /** Per-workflow INPUT metadata (shows expected parameters + an example in the Workflows view). Key = workflow name. */
  workflowInputs?: Record<string, { schema?: unknown; example?: unknown; description?: string }>;
  /** If given, the Scorers view works (run scoring in the Inspector). */
  scorers?: StudioScorers;
  /** If given, the Evals view works (dataset list + run suite). */
  datasets?: StudioDatasets;
  /** If given, the MCP Servers view works. */
  mcp?: StudioMcpServer[];
  /** true → the A2A Networks view (agent-to-agent call edges are extracted from the journal). */
  a2a?: boolean;
  /** If given, the Queue/Jobs view works. An object, or a function of the calling organization (see `StudioScopedOption`). */
  queue?: StudioScopedOption<StudioQueue>;
  /** If given, the Dead-letter view works (@gnldev/events quarantine list + release). An object, or a function of the calling organization (see `StudioScopedOption`). */
  events?: StudioScopedOption<StudioEvents>;
  /**
   * Bounds on `GET /dead-events`, the most expensive read this API serves (a whole topic log, one
   * `get` per event — 1 470 ms for 20 000 events, measured on SQLite). Both have defaults; a host
   * only touches them if its topics are much larger or its store much slower than that.
   */
  deadEventScan?: {
    /**
     * How long the host's `listDead` may take before Studio stops waiting and answers 504 (default
     * 30 000). The scan runs one at a time deployment-wide, so a store that accepts the query and
     * never answers used to hold that slot — and therefore the endpoint — until the process
     * restarted. `ctx.signal` is fired at the same moment for a host that can cancel.
     */
    timeoutMs?: number;
    /**
     * How long a request WAITS for the single scan slot before it is refused with 429 + `Retry-After`
     * (default 5 000). Waiting rather than refusing is what keeps one caller from starving the
     * others; this is the bound on how long the waiting may last. It is also the `Retry-After` a
     * caller is given before this deployment has completed a scan it could quote instead.
     */
    queueWaitMs?: number;
    /**
     * How many requests may be waiting for that slot at once (default 64). Past it, 429 — the
     * deployment is saturated. Only a deployment with more than 64 operators refreshing the
     * dead-letter view within one scan ever reaches it.
     */
    queueDepth?: number;
    /**
     * How many scans that blew `timeoutMs` may still be running inside the host before this endpoint
     * refuses to start another (default 2, answered with 503 `dead_scan_store_wedged`).
     *
     * A timeout releases Studio's slot but cannot stop the host's query — `ctx.signal` is cooperative
     * — so without this a caller in a loop piles unwatched whole-log reads onto a store that is
     * already not answering (measured: eight sequential requests, eight concurrent host scans). The
     * count falls again as those scans settle, so a store that is merely slow recovers on its own.
     */
    maxAbandonedScans?: number;
  };
  /** If given, the Cache view works (@gnldev/cache hit/miss ratio + manual invalidate). An object, or a function of the calling organization (see `StudioScopedOption`). */
  cache?: StudioScopedOption<StudioCache>;
  /** If given, the Knowledge (vector search) view works. */
  vectors?: StudioScopedOption<StudioVectors>;
  /** Managed workflow store — if not given, a writable journal is used (create/edit/delete). An object, or a function of the calling organization (see `StudioScopedOption`). */
  workflowStore?: StudioScopedOption<StudioWorkflowStore>;
  /**
   * Optional user management (a PAID feature — the contract lives here, the implementation lives in
   * @gnldev/auth-ee `createJournalUserStore`). If given, the Studio "Users" view + /users endpoints are enabled.
   * The `token` returned on creation is shown in the UI ONCE (the server never stores it in plaintext).
   */
  users?: StudioUserStore;
  /**
   * What `DELETE /users/:id` erases along with the directory entry: the person's runs, threads, memory
   * and documents, through @gnldev/durable `eraseSubject(storage, id, { orgId, erasers, memory })`.
   * `storage` is the ROOT storage your agents run on; `erasers` are the background packages' (`jobEraser`,
   * `triggerEraser`, `eventEraser`); `memory` a storage your memory was built over, when it is another.
   * Without it, `DELETE /users/:id` refuses (409) unless the caller says `?keepData=true`.
   *
   * `DELETE /organizations/:id` erases through the same storage and erasers (`purgeOrganization`): an
   * organization's data is in every store. Without it, that route refuses (409) too.
   *
   * `settleMs` (default 10 000): how long the delete waits for the person's runs that are still writing
   * — a turn inside the model when the delete arrives writes its answer and the thread's messages after
   * it. Past it, those runs are cancelled and the delete answers 409 `user_runs_in_flight`, erasing
   * nothing; delete again once they stopped.
   */
  userErasure?: { storage: Storage; erasers?: SubjectEraser[]; memory?: Storage; settleMs?: number };
  /** Compiler to run a managed workflow with the real engine (@gnldev/studio/workflow → compileManagedWorkflow). */
  compileWorkflow?: CompileWorkflowFn;
  /**
   * Who may call Studio. If not given, Studio refuses to be built unless `allowOpenAccess: true`. Accepts either the backward-compatible
   * `StudioAuth` {read,write} or an `AuthProvider` (free @gnldev/auth `roleAuth` or paid @gnldev/auth-ee).
   */
  auth?: StudioAuth | AuthProvider;
  /**
   * The ONE named choice to serve callers with no identity. Without `auth`, `createStudioApi` /
   * `createStudioApp` refuse to be built (`OpenAccessNotChosenError`) unless this is the literal `true` — in
   * every environment; `NODE_ENV` plays no part. With it Studio is built and prints one startup warning.
   * Beside an `auth` that binds identities it also serves a request that carries none (otherwise that
   * request is answered 401), under the host rule and the cross-site check. (`gnl studio` decides this
   * for itself: loopback and no auth serves open with a warning; see `decideExposure`.)
   */
  allowOpenAccess?: boolean;
  /**
   * Host names this surface also answers, besides `localhost`, `*.localhost` and any IP address, for a
   * request that carries no identity: with no auth provider, with a `{ read, write }` pair, or with a
   * provider that names identities when this request resolved to no caller and the provider allowed it
   * anyway. Other names are refused 403 `host_not_allowed` — a DNS-rebinding page's shape. A request the
   * provider resolves to a caller is answered under any name. Leading dot = the domain and every name
   * under it (`'.ngrok-free.app'`); `true` = every name. `GNL_ALLOWED_HOSTS` (comma-separated, or `*`)
   * adds to it. See @gnldev/auth `GateOptions.allowedHosts`.
   */
  allowedHosts?: readonly string[] | true;
  /**
   * `true` when pages on other sites are meant to make state-changing requests to this Studio API with no
   * credential the auth provider resolves — a public widget embedded on a customer's website. Lifts the
   * cross-site check (403 `cross_site_refused`) only; the host rule stays. A request that resolves to a
   * caller is never cross-site-checked. Same option, same meaning, as a standalone door's. See @gnldev/auth
   * `GateOptions.allowCrossSite`.
   */
  allowCrossSite?: boolean;
  /**
   * Opt-in multi-org support (v1 = READ-ONLY audit): if an org resolves (default: the `x-gnl-org`
   * header), the entire read surface (runs/state/diff/trace/metrics/threads) is scoped to that org via
   * WithOrg. A request without an org runs in the shared space.
   *
   * WRITES depend on WHERE the org came from, which this comment used to flatten into "writes return
   * 403". Measured:
   *
   *   x-gnl-org HEADER + write        403 — a header is not an identity, and honouring it would let
   *                                          any caller act as any organization
   *   identity-bound org + own run    200 — the principal IS the authority; this is the normal path
   *   identity-bound org + other run  404 — the run is not in that scope, so there is nothing to act on
   *
   * The option name is KEPT for consistency with @gnldev/server, whose `org` option covers the write
   * path for a host that resolves organizations itself.
   */
  org?: {
    /**
     * Takes a web `Request`, not a Hono `Context` — the last place this package's public surface
     * leaked its own HTTP library. A host that mounts the handler from Express or Fastify has a
     * Request, never a Context, so the old signature made this option unusable exactly where the
     * fetch handler was supposed to open the door.
     */
    resolve?: (req: Request) => string | undefined | Promise<string | undefined>;
  };
  /**
   * Eval gate (governance): this dataset suite runs BEFORE an agent is promoted; if ANY aggregate score
   * fails to clear minAvg (default 0.5, a number from 0 to 1), or a case did not finish, the promote is rejected with
   * 412 and the answer names both (the rule is `@gnldev/evals`' `checkEvalThresholds`). The gate decision
   * (passed/failed + aggregate + the cases that did not finish) is always logged to audit. Requires the `datasets` option.
   */
  evalGate?: { datasetId: string; minAvg?: number };
  /**
   * Retention policy (POST /retention/sweep defaults): runs whose last activity is older than
   * olderThanMs are deleted. Suspended and timestamp-less runs are always preserved (keepSuspended=false
   * includes suspended ones in the sweep too). Sweeping is only triggered on request (the host can wire it to cron).
   */
  retention?: {
    olderThanMs: number;
    keepSuspended?: boolean;
    /** Keep the runs with no recorded ending, whatever their age (default true; `sweepRuns`'s `keepUnfinished`). */
    keepUnfinished?: boolean;
    /**
     * Also sweep `__audit__` records older than this (ms). OFF unless set.
     *
     * Separate from `olderThanMs`, and off by default, because how long an audit trail is kept is a
     * compliance decision and not a storage one — deleting it on the same schedule as run data would
     * be an answer nobody asked for. But the log has no sweeper wired anywhere today, so it only ever
     * grows: every organization's writes land in the single root log, and nothing removes them.
     */
    auditOlderThanMs?: number;
    /** Cevapsız kalan bir askının koruma süresi — `keepSuspended` açıkken tek çıkış (retention.ts). */
    suspendedTtlMs?: number;
    /**
     * The explicit horizon of the tombstones swept runs leave (ms; run-tombstone.ts). They are kept indefinitely
     * unless this is set: only then are older ones removed, and ids older than it can run again.
     */
    tombstoneTtlMs?: number;
  };
  /**
   * Org budgets (GET /organizations): an org's limit is `perOrg[id] ?? default`; exceeded =
   * (if usdLimit is set, costUsd>usdLimit) || (if tokenLimit is set, tokens>tokenLimit).
   */
  budgets?: { default?: { usdLimit?: number; tokenLimit?: number }; perOrg?: Record<string, { usdLimit?: number; tokenLimit?: number }> };
  /**
   * Alert webhook: if defined, a SINGLE POST is fired for (1) an org that exceeds its budget and
   * (2) each tool call awaiting approval (via a first-write-wins `__alert__` marker; webhook errors are
   * swallowed — never breaks the main flow). Payload.type: 'budget-exceeded' | 'approval-pending'.
   */
  /**
   * Extra model ids for the Playground's model box, on top of what the journal already knows.
   *
   * A host wired to an OpenAI-compatible endpoint knows which ids are valid behind its prefix; the
   * router only knows the prefix. Config rather than a compiled-in list so adding one is the host's
   * deploy, not our release.
   */
  modelSuggestions?: string[];
  alerts?: {
    webhook?: string;
    /**
     * How long an alert POST may take before it is abandoned (ms, default 5000).
     *
     * Not a tuning knob so much as a bound. Both alert sites are `await`ed inside a GET handler, and
     * `fetch` has no default timeout, so an endpoint that accepts the connection and never answers —
     * a wedged receiver, a dropped route, a webhook host in the middle of an outage — held the request
     * open indefinitely. Measured: with a socket that accepts and never replies, `GET /approvals`
     * was still open after 20s and had no reason to ever close. `/approvals` is what the panel polls
     * every 5 seconds, so the operator's own inbox is the first thing to stop working, and it stops
     * because the ALERT is broken — the machinery that exists to tell them something is wrong.
     */
    timeoutMs?: number;
  };
  /**
   * OTEL export (host-provided): the UI/client NEVER sends data to an arbitrary endpoint — the host
   * itself CALLS @gnldev/otel's `exportRunToOtlp` with its configured target (Langfuse/Honeycomb/Datadog/
   * Collector) + auth (API key); Studio only TRIGGERS it (POST /runs/:id/otel-export). If not given,
   * the route returns 501 and the button (capabilities.otelExport) is hidden.
   */
  otelExport?: (runId: string) => Promise<{ ok: boolean; target?: string; error?: string }>;
  /**
   * Cost optimizer (host-provided; `studioOptimizer` from @gnldev/optimizer builds it). Studio never
   * reads the journal for it and never holds a model: it hands the host THIS request's reader — scoped
   * to the caller's organization, as every other route reads — and relays the answer. Not given: the
   * routes answer 501 and the tab (capabilities.optimizer) is hidden.
   */
  optimizer?: StudioOptimizer;
  /**
   * The lab (host-provided; `studioLab` from @gnldev/lab builds it): what brought a recorded run's calls
   * about, each part of it left out in turn and the run replayed — no tool executes. Like the optimizer,
   * Studio hands it this request's org-scoped reader and never holds a model. Not given: the routes
   * answer 501 and the tab (capabilities.lab) is hidden.
   */
  lab?: StudioLab;
}

/** What Studio's optimizer tab calls — see StudioApiOptions.optimizer. */
export interface StudioOptimizer {
  /** The agents to offer, and the candidate model specs a replay may use. */
  catalog(): { agents: string[]; models: string[] } | Promise<{ agents: string[]; models: string[] }>;
  /** Where an agent's money went, read from `journal`. */
  diagnose(journal: JournalReader, agent: string): Promise<unknown>;
  /** The agent's latest runs in `journal`, replayed with `model` — no tool executes; the outcome is kept in `journal`. */
  replay(journal: JournalReader, request: { agent: string; model: string; limit?: number; keepLast?: number }): Promise<unknown>;
  /** The agent's kept replays in `journal`. */
  history(journal: JournalReader, agent: string): Promise<unknown>;
  /** A Markdown report for the agent from `journal`. It recommends; it changes nothing. */
  report(journal: JournalReader, agent: string): Promise<{ markdown: string }>;
}

/** How a long lab call reports as it goes (`done` of `total`, failures so far), and how it is stopped. */
export interface StudioLabControl {
  onProgress?: (progress: { done: number; total: number; failed: number; lastError?: string; concurrency?: number; running?: number; throttled?: { waitMs: number; attempt: number; maxWaits: number; error: string }; retrying?: { reason: string; attempt: number; waitMs: number } }) => void;
  signal?: AbortSignal;
}

/** What Studio's Lab tab calls — see StudioApiOptions.lab. */
export interface StudioLab {
  /** The agents to offer, and the models an explanation may use. */
  catalog(): { agents: string[]; models: string[] } | Promise<{ agents: string[]; models: string[] }>;
  /** The parts proposed for a run, how many replays an explanation takes, and roughly what it costs. Calls no model. */
  plan(journal: JournalReader, request: { runId: string; model: string; trials?: number }): Promise<unknown>;
  /** The run's parts left out in every combination, replayed with `model`; each part's share. */
  explain(journal: JournalReader, request: { runId: string; model: string; trials?: number }, control?: StudioLabControl): Promise<unknown>;
  /** The scenarios a new agent's forms can be tried on. Reads no journal. */
  scenarios(agent: string): unknown;
  /** The components of an agent's prompt and how many runs trying every form takes. Calls no model. */
  formPlan(request: StudioLabFormRequest): unknown;
  /** Every form of the agent (subset of its prompt's sections, and of the tools taken away or added) on the chosen scenarios, with fake tools. */
  bestForm(request: StudioLabFormRequest & { model: string }, control?: StudioLabControl): Promise<unknown>;
  /** The sections of a run's prompt one can try removing, the agent's tools to answer, and what the check takes. Calls no model. Optional. */
  prunePlan?(journal: JournalReader, request: { runId: string; model: string; prompts: number; trials?: number; control?: boolean }): Promise<unknown>;
  /** Would removing a section change what the agent does — on new messages, its tools answered from the page. Nothing is written. */
  prune?(journal: JournalReader, request: StudioLabPruneRequest, control?: StudioLabControl): Promise<unknown>;
  /** How the run's last message is cut into words, and what explaining one decision takes. Calls no model. Optional. */
  wordsPlan?(journal: JournalReader, request: { runId: string; model: string; words?: string[]; samples?: number }): Promise<unknown>;
  /** Which words of the run's last message decided whether its next call is `tool`. No tool runs, nothing is written. */
  words?(journal: JournalReader, request: { runId: string; model: string; tool: string; words: string[]; samples?: number }, control?: StudioLabControl): Promise<unknown>;
  /** What a run's capsule starts from: its recorded prompt, the agent's tools, its calls. Calls no model. */
  capsuleBase(journal: JournalReader, request: { runId: string }): Promise<unknown>;
  /**
   * The run played again in its capsule — the prompt, tools and history changed as asked, calls it never
   * made answered by `answers`. No tool runs and nothing is written.
   */
  capsule(journal: JournalReader, request: StudioLabCapsuleRequest, control?: StudioLabControl): Promise<unknown>;
  /**
   * A thread's turns, a page at a time, read through `journal`: how each ended (a provider's refusal told
   * apart from the agent's mistake), where its input came from, and what diagnosing it would take. Calls no model.
   */
  threadPlan(journal: JournalReader, request: StudioLabThreadPlanRequest): Promise<{ total: number; turns: Array<{ runId: string }> }>;
  /** One turn diagnosed against what a right answer does: elimination, then fresh plays of each candidate changed. Nothing is written. */
  thread(journal: JournalReader, request: StudioLabThreadRequest, control?: StudioLabControl): Promise<unknown>;
  /**
   * A run's turn kept as a scenario of its agent, written through `journal` (this request's org-scoped
   * view) — under the person whose conversation it copies, so their erasure takes it. Optional: a lab
   * without it has no Scenarios to keep.
   */
  saveScenario?(journal: JournalReader, request: StudioLabSaveScenarioRequest, by: string): Promise<{ id: string; agent: string }>;
  savedScenarios?(journal: JournalReader, agent: string): Promise<unknown[]>;
  deleteScenario?(journal: JournalReader, agent: string, id: string): Promise<boolean>;
  /** Changes a kept scenario in place — title, expectation, tool results, answers; undefined when there is none. */
  updateScenario?(journal: JournalReader, agent: string, id: string, edit: { title?: string; expect?: StudioLabExpectation; results?: Array<{ toolName: string; args: unknown; output: unknown }>; answers?: Array<{ toolName: string; args: unknown; output: unknown }> }): Promise<unknown>;
  /** An agent the lab offers, as the playground starts from it (its prompt when fixed, its tools' definitions). Calls no model. */
  playgroundBase?(agent: string): Promise<unknown>;
  /** One play of an agent written on the page; every tool call answered from the page, nothing runs or is written. */
  play?(request: { agent: StudioPlaygroundAgent; model: string; messages: unknown[] }): Promise<unknown>;
  /** A playground agent's last turn played `trials` times, and `compareTo` beside it. */
  measure?(request: { agent: StudioPlaygroundAgent; model: string; messages: unknown[]; expect: StudioLabExpectation; trials?: number; compareTo?: StudioPlaygroundAgent }, control?: StudioLabControl): Promise<unknown>;
  /** The scenarios kept under a playground agent's name, played against its definition as it is on the page now. */
  runPlaygroundScenarios?(journal: JournalReader, request: { agent: string; definition: StudioPlaygroundAgent; model: string; trials?: number; ids?: string[] }, control?: StudioLabControl): Promise<unknown>;
  /** A playground conversation kept as a scenario of the playground agent named. */
  savePlaygroundScenario?(journal: JournalReader, request: { agent: string; title: string; definition: StudioPlaygroundAgent; messages: unknown[]; expect: StudioLabExpectation }, by: string): Promise<{ id: string; agent: string }>;
  /** The agent's kept scenarios played against the agent as the host defines it now; no tool runs. */
  runScenarios?(journal: JournalReader, request: { agent: string; model: string; trials?: number; ids?: string[] }, control?: StudioLabControl): Promise<unknown>;
}

/** A new agent's forms, as the Lab tab asks for them: tools the scenarios offer taken away, tools written on the page added. */
export interface StudioLabFormRequest {
  agent: string;
  trials?: number;
  scenarios?: string[];
  withoutTools?: string[];
  addTools?: Array<{ name: string; description: string; parameters: Record<string, unknown>; output: unknown }>;
}

/** "Would removing this section change what the agent does?", as the Lab tab asks it. */
export interface StudioLabPruneRequest {
  runId: string;
  model: string;
  remove: string;
  control?: string;
  prompts: string[];
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  otherwise?: Record<string, unknown>;
  trials?: number;
}

/** An agent written on the Lab's playground: its prompt, its tools and what each returns. */
export interface StudioPlaygroundAgent {
  system: string;
  tools: Array<{ name: string; description: string; parameters: unknown; answers?: Array<{ args: unknown; output: unknown }>; otherwise?: { output: unknown } }>;
}

/** A turn kept as a scenario, as the Lab tab sends it. */
export interface StudioLabSaveScenarioRequest {
  runId: string;
  title: string;
  expect: StudioLabExpectation;
  overrides?: Array<{ toolName: string; args: unknown; output: unknown }>;
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  system?: string;
}

/** A thread plan, as the Lab tab asks for it. */
export interface StudioLabThreadPlanRequest {
  threadId: string;
  model: string;
  trials?: number;
  offset?: number;
  limit?: number;
  expect?: StudioLabExpectation;
  /** The hypotheses the person will bring, named only (a corrected working memory; tools whose result they will replace; parts they will correct; whether corrections are suggested). */
  hypotheses?: { workingMemory?: boolean; overrides?: string[]; corrections?: string[]; suggest?: boolean; guess?: boolean };
}

/** A turn's diagnosis, as the Lab tab sends it — checked by Studio before it reaches the lab. */
export interface StudioLabThreadRequest {
  runId: string;
  model: string;
  /** What a right answer does — required: without it nothing can be diagnosed. */
  expect: StudioLabExpectation;
  /** Plays per arm; the lab's planned number when omitted. */
  trials?: number;
  eliminationTrials?: number;
  topK?: number;
  /** A corrected working memory to try in place of the recorded one. */
  workingMemory?: string;
  overrides?: Array<{ toolName: string; args: unknown; output: unknown }>;
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  /** What a part should have said, by part id — each an arm. Never audited or kept: only the part ids are. */
  corrections?: Record<string, string>;
  /** The diagnosing model also proposes the corrected text of the most blamed parts; each proposal is an arm. */
  suggest?: boolean;
  /** The diagnosing model first names the parts most likely to blame; only those are played first. */
  guess?: boolean;
}

/** A capsule play, as the Lab tab sends it. */
export interface StudioLabCapsuleRequest {
  runId: string;
  model: string;
  trials: number;
  system?: string;
  tools?: Array<{ name: string; description: string; parameters?: unknown }>;
  history?: boolean;
  /** false: leave out what the run's memory layout proves memory put in. */
  memory?: boolean;
  /** What a right answer does (@gnldev/experiment Expectation): every play is checked against it. */
  expect?: StudioLabExpectation;
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  /** Results put in place of the recorded ones (same tool, same arguments). Like answers, kept nowhere. */
  overrides?: Array<{ toolName: string; args: unknown; output: unknown }>;
}

/** A capsule's expectation, as Studio checks it before it reaches the lab — @gnldev/experiment's Expectation by structure. */
export interface StudioLabExpectation {
  calls?: Array<{ toolName: string; args?: Record<string, unknown> }>;
  forbidden?: string[];
  answerIncludes?: Array<string | string[]>;
}

/** createStudioApp additionally takes the admin HTML's API base (apiBase). */
export interface StudioAppOptions extends StudioApiOptions {
  /** API prefix the admin HTML fetches against. Depending on mount location: '' (same-origin) or '/studio'. */
  apiBase?: string;
}

function isReader (x: any): x is JournalReader {
  return typeof x?.listRuns === 'function' && typeof x?.readRun === 'function';
}

/**
 * **Studio API** (JSON only, no UI). Mount it on your own app — `app.mount('/studio/api', createStudioApi(...))`
 * on Hono, `toNodeHandler(...)` anywhere else — auth-gate it (viewer/admin), use it programmatically.
 * NOT `app.route()`: that takes a Hono sub-app and unpacks its routes, and what comes out of here is a
 * fetch handler. Routes are prefix-independent: /capabilities, /runs, /runs/:id, ...
 */
function studioApiApp (input: JournalReader | StudioApiOptions): Hono {
  const opts: StudioApiOptions = isReader(input) ? { reader: input } : input;
  const { reader: rawReaderIn, resume, compensate, chat, gnl, memory, workflows, scorers, datasets, mcp, a2a, queue, events, cache, vectors, workflowInputs, workflowStore: _wfStoreOpt, compileWorkflow, auth } = opts;
  // The host may hand back `storage.runs` (a RunJournal → Page) rather than a bridged reader — the
  // README's quickstart does exactly that. Every listRuns consumer below expects the array contract.
  const rawReader = asReaderJournal(rawReaderIn as object) as typeof rawReaderIn;
  const app = new Hono();

  // Opt-in auth: an AuthProvider (free roleAuth / paid @gnldev/auth-ee) or the backward-compatible {read,write}.
  // Without a provider Studio refuses to be built unless `allowOpenAccess: true` (`makeGate` → closed-door.ts,
  // in every environment). Since the org middleware
  // needs the identity-bound org (Principal.orgId), the gate is set up HERE, before the middleware.
  const authProvider = normalizeAuth(auth);
  const { allow, allowP, deny, settle } = makeGate(authProvider, { door: 'createStudioApi', allowOpenAccess: opts.allowOpenAccess, ...(opts.allowedHosts !== undefined ? { allowedHosts: opts.allowedHosts } : {}), ...(opts.allowCrossSite !== undefined ? { allowCrossSite: opts.allowCrossSite } : {}) });
  /**
   * THE OUTCOME, reported once per request when it has been answered (@gnldev/auth `onDecision`) —
   * registered FIRST, so it sees the answer of every middleware below as well as every route. The
   * twin of @gnldev/server's; see there for why the provider's verdict alone was the wrong record.
   */
  // Only when there is a hook to report to: `settle` is a no-op without one, and the route inventory
  // registers middleware only once `auth` (or `org`) is configured (route-inventory-independent.test).
  if (authProvider?.onDecision) {
    app.use('*', async (c, next) => {
      await next();
      try {
        await settle(c.req.raw, c.res.status);
      } catch (err) {
        // A route whose change nobody can use unless the response is delivered registered its undo
        // (`undoIfUnrecorded`); run it, so the withheld answer does not leave that change behind.
        const undo = undoIfUnrecorded.get(c.req.raw);
        let rolledBack: boolean | undefined;
        if (undo) {
          try { await undo(); rolledBack = true; } catch (undoErr) {
            console.error('@gnldev/studio: the change could not be rolled back after its decision went unrecorded:', undoErr);
            rolledBack = false;
          }
        }
        c.res = decisionNotRecorded(err, rolledBack === undefined ? {} : { rolledBack });
      }
    });
  }
  /**
   * The undo of a change that is useless unless its response reaches the caller — run by the decision
   * middleware above when the answer is withheld (500 `decision_not_recorded`).
   *
   * Today that is `POST /users` alone. The user was created before the record failed, and its token
   * exists only in the withheld response: nobody could ever log in as it, it held a seat, and the retry
   * answered 400 "already exists" (measured). Removing it is safe for the same reason it is needed —
   * the token never left the server, so nothing can have used the user in between. Other writes stay
   * made (their retry is safe, or they carry their own report); docs/errors/decision_not_recorded.md
   * lists them.
   */
  const undoIfUnrecorded = new WeakMap<Request, () => Promise<void>>();
  /** Record why this request is refused, and answer it. */
  const refused = (c: Context, reason: RefusalReason, res: Response): Response => {
    markRefusal(c.req.raw, reason);
    return res;
  };
  // RBAC (fine-grained permissions) is a PAID capability. When ON, allowP matches the exact permission
  // against the principal's effective permissions; the permission catalog surface is also gated on this.
  // When OFF (free tier), allowP transparently reduces to read/write → the coarse legacy behavior.
  const rbacEnabled = authProvider?.capabilities?.().rbac === true;
  // STRICT multi-org model = PAID gate: ON only when the auth provider (paid @gnldev/auth-ee, valid
  // license) reports the `multiOrganization` capability. When ON, an org-less identity is NO LONGER the
  // all-seeing operator by default — it must carry the EXPLICIT `platform-admin` grant (scope:
  // 'platform'); otherwise it is fail-closed (403 on org data + org management). When OFF (free tier /
  // host-provided `opts.org` without a paid license / no auth) behavior is preserved EXACTLY: an
  // org-less identity is the legacy operator that sees & manages everything. NOTE: this is deliberately
  // NARROWER than `multiOrganizationEnabled` below (which also turns on for a bare `opts.org`) — the
  // strict fail-closed is a paid-only behavior change, gated on the license capability alone.
  const strictMultiOrg = authProvider?.capabilities?.().multiOrganization === true;
  /**
   * Whether this deployment has organizations at all. See the twin in @gnldev/server for the
   * measurement: with `org` configured but no paid capability declared, an unbound admin read EVERY
   * organization's runs (200); declaring the paid capability refused it (403). A security default that
   * turns on when you pay is the wrong shape, and `capabilities()` is caller-supplied, so it can state
   * an intent but never prove one — a configured `org` option does.
   *
   * Deliberately NOT the same as `multiOrganizationEnabled` further down: that one gates the org
   * MANAGEMENT surface (create/delete/budget), which is a commercial line. This one gates the
   * fail-closed rules, which are a correctness line. They used to be tangled; the difference is the
   * whole point.
   *
   * The `authProvider` term is load-bearing and belongs HERE rather than at each call site. An ABSENT
   * provider is the deliberate no-auth single-operator mode: there is no identity to isolate ON, so
   * every caller is the operator and there is nothing to fail closed about. Written without this term,
   * a bare `org: {}` with no auth locked the operator out of its own deployment — measured as 403 on
   * `/organizations` and on every capability the same deployment advertised as available. `strictMultiOrg`
   * already implies a provider (it reads one), so this only widens the `opts.org` branch back to correct.
   */
  const orgIsolationActive = !!authProvider && (strictMultiOrg || !!opts.org);
  /**
   * Strict-model "operator" check for PLATFORM (cross-org) actions. Returns a 403 Response if the
   * caller may NOT act platform-wide, else undefined.
   *  • org-bound identity → NEVER a platform actor (its own `orgBoundMsg` is preserved for back-compat).
   *  • strict mode + org-less WITHOUT the platform-admin grant → fail-closed 403.
   *  • free mode + org-less → allowed (legacy operator).  • platform-admin → allowed.
   */
  /** Whether this caller may manage a ROOT-level document (policy, pricing, organizations). */
  const isPlatformOperator = (c: Context): boolean => {
    const p = principalOf(c.req.raw);
    if (p?.orgId) return false;
    return !orgIsolationActive || isPlatformAdmin(p);
  };
  /** The one-line way through for the other host stores. */
  const hostFix = (what: string): string =>
    `pass \`${what}\` as a function of the organization — \`${what}: ({ orgId }) => yours(orgId)\`, built once per organization`;
  /**
   * Refuses a thread request from an org-bound caller when the conversation store cannot be split for
   * the caller's organization — the one rule @gnldev/durable owns (`splitMemoryForOrganization`, the same
   * one `scopeConfigToOrg` applies to REST, chat, AG-UI and A2A). A memory that can rebuild itself over
   * an organization's partition (AgentMemory) is served per organization and never reaches this
   * refusal; anything else answers the same typed `500 memory_not_splittable` every door gives. The
   * answer is generic: the fix sentence went to the server log when the rule refused.
   */
  const requireScopedMemory = (c: Context): Response | undefined => {
    if (memoryIsOrgScoped) return undefined;
    const org = callerOrgScope(c);
    if (!org) return undefined; // single-org / operator: nothing to isolate from
    const store = objectMemoryFor(org);
    if (!(store instanceof MemoryNotSplittableError)) return undefined;
    const r = requestRefusal(store)!;
    return c.json(r.body, r.status);
  };

  /**
   * `memory` is not the only host object with this problem, and treating it as if it were is what left
   * the others open.
   *
   * `vectors`, `cache`, `queue` and a host-supplied `workflowStore` are all somebody else's objects
   * with their own storage behind them. Studio hands EVERY entry point on all four an `{ orgId }`
   * argument, but that is ADVISORY — nothing obliges a host to read it. Measured from an acme-bound
   * admin against hosts that ignore the argument:
   *
   *   POST /knowledge/search   -> 200 [{"text":"globex private doc"}]
   *   POST /cache/invalidate {} -> 200 {"removed":9}      every organization's cache, one call
   *   POST /jobs/globex-job/retry -> 200
   *   GET  /workflows          -> 200, another org's definition INCLUDING its prompt template
   *   DELETE /workflows/secret -> 200, and the other org's definition is gone
   *
   * (The journal-derived workflow store is fine — measured, it isolates correctly, because it is built
   * from the ALS-aware reader. Only the host-supplied one is unscopeable.)
   *
   * Every entry point takes a `ctx` (`wfStoreFor` binds it so no call site can drop it), but that is
   * information for the store, not what makes it safe to serve an organization.
   *
   * If handing over a store that cannot be scoped is grounds to refuse threads, it is grounds to refuse
   * these. A host that keeps a store per organization passes the option as a function of the
   * organization (`StudioScopedOption`), and Studio asks it for the caller's store. There used to be a
   * second way — `orgScoped: true` on the one object, the host's word that it honoured the `ctx.orgId`
   * it was handed — and it was removed: nothing could check the word, and for `memory`, which is never
   * handed the organization, it was measured false (globex read and deleted acme's thread). Refusing an
   * object by default is the only side of this that fails safe: the cost of a wrong refusal is a config
   * line, and the cost of a wrong service is one organization reading another's data.
   */
  const unscopeableHosts: Array<{ what: string; obj: unknown; fix: string }> = [
    { what: 'vectors', obj: vectors, fix: hostFix('vectors') },
    { what: 'cache', obj: cache, fix: hostFix('cache') },
    { what: 'queue', obj: queue, fix: hostFix('queue') },
    // Same shape as `queue`, and the same reason: the host wraps its own WorkStore, and a released
    // dead-letter event is delivered by whatever consumer owns it — releasing another organization's
    // quarantined event re-runs that organization's handler.
    { what: 'events', obj: events, fix: hostFix('events') },
    { what: 'workflowStore', obj: _wfStoreOpt, fix: 'omit `workflowStore` to use the journal-derived store, which IS org-scoped, '
      + `or ${hostFix('workflowStore')}` },
  ];

  /** The organization this caller is acting as, if any. Identity first — a header is not an identity. */
  const callerOrgScope = (c: Context): string | undefined =>
    principalOf(c.req.raw)?.orgId ?? orgALS.getStore();

  /**
   * The store a request reaches — the object, or the caller's own store from the function form. The
   * organization is `callerOrgScope`, the same reading `requireScopedHost` refuses on, so the refusal
   * and the resolution cannot disagree about who is asking. Routes call this AFTER the refusal check,
   * except where the object's shape decides the answer (`retry`/`release`/`invalidate` → 501), which
   * resolves for the caller's own organization and touches no data.
   */
  const hostStores = { vectors: perOrg(vectors), cache: perOrg(cache), queue: perOrg(queue), events: perOrg(events) };
  const hostFor = <K extends keyof typeof hostStores>(c: Context, what: K): ReturnType<(typeof hostStores)[K]> =>
    hostStores[what](callerOrgScope(c)) as ReturnType<(typeof hostStores)[K]>;

  /**
   * Can THIS caller reach `what`? A predicate, not a Response, because `GET /capabilities` has to answer
   * the same question and must not have to build a 403 to find out.
   *
   * Splitting it mattered. `/capabilities` is what the UI builds itself from, and it kept advertising
   * every surface that had just started refusing — measured, an org-bound admin got
   * `knowledge=true queueManage=true cacheManage=true workflowManage=true memory=true`, and then a 403
   * on every one. The consequences were not cosmetic: `App.tsx` polls Jobs on a 3s interval while
   * `caps.queue` is true, so it 403s every three seconds forever; and `Playground.tsx` ALWAYS sends a
   * threadId while `caps.memory` is true, which made the whole Playground unusable for that admin
   * rather than just its thread list. A capability the caller cannot use is not a capability.
   */
  const hostReachable = (c: Context, what: string): boolean => {
    const entry = unscopeableHosts.find((e) => e.what === what);
    if (!entry?.obj) return true; // not configured — the route answers its own way
    if (typeof entry.obj === 'function') return true; // Studio obtains the caller's own store from it
    return !callerOrgScope(c); // single-org / operator: nothing to isolate from
  };

  /**
   * Said once per object, at the moment a caller is actually refused.
   *
   * The boot warning cannot cover every deployment that needs it, and the gap is not hypothetical:
   * `roleAuth({ admin: { token, orgId } })` binds an organization to the identity — documented as
   * first-class, no `org` option required — and yet reports `multiOrganization: false`, because that
   * flag means "the paid multi-org product", not "identities may carry an org". Measured with exactly
   * that config: six endpoints started answering 403 and the boot warnings printed were ZERO. The
   * operator's only signal was the 403 itself.
   *
   * Warning here instead of only at boot also removes the opposite error — an EE licensee running
   * single-organization got three warnings claiming endpoints "are refused" while nothing was refused.
   * A warning tied to the refusal cannot be wrong in either direction.
   */
  const warnedRefusals = new Set<string>();
  const warnRefusal = (what: string, fix: string): void => {
    if (warnedRefusals.has(what)) return;
    warnedRefusals.add(what);
    console.warn(
      `@gnldev/studio: refused an organization-scoped identity on an endpoint that reaches \`${what}\`. ` +
      'That object owns its own store and cannot be given an organization boundary from here, so ' +
      `serving it would hand one organization another organization's data. To serve these endpoints, ${fix}.`,
    );
  };

  const requireScopedHost = (c: Context, what: string): Response | undefined => {
    if (hostReachable(c, what)) return undefined;
    const fix = unscopeableHosts.find((e) => e.what === what)!.fix;
    warnRefusal(what, fix);
    markRefusal(c.req.raw, 'organization', { detail: 'org_scope_refused' });
    return c.json({
      // A CODE, not just prose. The UI treats an unlabelled 403 as "your token is bad": `isAuthError`
      // matches on status alone, so `shouldForceReauth` fires, the token is cleared and the cache is
      // flushed. Measured — and reachable today by typing a URL, because the nav row is hidden but the
      // route is still registered: an org-bound admin who opens /cache gets `GET /cache/stats` -> 403
      // -> signed out. `useCacheStats` polls every 5s and `useJobs` every 3s, so it repeats on every
      // login. This refusal is about SCOPE, and the caller's session is perfectly valid; saying so is
      // the difference between "you may not see this" and "log in again".
      code: 'org_scope_refused',
      error: `this request reaches \`${what}\`, which is a host-provided object with no organization ` +
        `boundary, so serving it would hand one organization another organization's data — ${fix}, or use an ` +
        'unscoped operator identity.',
    }, 403);
  };

  /** The same question for the conversation store, which has its own (older) refusal. */
  const threadsReachable = (c: Context): boolean => !requireScopedMemory(c);

  /**
   * The same refusal, for the routes that reach the conversation store WITHOUT being thread endpoints.
   *
   * `/agents/:name/run` and `/agents/:name/stream` take a caller-supplied `threadId` and hand it
   * straight to the host's unscoped store, so the boundary that `requireScopedMemory` puts on
   * `/threads*` was walked around by naming the thread instead of fetching it. Measured against the
   * real stack: `GET /threads/<globex-thread>/messages` answered 403 while
   * `POST /agents/bot/run {threadId:'<globex-thread>'}` answered 200 with GLOBEX_PRIVATE_MESSAGE in the
   * model prompt and in the response body — and the run then WROTE to that thread. Read and write, on
   * the surface the sibling routes were closed to.
   *
   * Conditional on a thread actually being named: an agent run that uses no thread touches no
   * conversation store, and refusing it would break org-scoped Playground use for no reason.
   */
  // An empty string names no thread and reaches no store — `runDurable` gates every memory read and
  // write on `memory && threadId`, so a falsy id is inert. Refusing it was an over-refusal with a real
  // shape behind it: the Playground used to send `threadId: runId` even with memory off.
  const requireScopedThread = (c: Context, threadId: unknown): Response | undefined =>
    threadId ? requireScopedMemory(c) : undefined;

  const requirePlatformAdmin = (c: Context, orgBoundMsg: string): Response | undefined => {
    const p = principalOf(c.req.raw);
    if (p?.orgId) return refused(c, 'organization', c.json({ error: orgBoundMsg }, 403));
    if (orgIsolationActive && !isPlatformAdmin(p)) {
      return refused(c, 'organization', c.json({ error: 'platform-admin required (fail-closed: no org scope and no platform-admin grant)' }, 403));
    }
    return undefined;
  };

  /**
   * The request path with the mount prefix removed, so an exemption can name an EXACT route.
   *
   * The org fail-closed guards exempt `GET /me` and `GET /capabilities`, so a refused caller can still
   * learn its own scope and the auth mode. That exemption was written as `path.endsWith('/me')` because
   * this app carries no basePath of its own and a host may mount it anywhere — measured, an inner
   * middleware sees `/me` standalone and `/studio/me` under `app.route('/studio', …)`.
   *
   * Tested against the WHOLE path, it matched any route whose last segment a caller could choose, and
   * three of ours end in a free parameter: `/runs/:id`, `/workflows/run/:runId`, and
   * `/runs/:id/regression/:otherId`. Measured, with the legacy `{read,write}` pair + `org` — the exact
   * configuration the fail-closed guard exists for:
   *
   *   GET /runs                                x-gnl-org: globex -> 403
   *   GET /runs/me                             x-gnl-org: globex -> 200  another org's run
   *   GET /runs/r-globex/regression/me         x-gnl-org: globex -> 200  "textA":"GLOBEX-SECRET"
   *
   * and under the paid strict multi-org net, from an authenticated principal with no org binding:
   *
   *   GET /runs/org:acme:r-acme/regression/me  Bearer unbound   -> 200  "textA":"ACME-SECRET"
   *
   * — the physical `org:<id>:` key is addressable, so that reads ANY organization, not just root data.
   *
   * `c.req.routePath` inside this middleware is the middleware's own pattern, which is exactly the
   * mount prefix plus `/*` (measured: `/*` standalone, `/studio/*` mounted). Stripping it gives the
   * route as registered, so the exemption can be an equality test. A routePath that is not `*`-suffixed
   * leaves the path unchanged and the exemption simply does not apply — failing closed.
   */
  const mountedRouteOf = (c: Context): string => {
    const mount = c.req.routePath.replace(/\/\*$/, '');
    return mount && c.req.path.startsWith(mount) ? c.req.path.slice(mount.length) : c.req.path;
  };
  /** `/me` and `/capabilities` — what a REFUSED caller is still allowed to learn about itself. */
  const isSelfDescribingRoute = (c: Context): boolean => {
    const route = mountedRouteOf(c);
    return route === '/me' || route === '/capabilities';
  };

  // Multi-org (v1 read-only): the org middleware stores it in ALS; on every call `reader` delegates to
  // the view scoped to the current org. A request without an org uses the raw reader. ALS is ALWAYS set
  // up (not ONLY gated by opts.org): the identity-bound org (Principal.orgId) must scope the read surface
  // even if opts.org isn't given (a contract from types.ts — see the middleware below).
  const orgALS = new AsyncLocalStorage<string>();
  const orgViews = new Map<string, JournalReader>();
  // The ROOT scope's reader hides every organization's rows (ADR-0001; `withRootScope`). Root
  // management defined over every organization — the retention sweep, a run purge — takes `rawReader`.
  const rootView = withRootScope(rawReader as unknown as Journal & JournalReader) as unknown as JournalReader;
  function scopedNow (): JournalReader {
    const org = orgALS.getStore();
    if (!org) return rootView;
    let v = orgViews.get(org);
    if (!v) {
      v = withOrg(rawReader as unknown as Journal, org) as unknown as JournalReader;
      orgViews.set(org, v);
    }
    return v;
  }
  const reader: JournalReader = {
    listRuns: () => scopedNow().listRuns(),
    readRun: (id: string) => scopedNow().readRun(id),
    // The birth (run-identity.ts `withBirth`) the scoped view offers: a managed workflow is born through it. A store's
    // journal holds no key (K34), so the birth is offered whenever the raw reader has one, not by its `put`.
    ...(typeof (rawReader as any).beginRun === 'function' ? { beginRun: (id: string, ctx?: unknown) => (scopedNow() as any).beginRun?.(id, ctx) } : {}),
    // The members a journal keeps (K34: the counters and the clock), through the same scoped accessor, so an
    // organization's counters are its own.
    ...Object.fromEntries((['incrBy', 'getCounters', 'now'] as const).filter((m) => typeof (rawReader as any)[m] === 'function')
      .map((m) => [m, (...a: unknown[]) => (scopedNow() as any)[m](...a)])),
    // P1.6b: countRunsByStatus is NOT bridged 1:1 in withOrg (see organization.ts — an org-scoped view
    // would otherwise leak every organization's counts, since the engine-level aggregate has no per-org
    // filter). So unlike every other bridge here, this one uses optional chaining on the DELEGATE call
    // (not just the setup-time typeof check) — under an active org, `scopedNow()` returns a view that
    // genuinely lacks the method, and the call must resolve to `undefined` (→ GET /metrics falls back to
    // its listRuns-based count) rather than throwing.
    ...(typeof (rawReader as any).countRunsByStatus === 'function'
      ? { countRunsByStatus: () => (scopedNow() as any).countRunsByStatus?.() }
      : {}),
    // API-01: listRunsPaged bridged the same way as every other optional capability above — withOrg
    // ALREADY handles org isolation for it (walks the underlying mixed-org pages and strips/filters by
    // prefix, see organization.ts's own listRunsPaged bridge), so a plain delegation through
    // scopedNow() is safe here too, same as listRuns/readRun.
    ...(typeof (rawReader as any).listRunsPaged === 'function'
      ? { listRunsPaged: (q: any) => (scopedNow() as any).listRunsPaged(q) }
      : {}),
    // countRuns takes the run id prefix, so withOrg bridges it per organization and withRootScope per root
    // (organization.ts): plain delegation is scoped. Optional-chained like countRunsByStatus, in case a view lacks it.
    ...(typeof (rawReader as any).countRuns === 'function'
      ? { countRuns: (q?: { runIdPrefix?: string }) => (scopedNow() as any).countRuns?.(q) }
      : {}),
    // The change feed GET /events reads. withOrg passes the organization's run id range down and
    // withRootScope drops organizations' rows (organization.ts), so plain delegation is scoped.
    ...(typeof (rawReader as any).listRunsChangedSince === 'function'
      ? { listRunsChangedSince: (cursor: any, o: any) => (scopedNow() as any).listRunsChangedSince(cursor, o) }
      : {}),
  } as JournalReader;

  /**
   * Studio admits STAFF only: `kind: 'operator'` (@gnldev/auth `callerKind`).
   *
   * Everything Studio shows is anyone's data in the organization — runs with their `resourceId`,
   * full journals, `/metrics`, `/audit`, `/users` — and reading anyone's data is exactly what the
   * operator kind grants and no other kind does. So the boundary is the kind, stated once, rather than
   * deciding route by route which of ~46 reads some other caller may see.
   *
   * It used to refuse one ROLE, `client`. Everyone else walked in, including an end user from
   * @gnldev/auth-ee's user store (default role `viewer`), which then read every other end user's runs.
   * A role says what a caller may DO; it never said whose data it may see.
   *
   * Not here: a request with no principal. The per-endpoint gate answers that with 401. And a provider
   * with no principal model (`bindsIdentity: false`) is the single-operator mode: whoever passed it is
   * staff. Runs BEFORE the org middleware and independently of it.
   */
  if (authProvider && bindsIdentity(authProvider)) {
    app.use('*', async (c, next) => {
      const principal = await authProvider!.authenticate(c.req.raw);
      if (principal) {
        const kind = callerKind(principal);
        if (kind !== 'operator') {
          // This refusal comes before any per-endpoint gate, so the principal is handed to the record here.
          markRefusal(c.req.raw, 'rbac', { principal, detail: 'Studio admits staff only' });
          return c.json({
            error: `access denied: Studio is a staff console and this caller is ${kind === 'application' ? 'an application' : kind === 'subject' ? 'an end user' : 'unnamed'}. `
              + (kind === 'application'
                ? 'An application credential belongs to your backend, against @gnldev/server.'
                : 'Only a principal minted as `kind: \'operator\'` may use it.'),
          }, 403);
        }
      }
      await next();
    });
  }

  // The middleware is only set up if opts.org (header-based resolution) OR an auth provider (which can
  // produce an identity-bound org) exists; if neither exists, no request is scoped (existing shared behavior).
  if (opts.org || authProvider) {
    // Header-based resolution: `x-gnl-org`.
    const resolveOrg = opts.org?.resolve ?? ((req: Request) => req.headers.get('x-gnl-org') ?? undefined);
    app.use('*', async (c, next) => {
      // Header-based org resolution only kicks in if opts.org is EXPLICITLY given (a header never implies
      // a non-opt-in org); the identity-bound org is always valid whenever an auth provider exists.
      const requested = opts.org ? await resolveOrg(c.req.raw) : undefined;
      // An identity-bound org (Cred.orgId → Principal.orgId) OVERRIDES the header: if the bound identity
      // requests a different org, 403 — org scope is based on identity, not a spoofable header.
      const principal = authProvider ? await authProvider.authenticate(c.req.raw) : null;
      const bound = principal?.orgId;
      // FAIL-CLOSED, unconditional: `org` is configured, so this surface CLAIMS organization
      // isolation — but the auth provider has no principal model (the legacy {read,write} pair,
      // whose authenticate() is `return null` by construction). There is no identity to bind an org
      // to, so the only thing left to pick the scope is the x-gnl-org header, and a caller holding
      // any valid read token could then name whichever organization it liked. That is the isolation
      // claim inverted, and it is a property of the CONFIGURATION, not of the request — which is
      // why it is not license-gated like the strict net below, and why a missing token is a
      // different question (that one is still the per-endpoint gate's 401). The same combination is
      // rejected by @gnldev/server; Studio claimed the guarantee without carrying the guard.
      if (opts.org && authProvider && !bindsIdentity(authProvider) &&
          !isSelfDescribingRoute(c)) {
        return refused(c, 'organization', c.json({ error: 'access denied: org isolation is configured but this auth provider binds no identity to an org (fail-closed)' }, 403));
      }
      // STRICT (EE multi-org) FAIL-CLOSED NET: an AUTHENTICATED identity with no org binding AND no
      // explicit platform-admin grant may NOT reach org data/management surfaces — without this, an
      // unbound principal would fall through unscoped and read the whole root journal (the accidental
      // super-admin bug). `/me` + `/capabilities` are exempt so a denied caller can still learn its own
      // scope and the auth mode. principal === null (no token) is NOT touched here → the per-endpoint
      // gate returns the correct 401 (unauthenticated) instead of a misleading 403. Free mode: skipped
      // entirely (strictMultiOrg=false) → behavior unchanged.
      if (
        orgIsolationActive && principal && !bound && !isPlatformAdmin(principal) &&
        !isSelfDescribingRoute(c)
      ) {
        markRefusal(c.req.raw, 'organization', { principal });
        return c.json({ error: 'access denied: no org scope and no platform-admin grant (fail-closed)' }, 403);
      }
      if (bound && requested && requested !== bound) {
        markRefusal(c.req.raw, 'organization', { principal });
        return c.json({ error: `org mismatch: identity is bound to org '${bound}'` }, 403);
      }
      // An identity-bound org scopes BOTH surfaces. It used to scope only GET: on a write the org was
      // taken from the explicit header alone, so a bound admin sending no header fell through with an
      // empty ALS — and `scopedNow()` returns the RAW root journal when the ALS is empty. Since
      // withOrg's physical prefix is `org:<id>:`, that made another organization's keys directly
      // addressable: POST /runs/org:globex:victim/cancel from an acme-bound admin returned 200 and
      // cancelled it (terminally — every later resume is refused), and /fork copied that run's prompt
      // and model output into a key the caller could then read back through the legitimate org-scoped
      // GET surface. The reasoning for the old shape was that binding would otherwise "lock out all
      // Studio management", but the answer to that is to scope the write, not to drop the boundary:
      // a bound admin still manages its OWN organization, and another org's physical key now resolves
      // to `org:<self>:org:<other>:…`, which does not exist → the same 404 the endpoints already
      // document. An EXPLICIT org header on a write remains rejected (v1 read-only rule) — that is a
      // separate question from which org the caller is bound to.
      if (requested && c.req.method !== 'GET') {
        markRefusal(c.req.raw, 'organization', { principal });
        return c.json({ error: 'writes are not supported in an org context (v1 read-only audit) — use @gnldev/server\'s org option for writes' }, 403);
      }
      const org = bound ?? requested;
      if (!org) return next();
      if (org.includes(':')) return c.json({ error: "invalid org: cannot contain ':'" }, 400);
      await orgALS.run(org, () => next());
    });
  }

  const rw = reader as Partial<Journal> & JournalReader;
  // B2: the journal the store's port is read from for a whole-record family (the policy document): the host's own
  // journal for the root scope, its `withOrg` view for an organization's request. `reader` above is a bridge object and
  // `rawReader` may be a Proxy (`asReaderJournal`); neither carries the port, the host's journal does.
  function storeJournalNow (): Journal {
    const org = orgALS.getStore();
    return org ? storeViewOf(org) as unknown as Journal : storeSource as Journal;
  }
  // The host's own journal, the object the store's port is read from. A host that hands `storage.runs` itself (a
  // RunJournal: `listRuns` answers a page, no `listRunsPaged`) is adapted by `asReaderJournal` into a Proxy with no
  // port; its `toJournal` bridge is the store-made object with both the port and the paged list the optimizer reads.
  const storeSource: unknown = rawReader === rawReaderIn
    ? rawReaderIn
    : (() => { try { return toJournal(rawReaderIn as never); } catch { return rawReaderIn; } })();
  /**
   * Whether the host gave Studio a STORE: the host's own journal carries the store's port. Every write Studio makes (a
   * managed workflow or agent version, an alert marker, a policy, a cancel, a purge) is a store operation through that
   * port, so this is the one answer to "can Studio write". Decided from the port, never from which key-value members
   * an object happens to have: a member that goes away must not turn a feature off, or a check on, silently.
   */
  const writable = hasStorePort(storeSource);
  // B2: the store-made view of a scope, for whatever reads the store's records through its port behind a read of
  // runs (the price table of `getRunCost`, the optimizer and the lab): an organization's `withOrg` view, and at the
  // root the root's `withRootScope` view, so organizations' rows stay hidden there exactly as through `scopedNow()`.
  // Made from the host's own journal, like `storeJournalNow()`: the bridge `reader` and the `asReaderJournal` Proxy
  // carry no port.
  const storeViews = new Map<string, JournalReader>();
  function storeViewOf (org: string | undefined): JournalReader {
    const k = org ?? '';
    let v = storeViews.get(k);
    if (!v) {
      v = (org
        ? withOrg(storeSource as Journal, org)
        : withRootScope(storeSource as Journal & JournalReader)) as unknown as JournalReader;
      storeViews.set(k, v);
    }
    return v;
  }
  /** The store-made view of this request's scope (`storeViewOf`): what a reader of the store's records is handed. */
  function scopedStoreNow (): JournalReader {
    return storeViewOf(orgALS.getStore());
  }

  /** Whether `e` is the store's refusal of a reader with no port (StorePortMissingError, matched by its fixed name). */
  function isStorePortRefusal (e: unknown): boolean {
    return (e as { name?: unknown } | null)?.name === 'StorePortMissingError';
  }

  /** Whether `given` carries a store port: the store's own refusal (StorePortMissingError) is "no", anything else is thrown. */
  function hasStorePort (given: unknown): boolean {
    try { recordsOf(given, 'studioApiApp'); return true; } catch (e) { if (isStorePortRefusal(e)) return false; throw e; }
  }

  /**
   * A best-effort store read's `.catch`: a failed read answers `fallback` as before, but a reader with no store port is
   * refused loudly (PL75d) — its "nothing there" would silently drop what the store holds (an owner, a seed, a name).
   */
  function unlessPortMissing<T> (fallback: T): (e: unknown) => T {
    return (e) => { if (isStorePortRefusal(e)) throw e; return fallback; };
  }

  /** Runs a handler's store reads; a reader with no store port answers `storePortRefusal` (the reason and a code). */
  async function refusingPortless (c: Context, answer: () => Promise<Response>): Promise<Response> {
    try { return await answer(); } catch (e) { const refused = storePortRefusal(c, e); if (refused) return refused; throw e; }
  }

  /**
   * The one way this server talks to an alert webhook.
   *
   * Both alert sites already swallowed errors, which reads as "this cannot break the request" — and
   * that is exactly why the missing bound went unnoticed: a rejected POST was handled, a POST that
   * never settles was not, and `.catch()` says nothing about time. Written once because the two call
   * sites are identical in every respect that matters, and a third alert added later should not have
   * to rediscover that `fetch` waits forever by default.
   */
  /** The alert markers (one per pending approval, one per organization over budget): the store's `studio:alert` records, at the root. */
  const ALERT_NS = 'studio:alert';
  async function postAlert (payload: unknown): Promise<void> {
    const webhook = opts.alerts?.webhook;
    if (!webhook) return;
    await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts.alerts?.timeoutMs ?? 5_000),
    }).catch(() => { /* alerts are best-effort: a broken receiver must not break the endpoint */ });
  }

  // If memory isn't given and reader is a writable Journal, derive it from the factory (CLI/dev default).
  const fixedMemory: StudioMemory | undefined = typeof memory === 'function'
    ? undefined
    : memory ?? (opts.memoryFactory && writable ? opts.memoryFactory(reader as unknown as Journal) : undefined);
  const hasMemory = typeof memory === 'function' || !!fixedMemory;
  /**
   * The memory a request reaches: the fixed object, or — when `memory` is a function — the calling
   * organization's, built once per organization. The organization is read the way `requireScopedMemory`
   * reads it, so the refusal and the resolution cannot disagree about who is asking.
   */
  const memoryOf = perOrg(memory);
  const memoryFor = (c: Context): StudioMemory | undefined => {
    if (typeof memory === 'function') return memoryOf(callerOrgScope(c));
    const org = callerOrgScope(c);
    if (!memory || !org) return fixedMemory;
    const store = objectMemoryFor(org);
    return store instanceof MemoryNotSplittableError ? undefined : store;
  };
  /**
   * An organization's copy of the `memory` OBJECT, or the refusal that says it cannot have one. Asked of
   * durable's single rule once per organization and kept (a config does not change under a running
   * server, so neither does the answer — and the refusal is logged once, not on every poll).
   */
  const BOOT_CHECK_ORG = 'studio-boot-check';
  const objectMemoryByOrg = new Map<string, StudioMemory | MemoryNotSplittableError>();
  const objectMemoryFor = (org: string): StudioMemory | MemoryNotSplittableError => {
    const known = objectMemoryByOrg.get(org);
    if (known) return known;
    let answer: StudioMemory | MemoryNotSplittableError;
    try {
      answer = splitMemoryForOrganization(memory as object, org) as StudioMemory;
    } catch (e) {
      if (!(e instanceof MemoryNotSplittableError)) throw e;
      answer = e;
    }
    objectMemoryByOrg.set(org, answer);
    return answer;
  };
  /**
   * Whether thread storage is organization-scoped.
   *
   * `memoryFactory` is handed the ALS-aware reader, so everything it writes lands under
   * `org:<id>:` — measured. A `memory` object the host passes DIRECTLY has no notion of an
   * organization and cannot be given one from out here: it is somebody else's object with its own
   * store behind it. So the same endpoints are isolated under one option and not under the other.
   *
   * Measured with a host-provided memory and an acme-bound identity: `GET /threads` listed globex's
   * thread and `GET /threads/globex-thread/messages` returned its contents. Writes were already
   * refused by the org-write guard; reads were not.
   *
   * A host whose conversations are kept per organization passes `memory` as a function of the
   * organization, and each organization gets its own object. There is no flag to declare one object
   * scoped: `orgScoped: true` was one, and with it set globex read and deleted acme's thread — a
   * `Memory` is never told who is asking, so the object could not have kept the promise.
   */
  const memoryIsOrgScoped = !memory || typeof memory === 'function';

  // Managed workflow definitions: the store's `studio:workflow` records, keyed by the workflow's name, in the request's
  // scope (an organization's view, or the root's), so an organization's definitions are its own.
  const WF_NS = 'studio:workflow';
  const wfRecords = () => recordsOf(scopedStoreNow(), 'workflowStore');
  const wfStoreSource: StudioScopedOption<StudioWorkflowStore> | undefined = _wfStoreOpt ?? (
    writable
      ? {
        async list () {
          return (await wfRecords().listRecords<WorkflowDef>(WF_NS)).map((r) => r.value).filter(Boolean);
        },
        async get (name: string) {
          return (await wfRecords().getRecord<WorkflowDef>(WF_NS, name))?.value ?? undefined;
        },
        async set (def: WorkflowDef) { await wfRecords().putRecord(WF_NS, def.name, def); },
        async delete (name: string) { await wfRecords().deleteRecord(WF_NS, name); },
      }
      : undefined
  );

  const wfStoreOf = perOrg(wfStoreSource);

  // Can a managed workflow run with the REAL engine? (compiler + agent.run + writable journal)
  const canRunManaged = !!wfStoreSource && !!compileWorkflow && !!gnl?.run && writable;

  /**
   * The workflow store, for a REQUEST — `undefined` when this caller may not reach it.
   *
   * Every route-level use goes through here rather than touching `wfStoreSource`, because gating the
   * sites I happened to be looking at is exactly how the hole stayed open. The refusal was added to
   * list/def/CRUD and missed the three routes that RUN a managed workflow, so an org-bound admin got
   * 403 on `GET /workflows/secret/def` and 200 on `POST /workflows/secret/run` — measured, returning
   * the other organization's prompt template verbatim in the dry-run output, and executing it for real
   * without `dryRun`. Reading the store now requires a request, and a request has to pass the gate.
   */
  /**
   * Binds the store to the caller's organization instead of asking ten call sites to remember.
   *
   * `StudioWorkflowStore` now takes a `ctx` on every method, and threading it by hand would have meant
   * editing `wf.get(name)` in ten places and every place added later — which is the exact shape of
   * every isolation defect this file has shipped: a rule applied to the call sites someone was looking
   * at. `wfStoreFor` is already the ONLY way to reach the store, so binding here means a call site
   * cannot drop the context even by writing the obvious thing.
   */
  const wfStoreFor = (c: Context): StudioWorkflowStore | undefined => {
    if (!wfStoreSource || requireScopedHost(c, 'workflowStore')) return undefined;
    const store = wfStoreOf(callerOrgScope(c))!;
    const ctx: StudioCallbackCtx = { orgId: callerOrgScope(c) };
    return {
      list: () => store.list(ctx),
      get: (name) => store.get(name, ctx),
      set: (def) => store.set(def, ctx),
      delete: (name) => store.delete(name, ctx),
    };
  };

  /**
   * The refusal, for the routes that would otherwise answer "not found".
   *
   * `wfStoreFor` returns `undefined` both when there is no store and when this caller may not reach
   * one — and the routes that RUN a workflow read that as "no such workflow" and answered 404. Nothing
   * leaked, but the two situations are not the same and a 404 hides the one the operator has to act on:
   * "this deployment's workflow store has no organization boundary" is a configuration fact, while
   * "no such workflow" is a fact about the request. The read routes already say so; these said the
   * opposite of the truth.
   *
   * It is also the only honest answer available. We could not look in the managed store, so we are not
   * in a position to report that the workflow is absent from it.
   */
  const wfStoreRefusal = (c: Context): Response | undefined =>
    wfStoreSource ? requireScopedHost(c, 'workflowStore') : undefined;

  /** Compiles a managed WorkflowDef and runs it with the SAME engine as code workflows (parity with registry.runWorkflow).
   * P0.4 `resume` forwards typed HITL payloads to wf.runResumable (only meaningful
   *  when the compiled workflow supports it); a `{status:'canceled'}` result maps into `canceled` the
   * SAME way `suspended`/`paused` already do (mirrors registry.ts's runWorkflow mapping). */
  async function runManaged (store: StudioWorkflowStore, name: string, input: unknown, runId: string, maxSteps?: number, dryRun?: boolean, overridesFor?: (name: string) => Promise<{ model?: string; system?: string } | undefined>, resume?: Record<string, unknown>, callCtx?: StudioCallbackCtx): Promise<{ runId: string; output?: unknown; suspended: boolean; paused?: boolean; canceled?: boolean; dryRun?: boolean; stepId?: string; reason?: unknown; steps: { id: string; kind: string; output: unknown }[] }> {
    const def = await store.get(name);
    if (!def) throw new Error(`workflow '${name}' not found`);
    // Dry-run: the real agent is NEVER CALLED (deterministic stub response) + the journal is TEMPORARY
    // memory → zero LLM cost, zero persistent trace; validates flow/template/input wiring end-to-end.
    const runAgent = dryRun
      ? async (agentName: string, o: { prompt?: string }) => ({ text: `[dry-run] ${agentName}: ${String(o.prompt ?? '').slice(0, 120)}` })
      : async (n2: string, o: { runId: string; prompt?: string }) => {
          const mo = overridesFor ? await overridesFor(n2) : undefined; // workflow steps also use the promoted version (based on the caller's org)
          // `callCtx` is the same per-request identity `/agents/:name/run` and the code-workflow route
          // hand the runner. A managed step used to call `run` with two arguments, so a runner that
          // scopes by `ctx.orgId` saw an agent step of a managed workflow as a call from nobody.
          return gnl!.run!(n2, { ...o, ...(mo?.model ? { model: mo.model } : {}), ...(mo?.system != null ? { system: mo.system } : {}) }, callCtx);
        };
    const wf = compileWorkflow!(def, runAgent as any, input);
    // The workflow engine reads and writes the store through the journal's link (B8): a dry run runs on a store of its
    // own, in memory, dropped with the call; a real run on the store-made view of the request's scope.
    const journal: Journal = dryRun ? (new InMemoryJournal() as unknown as Journal) : (scopedStoreNow() as unknown as Journal);
    // The run acts for the request's caller: on a journal that keeps owners, the workflow is born for
    // them (`beginRun`) — or refused, if the id names a run they may not act on.
    const ctx = { runId, journal, identity: runIdentity(callCtx?.caller ?? UNKNOWN, runId) };
    let output: unknown; let suspended = false; let paused = false; let canceled = false; let stepId: string | undefined; let reason: unknown;
    if (wf.runResumable) {
      const rOpts = {
        ...(maxSteps != null ? { maxSteps } : {}),
        ...(resume ? { resume } : {}),
      };
      const r = await (wf.runResumable as any)(input, ctx, Object.keys(rOpts).length ? rOpts : undefined);
      if (r.status === 'suspended') { suspended = true; stepId = r.stepId; reason = r.reason; }
      else if (r.status === 'paused') { paused = true; stepId = r.stepId; }
      else if (r.status === 'canceled') { canceled = true; stepId = r.stepId; reason = r.reason; }
      else output = r.output;
    } else {
      output = await wf.run(input, ctx);
    }
    const steps: { id: string; kind: string; output: unknown }[] = [];
    for (const s of wf.build()) steps.push({ id: s.id, kind: 'agent', output: await workflowStepOutputOf(ctx.journal, runId, s.id) });
    return { runId, output, suspended, paused, canceled, ...(dryRun ? { dryRun: true } : {}), stepId, reason, steps };
  }

  // ── Governance: audit log ────────────────────────────────────────
  // Every successful WRITE action is logged as a line of the store's audit trail (`audit_log`, appendAudit).
  // Best-effort: only on a writable journal; errors are SWALLOWED — never breaks the main flow.
  type AuditAction =
    | 'approve' | 'deny' | 'fork'
    | 'thread.rename' | 'thread.delete' | 'thread.truncate'
    | 'workflow.create' | 'workflow.update' | 'workflow.delete'
    | 'tool.exec' | 'agent.run'
    | 'agent.version' | 'agent.promote' | 'agent.gate' | 'agent.delete' | 'agent.version-delete'
    | 'run.purge' | 'run.compensate' | 'run.cancel' | 'retention.sweep' | 'policy.update' | 'pricing.update'
    | 'org.budget' | 'org.create' | 'org.delete'
    | 'user.create' | 'user.delete' | 'user.revoke' | 'user.update'
    | 'job.retry' | 'event.release' | 'cache.invalidate' | 'run.otel-export' | 'optimizer.replay' | 'lab.explain' | 'lab.best-form' | 'lab.capsule' | 'lab.thread'
    | 'lab.scenario-save' | 'lab.scenario-edit' | 'lab.scenario-delete' | 'lab.scenario-run' | 'lab.playground' | 'lab.prune' | 'lab.words' | 'workflow.cancel' | 'workflow.step.answer'
    | 'agent.approve' | 'agent.block';
  /**
   * Actor attribution — priority: an authenticated principal.id (e.g. a basic-auth user) > the
   * x-gnl-actor header (the PERSON behind a shared token — cooperative attribution, like a git author) >
   * role:<role> > anon. A token-only cred has no principal.id → the header is kept (so teams can keep a
   * per-person trail); if there's no header either, it falls back to role:<role>. This makes spoofing
   * pointless (token holders can already impersonate each other) while still preserving person-level
   * info. Extracted so the agent-registry approve/block endpoints can pass it as approveAgent/blockAgent's
   * `by` argument without duplicating the derivation.
   */
  function actorOf (c: Context): string {
    const p = principalOf(c.req.raw);
    return p?.id ?? c.req.header('x-gnl-actor') ?? (p?.roles[0] ? `role:${p.roles[0]}` : 'anon');
  }
  /**
   * The actor for an AUTHORIZATION decision — the same chain as `actorOf` MINUS the header.
   *
   * `x-gnl-actor` is cooperative attribution (a git author line): it lets an operator console with
   * no per-user auth still say who clicked, and `auth-org.test.ts:34` pins that a real `principal.id`
   * outranks it. Fine for an audit column, wrong for a gate. Once the ownership lock started reading
   * this value, a caller could answer its own refusal: `409 belongs to actor 'ayse'` becomes a 200
   * by repeating the request with `x-gnl-actor: ayse`. Token-only deployments are the whole exposure
   * — roleAuth's bearer creds deliberately carry no `id` (role-auth.ts), so there the header WAS the
   * value the lock compared.
   *
   * The role fallback stays and is load-bearing, not cosmetic: `role:admin` is not a user identity,
   * but no `resourceId` equals it, so an operator resuming someone's owned run is still refused.
   * Returning `undefined` would silence the lock and hand back the hole this closes.
   */
  function verifiedActorOf (c: Context): string {
    const p = principalOf(c.req.raw);
    // Kind-qualified (`operator:ops`): staff and end users share one id string space, and this value
    // is compared against run stamps a USER's id also lands in. See @gnldev/auth `actorIdOf`.
    return actorIdOf(p) ?? (p?.roles[0] ? `role:${p.roles[0]}` : 'anon');
  }
  /** The line's target classification (§7d `target_kind`, CHOSEN BY THE WRITER, never returned): by the action's family. */
  function auditTargetKind (action: AuditAction): AuditTargetKind {
    if (action.startsWith('user.')) return 'user';
    if (action.startsWith('org.')) return 'org';
    if (action.startsWith('thread.')) return 'thread';
    if (action === 'job.retry') return 'job';
    if (action.startsWith('agent.')) return 'agent';
    if (action.startsWith('run.') || action === 'approve' || action === 'deny' || action === 'fork' || action === 'workflow.cancel' || action === 'workflow.step.answer'
      || action === 'lab.capsule' || action === 'lab.explain' || action === 'lab.prune' || action === 'lab.thread' || action === 'lab.words') return 'run';
    return 'other';
  }
  /**
   * `about`: the person the line is about and her organization, read by the route from the row it holds BEFORE the
   * action deletes it (a run's owner before its purge, a thread's before its deletion, the user's record before her
   * removal), never from the request. Absent, the audit writer reads the run's or thread's row itself (a line written
   * while the row still exists).
   */
  async function audit (c: Context, action: AuditAction, target: string, detail?: unknown, kind?: AuditTargetKind, about?: { subjectId?: string; orgId?: string }): Promise<void> {
    if (!writable) return;
    try {
      const actor = actorOf(c);
      const p = principalOf(c.req.raw);
      // Org context — the audit "org" column (see Audit.tsx it.org):
      //  (1) the bound identity's orgId (if any) → which org the work was done on behalf of.
      //  (2) for operator actions that MANAGE an org (org.create/delete/budget), the actor is unbound (no orgId),
      //      but the relevant org IS ALREADY the target → use target so the column doesn't stay empty.
      //  (3) user.create: the new user's org is carried in detail.orgId.
      const orgFromTarget = action === 'org.create' || action === 'org.delete' || action === 'org.budget' ? target : undefined;
      const orgFromDetail = action === 'user.create' && detail && typeof detail === 'object'
        ? (detail as { orgId?: string }).orgId : undefined;
      // (4) a line ABOUT A PERSON (`user.*`) is filed under the person's organization, never `''` when she has one, so
      //     her erasure, which reads her lines by (organization, person), reaches it (§7d THE ORGANIZATION OF A LINE).
      const orgOfPerson = !p?.orgId && !orgFromDetail && action.startsWith('user.') && opts.users
        ? (await opts.users.list()).find((u) => u.id === target)?.orgId : undefined;
      const org = p?.orgId ?? about?.orgId ?? orgFromTarget ?? orgFromDetail ?? orgOfPerson;
      // The store's audit trail (B11, §7d `audit_log`), written through the ROOT journal's port: the line is filed
      // under the organization it is about (`org`, the root `''` when none), never under the caller's view, so an
      // unbound operator reads every organization's lines and a bound identity its own (GET /audit).
      /**
       * `reason` is whatever the caller sent in `x-gnl-reason`, so a review can ask "why" and not only
       * "who". Not required, deliberately: making it mandatory would break every existing operator
       * script on the day it shipped, and a trail nobody can write to is worse than one with blanks.
       *
       * There is deliberately no `actingAs` here. I added one and then measured that it can never fill
       * on this surface: `org = bound ?? requested` and an explicit org header is REFUSED on any
       * non-GET (the v1 read-only rule, line ~971), so on a write the ALS only ever holds the caller's
       * own binding. A platform identity crossing into an organization does it through
       * `@gnldev/server`, which is where that field now lives.
       */
      const reason = c.req.header('x-gnl-reason')?.slice(0, 300);
      await appendAuditLine(rawReader, {
        orgId: org ?? '',
        actor,
        action,
        targetKind: kind ?? auditTargetKind(action),
        targetId: target,
        ...(about?.subjectId !== undefined ? { subjectId: about.subjectId } : {}),
        ...(reason ? { reason } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    } catch { /* audit is best-effort — swallow */ }
  }

  // ── Managed agent versions: draft → promote/rollback (EE governance wave 2) ─────
  // Each agent has a single journal record: version list + active (prod) version number. Versions are
  // IMMUTABLE (a new record = a new version); promote only moves the 'active' pointer → rollback = promoting
  // an older version. Every change is logged to audit.
  const AGENT_STORE_NS = 'studio:agent';
  const agentStoreEnabled = writable;
  type AgentStore = {
    list(): Promise<ManagedAgentRecord[]>;
    get(name: string): Promise<ManagedAgentRecord | undefined>;
    put(rec: ManagedAgentRecord): Promise<void>;
    /** PERMANENTLY deletes the agent record (with ALL its versions) (as OPPOSED TO the workflow store's
     *  tombstone/`put(key,null)` pattern — a real delete). */
    delete(name: string): Promise<void>;
  };
  /** Agent version store (list/get/put/delete): the store's `studio:agent` records, keyed by the agent's name, in the
   *  scope of `view` (a store-made view: an organization's `withOrg`, or the root's). */
  function makeAgentStore(view: unknown): AgentStore | undefined {
    if (!agentStoreEnabled) return undefined;
    const records = () => recordsOf(view, 'agentStore');
    return {
      async list() {
        const out: ManagedAgentRecord[] = [];
        for (const r of await records().listRecords<ManagedAgentRecord>(AGENT_STORE_NS)) {
          const rec = r.value;
          if (rec && typeof rec === 'object' && Array.isArray(rec.versions)) out.push(rec);
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
      },
      get: async (name) => (await records().getRecord<ManagedAgentRecord>(AGENT_STORE_NS, name))?.value ?? undefined,
      put: async (rec) => { await records().putRecord(AGENT_STORE_NS, rec.name, rec); },
      // The exact record: a key, not a range, so an agent whose name begins with this one's ('dd2' for 'dd') is untouched.
      async delete(name: string) { await records().deleteRecord(AGENT_STORE_NS, name); },
    };
  }
  /**
   * ORG-SCOPED agent version store: a bound identity (Principal.orgId) only manages/sees/promotes ITS OWN
   * org's versions (via the withOrg prefix); an unbound operator manages the root (shared) namespace.
   * Note: runtime enforcement (@gnldev/server's actual traffic) is a separate layer — this store brings org
   * isolation to Studio playground/workflow runs and to management/visibility.
   */
  function agentStoreFor(c: Context): AgentStore | undefined {
    // Priority: identity-bound org (Principal.orgId) > org resolved from header/ALS (GET only; the read
    // context scoped by the org middleware) > root (shared) namespace. Without the former, header-based
    // org resolution (when there's no auth binding) would make GET /managed-agents return the root store
    // for EVERY org (a leak) — see Phase 0.4.
    const bound = principalOf(c.req.raw)?.orgId ?? orgALS.getStore();
    return makeAgentStore(storeViewOf(bound));
  }

  /** If an active (promoted) managed version exists, returns its model/system override (per the caller's org).
   * An explicit user override (body.model/system) OVERRIDES the managed version (playground experimentation). */
  async function managedOverrides(name: string, c: Context): Promise<{ model?: string; system?: string } | undefined> {
    const store = agentStoreFor(c);
    if (!store) return undefined;
    const rec = await store.get(name);
    if (!rec || rec.active == null) return undefined;
    const v = rec.versions.find((x) => x.version === rec.active);
    return v ? { model: v.model, ...(v.system != null ? { system: v.system } : {}) } : undefined;
  }

  // Is multi-org ON? Only if the host gave org OR the auth provider reports multiOrganization (paid
  // @gnldev/auth-ee). Neither exists on the free tier → org surfaces are NEVER shown: it runs in a single
  // implicit org, and the user is never aware multi-org exists.
  const multiOrganizationEnabled = !!opts.org || !!authProvider?.capabilities?.().multiOrganization;
  if (!memoryIsOrgScoped && multiOrganizationEnabled) {
    // Said at boot, not at the first 500: a host reading this can change one option, while a user
    // hitting the refusal can only file a bug about a feature that looks broken. Asked of the same rule
    // that answers requests, with a throwaway organization (built, never opened, then forgotten); the
    // rule logs the refusal, and the warning repeats it where a host reads boot output.
    const boot = objectMemoryFor(BOOT_CHECK_ORG);
    objectMemoryByOrg.delete(BOOT_CHECK_ORG);
    if (boot instanceof MemoryNotSplittableError) {
      console.warn(
        '@gnldev/studio: `memory` was passed directly while multi-organization is enabled and it cannot be ' +
        'split per organization, so the thread endpoints answer 500 `memory_not_splittable` to organization-scoped identities. ' + boot.message,
      );
    }
  }
  // The same sentence for the same problem, for every OTHER host object with it. `memory` got a boot
  // warning and a refusal; its four siblings got an advisory `{ orgId }` argument that no host is
  // obliged to read, and nothing was said at boot about any of them.
  //
  // Gated on `opts.org` rather than `multiOrganizationEnabled`, because the capability flag is the
  // wrong question here. It means "the paid multi-org product is licensed", and measured, an EE
  // licensee running SINGLE-TENANT — no `opts.org`, no org-bound identity, nothing refused — got three
  // warnings saying its endpoints "are refused". `opts.org` is the host deliberately turning on
  // per-organization scoping, which is the only boot-time fact that predicts a refusal. Everything the
  // boot check cannot see is covered by `warnRefusal`, which fires when a caller is actually refused
  // and therefore cannot be wrong in either direction.
  if (opts.org) {
    for (const { what, obj, fix } of unscopeableHosts) {
      if (!obj || typeof obj === 'function') continue;
      console.warn(
        `@gnldev/studio: \`${what}\` was passed directly while multi-organization is enabled. It owns ` +
        'its own store and cannot be given an organization boundary from here, so the endpoints that ' +
        `reach it are refused to organization-scoped identities rather than serving one organization another ` +
        `organization's data. To serve them, ${fix}.`,
      );
    }
  }

  // PUBLIC (exempt from the read gate): lets the UI discover the auth mode + premium capabilities (sso/rbac...) BEFORE login.
  /**
   * Every capability, as a function of the two reachability predicates.
   *
   * Taking them as arguments is what lets `scopeRefused` below be DERIVED rather than enumerated: the
   * same expressions are evaluated twice, once as this caller and once as an unscoped operator, and the
   * difference is the answer. A hand-written list beside hand-written booleans is two things to keep in
   * step, and they had already drifted in both directions before anyone edited them again —
   * `queueManage` was announced as scope-refused on a host with no `queue.retry` at all (refused for
   * everyone, so refused for no scope reason), and `workflowExec` depends entirely on scope yet was
   * missing from the list. Nothing here can drift, because there is only one expression per capability.
   */
  /** A capability that depends on an optional method: asked of the caller's own store. A factory that
   *  throws leaves the capability off rather than failing `/capabilities`. */
  const hostHas = <K extends keyof typeof hostStores>(c: Context, what: K, method: string): boolean => {
    try { return typeof (hostFor(c, what) as Record<string, unknown> | undefined)?.[method] === 'function'; } catch { return false; }
  };
  const capsFor = (c: Context, reach: (what: string) => boolean, threads: boolean, unscoped: boolean) => ({
      resume: !!resume,
      compensate: !!compensate,
      chat: !!chat,
      org: !!opts.org,
      fork: !!resume && writable,
      playground: !!gnl,
      stream: !!gnl?.stream,
      tools: !!gnl?.listTools,
      toolExec: !!gnl?.runTool,
      toolExecDurable: !!gnl?.runTool && !!gnl?.toolExecDurable,
      memory: hasMemory && threads,
      workflows: !!gnl?.listWorkflows || !!workflows,
      workflowExec: !!gnl?.runWorkflow || (canRunManaged && reach('workflowStore')),
      scorers: !!scorers,
      datasets: !!datasets,
      mcp: !!mcp?.length,
      a2a: !!a2a,
      queue: !!queue && reach('queue'),
      // "Retry" action in the Jobs view: on if the host implemented queue.retry (RBAC is also
      // enforced server-side on every request via allow(c,'write') — this is only button visibility).
      queueManage: hostHas(c, 'queue', 'retry') && reach('queue'),
      // Dead-letter view (@gnldev/events quarantine): on if the host gave an events object. Named
      // `deadEvents` rather than `events`, because `/events` is already this API's SSE change stream
      // and a capability that reads as "the SSE stream is on" would be read that way.
      deadEvents: !!events && reach('events'),
      // "Release" action in the Dead-letter view: on if the host implemented events.release (RBAC is
      // also enforced server-side on every request via allow(c,'write') — this is only button
      // visibility, same pattern as queueManage/cacheManage).
      eventsManage: hostHas(c, 'events', 'release') && reach('events'),
      // Cache view (@gnldev/cache hit/miss + size): on if the host gave a cache instance.
      cache: !!cache && reach('cache'),
      // Manual invalidate button: on if the host implemented cache.invalidate (RBAC is again enforced
      // server-side via allow(c,'write') — this is only button visibility, same pattern as queueManage).
      cacheManage: hostHas(c, 'cache', 'invalidate') && reach('cache'),
      // Scheduler (@gnldev/scheduler trigger introspection): READ-ONLY store reads (see GET /scheduler/triggers),
      // it needs neither a separate opts.scheduler surface nor a running instance — the writable journal's store
      // is enough (returns an empty list if the host doesn't use @gnldev/scheduler: its tables are never created by a read).
      scheduler: writable,
      knowledge: !!vectors && reach('vectors'),
      workflowManage: !!wfStoreSource && reach('workflowStore'),
      // Governance: approval queue (needs resume), audit + organizations (need a writable journal + listKeys).
      approvals: !!resume,
      audit: writable,
      // Agent approval registry (governance): review/approve/block code-defined agents recorded by
      // @gnldev/server's boot-time recording (see GET/POST /agents/registry* below) — SAME auto-detection
      // pattern as audit/scheduler, no separate host option needed.
      // `!callerOrgScope(c)`, because all three routes this gates are `requirePlatformAdmin` and an
      // org-bound identity is refused by every one of them. Without it the capability said `true` to a
      // caller it was untrue for, and each consumer had to reintroduce the per-caller truth by hand:
      // `Agents.tsx` carried a `!me.data?.orgId` clause beside the flag, and `useAgentRegistry` grew an
      // `enabled` argument after being burned — a background poll on a 403 logs the user out.
      //
      // `writable` is decided once at construction; who is asking
      // is decided per request. A capability that mixes the two has to be corrected at every call site,
      // and the third consumer is the one that forgets. Not covered by `scopeRefused`: this is
      // platform-admin gating, not an unscopeable host object — the boolean was wrong, not unexplained.
      agentRegistry: writable && unscoped,
      // Compliance reports: findings produced in this run by the pii/moderation/prompt-injection
      // processors (`${runId}:procreport:...`) — the SAME auto-detection pattern as audit/scheduler: writable +
      // listKeys is enough, no separate host option is NEEDED (returns an empty list if the host doesn't use a processor).
      processors: writable,
      // The organizations surface is shown ONLY when multi-org is on (paid/opt-in). Hidden on free.
      organizations: multiOrganizationEnabled && writable,
      // Budget management lives in the org panel → also depends on multi-org.
      budgetManage: multiOrganizationEnabled && writable,
      // Create/delete org (multi-org + writable + listKeys). Delete additionally needs deletePrefix (checked at the endpoint).
      orgManage: multiOrganizationEnabled && writable,
      // User management (paid): on if the host gave a userStore.
      userManage: !!opts.users,
      agentVersions: agentStoreEnabled,
      evalGate: !!(opts.evalGate && datasets),
      purge: writable,
      policy: writable,
      retention: !!opts.retention && writable,
      // OTEL export button: on if the host gave opts.otelExport (RBAC is again enforced server-side
      // via allow(c,'write') — this is only button visibility, same pattern as queueManage/cacheManage).
      otelExport: !!opts.otelExport,
      // Cost optimizer tab: on if the host gave opts.optimizer. Every call is handed this request's
      // org-scoped reader, so an organization's admin diagnoses and replays only its own runs.
      optimizer: !!opts.optimizer,
      // Lab tab: on if the host gave opts.lab — the same org-scoped reader as every other route.
      lab: !!opts.lab,
      // D3-A: durable run cancel (POST /runs/:id/cancel) — writes cancelAgentRun's cross-worker flag.
      // Studio has no in-process AbortController registry (unlike @gnldev/server's P0.3 in-flight abort),
      // so this is the durable-flag path ONLY: a canceled run stops at its NEXT fresh model step,
      // wherever it's running. Needs nothing but a writable journal (cancelAgentRun only get/put's a flag).
      runCancel: writable,
      // D3-A: durable workflow-run cancel (POST /workflows/runs/:id/cancel) — mirrors @gnldev/server's
      // P0.4 /workflows/runs/:id/cancel (reimplemented inline, see the route's own JSDoc for why).
      // Same capability gate as the suspended-runs registry itself (GET /workflows/runs) needs.
      workflowRunCancel: writable,
      // Auth: if a provider exists the UI requires login; provider.capabilities() unlocks premium surfaces.
      authRequired: !!authProvider,
      ...(authProvider?.capabilities?.() ?? {}),
  });

  app.get('/capabilities', (c) => {
    // Reported for THIS caller, not for the deployment. Everything that depends on a host object with
    // no organization boundary is reported false to an organization-scoped identity, because that is
    // exactly who the endpoint behind it refuses. See `hostReachable`.
    const mine = capsFor(c, (what) => hostReachable(c, what), threadsReachable(c), !callerOrgScope(c));
    // The same deployment as seen by an identity with NO organization scope. `hostReachable` ends in
    // `!callerOrgScope(c)` and `threadsReachable` in `!callerOrgScope(c)`, so an operator is exactly the
    // case where both predicates are true — which is why this is a substitution rather than a second
    // request.
    // EVERY scope-dependent input is a parameter, including `unscoped`. Adding `!callerOrgScope(c)`
    // inline to `agentRegistry` instead made the difference blind to it: the substitution could not
    // reach that call, so a capability that genuinely depended on scope stayed out of `scopeRefused` —
    // the same defect this derivation exists to prevent, reintroduced by the fix for a different one.
    const asOperator = capsFor(c, () => true, true, true);
    return c.json({
      ...mine,
      /**
       * Capabilities that are `false` for THIS caller's organization scope but `true` for an unscoped
       * operator on the same deployment.
       *
       * DERIVED, not listed. The booleans alone cannot tell "this deployment has no cache" from "your
       * organization cannot reach this deployment's cache", so the UI rendered its not-configured state
       * — an org-bound admin was shown "Cache disabled" while the endpoint behind it answered
       * `403 org_scope_refused` naming the fix. Set-difference against the operator view means a new
       * gated capability is covered the day it is added, with nothing to remember.
       *
       * Empty for an operator, and empty for a deployment that simply has no queue/cache/vectors.
       */
      scopeRefused: (Object.keys(mine) as Array<keyof typeof mine>)
        .filter((k) => mine[k] === false && asOperator[k] === true),
    });
  });
  // S4 pagination: if ?limit= is given, returns a Page envelope {items,nextCursor,total} (newest first);
  // a call without the parameter stays a backward-compatible flat array (existing consumers don't break).
  // API-09: optional status/agent/q filters — SAME parameter names as @gnldev/server's GET /runs (see
  // packages/server/src/index.ts). Only honored together with `limit` (a bare filter with no `limit`
  // falls through to the unfiltered flat array below, same as today — matches the "no params → identical
  // to today" backward-compat contract; the studio-ui client always sends `limit`, so this never bites it).
  app.get('/runs', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const limitRaw = c.req.query('limit');
    if (limitRaw === undefined) return c.json(await reader.listRuns());
    const limit = Math.min(Math.max(Math.floor(Number(limitRaw)) || 0, 1), 500);
    /**
     * The cursor is the run listing's own (@gnldev/durable run-cursor.ts): the last run this list
     * handed out, newest first.
     *
     * It replaced an ascending anchor that was a trade between two failures. A newest-first offset
     * repeats rows when runs land between two requests (total=100/limit=20: page 1 = [80,100), five
     * runs land, page 2 = [65,85) — five rows again); an ascending anchor repeats them when a sweep
     * deletes old runs between two requests (10 runs/limit 3: page 1 = [010,009,008], sweep the 6
     * oldest, page 2 = [010,009,008] again). A position keyed on the run is moved by neither.
     *
     * A cursor the listing cannot read is a 400, not page one. Page one with a fresh `nextCursor` looks
     * like success, and the Studio's infinite query appends pages without de-duplicating
     * (`studio-ui/src/api.ts`), so the same runs entered the list again and again — measured before
     * the first guard: `?cursor=k_2026_r5` returned 200 with page 1. The row-number cursors of 0.10 and
     * earlier get the same answer, with a message that says so; a reload starts a fresh list.
     */
    const cursorRaw = c.req.query('cursor') || undefined;
    if (cursorRaw !== undefined && !isRunCursor(cursorRaw)) {
      return c.json({ error: `invalid cursor '${cursorRaw}': pass back the nextCursor from the previous page verbatim (row-number cursors from 0.10 and earlier are no longer read — reload the list)` }, 400);
    }
    const statusRaw = c.req.query('status');
    // Same list-not-a-chain form as @gnldev/server's GET /runs — the two must accept the SAME
    // vocabulary or the Studio's own filter tabs 400 against a server that already understands them.
    const RUN_STATUSES = ['completed', 'suspended', 'failed', 'running', 'canceled', 'pending'] as const;
    if (statusRaw != null && !(RUN_STATUSES as readonly string[]).includes(statusRaw)) {
      return c.json({ error: `invalid status '${statusRaw}' (expected one of ${RUN_STATUSES.join(', ')})` }, 400);
    }
    const status = statusRaw as (typeof RUN_STATUSES)[number] | undefined;
    const agent = c.req.query('agent') || undefined;
    const q = c.req.query('q') || undefined;
    // API-01/API-09: prefer the engine push-down (listRunsPaged, newest first) — one index seek per
    // page instead of materializing every run. `total` comes from countRunsByStatus (the SAME source
    // GET /metrics uses below). Falls back to the full scan when either capability is missing (a bare
    // custom JournalReader, or an adapter without a cheap status aggregate), when the
    // count could not be read, or (API-09) when an `agent`/`q` filter is active: countRunsByStatus has
    // no per-agent/per-substring count, so the FILTERED total is only known from the scan.
    if (agent === undefined && q === undefined && typeof reader.listRunsPaged === 'function' && typeof rw.countRunsByStatus === 'function') {
      // NOTE: unlike a normal optional-capability call, this can't be `rw.countRunsByStatus().catch(...)`
      // under an active org (see the reader bridge above + organization.ts: countRunsByStatus is
      // deliberately NOT bridged per-org), the call resolves SYNCHRONOUSLY to `undefined` (not a
      // rejected promise, via `scopedNow().countRunsByStatus?.()`), and `.catch` on `undefined` throws.
      let counted: Record<string, number> | undefined;
      try { counted = await rw.countRunsByStatus(); } catch { counted = undefined; }
      if (counted) {
        // API-09: total is the FILTERED count — countRunsByStatus's per-status breakdown already gives
        // it for free when `status` is set; unfiltered, sum every status.
        const total = status ? (counted[status] ?? 0) : Object.values(counted).reduce((a, b) => a + b, 0);
        const page = await reader.listRunsPaged({ order: 'desc', limit, ...(cursorRaw ? { cursor: cursorRaw } : {}), ...(status ? { status } : {}) });
        return c.json({ items: page.items, nextCursor: page.nextCursor, total });
      }
    }
    const all = await reader.listRuns();
    // API-09: status/agent/q filters applied server-side BEFORE paging — `total` below therefore
    // already reflects the FILTERED set, never the whole journal (the UI shows `total` in its search
    // placeholder, and it must describe the same set as `items`).
    const needle = q?.toLowerCase();
    const filtered = all.filter((r) =>
      (status === undefined || r.status === status) &&
      (agent === undefined || r.agent === agent) &&
      (needle === undefined || r.runId.toLowerCase().includes(needle)),
    );
    // The SAME cursor as the push-down branch above, and it must be: the branch taken depends on
    // capabilities and filters, so one pagination session can start in one and continue in the other
    // (countRunsByStatus is deliberately unbridged under an org). The cursor names its run, which both
    // can place. threadId comes from listRuns itself (journal.ts RunSummary.threadId) — no N+1 read.
    const page = pageRunsFromArray(filtered, { order: 'desc', limit, ...(cursorRaw ? { cursor: cursorRaw } : {}) });
    return c.json({ items: page.items, nextCursor: page.nextCursor, total: filtered.length });
  });
  app.get('/runs/:id', async (c) =>
    (await allowP(c.req.raw, 'runs:read')) ? c.json(await reader.readRun(decodeURIComponent(c.req.param('id')))) : deny(c.req.raw, 'read'),
  );

  // Materialized state at step N (reconstructState).
  app.get('/runs/:id/state', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const id = decodeURIComponent(c.req.param('id'));
    const entries = await reader.readRun(id);
    const q = Number(c.req.query('step'));
    const step = Number.isFinite(q) ? q : entries.length;
    return refusingPortless(c, async () => {
      const seed = await readRunInput(scopedStoreNow(), id).catch(unlessPortMissing(undefined));
      return c.json(reconstructState(entries, step, seed as any));
    });
  });

  // Memory-context provenance (frozen with the run's input on the store, `run_details.memory_layout`):
  // the frozen input says WHAT the model saw; this says WHERE each part came from — recall hits with
  // similarity, recent-window count, OM observations, WM injection, echo-trim. `null` for runs
  // without memory, pre-provenance runs, or a read-only journal — the UI renders that honestly as
  // "no provenance recorded", never as an error. `layout` is durable's own reading of the record against
  // the frozen input (readRunMemoryLayout): `present`, or `absent` with the reason — a record written
  // before layouts existed, of another version, or broken reads absent, and the route still answers.
  app.get('/runs/:id/memory-context', async (c) => {
    if (!(await allowP(c.req.raw, 'threads:read'))) return deny(c.req.raw, 'read');
    const id = decodeURIComponent(c.req.param('id'));
    return refusingPortless(c, async () => {
      const ctx = await readRunMemoryContext(scopedStoreNow(), id).catch(unlessPortMissing(undefined));
      const layout: MemoryLayoutReading = await readRunMemoryLayout(scopedStoreNow() as unknown as Journal, id)
        .catch(unlessPortMissing({ status: 'absent' as const, reason: 'malformed' as const }));
      return c.json({ context: ctx ?? null, layout });
    });
  });

  // Cost/token (getRunCost).
  app.get('/runs/:id/cost', async (c) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    return c.json(await getRunCost(scopedStoreNow(), decodeURIComponent(c.req.param('id'))));
  });

  // Runtime scorer results: the registry (AgentConfig.scorers) and the `${runId}:proc:eval:<name>`
  // records that scoreRun memoizes — the read surface for exactly-once scores.
  app.get('/runs/:id/scores', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ scores: {} });
    const id = decodeURIComponent(c.req.param('id'));
    const scores: Record<string, unknown> = {};
    for (const m of await recordsOf(scopedStoreNow(), 'GET /runs/:id/scores').readScoreMemos(id).catch(() => [])) scores[m.scorer] = m.v;
    return c.json({ scores });
  });

  // Compliance reports: findings the pii-redactor/prompt-injection/moderation processors produced in
  // this run (`readProcessorReports` — @gnldev/durable, reads the `${runId}:procreport:...` prefix).
  // Empty list if the host doesn't use a processor, or Studio is read-only (SAME as scores).
  app.get('/runs/:id/processors', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ reports: [] });
    const id = decodeURIComponent(c.req.param('id'));
    return refusingPortless(c, async () => {
      const reports = await readProcessorReports(scopedStoreNow() as any, id).catch(unlessPortMissing([]));
      return c.json({ reports });
    });
  });

  // The run's guard incidents (duplicate guard / loop detection /
  // maxToolCalls — warn/reflect/block/suspend) as queryable telemetry. Same as /processors: a read-only
  // Studio answers an empty list (never an error).
  app.get('/runs/:id/incidents', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ incidents: [] });
    const id = decodeURIComponent(c.req.param('id'));
    // The incidents are the store's rows of the run (`steps` of kind `incident`): read through the scope's store-made
    // view (the bridge `rw` carries no port), the organization's for an organization's request, as `scopedNow()`.
    const incidents = await readIncidents(storeViewOf(orgALS.getStore()) as unknown as Journal, id).catch(() => []);
    return c.json({ incidents });
  });

  // Dynamic agent network trace (runNetwork): CAS-frozen routing decisions + step results —
  // the UI draws the dynamic tree (router → agent → result) from this. Nested run detail at /runs/net:<id>:<i>.
  app.get('/runs/:id/network', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ routes: [], steps: [] });
    const id = decodeURIComponent(c.req.param('id'));
    // The trace is the store's network records: read through this request's store-made view (the bridge `rw` carries
    // no port, and its refusal read as an empty trace for the run's own organization).
    // A reader with no store port is refused with the reason, not read as an empty trace.
    return refusingPortless(c, async () => c.json(await getNetworkTrace(scopedStoreNow() as unknown as Journal, id).catch(unlessPortMissing({ routes: [], steps: [] }))));
  });

  // OTEL-like trace: durations from entries' ts + cost (for the waterfall).
  // Enrichment: tool spans are named via the toolCallId→toolName mapping and linked to the model step
  // that called them via `parent` (span index) → the UI draws a real nested tree.
  app.get('/runs/:id/trace', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const id = decodeURIComponent(c.req.param('id'));
    const entries = await reader.readRun(id);
    const cost = await getRunCost(scopedStoreNow(), id);
    const first = entries.find((e) => e.ts != null)?.ts ?? 0;
    const last = [...entries].reverse().find((e) => e.ts != null)?.ts ?? first;
    // toolCallId → toolName from model steps' content (the journal's tool record has no name).
    const toolNames = new Map<string, string>();
    for (const e of entries) {
      if (e.kind !== 'model') continue;
      for (const p of settleModelContent(e.value)) {
        if (p?.type === 'tool-call' && p.toolCallId) toolNames.set(p.toolCallId, p.toolName ?? 'tool');
      }
    }
    let lastModelIdx: number | null = null;
    let modelStep = 0;
    const spans = entries.map((e, i) => {
      const v: any = e.value;
      const start = e.ts ?? first;
      const end = entries[i + 1]?.ts ?? last;
      const base = { kind: e.kind, startMs: start - first, durationMs: Math.max(0, end - start) };
      if (e.kind === 'model') {
        lastModelIdx = i;
        return {
          ...base,
          name: 'llm.generate',
          step: modelStep++,
          parent: null as number | null,
          attrs: { model: v?.response?.modelId, finish: v?.finishReason, inTok: v?.usage?.inputTokens, outTok: v?.usage?.outputTokens },
        };
      }
      const toolCallId = e.key.slice(e.key.lastIndexOf(':tool:') + ':tool:'.length);
      return {
        ...base,
        name: toolNames.get(toolCallId) ?? 'tool.execute',
        parent: lastModelIdx,
        attrs: { status: v?.status, toolCallId },
      };
    });
    return c.json({ totalMs: last - first, cost, spans });
  });

  // Per-step diff: messages added between step N and N-1 + the pending delta (time-travel drill-down).
  app.get('/runs/:id/diff', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const id = decodeURIComponent(c.req.param('id'));
    const entries = await reader.readRun(id);
    const step = Math.max(1, Number(c.req.query('step') ?? entries.length));
    return refusingPortless(c, async () => {
      const seed = await readRunInput(scopedStoreNow(), id).catch(unlessPortMissing(undefined));
      const cur = reconstructState(entries, step, seed as any);
      const prev = reconstructState(entries, step - 1, seed as any);
      return c.json({ step, added: cur.messages.slice(prev.messages.length), pendingBefore: prev.pending, pendingAfter: cur.pending });
    });
  });

  // Aggregate metrics (dashboard): run counts + total cost/tokens.
  // ── Governance endpoints: approval queue / audit / organizations ───────────────────
  // Approval queue (inbox): the pending tool approvals of ALL suspended runs in a single list.
  // FAZ-8 — semantic-guard telemetry (the design report's v1 signal surface: score distribution
  // lives in incident details; this aggregates suspend/warn counts per tool + the recent tail so the
  // calibration debt is VISIBLE without a single silent number anywhere).
  app.get('/semantic-guard', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    // SCOPED reader, same as /runs/:id/incidents (denetçi K10): reading incidents through the ROOT
    // journal while listing runs through the scoped one breaks BOTH ways — an org caller gets the
    // empty-success lie (org keys are prefixed, root lookups miss them), and a key collision reads
    // across the tenant boundary.
    // The incidents are the store's rows: read through the scope's store-made view (the bridge `rw` carries no port).
    const kj = storeViewOf(orgALS.getStore()) as unknown as import('@gnldev/durable').Journal;
    const totals = { suspend: 0, warn: 0 };
    const byTool: Record<string, { suspend: number; warn: number }> = {};
    const recent: { runId: string; at?: number; action: string; toolName: string; message: string; source?: string }[] = [];
    // Which rung asked: identity equality, the rule ladder, or the judge (FAZ-7 origin breakdown).
    const byOrigin = { identity: 0, rule: 0, judge: 0 };
    // precision@suspend (tasarım raporunun zorunlu telemetri listesindeki son parça): her semantik
    // askının İNSAN sonucu, aynı toolCallId'nin tool kaydından türetilir — 'denied' = kapı gerçek
    // mükerreri yakaladı; koşmuş her kayıt = insan "yine de koş" dedi (tasarım bunu tombstone'la "farklı
    // iş" hükmü sayar → yanlış alarm payı; bilinçli tekrar da buraya düşer, oran üst sınırdır).
    // Semantik v2 (salt-skor dalı, kalibrasyon) ANCAK bu veriyle tartışılır — veri-kapısı budur.
    const precision = { approved: 0, denied: 0, pending: 0, notDecided: 0, rate: null as number | null };
    // FAZ-7 — the two surfaces the cost recipe in the docs actually needs.
    //
    // `scan`: what the deterministic half did WITHOUT asking. `grayCalls` is the honest price quote
    // for turning the judge on: it counts CALLS that produced a gray residue, and the judge spends at
    // most one call on each — one unit, whether or not a judge is configured. `droppedIdentity` is NOT that quote — with
    // `rules` enabled a separator drop moves into `droppedByRule`, so the same traffic reports a
    // smaller `droppedIdentity` after the upgrade, and the two must never be added together.
    //
    // `judge`: every arm the judge took, including the ones that asked nothing. Without this the
    // journal holds each de-escalation while Studio shows only the suspends — which is exactly how
    // "the judge is enabled" gets mistaken for "the judge is answering".
    const scan = { droppedIdentity: 0, droppedByRule: 0, droppedDiscriminator: 0, droppedStamp: 0, grayCalls: 0 };
    const judge = { same: 0, different: 0, unsure: 0, skipped: {} as Record<string, number>, staleReplaced: 0 };
    // Which identity DECLARATION each question rested on, joined to the human's answer below. This
    // is the only surface that turns "40% of the questions were wrong" into something a developer
    // can fix: three false alarms in the traffic run were one tool matching on `sku` alone while the
    // field that separated the jobs never entered the tool call. `precision` alone cannot say that.
    // 'approved' here is an UPPER BOUND on false alarms, exactly as in `precision` — a deliberate
    // repeat the human waved through lands in the same bucket, so this ranks suspects, not verdicts.
    const byDeclaration = new Map<string, { toolName: string; keys: string[]; suspend: number; approved: number; denied: number }>();
    const semSuspends: { runId: string; toolCallId: string; declKey?: string }[] = [];
    if (!writable) {
      return c.json({ totals, byTool, byOrigin, scan, judge, precision, byDeclaration: [], recent, unavailable: 'the reader is read-only (no put, so no listKeys guarantee) — incidents cannot be enumerated' });
    }
    // Cap: this aggregates on every 10s UI poll — unbounded N+1 over a retention-sized journal grows
    // linearly forever. The most RECENT slice carries the calibration signal; the cap is reported.
    // The window is asked of the store, newest first (see newestRuns), and read oldest-first as before.
    const newest = await newestRuns(500);
    const runs = newest.items.slice().reverse();
    const totalRuns = newest.listed ?? (await runCount()) ?? (await reader.listRuns()).length;
    for (const r of runs) {
      const incidents = await readIncidents(kj, r.runId).catch(() => []);
      for (const i of incidents) {
        // FAZ-7: the judge writes under its OWN source (the incident key is
        // runId:toolCallId:source:action, so a second 'semantic-guard' record for the same call would
        // overwrite the scan's). A filter that only knew the old name would make every judge
        // decision invisible here while the journal held it — the heyet marked including this family
        // a release precondition (H16-d).
        if (i.source !== 'semantic-guard' && i.source !== 'semantic-judge') continue;
        const bucket = i.action === 'suspend' ? 'suspend' : 'warn';
        totals[bucket]++;
        (byTool[i.toolName] ??= { suspend: 0, warn: 0 })[bucket]++;
        // Which rung asked the question: the deterministic fields, the rule ladder, or the judge.
        // A drift here (judge share climbing) is the first sign that identity declarations or the
        // ladder's dictionaries stopped matching the traffic.
        const origin = i.source === 'semantic-judge' ? 'judge' : ((i.detail as { origin?: string } | undefined)?.origin === 'rule' ? 'rule' : 'identity');
        const d = (i.detail ?? {}) as Record<string, unknown>;
        if (bucket === 'suspend') {
          byOrigin[origin]++;
          // Records written before this field existed carry no keys. They are SKIPPED rather than
          // grouped under an empty set: `[]` on screen reads as "this tool declares nothing", which
          // is a different — and much more alarming — claim than "we did not record it back then".
          const rawKeys = d.identityKeys;
          const keys = Array.isArray(rawKeys) && rawKeys.every((k) => typeof k === 'string') ? (rawKeys as string[]) : undefined;
          const declKey = keys ? `${i.toolName}\u0000${keys.join(',')}` : undefined;
          if (declKey && keys) {
            const row = byDeclaration.get(declKey) ?? { toolName: i.toolName, keys, suspend: 0, approved: 0, denied: 0 };
            row.suspend++;
            byDeclaration.set(declKey, row);
          }
          semSuspends.push({ runId: r.runId, toolCallId: i.toolCallId, declKey });
        }
        if (i.source === 'semantic-guard' && i.action === 'warn') {
          for (const k of Object.keys(scan) as Array<keyof typeof scan>) {
            const v = d[k];
            if (typeof v === 'number') scan[k] += v;
          }
        }
        if (i.source === 'semantic-judge') {
          if (i.action === 'suspend') judge.same++;
          else {
            const outcome = typeof d.outcome === 'string' ? d.outcome : '';
            if (outcome === 'different') judge.different++;
            else if (outcome === 'unsure') judge.unsure++;
            else if (outcome.startsWith('skipped:')) {
              const cause = outcome.slice('skipped:'.length);
              judge.skipped[cause] = (judge.skipped[cause] ?? 0) + 1;
            }
          }
          if (d.staleReplaced === true) judge.staleReplaced++;
        }
        recent.push({ runId: r.runId, at: i.at, action: i.action, toolName: i.toolName, message: i.message, source: i.source });
      }
    }
    // Sonuç okuması yalnız askı üreten run'larda (askılar nadir; N okuma askı sayısıyla sınırlı).
    // Incident anahtarı (runId,toolCallId,source,action) kimliğinde zaten teklese de çift-okumaya
    // karşı pair-dedup korunur.
    const seenPair = new Set<string>();
    for (const s of semSuspends) {
      const pk = `${s.runId}\u0000${s.toolCallId}`;
      if (seenPair.has(pk)) continue;
      seenPair.add(pk);
      const entries = await reader.readRun(s.runId).catch(() => [] as Awaited<ReturnType<typeof reader.readRun>>);
      const rec = entries.find((e) => e.kind === 'tool' && e.key.endsWith(`:tool:${s.toolCallId}`))?.value as { status?: string } | undefined;
      // Aynı okuma iki sayacı besliyor: genel oran (precision) ve o oranın HANGİ beyandan geldiği
      // (byDeclaration). İkinci bir readRun turu açmak aynı diski iki kez okumak olurdu.
      const row = s.declKey ? byDeclaration.get(s.declKey) : undefined;
      // Every state a call can be in is named here, so a new one does not compile until it is placed.
      const state = rec?.status as ToolCallState | undefined;
      switch (state) {
        // A person let it run, whatever became of it then (`refused` is the tool's own answer: it ran and did nothing).
        case 'succeeded': case 'failed': case 'running': case 'refused': precision.approved++; if (row) row.approved++; break;
        case 'denied': precision.denied++; if (row) row.denied++; break;
        case 'suspended': precision.pending++; break;
        // It ended with an answer no person gave (a loop nudge, the duplicate policy), or its record is gone: nobody
        // is asked any more, and it says nothing about the guard.
        case 'reflected': case 'skipped': case undefined: precision.notDecided++; break;
        default: { const unknown: never = state; void unknown; precision.notDecided++; }
      }
    }
    const decided = precision.approved + precision.denied;
    if (decided > 0) precision.rate = precision.denied / decided;
    recent.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    // En çok "yine de koş" alan beyan başa: düzeltilecek deklarasyon arayan geliştiricinin sırası bu.
    const decls = [...byDeclaration.values()].sort((a, b) => b.approved - a.approved || b.suspend - a.suspend);
    return c.json({ totals, byTool, byOrigin, scan, judge, precision, byDeclaration: decls, recent: recent.slice(0, 50), scannedRuns: runs.length, totalRuns });
  });

  /**
   * The newest `limit` runs of the caller's scope, NEWEST FIRST — asked of the store, as GET /runs asks it.
   *
   * `listRuns()` promises no order (contract/journal.ts), and a capped route that read it whole and kept one
   * end (`slice(0, N)`, then `slice(-N)`) both read every run on each poll and trusted an order nobody
   * promised: a reader listing newest first, or in any other order, got the wrong window. `listRunsPaged`
   * with `order: 'desc'` is the store's own newest-first page. A reader without it is paged the way GET /runs
   * pages it (`pageRunsFromArray`, ordered by each run's creation key); `listed` is then the whole count,
   * already read.
   */
  async function newestRuns(limit: number): Promise<{ items: RunSummary[]; listed?: number }> {
    if (typeof reader.listRunsPaged === 'function') return { items: (await reader.listRunsPaged({ order: 'desc', limit })).items };
    const all = await reader.listRuns();
    return { items: pageRunsFromArray(all, { order: 'desc', limit }).items, listed: all.length };
  }

  /**
   * How many runs the caller's scope holds, counted by the store — `countRuns` (bridged per organization), else
   * the sum of `countRunsByStatus` (root scope only, see the reader bridge) — or `undefined` when the reader
   * can only count by listing.
   */
  async function runCount(): Promise<number | undefined> {
    const n = typeof rw.countRuns === 'function' ? await Promise.resolve(rw.countRuns()).catch(() => undefined) : undefined;
    if (typeof n === 'number') return n;
    const by = typeof rw.countRunsByStatus === 'function' ? await Promise.resolve(rw.countRunsByStatus()).catch(() => undefined) : undefined;
    return by ? Object.values(by).reduce((a, b) => a + b, 0) : undefined;
  }

  /**
   * The suspended runs of the caller's scope, in creation order — what GET /approvals walks. Through
   * `listRunsPaged({ status: 'suspended' })` where the reader has it: Sqlite and Postgres answer that
   * from the `gnl_runs_status` partial index, so the inbox reads the suspended runs and not the store.
   * 1M runs, 167 suspended: `listRuns()` read all 1 000 020 (20 001 pages, 23.3 s) to keep 167.
   * Each row is still checked: a reader that ignores the filter stays exact, and only walks.
   */
  async function suspendedRuns(): Promise<RunSummary[]> {
    if (typeof reader.listRunsPaged !== 'function') return (await reader.listRuns()).filter((r) => r.status === 'suspended');
    const out: RunSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await reader.listRunsPaged({ status: 'suspended', limit: 200, ...(cursor ? { cursor } : {}) });
      for (const r of page.items) if (r.status === 'suspended') out.push(r);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  // A reader with no store port answers its refusal with the reason and a code (storePortRefusal), never a silent inbox.
  app.get('/approvals', async (c) => refusingPortless(c, async () => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const runs = await suspendedRuns();
    const items: { runId: string; toolCallId: string; toolName: string; args?: unknown; reason?: string; outcome?: { key: string }; suspendedAt?: number; owner?: string; ownerActor?: string; workKey?: string }[] = [];
    for (const r of runs) {
      if (r.status !== 'suspended') continue;
      const entries = await reader.readRun(r.runId);
      // FAZ-8 (suspended-expiry inbox): the run's LAST activity — the UI ages the row and flags the
      // abandoned ones (retention deliberately protects suspended runs; visibility is the counterweight).
      const suspendedAt = entries.reduce((mx, e) => Math.max(mx, (e as { ts?: number }).ts ?? 0), 0) || undefined;
      // KAPININ OKUMA TARAFI. The action half already refuses: a run stamped with an end user's
      // `actor` cannot be re-driven by the operator (durable's ownership lock → 409
      // run_actor_mismatch). The inbox, however, said nothing — so the operator DISCOVERED whose
      // work a row was by clicking Approve and reading the refusal, then did the same on the next
      // row. The refusal was right; being unreadable in advance was not.
      //
      // TWO FIELDS, NOT ONE, because the lock needs two names (`frozen.actor && opts.actor`): a run
      // with `resourceId` but NO `actor` stamp is owned yet still resumable — the lock never fires.
      // Collapsing both into a single "owned" flag would have the UI forbid work the engine accepts.
      // `owner` is for the label; `ownerActor` is what the refusal actually hangs on.
      //
      // ONE point-read per SUSPENDED run, next to the readRun this loop already does — suspends are
      // rare, so this is not the N+1 that `RunSummary.threadId` exists to avoid on /runs. The
      // fallback to the summary keeps a read-only journal honest: `listRuns` already surfaces
      // `resourceId` from the same `:input` entry, so the label survives even where `get` doesn't
      // exist — and `ownerActor` stays absent there, which is the fail-open side of the lock, not a
      // silent gap.
      //
      // Identity-only records (workflow/network/batch, written by claimIdentityInput) carry these
      // fields in exactly the same place as a frozen request does; nothing here needs to tell them apart.
      // A reader with no store port is refused loudly (PL75d): read as "no record", it silently dropped `ownerActor`.
      const frozen = (await readRunInput(scopedStoreNow(), r.runId).catch(unlessPortMissing(undefined))) as { resourceId?: string; actor?: string; workKey?: string } | undefined;
      const ownerResource = frozen?.resourceId ?? r.resourceId;
      // WHICH JOB the question is about, riding the same `:input` blob as WHOSE it is. An
      // engine-derived runId is a 32-hex digest, so the id on this row stopped being able to say
      // what the work was — the operator deciding an approval reads the workKey or nothing.
      // Summary first, frozen record as the fallback: `listRuns` already surfaces `workKey` from
      // this exact entry (RunSummary.workKey), so a read-only journal with no `get` keeps the label.
      const workKey = r.workKey ?? frozen?.workKey;
      const owner = {
        ...(ownerResource ? { owner: ownerResource } : {}),
        ...(frozen?.actor ? { ownerActor: frozen.actor } : {}),
        ...(workKey ? { workKey } : {}),
      };
      // the sentinel in a suspended tool record carries args/reason → shows context in the inbox
      const meta = new Map<string, { args?: unknown; reason?: string; toolName?: string; outcome?: { key: string } }>();
      // VEKİL ASKI KAYITLARININ KENDİ ID'LERİ — satır üretmezler (aşağıya bak).
      const proxied = new Set<string>();
      for (const e of entries) {
        const v: any = e.value;
        const sus = e.kind === 'tool' && v?.status === 'suspended' ? v?.output?.__gnl_suspend : undefined;
        if (!sus) continue;
        // SORUYU SORANIN KİMLİĞİ. Bir alt ajan insan kapısına çarptığında ebeveynin kaydı da askıya
        // girer ve sentinel ZORUNLU olarak ebeveynin (vekil) çağrı id'siyle anahtarlanır — askı
        // kaydı, replay ve consumeExistingRecord hep o id üzerinden çalışır. Ama motor o id'ye
        // verilen cevabı BİLİNÇLİ olarak yok sayar (durable-tool `isProxySuspend`): karar yalnız
        // çocuk id'lerinden türer. Gelen kutusu sentinel'i ham okuduğu sürece operatöre tam da o
        // yok sayılan kimliği gösteriyordu — görünen ama işlemeyen bir "Onayla" düğmesi.
        // Dönüşüm motorun kendi fonksiyonundan geçer; sıradan bir askıda `[sus]` döner, yani bu
        // satırların davranışı değişmez.
        const surfaced = surfacedInterrupts(sus) as Array<{ toolCallId?: string; toolName?: string; args?: unknown; reason?: string; needs?: Interrupt['needs']; outcome?: { key: string } }>;
        if (sus.toolCallId && !surfaced.some((i) => i.toolCallId === sus.toolCallId)) proxied.add(sus.toolCallId);
        for (const i of surfaced) {
          // An OUTCOME question ("did this call's effect happen?") is marked on its row: no approval answers it, `gnl pending` does.
          if (i.toolCallId) meta.set(i.toolCallId, { args: i.args, reason: i.reason, toolName: i.toolName, ...(isOutcomeQuestion(i) ? { outcome: i.outcome } : {}) });
        }
      }
      const st = reconstructState(entries, entries.length);
      for (const pnd of st.pending) {
        // Vekil, `pending`de (MODEL kayıtlarından türetilir) kendi id'siyle durur. Onu da listelemek
        // tek soruya iki satır çıkarır ve ikisinden biri cevaplanamaz — çocuğun satırı aşağıdaki
        // meta döngüsünden zaten geliyor.
        if (proxied.has(pnd.toolCallId)) continue;
        items.push({ runId: r.runId, toolCallId: pnd.toolCallId, toolName: pnd.toolName, ...(suspendedAt !== undefined ? { suspendedAt } : {}), ...owner, ...(meta.get(pnd.toolCallId) ?? {}) });
      }
      // BATCH İŞ-1 (hakem — yayın ön koşulu): pending, MODEL kayıtlarından türetilir; modelsiz
      // item-run'ların (batch mini-runner) askıları orada görünmez ve "listRuns suspended der ama
      // tıklanacak satır yok" = sessiz-VE-görünmez ihlali doğardı. Suspended sentinel'i olup
      // pending'de karşılığı olmayan her kayıt kendi satırını üretir.
      for (const [tc, m] of meta) {
        if (st.pending.some((p) => p.toolCallId === tc)) continue;
        // Sahiplik İKİ push noktasına da girer: bu satırlar `pending`den değil sentinel'den türüyor
        // (modelsiz batch item-run'ları), ve yalnız birine eklenirse gelen kutusunun yarısı sessizce
        // sahipsiz görünürdü — tam da kapatılan delik.
        items.push({ runId: r.runId, toolCallId: tc, toolName: (m as { toolName?: string }).toolName ?? 'tool', ...(suspendedAt !== undefined ? { suspendedAt } : {}), ...owner, args: m.args, reason: m.reason, ...(m.outcome ? { outcome: m.outcome } : {}) });
      }
    }
    // Approval webhook: the SAME pattern as the budget alert — a SINGLE POST per pending approval via a
    // first-write-wins __alert__ marker (webhook errors are swallowed, never breaks the inbox flow).
    // Lazy trigger: since the UI polls /approvals every 5s, a suspension is reported within ~5s.
    if (opts.alerts?.webhook && writable) {
      const alerts = recordsOf(storeSource, 'GET /approvals (alert)');
      for (const it of items) {
        try {
          {
            const payload = { type: 'approval-pending', ...it };
            // KALICI İZ YALIN, GİDEN PAYLOAD TAM. İkisi aynı nesneydi ve sonucu şuydu: ham tool
            // argümanları (sipariş, tutar, müşteri) KÖK ad alanına, `__alert__:approval:<runId>:<tcid>`
            // altına kalıcı olarak yazılıyordu. Oraya hiçbir silme ulaşmıyor — ne `purgeRun`
            // (`<runId>:` öneki), ne `purgeOrganization` (`org:<id>:`), ne `purgeResource`.
            //
            // Bu kaydın İŞİ zaten "bu askı için bir kez uyardık mı" — bir tekilleştirme işareti.
            // İşaretin argümanlara ihtiyacı yok; webhook'un var (operatörün kararı için). Yani
            // veriyi ikinci bir yerde kalıcılaştırmak hiçbir şey kazandırmıyordu.
            const marker = { type: payload.type, runId: it.runId, toolCallId: it.toolCallId, toolName: it.toolName, at: Date.now() };
            // First write wins, in one store operation: only the request that inserted the marker posts.
            const id = `approval:${it.runId}:${it.toolCallId}`;
            if ((await alerts.appendRecord(ALERT_NS, id, { id, payload: marker, at: Date.now() })) === 'inserted') await postAlert(payload);
          }
        } catch { /* alert is best-effort — swallow */ }
      }
    }
    return c.json({ items, serverNow: Date.now() });
  }));

  // Audit trail: the store's `audit_log` lines (B11) — NEWEST FIRST; exact-match action + substring q filters.
  // Org filter: a bound identity (Principal.orgId, or the ALS-resolved organization) sees ONLY its own organization's
  // lines (?org= is ignored — it can't read anyone else's); an unbound (operator) identity can name one with ?org=,
  // and without it reads every organization's lines and the root's, merged. Read through the ROOT journal's port
  // (`rawReader`): the organization is named here, never taken from the org middleware's scoped view.
  app.get('/audit', async (c) => {
    if (!(await allowP(c.req.raw, 'audit:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ items: [] });
    const limit = Math.max(1, Math.min(1000, Number(c.req.query('limit') ?? 200)));
    const action = c.req.query('action');
    const q = c.req.query('q');
    // The ALS-resolved org counts too, not just the identity-bound one. `opts.org.resolve` / `x-gnl-org`
    // put the caller's organization in the ALS without touching the principal, and reading only
    // `principalOf(...).orgId` here meant that supported setup got EVERY organization's records back.
    const bound = principalOf(c.req.raw)?.orgId ?? orgALS.getStore();
    const org = bound ?? (c.req.query('org') || undefined);
    // The store reads the newest `max(limit × 20, 500)` lines of the reader's scope and says so when that window cut
    // the history short (`scanned`/`truncated`), as before. An organization's view starts at its current tenancy:
    // the lines from before its last purge are not shown (an org id going to a different customer later is
    // ordinary); the operator's unscoped view still shows everything, including the purge itself.
    const page = await readAuditPage(rawReader, {
      limit, ...(org !== undefined ? { orgId: org } : {}), ...(action ? { action } : {}), ...(q ? { q } : {}),
    });
    return c.json(page);
  });

  // Organizations: listed from `org:<id>:` prefixes + usage/cost + budget status (opts.budgets).
  // A SINGLE notification to opts.alerts.webhook on budget overrun (first-write-wins __alert__ marker).
  const listOrganizations = async (c: Context) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ organizations: [] });
    // The scan always happens on the ROOT journal (org: prefixes aren't visible in the org-scoped view);
    // an identity-bound org sees ONLY itself — the global list is open only to unbound (operator) identities.
    // The ALS-resolved org counts too, not just the identity-bound one. `opts.org.resolve` / `x-gnl-org`
    // put the caller's organization in the ALS without touching the principal, and reading only
    // `principalOf(...).orgId` here meant that supported setup got EVERY organization's records back.
    // Line ~796 already resolves it this way, with a comment saying the alternative "would make GET
    // /managed-agents return the root store for EVERY org (a leak)" — the same leak, two endpoints over.
    const bound = principalOf(c.req.raw)?.orgId ?? orgALS.getStore();
    // The organizations the STORE holds: registered ones (a newly created org with no runs yet included) and those a
    // run was admitted under; a purged one is not there — an organization's runs are its rows on the store, never
    // `org:<id>:` keys of the journal. The registration and its label are the store's `organizations` row.
    const onStore = await listOrganizationsOnStore(storeSource).catch(() => [] as Array<{ id: string; label?: string }>);
    const storeLabels = new Map(onStore.map((o) => [o.id, o.label]));
    const ids = [...new Set(onStore.map((o) => o.id))].filter((id) => !bound || id === bound).sort();
    const orgs: { id: string; label?: string; runs: number; tokens: number; costUsd: number; source?: 'materialized' | 'scan'; budget?: { usdLimit?: number; tokenLimit?: number; exceeded: boolean; inherited: boolean } }[] = [];
    for (const id of ids) {
      const view = storeViewOf(id) as unknown as Partial<Journal> & JournalReader;
      const runsList = typeof view.listRuns === 'function' ? await view.listRuns() : [];
      let tokens = 0;
      let costUsd = 0;
      // API-02: fast path — the SAME materialized-counter shortcut GET /metrics already uses
      // (readMetricsSummary → O(1) getCounters point-read), instead of a SEQUENTIAL
      // getRunCost/readRun scan over EVERY run in the organization. withOrg bridges getCounters
      // 1:1 (key-prefixed, see organization.ts) → this stays per-org isolated, same as /metrics'
      // own use of it. `source` mirrors /metrics' honesty field so the UI/tests can tell which
      // path served the response.
      let source: 'materialized' | 'scan' = 'scan';
      if (typeof view.getCounters === 'function') {
        // `days: 0` — this loop reads `all` and nothing else. The default summary also builds 14
        // daily buckets at 17 point reads each, and every one of them was discarded here: 255 reads
        // per organization to use 17, on every load of the list. Fifty organizations meant 12,750
        // reads against the caller's own database to answer one page.
        const summary = await readMetricsSummary(view as unknown as Journal, { days: 0 });
        if (summary.all) {
          tokens = summary.all.tokens ?? 0;
          costUsd = summary.all.costUsd ?? 0;
          source = 'materialized';
        }
      }
      // No materialized data yet (older data, or a read-only reader) — fall back to the
      // legacy per-run scan so behavior is IDENTICAL to before this fix. NOTE: `view.countRunsByStatus`
      // is intentionally NOT used here — withOrg deliberately does not bridge it (an org-scoped
      // aggregate would otherwise leak every organization's counts, see organization.ts) — run COUNT
      // keeps coming from `runsList` above (already a cheap listRuns() summary pass, not a per-run
      // readRun) in both the fast and the scan path, so it's unaffected either way.
      if (source === 'scan') {
        for (const r of runsList) {
          const rc = await getRunCost(storeViewOf(id), r.runId);
          tokens += rc.totalTokens;
          costUsd += rc.costUsd;
        }
      }
      // Label: the store's `organizations` row (collected via POST /organizations) — GET used to never read it, so
      // the label was collected but never shown in the UI (see bug report #1). An implicit/discovered org (not yet
      // registered) has no label.
      const label = storeLabels.get(id);
      // Effective limit: the store's budget settings (managed from Studio, enforced by @gnldev/server)
      // > the host config fallback (opts.budgets). readBudget resolves the same way as @gnldev/server's enforcement.
      // inherited: true if the ORG'S OWN budget settings are missing/unlimited (inherited from the
      // default) — distinguished so the UI doesn't pre-fill these inherited values on edit and accidentally
      // create a per-org override (see bug report #3). Read through the host's own journal (the root scope):
      // the bridge object `rw` carries no store port.
      const ownBudgetDoc = await readOwnBudget(rawReaderIn as Partial<Journal>, id).catch(() => undefined);
      const hasOwnBudget = !!ownBudgetDoc && (ownBudgetDoc.usdLimit != null || ownBudgetDoc.tokenLimit != null);
      const lim = (await readBudget(rawReaderIn as Partial<Journal>, id)) ?? opts.budgets?.perOrg?.[id] ?? opts.budgets?.default;
      let budget: { usdLimit?: number; tokenLimit?: number; exceeded: boolean; inherited: boolean } | undefined;
      if (lim && (lim.usdLimit != null || lim.tokenLimit != null)) {
        const exceeded = (lim.usdLimit != null && costUsd > lim.usdLimit) || (lim.tokenLimit != null && tokens > lim.tokenLimit);
        budget = { ...lim, exceeded, inherited: !hasOwnBudget };
        if (exceeded && opts.alerts?.webhook) {
          try {
            const payload = { type: 'budget-exceeded', org: id, costUsd, tokens, limits: lim };
            const key = `budget:${id}`;
            // First write wins, in one store operation: only the request that inserted the marker posts.
            if ((await recordsOf(storeSource, 'GET /organizations (alert)').appendRecord(ALERT_NS, key, { id: key, payload, at: Date.now() })) === 'inserted') await postAlert(payload);
          } catch { /* alert is best-effort — swallow */ }
        }
      }
      orgs.push({ id, ...(label ? { label } : {}), runs: runsList.length, tokens, costUsd, source, ...(budget ? { budget } : {}) });
    }
    // The default budget is also included in the response so the panel can edit it (journal > opts fallback).
    const defaultBudget = (await readBudget(rawReaderIn as Partial<Journal>, undefined)) ?? opts.budgets?.default ?? null;
    return c.json({ organizations: orgs, defaultBudget });
  };
  app.get('/organizations', listOrganizations);

  // CREATE org (register): makes an org with no runs yet visible in the list → budget/users can be assigned.
  // Only an unbound (operator) identity can create; an org-bound identity cannot create another org.
  const createOrganization = async (c: Context) => {
    if (!(await allowP(c.req.raw, 'org:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'org management requires a writable journal' }, 501);
    if (!multiOrganizationEnabled) return c.json({ error: 'multi-org is not enabled (single org)' }, 501);
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot create a new org'); if (denied) return denied; }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { id?: string; label?: string };
    const id = String(body.id ?? '').trim();
    if (!id) return c.json({ error: 'id is required' }, 400);
    if (id.includes(':')) return c.json({ error: "invalid org: cannot contain ':'" }, 400);
    if (id === 'default') return c.json({ error: "'default' is reserved (default budget fallback)" }, 400);
    const rootJ = rawReader as unknown as Journal;
    // The registration is the store's `organizations` row, and only that: an id already registered answers 409; an id
    // whose deletion is still running is refused (its fence holds); one whose deletion finished is registered again
    // and starts empty.
    const r = await registerOrganizationOnStore(rootJ, id, body.label ? String(body.label) : undefined);
    if (r.kind === 'already-registered') return c.json({ error: `org '${id}' is already registered` }, 409);
    if (r.kind === 'purging') return c.json({ error: `org '${id}' is still being deleted; try again when the deletion has finished` }, 409);
    const rec = r.organization;
    await audit(c, 'org.create', id, { label: rec.label });
    return c.json({ ok: true, organization: rec });
  };
  app.post('/organizations', createOrganization);

  // DELETE org (GDPR/cleanup): PERMANENTLY delete everything the organization owns, in every store (irreversible).
  const deleteOrganization = async (c: Context) => {
    if (!(await allowP(c.req.raw, 'org:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'org management requires a writable journal' }, 501);
    if (!multiOrganizationEnabled) return c.json({ error: 'multi-org is not enabled (single org)' }, 501);
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot delete an org'); if (denied) return denied; }
    // Note: the standalone `const` handler uses the generic Hono `Context` type (no route-specific path
    // literal) → ':id' therefore needs `!`.
    const id = decodeURIComponent(c.req.param('id')!);
    if (id.includes(':')) return c.json({ error: "invalid org: cannot contain ':'" }, 400);
    /**
     * The organization's data is in EVERY store — its runs in the journal, its threads, messages and
     * working memory in the memory store, its documents in the vector store, its jobs in the work log —
     * so the deletion takes the storage (`purgeOrganization`, durable's one plan of what an organization
     * owns), the one `userErasure` names. It used to sweep the journal alone: a new organization given
     * the same id then read the old one's threads, messages, working memory and documents (c-erasure
     * CE-1). Without `userErasure` Studio cannot reach the other stores, and it does not pretend: 409.
     */
    if (!opts.userErasure) {
      return c.json({
        error: "deleting an organization erases its data in every store, and this Studio has no `userErasure` configured " +
          '(the root storage your agents run on, and the background erasers). Configure it, or delete the organization ' +
          "with @gnldev/durable's `purgeOrganization(storage, id, { erasers })`.",
      }, 409);
    }
    const { storage, erasers, memory } = opts.userErasure;
    // Its registration and budget records go last, inside the plan: a failed deletion leaves an
    // organization the operator can still see and delete again.
    // An id the store holds no organization for: nothing to delete, told as such (404), not a server error.
    let report: Awaited<ReturnType<typeof purgeOrganization>>;
    try {
      report = await purgeOrganization(storage, id, { ...(erasers ? { erasers } : {}), ...(memory ? { memory } : {}) });
    } catch (e) {
      if (e instanceof OrganizationNotFoundError) return c.json({ error: `organization '${id}' not found`, code: STUDIO_ERROR_CODES.organizationNotFound }, 404);
      throw e;
    }
    const deleted = report.deleted;
    // Prevent orphaned EE users: if members bound to the org aren't also deleted when the org is
    // deleted, their tokens still validate (a ghost of the deleted org remains). Remove members too if opts.users is given.
    let removedUsers = 0;
    if (opts.users) {
      const members = (await opts.users.list()).filter((u) => u.orgId === id);
      for (const u of members) { await opts.users.remove(u.id); removedUsers++; }
    }
    await audit(c, 'org.delete', id, { deleted, ...(removedUsers ? { removedUsers } : {}) });
    return c.json({ ok: true, id, deleted, ...(removedUsers ? { removedUsers } : {}) });
  };
  app.delete('/organizations/:id', deleteOrganization);

  // ── Identity: the logged-in principal (UI "who am I logged in as" + org context) ───
  // allow() attaches the principal to the context → principalOf reads it afterward. If auth is off,
  // allow is always true + principal null → anonymous (everything open); if auth is on with no token, 401.
  app.get('/me', async (c) => {
    if (!(await allow(c.req.raw, 'read'))) return deny(c.req.raw, 'read');
    const p = principalOf(c.req.raw);
    // NEW fields for the (separate) UI iteration:
    //  • platformAdmin — the EXPLICIT cross-org grant (scope: 'platform').
    //  • scope — resolved scope tag: 'platform' | 'org:<id>' | 'none'. In strict mode 'none' means the
    //    caller is fail-closed (org-less, no grant); in free mode 'none' is the legacy operator.
    //  • strictMultiOrg — whether the paid strict model is active (so the UI can interpret 'none').
    // `operator` is kept UNCHANGED (legacy: org-less) for backward-compat.
    const s = principalScope(p);
    const scope = s.kind === 'org' ? `org:${s.orgId}` : s.kind; // 'platform' | 'org:<id>' | 'none'
    return c.json({
      id: p?.id ?? null,
      roles: p?.roles ?? [],
      orgId: p?.orgId ?? null,
      operator: !!p && !p.orgId,
      platformAdmin: isPlatformAdmin(p),
      scope,
      strictMultiOrg,
    });
  });

  // ── Permission catalog (read-only; the code-defined, GNL-team-owned list) ───────────────
  // Exposes the fine-grained permission catalog + the role→preset map so the UI can render assignment
  // checkboxes and seed them from a role. Fine-grained permissions are a PAID (RBAC) capability → when
  // RBAC is OFF (free tier, coarse read/write only) the catalog is reported disabled/empty so the UI
  // doesn't offer a model the backend can't enforce. This endpoint is READ-ONLY: there is no create/edit/
  // delete of permission TYPES — the GNL team extends the catalog in code together with its enforcement.
  app.get('/permissions/catalog', async (c) => {
    if (!(await allow(c.req.raw, 'read'))) return deny(c.req.raw, 'read');
    if (!rbacEnabled) return c.json({ enabled: false, permissions: [], rolePresets: {} });
    return c.json({ enabled: true, permissions: PERMISSION_CATALOG, rolePresets: ROLE_PERMISSION_PRESETS });
  });

  /**
   * Provider prefixes `resolveModel` understands — the four built-ins plus whatever the host taught it
   * with `registerModelProvider`.
   *
   * The Playground's model box suggests ids for the built-ins from a hardcoded list, so a deployment
   * wired to an OpenAI-compatible endpoint (NVIDIA, Together, a gateway, a local server) registered its
   * prefix and then saw no sign of it anywhere in the UI — the very symptom
   * `registerModelProvider` was added to fix, still present one layer up. The registry knew; nothing
   * asked it. `knownModelProviders()` had no non-test caller at all.
   *
   * Behind the read gate rather than on `/capabilities`: that endpoint is deliberately public so the
   * login screen can render, and which providers a deployment routes to is configuration, not
   * something to hand out before anyone has identified themselves.
   */
  app.get('/model-providers', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    // Model ids come from the journal and from host config, never from a list compiled into the UI.
    // Providers add and rename models constantly, and a suggestion list baked into the bundle is one
    // that needs a gnl RELEASE to mention a model that shipped this morning — the same trap
    // DEFAULT_PRICING was in, and the same way out.
    //
    // The `__pricing__` overrides are included because they are already the list of models this
    // deployment cares about: anyone running a model they were not born knowing has to price it for
    // maxCostUsd to mean anything, so the ids are there for free and stay current without a second
    // place to edit.
    const doc = await readPricing(storeJournalNow()).catch(() => undefined);
    const priced = doc?.models ? Object.keys(doc.models) : [];
    const models = [...new Set([...(opts.modelSuggestions ?? []), ...priced])];
    return c.json({ providers: knownModelProviders(), models });
  });

  // ── User management (paid; if opts.users is given) ────────────────────────
  // ORG MODEL: org = organization, user = a MEMBER belonging to exactly 1 org, operator = a user with no
  // org (platform-level). The token is returned ONCE on creation (the server never stores it in plaintext).
  //  • Operator (org-less admin): creates/deletes members in any org + can create org-less (operator) users.
  //  • Org-admin (bound admin): manages ONLY its OWN org's members (orgId is forced to its own org).
  //  • Member assignment is validated against an EXISTING org (a member cannot be added to a ghost org).
  //  An existing org: registered on the store (its `organizations` row, `registered_at`), or one with data — a run of
  //  it on the store (a deployment that admits runs into organizations nobody registered). Read through the host's own
  //  journal (the port), never `org:<id>:` journal keys; a store that cannot be asked refuses loudly.
  async function orgExists(id: string): Promise<boolean> {
    try { orgPrefix(id); } catch { return false; } // no organization can have this id
    if (await isOrganizationRegistered(storeSource, id)) return true;
    const view = withOrg(storeSource as Journal, id) as unknown as Partial<JournalReader>;
    if (typeof view.listRunsPaged !== 'function') return false;
    return (await view.listRunsPaged({ limit: 1 })).items.length > 0;
  }

  app.get('/users', async (c) => {
    if (!(await allowP(c.req.raw, 'users:read'))) return deny(c.req.raw, 'read');
    if (!opts.users) return c.json({ users: [] });
    const own = principalOf(c.req.raw)?.orgId;
    const all = await opts.users.list();
    // Org-admin sees ONLY its own org's members; operator sees all.
    return c.json({ users: own ? all.filter((u) => u.orgId === own) : all });
  });

  app.post('/users', async (c) => {
    if (!(await allowP(c.req.raw, 'users:write'))) return deny(c.req.raw, 'write');
    if (!opts.users) return c.json({ error: 'user management is not enabled (the host must provide a userStore)' }, 501);
    const own = principalOf(c.req.raw)?.orgId;
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { email?: string; name?: string; roles?: string[]; permissions?: string[]; orgId?: string; kind?: unknown; ttlMs?: number; expiresAt?: number };
    if (body.kind !== undefined && !isPrincipalKind(body.kind)) {
      return c.json({ error: 'kind must be one of operator, application, subject' }, 400);
    }
    if (body.roles && (!Array.isArray(body.roles) || body.roles.some((r) => typeof r !== 'string'))) {
      return c.json({ error: 'roles must be a string array' }, 400);
    }
    if (body.permissions && (!Array.isArray(body.permissions) || body.permissions.some((p) => typeof p !== 'string'))) {
      return c.json({ error: 'permissions must be a string array' }, 400);
    }
    if (body.ttlMs != null && (typeof body.ttlMs !== 'number' || body.ttlMs <= 0)) {
      return c.json({ error: 'ttlMs must be a positive number' }, 400);
    }
    if (body.expiresAt != null && typeof body.expiresAt !== 'number') {
      return c.json({ error: 'expiresAt must be an epoch ms number' }, 400);
    }
    // PRIVILEGE CEILING: `users:write` lets an admin manage users, but it must NOT let a non-platform-admin
    // MINT the reserved `platform-admin` role (or the `'*'` super-grant) — that would create a cross-org
    // super-admin out of an org-bound admin. Same-org checks below guard the target's org, not its privileges.
    {
      const ceiling = assertAssignablePrivileges(principalOf(c.req.raw), { roles: body.roles, permissions: body.permissions, kind: body.kind });
      if (!ceiling.ok) return c.json({ error: ceiling.reason }, 403);
    }
    let targetOrg = body.orgId?.trim() || undefined;
    if (own) {
      // Org-admin: the target is always ITS OWN org (a different/operator request is rejected).
      if (targetOrg && targetOrg !== own) {
        markRefusal(c.req.raw, 'organization', { detail: 'org_scope_refused' });
        return c.json({ error: `you can only create users in your own org ('${own}')` }, 403);
      }
      targetOrg = own;
    } else if (targetOrg) {
      // Operator: a member must be assigned to an EXISTING org (org-less = legitimately creating another operator).
      if (targetOrg.includes(':')) return c.json({ error: "invalid org: cannot contain ':'" }, 400);
      if (!(await orgExists(targetOrg))) {
        return c.json({ error: `org '${targetOrg}' doesn't exist — create the org first` }, 400);
      }
    }
    try {
      const created = await opts.users.create({
        email: body.email, name: body.name, roles: body.roles,
        ...(body.permissions?.length ? { permissions: body.permissions } : {}),
        orgId: targetOrg,
        ...(body.kind ? { kind: body.kind } : {}),
        ...(body.ttlMs != null ? { ttlMs: body.ttlMs } : {}),
        ...(body.expiresAt != null ? { expiresAt: body.expiresAt } : {}),
      });
      await audit(c, 'user.create', created.user.id, { roles: created.user.roles, ...(created.user.permissions ? { permissions: created.user.permissions } : {}), orgId: created.user.orgId, kind: created.user.kind ?? 'subject' });
      // The token is only in this response. If it is withheld, the user goes too (see `undoIfUnrecorded`).
      undoIfUnrecorded.set(c.req.raw, async () => {
        await opts.users!.remove(created.user.id);
        await audit(c, 'user.delete', created.user.id, { rolledBack: 'the decision for the create could not be recorded; its token was never delivered' });
      });
      return c.json({ ok: true, ...created }); // { user, token } — token only here
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 400);
    }
  });

  app.delete('/users/:id', async (c) => {
    if (!(await allowP(c.req.raw, 'users:write'))) return deny(c.req.raw, 'write');
    if (!opts.users) return c.json({ error: 'user management is not enabled' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    const own = principalOf(c.req.raw)?.orgId;
    // Org-admin can only delete a member of ITS OWN org.
    /**
     * `!target` is a REFUSAL, not a pass. The guard used to read `if (target && target.orgId !== own)`,
     * so a target the caller could not see skipped it entirely and the write went ahead. Measured
     * against a store whose `list()` returns nothing:
     *
     *   DELETE /users/u1 as acme-adm  ->  200 {"ok":true}   host calls: ["remove:u1"]
     *
     * — acme's admin deleting globex's user. `StudioUserStore.list()` takes no argument and nothing in
     * its contract says it must return every user of every organization, yet three guards depended on
     * exactly that. Both first-party stores do, so the shipped path was safe; a third-party store, or
     * scoping `list()` later as a security improvement, would have disabled all three at once.
     *
     * An organization-bound caller acting on a user it cannot see is refused. `POST /users` never had
     * this shape — it compares `body.orgId` to the caller directly, with no lookup. An unbound caller
     * gets 404: the erasure below needs the target's organization.
     */
    const target = (await opts.users.list()).find((u) => u.id === id);
    if (own && (!target || target.orgId !== own)) {
      markRefusal(c.req.raw, 'organization', { detail: 'org_scope_refused' });
      return c.json({ error: `you can only delete members of your own org ('${own}')` }, 403);
    }
    if (!target) return c.json({ error: `user '${id}' not found` }, 404);
    // Whom the lines below are about, from the directory's record read now (the entry goes before the last line).
    const person = { subjectId: id, ...(target.orgId ? { orgId: target.orgId } : {}) };
    /**
     * Deleting a user deletes the PERSON, not just the directory entry.
     *
     * It used to remove only the entry. Measured: 15 journal keys of ayse@x before the delete and 15
     * after, her runs still recording `resourceId: "ayse@x"` as their owner. The stores then gave the
     * next ayse@x the same id, and that person read her run, listed it and continued her thread — the
     * model saw her old secret. Two fixes: ids are random now (a new person never inherits one), and
     * the data goes with the entry, so an operator's delete is what it says.
     *
     * Without `userErasure` Studio cannot erase, and it will not pretend: 409, unless the caller says
     * `?keepData=true` (a legal hold, or an erasure done elsewhere). Kind does not exempt anyone: a user
     * whose kind was changed after it wrote data still owns that data, and erasing someone who owns
     * nothing is a cheap no-op that reports zeros.
     *
     * Order: access is cut first (revoke), so nothing new is written under the id while it is erased;
     * the entry goes last, so a failed erasure leaves a user the operator can see and retry.
     */
    const keepData = c.req.query('keepData') === 'true';
    if (!keepData && !opts.userErasure) {
      return c.json({
        error: "deleting a user erases their data, and this Studio has no `userErasure` configured. Configure it, " +
          'revoke the user instead (POST /users/:id/revoke), or delete with ?keepData=true to keep the data on purpose.',
      }, 409);
    }
    let erased: Awaited<ReturnType<typeof eraseSubject>> | undefined;
    let stillWriting: string[] = [];
    if (!keepData && opts.userErasure) {
      const { storage, erasers, memory, settleMs = 10_000 } = opts.userErasure;
      const scope = target.orgId ? { orgId: target.orgId } : {};
      const eraseOnce = () => eraseSubject(storage, id, { ...scope, ...(erasers ? { erasers } : {}), ...(memory ? { memory } : {}) });
      await opts.users.revoke?.(id);
      /**
       * A TURN ALREADY RUNNING IS NOT STOPPED BY THE REVOKE. Measured: a delete that landed while a turn
       * was inside the model answered `complete: true`, and the turn then wrote its answer and the
       * thread's messages under ids the erasure had just cleared — ownerless, but there. So: wait for
       * the person's runs to stop writing (a run's own last write turns its outcome terminal), bounded
       * by `settleMs`. Runs still writing at the deadline are cancelled — they stop at their next model
       * step, on any worker — and nothing is erased: an erasure now would be the false report again,
       * and erasing later needs the owner records this one would take. The user stays listed, revoked.
       */
      try {
        const deadline = Date.now() + settleMs;
        let running = (await subjectRuns(storage, id, scope)).filter((r) => r.inFlight);
        while (running.length && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, Math.min(50, Math.max(1, deadline - Date.now()))));
          running = (await subjectRuns(storage, id, scope)).filter((r) => r.inFlight);
        }
        if (running.length) {
          const runsJournal = target.orgId ? withOrg(toJournal(storage.runs), target.orgId) : toJournal(storage.runs);
          for (const r of running) await cancelAgentRun(runsJournal, r.runId, { reason: 'user deleted' });
          const runs = running.map((r) => r.runId);
          await audit(c, 'user.delete', id, { refused: 'runs in flight', runs }, undefined, person);
          return c.json({
            error: `${runs.length} run(s) of this user were still running after ${settleMs} ms. The user is revoked and the ` +
              'runs are cancelled (they stop at their next model step); nothing was erased. Delete again once they have ' +
              'stopped. A run whose worker died stays listed here until you purge it (DELETE /runs/:id).',
            code: STUDIO_ERROR_CODES.userRunsInFlight,
            runs,
          }, 409);
        }
        erased = await eraseOnce();
        // LOOK AGAIN. A request that authenticated before the revoke can start a run after the listing
        // above. Its runs are erased now; one still writing makes this delete incomplete, and says so.
        const late = await subjectRuns(storage, id, scope);
        if (late.length) {
          const again = await eraseOnce();
          erased = {
            journalRows: erased.journalRows + again.journalRows,
            workRecords: erased.workRecords + again.workRecords,
            memoryThreads: erased.memoryThreads + again.memoryThreads,
            workingMemory: erased.workingMemory + again.workingMemory,
            unreachedThreads: [...new Set([...erased.unreachedThreads, ...again.unreachedThreads])].sort(),
            byEraser: Object.fromEntries([...new Set([...Object.keys(erased.byEraser), ...Object.keys(again.byEraser)])]
              .map((k) => [k, (erased!.byEraser[k] ?? 0) + (again.byEraser[k] ?? 0)])),
            ...(again.erasureId !== undefined ? { erasureId: again.erasureId } : erased.erasureId !== undefined ? { erasureId: erased.erasureId } : {}),
          };
          stillWriting = late.filter((r) => r.inFlight).map((r) => r.runId);
        }
      } catch (e) {
        await audit(c, 'user.delete', id, { failed: String((e as Error)?.message ?? e) }, undefined, person);
        return c.json({ error: `erasing the user's data failed; the user was revoked, not deleted: ${errorTextOf(e)}` }, 500);
      }
    }
    await opts.users.remove(id);
    // `complete: false` when the erasure found threads of this person it could not reach — a memory in
    // another storage (`userErasure.memory`) — or a run of theirs that started during the delete and was
    // still writing after it (`runsInFlight`). The counts alone would read as success.
    const complete = erased ? erased.unreachedThreads.length === 0 && stillWriting.length === 0 : undefined;
    const report = erased ? { erased, complete, ...(stillWriting.length ? { runsInFlight: stillWriting } : {}) } : { keptData: true };
    if (erased?.erasureId !== undefined) {
      // The line after an erasure names its RECEIPT and holds counts only (§7d, P7-4): never the person's id, nor her
      // thread or run ids, which would outlive the erasure in clear. "Was she erased?" is `gnl erasures find <id>`.
      const { unreachedThreads, byEraser, erasureId, ...counts } = erased;
      await audit(c, 'user.delete', erasureId, {
        ...counts, byEraser, unreachedThreads: unreachedThreads.length, complete, ...(stillWriting.length ? { runsInFlight: stillWriting.length } : {}),
      }, 'erasure', target.orgId ? { orgId: target.orgId } : {});
    } else {
      await audit(c, 'user.delete', id, report, undefined, person);
    }
    return c.json({ ok: true, id, ...report });
  });

  // Invalidate the user's token WITHOUT deleting the user (audit/history remains). Only enabled if
  // opts.users.revoke is provided (501 if the host doesn't support it). SAME permission rule as DELETE /users/:id.
  app.post('/users/:id/revoke', async (c) => {
    if (!(await allowP(c.req.raw, 'users:write'))) return deny(c.req.raw, 'write');
    if (!opts.users) return c.json({ error: 'user management is not enabled' }, 501);
    if (!opts.users.revoke) return c.json({ error: 'revoke is not enabled for this host' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    const own = principalOf(c.req.raw)?.orgId;
    if (own) {
      // Org-admin can only revoke a member of ITS OWN org. `!target` refuses — see the delete route.
      const target = (await opts.users.list()).find((u) => u.id === id);
      if (!target || target.orgId !== own) {
        markRefusal(c.req.raw, 'organization', { detail: 'org_scope_refused' });
        return c.json({ error: `you can only revoke members of your own org ('${own}')` }, 403);
      }
    }
    await opts.users.revoke(id);
    await audit(c, 'user.revoke', id);
    return c.json({ ok: true, id });
  });

  // PATCH a user's roles and/or explicit permissions (the customer admin ASSIGNS catalog permissions to a
  // user via checkboxes). The token is unchanged; the next authenticate picks up the new grants. SAME
  // permission + org-scope rules as the other /users writes (org-admin: own org only; operator: any).
  app.patch('/users/:id', async (c) => {
    if (!(await allowP(c.req.raw, 'users:write'))) return deny(c.req.raw, 'write');
    if (!opts.users) return c.json({ error: 'user management is not enabled' }, 501);
    if (!opts.users.update) return c.json({ error: 'user update is not enabled for this host' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    const own = principalOf(c.req.raw)?.orgId;
    if (own) {
      // `!target` refuses — see the delete route.
      const target = (await opts.users.list()).find((u) => u.id === id);
      if (!target || target.orgId !== own) {
        markRefusal(c.req.raw, 'organization', { detail: 'org_scope_refused' });
        return c.json({ error: `you can only update members of your own org ('${own}')` }, 403);
      }
    }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { roles?: string[]; permissions?: string[]; kind?: unknown };
    if (body.kind !== undefined && !isPrincipalKind(body.kind)) {
      return c.json({ error: 'kind must be one of operator, application, subject' }, 400);
    }
    if (body.roles !== undefined && (!Array.isArray(body.roles) || body.roles.some((r) => typeof r !== 'string'))) {
      return c.json({ error: 'roles must be a string array' }, 400);
    }
    if (body.permissions !== undefined && (!Array.isArray(body.permissions) || body.permissions.some((p) => typeof p !== 'string'))) {
      return c.json({ error: 'permissions must be a string array' }, 400);
    }
    if (body.roles === undefined && body.permissions === undefined && body.kind === undefined) {
      return c.json({ error: 'nothing to update (provide roles, permissions and/or kind)' }, 400);
    }
    // PRIVILEGE CEILING (see POST /users): an admin cannot ELEVATE a user (or itself) to `platform-admin`
    // / `'*'` via PATCH either — this is the self-grant path (PATCH /users/<own-id> {roles:[...]}).
    {
      const ceiling = assertAssignablePrivileges(principalOf(c.req.raw), { roles: body.roles, permissions: body.permissions, kind: body.kind });
      if (!ceiling.ok) return c.json({ error: ceiling.reason }, 403);
    }
    try {
      const user = await opts.users.update(id, {
        ...(body.roles !== undefined ? { roles: body.roles } : {}),
        ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
      });
      await audit(c, 'user.update', id, { roles: user.roles, ...(user.permissions ? { permissions: user.permissions } : {}), ...(body.kind !== undefined ? { kind: body.kind } : {}) });
      return c.json({ ok: true, user });
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 400);
    }
  });

  // Write/clear an org's budget (management — admin): the budget settings in the store.
  // id='default' is the fallback for all orgs. Empty body/null values → the budget is deleted.
  // @gnldev/server's write path reads this document LIVE → changes take effect without a redeploy.
  const putOrganizationBudget = async (c: Context) => {
    if (!(await allowP(c.req.raw, 'budget:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'budget management requires a writable journal' }, 501);
    // Note: the standalone `const` handler uses the generic Hono `Context` type (no route-specific path
    // literal) → ':id' therefore needs `!` (see the note on the DELETE handler).
    const id = decodeURIComponent(c.req.param('id')!);
    // An identity-bound org can ONLY write ITS OWN budget — it cannot change someone else's or the
    // 'default' fallback (the write-side counterpart of the visibility restriction in GET /organizations).
    // An unbound (operator) identity manages all of them.
    // The ALS-resolved org counts too, not just the identity-bound one. `opts.org.resolve` / `x-gnl-org`
    // put the caller's organization in the ALS without touching the principal, and reading only
    // `principalOf(...).orgId` here meant that supported setup got EVERY organization's records back.
    // Line ~796 already resolves it this way, with a comment saying the alternative "would make GET
    // /managed-agents return the root store for EVERY org (a leak)" — the same leak, two endpoints over.
    const bound = principalOf(c.req.raw)?.orgId ?? orgALS.getStore();
    if (bound && id !== bound) {
      return refused(c, 'organization', c.json({ error: `unauthorized: identity is bound to org '${bound}', cannot manage the budget of '${id}'` }, 403));
    }
    if (id.includes(':')) return c.json({ error: "invalid org: cannot contain ':'" }, 400);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { usdLimit?: number | null; tokenLimit?: number | null };
    const usd = body.usdLimit;
    const tok = body.tokenLimit;
    for (const [k, v] of [['usdLimit', usd], ['tokenLimit', tok]] as const) {
      if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
        return c.json({ error: `${k} must be a non-negative number` }, 400);
      }
    }
    // The store's budget settings, written through the host's own journal (the root scope; `rawReader` carries no port).
    // `budget` is what the store kept (what is enforced; `null`: no limit).
    const budget: BudgetLimit | null = await writeBudget(rawReaderIn as Partial<Journal>, id, { usdLimit: usd, tokenLimit: tok });
    await audit(c, 'org.budget', id, { budget });
    return c.json({ ok: true, id, budget });
  };
  app.put('/organizations/:id/budget', putOrganizationBudget);

  /**
   * A reader with no store behind it (a wrapper, a copy, a hand-made journal) has nothing to read the metrics from: the
   * store's port refuses it (StorePortMissingError), and so does this answer, with the reason and a code — never a
   * silent per-run scan, which itself read the store and could not answer either.
   */
  function storePortRefusal(c: Context, e: unknown): Response | undefined {
    if (!isStorePortRefusal(e)) return undefined;
    return c.json({ error: (e as Error).message, code: 'store_port_missing' }, 500);
  }

  // The store's materialized counters (readMetricsSummary: `daily_stats`/`daily_scores`) serve costUsd/tokens/byDay,
  // and byStatus is a cheap status count — no per-run scan at all. `source` is always 'materialized'.
  app.get('/metrics', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    {
      const daysParam = Number(c.req.query('days'));
      // Clamped to at least one bucket HERE rather than inside `readMetricsSummary`, which now
      // accepts 0 so an internal caller can ask for the running totals alone. `?days=0` has always
      // answered with today's bucket, and this endpoint is published — the widening is for callers
      // in this process, not a change to what the URL means.
      const days = Number.isFinite(daysParam) ? Math.max(1, Math.trunc(daysParam)) : undefined;
      // The store's counters (`daily_stats`, `daily_scores`) serve it: every run's ending counted itself there. A store
      // with no ended run yet reads zeros from the same rows — still `materialized`. A journal with no store port is refused.
      let summary: Awaited<ReturnType<typeof readMetricsSummary>>;
      try {
        summary = await readMetricsSummary(scopedStoreNow() as unknown as Journal, { days });
      } catch (e) {
        const refused = storePortRefusal(c, e);
        if (refused) return refused;
        throw e;
      }
      {
        const all = summary.all ?? {};
        // P1.6b: when the (org-scoped) reader exposes `countRunsByStatus`, use the ENGINE-LEVEL push-down
        // aggregate (O(distinct statuses), see journal.ts JournalReader.countRunsByStatus) instead of
        // materializing every RunSummary via listRuns() just to count them. Falls back to the listRuns
        // scan when unavailable (custom journal, or an org-scoped view — countRunsByStatus is
        // deliberately NOT bridged per-org, see organization.ts).
        // `Promise.resolve(...)` before `.catch`, because the bridge above deliberately resolves this
        // call to `undefined` under an active organization — it says so in its own comment, and the
        // fallback below is written for exactly that. The call site then did `.catch()` on the result
        // BEFORE awaiting it, so `undefined.catch` threw and `GET /metrics` answered 500 to every
        // organization-scoped caller while the unscoped operator got 200. Measured in a browser against
        // a live Postgres deployment: acme/admin and globex/admin both 500, ops-admin 200, and Studio's
        // stat cards read `Runs 0 · Tokens 0` next to a list that showed one run.
        //
        // The setup-time `typeof` check cannot catch this: the bridge object always carries the method,
        // and whether it returns a promise depends on the ALS scope at CALL time.
        const counted = typeof rw.countRunsByStatus === 'function'
          ? await Promise.resolve(rw.countRunsByStatus()).catch(() => undefined)
          : undefined;
        let total: number;
        let byStatus: Record<string, number>;
        if (counted) {
          byStatus = counted;
          total = Object.values(counted).reduce((a, b) => a + b, 0);
        } else {
          const runs = await reader.listRuns();
          byStatus = {};
          for (const r of runs) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
          total = runs.length;
        }
        return c.json({
          total,
          byStatus,
          costUsd: all.costUsd ?? 0,
          tokens: all.tokens ?? 0,
          source: 'materialized',
          byDay: summary.byDay,
        });
      }
    }
  });

  // Per-run metric rows (Observability: time-series + latency percentiles + a rich table).
  // Every run's metrics row is its own row on the store (metrics.ts `listRunMetrics`): its counts, cost, tokens, start
  // and duration, in ONE store read for the scope — no readRun/getRunCost per run. A journal with no store behind it is
  // refused (storePortRefusal). Response shape is UNCHANGED.
  app.get('/metrics/runs', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    // P1.6b: optional ?limit= — clamp 1..1000. Full cursor-based pagination for this endpoint is P0.3's job.
    // With a limit, the NEWEST `limit` runs, asked of the store (newestRuns): the Inspector looks these rows up
    // for the run list it shows newest first (GET /runs). Answered oldest first, as the unlimited list is.
    const limitRaw = c.req.query('limit');
    const runs = limitRaw === undefined
      ? await reader.listRuns()
      : (await newestRuns(Math.min(Math.max(Math.floor(Number(limitRaw)) || 0, 1), 1000))).items.reverse();
    const stored = new Map<string, MetricsRunRow>();
    try {
      for (const m of await listRunMetrics(scopedStoreNow() as unknown as Journal)) stored.set(m.runId, m);
    } catch (e) {
      const refused = storePortRefusal(c, e);
      if (refused) return refused;
      throw e;
    }
    const rows = [];
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]!;
      const row = stored.get(r.runId);
      // A run listed but with no row read a moment later was removed in between: it is not reported.
      if (row) {
        rows.push({
          runId: r.runId,
          // STATUS COMES FROM THE LIVE LIST (D5): `r` is the RunSummary this handler already fetched, the same source
          // GET /runs reads; the row gives the run's counts, cost and tokens.
          status: r.status,
          ...(r.workKey ? { workKey: r.workKey } : {}),
          modelSteps: row.modelSteps,
          toolCalls: row.toolCalls,
          startTs: row.startTs,
          durationMs: row.durationMs,
          costUsd: row.costUsd,
          totalTokens: row.totalTokens,
        });
      }
    }
    return c.json({ runs: rows });
  });

  // ── SSE ticket (opt-in, audit #2): since EventSource can't send headers, the roleAuth `?token=`
  // fallback carries the persistent secret in the URL (a log-leak risk — see role-auth.ts's JSDoc). An
  // alternative: authenticated `POST /auth/sse-ticket` generates a SINGLE-USE random ticket with a 60s TTL;
  // `GET /events?ticket=...` consumes it IMMEDIATELY (unusable again). An in-memory Map; TTL sweeping is
  // done lazily on every issue/consume call (no separate timer needed, leaves no dangling handle at
  // test/process shutdown). The existing `?token=` behavior is preserved UNCHANGED — this is only a safer
  // ADDITIONAL path (backward compatible).
  const SSE_TICKET_TTL_MS = 60_000;
  const sseTickets = new Map<string, { principal: Principal | null; expiresAt: number }>();
  function sweepSseTickets(now: number): void {
    for (const [t, v] of sseTickets) if (v.expiresAt <= now) sseTickets.delete(t);
  }
  function issueSseTicket(principal: Principal | null): { ticket: string; expiresAt: number } {
    const now = Date.now();
    sweepSseTickets(now);
    const ticket = randomUUID();
    const expiresAt = now + SSE_TICKET_TTL_MS;
    sseTickets.set(ticket, { principal, expiresAt });
    return { ticket, expiresAt };
  }
  /** If the ticket is valid, returns its principal AND CONSUMES IT IMMEDIATELY (single-use); undefined if invalid/expired. */
  function consumeSseTicket(ticket: string): Principal | null | undefined {
    const now = Date.now();
    sweepSseTickets(now);
    const v = sseTickets.get(ticket);
    if (!v) return undefined;
    sseTickets.delete(ticket); // single-use: found or not, it never becomes valid again
    return v.expiresAt > now ? v.principal : undefined;
  }
  // Getting a ticket also requires READ permission (viewer/admin) — if auth is off (no provider), allow()
  // already returns true, so the ticket is issued freely (consistent with the existing open behavior).
  app.post('/auth/sse-ticket', async (c) => {
    if (!(await allow(c.req.raw, 'read'))) return deny(c.req.raw, 'read');
    const { ticket, expiresAt } = issueSseTicket(principalOf(c.req.raw));
    return c.json({ ticket, expiresAt });
  });

  // SSE: pushes when the run list changes (live instead of polling). EventSource can't send headers →
  // gated with ?token= (roleAuth fallback) OR ?ticket= (the single-use ticket above).
  // API-04: poll interval — 2s (was 1s). The cheap-signal path below only pays for a full listRuns()
  // scan when something has ACTUALLY changed (see readCheapEventsSignal), so this interval mostly gates
  // the cheap probe itself (already O(distinct statuses) via the engine's countRunsByStatus push-down,
  // or a single indexed page read for the newest run) — 2s keeps the UI feeling live while halving even
  // that probe's frequency, with no user-visible latency cost worth calling out.
  const EVENTS_POLL_MS = 2000;
  /**
   * API-04-followup: the cheap signal (readCheapEventsSignal, below) only tracks per-status totals + the
   * newest run's tuple, so an OLDER (non-newest) run's step progress can advance without moving it (see
   * the KNOWN GAP note below). Rather than pay for a full listRuns() scan every tick to close that gap,
   * a full listRuns() diff also runs unconditionally once every FULL_SCAN_EVERY_TICKS ticks — bounding
   * the worst-case staleness for a non-newest run's progress to one full-scan period (~10s at the 2s poll
   * interval) instead of "until its own status changes". Net cost: 1 full scan per ~10s instead of per
   * 1s pre-API-04 (~10x cut) while every change is still surfaced within a bounded delay.
   * Not part of the public API (StudioApiOptions) — overridable only via an internal, untyped option so
   * tests don't have to wait out the full 10s in real time.
   * Only for a journal WITHOUT `listRunsChangedSince`: with it, GET /events reads the change feed and
   * never scans the run list (see the feed loop there).
   */
  const FULL_SCAN_EVERY_TICKS: number = (opts as any).__fullScanEveryTicks ?? 5;
  /**
   * API-04: a CHEAP fingerprint of "has anything changed" — deliberately NOT a full listRuns() scan.
   * Combines countRunsByStatus()'s per-status totals (catches a run being added/removed, or any run
   * transitioning completed↔suspended — O(distinct statuses), see journal.ts's JSDoc) with the newest
   * run's own summary tuple, read via a single indexed listRunsPaged({limit:1}) tail slice — the SAME
   * total→ascending-range conversion GET /runs already uses above (catches the common case: the
   * most-recently-created run's modelSteps/toolCalls advancing while it's still mid-flight).
   * Returns undefined when the underlying reader doesn't support countRunsByStatus (a bare/custom
   * JournalReader, or an org-scoped view — countRunsByStatus is deliberately not bridged per-org, see
   * the `reader` construction above) → callers fall back to the pre-API-04 full-scan behavior.
   * KNOWN GAP (bounded, not lost): an OLDER (non-newest) run advancing its steps while a newer run also
   * exists won't move this fingerprint until ITS OWN status changes — but the periodic full scan below
   * (FULL_SCAN_EVERY_TICKS) still catches it within at most ~10s, so this is a bounded delay, not a
   * missed event; the fallback path below has no such gap (or delay) at all.
   */
  async function readCheapEventsSignal(): Promise<string | undefined> {
    if (typeof rw.countRunsByStatus !== 'function') return undefined;
    let counted: Record<string, number> | undefined;
    try { counted = await rw.countRunsByStatus(); } catch (e) { if (isStorePortRefusal(e)) throw e; counted = undefined; }
    if (!counted) return undefined;
    const total = Object.values(counted).reduce((a, b) => a + b, 0);
    let newest: [string, string, number, number] | null = null;
    if (total > 0 && typeof reader.listRunsPaged === 'function') {
      try {
        const page = await reader.listRunsPaged({ limit: 1, order: 'desc' });
        const r = page.items[0];
        if (r) newest = [r.runId, r.status, r.modelSteps, r.toolCalls];
      } catch (e) { if (isStorePortRefusal(e)) throw e; newest = null; }
    }
    return JSON.stringify([counted, newest]);
  }
  /**
   * How far behind its position the change feed re-reads, every tick. `updated_at` is set by the
   * WRITER, inside its transaction, from its own clock: a row can commit after this loop has already
   * read past its value (a long transaction, a busy pool), and a writer's clock can trail another's.
   * Re-reading this window and dropping what was already announced (by run and fingerprint) means such
   * a change is announced late, or twice — never lost — when its commit lands within the window less
   * one poll interval of its stamp (5 s − 2 s = 3 s: the next read may come a full interval later). The
   * residual, named: a commit later than that, or a writer's clock behind this process's by more. On
   * the 1M store a tick reads the rows changed in that window, not the store (one indexed query on
   * `gnl_runs_updated`): ~1 ms idle, ~3 ms under 20 writes/s.
   */
  const CHANGE_WINDOW_MS = 5000;
  /** Rows per change-feed page; a tick reads pages until one comes back short (caught up). */
  const CHANGE_PAGE = 200;
  /**
   * Every run that changed in `[since, ceiling]` (epoch ms), through the scoped reader's change feed.
   * The ceiling stops the walk at the first page that passes it: rows stamped further ahead — a writer
   * whose clock runs ahead — are left for the tick at which this clock reaches them (delayed, not lost),
   * so a tick reads the window and not every future-stamped row. Measured on the 1M copy as generated,
   * where ~95 000 runs carry an `updated_at` up to 4.5 h ahead of the database clock: 160 000 rows,
   * 803 pages, 2.5 s per tick without the ceiling.
   */
  async function readChangedRuns(since: number, ceiling: number): Promise<RunChange[]> {
    const out: RunChange[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await reader.listRunsChangedSince!(cursor, { limit: CHANGE_PAGE, ...(cursor ? {} : { since }) });
      for (const r of page.items) if (r.updatedAt <= ceiling) out.push(r);
      const last = page.items[page.items.length - 1];
      if (page.items.length < CHANGE_PAGE || !page.nextCursor || (last && last.updatedAt > ceiling)) return out;
      cursor = page.nextCursor;
    }
  }

  app.get('/events', async (c) => {
    const ticket = c.req.query('ticket');
    let ticketOrg: string | undefined;
    if (ticket !== undefined) {
      const principal = consumeSseTicket(ticket);
      if (principal === undefined) return c.json({ error: 'invalid or expired ticket' }, 401);
      // If the ticket is org-bound (multi-org), the read is scoped to that org — PARITY with the org
      // middleware's bound-principal behavior (see the app.use('*') block above).
      ticketOrg = principal?.orgId;
    } else if (!(await allowP(c.req.raw, 'runs:read'))) {
      return deny(c.req.raw, 'read');
    }
    // A reader with no store port (PL75d) is refused loudly here too: one `error` event carrying
    // `{ error, code: 'store_port_missing' }`, then the stream ends — never an open stream that announces
    // nothing. Any other failure ends the stream as before (the SSE layer's own error handling).
    const run = () => sseResponse(c, async (stream) => {
      try { await feed(stream); } catch (e) {
        if (!isStorePortRefusal(e)) throw e;
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: (e as Error).message, code: 'store_port_missing' }) });
      }
    });
    const feed = async (stream: SSEStreamingApi): Promise<void> => {
      // API-04: the event body is now INFORMATIVE — `{"runIds":[...],"at":<epoch ms>}` naming exactly
      // which runs changed, instead of the old signal-only `data:'runs'` — so the client can patch just
      // those rows (see studio-ui/api.ts's useLiveRuns) instead of refetching every loaded page.
      // BACKWARD COMPAT is handled CLIENT-SIDE (a JSON.parse failure there falls back to full
      // invalidation) — this endpoint doesn't fork into two implementations for old vs new clients.
      let cheapSig: string | undefined;
      let known = new Map<string, string>(); // runId -> `${status}|${modelSteps}|${toolCalls}|${waitingChildren}`
      let baselined = false;
      let legacyLast = ''; // fallback-path signature, used ONLY when countRunsByStatus is unavailable
      let tick = 0; // counts cheap-path ticks SINCE the baseline (for FULL_SCAN_EVERY_TICKS below)
      if (typeof reader.listRunsChangedSince === 'function') {
        // THE CHANGE FEED. No baseline of every run, no per-tick full listRuns() and so no
        // FULL_SCAN_EVERY_TICKS: every write to a run moves its `updated_at` — a journal entry, a tool
        // record's status, the outcome (the adapters' one run-row upsert per write, writeRunRows) — so a step added to
        // ANY run, not just the newest, and every status flip arrive here as a changed row. 1M runs with
        // organizations (where the cheap signal is unavailable and the old loop scanned every run every
        // tick): 22.8 s per tick, the database 73% busy for one open tab and 94% for three.
        // `seen` holds what was announced for the runs inside the window, so a re-read run is announced
        // again only when its fingerprint moved. Its first read is the silent baseline, like the old
        // loop's. Not seen here: a run DELETED (purge, retention) — its row is gone. The old full diff
        // announced those; the client's next list fetch drops them.
        // The window hangs off the newest `updated_at` seen — the writers' clock, so writers that all
        // run a little behind this process are still read a full window back — but never off a time
        // ahead of this process's own clock: one writer with a clock running ahead would otherwise
        // drag the window past every other writer's changes. A row stamped up to one window ahead is
        // read (and announced once, by fingerprint); one stamped further ahead waits for this clock
        // (readChangedRuns' ceiling). Residual: see CHANGE_WINDOW_MS.
        const connectedAt = Date.now();
        let high: number | undefined;
        const seen = new Map<string, { fp: string; at: number }>();
        let first = true;
        const base = (): number => Math.min(high ?? connectedAt, Date.now());
        while (!stream.aborted) {
          const since = base() - CHANGE_WINDOW_MS;
          const changed: string[] = [];
          for (const r of await readChangedRuns(since, Date.now() + CHANGE_WINDOW_MS)) {
            const fp = `${r.status}|${r.modelSteps}|${r.toolCalls}|${r.waitingChildren ?? 0}`;
            if (!first && seen.get(r.runId)?.fp !== fp) changed.push(r.runId);
            seen.set(r.runId, { fp, at: r.updatedAt });
            if (high === undefined || r.updatedAt > high) high = r.updatedAt;
          }
          first = false;
          // Runs that fell out of the window are not read again until they change again — and a run
          // that changes again is then announced, which is what it should be.
          for (const [id, v] of seen) if (v.at < since) seen.delete(id);
          if (changed.length > 0) {
            await stream.writeSSE({ data: JSON.stringify({ runIds: changed, at: Date.now() }), event: 'change' });
          }
          await stream.sleep(EVENTS_POLL_MS);
        }
        return;
      }
      while (!stream.aborted) {
        const sig = await readCheapEventsSignal();
        if (sig !== undefined) {
          if (!baselined) {
            // First tick: establish the baseline silently (no event) — a freshly-connected client just
            // did its own initial fetch, so reporting every existing run as "changed" here would be a
            // needless (and, at tens of thousands of runs, large) initial payload.
            cheapSig = sig;
            known = new Map((await reader.listRuns()).map((r) => [r.runId, `${r.status}|${r.modelSteps}|${r.toolCalls}|${r.waitingChildren ?? 0}`]));
            baselined = true;
          } else {
            tick++;
            // Periodic full scan (FULL_SCAN_EVERY_TICKS): runs a full listRuns() diff even when the cheap
            // signal DIDN'T change, so a non-newest run's progress (the KNOWN GAP above) is still caught
            // within a bounded delay instead of only when its status flips.
            const forceFullScan = tick % FULL_SCAN_EVERY_TICKS === 0;
            if (sig !== cheapSig || forceFullScan) {
              cheapSig = sig;
              const runs = await reader.listRuns();
              const nextKnown = new Map<string, string>();
              const changed: string[] = [];
              for (const r of runs) {
                const fp = `${r.status}|${r.modelSteps}|${r.toolCalls}|${r.waitingChildren ?? 0}`;
                nextKnown.set(r.runId, fp);
                if (known.get(r.runId) !== fp) changed.push(r.runId);
              }
              // A run disappearing (purge/retention sweep) also counts as "changed" — the client needs
              // its id to drop the row from cached pages, not just to see growth/edits.
              for (const id of known.keys()) if (!nextKnown.has(id)) changed.push(id);
              known = nextKnown;
              if (changed.length > 0) {
                await stream.writeSSE({ data: JSON.stringify({ runIds: changed, at: Date.now() }), event: 'change' });
              }
            }
          }
        } else {
          // Fallback: no cheap aggregate available → PRESERVE the exact pre-API-04 behavior (full
          // listRuns() scan every poll, diffed as one whole-list signature, old uninformative payload).
          const runs = await reader.listRuns();
          const fullSig = JSON.stringify(runs.map((r) => [r.runId, r.status, r.modelSteps, r.toolCalls, r.waitingChildren ?? 0]));
          if (fullSig !== legacyLast) { legacyLast = fullSig; await stream.writeSSE({ data: 'runs', event: 'change' }); }
        }
        await stream.sleep(EVENTS_POLL_MS);
      }
    };
    return ticketOrg ? orgALS.run(ticketOrg, run) : run();
  });

  // "re-run from here" (admin).
  app.post('/runs/:id/fork', async (c) => {
    if (!(await allowP(c.req.raw, 'run:write'))) return deny(c.req.raw, 'write');
    if (!resume) return c.json({ error: 'fork requires resume' }, 501);
    if (!writable) return c.json({ error: 'fork requires a writable journal' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { step?: number; newRunId?: string };
    // The same `${id}:input` visibility check cancel uses (persistInput is written by every
    // run()/stream() call). Without it fork answered 200 `{copiedModel: 0, copiedTool: 0}` for a run
    // the caller cannot see — a no-op reported as success, and a different answer than cancel gives
    // for the identical situation. It is also the second line of defence for the org boundary: `reader`
    // is org-scoped, so another organization's run reads as absent here rather than as an empty fork.
    if (!(await runVisible(id))) return c.json({ error: `run '${id}' not found` }, 404);
    // The fork is the store's (`lineage.forkRun`): it is handed this request's store-made view, the organization's for an
    // organization's request. The bridge `reader` carries no port, so it was refused before anything was copied.
    const fork = await forkRun(scopedStoreNow() as unknown as Journal & JournalReader, id, body.step ?? 0, body.newRunId);
    // ORG KAPSAMI DÜŞÜYORDU: kardeş çağrı (`:3117`) ctx'i geçiriyor, bu geçirmiyordu — org'a bağlı
    // bir host köprüsü fork'lanan koşumu YANLIŞ kapsamda sürüyordu. Aktör de aynı sebeple geçiyor:
    // fork edilen koşum yeni bir runId'dir ve onu kim başlattıysa damgası odur.
    // Sarmal, kardeş uçla (resume) AYNI: actor eklendiği an `assertRunAdmissible` bu uçtan da
    // ateşleyebiliyor ve sarmalsız hâli çıplak 500 veriyordu — ölçüldü. Tipli çatışma 409, tipsiz
    // hata mesajı gövdede ama 5xx kalıyor; iki uçta iki farklı davranış olmasın.
    let r: Awaited<ReturnType<StudioResume>>;
    try {
      r = await resume(fork.newRunId, {}, { ...callbackCtx(c), actor: verifiedActorOf(c) });
    } catch (e) {
      const code = callerConflictCode(e);
      const err = e as { message?: string; detail?: unknown };
      if (code) return c.json({ error: err.message, code, ...(err.detail !== undefined ? { detail: err.detail } : {}) }, 409);
      // A run whose recorded input the engine will not use (durable recordedInputProblem): 400 + its code.
      const refused = requestRefusal(e);
      if (refused) return c.json(refused.body, refused.status, refused.headers);
      return c.json({ error: errorTextOf(e) }, 500);
    }
    await audit(c, 'fork', id, { step: body.step ?? 0, newRunId: fork.newRunId });
    return c.json({ ok: true, ...fork, ...r });
  });

  // approval → resume (admin).
  app.post('/runs/:id/resume', async (c) => {
    if (!(await allowP(c.req.raw, 'run:write'))) return deny(c.req.raw, 'write');
    const id = decodeURIComponent(c.req.param('id'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { approvals?: Record<string, boolean> };
    // BATCH İŞ-2 (hakem Karar 2): batch-doğumlu run resumeRun'la RESUME EDİLMEZ (frozen :input yok —
    // entry-point dersinin batch hali). Studio'nun onayı yalnız KARARI journal'a claim'ler (düz
    // boolean, run.ts resolveApprovals'ın okuduğu şekil); koşum bir sonraki batch.run() çağrısında.
    //
    // PAKET #4 — BU ÖNEK YOKLAMASI BİLEREK DURUYOR. Motorda runId'yi metin olarak ayrıştıran yerler
    // türetilmiş kimliklere (`run1_<hex>`, `#2`, `#fork-1`) taşındı; burası taşınmıyor çünkü `batch:`
    // motorun kendi bastığı bileşik kimliktir ve türetilmiş uzaya hiç girmez (karar §7 istisna satırı).
    // Yanlış tetiklenmesi de yapısal olarak imkânsız: `run1_` ile başlayan bir id `batch:` ile
    // başlayamaz, yani türetilmiş bir koşumun onayı ASLA bu dala düşüp "batch kararı kaydedildi"
    // cevabıyla geri dönmez — dönseydi operatör resume beklerken hiç koşmayan bir işi onaylamış olurdu.
    if (runIdFamilyOf(id) === 'batch') {
      if (!writable) return c.json({ error: 'journal is read-only — decisions cannot be recorded' }, 501);
      // Visibility: the item run's row on the store (every item is born through admitRun), read through the
      // request's scope (an organization's view, or the root's) — another organization's run reads as missing (404,
      // no existence leak). Not knowing is not permission: an unreadable owner fails the request, as the fork does.
      const owner = await runOwnerOf(scopedStoreNow() as unknown as Journal, id);
      if (owner.state === 'unreadable') throw owner.error;
      if (owner.state === 'missing') return c.json({ error: `run '${id}' not found` }, 404);
      // TEK kaynak (denetçi bloker — K9): run.ts'in resolveApprovals'ı; spent-slot CAS'ı ve
      // first-decision-wins inceliği oradadır, ham claim kopyası ikisini de düşürüyordu. Dönen map
      // JOURNAL'DAKİ GERÇEK kararlardır — cevap ve audit onu raporlar, dileği değil.
      // KİMLİKLİ ve SONDALI. Bu çağrı opts'suzdu ve iki şey birden düşüyordu:
      //   (a) ApprovalRecord actor'süz yazılıyordu — Studio tam da "KİM cevapladı"nın yüzeyi, ve
      //       imzasız bir karar ne denetlenebilir ne de precision@suspend'de operatör tıkından
      //       ayrılabilir.
      //   (b) hasRun verilmediğinden fikir-değiştirme kuralı hiç çalışmıyordu: belirsizlik güvenli
      //       yöne ("koştu") yatırılıp her ikinci cevap yok sayılıyor, gelen kutusu ise ikinci tıkı
      //       davet etmeye devam ediyordu — hem de kayıt hâlâ askıdayken, yani iş HENÜZ YAPILMAMIŞKEN.
      // Sonda motorun KENDİ yardımcısı (hasRunProbe), kopyası değil: "terminal" sözlüğü ve taze
      // 'running' inceliği orada yaşıyor, ve bir kuralın iki tanımı iki farklı karar demektir.
      const answerer = callbackCtx(c).answerer;
      // The store-made view of the request's scope (`scopedStoreNow`): the bridge `rw` carries no port.
      const scoped = scopedStoreNow() as unknown as Journal;
      const recorded = await dResolveApprovals(scoped, id, body.approvals, {
        actor: verifiedActorOf(c),
        hasRun: hasRunProbe(scoped, id),
        // Who clicked, from the request's principal — the engine decides whether they may (an operator may).
        ...(answerer ? { answerer } : {}),
      });
      const anyOk = Object.values(recorded ?? {}).some((v) => v === true);
      await audit(c, anyOk ? 'approve' : 'deny', id, { approvals: recorded, batch: true });
      return c.json({ ok: true, decided: recorded ?? {}, note: 'decisions recorded — they execute on the next batch run()' });
    }
    if (!resume) return c.json({ error: 'resume is not enabled' }, 501);
    if (!(await runVisible(id))) return c.json({ error: `run '${id}' not found` }, 404);
    // WHY THIS IS WRAPPED. Measured live: an operator approving a run owned by someone else got
    // `500 Internal Server Error` with an empty body, while the real sentence — "run 'x' belongs to
    // actor 'ayse' — 'role:admin' may not re-drive it" — went only to the server's stderr. The refusal
    // is CORRECT and deliberate; what was broken is that the person it was aimed at could not read it.
    // A refusal nobody can read teaches nothing, so it gets retried, and the operator concludes the
    // button is broken rather than that the run has an owner.
    // Two shapes, both explicit:
    //   typed caller conflict (run_actor_mismatch, run_swept, …) → 409 + code, the SAME taxonomy
    //     @gnldev/server already returns (index.ts's conflict helper) — one vocabulary, not two.
    //   anything else (e.g. the replay entry-point refusal, which is a plain Error with no code) →
    //     the engine's own message in the body instead of a bare 500. Still 5xx: an unclassified
    //     failure must not be dressed up as a clean client error.
    let result: Awaited<ReturnType<StudioResume>>;
    try {
      result = await resume(id, body.approvals ?? {}, { ...callbackCtx(c), actor: verifiedActorOf(c) });
    } catch (e) {
      const code = callerConflictCode(e);
      const err = e as { message?: string; detail?: unknown };
      if (code) return c.json({ error: err.message, code, ...(err.detail !== undefined ? { detail: err.detail } : {}) }, 409);
      // A run whose recorded input the engine will not use (durable recordedInputProblem): 400 + its code.
      const refused = requestRefusal(e);
      if (refused) return c.json(refused.body, refused.status, refused.headers);
      return c.json({ error: errorTextOf(e) }, 500);
    }
    // THE RECORD, NOT THE WISH. This used to audit `body.approvals` — what the caller ASKED for —
    // while the batch branch two functions up reads the journal's `recorded` and says in its own
    // comment that it reports the real decisions "not the wish". Two standards on one endpoint, and
    // the wish is the wrong one: the engine's decision is first-wins, so a request carrying `false`
    // against an already-recorded `true` executes the call while the audit line reads "deny". An
    // audit that can contradict what the engine did is worse than no audit — it is a false witness.
    // Best-effort read: if the journal cannot answer, fall back to the request rather than skip the
    // audit entirely (a missing line hides the decision completely).
    let recorded: Record<string, boolean> = body.approvals ?? {};
    try {
      // Read through the store-made view of the request's scope: the bridge `rw` carries no port, and handed it the
      // engine refused every read (StorePortMissingError), so this always fell back to the wish.
      const real = await dResolveApprovals(scopedStoreNow() as unknown as Journal, id, undefined);
      if (real) {
        const asked = Object.keys(body.approvals ?? {});
        recorded = Object.fromEntries(asked.filter((k) => k in real).map((k) => [k, real[k]!]));
        if (Object.keys(recorded).length === 0) recorded = body.approvals ?? {};
      }
    } catch { /* journal okunamadı — istenen kaydedilir, satır hiç yazılmamasından iyidir */ }
    const anyApproved = Object.values(recorded).some((v) => v === true);
    await audit(c, anyApproved ? 'approve' : 'deny', id, { approvals: recorded, ...(JSON.stringify(recorded) !== JSON.stringify(body.approvals ?? {}) ? { requested: body.approvals } : {}) });
    return c.json({ ok: true, ...result });
  });

  /**
   * D3-A durably cancels an agent run — the studio-side counterpart of
   * @gnldev/server's POST /runs/:id/cancel. UNLIKE @gnldev/server, studio keeps no in-process AbortController
   * registry for streamed generations (there is no equivalent of its `inflight` map here), so this is
   * ONLY the durable-flag path: `cancelAgentRun` writes a cross-worker flag every fresh model step
   * checks (durable-model.ts) — a run in flight elsewhere stops at its NEXT step boundary, and every
   * future resume attempt is refused (terminal, like a compensated run; recovery = fork). Visibility:
   * the SAME `${id}:input` presence check @gnldev/server's cancel endpoint uses (persistInput is written by
   * every run()/stream() call) — a run from another organization is invisible through the org-scoped
   * `rw` (withOrg prefixes every key), so this returns the same 404 (no existence leak) as elsewhere.
   */
  /**
   * Is this run visible to the caller AT ALL?
   *
   * `rw` is org-scoped (withOrg prefixes every key), so another organization's run reads as absent and
   * the answer is the same 404 an unknown id gets — no existence leak. `persistInput` is written by
   * every run()/stream() call, so `${id}:input` is the presence marker.
   *
   * A helper rather than the line repeated per endpoint, because repeating it is exactly how this went
   * wrong: cancel and fork got the check, and /resume, /compensate and /otel-export did not. Measured on
   * the shipped build — an acme-bound admin naming `org:globex:victim` got 404 from cancel and 200 from
   * all three others, resuming a run it cannot see (approving its pending human-approval tool calls),
   * condemning it and running its compensate hooks, and exporting its full trace to an APM. Any new
   * per-run endpoint should call this rather than re-deriving the rule.
   */
  async function runVisible (id: string): Promise<boolean> {
    // The run's row on the store, through this caller's (organization's) view: a run of another organization is not there.
    // A reader with no store port is refused (thrown), never read as "not this caller's run".
    return isRunRecorded(scopedStoreNow() as unknown as Journal, id).catch(unlessPortMissing(false));
  }

  app.post('/runs/:id/cancel', async (c) => {
    if (!(await allowP(c.req.raw, 'run:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'cancel requires a writable journal' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    if (!(await runVisible(id))) return c.json({ error: `run '${id}' not found` }, 404);
    // The cancel is the store's: this request's store-made view (the bridge `rw` carries no port).
    const out = await cancelAgentRun(scopedStoreNow() as unknown as Journal, id, { reason: 'studio-cancel' });
    // A run that had already ENDED is not rewritten: nothing was recorded, and the answer names the ending.
    if (!out.canceled) {
      await audit(c, 'run.cancel', id, { durable: false, ended: out.ended });
      return c.json({ ok: true, durable: false, ended: out.ended, note: `run already ${out.ended}: nothing was changed` });
    }
    await audit(c, 'run.cancel', id, { durable: true });
    return c.json({ ok: true, durable: true });
  });

  // Unwind an abandoned run — every executed side effect whose tool declares a
  // `compensate` hook is undone in reverse order, exactly-once (@gnldev/durable compensateRun). The run
  // is CONDEMNED first (never resumable again) → write-gated + audited with the report summary.
  // `dryRun: true` previews the work without condemning or executing anything.
  app.post('/runs/:id/compensate', async (c) => {
    if (!(await allowP(c.req.raw, 'run:write'))) return deny(c.req.raw, 'write');
    if (!compensate) return c.json({ error: 'compensate is not enabled (pass the compensate option — see StudioApiOptions)' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    // Also gated on the dryRun path: a preview still discloses another organization's saga plan.
    if (!(await runVisible(id))) return c.json({ error: `run '${id}' not found` }, 404);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { dryRun?: boolean };
    const report = (await compensate(id, { dryRun: !!body.dryRun }, callbackCtx(c))) as { entries?: { status: string }[] };
    if (!body.dryRun) {
      const counts: Record<string, number> = {};
      for (const e of report.entries ?? []) counts[e.status] = (counts[e.status] ?? 0) + 1;
      await audit(c, 'run.compensate', id, { counts });
    }
    return c.json({ ok: true, report });
  });

  // GDPR/PII purge: PERMANENTLY delete ALL trace of a run (irreversible) — the one exception to the
  // journal's append-only philosophy; only for legal deletion. The decision is logged to audit (actor + deleted record count).
  app.delete('/runs/:id', async (c) => {
    if (!(await allowP(c.req.raw, 'run:delete'))) return deny(c.req.raw, 'write');
    // Root-level management: run purge runs ORG-UNSCOPED (rw = raw journal) → a bound identity could
    // otherwise also delete another org's run. Only an unbound operator can do this.
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot purge a run (operator required)'); if (denied) return denied; }
    if (!writable) {
      return c.json({ error: 'purge requires a store (the host gave Studio no store)' }, 501);
    }
    const id = decodeURIComponent(c.req.param('id'));
    // A row in the index is not proof a run wrote it: `RECORD_KEY_RE` claims any key with a
    // `:model:`/`:tool:` SEGMENT, so a thread named `model` mints a run row called `mem` — and it
    // lists here as an ordinary completed run, one click from a purge that deletes by PREFIX.
    // Measured: two unrelated users' threads, one click. 409 rather than 404: the row is really
    // there, it just is not a run, and telling the operator "not found" about something they can
    // see on screen is its own kind of lie.
    // A purge by a platform admin may name an organization's run by its physical id `org:<org>:<runId>`.
    // The root view hides organizations' rows (the store keeps that run as `<runId>` under `<org>`), so the
    // physical form is resolved to that organization's store-made view and the bare run id: both the
    // run check and the purge go there. `requirePlatformAdmin` above already refused an org-bound caller,
    // and a write carrying `x-gnl-org` is refused by the org middleware, so this only ever runs at the root.
    const physical = parseOrganizationKey(id);
    const target = physical ? storeViewOf(physical.orgId) as unknown as Journal : undefined;
    const runId = physical ? physical.rest : id;
    if (typeof isRealRun === 'function' && !(await isRealRun(target ?? scopedStoreNow() as unknown as Journal, runId))) {
      return c.json({
        error: `'${id}' is a run row that no run ever wrote — no run was admitted under it. Purging it would delete every key under '${id}:', which is not a run's keyspace. See \`gnl doctor\`.`,
        code: STUDIO_ERROR_CODES.runNotARun,
      }, 409);
    }
    // The run's owner, read from its row before the purge deletes it (the line is about that person).
    const owner = await runOwnerOf((target ?? rawReader) as unknown as Parameters<typeof runOwnerOf>[0], runId);
    const ownerId = owner.state === 'owned' ? userIdOf(owner.owner) : undefined;
    const allowUnfinished = c.req.query('allowUnfinished') === 'true';
    let deleted: number;
    try {
      deleted = await purgeRun(target ?? rawReader as unknown as Journal, runId, undefined, { allowUnfinished });
    } catch (e) {
      // A run of the tree has not ended: nothing was deleted, and the operator is told which before saying so again.
      if ((e as { name?: unknown })?.name !== 'PurgeUnfinishedRunError') throw e;
      return c.json({ error: String((e as Error).message), code: STUDIO_ERROR_CODES.runNotEnded, runs: (e as { unfinished?: unknown }).unfinished }, 409);
    }
    await audit(c, 'run.purge', id, { deleted, ...(allowUnfinished ? { allowUnfinished } : {}) }, undefined, { ...(ownerId !== undefined ? { subjectId: ownerId } : {}), ...(physical ? { orgId: physical.orgId } : {}) });
    return c.json({ ok: true, deleted });
  });

  // ── Decision-point diff of two existing runs (durable regression.ts: regressionReport) ──────
  // Playing a run again with another model or prompt is the Lab's capsule: it writes nothing.
  // Diffs two EXISTING runs (without re-running) at the decision-point level — read-only.
  app.get('/runs/:id/regression/:otherId', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const id = decodeURIComponent(c.req.param('id'));
    const otherId = decodeURIComponent(c.req.param('otherId'));
    return c.json(await regressionReport(reader, id, otherId));
  });

  // Export a run's trace to an external APM (Langfuse/Honeycomb/Datadog/Collector). SECURITY: Studio
  // NEVER holds the target endpoint/API key itself — the host CALLS opts.otelExport with its own
  // configured target (internally the host runs @gnldev/otel's `exportRunToOtlp` with its own preset); we only TRIGGER it.
  app.post('/runs/:id/otel-export', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.otelExport) return c.json({ error: 'OTEL export is not enabled (the host must provide otelExport)' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    if (!(await runVisible(id))) return c.json({ error: `run '${id}' not found` }, 404);
    const result = await opts.otelExport(id);
    await audit(c, 'run.otel-export', id, result);
    return c.json(result);
  });

  // Cost optimizer (host-provided, see StudioApiOptions.optimizer). Reads go through `scopedStoreNow()`, this
  // request's org-scoped view, made by the store (the price table is read through its port); a replay calls a model (it costs money), so it takes 'write' and is audited.
  const OPTIMIZER_OFF = { error: 'the optimizer is not enabled (the host must provide optimizer)' };
  const MAX_REPLAY_RUNS = 50;
  app.get('/optimizer', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!opts.optimizer) return c.json(OPTIMIZER_OFF, 501);
    return c.json(await opts.optimizer.catalog());
  });
  app.get('/optimizer/diagnosis', async (c) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    if (!opts.optimizer) return c.json(OPTIMIZER_OFF, 501);
    const agent = await optimizerAgent(c);
    if (typeof agent !== 'string') return agent;
    return c.json(await opts.optimizer.diagnose(scopedStoreNow(), agent));
  });
  /** The `agent` query parameter, checked against what the host offers; a Response when it is not usable. */
  async function optimizerAgent(c: Context): Promise<string | Response> {
    const agent = c.req.query('agent');
    if (!agent) return c.json({ error: 'agent is required' }, 400);
    const { agents } = await opts.optimizer!.catalog();
    if (!agents.includes(agent)) return c.json({ error: `agent '${agent}' is not offered by the optimizer` }, 404);
    return agent;
  }
  app.get('/optimizer/history', async (c) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    if (!opts.optimizer) return c.json(OPTIMIZER_OFF, 501);
    const agent = await optimizerAgent(c);
    if (typeof agent !== 'string') return agent;
    return c.json({ items: await opts.optimizer.history(scopedStoreNow(), agent) });
  });
  app.get('/optimizer/report', async (c) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    if (!opts.optimizer) return c.json(OPTIMIZER_OFF, 501);
    const agent = await optimizerAgent(c);
    if (typeof agent !== 'string') return agent;
    return c.json(await opts.optimizer.report(scopedStoreNow(), agent));
  });
  app.post('/optimizer/replay', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.optimizer) return c.json(OPTIMIZER_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { agent?: unknown; model?: unknown; limit?: unknown; keepLast?: unknown };
    const { agents, models } = await opts.optimizer.catalog();
    if (typeof body.agent !== 'string' || !agents.includes(body.agent)) return c.json({ error: 'agent must be one the optimizer offers' }, 400);
    if (typeof body.model !== 'string' || !models.includes(body.model)) return c.json({ error: 'model must be one the optimizer offers' }, 400);
    const limit = body.limit === undefined ? 10 : Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REPLAY_RUNS) return c.json({ error: `limit must be an integer from 1 to ${MAX_REPLAY_RUNS}` }, 400);
    const keepLast = body.keepLast === undefined ? undefined : Number(body.keepLast);
    if (keepLast !== undefined && (!Number.isInteger(keepLast) || keepLast < 0)) return c.json({ error: 'keepLast must be a non-negative integer' }, 400);
    const request = { agent: body.agent, model: body.model, limit, ...(keepLast !== undefined ? { keepLast } : {}) };
    const result = await opts.optimizer.replay(scopedStoreNow(), request);
    await audit(c, 'optimizer.replay', body.agent, request);
    return c.json(result);
  });

  // Lab (host-provided, see StudioApiOptions.lab). A run is looked up through `reader`, this request's
  // org-scoped view, and must be visible to the caller; the lab itself is handed `scopedStoreNow()`, the same scope
  // made by the store (the price table is read through its port); an explanation calls a model many times (it
  // costs money), so it takes 'write' and is audited. The plan calls no model.
  const LAB_OFF = { error: 'the lab is not enabled (the host must provide lab)' };
  // An experiment ON A RUN (explain, capsule, thread) is kept as a `lab:exp` record labelled with that run — so
  // whatever deletes the run (purgeRun, sweepRuns, eraseSubject) deletes it too: it holds the person's
  // prompt and the model's answers about it. Only best-form, which is an agent's and reads no run, is
  // kept as the organization's own `lab:exp` record.
  // Each kept experiment is a `lab:exp` record keyed `<kind>:<target>:<stamp>` (its own `id`); one on a run carries
  // the run's id as its label, so whatever purges the run purges it.
  const LAB_EXPERIMENT_NS = 'lab:exp';
  const labExperimentPrefix = (kind: LabKept['kind'], target?: string) => `${kind}:` + (target !== undefined ? `${encodeURIComponent(target)}:` : '');
  const MAX_LAB_TRIALS = 10;
  app.get('/lab', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    return c.json(await opts.lab.catalog());
  });
  /**
   * A lab call that spends: audited BEFORE it runs (one that fails half way has still spent), then answered
   * as JSON, or — asked with `accept: text/event-stream` — as `progress` events and one `done` or `error`.
   * A client that goes away stops it: no further replay starts. A RangeError is the request's own fault (422);
   * a ProviderStoppedError (@gnldev/experiment: the model's provider refused or broke) is a 503 with its reason.
   */
  async function labResponse(c: Context, work: (control: StudioLabControl) => Promise<unknown>, kept: LabKept | null): Promise<Response> {
    if (!(c.req.header('accept') ?? '').includes('text/event-stream')) {
      try { const result = await work({}); await keepLabExperiment(c, kept, result); return c.json(result); }
      catch (e) { const status = labErrorStatus(e); if (status !== 500) return c.json(labRefusal(e as Error), status); throw e; }
    }
    return sseResponse(c, async (stream) => {
      const stop = new AbortController();
      stream.onAbort(() => stop.abort());
      let writes = Promise.resolve();
      const onProgress: StudioLabControl['onProgress'] = (p) => { writes = writes.then(() => stream.writeSSE({ event: 'progress', data: JSON.stringify(p) })).catch(() => {}); };
      try {
        const result = await work({ onProgress, signal: stop.signal });
        await writes;
        await keepLabExperiment(c, kept, result);
        await stream.writeSSE({ event: 'done', data: JSON.stringify(result) });
      } catch (e) {
        await writes;
        if (stop.signal.aborted) return;
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: errorTextOf(e), status: labErrorStatus(e) }) });
      }
    });
  }
  /**
   * A finished lab experiment, kept for the organization's admins: what was asked, by whom, and what came
   * back — through the caller's org-scoped reader, so an organization's experiments are its own. Answers
   * the person wrote for a capsule are not in it (they live in the page); `request` says how many.
   */
  type LabKept = { kind: 'explain' | 'capsule' | 'thread' | 'best-form'; target: string; request: unknown };
  async function keepLabExperiment(c: Context, kept: LabKept | null, result: unknown): Promise<void> {
    if (!writable || kept === null) return;
    const at = Date.now();
    const stamp = `${String(at).padStart(15, '0')}-${Math.random().toString(36).slice(2, 8)}`;
    const id = `${kept.kind}:${encodeURIComponent(kept.target)}:${stamp}`;
    try {
      const records = recordsOf(scopedStoreNow(), 'keepLabExperiment');
      // The labels come from the run's own row, so its purge and its person's erasure reach the record.
      await records.putRecord(LAB_EXPERIMENT_NS, id, { v: 1, id, at, actor: actorOf(c), ...kept, result }, kept.kind === 'best-form' ? undefined : await records.labelsOfRun(kept.target));
    }
    catch { /* a lost record must not lose the result the person waited for */ }
  }
  /** A lab refusal as the response body: its message, and its code (and the agent it names) when the lab gave one — what the tab says it in the reader's language with. */
  function labRefusal(e: Error): { error: string; code?: string; agent?: string | null } {
    const x = e as Error & { code?: unknown; agent?: unknown };
    return { error: e.message, ...(typeof x.code === 'string' ? { code: x.code } : {}), ...(typeof x.agent === 'string' || x.agent === null ? { agent: x.agent as string | null } : {}) };
  }
  function labErrorStatus(e: unknown): 422 | 503 | 500 {
    return e instanceof RangeError ? 422 : (e as { name?: unknown } | null)?.name === 'ProviderStoppedError' ? 503 : 500;
  }
  /** A capsule's `expect`, checked by shape: what @gnldev/experiment's checkExpectation reads, nothing else. */
  function isExpectation(x: unknown): boolean {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
    const e = x as Record<string, unknown>;
    if (Object.keys(e).some((k) => !['calls', 'forbidden', 'answerIncludes'].includes(k))) return false;
    const str = (v: unknown) => typeof v === 'string' && v !== '';
    if (e.calls !== undefined && !(Array.isArray(e.calls) && e.calls.every((w) => typeof w === 'object' && w !== null && !Array.isArray(w)
      && str((w as Record<string, unknown>).toolName)
      && ((w as Record<string, unknown>).args === undefined || (typeof (w as Record<string, unknown>).args === 'object' && (w as Record<string, unknown>).args !== null && !Array.isArray((w as Record<string, unknown>).args)))))) return false;
    if (e.forbidden !== undefined && !(Array.isArray(e.forbidden) && e.forbidden.every(str))) return false;
    if (e.answerIncludes !== undefined && !(Array.isArray(e.answerIncludes) && e.answerIncludes.every((a) => str(a) || (Array.isArray(a) && a.length > 0 && a.every(str))))) return false;
    return true;
  }
  /** A list of tool results the person wrote (answers, overrides): `{ toolName, args, output }` each. */
  function isToolResults(x: unknown): boolean {
    return Array.isArray(x) && x.every((a) => typeof a === 'object' && a !== null && !Array.isArray(a) && typeof (a as { toolName?: unknown }).toolName === 'string' && 'args' in a && 'output' in a);
  }
  /** The run, model and trials of a lab request, checked; a Response when they are not usable. */
  async function labRequest(c: Context, src: { runId?: unknown; model?: unknown; trials?: unknown }): Promise<{ runId: string; model: string; trials: number } | Response> {
    if (typeof src.runId !== 'string' || !src.runId) return c.json({ error: 'runId is required' }, 400);
    if (!(await runVisible(src.runId))) return c.json({ error: `run '${src.runId}' not found` }, 404);
    const { models } = await opts.lab!.catalog();
    if (typeof src.model !== 'string' || !models.includes(src.model)) return c.json({ error: 'model must be one the lab offers' }, 400);
    const trials = src.trials === undefined || src.trials === '' ? 3 : Number(src.trials);
    if (!Number.isInteger(trials) || trials < 1 || trials > MAX_LAB_TRIALS) return c.json({ error: `trials must be an integer from 1 to ${MAX_LAB_TRIALS}` }, 400);
    return { runId: src.runId, model: src.model, trials };
  }
  app.get('/lab/plan', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const req = await labRequest(c, { runId: c.req.query('runId'), model: c.req.query('model'), trials: c.req.query('trials') });
    if (req instanceof Response) return req;
    try { return c.json(await opts.lab.plan(scopedStoreNow(), req)); }
    catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  // The organization's kept experiments, newest first — for its admins (the write permission: a record
  // can hold an edited prompt and the model's answers). `kind` is required; an experiment on a run
  // (explain, capsule) is listed by its run (`target`, required), best-form by agent or all of them.
  app.get('/lab/experiments', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!writable) return c.json({ items: [] });
    const kind = c.req.query('kind'), target = c.req.query('target');
    if (kind === undefined || !['explain', 'capsule', 'best-form', 'thread'].includes(kind)) return c.json({ error: 'kind must be explain, capsule, thread or best-form' }, 400);
    if (kind !== 'best-form' && !target) return c.json({ error: `an experiment on a run is listed by its run: ${kind} needs target (the run id)` }, 400);
    const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') ?? 20) || 20));
    const prefix = labExperimentPrefix(kind as LabKept['kind'], target);
    const stamp = (k: string) => k.slice(k.lastIndexOf(':') + 1);
    const rows = (await recordsOf(scopedStoreNow(), 'GET /lab/experiments').listRecords(LAB_EXPERIMENT_NS, prefix)).sort((a, b) => stamp(b.key).localeCompare(stamp(a.key))).slice(0, limit);
    const items = rows.map((x) => x.value).filter((x) => x && typeof x === 'object' && (x as { v?: unknown }).v === 1);
    return c.json({ items });
  });
  app.get('/lab/capsule', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const runId = c.req.query('runId');
    if (!runId) return c.json({ error: 'runId is required' }, 400);
    if (!(await runVisible(runId))) return c.json({ error: `run '${runId}' not found` }, 404);
    try { return c.json(await opts.lab.capsuleBase(scopedStoreNow(), { runId })); }
    catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  // A capsule play: the run's copy, changed, played again. The answers the person wrote for calls the
  // run never made come with every request and are kept nowhere — the audit names how many, not what.
  app.post('/lab/capsule', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    const req = await labRequest(c, body as { runId?: unknown; model?: unknown; trials?: unknown });
    if (req instanceof Response) return req;
    const { system, tools, history, memory, answers, overrides, expect } = body;
    if (memory !== undefined && typeof memory !== 'boolean') return c.json({ error: 'memory must be true or false' }, 400);
    if (system !== undefined && typeof system !== 'string') return c.json({ error: 'system must be a string' }, 400);
    if (history !== undefined && typeof history !== 'boolean') return c.json({ error: 'history must be true or false' }, 400);
    const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
    if (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => isObj(t) && typeof t.name === 'string' && t.name !== '' && typeof t.description === 'string' && (t.parameters === undefined || isObj(t.parameters)))))
      return c.json({ error: 'tools must be a list of { name, description, parameters? } (parameters a JSON Schema object)' }, 400);
    if (Array.isArray(tools) && new Set(tools.map((t) => (t as { name: string }).name)).size !== tools.length) return c.json({ error: 'tools must not name a tool twice' }, 400);
    if (expect !== undefined && !isExpectation(expect))
      return c.json({ error: 'expect must be { calls?: [{ toolName, args? }], forbidden?: [tool names], answerIncludes?: [text or [spellings]] }' }, 400);
    if (answers !== undefined && !isToolResults(answers)) return c.json({ error: 'answers must be a list of { toolName, args, output }' }, 400);
    if (overrides !== undefined && !isToolResults(overrides)) return c.json({ error: 'overrides must be a list of { toolName, args, output }' }, 400);
    const capsule: StudioLabCapsuleRequest = {
      ...req,
      ...(system !== undefined ? { system } : {}),
      ...(tools !== undefined ? { tools: tools as StudioLabCapsuleRequest['tools'] } : {}),
      ...(history !== undefined ? { history } : {}),
      ...(memory !== undefined ? { memory } : {}),
      ...(expect !== undefined ? { expect: expect as StudioLabExpectation } : {}),
      ...(answers !== undefined ? { answers: answers as StudioLabCapsuleRequest['answers'] } : {}),
      ...(overrides !== undefined ? { overrides: overrides as StudioLabCapsuleRequest['overrides'] } : {}),
    };
    await audit(c, 'lab.capsule', req.runId, {
      ...req, history: history ?? true, memory: memory ?? true, systemChanged: system !== undefined,
      ...(Array.isArray(tools) ? { tools: tools.map((t) => (t as { name: string }).name) } : {}),
      answers: Array.isArray(answers) ? answers.length : 0, expect: expect !== undefined,
      ...(Array.isArray(overrides) ? { overrides: [...new Set(overrides.map((o) => (o as { toolName: string }).toolName))] } : {}),
    });
    const { answers: given, overrides: put, ...asked } = capsule;
    return labResponse(c, (control) => opts.lab!.capsule(scopedStoreNow(), capsule, control), { kind: 'capsule', target: req.runId, request: { ...asked, answers: given?.length ?? 0, ...(put ? { overrides: put.length } : {}) } });
  });
  app.post('/lab/explain', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const req = await labRequest(c, parsedBody.value as { runId?: unknown; model?: unknown; trials?: unknown });
    if (req instanceof Response) return req;
    await audit(c, 'lab.explain', req.runId, req);
    return labResponse(c, (control) => opts.lab!.explain(scopedStoreNow(), req, control), { kind: 'explain', target: req.runId, request: req });
  });

  // A thread's diagnosis. The plan reads the thread's runs through `reader` and calls no model ('runs:read');
  // a turn whose run the caller cannot see is not in it, and a thread with none is not found. The
  // diagnosis plays a turn many times: 'write', validated, audited (what was asked, never what was
  // written: the expectation, a corrected working memory and the results the person typed are not in
  // the audit), its result kept under the run like the capsule's.
  const MAX_DIAGNOSIS_TRIALS = 100;
  const MAX_ELIMINATION_TRIALS = 5;
  /** Parts a diagnosis may correct, and the longest text one may be given. */
  const MAX_CORRECTIONS = 20, MAX_CORRECTION_CHARS = 20_000;
  const intIn = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : undefined; };
  // A JSON body says a number as a number: "5" is refused there, as a query string's "5" is not.
  const bodyInt = (v: unknown, lo: number, hi: number) => (typeof v === 'number' ? intIn(v, lo, hi) : undefined);
  app.get('/lab/thread-plan', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const threadId = c.req.query('threadId');
    if (!threadId) return c.json({ error: 'threadId is required' }, 400);
    const { models } = await opts.lab.catalog();
    const model = c.req.query('model');
    if (typeof model !== 'string' || !models.includes(model)) return c.json({ error: 'model must be one the lab offers' }, 400);
    const q = (k: string) => { const v = c.req.query(k); return v === undefined || v === '' ? undefined : v; };
    const trials = q('trials') === undefined ? undefined : intIn(q('trials'), 1, MAX_DIAGNOSIS_TRIALS);
    if (q('trials') !== undefined && trials === undefined) return c.json({ error: `trials must be an integer from 1 to ${MAX_DIAGNOSIS_TRIALS}` }, 400);
    const offset = q('offset') === undefined ? undefined : intIn(q('offset'), 0, Number.MAX_SAFE_INTEGER);
    if (q('offset') !== undefined && offset === undefined) return c.json({ error: 'offset must be a non-negative integer' }, 400);
    const limit = q('limit') === undefined ? undefined : intIn(q('limit'), 1, 50);
    if (q('limit') !== undefined && limit === undefined) return c.json({ error: 'limit must be an integer from 1 to 50' }, 400);
    let expect: unknown;
    if (q('expect') !== undefined) {
      try { expect = JSON.parse(q('expect')!); } catch { expect = null; }
      if (!isExpectation(expect)) return c.json({ error: 'expect must be a JSON { calls?, forbidden?, answerIncludes? }' }, 400);
    }
    const overrideNames = (q('overrides') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const correctionNames = (q('corrections') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const hypotheses = {
      ...(q('wm') === '1' ? { workingMemory: true } : {}), ...(overrideNames.length ? { overrides: overrideNames } : {}),
      ...(correctionNames.length ? { corrections: correctionNames } : {}), ...(q('suggest') === '1' ? { suggest: true } : {}), ...(q('guess') === '1' ? { guess: true } : {}),
    };
    try {
      const plan = await opts.lab.threadPlan(scopedStoreNow(), {
        threadId, model, ...(trials !== undefined ? { trials } : {}), ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}),
        ...(expect !== undefined ? { expect: expect as StudioLabExpectation } : {}),
        ...(Object.keys(hypotheses).length ? { hypotheses } : {}),
      });
      const turns: typeof plan.turns = [];
      for (const t of plan.turns) if (await runVisible(t.runId)) turns.push(t);
      if (plan.total === 0 || turns.length === 0 && (offset ?? 0) === 0) return c.json({ error: `thread '${threadId}' not found` }, 404);
      return c.json({ ...plan, turns });
    } catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.post('/lab/thread', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    if (typeof body.runId !== 'string' || !body.runId) return c.json({ error: 'runId is required' }, 400);
    if (!(await runVisible(body.runId))) return c.json({ error: `run '${body.runId}' not found` }, 404);
    const { models } = await opts.lab.catalog();
    if (typeof body.model !== 'string' || !models.includes(body.model)) return c.json({ error: 'model must be one the lab offers' }, 400);
    if (body.expect === undefined) return c.json({ error: 'expect is required: what a right answer does — without it nothing can be diagnosed' }, 400);
    if (!isExpectation(body.expect) || Object.keys(body.expect as object).length === 0) return c.json({ error: 'expect must be { calls?: [{ toolName, args? }], forbidden?: [tool names], answerIncludes?: [text or [spellings]] }, not empty' }, 400);
    const trials = body.trials === undefined ? undefined : bodyInt(body.trials, 1, MAX_DIAGNOSIS_TRIALS);
    if (body.trials !== undefined && trials === undefined) return c.json({ error: `trials must be an integer from 1 to ${MAX_DIAGNOSIS_TRIALS}` }, 400);
    const eliminationTrials = body.eliminationTrials === undefined ? undefined : bodyInt(body.eliminationTrials, 1, MAX_ELIMINATION_TRIALS);
    if (body.eliminationTrials !== undefined && eliminationTrials === undefined) return c.json({ error: `eliminationTrials must be an integer from 1 to ${MAX_ELIMINATION_TRIALS}` }, 400);
    const topK = body.topK === undefined ? undefined : bodyInt(body.topK, 1, 5);
    if (body.topK !== undefined && topK === undefined) return c.json({ error: 'topK must be an integer from 1 to 5' }, 400);
    if (body.workingMemory !== undefined && typeof body.workingMemory !== 'string') return c.json({ error: 'workingMemory must be a string' }, 400);
    if (body.overrides !== undefined && !isToolResults(body.overrides)) return c.json({ error: 'overrides must be a list of { toolName, args, output }' }, 400);
    if (body.answers !== undefined && !isToolResults(body.answers)) return c.json({ error: 'answers must be a list of { toolName, args, output }' }, 400);
    if (body.suggest !== undefined && typeof body.suggest !== 'boolean') return c.json({ error: 'suggest must be true or false' }, 400);
    if (body.guess !== undefined && typeof body.guess !== 'boolean') return c.json({ error: 'guess must be true or false' }, 400);
    const corrections = body.corrections as Record<string, unknown> | undefined;
    if (corrections !== undefined && (typeof corrections !== 'object' || corrections === null || Array.isArray(corrections)
      || Object.keys(corrections).length > MAX_CORRECTIONS || Object.values(corrections).some((v) => typeof v !== 'string' || v.length > MAX_CORRECTION_CHARS))) {
      return c.json({ error: `corrections must be { "<part id>": "<what it should have said>" }, at most ${MAX_CORRECTIONS} parts of at most ${MAX_CORRECTION_CHARS} characters` }, 400);
    }
    const overrides = body.overrides as StudioLabThreadRequest['overrides'];
    const answers = body.answers as StudioLabThreadRequest['answers'];
    const req: StudioLabThreadRequest = {
      runId: body.runId, model: body.model, expect: body.expect as StudioLabExpectation,
      ...(trials !== undefined ? { trials } : {}), ...(eliminationTrials !== undefined ? { eliminationTrials } : {}), ...(topK !== undefined ? { topK } : {}),
      ...(body.workingMemory !== undefined ? { workingMemory: body.workingMemory as string } : {}),
      ...(overrides?.length ? { overrides } : {}), ...(answers?.length ? { answers } : {}),
      ...(corrections && Object.keys(corrections).length ? { corrections: corrections as Record<string, string> } : {}),
      ...(body.suggest === true ? { suggest: true } : {}),
      ...(body.guess === true ? { guess: true } : {}),
    };
    // The arms the person asked for by name; the suspects are chosen by the elimination, after this line.
    // A correction is named by its part, never its text.
    const arms = ['baseline', `suspects:top-${topK ?? 3}`, 'absences', ...(req.workingMemory !== undefined ? ['wm-replace'] : []), ...[...new Set((overrides ?? []).map((o) => o.toolName))].map((t) => `override:${t}`),
      ...Object.keys(req.corrections ?? {}).map((id) => `correct:${id}`), ...(req.suggest ? ['suggested corrections'] : []), ...(req.guess ? ['guessed parts first'] : [])];
    await audit(c, 'lab.thread', req.runId, { runId: req.runId, model: req.model, trials: trials ?? 'planned', eliminationTrials: eliminationTrials ?? 2, arms, answers: answers?.length ?? 0 });
    const { overrides: put, answers: given, corrections: wrote, ...asked } = req;
    return labResponse(c, (control) => opts.lab!.thread(scopedStoreNow(), req, control), {
      kind: 'thread', target: req.runId, request: { ...asked, overrides: put?.length ?? 0, answers: given?.length ?? 0, ...(wrote ? { corrections: Object.keys(wrote) } : {}) },
    });
  });

  // An agent's kept scenarios. Each is a copy of a conversation, so every route takes 'write' (the
  // experiments' permission); keeping one writes through this request's org-scoped view, under the
  // person whose conversation it copies (their erasure takes it). Audited by title and run, never content.
  const SCENARIOS_OFF = { error: "this lab does not keep scenarios (its host's lab has no saveScenario)" };
  const MAX_SCENARIO_TITLE = 200;
  app.get('/lab/saved-scenarios', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.savedScenarios) return c.json(SCENARIOS_OFF, 501);
    const agent = c.req.query('agent');
    if (!agent) return c.json({ error: 'agent is required' }, 400);
    if (!writable) return c.json({ items: [] });
    return c.json({ items: await opts.lab.savedScenarios(scopedStoreNow(), agent) });
  });
  app.post('/lab/saved-scenarios', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.saveScenario) return c.json(SCENARIOS_OFF, 501);
    if (!writable) return c.json({ error: 'scenarios need a writable journal' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    if (typeof body.runId !== 'string' || !body.runId) return c.json({ error: 'runId is required' }, 400);
    if (!(await runVisible(body.runId))) return c.json({ error: `run '${body.runId}' not found` }, 404);
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > MAX_SCENARIO_TITLE) return c.json({ error: `title must be text of 1 to ${MAX_SCENARIO_TITLE} characters` }, 400);
    if (!isExpectation(body.expect) || Object.keys(body.expect as object).length === 0) return c.json({ error: 'expect is required: what a right answer does' }, 400);
    if (body.overrides !== undefined && !isToolResults(body.overrides)) return c.json({ error: 'overrides must be a list of { toolName, args, output }' }, 400);
    if (body.answers !== undefined && !isToolResults(body.answers)) return c.json({ error: 'answers must be a list of { toolName, args, output }' }, 400);
    if (body.system !== undefined && typeof body.system !== 'string') return c.json({ error: 'system must be a string' }, 400);
    const req: StudioLabSaveScenarioRequest = {
      runId: body.runId, title: body.title, expect: body.expect as StudioLabExpectation,
      ...(body.overrides ? { overrides: body.overrides as StudioLabSaveScenarioRequest['overrides'] } : {}),
      ...(body.answers ? { answers: body.answers as StudioLabSaveScenarioRequest['answers'] } : {}),
      ...(body.system !== undefined ? { system: body.system as string } : {}),
    };
    try {
      const s = await opts.lab.saveScenario(scopedStoreNow(), req, actorOf(c));
      await audit(c, 'lab.scenario-save', s.agent, { runId: req.runId, scenario: s.id, title: req.title });
      return c.json(s, 201);
    } catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.patch('/lab/saved-scenarios/:agent/:id', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.updateScenario) return c.json(SCENARIOS_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim() || body.title.length > MAX_SCENARIO_TITLE)) return c.json({ error: `title must be text of 1 to ${MAX_SCENARIO_TITLE} characters` }, 400);
    if (body.expect !== undefined && (!isExpectation(body.expect) || Object.keys(body.expect as object).length === 0)) return c.json({ error: 'expect must be what a right answer does, not empty' }, 400);
    if (body.results !== undefined && !isToolResults(body.results)) return c.json({ error: 'results must be a list of { toolName, args, output }' }, 400);
    if (body.answers !== undefined && !isToolResults(body.answers)) return c.json({ error: 'answers must be a list of { toolName, args, output }' }, 400);
    const edit = {
      ...(body.title !== undefined ? { title: body.title as string } : {}), ...(body.expect !== undefined ? { expect: body.expect as StudioLabExpectation } : {}),
      ...(body.results !== undefined ? { results: body.results as Array<{ toolName: string; args: unknown; output: unknown }> } : {}),
      ...(body.answers !== undefined ? { answers: body.answers as Array<{ toolName: string; args: unknown; output: unknown }> } : {}),
    };
    if (Object.keys(edit).length === 0) return c.json({ error: 'nothing to change: title, expect, results or answers' }, 400);
    const agent = c.req.param('agent'), id = c.req.param('id');
    try {
      const s = await opts.lab.updateScenario(scopedStoreNow(), agent, id, edit);
      if (s === undefined) return c.json({ error: `no scenario '${id}' for agent '${agent}'` }, 404);
      await audit(c, 'lab.scenario-edit', agent, { scenario: id, changed: Object.keys(edit) });
      return c.json(s);
    } catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.delete('/lab/saved-scenarios/:agent/:id', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.deleteScenario) return c.json(SCENARIOS_OFF, 501);
    const agent = c.req.param('agent'), id = c.req.param('id');
    if (!(await opts.lab.deleteScenario(scopedStoreNow(), agent, id))) return c.json({ error: `no scenario '${id}' for agent '${agent}'` }, 404);
    await audit(c, 'lab.scenario-delete', agent, { scenario: id });
    return c.json({ deleted: id });
  });
  app.post('/lab/saved-scenarios/run', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.runScenarios) return c.json(SCENARIOS_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    if (typeof body.agent !== 'string' || !body.agent) return c.json({ error: 'agent is required' }, 400);
    const { models } = await opts.lab.catalog();
    if (typeof body.model !== 'string' || !models.includes(body.model)) return c.json({ error: 'model must be one the lab offers' }, 400);
    const trials = body.trials === undefined ? 3 : bodyInt(body.trials, 1, MAX_LAB_TRIALS);
    if (trials === undefined) return c.json({ error: `trials must be an integer from 1 to ${MAX_LAB_TRIALS}` }, 400);
    if (body.ids !== undefined && !(Array.isArray(body.ids) && body.ids.every((x) => typeof x === 'string'))) return c.json({ error: 'ids must be a list of scenario ids' }, 400);
    const req = { agent: body.agent, model: body.model, trials, ...(Array.isArray(body.ids) && body.ids.length ? { ids: body.ids as string[] } : {}) };
    await audit(c, 'lab.scenario-run', req.agent, { model: req.model, trials, ids: req.ids?.length ?? 'all' });
    // Not kept: a play's failures quote the calls it made, and those carry the people's data — a record at
    // the organization's level would outlive their erasure. The scenarios themselves are what is kept.
    return labResponse(c, (control) => opts.lab!.runScenarios!(scopedStoreNow(), req, control), null);
  });

  // The playground: an agent written on the page, talked to and measured. The definition and the
  // conversation come with every request and are kept nowhere; a play calls a model, so it takes 'write'
  // and is audited by how many tools and messages, never what they say.
  const PLAYGROUND_OFF = { error: "this lab has no playground (its host's lab has no play)" };
  const MAX_PLAYGROUND_TOOLS = 30, MAX_PLAYGROUND_MESSAGES = 200;
  /** A playground definition checked by shape (the lab checks names and schemas). */
  const isPlaygroundAgent = (x: unknown): x is StudioPlaygroundAgent => {
    if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
    const a = x as Record<string, unknown>;
    return typeof a.system === 'string' && Array.isArray(a.tools) && a.tools.length <= MAX_PLAYGROUND_TOOLS && a.tools.every((t) => {
      if (typeof t !== 'object' || t === null) return false;
      const o = t as Record<string, unknown>;
      return typeof o.name === 'string' && typeof o.description === 'string' && typeof o.parameters === 'object' && o.parameters !== null
        && (o.answers === undefined || (Array.isArray(o.answers) && o.answers.every((r) => typeof r === 'object' && r !== null && 'args' in r && 'output' in r)))
        && (o.otherwise === undefined || (typeof o.otherwise === 'object' && o.otherwise !== null && 'output' in o.otherwise));
    });
  };
  const isConversation = (x: unknown): x is unknown[] => Array.isArray(x) && x.length > 0 && x.length <= MAX_PLAYGROUND_MESSAGES
    && x.every((m) => typeof m === 'object' && m !== null && ['user', 'assistant', 'tool'].includes((m as { role?: unknown }).role as string) && 'content' in m)
    && (x.at(-1) as { role?: unknown }).role === 'user';
  /** The model, agent and conversation of a playground request, checked; a Response when not usable. */
  async function playgroundRequest(c: Context, body: Record<string, unknown>) {
    const { models } = await opts.lab!.catalog();
    if (typeof body.model !== 'string' || !models.includes(body.model)) return c.json({ error: 'model must be one the lab offers' }, 400);
    if (!isPlaygroundAgent(body.agent)) return c.json({ error: `agent must be { system, tools: [{ name, description, parameters, answers?, otherwise? }] }, at most ${MAX_PLAYGROUND_TOOLS} tools` }, 400);
    if (!isConversation(body.messages)) return c.json({ error: `messages must be 1 to ${MAX_PLAYGROUND_MESSAGES} messages ({ role, content }) ending with the user's` }, 400);
    return { model: body.model, agent: body.agent, messages: body.messages };
  }
  app.get('/lab/playground/base', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.playgroundBase) return c.json(PLAYGROUND_OFF, 501);
    const agent = c.req.query('agent');
    if (!agent) return c.json({ error: 'agent is required' }, 400);
    try { return c.json(await opts.lab.playgroundBase(agent)); }
    catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.post('/lab/playground/play', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.play) return c.json(PLAYGROUND_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const req = await playgroundRequest(c, parsedBody.value as Record<string, unknown>);
    if (req instanceof Response) return req;
    await audit(c, 'lab.playground', 'play', { model: req.model, tools: req.agent.tools.length, messages: req.messages.length });
    try { return c.json(await opts.lab.play(req)); }
    catch (e) { const status = labErrorStatus(e); if (status !== 500) return c.json(labRefusal(e as Error), status); throw e; }
  });
  app.post('/lab/playground/measure', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.measure) return c.json(PLAYGROUND_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    const req = await playgroundRequest(c, body);
    if (req instanceof Response) return req;
    if (!isExpectation(body.expect) || Object.keys(body.expect as object).length === 0) return c.json({ error: 'expect is required: what a right answer does' }, 400);
    const trials = body.trials === undefined ? 5 : bodyInt(body.trials, 1, MAX_LAB_TRIALS);
    if (trials === undefined) return c.json({ error: `trials must be an integer from 1 to ${MAX_LAB_TRIALS}` }, 400);
    if (body.compareTo !== undefined && !isPlaygroundAgent(body.compareTo)) return c.json({ error: 'compareTo must be an agent like `agent`' }, 400);
    const full = { ...req, expect: body.expect as StudioLabExpectation, trials, ...(body.compareTo ? { compareTo: body.compareTo as StudioPlaygroundAgent } : {}) };
    await audit(c, 'lab.playground', 'measure', { model: req.model, tools: req.agent.tools.length, messages: req.messages.length, trials, compared: !!full.compareTo });
    // Not kept: the definition and the conversation are the page's.
    return labResponse(c, (control) => opts.lab!.measure!(full, control), null);
  });
  app.post('/lab/playground/scenario', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.savePlaygroundScenario) return c.json(SCENARIOS_OFF, 501);
    if (!writable) return c.json({ error: 'scenarios need a writable journal' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    if (typeof body.agent !== 'string' || !body.agent) return c.json({ error: "agent is required: the playground agent's name, the scenario is kept under it" }, 400);
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > MAX_SCENARIO_TITLE) return c.json({ error: `title must be text of 1 to ${MAX_SCENARIO_TITLE} characters` }, 400);
    if (!isPlaygroundAgent(body.definition)) return c.json({ error: 'definition must be the playground agent' }, 400);
    if (!isConversation(body.messages)) return c.json({ error: "messages must be the conversation, ending with the user's message" }, 400);
    if (!isExpectation(body.expect) || Object.keys(body.expect as object).length === 0) return c.json({ error: 'expect is required: what a right answer does' }, 400);
    try {
      const s = await opts.lab.savePlaygroundScenario(scopedStoreNow(), { agent: body.agent, title: body.title, definition: body.definition, messages: body.messages, expect: body.expect as StudioLabExpectation }, actorOf(c));
      await audit(c, 'lab.scenario-save', s.agent, { from: 'playground', scenario: s.id, title: body.title });
      return c.json(s, 201);
    } catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });

  app.post('/lab/playground/scenarios/run', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.runPlaygroundScenarios) return c.json(PLAYGROUND_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    if (typeof body.agent !== 'string' || !body.agent) return c.json({ error: "agent is required: the playground agent's name" }, 400);
    if (!isPlaygroundAgent(body.definition)) return c.json({ error: 'definition must be the playground agent' }, 400);
    const { models } = await opts.lab.catalog();
    if (typeof body.model !== 'string' || !models.includes(body.model)) return c.json({ error: 'model must be one the lab offers' }, 400);
    const trials = body.trials === undefined ? 3 : bodyInt(body.trials, 1, MAX_LAB_TRIALS);
    if (trials === undefined) return c.json({ error: `trials must be an integer from 1 to ${MAX_LAB_TRIALS}` }, 400);
    if (body.ids !== undefined && !(Array.isArray(body.ids) && body.ids.every((x) => typeof x === 'string'))) return c.json({ error: 'ids must be a list of scenario ids' }, 400);
    const req = { agent: body.agent, definition: body.definition, model: body.model, trials, ...(Array.isArray(body.ids) && body.ids.length ? { ids: body.ids as string[] } : {}) };
    await audit(c, 'lab.scenario-run', req.agent, { from: 'playground', model: req.model, trials, tools: req.definition.tools.length, ids: req.ids?.length ?? 'all' });
    // Not kept, as a play of the agent's scenarios is not: its failures quote the calls made.
    return labResponse(c, (control) => opts.lab!.runPlaygroundScenarios!(scopedStoreNow(), req, control), null);
  });

  // A new agent's best form: built from the agent's code and a scenario set with fake tools — no journal
  // is read, so these routes are the same for every organization. Trying the forms calls a model many
  // times: 'write', validated, audited.
  const MAX_FORM_TRIALS = 5;
  /** The agent, model, trials and scenarios of a best-form request, checked; a Response when not usable. */
  const MAX_FORM_TOOLS = 5;
  /** The agent, model, trials, scenarios and tools of a best-form request, checked; a Response when not usable. */
  async function formRequest(c: Context, src: { agent?: unknown; model?: unknown; trials?: unknown; scenarios?: unknown; withoutTools?: unknown; addTools?: unknown }, needModel: boolean) {
    const { agents, models } = await opts.lab!.catalog();
    if (typeof src.agent !== 'string' || !agents.includes(src.agent)) return c.json({ error: 'agent must be one the lab offers' }, 400);
    if (needModel && (typeof src.model !== 'string' || !models.includes(src.model))) return c.json({ error: 'model must be one the lab offers' }, 400);
    const trials = src.trials === undefined || src.trials === '' ? 2 : Number(src.trials);
    if (!Number.isInteger(trials) || trials < 1 || trials > MAX_FORM_TRIALS) return c.json({ error: `trials must be an integer from 1 to ${MAX_FORM_TRIALS}` }, 400);
    const list = (x: unknown) => (typeof x === 'string' ? x.split(',').filter(Boolean) : x === undefined ? [] : x);
    const scenarios = list(src.scenarios);
    if (!Array.isArray(scenarios) || scenarios.some((x) => typeof x !== 'string')) return c.json({ error: 'scenarios must be a list of scenario ids' }, 400);
    const withoutTools = list(src.withoutTools);
    if (!Array.isArray(withoutTools) || withoutTools.some((x) => typeof x !== 'string') || withoutTools.length > MAX_FORM_TOOLS) return c.json({ error: `withoutTools must be a list of at most ${MAX_FORM_TOOLS} tool names` }, 400);
    // On the plan (a GET) the added tools come as JSON in the query.
    let addTools: unknown = src.addTools;
    if (typeof addTools === 'string') { try { addTools = JSON.parse(addTools); } catch { return c.json({ error: 'addTools must be JSON' }, 400); } }
    const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
    if (addTools !== undefined && !(Array.isArray(addTools) && addTools.length <= MAX_FORM_TOOLS && addTools.every((t) => isObj(t) && typeof t.name === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(t.name) && typeof t.description === 'string' && isObj(t.parameters) && 'output' in t)))
      return c.json({ error: `addTools must be a list of at most ${MAX_FORM_TOOLS} { name, description, parameters (a JSON Schema object), output }` }, 400);
    return {
      agent: src.agent, model: src.model as string, trials, scenarios: scenarios as string[],
      ...(withoutTools.length ? { withoutTools: withoutTools as string[] } : {}),
      ...(Array.isArray(addTools) && addTools.length ? { addTools: addTools as NonNullable<StudioLabFormRequest['addTools']> } : {}),
    };
  }
  app.get('/lab/scenarios', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const req = await formRequest(c, { agent: c.req.query('agent') }, false);
    if (req instanceof Response) return req;
    return c.json({ items: await opts.lab.scenarios(req.agent) });
  });
  app.get('/lab/form-plan', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const req = await formRequest(c, { agent: c.req.query('agent'), trials: c.req.query('trials'), scenarios: c.req.query('scenarios'), withoutTools: c.req.query('withoutTools'), addTools: c.req.query('addTools') }, false);
    if (req instanceof Response) return req;
    const { model: _, ...plan } = req;
    try { return c.json(await opts.lab.formPlan(plan)); }
    catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.post('/lab/best-form', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const req = await formRequest(c, parsedBody.value as Record<string, unknown>, true);
    if (req instanceof Response) return req;
    await audit(c, 'lab.best-form', req.agent, { ...req, ...(req.addTools ? { addTools: req.addTools.map((t) => t.name) } : {}) });
    return labResponse(c, (control) => opts.lab!.bestForm(req, control), { kind: 'best-form', target: req.agent, request: req });
  });

  // "Would removing this section change what the agent does?" and "which words decided it?" — on a run,
  // through `reader`. The plans call no model ('runs:read'). The checks call one many times ('write'),
  // validated and audited; neither is kept: a prune's prompts and a word's text are the person's own words.
  const MAX_PRUNE_PROMPTS = 10, MAX_PROMPT_CHARS = 4_000, MAX_PRUNE_TRIALS = 45, MAX_WORDS = 10, MAX_WORD_CHARS = 500, MAX_SAMPLES = 20;
  const LAB_PART_OFF = (what: string) => ({ error: `this lab does not offer ${what}` });
  /** A whole number in [1, max], or the default when absent; a Response when not. */
  function whole(c: Context, x: unknown, name: string, fallback: number, max: number): number | Response {
    const n = x === undefined || x === '' ? fallback : Number(x);
    return Number.isInteger(n) && n >= 1 && n <= max ? n : c.json({ error: `${name} must be an integer from 1 to ${max}` }, 400);
  }
  function wordsOk(x: unknown): x is string[] {
    return Array.isArray(x) && x.length >= 1 && x.length <= MAX_WORDS && x.every((w) => typeof w === 'string' && w.trim() !== '' && w.length <= MAX_WORD_CHARS);
  }
  app.get('/lab/prune-plan', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.prunePlan) return c.json(LAB_PART_OFF('removing a section'), 501);
    const req = await labRequest(c, { runId: c.req.query('runId'), model: c.req.query('model') });
    if (req instanceof Response) return req;
    const prompts = whole(c, c.req.query('prompts'), 'prompts', 1, MAX_PRUNE_PROMPTS); if (prompts instanceof Response) return prompts;
    const trials = whole(c, c.req.query('trials'), 'trials', 10, MAX_PRUNE_TRIALS); if (trials instanceof Response) return trials;
    try { return c.json(await opts.lab.prunePlan(scopedStoreNow(), { runId: req.runId, model: req.model, prompts, trials, control: c.req.query('control') === '1' })); }
    catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.post('/lab/prune', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.prune) return c.json(LAB_PART_OFF('removing a section'), 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    const req = await labRequest(c, { runId: body.runId, model: body.model });
    if (req instanceof Response) return req;
    const trials = whole(c, body.trials, 'trials', 10, MAX_PRUNE_TRIALS); if (trials instanceof Response) return trials;
    const { remove, control, prompts, answers, otherwise } = body;
    if (typeof remove !== 'string' || !remove) return c.json({ error: 'remove must name a section' }, 400);
    if (control !== undefined && (typeof control !== 'string' || !control || control === remove)) return c.json({ error: 'control must name another section' }, 400);
    if (!(Array.isArray(prompts) && prompts.length >= 1 && prompts.length <= MAX_PRUNE_PROMPTS && prompts.every((p) => typeof p === 'string' && p.trim() !== '' && p.length <= MAX_PROMPT_CHARS)))
      return c.json({ error: `prompts must be 1 to ${MAX_PRUNE_PROMPTS} messages of at most ${MAX_PROMPT_CHARS} characters` }, 400);
    if (answers !== undefined && !isToolResults(answers)) return c.json({ error: 'answers must be a list of { toolName, args, output }' }, 400);
    if (otherwise !== undefined && (typeof otherwise !== 'object' || otherwise === null || Array.isArray(otherwise))) return c.json({ error: 'otherwise must be an object of tool name → output' }, 400);
    const prune: StudioLabPruneRequest = {
      runId: req.runId, model: req.model, remove, prompts: prompts as string[], trials,
      ...(control !== undefined ? { control: control as string } : {}),
      ...(answers !== undefined ? { answers: answers as StudioLabPruneRequest['answers'] } : {}),
      ...(otherwise !== undefined ? { otherwise: otherwise as Record<string, unknown> } : {}),
    };
    await audit(c, 'lab.prune', req.runId, { runId: req.runId, model: req.model, remove, control: control ?? null, prompts: prune.prompts.length, trials, answers: Array.isArray(answers) ? answers.length : 0 });
    return labResponse(c, (ctl) => opts.lab!.prune!(scopedStoreNow(), prune, ctl), null);
  });
  app.get('/lab/words-plan', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.wordsPlan) return c.json(LAB_PART_OFF('which words decided'), 501);
    const req = await labRequest(c, { runId: c.req.query('runId'), model: c.req.query('model') });
    if (req instanceof Response) return req;
    const samples = whole(c, c.req.query('samples'), 'samples', 5, MAX_SAMPLES); if (samples instanceof Response) return samples;
    let words: unknown;
    const raw = c.req.query('words');
    if (raw !== undefined && raw !== '') { try { words = JSON.parse(raw); } catch { return c.json({ error: 'words must be JSON' }, 400); } if (!wordsOk(words)) return c.json({ error: `words must be 1 to ${MAX_WORDS} groups of at most ${MAX_WORD_CHARS} characters` }, 400); }
    try { return c.json(await opts.lab.wordsPlan(scopedStoreNow(), { runId: req.runId, model: req.model, samples, ...(words ? { words: words as string[] } : {}) })); }
    catch (e) { if (e instanceof RangeError) return c.json(labRefusal(e), 422); throw e; }
  });
  app.post('/lab/words', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!opts.lab) return c.json(LAB_OFF, 501);
    if (!opts.lab.words) return c.json(LAB_PART_OFF('which words decided'), 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Record<string, unknown>;
    const req = await labRequest(c, { runId: body.runId, model: body.model });
    if (req instanceof Response) return req;
    const samples = whole(c, body.samples, 'samples', 5, MAX_SAMPLES); if (samples instanceof Response) return samples;
    if (typeof body.tool !== 'string' || !body.tool) return c.json({ error: 'tool must name the tool whose choice is explained' }, 400);
    if (!wordsOk(body.words)) return c.json({ error: `words must be 1 to ${MAX_WORDS} groups of at most ${MAX_WORD_CHARS} characters` }, 400);
    const words = { runId: req.runId, model: req.model, tool: body.tool, words: body.words, samples };
    // The words are the person's message: the audit says how many, not which.
    await audit(c, 'lab.words', req.runId, { runId: req.runId, model: req.model, tool: body.tool, words: body.words.length, samples });
    return labResponse(c, (ctl) => opts.lab!.words!(scopedStoreNow(), words, ctl), null);
  });

  // Retention sweep: PERMANENTLY clean up old runs per the policy (or the request body).
  app.post('/retention/sweep', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    // Root-level management: the sweep scans runs across ALL orgs (org-unscoped) → a bound identity could
    // otherwise also delete other orgs' data. Only an unbound operator can do this.
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot run a retention sweep (operator required)'); if (denied) return denied; }
    if (!writable) {
      return c.json({ error: 'retention requires a store (the host gave Studio no store)' }, 501);
    }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { olderThanMs?: number; keepSuspended?: boolean; keepUnfinished?: boolean; auditOlderThanMs?: number; suspendedTtlMs?: number; tombstoneTtlMs?: number };
    // A name this sweep does not take (the removed `tombstones` among them) is refused by name, not ignored.
    try { refuseUnknownNames('POST /retention/sweep', body, RETENTION_NAMES); assertTombstoneTtl(body.tombstoneTtlMs, 'POST /retention/sweep'); } catch (e) { return c.json({ error: String((e as Error).message) }, 400); }
    const olderThanMs = body.olderThanMs ?? opts.retention?.olderThanMs;
    if (olderThanMs == null) return c.json({ error: 'olderThanMs is required (body or the retention option)' }, 400);
    const keepSuspended = body.keepSuspended ?? opts.retention?.keepSuspended ?? true;
    const keepUnfinished = body.keepUnfinished ?? opts.retention?.keepUnfinished ?? true;
    // `suspendedTtlMs` motorda VARDI ama bu uç onu `sweepRuns`'a hiç geçirmiyordu: kurulu ama
    // ulaşılamaz bir katman. `keepSuspended` varsayılan olarak açık olduğu için cevapsız kalan her
    // askı ölümsüzdü — ve askıdaki `args` kişisel veri taşıyor. TTL, "kimse onaylamaya gelmeyecek"
    // hâlinin tek çıkışı. Silinen her koşum mezar taşı bırakır (geç gelen bir retry sessizce yeniden koşmasın);
    // `tombstoneTtlMs` onların AÇIK ömrü: verilmezse süresiz kalırlar.
    const suspendedTtlMs = body.suspendedTtlMs ?? opts.retention?.suspendedTtlMs;
    const tombstoneTtlMs = body.tombstoneTtlMs ?? opts.retention?.tombstoneTtlMs;
    // `rawReader`: the sweep is defined over every organization's runs (see the platform-admin check above).
    const result = await sweepRuns(rawReader as any, {
      olderThanMs, keepSuspended, keepUnfinished,
      ...(suspendedTtlMs != null ? { suspendedTtlMs } : {}),
      ...(tombstoneTtlMs != null ? { tombstoneTtlMs } : {}),
    });
    // The audit log is swept only when a retention period was chosen for it, and against the ROOT
    // journal because that is where it lives (see the audit endpoint). The record written just below
    // is newer than any cutoff, so a sweep never erases the evidence of itself.
    const auditOlderThanMs = body.auditOlderThanMs ?? opts.retention?.auditOlderThanMs;
    const auditSwept = auditOlderThanMs == null
      ? undefined
      : await sweepLog(rawReader as unknown as Journal, '__audit__', { olderThanMs: auditOlderThanMs });
    await audit(c, 'retention.sweep', 'runs', {
      olderThanMs, keepSuspended, keepUnfinished,
      scanned: result.scanned, purged: result.purged.length,
      keptSuspended: result.keptSuspended, keptUnfinished: result.keptUnfinished, keptNoTs: result.keptNoTs,
      ...(auditSwept ? { auditOlderThanMs, auditDeleted: auditSwept.deleted, auditScanned: auditSwept.scanned } : {}),
    });
    return c.json({ ok: true, ...result, purged: result.purged.slice(0, 100), waitingRuns: result.waitingRuns.slice(0, 100), unfinishedRuns: result.unfinishedRuns.slice(0, 100), ...(auditSwept ? { audit: auditSwept } : {}) });
  });

  // Thread state that belongs to no thread the memory port knows — and therefore to no erasure
  // request either, because `purgeResource` reaches threads through their owner and these have none.
  // A run with no `resourceId` leaves exactly this.
  //
  // READ ONLY, and that is the whole reason this endpoint exists. `sweepThreads` reports the same
  // list but PURGES as it goes, so a panel that wanted to show the number could only get it by
  // deleting data. A count nobody can read without a delete is not visible in any useful sense.
  //
  // No `requirePlatformAdmin` here, unlike the sweep above: that one scans runs across every org and
  // DELETES, so a bound identity could reach another tenant's data. This one only reads, and it reads
  // through the store-made view of the request's scope (`scopedStoreNow()`: an organization's `withOrg` view, the
  // root's `withRootScope` view), so an org-bound caller sees its own scope and nothing else. The report reads the
  // store's threads and thread-scope rows through the view's port: the bridge `rw` carries no port, and handed that
  // the scan was refused on every store.
  app.get('/retention/orphans', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const view = scopedStoreNow() as unknown as Partial<Journal>;
    if (!writable) {
      return c.json({ error: 'listing orphaned thread state requires a store (the host gave Studio no store)' }, 501);
    }
    // A failed scan must not read as `count: 0`. This endpoint exists to say "nothing can reach this
    // data" — and "the read failed" answering with the same number as "there is none" is the exact
    // ambiguity the field was added to remove.
    let report: Awaited<ReturnType<typeof listOrphanThreadState>>;
    try {
      report = await listOrphanThreadState(view as Journal);
    } catch (err) {
      return c.json({ error: `could not scan thread state: ${(err as Error)?.message ?? 'unknown'}` }, 500);
    }
    return c.json({
      count: report.threadIds.length,
      threadIds: report.threadIds.slice(0, 200),
      // Reported separately, never summed into `count`: one is state whose owner is gone, the other
      // is state this build cannot even parse. A single number covering both is actionable for
      // neither.
      unrecognisedKeys: report.unrecognisedKeys.slice(0, 200),
    });
  });

  // ── Guard/policy editor: rules live in the store (`registry:policy`), policyGuard reads them live ──────────
  app.get('/policy', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ policy: null });
    return c.json({ policy: (await readPolicy(storeJournalNow())) ?? null });
  });

  app.put('/policy', async (c) => {
    if (!(await allowP(c.req.raw, 'policy:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'editing the policy requires a writable journal' }, 501);
    // Root-level management: the policy is a SINGLE GLOBAL rule set for ALL orgs (org-unscoped) → a
    // bound identity could otherwise change everyone's guard. Only an unbound operator can do this.
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot update the global policy (operator required)'); if (denied) return denied; }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { rules?: PolicyRule[]; ifVersion?: number } | null;
    if (!Array.isArray(body?.rules)) return c.json({ error: 'a rules array is required' }, 400);
    const ACTIONS = new Set(['allow', 'deny', 'confirm', 'approve', 'require-approval']);
    for (const r of body.rules) {
      if (!r || typeof r.tool !== 'string' || !r.tool.trim() || !ACTIONS.has(r.action)) {
        return c.json({ error: "every rule must be { tool: string, action: 'allow'|'deny'|'confirm'|'approve'|'require-approval', reason? }" }, 400);
      }
    }
    const prev = await readPolicy(storeJournalNow());
    // Optimistic lock (API-08): if the caller tells us which version it edited, refuse a silent
    // lost update when another admin has since saved. Omitted `ifVersion` → old behavior (backward
    // compat for existing clients / @gnldev/server, which never sends it).
    if (body.ifVersion != null) {
      const current = prev?.version ?? 0;
      if (body.ifVersion !== current) {
        return c.json({
          error: `policy was modified by another admin (expected v${body.ifVersion}, current v${current})`,
          code: 'version_conflict',
          current: prev ?? null,
        }, 409);
      }
    }
    const doc: PolicyDoc = { version: (prev?.version ?? 0) + 1, rules: body.rules, updatedAt: Date.now() };
    await writePolicy(storeJournalNow(), doc);
    // The FULL rule set is in the audit detail → past versions can be read back from the audit trail.
    await audit(c, 'policy.update', 'policy', { version: doc.version, rules: doc.rules });
    return c.json({ ok: true, version: doc.version });
  });

  // ── Model pricing ────────────────────────────────────────────────────────────
  // The price table a spend ceiling reads. DEFAULT_PRICING is compiled into @gnldev/durable, so it is
  // stale the day it ships and knows nothing about a model released last week — and an unpriced model
  // counts as $0, which means maxCostUsd cannot fire at ANY threshold. Correcting that by publishing a
  // release is the wrong loop for an operator whose ceiling is silently not capping anything today.
  //
  // The journal's `__pricing__` document LAYERS over the shipped table (see PricingDoc.replace): a
  // screen that lets you add tomorrow's model must not un-price gpt-4o as a side effect, because the
  // symptom of that is not an error — it is a ceiling that quietly stopped working.
  app.get('/pricing', async (c) => {
    if (!(await allowP(c.req.raw, 'money:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ version: 0, overrides: {}, effective: {}, editable: false });
    // The ROOT journal, explicitly — the same choice /audit makes, and for the same reason: PUT
    // /pricing requires an unbound platform operator, so the document only ever exists at the root.
    // Reading it through the org-scoped `rw` meant a bound org admin was shown an empty override list
    // AND lost the operator's corrections from `effective` — the price their runs are actually billed
    // at, reported as the shipped default. Measured: operator sets x/y to 9, bound admin sees neither.
    // B2: the store's port is read from the host's own journal (`rawReader` may be a Proxy, which carries none).
    const rootJ = rawReaderIn as unknown as Journal;
    const doc = await readPricing(rootJ);
    return c.json({
      version: doc?.version ?? 0,
      overrides: doc?.models ?? {},
      // The SHIPPED table as well, so the editor can show what a row falls back to when its override is
      // removed. Without it the client can only compute `{...effective, ...overrides}`, and effective
      // already CONTAINS the overrides — so deleting one leaves the old price on screen, and the
      // operator checks a number that will not exist after saving.
      defaults: DEFAULT_PRICING,
      replace: doc?.replace ?? false,
      updatedAt: doc?.updatedAt ?? null,
      effective: await effectivePricingTable(rootJ as never),
      // Whether THIS caller can save, not whether the journal is writable. Reporting `true` to a bound
      // admin made the UI offer an editor whose Save answers 403 — the screen promising something the
      // server refuses.
      editable: isPlatformOperator(c),
    });
  });

  app.put('/pricing', async (c) => {
    if (!(await allowP(c.req.raw, 'policy:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'editing pricing requires a writable journal' }, 501);
    // Root-level management, exactly like the policy: pricing is ONE global table for every org, so a
    // bound identity could otherwise change what every other organization is billed at.
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot update global pricing (operator required)'); if (denied) return denied; }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as
      { models?: Record<string, { inputPer1M?: unknown; outputPer1M?: unknown; cachedInputPer1M?: unknown }>; replace?: boolean; ifVersion?: number } | null;
    if (!body?.models || typeof body.models !== 'object' || Array.isArray(body.models)) {
      return c.json({ error: 'a models object is required' }, 400);
    }
    // `replace: true` with nothing in it prices NOTHING — effectivePricingTable returns `{}`, every
    // model counts as $0, and every spend ceiling stops firing. This file's own comment describes that
    // as the failure it defends against, and the endpoint answered 200 to it. The UI can reach it in two
    // clicks: the row bin removes the last override while `replace` is carried through unchanged.
    if (body.replace && Object.keys(body.models).length === 0) {
      return c.json({
        error: 'refusing to save an empty table with replace: true — no model would have a price, so ' +
          'maxCostUsd and organization spend limits would stop firing entirely. Set replace: false to ' +
          'fall back to the shipped defaults, or send at least one model.',
      }, 400);
    }
    // A bound on size, because this document is read on EVERY model step (enforceStepLimits) and spread
    // into a new object each time. Without one, 20k rows of 200-char keys are accepted and then paid for
    // on every step of every run, forever.
    const MAX_MODELS = 500;
    const MAX_ID = 200;
    if (Object.keys(body.models).length > MAX_MODELS) {
      return c.json({ error: `too many models (${Object.keys(body.models).length} > ${MAX_MODELS})` }, 400);
    }
    for (const id of Object.keys(body.models)) {
      if (!id || id.length > MAX_ID) {
        return c.json({ error: `model id must be 1..${MAX_ID} characters (got ${id.length})` }, 400);
      }
    }
    const clean: Record<string, { inputPer1M: number; outputPer1M: number; cachedInputPer1M?: number }> = {};
    for (const [id, row] of Object.entries(body.models)) {
      // A NaN price is the dangerous input, not a negative one: it stores fine, produces NaN costs, and
      // `NaN > limit` is false — so the ceiling stops capping without anything failing.
      const input = row?.inputPer1M;
      const output = row?.outputPer1M;
      for (const [field, v] of [['inputPer1M', input], ['outputPer1M', output]] as const) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
          return c.json({ error: `${id}.${field} must be a finite, non-negative number` }, 400);
        }
      }
      clean[id] = { inputPer1M: input as number, outputPer1M: output as number };
      const cached = row?.cachedInputPer1M;
      if (cached !== undefined) {
        if (typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0) {
          return c.json({ error: `${id}.cachedInputPer1M must be a finite, non-negative number` }, 400);
        }
        clean[id].cachedInputPer1M = cached;
      }
    }
    // The root's document (the caller is an unbound platform operator, checked above).
    const prev = await readPricing(rawReaderIn as unknown as Journal);
    if (body.ifVersion != null) {
      const current = prev?.version ?? 0;
      if (body.ifVersion !== current) {
        return c.json({
          error: `pricing was modified by another admin (expected v${body.ifVersion}, current v${current})`,
          code: 'version_conflict', current: prev ?? null,
        }, 409);
      }
    }
    const doc: PricingDoc = {
      version: (prev?.version ?? 0) + 1,
      models: clean,
      updatedAt: Date.now(),
      ...(body.replace ? { replace: true } : {}),
    };
    await writePricing(rawReaderIn as unknown as Journal, doc);
    // The VALUES, not just the model names. A price is a spend ceiling: taking gpt-4o to $0.0001
    // effectively turns maxCostUsd off for it, and a record saying only "gpt-4o changed" cannot tell
    // an auditor whether that happened. Before/after per model, so the record answers the question it
    // exists for.
    //
    // Capped, because a `replace` of a large table would otherwise put hundreds of rows in one audit
    // entry — and a log that is expensive to write is a log somebody eventually turns off. The count is
    // reported whole, so a truncated record still says how much it is not showing.
    const prevModels = prev?.models ?? {};
    const changes = [];
    for (const [id, to] of Object.entries(clean)) {
      const from = prevModels[id];
      if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ model: id, from: from ?? null, to });
    }
    if (body.replace) {
      for (const id of Object.keys(prevModels)) {
        if (!(id in clean)) changes.push({ model: id, from: prevModels[id], to: null });
      }
    }
    const AUDIT_CHANGE_CAP = 50;
    await audit(c, 'pricing.update', 'pricing', {
      version: doc.version,
      models: Object.keys(clean),
      replace: !!body.replace,
      changed: changes.length,
      changes: changes.slice(0, AUDIT_CHANGE_CAP),
      ...(changes.length > AUDIT_CHANGE_CAP ? { changesTruncated: true } : {}),
    });
    return c.json({ ok: true, version: doc.version });
  });

  // live chat (admin).
  app.post('/chat', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!chat) return c.json({ error: 'chat is not enabled' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { message?: string; runId?: string };
    if (!body.message) return c.json({ error: 'message is required' }, 400);
    try {
      return c.json({ ok: true, ...(await chat(String(body.message), { runId: body.runId }, callbackCtx(c))) });
    } catch (e) {
      // This endpoint had no catch at all, so the SAME upstream failure that other endpoints turned
      // into a 400 became an unhandled 500 here — one fault, two answers, depending only on which
      // path the caller took. Now it goes through the same taxonomy as the rest.
      return runErrorResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
    }
  });

  /**
   * A thread id the memory refuses to name (`ReservedThreadIdError`: a root-scope memory asked for an
   * id under `org:`), answered the way every door answers it — durable's `requestRefusal`, 400
   * `thread_id_reserved`. Studio's thread reads let it escape as a 500; its writes and runs flattened
   * it to a 400 with no code.
   */
  function reservedIdResponse(c: Context, e: unknown): Response | undefined {
    const f = requestRefusal(e);
    return f ? c.json(f.body, f.status, f.headers) : undefined;
  }
  /**
   * K1/W1: the SAME mapping as `limitErrorResponse`/`blockedErrorResponse` in @gnldev/server — but Studio is
   * NOT dependent on @gnldev/server (no dependency in package.json, only @gnldev/durable) → it's set up
   * LOCALLY here. The code/HTTP status choices are IDENTICAL to packages/server/src/index.ts: run_limit_
   * exceeded/tool_loop_detected → 422 + resumable:true; side_effect_retry_blocked/run_busy → 409 +
   * resumable:true; retry_limit_exceeded → 422, NO resumable (permanently 'failed' in the journal). Every
   * ending not written out here is `endAnswerOf`'s. Undefined: an error about the request → the generic 400.
   */
  function runErrorResponse(c: Context, e: unknown): Response | undefined {
    if (e instanceof RunLimitExceededError || (e as any)?.name === 'RunLimitExceededError') {
      const err = e as RunLimitExceededError;
      return c.json({ error: err.message, code: LIMIT_ERROR_CODES.runLimitExceeded, detail: err.detail, resumable: true }, 422);
    }
    if (e instanceof ToolLoopDetectedError || (e as any)?.name === 'ToolLoopDetectedError') {
      const err = e as ToolLoopDetectedError;
      return c.json({ error: err.message, code: LIMIT_ERROR_CODES.toolLoopDetected, detail: err.detail, resumable: true }, 422);
    }
    // The engine's caller-conflict family (a runId re-used for another thread or target, another
    // subject's run, …): the request is well-formed and collides with something that already exists.
    // Read by `callerConflictCode`, as the fork and resume routes here and every other door do, so a
    // new member needs no line here — this route used to name one member and answer the rest with a
    // bare 400. NO `resumable`: the same runId never succeeds for this request, so `true` would put a
    // client in a loop. The status comes from the one table the docs are checked against.
    const conflict = callerConflictCode(e);
    if (conflict) {
      const err = e as { message?: string; detail?: unknown };
      return c.json({ error: err.message, code: conflict, ...(err.detail !== undefined ? { detail: err.detail } : {}) }, (WIRE_ERROR_STATUS[conflict] ?? 409) as 409);
    }
    // A provider failure is not one of OURS — it matches nothing above and used to fall through to
    // the generic 400, telling the caller its request was malformed when the request was fine.
    // Measured: a free endpoint answering 429 arrived as `400 "Failed after 3 attempts…"`, which a
    // client with retry logic reads as "never retry" at the exact moment it should wait.
    const reserved = reservedIdResponse(c, e);
    if (reserved) return reserved;
    const up = upstreamFailure(e);
    if (up) {
      const res = c.json({
        error: errorTextOf(e),
        code: up.code,
        ...(up.upstreamStatus !== undefined ? { upstreamStatus: up.upstreamStatus } : {}),
        ...upstreamWire(up),
        ...(up.retryAfter !== undefined ? { retryAfter: up.retryAfter } : {}),
      }, up.status);
      if (up.retryAfter !== undefined) res.headers.set('Retry-After', String(up.retryAfter));
      return res;
    }
    const code = blockedErrorCode(e);
    if (code) {
      const err = e as { message?: string; detail?: unknown } | null | undefined;
      const body = { error: errorTextOf(e), code, detail: err?.detail };
      return code === 'retry_limit_exceeded' ? c.json(body, 422) : c.json({ ...body, resumable: true }, 409);
    }
    // Every other ending, by the one mapping the other doors answer with: a canceled run, a process that is leaving, the
    // run's own failure (500), never the generic 400.
    const a = endAnswerOf(e);
    return a ? c.json(a.body, a.status as 409, a.headers) : undefined;
  }

  // ── Playground (if gnl is given) ──────────────────────────────────────────────
  /**
   * Org-scoped agent visibility (SHARED helper with server): the caller's org = identity-bound
   * principal.orgId (else the header-resolved org in ALS; operator/auth-off → undefined → everything visible).
   * A global agent (no orgs) is always visible → backward-compatible.
   */
  const callerOrg = (c: Context): string | undefined => principalOf(c.req.raw)?.orgId ?? orgALS.getStore();
  /**
   * The ctx every engine call from Studio carries: the organization, and the CALLER — through the one
   * mapping, @gnldev/auth `engineCallerOf`. Studio's callers are operators (see the staff-only
   * middleware), so this is staff; an operator naming a user (`named`, the playground's `resourceId`)
   * speaks for that user on this request (`engineCallerOf` says so). No auth, or a provider with no principal model, is the single operator.
   */
  const callbackCtx = (c: Context, named?: unknown): StudioCallbackCtx => {
    const p: Principal | null = authProvider && bindsIdentity(authProvider) ? principalOf(c.req.raw) : SINGLE_OPERATOR;
    const name = typeof named === 'string' && named !== '' ? named : undefined;
    const caller = engineCallerOf(p, name);
    const answerer = answererOf(p);
    return { orgId: callerOrg(c), caller, ...(answerer ? { answerer } : {}) };
  };
  /**
   * An org-invisible CODE-DEFINED agent → 404 (does NOT LEAK that it exists, same body as unknown-agent).
   * `orgs` is a property only of code-defined AgentConfig; names NOT IN listAgents (managed agent /
   * unknown) pass through the existing run path UNTOUCHED (managed agents are already org-isolated via
   * the journal prefix, backward compat preserved). So the gate kicks in ONLY when: the name IS in the
   * list AND is invisible to the caller.
   */
  async function agentGate(c: Context, name: string): Promise<Response | undefined> {
    if (!gnl) return undefined; // playground off → caller already gets a 501
    const m = (await gnl.listAgents()).find((a) => a.name === name);
    if (m && !agentVisibleToOrg(m, callerOrg(c))) return c.json({ error: `agent '${name}' not registered` }, 404);
    return undefined;
  }
  // Registered agent list (for the selector). Visible if read is open; running requires write.
  // Org-scoped: an org-bound caller only sees GLOBAL agents + agents whose `orgs` include their org.
  app.get('/agents', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!gnl) return c.json([]);
    const org = callerOrg(c);
    const list = await gnl.listAgents();
    return c.json(list.filter((m) => agentVisibleToOrg(m, org)));
  });

  // ── Agent approval registry (governance) ────────────────────────────────────────────────────
  // @gnldev/server RECORDS each `config.agents` entry (fingerprinted) into the ROOT journal at its own
  // boot — Studio only EXPOSES those same `registry:agent` store records for review/approve/block;
  // it never computes a fingerprint itself (the playground runner is duck-typed via StudioAgentRunner
  // and doesn't carry the real AgentConfig — see its JSDoc above). Platform-level (never per-org, same
  // as /organizations) → gated by requirePlatformAdmin regardless of the org middleware.
  app.get('/agents/registry', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot view the agent registry (operator required)'); if (denied) return denied; }
    if (!writable) return c.json([]);
    try {
      return c.json(await listAgentRegistry(rawReaderIn as unknown as Journal));
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 501);
    }
  });

  app.post('/agents/registry/:name/approve', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot approve an agent (operator required)'); if (denied) return denied; }
    if (!writable) return c.json({ error: 'agent registry requires a writable journal' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { note?: string };
    const rec = await approveAgent(rawReaderIn as unknown as Journal, name, actorOf(c), body.note);
    await audit(c, 'agent.approve', name, body.note !== undefined ? { note: body.note } : undefined);
    return c.json({ ok: true, record: rec });
  });

  app.post('/agents/registry/:name/block', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    { const denied = requirePlatformAdmin(c, 'an org-bound identity cannot block an agent (operator required)'); if (denied) return denied; }
    if (!writable) return c.json({ error: 'agent registry requires a writable journal' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { note?: string };
    const rec = await blockAgent(rawReaderIn as unknown as Journal, name, actorOf(c), body.note);
    await audit(c, 'agent.block', name, body.note !== undefined ? { note: body.note } : undefined);
    return c.json({ ok: true, record: rec });
  });

  // Run an agent (admin). The same runId as an approval → the suspended tool is released for free (resume for free).
  app.post('/agents/:name/run', async (c) => {
    if (!(await allowP(c.req.raw, 'agents:run'))) return deny(c.req.raw, 'write');
    if (!gnl) return c.json({ error: 'playground is not enabled' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const gated = await agentGate(c, name);
    if (gated) return gated;
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as any;
    if (!body.runId) return c.json({ error: 'runId is required (idempotency key)' }, 400);
    { const denied = requireScopedThread(c, body.threadId); if (denied) return denied; }
    const playCtx = callbackCtx(c, body.resourceId);
    // A name the mapping reads as nobody is refused, not run for nobody (@gnldev/auth subjectIdProblem).
    if (body.resourceId !== undefined && (playCtx.caller?.kind !== 'user' || playCtx.caller.id !== body.resourceId)) {
      return c.json({ error: 'resourceId must be an id a user can have (a non-empty string of at most 200 characters, no control characters, no reserved prefix)' }, 400);
    }
    try {
      const mo = await managedOverrides(name, c);
      const r = await gnl.run(name, {
        runId: body.runId,
        prompt: body.prompt,
        messages: body.messages,
        threadId: body.threadId,
        // WHOSE run: not a run option any more — the named user travels as the CALLER on the ctx
        // (`playCtx`), mapped the one way (`engineCallerOf`), and the runner seals it.
        // AKTÖR. Playground `resourceId`'yi gövdeden alıyor (operatör kimin adına koşacağını yazar)
        // ama koşum ACTOR'süz doğuyordu — yani `/runs/:id/resume`'dan 409 yiyen operatör, aynı
        // onayı yandaki kapıdan bedavaya verebiliyordu. Damga operatörün DOĞRULANMIŞ kimliği:
        // gövdedeki `resourceId` "kimin adına" bilgisidir, "kim yaptı" değil.
        actor: verifiedActorOf(c),
        approvals: body.approvals,
        model: body.model ?? mo?.model,
        temperature: body.temperature,
        topP: body.topP,
        system: body.system ?? mo?.system,
        ...(Array.isArray(body.tools) ? { tools: body.tools as string[] } : {}),
      }, playCtx);
      await audit(c, 'agent.run', name, { runId: body.runId, ...(mo && body.model == null ? { managedVersion: true } : {}) });
      // `finishReason` is here because without it an empty answer is unreadable. A run whose model
      // returned nothing answers 200 with `text: ""` — identical, on the wire, to a model that
      // legitimately chose to say nothing. Measured in the field: a provider returned an empty
      // response with `finishReason: 'unknown'`, the run was journaled as completed, and the caller
      // had no way to tell the two apart. The framework already knows which happened; it just was
      // not saying. Additive field, so existing clients are unaffected.
      return c.json({ ok: true, runId: body.runId, text: r.text, interrupts: r.interrupts ?? [], finishReason: r.finishReason });
    } catch (e: any) {
      return runErrorResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
    }
  });

  // Run an agent with streaming (admin) — the same SSE schema as @gnldev/server.
  app.post('/agents/:name/stream', async (c) => {
    if (!(await allowP(c.req.raw, 'agents:run'))) return deny(c.req.raw, 'write');
    if (!gnl?.stream) return c.json({ error: 'streaming is not enabled' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const gated = await agentGate(c, name);
    if (gated) return gated;
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as any;
    if (!body.runId) return c.json({ error: 'runId is required (idempotency key)' }, 400);
    { const denied = requireScopedThread(c, body.threadId); if (denied) return denied; }
    const playCtx = callbackCtx(c, body.resourceId);
    // A name the mapping reads as nobody is refused, not run for nobody (@gnldev/auth subjectIdProblem).
    if (body.resourceId !== undefined && (playCtx.caller?.kind !== 'user' || playCtx.caller.id !== body.resourceId)) {
      return c.json({ error: 'resourceId must be an id a user can have (a non-empty string of at most 200 characters, no control characters, no reserved prefix)' }, 400);
    }
    let result: any;
    try {
      const mo = await managedOverrides(name, c);
      result = await gnl.stream(name, {
        runId: body.runId,
        prompt: body.prompt,
        messages: body.messages,
        threadId: body.threadId,
        // The playground shows the model's thinking: it asks for it, the client feed is off by default.
        stream: { reasoning: true },
        // WHOSE run: not a run option any more — the named user travels as the CALLER on the ctx
        // (`playCtx`), mapped the one way (`engineCallerOf`), and the runner seals it.
        // AKTÖR. Playground `resourceId`'yi gövdeden alıyor (operatör kimin adına koşacağını yazar)
        // ama koşum ACTOR'süz doğuyordu — yani `/runs/:id/resume`'dan 409 yiyen operatör, aynı
        // onayı yandaki kapıdan bedavaya verebiliyordu. Damga operatörün DOĞRULANMIŞ kimliği:
        // gövdedeki `resourceId` "kimin adına" bilgisidir, "kim yaptı" değil.
        actor: verifiedActorOf(c),
        approvals: body.approvals,
        model: body.model ?? mo?.model,
        temperature: body.temperature,
        topP: body.topP,
        system: body.system ?? mo?.system,
        ...(Array.isArray(body.tools) ? { tools: body.tools as string[] } : {}),
      }, playCtx);
    } catch (e: any) {
      // Same taxonomy as the non-streaming /agents/:name/run handler above: this catch fires
      // BEFORE the SSE body starts (gnl.stream() only sets up the run — pipeAgentStream() below
      // is what actually streams), so a normal JSON error response is still safe here.
      return runErrorResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
    }
    await audit(c, 'agent.run', name, { runId: body.runId, stream: true });
    return pipeAgentStream(c, body.runId, result);
  });

  // ── Tools (if gnl.listTools is given) ─────────────────────────────────────────
  // Flat tool list (name, description, JSON schema, which agents). For schema-driven form generation.
  app.get('/tools', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    return c.json(gnl?.listTools ? await gnl.listTools() : []);
  });

  // Run a tool for TEST purposes (admin) — NON-DURABLE: no journal/guard. Watch out for side effects.
  app.post('/tools/:name/execute', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!gnl?.runTool) return c.json({ error: 'tool execution is not enabled' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { input?: unknown; durable?: boolean; approve?: { runId: string; toolCallId: string; approved: boolean } };
    const r = await gnl.runTool(name, body.input, { durable: !!body.durable, approve: body.approve }, callbackCtx(c));
    await audit(c, 'tool.exec', name, { durable: !!body.durable });
    return c.json(r.error ? { error: r.error, blocked: r.blocked, runId: r.runId } : { ok: true, result: r.result, runId: r.runId });
  });

  // ── Memory / Threads (if memory is given) ─────────────────────────────────────
  app.get('/threads', async (c) => {
    if (!(await allowP(c.req.raw, 'threads:read'))) return deny(c.req.raw, 'read');
    { const denied = requireScopedMemory(c); if (denied) return denied; }
    const resolvedMemory = memoryFor(c);
    if (!resolvedMemory) return c.json([]);
    const resourceId = c.req.query('resourceId') || undefined;
    // See the `listThreads` note on the type above: the one-resource method takes an object, and the
    // unfiltered view is a DIFFERENT method. Conflating them is what made this filter inert.
    if (resourceId) return c.json(resolvedMemory.listThreads ? await resolvedMemory.listThreads({ resourceId }) : []);
    // Both listings are optional in `Memory`; a memory without one has no conversations to show.
    return c.json(resolvedMemory.listAllThreads ? await resolvedMemory.listAllThreads() : []);
  });
  app.get('/threads/:id/messages', async (c) => {
    if (!(await allowP(c.req.raw, 'threads:read'))) return deny(c.req.raw, 'read');
    { const denied = requireScopedMemory(c); if (denied) return denied; }
    const resolvedMemory = memoryFor(c);
    if (!resolvedMemory) return c.json([]);
    try {
      return c.json(await resolvedMemory.getMessages(decodeURIComponent(c.req.param('id'))));
    } catch (e) {
      const r = reservedIdResponse(c, e); if (r) return r;
      throw e;
    }
  });
  app.get('/threads/:id/working-memory', async (c) => {
    if (!(await allowP(c.req.raw, 'threads:read'))) return deny(c.req.raw, 'read');
    { const denied = requireScopedMemory(c); if (denied) return denied; }
    const resolvedMemory = memoryFor(c);
    if (!resolvedMemory?.getWorkingMemory) return c.json({ value: null });
    try {
      return c.json({ value: (await resolvedMemory.getWorkingMemory(decodeURIComponent(c.req.param('id')))) ?? null });
    } catch (e) {
      const r = reservedIdResponse(c, e); if (r) return r;
      throw e;
    }
  });
  app.patch('/threads/:id', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    { const denied = requireScopedMemory(c); if (denied) return denied; }
    const resolvedMemory = memoryFor(c);
    if (!resolvedMemory?.updateThread) return c.json({ error: 'updateThread is not supported' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const patch = parsedBody.value as { title?: string; metadata?: Record<string, unknown> };
    try {
      const thread = await resolvedMemory.updateThread(decodeURIComponent(c.req.param('id')), patch);
      await audit(c, 'thread.rename', decodeURIComponent(c.req.param('id')), patch);
      return c.json({ ok: true, thread });
    } catch (e) {
      return reservedIdResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
    }
  });
  app.delete('/threads/:id', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    { const denied = requireScopedMemory(c); if (denied) return denied; }
    const resolvedMemory = memoryFor(c);
    if (!resolvedMemory?.deleteThread) return c.json({ error: 'deleteThread is not supported' }, 501);
    try {
      const threadId = decodeURIComponent(c.req.param('id'));
      // The thread's owner, read from its row before the deletion takes it (the line is about that person).
      const owner = (await threadOwnerOf(scopedStoreNow() as unknown as Journal, undefined, threadId)).owner;
      // Takes the thread's runs with it (`AgentMemory.deleteThread` → `purgeThread`, @gnldev/durable's model).
      await resolvedMemory.deleteThread(threadId);
      await audit(c, 'thread.delete', threadId, undefined, undefined, owner !== undefined ? { subjectId: owner } : {});
      return c.json({ ok: true });
    } catch (e) {
      // A run on the thread is still writing: nothing was deleted. Matched by name, as every typed error
      // here is (a host's memory may be built against another copy of @gnldev/durable).
      if ((e as { name?: unknown })?.name === 'ThreadRunsInFlightError') {
        return c.json({ error: String((e as Error).message), code: STUDIO_ERROR_CODES.threadRunsInFlight, runs: (e as { runIds?: unknown }).runIds }, 409);
      }
      return reservedIdResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
    }
  });
  // Truncates a thread AFTER a message index (destructive, e.g. for "retry from here"/branching flows) —
  // the contract is `Memory.truncateMessagesAfter`'s: the message at afterIndex is kept, everything after
  // it goes. 501 both when the memory doesn't implement truncateMessagesAfter AND when it does but the underlying
  // store can't support it (signaled by a `null` return) — same externally-observable outcome either way.
  app.delete('/threads/:id/messages', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    { const denied = requireScopedMemory(c); if (denied) return denied; }
    const resolvedMemory = memoryFor(c);
    if (!resolvedMemory?.truncateMessagesAfter) return c.json({ error: 'truncateMessagesAfter is not supported' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { afterIndex?: unknown };
    if (typeof body.afterIndex !== 'number' || !Number.isFinite(body.afterIndex)) {
      return c.json({ error: 'afterIndex (number) is required' }, 400);
    }
    try {
      const id = decodeURIComponent(c.req.param('id'));
      const removed = await resolvedMemory.truncateMessagesAfter(id, body.afterIndex);
      if (removed == null) return c.json({ error: 'truncateMessagesAfter is not supported' }, 501);
      await audit(c, 'thread.truncate', id, { afterIndex: body.afterIndex, removed });
      return c.json({ ok: true, removed });
    } catch (e) {
      return reservedIdResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
    }
  });

  // ── Queue / Jobs (if queue is given) ──────────────────────────────────────────
  /**
   * PROJECTED through an allowlist, like the dead-letter list beside it (see `pickFields`).
   *
   * This route used to return `listJobs()` verbatim. The shipped bridge is safe by accident — the real
   * `@gnldev/queue.listJobs` builds a summary with exactly the four `StudioJob` fields and leaves the
   * job's payload and error text in the store — but `StudioQueue` is a HOST duck-type, so "safe" was a
   * property of somebody else's object rather than of this gate. A host that maps its own rows (the
   * obvious way to bridge a queue that is not @gnldev/queue) forwards whatever those rows carry to a
   * `catalog:read`-only caller. The same class of hole the dead-letter route was measured with.
   */
  app.get('/jobs', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!queue) return c.json([]);
    { const denied = requireScopedHost(c, 'queue'); if (denied) return denied; }
    const jobs = await hostFor(c, 'queue')!.listJobs({ orgId: callerOrg(c) });
    return c.json(jobs.map((j) => pickFields(j, JOB_FIELDS)));
  });

  // Re-queue a failed (dead-letter/qfail) job (if queue.retry is given — the host typically wraps
  // @gnldev/queue's retryJob). Only a TERMINAL-FAIL job can be retried: retrying a job that's still
  // pending/locked would queue work the worker is ALREADY going to process a second time, causing a
  // DOUBLE-RUN — this protection lives on queue.retry's own side (returns null → 409).
  app.post('/jobs/:id/retry', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const q = hostFor(c, 'queue');
    if (!q?.retry) return c.json({ error: 'job retry is not supported (queue not given or retry not implemented)' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    // Same reason: a job id from another organization requeues its dead-letter work.
    { const denied = requireScopedHost(c, 'queue'); if (denied) return denied; }
    const newId = await q.retry(id, { orgId: callerOrg(c) });
    if (newId == null) {
      return c.json({ error: `job '${id}' not found or not in a retryable state (only failed/dead-letter jobs can be retried)` }, 409);
    }
    await audit(c, 'job.retry', id, { newId });
    return c.json({ ok: true, id: newId });
  });

  // ── Events dead-letter (@gnldev/events quarantine) ────────────────────────────
  //
  // NOT under `/events`. That path is already this API's SSE change stream (see GET /events above),
  // and it is a route, not a prefix — hanging a dead-letter list off it would either shadow the
  // stream or make the two indistinguishable to anyone reading the spec. A quarantined delivery and a
  // live change feed share the word "event" and nothing else, so they get separate paths.
  //
  // The addressing is the other reason this is not a copy of /jobs. A queue hands one job to one
  // worker, so `:id` names it; a topic FANS OUT, so a single event has one quarantine record PER
  // CONSUMER and only the triple `(topic, consumer, id)` names one. That triple travels in the query
  // string / body rather than the path: topic names routinely contain `.`, `:` and `/`
  // (`orders.created`, `billing/invoices`), and a path segment forces every one of those callers
  // through `%2F`, which routers and proxies normalize inconsistently.

  /**
   * ONE dead-letter scan RUNNING at a time, deployment-wide, and one per CALLER pending — the only
   * brake on the most expensive read this API serves.
   *
   * MEASURED, on real SQLite, before any of this existed. A 20 000-event topic with NOTHING
   * quarantined: one 60-byte `GET /dead-events` → 200, 0 rows, 1 470 ms, 20 400 store calls; ten of
   * them fired at once → 15 511 ms of wall time in which the single-threaded event loop served nobody
   * else. Ten cheap GETs, and every other Studio request — runs, traces, the SSE stream — waits.
   *
   * WHY A LIMIT AND NOT A CACHE. The obvious alternative is a short-lived result cache, and it is the
   * wrong tool here: the ONLY way an operator re-runs this scan is the view's Refresh button, which
   * exists precisely to get a fresh answer (`DeadEvents.tsx` invalidates the query to force it). A
   * cache would make the one affordance the page has do nothing.
   *
   * THE FIRST VERSION OF THIS BRAKE WAS A GLOBAL "BUSY → 429", AND IT WAS A DENIAL-OF-SERVICE. Its
   * stated reasoning was "queueing bounds nothing: a thousand requests still buy a thousand scans" —
   * true of an UNFAIR queue and false of this one, and the price of getting that wrong was measured:
   *
   *   one attacker connection, ONE request in flight at a time, a fresh (topic, consumer) each round
   *   → a legitimate operator holding a different token was refused 20 times out of 20.
   *
   * 60-byte GETs and `catalog:read` — any read token on the deployment — bought a total outage of the
   * endpoint, across organizations. A refusal keyed on "is ANYONE scanning" is a refusal the cheapest
   * possible caller controls.
   *
   * SO ADMISSION IS PER CALLER AND EXECUTION IS GLOBAL, which are two different questions:
   *
   *   ADMISSION (this map + `deadScanOutstanding`), and ONLY for a caller this process can actually
   *     TELL APART — see `deadScanCaller`. Such a principal may have a SMALL FIXED NUMBER of scans
   *     pending or running at once; past that it is refused — self-inflicted, so the 429 tells the
   *     caller something true about itself and nothing about anyone else. This is what bounds the work
   *     for an identified caller: a thousand CONCURRENT requests from one token still buy that same
   *     small number of scans.
   *
   *     A cap and not a lock, which is a correction rather than a detail: at one, the allowance was
   *     spent by the caller's own scan, so anyone else behind the SAME credential was refused on
   *     arrival. See `deadScanOutstanding` for the measurement — a shared token made the identified
   *     case strictly worse than the anonymous one it was written to fix.
   *   EXECUTION (`deadScanWaiters`). One scan runs at a time, deployment-wide, and the rest WAIT in
   *     FIFO rather than being refused. The event loop is protected exactly as before — concurrency
   *     is still one — but the caller that arrives while somebody else is scanning gets its answer a
   *     scan later instead of an error. FIFO is what removes the starvation: the attacker cannot
   *     re-arm until its own scan completes, by which time the operator is already at the head.
   *
   * AN UNIDENTIFIABLE CALLER GETS THE QUEUE AND NOTHING ELSE, which is the correction to the first
   * version of this split. That one keyed admission on `[orgId ?? '', id ?? '']`, so with auth off —
   * the shape `gnl init` scaffolds and the shape Studio's own quickstart runs — EVERY request hashed
   * to the same `["",""]` and the per-caller bound became the deployment-wide refusal it replaced.
   * MEASURED, one attacker connection with one request in flight and a fresh triple each round:
   *
   *   auth off, before: operator alone → 200 (precondition); under attack → 200 in 0 of 20 attempts
   *   auth on,  before: same attack    → 200 in 20 of 20 attempts
   *
   * "AUTH OFF" NAMES THE WRONG SET, and reading this line as the whole of the unidentified branch is
   * how the gap below survived a review. `roleAuth` filled `Principal.id` only under basic auth, while
   * `gnl add host` scaffolds a bearer token and `GNL_ADMIN_TOKEN` is one — so auth ON, with a valid
   * token, landed here too, and the budget was off in the deployments the framework generates.
   * Measured in that state with one shared admin token and 65 attacker connections: operator served 0
   * of 20, i.e. the "before" row above, reproduced through the fix. Closed at the source:
   * `@gnldev/auth` now derives a stable `Principal.credentialId` from the presented token, and
   * `deadScanCaller` prefers it. `credentialId` and not `id` because `id` is a MEMORY SUBJECT that
   * `resolveResourceId` prefers over the one a request names — putting a fingerprint there put two
   * explicitly-named end users in one memory bucket (measured in @gnldev/server).
   *
   * What still reaches this branch is a custom `AuthProvider` returning bare `{roles}`. That is a
   * realistic API-key bridge rather than a corner case, so it now WARNS once per process
   * (`warnNoAdmissionBudget`) instead of failing open in silence.
   *
   * The comment above this code called the collapse "the honest answer — there are no tenants there
   * to be fair between". A single deployment has several operators and several tabs whether or not it
   * has an auth provider, so it was neither honest nor an answer. The fix is not to invent an
   * identity out of a header or a socket (a caller that picks its own identity mints a fresh one per
   * request and walks straight back into the starvation) but to charge nothing to a caller that
   * cannot be named: it queues, FIFO, exactly like everyone else. Its work is still bounded, by
   * concurrency one and by `deadScanQueueWaitMs`, and the queue's DEPTH is bounded separately below
   * so that "everyone queues" cannot become "everyone is a waiter object".
   *
   * That also NARROWS a cross-tenant oracle, and an earlier version of this paragraph claimed it
   * closed one. Under the global refusal, org A's probe returned 200 when org B was idle and 429 when
   * org B was scanning — one tenant could time another's operator activity, and the length of the 429
   * window measured the size of its topic log. The ADMISSION 429 is now A's own business. But the
   * SATURATION 429 is still the deployment's, and B's scan is what saturates it: measured with `org`
   * resolved and acme running a 7 s scan, globex — which had started nothing — was refused
   * `429 dead_scan_busy` after 5 003 ms. The channel is weaker, not gone: it now costs the observer a
   * full `deadScanQueueWaitMs` per sample instead of an instant answer, and it reports "someone is
   * scanning" rather than "org B is scanning", since any tenant's scan saturates the same slot.
   *
   * That residual is the same shape as the LATENCY signal below and is not removable for the same
   * reason: at concurrency one, a 1.5-second whole-log read on a single-threaded event loop already
   * slows every other route in the process, so a busy deployment is observable whatever this endpoint
   * answers. Removing it means more than one scan slot, which is the thing the whole design refuses.
   * Documented as residual — which is what the previous wording should have said about the 429 too.
   *
   * Identical requests still COALESCE: two operators (or two tabs) pointed at the same
   * `(org, topic, consumer)` share the one scan and both get the real answer.
   *
   * The UI cannot trip any of this on its own: its Load/Refresh button is `busy` (and therefore
   * disabled) for the duration of the scan, so a single tab has at most one in flight.
   */
  const deadScans = new Map<string, Promise<StudioDeadEvent[]>>();

  /**
   * How long the host's own scan may take before Studio stops waiting for it (ms).
   *
   * WITHOUT IT THE ENDPOINT COULD BE CLOSED PERMANENTLY, and that was measured too: a `listDead` that
   * never settles (a Postgres WorkStore with a hung connection is the realistic shape) left the slot
   * occupied for the life of the process — `+40 ms → 429`, `+240 ms → 429`, and only a restart cleared
   * it. The scan's sync-throw and async-reject paths always released the slot; "never answers" is a
   * third path, and `.finally` on a promise that never settles never runs.
   *
   * 30 s is ~20× the measured 1 470 ms whole-log read of a 20 000-event topic, so it fires for a stuck
   * store rather than for a big one. A deployment with genuinely enormous topics raises it.
   */
  const deadScanTimeoutMs = opts.deadEventScan?.timeoutMs ?? 30_000;
  /**
   * How long a request may WAIT for the single execution slot before it is refused (ms).
   *
   * The bound on the queue is time, not depth: a waiter costs a promise and an open socket, and what
   * actually needs limiting is how long a client is held. Past this, 429 with a `Retry-After` derived
   * from real scan times — an answer the caller can act on, rather than a connection left hanging.
   */
  const deadScanQueueWaitMs = opts.deadEventScan?.queueWaitMs ?? 5_000;
  /**
   * How many requests may be WAITING for the single slot at once.
   *
   * It exists because admission no longer refuses an unidentifiable caller (see above): without a
   * depth bound, "everyone queues" would let one client hold an arbitrary number of waiter objects.
   * The number is derived rather than picked — the queue is already bounded in TIME at
   * `deadScanQueueWaitMs` (5 s) and a scan measured 1 470 ms, so at most ~4 waiters can ever reach the
   * head before the rest time out anyway. 64 is an order of magnitude above that: deep enough that no
   * real operator population is ever refused by it, shallow enough that the list cannot grow without
   * bound. Past it: 429, with the SATURATION message — which is true of the deployment and says
   * nothing about the caller.
   */
  const deadScanQueueDepth = opts.deadEventScan?.queueDepth ?? 64;
  /**
   * How many timed-out host scans may still be OUT THERE before this endpoint stops starting more.
   *
   * `withScanDeadline` stops Studio waiting; it cannot stop the host computing, and `ctx.signal` is
   * cooperative. A host that ignores it keeps its query running after Studio has answered 504 and
   * released the slot — so the concurrency-one guarantee holds only for scans Studio is still
   * WATCHING. MEASURED against a host that ignores the signal, one caller, eight sequential requests
   * at a 20 ms deadline: `504×8`, and eight whole-log reads running at once against a store that was
   * already not answering. The comment that used to sit on the deadline said ignoring the signal
   * "costs one wasted query and nothing else"; that is true of one request and false of a loop.
   *
   * So abandoned scans are COUNTED (up on the timeout, down whenever the host promise finally
   * settles) and a new scan is refused past this many. Two is deliberately small: a store that has
   * failed to answer twice is not a store that wants a third query. A host that never settles at all
   * pins the counter and this endpoint stays refusing — that is the trade, and it is the honest one:
   * the alternative is to keep opening whole-log reads against a wedged store forever. The refusal is
   * 503 and names the condition, so it is distinguishable from both the busy 429 and the 504.
   */
  const deadScanMaxAbandoned = opts.deadEventScan?.maxAbandonedScans ?? 2;

  /**
   * WHO is scanning, for admission — the AUTHENTICATED principal, or nobody.
   *
   * `undefined` means "this process cannot tell this caller apart from any other", and the caller is
   * then charged no admission at all: it goes to the FIFO queue. That is the whole fix for the
   * starvation measured above, and the reason it is stated as a capability rather than a fallback —
   * an admission bucket shared by callers who are not the same caller is not a bound, it is a shared
   * fate.
   *
   * WHAT COUNTS AS TELLING THEM APART is `principal.id`, and nothing else:
   *
   *   • NOT `actorOf` / `x-gnl-actor`, NOT `x-gnl-org`, NOT any other header. A caller that picks its
   *     own identity mints a fresh one per request and the budget stops existing.
   *   • NOT the ORG on its own. `Principal.id` is optional, and an API-key bridge that returns
   *     `{ orgId, permissions }` is a realistic provider — under the old key every caller in that org
   *     collapsed into one bucket and starved each other. MEASURED, two such callers asking for
   *     different triples at once: `200 / 429`. An org is not a caller.
   *   • NOT the org resolved from the REQUEST (`callerOrg`, which falls back to the `x-gnl-org` ALS).
   *     `p.orgId` is identity-bound and cannot be re-picked; the ALS value can. It is included only
   *     as a qualifier ON an identity, so the same id under two organizations is two buckets and a
   *     caller cannot mint a third by changing a header.
   *
   * `callerOrg` DOES key the coalescing map, which is a different question with a different answer:
   * there, using the request's org is mandatory (two organizations must never share one scan's rows),
   * and forgery buys the forger nothing but its own separate scan. Admission is the opposite — the
   * key must be unforgeable, so it comes only from the identity. The two disagreeing silently is what
   * produced a cross-organization 429: with `org` configured and no auth provider, the coalescing key
   * saw acme and globex as different while admission saw both as `["",""]`, so globex was told "your
   * own dead-letter scan is still running" about a scan it had never started (measured: `200 / 429`).
   * Now neither caller is identified, so neither is admission-refused, and the only 429 either can
   * see is the saturation one — which is about the deployment and is true.
   */
  const deadScanCaller = (c: Context): string | undefined => {
    const p = principalOf(c.req.raw);
    // `credentialId` before `id`, and it is why the budget exists at all in the common deployment:
    // `roleAuth` only fills `id` under basic auth, while `gnl add host` scaffolds a bearer token — so
    // keying on `id` alone left every token-authenticated deployment, including `GNL_ADMIN_TOKEN`, in
    // the unidentified branch below. MEASURED there with a single shared admin token and 65 attacker
    // connections: operator served 0/20. The starvation this admission model closes was still fully
    // open in the deployments the framework itself generates.
    //
    // Both are unforgeable (identity-bound, never a header) and either alone is a complete key, so the
    // fallback widens WHO gets a budget without weakening what the key means. `credentialId` is the
    // narrower, more useful subject when both exist: two people sharing one token share its budget,
    // which is the honest accounting — they share the credential.
    const caller = p?.credentialId ?? p?.id;
    if (caller === undefined) warnNoAdmissionBudget();
    return caller ? JSON.stringify([p?.orgId ?? '', caller]) : undefined;
  };
  /**
   * The unidentified branch must not be SILENT. It is the branch that charges no admission at all, so
   * a deployment that lands in it has the fairness bound switched off — and the failure mode of a
   * security control that is off is that everyone believes it is on.
   *
   * This is not hypothetical and the comment above used to imply it was: it read the branch as
   * "auth is off", when the shape that actually reached it was auth ON with a valid bearer token,
   * because the provider produced no per-caller field. That was true of `roleAuth` (fixed: it now
   * fills `Principal.credentialId`) and remains true of any custom `AuthProvider` returning bare
   * `{roles}` — a realistic API-key bridge. Measured in that state, one shared token and 65 attacker
   * connections: the operator was served 0 of 20.
   *
   * Once per process, not per request: a wedged deployment would otherwise print this on every poll.
   */
  let warnedNoAdmission = false;
  const warnNoAdmissionBudget = (): void => {
    if (warnedNoAdmission) return;
    warnedNoAdmission = true;
    console.warn(
      '@gnldev/studio: the dead-letter scan admission budget is DISABLED for this deployment — your ' +
      'auth provider returns a principal with neither `id` nor `credentialId`, so callers cannot be ' +
      'told apart and none can be charged for a scan. One caller can then hold the scan queue and ' +
      'starve everyone else. Return a stable `credentialId` (what `roleAuth` derives from the ' +
      'presented token) or an `id` from your AuthProvider to turn it on.',
    );
  };
  /**
   * principal → how many DISTINCT scans it currently has pending or running.
   *
   * This was a single-owner LOCK (principal → the one key it holds), refusing a caller's second triple
   * outright, and its comment called that "sharing a budget". It is not: it is first-arrival-wins, and
   * under a SHARED credential — the shape this whole mechanism exists to serve, since `gnl add host`
   * scaffolds one bearer token for a team — it inverted the fix. Measured, one shared admin token and a
   * SINGLE sequential attacker connection:
   *
   *   owner lock, shared token                 → operator served  0 of 20
   *   no identity at all (before credentialId) → operator served 20 of 20
   *
   * Naming the caller made it strictly worse than not naming it, and cheaper to exploit than the
   * 65-connection flood the lock was written against. Two colleagues on one token do it to each other
   * by accident.
   *
   * A COUNT with a small cap keeps the property the lock was for and drops the one it accidentally had.
   * The flood it must stop is CONCURRENT — 65 sockets from one source filling the queue — and a cap
   * bounds that however many sockets are opened. A SEQUENTIAL caller (an attacker re-arming after each
   * reply, or an ordinary second operator) holds one, so the next request still enters the FIFO and is
   * served in turn rather than being told a false thing about a scan it never started.
   */
  const deadScanOutstanding = new Map<string, number>();
  /**
   * Two, not one: one is what produced the starvation above — a caller's own in-flight scan consumed
   * the entire allowance, leaving nothing for anyone else behind the same credential. Larger buys an
   * attacker more of the queue for the same single credential. Two is the smallest value at which a
   * second party behind one credential can still queue.
   *
   * PRICE, measured rather than waved at: it doubles what a holder of MANY valid credentials can take.
   * Under the old lock, N credentials bought N waiter slots; under the cap they buy 2N. Measured at the
   * default `queueDepth` of 64: 32 distinct tokens filled the queue and the 33rd was refused `'full'`
   * immediately. That is a real widening and it is the deliberate trade — a compromised pool of tokens
   * is a harder thing to come by than the single shared token every scaffolded deployment ships with,
   * and the starvation on that one was total (0 of 20) rather than a factor of two.
   */
  const DEAD_SCAN_PER_CALLER = 2;
  /** FIFO of requests waiting for the single execution slot. */
  const deadScanWaiters: { identified: boolean; admit (ok: boolean): void }[] = [];
  let deadScanBusy = false;
  /** Host scans Studio stopped waiting for and that have not settled yet. See `deadScanMaxAbandoned`. */
  let deadScanAbandoned = 0;

  /** Hands the slot to the next waiter, or frees it. Called exactly once per acquired slot. */
  const releaseDeadScanSlot = (): void => {
    const next = deadScanWaiters.shift();
    if (next) next.admit(true);
    else deadScanBusy = false;
  };

  /**
   * `'slot'` = the slot is yours. `'timeout'` = you waited `deadScanQueueWaitMs` and did not get it.
   * `'full'` = the queue was already at its budget for you and you were never enqueued.
   *
   * THE QUEUE HAS TWO BUDGETS, because FIFO drop-tail is fair only between callers that cost the same.
   * Admission already limits an IDENTIFIED caller to one scan, so such a caller can hold at most one
   * waiter — the queue cannot be flooded by anyone this process can name. An UNIDENTIFIED caller has
   * no such bound (that is what "unidentified" costs), so with one shared budget a single source
   * opening connections takes every slot: measured with the default `queueDepth` of 64, the operator
   * is served in full up to 8 attacker connections and 0 of 10 at 65 — the exact starvation this design
   * replaced, bought back for the price of 65 concurrent 60-byte GETs. Where between 8 and 65 the cliff
   * falls depends on how long a scan takes relative to the queue budget, so no intermediate number is
   * quoted: it would be a property of the fixture, not of the deployment.
   *
   * So the unnameable pool gets HALF the depth and the rest is reserved for callers that can be
   * charged. An identified operator now reaches the queue while an anonymous flood is in progress,
   * which is the property that was lost. What this does NOT do is make a deployment with no auth
   * provider fair: there, everyone is in the unidentified pool and nothing distinguishes the operator
   * from the flood. That is not solvable here — a caller that picks its own identity mints a fresh one
   * per request, and socket/header identity is either forgeable or shared behind a proxy. The answer
   * for those deployments is an auth provider, which is what `warnNoAdmissionBudget` now says out loud
   * rather than leaving to be discovered under load.
   */
  const acquireDeadScanSlot = (identified: boolean): Promise<'slot' | 'timeout' | 'full'> => {
    if (!deadScanBusy) { deadScanBusy = true; return Promise.resolve('slot'); }
    // `>> 1` and not a ratio option: another knob here is another pair of settings a host can put in
    // contradiction (see the deadline-versus-queue-wait interaction two functions down), and half is
    // the only split that needs no justification of its own.
    // `max(1, …)`: halving must never reach zero, or a host that configured `queueDepth: 1` would
    // have no queue at all for anonymous callers — the split is meant to bound the pool, not to
    // delete it. Caught by the existing `queueDepth: 1` test, which is why it is spelled out here.
    const budget = identified ? deadScanQueueDepth : Math.max(1, deadScanQueueDepth >> 1);
    const used = identified ? deadScanWaiters.length : deadScanWaiters.filter((w) => !w.identified).length;
    if (used >= budget) return Promise.resolve('full');
    return new Promise<'slot' | 'timeout'>((resolve) => {
      let settled = false;
      const waiter = {
        identified,
        admit (ok: boolean) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok ? 'slot' : 'timeout');
        },
      };
      const timer = setTimeout(() => {
        const i = deadScanWaiters.indexOf(waiter);
        if (i >= 0) deadScanWaiters.splice(i, 1);
        waiter.admit(false);
      }, deadScanQueueWaitMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      deadScanWaiters.push(waiter);
    });
  };

  /**
   * What a scan actually costs, as an EWMA PER ORGANIZATION — the number behind `Retry-After`.
   *
   * `Retry-After: 1` was a decoration: measured, the scan it was telling callers to wait out took
   * 1 470 ms, so a compliant client came back on the dot and was refused again. A caller's own
   * completed scans are the only honest estimate available, and they are already being timed.
   *
   * PER ORGANIZATION, because one number for the whole process is a SIZE ORACLE. The value is
   * literally "how long a whole-topic-log read takes here", and a dead-letter log's read time is
   * proportional to its length — so a single global EWMA answers "how much traffic does the other
   * tenant have" to anyone who can provoke a 429. Measured, with `org` configured and acme running a
   * 2 500 ms scan: globex, which had never scanned anything, was refused with `Retry-After: 3`. The
   * bucket is `callerOrg` — the SAME org the coalescing key and the host call use, so the advice a
   * caller gets is about the scans it can actually cause. A forged `x-gnl-org` therefore buys a fresh
   * empty bucket and no information, which is the point.
   *
   * BOUNDED at `EWMA_BUCKETS` and evicted LEAST-RECENTLY-USED: with header-resolved orgs the bucket
   * name comes from the request, so an unbounded map would be a memory leak a caller controls.
   * Eviction costs a caller nothing but the fallback below.
   *
   * A plain `Map` gives insertion order, and `set` on an existing key does NOT move it — so the first
   * version evicted first-SEEN rather than least-recently-used, and a hot old bucket went before a
   * cold new one. Measured: after 256 forged `x-gnl-org` values each completed one scan, acme's own
   * ~2 500 ms measurement was gone and it was answered from the fallback (`Retry-After` 3 → 5) by
   * callers it has no relationship with. Re-inserting on touch is what makes "recently used" mean
   * anything: a bucket touched DURING the noise now outlives the strangers that arrived before it.
   *
   * It does not, and cannot, save an IDLE tenant — with 256 buckets and 256 newcomers the map is
   * simply full, and that eviction happens under any policy. The measurement above conflated the two;
   * what the order actually buys is that being active protects you, which it previously did not. The
   * attack was never cheap either (256 scans must COMPLETE, minutes at concurrency 1) and never leaked
   * memory — only the accuracy of the hint — which is why the fix is three lines and not a redesign.
   *
   * NOT elapsed-adjusted ("your scan started 900 ms ago, come back in 600 ms"): under-shooting buys
   * the client a second 429, which is the failure being fixed. Clamped to [1 s, 60 s] — a whole
   * minute is already past the point where a client should be polling this endpoint at all.
   */
  const deadScanEwmaMs = new Map<string, number>();
  const EWMA_BUCKETS = 256;
  const recordDeadScan = (bucket: string, ms: number): void => {
    const prev = deadScanEwmaMs.get(bucket);
    // delete THEN set: that is the whole of the LRU. A bare `set` leaves an existing key where it
    // first landed in insertion order, which is the position eviction reads.
    deadScanEwmaMs.delete(bucket);
    deadScanEwmaMs.set(bucket, prev === undefined ? ms : Math.round(prev * 0.7 + ms * 0.3));
    while (deadScanEwmaMs.size > EWMA_BUCKETS) {
      const oldest = deadScanEwmaMs.keys().next();
      if (oldest.done) break;
      deadScanEwmaMs.delete(oldest.value);
    }
  };
  /**
   * WITH NO MEASUREMENT FOR THIS BUCKET the answer is the queue budget, not `1`.
   *
   * The very first 429 a deployment serves is the one a client is most likely to obey literally, and
   * it was the one with nothing behind it: `deadScanEwmaMs` started at 0, `Math.max(1, 0)` made it a
   * second, and the code's own comment called that value "a decoration" while still emitting it.
   * `deadScanQueueWaitMs` is a real number about this deployment — a refused caller has just failed
   * to reach the head of the queue within it, so "at least that long" is the weakest true statement
   * available. It is also the floor a host raises by raising the queue budget, rather than a constant.
   */
  const deadScanRetryAfter = (bucket: string): string => {
    const ewma = deadScanEwmaMs.get(bucket);
    // A refusal is a USE of this bucket: the caller being turned away is the one the estimate is for,
    // and it is exactly when losing it hurts. Refreshing here is what keeps a caller that is being
    // refused in a burst from having its own measurement evicted out from under it mid-burst.
    if (ewma !== undefined) { deadScanEwmaMs.delete(bucket); deadScanEwmaMs.set(bucket, ewma); }
    return String(Math.min(60, Math.max(1, Math.ceil((ewma ?? deadScanQueueWaitMs) / 1000))));
  };

  /** Tagged so the route can turn a rejected SHARED scan into the right status for every joiner. */
  const scanError = (code: 'dead_scan_busy' | 'dead_scan_timeout' | 'dead_scan_store_wedged', message: string): Error =>
    Object.assign(new Error(message), { gnlScanCode: code });

  /**
   * Stops WAITING on the host scan after `deadScanTimeoutMs`; it cannot stop the host computing.
   *
   * The AbortController is the cooperative half — a host whose `listDead` honours `ctx.signal` (a
   * Postgres driver's `AbortSignal`, `fetch`) really does stop. A host that ignores it keeps running,
   * and the point stands anyway: this promise settles, so the slot is released and the endpoint
   * reopens. That is the difference between a wedged store costing one request and costing the
   * process.
   *
   * WHAT IT CANNOT DO ON ITS OWN is keep the concurrency-one promise, and that is why the abandoned
   * scan is COUNTED here rather than forgotten. Releasing the slot while the host is still reading
   * means the next request starts a second real query; a caller in a loop turns "one wasted query"
   * into as many as it likes. The counter comes back down the moment the host's promise settles —
   * including with a rejection, which is why both handlers decrement — so a store that is merely slow
   * recovers by itself. See `deadScanMaxAbandoned` for what happens once it is up.
   */
  const withScanDeadline = <T>(work: Promise<T>, ac: AbortController): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        ac.abort();
        deadScanAbandoned++;
        const settle = (): void => { deadScanAbandoned--; };
        // Also the only handler that will ever be attached to `work` on this path — without it an
        // abandoned scan that eventually rejects is an unhandled rejection, which crashes some hosts.
        work.then(settle, settle);
        reject(scanError('dead_scan_timeout',
          `the dead-letter scan did not finish within ${deadScanTimeoutMs} ms and was abandoned — the `
          + 'event store is not answering. The scan slot has been released; nothing was changed.'));
      }, deadScanTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      work.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });

  /**
   * Copy ONLY these fields of a host record onto the wire — an allowlist, not a denylist.
   *
   * `rows.map(({ payload, error, ...rest }) => …)` named the two fields it knew about and forwarded
   * everything else. `StudioEvents` is a HOST duck-type: whatever object the host's `listDead`
   * returns is what gets spread. Measured — a host record carrying
   * `lastErrorDetail: "ssn '123-45-6789'"` reached a `catalog:read`-only caller verbatim, on the same
   * row as `errorRestricted: true`. An unknown field is not a known-safe field, and only the server
   * can decide which is which.
   */
  const isScalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  /**
   * The allowlist names a field AND the shape its declared type gives it, because naming alone is not
   * a boundary. Measured against the name-only version: the fix above moved `dbDsn` out of a host's
   * topic row, and putting the SAME data one level in walked straight back through —
   * `consumers: [{name: 'billing', dbDsn: 'postgres://u:pw@postgres/db', lastFailure: "ssn '123-45-6789'"}]`
   * was served whole to a `catalog:read`-only caller, as was
   * `attempts: {n: 8, workerHost: 'worker-3.internal', dsn: '…'}` on a dead-letter row. The row's own
   * `toJSON` is already skipped, but the FIELD VALUE's was still honoured, so a getter or a `toJSON`
   * on an allowlisted key was a second way in.
   *
   * Every shape here comes from the declared wire type, not from taste: `StudioDeadEvent` and
   * `StudioJob` are scalars end to end, and `StudioEventTopic.consumers` is `string[]` — "an inventory
   * of names". A value that does not match is DROPPED, not coerced and not stringified: the host
   * contradicted the type it declares, and there is no reading of `{n, dsn}` as an attempt count that
   * is safe to guess at. Dropping matches what an unrecognised field NAME already gets.
   *
   * IT IS A STRUCTURAL BOUNDARY, NOT A CONTENT ONE, and the difference is worth stating because the
   * fix reads like more than it is. Measured after it: `consumers: ["billing ssn 123-45-6789"]` and
   * `topic: "orders 123-45-6789"` still reach the wire, because a `string[]` of names is exactly what
   * the type asks for and studio cannot know what a consumer is called here. What the allowlist stops
   * is a host attaching data it never declared — a whole object, a getter, a `toJSON` — which is the
   * shape every measured leak on these routes actually had. A host that writes a secret into a field
   * whose declared purpose is a name is outside its reach, and that is the reason the two fields known
   * to carry host data (`error`, `payload`) are gated on a PERMISSION instead of on a shape.
   *
   * `status` is deliberately checked as a scalar and not against its three declared values: refusing
   * an unrecognised status would blank the one field that says whether a record is stuck, on exactly
   * the deployment whose host is behaving unexpectedly. Widening the type is the host's mistake to
   * see, not ours to hide.
   */
  const pickFields = <T extends object>(row: T, fields: readonly (readonly [string, 'scalar' | 'strings'])[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [f, shape] of fields) {
      const v = (row as Record<string, unknown>)?.[f];
      if (v === undefined) continue;
      if (shape === 'scalar') { if (isScalar(v)) out[f] = v; continue; }
      if (Array.isArray(v) && v.every((e) => typeof e === 'string')) out[f] = [...v];
    }
    return out;
  };
  /** The operational half of a quarantine record: how much is stuck, is it growing, has releasing helped. */
  const DEAD_EVENT_FIELDS = [
    ['id', 'scalar'], ['topic', 'scalar'], ['consumer', 'scalar'], ['status', 'scalar'],
    ['attempts', 'scalar'], ['at', 'scalar'], ['releasedAt', 'scalar'], ['releases', 'scalar'],
  ] as const;
  /** Exactly `StudioJob` — the four fields the real `@gnldev/queue.listJobs` returns. */
  const JOB_FIELDS = [['id', 'scalar'], ['type', 'scalar'], ['status', 'scalar'], ['attempts', 'scalar']] as const;
  /** Exactly `StudioEventTopic` — the inventory, and nothing the host hung off the same object. */
  const TOPIC_FIELDS = [['topic', 'scalar'], ['consumers', 'strings']] as const;

  /**
   * The `(topic, consumer)` inventory the dead-letter list has to be pointed at. Optional on the host
   * side; an empty list means the view asks for a topic and consumer as free text instead.
   *
   * PROJECTED through an allowlist, like `/dead-events` and `/jobs`. It was the one route in this
   * group still returning the host object verbatim, and the hole is identical rather than analogous:
   * `StudioEventTopic` is a duck-type, so a host that builds the inventory from its own quarantine
   * rows attaches whatever those rows carry. Measured, a host returning
   * `{topic, consumers, sampleFailure: "ssn '123-45-6789'", dbDsn: 'postgres://u:pw@postgres/db'}` — a
   * `catalog:read`-only caller received all four fields. Nothing about "an inventory of names" makes
   * it safe; what makes it safe is that the server, not the host, decides which names leave.
   */
  app.get('/dead-events/topics', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    const ev = hostFor(c, 'events');
    if (!ev?.topics) return c.json([]);
    { const denied = requireScopedHost(c, 'events'); if (denied) return denied; }
    const inventory = await ev.topics({ orgId: callerOrg(c) });
    // Reading an allowlisted key can THROW: `topic` may be a getter, and this is somebody else's
    // object. Measured, one that threw answered 500 `Internal Server Error` with a stack pointing into
    // `pickFields`. The dead-letter list two routes down already defends the same duck-type against
    // `[null, 42]` for the same reason; the argument there — "a host duck-type either is defended
    // against or is not" — does not stop at this route. A row that cannot be read is skipped rather
    // than failing the whole inventory: the other topics are still true, and an operator looking at a
    // wedged store needs the part that answers.
    const projected: Record<string, unknown>[] = [];
    for (const t of inventory) {
      try { projected.push(pickFields(t, TOPIC_FIELDS)); } catch { /* unreadable row: not an inventory entry */ }
    }
    return c.json(projected);
  });

  /**
   * Quarantined deliveries for one topic+consumer (the host typically wraps @gnldev/events'
   * `listDeadEvents`). Both parameters are REQUIRED and validated before anything else is consulted:
   * a request that names no consumer is malformed whether or not this deployment has an event bus,
   * and answering it with an empty list would read as "nothing is quarantined".
   *
   * EXPENSIVE — `listDeadEvents` scans the entire topic log and does a `get` per event. Nothing here
   * polls it, the UI refreshes it only on an explicit operator action, and `deadScans` above caps the
   * damage a caller that ignores both can do.
   *
   * THE PAYLOAD IS NOT PART OF THE DEFAULT ANSWER, and that is a correctness fix rather than a
   * preference. This route requires `catalog:read`, the CONFIGURATION permission;
   * `StudioDeadEvent.payload` is whatever the producer emitted, which is customer data by definition.
   * Measured with a grant of exactly `['runs:read','catalog:read']`: `GET /threads` → 403
   * `missing threads:read`, while `GET /dead-events` → 200 with `{"customerEmail":…,"ssn":…}` in
   * every row. Two things now have to be true before a body leaves this process — the caller ASKED
   * (`?payload=1`) and the caller MAY (`payloads:read`) — and a caller that asked without the
   * permission is told so per record (`payloadRestricted: true`) rather than losing the list, because
   * reading the quarantine is legitimately part of `catalog:read` and only the bodies are not.
   *
   * `error` IS GATED TOO, and it took a second measurement to see why. It was left behind on purpose
   * when the payload gate went in — "the only evidence column, and Studio cannot clean someone else's
   * string" — which is true and was not enough. Re-measured end to end against a real quarantine
   * (@gnldev/events `String(err?.message ?? err)`, a handler that quoted the value it rejected the way
   * every validation library does), the answer to `['runs:read','catalog:read']` was:
   *
   *   [{"error":"ValidationError: ssn '123-45-6789' invalid for customer jane@customer.example",
   *     "attempts":2,…,"payloadRestricted":true}]
   *
   * One row, contradicting itself. The SSN the gate exists to withhold travelled in the field beside
   * the flag announcing it had been withheld — and in the DEFAULT answer, so unlike `payload` it did
   * not even need asking for. So `error` moves behind `payloads:read` as well.
   *
   * NO `?payload=1`-STYLE OPT-IN FOR IT, deliberately. The opt-in guards `payload` because a body is
   * bulk data a client can receive by accident; `error` is one short field the table renders in every
   * row, and an opt-in would blank that column for every caller including the ones entitled to it.
   * The permission is the whole gate here.
   *
   * REJECTED: truncating `error` to N characters instead of gating it. It does not work, and the
   * reason is measurable rather than aesthetic — PII arrives at the FRONT of a validation message.
   * `ValidationError: ssn '123-45-6789'` is 34 characters; `ECONNREFUSED 10.0.0.5:5432` is 26 and
   * `502 Bad Gateway from https://api.stripe.com/v1/charges` is 53. Every threshold that keeps the
   * short infrastructure errors readable also keeps the whole SSN, and every threshold that cuts the
   * SSN cuts them too. There is no N that separates the two, so the number would only be there to
   * look like a control.
   *
   * WHAT A CALLER WITHOUT THE PERMISSION STILL GETS, because "the list survives" has to mean
   * something: id, topic, consumer, status, attempts, releases and both timestamps — enough to answer
   * "how much is stuck, is it growing, has releasing it helped", which is the question an operator
   * who may not read customer data is entitled to an answer to. It does not answer "why", and that is
   * the point of the split rather than a shortfall of it: the why is in the payload and in the text
   * the handler wrote about the payload. @gnldev/events also logs the full error to the host's own
   * console at quarantine time, so the answer exists for whoever may read the logs.
   */
  app.get('/dead-events', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    const topic = c.req.query('topic');
    const consumer = c.req.query('consumer');
    if (!topic || !consumer) {
      return c.json({
        error: 'both `topic` and `consumer` are required — a topic fans out, so an event carries one '
          + 'dead-letter record per consumer and only the pair names a single list',
      }, 400);
    }
    if (!events) return c.json([]);
    { const denied = requireScopedHost(c, 'events'); if (denied) return denied; }
    const ev = hostFor(c, 'events')!;
    const orgId = callerOrg(c);
    // Keyed on the ORGANIZATION as well as the pair: coalescing two callers onto one scan must never
    // hand one organization the answer computed for another.
    // Encoded as an array, NOT joined on a delimiter. Any single delimiter character can be forged
    // by the caller: this used to join on a NUL, and a `%00` in the query string decodes to exactly
    // that — so `topic=a%00b&consumer=c` and `topic=a&consumer=b%00c` built the SAME key, coalesced
    // onto one scan, and the second caller was handed the first one's rows with a 200 (measured).
    // JSON encoding is unambiguous because the encoder escapes whatever the parts contain. It is
    // also the reason the delimiter is gone from the source: written literally, a NUL is invisible
    // in a diff and in review. Same class of bug @gnldev/events escapes its own key parts for.
    const key = JSON.stringify([orgId ?? '', topic, consumer]);
    // The SAME org, for the same reason, everywhere a number about this caller's scans is produced:
    // the coalescing key above, the host call below, and the `Retry-After` bucket.
    const bucket = orgId ?? '';
    let scan = deadScans.get(key);
    if (!scan) {
      // The store has stopped answering and there are already `deadScanMaxAbandoned` reads out there
      // that nobody is waiting for. Starting another is not a retry, it is a second victim.
      if (deadScanAbandoned >= deadScanMaxAbandoned) {
        return c.json({
          error: `the event store is not answering — ${deadScanAbandoned} dead-letter scans have already `
            + 'passed their deadline and are still outstanding, so no new whole-topic-log read is being '
            + 'started. Nothing was changed.',
          code: 'dead_scan_store_wedged',
        }, 503, { 'Retry-After': deadScanRetryAfter(bucket) });
      }
      // EVERYTHING from here to `deadScans.set` is synchronous, and that is load-bearing rather than
      // stylistic: the admission record and the shared promise have to be published in the same tick
      // the decision is taken. An `await` in between (waiting for the slot BEFORE registering) meant
      // that a second identical request, arriving on the next microtask, saw an owner but no promise
      // to join — and the caller was refused for a scan that was about to be its own.
      //
      // `who === undefined` = a caller this process cannot name (see `deadScanCaller`). It is charged
      // no admission at all and goes straight to the FIFO queue; the only refusal it can see is the
      // saturation one, which is a true statement about the deployment rather than a false one about
      // a scan it never started.
      const who = deadScanCaller(c);
      if (who !== undefined) {
        if ((deadScanOutstanding.get(who) ?? 0) >= DEAD_SCAN_PER_CALLER) {
          return c.json({
            error: `you already have ${DEAD_SCAN_PER_CALLER} dead-letter scans in flight — this endpoint `
              + 'reads a whole topic log, so a caller may hold only a few at once. Wait for one, or retry '
              + 'after `Retry-After`.',
            code: 'dead_scan_busy',
          }, 429, { 'Retry-After': deadScanRetryAfter(bucket) });
        }
        deadScanOutstanding.set(who, (deadScanOutstanding.get(who) ?? 0) + 1);
      }
      const ac = new AbortController();
      scan = (async () => {
        const slot = await acquireDeadScanSlot(who !== undefined);
        if (slot !== 'slot') {
          throw scanError('dead_scan_busy', slot === 'full'
            ? 'the dead-letter scanner is saturated — this deployment runs one whole-topic-log read at a '
              + `time and ${deadScanQueueDepth} requests are already waiting for it. Retry after `
              + '`Retry-After`.'
            : 'the dead-letter scanner is saturated — this deployment runs one whole-topic-log read at a '
              + 'time and the queue did not clear in time. Retry after `Retry-After`.');
        }
        const startedAt = Date.now();
        try {
          // The SAME brake, re-read now that the slot is actually held. Checking it only at the door
          // (above, before this closure) let the queue walk straight past it: a request admitted when
          // the counter was 0 can sit in the FIFO while the scans ahead of it time out, and it then
          // starts a fresh whole-log read against a store already known to be wedged. Measured with
          // `timeoutMs 300 < queueWaitMs 5000` and 20 concurrent requests: 17 unwatched full-log reads
          // went out and the counter reported 9 outstanding, against `maxAbandonedScans: 2`.
          //
          // Unreachable on the defaults (30 s deadline > 5 s queue wait, so nothing waits long enough
          // to overtake the brake) — which is exactly why it was worth writing down: the two options
          // are documented independently and neither says the brake stops working when one is set
          // above the other. Inside the `try`, so the `finally` below returns the slot.
          if (deadScanAbandoned >= deadScanMaxAbandoned) {
            throw scanError('dead_scan_store_wedged',
              `the event store is not answering — ${deadScanAbandoned} dead-letter scans passed their `
              + 'deadline while this request waited for the scan slot, so it was not started. Nothing '
              + 'was changed.');
          }
          const out = await withScanDeadline(
            (async () => ev.listDead(topic, consumer, { orgId, signal: ac.signal }))(),
            ac,
          );
          // ONLY a scan that actually finished is evidence of what a scan costs. In `finally` this
          // also ran on the timeout path, where the elapsed time is `deadScanTimeoutMs` by
          // construction — the deadline, not a measurement. Measured: one 4 s timeout, then a real
          // 10 ms scan, and the next refused caller was told `Retry-After: 5`. A host failure is
          // excluded for the mirror-image reason: a store that throws in 1 ms would drag the estimate
          // down and buy a compliant client a 429 it was told to expect not to get.
          recordDeadScan(bucket, Date.now() - startedAt);
          return out;
        } finally {
          releaseDeadScanSlot();
        }
      })().finally(() => {
        deadScans.delete(key);
        if (who !== undefined) {
          const n = (deadScanOutstanding.get(who) ?? 1) - 1;
          if (n > 0) deadScanOutstanding.set(who, n); else deadScanOutstanding.delete(who);
        }
      });
      deadScans.set(key, scan);
    }
    let rows: StudioDeadEvent[];
    try {
      rows = await scan;
    } catch (e) {
      // A SHARED scan's failure has to reach every joiner as the same answer, so the status is
      // reconstructed from the error rather than decided where it was thrown.
      const code = (e as { gnlScanCode?: string })?.gnlScanCode;
      if (code === 'dead_scan_busy') {
        return c.json({ error: (e as Error).message, code }, 429, { 'Retry-After': deadScanRetryAfter(bucket) });
      }
      // 504 and not 500: nothing here is broken, the store upstream did not answer. Same distinction
      // the provider-error mapping makes elsewhere in this file.
      if (code === 'dead_scan_timeout') return c.json({ error: (e as Error).message, code }, 504);
      // The post-slot re-read of the abandoned-scan brake. Same status and code as the door check, so
      // a client cannot tell — and should not have to — which of the two refused it.
      if (code === 'dead_scan_store_wedged') {
        return c.json({ error: (e as Error).message, code }, 503, { 'Retry-After': deadScanRetryAfter(bucket) });
      }
      throw e; // a real host failure — unchanged, the framework's 500
    }
    // AFTER the await, deliberately: the scan above may be SHARED with another request, so the
    // decision about what leaves this process has to be taken per request. Two callers coalesced onto
    // one scan get different answers here if they carry different grants.
    //
    // The permission is now checked UNCONDITIONALLY, where it used to be checked only for a caller
    // that asked for bodies. That ordering existed so nobody was measured against a permission they
    // did not need — and `error` is exactly the case that made the premise false: it ships in the
    // default answer, so every caller needs measuring against `payloads:read` whether or not they
    // asked for a body.
    const mayReadData = await allowP(c.req.raw, 'payloads:read');
    const asked = c.req.query('payload') === '1';
    return c.json(rows.map((row) => {
      // ALLOWLIST (`DEAD_EVENT_FIELDS`), not the `{ payload, error, ...rest }` this replaces. The rest
      // spread forwarded every field the host happened to put on the record, and a host record is not
      // this server's schema — see `pickFields`.
      const out = pickFields(row, DEAD_EVENT_FIELDS);
      // `errorRestricted` is set only when there was an error to withhold — it is a statement about
      // THE RECORD ("this one has failure text you may not read"), so claiming it for a record with
      // no error would be inventing one. `payloadRestricted` below is unconditional on purpose: it
      // answers a different question, about the REQUEST ("you asked for bodies; you may not have
      // them"), which is true whatever the individual record turned out to hold.
      //
      // `row?.` for the same reason `pickFields` has it, and it was inconsistent without it: the
      // allowlist above tolerated a host record that is `null` or a scalar, and the two lines below
      // then threw on it — measured, a `listDead` returning `[null, 42]` answered 500. It is not a
      // denial of service (the slot is released either way), which is exactly why it was worth
      // fixing rather than arguing about: a host duck-type either is defended against or is not.
      if (row?.error !== undefined) {
        if (mayReadData) out.error = row.error;
        else out.errorRestricted = true;
      }
      if (asked) {
        if (mayReadData) { if (row?.payload !== undefined) out.payload = row.payload; }
        else out.payloadRestricted = true;
      }
      return out;
    }));
  });

  /**
   * Release a quarantined event back for delivery to ONE consumer (the host typically wraps
   * @gnldev/events' `retryDeadEvent`).
   *
   * `false` → 409, the same shape as `queue.retry`'s `null`: there was nothing to release because the
   * event was never quarantined, or it has since been delivered. What differs from the queue is the
   * AFTERMATH — retry opens a new job and leaves two rows, a release stamps the existing record and
   * leaves one. The audit target is the event id with the topic+consumer in `detail`, because the id
   * on its own does not identify the record that changed.
   */
  app.post('/dead-events/release', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const ev = hostFor(c, 'events');
    if (!ev?.release) {
      return c.json({ error: 'dead-event release is not supported (events not given or release not implemented)' }, 501);
    }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { topic?: unknown; consumer?: unknown; id?: unknown };
    const { topic, consumer, id } = body;
    if (typeof topic !== 'string' || !topic || typeof consumer !== 'string' || !consumer || typeof id !== 'string' || !id) {
      return c.json({ error: 'topic, consumer and id (non-empty strings) are all required — a dead-letter record is addressed by the triple, not by the event id' }, 400);
    }
    // Same reason as the queue's: releasing another organization's quarantined event re-runs that
    // organization's handler.
    { const denied = requireScopedHost(c, 'events'); if (denied) return denied; }
    if (!(await ev.release(topic, consumer, id, { orgId: callerOrg(c) }))) {
      return c.json({
        error: `event '${id}' is not releasable for consumer '${consumer}' on topic '${topic}' — it was never `
          + 'quarantined, or it has since been delivered',
      }, 409);
    }
    await audit(c, 'event.release', id, { topic, consumer });
    return c.json({ ok: true });
  });

  // ── Cache (if cache is given): hit/miss ratio + manual invalidate (@gnldev/cache stats()/invalidate() duck-type) ──
  app.get('/cache/stats', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!cache) return c.json({ hits: 0, misses: 0, hitRate: 0, size: 0 });
    { const denied = requireScopedHost(c, 'cache'); if (denied) return denied; }
    return c.json(await hostFor(c, 'cache')!.stats({ orgId: callerOrg(c) }));
  });

  // Manual invalidate: if body.key is given, only that key; if not (best-effort — CacheStore doesn't
  // offer key enumeration), all keys the host knows about are removed (see StudioCache.invalidate).
  app.post('/cache/invalidate', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const ca = hostFor(c, 'cache');
    if (!ca?.invalidate) return c.json({ error: 'cache invalidate is not supported (cache not given or invalidate not implemented)' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { key?: unknown };
    // The org travels with it. With no key AND no organization the host wipes everything it knows —
    // measured from an acme-bound admin: `{ok:true,deleted:{removed:9}}`, every organization's cache
    // gone in one call. Studio cannot scope a host's cache itself; it can stop hiding whose request it
    // was, which is what lets the host scope it.
    { const denied = requireScopedHost(c, 'cache'); if (denied) return denied; }
    const deleted = await ca.invalidate(body.key, { orgId: callerOrg(c) });
    await audit(c, 'cache.invalidate', body.key !== undefined ? String(body.key) : '*', { deleted });
    return c.json({ ok: true, deleted });
  });

  // ── Scheduler (@gnldev/scheduler trigger introspection): a READ of the store's trigger rows, it needs NO separate
  // running scheduler instance (see @gnldev/scheduler's `listTriggers` — the SAME `triggers` rows pollScheduler
  // fires, never MUTATED here). Returns an empty list if the journal isn't writable, or the host doesn't use
  // @gnldev/scheduler at all (its tables were never created; the read creates none).
  /*
   * TWO OF ITS FIELDS ARE NOT CONFIGURATION, and they are the same two the dead-letter route gates.
   * `TriggerInfo.input` is the scheduled workflow's own argument, verbatim — the exact analogue of
   * `StudioDeadEvent.payload`, and per-customer whenever a trigger is. `TriggerInfo.lastError` is
   * `String(err?.message ?? err)` from the host's own workflow (the trigger row's `last_error`), which
   * ran ON that input, so it can quote it the same way a handler's does.
   *
   * This route used to return `listTriggers()` VERBATIM under `catalog:read` alone. Gating the event
   * body while a scheduled body walked out of the next endpoint would be a patch, not a rule — the
   * rule is that `catalog:read` is the configuration permission and `payloads:read` is the one for
   * what flows through it.
   *
   * `input` gets no `…Restricted` marker and `lastError` does: nothing in the UI has ever rendered
   * `input` (it was pure over-exposure, so its absence cannot be misread), while `lastError` IS
   * rendered under a failed trigger, where a missing one would read as "failed for no stated reason".
   */
  app.get('/scheduler/triggers', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json([]);
    // The store-made object (its port): the bridge `reader` and the `asReaderJournal` Proxy carry none.
    // Triggers live in the root (the poller reads them there) and the store lists them fleet-wide: an organization's
    // request sees its own (`orgId`), never another's; the root sees them all, as the root journal's listing did.
    const org = orgALS.getStore();
    const all = await listTriggers(storeSource as Journal);
    const triggers = org === undefined ? all : all.filter((t) => t.orgId === org);
    if (await allowP(c.req.raw, 'payloads:read')) return c.json(triggers);
    // A canceled trigger's `lastError` is the store's own text, not the workflow's: it quotes nothing.
    return c.json(triggers.map(({ input: _input, lastError, ...rest }) => ({
      ...rest,
      ...(lastError === undefined ? {} : rest.status === 'canceled' ? { lastError } : { lastErrorRestricted: true as const }),
    })));
  });

  // ── Knowledge / vector search (if vectors is given) ────────────────────────────
  app.post('/knowledge/search', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    // AND `payloads:read`, because the response IS customer data. `catalog:read` is the CONFIGURATION
    // permission — agents, tools, workflows, policy — and it is what an admin reads before granting.
    // This route returns indexed corpus text verbatim: measured, an acme-bound identity got back
    // `[{"text":"globex private doc"}]`. Every other route in this file that reaches through the
    // configuration to the data behind it (a dead-letter body, a scheduled trigger's input) is gated
    // the same way; this one was the exception that made `catalog:read`'s own description false.
    //
    // ROUTE-LEVEL, not a field projection like its siblings: there is no `textRestricted: true` worth
    // returning, because a search result without its text is not a narrower answer, it is no answer.
    //
    // BACKWARD COMPATIBLE by construction, same as when `payloads:read` was introduced: `*:read`
    // matches it through the wildcard every named read uses, and every role preset starts from
    // `*:read`. Only an admin who deliberately narrowed someone to a named subset has to add it.
    if (!(await allowP(c.req.raw, 'payloads:read'))) return deny(c.req.raw, 'read');
    if (!vectors) return c.json([]);
    { const denied = requireScopedHost(c, 'vectors'); if (denied) return denied; }
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { query?: string; topK?: number };
    if (!body.query?.trim()) return c.json([]);
    // The host owns the index, so only the host can filter it — but it needs to know who asked.
    return c.json(await hostFor(c, 'vectors')!.search(body.query, body.topK, { orgId: callerOrg(c) }));
  });

  // ── Workflows (if gnl.listWorkflows or the workflows option is given) ──────────
  app.get('/workflows', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    const rawCode = gnl?.listWorkflows ? await gnl.listWorkflows() : (workflows ? await workflows.listWorkflows() : []);
    const code: WorkflowMeta[] = rawCode.map((w) => ({ ...w, source: 'code' as const, ...(workflowInputs?.[w.name] ? { input: workflowInputs[w.name] } : {}) }));
    // The managed half only. Code workflows come from the process, not from an organization's data, so they
    // stay listed — refusing the whole route would take the code list away over an unrelated option.
    // Measured before this: an acme-bound admin's `GET /workflows` returned globex's definition
    // including its prompt template.
    const wfList = wfStoreFor(c);
    const managed: WorkflowMeta[] = wfList
      ? (await wfList.list()).map((d) => ({ name: d.name, description: d.description, steps: d.steps.map((s) => ({ id: s.id, kind: 'agent' })), source: 'managed' as const }))
      : [];
    const codeNames = new Set(code.map((w) => w.name));
    return c.json([...code, ...managed.filter((m) => !codeNames.has(m.name))]);
  });

  // Run a workflow durably (admin) — give input, get step results back.
  app.post('/workflows/:name/run', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { input?: unknown; runId?: string; maxSteps?: number; dryRun?: boolean; resume?: Record<string, unknown> };
    // Try code-defined first.
    if (gnl?.runWorkflow) {
      const codeNames = gnl.listWorkflows ? (await gnl.listWorkflows()).map((w) => w.name) : [];
      if (codeNames.includes(name)) {
        if (body.dryRun) return c.json({ error: 'dry-run is only supported for managed workflows — code workflows require the real engine' }, 501);
        try {
          // P0.4: forward resume alongside runId/maxSteps (typed HITL payload — see StudioAgentRunner.runWorkflow).
          const wfOpts = {
            ...(body.runId ? { runId: body.runId } : {}),
            ...(body.maxSteps != null ? { maxSteps: body.maxSteps } : {}),
            ...(body.resume ? { resume: body.resume } : {}),
          };
          return c.json({ ok: true, ...(await gnl.runWorkflow(name, body.input, Object.keys(wfOpts).length ? wfOpts : undefined, callbackCtx(c))) });
        } catch (e: any) {
          // The taxonomy of the agent routes: one error, one shape on both surfaces.
          return runErrorResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
        }
      }
    }
    // Managed workflow — compile it and run with the REAL engine (same journaling/suspend as code workflows).
    const wf = wfStoreFor(c);
    if (canRunManaged && wf && (await wf.get(name))) {
      try {
        const runId = body.runId ?? `${body.dryRun ? 'dry-' : ''}wf-${name}-${Date.now()}`;
        return c.json({ ok: true, ...(await runManaged(wf!, name, body.input, runId, body.maxSteps, body.dryRun, (n) => managedOverrides(n, c), body.resume, callbackCtx(c))) });
      } catch (e: any) {
        return runErrorResponse(c, e) ?? c.json({ error: errorTextOf(e) }, 400);
      }
    }
    if (wf && !compileWorkflow && (await wf.get(name)))
      return c.json({ error: 'running a managed workflow requires compileWorkflow (@gnldev/studio/workflow)' }, 501);
    if (!gnl?.runWorkflow && !canRunManaged) return c.json({ error: 'workflow execution is not enabled' }, 501);
    { const denied = wfStoreRefusal(c); if (denied) return denied; }
    return c.json({ error: `workflow '${name}' not found` }, 404);
  });

  // Run a workflow LIVE (admin) — SSE: streams in real time as steps land in the journal (poll-to-stream).
  //
  // NOTE on `isWorkflowStepKey`: three places below list `<runId>:wf:*` and turn each key into a row.
  // All three filtered exactly one name, `_suspend`, so every other bookkeeping key was rendered as a
  // step the workflow never had: `_canceled`, `_resume:<waitId>`, a retry's `<id>:attempts`, and a
  // substitution marker `<id>:_fallback`. @gnldev/workflow's `isEngineRecordKey` draws exactly this
  // distinction, its fork sweep calls it, and `isWorkflowStepKey` is its negation (see there).
  // The reader did not. A run whose retry fell back showed four rows for one step.
  // Without changing the engine: start runWorkflow + poll the `<runId>:wf:*` keys. Requires listKeys+get.
  // What-if fork (workflow): copy the output of the first `upto` steps to a new runId → with the same
  // input, the copied ones REPLAY on resume, and the selected step onward re-runs. The workflow
  // counterpart of the agent fork (forkRun) — "what-if" analysis that can't be copied without a journal.
  app.post('/workflows/:name/runs/:id/fork', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'wf run fork requires a store (the host gave Studio no store)' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const src = decodeURIComponent(c.req.param('id'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { upto?: number; newRunId?: string };
    // Step order: code workflow metadata → otherwise the managed definition.
    let stepIds: string[] | undefined;
    if (gnl?.listWorkflows) stepIds = (await gnl.listWorkflows()).find((w) => w.name === name)?.steps.map((s) => s.id);
    if (!stepIds?.length && workflows) stepIds = (await workflows.listWorkflows()).find((w) => w.name === name)?.steps.map((s) => s.id);
    { const wf = wfStoreFor(c); if (!stepIds?.length && wf) stepIds = (await wf.get(name))?.steps.map((s) => s.id); }
    if (!stepIds?.length) {
      const denied = wfStoreRefusal(c); if (denied) return denied;
      return c.json({ error: `workflow '${name}' not found` }, 404);
    }

    const upto = Math.max(0, Math.min(body.upto ?? stepIds.length, stepIds.length));
    const keep = new Set(stepIds.slice(0, upto));
    // On the store (B8, "fork a workflow run from Studio"): the source (a run of another kind is not found), the fork
    // BORN its source's (its id the caller's or the engine's pick, through the run-id gate) before a single row is
    // copied, then each kept step's rows (its nested, parallel, branch, loop and foreach rows with it; no counter, no
    // claim). Through the request's store-made view (its organization).
    // An id that already names a run is refused: the fork would mix two histories.
    let r: Awaited<ReturnType<typeof forkWorkflowRunFromStudio>>;
    try {
      r = await forkWorkflowRunFromStudio(scopedStoreNow() as unknown as Journal, {
        sourceRunId: src, workflowName: name, keptStepIds: [...keep], topLevelStepIds: stepIds, ...(body.newRunId !== undefined ? { newRunId: body.newRunId } : {}),
      });
    } catch (e) {
      if ((e as { name?: unknown })?.name === 'ForkDestinationError') return c.json({ error: (e as Error).message }, 409);
      throw e;
    }
    if (r.outcome === 'not-found') return c.json({ error: `run '${src}' not found` }, 404);
    const dst = r.newRunId;
    const copied = r.copied;
    await audit(c, 'fork', src, { workflow: name, upto, newRunId: dst });
    return c.json({ ok: true, newRunId: dst, copied, keptSteps: [...keep] });
  });

  app.post('/workflows/:name/run-stream', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'streaming requires a store (the host gave Studio no store)' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { input?: unknown; runId?: string };
    const runId = body.runId || `wf-${name}-${Date.now()}`;

    // Code or managed? → pick the right starter. Both journal to `${runId}:wf:*` → poll-to-stream is shared.
    const codeNames = gnl?.listWorkflows ? (await gnl.listWorkflows()).map((w) => w.name) : [];
    const isCode = codeNames.includes(name);
    const wf = wfStoreFor(c);
    let begin: (() => Promise<any>) | null = null;
    if (isCode && gnl?.runWorkflow) {
      const runWf = gnl.runWorkflow.bind(gnl); // unbound method → loses this; bind it.
      // The organization, exactly as the managed branch below and the non-streaming sibling (:4941)
      // hand it over. A code workflow reached the runner as a call from nobody.
      begin = () => runWf(name, body.input, { runId }, callbackCtx(c));
    } else if (!isCode && canRunManaged && wf && (await wf.get(name))) {
      begin = () => runManaged(wf!, name, body.input, runId, undefined, undefined, (n) => managedOverrides(n, c), undefined, callbackCtx(c));
    }
    if (!begin) {
      if (wf && !compileWorkflow && (await wf.get(name)))
        return c.json({ error: 'running a managed workflow requires compileWorkflow (@gnldev/studio/workflow)' }, 501);
      if (!gnl?.runWorkflow && !canRunManaged) return c.json({ error: 'workflow execution is not enabled' }, 501);
      { const denied = wfStoreRefusal(c); if (denied) return denied; }
      return c.json({ error: `workflow '${name}' not found` }, 404);
    }

    // The run's recorded steps are its rows on the store (B8), read through the request's store-made view (taken here,
    // in the request's scope, before the stream's callback runs).
    const view = scopedStoreNow();
    const start = begin;
    return sseResponse(c, async (stream) => {
      await stream.writeSSE({ event: 'start', data: JSON.stringify({ runId }) });
      const seen = new Set<string>();
      const emitNew = async () => {
        const rows = await listWorkflowStepRows(view, runId).catch(unlessPortMissing<{ stepId: string; output: unknown; at: number }[]>([]));
        for (const r of rows) {
          if (seen.has(r.stepId)) continue;
          seen.add(r.stepId);
          await stream.writeSSE({ event: 'step', data: JSON.stringify({ stepId: r.stepId, output: r.output, ts: Date.now() }) });
        }
      };
      let settled = false;
      let result: any;
      let error: any;
      const p = start()
        .then((r) => { result = r; })
        .catch((e) => { error = e; })
        .finally(() => { settled = true; });
      while (!settled && !stream.aborted) { await emitNew(); await stream.sleep(120); }
      await p;
      await emitNew(); // final steps the poll didn't catch up to
      // The refusal's body is the one every door gives (`endAnswerOf`): its code and detail beside the sentence.
      if (error) await stream.writeSSE({ event: 'error', data: JSON.stringify(endAnswerOf(error)?.body ?? { error: errorTextOf(error) }) });
      // One event for each way the call can end. `done` is a completed run's alone.
      else await stream.writeSSE({ event: result?.canceled ? 'canceled' : result?.suspended ? 'suspended' : result?.paused ? 'paused' : 'done', data: JSON.stringify(result ?? { runId }) });
    });
  });

  // ── A workflow's side-effect steps in doubt ─────────────────────────────────
  // Its body threw or was cut off, so whether its effect happened is not known; no run starts it again unasked. Listed whatever
  // the run reads (a failed one too), and answered here in `gnl pending`'s words. `?runId=`: that run's alone.
  app.get('/steps-in-doubt', async (c) => refusingPortless(c, async () => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    const runId = c.req.query('runId') || undefined;
    return c.json({ items: await stepsInDoubt(scopedStoreNow() as unknown as Journal, runId !== undefined ? { runId } : {}) });
  }));
  // `{ runId, stepKey, happened: true, output }`: it happened; `output` is what the step returned (the next step reads it), said on
  // purpose, `null` included. `{ …, happened: false, confirmed: true }`: it did not, and the warning was read (AM2).
  app.post('/steps-in-doubt/answer', async (c) => {
    if (!(await allowP(c.req.raw, 'run:write'))) return deny(c.req.raw, 'write');
    if (!writable) return c.json({ error: 'answering a step requires a store (the host gave Studio no store)' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { runId?: unknown; stepKey?: unknown; happened?: unknown; output?: unknown; confirmed?: unknown } | null;
    if (typeof body?.runId !== 'string' || typeof body.stepKey !== 'string' || typeof body.happened !== 'boolean') return c.json({ error: 'runId, stepKey and happened (true or false) are required' }, 400);
    if (body.happened && !('output' in body)) return c.json({ error: '"it happened" needs `output`: what the step returned, null when it returned nothing. The next step reads it. Nothing was recorded.' }, 400);
    if (!body.happened && body.confirmed !== true) return c.json({ error: `${DID_NOT_RUN_CONFIRMATION} To answer "it did not happen", send confirmed: true.` }, 400);
    const { runId, stepKey } = body;
    const view = scopedStoreNow() as unknown as Journal;
    const step = (await stepsInDoubt(view, { runId })).find((x) => x.stepKey === stepKey);
    if (!step) return c.json({ error: `step '${stepKey}' of run '${runId}' is not in doubt now` }, 404);
    if (!(await resolveStepInDoubt(view, step, body.happened ? { kind: 'landed', output: body.output } : { kind: 'never-fired' }))) {
      return c.json({ error: 'the answer was not taken: the step changed since it was listed, or its claim may still be at work. Nothing was recorded.' }, 409);
    }
    await audit(c, 'workflow.step.answer', runId, { stepKey, happened: body.happened });
    return c.json({ ok: true, runStatus: step.runStatus });
  });

  // The status of a workflow RUN (step outputs + suspend, from the journal) — open a past run / replay.
  app.get('/workflows/run/:runId', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ error: 'wf run state requires a store (the host gave Studio no store)' }, 501);
    const runId = decodeURIComponent(c.req.param('runId'));
    // On the store (B8): the run's recorded steps in the order they started (those of one millisecond by name), and its suspend when its status is
    // `suspended` (the step, the waitId and the reason it suspended with). `status` says how it ended, or that it has
    // not: a run that executes has no workflow status, and the run's own row says `running`.
    const view = scopedStoreNow();
    const steps = (await listWorkflowStepRows(view, runId)).map((r) => ({ stepId: r.stepId, output: r.output }));
    const st = await workflowRunStatusOf(view, runId);
    const suspend = st?.status === 'suspended' ? { stepId: st.stepId, waitId: st.waitId, reason: st.reason } : null;
    const outcome = await readRunOutcome(view as never, runId);
    const status = st?.status ?? outcome?.status;
    const inDoubt = await stepsInDoubt(view as unknown as Journal, { runId });
    const leftOpen = status === 'failed' && (await runLeftOpen(view as unknown as Journal, runId));
    return c.json({
      runId, steps, suspended: !!suspend, suspend,
      ...(inDoubt.length ? { inDoubt } : {}), ...(leftOpen ? { leftOpen } : {}),
      ...(status !== undefined ? { status } : {}), ...(st?.stepId !== undefined ? { stepId: st.stepId } : {}),
      ...(status === 'canceled' && st?.reason !== undefined ? { reason: st.reason } : {}),
      ...(status === 'failed' && outcome?.error !== undefined ? { error: outcome.error } : {}),
    });
  });

  // Lists ALL runs of a workflow (persistent history; server-side instead of localStorage).
  // Extracts `wf-<name>-` prefixed runIds from the journal (pure-wf runs don't land in listRuns → listKeys).
  app.get('/workflows/:name/runs', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ error: 'wf run listing requires a store (the host gave Studio no store)' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const limit = Math.max(1, Math.min(500, Number(c.req.query('limit')) || 100));
    const prefix = `wf-${name}-`;
    // Disambiguate sibling workflow prefix collisions (wf-order-… ⊃ wf-order-fulfillment-…).
    const siblings = gnl?.listWorkflows ? (await gnl.listWorkflows()).map((w) => w.name) : [];
    const longerSibs = siblings.filter((s) => s !== name && s.startsWith(name + '-'));
    // On the store (B8): the scope's workflow runs (each with its status) whose id is this workflow's `wf-<name>-…`,
    // each with its recorded steps counted.
    const view = scopedStoreNow();
    const { items } = await listWorkflowRunRows(view);
    const runs: { runId: string; startedAt?: number; steps: number; status: WorkflowRunRow['status']; suspended: boolean }[] = [];
    for (const r of items) {
      const runId = r.runId;
      if (!runId.startsWith(prefix)) continue;
      if (longerSibs.some((s) => runId.startsWith(`wf-${s}-`))) continue;
      const n = (await listWorkflowStepRows(view, runId)).length;
      const tail = runId.slice(prefix.length);
      runs.push({ runId, startedAt: /^\d+$/.test(tail) ? Number(tail) : undefined, steps: n, status: r.status, suspended: r.status === 'suspended' });
    }
    runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || (a.runId < b.runId ? 1 : -1));
    return c.json(runs.slice(0, limit));
  });

  /**
   * P0.4 the workflow-run query by status (`WORKFLOW_RUN_STATUSES`) — every workflow run (code OR managed) of the request's
   * scope, by its status on the store (B8: "a workflow's status by `runs_kind`"), in the runs' birth order, newest
   * first. Read through the request's store-made view (its organization), as every store read here; the studio CORE
   * stays decoupled from @gnldev/workflow (the store's doors are @gnldev/durable's).
   */
  app.get('/workflows/runs', async (c) => {
    if (!(await allowP(c.req.raw, 'runs:read'))) return deny(c.req.raw, 'read');
    if (!writable) return c.json({ error: 'wf run listing requires a store (the host gave Studio no store)' }, 501);
    const statusRaw = c.req.query('status');
    const status = WORKFLOW_RUN_STATUSES.find((s) => s === statusRaw);
    if (statusRaw != null && status === undefined) {
      return c.json({ error: `invalid status '${statusRaw}' (expected one of ${WORKFLOW_RUN_STATUSES.join(', ')})` }, 400);
    }
    type WfRunRow = {
      runId: string; status: string; stepId?: string; waitId?: string; reason?: unknown; updatedAt: number;
      workflowName?: string; workKey?: string;
    };
    const limitRaw = c.req.query('limit');

    /**
     * PAKET #4 — ADI KAYITTAN OKU, ID'DEN TAHMİN ETME.
     *
     * `wfrun:` durum kaydı `workflowName`'i yalnız `runResumable` çağrısına o ad GEÇİRİLDİYSE taşır;
     * bir host `runResumable`'ı doğrudan çağırdığında alan boş kalır. O boşluğu bugüne kadar arayüz
     * dolduruyordu: studio-ui'ın `deriveWorkflowName`'i runId'yi `wf-<ad>-<zaman>` diye AYRIŞTIRIYOR.
     * Türetilmiş kimlikte (`run1_<hex>`) o metin yok, yani ayrıştırma sessizce null döner ve operatöre
     * askıdaki koşumun hangi iş akışı olduğu HİÇ söylenmez — resume için elle seçim ister.
     *
     * Ad zaten kayıtlıdır: `registry.runWorkflow` koşumun `:input`'una `workflow: name` yazar
     * (claimIdentityInput). Aynı kayıtta `workKey` de var (paket #2) — işin operatörün verdiği adı.
     * İkisini de buradan geçirmek, arayüzü metin-ayrıştırmadan tamamen kurtarır ve ayrıştırmayı
     * gerçekten SON çare bırakır (eski `wf-<ad>-<ts>` id'leri için hâlâ orada durur).
     *
     * Bedeli sınırlı ve yalnız gerekene ödeniyor: adı ZATEN olan satır hiç okunmaz, okunacaklar TEK
     * `getMany` turunda toplanır (bu rotanın kendi kuralı — API-03'ün "sayfa başına bir gidiş-dönüş,
     * anahtar başına döngü YOK" çivisi eksiksiz duruyor), ve okuma başarısızsa satır adsız döner:
     * fail-open, çünkü bir etiket yüzünden gelen kutusu boş kalmaz.
     */
    const withRecordedName = async (rows: WfRunRow[]): Promise<WfRunRow[]> => {
      const need = rows.filter((r) => r.runId && (!r.workflowName || !r.workKey));
      if (need.length === 0) return rows;
      type InputRec = { workflow?: unknown; workKey?: unknown } | undefined;
      // The run's record on the store (its `runs` row: the workflow's name, its work key), one read per unnamed row.
      const recs: InputRec[] = await Promise.all(need.map((r) => (readRunInput(scopedStoreNow(), r.runId) as Promise<InputRec>).catch(unlessPortMissing<InputRec>(undefined))));
      const byRunId = new Map<string, InputRec>();
      need.forEach((r, i) => byRunId.set(r.runId, recs[i]));
      // A COPY, never a mutation: `r` may be the very object an adapter handed back from its own
      // cache (the getMany above returns records straight through), and enriching a RESPONSE must not
      // rewrite what the journal thinks it stored.
      return rows.map((r) => {
        const inp = byRunId.get(r.runId);
        if (!inp) return r;
        return {
          ...r,
          ...(!r.workflowName && typeof inp.workflow === 'string' ? { workflowName: inp.workflow } : {}),
          ...(!r.workKey && typeof inp.workKey === 'string' ? { workKey: inp.workKey } : {}),
        };
      });
    };

    // API-03: `limit` omitted → the legacy flat-array contract, UNCHANGED (older callers — e.g.
    // packages/server — never send `limit` and must keep getting a bare array back).
    if (limitRaw === undefined) {
      const { items } = await listWorkflowRunRows(scopedStoreNow(), status ? { status } : {});
      return c.json(await withRecordedName(items));
    }
    // API-03: `limit` given → a paged `{items,nextCursor}` envelope (same shape GET /runs above uses); the page is the
    // store's (`cursor` an offset into the newest-first order).
    const limit = Math.min(Math.max(Math.floor(Number(limitRaw)) || 0, 1), 500);
    const start = Math.max(Math.floor(Number(c.req.query('cursor'))) || 0, 0);
    const page = await listWorkflowRunRows(scopedStoreNow(), { ...(status ? { status } : {}), limit, cursor: start });
    return c.json({ items: await withRecordedName(page.items), nextCursor: page.nextCursor !== undefined ? String(page.nextCursor) : undefined });
  });

  /**
   * D3-A durably cancels a workflow run — studio's counterpart of @gnldev/server's POST /workflows/runs/:id/cancel
   * (P0.4), on the store (B8, "cancel a workflow run from Studio"): VISIBLE when the run has a status, or a wait not
   * yet ahead of it, in the request's scope (else 404, no existence leak); a run that ended (`completed`, `failed`) is a no-op; otherwise the
   * run's cancel (its flag, checked by runResumable before every step — reaching a run in flight on ANOTHER worker at
   * its next step boundary — the cancel of the runs it delegated to, its ending) and its status `canceled`.
   */
  app.post('/workflows/runs/:id/cancel', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    // A reader with no store behind it cannot cancel: 501, as the other workflow-run routes answer.
    if (!writable) return c.json({ error: 'wf run cancel requires a store (the host gave Studio no store)' }, 501);
    const runId = decodeURIComponent(c.req.param('id'));
    const r = await cancelWorkflowRunFromStudio(scopedStoreNow(), runId);
    if (r.outcome === 'not-found') return c.json({ error: `workflow run '${runId}' not found` }, 404);
    await audit(c, 'workflow.cancel', runId, { cancelled: r.cancelled });
    if (r.cancelled) return c.json({ ok: true, cancelled: true });
    const ended = (await readRunOutcome(scopedStoreNow() as never, runId))?.status;
    return c.json({ ok: true, cancelled: false, note: `run already ${ended === 'failed' ? 'failed' : 'completed'}` });
  });

  // ── Workflow CRUD (managed; if wfStoreSource exists) ─────────────────────────
  app.get('/workflows/:name/def', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    { const denied = requireScopedHost(c, 'workflowStore'); if (denied) return denied; }
    const wf = wfStoreFor(c);
    if (!wf) return c.json({ error: 'no workflow store is available' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const def = await wf.get(name);
    if (!def) return c.json({ error: 'not found' }, 404);
    return c.json(def);
  });

  app.post('/workflows', async (c) => {
    if (!(await allowP(c.req.raw, 'workflow:write'))) return deny(c.req.raw, 'write');
    { const denied = requireScopedHost(c, 'workflowStore'); if (denied) return denied; }
    const wf = wfStoreFor(c);
    if (!wf) return c.json({ error: 'no workflow store is available' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as unknown as WorkflowDef | null;
    if (!body?.name?.trim()) return c.json({ error: 'name is required' }, 400);
    const now = Date.now();
    const def: WorkflowDef = { ...body, steps: body.steps ?? [], createdAt: body.createdAt ?? now, updatedAt: now };
    await wf.set(def);
    await audit(c, 'workflow.create', def.name);
    return c.json({ ok: true, workflow: { name: def.name, description: def.description, steps: def.steps.map((s) => ({ id: s.id, kind: 'agent' })), source: 'managed' } });
  });

  app.put('/workflows/:name', async (c) => {
    if (!(await allowP(c.req.raw, 'workflow:write'))) return deny(c.req.raw, 'write');
    { const denied = requireScopedHost(c, 'workflowStore'); if (denied) return denied; }
    const wf = wfStoreFor(c);
    if (!wf) return c.json({ error: 'no workflow store is available' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as Partial<WorkflowDef> | null;
    if (!body) return c.json({ error: 'invalid body' }, 400);
    const existing = await wf.get(name);
    const def: WorkflowDef = { ...existing, ...body, steps: body.steps ?? existing?.steps ?? [], name, updatedAt: Date.now(), createdAt: existing?.createdAt ?? Date.now() };
    await wf.set(def);
    await audit(c, 'workflow.update', name);
    return c.json({ ok: true });
  });

  app.delete('/workflows/:name', async (c) => {
    if (!(await allowP(c.req.raw, 'workflow:write'))) return deny(c.req.raw, 'write');
    { const denied = requireScopedHost(c, 'workflowStore'); if (denied) return denied; }
    const wf = wfStoreFor(c);
    if (!wf) return c.json({ error: 'no workflow store is available' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const codeNames = gnl?.listWorkflows ? (await gnl.listWorkflows()).map((w) => w.name) : [];
    if (codeNames.includes(name)) return c.json({ error: 'a code-defined workflow cannot be deleted' }, 403);
    await wf.delete(name);
    await audit(c, 'workflow.delete', name);
    return c.json({ ok: true });
  });

  // ── Scorers / Evals (if scorers is given) ─────────────────────────────────────
  app.get('/scorers', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    return c.json(scorers ? await scorers.list() : []);
  });
  // Score a run with the selected scorers (read; deterministic, reads from a journaled run).
  // ── Managed agent versions: list / new version / promote (rollback = promoting an older version) ──
  app.get('/managed-agents', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    const store = agentStoreFor(c); // org-scoped: a bound identity sees only its own versions
    if (!store) return c.json({ agents: [] });
    return c.json({ agents: await store.list() });
  });

  app.post('/managed-agents', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const store = agentStoreFor(c); // a bound identity manages only ITS OWN org's versions
    if (!store) return c.json({ error: 'agent versioning requires a writable journal (listKeys)' }, 501);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { name?: string; model?: string; system?: string; maxSteps?: number; note?: string } | null;
    if (!body?.name?.trim() || !body?.model?.trim()) return c.json({ error: 'name and model are required' }, 400);
    const name = body.name.trim();
    // GOVERNANCE OVER CODE-DEFINED AGENTS (deliberate boundary — no-code builder is deferred):
    // a managed version only OVERRIDES an existing code agent's model/system (see managedOverrides).
    // Versioning a name with NO code counterpart would create a record that can never run (the registry
    // throws "not registered"). Reject it at the source so the managed layer stays honest — it governs
    // code agents; it is not a no-code agent factory. Enforced only when a runner is wired (`gnl`): with
    // no runner the studio is store-only (nothing runs anyway) and the UI's agent dropdown is empty, so
    // there's nothing to guard against. (An org-bound caller sees the same code registry.)
    const isCodeDefined = !gnl || (await gnl.listAgents()).some((a) => a.name === name);
    if (!isCodeDefined) return c.json({ error: `'${name}' is not a code-defined agent. Managed versions govern code-defined agents — define '${name}' in createGnl first.` }, 422);
    const rec = (await store.get(name)) ?? { name, active: null, versions: [] };
    const version = (rec.versions[rec.versions.length - 1]?.version ?? 0) + 1;
    rec.versions.push({
      version,
      model: body.model.trim(),
      ...(body.system != null ? { system: body.system } : {}),
      ...(body.maxSteps != null ? { maxSteps: body.maxSteps } : {}),
      ...(body.note ? { note: body.note } : {}),
      createdAt: Date.now(),
    });
    // The first version is auto-promoted to prod: if there's no active version yet (active == null), the
    // newly created version becomes prod → a new managed agent works immediately (no "I created it but
    // why doesn't it run" friction). Subsequent versions stay drafts (active untouched) → require promote.
    // EXCEPTION: if the eval gate (opts.evalGate) is configured, even the first version is NOT
    // auto-promoted — otherwise it would land in prod without clearing the eval suite (a governance
    // bypass). While the gate is on, the user promotes manually (the gate runs then).
    const autoPromoted = rec.active == null && !opts.evalGate;
    if (autoPromoted) rec.active = version;
    await store.put(rec);
    await audit(c, 'agent.version', name, { version });
    if (autoPromoted) await audit(c, 'agent.promote', name, { from: null, to: version, auto: true });
    return c.json({ ok: true, name, version, active: rec.active });
  });

  app.post('/managed-agents/:name/promote', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const store = agentStoreFor(c);
    if (!store) return c.json({ error: 'agent versioning requires a writable journal (listKeys)' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const rec = await store.get(name);
    if (!rec) return c.json({ error: `agent '${name}' not found` }, 404);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { version?: number };
    const target = rec.versions.find((v) => v.version === body.version);
    if (!target) return c.json({ error: `version ${body.version} not found (available: ${rec.versions.map((v) => v.version).join(', ')})` }, 400);

    // Eval gate: run the suite → all aggregate scores must clear the threshold; the decision is logged to audit.
    if (opts.evalGate) {
      if (!datasets) return c.json({ error: 'evalGate is configured but the datasets option is missing' }, 501);
      const minAvg = opts.evalGate.minAvg ?? 0.5;
      let aggregate: Record<string, number>;
      let failures: ReturnType<typeof checkEvalThresholds>['failures'];
      try {
        // The organization too. This is the eval gate for PROMOTING a managed agent version, which
        // happens in an organization's context — leaving it off would be the same rule applied to
        // the call sites that were easy to find rather than to all of them.
        const suite = await datasets.run(opts.evalGate.datasetId, undefined, callbackCtx(c));
        aggregate = suite.aggregate;
        // The rule every other gate over a suite uses: each mean clears the threshold, and every case finished.
        ({ failures } = checkEvalThresholds({ cases: suite.cases ?? [], aggregate }, Object.fromEntries(Object.keys(aggregate).map((k) => [k, minAvg]))));
      } catch (e: any) {
        return c.json({ error: `eval gate could not run: ${errorTextOf(e)}` }, 500);
      }
      // A GATE THAT MEASURED NOTHING HAS NOT PASSED. Two degenerate answers used to sail through, both
      // because nothing flags what was never measured: an EMPTY aggregate — the dataset ran with no
      // scorers attached, so `evalDataset` builds `{}` and there is no mean to hold to the threshold —
      // and a NON-FINITE average (`checkEvalThresholds` refuses it). Both answer "promote it" to the question "is this version good enough", which
      // is the one direction a gate must never fail in. Neither is reachable from a shipped code path
      // today (no caller passes `scorers: []`, and every shipped scorer guards its own arithmetic), but
      // that is a property of today's callers, not of the gate.
      if (Object.keys(aggregate).length === 0) {
        return c.json({
          error: 'eval gate could not decide: the dataset produced no scores. Attach at least one scorer '
            + 'to the datasets manager, or remove the gate — a gate with nothing to measure is not a pass.',
          aggregate,
        }, 412);
      }
      const passed = failures.length === 0;
      const unfinished = failures.filter((f) => f.rule === 'case-error');
      await audit(c, 'agent.gate', name, {
        version: target.version, datasetId: opts.evalGate.datasetId, minAvg, aggregate, passed,
        ...(unfinished.length ? { unfinished: unfinished.map((f) => f.caseId) } : {}),
      });
      if (!passed) {
        // The means in the form the page reads its table from, then each case that did not finish.
        const said = failures.map((f) => (f.rule === 'mean' ? `${f.scorer}=${f.got!.toFixed(2)}<${minAvg}` : describeEvalFailure(f)));
        return c.json({ error: `eval gate FAILED: ${said.join(', ')} — promote rejected`, aggregate, minAvg, unfinished: unfinished.map((f) => ({ caseId: f.caseId, reason: f.reason })) }, 412);
      }
    }

    const from = rec.active;
    rec.active = target.version;
    await store.put(rec);
    await audit(c, 'agent.promote', name, { from, to: target.version });
    return c.json({ ok: true, name, active: rec.active, previous: from });
  });

  // PERMANENTLY delete a managed agent record (with ALL its versions) — removes only the MANAGED record;
  // a code-defined agent (createGnl agents) doesn't come from this store, so it can't be deleted/affected.
  // If code + managed share a name, deleting only removes the managed override — the code agent (registry) keeps showing as-is.
  app.delete('/managed-agents/:name', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const store = agentStoreFor(c); // a bound identity deletes only ITS OWN org's record
    if (!store) return c.json({ error: 'agent versioning requires a writable journal (listKeys)' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const existing = await store.get(name);
    if (!existing) return c.json({ error: `agent '${name}' not found` }, 404);
    await store.delete(name);
    await audit(c, 'agent.delete', name, { versions: existing.versions.length, hadActive: existing.active != null });
    return c.json({ ok: true, name });
  });

  // Delete a SINGLE VERSION. The ACTIVE (prod) version cannot be deleted → promote another version first
  // (409). Since the active version is never deleted, the active pointer always stays valid. If the last
  // version is deleted too, the agent record is removed entirely (same as whole-agent delete).
  app.delete('/managed-agents/:name/versions/:version', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    const store = agentStoreFor(c);
    if (!store) return c.json({ error: 'agent versioning requires a writable journal (listKeys)' }, 501);
    const name = decodeURIComponent(c.req.param('name'));
    const version = Number(c.req.param('version'));
    const rec = await store.get(name);
    if (!rec) return c.json({ error: `agent '${name}' not found` }, 404);
    if (!rec.versions.some((v) => v.version === version)) {
      return c.json({ error: `version ${version} not found (available: ${rec.versions.map((v) => v.version).join(', ')})` }, 400);
    }
    if (rec.active === version) {
      return c.json({ error: `active (prod) version v${version} cannot be deleted — promote another version first` }, 409);
    }
    rec.versions = rec.versions.filter((v) => v.version !== version);
    if (rec.versions.length === 0) {
      await store.delete(name);
    } else {
      await store.put(rec);
    }
    await audit(c, 'agent.version-delete', name, { version, remaining: rec.versions.length });
    return c.json({ ok: true, name, version, active: rec.active, remaining: rec.versions.length });
  });

  app.post('/runs/:id/score', async (c) => {
    // A score is kept on the run (the scorer's memo), and a judge scorer calls a model, which costs money.
    if (!(await allowP(c.req.raw, 'run:write'))) return deny(c.req.raw, 'write');
    if (!scorers) return c.json({ error: 'scorers is not enabled' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    // It also reads a RUN: a scorer's `reason` quotes the run it judged, so an
    // unscoped id hands another organization's prompt back to the caller through the explanation field.
    if (!(await runVisible(id))) return c.json({ error: `run '${id}' not found` }, 404);
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { scorers?: string[]; expected?: string };
    try {
      return c.json({ ok: true, ...(await scorers.score(id, body.scorers ?? [], { expected: body.expected })) });
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 400);
    }
  });

  // ── Evals / Datasets (if datasets is given) ───────────────────────────────────
  app.get('/datasets', async (c) => ((await allowP(c.req.raw, 'catalog:read')) ? c.json(datasets ? await datasets.list() : []) : deny(c.req.raw, 'read')));
  // Run a dataset suite (admin — runs the agent → LLM). Returns a result table + aggregate.
  app.post('/datasets/:id/run', async (c) => {
    if (!(await allow(c.req.raw, 'write'))) return deny(c.req.raw, 'write');
    if (!datasets) return c.json({ error: 'datasets is not enabled' }, 501);
    const id = decodeURIComponent(c.req.param('id'));
    const parsedBody = await jsonBody(c); if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.value as { scorers?: string[] };
    try {
      return c.json({ ok: true, ...(await datasets.run(id, { scorers: body.scorers }, callbackCtx(c))) });
    } catch (e: any) {
      return c.json({ error: errorTextOf(e) }, 400);
    }
  });

  // ── A2A Networks (if the a2a option is on) — extracts agent-to-agent edges from the journal ───────
  app.get('/a2a-network', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!a2a) return c.json([]);
    const runs = await reader.listRuns();
    const edges: { parentRunId: string; remoteAgent: string; remoteRunId?: string; status: string }[] = [];
    for (const r of runs) {
      const entries = await reader.readRun(r.runId);
      for (const e of entries) {
        const out: any = (e.value as any)?.output;
        if (e.kind === 'tool' && out && typeof out === 'object' && out.remoteAgent) {
          edges.push({ parentRunId: r.runId, remoteAgent: String(out.remoteAgent), remoteRunId: out.runId, status: (e.value as any)?.status ?? '?' });
        }
      }
    }
    return c.json(edges);
  });

  // ── MCP Servers (if mcp is given) — list each client's tools ─────────
  app.get('/mcp-servers', async (c) => {
    if (!(await allowP(c.req.raw, 'catalog:read'))) return deny(c.req.raw, 'read');
    if (!mcp?.length) return c.json([]);
    const out: { id: string; name?: string; tools: unknown[]; error?: string }[] = [];
    for (const s of mcp) {
      try {
        const { tools } = await s.client.listTools();
        out.push({ id: s.id, name: s.name, tools });
      } catch (e: any) {
        out.push({ id: s.id, name: s.name, tools: [], error: errorTextOf(e) });
      }
    }
    return c.json(out);
  });

  return app;
}

/** **Studio Admin** (HTML UI only). Points at the local/remote API via `apiBase`; can be served statically/separately. */
function studioAdminApp (opts: { apiBase?: string } = {}): Hono {
  const app = new Hono();
  app.get('/openapi.json', (c) => c.json(openapiSpec(opts.apiBase ?? '')));
  // The page carries its own <meta> CSP, but the spec IGNORES frame-ancestors in meta form — so the
  // one directive that stops this admin page being framed for clickjacking ("Execute" sits on it) was
  // dead. The server owns this route, so the header goes on here; the meta stays for other hostings.
  app.get('/swagger', (c) => {
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Frame-Options', 'DENY'); // the same statement for anything old enough to predate CSP
    return c.html(swaggerHtml(opts.apiBase ?? ''));
  });
  // Prefer the prebuilt React SPA (@gnldev/studio-ui) first; fall back to the old single-file HTML if there's no build.
  if (!mountSpa(app, opts.apiBase ?? '')) app.get('/', (c) => c.html(notBuiltHtml()));
  return app;
}

/**
 * A convenience that combines Admin + API into a single app (backward compatible). Admin at '/', API at '/api/*'.
 * Pass `apiBase` for the prefix it will be mounted at (e.g. '/studio' → admin fetches against /studio/api).
 */
function studioAppApp (input: JournalReader | StudioAppOptions): Hono {
  const opts: StudioAppOptions = isReader(input) ? { reader: input } : input;
  const app = new Hono();
  app.route('/api', studioApiApp(opts));
  app.get('/openapi.json', (c) => c.json(openapiSpec(opts.apiBase ?? '')));
  // The page carries its own <meta> CSP, but the spec IGNORES frame-ancestors in meta form — so the
  // one directive that stops this admin page being framed for clickjacking ("Execute" sits on it) was
  // dead. The server owns this route, so the header goes on here; the meta stays for other hostings.
  app.get('/swagger', (c) => {
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Frame-Options', 'DENY'); // the same statement for anything old enough to predate CSP
    return c.html(swaggerHtml(opts.apiBase ?? ''));
  });
  // Prefer the prebuilt React SPA (@gnldev/studio-ui) first; fall back to the old single-file HTML if there's no build.
  if (!mountSpa(app, opts.apiBase ?? '')) app.get('/', (c) => c.html(notBuiltHtml()));
  return app;
}

/**
 * The public factories. Each returns a fetch handler, not a Hono app — see `handler.ts` for why.
 *
 * Hono host:      app.mount('/studio', createStudioApp(...))
 * Anything else:  toNodeHandler(createStudioApp(...))   // @gnldev/studio/node
 * Standalone:     serve({ fetch: createStudioApp(...).fetch })
 */
export function createStudioApi (input: JournalReader | StudioApiOptions): FetchHandler {
  if (!isReader(input)) { refuseUnknownNames('createStudioApi', input, CREATE_STUDIO_API_NAMES); refuseStudioBagNames('createStudioApi', input); }
  return toFetchHandler(studioApiApp(input));
}
export function createStudioAdmin (opts: { apiBase?: string } = {}): FetchHandler {
  refuseUnknownNames('createStudioAdmin', opts, CREATE_STUDIO_ADMIN_NAMES);
  return toFetchHandler(studioAdminApp(opts));
}

export function createStudioApp (input: JournalReader | StudioAppOptions): FetchHandler {
  if (!isReader(input)) { refuseUnknownNames('createStudioApp', input, CREATE_STUDIO_APP_NAMES); refuseStudioBagNames('createStudioApp', input); }
  return toFetchHandler(studioAppApp(input));
}

// Backward-compatible type alias.
export type StudioOptions = StudioApiOptions;

// Typed API client (@gnldev/studio JSON endpoints) + react-query hooks + SSE helpers.
import { useEffect } from 'react';
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { config } from './config';
import { authHeader, getToken } from './auth';
import type { JobState, RunStatus, TriggerState, WorkflowState } from './states';

// ── Types (structurally compatible with server.ts responses) ────────────────
/** A long lab call, as it goes: `done` of `total`, the failures so far and the last reason. */
export interface LabProgress {
  done: number; total: number; failed: number; lastError?: string; concurrency?: number;
  /** Present while it waits because the provider refused a request (429). */
  throttled?: { waitMs: number; attempt: number; maxWaits: number; error: string };
  /** Jobs started and not finished. */
  running?: number;
  /** A request a running job sent is being sent again (the provider client's own retry). */
  retrying?: { reason: string; attempt: number; waitMs: number };
}
/** A tool as a capsule offers it (@gnldev/lab LabCapsuleTool). `recordedOnly`: the run called it, the agent's config does not define it. */
export interface LabCapsuleTool { name: string; description: string; parameters?: unknown; recordedOnly?: true }
/** What a run's memory layout lets the lab say (@gnldev/lab LabLayout). */
export type LabLayout =
  | { status: 'none' }
  | { status: 'present'; layout: string; memoryMessages: number; notes: string[] }
  | { status: 'absent'; reason: string; detail: string };
/** GET /lab/capsule — what a run's capsule starts from; calls no model (@gnldev/lab LabCapsuleBase). */
export interface LabCapsuleBase {
  runId: string; agent: string;
  /** The recorded system prompt without the working memory, when the layout places one in it. */
  system: string;
  workingMemory?: { status: 'exact' | 'moved' | 'rewritten'; text: string } | { status: 'unbounded' | 'lost' };
  tools: LabCapsuleTool[]; earlierMessages: number; memoryMessages: number | null; lastMessage: string;
  /** Absent from a server older than the layout. */
  layout?: LabLayout;
  parts?: LabPart[];
  recordedCalls: Array<{ toolName: string; args: unknown }>; tokensPerPlay: number;
}
/** What a right answer does (@gnldev/experiment Expectation) — a program checks it, no judge model. */
export interface LabExpectation {
  calls?: Array<{ toolName: string; args?: Record<string, unknown> }>;
  forbidden?: string[];
  answerIncludes?: Array<string | string[]>;
}
/** A call in a capsule play and where its result came from. */
export interface LabTracedCall { toolName: string; args: unknown; source: 'recorded' | 'answer' | 'override' | 'none' }
/** POST /lab/capsule — the run's copy played again (@gnldev/lab LabCapsule, the fields the view reads). */
export interface LabCapsule {
  runId: string; agent: string; model: string; trials: number; failed: number;
  recorded: { calls: Array<{ toolName: string; args: unknown }>; text: string };
  paths: Array<{ calls: LabTracedCall[]; text: string; count: number; sameAsRecorded: boolean; passed?: number; failures?: string[] }>;
  sameAsRecorded: { value: number; low: number | null; high: number | null; n: number };
  pending: Array<{ toolName: string; args: unknown }>;
  inputTokens: number; outputTokens: number; costUsd: number; priced: boolean;
  /** With `expect`: the plays that did what it asks; a play stopped at an unanswered call is undetermined. NaN arrives as null. */
  expected?: {
    passRate: { value: number | null; low: number | null; high: number | null; n: number }; undetermined: number;
    /** Over every play that ran: an undetermined play counted a failure (`low`) and a pass (`high`). Absent from an older server. */
    bounds?: { low: LabInterval; high: LabInterval };
  };
  notes?: string[];
  /** The run played as it was, as many times, beside a change (absent when nothing changed, or from an older server). */
  unchanged?: { trials: number; failed: number; sameAsRecorded: LabInterval; paths: LabCapsule['paths']; expected?: NonNullable<LabCapsule['expected']> };
  /** The change's rate minus the unchanged run's, 95% — with `expect` at its worst for the change. An interval holding 0 does not tell it from chance. */
  difference?: { of: 'expected' | 'sameAsRecorded'; interval: LabInterval };
}
export interface LabCapsuleBody {
  runId: string; model: string; trials: number; system?: string; tools?: LabCapsuleTool[]; history?: boolean; memory?: boolean;
  expect?: LabExpectation;
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  /** Results put in place of the recorded ones. */
  overrides?: Array<{ toolName: string; args: unknown; output: unknown }>;
}
/** A rate or a difference with its interval. NaN arrives as null. */
export interface LabInterval { value: number | null; low: number | null; high: number | null; n: number }
/** A turn's input by source, in characters (@gnldev/lab TurnComposition). */
export interface LabTurnComposition { unit: 'characters'; total: number; labelled: boolean; bySource: Partial<Record<'system' | 'wm' | 'om' | 'recall' | 'recent' | 'turn' | 'unlabelled', number>> }
/** What diagnosing a turn would take (@gnldev/lab DiagnosisPlan). */
export interface LabDiagnosisPlan {
  arms: number; comparisons: number; alpha: number; targetDifference: number; power: number; trials: number; plannedTrials: number;
  detectableDifference: number;
  /** The share of undetermined plays the plan assumes, and the smallest true difference seen at its worst with it. Absent from an older server. */
  undetermined?: number; worstCaseDetectableDifference?: number;
  eliminationPlays: number; verificationPlays: number; jointPlays: number; totalPlays: number; tokens: number;
  estimatedCostUsd?: number; underpowered: boolean;
}
/** One turn of a thread plan (@gnldev/lab ThreadTurn, the fields the view reads). */
export interface LabThreadTurn {
  turn: number; runId: string; agent?: string; status: string;
  class: 'infrastructure' | 'failed' | 'suspended' | 'completed' | 'running' | 'canceled' | 'pending';
  classReason?: string; error?: { name?: string; code?: string; status?: number; message?: string };
  modelSteps: number; firstStepInputTokens?: number; layout: LabLayout; composition?: LabTurnComposition;
  expected?: { pass: boolean; failures: string[] };
  diagnosable: boolean; whyNot?: string;
  experiments?: {
    suspects: Array<LabPart & { intervention: string }>;
    absences: Array<{ id: string; kind: 'window' | 'trimmed'; turns: number[]; at: number; preview: string }>;
    untestable: LabUntestable[];
    grouped: boolean; tokensPerPlay: number; plan: LabDiagnosisPlan;
  };
}
/** GET /lab/thread-plan — a thread's turns, a page at a time; calls no model. */
export interface LabThreadPlan { threadId: string; model: string; total: number; offset: number; turns: LabThreadTurn[]; nextOffset?: number }
/** One arm of a diagnosis: a change, played n times, beside the turn unchanged. */
export interface LabArm {
  id: string; intervention: string; label: string; targets: string[];
  passed: number; judged: number; undetermined: number; failed: number;
  rate: LabInterval;
  /** The rate with every undetermined play counted wrong (`low`) and right (`high`). */
  bounds?: { low: LabInterval; high: LabInterval };
  /** The difference the verdict reads: this arm at its worst against the unchanged turn at its best. */
  difference?: LabInterval;
  /** The same difference over the judged plays only. */
  observedDifference?: LabInterval;
  pending?: Array<{ toolName: string; args: unknown }>;
  /** Too many plays could not be judged: the arm decides nothing. */
  untested?: { share: number };
  paths: Array<{ calls: LabTracedCall[]; count: number; passed: number }>;
}
/** The verdict, by the rules written before any play. */
export type LabVerdict =
  | { kind: 'chance'; sentence: string; baseline: LabInterval }
  | { kind: 'cause'; sentence: string; arm: string; also: string[] }
  | { kind: 'indistinct'; sentence: string; arms: [string, string]; also: string[] }
  | { kind: 'joint'; sentence: string; arms: [string, string] }
  /** `uncorrected`: parts elimination blamed that were only left out — their content may still be wrong. */
  | { kind: 'not-found'; sentence: string; uncorrected?: string[] }
  /** No change was tested: elimination did not finish and nothing else was played, or every arm stopped too often at unanswered calls. */
  | { kind: 'untested'; sentence: string; untested: string[] }
  | { kind: 'undecided'; sentence: string };
/** POST /lab/thread — a turn diagnosed (@gnldev/lab LabThreadDiagnosis, the fields the view reads). */
export interface LabThreadDiagnosis {
  runId: string; agent: string; model: string; threadId?: string; turn?: number; expect: LabExpectation;
  layout: LabLayout; composition: LabTurnComposition;
  elimination: { grouped: boolean; parts: LabPart[]; shares: Array<{ part: string; share: number; blame: number; noise: number | null }>; plays: number; failed: number; undetermined: number; error?: string; /** Not run: the guess was borne out. */ skipped?: true };
  arms: LabArm[]; joint?: LabArm; comparisons: number; z: number; verdict: LabVerdict;
  /** The corrections the model proposed for the most blamed parts, each played as an arm `correct:<part>`. */
  suggestions?: Array<{ part: string; text: string }>;
  /** The parts the model named first, what it said they should have said, and whether the plays bore it out. */
  guess?: { parts: Array<{ part: string; correction?: string }>; verified: boolean; z: number; arms: LabArm[]; verdict: LabVerdict };
  untestable: LabUntestable[]; plan: LabDiagnosisPlan;
  plays: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number; priced: boolean; notes: string[];
}
/** What the Lab sends to diagnose a turn. */
export interface LabThreadBody {
  runId: string; model: string; expect: LabExpectation; trials?: number; workingMemory?: string;
  overrides?: Array<{ toolName: string; args: unknown; output: unknown }>;
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  /** What a part should have said, by part id — each an arm. Stays in this page and the request; never kept. */
  corrections?: Record<string, string>;
  /** The model also proposes corrections of the most blamed parts. */
  suggest?: boolean;
  /** The model first names the parts most likely to blame; only those are played first. */
  guess?: boolean;
}
/** GET /lab/experiments — a lab experiment kept for the organization's admins. */
export interface LabExperiment {
  v: 1; id: string; at: number; actor: string; kind: 'explain' | 'capsule' | 'thread' | 'best-form'; target: string;
  request: { model?: string; trials?: number; system?: string; tools?: LabCapsuleTool[]; history?: boolean; memory?: boolean; expect?: LabExpectation; answers?: number; overrides?: number; workingMemory?: string; scenarios?: string[] };
  result: unknown;
}
/** A run's turn kept as a scenario of its agent (@gnldev/lab SavedScenario, the fields the view reads). */
export interface LabSavedScenario {
  v: 1; id: string; agent: string; title: string; at: number; by: string;
  /** Present when it copies a person's conversation: erasing them erases it. */
  owner?: string;
  from: { runId: string; threadId?: string } | { playground: true };
  expect: LabExpectation;
  results: Array<{ toolName: string; args: unknown; output: unknown }>;
  answers: Array<{ toolName: string; args: unknown; output: unknown }>;
}
/** What the Lab sends to keep a turn as a scenario. */
export interface LabSaveScenarioBody {
  runId: string; title: string; expect: LabExpectation; system?: string;
  answers?: Array<{ toolName: string; args: unknown; output: unknown }>;
  overrides?: Array<{ toolName: string; args: unknown; output: unknown }>;
}
/** POST /lab/saved-scenarios/run — each kept scenario played against the agent as it is now. */
export interface LabScenarioRuns {
  agent: string; model: string; allPassed: number; inputTokens: number; outputTokens: number; costUsd: number; priced: boolean;
  scenarios: Array<{ id: string; title: string; passed: number; failed: number; undetermined: number; errored: number; error?: string; passRate: LabInterval; failures: string[]; pending: Array<{ toolName: string; args: unknown }> }>;
}
/** A conversation message as the playground sends it (an AI SDK ModelMessage). */
export interface LabMessage { role: 'user' | 'assistant' | 'tool'; content: unknown }
/** An agent written on the playground: its prompt, its tools and what each returns. */
export interface LabPlaygroundAgent {
  system: string;
  tools: Array<{ name: string; description: string; parameters: unknown; answers?: Array<{ args: unknown; output: unknown }>; otherwise?: { output: unknown } }>;
}
/** GET /lab/playground/base — an agent the lab offers, as the playground starts from it. */
export interface LabPlaygroundBase { agent: string; system: string; systemFixed: boolean; tools: Array<{ name: string; description: string; parameters: unknown }> }
/** A tool call in a playground play and where its answer came from. */
export interface LabPlaygroundCall { toolName: string; args: unknown; source: 'answer' | 'otherwise' | 'none'; output?: unknown }
/** POST /lab/playground/play — the agent's next answer. */
export interface LabPlay { text: string; calls: LabPlaygroundCall[]; stopped?: { toolName: string; args: unknown }; messages: LabMessage[]; inputTokens: number; outputTokens: number; costUsd: number; priced: boolean }
/** How the plays of one definition went. */
export interface LabPlaygroundMeasure {
  passed: number; failed: number; undetermined: number; errored: number; error?: string; passRate: LabInterval;
  paths: Array<{ calls: LabTracedCall[]; text: string; count: number; passed: number; failures?: string[] }>;
  pending: Array<{ toolName: string; args: unknown }>;
}
/** POST /lab/playground/measure — the definition's plays, and A's beside them. */
export interface LabMeasure { model: string; measure: LabPlaygroundMeasure; compared?: LabPlaygroundMeasure; difference?: LabInterval; inputTokens: number; outputTokens: number; costUsd: number; priced: boolean }
/** GET /lab — the agents and models the host's lab offers. */
export interface LabCatalog { agents: string[]; models: string[] }
/** A part of a run the lab proposes (@gnldev/lab LabPart). */
export interface LabPart {
  id: string;
  kind: 'system' | 'wm' | 'om' | 'recall' | 'recent' | 'turn' | 'tool';
  /** 'unknown': a memory run whose layout does not say where this part came from. Absent from an older server. */
  source?: 'layout' | 'unknown';
  preview: string;
}
/** GET /lab/plan — what an explanation would take; calls no model (@gnldev/lab LabPlan). */
export interface LabPlan { runId: string; agent: string; parts: LabPart[]; layout?: LabLayout; trials: number; replays: number; tokensPerReplay: number; /** What the replays are expected to take in all; absent from an older server. */ estimatedTokens?: number; estimatedCostUsd?: number }
/** POST /lab/explain — each part's share (@gnldev/lab LabExplanation, the fields the view reads). NaN arrives as null. */
export interface LabExplanation {
  runId: string; agent: string; model: string; parts: string[]; partsDetail: LabPart[];
  recordedCalls: Array<{ toolName: string }>;
  representative: { value: number; low: number | null; high: number | null; n: number; ok: boolean };
  dependsOnParts: boolean;
  shares: Array<{ part: string; share: number; noise: number | null }>;
  replays: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number; priced: boolean;
}
/** GET /lab/scenarios — a scenario a new agent's forms can be tried on. */
export interface LabScenario { id: string; category: string; prompt: string }
/** GET /lab/form-plan — the components of an agent's prompt and the runs trying every form takes. */
export interface LabFormPlan { agent: string; components: LabPart[]; scenarios: number; trials: number; forms: number; runs: number; /** The tools the chosen scenarios offer — each can be taken away. */ tools: string[] }
/** A tool a new agent's forms may offer, written on the page: its definition and what it returns whatever it is asked. */
export interface LabFormTool { name: string; description: string; parameters: Record<string, unknown>; output: unknown }
/** The tools a best-form search takes away or adds, beside the prompt's sections. */
export interface LabFormTools { withoutTools?: string[]; addTools?: LabFormTool[] }
/** A candidate a diagnosis cannot test: in words, and as codes the page says in its reader's language. */
export interface LabUntestable { candidate: string; reason: string; kind?: 'memory' | 'earlier-turns' | 'working-memory' | 'processor-rows'; layoutReason?: string; wmStatus?: string; rows?: number }
/** GET /lab/prune-plan — the sections one can try removing, the agent's tools to answer, what the check takes. */
export interface LabPrunePlan { runId: string; agent: string; sections: LabPart[]; tools: Array<{ name: string; description: string; parameters: unknown }>; arms: number; runs: number; estimatedTokens: number; estimatedCostUsd?: number }
export interface LabPruneBody { runId: string; model: string; remove: string; control?: string; prompts: string[]; otherwise?: Record<string, unknown>; trials: number }
/** One arm of a prune check: its distance from the full prompt's behaviour, over the prompts and per prompt. */
export interface LabPruneArm { distance: number; perPrompt: Array<{ prompt: string; distance: number }> }
/** POST /lab/prune — would removing the section change what the agent does, beside the noise. */
export interface LabPrune {
  agent: string; model: string; noise: number; removed: LabPruneArm; control?: LabPruneArm; harmless: boolean; controlSeparates?: boolean;
  runs: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number; priced: boolean;
  unanswered: Array<{ toolName: string; args: unknown; count: number }>;
}
/** GET /lab/words-plan — the run's last message cut into words, and what explaining one decision takes. */
export interface LabWordsPlan { runId: string; agent: string; words: string[]; tools: string[]; tool?: string; method: 'logprobs' | 'sampled'; samples: number; subsets: number; calls: number; estimatedTokens: number; estimatedCostUsd?: number }
/** POST /lab/words — each word's share of the chance the next call is `tool`; `sd` when the value was sampled. */
export interface LabWords {
  agent: string; model: string; tool: string; method: 'logprobs' | 'sampled'; samples?: number;
  shares: Array<{ word: string; share: number; sd?: number }>; full: number; none: number; calls: number;
  inputTokens: number; outputTokens: number; costUsd: number; priced: boolean;
}
/** A form of the agent (@gnldev/lab Form). NaN arrives as null. */
export interface LabForm { components: string[]; passRate: { value: number | null; low: number | null; high: number | null; n: number }; costUsd: number; priced: boolean; tokens: number; errored: number }
/** POST /lab/best-form — every form, the cheapest that passes as well as the best, each component's share. */
export interface LabBestForm { agent: string; model: string; forms: LabForm[]; shares: Record<string, number>; /** Absent when no form passed a single scenario run. */ best?: LabForm; target: number; componentsDetail: LabPart[]; scenarios: string[] }
/** GET /optimizer — the agents and candidate models the host's optimizer offers. */
export interface OptimizerCatalog { agents: string[]; models: string[] }
/** GET /optimizer/diagnosis — @gnldev/optimizer AgentDiagnosis (the fields the view reads). */
export interface OptimizerDiagnosis {
  agent: string; runs: number; modelSteps: number; costUsd: number;
  inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number;
  byModel: Record<string, { steps: number; costUsd: number }>;
  repeatedPrefix: { tokens: number; uncachedTokens: number; cacheableUncachedTokens: number; share: number; medianOpening: number };
  sharedInstructions: { estimatedTokens: number; cacheableUncachedTokens: number; runs: number; share: number };
  oldToolOutput: { estimatedTokens: number; share: number; keepLast: number };
  findings: Array<{ lever: 'cache' | 'mask-old-tool-output'; tokens: number; estimatedSavingUsd?: number; needsReplay: boolean; why: string }>;
  notes: string[];
}
/** GET /optimizer/history — a kept replay (@gnldev/optimizer ExperimentRecord, the fields the view reads). */
export interface OptimizerExperiment {
  at: number; agent: string; model: string; limit: number; keepLast?: number;
  summary: { replayed: number; diverged: number; divergenceRate: number | null; missedCallRuns: number; costRatio: number | null; recordedTokens: number; candidateTokens: number; priced: boolean };
  errors: Array<{ runId: string; error: string }>;
}
/** POST /optimizer/replay — @gnldev/optimizer ReplayAgentResult (the fields the view reads). */
export interface OptimizerReplay {
  agent: string;
  runs: Array<{ runId: string; divergence?: { at: number; call: { toolName: string } }; missed: unknown[]; reordered: boolean; recorded: { costUsd: number; inputTokens: number; outputTokens: number }; candidate: { costUsd: number; inputTokens: number; outputTokens: number } }>;
  errors: Array<{ runId: string; error: string }>;
  summary: { replayed: number; diverged: number; divergenceRate: number | null; missedCallRuns: number; reorderedRuns: number; recordedCostUsd: number; candidateCostUsd: number; costRatio: number | null; recordedTokens: number; candidateTokens: number; priced: boolean };
}
export interface Capabilities {
  // NOTE: `chat` = the host's optional POST /chat (non-streaming, embedder/programmatic) endpoint. It is
  // DELIBERATELY not surfaced in Studio UI — interactive chat is covered by Playground (streaming,
  // thread/tool/approval); a separate Chat panel would just be redundant surface. The flag is kept
  // for embedder endpoint discovery.
  resume: boolean; chat: boolean; fork: boolean; playground: boolean; stream: boolean;
  /** Saga: the host wired compensateRun → the run detail offers the (irreversible) Unwind action. */
  compensate: boolean;
  tools: boolean; toolExec: boolean; toolExecDurable: boolean; memory: boolean;
  workflows: boolean; workflowExec: boolean; scorers: boolean; datasets: boolean; mcp: boolean; a2a: boolean;
  queue: boolean; knowledge: boolean; workflowManage: boolean;
  /**
   * Capabilities that are `false` for THIS caller's organization scope but would be `true` for an
   * unscoped operator. Derived server-side by evaluating the capability set twice, once as this caller
   * and once as an operator, and diffing — see `/capabilities` in @gnldev/studio.
   *
   * Without it a view cannot tell "the deployment has no cache" from "your organization cannot reach
   * this deployment's cache", because both arrive as `cache: false`. Measured in a browser: an
   * org-bound admin was shown "Cache disabled" and "No jobs yet" while the API behind them was
   * answering `403 org_scope_refused` with a message naming the fix.
   *
   * Optional: an older server does not send it, and `isScopeRefused` then reports false, which is the
   * previous behaviour.
   */
  scopeRefused?: string[];
  /** "Retry" action in the Jobs view (on if the host implements queue.retry). */
  queueManage?: boolean;
  /** Dead-letter view (@gnldev/events quarantine list — on if the host passed the `events` option).
   *  NOT the `/events` SSE change stream, which is unconditional and unrelated. */
  deadEvents?: boolean;
  /** "Release" action in the Dead-letter view (on if the host implements events.release). */
  eventsManage?: boolean;
  /** Cache view (@gnldev/cache hit/miss ratio + size — on if the host passed the `cache` option). */
  cache?: boolean;
  /** Optimizer view (@gnldev/optimizer `studioOptimizer` — on if the host passed the `optimizer` option). */
  optimizer?: boolean;
  /** Lab view (@gnldev/lab `studioLab` — on if the host passed the `lab` option). */
  lab?: boolean;
  /** Manual invalidate button in the Cache view (on if the host implements cache.invalidate). */
  cacheManage?: boolean;
  /** Scheduler view (@gnldev/scheduler trigger introspection) — on when the journal is writable + listKeys,
   *  no separate host option required (list comes back empty if the host doesn't use @gnldev/scheduler). */
  scheduler?: boolean;
  // Auth (opt-in): authRequired → the UI requires login. The rest unlock premium surfaces if the paid @gnldev/auth-ee is active.
  authRequired?: boolean; sso?: boolean; rbac?: boolean; audit?: boolean; multiOrganization?: boolean; users?: boolean;
  // EE license info (flows from auth-ee capabilities): plan badge + expiry warning.
  plan?: string; licenseExp?: number;
  // Governance surfaces: approvals inbox / audit log / organization counters (server opt-in flags).
  approvals?: boolean; organizations?: boolean; org?: boolean; agentVersions?: boolean; policy?: boolean; evalGate?: boolean; purge?: boolean; retention?: boolean;
  /** Organization budgets living in the journal can be edited from the UI (writable journal). */
  budgetManage?: boolean;
  /** Create/delete organizations (writable + listKeys). */
  orgManage?: boolean;
  /** User management (if the host provided a userStore). */
  userManage?: boolean;
  /** OTEL export button (on if the host passed opts.otelExport — exports the run trace to an external APM). */
  otelExport?: boolean;
  /** Audit reports (PII/moderation/prompt-injection processor findings) — on when the journal is
   *  writable+listKeys (same auto-detection pattern as scheduler/audit, no separate host option needed). */
  processors?: boolean;
  /** D3-A: durable-flag-only agent run cancel (POST /runs/:id/cancel) — no in-process abort in studio,
   *  the run stops at its NEXT fresh model step wherever it's running. */
  runCancel?: boolean;
  /** D3-A: durable workflow-run cancel (POST /workflows/runs/:id/cancel) — same registry surface as the
   *  suspended-runs inbox (GET /workflows/runs). */
  workflowRunCancel?: boolean;
  /** Agent approval registry (governance): review/approve/block code-defined agents — on when the host's
   *  journal is writable + listKeys (same auto-detection pattern as audit/scheduler). */
  agentRegistry?: boolean;
}

/**
 * Fetch error: carries the HTTP status → the UI can redirect to login on 401/403.
 * API-05 fix: also carries the server's full JSON error body (when present) — `http()` used to
 * discard every field but `.error` (folded into `message`), so callers had no channel for
 * machine-readable fields like `code`/`resumable`/`detail`/`aggregate` (e.g. run_limit_exceeded's
 * `resumable`, or the eval-gate 412's `aggregate`). `code` is pulled out as a convenience shortcut;
 * `body` carries the raw parsed object for anything else. Both stay optional/undefined when the
 * response wasn't valid JSON (unreadable body) — existing `new ApiError(status, msg)` call sites
 * keep compiling and behaving exactly as before.
 */
export class ApiError extends Error {
  status: number;
  code?: string;
  body?: Record<string, unknown>;
  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    if (body && typeof body.code === 'string') this.code = body.code;
  }
}

/**
 * Bug-investigation fix: a clean message to show the USER for an error.
 * Returns the `message` of `ApiError`/`Error` (without the technical "ApiError:" prefix — `String(e)`
 * used to add that). Since `http()` now puts the server's error body (`{error}`) into the message,
 * toasts show meaningful text. Use this in all views' toast/error display.
 */
export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  return 'Unknown error';
}

// ── F6.2: session-rejection detection (pure logic — tested) ─────────────────
/** Is the error an ApiError with HTTP 401/403? (token invalid/revoked/unauthorized). */
export function isAuthError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

/**
 * A 403 that means "not for your scope", not "your token is bad".
 *
 * The server labels the organization-scope refusals it serves for a host object with no organization
 * boundary (`org_scope_refused`). They are a property of WHERE the caller is, not of WHO they are.
 */
/** True when `cap` is false only because of the caller's organization scope — see `Capabilities.scopeRefused`. */
export function isScopeRefused(caps: Capabilities | undefined, cap: keyof Capabilities): boolean {
  return !!caps?.scopeRefused?.includes(cap as string);
}

export function isScopeError(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'org_scope_refused';
}

/**
 * Is this the server saying the CREDENTIAL is no good?
 *
 * Only 401 — and the reason is about COVERAGE, not about what a 403 means in the abstract.
 *
 * A first version of this note claimed no 403 ever indicates a bad credential. That is false, and
 * measured: on the free `roleAuth` path a WRITE with no valid identity answers 403, not 401
 * (`auth/role-auth.ts:202`, and the same choice in `adapter.ts:37` and `gate.ts:143`, both
 * `action === 'write' ? 403 : 401`).
 *
 * What holds is narrower and sufficient: every READ answers 401 for an unidentified caller
 * (`role-auth.ts:206`, `auth-ee/rbac.ts:68` — measured across five provider configurations), and
 * there is no screen in this UI that does not read. So a revoked or expired token still produces a
 * 401 within the first render, and the session still ends. Ignoring 403 costs nothing that 401 does
 * not already cover, and buys the case below.
 *
 * The residual: a reverse proxy in front of Studio that answers 403 to EVERYTHING would never trip
 * the automatic sign-out. Manual logout is unaffected — it is bound to no query.
 *
 * The cost of collapsing it was a loop with no exit. Measured: a principal whose grants omit
 * `threads:read` lands on `/inspector` (the default route), `useThreads` fires, 403 comes back, and
 * the token — a perfectly valid one — is cleared. Signing in again returns them to the same page and
 * the same 403. `threads:read` sits in the permission catalogue described as "View conversations —
 * end users' own words", which is exactly the grant an operator withholds on purpose, and the Users
 * screen exists to compose such sets.
 *
 * An earlier fix took the same shape but only exempted refusals CARRYING `org_scope_refused`, so a
 * permission denial — which carries no code — fell straight back into the loop. Keyed on status now,
 * so a new kind of 403 cannot reopen it.
 */
export function isCredentialError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/**
 * Mid-session rejection → should we fall back to a clean login?
 * Returns true ONLY when auth is ON (authRequired) AND a token is present. When there is no
 * token (we're already on the Login screen), always returns false to avoid a re-login loop —
 * the 401 there is shown by the Login component with its own error message.
 *
 * A 403 never gets here (see `isCredentialError`), and that is not a refinement — it is the whole
 * behaviour. Every route stays registered even when the nav hides its row, so typing `/cache` or
 * landing on the default `/inspector` mounts a view whose hooks fire regardless of the caller's
 * grants. Answering those refusals by clearing the token signed people out for VISITING A PAGE: every
 * 5s, on every login, until they stopped using the URL.
 *
 * Fixed once for organization-scope refusals only, by exempting the `org_scope_refused` code. A
 * permission denial carries no code, so it went straight back into the same loop — and that is the
 * common case, since composing narrow grants is what the Users screen is for.
 */
export function shouldForceReauth(input: { err: unknown; authRequired: boolean; hasToken: boolean }): boolean {
  return input.authRequired && input.hasToken && isCredentialError(input.err);
}

/**
 * Bug-investigation fix #4: react-query retry — 401/403 (token invalid/revoked/unauthorized) isn't
 * worth retrying; App.tsx already falls back to a clean login via forceReauthIf, so a retry would
 * only delay that reauth trigger. For other errors (network/5xx) retry at most once.
 */
export function queryRetry(failureCount: number, error: unknown): boolean {
  return !isAuthError(error) && failureCount < 1;
}
/** `status` is the queue's own (`JobState`); a newer server's word is shown as it came. */
export interface JobStatus { id: string; type: string; status: JobState | (string & {}); attempts: number; }
/**
 * One quarantined event delivery (GET /dead-events) — the shape @gnldev/events' `listDeadEvents`
 * returns. Addressed by the triple `(topic, consumer, id)`, never by `id` alone: a topic fans out, so
 * the same event carries one dead-letter record for every consumer whose handler gave up on it.
 */
export interface DeadEvent {
  id: string;
  topic: string;
  consumer: string;
  /** `quarantined` = parked. `released` = handed back, awaiting the next poll. `delivered` = it later succeeded (kept as history). */
  status: 'quarantined' | 'released' | 'delivered';
  /**
   * The handler's own failure text — present only when the caller carries `payloads:read`.
   *
   * It is gated alongside the body rather than with the rest of the row because it is PRODUCED from
   * the body: a handler that validates an event quotes the value it rejected, so this field carries
   * the payload by another name (measured: `ValidationError: ssn '123-45-6789' invalid…`).
   */
  error?: string;
  /** This record has failure text the caller may not read. Never set together with `error`. */
  errorRestricted?: boolean;
  attempts: number;
  at: number;
  /** Set once released — a release stamps the record, it does not remove it. */
  releasedAt?: number;
  /** How many times it has been handed back. */
  releases?: number;
  /**
   * The event body as the producer emitted it — present only when the caller carries `payloads:read`
   * (the server withholds it otherwise; see `payloadRestricted`). `undefined` is ambiguous on its own,
   * which is exactly why the server sends the flag rather than leaving the field missing.
   */
  payload?: unknown;
  /** The caller asked for the body and may not see it. Never set together with `payload`. */
  payloadRestricted?: boolean;
}
/** One (topic, consumer) pair the dead-letter view can be pointed at (GET /dead-events/topics). */
export interface EventTopic { topic: string; consumers: string[] }
/** Structurally compatible with @gnldev/cache `stats()` (server GET /cache/stats). */
export interface CacheStats { hits: number; misses: number; hitRate: number; size: number; }
/** Structurally compatible with @gnldev/scheduler `TriggerInfo` (server GET /scheduler/triggers). */
export interface SchedulerTrigger {
  id: string;
  name: string;
  kind: 'at' | 'every' | 'cron';
  /** kind='at' → epoch ms; kind='every' → period (ms); kind='cron' → a 5-field cron expression. */
  value: number | string;
  /** The scheduled workflow's argument. Withheld without `payloads:read` — nothing here renders it. */
  input?: unknown;
  nextRunAt: number;
  attempts: number;
  maxAttempts: number;
  fireCount: number;
  status: Exclude<TriggerState, 'removed'>;
  misfire: 'latest' | 'earliest' | 'none' | 'catchup';
  /** The IANA zone a cron is read in; absent = UTC. */
  tz?: string;
  /**
   * The failed workflow's own error text — withheld without `payloads:read`, because the workflow
   * ran on `input` and its message can quote it (same reasoning as `DeadEvent.error`). A `canceled`
   * trigger's is the store's own text (its run was canceled) and is always given.
   */
  lastError?: string;
  /** This trigger failed with text the caller may not read. Never set together with `lastError`. */
  lastErrorRestricted?: boolean;
  lastErrorAt?: number;
}
export interface VectorMatch { id: string; text: string; score: number; metadata?: Record<string, unknown>; }
export interface DatasetMeta { id: string; cases: number; description?: string; }
export interface EvalCaseResult { caseId: string; output: string; scores: Record<string, { score: number; reason?: string }>; /** The case did not finish. */ error?: string }
/** `cases` keeps each case's place: `null` is one a suite stopped early never ran. */
export interface EvalDatasetResult { datasetId: string; cases: (EvalCaseResult | null)[]; aggregate: Record<string, number>; }
// threadId is optional: only present on runs tied to a thread (backend ready — server /runs).
// `workKey` is the caller's own name for the unit of work, read off the run's `:input` by the
// journal's own listRuns (RunSummary.workKey — package #2). Optional the same way `agent` is: absent
// on every run started before the field existed and on every caller that never declared one. A
// LABEL, never an address — every api.* call below still addresses a run by `runId`.
export interface RunSummary {
  runId: string; status: RunStatus; modelSteps: number; toolCalls: number; threadId?: string; agent?: string; workKey?: string; parentRunId?: string;
  /** How many of the runs it delegated still wait; absent when none does. The status is the run's own: one that ended reads its ending. */
  waitingChildren?: number;
}
/**
 * S4 pagination envelope: GET /runs?limit=&cursor= (newest first).
 *
 * `total` is OPTIONAL because only some backends can produce it. Studio's own `/runs` returns it
 * (it has a cheap status aggregate); `@gnldev/server`'s `/runs` returns `{items,nextCursor}` and
 * never has — this type used to require it anyway, so against a real server `total` was `undefined`
 * at runtime and every consumer's `?? 0` rendered a confident **0 runs** next to a full list.
 *
 * It stays optional rather than being backfilled into the server for the same reason
 * `WorkflowRunRegistryPage` below has never carried one: the paged path delegates to
 * `listRunsPaged`, and there is no CHEAP filtered count behind it. Not "impossible" — a count can
 * always be bought with another query — which is why this is a `?count=1`-shaped opt-in later rather
 * than a field the envelope guarantees. Render the count when it is there; when it is not, say how
 * many are loaded and that more exist — never invent a denominator.
 */
export interface RunsPage { items: RunSummary[]; nextCursor?: string; total?: number; }
/** API-09: optional GET /runs filters (status/agent pushed down server-side; q = runId substring). */
export interface RunsFilter { status?: RunSummary['status']; agent?: string; q?: string; }
/** POST /retention/sweep response (purged, waitingRuns and unfinishedRuns are truncated to the first 100). */
export interface SweepResult { /** Runs it could not delete, with the runs under each and the reason; the next sweep tries again. */ failedTrees?: { runId: string; runs: number; reason: string }[]; ok: boolean; scanned: number; purged: string[]; keptSuspended: number; waitingRuns?: { runId: string; waitsFor: string[] }[]; keptUnfinished?: number; unfinishedRuns?: string[]; keptNoTs: number; deletedEntries: number; }
export interface JournalEntry { key: string; runId: string; kind: 'model' | 'tool'; value: unknown; seq: number; ts?: number; }
export interface RunState { step: number; messages: any[]; pending: { toolCallId: string; toolName: string }[]; }
export interface DiffResult { step: number; added: any[]; pendingBefore: any[]; pendingAfter: any[]; }
export interface RunCost { inputTokens: number; outputTokens: number; cachedTokens?: number; totalTokens: number; costUsd: number; byModel?: Record<string, any>; }
export interface TraceSpan {
  name: string; kind: 'model' | 'tool'; startMs: number; durationMs: number;
  /** step order for model spans. */
  step?: number;
  /** index of the model span a tool span belongs to (nested tree); null for model spans. */
  parent?: number | null;
  attrs?: Record<string, unknown>;
}
export interface TraceResult { totalMs: number; cost: RunCost; spans: TraceSpan[]; }
/** Dynamic agent-network trace for a single run (matches server getNetworkTrace exactly). */
export type NetworkRouteDecision = { action: 'route'; agent: string; task: string } | { action: 'final'; answer: string };
export interface NetworkTraceStep { i: number; agent: string; task: string; text: string; }
export interface NetworkTrace { routes: { i: number | 'final'; decision: NetworkRouteDecision }[]; steps: NetworkTraceStep[]; }
/** Audit report (structurally identical to @gnldev/durable recordProcessorReport/readProcessorReports). */
export interface ProcessorReport { name: string; phase: 'input' | 'output' | 'tool'; findings: unknown; ts?: number; }
/** A guard decision journaled by the runtime (duplicate guard / loop detection / maxToolCalls). */
export interface RunIncident {
  at: number;
  source: 'duplicate-guard' | 'loop-detection' | 'max-tool-calls' | 'taint-guard';
  action: 'warn' | 'reflect' | 'block' | 'suspend';
  toolName: string;
  toolCallId: string;
  message: string;
  detail?: Record<string, unknown>;
}
/** One materialized day (or all-time) bucket's counter fields — see @gnldev/durable readMetricsSummary.
 *  `score:<name>:avg` fields (P2-skor) appear dynamically, one pair per scorer that has run in that bucket. */
export interface MetricsDayEntry { day: string; fields?: Record<string, number>; }
export interface Metrics {
  total: number; byStatus: Record<string, number>; costUsd: number; tokens: number;
  /** 'materialized' (counters available → byDay is populated) | 'scan' (legacy full scan, no byDay). Absent on older servers. */
  source?: 'materialized' | 'scan';
  /** Last N UTC day buckets, oldest first — only present when source === 'materialized'. */
  byDay?: MetricsDayEntry[];
}
export interface MetricsRun {
  runId: string; status: string; modelSteps: number; toolCalls: number;
  startTs: number | null; durationMs: number | null; costUsd: number; totalTokens: number;
  /** The caller's name for the work (same field as `RunSummary.workKey`, served on this row so the
   *  Observability table does not need a second query to label a hash). Absent when none was declared. */
  workKey?: string;
}
/** One recalled message ref from GET /runs/:id/memory-context — score present only on similarity HITS. */
export interface RecalledMessageRef { threadId: string; seq: number; role: string; preview: string; score?: number }
/** The ':memctx' provenance record durable freezes next to ':input' — WHERE each context part came from. */
export interface MemoryContextRecord {
  v: 1; threadId: string; recalled: RecalledMessageRef[]; recentCount: number;
  /** The window messages themselves (capped) — absent on records written before the field existed. */
  recent?: RecalledMessageRef[];
  observationCount?: number; workingMemoryChars?: number; incomingCount: number; echoTrimmed: number;
  /**
   * SILENT DATA LOSS, made visible: the input-processor chain left no recoverable copy of this turn,
   * so the thread was stored with an answer and NO question (`incomingCount` is then 0). The value
   * says which of the three ways it happened — `messages-dropped` (the chain returned no `messages`
   * array at all), `boundary-lost` (it rebuilt everything, so nothing anchors the history/incoming
   * split), `turn-dropped` (the split is known and the chain removed the turn from it). Absent on
   * every healthy run, and on records written before @gnldev/durable started stamping it.
   */
  incomingUnrecoverable?: 'messages-dropped' | 'boundary-lost' | 'turn-dropped';
  /**
   * The turn was deduplicated on the POST-processor (masked) shapes. What is lost is the turn COUNT,
   * not content: two genuinely different raw questions that redact to the same string are
   * indistinguishable at that point, and the model sees one identical string either way. A note, not
   * a warning. Absent when the dedupe did not fire.
   */
  incomingDedupedByShape?: true;
  /** Where each part of the frozen input came from — read it through `MemoryContextResponse.layout`, never here. */
  layout?: unknown;
  systemSpans?: unknown;
}
/** A span `[start, end)` over the frozen `:input.messages`. */
export type MemoryLayoutSpan = [number, number];
/** @gnldev/durable MemoryLayout, the fields the Inspector reads. */
export interface MemoryLayout {
  v: 1; n: number;
  status: 'exact' | 'changed' | 'counts-mismatch' | 'boundary-lost' | 'no-messages' | 'unresolved';
  observations?: MemoryLayoutSpan; recall?: MemoryLayoutSpan; recent?: MemoryLayoutSpan; incoming?: MemoryLayoutSpan;
  rewritten?: number[]; foreign?: number[]; ambiguous?: number[]; droppedByChain?: number; incomingAlreadyInThread?: number;
}
/** @gnldev/durable MemoryLayoutReading — the server's reading of a run's layout against its frozen input. */
export type MemoryLayoutReading =
  | { status: 'absent'; reason: 'no-record' | 'no-layout' | 'unknown-version' | 'malformed' | 'input-mismatch' | 'unresolved' }
  | { status: 'present'; layout: MemoryLayout; systemSpans?: { workingMemory?: { span?: MemoryLayoutSpan; start?: number; chars: number; status: 'exact' | 'moved' | 'rewritten' | 'unbounded' | 'lost' } } };
/**
 * GET /runs/:id/memory-context. `context` is the record as stored — of any shape: a reader checks every
 * field it uses. `layout` is absent from a server older than the layout.
 */
export interface MemoryContextResponse { context: unknown; layout?: MemoryLayoutReading }
export interface AgentMeta { name: string; model: string; system?: string; hasTools: boolean; maxSteps?: number; tools?: ToolMeta[]; orgs?: string[]; }
// ── Agent approval registry (governance — structurally compatible with @gnldev/durable's agent-registry.ts) ──
export type AgentApprovalStatus = 'pending' | 'approved' | 'changed' | 'blocked';
export interface AgentRegistryRecord {
  name: string;
  status: AgentApprovalStatus;
  /** Fingerprint of the CURRENTLY-seen config; for `changed` this is the NEW (drifted) fingerprint. */
  fingerprint: string;
  /** The fingerprint that was approved (set on approve) — drift = fingerprint !== approvedFingerprint. */
  approvedFingerprint?: string;
  firstSeenAt: number;
  updatedAt: number;
  approvedBy?: string;
  approvedAt?: number;
  note?: string;
}
export interface ToolMeta { name: string; description?: string; guarded?: boolean; }
export interface ToolListItem { name: string; description?: string; guarded?: boolean; agents: string[]; shared?: boolean; inputSchema?: unknown; }
export interface WorkflowMeta { name: string; steps: { id: string; kind: string }[]; input?: { schema?: unknown; example?: unknown; description?: string }; source?: 'code' | 'managed'; description?: string; }
export interface WorkflowStepDef { id: string; agentName: string; prompt?: string; }
export interface WorkflowDef { name: string; description?: string; steps: WorkflowStepDef[]; createdAt?: number; updatedAt?: number; }
export interface ThreadRecord { id: string; resourceId?: string; title?: string; createdAt?: number; updatedAt?: number; }
export interface A2AEdge { parentRunId: string; remoteAgent: string; remoteRunId?: string; status?: string; }
export interface McpServerInfo { id: string; name?: string; tools: { name: string; description?: string; inputSchema?: unknown }[]; error?: string; }
export interface WorkflowRunResult { ok?: boolean; runId: string; output?: unknown; suspended?: boolean; paused?: boolean; canceled?: boolean; dryRun?: boolean; stepId?: string; reason?: unknown; steps: { id: string; kind: string; output: unknown }[]; }
export interface WorkflowRunSummary { runId: string; startedAt?: number; steps: number; status: WorkflowRunStatusName; suspended: boolean; }
/** A workflow run's status on the store (@gnldev/durable `WORKFLOW_RUN_STATUSES`); a run that executes has none. */
export type WorkflowRunStatusName = WorkflowState;
/**
 * D3-A: one record from the `wfrun:` run REGISTRY (GET /workflows/runs — P0.4), covering code AND
 * managed workflows in one scan. The registry key is only `wfrun:<runId>` — historically the record
 * carried no workflow `name`, so the workflow that produced a suspended run had to be picked by the
 * user (see Workflows.tsx's suspended-runs inbox) rather than inferred.
 * FLOW-08: `workflowName` is an OPTIONAL server-side addition — OLDER registry records (written before
 * the server started stamping it) won't have it, so callers must keep working when it's absent (see
 * Workflows.tsx's `deriveWorkflowName` fallback, which derives it from the runId's `wf-<name>-<ts>`
 * convention instead of forcing the user to guess from a flat dropdown).
 */
export interface WorkflowRunRegistryItem {
  runId: string;
  status: WorkflowRunStatusName;
  /** FLOW-08: the workflow this run belongs to, when the server recorded it (optional — absent on
   *  Older records). When present, this is authoritative (not a guess).
   *  Package #4 widened where it comes from: the server now also reads it out of the run's `:input`
   *  (`workflow: <name>`), so it is populated for engine-derived runIds too — those carry no name in
   *  their text for `deriveWorkflowName` to find. */
  workflowName?: string;
  /** The caller's own name for the job (`workKey`, package #2), when the run recorded one. A LABEL
   *  for a human — an engine-derived runId is an opaque hash, and this is the only thing on the row
   *  that says which piece of work it is. Never an address: every API call still uses `runId`. */
  workKey?: string;
  /** Suspended: the step waiting on resume. Canceled: the step that would have run next (if known). */
  stepId?: string;
  /** Suspended: the waitId to key the resume payload by (`{ [waitId]: payload }`) — absent means the
   * UI cannot address a precise resume target (honestly surfaced, see SuspendedRunsInbox). */
  waitId?: string;
  reason?: unknown;
  updatedAt: number;
}
/** API-03: paged envelope for GET /workflows/runs?limit= (same shape as RunsPage, minus `total` — the
 *  registry doesn't have a cheap filtered-count aggregate, see server.ts's route JSDoc). */
export interface WorkflowRunRegistryPage { items: WorkflowRunRegistryItem[]; nextCursor?: string; }
export interface WorkflowRunState {
  runId: string; steps: { stepId: string; output: unknown }[]; suspended: boolean; suspend?: unknown;
  /** How the run ended, or where it stands (`running` while it executes). Absent for a run the store has no status of, and from an older server. */
  status?: WorkflowRunStatusName | RunStatus;
  /** The step it waits at, or would have run next. */
  stepId?: string;
  /** A canceled run's recorded reason. */
  reason?: unknown;
  /** What a failed run failed with. */
  error?: string;
  /** A failed run that left something open (a run it delegated that waits or works, a step in doubt): a cancel of it is accepted. */
  leftOpen?: boolean;
  /** Its steps whose effect nobody can tell. */
  inDoubt?: StepInDoubt[];
}
/** A workflow's side-effect step that threw or was cut off, with no output and no answer (GET /steps-in-doubt). */
export interface StepInDoubt {
  runId: string; workflow?: string; runStatus: RunStatus; stepKey: string; step: string; status: 'running' | 'failed'; attempts: number; idempotencyKey: string; since: number; message?: string;
}
export type WfStreamEvent =
  | { type: 'start'; data: { runId: string } }
  | { type: 'step'; data: { stepId: string; output: unknown; ts: number } }
  | { type: 'suspended'; data: WorkflowRunResult }
  | { type: 'paused'; data: WorkflowRunResult }
  | { type: 'canceled'; data: WorkflowRunResult }
  | { type: 'done'; data: WorkflowRunResult }
  | { type: 'error'; data: { error: string; code?: string } };
export interface ToolExecResult { ok?: boolean; result?: unknown; error?: string; blocked?: 'deny' | 'approval'; runId?: string; }
export interface RunResult { ok?: boolean; runId?: string; text?: string; interrupts?: Interrupt[]; error?: string; }
export interface Interrupt { toolCallId: string; toolName: string; args?: unknown; reason?: string; }
// ── Governance types (approvals / audit / organizations endpoints) ──────────────
export interface ApprovalItem {
  runId: string; toolCallId: string; toolName: string; args?: unknown; reason?: string;
  /** FAZ-8: the run's last activity — the inbox ages rows and flags abandoned ones. */
  suspendedAt?: number;
  /** WHOSE run this is (`resourceId`, frozen with the run's input). Absent on org work — batch,
   *  scheduler, anything started without a subject. A LABEL only: an owned run can still be
   *  resumable, see `ownerActor`. */
  owner?: string;
  /** The end user's `actor` stamp. The engine's ownership lock needs BOTH names to fire
   *  (`frozen.actor && opts.actor`), so this — not `owner` — is what makes the operator's Approve
   *  answer 409. Absent on an older server (additive), which reads exactly like an unstamped run:
   *  the row stays actionable, which is what that server would in fact allow. */
  ownerActor?: string;
  /** WHICH JOB the question is about — the caller's own name for it, from the same frozen `:input`
   *  entry as `owner`. Absent when none was declared, and on an older server. Beside the owner
   *  rather than instead of it: one says whose work this is, the other says which work. */
  workKey?: string;
  /** Set by the server (from @gnldev/durable `isOutcomeQuestion`) when the row is an OUTCOME question ("did this call's
   *  effect happen?"), not an approval: no Approve/Deny answers it, a person does in `gnl pending`. */
  outcome?: { key: string };
}
export interface SemanticGuardSummary {
  totals: { suspend: number; warn: number };
  byTool: Record<string, { suspend: number; warn: number }>;
  /** precision@suspend: her semantik askının insan sonucu (denied = gerçek mükerrer yakalandı,
   *  approved = "yine de koş" ≈ yanlış alarm payı üst sınırı). rate = denied/(denied+approved),
   *  karar yokken null. Eski sunucuda alan hiç yok (additive). */
  precision?: { approved: number; denied: number; pending: number; /** Ended with an answer no person gave; absent from an older server. */ notDecided?: number; rate: number | null };
  /** FAZ-7: which rung asked — deterministic identity, the rule ladder, or the judge. Absent on an
   *  older server (additive), so the card hides rather than showing three zeros. */
  byOrigin?: { identity: number; rule: number; judge: number };
  /** FAZ-7: what the deterministic half did without asking. `grayCalls` is the price quote for
   *  enabling the judge — the unit is CALLS (≤1 judge call each); it must NOT be added to droppedIdentity — with `rules` on,
   *  separator drops move into droppedByRule, so droppedIdentity shrinks on the same traffic. */
  scan?: { droppedIdentity: number; droppedByRule: number; droppedDiscriminator: number; droppedStamp: number; grayCalls: number };
  /** FAZ-7: every arm the judge took, including the ones that asked nothing. */
  judge?: { same: number; different: number; unsure: number; skipped: Record<string, number>; staleReplaced: number };
  /** Which identity declaration each question rested on, with the human's answer. `precision` says
   *  how many questions were wrong; this says WHICH declaration produced them, which is the part a
   *  developer can act on. `approved` is the same upper bound as in `precision` — a deliberate repeat
   *  waved through counts here too. Absent on an older server, and questions recorded before the
   *  field existed are omitted rather than shown with an empty key list. */
  byDeclaration?: { toolName: string; keys: string[]; suspend: number; approved: number; denied: number }[];
  recent: { runId: string; at?: number; action: string; toolName: string; message: string }[];
  unavailable?: string;
}
export interface AuditItem { id: string; at?: number; actor: string; action: string; target: string; org?: string; detail?: unknown; }
export interface OrganizationRow {
  id: string; label?: string; runs: number; tokens: number; costUsd: number;
  /** API-02: 'materialized' (counters served tokens/costUsd, O(1)) | 'scan' (legacy per-run readRun scan).
   * Absent on older servers. Mirrors Metrics.source. */
  source?: 'materialized' | 'scan';
  /** inherited: true → the limit doesn't come from the organization's OWN document but from the default fallback. */
  budget?: { usdLimit?: number; tokenLimit?: number; exceeded: boolean; inherited: boolean };
}
export interface BudgetLimit { usdLimit?: number; tokenLimit?: number }
export interface StudioUser {
  id: string; email?: string; name?: string; roles: string[]; orgId?: string; createdAt?: number;
  /** EXPLICIT fine-grained permissions (checkbox-level override). Undefined → permission comes from roles. */
  permissions?: string[];
  /** The token's expiry instant (epoch ms). Absent = no expiry. */
  expiresAt?: number;
  /** Last successful authenticate instant (epoch ms). */
  lastUsedAt?: number;
  /** true → the token has been revoked (access cut off, user record still exists). */
  revoked?: boolean;
}
/** A single fine-grained permission the admin can ASSIGN to a user (checkbox in the UI). The catalog
 *  itself is GNL-team-owned/code-defined and read-only — customers assign, never invent, permission ids. */
export interface PermissionCatalogEntry { id: string; label: string; group?: string; description?: string; }
/** GET /permissions/catalog response. `enabled: false` → fine-grained RBAC is off (free tier / no license):
 *  the UI must not render the checkbox editor, only the existing role select applies. */
export interface PermissionCatalog {
  enabled: boolean;
  permissions: PermissionCatalogEntry[];
  /** role → pre-checked permission ids, used to seed the checkboxes when a role is picked. */
  rolePresets: Record<string, string[]>;
}
export interface AuditFilters { limit?: number; action?: string; q?: string; }
export interface AgentVersion { version: number; model: string; system?: string; maxSteps?: number; note?: string; createdAt: number; }
export interface ManagedAgentRecord { name: string; active: number | null; versions: AgentVersion[]; }
export interface PolicyRule { tool: string; action: 'allow' | 'deny' | 'confirm' | 'approve' | 'require-approval'; reason?: string; }
export interface PolicyDoc { version: number; rules: PolicyRule[]; updatedAt?: number; }
/** USD per 1M tokens. `cachedInputPer1M` is the cache-READ rate; cache writes are not modelled. */
export interface ModelPrice { inputPer1M: number; outputPer1M: number; cachedInputPer1M?: number; }
export interface PricingResponse {
  version: number;
  /** Only what is stored in the journal — the operator's own edits. */
  overrides: Record<string, ModelPrice>;
  /** What the runtime actually prices with: the journal document layered over the shipped table. */
  effective: Record<string, ModelPrice>;

  /** The shipped table, so the editor can show what a row falls back to when its override is removed. */

  defaults?: Record<string, ModelPrice>;
  /** When true the document is the WHOLE table and the shipped defaults do not apply. */
  replace?: boolean;
  updatedAt?: number | null;
  /** False on a read-only journal — the screen shows the table but cannot save. */
  editable: boolean;
}
// ── fetch helpers ─────────────────────────────────────────────────────────
/**
 * API-07: shared HTTP-error-body reader (this used to be `http()`-only logic; the SSE helpers
 * below — streamAgent/runWorkflowStream — duplicated a stripped-down `!res.ok` branch that never
 * read the body, so a server-side rejection like `{error:"writes are not supported in an org
 * context…"}` only ever showed up as "403 Forbidden" in the Playground). Starts from the generic
 * "<status> <statusText>[ @ context]" text, then tries `res.clone().json()` and uses `.error` as
 * the message when it's a non-empty string; non-JSON/empty bodies leave `body` undefined and keep
 * the generic message. `context` (the request path) is optional so the SSE call sites — which have
 * no meaningful path to report — get the same generic text `http()` always produced.
 */
async function parseErrorResponse(res: Response, context?: string): Promise<{ message: string; body?: Record<string, unknown> }> {
  let message = context ? `${res.status} ${res.statusText} @ ${context}` : `${res.status} ${res.statusText}`;
  let body: Record<string, unknown> | undefined;
  try {
    const parsed = await res.clone().json();
    if (parsed && typeof parsed.error === 'string' && parsed.error) message = parsed.error;
    // API-05: keep the whole parsed body (code/detail/resumable/aggregate/…) on the error, not just `.error`.
    if (parsed && typeof parsed === 'object') body = parsed;
  } catch {
    /* not JSON / empty body → keep the generic message, body stays undefined */
  }
  return { message, body };
}
/** Message-only half of parseErrorResponse — used by streamAgent/runWorkflowStream, which report
 *  a plain string via `on({type:'error', data:{error}})` and have no `ApiError.body` to fill. */
async function errorMessageFromResponse(res: Response): Promise<string> {
  return (await parseErrorResponse(res)).message;
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(config.apiBase + path, {
    ...init,
    // authHeader(): adds Authorization if a token exists (empty if auth is off → old behavior).
    headers: { 'content-type': 'application/json', ...authHeader(), ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    // Bug-investigation fix: the server produces a meaningful error body ({error:'...'}) —
    // this used to go unread, so the user only saw a generic "400 Bad Request".
    const { message, body } = await parseErrorResponse(res, path);
    throw new ApiError(res.status, message, body);
  }
  const ct = res.headers.get('content-type') ?? '';
  return (ct.includes('application/json') ? res.json() : res.text()) as Promise<T>;
}
const get = <T>(p: string) => http<T>(p);
const post = <T>(p: string, body: unknown) => http<T>(p, { method: 'POST', body: JSON.stringify(body) });

/**
 * A lab call that spends, asked as a stream: `progress` events while it runs, then one `done` (the result)
 * or `error` (the reason — a provider's 429 included). Aborting `signal` closes the stream, and the server
 * starts no further replay.
 */
async function labStream<T>(path: string, body: unknown, onProgress: (p: LabProgress) => void, signal?: AbortSignal): Promise<T> {
  const res = await fetch(config.apiBase + path, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeader() }, body: JSON.stringify(body), signal,
  });
  if (!res.ok) throw new Error(await errorMessageFromResponse(res));
  if (!res.body) throw new Error(`${res.status} ${res.statusText}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const chunks = buf.split('\n\n');
    buf = chunks.pop() ?? '';
    for (const chunk of chunks) {
      let event = 'message', data = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      const parsed = JSON.parse(data);
      if (event === 'progress') onProgress(parsed as LabProgress);
      else if (event === 'done') return parsed as T;
      else if (event === 'error') throw new Error((parsed as { error: string }).error);
    }
  }
  throw new Error('the lab stream ended without a result');
}
const del = <T>(p: string) => http<T>(p, { method: 'DELETE' });
const patch = <T>(p: string, body: unknown) => http<T>(p, { method: 'PATCH', body: JSON.stringify(body) });

/** D3-A: the cross-workflow `wfrun:` registry (GET /workflows/runs — P0.4), optionally filtered by
 *  status. API-03: passing `limit` opts into the paged `{items,nextCursor}` envelope (a BOUNDED scan
 *  server-side, see server.ts's route JSDoc); omitted → the legacy flat array. Overloaded (rather than a
 *  union return) so a call site that passes a definite `limit` gets a definite `WorkflowRunRegistryPage`
 *  back — no `Array.isArray` narrowing needed there, and react-query's `useQuery` overload resolution
 *  (which chokes on a bare union queryFn return type) keeps working for useWorkflowRunsRegistry below. */
function workflowRunsRegistry(status?: WorkflowRunStatusName): Promise<WorkflowRunRegistryItem[]>;
function workflowRunsRegistry(status: WorkflowRunStatusName | undefined, limit: number): Promise<WorkflowRunRegistryPage>;
function workflowRunsRegistry(status?: WorkflowRunStatusName, limit?: number): Promise<WorkflowRunRegistryItem[] | WorkflowRunRegistryPage> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (limit != null) params.set('limit', String(limit));
  const qs = params.toString();
  const path = `/workflows/runs${qs ? `?${qs}` : ''}`;
  return limit != null ? get<WorkflowRunRegistryPage>(path) : get<WorkflowRunRegistryItem[]>(path);
}

export const api = {
  capabilities: () => get<Capabilities>('/capabilities'),
  /** Provider prefixes the model router understands — built-ins plus whatever the host registered. */
  modelProviders: () => get<{ providers: string[]; models: string[] }>('/model-providers'),
  runs: () => get<RunSummary[]>('/runs'),
  /** Memory provenance for a turn ('null' = not recorded: old run, memory off, read-only journal). */
  memoryContext: (id: string) => get<MemoryContextResponse>(`/runs/${encodeURIComponent(id)}/memory-context`),
  // API-09: optional server-side filters — SAME parameter names as @gnldev/server's GET /runs (status/agent
  // are pushed down to the engine; q is a runId substring). Filtering is done on the server so `total`
  // (shown in the search placeholder) always describes the same set as `items`.
  runsPage: (limit: number, cursor?: string, filters?: RunsFilter) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set('cursor', cursor);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.agent) params.set('agent', filters.agent);
    if (filters?.q) params.set('q', filters.q);
    return get<RunsPage>(`/runs?${params.toString()}`);
  },
  /** GDPR purge: permanently deletes ALL journal entries for the run (operator; caps.purge). A run that has not ended is refused (409 `run_not_ended`, its `runs`) without `allowUnfinished`. */
  purgeRun: (id: string, allowUnfinished = false) => del<{ ok: boolean; deleted: number }>(`/runs/${encodeURIComponent(id)}${allowUnfinished ? '?allowUnfinished=true' : ''}`),
  /** TTL sweep: purges runs older than olderThanMs (suspended ones are kept by default). */
  retentionSweep: (body: { olderThanMs: number; keepSuspended?: boolean }) =>
    post<SweepResult>('/retention/sweep', body),
  /**
   * Thread state no erasure request can reach — READ ONLY, unlike the sweep above.
   *
   * `sweepThreads` reports the same list but purges as it goes, so a panel that wanted to show the
   * number could only get it by deleting data. `count` and `unrecognisedKeys` are deliberately two
   * numbers: one is state whose owner is gone, the other is state written under an `xthr:` family
   * this build cannot parse. Summing them would make neither actionable.
   */
  retentionOrphans: () =>
    get<{ count: number; threadIds: string[]; unrecognisedKeys: string[] }>('/retention/orphans'),
  run: (id: string) => get<JournalEntry[]>(`/runs/${encodeURIComponent(id)}`),
  state: (id: string, step?: number) => get<RunState>(`/runs/${encodeURIComponent(id)}/state${step != null ? `?step=${step}` : ''}`),
  diff: (id: string, step: number) => get<DiffResult>(`/runs/${encodeURIComponent(id)}/diff?step=${step}`),
  cost: (id: string) => get<RunCost>(`/runs/${encodeURIComponent(id)}/cost`),
  runScores: (id: string) => get<{ scores: Record<string, { score: number; reason?: string }> }>(`/runs/${encodeURIComponent(id)}/scores`),
  /** Audit reports: PII redaction/prompt-injection detection/moderation findings (only call when caps.processors is on). */
  processorReports: (id: string) => get<{ reports: ProcessorReport[] }>(`/runs/${encodeURIComponent(id)}/processors`),
  /** Guard incidents (duplicate guard / loop detection / maxToolCalls — warn/reflect/block/suspend). */
  runIncidents: (id: string) => get<{ incidents: RunIncident[] }>(`/runs/${encodeURIComponent(id)}/incidents`),
  /** Saga unwind (IRREVERSIBLE unless dryRun): undo the run's executed side effects in reverse order. */
  compensateRun: (id: string, dryRun = false) =>
    post<{ ok: boolean; report: { entries: { toolName?: string; status: string }[] } }>(`/runs/${encodeURIComponent(id)}/compensate`, { dryRun }),
  trace: (id: string) => get<TraceResult>(`/runs/${encodeURIComponent(id)}/trace`),
  // Gap closer: a single run's dynamic agent-network (runNetwork) routing decisions + steps.
  // Server GET /runs/:id/network already existed (getNetworkTrace); it just wasn't used in the UI.
  runNetwork: (id: string) => get<NetworkTrace>(`/runs/${encodeURIComponent(id)}/network`),
  metrics: () => get<Metrics>('/metrics'),
  // API-10: optional ?limit= (server clamps 1..1000, see server.ts's /metrics/runs) — without it the
  // client used to download a metrics row for EVERY run in the journal on every 10s poll, no matter how
  // many the UI actually renders. `undefined` keeps the old unlimited request (used nowhere currently,
  // kept for API completeness / any future direct caller).
  metricsRuns: (limit?: number) => get<{ runs: MetricsRun[] }>(`/metrics/runs${limit != null ? `?limit=${limit}` : ''}`),
  agents: () => get<AgentMeta[]>('/agents'),
  tools: () => get<ToolListItem[]>('/tools'),
  workflows: () => get<WorkflowMeta[]>('/workflows'),
  threads: (resourceId?: string) => get<ThreadRecord[]>(`/threads${resourceId ? `?resourceId=${encodeURIComponent(resourceId)}` : ''}`),
  messages: (id: string) => get<any[]>(`/threads/${encodeURIComponent(id)}/messages`),
  /**
   * FLOW-10: truncates a thread's PERSISTED history — `afterIndex` is INCLUSIVE (kept), everything
   * after it is removed. Index space matches GET /threads/:id/messages' response order (the same
   * array Playground's `mapMessages` consumes) — NOT the local, possibly-fanned-out `Msg[]` index.
   * 501 when the host's memory adapter doesn't implement truncateMessagesAfter (see Playground's
   * warnStaleServerHistory fallback); 400 if `afterIndex` is missing/not a number.
   */
  truncateThreadMessages: (id: string, afterIndex: number) =>
    http<{ ok: boolean; removed: number }>(`/threads/${encodeURIComponent(id)}/messages`, { method: 'DELETE', body: JSON.stringify({ afterIndex }) }),
  workingMemory: (id: string) => get<unknown>(`/threads/${encodeURIComponent(id)}/working-memory`),
  renameThread: (id: string, title: string) => patch<{ ok: boolean; thread: ThreadRecord }>(`/threads/${encodeURIComponent(id)}`, { title }),
  deleteThread: (id: string) => del<{ ok: boolean }>(`/threads/${encodeURIComponent(id)}`),
  scorers: () => get<string[]>('/scorers'),
  datasets: () => get<DatasetMeta[]>('/datasets'),
  runDataset: (id: string, scorers?: string[]) => post<EvalDatasetResult>(`/datasets/${encodeURIComponent(id)}/run`, { scorers }),
  a2aNetwork: () => get<A2AEdge[]>('/a2a-network'),
  mcpServers: () => get<McpServerInfo[]>('/mcp-servers'),
  fork: (id: string, step: number, newRunId?: string) => post<any>(`/runs/${encodeURIComponent(id)}/fork`, { step, newRunId }),
  resume: (id: string, approvals: Record<string, boolean>) => post<RunResult>(`/runs/${encodeURIComponent(id)}/resume`, { approvals }),
  runAgent: (name: string, body: AgentRunBody) => post<RunResult>(`/agents/${encodeURIComponent(name)}/run`, body),
  jobs: () => get<JobStatus[]>('/jobs'),
  /** Re-queues a failed (dead-letter) job (only call when caps.queueManage is on). */
  retryJob: (id: string) => post<{ ok: boolean; id: string }>(`/jobs/${encodeURIComponent(id)}/retry`, {}),
  /** The (topic, consumer) pairs the dead-letter list can be pointed at — empty if the host does not enumerate them. */
  deadEventTopics: () => get<EventTopic[]>('/dead-events/topics'),
  /**
   * Quarantined deliveries for ONE topic+consumer. EXPENSIVE server-side (it scans the whole topic
   * log), so this is fetched on an explicit operator action and never on an interval — and the server
   * Runs one such scan at a time, answering 429 to a second, different one.
   *
   * `payload=1` is sent ALWAYS and is not the thing that decides whether bodies come back: the server
   * additionally requires `payloads:read`, and a caller without it gets `payloadRestricted: true` per
   * record instead of the body (and instead of losing the list). Asking unconditionally is what lets
   * the row expander explain WHICH of the two happened without a second request — and a second request
   * would mean a second whole-log scan, which is the one thing this surface must not do.
   */
  deadEvents: (topic: string, consumer: string) =>
    get<DeadEvent[]>(`/dead-events?topic=${encodeURIComponent(topic)}&consumer=${encodeURIComponent(consumer)}&payload=1`),
  /** Hands a quarantined event back for delivery to ONE consumer (only call when caps.eventsManage is
   *  On). Unlike retryJob this does not open a second record — the existing one becomes `released`. */
  releaseDeadEvent: (topic: string, consumer: string, id: string) =>
    post<{ ok: boolean }>('/dead-events/release', { topic, consumer, id }),
  cacheStats: () => get<CacheStats>('/cache/stats'),
  labCatalog: () => get<LabCatalog>('/lab'),
  labPlan: (runId: string, model: string, trials: number) => get<LabPlan>(`/lab/plan?runId=${encodeURIComponent(runId)}&model=${encodeURIComponent(model)}&trials=${trials}`),
  labExplain: (body: { runId: string; model: string; trials: number }, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabExplanation>('/lab/explain', body, onProgress, signal),
  labExperiments: (kind: LabExperiment['kind'], target: string) => get<{ items: LabExperiment[] }>(`/lab/experiments?kind=${kind}&target=${encodeURIComponent(target)}`),
  labCapsuleBase: (runId: string) => get<LabCapsuleBase>(`/lab/capsule?runId=${encodeURIComponent(runId)}`),
  labCapsule: (body: LabCapsuleBody, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabCapsule>('/lab/capsule', body, onProgress, signal),
  labThreadPlan: (q: { threadId: string; model: string; trials?: number; offset?: number; workingMemory?: boolean; overrides?: string[]; corrections?: string[]; suggest?: boolean; guess?: boolean }) =>
    get<LabThreadPlan>(`/lab/thread-plan?threadId=${encodeURIComponent(q.threadId)}&model=${encodeURIComponent(q.model)}${q.trials !== undefined ? `&trials=${q.trials}` : ''}${q.offset ? `&offset=${q.offset}` : ''}${q.workingMemory ? '&wm=1' : ''}${q.overrides?.length ? `&overrides=${q.overrides.map(encodeURIComponent).join(',')}` : ''}${q.corrections?.length ? `&corrections=${q.corrections.map(encodeURIComponent).join(',')}` : ''}${q.suggest ? '&suggest=1' : ''}${q.guess ? '&guess=1' : ''}`),
  labThread: (body: LabThreadBody, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabThreadDiagnosis>('/lab/thread', body, onProgress, signal),
  labPrunePlan: (q: { runId: string; model: string; prompts: number; trials: number; control: boolean }) =>
    get<LabPrunePlan>(`/lab/prune-plan?runId=${encodeURIComponent(q.runId)}&model=${encodeURIComponent(q.model)}&prompts=${q.prompts}&trials=${q.trials}${q.control ? '&control=1' : ''}`),
  labPrune: (body: LabPruneBody, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabPrune>('/lab/prune', body, onProgress, signal),
  labWordsPlan: (q: { runId: string; model: string; samples: number; words?: string[] }) =>
    get<LabWordsPlan>(`/lab/words-plan?runId=${encodeURIComponent(q.runId)}&model=${encodeURIComponent(q.model)}&samples=${q.samples}${q.words?.length ? `&words=${encodeURIComponent(JSON.stringify(q.words))}` : ''}`),
  labWords: (body: { runId: string; model: string; tool: string; words: string[]; samples: number }, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabWords>('/lab/words', body, onProgress, signal),
  labScenarios: (agent: string) => get<{ items: LabScenario[] }>(`/lab/scenarios?agent=${encodeURIComponent(agent)}`),
  labPlaygroundBase: (agent: string) => get<LabPlaygroundBase>(`/lab/playground/base?agent=${encodeURIComponent(agent)}`),
  labPlay: (body: { agent: LabPlaygroundAgent; model: string; messages: LabMessage[] }) => post<LabPlay>('/lab/playground/play', body),
  labMeasure: (body: { agent: LabPlaygroundAgent; model: string; messages: LabMessage[]; expect: LabExpectation; trials: number; compareTo?: LabPlaygroundAgent }, onProgress: (p: LabProgress) => void, signal?: AbortSignal) =>
    labStream<LabMeasure>('/lab/playground/measure', body, onProgress, signal),
  labSavePlaygroundScenario: (body: { agent: string; title: string; definition: LabPlaygroundAgent; messages: LabMessage[]; expect: LabExpectation }) => post<LabSavedScenario>('/lab/playground/scenario', body),
  labRunPlaygroundScenarios: (body: { agent: string; definition: LabPlaygroundAgent; model: string; trials: number; ids?: string[] }, onProgress: (p: LabProgress) => void, signal?: AbortSignal) =>
    labStream<LabScenarioRuns>('/lab/playground/scenarios/run', body, onProgress, signal),
  labSavedScenarios: (agent: string) => get<{ items: LabSavedScenario[] }>(`/lab/saved-scenarios?agent=${encodeURIComponent(agent)}`),
  labSaveScenario: (body: LabSaveScenarioBody) => post<LabSavedScenario>('/lab/saved-scenarios', body),
  labUpdateScenario: (agent: string, id: string, edit: { title?: string; expect?: LabExpectation; results?: LabSavedScenario['results']; answers?: LabSavedScenario['answers'] }) =>
    patch<LabSavedScenario>(`/lab/saved-scenarios/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`, edit),
  labDeleteScenario: (agent: string, id: string) => del<{ deleted: string }>(`/lab/saved-scenarios/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`),
  labRunScenarios: (body: { agent: string; model: string; trials: number; ids?: string[] }, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabScenarioRuns>('/lab/saved-scenarios/run', body, onProgress, signal),
  labFormPlan: (agent: string, trials: number, scenarios: string[], tools: LabFormTools = {}) => get<LabFormPlan>(`/lab/form-plan?agent=${encodeURIComponent(agent)}&trials=${trials}&scenarios=${scenarios.map(encodeURIComponent).join(',')}${tools.withoutTools?.length ? `&withoutTools=${tools.withoutTools.map(encodeURIComponent).join(',')}` : ''}${tools.addTools?.length ? `&addTools=${encodeURIComponent(JSON.stringify(tools.addTools))}` : ''}`),
  labBestForm: (body: { agent: string; model: string; trials: number; scenarios: string[] } & LabFormTools, onProgress: (p: LabProgress) => void, signal?: AbortSignal) => labStream<LabBestForm>('/lab/best-form', body, onProgress, signal),
  optimizerCatalog: () => get<OptimizerCatalog>('/optimizer'),
  optimizerDiagnosis: (agent: string) => get<OptimizerDiagnosis>(`/optimizer/diagnosis?agent=${encodeURIComponent(agent)}`),
  optimizerReplay: (body: { agent: string; model: string; limit?: number; keepLast?: number }) => post<OptimizerReplay>('/optimizer/replay', body),
  optimizerHistory: (agent: string) => get<{ items: OptimizerExperiment[] }>(`/optimizer/history?agent=${encodeURIComponent(agent)}`),
  optimizerReport: (agent: string) => get<{ markdown: string }>(`/optimizer/report?agent=${encodeURIComponent(agent)}`),
  /** If key is given, only that key is deleted; if not given, (best-effort) all keys known to the host
   *  are deleted (only call when caps.cacheManage is on). */
  invalidateCache: (key?: unknown) => post<{ ok: boolean; deleted: number }>('/cache/invalidate', { key }),
  schedulerTriggers: () => get<SchedulerTrigger[]>('/scheduler/triggers'),
  knowledgeSearch: (query: string, topK?: number) => post<VectorMatch[]>('/knowledge/search', { query, topK }),
  runWorkflow: (name: string, body: { input?: unknown; runId?: string; maxSteps?: number; dryRun?: boolean; resume?: Record<string, unknown> }) => post<WorkflowRunResult>(`/workflows/${encodeURIComponent(name)}/run`, body),
  workflowRun: (runId: string) => get<WorkflowRunState>(`/workflows/run/${encodeURIComponent(runId)}`),
  workflowRuns: (name: string, limit?: number) =>
    get<WorkflowRunSummary[]>(`/workflows/${encodeURIComponent(name)}/runs${limit ? `?limit=${limit}` : ''}`),
  workflowRunsRegistry,
  /** D3-A: durably cancels a workflow run (studio's counterpart of @gnldev/server's P0.4 cancel). */
  /** Workflow steps whose effect nobody can tell, of every run or of one. */
  stepsInDoubt: (runId?: string) => get<{ items?: StepInDoubt[] }>(`/steps-in-doubt${runId !== undefined ? `?runId=${encodeURIComponent(runId)}` : ''}`).then((r) => ({ items: r?.items ?? [] })),
  /** A person's answer: it happened, with what the step returned, or it did not (`confirmed`: the warning was read). */
  answerStepInDoubt: (body: { runId: string; stepKey: string } & ({ happened: true; output: unknown } | { happened: false; confirmed: true })) =>
    post<{ ok: boolean; runStatus: RunStatus }>('/steps-in-doubt/answer', body),
  cancelWorkflowRun: (runId: string) =>
    post<{ ok: boolean; cancelled: boolean; note?: string }>(`/workflows/runs/${encodeURIComponent(runId)}/cancel`, {}),
  /** D3-A: durable-flag-only agent run cancel (stops at the run's next fresh model step, cross-worker). */
  cancelRun: (id: string) => post<{ ok: boolean; durable: boolean; ended?: 'completed' | 'failed' }>(`/runs/${encodeURIComponent(id)}/cancel`, {}),
  workflowDef: (name: string) => get<WorkflowDef>(`/workflows/${encodeURIComponent(name)}/def`),
  forkWorkflowRun: (name: string, runId: string, upto: number) =>
    post<{ ok: boolean; newRunId: string; copied: number; keptSteps: string[] }>(
      `/workflows/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}/fork`, { upto },
    ),
  createWorkflow: (def: WorkflowDef) => post<{ ok: boolean; workflow: WorkflowMeta }>('/workflows', def),
  updateWorkflow: (name: string, def: Partial<WorkflowDef>) =>
    http<{ ok: boolean }>(`/workflows/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(def) }),
  deleteWorkflow: (name: string) => del<{ ok: boolean }>(`/workflows/${encodeURIComponent(name)}`),
  executeTool: (name: string, body: { input?: unknown; durable?: boolean; approve?: { runId: string; toolCallId: string; approved: boolean } }) =>
    post<ToolExecResult>(`/tools/${encodeURIComponent(name)}/execute`, body),
  score: (id: string, scorers: string[], expected?: string) => post<any>(`/runs/${encodeURIComponent(id)}/score`, { scorers, expected }),
  approvals: () => get<{ items: ApprovalItem[]; /** FAZ-8: age decisions use the SERVER clock (K2 — both ends of a staleness decision from one source). */ serverNow?: number }>('/approvals'),
  semanticGuard: () => get<SemanticGuardSummary>('/semantic-guard'),
  audit: (params?: AuditFilters) => {
    const qs = new URLSearchParams();
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.action) qs.set('action', params.action);
    if (params?.q) qs.set('q', params.q);
    const s = qs.toString();
    return get<{ items: AuditItem[] }>(`/audit${s ? `?${s}` : ''}`);
  },
  organizations: () => get<{ organizations?: OrganizationRow[]; defaultBudget?: BudgetLimit | null }>('/organizations'),
  // Budget management: the budget settings in the store (id 'default' = fallback for all organizations).
  setOrgBudget: (id: string, budget: { usdLimit?: number | null; tokenLimit?: number | null }) =>
    http<{ ok: boolean; id: string; budget: BudgetLimit | null }>(`/organizations/${encodeURIComponent(id)}/budget`, { method: 'PUT', body: JSON.stringify(budget) }),
  // Create/delete an organization (operator identity only, no org context).
  createOrganization: (id: string, label?: string) =>
    http<{ ok: boolean; organization: { id: string; label?: string } }>('/organizations', { method: 'POST', body: JSON.stringify({ id, label }) }),
  deleteOrganization: (id: string) => del<{ ok: boolean; id: string; deleted: number }>(`/organizations/${encodeURIComponent(id)}`),
  // Users (paid): list/create/delete. create → token is returned ONCE.
  // platformAdmin/scope/strictMultiOrg are optional — older servers may not send them yet (the UI
  // treats a missing platformAdmin as false, see Agents.tsx's canSeeRegistry).
  me: () => get<{ id: string | null; roles: string[]; orgId: string | null; operator: boolean; platformAdmin?: boolean; scope?: string; strictMultiOrg?: boolean }>('/me'),
  users: () => get<{ users: StudioUser[] }>('/users'),
  /** Read-only permission catalog + role→preset map (RBAC, paid). `enabled:false` on free tier/no license. */
  permissionsCatalog: () => get<PermissionCatalog>('/permissions/catalog'),
  createUser: (input: { email?: string; name?: string; roles?: string[]; permissions?: string[]; orgId?: string; ttlMs?: number; expiresAt?: number }) =>
    http<{ ok: boolean; user: StudioUser; token: string }>('/users', { method: 'POST', body: JSON.stringify(input) }),
  deleteUser: (id: string) => del<{ ok: boolean; id: string }>(`/users/${encodeURIComponent(id)}`),
  /** Revoke a user's token WITHOUT deleting the user (501 if the host doesn't support revoke). */
  revokeUser: (id: string) => http<{ ok: boolean; id: string }>(`/users/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
  /** Update a user's roles and/or explicit permissions (token unchanged). An empty `permissions` array
   * CLEARS the explicit override → authorization falls back to the role's default grants. */
  updateUser: (id: string, body: { roles?: string[]; permissions?: string[] }) =>
    patch<{ ok: boolean; user: StudioUser }>(`/users/${encodeURIComponent(id)}`, body),
  managedAgents: () => get<{ agents: ManagedAgentRecord[] }>('/managed-agents'),
  // Agent approval registry (governance, platform-admin only server-side — see caps.agentRegistry).
  agentRegistry: () => get<AgentRegistryRecord[]>('/agents/registry'),
  approveAgent: (name: string, note?: string) =>
    post<{ ok: boolean; record: AgentRegistryRecord }>(`/agents/registry/${encodeURIComponent(name)}/approve`, note ? { note } : {}),
  blockAgent: (name: string, note?: string) =>
    post<{ ok: boolean; record: AgentRegistryRecord }>(`/agents/registry/${encodeURIComponent(name)}/block`, note ? { note } : {}),
  policy: () => get<{ policy: PolicyDoc | null }>('/policy'),
  /** The price table a spend ceiling reads: `effective` is what the runtime uses, `overrides` is the
   *  part stored in the journal. They differ because the document LAYERS over the table compiled into
   *  @gnldev/durable — showing only the overrides would hide the prices most runs are billed at. */
  pricing: () => get<PricingResponse>('/pricing'),
  /** `ifVersion`: the version the caller loaded — optimistic lock, same contract as savePolicy. */
  savePricing: (models: Record<string, ModelPrice>, ifVersion?: number, replace?: boolean) =>
    http<{ ok: boolean; version: number }>('/pricing', { method: 'PUT', body: JSON.stringify({ models, ifVersion, replace }) }),
  /** `ifVersion`: the version the caller loaded — optimistic lock (API-08). Omit for the old
   *  last-write-wins behavior. Mismatch → 409 ApiError (see `ApiError.status`). */
  savePolicy: (rules: PolicyRule[], ifVersion?: number) =>
    http<{ ok: boolean; version: number }>('/policy', { method: 'PUT', body: JSON.stringify({ rules, ifVersion }) }),
  createAgentVersion: (body: { name: string; model: string; system?: string; maxSteps?: number; note?: string }) =>
    post<{ ok: boolean; name: string; version: number; active: number | null }>('/managed-agents', body),
  promoteAgentVersion: (name: string, version: number) =>
    post<{ ok: boolean; name: string; active: number; previous: number | null }>(`/managed-agents/${encodeURIComponent(name)}/promote`, { version }),
  /** PERMANENTLY deletes a managed agent record (with ALL its versions) — only the managed override goes
   *  away; a code-defined agent (if any) keeps coming from the registry (501 if the host doesn't support deletePrefix). */
  deleteManagedAgent: (name: string) => del<{ ok: boolean; name: string }>(`/managed-agents/${encodeURIComponent(name)}`),
  /** Deletes a single VERSION. The active (prod) version cannot be deleted (409); once the last version is gone the agent disappears entirely. */
  deleteAgentVersion: (name: string, version: number) =>
    del<{ ok: boolean; name: string; version: number; active: number | null; remaining: number }>(`/managed-agents/${encodeURIComponent(name)}/versions/${version}`),
  // OTEL export: exports the run trace to the APM the host configured (Langfuse/Honeycomb/Datadog/Collector)
  // (only call when caps.otelExport is on — the server returns 501 if the host didn't pass otelExport).
  otelExport: (id: string) => post<{ ok: boolean; target?: string; error?: string }>(`/runs/${encodeURIComponent(id)}/otel-export`, {}),
};

export interface AgentRunBody { runId: string; prompt?: string; messages?: unknown[]; threadId?: string; resourceId?: string; approvals?: Record<string, boolean>; model?: string; temperature?: number; topP?: number; system?: string; }

// ── POST-SSE: agent streaming (EventSource can't POST → fetch + manual SSE parsing) ──
// The FULL wire protocol, kept in sync with packages/studio/src/sse.ts (and its twin,
// packages/server/src/sse.ts). This used to declare only 6 of the 18 events the server actually
// sends, which made the other 12 untypeable and therefore unhandled — including `tool-error`, whose
// absence left a failed tool pulsing "running" forever in the Playground. An event the UI chooses
// to ignore is a decision; an event it cannot even name is an accident waiting to happen.
export type StreamEvent =
  | { type: 'text-delta'; data: { text: string } }
  | { type: 'tool-call'; data: { toolCallId: string; toolName: string; input: unknown } }
  | { type: 'tool-result'; data: { toolCallId: string; toolName: string; output: unknown } }
  | { type: 'tool-error'; data: { toolCallId: string; toolName: string; error: string } }
  // Model reasoning (only emitted by models that expose it) — start/end bracket a thinking phase.
  | { type: 'reasoning-start'; data: { id?: string } }
  | { type: 'reasoning-delta'; data: { id?: string; text: string } }
  | { type: 'reasoning-end'; data: { id?: string } }
  // The model is streaming the ARGUMENTS of a call it is about to make.
  | { type: 'tool-input-start'; data: { toolCallId: string; toolName: string } }
  | { type: 'tool-input-delta'; data: { toolCallId: string; delta: string } }
  | { type: 'tool-input-end'; data: { toolCallId: string } }
  // Agent-loop boundaries: one step = one model call plus the tools it triggers.
  | { type: 'step-start'; data: Record<string, never> }
  | { type: 'step-finish'; data: { finishReason?: string; usage?: unknown } }
  | { type: 'source'; data: { sourceType?: string; id?: string; url?: string; title?: string } }
  | { type: 'file'; data: { mediaType?: string; base64?: string } }
  /** Unknown stream part — carries its type only, so a protocol addition is visible, never silent. */
  | { type: 'raw'; data: { type: string } }
  | { type: 'interrupt'; data: { interrupts: Interrupt[] } }
  | { type: 'error'; data: { error: string } }
  | { type: 'done'; data: { runId: string; finishReason?: string; usage?: unknown } };

export async function streamAgent(name: string, body: AgentRunBody, on: (ev: StreamEvent) => void, signal?: AbortSignal): Promise<void> {
  // Bug-investigation fix #3: a fetch() network exception used to leak as a raw promise rejection
  // (a different error path than the HTTP-not-ok case). It's now caught and reported through the
  // same on({type:'error'}) contract — the caller sees a single error path. Cancellation (AbortController) stays silent (same as before).
  let res: Response;
  try {
    res = await fetch(`${config.apiBase}/agents/${encodeURIComponent(name)}/stream`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeader() }, body: JSON.stringify(body), signal,
    });
  } catch (e) {
    if (signal?.aborted) return; // user cancelled → silent
    on({ type: 'error', data: { error: errMessage(e) } });
    return;
  }
  if (!res.ok) {
    // API-07: read the server's {error} body (same helper http() uses) instead of showing just
    // the HTTP status text — e.g. surfaces "writes are not supported in an org context…" on 403.
    on({ type: 'error', data: { error: await errorMessageFromResponse(res) } });
    return;
  }
  if (!res.body) { on({ type: 'error', data: { error: `${res.status} ${res.statusText}` } }); return; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const chunks = buf.split('\n\n');
    buf = chunks.pop() ?? '';
    for (const chunk of chunks) {
      let event = 'message';
      let data = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      try { on({ type: event as StreamEvent['type'], data: JSON.parse(data) }); } catch { /* ignore */ }
    }
  }
}

// ── Workflow live run (POST-SSE) ──────────────────────────────────────────────
export async function runWorkflowStream(
  name: string,
  input: unknown,
  runId: string,
  on: (ev: WfStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  // Bug-investigation fix #3: same as streamAgent — catch the fetch() network exception and report
  // it through the uniform on({type:'error'}) contract; cancellation stays silent.
  let res: Response;
  try {
    res = await fetch(`${config.apiBase}/workflows/${encodeURIComponent(name)}/run-stream`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeader() }, body: JSON.stringify({ input, runId }), signal,
    });
  } catch (e) {
    if (signal?.aborted) return;
    on({ type: 'error', data: { error: errMessage(e) } });
    return;
  }
  if (!res.ok) {
    // API-07: same fix as streamAgent — read the server's {error} body instead of showing just
    // the HTTP status text.
    on({ type: 'error', data: { error: await errorMessageFromResponse(res) } });
    return;
  }
  if (!res.body) { on({ type: 'error', data: { error: `${res.status} ${res.statusText}` } }); return; }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const chunks = buf.split('\n\n');
    buf = chunks.pop() ?? '';
    for (const chunk of chunks) {
      let event = 'message';
      let data = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) continue;
      try { on({ type: event as WfStreamEvent['type'], data: JSON.parse(data) }); } catch { /* ignore */ }
    }
  }
}

// ── react-query hooks ─────────────────────────────────────────────────────
export const useCapabilities = () => useQuery({ queryKey: ['capabilities'], queryFn: api.capabilities });

/**
 * A polling query that cannot be constructed without naming the capability it depends on.
 *
 * The rule was previously a convention, and a convention with eight call sites is a convention with
 * holes: `useJobs` (3s), `useCacheStats` (5s), `useSchedulerTriggers` (5s) and `useApprovals` (5s) all
 * polled unconditionally. The nav hides a row whose capability is off, but every route stays
 * registered, so typing the URL mounted the view and started the poll against an endpoint that
 * refuses. Only `useAgentRegistry` took an `enabled` argument — added by hand, after being burned.
 *
 * Putting the capability in the signature makes "capability off ⇒ no background traffic" a property of
 * the type rather than of whoever writes the next hook.
 */
function usePolled<T>(cap: keyof Capabilities, key: unknown[], fn: () => Promise<T>, ms: number) {
  const caps = useCapabilities();
  return useQuery({ queryKey: key, queryFn: fn, refetchInterval: ms, enabled: caps.data?.[cap] === true });
}
/**
 * The router's provider prefixes. Rarely changes within a session (a host registers at boot), so it is
 * fetched once and kept — a datalist that re-requests on every keystroke would be worse than the
 * hardcoded list it replaces.
 */
export const useModelProviders = () => useQuery({
  queryKey: ['model-providers'], queryFn: api.modelProviders, staleTime: Infinity,
});
export const useRuns = () => useQuery({ queryKey: ['runs'], queryFn: api.runs });
/**
 * Paginated run list (newest first). ['runs',…] key → useLiveRuns invalidation still matches (prefix
 * match on ['runs']), regardless of the filter values appended below.
 * API-09: `filters` (status/agent/q) is part of the query key — changing a filter is a genuinely
 * different result set, so react-query must re-fetch (not just re-render) when it changes. Two calls
 * with the SAME (or no) filters share the same key → react-query dedupes them to one request/cache
 * entry (used by Inspector.tsx to reuse the unfiltered list for fork lineage without doubling fetches).
 */
export const RUNS_PAGE_SIZE = 50;
export const useRunsPaged = (filters?: RunsFilter) =>
  useInfiniteQuery({
    queryKey: ['runs', 'paged', filters?.status ?? '', filters?.agent ?? '', filters?.q ?? ''],
    queryFn: ({ pageParam }) => api.runsPage(RUNS_PAGE_SIZE, pageParam, filters),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
  });
export const useRun = (id: string | null) => useQuery({ queryKey: ['run', id], queryFn: () => api.run(id!), enabled: !!id });
export const useRunState = (id: string | null, step?: number) =>
  useQuery({ queryKey: ['state', id, step], queryFn: () => api.state(id!, step), enabled: !!id });
export const useDiff = (id: string | null, step: number) =>
  useQuery({ queryKey: ['diff', id, step], queryFn: () => api.diff(id!, step), enabled: !!id && step > 0 });
export const useRunIncidents = (id: string | null) =>
  useQuery({ queryKey: ['incidents', id], queryFn: () => api.runIncidents(id!), enabled: !!id });
export const useRunNetwork = (id: string | null) => useQuery({ queryKey: ['run-network', id], queryFn: () => api.runNetwork(id!), enabled: !!id });
export const useRunScores = (id: string | null) => useQuery({ queryKey: ['run-scores', id], queryFn: () => api.runScores(id!), enabled: !!id });
/** Lazy per-turn provenance (ThreadDetail expands it on demand) — the record is frozen, cache it long. */
export const useMemoryContext = (id: string | null) =>
  useQuery({ queryKey: ['memctx', id], queryFn: () => api.memoryContext(id!), enabled: !!id, staleTime: 5 * 60_000 });
/** Thread messages for the ledger's ghost-turn detection (unanswered questions have no run). */
export const useThreadMessages = (id: string | null) =>
  useQuery({ queryKey: ['thread-messages', id], queryFn: () => api.messages(id!), enabled: !!id });
export const useProcessorReports = (id: string | null) => useQuery({ queryKey: ['processor-reports', id], queryFn: () => api.processorReports(id!), enabled: !!id });
export const useWorkflowRunState = (id: string | null) =>
  useQuery({ queryKey: ['wf-run-state', id], queryFn: () => api.workflowRun(id!), enabled: !!id });
export const useTrace = (id: string | null) => useQuery({ queryKey: ['trace', id], queryFn: () => api.trace(id!), enabled: !!id });
export const useMetrics = () => useQuery({ queryKey: ['metrics'], queryFn: api.metrics, refetchInterval: 5000 });
// API-10: the Inspector's run list only ever shows RUNS_PAGE_SIZE (50) rows at a time — 200 comfortably
// covers a few loaded pages without re-downloading a metrics row for every run the journal has ever
// seen. The limit is part of the query key: a caller that genuinely needs a different (e.g. larger)
// window must pass an explicit `limit`, which gets its OWN cache entry — reusing this key with a
// different limit would otherwise mix results from two different requests under one cache slot.
// Pass `null` to opt OUT of the cap and fetch the whole set — Observability's percentiles and CSV
// export are only correct over ALL runs, so a silent 200-run window would quietly narrow the analytics.
export const useMetricsRuns = (limit: number | null = 200) =>
  useQuery({ queryKey: ['metrics-runs', limit], queryFn: () => api.metricsRuns(limit ?? undefined), refetchInterval: 10000 });
export const useAgents = () => useQuery({ queryKey: ['agents'], queryFn: api.agents });
// Governance: same 10s cadence as useOrganizations — this is a review surface, not a live feed.
// `enabled` MUST be false for a caller who isn't expected to pass the server's platform-admin gate
// (org-bound identity / strict-multi-org non-platform-admin) — GET /agents/registry is platform-admin
// gated (same as approve/block, see server.ts), and this hook is BACKGROUND-POLLED: an always-on query
// hitting a steady 403 would trip App.tsx's global "any 401/403 → force logout" handler and boot a
// legitimate-but-unprivileged user back to the login screen on every poll tick. See Agents.tsx's
// `canSeeRegistry` for the exact (org-unbound OR platform-admin) condition this must be gated on.
export const useAgentRegistry = (enabled: boolean) =>
  useQuery({ queryKey: ['agent-registry'], queryFn: api.agentRegistry, refetchInterval: 10000, enabled });
export const useWorkflows = () => useQuery({ queryKey: ['workflows'], queryFn: api.workflows });
export const useThreads = (resourceId?: string) => useQuery({ queryKey: ['threads', resourceId], queryFn: () => api.threads(resourceId) });
export const useMessages = (id: string | null) => useQuery({ queryKey: ['messages', id], queryFn: () => api.messages(id!), enabled: !!id });
export const useWorkingMemory = (id: string | null) => useQuery({ queryKey: ['wm', id], queryFn: () => api.workingMemory(id!), enabled: !!id });
export const useA2A = () => useQuery({ queryKey: ['a2a'], queryFn: api.a2aNetwork });
export const useTools = () => useQuery({ queryKey: ['tools'], queryFn: api.tools });
export const useMcp = () => useQuery({ queryKey: ['mcp'], queryFn: api.mcpServers });
export const useScorers = () => useQuery({ queryKey: ['scorers'], queryFn: api.scorers });
export const useDatasets = () => useQuery({ queryKey: ['datasets'], queryFn: api.datasets });

export const useJobs = () => usePolled('queue', ['jobs'], api.jobs, 3000);
/**
 * Dead-letter surfaces are NOT `usePolled`, and that is the point rather than an omission.
 *
 * `listDeadEvents` reads the WHOLE topic log and does a `get` per event — the exact O(n) scan
 * @gnldev/events' cursor exists to keep out of the delivery path. Putting it on a 3s interval like
 * `useJobs` would have Studio re-scanning every event a topic has ever carried, twenty times a
 * minute, for as long as the tab is open. So the topic inventory is fetched once (cheap, and a host
 * registers its consumers at boot) and the list itself only when the operator asks for it: `enabled`
 * is off until a topic AND a consumer are chosen, and `staleTime: Infinity` means re-mounting the
 * view does not silently re-run the scan. The view's Refresh button is what re-runs it.
 */
export const useDeadEventTopics = () => {
  const caps = useCapabilities();
  return useQuery({
    queryKey: ['dead-event-topics'], queryFn: api.deadEventTopics,
    enabled: caps.data?.deadEvents === true, staleTime: Infinity,
  });
};
export const useDeadEvents = (topic: string | null, consumer: string | null) => {
  const caps = useCapabilities();
  return useQuery({
    queryKey: ['dead-events', topic, consumer],
    queryFn: () => api.deadEvents(topic!, consumer!),
    enabled: caps.data?.deadEvents === true && !!topic && !!consumer,
    staleTime: Infinity,
  });
};
export const useCacheStats = () => usePolled('cache', ['cache-stats'], api.cacheStats, 5000);
export const useLabCatalog = (enabled: boolean) => useQuery({ queryKey: ['lab-catalog'], queryFn: api.labCatalog, enabled });
export const useLabPlan = (runId: string | undefined, model: string | undefined, trials: number) =>
  useQuery({ queryKey: ['lab-plan', runId, model, trials], queryFn: () => api.labPlan(runId!, model!, trials), enabled: !!runId && !!model });
export const useLabExperiments = (kind: LabExperiment['kind'], target: string | undefined) =>
  useQuery({ queryKey: ['lab-experiments', kind, target], queryFn: () => api.labExperiments(kind, target!), enabled: !!target });
export const useLabCapsuleBase = (runId: string | undefined) =>
  useQuery({ queryKey: ['lab-capsule-base', runId], queryFn: () => api.labCapsuleBase(runId!), enabled: !!runId });
export const useLabThreadPlan = (q: { threadId: string | undefined; model: string | undefined; trials?: number; offset?: number; workingMemory?: boolean; overrides?: string[]; corrections?: string[]; suggest?: boolean; guess?: boolean }) =>
  useQuery({ queryKey: ['lab-thread-plan', q.threadId, q.model, q.trials, q.offset, q.workingMemory, q.overrides?.join(','), q.corrections?.join(','), q.suggest, q.guess], queryFn: () => api.labThreadPlan({ ...q, threadId: q.threadId!, model: q.model! }), enabled: !!q.threadId && !!q.model,
    // n and the hypotheses change the plan's numbers, not its turns: the page keeps showing them while it is asked again.
    placeholderData: keepPreviousData });
export const useLabSavedScenarios = (agent: string | undefined) =>
  useQuery({ queryKey: ['lab-saved-scenarios', agent], queryFn: () => api.labSavedScenarios(agent!), enabled: !!agent });
export const useLabScenarios = (agent: string | undefined) =>
  useQuery({ queryKey: ['lab-scenarios', agent], queryFn: () => api.labScenarios(agent!), enabled: !!agent });
export const useLabFormPlan = (agent: string | undefined, trials: number, scenarios: string[], tools: LabFormTools = {}) =>
  useQuery({ queryKey: ['lab-form-plan', agent, trials, scenarios, tools], queryFn: () => api.labFormPlan(agent!, trials, scenarios, tools), enabled: !!agent && scenarios.length > 0, placeholderData: keepPreviousData });
export const useLabPrunePlan = (q: { runId: string | undefined; model: string; prompts: number; trials: number; control: boolean }) =>
  useQuery({ queryKey: ['lab-prune-plan', q.runId, q.model, q.prompts, q.trials, q.control], queryFn: () => api.labPrunePlan({ ...q, runId: q.runId! }), enabled: !!q.runId && !!q.model, placeholderData: keepPreviousData });
export const useLabWordsPlan = (q: { runId: string | undefined; model: string; samples: number; words?: string[] }) =>
  useQuery({ queryKey: ['lab-words-plan', q.runId, q.model, q.samples, q.words], queryFn: () => api.labWordsPlan({ ...q, runId: q.runId! }), enabled: !!q.runId && !!q.model, placeholderData: keepPreviousData });
export const useOptimizerCatalog = (enabled: boolean) => useQuery({ queryKey: ['optimizer-catalog'], queryFn: api.optimizerCatalog, enabled });
export const useOptimizerHistory = (agent: string | undefined) =>
  useQuery({ queryKey: ['optimizer-history', agent], queryFn: () => api.optimizerHistory(agent!), enabled: !!agent });
export const useOptimizerDiagnosis = (agent: string | undefined) =>
  useQuery({ queryKey: ['optimizer-diagnosis', agent], queryFn: () => api.optimizerDiagnosis(agent!), enabled: !!agent });
export const useSchedulerTriggers = () => usePolled('scheduler', ['scheduler-triggers'], api.schedulerTriggers, 5000);
// Governance: approvals inbox refreshes every 5s, organization counters every 10s; audit is keyed by filters.
export const useApprovals = () => usePolled('approvals', ['approvals'], api.approvals, 5000);
/** Beside the approvals and in the workflows' inbox, wherever a cancel of a workflow run may be given; an older server has no such route and the pages show none. */
export const useStepsInDoubt = () => {
  const caps = useCapabilities();
  return useQuery({ queryKey: ['steps-in-doubt'], queryFn: () => api.stepsInDoubt(), refetchInterval: 5000, enabled: caps.data?.approvals === true || caps.data?.workflowRunCancel === true, retry: false });
};
/** FAZ-8: semantic-guard telemetry — not capability-gated; on an OLDER server the request 404s and the card stays HIDDEN (data undefined), it does not show zeros. */
export const useSemanticGuard = () => useQuery({ queryKey: ['semantic-guard'], queryFn: api.semanticGuard, refetchInterval: 10000, retry: false });
export const useAudit = (filters?: AuditFilters) =>
  useQuery({ queryKey: ['audit', filters], queryFn: () => api.audit(filters) });
// API-02: this is a review surface, not a live feed — 30s (was 10s) avoids re-triggering a per-org
// usage scan every 10s just because the Organizations/Users panel is left open (see server.ts's
// listOrganizations for the O(1) materialized-counter fast path this interval now backs off).
export const useOrganizations = () => useQuery({ queryKey: ['organizations'], queryFn: api.organizations, refetchInterval: 30000 });
export const useUsers = () => useQuery({ queryKey: ['users'], queryFn: api.users });
export const usePermissionsCatalog = () => useQuery({ queryKey: ['permissions-catalog'], queryFn: api.permissionsCatalog });
export const useMe = () => useQuery({ queryKey: ['me'], queryFn: api.me });
export const useManagedAgents = () => useQuery({ queryKey: ['managed-agents'], queryFn: api.managedAgents });
export const usePolicy = () => useQuery({ queryKey: ['policy'], queryFn: api.policy });
export const usePricing = () => useQuery({ queryKey: ['pricing'], queryFn: api.pricing });
export const useWorkflowRuns = (name: string | null, limit?: number) =>
  useQuery({ queryKey: ['wf-runs', name, limit], queryFn: () => api.workflowRuns(name!, limit), enabled: !!name });
// API-03: the suspended-runs inbox is a review surface, not a live feed — 15s (was 5s) avoids
// re-scanning the wfrun: registry every 5s just because the Workflows tab is left open. `limit`
// defaults to 50 (an inbox, not a browsable list — see server.ts's route JSDoc for why no "load more"
// was added) and is part of the query key so a caller that asks for a different window gets its own
// cache entry instead of silently mixing pages.
export const useWorkflowRunsRegistry = (status?: WorkflowRunStatusName, limit = 50) =>
  useQuery({ queryKey: ['wf-runs-registry', status, limit], queryFn: () => api.workflowRunsRegistry(status, limit), refetchInterval: 15000 });

/**
 * Bug-investigation fix #2 — pure decision logic (tested): should we fall back to the persistent
 * bearer token when the ticket endpoint fails? ONLY when the ticket endpoint behaves as if it
 * TRULY doesn't exist — 404 (old server, endpoint not added yet) → the token fallback is acceptable
 * for backward compatibility. EVERYTHING ELSE (5xx, 429/rate-limit, 401/403, network exception) is
 * considered TRANSIENT — we do NOT put the persistent token in the URL via `?token=` (it could leak
 * into logs); an empty string is returned, and useLiveRuns already falls back to polling on an SSE
 * error/disconnect.
 */
export function sseTicketNeedsTokenFallback(status: number | 'network-error'): boolean {
  return status === 404;
}

/**
 * Auth query-suffix for the SSE URL (F6.6 — token hardening, aligned with server audit finding #2).
 * EventSource can't send headers; putting the persistent bearer token in the URL via `?token=` is a
 * log-leak risk. Instead we obtain a SINGLE-USE ticket with a 60s TTL from the authenticated
 * `POST /auth/sse-ticket` and use `?ticket=` (the server consumes it immediately). If the ticket
 * endpoint returns 404 (old server, no endpoint) we fall BACK to the old `?token=` behavior for
 * compatibility; on TRANSIENT errors like 5xx/429/401/403/network exception the token is NOT put in
 * the URL (see sseTicketNeedsTokenFallback). Returns empty if auth is off (no token).
 */
export async function sseAuthQuery(): Promise<string> {
  const token = getToken();
  if (!token) return ''; // auth off → old open behavior
  let status: number | 'network-error' = 'network-error';
  try {
    const res = await fetch(config.apiBase + '/auth/sse-ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeader() },
    });
    status = res.status;
    if (res.ok) {
      const { ticket } = (await res.json()) as { ticket?: string };
      if (ticket) return `?ticket=${encodeURIComponent(ticket)}`;
    }
  } catch { /* network exception → status stays 'network-error' */ }
  return sseTicketNeedsTokenFallback(status) ? `?token=${encodeURIComponent(token)}` : '';
}

/** The shape useRunsPaged's useInfiniteQuery caches under every `['runs','paged',…]` key. */
type RunsPagedData = InfiniteData<RunsPage, string | undefined>;

/**
 * API-04: applies one /events change notification to the cached `['runs','paged',…]` pages WITHOUT
 * refetching every loaded page (the old behavior — a bare `invalidateQueries({queryKey:['runs']})`
 * matched every filter variant AND every page an infinite query had already loaded).
 * For each changed runId: a small existing-endpoint probe (`GET /runs?limit=1&q=<runId>` — the SAME
 * substring filter the search box already uses, API-09) fetches its current row. If that row is found
 * in an ALREADY-CACHED page (any loaded filter variant), it's patched in place via `setQueriesData`. If
 * the probe comes back empty, the run is gone (purge/retention sweep) and the row is dropped from every
 * cached page it was in. If the runId isn't in any cached page yet (a brand-new run), only the FIRST
 * page of each loaded list is reset + refetched — never the pages after it, so a user who has scrolled
 * down doesn't lose that work over one new run appearing at the top.
 */
async function applyRunChanges(qc: QueryClient, runIds: string[]): Promise<void> {
  for (const runId of runIds) {
    let fresh: RunSummary | undefined;
    try {
      const page = await api.runsPage(1, undefined, { q: runId });
      fresh = page.items.find((r) => r.runId === runId);
    } catch { /* best-effort: a network hiccup here just means this runId's patch is skipped this tick */ }

    let foundInCache = false;
    qc.setQueriesData<RunsPagedData>({ queryKey: ['runs', 'paged'] }, (old) => {
      if (!old) return old;
      let touched = false;
      const pages = old.pages.map((p) => {
        if (!p.items.some((r) => r.runId === runId)) return p;
        touched = true;
        const items = fresh
          ? p.items.map((r) => (r.runId === runId ? fresh! : r))
          : p.items.filter((r) => r.runId !== runId); // the probe found nothing → the run was removed
        return { ...p, items };
      });
      if (!touched) return old;
      foundInCache = true;
      return { ...old, pages };
    });

    if (!foundInCache && fresh) {
      qc.setQueriesData<RunsPagedData>({ queryKey: ['runs', 'paged'] }, (old) =>
        old && old.pages.length > 0 ? { pages: [old.pages[0]!], pageParams: [old.pageParams[0]] } : old,
      );
      await qc.invalidateQueries({ queryKey: ['runs', 'paged'] });
    }
  }
}

/**
 * Live-tail: /events SSE (GET) → patch the runs cache on a 'change' event (live instead of polling).
 * API-04: the event body is now informative — `{"runIds":[...],"at":…}` — so only the changed rows are
 * patched (applyRunChanges above) instead of invalidating every loaded page. A body that fails to
 * JSON.parse, or has no `runIds` array (an older/incompatible server still sending the bare `'runs'`
 * string), falls back to the pre-API-04 blanket invalidation — this is the ONLY compat handling needed;
 * the server doesn't fork into two implementations for old vs new clients.
 * If SSE can't be established/drops (e.g. under basic-auth setups EventSource can't send a token → 401),
 * we fall back to polling rather than SILENTLY HANGING: on error the connection is closed and periodic
 * invalidation starts. While auth is on, a short-lived ticket is put in the URL instead of the
 * persistent token (see sseAuthQuery).
 */
export function useLiveRuns() {
  const qc = useQueryClient();
  useEffect(() => {
    let es: EventSource | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let cancelled = false; // unmount → prevent a late-arriving ticket from setting up an ES
    const invalidate = () => qc.invalidateQueries({ queryKey: ['runs'] });
    const startPolling = () => {
      if (poll) return;
      poll = setInterval(invalidate, 5000); // 5s polling when there's no SSE — the list still updates
    };
    const onChange = (e?: { data?: unknown }) => {
      let parsed: { runIds?: unknown } | undefined;
      try { parsed = typeof e?.data === 'string' ? JSON.parse(e.data) : undefined; } catch { parsed = undefined; }
      const runIds = Array.isArray(parsed?.runIds) ? (parsed!.runIds as string[]) : undefined;
      if (!runIds) { invalidate(); return; } // parse failure / legacy 'runs' payload → old full-invalidate behavior
      void applyRunChanges(qc, runIds);
    };
    // If EventSource doesn't exist at all, poll directly; otherwise fetch a short-lived ticket first, then connect.
    if (typeof EventSource === 'undefined') {
      startPolling();
    } else {
      sseAuthQuery().then((suffix) => {
        if (cancelled) return;
        try {
          es = new EventSource(config.apiBase + '/events' + suffix);
          es.addEventListener('change', onChange as EventListener);
          // 401/network error/disconnect → drop SSE, fall back to polling (no silent hang).
          es.addEventListener('error', () => { es?.close(); es = null; startPolling(); });
        } catch {
          startPolling();
        }
      });
    }
    return () => { cancelled = true; es?.close(); if (poll) clearInterval(poll); };
  }, [qc]);
}

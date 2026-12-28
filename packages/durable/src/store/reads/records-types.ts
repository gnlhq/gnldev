// The read side's second part (plan A14, "A14b"): the published reads of a run's own records (design §9g.1 (1b), (2),
// (6), (7), (10), (11)) and the job readers (§9g.2 (1), (2)). Each takes its organization from the bound port and
// applies the port's persons as the first part does (types.ts): a person reads a run's records only when the run is
// the person's (`owner_kind = 'user' AND subject_id = :s`), and a job only when its `owner_key` is the person.
//
// Where a domain already reads the row (admission's `runOwnerOf` and `readFrozenRequest`, steps' `readRun`, cancel's
// `readCancelFlag`, workflow's `readStatus`), the read here calls it through the store and adds only the published
// shape; the rest are one statement each, in records-sql.ts and records-mongo.ts.
import type { RunOutcomeRecord } from '../../contract/store-shapes.js';
import type { MemoryLayoutReading } from '../../memory-layout.js';
import type { RunTarget } from '../../contract/store-shapes.js';
import type { XidRecord } from '../../contract/store-shapes.js';
import type { Scoped } from '../owners/types.js';
import type { RunEntry } from '../steps/types.js';
import type { WorkflowRunStatus } from '../workflow/types.js';

type RunRef = Scoped & { readonly runId: string };

/** `reconstructState`'s seed, Studio's `GET /runs/:id/state` and `/diff`, chat-adapter's `readUIMessages` (§9g.1 (2)). */
export interface RunSeed {
  /** `run_details.input` (the processed `prompt`, `messages`, `system`); ABSENT when the input is not frozen. */
  readonly input?: { readonly prompt?: unknown; readonly messages?: unknown; readonly system?: unknown };
  /** "read a run" (§8), as `readRun` returns it. */
  readonly entries: RunEntry[];
}

/** Studio `GET /workflows/run/:runId` (§9g.1 (10)). */
export interface WorkflowRunView {
  readonly runId: string;
  /** The run's `steps` rows of kind `workflow` with a payload, by `step_key` in byte order; `output` decoded as today. */
  readonly steps: Array<{ readonly stepId: string; readonly output: unknown }>;
  readonly suspended: boolean;
  /** THE LAST SUSPEND: the `run_waits` row with `suspend_seq = runs.suspend_seq` and `state <> 'ahead'`; else null. */
  readonly suspend: { readonly stepId?: string; readonly waitId: string; readonly reason?: unknown } | null;
}

/** One run of Studio `GET /workflows/:name/runs` (§9g.1 (10)). */
export interface WorkflowRunOfName {
  readonly runId: string;
  /** The id's tail after `wf-<name>-` when it is all digits; absent otherwise (today's). */
  readonly startedAt?: number;
  /** The run's `steps` rows of kind `workflow` with a payload. */
  readonly steps: number;
  /** THE STICKY RULE: `completed` with no last suspend, or when the suspended step has its output; else `suspended`. */
  readonly status: 'completed' | 'suspended';
  readonly suspended: boolean;
}
export interface WorkflowRunsOfNameInput extends Scoped {
  readonly name: string;
  /** The other workflows' names (today's `gnl.listWorkflows()`): a run of a LONGER sibling's prefix is left out. */
  readonly siblings?: readonly string[];
  /** 1 to 500; default 100 (today's route). */
  readonly limit?: number;
}

/** `getWorkflowRunStatus` (§9g.1 (11); §8 "a workflow's status"): a forked row has today's own shape. */
export type WorkflowStatusRead =
  | WorkflowRunStatus
  | { readonly runId: string; readonly status: 'forked'; readonly forkedFrom: { readonly runId: string; readonly fromStepId?: string }; readonly at: number };

/** One job (today `JobStatus`, `queue/src/index.ts:371`; §9g.2 (1)). */
export interface JobStatusRead {
  /** THE ID REBUILD RULE: `ownedName(job_id, { orgId: org_id, resourceId: owner_key })`, `''` read as absent. */
  readonly id: string;
  readonly type: string;
  /** `jobs.status`; `waiting` reads `pending`; `running` and `moved` visible (§5, [CHANGELOG]). */
  readonly status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'in-doubt' | 'moved';
  readonly attempts: number;
  /** `max(run_at, backoff_until)` over the non-NULL ones, epoch ms; ABSENT unless `pending` and one is set. */
  readonly notBefore?: number;
  /** `owner_key`, absent when `''`. */
  readonly resourceId?: string;
  /** `org_id`, absent when `''`. */
  readonly orgId?: string;
}
export interface JobPage {
  readonly items: JobStatusRead[];
  /** ABSENT on the last page. OPAQUE. */
  readonly nextCursor?: string;
}
/** `listJobs(work, { orgId?, cursor?, limit? })`: on the raw store, no `orgId` is the jobs with no organization (`''`). */
export interface ListJobsInput {
  readonly via?: unknown;
  readonly orgId?: string;
  readonly cursor?: string;
  /** Default 50 (today's `WorkStore.list`). */
  readonly limit?: number;
}

/** The read side's second part (`store.reads`, beside the first). */
export interface RecordReadsOps {
  /** `runTargetOf(runOwnerOf(runId).record)` (§9g.1 (2)): what the run was started for; undefined: no run, or a record naming none. */
  readRunTarget(i: RunRef): Promise<RunTarget | undefined>;
  /**
   * The run's record as the store rebuilds it from its `runs` and `run_details` rows (`runOwnerOf(runId).record`:
   * today's frozen `:input` shape — `prompt`/`messages`/`system`, `threadId`, `resourceId`, `agent`, `parentRunId`,
   * `workKey`, `workScope`, `actor`, `at`, ...), through the port's view; undefined: no run, or not the person's.
   */
  readRunRecord(i: RunRef): Promise<Readonly<Record<string, unknown>> | undefined>;
  /** `runs.thread_id` (a2a `tasks/get`'s `contextId`, the server's resume, §9g.1 (2)); undefined when NULL or no run. */
  readRunThread(i: RunRef): Promise<string | undefined>;
  /** `readRunMemoryLayout` (§9g.1 (2)): `readMemoryLayout(memory_layout, messages.length of the input, the layout's token)`. */
  readRunMemoryLayout(i: RunRef): Promise<MemoryLayoutReading>;
  /** `reconstructState`'s seed (§9g.1 (2)): the frozen input and "read a run". */
  readRunSeed(i: RunRef): Promise<RunSeed>;
  /** `isRealRun` (PL107c): the row exists AND `owner_recorded`; a failed read answers TRUE, as today. */
  isRealRun(i: RunRef): Promise<boolean>;
  /** `isRunRecorded` (PL107c): the row exists through the view AND (`owner_recorded`, or a `run_details` row, or an outcome). */
  isRunRecorded(i: RunRef): Promise<boolean>;
  /** `readRunOutcome` (§9g.1 (7)); undefined when `outcome` is NULL, and when the read fails (today's catch). */
  readRunOutcome(i: RunRef): Promise<RunOutcomeRecord | undefined>;
  /**
   * The text a completed run RETURNED (`run_details.output`, written by "complete" when an output processor changed it,
   * I:27; today's `:output`'s `text`): what `runScoreSample` scores. Undefined when none was written.
   */
  readRunOutput(i: RunRef): Promise<string | undefined>;
  /** `agentRunCanceled` (§9g.1 (6)): `{ at: canceled_at, reason? }`; undefined when not canceled. */
  agentRunCanceled(i: RunRef): Promise<{ readonly at: number; readonly reason?: unknown } | undefined>;
  /** Studio `GET /workflows/run/:runId` (§9g.1 (10)). */
  readWorkflowRun(i: RunRef): Promise<WorkflowRunView>;
  /** Studio `GET /workflows/:name/runs` (§9g.1 (10)): `startedAt` descending, then `run_id` descending. */
  listWorkflowRunsOfName(i: WorkflowRunsOfNameInput): Promise<WorkflowRunOfName[]>;
  /** `getWorkflowRunStatus(runId)` (§9g.1 (11)). */
  getWorkflowRunStatus(i: RunRef): Promise<WorkflowStatusRead | undefined>;
  /** `getJob(work, id)` (§9g.2 (2)): the id parsed by `ownerOfName`; undefined when no row. */
  getJob(i: { readonly via?: unknown; readonly id: string }): Promise<JobStatusRead | undefined>;
  /** `listJobs` (§9g.2 (2)): the organization's jobs by `(org_id, seq)`, keyset on `seq`. */
  listJobs(i: ListJobsInput): Promise<JobPage>;
  /** `listAllJobs` (§9g.2 (2)): FIXED AT ITS START; the lane `''` first, then by `org_id` in byte order. The raw store only. */
  listAllJobs(i: { readonly via?: unknown; readonly cursor?: string; readonly limit?: number }): Promise<JobPage>;
  /**
   * `readXid`'s record (§9g.4 (8)): today's `XidRecord` rebuilt from the `xid` row alone (`released` kept: the engine's
   * `readXid` drops it and reads a completed one through its call, cell O); a person's port: the person's own only.
   */
  readXidRecord(i: Scoped & { readonly resourceId: string; readonly toolName: string; readonly digest: string }): Promise<XidRecord | undefined>;
  /** `dueNotes` (§9g.4 (6)): the `schema_migrations` rows in `blocked`, by `step` in byte order. The raw store only. */
  readUpgradeNotes(i?: { readonly via?: unknown }): Promise<UpgradeNoteRead[]>;
}

/** One upgrade note (today `{ step, due: UpgradeDue }`, `upgrade.ts:131-139`): the versions read back as text. */
export interface UpgradeNoteRead {
  readonly step: string;
  readonly due: { readonly by: string; readonly register: string; readonly dataVersion?: string; readonly packageVersion?: string };
}

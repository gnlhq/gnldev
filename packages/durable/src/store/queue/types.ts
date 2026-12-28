// The queue domain's typed inputs and results (plan A7, "Queue and batches"; plan 2.2 puts the queue's tables and
// the batches in ONE domain, `store/queue/`, of `@gnldev/durable`). Its tables: `jobs`, `job_lanes`,
// `job_type_slots`, `queue_workers` (package `queue`) and `batches`, `batch_items`, `batch_tombstones` (core).
//
// A job is keyed `(org_id, owner_key, job_id)`: the organization comes from the caller's BOUND PORT (landing.ts),
// `owner_key` is the job's person (`''` for a job with no person) and `job_id` the caller's id or a UUID. The take,
// the reclaim pass and the worker presence are fleet-wide: they take the raw store (or the root's port).
import type { WorkOps } from './work.js';
import type { Caller } from '../../contract/identity.js';
import type { ExactTime } from '../time.js';
import type { Scoped } from '../owners/types.js';
import type { SidesByRun } from '../cancel/types.js';

export type { Scoped } from '../owners/types.js';

export type JobStatus = 'waiting' | 'pending' | 'running' | 'done' | 'failed' | 'in-doubt' | 'cancelled' | 'moved';
export type JobOwnerKind = 'user' | 'staff' | 'unknown';

/** A job's key inside the organization of the call. */
export interface JobKey {
  /** The job's person (`''` or absent: no person). */
  readonly ownerKey?: string;
  readonly jobId: string;
}

/** "enqueue a job" (§8; today `enqueue`, `queue/src/index.ts:430`). */
export interface EnqueueJobInput extends Scoped {
  readonly ownerKey?: string;
  readonly ownerKind: JobOwnerKind;
  /** The caller's id; absent: a UUID. */
  readonly jobId?: string;
  readonly kind: string;
  readonly payload: unknown;
  /** The content fingerprint a second enqueue of the same id is compared with (`payload_fp`). */
  readonly payloadFp?: Uint8Array;
  /** The run the job executes as; absent: `job:<the job's owned name>`. */
  readonly runId?: string;
  /** The caller's `runAt`, epoch ms (`run_at`). */
  readonly runAt?: number;
  readonly maxDepth?: number;
}

export type EnqueueJobAnswer =
  /** The job's row is written. */
  | { readonly outcome: 'enqueued'; readonly jobId: string; readonly runId: string }
  /** FIRST WINS on the key (K4): the stored job's kind and fingerprint, for today's one-time warning. Nothing written. */
  | { readonly outcome: 'existed'; readonly jobId: string; readonly runId: string; readonly kind: string; readonly payloadFp: Buffer | null };

/** `retryJob` (§8 "enqueue a job": its `runs` write is the dead letter's run). */
export interface RetryJobInput extends Scoped, JobKey {
  readonly maxDepth?: number;
  /** A new run (`job:<new id>`) in place of the dead letter's. */
  readonly newRun?: boolean;
}

/** `moveJob` (§8): a SYSTEM job (no organization, no person) moved into an owner's lane; workers stopped. */
export interface MoveJobInput {
  readonly via?: unknown;
  readonly jobId: string;
  readonly to: { readonly orgId?: string; readonly ownerKey?: string; readonly ownerKind: JobOwnerKind; readonly runAt?: number };
}

/** A lane's key in the due order `(next_due_at, org_id)`: a worker loop's LANE CURSOR. */
export interface LaneCursor { readonly at: ExactTime; readonly orgId: string }

/** "take a job" (§8): one poll of one worker loop. */
export interface TakeJobInput {
  readonly via?: unknown;
  /** The worker's owner id (`run_holds.owner`). */
  readonly owner: string;
  readonly processId?: string;
  /** The taking execution's in-process hold id (written only with `processId`). */
  readonly holdId?: string;
  /** The lease's lifetime. */
  readonly leaseMs: number;
  /** `typeConcurrency`: the fleet-wide limit of held slots per kind. */
  readonly limits?: Readonly<Record<string, number>>;
  /** The loop's cursor; absent: THE FIRST CURSOR, a due lane picked at random from the first sample. */
  readonly cursor?: LaneCursor;
  /** `:b`, the lanes one discovery read returns (default 100). */
  readonly lanesPerRead?: number;
  /** `:c`, the candidates one candidate read returns per branch (default 8; MongoDB's window is twice it). */
  readonly candidates?: number;
  /** `:slot_tries` (default 3). */
  readonly slotTries?: number;
}

export interface TakenJob {
  readonly orgId: string;
  readonly ownerKey: string;
  readonly jobId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly runId: string;
  readonly ownerKind: JobOwnerKind;
  readonly caller: Caller;
  /** Attempts started, this one included. */
  readonly attempts: number;
  /** The lease's token (THE HOLDER'S GATE). */
  readonly token: string;
  /** The kind's slot number, when the kind has a limit. */
  readonly slot?: number;
}

export interface TakeJobAnswer {
  readonly job?: TakenJob;
  /** Where the loop's cursor stands after the poll. */
  readonly cursor?: LaneCursor;
  /** THE SIGNAL of an empty poll: due lanes visited with nothing takeable, and the kinds found full. */
  readonly passedLanes: number;
  readonly fullKinds: readonly string[];
  /** Jobs no attempt can run, ended by the second transaction: `cancelled` when the job's own run was canceled or erased, `failed` when it was swept. */
  readonly ended: readonly { readonly orgId: string; readonly ownerKey: string; readonly jobId: string; readonly reason: JobRunGone }[];
}

/** Why a job's own run can never run: retention swept it, a deletion erased it, or it was canceled. */
export type JobRunGone = 'run_swept' | 'run_erased' | 'run_canceled';

/** N, the queue option of THE ORDER: the started attempts that keep a job's place (default 3; `'never'`: always). */
export type KeepPlace = number | 'never';

/** A holder's ending of the job it took. */
export type JobEnding =
  /** A FACT (K5): not gated by the lease. */
  | { readonly kind: 'done' }
  /** A retry by THE ORDER (`attempts < N` keeps the place). */
  | { readonly kind: 'retry'; readonly backoffMs: number; readonly keepPlace?: KeepPlace }
  /** The job's OWN run was canceled or erased: the job ends `cancelled`, no attempt left to spend (`last_error` says why). */
  | { readonly kind: 'cancel'; readonly error: string }
  /** A dead letter: the last attempt's failure, `no handler: <kind>` (`last_error`). */
  | { readonly kind: 'fail'; readonly error: string; readonly backoffMs?: number }
  /** The worker gives the job back (it keeps its place, spends no attempt). */
  | { readonly kind: 'release' }
  /** The job's run executes elsewhere: a new place a third of the lease's lifetime ahead, no attempt spent. */
  | { readonly kind: 'defer'; readonly leaseMs: number };

export interface EndJobInput extends Scoped, JobKey {
  /** The taken job's run and kind (`TakenJob`): the holder's own lease and slot are freed by them when the row is gone. */
  readonly runId: string;
  readonly kind: string;
  readonly token: string;
  readonly ending: JobEnding;
}

/**
 * `written`: the ending is recorded; `lost`: THE HOLDER'S GATE counted 0 (the lease is not this holder's), nothing
 * written; `no-job`: the job's row is gone (the holder's own lease and slot are freed); `kept`: the job's status
 * did not take this ending (a `done` already, a cancel), the holder's rows freed.
 */
export type EndJobAnswer = 'written' | 'lost' | 'no-job' | 'kept';

export interface RenewJobLeaseInput extends Scoped, JobKey {
  readonly runId: string;
  readonly token: string;
  readonly leaseMs: number;
}
/** `renewed`, or the reason the handler's abort fires. */
export type RenewJobLeaseAnswer = 'renewed' | 'lost' | 'gone' | 'cancelled' | 'done';

/** The reclaim pass (§8 "reclaim a job lease"): dead holders' leases. */
export interface ReclaimJobsInput {
  readonly via?: unknown;
  /** The reclaiming worker's `maxAttempts`: at or past it, the job ends `in-doubt`. */
  readonly maxAttempts: number;
  readonly keepPlace?: KeepPlace;
  /** The reclaiming worker's retry backoff. */
  readonly backoffMs: number;
  /** The store's liveness mechanism: whether a holder process is dead. Absent: only expired leases are reclaimed. */
  readonly isDead?: (processId: string) => Promise<boolean>;
  readonly limit?: number;
}
export interface ReclaimJobsAnswer {
  readonly putBack: readonly string[];
  readonly inDoubt: readonly string[];
  /** Leases freed whose run had no running job (the `runs` write by THE ENDINGS' rule). */
  readonly freed: readonly string[];
}

export interface SweepJobsInput extends Scoped {
  /** The horizon of `done`, `cancelled` and `moved`: a job that ended at least this long ago is swept (0: every ended one); absent: never. */
  readonly doneHorizonMs?: number;
  /** The horizon of the dead letters, `failed` and `in-doubt`: swept once they ended at least this long ago; absent: never. */
  readonly deadHorizonMs?: number;
  readonly batchSize?: number;
}

export interface EraseSubjectJobsInput extends Scoped { readonly subjectId: string; readonly batchSize?: number }

// ── worker presence ─────────────────────────────────────────────────────────────────────────────────

export interface AnnounceWorkerInput { readonly via?: unknown; readonly owner: string; readonly ttlMs: number; readonly packageVersion: number }

// ── batches ─────────────────────────────────────────────────────────────────────────────────────────

export interface BatchItemPlan {
  readonly itemKey: string;
  readonly runId: string;
  readonly subjectId?: string;
  /** The preflight lists the item is on, shown only (JSON). */
  readonly preflight?: unknown;
}

/** "a batch's plan" (§8): the first transaction of a batch run. */
export interface PlanBatchInput extends Scoped {
  readonly batchId: string;
  readonly ownerKind: JobOwnerKind;
  readonly subjectId?: string;
  readonly token: string;
  readonly items: readonly BatchItemPlan[];
}
/** `planned`: this plan won; `replay`: the same token was planned before (a legitimate re-run). */
export type PlanBatchAnswer = 'planned' | 'replay';

/** An item's birth: the item run's birth record, held by its batch. */
export interface BirthBatchItemInput extends Scoped {
  readonly batchId: string;
  readonly itemKey: string;
  readonly caller: Caller;
}
/** `born`: the item run's row is written now; `existed`: it was there; `gone`: the batch or the item row is gone (nothing written). */
export type BirthBatchItemAnswer = 'born' | 'existed' | 'gone';

/**
 * How a run of the batch left an item: `done`, `replayed` (done before), `skipped` (a duplicate), `denied` (refused);
 * `suspended`: it waits for an approval; `in-doubt`: its side effect may have happened and gnl cannot tell, so it waits for a
 * person's answer (`gnl pending`) and no re-run executes it before that; `canceled`: its run was canceled before its call was
 * answered, and never runs again; `failed`; `not-run`: this run of the batch left it without an ending (a duplicate cut the
 * batch, another worker holds the item, or this process is stopping), and a re-run takes it up.
 */
export type BatchItemOutcome = 'done' | 'replayed' | 'skipped' | 'denied' | 'suspended' | 'failed' | 'not-run' | 'in-doubt' | 'canceled';
export interface ReportBatchInput extends Scoped {
  readonly batchId: string;
  readonly items: readonly { readonly itemKey: string; readonly outcome: BatchItemOutcome; readonly detail?: string }[];
}

export interface PurgeBatchInput extends Scoped {
  readonly batchId: string;
  /** The tombstones' lifetime from the purge's end (`tombstoneTtlMs`); absent: for ever. */
  readonly tombstoneTtlMs?: number;
  readonly sides?: SidesByRun;
}
export interface PurgeBatchAnswer { readonly deleted: readonly string[] }

export interface PassBatchPurgesInput extends Scoped {
  readonly orgs?: readonly string[];
  readonly tombstoneTtlMs?: number;
  readonly sides?: SidesByRun;
}

export interface QueueOps extends WorkOps {
  enqueueJob(i: EnqueueJobInput): Promise<EnqueueJobAnswer>;
  /**
   * "enqueue jobs" (today `enqueueMany`): every job of the call in ONE transaction, each landing in its own `orgId` (an
   * organization's port: its own only); any refusal writes none. The answers in call order.
   */
  enqueueJobs(i: { readonly via?: unknown; readonly jobs: readonly Omit<EnqueueJobInput, 'via'>[] }): Promise<EnqueueJobAnswer[]>;
  /** The new job's id, or `null` when the job is not a dead letter (or not there). */
  retryJob(i: RetryJobInput): Promise<string | null>;
  /** The copy's id, or `null` when there is no such system job. */
  moveJob(i: MoveJobInput): Promise<string | null>;
  takeJob(i: TakeJobInput): Promise<TakeJobAnswer>;
  endJob(i: EndJobInput): Promise<EndJobAnswer>;
  renewJobLease(i: RenewJobLeaseInput): Promise<RenewJobLeaseAnswer>;
  reclaimJobs(i: ReclaimJobsInput): Promise<ReclaimJobsAnswer>;
  /** `true` when this call cancelled the job (today's `cancelJob` answer). */
  cancelJob(i: Scoped & JobKey): Promise<boolean>;
  sweepJobs(i: SweepJobsInput): Promise<number>;
  eraseSubjectJobs(i: EraseSubjectJobsInput): Promise<number>;
  purgeOrgJobs(i: Scoped & { readonly batchSize?: number }): Promise<number>;
  announceWorker(i: AnnounceWorkerInput): Promise<void>;
  removeWorker(i: { readonly via?: unknown; readonly owner: string }): Promise<void>;
  /** The notice's read: whether any worker's presence is live on the store's clock. */
  anyWorkerLive(i?: { readonly via?: unknown }): Promise<boolean>;
  planBatch(i: PlanBatchInput): Promise<PlanBatchAnswer>;
  birthBatchItem(i: BirthBatchItemInput): Promise<BirthBatchItemAnswer>;
  /** `false` when the batch's row is gone (a late report after a purge writes nothing). */
  reportBatch(i: ReportBatchInput): Promise<boolean>;
  purgeBatch(i: PurgeBatchInput): Promise<PurgeBatchAnswer>;
  /** The maintenance pass: every unfinished `purgeBatch` (a `purging` row) of the organizations, finished. */
  passBatchPurges(i: PassBatchPurgesInput): Promise<{ readonly finished: readonly string[] }>;
}

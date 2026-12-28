// @gnldev/queue — durable background-task queue + worker on top of the store's queue domain.
// Each job runs as a DURABLE run (the handler typically calls ctx.run, which is runDurable on 'job:'+id) →
// if the worker crashes mid-job its lease goes stale → the reclaim pass puts the job back → another worker
// takes it → runDurable resumes from the run's journal → SIDE EFFECT HAPPENS ONCE.
// The jobs, their lanes, the leases, the kinds' slots and the worker presence are the store's rows
// (`@gnldev/durable` store, queue domain): one transaction per take, per ending, per renewal.
import { randomUUID } from 'node:crypto';
import {
  createPollLoop, withOrgStorage, claimRunOwner, runDurable, RunCanceledError, toJournal,
  processLiveness, storeLiveness, isDraining, executionGrant, holdWhile, settledExceptOwn, releaseHostHolds,
  refuseRunIdThatCannotBeBorn, contentFingerprint, warnSameIdDifferentContentIn, queueJobKind, errorTextOf, endAnswerOf, hearRunFailures } from '@gnldev/durable';
import type { RunDurableArgs, DurableResult } from '@gnldev/durable';
import { queueOf, jobReadsOf, judgeAlive, ownStoreFormatOf, isStoreUpgradeRefusal, queuePortIsBound } from '@gnldev/durable/queue-store';
import type { QueueStoreOps, EnqueueJobAnswer, TakenJob, LaneCursor, JobEnding, EndJobAnswer, JobStatusRead, JobOwnerKind } from '@gnldev/durable/queue-store';
import {
  requireCapability, orgPrefix, orgStorageScopeOf, ownedName, ownedPrefix, composerMark, user, staff, UNKNOWN, ownerOfName,
  assertRootWorkForErasure, portOf, storageOf, isProcessLocal, LivenessRequiredError, attemptEndOf, storageOfWork, isStorage } from '@gnldev/durable/contract';
import type { Storage, WorkStore, RunJournal, Caller, ProcessLiveness, Page, UpgradeStep, UpgradeStepFactory, UnheededText } from '@gnldev/durable/contract';
import { refuseUnknownNames } from '@gnldev/options';
import { ENQUEUE_OPTIONS_NAMES, ENQUEUE_MANY_JOB_NAMES, RETRY_JOB_OPTS_NAMES, CREATE_WORKER_OPTS_NAMES, CREATE_QUEUE_OPTS_NAMES, MOVE_JOB_TO_NAMES, LIST_JOBS_OPTS_NAMES, LIST_ALL_JOBS_OPTS_NAMES } from './option-names.js';

/** What `ctx.run` takes: `runDurable`'s arguments without the four the job already decides. */
export type JobRunArgs = RunDurableArgs extends infer A ? (A extends unknown ? Omit<A, 'journal' | 'runId' | 'caller' | 'resourceId'> : never) : never;

export interface JobCtx {
  /**
   * RunJournal for the job's own durable runId ('job:<id>'). Scoped to `orgId` when the job has one,
   * so the run lands in that organization.
   */
  journal: RunJournal;
  jobId: string;
  /**
   * The job's durable run: `job:<jobId>`, or — for a job made by `retryJob` — the run of the dead letter
   * it retries, so the journal replays what that run already did.
   */
  runId: string;
  /**
   * WHO the job runs for, read once from the owner recorded when the job was enqueued: the user
   * (`user(resourceId, orgId)`), staff when it was enqueued with `caller: staff()`, else `unknown`.
   * The worker records it as the owner of `runId` BEFORE the handler runs, so a run started on `runId`
   * as anyone else is refused instead of being born ownerless.
   */
  caller: Caller;
  /**
   * Start (or resume) the job's durable run as its owner: `runDurable` on `journal` + `runId` with
   * `caller` bound. Nothing to pass on by hand.
   */
  run(args: JobRunArgs): Promise<DurableResult>;
  /** The organization this job was enqueued for. */
  orgId?: string;
  /**
   * The worker's storage, scoped to `orgId` when the job has one — build the organization's instance
   * from it. Not for follow-up jobs: its work store is the organization's, which no worker polls.
   */
  storage: Storage;
  /**
   * Enqueue a follow-up job into the worker's own queue, for the same owner in the same organization
   * (both overridable). What `enqueue(ctx.storage.work, …)` looks like it does, and did not.
   */
  enqueue(type: string, payload: unknown, opts?: EnqueueOptions): Promise<string>;
  /**
   * Aborted when this worker's right to run the job ends, with an `ExecutionRevokedError` saying why
   * (`reason.why`): `canceled` (`cancelJob`), `lease-lost` (another worker holds the job now: stop, it
   * continues there; or an earlier attempt's handler finished late and the job is `done`), `timeout` (`maxHoldMs`). Noticed on the heartbeat tick (every `ttlMs/3`; with
   * `heartbeat: false` only the time limit). `ctx.run` already passes it on to the run; a handler doing
   * other long work checks it itself. The framework cannot stop code that ignores the signal; keep side
   * effects inside `ctx.run` so a takeover does not repeat them. A handler still running `ttlMs` after
   * a `lease-lost` or `timeout` is warned about once (`console.warn`).
   */
  signal: AbortSignal;
}

/** Whose a job is. Kept beside the payload, never inside it: a payload is the handler's, this is the queue's. */
export interface JobOwner {
  resourceId?: string;
  orgId?: string;
}

export interface EnqueueOptions extends JobOwner {
  id?: string;
  maxDepth?: number;
  /**
   * Whose the job is, as an engine `Caller` (the value a door hands `runDurable`). `user(id, org)` is
   * the same as `{ resourceId, orgId }`; `staff(org?)` is an explicit operator/system job. With neither
   * this nor `resourceId`, the job's run is `unknown`: never staff by omission.
   */
  caller?: Caller;
  /**
   * Not before this time (epoch ms or a `Date`). Stored in the job's row itself, in the write that creates
   * it: no crash can leave the job without it. Compared with the store's clock. An idempotent re-enqueue of
   * the same id keeps the first job's `runAt`.
   */
  runAt?: number | Date;
}

/** The owner fields a job carries, from `enqueue`'s options. One owner per job. */
function jobOwnerOf(opts: EnqueueOptions): JobOwner & { ownerKind?: 'staff' } {
  const c = opts.caller;
  const cOrg = c === undefined || c.kind === 'unknown' ? undefined : c.orgId;
  const cRes = c?.kind === 'user' ? c.id : undefined;
  if (c !== undefined && ((opts.resourceId !== undefined && opts.resourceId !== cRes) || (opts.orgId !== undefined && cOrg !== undefined && opts.orgId !== cOrg))) {
    throw new TypeError('@gnldev/queue: a job was given both `caller` and a different `resourceId`/`orgId` — one owner per job.');
  }
  const resourceId = cRes ?? opts.resourceId;
  const orgId = cOrg ?? opts.orgId;
  return {
    ...(resourceId !== undefined ? { resourceId } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(c?.kind === 'staff' ? { ownerKind: 'staff' as const } : {}),
  };
}

/** A job's row key from the id the queue speaks (`ownedName`): its organization, its person and its own name. */
function keyOfId(id: string): { orgId: string; ownerKey: string; jobId: string } {
  const o = ownerOfName(id);
  return { orgId: o.orgId ?? '', ownerKey: o.resourceId ?? '', jobId: o.name };
}
/** The id the queue speaks for a row's key (THE ID REBUILD RULE: `ownedName`, `''` read as absent). */
function idOfKey(k: { orgId: string; ownerKey: string; jobId: string }): string {
  return ownedName(k.jobId, { ...(k.orgId !== '' ? { orgId: k.orgId } : {}), ...(k.ownerKey !== '' ? { resourceId: k.ownerKey } : {}) });
}

/** The enqueue options that recreate a taken job's owner (a follow-up's defaults). */
function ownerOptionsOfTaken(j: TakenJob): EnqueueOptions {
  const orgId = j.orgId !== '' ? j.orgId : undefined;
  return {
    ...(j.ownerKey !== '' ? { resourceId: j.ownerKey } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(j.ownerKind === 'staff' ? { caller: staff(orgId) } : {}),
  };
}

/** The store's job row as today's `JobStatus`. */
function statusOf(r: JobStatusRead): JobStatus {
  return {
    id: r.id, type: r.type, status: r.status, attempts: r.attempts,
    ...(r.notBefore !== undefined ? { notBefore: r.notBefore } : {}),
    ...(r.resourceId !== undefined ? { resourceId: r.resourceId } : {}),
    ...(r.orgId !== undefined ? { orgId: r.orgId } : {}),
  };
}

/** The store's depth refusal as this package's own error (its message and detail are the same). */
function depthError(err: unknown): unknown {
  if ((err as { name?: unknown })?.name !== 'JobDepthRefusedError') return err;
  const d = (err as { detail: { type: string; depth: number; maxDepth: number } }).detail;
  return new QueueDepthExceededError((err as Error).message, { type: d.type, depth: d.depth, maxDepth: d.maxDepth });
}

/**
 * Adds a job to the queue (idempotent: repeating with the same id = a single job).
 *
 * `caller` (or the `resourceId`/`orgId` shorthand) says whose the job is. The worker runs the job as
 * that owner (see `JobCtx.caller`); a job with no owner runs as `unknown`. The owner is checked here,
 * at the door — a bad organization id found by the worker would be five failed attempts and a dead
 * letter instead of one error to the caller.
 */
export async function enqueue(
  workArg: WorkStore,
  type: string,
  payload: unknown,
  options: EnqueueOptions = {},
): Promise<string> {
  refuseUnknownNames('enqueue', options, ENQUEUE_OPTIONS_NAMES);
  const work = portOf(workArg, 'work', 'enqueue');
  const job = jobOf(work, type, payload, options);
  return appendJob(workArg, job, 'enqueue');
}

/**
 * The run journal a job's run is born in (the worker's `scoped.runs`), when the door can reach it: the
 * storage that marked the work port as its own (`storageOfWork`), or the storage handed in.
 */
function jobRunsOf(work: WorkStore, given: unknown, orgId: string | undefined) {
  const storage = storageOfWork(work) ?? (isStorage(given) ? given : undefined);
  if (storage === undefined) return undefined;
  return toJournal((orgId !== undefined ? withOrgStorage(storage, orgId) : storage).runs);
}

/** A job's values for the store's "enqueue a job". */
function storeJobOf(job: JobToAppend) {
  return {
    orgId: job.orgId ?? '', ownerKey: job.resourceId ?? '', ownerKind: job.ownerKind, jobId: job.name, kind: job.type, payload: job.payload,
    ...(job.fp !== undefined ? { payloadFp: Buffer.from(job.fp, 'hex') } : {}),
    ...(job.runId !== undefined ? { runId: job.runId } : {}),
    ...(job.runAt !== undefined ? { runAt: job.runAt } : {}),
    ...(job.maxDepth !== undefined ? { maxDepth: job.maxDepth } : {}),
  };
}

/** One job written by the store's "enqueue a job": its row, first wins on its key (K4). */
async function appendJob(workArg: WorkStore, job: JobToAppend, where: string): Promise<string> {
  await refuseUnbornRun(workArg, job);
  let answer;
  try {
    answer = await queueOf(workArg, where).enqueueJob(storeJobOf(job));
  } catch (err) {
    throw depthError(err);
  }
  afterAppend(workArg, job, answer);
  return job.id;
}

/**
 * K-7b: an id the CALLER chose may already be a job. The first job always wins; when the stored job carries other
 * content than this one, say so once. The store answers with the stored kind and fingerprint: no read.
 */
function afterAppend(workArg: WorkStore, job: JobToAppend, answer: EnqueueJobAnswer): void {
  if (answer.outcome === 'existed' && job.callerId !== undefined) {
    const differs = contentDiffering({ type: answer.kind, fp: answer.payloadFp ? Buffer.from(answer.payloadFp).toString('hex') : undefined }, job);
    if (differs) warnSameIdDifferentContentIn(workArg, queueJobKind, job.id, job.callerId, differs);
  }
  noticeIfUnconsumed(workArg, job.type, job.id);
}

/** One job of `enqueueMany`: `enqueue`'s arguments after the store. */
export interface EnqueueManyJob {
  type: string;
  payload: unknown;
  options?: EnqueueOptions;
}

/**
 * Adds many jobs in ONE write: all of them, or — when one is refused, or the write fails — none. Each job is what
 * `enqueue(work, type, payload, options)` adds, checked the same way, idempotent the same way (an id already
 * enqueued, or repeated in the call, is one job); the ids come back in call order. One store transaction (the store's
 * "enqueue jobs"); an organization's jobs are written in call order. Jobs of several organizations may share a call.
 * `maxDepth` counts the call's own jobs before each one.
 */
export async function enqueueMany(workArg: WorkStore, jobs: readonly EnqueueManyJob[]): Promise<string[]> {
  if (!Array.isArray(jobs)) throw new TypeError('@gnldev/queue: enqueueMany takes an array of jobs ({ type, payload, options? })');
  const work = portOf(workArg, 'work', 'enqueueMany');
  const all = jobs.map((j) => {
    if (j === null || typeof j !== 'object') throw new TypeError(`@gnldev/queue: enqueueMany takes jobs ({ type, payload, options? }), got ${String(j)}`);
    refuseUnknownNames('enqueueMany', j, ENQUEUE_MANY_JOB_NAMES);
    refuseUnknownNames('enqueue', j.options ?? {}, ENQUEUE_OPTIONS_NAMES);
    return jobOf(work, j.type, j.payload, j.options ?? {});
  });
  for (const job of all) await refuseUnbornRun(workArg, job);
  if (!all.length) return [];
  let answers: EnqueueJobAnswer[];
  try {
    answers = await queueOf(workArg, 'enqueueMany').enqueueJobs({ jobs: all.map(storeJobOf) });
  } catch (err) {
    throw depthError(err);
  }
  // A repeat inside the call answers `existed` with the call's own first entry: compared like any stored job.
  all.forEach((job, i) => afterAppend(workArg, job, answers[i]!));
  return all.map((job) => job.id);
}

/** A job checked and named, not written yet (`jobOf`). */
interface JobToAppend {
  type: string;
  payload: unknown;
  /** The stored id: what `retryJob` and `listJobs` speak (`ownedName(name, owner)`). */
  id: string;
  /** The job's own name inside its owner (the row's `job_id`). */
  name: string;
  orgId?: string;
  resourceId?: string;
  ownerKind: JobOwnerKind;
  runAt?: number;
  maxDepth?: number;
  /** The run a retry continues (`retryJob` only). */
  runId?: string;
  /** The run a caller-chosen id (or a retry) names, asked before the write (`refuseUnbornRun`). */
  runOfJob?: string;
  /** The id the caller chose, as it gave it (`undefined` for an id the queue made): only such an id is ever compared (K-7b). */
  callerId?: string;
  /** The payload's fingerprint (16 hex), for a caller-chosen id only. */
  fp?: string;
}

/**
 * The mark of a job whose id carries an ANSWER, not a request: a channel's decision on a question (the id is the
 * channel's own, `<chat>:<message>:decide:<call>`, and the first decision on a call is the one — a later press of
 * another button changes nothing, by design). Its repeat with another payload is an answer turn, so it is never
 * compared and never warned about (K-7b B45): it keeps no fingerprint. A symbol, so no payload or option name can
 * carry it; the job is enqueued exactly as without it.
 *
 * @internal — set by @gnldev/channels.
 */
export const ANSWERS_A_QUESTION: unique symbol = Symbol('gnl.queue.answersAQuestion');

/**
 * The payload's fingerprint for K-7b, as the store keeps it (`contentFingerprint`: its JSON form, key order not
 * mattering — a `Date` and its ISO text are the same payload). The type is compared as it is, beside it (B15: the
 * content is the type and the payload). Stored in the job's own row, in the write that creates it. A payload with
 * no JSON form has none (the job is still enqueued; it is simply never compared).
 */
function contentFingerprintOf(payload: unknown, options: EnqueueOptions): string | undefined {
  return (options as Record<symbol, unknown>)[ANSWERS_A_QUESTION] === true ? undefined : contentFingerprint(payload);
}

/** What differs between a stored job and this one, in the warning's words (B41), or nothing. */
function contentDiffering(stored: { type?: unknown; fp?: unknown }, job: { type: string; fp?: string }): { differs: string } | undefined {
  if (typeof stored.fp !== 'string' || job.fp === undefined) return undefined;
  const type = stored.type !== job.type;
  const payload = stored.fp !== job.fp;
  if (type && payload) return { differs: 'the type and the payload differ' };
  if (type) return { differs: 'the type differs. The payload is the same' };
  if (payload) return { differs: 'the payload differs' };
  return undefined;
}

/** Everything `enqueue` checks and decides about one job that needs no read: its owner, its time and its id. */
function jobOf(work: WorkStore, type: string, payload: unknown, options: EnqueueOptions, runId?: string): JobToAppend {
  const opts: EnqueueOptions = { ...options, ...jobOwnerOf(options), caller: undefined };
  const staffJob = options.caller?.kind === 'staff';
  // The queue is ONE set of lanes that the worker takes from at the root. An organization-scoped work store (a
  // handler's `ctx.storage.work`) is refused: in a handler, ctx.enqueue is the way.
  const scopedTo = orgStorageScopeOf(work);
  if (scopedTo !== undefined) {
    throw new Error(
      `@gnldev/queue: enqueue was handed organization '${scopedTo}''s work store — the worker polls the root queue, so the job ` +
        "would never run. In a handler use ctx.enqueue(type, payload); elsewhere pass the root storage's work with { orgId }.",
    );
  }
  if (opts.orgId !== undefined) orgPrefix(opts.orgId);
  if (opts.resourceId !== undefined && (typeof opts.resourceId !== 'string' || opts.resourceId === '')) {
    throw new Error(`@gnldev/queue: invalid resourceId '${String(opts.resourceId)}' — must be a non-empty string, or omitted for a system job`);
  }
  const runAt = opts.runAt instanceof Date ? opts.runAt.getTime() : opts.runAt;
  if (runAt !== undefined && !Number.isFinite(runAt)) {
    throw new TypeError(`@gnldev/queue: invalid runAt '${String(opts.runAt)}' — an epoch-ms number or a valid Date`);
  }
  // Only a caller-chosen id is ever compared (K-7b), so only it is fingerprinted: a generated id costs nothing (B60).
  const fp = options.id !== undefined ? contentFingerprintOf(payload, options) : undefined;
  // A caller's id is a name within its owner (`ownedName`). The id returned is the stored one — what `retryJob` and
  // `listJobs` speak. A job with no id gets a random one.
  const name = opts.id ?? randomUUID();
  const owner = { ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}), ...(opts.orgId !== undefined ? { orgId: opts.orgId } : {}) };
  const id = ownedName(name, owner);
  // The job's run is born at its take, under `job:<id>` or the run a retry continues. An id a deletion fenced is never
  // born again, so a job under it could never run: refused before anything is written (`refuseUnbornRun`). A fresh
  // random id was never anybody's run; only a caller-chosen one is asked.
  const runOfJob = runId ?? (opts.id !== undefined ? `job:${id}` : undefined);
  return {
    type, payload, id, name,
    ...owner,
    ownerKind: opts.resourceId !== undefined ? 'user' : staffJob ? 'staff' : 'unknown',
    ...(runAt !== undefined && runAt > 0 ? { runAt } : {}),
    ...(opts.maxDepth != null ? { maxDepth: opts.maxDepth } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(runOfJob !== undefined ? { runOfJob } : {}),
    ...(opts.id !== undefined ? { callerId: opts.id } : {}),
    ...(fp !== undefined ? { fp } : {}),
  };
}

/** A spelling no run can carry (`job:…:tool`), or an id a deletion fenced, refused before the write (`jobOf`). */
async function refuseUnbornRun(workArg: WorkStore, job: JobToAppend): Promise<void> {
  if (job.runOfJob === undefined) return;
  const runs = jobRunsOf(workArg, workArg, job.orgId);
  // The queue composes the job's run id (a retry's is the run the queue composed before).
  if (runs !== undefined) await refuseRunIdThatCannotBeBorn(runs, job.runOfJob, composerMark(job.runOfJob));
}

/** What `listJobs` takes: whose jobs (an organization's, or with no `orgId` the jobs that have none), and a page of them. */
export interface ListJobsOptions {
  orgId?: string;
  cursor?: string;
  limit?: number;
}

/**
 * A page of one organization's jobs (their status and attempt count), in the order they were enqueued — or, with no
 * `orgId`, of the jobs that have no organization. Reads that organization's lane only: never another organization's
 * job, and at a cost that does not grow with any other's.
 */
export async function listJobs(workArg: WorkStore, opts: ListJobsOptions = {}): Promise<Page<JobStatus>> {
  refuseUnknownNames('listJobs', opts, LIST_JOBS_OPTS_NAMES);
  portOf(workArg, 'work', 'listJobs');
  if (opts.orgId !== undefined) orgPrefix(opts.orgId);
  const page = await jobReadsOf(workArg, 'listJobs').listJobs({
    ...(opts.orgId !== undefined ? { orgId: opts.orgId } : {}), ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  });
  return { items: page.items.map(statusOf), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
}

/** What `listAllJobs` takes: a page of every organization's jobs. */
export interface ListAllJobsOptions {
  cursor?: string;
  limit?: number;
}

/**
 * A page of EVERY job on the store — the jobs with no organization first, then each organization's, lane by lane in
 * the organizations' id order, each lane in enqueue order: the operator's view (5b). `listJobs` with no `orgId` is the
 * jobs with no organization only; seeing every organization's is this call, named for it.
 *
 * FIXED AT ITS START (5h-1): the first page takes the store's clock, and the cursor carries it — every job enqueued
 * before it is listed, exactly once; one enqueued after it is not, whatever lane it went to: it is the next listing's.
 * Refuses an organization's view of the store: pass the root storage.
 */
export async function listAllJobs(workArg: WorkStore, opts: ListAllJobsOptions = {}): Promise<Page<JobStatus>> {
  refuseUnknownNames('listAllJobs', opts, LIST_ALL_JOBS_OPTS_NAMES);
  const work = portOf(workArg, 'work', 'listAllJobs');
  const org = orgStorageScopeOf(work);
  if (org !== undefined) {
    throw new Error(`@gnldev/queue: listAllJobs was handed organization '${org}''s work store, which holds no lane: every job is in the root store's lanes. Pass the root storage (its \`work\`); for one organization's jobs, listJobs(work, { orgId }).`);
  }
  const page = await jobReadsOf(workArg, 'listAllJobs').listAllJobs({
    ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  });
  return { items: page.items.map(statusOf), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
}

/** One job's status, read by its id; `undefined` when there is no such job. */
export async function getJob(workArg: WorkStore, id: string): Promise<JobStatus | undefined> {
  portOf(workArg, 'work', 'getJob');
  const r = await jobReadsOf(workArg, 'getJob').getJob({ id });
  return r === undefined ? undefined : statusOf(r);
}

/**
 * Retries a dead-letter job (`failed`, or `in-doubt`: it reached `maxAttempts`): a NEW job with its original
 * type/payload/owner. The dead letter itself is NOT modified — the history stays for audit. Returns the new job's id.
 *
 * THE RETRY CONTINUES THE DEAD LETTER'S RUN. The new job carries the dead letter's durable run id (`job:<original
 * id>`, followed through earlier retries), so `ctx.runId` — and `ctx.run`, which is `runDurable` on it — resumes that
 * run: a side effect the journal already records as done is replayed, not fired again. Two retries of one dead letter
 * share the run as well, and the run's lease keeps them from executing at once. `ctx.jobId` is the new job's id.
 *
 * `{ newRun: true }` is the way through when a fresh start IS what you want: the retry then runs as `job:<new id>`
 * with an empty journal.
 *
 * DOUBLE-RUN PROTECTION: only a dead letter is retried. A job that does not exist, or is not a dead letter (waiting,
 * running, done — a late report settled it — or cancelled), returns `null` (no-op).
 */
export async function retryJob(
  workArg: WorkStore,
  id: string,
  opts: { maxDepth?: number; newRun?: boolean } = {},
): Promise<string | null> {
  refuseUnknownNames('retryJob', opts, RETRY_JOB_OPTS_NAMES);
  portOf(workArg, 'work', 'retryJob');
  const k = keyOfId(id);
  let newId: string | null;
  try {
    newId = await queueOf(workArg, 'retryJob').retryJob({ ...k, ...(opts.maxDepth != null ? { maxDepth: opts.maxDepth } : {}), ...(opts.newRun ? { newRun: true } : {}) });
  } catch (err) {
    throw depthError(err);
  }
  if (newId === null) return null;
  const nid = idOfKey({ ...k, jobId: newId });
  const type = (await getJob(workArg, nid))?.type;
  if (type !== undefined) noticeIfUnconsumed(workArg, type, nid);
  return nid;
}

/**
 * Cancels a job that has not finished: no worker starts it after this returns `true`. A job running at that moment is
 * not killed — its handler's `ctx.signal` is aborted on the worker's next heartbeat tick, and if the handler completes
 * anyway the job is reported `done` (it ran), else `cancelled`.
 * The job's run (`ctx.runId`) is canceled with the job, unless it had completed: no late `ctx.run`, and nobody else, starts it again.
 *
 * Returns `false` (no-op) for an unknown id or a job already done, dead-lettered or cancelled. A cancelled job is not
 * a dead letter, so `retryJob` does not take it; enqueue it again under a new id to run it after all.
 */
export async function cancelJob(workArg: WorkStore, id: string): Promise<boolean> {
  portOf(workArg, 'work', 'cancelJob');
  return queueOf(workArg, 'cancelJob').cancelJob(keyOfId(id));
}

// ─── Who consumes the queue ────────────────────────────────────────────────────────────────────

/**
 * How long a job may wait with no live worker on its store before it is reported (`console.warn`, once
 * per type in this process). A job enqueued where nothing consumes it otherwise waits without a word.
 */
export const NO_WORKER_NOTICE_MS = 10_000;

/**
 * The worker presence a polling worker writes (the store's `queue_workers` rows, judged on the store's clock): it
 * answers "is anyone polling now". It decides no job: it says whether "nobody consumes this" is said.
 * `packageVersion`: the queue's data version this package speaks (4: the store's tables).
 */
const PACKAGE_VERSION = 4;

/** Types already reported (or being checked) per store, in this process. */
const noticed = new WeakMap<WorkStore, Set<string>>();

/**
 * After NO_WORKER_NOTICE_MS: job `id` still waiting and no live worker on the store → said, once per type.
 * A finished job, or a live worker, re-arms the check for the type's next job.
 */
function noticeIfUnconsumed(work: WorkStore, type: string, id: string): void {
  let types = noticed.get(work);
  if (!types) noticed.set(work, (types = new Set()));
  if (types.has(type)) return;
  types.add(type);
  const timer = setTimeout(() => {
    void (async () => {
      const job = await getJob(work, id);
      if (job === undefined || job.status !== 'pending' || (await queueOf(work, 'noticeIfUnconsumed').anyWorkerLive())) {
        types.delete(type);
        return;
      }
      console.warn(
        `[queue] job '${id}' (type '${type}') is waiting and no worker is consuming this queue — it runs once one starts: ` +
          'createQueue(storage, handlers) runs one in this process; createWorker(storage, handlers).start() runs one anywhere.',
      );
    })().catch(() => types.delete(type));
  }, NO_WORKER_NOTICE_MS);
  (timer as { unref?: () => void }).unref?.();
}

/** What a job handler that ignores `ctx.signal` costs, for the warning `executionGrant` says (@gnldev/durable `UnheededText`). */
const UNHEEDED: UnheededText = {
  body: 'the handler',
  signal: 'ctx.signal',
  lost: 'Side effects outside ctx.run may be repeated by the worker that took it over.',
  timeout: 'The lease is kept until it returns, so nothing runs beside it; keep side effects inside ctx.run so a retry does not repeat them.',
};

export type JobHandler = (payload: any, ctx: JobCtx) => Promise<any>;

export interface QueueWorkerOptions {
  owner?: string;
  /**
   * The lease's TTL — consulted only when the holder's process cannot be asked. With a process
   * liveness (below) a job held by a live process stays with it however long it is frozen, and a dead
   * process's job is taken at once; without one, a lease older than this reads as crashed and is taken.
   */
  ttlMs?: number;
  /**
   * This process's liveness (@gnldev/durable `sqliteLiveness`/`postgresLiveness`): whether the worker
   * holding a job is alive is asked of it, not of the lease's age. Only for a store that cannot answer for
   * itself (a custom `Storage`): the built-in stores answer for themselves — their own liveness, or the one
   * given to them (`new PostgresStorage({ liveness })`) — and one passed here beside it is refused
   * (`LivenessConflictError`). Default: the one installed in this process. A store only this process
   * reaches (in memory) needs none; any other store without one is refused (`LivenessRequiredError`) —
   * guessed by age, a frozen worker's job is taken and its side effect runs twice.
   */
  liveness?: ProcessLiveness;
  /** start() poll interval (also the base for backoff growth on an empty queue). */
  pollMs?: number;
  /**
   * How many failed attempts before a job becomes a dead letter (`failed`). A job that runs a workflow starts it again each time, which
   * gives a failed run's unfinished steps their `retry` attempts back: a step is tried at most `retry` attempts x this many times.
   */
  maxAttempts?: number;
  /**
   * Empty-poll exponential backoff (default ON): if runOnce() CLAIMS NO job (returns false), the next
   * poll interval grows ×2 (cap: `maxPollMs ?? pollMs*32`) → prevents tens of thousands of empty
   * queries per second (poll storm, an audit finding) on an empty queue with 1000 consumers. The
   * interval resets to `pollMs` as soon as a job is claimed. `false` → old behavior (constant `pollMs` interval).
   */
  backoff?: boolean;
  /** Backoff cap (default `pollMs*32`). Only meaningful while `backoff !== false`. */
  maxPollMs?: number;
  /**
   * Y2 (heartbeat, default ON): `renew`s the lock every `ttlMs/3` while the handler runs → prevents a
   * long-running handler (> ttlMs) from letting the lock expire mid-run and a second worker TAKING OVER
   * AND DOUBLE-RUNNING the job. If disabled, old behavior returns (the lock can expire early on a
   * handler longer than TTL, reintroducing reclaim risk) — recommended only for test/debug.
   */
  heartbeat?: boolean;
  /**
   * Phase 8 (review leftover): if renew THROWS THIS MANY TIMES IN A ROW (the transient error has become
   * persistent — e.g. journal/network is consistently unreachable), the job's grant is revoked as `lease-lost` (`ctx.signal` aborts): a
   * persistent transient error is treated as the best available signal that the lease may have REALLY
   * expired via TTL — the worker can't know for certain, so this is the best approximation. Default 3. The consecutive counter is
   * reset by any SUCCESSFUL renew (a single hiccup never PRODUCES a lost lease — current behavior, see tests).
   */
  maxRenewFailures?: number;
  /**
   * How long one attempt may hold its job (default: no limit). When it is up the handler's `ctx.signal`
   * aborts (`timeout`); a handler that stops on it has failed this attempt — retried, dead-lettered at
   * `maxAttempts`. The lease is kept until the handler returns: a handler that ignores its signal still
   * holds the job (nothing runs it beside itself).
   */
  maxHoldMs?: number;
  /**
   * Called with a handler's error that counts as a failed attempt — not for a job this process released
   * (a drain, a lost liveness session), one whose run was executing elsewhere, or one cancelled while it ran.
   * Without it, a job that fails for good is logged once (`console.error`), with its run and the error's code.
   */
  onError?: (err: unknown, jobId: string) => void;
  /**
   * The wait before the next attempt of a failed job, in ms: a number, or `(attempt, err) => ms` where
   * `attempt` is the number of attempts so far (1 after the first failure). Default 0 (the next
   * poll). The worker records the resulting time in the job's row (its due time), so every worker in the
   * fleet honours it, across restarts. `retryDelayMs: (n) => 1000 * 2 ** (n - 1)` is exponential backoff.
   */
  retryDelayMs?: number | ((attempt: number, err: unknown) => number);
  /**
   * How many jobs this worker runs at once after `start()` (default 1). Each slot is its own poll loop,
   * so a slot takes the next job as soon as its own finishes. Two slots never run one job: each job is
   * taken under its lease. `runOnce`/`drain` are unaffected (one job per call).
   */
  concurrency?: number;
  /**
   * At most this many jobs of a type run at once, across EVERY worker on this storage — e.g.
   * `{ 'send-email': 2 }`. Enforced with that many slots in the store (`job_type_slots`), each held by a
   * job's lease: renewed by the heartbeat and freed with the lease when a worker dies, so a crash never leaks a slot.
   * A job that finds no free slot is skipped until one frees. Give every worker the same number: a
   * worker with a smaller one uses only the first slots, a worker with a larger one uses more.
   */
  typeConcurrency?: Record<string, number>;
}

export interface JobStatus extends JobOwner {
  id: string;
  type: string;
  /**
   * `in-doubt`: the job reached `maxAttempts` with its last attempt never reporting (its process stopped
   * or was cut off while the handler ran) — whether it ran is unknown, so it is not called failed. Like a
   * dead letter it is not started again (`retryJob` retries it); a late report of its handler makes it `done`.
   * `running`: a worker holds it now. `moved`: `moveJob` gave it to an owner (the owned copy is the job now).
   */
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'in-doubt' | 'moved';
  /**
   * Attempts STARTED, counted as each begins: a job done on its first try shows 1, and an attempt the
   * process died in counts. A dead letter shows `maxAttempts`.
   */
  attempts: number;
  /** A pending job that may not run yet (its `runAt`, or its retry delay): the earliest time it may. */
  notBefore?: number;
}

/**
 * Phase 8 (audit finding: unbounded accumulation): if `maxDepth` is given — if the organization's queue depth
 * before insertion (its LIVE jobs: waiting, pending or running) has reached/exceeded `maxDepth`, throws.
 */
export class QueueDepthExceededError extends Error {
  constructor(
    message: string,
    public readonly detail: { type: string; depth: number; maxDepth: number },
  ) {
    super(message);
    this.name = 'QueueDepthExceededError';
  }
}


export interface Worker {
  /** Claims and runs one pending job. Returns true if a job was processed. */
  runOnce(): Promise<boolean>;
  /** Calls runOnce until no pending jobs remain. Returns the number of jobs processed. */
  drain(): Promise<number>;
  start(): void;
  /** Takes nothing new. The job a call holds finishes on its own; `close()` waits for it. */
  stop(): void;
  /**
   * Stops, then resolves once every job this worker holds has settled (`runOnce` from its loops or from
   * a caller). Before this, closing returned at once: the application closed the store, the process lock
   * went with it, and another worker took the job and ran the handler a second time (audit C2).
   */
  close(): Promise<void>;
}

export function createWorker(
  storageArg: Storage,
  handlers: Record<string, JobHandler>,
  opts: QueueWorkerOptions = {},
): Worker {
  refuseUnknownNames('createWorker', opts, CREATE_WORKER_OPTS_NAMES);
  const storage = storageOf(storageArg, 'createWorker');
  requireCapability(storage, 'work');
  const work = storage.work!;
  const runs: RunJournal = storage.runs;
  const owner = opts.owner ?? `w-${Math.random().toString(36).slice(2, 8)}`;
  const ttlMs = opts.ttlMs ?? 30_000;
  const maxAttempts = opts.maxAttempts ?? 5;
  const pollMs = opts.pollMs ?? 200;
  const backoffOn = opts.backoff ?? true;
  const maxPollMs = opts.maxPollMs ?? pollMs * 32;
  const maxRenewFailures = opts.maxRenewFailures ?? 3;
  const concurrency = opts.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new TypeError(`@gnldev/queue: concurrency must be a positive integer, got ${String(opts.concurrency)}`);
  }
  for (const [type, n] of Object.entries(opts.typeConcurrency ?? {})) {
    if (!Number.isInteger(n) || n < 1) {
      throw new TypeError(`@gnldev/queue: typeConcurrency['${type}'] must be a positive integer, got ${String(n)}`);
    }
  }
  // Who answers "is the worker holding this job alive?" — the same answer every holder stamp in this
  // process gets (process-liveness.ts). Refused up front when nothing can give it.
  if (!opts.liveness && !processLiveness() && typeof storage.processLiveness !== 'function' && !isProcessLocal(runs)) {
    throw new LivenessRequiredError();
  }
  const journal = toJournal(runs);
  const q: QueueStoreOps = queueOf(work, 'createWorker');
  let livenessReady: Promise<ProcessLiveness | undefined> | undefined;
  const liveness = (): Promise<ProcessLiveness | undefined> => {
    // The store's liveness in this process — the same one its run executor stamps the store with
    // (@gnldev/durable storeLiveness: one per store, so a process on two databases is alive in each).
    livenessReady ??= storeLiveness(journal, {
      ...(opts.liveness ? { given: opts.liveness } : {}),
      own: () => storage.processLiveness?.(),
    });
    // A failed construction (a pool that does not say where it connects) is not kept: the next call says it again.
    livenessReady.catch(() => { livenessReady = undefined; });
    return livenessReady;
  };
  /** A liveness that can judge other processes (not the in-memory one, which knows only its own ids). */
  const judging = (live: ProcessLiveness | undefined): ProcessLiveness | undefined => (live && !live.processOnly ? live : undefined);
  // This worker's presence (`queue_workers`): announced while it polls, at most every ttlMs/3.
  let announcedAt = -Infinity;
  let announcing = false;
  let stopped = false;
  async function announce(): Promise<void> {
    if (stopped || announcing || performance.now() - announcedAt < ttlMs / 3) return;
    announcing = true;
    try {
      await q.announceWorker({ owner, ttlMs, packageVersion: PACKAGE_VERSION });
      announcedAt = performance.now();
      // Stopped while this was written (a poll already under way when stop() ran): taken back.
      if (stopped) await q.removeWorker({ owner });
    } catch {
      // Advisory: a failed announcement only risks a "no worker" warning, never a job.
    } finally {
      announcing = false;
    }
  }
  const retryDelay = (attempt: number, err: unknown): number => {
    let ms: number;
    try {
      ms = typeof opts.retryDelayMs === 'function' ? opts.retryDelayMs(attempt, err) : (opts.retryDelayMs ?? 0);
    } catch (e) {
      // A throwing delay function must not keep the attempt from being counted (that would retry forever).
      console.warn('[queue] retryDelayMs threw; retrying without a delay:', e);
      return 0;
    }
    return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
  };

  // The jobs this worker holds — every `runOnce`, whoever called it. One set: `close()` waits for it.
  // Each is a held unit of its own (`holdWhile`): what it runs — a handler — runs as part of it, so a
  // close from inside a handler waits for every other one, not for itself (R2-7).
  const held = new Set<Promise<boolean>>();
  function runOnce(): Promise<boolean> {
    const p = holdWhile(runOnceHeld);
    held.add(p);
    void p.finally(() => held.delete(p)).catch(() => {});
    return p;
  }
  /**
   * THE RECLAIM PASS (the store's "reclaim a job lease"): the leases of holders that are gone — expired, or held by a
   * process the liveness judges dead — freed, their jobs put back by THE ORDER, or `in-doubt` at `maxAttempts`.
   * One at a time per worker: a poll that finds one under way does not start another.
   * A pass that fails reclaims nothing this time, and says so (`console.warn`, naming the cause) once per run
   * of failing passes: a holder whose job is never taken over is never a silent one.
   */
  let reclaiming: Promise<number> | undefined;
  let reclaimFailing = false;
  function reclaim(): Promise<number> {
    reclaiming ??= (async () => {
      const live = judging(await liveness());
      const r = await q.reclaimJobs({
        maxAttempts, backoffMs: 0,
        ...(live ? { isDead: async (p: string) => (await judgeAlive(live, p)) === false } : {}),
      });
      reclaimFailing = false;
      return r.putBack.length + r.inDoubt.length + r.freed.length;
    })()
      .catch((err: unknown) => {
        if (!reclaimFailing) {
          reclaimFailing = true;
          console.warn(`[queue] worker ${owner}: the reclaim pass failed, so no lease of a gone holder was taken back this time (said once until a pass succeeds):`, err);
        }
        return 0;
      })
      .finally(() => { reclaiming = undefined; });
    return reclaiming;
  }
  /** This worker's place in the due lanes (THE LANE CURSOR): where its next take starts. */
  let cursor: LaneCursor | undefined;
  async function runOnceHeld(): Promise<boolean> {
    const live = await liveness();
    await announce();
    // Asked alongside the take, not before it: a holder being judged (a process gone, its grace running)
    // does not keep this poll from the next job. Awaited when nothing is taken, so what it let go is taken.
    const reclaimed = reclaim();
    for (let asked = false; ;) {
      // GRACEFUL DRAIN (@gnldev/durable drainProcess): a process shutting down takes no new job — the
      // same boundary rule as a run's next step. Asked before the take, so a leaving process holds no lease.
      if (isDraining()) return false;
      const proc = judging(live);
      const got = await q.takeJob({
        owner, leaseMs: ttlMs, ...(proc ? { processId: proc.id } : {}),
        ...(opts.typeConcurrency ? { limits: opts.typeConcurrency } : {}), ...(cursor ? { cursor } : {}),
      });
      cursor = got.cursor;
      // A job whose own run can never run: ended by the take, reported once.
      for (const e of got.ended) {
        const id = idOfKey(e);
        const why = new Error(`@gnldev/queue: job ${id} was ended ${e.reason === 'run_swept' ? 'failed: its run was swept' : e.reason === 'run_erased' ? 'cancelled: its run was erased' : 'cancelled: its run was canceled'}, so no attempt can run it`);
        if (opts.onError) opts.onError(why, id);
        else if (e.reason === 'run_swept') console.error(why.message);
      }
      if (!got.job) {
        if (asked || (await reclaimed) === 0) return false;
        asked = true;
        continue;
      }
      return runTaken(got.job, live);
    }
  }
  /** One job this worker took (its lease and its kind's slot are held): the handler under the lease, then its ending. */
  async function runTaken(job: TakenJob, live: ProcessLiveness | undefined): Promise<boolean> {
    const id = idOfKey(job);
    const runId = job.runId;
    const end = (ending: JobEnding): Promise<EndJobAnswer> =>
      q.endJob({ orgId: job.orgId, ownerKey: job.ownerKey, jobId: job.jobId, runId, kind: job.kind, token: job.token, ending });
    // A process that cannot prove it still holds its own liveness (its session is gone — a partition) may already be
    // judged dead elsewhere, its job taken: it starts nothing, and gives the job back (no attempt spent).
    if (live && !live.processOnly && !(await live.confirm())) {
      await end({ kind: 'release' }).catch(() => undefined);
      return false;
    }
    // The ceiling: a job that has started `maxAttempts` attempts starts none again (a worker with a lower
    // `maxAttempts` than the one that put it back). Its last attempt never reported: its outcome is unknown.
    if (job.attempts > maxAttempts) {
      await end({ kind: 'fail', error: `the job's last attempt did not report in ${job.attempts - 1} attempts (its process stopped or was cut off while it ran) — its outcome is unknown` }).catch(() => undefined);
      return true;
    }
    const handler = handlers[job.kind];
    if (!handler) {
      await end({ kind: 'fail', error: `no handler: ${job.kind}` });
      return true;
    }
    const orgId = job.orgId !== '' ? job.orgId : undefined;
    const scoped = orgId !== undefined ? withOrgStorage(storage, orgId) : storage;
    // THE RIGHT TO RUN THE JOB (@gnldev/durable executionGrant): the handler's `ctx.signal`. A lease renewal that
    // answers `lost` (another worker holds the job now) or `done` (a late report settled it), or throws maxRenewFailures
    // times in a row, revokes it as `lease-lost`; a cancel (the renewal answers `cancelled`) as `canceled`; maxHoldMs as `timeout`.
    const grant = executionGrant(`@gnldev/queue: job ${id}`, { unheededAfterMs: ttlMs, unheeded: UNHEEDED, ...(opts.maxHoldMs !== undefined ? { maxHoldMs: opts.maxHoldMs } : {}) });
    if (opts.heartbeat ?? true) {
      grant.keep(async () => {
        const r = await q.renewJobLease({ orgId: job.orgId, ownerKey: job.ownerKey, jobId: job.jobId, runId, token: job.token, leaseMs: ttlMs });
        if (r === 'cancelled') grant.revoke('canceled', `@gnldev/queue: job ${id} was cancelled`);
        // A late report of an earlier attempt made the job `done` (a fact, `reportDone`): it ran, so this holder's
        // right to run it ends — its body must not commit a second effect. Its own report then finds the job done.
        if (r === 'done') grant.revoke('lease-lost', `@gnldev/queue: job ${id} is done (an earlier attempt's handler finished) — stopped`);
        return r !== 'lost';
      }, {
        everyMs: ttlMs / 3,
        maxFailures: maxRenewFailures,
        onTransient: (err, n) => console.warn(`[queue] renew transient error (job ${id}, ${n}x in a row), next tick will retry:`, err),
      });
    }
    // THE JOB IN HAND, from here to its ending (@gnldev/durable `holdWhile`): a drain waits for it whoever called
    // runOnce, and `gnl pending` lists it. The handler runs as part of it (R2-7).
    return await holdWhile(() => hearRunFailures(async (): Promise<boolean> => {
      try {
        const caller = job.caller;
        // ADR-0002 5a: the job's run belongs to the job's recorded owner WITHOUT the handler passing it. The take
        // gave the run its birth as that owner; a handler that starts `runId` as anyone else is refused by the
        // engine's own admission. A run retention swept is not born again: the handler is told by its own `ctx.run`.
        try { await claimRunOwner(toJournal(scoped.runs), runId, caller, composerMark(runId)); } catch (e) { if (attemptEndOf(e, runId) !== 'swept') throw e; }
        const followUp = (o: EnqueueOptions = {}): EnqueueOptions => {
          if (o.caller !== undefined) return o;
          const base = ownerOptionsOfTaken(job);
          if (o.resourceId !== undefined) delete base.caller;
          else if (base.caller && o.orgId !== undefined) base.caller = staff(o.orgId);
          return { ...base, ...o };
        };
        await handler(job.payload, {
          journal: scoped.runs, jobId: id, runId, storage: scoped, caller,
          ...(orgId !== undefined ? { orgId } : {}),
          // A run that waits on a call's OUTCOME question (OutcomeUnknownError) is handed back like a run
          // suspended on an approval — a result, not a throw — so the handler returns and the job ends its
          // delivery the same way (no failed attempt, no retry spent).
          // A CANCELED JOB STARTS NOTHING MORE: told so already (`signal`), a later `ctx.run` of the handler is refused as its canceled run
          // is, before a recorded step could start its tool.
          run: (args) => (grant.revoked === 'canceled' ? Promise.reject(new RunCanceledError(runId, 'its job was canceled')) : runDurable({
            ...args,
            abortSignal: args.abortSignal ? AbortSignal.any([args.abortSignal, grant.signal]) : grant.signal,
            journal: toJournal(scoped.runs), runId, caller,
            // The queue composed `job:<id>`: the run's own birth carries the composer's mark, so a swept id is refused there.
            ...composerMark(runId),
          })).catch((e: unknown) => {
            if (attemptEndOf(e, runId) !== 'waits') throw e;
            const d = ((e as { detail?: unknown }).detail ?? {}) as { key?: unknown; toolCallId?: unknown; toolName?: unknown; attempts?: unknown; person?: unknown };
            const outcomeUnknown: NonNullable<DurableResult['outcomeUnknown']> = {
              message: String((e as Error).message),
              ...(typeof d.key === 'string' ? { key: d.key } : {}),
              ...(typeof d.toolCallId === 'string' ? { toolCallId: d.toolCallId } : {}),
              ...(typeof d.toolName === 'string' ? { toolName: d.toolName } : {}),
              ...(typeof d.attempts === 'number' ? { attempts: d.attempts } : {}),
              ...(d.person === true ? { person: true as const } : {}),
            };
            const interrupts = [{
              toolCallId: outcomeUnknown.toolCallId ?? '', toolName: outcomeUnknown.toolName ?? '', args: undefined,
              reason: outcomeUnknown.message, ...(outcomeUnknown.key !== undefined ? { outcome: { key: outcomeUnknown.key } } : {}),
            }];
            return { text: '', steps: [], content: [], toolCalls: [], toolResults: [], interrupts, outcomeUnknown } as unknown as DurableResult;
          }),
          enqueue: (type, payload, o) => enqueue(work, type, payload, followUp(o)),
          signal: grant.signal,
        });
        // The handler returned: it ran. `done` is a FACT (K5), written whoever holds the job now.
        await reportDone(id, end);
      } catch (err) {
        // NOT AN ATTEMPT (@gnldev/durable `attemptEndOf`, the one answer the scheduler gives too): this process
        // released the job — it drains, or cannot judge other processes right now — or the job's run is executing
        // elsewhere. The attempt counted at the take is given back (`release`; `defer`: a new place a third of the
        // lease ahead) and the job stays due for another process (or this one, later). Not reported to onError: the
        // job did not fail — except a store that is not upgraded (below).
        // A STORE'S UPGRADE REFUSAL is released only when the worker's OWN store refuses too (ruling S2): its format check
        // is asked. When it serves, the refusal came from another store the handler wrote to: an ordinary failed attempt.
        // When it cannot be asked, no attempt is spent.
        let ending = attemptEndOf(err, runId);
        const upgradeRefused = ending === 'attempt' && isStoreUpgradeRefusal(err) && (await ownStoreFormatOf(work, 'createWorker')).answer !== 'serves';
        if (upgradeRefused) ending = 'released';
        // A run the handler drove waits on a person's answer to a call's outcome question: the job ends its delivery
        // as one whose run waits on an approval does (the handler returned) — not a failed attempt.
        if (ending === 'waits') {
          await reportDone(id, end);
          return true;
        }
        if (ending === 'released' || ending === 'deferred') {
          await end(ending === 'deferred' ? { kind: 'defer', leaseMs: ttlMs } : { kind: 'release' }).catch(() => undefined);
          if (upgradeRefused) opts.onError?.(err, id);
          return false;
        }
        // ITS OWN RUN WAS CANCELED OR DELETED: refused at its entry, or stopped while it ran. No attempt can run it again,
        // so none is left to spend: the job ends here `cancelled` (no retry, no dead letter), reported once.
        if (ending === 'erased' || ending === 'canceled') {
          await end({ kind: 'cancel', error: errorTextOf(err) }).catch(() => undefined);
          opts.onError?.(err, id);
          return true;
        }
        // A failed attempt: retried by THE ORDER with its delay, or a dead letter at `maxAttempts`. A job ended while
        // it ran — cancelled, or settled by a late report — is not a failed attempt (`kept`): not reported.
        const n = job.attempts; // this attempt was counted when it was taken
        const a = await end(n < maxAttempts ? { kind: 'retry', backoffMs: retryDelay(n, err) } : { kind: 'fail', error: errorTextOf(err) });
        if (a !== 'kept') {
          if (opts.onError) opts.onError(err, id);
          else if (n >= maxAttempts) {
            // NOBODY IS TOLD OTHERWISE: the job's last failure, once. The run it names is the one the handler's error came from
            // (an agent's run the job drove), else the job's own.
            const at = (err as { runId?: unknown } | null | undefined)?.runId;
            const code = endAnswerOf(err)?.code ?? (err as { code?: unknown } | null | undefined)?.code;
            console.error(`@gnldev/queue: job ${id} (${job.kind}) FAILED after ${n} attempt(s) and will not run again until retryJob() (run ${typeof at === 'string' ? at : runId}${typeof code === 'string' ? `, ${code}` : ''}); give the worker \`onError\` to handle failures yourself:`, err);
          }
        }
        // swallowed: the worker loop continues; the job (unless a dead letter) retries on a later take → crash-resume.
      } finally {
        await grant.dispose();
      }
      return true; // one job was processed (success or retry)
    }), {
      journal: toJournal(scoped.runs),
      name: runId, what: `job '${job.kind}' is running`,
    });
  }

  async function drain(): Promise<number> {
    let n = 0;
    // Until a take finds nothing due: every job ends within `maxAttempts` attempts, and one waiting for its retry
    // delay is not due.
    while (await runOnce()) n++;
    return n;
  }

  // The tick/backoff loop lives in @gnldev/durable's shared createPollLoop: if runOnce() does NOT CLAIM a job (false)
  // the interval grows ×2 while backoffOn (cap maxPollMs); resets to pollMs once a job is claimed.
  // `concurrency` = that many independent loops over the same `runOnce`.
  const loops = Array.from({ length: concurrency }, () => createPollLoop(runOnce, { pollMs, backoff: backoffOn, maxPollMs }));

  let presenceTimer: ReturnType<typeof setInterval> | undefined;
  return {
    runOnce,
    drain,
    start: () => {
      stopped = false;
      for (const l of loops) l.start();
      if (presenceTimer) return;
      // Announced on its own clock too: a backed-off poll loop may tick less often than ttlMs/3.
      void announce();
      presenceTimer = setInterval(() => { void announce(); }, Math.max(1, Math.floor(ttlMs / 3)));
      (presenceTimer as { unref?: () => void }).unref?.();
    },
    stop: () => {
      stopped = true;
      for (const l of loops) l.stop();
      if (presenceTimer) clearInterval(presenceTimer);
      presenceTimer = undefined;
      announcedAt = -Infinity;
      void q.removeWorker({ owner }).catch(() => {});
    },
    close: async () => {
      stopped = true;
      for (const l of loops) l.stop();
      if (presenceTimer) clearInterval(presenceTimer);
      presenceTimer = undefined;
      // Every job this worker holds except the one the caller runs inside: a job closing its own worker
      // would otherwise wait for itself, and neither would ever settle (R2-7).
      await settledExceptOwn(() => held);
      // A reclaim a poll started runs on its own (see `runOnceHeld`): done before the store may be closed.
      await reclaiming;
      announcedAt = -Infinity;
      await q.removeWorker({ owner }).catch(() => {});
    },
  };
}

/**
 * A handler that returned: the job is `done` — a fact, not this worker's account of itself (the same rule as a late
 * tool success in @gnldev/durable): written even when another worker holds the job now. A worker back from a
 * partition finds its connections gone: the first statements fail while the pool reconnects. Tried a few times.
 */
async function reportDone(id: string, end: (e: JobEnding) => Promise<EndJobAnswer>): Promise<void> {
  for (let round = 0; round < 5; round++) {
    try {
      const a = await end({ kind: 'done' });
      if (a === 'written' && round > 0) console.warn(`[queue] job ${id} finished; its report was written on try ${round + 1}`);
      return;
    } catch (err) {
      if (round === 4) console.warn(`[queue] job ${id} finished, and that could not be recorded:`, err);
      else await new Promise((r) => setTimeout(r, 200 * (round + 1)));
    }
  }
}

// ─── A queue: enqueue, and the worker that runs it here ─────────────────────────────────────────

export interface QueueOptions extends QueueWorkerOptions {
  /**
   * Run the jobs in this process (default `true`): a worker over `handlers` starts with the queue. `false`
   * for an application whose workers run elsewhere (`createWorker(storage, handlers).start()`); its jobs
   * wait for them, and a job still waiting with no live worker on the store is reported.
   */
  worker?: boolean;
}

export interface Queue {
  /** `enqueue(storage.work, type, payload, options)`. */
  enqueue(type: string, payload: unknown, options?: EnqueueOptions): Promise<string>;
  /** `enqueueMany(storage.work, jobs)`. */
  enqueueMany(jobs: readonly EnqueueManyJob[]): Promise<string[]>;
  /** The worker running here; absent with `worker: false`. */
  readonly worker?: Worker;
  /** Stops the worker running here (the job it holds finishes; nothing new is taken). */
  close(): Promise<void>;
}

/**
 * The queue of an application: where it enqueues, and — unless `worker: false` — the worker that runs
 * the jobs, started in this process. One call instead of two that had to be remembered together: an
 * application that enqueued and started no worker anywhere had its jobs wait forever without a word.
 */
export function createQueue(storageArg: Storage, handlers: Record<string, JobHandler>, opts: QueueOptions = {}): Queue {
  refuseUnknownNames('createQueue', opts, CREATE_QUEUE_OPTS_NAMES);
  const { worker: runHere = true, ...rest } = opts;
  const workerOpts: QueueWorkerOptions = { ...rest, owner: rest.owner ?? `w-${Math.random().toString(36).slice(2, 8)}` };
  const storage = storageOf(storageArg, 'createQueue');
  requireCapability(storage, 'work');
  const work = storage.work!;
  const worker = runHere ? createWorker(storage, handlers, workerOpts) : undefined;
  worker?.start();
  return {
    enqueue: (type, payload, options) => enqueue(work, type, payload, options),
    enqueueMany: (jobs) => enqueueMany(work, jobs),
    ...(worker ? { worker } : {}),
    close: async () => { await worker?.close(); },
  };
}

// ─── Upgrades and erasure ──────────────────────────────────────────────────────────────────────

/**
 * The queue's step of the upgrade from 0.18, `legacy-jobs`, for the store it is registered on:
 * `registerUpgradeSteps(storage, [queueUpgrade])`. The 0.18 jobs (their lanes, markers and ready set) are moved into
 * the store's `jobs` and `job_lanes`, a live job's run held; a 0.16 log still holding jobs is refused there, naming
 * 0.18's `gnl upgrade --only queue/lanes`. The store's upgrade runs the step in its place; pending/plan/run only report
 * and run it.
 */
export const queueUpgrade: UpgradeStepFactory = (storage): UpgradeStep[] => {
  const name = 'legacy-jobs';
  const rowOf = async (o: { dryRun?: boolean; only?: string[] }) => (await storage.upgrade!(o)).steps.find((s) => s.name === name);
  return [{
    name,
    description: "moves the queue's jobs and lanes into the store's tables (a live job's run held)",
    pending: async () => (await rowOf({ dryRun: true }))?.pending === true,
    plan: async () => ({ pending: (await rowOf({ dryRun: true }))?.pending === true }),
    run: async () => (await rowOf({ only: [name] }))?.detail ?? {},
  }];
};

/**
 * Give an existing SYSTEM job (an id written before jobs had owners) to an owner, without doubling it.
 *
 * `enqueue` stores an owned job under `ownedName(id, owner)`, so after an upgrade the same caller
 * re-enqueuing `weekly-report` with `{ orgId }` adds a SECOND job next to the old one, and both run.
 * This moves it instead: the owned job takes the old one's state (a finished job stays finished, a
 * dead letter stays dead), and a live old one becomes `moved`. Run it once per id during the upgrade,
 * with the workers stopped; afterwards the post-upgrade `enqueue` is idempotent with it.
 * A job that had started keeps no progress: its run was `job:<old id>`, the moved job's is new.
 *
 * Returns the owned id, or `null` when there is no such job. Refuses an id that already has an owner.
 */
export async function moveJob(workArg: WorkStore, fromId: string, to: Omit<EnqueueOptions, 'id' | 'maxDepth'>): Promise<string | null> {
  refuseUnknownNames('moveJob', to, MOVE_JOB_TO_NAMES);
  portOf(workArg, 'work', 'moveJob');
  const from = ownerOfName(fromId);
  if (from.resourceId !== undefined || from.orgId !== undefined) {
    throw new TypeError(`@gnldev/queue: moveJob('${fromId}') — that job already has an owner; only a system job is moved.`);
  }
  const owner = jobOwnerOf(to);
  if (owner.resourceId === undefined && owner.orgId === undefined) {
    throw new TypeError('@gnldev/queue: moveJob needs an owner to move the job to (`caller`, `resourceId` or `orgId`).');
  }
  if (owner.orgId !== undefined) orgPrefix(owner.orgId);
  const runAt = to.runAt instanceof Date ? to.runAt.getTime() : to.runAt;
  if (runAt !== undefined && !Number.isFinite(runAt)) {
    throw new TypeError(`@gnldev/queue: invalid runAt '${String(to.runAt)}' — an epoch-ms number or a valid Date`);
  }
  const moved = await queueOf(workArg, 'moveJob').moveJob({
    jobId: fromId,
    to: {
      ...(owner.orgId !== undefined ? { orgId: owner.orgId } : {}), ...(owner.resourceId !== undefined ? { ownerKey: owner.resourceId } : {}),
      ownerKind: owner.resourceId !== undefined ? 'user' : owner.ownerKind === 'staff' ? 'staff' : 'unknown',
      ...(runAt !== undefined && runAt > 0 ? { runAt } : {}),
    },
  });
  if (moved === null) return null;
  return ownedName(moved, { ...(owner.resourceId !== undefined ? { resourceId: owner.resourceId } : {}), ...(owner.orgId !== undefined ? { orgId: owner.orgId } : {}) });
}

/** What `eraseSubject` and `purgeOrganization` (in `@gnldev/durable`) call to erase a person's, or a whole organization's, share of a package. */
export interface SubjectEraser {
  name: string;
  erase(owner: { resourceId: string; orgId?: string }): Promise<number>;
  eraseOrganization?(orgId: string): Promise<number>;
}

/**
 * Erase one person's jobs (the store's "erase a person's jobs": the jobs whose person she is, in the organization),
 * or a whole organization's (its "purge an organization's jobs"), with the shadows of the processes holding them
 * (@gnldev/durable `holdWhile`, the store's `host` holds). The jobs' runs are the person's runs, erased with her.
 *
 * Pass it to `eraseSubject({ …, erasers: [jobEraser(storage)] }, id)`, or call `.erase(owner)`. Handed an
 * organization (`{ orgId }`, by `purgeOrganization`), it erases every job owned under it, its members' too.
 */
export function jobEraser(storageArg: Storage): SubjectEraser {
  const storage = storageOf(storageArg, 'jobEraser');
  const eraseOwned = async (owner: { resourceId?: string; orgId?: string }): Promise<number> => {
    requireCapability(storage, 'work');
    const work = storage.work!;
    // An organization's storage of a linked store has a work handle bound to that organization by the store's port:
    // the store lands every call in that organization and refuses another one's `orgId`, so it is accepted. Any other
    // organization-marked work view cannot be confined, and is refused with the remedy.
    const boundTo = orgStorageScopeOf(work) !== undefined && await queuePortIsBound(work, 'jobEraser') ? orgStorageScopeOf(work) : undefined;
    if (boundTo === undefined) assertRootWorkForErasure(work, '@gnldev/queue: jobEraser');
    const q = queueOf(work, 'jobEraser');
    const orgId = owner.orgId ?? boundTo ?? '';
    let n = owner.resourceId !== undefined
      ? await q.eraseSubjectJobs({ orgId, subjectId: owner.resourceId })
      : await q.purgeOrgJobs({ orgId });
    // The shadows of the processes holding these jobs: they name the jobs' runs.
    n += await releaseHostHolds(toJournal(storage.runs), owner.orgId, `job:${ownedPrefix(owner)}`);
    return n;
  };
  return {
    name: 'jobs',
    erase: (owner) => eraseOwned(owner),
    eraseOrganization: (orgId) => eraseOwned({ orgId }),
  };
}


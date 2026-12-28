// The queue domain's rules, the same on every store: THE ORDER's table (a put-back's status, place, due time and
// attempts), the batch digests, the gates of caller-given ids and times, and the defaults of §5.
import { createHash } from 'node:crypto';
import { ownedName } from '../../contract/owned-name.js';
import { StoreValueError } from '../errors.js';
import type { KeyRing } from '../keys.js';
import { gateId } from '../values.js';
import type { BatchItemOutcome, JobEnding, JobOwnerKind, JobStatus, KeepPlace } from './types.js';

/** `:b`, `:c`, `:slot_tries` (§5 THE TAKE; TC14, TC5; CHOSEN BY THE WRITER). */
export const LANES_PER_READ = 100;
export const CANDIDATES = 8;
export const SLOT_TRIES = 3;
/** N of THE ORDER (U3 as changed): a job keeps its place while it has started fewer than N attempts. */
export const KEEP_PLACE_DEFAULT = 3;
/** The batches of the jobs deletions and the finished-jobs sweep. */
export const JOB_BATCH = 500;
/** The batch tombstone sweep's batch (BL19). */
export const BATCH_TOMB_SWEEP = 1000;

export const LIVE: readonly JobStatus[] = ['waiting', 'pending', 'running'];
export const isLive = (s: string): boolean => s === 'waiting' || s === 'pending' || s === 'running';
/** The public status: `waiting` reads `pending` (the one mapping, U12). */
export const publicStatus = (s: JobStatus): JobStatus => (s === 'waiting' ? 'pending' : s);

/** THE ID GATE of §5 LENGTH OF CALLER-CHOSEN IDS: one limit, 191 characters, on every store. */
export const gateQueueId = (field: string, v: unknown): string => gateId(field, v);
export const gateOwnerKey = (v: unknown): string => (v === undefined || v === '' ? '' : gateId('ownerKey', v));
export function gateOwnerKind(v: unknown): JobOwnerKind {
  if (v === 'user' || v === 'staff' || v === 'unknown') return v;
  throw new StoreValueError('ownerKind', `must be 'user', 'staff' or 'unknown', got ${JSON.stringify(v)}`);
}
/** An item key is today's `[A-Za-z0-9_-]+` (`batch.ts:101-104`) within the one limit. */
export function gateItemKey(field: string, v: unknown): string {
  const s = gateId(field, v);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new StoreValueError(field, `must match /^[A-Za-z0-9_-]+$/, got ${JSON.stringify(s.slice(0, 40))}`);
  return s;
}

/** ONE LIMIT ON EVERY STORE (§9g.2 (a)): a caller-given time inside 1000-01-01 .. 9999-12-31 UTC, epoch ms. */
const MIN_MS = Date.UTC(1000, 0, 1);
const MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
export function gateTime(field: string, v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`@gnldev/queue: invalid ${field} '${String(v)}' — an epoch-ms number or a valid Date`);
  if (v < MIN_MS || v > MAX_MS) throw new TypeError(`@gnldev/queue: ${field} ${v} is outside the years 1000-9999 that every store keeps`);
  return Math.trunc(v);
}
export function gateWhole(field: string, v: unknown, min: number, fallback?: number): number {
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${String(v)}`);
  return v;
}

/** A job's run when the caller names none: `job:<the job's owned name>` (today `runIdOfJob`, `queue/src/index.ts:153`). */
export function defaultJobRunId(orgId: string, ownerKey: string, jobId: string): string {
  return `job:${ownedName(jobId, { ...(orgId !== '' ? { orgId } : {}), ...(ownerKey !== '' ? { resourceId: ownerKey } : {}) })}`;
}

/** A time a put-back writes: kept, the store's clock, or the clock plus `ms`. */
export type PutTime = 'kept' | 'now' | { readonly plusMs: number };

/** A put-back's row per THE ORDER's table (§5): status, `order_at`, `due_at`, the attempts' change, `backoff_until`. */
export interface Place {
  readonly status: 'waiting' | 'pending';
  readonly orderAt: PutTime;
  readonly dueAt: PutTime;
  readonly attemptsDelta: 0 | -1;
  /** `backoff_until`: kept, or `now + ms` above zero, else NULL ('null'). */
  readonly backoff: 'kept' | 'null' | { readonly plusMs: number };
}

const keepsPlace = (attempts: number, keep: KeepPlace): boolean => keep === 'never' || attempts < keep;

/** A retry or a reclaim's put-back (`attempts` counted after the take, so including the attempt that failed). */
export function retryPlace(attempts: number, backoffMs: number, keep: KeepPlace): Place {
  const backoff = backoffMs > 0 ? { plusMs: backoffMs } : ('null' as const);
  if (keepsPlace(attempts, keep)) {
    return backoffMs > 0
      ? { status: 'waiting', orderAt: 'kept', dueAt: { plusMs: backoffMs }, attemptsDelta: 0, backoff }
      : { status: 'pending', orderAt: 'kept', dueAt: 'now', attemptsDelta: 0, backoff };
  }
  const at: PutTime = backoffMs > 0 ? { plusMs: backoffMs } : 'now';
  return { status: 'pending', orderAt: at, dueAt: at, attemptsDelta: 0, backoff };
}

/** A holder's put-back: a retry, a release, a defer. */
export function putBackOf(e: Extract<JobEnding, { kind: 'retry' | 'release' | 'defer' }>, attempts: number): Place {
  if (e.kind === 'release') return { status: 'pending', orderAt: 'kept', dueAt: 'kept', attemptsDelta: -1, backoff: 'kept' };
  if (e.kind === 'defer') {
    const at = { plusMs: Math.max(1, Math.floor(e.leaseMs / 3)) };
    return { status: 'pending', orderAt: at, dueAt: at, attemptsDelta: -1, backoff: 'kept' };
  }
  return retryPlace(attempts, Math.max(0, e.backoffMs), e.keepPlace ?? KEEP_PLACE_DEFAULT);
}

/** The column of a put-back's status the lane is lowered to (`order_at` for `pending`, `due_at` for `waiting`). */
export const laneTimeColumn = (status: 'waiting' | 'pending'): 'order_at' | 'due_at' => (status === 'pending' ? 'order_at' : 'due_at');

/** The in-doubt text of the reclaim pass (today `queue/src/index.ts:1421`). */
export const inDoubtText = (attempts: number): string =>
  `the job's last attempt did not report in ${attempts} attempts (its process stopped or was cut off while it ran) — its outcome is unknown`;

// ── batches ─────────────────────────────────────────────────────────────────────────────────────────

export const BATCH_DIGEST_TAG = 'batch';
/** Every outcome a batch item's row takes: one list for the store's gate and the report's summary, complete by its type. */
const OUTCOME_NAMES: Readonly<Record<BatchItemOutcome, true>> = {
  done: true, replayed: true, skipped: true, denied: true, suspended: true, failed: true, 'not-run': true, 'in-doubt': true, canceled: true,
};
export const BATCH_ITEM_OUTCOMES = Object.keys(OUTCOME_NAMES) as readonly BatchItemOutcome[];
const plainBatchDigest = (batchId: string): Buffer => createHash('sha256').update(batchId, 'utf8').digest();
/** Every digest a batch tombstone of this id may carry under `orgId`: the plain one and the keyed one under every key. */
export const batchDigestsOf = (keys: KeyRing, orgId: string, batchId: string): Buffer[] =>
  [plainBatchDigest(batchId), ...keys.digestsUnderEveryKey(BATCH_DIGEST_TAG, orgId, batchId).map((d) => d.digest)];
/** The root scope's keyed digests (an adopting organization's root lookup). */
export const rootBatchDigestsOf = (keys: KeyRing, batchId: string): Buffer[] => keys.digestsUnderEveryKey(BATCH_DIGEST_TAG, '', batchId).map((d) => d.digest);

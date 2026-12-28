// The queue domain's operations (plan A7, §2.2 `store/<domain>/ops.ts`): THE ORGANIZATION FROM THE BOUND PORT, the
// gates of caller-given ids and times (one limit on every store, §9g.2), and the dispatch to the one path (paths.ts).
// The take, the reclaim pass and the worker presence are FLEET-WIDE: they land on the raw store or the root's port,
// never on an organization's (an organization's port is refused, as `landing` refuses a second organization).
import { randomUUID } from 'node:crypto';
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { gateId } from '../values.js';
import type { SidesByRun } from '../cancel/types.js';
import {
  cancelJobPath, endPath, enqueuePath, enqueueManyPath, movePath, passBatchPurgesPath, planBatchPath, purgeBatchPath, reclaimPath, renewPath, reportBatchPath,
  retryPath, takePath, birthItemPath, type EnqueueValues, type FullKey, type QueueEngine,
} from './paths.js';
import { BATCH_ITEM_OUTCOMES, JOB_BATCH, KEEP_PLACE_DEFAULT, defaultJobRunId, gateItemKey, gateOwnerKey, gateOwnerKind, gateQueueId, gateTime, gateWhole } from './rules.js';
import type { EnqueueJobInput, JobEnding, KeepPlace, QueueOps } from './types.js';

export interface QueueImpl {
  readonly engine: QueueEngine;
  sweepJobs(orgId: string, statuses: readonly string[], horizonMs: number, batch: number): Promise<number>;
  eraseSubjectJobs(orgId: string, subjectId: string, batch: number): Promise<number>;
  purgeOrgJobs(orgId: string, batch: number): Promise<number>;
  announceWorker(owner: string, ttlMs: number, version: number): Promise<void>;
  removeWorker(owner: string): Promise<void>;
  anyWorkerLive(): Promise<boolean>;
}

function keepOf(v: unknown): KeepPlace {
  if (v === undefined) return KEEP_PLACE_DEFAULT;
  if (v === 'never') return 'never';
  return gateWhole('keepPlace', v, 0);
}

function endingOf(e: JobEnding): JobEnding {
  switch (e?.kind) {
    case 'done': case 'release': return e;
    case 'retry': return { kind: 'retry', backoffMs: gateWhole('backoffMs', e.backoffMs, 0), keepPlace: keepOf(e.keepPlace) };
    case 'defer': return { kind: 'defer', leaseMs: gateWhole('leaseMs', e.leaseMs, 1) };
    case 'cancel':
    case 'fail':
      if (typeof e.error !== 'string') throw new StoreValueError('ending.error', 'must be the text written for a person');
      if (e.kind === 'cancel') return { kind: 'cancel', error: e.error };
      return { kind: 'fail', error: e.error, ...(e.backoffMs !== undefined ? { backoffMs: gateWhole('backoffMs', e.backoffMs, 0) } : {}) };
    default: throw new StoreValueError('ending', `must be done, retry, fail, cancel, release or defer, got ${JSON.stringify((e as { kind?: unknown })?.kind)}`);
  }
}

function sidesOf(s: SidesByRun | undefined): SidesByRun {
  if (s === undefined) return {};
  if (s === null || typeof s !== 'object') throw new StoreValueError('sides', 'must map run ids to their calls\' side rows');
  return Object.fromEntries(Object.entries(s).map(([runId, byCall]) => [gateId('sides', runId), byCall]));
}

/** One job's enqueue values, gated (enqueue and enqueueJobs). */
function enqueueValues(i: Omit<EnqueueJobInput, 'via' | 'orgId'>, orgId: string): EnqueueValues {
  const ownerKey = gateOwnerKey(i.ownerKey);
  const jobId = i.jobId === undefined ? randomUUID() : gateQueueId('jobId', i.jobId);
  const kind = gateQueueId('kind', i.kind);
  const ownerKind = gateOwnerKind(i.ownerKind);
  if (ownerKind === 'user' && ownerKey === '') throw new StoreValueError('ownerKey', 'is required for a user\'s job');
  return {
    orgId, ownerKey, jobId, ownerKind, kind, payload: i.payload, payloadFp: i.payloadFp ?? null,
    runId: i.runId === undefined ? gateId('runId', defaultJobRunId(orgId, ownerKey, jobId)) : gateId('runId', i.runId),
    runAtMs: i.runAt === undefined ? null : gateTime('runAt', i.runAt),
    ...(i.maxDepth !== undefined ? { maxDepth: gateWhole('maxDepth', i.maxDepth, 0) } : {}),
  };
}

export function queueOps(store: () => Store, impl: QueueImpl): Omit<QueueOps, keyof import('./work.js').WorkOps> {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);
  /** A fleet-wide operation: the raw store or the root's port. */
  const fleet = (i: { via?: unknown } | undefined, where: string) => { landing(store(), { ...(i?.via !== undefined ? { via: i.via } : {}), orgId: '' }, where, true); };
  const e = impl.engine;
  const keyOf = (orgId: string, i: { ownerKey?: string; jobId: string }): FullKey => ({ orgId, ownerKey: gateOwnerKey(i.ownerKey), jobId: gateQueueId('jobId', i.jobId) });
  return {
    async enqueueJob(i) {
      return enqueuePath(e, enqueueValues(i, at(i, 'enqueueJob').orgId));
    },
    async enqueueJobs(i) {
      if (!Array.isArray(i?.jobs)) throw new StoreValueError('jobs', 'must be an array of jobs');
      const vs = i.jobs.map((j) => enqueueValues(j, at({ ...(i.via !== undefined ? { via: i.via } : {}), ...(j.orgId !== undefined ? { orgId: j.orgId } : {}) }, 'enqueueJobs').orgId));
      return enqueueManyPath(e, vs);
    },
    async retryJob(i) {
      const { orgId } = at(i, 'retryJob');
      return retryPath(e, keyOf(orgId, i), { ...(i.maxDepth !== undefined ? { maxDepth: gateWhole('maxDepth', i.maxDepth, 0) } : {}), newRun: i.newRun === true });
    },
    async moveJob(i) {
      fleet(i, 'moveJob');
      const orgId = i.to.orgId === undefined || i.to.orgId === '' ? '' : gateId('to.orgId', i.to.orgId);
      return movePath(e, gateQueueId('jobId', i.jobId), {
        orgId, ownerKey: gateOwnerKey(i.to.ownerKey), ownerKind: gateOwnerKind(i.to.ownerKind), runAtMs: i.to.runAt === undefined ? null : gateTime('to.runAt', i.to.runAt),
      });
    },
    async takeJob(i) {
      fleet(i, 'takeJob');
      const limits: Record<string, number> = {};
      for (const [k, n] of Object.entries(i.limits ?? {})) limits[gateQueueId('limits', k)] = gateWhole(`limits['${k}']`, n, 1);
      return takePath(e, {
        owner: gateId('owner', i.owner), ...(i.processId !== undefined ? { processId: gateId('processId', i.processId) } : {}),
        ...(i.holdId !== undefined ? { holdId: gateId('holdId', i.holdId) } : {}), leaseMs: gateWhole('leaseMs', i.leaseMs, 1), limits,
        ...(i.cursor ? { cursor: i.cursor } : {}),
        lanesPerRead: gateWhole('lanesPerRead', i.lanesPerRead, 1, 100), candidates: gateWhole('candidates', i.candidates, 1, 8), slotTries: gateWhole('slotTries', i.slotTries, 1, 3),
      });
    },
    async endJob(i) {
      const { orgId } = at(i, 'endJob');
      return endPath(e, keyOf(orgId, i), gateId('runId', i.runId), gateQueueId('kind', i.kind), gateId('token', i.token), endingOf(i.ending));
    },
    async renewJobLease(i) {
      const { orgId } = at(i, 'renewJobLease');
      return renewPath(e, keyOf(orgId, i), gateId('runId', i.runId), gateId('token', i.token), gateWhole('leaseMs', i.leaseMs, 1));
    },
    async reclaimJobs(i) {
      fleet(i, 'reclaimJobs');
      return reclaimPath(e, {
        maxAttempts: gateWhole('maxAttempts', i.maxAttempts, 1), keepPlace: keepOf(i.keepPlace), backoffMs: gateWhole('backoffMs', i.backoffMs, 0),
        ...(i.isDead ? { isDead: i.isDead } : {}), limit: gateWhole('limit', i.limit, 1, 1000),
      });
    },
    async cancelJob(i) {
      const { orgId } = at(i, 'cancelJob');
      return cancelJobPath(e, keyOf(orgId, i));
    },
    async sweepJobs(i) {
      const { orgId } = at(i, 'sweepJobs');
      const batch = gateWhole('batchSize', i.batchSize, 1, JOB_BATCH);
      let n = 0;
      if (i.doneHorizonMs !== undefined) n += await impl.sweepJobs(orgId, ['done', 'cancelled', 'moved'], gateWhole('doneHorizonMs', i.doneHorizonMs, 0), batch);
      if (i.deadHorizonMs !== undefined) n += await impl.sweepJobs(orgId, ['failed', 'in-doubt'], gateWhole('deadHorizonMs', i.deadHorizonMs, 0), batch);
      return n;
    },
    async eraseSubjectJobs(i) {
      const { orgId } = at(i, 'eraseSubjectJobs');
      return impl.eraseSubjectJobs(orgId, gateId('subjectId', i.subjectId), gateWhole('batchSize', i.batchSize, 1, JOB_BATCH));
    },
    async purgeOrgJobs(i) {
      const { orgId } = at(i, 'purgeOrgJobs');
      return impl.purgeOrgJobs(orgId, gateWhole('batchSize', i.batchSize, 1, JOB_BATCH));
    },
    async announceWorker(i) {
      fleet(i, 'announceWorker');
      return impl.announceWorker(gateId('owner', i.owner), gateWhole('ttlMs', i.ttlMs, 1), gateWhole('packageVersion', i.packageVersion, 0));
    },
    async removeWorker(i) {
      fleet(i, 'removeWorker');
      return impl.removeWorker(gateId('owner', i.owner));
    },
    async anyWorkerLive(i) {
      fleet(i, 'anyWorkerLive');
      return impl.anyWorkerLive();
    },
    async planBatch(i) {
      const { orgId } = at(i, 'planBatch');
      const items = i.items.map((it, n) => ({
        itemKey: gateItemKey(`items[${n}].itemKey`, it.itemKey), runId: gateId(`items[${n}].runId`, it.runId),
        ...(it.subjectId !== undefined ? { subjectId: gateId(`items[${n}].subjectId`, it.subjectId) } : {}), ...(it.preflight !== undefined ? { preflight: it.preflight } : {}),
      }));
      const keys = new Set(items.map((x) => x.itemKey));
      if (keys.size !== items.length) throw new StoreValueError('items', 'an itemKey must be unique within the batch');
      return planBatchPath(e, orgId, {
        batchId: gateItemKey('batchId', i.batchId), subjectId: i.subjectId === undefined ? null : gateId('subjectId', i.subjectId),
        ownerKind: gateOwnerKind(i.ownerKind), token: gateId('token', i.token), items,
      });
    },
    async birthBatchItem(i) {
      const { orgId } = at(i, 'birthBatchItem');
      return birthItemPath(e, orgId, gateItemKey('batchId', i.batchId), gateItemKey('itemKey', i.itemKey), i.caller);
    },
    async reportBatch(i) {
      const { orgId } = at(i, 'reportBatch');
      const items = i.items.map((it, n) => {
        if (!BATCH_ITEM_OUTCOMES.includes(it.outcome)) throw new StoreValueError(`items[${n}].outcome`, `must be one of ${BATCH_ITEM_OUTCOMES.join(', ')}`);
        return { itemKey: gateItemKey(`items[${n}].itemKey`, it.itemKey), outcome: it.outcome, ...(it.detail !== undefined ? { detail: String(it.detail) } : {}) };
      });
      return reportBatchPath(e, orgId, gateItemKey('batchId', i.batchId), items);
    },
    async purgeBatch(i) {
      const { orgId } = at(i, 'purgeBatch');
      const ttl = i.tombstoneTtlMs === undefined ? undefined : gateWhole('tombstoneTtlMs', i.tombstoneTtlMs, 1);
      return { deleted: await purgeBatchPath(e, orgId, gateItemKey('batchId', i.batchId), ttl, sidesOf(i.sides)) };
    },
    async passBatchPurges(i) {
      const { orgId } = at(i, 'passBatchPurges');
      const orgs = [...new Set([orgId, ...(i.orgs ?? []).map((o, n) => (o === '' ? '' : gateId(`orgs[${n}]`, o)))])];
      const ttl = i.tombstoneTtlMs === undefined ? undefined : gateWhole('tombstoneTtlMs', i.tombstoneTtlMs, 1);
      return { finished: await passBatchPurgesPath(e, orgs, ttl, sidesOf(i.sides)) };
    },
  };
}

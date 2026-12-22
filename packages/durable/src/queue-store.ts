// `@gnldev/durable/queue-store` — INTERNAL subpath (plan 2.1 rule 2: the store layer is exported when a wiring package
// needs it). It hands `@gnldev/queue` the queue domain (A7) and the job readers (§9g.2 (2)) of the store a handle belongs
// to: `storage.work` (THE HANDLE, PL69a), the storage itself, or a journal on it. The structural link (store/link.ts) is
// read here, in `durable`; a hand-made or copied object has no port and is refused at once with the one named error.
//
// A bundled class's port points at its LAZY store, while the operations compare a call's port against the OPENED store.
// So each call is resolved first (the pattern of events-store.ts): the opened store, and the object to hand it as `via`
// (the opened store itself for the raw port; a view over it carrying the given's restriction otherwise). The queue's
// tables are package-gated (`queue`): created on the first use, once per opened store.
import { openedStore } from './bundled-store.js';
import { boundPort, portOfGiven, registerMade } from './store/link.js';
import { NONE, writeOrg } from './store/restriction.js';
import type { Store } from './store/port.js';
import type { QueueOps } from './store/queue/types.js';
import type { JobPage, JobStatusRead, ListJobsInput } from './store/reads/records-types.js';

export type {
  QueueOps, EnqueueJobAnswer, TakenJob, TakeJobAnswer, LaneCursor, JobEnding, EndJobAnswer, RenewJobLeaseAnswer, JobOwnerKind,
  BatchItemOutcome as StoreBatchItemOutcome,
} from './store/queue/types.js';
export type { JobPage, JobStatusRead } from './store/reads/records-types.js';
export { JobDepthRefusedError, BatchPurgedError, BatchPurgeUnfinishedError } from './store/errors.js';
export { judgeAlive } from './process-liveness.js';

const ensured = new WeakMap<Store, Promise<unknown>>();
function ensureQueueTables(real: Store): Promise<unknown> {
  let p = ensured.get(real);
  if (!p) {
    p = real.schema.ensurePackages(['queue']);
    ensured.set(real, p);
    p.catch(() => { if (ensured.get(real) === p) ensured.delete(real); });
  }
  return p;
}

interface Resolved { readonly real: Store; readonly via: unknown; readonly bound: boolean }
const views = new WeakMap<object, Promise<Resolved>>();

function resolve(given: unknown, where: string): Promise<Resolved> {
  const port = portOfGiven(given, where);
  let r = views.get(port);
  if (!r) {
    r = (async () => {
      const real = await openedStore(port.store);
      await ensureQueueTables(real);
      const via = port.restriction === NONE ? real : Object.freeze(registerMade(Object.create(null) as object, boundPort(real, port.restriction, port.swallows), { kind: 'view', maker: 'queue' }));
      return { real, via, bound: writeOrg(port.restriction).kind === 'bound' };
    })();
    views.set(port, r);
    r.catch(() => { if (views.get(port) === r) views.delete(port); });
  }
  return r;
}

const METHODS = [
  'enqueueJob', 'enqueueJobs', 'retryJob', 'moveJob', 'takeJob', 'endJob', 'renewJobLease', 'reclaimJobs', 'cancelJob', 'sweepJobs', 'eraseSubjectJobs',
  'purgeOrgJobs', 'announceWorker', 'removeWorker', 'anyWorkerLive',
] as const;
export type QueueStoreOps = Pick<QueueOps, (typeof METHODS)[number]>;

/** The job readers of the store (`store.reads`): today's `getJob`, `listJobs`, `listAllJobs`. */
export interface JobReads {
  getJob(i: { readonly id: string }): Promise<JobStatusRead | undefined>;
  listJobs(i: Omit<ListJobsInput, 'via'>): Promise<JobPage>;
  listAllJobs(i: { readonly cursor?: string; readonly limit?: number }): Promise<JobPage>;
}

/**
 * The queue domain of the store behind `given`, or the named no-port refusal. Each operation takes the given's port as
 * its `via`: an organization's port lands in that organization; the raw port takes the call's own `orgId` (the job's).
 */
export function queueOf(given: unknown, where: string): QueueStoreOps {
  portOfGiven(given, where); // refuses a hand-made object now, not at the first call
  const ops: Record<string, unknown> = {};
  for (const m of METHODS) {
    ops[m] = async (i?: Record<string, unknown>) => {
      const r = await resolve(given, where);
      return (r.real.queue as unknown as Record<string, (x: unknown) => Promise<unknown>>)[m]!({ ...(i ?? {}), via: r.via });
    };
  }
  return ops as unknown as QueueStoreOps;
}

/** The job readers of the store behind `given`, or the named no-port refusal. */
export function jobReadsOf(given: unknown, where: string): JobReads {
  portOfGiven(given, where);
  return {
    getJob: async (i) => { const r = await resolve(given, where); return r.real.reads.getJob({ ...i, via: r.via }); },
    listJobs: async (i) => { const r = await resolve(given, where); return r.real.reads.listJobs({ ...i, via: r.via }); },
    listAllJobs: async (i) => { const r = await resolve(given, where); return r.real.reads.listAllJobs({ ...i, via: r.via }); },
  };
}

/** Whether the given's port is bound to an organization (an organization's view of the store). */
export async function queuePortIsBound(given: unknown, where: string): Promise<boolean> {
  return (await resolve(given, where)).bound;
}

/** Who refused an upgrade: the worker's own store, asked (ruling S2; own-store-format.ts). */
export { ownStoreFormatOf, isStoreUpgradeRefusal, type OwnStoreFormatAnswer } from './own-store-format.js';

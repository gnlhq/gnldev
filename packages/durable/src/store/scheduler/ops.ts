// The scheduler domain's operations (plan A8, §2.2 `store/<domain>/ops.ts`): THE ORGANIZATION FROM THE BOUND PORT for
// the developer's calls, the FLEET-WIDE landing for the poller's (the raw store or the root's port, the trigger's
// organization named in its key), the gates of caller-given ids, times and definitions (one limit on every store),
// and the dispatch to the one path (paths.ts). A cancel written inside a scheduler transaction (remove, replace, the
// give-up) runs its cascade (STEP 2) right after the commit, through the cancel domain (PG8).
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { gateId } from '../values.js';
import type { SidesByRun } from '../cancel/types.js';
import type { SidesByCall } from '../endings/package-sql.js';
import { gateTime, gateWhole } from '../queue/rules.js';
import {
  birthPath, commitPath, entryPath, eraseTriggersPath, holdPath, pausePath, reclaimPath, registerPath, releaseHoldPath, removePath, resumePath, type SchedulerEngine,
} from './paths.js';
import { DUE_LIMIT, MIN_DONE_HORIZON_MS, SKIP_BOUND, TRIGGER_BATCH, definitionHash, fireRunId, gateDefinition, gateOwnerKey, retryBackoffMs, triggerInfoOf } from './rules.js';
import type { FireOutcome, RetryTime, SchedulerOps, TriggerRef, TriggerSeen } from './types.js';
import { isExactTime } from '../time.js';

/**
 * Which rows of a status one sweep takes. A one-shot `failed` with its attempts spent failed every one of them; one with
 * attempts left had its fire given up or its run deleted (paths.ts `commitSetOf`: `attempts` 0), so its work may be done.
 */
export type SweptRows = 'all' | 'one-shots' | 'attempts-spent' | 'one-shots-unspent';

export interface SchedulerImpl {
  readonly engine: SchedulerEngine;
  /** One status's sweep in batches, each its own transaction; the rows deleted. */
  sweep(orgId: string, status: 'removed' | 'done' | 'failed' | 'canceled', horizonMs: number, which: SweptRows, batch: number): Promise<number>;
  /** The one-shot floor as stored; undefined: no ended one-shot was ever swept. */
  readFloor(): Promise<number | undefined>;
  /** Its own transaction, before the first `done` batch: `trigger_done_horizon_min` inserted (first wins) and lowered to `h`. */
  lowerFloor(h: number): Promise<void>;
  raiseFloor(ms: number): Promise<boolean>;
  heldRuns(orgId: string, owner: 'queue' | 'scheduler', limit: number): Promise<string[]>;
  /** The held runs of `owner`, counted per organization (every organization). */
  countHeld(owner: 'queue' | 'scheduler'): Promise<Record<string, number>>;
  releaseHeld(orgId: string, runId: string, owner: 'queue' | 'scheduler'): Promise<'released' | 'refused' | 'gone'>;
  scheduledFor(orgId: string, runId: string): Promise<number | undefined>;
  list(): Promise<import('./types.js').TriggerRow[]>;
}

const sidesOfRun = (s: SidesByRun | undefined, runId: string): SidesByCall => (s && typeof s === 'object' ? s[runId] ?? {} : {});

function gateSeen(s: TriggerSeen): TriggerSeen {
  if (!s || typeof s !== 'object' || !isExactTime(s.nextRunAt) || !Buffer.isBuffer(s.definitionHash)) throw new StoreValueError('seen', 'must be the `seen` of a trigger row this store read');
  for (const t of [s.slot, s.resumeAt]) if (t !== null && !isExactTime(t)) throw new StoreValueError('seen', 'must be the `seen` of a trigger row this store read');
  gateWhole('seen.fireCount', s.fireCount, 0); gateWhole('seen.attempts', s.attempts, 0); gateWhole('seen.fireEntries', s.fireEntries, 0);
  return s;
}
function gateRetryTime(field: string, t: RetryTime): RetryTime {
  if (t && 'atMs' in t) return { atMs: gateTime(`${field}.atMs`, t.atMs) };
  if (t && 'plusMs' in t) return { plusMs: gateWhole(`${field}.plusMs`, t.plusMs, 0) };
  throw new StoreValueError(field, 'must be { atMs } or { plusMs }');
}
function gateOutcome(o: FireOutcome): FireOutcome {
  switch (o?.kind) {
    case 'completed': case 'canceled': case 'run-deleted': case 'give-up': return { kind: o.kind };
    case 'retry':
      if (typeof o.error !== 'string') throw new StoreValueError('outcome.error', 'must be the text written for a person');
      return { kind: 'retry', error: o.error, backoffMs: gateWhole('outcome.backoffMs', o.backoffMs, 0), entered: o.entered !== false };
    case 'suspended': case 'budget-skip': case 'busy-skip': return { kind: o.kind, at: gateRetryTime('outcome.at', o.at) };
    default: throw new StoreValueError('outcome', `must be a fire outcome, got ${JSON.stringify((o as { kind?: unknown })?.kind)}`);
  }
}

export function schedulerOps(store: () => Store, impl: SchedulerImpl): SchedulerOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);
  const fleet = (i: { via?: unknown } | undefined, where: string) => { landing(store(), { ...(i?.via !== undefined ? { via: i.via } : {}), orgId: '' }, where, true); };
  const e = impl.engine;
  const refIn = (orgId: string, i: { ownerKey?: string; triggerId: string }): TriggerRef => ({ orgId, ownerKey: gateOwnerKey(i.ownerKey), triggerId: gateId('triggerId', i.triggerId) });
  const refOf = (r: TriggerRef): TriggerRef => {
    if (!r || typeof r !== 'object') throw new StoreValueError('ref', 'must name the trigger: { orgId, ownerKey, triggerId }');
    const ref = refIn(r.orgId === '' ? '' : gateId('ref.orgId', r.orgId), r);
    // The run id `sched:<owned id>:<n>` must stay within the run id limit.
    gateId('ref', fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, Number.MAX_SAFE_INTEGER));
    return ref;
  };
  const cascade = async (orgId: string, runId: string | undefined, sides: SidesByRun | undefined) => {
    if (runId) await store().cancel.runCascade({ orgId, runId, ...(sides ? { sides } : {}) });
  };
  return {
    async registerTrigger(i) {
      const { orgId } = at(i, 'registerTrigger');
      const ref = refOf({ orgId, ownerKey: gateOwnerKey(i.ownerKey), triggerId: i.triggerId });
      const def = gateDefinition(i.definition);
      if (def.ownerKind === 'user' && ref.ownerKey === '') throw new StoreValueError('ownerKey', 'is required for a user\'s trigger');
      const ifExists = i.ifExists ?? 'refuse';
      if (ifExists !== 'refuse' && ifExists !== 'replace' && ifExists !== 'keep') throw new StoreValueError('ifExists', `must be 'refuse', 'replace' or 'keep', got ${JSON.stringify(ifExists)}`);
      const row = i.sides ? await e.read(ref) : undefined;
      const born = row?.slotBorn ? fireRunId(orgId, ref.ownerKey, ref.triggerId, row.fireCount) : '';
      if (i.replaceInvalid !== undefined && !Buffer.isBuffer(i.replaceInvalid)) throw new StoreValueError('replaceInvalid', 'must be the definition hash of a trigger row this store read');
      const a = await registerPath(e, ref, {
        def, hash: definitionHash(def), firstRunAt: gateTime('firstRunAt', i.firstRunAt), ifExists, sides: sidesOfRun(i.sides, born),
        ...(i.replaceInvalid !== undefined ? { replaceInvalid: i.replaceInvalid } : {}),
        ...(i.storedFirstRunAt !== undefined ? { storedFirstRunAt: gateTime('storedFirstRunAt', i.storedFirstRunAt) } : {}),
      });
      if ('canceledRun' in a) await cascade(orgId, a.canceledRun, i.sides);
      return a;
    },
    async pauseTrigger(i) {
      const { orgId } = at(i, 'pauseTrigger');
      return pausePath(e, refIn(orgId, i));
    },
    async resumeTrigger(i) {
      const { orgId } = at(i, 'resumeTrigger');
      return resumePath(e, refIn(orgId, i), gateSeen(i.seen), gateTime('resumedAt', i.resumedAt));
    },
    async eraseOwnerTriggers(i) {
      const { orgId } = at(i, 'eraseOwnerTriggers');
      const owner = i.subjectId === undefined ? undefined : gateOwnerKey(i.subjectId);
      if (owner === '') throw new StoreValueError('subjectId', "is empty: a person's id is never empty (an organization's purge names no person)");
      const batch = i.batchSize === undefined ? 100 : i.batchSize;
      if (!Number.isSafeInteger(batch) || batch < 1) throw new StoreValueError('batchSize', `must be a whole number from 1, got ${batch}`);
      if (i.by !== undefined && i.by !== 'scheduler' && i.by !== 'erasure') throw new StoreValueError('by', `must be 'scheduler' or 'erasure', got ${JSON.stringify(i.by)}`);
      const out = await eraseTriggersPath(e, orgId, owner, batch, i.sides ?? {}, i.by ?? 'scheduler');
      for (const runId of out.canceled) await cascade(orgId, runId, i.sides);
      return out;
    },
    async removeTrigger(i) {
      const { orgId } = at(i, 'removeTrigger');
      const ref = refIn(orgId, i);
      const row = await e.read(ref);
      const born = row?.slotBorn ? fireRunId(orgId, ref.ownerKey, ref.triggerId, row.fireCount) : '';
      const a = await removePath(e, ref, sidesOfRun(i.sides, born));
      await cascade(orgId, a.canceledRun, i.sides);
      return a;
    },
    async readTrigger(i) {
      const { orgId } = at(i, 'readTrigger');
      return e.read(refIn(orgId, i));
    },
    async dueTriggers(i) {
      fleet(i, 'dueTriggers');
      return e.due(gateWhole('limit', i?.limit, 1, DUE_LIMIT));
    },
    async holdFire(i) {
      fleet(i, 'holdFire');
      return holdPath(e, refOf(i.ref), gateSeen(i.seen), {
        slotAt: gateTime('slotAt', i.slotAt), resumeAt: i.resumeAt === null ? null : gateTime('resumeAt', i.resumeAt), ttlMs: gateWhole('ttlMs', i.ttlMs, 1),
        ...(i.processId !== undefined ? { processId: gateId('processId', i.processId) } : {}), ...(i.holdId !== undefined ? { holdId: gateId('holdId', i.holdId) } : {}),
      });
    },
    async calendarGoesOn(i) {
      fleet(i, 'calendarGoesOn');
      return e.calendar(refOf(i.ref), gateSeen(i.seen), gateTime('resumeAt', i.resumeAt));
    },
    async failTrigger(i) {
      fleet(i, 'failTrigger');
      if (typeof i.error !== 'string' || i.error === '') throw new StoreValueError('error', 'must be the text written for a person');
      return e.fail(refOf(i.ref), gateSeen(i.seen), i.error);
    },
    async birthFire(i) {
      fleet(i, 'birthFire');
      return birthPath(e, refOf(i.ref), gateId('token', i.token), gateSeen(i.seen), gateWhole('ttlMs', i.ttlMs, 1), gateWhole('maxSkips', i.maxSkips, 1, SKIP_BOUND));
    },
    async countEntry(i) {
      fleet(i, 'countEntry');
      return entryPath(e, refOf(i.ref), gateId('token', i.token), gateSeen(i.seen), gateWhole('attemptEpoch', i.attemptEpoch, 0));
    },
    async commitFire(i) {
      fleet(i, 'commitFire');
      const ref = refOf(i.ref);
      const runId = fireRunId(ref.orgId, ref.ownerKey, ref.triggerId, gateSeen(i.seen).fireCount);
      const a = await commitPath(e, ref, gateId('token', i.token), i.seen, gateOutcome(i.outcome), sidesOfRun(i.sides, runId));
      if (a.kind === 'committed') await cascade(ref.orgId, a.canceledRun, i.sides);
      return a;
    },
    async renewFire(i) {
      fleet(i, 'renewFire');
      return e.renew(refOf(i.ref), gateId('token', i.token), gateWhole('ttlMs', i.ttlMs, 1));
    },
    async releaseFire(i) {
      fleet(i, 'releaseFire');
      return e.release(refOf(i.ref), gateId('token', i.token), i.entered === undefined ? undefined : gateWhole('entered', i.entered, 1));
    },
    async reclaimFires(i) {
      fleet(i, 'reclaimFires');
      const freed = await reclaimPath(e, { ...(i.isDead ? { isDead: i.isDead } : {}), crashBackoffMs: i.crashBackoffMs ?? retryBackoffMs, limit: gateWhole('limit', i.limit, 1, 1000) });
      return { freed };
    },
    async releaseFireHold(i) {
      fleet(i, 'releaseFireHold');
      return releaseHoldPath(e, refOf(i.ref), retryBackoffMs);
    },
    async sweepTriggers(i) {
      const { orgId } = at(i, 'sweepTriggers');
      const batch = gateWhole('batchSize', i.batchSize, 1, TRIGGER_BATCH);
      let n = 0;
      if (i.doneHorizonMs !== undefined) {
        const h = gateWhole('doneHorizonMs', i.doneHorizonMs, 0);
        if (h < MIN_DONE_HORIZON_MS) throw new StoreValueError('doneHorizonMs', `must be at least one hour (${MIN_DONE_HORIZON_MS} ms), got ${h}: a passed one-shot registered within that hour still fires once`);
        n += await impl.sweep(orgId, 'removed', h, 'all', batch);
        await impl.lowerFloor(h);
        // A canceled one-shot ended for good as a done one did: the same horizon, under the same floor (registered again, it fires nothing).
        for (const ended of ['done', 'canceled'] as const) n += await impl.sweep(orgId, ended, h, 'one-shots', batch);
      }
      if (i.failedHorizonMs !== undefined) {
        const h = gateWhole('failedHorizonMs', i.failedHorizonMs, 0);
        // Its attempts ran out: every one of them is known to have failed, so the name is forgotten and registers as a new trigger.
        n += await impl.sweep(orgId, 'failed', h, 'attempts-spent', batch);
        // A ONE-SHOT GIVEN UP, OR WHOSE RUN WAS DELETED, may have done its work: it goes only once the floor answers for it
        // (registered again, it is `missed` and fires nothing), so past the floor as well as this horizon. The floor is not
        // lowered for it: that would turn away late one-shots of other names. No floor, no such row is swept.
        const floor = await impl.readFloor();
        if (floor !== undefined) n += await impl.sweep(orgId, 'failed', Math.max(h, floor), 'one-shots-unspent', batch);
      }
      return n;
    },
    async raiseDoneFloor(i) {
      fleet(i, 'raiseDoneFloor');
      return impl.raiseFloor(gateWhole('ms', i.ms, MIN_DONE_HORIZON_MS));
    },
    async releaseHeldRuns(i) {
      const { orgId } = at(i, 'releaseHeldRuns');
      if (i.owner !== 'queue' && i.owner !== 'scheduler') throw new StoreValueError('owner', `must be 'queue' or 'scheduler', got ${JSON.stringify(i.owner)}`);
      const ids = i.runIds ? i.runIds.map((r, n) => gateId(`runIds[${n}]`, r)) : await impl.heldRuns(orgId, i.owner, gateWhole('limit', i.limit, 1, 1000));
      const released: string[] = [];
      const refused: string[] = [];
      for (const runId of ids) {
        const r = await impl.releaseHeld(orgId, runId, i.owner);
        if (r === 'released') released.push(runId);
        else if (r === 'refused') refused.push(runId);
      }
      return { released, refused };
    },
    async countHeldRuns(i) {
      fleet(i, 'countHeldRuns');
      if (i?.owner !== 'queue' && i?.owner !== 'scheduler') throw new StoreValueError('owner', `must be 'queue' or 'scheduler', got ${JSON.stringify(i?.owner)}`);
      const byOrg = await impl.countHeld(i.owner);
      let total = 0;
      for (const n of Object.values(byOrg)) total += n;
      return { total, byOrg };
    },
    async scheduledForOf(i) {
      const { orgId } = at(i, 'scheduledForOf');
      return impl.scheduledFor(orgId, gateId('runId', i.runId));
    },
    async listTriggers(i) {
      fleet(i, 'listTriggers');
      return (await impl.list()).map(triggerInfoOf).sort((a, b) => a.id.localeCompare(b.id));
    },
  };
}

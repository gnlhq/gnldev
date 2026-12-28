// The cancel domain's operations (plan A6, §2.2 `store/<domain>/ops.ts`): THE ORGANIZATION FROM THE BOUND PORT, the id
// and value gates, the refusal of a person's port (every operation decides), and the dispatch to the one path
// (paths.ts) over the engine family's statements.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { gateId } from '../values.js';
import { cancelPath, cascadePath, openUnderPath, eraseRunsPath, previewSweepPath, purgePath, runTreePath, sweepPath, unfinishedRunsPath, type CancelEngine } from './paths.js';
import type { CancelOps, CanceledBy, PreviewSweepInput, SidesByRun, SweepTombstonesResult } from './types.js';

export interface CancelImpl {
  engine(orgId: string): CancelEngine;
  /** The PENDING cascades of the given organizations, by `gnl_runs_cascade`. */
  pending(orgs: readonly string[], limit: number): Promise<Array<{ orgId: string; runId: string }>>;
  sweepTombstones(orgId: string, olderThanMs: number, ttlMs: number | undefined, nowMs?: number): Promise<SweepTombstonesResult>;
}

function whole(field: string, v: number | undefined, min: number, fallback?: number): number {
  if (v === undefined && fallback !== undefined) return fallback;
  if (!Number.isSafeInteger(v) || (v as number) < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v as number;
}

/** The side rows the caller names, by run id: ids gated, nothing else read. */
function sidesOf(s: SidesByRun | undefined): SidesByRun {
  if (s === undefined) return {};
  if (s === null || typeof s !== 'object') throw new StoreValueError('sides', 'must map run ids to their calls\' side rows');
  return Object.fromEntries(Object.entries(s).map(([runId, byCall]) => [gateId('sides', runId), byCall]));
}

/** The gates the sweep and its preview share (ruling R3: one input, one reading of it). */
function sweepGates(i: PreviewSweepInput): { olderThanMs: number; suspendedTtlMs?: number; now?: number; limit: number } {
  if (i.mode !== undefined && i.mode !== 'end-first' && i.mode !== 'delete') throw new StoreValueError('mode', `must be 'end-first' or 'delete', got ${JSON.stringify(i.mode)}`);
  return {
    olderThanMs: whole('olderThanMs', i.olderThanMs, 0),
    ...(i.suspendedTtlMs !== undefined ? { suspendedTtlMs: whole('suspendedTtlMs', i.suspendedTtlMs, 0) } : {}),
    ...(i.now !== undefined ? { now: whole('now', i.now, 0) } : {}),
    limit: whole('limit', i.limit, 1, 1000),
  };
}

export function cancelOps(store: () => Store, impl: CancelImpl): CancelOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);
  return {
    async cancelRun(i) {
      const { orgId } = at(i, 'cancelRun');
      const out = await cancelPath(impl.engine(orgId), gateId('runId', i.runId), i.reason, sidesOf(i.sides), whole('batchSize', i.batchSize, 1, 100), i.working === true);
      if (!out) return { outcome: 'no-run' };
      return 'already' in out ? { outcome: 'ended', ending: out.already } : { outcome: 'canceled', ...out };
    },
    async openUnder(i) {
      const { orgId } = at(i, 'openUnder');
      return openUnderPath(impl.engine(orgId), gateId('runId', i.runId));
    },
    async runCascade(i) {
      const { orgId } = at(i, 'runCascade');
      return cascadePath(impl.engine(orgId), gateId('runId', i.runId), sidesOf(i.sides), whole('batchSize', i.batchSize, 1, 100));
    },
    async passCascades(i) {
      const { orgId } = at(i, 'passCascades');
      const orgs = [...new Set([orgId, ...(i.orgs ?? []).map((o, n) => (o === '' ? '' : gateId(`orgs[${n}]`, o)))])];
      const finished: string[] = [];
      for (const p of await impl.pending(orgs, whole('limit', i.limit, 1, 100))) {
        await cascadePath(impl.engine(p.orgId), p.runId, sidesOf(i.sides));
        finished.push(p.runId);
      }
      return { finished };
    },
    async purgeRun(i) {
      const { orgId } = at(i, 'purgeRun');
      const ttl = i.tombstoneTtlMs === undefined ? undefined : whole('tombstoneTtlMs', i.tombstoneTtlMs, 1);
      return { deleted: await purgePath(impl.engine(orgId), gateId('runId', i.runId), sidesOf(i.sides), ttl, 'erased', i.allowUnfinished === true) };
    },
    async runTree(i) {
      const { orgId } = at(i, 'runTree');
      return runTreePath(impl.engine(orgId), gateId('runId', i.runId));
    },
    async unfinishedRuns(i) {
      const { orgId } = at(i, 'unfinishedRuns');
      return unfinishedRunsPath(impl.engine(orgId), gateId('runId', i.runId));
    },
    async sweepRuns(i) {
      const { orgId } = at(i, 'sweepRuns');
      if (i.beforeRemove !== undefined && typeof i.beforeRemove !== 'function') throw new StoreValueError('beforeRemove', 'must be a function');
      return sweepPath(impl.engine(orgId), {
        ...i, ...sweepGates(i),
        ...(i.tombstoneTtlMs !== undefined ? { tombstoneTtlMs: whole('tombstoneTtlMs', i.tombstoneTtlMs, 1) } : {}),
        sides: sidesOf(i.sides),
      });
    },
    async previewSweep(i) {
      // A read, but it decides what an operator is shown as about to go: a person's port is refused as the sweep's is.
      const { orgId } = at(i, 'previewSweep');
      return previewSweepPath(impl.engine(orgId), { ...i, ...sweepGates(i) });
    },
    async readCancelFlag(i) {
      const { orgId } = landing(store(), i, 'readCancelFlag');
      const f = await impl.engine(orgId).flagOf(gateId('runId', i.runId));
      return f ? { at: f.atMs, ...(f.reason !== undefined && f.reason !== null ? { reason: f.reason } : {}), ...(f.by ? { by: f.by as CanceledBy } : {}) } : undefined;
    },
    async eraseRuns(i) {
      const { orgId } = at(i, 'eraseRuns');
      if (!Array.isArray(i.runIds)) throw new StoreValueError('runIds', 'must be a list of run ids');
      const ttl = i.tombstoneTtlMs === undefined ? undefined : whole('tombstoneTtlMs', i.tombstoneTtlMs, 1);
      return eraseRunsPath(impl.engine(orgId), i.runIds.map((r, n) => gateId(`runIds[${n}]`, r)), {
        sides: sidesOf(i.sides), batch: whole('batchSize', i.batchSize, 1, 50), subjectId: i.subjectId === undefined ? null : gateId('subjectId', i.subjectId), ...(ttl !== undefined ? { ttlMs: ttl } : {}),
      });
    },
    async sweepTombstones(i) {
      const { orgId } = at(i, 'sweepTombstones');
      return impl.sweepTombstones(orgId, whole('olderThanMs', i.olderThanMs, 0), i.tombstoneTtlMs === undefined ? undefined : whole('tombstoneTtlMs', i.tombstoneTtlMs, 1));
    },
  };
}

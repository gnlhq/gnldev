// The records domain's operations (plan A5c, §2.2 `store/<domain>/ops.ts`): THE ORGANIZATION FROM THE BOUND PORT, the id
// gate, and the rows' rules once for every store (types.ts head): the replay read, the compute with no row held, the
// first-wins insert or the overwrite, the winner's value on a lost insert.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { portOfGiven } from '../link.js';
import { runReadable, type RunOwnerRead } from '../restriction.js';
import { gateId } from '../values.js';
import type { NetworkKey, RecordsOps } from './types.js';

export type RecordKind = 'processor' | 'processor_report' | 'network' | 'eval' | 'incident';

export interface RecordsImpl {
  /** The row's `payload` by its key (plain); `undefined` when absent. */
  read(orgId: string, runId: string, stepKey: string): Promise<{ readonly payload: unknown } | undefined>;
  /** The run's rows of one kind, by key. */
  list(orgId: string, runId: string, kind: RecordKind): Promise<{ readonly stepKey: string; readonly payload: unknown }[]>;
  /** A run's owner columns (a person's port reads the records of the person's own run only); undefined: no run. */
  runOwner(orgId: string, runId: string): Promise<RunOwnerRead>;
  /** The FACT: the run's row shared, then ONE first-wins insert. */
  insert(orgId: string, runId: string, stepKey: string, kind: RecordKind, payload: unknown): Promise<'inserted' | 'existed' | 'no-run'>;
  /** The FACT: the run's row shared, then ONE upsert by the key (an existing row's `payload` replaced). */
  upsert(orgId: string, runId: string, stepKey: string, kind: RecordKind, payload: unknown): Promise<'written' | 'no-run'>;
  /**
   * The FACT: the run's row shared, then the step's row inserted, or, when it exists, read under its EXCLUSIVE lock:
   * a stored `payload` that `keeps` accepts is kept and returned (`{ kept }`), any other is replaced by `payload`.
   */
  replaceUnless(orgId: string, runId: string, stepKey: string, kind: RecordKind, payload: unknown, keeps: (stored: unknown) => boolean): Promise<{ readonly kept: unknown } | 'written' | 'no-run'>;
}

/** `net:route:<i>` … (THE STEP KEY's closed list: `net`). */
export function networkStepKey(k: NetworkKey): string {
  if (k.iteration !== 'final' && (!Number.isSafeInteger(k.iteration) || k.iteration < 0)) throw new StoreValueError('key.iteration', `must be a whole number from 0, got ${String(k.iteration)}`);
  if (k.iteration === 'final' && k.kind !== 'route') throw new StoreValueError('key.iteration', 'only a route is final');
  return `net:${k.kind}:${k.iteration}`;
}

export function recordsOps(store: () => Store, impl: RecordsImpl): RecordsOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);
  const name = (field: string, v: string) => gateId(field, v);

  /** The replay read; absent → the compute with no row held, then the insert; lost → the winner's `v` (one that cannot be read throws). */
  async function decided<T>(orgId: string, runId: string, stepKey: string, kind: RecordKind, compute: () => Promise<T>): Promise<T> {
    const seen = await impl.read(orgId, runId, stepKey);
    if (seen) return (seen.payload as { v: T }).v;
    const v = await compute();
    const won = await impl.insert(orgId, runId, stepKey, kind, { v });
    if (won !== 'existed') return v;
    const winner = await impl.read(orgId, runId, stepKey);
    if (!winner || typeof winner.payload !== 'object' || winner.payload === null) throw new Error(`@gnldev/durable: the record '${stepKey}' of run '${runId}' could not be read (corrupt record?).`);
    return (winner.payload as { v: T }).v;
  }

  /**
   * Whether a person's port reads the records of run `runId` (today's subject view answers a key `<runId>:…` of the
   * person's own run, `subject-view.ts` `keyIsMine`): the run is in the port's organization and every person's.
   */
  async function readableRun(i: { via?: unknown }, orgId: string, runId: string): Promise<boolean> {
    const r = portOfGiven(i.via ?? store(), 'records').restriction;
    const owner = await impl.runOwner(orgId, runId);
    return owner !== undefined && owner !== 'error' && runReadable(r, owner);
  }

  return {
    async processorStep(i) {
      const { orgId } = at(i, 'processorStep');
      return decided(orgId, gateId('runId', i.runId), `proc:${name('name', i.name)}`, 'processor', i.compute);
    },
    async recordProcessorReport(i) {
      // A report is observability: every error is swallowed and the processor's own work goes on (`processor.ts:360-365`).
      try {
        const { orgId } = at(i, 'recordProcessorReport');
        const key = `procreport:${name('name', i.name)}:${name('phase', i.phase)}`;
        await impl.insert(orgId, gateId('runId', i.runId), key, 'processor_report', { v: { name: i.name, phase: i.phase, findings: i.findings, ts: i.ts } });
      } catch { /* the stated bound */ }
    },
    async readProcessorReports(i) {
      const l = landing(store(), i, 'readProcessorReports');
      const runId = gateId('runId', i.runId);
      if (l.person && !(await readableRun(i, l.orgId, runId))) return [];
      const rows = await impl.list(l.orgId, runId, 'processor_report');
      return rows.map((r) => (r.payload as { v: { name: string; phase: string; findings: unknown; ts: number } }).v);
    },
    async readNetworkRecord(i) {
      const l = landing(store(), i, 'readNetworkRecord');
      const runId = gateId('runId', i.runId);
      const key = networkStepKey(i.key);
      // A person reads the network records of the person's own run, as today's subject view answered its keys.
      if (l.person && !(await readableRun(i, l.orgId, runId))) return undefined;
      const r = await impl.read(l.orgId, runId, key);
      return r ? { v: (r.payload as { v: unknown }).v } : undefined;
    },
    async networkRecord(i) {
      const { orgId } = at(i, 'networkRecord');
      if (i.key.kind === 'veto') throw new StoreValueError('key.kind', 'a veto is written by recordNetworkVeto');
      return decided(orgId, gateId('runId', i.runId), networkStepKey(i.key), 'network', i.compute);
    },
    async recordNetworkVeto(i) {
      const { orgId } = at(i, 'recordNetworkVeto');
      await impl.insert(orgId, gateId('runId', i.runId), networkStepKey({ kind: 'veto', iteration: i.iteration }), 'network', { v: { replaceResult: i.replaceResult } });
    },
    async scoreMemo(i) {
      const { orgId } = at(i, 'scoreMemo');
      const runId = gateId('runId', i.runId);
      const key = `proc:eval:${name('scorer', i.scorer)}`;
      const seen = await impl.read(orgId, runId, key);
      const p = seen?.payload as { v?: unknown; basis?: unknown } | undefined;
      if (p && p.basis === i.basis) return p.v as never;
      const v = await i.compute();
      // FIRST WINS for one basis (lead ruling, B5-S1): a memo of this basis recorded meanwhile is kept and returned;
      // one of another basis (or none) is replaced, under the row's lock, so two scorers of one basis end with one value.
      const r = await impl.replaceUnless(orgId, runId, key, 'eval', { v, basis: i.basis }, (stored) => (stored as { basis?: unknown } | undefined)?.basis === i.basis);
      return typeof r === 'object' ? (r.kept as { v: never }).v : v;
    },
    async recordIncident(i) {
      // The stated bound (`incidents.ts:44-54`): the call's decision is in its own rows; a lost incident is not.
      try {
        const { orgId } = at(i, 'recordIncident');
        const key = `incident:${name('toolCallId', i.toolCallId)}:${name('source', i.source)}:${name('action', i.action)}`;
        await impl.upsert(orgId, gateId('runId', i.runId), key, 'incident', { v: i.incident });
      } catch { /* the stated bound */ }
    },
    async readScoreMemos(i) {
      const l = landing(store(), i, 'readScoreMemos');
      const runId = gateId('runId', i.runId);
      if (l.person && !(await readableRun(i, l.orgId, runId))) return [];
      return (await impl.list(l.orgId, runId, 'eval')).map((r) => ({ scorer: r.stepKey.slice('proc:eval:'.length), v: (r.payload as { v: unknown }).v }));
    },
    async readIncidents(i) {
      const l = landing(store(), i, 'readIncidents');
      const runId = gateId('runId', i.runId);
      if (l.person && !(await readableRun(i, l.orgId, runId))) return [];
      return (await impl.list(l.orgId, runId, 'incident')).map((r) => (r.payload as { v: unknown }).v);
    },
  };
}

// The read side's second part (plan A14, "A14b"): a run's own records (§9g.1 (1b), (2), (6), (7), (10), (11)) and the
// job readers (§9g.2 (1), (2)), over the scope of the first part (`readScopes`, ops.ts). A read that a domain already
// serves is called through the store on the resolved organization (the person checked here first, as `readRun` does)
// with only the published shape added; the rest dispatch to records-sql.ts or records-mongo.ts.
import { ownedName, ownerOfName } from '../../contract/owned-name.js';
import type { RunOutcomeRecord } from '../../contract/store-shapes.js';
import type { XidRecord } from '../../contract/store-shapes.js';
import type { SideRow } from '../tool-calls/side-types.js';
import { readMemoryLayout } from '../../memory-layout.js';
import { runTargetOf } from '../../run-identity.js';
import { decodeStepRecord } from '../../step-record.js';
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import type { Store } from '../port.js';
import { describeRestriction, hasPerson, readScope } from '../restriction.js';
import { displayMillis, type ExactTime, type TimeFamily } from '../time.js';
import { gateId } from '../values.js';
import { WF } from '../workflow/rules.js';
import type { ReadView } from './ops.js';
import { cmpExact, decodeCursor, encodeCursor, pageSize, prefixUpper } from './rules.js';
import type { JobPage, JobStatusRead, RecordReadsOps, WorkflowRunOfName } from './records-types.js';
import type { Scoped } from './types.js';

/** A run's row and details as the record reads need them; undefined: no run. */
export interface RunFactsRow {
  readonly ownerKind: string;
  readonly subjectId: string | null;
  readonly ownerRecorded: boolean;
  /** A `run_details` row exists (the upgrade writes one for an unstamped record, §4.2). */
  readonly hasDetails: boolean;
  readonly outcome: string | null;
  readonly outcomeAt: ExactTime | null;
  readonly outcomeAttempt: ExactTime | null;
  readonly outcomeError: Record<string, unknown> | null;
  /** `run_details.memory_layout` whole (today's `:memctx`). */
  readonly memoryLayout: unknown;
  /** `run_details.output`: the text the run returned, written by its completion (today's `:output`). */
  readonly output: string | null;
}

/** A `jobs` row as the job readers read it. */
export interface JobReadRow {
  readonly orgId: string;
  readonly ownerKey: string;
  readonly jobId: string;
  readonly kind: string;
  readonly status: string;
  readonly attempts: number;
  readonly seq: number;
  readonly enqueuedAt: ExactTime;
  readonly runAtMs: number | null;
  readonly backoffUntilMs: number | null;
}

/** One run of a workflow's prefix, as `listWorkflowRunsOfName` reads it. */
export interface WorkflowPrefixRow {
  readonly runId: string;
  /** `steps` rows of kind `workflow` with a payload. */
  readonly steps: number;
  /** The run holds a `steps` row of kind `workflow` or a `run_waits` row not `ahead` (today: a `:wf:` key). */
  readonly hasWorkflow: boolean;
  /** THE LAST SUSPEND exists. */
  readonly suspended: boolean;
  /** The step the last suspend names has a payload. */
  readonly suspendStepDone: boolean;
}

/** `run_details.output` decoded: its text, or null for none (or a value that is not one). */
export const outputOf = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** What records-sql.ts and records-mongo.ts implement, with the scope resolved and every value gated. */
export interface RecordReadsImpl {
  readonly family: TimeFamily;
  runFacts(orgId: string, runId: string): Promise<RunFactsRow | undefined>;
  /** The run's workflow steps with a payload by `step_key` (byte order), and THE LAST SUSPEND. */
  workflowRun(orgId: string, runId: string): Promise<{
    readonly steps: Array<{ readonly stepKey: string; readonly payload: unknown }>;
    readonly suspend: { readonly stepId: string | null; readonly waitKey: string; readonly reason: unknown } | null;
  }>;
  /** The runs of the view whose id is in `[from, below)`, through the key `(org_id, run_id)`. */
  workflowPrefix(v: ReadView, from: string, below: string | undefined): Promise<WorkflowPrefixRow[]>;
  /** One lane's jobs by `seq` after `afterSeq` (exclusive), at most `take`; a person: `owner_key = :person`. */
  jobs(lane: { readonly orgId: string; readonly person?: string }, afterSeq: number | undefined, take: number): Promise<JobReadRow[]>;
  job(orgId: string, ownerKey: string, jobId: string): Promise<JobReadRow | undefined>;
  /** The lowest `org_id` above `after` that holds a job (the next lane in byte order). */
  laneAfter(after: string): Promise<string | undefined>;
  /** THE CLOCK: `STORE_NOW()` at the store's own precision. */
  storeNow(): Promise<ExactTime>;
}

/** The scope helpers of the first part (ops.ts `readScopes`). */
export interface ReadScopeHelpers {
  portOf(via: unknown, where: string): { readonly restriction: Parameters<typeof readScope>[0] };
  /** `foreign: 'nothing'`: an organization named beside a port bound to another reads nothing (a run or job read, as today) instead of a refusal. */
  viewOf(i: Scoped, where: string, foreign?: 'refuse' | 'nothing'): ReadView | 'nothing';
  mine(v: ReadView, runId: string): Promise<boolean>;
}

const JOB_STATUSES = new Set(['pending', 'running', 'done', 'failed', 'cancelled', 'in-doubt', 'moved']);

/** A `jobs` row as today's `JobStatus` (§9g.2 (1)). */
export function jobStatusOf(r: JobReadRow): JobStatusRead {
  const status = (r.status === 'waiting' ? 'pending' : r.status) as JobStatusRead['status'];
  if (!JOB_STATUSES.has(status)) throw new TypeError(`@gnldev/durable: a job row holds status '${r.status}'`);
  const times = [r.runAtMs, r.backoffUntilMs].filter((x): x is number => x !== null);
  const notBefore = status === 'pending' && times.length ? Math.max(...times) : 0;
  return {
    id: ownedName(r.jobId, { ...(r.orgId !== '' ? { orgId: r.orgId } : {}), ...(r.ownerKey !== '' ? { resourceId: r.ownerKey } : {}) }),
    type: r.kind, status, attempts: r.attempts,
    ...(notBefore > 0 ? { notBefore } : {}),
    ...(r.ownerKey !== '' ? { resourceId: r.ownerKey } : {}),
    ...(r.orgId !== '' ? { orgId: r.orgId } : {}),
  };
}

/** `readRunOutcome`'s record from the row (§9g.1 (7)): every error key absent when absent in `outcome_error`. */
function outcomeOf(f: RunFactsRow): RunOutcomeRecord | undefined {
  if (f.outcome === null) return undefined;
  const e = f.outcomeError ?? {};
  const out: Record<string, unknown> = { status: f.outcome, at: displayMillis(f.outcomeAt!) };
  if (f.outcomeAttempt !== null) out.attempt = displayMillis(f.outcomeAttempt);
  for (const k of ['error', 'errorName', 'errorCode', 'errorStatus', 'errorUrl', 'errorBody', 'errorModel', 'errorProvider']) if (e[k] !== undefined && e[k] !== null) out[k] = e[k];
  return out as unknown as RunOutcomeRecord;
}

/**
 * THE REBUILD of today's `XidRecord` from the `xid` row ALONE (§9g.4 (8), PL97, PL119, PL124a): no call row is read;
 * `first`, `completedBy`, `priorHolder` from the row's plain values (`record_rest`) and their columns. A row with no
 * `first` holds no record today's writer writes: undefined (today's reader is fail-open).
 */
export function xidRecordOf(row: SideRow): XidRecord | undefined {
  const first = row.rest?.first;
  if (!first) return undefined;
  const ms = (t: ExactTime | null | undefined) => (t ? displayMillis(t) : 0);
  const key = (k: string | undefined) => (k !== undefined ? { key: k } : {});
  const cb = row.completedBy && row.rest?.completedBy ? {
    ...(row.rest.completedBy.runId !== undefined ? { runId: row.rest.completedBy.runId } : {}), toolCallId: row.rest.completedBy.toolCallId, ...key(row.rest.completedBy.key),
    at: ms(row.completedBy.at), ...(row.completedBy.channel !== null ? { channel: row.completedBy.channel } : {}),
    ...(row.completedBy.amounts !== null && row.completedBy.amounts !== undefined ? { amounts: row.completedBy.amounts } : {}), ...(row.completedBy.nonce !== null ? { nonce: row.completedBy.nonce } : {}),
  } : undefined;
  const ph = row.priorHolder && row.rest?.priorHolder ? {
    ...(row.rest.priorHolder.runId !== undefined ? { runId: row.rest.priorHolder.runId } : {}), toolCallId: row.rest.priorHolder.toolCallId, ...key(row.rest.priorHolder.key), at: ms(row.priorHolder.at),
  } : undefined;
  const rebuilt: XidRecord = {
    v: 1, toolName: row.toolName, identity: (row.identity ?? {}) as Record<string, string>, amounts: (row.amounts ?? {}) as Record<string, number>,
    first: { runId: first.runId, toolCallId: first.toolCallId, at: displayMillis(row.at), ...(row.channel !== null ? { channel: row.channel } : {}), ...(first.callKey !== undefined ? { callKey: first.callKey } : {}) },
    ...(row.state === 'in_flight' ? { inFlight: true as const } : {}),
    ...(row.claimTtlMs !== null ? { ttlMs: row.claimTtlMs } : {}), ...(row.holderProcessId !== null ? { proc: row.holderProcessId } : {}), ...(row.holderHoldId !== null ? { hold: row.holderHoldId } : {}),
    ...(row.state === 'released' ? { released: true as const } : {}),
    ...(cb ? { completedBy: cb as XidRecord['completedBy'] } : {}), ...(ph ? { priorHolder: ph as XidRecord['priorHolder'] } : {}),
  };
  return rebuilt;
}

export function recordReadsOps(store: () => Store, impl: RecordReadsImpl, h: ReadScopeHelpers): RecordReadsOps {
  const gate = (field: string, v: unknown) => gateId(field, v);
  /** The run's view when the run is readable through the port (the person's own run); else 'nothing'. */
  const runView = async (i: Scoped & { readonly runId: string }, where: string): Promise<{ v: ReadView; runId: string } | 'nothing'> => {
    const runId = gate('runId', i.runId);
    // A run of another organization's id through a bound port is no run (today's bound journal has no such key).
    const v = h.viewOf(i, where, 'nothing');
    if (v === 'nothing' || !(await h.mine(v, runId))) return 'nothing';
    return { v, runId };
  };
  /** The lane a job read reaches: the port's organization; on the raw store `orgId`, or `''` (the jobs with no organization). */
  const laneOf = (i: { readonly via?: unknown; readonly orgId?: string }, where: string): ReadView | 'nothing' => {
    const unbound = readScope(h.portOf(i.via, where).restriction).org.kind === 'any';
    return h.viewOf({ ...(i.via !== undefined ? { via: i.via } : {}), ...(i.orgId !== undefined ? { orgId: i.orgId } : unbound ? { orgId: '' } : {}) }, where);
  };

  return {
    async readRunTarget(i) {
      const r = await runView(i, 'readRunTarget');
      if (r === 'nothing') return undefined;
      const o = await store().admission.runOwnerOf({ orgId: r.v.orgId, runId: r.runId });
      if (o.state === 'unreadable') throw o.error;
      return o.state === 'owned' ? runTargetOf(o.record) : undefined;
    },
    async readRunRecord(i) {
      const r = await runView(i, 'readRunRecord');
      if (r === 'nothing') return undefined;
      const o = await store().admission.runOwnerOf({ orgId: r.v.orgId, runId: r.runId });
      if (o.state === 'unreadable') throw o.error;
      return o.state === 'owned' ? (o.record ?? {}) : undefined;
    },
    async readRunThread(i) {
      const r = await runView(i, 'readRunThread');
      if (r === 'nothing') return undefined;
      const o = await store().admission.runOwnerOf({ orgId: r.v.orgId, runId: r.runId });
      if (o.state === 'unreadable') throw o.error;
      const t = o.state === 'owned' ? (o.record as { threadId?: unknown } | undefined)?.threadId : undefined;
      return typeof t === 'string' ? t : undefined;
    },
    async readRunMemoryLayout(i) {
      const r = await runView(i, 'readRunMemoryLayout');
      if (r === 'nothing') return readMemoryLayout(undefined, 0);
      const [facts, frozen] = await Promise.all([impl.runFacts(r.v.orgId, r.runId), store().admission.readFrozenRequest({ orgId: r.v.orgId, runId: r.runId })]);
      const rec = facts?.memoryLayout ?? undefined;
      // Today's `:input.turn.token` is the layout's own token (`frozenTurnOf`), present once the input is frozen.
      const msgs = frozen?.hasInput ? frozen.input?.messages : undefined;
      const token = frozen?.hasInput ? (rec as { layout?: { token?: unknown } } | undefined)?.layout?.token : undefined;
      return readMemoryLayout(rec, Array.isArray(msgs) ? msgs.length : 0, typeof token === 'string' ? token : undefined);
    },
    async readRunSeed(i) {
      const r = await runView(i, 'readRunSeed');
      if (r === 'nothing') return { entries: [] };
      const [frozen, entries] = await Promise.all([
        store().admission.readFrozenRequest({ orgId: r.v.orgId, runId: r.runId }),
        store().steps.readRun({ orgId: r.v.orgId, runId: r.runId }),
      ]);
      return { ...(frozen?.hasInput && frozen.input ? { input: frozen.input } : {}), entries };
    },
    async isRealRun(i) {
      const r = await runView(i, 'isRealRun');
      if (r === 'nothing') return false;
      try {
        const f = await impl.runFacts(r.v.orgId, r.runId);
        return !!f && f.ownerRecorded;
      } catch {
        return true; // a failed read answers TRUE, as today (`retention.ts:614-617`): never purge on a guess
      }
    },
    async isRunRecorded(i) {
      const r = await runView(i, 'isRunRecorded');
      if (r === 'nothing') return false;
      const f = await impl.runFacts(r.v.orgId, r.runId);
      return !!f && (f.ownerRecorded || f.hasDetails || f.outcome !== null);
    },
    async readRunOutcome(i) {
      const r = await runView(i, 'readRunOutcome');
      if (r === 'nothing') return undefined;
      try {
        const f = await impl.runFacts(r.v.orgId, r.runId);
        return f ? outcomeOf(f) : undefined;
      } catch {
        return undefined; // today's catch (`outcome.ts:274-278`)
      }
    },
    async readRunOutput(i) {
      const r = await runView(i, 'readRunOutput');
      if (r === 'nothing') return undefined;
      const f = await impl.runFacts(r.v.orgId, r.runId);
      return f?.output ?? undefined;
    },
    async agentRunCanceled(i) {
      const r = await runView(i, 'agentRunCanceled');
      if (r === 'nothing') return undefined;
      const f = await store().cancel.readCancelFlag({ orgId: r.v.orgId, runId: r.runId });
      return f ? { at: f.at, ...(f.reason !== undefined ? { reason: f.reason } : {}) } : undefined;
    },
    async readWorkflowRun(i) {
      const r = await runView(i, 'readWorkflowRun');
      const runId = gate('runId', i.runId);
      if (r === 'nothing') return { runId, steps: [], suspended: false, suspend: null };
      const w = await impl.workflowRun(r.v.orgId, r.runId);
      const suspend = w.suspend
        ? { ...(w.suspend.stepId !== null ? { stepId: w.suspend.stepId } : {}), waitId: w.suspend.waitKey, ...(w.suspend.reason !== null && w.suspend.reason !== undefined ? { reason: w.suspend.reason } : {}) }
        : null;
      return { runId, steps: w.steps.map((s) => ({ stepId: s.stepKey.startsWith(WF) ? s.stepKey.slice(WF.length) : s.stepKey, output: decodeStepRecord(s.payload) })), suspended: suspend !== null, suspend };
    },
    async listWorkflowRunsOfName(i) {
      const name = gate('name', i.name);
      const limit = pageSize('limit', i.limit, 100, 500);
      const siblings = (i.siblings ?? []).map((s) => gate('siblings', s));
      const v = h.viewOf(i, 'listWorkflowRunsOfName');
      if (v === 'nothing') return [];
      const prefix = `wf-${name}-`;
      const longer = siblings.filter((s) => s !== name && s.startsWith(`${name}-`)).map((s) => `wf-${s}-`);
      const rows = await impl.workflowPrefix(v, prefix, prefixUpper(prefix));
      const out: WorkflowRunOfName[] = [];
      for (const x of rows) {
        if (!x.hasWorkflow || longer.some((p) => x.runId.startsWith(p))) continue;
        const status = x.suspended && !x.suspendStepDone ? 'suspended' as const : 'completed' as const;
        const tail = x.runId.slice(prefix.length);
        out.push({ runId: x.runId, ...(/^\d+$/.test(tail) ? { startedAt: Number(tail) } : {}), steps: x.steps, status, suspended: status === 'suspended' });
      }
      // Today's order (`studio/src/server.ts:6378`): `startedAt` descending (absent as 0), then the id descending.
      out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || (a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0));
      return out.slice(0, limit);
    },
    async getWorkflowRunStatus(i) {
      const r = await runView(i, 'getWorkflowRunStatus');
      if (r === 'nothing') return undefined;
      const s = await store().workflow.readStatus({ orgId: r.v.orgId, runId: r.runId });
      if (!s) return undefined;
      // Today's forked record `{ runId, status: 'forked', forkedFrom, at }` (`workflow.ts:1377-1379`; §9g.1 (11)).
      if (s.status === 'forked' && s.forkedFrom) return { runId: s.runId, status: 'forked', forkedFrom: s.forkedFrom, at: s.updatedAt };
      return s;
    },
    async getJob(i) {
      if (typeof i.id !== 'string') throw new StoreValueError('id', `must be a string, got ${typeof i.id}`);
      const o = ownerOfName(i.id);
      const orgId = o.orgId ?? '';
      const ownerKey = o.resourceId ?? '';
      // An id that names another organization than the port's reads as no job, as today (not a refusal).
      const v = h.viewOf({ ...(i.via !== undefined ? { via: i.via } : {}), orgId }, 'getJob', 'nothing');
      if (v === 'nothing' || (v.person !== undefined && v.person !== ownerKey)) return undefined;
      const row = await impl.job(v.orgId, gate('id', ownerKey), gate('id', o.name));
      return row ? jobStatusOf(row) : undefined;
    },
    async listJobs(i) {
      const limit = pageSize('limit', i.limit, 50);
      const v = laneOf(i, 'listJobs');
      const p = decodeCursor('j', i.cursor, impl.family, ['n']);
      if (v === 'nothing') return { items: [] };
      const rows = await impl.jobs(v, p ? p.keys[0] as number : undefined, limit + 1);
      const page = rows.slice(0, limit);
      const out: JobPage = { items: page.map(jobStatusOf) };
      const last = page[page.length - 1];
      return rows.length > limit && last ? { ...out, nextCursor: encodeCursor('j', { at: last.enqueuedAt, keys: [last.seq] }) } : out;
    },
    async listAllJobs(i) {
      const where = 'listAllJobs';
      const r = h.portOf(i.via, where).restriction;
      if (hasPerson(r) || readScope(r).org.kind !== 'any') {
        throw new StoreViewRefusedError(where, describeRestriction(r), 'every organization\'s jobs are the raw store\'s read; for one organization\'s jobs, listJobs through its port.');
      }
      if (i.limit !== undefined && (!Number.isInteger(i.limit) || i.limit < 1)) throw new TypeError(`@gnldev/queue: listAllJobs limit must be a positive integer, got ${String(i.limit)}`);
      const limit = i.limit ?? 50;
      let p;
      try { p = decodeCursor('a', i.cursor, impl.family, ['s', 'n']); } catch {
        throw new TypeError('@gnldev/queue: listAllJobs was given a cursor it did not hand out — pass the `nextCursor` of its previous page, or none for the first.');
      }
      // FIXED AT ITS START: the first page reads THE CLOCK, and every page reads up to it.
      const until = p ? p.at : await impl.storeNow();
      let at: { lane: string; seq: number | undefined } | undefined = p ? { lane: p.keys[0] as string, seq: (p.keys[1] as number) < 0 ? undefined : p.keys[1] as number } : { lane: '', seq: undefined };
      const items: JobReadRow[] = [];
      while (at && items.length < limit) {
        const need = limit - items.length;
        const rows = await impl.jobs({ orgId: at.lane }, at.seq, need + 1);
        // The lane as it was at the start: up to its first row enqueued after it.
        const cut = rows.findIndex((x) => cmpExact(x.enqueuedAt, until) > 0);
        const kept = (cut === -1 ? rows : rows.slice(0, cut)).slice(0, need);
        items.push(...kept);
        if (cut === -1 && rows.length > need) { at = { lane: at.lane, seq: kept[kept.length - 1]!.seq }; break; }
        const next = await impl.laneAfter(at.lane);
        at = next === undefined ? undefined : { lane: next, seq: undefined };
      }
      const page: JobPage = { items: items.map(jobStatusOf) };
      return at ? { ...page, nextCursor: encodeCursor('a', { at: until, keys: [at.lane, at.seq ?? -1] }) } : page;
    },
    async readXidRecord(i) {
      const resourceId = gate('resourceId', i.resourceId);
      const v = h.viewOf(i, 'readXidRecord');
      if (v === 'nothing' || (v.person !== undefined && v.person !== resourceId)) return undefined;
      const row = await store().toolCalls.readSide({ orgId: v.orgId, kind: 'xid', scopeKind: 'subject', scopeId: resourceId, toolName: gate('toolName', i.toolName), digest: gate('digest', i.digest) });
      return row ? xidRecordOf(row) : undefined;
    },
    async readUpgradeNotes(i = {}) {
      const r = h.portOf(i.via, 'readUpgradeNotes').restriction;
      if (hasPerson(r) || readScope(r).org.kind !== 'any') {
        throw new StoreViewRefusedError('readUpgradeNotes', describeRestriction(r), 'the upgrade notes are the whole store\'s, read on the raw store.');
      }
      // A step that clears its note leaves `blocked` (today the record is deleted), so the set is today's.
      return (await store().schema.readSteps()).filter((x) => x.state === 'blocked').map((x) => ({
        step: x.step,
        due: { by: x.blockedBy ?? '', register: x.register ?? '', ...(x.dataVersion !== null ? { dataVersion: x.dataVersion } : {}), ...(x.packageVersion !== null ? { packageVersion: x.packageVersion } : {}) },
      }));
    },
  };
}

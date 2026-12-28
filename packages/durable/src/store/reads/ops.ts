// The read side's operations (plan A14, §2.2 `store/<domain>/ops.ts`): the factory the judge wires into `openStore`
// (`readsOps(() => self!, engine.family === 'sql' ? sqlReads(engine, keys) : mongoReads(engine, keys))`), the scope of
// the port (THE ORGANIZATION FROM THE BOUND PORT; THE COMPOSITION RULE's persons), the gates, the cursors, and the
// dispatch to sql.ts or mongo.ts.
//
// THE SCOPE OF A READ. The organization is the port's (a bound port's, or the raw store's `orgId`); the port's persons
// narrow every run read to `owner_kind = 'user' AND subject_id = :s` (two different persons: nothing is readable; two
// organizations that disagree: nothing). The counts and the feed are not served through a person's port (today's
// subject view leaves them undefined, `subject-view.ts:136-141`): refused, nothing read.
import { createHash } from 'node:crypto';
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import { portOfGiven } from '../link.js';
import type { Store } from '../port.js';
import { describeRestriction, hasPerson, readScope } from '../restriction.js';
import { displayMillis, type ExactTime, type TimeFamily } from '../time.js';
import { gateId, nanoToMoney, type Money } from '../values.js';
import { acrossSummaryOf, decodeCursor, encodeCursor, pageSize, prefixUpper, statusSet, summaryOf, type DoubtfulStep, type RunRow } from './rules.js';
import type { RunEntry } from '../steps/types.js';
import { recordReadsOps, type RecordReadsImpl } from './records-ops.js';
import { metricsReadsOps } from './metrics-ops.js';
import { pendingReadsOps } from './pending-ops.js';
import type {
  Across, ChangesPage, ConsumerView, InboxItem, RunEventRead, InboxPage, MetricsRunRead, PendingExecution, ExecutionRow, ReadRunStatus, ReadsOps, RunFilterInput, RunPage, RunPositionInput, RunStats,
  Scoped, UsageRead,
} from './types.js';

/** A run-id (or organization-id) range: `from` inclusive, `below` exclusive (absent: no upper end). */
export interface IdRange { readonly from: string; readonly below?: string }

/**
 * Who a read reaches: one organization, and the persons whose runs every row is reached through (at most one). With
 * `across` (the raw store only, `Across`): the root's runs in `root` and the other organizations' in `orgs` (true:
 * all, false: none, a range: those ids), `orgId` then unused.
 */
export interface ReadView {
  readonly orgId: string;
  readonly person?: string;
  readonly across?: { readonly root: boolean | IdRange; readonly orgs: boolean | IdRange };
}

/** A run filter gated: the status set, the agent, the person, the thread, the work key (with its digest), top level, the id range. */
export interface RunFilter {
  readonly statuses?: readonly ReadRunStatus[];
  readonly agent?: string;
  readonly resourceId?: string;
  readonly threadId?: string;
  readonly workKey?: { readonly text: string; readonly hash: Buffer };
  readonly topLevel: boolean;
  readonly idRange?: { readonly from: string; readonly below?: string };
  /** Exactly these run ids (never a prefix): the page of `runsByIds`. */
  readonly ids?: readonly string[];
}

/**
 * Where a page starts: after `(at, runId)` in the page's direction (`(at, orgId, runId)` on a read across
 * organizations); at it, with `inclusive`. `at` is the stored time exactly, or a display millisecond (`{ ms }`) when the
 * run that placed it is gone: then the page starts at that millisecond's first instant, reading its runs again rather
 * than skipping one.
 */
export interface RunAfter {
  readonly at: ExactTime | { readonly ms: number };
  readonly runId: string;
  readonly orgId?: string;
  readonly inclusive?: boolean;
}

/** An inbox row as stored, with its key. */
export interface InboxRow {
  readonly createdAt: ExactTime; readonly runId: string; readonly addressHash: string; readonly questionNo: number;
  readonly item: InboxItem;
}

/** A metrics row before its times are subtracted. */
export interface MetricsRow {
  readonly run: RunRow; readonly inputAt: ExactTime | null; readonly endedAt: ExactTime | null; readonly costUsd: Money; readonly totalTokens: number;
}

/** A pending row as stored (its times exact). */
export interface PendingRow {
  readonly orgId: string; readonly runId: string; readonly execStatus: 'running' | 'ending' | 'parked';
  readonly holderProcessId: string | null; readonly holderHoldId: string | null; readonly lastHolder: string | null;
  readonly awaitsPerson: boolean; readonly awaitsAsks: number | null; readonly awaitsNextAt: ExactTime | null; readonly parkedReason: string | null;
  readonly awaitsKey: string | null; readonly quietFrom: ExactTime | null;
}
/** The sweep's row (`readExecutions`): every executor record, `released` included, with what a take needs. */
export interface ExecRow extends Omit<PendingRow, 'execStatus'> {
  readonly execStatus: 'running' | 'ending' | 'parked' | 'released';
  readonly attemptEpoch: number; readonly awaitsWoken: boolean; readonly awaitsCallId: string | null; readonly entityName: string | null; readonly startedBy: string | null;
  readonly eventsFromSeq: number | null;
}

/** What sql.ts and mongo.ts implement, with the scope resolved and every value gated (the second part's in records-ops.ts). */
export interface ReadsImpl extends RecordReadsImpl {
  readonly family: TimeFamily;
  /** The runs of the filter in `(created_at, run_id)` order (`desc` reversed), after `after`, at most `take` (undefined: all). */
  runs(v: ReadView, f: RunFilter, page: { readonly desc: boolean; readonly after?: RunAfter; readonly take?: number }): Promise<RunRow[]>;
  /** The runs of the view whose id is in the range (absent: every one), counted through `(org_id, run_id)`. */
  countRange(v: ReadView, range?: IdRange): Promise<number>;
  /** `org_run_counts` of the organization (undefined: of every organization), by status, shards summed. */
  counts(orgId: string | undefined): Promise<Record<string, number>>;
  /** THE CLOCK, then the view's feed rows (ids in `range` when given) from `after` (exclusive) or `sinceMs` (inclusive). */
  changes(v: ReadView, range: IdRange | undefined, from: { readonly after?: RunAfter; readonly sinceMs?: number }, take: number): Promise<{ readonly now: ExactTime; readonly rows: Array<{ readonly run: RunRow; readonly changedAt: ExactTime }> }>;
  /** `run_changes.changed_at` of one run; undefined when it has none. */
  changeAt(orgId: string, runId: string): Promise<ExactTime | undefined>;
  /** The inbox walk: `listed = true` from `after`, approval-kind rows only while their run is `suspended`, at most `take`. */
  inbox(v: ReadView, after: { readonly at: ExactTime; readonly runId: string; readonly addressHash: string; readonly questionNo: number } | undefined, take: number): Promise<InboxRow[]>;
  /** `org_usage` (zeros when absent), and the uncounted spend of the runs in flight (`runs_live`) when `live`. */
  usage(orgId: string, live: boolean): Promise<{ readonly runsEnded: number; readonly tokens: number; readonly costNano: bigint }>;
  /** A run's owner columns; undefined when there is no such run. */
  runOwner(orgId: string, runId: string): Promise<{ readonly ownerKind: string; readonly subjectId: string | null } | undefined>;
  /** `readRunStats` in one read of the rows "read a run" returns. */
  runStats(orgId: string, runId: string): Promise<RunStats>;
  /** Every run of the view with its metrics columns, `(created_at, run_id)` order. */
  metrics(v: ReadView): Promise<MetricsRow[]>;
  /** The executor's rows (`exec_status` IN running, ending, parked), of one organization or of all; the store's clock with them. */
  pending(orgId: string | undefined): Promise<{ readonly now: ExactTime; readonly rows: PendingRow[] }>;
  /** The workflow steps in doubt of every run that did not complete (tool-calls/doubt.ts), or of one run, oldest claim first. */
  stepsInDoubt(orgId: string, runId?: string): Promise<DoubtfulStep[]>;
  /** How many of a run's waits are for a step's outcome (rules.ts `OUTCOME_WAIT`), answered already or not: none of them is an approval. */
  outcomeWaits(orgId: string, runId: string): Promise<number>;
  /** The executor records of the organization (undefined: of every organization), `released` included, `(org_id, run_id)` order. */
  executions(orgId: string | undefined): Promise<ExecRow[]>;
  /** The consumers of every topic, `(topic, consumer)` order, each with its counts for `orgId`, capped at `cap + 1`; the global figures when `root`. */
  consumers(orgId: string, cap: number, root: boolean): Promise<ConsumerView[]>;
  /** A run's events after `after` by `seq` ascending, at most `take`; or the last one (`desc`, take 1). */
  runEvents(orgId: string, runId: string, after: number, take: number, desc: boolean, before?: number): Promise<Array<{ readonly v: number; readonly seq: number; readonly payload: unknown; readonly at: ExactTime }>>;
  /** `exec_status` of a run (undefined: no run). */
  execStatus(orgId: string, runId: string): Promise<string | null | undefined>;
  /** Whether an executor ever claimed the run (`exec_at` set; false: no run, or a run admitted and not yet executed). */
  execBegun(orgId: string, runId: string): Promise<boolean>;
}

const gate = (field: string, v: unknown) => gateId(field, v);
/** Ids in one `run_id IN (...)`: under every driver's bind limit (SQLite's is 32766, SQL Server-like 2100 is not a target). */
const RUNS_BY_IDS_CHUNK = 500;
/** The rows one statement of the text search reads. */
const SCAN_CHUNK = 500;

/** An event as today's `RunEvent`: the stored payload's members, `at` the row's time. */
function eventOf(x: { v: number; seq: number; payload: unknown; at: ExactTime }): RunEventRead {
  const p = (x.payload ?? {}) as { kind?: unknown; data?: unknown; step?: unknown };
  return { v: x.v, seq: x.seq, kind: String(p.kind), ...(p.data !== undefined ? { data: p.data } : {}), ...(typeof p.step === 'number' ? { step: p.step } : {}), at: displayMillis(x.at) };
}

/** The scope of every read of `store` (THE ORGANIZATION FROM THE BOUND PORT; THE COMPOSITION RULE's persons). */
export function readScopes(store: () => Store, impl: Pick<ReadsImpl, 'runOwner'>) {
  const portOf = (via: unknown, where: string) => {
    const port = portOfGiven(via ?? store(), where);
    if (port.store !== store()) throw new StoreViewRefusedError(where, describeRestriction(port.restriction), 'it is a view of another store.');
    return port;
  };
  /** The view of a read; 'nothing' when the port's bindings reach no row. */
  const viewOf = (i: Scoped, where: string, foreign: 'refuse' | 'nothing' = 'refuse'): ReadView | 'nothing' => {
    const r = portOf(i.via, where).restriction;
    const s = readScope(r);
    if (s.org.kind === 'nothing') return 'nothing';
    let orgId: string;
    if (s.org.kind === 'org') {
      if (i.orgId !== undefined && i.orgId !== s.org.orgId) {
        if (foreign === 'nothing') return 'nothing';
        throw new StoreViewRefusedError(where, describeRestriction(r), `the call names organization '${i.orgId}', and this port is bound to '${s.org.orgId}'; nothing was read.`);
      }
      orgId = s.org.orgId;
    } else {
      if (i.orgId === undefined) throw new StoreValueError('orgId', `is required by ${where} on the raw store (a view would bind it)`);
      orgId = gate('orgId', i.orgId);
    }
    const persons = [...new Set(s.persons)];
    if (persons.length > 1) return 'nothing';
    return persons.length ? { orgId, person: persons[0]! } : { orgId };
  };
  /** The counts and the feed: refused through a person's port. */
  const unpersoned = (i: Scoped, where: string): string | 'nothing' => {
    const r = portOf(i.via, where).restriction;
    if (hasPerson(r)) throw new StoreViewRefusedError(where, describeRestriction(r), 'a count or a feed across every owner is what an end user\'s view withholds; nothing was read.');
    const v = viewOf(i, where);
    return v === 'nothing' ? 'nothing' : v.orgId;
  };
  /** Whether a run is readable through the view (the person's own run). */
  const mine = async (v: ReadView, runId: string): Promise<boolean> => {
    if (v.person === undefined) return true;
    const o = await impl.runOwner(v.orgId, runId);
    return !!o && o.ownerKind === 'user' && o.subjectId === v.person;
  };
  /** The view of a read across organizations (`Across`): the raw store's only, refused through any binding. */
  const acrossOf = (i: Scoped & { readonly across?: Across }, where: string): ReadView => {
    const r = portOf(i.via, where).restriction;
    const s = readScope(r);
    if (s.org.kind !== 'any' || s.persons.length > 0) {
      throw new StoreViewRefusedError(where, describeRestriction(r), 'a read across organizations is the raw store\'s own; nothing was read.');
    }
    if (i.orgId !== undefined) throw new StoreValueError('orgId', `is not taken by ${where} across organizations`);
    const part = (field: string, x: unknown): boolean | IdRange => {
      if (x === true || x === false || x === '') return x !== false;
      const from = gate(field, x);
      const below = prefixUpper(from);
      return { from, ...(below !== undefined ? { below } : {}) };
    };
    return { orgId: '', across: { root: part('across.root', i.across!.root), orgs: part('across.orgs', i.across!.orgs) } };
  };
  return { portOf, viewOf, unpersoned, mine, acrossOf };
}

/** The read side of `store`, over its implementation. */
export function readsOps(store: () => Store, impl: ReadsImpl): ReadsOps {
  const { portOf, viewOf, unpersoned, mine, acrossOf } = readScopes(store, impl);
  const filterOf = (q: RunFilterInput): RunFilter | 'nothing' => {
    const statuses = statusSet(q);
    if (statuses && statuses.length === 0) return 'nothing';
    const prefix = q.runIdPrefix === undefined || q.runIdPrefix === '' ? undefined : gate('runIdPrefix', q.runIdPrefix);
    const below = prefix === undefined ? undefined : prefixUpper(prefix);
    const wk = q.workKey === undefined || q.workKey === '' ? undefined : gateId('workKey', q.workKey, 2048);
    return {
      ...(statuses ? { statuses } : {}),
      ...(q.agent ? { agent: gate('agent', q.agent) } : {}),
      ...(q.resourceId ? { resourceId: gate('resourceId', q.resourceId) } : {}),
      ...(q.threadId ? { threadId: gate('threadId', q.threadId) } : {}),
      ...(wk !== undefined ? { workKey: { text: wk, hash: createHash('sha256').update(wk, 'utf8').digest() } } : {}),
      topLevel: q.topLevel === true,
      ...(prefix !== undefined ? { idRange: { from: prefix, ...(below !== undefined ? { below } : {}) } } : {}),
    };
  };
  // A read across organizations has its own cursors (`a`, `e`): its position names the organization too.
  const runCursor = (cursor: string | undefined, across: boolean): RunAfter | undefined => {
    if (!across) {
      const p = decodeCursor('r', cursor, impl.family, ['s']);
      return p ? { at: p.at, runId: p.keys[0] as string } : undefined;
    }
    const p = decodeCursor('a', cursor, impl.family, ['s', 's']);
    return p ? { at: p.at, orgId: p.keys[0] as string, runId: p.keys[1] as string } : undefined;
  };
  const toRunCursor = (r: RunRow, across: boolean) => (across
    ? encodeCursor('a', { at: r.createdAt, keys: [r.orgId, r.runId] })
    : encodeCursor('r', { at: r.createdAt, keys: [r.runId] }));
  /** The view of a run read: across organizations when asked, else the port's. */
  const runViewOf = (i: Scoped & { readonly across?: Across }, where: string): ReadView | 'nothing' => (i.across !== undefined ? acrossOf(i, where) : viewOf(i, where));
  /** One run's row by its key, through the view (across: in its own organization), or undefined. */
  const rowOf = async (v: ReadView, runId: string, orgId: string | undefined): Promise<RunRow | undefined> => {
    const at: ReadView = v.across ? { orgId: gate('after.orgId', orgId ?? '') } : v;
    const [r] = await impl.runs(at, { topLevel: false, ids: [gate('after.runId', runId)] }, { desc: false });
    return r;
  };
  /** A position given by a run (`RunPositionInput`): its exact time, else its next run's (inclusive), else its millisecond, else a count. */
  const placeAt = async (v: ReadView, p: RunPositionInput): Promise<{ after?: RunAfter; skip: number }> => {
    if (p.byTime === true && p.atMs !== undefined) {
      if (!Number.isSafeInteger(p.atMs)) throw new StoreValueError('after.atMs', `must be epoch milliseconds (a whole number), got ${p.atMs}`);
      return { after: { at: { ms: p.atMs }, runId: gate('after.runId', p.runId), orgId: p.orgId ?? '' }, skip: 0 };
    }
    const here = await rowOf(v, p.runId, p.orgId);
    if (here) return { after: { at: here.createdAt, runId: here.runId, orgId: here.orgId }, skip: 0 };
    if (p.next) {
      const next = await rowOf(v, p.next.runId, p.next.orgId);
      if (next) return { after: { at: next.createdAt, runId: next.runId, orgId: next.orgId, inclusive: true }, skip: 0 };
    }
    if (p.atMs !== undefined) {
      if (!Number.isSafeInteger(p.atMs)) throw new StoreValueError('after.atMs', `must be epoch milliseconds (a whole number), got ${p.atMs}`);
      return { after: { at: { ms: p.atMs }, runId: p.runId, orgId: p.orgId ?? '' }, skip: 0 };
    }
    return { skip: pageSize('after.seen', p.seen, 0, undefined, 0) };
  };
  /** The id range of a run-id prefix; undefined for none. */
  const rangeOfPrefix = (prefix: string | undefined): IdRange | undefined => {
    if (prefix === undefined || prefix === '') return undefined;
    const from = gate('runIdPrefix', prefix);
    const below = prefixUpper(from);
    return { from, ...(below !== undefined ? { below } : {}) };
  };

  return {
    ...recordReadsOps(store, impl, { portOf, viewOf, mine }),
    ...metricsReadsOps(store, { portOf, viewOf }),
    ...pendingReadsOps(store, impl, { portOf, viewOf }),
    async listRuns(i) {
      // Today's page sizes: any whole number, `0` an empty last page (`keysetRunPage`).
      const limit = pageSize('limit', i.limit, 50, undefined, 0);
      if (i.cursor !== undefined && i.cursor !== '' && i.after !== undefined) throw new StoreValueError('after', 'is a position in place of `cursor`; both were given');
      const across = i.across !== undefined;
      let after = runCursor(i.cursor, across);
      const v = runViewOf(i, 'listRuns');
      const f = filterOf(i);
      if (v === 'nothing' || f === 'nothing' || limit === 0) return { items: [] };
      let skip = 0;
      if (i.after !== undefined) ({ after, skip } = await placeAt(v, i.after));
      const rows = (await impl.runs(v, f, { desc: i.order === 'desc', ...(after ? { after } : {}), take: skip + limit + 1 })).slice(skip);
      const page = rows.slice(0, limit);
      const out: RunPage = { items: page.map(across ? acrossSummaryOf : summaryOf) };
      return rows.length > limit ? { ...out, nextCursor: toRunCursor(page[page.length - 1]!, across) } : out;
    },
    async listAllRuns(i) {
      const v = runViewOf(i, 'listAllRuns');
      const f = filterOf(i);
      if (v === 'nothing' || f === 'nothing') return [];
      return (await impl.runs(v, f, { desc: false })).map(i.across !== undefined ? acrossSummaryOf : summaryOf);
    },
    async runsByIds(i) {
      const ids = [...new Set(i.runIds.map((x) => gate('runIds', x)))];
      const v = viewOf(i, 'runsByIds');
      if (v === 'nothing' || ids.length === 0) return [];
      const out: RunRow[] = [];
      for (let at = 0; at < ids.length; at += RUNS_BY_IDS_CHUNK) out.push(...await impl.runs(v, { topLevel: false, ids: ids.slice(at, at + RUNS_BY_IDS_CHUNK) }, { desc: false }));
      return out.map(summaryOf);
    },
    async runLabels(i) {
      const v = viewOf(i, 'runLabels');
      if (v === 'nothing') return undefined;
      const [r] = await impl.runs(v, { topLevel: false, ids: [gate('runId', i.runId)] }, { desc: false });
      return r ? { ...(r.familyRootId !== null ? { familyRootId: r.familyRootId } : {}), ...(r.subjectId !== null ? { subjectId: r.subjectId } : {}) } : undefined;
    },
    async searchRuns(i) {
      const limit = pageSize('limit', i.limit, 50);
      if (typeof i.text !== 'string' || i.text === '') throw new StoreValueError('text', 'must be a non-empty text');
      if (i.mode !== 'id' && i.mode !== 'text') throw new StoreValueError('mode', `must be 'id' or 'text', got ${JSON.stringify(i.mode)}`);
      const v = viewOf(i, 'searchRuns');
      if (v === 'nothing') return { items: [], total: 0, more: false };
      if (i.mode === 'id') {
        const from = gate('text', i.text);
        const below = prefixUpper(from);
        const range = { from, ...(below !== undefined ? { below } : {}) };
        const rows = await impl.runs(v, { topLevel: false, idRange: range }, { desc: true, take: limit });
        return { items: rows.map(summaryOf), total: await impl.countRange(v, range), more: false };
      }
      const f = filterOf(i);
      if (f === 'nothing') return { items: [], total: 0, more: false };
      // Today's match (JavaScript's lower case, every store alike), on rows read newest first in chunks: the scan
      // stops at the page and one more (the "N+"), never at the whole organization unless fewer match.
      const needle = gateId('text', i.text, 2048).toLowerCase();
      const found: RunRow[] = [];
      let after: RunAfter | undefined;
      for (;;) {
        const chunk = await impl.runs(v, f, { desc: true, ...(after ? { after } : {}), take: SCAN_CHUNK });
        for (const r of chunk) if (r.runId.toLowerCase().includes(needle) && found.push(r) > limit) break;
        if (found.length > limit || chunk.length < SCAN_CHUNK) break;
        const last = chunk[chunk.length - 1]!;
        after = { at: last.createdAt, runId: last.runId };
      }
      return { items: found.slice(0, limit).map(summaryOf), total: found.length, more: found.length > limit };
    },
    async countRuns(i) {
      if (i.across !== undefined) {
        const v = acrossOf(i, 'countRuns');
        const range = rangeOfPrefix(i.runIdPrefix);
        if (range === undefined && v.across!.root === true && v.across!.orgs === true) return Object.values(await impl.counts(undefined)).reduce((a, b) => a + b, 0);
        // A prefix narrows the root's runs and the organizations' alike: it is the root's range here, applied to both.
        return impl.countRange(v, range);
      }
      const orgId = unpersoned(i, 'countRuns');
      if (orgId === 'nothing') return 0;
      if (i.runIdPrefix === undefined || i.runIdPrefix === '') {
        const c = await impl.counts(orgId);
        return Object.values(c).reduce((a, b) => a + b, 0);
      }
      const from = gate('runIdPrefix', i.runIdPrefix);
      const below = prefixUpper(from);
      return impl.countRange({ orgId }, { from, ...(below !== undefined ? { below } : {}) });
    },
    async countRunsByStatus(i) {
      let orgId: string | undefined;
      if (i.across === true) acrossOf({ ...i, across: { root: true, orgs: true } }, 'countRunsByStatus');
      else {
        const o = unpersoned(i, 'countRunsByStatus');
        if (o === 'nothing') return {};
        orgId = o;
      }
      const c = await impl.counts(orgId);
      // A status whose shards sum to zero is absent, as today's `GROUP BY status` has no row for it.
      return Object.fromEntries(Object.entries(c).filter(([, n]) => n !== 0));
    },
    async listRunsChangedSince(i) {
      const limit = pageSize('limit', i.limit, 200);
      const across = i.across !== undefined;
      if (i.cursor !== undefined && i.cursor !== '' && i.after !== undefined) throw new StoreValueError('after', 'is a position in place of `cursor`; both were given');
      const p = across ? decodeCursor('e', i.cursor, impl.family, ['s', 's']) : decodeCursor('c', i.cursor, impl.family, ['s']);
      if (i.since !== undefined && !Number.isSafeInteger(i.since)) throw new StoreValueError('since', `must be epoch milliseconds (a whole number), got ${i.since}`);
      let v: ReadView;
      if (across) v = acrossOf(i, 'listRunsChangedSince');
      else {
        const orgId = unpersoned(i, 'listRunsChangedSince');
        if (orgId === 'nothing') return { items: [], storeNow: Date.now() };
        v = { orgId };
      }
      const range = rangeOfPrefix(i.runIdPrefix);
      let after: RunAfter | undefined = p ? (across ? { at: p.at, orgId: p.keys[0] as string, runId: p.keys[1] as string } : { at: p.at, runId: p.keys[0] as string }) : undefined;
      if (i.after !== undefined) {
        // A position given by a run's change: exact while that change is the run's last, else its millisecond.
        if (!Number.isSafeInteger(i.after.atMs)) throw new StoreValueError('after.atMs', `must be epoch milliseconds (a whole number), got ${i.after.atMs}`);
        const runId = gate('after.runId', i.after.runId);
        const orgId = across ? gate('after.orgId', i.after.orgId ?? '') : v.orgId;
        const at = await impl.changeAt(orgId, runId);
        after = at && displayMillis(at) === i.after.atMs ? { at, runId, orgId } : { at: { ms: i.after.atMs }, runId, orgId };
      }
      const r = await impl.changes(v, range, after ? { after } : i.since !== undefined ? { sinceMs: i.since } : {}, limit);
      const items = r.rows.map((x) => ({ ...(across ? acrossSummaryOf : summaryOf)(x.run), updatedAt: displayMillis(x.changedAt) }));
      const last = r.rows[r.rows.length - 1];
      const out: ChangesPage = { items, storeNow: displayMillis(r.now) };
      if (!last) return out;
      return { ...out, nextCursor: across ? encodeCursor('e', { at: last.changedAt, keys: [last.run.orgId, last.run.runId] }) : encodeCursor('c', { at: last.changedAt, keys: [last.run.runId] }) };
    },
    async listInbox(i) {
      const limit = pageSize('limit', i.limit, 50);
      const p = decodeCursor('q', i.cursor, impl.family, ['s', 's', 'n']);
      if (p && !/^[0-9a-f]+$/.test(p.keys[1] as string)) throw new StoreValueError('cursor', 'is not a cursor of this list');
      const v = viewOf(i, 'listInbox');
      if (v === 'nothing') return { items: [] };
      const rows = await impl.inbox(v, p ? { at: p.at, runId: p.keys[0] as string, addressHash: p.keys[1] as string, questionNo: p.keys[2] as number } : undefined, limit + 1);
      const page = rows.slice(0, limit);
      const out: InboxPage = { items: page.map((r) => r.item) };
      const last = page[page.length - 1];
      return rows.length > limit && last ? { ...out, nextCursor: encodeCursor('q', { at: last.createdAt, keys: [last.runId, last.addressHash, last.questionNo] }) } : out;
    },
    async readUsage(i): Promise<UsageRead> {
      const v = viewOf(i, 'readUsage');
      if (v === 'nothing' || v.person !== undefined) {
        // A person's port: the organization's spend is no person's figure (today's subject view has no counters of another owner).
        if (v !== 'nothing') throw new StoreViewRefusedError('readUsage', describeRestriction(portOf(i.via, 'readUsage').restriction), 'an organization\'s usage is not an end user\'s; nothing was read.');
        return { runs: 0, runsEnded: 0, tokens: 0, costUsd: nanoToMoney(0n) };
      }
      const [c, u] = await Promise.all([impl.counts(v.orgId), impl.usage(v.orgId, i.strict !== false)]);
      return { runs: Object.values(c).reduce((a, b) => a + b, 0), runsEnded: u.runsEnded, tokens: u.tokens, costUsd: nanoToMoney(u.costNano) };
    },
    async readRun(i): Promise<RunEntry[]> {
      const runId = gate('runId', i.runId);
      const v = viewOf(i, 'readRun', 'nothing');
      if (v === 'nothing' || !(await mine(v, runId))) return [];
      return store().steps.readRun({ orgId: v.orgId, runId });
    },
    async readRunStats(i) {
      const runId = gate('runId', i.runId);
      const v = viewOf(i, 'readRunStats', 'nothing');
      if (v === 'nothing' || !(await mine(v, runId))) return { entries: 0, bytes: 0 };
      return impl.runStats(v.orgId, runId);
    },
    async listMetricsRuns(i): Promise<MetricsRunRead[]> {
      const v = viewOf(i, 'listMetricsRuns');
      if (v === 'nothing') return [];
      return (await impl.metrics(v)).map((m) => {
        const s = summaryOf(m.run);
        const start = m.inputAt ? displayMillis(m.inputAt) : null;
        return {
          runId: s.runId, status: s.status, ...(s.workKey !== undefined ? { workKey: s.workKey } : {}), modelSteps: s.modelSteps, toolCalls: s.toolCalls,
          startTs: start, durationMs: start !== null && m.endedAt ? displayMillis(m.endedAt) - start : null, costUsd: m.costUsd, totalTokens: m.totalTokens,
        };
      });
    },
    async pendingExecutions(i): Promise<PendingExecution[]> {
      const r = portOf(i.via, 'pendingExecutions').restriction;
      if (hasPerson(r)) throw new StoreViewRefusedError('pendingExecutions', describeRestriction(r), 'the executor\'s list is an operator\'s read; nothing was read.');
      const s = readScope(r);
      if (s.org.kind === 'nothing') return [];
      const got = await impl.pending(s.org.kind === 'org' ? s.org.orgId : undefined);
      const now = displayMillis(got.now);
      return got.rows.map((x) => {
        const live = x.execStatus !== 'parked';
        const owner = live ? x.holderProcessId : x.lastHolder;
        return {
          runId: x.runId, ...(x.orgId !== '' ? { scope: x.orgId } : {}), status: live ? 'running' as const : 'parked' as const,
          ...(owner !== null ? { owner } : {}), ...(live && x.holderHoldId !== null ? { holdId: x.holderHoldId } : {}),
          awaitsPerson: x.awaitsPerson, ...(x.awaitsAsks !== null ? { awaitsAsks: x.awaitsAsks } : {}),
          ...(x.awaitsNextAt ? { awaitsNextAt: displayMillis(x.awaitsNextAt) } : {}), ...(x.parkedReason !== null ? { parkedReason: x.parkedReason } : {}),
          ...(x.awaitsKey !== null ? { awaitsKey: x.awaitsKey } : {}),
          ...(live && x.quietFrom ? { quietMs: now - displayMillis(x.quietFrom) } : {}),
        };
      });
    },
    async readExecutions(i): Promise<ExecutionRow[]> {
      const r = portOf(i.via, 'readExecutions').restriction;
      if (hasPerson(r)) throw new StoreViewRefusedError('readExecutions', describeRestriction(r), 'the executor\'s records are an operator\'s read; nothing was read.');
      const s = readScope(r);
      if (s.org.kind === 'nothing') return [];
      return (await impl.executions(s.org.kind === 'org' ? s.org.orgId : undefined)).map((x): ExecutionRow => ({
        runId: x.runId, ...(x.orgId !== '' ? { scope: x.orgId } : {}), execStatus: x.execStatus, holderProcessId: x.holderProcessId, holderHoldId: x.holderHoldId, lastHolder: x.lastHolder,
        attemptEpoch: x.attemptEpoch, parkedReason: x.parkedReason, awaitsCallId: x.awaitsCallId, awaitsKey: x.awaitsKey, awaitsPerson: x.awaitsPerson, awaitsWoken: x.awaitsWoken,
        awaitsAsks: x.awaitsAsks, awaitsNextAtMs: x.awaitsNextAt ? displayMillis(x.awaitsNextAt) : null, quietFromMs: x.quietFrom ? displayMillis(x.quietFrom) : null,
        entityName: x.entityName, startedBy: x.startedBy, eventsFromSeq: x.eventsFromSeq,
      }));
    },
    async eventsView(i) {
      const cap = pageSize('cap', i.cap, 1000, 1_000_000);
      const orgId = unpersoned(i, 'eventsView');
      if (orgId === 'nothing') return [];
      return impl.consumers(orgId, cap, orgId === '');
    },
    async readRunEvents(i) {
      const runId = gate('runId', i.runId);
      const after = i.after ?? 0;
      if (!Number.isSafeInteger(after) || after < 0) throw new StoreValueError('after', `must be a whole number from 0, got ${after}`);
      const before = i.before;
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new StoreValueError('before', `must be a whole number from 1, got ${before}`);
      const take = pageSize('limit', i.limit, 1_000, 100_000);
      const v = viewOf(i, 'readRunEvents', 'nothing');
      if (v === 'nothing' || !(await mine(v, runId))) return [];
      return (await impl.runEvents(v.orgId, runId, after, take, before !== undefined, before)).map(eventOf);
    },
    async lastRunEvent(i) {
      const runId = gate('runId', i.runId);
      const v = viewOf(i, 'lastRunEvent', 'nothing');
      if (v === 'nothing' || !(await mine(v, runId))) return undefined;
      const [last] = await impl.runEvents(v.orgId, runId, 0, 1, true);
      return last ? eventOf(last) : undefined;
    },
    async isExecuting(i) {
      const runId = gate('runId', i.runId);
      const v = viewOf(i, 'isExecuting', 'nothing');
      if (v === 'nothing' || !(await mine(v, runId))) return false;
      const st = await impl.execStatus(v.orgId, runId);
      return st === 'running' || st === 'ending';
    },
    async executionBegun(i) {
      const runId = gate('runId', i.runId);
      const v = viewOf(i, 'executionBegun', 'nothing');
      if (v === 'nothing' || !(await mine(v, runId))) return false;
      return impl.execBegun(v.orgId, runId);
    },
  };
}

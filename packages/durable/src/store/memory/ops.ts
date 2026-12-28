// The conversation-and-memory domain's operations (plan A11, §2.2 `store/<domain>/ops.ts`): the factory the judge
// wires into `openStore` (`memoryOps(() => self!, engine.family === 'sql' ? sqlMemory(engine, keys) : mongoMemory(engine,
// keys))`), the id and value gates, THE ORGANIZATION FROM THE BOUND PORT, the record shapes of §9g.3, and the paths
// that span several transactions: the working-memory merge's bounded retry (P7), the vector ranking (§9g.3 (5)), and
// "purge a thread" (§7, P14: its start, the run batches by A6's T-DEL, then the thread step table by table, threads last).
import { ThreadRunsInFlightError } from '../../errors.js';
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import { landing } from '../landing.js';
import { portOfGiven } from '../link.js';
import { describeRestriction } from '../restriction.js';
import type { Store } from '../port.js';
import { gateId } from '../values.js';
import type { RunHolders, SidesByRun } from '../cancel/types.js';
import { ImportItemsError, MemoryOwnerDeletedError, ThreadCopyConflictError, ThreadMissingError, ThreadRunsHeldError, WorkingMemoryContendedError } from './errors.js';
import type { Caller } from '../../contract/identity.js';
import { matchFilter } from '../../storage.js';
import { money, type Money } from '../values.js';
import { totalOf } from '../steps/rules.js';
import type {
  BuilderAnswerAnswer, BuilderClaimAnswer, BuilderLimit, CopyAnswer, ImportItem, MemoryOps, MessageRead, ObservationRead, OmState, PortPage, RecalledMessage, ThreadRecordRead,
  VectorMatchRead, WorkingMemoryScope,
} from './types.js';

/** A `threads` row as the domain reads it. */
export interface ThreadRow {
  readonly threadId: string;
  readonly state: 'building' | 'live' | 'deleting';
  readonly ownerKind: 'user' | 'staff' | 'anonymous' | 'unnamed';
  readonly ownerSubjectId: string | null;
  readonly title: string | null;
  readonly metadata: unknown;
  readonly parentThreadId: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly incarnation: string;
  readonly nextSeq: number;
  readonly omObservedSeq: number;
  readonly omObserveSeq: number;
  readonly omReflectSeq: number;
  readonly omNextPos: number;
}

/** An `observations` row as the domain reads it. */
export interface ObservationRow {
  readonly level: 0 | 1;
  readonly seq: number;
  readonly text: string;
  readonly fromSeq: number | null;
  readonly toSeq: number | null;
  readonly sourceIds: unknown;
  readonly condensed: boolean;
  readonly vectorState: 'pending' | 'done';
  readonly createdAtMs: number;
  readonly pos: number;
}

/** One row `putObservations` inserts (its `pos` is its index + 1). */
export interface ObservationPut { level: 0 | 1; seq: number; text: string; fromSeq: number | null; toSeq: number | null; sourceIds: unknown; condensed: boolean; createdAtMs: number }

/** A vector's columns as written (P8). */
export interface VectorPut {
  vectorId: string; embedding: readonly number[]; text: string | null; metadata: unknown; namespace: string | null; subjectId: string | null;
  shared: boolean; threadId: string | null; doc: string | null; source: string | null;
}
/** The column conditions of a vector read or delete (each given one must hold). */
export interface VectorWhere { readonly namespace?: string | null; readonly threadId?: string; readonly ids?: readonly string[]; readonly owner?: string }
export interface VectorRow { orgId?: string; vectorId: string; embedding: number[]; text: string | null; metadata: unknown; namespace: string | null; subjectId: string | null; shared: boolean; threadId: string | null }

/** The run of a thread as the purge's start reads it (plain reads, cell M through the pointer rows). */
/**
 * `waits`: the run waits on a person, by the run sweep's rule (`cancel` `waitsCond` / `waitsInMongo`): suspended, an outcome
 * question open, or a call that awaits an answer (tool-calls/doubt.ts). Only the age sweep keeps a thread for it.
 */
export interface ThreadRunFlag { readonly runId: string; readonly inFlight: boolean; readonly held: boolean; readonly waits: boolean; readonly startedBy: string }
export type PurgeStart =
  | { readonly outcome: 'marked' | 'no-thread'; readonly runs: readonly ThreadRunFlag[] }
  | { readonly outcome: 'refused'; readonly runs: readonly ThreadRunFlag[] }
  /** A sweep's start whose pick no longer holds under the lock (not `building` past the horizon; not idle past it). */
  | { readonly outcome: 'not-building' };
/** The pick a retention sweep's start repeats under the thread's lock: `live`, `last_activity_at` before the cutoff. */
export interface IdlePick { readonly horizonMs: number; readonly nowMs?: number }

/** A copy's owner (the destination's), as the `threads` columns hold it. */
export interface CopyOwner { readonly kind: ThreadRow['ownerKind']; readonly subjectId: string | null }
export const sameOwner = (a: CopyOwner, b: CopyOwner): boolean => a.kind === b.kind && a.subjectId === b.subjectId;
/** One message a copy writes (its `seq` given, a clone's and an export's; else from `next_seq`). */
export interface MessagePut { readonly seq?: number; readonly role: string; readonly content: unknown; readonly text: string | null; readonly embedding: readonly number[] | null; readonly metadata: unknown }
export interface CloneStep { readonly src: string; readonly dst: string; readonly owner: CopyOwner }
export type CloneStarted = { readonly outcome: 'started' | 'resume'; readonly hi: number; readonly srcInc: string } | { readonly outcome: 'already' };
export interface ImportStep { readonly threadId: string; readonly key: string; readonly inc: string; readonly owner: CopyOwner }
export type ImportStarted =
  | { readonly outcome: 'again'; readonly owner: CopyOwner }
  | { readonly outcome: 'already' }
  | { readonly outcome: 'started' | 'resume'; readonly inc: string; readonly owner: CopyOwner; readonly building: boolean; readonly cursor: number };
/** A builder call's spend, gated (the run counters' units). */
export interface BuilderSpend { readonly input: number; readonly output: number; readonly total: number; readonly cost: Money; readonly model: string | null }
export interface BuilderKey { readonly threadId: string; readonly key: string; readonly builder: 'observe' | 'reflect'; readonly n: number }

/**
 * THE SOURCE CHECK (P12, MC2): the source row exists, is `live`, has the stored `incarnation`, and, when it names a
 * person, that person is the destination's owner (a source naming no person passes, TA5). The reason, or undefined.
 */
export function sourceCheck(src: ThreadRow | undefined, srcInc: string, owner: CopyOwner): string | undefined {
  if (!src) return 'was deleted';
  if (src.state !== 'live') return src.state === 'deleting' ? 'is being deleted' : 'is not live';
  if (src.incarnation !== srcInc) return 'was deleted and created again under its id';
  if (src.ownerSubjectId !== null && src.ownerSubjectId !== owner.subjectId) return 'now belongs to another end user';
  return undefined;
}

/** P12 step 4 and P13's last transaction: the `om_*` columns DERIVED FROM THE ROWS WRITTEN (MB5, B1). */
export function omOf(rows: ReadonlyArray<{ level: number; seq: number; toSeq: number | null; pos: number }>): { observed: number; observe: number; reflect: number; nextPos: number } {
  const l0 = rows.filter((r) => r.level === 0);
  const l1 = rows.filter((r) => r.level === 1);
  return {
    observed: Math.max(0, ...l0.map((r) => r.toSeq ?? 0)), observe: l0.length ? Math.max(...l0.map((r) => r.seq)) + 1 : 0,
    reflect: l1.length ? Math.max(...l1.map((r) => r.seq)) + 1 : 0, nextPos: Math.max(0, ...rows.map((r) => r.pos)),
  };
}

/** A copied level-0 row keeps `condensed` only when a copied level-1 row names it (P12 step 4, CHOSEN BY THE WRITER). */
export function namedByReflections(rows: ReadonlyArray<{ level: number; sourceIds: unknown }>): Set<number> {
  const named = new Set<number>();
  for (const r of rows) if (r.level === 1 && Array.isArray(r.sourceIds)) for (const id of r.sourceIds) { const p = parseObservationId(String(id)); if (p && p.level === 0) named.add(p.seq); }
  return named;
}

/** THE LATE-REPORT KEY of a builder call (MC10, MD8): `om:<thread>:<incarnation>:<observe:n | reflect:m>`. */
export const builderLateKey = (threadId: string, inc: string, key: string): string => `om:${threadId}:${inc}:${key}`;

/** The thread step's tables, in P14's order (`messages` before `threads`: the one foreign key). */
export const PURGE_TABLES = ['messages', 'message_batches', 'observations', 'working_memory', 'vectors', 'call_claims', 'tool_call_late_reports', 'semantic_pairs', 'ext_records', 'steps', 'step_late_reports'] as const;
export type PurgeTable = (typeof PURGE_TABLES)[number];

/** What sql.ts and mongo.ts implement, each method one transaction (or one plain read) of one organization. */
export interface MemoryImpl {
  createThread(orgId: string, p: { threadId: string; caller: Caller; title?: string; metadata?: unknown }): Promise<{ row: ThreadRow; created: boolean }>;
  thread(orgId: string, threadId: string): Promise<ThreadRow | undefined>;
  threads(orgId: string, q: { owner?: string | null; order: 'activity' | 'port'; offset?: number; limit?: number }): Promise<ThreadRow[]>;
  countThreads(orgId: string, owner?: string | null): Promise<number>;
  updateThread(orgId: string, threadId: string, set: { title?: string | null; metadata?: unknown }): Promise<ThreadRow | undefined>;
  assignOwner(orgId: string, threadId: string, subjectId: string): Promise<'assigned' | 'gone'>;
  messages(orgId: string, threadId: string, q: { before?: number; desc: boolean; offset?: number; limit: number }): Promise<MessageRead[]>;
  countMessages(orgId: string, threadId: string): Promise<number>;
  truncate(orgId: string, threadId: string, cut: number): Promise<number | 'not-live'>;
  wmRead(orgId: string, s: WorkingMemoryScope): Promise<{ data: unknown; rev: number } | undefined>;
  wmWrite(orgId: string, s: WorkingMemoryScope, p: { rev: number | undefined; data: unknown; runId?: string }): Promise<'written' | 'lost' | 'not-live'>;
  wmDelete(orgId: string, s: WorkingMemoryScope): Promise<boolean>;
  commitObservation(orgId: string, p: { threadId: string; n: number; fromSeq: number; toSeq: number; text: string; sourceIds: string[]; pending: boolean }): Promise<'committed' | 'moved'>;
  commitReflection(orgId: string, p: { threadId: string; m: number; text: string; sourceIds: string[]; fromSeq: number | null; toSeq: number | null; pending: boolean; condense: Array<{ level: 0 | 1; seq: number }> }): Promise<'committed' | 'moved'>;
  observations(orgId: string, threadId: string, pendingOnly?: number): Promise<ObservationRow[]>;
  putObservations(orgId: string, threadId: string, rows: readonly ObservationPut[]): Promise<'written' | 'not-live'>;
  observationVector(orgId: string, threadId: string, level: 0 | 1, seq: number, v: VectorPut): Promise<'written' | 'done' | 'gone' | 'not-live'>;
  writeVector(orgId: string, v: VectorPut): Promise<void>;
  /** `orgId` null: every organization's rows (a code-only grant, `VECTOR_ALL_PARTITIONS`). `namespace` null: the rows with none. */
  vectorCandidates(orgId: string | null, q: VectorWhere): Promise<VectorRow[]>;
  deleteVectors(orgId: string, ids: readonly string[], namespace: string | undefined): Promise<number>;
  /** A document batch in ONE transaction: the owners' marks, the length of the vectors held, then each labelled write. */
  writeVectors(orgId: string, vs: readonly VectorPut[]): Promise<void>;
  /** The length of the vectors the organization's rows hold (any one row), undefined with none. */
  vectorLength(orgId: string): Promise<number | undefined>;
  /** The rows the conditions select and `match` keeps (their metadata), deleted in ONE transaction. */
  deleteVectorsWhere(orgId: string | null, w: VectorWhere, match?: (metadata: unknown) => boolean): Promise<number>;
  purgeStart(orgId: string, threadId: string, o: { allowInFlight: boolean; buildingHorizonMs?: number; idle?: IdlePick }): Promise<PurgeStart>;
  /** The thread's runs as `purgeStart` judges them (CELL M, held), read only: nothing marked. */
  threadRunFlags(orgId: string, threadId: string): Promise<readonly ThreadRunFlag[]>;
  /** Who holds these runs and the runs under them. */
  treeHolders(orgId: string, runIds: readonly string[]): Promise<RunHolders[]>;
  /** Whether a run under these (its own thread or none) is unfinished, a call or a step of it in doubt included. */
  unfinishedUnder(orgId: string, runIds: readonly string[]): Promise<boolean>;
  /** A run of the thread, children first, each with its `erased` tombstone; `none`: thread retention writes none. */
  purgeRun(orgId: string, runId: string, sides: SidesByRun, ttlMs: number | undefined, tomb?: 'erased' | 'none'): Promise<string[]>;
  /**
   * One bounded batch of the thread step on one table, its own transaction: the rows deleted. `absent`: the purge of a
   * thread that has no row (`purgeStart` answered `no-thread`): the rows are deleted only while the thread has no row,
   * in the delete's own statement; a thread born meanwhile answers -1 and nothing of it is deleted.
   */
  purgeBatch(orgId: string, threadId: string, table: PurgeTable, batch: number, absent?: boolean): Promise<number>;
  /** "delete a thread's suggestion evidence" (A10). */
  purgeEvidence(orgId: string, threadId: string): Promise<number>;
  /** `threads` last, by its key (its owner, turn, taint and observation columns with it). */
  deleteThreadRow(orgId: string, threadId: string): Promise<number>;
  /** W31m: the thread scope's `call_claims` rows (every kind, every state), their late reports, the semantic pairs; one transaction. */
  threadState(orgId: string, threadId: string): Promise<number>;
  /** The threads whose scope holds state (thread-scope `call_claims` rows and late reports, semantic pairs): a plain read. */
  stateThreads(orgId: string): Promise<string[]>;
  buildingThreads(orgId: string, horizonMs: number, limit: number): Promise<string[]>;
  /** `sweepThreads`' pick: `live` threads with `last_activity_at` before the cutoff (plain read). */
  idleThreads(orgId: string, pick: IdlePick, limit: number): Promise<string[]>;
  // copies (P12, P13): each method one transaction
  cloneStart(orgId: string, p: CloneStep & { srcRow: ThreadRow }): Promise<CloneStarted>;
  cloneChunk(orgId: string, p: CloneStep & { hi: number; srcInc: string; chunk: number }): Promise<'copied' | 'empty' | 'already'>;
  cloneFinish(orgId: string, p: CloneStep & { hi: number; srcInc: string }): Promise<'finished' | 'already'>;
  importStart(orgId: string, p: { threadId: string; key: string; owner: CopyOwner; newOwner: CopyOwner; caller: Caller; hi: number | null }): Promise<ImportStarted>;
  importChunk(orgId: string, p: ImportStep & { c: number; items: readonly MessagePut[]; last: boolean }): Promise<{ outcome: 'written' | 'already' } | { outcome: 'again'; cursor: number }>;
  importFinish(orgId: string, p: ImportStep & { observations: readonly ObservationPut[] }): Promise<'finished' | 'already'>;
  // the builders' steps (MB20, IN5)
  builderLimit(orgId: string, runId: string): Promise<BuilderLimit>;
  /** The step's stored answer (plain read), or undefined. */
  builderStored(orgId: string, threadId: string, key: string): Promise<{ record: unknown } | undefined>;
  builderClaim(orgId: string, p: BuilderKey & { holdId: string; processId: string | null; trigger: string | null }): Promise<BuilderClaimAnswer>;
  builderAnswer(orgId: string, p: BuilderKey & { holdId: string; claimNo: number; inc: string; record: object; spend: BuilderSpend | null; trigger: { runId: string; rootId: string | null } | null }): Promise<BuilderAnswerAnswer>;
  vecMemoRead(orgId: string, threadId: string, key: string): Promise<number[] | undefined>;
  vecMemoWrite(orgId: string, threadId: string, key: string, v: readonly number[]): Promise<number[] | 'not-live'>;
  // recall (P9): plain reads
  recallCandidates(orgId: string, q: { threadId: string } | { subjectId: string }): Promise<MessageRead[]>;
  messageSpan(orgId: string, threadId: string, from: number, to: number): Promise<MessageRead[]>;
}

const DAY = 86_400_000;

function whole(field: string, v: number | undefined, min: number, fallback: number): number {
  if (v === undefined) return fallback;
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}

/** THE TWO SCOPES (§9g.3 (3)): `thread:<t>` → `('thread', t)`, `resource:<p>` → `('subject', p)`; any other key: none. */
export function workingMemoryScopeOf(key: unknown): WorkingMemoryScope | undefined {
  if (typeof key !== 'string') return undefined;
  const m = /^(thread|resource):(.+)$/s.exec(key);
  if (!m) return undefined;
  return { kind: m[1] === 'thread' ? 'thread' : 'subject', id: m[2]! };
}
function scopeOrRefuse(where: string, key: unknown): WorkingMemoryScope {
  const s = workingMemoryScopeOf(key);
  if (!s) throw new TypeError(`@gnldev/durable: ${where}: the working-memory key ${JSON.stringify(key)} is neither "thread:<id>" nor "resource:<id>"; nothing was written.`);
  return { kind: s.kind, id: gateId('scopeId', s.id) };
}

/** Today's observation ids (PL95c): `obs-<n>` level 0, `obs-r<n>` level 1. */
export const observationId = (level: number, seq: number): string => (level === 1 ? `obs-r${seq}` : `obs-${seq}`);
export function parseObservationId(id: string): { level: 0 | 1; seq: number } | undefined {
  const m = /^obs-(r?)(\d+)$/.exec(id);
  if (!m) return undefined;
  const seq = Number(m[2]);
  return Number.isSafeInteger(seq) ? { level: m[1] ? 1 : 0, seq } : undefined;
}
/** The observation vector's id, as today (`om:<thread>:<level>:<n>`, `agent-memory.ts:754-783`). */
export const observationVectorId = (threadId: string, level: number, seq: number): string => `om:${threadId}:${level}:${seq}`;

/** §9g.3 (1): the `ThreadRecord` of a row. */
export function threadRecordOf(r: ThreadRow): ThreadRecordRead {
  return {
    id: r.threadId, resourceId: r.ownerSubjectId ?? '',
    ...(r.title !== null ? { title: r.title } : {}),
    ...(r.metadata !== null && r.metadata !== undefined ? { metadata: r.metadata as Record<string, unknown> } : {}),
    ...(r.parentThreadId !== null ? { parentThreadId: r.parentThreadId } : {}),
    createdAt: r.createdAtMs, updatedAt: r.updatedAtMs,
  };
}

/** §9g.3 (4): the `Observation` of a row. */
export function observationOf(threadId: string, r: ObservationRow): ObservationRead {
  const ids = Array.isArray(r.sourceIds) ? r.sourceIds : [];
  const ranged = r.fromSeq !== null && r.toSeq !== null;
  return {
    id: observationId(r.level, r.seq), text: r.text, createdAt: r.createdAtMs,
    sourceIds: ids.map((x) => String(x)), level: r.level,
    ...(r.condensed ? { condensed: true } : {}),
    ...(r.fromSeq !== null ? { fromSeq: r.fromSeq } : {}), ...(r.toSeq !== null ? { toSeq: r.toSeq } : {}),
    ...(r.level === 0 || (ranged && r.fromSeq !== null) ? { threadId } : {}),
  };
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0; let na = 0; let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

function gateEmbedding(field: string, e: unknown): readonly number[] {
  if (!Array.isArray(e) || !e.length || !e.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new StoreValueError(field, 'must be a non-empty list of finite numbers');
  return e;
}
/** THE REFUSAL OF `''` (§9g.3 (5)): `''` is never a namespace or an owner (today `vectorWriteBatch`, a `TypeError`). */
function gateLabel(field: string, v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v === '') throw new TypeError(`@gnldev/durable: '' is never a vector ${field}; omit it (got ${JSON.stringify(v)}). Nothing was written.`);
  return gateId(field, v);
}
const optText = (field: string, v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new StoreValueError(field, 'must be a text');
  return v;
};
const ownerOf = (s: string): 'job' | 'fire' | 'batch item' => (s === 'fire' ? 'fire' : s === 'batch_item' ? 'batch item' : 'job');

/** `purgeThread`'s refusal over the thread's runs: a held run always, a run in flight unless `allowInFlight`. */
function refusalOf(threadId: string, runs: readonly ThreadRunFlag[], allowInFlight: boolean): void {
  const held = runs.filter((r) => r.held);
  if (held.length) throw new ThreadRunsHeldError(threadId, held.map((r) => ({ runId: r.runId, owner: ownerOf(r.startedBy) })));
  const inFlight = runs.filter((r) => r.inFlight).map((r) => r.runId);
  if (!allowInFlight && inFlight.length) throw new ThreadRunsInFlightError(threadId, inFlight);
}

export function memoryOps(store: () => Store, impl: MemoryImpl): MemoryOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  // THE ALL-ORGANIZATIONS GRANT (`VECTOR_ALL_PARTITIONS`) is the root scope's alone: an organization's view never reads
  // or deletes another organization's rows, whatever it passes. Refused, nothing read or written.
  const refuseAllFromOrg = (i: { via?: unknown }, where: string, orgId: string) => {
    if (orgId === '') return;
    throw new StoreViewRefusedError(where, describeRestriction(portOfGiven(i.via ?? store(), where).restriction),
      `it asks for every organization's vectors (VECTOR_ALL_PARTITIONS), and this view is organization '${orgId}''s, which reaches its own alone; nothing was read or written.`);
  };
  const tid = (v: unknown) => gateId('threadId', v);
  const live = async (orgId: string, threadId: string): Promise<never> => {
    const r = await impl.thread(orgId, threadId);
    throw new ThreadMissingError(threadId, !r ? 'gone' : r.state === 'live' ? 'gone' : r.state);
  };

  // `absent`: THE PURGE OF A THREAD WITH NO ROW (`no-thread`) is not under the thread's mark, so an append may create the
  // thread and write a turn — its messages and their batch marker in one transaction — between two of its batches. Run
  // as a marked purge, it then deleted that turn's marker after its messages' batch, leaving messages that no marker
  // names (a retract can never take them back), and then the new thread's row. Each batch deletes only while the thread
  // has no row; a thread born meanwhile stops the purge, and everything of it stays (its row too).
  const purgeTables = async (orgId: string, threadId: string, batch: number, absent = false): Promise<Record<string, number>> => {
    const rows: Record<string, number> = {};
    for (const table of PURGE_TABLES) {
      let n = 0;
      for (;;) {
        const k = await impl.purgeBatch(orgId, threadId, table, batch, absent);
        if (k < 0) { rows[table] = n; return rows; }
        n += k;
        if (k < batch) break;
      }
      rows[table] = n;
    }
    if (absent && (await impl.thread(orgId, threadId))) return rows;
    rows.suggestion_evidence = await impl.purgeEvidence(orgId, threadId);
    // No row to delete for a thread that had none: a row there now is a thread born since, and stays.
    rows.threads = absent ? 0 : await impl.deleteThreadRow(orgId, threadId);
    return rows;
  };

  const wmLoop = async (orgId: string, s: WorkingMemoryScope, merge: (c: unknown) => unknown, runId?: string): Promise<unknown> => {
    const TRIES = 8;
    for (let n = 0; n < TRIES; n++) {
      const cur = await impl.wmRead(orgId, s);
      const next = merge(cur?.data);
      if (next === undefined) throw new StoreValueError('data', 'is undefined (working memory holds a JSON value)');
      const w = await impl.wmWrite(orgId, s, { rev: cur?.rev, data: next, ...(runId !== undefined ? { runId } : {}) });
      if (w === 'written') return next;
      if (w === 'not-live') await live(orgId, s.id);
    }
    throw new WorkingMemoryContendedError(s, TRIES);
  };

  const ops: MemoryOps = {
    // ── the thread ──────────────────────────────────────────────────────────────────────────────
    async createThread(i) {
      const { orgId } = at(i, 'createThread', true);
      const c = i.caller;
      if (!c || (c.kind !== 'user' && c.kind !== 'staff' && c.kind !== 'unknown')) throw new StoreValueError('caller', 'must be a caller (user, staff or unknown)');
      if (c.kind === 'user') gateId('caller.id', c.id);
      const title = optText('title', i.title);
      const out = await impl.createThread(orgId, { threadId: tid(i.threadId), caller: c, ...(title !== null ? { title } : {}), ...(i.metadata !== undefined ? { metadata: i.metadata } : {}) });
      return { record: threadRecordOf(out.row), created: out.created };
    },
    async getThread(i) {
      const l = at(i, 'getThread');
      if (l.person) return undefined;
      const r = await impl.thread(l.orgId, tid(i.threadId));
      return r && r.state === 'live' ? threadRecordOf(r) : undefined;
    },
    async getThreadResource(i) {
      const l = at(i, 'getThreadResource');
      if (l.person) return undefined;
      const r = await impl.thread(l.orgId, tid(i.threadId));
      return r && r.state === 'live' && r.ownerSubjectId !== null ? r.ownerSubjectId : undefined;
    },
    async threadOwnership(i) {
      const l = at(i, 'threadOwnership');
      if (l.person) return { exists: false };
      const r = await impl.thread(l.orgId, tid(i.threadId));
      if (!r || r.state !== 'live') return { exists: false };
      if (r.ownerKind === 'user' && r.ownerSubjectId !== null) return { exists: true, owner: r.ownerSubjectId };
      return { exists: true, staffClaimed: r.ownerKind !== 'anonymous' };
    },
    async listThreads(i) {
      const l = at(i, 'listThreads');
      if (l.person || i.resourceId === '') return [];
      const rows = await impl.threads(l.orgId, { owner: gateId('resourceId', i.resourceId), order: 'activity' });
      return rows.map(threadRecordOf);
    },
    async listAllThreads(i) {
      const l = at(i, 'listAllThreads');
      if (l.person) return [];
      return (await impl.threads(l.orgId, { order: 'activity' })).map(threadRecordOf);
    },
    async portListThreads(i) {
      const l = at(i, 'portListThreads');
      if (l.person) return { items: [], total: 0 };
      const owner = i.resourceId === undefined ? undefined : i.resourceId === '' ? null : gateId('resourceId', i.resourceId);
      const offset = i.cursor === undefined ? 0 : whole('cursor', Number(i.cursor), 0, 0);
      const limit = whole('limit', i.limit, 1, 50);
      const items = (await impl.threads(l.orgId, { ...(owner !== undefined ? { owner } : {}), order: 'port', offset, limit })).map(threadRecordOf);
      const total = await impl.countThreads(l.orgId, owner);
      return { items, total, ...(offset + items.length < total ? { nextCursor: String(offset + items.length) } : {}) };
    },
    async updateThread(i) {
      const { orgId } = at(i, 'updateThread', true);
      const threadId = tid(i.threadId);
      const set: { title?: string | null; metadata?: unknown } = {};
      if (i.title !== undefined) set.title = optText('title', i.title);
      if (i.metadata !== undefined) set.metadata = i.metadata;
      const r = await impl.updateThread(orgId, threadId, set);
      return r ? threadRecordOf(r) : live(orgId, threadId);
    },
    async assignThreadOwner(i) {
      const { orgId } = at(i, 'assignThreadOwner', true);
      return impl.assignOwner(orgId, tid(i.threadId), gateId('subjectId', i.subjectId));
    },

    // ── messages ────────────────────────────────────────────────────────────────────────────────
    async getMessagesPage(i) {
      const l = at(i, 'getMessagesPage');
      if (l.person) return { items: [] };
      const limit = whole('limit', i.limit, 1, 50);
      const before = i.before === undefined ? undefined : whole('before', i.before, 1, 1);
      const rows = await impl.messages(l.orgId, tid(i.threadId), { ...(before !== undefined ? { before } : {}), desc: true, limit: limit + 1 });
      const items = rows.slice(0, limit);
      return { items, ...(rows.length > limit ? { nextBefore: items[items.length - 1]!.seq } : {}) };
    },
    async portGetMessages(i) {
      const l = at(i, 'portGetMessages');
      if (l.person) return { items: [], total: 0 };
      const threadId = tid(i.threadId);
      const offset = i.cursor === undefined ? 0 : whole('cursor', Number(i.cursor), 0, 0);
      const limit = whole('limit', i.limit, 1, 50);
      const items = await impl.messages(l.orgId, threadId, { desc: false, offset, limit });
      const total = await impl.countMessages(l.orgId, threadId);
      return { items, total, ...(offset + items.length < total ? { nextCursor: String(offset + items.length) } : {}) } satisfies PortPage<MessageRead>;
    },
    async recentMessages(i) {
      const l = at(i, 'recentMessages');
      if (l.person) return [];
      const rows = await impl.messages(l.orgId, tid(i.threadId), { desc: true, limit: whole('n', i.n, 1, 6) });
      return rows.reverse();
    },
    async truncateAfterSeq(i) {
      const { orgId } = at(i, 'truncateAfterSeq', true);
      const threadId = tid(i.threadId);
      const n = await impl.truncate(orgId, threadId, whole('afterSeq', i.afterSeq, 0, 0));
      return n === 'not-live' ? live(orgId, threadId) : n;
    },
    async truncateAfterIndex(i) {
      const { orgId } = at(i, 'truncateAfterIndex', true);
      const threadId = tid(i.threadId);
      // Today (`agent-memory.ts:543-558`): -1 clears the thread; an index outside the recent window deletes nothing.
      let cut = 0;
      if (i.afterIndex !== -1) {
        if (!Number.isInteger(i.afterIndex) || i.afterIndex < -1) return 0;
        const window = (await impl.messages(orgId, threadId, { desc: true, limit: whole('recentN', i.recentN, 1, 6) })).reverse();
        if (i.afterIndex >= window.length) return 0;
        cut = window[i.afterIndex]!.seq;
      }
      const n = await impl.truncate(orgId, threadId, cut);
      return n === 'not-live' ? live(orgId, threadId) : n;
    },

    // ── working memory ──────────────────────────────────────────────────────────────────────────
    async getWorkingMemory(i) {
      const l = at(i, 'getWorkingMemory');
      const s = workingMemoryScopeOf(i.key);
      if (l.person || !s) return undefined;
      return (await impl.wmRead(l.orgId, { kind: s.kind, id: gateId('scopeId', s.id) }))?.data;
    },
    async setWorkingMemory(i) {
      const { orgId } = at(i, 'setWorkingMemory', true);
      await wmLoop(orgId, scopeOrRefuse('setWorkingMemory', i.key), () => i.data);
    },
    async deleteWorkingMemory(i) {
      const { orgId } = at(i, 'deleteWorkingMemory', true);
      return impl.wmDelete(orgId, scopeOrRefuse('deleteWorkingMemory', i.key));
    },
    async updateWorkingMemory(i) {
      const { orgId } = at(i, 'updateWorkingMemory', true);
      const s = i.scope;
      if (!s || (s.kind !== 'thread' && s.kind !== 'subject')) throw new StoreValueError('scope.kind', 'must be thread or subject');
      if (typeof i.merge !== 'function') throw new StoreValueError('merge', 'must be a function');
      return wmLoop(orgId, { kind: s.kind, id: gateId('scope.id', s.id) }, i.merge, i.runId === undefined ? undefined : gateId('runId', i.runId));
    },

    // ── observations ────────────────────────────────────────────────────────────────────────────
    async omState(i) {
      const l = at(i, 'omState');
      if (l.person) return undefined;
      const r = await impl.thread(l.orgId, tid(i.threadId));
      return r ? { observedSeq: r.omObservedSeq, observeSeq: r.omObserveSeq, reflectSeq: r.omReflectSeq, nextPos: r.omNextPos, incarnation: r.incarnation } satisfies OmState : undefined;
    },
    async commitObservation(i) {
      const { orgId } = at(i, 'commitObservation', true);
      const n = whole('n', i.n, 0, 0);
      const fromSeq = whole('fromSeq', i.fromSeq, 1, 1);
      const toSeq = whole('toSeq', i.toSeq, fromSeq, fromSeq);
      if (typeof i.text !== 'string') throw new StoreValueError('text', 'must be a text');
      const ids = (i.sourceSeqs ?? []).map((s) => String(whole('sourceSeqs[]', s, 1, 1)));
      return impl.commitObservation(orgId, { threadId: tid(i.threadId), n, fromSeq, toSeq, text: i.text, sourceIds: ids, pending: i.vectorPending === true });
    },
    async commitReflection(i) {
      const { orgId } = at(i, 'commitReflection', true);
      if (typeof i.text !== 'string') throw new StoreValueError('text', 'must be a text');
      const condense: Array<{ level: 0 | 1; seq: number }> = [];
      for (const id of i.sourceIds ?? []) {
        const p = parseObservationId(String(id));
        if (!p) throw new StoreValueError('sourceIds[]', `must be an observation id (obs-<n> or obs-r<n>), got ${JSON.stringify(id)}`);
        condense.push(p);
      }
      const ranged = i.fromSeq !== undefined && i.toSeq !== undefined;
      return impl.commitReflection(orgId, {
        threadId: tid(i.threadId), m: whole('m', i.m, 0, 0), text: i.text, sourceIds: (i.sourceIds ?? []).map(String),
        fromSeq: ranged ? whole('fromSeq', i.fromSeq, 1, 1) : null, toSeq: ranged ? whole('toSeq', i.toSeq, i.fromSeq!, i.fromSeq!) : null, pending: i.vectorPending === true, condense,
      });
    },
    async getObservations(i) {
      const l = at(i, 'getObservations');
      if (l.person) return [];
      const threadId = tid(i.threadId);
      return (await impl.observations(l.orgId, threadId)).map((r) => observationOf(threadId, r));
    },
    async putObservations(i) {
      const { orgId } = at(i, 'putObservations', true);
      const threadId = tid(i.threadId);
      if (!Array.isArray(i.observations)) throw new StoreValueError('observations', 'must be a list');
      const seen = new Set<string>();
      const rows = i.observations.map((o, n): ObservationPut => {
        const p = parseObservationId(String(o?.id));
        if (!p || p.level !== (o.level === 1 ? 1 : 0) || (o.level !== 0 && o.level !== 1)) throw new StoreValueError(`observations[${n}].id`, `must be obs-<n> (level 0) or obs-r<n> (level 1), got ${JSON.stringify(o?.id)} at level ${String(o?.level)}`);
        if (seen.has(o.id)) throw new StoreValueError(`observations[${n}].id`, `is given twice (${o.id})`);
        seen.add(o.id);
        if (typeof o.text !== 'string') throw new StoreValueError(`observations[${n}].text`, 'must be a text');
        const fromSeq = o.fromSeq ?? null; const toSeq = o.toSeq ?? null;
        return { level: p.level, seq: p.seq, text: o.text, fromSeq, toSeq, sourceIds: (o.sourceIds ?? []).map(String), condensed: o.condensed === true, createdAtMs: Number.isFinite(o.createdAt) ? Math.trunc(o.createdAt) : Date.now() };
      });
      if ((await impl.putObservations(orgId, threadId, rows)) === 'not-live') await live(orgId, threadId);
    },
    async pendingObservationVectors(i) {
      const l = at(i, 'pendingObservationVectors');
      if (l.person) return [];
      const rows = await impl.observations(l.orgId, tid(i.threadId), whole('limit', i.limit, 1, 50));
      return rows.map((r) => ({ level: r.level, seq: r.seq, text: r.text }));
    },
    async writeObservationVector(i) {
      const { orgId } = at(i, 'writeObservationVector', true);
      const threadId = tid(i.threadId);
      if (i.level !== 0 && i.level !== 1) throw new StoreValueError('level', 'must be 0 or 1');
      const seq = whole('seq', i.seq, 0, 0);
      const namespace = gateLabel('namespace', i.namespace) ?? null;
      const r = await impl.observationVector(orgId, threadId, i.level, seq, {
        vectorId: observationVectorId(threadId, i.level, seq), embedding: gateEmbedding('embedding', i.embedding), text: optText('text', i.text), metadata: i.metadata ?? null,
        namespace, subjectId: null, shared: false, threadId, doc: null, source: 'om',
      });
      return r === 'not-live' ? live(orgId, threadId) : r;
    },

    // ── vectors ─────────────────────────────────────────────────────────────────────────────────
    async writeVector(i) {
      const { orgId } = at(i, 'writeVector', true);
      await impl.writeVector(orgId, {
        vectorId: gateId('vectorId', i.vectorId), embedding: gateEmbedding('embedding', i.embedding), text: optText('text', i.text), metadata: i.metadata ?? null,
        namespace: gateLabel('namespace', i.namespace) ?? null, subjectId: gateLabel('owner', i.subjectId) ?? null, shared: i.shared === true, threadId: null,
        doc: optText('doc', i.doc), source: optText('source', i.source),
      });
    },
    async queryVectors(i) {
      const l = at(i, 'queryVectors');
      if (i.allOrganizations === true) refuseAllFromOrg(i, 'queryVectors', l.orgId);
      if (l.person) return [];
      const q = gateEmbedding('embedding', i.embedding);
      if (i.namespace === '') return [];
      const namespace = i.namespace === undefined ? undefined : gateId('namespace', i.namespace);
      const viewer = i.visibleTo === undefined ? undefined : gateId('visibleTo', i.visibleTo);
      const rows = await impl.vectorCandidates(i.allOrganizations === true ? null : l.orgId, { ...(i.noNamespace ? { namespace: null } : namespace !== undefined ? { namespace } : {}), ...(i.threadId !== undefined ? { threadId: tid(i.threadId) } : {}) });
      const matches = rows.filter((r) => (viewer === undefined || r.shared || r.subjectId === viewer) && (i.match === undefined || i.match(r.metadata))).map((r): VectorMatchRead => ({
        ...(i.allOrganizations === true && r.orgId !== undefined ? { orgId: r.orgId } : {}),
        id: r.vectorId, text: r.text ?? '', score: cosine(q, r.embedding),
        ...(r.metadata !== null && r.metadata !== undefined ? { metadata: r.metadata as Record<string, unknown> } : {}),
        ...(r.namespace !== null ? { namespace: r.namespace } : {}), ...(r.subjectId !== null ? { owner: r.subjectId } : {}), ...(r.shared ? { shared: true as const } : {}),
      }));
      // Today's `rankVectorMatches`: score descending, then the id in code-unit order.
      matches.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return matches.slice(0, whole('topK', i.topK, 1, 5));
    },
    async writeVectors(i) {
      const { orgId } = at(i, 'writeVectors', true);
      if (!Array.isArray(i.vectors)) throw new StoreValueError('vectors', 'must be a list');
      await impl.writeVectors(orgId, i.vectors.map((v, n) => ({
        vectorId: gateId(`vectors[${n}].vectorId`, v.vectorId), embedding: gateEmbedding(`vectors[${n}].embedding`, v.embedding), text: optText('text', v.text), metadata: v.metadata ?? null,
        namespace: gateLabel('namespace', v.namespace) ?? null, subjectId: gateLabel('owner', v.subjectId) ?? null, shared: v.shared === true, threadId: null,
        doc: optText('doc', v.doc), source: optText('source', v.source),
      })));
    },
    async vectorLength(i) {
      const l = at(i, 'vectorLength');
      return impl.vectorLength(l.orgId);
    },
    async deleteVectorsWhere(i) {
      const all = i.allOrganizations === true;
      const { orgId } = at(i, 'deleteVectorsWhere', true);
      if (all) refuseAllFromOrg(i, 'deleteVectorsWhere', orgId);
      const w: VectorWhere = {
        ...(i.ids !== undefined ? { ids: i.ids.map((x) => gateId('ids[]', x)) } : {}),
        ...(i.owner !== undefined ? { owner: gateId('owner', i.owner) } : {}),
        ...(i.noNamespace ? { namespace: null } : i.namespace !== undefined ? { namespace: gateId('namespace', i.namespace) } : {}),
        ...(i.threadId !== undefined ? { threadId: tid(i.threadId) } : {}),
      };
      if (w.ids !== undefined && w.ids.length === 0) return 0;
      // No condition removes nothing (today's `vectorDeletePlan`): never "every row".
      if (w.ids === undefined && w.owner === undefined && w.namespace === undefined && w.threadId === undefined && i.match === undefined) return 0;
      return impl.deleteVectorsWhere(all ? null : orgId, w, i.match);
    },
    async deleteVectors(i) {
      const { orgId } = at(i, 'deleteVectors', true);
      if (!Array.isArray(i.ids)) throw new StoreValueError('ids', 'must be a list');
      if (i.namespace === '') return 0;
      return impl.deleteVectors(orgId, i.ids.map((x) => gateId('ids[]', x)), i.namespace === undefined ? undefined : gateId('namespace', i.namespace));
    },

    // ── removal ─────────────────────────────────────────────────────────────────────────────────
    async purgeThread(i) {
      const { orgId } = at(i, 'purgeThread', true);
      const threadId = tid(i.threadId);
      const batch = whole('batchSize', i.batchSize, 1, 500);
      const ttl = i.tombstoneTtlMs === undefined ? undefined : whole('tombstoneTtlMs', i.tombstoneTtlMs, 1, 1);
      const start = await impl.purgeStart(orgId, threadId, { allowInFlight: i.allowInFlight === true });
      if (start.outcome === 'not-building') return { runs: [], rows: {}, found: false };
      if (start.outcome === 'refused') refusalOf(threadId, start.runs, false);
      // The run batches: each run of the thread by A6's T-DEL, children first, each with its `erased` tombstone.
      const runs: string[] = [];
      for (const r of [...start.runs].sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))) {
        runs.push(...(await impl.purgeRun(orgId, r.runId, i.sides ?? {}, ttl)));
      }
      if (start.outcome === 'no-thread' && !start.runs.length) {
        const rows = await purgeTables(orgId, threadId, batch, true);
        return { runs, rows, found: Object.values(rows).some((n) => n > 0) };
      }
      return { runs, rows: await purgeTables(orgId, threadId, batch, start.outcome === 'no-thread'), found: true };
    },
    async refusePurgeThread(i) {
      const { orgId } = at(i, 'refusePurgeThread', true);
      const threadId = tid(i.threadId);
      refusalOf(threadId, await impl.threadRunFlags(orgId, threadId), i.allowInFlight === true);
    },
    async purgeThreadState(i) {
      const { orgId } = at(i, 'purgeThreadState', true);
      return impl.threadState(orgId, tid(i.threadId));
    },
    async threadsWithState(i) {
      const { orgId } = at(i, 'threadsWithState', true);
      return impl.stateThreads(orgId);
    },
    async sweepBuildingThreads(i) {
      const { orgId } = at(i, 'sweepBuildingThreads', true);
      const horizon = whole('horizonMs', i.horizonMs, 0, DAY);
      const purged: string[] = [];
      for (const t of await impl.buildingThreads(orgId, horizon, whole('limit', i.limit, 1, 100))) {
        const s = await impl.purgeStart(orgId, t, { allowInFlight: false, buildingHorizonMs: horizon });
        if (s.outcome !== 'marked') continue;
        await purgeTables(orgId, t, 500);
        purged.push(t);
      }
      return { purged };
    },
    async sweepThreads(i) {
      const { orgId } = at(i, 'sweepThreads', true);
      const pick: IdlePick = { horizonMs: whole('olderThanMs', i.olderThanMs, 0, 0), ...(i.now !== undefined ? { nowMs: whole('now', i.now, 0, 0) } : {}) };
      const ids = await impl.idleThreads(orgId, pick, whole('limit', i.limit, 1, 1000));
      const purged: string[] = [];
      const kept: string[] = [];
      for (const t of ids) {
        // A run a living process holds keeps its thread, however long it has written nothing.
        const runIds = (await impl.threadRunFlags(orgId, t)).map((r) => r.runId);
        if (i.living && (await i.living(await impl.treeHolders(orgId, runIds))).size) { kept.push(t); continue; }
        // So does an unfinished run under one of them: a run that waits, or one with a call or a step whose effect nobody has told.
        if (await impl.unfinishedUnder(orgId, runIds)) { kept.push(t); continue; }
        // The start repeats the pick under the thread's lock (a turn since the pick keeps the thread), then the purge's own checks.
        const s = await impl.purgeStart(orgId, t, { allowInFlight: false, idle: pick });
        if (s.outcome === 'not-building' || s.outcome === 'no-thread') continue;
        if (s.outcome === 'refused') { kept.push(t); continue; }
        for (const r of [...s.runs].sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))) await impl.purgeRun(orgId, r.runId, {}, undefined, 'none');
        await purgeTables(orgId, t, 500);
        purged.push(t);
      }
      return { scanned: ids.length, purged, keptNoTs: 0, ...(kept.length ? { keptInFlight: kept } : {}), orphanThreadState: [] };
    },

    // ── copies ──────────────────────────────────────────────────────────────────────────────────
    async cloneThread(i) {
      const { orgId } = at(i, 'cloneThread', true);
      const src = tid(i.srcThreadId);
      const dst = gateId('newThreadId', i.newThreadId);
      if (src === dst) throw new StoreValueError('newThreadId', 'must differ from srcThreadId');
      const chunk = whole('chunk', i.chunk, 1, 1000);
      const want = i.resourceId === undefined ? undefined : gateId('resourceId', i.resourceId);
      // A RESUME (a `building` destination of this source) goes on with the destination's owner and never reads the
      // source's owner or `:hi` again; its chunks' SOURCE CHECK decides (P12 step 2, MC2).
      const before = await impl.thread(orgId, dst);
      const resume = before && before.state === 'building' && before.parentThreadId === src && (want === undefined || before.ownerSubjectId === want) ? before : undefined;
      // Step 1: a plain read of the source; not `live` refuses; THE OWNER RULE (MB3).
      const row = await impl.thread(orgId, src);
      if (!resume && (!row || row.state !== 'live')) throw new ThreadMissingError(src, !row || row.state === 'live' ? 'gone' : row.state);
      if (!resume && row!.ownerSubjectId !== null && want !== undefined && want !== row!.ownerSubjectId) {
        throw new ThreadCopyConflictError(dst, `the source names an end user, so it is cloned only to that user, not to "${want}"`);
      }
      const owner: CopyOwner = resume ? { kind: resume.ownerKind, subjectId: resume.ownerSubjectId } : row!.ownerSubjectId !== null ? { kind: 'user', subjectId: row!.ownerSubjectId }
        : want !== undefined ? { kind: 'user', subjectId: want } : { kind: row!.ownerKind === 'user' ? 'anonymous' : row!.ownerKind, subjectId: null };
      const step = { src, dst, owner };
      const s = await impl.cloneStart(orgId, { ...step, srcRow: resume ?? row! });
      const done = async (resumed: boolean, already: boolean): Promise<CopyAnswer> => ({ record: threadRecordOf((await impl.thread(orgId, dst))!), resumed, already });
      if (s.outcome === 'already') return done(false, true);
      for (;;) {
        const c = await impl.cloneChunk(orgId, { ...step, hi: s.hi, srcInc: s.srcInc, chunk });
        if (c === 'already') return done(s.outcome === 'resume', true);
        if (c === 'empty') break;
      }
      const f = await impl.cloneFinish(orgId, { ...step, hi: s.hi, srcInc: s.srcInc });
      return done(s.outcome === 'resume', f === 'already');
    },
    async importMessages(i) {
      const { orgId } = at(i, 'importMessages', true);
      const threadId = tid(i.threadId);
      const key = gateId('importKey', i.importKey);
      const c = i.caller;
      if (!c || (c.kind !== 'user' && c.kind !== 'staff' && c.kind !== 'unknown')) throw new StoreValueError('caller', 'must be a caller (user, staff or unknown)');
      if (c.kind === 'user') gateId('caller.id', c.id);
      const chunk = whole('chunk', i.chunk, 1, 500);
      // THE ITEMS, CHECKED BEFORE ANY WRITE (MD7).
      if (!Array.isArray(i.items)) throw new StoreValueError('items', 'must be a list');
      const explicit = i.items.length > 0 && i.items[0]!.seq !== undefined;
      let prev = 0;
      const items = i.items.map((m: ImportItem, n): MessagePut => {
        if ((m?.seq !== undefined) !== explicit) throw new ImportItemsError(threadId, `items[${n}]`, 'gives a position while another item does not (positions are given for every item or for none)');
        if (explicit) {
          if (!Number.isSafeInteger(m.seq) || m.seq! < 1 || m.seq! <= prev) throw new ImportItemsError(threadId, `items[${n}].seq`, `must be a whole number from 1, above the item before (${prev}); got ${String(m.seq)}`);
          prev = m.seq!;
        }
        if (typeof m.role !== 'string' || m.role === '') throw new ImportItemsError(threadId, `items[${n}].role`, 'must be a non-empty text');
        return { ...(explicit ? { seq: m.seq! } : {}), role: m.role, content: m.content ?? null, text: optText(`items[${n}].text`, m.text),
          embedding: m.embedding === undefined ? null : gateEmbedding(`items[${n}].embedding`, m.embedding), metadata: m.metadata ?? null };
      });
      const hi = explicit ? prev + 1 : null;
      const obs = importObservations(threadId, i.observations, hi);
      const newOwner: CopyOwner = c.kind === 'user' ? { kind: 'user', subjectId: c.id } : { kind: c.kind === 'staff' ? 'staff' : 'anonymous', subjectId: null };
      const plain = await impl.thread(orgId, threadId);
      let owner: CopyOwner = plain ? { kind: plain.ownerKind, subjectId: plain.ownerSubjectId } : newOwner;
      // THE START (MD1): the owner's marks are read for the owner a plain read found; another under the lock runs it again.
      let s = await impl.importStart(orgId, { threadId, key, owner, newOwner, caller: c, hi });
      for (let n = 0; s.outcome === 'again' && n < 8; n++) { owner = s.owner; s = await impl.importStart(orgId, { threadId, key, owner, newOwner, caller: c, hi }); }
      if (s.outcome === 'again') throw new ThreadCopyConflictError(threadId, 'its owner changed on each of 8 tries');
      const done = async (resumed: boolean, already: boolean): Promise<CopyAnswer> => ({ record: threadRecordOf((await impl.thread(orgId, threadId))!), resumed, already });
      if (s.outcome === 'already') return done(false, true);
      if (obs.length && !s.building) throw new ImportItemsError(threadId, 'observations', 'need explicit positions and a new thread (an export)');
      const step = { threadId, key, inc: s.inc, owner: s.owner };
      const n = items.length;
      let cur = s.cursor;
      if (n === 0 && !s.building && cur < 0) {
        const r = await impl.importChunk(orgId, { ...step, c: cur, items: [], last: true });
        if (r.outcome === 'already') return done(s.outcome === 'resume', true);
      }
      while (cur < n - 1) {
        const part = items.slice(cur + 1, cur + 1 + chunk);
        const ready = await embedded(part, i.embed);
        const r = await impl.importChunk(orgId, { ...step, c: cur, items: ready, last: !s.building && cur + part.length === n - 1 });
        if (r.outcome === 'already') return done(s.outcome === 'resume', true);
        cur = r.outcome === 'again' ? r.cursor : cur + part.length;
      }
      if (s.building && (await impl.importFinish(orgId, { ...step, observations: obs })) === 'already') return done(s.outcome === 'resume', true);
      return done(s.outcome === 'resume', false);
    },

    // ── the builders' steps ─────────────────────────────────────────────────────────────────────
    async builderLimit(i) {
      const l = at(i, 'builderLimit');
      return impl.builderLimit(l.orgId, gateId('trigger.runId', i.trigger?.runId));
    },
    async builderStepAnswer(i) {
      const { orgId } = at(i, 'builderStepAnswer');
      const k = builderKey(i);
      return impl.builderStored(orgId, k.threadId, k.key);
    },
    async claimBuilderStep(i) {
      const { orgId } = at(i, 'claimBuilderStep', true);
      return impl.builderClaim(orgId, { ...builderKey(i), holdId: gateId('holdId', i.holdId), processId: i.processId === undefined ? null : gateId('processId', i.processId), trigger: i.trigger ? gateId('trigger.runId', i.trigger.runId) : null });
    },
    async answerBuilderStep(i) {
      const { orgId } = at(i, 'answerBuilderStep', true);
      if (typeof i.record !== 'object' || i.record === null) throw new StoreValueError('record', 'must be an object');
      return impl.builderAnswer(orgId, {
        ...builderKey(i), holdId: gateId('holdId', i.holdId), claimNo: whole('claimNo', i.claimNo, 1, 1), inc: gateId('incarnation', i.incarnation), record: i.record,
        spend: i.spend ? gateSpend(i.spend) : null,
        trigger: i.trigger ? { runId: gateId('trigger.runId', i.trigger.runId), rootId: i.trigger.requestRootId === undefined ? null : gateId('trigger.requestRootId', i.trigger.requestRootId) } : null,
      });
    },
    async observationEmbedding(i) {
      const { orgId } = at(i, 'observationEmbedding', true);
      const threadId = tid(i.threadId);
      if (i.level !== 0 && i.level !== 1) throw new StoreValueError('level', 'must be 0 or 1');
      const key = `proc:vec:${i.level}:${whole('seq', i.seq, 0, 0)}`;
      const memo = await impl.vecMemoRead(orgId, threadId, key);
      if (memo) return memo;
      // The embed call is paid: a thread that is not live is refused BEFORE it is made (a plain read). The write's
      // check under the thread's lock stays the fence: a thread deleted between the two is still refused there.
      const th = await impl.thread(orgId, threadId);
      if (!th) throw new ThreadMissingError(threadId, 'gone');
      if (th.state !== 'live') throw new ThreadMissingError(threadId, th.state);
      const v = gateEmbedding('embedding', await i.compute());
      const w = await impl.vecMemoWrite(orgId, threadId, key, v);
      return w === 'not-live' ? live(orgId, threadId) : w;
    },

    // ── recall (P9) ─────────────────────────────────────────────────────────────────────────────
    async recallMessages(i) {
      const l = at(i, 'recallMessages');
      if (l.person) return [];
      const q = gateEmbedding('embedding', i.embedding);
      if (!q.some((x) => x !== 0)) return [];
      const threadId = tid(i.threadId);
      const rows = await impl.recallCandidates(l.orgId, i.subjectId !== undefined ? { subjectId: gateId('subjectId', i.subjectId) } : { threadId });
      const threshold = i.threshold ?? 0;
      let cand = rows.filter((m) => m.embedding?.some((x) => x !== 0)).map((m) => ({ m, score: cosine(q, m.embedding!) })).filter((c) => c.score > 0 && c.score >= threshold);
      if (i.filter) cand = cand.filter((c) => matchFilter(c.m.metadata, i.filter!));
      cand.sort((a, b) => b.score - a.score);
      const hits = cand.slice(0, whole('topK', i.topK, 1, 3));
      const r = typeof i.messageRange === 'number' ? { before: i.messageRange, after: i.messageRange } : { before: i.messageRange?.before ?? 0, after: i.messageRange?.after ?? 0 };
      const before = Math.max(0, Math.trunc(r.before)); const after = Math.max(0, Math.trunc(r.after));
      const picked = new Map<string, RecalledMessage>();
      if (before || after) {
        for (const h of hits) for (const m of await impl.messageSpan(l.orgId, h.m.threadId, h.m.seq - before, h.m.seq + after)) picked.set(`${m.threadId}\u0000${m.seq}`, m);
      }
      for (const h of hits) picked.set(`${h.m.threadId}\u0000${h.m.seq}`, { ...h.m, score: h.score });
      return [...picked.values()].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    },
    async portRecall(i) {
      const o = i.opts ?? {};
      const person = o.scope === 'resource' && o.resourceId ? o.resourceId : undefined;
      return ops.recallMessages({
        ...(i.via !== undefined ? { via: i.via } : {}), ...(i.orgId !== undefined ? { orgId: i.orgId } : {}), threadId: i.threadId, embedding: i.embedding,
        ...(person !== undefined ? { subjectId: person } : {}), ...(o.topK !== undefined ? { topK: o.topK } : {}), ...(o.threshold !== undefined ? { threshold: o.threshold } : {}),
        ...(o.messageRange !== undefined ? { messageRange: o.messageRange } : {}), ...(o.filter !== undefined ? { filter: o.filter } : {}),
      } as never);
    },
  };
  return ops;
}

function builderKey(i: { threadId: unknown; builder: unknown; n: unknown }): BuilderKey {
  if (i.builder !== 'observe' && i.builder !== 'reflect') throw new StoreValueError('builder', 'must be observe or reflect');
  const n = whole('n', i.n as number, 0, 0);
  return { threadId: gateId('threadId', i.threadId), key: `${i.builder}:${n}`, builder: i.builder, n };
}

function gateSpend(s: { inputTokens: number; outputTokens: number; totalTokens?: number; costUsd: string; model?: string }): BuilderSpend {
  const input = whole('spend.inputTokens', s.inputTokens, 0, 0);
  const output = whole('spend.outputTokens', s.outputTokens, 0, 0);
  const total = whole('spend.totalTokens', totalOf({ inputTokens: input, outputTokens: output, ...(s.totalTokens !== undefined ? { totalTokens: s.totalTokens } : {}) }), 0, 0);
  return { input, output, total, cost: money('spend.costUsd', s.costUsd), model: s.model === undefined ? null : gateId('spend.model', s.model) };
}

/** MB16: the embeddings of a chunk's items that have a text and none, computed before its transaction. */
async function embedded(part: readonly MessagePut[], embed: ((texts: string[]) => Promise<number[][]>) | undefined): Promise<MessagePut[]> {
  const need = part.map((m, n) => (m.embedding === null && m.text !== null ? n : -1)).filter((n) => n >= 0);
  if (!embed || !need.length) return [...part];
  const vs = await embed(need.map((n) => part[n]!.text!));
  if (!Array.isArray(vs) || vs.length !== need.length) throw new StoreValueError('embed', `must return one embedding per text (${need.length}), got ${Array.isArray(vs) ? vs.length : typeof vs}`);
  const out = [...part];
  need.forEach((n, k) => { out[n] = { ...out[n]!, embedding: gateEmbedding('embed()[]', vs[k]) }; });
  return out;
}

/** P13's observations, CHECKED BEFORE ANY WRITE (MD7): today's ids, `from_seq <= to_seq`, level 0 below `:hi`, no repeat, sources of this import. */
function importObservations(threadId: string, given: readonly ObservationRead[] | undefined, hi: number | null): ObservationPut[] {
  if (given === undefined) return [];
  if (!Array.isArray(given)) throw new StoreValueError('observations', 'must be a list');
  if (given.length && hi === null) throw new ImportItemsError(threadId, 'observations', 'need explicit positions and a new thread (an export)');
  const seen = new Set<string>();
  const level0 = new Set<number>();
  const out = given.map((o, n): ObservationPut => {
    const p = parseObservationId(String(o?.id));
    if (!p || p.level !== o.level) throw new ImportItemsError(threadId, `observations[${n}].id`, `must be obs-<n> (level 0) or obs-r<n> (level 1), got ${JSON.stringify(o?.id)} at level ${String(o?.level)}`);
    if (seen.has(o.id)) throw new ImportItemsError(threadId, `observations[${n}].id`, `is given twice (${o.id})`);
    seen.add(o.id);
    if (typeof o.text !== 'string') throw new ImportItemsError(threadId, `observations[${n}].text`, 'must be a text');
    const fromSeq = o.fromSeq ?? null; const toSeq = o.toSeq ?? null;
    if (p.level === 0 && (fromSeq === null || toSeq === null)) throw new ImportItemsError(threadId, `observations[${n}]`, 'is level 0 and needs fromSeq and toSeq');
    if (fromSeq !== null && toSeq !== null && (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 1 || fromSeq > toSeq)) throw new ImportItemsError(threadId, `observations[${n}]`, `has fromSeq ${fromSeq} and toSeq ${toSeq}`);
    if (toSeq !== null && toSeq >= hi!) throw new ImportItemsError(threadId, `observations[${n}].toSeq`, `must be below the last position + 1 (${hi}), got ${toSeq}`);
    if (p.level === 0) level0.add(p.seq);
    return { level: p.level, seq: p.seq, text: o.text, fromSeq, toSeq, sourceIds: (o.sourceIds ?? []).map(String), condensed: o.condensed === true, createdAtMs: Number.isFinite(o.createdAt) ? Math.trunc(o.createdAt) : Date.now() };
  });
  out.forEach((o, n) => {
    if (o.level !== 1) return;
    for (const id of o.sourceIds as string[]) {
      const p = parseObservationId(id);
      if (!p || p.level !== 0 || !level0.has(p.seq)) throw new ImportItemsError(threadId, `observations[${n}].sourceIds`, `must name level-0 observations of this import, got ${JSON.stringify(id)}`);
    }
  });
  return out;
}

/** An `erasing` person or a `purging`/`purged` organization refuses a memory write (R13 THE OWNER'S MARKS). */
export function refuseOwnerMarked(orgId: string, marks: { person?: { state: string }; organization?: { status: string } }, subjectId: string | undefined): void {
  if (marks.person?.state === 'erasing') throw new MemoryOwnerDeletedError(orgId, subjectId ?? '', 'erasing');
  if (marks.organization && marks.organization.status !== 'active') throw new MemoryOwnerDeletedError(orgId, '', marks.organization.status);
}

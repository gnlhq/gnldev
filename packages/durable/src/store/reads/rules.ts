// The read side's rules, the same on every store (plan A14): the summary a run's row gives (§9g.1 (1), (3)), the
// keyset cursors, the run-id prefix as a byte range, and the window key of a windowed call (§9g.1 (9), PL98i, PL119).
import { StoreValueError } from '../errors.js';
import { displayMillis, exactTime, isExactTime, type ExactTime, type TimeFamily } from '../time.js';
import type { ReadRunStatus, RunSummaryRead } from './types.js';
import { STEP_CLAIM_TTL_MS } from '../tool-calls/doubt.js';

/** A run's row as every list reads it (the page's `run_details.work_key` joined by key). */
export interface RunRow {
  /** `runs.org_id`: named on a read across organizations (`Across`). */
  readonly orgId: string;
  readonly runId: string;
  readonly status: ReadRunStatus;
  readonly modelSteps: number;
  readonly toolCalls: number;
  readonly threadId: string | null;
  readonly kind: string | null;
  readonly entityName: string | null;
  readonly subjectId: string | null;
  readonly parentRunId: string | null;
  /** `runs.family_root_id`: the run itself unless it was forked or handed over from another. */
  readonly familyRootId: string | null;
  readonly workKey: string | null;
  /** `suspended_count` less `waiting_children`: what the run itself waits for. Not in the summary. */
  readonly ownWaits: number;
  /** `runs.waiting_children`: the delegated runs directly under it that wait. */
  readonly waitingChildren: number;
  readonly createdAt: ExactTime;
}

/** The summary of a run's row: each field ABSENT when its column is NULL; `agent` only for `kind = 'agent'` (PL95e). */
export function summaryOf(r: RunRow): RunSummaryRead {
  return {
    runId: r.runId, status: r.status, modelSteps: r.modelSteps, toolCalls: r.toolCalls,
    ...(r.threadId !== null ? { threadId: r.threadId } : {}),
    ...(r.kind === 'agent' && r.entityName !== null ? { agent: r.entityName } : {}),
    ...(r.subjectId !== null ? { resourceId: r.subjectId } : {}),
    ...(r.workKey !== null ? { workKey: r.workKey } : {}),
    ...(r.parentRunId !== null ? { parentRunId: r.parentRunId } : {}),
    ...(r.waitingChildren > 0 ? { waitingChildren: r.waitingChildren } : {}),
    createdAt: displayMillis(r.createdAt),
  };
}

/** The summary of a run read across organizations (`Across`): its organization named too. */
export function acrossSummaryOf(r: RunRow): RunSummaryRead {
  return { ...summaryOf(r), orgId: r.orgId };
}

export const STATUSES: readonly ReadRunStatus[] = ['completed', 'suspended', 'failed', 'running', 'canceled', 'pending'];
export const OPEN_STATUSES: readonly ReadRunStatus[] = ['canceled', 'suspended', 'failed', 'running', 'pending'];

/**
 * A status filter as the set of statuses a run may have (`status` and `statuses` both apply, today's
 * `matchesRunFilter`); `undefined` for no filter; an empty set matches nothing. An unknown status matches nothing.
 */
export function statusSet(f: { readonly status?: ReadRunStatus; readonly statuses?: readonly ReadRunStatus[] }): ReadRunStatus[] | undefined {
  let set: ReadRunStatus[] | undefined;
  if (f.statuses !== undefined) set = [...new Set(f.statuses)].filter((s) => STATUSES.includes(s));
  if (f.status !== undefined) set = (set ?? [...STATUSES]).filter((s) => s === f.status);
  return set;
}

// ── the cursors ──────────────────────────────────────────────────────────────────────────────────────

/** A stored time as cursor text: the store's own value, exactly (Postgres and MySQL keep microseconds). */
function timeText(t: ExactTime): string {
  return t.raw instanceof Date ? String(t.raw.getTime()) : String(t.raw);
}
function timeFrom(family: TimeFamily, text: unknown): ExactTime {
  if (typeof text !== 'string') throw new TypeError('bad time');
  switch (family) {
    case 'sqlite': if (!/^-?\d+$/.test(text)) throw new TypeError('bad time'); return exactTime('sqlite', BigInt(text));
    case 'mongodb': if (!/^-?\d+$/.test(text)) throw new TypeError('bad time'); return exactTime('mongodb', new Date(Number(text)));
    default: return exactTime(family, text);
  }
}

/** A keyset position: the last row's exact time and its key's other parts. */
export interface Position { readonly at: ExactTime; readonly keys: readonly (string | number)[] }

/**
 * A cursor: `<tag>1:` and base64url of `[family, time, ...keys]`. OPAQUE (today's `Page` contract): the store
 * family is in it, so a cursor of another store kind is refused, never read as a time it is not.
 */
export function encodeCursor(tag: string, p: Position): string {
  if (!isExactTime(p.at)) throw new TypeError('@gnldev/durable: a cursor holds a time the store read');
  return `${tag}1:${Buffer.from(JSON.stringify([p.at.family, timeText(p.at), ...p.keys]), 'utf8').toString('base64url')}`;
}

/** The position of a cursor this store handed out; anything else is refused with today's kind of message. */
export function decodeCursor(tag: string, cursor: string | undefined, family: TimeFamily, keyKinds: readonly ('s' | 'n')[]): Position | undefined {
  if (cursor === undefined || cursor === '') return undefined;
  const refuse = (): never => {
    throw new StoreValueError('cursor', `'${cursor}' is not a cursor of this list — pass back a page's nextCursor verbatim, or omit it for the first page.`);
  };
  if (typeof cursor !== 'string' || !cursor.startsWith(`${tag}1:`)) return refuse();
  let parts: unknown;
  try { parts = JSON.parse(Buffer.from(cursor.slice(tag.length + 2), 'base64url').toString('utf8')); } catch { return refuse(); }
  if (!Array.isArray(parts) || parts.length !== keyKinds.length + 2 || parts[0] !== family) return refuse();
  const keys = parts.slice(2);
  if (!keys.every((k, i) => (keyKinds[i] === 's' ? typeof k === 'string' : Number.isSafeInteger(k)))) return refuse();
  try { return { at: timeFrom(family, parts[1]), keys: keys as (string | number)[] }; } catch { return refuse(); }
}

// ── the run-id prefix as a byte range ────────────────────────────────────────────────────────────────

/**
 * The exclusive upper end of the ids that start with `prefix`, in BYTE order (the stores' id order: `COLLATE "C"`,
 * VARBINARY, SQLite's BINARY, MongoDB's simple collation; UTF-8's byte order is code point order): the prefix with
 * its last code point raised by one, or the last dropped where it is the highest; `undefined` when nothing is
 * above (an empty prefix or all highest code points: no upper end).
 */
export function prefixUpper(prefix: string): string | undefined {
  const cps = Array.from(prefix);
  while (cps.length) {
    const last = cps.pop()!.codePointAt(0)!;
    let next = last + 1;
    if (next >= 0xd800 && next <= 0xdfff) next = 0xe000;
    if (next <= 0x10ffff) return cps.join('') + String.fromCodePoint(next);
  }
  return undefined;
}

// ── the gates ────────────────────────────────────────────────────────────────────────────────────────

/** A page size: a whole number from `min` (default 1) up to `max`; absent: `dflt`. */
export function pageSize(field: string, v: number | undefined, dflt: number, max = Number.MAX_SAFE_INTEGER - 1, min = 1): number {
  if (v === undefined) return dflt;
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new StoreValueError(field, `must be a whole number from ${min} to ${max}, got ${v}`);
  return v;
}

// ── the window key (§9g.1 (9)) ───────────────────────────────────────────────────────────────────────

/** A call row's columns the awaited call's key is rebuilt from. */
export interface AwaitedCall {
  readonly runId: string;
  readonly toolCallId: string;
  readonly sourceScopeKind: string | null;
  readonly sourceScopeId: string | null;
  readonly sourceToolName: string | null;
  readonly argsHashHex: string | null;
}

/**
 * The key `pending()` names for the awaited call: `<runId>:tool:<toolCallId>` for a call-mode call; for a WINDOWED call
 * (its row's `source_*` set) today's WINDOW key, rebuilt from the row: `xreq:<scope>:args-<tool>-<hash>`,
 * `xthr:<scope>:args-…`, `xrun:args-…` by `source_scope_kind` (`journal.ts:291-294, 322-330, 344-348`), and the run's
 * own window `<runId>:tool:args-<tool>-<hash>` (today's args-mode key).
 */
export function awaitsKeyOf(c: AwaitedCall): string {
  if (c.sourceScopeKind === null || c.sourceToolName === null || c.argsHashHex === null) return `${c.runId}:tool:${c.toolCallId}`;
  const tail = `args-${c.sourceToolName}-${c.argsHashHex}`;
  switch (c.sourceScopeKind) {
    case 'request': return `xreq:${c.sourceScopeId ?? ''}:${tail}`;
    case 'thread': return `xthr:${c.sourceScopeId ?? ''}:${tail}`;
    case 'org': return `xrun:${tail}`;
    default: return `${c.runId}:tool:${tail}`;
  }
}

/** Two exact times of one store, in order (SQLite's integer, MongoDB's Date, Postgres's and MySQL's fixed-width UTC text). */
export function cmpExact(a: ExactTime, b: ExactTime): number {
  const x = a.raw instanceof Date ? BigInt(a.raw.getTime()) : a.raw;
  const y = b.raw instanceof Date ? BigInt(b.raw.getTime()) : b.raw;
  if (typeof x === 'string' || typeof y === 'string') return String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The byte order of two ids (the result of `pending()` is sorted by `(org_id, run_id)` so, `COLLATE "C"`). */
export function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

// ── the workflow steps in doubt ──────────────────────────────────────────────────────────────────────

/** A workflow step's claim whose effect nobody has told (tool-calls/doubt.ts), with its run. */
export interface DoubtfulStep {
  readonly runId: string;
  readonly status: ReadRunStatus;
  readonly workflow: string | null;
  readonly parentRunId: string | null;
  readonly stepKey: string;
  readonly state: 'running' | 'failed';
  readonly attempts: number;
  readonly claimedAt: number;
  /** Its claim is still inside its life: a body may be at work, nothing is asked yet. */
  readonly inFlight: boolean;
  /** What the step's error said, when the run waits for this answer (a wait `outcome:<step key>` holds it). */
  readonly message?: string;
}

/** The wait a workflow keeps for a step in doubt. */
export const OUTCOME_WAIT = 'outcome:';

export function doubtfulStep(x: Omit<DoubtfulStep, 'inFlight' | 'message'> & { readonly claimTtlMs: number | null; readonly nowMs: number }, waits: ReadonlyMap<string, unknown>): DoubtfulStep {
  const { claimTtlMs, nowMs, ...rest } = x;
  const message = (waits.get(JSON.stringify([x.runId, OUTCOME_WAIT + x.stepKey])) as { message?: unknown } | null | undefined)?.message;
  return { ...rest, inFlight: x.state === 'running' && nowMs - x.claimedAt < (claimTtlMs ?? STEP_CLAIM_TTL_MS), ...(typeof message === 'string' ? { message } : {}) };
}
export const byClaim = (a: DoubtfulStep, b: DoubtfulStep): number => a.claimedAt - b.claimedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : a.stepKey < b.stepKey ? -1 : 1);

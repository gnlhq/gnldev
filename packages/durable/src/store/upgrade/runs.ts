// THE RUN'S OWN RECORDS (plan A15, the step `legacy-runs`): each 0.18 run, found by its row in the renamed
// `gnl_runs` (read by its key, page by page), moved into its `runs` row, its `run_details` row and its model steps'
// `steps` rows, in ONE transaction per run (first wins on the `runs` row: a run already moved is skipped whole, so a
// kill at any statement resumes). Its records are read from today's journal by its key prefix only.
//
// The rules this step carries (the plan's revision 22):
//   U-1 THE RUN'S COUNTERS (design §4.1 THE UPGRADE FROM 0.18 OF THE COUNTERS, PL107a): `model_steps` = the number of
//       the run's model records and `tool_calls` the number of its tool records (`summarizeRun`, `journal.ts:1454-1463`);
//       `input_tokens`, `output_tokens` = the sums over its model records by `usageAndCostFromModelValue`, priced by the
//       store's effective `__pricing__` (`pricingTableOf`, the run's scope); `total_tokens`, `cost_usd` the same
//       sums EXCEPT where today's limits counters record exists (`<runId>:proc:__gnl_limits_counters`, the `incrBy`
//       counter or an earlier plain record, `limits.ts:496-507`): then its `totalTokens` and `costUsd` WIN, plus each
//       model record at or past its `modelStepsSeen` that is not partial; `succeeded_tool_calls` from the record
//       (0 without one: today nothing reads it then). For an ENDED run (`completed`, `failed`, `canceled`) the
//       `counted_*` columns are its counters and `counted_once` is true, so its next ending adds only later spend.
//   U-2 THE PARTIAL MARKS (§4.3 THE PARTIAL MARKS AT UPGRADE): `steps.partial` = the record's own `partial === true`;
//       `estimate_charged` = true when the counters record's `modelStepsSeen` is past the step, or when the partial
//       record carries its own usage and the sums above include it; false otherwise (and for a full record).
//   U-3 THE UNSTAMPED INPUT RECORD (§4.2 THE UNSTAMPED RECORD AT THE UPGRADE; §4.1 owner record stamp, PL107b): the
//       `:input` record, stamped or not, becomes the run's `run_details` row (`input` = its `prompt`, `messages`,
//       `system`, NULL when it holds none; `input_at` its `at`); the owner as today's `recordOwner` reads it (staff
//       for an unstamped record), `kind` as today's `kindOf`, `owner_recorded` = today's `isVersionedRecord` (false
//       for a run with records and no `:input`). Each unstamped record is listed in the report (the residual PL111c).
// `ord` and `next_ord` (PL55a): each model record's place in today's stored order of the run's model and tool
// records (`ord, created_at, key`, `journal.ts:798`); `next_ord` = the count of those records.
// A15b, in the same transaction: the run's own tool records, pointers, compensation and late reports (calls.ts);
// THE RUN'S LIMITS (`<runId>:cfg:limits` and the record's own `limits`, design §4.2, IN10 (a), F-b14) into the limit
// columns of `run_details`, `limits_source` = `birth` (the record says), `legacy_row` (the `cfg:limits` row today
// reads when it does not) or `legacy_absent` (neither), each value by admission's own column rule (`limitValue`:
// 0 kept as 0, `maxTokens` rounded down, `maxConcurrency` up, V16); a record whose limits today refuses to read
// (`RunLimitsUnreadableError`) keeps no limit values, is marked `limits_source = 'legacy_unreadable'` so every later
// entry refuses it as today (ruling K2-1), and is listed (`limitsUnreadable`). THE TOMBSTONE CHECK at the
// insert (D:5304-5308, PL31, PL56l): an `erased` row refuses the run (not moved, listed); a `swept` row is passed and
// left in place beside a run whose `:input` holds a request, as today, and refuses any other (listed). THE DEEP
// PARENT CHAIN: the request root is looked for at most 64 runs up; a longer chain is cut there and listed.
// THE MEMORY PROVENANCE (PL108 minor 11; design §9g.3 NUMBERS INSIDE STORED CONTENT (a)): the run's `:memctx` record
// becomes `run_details.memory_layout`, with 1 added to the `seq` of every `RecalledMessageRef` in it (`recalled`,
// `recent`, `dropped`, `memory.ts:16-67`): the messages are renumbered from 1, so the ref names the same message.
// THE MODEL CHOICE (I:23, design §8 "record the model choice"): the run's `<runId>:cfg:model` record (`{ spec }`, the
// fallback chain's first successful candidate, which 0.18's `withModelFallback` claimed) becomes `run_details.model_config`
// in the form `recordModelChoice` writes (`{ spec }`), so the upgraded run's next `withModelFallback` tries only that
// candidate, as 0.18 did, instead of the candidates in order again. It goes in with the `run_details` row, so it is first
// wins with it (a run already moved is skipped whole). A value with no `spec` text the store can hold, or one held by a
// run with no `run_details` row (no `:input` record: the runtime records no choice for such a run either), is not
// carried and is listed (`modelChoiceUnreadable`).
// THE RUN'S MARKS (I:9, I:10, I:35; `carriedMarks` below): the run's taint slots into `run_taints`, its loop chain into
// the `runs` row's `loop_*` columns, its incidents into `steps` rows of kind `incident`, in the run's one transaction,
// each as the runtime writes it; a record the store cannot hold is not carried and the run is listed (`marksUnreadable`).
// An upgraded tainted run in progress stays tainted, and its loop chain and incidents read as 0.18 left them.
// THE HANDOFF MARKER (EKSİK 7d): `<run>:rollover`'s `to` becomes the run row's `rolled_over_to` (in the run's insert), so
// the upgraded source's next `rolloverRun` hands over to the same run; a marker with no run id is listed (`marksUnreadable`).
// THE OUTCOME RECORD and THE MODEL CLAIMS (A15 remainder; design §9g.1 (4) and (7), §8 "write a run's outcome"): `<run>:outcome`'s `at`,
// `attempt` and (for `failed`) error fields become `runs.outcome_at`, `outcome_attempt`, `outcome_error`; `proc:__gnl_model_claim:<n>`'s
// `reqHash` becomes the step's `req_hash`, and a claim with no model record becomes a `steps` row of its claim columns (state,
// `claim_started_at`, holder process and hold, `req_hash`) with no payload: not answered, not in `readRun`, as today.
// THE RUN'S OWN SMALL RECORDS (I:6, I:20, I:21, I:34; records.ts): its processor steps and reports, its network route,
// veto and step records and its score memos become `steps` rows of their kinds, under the same step keys, in the run's
// one transaction; a record the store cannot hold is not carried and the run is listed (`recordsUnreadable`).
// NOT MOVED HERE (the report counts them under `deferred`): the run's families no step carries yet; the records the later
// steps carry (`legacy-sides`' marks, `legacy-questions`' approvals, `legacy-request-totals`' total) are not counted.
import { createHash } from 'node:crypto';
import { usageAndCostFromModelValue } from '../../cost.js';
import { upgradeFormat } from '../../format.js';
import { isVersionedRecord } from '../../journal.js';
import { PRICING_KEY, pricingTableOf, type PricingDoc } from '../../pricing.js';
import { recordOwner, STAFF } from '../../run-identity.js';
import type { Caller } from '../../identity-types.js';
import { moveRunCountIn, newRunValues, recordRunChangeIn } from '../admission/sql.js';
import { moveRunCountInMongo, newRunDoc, recordRunChangeInMongo } from '../admission/mongo.js';
import { deriveStatus, ownerColumns, startedByOfId } from '../admission/rules.js';
import { mongoBytes, mongoMoney, type MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { modelStepKey, moneyOfUsd } from '../steps/rules.js';
import type { ExactTime } from '../time.js';
import { gateId } from '../values.js';
import type { RunKind } from '../../run-identity.js';
import { protectionsOfLegacyRow, protectionsOfRecord, type RunProtections } from '../../recorded-protections.js';
import { LIMIT_COLUMNS, limitValue } from '../admission/rules.js';
import type { RunLimitColumns } from '../admission/types.js';
import type { KeyRing } from '../keys.js';
import { tombstoneCheckInMongo } from '../owners/mongo.js';
import { tombstoneCheckIn } from '../owners/sql.js';
import type { TombstoneCheck } from '../owners/types.js';
import { insertCallsMongo, insertCallsSql, insertRowsMongo, insertRowsSql, mongoCells, placesRecord, sqlCells, planRunCalls, taskSpecCall, type CallsPlan } from './calls.js';
import { placesWorkflowRecord, planWorkflow, type WorkflowPlan } from './workflow.js';
import { placesSideRecord } from './sides.js';
import { placesQuestionRecord } from './questions.js';
import { placesRequestTotalRecord } from './request-totals.js';
import { placesTriggerRecord } from './triggers.js';
import { placesUsageRecord } from './metrics.js';
import { carriedTime, jsonValue, scopeOf, scopedKey, whole } from './carry.js';
import { payloadText, payloadTextOrNull } from '../values.js';
import { journalValue, legacyJournalScopes, legacyTableExists, readLegacyPage, readLegacyRange, LEGACY_PAGE, type LegacyRow } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';
import { carriedEvents, carriedRecords, placesEvent, placesRunRecord, type CarriedRecord } from './records.js';

const LIMITS_COUNTERS = 'proc:__gnl_limits_counters';
/** An agent run's cancel flag (`cancelAgentRun`, `{ at, reason? }`, first cancel wins) → `canceled_at`, `cancel_reason`, `canceled_by = 'caller'`. */
const CANCEL_FLAG = 'proc:__gnl_canceled';
/** 0.18's handoff marker on a rolled-over run (`<run>:rollover` → `{ to, at }`, rollover.ts `rolloverKey`). */
const ROLLOVER = 'rollover';
const MODEL_CLAIM = /^proc:__gnl_model_claim:(\d+)$/;
const OUTCOME_ERROR_KEYS = ['error', 'errorName', 'errorCode', 'errorStatus', 'errorUrl', 'errorBody', 'errorModel', 'errorProvider'] as const;
/** A claim's `reqHash` (16 lower-case hex, today's `argsHash`) as the column's bytes; anything else is not carried. */
const hashBytes = (v: unknown): Buffer | null => (typeof v === 'string' && v.length > 0 && /^(?:[0-9a-f]{2})*$/.test(v) ? Buffer.from(v, 'hex') : null);
const ENDED = new Set(['completed', 'failed', 'canceled']);
/** How far up a chain of `parentRunId` the request root is looked for (a chain longer than this is cut, and listed). */
const ROOT_DEPTH = 64;

export interface RunsMoveReport {
  readonly moved: number;
  /** Runs already moved (a page replayed after a kill). */
  readonly existed: number;
  /** U-3's residual (PL111c): the runs whose `:input` record carried no format stamp, by 0.18 id. */
  readonly unstampedInputs: readonly string[];
  /** Runs with records and no `:input` record (owner staff, `owner_recorded` false), by 0.18 id. */
  readonly recordless: readonly string[];
  /** 0.18 run ids the new store refuses (an id over its limit), not moved. */
  readonly unplaced: readonly string[];
  /** The run records this step does not move, by family (`tool`, `cfg`, `proc`, …), for the later conversions. */
  readonly deferred: Readonly<Record<string, number>>;
  /** Runs whose chain of `parentRunId`s is longer than ROOT_DEPTH: the request root is the 64th run up (listed). */
  readonly deepChains: readonly string[];
  /** Runs THE TOMBSTONE CHECK refused (not moved), with the tombstone's kind. */
  readonly tombstoned: ReadonlyArray<{ readonly runId: string; readonly kind: 'erased' | 'swept' }>;
  /** Runs whose recorded limits today's reader refuses (no limit values; `limits_source = 'legacy_unreadable'`, refused at every entry). */
  readonly limitsUnreadable: readonly string[];
  /** Runs whose `cfg:model` record was not carried (no `spec` text the store holds, or no `run_details` row for it), by 0.18 id. */
  readonly modelChoiceUnreadable: readonly string[];
  /** Runs one of whose taint, loop-chain or incident records was not carried (a value the store cannot hold), by 0.18 id. */
  readonly marksUnreadable: readonly string[];
  /** Runs one of whose processor, network or score-memo records was not carried (no object, or a key the store refuses), by 0.18 id. */
  readonly recordsUnreadable: readonly string[];
  /** Calls whose pointer names another window key than their mirror (the mirror's wins). */
  readonly pointerMismatch: readonly string[];
  /** Compensation records with no tool record of their suffix (not carried). */
  readonly compOrphans: readonly string[];
  /** Runs whose `:input.turn` was carried with no `:memctx` (a `memory_layout` that holds the turn only), by 0.18 id. */
  readonly turnOnly: readonly string[];
  /** Runs whose `:input.turn` (with no `:memctx`) holds numbers that are not a turn (not carried), by 0.18 id. */
  readonly turnUnreadable: readonly string[];
}

interface Rec { rest: string; value: unknown; createdAt: number; ord: number; key: string }

/** Today's `kindOf` (`run-identity.ts:255-261`), read from the record as today reads it. */
function recordKind(rec: Record<string, unknown> | undefined): RunKind {
  if (!rec) return 'other';
  if (typeof rec.workflow === 'string') return 'workflow';
  if (typeof rec.network === 'string') return 'network';
  if (typeof rec.batch === 'string') return 'batch';
  if (rec.prompt !== undefined || rec.messages !== undefined) return 'agent';
  return 'other';
}
const entityOf = (rec: Record<string, unknown> | undefined, kind: RunKind): string | null => {
  if (!rec) return null;
  const v = kind === 'agent' ? rec.agent : kind === 'other' ? undefined : rec[kind];
  return typeof v === 'string' ? v : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/**
 * The record's input digest and the form the runtime writes for it (ruling of 3 Dec 2026, "the input-hash forms"),
 * so `rebuildRecord` gives it back under today's field name: a workflow's `inputArgsHash` → `args` (16 hex,
 * `argsHash`); a workflow's or raw-id birth's `inputHash` → `json` (16 hex, `contentFingerprint`, or a full 64-hex
 * digest); an agent's raw request fingerprint `hash` → `request` (16 hex, `rawInputFingerprint`, which the strict
 * input check compares). The order is today's readers' (`workflowResumeChanged` reads `inputArgsHash` first). A value
 * of another shape is not a digest today's readers compare, and is not carried.
 */
function inputHashOf(rec: Record<string, unknown> | undefined): { hex: string; form: 'json' | 'args' | 'request' } | null {
  const pick = (v: unknown, shape: RegExp): string | undefined => (typeof v === 'string' && shape.test(v) ? v : undefined);
  const digest = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;
  if (typeof rec?.inputArgsHash === 'string') { const h = pick(rec.inputArgsHash, digest); return h ? { hex: h, form: 'args' } : null; }
  if (typeof rec?.inputHash === 'string') { const h = pick(rec.inputHash, digest); return h ? { hex: h, form: 'json' } : null; }
  const h = pick(rec?.hash, /^[0-9a-f]{16}$/);
  return h ? { hex: h, form: 'request' } : null;
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const familyOfRest = (rest: string): string => rest.split(':', 1)[0]!;

/** PL108 minor 11: the `:memctx` record with every `RecalledMessageRef.seq` one higher (the messages renumbered from 1). Pure. */
export function renumberMemoryLayout(rec: unknown): unknown {
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return rec ?? null;
  const out: Record<string, unknown> = { ...(rec as Record<string, unknown>) };
  for (const list of ['recalled', 'recent', 'dropped'] as const) {
    const refs = out[list];
    if (!Array.isArray(refs)) continue;
    out[list] = refs.map((r) => (r !== null && typeof r === 'object' && typeof (r as { seq?: unknown }).seq === 'number' ? { ...(r as object), seq: (r as { seq: number }).seq + 1 } : r));
  }
  return out;
}

/**
 * THE TURN WITHOUT ITS PROVENANCE (PL135 review finding 7): the run's `memory_layout`. Its `:memctx` record when there
 * is one (renumbered). Else a run whose `:input` carries `turn { count, appended? }` (0.18 froze the turn's locator with
 * the input, and `:memctx` in a second write a crash could miss, `run.ts` persistMemoryContext) gets the record its
 * turn reads from (`turnOfLayout`: `incomingCount` = `count`, `chainAppended` = `appended`) with the run's thread, and
 * nothing else: no layout (a reader says "no layout", `readMemoryLayout`), no counts of what memory gave. So a resume
 * locates the turn in the frozen input as 0.18's did (`adoptFrozenInput`) instead of losing it. Listed (`turnOnly`).
 * A turn whose numbers are not whole and at least 0 is not carried (listed in `turnUnreadable`).
 */
export function layoutOf(full: string, rec: Record<string, unknown> | undefined, memctx: unknown, report: { turnOnly: string[]; turnUnreadable: string[] }): unknown {
  if (memctx !== undefined && memctx !== null) return renumberMemoryLayout(memctx);
  const turn = rec?.turn;
  if (turn === undefined || turn === null) return null;
  const t = turn as { count?: unknown; appended?: unknown };
  const whole = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  if (typeof turn !== 'object' || !whole(t.count) || (t.appended !== undefined && !whole(t.appended))) { report.turnUnreadable.push(full); return null; }
  report.turnOnly.push(full);
  return {
    v: 1, ...(typeof rec!.threadId === 'string' ? { threadId: rec!.threadId } : {}), incomingCount: t.count,
    ...(t.appended ? { chainAppended: t.appended } : {}),
  };
}

/** The run's records in today's stored order (`ord, created_at, key`). */
const byStoredOrder = (a: Rec, b: Rec): number => a.ord - b.ord || a.createdAt - b.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

interface Limits { modelStepsSeen: number; totalTokens: number; costUsd: number; succeededToolCalls: number; /** Read from the journal's plain record (not the counters table). */ fromJournal?: boolean }

/** Today's limits counters of a run: the `incrBy` counter's fields, else an earlier version's plain record (`limits.ts:496-507`). */
async function limitsOf(engine: Engine, full: string, recs: readonly Rec[]): Promise<Limits | undefined> {
  const key = `${full}:${LIMITS_COUNTERS}`;
  const rows = (await legacyTableExists(engine, 'counters')) ? await readLegacyRange(engine, 'counters', key, true) : [];
  if (rows.length) {
    const f: Record<string, number> = {};
    for (const r of rows) f[String(r.field)] = Number(r.value);
    return { modelStepsSeen: num(f.modelStepsSeen), totalTokens: num(f.totalTokens), costUsd: num(f.costUsd), succeededToolCalls: num(f.succeededToolCalls) };
  }
  const plain = recs.find((r) => r.rest === LIMITS_COUNTERS)?.value as Partial<Limits> | undefined;
  return plain && typeof plain === 'object'
    ? { modelStepsSeen: num(plain.modelStepsSeen), totalTokens: num(plain.totalTokens), costUsd: num(plain.costUsd), succeededToolCalls: num(plain.succeededToolCalls), fromJournal: true }
    : undefined;
}

/** The request root and the family root: the topmost run up the chain of recorded `parentRunId`s, in the run's scope. */
async function rootOf(engine: Engine, orgId: string, runId: string, parent: string | null): Promise<{ root: string; cut: boolean }> {
  let root = runId;
  let next = parent;
  let i = 0;
  for (; next !== null && i < ROOT_DEPTH; i++) {
    root = next;
    const [row] = await readLegacyRange(engine, 'run_journal', `${scopedKey(orgId, next)}:input`, true);
    const rec = row ? (journalValue(row) as Record<string, unknown> | undefined) : undefined;
    next = str(rec?.parentRunId);
  }
  return { root, cut: next !== null };
}

/** THE RUN'S LIMITS as admission's columns (see the file's head); `unreadable` when today's reader refuses them. */
function limitColumnsOf(engine: Engine, runId: string, rec: Record<string, unknown>, legacy: Rec | undefined): { cols: Record<string, unknown>; source: string; at: number | null } | 'unreadable' {
  let p: RunProtections | undefined;
  let source = 'legacy_absent';
  let at: number | null = null;
  try {
    p = protectionsOfRecord(runId, rec);
    if (p) source = 'birth';
    else if (legacy) { p = protectionsOfLegacyRow(runId, legacy.value); source = 'legacy_row'; at = legacy.createdAt; }
  } catch { return 'unreadable'; }
  const l = p?.limits ?? {};
  const fields: RunLimitColumns = {
    maxCostUsd: l.maxCostUsd, maxTokens: l.maxTokens, maxToolCalls: l.maxToolCalls, maxConcurrency: l.maxConcurrency, maxSteps: p?.maxSteps,
    loopMaxRepeats: l.loopDetection?.maxRepeats, loopOnRepeat: l.loopDetection?.onRepeat, taintedSideEffects: l.taintedSideEffects,
    taintScope: l.taintScope, taintLifetime: l.taintLifetime, strict: l.strict, sideEffectDuplicates: l.sideEffectDuplicates,
    toolPolicy: p?.toolPolicy, exclusiveModelStepTtlMs: p?.exclusiveModelStep?.ttlMs, exclusiveModelStep: p?.exclusiveModelStep ? true : undefined,
    replayDisclosure: p?.replayDisclosure, limitsSource: source as RunLimitColumns['limitsSource'],
  };
  const cols: Record<string, unknown> = {};
  try {
    for (const [col, field, kind] of LIMIT_COLUMNS) {
      const v = fields[field];
      if (v === undefined) continue;
      const g = limitValue(field, kind, v);
      cols[col] = kind === 'money' ? (engine.family === 'mongo' ? mongoMoney(g as never) : engine.dialect.bindMoney(g as never)) : kind === 'int' ? whole(engine, col, Number(g)) : kind === 'json' ? (engine.family === 'mongo' ? JSON.parse(g as string) : g) : g;
    }
  } catch { return 'unreadable'; }
  return { cols, source, at };
}

interface Plan {
  orgId: string; runId: string; full: string;
  run: { kind: RunKind; entity: string | null; parent: string | null; root: string; caller: Caller; thread: string | null; outcome: string | null; suspended: number; created: ExactTime; last: ExactTime; ended: ExactTime | null; recorded: boolean; admitted: boolean };
  details: { input: unknown; output: string | null; memoryLayout: unknown; modelChoice: string | null; inputAt: ExactTime | null; actor: string | null; starter: string | null; origin: string | null; workKey: string | null; workScope: { kind: string | null; value: string } | null; inputHash: { hex: string; form: 'json' | 'args' | 'request' } | null } | undefined;
  counters: { modelSteps: number; toolCalls: number; succeeded: number; input: number; output: number; total: number; cost: number };
  steps: Array<{ n: number; record: unknown; partial: boolean; charged: boolean; ord: number; created: ExactTime; reqHash: Buffer | null }>;
  /** Model claims (`proc:__gnl_model_claim:<n>`) whose step has no answer: a `steps` row with the claim columns and no payload (design §9g.1 (4)). */
  claims: Array<{ n: number; state: 'running' | 'succeeded' | 'failed'; startedAt: ExactTime; reqHash: Buffer | null; processId: string | null; holdId: string | null }>;
  /** `<run>:outcome` (§9g.1 (7), §8 "write a run's outcome": the upgrade copies `outcome_at`, `outcome_attempt`, `outcome_error` from it). */
  outcomeRec: { at: ExactTime | null; attempt: ExactTime | null; error: Record<string, unknown> | null } | undefined;
  nextOrd: number;
  status: string;
  /** The limit columns of `run_details` (with `limits_source`, `recorded_at`), or none. */
  limits: { cols: Record<string, unknown>; at: ExactTime | null } | undefined;
  calls: CallsPlan;
  wf: WorkflowPlan;
  /** The `:input` record holds a request (a `swept` tombstone is passed beside it). */
  holdsRequest: boolean;
  /** The journal keys this run's rows are placed from (recorded with them; deleted once every step is done, moved-keys.ts). */
  moved: string[];
  /** THE RUN'S MARKS: its taint slots, loop chain and incidents, their times carried. */
  marks: {
    taints: Array<CarriedMarks['taints'][number] & { at: ExactTime }>;
    loop: CarriedMarks['loop'];
    incidents: Array<CarriedMarks['incidents'][number] & { at: ExactTime }>;
  };
  /** THE RUN'S OWN SMALL RECORDS (records.ts), their times carried. */
  records: Array<CarriedRecord & { at: ExactTime }>;
  /** The run's event log (`ev:<seq>` → `run_events`) and its delivery mark (`ev-delivered` → `completion_delivered_at`). */
  events: Array<{ seq: number; payload: Record<string, unknown>; at: ExactTime }>;
  deliveredAt: ExactTime | null;
  /** 0.18's append markers (`mem-user-appended:<run>`, `mem-appended:<run>`, I:59) that read `true`: the half is `done` (`runs.*_append_state`). */
  appended: { user: boolean; produced: boolean };
  /** The agent run's cancel flag, carried onto `canceled_at`, `cancel_reason`, `canceled_by`. */
  canceled: { at: ExactTime; reason: unknown } | null;
  /** THE HANDOFF MARKER (`<run>:rollover`'s `to`), carried onto `runs.rolled_over_to`. */
  rolledOverTo: string | null;
}

type PlanReport = { unstampedInputs: string[]; recordless: string[]; deferred: Record<string, number>; deepChains: string[]; limitsUnreadable: string[]; modelChoiceUnreadable: string[]; marksUnreadable: string[]; recordsUnreadable: string[]; pointerMismatch: string[]; compOrphans: string[]; turnOnly: string[]; turnUnreadable: string[] };

const TAINT_SLOTS: Readonly<Record<string, 'first' | 'direct'>> = { 'proc:__gnl_taint': 'first', 'proc:__gnl_taint_direct': 'direct' };
const LIMITS_CHAIN = 'proc:__gnl_limits_state';
const INCIDENT = /^incident:.+:[^:]+:[^:]+$/;
/** The run's own small records this step carries (see THE RUN'S MARKS in the file's head). */
const placesMark = (rest: string): boolean => rest in TAINT_SLOTS || rest === LIMITS_CHAIN || INCIDENT.test(rest);

/** A carried taint slot (`run_taints`), loop chain (`runs.loop_*`) and incident (`steps` kind `incident`). */
export interface CarriedMarks {
  taints: Array<{ slot: 'first' | 'direct'; atMs: number; source: 'tool' | 'processor' | 'inherited'; toolCallId: string; toolName: string; reason: string | null }>;
  loop: { lastTool: string | null; lastArgsHash: Buffer | null; repeats: number; reflected: boolean } | null;
  incidents: Array<{ stepKey: string; incident: unknown; atMs: number }>;
  /** A record of these three families the store cannot hold (not carried). */
  unreadable: boolean;
  /** The `rest` of each record carried (the others stay in the journal). */
  carried: string[];
}

/**
 * THE RUN'S MARKS (I:9, I:10, I:35; design §8 "record a taint", "the loop chain at a tool outcome", "record an
 * incident"), each in the form the runtime writes it. Pure over the run's records.
 *   - `proc:__gnl_taint` / `proc:__gnl_taint_direct` (`{ at, toolCallId, toolName, source, reason? }`) → `run_taints` slot
 *     `first` / `direct`; a source other than `tool`, `processor`, `inherited` (the column's CHECK) is not carried.
 *   - `proc:__gnl_limits_state`'s loop fields (`lastToolName`, `lastArgsHash`, `consecutiveRepeats`, `reflected`) → the
 *     run row's `loop_*` columns ("an old run's chain is set by gnl upgrade"); its sub-run lists are not stored (§4.1).
 *     A digest that is not 16 lower-case hex is not carried (the chain stays empty, as a run that never repeated).
 *   - `incident:<call>:<source>:<action>` (`{ v: incident }`) → its `steps` row, the same step key, `payload` `{ v }`.
 */
export function carriedMarks(recs: ReadonlyArray<{ rest: string; value: unknown; createdAt: number }>): CarriedMarks {
  const out: CarriedMarks = { taints: [], loop: null, incidents: [], unreadable: false, carried: [] };
  const text = (v: unknown, field: string, long = false): string | undefined => {
    if (typeof v !== 'string') return undefined;
    try { return gateId(field, v, long ? Number.MAX_SAFE_INTEGER : undefined); } catch { return undefined; }
  };
  for (const r of recs) {
    const slot = TAINT_SLOTS[r.rest];
    if (slot) {
      const v = r.value as Record<string, unknown> | null;
      const source = v?.source;
      const toolCallId = text(v?.toolCallId, 'toolCallId');
      const toolName = text(v?.toolName, 'toolName');
      const reason = v?.reason === undefined ? null : text(v.reason, 'reason', true);
      if ((source !== 'tool' && source !== 'processor' && source !== 'inherited') || !toolCallId || !toolName || reason === undefined) { out.unreadable = true; continue; }
      out.carried.push(r.rest);
      out.taints.push({ slot, atMs: typeof v!.at === 'number' && Number.isFinite(v!.at) ? v!.at : r.createdAt, source, toolCallId, toolName, reason });
    } else if (r.rest === LIMITS_CHAIN) {
      const v = r.value as Record<string, unknown> | null;
      const repeats = v?.consecutiveRepeats;
      if (typeof repeats !== 'number' || !Number.isSafeInteger(repeats) || repeats < 0) { if (v?.consecutiveRepeats !== undefined) out.unreadable = true; continue; }
      const tool = v!.lastToolName === undefined ? null : text(v!.lastToolName, 'toolName');
      const digest = v!.lastArgsHash === undefined ? null : (typeof v!.lastArgsHash === 'string' && /^[0-9a-f]{16}$/.test(v!.lastArgsHash) ? Buffer.from(v!.lastArgsHash, 'hex') : undefined);
      if (tool === undefined || digest === undefined) { out.unreadable = true; continue; }
      out.loop = { lastTool: tool, lastArgsHash: digest, repeats, reflected: v!.reflected === true };
      out.carried.push(r.rest);
    } else if (INCIDENT.test(r.rest)) {
      const v = r.value as { v?: unknown } | null;
      const stepKey = text(r.rest, 'stepKey');
      if (!stepKey || v === null || typeof v !== 'object' || !('v' in v)) { out.unreadable = true; continue; }
      out.incidents.push({ stepKey, incident: v.v, atMs: r.createdAt });
      out.carried.push(r.rest);
    }
  }
  return out;
}

/** THE MODEL CHOICE's spec (see the file's head), or undefined when the record holds none the store can keep. Pure. */
export function carriedModelChoice(doc: unknown): string | undefined {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
  const spec = (doc as { spec?: unknown }).spec;
  if (typeof spec !== 'string') return undefined;
  // The gate `recordModelChoice` passes the spec through (no U+0000, no lone surrogate).
  try { gateId('spec', spec, Number.MAX_SAFE_INTEGER); } catch { return undefined; }
  return spec;
}

/**
 * A BIRTH RECORD STILL LIVE: the run of a queued job (`job:<id>`) that has no finishing marker (`qdone`, `qfail`,
 * `qcancel`: the job is still to run, `legacy-jobs` carries it `pending`), or of a schedule fire (`sched:<id>:<n>`)
 * whose trigger is live with `n` its current fire (`legacy-triggers` carries it in flight). Read for a run with no
 * `:input` record only.
 */
async function livePreRecord(engine: Engine, orgId: string, runId: string): Promise<boolean> {
  if (runId.startsWith('job:')) {
    if (!(await legacyTableExists(engine, 'work_kv'))) return false;
    const id = runId.slice('job:'.length);
    for (const m of ['qdone', 'qfail', 'qcancel']) {
      for (const k of new Set([`${m}:${id}`, scopedKey(orgId, `${m}:${id}`)])) if ((await readLegacyRange(engine, 'work_kv', k, true)).length) return false;
    }
    return true;
  }
  const fire = /^sched:(.+):(\d+)$/.exec(runId);
  if (fire && (await legacyTableExists(engine, 'run_journal'))) {
    const [st] = await readLegacyRange(engine, 'run_journal', `sched:state:${fire[1]}`, true);
    const state = st ? (journalValue(st) as { status?: unknown; fireCount?: unknown } | undefined) : undefined;
    return (state?.status === 'pending' || state?.status === 'paused') && state.fireCount === Number(fire[2]);
  }
  return false;
}

async function planRun(engine: Engine, keys: KeyRing, row: LegacyRow, report: PlanReport): Promise<Plan> {
  const full = String(row.run_id);
  const { orgId, rest: runId } = scopeOf(full);
  const prefix = `${full}:`;
  const recs: Rec[] = (await readLegacyRange(engine, 'run_journal', prefix)).map((r) => ({
    key: String(r.key), rest: String(r.key).slice(prefix.length), value: journalValue(r), createdAt: Number(r.created_at ?? 0), ord: Number(r.ord ?? 0),
  })).sort(byStoredOrder);
  const inputRec = recs.find((r) => r.rest === 'input');
  const rec = inputRec?.value && typeof inputRec.value === 'object' ? (inputRec.value as Record<string, unknown>) : undefined;
  const stamped = isVersionedRecord(rec);
  if (inputRec && !stamped) report.unstampedInputs.push(full);
  if (!inputRec) report.recordless.push(full);
  const caller = recordOwner(rec) ?? STAFF;
  const kind = recordKind(rec);
  const parent = str(rec?.parentRunId);
  const timeline = recs.filter((r) => r.rest.startsWith('model:') || r.rest.startsWith('tool:'));
  const children = new Map<string, boolean>();
  for (const r of recs) {
    if (r.rest === 'input' || r.rest === 'memctx' || r.rest === 'outcome' || (r.rest === 'output' && rec !== undefined) || r.rest === CANCEL_FLAG || r.rest === ROLLOVER || MODEL_CLAIM.test(r.rest) || /^model:\d+$/.test(r.rest) || r.rest === LIMITS_COUNTERS || r.rest === 'cfg:limits' || r.rest === 'cfg:model' || placesMark(r.rest) || placesRunRecord(r.rest) || placesEvent(r.rest) || placesRecord(r.rest) || placesWorkflowRecord(r.rest)) continue;
    // Carried by the later steps (`legacy-sides`, `legacy-questions`, `legacy-request-totals`): not deferred.
    // The lessons freeze and the learning memo: carried by `legacy-suggestions` (suggestions.ts), whatever the run.
    if (r.rest === 'cfg:lessons' || r.rest === 'sugg:gen') continue;
    // A queued job's lease lock (`job:<id>:lease:lock`, 0.9.0's): process state naming the job, dropped with the job
    // by `legacy-jobs` (jobs.ts); not a record of the run's own that a later step could carry.
    if (r.rest === 'lease:lock' && runId.startsWith('job:')) continue;
    if (placesSideRecord(r.rest) || placesQuestionRecord(r.rest) || placesRequestTotalRecord(r.rest) || placesTriggerRecord(r.rest) || placesUsageRecord(r.rest)) continue;
    // A background call's spec is carried on its launcher's row (calls.ts) when the run has the launcher's tool record.
    const specOf = taskSpecCall(r.rest);
    if (specOf !== undefined && recs.some((x) => x.rest === `tool:${specOf}`)) continue;
    const f = familyOfRest(r.rest);
    // A nested run's records (`<run>:<seg>:…` where `<run>:<seg>` is a 0.18 run of its own, a sub-agent's) are read by the
    // parent's key range too: they are that run's, moved with it, not the parent's deferred records.
    let child = children.get(f);
    if (child === undefined) { child = (await readLegacyRange(engine, 'runs', `${full}:${f}`, true)).length > 0; children.set(f, child); }
    if (child) continue;
    report.deferred[f] = (report.deferred[f] ?? 0) + 1;
  }
  // The run's scope's `__pricing__` document as 0.18 stored it (its own journal table, the scoped key).
  const [priced] = await readLegacyRange(engine, 'run_journal', scopedKey(orgId, PRICING_KEY), true);
  const pricing = pricingTableOf(priced ? (journalValue(priced) as PricingDoc | undefined) : undefined);
  const limits = await limitsOf(engine, full, recs);
  const models = recs.filter((r) => /^model:\d+$/.test(r.rest));
  let input = 0, output = 0, total = 0, cost = 0, laterTotal = 0, laterCost = 0;
  const steps: Plan['steps'] = [];
  const claimRecs = new Map<number, Record<string, unknown>>();
  for (const r of recs) {
    const m = MODEL_CLAIM.exec(r.rest);
    if (m && r.value && typeof r.value === 'object') claimRecs.set(Number(m[1]), r.value as Record<string, unknown>);
  }
  for (const m of models) {
    const n = Number(m.rest.slice('model:'.length));
    const value = upgradeFormat(m.value, m.key);
    const partial = (value as { partial?: unknown } | null)?.partial === true;
    const u = usageAndCostFromModelValue(value, { pricing });
    if (u) {
      input += u.inputTokens; output += u.outputTokens; total += u.totalTokens; cost += u.costUsd;
      if (limits && n >= limits.modelStepsSeen && !partial) { laterTotal += u.totalTokens; laterCost += u.costUsd; }
    }
    // U-2: charged when the counter walked past it, or when its own usage is in the sums above (no counter record).
    const charged = partial && ((limits !== undefined && limits.modelStepsSeen > n) || (u !== undefined && limits === undefined));
    const record = value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => k !== '_v')) : value;
    steps.push({ n, record, partial, charged, ord: timeline.indexOf(m) + 1, created: carriedTime(engine, m.createdAt), reqHash: hashBytes(claimRecs.get(n)?.reqHash) });
  }
  if (limits) { total = limits.totalTokens + laterTotal; cost = limits.costUsd + laterCost; }
  const claims: Plan['claims'] = [];
  for (const [n, c] of [...claimRecs].sort((a, b) => a[0] - b[0])) {
    if (steps.some((s) => s.n === n)) continue;
    const st = c.status === 'running' || c.status === 'succeeded' || c.status === 'failed' ? c.status : undefined;
    const at = typeof c.startedAt === 'number' && Number.isFinite(c.startedAt) ? c.startedAt : undefined;
    if (!st || at === undefined) { report.deferred.proc = (report.deferred.proc ?? 0) + 1; continue; }
    claims.push({ n, state: st, startedAt: carriedTime(engine, at), reqHash: hashBytes(c.reqHash), processId: str(c.proc), holdId: str(c.hold) });
  }
  const oRec = recs.find((r) => r.rest === 'outcome')?.value as Record<string, unknown> | undefined;
  const timeOf = (v: unknown): ExactTime | null => (typeof v === 'number' && Number.isFinite(v) ? carriedTime(engine, v) : null);
  const outcomeRec: Plan['outcomeRec'] = oRec && typeof oRec === 'object'
    ? {
      at: timeOf(oRec.at), attempt: timeOf(oRec.attempt),
      error: oRec.status === 'failed' ? Object.fromEntries(OUTCOME_ERROR_KEYS.filter((k) => oRec[k] !== undefined).map((k) => [k, oRec[k]])) : null,
    }
    : undefined;
  // A NETWORK LEFT MID-STEP: 0.18 wrote a network run no outcome, so a carried one would read `completed` once its member
  // stops waiting (canceled, erased). This version's network has its write-ahead `running` until its ending, and it is
  // mid-step exactly when its last route sends a member and that step has no record: such a carried network is `running`,
  // as a network of this version in the same state reads (its member's wait is counted by the run's rows as usual).
  const outcome = str(row.outcome) ?? (oRec && typeof oRec === 'object' && oRec.status === 'completed' ? 'completed' : null)
    ?? (kind === 'network' && networkMidStep(recs) ? 'running' : null);
  const ownSuspended = num(row.suspended_count);
  // ADMITTED (lead ruling on `pending`): a carried run keeps the status the old version showed, so every carried run is
  // admitted, a run of no `:input` record too (0.18 listed it `completed`), except the birth record of a queued job or of
  // a schedule fire that is still live (`livePreRecord`): that one is still to start, and reads `pending`.
  const admitted = inputRec !== undefined || !(await livePreRecord(engine, orgId, runId));
  const createdMs = Number(row.created_at ?? inputRec?.createdAt ?? 0);
  const lastMs = Number(row.updated_at ?? createdMs);
  const ws = rec?.workScope as { kind?: unknown; value?: unknown } | undefined;
  const inputHash = inputHashOf(rec);
  const chain = await rootOf(engine, orgId, runId, parent);
  if (chain.cut) report.deepChains.push(full);
  const cm = carriedMarks(recs);
  if (cm.unreadable) report.marksUnreadable.push(full);
  const marks: Plan['marks'] = {
    taints: cm.taints.map((m) => ({ ...m, at: carriedTime(engine, m.atMs) })), loop: cm.loop,
    incidents: cm.incidents.map((m) => ({ ...m, at: carriedTime(engine, m.atMs) })),
  };
  const cr = carriedRecords(recs);
  if (cr.unreadable) report.recordsUnreadable.push(full);
  // THE RUN'S OUTPUT (I:27): `<run>:output`'s `{ text }` → `run_details.output` (a run with no `run_details` row keeps none,
  // and its record stays deferred); a record with no text `text` is not carried and the run is listed.
  const outputRec = rec ? recs.find((r) => r.rest === 'output') : undefined;
  const outputVal = (outputRec?.value as { text?: unknown } | null | undefined)?.text;
  const outputText = typeof outputVal === 'string' ? outputVal : null;
  if (outputRec && outputText === null) report.recordsUnreadable.push(full);
  // THE CANCEL FLAG (B5-S2): read by every gate of the run from the store's `canceled_at` once `cancelAgentRun` writes there.
  const cancelRec = recs.find((r) => r.rest === CANCEL_FLAG);
  const cancelVal = cancelRec?.value as { at?: unknown; reason?: unknown } | null | undefined;
  const canceled = cancelVal && typeof cancelVal === 'object' && typeof cancelVal.at === 'number' && Number.isFinite(cancelVal.at)
    ? { at: carriedTime(engine, cancelVal.at), reason: cancelVal.reason } : null;
  if (cancelRec && canceled === null) report.recordsUnreadable.push(full);
  // THE HANDOFF MARKER (EKSİK 7d): `{ to }` → `runs.rolled_over_to`, as `rolloverRun` marks a source on the store, so a
  // rollover asked again of the upgraded run hands over to the same run. A marker with no run id the store can hold is
  // not carried and the run is listed (`marksUnreadable`).
  const rollRec = recs.find((r) => r.rest === ROLLOVER);
  let rolledOverTo: string | null = null;
  if (rollRec) {
    const to = (rollRec.value as { to?: unknown } | null | undefined)?.to;
    try { rolledOverTo = typeof to === 'string' ? gateId('rolledOverTo', to) : null; } catch { rolledOverTo = null; }
    if (rolledOverTo === null && !report.marksUnreadable.includes(full)) report.marksUnreadable.push(full);
  }
  const ce = carriedEvents(recs);
  if (ce.unreadable) report.recordsUnreadable.push(full);
  // THE MODEL CHOICE: carried only into the run's `run_details` row (a run without `:input` has none).
  const choiceRec = recs.find((r) => r.rest === 'cfg:model');
  let modelChoice: string | null = null;
  if (choiceRec && choiceRec.value !== null) {
    const spec = rec ? carriedModelChoice(choiceRec.value) : undefined;
    if (spec === undefined) report.modelChoiceUnreadable.push(full);
    else modelChoice = spec;
  }
  let limitCols: Plan['limits'];
  let limitsRowCarried = false;
  if (rec) {
    const l = limitColumnsOf(engine, runId, rec, recs.find((r) => r.rest === 'cfg:limits'));
    limitsRowCarried = l !== 'unreadable' && l.source === 'legacy_row';
    // Ruling K2-1: an unreadable record is listed AND marked `legacy_unreadable` (every limit column NULL), so every
    // later entry refuses the run (RunLimitsUnreadableError) as today; left NULL, it would continue on defaults.
    if (l === 'unreadable') { report.limitsUnreadable.push(full); limitCols = { cols: { limits_source: 'legacy_unreadable' }, at: null }; }
    else limitCols = { cols: l.cols, at: l.source === 'birth' && inputRec ? carriedTime(engine, inputRec.createdAt) : l.at === null ? null : carriedTime(engine, l.at) };
  }
  // Each background call's task tombstone (the task's own key range, not this run's): a task condemned, born or not.
  const condemnedTasks = new Map<string, { key: string; at: number }>();
  for (const r of recs) {
    const c = taskSpecCall(r.rest);
    if (c === undefined) continue;
    const [tomb] = await readLegacyRange(engine, 'run_journal', `${scopedKey(orgId, `task:${runId}:${c}`)}:proc:__gnl_compensated`, true);
    if (!tomb) continue;
    const at = (journalValue(tomb) as { at?: unknown } | undefined)?.at;
    condemnedTasks.set(c, { key: String(tomb.key), at: typeof at === 'number' && Number.isFinite(at) ? at : Number(tomb.created_at ?? 0) });
  }
  const calls = planRunCalls({
    orgId, runId, requestRootId: chain.root, subjectId: ownerColumns(caller).subject_id, recs, ordOf: (r) => timeline.indexOf(r as Rec) + 1,
    engine, keys, nowMs: Date.now(), condemnedTasks,
  }, report);
  const wf = await planWorkflow(engine, orgId, runId, recs);
  // THE STATUS, as this version records it: a workflow left suspended has its wait `waiting`, counted in `suspended_count`
  // (the old versions counted only a call's suspension there; a workflow's was its status record alone).
  const suspended = ownSuspended + wf.suspends;
  const status = deriveStatus(outcome, suspended, admitted);
  // A run with no `:input` record whose workflow status record is there (an input lost to a purge, or a run older than
  // the record) is a workflow run, as the status record says: filed `other`, the workflow reads and `listRuns` did not see it.
  // A status record with no `workflowName` (0.9.0 wrote none) says so too: its status is carried (`wf_status`).
  const runKind: RunKind = kind === 'other' && !rec && (wf.workflowName !== null || wf.runCols.wf_status !== undefined) ? 'workflow' : kind;
  // THE MOVED KEYS: each record whose content the rows above hold. Not recorded (they stay in the journal): an input
  // record that is no object, a `memctx` of a run without `run_details`, an outcome that is no object, a model claim
  // neither answered nor carried, the limits counters read from the counters table, a `cfg:limits` the record's own
  // limits shadow or that is unreadable, a model choice not carried, an unreadable mark, the deferred families, and
  // the records later steps carry (they record their own).
  const moved: string[] = [];
  const keyOf = (rest: string): string | undefined => recs.find((r) => r.rest === rest)?.key;
  const add = (k: string | undefined) => { if (k !== undefined) moved.push(k); };
  if (rec) { add(inputRec?.key); add(keyOf('memctx')); if (outputText !== null) add(keyOf('output')); }
  if (outcomeRec) add(keyOf('outcome'));
  for (const m of models) moved.push(m.key);
  for (const r of recs) {
    const m = MODEL_CLAIM.exec(r.rest);
    if (m && (steps.some((x) => x.n === Number(m[1])) || claims.some((x) => x.n === Number(m[1])))) moved.push(r.key);
  }
  if (limits?.fromJournal) add(keyOf(LIMITS_COUNTERS));
  if (limitsRowCarried) add(keyOf('cfg:limits'));
  if (modelChoice !== null) add(keyOf('cfg:model'));
  for (const rest of cm.carried) add(keyOf(rest));
  for (const rest of cr.carried) add(keyOf(rest));
  for (const rest of ce.carried) add(keyOf(rest));
  if (canceled !== null) add(keyOf(CANCEL_FLAG));
  if (rolledOverTo !== null) add(keyOf(ROLLOVER));
  // `usage-counted` (today's "this ending was counted"): an ended run's `counted_once` holds it; any other run's stays.
  if (ENDED.has(status)) add(keyOf('usage-counted'));
  moved.push(...calls.moved, ...wf.moved);
  // THE APPEND MARKERS (I:59): a key of the run's scope, not under the run's prefix. `true` is a half appended (`done`);
  // a `pending` claim is not carried (its process is gone: the half is `none`, and a retry appends it, as a stale
  // claim's take-over did).
  const appended = { user: false, produced: false };
  for (const [half, key] of [['user', scopedKey(orgId, `mem-user-appended:${runId}`)], ['produced', scopedKey(orgId, `mem-appended:${runId}`)]] as const) {
    const [m] = await readLegacyRange(engine, 'run_journal', key, true);
    if (!m) continue;
    if (journalValue(m) === true) appended[half] = true;
    moved.push(String(m.key));
  }
  return {
    orgId, runId, full, moved, appended,
    run: {
      kind: runKind, entity: entityOf(rec, runKind) ?? wf.workflowName, parent, root: chain.root, caller, thread: str(rec?.threadId), outcome, suspended,
      created: carriedTime(engine, createdMs), last: carriedTime(engine, lastMs), ended: ENDED.has(status) ? carriedTime(engine, lastMs) : null,
      recorded: stamped, admitted,
    },
    details: rec ? {
      input: rec.prompt !== undefined || rec.messages !== undefined || rec.system !== undefined
        ? Object.fromEntries((['prompt', 'messages', 'system'] as const).filter((k) => rec[k] !== undefined).map((k) => [k, rec[k]]))
        : null,
      memoryLayout: layoutOf(full, rec, recs.find((r) => r.rest === 'memctx')?.value, report),
      output: outputText,
      modelChoice,
      inputAt: typeof rec.at === 'number' ? carriedTime(engine, rec.at) : null,
      actor: str(rec.actor), starter: str(rec.startedBy), origin: str(rec.origin), workKey: str(rec.workKey),
      workScope: ws && typeof ws.value === 'string' ? { kind: str(ws.kind), value: ws.value } : null,
      inputHash,
    } : undefined,
    counters: {
      modelSteps: models.length, toolCalls: recs.filter((r) => r.rest.startsWith('tool:')).length, succeeded: limits?.succeededToolCalls ?? 0,
      input, output, total, cost,
    },
    steps, claims, outcomeRec,
    nextOrd: timeline.length,
    status,
    limits: limitCols, calls, wf, holdsRequest: rec !== undefined && (rec.prompt !== undefined || rec.messages !== undefined),
    marks,
    records: cr.rows.map((r) => ({ ...r, at: carriedTime(engine, r.atMs) })),
    events: ce.rows.map((r) => ({ seq: r.seq, payload: r.payload, at: carriedTime(engine, r.atMs) })),
    deliveredAt: ce.deliveredAtMs === null ? null : carriedTime(engine, ce.deliveredAtMs),
    canceled,
    rolledOverTo,
  };
}

/** The loop chain's columns of the run's row (its four columns as `recordLoopChain` writes them), or none to keep the insert's defaults. */
const loopCells = (p: Plan): { loop_last_tool: string | null; loop_last_args_hash: Buffer | null; loop_repeats: number; loop_reflected: boolean } | undefined =>
  p.marks.loop ? { loop_last_tool: p.marks.loop.lastTool, loop_last_args_hash: p.marks.loop.lastArgsHash, loop_repeats: p.marks.loop.repeats, loop_reflected: p.marks.loop.reflected } : undefined;

/**
 * A 0.18 network run's records say it stopped inside a step: its last numbered route (`net:route:<i>`, `{ v }`) routes to a
 * member (`action: 'route'`) and `net:step:<i>` is absent. A network that answered (a `final` route, or `net:route:final`)
 * or whose last step froze is not mid-step.
 */
function networkMidStep(recs: readonly { rest: string; value: unknown }[]): boolean {
  if (recs.some((r) => r.rest === 'net:route:final')) return false;
  let last = -1;
  for (const r of recs) {
    const m = /^net:route:(\d+)$/.exec(r.rest);
    if (m) last = Math.max(last, Number(m[1]));
  }
  if (last < 0) return false;
  const route = recs.find((r) => r.rest === `net:route:${last}`)?.value as { v?: { action?: unknown } } | null | undefined;
  return route?.v?.action === 'route' && !recs.some((r) => r.rest === `net:step:${last}`);
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

function runColumns(p: Plan): Record<string, unknown> {
  const ended = p.run.ended !== null;
  return {
    compensated_at: p.calls.compensatedAt, outcome: p.run.outcome, created_at: p.run.created, last_activity_at: p.run.last, ended_at: p.run.ended,
    admitted_at: p.run.admitted ? p.run.created : null, owner_recorded: p.run.recorded, counted_once: ended,
    ...(p.outcomeRec ? { outcome_at: p.outcomeRec.at, outcome_attempt: p.outcomeRec.attempt } : {}),
    ...(p.deliveredAt !== null ? { completion_delivered_at: p.deliveredAt } : {}),
    ...(p.appended.user ? { user_append_state: 'done' } : {}), ...(p.appended.produced ? { produced_append_state: 'done' } : {}),
    ...(p.canceled !== null ? { canceled_at: p.canceled.at, cancel_reason: payloadTextOrNull(p.canceled.reason), canceled_by: 'caller' } : {}),
    ...(p.rolledOverTo !== null ? { rolled_over_to: p.rolledOverTo } : {}),
  };
}

/** The limit columns and their `recorded_at`, for the `run_details` insert (none for a run with no record). */
const limitCells = (p: Plan): Record<string, unknown> => (p.limits ? { ...p.limits.cols, recorded_at: p.limits.at } : {});

/** THE TOMBSTONE CHECK's answer for the upgrade's insert (see the file's head): the refusing kind, or none. */
function tombRefusal(check: TombstoneCheck, holdsRequest: boolean): 'erased' | 'swept' | undefined {
  const hits = [check.own, check.root].filter((h) => h !== undefined);
  if (hits.some((h) => h!.kind === 'erased')) return 'erased';
  return hits.length && !holdsRequest ? 'swept' : undefined;
}

type Won = 'inserted' | 'existed' | { refused: 'erased' | 'swept' };

async function insertSql(tx: SqlTx, keys: KeyRing, p: Plan): Promise<Won> {
  const d = tx.dialect;
  const refused = tombRefusal(await tombstoneCheckIn(tx, keys, p.orgId, p.runId, false), p.holdsRequest);
  if (refused) return { refused };
  const c = p.counters;
  const ended = p.run.ended !== null;
  const base = newRunValues(tx, {
    kind: p.run.kind, startedBy: startedByOfId(p.runId), entityName: p.run.entity, parentRunId: p.run.parent, parentCallId: null,
    requestRootId: p.run.root, familyRootId: p.run.root, caller: p.run.caller, threadId: p.run.thread, outcome: p.run.outcome, admitted: p.run.admitted, epoch: 0,
  });
  const money = d.bindMoney(moneyOfUsd(c.cost));
  const n = (x: number) => d.bindInt(Math.trunc(x));
  const loop = loopCells(p);
  // A PARENT WAITS WITH ITS CHILD (admission/sql.ts `carryWaitIn`): its delegated children carried before it that read
  // `suspended` are its `waiting_children` (a child carried after it moves it by its own count, `moveRunCountIn`).
  const kidsRow = await tx.query(`SELECT COUNT(*) AS n FROM ${d.table('runs')} WHERE org_id = $1 AND parent_run_id = $2 AND run_id <> $2 AND status = 'suspended' AND started_by IN ('sub_agent', 'workflow_tool', 'network_step')`, [p.orgId, p.runId]);
  const kids = Number(kidsRow.rows[0]!.n);
  const status = kids > 0 ? deriveStatus(p.run.outcome, p.run.suspended + kids, p.run.admitted) : p.status;
  const won = await firstWinsInsert(tx, {
    table: 'runs', key: { org_id: p.orgId, run_id: p.runId },
    values: {
      ...base, ...runColumns(p), ...sqlCells(tx, p.wf.runCols), suspended_count: n(p.run.suspended + kids), waiting_children: n(kids),
      model_steps: n(c.modelSteps), tool_calls: n(c.toolCalls), succeeded_tool_calls: n(c.succeeded), input_tokens: n(c.input), output_tokens: n(c.output),
      total_tokens: n(c.total), cost_usd: money, next_ord: n(p.nextOrd),
      ...(loop ? { loop_last_tool: loop.loop_last_tool, loop_last_args_hash: loop.loop_last_args_hash === null ? null : d.bindBytes(loop.loop_last_args_hash), loop_repeats: n(loop.loop_repeats), loop_reflected: loop.loop_reflected } : {}),
      ...(p.outcomeRec?.error ? { outcome_error: payloadText(p.outcomeRec.error) } : {}),
      ...(ended ? {
        counted_input_tokens: n(c.input), counted_output_tokens: n(c.output), counted_total_tokens: n(c.total), counted_model_steps: n(c.modelSteps),
        counted_tool_calls: n(c.toolCalls), counted_cost_usd: money,
      } : {}),
    },
  });
  if (won === 'existed') return won;
  await moveRunCountIn(tx, p.orgId, p.runId, undefined, status as never);
  if (p.details) {
    const x = p.details;
    await firstWinsInsert(tx, {
      table: 'run_details', key: { org_id: p.orgId, run_id: p.runId },
      values: {
        input: x.input === null ? null : payloadText(x.input), output: x.output === null ? null : payloadText(x.output), memory_layout: x.memoryLayout === null ? null : JSON.stringify(x.memoryLayout), input_at: x.inputAt, actor: x.actor, starter: x.starter, origin: x.origin,
        // As `recordModelChoice` writes it (admission/sql.ts).
        model_config: x.modelChoice === null ? null : JSON.stringify({ spec: x.modelChoice }),
        work_key: x.workKey, work_key_hash: x.workKey === null ? null : d.bindBytes(sha256(x.workKey)),
        work_scope: x.workScope?.value ?? null, work_scope_kind: x.workScope?.kind ?? null,
        input_hash: x.inputHash ? d.bindBytes(Buffer.from(x.inputHash.hex, 'hex')) : null, input_hash_form: x.inputHash?.form ?? null,
        created_at: p.run.created, ...limitCells(p),
      },
    });
  }
  for (const s of p.steps) {
    await firstWinsInsert(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: modelStepKey(s.n) },
      values: {
        kind: 'model', state: s.partial ? 'released' : 'succeeded', claim_started_at: s.created, attempts: n(1), seq: n(s.n), payload: payloadText(s.record),
        created_at: s.created, ord: n(s.ord), partial: s.partial, estimate_charged: s.charged, ...(s.reqHash ? { req_hash: d.bindBytes(s.reqHash) } : {}),
      },
    });
  }
  for (const c of p.claims) {
    await firstWinsInsert(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: modelStepKey(c.n) },
      values: {
        kind: 'model', state: c.state, claim_started_at: c.startedAt, attempts: n(1), seq: n(c.n), created_at: c.startedAt, partial: false, estimate_charged: false,
        holder_process_id: c.processId, holder_hold_id: c.holdId, ...(c.reqHash ? { req_hash: d.bindBytes(c.reqHash) } : {}),
      },
    });
  }
  // THE RUN'S MARKS: its taint slots and incidents, as "record a taint" and "record an incident" write them.
  for (const m of p.marks.taints) {
    await firstWinsInsert(tx, {
      table: 'run_taints', key: { org_id: p.orgId, run_id: p.runId, slot: m.slot },
      values: { at: m.at, source: m.source, tool_call_id: m.toolCallId, tool_name: m.toolName, reason: m.reason },
    });
  }
  for (const m of p.marks.incidents) {
    await firstWinsInsert(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: m.stepKey },
      values: { kind: 'incident', state: 'succeeded', claim_started_at: m.at, attempts: n(0), payload: payloadText({ v: m.incident }), created_at: m.at, partial: false, estimate_charged: false },
    });
  }
  // THE RUN'S OWN SMALL RECORDS, as the store's records domain writes them (store/records/sql.ts `newRow`).
  for (const r of p.records) {
    await firstWinsInsert(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: r.stepKey },
      values: { kind: r.kind, state: 'succeeded', claim_started_at: r.at, attempts: n(0), payload: payloadText(r.payload), created_at: r.at, partial: false, estimate_charged: false },
    });
  }
  // THE RUN'S EVENT LOG, as "append a run event" writes it (store/tool-calls/sql.ts `appendIn`).
  for (const e of p.events) {
    await firstWinsInsert(tx, { table: 'run_events', key: { org_id: p.orgId, run_id: p.runId, seq: n(e.seq) }, values: { v: n(1), payload: payloadText(e.payload), created_at: e.at } });
  }
  await insertCallsSql(tx, p.calls, p.orgId);
  await insertRowsSql(tx, p.wf.rows);
  await recordMovedSql(tx, p.moved);
  // A birth's insert records the run's change for the feed (P5-12, PL57e): the upgrade's runs are listed by it as born now.
  await recordRunChangeIn(tx, p.orgId, p.runId);
  return won;
}

async function insertMongo(tx: MongoTx, engine: Engine, keys: KeyRing, p: Plan): Promise<Won> {
  const refused = tombRefusal(await tombstoneCheckInMongo(tx as never, keys, p.orgId, p.runId, false), p.holdsRequest);
  if (refused) return { refused };
  const c = p.counters;
  const ended = p.run.ended !== null;
  const L = (field: string, x: number) => whole(engine, field, x);
  const base = newRunDoc({
    kind: p.run.kind, startedBy: startedByOfId(p.runId), entityName: p.run.entity, parentRunId: p.run.parent, parentCallId: null,
    requestRootId: p.run.root, familyRootId: p.run.root, caller: p.run.caller, threadId: p.run.thread, outcome: p.run.outcome, admitted: p.run.admitted, epoch: 0,
  });
  const money = mongoMoney(moneyOfUsd(c.cost));
  const loop = loopCells(p);
  // A PARENT WAITS WITH ITS CHILD (insertSql).
  const kids = await tx.coll('runs').countDocuments({ org_id: p.orgId, parent_run_id: p.runId, run_id: { $ne: p.runId }, status: 'suspended', started_by: { $in: ['sub_agent', 'workflow_tool', 'network_step'] } }, { session: tx.session });
  const status = kids > 0 ? deriveStatus(p.run.outcome, p.run.suspended + kids, p.run.admitted) : p.status;
  const won = await mongoInsertIfAbsent(tx, {
    table: 'runs', key: { org_id: p.orgId, run_id: p.runId },
    values: {
      ...base, ...runColumns(p), ...mongoCells(engine, p.wf.runCols), status, suspended_count: L('suspended_count', p.run.suspended + kids), waiting_children: L('waiting_children', kids),
      model_steps: L('model_steps', c.modelSteps), tool_calls: L('tool_calls', c.toolCalls), succeeded_tool_calls: L('succeeded_tool_calls', c.succeeded),
      input_tokens: L('input_tokens', c.input), output_tokens: L('output_tokens', c.output), total_tokens: L('total_tokens', c.total), cost_usd: money, next_ord: L('next_ord', p.nextOrd),
      ...(loop ? { loop_last_tool: loop.loop_last_tool, loop_last_args_hash: loop.loop_last_args_hash === null ? null : mongoBytes(loop.loop_last_args_hash), loop_repeats: L('loop_repeats', loop.loop_repeats), loop_reflected: loop.loop_reflected } : {}),
      ...(p.outcomeRec?.error ? { outcome_error: payloadText(p.outcomeRec.error) } : {}),
      ...(ended ? {
        counted_input_tokens: L('counted_input_tokens', c.input), counted_output_tokens: L('counted_output_tokens', c.output), counted_total_tokens: L('counted_total_tokens', c.total),
        counted_model_steps: L('counted_model_steps', c.modelSteps), counted_tool_calls: L('counted_tool_calls', c.toolCalls), counted_cost_usd: money,
      } : {}),
    },
  });
  if (won === 'existed') return won;
  await moveRunCountInMongo(tx, p.orgId, p.runId, undefined, status as never);
  if (p.details) {
    const x = p.details;
    await mongoInsertIfAbsent(tx, {
      table: 'run_details', key: { org_id: p.orgId, run_id: p.runId },
      values: {
        input: x.input === null ? null : payloadText(x.input), output: x.output === null ? null : payloadText(x.output), memory_layout: jsonValue(engine, x.memoryLayout), input_at: x.inputAt, actor: x.actor, starter: x.starter, origin: x.origin,
        // As `recordModelChoice` writes it (admission/mongo.ts).
        model_config: x.modelChoice === null ? null : { spec: x.modelChoice },
        work_key: x.workKey, work_key_hash: x.workKey === null ? null : mongoBytes(sha256(x.workKey)),
        work_scope: x.workScope?.value ?? null, work_scope_kind: x.workScope?.kind ?? null,
        input_hash: x.inputHash ? mongoBytes(Buffer.from(x.inputHash.hex, 'hex')) : null, input_hash_form: x.inputHash?.form ?? null,
        created_at: p.run.created, ...limitCells(p),
      },
    });
  }
  for (const s of p.steps) {
    await mongoInsertIfAbsent(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: modelStepKey(s.n) },
      values: {
        kind: 'model', state: s.partial ? 'released' : 'succeeded', claim_started_at: s.created, attempts: L('attempts', 1), seq: L('seq', s.n), payload: payloadText(s.record),
        created_at: s.created, ord: L('ord', s.ord), partial: s.partial, estimate_charged: s.charged, ...(s.reqHash ? { req_hash: mongoBytes(s.reqHash) } : {}),
      },
    });
  }
  for (const c of p.claims) {
    await mongoInsertIfAbsent(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: modelStepKey(c.n) },
      values: {
        kind: 'model', state: c.state, claim_started_at: c.startedAt, attempts: L('attempts', 1), seq: L('seq', c.n), created_at: c.startedAt, partial: false, estimate_charged: false,
        holder_process_id: c.processId, holder_hold_id: c.holdId, ...(c.reqHash ? { req_hash: mongoBytes(c.reqHash) } : {}),
      },
    });
  }
  for (const m of p.marks.taints) {
    await mongoInsertIfAbsent(tx, {
      table: 'run_taints', key: { org_id: p.orgId, run_id: p.runId, slot: m.slot },
      values: { at: m.at, source: m.source, tool_call_id: m.toolCallId, tool_name: m.toolName, reason: m.reason },
    });
  }
  for (const m of p.marks.incidents) {
    await mongoInsertIfAbsent(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: m.stepKey },
      values: { kind: 'incident', state: 'succeeded', claim_started_at: m.at, attempts: L('attempts', 0), payload: payloadText({ v: m.incident }), created_at: m.at, partial: false, estimate_charged: false },
    });
  }
  for (const r of p.records) {
    await mongoInsertIfAbsent(tx, {
      table: 'steps', key: { org_id: p.orgId, owner_kind: 'run', owner_id: p.runId, step_key: r.stepKey },
      values: { kind: r.kind, state: 'succeeded', claim_started_at: r.at, attempts: L('attempts', 0), payload: payloadText(r.payload), created_at: r.at, partial: false, estimate_charged: false },
    });
  }
  for (const e of p.events) {
    await mongoInsertIfAbsent(tx, { table: 'run_events', key: { org_id: p.orgId, run_id: p.runId, seq: L('seq', e.seq) }, values: { v: L('v', 1), payload: payloadText(e.payload), created_at: e.at } });
  }
  await insertCallsMongo(tx, engine, p.calls, p.orgId);
  await insertRowsMongo(tx, engine, p.wf.rows);
  await recordMovedMongo(tx, p.moved);
  // A birth's insert records the run's change for the feed (P5-12, PL57e): the upgrade's runs are listed by it as born now.
  await recordRunChangeInMongo(tx, p.orgId, p.runId);
  return won;
}

/** The step `legacy-runs`: every 0.18 run in the renamed `gnl_runs`, in its key order, one transaction per run. */
export async function moveLegacyRuns(engine: Engine, keys: KeyRing): Promise<RunsMoveReport> {
  const out = {
    moved: 0, existed: 0, unstampedInputs: [] as string[], recordless: [] as string[], unplaced: [] as string[], deferred: {} as Record<string, number>,
    deepChains: [] as string[], tombstoned: [] as Array<{ runId: string; kind: 'erased' | 'swept' }>, limitsUnreadable: [] as string[], modelChoiceUnreadable: [] as string[], marksUnreadable: [] as string[], recordsUnreadable: [] as string[], pointerMismatch: [] as string[], compOrphans: [] as string[],
    turnOnly: [] as string[], turnUnreadable: [] as string[],
  };
  if (!(await legacyTableExists(engine, 'runs'))) return out;
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'runs', after, LEGACY_PAGE);
    for (const row of page.rows) {
      const p = await planRun(engine, keys, row, out);
      try { gateId('runId', p.runId); if (p.orgId !== '') gateId('orgId', p.orgId); } catch { out.unplaced.push(p.full); continue; }
      const won = engine.family === 'mongo'
        ? await engine.transaction((tx) => insertMongo(tx, engine, keys, p), { label: 'upgrade.runs' })
        : await engine.transaction((tx) => insertSql(tx, keys, p), { label: 'upgrade.runs' });
      if (typeof won === 'object') out.tombstoned.push({ runId: p.full, kind: won.refused });
      else if (won === 'inserted') out.moved++; else out.existed++;
    }
    after = page.next;
  } while (after !== undefined);
  // THE REGISTRY-ONLY RUNS (owner decision, 4 Dec 2026, kararlar-ek.md "orphan data with no store row is closed to
  // staff", and the coordinator's ruling: orphan data is the upgrade's): a workflow run whose `wfrun:<id>` registry row
  // and step records are in the journal with no `:input` and no model or tool record has no row in `gnl_runs` (0.18
  // indexed a run by those), yet 0.18 read it as a run, staff's (`rowsPresent`). It is moved the same way, from a
  // row made of its registry record (no `:input`: staff's, `owner_recorded` false, listed under `recordless`), so it
  // is staff's here too, never the first caller's. First wins on its `runs` row, as above: resumable.
  for await (const row of registryOnlyRuns(engine)) {
    const p = await planRun(engine, keys, row, out);
    try { gateId('runId', p.runId); if (p.orgId !== '') gateId('orgId', p.orgId); } catch { out.unplaced.push(p.full); continue; }
    const won = engine.family === 'mongo'
      ? await engine.transaction((tx) => insertMongo(tx, engine, keys, p), { label: 'upgrade.runs' })
      : await engine.transaction((tx) => insertSql(tx, keys, p), { label: 'upgrade.runs' });
    if (typeof won === 'object') out.tombstoned.push({ runId: p.full, kind: won.refused });
    else if (won === 'inserted') out.moved++; else out.existed++;
  }
  return out;
}

const WF_REGISTRY = 'wfrun:';

/**
 * Each `wfrun:<id>` registry record (the root's, then each organization's, `org:<o>:wfrun:<id>`) whose run has no row in
 * `gnl_runs`, as that table's row would read (`run_id` the run's 0.18 key, its times the record's). Each scope's
 * registry by its key range (`legacyJournalScopes`): no walk of the journal.
 */
async function* registryOnlyRuns(engine: Engine): AsyncGenerator<LegacyRow> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return;
  for (const orgId of await legacyJournalScopes(engine)) {
    for (const r of await readLegacyRange(engine, 'run_journal', scopedKey(orgId, WF_REGISTRY))) {
      const runId = scopeOf(String(r.key)).rest.slice(WF_REGISTRY.length);
      if (runId === '') continue;
      const full = scopedKey(orgId, runId);
      if ((await readLegacyRange(engine, 'runs', full, true)).length > 0) continue; // moved by its `gnl_runs` row
      yield { run_id: full, created_at: r.created_at ?? null, updated_at: r.created_at ?? null };
    }
  }
}

// A RUN'S OWN TOOL RECORDS (plan A15, U-8's run-scoped rows; design §4.4 THE SAME RECORD'S TOOL ROWS, THE UPGRADED
// MIRROR AND THE MISSING HASH, UPGRADE OF A WINDOW'S RECORDS' rows for a mirror, a pointer and a refused record):
// planned from the run's records as `legacy-runs` reads them, and written in the run's own transaction, so a run is
// moved whole or not at all (a kill at any statement resumes by the run's first-wins row).
//   - `<run>:tool:<C>` (C a provider's call id): C's `tool_calls` row, `dedupe = 'call'`, its fields as stored;
//     A MIRROR (`mirrorOf` a window key) takes `args_hash` from that key and `source_*` parsed from it; any other
//     record its own `argsHash`, else `argsHash(parseModelInput(input))` of the model step's tool-call part that
//     names C, else NULL (PL86b). A `running` record is carried as a claim (`claim_epoch` 1, no holder): the call in
//     doubt; a `released` one as `given_back` (no record, as 0.18 read it).
//   - `<run>:tool:args-<tool>-<hash>` (the legacy args-mode record): ONE row, `dedupe = 'args'`, `tool_call_id` =
//     `args-` + 32 hex of sha256(tool) + `-` + hash (PL93a), `args_hash` the hash, `source_*` NULL.
//   - `<run>:proc:__gnl_window_claim:<C>` (A POINTER): `window_pointed = true` on C's row; with no record of C, A POINTER
//     ROW (`running` with no holder, `ord` NULL, PL124f). A pointer whose key differs from its mirror's `mirrorOf`: the
//     mirror's wins and the call is reported. C's own `refused` record takes `source_*` from its pointer.
//   - `<owner>:comp:<suffix>` (compensation, D:6154; PL56k, PL59d, PL59e): the `comp_*` columns of the suffix's row; a
//     carried `running` or `comp-failed` is written STALE (`comp_claim_epoch = 1`, `comp_started_at` the earlier of its
//     own time and the upgrade's clock minus 31 s); the refund key copied byte for byte (`comp_provider_key`, today's
//     `orgPart + <owner>:comp:<suffix>`), and a never-refunded args row given today's suffix.
//   - `<run>:proc:late-<suffix>` (a call's late reports): one `tool_call_late_reports` row per report.
//   - `<run>:task-spec:<C>` (a background call's spec, B4 S6): `task_spec` (as stored) and `task_run_id`
//     (`task:<run>:<C>`) of C's row, as "record a background call's task spec" writes them; with the task's own
//     tombstone (`task:<run>:<C>:proc:__gnl_compensated`, a task condemned and possibly never born) also
//     `task_condemned_at`, its time — the launcher's mark "condemn a background call's task" writes, which refuses the
//     task's birth. A spec with no tool record of C is not carried (it stays, counted under `deferred`).
//   - a call-mode record's planned side records (`sideRecords`, `journal.ts:46-49`) → `tool_calls.side_records`, as stored.
// THE CALL'S ENGINE ID: `call_id` is random when the engine writes a row; the upgrade derives it from the row's own
// unique triple (organization, run, provider id), so a resumed run writes the same rows as a clean one.
import { createHash } from 'node:crypto';
import { argsHash } from '../../hash.js';
import { upgradeFormat } from '../../format.js';
import { mongoBytes, mongoLong, type MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { payloadText } from '../values.js';
import { countable } from '../tool-calls/rules.js';
import { parseWindowKey } from '../tool-calls/window-rules.js';
import type { KeyRing } from '../keys.js';
import { carriedTime, scopeOf, scopedKey, whole } from './carry.js';

/** A record of the run as `legacy-runs` reads it (its key after `<run>:`, its value, its stored order). */
export interface RunRec { readonly rest: string; readonly value: unknown; readonly createdAt: number; readonly ord: number; readonly key: string }

/**
 * A cell's kind. `payload` is an opaque payload where `null`/`undefined` is the column's NULL (absent); `value` is a
 * RECORDED value, written as the payload codec's text whatever it is (`undefined` and `null` included), as the store's
 * own writes record a result: a recorded void result carried as NULL read as "no result" and ran its step again.
 */
export type Kind = 'text' | 'int' | 'bool' | 'time' | 'json' | 'payload' | 'value' | 'bytes';
export type Cell = readonly [Kind, unknown];

/** One planned row: its columns with their kinds, written per engine at insert. */
export interface PlannedRow { readonly table: string; readonly key: Record<string, Cell>; readonly values: Record<string, Cell> }

export interface CallsReport {
  /** Calls whose pointer names another window key than their mirror's `mirrorOf` (the mirror's wins). */
  pointerMismatch: string[];
  /** Compensation records with no tool row of their suffix (not carried). */
  compOrphans: string[];
}

const POINTER = 'proc:__gnl_window_claim:';
const COMPENSATED = 'proc:__gnl_compensated';
/** A background call's spec under its launcher's run (`runKeys.taskSpec`). */
const TASK_SPEC = 'task-spec:';
/** How far back a carried `running` compensation is dated at most (stale beyond today's 30 s claim TTL). */
const COMP_STALE_MS = 31_000;

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The engine id the upgrade gives a call row: from its unique triple, 36 characters. */
export const upgradedCallId = (orgId: string, runId: string, toolCallId: string): string => `u18-${sha(`${orgId}\u0000${runId}\u0000${toolCallId}`).slice(0, 32)}`;

/** The `tool_call_id` of a legacy args-mode record (PL93a): bounded, unique in the run, never a provider's id. */
export const argsCallId = (toolName: string, hash: string): string => `args-${sha(toolName).slice(0, 32)}-${hash}`;

/** `args-<tool>-<hash>` parsed (a tool name holds no `:`; the hash is the last 16 hex). */
export function parseArgsSuffix(suffix: string): { toolName: string; hash: string } | undefined {
  const m = /^args-(.+)-([0-9a-f]{16})$/.exec(suffix);
  return m ? { toolName: m[1]!, hash: m[2]! } : undefined;
}

/** A window key as a record holds it, without an organization's space (`org:<o>:`), which the view adds. */
const bareKey = (key: string): string => scopeOf(key).rest;

/** Today's `parseModelInput` (`time-travel.ts:40`): a JSON string parsed, anything else as is. */
function parseModelInput(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  try { return JSON.parse(input); } catch { return input; }
}

/** The tool-call parts of the run's model records, by provider id (`compensation.ts#callsFromModelSteps`'s reading). */
function modelCalls(recs: readonly RunRec[]): Map<string, { input: unknown; toolName?: string }> {
  const out = new Map<string, { input: unknown; toolName?: string }>();
  for (const r of recs) {
    if (!/^model:\d+$/.test(r.rest)) continue;
    const v = obj(upgradeFormat(r.value, r.key));
    for (const part of [...((v?.content as unknown[]) ?? []), ...((v?.parts as unknown[]) ?? [])]) {
      const p = obj(part);
      if (p?.type !== 'tool-call' || typeof p.toolCallId !== 'string') continue;
      out.set(p.toolCallId, { input: p.input, ...(typeof p.toolName === 'string' ? { toolName: p.toolName } : {}) });
    }
  }
  return out;
}

export interface CallsPlanInput {
  readonly orgId: string;
  readonly runId: string;
  readonly requestRootId: string;
  readonly subjectId: string | null;
  readonly recs: readonly RunRec[];
  /** Each tool record's place in today's order of the run's model and tool records (1-based). */
  readonly ordOf: (rec: RunRec) => number;
  readonly engine: Engine;
  readonly keys: KeyRing;
  /** The upgrade's clock, in milliseconds (one reading per run). */
  readonly nowMs: number;
  /** Each background call C's task tombstone (`task:<run>:<C>:proc:__gnl_compensated`), read by the caller: its key and time. */
  readonly condemnedTasks?: ReadonlyMap<string, { readonly key: string; readonly at: number }>;
}

export interface CallsPlan {
  readonly rows: PlannedRow[];
  /** Cross-run `ranBy` pairs to resolve in the transaction: the row's call id, then the pair. */
  readonly ranByElsewhere: Array<{ callId: string; runId: string; toolCallId: string }>;
  /** `runs.compensated_at` (the run's compensation tombstone), or none. */
  readonly compensatedAt: ExactTime | null;
  /** The journal keys these rows were placed from (the upgrade deletes them once every step is done, moved-keys.ts). */
  readonly moved: readonly string[];
}

/** The run's `tool_calls` rows and their late reports, planned (see the file's head). */
export function planRunCalls(i: CallsPlanInput, report: CallsReport): CallsPlan {
  const { orgId, runId, engine } = i;
  const t = (ms: number | null): Cell => ['time', ms === null ? null : carriedTime(engine, ms)];
  const parts = modelCalls(i.recs);
  const pointers = new Map<string, { claim: string; rec: RunRec }>();
  for (const r of i.recs) {
    if (!r.rest.startsWith(POINTER)) continue;
    const claim = str(obj(r.value)?.claim);
    if (claim) pointers.set(r.rest.slice(POINTER.length), { claim: bareKey(claim), rec: r });
  }
  const comps = new Map<string, RunRec>();
  for (const r of i.recs) if (r.rest.startsWith('comp:')) comps.set(r.rest.slice('comp:'.length), r);
  const lates = new Map<string, RunRec>();
  for (const r of i.recs) if (r.rest.startsWith('proc:late-')) lates.set(r.rest.slice('proc:late-'.length), r);
  const specs = new Map<string, RunRec>();
  for (const r of i.recs) if (r.rest.startsWith(TASK_SPEC)) specs.set(r.rest.slice(TASK_SPEC.length), r);

  const rows: PlannedRow[] = [];
  const ranByElsewhere: CallsPlan['ranByElsewhere'] = [];
  const moved: string[] = [];
  const seen = new Set<string>();
  const source = (key: string | null): Record<string, Cell> => {
    const k = key ? parseWindowKey(key) : undefined;
    return {
      source_claim_kind: ['text', k ? 'idem' : null], source_scope_kind: ['text', k?.scopeKind ?? null], source_scope_id: ['text', k?.scopeId ?? null],
      source_tool_name: ['text', k?.toolName ?? null], source_key_hash: ['bytes', k ? i.keys.claimDigest(k.digest) : null], source_subject_id: ['text', null],
    };
  };
  const base = (toolCallId: string, callAddress: string): { key: Record<string, Cell>; callId: string } => {
    const callId = upgradedCallId(orgId, runId, toolCallId);
    return { callId, key: { org_id: ['text', orgId], call_id: ['text', callId] } };
  };

  for (const r of i.recs) {
    if (!r.rest.startsWith('tool:')) continue;
    const suffix = r.rest.slice('tool:'.length);
    const v = obj(upgradeFormat(r.value, r.key));
    if (!v || typeof v.status !== 'string') continue;
    const args = parseArgsSuffix(suffix);
    const toolCallId = args ? argsCallId(args.toolName, args.hash) : suffix;
    const mirrorOf = args ? null : str(v.mirrorOf) === null ? null : bareKey(v.mirrorOf as string);
    const mirrorKey = mirrorOf ? parseWindowKey(mirrorOf) : undefined;
    const pointer = args ? undefined : pointers.get(suffix);
    if (pointer && mirrorOf && pointer.claim !== mirrorOf) report.pointerMismatch.push(scopedKey(orgId, `${runId}:tool:${suffix}`));
    const part = args ? undefined : parts.get(suffix);
    let hash: string | null;
    if (args) hash = args.hash;
    else if (mirrorKey) hash = mirrorKey.digest;
    else if (typeof v.argsHash === 'string' && /^[0-9a-f]{16}$/.test(v.argsHash)) hash = v.argsHash;
    else hash = part ? argsHash(parseModelInput(part.input)) : null;
    const toolName = str(v.toolName) ?? args?.toolName ?? mirrorKey?.toolName ?? part?.toolName ?? '';
    // A 0.18 status as today's state (0.18 wrote `running`, `succeeded`, `failed`, `denied`, `reflected`, `refused`,
    // `suspended`, and `released`): `released` (`attempt.ts` giveBack's `{notStarted: true}`, or an operator's release of
    // a failed claim, `{previous: 'failed'}`) read as NO record in 0.18 (`isUnstartedRelease`), today's `given_back`,
    // settled when it was released.
    const released = v.status === 'released';
    const state = released ? 'given_back' : v.status;
    const dnd = obj(v.declaredNotDone);
    const { attempts: dndAttempts, ...dndRest } = dnd ?? {};
    const ranBy = obj(v.ranBy);
    const ranRun = str(ranBy?.runId), ranCall = str(ranBy?.toolCallId);
    const declared = obj(v.declaredBy);
    const sideEffect = v.sideEffect === true;
    const delegation = v.delegation === true;
    const counts = state === 'succeeded' || state === 'failed' ? countable({ state, sideEffect } as never, { delegation, sideEffect }) : false;
    const { key, callId } = base(toolCallId, `${runId}:tool:${suffix}`);
    seen.add(suffix);
    moved.push(r.key);
    // A pointer naming another key than its mirror is reported, its key not carried: it stays.
    if (pointer && !(mirrorOf && pointer.claim !== mirrorOf)) moved.push(pointer.rec.key);
    // The source: a mirror's `mirrorOf`; a refused record's pointer (W15's rule); every other record none.
    const src = mirrorOf ?? (state === 'refused' && pointer ? pointer.claim : null);
    const comp = comps.get(suffix);
    const c = obj(comp?.value);
    const compState = c && (c.status === 'running' || c.status === 'compensated' || c.status === 'comp-failed') ? (c.status as string) : null;
    const stale = compState === 'running' || compState === 'comp-failed';
    const compStarted = compState === 'running' ? Math.min(num(c!.startedAt) ?? i.nowMs, i.nowMs - COMP_STALE_MS) : null;
    // The provider's refund key, byte for byte: today's `orgPart + <owner>:comp:<suffix>` (an args row's suffix kept).
    const providerKey = comp ? comp.key : args ? scopedKey(orgId, `${runId}:comp:${suffix}`) : null;
    // A background call's task (a launcher is a call-mode call): its spec and, condemned, the launcher's mark.
    const spec = args ? undefined : specs.get(suffix);
    const condemned = spec ? i.condemnedTasks?.get(suffix) : undefined;
    if (ranRun !== null && ranCall !== null && ranRun !== runId) ranByElsewhere.push({ callId, runId: ranRun, toolCallId: ranCall });
    rows.push({
      table: 'tool_calls', key,
      values: {
        run_id: ['text', runId], request_root_id: ['text', i.requestRootId], call_address: ['text', `${runId}:tool:${suffix}`], tool_call_id: ['text', toolCallId],
        subject_id: ['text', i.subjectId], tool_name: ['text', toolName], args_hash: ['bytes', hash === null ? null : Buffer.from(hash, 'hex')],
        dedupe: ['text', args ? 'args' : 'call'], idempotency_key: ['text', str(v.idempotencyKey)], state: ['text', state],
        // A carried `running` record is a CLAIM (epoch 1, no holder: its 0.18 process is gone), the call in doubt as 0.18
        // read it (judged by its stamp's age), never epoch 0 with no holder: that is the seat's row before any claim, which
        // reads as no record (call-row.ts `seatOnly`), and a completed side record would then speak for an unfinished call.
        claim_epoch: ['int', state === 'running' ? 1 : 0], attempt: ['int', num(v.attempts)], claim_ttl_ms: ['int', state === 'running' ? num(v.claimTtlMs) : null],
        side_effect: ['bool', sideEffect], delegation: ['bool', delegation],
        // Resolved below when the pair is the run's own row (a cross-run pair in the transaction).
        ran_by_call_id: ['text', ranRun === runId && ranCall !== null ? upgradedCallId(orgId, runId, ranCall) : null],
        concluded_dead_at: t(state === 'running' ? num(obj(v.concludedDead)?.at) : null),
        declared_not_done: ['json', dnd ? dndRest : null], declared_not_done_attempts: ['int', num(dndAttempts)],
        result: 'output' in v ? ['value', v.output] : ['payload', null], error: ['payload', state === 'failed' && v.error !== undefined ? v.error : null],
        ...source(src), seat_state: ['text', counts ? 'counted' : 'none'],
        started_at: t(state === 'running' ? (num(v.startedAt) ?? r.createdAt) : r.createdAt), renewed_at: t(state === 'running' ? (num(v.startedAt) ?? r.createdAt) : null),
        did_not_run: ['bool', v.didNotRun === true ? true : null], ...(released ? { settled_at: t(num(v.releasedAt) ?? r.createdAt) } : {}),
        declared_by: ['text', str(declared?.by)], declared_at: t(num(declared?.at)), declared_note: ['text', str(declared?.note)],
        side_records_due: ['bool', v.sideRecordsDue === true ? true : null], side_records: ['json', v.sideRecords ?? null], answers: ['json', Array.isArray(v.answers) ? v.answers : null],
        overruled_answer: ['json', v.overruledAnswer ?? null], prior_failure: ['json', v.priorFailure ?? null],
        resolved_call_ids: ['json', Array.isArray(v.resolvedToolCallIds) ? v.resolvedToolCallIds : null], resolved_by: ['json', Array.isArray(v.resolvedBy) ? v.resolvedBy : null],
        comp_state: ['text', compState], comp_claim_epoch: ['int', stale ? 1 : null], comp_attempts: ['int', compState === 'comp-failed' ? num(c!.attempts) : null],
        comp_provider_key: ['text', providerKey], comp_result: compState === 'compensated' ? ['value', c!.output ?? null] : ['payload', null],
        comp_error: ['json', compState === 'comp-failed' ? (c!.error ?? null) : null], comp_started_at: t(compStarted),
        comp_settled_at: t(compState === 'compensated' ? num(c!.at) : null),
        ord: ['int', i.ordOf(r)], window_pointed: ['bool', pointer !== undefined && !args],
        ran_by_run_id: ['text', ranRun !== null && ranCall !== null ? ranRun : null], ran_by_tool_call_id: ['text', ranRun !== null && ranCall !== null ? ranCall : null],
        ...(spec ? { task_spec: ['payload', spec.value ?? null] as Cell, task_run_id: ['text', `task:${runId}:${suffix}`] as Cell, task_condemned_at: t(condemned ? condemned.at : null) } : {}),
      },
    });
    if (spec) moved.push(spec.key);
    if (condemned) moved.push(condemned.key);
    // The call's late reports (a run's call: `<run>:proc:late-<suffix>`), one row each.
    const late = lates.get(suffix);
    const list = (obj(late?.value)?.late as unknown[] | undefined) ?? [];
    // A compensation record of a state the row holds, and late reports the rows carry, are moved; anything else stays.
    if (comp && compState !== null) moved.push(comp.key);
    if (late && Array.isArray(obj(late.value)?.late)) moved.push(late.key);
    list.forEach((x, n) => {
      const lr = obj(x) ?? {};
      const reportId = str(lr.id) ?? `u18-${sha(`${late!.key}\u0000${n}`).slice(0, 32)}`;
      rows.push({
        table: 'tool_call_late_reports', key: { org_id: ['text', orgId], report_id: ['text', reportId] },
        values: {
          call_id: ['text', callId], attempt: ['int', num(lr.attempt)], outcome: ['text', 'succeeded'], result: lr.output === undefined ? ['payload', null] : ['value', lr.output],
          same_as_settled: ['bool', typeof lr.sameAsSettled === 'boolean' ? lr.sameAsSettled : null], reported_at: t(num(lr.at) ?? late!.createdAt),
          run_id: ['text', runId], subject_id: ['text', i.subjectId],
        },
      });
    });
  }
  // A POINTER ROW: a pointer with no record of its call (PL124f).
  for (const [c, p] of pointers) {
    if (seen.has(c)) continue;
    const k = parseWindowKey(p.claim);
    const { key } = base(c, `${runId}:tool:${c}`);
    moved.push(p.rec.key);
    rows.push({
      table: 'tool_calls', key,
      values: {
        run_id: ['text', runId], request_root_id: ['text', i.requestRootId], call_address: ['text', `${runId}:tool:${c}`], tool_call_id: ['text', c],
        subject_id: ['text', i.subjectId], tool_name: ['text', k?.toolName ?? ''], args_hash: ['bytes', k ? Buffer.from(k.digest, 'hex') : null],
        dedupe: ['text', 'call'], state: ['text', 'running'], claim_epoch: ['int', 0], side_effect: ['bool', false], delegation: ['bool', false],
        seat_state: ['text', 'none'], started_at: ['time', STORE_NOW], window_pointed: ['bool', true], ord: ['int', null], ...source(p.claim),
      },
    });
  }
  for (const [suffix, r] of comps) if (!seen.has(suffix)) report.compOrphans.push(r.key);
  const tomb = i.recs.find((r) => r.rest === COMPENSATED);
  const tombAt = tomb ? (num(obj(tomb.value)?.at) ?? tomb.createdAt) : null;
  if (tomb) moved.push(tomb.key);
  return { rows, ranByElsewhere, compensatedAt: tombAt === null ? null : carriedTime(engine, tombAt), moved };
}

/** The run records this module places (they are not counted as `deferred` by `legacy-runs`). */
/** A background call's spec record, and the call C it names (placed when the run has a tool record of C). */
export const taskSpecCall = (rest: string): string | undefined => (rest.startsWith(TASK_SPEC) ? rest.slice(TASK_SPEC.length) : undefined);

export const placesRecord = (rest: string): boolean =>
  rest.startsWith('tool:') || rest.startsWith(POINTER) || rest.startsWith('comp:') || rest.startsWith('proc:late-') || rest === COMPENSATED;

function sqlCell(tx: SqlTx, field: string, [kind, v]: Cell): unknown {
  if (kind === 'value') return payloadText(v); // a recorded value, void and null included
  if (v === null || v === undefined) return null;
  const d = tx.dialect;
  switch (kind) {
    case 'int': return d.bindInt(typeof v === 'bigint' ? v : Math.trunc(v as number));
    case 'json': return JSON.stringify(v);
    case 'payload': return payloadText(v); // an opaque payload: the payload codec's text (PL132)
    case 'bytes': return d.bindBytes(v as Buffer);
    default: return v; // text, bool, time: `render` binds them
  }
}
function mongoCell(engine: Engine, field: string, [kind, v]: Cell): unknown {
  if (kind === 'value') return payloadText(v); // a recorded value, void and null included
  if (v === null || v === undefined) return null;
  switch (kind) {
    case 'int': return typeof v === 'bigint' ? mongoLong(field, v) : whole(engine, field, v as number);
    case 'json': return JSON.parse(JSON.stringify(v));
    case 'payload': return payloadText(v);
    case 'bytes': return mongoBytes(v as Buffer);
    default: return v;
  }
}
const cells = (row: Record<string, Cell>, f: (field: string, c: Cell) => unknown) => Object.fromEntries(Object.entries(row).map(([k, c]) => [k, f(k, c)]));

/** A planned row's columns in an SQL statement's form, and in MongoDB's. */
export const sqlCells = (tx: SqlTx, row: Record<string, Cell>): Record<string, unknown> => cells(row, (f, c) => sqlCell(tx, f, c));
export const mongoCells = (engine: Engine, row: Record<string, Cell>): Record<string, unknown> => cells(row, (f, c) => mongoCell(engine, f, c));

/** Planned rows inserted in the caller's SQL transaction, each first wins. */
export async function insertRowsSql(tx: SqlTx, rows: readonly PlannedRow[]): Promise<number> {
  let n = 0;
  for (const r of rows) if ((await firstWinsInsert(tx, { table: r.table, key: cells(r.key, (f, c) => sqlCell(tx, f, c)), values: cells(r.values, (f, c) => sqlCell(tx, f, c)) })) === 'inserted') n++;
  return n;
}
/** The same on MongoDB. */
export async function insertRowsMongo(tx: MongoTx, engine: Engine, rows: readonly PlannedRow[]): Promise<number> {
  let n = 0;
  for (const r of rows) if ((await mongoInsertIfAbsent(tx, { table: r.table, key: cells(r.key, (f, c) => mongoCell(engine, f, c)), values: cells(r.values, (f, c) => mongoCell(engine, f, c)) })) === 'inserted') n++;
  return n;
}

/** The planned rows inserted in the run's SQL transaction (first wins), then the cross-run `ranBy` pairs resolved. */
export async function insertCallsSql(tx: SqlTx, plan: CallsPlan, orgId: string): Promise<void> {
  const d = tx.dialect;
  await insertRowsSql(tx, plan.rows);
  for (const x of plan.ranByElsewhere) {
    const hit = await tx.query(`SELECT call_id FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [orgId, x.runId, x.toolCallId]);
    const id = hit.rows[0] ? d.readText(hit.rows[0].call_id) : null;
    if (id) await tx.query(`UPDATE ${d.table('tool_calls')} SET ran_by_call_id = $1 WHERE org_id = $2 AND call_id = $3`, [id, orgId, x.callId]);
  }
}

/** The same on MongoDB. */
export async function insertCallsMongo(tx: MongoTx, engine: Engine, plan: CallsPlan, orgId: string): Promise<void> {
  await insertRowsMongo(tx, engine, plan.rows);
  for (const x of plan.ranByElsewhere) {
    const hit = await tx.coll('tool_calls').findOne({ org_id: orgId, run_id: x.runId, tool_call_id: x.toolCallId }, { session: tx.session });
    if (hit) await tx.coll('tool_calls').updateOne({ org_id: orgId, call_id: x.callId }, { $set: { ran_by_call_id: hit.call_id } }, { session: tx.session });
  }
}

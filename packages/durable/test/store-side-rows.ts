// A call-mode call's side records as the STORE holds them (B4 S2.2 (c)): its duplicate marker, cross-channel id and
// semantic record are the store's side rows (`call_claims` kinds `dup`, `xid`, `sem`), no longer the journal keys
// `<request>:proc:dup-…`, `xthr:<thread>:dup-…`, `xid:res:…`, `xthr:<thread>:sem-…`. Engine tests read the same facts
// from there, in the shape today's code reads them (side-rows.ts `markerOfRow`, `xidOfRow`, `semOfRow`), and move the
// store's clock for a row the way the store's own tests do: its time columns written back by the store's clock.
import { scopeOf } from '../src/store-scope.js';
import { portOfGiven } from '../src/store/link.js';
import { writeOrg } from '../src/store/restriction.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { readMongoTime, readMongoWhole, readMongoBigInt, type MongoEngine } from '../src/store/mongo-engine.js';
import type { SideRow } from '../src/store/tool-calls/side-types.js';
import { recordOfRow } from '../src/call-row.js';
import { displayMillis, type ExactTime } from '../src/store/time.js';
import { xidOfRow, semOfRow, markerOfRow, xidRowKey } from '../src/side-rows.js';
import type { XidRecord, XidPlan } from '../src/xid.js';
import type { SemDupRecord } from '../src/semantic-dup.js';

/**
 * The store a journal, storage handle or view belongs to, and the organization its rows are written under. A given made
 * by the BUILT package (`@gnldev/durable`, as the studio's tests use it) is known only to the built package's registry:
 * `built` reads it through that one.
 */
async function storeOf(given: unknown, built = false): Promise<{ store: Store; at: { via: unknown; orgId?: string }; orgId: string; engine: ReturnType<typeof engineOf> }> {
  const lib = built
    ? {
      scopeOf: (await import('../dist/store-scope.js')).scopeOf as typeof scopeOf, engineOf: (await import('../dist/store/port.js')).engineOf as unknown as typeof engineOf,
      portOfGiven: (await import('../dist/store/link.js')).portOfGiven as unknown as typeof portOfGiven, writeOrg: (await import('../dist/store/restriction.js')).writeOrg as unknown as typeof writeOrg,
    }
    : { scopeOf, engineOf, portOfGiven, writeOrg };
  const s = await lib.scopeOf(given, 'test');
  // `at` carries an `orgId` only for an unbound port ('' = the root); a port bound to an organization (`withOrg`) leaves it to
  // `via`, so the rows' `org_id` is read from the port's own restriction, not from `at`.
  const w = lib.writeOrg(lib.portOfGiven(given, 'test').restriction);
  return { ...s, orgId: w.kind === 'bound' ? w.orgId : '', engine: lib.engineOf(s.store) };
}

/** The person's cross-channel id of `plan` on the store (a call-mode call's), as today's `XidRecord`; undefined for none. */
export async function xidOnStore(given: unknown, plan: Pick<XidPlan, 'resourceId' | 'toolName' | 'identity'>): Promise<XidRecord | undefined> {
  const s = await storeOf(given);
  return xidOfRow(await s.store.toolCalls.readSide({ ...s.at, ...xidRowKey(plan) }));
}

/** A thread's semantic records of a tool on the store (the rows the semantic scan reads), as today's `SemDupRecord`. */
export async function semRecordsOnStore(given: unknown, threadId: string, toolName: string): Promise<SemDupRecord[]> {
  const s = await storeOf(given);
  const out: SemDupRecord[] = [];
  for (const row of await s.store.toolCalls.listSemRows({ ...s.at, threadId, toolName })) {
    const rec = semOfRow(row);
    if (rec) out.push(rec);
  }
  return out;
}

/** Which side rows a test means: their kind, and optionally their scope and tool. */
export interface SideWhere { readonly kinds: ReadonlyArray<'dup' | 'xid' | 'sem'>; readonly scopeKind?: string; readonly scopeId?: string; readonly toolName?: string }

function filterOf(orgId: string, w: SideWhere): Record<string, unknown> {
  return { org_id: orgId, ...(w.scopeKind ? { scope_kind: w.scopeKind } : {}), ...(w.scopeId ? { scope_id: w.scopeId } : {}), ...(w.toolName ? { tool_name: w.toolName } : {}) };
}

function sqlWhere(e: SqlEngine, orgId: string, w: SideWhere): { text: string; args: unknown[] } {
  const d = e.dialect;
  const f = filterOf(orgId, w);
  const args: unknown[] = Object.values(f);
  const parts = Object.keys(f).map((c, i) => `${d.id(c)} = $${i + 1}`);
  parts.push(`${d.id('kind')} IN (${w.kinds.map((k, i) => `$${args.length + i + 1}`).join(', ')})`);
  return { text: parts.join(' AND '), args: [...args, ...w.kinds] };
}

/**
 * A duplicate marker row as stored: its holder's run and call, in flight or not (an `erased` row is read as side-rows.ts
 * `markerOfRow` reads it: settled = done, else work that may be running), released or not, its time, and the liveness id of
 * its holder's process.
 */
export interface StoredMarker {
  readonly firstRunId?: string; readonly firstToolCallId?: string; readonly state: string; readonly inFlight: boolean; readonly released: boolean;
  readonly atMs?: number; readonly proc?: string; readonly priorHolder?: { readonly runId?: string };
}

/** The duplicate markers of a thread's tool on the store, raw (what the journal's `xthr:<thread>:dup-<tool>-…` keys held). */
export async function threadMarkersOnStore(given: unknown, threadId: string, toolName: string): Promise<StoredMarker[]> {
  const s = await storeOf(given);
  const w: SideWhere = { kinds: ['dup'], scopeKind: 'thread', scopeId: threadId, toolName };
  const e = s.engine;
  const rows: Array<{ state: string; proc: string | null; rest: any; at: ExactTime | null; settled: boolean }> = [];
  if (e.family === 'sql') {
    const d = e.dialect;
    const q = sqlWhere(e, s.orgId, w);
    const r = await e.query(`SELECT ${d.id('state')}, ${d.id('holder_process_id')}, ${d.jsonRead('record_rest')}, ${d.exactTimeRead(d.id('at'))} AS ${d.id('at')}, ${d.exactTimeRead(d.id('settled_at'))} AS ${d.id('settled_at')} FROM ${d.table('call_claims')} WHERE ${q.text}`, q.args);
    for (const x of r.rows as any[]) {
      const raw = x.record_rest;
      rows.push({
        state: String(d.readText(x.state)), proc: d.readText(x.holder_process_id), at: d.readTime(x.at), settled: d.readTime(x.settled_at) !== null,
        rest: raw === null || raw === undefined ? {} : typeof raw === 'string' || Buffer.isBuffer(raw) ? JSON.parse(String(raw)) : raw,
      });
    }
  } else {
    for (const x of await (e as MongoEngine).coll('call_claims').find({ ...filterOf(s.orgId, w), kind: 'dup' }).toArray()) {
      rows.push({ state: x.state, proc: x.holder_process_id ?? null, rest: x.record_rest ?? {}, at: readMongoTime(x.at), settled: readMongoTime(x.settled_at) !== null });
    }
  }
  return rows.map((x) => ({
    ...(x.rest.firstRunId !== undefined ? { firstRunId: x.rest.firstRunId } : {}), ...(x.rest.firstToolCallId !== undefined ? { firstToolCallId: x.rest.firstToolCallId } : {}),
    state: x.state, inFlight: x.state === 'in_flight' || (x.state === 'erased' && !x.settled), released: x.state === 'released',
    ...(x.at !== null ? { atMs: displayMillis(x.at) } : {}), ...(x.proc !== null ? { proc: x.proc } : {}),
    ...(x.rest.priorHolder ? { priorHolder: { ...(x.rest.priorHolder.runId !== undefined ? { runId: x.rest.priorHolder.runId } : {}) } } : {}),
  }));
}

/** Deletes side rows (the journal form: `deletePrefix` of their keys). Returns how many went. */
export async function deleteSideRows(given: unknown, w: SideWhere, opts: { built?: boolean } = {}): Promise<number> {
  const s = await storeOf(given, opts.built);
  const e = s.engine;
  if (e.family === 'sql') {
    const q = sqlWhere(e, s.orgId, w);
    return (await e.query(`DELETE FROM ${e.dialect.table('call_claims')} WHERE ${q.text}`, q.args)).rowCount ?? 0;
  }
  return (await (e as MongoEngine).coll('call_claims').deleteMany({ ...filterOf(s.orgId, w), kind: { $in: [...w.kinds] } })).deletedCount ?? 0;
}

/** The time columns a side row's windows and ages count from. */
export const SIDE_TIMES = ['at', 'settled_at', 'completed_by_at', 'prior_holder_at', 'renewed_at'] as const;

/**
 * Moves the given time columns of the matching side rows `ms` into the past (the passage of time on the store's clock,
 * as the store's own tests write it). A NULL time stays NULL.
 */
export async function ageSideRows(given: unknown, w: SideWhere, ms: number, cols: ReadonlyArray<(typeof SIDE_TIMES)[number]> = SIDE_TIMES): Promise<number> {
  const s = await storeOf(given);
  const e = s.engine;
  if (e.family === 'sql') {
    const d = e.dialect;
    const q = sqlWhere(e, s.orgId, w);
    const set = cols.map((c) => `${d.id(c)} = ${d.plusMs(d.id(c), String(-ms))}`).join(', ');
    return (await e.query(`UPDATE ${d.table('call_claims')} SET ${set} WHERE ${q.text}`, q.args)).rowCount ?? 0;
  }
  const set = Object.fromEntries(cols.map((c) => [c, { $cond: [{ $eq: [{ $ifNull: [`$${c}`, null] }, null] }, null, { $subtract: [`$${c}`, ms] }] }]));
  return (await (e as MongoEngine).coll('call_claims').updateMany({ ...filterOf(s.orgId, w), kind: { $in: [...w.kinds] } }, [{ $set: set }])).modifiedCount ?? 0;
}

type TextColumn = 'embed_model_id' | 'template_version' | 'canonical';

/** Writes plain text columns of the matching side rows (a stored value as an older deploy, or a hand, left it). Returns how many changed. */
export async function setSideColumns(given: unknown, w: SideWhere, values: Partial<Record<TextColumn, string>>): Promise<number> {
  const s = await storeOf(given);
  const e = s.engine;
  if (e.family === 'sql') {
    const d = e.dialect;
    const q = sqlWhere(e, s.orgId, w);
    const set = Object.keys(values).map((c, i) => `${d.id(c)} = $${q.args.length + i + 1}`).join(', ');
    return (await e.query(`UPDATE ${d.table('call_claims')} SET ${set} WHERE ${q.text}`, [...q.args, ...Object.values(values)])).rowCount ?? 0;
  }
  return (await (e as MongoEngine).coll('call_claims').updateMany({ ...filterOf(s.orgId, w), kind: { $in: [...w.kinds] } }, { $set: values })).modifiedCount ?? 0;
}

/**
 * A thread's state on the store: every side row of its scope (duplicate markers, semantic records, whatever their
 * state) and the canonical sentences they hold — what the journal's `xthr:<thread>:` keys held.
 */
export async function threadStateOnStore(given: unknown, threadId: string): Promise<{ rows: number; canonicals: string[] }> {
  const s = await storeOf(given);
  const e = s.engine;
  if (e.family === 'sql') {
    const d = e.dialect;
    const r = await e.query(`SELECT ${d.id('canonical')} FROM ${d.table('call_claims')} WHERE org_id = $1 AND scope_kind = 'thread' AND scope_id = $2`, [s.orgId, threadId]);
    const canonicals = (r.rows as any[]).map((x) => d.readText(x.canonical)).filter((c): c is string => typeof c === 'string');
    return { rows: r.rows.length, canonicals };
  }
  const rows = await (e as MongoEngine).coll('call_claims').find({ org_id: s.orgId, scope_kind: 'thread', scope_id: threadId }).toArray();
  return { rows: rows.length, canonicals: rows.map((x) => x.canonical).filter((c): c is string => typeof c === 'string') };
}

/** A person's cross-channel ids on the store (side rows `xid` of the scope `('subject', <person>)`), whatever their state. */
export async function xidRowsOnStore(given: unknown, resourceId: string): Promise<number> {
  const s = await storeOf(given);
  const e = s.engine;
  if (e.family === 'sql') {
    const d = e.dialect;
    const r = await e.query(`SELECT 1 AS x FROM ${d.table('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} = 'xid' AND scope_kind = 'subject' AND scope_id = $2`, [s.orgId, resourceId]);
    return r.rows.length;
  }
  return (await (e as MongoEngine).coll('call_claims').countDocuments({ org_id: s.orgId, kind: 'xid', scope_kind: 'subject', scope_id: resourceId }));
}

/**
 * EVERY side row of the store (every kind and scope), in a form two worlds can be compared in: what the row says
 * (kind, scope, tool, state, its holder's and completer's call, the run, its flags, the rest of its record), without
 * the per-database digest, the per-process holder columns and the times. Keyed `<kind> <scopeKind>:<scopeId> <tool> #n`
 * (n: the order among rows of that key by their state and holder call), so a row that is absent stays absent.
 */
export async function sideRowsSnapshot(given: unknown): Promise<Record<string, Record<string, unknown>>> {
  const s = await storeOf(given);
  const e = s.engine;
  const COLS = ['kind', 'scope_kind', 'scope_id', 'tool_name', 'state', 'holder_call_id', 'committed', 'nudged', 'not_started', 'completed_by_call_id', 'prior_holder_call_id', 'run_id', 'thread_id', 'owner_kind', 'subject_id'] as const;
  let rows: Array<Record<string, unknown>> = [];
  if (e.family === 'sql') {
    const d = e.dialect;
    const r = await e.query(`SELECT ${COLS.map((c) => d.id(c)).join(', ')}, ${d.jsonRead('record_rest')} FROM ${d.table('call_claims')} WHERE ${d.id('org_id')} = $1`, [s.orgId]);
    rows = (r.rows as any[]).map((x) => {
      const raw = x.record_rest;
      const rest = raw === null || raw === undefined ? null : typeof raw === 'string' || Buffer.isBuffer(raw) ? JSON.parse(String(raw)) : raw;
      const o: Record<string, unknown> = Object.fromEntries(COLS.map((c) => [c, typeof x[c] === 'number' && (c === 'committed' || c === 'nudged' || c === 'not_started') ? x[c] !== 0 : x[c] ?? null]));
      return { ...o, rest };
    });
  } else {
    rows = (await (e as MongoEngine).coll('call_claims').find({ org_id: s.orgId }).toArray())
      .map((x: any) => ({ ...Object.fromEntries(COLS.map((c) => [c, x[c] ?? null])), rest: x.record_rest ?? null }));
  }
  const out: Record<string, Record<string, unknown>> = {};
  const order = (r: Record<string, unknown>) => `${r.state}|${r.holder_call_id}`;
  rows.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  for (const r of rows) {
    const base = `${r.kind} ${r.scope_kind}:${r.scope_id} ${r.tool_name}`;
    let n = 0; while (`${base} #${n}` in out) n++;
    out[`${base} #${n}`] = r;
  }
  return out;
}

/** The state of every call row of a run on the store (`tool_calls`), by tool call id. */
export async function callStatesOnStore(given: unknown, runId: string): Promise<Record<string, string>> {
  const s = await storeOf(given);
  const rows = await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never);
  return Object.fromEntries(rows.map((r) => [r.toolCallId, r.state]));
}

/**
 * The store ids (`tool_calls.call_id`) of a run's calls. A side row names its holder by this id, a hash of the run and
 * the provider's call id: it differs in every world by construction, so a test comparing worlds names it by its run.
 */
export async function callIdsOnStore(given: unknown, runId: string): Promise<string[]> {
  const s = await storeOf(given);
  return (await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never)).map((r) => r.callId);
}

/** `text` with every store call id of `runs[i]` (its `ids[i]`) replaced by `<call of label(i)>`: the same call, named by its run. */
export function nameCallIds(text: string, ids: readonly (readonly string[])[], label: (i: number) => string): string {
  return ids.reduce((s, own, i) => own.reduce((x, id) => x.split(id).join(`<call of ${label(i)}>`), s), text);
}

/**
 * A thread's row taken off the store, leaving whatever state its scope holds (side rows, semantic records): the state
 * of a thread the store no longer knows. A run with a `threadId` births the row, so this is how a test makes the case
 * retention calls orphaned thread state (no `threads` row names it).
 */
export async function dropThreadRow(given: unknown, threadId: string): Promise<void> {
  const s = await storeOf(given);
  const e = s.engine;
  if (e.family === 'sql') {
    await e.query(`DELETE FROM ${e.dialect.table('threads')} WHERE org_id = $1 AND thread_id = $2`, [s.orgId, threadId]);
    return;
  }
  await (e as MongoEngine).coll('threads').deleteOne({ org_id: s.orgId, thread_id: threadId });
}

/** Every thread row of the journal's store scope as `<owner>:<id>` (a thread no person owns has the owner ''), sorted. */
export async function threadRowsOnStore(given: unknown): Promise<string[]> {
  const s = await storeOf(given);
  return (await s.store.memory.listAllThreads({ ...s.at })).map((t) => `${t.resourceId}:${t.id}`).sort();
}

// The columns of a `call_claims` row and their reading, copied from the store's own reader (store/tool-calls/side-sql.ts
// `sideOf`, side-mongo.ts `sideOf`) so a test lists a scope's rows (the store reads one by its HMAC digest, which a test
// cannot compute) and still gets the engine's view of each: the full `SideRow`, then `markerOfRow` / `xidOfRow` / `semOfRow`.
const SIDE_PLAIN = [
  'kind', 'scope_kind', 'scope_id', 'tool_name', 'state', 'holder_call_id', 'holder_claim_epoch', 'holder_process_id', 'holder_hold_id', 'claim_ttl_ms', 'committed', 'nudged',
  'windowed_call', 'completed_by_call_id', 'completed_by_nonce', 'completed_by_channel', 'prior_holder_call_id', 'owner_kind', 'subject_id', 'thread_id', 'run_id', 'channel',
  'canonical', 'embed_model_id', 'template_version', 'rev',
];
const SIDE_TIME_COLS = ['renewed_at', 'at', 'settled_at', 'completed_by_at', 'prior_holder_at'];
const SIDE_JSONS = ['identity', 'amounts', 'discriminators', 'embedding', 'record_rest', 'completed_by_amounts'];
const parseJson = (v: unknown): unknown => (v === null || v === undefined ? undefined : typeof v === 'object' && !Buffer.isBuffer(v) ? v : JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));
const noneOf = (v: unknown): unknown => (v === null ? undefined : v);

function sideRowOfSql(d: SqlEngine['dialect'], r: any): SideRow {
  const cb = d.readText(r.completed_by_call_id);
  const ph = d.readText(r.prior_holder_call_id);
  return {
    kind: d.readText(r.kind), scopeKind: d.readText(r.scope_kind), scopeId: d.readText(r.scope_id)!, toolName: d.readText(r.tool_name)!,
    state: d.readText(r.state), holderCallId: d.readText(r.holder_call_id), holderClaimEpoch: d.readInt(r.holder_claim_epoch),
    holderProcessId: d.readText(r.holder_process_id), holderHoldId: d.readText(r.holder_hold_id), claimTtlMs: d.readInt(r.claim_ttl_ms), renewedAt: d.readTime(r.renewed_at),
    at: d.readTime(r.at)!, settledAt: d.readTime(r.settled_at), committed: d.readBool(r.committed)!, nudged: d.readBool(r.nudged)!, windowedCall: d.readBool(r.windowed_call),
    completedBy: cb === null ? null : { callId: cb, at: d.readTime(r.completed_by_at), nonce: d.readText(r.completed_by_nonce), amounts: parseJson(r.completed_by_amounts), channel: d.readText(r.completed_by_channel) },
    priorHolder: ph === null ? null : { callId: ph, at: d.readTime(r.prior_holder_at) },
    ownerKind: d.readText(r.owner_kind), subjectId: d.readText(r.subject_id), threadId: d.readText(r.thread_id), runId: d.readText(r.run_id), channel: d.readText(r.channel),
    identity: parseJson(r.identity), amounts: parseJson(r.amounts), discriminators: parseJson(r.discriminators), canonical: d.readText(r.canonical), embedding: parseJson(r.embedding),
    embedModelId: d.readText(r.embed_model_id), templateVersion: d.readText(r.template_version), rest: parseJson(r.record_rest),
    rev: d.readBigInt(r.rev)!, liveByAge: Number(r.live) === 1,
  } as unknown as SideRow;
}

function sideRowOfDoc(x: any): SideRow {
  return {
    kind: x.kind, scopeKind: x.scope_kind, scopeId: x.scope_id, toolName: x.tool_name, state: x.state, holderCallId: x.holder_call_id ?? null,
    holderClaimEpoch: readMongoWhole(x.holder_claim_epoch), holderProcessId: x.holder_process_id ?? null, holderHoldId: x.holder_hold_id ?? null,
    claimTtlMs: readMongoWhole(x.claim_ttl_ms), renewedAt: readMongoTime(x.renewed_at), at: readMongoTime(x.at)!, settledAt: readMongoTime(x.settled_at),
    committed: x.committed === true, nudged: x.nudged === true, windowedCall: x.windowed_call ?? null,
    completedBy: x.completed_by_call_id ? { callId: x.completed_by_call_id, at: readMongoTime(x.completed_by_at), nonce: x.completed_by_nonce ?? null, amounts: noneOf(x.completed_by_amounts), channel: x.completed_by_channel ?? null } : null,
    priorHolder: x.prior_holder_call_id ? { callId: x.prior_holder_call_id, at: readMongoTime(x.prior_holder_at) } : null,
    ownerKind: x.owner_kind ?? null, subjectId: x.subject_id ?? null, threadId: x.thread_id ?? null, runId: x.run_id ?? null, channel: x.channel ?? null,
    identity: noneOf(x.identity), amounts: noneOf(x.amounts), discriminators: noneOf(x.discriminators), canonical: x.canonical ?? null, embedding: noneOf(x.embedding),
    embedModelId: x.embed_model_id ?? null, templateVersion: x.template_version ?? null, rest: noneOf(x.record_rest),
    rev: readMongoBigInt(x.rev)!, liveByAge: false,
  } as unknown as SideRow;
}

/**
 * Every side row of `kind` under the scope `(scopeKind, scopeId)` for `toolName`, as the engine reads it (a `dup` row as its
 * `DupMarker`, an `xid` row as its `XidRecord`, a `sem` row as its `SemDupRecord`; a row the engine cannot read is left out):
 * what the journal's `xthr:<thread>:dup-<tool>-` / `xid:res:<person>:<tool>:` / `xthr:<thread>:sem-<tool>-` key listings held.
 * The scope of an `xid` row is `('subject', <person>)`.
 */
export async function sideRecordsOnStore(given: unknown, kind: 'dup' | 'xid' | 'sem', scopeKind: string, scopeId: string, toolName: string): Promise<any[]> {
  const s = await storeOf(given);
  const e = s.engine;
  let rows: SideRow[];
  if (e.family === 'sql') {
    const d = e.dialect;
    const live = `CASE WHEN state = 'in_flight' AND holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`;
    const cols = [...SIDE_PLAIN.map((c) => d.id(c)), ...SIDE_TIME_COLS.map((c) => `${d.exactTimeRead(d.id(c))} AS ${d.id(c)}`), ...SIDE_JSONS.map((c) => d.jsonRead(c)), live];
    const r = await e.query(
      `SELECT ${cols.join(', ')} FROM ${d.table('call_claims')} WHERE ${d.id('org_id')} = $1 AND ${d.id('kind')} = $2 AND ${d.id('scope_kind')} = $3 AND ${d.id('scope_id')} = $4 AND ${d.id('tool_name')} = $5`,
      [s.orgId, kind, scopeKind, scopeId, toolName]);
    rows = (r.rows as any[]).map((x) => sideRowOfSql(d, x));
  } else {
    rows = (await (e as MongoEngine).coll('call_claims').find({ org_id: s.orgId, kind, scope_kind: scopeKind, scope_id: scopeId, tool_name: toolName }).toArray()).map(sideRowOfDoc);
  }
  const read = kind === 'dup' ? markerOfRow : kind === 'xid' ? xidOfRow : semOfRow;
  return rows.map((r) => read(r)).filter((x) => x !== undefined);
}

/** A run's call records as the engine reads them (`call-row.ts recordOfRow` over the run's `tool_calls` rows): what `<run>:tool:*` journal keys held. */
export async function callRecordsOnStore(given: unknown, runId: string): Promise<any[]> {
  const s = await storeOf(given);
  return (await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never)).map((r) => recordOfRow(r)).filter((x) => x !== undefined);
}

/**
 * The store judges a side row's holder by its lease (`renewed_at` + `claim_ttl_ms`, 30 s, against the store's own clock): a
 * holder killed seconds ago still reads LIVE until its lease is out. This lets the store's clock pass every side row's lease
 * (the stamps move `ms` into the past, nothing else changes): what 30 s of silence from a dead or cut-off holder is in production.
 */
export async function lapseSideLeases(given: unknown, ms = 120_000): Promise<number> {
  return ageSideRows(given, { kinds: ['dup', 'xid', 'sem'] }, ms, ['renewed_at']);
}

/**
 * A call's record as the engine reads it (`recordOfRow` over its `tool_calls` row), with the row's attempt count and its
 * provider call id. A call keyed by its arguments (`idempotency: 'args'`) has ONE row for every provider id the model tried: when
 * no row carries `toolCallId`, the run's failed row still in doubt is the call.
 */
export async function callRecordOnStore(given: unknown, runId: string, toolCallId: string): Promise<{ record: any; attempts: number; toolCallId: string } | undefined> {
  const s = await storeOf(given);
  const rows = (await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never)).filter((r) => recordOfRow(r) !== undefined);
  // The call in doubt: the failed row not yet answered "did not run", the latest attempt first.
  const open = rows.filter((r) => r.state === 'failed' && !(recordOfRow(r) as { didNotRun?: boolean }).didNotRun).sort((x, y) => (y.attempt ?? 0) - (x.attempt ?? 0));
  const row = rows.find((r) => r.toolCallId === toolCallId) ?? open[0] ?? (rows.length === 1 ? rows[0] : undefined);
  const record = row ? recordOfRow(row) : undefined;
  return record ? { record, attempts: (record as { attempts?: number }).attempts ?? 1, toolCallId: row!.toolCallId } : undefined;
}

/**
 * Moves every call row's lease stamp (`tool_calls.renewed_at`, and the side rows' `call_claims.renewed_at`) `ms` into the
 * past: the passage of time on the store's clock, as the store's liveness reads a claim (`renewed_at` + `claim_ttl_ms` against
 * the store's clock). A NULL stamp stays NULL. Returns the call rows aged.
 */
export async function ageCallRows(given: unknown, ms: number): Promise<number> {
  const s = await storeOf(given);
  const e = s.engine;
  await ageSideRows(given, { kinds: ['dup', 'xid', 'sem'] }, ms, ['renewed_at']);
  if (e.family === 'sql') {
    const d = e.dialect;
    return (await e.query(`UPDATE ${d.table('tool_calls')} SET ${d.id('renewed_at')} = ${d.plusMs(d.id('renewed_at'), String(-ms))} WHERE ${d.id('org_id')} = $1`, [s.orgId])).rowCount ?? 0;
  }
  const set = { renewed_at: { $cond: [{ $eq: [{ $ifNull: ['$renewed_at', null] }, null] }, null, { $subtract: ['$renewed_at', ms] }] } };
  return (await (e as MongoEngine).coll('tool_calls').updateMany({ org_id: s.orgId }, [{ $set: set }])).modifiedCount ?? 0;
}

/** One attempt's claim on a call: its hold id and the process it names (null: no process liveness, judged by age). */
export interface SeedHold { readonly holdId: string; readonly processId?: string | null }

/**
 * A call row holding ANOTHER attempt's claim (a foreign hold), written through the store's own operation (`toolCalls.takeClaim`),
 * so every rule of the store applies and nothing is written around it: the call is `running`, its claim epoch is the foreign
 * attempt's, and its hold is `foreign.holdId`.
 *
 * With `first`, that attempt claims the call first, its claim is aged past its time limit (a holder that stopped renewing,
 * `ageMs`, default 120 s) and the foreign attempt takes the stale row over (`over`, as a resume does): the row then shows
 * attempts + 1 and `first` is the attempt that lost its hold, whose renewal the tests make. Without `first`, the foreign
 * attempt claims a fresh row. The foreign claim itself is fresh (not aged). Returns the call's id and both hold ids.
 */
export async function seedForeignHold(
  given: unknown, runId: string, epoch: number, toolCallId: string,
  opts: { foreign: SeedHold; first?: SeedHold; toolName?: string; claimTtlMs?: number; ageMs?: number; idempotencyKey?: string; sideRecords?: unknown } = { foreign: { holdId: 'h-foreign' } },
): Promise<{ callId: string; firstHold?: string; foreignHold: string }> {
  const s = await scopeOf(given, 'seedForeignHold');
  const call = { callId: `c-${runId}-${toolCallId}`, toolCallId, toolName: opts.toolName ?? 'tool', callAddress: `${runId}:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true, ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}) };
  const take = async (hold: SeedHold, over?: { state: string; claimEpoch: number }) => {
    const taken = await s.store.toolCalls.takeClaim({
      ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: opts.claimTtlMs ?? 60_000, holdId: hold.holdId, processId: hold.processId ?? null,
      sideRecords: opts.sideRecords === undefined ? null : JSON.stringify(opts.sideRecords), refusal: null, ...(over ? { over } : {}),
    } as never);
    if ((taken as { outcome: string }).outcome !== 'taken') throw new Error(`the claim of ${hold.holdId} was not taken: ${JSON.stringify(taken)}`);
  };
  if (opts.first) {
    await take(opts.first);
    await ageCallRows(given, opts.ageMs ?? 120_000);
    const seen = await s.store.toolCalls.readCall({ ...s.at, callId: call.callId } as never);
    if (!seen) throw new Error(`the call ${call.callId} is not there to take over`);
    await take(opts.foreign, { state: seen.state, claimEpoch: seen.claimEpoch });
  } else {
    await take(opts.foreign);
  }
  return { callId: call.callId, ...(opts.first ? { firstHold: opts.first.holdId } : {}), foreignHold: opts.foreign.holdId };
}

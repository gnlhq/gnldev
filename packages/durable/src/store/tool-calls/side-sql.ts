// The side and mark rows' statements on the SQL engines (side-rules.ts decides, this file binds): each runs inside the
// caller's transaction, in §4.4's lock order (`runs` → `tool_calls` → `call_claims` → `request_totals` →
// `request_slots`), so a write path of sql.ts calls them between its call-row statements and its seat and slot
// statements. A side row is read `FOR UPDATE` before its write; every write moves `rev` (§4.4 `rev`).
import { stableStringify } from '../../hash.js';
import { firstWinsInsert, lockedRead, render } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import type { KeyRing } from '../keys.js';
import type { Holder } from './types.js';
import type { HeldSide, MarkKind, MarkRow, SideKey, SideOutcome, SideRow, SuccessSide } from './side-types.js';
import {
  SIDE_INTS, SIDE_JSON, besideValue, completionValue, giveBackStep, releasedValue, revStart, rowValue, successStep, successValue, takeOffValue,
} from './side-rules.js';

/** A side row's owner columns: the writing run's (PL57j). */
export interface SideOwner { readonly ownerKind: string; readonly subjectId: string | null }

type AnyKey = Pick<SideKey, 'scopeKind' | 'scopeId' | 'toolName' | 'digest'> & { readonly kind: string };

const PLAIN = [
  'kind', 'scope_kind', 'scope_id', 'tool_name', 'state', 'holder_call_id', 'holder_claim_epoch', 'holder_process_id', 'holder_hold_id', 'claim_ttl_ms', 'committed', 'nudged',
  'windowed_call', 'completed_by_call_id', 'completed_by_nonce', 'completed_by_channel', 'prior_holder_call_id', 'owner_kind', 'subject_id', 'thread_id', 'run_id', 'channel',
  'canonical', 'embed_model_id', 'template_version', 'rev',
];
const TIMES = ['renewed_at', 'at', 'settled_at', 'completed_by_at', 'prior_holder_at'];
const JSONS = ['identity', 'amounts', 'discriminators', 'embedding', 'record_rest', 'completed_by_amounts'];

function sideCols(d: SqlDialect): string[] {
  const live = `CASE WHEN state = 'in_flight' AND holder_hold_id IS NOT NULL AND renewed_at IS NOT NULL AND ${d.plusMs('renewed_at', 'claim_ttl_ms')} > ${d.storeNow} THEN 1 ELSE 0 END AS live`;
  return [...PLAIN.map((c) => d.id(c)), ...TIMES.map((c) => `${d.exactTimeRead(d.id(c))} AS ${d.id(c)}`), ...JSONS.map((c) => d.jsonRead(c)), live];
}

const parse = (v: unknown): unknown => (v === null || v === undefined ? undefined : JSON.parse(Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));

function sideOf(d: SqlDialect, r: Row): SideRow {
  const cb = d.readText(r.completed_by_call_id);
  const ph = d.readText(r.prior_holder_call_id);
  return {
    kind: d.readText(r.kind) as SideRow['kind'], scopeKind: d.readText(r.scope_kind) as SideRow['scopeKind'], scopeId: d.readText(r.scope_id)!, toolName: d.readText(r.tool_name)!,
    state: d.readText(r.state) as SideRow['state'], holderCallId: d.readText(r.holder_call_id), holderClaimEpoch: d.readInt(r.holder_claim_epoch),
    holderProcessId: d.readText(r.holder_process_id), holderHoldId: d.readText(r.holder_hold_id), claimTtlMs: d.readInt(r.claim_ttl_ms), renewedAt: d.readTime(r.renewed_at),
    at: d.readTime(r.at)!, settledAt: d.readTime(r.settled_at), committed: d.readBool(r.committed)!, nudged: d.readBool(r.nudged)!, windowedCall: d.readBool(r.windowed_call),
    completedBy: cb === null ? null : { callId: cb, at: d.readTime(r.completed_by_at), nonce: d.readText(r.completed_by_nonce), amounts: parse(r.completed_by_amounts), channel: d.readText(r.completed_by_channel) },
    priorHolder: ph === null ? null : { callId: ph, at: d.readTime(r.prior_holder_at) },
    ownerKind: d.readText(r.owner_kind), subjectId: d.readText(r.subject_id), threadId: d.readText(r.thread_id), runId: d.readText(r.run_id), channel: d.readText(r.channel),
    identity: parse(r.identity), amounts: parse(r.amounts), discriminators: parse(r.discriminators), canonical: d.readText(r.canonical), embedding: parse(r.embedding),
    embedModelId: d.readText(r.embed_model_id), templateVersion: d.readText(r.template_version), rest: parse(r.record_rest) as SideRow['rest'],
    rev: d.readBigInt(r.rev)!, liveByAge: Number(r.live) === 1,
  };
}

/** The row's primary key, bound: `key_hash` = HMAC(claim key, d) (Z11). */
export function sideKeyOf(d: SqlDialect, keys: KeyRing, orgId: string, k: AnyKey): Record<string, unknown> {
  return { org_id: orgId, kind: k.kind, scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: d.bindBytes(keys.claimDigest(k.digest)) };
}

/** A logical value bound for the dialect (JSON as its text, whole numbers as integers; NULL for an absent value). */
function bound(d: SqlDialect, c: string, v: unknown): unknown {
  if (SIDE_JSON.has(c)) return v === null || v === undefined ? null : stableStringify(v);
  if (SIDE_INTS.has(c) && typeof v === 'number') return d.bindInt(v);
  return v === undefined ? null : v;
}

export async function sideIn(tx: SqlTx, keys: KeyRing, orgId: string, k: AnyKey, mode: 'shared' | 'exclusive'): Promise<SideRow | undefined> {
  const r = await lockedRead(tx, { table: 'call_claims', key: sideKeyOf(tx.dialect, keys, orgId, k), mode, columns: sideCols(tx.dialect) });
  return r ? sideOf(tx.dialect, r) : undefined;
}

export async function sideRead(engine: SqlEngine, keys: KeyRing, orgId: string, k: AnyKey): Promise<SideRow | undefined> {
  const d = engine.dialect;
  const key = sideKeyOf(d, keys, orgId, k);
  const params: unknown[] = Object.values(key);
  const where = Object.keys(key).map((c, n) => `${d.id(c)} = $${n + 1}`).join(' AND ');
  const r = await engine.query(`SELECT ${sideCols(d).join(', ')} FROM ${d.table('call_claims')} WHERE ${where}`, params);
  return r.rows[0] ? sideOf(d, r.rows[0]) : undefined;
}

/**
 * A thread's semantic rows of one tool (today `listKeys('xthr:<thread>:sem-<tool>-')`, the semantic scan's read): every
 * `sem` row of the scope, a plain read in key order (the primary key's prefix). `erased` rows are not read (the semantic
 * scan does not match them, §4.4 READING AN `erased` ROW).
 */
export async function semRowsRead(engine: SqlEngine, orgId: string, threadId: string, toolName: string): Promise<SideRow[]> {
  const d = engine.dialect;
  const r = await engine.query(
    `SELECT ${sideCols(d).join(', ')} FROM ${d.table('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} = 'sem' AND scope_kind = 'thread' AND scope_id = $2 AND tool_name = $3 AND ${d.id('state')} <> 'erased' ORDER BY key_hash`,
    [orgId, threadId, toolName],
  );
  return r.rows.map((x) => sideOf(d, x));
}

/** The insert of a side or mark row, first wins, every NOT NULL column named; the kept set from the writing run. */
export async function insertSideIn(tx: SqlTx, keys: KeyRing, orgId: string, k: AnyKey, cols: Record<string, unknown>, owner: SideOwner, threadId: string | null): Promise<'inserted' | 'existed'> {
  const d = tx.dialect;
  const values: Record<string, unknown> = {};
  for (const [c, v] of Object.entries(cols)) values[c] = bound(d, c, v);
  return firstWinsInsert(tx, { table: 'call_claims', key: sideKeyOf(d, keys, orgId, k), values: {
    ...values, digest_alg: 'hmac-sha256', owner_kind: owner.ownerKind, subject_id: owner.subjectId, thread_id: threadId, rev: d.bindInt(revStart()),
  } });
}

/** A conditioned write of a side row; `rev + 1`; its matched row count. */
export async function updateSideIn(tx: SqlTx, keys: KeyRing, orgId: string, k: AnyKey, cols: Record<string, unknown>, cond: Record<string, unknown> = {}, extra = ''): Promise<number> {
  const d = tx.dialect;
  const params: unknown[] = [];
  const sets = Object.entries(cols).map(([c, v]) => `${d.id(c)} = ${render(tx, bound(d, c, v), params)}`);
  const where = Object.entries({ ...sideKeyOf(d, keys, orgId, k), ...cond }).map(([c, v]) => (v === null ? `${d.id(c)} IS NULL` : `${d.id(c)} = ${render(tx, v, params)}`)).join(' AND ');
  tx.locks.note('call_claims', [orgId, k.kind, k.scopeKind, k.scopeId, k.toolName, k.digest], 'exclusive');
  return (await tx.query(`UPDATE ${d.table('call_claims')} SET ${sets.join(', ')}, rev = rev + 1 WHERE ${where}${extra}`, params)).rowCount;
}

export async function deleteSideIn(tx: SqlTx, keys: KeyRing, orgId: string, k: AnyKey, cond: Record<string, unknown>): Promise<number> {
  const d = tx.dialect;
  const params: unknown[] = [];
  const where = Object.entries({ ...sideKeyOf(d, keys, orgId, k), ...cond }).map(([c, v]) => `${d.id(c)} = ${render(tx, v, params)}`).join(' AND ');
  tx.locks.note('call_claims', [orgId, k.kind, k.scopeKind, k.scopeId, k.toolName, k.digest], 'exclusive');
  return (await tx.query(`DELETE FROM ${d.table('call_claims')} WHERE ${where}`, params)).rowCount;
}

/** The holder's own fence on a side row (§4.4 `holder_claim_epoch`: `WHERE holder_call_id = :mine AND holder_claim_epoch = :mine`). */
const fenceOf = (d: SqlDialect, h: Holder) => ({ holder_call_id: h.callId, holder_claim_epoch: d.bindInt(h.claimEpoch), state: 'in_flight' });

/**
 * THE HOLDER'S GIVE-BACK of its side rows (today `releaseHeldDup`, `releaseXid`; PL128a): the completion beside the row
 * (without the holder), else the prior row it took over (K12-39) verbatim, else THE RELEASED FORM; a `sem` row the call
 * holds is removed. A row that is no longer the holder's is left.
 */
export async function giveBackSidesIn(tx: SqlTx, keys: KeyRing, orgId: string, h: Holder, runId: string, sides: readonly HeldSide[]): Promise<SideOutcome[]> {
  const out: SideOutcome[] = [];
  for (const s of sides) {
    const row = await sideIn(tx, keys, orgId, s, 'exclusive');
    if (row?.kind === 'sem') {
      out.push(row.state === 'provisional' && row.holderCallId === h.callId && (await deleteSideIn(tx, keys, orgId, s, { state: 'provisional', holder_call_id: h.callId, run_id: runId })) === 1 ? 'given-back' : 'not-held');
      continue;
    }
    if (!row || row.state !== 'in_flight' || row.holderCallId !== h.callId || row.holderClaimEpoch !== h.claimEpoch) { out.push('not-held'); continue; }
    const step = giveBackStep(row, s.prior);
    const cols = step.do === 'completion' ? completionValue(row, false) : step.do === 'prior' ? rowValue(step.prior) : releasedValue(row, h.callId);
    const n = await updateSideIn(tx, keys, orgId, s, cols, fenceOf(tx.dialect, h));
    out.push(n !== 1 ? 'not-held' : step.do === 'completion' ? 'completion' : step.do === 'prior' ? 'prior' : 'given-back');
  }
  return out;
}

/**
 * THE ONE RULE's side rows ((3) of "a success lands on a side record"): each read `FOR UPDATE`, one statement each, in
 * the code's order, before the call's `succeeded` write. `isLive` judges another call's holder (THE HOLDER IS ALIVE).
 */
export async function successSidesIn(
  tx: SqlTx, keys: KeyRing, orgId: string, callId: string, sides: readonly SuccessSide[], owner: SideOwner, isLive: (row: SideRow) => boolean | Promise<boolean>,
): Promise<SideOutcome[]> {
  const out: SideOutcome[] = [];
  for (const s of sides) {
    const cur = await sideIn(tx, keys, orgId, s, 'exclusive');
    const alive = cur !== undefined && cur.state === 'in_flight' && cur.holderCallId !== null && cur.holderCallId !== callId ? await isLive(cur) : false;
    const step = successStep(cur, s, callId, alive);
    const asRead = cur ? { rev: cur.rev } : {};
    switch (step.do) {
      case 'insert':
        await insertSideIn(tx, keys, orgId, s, { ...successValue(s, callId) }, owner, s.sem?.threadId ?? null);
        out.push('succeeded'); break;
      case 'success': await updateSideIn(tx, keys, orgId, s, successValue(s, callId), asRead); out.push('succeeded'); break;
      case 'success-over': await updateSideIn(tx, keys, orgId, s, successValue(s, callId, cur), asRead); out.push('succeeded'); break;
      case 'completion': await updateSideIn(tx, keys, orgId, s, completionValue(cur!, false), asRead); out.push('completion'); break;
      case 'completion-over': await updateSideIn(tx, keys, orgId, s, completionValue(cur!, true), asRead); out.push('completion'); break;
      case 'beside': await updateSideIn(tx, keys, orgId, s, besideValue(cur!, s, callId), asRead); out.push('beside'); break;
      case 'sem-update': await updateSideIn(tx, keys, orgId, s, step.set, asRead); out.push('kept'); break;
      default: out.push('kept');
    }
  }
  return out;
}

/**
 * AFTER "DID NOT RUN", THE SIDE ROWS (PL61f; today `sideRecordsOfACallThatDidNotRun`): (i) the take-offs that name the
 * call (that row is then left); (ii) when the call will not run again, a `dup` / `xid` row naming it as THE RELEASED FORM
 * (today `releaseSideRecord`: the take-off first, then the released form, a completion beside it dropped, §11 item 3), a
 * `sem` row naming it deleted; (iii) when it will run again, the rows stay as its dead attempt left them.
 */
export async function notRunSidesIn(tx: SqlTx, keys: KeyRing, orgId: string, callId: string, sides: readonly SideKey[], notAgain: boolean): Promise<void> {
  for (const s of sides) {
    const row = await sideIn(tx, keys, orgId, s, 'exclusive');
    if (!row) continue;
    const off = takeOffValue(row, callId);
    if (off) { await updateSideIn(tx, keys, orgId, s, off, { rev: row.rev }); continue; }
    if (!notAgain || row.holderCallId !== callId || row.state === 'released' || row.state === 'erased') continue;
    if (row.kind === 'sem') await deleteSideIn(tx, keys, orgId, s, { rev: row.rev });
    else await updateSideIn(tx, keys, orgId, s, releasedValue(row, callId), { rev: row.rev });
  }
}

/** The holder's renewal of its in-flight side rows: a MERGE that moves only `at` (and the lease's `renewed_at`), fenced by the holder. */
export async function renewSidesIn(tx: SqlTx, keys: KeyRing, orgId: string, h: Holder, sides: readonly SideKey[]): Promise<void> {
  for (const s of sides) {
    if (s.kind === 'sem') continue;
    await updateSideIn(tx, keys, orgId, s, { at: STORE_NOW, renewed_at: STORE_NOW }, fenceOf(tx.dialect, h));
  }
}

/** A RENEWAL THAT OUTLIVED ITS RUN (PG2): the kept claim alone, `WHERE holder_hold_id = :mine AND state = 'erased'`. */
export async function renewOutlivedIn(tx: SqlTx, keys: KeyRing, orgId: string, holdId: string, sides: readonly SideKey[]): Promise<number> {
  let n = 0;
  for (const s of sides) n += await updateSideIn(tx, keys, orgId, s, { renewed_at: STORE_NOW }, { holder_hold_id: holdId, state: 'erased', windowed_call: false });
  return n;
}

/**
 * THE SETTLE OF A CLAIM THAT OUTLIVED ITS RUN (PG3): on its kept claim `WHERE holder_hold_id = :mine AND state = 'erased'`,
 * a success sets `settled_at`; every ending clears the holder columns. A miss writes nothing.
 */
export async function settleOutlivedIn(tx: SqlTx, keys: KeyRing, orgId: string, holdId: string, sides: readonly SideKey[], succeeded: boolean): Promise<number> {
  let n = 0;
  const clear = { holder_process_id: null, holder_hold_id: null, claim_ttl_ms: null, renewed_at: null, ...(succeeded ? { settled_at: STORE_NOW } : {}) };
  for (const s of sides) n += await updateSideIn(tx, keys, orgId, s, clear, { holder_hold_id: holdId, state: 'erased', windowed_call: false });
  return n;
}

/** A mark's key (`kind = state`, the mark's own scope). */
export const markKey = (kind: MarkKind, scopeKind: SideKey['scopeKind'], scopeId: string, toolName: string, digest: string): AnyKey => ({ kind, scopeKind, scopeId, toolName, digest });

/** The insert of a mark row (`declined`, `dup_nudge`, `taint_nudge`), first wins, every NOT NULL column named (PL57j). */
export function insertMarkIn(tx: SqlTx, keys: KeyRing, orgId: string, k: AnyKey, callId: string, toolCallId: string, owner: SideOwner): Promise<'inserted' | 'existed'> {
  return insertSideIn(tx, keys, orgId, k, {
    state: k.kind, holder_call_id: callId, at: STORE_NOW, committed: false, nudged: false, not_started: false, record_rest: { toolCallId },
  }, owner, null);
}

export async function markIn(q: Pick<SqlTx, 'dialect' | 'query'>, keys: KeyRing, orgId: string, k: AnyKey, lock: string): Promise<MarkRow | undefined> {
  const d = q.dialect;
  const key = sideKeyOf(d, keys, orgId, k);
  const where = Object.keys(key).map((c, n) => `${d.id(c)} = $${n + 1}`).join(' AND ');
  const r = await q.query(`SELECT holder_call_id, ${d.exactTimeRead(d.id('at'))} AS ${d.id('at')}, ${d.jsonRead('record_rest')} FROM ${d.table('call_claims')} WHERE ${where}${lock}`, Object.values(key));
  const x = r.rows[0];
  if (!x) return undefined;
  const rest = parse(x.record_rest) as { toolCallId?: string } | undefined;
  return { holderCallId: d.readText(x.holder_call_id), at: d.readTime(x.at)!, toolCallId: rest?.toolCallId ?? null };
}

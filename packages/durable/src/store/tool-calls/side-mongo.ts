// The side and mark rows' statements on MongoDB, the forms of side-sql.ts (side-rules.ts decides): each runs inside the
// caller's multi-document transaction; a read SQL takes `FOR UPDATE` writes the document's `fence` (MONGODB'S FOR
// UPDATE), a shared read writes nothing; every write moves `rev`.
import { isExactTime, STORE_NOW, type ExactTime } from '../time.js';
import { literal, mongoBytes, mongoLong, mongoTime, readMongoBigInt, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFirstWins, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import type { KeyRing } from '../keys.js';
import type { Holder } from './types.js';
import type { HeldSide, MarkKind, MarkRow, SideKey, SideOutcome, SideRow, SuccessSide } from './side-types.js';
import type { SideOwner } from './side-sql.js';
import {
  SIDE_INTS, besideValue, completionValue, giveBackStep, releasedValue, revStart, rowValue, successStep, successValue, takeOffValue,
} from './side-rules.js';

type Doc = Record<string, any>;
type AnyKey = Pick<SideKey, 'scopeKind' | 'scopeId' | 'toolName' | 'digest'> & { readonly kind: string };
const ses = (tx: MongoTx) => ({ session: tx.session });
const none = (v: unknown): unknown => (v === null ? undefined : v);

const sideLive = {
  $and: [{ $eq: ['$state', 'in_flight'] }, { $ne: [{ $ifNull: ['$holder_hold_id', null] }, null] }, { $ne: [{ $ifNull: ['$renewed_at', null] }, null] },
    { $gt: [{ $add: ['$renewed_at', { $ifNull: ['$claim_ttl_ms', 0] }] }, '$$NOW'] }],
};

function sideOf(x: Doc): SideRow {
  return {
    kind: x.kind, scopeKind: x.scope_kind, scopeId: x.scope_id, toolName: x.tool_name, state: x.state, holderCallId: x.holder_call_id ?? null,
    holderClaimEpoch: readMongoWhole(x.holder_claim_epoch), holderProcessId: x.holder_process_id ?? null, holderHoldId: x.holder_hold_id ?? null,
    claimTtlMs: readMongoWhole(x.claim_ttl_ms), renewedAt: readMongoTime(x.renewed_at), at: readMongoTime(x.at)!, settledAt: readMongoTime(x.settled_at),
    committed: x.committed === true, nudged: x.nudged === true, windowedCall: x.windowed_call ?? null,
    completedBy: x.completed_by_call_id ? { callId: x.completed_by_call_id, at: readMongoTime(x.completed_by_at), nonce: x.completed_by_nonce ?? null, amounts: none(x.completed_by_amounts), channel: x.completed_by_channel ?? null } : null,
    priorHolder: x.prior_holder_call_id ? { callId: x.prior_holder_call_id, at: readMongoTime(x.prior_holder_at) } : null,
    ownerKind: x.owner_kind ?? null, subjectId: x.subject_id ?? null, threadId: x.thread_id ?? null, runId: x.run_id ?? null, channel: x.channel ?? null,
    identity: none(x.identity), amounts: none(x.amounts), discriminators: none(x.discriminators), canonical: x.canonical ?? null, embedding: none(x.embedding),
    embedModelId: x.embed_model_id ?? null, templateVersion: x.template_version ?? null, rest: none(x.record_rest) as SideRow['rest'],
    rev: readMongoBigInt(x.rev)!, liveByAge: x.live === true,
  };
}

export const sideKeyOfMongo = (keys: KeyRing, orgId: string, k: AnyKey): Doc =>
  ({ org_id: orgId, kind: k.kind, scope_kind: k.scopeKind, scope_id: k.scopeId, tool_name: k.toolName, key_hash: mongoBytes(keys.claimDigest(k.digest)) });

/** A logical value for an update pipeline's `$set`. */
function setValue(c: string, v: unknown): unknown {
  if (SIDE_INTS.has(c) && typeof v === 'number') return literal(mongoLong(c, v));
  return mongoValue(v === undefined ? null : v);
}
/** A logical value in a filter (an exact time as its Date, a whole number or version as a long). */
function filterValue(c: string, v: unknown): unknown {
  if (isExactTime(v)) return mongoTime(v as ExactTime);
  if (typeof v === 'bigint' || (SIDE_INTS.has(c) && typeof v === 'number')) return mongoLong(c, v as number | bigint);
  return v;
}

export async function sideInMongo(tx: MongoTx, keys: KeyRing, orgId: string, k: AnyKey, mode: 'shared' | 'exclusive'): Promise<SideRow | undefined> {
  const key = sideKeyOfMongo(keys, orgId, k);
  if (mode === 'exclusive') { if (!(await mongoLockedRead(tx, { table: 'call_claims', key, mode }))) return undefined; }
  else tx.locks.note('call_claims', Object.values(key), 'shared');
  const [x] = await tx.coll('call_claims').aggregate([{ $match: key }, { $limit: 1 }, { $addFields: { live: sideLive } }], ses(tx)).toArray();
  return x ? sideOf(x) : undefined;
}

export async function sideReadMongo(engine: MongoEngine, keys: KeyRing, orgId: string, k: AnyKey): Promise<SideRow | undefined> {
  const [x] = await engine.coll('call_claims').aggregate([{ $match: sideKeyOfMongo(keys, orgId, k) }, { $limit: 1 }, { $addFields: { live: sideLive } }]).toArray();
  return x ? sideOf(x as Doc) : undefined;
}

/** A thread's semantic rows of one tool (side-sql.ts `semRowsRead`): every `sem` row of the scope but `erased`, in key order. */
export async function semRowsReadMongo(engine: MongoEngine, orgId: string, threadId: string, toolName: string): Promise<SideRow[]> {
  const xs = await engine.coll('call_claims').aggregate([
    { $match: { org_id: orgId, kind: 'sem', scope_kind: 'thread', scope_id: threadId, tool_name: toolName, state: { $ne: 'erased' } } },
    { $sort: { key_hash: 1 } }, { $addFields: { live: sideLive } },
  ]).toArray();
  return xs.map((x: Doc) => sideOf(x));
}

export async function insertSideInMongo(tx: MongoTx, keys: KeyRing, orgId: string, k: AnyKey, cols: Record<string, unknown>, owner: SideOwner, threadId: string | null): Promise<'inserted' | 'existed'> {
  const values: Record<string, unknown> = {};
  for (const [c, v] of Object.entries(cols)) values[c] = SIDE_INTS.has(c) && typeof v === 'number' ? mongoLong(c, v) : v === undefined ? null : v;
  return mongoFirstWins(tx, { table: 'call_claims', key: sideKeyOfMongo(keys, orgId, k), values: {
    ...values, digest_alg: 'hmac-sha256', owner_kind: owner.ownerKind, subject_id: owner.subjectId, thread_id: threadId, rev: mongoLong('rev', revStart()),
  } });
}

export async function updateSideInMongo(tx: MongoTx, keys: KeyRing, orgId: string, k: AnyKey, cols: Record<string, unknown>, cond: Record<string, unknown> = {}): Promise<number> {
  const set: Record<string, unknown> = {};
  for (const [c, v] of Object.entries(cols)) set[c] = setValue(c, v);
  set.rev = { $add: ['$rev', mongoLong('rev', 1)] };
  const filter: Doc = { ...sideKeyOfMongo(keys, orgId, k) };
  for (const [c, v] of Object.entries(cond)) filter[c] = filterValue(c, v);
  tx.locks.note('call_claims', [orgId, k.kind, k.scopeKind, k.scopeId, k.toolName, k.digest], 'exclusive');
  return (await tx.coll('call_claims').updateOne(filter, [{ $set: set }], ses(tx))).matchedCount;
}

export async function deleteSideInMongo(tx: MongoTx, keys: KeyRing, orgId: string, k: AnyKey, cond: Record<string, unknown>): Promise<number> {
  const filter: Doc = { ...sideKeyOfMongo(keys, orgId, k) };
  for (const [c, v] of Object.entries(cond)) filter[c] = filterValue(c, v);
  tx.locks.note('call_claims', [orgId, k.kind, k.scopeKind, k.scopeId, k.toolName, k.digest], 'exclusive');
  return (await tx.coll('call_claims').deleteOne(filter, ses(tx))).deletedCount;
}

const fenceOf = (h: Holder) => ({ holder_call_id: h.callId, holder_claim_epoch: BigInt(h.claimEpoch), state: 'in_flight' });

export async function giveBackSidesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, h: Holder, runId: string, sides: readonly HeldSide[]): Promise<SideOutcome[]> {
  const out: SideOutcome[] = [];
  for (const s of sides) {
    const row = await sideInMongo(tx, keys, orgId, s, 'exclusive');
    if (row?.kind === 'sem') {
      out.push(row.state === 'provisional' && row.holderCallId === h.callId && (await deleteSideInMongo(tx, keys, orgId, s, { state: 'provisional', holder_call_id: h.callId, run_id: runId })) === 1 ? 'given-back' : 'not-held');
      continue;
    }
    if (!row || row.state !== 'in_flight' || row.holderCallId !== h.callId || row.holderClaimEpoch !== h.claimEpoch) { out.push('not-held'); continue; }
    const step = giveBackStep(row, s.prior);
    const cols = step.do === 'completion' ? completionValue(row, false) : step.do === 'prior' ? rowValue(step.prior) : releasedValue(row, h.callId);
    const n = await updateSideInMongo(tx, keys, orgId, s, cols, fenceOf(h));
    out.push(n !== 1 ? 'not-held' : step.do === 'completion' ? 'completion' : step.do === 'prior' ? 'prior' : 'given-back');
  }
  return out;
}

export async function successSidesInMongo(
  tx: MongoTx, keys: KeyRing, orgId: string, callId: string, sides: readonly SuccessSide[], owner: SideOwner, isLive: (row: SideRow) => boolean | Promise<boolean>,
): Promise<SideOutcome[]> {
  const out: SideOutcome[] = [];
  for (const s of sides) {
    const cur = await sideInMongo(tx, keys, orgId, s, 'exclusive');
    const alive = cur !== undefined && cur.state === 'in_flight' && cur.holderCallId !== null && cur.holderCallId !== callId ? await isLive(cur) : false;
    const step = successStep(cur, s, callId, alive);
    const asRead = cur ? { rev: cur.rev } : {};
    switch (step.do) {
      case 'insert': await insertSideInMongo(tx, keys, orgId, s, successValue(s, callId), owner, s.sem?.threadId ?? null); out.push('succeeded'); break;
      case 'success': await updateSideInMongo(tx, keys, orgId, s, successValue(s, callId), asRead); out.push('succeeded'); break;
      case 'success-over': await updateSideInMongo(tx, keys, orgId, s, successValue(s, callId, cur), asRead); out.push('succeeded'); break;
      case 'completion': await updateSideInMongo(tx, keys, orgId, s, completionValue(cur!, false), asRead); out.push('completion'); break;
      case 'completion-over': await updateSideInMongo(tx, keys, orgId, s, completionValue(cur!, true), asRead); out.push('completion'); break;
      case 'beside': await updateSideInMongo(tx, keys, orgId, s, besideValue(cur!, s, callId), asRead); out.push('beside'); break;
      case 'sem-update': await updateSideInMongo(tx, keys, orgId, s, step.set, asRead); out.push('kept'); break;
      default: out.push('kept');
    }
  }
  return out;
}

export async function notRunSidesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, callId: string, sides: readonly SideKey[], notAgain: boolean): Promise<void> {
  for (const s of sides) {
    const row = await sideInMongo(tx, keys, orgId, s, 'exclusive');
    if (!row) continue;
    const off = takeOffValue(row, callId);
    if (off) { await updateSideInMongo(tx, keys, orgId, s, off, { rev: row.rev }); continue; }
    if (!notAgain || row.holderCallId !== callId || row.state === 'released' || row.state === 'erased') continue;
    if (row.kind === 'sem') await deleteSideInMongo(tx, keys, orgId, s, { rev: row.rev });
    else await updateSideInMongo(tx, keys, orgId, s, releasedValue(row, callId), { rev: row.rev });
  }
}

export async function renewSidesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, h: Holder, sides: readonly SideKey[]): Promise<void> {
  for (const s of sides) if (s.kind !== 'sem') await updateSideInMongo(tx, keys, orgId, s, { at: STORE_NOW, renewed_at: STORE_NOW }, fenceOf(h));
}

export async function renewOutlivedInMongo(tx: MongoTx, keys: KeyRing, orgId: string, holdId: string, sides: readonly SideKey[]): Promise<number> {
  let n = 0;
  for (const s of sides) n += await updateSideInMongo(tx, keys, orgId, s, { renewed_at: STORE_NOW }, { holder_hold_id: holdId, state: 'erased', windowed_call: false });
  return n;
}

export async function settleOutlivedInMongo(tx: MongoTx, keys: KeyRing, orgId: string, holdId: string, sides: readonly SideKey[], succeeded: boolean): Promise<number> {
  let n = 0;
  const clear = { holder_process_id: null, holder_hold_id: null, claim_ttl_ms: null, renewed_at: null, ...(succeeded ? { settled_at: STORE_NOW } : {}) };
  for (const s of sides) n += await updateSideInMongo(tx, keys, orgId, s, clear, { holder_hold_id: holdId, state: 'erased', windowed_call: false });
  return n;
}

export function insertMarkInMongo(tx: MongoTx, keys: KeyRing, orgId: string, k: AnyKey, callId: string, toolCallId: string, owner: SideOwner): Promise<'inserted' | 'existed'> {
  return insertSideInMongo(tx, keys, orgId, k, { state: k.kind, holder_call_id: callId, at: STORE_NOW, committed: false, nudged: false, not_started: false, record_rest: { toolCallId } }, owner, null);
}

export async function markInMongo(engine: Pick<MongoEngine, 'coll'>, tx: MongoTx | undefined, keys: KeyRing, orgId: string, k: { kind: MarkKind } & AnyKey): Promise<MarkRow | undefined> {
  const key = sideKeyOfMongo(keys, orgId, k);
  if (tx) tx.locks.note('call_claims', Object.values(key), 'shared');
  const x = (await (tx ? tx.coll('call_claims') : engine.coll('call_claims')).findOne(key, tx ? ses(tx) : {})) as Doc | null;
  return x ? { holderCallId: x.holder_call_id ?? null, at: readMongoTime(x.at)!, toolCallId: x.record_rest?.toolCallId ?? null } : undefined;
}

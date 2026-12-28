// The owners domain's MongoDB implementation (the full command set, §9e). Every write of more than one document is
// one multi-document transaction; a read takes no lock, so what fences a document against a concurrent writer is
// the transaction's write conflict (a mark upsert, a registration and a tombstone write each WRITE the document they
// decide on). Times are the server's clock, `$$NOW`, in update pipelines.
import { OrganizationNotFoundError, OwnerMarkPendingError } from '../errors.js';
import type { KeyRing } from '../keys.js';
import {
  literal, mongoBytes, mongoLong, mongoMoney, readMongoBytes, readMongoMoney, readMongoBigInt, readMongoTime, readMongoWhole,
  type MongoEngine, type MongoTx,
} from '../mongo-engine.js';
import { mongoFenceMany, mongoFirstUseInsert, mongoFirstWins, mongoLockedRead, mongoValue } from '../sql-helpers.js';
import { STORE_NOW, displayMillis, type ExactTime } from '../time.js';
import { digestBytes, nanoToMoney } from '../values.js';
import { prefixEnd } from '../schema/types.js';
import { DEFAULT_BUDGET_FACT, budgetOf, recordOf, rootRunDigestsOf, runDigestsOf } from './rules.js';
import {
  MARK_INTENT_LIFE_MS, MISSING_ROW_TRIES, RUN_DIGEST_TAG,
  type BudgetLimit, type ErasureStarted, type MarkIntentKind, type OrganizationRecord, type OrganizationStatus, type OwnerMarks,
  type PurgeStarted, type RecordLabels, type RegisterResult, type StoredRecord, type TombstoneCheck, type TombstoneHit,
  type TombstoneWrite, type TombstoneWritten,
} from './types.js';
import type { OwnersImpl, RecordRow } from './ops.js';

type Doc = Record<string, any>;
type Reader = { coll(short: string): any; session?: any };
const opts = (r: Reader) => (r.session ? { session: r.session } : {});

const set = (values: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) out[k] = mongoValue(v);
  return [{ $set: out }];
};

function orgOf(d: Doc): OrganizationRecord {
  return {
    orgId: d.org_id, status: d.status, createdAt: readMongoTime(d.created_at)!,
    ...(d.label != null ? { label: d.label } : {}),
    ...(d.registered_at != null ? { registeredAt: readMongoTime(d.registered_at)! } : {}),
    ...(d.purged_at != null ? { purgedAt: readMongoTime(d.purged_at)! } : {}),
    adoptedRoot: d.adopted_root === true,
  };
}
const newOrgValues = (extra: Record<string, unknown> = {}) => ({ status: 'active', created_at: STORE_NOW, purged_at: null, label: null, registered_at: null, adopted_root: false, ...extra });

/** The SQL store's `knowOrganizationIn` (owners/sql.ts): an organization's row on first use, in the caller's transaction. */
export async function mongoKnowOrganizationIn(tx: MongoTx, orgId: string): Promise<void> {
  if (orgId !== '') await mongoFirstUseInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues() });
}

// ── THE MARK INTENT and the mark readers ───────────────────────────────────────────────────────────

/** THE MARK INTENT's read: the intent rows younger than THE INTENT'S LIFE, by the server's clock; a live one refuses. */
export async function refuseLiveIntentInMongo(tx: MongoTx, orgId: string, subjects: readonly string[]): Promise<void> {
  if (!subjects.length) return;
  const hit: Doc | null = await tx.coll('mark_intents').findOne(
    { org_id: orgId, subject_id: { $in: [...subjects] }, $expr: { $gt: ['$set_at', { $subtract: ['$$NOW', MARK_INTENT_LIFE_MS] }] } },
    { session: tx.session },
  );
  if (hit) throw new OwnerMarkPendingError(orgId, hit.subject_id, 'intent');
}

/**
 * THE MARK READERS' QUERY on MongoDB: the intent read, the first-use inserts, the reads (a read takes no lock here).
 * A FINISHED purge (`purged`) met by a writer is a NEW TENANCY (0.18's rule: a run started after a purge runs): the row is
 * made `active` again, empty, its purge mark `purged_at` kept so a worker from before the purge still stops on it
 * (erasure-fence.ts). Read without a lock first, so a writer of a live organization takes no exclusive lock; `purging`
 * is never revived (the purge's fence). `newTenancy: false` for a plain read of the marks.
 */
export async function readOwnerMarksInMongo(tx: MongoTx, orgId: string, subjectId: string | undefined, newTenancy = true): Promise<OwnerMarks> {
  await refuseLiveIntentInMongo(tx, orgId, [...(orgId !== '' ? [''] : []), ...(subjectId !== undefined ? [subjectId] : [])]);
  let person: OwnerMarks['person'];
  if (subjectId !== undefined) {
    for (let i = 0; ; i++) {
      const row = await mongoFirstUseInsert(tx, { table: 'subjects', key: { org_id: orgId, subject_id: subjectId }, values: { state: 'active', created_at: STORE_NOW } })
        ?? await mongoLockedRead(tx, { table: 'subjects', key: { org_id: orgId, subject_id: subjectId }, mode: 'shared' });
      if (row) { person = { state: row.state as 'active' | 'erasing', ...(row.erasure_id != null ? { erasureId: String(row.erasure_id) } : {}) }; break; }
      if (i + 1 >= MISSING_ROW_TRIES) throw new OwnerMarkPendingError(orgId, subjectId, 'missing');
    }
  }
  let organization: OwnerMarks['organization'];
  if (orgId !== '') {
    for (let i = 0; ; i++) {
      const found = await mongoFirstUseInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues() });
      const revived = newTenancy && found?.status === 'purged'; // one made here is `active`
      if (revived) {
        tx.locks.note('organizations', [orgId], 'exclusive');
        await tx.coll('organizations').updateOne({ org_id: orgId, status: 'purged' }, set({ status: 'active', adopted_root: false }), { session: tx.session });
      }
      const row = (!revived && found) || await mongoLockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'shared' });
      if (row) { organization = { status: row.status as OrganizationStatus, adoptedRoot: row.adopted_root === true }; break; }
      if (i + 1 >= MISSING_ROW_TRIES) throw new OwnerMarkPendingError(orgId, '', 'missing');
    }
  }
  return { ...(person ? { person } : {}), ...(organization ? { organization } : {}) };
}

async function upsertIntentInMongo(tx: MongoTx, orgId: string, subjectId: string, kind: MarkIntentKind): Promise<void> {
  const won = await mongoFirstWins(tx, { table: 'mark_intents', key: { org_id: orgId, subject_id: subjectId }, values: { kind, set_at: STORE_NOW } });
  if (won === 'existed') await tx.coll('mark_intents').updateOne({ org_id: orgId, subject_id: subjectId }, set({ kind, set_at: STORE_NOW }), { session: tx.session });
}
function deleteIntentInMongo(tx: MongoTx, orgId: string, subjectId: string) {
  tx.locks.note('mark_intents', [orgId, subjectId], 'exclusive');
  return tx.coll('mark_intents').deleteOne({ org_id: orgId, subject_id: subjectId }, { session: tx.session });
}

// ── tombstones ───────────────────────────────────────────────────────────────────────────────────

function hitOf(d: Doc): TombstoneHit & { digest: Buffer } {
  return {
    orgId: d.org_id, digest: readMongoBytes(d.run_digest)!, kind: d.kind, digestAlg: d.digest_alg, keyId: d.key_id ?? null,
    at: readMongoTime(d.at)!, expiresAt: readMongoTime(d.expires_at), workScope: d.work_scope ?? null, workKeyHash: readMongoBytes(d.work_key_hash),
  };
}
const strongest = <T extends { kind: string }>(rows: readonly T[]): T | undefined => rows.find((r) => r.kind === 'erased') ?? rows[0];

/** THE TOMBSTONE CHECK on MongoDB: one `find` with one `$in` per scope (the root's only when `adoptedRoot`). */
export async function tombstoneCheckInMongo(r: Reader, keys: KeyRing, orgId: string, id: string, adoptedRoot: boolean): Promise<TombstoneCheck> {
  const root = adoptedRoot && orgId !== '';
  const own = { org_id: orgId, run_digest: { $in: runDigestsOf(keys, orgId, id).map(mongoBytes) } };
  const filter = root ? { $or: [own, { org_id: '', run_digest: { $in: rootRunDigestsOf(keys, id).map(mongoBytes) } }] } : own;
  const rows = ((await r.coll('run_tombstones').find(filter, opts(r)).toArray()) as Doc[]).map(hitOf);
  const pick = (o: string) => { const h = strongest(rows.filter((x) => x.orgId === o)); if (!h) return undefined; const { digest: _, ...hit } = h; return hit; };
  const ownHit = pick(orgId);
  const rootHit = root ? pick('') : undefined;
  return { ...(ownHit ? { own: ownHit } : {}), ...(rootHit ? { root: rootHit } : {}) };
}

/** "tombstone" on MongoDB, in the caller's transaction: the same rule as sql.ts `writeTombstoneIn`. */
export async function writeTombstoneInMongo(tx: MongoTx, keys: KeyRing, orgId: string, w: TombstoneWrite): Promise<TombstoneWritten> {
  const c = tx.coll('run_tombstones');
  const workHash = w.kind === 'swept' && w.workKeyHash !== undefined ? mongoBytes(digestBytes('workKeyHash', w.workKeyHash)) : null;
  const workScope = w.kind === 'swept' ? w.workScope ?? null : null;
  const at = w.atMs === undefined ? '$$NOW' : literal(new Date(Math.trunc(w.atMs)));
  const expires = w.ttlMs === undefined ? null : { $add: [at, w.ttlMs] };
  // The rows of the id under any of its digests, `FOR UPDATE` as on SQL: on MongoDB the rows found are WRITTEN
  // (their `fence`, MONGODB'S FOR UPDATE in sql-helpers.ts), so a `swept` write that keeps an `erased` row still
  // conflicts with a concurrent writer of that row.
  const findRows = async () => {
    const digests = runDigestsOf(keys, orgId, w.runId);
    for (const g of digests) tx.locks.note('run_tombstones', [orgId, g.toString('hex')], 'exclusive');
    const found = (await c.find({ org_id: orgId, run_digest: { $in: digests.map(mongoBytes) } }, { session: tx.session }).toArray()) as Doc[];
    if (found.length) await mongoFenceMany(tx, 'run_tombstones', { org_id: orgId, run_digest: { $in: found.map((r) => r.run_digest) } });
    return found;
  };
  let rows = await findRows();
  if (!rows.length) {
    const k = keys.digest(RUN_DIGEST_TAG, orgId, w.runId);
    const key = { org_id: orgId, run_digest: mongoBytes(k.digest) };
    // THE FIRST-WINS INSERT's read (lock-first on MySQL): fenced when found.
    const found = await mongoLockedRead(tx, { table: 'run_tombstones', key, mode: 'exclusive' });
    if (!found) {
      const r = await c.updateOne(key, [{ $set: {
        org_id: literal(orgId), run_digest: literal(key.run_digest), kind: literal(w.kind), digest_alg: literal('hmac-sha256'), key_id: literal(k.keyId),
        at, expires_at: expires ?? literal(null), work_scope: literal(workScope), work_key_hash: literal(workHash),
      } }], { upsert: true, session: tx.session });
      if (r.upsertedCount === 1) return 'inserted';
    }
    rows = await findRows();
  }
  let out: TombstoneWritten = 'kept';
  for (const row of rows) {
    if (w.kind === 'swept' && row.kind === 'erased') continue;
    await c.updateOne({ org_id: orgId, run_digest: row.run_digest }, [{ $set: {
      kind: literal(w.kind), at, expires_at: expires ?? literal(null), work_scope: literal(workScope), work_key_hash: literal(workHash),
    } }], { session: tx.session });
    out = 'updated';
  }
  return out;
}

const chunks = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, n) => list.slice(n * size, (n + 1) * size));
const digestsOf = (keys: KeyRing, orgId: string, ids: readonly string[]) => ids.flatMap((id) => runDigestsOf(keys, orgId, id).map((g) => [g.toString('hex'), { id, g: mongoBytes(g) }] as const));

/** THE TOMBSTONES of a removed tree on MongoDB (sql.ts `writeTombstonesIn`). */
export async function writeTombstonesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, list: readonly TombstoneWrite[]): Promise<void> {
  const c = tx.coll('run_tombstones');
  for (const some of chunks(list, 200)) {
    const of = new Map(digestsOf(keys, orgId, some.map((w) => w.runId)));
    for (const hex of of.keys()) tx.locks.note('run_tombstones', [orgId, hex], 'exclusive');
    const found = (await c.find({ org_id: orgId, run_digest: { $in: [...of.values()].map((x) => x.g) } }, { session: tx.session }).toArray()) as Doc[];
    const there = new Set(found.map((x) => of.get(readMongoBytes(x.run_digest)!.toString('hex'))!.id));
    for (const w of some) if (there.has(w.runId)) await writeTombstoneInMongo(tx, keys, orgId, w);
    const fresh = some.filter((w) => !there.has(w.runId));
    if (!fresh.length) continue;
    await c.bulkWrite(fresh.map((w) => {
      const k = keys.digest(RUN_DIGEST_TAG, orgId, w.runId);
      const key = { org_id: orgId, run_digest: mongoBytes(k.digest) };
      const at = w.atMs === undefined ? '$$NOW' : literal(new Date(Math.trunc(w.atMs)));
      return { updateOne: { filter: key, update: [{ $set: {
        org_id: literal(orgId), run_digest: literal(key.run_digest), kind: literal(w.kind), digest_alg: literal('hmac-sha256'), key_id: literal(k.keyId), at,
        expires_at: w.ttlMs === undefined ? literal(null) : { $add: [at, w.ttlMs] }, ...workOf(w),
      } }], upsert: true } };
    }), { ordered: true, session: tx.session });
  }
}
const workOf = (w: TombstoneWrite) => ({
  work_scope: literal(w.kind === 'swept' ? w.workScope ?? null : null),
  work_key_hash: literal(w.kind === 'swept' && w.workKeyHash !== undefined ? mongoBytes(digestBytes('workKeyHash', w.workKeyHash)) : null),
});

/** The fences of a removal in batches turned into the tombstones it owes (sql.ts `closeTombstonesIn`). */
export async function closeTombstonesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, list: readonly TombstoneWrite[]): Promise<void> {
  const plain = list.filter((w) => w.workKeyHash === undefined && w.workScope === undefined);
  for (const some of [...chunks(plain, 200), ...list.filter((w) => !plain.includes(w)).map((w) => [w])]) {
    const w = some[0]!;
    const at = w.kind === 'erased' ? '$at' : w.atMs === undefined ? '$$NOW' : literal(new Date(Math.trunc(w.atMs)));
    await tx.coll('run_tombstones').updateMany({ $and: [{ org_id: orgId }, { run_digest: { $in: digestsOf(keys, orgId, some.map((x) => x.runId)).map(([, x]) => x.g) } }, { kind: 'erased' }] },
      [{ $set: { kind: literal(w.kind), at, expires_at: w.ttlMs === undefined ? literal(null) : { $add: [at, w.ttlMs] }, ...workOf(w) } }], { session: tx.session });
  }
}

/** The same fences deleted (sql.ts `dropTombstonesIn`). */
export async function dropTombstonesInMongo(tx: MongoTx, keys: KeyRing, orgId: string, ids: readonly string[]): Promise<void> {
  for (const some of chunks(ids, 200)) await tx.coll('run_tombstones').deleteMany({ $and: [{ org_id: orgId }, { run_digest: { $in: digestsOf(keys, orgId, some).map(([, x]) => x.g) } }, { kind: 'erased' }] }, { session: tx.session });
}

/** Of `ids`, those an `erased` tombstone closes to every entry. */
export async function fencedInMongo(coll: (s: string) => any, keys: KeyRing, orgId: string, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const some of chunks(ids, 200)) {
    const of = new Map(digestsOf(keys, orgId, some));
    for (const x of (await coll('run_tombstones').find({ $and: [{ org_id: orgId }, { run_digest: { $in: [...of.values()].map((v) => v.g) } }, { kind: 'erased' }] }, { projection: { run_digest: 1 } }).toArray()) as Doc[]) out.add(of.get(readMongoBytes(x.run_digest)!.toString('hex'))!.id);
  }
  return out;
}

// ── extension records ────────────────────────────────────────────────────────────────────────────

function recOf<T>(d: Doc): StoredRecord<T> {
  const labels: Record<string, string> = {};
  for (const [col, name] of [['subject_id', 'subjectId'], ['thread_id', 'threadId'], ['run_id', 'runId'], ['family_root_id', 'familyRootId']] as const) {
    if (d[col] != null) labels[name] = d[col];
  }
  return {
    namespace: d.namespace, key: d.record_key, value: recordOf<T>(d.value), rev: readMongoWhole(d.rev)!,
    createdAt: readMongoTime(d.created_at)!, updatedAt: readMongoTime(d.updated_at)!, labels: labels as RecordLabels,
  };
}
const labelValues = (l: RecordLabels) => ({ subject_id: l.subjectId ?? null, thread_id: l.threadId ?? null, run_id: l.runId ?? null, family_root_id: l.familyRootId ?? null });
/** A put's `$set`: the value, `rev + 1`, the store's clock, and each label given (one not given stays). */
function putSet(rec: RecordRow): Record<string, unknown> {
  const s: Record<string, unknown> = { value: literal(rec.text), rev: { $add: ['$rev', mongoLong('rev', 1)] }, updated_at: '$$NOW' };
  for (const [k, v] of Object.entries(labelValues(rec.labels))) if (v !== null) s[k] = literal(v);
  return s;
}

// ── the domain ───────────────────────────────────────────────────────────────────────────────────

export function mongoOwners(engine: MongoEngine, keys: KeyRing): OwnersImpl {
  const c = (s: string) => engine.coll(s);
  return {
    register(orgId, label) {
      return engine.transaction(async (tx): Promise<RegisterResult> => {
        await refuseLiveIntentInMongo(tx, orgId, ['']);
        const won = await mongoFirstWins(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues({ label, registered_at: STORE_NOW }) });
        if (won === 'existed') {
          const row = (await mongoLockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'exclusive' }))!;
          // A purge in progress keeps its fence; a FINISHED one leaves an id that is registered again and starts empty
          // (`purged` → `active`, the purge mark `purged_at` kept: a worker from before it still stops on it).
          if (row.status === 'purging') return { kind: 'refused', status: 'purging' };
          if (row.status === 'purged') {
            await tx.coll('organizations').updateOne({ org_id: orgId, status: 'purged' }, set({ status: 'active', label, registered_at: STORE_NOW, adopted_root: false }), { session: tx.session });
            const rec = orgOf((await tx.coll('organizations').findOne({ org_id: orgId }, { session: tx.session }))!);
            return { kind: 'registered', registeredAt: rec.registeredAt!, organization: { id: orgId, ...(rec.label !== undefined ? { label: rec.label } : {}), createdAt: displayMillis(rec.registeredAt!) } };
          }
          if (row.registered_at != null) return { kind: 'already-registered' };
          const u = await tx.coll('organizations').updateOne({ org_id: orgId, registered_at: null, status: 'active' }, set({ label, registered_at: STORE_NOW }), { session: tx.session });
          if (u.matchedCount !== 1) return { kind: 'already-registered' };
        }
        const rec = orgOf((await tx.coll('organizations').findOne({ org_id: orgId }, { session: tx.session }))!);
        return { kind: 'registered', registeredAt: rec.registeredAt!, organization: { id: orgId, ...(rec.label !== undefined ? { label: rec.label } : {}), createdAt: displayMillis(rec.registeredAt!) } };
      }, { label: 'registerOrganization' });
    },
    async readOrganization(orgId) {
      const d = await c('organizations').findOne({ org_id: orgId });
      return d ? orgOf(d) : undefined;
    },
    async listOrganizations(only) {
      const rows: Doc[] = await c('organizations').find({ ...(only !== undefined ? { org_id: only } : {}), status: { $ne: 'purged' } }).toArray();
      return rows.map(orgOf);
    },
    writeMarkIntent: (orgId, subjectId, kind) => engine.transaction((tx) => upsertIntentInMongo(tx, orgId, subjectId, kind), { label: 'markIntent' }),
    async writePurgeIntent(orgId) {
      await engine.transaction(async (tx) => {
        if (orgId === '' || !(await tx.coll('organizations').findOne({ org_id: orgId }, { session: tx.session }))) throw new OrganizationNotFoundError(orgId);
        await upsertIntentInMongo(tx, orgId, '', 'purging');
      }, { label: 'markIntent' });
    },
    deleteMarkIntent: async (orgId, subjectId) => { await engine.transaction((tx) => deleteIntentInMongo(tx, orgId, subjectId), { label: 'deleteMarkIntent' }); },
    markPersonErasing(orgId, subjectId, erasureId, erasedBy) {
      return engine.transaction(async (tx): Promise<ErasureStarted> => {
        const key = { org_id: orgId, subject_id: subjectId };
        let out: ErasureStarted;
        const won = await mongoFirstWins(tx, { table: 'subjects', key, values: { state: 'erasing', created_at: STORE_NOW, erasure_id: erasureId, erasing_since: STORE_NOW, erased_by: erasedBy } });
        if (won === 'inserted') out = { started: true, erasureId };
        else {
          const row = (await tx.coll('subjects').findOne(key, { session: tx.session }))!;
          if (row.state === 'erasing') {
            // The mark stays the first erasure's (already committed, so every reader already sees it).
            out = { started: false, erasureId: String(row.erasure_id) };
          } else {
            await tx.coll('subjects').updateOne(key, set({ state: 'erasing', erasure_id: erasureId, erasing_since: STORE_NOW, erased_by: erasedBy }), { session: tx.session });
            out = { started: true, erasureId };
          }
        }
        await deleteIntentInMongo(tx, orgId, subjectId);
        return out;
      }, { label: 'markPerson' });
    },
    markOrganizationPurging(orgId) {
      return engine.transaction(async (tx): Promise<PurgeStarted> => {
        const row = await mongoLockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'exclusive' });
        if (!row) throw new OrganizationNotFoundError(orgId);
        let out: PurgeStarted;
        if (row.status === 'active') {
          await tx.coll('organizations').updateOne({ org_id: orgId }, set({ status: 'purging' }), { session: tx.session });
          out = { started: true, status: 'purging' };
        } else out = { started: false, status: row.status as 'purging' | 'purged' };
        await deleteIntentInMongo(tx, orgId, '');
        return out;
      }, { label: 'markOrganization' });
    },
    writePurgeMark(orgId) {
      return engine.transaction(async (tx): Promise<ExactTime> => {
        // As sql.ts: the row created with the mark, or a mark strictly later than its last (the server's `$$NOW`, or
        // one millisecond past the last mark when the clock has not passed it).
        const won = await mongoFirstWins(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues({ purged_at: STORE_NOW }) });
        if (won === 'existed') {
          // No mark yet: the epoch plus one millisecond is never later than now, so `$$NOW`.
          const later = { $add: [{ $ifNull: ['$purged_at', new Date(0)] }, 1] };
          await tx.coll('organizations').updateOne({ org_id: orgId }, [{ $set: { purged_at: { $cond: [{ $gt: [later, '$$NOW'] }, later, '$$NOW'] } } }], { session: tx.session });
        }
        return orgOf((await tx.coll('organizations').findOne({ org_id: orgId }, { session: tx.session }))!).purgedAt!;
      }, { label: 'purgeMark' });
    },
    readOwnerMarks: (orgId, subjectId) => engine.transaction((tx) => readOwnerMarksInMongo(tx, orgId, subjectId, false), { label: 'readOwnerMarks' }),
    async setBudget(orgId, usdNano, tokens) {
      await engine.transaction(async (tx) => {
        const values = { budget_usd_limit: usdNano === null ? null : mongoMoney(nanoToMoney(usdNano)), budget_token_limit: tokens === null ? null : mongoLong('budget_token_limit', tokens) };
        const won = await mongoFirstWins(tx, { table: 'org_settings', key: { org_id: orgId }, values });
        if (won === 'existed') await tx.coll('org_settings').updateOne({ org_id: orgId }, set(values), { session: tx.session });
      }, { label: 'setBudget' });
    },
    async setDefaultBudget(text) {
      await engine.transaction(async (tx) => {
        const values = { value: text, value_number: null, updated_at: STORE_NOW };
        const won = await mongoFirstWins(tx, { table: 'store_facts', key: { fact_key: DEFAULT_BUDGET_FACT }, values });
        if (won === 'existed') await tx.coll('store_facts').updateOne({ fact_key: DEFAULT_BUDGET_FACT }, set(values), { session: tx.session });
      }, { label: 'setBudget' });
    },
    async readOwnBudget(orgId): Promise<BudgetLimit | undefined> {
      const d = await c('org_settings').findOne({ org_id: orgId });
      return d ? budgetOf(readMongoMoney(d.budget_usd_limit), readMongoBigInt(d.budget_token_limit)) : undefined;
    },
    async readDefaultBudget() {
      const d = await c('store_facts').findOne({ fact_key: DEFAULT_BUDGET_FACT });
      return d ? d.value ?? null : undefined;
    },
    writeTombstone: (orgId, w) => engine.transaction((tx) => writeTombstoneInMongo(tx, keys, orgId, w), { label: 'writeTombstone' }),
    checkTombstone(orgId, id) {
      return engine.transaction(async (tx) => {
        const org = orgId === '' ? null : await tx.coll('organizations').findOne({ org_id: orgId }, { session: tx.session });
        return tombstoneCheckInMongo(tx, keys, orgId, id, org?.adopted_root === true);
      }, { label: 'checkTombstone' });
    },
    async readTombstoneRows(orgId, runId) {
      const rows: Doc[] = await c('run_tombstones').find({ org_id: orgId, run_digest: { $in: runDigestsOf(keys, orgId, runId).map(mongoBytes) } }).toArray();
      return rows.map(hitOf);
    },
    appendRecord(orgId, rec) {
      return engine.transaction((tx) => mongoFirstWins(tx, {
        table: 'ext_records',
        key: { org_id: orgId, namespace: rec.namespace, record_key: rec.key },
        values: { ...labelValues(rec.labels), value: rec.text, rev: mongoLong('rev', 1), created_at: STORE_NOW, updated_at: STORE_NOW },
      }), { label: 'appendRecord' });
    },
    putRecord(orgId, rec) {
      return engine.transaction(async (tx) => {
        const key = { org_id: orgId, namespace: rec.namespace, record_key: rec.key };
        const won = await mongoFirstWins(tx, { table: 'ext_records', key, values: { ...labelValues(rec.labels), value: rec.text, rev: mongoLong('rev', 1), created_at: STORE_NOW, updated_at: STORE_NOW } });
        if (won === 'inserted') return 1;
        await tx.coll('ext_records').updateOne(key, [{ $set: putSet(rec) }], { session: tx.session });
        return readMongoWhole((await tx.coll('ext_records').findOne(key, { session: tx.session }))!.rev)!;
      }, { label: 'putRecord' });
    },
    putRecordIfRev(orgId, rec, seen) {
      return engine.transaction(async (tx) => {
        tx.locks.note('ext_records', [orgId, rec.namespace, rec.key], 'exclusive');
        const u = await tx.coll('ext_records').updateOne({ org_id: orgId, namespace: rec.namespace, record_key: rec.key, rev: mongoLong('rev', seen) }, [{ $set: putSet(rec) }], { session: tx.session });
        return u.matchedCount === 1 ? { outcome: 'written' as const, rev: seen + 1 } : { outcome: 'stale' as const };
      }, { label: 'putRecordIfRev' });
    },
    async deleteRecord(orgId, namespace, key) {
      const r = await engine.transaction((tx) => {
        tx.locks.note('ext_records', [orgId, namespace, key], 'exclusive');
        return tx.coll('ext_records').deleteOne({ org_id: orgId, namespace, record_key: key }, { session: tx.session });
      }, { label: 'deleteRecord' });
      return (r as { deletedCount: number }).deletedCount > 0;
    },
    async getRecord(orgId, namespace, key) {
      const d = await c('ext_records').findOne({ org_id: orgId, namespace, record_key: key });
      return d ? recOf(d) : undefined;
    },
    async listRecords(orgId, namespace, keyPrefix) {
      const filter = { org_id: orgId, namespace, ...(keyPrefix ? { record_key: { $gte: keyPrefix, $lt: prefixEnd(keyPrefix) } } : {}) };
      const rows: Doc[] = await c('ext_records').find(filter).sort({ record_key: 1 }).toArray();
      return rows.map((d) => recOf(d));
    },
    async listLog<T>(orgId: string, namespace: string, limit: number | undefined): Promise<StoredRecord<T>[]> {
      let cur = c('ext_records').find({ org_id: orgId, namespace }).sort({ created_at: -1, record_key: -1 });
      if (limit !== undefined) cur = limit === 0 ? null : cur.limit(limit);
      const rows: Doc[] = cur === null ? [] : await cur.toArray();
      return rows.map((d) => recOf<T>(d)).reverse();
    },
    countLog: (orgId, namespace) => c('ext_records').countDocuments({ org_id: orgId, namespace }),
  };
}

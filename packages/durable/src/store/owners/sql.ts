// The owners domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer.
// Every statement's organization is the one ops.ts resolved from the caller's bound port.
//
// The in-transaction parts that later packages call inside THEIR OWN transactions are exported: THE MARK
// INTENT's read and the mark readers' query (`readOwnerMarksIn`), the tombstone write (`writeTombstoneIn`) and
// THE TOMBSTONE CHECK (`tombstoneCheckIn`).
import { OrganizationNotFoundError, OwnerMarkPendingError } from '../errors.js';
import type { KeyRing } from '../keys.js';
import { firstUseInsert, firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { digestBytes, nanoToMoney } from '../values.js';
import { prefixEnd } from '../schema/types.js';
import { atMs } from '../steps/sql.js';
import { DEFAULT_BUDGET_FACT, budgetOf, recordOf, rootRunDigestsOf, runDigestsOf } from './rules.js';
import {
  MARK_INTENT_LIFE_MS, MISSING_ROW_TRIES, RUN_DIGEST_TAG,
  type BudgetLimit, type ErasureStarted, type MarkIntentKind, type OrganizationRecord, type OrganizationStatus, type OwnerMarks,
  type PurgeStarted, type RecordLabels, type RegisterResult, type StoredRecord, type TombstoneCheck, type TombstoneHit,
  type TombstoneWrite, type TombstoneWritten,
} from './types.js';
import type { OwnersImpl, RecordRow } from './ops.js';
import { displayMillis } from '../time.js';

type Q = Pick<SqlTx, 'dialect' | 'query'>;

// ── organizations ────────────────────────────────────────────────────────────────────────────────

const orgColumns = (d: SqlDialect) => ['org_id', 'status', `${d.exactTimeRead('created_at')} AS created_at`, `${d.exactTimeRead('purged_at')} AS purged_at`,
  'label', `${d.exactTimeRead('registered_at')} AS registered_at`, 'adopted_root'].join(', ');

function orgOf(d: SqlDialect, r: Row): OrganizationRecord {
  const label = d.readText(r.label);
  const registeredAt = d.readTime(r.registered_at);
  const purgedAt = d.readTime(r.purged_at);
  return {
    orgId: d.readText(r.org_id)!,
    status: d.readText(r.status) as OrganizationStatus,
    createdAt: d.readTime(r.created_at)!,
    ...(label !== null ? { label } : {}),
    ...(registeredAt ? { registeredAt } : {}),
    ...(purgedAt ? { purgedAt } : {}),
    adoptedRoot: d.readBool(r.adopted_root)!,
  };
}

async function readOrgIn(q: Q, orgId: string): Promise<OrganizationRecord | undefined> {
  const d = q.dialect;
  const r = await q.query(`SELECT ${orgColumns(d)} FROM ${d.table('organizations')} WHERE org_id = $1`, [orgId]);
  return r.rows[0] ? orgOf(d, r.rows[0]) : undefined;
}

/** A new `organizations` row's values (first use, registration): `active`, never adopted. */
const newOrgValues = (tx: SqlTx, extra: Record<string, unknown> = {}) => ({ status: 'active', created_at: STORE_NOW, purged_at: null, label: null, registered_at: null, adopted_root: tx.dialect.bindBool(false), ...extra });

/**
 * An organization's row on first use, in the caller's transaction: a write that keeps data of an organization makes
 * the store know it (`purgeOrganization` refuses an id with no row, so data under one would be out of its reach). The
 * root scope (`''`) has no row. An existing row is left as it is.
 */
export async function knowOrganizationIn(tx: SqlTx, orgId: string): Promise<void> {
  if (orgId !== '') await firstUseInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues(tx) });
}

// ── THE MARK INTENT and the mark readers ───────────────────────────────────────────────────────────

/** THE MARK INTENT's read (R13): a plain read, no lock, of the intent rows younger than THE INTENT'S LIFE; a live one refuses. */
export async function refuseLiveIntentIn(tx: SqlTx, orgId: string, subjects: readonly string[]): Promise<void> {
  if (!subjects.length) return;
  const d = tx.dialect;
  const marks = subjects.map((_, i) => `$${i + 2}`).join(', ');
  const r = await tx.query(
    `SELECT subject_id FROM ${d.table('mark_intents')} WHERE org_id = $1 AND subject_id IN (${marks}) AND ${d.plusMs('set_at', String(MARK_INTENT_LIFE_MS))} > ${d.storeNow}`,
    [orgId, ...subjects],
  );
  const hit = r.rows[0];
  if (hit) throw new OwnerMarkPendingError(orgId, d.readText(hit.subject_id)!, 'intent');
}

/**
 * THE MARK READERS' QUERY (R13, K1, K2): the intent read first; then the first-use inserts (`subjects`, and
 * `organizations` when `org_id <> ''`); then the share reads, `subjects` before `organizations`, held to commit.
 * A row that is gone at its share read (an erasure ended in between) is inserted and read again, in bounded tries,
 * then a retryable error; never "not marked".
 * A FINISHED purge (`purged`) met by a writer is a NEW TENANCY (0.18's rule: a run started after a purge runs): the row is
 * made `active` again, empty, its purge mark `purged_at` kept so a worker from before the purge still stops on it
 * (erasure-fence.ts). Read without a lock first, so a writer of a live organization takes no exclusive lock; `purging`
 * is never revived (the purge's fence). `newTenancy: false` for a plain read of the marks.
 */
export async function readOwnerMarksIn(tx: SqlTx, orgId: string, subjectId: string | undefined, newTenancy = true): Promise<OwnerMarks> {
  const d = tx.dialect;
  await refuseLiveIntentIn(tx, orgId, [...(orgId !== '' ? [''] : []), ...(subjectId !== undefined ? [subjectId] : [])]);
  let person: OwnerMarks['person'];
  if (subjectId !== undefined) {
    for (let i = 0; ; i++) {
      await firstUseInsert(tx, { table: 'subjects', key: { org_id: orgId, subject_id: subjectId }, values: { state: 'active', created_at: STORE_NOW } });
      const row = await lockedRead(tx, { table: 'subjects', key: { org_id: orgId, subject_id: subjectId }, mode: 'shared', columns: ['state', 'erasure_id'] });
      if (row) {
        const erasureId = d.readText(row.erasure_id);
        person = { state: d.readText(row.state) as 'active' | 'erasing', ...(erasureId !== null ? { erasureId } : {}) };
        break;
      }
      if (i + 1 >= MISSING_ROW_TRIES) throw new OwnerMarkPendingError(orgId, subjectId, 'missing');
    }
  }
  let organization: OwnerMarks['organization'];
  if (orgId !== '') {
    for (let i = 0; ; i++) {
      await firstUseInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues(tx) });
      if (newTenancy) {
        const plain = await tx.query(`SELECT ${d.id('status')} AS status FROM ${d.table('organizations')} WHERE org_id = $1`, [orgId]);
        if (plain.rows[0] && d.readText(plain.rows[0].status) === 'purged') {
          tx.locks.note('organizations', [orgId], 'exclusive');
          await tx.query(`UPDATE ${d.table('organizations')} SET ${d.id('status')} = 'active', adopted_root = $1 WHERE org_id = $2 AND ${d.id('status')} = 'purged'`, [d.bindBool(false), orgId]);
        }
      }
      const row = await lockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'shared', columns: ['status', 'adopted_root'] });
      if (row) { organization = { status: d.readText(row.status) as OrganizationStatus, adoptedRoot: d.readBool(row.adopted_root)! }; break; }
      if (i + 1 >= MISSING_ROW_TRIES) throw new OwnerMarkPendingError(orgId, '', 'missing');
    }
  }
  return { ...(person ? { person } : {}), ...(organization ? { organization } : {}) };
}

/** THE MARK INTENT's write: inserted or refreshed (lock-first on MySQL/MariaDB). */
async function upsertIntentIn(tx: SqlTx, orgId: string, subjectId: string, kind: MarkIntentKind): Promise<void> {
  const d = tx.dialect;
  const won = await firstWinsInsert(tx, { table: 'mark_intents', key: { org_id: orgId, subject_id: subjectId }, values: { kind, set_at: STORE_NOW } });
  if (won === 'existed') {
    await tx.query(`UPDATE ${d.table('mark_intents')} SET kind = $1, set_at = ${d.storeNow} WHERE org_id = $2 AND subject_id = $3`, [kind, orgId, subjectId]);
  }
}

function deleteIntentIn(tx: SqlTx, orgId: string, subjectId: string) {
  tx.locks.note('mark_intents', [orgId, subjectId], 'exclusive');
  return tx.query(`DELETE FROM ${tx.dialect.table('mark_intents')} WHERE org_id = $1 AND subject_id = $2`, [orgId, subjectId]);
}

// ── tombstones ───────────────────────────────────────────────────────────────────────────────────

const tombColumns = (d: SqlDialect) => ['org_id', 'run_digest', 'kind', 'digest_alg', 'key_id', `${d.exactTimeRead('at')} AS at`,
  `${d.exactTimeRead('expires_at')} AS expires_at`, 'work_scope', 'work_key_hash'].join(', ');

function hitOf(d: SqlDialect, r: Row): TombstoneHit & { digest: Buffer } {
  return {
    orgId: d.readText(r.org_id)!, digest: d.readBytes(r.run_digest)!, kind: d.readText(r.kind) as 'swept' | 'erased', digestAlg: d.readText(r.digest_alg)!,
    keyId: d.readText(r.key_id), at: d.readTime(r.at)!, expiresAt: d.readTime(r.expires_at), workScope: d.readText(r.work_scope), workKeyHash: d.readBytes(r.work_key_hash),
  };
}

/** The `IN` list's text and parameters for one scope's digests, from parameter `first`. */
function inList(d: SqlDialect, digests: readonly Buffer[], first: number): { text: string; params: unknown[] } {
  return { text: digests.map((_, i) => `$${first + i}`).join(', '), params: digests.map((g) => d.bindBytes(g)) };
}

/** An `erased` row first: of two rows of one id (a 0.18 plain one and a keyed one), the stronger answers. */
const strongest = <T extends { kind: string }>(rows: readonly T[]): T | undefined => rows.find((r) => r.kind === 'erased') ?? rows[0];

/**
 * THE TOMBSTONE CHECK (§7d, PL31, PL65h), in the caller's transaction: the plain digest and the keyed digest under
 * every known key for `org_id`, and, only when `adoptedRoot`, the keyed digests under the root scope `''`, in ONE
 * statement and one `IN` list per scope. Two answers, apart: an OWN HIT and a ROOT HIT. A plain read.
 */
export async function tombstoneCheckIn(tx: Q, keys: KeyRing, orgId: string, id: string, adoptedRoot: boolean): Promise<TombstoneCheck> {
  const d = tx.dialect;
  const own = inList(d, runDigestsOf(keys, orgId, id), 2);
  let where = `(org_id = $1 AND run_digest IN (${own.text}))`;
  const params: unknown[] = [orgId, ...own.params];
  if (adoptedRoot && orgId !== '') {
    const root = inList(d, rootRunDigestsOf(keys, id), params.length + 2);
    where += ` OR (org_id = $${params.length + 1} AND run_digest IN (${root.text}))`;
    params.push('', ...root.params);
  }
  const r = await tx.query(`SELECT ${tombColumns(d)} FROM ${d.table('run_tombstones')} WHERE ${where}`, params);
  const rows = r.rows.map((x) => hitOf(d, x));
  const pick = (o: string) => { const h = strongest(rows.filter((x) => x.orgId === o)); if (!h) return undefined; const { digest: _, ...hit } = h; return hit; };
  const ownHit = pick(orgId);
  const rootHit = adoptedRoot && orgId !== '' ? pick('') : undefined;
  return { ...(ownHit ? { own: ownHit } : {}), ...(rootHit ? { root: rootHit } : {}) };
}

/**
 * "tombstone" (§7, §8; P7-2, P7-3, P7-19): written in the CALLER'S transaction, ONE ROW PER ID: the rows of the
 * id under any of its digests (a 0.18 plain one, a keyed one under an earlier key) are locked first and that row
 * is rewritten in place (its digest never rehashed, R-HASH); with none, a new row under the keyed digest of the
 * current key (`hmac-sha256`, `key_id`). An `erased` write makes the row `erased` (no work fields: they are a
 * `swept` row's only, P3); a `swept` write on an `erased` row keeps it (the fence answers first, as today); a
 * write of the same kind refreshes `at`, `expires_at` and the work fields, as today's put does.
 */
export async function writeTombstoneIn(tx: SqlTx, keys: KeyRing, orgId: string, w: TombstoneWrite): Promise<TombstoneWritten> {
  const d = tx.dialect;
  const t = d.table('run_tombstones');
  const workHash = w.kind === 'swept' && w.workKeyHash !== undefined ? digestBytes('workKeyHash', w.workKeyHash) : null;
  const workScope = w.kind === 'swept' ? w.workScope ?? null : null;
  // The TTL and the time are safe whole numbers (gated by their writers), written as literals: no driver guesses their type.
  const at = w.atMs === undefined ? d.storeNow : atMs(d, String(Math.trunc(w.atMs)));
  const expires = w.ttlMs === undefined ? 'NULL' : d.plusMs(at, String(w.ttlMs));
  const lockRows = async () => {
    const digests = runDigestsOf(keys, orgId, w.runId);
    for (const g of digests) tx.locks.note('run_tombstones', [orgId, g.toString('hex')], 'exclusive');
    const list = inList(d, digests, 2);
    const r = await tx.query(`SELECT run_digest, kind FROM ${t} WHERE org_id = $1 AND run_digest IN (${list.text})${d.lockSuffix('exclusive')}`, [orgId, ...list.params]);
    return r.rows.map((x) => ({ digest: d.readBytes(x.run_digest)!, kind: d.readText(x.kind)! }));
  };
  let rows = await lockRows();
  if (!rows.length) {
    const k = keys.digest(RUN_DIGEST_TAG, orgId, w.runId);
    const won = await firstWinsInsert(tx, {
      table: 'run_tombstones',
      key: { org_id: orgId, run_digest: d.bindBytes(k.digest) },
      values: {
        kind: w.kind, digest_alg: 'hmac-sha256', key_id: k.keyId, at: STORE_NOW, expires_at: null,
        work_scope: workScope, work_key_hash: workHash ? d.bindBytes(workHash) : null,
      },
    });
    if (won === 'inserted') {
      if (w.ttlMs !== undefined || w.atMs !== undefined) {
        await tx.query(`UPDATE ${t} SET at = ${at}, expires_at = ${expires} WHERE org_id = $1 AND run_digest = $2`, [orgId, d.bindBytes(k.digest)]);
      }
      return 'inserted';
    }
    rows = await lockRows();
  }
  let out: TombstoneWritten = 'kept';
  for (const row of rows) {
    if (w.kind === 'swept' && row.kind === 'erased') continue;
    await tx.query(
      `UPDATE ${t} SET kind = $1, at = ${at}, expires_at = ${expires}, work_scope = $2, work_key_hash = $3 WHERE org_id = $4 AND run_digest = $5`,
      [w.kind, workScope, workHash ? d.bindBytes(workHash) : null, orgId, d.bindBytes(row.digest)],
    );
    out = 'updated';
  }
  return out;
}

/** `list`, `size` at a time. */
const chunks = <T>(list: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, n) => list.slice(n * size, (n + 1) * size));

/** THE TOMBSTONES of a removed tree, one kind, one lifetime (`writeTombstoneIn` for many): new rows a page at a time; an id that bears one already is written by itself, by its rule. */
export async function writeTombstonesIn(tx: SqlTx, keys: KeyRing, orgId: string, list: readonly TombstoneWrite[]): Promise<void> {
  const d = tx.dialect;
  const t = d.table('run_tombstones');
  for (const some of chunks(list, 200)) {
    const of = new Map(some.flatMap((w) => runDigestsOf(keys, orgId, w.runId).map((g) => [g.toString('hex'), { w, g }] as const)));
    for (const hex of of.keys()) tx.locks.note('run_tombstones', [orgId, hex], 'exclusive');
    const all = inList(d, [...of.values()].map((x) => x.g), 2);
    const there = new Set((await tx.query(`SELECT run_digest FROM ${t} WHERE org_id = $1 AND run_digest IN (${all.text})`, [orgId, ...all.params])).rows.map((x) => of.get(d.readBytes(x.run_digest)!.toString('hex'))!.w));
    for (const w of there) await writeTombstoneIn(tx, keys, orgId, w);
    const fresh = some.filter((w) => !there.has(w));
    if (!fresh.length) continue;
    const params: unknown[] = [orgId];
    const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
    const rows = fresh.map((w) => {
      const k = keys.digest(RUN_DIGEST_TAG, orgId, w.runId);
      const hash = w.kind === 'swept' && w.workKeyHash !== undefined ? digestBytes('workKeyHash', w.workKeyHash) : null;
      const at = w.atMs === undefined ? d.storeNow : atMs(d, String(Math.trunc(w.atMs)));
      return `($1, ${p(d.bindBytes(k.digest))}, ${p(w.kind)}, 'hmac-sha256', ${p(k.keyId)}, ${at}, ${w.ttlMs === undefined ? 'NULL' : d.plusMs(at, String(w.ttlMs))}, ${p(w.kind === 'swept' ? w.workScope ?? null : null)}, ${p(hash ? d.bindBytes(hash) : null)})`;
    });
    await tx.query(`INSERT INTO ${t} (org_id, run_digest, ${d.id('kind')}, digest_alg, key_id, ${d.id('at')}, expires_at, work_scope, work_key_hash) VALUES ${rows.join(', ')}`, params);
  }
}

/** The fences a removal in batches held its ids by (`erased`, no expiry), turned into the tombstones it owes, now that nothing of the runs is left. */
export async function closeTombstonesIn(tx: SqlTx, keys: KeyRing, orgId: string, list: readonly TombstoneWrite[]): Promise<void> {
  const d = tx.dialect;
  const plain = list.filter((w) => w.workKeyHash === undefined && w.workScope === undefined);
  for (const some of [...chunks(plain, 200), ...list.filter((w) => !plain.includes(w)).map((w) => [w])]) {
    const w = some[0]!;
    const at = w.kind === 'erased' ? d.id('at') : w.atMs === undefined ? d.storeNow : atMs(d, String(Math.trunc(w.atMs)));
    const hash = w.workKeyHash === undefined ? null : digestBytes('workKeyHash', w.workKeyHash);
    const all = inList(d, some.flatMap((x) => runDigestsOf(keys, orgId, x.runId)), 5);
    await tx.query(`UPDATE ${d.table('run_tombstones')} SET expires_at = ${w.ttlMs === undefined ? 'NULL' : d.plusMs(at, String(w.ttlMs))}, ${d.id('at')} = ${at}, ${d.id('kind')} = $1, work_scope = $2, work_key_hash = $3 `
      + `WHERE org_id = $4 AND run_digest IN (${all.text}) AND ${d.id('kind')} = 'erased'`, [w.kind, w.workScope ?? null, hash ? d.bindBytes(hash) : null, orgId, ...all.params]);
  }
}

/** The same fences deleted: a thread's retention leaves no tombstone. */
export async function dropTombstonesIn(tx: SqlTx, keys: KeyRing, orgId: string, ids: readonly string[]): Promise<void> {
  for (const some of chunks(ids, 200)) {
    const all = inList(tx.dialect, some.flatMap((id) => runDigestsOf(keys, orgId, id)), 2);
    await tx.query(`DELETE FROM ${tx.dialect.table('run_tombstones')} WHERE org_id = $1 AND run_digest IN (${all.text}) AND kind = 'erased'`, [orgId, ...all.params]);
  }
}

/** Of `ids`, those an `erased` tombstone closes to every entry. */
export async function fencedIn(tx: Pick<SqlEngine, 'dialect' | 'query'>, keys: KeyRing, orgId: string, ids: readonly string[]): Promise<Set<string>> {
  const d = tx.dialect;
  const out = new Set<string>();
  for (const some of chunks(ids, 200)) {
    const of = new Map(some.flatMap((id) => runDigestsOf(keys, orgId, id).map((g) => [g.toString('hex'), { id, g }] as const)));
    const all = inList(d, [...of.values()].map((x) => x.g), 2);
    for (const x of (await tx.query(`SELECT run_digest FROM ${d.table('run_tombstones')} WHERE org_id = $1 AND run_digest IN (${all.text}) AND ${d.id('kind')} = 'erased'`, [orgId, ...all.params])).rows) out.add(of.get(d.readBytes(x.run_digest)!.toString('hex'))!.id);
  }
  return out;
}

// ── extension records ────────────────────────────────────────────────────────────────────────────

const recColumns = (d: SqlDialect) => ['namespace', 'record_key', 'subject_id', 'thread_id', 'run_id', 'family_root_id', d.id('value'), 'rev',
  `${d.exactTimeRead('created_at')} AS created_at`, `${d.exactTimeRead('updated_at')} AS updated_at`].join(', ');

function recOf<T>(d: SqlDialect, r: Row): StoredRecord<T> {
  const labels: Record<string, string> = {};
  for (const [col, name] of [['subject_id', 'subjectId'], ['thread_id', 'threadId'], ['run_id', 'runId'], ['family_root_id', 'familyRootId']] as const) {
    const v = d.readText(r[col]);
    if (v !== null) labels[name] = v;
  }
  return {
    namespace: d.readText(r.namespace)!, key: d.readText(r.record_key)!, value: recordOf<T>(d.readText(r.value)!), rev: d.readInt(r.rev)!,
    createdAt: d.readTime(r.created_at)!, updatedAt: d.readTime(r.updated_at)!, labels: labels as RecordLabels,
  };
}

const labelValues = (l: RecordLabels) => ({ subject_id: l.subjectId ?? null, thread_id: l.threadId ?? null, run_id: l.runId ?? null, family_root_id: l.familyRootId ?? null });

// ── the domain ───────────────────────────────────────────────────────────────────────────────────

export function sqlOwners(engine: SqlEngine, keys: KeyRing): OwnersImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const q: Q = { dialect: d, query: engine.query };
  return {
    async register(orgId, label) {
      return engine.transaction(async (tx): Promise<RegisterResult> => {
        await refuseLiveIntentIn(tx, orgId, ['']);
        const inserted = await firstWinsInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues(tx, { label, registered_at: STORE_NOW }) });
        if (inserted === 'existed') {
          const row = await lockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'exclusive', columns: ['status', 'registered_at'] });
          const status = d.readText(row!.status) as OrganizationStatus;
          // A purge in progress keeps its fence; a FINISHED one leaves an id that is registered again and starts empty
          // (`purged` → `active`, the purge mark `purged_at` kept: a worker from before it still stops on it).
          if (status === 'purging') return { kind: 'refused', status };
          if (status === 'purged') {
            await tx.query(`UPDATE ${t('organizations')} SET ${d.id('status')} = 'active', label = $1, registered_at = ${d.storeNow}, adopted_root = $2 WHERE org_id = $3 AND ${d.id('status')} = 'purged'`, [label, d.bindBool(false), orgId]);
            const rec = (await readOrgIn(tx, orgId))!;
            return { kind: 'registered', registeredAt: rec.registeredAt!, organization: { id: orgId, ...(rec.label !== undefined ? { label: rec.label } : {}), createdAt: displayMillis(rec.registeredAt!) } };
          }
          if (row!.registered_at !== null && row!.registered_at !== undefined) return { kind: 'already-registered' };
          const u = await tx.query(`UPDATE ${t('organizations')} SET label = $1, registered_at = ${d.storeNow} WHERE org_id = $2 AND registered_at IS NULL AND status = 'active'`, [label, orgId]);
          if (u.rowCount !== 1) return { kind: 'already-registered' };
        }
        const rec = (await readOrgIn(tx, orgId))!;
        return { kind: 'registered', registeredAt: rec.registeredAt!, organization: { id: orgId, ...(rec.label !== undefined ? { label: rec.label } : {}), createdAt: displayMillis(rec.registeredAt!) } };
      }, { label: 'registerOrganization' });
    },
    readOrganization: (orgId) => readOrgIn(q, orgId),
    async listOrganizations(only) {
      const r = only === undefined
        ? await engine.query(`SELECT ${orgColumns(d)} FROM ${t('organizations')} WHERE status <> 'purged'`)
        : await engine.query(`SELECT ${orgColumns(d)} FROM ${t('organizations')} WHERE org_id = $1 AND status <> 'purged'`, [only]);
      return r.rows.map((row) => orgOf(d, row));
    },
    writeMarkIntent: (orgId, subjectId, kind) => engine.transaction((tx) => upsertIntentIn(tx, orgId, subjectId, kind), { label: 'markIntent' }),
    async writePurgeIntent(orgId) {
      await engine.transaction(async (tx) => {
        if (orgId === '' || !(await readOrgIn(tx, orgId))) throw new OrganizationNotFoundError(orgId);
        await upsertIntentIn(tx, orgId, '', 'purging');
      }, { label: 'markIntent' });
    },
    deleteMarkIntent: async (orgId, subjectId) => { await engine.transaction((tx) => deleteIntentIn(tx, orgId, subjectId), { label: 'deleteMarkIntent' }); },
    markPersonErasing(orgId, subjectId, erasureId, erasedBy) {
      return engine.transaction(async (tx): Promise<ErasureStarted> => {
        const key = { org_id: orgId, subject_id: subjectId };
        let out: ErasureStarted | undefined;
        let row = await lockedRead(tx, { table: 'subjects', key, mode: 'exclusive', columns: ['state', 'erasure_id'] });
        if (!row) {
          const won = await firstWinsInsert(tx, { table: 'subjects', key, values: { state: 'erasing', created_at: STORE_NOW, erasure_id: erasureId, erasing_since: STORE_NOW, erased_by: erasedBy } });
          if (won === 'inserted') out = { started: true, erasureId };
          else row = await lockedRead(tx, { table: 'subjects', key, mode: 'exclusive', columns: ['state', 'erasure_id'] });
        }
        if (!out) {
          if (d.readText(row!.state) === 'erasing') out = { started: false, erasureId: d.readText(row!.erasure_id)! };
          else {
            await tx.query(`UPDATE ${t('subjects')} SET state = 'erasing', erasure_id = $1, erasing_since = ${d.storeNow}, erased_by = $2 WHERE org_id = $3 AND subject_id = $4`, [erasureId, erasedBy, orgId, subjectId]);
            out = { started: true, erasureId };
          }
        }
        await deleteIntentIn(tx, orgId, subjectId);
        return out;
      }, { label: 'markPerson' });
    },
    markOrganizationPurging(orgId) {
      return engine.transaction(async (tx): Promise<PurgeStarted> => {
        const row = await lockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'exclusive', columns: ['status'] });
        if (!row) throw new OrganizationNotFoundError(orgId);
        const status = d.readText(row.status) as OrganizationStatus;
        let out: PurgeStarted;
        if (status === 'active') {
          await tx.query(`UPDATE ${t('organizations')} SET status = 'purging' WHERE org_id = $1`, [orgId]);
          out = { started: true, status: 'purging' };
        } else out = { started: false, status };
        await deleteIntentIn(tx, orgId, '');
        return out;
      }, { label: 'markOrganization' });
    },
    writePurgeMark(orgId) {
      return engine.transaction(async (tx): Promise<ExactTime> => {
        // The row (lock-first on MySQL/MariaDB) created with the mark; an existing one gets a mark strictly later than its
        // last: the store's clock, or one millisecond past the last mark when the clock has not passed it (two purges
        // inside one tick of a millisecond store, or a clock that stepped back).
        const won = await firstWinsInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: newOrgValues(tx, { purged_at: STORE_NOW }) });
        if (won === 'existed') {
          const later = d.plusMs('purged_at', '1');
          await tx.query(`UPDATE ${t('organizations')} SET purged_at = CASE WHEN purged_at IS NOT NULL AND ${later} > ${d.storeNow} THEN ${later} ELSE ${d.storeNow} END WHERE org_id = $1`, [orgId]);
        }
        return (await readOrgIn(tx, orgId))!.purgedAt!;
      }, { label: 'purgeMark' });
    },
    readOwnerMarks: (orgId, subjectId) => engine.transaction((tx) => readOwnerMarksIn(tx, orgId, subjectId, false), { label: 'readOwnerMarks' }),
    async setBudget(orgId, usdNano, tokens) {
      await engine.transaction(async (tx) => {
        const values = { budget_usd_limit: usdNano === null ? null : d.bindMoney(nanoToMoney(usdNano)), budget_token_limit: tokens === null ? null : d.bindInt(tokens) };
        const won = await firstWinsInsert(tx, { table: 'org_settings', key: { org_id: orgId }, values });
        if (won === 'existed') await tx.query(`UPDATE ${t('org_settings')} SET budget_usd_limit = $1, budget_token_limit = $2 WHERE org_id = $3`, [values.budget_usd_limit, values.budget_token_limit, orgId]);
      }, { label: 'setBudget' });
    },
    async setDefaultBudget(text) {
      await engine.transaction(async (tx) => {
        const won = await firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: DEFAULT_BUDGET_FACT }, values: { value: text, value_number: null, updated_at: STORE_NOW } });
        if (won === 'existed') await tx.query(`UPDATE ${t('store_facts')} SET ${d.id('value')} = $1, value_number = NULL, updated_at = ${d.storeNow} WHERE fact_key = $2`, [text, DEFAULT_BUDGET_FACT]);
      }, { label: 'setBudget' });
    },
    async readOwnBudget(orgId): Promise<BudgetLimit | undefined> {
      const r = await engine.query(`SELECT budget_usd_limit, budget_token_limit FROM ${t('org_settings')} WHERE org_id = $1`, [orgId]);
      const row = r.rows[0];
      return row ? budgetOf(d.readMoney(row.budget_usd_limit), d.readBigInt(row.budget_token_limit)) : undefined;
    },
    async readDefaultBudget() {
      const r = await engine.query(`SELECT ${d.id('value')} FROM ${t('store_facts')} WHERE fact_key = $1`, [DEFAULT_BUDGET_FACT]);
      return r.rows[0] ? d.readText(r.rows[0].value) : undefined;
    },
    writeTombstone: (orgId, w) => engine.transaction((tx) => writeTombstoneIn(tx, keys, orgId, w), { label: 'writeTombstone' }),
    checkTombstone(orgId, id) {
      return engine.transaction(async (tx) => {
        // The flag from the organization's row, a plain read where the caller reads no mark; the root scope has none.
        let adopted = false;
        if (orgId !== '') {
          const r = await tx.query(`SELECT adopted_root FROM ${t('organizations')} WHERE org_id = $1`, [orgId]);
          adopted = r.rows[0] ? d.readBool(r.rows[0].adopted_root)! : false;
        }
        return tombstoneCheckIn(tx, keys, orgId, id, adopted);
      }, { label: 'checkTombstone' });
    },
    async readTombstoneRows(orgId, runId) {
      const list = inList(d, runDigestsOf(keys, orgId, runId), 2);
      const r = await engine.query(`SELECT ${tombColumns(d)} FROM ${t('run_tombstones')} WHERE org_id = $1 AND run_digest IN (${list.text})`, [orgId, ...list.params]);
      return r.rows.map((x) => hitOf(d, x));
    },
    appendRecord(orgId, rec: RecordRow) {
      return engine.transaction((tx) => firstWinsInsert(tx, {
        table: 'ext_records',
        key: { org_id: orgId, namespace: rec.namespace, record_key: rec.key },
        values: { ...labelValues(rec.labels), value: rec.text, rev: d.bindInt(1), created_at: STORE_NOW, updated_at: STORE_NOW },
      }), { label: 'appendRecord' });
    },
    putRecord(orgId, rec: RecordRow) {
      return engine.transaction(async (tx) => {
        const key = { org_id: orgId, namespace: rec.namespace, record_key: rec.key };
        const l = labelValues(rec.labels);
        const won = await firstWinsInsert(tx, { table: 'ext_records', key, values: { ...l, value: rec.text, rev: d.bindInt(1), created_at: STORE_NOW, updated_at: STORE_NOW } });
        if (won === 'inserted') return 1;
        // A put replaces the record; a label it does not give stays (so a person's erasure still reaches the row).
        await tx.query(
          `UPDATE ${t('ext_records')} SET ${d.id('value')} = $1, rev = rev + 1, updated_at = ${d.storeNow}, subject_id = COALESCE($2, subject_id), `
          + `thread_id = COALESCE($3, thread_id), run_id = COALESCE($4, run_id), family_root_id = COALESCE($5, family_root_id) WHERE org_id = $6 AND namespace = $7 AND record_key = $8`,
          [rec.text, l.subject_id, l.thread_id, l.run_id, l.family_root_id, orgId, rec.namespace, rec.key],
        );
        const r = await tx.query(`SELECT rev FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key = $3`, [orgId, rec.namespace, rec.key]);
        return d.readInt(r.rows[0]!.rev)!;
      }, { label: 'putRecord' });
    },
    putRecordIfRev(orgId, rec: RecordRow, seen) {
      return engine.transaction(async (tx) => {
        const l = labelValues(rec.labels);
        tx.locks.note('ext_records', [orgId, rec.namespace, rec.key], 'exclusive');
        const u = await tx.query(
          `UPDATE ${t('ext_records')} SET ${d.id('value')} = $1, rev = rev + 1, updated_at = ${d.storeNow}, subject_id = COALESCE($2, subject_id), `
          + `thread_id = COALESCE($3, thread_id), run_id = COALESCE($4, run_id), family_root_id = COALESCE($5, family_root_id) `
          + `WHERE org_id = $6 AND namespace = $7 AND record_key = $8 AND rev = $9`,
          [rec.text, l.subject_id, l.thread_id, l.run_id, l.family_root_id, orgId, rec.namespace, rec.key, d.bindInt(seen)],
        );
        return u.rowCount === 1 ? { outcome: 'written' as const, rev: seen + 1 } : { outcome: 'stale' as const };
      }, { label: 'putRecordIfRev' });
    },
    async deleteRecord(orgId, namespace, key) {
      const r = await engine.transaction((tx) => {
        tx.locks.note('ext_records', [orgId, namespace, key], 'exclusive');
        return tx.query(`DELETE FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key = $3`, [orgId, namespace, key]);
      }, { label: 'deleteRecord' });
      return r.rowCount > 0;
    },
    async getRecord(orgId, namespace, key) {
      const r = await engine.query(`SELECT ${recColumns(d)} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key = $3`, [orgId, namespace, key]);
      return r.rows[0] ? recOf(d, r.rows[0]) : undefined;
    },
    async listRecords(orgId, namespace, keyPrefix) {
      const r = keyPrefix
        ? await engine.query(`SELECT ${recColumns(d)} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key >= $3 AND record_key < $4 ORDER BY record_key`, [orgId, namespace, keyPrefix, prefixEnd(keyPrefix)])
        : await engine.query(`SELECT ${recColumns(d)} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 ORDER BY record_key`, [orgId, namespace]);
      return r.rows.map((row) => recOf(d, row));
    },
    async listLog<T>(orgId: string, namespace: string, limit: number | undefined): Promise<StoredRecord<T>[]> {
      const lim = limit === undefined ? '' : ` LIMIT ${Math.trunc(limit)}`;
      const r = await engine.query(`SELECT ${recColumns(d)} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 ORDER BY created_at DESC, record_key DESC${lim}`, [orgId, namespace]);
      return r.rows.map((row) => recOf<T>(d, row)).reverse();
    },
    async countLog(orgId, namespace) {
      const r = await engine.query(`SELECT COUNT(*) AS n FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2`, [orgId, namespace]);
      return d.readInt(r.rows[0]!.n)!;
    },
  };
}

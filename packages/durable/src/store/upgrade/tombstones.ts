// THE RUN TOMBSTONES (plan A15, the step `legacy-tombstones`, before `legacy-runs`, whose insert reads them through
// THE TOMBSTONE CHECK; design §7d `run_tombstones`, P7-19 STATED RESIDUAL, R-HASH, D:5325): today's tombstones,
// copied AS STORED (a plain sha256 digest of the run id, `digest_alg = 'sha256'`, no `key_id`, never rehashed):
//   - `<scope>__run_swept__:<sha256>` `{ at, workKeyHash?, workScope? }` (retention's, `run-tombstone.ts:47`) → `swept`;
//   - `<scope>__run_erased__:<sha256>` `{ erased, at }` (an earlier build's erasure fence, `run-tombstone.ts` RUN_FENCE_PREFIX) → `erased`;
//   - a 0.18 `<id>:swept` key today's own `run-tombstones` step has not rewritten yet (`isLegacyTombstoneKey`) →
//     `swept` under sha256 of the id, its `at`, `workKeyHash` and `workScope` read as 0.18 wrote them.
// `<scope>` is the root's `''` or `org:<o>:`. `at` is the record's own time, else the journal row's; `expires_at`
// NULL (no 0.18 tombstone expires: they leave by `tombstoneTtlMs`); `work_key_hash` the 16-hex digest's bytes as
// stored. Of two rows of one id (an `erased` and a `swept`), the stronger stays: `erased` is written over `swept`.
// The journal is read whole, in key order, page by page (a scan by its primary key, the reader's one access path).
// Each tombstone's key is recorded as moved in its page's transaction (moved-keys.ts): its row holds it (a `swept` beside an
// `erased` of the same run is held by the stronger row, as the store keeps one per run).
import { createHash } from 'node:crypto';
import { isLegacyTombstoneKey, LEGACY_TOMBSTONE, RUN_FENCE_PREFIX, RUN_TOMBSTONE_PREFIX } from '../../run-tombstone.js';
import { mongoBytes } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { carriedTime, scopeOf } from './carry.js';
import { journalValue, legacyTableExists, readLegacyPage } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

export interface TombstonesReport {
  readonly swept: number;
  readonly erased: number;
  /** 0.18 `<id>:swept` keys (not yet rewritten by 0.18's own step), carried as `swept`. */
  readonly legacySwept: number;
}

interface Tomb { orgId: string; digest: Buffer; kind: 'swept' | 'erased'; at: number; workScope: string | null; workKeyHash: Buffer | null }

function tombOf(key: string, value: unknown, createdAt: number): Tomb | undefined {
  const { orgId, rest } = scopeOf(key);
  const v = (value !== null && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const at = typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : createdAt;
  const work = (kind: 'swept' | 'erased', digest: Buffer): Tomb => ({
    orgId, digest, kind, at,
    workScope: kind === 'swept' && typeof v.workScope === 'string' ? v.workScope : null,
    workKeyHash: kind === 'swept' && typeof v.workKeyHash === 'string' && /^[0-9a-f]+$/.test(v.workKeyHash) && v.workKeyHash.length % 2 === 0 ? Buffer.from(v.workKeyHash, 'hex') : null,
  });
  for (const [pre, kind] of [[RUN_TOMBSTONE_PREFIX, 'swept'], [RUN_FENCE_PREFIX, 'erased']] as const) {
    if (rest.startsWith(pre) && /^[0-9a-f]{64}$/.test(rest.slice(pre.length))) return work(kind, Buffer.from(rest.slice(pre.length), 'hex'));
  }
  if (isLegacyTombstoneKey(rest)) return work('swept', createHash('sha256').update(rest.slice(0, -LEGACY_TOMBSTONE.length), 'utf8').digest());
  return undefined;
}

/**
 * The step `legacy-tombstones` (see the file's head): the journal read page by page, and ONE transaction per page that
 * holds a tombstone: each of its tombstones first wins, `erased` over `swept` (in key order, as one transaction per
 * tombstone wrote them), and the page's tombstone keys are recorded as moved with them. A kill at any statement leaves
 * a page either wholly carried (rows and moved keys) or not at all; the step run again carries it then, and a page
 * carried already inserts nothing twice (first wins). One transaction per page, not per tombstone: the same rows in a
 * fraction of the round trips.
 */
export async function copyLegacyTombstones(engine: Engine): Promise<TombstonesReport> {
  const out = { swept: 0, erased: 0, legacySwept: 0 };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'run_journal', after);
    const tombs: Array<{ key: string; t: Tomb }> = [];
    for (const row of page.rows) {
      const key = String(row.key);
      const t = tombOf(key, journalValue(row), Number(row.created_at ?? 0));
      if (!t) continue;
      tombs.push({ key, t });
      if (t.kind === 'erased') out.erased++; else if (key.endsWith(LEGACY_TOMBSTONE)) out.legacySwept++; else out.swept++;
    }
    if (tombs.length) await carryPage(engine, tombs);
    after = page.next;
  } while (after !== undefined);
  return out;
}

/** One page's tombstones in one transaction (see above). */
async function carryPage(engine: Engine, tombs: ReadonlyArray<{ key: string; t: Tomb }>): Promise<void> {
  const keys = tombs.map((x) => x.key);
  if (engine.family === 'mongo') {
    await engine.transaction(async (tx) => {
      for (const { t } of tombs) {
        const k = { org_id: t.orgId, run_digest: mongoBytes(t.digest) };
        const won = await mongoInsertIfAbsent(tx, { table: 'run_tombstones', key: k, values: { kind: t.kind, digest_alg: 'sha256', key_id: null, at: carriedTime(engine, t.at), expires_at: null, work_scope: t.workScope, work_key_hash: t.workKeyHash ? mongoBytes(t.workKeyHash) : null } });
        if (won === 'existed' && t.kind === 'erased') await tx.coll('run_tombstones').updateOne(k, { $set: { kind: 'erased', work_scope: null, work_key_hash: null } }, { session: tx.session });
      }
      await recordMovedMongo(tx, keys);
    }, { label: 'upgrade.tombstones' });
    return;
  }
  await engine.transaction(async (tx) => {
    const d = tx.dialect;
    for (const { t } of tombs) {
      const won = await firstWinsInsert(tx, {
        table: 'run_tombstones', key: { org_id: t.orgId, run_digest: d.bindBytes(t.digest) },
        values: { kind: t.kind, digest_alg: 'sha256', key_id: null, at: carriedTime(engine, t.at), expires_at: null, work_scope: t.workScope, work_key_hash: t.workKeyHash ? d.bindBytes(t.workKeyHash) : null },
      });
      if (won === 'existed' && t.kind === 'erased') {
        await tx.query(`UPDATE ${d.table('run_tombstones')} SET kind = 'erased', work_scope = NULL, work_key_hash = NULL WHERE org_id = $1 AND run_digest = $2`, [t.orgId, d.bindBytes(t.digest)]);
      }
    }
    await recordMovedSql(tx, keys);
  }, { label: 'upgrade.tombstones' });
}

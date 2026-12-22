// The owners domain's test fixture: the few rows no A2 operation writes, written the same way on every store (the
// dialect layer's statements on SQL, the driver on MongoDB), never through a SQLite-only helper:
//   - a PLAIN-digest run tombstone, as only the upgrade writes it (A15: a 0.18 row copied as stored);
//   - an organization moved to `purged`, as only the purge's last step does (A13);
//   - an intent aged past THE INTENT'S LIFE, as a writer that died leaves it.
// And a row count per table, for "one row".
import { createHash } from 'node:crypto';
import { describe } from 'vitest';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { mongoBytes, type MongoEngine } from '../../../src/store/mongo-engine.js';
import { LEGS, legIt, type Leg } from '../harness.js';

const sql = (s: Store): SqlEngine | undefined => { const e = engineOf(s); return e.family === 'sql' ? e : undefined; };
const mongo = (s: Store): MongoEngine => engineOf(s) as MongoEngine;

/** The rows of `table` with these key values. */
export async function countRows(s: Store, table: string, where: Record<string, unknown>): Promise<number> {
  const e = sql(s);
  if (!e) return mongo(s).coll(table).countDocuments(where);
  const cols = Object.keys(where);
  const r = await e.query(`SELECT COUNT(*) AS n FROM ${e.dialect.table(table)} WHERE ${cols.map((c, i) => `${e.dialect.id(c)} = $${i + 1}`).join(' AND ') || '1 = 1'}`,
    Object.values(where).map((v) => (Buffer.isBuffer(v) ? e.dialect.bindBytes(v) : v)));
  return e.dialect.readInt(r.rows[0]!.n)!;
}

/** A 0.18 run tombstone (plain sha256 of the id, `digest_alg = 'sha256'`, no key id), as the upgrade copies one. */
export async function seedPlainTombstone(s: Store, orgId: string, runId: string, kind: 'swept' | 'erased' = 'swept'): Promise<Buffer> {
  const digest = createHash('sha256').update(runId).digest();
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('run_tombstones').updateOne({ org_id: orgId, run_digest: mongoBytes(digest) },
      [{ $set: { org_id: orgId, run_digest: { $literal: mongoBytes(digest) }, kind, digest_alg: 'sha256', key_id: null, at: '$$NOW', expires_at: null, work_scope: null, work_key_hash: null } }], { upsert: true });
    return digest;
  }
  const d = e.dialect;
  await e.query(`INSERT INTO ${d.table('run_tombstones')} (org_id, run_digest, kind, digest_alg, key_id, ${d.id('at')}) VALUES ($1, $2, $3, 'sha256', NULL, ${d.storeNow})`, [orgId, d.bindBytes(digest), kind]);
  return digest;
}

/** The purge's last step's status (A13): `purged`, `purged_at` now, `label` and `registered_at` cleared. */
export async function markPurged(s: Store, orgId: string): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('organizations').updateOne({ org_id: orgId }, [{ $set: { status: 'purged', purged_at: '$$NOW', label: null, registered_at: null } }]);
    return;
  }
  await e.query(`UPDATE ${e.dialect.table('organizations')} SET status = 'purged', purged_at = ${e.dialect.storeNow}, label = NULL, registered_at = NULL WHERE org_id = $1`, [orgId]);
}

/** An intent older than its life (a writer that died after writing it). */
export async function ageIntent(s: Store, orgId: string, subjectId: string, byMs = 300_000): Promise<void> {
  const e = sql(s);
  if (!e) {
    await mongo(s).coll('mark_intents').updateOne({ org_id: orgId, subject_id: subjectId }, [{ $set: { set_at: { $subtract: ['$$NOW', byMs] } } }]);
    return;
  }
  await e.query(`UPDATE ${e.dialect.table('mark_intents')} SET set_at = ${e.dialect.plusMs(e.dialect.storeNow, String(-byMs))} WHERE org_id = $1 AND subject_id = $2`, [orgId, subjectId]);
}

/** One `describe` per leg, the leg's tests named by it (skipped visibly where its server is not configured). */
export function eachLeg(title: string, body: (leg: Leg, it: (name: string, fn: () => Promise<void>, timeoutMs?: number) => void) => void): void {
  for (const leg of LEGS) describe(`${title} on ${leg.name}`, () => body(leg, (name, fn, timeoutMs) => legIt(leg, name, fn, false, timeoutMs)));
}

/** A short pause, so two writes on SQLite (millisecond times) get two times. */
export const tick = (ms = 3) => new Promise<void>((r) => setTimeout(r, ms));

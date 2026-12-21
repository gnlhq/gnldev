// The system domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer. Every
// statement's organization is the one ops.ts resolved from the caller's bound port. Locks are noted in the lock record
// where the code takes them; a parent is locked before its child (R13: `suggestions` before `suggestion_evidence`,
// `runs` before `run_changes`).
import type { KeyRing } from '../keys.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, displayMillis } from '../time.js';
import { prefixEnd } from '../schema/types.js';
import { recordRunChangeIn } from '../admission/sql.js';
import { atMs } from '../steps/sql.js';
import { sha256 } from './rules.js';
import type { AuditRow, AuditRowRead, EvidenceRow, EvidenceRowRead, SuggestionFull, SuggestionRow, SystemImpl } from './ops.js';
import type { PinOutcome, SuggestionMemo } from './types.js';

type Q = Pick<SqlTx, 'dialect' | 'query'>;
const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
/** A whole-number parameter of milliseconds inside an expression (Postgres types a bare parameter as text there). */
const msParam = (d: SqlDialect, p: string) => (d.name === 'postgres' ? `CAST(${p} AS bigint)` : p);
const inList = (from: number, n: number) => Array.from({ length: n }, (_, k) => `$${from + k}`).join(', ');

// ── the audit trail ──────────────────────────────────────────────────────────────────────────────

const auditCols = (d: SqlDialect) => ['org_id', 'audit_id', `${d.exactTimeRead(d.id('at'))} AS ${d.id('at')}`, 'actor', d.id('action'), 'target_kind', 'target_id', 'reason', 'acting_as', 'subject_id', 'detail'].join(', ');

function auditOf(d: SqlDialect, r: Row): AuditRowRead {
  return {
    orgId: d.readText(r.org_id)!, auditId: d.readText(r.audit_id)!, at: d.readTime(r.at)!, actor: d.readText(r.actor)!, action: d.readText(r.action)!,
    targetKind: d.readText(r.target_kind)!, targetId: d.readText(r.target_id)!, reason: d.readText(r.reason), actingAs: d.readText(r.acting_as),
    subjectId: d.readText(r.subject_id), detail: d.readText(r.detail),
  };
}

/** The audit line's insert, in the caller's transaction (the re-pin's, or its own). */
export async function insertAuditIn(tx: Q, orgId: string, a: AuditRow): Promise<void> {
  const d = tx.dialect;
  await tx.query(
    `INSERT INTO ${d.table('audit_log')} (org_id, audit_id, ${d.id('at')}, actor, ${d.id('action')}, target_kind, target_id, reason, acting_as, subject_id, detail) `
    + `VALUES ($1, $2, ${d.storeNow}, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [orgId, a.auditId, a.actor, a.action, a.targetKind, a.targetId, a.reason, a.actingAs, a.subjectId, a.detail],
  );
}

// ── suggestions ──────────────────────────────────────────────────────────────────────────────────

const suggCols = (d: SqlDialect) => ['sugg_id', d.id('scope'), 'owner_subject_id', d.id('status'), d.id('rule'), 'mechanism', d.id('vector'), 'embed_model_id',
  `${d.exactTimeRead('created_at')} AS created_at`, `${d.exactTimeRead('decided_at')} AS decided_at`, 'decided_by'].join(', ');
const evCols = (d: SqlDialect) => ['sugg_id', 'evidence_id', 'run_id', 'source_suggestion_id', 'subject_id', 'thread_id', 'tainted', `${d.exactTimeRead('added_at')} AS added_at`].join(', ');

function suggOf(d: SqlDialect, r: Row): SuggestionRow {
  return {
    suggId: d.readText(r.sugg_id)!, scope: d.readText(r.scope) as 'personal' | 'org', ownerSubjectId: d.readText(r.owner_subject_id),
    status: d.readText(r.status) as SuggestionRow['status'], rule: d.readText(r.rule)!, mechanism: d.readText(r.mechanism)!, vector: d.readBytes(r.vector),
    embedModelId: d.readText(r.embed_model_id), createdAt: d.readTime(r.created_at)!, decidedAt: d.readTime(r.decided_at), decidedBy: d.readText(r.decided_by),
  };
}
function evOf(d: SqlDialect, r: Row): EvidenceRowRead & { suggId: string } {
  return {
    suggId: d.readText(r.sugg_id)!, evidenceId: d.readText(r.evidence_id)!, runId: d.readText(r.run_id), sourceSuggestionId: d.readText(r.source_suggestion_id),
    subjectId: d.readText(r.subject_id), threadId: d.readText(r.thread_id), tainted: d.readBool(r.tainted)!, addedAt: d.readTime(r.added_at)!,
  };
}

async function readSuggestionsIn(q: Q, orgId: string, suggId: string | undefined, f: { status?: string; scope?: string; ownerSubjectId?: string }): Promise<SuggestionFull[]> {
  const d = q.dialect;
  const where = ['org_id = $1'];
  const params: unknown[] = [orgId];
  const add = (col: string, v: string | undefined) => { if (v !== undefined) { params.push(v); where.push(`${col} = $${params.length}`); } };
  add('sugg_id', suggId); add(d.id('status'), f.status); add(d.id('scope'), f.scope); add('owner_subject_id', f.ownerSubjectId);
  const rows = (await q.query(`SELECT ${suggCols(d)} FROM ${d.table('suggestions')} WHERE ${where.join(' AND ')} ORDER BY created_at DESC, sugg_id`, params)).rows.map((r) => suggOf(d, r));
  if (!rows.length) return [];
  const ev = suggId !== undefined
    ? await q.query(`SELECT ${evCols(d)} FROM ${d.table('suggestion_evidence')} WHERE org_id = $1 AND sugg_id = $2 ORDER BY added_at, evidence_id`, [orgId, suggId])
    : await q.query(`SELECT ${evCols(d)} FROM ${d.table('suggestion_evidence')} WHERE org_id = $1 ORDER BY added_at, evidence_id`, [orgId]);
  const by = new Map<string, EvidenceRowRead[]>();
  for (const r of ev.rows) { const e = evOf(d, r); let l = by.get(e.suggId); if (!l) by.set(e.suggId, (l = [])); l.push(e); }
  return rows.map((row) => ({ row, evidence: by.get(row.suggId) ?? [] }));
}

async function insertEvidenceIn(tx: SqlTx, orgId: string, suggId: string, e: EvidenceRow): Promise<void> {
  const d = tx.dialect;
  await tx.query(
    `INSERT INTO ${d.table('suggestion_evidence')} (org_id, sugg_id, evidence_id, run_id, source_suggestion_id, subject_id, thread_id, tainted, added_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${d.storeNow})`,
    [orgId, suggId, e.evidenceId, e.runId, e.sourceSuggestionId, e.subjectId, e.threadId, d.bindBool(e.tainted)],
  );
}

/** Per suggestion ONE transaction: the row `FOR UPDATE` first, then the evidence `which` names, then the suggestion when none is left (and `keep` does not hold). */
export async function pruneSuggestionIn(tx: SqlTx, orgId: string, suggId: string, which: { sql: string; param: string } | 'all', keep: (s: SuggestionRow) => boolean): Promise<{ evidence: number; suggestions: number }> {
  const d = tx.dialect;
  const t = (s: string) => d.table(s);
  const row = await lockedRead(tx, { table: 'suggestions', key: { org_id: orgId, sugg_id: suggId }, mode: 'exclusive', columns: [suggCols(d)] });
  if (!row) return { evidence: 0, suggestions: 0 };
  const s = suggOf(d, row);
  const del = which === 'all'
    ? await tx.query(`DELETE FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND sugg_id = $2`, [orgId, suggId])
    : await tx.query(`DELETE FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND sugg_id = $2 AND ${which.sql} = $3`, [orgId, suggId, which.param]);
  const left = d.readInt((await tx.query(`SELECT COUNT(*) AS n FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND sugg_id = $2`, [orgId, suggId])).rows[0]!.n)!;
  if (which !== 'all' && (left > 0 || keep(s))) return { evidence: del.rowCount, suggestions: 0 };
  const gone = await tx.query(`DELETE FROM ${t('suggestions')} WHERE org_id = $1 AND sugg_id = $2`, [orgId, suggId]);
  return { evidence: del.rowCount, suggestions: gone.rowCount };
}

// ── the domain ───────────────────────────────────────────────────────────────────────────────────

export function sqlSystem(engine: SqlEngine, _keys: KeyRing): SystemImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const q: Q = { dialect: d, query: engine.query };
  const my = isMysql(d);

  /** An upsert's tail: `ON CONFLICT (<key>) DO UPDATE SET c = excluded.c` / `ON DUPLICATE KEY UPDATE c = VALUES(c)`. */
  const upsertTail = (key: readonly string[], cols: readonly string[]) => (my
    ? `ON DUPLICATE KEY UPDATE ${cols.map((c) => `${d.id(c)} = VALUES(${d.id(c)})`).join(', ')}`
    : `ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${cols.map((c) => `${d.id(c)} = excluded.${d.id(c)}`).join(', ')}`);

  const impl: SystemImpl = {
    async now() {
      return displayMillis(d.readTime((await engine.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS t`)).rows[0]!.t)!);
    },
    // ── the audit trail ──
    appendAudit(orgId, row, digests, anonymise) {
      return engine.transaction(async (tx) => {
        let line = row;
        if (row.subjectId !== null) {
          // A line about a person who is `erasing`, or whose erasure is done (its receipt), is written ANONYMISED (§7d).
          const s = await tx.query(`SELECT ${d.id('state')} FROM ${t('subjects')} WHERE org_id = $1 AND subject_id = $2`, [orgId, row.subjectId]);
          if (s.rows[0] && d.readText(s.rows[0].state) === 'erasing') line = anonymise(row);
          else if (!s.rows[0] && digests.length) {
            const r = await tx.query(`SELECT 1 AS found FROM ${t('erasures')} WHERE org_id = $1 AND subject_hmac IN (${inList(2, digests.length)})`, [orgId, ...digests.map((x) => d.bindBytes(x))]);
            if (r.rows[0]) line = anonymise(row);
          }
        }
        await insertAuditIn(tx, orgId, line);
      }, { label: 'appendAudit' });
    },
    async auditOrgIds() {
      const r = await engine.query(`SELECT DISTINCT org_id FROM ${t('audit_log')} ORDER BY org_id`);
      return r.rows.map((x) => d.readText(x.org_id)!);
    },
    async readAuditWindow(orgId, scan, after) {
      const cut = after ? ` AND ${d.id('at')} > ${d.exactTimeBind('$2')}` : '';
      const r = await engine.query(`SELECT ${auditCols(d)} FROM ${t('audit_log')} WHERE org_id = $1${cut} ORDER BY ${d.id('at')} DESC, audit_id DESC LIMIT ${Math.trunc(scan)}`, after ? [orgId, d.bindTime(after)] : [orgId]);
      return r.rows.map((x) => auditOf(d, x));
    },
    async countAudit(orgId, after) {
      const r = orgId === undefined
        ? await engine.query(`SELECT COUNT(*) AS n FROM ${t('audit_log')}`)
        : await engine.query(`SELECT COUNT(*) AS n FROM ${t('audit_log')} WHERE org_id = $1${after ? ` AND ${d.id('at')} > ${d.exactTimeBind('$2')}` : ''}`, after ? [orgId, d.bindTime(after)] : [orgId]);
      return d.readInt(r.rows[0]!.n)!;
    },
    async purgedAt(orgId) {
      const r = await engine.query(`SELECT ${d.exactTimeRead('purged_at')} AS purged_at FROM ${t('organizations')} WHERE org_id = $1`, [orgId]);
      return r.rows[0] ? d.readTime(r.rows[0].purged_at) ?? undefined : undefined;
    },
    sweepAuditBatch(orgId, olderThanMs, nowMs, limit) {
      return engine.transaction(async (tx) => {
        const base = nowMs === undefined ? d.storeNow : atMs(d, '$3');
        const cutoff = d.plusMs(base, `-${msParam(d, '$2')}`);
        const params = nowMs === undefined ? [orgId, olderThanMs] : [orgId, olderThanMs, Math.trunc(nowMs)];
        const pick = `SELECT audit_id FROM ${t('audit_log')} WHERE org_id = $1 AND ${d.id('at')} <= ${cutoff} ORDER BY ${d.id('at')}, audit_id LIMIT ${limit}`;
        if (!my) {
          const r = await tx.query(`DELETE FROM ${t('audit_log')} WHERE org_id = $1 AND audit_id IN (${pick}) RETURNING ${auditCols(d)}`, params);
          return r.rows.map((x) => auditOf(d, x));
        }
        // MySQL/MariaDB: no LIMIT in an IN subquery; the batch's rows are selected first under the same condition.
        const rows = (await tx.query(`SELECT ${auditCols(d)} FROM ${t('audit_log')} WHERE org_id = $1 AND ${d.id('at')} <= ${cutoff} ORDER BY ${d.id('at')}, audit_id LIMIT ${limit} FOR UPDATE`, params)).rows.map((x) => auditOf(d, x));
        if (rows.length) await tx.query(`DELETE FROM ${t('audit_log')} WHERE org_id = $1 AND audit_id IN (${inList(2, rows.length)})`, [orgId, ...rows.map((x) => x.auditId)]);
        return rows;
      }, { label: 'sweepAuditBatch' });
    },
    // ── the sweep over ext_records ──
    async scanExt(orgId, namespace, afterKey, limit) {
      const r = afterKey === undefined
        ? await engine.query(`SELECT record_key, ${d.id('value')} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 ORDER BY record_key LIMIT ${limit}`, [orgId, namespace])
        : await engine.query(`SELECT record_key, ${d.id('value')} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key > $3 ORDER BY record_key LIMIT ${limit}`, [orgId, namespace, afterKey]);
      return r.rows.map((x) => ({ key: d.readText(x.record_key)!, text: d.readText(x.value)! }));
    },
    async deleteExt(orgId, namespace, keys) {
      if (!keys.length) return 0;
      return engine.transaction(async (tx) => {
        for (const k of keys) tx.locks.note('ext_records', [orgId, namespace, k], 'exclusive');
        const r = await tx.query(`DELETE FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key IN (${inList(3, keys.length)})`, [orgId, namespace, ...keys]);
        return r.rowCount;
      }, { label: 'deleteExt' });
    },
    async runExists(orgId, runId) {
      const r = await engine.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      return r.rows.length > 0;
    },
    // ── counters ──
    addCounters(orgId, namespace, key, entries, subjectId) {
      return engine.transaction(async (tx) => {
        const kh = sha256(key);
        const params: unknown[] = [orgId, namespace, d.bindBytes(kh), key, subjectId];
        const values: string[] = [];
        const hashes: Buffer[] = [];
        for (const e of entries) {
          const fh = sha256(e.field);
          hashes.push(fh);
          tx.locks.note('counters', [orgId, namespace, kh, fh], 'exclusive');
          params.push(d.bindBytes(fh), e.field, e.delta);
          const n = params.length;
          values.push(`($1, $2, $3, $${n - 2}, $4, $${n - 1}, $${n}, ${d.storeNow}, $5)`);
        }
        const cols = '(org_id, namespace, key_hash, field_hash, counter_key, field, value, updated_at, subject_id)';
        const out: Record<string, number> = {};
        if (!my) {
          const r = await tx.query(
            `INSERT INTO ${t('counters')} ${cols} VALUES ${values.join(', ')} ON CONFLICT (org_id, namespace, key_hash, field_hash) `
            + `DO UPDATE SET ${d.id('value')} = ${t('counters')}.${d.id('value')} + excluded.${d.id('value')}, updated_at = excluded.updated_at RETURNING field, ${d.id('value')}`,
            params,
          );
          for (const x of r.rows) out[d.readText(x.field)!] = Number(x.value);
          return out;
        }
        await tx.query(`INSERT INTO ${t('counters')} ${cols} VALUES ${values.join(', ')} ON DUPLICATE KEY UPDATE \`value\` = \`value\` + VALUES(\`value\`), updated_at = VALUES(updated_at)`, params);
        const r = await tx.query(`SELECT field, \`value\` FROM ${t('counters')} WHERE org_id = $1 AND namespace = $2 AND key_hash = $3 AND field_hash IN (${inList(4, hashes.length)})`, [orgId, namespace, d.bindBytes(kh), ...hashes.map((h) => d.bindBytes(h))]);
        for (const x of r.rows) out[d.readText(x.field)!] = Number(x.value);
        return out;
      }, { label: 'addCounters' });
    },
    async readCounters(orgId, namespace, key) {
      const r = await engine.query(`SELECT counter_key, field, ${d.id('value')} FROM ${t('counters')} WHERE org_id = $1 AND namespace = $2 AND key_hash = $3`, [orgId, namespace, d.bindBytes(sha256(key))]);
      // THE FULL KEY IS COMPARED: a row of another key under the same digest is dropped.
      return r.rows.filter((x) => d.readText(x.counter_key) === key).map((x) => ({ field: d.readText(x.field)!, value: Number(x.value) }));
    },
    async runOwner(orgId, runId) {
      const r = await engine.query(`SELECT owner_kind, subject_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      return x ? { orgId, ownerKind: d.readText(x.owner_kind)!, subjectId: d.readText(x.subject_id) } : undefined;
    },
    // ── MCP pins ──
    pin(orgId, server, tool, full) {
      return engine.transaction(async (tx): Promise<PinOutcome> => {
        const key = { org_id: orgId, server, tool };
        const won = await firstWinsInsert(tx, { table: 'mcp_pins', key, values: { description_hash: d.bindBytes(full), hash_len: d.bindInt(64), unparsed_key: null } });
        if (won === 'inserted') return { outcome: 'pinned' };
        const r = (await tx.query(`SELECT description_hash, hash_len, unparsed_key FROM ${t('mcp_pins')} WHERE org_id = $1 AND server = $2 AND tool = $3`, [orgId, server, tool])).rows[0]!;
        if (d.readText(r.unparsed_key) !== null) return { outcome: 'unparsed' };
        const standing = d.readBytes(r.description_hash)!;
        if (d.readInt(r.hash_len) === 64) return standing.equals(full) ? { outcome: 'match', widened: false } : { outcome: 'changed', pinned: standing.toString('hex').slice(0, 16) };
        // An old 16-hex pin (P9-11): the same description widens it, by a conditional update on the old value.
        if (!standing.equals(full.subarray(0, 8))) return { outcome: 'changed', pinned: standing.toString('hex') };
        const u = await tx.query(`UPDATE ${t('mcp_pins')} SET description_hash = $1, hash_len = 64 WHERE org_id = $2 AND server = $3 AND tool = $4 AND description_hash = $5 AND hash_len = 16`, [d.bindBytes(full), orgId, server, tool, d.bindBytes(standing)]);
        return { outcome: 'match', widened: u.rowCount === 1 };
      }, { label: 'pin' });
    },
    repin(orgId, server, tool, shown, next, audit) {
      return engine.transaction(async (tx) => {
        const row = await lockedRead(tx, { table: 'mcp_pins', key: { org_id: orgId, server, tool }, mode: 'exclusive', columns: ['description_hash', 'hash_len', 'unparsed_key'] });
        if (!row) return 'absent' as const;
        const standing = d.readBytes(row.description_hash)!;
        if (standing.equals(next) && d.readText(row.unparsed_key) === null) return 'same' as const;
        if (!standing.equals(shown)) return 'stale' as const;
        const u = await tx.query(`UPDATE ${t('mcp_pins')} SET description_hash = $1, hash_len = 64, unparsed_key = NULL WHERE org_id = $2 AND server = $3 AND tool = $4 AND description_hash = $5`, [d.bindBytes(next), orgId, server, tool, d.bindBytes(shown)]);
        if (u.rowCount !== 1) return 'stale' as const;
        await insertAuditIn(tx, orgId, audit);
        return 'repinned' as const;
      }, { label: 'repin' });
    },
    // ── cache ──
    async cacheSet(orgId, key, value, ttlMs) {
      const exp = ttlMs === null ? 'NULL' : d.plusMs(d.storeNow, msParam(d, '$4'));
      await engine.query(
        `INSERT INTO ${t('cache')} (org_id, cache_key, ${d.id('value')}, expires_at) VALUES ($1, $2, $3, ${exp}) ${upsertTail(['org_id', 'cache_key'], ['value', 'expires_at'])}`,
        ttlMs === null ? [orgId, key, value] : [orgId, key, value, ttlMs],
      );
    },
    async cacheGet(orgId, key) {
      const r = await engine.query(`SELECT ${d.id('value')} FROM ${t('cache')} WHERE org_id = $1 AND cache_key = $2 AND (expires_at IS NULL OR expires_at > ${d.storeNow})`, [orgId, key]);
      return r.rows[0] ? d.readText(r.rows[0].value)! : undefined;
    },
    async cacheDelete(orgId, key) {
      return (await engine.query(`DELETE FROM ${t('cache')} WHERE org_id = $1 AND cache_key = $2`, [orgId, key])).rowCount > 0;
    },
    async cacheDeletePrefix(orgId, prefix) {
      return (await engine.query(`DELETE FROM ${t('cache')} WHERE org_id = $1 AND cache_key >= $2 AND cache_key < $3`, [orgId, prefix, prefixEnd(prefix)])).rowCount;
    },
    async cacheSweep(orgId, batch) {
      const orgs = orgId !== undefined ? [orgId] : (await engine.query(`SELECT DISTINCT org_id FROM ${t('cache')} WHERE expires_at IS NOT NULL`)).rows.map((x) => d.readText(x.org_id)!);
      let n = 0;
      for (const o of orgs) {
        for (;;) {
          const r = await engine.transaction((tx) => (my
            ? tx.query(`DELETE FROM ${t('cache')} WHERE org_id = $1 AND expires_at <= ${d.storeNow} ORDER BY expires_at LIMIT ${batch}`, [o])
            : tx.query(`DELETE FROM ${t('cache')} WHERE org_id = $1 AND cache_key IN (SELECT cache_key FROM ${t('cache')} WHERE org_id = $1 AND expires_at <= ${d.storeNow} ORDER BY expires_at LIMIT ${batch})`, [o])), { label: 'cacheSweep' });
          n += r.rowCount;
          if (r.rowCount < batch) break;
        }
      }
      return n;
    },
    // ── person records ──
    async personPut(orgId, r) {
      await engine.query(
        `INSERT INTO ${t('person_records')} (org_id, subject_id, namespace, record_key, ${d.id('value')}) VALUES ($1, $2, $3, $4, $5) ${upsertTail(['org_id', 'subject_id', 'namespace', 'record_key'], ['value'])}`,
        [orgId, r.subjectId, r.namespace, r.key, r.value],
      );
    },
    async personGet(orgId, subjectId, namespace, key) {
      const r = await engine.query(`SELECT ${d.id('value')} FROM ${t('person_records')} WHERE org_id = $1 AND subject_id = $2 AND namespace = $3 AND record_key = $4`, [orgId, subjectId, namespace, key]);
      return r.rows[0] ? d.readText(r.rows[0].value)! : undefined;
    },
    async personDelete(orgId, subjectId, namespace, key) {
      return (await engine.query(`DELETE FROM ${t('person_records')} WHERE org_id = $1 AND subject_id = $2 AND namespace = $3 AND record_key = $4`, [orgId, subjectId, namespace, key])).rowCount > 0;
    },
    async personDeleteAll(orgId, subjectId, namespace) {
      return (await engine.query(`DELETE FROM ${t('person_records')} WHERE org_id = $1 AND subject_id = $2 AND namespace = $3`, [orgId, subjectId, namespace])).rowCount;
    },
    async personList(orgId, namespace, keyPrefix) {
      const cols = `subject_id, namespace, record_key, ${d.id('value')}`;
      const r = keyPrefix
        ? await engine.query(`SELECT ${cols} FROM ${t('person_records')} WHERE org_id = $1 AND namespace = $2 AND record_key >= $3 AND record_key < $4 ORDER BY record_key, subject_id`, [orgId, namespace, keyPrefix, prefixEnd(keyPrefix)])
        : await engine.query(`SELECT ${cols} FROM ${t('person_records')} WHERE org_id = $1 AND namespace = $2 ORDER BY record_key, subject_id`, [orgId, namespace]);
      return r.rows.map((x) => ({ subjectId: d.readText(x.subject_id)!, namespace: d.readText(x.namespace)!, key: d.readText(x.record_key)!, value: d.readText(x.value)! }));
    },
    // ── whole records ──
    async extGet(orgId, namespace, key) {
      const r = await engine.query(`SELECT ${d.id('value')} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key = $3`, [orgId, namespace, key]);
      return r.rows[0] ? d.readText(r.rows[0].value)! : undefined;
    },
    async extList(orgId, namespace, keyPrefix) {
      const r = keyPrefix
        ? await engine.query(`SELECT record_key, ${d.id('value')} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 AND record_key >= $3 AND record_key < $4 ORDER BY record_key`, [orgId, namespace, keyPrefix, prefixEnd(keyPrefix)])
        : await engine.query(`SELECT record_key, ${d.id('value')} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = $2 ORDER BY record_key`, [orgId, namespace]);
      return r.rows.map((x) => ({ key: d.readText(x.record_key)!, text: d.readText(x.value)! }));
    },
    // ── suggestions ──
    suggInsert(orgId, row, first) {
      return engine.transaction(async (tx) => {
        const won = await firstWinsInsert(tx, {
          table: 'suggestions', key: { org_id: orgId, sugg_id: row.suggId },
          values: {
            scope: row.scope, owner_subject_id: row.ownerSubjectId, type: 'memory-lesson', status: 'pending', rule: row.rule, mechanism: row.mechanism,
            vector: row.vector === null ? null : d.bindBytes(row.vector), embed_model_id: row.embedModelId, created_at: STORE_NOW, decided_at: null, decided_by: null,
          },
        });
        if (won === 'inserted' && first) await insertEvidenceIn(tx, orgId, row.suggId, first);
        return won;
      }, { label: 'suggInsert' });
    },
    suggRead: (orgId, suggId, f) => readSuggestionsIn(q, orgId, suggId, f),
    suggDecide(orgId, suggId, status, by, birth) {
      return engine.transaction(async (tx) => {
        const key = { org_id: orgId, sugg_id: suggId };
        // THE FIRST DECISION WINS (P9-6): MySQL/MariaDB lock the row first and never read a row count of the update alone.
        if (my) { if (!(await lockedRead(tx, { table: 'suggestions', key, mode: 'exclusive', columns: ['sugg_id'] }))) return undefined; } else tx.locks.note('suggestions', [orgId, suggId], 'exclusive');
        const u = await tx.query(`UPDATE ${t('suggestions')} SET ${d.id('status')} = $1, decided_by = $2, decided_at = ${d.storeNow} WHERE org_id = $3 AND sugg_id = $4 AND ${d.id('status')} = 'pending'`, [status, by, orgId, suggId]);
        const [s] = await readSuggestionsIn(tx, orgId, suggId, {});
        if (!s) return undefined;
        const b = birth(s);
        if (b) {
          if (b.subjectId !== null) await firstWinsInsert(tx, { table: 'person_records', key: { org_id: orgId, subject_id: b.subjectId, namespace: 'lesson', record_key: b.suggId }, values: { value: b.text } });
          else await firstWinsInsert(tx, { table: 'ext_records', key: { org_id: orgId, namespace: 'lesson', record_key: b.suggId }, values: { subject_id: null, thread_id: null, run_id: null, family_root_id: null, value: b.text, rev: d.bindInt(1), created_at: STORE_NOW, updated_at: STORE_NOW } });
        }
        return { status: s.row.status as 'approved' | 'rejected', alreadyDecided: u.rowCount === 0 };
      }, { label: 'suggDecide' });
    },
    evidenceAdd(orgId, suggId, ev) {
      return engine.transaction(async (tx) => {
        if (!(await lockedRead(tx, { table: 'suggestions', key: { org_id: orgId, sugg_id: suggId }, mode: 'shared', columns: ['sugg_id'] }))) return 'absent' as const;
        const col = ev.runId !== null ? 'run_id' : 'source_suggestion_id';
        const val = ev.runId ?? ev.sourceSuggestionId!;
        tx.locks.note('suggestion_evidence', [orgId, suggId, val], 'exclusive');
        if (my) {
          const found = await tx.query(`SELECT 1 AS found FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND sugg_id = $2 AND ${col} = $3 FOR UPDATE`, [orgId, suggId, val]);
          if (found.rows.length) return 'already' as const;
          await insertEvidenceIn(tx, orgId, suggId, ev);
          return 'added' as const;
        }
        const r = await tx.query(
          `INSERT INTO ${t('suggestion_evidence')} (org_id, sugg_id, evidence_id, run_id, source_suggestion_id, subject_id, thread_id, tainted, added_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${d.storeNow}) ON CONFLICT DO NOTHING`,
          [orgId, suggId, ev.evidenceId, ev.runId, ev.sourceSuggestionId, ev.subjectId, ev.threadId, d.bindBool(ev.tainted)],
        );
        return r.rowCount === 1 ? 'added' as const : 'already' as const;
      }, { label: 'evidenceAdd' });
    },
    async suggEraseSubject(orgId, subjectId) {
      const ids = new Set<string>();
      for (const x of (await engine.query(`SELECT DISTINCT sugg_id FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND subject_id = $2`, [orgId, subjectId])).rows) ids.add(d.readText(x.sugg_id)!);
      const own = new Set<string>();
      for (const x of (await engine.query(`SELECT sugg_id FROM ${t('suggestions')} WHERE org_id = $1 AND owner_subject_id = $2`, [orgId, subjectId])).rows) { const id = d.readText(x.sugg_id)!; ids.add(id); own.add(id); }
      const out = { evidence: 0, suggestions: 0, blanked: 0 };
      for (const id of [...ids].sort()) {
        const r = await engine.transaction((tx) => pruneSuggestionIn(tx, orgId, id, own.has(id) ? 'all' : { sql: 'subject_id', param: subjectId }, () => false), { label: 'suggEraseSubject' });
        out.evidence += r.evidence; out.suggestions += r.suggestions;
      }
      out.blanked = (await engine.transaction((tx) => tx.query(`UPDATE ${t('suggestions')} SET decided_by = NULL WHERE org_id = $1 AND decided_by = $2`, [orgId, subjectId]), { label: 'suggBlankDecider' })).rowCount;
      return out;
    },
    async suggPurgeThread(orgId, threadId) {
      const ids = (await engine.query(`SELECT DISTINCT sugg_id FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND thread_id = $2`, [orgId, threadId])).rows.map((x) => d.readText(x.sugg_id)!).sort();
      const out = { evidence: 0, suggestions: 0 };
      for (const id of ids) {
        // Only a PENDING suggestion goes with its last evidence; a decided one stays as the decision record (P9-23).
        const r = await engine.transaction((tx) => pruneSuggestionIn(tx, orgId, id, { sql: 'thread_id', param: threadId }, (s) => s.status !== 'pending'), { label: 'suggPurgeThread' });
        out.evidence += r.evidence; out.suggestions += r.suggestions;
      }
      return out;
    },
    lessonsEraseSubject(orgId, subjectId) {
      return engine.transaction(async (tx) => {
        const lessons = (await tx.query(`DELETE FROM ${t('person_records')} WHERE org_id = $1 AND subject_id = $2 AND namespace = 'lesson'`, [orgId, subjectId])).rowCount;
        // Her lessons' counters carry her id (PL78b); a developer's counter (`user`) carries no person and is not reached.
        const counters = (await tx.query(`DELETE FROM ${t('counters')} WHERE org_id = $1 AND subject_id = $2 AND namespace = 'suggstats'`, [orgId, subjectId])).rowCount;
        return { lessons, counters };
      }, { label: 'lessonsEraseSubject' });
    },
    async lessonRows(orgId, subjectId) {
      const out: Array<{ key: string; text: string }> = [];
      if (subjectId !== undefined) {
        const r = await engine.query(`SELECT record_key, ${d.id('value')} FROM ${t('person_records')} WHERE org_id = $1 AND subject_id = $2 AND namespace = 'lesson' ORDER BY record_key`, [orgId, subjectId]);
        for (const x of r.rows) out.push({ key: `lesson:res:${subjectId}:${d.readText(x.record_key)}`, text: d.readText(x.value)! });
      }
      const r = await engine.query(`SELECT record_key, ${d.id('value')} FROM ${t('ext_records')} WHERE org_id = $1 AND namespace = 'lesson' ORDER BY record_key`, [orgId]);
      for (const x of r.rows) out.push({ key: `lesson:org:${d.readText(x.record_key)}`, text: d.readText(x.value)! });
      return out;
    },
    // ── the freeze and the memo ──
    async readFrozen(orgId, runId) {
      const r = await engine.query(`SELECT ${d.jsonRead('lessons')} FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const v = r.rows[0] ? d.readText(r.rows[0].lessons) : null;
      return v === null ? undefined : v;
    },
    writeFrozen(orgId, runId, text) {
      return engine.transaction(async (tx) => {
        // NOT A BIRTH (PL57b): no id gate, no tombstone, no `runs` row; the row inserted with `lessons` and `created_at` when absent.
        const won = await firstWinsInsert(tx, { table: 'run_details', key: { org_id: orgId, run_id: runId }, values: { lessons: text, created_at: STORE_NOW } });
        if (won === 'inserted') return { won: true, text };
        if (d.firstWins === 'on-conflict') tx.locks.note('run_details', [orgId, runId], 'exclusive');
        const u = await tx.query(`UPDATE ${t('run_details')} SET lessons = $1 WHERE org_id = $2 AND run_id = $3 AND lessons IS NULL`, [text, orgId, runId]);
        if (u.rowCount === 1) return { won: true, text };
        const r = await tx.query(`SELECT ${d.jsonRead('lessons')} FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        return { won: false, text: d.readText(r.rows[0]!.lessons)! };
      }, { label: 'writeFrozen' });
    },
    async memoRead(orgId, runId) {
      const r = await engine.query(`SELECT sugg_state, sugg_id, sugg_merged FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      if (!x) return undefined;
      return memoOf(d.readText(x.sugg_state), d.readText(x.sugg_id), d.readBool(x.sugg_merged));
    },
    memoClaim(orgId, runId) {
      return engine.transaction(async (tx) => {
        tx.locks.note('runs', [orgId, runId], 'exclusive');
        const u = await tx.query(`UPDATE ${t('runs')} SET sugg_state = 'pending' WHERE org_id = $1 AND run_id = $2 AND sugg_state IS NULL`, [orgId, runId]);
        if (u.rowCount === 1) { await recordRunChangeIn(tx, orgId, runId); return true; }
        const r = await tx.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        return r.rows.length ? false : undefined;
      }, { label: 'memoClaim' });
    },
    memoWrite(orgId, runId, memo) {
      return engine.transaction(async (tx) => {
        tx.locks.note('runs', [orgId, runId], 'exclusive');
        const u = memo.state === 'found'
          ? await tx.query(`UPDATE ${t('runs')} SET sugg_state = 'found', sugg_id = $1, sugg_merged = ${d.boolParam('$2')} WHERE org_id = $3 AND run_id = $4`, [memo.suggId, d.bindBool(memo.merged), orgId, runId])
          : await tx.query(`UPDATE ${t('runs')} SET sugg_state = 'none', sugg_id = NULL, sugg_merged = NULL WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        if (u.rowCount === 0) return false;
        await recordRunChangeIn(tx, orgId, runId);
        return true;
      }, { label: 'memoWrite' });
    },
  };
  return impl;
}

/** The memo from its three columns (`null`: unset). */
export function memoOf(state: string | null, suggId: string | null, merged: boolean | null): SuggestionMemo | null {
  if (state === null) return null;
  if (state === 'found') return { state: 'found', suggId: suggId ?? '', merged: merged === true };
  return state === 'pending' ? { state: 'pending' } : { state: 'none' };
}


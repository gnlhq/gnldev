// The erasure domain's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer. Each
// batch of the person's table-by-table pass and of the audit pass is ONE transaction that starts with THE FENCE (the
// `subjects` row `FOR SHARE` with this erasure's `erasure_id` and `state = 'erasing'`, P7-19). A table owned by another
// domain is written here only where that domain has no in-transaction helper for the erasure (the side rows', the
// answers' and the late reports' personal columns, by §7's rules); the person's memory goes through A11's helper.
import type { KeyRing } from '../keys.js';
import { displayMillis } from '../time.js';
import { lockedRead } from '../sql-helpers.js';
import type { Row, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { erasePersonMemoryIn } from '../memory/sql-builders.js';
import { tablesOf } from '../scheduler/installed.js';
import { ERASED_BLANK } from '../cancel/rules.js';
import { ErasureFenced, STEP_TABLES, type AuditLine, type ErasureImpl, type ReceiptRow, type SubjectStep } from './ops.js';
import { blankedPayload, purgeTables } from './rules.js';
import { pruneSuggestionIn } from '../system/sql.js';
import type { UnknownKeyRow } from './types.js';

const isMysql = (name: string) => name === 'mysql' || name === 'mariadb';

export function sqlErasure(engine: SqlEngine, _keys: KeyRing): ErasureImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (q: SqlTx) => Promise<T>) => engine.transaction(fn, { label });
  const T = () => d.bindBool(true);
  const F = () => d.bindBool(false);
  const bindKey = (v: unknown) => (v instanceof Uint8Array ? d.bindBytes(v) : v);

  /** THE FENCE (P7-19): the person's row `FOR SHARE` holding this erasure's mark; a stale pass stops. */
  const fence = async (q: SqlTx, orgId: string, subjectId: string, erasureId: string) => {
    const r = await lockedRead(q, { table: 'subjects', key: { org_id: orgId, subject_id: subjectId }, mode: 'shared', columns: [d.id('state'), 'erasure_id'] });
    if (!r || d.readText(r.state) !== 'erasing' || d.readText(r.erasure_id) !== erasureId) throw new ErasureFenced();
  };

  /** Up to `batch` rows of `table` matching `where` (its params from `$1`), by key, `FOR UPDATE`; then `act` on them by key. */
  const byKeys = async (q: SqlTx, table: string, key: readonly string[], where: string, params: readonly unknown[], batch: number, act: (keyWhere: string, p: unknown[]) => Promise<number>): Promise<number> => {
    const cols = key.map((c) => d.id(c));
    const found = (await q.query(`SELECT ${cols.join(', ')} FROM ${t(table)} WHERE ${where} ORDER BY ${cols.join(', ')} LIMIT ${Math.trunc(batch)}${d.lockSuffix('exclusive')}`, params)).rows;
    if (!found.length) return 0;
    const p = [...params];
    const groups = found.map((x: Row) => `(${key.map((c) => {
      p.push(bindKey(x[c]));
      return `${d.id(c)} = $${p.length}`;
    }).join(' AND ')})`);
    for (const x of found) q.locks.note(table, key.map((c) => x[c]), 'exclusive');
    return act(`(${where}) AND (${groups.join(' OR ')})`, p);
  };
  const del = (q: SqlTx, table: string, key: readonly string[], where: string, params: readonly unknown[], batch: number) =>
    byKeys(q, table, key, where, params, batch, async (w, p) => (await q.query(`DELETE FROM ${t(table)} WHERE ${w}`, p)).rowCount);
  const upd = (q: SqlTx, table: string, key: readonly string[], where: string, params: readonly unknown[], batch: number, set: string) =>
    byKeys(q, table, key, where, params, batch, async (w, p) => (await q.query(`UPDATE ${t(table)} SET ${set} WHERE ${w}`, p)).rowCount);

  const CLAIM_KEY = ['org_id', 'kind', 'scope_kind', 'scope_id', 'tool_name', 'key_hash'];
  const SIDE = `${d.id('kind')} IN ('dup', 'xid', 'sem')`;
  /** IN DOUBT or `running` (§4.4 THE WINDOW'S ROW, IN DOUBT; PL104c), each nullable comparison closed by COALESCE. */
  const keepCond = (p: unknown[]) => {
    p.push(T(), F());
    const tt = d.boolParam(`$${p.length - 1}`), ff = d.boolParam(`$${p.length}`);
    const notDeclared = `COALESCE(declared_not_done_attempts = COALESCE(attempts, 1), ${ff}) = ${ff}`;
    return `(${d.id('state')} = 'running' OR (${d.id('state')} = 'failed' AND COALESCE(side_effect = ${tt}, ${ff}) = ${tt} AND COALESCE(did_not_run = ${tt}, ${ff}) = ${ff} AND ${notDeclared})`
      + ` OR (${d.id('state')} = 'suspended' AND attempts IS NOT NULL AND COALESCE(suspend_in_doubt IN ('running', 'failed'), ${ff}) = ${tt} AND ${notDeclared}))`;
  };
  const crossRun = `org_id = $1 AND ${d.id('kind')} = 'idem' AND scope_kind = 'org' AND scope_id = '' AND subject_id = $2 AND owner_kind = 'user'`;

  const steps: Record<SubjectStep, (q: SqlTx, orgId: string, s: string, batch: number) => Promise<Record<string, number>>> = {
    person_records: async (q, o, s, b) => ({ person_records: await del(q, 'person_records', ['org_id', 'subject_id', 'namespace', 'record_key'], 'org_id = $1 AND subject_id = $2', [o, s], b) }),
    ext_records: async (q, o, s, b) => ({ ext_records: await del(q, 'ext_records', ['org_id', 'namespace', 'record_key'], 'org_id = $1 AND subject_id = $2', [o, s], b) }),
    // The person's `suggstats` counters (PL77a); a developer's counter (`user`) carries no person and is not reached.
    counters: async (q, o, s, b) => ({ counters: await del(q, 'counters', ['org_id', 'namespace', 'key_hash', 'field_hash'], "org_id = $1 AND subject_id = $2 AND namespace = 'suggstats'", [o, s], b) }),
    memory: async (q, o, s) => { const r = await erasePersonMemoryIn(q, o, s); return { vectors: r.vectors, working_memory: r.workingMemory }; },
    side_rows: async (q, o, s, b) => {
      // Her OWN scope `('subject', <her>)` is deleted whatever a row holds (V10: a record in the person's own scope goes;
      // kept `erased`, its key would still name her). Her side rows in the cross-run window are DELETED whatever their
      // state (Y6, NR4); a shared-scope call-mode side row becomes `erased`, its personal columns blanked, `owner_kind`
      // and the holder fields kept (V10, PG12).
      const own = await del(q, 'call_claims', CLAIM_KEY, `org_id = $1 AND scope_kind = 'subject' AND scope_id = $2 AND ${SIDE}`, [o, s], b);
      const gone = own + await del(q, 'call_claims', CLAIM_KEY, `org_id = $1 AND subject_id = $2 AND ${SIDE} AND scope_kind = 'org'`, [o, s], b);
      const p: unknown[] = [o, s, F()];
      const blank = Object.keys(ERASED_BLANK).map((c) => `${d.id(c)} = NULL`).join(', ');
      const erased = await upd(q, 'call_claims', CLAIM_KEY, `org_id = $1 AND subject_id = $2 AND ${SIDE} AND scope_kind <> 'org' AND NOT (scope_kind = 'subject' AND scope_id = $2) AND windowed_call = ${d.boolParam('$3')}`, p, b,
        `${d.id('state')} = 'erased', subject_id = NULL, ${blank}`);
      return { call_claims: gone + erased };
    },
    answers: async (q, o, s, b) => {
      // Her answers on other persons' questions and denials, and her twin entries, lose their personal columns.
      const qk = ['org_id', 'run_id', 'call_address_hash', 'question_no'];
      const questions = await upd(q, 'questions', qk, 'org_id = $1 AND answered_by = $2', [o, s], b, `answered_by = NULL, answerer_erased_at = ${d.storeNow}`);
      const denials = await upd(q, 'call_denials', ['org_id', 'run_id', 'call_address_hash'], 'org_id = $1 AND (denied_by = $2 OR actor = $2)', [o, s], b,
        `denied_by = CASE WHEN denied_by = $2 THEN NULL ELSE denied_by END, actor = CASE WHEN actor = $2 THEN NULL ELSE actor END, answerer_erased_at = ${d.storeNow}`);
      const twins = await upd(q, 'question_twins', [...qk, 'twin_no'], 'org_id = $1 AND twin_subject_id = $2', [o, s], b, 'twin_subject_id = NULL, twin_label = NULL');
      return { questions, call_denials: denials, question_twins: twins };
    },
    late_reports: async (q, o, s, b) => {
      // Only a run's call's reports (`scope_kind IS NULL`): a window's report carries no person column (PL124d).
      const k = ['org_id', 'report_id'];
      const gone = await del(q, 'tool_call_late_reports', k, 'org_id = $1 AND subject_id = $2 AND scope_kind IS NULL', [o, s], b);
      const writer = await upd(q, 'tool_call_late_reports', k, 'org_id = $1 AND writer_subject_id = $2 AND scope_kind IS NULL', [o, s], b, `writer_subject_id = NULL, erased_at = ${d.storeNow}`);
      return { tool_call_late_reports: gone + writer };
    },
    // Her suggestions (A10 `eraseSuggestionsOf`), in the fenced batch: up to `b` suggestions holding her evidence or owned by her,
    // each pruned (the row FOR UPDATE, her evidence, the suggestion when none is left or it is hers), then her name as decider blanked.
    suggestions: async (q, o, s, b) => {
      const lim = Math.trunc(b);
      const own = new Set((await q.query(`SELECT sugg_id FROM ${t('suggestions')} WHERE org_id = $1 AND owner_subject_id = $2 ORDER BY sugg_id LIMIT ${lim}`, [o, s])).rows.map((x) => d.readText(x.sugg_id)!));
      const ids = new Set(own);
      for (const x of (await q.query(`SELECT DISTINCT sugg_id FROM ${t('suggestion_evidence')} WHERE org_id = $1 AND subject_id = $2 ORDER BY sugg_id LIMIT ${lim}`, [o, s])).rows) ids.add(d.readText(x.sugg_id)!);
      let evidence = 0, suggestions = 0;
      for (const id of [...ids].sort().slice(0, lim)) {
        const r = await pruneSuggestionIn(q, o, id, own.has(id) ? 'all' : { sql: 'subject_id', param: s }, () => false);
        evidence += r.evidence; suggestions += r.suggestions;
      }
      const blanked = (await q.query(`UPDATE ${t('suggestions')} SET decided_by = NULL WHERE org_id = $1 AND decided_by = $2`, [o, s])).rowCount;
      return { suggestion_evidence: evidence, suggestions: suggestions + blanked };
    },
    trigger_fires: async (q, o, s, b) => ({ trigger_fires: await del(q, 'trigger_fires', ['org_id', 'owner_key', 'trigger_id', 'fire_no'], 'org_id = $1 AND owner_key = $2', [o, s], b) }),
  };

  const auditCols = 'audit_id, actor, target_kind, target_id, reason, acting_as, subject_id, detail';
  const lineOf = (x: Row): AuditLine => ({
    auditId: d.readText(x.audit_id)!, actor: d.readText(x.actor)!, actingAs: d.readText(x.acting_as), targetKind: d.readText(x.target_kind)!, targetId: d.readText(x.target_id)!,
    subjectId: d.readText(x.subject_id), reason: d.readText(x.reason), detail: d.readText(x.detail),
  });
  const same = (a: AuditLine, b: AuditLine) => a.actor === b.actor && a.actingAs === b.actingAs && a.targetId === b.targetId && a.subjectId === b.subjectId && a.reason === b.reason && a.detail === b.detail;

  return {
    async personRuns(orgId, subjectId) {
      const r = await engine.query(
        `SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND subject_id = $2 UNION SELECT r.run_id FROM ${t('runs')} r JOIN ${t('threads')} h ON h.org_id = r.org_id AND h.thread_id = r.thread_id WHERE h.org_id = $1 AND h.owner_subject_id = $2`,
        [orgId, subjectId]);
      return r.rows.map((x) => d.readText(x.run_id)!).sort();
    },
    async personThreads(orgId, subjectId) {
      const r = await engine.query(`SELECT thread_id FROM ${t('threads')} WHERE org_id = $1 AND owner_subject_id = $2 ORDER BY thread_id`, [orgId, subjectId]);
      return r.rows.map((x) => d.readText(x.thread_id)!);
    },
    async personBatches(orgId, subjectId) {
      if (!(await tablesOf(engine)).has('batches')) return [];
      const r = await engine.query(`SELECT batch_id FROM ${t('batches')} WHERE org_id = $1 AND subject_id = $2 ORDER BY batch_id`, [orgId, subjectId]);
      return r.rows.map((x) => d.readText(x.batch_id)!);
    },
    async orgPersons(orgId) {
      const r = await engine.query(
        `SELECT subject_id AS p FROM ${t('subjects')} WHERE org_id = $1 UNION SELECT subject_id FROM ${t('runs')} WHERE org_id = $1 AND subject_id IS NOT NULL `
        + `UNION SELECT owner_subject_id FROM ${t('threads')} WHERE org_id = $1 AND owner_subject_id IS NOT NULL UNION SELECT subject_id FROM ${t('audit_log')} WHERE org_id = $1 AND subject_id IS NOT NULL`, [orgId]);
      return r.rows.map((x) => d.readText(x.p)!).filter((p) => p !== '');
    },
    async orgRuns(orgId, limit) {
      const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 ORDER BY run_id LIMIT ${Math.trunc(limit)}`, [orgId]);
      return r.rows.map((x) => d.readText(x.run_id)!);
    },
    subjectStep: async (orgId, subjectId, erasureId, step, batch) => {
      // PACKAGE-GATED: a step over a table this store does not hold has nothing to do.
      const have = await tablesOf(engine);
      if (!STEP_TABLES[step].every((x) => have.has(x))) return {};
      return tx(`erasure.${step}`, async (q) => {
      await fence(q, orgId, subjectId, erasureId);
      return steps[step](q, orgId, subjectId, batch);
    });
    },
    crossRunRows: (orgId, subjectId, erasureId, batch) => tx('erasure.crossRunRows', async (q) => {
      await fence(q, orgId, subjectId, erasureId);
      const p: unknown[] = [orgId, subjectId];
      const where = `${crossRun} AND NOT ${keepCond(p)}`;
      const found = (await q.query(`SELECT tool_name, key_hash FROM ${t('call_claims')} WHERE ${where} ORDER BY tool_name, key_hash LIMIT ${Math.trunc(batch)}${d.lockSuffix('exclusive')}`, p)).rows;
      let deleted = 0, reports = 0;
      for (const x of found) {
        const tool = d.readText(x.tool_name)!;
        const hash = d.bindBytes(d.readBytes(x.key_hash)!);
        q.locks.note('call_claims', [orgId, 'idem', 'org', '', tool, d.readBytes(x.key_hash)!.toString('hex')], 'exclusive');
        // The ROW with its late reports (W34, T-ERA), owner with it.
        reports += (await q.query(`DELETE FROM ${t('tool_call_late_reports')} WHERE org_id = $1 AND scope_kind = 'org' AND scope_id = '' AND claim_tool_name = $2 AND claim_key_hash = $3 AND claim_kind = 'idem'`, [orgId, tool, hash])).rowCount;
        deleted += (await q.query(`DELETE FROM ${t('call_claims')} WHERE org_id = $1 AND ${d.id('kind')} = 'idem' AND scope_kind = 'org' AND scope_id = '' AND tool_name = $2 AND key_hash = $3`, [orgId, tool, hash])).rowCount;
      }
      return { deleted, reports };
    }),
    subjectSides: (orgId, subjectId, batch) => tx('erasure.subjectSides', (q) =>
      del(q, 'call_claims', CLAIM_KEY, `org_id = $1 AND scope_kind = 'subject' AND scope_id = $2 AND ${SIDE}`, [orgId, subjectId], batch)),
    async keptCrossRunRows(orgId, subjectId) {
      const p: unknown[] = [orgId, subjectId];
      const r = await engine.query(`SELECT COUNT(*) AS n FROM ${t('call_claims')} WHERE ${crossRun} AND ${keepCond(p)}`, p);
      return Number(r.rows[0]!.n);
    },
    copies: (orgId, subjectId, erasureId, batch) => tx('erasure.copies', async (q) => {
      await fence(q, orgId, subjectId, erasureId);
      // THE COPIES' STEP (§7d, PL114f): a copy of her cross-run ROW that is gone, found by `(org_id, source_subject_id)`,
      // `tool_calls` FOR UPDATE in key order, then its `tool-result` event (R13: `tool_calls` → `run_events`; no `runs` lock).
      const gone = `NOT EXISTS (SELECT 1 FROM ${t('call_claims')} c WHERE c.org_id = x.org_id AND c.${d.id('kind')} = x.source_claim_kind AND c.scope_kind = x.source_scope_kind AND c.scope_id = x.source_scope_id AND c.tool_name = x.source_tool_name AND c.key_hash = x.source_key_hash)`;
      const found = (await q.query(`SELECT x.call_id, x.run_id, x.event_seq FROM ${t('tool_calls')} x WHERE x.org_id = $1 AND x.source_subject_id = $2 AND ${gone} ORDER BY x.call_id LIMIT ${Math.trunc(batch)}${d.lockSuffix('exclusive')}`, [orgId, subjectId])).rows;
      for (const x of found) {
        const callId = d.readText(x.call_id)!;
        q.locks.note('tool_calls', [orgId, callId], 'exclusive');
        await q.query(`UPDATE ${t('tool_calls')} SET result = NULL, output_erased_at = ${d.storeNow}, source_subject_id = NULL WHERE org_id = $1 AND call_id = $2`, [orgId, callId]);
        const seq = d.readInt(x.event_seq);
        const runId = d.readText(x.run_id);
        if (seq === null || runId === null) continue;
        q.locks.note('run_events', [orgId, runId, seq], 'exclusive');
        const ev = (await q.query(`SELECT ${d.jsonRead('payload')} FROM ${t('run_events')} WHERE org_id = $1 AND run_id = $2 AND seq = $3${d.lockSuffix('exclusive')}`, [orgId, runId, d.bindInt(seq)])).rows[0];
        if (!ev) continue;
        await q.query(`UPDATE ${t('run_events')} SET payload = $1 WHERE org_id = $2 AND run_id = $3 AND seq = $4`, [blankedPayload(d.readText(ev.payload)!), orgId, runId, d.bindInt(seq)]);
      }
      return found.length;
    }),
    anonymiseAudit: (orgId, pick, who, after, batch, rewrite) => tx('erasure.audit', async (q) => {
      if (who) await fence(q, orgId, who.subjectId, who.erasureId);
      const force = pick.kind === 'subject' && pick.column !== 'subject_id' && isMysql(d.name) ? ` FORCE INDEX (${d.id(`gnl_audit_log_${pick.column}`)})` : '';
      const cond = pick.kind === 'subject' ? ` AND ${pick.column} = $3` : '';
      const params = pick.kind === 'subject' ? [orgId, after, who!.subjectId] : [orgId, after];
      const rows = (await q.query(`SELECT ${auditCols} FROM ${t('audit_log')}${force} WHERE org_id = $1 AND audit_id > $2${cond} ORDER BY audit_id LIMIT ${Math.trunc(batch)}${d.lockSuffix('exclusive')}`, params)).rows;
      if (!rows.length) return { changed: 0 };
      let changed = 0;
      for (const x of rows) {
        const line = lineOf(x);
        const next = rewrite(line);
        if (same(line, next)) continue;
        q.locks.note('audit_log', [orgId, line.auditId], 'exclusive');
        changed += (await q.query(`UPDATE ${t('audit_log')} SET actor = $1, acting_as = $2, target_id = $3, subject_id = $4, reason = NULL, detail = NULL WHERE org_id = $5 AND audit_id = $6`,
          [next.actor, next.actingAs, next.targetId, next.subjectId, orgId, line.auditId])).rowCount;
      }
      return { last: d.readText(rows[rows.length - 1]!.audit_id)!, changed };
    }),
    finishErasure: (orgId, subjectId, erasureId, rc) => tx('erasure.finish', async (q) => {
      // The person's row FOR UPDATE first: a second pass waits here and then finds it gone (the receipt is first wins).
      const row = await lockedRead(q, { table: 'subjects', key: { org_id: orgId, subject_id: subjectId }, mode: 'exclusive', columns: [d.id('state'), 'erasure_id'] });
      if (!row) {
        const r = await q.query(`SELECT 1 AS found FROM ${t('erasures')} WHERE org_id = $1 AND erasure_id = $2`, [orgId, erasureId]);
        return r.rows.length ? 'existed' : 'fenced';
      }
      if (d.readText(row.state) !== 'erasing' || d.readText(row.erasure_id) !== erasureId) return 'fenced';
      // THE PROMISE: no run of hers is left (read under the row's lock, after every admission that held it shared).
      const left = await q.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND subject_id = $2 LIMIT 1`, [orgId, subjectId]);
      if (left.rows.length) return 'runs-left';
      q.locks.note('erasures', [orgId, erasureId], 'exclusive');
      await q.query(
        `INSERT INTO ${t('erasures')} (org_id, erasure_id, subject_hmac, key_id, requested_at, finished_at, erased_by, counts) SELECT org_id, erasure_id, $3, $4, COALESCE(erasing_since, ${d.storeNow}), ${d.storeNow}, COALESCE(erased_by, ''), $5 FROM ${t('subjects')} WHERE org_id = $1 AND subject_id = $2`,
        [orgId, subjectId, d.bindBytes(rc.digest), rc.keyId, rc.counts]);
      q.locks.note('subjects', [orgId, subjectId], 'exclusive');
      await q.query(`DELETE FROM ${t('subjects')} WHERE org_id = $1 AND subject_id = $2`, [orgId, subjectId]);
      return 'finished';
    }),
    async orgTables() {
      return purgeTables(d.name).map((x) => x.table);
    },
    orgTableBatch: (orgId, table, batch) => tx(`erasure.purge.${table}`, async (q) => {
      const spec = purgeTables(d.name).find((x) => x.table === table)!;
      return del(q, table, spec.key, 'org_id = $1', [orgId], batch);
    }),
    finishPurge: (orgId) => tx('erasure.finishPurge', async (q) => {
      q.locks.note('organizations', [orgId], 'exclusive');
      // The registration's delete with the mark (IN8, PL47): `label` and `registered_at` NULL in the same statement.
      await q.query(`UPDATE ${t('organizations')} SET ${d.id('status')} = 'purged', purged_at = ${d.storeNow}, label = NULL, registered_at = NULL WHERE org_id = $1 AND ${d.id('status')} = 'purging'`, [orgId]);
    }),
    async receipts(orgId, digests) {
      if (!digests.length) return [];
      const list = digests.map((_, k) => `$${k + 2}`).join(', ');
      const r = await engine.query(
        `SELECT org_id, erasure_id, key_id, ${d.exactTimeRead('requested_at')} AS requested_at, ${d.exactTimeRead('finished_at')} AS finished_at, erased_by, counts FROM ${t('erasures')} WHERE org_id = $1 AND subject_hmac IN (${list}) ORDER BY erasure_id`,
        [orgId, ...digests.map((x) => d.bindBytes(x))]);
      return r.rows.map((x): ReceiptRow => ({
        orgId: d.readText(x.org_id)!, erasureId: d.readText(x.erasure_id)!, keyId: d.readText(x.key_id)!, requestedAtMs: displayMillis(d.readTime(x.requested_at)!),
        finishedAtMs: displayMillis(d.readTime(x.finished_at)!), erasedBy: d.readText(x.erased_by)!, counts: d.readText(x.counts)!,
      }));
    },
    async unknownKeyIds(known) {
      const have = await tablesOf(engine);
      const out: UnknownKeyRow[] = [];
      const ok = new Set(known);
      for (const table of ['run_tombstones', 'batch_tombstones', 'erasures'] as const) {
        if (!have.has(table)) continue;
        // A loose scan over the `(key_id)` index (TC26): one row per distinct key id.
        const r = await engine.query(`SELECT DISTINCT key_id FROM ${t(table)} WHERE key_id IS NOT NULL`);
        for (const x of r.rows) { const k = d.readText(x.key_id)!; if (!ok.has(k)) out.push({ table, keyId: k }); }
      }
      return out;
    },
  };
}

// The adoption's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: one
// statement per table for a move (`UPDATE t SET org_id = :o WHERE org_id = ''`), a twin read as a join of the table
// with itself on its key, `threads` moved by copy (the one foreign key, `messages` → `threads`, is not deferrable).
// The real run is ONE transaction (MySQL/MariaDB at READ COMMITTED, as every session); a dry run reads outside any.
import { STORE_NOW } from '../time.js';
import { firstUseInsert, lockedRead } from '../sql-helpers.js';
import type { SqlDialect, SqlEngine, SqlQuery, SqlTx } from '../sql-dialect/dialect.js';
import { tablesOf } from '../scheduler/installed.js';
import { waitsCond } from '../cancel/sql.js';
import type { AdoptionEngine, AdoptionQ, RootRow } from './paths.js';
import { shapeOf, type Cond, type Pass, type TableShape } from './rules.js';

/** Key rows deleted per statement. */
const DELETE_PAGE = 100;

export function sqlAdoption(engine: SqlEngine): AdoptionEngine {
  const d = engine.dialect;
  return {
    tables: () => tablesOf(engine),
    run(dryRun, fn) {
      if (dryRun) return fn(statements(d, engine.query, undefined));
      return engine.transaction((tx) => fn(statements(d, tx.query, tx)), { label: 'adoption.adoptRoot' });
    },
  };
}

function statements(d: SqlDialect, query: SqlQuery, tx: SqlTx | undefined): AdoptionQ {
  const t = (s: string) => d.table(s);
  const id = (c: string) => d.id(c);
  const bind = (v: unknown) => (v instanceof Uint8Array ? d.bindBytes(v) : v);

  /** The conditions on the root rows, each its own clause, params appended. */
  const where = (conds: readonly Cond[], params: unknown[], alias = '', root = 'org_id'): string => {
    const col = (c: string) => `${alias}${id(c)}`;
    const out = [`${alias}${root} = ''`];
    const bindAll = (vs: readonly string[]) => vs.map((v) => { params.push(v); return `$${params.length}`; }).join(', ');
    for (const c of conds) {
      if ('notIn' in c) {
        if (c.notIn.length) out.push(`${col(c.col)} NOT IN (${bindAll(c.notIn)})`);
        continue;
      }
      if ('nullOrIn' in c) {
        out.push(c.nullOrIn.length ? `(${col(c.col)} IS NULL OR ${col(c.col)} IN (${bindAll(c.nullOrIn)}))` : `${col(c.col)} IS NULL`);
        continue;
      }
      if ('youngerThanMs' in c) {
        out.push(`${d.plusMs(col(c.col), String(Math.trunc(c.youngerThanMs)))} > ${d.storeNow}`);
        continue;
      }
      if ('cols' in c) {
        if (!c.notRows.length) continue;
        const groups = c.notRows.map((r) => `(${c.cols.map((k, i) => { params.push(bind(r[i])); return `${col(k)} = $${params.length}`; }).join(' AND ')})`);
        out.push(`NOT (${groups.join(' OR ')})`);
      } else if ('eq' in c) {
        params.push(c.eq);
        out.push(`${col(c.col)} = $${params.length}`);
      } else if ('in' in c) {
        if (!c.in.length) { out.push('1 = 0'); continue; }
        out.push(`${col(c.col)} IN (${c.in.map((v) => { params.push(v); return `$${params.length}`; }).join(', ')})`);
      } else if ('notNull' in c) {
        out.push(`${col(c.col)} IS NOT NULL`);
      } else {
        params.push(c.notPrefix);
        out.push(`SUBSTR(${col(c.col)}, 1, ${c.notPrefix.length}) <> $${params.length}`);
      }
    }
    return out.join(' AND ');
  };

  /** `(k1 = $a AND k2 = $b) OR …` for these rows' keys, on the root or on :o. */
  const byKeys = (shape: TableShape, rows: readonly RootRow[], params: unknown[]): string =>
    rows.map((r) => `(${shape.key.map((k, i) => { params.push(bind(r.key[i])); return `${id(k)} = $${params.length}`; }).join(' AND ')})`).join(' OR ');

  const countOf = (v: unknown): number => d.readInt(v) ?? 0;

  return {
    dryRun: tx === undefined,
    async readOrganization(orgId, firstUse) {
      if (!tx) {
        const r = await query(`SELECT ${id('status')} AS status FROM ${t('organizations')} WHERE org_id = $1`, [orgId]);
        return r.rows[0] ? { status: d.readText(r.rows[0].status)! } : undefined;
      }
      if (firstUse) {
        await firstUseInsert(tx, { table: 'organizations', key: { org_id: orgId }, values: { status: 'active', created_at: STORE_NOW, purged_at: null, label: null, registered_at: null, adopted_root: d.bindBool(false) } });
      }
      const row = await lockedRead(tx, { table: 'organizations', key: { org_id: orgId }, mode: 'shared', columns: [`${id('status')} AS status`] });
      return row ? { status: d.readText(row.status)! } : undefined;
    },
    async firstBlocking(b) {
      const params: unknown[] = [];
      const cols = b.name.map((c, i) => `${id(c)} AS c${i}`).join(', ');
      const r = await query(`SELECT ${cols} FROM ${t(b.table)} WHERE ${where(b.conds, params, '', b.root)} ORDER BY ${b.name.map(id).join(', ')} LIMIT 1`, params);
      const row = r.rows[0];
      return row ? b.name.map((_, i) => row[`c${i}`]) : undefined;
    },
    async inFlightRuns() {
      // The engine's one rule (model.ts `runsInFlight` with `hasRunningClaim`, what `subjectRuns` reads) over the root's
      // runs: `running` and not waiting on a person, or not completed with a claim `running` — a step claimed and not yet
      // answered (no payload, or a partial one), its own call held, or the window row its call points at (or that it
      // holds). A run parked on a person (suspended, or an outcome question open) with nothing claimed is not in flight.
      const r = await query(
        `SELECT r.run_id, r.status, CASE WHEN ${waitsCond({ dialect: d }, 'r.')} THEN 1 ELSE 0 END AS waits, `
        + `CASE WHEN EXISTS (SELECT 1 FROM ${t('steps')} s WHERE s.org_id = r.org_id AND s.owner_kind = 'run' AND s.owner_id = r.run_id AND s.${id('state')} = 'running' `
        + `AND (s.payload IS NULL OR s.partial = ${d.boolParam('$1')})) `
        + `OR EXISTS (SELECT 1 FROM ${t('tool_calls')} c WHERE c.org_id = r.org_id AND c.run_id = r.run_id AND c.source_claim_kind IS NULL AND c.state = 'running' AND c.holder_hold_id IS NOT NULL) `
        + `OR EXISTS (SELECT 1 FROM ${t('tool_calls')} c JOIN ${t('call_claims')} k ON k.org_id = c.org_id AND k.${id('kind')} = c.source_claim_kind AND k.scope_kind = c.source_scope_kind `
        + `AND k.scope_id = c.source_scope_id AND k.tool_name = c.source_tool_name AND k.key_hash = c.source_key_hash WHERE c.org_id = r.org_id AND c.run_id = r.run_id AND k.state = 'running' `
        + `AND (c.window_pointed = ${d.boolParam('$1')} OR k.holder_call_id = c.call_id)) `
        + `THEN 1 ELSE 0 END AS claimed FROM ${t('runs')} r WHERE r.org_id = '' AND r.status <> 'completed' ORDER BY r.run_id`,
        [d.bindBool(true)],
      );
      const inFlight: string[] = [];
      let parked = 0;
      for (const x of r.rows) {
        const waits = Number(x.waits) === 1;
        if ((d.readText(x.status) === 'running' && !waits) || Number(x.claimed) === 1) inFlight.push(d.readText(x.run_id)!);
        else if (waits) parked++;
      }
      return { inFlight, parked };
    },
    async markAdopted(orgId) {
      tx!.locks.note('organizations', [orgId], 'exclusive');
      await query(`UPDATE ${t('organizations')} SET adopted_root = $1 WHERE org_id = $2`, [d.bindBool(true), orgId]);
    },
    async twins(orgId, pass: Pass) {
      const { shape } = pass;
      const params: unknown[] = [orgId];
      const on = ['b.org_id = $1', ...shape.key.map((k) => `b.${id(k)} = a.${id(k)}`)].join(' AND ');
      const sums = pass.twin === 'sum' ? (pass.sums ?? []) : [];
      const cols = [...shape.key.map((k, i) => `a.${id(k)} AS k${i}`), ...sums.map((s, i) => `a.${id(s)} AS s${i}`)].join(', ');
      const r = await query(`SELECT ${cols} FROM ${t(shape.table)} a JOIN ${t(shape.table)} b ON ${on} WHERE ${where(pass.conds, params, 'a.')}`, params);
      return r.rows.map((x): RootRow => ({ key: shape.key.map((_, i) => x[`k${i}`]), ...(sums.length ? { sums: sums.map((_, i) => x[`s${i}`]) } : {}) }));
    },
    async count(shape, conds, scope) {
      const params: unknown[] = [];
      const w = scope === 'scoped' ? `org_id <> ''` : where(conds, params);
      const r = await query(`SELECT COUNT(*) AS n FROM ${t(shape.table)} WHERE ${w}`, params);
      return countOf(r.rows[0]?.n);
    },
    async distinct(shape, col, conds) {
      const params: unknown[] = [];
      const r = await query(`SELECT DISTINCT ${id(col)} AS v FROM ${t(shape.table)} WHERE ${where(conds, params)}`, params);
      return r.rows.map((x) => x.v);
    },
    async rows(shape, cols, conds) {
      const params: unknown[] = [];
      const r = await query(`SELECT ${cols.map((c, i) => `${id(c)} AS c${i}`).join(', ')} FROM ${t(shape.table)} WHERE ${where(conds, params)}`, params);
      return r.rows.map((x) => cols.map((_, i) => x[`c${i}`]));
    },
    async tombstoned(orgId, digests) {
      if (!digests.length) return [];
      const params: unknown[] = [orgId];
      const list = digests.map((g) => { params.push(d.bindBytes(g)); return `$${params.length}`; }).join(', ');
      const r = await query(`SELECT run_digest FROM ${t('run_tombstones')} WHERE org_id = $1 AND run_digest IN (${list})`, params);
      return r.rows.map((x) => d.readBytes(x.run_digest)!);
    },
    async deleteRoot(shape, rows) {
      let n = 0;
      for (let i = 0; i < rows.length; i += DELETE_PAGE) {
        const params: unknown[] = [];
        // A table keyed by `org_id` alone (`org_usage`) has one root row: no key condition.
        const keys = shape.key.length ? ` AND (${byKeys(shape, rows.slice(i, i + DELETE_PAGE), params)})` : '';
        n += (await query(`DELETE FROM ${t(shape.table)} WHERE org_id = ''${keys}`, params)).rowCount;
      }
      return n;
    },
    async addInto(orgId, pass, row) {
      const params: unknown[] = [];
      const set = (pass.sums ?? []).map((s, i) => { params.push(bind(row.sums![i])); return `${id(s)} = ${id(s)} + $${params.length}`; }).join(', ');
      params.push(orgId);
      const keyWhere = [`org_id = $${params.length}`, ...pass.shape.key.map((k, i) => { params.push(bind(row.key[i])); return `${id(k)} = $${params.length}`; })].join(' AND ');
      await query(`UPDATE ${t(pass.shape.table)} SET ${set} WHERE ${keyWhere}`, params);
    },
    async move(orgId, shape, conds) {
      const params: unknown[] = [orgId];
      return (await query(`UPDATE ${t(shape.table)} SET org_id = $1 WHERE ${where(conds, params)}`, params)).rowCount;
    },
    async moveWorkLog(orgId) {
      const r = t('work_records');
      const bySeq = `(SELECT s.seq FROM ${t('work_record_seq')} s WHERE s.org_id = $1 AND s.ns = ${r}.ns)`;
      return (await query(`UPDATE ${r} SET org_id = $1, seq = seq + COALESCE(${bySeq}, 0) WHERE org_id = ''`, [orgId])).rowCount;
    },
    async copyThreads(orgId) {
      const cols = shapeOf('threads').columns.filter((c) => c !== 'org_id');
      const list = cols.map(id).join(', ');
      // Postgres types a bare parameter in a select list only from context, so it is named text there (the column's type).
      const o = d.name === 'postgres' ? 'CAST($1 AS text)' : '$1';
      return (await query(`INSERT INTO ${t('threads')} (org_id, ${list}) SELECT ${o}, ${list} FROM ${t('threads')} WHERE org_id = ''`, [orgId])).rowCount;
    },
    async dropRootThreads() {
      await query(`DELETE FROM ${t('threads')} WHERE org_id = ''`);
    },
  };
}

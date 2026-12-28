// A TREE'S REMOVAL ON THE SQL ENGINES (paths.ts `deleteTreeIn`, `finishRemoval`): one statement for each table and for
// each 500 runs, never one for each run. A MongoDB transaction ends at 60 seconds and a MySQL one holds its locks for as
// long as it runs, so what a removal costs must grow with its tables and pages, not with its runs.
import type { KeyRing } from '../keys.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { runShard } from '../admission/rules.js';
import { closeTombstonesIn, dropTombstonesIn, writeTombstonesIn } from '../owners/sql.js';
import type { CancelRun, RowKey, TreeTx } from './paths.js';
import { NOW_TABLES, REMOVED_TABLES, type RemovedTable } from './rules.js';

type Dialect = SqlTx['dialect'];
export const isMysql = (d: Dialect): boolean => d.name === 'mysql' || d.name === 'mariadb';

/** `ids` 500 at a time, each with its placeholders after `$1` (the organization). */
export const idPages = (ids: readonly string[]): Array<readonly [ids: readonly string[], list: string]> =>
  Array.from({ length: Math.ceil(ids.length / 500) }, (_, n) => ids.slice(n * 500, (n + 1) * 500)).map((some) => [some, some.map((_, k) => `$${k + 2}`).join(', ')] as const);

/**
 * MySQL and MariaDB read a small table whole for a long list of keys, and a locking read or a delete that does so waits
 * for the locks other runs hold on rows it never wanted: the index is named, so only the listed keys are touched.
 */
export const byKey = (d: Dialect, index = 'PRIMARY'): string => (isMysql(d) ? ` FORCE INDEX (${d.id(index)})` : '');
/** A delete of many keys at once, through `index` (MySQL and MariaDB take the hint in this form of DELETE only). */
export const deleteMany = async (q: SqlTx, table: string, where: string, params: readonly unknown[], index?: string): Promise<number> =>
  (await q.query(isMysql(q.dialect) ? `DELETE x FROM ${q.dialect.table(table)} x${byKey(q.dialect, index)} WHERE ${where}` : `DELETE FROM ${q.dialect.table(table)} WHERE ${where}`, [...params])).rowCount;

/** One table's rows of the listed runs, by the column that names the run there. */
const whereOf = (d: Dialect, x: RemovedTable, list: string): string => `org_id = $1${x.of === 'owner_id' ? ` AND owner_kind = 'run'` : ''}`
  + `${x.of === 'scope_id' ? ` AND scope_kind IN ('request', 'run')` : ''} AND ${x.of} IN (${list})${x.table === 'run_holds' ? ` AND ${d.id('kind')} <> 'named'` : ''}`;

/** The rows of `ids` in the tables of `which`, table by table in R13's order. */
export async function deleteRowsOf(q: SqlTx, orgId: string, ids: readonly string[], which: readonly RemovedTable[], fires: boolean): Promise<void> {
  for (const x of which) {
    if (x.table === 'trigger_fires' && !fires) continue;
    for (const id of ids) q.locks.note(x.table, [orgId, ...(x.of === 'owner_id' ? ['run'] : []), id], 'exclusive');
    for (const [some, list] of idPages(ids)) await deleteMany(q, x.table, whereOf(q.dialect, x, list), [orgId, ...some], x.index && `gnl_${x.index}`);
  }
}

/** What a removal reads and writes of a whole tree in its one transaction. */
export function treeTxOf(q: SqlTx, keys: KeyRing, orgId: string, fires: boolean, cols: string, runOf: (x: Record<string, unknown>) => CancelRun): TreeTx {
  const d = q.dialect;
  const t = (s: string) => d.table(s);
  const text = (v: unknown) => d.readText(v)!;
  const lock = d.lockSuffix('exclusive');
  return {
    async heldAny(ids) {
      for (const id of ids) for (const kind of ['lease', 'lock']) q.locks.note('run_holds', [orgId, id, kind, ''], 'exclusive');
      let held = false;
      for (const [some, list] of idPages(ids)) {
        const r = await q.query(`SELECT CASE WHEN expires_at > ${d.storeNow} THEN 1 ELSE 0 END AS live FROM ${t('run_holds')}${byKey(d)} WHERE org_id = $1 AND run_id IN (${list}) AND ${d.id('kind')} IN ('lock', 'lease') ORDER BY run_id${lock}`, [orgId, ...some]);
        held ||= r.rows.some((x) => Number(x.live) === 1);
      }
      return held;
    },
    async dropLocks(ids) {
      for (const [some, list] of idPages(ids)) await deleteMany(q, 'run_holds', `org_id = $1 AND run_id IN (${list}) AND ${d.id('kind')} = 'lock' AND holder_slot = ''`, [orgId, ...some]);
    },
    async lockTree(ids, wait) {
      const out = new Map<string, CancelRun>();
      const skip = !wait && d.name !== 'sqlite';
      for (const id of ids) q.locks.note('runs', [orgId, id], 'exclusive');
      for (const [some, list] of idPages(ids)) {
        const r = await q.query(`SELECT ${cols} FROM ${t('runs')}${byKey(d)} WHERE org_id = $1 AND run_id IN (${list}) ORDER BY run_id${lock}${skip ? ' SKIP LOCKED' : ''}`, [orgId, ...some]);
        for (const x of r.rows) out.set(text(x.run_id), runOf(x));
        // Fewer than asked for: gone, or skipped because another transaction holds one (a plain read tells).
        if (skip && r.rows.length < some.length && (await q.query(`SELECT COUNT(*) AS n FROM ${t('runs')} WHERE org_id = $1 AND run_id IN (${list})`, [orgId, ...some])).rows.some((x) => Number(x.n) > r.rows.length)) return undefined;
      }
      return out;
    },
    async endsOutside(ids) {
      const mine = new Set(ids);
      const out = new Set<string>();
      for (const [some, list] of idPages(ids)) {
        for (const x of (await q.query(`SELECT DISTINCT run_id FROM ${t('questions')} WHERE org_id = $1 AND run_id IN (${list}) AND ${d.id('kind')} = 'outcome' AND status = 'answered'`, [orgId, ...some])).rows) out.add(text(x.run_id));
        for (const x of (await q.query(`SELECT DISTINCT run_id, request_root_id FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id IN (${list}) AND source_scope_kind IS NULL AND state IN ('given_back', 'running', 'suspended')`, [orgId, ...some])).rows) {
          if (!mine.has(text(x.request_root_id))) out.add(text(x.run_id));
        }
      }
      return [...out].sort();
    },
    async executedOutside(ids) {
      const mine = new Set(ids);
      const out: RowKey[] = [];
      for (const [some, list] of idPages(ids)) {
        const r = await q.query(`SELECT source_scope_kind, source_scope_id, source_tool_name, source_key_hash FROM ${t('tool_calls')} `
          + `WHERE org_id = $1 AND run_id IN (${list}) AND source_scope_kind = 'request' AND ran_by_run_id = run_id AND ran_by_tool_call_id = tool_call_id`, [orgId, ...some]);
        for (const x of r.rows) {
          const k = { scopeKind: text(x.source_scope_kind), scopeId: text(x.source_scope_id), toolName: text(x.source_tool_name), keyHash: d.readBytes(x.source_key_hash)! };
          if (!mine.has(k.scopeId)) out.push(k);
        }
      }
      return out;
    },
    async worksOf(ids) {
      const out = new Map<string, { workKey: string | null; workScopeKind: string | null }>();
      for (const [some, list] of idPages(ids)) {
        for (const x of (await q.query(`SELECT run_id, work_key, work_scope_kind FROM ${t('run_details')} WHERE org_id = $1 AND run_id IN (${list}) AND work_key IS NOT NULL`, [orgId, ...some])).rows) out.set(text(x.run_id), { workKey: d.readText(x.work_key), workScopeKind: d.readText(x.work_scope_kind) });
      }
      return out;
    },
    async deleteTreeRows(ids, later) {
      if (!later) return deleteRowsOf(q, orgId, ids, REMOVED_TABLES, fires);
      await deleteRowsOf(q, orgId, ids, NOW_TABLES, fires);
      for (const [some, list] of idPages(ids)) {
        // A run's scores are read organization-wide, by no run: they go with the runs.
        await deleteMany(q, 'steps', `org_id = $1 AND owner_kind = 'run' AND owner_id IN (${list}) AND ${d.id('kind')} = 'eval'`, [orgId, ...some]);
        // THE MARK of rows still to go: a `run_details` row with no run, under an `erased` tombstone. A run without one gets one.
        await q.query(`INSERT INTO ${t('run_details')} (org_id, run_id, created_at) SELECT r.org_id, r.run_id, ${d.storeNow} FROM ${t('runs')} r WHERE r.org_id = $1 AND r.run_id IN (${list}) `
          + `AND NOT EXISTS (SELECT 1 FROM ${t('run_details')} x WHERE x.org_id = r.org_id AND x.run_id = r.run_id)`, [orgId, ...some]);
      }
    },
    async deleteRows(list) {
      const sorted = [...list].sort((a, b) => cmp(a.scopeId, b.scopeId) || cmp(a.toolName, b.toolName) || Buffer.compare(a.keyHash, b.keyHash));
      for (let n = 0; n < sorted.length; n += 100) {
        const some = sorted.slice(n, n + 100);
        const params = some.flatMap((k) => [k.scopeId, k.toolName, d.bindBytes(k.keyHash)]);
        const any = (tool: string, hash: string) => some.map((_, k) => `(scope_id = $${k * 3 + 2} AND ${tool} = $${k * 3 + 3} AND ${hash} = $${k * 3 + 4})`).join(' OR ');
        for (const k of some) q.locks.note('call_claims', [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName, k.keyHash.toString('hex')], 'exclusive');
        await deleteMany(q, 'call_claims', `org_id = $1 AND ${d.id('kind')} = 'idem' AND scope_kind = 'request' AND (${any('tool_name', 'key_hash')})`, [orgId, ...params]);
        await deleteMany(q, 'tool_call_late_reports', `org_id = $1 AND claim_kind = 'idem' AND scope_kind = 'request' AND (${any('claim_tool_name', 'claim_key_hash')})`, [orgId, ...params], 'gnl_tool_call_late_reports_scope');
      }
    },
    async deleteRunRows(ids, retention) {
      let n = 0;
      for (const [some, list] of idPages(ids)) {
        const p = some.length + 2;
        const cond = retention ? ` AND held_by_owner = ${d.boolParam(`$${p}`)} AND owner_recorded = ${d.boolParam(`$${p + 1}`)}` : '';
        n += await deleteMany(q, 'runs', `org_id = $1 AND run_id IN (${list})${cond}`, [orgId, ...some, ...(retention ? [d.bindBool(false), d.bindBool(true)] : [])]);
      }
      return n;
    },
    async uncount(runs) {
      const by = new Map<string, number>();
      for (const r of runs) { const k = JSON.stringify([r.status, runShard(r.runId)]); by.set(k, (by.get(k) ?? 0) + 1); }
      const moves = [...by].map(([k, n]) => [...(JSON.parse(k) as [string, number]), n] as const).sort((a, b) => cmp(a[0], b[0]) || a[1] - b[1]);
      for (const [status, shard, n] of moves) {
        q.locks.note('org_run_counts', [orgId, status, shard], 'exclusive');
        const c = d.id('count');
        await q.query(`INSERT INTO ${t('org_run_counts')} (org_id, status, shard, ${c}) VALUES ($1, $2, $3, $4) ${isMysql(d) ? `ON DUPLICATE KEY UPDATE ${c} = ${c} + $4` : `ON CONFLICT (org_id, status, shard) DO UPDATE SET ${c} = ${t('org_run_counts')}.${c} + excluded.${c}`}`, [orgId, status, d.bindInt(shard), d.bindInt(-n)]);
      }
    },
    tombstones: (list) => writeTombstonesIn(q, keys, orgId, list),
    deleteDetails: (ids) => deleteRowsOf(q, orgId, ids, [{ table: 'run_details', of: 'run_id' }], fires),
    closeTombstones: (list) => closeTombstonesIn(q, keys, orgId, list),
    dropTombstones: (ids) => dropTombstonesIn(q, keys, orgId, ids),
  };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

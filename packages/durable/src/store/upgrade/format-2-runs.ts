// THE RUNS' STATUS IN FORMAT 2 (the step `format-2`, format-2.ts): A RUN THAT ENDED READS ITS ENDING. Format 1 derived
// `suspended` over a recorded `failed` or `completed` while a run it had delegated still waited; format 2's expression asks the
// ending first (store/ddl/generate.py STATUS_EXPR, admission/rules.ts `deriveStatus`). Two parts, both here:
//
//   THE EXPRESSION. `runs.status` is a STORED generated column on the SQL servers, so the new expression means every row of
//   `runs` is written again, once. SQLite's table rebuild and MySQL/MariaDB's ALTER that brings the CHECKs already write the
//   table again: there the expression goes with them and costs nothing more. Postgres would not (its CHECKs are catalog
//   changes): the table is rewritten under ACCESS EXCLUSIVE (SET EXPRESSION since 17; before, the column is dropped and added
//   in one ALTER and the indexes that name it are made again from their own text). MongoDB keeps `status` as a field: the
//   documents whose status changes are updated, found through `runs_open_across`.
//
//   WHAT WAS COUNTED BY THE OLD MEANING (`countRunsAgain`), after every table is in format 2:
//     (1) a workflow that failed, was started again through `storage.runs` and now waits: 0.19 left the outcome `failed` on it
//         (its suspend came after that ending, `last_activity_at > outcome_at`), and it would now read `failed` and leave the
//         list of what waits. Its outcome becomes `running`, as this version's own entry writes it;
//     (2) `waiting_children` counts the delegated runs whose status is `suspended`: a child that ended over a waiting run of
//         its own is no longer one, so its parent waits for one less (with `suspended_count`), level by level;
//     (3) `questions.listed`: an approval is listed while its run is `suspended`;
//     (4) `org_run_counts`: brought to a recount of the runs by organization and status.
//   Each is computed from the rows as they are, never from what the step did before: a call after a kill does what is left, and
//   a second one changes nothing. No run, question, step, call or answer is removed, and no recorded ending is changed but (1).
import type { SqlEngine, SqlQuery } from '../sql-dialect/dialect.js';
import { mongoLong, readMongoWhole, type MongoEngine } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { mongoStatusExpr } from '../admission/rules.js';

/** What `countRunsAgain` changed: rows of `runs`, `questions` and `org_run_counts`. */
export interface RunsRecounted { readonly reopened: number; readonly waits: number; readonly questions: number; readonly counts: number }

/** The generated text's `status` line of `gnl_runs` (its whole column definition), and the expression in it. */
export function statusColumn(create: string): { readonly definition: string; readonly expression: string } | undefined {
  const m = /^  (["`]status["`] [A-Za-z0-9()]+ GENERATED ALWAYS AS \((.*)\) STORED),?$/m.exec(create);
  return m ? { definition: m[1]!, expression: m[2]! } : undefined;
}

/**
 * Whether two forms of the expression say the same: their text values, in order. A server writes an expression in its own form
 * (casts, charset marks, parentheses, `\'` for a quote); the values and their order are what tells the two formats' apart.
 */
export function sameStatusExpression(live: string | undefined, generated: string): boolean {
  const values = (x: string) => JSON.stringify(x.replace(/\\'/g, "'").match(/'(?:[^']|'')*'/g) ?? []);
  return live !== undefined && values(live) === values(generated);
}

const text = (v: unknown): string => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v));

/** The expression as the server holds it; undefined with no such column. */
export async function serverStatusExpression(q: SqlQuery, dialect: 'postgres' | 'mysql' | 'mariadb'): Promise<string | undefined> {
  const r = await q(dialect === 'postgres'
    ? `SELECT pg_get_expr(d.adbin, d.adrelid) AS e FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum JOIN pg_class c ON c.oid = d.adrelid JOIN pg_namespace n ON n.oid = c.relnamespace `
      + `WHERE n.nspname = current_schema() AND c.relname = 'gnl_runs' AND a.attname = 'status'`
    : `SELECT GENERATION_EXPRESSION AS e FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'gnl_runs' AND COLUMN_NAME = 'status'`);
  return r.rows[0]?.e === undefined || r.rows[0].e === null ? undefined : text(r.rows[0].e);
}

const pgVersion = async (q: SqlQuery): Promise<number> => Number(text((await q(`SELECT current_setting('server_version_num') AS v`)).rows[0]!.v));
const PG_STATUS = `x.refclassid = 'pg_class'::regclass AND x.refobjid = c.oid AND x.refobjsubid = a.attnum`;
const PG_RUNS = `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'status' JOIN pg_depend x ON ${PG_STATUS}`;

/**
 * What Postgres before 17 cannot go around, one sentence each: a view that reads `gnl_runs.status` (the column is dropped and
 * added there; 17 changes its expression in place). Asked before anything changes.
 */
export async function postgresStatusStops(q: SqlQuery): Promise<string[]> {
  if ((await pgVersion(q)) >= 170000) return [];
  const r = await q(`SELECT DISTINCT v.oid::regclass::text AS v FROM ${PG_RUNS} JOIN pg_rewrite w ON x.classid = 'pg_rewrite'::regclass AND w.oid = x.objid JOIN pg_class v ON v.oid = w.ev_class `
    + `WHERE n.nspname = current_schema() AND c.relname = 'gnl_runs' ORDER BY 1`);
  return r.rows.map((x) => `the view ${text(x.v)} reads gnl_runs.status, and this Postgres (before 17) has to drop that column and add it again: drop the view (keep its text: SELECT pg_get_viewdef('${text(x.v).replaceAll("'", "''")}'::regclass)), and make it again after the upgrade`);
}

/** Postgres: the new expression, in the caller's transaction (`gnl_runs` rewritten under ACCESS EXCLUSIVE). */
export async function postgresStatus(q: SqlQuery, create: string): Promise<void> {
  const want = statusColumn(create)!;
  if ((await pgVersion(q)) >= 170000) {
    await q(`ALTER TABLE "gnl_runs" ALTER COLUMN "status" SET EXPRESSION AS (${want.expression})`);
    return;
  }
  // The indexes that name the column (a key column, or in their WHERE) go with it: the store's two and any of the operator's.
  const indexes = (await q(`SELECT DISTINCT pg_get_indexdef(i.oid) AS d FROM ${PG_RUNS} JOIN pg_class i ON x.classid = 'pg_class'::regclass AND i.oid = x.objid AND i.relkind = 'i' `
    + `WHERE n.nspname = current_schema() AND c.relname = 'gnl_runs' ORDER BY 1`)).rows.map((x) => text(x.d));
  await q(`ALTER TABLE "gnl_runs" DROP COLUMN "status", ADD COLUMN ${want.definition}`);
  for (const def of indexes) await q(def);
}

const DELEGATED_KINDS = ['sub_agent', 'workflow_tool', 'network_step'];

/** WHAT WAS COUNTED BY THE OLD MEANING, on a store whose tables are all in format 2 (the head of this file). */
export function countRunsAgain(raw: Engine): Promise<RunsRecounted> {
  return raw.family === 'mongo' ? countInMongo(raw) : countInSql(raw);
}

/** Runs in one statement of the correction. */
const PAGE = 500;

/** One transaction: rows alone, no table changes. */
async function countInSql(raw: SqlEngine): Promise<RunsRecounted> {
  const d = raw.dialect;
  const t = (s: string) => d.table(s);
  return raw.transaction(async (tx) => {
    const q = tx.query;
    // The role's own `statement_timeout` is a limit for the application's queries (format-2.ts, POSTGRES).
    if (d.name === 'postgres') await q('SET LOCAL statement_timeout = 0');
    const kind = d.id('kind');
    const { tables } = await raw.catalog(q); // a table the store does not hold (one lost, or a part of a store) has nothing counted
    const reopened = (await q(`UPDATE ${t('runs')} SET outcome = 'running', outcome_error = NULL, ended_at = NULL, completion_delivered_at = NULL `
      + `WHERE ${kind} = 'workflow' AND outcome = 'failed' AND wf_status = 'suspended' AND canceled_at IS NULL AND suspended_count > waiting_children AND last_activity_at > outcome_at`)).rowCount;
    let waits = 0;
    const waiting = `(SELECT COUNT(*) FROM ${t('runs')} c WHERE c.org_id = p.org_id AND c.parent_run_id = p.run_id AND c.run_id <> p.run_id AND c.started_by IN (${DELEGATED_KINDS.map((x) => `'${x}'`).join(', ')}) AND c.status = 'suspended')`;
    for (;;) {
      const off = (await q(`SELECT org_id, run_id, n FROM (SELECT p.org_id, p.run_id, p.waiting_children, ${waiting} AS n FROM ${t('runs')} p WHERE p.waiting_children > 0) w WHERE n <> waiting_children`)).rows;
      if (!off.length) break;
      // By organization and count, `PAGE` runs a statement. The count first: MySQL assigns left to right.
      const alike = new Map<string, { orgId: string; n: number; ids: string[] }>();
      for (const x of off) {
        const [orgId, n] = [d.readText(x.org_id)!, Number(d.readInt(x.n))];
        const k = JSON.stringify([orgId, n]);
        const has = alike.get(k) ?? { orgId, n, ids: [] };
        has.ids.push(d.readText(x.run_id)!);
        alike.set(k, has);
      }
      for (const { orgId, n, ids } of alike.values()) for (let at = 0; at < ids.length; at += PAGE) {
        const some = ids.slice(at, at + PAGE);
        await q(`UPDATE ${t('runs')} SET suspended_count = suspended_count - waiting_children + $2, waiting_children = $2 WHERE org_id = $1 AND run_id IN (${some.map((_, i) => `$${i + 3}`).join(', ')})`, [orgId, d.bindInt(n), ...some]);
      }
      waits += off.length;
    }
    const questions = !tables.has('questions') ? 0 : (await q(`UPDATE ${t('questions')} SET listed = ${d.boolParam('$1')} WHERE listed = ${d.boolParam('$2')} AND ${kind} <> 'outcome' `
      + `AND NOT EXISTS (SELECT 1 FROM ${t('runs')} r WHERE r.org_id = ${t('questions')}.org_id AND r.run_id = ${t('questions')}.run_id AND r.status = 'suspended')`, [d.bindBool(false), d.bindBool(true)])).rowCount;
    if (!tables.has('org_run_counts')) return { reopened, waits, questions, counts: 0 };
    const count = d.id('count');
    const runs = (await q(`SELECT org_id, status, COUNT(*) AS n FROM ${t('runs')} GROUP BY org_id, status`)).rows.map((x) => ({ orgId: d.readText(x.org_id)!, status: d.readText(x.status)!, n: Number(d.readInt(x.n)) }));
    const have = (await q(`SELECT org_id, status, shard, ${count} AS n FROM ${t('org_run_counts')}`)).rows.map((x) => ({ orgId: d.readText(x.org_id)!, status: d.readText(x.status)!, shard: Number(d.readInt(x.shard)), n: Number(d.readInt(x.n)) }));
    const moves = countMoves(runs, have);
    for (const m of moves) {
      await q(m.fresh ? `INSERT INTO ${t('org_run_counts')} (org_id, status, shard, ${count}) VALUES ($1, $2, $3, $4)` : `UPDATE ${t('org_run_counts')} SET ${count} = ${count} + $4 WHERE org_id = $1 AND status = $2 AND shard = $3`,
        [m.orgId, m.status, d.bindInt(m.shard), d.bindInt(m.by)]);
    }
    return { reopened, waits, questions, counts: moves.length };
  }, { label: 'format-2' });
}

interface Counted { readonly orgId: string; readonly status: string; readonly n: number }
/**
 * What brings the counts to the recount. A count is the SUM of its shards, so a difference is put on the shards that are
 * there (what is taken off, from the largest first, so none falls below zero), and nothing is written where the sum is right.
 */
function countMoves(runs: readonly Counted[], have: ReadonlyArray<Counted & { readonly shard: number }>): Array<{ readonly orgId: string; readonly status: string; readonly shard: number; readonly by: number; readonly fresh: boolean }> {
  const key = (x: Counted) => JSON.stringify([x.orgId, x.status]);
  const want = new Map(runs.map((x) => [key(x), x]));
  const shards = new Map<string, Array<Counted & { shard: number }>>();
  for (const x of have) { const has = shards.get(key(x)); if (has) has.push(x); else shards.set(key(x), [x]); }
  return [...new Set([...want.keys(), ...shards.keys()])].sort().flatMap((k) => {
    const [orgId, status] = JSON.parse(k) as [string, string];
    const rows = [...(shards.get(k) ?? [])].sort((a, b) => b.n - a.n);
    let by = (want.get(k)?.n ?? 0) - rows.reduce((n, x) => n + x.n, 0);
    if (by === 0) return [];
    if (!rows.length) return [{ orgId, status, shard: 0, by, fresh: true }];
    const out: Array<{ orgId: string; status: string; shard: number; by: number; fresh: boolean }> = [];
    for (const [i, x] of rows.entries()) {
      const take = by > 0 || i === rows.length - 1 ? by : Math.max(by, -Math.max(0, x.n));
      if (take !== 0) out.push({ orgId, status, shard: x.shard, by: take, fresh: false });
      by -= take;
      if (by === 0) break;
    }
    return out;
  });
}

type Doc = Record<string, any>;
/** On MongoDB each part is a write of its own: the first call after a kill starts again from the documents as they are. */
async function countInMongo(raw: MongoEngine): Promise<RunsRecounted> {
  const c = (s: string) => raw.db.collection(`gnl_${s}`);
  const status = { $set: { status: mongoStatusExpr } };
  // The current status leads: both are read through `runs_open_across`.
  const reopened = (await c('runs').updateMany(
    { status: { $in: ['suspended', 'failed'] }, kind: 'workflow', outcome: 'failed', wf_status: 'suspended', canceled_at: null, $expr: { $and: [{ $gt: ['$suspended_count', { $ifNull: ['$waiting_children', 0] }] }, { $gt: ['$last_activity_at', '$outcome_at'] }] } },
    [{ $set: { outcome: 'running', outcome_error: null, ended_at: null, completion_delivered_at: null } }, status])).modifiedCount as number;
  await c('runs').updateMany({ status: 'suspended', outcome: { $in: ['failed', 'completed', 'canceled'] } }, [status]);
  let waits = 0;
  // Those that count a waiting child, read once: none starts to in this step.
  const parents: Doc[] = await c('runs').find({ waiting_children: { $gt: 0 } }, { projection: { org_id: 1, run_id: 1, waiting_children: 1 } }).toArray();
  for (let moved = true; moved;) {
    moved = false;
    for (let at = 0; at < parents.length; at += PAGE) {
      const page = parents.slice(at, at + PAGE);
      const waiting = new Map<string, number>();
      const byOrg = new Map<string, string[]>();
      for (const p of page) { const ids = byOrg.get(p.org_id); if (ids) ids.push(p.run_id); else byOrg.set(p.org_id, [p.run_id]); }
      for (const [org, ids] of byOrg) {
        const counted: Doc[] = await c('runs').aggregate([
          { $match: { org_id: org, parent_run_id: { $in: ids }, started_by: { $in: DELEGATED_KINDS }, status: 'suspended', $expr: { $ne: ['$run_id', '$parent_run_id'] } } },
          { $group: { _id: '$parent_run_id', n: { $sum: 1 } } },
        ]).toArray();
        for (const x of counted) waiting.set(JSON.stringify([org, x._id]), Number(x.n));
      }
      const off = page.map((p) => ({ p, n: waiting.get(JSON.stringify([p.org_id, p.run_id])) ?? 0 })).filter(({ p, n }) => n !== readMongoWhole(p.waiting_children)!);
      if (!off.length) continue;
      // Never below zero: no CHECK here holds `waiting_children` under `suspended_count`, and one bad count must not stop an upgrade.
      await c('runs').bulkWrite(off.map(({ p, n }) => ({ updateOne: { filter: { org_id: p.org_id, run_id: p.run_id }, update: [{ $set: { suspended_count: { $add: [{ $max: [mongoLong('suspended_count', 0), { $subtract: ['$suspended_count', '$waiting_children'] }] }, mongoLong('waiting_children', n)] }, waiting_children: mongoLong('waiting_children', n) } }, status] } })), { ordered: true });
      for (const { p, n } of off) p.waiting_children = n;
      moved = true;
      waits += off.length;
    }
  }
  let questions = 0;
  for (let last: unknown; ;) {
    const page: Doc[] = await c('questions').find({ listed: true, kind: { $ne: 'outcome' }, ...(last === undefined ? {} : { _id: { $gt: last } }) }, { projection: { org_id: 1, run_id: 1 }, sort: { _id: 1 }, limit: 1000 }).toArray();
    if (!page.length) break;
    last = page[page.length - 1]!._id;
    const byOrg = new Map<string, Set<string>>();
    for (const x of page) byOrg.set(x.org_id, (byOrg.get(x.org_id) ?? new Set<string>()).add(x.run_id));
    const waitingRuns = new Set<string>();
    for (const [org, ids] of byOrg) for (const r of (await c('runs').find({ org_id: org, run_id: { $in: [...ids] }, status: 'suspended' }, { projection: { org_id: 1, run_id: 1 } }).toArray()) as Doc[]) waitingRuns.add(JSON.stringify([r.org_id, r.run_id]));
    const off = page.filter((x) => !waitingRuns.has(JSON.stringify([x.org_id, x.run_id])));
    if (off.length) questions += (await c('questions').updateMany({ _id: { $in: off.map((x) => x._id) } }, { $set: { listed: false } })).modifiedCount as number;
  }
  const runs = ((await c('runs').aggregate([{ $group: { _id: { o: '$org_id', s: '$status' }, n: { $sum: 1 } } }], { allowDiskUse: true }).toArray()) as Doc[]).map((x) => ({ orgId: x._id.o as string, status: x._id.s as string, n: Number(x.n) }));
  const have = ((await c('org_run_counts').find({}).toArray()) as Doc[]).map((x) => ({ orgId: x.org_id as string, status: x.status as string, shard: readMongoWhole(x.shard)!, n: readMongoWhole(x.count)! }));
  const moves = countMoves(runs, have);
  if (moves.length) {
    await c('org_run_counts').bulkWrite(moves.map((m) => ({ updateOne: { filter: { org_id: m.orgId, status: m.status, shard: mongoLong('shard', m.shard) }, update: { $inc: { count: mongoLong('count', m.by) } }, upsert: true } })), { ordered: true });
  }
  return { reopened, waits, questions, counts: moves.length };
}

// The read side on the SQL stores (plan A14): one statement per read, each on the index the design names (§9b package
// 5): "my runs" on `runs (org_id, subject_id, created_at, run_id)` (top level: the partial `_top`), a status on
// `runs_open` (its predicate repeated word for word, E5), a thread on `runs_thread`, an agent on `runs_entity`, the rest
// on `runs_created`; the feed on `run_changes (org_id, changed_at, run_id)`; the inbox on `questions_inbox` with
// `listed` equal; the live spend on `runs_live`. Every keyset continues with the EXPANDED form
// `t >= :a AND (t > :a OR id > :b)` (§9b 6: a page boundary inside equal stamps neither loops nor skips; MySQL and
// SQLite stamps tie), the inbox's four-part key with a row value on Postgres and SQLite (LD7) and expanded on MySQL.
// Times are read exactly (`exactTimeRead`) and bound back exactly (`exactTimeBind`). Reads only: no transaction.
import type { KeyRing } from '../keys.js';
import { tablesOf } from '../scheduler/installed.js';
import type { Row, SqlDialect, SqlEngine } from '../sql-dialect/dialect.js';
import { whileRunIs } from '../sql-helpers.js';
import { moneyToNano, payloadOf, type Money } from '../values.js';
import { displayMillis as displayOf, type ExactTime } from '../time.js';
import { awaitsKeyOf, byClaim, byteOrder, doubtfulStep, OPEN_STATUSES, OUTCOME_WAIT, prefixUpper, STATUSES, type RunRow } from './rules.js';
import { stepInDoubt } from '../tool-calls/doubt.js';
import type { IdRange, InboxRow, PendingRow, ExecRow, ReadsImpl, ReadView, RunAfter, RunFilter } from './ops.js';
import { sqlRecordReads } from './records-sql.js';
import type { ConsumerView, InboxItem, ReadRunStatus } from './types.js';

/** The SELECT list of a run's summary (`r` the run, `dt` its details joined by key). */
function runCols(d: SqlDialect): string {
  return `r.org_id, r.run_id, r.status, r.model_steps, r.tool_calls, r.thread_id, r.${d.id('kind')} AS ${d.id('kind')}, r.entity_name, r.subject_id, r.parent_run_id, r.family_root_id, r.suspended_count, r.waiting_children, dt.work_key, `
    + `${d.exactTimeRead('r.created_at')} AS created_at`;
}

function runOf(d: SqlDialect, x: Row): RunRow {
  return {
    orgId: d.readText(x.org_id) ?? '', runId: d.readText(x.run_id)!, status: d.readText(x.status) as ReadRunStatus, modelSteps: d.readInt(x.model_steps)!, toolCalls: d.readInt(x.tool_calls)!,
    threadId: d.readText(x.thread_id), kind: d.readText(x.kind), entityName: d.readText(x.entity_name), subjectId: d.readText(x.subject_id),
    parentRunId: d.readText(x.parent_run_id), familyRootId: d.readText(x.family_root_id), workKey: d.readText(x.work_key), waitingChildren: d.readInt(x.waiting_children) ?? 0, ownWaits: (d.readInt(x.suspended_count) ?? 0) - (d.readInt(x.waiting_children) ?? 0), createdAt: d.readTime(x.created_at)!,
  };
}

/** Epoch milliseconds as the store's time type (the feed's `since`, display milliseconds by today's contract). */
function msTime(d: SqlDialect, p: string): string {
  switch (d.name) {
    case 'sqlite': return `CAST(${p} AS INTEGER)`;
    case 'postgres': return `to_timestamp(CAST(${p} AS double precision) / 1000.0)`;
    default: return `TIMESTAMPADD(MICROSECOND, ${p} * 1000, TIMESTAMP '1970-01-01 00:00:00')`;
  }
}

/** The stored length in bytes of a text or JSON column (`readRunStats`' `bytes`). */
function byteLength(d: SqlDialect, c: string): string {
  switch (d.name) {
    case 'sqlite': return `COALESCE(length(CAST(${c} AS BLOB)), 0)`;
    case 'postgres': return `COALESCE(octet_length(CAST(${c} AS text)), 0)`;
    default: return `COALESCE(LENGTH(CAST(${c} AS CHAR)), 0)`;
  }
}

const parse = (s: string | null): unknown => (s === null ? null : JSON.parse(s));
/** A question's prompt and a call's result: opaque payloads (PL132). */
const payloadOrNull = (s: string | null): unknown => (s === null ? null : payloadOf(s));

export function sqlReads(engine: SqlEngine, _keys: KeyRing): ReadsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const join = `${t('runs')} r LEFT JOIN ${t('run_details')} dt ON dt.org_id = r.org_id AND dt.run_id = r.run_id`;

  /** A statement's builder: `$n` placeholders in order. */
  const builder = () => {
    const params: unknown[] = [];
    return { params, p: (v: unknown) => { params.push(v); return `$${params.length}`; }, time: (v: ExactTime) => { params.push(d.bindTime(v)); return d.exactTimeBind(`$${params.length}`); } };
  };
  /** The run filter's WHERE terms (each its own term, so the planner sees the partial indexes' predicates as written). */
  const runWhere = (b: ReturnType<typeof builder>, v: ReadView, f: RunFilter): string[] => {
    // An open-status read walks `runs_open` (org_id, status, created_at, run_id) for one organization, and
    // `runs_open_across` (status, created_at, org_id, run_id) across organizations: each in its page's order.
    const w = [orgWhere(b, v, 'r')];
    if (v.person !== undefined) w.push(`r.owner_kind = 'user'`, `r.subject_id = ${b.p(v.person)}`);
    if (f.statuses && f.statuses.length < STATUSES.length) {
      const lits = f.statuses.map((s) => `'${s}'`).join(', ');
      // A set with no 'completed' run reads `runs_open`: its predicate, word for word (E5), then the set. The predicate
      // is the status alone, the one the list shows: a run canceled before it was admitted is found as it is listed.
      if (f.statuses.every((s) => OPEN_STATUSES.includes(s))) w.push(`r.status <> 'completed'`);
      w.push(`r.status IN (${lits})`);
    }
    // The agent's index is `runs_entity`: on SQLite the kind's term is kept off the partial `runs_kind` (`+`), which
    // the planner would walk in the same order but over every agent run, filtering by name.
    if (f.agent !== undefined) w.push(`${d.name === 'sqlite' ? '+' : ''}r.${d.id('kind')} = 'agent'`, `r.entity_name = ${b.p(f.agent)}`);
    if (f.resourceId !== undefined) w.push(`r.subject_id = ${b.p(f.resourceId)}`);
    if (f.threadId !== undefined) w.push(`r.thread_id = ${b.p(f.threadId)}`);
    if (f.topLevel) w.push('r.parent_run_id IS NULL');
    // The work key: its digest's index on `run_details` drives the read (the outer table, `wk`, of `runsFrom`).
    if (f.workKey) w.push(`wk.work_key_hash = ${b.p(d.bindBytes(f.workKey.hash))}`, `wk.work_key = ${b.p(f.workKey.text)}`);
    if (f.ids) w.push(`r.run_id IN (${f.ids.map((x) => b.p(x)).join(', ')})`);
    if (f.idRange) {
      w.push(`r.run_id >= ${b.p(f.idRange.from)}`);
      if (f.idRange.below !== undefined) w.push(`r.run_id < ${b.p(f.idRange.below)}`);
    }
    return w;
  };
  /** The organization term of a view: its one organization, or (across) the root's runs and the others' ranges. */
  const orgWhere = (b: ReturnType<typeof builder>, v: ReadView, a: string): string => {
    if (!v.across) return `${a}.org_id = ${b.p(v.orgId)}`;
    const range = (col: string, x: IdRange) => `${col} >= ${b.p(x.from)}${x.below !== undefined ? ` AND ${col} < ${b.p(x.below)}` : ''}`;
    const parts: string[] = [];
    const { root, orgs } = v.across;
    if (root !== false) parts.push(root === true ? `${a}.org_id = ${b.p('')}` : `(${a}.org_id = ${b.p('')} AND ${range(`${a}.run_id`, root)})`);
    if (orgs !== false) parts.push(orgs === true ? `${a}.org_id <> ${b.p('')}` : `(${a}.org_id <> ${b.p('')} AND ${range(`${a}.org_id`, orgs)})`);
    return parts.length === 0 ? '1 = 0' : parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`;
  };
  /** The FROM of a run read: the run and its details by key; for a work key, the details' digest index first. */
  const runsFrom = (f: RunFilter) => (f.workKey
    ? `${t('run_details')} wk CROSS JOIN ${t('runs')} r LEFT JOIN ${t('run_details')} dt ON dt.org_id = r.org_id AND dt.run_id = r.run_id`
    : join);
  const runsOnce = async (v: ReadView, f: RunFilter, page: { readonly desc: boolean; readonly after?: RunAfter; readonly take?: number }): Promise<RunRow[]> => {
    const b = builder();
    const w = runWhere(b, v, f);
    // CROSS JOIN keeps `wk` the outer table on SQLite (its planner would walk `runs_created` for the order); the join's terms are here.
    if (f.workKey) w.unshift(`wk.org_id = ${b.p(v.orgId)}`, 'r.run_id = wk.run_id');
    if (page.after) w.push(keyset(b, 'r', 'created_at', page.after, page.desc, !!v.across));
    const dir = page.desc ? 'DESC' : 'ASC';
    const lim = page.take === undefined ? '' : ` LIMIT ${Math.trunc(page.take)}`;
    const org = v.across ? `r.org_id ${dir}, ` : '';
    const r = await engine.query(`SELECT ${runCols(d)} FROM ${runsFrom(f)} WHERE ${w.join(' AND ')} ORDER BY r.created_at ${dir}, ${org}r.run_id ${dir}${lim}`, b.params);
    return r.rows.map((x) => runOf(d, x));
  };
  /** Two exact times of this store, in order (SQLite's integer, Postgres's and MySQL's fixed-width UTC text). */
  const cmpTime = (a: ExactTime, b: ExactTime): number => {
    const x = a.raw; const y = b.raw;
    if (typeof x === 'bigint' && typeof y === 'bigint') return x < y ? -1 : x > y ? 1 : 0;
    return String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
  };
  /**
   * After `after` in the page's order: `(t, run_id)`, or `(t, org_id, run_id)` across organizations; at it when
   * `inclusive`. A display millisecond (`{ ms }`) is that millisecond's first instant: every run of it after the
   * position's run id is read, and (when the store keeps finer times) every later instant of it too.
   */
  const keyset = (b: ReturnType<typeof builder>, a: string, col: string, after: RunAfter, desc: boolean, across: boolean): string => {
    const t = `${a}.${col}`;
    const lt = desc ? '<' : '>';
    const id = b.p(after.runId);
    const idCmp = `${a}.run_id ${lt}${after.inclusive ? '=' : ''} ${id}`;
    const tie = across ? (() => { const o = b.p(after.orgId ?? ''); return `(${a}.org_id ${lt} ${o} OR (${a}.org_id = ${o} AND ${idCmp}))`; })() : idCmp;
    if ('ms' in after.at) {
      const m0 = msTime(d, b.p(d.bindInt(after.at.ms)));
      if (!desc) return `${t} >= ${m0} AND (${t} > ${m0} OR ${tie})`;
      // Descending from a millisecond: every run before it, and its own that are not past the position.
      const m1 = msTime(d, b.p(d.bindInt(after.at.ms + 1)));
      return `${t} < ${m1} AND (${t} <> ${m0} OR ${tie})`;
    }
    const at = b.time(after.at);
    return `${t} ${lt}= ${at} AND (${t} ${lt} ${at} OR ${tie})`;
  };

  return {
    ...sqlRecordReads(engine),
    family: d.family,
    async runs(v, f, page) {
      // A set of open statuses: one walk of `runs_open` per status (equality on `status`, so each is in the page's
      // order and stops at the page), merged here and cut at the page: at most (statuses × page) rows are read. One
      // statement with `status IN (…)` is not served in order by that index (the planner walks `runs_created` and filters).
      if (page.take !== undefined && f.statuses && f.statuses.length > 1 && f.statuses.length < STATUSES.length && f.statuses.every((x) => OPEN_STATUSES.includes(x))) {
        const parts = await Promise.all(f.statuses.map((st) => runsOnce(v, { ...f, statuses: [st] }, page)));
        const cmp = (a: RunRow, b: RunRow) => { const c = cmpTime(a.createdAt, b.createdAt) || (v.across ? byteOrder(a.orgId, b.orgId) : 0) || byteOrder(a.runId, b.runId); return page.desc ? -c : c; };
        return parts.flat().sort(cmp).slice(0, page.take);
      }
      return runsOnce(v, f, page);
    },
    async countRange(v, range) {
      const b = builder();
      const w = runWhere(b, v, { topLevel: false, ...(range ? { idRange: range } : {}) });
      const r = await engine.query(`SELECT COUNT(*) AS n FROM ${t('runs')} r WHERE ${w.join(' AND ')}`, b.params);
      return d.readInt(r.rows[0]!.n) ?? 0;
    },
    async counts(orgId) {
      const r = orgId === undefined
        ? await engine.query(`SELECT status, SUM(${d.id('count')}) AS n FROM ${t('org_run_counts')} GROUP BY status`, [])
        : await engine.query(`SELECT status, SUM(${d.id('count')}) AS n FROM ${t('org_run_counts')} WHERE org_id = $1 GROUP BY status`, [orgId]);
      const out: Record<string, number> = {};
      for (const x of r.rows) out[d.readText(x.status)!] = d.readInt(x.n) ?? 0;
      return out;
    },
    async changes(v, range, from, take) {
      // THE CLOCK first (P5-13): one reading per poll; a row committed after it is read too, never one before it lost.
      const now = d.readTime((await engine.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS t`)).rows[0]!.t)!;
      const b = builder();
      const w = [orgWhere(b, v, 'c')];
      if (range) w.push(`c.run_id >= ${b.p(range.from)}`, ...(range.below !== undefined ? [`c.run_id < ${b.p(range.below)}`] : []));
      if (from.after) w.push(keyset(b, 'c', 'changed_at', from.after, false, !!v.across));
      else if (from.sinceMs !== undefined) w.push(`c.changed_at >= ${msTime(d, b.p(d.bindInt(from.sinceMs)))}`);
      const r = await engine.query(
        `SELECT ${runCols(d)}, ${d.exactTimeRead('c.changed_at')} AS changed_at FROM ${t('run_changes')} c JOIN ${t('runs')} r ON r.org_id = c.org_id AND r.run_id = c.run_id `
        + `LEFT JOIN ${t('run_details')} dt ON dt.org_id = c.org_id AND dt.run_id = c.run_id WHERE ${w.join(' AND ')} ORDER BY c.changed_at, ${v.across ? 'c.org_id, ' : ''}c.run_id LIMIT ${Math.trunc(take)}`,
        b.params,
      );
      return { now, rows: r.rows.map((x) => ({ run: runOf(d, x), changedAt: d.readTime(x.changed_at)! })) };
    },
    async changeAt(orgId, runId) {
      const r = await engine.query(`SELECT ${d.exactTimeRead('changed_at')} AS t FROM ${t('run_changes')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      return r.rows[0] ? d.readTime(r.rows[0].t) ?? undefined : undefined;
    },
    async inbox(v, after, take) {
      const b = builder();
      const w = [`q.org_id = ${b.p(v.orgId)}`, `q.listed = ${b.p(d.bindBool(true))}`];
      // LD9: an approval-kind row only while its run is `suspended`; an outcome row whatever its run's status (N4).
      w.push(`(q.${d.id('kind')} = 'outcome' OR r.status = 'suspended')`);
      if (v.person !== undefined) w.push(`r.owner_kind = 'user'`, `r.subject_id = ${b.p(v.person)}`);
      if (after) {
        const at = b.time(after.at); const id = b.p(after.runId); const h = b.p(d.bindBytes(Buffer.from(after.addressHash, 'hex'))); const n = b.p(d.bindInt(after.questionNo));
        w.push(d.name === 'mysql' || d.name === 'mariadb'
          ? `q.created_at >= ${at} AND (q.created_at > ${at} OR (q.run_id > ${id} OR (q.run_id = ${id} AND (q.call_address_hash > ${h} OR (q.call_address_hash = ${h} AND q.question_no > ${n})))))`
          : `(q.created_at, q.run_id, q.call_address_hash, q.question_no) > (${at}, ${id}, ${h}, ${n})`);
      }
      const r = await engine.query(
        `SELECT q.run_id, q.call_address_hash, q.question_no, q.question_id, q.call_id, q.${d.id('kind')} AS ${d.id('kind')}, q.status, q.needs, ${d.jsonRead('prompt', 'q')}, `
        + `q.alert_at, ${d.exactTimeRead('q.created_at')} AS created_at, ${d.exactTimeRead('r.last_activity_at')} AS last_activity_at, r.subject_id, dt.actor, dt.work_key, `
        + `c.tool_name, ${d.jsonRead('result', 'c')} `
        + `FROM ${t('questions')} q JOIN ${t('runs')} r ON r.org_id = q.org_id AND r.run_id = q.run_id `
        + `LEFT JOIN ${t('run_details')} dt ON dt.org_id = q.org_id AND dt.run_id = q.run_id `
        + `LEFT JOIN ${t('tool_calls')} c ON c.org_id = q.org_id AND c.run_id = q.run_id AND c.tool_call_id = q.call_id `
        + `WHERE ${w.join(' AND ')} ORDER BY q.created_at, q.run_id, q.call_address_hash, q.question_no LIMIT ${Math.trunc(take)}`,
        b.params,
      );
      return r.rows.map((x): InboxRow => {
        const created = d.readTime(x.created_at)!;
        const last = d.readTime(x.last_activity_at)!;
        return { createdAt: created, runId: d.readText(x.run_id)!, addressHash: d.readBytes(x.call_address_hash)!.toString('hex'), questionNo: d.readInt(x.question_no)!,
          item: inboxItem({ runId: d.readText(x.run_id)!, callId: d.readText(x.call_id)!, questionId: d.readText(x.question_id)!, kind: d.readText(x.kind)!, status: d.readText(x.status)!,
            needs: d.readText(x.needs)!, prompt: payloadOrNull(d.readText(x.prompt)), alerted: x.alert_at !== null && x.alert_at !== undefined, lastActivity: last, subjectId: d.readText(x.subject_id),
            actor: d.readText(x.actor), workKey: d.readText(x.work_key), toolName: d.readText(x.tool_name), result: payloadOrNull(d.readText(x.result)) }) };
      });
    },
    async usage(orgId, live) {
      const u = (await engine.query(`SELECT runs, total_tokens, cost_usd FROM ${t('org_usage')} WHERE org_id = $1`, [orgId])).rows[0];
      let tokens = u ? d.readInt(u.total_tokens)! : 0;
      let cost = u ? moneyToNano(d.readMoney(u.cost_usd)!) : 0n;
      if (live) {
        // `runs_live`: its predicate as written (E5); the spend not yet counted by an ending.
        const l = (await engine.query(
          `SELECT COUNT(*) AS n, SUM(total_tokens - counted_total_tokens) AS tk, SUM(cost_usd - counted_cost_usd) AS c FROM ${t('runs')} WHERE org_id = $1 AND ended_at IS NULL AND admitted_at IS NOT NULL`,
          [orgId],
        )).rows[0]!;
        if ((d.readInt(l.n) ?? 0) > 0) {
          tokens += d.readInt(l.tk) ?? 0;
          cost += l.c === null || l.c === undefined ? 0n : moneyToNano(d.readMoney(l.c) as Money);
        }
      }
      return { runsEnded: u ? d.readInt(u.runs)! : 0, tokens, costNano: cost };
    },
    async runOwner(orgId, runId) {
      const x = (await engine.query(`SELECT owner_kind, subject_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0];
      return x ? { ownerKind: d.readText(x.owner_kind)!, subjectId: d.readText(x.subject_id) } : undefined;
    },
    async runStats(orgId, runId) {
      // The rows "read a run" returns (steps/sql.ts `readRun`): the answered model steps, the calls with an `ord`.
      const s = (await engine.query(
        `SELECT COUNT(*) AS n, SUM(${byteLength(d, 'payload')}) AS b FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'model' AND ord IS NOT NULL AND payload IS NOT NULL`,
        [orgId, runId],
      )).rows[0]!;
      const c = (await engine.query(
        `SELECT COUNT(*) AS n, SUM(${byteLength(d, 'result')} + ${byteLength(d, 'error')}) AS b FROM ${t('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND ord IS NOT NULL`,
        [orgId, runId],
      )).rows[0]!;
      return { entries: (d.readInt(s.n) ?? 0) + (d.readInt(c.n) ?? 0), bytes: (d.readInt(s.b) ?? 0) + (d.readInt(c.b) ?? 0) };
    },
    async metrics(v) {
      const b = builder();
      const w = runWhere(b, v, { topLevel: false });
      const r = await engine.query(
        `SELECT ${runCols(d)}, ${d.exactTimeRead('dt.input_at')} AS input_at, ${d.exactTimeRead('r.ended_at')} AS ended_at, r.cost_usd, r.total_tokens `
        + `FROM ${join} WHERE ${w.join(' AND ')} ORDER BY r.created_at, r.run_id`,
        b.params,
      );
      return r.rows.map((x) => ({ run: runOf(d, x), inputAt: d.readTime(x.input_at), endedAt: d.readTime(x.ended_at), costUsd: d.readMoney(x.cost_usd)!, totalTokens: d.readInt(x.total_tokens)! }));
    },
    async stepsInDoubt(orgId, runId) {
      const params = runId === undefined ? [orgId] : [orgId, runId];
      const read = async (runs: string) => (await engine.query(
        `SELECT r.run_id, r.status, r.entity_name, r.parent_run_id, s.step_key, s.state, s.attempts, s.claim_ttl_ms, ${d.exactTimeRead('s.claim_started_at')} AS claimed_at, ${d.exactTimeRead(d.storeNow)} AS now_at `
        + `FROM ${t('runs')} r JOIN ${t('steps')} s ON s.org_id = r.org_id AND s.owner_kind = 'run' AND s.owner_id = r.run_id `
        + `WHERE r.org_id = $1${runId === undefined ? '' : ' AND r.run_id = $2'} AND r.${d.id('kind')} = 'workflow' AND ${runs} AND ${stepInDoubt(d)}`, params)).rows;
      // The open runs' index, then the runs an older version left with no outcome, which read `completed` (doubt.ts: every run that did not complete).
      const rows = [...await read(`r.status <> 'completed'`), ...await read(`r.status = 'completed' AND r.outcome IS NULL AND r.ended_at IS NULL AND r.admitted_at IS NOT NULL`)];
      const asked = new Map<string, unknown>();
      const ids = [...new Set(rows.map((x) => d.readText(x.run_id)!))];
      for (let n = 0; n < ids.length; n += 500) {
        const some = ids.slice(n, n + 500);
        for (const x of (await engine.query(`SELECT run_id, wait_key, ${d.jsonRead('reason')} FROM ${t('run_waits')} WHERE org_id = $1 AND run_id IN (${some.map((_, k) => `$${k + 2}`).join(', ')}) AND state = 'waiting'`, [orgId, ...some])).rows) {
          asked.set(JSON.stringify([d.readText(x.run_id), d.readText(x.wait_key)]), payloadOrNull(d.readText(x.reason)));
        }
      }
      return rows.map((x) => doubtfulStep({
        runId: d.readText(x.run_id)!, status: d.readText(x.status) as ReadRunStatus, workflow: d.readText(x.entity_name), parentRunId: d.readText(x.parent_run_id), stepKey: d.readText(x.step_key)!, state: d.readText(x.state) as 'running' | 'failed',
        attempts: d.readInt(x.attempts)!, claimTtlMs: d.readInt(x.claim_ttl_ms), claimedAt: displayOf(d.readTime(x.claimed_at)!), nowMs: displayOf(d.readTime(x.now_at)!),
      }, asked)).sort(byClaim);
    },
    async outcomeWaits(orgId, runId) {
      const r = await engine.query(`SELECT COUNT(*) AS n FROM ${t('run_waits')} WHERE org_id = $1 AND run_id = $2 AND state = 'waiting' AND wait_key >= $3 AND wait_key < $4`, [orgId, runId, OUTCOME_WAIT, prefixUpper(OUTCOME_WAIT)!]);
      return d.readInt(r.rows[0]!.n) ?? 0;
    },
    async pending(orgId) {
      const now = d.readTime((await engine.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS t`)).rows[0]!.t)!;
      const params: unknown[] = [];
      const org = orgId === undefined ? '' : (params.push(orgId), ' AND r.org_id = $1');
      const lastEvent = `(SELECT e.created_at FROM ${t('run_events')} e WHERE e.org_id = r.org_id AND e.run_id = r.run_id ORDER BY e.seq DESC LIMIT 1)`;
      // `gnl_runs_parked (exec_status, awaits_next_at)` serves the filter; the order is `(org_id, run_id)`, byte order.
      const r = await engine.query(
        `SELECT r.org_id, r.run_id, r.exec_status, r.holder_process_id, r.holder_hold_id, r.exec_last_holder, r.awaits_person, r.awaits_asks, `
        + `${d.exactTimeRead('r.awaits_next_at')} AS awaits_next_at, r.parked_reason, r.awaits_call_id, c.source_scope_kind, c.source_scope_id, c.source_tool_name, c.args_hash, `
        + `${d.exactTimeRead(`COALESCE(${lastEvent}, r.exec_at)`)} AS quiet_from `
        + `FROM ${t('runs')} r LEFT JOIN ${t('tool_calls')} c ON c.org_id = r.org_id AND c.run_id = r.run_id AND c.tool_call_id = r.awaits_call_id `
        + `WHERE r.exec_status IN ('running', 'ending', 'parked')${org} ORDER BY r.org_id, r.run_id`,
        params,
      );
      return { now, rows: r.rows.map((x): PendingRow => {
        const runId = d.readText(x.run_id)!;
        const call = d.readText(x.awaits_call_id);
        const hash = d.readBytes(x.args_hash);
        return {
          orgId: d.readText(x.org_id)!, runId, execStatus: d.readText(x.exec_status) as PendingRow['execStatus'], holderProcessId: d.readText(x.holder_process_id),
          holderHoldId: d.readText(x.holder_hold_id), lastHolder: d.readText(x.exec_last_holder), awaitsPerson: d.readBool(x.awaits_person) === true, awaitsAsks: d.readInt(x.awaits_asks),
          awaitsNextAt: d.readTime(x.awaits_next_at), parkedReason: d.readText(x.parked_reason),
          awaitsKey: call === null ? null : awaitsKeyOf({ runId, toolCallId: call, sourceScopeKind: d.readText(x.source_scope_kind), sourceScopeId: d.readText(x.source_scope_id), sourceToolName: d.readText(x.source_tool_name), argsHashHex: hash ? hash.toString('hex') : null }),
          quietFrom: d.readTime(x.quiet_from),
        };
      }) };
    },
    async executions(orgId) {
      const params: unknown[] = [];
      const org = orgId === undefined ? '' : (params.push(orgId), ' AND r.org_id = $1');
      const lastEvent = `(SELECT e.created_at FROM ${t('run_events')} e WHERE e.org_id = r.org_id AND e.run_id = r.run_id ORDER BY e.seq DESC LIMIT 1)`;
      const r = await engine.query(
        `SELECT r.org_id, r.run_id, r.exec_status, r.holder_process_id, r.holder_hold_id, r.exec_last_holder, r.attempt_epoch, r.awaits_person, r.awaits_woken, r.awaits_asks, `
        + `${d.exactTimeRead('r.awaits_next_at')} AS awaits_next_at, r.parked_reason, r.awaits_call_id, r.entity_name, r.started_by, r.events_from_seq, c.source_scope_kind, c.source_scope_id, c.source_tool_name, c.args_hash, `
        + `${d.exactTimeRead(`COALESCE(${lastEvent}, r.exec_at)`)} AS quiet_from `
        + `FROM ${t('runs')} r LEFT JOIN ${t('tool_calls')} c ON c.org_id = r.org_id AND c.run_id = r.run_id AND c.tool_call_id = r.awaits_call_id `
        + `WHERE r.exec_status IN ('running', 'ending', 'parked', 'released')${org} ORDER BY r.org_id, r.run_id`,
        params,
      );
      return r.rows.map((x): ExecRow => {
        const runId = d.readText(x.run_id)!;
        const call = d.readText(x.awaits_call_id);
        const hash = d.readBytes(x.args_hash);
        return {
          orgId: d.readText(x.org_id)!, runId, execStatus: d.readText(x.exec_status) as ExecRow['execStatus'], holderProcessId: d.readText(x.holder_process_id),
          holderHoldId: d.readText(x.holder_hold_id), lastHolder: d.readText(x.exec_last_holder), attemptEpoch: d.readInt(x.attempt_epoch)!, awaitsPerson: d.readBool(x.awaits_person) === true,
          awaitsWoken: d.readBool(x.awaits_woken) === true, awaitsAsks: d.readInt(x.awaits_asks), awaitsNextAt: d.readTime(x.awaits_next_at), parkedReason: d.readText(x.parked_reason), awaitsCallId: call,
          awaitsKey: call === null ? null : awaitsKeyOf({ runId, toolCallId: call, sourceScopeKind: d.readText(x.source_scope_kind), sourceScopeId: d.readText(x.source_scope_id), sourceToolName: d.readText(x.source_tool_name), argsHashHex: hash ? hash.toString('hex') : null }),
          quietFrom: d.readTime(x.quiet_from), entityName: d.readText(x.entity_name), startedBy: d.readText(x.started_by), eventsFromSeq: d.readInt(x.events_from_seq),
        };
      });
    },
    async consumers(orgId, cap, root) {
      // The events package's tables are created only where it is in use: without them there is no consumer.
      if (!(await tablesOf(engine)).has('event_consumers')) return [];
      const cs = await engine.query(
        `SELECT c.topic, c.consumer, c.status, c.cursor_seq, ${d.exactTimeRead('c.last_polled_at')} AS last_polled_at, t.last_seq FROM ${t('event_consumers')} c `
        + `LEFT JOIN ${t('event_topics')} t ON t.topic = c.topic ORDER BY c.topic, c.consumer`,
      );
      const lim = Math.trunc(cap + 1);
      const out: ConsumerView[] = [];
      for (const x of cs.rows) {
        const topic = d.readText(x.topic)!; const consumer = d.readText(x.consumer)!; const cursor = d.readInt(x.cursor_seq)!;
        // The organization's own backlog: `events (org_id, topic, seq)` above the cursor, capped.
        const backlog = d.readInt((await engine.query(`SELECT COUNT(*) AS n FROM (SELECT 1 AS x FROM ${t('events')} WHERE org_id = $1 AND topic = $2 AND seq > $3 LIMIT ${lim}) b`, [orgId, topic, d.bindInt(cursor)])).rows[0]!.n)!;
        // Its own dead letters: the dead-letter index of the pair, each joined to its event's organization, capped.
        const dead = d.readInt((await engine.query(
          `SELECT COUNT(*) AS n FROM (SELECT 1 AS x FROM ${t('event_deliveries')} v JOIN ${t('events')} e ON e.topic = v.topic AND e.seq = v.seq `
          + `WHERE v.topic = $1 AND v.consumer = $2 AND v.dead_at IS NOT NULL AND e.org_id = $3 LIMIT ${lim}) b`, [topic, consumer, orgId])).rows[0]!.n)!;
        let global: ConsumerView['global'];
        if (root) {
          const g = d.readInt((await engine.query(`SELECT COUNT(*) AS n FROM (SELECT 1 AS x FROM ${t('event_deliveries')} v WHERE v.topic = $1 AND v.consumer = $2 AND v.dead_at IS NOT NULL LIMIT ${lim}) b`, [topic, consumer])).rows[0]!.n)!;
          global = { lag: (d.readInt(x.last_seq) ?? 0) - cursor, lastPolledAt: displayOf(d.readTime(x.last_polled_at)!), dead: Math.min(g, cap), deadMore: g > cap };
        }
        out.push({ topic, consumer, status: d.readText(x.status) as ConsumerView['status'], backlog: Math.min(backlog, cap), backlogMore: backlog > cap, dead: Math.min(dead, cap), deadMore: dead > cap, ...(global ? { global } : {}) });
      }
      return out;
    },
    async runEvents(orgId, runId, after, take, desc, before) {
      const r = await engine.query(
        `SELECT v, seq, ${d.jsonRead('payload')}, ${d.exactTimeRead('created_at')} AS created_at FROM ${t('run_events')} WHERE org_id = $1 AND run_id = $2 AND seq > $3${whileRunIs(d)} `
        + `${before !== undefined ? 'AND seq < $4 ' : ''}ORDER BY seq ${desc ? 'DESC' : 'ASC'} LIMIT ${Math.trunc(take)}`,
        before !== undefined ? [orgId, runId, d.bindInt(after), d.bindInt(before)] : [orgId, runId, d.bindInt(after)],
      );
      return r.rows.map((x) => ({ v: d.readInt(x.v)!, seq: d.readInt(x.seq)!, payload: payloadOf(d.readText(x.payload)), at: d.readTime(x.created_at)! }));
    },
    async execStatus(orgId, runId) {
      const x = (await engine.query(`SELECT exec_status FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0];
      return x ? d.readText(x.exec_status) : undefined;
    },
    async execBegun(orgId, runId) {
      const x = (await engine.query(`SELECT 1 AS begun FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2 AND exec_at IS NOT NULL`, [orgId, runId])).rows[0];
      return x !== undefined;
    },
  };
}

/** An inbox item from its row's values: the suspend sentinel gives `args`, `reason` and an outcome question's key, as today. */
export function inboxItem(x: {
  runId: string; callId: string; questionId: string; kind: string; status: string; needs: string; prompt: unknown; alerted: boolean; lastActivity: ExactTime;
  subjectId: string | null; actor: string | null; workKey: string | null; toolName: string | null; result: unknown;
}): InboxItem {
  const sus = (x.result as { __gnl_suspend?: { args?: unknown; reason?: unknown; toolName?: unknown; outcome?: { key?: unknown } } } | null)?.__gnl_suspend;
  const outcomeKey = x.kind === 'outcome' && typeof sus?.outcome?.key === 'string' ? sus.outcome.key : undefined;
  return {
    runId: x.runId, toolCallId: x.callId, toolName: x.toolName ?? (typeof sus?.toolName === 'string' ? sus.toolName : 'tool'), questionId: x.questionId,
    kind: x.kind as InboxItem['kind'], needs: x.needs as InboxItem['needs'], status: x.status as InboxItem['status'], prompt: x.prompt,
    ...(sus && sus.args !== undefined ? { args: sus.args } : {}), ...(sus && typeof sus.reason === 'string' ? { reason: sus.reason } : {}),
    ...(outcomeKey !== undefined ? { outcome: { key: outcomeKey } } : {}),
    suspendedAt: displayOf(x.lastActivity), ...(x.subjectId !== null ? { owner: x.subjectId } : {}), ...(x.actor !== null ? { ownerActor: x.actor } : {}),
    ...(x.workKey !== null ? { workKey: x.workKey } : {}), alerted: x.alerted,
  };
}

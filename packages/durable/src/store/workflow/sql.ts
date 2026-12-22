// The workflow domain's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer, for the
// one path (paths.ts). Each statement reuses the in-transaction helper of the domain that owns its table where one
// exists: the feed (admission), cancel's STEP 1 statements (cancel), the births (lineage). A time test is against the
// store's clock (`STORE_NOW()`), never a client's. THE LOCK ORDER (R13): the run's `runs` row, then the step's `steps`
// row or the run's `run_waits` rows, the feed's `run_changes` LAST.
import type { KeyRing } from '../keys.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW, displayMillis } from '../time.js';
import { payloadOrAbsent, payloadText } from '../values.js';
import { recordRunChangeIn } from '../admission/sql.js';
import { atMs, moveWorkflowSuspensionIn, stepRunIn, writeOutcomeIn } from '../steps/sql.js';
import { endingTailIn } from '../endings/package-sql.js';
import { cancelTxOf } from '../cancel/sql.js';
import { sqlLineage } from '../lineage/sql.js';
import type { SourceStep, WfRun, WorkflowEngine, WorkflowTx } from './paths.js';
import type { WorkflowImpl } from './ops.js';
import type { WorkflowRunListItem, WorkflowRunStatus, WorkflowStepOutputRow, WorkflowStepRow } from './types.js';

const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
// Every JSON column here is an opaque payload (a step's output, a wait's reason and resume payload, a cancel reason): PL132's codec.
const parse = (v: unknown): unknown => payloadOrAbsent(v);
const WHERE_STEP = `org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key = $3`;

function runCols(d: SqlDialect): string[] { return [d.id('kind'), 'wf_status', 'suspend_seq', 'canceled_at', d.jsonRead('cancel_reason'), 'admitted_at']; }
function runOf(d: SqlDialect, r: Row): WfRun {
  return {
    kind: d.readText(r.kind), wfStatus: d.readText(r.wf_status), suspendSeq: d.readInt(r.suspend_seq)!,
    canceled: r.canceled_at !== null && r.canceled_at !== undefined, cancelReason: parse(d.readText(r.cancel_reason)), admitted: r.admitted_at !== null && r.admitted_at !== undefined,
  };
}
function stepCols(d: SqlDialect): string[] {
  return ['state', 'attempts', 'fallback_step_key', d.jsonRead('payload'), `${d.exactTimeRead('claim_started_at')} AS claim_started_at`, `${d.exactTimeRead(d.storeNow)} AS now_at`];
}
function stepOf(d: SqlDialect, r: Row): WorkflowStepRow {
  const started = d.readTime(r.claim_started_at)!;
  const payload = d.readText(r.payload);
  const fb = d.readText(r.fallback_step_key);
  return {
    state: d.readText(r.state) as WorkflowStepRow['state'], claimStartedAt: started, attempts: d.readInt(r.attempts)!,
    ageMs: displayMillis(d.readTime(r.now_at)!) - displayMillis(started),
    ...(payload !== null ? { output: { value: parse(payload) } } : {}), ...(fb !== null ? { fallbackStepKey: fb } : {}),
  };
}
/** The unresolved state's guard (§8 "resolve a workflow step by hand"); `ttlMs` a gated whole number. */
const guardOf = (d: SqlDialect, ttlMs: number) => `payload IS NULL AND (state = 'failed' OR (state = 'running' AND claim_started_at <= ${d.plusMs(d.storeNow, String(-Math.trunc(ttlMs)))}))`;

function statusOf(d: SqlDialect, runId: string, x: Row): WorkflowRunStatus {
  const status = d.readText(x.wf_status) as WorkflowRunStatus['status'];
  const step = d.readText(x.wf_step_id);
  const name = d.readText(x.entity_name);
  const wait = d.readText(x.wait_key);
  const cancelReason = parse(d.readText(x.cancel_reason));
  const reason = status === 'suspended' ? parse(d.readText(x.reason)) : status === 'canceled' ? cancelReason : undefined;
  return {
    runId, status, ...(step !== null ? { stepId: step } : {}), ...((status === 'suspended' || status === 'canceled') && wait !== null ? { waitId: wait } : {}), ...(reason !== undefined ? { reason } : {}),
    ...(name !== null ? { workflowName: name } : {}),
    ...(status === 'forked' ? { forkedFrom: { runId: d.readText(x.forked_from_run_id)!, fromStepId: d.readText(x.forked_from_step_id)! } } : {}),
    updatedAt: displayMillis(d.readTime(x.last_activity_at)!), suspendSeq: d.readInt(x.suspend_seq)!,
  };
}

export function sqlWorkflow(engine: SqlEngine, keys: KeyRing): WorkflowImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const lineage = sqlLineage(engine, keys);
  const statusSelect = `r.run_id, r.wf_status, r.wf_step_id, r.forked_from_run_id, r.forked_from_step_id, r.entity_name, ${d.jsonRead('cancel_reason', 'r')}, `
    + `${d.exactTimeRead('r.last_activity_at')} AS last_activity_at, r.suspend_seq, w.wait_key, ${d.jsonRead('reason', 'w')}`;
  // The current wait (`run_waits.suspend_seq = runs.suspend_seq`), for a `suspended` status; for a `canceled` one, the
  // wait the cancel took it off (left `canceled` at that point), so a canceled run still names it, as 0.18's did.
  const waitJoin = `LEFT JOIN ${t('run_waits')} w ON w.org_id = r.org_id AND w.run_id = r.run_id AND w.suspend_seq = r.suspend_seq AND `
    + `((r.wf_status = 'suspended' AND w.state <> 'ahead') OR (r.wf_status = 'canceled' AND w.state = 'canceled'))`;

  const txOf = (q: SqlTx, orgId: string): WorkflowTx => {
    const stepKey = (runId: string, key: string) => ({ org_id: orgId, owner_kind: 'run', owner_id: runId, step_key: key });
    const update = async (sql: string, params: unknown[], lock: { table: string; key: unknown[] }) => {
      q.locks.note(lock.table, lock.key, 'exclusive');
      return (await q.query(sql, params)).rowCount === 1;
    };
    const stepLock = (runId: string, key: string) => ({ table: 'steps', key: [orgId, 'run', runId, key] });
    const upsertTail = (cols: readonly string[]) => (isMysql(d)
      ? `ON DUPLICATE KEY UPDATE ${cols.map((c) => `${d.id(c)} = VALUES(${d.id(c)})`).join(', ')}`
      : `ON CONFLICT (org_id, run_id, wait_key) DO UPDATE SET ${cols.map((c) => `${d.id(c)} = excluded.${d.id(c)}`).join(', ')}`);
    return {
      async run(runId, mode) {
        const r = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode, columns: runCols(d) });
        return r ? runOf(d, r) : undefined;
      },
      async step(runId, key) {
        const r = await lockedRead(q, { table: 'steps', key: stepKey(runId, key), mode: 'exclusive', columns: stepCols(d) });
        return r ? stepOf(d, r) : undefined;
      },
      insertStep: (runId, key, v) => firstWinsInsert(q, { table: 'steps', key: stepKey(runId, key), values: {
        kind: 'workflow', state: v.state, claim_started_at: STORE_NOW, created_at: STORE_NOW, attempts: d.bindInt(v.attempts),
        payload: v.payload === undefined ? null : payloadText(v.payload), partial: false, estimate_charged: false,
      } }),
      setOutput: (runId, key, payload, ttl) => update(
        `UPDATE ${t('steps')} SET payload = $4, state = 'succeeded' WHERE ${WHERE_STEP} AND ${ttl === undefined ? 'payload IS NULL' : guardOf(d, ttl)}`,
        [orgId, runId, key, payloadText(payload)], stepLock(runId, key)),
      async touch(runId) {
        q.locks.note('runs', [orgId, runId], 'exclusive');
        await q.query(`UPDATE ${t('runs')} SET last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      },
      adopt: (runId, key, seen) => update(
        `UPDATE ${t('steps')} SET state = 'running', claim_started_at = ${d.storeNow} WHERE ${WHERE_STEP} AND state = $4 AND claim_started_at = ${d.exactTimeBind('$5')} AND payload IS NULL`,
        [orgId, runId, key, seen.state, d.bindTime(seen.claimStartedAt)], stepLock(runId, key)),
      stamp: (runId, key, stamp, mine) => update(
        `UPDATE ${t('steps')} SET state = $4 WHERE ${WHERE_STEP} AND state = 'running' AND claim_started_at = ${d.exactTimeBind('$5')}`,
        [orgId, runId, key, stamp, d.bindTime(mine)], stepLock(runId, key)),
      async addAttempt(runId, key) {
        // ONE atomic add: an inserted row (`released`, nobody holds it, PL52c) or `attempts + 1` on the row that exists.
        const won = await firstWinsInsert(q, { table: 'steps', key: stepKey(runId, key), values: {
          kind: 'workflow', state: 'released', claim_started_at: STORE_NOW, created_at: STORE_NOW, attempts: d.bindInt(1), partial: false, estimate_charged: false,
        } });
        if (won === 'existed') await update(`UPDATE ${t('steps')} SET attempts = attempts + 1 WHERE ${WHERE_STEP}`, [orgId, runId, key], stepLock(runId, key));
        const r = await q.query(`SELECT attempts FROM ${t('steps')} WHERE ${WHERE_STEP}`, [orgId, runId, key]);
        return d.readInt(r.rows[0]!.attempts)!;
      },
      setFallback: (runId, key, fb) => update(`UPDATE ${t('steps')} SET fallback_step_key = $4 WHERE ${WHERE_STEP}`, [orgId, runId, key, fb], stepLock(runId, key)),
      releaseUnresolved: (runId, key, ttl) => update(`UPDATE ${t('steps')} SET state = 'released' WHERE ${WHERE_STEP} AND ${guardOf(d, ttl)}`, [orgId, runId, key], stepLock(runId, key)),
      async putResume(runId, waitKey, payload) {
        q.locks.note('run_waits', [orgId, runId, waitKey], 'exclusive');
        // LAST WRITE WINS on the payload; a wait the run has not reached is kept `ahead` (PL52d).
        await q.query(`INSERT INTO ${t('run_waits')} (org_id, run_id, wait_key, state, resume_payload) VALUES ($1, $2, $3, 'ahead', $4) ${upsertTail(['resume_payload'])}`,
          [orgId, runId, waitKey, payloadText(payload)]);
      },
      async upsertWait(runId, w) {
        q.locks.note('run_waits', [orgId, runId, w.waitKey], 'exclusive');
        const cols = ['state', 'wake_at', 'step_id', 'reason', 'wait_kind', 'suspend_seq'];
        const wake = w.wakeAtMs === null ? 'NULL' : atMs(d, '$8');
        await q.query(
          `INSERT INTO ${t('run_waits')} (org_id, run_id, wait_key, state, wake_at, step_id, reason, wait_kind, suspend_seq) VALUES ($1, $2, $3, 'waiting', ${wake}, $4, $5, $6, $7) ${upsertTail(cols)}`,
          [orgId, runId, w.waitKey, w.stepId, w.reason === undefined ? null : payloadText(w.reason), w.waitKind, d.bindInt(w.suspendSeq), ...(w.wakeAtMs === null ? [] : [d.bindInt(w.wakeAtMs)])],
        );
      },
      async leavePoint(runId, seen, to) {
        q.locks.note('run_waits', [orgId, runId], 'exclusive');
        return (await q.query(`UPDATE ${t('run_waits')} SET state = $3 WHERE org_id = $1 AND run_id = $2 AND suspend_seq = $4 AND state = 'waiting'`, [orgId, runId, to, d.bindInt(seen)])).rowCount;
      },
      suspension: (runId, by) => moveWorkflowSuspensionIn(q, orgId, runId, by),
      async writeStatus(runId, seen, w) {
        const params: unknown[] = [orgId, runId, d.bindInt(seen), w.status];
        const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
        const sets = [`wf_status = $4`, `last_activity_at = ${d.storeNow}`];
        if (w.stepId !== 'keep') sets.push(w.stepId === null ? 'wf_step_id = NULL' : `wf_step_id = ${bind(w.stepId)}`);
        if (w.suspends) sets.push('suspend_seq = suspend_seq + 1');
        if (w.forkedFromStepId !== undefined) sets.push(`forked_from_step_id = ${bind(w.forkedFromStepId)}`);
        if (w.signalReason) sets.push(`cancel_reason = COALESCE(cancel_reason, ${bind(payloadText('signal'))})`);
        if (w.workflowName !== undefined) sets.push(`entity_name = COALESCE(entity_name, ${bind(w.workflowName)})`);
        return update(`UPDATE ${t('runs')} SET ${sets.join(', ')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'workflow' AND suspend_seq = $3`, params, { table: 'runs', key: [orgId, runId] });
      },
      async complete(runId) {
        const run = await stepRunIn(q, orgId, runId, 'exclusive');
        // A canceled run has its FINAL ENDING, and a completed one its own: no second ending over either.
        if (!run || run.final) return false;
        if (!(await writeOutcomeIn(q, orgId, runId, { status: 'completed' }, () => `, ended_at = ${d.storeNow}`))) return false;
        await endingTailIn(q, orgId, runId, 'completed', run.status);
        return true;
      },
      async cancelReason(runId) {
        const r = await q.query(`SELECT ${d.jsonRead('cancel_reason')} FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        return parse(d.readText(r.rows[0]?.cancel_reason));
      },
      feed: (runId) => recordRunChangeIn(q, orgId, runId),
      async copyStep(sourceRunId, row, dstRunId) {
        const src = await q.query(`SELECT ${d.jsonRead('payload')} FROM ${t('steps')} WHERE ${WHERE_STEP}`, [orgId, sourceRunId, row.stepKey]);
        const payload = d.readText(src.rows[0]?.payload);
        if (payload === null || payload === undefined) return;
        // The marker travels with its output and its own `attempts` (W19); else a full retry budget and a fresh claim.
        const attempts = d.bindInt(row.fallbackStepKey !== null ? row.attempts : 0);
        const won = await firstWinsInsert(q, { table: 'steps', key: stepKey(dstRunId, row.stepKey), values: {
          kind: 'workflow', state: 'succeeded', claim_started_at: STORE_NOW, created_at: STORE_NOW, attempts, payload, fallback_step_key: row.fallbackStepKey, partial: false, estimate_charged: false,
        } });
        if (won === 'inserted') return;
        await update(
          `UPDATE ${t('steps')} SET payload = $4, fallback_step_key = $5, attempts = $6, state = 'succeeded', claim_started_at = ${d.storeNow}, holder_process_id = NULL, holder_hold_id = NULL WHERE ${WHERE_STEP}`,
          [orgId, dstRunId, row.stepKey, payload, row.fallbackStepKey, attempts], stepLock(dstRunId, row.stepKey));
      },
    };
  };

  return {
    lineage: (orgId) => lineage.engine(orgId),
    engine(orgId): WorkflowEngine {
      const exists = async (sql: string, params: unknown[]) => (await engine.query(sql, params)).rows.length > 0;
      return {
        async run(runId) {
          const r = await engine.query(`SELECT ${runCols(d).join(', ')} FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          return r.rows[0] ? runOf(d, r.rows[0]) : undefined;
        },
        async step(runId, key) {
          const r = await engine.query(`SELECT ${stepCols(d).join(', ')} FROM ${t('steps')} WHERE ${WHERE_STEP}`, [orgId, runId, key]);
          return r.rows[0] ? stepOf(d, r.rows[0]) : undefined;
        },
        async resume(runId, waitKey) {
          const r = await engine.query(`SELECT ${d.jsonRead('resume_payload')} FROM ${t('run_waits')} WHERE org_id = $1 AND run_id = $2 AND wait_key = $3`, [orgId, runId, waitKey]);
          const v = d.readText(r.rows[0]?.resume_payload);
          return v === null || v === undefined ? undefined : { payload: parse(v) };
        },
        async status(runId) {
          const r = await engine.query(`SELECT ${statusSelect} FROM ${t('runs')} r ${waitJoin} WHERE r.org_id = $1 AND r.run_id = $2 AND r.${d.id('kind')} = 'workflow' AND r.wf_status IS NOT NULL`, [orgId, runId]);
          return r.rows[0] ? statusOf(d, runId, r.rows[0]) : undefined;
        },
        async list(i) {
          const params: unknown[] = [orgId];
          let where = `r.org_id = $1 AND r.${d.id('kind')} = 'workflow' AND r.wf_status IS NOT NULL`;
          if (i.status !== undefined) { params.push(i.status); where += ` AND r.wf_status = $${params.length}`; }
          if (i.subjectId !== undefined) { params.push(i.subjectId); where += ` AND r.subject_id = $${params.length}`; }
          const from = i.cursor ?? 0;
          const page = i.limit === undefined ? '' : ` LIMIT ${Math.trunc(i.limit) + 1} OFFSET ${Math.trunc(from)}`;
          const r = await engine.query(
            `SELECT ${statusSelect}, r.owner_kind, r.subject_id, x.work_key FROM ${t('runs')} r ${waitJoin} LEFT JOIN ${t('run_details')} x ON x.org_id = r.org_id AND x.run_id = r.run_id `
            + `WHERE ${where} ORDER BY r.created_at DESC, r.run_id DESC${page}`, params);
          const rows = i.limit === undefined ? r.rows : r.rows.slice(0, i.limit);
          const items = rows.map((x): WorkflowRunListItem => {
            const work = d.readText(x.work_key);
            const subject = d.readText(x.subject_id);
            return { ...statusOf(d, d.readText(x.run_id)!, x), ownerKind: d.readText(x.owner_kind)!, ...(subject !== null ? { subjectId: subject } : {}), ...(work !== null ? { workKey: work } : {}) };
          });
          return { items, ...(i.limit !== undefined && r.rows.length > i.limit ? { nextCursor: from + i.limit } : {}) };
        },
        async records(runId) {
          return {
            steps: await exists(`SELECT 1 AS found FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'workflow'`, [orgId, runId]),
            waits: await exists(`SELECT 1 AS found FROM ${t('run_waits')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]),
            waitsNotAhead: await exists(`SELECT 1 AS found FROM ${t('run_waits')} WHERE org_id = $1 AND run_id = $2 AND state <> 'ahead'`, [orgId, runId]),
            inputHash: await exists(`SELECT 1 AS found FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2 AND wf_input_hash IS NOT NULL`, [orgId, runId]),
          };
        },
        async outputs(runId) {
          const r = await engine.query(
            `SELECT step_key, state, ${d.jsonRead('payload')}, ${d.exactTimeRead('claim_started_at')} AS claim_started_at FROM ${t('steps')} `
            + `WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'workflow' AND payload IS NOT NULL ORDER BY claim_started_at, step_key`, [orgId, runId]);
          return r.rows.map((x): WorkflowStepOutputRow => ({
            stepKey: d.readText(x.step_key)!, state: d.readText(x.state) as WorkflowStepOutputRow['state'], output: parse(d.readText(x.payload)!),
            at: displayMillis(d.readTime(x.claim_started_at)!),
          }));
        },
        async sourceSteps(runId) {
          const r = await engine.query(`SELECT step_key, fallback_step_key, attempts FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND ${d.id('kind')} = 'workflow' AND payload IS NOT NULL ORDER BY step_key`, [orgId, runId]);
          return r.rows.map((x): SourceStep => ({ stepKey: d.readText(x.step_key)!, fallbackStepKey: d.readText(x.fallback_step_key), attempts: d.readInt(x.attempts)! }));
        },
        async hasOutput(runId, keyList) {
          if (!keyList.length) return false;
          return exists(`SELECT 1 AS found FROM ${t('steps')} WHERE org_id = $1 AND owner_kind = 'run' AND owner_id = $2 AND step_key IN (${keyList.map((_, n) => `$${n + 3}`).join(', ')}) AND payload IS NOT NULL`, [orgId, runId, ...keyList]);
        },
        tx: (label, fn) => engine.transaction((q) => fn(txOf(q, orgId), cancelTxOf(q, keys, orgId)), { label }),
      };
    },
  };
}

// The cancel domain's statements on the SQL engines (Postgres, MySQL/MariaDB, SQLite), over the dialect layer, for the
// one path (paths.ts). Each statement reuses the in-transaction helper of the domain that owns its table: the outcome
// write and level 1 (steps), THE ENDING PACKAGE's final level and tail and A DELEGATED CHILD (endings), the status count
// and the feed (admission), `listed` (tool-calls), the side rows' helpers (tool-calls), the tombstone write (owners).
// A time test is against the store's clock (`STORE_NOW() - :horizon`), never a client's.
import type { KeyRing } from '../keys.js';
import { displayMillis } from '../time.js';
import { payloadOrAbsent, payloadTextOrNull } from '../values.js';
import { lockedRead } from '../sql-helpers.js';
import type { SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { moveRunCountIn, recordRunChangeIn } from '../admission/sql.js';
import { deriveStatus } from '../admission/rules.js';
import type { RunStatus, StartedBy } from '../admission/types.js';
import { atMs, endingLevel1In, writeOutcomeIn } from '../steps/sql.js';
import { endingTailIn, finalEndingIn } from '../endings/package-sql.js';
import { delegatedChildIn } from '../endings/outcome-sql.js';
import { relistIn } from '../tool-calls/sql.js';
import { awaitsAnswerSql } from '../tool-calls/doubt.js';
import { deleteSideIn, sideIn, updateSideIn } from '../tool-calls/side-sql.js';
import { writeTombstoneIn } from '../owners/sql.js';
import { tablesOf } from '../scheduler/installed.js';
import type { SidesByCall } from '../endings/package-sql.js';
import { cancelInsideIn as insidePath, type CancelEngine, type CancelRun, type CancelTx, type Candidate, type Repeat, type RowKey } from './paths.js';
import type { CancelImpl } from './ops.js';
import type { CanceledBy } from './types.js';
import { ERASED_BLANK, OWN_TABLES } from './rules.js';

const RUN_COLS = ['run_id', 'canceled_at', 'cancel_cascade_at', 'outcome', 'suspended_count', 'waiting_children', 'started_by', 'parent_run_id', 'request_root_id', 'family_root_id', 'held_by_owner', 'owner_recorded', 'admitted_at'];
const DELEGATED_LIST = `('sub_agent', 'workflow_tool', 'network_step')`;
const ORPHAN_BATCH = 1000;

function runOf(tx: Pick<SqlTx, 'dialect'>, x: Record<string, unknown>): CancelRun {
  const d = tx.dialect;
  const outcome = d.readText(x.outcome);
  const suspended = d.readInt(x.suspended_count)!;
  const set = (v: unknown) => v !== null && v !== undefined;
  return {
    runId: d.readText(x.run_id)!, canceled: set(x.canceled_at), cascadeDone: set(x.cancel_cascade_at), outcome, suspended, waitingChildren: d.readInt(x.waiting_children)!, status: deriveStatus(outcome, suspended, set(x.admitted_at)),
    startedBy: d.readText(x.started_by) as StartedBy, parentRunId: d.readText(x.parent_run_id), requestRootId: d.readText(x.request_root_id)!, familyRootId: d.readText(x.family_root_id)!,
    held: d.readBool(x.held_by_owner)!, ownerRecorded: d.readBool(x.owner_recorded)!, admitted: set(x.admitted_at),
  };
}

/**
 * A run that waits on a person (`retention.ts:707-709`): suspended (R5's precedence: a failed run with suspended calls
 * reads `suspended`, Z10), or an outcome question open: a `questions` row of kind `outcome`, or a call that awaits an
 * answer by the rule `pendingWork` lists it by (R21, tool-calls/doubt.ts). `a` qualifies the `runs` columns.
 */
export function waitsCond(tx: Pick<SqlTx, 'dialect'>, a: string): string {
  return `((${a}suspended_count > 0 AND (${a}outcome IS NULL OR ${a}outcome <> 'canceled')) OR ${openCond(tx, a)})`;
}

/** An outcome question open on the run: a `questions` row of kind `outcome`, or a call that awaits an answer (R21). */
function openCond(tx: Pick<SqlTx, 'dialect'>, a: string): string {
  const d = tx.dialect;
  return `(EXISTS (SELECT 1 FROM ${d.table('questions')} q WHERE q.org_id = ${a}org_id AND q.run_id = ${a}run_id AND q.${d.id('kind')} = 'outcome' `
    + `AND q.status IN ('pending', 'answered')) OR ${awaitsAnswerSql(d, a)})`;
}

/** A horizon's cutoff: the store's clock, or the caller's `now` (epoch milliseconds, today's `SweepOptions.now`), less the horizon. */
function cutOf(d: Pick<SqlTx, 'dialect'>['dialect'], horizonMs: number, nowMs: number | undefined): string {
  return nowMs !== undefined ? atMs(d, String(Math.trunc(nowMs - horizonMs))) : d.plusMs(d.storeNow, String(-horizonMs));
}

/** The pick's whole condition (THE DELETE CARRIES THE PICK'S WHOLE CONDITION), its parameters appended to `params`. */
function repeatCond(tx: Pick<SqlTx, 'dialect'>, r: Repeat, params: unknown[]): string {
  const d = tx.dialect;
  if (r.kind === 'purge' || r.kind === 'owner') return '';
  params.push(d.bindBool(false), d.bindBool(true));
  const base = ` AND held_by_owner = ${d.boolParam(`$${params.length - 1}`)} AND owner_recorded = ${d.boolParam(`$${params.length}`)}`;
  if (r.kind === 'descendant') return base;
  const cut = cutOf(d, r.horizonMs, r.nowMs);
  if (r.pick === 'ended') return `${base} AND ended_at IS NOT NULL AND ended_at <= ${cut}`;
  if (r.pick === 'live') return `${base} AND ended_at IS NULL AND admitted_at IS NOT NULL AND last_activity_at <= ${cut}`;
  if (r.pick === 'waiting') return `${base} AND admitted_at IS NOT NULL AND last_activity_at <= ${cut} AND ${waitsCond(tx, `${d.table('runs')}.`)}`;
  return `${base} AND admitted_at IS NULL AND last_activity_at <= ${cut} AND created_at <= ${cut}`;
}

/** The statements of one SQL transaction, for one organization. */
export function cancelTxOf(q: SqlTx, keys: KeyRing, orgId: string, fires = false, jobs = false): CancelTx {
  const d = q.dialect;
  const t = (s: string) => d.table(s);
  const del = async (table: string, where: string, params: unknown[], lockKey: unknown[]) => {
    q.locks.note(table, lockKey, 'exclusive');
    return (await q.query(`DELETE FROM ${t(table)} WHERE ${where}`, params)).rowCount;
  };
  return {
    async endOthersJobs(runIds, subjectId) {
      if (!jobs || !runIds.length) return 0;
      const list = runIds.map((_, k) => `$${k + 2}`).join(', ');
      const r = await q.query(`SELECT owner_key, job_id, status FROM ${t('jobs')} WHERE org_id = $1 AND run_id IN (${list}) AND status IN ('waiting', 'pending', 'running') ORDER BY owner_key, job_id${d.lockSuffix('exclusive')}`, [orgId, ...runIds]);
      let n = 0;
      for (const x of r.rows) {
        const owner = d.readText(x.owner_key)!;
        if (subjectId !== null && owner === subjectId) continue;
        const job = d.readText(x.job_id)!;
        q.locks.note('jobs', [orgId, owner, job], 'exclusive');
        n += (await q.query(`UPDATE ${t('jobs')} SET status = 'failed', finished_at = ${d.storeNow}, last_error = 'run_erased', backoff_until = NULL WHERE org_id = $1 AND owner_key = $2 AND job_id = $3 AND status = $4`, [orgId, owner, job, d.readText(x.status)])).rowCount;
      }
      return n;
    },
    async deleteBatchItem(batchId, itemKey) {
      await del('batch_items', 'org_id = $1 AND batch_id = $2 AND item_key = $3', [orgId, batchId, itemKey], [orgId, batchId, itemKey]);
    },
    async lockRuns(ids) {
      const out = new Map<string, CancelRun>();
      for (const id of [...new Set(ids)].sort()) {
        const r = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: id }, mode: 'exclusive', columns: RUN_COLS });
        if (r) out.set(id, runOf(q, r));
      }
      return out;
    },
    dropLock: (runId) => endingLevel1In(q, orgId, runId),
    async flag(runId, reason, by, overwrite) {
      const json = payloadTextOrNull(reason); // an opaque payload: the payload codec (PL132)
      const sql = overwrite
        ? `UPDATE ${t('runs')} SET canceled_at = ${d.storeNow}, cancel_reason = $3, canceled_by = COALESCE(canceled_by, $4) WHERE org_id = $1 AND run_id = $2`
        : `UPDATE ${t('runs')} SET canceled_at = ${d.storeNow}, cancel_reason = $3, canceled_by = $4 WHERE org_id = $1 AND run_id = $2 AND canceled_at IS NULL`;
      return (await q.query(sql, [orgId, runId, json, by])).rowCount === 1;
    },
    endCanceled: (runId) => writeOutcomeIn(q, orgId, runId, { status: 'canceled', notAfterTerminal: true }, () => `, ended_at = ${d.storeNow}`),
    finalEnding: (runId, sides) => finalEndingIn(q, keys, orgId, runId, sides),
    async tail(runId, from) { await endingTailIn(q, orgId, runId, 'canceled', from); },
    async settle(runId, from) {
      const r = await q.query(`SELECT outcome, suspended_count, admitted_at FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      if (!x) return;
      const to = deriveStatus(d.readText(x.outcome), d.readInt(x.suspended_count)!, x.admitted_at !== null && x.admitted_at !== undefined);
      if (from === 'suspended' && to !== 'suspended') await relistIn(q, orgId, runId, false);
      await moveRunCountIn(q, orgId, runId, from, to);
      await recordRunChangeIn(q, orgId, runId);
    },
    delegatedChild: (id, at) => delegatedChildIn(q, orgId, id, at),
    async stamp(runId) {
      await q.query(`UPDATE ${t('runs')} SET cancel_cascade_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND cancel_cascade_at IS NULL`, [orgId, runId]);
    },
    async stillPicked(runId, repeat) {
      const params: unknown[] = [orgId, runId];
      const cond = repeatCond(q, repeat, params);
      return (await q.query(`SELECT 1 AS found FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2${cond}`, params)).rows.length === 1;
    },
    eraseSides: (runId, sides, root) => eraseSidesIn(q, keys, orgId, runId, sides, root),
    async executedKeys(runId) {
      const r = await q.query(
        `SELECT source_scope_kind, source_scope_id, source_tool_name, source_key_hash FROM ${t('tool_calls')} `
        + `WHERE org_id = $1 AND run_id = $2 AND source_scope_kind = 'request' AND ran_by_run_id = $2 AND ran_by_tool_call_id = tool_call_id`, [orgId, runId]);
      return r.rows.map((x) => ({ scopeKind: d.readText(x.source_scope_kind)!, scopeId: d.readText(x.source_scope_id)!, toolName: d.readText(x.source_tool_name)!, keyHash: d.readBytes(x.source_key_hash)! }));
    },
    async deleteOwnRows(run) {
      for (const [table, owner] of OWN_TABLES) {
        if (owner) await del(table, `org_id = $1 AND owner_kind = 'run' AND owner_id = $2`, [orgId, run.runId], [orgId, 'run', run.runId]);
        // A named lease (`run_holds` kind `named`) is keyed by its name, not by a run: a run of the same id never takes it.
        else await del(table, `org_id = $1 AND run_id = $2${table === 'run_holds' ? ` AND ${d.id('kind')} <> 'named'` : ''}`, [orgId, run.runId], [orgId, run.runId]);
      }
      // A fire's row goes WITH ITS RUN (plan A8, BL8, BL13), where the scheduler's tables exist.
      if (fires) await del('trigger_fires', `org_id = $1 AND run_id = $2`, [orgId, run.runId], [orgId, run.runId]);
    },
    async deleteRows(keyList) {
      let n = 0;
      for (const k of sortKeys(keyList)) {
        const h = d.bindBytes(k.keyHash);
        n += await del('call_claims', `org_id = $1 AND ${d.id('kind')} = 'idem' AND scope_kind = $2 AND scope_id = $3 AND tool_name = $4 AND key_hash = $5`, [orgId, k.scopeKind, k.scopeId, k.toolName, h],
          [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName, k.keyHash.toString('hex')]);
        await del('tool_call_late_reports', `org_id = $1 AND claim_kind = 'idem' AND scope_kind = $2 AND scope_id = $3 AND claim_tool_name = $4 AND claim_key_hash = $5`, [orgId, k.scopeKind, k.scopeId, k.toolName, h],
          [orgId, 'idem', k.scopeKind, k.scopeId, k.toolName]);
      }
      return n;
    },
    async deleteScope(scopeKind, scopeId) {
      const n = await del('call_claims', `org_id = $1 AND scope_kind = $2 AND scope_id = $3`, [orgId, scopeKind, scopeId], [orgId, scopeKind, scopeId]);
      await del('tool_call_late_reports', `org_id = $1 AND scope_kind = $2 AND scope_id = $3`, [orgId, scopeKind, scopeId], [orgId, scopeKind, scopeId]);
      return n;
    },
    async deleteRootRows(run) {
      if (run.requestRootId === run.runId) {
        await del('request_totals', `org_id = $1 AND request_root_id = $2`, [orgId, run.runId], [orgId, run.runId]);
        await del('request_slots', `org_id = $1 AND request_root_id = $2`, [orgId, run.runId], [orgId, run.runId]);
      }
      if (run.familyRootId === run.runId) await del('ext_records', `org_id = $1 AND family_root_id = $2`, [orgId, run.runId], [orgId, run.runId]);
      await del('run_details', `org_id = $1 AND run_id = $2`, [orgId, run.runId], [orgId, run.runId]);
      await del('run_changes', `org_id = $1 AND run_id = $2`, [orgId, run.runId], [orgId, run.runId]);
    },
    async workOf(runId) {
      // Read before anything of the run is deleted (`removeOne` asks it first).
      const r = await q.query(`SELECT work_key, work_scope_kind FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      return { workKey: x ? d.readText(x.work_key) : null, workScopeKind: x ? d.readText(x.work_scope_kind) : null };
    },
    async deleteRun(runId, repeat) {
      const r = await q.query(`SELECT outcome, suspended_count, admitted_at, started_by, parent_run_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      const x = r.rows[0];
      if (!x) return false;
      const lineage = { startedBy: d.readText(x.started_by)!, parentRunId: d.readText(x.parent_run_id) };
      const from: RunStatus = deriveStatus(d.readText(x.outcome), d.readInt(x.suspended_count)!, x.admitted_at !== null && x.admitted_at !== undefined);
      const params: unknown[] = [orgId, runId];
      const cond = repeatCond(q, repeat, params);
      const n = (await q.query(`DELETE FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2${cond}`, params)).rowCount;
      if (n !== 1) return false;
      // The row is gone: its lineage, read above, names the parent a waiting run's deletion moves (`carryWaitIn`).
      await moveRunCountIn(q, orgId, runId, from, undefined, lineage);
      return true;
    },
    async tombstone(w) { await writeTombstoneIn(q, keys, orgId, w); },
  };
}

const sortKeys = (list: readonly RowKey[]) => [...list].sort((a, b) => cmp(a.scopeKind, b.scopeKind) || cmp(a.scopeId, b.scopeId) || cmp(a.toolName, b.toolName) || Buffer.compare(a.keyHash, b.keyHash));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Z7's DELETION PART (§4.4 DELETION, BY STATE), for the run's CALL-MODE side rows only (`windowed_call = false`; a
 * window's side and mark rows are deleted or left by THE TABLE, never `erased`): a row the run's call holds in a scope
 * the deletion does not delete becomes `erased` (`succeeded`, `in_flight`, `provisional`; its holder columns kept, its
 * personal columns blanked, `subject_id` kept on a cross-run row only, NR4), and a `released` one is deleted.
 */
async function eraseSidesIn(q: SqlTx, keys: KeyRing, orgId: string, runId: string, sides: SidesByCall, root: string | null): Promise<void> {
  for (const callId of Object.keys(sides).sort()) {
    for (const k of sides[callId] ?? []) {
      if ((k.scopeKind === 'request' && k.scopeId === root) || (k.scopeKind === 'run' && k.scopeId === runId)) continue;
      const row = await sideIn(q, keys, orgId, k, 'exclusive');
      if (!row || row.holderCallId !== callId || row.windowedCall !== false) continue;
      if (row.state === 'released') await deleteSideIn(q, keys, orgId, k, { holder_call_id: callId });
      else if (row.state !== 'erased') {
        await updateSideIn(q, keys, orgId, k, { state: 'erased', ...ERASED_BLANK, ...(k.scopeKind === 'org' ? {} : { subject_id: null }) }, { holder_call_id: callId });
      }
    }
  }
}

/** "a cancel written inside another transaction" (D:6149), in the caller's SQL transaction; the caller runs `runCascade` after its commit. */
export function cancelInsideIn(q: SqlTx, keys: KeyRing, orgId: string, runId: string, reason: unknown, by: CanceledBy, sides: SidesByCall = {}): Promise<boolean> {
  return insidePath(cancelTxOf(q, keys, orgId), runId, reason, by, sides);
}

export function sqlCancel(engine: SqlEngine, keys: KeyRing): CancelImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const impl: CancelImpl = {
    engine(orgId): CancelEngine {
      const one = async (runId: string) => {
        const r = await engine.query(`SELECT ${RUN_COLS.join(', ')} FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        return r.rows[0] ? runOf(engine, r.rows[0]) : undefined;
      };
      return {
        read: one,
        async children(runId, delegatedOpen) {
          const open = delegatedOpen ? ` AND started_by IN ${DELEGATED_LIST} AND canceled_at IS NULL AND (outcome IS NULL OR outcome <> 'completed')` : '';
          const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND parent_run_id = $2 AND run_id <> $2${open} ORDER BY run_id`, [orgId, runId]);
          return r.rows.map((x) => d.readText(x.run_id)!);
        },
        async delegatedChildren(runId) {
          const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND parent_run_id = $2 AND run_id <> $2 AND started_by IN ${DELEGATED_LIST} ORDER BY run_id`, [orgId, runId]);
          return r.rows.map((x) => d.readText(x.run_id)!);
        },
        async pick(kind, horizonMs, suspendedTtlMs, limit, nowMs) {
          const cut = cutOf(d, horizonMs, nowMs);
          const where = kind === 'ended' ? `ended_at IS NOT NULL AND ended_at <= ${cut}`
            : kind === 'live' ? `ended_at IS NULL AND admitted_at IS NOT NULL AND last_activity_at <= ${cut}`
              : kind === 'waiting' ? `admitted_at IS NOT NULL AND last_activity_at <= ${cut} AND ${waitsCond(engine, 'r.')}`
                : `admitted_at IS NULL AND created_at <= ${cut} AND last_activity_at <= ${cut}`;
          const ttl = suspendedTtlMs === undefined ? '0' : `CASE WHEN r.last_activity_at <= ${cutOf(d, suspendedTtlMs, nowMs)} THEN 1 ELSE 0 END`;
          const open = `CASE WHEN ${openCond(engine, 'r.')} THEN 1 ELSE 0 END`;
          const r = await engine.query(
            `SELECT r.run_id, r.held_by_owner, r.owner_recorded, r.suspended_count, r.outcome, r.admitted_at, r.ended_at, ${ttl} AS past_ttl, ${open} AS open_q FROM ${t('runs')} r WHERE r.org_id = $1 AND ${where.replace(/(?<![.\w])(ended_at|admitted_at|last_activity_at|created_at)\b/g, 'r.$1')} ORDER BY r.run_id LIMIT ${Math.trunc(limit)}`,
            [orgId],
          );
          return r.rows.map((x): Candidate => {
            const suspended = deriveStatus(d.readText(x.outcome), d.readInt(x.suspended_count)!, x.admitted_at !== null && x.admitted_at !== undefined) === 'suspended';
            return {
              runId: d.readText(x.run_id)!, held: d.readBool(x.held_by_owner)!, ownerRecorded: d.readBool(x.owner_recorded)!, suspended, waits: suspended || Number(x.open_q) === 1,
              pastSuspendedTtl: Number(x.past_ttl) === 1, ended: x.ended_at !== null && x.ended_at !== undefined,
            };
          });
        },
        async orphans(horizonMs, nowMs) {
          const cut = cutOf(d, horizonMs, nowMs);
          const cond = `NOT EXISTS (SELECT 1 FROM ${t('runs')} r WHERE r.org_id = x.org_id AND r.run_id = x.run_id) AND x.created_at <= ${cut}`;
          let n = 0;
          let after = '';
          for (;;) {
            const page = await engine.query(`SELECT x.run_id FROM ${t('run_details')} x WHERE x.org_id = $1 AND x.run_id > $2 ORDER BY x.run_id LIMIT ${ORPHAN_BATCH}`, [orgId, after]);
            if (!page.rows.length) return n;
            const ids = page.rows.map((x) => d.readText(x.run_id)!);
            after = ids[ids.length - 1]!;
            n += await engine.transaction(async (q) => {
              let k = 0;
              for (const id of ids) {
                q.locks.note('run_details', [orgId, id], 'exclusive');
                // Each delete carries the same NOT EXISTS and age test: a run admitted after the read keeps its row.
                k += (await q.query(`DELETE FROM ${t('run_details')} WHERE org_id = $1 AND run_id = $2 AND ${cond.replace(/\bx\./g, `${t('run_details')}.`)}`, [orgId, id])).rowCount;
              }
              return k;
            }, { label: 'cancel.sweepOrphans' });
            if (ids.length < ORPHAN_BATCH) return n;
          }
        },
        async flagOf(runId) {
          const r = await engine.query(`SELECT ${d.exactTimeRead('canceled_at')} AS canceled_at, ${d.jsonRead('cancel_reason')}, canceled_by FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          const x = r.rows[0];
          const at = x ? d.readTime(x.canceled_at) : null;
          if (!x || !at) return undefined;
          const reason = d.readText(x.cancel_reason);
          return { atMs: displayMillis(at), reason: payloadOrAbsent(reason), by: d.readText(x.canceled_by) };
        },
        async settlesParent(runId) {
          // What A DELEGATED CHILD's removal writes on ANOTHER run (outcome-sql.ts `delegatedChildIn`): its parent's delegating
          // call, when `suspended`, settled `failed`, and the parent's row moved (`leaveSuspendedIn`: its suspended count, its
          // last activity). Read plain: the parent, when that write would happen.
          const r = await engine.query(
            `SELECT r.parent_run_id, r.parent_call_id, CASE WHEN p.ended_at IS NULL THEN 0 ELSE 1 END AS parent_ended FROM ${t('runs')} r JOIN ${t('runs')} p ON p.org_id = r.org_id AND p.run_id = r.parent_run_id `
            + `JOIN ${t('tool_calls')} c ON c.org_id = r.org_id AND c.run_id = r.parent_run_id AND c.tool_call_id = r.parent_call_id `
            + `WHERE r.org_id = $1 AND r.run_id = $2 AND r.started_by IN ${DELEGATED_LIST} AND c.state = 'suspended'`,
            [orgId, runId],
          );
          const x = r.rows[0];
          return x ? { parentRunId: d.readText(x.parent_run_id)!, callId: d.readText(x.parent_call_id)!, parentEnded: Number(x.parent_ended) === 1 } : undefined;
        },
        async awaitsAnswer(runId) {
          const r = await engine.query(`SELECT 1 AS hit FROM ${t('runs')} r WHERE r.org_id = $1 AND r.run_id = $2 AND ${awaitsAnswerSql(d, 'r.')}`, [orgId, runId]);
          return r.rows.length > 0;
        },
        async openOutcomeCalls(runId) {
          const r = await engine.query(`SELECT call_id FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'outcome' AND status IN ('pending', 'answered')`, [orgId, runId]);
          return r.rows.map((x) => d.readText(x.call_id) ?? '');
        },
        async clock() {
          const r = await engine.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS now_at`);
          return displayMillis(d.readTime(r.rows[0]!.now_at)!);
        },
        async lastActivity(runId) {
          const r = await engine.query(`SELECT ${d.exactTimeRead('last_activity_at')} AS last_activity_at FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          const at = r.rows[0] ? d.readTime(r.rows[0].last_activity_at) : null;
          return at ? displayMillis(at) : undefined;
        },
        sweepTombstones: (h, ttl, nowMs) => impl.sweepTombstones(orgId, h, ttl, nowMs),
        tx: async (label, fn) => {
          const tables = await tablesOf(engine);
          return engine.transaction((q) => fn(cancelTxOf(q, keys, orgId, tables.has('trigger_fires'), tables.has('jobs'))), { label });
        },
      };
    },
    async pending(orgs, limit) {
      const out: { orgId: string; runId: string }[] = [];
      for (const orgId of orgs) {
        const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND canceled_at IS NOT NULL AND cancel_cascade_at IS NULL ORDER BY run_id LIMIT ${Math.trunc(limit)}`, [orgId]);
        out.push(...r.rows.map((x) => ({ orgId, runId: d.readText(x.run_id)! })));
      }
      return out;
    },
    async sweepTombstones(orgId, olderThanMs, ttlMs, nowMs) {
      const tb = t('run_tombstones');
      // The fence conversion (PL52a): an `erased` row older than retention's horizon becomes `swept`, its digest kept.
      const expires = ttlMs === undefined ? 'NULL' : d.plusMs(d.storeNow, String(ttlMs));
      const fences = await engine.transaction(async (q) => {
        q.locks.note('run_tombstones', [orgId], 'exclusive');
        return (await q.query(`UPDATE ${tb} SET ${d.id('kind')} = 'swept', at = ${d.storeNow}, expires_at = ${expires} WHERE org_id = $1 AND ${d.id('kind')} = 'erased' AND at <= ${cutOf(d, olderThanMs, nowMs)}`, [orgId])).rowCount;
      }, { label: 'cancel.sweepTombstones' });
      // THE TOMBSTONE SWEEP: global, by `expires_at`, in batches of 1,000: the run tombstones, then the batch
      // tombstones (THE BATCH TOMBSTONE SWEEP, plan A7, BL19; a row with `expires_at` NULL, a purge not finished, never).
      const sweep = async (short: string, digest: string): Promise<number> => {
        const tt = t(short);
        let swept = 0;
        for (;;) {
          const page = await engine.query(`SELECT org_id, ${digest} FROM ${tt} WHERE expires_at IS NOT NULL AND expires_at <= ${d.storeNow} ORDER BY expires_at LIMIT 1000`);
          if (!page.rows.length) break;
          swept += await engine.transaction(async (q) => {
            let k = 0;
            for (const x of page.rows) {
              q.locks.note(short, [d.readText(x.org_id), d.readBytes(x[digest])!.toString('hex')], 'exclusive');
              k += (await q.query(`DELETE FROM ${tt} WHERE org_id = $1 AND ${digest} = $2 AND expires_at IS NOT NULL AND expires_at <= ${d.storeNow}`, [d.readText(x.org_id), d.bindBytes(d.readBytes(x[digest])!)])).rowCount;
            }
            return k;
          }, { label: 'cancel.sweepTombstones' });
          if (page.rows.length < 1000) break;
        }
        return swept;
      };
      // THE TOMBSTONE HORIZON (`tombstoneTtlMs`, today's `sweepRunTombstones`): the organization's `swept` tombstones
      // at least that old, by their time on the sweep's clock, in batches of 1,000 through `(org_id, run_digest)`, the
      // condition repeated in each delete. An `erased` row is a fence: only its conversion above ages it.
      let aged = 0;
      if (ttlMs !== undefined) {
        const cut = cutOf(d, ttlMs, nowMs);
        let after: Buffer | undefined;
        for (;;) {
          const page = await engine.query(
            `SELECT run_digest FROM ${tb} WHERE org_id = $1${after ? ' AND run_digest > $2' : ''} AND ${d.id('kind')} = 'swept' AND at <= ${cut} ORDER BY run_digest LIMIT 1000`,
            after ? [orgId, d.bindBytes(after)] : [orgId],
          );
          if (!page.rows.length) break;
          aged += await engine.transaction(async (q) => {
            let k = 0;
            for (const x of page.rows) {
              const g = d.readBytes(x.run_digest)!;
              q.locks.note('run_tombstones', [orgId, g.toString('hex')], 'exclusive');
              k += (await q.query(`DELETE FROM ${tb} WHERE org_id = $1 AND run_digest = $2 AND ${d.id('kind')} = 'swept' AND at <= ${cut}`, [orgId, d.bindBytes(g)])).rowCount;
            }
            return k;
          }, { label: 'cancel.sweepTombstones' });
          if (page.rows.length < 1000) break;
          after = d.readBytes(page.rows[page.rows.length - 1]!.run_digest)!;
        }
      }
      const swept = aged + await sweep('run_tombstones', 'run_digest');
      const batchSwept = await sweep('batch_tombstones', 'batch_digest');
      return { tombstonesSwept: swept, fencesSwept: fences, ...(batchSwept > 0 ? { batchTombstonesSwept: batchSwept } : {}) };
    },
  };
  return impl;
}

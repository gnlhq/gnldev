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
import { carryWaitIn, moveRunCountIn, recordRunChangeIn } from '../admission/sql.js';
import { deriveStatus, canceledRow, stillWaits } from '../admission/rules.js';
import type { RunStatus, StartedBy } from '../admission/types.js';
import { atMs, endingLevel1In, leaveWorkflowPointIn, writeOutcomeIn } from '../steps/sql.js';
import { endingTailIn, finalEndingIn } from '../endings/package-sql.js';
import { delegatedChildIn } from '../endings/outcome-sql.js';
import { relistIn } from '../tool-calls/sql.js';
import { awaitsAnswerSql, doubtCallsSql, doubtStepsSql } from '../tool-calls/doubt.js';
import { deleteSideIn, sideIn, updateSideIn } from '../tool-calls/side-sql.js';
import { fencedIn } from '../owners/sql.js';
import { tablesOf } from '../scheduler/installed.js';
import type { SidesByCall } from '../endings/package-sql.js';
import { cancelInsideIn as insidePath, type CancelEngine, type CancelRun, type CancelTx, type Candidate, type Repeat } from './paths.js';
import type { CancelImpl } from './ops.js';
import type { CanceledBy } from './types.js';
import { ERASED_BLANK, LATER_TABLES, waitsTally } from './rules.js';
import { byKey, deleteMany, deleteRowsOf, idPages, treeTxOf } from './tree-sql.js';

/**
 * Never-ended, for retention: no ending recorded, or `running` again over an ending an older version left in `ended_at`
 * (such a run has not ended, whatever that time says). `status <> 'completed'` lets the open runs' index answer the second.
 */
const NEVER_ENDED = `(ended_at IS NULL OR (status <> 'completed' AND outcome = 'running'))`;
const HAS_ENDED = `ended_at IS NOT NULL AND (outcome IS NULL OR outcome <> 'running')`;
/** Started, and no ending recorded: `running`, or an older version's row with no outcome (paths.ts `noEnding`'s first half; `a` qualifies the columns). */
const openRun = (a: string): string => `${a}admitted_at IS NOT NULL AND (${a}outcome = 'running' OR (${a}outcome IS NULL AND ${a}ended_at IS NULL))`;
/** paths.ts `noEnding`: such a run that waits on nothing and carries no cancel, so nothing says how it ended. */
const noEndingCond = (a: string): string => `${a}canceled_at IS NULL AND ${a}suspended_count = 0 AND ${openRun(a)}`;

const runCols = (d: SqlTx['dialect']): string[] => [d.id('kind'), 'run_id', 'canceled_at', 'cancel_cascade_at', 'outcome', 'suspended_count', 'waiting_children', 'started_by', 'parent_run_id', 'request_root_id', 'family_root_id', 'held_by_owner', 'owner_recorded', 'admitted_at', 'ended_at', 'attempt_epoch', 'holder_hold_id', `${d.exactTimeRead('last_activity_at')} AS last_activity_at`];
const DELEGATED_LIST = `('sub_agent', 'workflow_tool', 'network_step')`;
const ORPHAN_BATCH = 1000;

function runOf(tx: Pick<SqlTx, 'dialect'>, x: Record<string, unknown>): CancelRun {
  const d = tx.dialect;
  const outcome = d.readText(x.outcome);
  const suspended = d.readInt(x.suspended_count)!;
  const set = (v: unknown) => v !== null && v !== undefined;
  return {
    runId: d.readText(x.run_id)!, workflow: d.readText(x.kind) === 'workflow', canceled: set(x.canceled_at), cascadeDone: set(x.cancel_cascade_at), outcome, suspended, waitingChildren: d.readInt(x.waiting_children)!, status: deriveStatus(outcome, suspended, set(x.admitted_at)),
    startedBy: d.readText(x.started_by) as StartedBy, parentRunId: d.readText(x.parent_run_id), requestRootId: d.readText(x.request_root_id)!, familyRootId: d.readText(x.family_root_id)!,
    held: d.readBool(x.held_by_owner)!, ownerRecorded: d.readBool(x.owner_recorded)!, admitted: set(x.admitted_at), endedAt: set(x.ended_at),
    epoch: d.readInt(x.attempt_epoch)!, hold: d.readText(x.holder_hold_id), lastActivity: displayMillis(d.readTime(x.last_activity_at)!),
  };
}

/**
 * A run that waits on a person, or over a delegated run that does, BY ITS COUNTERS (`stillWaits`; never by its status: an
 * ended run reads its ending while a run under it waits, and that tree is not swept), or an outcome question open: a `questions` row of kind `outcome`, or a call or a workflow's step that awaits an
 * answer by the rule `pendingWork` lists it by (R21, tool-calls/doubt.ts; `ended`: of a canceled or failed run too). `a` qualifies the `runs` columns.
 */
export function waitsCond(tx: Pick<SqlTx, 'dialect'>, a: string, ended = false): string {
  return `((${a}suspended_count > 0 AND (${a}outcome IS NULL OR ${a}outcome <> 'canceled')) OR ${openCond(tx, a, ended)})`;
}

/** An outcome question open on the run: a `questions` row of kind `outcome`, or a call that awaits an answer (R21), of a run that did not complete (`ended: false`: of an open run alone). */
function openCond(tx: Pick<SqlTx, 'dialect'>, a: string, ended = true): string {
  const d = tx.dialect;
  return `(EXISTS (SELECT 1 FROM ${d.table('questions')} q WHERE q.org_id = ${a}org_id AND q.run_id = ${a}run_id AND q.${d.id('kind')} = 'outcome' `
    + `AND q.status IN ('pending', 'answered')) OR ${awaitsAnswerSql(d, a, ended)})`;
}

/** A horizon's cutoff: the store's clock, or the caller's `now` (epoch milliseconds, today's `SweepOptions.now`), less the horizon. */
function cutOf(d: Pick<SqlTx, 'dialect'>['dialect'], horizonMs: number, nowMs: number | undefined): string {
  return nowMs !== undefined ? atMs(d, String(Math.trunc(nowMs - horizonMs))) : d.plusMs(d.storeNow, String(-horizonMs));
}

/** A run a caller holds now: its lock or its lease, not expired on the store's clock. */
const HELD = (d: SqlTx['dialect']): string => `SELECT 1 AS found FROM ${d.table('run_holds')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} IN ('lock', 'lease') AND expires_at > ${d.storeNow}`;

/** The pick's whole condition (THE DELETE CARRIES THE PICK'S WHOLE CONDITION), its parameters appended to `params`. */
function repeatCond(tx: Pick<SqlTx, 'dialect'>, r: Repeat, params: unknown[]): string {
  const d = tx.dialect;
  if (r.kind === 'purge' || r.kind === 'owner') return '';
  params.push(d.bindBool(false), d.bindBool(true));
  const base = ` AND held_by_owner = ${d.boolParam(`$${params.length - 1}`)} AND owner_recorded = ${d.boolParam(`$${params.length}`)}`;
  if (r.kind === 'descendant') {
    if (!r.due) return base;
    const cut = cutOf(d, r.due.horizonMs, r.due.nowMs);
    const waiting = r.due.waitingMs === undefined ? '' : ` OR (admitted_at IS NOT NULL AND last_activity_at <= ${cutOf(d, r.due.waitingMs, r.due.nowMs)} AND ${waitsCond(tx, `${d.table('runs')}.`)})`;
    return `${base} AND ((${HAS_ENDED} AND ended_at <= ${cut}) OR (${NEVER_ENDED} AND last_activity_at <= ${cut})${waiting})`;
  }
  const cut = cutOf(d, r.horizonMs, r.nowMs);
  if (r.pick === 'ended') return `${base} AND ${HAS_ENDED} AND ended_at <= ${cut}`;
  if (r.pick === 'live') return `${base} AND ${NEVER_ENDED} AND admitted_at IS NOT NULL AND last_activity_at <= ${cut}`;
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
    ...treeTxOf(q, keys, orgId, fires, runCols(d).join(', '), (x) => runOf(q, x)),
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
        n += (await q.query(`UPDATE ${t('jobs')} SET status = 'cancelled', finished_at = ${d.storeNow}, last_error = 'run_erased', backoff_until = NULL WHERE org_id = $1 AND owner_key = $2 AND job_id = $3 AND status = $4`, [orgId, owner, job, d.readText(x.status)])).rowCount;
      }
      return n;
    },
    async deleteBatchItem(batchId, itemKey) {
      await del('batch_items', 'org_id = $1 AND batch_id = $2 AND item_key = $3', [orgId, batchId, itemKey], [orgId, batchId, itemKey]);
    },
    async lockRuns(ids) {
      const out = new Map<string, CancelRun>();
      for (const id of [...new Set(ids)].sort()) {
        const r = await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: id }, mode: 'exclusive', columns: runCols(d) });
        if (r) out.set(id, runOf(q, r));
      }
      return out;
    },
    async childrenOf(ids, delegatedOnly) {
      const out: string[] = [];
      for (let n = 0; n < ids.length; n += 500) {
        const some = ids.slice(n, n + 500);
        const r = await q.query(`SELECT run_id, parent_run_id FROM ${t('runs')} WHERE org_id = $1 AND parent_run_id IN (${some.map((_, k) => `$${k + 2}`).join(', ')})${delegatedOnly ? ` AND started_by IN ${DELEGATED_LIST}` : ''}`, [orgId, ...some]);
        out.push(...r.rows.map((x) => d.readText(x.run_id)!));
      }
      return out;
    },
    dropLock: (runId) => endingLevel1In(q, orgId, runId),
    async held(runId) {
      for (const kind of ['lease', 'lock']) await lockedRead(q, { table: 'run_holds', key: { org_id: orgId, run_id: runId, kind, holder_slot: '' }, mode: 'exclusive', columns: ['run_id'] });
      return (await q.query(HELD(d), [orgId, runId])).rows.length > 0;
    },
    async flag(runId, reason, by, overwrite) {
      const json = payloadTextOrNull(reason); // an opaque payload: the payload codec (PL132)
      const sql = overwrite
        ? `UPDATE ${t('runs')} SET canceled_at = ${d.storeNow}, cancel_reason = $3, canceled_by = COALESCE(canceled_by, $4) WHERE org_id = $1 AND run_id = $2`
        : `UPDATE ${t('runs')} SET canceled_at = ${d.storeNow}, cancel_reason = $3, canceled_by = $4 WHERE org_id = $1 AND run_id = $2 AND canceled_at IS NULL`;
      return (await q.query(sql, [orgId, runId, json, by])).rowCount === 1;
    },
    endCanceled: (runId) => writeOutcomeIn(q, orgId, runId, { status: 'canceled', notAfterTerminal: true }, () => `, ended_at = ${d.storeNow}`),
    async endFailedCanceled(runId) {
      q.locks.note('runs', [orgId, runId], 'exclusive');
      return (await q.query(`UPDATE ${t('runs')} SET outcome = 'canceled', outcome_at = ${d.storeNow}, ended_at = ${d.storeNow}, last_activity_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND outcome = 'failed'`, [orgId, runId])).rowCount === 1;
    },
    async endWorkflow(runId, to) {
      const x = (await q.query(`SELECT wf_status, suspend_seq FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0];
      const was = x ? d.readText(x.wf_status) : undefined;
      if (was === undefined || was === 'canceled' || was === 'completed' || was === to) return;
      await leaveWorkflowPointIn(q, orgId, runId, { wfStatus: was, suspendSeq: d.readInt(x!.suspend_seq)! }, 'canceled');
      q.locks.note('runs', [orgId, runId], 'exclusive');
      await q.query(`UPDATE ${t('runs')} SET wf_status = $3 WHERE org_id = $1 AND run_id = $2`, [orgId, runId, to]);
    },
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
    async allPicked(ids, repeat) {
      for (const [some, list] of idPages(ids)) {
        const params: unknown[] = [orgId, ...some];
        const cond = repeatCond(q, repeat, params);
        const n = async (more: string, ps: unknown[]) => Number((await q.query(`SELECT COUNT(*) AS n FROM ${t('runs')} WHERE org_id = $1 AND run_id IN (${list})${more}`, ps)).rows[0]!.n);
        if ((await n(cond, params)) !== (await n('', [orgId, ...some]))) return false;
      }
      return true;
    },
    leaveParent: (run) => carryWaitIn(q, orgId, run.runId, run.status === 'suspended', false, { startedBy: run.startedBy, parentRunId: run.parentRunId }),
    eraseSides: (runId, sides, root) => eraseSidesIn(q, keys, orgId, runId, sides, root),
  };
}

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

/**
 * The rows of `ids` that are still orphans, deleted. Their own rows are locked first, WITHOUT WAITING (one an admission is
 * writing is no orphan), then the `runs` rows are looked for by a plain read of that moment: this transaction never asks
 * for a lock on a run, so it stands in no cycle with an admission, which takes the run's row before this one. An
 * admission that comes after waits here, finds the row gone and writes its own (admission/sql.ts `upsertDetails`).
 */
async function deleteOrphansIn(q: SqlTx, orgId: string, ids: readonly string[], cut: string): Promise<number> {
  const d = q.dialect;
  const [, list] = idPages(ids)[0]!;
  const skip = d.name === 'sqlite' ? '' : `${d.lockSuffix('exclusive')} SKIP LOCKED`;
  for (const id of ids) q.locks.note('run_details', [orgId, id], 'exclusive');
  const mine = (await q.query(`SELECT run_id FROM ${d.table('run_details')}${byKey(d)} WHERE org_id = $1 AND run_id IN (${list}) AND created_at <= ${cut} ORDER BY run_id${skip}`, [orgId, ...ids])).rows.map((x) => d.readText(x.run_id)!);
  if (!mine.length) return 0;
  const born = new Set((await q.query(`SELECT run_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id IN (${idPages(mine)[0]![1]})`, [orgId, ...mine])).rows.map((x) => d.readText(x.run_id)!));
  const gone = mine.filter((id) => !born.has(id));
  return gone.length ? deleteMany(q, 'run_details', `org_id = $1 AND run_id IN (${idPages(gone)[0]![1]})`, [orgId, ...gone]) : 0;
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
        const r = await engine.query(`SELECT ${runCols(d).join(', ')} FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        return r.rows[0] ? runOf(engine, r.rows[0]) : undefined;
      };
      return {
        read: one,
        async children(runId, delegatedOpen) {
          const open = delegatedOpen ? ` AND started_by IN ${DELEGATED_LIST} AND canceled_at IS NULL AND (outcome IS NULL OR outcome <> 'completed')` : '';
          const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND parent_run_id = $2 AND run_id <> $2${open} ORDER BY run_id`, [orgId, runId]);
          return r.rows.map((x) => d.readText(x.run_id)!);
        },
        async readMany(runIds) {
          const out = new Map<string, CancelRun>();
          for (const [some, list] of idPages(runIds)) for (const x of (await engine.query(`SELECT ${runCols(d).join(', ')} FROM ${t('runs')} WHERE org_id = $1 AND run_id IN (${list})`, [orgId, ...some])).rows) out.set(d.readText(x.run_id)!, runOf(engine, x));
          return out;
        },
        async childrenMany(runIds, delegatedOnly) {
          const out: Array<{ runId: string; parentRunId: string }> = [];
          for (const [some, list] of idPages(runIds)) {
            const r = await engine.query(`SELECT run_id, parent_run_id FROM ${t('runs')} WHERE org_id = $1 AND parent_run_id IN (${list}) AND run_id <> parent_run_id${delegatedOnly ? ` AND started_by IN ${DELEGATED_LIST}` : ''} ORDER BY run_id`, [orgId, ...some]);
            for (const x of r.rows) out.push({ runId: d.readText(x.run_id)!, parentRunId: d.readText(x.parent_run_id)! });
          }
          return out;
        },
        async pick(kind, horizonMs, suspendedTtlMs, limit, nowMs, ends, after, keepsUnfinished, doubt) {
          const cut = cutOf(d, horizonMs, nowMs);
          const top = `NOT (r.started_by IN ${DELEGATED_LIST} AND r.parent_run_id IS NOT NULL AND r.parent_run_id <> r.run_id AND EXISTS (SELECT 1 FROM ${t('runs')} p WHERE p.org_id = r.org_id AND p.run_id = r.parent_run_id))`;
          // An open run under a parent that is open too, or whose cancel is about to end it, is its parent's: named by the topmost.
          const under = `EXISTS (SELECT 1 FROM ${t('runs')} p WHERE p.org_id = r.org_id AND p.run_id = r.parent_run_id AND p.run_id <> r.run_id AND ((p.canceled_at IS NOT NULL AND p.cancel_cascade_at IS NULL) OR (${openRun('p.')})))`;
          // An ended run over a delegated run with no ending is kept with it: left out here, so it is not walked every pass.
          // One past `suspendedTtlMs` may go by it (its call awaits an answer), so its tree is walked.
          const young = suspendedTtlMs === undefined ? '' : ` AND k.last_activity_at > ${cutOf(d, suspendedTtlMs, nowMs)}`;
          const kept = kind === 'unended' ? ` AND ${noEndingCond('r.')} AND NOT (r.started_by IN ${DELEGATED_LIST} AND ${under})`
            : !keepsUnfinished ? ''
              : kind === 'live' ? ` AND NOT (${noEndingCond('r.')})`
                : kind === 'ended' ? ` AND ((r.canceled_at IS NOT NULL AND r.cancel_cascade_at IS NULL) OR NOT EXISTS (SELECT 1 FROM ${t('runs')} k WHERE k.org_id = r.org_id AND k.parent_run_id = r.run_id AND k.run_id <> r.run_id AND k.started_by IN ${DELEGATED_LIST} AND ${noEndingCond('k.')}${young}))`
                  : '';
          const tops = kind === 'unended' ? '' : !ends || kind === 'ended' || kind === 'birth' ? ` AND ${top}` : kind === 'waiting' ? ` AND (${top} OR r.ended_at IS NULL OR r.outcome = 'running')` : '';
          const where = kind === 'ended' ? `${HAS_ENDED} AND ended_at <= ${cut}`
            : kind === 'live' || kind === 'unended' ? `${NEVER_ENDED} AND admitted_at IS NOT NULL AND last_activity_at <= ${cut}`
              : kind === 'waiting' ? `admitted_at IS NOT NULL AND last_activity_at <= ${cut} AND ${waitsCond(engine, 'r.')}`
                : `admitted_at IS NULL AND created_at <= ${cut} AND last_activity_at <= ${cut}`;
          const ttl = suspendedTtlMs === undefined ? '0' : `CASE WHEN r.last_activity_at <= ${cutOf(d, suspendedTtlMs, nowMs)} THEN 1 ELSE 0 END`;
          const open = `CASE WHEN ${openCond(engine, 'r.')} THEN 1 ELSE 0 END`;
          const asked = doubt === undefined ? '' : ` AND CASE WHEN ${openCond(engine, 'r.')}${suspendedTtlMs === undefined ? '' : ` AND r.last_activity_at > ${cutOf(d, suspendedTtlMs, nowMs)}`} THEN 1 ELSE 0 END = ${doubt === 'only' ? 1 : 0}`;
          const r = await engine.query(
            `SELECT r.run_id, r.held_by_owner, r.owner_recorded, r.suspended_count, r.outcome, r.admitted_at, r.ended_at, ${ttl} AS past_ttl, ${open} AS open_q FROM ${t('runs')} r WHERE r.org_id = $1 AND ${where.replace(/(?<![.\w])(ended_at|admitted_at|last_activity_at|created_at)\b/g, 'r.$1')}${tops}${kept}${asked}${after === '' ? '' : ' AND r.run_id > $2'} ORDER BY r.run_id LIMIT ${Math.trunc(limit)}`,
            after === '' ? [orgId] : [orgId, after],
          );
          return r.rows.map((x): Candidate => {
            const suspended = stillWaits(d.readText(x.outcome), d.readInt(x.suspended_count)!);
            return {
              runId: d.readText(x.run_id)!, held: d.readBool(x.held_by_owner)!, ownerRecorded: d.readBool(x.owner_recorded)!, suspended, waits: suspended || Number(x.open_q) === 1, inDoubt: Number(x.open_q) === 1,
              pastSuspendedTtl: Number(x.past_ttl) === 1, ended: x.ended_at !== null && x.ended_at !== undefined && d.readText(x.outcome) !== 'running',
            };
          });
        },
        async waitingChildren(runIds) {
          const out: Array<{ runId: string; parentRunId: string; inDoubt: boolean }> = [];
          for (const [some, list] of idPages(runIds)) {
            const r = await engine.query(`SELECT r.run_id, r.parent_run_id, CASE WHEN ${openCond(engine, 'r.')} THEN 1 ELSE 0 END AS open_q FROM ${t('runs')} r `
              + `WHERE r.org_id = $1 AND r.parent_run_id IN (${list}) AND r.run_id <> r.parent_run_id AND r.started_by IN ${DELEGATED_LIST} AND r.canceled_at IS NULL AND ${waitsCond(engine, 'r.')} ORDER BY r.run_id`, [orgId, ...some]);
            for (const x of r.rows) out.push({ runId: d.readText(x.run_id)!, parentRunId: d.readText(x.parent_run_id)!, inDoubt: Number(x.open_q) === 1 });
          }
          return out;
        },
        async waitsFor(runIds) {
          const told = waitsTally();
          for (const [some, list] of idPages(runIds)) {
            const at = [orgId, ...some];
            for (const x of (await engine.query(`SELECT DISTINCT run_id, ${d.id('kind')} AS asked, status FROM ${t('questions')} WHERE org_id = $1 AND run_id IN (${list}) AND status IN ('pending', 'answered')`, at)).rows) told.question(d.readText(x.run_id)!, d.readText(x.asked)!, d.readText(x.status)!);
            for (const x of (await engine.query(`SELECT r.run_id FROM ${t('runs')} r WHERE r.org_id = $1 AND r.run_id IN (${list}) AND ${awaitsAnswerSql(d, 'r.', true)}`, at)).rows) told.call(d.readText(x.run_id)!);
            for (const x of (await engine.query(`SELECT DISTINCT run_id, wait_kind FROM ${t('run_waits')} WHERE org_id = $1 AND run_id IN (${list}) AND state = 'waiting'`, at)).rows) told.wait(d.readText(x.run_id)!, d.readText(x.wait_kind));
          }
          return told.all;
        },
        async orphans(horizonMs, nowMs, after) {
          // The orphans alone: the row of a run that is there is never read for a delete, let alone waited for.
          const page = await engine.query(`SELECT x.run_id, CASE WHEN x.created_at <= ${cutOf(d, horizonMs, nowMs)} THEN 1 ELSE 0 END AS past FROM ${t('run_details')} x WHERE x.org_id = $1 AND x.run_id > $2 `
            + `AND NOT EXISTS (SELECT 1 FROM ${t('runs')} r WHERE r.org_id = x.org_id AND r.run_id = x.run_id) ORDER BY x.run_id LIMIT ${ORPHAN_BATCH}`, [orgId, after]);
          const rows = page.rows.map((x) => ({ runId: d.readText(x.run_id)!, past: Number(x.past) === 1 }));
          return { rows, ...(rows.length === ORPHAN_BATCH ? { next: rows[rows.length - 1]!.runId } : {}) };
        },
        async dropOrphans(runIds, horizonMs, nowMs) {
          let n = 0;
          for (const [some] of idPages(runIds)) n += await engine.transaction((q) => deleteOrphansIn(q, orgId, some, cutOf(d, horizonMs, nowMs)), { label: 'cancel.sweepOrphans' });
          return n;
        },
        fenced: (ids) => fencedIn(engine, keys, orgId, ids),
        async deleteLeft(ids) {
          const fires = (await tablesOf(engine)).has('trigger_fires');
          for (const x of LATER_TABLES) await engine.transaction((q) => deleteRowsOf(q, orgId, ids, [x], fires), { label: 'cancel.finishRemoval' });
        },
        async weigh(runIds, cap) {
          let n = 0;
          for (const [some, list] of idPages(runIds)) {
            if (n > cap) return n;
            const count = (table: string, of: string) => `(SELECT COUNT(*) FROM (SELECT 1 AS one FROM ${t(table)} WHERE org_id = $1 AND ${of} IN (${list}) LIMIT ${cap + 1}) ${table}_n)`;
            n += Number((await engine.query(`SELECT ${count('steps', `owner_kind = 'run' AND owner_id`)} + ${count('run_events', 'run_id')} + ${count('tool_calls', 'run_id')} AS n`, [orgId, ...some])).rows[0]!.n);
          }
          return n;
        },
        async flagOf(runId) {
          const r = await engine.query(`SELECT ${d.exactTimeRead('canceled_at')} AS canceled_at, ${d.jsonRead('cancel_reason')}, canceled_by, outcome, ${d.exactTimeRead('outcome_at')} AS outcome_at FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
          const x = r.rows[0];
          if (!x || !canceledRow(x.canceled_at, d.readText(x.outcome))) return undefined;
          // (A canceled run with no flag, `canceledRow`: canceled when its outcome says so.)
          const at = d.readTime(x.canceled_at) ?? d.readTime(x.outcome_at);
          const reason = d.readText(x.cancel_reason);
          return { atMs: at ? displayMillis(at) : 0, reason: payloadOrAbsent(reason), by: d.readText(x.canceled_by) };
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
        async doubtCalls(runId, ended) {
          const r = await engine.query(doubtCallsSql(d, ended), [orgId, runId]);
          const steps = await engine.query(doubtStepsSql(d, ended), [orgId, runId]);
          return [...r.rows.map((x) => d.readText(x.call_id)!), ...steps.rows.map((x) => d.readText(x.step_key)!)];
        },
        async openOutcomeCalls(runId) {
          const r = await engine.query(`SELECT call_id FROM ${t('questions')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'outcome' AND status IN ('pending', 'answered')`, [orgId, runId]);
          return r.rows.map((x) => d.readText(x.call_id) ?? '');
        },
        async clock() {
          const r = await engine.query(`SELECT ${d.exactTimeRead(d.storeNow)} AS now_at`);
          return displayMillis(d.readTime(r.rows[0]!.now_at)!);
        },
        async executingOf(runIds, horizonMs, nowMs) {
          const out = new Set<string>();
          for (const [some, list] of idPages(runIds)) {
            const r = await engine.query(`SELECT run_id FROM ${t('runs')} WHERE org_id = $1 AND run_id IN (${list}) AND outcome = 'running' AND last_activity_at > ${cutOf(d, horizonMs, nowMs)} `
              + `UNION SELECT run_id FROM ${t('run_holds')} WHERE org_id = $1 AND run_id IN (${list}) AND ${d.id('kind')} IN ('lock', 'lease') AND expires_at > ${d.storeNow}`, [orgId, ...some]);
            for (const x of r.rows) out.add(d.readText(x.run_id)!);
          }
          return out;
        },
        async holdersOf(runIds) {
          const host = new Map<string, string[]>();
          const executor = new Map<string, string>();
          const call = new Map<string, { processId?: string; holdId: string }>();
          for (const [some, list] of idPages(runIds)) {
            for (const x of (await engine.query(`SELECT run_id, process_id FROM ${t('run_holds')} WHERE org_id = $1 AND run_id IN (${list}) AND ${d.id('kind')} = 'host'`, [orgId, ...some])).rows) host.set(d.readText(x.run_id)!, [...(host.get(d.readText(x.run_id)!) ?? []), d.readText(x.process_id)!]);
            for (const x of (await engine.query(`SELECT run_id, exec_status, holder_process_id, holder_hold_id FROM ${t('runs')} WHERE org_id = $1 AND run_id IN (${list}) AND ((exec_status = 'running' AND holder_process_id IS NOT NULL) OR (exec_status IS NULL AND holder_hold_id IS NOT NULL))`, [orgId, ...some])).rows) {
              const proc = d.readText(x.holder_process_id);
              if (d.readText(x.exec_status) === null) call.set(d.readText(x.run_id)!, { ...(proc !== null ? { processId: proc } : {}), holdId: d.readText(x.holder_hold_id)! });
              else executor.set(d.readText(x.run_id)!, proc!);
            }
          }
          return runIds.map((runId) => ({ runId, host: host.get(runId) ?? [], ...(executor.has(runId) ? { executor: executor.get(runId)! } : {}), ...(call.has(runId) ? { call: call.get(runId)! } : {}) }));
        },
        async effectsOf(runIds) {
          const calls = new Map<string, Set<string>>();
          const put = (id: string, call: string) => { const has = calls.get(id); if (has) has.add(call); else calls.set(id, new Set([call])); };
          for (const [some, list] of idPages(runIds)) {
            for (const x of (await engine.query(`SELECT run_id, call_id FROM ${t('questions')} WHERE org_id = $1 AND run_id IN (${list}) AND ${d.id('kind')} = 'outcome' AND status IN ('pending', 'answered')`, [orgId, ...some])).rows) put(d.readText(x.run_id)!, d.readText(x.call_id) ?? '');
            // The few that hold such a call or step are asked for them one by one.
            for (const x of (await engine.query(`SELECT r.run_id FROM ${t('runs')} r WHERE r.org_id = $1 AND r.run_id IN (${list}) AND ${awaitsAnswerSql(d, 'r.', true)}`, [orgId, ...some])).rows) for (const c of await this.doubtCalls(d.readText(x.run_id)!, true)) put(d.readText(x.run_id)!, c);
          }
          return new Map([...calls].map(([id, of]) => [id, of.size]));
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

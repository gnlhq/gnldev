// The queue domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite), over the dialect layer: the
// statements of paths.ts's `QueueTx` and `QueueEngine`, and the jobs deletions, the sweep and the worker presence.
// Every row lock is noted in the transaction's lock record; every statement that writes a `runs` row records the run's
// change for the feed (`recordRunChangeIn`) last.
import type { Caller } from '../../contract/identity.js';
import type { KeyRing } from '../keys.js';
import { moveRunCountIn, newRunValues, recordRunChangeIn, takeHoldIn } from '../admission/sql.js';
import { canceledRow, startedByOfId } from '../admission/rules.js';
import { cancelInsideIn, sqlCancel } from '../cancel/sql.js';
import { removeItemRunPath } from '../cancel/paths.js';
import { readOwnerMarksIn, tombstoneCheckIn } from '../owners/sql.js';
import { firstWinsInsert, lockedRead } from '../sql-helpers.js';
import type { Row, SqlDialect, SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { atMs } from '../steps/sql.js';
import { endPendingIn } from '../endings/package-sql.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { BATCH_DIGEST_TAG, batchDigestsOf, rootBatchDigestsOf, type Place, type PutTime } from './rules.js';
import type { Candidate, FullKey, JobRow, LeaseRow, QueueEngine, QueueTx } from './paths.js';
import type { QueueImpl } from './ops.js';
import type { JobOwnerKind, JobStatus, LaneCursor } from './types.js';
import { payloadOf, payloadText } from '../values.js';

type Q = Pick<SqlTx, 'dialect' | 'query'>;
const isMysql = (d: SqlDialect) => d.name === 'mysql' || d.name === 'mariadb';
const LIVE_SQL = `('waiting', 'pending', 'running')`;

const jobCols = (d: SqlDialect) => ['org_id', 'owner_key', 'job_id', 'owner_kind', d.id('kind'), d.jsonRead('payload'), 'payload_fp', 'run_id', 'status', 'attempts'].join(', ');
function jobOf(d: SqlDialect, r: Row): JobRow {
  const p = d.readText(r.payload);
  return {
    orgId: d.readText(r.org_id)!, ownerKey: d.readText(r.owner_key)!, jobId: d.readText(r.job_id)!, ownerKind: d.readText(r.owner_kind) as JobOwnerKind,
    kind: d.readText(r.kind)!, payload: p === null ? null : payloadOf(p), payloadFp: d.readBytes(r.payload_fp), runId: d.readText(r.run_id)!,
    status: d.readText(r.status) as JobStatus, attempts: d.readInt(r.attempts)!,
  };
}
const KEY = 'org_id = $1 AND owner_key = $2 AND job_id = $3';
const keyParams = (k: FullKey) => [k.orgId, k.ownerKey, k.jobId];
const jsonText = (v: unknown): string => JSON.stringify(v === undefined ? null : v);
// A job's payload is an opaque payload: the payload codec (PL132), `undefined` kept as today; a batch item's preflight
// (the store's own plain record) stays plain JSON.

/** A put-back's time: kept (the column itself), the store's clock, or the clock plus ms. */
function putTime(d: SqlDialect, col: string, t: PutTime): string {
  if (t === 'kept') return col;
  if (t === 'now') return d.storeNow;
  return d.plusMs(d.storeNow, String(Math.trunc(t.plusMs)));
}

function batchTombIn(d: SqlDialect, keys: KeyRing, orgId: string, batchId: string, adopted: boolean): { where: string; params: unknown[] } {
  const own = batchDigestsOf(keys, orgId, batchId);
  const params: unknown[] = [orgId, ...own.map((g) => d.bindBytes(g))];
  let where = `(org_id = $1 AND batch_digest IN (${own.map((_, i) => `$${i + 2}`).join(', ')}))`;
  if (adopted && orgId !== '') {
    const root = rootBatchDigestsOf(keys, batchId);
    const first = params.length + 1;
    params.push('', ...root.map((g) => d.bindBytes(g)));
    where += ` OR (org_id = $${first} AND batch_digest IN (${root.map((_, i) => `$${first + 1 + i}`).join(', ')}))`;
  }
  return { where: `(${where})`, params };
}

/** The statements of one SQL transaction. */
export function queueTxOf(q: SqlTx, keys: KeyRing): QueueTx {
  const d = q.dialect;
  const t = (s: string) => d.table(s);
  // A row this transaction holds already (its FOR UPDATE read, or an earlier write) is not noted again: the lock
  // record lists each row once, in the place it was first locked.
  const heldKeys = new Set<string>();
  const once = (table: string, key: readonly unknown[]) => { const k = `${table}\u0000${JSON.stringify(key)}`; if (heldKeys.has(k)) return false; heldKeys.add(k); return true; };
  const note = (table: string, key: unknown[]) => { if (once(table, key)) q.locks.note(table, key, 'exclusive'); };
  const readJobIn = async (k: FullKey, lock: boolean): Promise<JobRow | undefined> => {
    if (lock) {
      const r = await lockedRead(q, { table: 'jobs', key: { org_id: k.orgId, owner_key: k.ownerKey, job_id: k.jobId }, mode: 'exclusive', columns: [jobCols(d)] });
      once('jobs', keyParams(k));
      return r ? jobOf(d, r) : undefined;
    }
    const r = await q.query(`SELECT ${jobCols(d)} FROM ${t('jobs')} WHERE ${KEY}`, keyParams(k));
    return r.rows[0] ? jobOf(d, r.rows[0]) : undefined;
  };
  const hold = `NOT EXISTS (SELECT 1 FROM ${t('run_holds')} h WHERE h.org_id = j.org_id AND h.run_id = j.run_id AND h.${d.id('kind')} = 'lease')`;
  return {
    async laneEnqueue(orgId, dueMs, lower) {
      note('job_lanes', [orgId]);
      const due = dueMs === null ? null : atMs(d, '$2');
      const at = due === null ? d.storeNow : `CASE WHEN ${due} > ${d.storeNow} THEN ${due} ELSE ${d.storeNow} END`;
      const set = lower ? `, next_due_at = CASE WHEN next_due_at IS NULL OR next_due_at > ${at} THEN ${at} ELSE next_due_at END` : '';
      const params = due === null ? [orgId] : [orgId, dueMs];
      if (isMysql(d)) {
        const u = await q.query(`UPDATE ${t('job_lanes')} SET next_seq = next_seq + 1${set} WHERE org_id = $1`, params);
        if (u.rowCount === 0) return undefined;
        const r = await q.query(`SELECT next_seq FROM ${t('job_lanes')} WHERE org_id = $1`, [orgId]);
        return d.readInt(r.rows[0]!.next_seq)! - 1;
      }
      const r = await q.query(`UPDATE ${t('job_lanes')} SET next_seq = next_seq + 1${set} WHERE org_id = $1 RETURNING next_seq`, params);
      return r.rows[0] ? d.readInt(r.rows[0].next_seq)! - 1 : undefined;
    },
    async lockLane(orgId) {
      if (!once('job_lanes', [orgId])) return;
      await lockedRead(q, { table: 'job_lanes', key: { org_id: orgId }, mode: 'exclusive', columns: ['org_id'] });
    },
    async lowerLane(k, column) {
      note('job_lanes', [k.orgId]);
      const v = `(SELECT j.${column} FROM ${t('jobs')} j WHERE j.org_id = $1 AND j.owner_key = $2 AND j.job_id = $3)`;
      await q.query(`UPDATE ${t('job_lanes')} SET next_due_at = ${v} WHERE org_id = $1 AND (next_due_at IS NULL OR next_due_at > ${v})`, keyParams(k));
    },
    readJob: (k) => readJobIn(k, false),
    lockJob: (k) => readJobIn(k, true),
    async depth(orgId, limit) {
      const n = Math.trunc(limit) + 1;
      const branch = (s: string) => `SELECT * FROM (SELECT 1 AS x FROM ${t('jobs')} WHERE status = '${s}' AND org_id = $1 LIMIT ${n}) ${s}x`;
      const r = await q.query(`SELECT COUNT(*) AS n FROM (${branch('waiting')} UNION ALL ${branch('pending')} UNION ALL ${branch('running')}) z`, [orgId]);
      return Math.min(n, d.readInt(r.rows[0]!.n)!);
    },
    async insertJob(v) {
      note('jobs', [v.orgId, v.ownerKey, v.jobId]);
      const params: unknown[] = [v.orgId, v.ownerKey, v.jobId, v.ownerKind, v.kind, payloadText(v.payload), v.payloadFp ? d.bindBytes(v.payloadFp) : null, v.runId, d.bindInt(v.seq)];
      let due = d.storeNow;
      let runAt = 'NULL';
      if (v.runAtMs !== null) { params.push(v.runAtMs); due = atMs(d, `$${params.length}`); runAt = due; }
      const order = due === d.storeNow ? d.storeNow : `CASE WHEN ${due} > ${d.storeNow} THEN ${due} ELSE ${d.storeNow} END`;
      let status = `'pending'`;
      let attempts = '0';
      let finished = 'NULL';
      let backoff = 'NULL';
      if (v.copy) {
        // A `moveJob` copy: the source's attempts, `backoff_until`, and a finished source's status and `finished_at` (read exactly, bound back).
        const s = await q.query(`SELECT ${d.exactTimeRead('backoff_until')} AS backoff_until, ${d.exactTimeRead('finished_at')} AS finished_at FROM ${t('jobs')} WHERE ${KEY}`, keyParams(v.copy.from));
        const src = s.rows[0]!;
        const bind = (x: ExactTime | null) => { if (x === null) return 'NULL'; params.push(d.bindTime(x)); return d.exactTimeBind(`$${params.length}`); };
        backoff = bind(d.readTime(src.backoff_until));
        params.push(v.copy.status); status = `$${params.length}`;
        params.push(d.bindInt(v.copy.attempts)); attempts = `$${params.length}`;
        if (v.copy.status !== 'pending') finished = bind(d.readTime(src.finished_at));
      }
      await q.query(
        `INSERT INTO ${t('jobs')} (org_id, owner_key, job_id, owner_kind, ${d.id('kind')}, payload, payload_fp, run_id, last_error, status, finished_at, attempts, due_at, order_at, seq, enqueued_at, run_at, backoff_until) `
        + `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, ${status}, ${finished}, ${attempts}, ${due}, ${order}, $9, ${d.storeNow}, ${runAt}, ${backoff})`, params);
    },
    async claim(k, read) {
      const col = read === 'waiting' ? 'due_at' : 'order_at';
      const lock = d.lockSuffix('exclusive');
      note('jobs', keyParams(k));
      const r = await q.query(
        `SELECT ${jobCols(d)} FROM ${t('jobs')} j WHERE j.org_id = $1 AND j.owner_key = $2 AND j.job_id = $3 AND j.status = $4 AND j.${col} <= ${d.storeNow} AND ${hold}${lock}${lock ? ' SKIP LOCKED' : ''}`,
        [...keyParams(k), read],
      );
      if (!r.rows[0]) return undefined;
      const u = await q.query(`UPDATE ${t('jobs')} SET status = 'running', attempts = attempts + 1 WHERE ${KEY} AND status = $4`, [...keyParams(k), read]);
      if (u.rowCount !== 1) return undefined;
      once('jobs', keyParams(k));
      const row = jobOf(d, r.rows[0]);
      return { ...row, status: 'running', attempts: row.attempts + 1 };
    },
    async putBack(k, p: Place) {
      note('jobs', keyParams(k));
      const backoff = p.backoff === 'kept' ? 'backoff_until' : p.backoff === 'null' ? 'NULL' : d.plusMs(d.storeNow, String(Math.trunc(p.backoff.plusMs)));
      const u = await q.query(
        `UPDATE ${t('jobs')} SET status = $4, order_at = ${putTime(d, 'order_at', p.orderAt)}, due_at = ${putTime(d, 'due_at', p.dueAt)}, attempts = attempts ${p.attemptsDelta === -1 ? '- 1' : '+ 0'}, backoff_until = ${backoff} WHERE ${KEY} AND status = 'running'`,
        [...keyParams(k), p.status],
      );
      return u.rowCount === 1;
    },
    async finish(k, from, to, o = {}) {
      note('jobs', keyParams(k));
      const params: unknown[] = [...keyParams(k), to];
      let extra = '';
      if (o.lastError !== undefined) { params.push(o.lastError); extra += `, last_error = $${params.length}`; }
      if (o.backoffMs !== undefined) extra += `, backoff_until = ${o.backoffMs > 0 ? d.plusMs(d.storeNow, String(Math.trunc(o.backoffMs))) : 'NULL'}`;
      const list = from.map((s) => { params.push(s); return `$${params.length}`; }).join(', ');
      const u = await q.query(`UPDATE ${t('jobs')} SET status = $4, finished_at = ${d.storeNow}${extra} WHERE ${KEY} AND status IN (${list})`, params);
      return u.rowCount === 1;
    },
    marks: (orgId, subjectId) => readOwnerMarksIn(q, orgId, subjectId),
    tombstone: (orgId, runId, adopted) => tombstoneCheckIn(q, keys, orgId, runId, adopted),
    async holdRun(orgId, runId) {
      note('runs', [orgId, runId]);
      const u = await q.query(`UPDATE ${t('runs')} SET held_by_owner = ${d.boolParam('$3')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindBool(true)]);
      if (u.rowCount === 0) {
        // MySQL counts changed rows: a row already held matches without a change.
        const r = await q.query(`SELECT thread_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
        if (!r.rows[0]) return undefined;
        await recordRunChangeIn(q, orgId, runId);
        return { threadId: d.readText(r.rows[0].thread_id) };
      }
      const r = await q.query(`SELECT thread_id FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
      await recordRunChangeIn(q, orgId, runId);
      return { threadId: d.readText(r.rows[0]!.thread_id) };
    },
    async threadState(orgId, threadId) {
      const r = await lockedRead(q, { table: 'threads', key: { org_id: orgId, thread_id: threadId }, mode: 'shared', columns: ['state'] });
      return r ? d.readText(r.state)! : undefined;
    },
    async birthRun(orgId, runId, caller: Caller) {
      const won = await firstWinsInsert(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, values: { ...newRunValues(q, {
        kind: null, startedBy: startedByOfId(runId), entityName: null, parentRunId: null, parentCallId: null, requestRootId: runId, familyRootId: runId,
        caller, threadId: null, outcome: null, admitted: false, epoch: 0,
      }), held_by_owner: true } });
      if (won === 'inserted') await moveRunCountIn(q, orgId, runId, undefined, 'pending');
      else await q.query(`UPDATE ${t('runs')} SET held_by_owner = ${d.boolParam('$3')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindBool(true)]);
      await recordRunChangeIn(q, orgId, runId);
      return won === 'inserted' ? 'born' : 'existed';
    },
    async runCanceled(orgId, runId) {
      const r = await q.query(`SELECT 1 AS x FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2 AND (outcome = 'canceled' OR (canceled_at IS NOT NULL AND (outcome IS NULL OR outcome <> 'completed')))`, [orgId, runId]);
      return r.rows.length > 0;
    },
    async lastJobOfRun(orgId, runId) {
      const r = await q.query(`SELECT status, last_error FROM ${t('jobs')} WHERE org_id = $1 AND run_id = $2 ORDER BY CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END, finished_at DESC, seq DESC LIMIT 1`, [orgId, runId]);
      const x = r.rows[0];
      return x ? { status: d.readText(x.status) as JobStatus, lastError: d.readText(x.last_error) } : undefined;
    },
    async lockRun(orgId, runId) {
      once('runs', [orgId, runId]);
      await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns: ['run_id'] });
    },
    async endRun(orgId, runId, ending) {
      const run = once('runs', [orgId, runId])
        ? await lockedRead(q, { table: 'runs', key: { org_id: orgId, run_id: runId }, mode: 'exclusive', columns: ['run_id', 'outcome', 'canceled_at'] })
        : (await q.query(`SELECT run_id, outcome, canceled_at FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows[0];
      if (!run) return;
      // A NEW statement after the row's lock (D5): another unfinished job of the run keeps the flag.
      const other = await q.query(`SELECT 1 AS x FROM ${t('jobs')} WHERE org_id = $1 AND run_id = $2 AND status IN ${LIVE_SQL} LIMIT 1`, [orgId, runId]);
      if (other.rows.length) return;
      // A record the job never started (`pending`) takes the job's ending (`endPendingIn`); a job's end that gives none
      // (a live or moved last job) leaves it `pending` with its `ended_at` (F9).
      const ended = ending ? '' : `, ended_at = CASE WHEN admitted_at IS NULL AND ended_at IS NULL THEN ${d.storeNow} ELSE ended_at END`;
      await q.query(`UPDATE ${t('runs')} SET held_by_owner = ${d.boolParam('$3')}${ended} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindBool(false)]);
      if (ending && (await endPendingIn(q, orgId, runId, ending))) return;
      // THE JOB IS CANCELED AND ITS RUN HAD STARTED (an attempt of it failed, or was cut off): the run is canceled with it, by the
      // cancel's own writes in this transaction, so no late code of its handler, and nobody else, runs it again. A failed run
      // keeps that ending under the flag; a completed one, or one canceled already, is not touched.
      const outcome = d.readText(run.outcome);
      if (ending?.status === 'canceled' && ending.reason === undefined && outcome !== 'completed' && !canceledRow(run.canceled_at, outcome)
        && (await cancelInsideIn(q, keys, orgId, runId, { kind: 'job_canceled' }, 'caller'))) return;
      await recordRunChangeIn(q, orgId, runId);
    },
    takeLease: (orgId, runId, take) => takeHoldIn(q, orgId, { runId, kind: 'lease' }, take),
    async dropLease(orgId, runId, token, reclaim) {
      note('run_holds', [orgId, runId, 'lease', '']);
      const params: unknown[] = [orgId, runId, token];
      let cond = '';
      if (reclaim) {
        if (reclaim.dead) { params.push(d.bindTime(reclaim.expiresAt)); cond = ` AND (expires_at < ${d.storeNow} OR expires_at = ${d.exactTimeBind(`$${params.length}`)})`; }
        else cond = ` AND expires_at < ${d.storeNow}`;
      }
      const r = await q.query(`DELETE FROM ${t('run_holds')} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'lease' AND holder_slot = '' AND token = $3${cond}`, params);
      return r.rowCount === 1;
    },
    async renewLease(orgId, runId, token, ttlMs) {
      note('run_holds', [orgId, runId, 'lease', '']);
      const r = await q.query(`UPDATE ${t('run_holds')} SET expires_at = ${d.plusMs(d.storeNow, String(Math.trunc(ttlMs)))} WHERE org_id = $1 AND run_id = $2 AND ${d.id('kind')} = 'lease' AND holder_slot = '' AND token = $3`, [orgId, runId, token]);
      return r.rowCount === 1;
    },
    async slots(kind) {
      const r = await q.query(
        `SELECT s.slot_no, s.token, CASE WHEN EXISTS (SELECT 1 FROM ${t('run_holds')} h WHERE h.org_id = s.lease_org_id AND h.run_id = s.lease_run_id AND h.${d.id('kind')} = 'lease' AND h.token = s.token) THEN 1 ELSE 0 END AS live FROM ${t('job_type_slots')} s WHERE s.${d.id('kind')} = $1`,
        [kind],
      );
      return r.rows.map((x) => ({ slot: d.readInt(x.slot_no)!, token: d.readText(x.token)!, live: Number(x.live) === 1 }));
    },
    async takeSlot(kind, slot, seen, l) {
      const holdId = l.processId !== undefined ? l.holdId ?? null : null;
      if (seen === undefined) {
        const won = await firstWinsInsert(q, { table: 'job_type_slots', key: { kind, slot_no: d.bindInt(slot) }, values: {
          lease_org_id: l.orgId, lease_run_id: l.runId, token: l.token, owner: l.owner, process_id: l.processId ?? null, hold_id: holdId, acquired_at: STORE_NOW,
        } });
        return won === 'inserted';
      }
      note('job_type_slots', [kind, slot]);
      const u = await q.query(
        `UPDATE ${t('job_type_slots')} SET lease_org_id = $3, lease_run_id = $4, token = $5, owner = $6, process_id = $7, hold_id = $8, acquired_at = ${d.storeNow} `
        + `WHERE ${d.id('kind')} = $1 AND slot_no = $2 AND token = $9 AND NOT EXISTS (SELECT 1 FROM ${t('run_holds')} h WHERE h.org_id = ${t('job_type_slots')}.lease_org_id AND h.run_id = ${t('job_type_slots')}.lease_run_id AND h.${d.id('kind')} = 'lease' AND h.token = ${t('job_type_slots')}.token)`,
        [kind, d.bindInt(slot), l.orgId, l.runId, l.token, l.owner, l.processId ?? null, holdId, seen],
      );
      return u.rowCount === 1;
    },
    async dropSlot(kind, token) {
      note('job_type_slots', [kind ?? '*', token]);
      if (kind === undefined) await q.query(`DELETE FROM ${t('job_type_slots')} WHERE token = $1`, [token]);
      else await q.query(`DELETE FROM ${t('job_type_slots')} WHERE ${d.id('kind')} = $1 AND token = $2`, [kind, token]);
    },
    async takeBatch(orgId, batchId, v) {
      for (let i = 0; ; i++) {
        const won = await firstWinsInsert(q, { table: 'batches', key: { org_id: orgId, batch_id: batchId }, values: {
          subject_id: v.subjectId, owner_kind: v.ownerKind, token: v.token, state: 'live', created_at: STORE_NOW, updated_at: STORE_NOW,
        } });
        const r = await lockedRead(q, { table: 'batches', key: { org_id: orgId, batch_id: batchId }, mode: 'exclusive', columns: ['state', 'token'] });
        if (r) return { inserted: won === 'inserted', state: d.readText(r.state)!, token: d.readText(r.token) };
        // A purge's (3) deleted the row between the insert's conflict and the lock: back to the insert, bounded.
        if (i >= 2) throw Object.assign(new Error(`@gnldev/durable: batch '${batchId}' kept changing under its plan; try again.`), { retryable: true });
      }
    },
    async shareBatch(orgId, batchId) {
      const r = await lockedRead(q, { table: 'batches', key: { org_id: orgId, batch_id: batchId }, mode: 'shared', columns: ['state'] });
      return r ? { state: d.readText(r.state)! } : undefined;
    },
    async batchTombstone(orgId, batchId, adopted) {
      const w = batchTombIn(d, keys, orgId, batchId, adopted);
      const r = await q.query(`SELECT 1 AS x FROM ${t('batch_tombstones')} WHERE ${w.where} AND (expires_at IS NULL OR expires_at > ${d.storeNow})`, w.params);
      return r.rows.length > 0;
    },
    async insertItem(orgId, batchId, item) {
      await firstWinsInsert(q, { table: 'batch_items', key: { org_id: orgId, batch_id: batchId, item_key: item.itemKey }, values: {
        run_id: item.runId, subject_id: item.subjectId ?? null, preflight: item.preflight === undefined ? null : jsonText(item.preflight), outcome: null, detail: null, updated_at: STORE_NOW,
      } });
    },
    async lockItem(orgId, batchId, itemKey) {
      const r = await lockedRead(q, { table: 'batch_items', key: { org_id: orgId, batch_id: batchId, item_key: itemKey }, mode: 'exclusive', columns: ['run_id'] });
      return r ? { runId: d.readText(r.run_id)! } : undefined;
    },
    async touchBatch(orgId, batchId) {
      note('batches', [orgId, batchId]);
      const r = await q.query(`SELECT 1 AS x FROM ${t('batches')} WHERE org_id = $1 AND batch_id = $2`, [orgId, batchId]);
      if (!r.rows.length) return false;
      await q.query(`UPDATE ${t('batches')} SET updated_at = ${d.storeNow} WHERE org_id = $1 AND batch_id = $2`, [orgId, batchId]);
      return true;
    },
    async reportItem(orgId, batchId, itemKey, outcome, detail) {
      note('batch_items', [orgId, batchId, itemKey]);
      await q.query(`UPDATE ${t('batch_items')} SET outcome = $4, detail = $5, updated_at = ${d.storeNow} WHERE org_id = $1 AND batch_id = $2 AND item_key = $3`, [orgId, batchId, itemKey, outcome, detail]);
    },
    async purgingBatch(orgId, batchId) {
      note('batches', [orgId, batchId]);
      const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE state = 'purging'` : `ON CONFLICT (org_id, batch_id) DO UPDATE SET state = 'purging'`;
      await q.query(`INSERT INTO ${t('batches')} (org_id, batch_id, subject_id, owner_kind, token, state, created_at, updated_at) VALUES ($1, $2, NULL, 'unknown', NULL, 'purging', ${d.storeNow}, ${d.storeNow}) ${tail}`, [orgId, batchId]);
    },
    async insertBatchTombstone(orgId, batchId) {
      const k = keys.digest(BATCH_DIGEST_TAG, orgId, batchId);
      await firstWinsInsert(q, { table: 'batch_tombstones', key: { org_id: orgId, batch_digest: d.bindBytes(k.digest) }, values: { digest_alg: 'hmac-sha256', key_id: k.keyId, at: STORE_NOW, expires_at: null } });
    },
    async endBatchPurge(orgId, batchId, ttlMs) {
      note('batches', [orgId, batchId]);
      await q.query(`DELETE FROM ${t('batches')} WHERE org_id = $1 AND batch_id = $2`, [orgId, batchId]);
      const w = batchTombIn(d, keys, orgId, batchId, false);
      note('batch_tombstones', [orgId, batchId]);
      await q.query(`UPDATE ${t('batch_tombstones')} SET expires_at = ${ttlMs === undefined ? 'NULL' : d.plusMs(d.storeNow, String(Math.trunc(ttlMs)))} WHERE ${w.where} AND expires_at IS NULL`, w.params);
    },
  };
}

const leaseOf = (d: SqlDialect, x: Row): LeaseRow => ({
  orgId: d.readText(x.org_id)!, runId: d.readText(x.run_id)!, token: d.readText(x.token)!, processId: d.readText(x.process_id), expiresAt: d.readTime(x.expires_at)!,
});

/** The barrier (§5 ERASURE): one transaction that locks the organization's lane row exclusively and commits. */
async function barrier(engine: SqlEngine, orgId: string, label: string): Promise<void> {
  await engine.transaction(async (q) => { await lockedRead(q, { table: 'job_lanes', key: { org_id: orgId }, mode: 'exclusive', columns: ['org_id'] }); }, { label });
}

/** Batches of job rows by a condition, each one transaction: locked in key order, then deleted. */
async function deleteJobsBy(engine: SqlEngine, label: string, where: string, params: unknown[], order: string, batch: number): Promise<number> {
  const d = engine.dialect;
  const t = d.table('jobs');
  let n = 0;
  for (;;) {
    const k = await engine.transaction(async (q) => {
      const r = await q.query(`SELECT org_id, owner_key, job_id FROM ${t} WHERE ${where} ORDER BY ${order} LIMIT ${Math.trunc(batch)}${d.lockSuffix('exclusive')}`, params);
      let k = 0;
      for (const x of r.rows) {
        const key = [d.readText(x.org_id), d.readText(x.owner_key), d.readText(x.job_id)];
        q.locks.note('jobs', key, 'exclusive');
        k += (await q.query(`DELETE FROM ${t} WHERE org_id = $1 AND owner_key = $2 AND job_id = $3`, key)).rowCount;
      }
      return { k, page: r.rows.length };
    }, { label });
    n += k.k;
    if (k.page < batch) return n;
  }
}

export function sqlQueue(engine: SqlEngine, keys: KeyRing): QueueImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const cancel = sqlCancel(engine, keys);
  const live = `${d.plusMs('at', 'ttl_ms')} >= ${d.storeNow} AND at <= ${d.plusMs(d.storeNow, 'ttl_ms')}`;
  const timeBind = (params: unknown[], x: ExactTime) => { params.push(d.bindTime(x)); return d.exactTimeBind(`$${params.length}`); };
  const queueEngine: QueueEngine = {
    tx: (label, fn) => engine.transaction((q) => fn(queueTxOf(q, keys)), { label }),
    async ensureLane(orgId) {
      const sel = `SELECT $1, 1 WHERE NOT EXISTS (SELECT 1 FROM ${t('organizations')} WHERE org_id = $1 AND status = 'purging')`;
      if (isMysql(d)) await engine.query(`INSERT IGNORE INTO ${t('job_lanes')} (org_id, next_seq) ${sel.replace('SELECT $1, 1 WHERE', 'SELECT $1, 1 FROM DUAL WHERE')}`, [orgId]);
      else await engine.query(`INSERT INTO ${t('job_lanes')} (org_id, next_seq) ${sel} ON CONFLICT (org_id) DO NOTHING`, [orgId]);
    },
    async readJob(k) {
      const r = await engine.query(`SELECT ${jobCols(d)} FROM ${t('jobs')} WHERE ${KEY}`, keyParams(k));
      return r.rows[0] ? jobOf(d, r.rows[0]) : undefined;
    },
    async fullKinds(limits) {
      const kinds = Object.keys(limits);
      if (!kinds.length) return [];
      const r = await engine.query(
        `SELECT s.${d.id('kind')} AS k, COUNT(*) AS n FROM ${t('job_type_slots')} s WHERE s.${d.id('kind')} IN (${kinds.map((_, i) => `$${i + 1}`).join(', ')}) `
        + `AND EXISTS (SELECT 1 FROM ${t('run_holds')} h WHERE h.org_id = s.lease_org_id AND h.run_id = s.lease_run_id AND h.${d.id('kind')} = 'lease' AND h.token = s.token) GROUP BY s.${d.id('kind')}`,
        kinds,
      );
      return r.rows.filter((x) => d.readInt(x.n)! >= limits[d.readText(x.k)!]!).map((x) => d.readText(x.k)!);
    },
    async dueLanes(o) {
      const params: unknown[] = [];
      let where = `${isMysql(d) ? 'has_due = 1' : 'next_due_at IS NOT NULL'} AND next_due_at <= ${d.storeNow}`;
      if (o.after) {
        const a = timeBind(params, o.after.at); params.push(o.after.orgId);
        where += ` AND (next_due_at > ${a} OR (next_due_at = ${a} AND org_id > $${params.length}))`;
      }
      if (o.atMost) {
        const a = timeBind(params, o.atMost.at); params.push(o.atMost.orgId);
        where += ` AND (next_due_at < ${a} OR (next_due_at = ${a} AND org_id <= $${params.length}))`;
      }
      const r = await engine.query(`SELECT org_id, ${d.exactTimeRead('next_due_at')} AS next_due_at FROM ${t('job_lanes')} WHERE ${where} ORDER BY next_due_at, org_id LIMIT ${Math.trunc(o.limit)}`, params);
      return r.rows.map((x): LaneCursor => ({ at: d.readTime(x.next_due_at)!, orgId: d.readText(x.org_id)! }));
    },
    async candidates(orgId, full, c) {
      const params: unknown[] = [orgId, ...full];
      const notIn = full.length ? ` AND j.${d.id('kind')} NOT IN (${full.map((_, i) => `$${i + 2}`).join(', ')})` : '';
      const holdCond = `NOT EXISTS (SELECT 1 FROM ${t('run_holds')} h WHERE h.org_id = j.org_id AND h.run_id = j.run_id AND h.${d.id('kind')} = 'lease')`;
      const force = (idx: string) => (isMysql(d) ? ` FORCE INDEX (${d.id(`gnl_jobs_claim_${idx}`)})` : '');
      const branch = (src: string, status: string, col: string, idx: string) =>
        `SELECT * FROM (SELECT '${src}' AS src, j.${d.id('kind')} AS k, j.${col} AS t_at, j.seq AS seq, j.owner_key AS owner_key, j.job_id AS job_id FROM ${t('jobs')} j${force(idx)} `
        + `WHERE j.status = '${status}' AND j.org_id = $1 AND j.${col} <= ${d.storeNow}${notIn} AND ${holdCond} ORDER BY j.${col}, j.seq LIMIT ${Math.trunc(c)}) ${src}x`;
      const r = await engine.query(`SELECT src, k, owner_key, job_id FROM (${branch('w', 'waiting', 'due_at', 'waiting')} UNION ALL ${branch('p', 'pending', 'order_at', 'pending')}) u ORDER BY t_at, seq, src DESC`, params);
      return r.rows.map((x): Candidate => ({ ownerKey: d.readText(x.owner_key)!, jobId: d.readText(x.job_id)!, kind: d.readText(x.k)!, status: d.readText(x.src) === 'w' ? 'waiting' : 'pending' }));
    },
    async recompute(orgId) {
      await engine.transaction(async (q) => {
        const lock = d.lockSuffix('exclusive');
        q.locks.note('job_lanes', [orgId], 'exclusive');
        const r = await q.query(`SELECT org_id FROM ${t('job_lanes')} WHERE org_id = $1${lock}${lock ? ' SKIP LOCKED' : ''}`, [orgId]);
        if (!r.rows.length) return;
        // The two MINs, new statements after the lock, over all kinds of the lane; the least, or NULL.
        await q.query(
          `UPDATE ${t('job_lanes')} SET next_due_at = (SELECT MIN(m.t) FROM (SELECT MIN(order_at) AS t FROM ${t('jobs')} WHERE status = 'pending' AND org_id = $1 `
          + `UNION ALL SELECT MIN(due_at) AS t FROM ${t('jobs')} WHERE status = 'waiting' AND org_id = $1) m) WHERE org_id = $1`, [orgId]);
      }, { label: 'queue.recomputeLane' });
    },
    async expiredLeases(limit) {
      const r = await engine.query(`SELECT org_id, run_id, token, process_id, ${d.exactTimeRead('expires_at')} AS expires_at FROM ${t('run_holds')} WHERE ${d.id('kind')} = 'lease' AND expires_at < ${d.storeNow} ORDER BY expires_at LIMIT ${Math.trunc(limit)}`);
      return r.rows.map((x) => leaseOf(d, x));
    },
    async leaseProcesses() {
      const r = await engine.query(`SELECT DISTINCT process_id FROM ${t('run_holds')} WHERE process_id IS NOT NULL AND ${d.id('kind')} = 'lease'`);
      return r.rows.map((x) => d.readText(x.process_id)!);
    },
    async leasesOfProcess(p, limit) {
      const r = await engine.query(`SELECT org_id, run_id, token, process_id, ${d.exactTimeRead('expires_at')} AS expires_at FROM ${t('run_holds')} WHERE process_id = $1 AND ${d.id('kind')} = 'lease' LIMIT ${Math.trunc(limit)}`, [p]);
      return r.rows.map((x) => leaseOf(d, x));
    },
    async runningJobOf(orgId, runId) {
      const r = await engine.query(`SELECT owner_key, job_id FROM ${t('jobs')} WHERE org_id = $1 AND run_id = $2 AND status IN ${LIVE_SQL} AND status = 'running'`, [orgId, runId]);
      return r.rows[0] ? { orgId, ownerKey: d.readText(r.rows[0].owner_key)!, jobId: d.readText(r.rows[0].job_id)! } : undefined;
    },
    async batchItems(orgId, batchId) {
      const r = await engine.query(`SELECT item_key, run_id FROM ${t('batch_items')} WHERE org_id = $1 AND batch_id = $2 ORDER BY item_key`, [orgId, batchId]);
      return r.rows.map((x) => ({ itemKey: d.readText(x.item_key)!, runId: d.readText(x.run_id)! }));
    },
    async purgingBatches(orgId, limit) {
      const r = await engine.query(`SELECT batch_id FROM ${t('batches')} WHERE org_id = $1 AND state = 'purging' ORDER BY batch_id LIMIT ${Math.trunc(limit)}`, [orgId]);
      return r.rows.map((x) => d.readText(x.batch_id)!);
    },
    async removeItemRun(orgId, batchId, itemKey, runId, sides, ttlMs) {
      const r = await removeItemRunPath(cancel.engine(orgId), runId, batchId, itemKey, sides, ttlMs);
      if (r === 'gone') {
        await engine.transaction(async (q) => {
          q.locks.note('batch_items', [orgId, batchId, itemKey], 'exclusive');
          await q.query(`DELETE FROM ${t('batch_items')} WHERE org_id = $1 AND batch_id = $2 AND item_key = $3`, [orgId, batchId, itemKey]);
        }, { label: 'cancel.removeRun' });
      }
      return r;
    },
  };
  return {
    engine: queueEngine,
    async sweepJobs(orgId, statuses, horizonMs, batch) {
      let n = 0;
      for (const s of statuses) {
        n += await deleteJobsBy(engine, 'queue.sweepJobs', `org_id = $1 AND status = $2 AND finished_at IS NOT NULL AND finished_at <= ${d.plusMs(d.storeNow, String(-Math.trunc(horizonMs)))}`, [orgId, s], 'finished_at, owner_key, job_id', batch);
      }
      return n;
    },
    async eraseSubjectJobs(orgId, subjectId, batch) {
      await barrier(engine, orgId, 'queue.eraseSubjectJobs');
      return deleteJobsBy(engine, 'queue.eraseSubjectJobs', 'org_id = $1 AND owner_key = $2', [orgId, subjectId], 'owner_key, job_id', batch);
    },
    async purgeOrgJobs(orgId, batch) {
      await barrier(engine, orgId, 'queue.purgeOrgJobs');
      const n = await deleteJobsBy(engine, 'queue.purgeOrgJobs', 'org_id = $1', [orgId], 'owner_key, job_id', batch);
      await engine.transaction(async (q) => {
        q.locks.note('job_type_slots', [orgId], 'exclusive');
        await q.query(`DELETE FROM ${t('job_type_slots')} WHERE lease_org_id = $1`, [orgId]);
      }, { label: 'queue.purgeOrgJobs' });
      await engine.transaction(async (q) => {
        q.locks.note('job_lanes', [orgId], 'exclusive');
        await q.query(`DELETE FROM ${t('job_lanes')} WHERE org_id = $1`, [orgId]);
      }, { label: 'queue.purgeOrgJobs' });
      return n;
    },
    async announceWorker(owner, ttlMs, version) {
      await engine.transaction(async (q) => {
        q.locks.note('queue_workers', [owner], 'exclusive');
        const tail = isMysql(d) ? `ON DUPLICATE KEY UPDATE at = ${d.storeNow}, ttl_ms = $2, package_version = $3` : `ON CONFLICT (owner) DO UPDATE SET at = ${d.storeNow}, ttl_ms = $2, package_version = $3`;
        await q.query(`INSERT INTO ${t('queue_workers')} (owner, at, ttl_ms, package_version) VALUES ($1, ${d.storeNow}, $2, $3) ${tail}`, [owner, d.bindInt(ttlMs), d.bindInt(version)]);
        // THE PRUNING: every write keeps only the live rows (today's `livePresence` in `setPresence`).
        await q.query(`DELETE FROM ${t('queue_workers')} WHERE NOT (${live})`);
      }, { label: 'queue.announceWorker' });
    },
    async removeWorker(owner) {
      await engine.transaction(async (q) => {
        q.locks.note('queue_workers', [owner], 'exclusive');
        await q.query(`DELETE FROM ${t('queue_workers')} WHERE owner = $1`, [owner]);
      }, { label: 'queue.removeWorker' });
    },
    async anyWorkerLive() {
      const r = await engine.query(`SELECT 1 AS x FROM ${t('queue_workers')} WHERE ${live} LIMIT 1`);
      return r.rows.length > 0;
    },
  };
}

export type { Q };

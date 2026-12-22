// THE QUEUE (plan A15e; design §5 `jobs`, `job_lanes`, `job_type_slots`, `queue_workers`, "UPGRADE of today's ready set"
// (U5, T2), §9g.2 (1)-(2), U-7 `jobs.enqueued_at`), the step `legacy-jobs`, after `legacy-runs` (a live job's run is
// marked held). Today's jobs (`@gnldev/queue` 0.18, data version 3) are records of the work store: one log per lane
// (`qlane`, `qlane:<owned prefix>`, `queue/src/index.ts:205-207`), a job's state in its markers (`qdone`, `qfail`,
// `qcancel`, `qtry`, `qatt`, `:111-125`), the live ones in the ready set (`qready`, `:216`). Per job:
//   - THE KEY (W1): `(org_id, owner_key, job_id)` from today's id by `ownerOfName` (`contract/owned-name.ts:120`).
//   - `owner_kind`: today's `callerOfJob` (`:158-162`): a `resourceId` → `user`, `ownerKind: 'staff'` → `staff`, else
//     `unknown`. `kind` = `type`; `payload` = the record's `payload` (the domain's writer, `queue/sql.ts:36`);
//     `payload_fp` = today's 16-hex `fp` as its 8 bytes, NULL without one; `run_id` = today's `runIdOfJob` (`:153-155`).
//   - STATUS by today's `statusFrom` (`:815-821`): `qdone` → `done` (`qdone.movedTo` → `moved`, PL107d: only a live job
//     is moved), `qfail` → `in-doubt` when `inDoubt`, else `failed`; `qcancel` → `cancelled`; else live → `pending` (no
//     worker runs during the upgrade, U5: a held lease is no `running` row). `last_error` = `qfail.error`.
//     `finished_at` of a finished job: the upgrade's time (ruled, CHANGELOG). `attempts` = today's `triesFrom` (`:127-129`).
//   - THE TIMES: `enqueued_at` = the log record's `ts` (U-7); `run_at` = `runAt` (NULL for none or 0); `backoff_until` =
//     `qtry.notBefore` (0 → NULL); `due_at` = `max(runAt, notBefore)` (`notBeforeOf`, `:143-149`), the record's `ts`
//     when both are 0; `order_at` (a live job) = the upgrade's time when due by then, else its `due_at` (CHOSEN BY
//     THE WRITER in §5: none is written `waiting`); a finished job's `order_at` = its `due_at`.
//   - THE ORDER: `seq` 1… per lane. A lane's jobs in today's listing order (the log's `(seq, ts, id)`,
//     `sqlite-storage.ts:2190-2192`; a record not yet numbered after them, by `(ts, id)`), and the places the lane's
//     LIVE jobs hold in it filled in today's take order (`qready`'s `rnk`, then the listing order): `listJobs` reads
//     today's order, and the lane's live jobs are taken in today's order (U5). `job_lanes.next_seq` = one past the
//     lane's highest; `next_due_at` = the earliest `order_at` of its live jobs (NULL for none).
//   - THE RUN (T2): `runs.held_by_owner = true` on the run of every live job whose run row exists.
//   - NOT CARRIED (derived, or process state): the depth logs (`qdepth`), the ready set and its lane tops, a lease
//     (`qown`, the fencing key) and a slot of `typeConcurrency` (no worker runs: no `job_type_slots` row), the
//     worker presence (`__qworkers__`, §5 `queue_workers`: not moved), a late report (`qlate`: today's reader
//     already settled it into `qdone`, `settleFromLateReport`), counted in the report.
//   - A 0.16 LOG STILL HOLDING JOBS (`qjob`, data version 1 or 2): the step stops before writing, naming 0.18's
//     `gnl upgrade --only queue/lanes` (today's own move), then this upgrade.
// RESUMABLE: a lane's order is computed from its whole log first (deterministic), then its jobs are inserted first
// wins by pages of LEGACY_PAGE, one transaction each (with their runs' `held_by_owner`), the lane row last.
import { ownerOfName } from '../../contract/owned-name.js';
import { deserialize } from '../../serialize.js';
import type { MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { insertRowsMongo, insertRowsSql, type Cell, type PlannedRow } from './calls.js';
import { carriedTime } from './carry.js';
import { notNullJson } from './triggers.js';
import { legacyFirstKeys, legacyTableExists, readLegacyRange, LEGACY_PAGE, type LegacyRow } from './legacy.js';
import { recordMoved } from './moved-keys.js';

export interface JobsReport {
  readonly jobs: number;
  readonly lanes: number;
  /** Jobs by the status written. */
  readonly byStatus: Readonly<Record<string, number>>;
  /** Live jobs whose run row was marked `held_by_owner` (T2). */
  readonly heldRuns: number;
  /** Today's records not carried, by kind (see the file's head). */
  readonly notCarried: Readonly<Record<string, number>>;
  /** Log records that are no job record (no `type`), by `<lane>/<id>`. */
  readonly unreadable: readonly string[];
}

const SYSTEM_LANE = 'qlane';
const READY = 'qready';
const LEGACY_LOG = 'qjob';
const NOT_CARRIED_MARKERS = ['qown', 'qlate', 'qdepth'] as const;

const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const readSuper = (v: unknown): unknown => { if (typeof v !== 'string') return undefined; try { return deserialize(v); } catch { return undefined; } };

/** One job as today stores it: its log record and its markers (each `undefined` when absent). */
export interface LegacyJob {
  readonly id: string;
  readonly record: Record<string, unknown>;
  readonly ts: number;
  readonly done?: unknown; readonly fail?: unknown; readonly cancel?: unknown; readonly tryRec?: unknown; readonly oldAttempts?: unknown;
}

/** The status today's `statusFrom` reads, `moved` for a live job a `moveJob` moved (PL107d). Pure. */
export function statusOfJob(j: Pick<LegacyJob, 'done' | 'fail' | 'cancel'>): 'pending' | 'done' | 'moved' | 'failed' | 'in-doubt' | 'cancelled' {
  if (j.done !== undefined) return typeof obj(j.done)?.movedTo === 'string' ? 'moved' : 'done';
  if (j.fail !== undefined) return obj(j.fail)?.inDoubt === true ? 'in-doubt' : 'failed';
  if (j.cancel !== undefined) return 'cancelled';
  return 'pending';
}

/** One job's row (see the file's head). `seq` its place in its lane; `nowMs` the upgrade's clock. Pure. */
export function planJob(engine: Engine, j: LegacyJob, seq: number, nowMs: number, t: (ms: number) => unknown): { row: PlannedRow; live: boolean; orgId: string; runId: string; dueNow: boolean; dueMs: number } {
  const owner = ownerOfName(j.id);
  const orgId = owner.orgId ?? '';
  const ownerKey = owner.resourceId ?? '';
  const rec = j.record;
  const status = statusOfJob(j);
  const live = status === 'pending';
  const tries = obj(j.tryRec);
  const attempts = Math.max(num(tries?.attempts), num(j.oldAttempts));
  const runAt = num(rec.runAt);
  const notBefore = num(tries?.notBefore);
  const dueMs = Math.max(runAt, notBefore) || j.ts;
  const dueNow = dueMs <= nowMs;
  const resourceId = typeof rec.resourceId === 'string' && rec.resourceId !== '' ? rec.resourceId : undefined;
  const ownerKind = resourceId !== undefined ? 'user' : rec.ownerKind === 'staff' ? 'staff' : 'unknown';
  const runId = typeof rec.runId === 'string' ? rec.runId : `job:${j.id}`;
  const fp = typeof rec.fp === 'string' && /^[0-9a-f]{16}$/.test(rec.fp) ? Buffer.from(rec.fp, 'hex') : null;
  const error = obj(j.fail)?.error;
  const T = (v: unknown): Cell => ['time', v];
  return {
    live, orgId, runId, dueNow, dueMs,
    row: { table: 'jobs', key: { org_id: ['text', orgId], owner_key: ['text', ownerKey], job_id: ['text', owner.name] }, values: {
      owner_kind: ['text', ownerKind], kind: ['text', String(rec.type)], payload: notNullJson(engine, rec.payload), payload_fp: ['bytes', fp], run_id: ['text', runId],
      last_error: ['text', typeof error === 'string' ? error : null], status: ['text', status], finished_at: T(live ? null : STORE_NOW), attempts: ['int', attempts],
      due_at: T(t(dueMs)), order_at: T(live && dueNow ? STORE_NOW : t(dueMs)), seq: ['int', seq], enqueued_at: T(t(j.ts)),
      run_at: T(runAt > 0 ? t(runAt) : null), backoff_until: T(notBefore > 0 ? t(notBefore) : null),
    } },
  };
}

/** THE ORDER of one lane (see the file's head): the jobs' ids in `seq` order. Pure. */
export function laneOrder(jobs: ReadonlyArray<{ id: string; logSeq: number; ts: number; live: boolean }>, rank: ReadonlyMap<string, number>): string[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const listed = [...jobs].sort((a, b) => (a.logSeq > 0 ? a.logSeq : Number.POSITIVE_INFINITY) - (b.logSeq > 0 ? b.logSeq : Number.POSITIVE_INFINITY) || a.ts - b.ts || cmp(a.id, b.id));
  const pos = new Map(listed.map((j, k) => [j.id, k]));
  const live = listed.filter((j) => j.live);
  const takeOrder = [...live].sort((a, b) => (rank.get(a.id) ?? Number.POSITIVE_INFINITY) - (rank.get(b.id) ?? Number.POSITIVE_INFINITY) || pos.get(a.id)! - pos.get(b.id)!);
  const out = listed.map((j) => j.id);
  let k = 0;
  for (let i = 0; i < listed.length; i++) if (listed[i]!.live) out[i] = takeOrder[k++]!.id;
  return out;
}

async function kv(engine: Engine, key: string): Promise<unknown> {
  const [r] = await readLegacyRange(engine, 'work_kv', key, true);
  return r ? readSuper(r.value) : undefined;
}

async function markHeld(engine: Engine, tx: SqlTx | MongoTx, orgId: string, runId: string): Promise<boolean> {
  if (engine.family === 'mongo') {
    const q = tx as MongoTx;
    return (await q.coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { held_by_owner: true } }, { session: q.session })).matchedCount === 1;
  }
  const q = tx as SqlTx;
  const d = q.dialect;
  return (await q.query(`UPDATE ${d.table('runs')} SET held_by_owner = ${d.boolParam('$3')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindBool(true)])).rowCount === 1;
}

/** The step `legacy-jobs` (see the file's head). */
export async function moveLegacyJobs(engine: Engine): Promise<JobsReport> {
  const out = { jobs: 0, lanes: 0, byStatus: {} as Record<string, number>, heldRuns: 0, notCarried: {} as Record<string, number>, unreadable: [] as string[] };
  if (!(await legacyTableExists(engine, 'work_log'))) return out;
  if ((await readLegacyRange(engine, 'work_log', LEGACY_LOG, true)).length) {
    throw new Error("@gnldev/durable: this store's queue still holds jobs in the 0.16 log ('qjob'). Run 0.18's `gnl upgrade --only queue/lanes` first (it moves them into lanes), then this upgrade.");
  }
  const lanes: string[] = [];
  for await (const ns of legacyFirstKeys(engine, 'work_log')) {
    if (ns === SYSTEM_LANE || ns.startsWith(`${SYSTEM_LANE}:`)) lanes.push(ns);
    else if (ns.startsWith('qdepth') || ns.includes(':qdepth')) out.notCarried.qdepth = (out.notCarried.qdepth ?? 0) + 1;
  }
  const rank = new Map<string, number>();
  if (await legacyTableExists(engine, 'work_ready')) for (const r of await readLegacyRange(engine, 'work_ready', READY, true)) rank.set(String(r.id), Number(r.rnk));
  if (rank.size) out.notCarried.qready = rank.size;
  for (const m of NOT_CARRIED_MARKERS.filter((x) => x !== 'qdepth')) {
    const n = (await readLegacyRange(engine, 'work_kv', `${m}:`)).length;
    if (n) out.notCarried[m] = n;
  }
  const nowMs = Date.now();
  const t = (ms: number) => carriedTime(engine, ms);
  const hasJournal = await legacyTableExists(engine, 'run_journal');
  for (const lane of lanes) {
    const records: LegacyRow[] = await readLegacyRange(engine, 'work_log', lane, true);
    const jobs: LegacyJob[] = [];
    const meta: Array<{ id: string; logSeq: number; ts: number; live: boolean }> = [];
    for (const r of records) {
      const rec = obj(readSuper(r.payload));
      const id = String(r.id);
      if (!rec || typeof rec.type !== 'string') { out.unreadable.push(`${lane}/${id}`); continue; }
      const j: LegacyJob = { id, record: rec, ts: Number(r.ts ?? 0), done: await kv(engine, `qdone:${id}`), fail: await kv(engine, `qfail:${id}`), cancel: await kv(engine, `qcancel:${id}`), tryRec: await kv(engine, `qtry:${id}`), oldAttempts: await kv(engine, `qatt:${id}`) };
      jobs.push(j);
      meta.push({ id, logSeq: Number(r.seq ?? 0), ts: j.ts, live: statusOfJob(j) === 'pending' });
    }
    if (!jobs.length) continue;
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const order = laneOrder(meta, rank);
    const plans = order.map((id, k) => planJob(engine, byId.get(id)!, k + 1, nowMs, t));
    const orgId = plans[0]!.orgId;
    for (let k = 0; k < plans.length; k += LEGACY_PAGE) {
      const page = plans.slice(k, k + LEGACY_PAGE);
      // A job's 0.9.0 lease lock in the journal (`job:<id>:lease:lock`, process state naming the job): not carried,
      // DROPPED with the job (moved-keys.ts), so no erasure has to reach the old journal for it.
      const dropped: string[] = [];
      if (hasJournal) for (const id of order.slice(k, k + LEGACY_PAGE)) {
        for (const r of await readLegacyRange(engine, 'run_journal', `job:${id}:lease:lock`, true)) dropped.push(String(r.key));
      }
      const write = async (tx: SqlTx | MongoTx) => {
        if (engine.family === 'mongo') await insertRowsMongo(tx as MongoTx, engine, page.map((p) => p.row));
        else await insertRowsSql(tx as SqlTx, page.map((p) => p.row));
        let n = 0;
        for (const p of page) if (p.live && (await markHeld(engine, tx, p.orgId, p.runId))) n++;
        await recordMoved(tx, dropped);
        return n;
      };
      const held = engine.family === 'mongo' ? await engine.transaction(write, { label: 'upgrade.jobs' }) : await engine.transaction(write, { label: 'upgrade.jobs' });
      out.heldRuns += held;
    }
    const live = plans.filter((p) => p.live);
    const nextDue: Cell = ['time', !live.length ? null : live.some((p) => p.dueNow) ? STORE_NOW : t(Math.min(...live.map((p) => p.dueMs)))];
    const laneRow: PlannedRow = { table: 'job_lanes', key: { org_id: ['text', orgId] }, values: { next_seq: ['int', plans.length + 1], next_due_at: nextDue } };
    if (engine.family === 'mongo') await engine.transaction((tx) => insertRowsMongo(tx, engine, [laneRow]), { label: 'upgrade.jobs' });
    else await engine.transaction((tx) => insertRowsSql(tx, [laneRow]), { label: 'upgrade.jobs' });
    out.lanes++;
    out.jobs += plans.length;
    for (const p of plans) { const s = String(p.row.values.status![1]); out.byStatus[s] = (out.byStatus[s] ?? 0) + 1; }
  }
  return out;
}

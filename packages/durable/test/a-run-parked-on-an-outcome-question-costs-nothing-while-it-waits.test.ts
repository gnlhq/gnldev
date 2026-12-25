// F-01 / ruling R4. A run parked on a person's answer ("did the payment go through?") is not polled.
//
// Today the executor asks the tool again about once a second per parked run, for as long as the run waits,
// and every ask writes to the journal: the verifier measured 90 parked runs at 5,620 statements a minute
// against 180 on `main`. A person answers when they answer; what the engine does meanwhile is wait.
//
// Scenario (real processes, real Postgres, one database per rig):
//   outcome   50 runs each parked on an outcome question: process A runs 50 runs of an agent whose
//             side-effecting tool `pay` INSERTs its effect and then kills A (SIGKILL, from inside the body)
//             once all 50 effects landed; process B, a long-lived `createGnl` app with its executor and
//             sweep running and `drainOnSignal` installed, takes the 50 runs over and parks them.
//   control   50 runs suspended on an ordinary approval (`confirm`), held by the same kind of app process:
//             the ruling's yardstick — "the interval the repo already uses for suspended runs".
//   idle      the same app process with no run at all (the floor, printed for the record).
// The three rigs are built first and measured TOGETHER over one 60 s window, so they share the machine's
// load; each has its own database, and pg_stat_statements is read for that database's `dbid`.
//
// What is asserted (the fixture is packages/durable/test/fixtures/outcome-unknown-parked-app.ts):
//   1. statements per minute against the outcome store <= the control's + max(30/min, 25% of the control's).
//      The slack is a measurement allowance, not a budget for polling: the control is a store with 50 runs
//      the sweep reads and ignores; 30/min is half a statement a second, and a poll of 50 parked runs once
//      a second is 3000/min — two orders above it. It also keeps the test from reading load noise (a
//      heartbeat, a stats read of ours landing in the window) as a regression.
//   2. no store writes while parked: n_tup_ins + n_tup_upd + n_tup_del summed over every gnl_* table of the store does not grow
//      over the window (read from pg_stat_user_tables, outside the window's statement count).
//   3. SIGTERM to a process holding 50 parked runs, sent at the moment the executor is asking about one of
//      them, at least 5 at once (their execution records say `running`; the verifier's slow drain): it exits within the idle process's
//      drain + 1 s. (Verifier: idle 0.3 s, parked 4.2-4.4 s, ceiling 25 s: today the drain waits on them.)
//      This runs on a fourth rig of its own, built beside the others, so the measured window sees no drain.
//   4. an answer (`declareInDoubtDone`) on one parked run: the run reaches `completed` within
//      ANSWER_WAKES_WITHIN_MS with nobody calling it, and the effect is not run again. The repo wakes a
//      parked run through the executor's sweep, which runs every `sweepMs` (default 1 s, detached.ts);
//      10 s is ten sweeps, enough for one scheduling hiccup under load and still a wake, not a poll's luck.
//
// PROPOSED SURFACE: none beyond today's API. R4 says "parked-on-a-person runs are woken by the answer
// (R3); a slow safety sweep at the interval the repo already uses for suspended runs is acceptable; no
// journal write per poll; shutdown drain must not wait on them" — the test measures cost and behaviour,
// not how it is achieved.
//
// Needs pg_stat_statements preloaded (shared_preload_libraries) for assertion 1; where it is not, that
// test is skipped and says why. The other three run without it.
//
// Takes about 2 minutes (building the rigs, a 60 s window, then the answer and the idle drain).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { listRunsArray, pendingWork, storeLiveness, livenessFor, declareInDoubtDone } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { PG_BASE, freshDb, effects, runProcess, startServer, sleep, TERMINAL, type Db, type Server } from './outcome-unknown/harness.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'outcome-unknown-parked-app.ts');
const N = 50;
const WINDOW_MS = 60_000;
/** Assertion 1's allowance over the control, per minute. */
const slackPerMinute = (control: number) => Math.max(30, 0.25 * control);
/** Assertion 4: ten sweeps of the default 1 s. */
const ANSWER_WAKES_WITHIN_MS = 10_000;
/** Assertion 3: the parked process may take this much longer than the idle one to drain. */
const DRAIN_EXTRA_MS = 1_000;
/** Assertion 3: SIGTERM is sent once this many parked runs are being asked about at the same moment. */
const ASKING_AT_ONCE = 5;

const load = () => readFileSync('/proc/loadavg', 'utf8').trim();

async function observeAll(db: Db) {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
    return { runs: await listRunsArray(storage.runs as any), pending: await pendingWork(storage.runs as any) };
  } finally { await storage.close?.().catch(() => {}); }
}

async function waitUntil(what: string, ms: number, f: () => Promise<boolean>, step = 500): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await sleep(step); }
  throw new Error(`setup: timed out after ${ms} ms waiting for ${what}`);
}

/**
 * AR7 (I8): the window is opened by a CONDITION, never by a fixed sleep. A run parked on a person is parked when
 * its execution record (the run's row: `exec_status`) says `parked` and, for a person's question, `awaits.person` —
 * the one continuation a takeover gives it has ended and written that record. `pending.inDoubt` (the call's own
 * record) says "in doubt" earlier than that: it is true while the takeover's continuation is still running, and under
 * load the old `sleep(3000)` could open the window (or send SIGTERM) in the middle of it. The state must hold for
 * `holdMs` of consecutive looks (so a wave of writes in progress is not read as quiet), whatever the load.
 */
async function parkedAndQuiet(db: Db, runs: number, person: boolean, timeoutMs = 280_000, holdMs = 2_000): Promise<void> {
  const pool = helperPool(db.url, 1);
  const began = Date.now();
  try {
    const end = Date.now() + timeoutMs;
    let since: number | undefined;
    let last = 'no look yet';
    while (Date.now() < end) {
      // The executor's record is the run's row: its exec columns (a run with no record has a null `exec_status`).
      const rows = (await pool.query(`SELECT exec_status, awaits_call_id, awaits_person FROM gnl_runs WHERE exec_status IS NOT NULL`)).rows as Array<{ exec_status: string; awaits_call_id: string | null; awaits_person: boolean | null }>;
      const recs = rows.map((r) => ({ status: r.exec_status, ...(r.awaits_call_id !== null ? { awaits: { person: r.awaits_person === true } } : {}) })) as Array<{ status?: string; awaits?: { person?: boolean } }>;
      const parked = recs.filter((r) => r.status === 'parked' && (!person || r.awaits?.person === true)).length;
      const seen: Record<string, number> = {};
      for (const r of recs) { const k = `${r.status}${r.awaits ? (r.awaits.person ? '/person' : '/asks') : ''}`; seen[k] = (seen[k] ?? 0) + 1; }
      last = `${recs.length} execution records, ${parked} parked${person ? ' on a person' : ''}; by state ${JSON.stringify(seen)}`;
      if (recs.length >= runs && parked === recs.length) since ??= Date.now(); else since = undefined;
      if (since !== undefined && Date.now() - since >= holdMs) {
        // For the record: how long after "in doubt" the runs were really parked and quiet (the old fixed sleep was 3000 ms).
        console.info(`[ar7] ${runs} runs${person ? ' parked on a person' : ' suspended'}: parked and quiet ${Date.now() - began} ms after this wait began (${holdMs} ms of it is the hold); load ${load()}`);
        return;
      }
      await sleep(250);
    }
    throw new Error(`setup: ${runs} runs did not settle into parked within ${timeoutMs} ms (${last})`);
  } finally { await pool.end().catch(() => {}); }
}

/** The journal's tuple counters reach pg_stat_user_tables a moment after commit: read until two looks agree. */
async function settledJournalTuples(db: Db, timeoutMs = 30_000): Promise<number> {
  let prev = await journalTuples(db);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await sleep(1_000);
    const now = await journalTuples(db);
    if (now === prev) return now;
    prev = now;
  }
  return prev;
}

interface Meter { dbid: number | undefined; calls0: number; t0: number; calls1: number; t1: number; tuples0: number; tuples1: number }
interface Rig { name: string; db: Db; app?: Server; m: Meter }

let adminName: string; let adminUrl: string; let admin: any;
let statementsSkip: string | undefined;
const rigs: Record<'idle' | 'control' | 'outcome', Rig> = {} as any;
let outcomeParked = 0;
let parkedDrainMs = -1;
let drainRigParked = 0;
let askedWhileSignalled = false;
let drainRigDb: Db | undefined;

const journalTuples = async (db: Db): Promise<number> => {
  const pool = helperPool(db.url, 1);
  try {
    const r = await pool.query(`SELECT coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint AS n FROM pg_stat_user_tables WHERE relname LIKE 'gnl\\_%' AND relname NOT LIKE '%liveness%' AND relname NOT LIKE '%session%' AND relname NOT LIKE '%process%'`);
    return Number(r.rows[0]?.n ?? 0);
  } finally { await pool.end().catch(() => {}); }
};
const callsOf = async (dbid: number): Promise<number> =>
  Number((await admin.query(`SELECT coalesce(sum(calls), 0)::bigint AS n FROM pg_stat_statements WHERE dbid = $1`, [dbid])).rows[0].n);

describe.skipIf(!PG_BASE)('a run parked on an outcome question costs nothing while it waits', () => {
  beforeAll(async () => {
    // pg_stat_statements: created in a database of this test's own; it must also be preloaded.
    adminName = `k1_parked_admin_${process.pid}_${Date.now().toString(36)}`;
    adminUrl = createDatabaseSync(adminName);
    admin = helperPool(adminUrl, 1);
    try {
      await admin.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
      await admin.query('SELECT count(*) FROM pg_stat_statements');
    } catch (e: any) {
      statementsSkip = `pg_stat_statements is not usable on this server (${String(e?.message ?? e).split('\n')[0]}); it must be in shared_preload_libraries`;
    }

    const make = (name: 'idle' | 'control' | 'outcome'): Rig => {
      const db = freshDb();
      return (rigs[name] = { name, db, m: { dbid: undefined, calls0: 0, t0: 0, calls1: 0, t1: 0, tuples0: 0, tuples1: 0 } });
    };
    const idle = make('idle'); const control = make('control'); const outcome = make('outcome');

    // idle and control: one app process each (control starts N runs that ask a person and wait).
    idle.app = await startServer(APP, idle.db, { agent: 'plain' }).catch((e) => { throw new Error(`idle rig: ${e.message}`); });
    // The control and outcome rigs are built at the same time; their processes do not touch each other.
    const controlUp = startServer(APP, control.db, { agent: 'approval', start: N }).catch((e) => { throw new Error(`control rig: ${e.message}`); }).then((s) => { control.app = s; });
    const outcomeUp = (async () => {
      // A: N runs, all killed mid-call by the Nth effect.
      const a = await runProcess(APP, { db: outcome.db.url, ready: join(outcome.db.dir, 'a.ready'), agent: 'plain', start: N, crash: 'after', crashAt: N }, join(outcome.db.dir, 'a.json'), 90_000);
      if (a.signal !== 'SIGKILL') throw new Error(`setup: process A should have died by SIGKILL in a tool body, got code=${a.code} signal=${a.signal} ${a.stderr.slice(-500)}`);
      const landed = await effects(outcome.db);
      if (landed !== N) throw new Error(`setup: expected ${N} effects after the crash, found ${landed} (process A: code=${a.code} signal=${a.signal} stderr=${a.stderr.slice(-600)})`);
      // B: the long-lived app that takes the runs over (default sweep, default asks) and parks them.
      outcome.app = await startServer(APP, outcome.db, { agent: 'plain' }).catch((e) => { throw new Error(`outcome rig, process B: ${e.message}`); });
      await waitUntil(`${N} runs parked on an outcome question in the outcome store`, 280_000, async () => (await observeAll(outcome.db)).pending.inDoubt.length >= N, 1000);
    })();
    // The fourth rig: the same takeover, then SIGTERM while the executor is asking about parked runs.
    const drainUp = (async () => {
      const db = (drainRigDb = freshDb());
      const a = await runProcess(APP, { db: db.url, ready: join(db.dir, 'a.ready'), agent: 'plain', start: N, crash: 'after', crashAt: N }, join(db.dir, 'a.json'), 90_000);
      if (a.signal !== 'SIGKILL' || (await effects(db)) !== N) throw new Error(`setup (drain rig): process A did not die after ${N} effects: code=${a.code} signal=${a.signal} ${a.stderr.slice(-400)}`);
      const B = await startServer(APP, db, { agent: 'plain' }).catch((e) => { throw new Error(`drain rig, process B: ${e.message}`); });
      await waitUntil(`${N} runs parked on an outcome question in the drain rig`, 280_000, async () => (await observeAll(db)).pending.inDoubt.length >= N, 1000);
      await parkedAndQuiet(db, N, true);
      drainRigParked = (await observeAll(db)).pending.inDoubt.length;
      // SIGTERM while the executor is asking about a parked run (its execution record says `running` again):
      // that is the moment a drain can end up waiting on a run that only waits for a person. An executor
      // that never asks is signalled after the wait all the same.
      const pool = helperPool(db.url, 1);
      try {
        // The executor asks in waves (all runs parked at about the same time, so their asks fall due together):
        // signalled when at least ASKING_AT_ONCE of them are being asked at once, a drain that waits on asks
        // cannot be missed by a lucky gap. Waited for up to 40 s (the waves are 2, 4, 8, 16, 32 s apart).
        const end = Date.now() + 40_000;
        while (Date.now() < end) {
          const r = await pool.query(`SELECT count(*)::int AS n FROM gnl_runs WHERE exec_status = 'running'`);
          if (r.rows[0].n >= ASKING_AT_ONCE) { askedWhileSignalled = true; break; }
          await sleep(50);
        }
      } finally { await pool.end().catch(() => {}); }
      const t = Date.now();
      process.kill(B.pid, 'SIGTERM');
      await Promise.race([B.died, sleep(40_000)]);
      parkedDrainMs = Date.now() - t;
      try { process.kill(B.pid, 'SIGKILL'); } catch { /* gone */ }
    })();
    await Promise.all([controlUp, outcomeUp, drainUp]);

    const c = await observeAll(control.db);
    if (c.runs.length !== N || c.runs.some((r: any) => TERMINAL.has(String(r.status)))) throw new Error(`setup: the control must hold ${N} runs suspended on an approval: ${JSON.stringify(c.runs.map((r: any) => r.status))}`);
    if (c.pending.inDoubt.length !== 0) throw new Error('setup: the control must hold no outcome question');
    const o = await observeAll(outcome.db);
    outcomeParked = o.pending.inDoubt.length;
    if (await effects(outcome.db) !== N) throw new Error('setup: the takeover ran a call again before parking');

    // One window for the three rigs. Statements are counted from a baseline read right after a reset of the
    // database's entries; the journal's tuple counters are read outside the counted window (a stats read of
    // ours is itself a statement in that database). Stats reach pg_stat_user_tables a moment after commit.
    // The rigs are quiet when their runs are all parked (a condition, not a sleep): idle has no run to wait for.
    await Promise.all([parkedAndQuiet(control.db, N, false), parkedAndQuiet(outcome.db, N, true)]);
    for (const r of Object.values(rigs)) {
      r.m.tuples0 = await settledJournalTuples(r.db);
      const q = await admin.query('SELECT oid FROM pg_database WHERE datname = $1', [new URL(r.db.url).pathname.slice(1)]);
      r.m.dbid = Number(q.rows[0].oid);
    }
    if (!statementsSkip) {
      for (const r of Object.values(rigs)) await admin.query('SELECT pg_stat_statements_reset(0, $1, 0)', [r.m.dbid]);
      for (const r of Object.values(rigs)) { r.m.calls0 = await callsOf(r.m.dbid!); r.m.t0 = Date.now(); }
    } else for (const r of Object.values(rigs)) r.m.t0 = Date.now();
    await sleep(WINDOW_MS);
    for (const r of Object.values(rigs)) { if (!statementsSkip) r.m.calls1 = await callsOf(r.m.dbid!); r.m.t1 = Date.now(); }
    for (const r of Object.values(rigs)) r.m.tuples1 = await settledJournalTuples(r.db);
  }, 480_000);

  afterAll(async () => {
    for (const r of Object.values(rigs)) { try { if (r.app) process.kill(r.app.pid, 'SIGKILL'); } catch { /* gone */ } }
    for (const r of Object.values(rigs)) await r.app?.died.catch(() => {});
    await admin?.end().catch(() => {});
    for (const r of Object.values(rigs)) r.db.drop();
    drainRigDb?.drop();
    if (adminName) dropDatabaseSync(adminName);
  }, 60_000);

  const perMinute = (m: Meter) => ((m.calls1 - m.calls0) * 60_000) / (m.t1 - m.t0);

  it(`${N} runs parked on an outcome question cost no more SQL a minute than ${N} runs suspended on an approval`, (ctx) => {
    if (statementsSkip) { console.warn(`SKIPPED (cost test): ${statementsSkip}`); ctx.skip(); return; }
    const idle = perMinute(rigs.idle.m); const control = perMinute(rigs.control.m); const outcome = perMinute(rigs.outcome.m);
    const allowed = control + slackPerMinute(control);
    console.info(`statements/min over ${Math.round((rigs.outcome.m.t1 - rigs.outcome.m.t0) / 1000)} s (load at end ${load()}): idle=${idle.toFixed(0)}  ${N} suspended on approval=${control.toFixed(0)}  ${N} parked on an outcome question=${outcome.toFixed(0)}  allowed<=${allowed.toFixed(0)} (control + max(30, 25% of control))`);
    expect(outcomeParked, 'setup: parked runs').toBe(N);
    expect(outcome, `${N} runs parked on a person's answer cost ${outcome.toFixed(0)} statements/min; ${N} runs suspended on an approval cost ${control.toFixed(0)} (idle process: ${idle.toFixed(0)}). A run that waits for a person must not be polled. Allowed: ${allowed.toFixed(0)}`).toBeLessThanOrEqual(allowed);
  });

  it('a parked run writes nothing to the journal while it waits', () => {
    const grew = rigs.outcome.m.tuples1 - rigs.outcome.m.tuples0;
    const controlGrew = rigs.control.m.tuples1 - rigs.control.m.tuples0;
    console.info(`gnl_* store tuples inserted+updated+deleted over the window: outcome=${grew} control=${controlGrew} idle=${rigs.idle.m.tuples1 - rigs.idle.m.tuples0}`);
    expect(grew, `the journal grew by ${grew} row versions in ${Math.round((rigs.outcome.m.t1 - rigs.outcome.m.t0) / 1000)} s while ${N} runs only waited for a person (the control, ${N} runs suspended on an approval: ${controlGrew})`).toBeLessThanOrEqual(0);
  });

  it(`an answer on one parked run continues it to completed within ${ANSWER_WAKES_WITHIN_MS / 1000} s with nobody calling it, and the call is not run again`, async () => {
    const { db } = rigs.outcome;
    const storage = new PostgresStorage({ connectionString: db.url });
    (storage as any).pool?.on?.('error', () => {});
    let runId: string;
    try {
      if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
      const call = (await pendingWork(storage.runs as any)).inDoubt[0];
      if (!call) throw new Error('setup: no parked run to answer');
      runId = call.runId;
      await declareInDoubtDone(storage.runs as any, call, { by: 'k1-parked-test' });
    } finally { await storage.close?.().catch(() => {}); }
    const answeredAt = Date.now();
    let status: string | undefined;
    while (Date.now() - answeredAt < ANSWER_WAKES_WITHIN_MS) {
      status = (await observeAll(db)).runs.find((r: any) => r.runId === runId)?.status;
      if (status === 'completed') break;
      await sleep(300);
    }
    expect(status, `the run '${runId}' was answered ("it ran") and ${Math.round((Date.now() - answeredAt) / 1000)} s later its status is '${status}': an answer must wake the run, nobody else calls it`).toBe('completed');
    expect(await effects(db), 'answering "it ran" must not run the call again').toBe(N);
  }, 60_000);

  it('a process holding parked runs drains as fast as an idle one', async () => {
    const t = Date.now();
    process.kill(rigs.idle.app!.pid, 'SIGTERM');
    await Promise.race([rigs.idle.app!.died, sleep(40_000)]);
    const idleMs = Date.now() - t;
    console.info(`SIGTERM to exit: idle process ${idleMs} ms, process holding ${drainRigParked} parked runs ${parkedDrainMs} ms (signalled while the executor was asking about one: ${askedWhileSignalled})`);
    expect(drainRigParked, 'setup: parked runs in the drain rig').toBe(N);
    // wall-clock bound: compared with an idle process on the same machine; a drain that waits on parked runs lasts to its deadline.
    expect(parkedDrainMs, `the process holding ${N} parked runs took ${parkedDrainMs} ms to drain, the idle one ${idleMs} ms: the drain waits on runs that only wait for a person`).toBeLessThanOrEqual(idleMs + DRAIN_EXTRA_MS);
  }, 120_000);
});

// K-1 round 2, ruling R3, carrier: the QUEUE job (`ctx.run` inside a `createWorker` handler).
//
// Scenario. A job's handler starts the job's run with `ctx.run` and returns (the shape the queue's README
// describes). The run calls `pay`: a side-effecting tool with no recover(), not idempotent, no question of
// its own. Its body lands the effect (an INSERT into a table with no unique constraint) and the worker's
// process dies by SIGKILL of its own pid, inside the body. A second, healthy worker process (real
// Postgres, real OS processes) takes the job over after the first one's lease is gone and keeps polling,
// as a worker does. The call is now in doubt: the effect MAY have landed, and nothing can tell.
//
// R3: "an open outcome question must be treated exactly like the suspension each already knows for a
// pending approval: the queue job is parked (not dead-lettered) ... Answering the question
// (declareInDoubtDone / declareInDoubtNotDone / recoverInDoubt) must lead to the run continuing without
// anybody else having to call it: the answer itself wakes the run (through the mechanism the carrier
// already uses to wake a suspended run)."
//
// CARRIER CLASS (architect A3/A4): class (ii), a run WITHOUT a driver. Established by running the approval
// control in this file: a worker's `ctx.run` for a run suspended on an ordinary approval returns the
// suspended result, the handler returns, the job reads `done` (no job state of its own for "waits on a
// person"), no attempt fails and no retry is consumed; and nothing continues the run after the person's
// yes until a caller re-drives it. The re-drive the control needs, and that these tests use for the
// outcome case too, is `runDurable` on the job's own run id (`job:<id>`) with the approvals map
// (the `redrive` mode of the fixture; `retryJob` does not apply: it only retries dead letters, and a
// parked job is not one). Self-continuation is NOT asserted for the queue.
//
// What is asserted, outcome case vs the approval control (same file, same worker):
//  - while waiting: effect landed once and is not repeated; the job is not dead-lettered; no handler saw
//    OutcomeUnknownError and no attempt beyond the dead worker's and the healthy worker's own was spent;
//    the job reads the state the approval control reads; the run is open; the call is in pendingWork().inDoubt.
//  - after the answer plus the same re-drive: the run completes, 1 effect ("it ran") or exactly 2 ("it did not run").
//
// Bounded waits: takeover signal 40 s (the second worker's handler ran); the job settling 8 s after it.
//
// PROPOSED SURFACE (nothing beyond today's API; what the ruling text and A3 imply):
//  - A job whose run waits on the outcome question ends its delivery like the approval control's job:
//    `ctx.run` hands the handler the suspended result instead of throwing OutcomeUnknownError (or the
//    worker treats that error as that suspension; not prescribed), so no retry is consumed and no
//    dead letter appears.
//  - The answer (declareInDoubtDone / declareInDoubtNotDone) is read by the re-driven run, as an approval is.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declareInDoubtDone, declareInDoubtNotDone, toJournal } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { spawnFixtureEnv } from '../../durable/test/fixtures/watchdog.js';
import { helperPool } from '../../../test/support/pg-admin.js';
import { freshDb, runProcess, effects, observe, inDoubtOf, sleep, TERMINAL, TSX_LOADER, PG_BASE, type Db } from '../../durable/test/outcome-unknown/harness.js';
import { listAllJobs } from './fixtures/k5-list-all.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'outcome-unknown-worker.ts');
const JOB_STATES_THAT_END = new Set(['done', 'failed', 'in-doubt', 'cancelled']);

const dbs: Db[] = [];
const children: ChildProcess[] = [];
afterAll(() => {
  for (const c of children) { try { if (c.pid && c.exitCode === null && c.signalCode === null) process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const d of dbs) d.drop();
});

let seq = 0;
const resultFile = (db: Db) => join(db.dir, `q-${seq++}.json`);

async function jobOf(db: Db, jobId: string): Promise<{ status: string; attempts?: number; error?: string } | undefined> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return (await listAllJobs((storage as any).work)).find((j) => j.id === jobId); } finally { await storage.close?.().catch(() => {}); }
}

async function handlerCalls(db: Db): Promise<Array<{ pid: number; outcome: string | null }>> {
  const pool = helperPool(db.url);
  try { return (await pool.query('SELECT pid, outcome FROM outcome_unknown_handler_calls ORDER BY id')).rows; } finally { await pool.end(); }
}

interface Serving { stop(): Promise<void>; pid: number }
/** A healthy worker process that polls in the background until `stop()` (or its own watchdog). */
async function serve(db: Db, tool: 'plain' | 'confirm'): Promise<Serving> {
  const result = resultFile(db);
  const stopFile = `${result}.stop`;
  const child = spawn(process.execPath, ['--import', TSX_LOADER, WORKER, JSON.stringify({ db: db.url, mode: 'serve', tool, stopFile, result })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  children.push(child);
  let err = '';
  child.stderr!.on('data', (d) => { err += String(d); });
  for (let i = 0; i < 400 && !existsSync(`${result}.ready`) && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (!existsSync(`${result}.ready`)) throw new Error(`setup: the healthy worker did not start: ${err.slice(-600)}`);
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  return { pid: child.pid!, async stop() { writeFileSync(stopFile, 'stop'); await Promise.race([exited, sleep(8000)]); try { process.kill(child.pid!, 'SIGKILL'); } catch { /* gone */ } } };
}

async function enqueueJob(db: Db, tool: 'plain' | 'confirm'): Promise<string> {
  const f = resultFile(db);
  const e = await runProcess(WORKER, { db: db.url, mode: 'enqueue', tool, result: f }, f);
  if (!e.result?.jobId) throw new Error(`setup: the job was not enqueued: ${e.stderr.slice(-400)}`);
  return e.result.jobId as string;
}

/** After the takeover signal (the healthy worker's handler ran), waits for the job to end, or for 8 s of it staying in one state. */
async function settledJob(db: Db, jobId: string): Promise<{ status: string; attempts?: number; error?: string }> {
  const end = Date.now() + 8000;
  for (;;) {
    const j = await jobOf(db, jobId);
    if (j && JOB_STATES_THAT_END.has(j.status)) return j;
    if (Date.now() > end) return j ?? { status: 'missing' };
    await sleep(250);
  }
}
async function waitHandlerCalls(db: Db, n: number, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await handlerCalls(db)).length >= n) return; await sleep(250); }
  throw new Error(`setup: the healthy worker's handler never ran (calls: ${JSON.stringify(await handlerCalls(db))})`);
}

interface Taken { db: Db; jobId: string; runId: string; worker: Serving; job: { status: string; attempts?: number; error?: string } }

/** The scenario up to the takeover: the effect landed once, the first worker is dead, a healthy one has dealt with the job. */
async function crashedThenTakenOver(): Promise<Taken> {
  const db = freshDb(); dbs.push(db);
  const jobId = await enqueueJob(db, 'plain');
  const f = resultFile(db);
  const died = await runProcess(WORKER, { db: db.url, mode: 'crash', tool: 'plain', crash: 'after', ttlMs: 3000, result: f }, f);
  if (died.signal !== 'SIGKILL') throw new Error(`setup: the first worker should have died inside the tool body: ${JSON.stringify({ code: died.code, signal: died.signal })} ${died.stderr.slice(-400)}`);
  if ((await effects(db)) !== 1) throw new Error('setup: the effect should have landed exactly once before the crash');
  const worker = await serve(db, 'plain');
  await waitHandlerCalls(db, 2);
  return { db, jobId, runId: `job:${jobId}`, worker, job: await settledJob(db, jobId) };
}

/** The control: the same worker, the run suspends on an ordinary approval (`confirm: true`), nothing crashes. */
let controlOnce: Promise<{ db: Db; jobId: string; jobStatus: string; attempts?: number; runStatus: string | undefined; effects: number; awaiting: boolean }> | undefined;
function control() {
  controlOnce ??= (async () => {
    const db = freshDb(); dbs.push(db);
    const jobId = await enqueueJob(db, 'confirm');
    const worker = await serve(db, 'confirm');
    try {
      await waitHandlerCalls(db, 1);
      const job = await settledJob(db, jobId);
      const seen = await observe(db, `job:${jobId}`);
      return { db, jobId, jobStatus: job.status, attempts: job.attempts, runStatus: seen.status, effects: await effects(db), awaiting: seen.pending.awaitingApproval.some((a: any) => a.runId === `job:${jobId}`) };
    } finally { await worker.stop(); }
  })();
  return controlOnce;
}

/** The caller's re-drive of the job's run (the action the approval control needs too). No worker is running then. */
async function redrive(db: Db, jobId: string, tool: 'plain' | 'confirm', approve = false): Promise<void> {
  const f = resultFile(db);
  const r = await runProcess(WORKER, { db: db.url, mode: 'redrive', tool, jobId, approve, result: f }, f);
  if (!r.result) throw new Error(`setup: the re-drive produced no result (signal ${r.signal}): ${r.stderr.slice(-500)}`);
  if (r.result.ok === false || r.result.name) throw new Error(`the re-drive of the run failed: ${JSON.stringify(r.result)}`);
}

async function answer(t: Taken, how: 'done' | 'notDone'): Promise<void> {
  const seen = await observe(t.db, t.runId);
  const call = seen.pending.inDoubt.find((c) => c.runId === t.runId && c.toolName === 'pay');
  if (!call) throw new Error(`setup: the call is not listed as in doubt (gnl pending): ${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolCallId]))}`);
  const storage = new PostgresStorage({ connectionString: t.db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const ok = how === 'done'
      ? await declareInDoubtDone(toJournal(storage.runs), call as any, { by: 'operator' })
      : await declareInDoubtNotDone(toJournal(storage.runs), call as any, { by: 'operator' });
    if (!ok) throw new Error('setup: the answer was not recorded');
  } finally { await storage.close?.().catch(() => {}); }
}

/** Waits (bounded) for the run to end with nobody calling it: no enqueue, no resume, the healthy worker only polls. */
async function runEnds(t: Taken, ms = 30_000): Promise<string | undefined> {
  const end = Date.now() + ms;
  let status: string | undefined;
  while (Date.now() < end) {
    status = (await observe(t.db, t.runId)).status;
    if (TERMINAL.has(String(status))) return status;
    await sleep(500);
  }
  return status;
}

describe.skipIf(!PG_BASE)('a queue job whose run waits on an outcome question', () => {
  it('CONTROL: a job whose run waits on an ordinary approval: the run is not over, the question is listed, the job did not fail', async () => {
    const c = await control();
    expect(c.effects, 'the tool must not have run before the approval').toBe(0);
    expect(TERMINAL.has(String(c.runStatus)), `the run waits on a person, but the run list says '${c.runStatus}'`).toBe(false);
    expect(c.awaiting, 'gnl pending must list the approval question').toBe(true);
    expect(c.jobStatus, 'a job whose run waits on an approval is not dead-lettered').not.toBe('failed');
  }, 90_000);

  it("CONTROL: after the person's yes, the caller's re-drive of the job's run (runDurable on job:<id> with the approvals map) completes the run: the effect lands once", async () => {
    const c = await control();
    await redrive(c.db, c.jobId, 'confirm', true);
    expect((await observe(c.db, `job:${c.jobId}`)).status).toBe('completed');
    expect(await effects(c.db)).toBe(1);
  }, 90_000);

  it('the process dies after the effect and a healthy worker takes over: the effect is not repeated, the job is in the state the approval control lands in, the call is listed in doubt', async () => {
    const ctl = await control();
    const t = await crashedThenTakenOver();
    try {
      expect(await effects(t.db), 'the healthy worker executed the call whose outcome is unknown').toBe(1);
      expect(t.job.status, `the job was dead-lettered (attempts ${t.job.attempts}; the handlers' ctx.run ended: ${JSON.stringify((await handlerCalls(t.db)).map((c) => c.outcome))}) while its run waits for a person; a job whose run waits on an approval reads '${ctl.jobStatus}'`).not.toBe('failed');
      const calls = await handlerCalls(t.db);
      expect(calls.filter((c) => String(c.outcome).startsWith('threw')), 'no handler may see the outcome question as a failure').toEqual([]);
      expect(t.job.attempts, `no retry may be consumed by the question: the job has the dead worker's attempt and the healthy worker's, like the approval control's ${ctl.attempts} plus the crash`).toBeLessThanOrEqual(2);
      expect(t.job.status, `a job whose run waits on a person reads '${ctl.jobStatus}' (the approval control); the outcome question must park it the same way`).toBe(ctl.jobStatus);
      const seen = await observe(t.db, t.runId);
      expect(TERMINAL.has(String(seen.status)), `the run must wait on the outcome question, but the run list says '${seen.status}'`).toBe(false);
      const listed = seen.pending.inDoubt.find((c) => c.runId === t.runId && c.toolName === 'pay');
      expect(listed, `pendingWork(...).inDoubt must list the call; inDoubt=${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolName]))}`).toBeDefined();
      expect(inDoubtOf(seen.pending, t.runId, listed!.toolCallId!)).toBeDefined();
    } finally { await t.worker.stop(); }
  }, 120_000);

  it("IT RAN: declareInDoubtDone, then the same re-drive the approval control needs: the run completes with one effect and the job did not fail", async () => {
    const t = await crashedThenTakenOver();
    try {
      await answer(t, 'done');
      await t.worker.stop();
      await redrive(t.db, t.jobId, 'plain');
      const status = await runEnds(t, 5000);
      expect(status, `the answer was recorded and the run was re-driven, but it did not complete (status '${status}'; the job reads '${(await jobOf(t.db, t.jobId))?.status}')`).toBe('completed');
      expect(await effects(t.db), 'it ran: the answer stands in for the result, nothing runs the body again').toBe(1);
      expect((await jobOf(t.db, t.jobId))?.status, 'the job was never dead-lettered by the question').not.toBe('failed');
    } finally { await t.worker.stop(); }
  }, 120_000);

  it("IT DID NOT RUN: declareInDoubtNotDone, then the same re-drive: the run completes with exactly two effects and the job did not fail", async () => {
    const t = await crashedThenTakenOver();
    try {
      await answer(t, 'notDone');
      await t.worker.stop();
      await redrive(t.db, t.jobId, 'plain');
      const status = await runEnds(t, 5000);
      expect(status, `the answer was recorded and the run was re-driven, but it did not complete (status '${status}'; the job reads '${(await jobOf(t.db, t.jobId))?.status}')`).toBe('completed');
      expect(await effects(t.db), 'it did not run: the dead attempt plus exactly one more').toBe(2);
      expect((await jobOf(t.db, t.jobId))?.status, 'the job was never dead-lettered by the question').not.toBe('failed');
    } finally { await t.worker.stop(); }
  }, 120_000);
});

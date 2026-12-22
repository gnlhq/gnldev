// K-1 round 2, ruling R3, carrier: the SCHEDULER trigger (`scheduleWorkflow` + `createScheduler(...).poll`,
// the runner running an agent with `createGnl(...).run`).
//
// Scenario. A trigger (every 10 minutes, maxAttempts 5 by default) fires an agent run `sched:trg:0`. The
// run calls `pay`: a side-effecting tool with no recover(), not idempotent, no question of its own. Its
// body lands the effect (an INSERT into a table with no unique constraint) and the poller's process dies by
// SIGKILL of its own pid, inside the body. Healthy processes poll at later clocks (the poll takes `now`),
// eight times, more than the trigger's attempt budget. The call is in doubt: the effect MAY have landed.
//
// R3: "an open outcome question must be treated exactly like the suspension each already knows for a
// pending approval: ... the trigger waits and keeps its schedule (not `failed`) ... Answering the question
// (declareInDoubtDone / declareInDoubtNotDone / recoverInDoubt) must lead to the run continuing without
// anybody else having to call it: the answer itself wakes the run (through the mechanism the carrier
// already uses to wake a suspended run)."
//
// CARRIER CLASS (architect A3/A4): class (i), a run WITH a driver, because the trigger fires an agent run
// through `createGnl().run`, whose executor drives it. Established by running the approval control (the
// two CONTROL tests below): while the run waits on an approval the trigger stays `pending`; what wakes
// the approval-suspended run is the trigger's own next poll (same run id), carrying the person's yes in
// the runner's approvals map. For the outcome question the answer itself wakes the run (the executor in
// the polling process; measured in the two answer tests) and the trigger's fire then completes with
// nobody calling the run. A scheduler that fires a bare runDurable would be class (ii); not covered.
//
// WHAT THE SCHEDULER KNOWS TODAY FOR A RUN SUSPENDED ON AN ORDINARY APPROVAL (measured by the two control
// tests, same file, same runner): the runner reports `suspended`; the trigger stays `pending` with its
// attempts untouched, its fire counter unchanged and its next time moved on by the retry interval, so the
// next poll calls the runner again with the SAME run id. That re-poll IS the scheduler's wake mechanism:
// the approval (a map the runner passes into the run) is picked up by the next poll, the run completes,
// the trigger's fire counter advances. No caller outside the scheduler resumes the run.
//
// How "its schedule is kept" is observed: `listTriggers` after each poll. The outcome case must read like
// the approval control: status `pending`, attempts 0, fire counter 0 (the fire is still the same one), a
// next time that keeps moving with the polls (the trigger is still being served), no `lastError`.
//
// Time (ruling S1, CHANGELOG: the scheduler's due read is the STORE's clock; a caller's `now` decides nothing): the test never hands a
// clock to a poll. The first occurrence is made due by moving the trigger's `next_run_at` back (the passage of time written straight to
// the row, as the store's own scheduler tests do), the healthy polls come in real time (the retry interval is 500 ms), and the second
// occurrence is made due the same way after the first is complete.
//
// Bounded waits: the run finishing after an answer 30 s (a scheduler process polls every 300 ms in the
// background in real time; the second occurrence is 10 minutes away, so no second fire adds an effect until the test makes it due).
//
// MEASURED TODAY ABOUT THE WAKE: `createGnl().run` throws OutcomeUnknownError to its caller while the run
// itself waits (`waiting-outcome`), and the engine's executor in the polling process continues the run
// when the answer is recorded (detached.ts). So in the two "it ran / did not run" tests the RUN does
// finish by itself today (status `completed`, effect counts right); what is red is the TRIGGER: it was
// failed by the throws before the answer, so its fire never completes (fire counter stays 0, status
// `failed`) and the next occurrence never comes.
//
// PROPOSED SURFACE (nothing beyond today's API; what the ruling text implies):
//  - A fire whose run waits on the outcome question is treated like a fire whose run waits on an approval:
//    the trigger keeps waiting (`pending`, attempts untouched). Either the scheduler recognises the
//    runner's OutcomeUnknownError as a suspension, or `createGnl().run` returns the suspended result
//    (`interrupts` non-empty) so this runner reports `suspended`; the test runner works with both.
//  - After the answer, the trigger's next poll finds the run completed and completes the fire (fire counter
//    advances), with nobody else calling the run.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { declareInDoubtDone, declareInDoubtNotDone, toJournal } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { spawnFixtureEnv } from '../../durable/test/fixtures/watchdog.js';
import { freshDb, runProcess, effects, observe, inDoubtOf, sleep, TERMINAL, TSX_LOADER, PG_BASE, type Db } from '../../durable/test/outcome-unknown/harness.js';
import { helperPool } from '../../../test/support/pg-admin.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, 'fixtures', 'outcome-unknown-scheduler.ts');
const RUN_ID = 'sched:trg:0';
const EVERY_MS = 600_000;
const POLLS = 8; // the trigger's default budget is 5 attempts

interface Trig { status: string; attempts: number; maxAttempts: number; fireCount: number; nextRunAt: number; lastError?: string }

const dbs: Db[] = [];
const children: ChildProcess[] = [];
afterAll(() => {
  for (const c of children) { try { if (c.pid && c.exitCode === null && c.signalCode === null) process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const d of dbs) { try { d.drop(); } catch { /* best effort: the next one still goes */ } }
});

let seq = 0;
const resultFile = (db: Db) => join(db.dir, `s-${seq++}.json`);
type Tool = 'plain' | 'confirm';
const fixture = (db: Db, arg: Record<string, unknown>) => { const f = resultFile(db); return runProcess(FIXTURE, { db: db.url, ...arg, result: f }, f); };

/** Time passes for the trigger: its next occurrence moves back by `ms` (written to the row; the store's clock is not touched). */
async function ageTrigger(db: Db, ms: number): Promise<void> {
  const pool = helperPool(db.url);
  try {
    const r = await pool.query(`UPDATE gnl_triggers SET next_run_at = next_run_at - ($1::bigint * INTERVAL '1 millisecond') WHERE trigger_id = 'trg'`, [ms]);
    if (r.rowCount !== 1) throw new Error(`setup: the trigger row to age was not found (${r.rowCount} rows)`);
  } finally { await pool.end(); }
}

/** The trigger scheduled, its first occurrence made due (one second ago); returns that occurrence's time. */
async function schedule(db: Db, tool: Tool): Promise<number> {
  const r = await fixture(db, { mode: 'schedule', tool });
  if (r.result?.id !== 'trg') throw new Error(`setup: the trigger was not scheduled: ${r.stderr.slice(-400)}`);
  await ageTrigger(db, EVERY_MS + 1000);
  return (await triggerNow(db)).nextRunAt;
}

/** Polls `POLLS` times in real time, one process each; returns the trigger as each poll left it. */
async function pollRepeatedly(db: Db, tool: Tool): Promise<Trig[]> {
  const seen: Trig[] = [];
  let reached = false;
  for (let k = 0; k < POLLS; k++) {
    const r = await fixture(db, { mode: 'poll', tool });
    if (!r.result) throw new Error(`setup: a healthy poll process produced no result (signal ${r.signal}): ${r.stderr.slice(-400)}`);
    const p = r.result.poll ?? {};
    if ((p.fired ?? 0) + (p.rescheduled ?? 0) + (p.failed ?? 0) > 0) reached = true;
    seen.push((r.result.triggers as Trig[])[0]!);
    await sleep(600);
  }
  if (!reached) throw new Error(`setup: no poll ever reached the trigger (it was skipped every time): ${JSON.stringify(seen)}`);
  return seen;
}

const shape = (seen: Trig[]) => ({
  status: seen.at(-1)!.status, attempts: seen.at(-1)!.attempts, fireCount: seen.at(-1)!.fireCount,
  moved: seen.at(-1)!.nextRunAt > seen[0]!.nextRunAt, lastError: seen.at(-1)!.lastError,
});

interface Serving { stop(): Promise<void> }
/** A scheduler process polling in the background (real time) until `stop()`. */
async function serve(db: Db, tool: Tool): Promise<Serving> {
  const result = resultFile(db);
  const stopFile = `${result}.stop`;
  const child = spawn(process.execPath, ['--import', TSX_LOADER, FIXTURE, JSON.stringify({ db: db.url, mode: 'serve', tool, stopFile, result })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  children.push(child);
  let err = '';
  child.stderr!.on('data', (d) => { err += String(d); });
  for (let i = 0; i < 400 && !existsSync(`${result}.ready`) && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (!existsSync(`${result}.ready`)) throw new Error(`setup: the background scheduler did not start: ${err.slice(-600)}`);
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  return { async stop() { writeFileSync(stopFile, 'stop'); await Promise.race([exited, sleep(8000)]); try { process.kill(child.pid!, 'SIGKILL'); } catch { /* gone */ } } };
}

async function triggerNow(db: Db): Promise<Trig> {
  const { listTriggers } = await import('../src/index.js');
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return (await listTriggers(toJournal(storage.runs)))[0] as unknown as Trig; } finally { await storage.close?.().catch(() => {}); }
}

/** The scenario up to the healthy polls: the effect landed once, the first process is dead, `POLLS` later polls came. */
async function crashedThenPolled(): Promise<{ db: Db; seen: Trig[]; firstDue: number }> {
  const db = freshDb(); dbs.push(db);
  const firstDue = await schedule(db, 'plain');
  const died = await fixture(db, { mode: 'poll', tool: 'plain', crash: 'after' });
  if (died.signal !== 'SIGKILL') throw new Error(`setup: the first poller should have died inside the tool body: ${JSON.stringify({ code: died.code, signal: died.signal })} ${died.stderr.slice(-400)}`);
  if ((await effects(db)) !== 1) throw new Error('setup: the effect should have landed exactly once before the crash');
  const seen = await pollRepeatedly(db, 'plain');
  return { db, seen, firstDue };
}

let controlOnce: Promise<{ db: Db; seen: Trig[] }> | undefined;
/** The control: the same runner, the run suspends on an ordinary approval (`confirm: true`); nothing crashes. */
function control() {
  controlOnce ??= (async () => {
    const db = freshDb(); dbs.push(db);
    await schedule(db, 'confirm');
    const seen = await pollRepeatedly(db, 'confirm');
    return { db, seen };
  })();
  return controlOnce;
}

async function answer(db: Db, how: 'done' | 'notDone'): Promise<void> {
  const seen = await observe(db, RUN_ID);
  const call = seen.pending.inDoubt.find((c) => c.runId === RUN_ID && c.toolName === 'pay');
  if (!call) throw new Error(`setup: the call is not listed as in doubt (gnl pending): ${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolCallId]))}`);
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const ok = how === 'done'
      ? await declareInDoubtDone(toJournal(storage.runs), call as any, { by: 'operator' })
      : await declareInDoubtNotDone(toJournal(storage.runs), call as any, { by: 'operator' });
    if (!ok) throw new Error('setup: the answer was not recorded');
  } finally { await storage.close?.().catch(() => {}); }
}

async function runEnds(db: Db, ms = 30_000): Promise<string | undefined> {
  const end = Date.now() + ms;
  let status: string | undefined;
  while (Date.now() < end) {
    status = (await observe(db, RUN_ID)).status;
    if (TERMINAL.has(String(status))) return status;
    await sleep(500);
  }
  return status;
}


async function secondOccurrenceStillFires(db: Db, before: number, firstDue: number): Promise<void> {
  const trig = await triggerNow(db);
  expect(trig.nextRunAt, 'the first occurrence is complete and the next one is still ahead').toBeGreaterThanOrEqual(firstDue + EVERY_MS);
  await ageTrigger(db, Math.max(0, trig.nextRunAt - Date.now()) + 1000); // the second occurrence comes: due one second ago on the store's clock
  const r = await fixture(db, { mode: 'poll', tool: 'plain' });
  expect(r.result?.poll?.fired, `the schedule is kept: a poll at the second occurrence fires it (poll: ${JSON.stringify(r.result?.poll)})`).toBeGreaterThanOrEqual(1);
  expect(await effects(db), 'the second occurrence is a new run: one more effect, from sched:trg:1').toBe(before + 1);
}

describe.skipIf(!PG_BASE)('a scheduler trigger whose run waits on an outcome question', () => {
  it('CONTROL: a trigger whose run waits on an ordinary approval stays pending through more polls than its attempt budget, and its time keeps moving', async () => {
    const c = await control();
    const s = shape(c.seen);
    expect(await effects(c.db), 'the tool must not have run before the approval').toBe(0);
    expect(s, `trigger after ${POLLS} polls: ${JSON.stringify(c.seen.at(-1))}`).toMatchObject({ status: 'pending', attempts: 0, fireCount: 0, moved: true });
    const seen = await observe(c.db, RUN_ID);
    expect(TERMINAL.has(String(seen.status)), `the run waits on a person, but the run list says '${seen.status}'`).toBe(false);
    expect(seen.pending.awaitingApproval.some((a: any) => a.runId === RUN_ID), 'gnl pending must list the approval question').toBe(true);
  }, 120_000);

  it("CONTROL: the approval is picked up by the trigger's own next poll: the run completes and the fire counter advances, nobody else calls the run", async () => {
    const c = await control();
    const r = await fixture(c.db, { mode: 'poll', tool: 'confirm', approve: true });
    expect(r.result, `the approved poll produced no result: ${r.stderr.slice(-300)}`).toBeDefined();
    expect((await observe(c.db, RUN_ID)).status).toBe('completed');
    expect(await effects(c.db)).toBe(1);
    expect((await triggerNow(c.db)).fireCount, 'the fire is complete: the counter moved on').toBe(1);
  }, 120_000);

  it('the process dies after the effect and healthy polls follow: the effect is not repeated, the trigger is not failed and keeps its schedule like the approval control, the call is listed in doubt', async () => {
    const ctl = shape((await control()).seen);
    const t = await crashedThenPolled();
    const s = shape(t.seen);
    expect(await effects(t.db), 'a later poll executed the call whose outcome is unknown').toBe(1);
    expect(s.status, `the trigger went '${s.status}' after ${POLLS} polls (attempts ${s.attempts}/${t.seen.at(-1)!.maxAttempts}; lastError: ${String(s.lastError).slice(0, 140)}); a trigger whose run waits on an approval stays '${ctl.status}'`).toBe(ctl.status);
    expect({ attempts: s.attempts, fireCount: s.fireCount, moved: s.moved, lastError: s.lastError }, 'the trigger must read as the approval control reads').toEqual({ attempts: ctl.attempts, fireCount: ctl.fireCount, moved: ctl.moved, lastError: ctl.lastError });
    const seen = await observe(t.db, RUN_ID);
    expect(TERMINAL.has(String(seen.status)), `the run must wait on the outcome question, but the run list says '${seen.status}'`).toBe(false);
    const listed = seen.pending.inDoubt.find((c) => c.runId === RUN_ID && c.toolName === 'pay');
    expect(listed, `pendingWork(...).inDoubt must list the call; inDoubt=${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolName]))}`).toBeDefined();
    expect(inDoubtOf(seen.pending, RUN_ID, listed!.toolCallId!)).toBeDefined();
  }, 180_000);

  it('IT RAN: declareInDoubtDone alone ends the run and the trigger completes its fire, with nobody calling the run: one effect', async () => {
    const t = await crashedThenPolled();
    const bg = await serve(t.db, 'plain');
    try {
      await answer(t.db, 'done');
      const status = await runEnds(t.db);
      const trig = await triggerNow(t.db);
      expect(status, `the answer was recorded and a scheduler is polling, but the run never continued by itself (status '${status}' after 30 s; the trigger reads ${JSON.stringify({ status: trig.status, attempts: trig.attempts, fireCount: trig.fireCount })})`).toBe('completed');
      expect(await effects(t.db), 'it ran: the answer stands in for the result, nothing runs the body again').toBe(1);
      expect(trig.fireCount, `the run ended but the trigger did not complete its fire: ${JSON.stringify(trig)}`).toBeGreaterThanOrEqual(1);
      expect(trig.status).toBe('pending');
      await bg.stop();
      await secondOccurrenceStillFires(t.db, 1, t.firstDue);
    } finally { await bg.stop(); }
  }, 180_000);

  it('IT DID NOT RUN: declareInDoubtNotDone alone ends the run and the trigger completes its fire, with nobody calling the run: two effects in all', async () => {
    const t = await crashedThenPolled();
    const bg = await serve(t.db, 'plain');
    try {
      await answer(t.db, 'notDone');
      const status = await runEnds(t.db);
      const trig = await triggerNow(t.db);
      expect(status, `the answer was recorded and a scheduler is polling, but the run never continued by itself (status '${status}' after 30 s; the trigger reads ${JSON.stringify({ status: trig.status, attempts: trig.attempts, fireCount: trig.fireCount })})`).toBe('completed');
      expect(await effects(t.db), 'it did not run: the dead attempt plus exactly one more').toBe(2);
      expect(trig.fireCount, `the run ended but the trigger did not complete its fire: ${JSON.stringify(trig)}`).toBeGreaterThanOrEqual(1);
      expect(trig.status).toBe('pending');
      await bg.stop();
      await secondOccurrenceStillFires(t.db, 2, t.firstDue);
    } finally { await bg.stop(); }
  }, 180_000);
});

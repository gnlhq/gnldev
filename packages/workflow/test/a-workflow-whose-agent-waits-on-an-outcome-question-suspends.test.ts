// A workflow is a CARRIER of the agent run its step starts. When that agent's tool call has an open outcome
// question ("did it already run?"), the workflow must treat it exactly as it treats a step whose agent
// suspended on an ordinary approval: it SUSPENDS (not completed, not thrown away), and answering the question
// wakes it, with nobody calling the workflow again.
//
// Scenario (K-1, R3, workflow carrier). Real OS processes, real Postgres, a scripted model.
//   workflow = `bill → after`; `bill` runs an agent through `runDurable` with the step's journal and a runId
//   derived from the step (README "Agents inside a workflow graph"); the agent calls `pay`: sideEffect, no
//   recover(), not idempotent, no question of its own. P1 runs the workflow; `pay` lands its effect and the
//   process dies by SIGKILL inside the body. A healthy process then calls the workflow again, same runId.
//
// Control (measured in this file, GREEN today): `pay` has `confirm: true`, no crash. The step suspends the
// workflow the way a step author does for an agent that asks (`suspendWorkflow`, interrupts as the reason):
// `runResumable` returns `{ status: 'suspended', stepId: 'bill' }` and the registry (`getWorkflowRunStatus`)
// reads `suspended`. The outcome-question case is compared with that form.
//
// CARRIER CLASS (decision A4): measured as class (ii), a workflow without a driver that finishes an approved
// run. Established by the control below: with a waker running (`wakeEvented: true`), an approval-suspended
// workflow stays suspended, and it STILL stays suspended after the approval is stored in the journal without
// running anything (`runResumable` with `maxSteps: 0` delivers the `resume` payload and stops). What
// continues it is the caller's `runResumable(..., { resume: { approvals } })`. So after the outcome answer the
// same action — the caller's `runResumable` of the workflow with the same runId — must finish it.
// While waiting, the workflow must be suspended (not thrown, not completed) and the question discoverable
// from `pendingWork`.
// The repo documents no approval pattern for an agent step (the README step ignores `interrupts`); the
// control uses the documented HITL primitives: the step calls `suspendWorkflow` when its agent asks, and the
// approvals travel in `runResumable`'s `resume` payload.
//
// PROPOSED SURFACE (beyond today's API; the smallest shape the ruling text states):
//   0. The outcome case uses the README's agent step as is: NO step-side `suspendWorkflow` handling (A5: the
//      engine carries the question, not the step author).
//   1. Calling the workflow again after the crash does not throw and does not complete: `runResumable`
//      returns `{ status: 'suspended', stepId: 'bill' }` — the same form as the approval control — and
//      `getWorkflowRunStatus(journal, runId).status` is `'suspended'`. (Ruling: "the workflow suspends".)
//   2. `pendingWork(journal).inDoubt` lists the agent's `pay` call (runId = the step's derived agent run id).
//      Unchanged shape; it must stay listed while the question is open.
//   3. The answers are the existing `declareInDoubtDone` / `declareInDoubtNotDone` on that listed call.
//   4. After the answer the caller's `runResumable` (same runId, no payload; the control's re-drive action)
//      finishes the workflow: result `completed`, registry `completed`. "It ran": 1 effect. "It did not run":
//      2 effects (executions).
//
// Not built: a variant where nobody calls the workflow after the SIGKILL. A workflow killed mid-step has no
// suspended record in the registry (nothing wrote one), and the waker only scans suspended records, so no
// background process of the carrier looks at it; that is the caller's retry (the case above).
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { getWorkflowRunStatus } from '../src/index.js';
import { declareInDoubtDone, declareInDoubtNotDone, pendingWork, storeLiveness, livenessFor } from '../../durable/dist/index.js';
import { PostgresStorage } from '../../durable/dist/postgres-storage.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { spawnFixtureEnv } from '../../durable/test/fixtures/watchdog.js';
import { createDatabaseSync, dropDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { CREATE_EFFECTS, EFFECTS_TABLE, WORKFLOW_RUN_ID } from './fixtures/outcome-unknown-workflow-app.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'outcome-unknown-workflow-worker.ts');
const TSX_LOADER = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs');
const PG_BASE = process.env.GNL_PG_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Db { url: string; dir: string; drop(): void }
let dbSeq = 0;
function freshDb(): Db {
  const name = `k1_outcome_unknown_wf_${process.pid}_${Date.now().toString(36)}_${dbSeq++}`;
  const url = createDatabaseSync(name);
  const dir = mkdtempSync(join(tmpdir(), 'gnl-outcome-unknown-wf-'));
  return { url, dir, drop() { dropDatabaseSync(name); rmSync(dir, { recursive: true, force: true }); } };
}
const dbs: Db[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  dbs.splice(0).forEach((d) => d.drop());
});
const db = () => { const d = freshDb(); dbs.push(d); return d; };

interface Exit { signal: NodeJS.Signals | null; result?: any; stderr: string }
let seq = 0;
/** One call of the workflow (`runResumable`) in a process of its own. */
function callWorkflow(d: Db, o: { crash: 'after' | 'none'; confirm?: boolean; suspendOnInterrupts?: boolean; maxSteps?: number; resume?: Record<string, unknown> }): Promise<Exit> {
  const result = join(d.dir, `call-${seq++}.json`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, WORKER, JSON.stringify({ db: d.url, mode: 'run', runId: WORKFLOW_RUN_ID, crash: o.crash, confirm: o.confirm === true, suspendOnInterrupts: o.suspendOnInterrupts === true, maxSteps: o.maxSteps, resume: o.resume, result })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
    let stderr = '';
    child.stderr!.on('data', (x) => { stderr += String(x); });
    const pid = child.pid!;
    const t = setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, 50_000);
    child.once('exit', (_c, signal) => {
      clearTimeout(t);
      resolve({ signal, result: existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : undefined, stderr });
    });
  });
}

/** A long-lived process: the workflow waker of a deployed app. Killed by its exact pid. */
async function startWaker(d: Db, o: { confirm?: boolean; suspendOnInterrupts?: boolean } = {}): Promise<number> {
  const ready = join(d.dir, `waker-${seq++}.ready`);
  const child = spawn(process.execPath, ['--import', TSX_LOADER, WORKER, JSON.stringify({ db: d.url, mode: 'wake', crash: 'none', confirm: o.confirm === true, suspendOnInterrupts: o.suspendOnInterrupts === true, ready, deadlineMs: 120_000 })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  let err = '';
  child.stderr!.on('data', (x) => { err += String(x); });
  const pid = child.pid!;
  pids.push(pid);
  for (let i = 0; i < 600 && !existsSync(ready) && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (!existsSync(ready)) throw new Error(`setup: the waker process did not start: ${err.slice(-600)}`);
  return pid;
}

async function effects(d: Db): Promise<number> {
  const pool = helperPool(d.url);
  try {
    await pool.query(CREATE_EFFECTS);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS_TABLE}`)).rows[0].n);
  } finally { await pool.end(); }
}

interface Look { wf?: { status: string; stepId?: string }; pending: Awaited<ReturnType<typeof pendingWork>> }
async function look(d: Db): Promise<Look> {
  const storage = new PostgresStorage({ connectionString: d.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    if (!livenessFor(storage.runs as any)) await storeLiveness(storage.runs as any, { own: () => (storage as any).processLiveness?.() });
    const wf = await getWorkflowRunStatus(storage.runs as any, WORKFLOW_RUN_ID);
    const pending = await pendingWork(storage.runs as any);
    return { wf: wf as Look['wf'], pending };
  } finally { await storage.close?.().catch(() => {}); }
}
const payInDoubt = (l: Look) => l.pending.inDoubt.find((c) => c.toolName === 'pay');
const shown = (l: Look) => JSON.stringify({ wf: l.wf, inDoubt: l.pending.inDoubt.map((c) => [c.runId, c.toolName]) });

async function declare(d: Db, call: NonNullable<ReturnType<typeof payInDoubt>>, answer: 'done' | 'notdone'): Promise<boolean> {
  const storage = new PostgresStorage({ connectionString: d.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    return await (answer === 'done' ? declareInDoubtDone : declareInDoubtNotDone)(storage.runs as any, call, { by: 'operator' });
  } finally { await storage.close?.().catch(() => {}); }
}

/** What the store holds as the payload delivered under `waitKey` (a key of `resume`) of the workflow run (undefined: none). */
async function storedAnswer(d: Db, waitKey: string): Promise<{ payload: unknown } | undefined> {
  const storage = new PostgresStorage({ connectionString: d.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    const s = await scopeOf(storage.runs as any, 'the test');
    return await s.store.workflow.readResumePayload({ ...s.at, runId: WORKFLOW_RUN_ID, waitKey });
  } finally { await storage.close?.().catch(() => {}); }
}

async function until(d: Db, ok: (l: Look) => boolean, ms: number): Promise<Look> {
  const end = Date.now() + ms;
  let l = await look(d);
  while (!ok(l) && Date.now() < end) { await sleep(300); l = await look(d); }
  return l;
}

describe.skipIf(!PG_BASE)('control: a workflow whose agent step waits on an ordinary approval', () => {
  it('suspends at the step; neither a waker nor a stored approval continues it; the caller\'s runResumable with the approval does', { timeout: 120_000 }, async () => {
    const d = db();
    const t = await callWorkflow(d, { crash: 'none', confirm: true, suspendOnInterrupts: true });
    expect(t.result?.ok, JSON.stringify(t.result) + t.stderr.slice(-300)).toBe(true);
    expect(t.result.status, 'the workflow is suspended').toBe('suspended');
    expect(t.result.stepId).toBe('bill');
    expect(await effects(d), 'nothing ran before the approval').toBe(0);
    expect((await look(d)).wf?.status, 'the registry reads suspended').toBe('suspended');

    await startWaker(d, { confirm: true, suspendOnInterrupts: true });
    await sleep(4_000); // several waker ticks
    expect(await effects(d), 'a waker running and no approval: the workflow stays suspended').toBe(0);

    // The approval is stored without running anything (maxSteps: 0 delivers the resume payload and stops).
    const approvals = { [t.result.reason.interrupts[0].toolCallId]: true };
    const delivered = await callWorkflow(d, { crash: 'none', confirm: true, suspendOnInterrupts: true, maxSteps: 0, resume: { approvals } });
    // The run waits at a later step than the ones maxSteps lets run, so the call answers `suspended`, not `paused` (runResumable's JSDoc):
    // the status does not show the delivery, so the store is asked for it.
    expect(delivered.result?.status, JSON.stringify(delivered.result)).toBe('suspended');
    // `runResumable` stores one row per key of `resume`: the key is 'approvals', its payload the whole map.
    expect(await storedAnswer(d, 'approvals'), 'the approval is stored by that call').toEqual({ payload: approvals });
    await sleep(5_000); // several waker ticks with the approval in the journal
    expect(await effects(d), 'measured: the waker does not continue an approved workflow (class ii): the caller\'s call does').toBe(0);
    expect((await look(d)).wf?.status).toBe('suspended');

    // The re-drive action: the caller's runResumable of the same run.
    const t2 = await callWorkflow(d, { crash: 'none', confirm: true, suspendOnInterrupts: true, resume: { approvals } });
    expect(t2.result?.ok, JSON.stringify(t2.result) + t2.stderr.slice(-300)).toBe(true);
    expect(t2.result.status).toBe('completed');
    expect(await effects(d)).toBe(1);
    expect((await look(d)).wf?.status).toBe('completed');
  });
});

describe.skipIf(!PG_BASE)('workflow: the caller calls the workflow again after the agent\'s process died', () => {
  for (const answer of ['done', 'notdone'] as const) {
    it(`the workflow is suspended, not completed; "${answer === 'done' ? 'it ran' : 'it did not run'}" is finished by the caller's re-drive (${answer === 'done' ? 1 : 2} effects)`, { timeout: 180_000 }, async () => {
      const d = db();
      const k = await callWorkflow(d, { crash: 'after' });
      expect(k.signal, `setup: the process dies by SIGKILL inside the agent's pay body; stderr=${k.stderr.slice(-300)}`).toBe('SIGKILL');
      expect(await effects(d), 'setup: the effect landed once before the kill').toBe(1);

      // A healthy process: the caller calls the workflow again, same runId.
      const again = await callWorkflow(d, { crash: 'none' });
      expect.soft(await effects(d), 'the second call must not run pay again').toBe(1);
      const l1 = await look(d);
      expect.soft(again.result?.ok === true ? again.result.status : `threw ${again.result?.name}: ${again.result?.message}`, `the workflow must suspend the way it does for an approval (result ${JSON.stringify(again.result)}); registry=${shown(l1)}`).toBe('suspended');
      expect.soft(again.result?.stepId).toBe('bill');
      expect.soft(l1.wf?.status, `the registry must read suspended: ${shown(l1)}`).toBe('suspended');
      const call = payInDoubt(l1);
      expect(call, `pendingWork.inDoubt lists the agent's pay call: ${shown(l1)}`).toBeDefined();

      expect(await declare(d, call!, answer), 'the declaration was recorded').toBe(true);
      // The control's re-drive action: the caller's runResumable of the same run.
      const redrive = await callWorkflow(d, { crash: 'none' });
      expect(redrive.result?.ok === true ? redrive.result.status : `threw ${redrive.result?.name}`, JSON.stringify(redrive.result)).toBe('completed');
      expect((await look(d)).wf?.status, 'the registry reads completed').toBe('completed');
      expect(await effects(d), answer === 'done' ? 'it ran: no second effect' : 'it did not run: exactly one more effect').toBe(answer === 'done' ? 1 : 2);
    });
  }
});

// A parent agent that delegates to a child agent is a CARRIER of the child's run. When the child's tool call
// has an open outcome question ("did it already run?"), the parent must treat it exactly as it treats a
// child suspended on an ordinary approval: it suspends with the child's question visible on it — it does not
// complete — and answering the question wakes the run, with nobody calling the parent again.
//
// Scenario (K-1, R3, delegation carrier). Real OS processes, real Postgres, a scripted model.
//   child  = agent with `pay`: sideEffect, no recover(), not idempotent, no question of its own.
//   parent = agent that delegates once to the child (tool `agent_child`).
//   P1 runs the parent; the child's `pay` lands its effect (INSERT into a table with no unique constraint)
//   and the process dies by SIGKILL inside the body. A healthy process then takes over:
//     (a) the caller calls the parent again with the same runId, or
//     (b) nobody calls: a long-lived process with createGnl (its executor) sweeps the dead run.
//
// Control (measured in this file, GREEN today): the child's `pay` has `confirm: true`, no crash. The parent
// returns suspended, with the child's question on its interrupts (`delegatedTo` names the child run), and its
// run-list status is the one an approval-suspended parent has. The outcome-question cases are compared
// against that status.
//
// CARRIER CLASS (decision A4): class (ii), a parent without a driver — established by the control below: with a
// createGnl executor running in another process and nobody calling, an approval-suspended parent stays
// suspended; the approval is the `approvals` map of a caller's `gnl.run('parent', { runId, approvals })`. So
// the re-drive action that continues an approved parent is that caller's `gnl.run` with the same runId, and
// after the outcome answer the SAME action (the same call without approvals: the answer is in the store)
// must finish parent and child. While waiting, the parent must not be `completed` and the child's question
// must be discoverable from the parent and from `pendingWork`. Not shown: whether the executor alone
// continues the CHILD run (no assertion of self-continuation is made for the child).
//
// PROPOSED SURFACE (beyond today's API; the smallest shape the ruling text states):
//   1. Delegation, outcome question open: the parent's result (`gnl.run('parent', ...)` called again) is NOT
//      `text: 'delegated'`; it carries `interrupts` with an entry for the child's call
//      (`toolName: 'pay'`, `delegatedTo: { runId: <child run>, agent: 'child' }`), the same shape the approval
//      control has. (Ruling: "the parent suspends with the child's question visible on it".)
//   2. Run list: the parent's status is neither completed, failed nor canceled, and equals the status the
//      approval control parent has. (Ruling: "the suspension each already knows for a pending approval";
//      "No new public status name".)
//   3. `pendingWork(journal).inDoubt` lists the child's `pay` call (runId = the child run) — as `gnl pending`
//      reads it. Unchanged shape; it must stay listed while the question is open.
//   4. The answers are the existing `declareInDoubtDone` / `declareInDoubtNotDone` on that listed call.
//   5. After the answer the caller's `gnl.run('parent', { runId })` (the control's re-drive action) finishes
//      the parent AND the child (both `completed` in the run list). "It ran": 1 effect. "It did not run":
//      2 effects (executions).
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { declareInDoubtDone, declareInDoubtNotDone, pendingWork, listRunsArray, storeLiveness, livenessFor } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { spawnFixtureEnv } from './fixtures/watchdog.js';
import { PG_BASE, TERMINAL, TSX_LOADER, freshDb, runProcess, effects, sleep, type Db, type Exit } from './outcome-unknown/harness.js';
import { PARENT_ID } from './outcome-unknown/delegation-scenario.js';

const WORKER = join(import.meta.dirname, 'fixtures', 'outcome-unknown-delegation-worker.ts');
const RUN_ID = 'ou-parent';

const dbs: Db[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  dbs.splice(0).forEach((d) => d.drop());
});
const db = () => { const d = freshDb(); dbs.push(d); return d; };

let seq = 0;
/** One `gnl.run('parent')` in a process of its own. */
function callParent(d: Db, o: { crash: 'after' | 'none'; confirm?: boolean; approvals?: Record<string, boolean> }): Promise<Exit> {
  const result = join(d.dir, `call-${seq++}.json`);
  return runProcess(WORKER, { db: d.url, mode: 'call', runId: RUN_ID, crash: o.crash, confirm: o.confirm === true, approvals: o.approvals, result }, result);
}

/** A long-lived process with `createGnl` — the executor of a deployed app. Killed by its exact pid. */
async function startApp(d: Db): Promise<number> {
  const ready = join(d.dir, `app-${seq++}.ready`);
  const child = spawn(process.execPath, ['--import', TSX_LOADER, WORKER, JSON.stringify({ db: d.url, mode: 'serve', crash: 'none', ready, deadlineMs: 120_000 })], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
  let err = '';
  child.stderr!.on('data', (x) => { err += String(x); });
  const pid = child.pid!;
  pids.push(pid);
  for (let i = 0; i < 600 && !existsSync(ready) && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
  if (!existsSync(ready)) throw new Error(`setup: the app process did not start: ${err.slice(-600)}`);
  return pid;
}

interface Look { runs: Array<{ runId: string; status?: string; agent?: string; parentRunId?: string }>; pending: Awaited<ReturnType<typeof pendingWork>> }
/** What the store says: the run list and the pending-work listing (what `gnl pending` reads). */
async function look(d: Db): Promise<Look> {
  const storage = new PostgresStorage({ connectionString: d.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    if (!livenessFor(storage.runs)) await storeLiveness(storage.runs, { own: () => (storage as any).processLiveness?.() });
    const runs = (await listRunsArray(storage.runs as any)) as Look['runs'];
    const pending = await pendingWork(storage.runs as any);
    return { runs, pending };
  } finally { await storage.close?.().catch(() => {}); }
}
const parentOf = (l: Look) => l.runs.find((r) => r.runId === RUN_ID);
const childOf = (l: Look) => l.runs.find((r) => r.parentRunId === RUN_ID);
const payInDoubt = (l: Look) => l.pending.inDoubt.find((c) => c.toolName === 'pay');
const ids = (l: Look) => JSON.stringify({ runs: l.runs.map((r) => [r.runId, r.status]), inDoubt: l.pending.inDoubt.map((c) => [c.runId, c.toolName]) });

async function declare(d: Db, call: NonNullable<ReturnType<typeof payInDoubt>>, answer: 'done' | 'notdone'): Promise<boolean> {
  const storage = new PostgresStorage({ connectionString: d.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    return await (answer === 'done' ? declareInDoubtDone : declareInDoubtNotDone)(storage.runs as any, call, { by: 'operator' });
  } finally { await storage.close?.().catch(() => {}); }
}

/** Polls the store until `ok(look)` or the deadline; returns the last look. */
async function until(d: Db, ok: (l: Look) => boolean, ms: number): Promise<Look> {
  const end = Date.now() + ms;
  let l = await look(d);
  while (!ok(l) && Date.now() < end) { await sleep(300); l = await look(d); }
  return l;
}
const finished = (l: Look) => parentOf(l)?.status === 'completed' && childOf(l)?.status === 'completed';

/** Setup: P1 runs the parent and dies inside the child's `pay` after its effect landed. */
async function crashInTheChild(d: Db): Promise<void> {
  const k = await callParent(d, { crash: 'after' });
  expect(k.signal, `setup: the process dies by SIGKILL inside the child's pay body; stderr=${k.stderr.slice(-300)}`).toBe('SIGKILL');
  expect(await effects(d), 'setup: the effect landed once before the kill').toBe(1);
}

/** The status an approval-suspended parent has in the run list, measured on the control. */
async function controlStatus(): Promise<{ status: string | undefined; interrupts: any[] }> {
  const d = db();
  const t = await callParent(d, { crash: 'none', confirm: true });
  expect(t.result?.ok, JSON.stringify(t.result) + t.stderr.slice(-300)).toBe(true);
  const l = await look(d);
  return { status: parentOf(l)?.status, interrupts: t.result.interrupts };
}

describe.skipIf(!PG_BASE)('control: a parent whose child waits on an ordinary approval', () => {
  it('suspends with the child\'s question on its interrupts; nothing wakes it; a caller\'s approval finishes it', { timeout: 120_000 }, async () => {
    const d = db();
    const t = await callParent(d, { crash: 'none', confirm: true });
    expect(t.result?.ok, JSON.stringify(t.result) + t.stderr.slice(-300)).toBe(true);
    expect(t.result.text, 'the parent did not answer: it is suspended').not.toBe('delegated');
    const q = t.result.interrupts.find((i: any) => i.toolName === 'pay');
    expect(q, `the child's question is on the parent's interrupts: ${JSON.stringify(t.result.interrupts)}`).toBeDefined();
    expect(q.delegatedTo?.agent, 'the question names the child it came from').toBe('child');
    expect(await effects(d), 'nothing ran before the approval').toBe(0);
    const l = await look(d);
    expect(TERMINAL.has(String(parentOf(l)?.status)), `an approval-suspended parent is not terminal: ${ids(l)}`).toBe(false);

    // Nothing in the store wakes it: a background executor leaves it suspended (the approval is a caller's map).
    await startApp(d);
    await sleep(4_000);
    expect(await effects(d), 'with an executor running and nobody calling, the approval-suspended parent stays suspended').toBe(0);

    // The caller answers by calling again with the approval.
    const approvals = { [q.toolCallId]: true };
    const t2 = await callParent(d, { crash: 'none', confirm: true, approvals });
    expect(t2.result?.ok, JSON.stringify(t2.result) + t2.stderr.slice(-300)).toBe(true);
    expect(t2.result.text).toBe('delegated');
    expect(await effects(d)).toBe(1);
    const done = await until(d, finished, 15_000);
    expect(finished(done), ids(done)).toBe(true);
  });
});

describe.skipIf(!PG_BASE)('delegation: the caller calls the parent again after the child\'s process died', () => {
  for (const answer of ['done', 'notdone'] as const) {
    it(`parent suspended with the child's question; after "${answer === 'done' ? 'it ran' : 'it did not run'}" the caller's re-drive finishes parent and child (${answer === 'done' ? 1 : 2} effects)`, { timeout: 180_000 }, async () => {
      const control = await controlStatus();
      const d = db();
      await crashInTheChild(d);

      // A healthy process: the caller calls the parent again, same runId.
      const again = await callParent(d, { crash: 'none' });
      expect.soft(await effects(d), 'the takeover must not run the child\'s pay again').toBe(1);
      const l1 = await look(d);
      expect.soft(again.result?.text, `the parent answered as if the child had finished (parent result ${JSON.stringify(again.result)}); the child's call is in doubt`).not.toBe('delegated');
      const q = (again.result?.interrupts ?? []).find((i: any) => i.toolName === 'pay');
      expect.soft(q, `the child's question is visible on the parent's result: ${JSON.stringify(again.result)}`).toBeDefined();
      expect.soft(q?.delegatedTo?.agent, 'the question names the child').toBe('child');
      expect.soft(TERMINAL.has(String(parentOf(l1)?.status)), `the parent run is ${parentOf(l1)?.status}, not suspended (the approval control reads '${control.status}'): ${ids(l1)}`).toBe(false);
      expect.soft(parentOf(l1)?.status, 'the same suspension an approval-suspended parent has').toBe(control.status);
      const call = payInDoubt(l1);
      expect(call, `pendingWork.inDoubt lists the child's pay call: ${ids(l1)}`).toBeDefined();
      expect.soft(call!.runId, 'the call is the child run\'s').toBe(childOf(l1)?.runId);

      // The person answers. Then the same action that continues an approved parent: the caller's gnl.run, same runId.
      expect(await declare(d, call!, answer), 'the declaration was recorded').toBe(true);
      const redrive = await callParent(d, { crash: 'none' });
      expect(redrive.result?.ok, JSON.stringify(redrive.result) + redrive.stderr.slice(-300)).toBe(true);
      expect(redrive.result.text, 'the re-driven parent finishes').toBe('delegated');
      const done = await until(d, finished, 15_000);
      expect(finished(done), `parent and child both completed after the re-drive: ${ids(done)}`).toBe(true);
      expect(await effects(d), answer === 'done' ? 'it ran: no second effect' : 'it did not run: exactly one more effect (2 executions)').toBe(answer === 'done' ? 1 : 2);
    });
  }
});

describe.skipIf(!PG_BASE)('delegation: nobody calls — the executor of a second process takes over the dead run', () => {
  it('the parent is not completed while the question is open, and the question is discoverable', { timeout: 120_000 }, async () => {
    const control = await controlStatus();
    const d = db();
    await crashInTheChild(d);
    await startApp(d); // a healthy process with createGnl; nobody calls the parent

    // Positive signal first: the executor took the run over (the child's call is reported, the run is not executing).
    const l1 = await until(d, (l) => payInDoubt(l) !== undefined && !l.pending.running.some((r) => r.runId === RUN_ID || r.runId === childOf(l)?.runId) && parentOf(l)?.status !== 'running', 25_000);
    await sleep(3_000); // settle: any wrong ending has been written by now
    const l2 = await look(d);
    expect.soft(await effects(d), 'the executor must not run the child\'s pay again').toBe(1);
    expect.soft(TERMINAL.has(String(parentOf(l2)?.status)), `the parent run is ${parentOf(l2)?.status}, not suspended (the approval control reads '${control.status}'): ${ids(l2)}`).toBe(false);
    expect.soft(parentOf(l2)?.status, 'the same suspension an approval-suspended parent has').toBe(control.status);
    const call = payInDoubt(l2) ?? payInDoubt(l1);
    expect(call, `pendingWork.inDoubt lists the child's pay call: ${ids(l2)}`).toBeDefined();
    expect.soft(call!.runId, 'the call is the child run\'s').toBe(childOf(l2)?.runId);
  });
});

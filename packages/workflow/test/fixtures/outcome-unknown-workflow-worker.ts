// One process of a "workflow whose agent step meets an unknown outcome" scenario, on a real Postgres database.
//
//   mode 'run':  one `runResumable` of the workflow (the caller's call), write what it returned or threw, exit.
//                `crash: 'after'` dies by SIGKILL inside the agent's `pay` body, after its effect landed.
//   mode 'wake': a long-lived process of a deployed app: @gnldev/scheduler's workflow waker over the
//                suspended-run registry, resuming suspended runs (`wakeEvented`: approval-style suspends
//                have no time signal). Writes its pid to the ready file. Killed by exact pid.
//
//   argv[2]: JSON { db, mode, runId?, crash, confirm?, resume?, result?, ready?, intervalMs?, deadlineMs? }
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { PostgresStorage } from '../../../durable/dist/postgres-storage.js';
import { createWorkflowWaker } from '../../../scheduler/src/index.js';
import { buildWorkflow, CREATE_EFFECTS, WORKFLOW_RUN_ID } from './outcome-unknown-workflow-app.js';

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; mode: 'run' | 'wake'; runId?: string; crash: 'after' | 'none'; confirm?: boolean; suspendOnInterrupts?: boolean; maxSteps?: number;
  resume?: Record<string, unknown>; result?: string; ready?: string; intervalMs?: number; deadlineMs?: number;
};
armFixtureWatchdog(cfg.deadlineMs ?? 60_000);
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);
const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const wf = buildWorkflow({ pool, crash: () => cfg.crash, confirm: cfg.confirm === true, suspendOnInterrupts: cfg.suspendOnInterrupts === true });
const journal = storage.runs as any;

if (cfg.mode === 'wake') {
  const waker = createWorkflowWaker({
    journal,
    wakeEvented: true,
    intervalMs: cfg.intervalMs ?? 500,
    resume: async (runId) => wf.runResumable({}, { runId, journal }),
    onError: () => undefined,
  });
  waker.start();
  writeReady(cfg.ready!, String(process.pid));
  await new Promise(() => {}); // until the test kills this exact pid (the watchdog bounds it)
}

let out: Record<string, unknown>;
try {
  const r: any = await wf.runResumable({}, { runId: cfg.runId ?? WORKFLOW_RUN_ID, journal }, { ...(cfg.resume ? { resume: cfg.resume } : {}), ...(cfg.maxSteps !== undefined ? { maxSteps: cfg.maxSteps } : {}) });
  out = { ok: true, ...r, output: r.output };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result!, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

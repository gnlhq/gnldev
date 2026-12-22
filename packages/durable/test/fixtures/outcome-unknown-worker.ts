// One process of an "approved call whose process died" scenario: runs, approves or continues ONE run on
// a real Postgres database through one entry point, writes what the call returned to a result file and
// exits. When the scenario's tool body is told to crash, this process dies by SIGKILL inside the body.
//
//   argv[2]: JSON { db, runId, kind, entry: 'runDurable' | 'resumeRun' | 'createGnl', start?, approvals?, crash, recover?, idempotent?, result }
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { runDurable, resumeRun, createGnl, gnlTool } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { agentFor, CREATE_EFFECTS, type Crash, type Kind } from '../outcome-unknown/scenario.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; kind: Kind; entry: 'runDurable' | 'resumeRun' | 'createGnl';
  approvals?: Record<string, boolean>; crash: Crash; recover?: boolean; idempotent?: boolean; result: string;
  /** The first turn of the run (a resumeRun scenario starts its run with runDurable). */
  start?: boolean;
};
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const agent = agentFor(cfg.kind, { gnlTool: gnlTool as any, pool, crash: () => cfg.crash, recover: cfg.recover === true, idempotent: cfg.idempotent === true });
const approvals = cfg.approvals && Object.keys(cfg.approvals).length ? { approvals: cfg.approvals } : {};

let out: Record<string, unknown>;
try {
  let r: any;
  if (cfg.entry === 'createGnl') {
    const gnl: any = createGnl({ storage, agents: { pay: { model: agent.model, tools: agent.tools, maxSteps: 6, ...(agent.guard ? { guard: agent.guard } : {}) } } } as any);
    r = await gnl.run('pay', { runId: cfg.runId, prompt: 'pay order A-1', ...(agent.limits ? { limits: agent.limits } : {}), ...approvals });
  } else if (cfg.entry === 'resumeRun' && !cfg.start) {
    // The resumeRun path: the run was started by runDurable; every later turn (the approval, the takeover) is resumeRun.
    r = await resumeRun(cfg.runId, { journal: storage.runs, model: agent.model, tools: agent.tools, ...(agent.guard ? { guard: agent.guard } : {}), ...(agent.limits ? { limits: agent.limits } : {}), ...approvals } as any);
  } else {
    r = await runDurable({ runId: cfg.runId, journal: storage.runs, model: agent.model, tools: agent.tools, prompt: 'pay order A-1', ...(agent.guard ? { guard: agent.guard } : {}), ...(agent.limits ? { limits: agent.limits } : {}), ...approvals } as any);
  }
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName, needs: i.needs, reason: i.reason })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

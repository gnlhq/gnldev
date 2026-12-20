// One process of a "side-effecting tool that throws" scenario: runs or continues ONE run on a real Postgres
// database through one entry point, writes what the call returned to a result file and exits. The tool body
// lands its effect and throws (no process death) as told by `cfg.tool`.
//
//   argv[2]: JSON { db, runId, entry: 'runDurable' | 'resumeRun' | 'createGnl', start?, approvals?, tool: ThrowCfg, preset?, result }
import { helperPool } from '../../../../test/support/pg-admin.js';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { agentForThrow, CREATE_TABLES, type ThrowCfg } from './outcome-unknown-throw-scenario.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; entry: 'runDurable' | 'resumeRun' | 'createGnl'; start?: boolean;
  approvals?: Record<string, boolean>; tool: ThrowCfg; preset?: 'critical' | 'assistant' | 'headless'; result: string;
};
const pool = helperPool(cfg.db, 2);
for (const sql of CREATE_TABLES) await pool.query(sql);

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const agent = agentForThrow(cfg.tool, { gnlTool: D.gnlTool as any, pool, dbUrl: cfg.db, DidNotRun: (D as any).ToolDidNotRunError });
const approvals = cfg.approvals && Object.keys(cfg.approvals).length ? { approvals: cfg.approvals } : {};
const timeouts = cfg.tool.toolMs ? { timeouts: { toolMs: cfg.tool.toolMs } } : {};

let out: Record<string, unknown>;
try {
  let r: any;
  if (cfg.entry === 'createGnl') {
    const gnl: any = D.createGnl({ storage, ...(cfg.preset ? { preset: cfg.preset } : {}), agents: { pay: { model: agent.model, tools: agent.tools, maxSteps: 6, ...(agent.guard ? { guard: agent.guard } : {}) } } } as any);
    r = await gnl.run('pay', { runId: cfg.runId, prompt: 'pay order A-1', ...timeouts, ...approvals });
  } else if (cfg.entry === 'resumeRun' && !cfg.start) {
    r = await D.resumeRun(cfg.runId, { journal: storage.runs, model: agent.model, tools: agent.tools, ...(agent.guard ? { guard: agent.guard } : {}), ...timeouts, ...approvals } as any);
  } else {
    r = await D.runDurable({ runId: cfg.runId, journal: storage.runs, model: agent.model, tools: agent.tools, prompt: 'pay order A-1', ...(agent.guard ? { guard: agent.guard } : {}), ...timeouts, ...approvals } as any);
  }
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName, needs: i.needs })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

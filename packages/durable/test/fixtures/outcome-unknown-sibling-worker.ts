// One process of an "approval AND outcome question" scenario: runs or continues ONE run on a real Postgres
// database through one entry point, writes what the call returned (or the error it threw, with its detail)
// to a result file and exits. See outcome-unknown-sibling-scenario.ts.
//
//   argv[2]: JSON { db, runId, entry: 'runDurable' | 'resumeRun' | 'createGnl', start?, approvals?, cfg: SibCfg, result }
import { helperPool } from '../../../../test/support/pg-admin.js';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { agentForSibling, CREATE_SIB_TABLES, type SibCfg } from './outcome-unknown-sibling-scenario.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; entry: 'runDurable' | 'resumeRun' | 'createGnl'; start?: boolean;
  approvals?: Record<string, boolean>; cfg: SibCfg; result: string;
};
const pool = helperPool(cfg.db, 2);
for (const sql of CREATE_SIB_TABLES) await pool.query(sql);

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const agent = agentForSibling(cfg.cfg, { gnlTool: D.gnlTool as any, pool });
const approvals = cfg.approvals && Object.keys(cfg.approvals).length ? { approvals: cfg.approvals } : {};

let out: Record<string, unknown>;
try {
  let r: any;
  if (cfg.entry === 'createGnl') {
    const gnl: any = D.createGnl({ storage, agents: { sib: { model: agent.model, tools: agent.tools, maxSteps: 6 } } } as any);
    r = await gnl.run('sib', { runId: cfg.runId, prompt: 'pay and ship order A-1', ...approvals });
  } else if (cfg.entry === 'resumeRun' && !cfg.start) {
    r = await D.resumeRun(cfg.runId, { journal: storage.runs, model: agent.model, tools: agent.tools, ...approvals } as any);
  } else {
    r = await D.runDurable({ runId: cfg.runId, journal: storage.runs, model: agent.model, tools: agent.tools, prompt: 'pay and ship order A-1', ...approvals } as any);
  }
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName, needs: i.needs })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400), detail: e?.detail ? { key: e.detail.key, toolCallId: e.detail.toolCallId, toolName: e.detail.toolName } : undefined };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

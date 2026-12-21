// One process of a "parent delegating to a child" scenario (packages/durable/test/outcome-unknown/delegation-scenario.ts),
// on a real Postgres database.
//
//   mode 'call':  createGnl, one `gnl.run('parent', { runId, approvals })`, write what the call returned, exit.
//                 When `crash` is 'after' the process dies by SIGKILL inside the child's `pay` body.
//   mode 'serve': createGnl and stay alive — the process of a deployed app whose executor continues runs
//                 nobody calls. Writes `<pid>` to the ready file once the app is built. Killed by exact pid.
//
//   argv[2]: JSON { db, mode, runId?, crash, confirm?, approvals?, result?, ready? }
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { createGnl, gnlTool, STAFF } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { CREATE_EFFECTS, type Crash } from '../outcome-unknown/scenario.js';
import { delegationAgents, PARENT_ID } from '../outcome-unknown/delegation-scenario.js';

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; mode: 'call' | 'serve'; runId?: string; crash: Crash; confirm?: boolean;
  approvals?: Record<string, boolean>; result?: string; ready?: string; deadlineMs?: number;
};
armFixtureWatchdog(cfg.deadlineMs ?? 60_000);
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);
const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const gnl: any = createGnl({ storage, agents: delegationAgents({ gnlTool: gnlTool as any, pool, crash: () => cfg.crash, confirm: cfg.confirm === true }) } as any);

if (cfg.mode === 'serve') {
  writeReady(cfg.ready!, String(process.pid));
  await new Promise(() => {}); // until the test kills this exact pid (the watchdog bounds it)
}

const approvals = cfg.approvals && Object.keys(cfg.approvals).length ? { approvals: cfg.approvals } : {};
let out: Record<string, unknown>;
try {
  const r = await gnl.run(PARENT_ID, { runId: cfg.runId, prompt: 'pay order A-1', caller: STAFF, ...approvals });
  out = {
    ok: true, text: r?.text,
    interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName, delegatedTo: i.delegatedTo, reason: String(i.reason ?? '').slice(0, 200) })),
  };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result!, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

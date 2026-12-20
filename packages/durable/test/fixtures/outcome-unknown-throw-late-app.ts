// One long-lived application process of the R16 test: `createGnl` over a real Postgres, with the run executor
// and its sweep running as in a deployed app, and a run-level tool timeout (`timeouts.toolMs`).
// `pay` is a side-effecting tool whose body lands its effect, keeps going PAST the timeout, and then reports its
// OWN result (returns). One run (`late-1`) is begun at boot; `ready` is written once it is started.
//
//   argv[2]: JSON { db, ready, toolMs, finishAfterMs }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { createGnl, gnlTool } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scriptedThrowModel, CREATE_TABLES, EFFECTS_TABLE } from './outcome-unknown-throw-scenario.js';

armFixtureWatchdog(120_000);
const cfg = JSON.parse(process.argv[2]!) as { db: string; ready: string; toolMs: number; finishAfterMs: number };
const pool = helperPool(cfg.db, 1);
for (const sql of CREATE_TABLES) await pool.query(sql);
const storage: any = new PostgresStorage({ pool: helperPool(cfg.db, 4) });
storage.pool?.on?.('error', () => {});
await storage.init?.();

const pay = gnlTool(
  {
    description: 'Charges an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }),
    execute: async () => {
      await pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
      await new Promise((r) => setTimeout(r, cfg.finishAfterMs));
      return { paid: true };
    },
  } as any,
  { sideEffect: true } as any,
);
const gnl: any = createGnl({ storage, timeouts: { toolMs: cfg.toolMs }, agents: { pay: { model: scriptedThrowModel({ kind: 'none', fail: 'none' }), tools: { pay }, maxSteps: 6 } } } as any);
void gnl.run('pay', { runId: 'late-1', prompt: 'pay order A-1' }).catch(() => {});
setInterval(() => {}, 1 << 30);
writeReady(cfg.ready, `0 ${process.pid}`);

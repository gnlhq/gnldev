// One long-lived application process of the R16-in-an-organization test: like outcome-unknown-throw-late-app.ts
// (`createGnl` over a real Postgres, executor and sweep running, run-level `timeouts.toolMs`, a side-effecting
// `pay` whose body lands its effect, outlives the timeout, then returns its own result), but the run lives in
// an ORGANIZATION: the organization is registered on the store, the app is built the way a door builds an
// org instance (`scopeConfigToOrg`), and the run is begun with the organization's sealed caller.
//
//   argv[2]: JSON { db, ready, toolMs, finishAfterMs, org }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { createGnl, gnlTool, scopeConfigToOrg, sealRequestContext, registerOrganizationOnStore, toJournal } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scriptedThrowModel, CREATE_TABLES, EFFECTS_TABLE } from './outcome-unknown-throw-scenario.js';

armFixtureWatchdog(120_000);
const cfg = JSON.parse(process.argv[2]!) as { db: string; ready: string; toolMs: number; finishAfterMs: number; org: string };
const pool = helperPool(cfg.db, 1);
for (const sql of CREATE_TABLES) await pool.query(sql);
const storage: any = new PostgresStorage({ pool: helperPool(cfg.db, 4) });
storage.pool?.on?.('error', () => {});
await storage.init?.();
await registerOrganizationOnStore(toJournal(storage.runs), cfg.org);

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
const base: any = { storage, timeouts: { toolMs: cfg.toolMs }, agents: { pay: { model: scriptedThrowModel({ kind: 'none', fail: 'none' }), tools: { pay }, maxSteps: 6 } } };
const scoped = scopeConfigToOrg(base, cfg.org);
const gnl: any = createGnl(scoped.config as any);
const context = sealRequestContext({}, { orgId: cfg.org, resourceId: 'ayse' });
void gnl.run('pay', { runId: 'late-org-1', prompt: 'pay order A-1', context }).catch(() => {});
setInterval(() => {}, 1 << 30);
writeReady(cfg.ready, `0 ${process.pid}`);

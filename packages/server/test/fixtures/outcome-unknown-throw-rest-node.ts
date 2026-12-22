// One REST server process (`createRestApi` over a real Postgres) for the "side-effecting tool that throws"
// scenarios (ruling R12): an agent per question kind (none, confirm, approve, guard), each with the `pay`
// tool of packages/durable/test/fixtures/outcome-unknown-throw-scenario.ts, whose body lands its effect
// (an INSERT into a table with no unique constraint) and THEN throws. Nobody dies.
//
//   argv[2]: JSON { db, ready, sweepMs? }
import { serve } from '@hono/node-server';
import * as D from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createRestApi } from '../../src/index.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';
import { agentForThrow, THROW_KINDS, CREATE_TABLES } from '../../../durable/test/fixtures/outcome-unknown-throw-scenario.js';

armFixtureWatchdog(120_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; ready: string; sweepMs?: number };
const pool = helperPool(cfg.db, 2);
for (const sql of CREATE_TABLES) await pool.query(sql);

const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();

const agents: Record<string, any> = {};
for (const kind of THROW_KINDS) {
  const a = agentForThrow({ kind, fail: 'throw' }, { gnlTool: D.gnlTool as any, pool, dbUrl: cfg.db, DidNotRun: (D as any).ToolDidNotRunError });
  agents[kind] = { model: a.model, tools: a.tools, maxSteps: 6, ...(a.guard ? { guard: a.guard } : {}) };
}
const api: any = createRestApi(
  { storage, agents, detached: { sweepMs: cfg.sweepMs ?? 1000 } } as any,
  { allowOpenAccess: true, protectionsBanner: false } as any,
);
const server = serve({ fetch: api.fetch ?? api, port: 0, hostname: '127.0.0.1' }, (info) => {
  writeReady(cfg.ready, `${info.port} ${process.pid}`);
});
void server;

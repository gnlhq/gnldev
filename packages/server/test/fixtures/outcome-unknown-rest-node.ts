// One REST server process (`createRestApi` over a real Postgres) for the "approved call whose process
// died" scenarios: an agent per question kind (confirm, approve, guard, taint, duplicate), each with the
// `pay` tool of packages/durable/test/outcome-unknown/scenario.ts. With `crash` set, the process dies by
// SIGKILL of its own pid inside `pay`'s body.
//
//   argv[2]: JSON { db, ready, crash: 'after' | 'before' | 'none', recover?, sweepMs? }
import { serve } from '@hono/node-server';
import { gnlTool } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createRestApi } from '../../src/index.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';
import { agentFor, KINDS, CREATE_EFFECTS, type Crash } from '../../../durable/test/outcome-unknown/scenario.js';

armFixtureWatchdog(120_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; ready: string; crash: Crash; recover?: boolean; sweepMs?: number };
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);

const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();

const agents: Record<string, any> = {};
for (const kind of KINDS) {
  const a = agentFor(kind, { gnlTool: gnlTool as any, pool, crash: () => cfg.crash, recover: cfg.recover === true });
  agents[kind] = { model: a.model, tools: a.tools, maxSteps: 6, ...(a.guard ? { guard: a.guard } : {}) };
}
// The taint question is a run limit; on this door it is the server's (createRestApi's second argument).
// It changes nothing for the other agents: none of them reads untrusted content.
const api: any = createRestApi(
  { storage, agents, detached: { sweepMs: cfg.sweepMs ?? 1000 } } as any,
  { allowOpenAccess: true, protectionsBanner: false, limits: { taintedSideEffects: 'suspend' } } as any,
);
const server = serve({ fetch: api.fetch ?? api, port: 0, hostname: '127.0.0.1' }, (info) => {
  writeReady(cfg.ready, `${info.port} ${process.pid}`);
});
void server;

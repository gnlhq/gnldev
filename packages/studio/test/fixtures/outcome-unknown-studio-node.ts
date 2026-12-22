// One Studio server process (`createStudioApp` + `createStudioRunner` over `createGnl`, the `gnl dev`
// wiring) on a real Postgres, for the "approved call whose process died" scenarios: an agent per question
// kind (confirm, approve, guard, taint, duplicate), each with the `pay` tool of
// packages/durable/test/outcome-unknown/scenario.ts. With `crash` set, the process dies by SIGKILL of its
// own pid inside `pay`'s body.
//
//   argv[2]: JSON { db, ready, crash: 'after' | 'before' | 'none', recover? }
import { serve } from '@hono/node-server';
import { createGnl, gnlTool, toJournal } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createStudioApp, createStudioRunner } from '../../src/index.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';
import { agentFor, KINDS, CREATE_EFFECTS, type Crash } from '../../../durable/test/outcome-unknown/scenario.js';

armFixtureWatchdog(120_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; ready: string; crash: Crash; recover?: boolean };
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);

const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();

const agents: Record<string, any> = {};
const limitsOf: Record<string, Record<string, unknown> | undefined> = {};
for (const kind of KINDS) {
  const a = agentFor(kind, { gnlTool: gnlTool as any, pool, crash: () => cfg.crash, recover: cfg.recover === true });
  agents[kind] = { model: a.model, tools: a.tools, maxSteps: 6, ...(a.guard ? { guard: a.guard } : {}) };
  limitsOf[kind] = a.limits;
}
const config: any = { storage, agents };
const gnl: any = createGnl(config);
// The taint question is a run limit, and the playground route passes none: the host's runner adds it,
// as an application that wants the taint question on Studio runs does.
const withLimits = (name: string, opts: any) => (limitsOf[name] ? { ...opts, limits: { ...limitsOf[name], ...(opts?.limits ?? {}) } } : opts);
const hosted: any = new Proxy(gnl, {
  get(target, prop, recv) {
    if (prop === 'run') return (name: string, opts: any, ctx?: any) => target.run(name, withLimits(name, opts), ctx);
    if (prop === 'stream') return (name: string, opts: any, ctx?: any) => target.stream(name, withLimits(name, opts), ctx);
    const v = Reflect.get(target, prop, recv);
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
const app: any = createStudioApp({ allowOpenAccess: true, reader: toJournal(storage.runs), gnl: createStudioRunner(hosted, { ...config, journal: storage.runs }) } as any);
serve({ fetch: app.fetch ?? app, port: 0, hostname: '127.0.0.1' }, (info) => {
  writeReady(cfg.ready, `${info.port} ${process.pid}`);
});

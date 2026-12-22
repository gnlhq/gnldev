// One long-lived application process of the "a late result after a person answered 'it did not run'" test:
// `createGnl` over a real Postgres with the executor running and a run-level tool timeout (`timeouts.toolMs`).
// `pay` is side-effecting; EVERY execution of its body inserts a row in the effects table (no unique
// constraint) with its own number, and the FIRST execution then waits until the test writes the row
// `release-1` in the gate table (a store condition, not a timer) before it reports `{ paid: true, execution: 1 }`.
// Later executions return `{ paid: true, execution: n }` at once. One run (`late-gated-1`) is begun at boot.
//
//   argv[2]: JSON { db, ready, toolMs, noRun?, partition?, noLiveness? } — `noRun: true` starts the process with no run
//   of its own at boot (a second process of the same app, which only takes over what the first one parked).
//   `partition: <file>`: while that file exists every call this process makes on its store (journal and store
//   operations) fails — the process is cut off from the store; its body's own pool (the effects and gate tables)
//   stays reachable, the way the provider does. `noLiveness: true`: the store gives this process no process liveness
//   (the cut-off holder is then judged by its claim alone, as in a-holder-cut-off-from-the-store-worker.ts).
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { createGnl, gnlTool, inMemoryLiveness } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { hookCalls } from './hook-writes.js';
import { scopeOf } from '../../src/store-scope.js';
import { scriptedThrowModel, CREATE_TABLES, EFFECTS_TABLE } from './outcome-unknown-throw-scenario.js';

armFixtureWatchdog(120_000);
export const GATE_TABLE = 'late_gate';
const cfg = JSON.parse(process.argv[2]!) as { db: string; ready: string; toolMs: number; noRun?: boolean; partition?: string; noLiveness?: boolean };
const pool = helperPool(cfg.db, 2);
for (const sql of CREATE_TABLES) await pool.query(sql);
await pool.query(`CREATE TABLE IF NOT EXISTS ${GATE_TABLE} (name text PRIMARY KEY)`);
await pool.query(`CREATE TABLE IF NOT EXISTS late_executions (n int PRIMARY KEY, started timestamptz DEFAULT now(), returned text)`);
const storage: any = new PostgresStorage({ pool: helperPool(cfg.db, 4) });
storage.pool?.on?.('error', () => {});
await storage.init?.();
if (cfg.noLiveness) for (const o of [storage, storage.runs]) Object.defineProperty(o, 'processLiveness', { value: undefined, enumerable: false, configurable: true, writable: true });
if (cfg.partition) {
  await hookCalls(storage.runs, (_call, next) => (existsSync(cfg.partition!) ? Promise.reject(new Error('partition: store unreachable')) : next()), { scopeOf: async (g, w) => scopeOf(g, w) });
}

const pay = gnlTool(
  {
    description: 'Charges an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }),
    execute: async () => {
      const n = Number((await pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1) RETURNING id`, [process.pid])).rows[0].id);
      const execution = Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS_TABLE}`)).rows[0].n);
      await pool.query(`INSERT INTO late_executions (n) VALUES ($1)`, [execution]);
      if (execution === 1) {
        for (;;) {
          const g = await pool.query(`SELECT 1 FROM ${GATE_TABLE} WHERE name = 'release-1'`);
          if (g.rowCount) break;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      void n;
      await pool.query(`UPDATE late_executions SET returned = 'ok' WHERE n = $1`, [execution]);
      return { paid: true, execution };
    },
  } as any,
  { sideEffect: true } as any,
);
// noLiveness: the store gives this process none, so the app names the only answer left for a store this process alone vouches for
// (its own in-memory liveness): the run starts and executes, and no other process can see it alive.
const gnl: any = createGnl({ storage, ...(cfg.noLiveness ? { liveness: inMemoryLiveness() } : {}), timeouts: { toolMs: cfg.toolMs }, agents: { pay: { model: scriptedThrowModel({ kind: 'none', fail: 'none' }), tools: { pay }, maxSteps: 6 } } } as any);
if (!cfg.noRun) void gnl.run('pay', { runId: 'late-gated-1', prompt: 'pay order A-1' }).catch((e: unknown) => { console.error('late-gated: the run did not start:', e); });
setInterval(() => {}, 1 << 30);
writeReady(cfg.ready, `0 ${process.pid}`);

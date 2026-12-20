// One long-lived application process of the "a run parked on an outcome question costs nothing while it
// waits" test: `createGnl` over a real Postgres, with the run executor and its sweep running as in a
// deployed app, and `drainOnSignal` installed as a deployed app's entry point does.
//
//   argv[2]: JSON { db, ready, agent: 'plain' | 'approval', start?: number, crash?: 'after' | 'none',
//                   crashAt?: number }
//
// Agents (both: one side-effecting tool `pay`; its body INSERTs into a table with no unique constraint):
//   plain     the call runs at once; with `crash: 'after'` the body kills THIS process (SIGKILL of its own pid)
//             once the table holds `crashAt` rows (every body waits for that, so every run is killed mid-call).
//   approval  the call asks a person first (`confirm`): the run is suspended on an ordinary approval.
//
// `start: n` begins n runs (`parked-0` … `parked-n-1`) at boot, all at once. `ready` is written once they are
// all started (for `approval`: all suspended); a process told to crash never gets there.
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { z } from 'zod';
import { createGnl, gnlTool, drainOnSignal } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scriptedModel, CREATE_EFFECTS, EFFECTS_TABLE } from '../outcome-unknown/scenario.js';

armFixtureWatchdog(600_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; ready: string; agent: 'plain' | 'approval'; start?: number; crash?: 'after' | 'none'; crashAt?: number;
};
// The runner caps a spawned process at 8 connections (test/pg-connection-budget.setup.ts): this process holds
// the store's pool (4) + its liveness session + the store's boot-lock session + this effects pool (1) = 7.
const pool = helperPool(cfg.db, 1);
await pool.query(CREATE_EFFECTS);
const storage: any = new PostgresStorage({ pool: helperPool(cfg.db, 4) });
storage.pool?.on?.('error', () => {});
await storage.init?.();

const body = async () => {
  await pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
  if (cfg.crash === 'after') {
    // Every body waits here until all `crashAt` effects have landed, so no run finishes before the kill:
    // each of the runs is then killed mid-call, its effect landed and its record never written.
    for (;;) {
      const n = Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS_TABLE}`)).rows[0].n);
      if (n >= (cfg.crashAt ?? 1)) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return { paid: true };
};
const pay = (confirm: boolean) => gnlTool(
  { description: 'Charges an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: body } as any,
  { sideEffect: true, ...(confirm ? { confirm: true } : {}) } as any,
);
// 'confirm' is the scenario kind whose model makes the single call `pay` and then answers in text.
const agent = { model: scriptedModel('confirm'), tools: { pay: pay(cfg.agent === 'approval') }, maxSteps: 6 };
const gnl: any = createGnl({ storage, agents: { pay: agent } } as any);

// A deployed app's entry point: SIGTERM drains (the work in hand finishes, nothing new is taken) and exits.
drainOnSignal({ deadlineMs: 25_000, onDrained: async () => { await storage.close?.().catch(() => {}); await pool.end().catch(() => {}); } });

const n = cfg.start ?? 0;
if (n > 0) {
  const started = await Promise.allSettled(
    Array.from({ length: n }, (_, i) => gnl.run('pay', { runId: `parked-${i}`, prompt: 'pay order A-1' })),
  );
  const bad = started.filter((s) => s.status === 'rejected');
  if (bad.length) {
    process.stderr.write(`setup: ${bad.length} of ${n} runs did not start: ${String((bad[0] as PromiseRejectedResult).reason?.message ?? (bad[0] as PromiseRejectedResult).reason).slice(0, 400)}\n`);
    process.exit(2);
  }
}
// A deployed app stays up; nothing here may be the reason it does (the pools are).
setInterval(() => {}, 1 << 30);
writeReady(cfg.ready, `0 ${process.pid}`);

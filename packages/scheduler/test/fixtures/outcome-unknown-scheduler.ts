// One process of the scheduler scenarios in a-trigger-whose-run-waits-on-an-outcome-question-keeps-its-schedule.test.ts.
//
//   argv[2]: JSON { db, mode: 'schedule' | 'poll' | 'serve', tool: 'plain' | 'confirm', crash?: 'after',
//                   approve?: boolean, stopFile?: string, result }
//
// The trigger's runner runs an agent with `createGnl(...).run` (an agent runner, as the scheduler's README
// allows) and reports `suspended` when the run waits on a person: the one thing a runner must say for the
// scheduler to keep the trigger waiting. The tool `pay` lands its effect (an INSERT into a table with no
// unique constraint) and, in the `crash` process, kills the process by SIGKILL of its own pid right after.
// `tool: 'confirm'` is the control: `pay` asks a person first. `approve: true` is that person's yes.
//
// The clock is the store's (ruling S1): `poll` runs ONE poll; `serve` polls every 300 ms of real time until the stop file exists.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createGnl, gnlTool, type Storage } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createScheduler, scheduleWorkflow, listTriggers } from '../../src/index.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { scriptedModel, EFFECTS_TABLE, CREATE_EFFECTS } from '../../../durable/test/outcome-unknown/scenario.js';

// zod is @gnldev/durable's dependency, not this package's: resolved from there, like the engine that reads the schema.
const { z } = await import(pathToFileURL(createRequire(new URL('../../../durable/package.json', import.meta.url)).resolve('zod')).href);

armFixtureWatchdog(100_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; mode: 'schedule' | 'poll' | 'serve'; tool: 'plain' | 'confirm'; crash?: 'after'; approve?: boolean;
  stopFile?: string; result: string;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);
const storage = new PostgresStorage({ connectionString: cfg.db }) as unknown as Storage;
(storage as any).pool?.on?.('error', () => {});
await storage.init?.();

const pay = gnlTool({
  description: 'Charges an order.',
  inputSchema: z.object({ order: z.string(), amount: z.number() }),
  execute: async () => {
    await pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
    if (cfg.crash === 'after') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    return { paid: true };
  },
} as any, { sideEffect: true, ...(cfg.tool === 'confirm' ? { confirm: true } : {}) } as any);

const gnl: any = createGnl({ storage, agents: { payer: { model: scriptedModel('approve'), tools: { pay }, maxSteps: 6 } } } as any);
const runner = {
  runWorkflow: async (_name: string, _input: unknown, o: any) => {
    const r = await gnl.run('payer', { runId: o.runId, prompt: 'pay order A-1', caller: o.caller, ...(cfg.approve ? { approvals: { 'call-pay': true } } : {}) });
    return { runId: o.runId, ...((r.interrupts ?? []).length > 0 ? { suspended: true } : {}), output: r.text };
  },
};
const sched = () => createScheduler((storage as any).runs, runner as any, { pollMs: 300, owner: `s-${process.pid}`, retryMs: 500, lockTtlMs: 2000 });

const out: Record<string, unknown> = { mode: cfg.mode };
if (cfg.mode === 'schedule') {
  out.id = await scheduleWorkflow((storage as any).runs, { id: 'trg', name: 'fire', every: 600_000 });
} else if (cfg.mode === 'poll') {
  out.poll = await sched().poll();
} else {
  const s = sched();
  writeReady(cfg.result + '.ready', String(process.pid));
  for (;!(cfg.stopFile && existsSync(cfg.stopFile));) {
    try { await s.poll(); } catch { /* the next tick tries again */ }
    await sleep(300);
  }
}
out.triggers = await listTriggers((storage as any).runs);
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

// One process of the queue scenarios in a-job-whose-run-waits-on-an-outcome-question-is-parked.test.ts.
//
//   argv[2]: JSON { db, mode: 'enqueue' | 'crash' | 'serve' | 'redrive', tool: 'plain' | 'confirm', crash?: 'after',
//                   jobId?, approve?, ttlMs?, stopFile?, result }
//
// The handler is the one the queue's README describes: it starts the job's run with `ctx.run` and
// returns. The tool `pay` lands its effect (an INSERT into a table with no unique constraint) and, in
// the `crash` process, kills the process by SIGKILL of its own pid right after. `tool: 'confirm'` is the
// control: `pay` asks a person before it runs, so the run suspends instead.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { gnlTool, runDurable, staff, toJournal, type Storage } from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createWorker, enqueue } from '../../src/index.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { scriptedModel, EFFECTS_TABLE, CREATE_EFFECTS } from '../../../durable/test/outcome-unknown/scenario.js';

// zod is @gnldev/durable's dependency, not this package's: resolved from there, like the engine that reads the schema.
const { z } = await import(pathToFileURL(createRequire(new URL('../../../durable/package.json', import.meta.url)).resolve('zod')).href);

armFixtureWatchdog(100_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; mode: 'enqueue' | 'crash' | 'serve' | 'redrive'; tool: 'plain' | 'confirm'; crash?: 'after'; jobId?: string; approve?: boolean;
  ttlMs?: number; stopFile?: string; result: string;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pool = helperPool(cfg.db, 2);
await pool.query(CREATE_EFFECTS);
await pool.query('CREATE TABLE IF NOT EXISTS outcome_unknown_handler_calls (id bigserial PRIMARY KEY, pid int NOT NULL, outcome text)');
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

const handlers = {
  pay: async (_payload: unknown, ctx: any) => {
    const id = (await pool.query('INSERT INTO outcome_unknown_handler_calls (pid) VALUES ($1) RETURNING id', [process.pid])).rows[0].id;
    try {
      const r = await ctx.run({ model: scriptedModel('approve'), tools: { pay }, maxSteps: 6, prompt: 'pay order A-1' });
      await pool.query('UPDATE outcome_unknown_handler_calls SET outcome = $2 WHERE id = $1', [id, `returned:interrupts=${(r.interrupts ?? []).length}`]);
      return r;
    } catch (e: any) {
      await pool.query('UPDATE outcome_unknown_handler_calls SET outcome = $2 WHERE id = $1', [id, `threw:${e?.name}`]);
      throw e;
    }
  },
};

const out: Record<string, unknown> = { mode: cfg.mode };
if (cfg.mode === 'enqueue') {
  out.jobId = await enqueue((storage as any).work, 'pay', {}, {});
} else if (cfg.mode === 'redrive') {
  // The caller's re-drive of the job's run (what continues a run no worker drives): runDurable on the
  // job's own run id, with the person's yes when the run waits on an approval.
  const r: any = await runDurable({
    journal: toJournal((storage as any).runs), runId: `job:${cfg.jobId}`, caller: staff(), model: scriptedModel('approve'), tools: { pay }, maxSteps: 6, prompt: 'pay order A-1',
    ...(cfg.approve ? { approvals: { 'call-pay': true } } : {}),
  } as any);
  out.interrupts = (r.interrupts ?? []).length;
  out.text = r.text;
} else {
  const worker = createWorker(storage, handlers as any, { owner: `w-${process.pid}`, ttlMs: cfg.ttlMs ?? 3000, maxAttempts: 3, retryDelayMs: 0, pollMs: 100, backoff: false, onError: () => {} });
  if (cfg.mode === 'crash') {
    await worker.runOnce(); // dies inside the tool body
  } else {
    // A healthy worker doing what a worker does: poll until the test says stop (or the watchdog fires).
    worker.start();
    writeReady(cfg.result + '.ready', String(process.pid));
    while (!(cfg.stopFile && existsSync(cfg.stopFile))) await sleep(100);
    worker.stop();
  }
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

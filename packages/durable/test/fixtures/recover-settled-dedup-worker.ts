// One process of the "a call settled by recover() is seen by later duplicate checks" scenario: runs ONE
// run (or takes one over) on a real Postgres database, with a side-effecting tool `pay` that is declared
// for every dedup layer, writes what the run answered to a result file and exits. When told to crash, the
// process dies by SIGKILL of its own pid inside the body, right after the effect landed.
//
//   argv[2]: JSON { db, runId, threadId, resourceId, scenario: 'thread' | 'window', start, crash, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { runDurable, resumeRun, gnlTool, user } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; threadId: string; resourceId: string; scenario: 'thread' | 'window';
  start: boolean; crash: boolean; result: string;
};
export const EFFECTS = 'recover_settled_effects';
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, pid int NOT NULL)`);
const count = async () => Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS}`)).rows[0].n);

const embed = async (texts: string[]): Promise<number[][]> => texts.map((t) => {
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  const v = new Array(32).fill(0); v[h % 32] = 1; return v;
});

const body = async () => {
  await pool.query(`INSERT INTO ${EFFECTS} (pid) VALUES ($1)`, [process.pid]);
  if (cfg.crash) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  return { paid: true };
};
// The tool's own word about the world: the effect landed (a row exists) or it did not.
const recover = async () => ((await count()) > 0 ? { done: true as const, output: { paid: true, recovered: true } } : { done: false as const });
const toolOpts: Record<string, unknown> = { sideEffect: true, recover };
if (cfg.scenario === 'thread') toolOpts.semanticIdentity = { keys: ['ref'], amountFields: ['amount'] };
if (cfg.scenario === 'window') toolOpts.idempotencyWindow = 'cross-run';
const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: body } as any, toolOpts as any);
const limits: Record<string, unknown> = cfg.scenario === 'thread'
  ? { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed' } } }
  : { sideEffectDuplicates: { action: 'suspend' } };

const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: 'F-9', amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  const common = { journal: storage.runs, model, tools: { pay }, limits } as any;
  const r: any = cfg.start
    ? await runDurable({ ...common, runId: cfg.runId, prompt: 'pay F-9', threadId: cfg.threadId, resourceId: cfg.resourceId } as any)
    : await resumeRun(cfg.runId, { ...common, caller: user(cfg.resourceId) });
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, needs: i.needs, reason: i.reason })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

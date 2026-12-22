// One process of the "a call answered by a person is seen by later duplicate checks" scenario: runs ONE
// run (or takes one over) on a real Postgres database, with a side-effecting tool `pay` declared for the
// dedup layer under test, writes what the run answered to a result file and exits. When told to crash the
// process dies by SIGKILL of its own pid inside the body, right after the effect landed.
// (A copy of recover-settled-dedup-worker.ts with one layer per process and a configurable action and ref.)
//
//   argv[2]: JSON { db, runId, threadId, resourceId, layer, action, ref, start, crash, result }
//   layer: 'thread' (duplicate marker) | 'xid' (cross-channel id) | 'semantic' | 'window' (cross-run)
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { runDurable, resumeRun, gnlTool, user } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; threadId: string; resourceId: string; layer: 'thread' | 'xid' | 'semantic' | 'window';
  action: 'suspend' | 'skip'; ref: string; start: boolean; crash: boolean; result: string;
};
export const EFFECTS = 'person_answered_effects';
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, pid int NOT NULL)`);

// Every text is "the same" to this embedder: only the deterministic rules and the identity decide.
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));

const body = async () => {
  await pool.query(`INSERT INTO ${EFFECTS} (pid) VALUES ($1)`, [process.pid]);
  if (cfg.crash) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  return { paid: true };
};
const toolOpts: Record<string, unknown> = { sideEffect: true };
if (cfg.layer !== 'window') toolOpts.semanticIdentity = { keys: ['ref'], amountFields: ['amount'] };
if (cfg.layer === 'window') toolOpts.idempotencyWindow = 'cross-run';
const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: body } as any, toolOpts as any);
const dup: Record<string, unknown> = { action: cfg.action };
if (cfg.layer !== 'window') dup.scope = 'thread';
if (cfg.layer === 'semantic') dup.semantic = { embed, embedModelId: 'fake-embed', rules: true };
const limits = { sideEffectDuplicates: dup };

const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  const common = { journal: storage.runs, model, tools: { pay }, limits } as any;
  const r: any = cfg.start
    ? await runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: cfg.threadId, resourceId: cfg.resourceId } as any)
    : await resumeRun(cfg.runId, { ...common, caller: user(cfg.resourceId) });
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, needs: i.needs, reason: i.reason })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 600) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

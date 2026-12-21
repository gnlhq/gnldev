// One process of "the engine refusing an outcome-unknown call lists it at that moment" (K-1 round 8, AC7): runs or
// continues ONE run (`runDurable` with the same run id) on a real Postgres database, writes what the run returned (or
// threw) to `result`, and exits.
//
// The model calls `charge` (idempotent: true, engine-default maxRetries). Every execution of its body INSERTs a row
// into `ceiling_effects` and then — while `die` is set — SIGKILLs its own process (exact pid): every body is killed, up
// to the ceiling, so no attempt ever reports. The engine then refuses the call with the outcome-unknown error.
//
//   argv[2]: JSON { db, runId, die, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { runDurable, gnlTool } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(45_000);
const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; die: boolean; result: string };
const pool = helperPool(cfg.db, 2);
await pool.query('CREATE TABLE IF NOT EXISTS ceiling_effects (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)');

const charge = gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
  execute: async () => {
    await pool.query('INSERT INTO ceiling_effects (run_id, pid) VALUES ($1, $2)', [cfg.runId, process.pid]);
    if (cfg.die) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    return { charged: true };
  },
} as any, { idempotent: true } as any);
const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('charge', 'call-1', { order: 'o-1' }) : finalTextResult('done'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  const r: any = await runDurable({ runId: cfg.runId, journal: storage.runs as any, model, tools: { charge }, prompt: 'charge o-1' } as any);
  out = { ok: true, text: r?.text };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 500) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

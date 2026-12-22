// One process of the "an idempotent tool at its ceiling, killed before the model saw the last failure" scenario
// (ruling W7, K-1 round 6; Q6 point 5): runs or continues ONE run on a real Postgres database, writes what the run
// returned to a result file and exits. A reduced copy of an-idempotent-tool-attempts-worker.ts (not edited).
//
// The model calls `charge` (idempotent: true, engine-default maxRetries). EVERY execution of the body throws, after
// inserting a row (run id, idempotency key, pid) into a table with no unique constraint. With `kill`, the model's
// first call that holds a tool result kills its own process with SIGKILL (once across processes, counted by a flag
// row): the in-step attempts have ALL failed and the last failed attempt's record is written, but the step's
// result is not yet recorded (that model call is the one that would have received it). The model logs what it saw.
//
//   argv[2]: JSON { db, runId, kill, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(45_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; kill: boolean; result: string };
const pool = helperPool(cfg.db, 2);
for (const sql of [
  'CREATE TABLE IF NOT EXISTS ceiling_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, key text, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS ceiling_flags (name text PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS ceiling_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, seen text NOT NULL)',
]) await pool.query(sql);

/** First time only (across processes): the process dies here. */
const dieOnce = async (flag: string) => {
  const r = await pool.query('INSERT INTO ceiling_flags (name) VALUES ($1) ON CONFLICT DO NOTHING', [`${cfg.runId}:${flag}`]);
  if (r.rowCount === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
};

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'ceiling', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    if (results.length === 0) return { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) }], finishReason: fin('tool-calls'), usage, warnings: [] };
    if (cfg.kill) await dieOnce('next-step');
    const seen = JSON.stringify(results.map((r: any) => r.output));
    await pool.query('INSERT INTO ceiling_seen (run_id, pid, seen) VALUES ($1, $2, $3)', [cfg.runId, process.pid, seen]);
    return { content: [{ type: 'text', text: `saw ${seen}` }], finishReason: fin('stop'), usage, warnings: [] };
  },
};

const charge = D.gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
  execute: async (_input: { order: string }, options: any) => {
    await pool.query('INSERT INTO ceiling_execs (run_id, key, pid) VALUES ($1, $2, $3)', [cfg.runId, options?.idempotencyKey ?? null, process.pid]);
    throw new Error('charge failed: the provider refused');
  },
} as any, { idempotent: true } as any);

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  const r: any = await D.runDurable({ runId: cfg.runId, journal: storage.runs, model, tools: { charge }, prompt: 'charge order o-1' } as any);
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => i.toolCallId) };
} catch (e: any) {
  out = { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

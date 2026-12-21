// One process of the "an idempotent tool is retried inside its step" scenario (ruling Q6 point 4): runs or continues
// ONE run on a real Postgres database, writes what the run returned to a result file and exits.
//
// The model calls `charge` (idempotent: true, engine-default maxRetries). Every execution of the body INSERTs a row
// (run id, the idempotency key it was handed, its pid) into a table with no unique constraint, then:
//   - mode 'always-throw'        every execution throws;
//   - mode 'twice-then-succeed'  executions 1 and 2 throw, the 3rd and later succeed.
// With `die`, the SECOND execution (counted by rows, so it holds across processes) kills its own process with SIGKILL
// at its start, once: so attempt 1 failed, attempt 2 started and never reported. The model logs what it saw.
//
// Later additions (Q6 rulings V1, V3):
//   - mode 'once-then-succeed' (execution 1 throws, later ones succeed) and 'first-try' (every execution succeeds);
//   - `recover`: the tool also has recover(), which logs (retry_log, 'recover') AFTER it computed its answer and answers
//     'done' ({done:true, output:'recovered o-1'}), 'notdone', 'throw' (throws) or 'garbage' (an unreadable shape);
//   - `killAt`: 'recover' = the first recover() call kills its process (before logging), once; 'next-step' = the first
//     model call that holds a tool result kills its process (the body's result is recorded, the next step is not).
//   The model logs the head system text of every call that holds a result (the V1 note travels there).
//
//   argv[2]: JSON { db, runId, mode, die, recover?, killAt?, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(45_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; mode: 'always-throw' | 'twice-then-succeed' | 'once-then-succeed' | 'first-try'; die: boolean; recover?: 'done' | 'notdone' | 'throw' | 'garbage'; killAt?: 'recover' | 'next-step'; result: string };
const pool = helperPool(cfg.db, 2);
for (const sql of [
  'CREATE TABLE IF NOT EXISTS retry_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, key text, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS retry_flags (name text PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS retry_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, seen text NOT NULL, sys text NOT NULL DEFAULT \'\')',
  'CREATE TABLE IF NOT EXISTS retry_log (id bigserial PRIMARY KEY, run_id text NOT NULL, what text NOT NULL, key text, pid int NOT NULL)',
]) await pool.query(sql);

/** First time only (across processes): the process dies here. */
const dieOnce = async (flag: string) => {
  const r = await pool.query('INSERT INTO retry_flags (name) VALUES ($1) ON CONFLICT DO NOTHING', [`${cfg.runId}:${flag}`]);
  if (r.rowCount === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
};
const logOf = (what: string, key: unknown) => pool.query('INSERT INTO retry_log (run_id, what, key, pid) VALUES ($1, $2, $3, $4)', [cfg.runId, what, (key as string) ?? null, process.pid]);

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'retry-in-step', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    if (results.length === 0) return { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) }], finishReason: fin('tool-calls'), usage, warnings: [] };
    const seen = JSON.stringify(results.map((r: any) => r.output));
    if (cfg.killAt === 'next-step') await dieOnce('next-step');
    const sys = prompt.filter((m: any) => m.role === 'system').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    await pool.query('INSERT INTO retry_seen (run_id, pid, seen, sys) VALUES ($1, $2, $3, $4)', [cfg.runId, process.pid, seen, sys]);
    return { content: [{ type: 'text', text: `saw ${seen}` }], finishReason: fin('stop'), usage, warnings: [] };
  },
};

const charge = D.gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
  execute: async (_input: { order: string }, options: any) => {
    await pool.query('INSERT INTO retry_execs (run_id, key, pid) VALUES ($1, $2, $3)', [cfg.runId, options?.idempotencyKey ?? null, process.pid]);
    await logOf('body', options?.idempotencyKey);
    const n = Number((await pool.query('SELECT count(*)::int AS n FROM retry_execs WHERE run_id = $1', [cfg.runId])).rows[0].n);
    if (n === 2 && cfg.die) {
      const r = await pool.query('INSERT INTO retry_flags (name) VALUES ($1) ON CONFLICT DO NOTHING', [`${cfg.runId}:die-at-2`]);
      if (r.rowCount === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    }
    const failures = cfg.mode === 'twice-then-succeed' ? 2 : cfg.mode === 'once-then-succeed' ? 1 : cfg.mode === 'first-try' ? 0 : Infinity;
    if (n <= failures) throw new Error(`charge failed on execution ${n}`);
    return { charged: 'o-1' };
  },
} as any, {
  idempotent: true,
  ...(cfg.recover ? {
    recover: async (_input: unknown, ctx: any) => {
      if (cfg.killAt === 'recover') await dieOnce('recover');
      const key = ctx?.idempotencyKey;
      if (cfg.recover === 'throw') { await logOf('recover', key); throw new Error('recover failed'); }
      await logOf('recover', key);
      return cfg.recover === 'done' ? { done: true, output: 'recovered o-1' } : cfg.recover === 'notdone' ? { done: false } : ('banana' as any);
    },
  } : {}),
} as any);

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

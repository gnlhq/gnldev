// One process of the "an idempotent call at its ceiling beside a sibling that waits" scenario (ruling X1, K-1 round 6):
// runs or continues ONE run on a real Postgres database through one entry point, writes what it returned to a result
// file and exits.
//
// Step 1 of the model calls TWO tools at once: `charge` (idempotent: true, every execution throws, engine-default
// maxRetries 3) and `pay` (confirm: true, its body succeeds). The run therefore suspends on pay's approval after
// charge's three in-step attempts. The model's next call logs what it saw (the tool results in the prompt).
// With `kill`, the first model call that holds tool results kills its own process with SIGKILL (once across
// processes): both calls are settled and recorded, the step's result is not.
//
//   argv[2]: JSON { db, runId, entry: 'runDurable'|'resumeRun'|'createGnl', start?, approvals?, kill, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(45_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; entry: 'runDurable' | 'resumeRun' | 'createGnl'; start?: boolean; approvals?: Record<string, boolean>; kill: boolean; result: string };
const pool = helperPool(cfg.db, 2);
for (const sql of [
  'CREATE TABLE IF NOT EXISTS sib_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, tool text NOT NULL, key text, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sib_flags (name text PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS sib_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, seen text NOT NULL)',
]) await pool.query(sql);
const dieOnce = async (flag: string) => {
  const r = await pool.query('INSERT INTO sib_flags (name) VALUES ($1) ON CONFLICT DO NOTHING', [`${cfg.runId}:${flag}`]);
  if (r.rowCount === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
};

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'o-1' }) });
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'ceiling-sibling', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    if (results.length === 0) return { content: [call('call-charge', 'charge'), call('call-pay', 'pay')], finishReason: fin('tool-calls'), usage, warnings: [] };
    if (cfg.kill) await dieOnce('next-step');
    const seen = JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output])));
    await pool.query('INSERT INTO sib_seen (run_id, pid, seen) VALUES ($1, $2, $3)', [cfg.runId, process.pid, seen]);
    return { content: [{ type: 'text', text: `saw ${seen}` }], finishReason: fin('stop'), usage, warnings: [] };
  },
};
const mark = (tool: string, o: any) => pool.query('INSERT INTO sib_execs (run_id, tool, key, pid) VALUES ($1, $2, $3, $4)', [cfg.runId, tool, o?.idempotencyKey ?? null, process.pid]);
const tools = {
  charge: D.gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async (_i: any, o: any) => { await mark('charge', o); throw new Error('charge failed: the provider refused'); } } as any, { idempotent: true } as any),
  pay: D.gnlTool({ description: 'Pays.', inputSchema: z.object({ order: z.string() }), execute: async (_i: any, o: any) => { await mark('pay', o); return { paid: 'bank' }; } } as any, { sideEffect: true, confirm: true } as any),
};

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const approvals = cfg.approvals && Object.keys(cfg.approvals).length ? { approvals: cfg.approvals } : {};
let out: Record<string, unknown>;
try {
  let r: any;
  if (cfg.entry === 'createGnl') {
    const gnl: any = createGnlOf();
    r = await gnl.run('a', { runId: cfg.runId, prompt: 'charge and pay o-1', ...approvals });
  } else if (cfg.entry === 'resumeRun' && !cfg.start) {
    r = await (D as any).resumeRun(cfg.runId, { journal: storage.runs, model, tools, ...approvals });
  } else {
    r = await D.runDurable({ runId: cfg.runId, journal: storage.runs, model, tools, prompt: 'charge and pay o-1', ...approvals } as any);
  }
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => i.toolCallId) };
} catch (e: any) {
  out = { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 400) };
}
function createGnlOf(): any { return (D as any).createGnl({ storage, agents: { a: { model, tools, maxSteps: 6 } } }); }
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

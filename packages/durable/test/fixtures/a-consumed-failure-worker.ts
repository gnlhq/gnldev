// One process of the "a failure a later recorded step consumed is history" scenario (ruling R31): runs or
// continues ONE run on a real Postgres database, writes what the call returned to a result file and exits.
//
// Step 1: the model calls `payCard`, whose body fails on its FIRST execution only (counted by rows, so it holds
// across processes) and would charge the card on a second one. Step 2: the model, having seen the failure, pays
// by bank (`payBank`, side-effecting, succeeds) — and, when `stop` is 'suspend', asks for `ship` (`confirm`) in the
// same step, so the run suspends right after step 2 is recorded. When `stop` is 'kill', the process kills itself
// (SIGKILL of its own pid) in the model's NEXT call, i.e. after step 2 and payBank are recorded. When `stop` is
// 'kill-before-step-2', it kills itself inside the model's step-2 call, BEFORE step 2 is recorded (payCard's step
// is still the open one). Every model call logs what it saw for each tool, so a test can read every later step.
//
// `cls` — how payCard says it failed (for `idempotent` the body fails on EVERY attempt, so the engine's in-step retries
// all fail and the model receives the final error; the other classes fail on their FIRST execution only):
//   dnr        sideEffect: true, the body throws ToolDidNotRunError
//   recover    sideEffect: true, the body throws a plain Error before its effect, recover() answers "not done"
//   idempotent idempotent: true, the body throws a plain Error before its effect
//   readonly   sideEffect: false, the body throws a plain Error before its effect
//
//   argv[2]: JSON { db, runId, cls, stop, approvals?, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(45_000);

const CONSUMED_TABLES = [
  'CREATE TABLE IF NOT EXISTS consumed_effects (id bigserial PRIMARY KEY, run_id text NOT NULL, what text NOT NULL, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS consumed_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, results int NOT NULL, seen text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS consumed_flags (name text PRIMARY KEY)',
];

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; cls: 'dnr' | 'recover' | 'idempotent' | 'readonly'; stop: 'suspend' | 'kill' | 'kill-before-step-2';
  approvals?: Record<string, boolean>; result: string;
};
const pool = helperPool(cfg.db, 2);
for (const sql of CONSUMED_TABLES) await pool.query(sql);
const mark = (what: string) => pool.query('INSERT INTO consumed_effects (run_id, what, pid) VALUES ($1, $2, $3)', [cfg.runId, what, process.pid]);
const count = async (what: string) => Number((await pool.query('SELECT count(*)::int AS n FROM consumed_effects WHERE run_id = $1 AND what = $2', [cfg.runId, what])).rows[0].n);
/** First time only (across processes): the process dies here. */
const dieOnce = async (flag: string) => {
  const r = await pool.query('INSERT INTO consumed_flags (name) VALUES ($1) ON CONFLICT DO NOTHING', [`${cfg.runId}:${flag}`]);
  if (r.rowCount === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
};

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1' }) });
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'consumed-failure', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    const seen = JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output])));
    await pool.query('INSERT INTO consumed_seen (run_id, pid, results, seen) VALUES ($1, $2, $3, $4)', [cfg.runId, process.pid, results.length, seen]);
    if (results.length === 0) return { content: [call('call-card', 'payCard')], finishReason: fin('tool-calls'), usage, warnings: [] };
    if (results.length === 1) {
      if (cfg.stop === 'kill-before-step-2') await dieOnce('before-step-2');
      return { content: cfg.stop === 'suspend' ? [call('call-bank', 'payBank'), call('call-ship', 'ship')] : [call('call-bank', 'payBank')], finishReason: fin('tool-calls'), usage, warnings: [] };
    }
    if (cfg.stop === 'kill') await dieOnce('after-step-2');
    return { content: [{ type: 'text', text: `final; saw ${seen}` }], finishReason: fin('stop'), usage, warnings: [] };
  },
};

const DidNotRun = (D as any).ToolDidNotRunError as new (m: string) => Error;
const payCardBody = async () => {
  await mark('payCard-body');
  if (cfg.cls === 'idempotent' || (await count('payCard-body')) === 1) {
    if (cfg.cls === 'dnr') throw new DidNotRun('payCard did not run: the card network refused before charging');
    throw new Error('payCard failed before charging: the card network refused');
  }
  await mark('card-charged');
  return { paid: 'card' };
};
const cardOpts: Record<string, unknown> =
  cfg.cls === 'idempotent' ? { idempotent: true }
    : cfg.cls === 'readonly' ? { sideEffect: false }
      : { sideEffect: true, ...(cfg.cls === 'recover' ? { recover: async () => { await mark('payCard-recover'); return { done: false }; } } : {}) };
const tools = {
  payCard: D.gnlTool({ description: 'Pays by card.', inputSchema: z.object({ order: z.string() }), execute: payCardBody } as any, cardOpts as any),
  payBank: D.gnlTool({ description: 'Pays by bank.', inputSchema: z.object({ order: z.string() }), execute: async () => { await mark('bank-charged'); return { paid: 'bank' }; } } as any, { sideEffect: true } as any),
  ship: D.gnlTool({ description: 'Ships an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { await mark('shipped'); return { shipped: true }; } } as any, { sideEffect: true, confirm: true } as any),
};

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  const r: any = await D.runDurable({ runId: cfg.runId, journal: storage.runs, model, tools, prompt: 'pay order A-1', ...(cfg.approvals ? { approvals: cfg.approvals } : {}) } as any);
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => i.toolCallId) };
} catch (e: any) {
  out = { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

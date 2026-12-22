// One process of the "an interrupted attempt is in the stream" scenario (ruling Y4, K-1 round 6; X5). A copy of
// a-tool-attempt-event-per-recorded-attempt-worker.ts (that file is not edited) whose result reports, per `tool-attempt`
// event, also its position in the stream, its `interrupted` flag and the writing pid; the original header follows.
//
// One process of the "one tool-attempt event per recorded attempt" scenario (ruling X5): runs or continues ONE run
// through createGnl (the executor path: the run's event log is written) on a real Postgres database, and kills its own
// process (SIGKILL of its exact pid) at a named attempt boundary, once per run across processes.
//
// The model calls `charge` (idempotent: true, engine-default maxRetries) in step 1 and answers in text in step 2.
// Every body INSERTs a row into a table with no unique constraint; executions 1..`fails` throw (`fails: -1` = every
// execution throws).
//   killMode 'after-record'          the process dies right after the journal write of the FAILED record of attempt
//                                    `killN` resolved (the record is in the database; its event, written afterwards,
//                                    is not necessarily);
//   killMode 'after-success-record'  the same, after the SUCCEEDED record is written;
//   killMode 'body-start'            the process dies at the start of body number `killN` (counted by rows);
//   killMode 'none'                  never.
// When the run ends it writes what the event log and the call's record say.
//   argv[2]: JSON { db, runId, fails, killMode, killN, result }
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(45_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; fails: number; killMode: 'none' | 'after-record' | 'after-success-record' | 'body-start'; killN: number; result: string };
const pool = helperPool(cfg.db, 2);
for (const sql of [
  'CREATE TABLE IF NOT EXISTS attempt_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, key text, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS attempt_flags (name text PRIMARY KEY)',
]) await pool.query(sql);

/** First time only (across processes): the process dies here. */
const dieOnce = async (flag: string) => {
  const r = await pool.query('INSERT INTO attempt_flags (name) VALUES ($1) ON CONFLICT DO NOTHING', [`${cfg.runId}:${flag}`]);
  if (r.rowCount === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
};

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const gen = async ({ prompt }: any) => {
  const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
  if (results.length === 0) return { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) }], finishReason: fin('tool-calls'), usage, warnings: [] };
  return { content: [{ type: 'text', text: `saw ${JSON.stringify(results.map((r: any) => r.output))}` }], finishReason: fin('stop'), usage, warnings: [] };
};
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'attempt-events', supportedUrls: {},
  doGenerate: gen,
  doStream: async (o: any) => {
    const r = await gen(o);
    return {
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: 'stream-start', warnings: [] });
          for (const p of r.content as any[]) {
            if (p.type === 'text') { c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: p.text }); c.enqueue({ type: 'text-end', id: 't' }); } else c.enqueue(p);
          }
          c.enqueue({ type: 'finish', finishReason: r.finishReason, usage }); c.close();
        },
      }),
    };
  },
};

const charge = D.gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
  execute: async (_input: { order: string }, options: any) => {
    await pool.query('INSERT INTO attempt_execs (run_id, key, pid) VALUES ($1, $2, $3)', [cfg.runId, options?.idempotencyKey ?? null, process.pid]);
    const n = Number((await pool.query('SELECT count(*)::int AS n FROM attempt_execs WHERE run_id = $1', [cfg.runId])).rows[0].n);
    if (cfg.killMode === 'body-start' && n === cfg.killN) await dieOnce(`body-${n}`);
    if (cfg.fails < 0 || n <= cfg.fails) throw new Error(`charge failed on execution ${n}`);
    return { charged: 'o-1' };
  },
} as any, { idempotent: true } as any);

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
// Die after a matching journal write has resolved (the record is in the database).
const j: any = storage.runs;
for (const m of ['put', 'putIfAbsent', 'putIfMatch', 'applyBatch', 'claim']) {
  const orig = j[m];
  if (typeof orig !== 'function') continue;
  j[m] = async function (...args: any[]) {
    const r = await orig.apply(this, args);
    if (cfg.killMode === 'after-record' || cfg.killMode === 'after-success-record') {
      let s = ''; try { s = JSON.stringify(args); } catch { /* unserialisable */ }
      const plain = s.replace(/\\"/g, '"');
      if (cfg.killMode === 'after-record' && plain.includes('"status":"failed"') && plain.includes(`charge failed on execution ${cfg.killN}`)) await dieOnce(`record-${cfg.killN}`);
      if (cfg.killMode === 'after-success-record' && plain.includes('"status":"succeeded"') && plain.includes('charged')) await dieOnce('success-record');
    }
    return r;
  };
}

let out: Record<string, unknown>;
try {
  const gnl: any = D.createGnl({ storage, agents: { a: { model, tools: { charge }, maxSteps: 4 } } } as any);
  const r: any = await gnl.run('a', { runId: cfg.runId, prompt: 'charge o-1' });
  const events = await D.readRunEvents(storage.runs as any, cfg.runId, 0);
  const attempts = events.filter((e: any) => e.kind === 'tool-attempt').map((e: any) => ({ attempt: e.data.attempt, toolCallId: e.data.toolCallId, error: e.data.error?.message ?? null, interrupted: e.data.interrupted ?? null, keys: Object.keys(e.data), pid: e.data.pid ?? null }));
  // The call's final record: found by the id its events carry, else by the id the model boundary mints for `call-1`.
  let record: any;
  for (const id of [attempts[0]?.toolCallId, D.mintCallId('call-1', cfg.runId, 0, 0)]) {
    if (!id) continue;
    // A call's record is the store's (`tool_calls`): the run's entry of the call, read as the engine reads it.
    record = (await D.toJournal(storage.runs).readRun(cfg.runId)).find((e: { key: string }) => e.key === D.runKeys.tool(cfg.runId, id))?.value;
    if (record) break;
  }
  out = { ok: true, text: r?.text, attempts, record: record ? { status: record.status, attempts: record.attempts } : null, kinds: [...new Set(events.map((e: any) => e.kind))] };
  await gnl.close?.().catch(() => {});
} catch (e: any) {
  out = { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 400) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

// One process of the "killed between a call's dedup side records and its success record" scenario: runs ONE run (or
// continues one) on a real Postgres database, with a side-effecting tool `pay` declared for every dedup layer (thread
// duplicate marker, cross-channel id, semantic record — the config recover-settled-dedup-worker.ts uses). Once the
// tool's body has returned, every write is traced, and with `killAtSuccess` the call's success (the store's endCall with
// a `succeeded` ending) SIGKILLs this process (exact pid) before it is made: see the hook below.
//
// `pay` has an HONEST recover(): "done" when this run's effect row exists, "not done" otherwise; every time it is asked,
// one line `<runId>` is appended to `recoverLog`.
//
//   argv[2]: JSON { db, runId, threadId, resourceId, start, killAtSuccess, trace, recoverLog, result }
import { appendFileSync } from 'node:fs';
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { runDurable, resumeRun, gnlTool, user } from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { scopeOf } from '../../src/store-scope.js';
import { hookCalls, dieNow } from './hook-writes.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  db: string; runId: string; threadId: string; resourceId: string; start: boolean; killAtSuccess: boolean; trace: string; recoverLog: string; result: string;
};
export const EFFECTS = 'side_records_kill_effects';
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text, pid int NOT NULL)`);

const embed = async (texts: string[]): Promise<number[][]> => texts.map((t) => {
  let h = 0;
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
  const v = new Array(32).fill(0); v[h % 32] = 1; return v;
});

let bodyReturned = false;
const body = async () => {
  await pool.query(`INSERT INTO ${EFFECTS} (run_id, pid) VALUES ($1, $2)`, [cfg.runId, process.pid]);
  bodyReturned = true;
  return { paid: true };
};
const recover = async () => {
  appendFileSync(cfg.recoverLog, `${cfg.runId}\n`);
  const n = Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS} WHERE run_id = $1`, [cfg.runId])).rows[0].n);
  return n > 0 ? { done: true as const, output: { paid: true } } : { done: false as const };
};
const pay = gnlTool(
  { description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: body, recover } as any,
  { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as any,
);
const limits = { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed, embedModelId: 'fake-embed' } } };
const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: 'F-9', amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});

// After the body returned, every write — a journal write or a store operation that is not a read — is appended to
// `trace` (op, key, side, success), through the shared in-place hook (hook-writes.ts; a Proxy would have no store port).
// A call-mode call's success is ONE store operation, `toolCalls.endCall` with a `succeeded` ending, which lands the side
// rows the call holds in flight in the same transaction: with `killAtSuccess` the process dies right before it — the
// nearest real moment to "after its side records, before its success" (the side rows were claimed in flight before the
// body; the torn "side records done, success missing" state no longer exists).
const isSideKey = (k: string) => /^(xthr:|xid:|xrun:)/.test(k) || k.includes(':proc:dup-');
const isSideOp = (op: string) => /Side|Sem|Mark|xid/i.test(op);
const journal: any = storage.runs;
await hookCalls(journal, (call, next) => {
  if (!call.write || !bodyReturned) return next();
  const ending = (call.input as { ending?: { state?: string } } | undefined)?.ending;
  const success = call.source === 'store'
    ? call.name === 'toolCalls.endCall' && ending?.state === 'succeeded'
    : call.keys.some((k, i) => k.includes(':tool:') && (call.values[i] as { status?: string } | undefined)?.status === 'succeeded');
  const side = call.source === 'store' ? isSideOp(call.op) || (success && Array.isArray((call.input as { sides?: unknown[] }).sides) && (call.input as { sides: unknown[] }).sides.length > 0) : call.keys.some(isSideKey);
  appendFileSync(cfg.trace, JSON.stringify({ op: call.name, key: call.keys.join(','), side, success }) + '\n');
  if (cfg.killAtSuccess && success) return dieNow();
  return next();
}, { scopeOf });

let out: Record<string, unknown>;
try {
  const common = { journal, model, tools: { pay }, limits } as any;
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

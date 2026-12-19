// One process of the "an engine killed after its side records, before its success write" scenario: runs ONE run (or
// continues one) on a real Postgres database, with a side-effecting tool `pay` declared for the dedup layer under test
// (the config person-answered-dedup-worker.ts uses). The journal the engine writes through is wrapped: every writing
// method (put, putIfAbsent, putIfMatch, claim, applyBatch, incrBy, delete, deletePrefix) is observed. Once the tool's
// body has RETURNED, each further write is appended to `trace` (kind, keys, whether it is a side record — xthr: / xid: /
// xrun: / a run's proc:dup- — and whether it is the call's success record — a `:tool:` key written with status
// 'succeeded'), and `killAfterBody: k` kills this process with SIGKILL (exact pid) BEFORE the k-th such write reaches
// the store (0-based). Without it the run is normal and the trace is the engine's write order after the body.
// `crash: true` is the in-flight baseline instead: the process dies inside the body, right after the effect.
//
// `pay` has an HONEST recover(): it reads the effects table and says "done" when this run's effect is there, "not
// done" otherwise. Every time it is asked, one line `<runId>` is appended to `recoverLog`.
//
//   argv[2]: JSON { db, runId, threadId, resourceId, layer, action, ref, start, crash, killAfterBody?, trace, recoverLog, result }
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
  db: string; runId: string; threadId: string; resourceId: string; layer: 'thread' | 'xid' | 'semantic';
  action: 'suspend' | 'skip'; ref: string; start: boolean; crash: boolean; killAfterBody?: number; trace: string; recoverLog: string; result: string;
};
export const EFFECTS = 'engine_success_kill_effects';
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)`);

// Every text is "the same" to this embedder: only the deterministic rules and the identity decide.
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));

let bodyReturned = false;
const body = async () => {
  await pool.query(`INSERT INTO ${EFFECTS} (run_id, pid) VALUES ($1, $2)`, [cfg.runId, process.pid]);
  if (cfg.crash) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  bodyReturned = true;
  return { paid: true };
};
const recover = async () => {
  appendFileSync(cfg.recoverLog, `${cfg.runId}\n`);
  const n = Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS} WHERE run_id = $1`, [cfg.runId])).rows[0].n);
  return n > 0 ? { done: true as const, output: { paid: true } } : { done: false as const };
};
const toolOpts: Record<string, unknown> = { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } };
const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: body, recover } as any, toolOpts as any);
const dup: Record<string, unknown> = { action: cfg.action, scope: 'thread' };
if (cfg.layer === 'semantic') dup.semantic = { embed, embedModelId: 'fake-embed', rules: true };
const limits = { sideEffectDuplicates: dup };

const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  // The shared in-place hook (hook-writes.ts; a Proxy has no store port): after the body, every write — a journal write
  // or a store operation that is not a read — is traced; a call-mode call's success is `toolCalls.endCall` with a
  // `succeeded` ending, carrying its side rows in the same transaction. `killAfterBody: k` dies before the k-th of them.
  const isSideKey = (k: string) => /^(xthr:|xid:|xrun:)/.test(k) || k.includes(':proc:dup-');
  const journal: any = storage.runs;
  let after = 0;
  await hookCalls(journal, (call, next) => {
    if (!call.write || !bodyReturned) return next();
    const ending = (call.input as { ending?: { state?: string } } | undefined)?.ending;
    const success = call.source === 'store'
      ? call.name === 'toolCalls.endCall' && ending?.state === 'succeeded'
      : call.keys.some((k, i) => k.includes(':tool:') && (call.values[i] as { status?: string } | undefined)?.status === 'succeeded');
    const sides = (call.input as { sides?: unknown[] } | undefined)?.sides;
    const side = call.source === 'store' ? /Side|Sem|Mark/.test(call.op) || (success && Array.isArray(sides) && sides.length > 0) : call.keys.some(isSideKey);
    appendFileSync(cfg.trace, JSON.stringify({ kind: call.name, keys: call.keys, side, success }) + '\n');
    if (cfg.killAfterBody !== undefined && after === cfg.killAfterBody) return dieNow();
    after++;
    return next();
  }, { scopeOf });
  const common = { journal, model, tools: { pay }, limits } as any;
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

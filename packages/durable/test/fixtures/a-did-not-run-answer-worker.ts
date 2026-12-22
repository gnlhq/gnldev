// One process of the "a did-not-run answer to a consumed failure runs nothing" scenario (ruling T1, K-1 round 5):
// runs a sequence of operations on ONE run, in this process, on Postgres or SQLite, writes what each returned to a
// result file and exits. The file also runs on a 0.18.0 checkout (it uses only API that 0.18.0 has for op `run`),
// which is how the 0.18 journal fixtures were generated.
//
// Step 1: the model calls `payCard` (sideEffect: true), whose body fails on its FIRST execution only with a plain
// Error and would charge the card on a second one. Step 2 (the model has seen the error): it pays by bank
// (`payBank`) and asks for `ship` (`confirm: true`) in the same step, so the run suspends on ship's approval with
// step 2 recorded. Step 3: the final text names what the model saw. Effects and what every model call saw are
// appended to files (`effects`, `effects` + ".seen"), which works across processes and for both stores.
//
//   argv[2]: JSON { store: 'pg'|'sqlite', db?, file?, runId, effects, result,
//     ops: Array<'run'|'pending'|'approve-ship'|'answer-notdone'|'answer-done'> }
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as { store: 'pg' | 'sqlite'; db?: string; file?: string; runId: string; effects: string; result: string; ops: string[] };
const eff = (what: string) => appendFileSync(cfg.effects, `${what} ${process.pid}\n`);
const count = (what: string) => existsSync(cfg.effects) ? readFileSync(cfg.effects, 'utf8').split('\n').filter((l) => l.startsWith(`${what} `)).length : 0;

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1' }) });
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'did-not-run-answer', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    const seen = JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output])));
    appendFileSync(`${cfg.effects}.seen`, `${JSON.stringify({ pid: process.pid, results: results.length, seen })}\n`);
    if (results.length === 0) return { content: [call('call-card', 'payCard')], finishReason: fin('tool-calls'), usage, warnings: [] };
    if (results.length === 1) return { content: [call('call-bank', 'payBank'), call('call-ship', 'ship')], finishReason: fin('tool-calls'), usage, warnings: [] };
    return { content: [{ type: 'text', text: `final; saw ${seen}` }], finishReason: fin('stop'), usage, warnings: [] };
  },
};
const tools = {
  payCard: D.gnlTool({ description: 'Pays by card.', inputSchema: z.object({ order: z.string() }), execute: async () => {
    eff('payCard-body');
    if (count('payCard-body') === 1) throw new Error('payCard failed before charging: the card network refused');
    eff('card-charged');
    return { paid: 'card' };
  } } as any, { sideEffect: true } as any),
  payBank: D.gnlTool({ description: 'Pays by bank.', inputSchema: z.object({ order: z.string() }), execute: async () => { eff('bank-charged'); return { paid: 'bank' }; } } as any, { sideEffect: true } as any),
  ship: D.gnlTool({ description: 'Ships an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { eff('shipped'); return { shipped: true }; } } as any, { sideEffect: true, confirm: true } as any),
};

const storage: any = cfg.store === 'sqlite' ? new SqliteStorage(cfg.file!) : new PostgresStorage({ connectionString: cfg.db! });
storage.pool?.on?.('error', () => {});
await storage.init?.();
const journal = storage.runs;
let lastInterrupts: string[] = [];
async function runTurn(approvals?: Record<string, boolean>) {
  try {
    const r: any = await (D as any).runDurable({ runId: cfg.runId, journal, model, tools, prompt: 'pay for A-1 and ship it', maxSteps: 6, ...(approvals ? { approvals } : {}) });
    lastInterrupts = (r?.interrupts ?? []).map((i: any) => i.toolCallId);
    return { ok: true, text: r?.text, interrupts: lastInterrupts };
  } catch (e: any) { return { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 300) }; }
}
const log: any[] = [];
for (const op of cfg.ops) {
  let r: any;
  if (op === 'run') r = await runTurn();
  else if (op === 'approve-ship') {
    const p = await (D as any).pendingWork(journal);
    const shipId = [...lastInterrupts, ...p.awaitingApproval.map((a: any) => a.toolCallId)].find((x: string) => x?.startsWith('call-ship'));
    r = { ...(await runTurn(shipId ? { [shipId]: true } : {})), shipId };
  } else if (op === 'pending') {
    const p = await (D as any).pendingWork(journal);
    r = { inDoubt: p.inDoubt.map((c: any) => `${c.toolCallId}:${c.status}`), awaiting: p.awaitingApproval.map((a: any) => a.toolCallId), blocking: p.blocking };
  } else if (op === 'answer-notdone' || op === 'answer-done') {
    const p = await (D as any).pendingWork(journal);
    const item = p.inDoubt.find((c: any) => c.runId === cfg.runId);
    r = item ? { ok: await (op === 'answer-done' ? (D as any).declareInDoubtDone : (D as any).declareInDoubtNotDone)(journal, item, { by: 'ayse-t1' }), item: item.toolCallId } : { ok: false, none: true };
  }
  const status = await (D as any).listRunsArray(journal).then((rs: any[]) => rs.find((x) => x.runId === cfg.runId)?.status).catch((e: any) => `ERR ${e?.message}`);
  log.push({ op, r, status });
}
writeFileSync(cfg.result, JSON.stringify({ log }));
await storage.close?.().catch(() => {});
process.exit(0);

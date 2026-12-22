// One process of the "a late answer to a consumed failure produces no attempt note" scenario (ruling Y6, K-1 round 6).
// A copy of a-late-recover-answer-worker.ts (that file is not edited) with TWO changes: every model call also appends the
// text of its system messages (`sys`) to the `.seen` file, and op 'answer-done' answers payCard's outcome question "it ran"
// (declareInDoubtDone, by a person). The original header follows.
//
// One process of the "a late recover() answer to a consumed failure keeps the recorded error" scenario (ruling W4,
// K-1 round 6; U1 extended): continues ONE run on a real Postgres database restored from a 0.18.0 journal, writes
// what each operation returned to a result file and exits. A copy of a-did-not-run-answer-worker.ts (that file is
// not edited) with ONE change: `payCard` has a `recover()` hook, and `cfg.recover` says what it answers:
//   'done'     { done: true, output: { paid: 'card', via: 'recover' } }  (the late answer W4 is about)
//   'notdone'  { done: false }                                           (control)
// Every recover() call appends `payCard-recover` to the effects file, so a test counts how often it was asked.
//
// Step 1 (written by 0.18.0, restored by the test): `payCard` (sideEffect: true) threw a plain Error; step 2 (the
// model saw that error) paid by bank and asked for `ship` (confirm: true); the run waits on ship's approval. This
// process continues it: op 'approve-ship' approves ship; 'pending' reads pendingWork like `gnl pending`.
//
//   argv[2]: JSON { db, runId, effects, result, recover, ops: Array<'pending'|'approve-ship'> }
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; effects: string; result: string; recover: 'done' | 'notdone'; ops: string[] };
const eff = (what: string) => appendFileSync(cfg.effects, `${what} ${process.pid}\n`);
const count = (what: string) => existsSync(cfg.effects) ? readFileSync(cfg.effects, 'utf8').split('\n').filter((l) => l.startsWith(`${what} `)).length : 0;

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1' }) });
const model: any = {
  specificationVersion: 'v3', provider: 'scripted', modelId: 'late-recover-answer', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    const seen = JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output])));
    const sys = (prompt ?? []).filter((m: any) => m.role === 'system').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    appendFileSync(`${cfg.effects}.seen`, `${JSON.stringify({ pid: process.pid, results: results.length, seen, sys })}\n`);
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
  } } as any, { sideEffect: true, recover: async () => { eff('payCard-recover'); return cfg.recover === 'done' ? { done: true, output: { paid: 'card', via: 'recover' } } : { done: false }; } } as any),
  payBank: D.gnlTool({ description: 'Pays by bank.', inputSchema: z.object({ order: z.string() }), execute: async () => { eff('bank-charged'); return { paid: 'bank' }; } } as any, { sideEffect: true } as any),
  ship: D.gnlTool({ description: 'Ships an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { eff('shipped'); return { shipped: true }; } } as any, { sideEffect: true, confirm: true } as any),
};

const storage: any = new PostgresStorage({ connectionString: cfg.db });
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
  if (op === 'approve-ship') {
    const p = await (D as any).pendingWork(journal);
    const shipId = [...lastInterrupts, ...p.awaitingApproval.map((a: any) => a.toolCallId)].find((x: string) => x?.startsWith('call-ship'));
    r = { ...(await runTurn(shipId ? { [shipId]: true } : {})), shipId };
  } else if (op === 'answer-done') {
    const p = await (D as any).pendingWork(journal);
    const item = p.inDoubt.find((c: any) => c.runId === cfg.runId);
    r = item ? { ok: await (D as any).declareInDoubtDone(journal, item, { by: 'ayse-y146c' }), item: item.toolCallId } : { ok: false, none: true };
  } else if (op === 'pending') {
    const p = await (D as any).pendingWork(journal);
    r = { inDoubt: p.inDoubt.map((c: any) => `${c.toolCallId}:${c.status}`), awaiting: p.awaitingApproval.map((a: any) => a.toolCallId), blocking: p.blocking };
  }
  const status = await (D as any).listRunsArray(journal).then((rs: any[]) => rs.find((x) => x.runId === cfg.runId)?.status).catch((e: any) => `ERR ${e?.message}`);
  log.push({ op, r, status });
}
writeFileSync(cfg.result, JSON.stringify({ log }));
await storage.close?.().catch(() => {});
process.exit(0);

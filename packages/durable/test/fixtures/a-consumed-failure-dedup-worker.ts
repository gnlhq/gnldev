// One process of the "a consumed failure answered 'it did not run' lets a duplicate run" scenario (ruling Y1, second
// case, K-1 round 6): a copy of a-did-not-run-answer-worker.ts (that file is not edited) whose `payCard` is declared
// for a duplicate-detection layer, so its start writes the duplicate side records (thread marker, cross-channel id).
// It also has op 'dup': ANOTHER run (`dupRunId`, thread `dupThread`) issues the same work (`payCard` with the same
// order) and writes what it saw. The file uses only API that 0.18.0 has for op `run`, which is how the 0.18 journal
// fixture (a-consumed-failure-dedup-journal-018-pg.json) was generated.
//
// Step 1: `payCard` (sideEffect: true) throws on its FIRST execution only (a plain Error) and would charge the card on
// a later one. Step 2 (the model saw the error): it pays by bank and asks for `ship` (`confirm: true`), so the run
// suspends on ship's approval with step 2 recorded. The duplicate run's model calls `payCard` once, then answers with
// what it saw. Effects and what each model call saw are appended to files (`effects`, `effects` + ".seen").
//
//   argv[2]: JSON { db, runId, threadId, resourceId, action, effects, result, dupRunId?, dupThread?,
//     ops: Array<'run'|'pending'|'approve-ship'|'answer-notdone'|'dup'> }
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import * as D from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as { db: string; runId: string; threadId: string; resourceId: string; action: 'suspend' | 'skip'; effects: string; result: string; dupRunId?: string; dupThread?: string; ops: string[] };
const eff = (what: string) => appendFileSync(cfg.effects, `${what} ${process.pid}\n`);
const count = (what: string) => existsSync(cfg.effects) ? readFileSync(cfg.effects, 'utf8').split('\n').filter((l) => l.startsWith(`${what} `)).length : 0;

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1', amount: 50 }) });
const resultsOf = (prompt: any) => (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
const seenOf = (results: any[]) => JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output])));
const scripted = (id: string, script: (n: number, seen: string) => any[]): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: id, supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const results = resultsOf(prompt);
    const seen = seenOf(results);
    appendFileSync(`${cfg.effects}.seen`, `${JSON.stringify({ id, pid: process.pid, results: results.length, seen })}\n`);
    const content = script(results.length, seen);
    return { content, finishReason: fin(content.some((c) => c.type === 'tool-call') ? 'tool-calls' : 'stop'), usage, warnings: [] };
  },
});
const modelA = scripted('consumed-failure-dedup-a', (n, seen) => n === 0 ? [call('call-card', 'payCard')] : n === 1 ? [call('call-bank', 'payBank'), call('call-ship', 'ship')] : [{ type: 'text', text: `final; saw ${seen}` }]);
const modelB = scripted('consumed-failure-dedup-b', (n, seen) => n === 0 ? [call('call-dup', 'payCard')] : [{ type: 'text', text: `dup final; saw ${seen}` }]);

const tools = {
  payCard: D.gnlTool({ description: 'Pays by card.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: async () => {
    eff('payCard-body');
    if (count('payCard-body') === 1) throw new Error('payCard failed before charging: the card network refused');
    eff('card-charged');
    return { paid: 'card' };
  } } as any, { sideEffect: true, semanticIdentity: { keys: ['order'], amountFields: ['amount'] } } as any),
  payBank: D.gnlTool({ description: 'Pays by bank.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: async () => { eff('bank-charged'); return { paid: 'bank' }; } } as any, { sideEffect: true } as any),
  ship: D.gnlTool({ description: 'Ships an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: async () => { eff('shipped'); return { shipped: true }; } } as any, { sideEffect: true, confirm: true } as any),
};
const limits = { sideEffectDuplicates: { action: cfg.action, scope: 'thread' } };

const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
await storage.init?.();
const journal = storage.runs;
let lastInterrupts: string[] = [];
async function runTurn(approvals?: Record<string, boolean>) {
  try {
    const r: any = await (D as any).runDurable({ runId: cfg.runId, journal, model: modelA, tools, limits, threadId: cfg.threadId, resourceId: cfg.resourceId, prompt: 'pay for A-1 and ship it', maxSteps: 6, ...(approvals ? { approvals } : {}) });
    lastInterrupts = (r?.interrupts ?? []).map((i: any) => i.toolCallId);
    return { ok: true, text: r?.text, interrupts: lastInterrupts };
  } catch (e: any) { return { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 400) }; }
}
async function dupTurn() {
  try {
    const r: any = await (D as any).runDurable({ runId: cfg.dupRunId, journal, model: modelB, tools, limits, threadId: cfg.dupThread, resourceId: cfg.resourceId, prompt: 'pay for A-1', maxSteps: 4 });
    return { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ needs: i.needs, reason: i.reason })) };
  } catch (e: any) { return { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 400) }; }
}
const log: any[] = [];
for (const op of cfg.ops) {
  let r: any;
  if (op === 'run') r = await runTurn();
  else if (op === 'dup') r = await dupTurn();
  else if (op === 'approve-ship') {
    const p = await (D as any).pendingWork(journal);
    const shipId = [...lastInterrupts, ...p.awaitingApproval.map((a: any) => a.toolCallId)].find((x: string) => x?.startsWith('call-ship'));
    r = { ...(await runTurn(shipId ? { [shipId]: true } : {})), shipId };
  } else if (op === 'pending') {
    const p = await (D as any).pendingWork(journal);
    r = { inDoubt: p.inDoubt.map((c: any) => `${c.toolCallId}:${c.status}`), awaiting: p.awaitingApproval.map((a: any) => a.toolCallId), blocking: p.blocking };
  } else if (op === 'answer-notdone') {
    const p = await (D as any).pendingWork(journal);
    const item = p.inDoubt.find((c: any) => c.runId === cfg.runId);
    r = item ? { ok: await (D as any).declareInDoubtNotDone(journal, item, { by: 'ayse-y146c' }), item: item.toolCallId } : { ok: false, none: true };
  }
  const status = await (D as any).listRunsArray(journal).then((rs: any[]) => rs.find((x) => x.runId === cfg.runId)?.status).catch((e: any) => `ERR ${e?.message}`);
  log.push({ op, r, status });
}
writeFileSync(cfg.result, JSON.stringify({ log }));
await storage.close?.().catch(() => {});
process.exit(0);

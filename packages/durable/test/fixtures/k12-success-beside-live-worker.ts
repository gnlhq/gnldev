// K-12 K12-40: one process of the "a success lands beside a call that is running right now" scenario. The K12-28 order worker
// (k12-order-worker.ts) with four test seams, each off unless asked for:
//
//   noIdentity       the tool declares no `semanticIdentity`: the conversation's duplicate marker is the only witness (no
//                    cross-channel id record, no semantic record).
//   deadProcs        this process's view of the store's liveness answers "dead" for these liveness ids (every other id is asked
//                    of the store as usual). What a process sees of another after a partition: the other is alive, slow, and
//                    this one reads it as gone. Used to let B take a marker over from an A that is in fact still in its body.
//   takeoverLost     'dup' | 'xid': every compare-and-set by which THIS call would take the duplicate marker ('dup') or the
//                    cross-channel id ('xid') over from another call answers false — what a marker that another writer moves
//                    between every read and write looks like to the takeover loop (the K2-28 seam shape: putIfMatch → false).
//   trace            a file: a line per takeover / refused takeover, for the test's trail.
//   killBeforeDupClaim  this process is SIGKILLed at its first claim of the duplicate marker for its own call, before the
//                    write lands (K12-42): its call's record is the 'running' stamp of an attempt, and NO marker stands for it.
//   anonymous        the run is started and resumed with no caller and no `resourceId` (K12-43): the cross-channel id is
//                    never written or read (it is keyed by the user), so the semantic record is the only identity witness.
//
//   argv[2]: JSON {
//     store: 'sqlite' | 'pg' | 'mysql'; db; effects; result; runId; threadId; resourceId; ref
//     confirm?; start?: false; approvals?; channel?; policy?: 'block' | 'suspend-nosem'; dupTtlMs?
//     body: ok | hold | hold-pre | die-after-effect; holdReady/holdRelease ('hold': writes holdReady with this pid, waits for
//           holdRelease; 'hold-pre': the same, BEFORE the effect lands — K12-41)
//     amount?: the call's amount (default 50; K12-41 D1: the same business identity with another amount)
//     noIdentity?; deadProcs?: string[]; takeoverLost?: 'dup' | 'xid'; trace?; killBeforeDupClaim?; anonymous?
//   }
// The result file gets `{ ok, text, interrupts, stepErrors }` (`stepErrors`: every tool error the run handed to the model, as
// the step kept the error object: name, code, constructor), or `{ ok: false, name, code, cls, message }` for a thrown error;
// plus `toolErrors` (every failed `pay` record of this run) and `seenByModel` (the tool results the model was given).
import { appendFileSync, existsSync } from 'node:fs';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import { writeReady } from './write-ready.js';
import { runDurable, resumeRun, user, gnlTool } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(90_000);
const cfg = JSON.parse(process.argv[2]!) as {
  store: 'sqlite' | 'pg' | 'mysql'; db: string; effects: string; result: string; runId: string; threadId: string; resourceId: string; ref: string;
  channel?: string; policy?: 'block' | 'suspend-nosem'; dupTtlMs?: number; confirm?: boolean; start?: boolean; approvals?: Record<string, boolean>;
  body: 'ok' | 'hold' | 'hold-pre' | 'die-after-effect'; holdReady?: string; holdRelease?: string; amount?: number;
  noIdentity?: boolean; deadProcs?: string[]; takeoverLost?: 'dup' | 'xid'; trace?: string; killBeforeDupClaim?: boolean; anonymous?: boolean;
};
const waitForFile = async (p: string): Promise<void> => { while (!existsSync(p)) await new Promise((r) => setTimeout(r, 3)); };
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const tr = (s: string) => { if (cfg.trace) appendFileSync(cfg.trace, `${cfg.runId} ${s}\n`); };

const pay = gnlTool({
  description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
  execute: async () => {
    if (cfg.body === 'hold-pre') { writeReady(cfg.holdReady!, String(process.pid)); await waitForFile(cfg.holdRelease!); }
    appendFileSync(cfg.effects, `${cfg.runId} ${process.pid} ${Date.now()}\n`);
    if (cfg.body === 'die-after-effect') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    if (cfg.body === 'hold') { writeReady(cfg.holdReady!, String(process.pid)); await waitForFile(cfg.holdRelease!); }
    return { paid: true };
  },
} as any, { sideEffect: true, ...(cfg.noIdentity ? {} : { semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } }), ...(cfg.confirm ? { confirm: true } : {}) } as any);
const ttl = cfg.dupTtlMs !== undefined ? { ttlMs: cfg.dupTtlMs } : {};
const limits = cfg.policy === 'block' ? { sideEffectDuplicates: { action: 'block', scope: 'thread', ...ttl } }
  : cfg.policy === 'suspend-nosem' ? { sideEffectDuplicates: { action: 'suspend', scope: 'thread', ...ttl } }
  : { sideEffectDuplicates: { action: 'suspend', scope: 'thread', ...ttl, semantic: { embed, embedModelId: 'fake-embed', rules: true } } };
/** What the model was handed as the result of `pay` (a tool error reaches it as its message only). */
const seenByModel: unknown[] = [];
const model = createMockModel(async ({ prompt }: any) => {
  if (countToolResults(prompt) === 0) return toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: cfg.amount ?? 50 });
  for (const m of prompt ?? []) for (const p of (Array.isArray(m?.content) ? m.content : [])) if (p?.type === 'tool-result') seenByModel.push(p.output ?? p.result);
  return finalTextResult('paid');
});

const storage: any = cfg.store === 'sqlite' ? new SqliteStorage(cfg.db) : cfg.store === 'pg' ? new PostgresStorage({ connectionString: cfg.db }) : new MysqlStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});

if (cfg.deadProcs?.length) {
  // The store's own liveness (the one the engine binds on its first call), with this process's view of the listed ids.
  const l: any = await storage.processLiveness();
  const ask = l.isAlive.bind(l);
  l.isAlive = async (id: string) => (cfg.deadProcs!.includes(id) ? false : ask(id));
}
// A call-mode call's side records are the store's `call_claims` rows (B4 S2.2): the hooks sit on the store's own claim op,
// patched in place on this process's instance (a wrapped journal is refused by the store).
if (cfg.takeoverLost || cfg.killBeforeDupClaim) {
  const { scopeOf } = await import('../../src/store-scope.js');
  const tc: any = ((await scopeOf(storage.runs, 'test')) as any).store.toolCalls;
  const claim0 = tc.claimSide.bind(tc);
  tc.claimSide = async (i: any) => {
    if (cfg.killBeforeDupClaim && i.side?.kind === 'dup' && i.runId === cfg.runId && !i.over) { tr('killed before its marker claim'); process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    if (cfg.takeoverLost && i.side?.kind === cfg.takeoverLost && i.runId === cfg.runId && i.over && i.takeOver) { tr(`refused ${cfg.takeoverLost} takeover`); return { outcome: 'lost' }; }
    return claim0(i);
  };
}

/** Every failed `pay` record of this run: what a tool error became (the store's call row, read as the engine reads it). */
async function toolErrorsOf(): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  try {
    const { callRecordsOnStore } = await import('../store-side-rows.js');
    for (const rec of await callRecordsOnStore(storage.runs, cfg.runId)) {
      const e = rec?.error ?? rec?.output?.error ?? rec?.output?.__gnl_error;
      if (rec?.status === 'failed' || e) out.push({ status: rec?.status, name: e?.name, code: e?.code, message: String(e?.message ?? e ?? '').slice(0, 300), raw: JSON.stringify(rec).slice(0, 600) });
    }
  } catch { /* best effort */ }
  return out;
}

let out: Record<string, unknown>;
try {
  const common = { journal: storage.runs, model, tools: { pay }, limits, ...(cfg.channel ? { channel: cfg.channel } : {}), ...(cfg.approvals ? { approvals: cfg.approvals } : {}) };
  const r: any = cfg.start === false
    ? await resumeRun(cfg.runId, { ...common, ...(cfg.anonymous ? {} : { caller: user(cfg.resourceId) }) } as any)
    : await runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: cfg.threadId, ...(cfg.anonymous ? {} : { resourceId: cfg.resourceId }), ...(cfg.confirm && !cfg.anonymous ? { caller: user(cfg.resourceId) } : {}) } as any);
  // A tool error the run handed to the model as a result: the error object as the step kept it.
  const stepErrors = ((r?.steps ?? []) as any[]).flatMap((st) => ((st?.content ?? []) as any[]).filter((p) => p?.type === 'tool-error'))
    .map((p) => ({ name: p.error?.name, code: p.error?.code, cls: p.error?.constructor?.name, message: String(p.error?.message ?? p.error).slice(0, 400) }));
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, toolCallId: i.toolCallId, needs: i.needs, reason: i.reason })), stepErrors };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, cls: e?.constructor?.name, message: String(e?.message ?? e).slice(0, 600) };
}
out.toolErrors = await toolErrorsOf();
out.seenByModel = seenByModel;
writeReady(cfg.result, JSON.stringify(out));
try { await storage.close?.(); } catch { /* best effort */ }
process.exit(0);

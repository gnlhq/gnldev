// One process of the round-8 K-1 scenarios ("the call's own record is the truth; a side record is an index that names
// its call"): runs ONE run (or continues one) on a real Postgres database, with a side-effecting tool `pay` declared for
// the duplicate layers (the conversation marker `xthr:` and the cross-channel id `xid:`, as the T5/AA2 workers declare
// them), writes what the run returned to `result` and exits.
//
// `root` (optional) is the checkout whose @gnldev/durable source runs this process — the branch by default; a checkout
// of main @ 7cfef901 (0.18.0) when a test fixture captures what 0.18 leaves behind. Nothing else here depends on it.
//
// The body (`body`, per process):
//   'ok'           inserts one effect row, returns { paid: true };
//   'crash'        inserts one effect row, then SIGKILLs its own process (exact pid) — the in-flight baseline;
//   'did-not-run'  inserts nothing and throws ToolDidNotRunError (a plain failure: it did not run);
//   'throw'        inserts one effect row and throws (a side-effecting body that threw: outcome unknown);
//   'ok-no-effect' / 'crash-no-effect'  as 'ok' / 'crash' but the effect did NOT land (no row): an honest recover()
//                  then says "not done".
// After the body RETURNED, every write (a journal write or a store operation that is not a read) is appended to `trace`
// (kind, keys, side, success), and `killAfterBody: k` SIGKILLs this process BEFORE the k-th such write reaches the store
// (0-based) — the engine's write order after the body is the trace of a normal run. `killAtSuccess`: SIGKILL right
// before the call's success (a call-mode call's `toolCalls.endCall` with a `succeeded` ending, which lands its side rows
// in the same transaction: the nearest real moment to "after the side records, before the success").
// `recover: 'honest'` gives `pay` a recover() that reads the effects table (done iff this run's effect is there) and
// appends `<runId>` to `recoverLog` each time it is asked. Without it, `pay` has no recover().
// `killAtClaimAfterRecover`: once recover() has been asked in this process, SIGKILL before the first write to a call
// record (a `:tool:` key, or the store's `toolCalls.takeClaim`) — the next attempt's claim: what the engine ladder wrote after recover() said "not done" stays.
// `org`: the run goes through `withOrg(journal, org)` (an organization view); registration is the test's business.
// `maxRetries` / `idempotent` are not used here: `pay` is side-effecting with the engine defaults.
//
//   argv[2]: JSON { root?, db, runId, threadId, resourceId, action, ref, start, body, killAfterBody?, recover?,
//                   killAtSuccess?, recoverLog?, org?, trace?, result }
import { appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { hookCalls, dieNow } from './hook-writes.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(60_000);

const cfg = JSON.parse(process.argv[2]!) as {
  root?: string; db: string; runId: string; threadId: string; resourceId: string; action: string; ref: string;
  start: boolean; body: 'ok' | 'crash' | 'did-not-run' | 'throw' | 'ok-no-effect' | 'crash-no-effect'; killAfterBody?: number; killAtSuccess?: boolean; recover?: 'honest'; killAtClaimAfterRecover?: boolean;
  recoverLog?: string; org?: string; trace?: string; result: string;
};
const here = dirname(fileURLToPath(import.meta.url));
const root = cfg.root ?? join(here, '..', '..', '..', '..');
const src = (p: string) => import(pathToFileURL(join(root, 'packages', 'durable', 'src', p)).href);
const D: any = await src('index.ts');
const { PostgresStorage } = await src('postgres-storage.ts');
const O: any = await src('organization.ts');

export const EFFECTS = 'k1_t8_effects';
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)`);

let bodyReturned = false;
const execute = async () => {
  if (cfg.body === 'did-not-run') throw new D.ToolDidNotRunError('pay: the card network refused before charging');
  if (!cfg.body.endsWith('no-effect')) await pool.query(`INSERT INTO ${EFFECTS} (run_id, pid) VALUES ($1, $2)`, [cfg.runId, process.pid]);
  if (cfg.body === 'crash' || cfg.body === 'crash-no-effect') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  if (cfg.body === 'throw') throw new Error('pay: the gateway dropped the connection after charging');
  bodyReturned = true;
  return { paid: true };
};
let recoverAsked = false;
const recover = async () => {
  recoverAsked = true;
  if (cfg.recoverLog) appendFileSync(cfg.recoverLog, `${cfg.runId}\n`);
  const n = Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS} WHERE run_id = $1`, [cfg.runId])).rows[0].n);
  return n > 0 ? { done: true as const, output: { paid: true } } : { done: false as const };
};
const def: Record<string, unknown> = { description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute };
if (cfg.recover === 'honest') def.recover = recover;
const pay = D.gnlTool(def as any, { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } } as any);
const limits = { sideEffectDuplicates: { action: cfg.action, scope: 'thread' } };

const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
let out: Record<string, unknown>;
try {
  // The shared in-place hook (hook-writes.ts): a Proxy would have no store port, and a call-mode call's claim, side rows
  // and ending are store operations. A write is a journal write or a store operation that is not a read; a call-mode
  // call's success is `toolCalls.endCall` with a `succeeded` ending, which lands its side rows in the same transaction.
  const isSideKey = (k: string) => /(^|:)(xthr:|xid:|xrun:)/.test(k) || k.includes(':proc:dup-');
  const journal: any = storage.runs;
  let after = 0;
  let storeScope: ((g: unknown, w: string) => Promise<{ store: unknown }>) | undefined;
  try { storeScope = (await src('store-scope.ts')).scopeOf; } catch { /* a checkout with no store layer (0.18): the journal only */ }
  await hookCalls(journal, (call, next) => {
    if (!call.write) return next();
    const ending = (call.input as { ending?: { state?: string } } | undefined)?.ending;
    const success = call.source === 'store'
      ? call.name === 'toolCalls.endCall' && ending?.state === 'succeeded'
      : call.keys.some((k, i) => k.includes(':tool:') && (call.values[i] as { status?: string } | undefined)?.status === 'succeeded');
    const toCallRecord = call.source === 'store' ? call.name === 'toolCalls.takeClaim' : call.keys.some((k) => k.includes(':tool:'));
    if (cfg.killAtClaimAfterRecover && recoverAsked && toCallRecord) return dieNow();
    if (!bodyReturned) return next();
    const sides = (call.input as { sides?: unknown[] } | undefined)?.sides;
    const side = call.source === 'store' ? /Side|Sem|Mark/.test(call.op) || (success && Array.isArray(sides) && sides.length > 0) : call.keys.some(isSideKey);
    if (cfg.trace) appendFileSync(cfg.trace, JSON.stringify({ kind: call.name, keys: call.keys, side, success }) + '\n');
    if (cfg.killAfterBody !== undefined && after === cfg.killAfterBody) return dieNow();
    if (cfg.killAtSuccess && success) return dieNow();
    after++;
    return next();
  }, storeScope ? { scopeOf: storeScope } : {});
  const j = cfg.org ? O.withOrg(journal, cfg.org) : journal;
  const common = { journal: j, model, tools: { pay }, limits } as any;
  const r: any = cfg.start
    ? await D.runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: cfg.threadId, resourceId: cfg.resourceId })
    : await D.resumeRun(cfg.runId, { ...common, caller: D.user(cfg.resourceId) });
  out = {
    ok: true,
    text: r?.text,
    interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, toolCallId: i.toolCallId, needs: i.needs, outcome: i.outcome !== undefined, reason: i.reason })),
    toolOutputs: (r?.steps ?? []).flatMap((s: any) => (s.toolResults ?? []).map((t: any) => t.output ?? t.result)),
  };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 600) };
}
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

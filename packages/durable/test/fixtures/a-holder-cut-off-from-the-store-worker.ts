// One process of the round-10 K-1 scenarios (rulings AG1–AG5): runs ONE run (or continues one) on a real Postgres
// database with a tool `pay`, writes what the run returned to `result` and exits.
//
// `root` (optional): the checkout whose @gnldev/durable source runs this process — the branch by default; another
// checkout (main @ 7cfef901) when a cell measures what that version does.
//
// The tool, per `decl`:
//   'side'  sideEffect: true;     'none'  declares nothing (treated as side-effecting).
// per `layer`:
//   'none'    no duplicate layer;
//   'thread'  the conversation marker and the cross-channel id (semanticIdentity on `ref`, dup scope 'thread');
//   'window'  idempotencyWindow: 'cross-run'.
// `claimTtlMs`: the tool's claim TTL. `action`: sideEffectDuplicates action (thread layer).
// The body (`body`):
//   'ok'            waits `bodyMs`, THEN inserts its effect row (the effect lands late), returns { paid: true };
//   'crash'         inserts its effect row, then SIGKILLs its own process (exact pid);
//   'crash-before'  SIGKILLs its own process BEFORE any effect (nothing happened).
// `started`: a file written when the body starts. `partition`: while this file exists, EVERY call this process makes
// on its journal throws (a holder cut off from the store; the effects table is reached through another pool — the
// provider stays reachable). `noLiveness`: the journal hides `processLiveness` (a store without process liveness:
// claims are judged by their TTL alone). `events`: lines "<ms> <tag> <what>" appended (body start/effect, warnings).
// Every call on the journal is counted by method (`ops` in the result): the reads a duplicate check costs (AG5).
// `tombstonePolicy` (S0 ruling, K-7a): passed to `runDurable` as given; 'ignore' is the deliberate re-run of a swept id.
// `org`: the run goes through `withOrg(journal, org)`. `dieFile` (round 11): once this file exists, the process
// SIGKILLs itself (exact pid) — a holder that dies while the test watches. `traceFile` (round 12): every journal call
// appended as { prop, key, tcid, mark } (mark: the store's `toolCalls.concludeDead`; tcid: the call's provider id when the call names it).
// `renewBeforeToolGet: k` (round 12): just before the k-th read of this run's call row (`toolCalls.readCallOf` of a `call-…`), the holder's
// renewal is written through the store (`toolCalls.renewClaim` over the row as it stands: the holder's own epoch and hold) — the race
// "the holder renews between the engine's judgement and its mark", made exact.
//
//   argv[2]: JSON { root?, db, runId, threadId, resourceId, ref, start, decl, layer, action?, claimTtlMs?, body, bodyMs?,
//                   started?, partition?, noLiveness?, events?, tag?, t0?, org?, dieFile?, traceFile?, renewBeforeToolGet?, tombstonePolicy?, result }
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { hookCalls } from './hook-writes.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(90_000);

const cfg = JSON.parse(process.argv[2]!) as {
  root?: string; db: string; runId: string; threadId: string; resourceId: string; ref: string; start: boolean;
  decl: 'side' | 'none'; layer: 'none' | 'thread' | 'window'; action?: string; claimTtlMs?: number;
  body: 'ok' | 'crash' | 'crash-before'; bodyMs?: number; started?: string; partition?: string; noLiveness?: boolean;
  events?: string; tag?: string; t0?: number; org?: string; dieFile?: string; traceFile?: string; renewBeforeToolGet?: number; tombstonePolicy?: string; result: string;
};
const here = dirname(fileURLToPath(import.meta.url));
const root = cfg.root ?? join(here, '..', '..', '..', '..');
const src = (p: string) => import(pathToFileURL(join(root, 'packages', 'durable', 'src', p)).href);
const D: any = await src('index.ts');
const { PostgresStorage } = await src('postgres-storage.ts');
const O: any = await src('organization.ts');

export const EFFECTS = 'k1_t10_effects';
const pool = helperPool(cfg.db, 2);
await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, ref text, pid int NOT NULL)`);
const t0 = cfg.t0 ?? Date.now();
if (cfg.dieFile) setInterval(() => { if (existsSync(cfg.dieFile!)) process.kill(process.pid, 'SIGKILL'); }, 50).unref();
const ev = (s: string) => { if (cfg.events) appendFileSync(cfg.events, `${Date.now() - t0} ${cfg.tag ?? process.pid} ${s}\n`); };

const execute = async (input: { ref: string }) => {
  ev('body-start');
  if (cfg.started) writeFileSync(cfg.started, 'x');
  if (cfg.body === 'crash-before') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  if (cfg.body === 'ok' && cfg.bodyMs) await new Promise((r) => setTimeout(r, cfg.bodyMs));
  await pool.query(`INSERT INTO ${EFFECTS} (run_id, ref, pid) VALUES ($1, $2, $3)`, [cfg.runId, input.ref, process.pid]);
  ev('body-effect');
  if (cfg.body === 'crash') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  return { paid: true };
};
const opts: Record<string, unknown> = cfg.decl === 'side' ? { sideEffect: true } : {};
if (cfg.claimTtlMs) opts.claimTtlMs = cfg.claimTtlMs;
if (cfg.layer === 'thread') opts.semanticIdentity = { keys: ['ref'], amountFields: ['amount'] };
if (cfg.layer === 'window') opts.idempotencyWindow = 'cross-run';
const pay = D.gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute } as any, opts as any);
const limits = cfg.layer === 'thread' ? { sideEffectDuplicates: { action: cfg.action ?? 'suspend', scope: 'thread' } }
  : cfg.layer === 'window' ? { sideEffectDuplicates: { action: cfg.action ?? 'suspend' } } : undefined;
const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const real: any = storage.runs;
const ops: Record<string, number> = {};
let blocked = 0;
let toolGets = 0;
let storeScope: ((g: unknown, w: string) => Promise<{ store: unknown }>) | undefined;
try { storeScope = (await src('store-scope.ts')).scopeOf; } catch { /* a checkout with no store layer (0.18): the journal only */ }
// The shared in-place hook (hook-writes.ts; a Proxy has no store port): a partition cuts the journal AND the store's
// operations; every call is counted and traced by its name (`get`, `toolCalls.renewClaim`); the mark "concluded dead"
// is the journal's putIfMatch on a 0.18 checkout and the store's toolCalls.concludeDead here.
if (cfg.noLiveness) Object.defineProperty(real, 'processLiveness', { value: undefined, enumerable: false, configurable: true, writable: true });
let storeHooked: any;
storeHooked = await hookCalls(real, (call, next) => {
  const prop = call.name;
  if (cfg.partition && existsSync(cfg.partition)) { blocked++; if (blocked === 1) ev(`partition-first-blocked ${prop}`); return Promise.reject(new Error('partition: store unreachable')); }
  ops[prop] = (ops[prop] ?? 0) + 1;
  const mark = call.source === 'store' && call.name === 'toolCalls.concludeDead';
  const tcid = typeof call.input?.toolCallId === 'string' ? call.input.toolCallId : undefined;
  if (cfg.traceFile) appendFileSync(cfg.traceFile, `${JSON.stringify({ prop, key: call.keys[0], tcid, mark })}\n`);
  if (call.source === 'store' && call.name === 'toolCalls.readCallOf' && cfg.renewBeforeToolGet !== undefined && call.input?.runId === cfg.runId && tcid?.startsWith('call-') && ++toolGets === cfg.renewBeforeToolGet) {
    // The holder's renewal lands just before this read (what a holder renewing at that moment writes through the store: its own epoch and hold).
    return (async () => {
      const cur = await next() as any;
      if (cur && cur.state === 'running' && cur.holdId) {
        const { toolCallId: _t, ...scoped } = call.input as Record<string, unknown>;
        const out = await storeHooked.toolCalls.renewClaim({ ...scoped, holder: { callId: cur.callId, claimEpoch: cur.claimEpoch, holdId: cur.holdId, attempt: cur.attempt } });
        ev(`renewed-before-read ${out?.outcome}`);
      }
      return next();
    })();
  }
  return next();
}, storeScope ? { scopeOf: storeScope } : {});
const journal: any = real;
const warn = console.warn; console.warn = (...a: any[]) => { ev(`WARN ${a.map(String).join(' ').slice(0, 260)}`); };
let out: Record<string, unknown>;
try {
  const j = cfg.org ? O.withOrg(journal, cfg.org) : journal;
  const common = { journal: j, model, tools: { pay }, ...(limits ? { limits } : {}) } as any;
  const r: any = cfg.start
    ? await D.runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: cfg.threadId, resourceId: cfg.resourceId, ...(cfg.tombstonePolicy ? { tombstonePolicy: cfg.tombstonePolicy } : {}) })
    : await D.resumeRun(cfg.runId, { ...common, caller: D.user(cfg.resourceId) });
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, needs: i.needs, reason: i.reason })), toolOutputs: (r?.steps ?? []).flatMap((s: any) => (s.toolResults ?? []).map((t: any) => t.output ?? t.result)) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 600) };
}
out.blocked = blocked;
out.ops = ops;
ev(`end ${JSON.stringify({ ok: out.ok, name: out.name, message: String(out.message ?? '').slice(0, 200) })}`);
console.warn = warn;
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await pool.end().catch(() => {});
process.exit(0);

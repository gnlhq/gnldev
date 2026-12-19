// One process of the H1 mixed-version matrix (K-1, AL3): runs ONE run (or continues one) with a side-effecting tool
// `pay`, on the @gnldev/durable source of the checkout `root` (0.18 = main @ 7cfef901, an earlier tip, or the branch),
// writes what the run returned to `result` and exits. Only this file's own harness code is shared between versions; the
// engine, the store and the claim are the version's own.
//
//   decl          'side' (sideEffect: true) | 'none' (declares nothing);
//   claimTtlMs    the tool's claim TTL;
//   body          'ok': waits bodyMs, THEN inserts its effect row into `effDb` (reached directly: the provider stays
//                 reachable when the store is cut off), returns { paid: true };
//   bodyGate      instead of waiting bodyMs, the body waits until this file exists (the test writes it when the body may end,
//                 not a wall clock), at most bodyCapMs (default 90 s) so a hung cell still ends;
//   started       written when the body starts;
//   partition     while this file exists, every call on the journal throws (a holder cut off from its journal; its
//                 liveness session, if any, untouched);
//   noLiveness    the journal hides `processLiveness` (a store without process liveness);
//   dieFile       once this file exists the process SIGKILLs itself (exact pid);
//   killBeforeMark  SIGKILL just before a compare-and-set that writes the engine's `concludedDead` mark;
//   events        lines "<ms> <tag> <what>".
// `db` is the store's connection string (the test may route it through a TCP proxy it cuts: a real session loss).
//
//   argv[2]: JSON { root?, db, effDb, runId, start, decl, claimTtlMs, body, bodyMs?, started?, partition?, noLiveness?,
//                   dieFile?, killBeforeMark?, events?, tag?, t0?, result }
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { hookCalls } from './hook-writes.js';
import { armFixtureWatchdog } from './watchdog.js';
import { helperPool } from '../../../../test/support/pg-admin.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(110_000);
const cfg = JSON.parse(process.argv[2]!) as {
  root?: string; db: string; effDb: string; runId: string; start: boolean; decl: 'side' | 'none'; claimTtlMs: number;
  body: 'ok'; bodyMs?: number; bodyGate?: string; bodyCapMs?: number; started?: string; partition?: string; noLiveness?: boolean; dieFile?: string;
  killBeforeMark?: boolean; events?: string; tag?: string; t0?: number; result: string;
};
const here = dirname(fileURLToPath(import.meta.url));
const root = cfg.root ?? join(here, '..', '..', '..', '..');
const src = (p: string) => import(pathToFileURL(join(root, 'packages', 'durable', 'src', p)).href);
const D: any = await src('index.ts');
const { PostgresStorage } = await src('postgres-storage.ts');

const t0 = cfg.t0 ?? Date.now();
const ev = (s: string) => { if (cfg.events) appendFileSync(cfg.events, `${Date.now() - t0} ${cfg.tag ?? process.pid} ${s}\n`); };
const die = () => { ev('SIGKILL'); process.kill(process.pid, 'SIGKILL'); };
if (cfg.dieFile) setInterval(() => { if (existsSync(cfg.dieFile!)) die(); }, 50).unref();
const eff = helperPool(cfg.effDb, 2);
await eff.query('CREATE TABLE IF NOT EXISTS k1_h1_effects (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)');

const execute = async () => {
  ev('body-start');
  if (cfg.started) writeFileSync(cfg.started, 'x');
  if (cfg.bodyGate) {
    // The cap is below the 110 s watchdog and the 110 s process timeout of the test, far above a cell's ~25 s.
    const until = Date.now() + (cfg.bodyCapMs ?? 90_000);
    while (!existsSync(cfg.bodyGate) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  } else if (cfg.bodyMs) await new Promise((r) => setTimeout(r, cfg.bodyMs));
  await eff.query('INSERT INTO k1_h1_effects (run_id, pid) VALUES ($1, $2)', [cfg.runId, process.pid]);
  ev('body-effect');
  return { paid: true };
};
const opts: Record<string, unknown> = cfg.decl === 'side' ? { sideEffect: true } : {};
opts.claimTtlMs = cfg.claimTtlMs;
const pay = D.gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute } as any, opts as any);
const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: 'F-9', amount: 50 }) : finalTextResult('paid'));

const storage = new PostgresStorage({ connectionString: cfg.db });
(storage as any).pool?.on?.('error', () => {});
const real: any = storage.runs;
let storeScope: ((g: unknown, w: string) => Promise<{ store: unknown }>) | undefined;
try { storeScope = (await src('store-scope.ts')).scopeOf; } catch { /* a checkout with no store layer (0.18): the journal only */ }
// The shared in-place hook (hook-writes.ts; a Proxy has no store port): a partition cuts the journal AND the store; the
// mark "concluded dead" is the journal's putIfMatch on a 0.18 checkout and the store's toolCalls.concludeDead here.
if (cfg.noLiveness) Object.defineProperty(real, 'processLiveness', { value: undefined, enumerable: false, configurable: true, writable: true });
await hookCalls(real, (call, next) => {
  if (cfg.partition && existsSync(cfg.partition)) return Promise.reject(new Error('partition: store unreachable'));
  const marks = call.source === 'store' ? call.name === 'toolCalls.concludeDead' : call.op === 'putIfMatch' && (call.args[2] as { concludedDead?: unknown } | undefined)?.concludedDead !== undefined;
  if (cfg.killBeforeMark && marks) { die(); return new Promise(() => {}); }
  return next();
}, storeScope ? { scopeOf: storeScope } : {});
const journal: any = real;
const warn = console.warn; console.warn = (...a: any[]) => { ev(`WARN ${a.map(String).join(' ').slice(0, 220)}`); };
let out: Record<string, unknown>;
try {
  const common = { journal, model, tools: { pay } } as any;
  const r: any = cfg.start
    ? await D.runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: 'th-h1', resourceId: 'u-h1' })
    : await D.resumeRun(cfg.runId, { ...common, caller: D.user('u-h1') });
  out = { ok: true, text: r?.text };
} catch (e: any) {
  out = { ok: false, name: e?.name, message: String(e?.message ?? e).slice(0, 300) };
}
ev(`end ${JSON.stringify(out).slice(0, 200)}`);
console.warn = warn;
writeReady(cfg.result, JSON.stringify(out));
await storage.close?.().catch(() => {});
await eff.end().catch(() => {});
process.exit(0);

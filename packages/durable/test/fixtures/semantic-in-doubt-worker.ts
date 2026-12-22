// One process of the "a semantic repeat of an unfinished attempt is asked about" scenario: runs ONE run on a
// SQLite file or a real Postgres database, with a side-effecting tool `pay` declared for the semantic
// duplicate layer, writes what the run answered to a result file and exits. The tool's effect is a line
// appended to a file (synchronous: it is on disk before any SIGKILL that follows it).
//
//   argv[2]: JSON { store, db, runId, threadId, resourceId, ref, semantic, body, effects, holdReady?, holdRelease?, result,
//                   start?, approvals?, recover?, confirm? }
//   start:   false → continue the run (`resumeRun`, the caller its user) instead of starting it (default true)
//   approvals: the approvals map handed to the run (a person's answer to its question)
//   confirm: true → the tool asks its requester to confirm before it runs (a `confirm` tool); the run's caller is its user
//   noLiveness: true → the store has no process liveness (no stamp names a process; a holder cannot be judged alive or dead)
//   ttlMs:   the duplicate window's `ttlMs` (a record older than it is no duplicate)
//   go / goDelayMs / goReady: write the file `goReady` (the process is booted), wait for the file `go` (then `goDelayMs` ms) before
//            the run starts — two processes released together
//   twin:    { runId, toolCallId } — at this run's claim write (just before it is made) and at its body start, read the
//            twin's standing from the journal and append it to `log` (`claim` / `body` lines)
//   killOn:  { when: 'before' | 'after', op, input?, inputIncludes? } — SIGKILL this process's own pid at the first STORE operation
//            matching: `op` is its name (`toolCalls.endCall`, or `endCall`), `input` a subset its input must hold (nested objects
//            compared by the keys given, anything else by equality), `inputIncludes` a string its input's JSON must contain
//   pauseBefore: { op, input?, inputIncludes?, file } — before the first store operation matching (as `killOn`), write
//            `<file>.paused` and wait for the file `<file>`
//   failFinalSem: (no longer hooked: the journal's `put` no longer carries a semantic record; the final one rides in the call's
//            `toolCalls.endCall` side rows. No test sets it.)
//   threadWindow: true → the tool is keyed by its arguments in the thread (`idempotencyWindow: 'thread'`): no duplicate marker is
//            planned for it; with `noResource` (no resourceId, no caller: no cross-channel id either) its success plans the semantic
//            record alone
//   log:     a file the worker appends JSON lines to
//   recover: 'not-done' → the tool has a recover() that always answers "not done"
//   store:   'sqlite' (db is a file path) | 'pg' (db is a connection URL)
//   semantic: true → sideEffectDuplicates { action: 'suspend', scope: 'thread', semantic }; false → the same without `semantic`
//   body:
//     'ok'                  the effect lands, the call succeeds
//     'die-after-effect'    the effect lands, then the process SIGKILLs its own pid inside the body
//     'die-before-effect'   the process SIGKILLs its own pid inside the body before the effect
//     'throw-after-effect'  the effect lands, then the body throws a plain Error (no recover(), not idempotent)
//     'throw-did-not-run'   the body throws ToolDidNotRunError before the effect
//     'throw-recover-not-done' the body throws a plain Error before the effect; the tool's recover() says "not done"
//     'hold'                the effect lands, the body writes `holdReady`, then waits for the file `holdRelease`
//     'hold-did-not-run'    no effect: the body writes `holdReady`, waits for `holdRelease`, then throws ToolDidNotRunError
import { appendFileSync, existsSync } from 'node:fs';
import { z } from 'zod';
import { writeReady } from './write-ready.js';
import { armFixtureWatchdog } from './watchdog.js';
import { runDurable, resumeRun, user, gnlTool, ToolDidNotRunError } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { readCallStanding } from '../../src/call-standing.js';
import { hookCalls, dieNow, type HookedCall } from './hook-writes.js';
import { scopeOf } from '../../src/store-scope.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

armFixtureWatchdog(60_000);

/** A store operation by name and input (see the header); `op` is `domain.operation` or the bare operation. */
interface CallMatch { op: string; input?: Record<string, unknown>; inputIncludes?: string }
const holds = (have: unknown, want: unknown): boolean =>
  want !== null && typeof want === 'object' && !Array.isArray(want)
    ? have !== null && typeof have === 'object' && Object.entries(want as Record<string, unknown>).every(([k, v]) => holds((have as Record<string, unknown>)[k], v))
    : have === want;
const matches = (call: HookedCall, m: CallMatch): boolean =>
  call.source === 'store' && (call.name === m.op || call.op === m.op)
  && (m.input === undefined || holds(call.input, m.input))
  && (m.inputIncludes === undefined || JSON.stringify(call.input, (_k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(m.inputIncludes));

type Body = 'ok' | 'die-after-effect' | 'die-before-effect' | 'throw-after-effect' | 'throw-did-not-run' | 'throw-recover-not-done' | 'hold' | 'hold-did-not-run';
const cfg = JSON.parse(process.argv[2]!) as {
  store: 'sqlite' | 'pg'; db: string; runId: string; threadId: string; resourceId: string; ref: string;
  semantic: boolean; body: Body; effects: string; holdReady?: string; holdRelease?: string; result: string;
  start?: boolean; approvals?: Record<string, boolean>; recover?: 'not-done'; confirm?: boolean; noLiveness?: boolean;
  threadWindow?: boolean; noResource?: boolean; failFinalSem?: boolean; ttlMs?: number; go?: string; goReady?: string; goDelayMs?: number; twin?: { runId: string; toolCallId: string }; log?: string;
  killOn?: CallMatch & { when: 'before' | 'after' };
  pauseBefore?: CallMatch & { file: string; done?: boolean };
};
const log = (o: object) => { if (cfg.log) appendFileSync(cfg.log, JSON.stringify({ run: cfg.runId, pid: process.pid, t: Date.now(), ...o }) + '\n'); };
let journal: any;
const twinStanding = async (): Promise<string | undefined> => {
  if (!cfg.twin) return undefined;
  try { return (await readCallStanding(journal, cfg.twin as any)).standing; } catch (e: any) { return `err:${e?.message}`; }
};

// Every text is "the same" to this embedder: only the deterministic rules and the declared identity decide.
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));

const effect = () => appendFileSync(cfg.effects, `${cfg.runId} ${process.pid}\n`);
const die = async (): Promise<never> => { process.kill(process.pid, 'SIGKILL'); return await new Promise<never>(() => {}); };
const waitForFile = async (path: string): Promise<void> => { while (!existsSync(path)) await new Promise((r) => setTimeout(r, 5)); };

const body = async () => {
  if (cfg.twin) log({ ev: 'body', twin: await twinStanding() });
  switch (cfg.body) {
    case 'die-before-effect': return await die();
    case 'throw-did-not-run': throw new ToolDidNotRunError('the provider refused the request before charging');
    case 'throw-recover-not-done': throw new Error('connection reset');
    case 'hold-did-not-run': writeReady(cfg.holdReady!, String(process.pid)); await waitForFile(cfg.holdRelease!); throw new ToolDidNotRunError('the provider refused the request before charging');
    default: break;
  }
  effect();
  if (cfg.body === 'die-after-effect') return await die();
  if (cfg.body === 'throw-after-effect') throw new Error('connection reset after the charge');
  if (cfg.body === 'hold') { writeReady(cfg.holdReady!, String(process.pid)); await waitForFile(cfg.holdRelease!); }
  return { paid: true };
};
const toolOpts: Record<string, unknown> = { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] } };
if (cfg.confirm) toolOpts.confirm = true;
if (cfg.threadWindow) toolOpts.idempotencyWindow = 'thread';
if (cfg.body === 'throw-recover-not-done' || cfg.recover === 'not-done') toolOpts.recover = async () => ({ done: false as const });
const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }), execute: body } as any, toolOpts as any);
const dup: Record<string, unknown> = { action: 'suspend', scope: 'thread', ...(cfg.ttlMs ? { ttlMs: cfg.ttlMs } : {}) };
if (cfg.semantic) dup.semantic = { embed, embedModelId: 'fake-embed', rules: true };
const limits = { sideEffectDuplicates: dup };

const model = createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${cfg.runId}`, { ref: cfg.ref, amount: 50 }) : finalTextResult('paid'));

const storage: any = cfg.store === 'sqlite' ? new SqliteStorage(cfg.db) : new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
if (cfg.noLiveness) { storage.processLiveness = undefined; Object.defineProperty(storage.runs, 'processLiveness', { value: undefined, enumerable: false, configurable: true }); }
journal = storage.runs;
let j: any = journal;
if (cfg.twin || cfg.killOn || cfg.pauseBefore) {
  // The shared in-place hook (hook-writes.ts; a Proxy has no store port) on the store's operations, which are what the engine
  // writes through: at this run's claim (`toolCalls.takeClaim`) the twin's standing is read first; an operation may pause or
  // kill this process (exact pid, its own).
  let seen = false;
  await hookCalls(journal, (call, next) => {
    if (call.source !== 'store') return next();
    return (async () => {
      if (cfg.twin && !seen && call.name === 'toolCalls.takeClaim' && call.input?.runId === cfg.runId) { seen = true; log({ ev: 'claim', op: call.op, twin: await twinStanding() }); }
      const pb = cfg.pauseBefore;
      if (pb && !pb.done && matches(call, pb)) { pb.done = true; writeReady(pb.file + '.paused', '1'); await waitForFile(pb.file); }
      const ko = cfg.killOn;
      const hit = ko && matches(call, ko);
      if (hit && ko.when === 'before') return dieNow();
      const res = await next();
      if (hit && ko.when === 'after') return dieNow();
      return res;
    })();
  }, { scopeOf });
}
let out: Record<string, unknown>;
try {
  if (cfg.go) { if (cfg.goReady) writeReady(cfg.goReady, '1'); await waitForFile(cfg.go); if (cfg.goDelayMs) await new Promise((r) => setTimeout(r, cfg.goDelayMs)); }
  const common = { journal: j, model, tools: { pay }, limits, ...(cfg.approvals ? { approvals: cfg.approvals } : {}) };
  const r: any = cfg.start === false
    ? await resumeRun(cfg.runId, { ...common, ...(cfg.noResource ? {} : { caller: user(cfg.resourceId) }) } as any)
    : await runDurable({ ...common, runId: cfg.runId, prompt: 'pay', threadId: cfg.threadId, ...(cfg.noResource ? {} : { resourceId: cfg.resourceId }), ...(cfg.confirm ? { caller: user(cfg.resourceId) } : {}) } as any);
  out = { ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolCallId: i.toolCallId, toolName: i.toolName, needs: i.needs, reason: i.reason })) };
} catch (e: any) {
  out = { ok: false, name: e?.name, code: e?.code, message: String(e?.message ?? e).slice(0, 600) };
}
writeReady(cfg.result, JSON.stringify(out));
try { await storage.close?.(); } catch { /* best effort */ }
process.exit(0);

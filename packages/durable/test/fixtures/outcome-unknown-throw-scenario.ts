// The scenario behind the "a side-effecting tool that throws is asked about, not retried" tests (ruling R12):
// R13 audit: every tool built here declares itself explicitly (sideEffect: true, plus confirm/approve on the tool for those kinds; idempotent: true alone; or sideEffect: false); only `undeclared: true` declares nothing.
// one tool, `pay`, whose body lands its effect in a table with NO unique constraint and THEN throws (no
// process death), behind each of the ways gnl asks before a call runs (none, tool `confirm`, tool `approve`,
// a guard's `require-approval`). The body can also be told to throw something that is not an Error, to
// throw the typed "did not run" error, to never answer while an outside system lands the effect later (a
// tool-level timeout), or to be a tool of another shape (no side effect, idempotent, with a recover()).
//
// Shared by every process the tests start (the bare worker, the REST server). The durable module is passed
// in, not imported: the worker runs @gnldev/durable's sources, the REST door the build its own sources use,
// and a tool must come from the same copy as the engine that runs it.
//
// PROPOSED SURFACE (R12 point 3b, accepted as A9): the typed "did not run" error is `ToolDidNotRunError`,
// exported from `@gnldev/durable`, a class extending Error, `new ToolDidNotRunError(message)`. The body of the
// "did-not-run" failure throws THAT class and nothing else: while it is not exported the body throws a
// plain error saying so and the sibling test (which asserts the export first) fails.
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EFFECTS_TABLE, CREATE_EFFECTS } from '../outcome-unknown/scenario.js';

export { EFFECTS_TABLE, CREATE_EFFECTS };
export const KEYS_TABLE = 'outcome_unknown_throw_keys';
export const OTHERS_TABLE = 'outcome_unknown_throw_others';
/** R22: a call log with ONE serial, so the ORDER of recover() / body / model calls across processes can be asserted. Only written when `cfg.callLog` is set. */
export const CALLS_TABLE = 'outcome_unknown_throw_calls';
export const CREATE_TABLES = [
  CREATE_EFFECTS,
  `CREATE TABLE IF NOT EXISTS ${CALLS_TABLE} (id bigserial PRIMARY KEY, kind text NOT NULL, detail text, pid int NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${KEYS_TABLE} (id bigserial PRIMARY KEY, key text, pid int NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${OTHERS_TABLE} (id bigserial PRIMARY KEY, name text NOT NULL)`,
];

export type ThrowKind = 'none' | 'confirm' | 'approve' | 'guard';
export const THROW_KINDS: readonly ThrowKind[] = ['none', 'confirm', 'approve', 'guard'];

export type Fail =
  | 'none'
  | 'throw' // after the effect: an Error
  | 'throw-string' // after the effect: `throw 'boom'`
  | 'throw-undefined' // after the effect: `throw undefined`
  | 'throw-object' // after the effect: a rejected promise carrying a plain object
  | 'did-not-run' // BEFORE any effect: the typed "did not run" error
  | 'timeout' // the effect lands later, from outside, and the body never answers
  | 'crash' // after the effect the body kills its own process (SIGKILL): the crash path
  // R22 (additive): BEFORE any effect, the FIRST execution throws an Error ("a connection cut before delivery"); later executions land the effect.
  | 'throw-before'
  // R22 (additive): the FIRST execution throws ToolDidNotRunError before any effect; later executions land the effect.
  | 'did-not-run-first';

export interface ThrowCfg {
  kind: ThrowKind;
  fail: Fail;
  /** How many executions of the body fail (counted by rows in the effects table, so it holds across processes). Default 1. */
  failTimes?: number;
  /** Default true. */
  sideEffect?: boolean;
  /** R13: the tool declares NOTHING: no `sideEffect`, no `idempotent`, no confirm/approve (kind is 'none'). */
  undeclared?: boolean;
  /** The model issues the SAME call (same arguments) again, under a new call id, after the first one's result. */
  repeat?: boolean;
  idempotent?: boolean;
  recover?: 'none' | 'done' | 'notdone' | 'throw';
  /** The model sends input that fails the tool's schema. */
  badInput?: boolean;
  /** The model issues `pay` and two other side-effecting calls in ONE step. */
  parallel?: boolean;
  /** `timeouts.toolMs` of the run (the `timeout` failure needs it). */
  toolMs?: number;
  /** R22: log every recover() call, every body execution and every model step that saw a tool result into CALLS_TABLE (kinds 'recover' / 'body' / 'model'). */
  callLog?: boolean;
  /**
   * R22: the model step that follows a tool result SIGKILLs its own process before answering — on its first such
   * call ('once', counted in CALLS_TABLE so it holds across processes) or on every one ('always'). The run therefore
   * does NOT finish after the failure: the next process continues it and meets the failed call again. Needs `callLog`.
   */
  modelCrash?: 'once' | 'always';
}

const here = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
const TSX_LOADER = join(dirname(require_.resolve('tsx/package.json')), 'dist', 'loader.mjs');
const LANDER = join(here, 'outcome-unknown-throw-lander.ts');

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

/** The calls of the model's one tool step. */
export function stepOf(cfg: ThrowCfg): Array<{ id: string; name: string; input: unknown }> {
  const pay = { id: 'call-pay', name: 'pay', input: cfg.badInput ? { order: 'A-1', amount: 'twenty' } : { order: 'A-1', amount: 20 } };
  return cfg.parallel
    ? [pay, { id: 'call-a', name: 'noteA', input: { note: 'a' } }, { id: 'call-b', name: 'noteB', input: { note: 'b' } }]
    : [pay];
}

/**
 * A scripted model: one step of tool calls, then a text answer that echoes what the tools returned to it
 * (`saw: <outputs as JSON>`), so a test can read what reached the model.
 */
export function scriptedThrowModel(cfg: ThrowCfg, pool?: ThrowDeps['pool']): any {
  const turn = (prompt: any[]) => {
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    if (cfg.repeat && results.length === 1) {
      return { content: [{ type: 'tool-call', toolCallId: 'call-pay-2', toolName: 'pay', input: JSON.stringify(stepOf(cfg)[0]!.input) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' } };
    }
    if (results.length === 0) {
      return {
        content: stepOf(cfg).map((c) => ({ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) })),
        finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
      };
    }
    return { content: [{ type: 'text', text: `saw: ${JSON.stringify(results.map((r: any) => r.output))}` }], finishReason: { unified: 'stop', raw: 'stop' } };
  };
  // R22: a model step that follows a tool result logs what the tool returned to it and may kill its own process.
  const beforeAnswer = async (prompt: any[]) => {
    if (!cfg.callLog || !pool) return;
    const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
    if (results.length === 0) return;
    await pool.query(`INSERT INTO ${CALLS_TABLE} (kind, detail, pid) VALUES ('model', $1, $2)`, [JSON.stringify(results.map((r: any) => r.output)), process.pid]);
    if (!cfg.modelCrash) return;
    const n = Number((await pool.query(`SELECT count(*)::int AS n FROM ${CALLS_TABLE} WHERE kind = 'model'`)).rows[0].n);
    if (cfg.modelCrash === 'always' || n === 1) { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
  };
  return {
    specificationVersion: 'v3', provider: 'scripted', modelId: `outcome-unknown-throw-${cfg.kind}`, supportedUrls: {},
    doGenerate: async ({ prompt }: any) => { await beforeAnswer(prompt); return { ...turn(prompt), usage, warnings: [] }; },
    doStream: async ({ prompt }: any) => {
      await beforeAnswer(prompt);
      const t = turn(prompt);
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            for (const part of t.content as any[]) {
              if (part.type === 'tool-call') c.enqueue(part);
              else { c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: part.text }); c.enqueue({ type: 'text-end', id: 't' }); }
            }
            c.enqueue({ type: 'finish', finishReason: t.finishReason, usage });
            c.close();
          },
        }),
      };
    },
  };
}

export interface ThrowDeps {
  gnlTool: (t: any, opts: any) => any;
  pool: { query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> };
  /** The database url, for the process that lands a late effect. */
  dbUrl: string;
  /** `ToolDidNotRunError` from the same copy of @gnldev/durable, when it exports one. */
  DidNotRun?: new (message: string) => Error;
}


export interface AgentParts {
  model: any;
  tools: Record<string, any>;
  guard?: (call: { toolName: string }) => Promise<{ action: 'allow' } | { action: 'require-approval'; reason: string }>;
}

export function agentForThrow(cfg: ThrowCfg, d: ThrowDeps): AgentParts {
  const count = async (table: string) => Number((await d.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
  const failTimes = cfg.failTimes ?? 1;
  const DidNotRun = d.DidNotRun;
  const logCall = async (kind: 'recover' | 'body') => { if (cfg.callLog) await d.pool.query(`INSERT INTO ${CALLS_TABLE} (kind, pid) VALUES ($1, $2)`, [kind, process.pid]); };
  const body = async (_input: unknown, options: any) => {
    await logCall('body');
    await d.pool.query(`INSERT INTO ${KEYS_TABLE} (key, pid) VALUES ($1, $2)`, [options?.idempotencyKey ?? null, process.pid]);
    if (cfg.fail === 'did-not-run') throw DidNotRun ? new DidNotRun('pay did not run: the order service refused the request before charging') : new Error('@gnldev/durable does not export ToolDidNotRunError');
    if (cfg.fail === 'throw-before' && (await count(KEYS_TABLE)) === 1) throw new Error('boom before effect');
    if (cfg.fail === 'did-not-run-first' && (await count(KEYS_TABLE)) === 1) throw DidNotRun ? new DidNotRun('pay did not run: first attempt refused before charging') : new Error('@gnldev/durable does not export ToolDidNotRunError');
    if (cfg.fail === 'timeout' && (await count(KEYS_TABLE)) === 1) {
      // The request leaves, the answer never comes back to this process; an outside system lands the effect later.
      const child = spawn(process.execPath, ['--import', TSX_LOADER, LANDER, JSON.stringify({ db: d.dbUrl, afterMs: 1500 })], { stdio: 'ignore', detached: true, env: process.env });
      child.unref();
      await new Promise(() => {});
    }
    await d.pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
    if (cfg.fail === 'crash') { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); }
    const n = await count(EFFECTS_TABLE);
    if (n <= failTimes) {
      if (cfg.fail === 'throw') throw new Error('boom after effect');
      if (cfg.fail === 'throw-string') throw 'boom after effect'; // eslint-disable-line no-throw-literal
      if (cfg.fail === 'throw-undefined') throw undefined; // eslint-disable-line no-throw-literal
      if (cfg.fail === 'throw-object') return Promise.reject({ code: 'UPSTREAM_BOOM', detail: 'boom after effect' });
    }
    return { paid: true };
  };
  const recoverOpt = cfg.recover && cfg.recover !== 'none'
    ? {
      recover: async () => {
        await logCall('recover');
        if (cfg.recover === 'throw') throw new Error('recover() could not look it up');
        if (cfg.recover === 'done') return (await count(EFFECTS_TABLE)) >= 1 ? { done: true, output: { paid: true, recovered: true } } : { done: false };
        return { done: false };
      },
    }
    : {};
  // `sideEffect ?? idempotent !== true` (types.ts): an idempotent tool is declared with `idempotent: true` ALONE;
  // adding `sideEffect: true` beside it would make it side-effecting again (measured: it was then not retried).
  const opts: Record<string, unknown> = cfg.undeclared ? { ...recoverOpt } : cfg.idempotent ? { idempotent: true, ...recoverOpt } : { sideEffect: cfg.sideEffect !== false, ...recoverOpt };
  if (cfg.kind === 'confirm') opts.confirm = true;
  if (cfg.kind === 'approve') opts.approve = true;
  const tools: Record<string, any> = {
    pay: d.gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string(), amount: z.number() }), execute: body }, opts),
  };
  if (cfg.parallel) {
    for (const name of ['noteA', 'noteB']) {
      tools[name] = d.gnlTool(
        { description: `Writes ${name}.`, inputSchema: z.object({ note: z.string() }), execute: async () => { await d.pool.query(`INSERT INTO ${OTHERS_TABLE} (name) VALUES ($1)`, [name]); return { ok: true }; } },
        { sideEffect: true },
      );
    }
  }
  return {
    model: scriptedThrowModel(cfg, d.pool),
    tools,
    ...(cfg.kind === 'guard' ? { guard: async ({ toolName }: { toolName: string }) => (toolName === 'pay' ? { action: 'require-approval' as const, reason: 'payments need a person' } : { action: 'allow' as const }) } : {}),
  };
}

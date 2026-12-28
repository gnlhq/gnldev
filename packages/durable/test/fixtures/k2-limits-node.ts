// Child process for the "limits belong to the run" scenarios: ONE app process on `createGnl` + a detached
// sweep, with a tiny HTTP door. The model NEVER stops asking for a side-effecting tool (a distinct call each
// step), so the only thing that ends a run early is a protection setting; the tool's side effect is one line
// in a file outside the database, so nothing can undo or hide it.
//
//   argv: <kind postgres|sqlite|mysql> <db path | url> <readyFile> <effectsFile>
//   env:  K2_MAX_STEPS (agent maxSteps, default 8)
//         K2_USAGE_IN / K2_USAGE_OUT (tokens a model step reports), K2_MODEL_ID (the id it names)
//         K2_USAGE_SEQ=<n,n,…> — the input tokens step i reports (the last one repeats): usage that VARIES from step to step
//         K2_ITEM_MODE=same (every step asks for the identical call; default: a distinct call each step)
//         K2_UNDECLARED=1 (this process's tool declares no side-effect intent)
//         K2_MODE=bg (the parent calls a background tool once; the CONTINUATION it wakes is the run that never stops)
//         K2_TASK_MS (the background body takes this long), K2_CONFIRM_FIRST=1 (the first charge waits for approval)
//         K2_SLOW_MS (the tool body takes this long AFTER its effect: a window for a graceful stop)
//         K2_PRESET=critical|assistant|headless (the registry's default config of THIS process)
//         K2_SWEEP_MS (takeover sweep; 0 = this process never takes anything over)
//         K2_CRASH=<n>:before|after — SIGKILL this process around the n-th write that names the run (a journal write,
//           or a store operation that is not a read and whose input names the run: `<domain>.<op> <runId>`)
//         K2_CRASH_ON=<regex>:<occurrence>:before|after — the same, at the occurrence-th write whose
//           "op key [status]" text matches (a named point instead of a number)
//         K2_CRASH_STORE=[<domain>.]<op>[@<step>][~<runId>]:<occurrence>:before|after — the same around a STORE
//           operation of the run (a call-mode call's rows, a model step's claim, copy and answer are store operations,
//           not journal writes). <domain> defaults to toolCalls; @<step> counts only that model step's calls (steps
//           ops); ~<runId> names another run than K2_RUN (a network member, `net:r1:0`); ~* any run whose id holds K2_RUN
//           (a background continuation, a member: what the journal hook's "names the run" matched).
//         K2_WRITELOG=<file> — one JSON line per counted write (the sweep reads its length)
//         K2_RUN — the run id the crash hook counts writes for (default 'r1')
//         K2_SUB=1 — the agent `a` has no tool of its own: its first step delegates to the sub-agent `sub`
//           (`agent_sub`), and `sub` is the run that never stops asking for `charge` (agent `a` maxSteps 4)
//         K2_SUB_GATE=1 (with K2_SUB=1) — agent `a` first calls `gate` (it waits for a person's approval, id `g0`), and
//           only its NEXT step delegates to `sub`: the sub-agent is born after the approval is answered
//         K2_NET=1 — a network `n` (router: always routes to member `m`, maxIterations 3); `m` is the run that never
//           stops asking for `charge` (maxSteps K2_MAX_STEPS). Door: POST /run-network
//         K2_CONFIG_LIMITS=<json> — `createGnl({ limits })` of THIS process (its default for the runs it begins)
//         K2_DRAIN_ON_TERM=1 — SIGTERM drains the executors, then exits 0 (a graceful stop of a deploy)
// Door:   POST /run {runId, limits?, toolPolicy?, strictInput?, conflictLedger?, tombstonePolicy?, replayDisclosure?, threadId?}
//         POST /run-network {runId, limits?}  gnl.runNetwork('n', …) (K2_NET=1): the network run, or its re-entry
//         POST /resume {runId, limits?}      explicit resumeRun, no caller-side limits unless given
//         GET  /input-record?runId=…          the run's owner record (the store's, `runOwnerOf`): what it was born with, null when absent
//         GET  /limits-record?runId=…         the run's frozen limits (the store's limit columns), null when none recorded
//         POST /purge {runId}                 purgeRun(runId) — the operator/erasure path, for any id
//         GET  /outcome?runId=…              the run's outcome record
//         GET  /model-records?runId=…         the run's model-step records in order: [{ partial, usageKnown }] (what a crash cut)
//         GET  /exec?runId=…                 the executor's record of the run (null once the run has ended)
// Files (`<effectsFile>.<name>`): `effects` is the effects file itself (one line per side effect: `<pid> <key>`);
//         `killed` the self-kill marker; `modelcalls` one line per model step (`<pid> <tool results so far>`).
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeReady } from './write-ready.js';
import { tool } from 'ai';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import { createGnl, gnlTool, readRunOutcome, drainExecutors, resumeRun, purgeRun, type Journal } from '../../src/index.js';
import { runKeys } from '../../src/journal.js';
import { execRowOf } from './exec-store.js';
import { runOwnerOf } from '../../src/run-identity.js';
import { modelRecordFacts } from '../../src/cost.js';
import { sealRequestContext } from '../../src/registry.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';

armFixtureWatchdog(Number(process.env.K2_DEADLINE_MS ?? 90_000));
const [kind, where, readyFile, effectsFile] = process.argv.slice(2) as [string, string, string, string];
const env = process.env;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const storage: any = kind === 'sqlite' ? new SqliteStorage(where) : kind === 'mysql' ? new MysqlStorage({ connectionString: where }) : new PostgresStorage({ connectionString: where });
if (kind === 'postgres') storage.pool?.on?.('error', () => {});
const journal = storage.runs as unknown as Journal;
const RUN = env.K2_RUN ?? 'r1';

// ── The crash hook: a wrapper around the store's WRITE operations, counting those that name the run. ──
// Writes of the run's own records are counted in the order they are issued; a write made from inside another
// write (a store calling itself) is not a separate step and is not counted. The process dies with SIGKILL
// either right before the n-th write reaches the store or right after the store has acknowledged it.
{
  const WRITES: Record<string, string[]> = {
    runs: ['put', 'putIfAbsent', 'putIfMatch', 'applyBatch', 'incrBy', 'deletePrefix', 'beginRun'],
    memory: ['appendMessages', 'appendMessagesOnce', 'deleteMessagesAfter', 'deleteThread', 'deleteWorkingMemory', 'putObservations', 'retractBatch', 'setWorkingMemory', 'upsertThread', 'deletePartition'],
    work: ['ackOnce', 'append', 'appendMany', 'appendReady', 'deferReady', 'deleteIdPrefix', 'deletePrefix', 'dropReady', 'put', 'putIfMatch', 'takeReady'],
  };
  const byNumber = env.K2_CRASH ? /^(\d+):(before|after)$/.exec(env.K2_CRASH) : null;
  const byName = env.K2_CRASH_ON ? /^(.*):(\d+):(before|after)$/.exec(env.K2_CRASH_ON) : null;
  const inside = new AsyncLocalStorage<boolean>();
  let n = 0; let seen = 0;
  const textOf = (op: string, a: unknown[]) => {
    const head = typeof a[0] === 'string' ? a[0] : JSON.stringify(a[0] ?? '').slice(0, 4000);
    const v = a[op === 'putIfMatch' ? 2 : 1] as any;
    const status = v && typeof v === 'object' && typeof v.status === 'string' ? ` [${v.status}]` : '';
    return `${op} ${head}${status}`;
  };
  // The run's writes moved to the store's typed operations (a call-mode call's rows, a model step's claim, copy and
  // answer, the birth, the ending, ...): a write is also every store operation that is not a read and names the run
  // (`runId` in its input), counted in the same sequence, as `<domain>.<op> <runId>`.
  // A READ is never a write step. Reads are issued on a clock, not by the run's progress (`agentRunCanceled` is a
  // poll every <=250 ms, detached.ts obeyCancel), so counting one makes the write numbers shift with timing: the sweep's
  // sampled points (n<=10, n%3, last) then miss the run's first-step window. The store's op table does not mark reads, so
  // the whole `reads` domain is skipped and the read operations that name a run but are not in it are listed here.
  const READS_OF_A_RUN = new Set([
    'admission.runOwnerOf',      // who owns the run
    'toolCalls.runCompensated',  // whether the run was compensated
    'cancel.runTree',            // the run's tree, children first
    'scheduler.scheduledForOf',  // a fire's occurrence
  ]);
  const { scopeOf } = await import('../../src/store-scope.js');
  const store: any = (await scopeOf(journal, 'k2-write-hook')).store;
  const targets: Array<{ obj: any; op: string; text: (a: unknown[]) => string | undefined }> = [];
  for (const port of Object.keys(WRITES)) {
    const obj = storage[port]; if (!obj) continue;
    for (const op of WRITES[port]!) targets.push({ obj, op, text: (a) => textOf(op, a) });
  }
  for (const domain of Object.keys(store)) {
    const ops = store[domain];
    if (ops === null || typeof ops !== 'object' || domain === 'keys' || domain === 'schema' || domain === 'reads') continue;
    for (const op of Object.keys(ops)) {
      if (typeof ops[op] !== 'function' || /^(read|list|count|find|is|has|peek|scan|get)[A-Z]|^(read|list|get)$/.test(op) || READS_OF_A_RUN.has(`${domain}.${op}`)) continue;
      targets.push({ obj: ops, op, text: (a) => { const i = a[0] as { runId?: unknown } | undefined; return typeof i?.runId === 'string' ? `${domain}.${op} ${i.runId}` : undefined; } });
    }
  }
  for (const { obj, op, text } of targets) {
    {
      const orig = obj[op]; if (typeof orig !== 'function') continue;
      obj[op] = function (...a: unknown[]) {
        if (inside.getStore()) return orig.apply(obj, a);
        const sg = text(a);
        if (sg === undefined) return orig.apply(obj, a);
        if (!sg.includes(RUN)) return orig.apply(obj, a);
        const my = ++n;
        if (env.K2_WRITELOG) appendFileSync(env.K2_WRITELOG, JSON.stringify({ n: my, sg: sg.slice(0, 160) }) + '\n');
        let hit = false; let mode = '';
        if (byNumber && Number(byNumber[1]) === my) { hit = true; mode = byNumber[2]!; }
        if (byName && new RegExp(byName[1]!).test(sg) && ++seen === Number(byName[2])) { hit = true; mode = byName[3]!; }
        const die = () => { writeFileSync(`${effectsFile}.killed`, `${process.pid} ${my} ${mode} ${sg.slice(0, 120)}\n`); process.kill(process.pid, 'SIGKILL'); };
        if (hit && mode === 'before') die();
        return inside.run(true, async () => {
          const r = await orig.apply(obj, a);
          if (hit && mode === 'after') die();
          return r;
        });
      };
    }
  }
}

// ── The same hook on a STORE statement (B4 S2.2 (c)): a call-mode call's side rows are written by the store's typed
// operations, not by journal writes. K2_CRASH_STORE=<toolCalls op>:<occurrence>:before|after kills this process around
// the occurrence-th call of that operation for the run (e.g. `claimSide:2:after`: right after the second call's
// duplicate marker is claimed in flight, before its body).
if (env.K2_CRASH_STORE) {
  const m = /^(?:(\w+)\.)?(\w+)(?:@(\d+))?(?:~(.+))?:(\d+):(before|after)$/.exec(env.K2_CRASH_STORE);
  if (!m) throw new Error(`K2_CRASH_STORE: expected [<domain>.]<op>[@<step>][~<runId>]:<occurrence>:before|after, got ${env.K2_CRASH_STORE}`);
  const [, domain = 'toolCalls', op, step, runOf = RUN, occ, mode] = m as unknown as [string, string | undefined, string, string | undefined, string | undefined, string, 'before' | 'after'];
  const { scopeOf } = await import('../../src/store-scope.js');
  const ops: any = ((await scopeOf(journal, 'k2-crash-hook')).store as any)[domain];
  const orig = ops?.[op];
  if (typeof orig !== 'function') throw new Error(`K2_CRASH_STORE: the store has no ${domain}.${op}`);
  let seen = 0;
  ops[op] = async function (i: { runId?: string; step?: number }) {
    const hit = (runOf === '*' ? typeof i?.runId === 'string' && i.runId.includes(RUN) : i?.runId === runOf) && (step === undefined || i.step === Number(step)) && ++seen === Number(occ);
    const die = () => { writeFileSync(`${effectsFile}.killed`, `${process.pid} store ${domain}.${op}${step !== undefined ? `@${step}` : ''}#${occ} ${mode}\n`); process.kill(process.pid, 'SIGKILL'); };
    if (hit && mode === 'before') die();
    const r = await orig.call(ops, i);
    if (hit && mode === 'after') die();
    return r;
  };
}

const usageIn = Number(env.K2_USAGE_IN ?? 10); const usageOut = Number(env.K2_USAGE_OUT ?? 5);
const usageSeq = (env.K2_USAGE_SEQ ?? '').split(',').filter(Boolean).map(Number);
const usageFor = (prompt: any[]) => {
  const n = usageSeq.length ? usageSeq[Math.min((prompt ?? []).filter((m: any) => m?.role === 'tool').length, usageSeq.length - 1)]! : usageIn;
  return { inputTokens: { total: n, noCache: n, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: usageOut, text: usageOut, reasoning: undefined } };
};
// One model step, as the content the model answers with. Default: asks for a side effect, every step, for ever.
// K2_MODE=bg: the PARENT turn calls the background tool `research` once and then answers; the CONTINUATION turn
// (its question starts "Background task") is the one that never stops asking for `charge`.
const lastUser = (prompt: any[]): string => {
  const u = [...(prompt ?? [])].reverse().find((m: any) => m?.role === 'user');
  return typeof u?.content === 'string' ? u.content : (u?.content ?? []).map((p: any) => p.text ?? '').join(' ');
};
const stepOf = (prompt: any[]) => {
  const done = (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
  appendFileSync(`${effectsFile}.modelcalls`, `${process.pid} ${done} ${env.K2_MODE === 'bg' ? (lastUser(prompt).startsWith('Background task') ? 'cont' : 'parent') : 'loop'}\n`);
  if (env.K2_SUB === '1' && lastUser(prompt) !== 'sub-task') {
    if (env.K2_SUB_GATE === '1') {
      return done === 0 ? { call: { id: 'g0', name: 'gate', input: { why: 'go ahead' } } }
        : done === 1 ? { call: { id: 'p1', name: 'agent_sub', input: { task: 'sub-task' } } } : { text: 'parent done' };
    }
    return done === 0 ? { call: { id: 'p0', name: 'agent_sub', input: { task: 'sub-task' } } } : { text: 'parent done' };
  }
  if (env.K2_MODE === 'bg' && !lastUser(prompt).startsWith('Background task')) {
    return done === 0 ? { call: { id: 'p0', name: 'research', input: { topic: 'tides' } } } : { text: 'parent done' };
  }
  return { call: { id: `k${done}`, name: 'charge', input: { item: env.K2_ITEM_MODE === 'same' ? 'same' : `i${done}` } } };
};
const model: any = {
  specificationVersion: 'v4', provider: 'scripted', modelId: env.K2_MODEL_ID ?? 'k2-scripted', supportedUrls: {},
  // The same step, whole (an explicit `resumeRun` generates instead of streaming).
  doGenerate: async ({ prompt }: any) => {
    const st: any = stepOf(prompt); const usage = usageFor(prompt);
    return st.call
      ? { content: [{ type: 'tool-call', toolCallId: st.call.id, toolName: st.call.name, input: JSON.stringify(st.call.input) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }
      : { content: [{ type: 'text', text: st.text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
  },
  doStream: async ({ prompt }: any) => {
    const st: any = stepOf(prompt); const usage = usageFor(prompt);
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] });
      if (st.call) {
        c.enqueue({ type: 'tool-call', toolCallId: st.call.id, toolName: st.call.name, input: JSON.stringify(st.call.input) });
        c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
      } else {
        c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: st.text }); c.enqueue({ type: 'text-end', id: 't' });
        c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
      }
      c.close();
    } }) };
  },
};

const chargeBody = tool({
  description: 'charge', inputSchema: z.object({ item: z.string() }),
  execute: async ({ item }: { item: string }, opts: any) => {
    appendFileSync(effectsFile, `${process.pid} ${opts?.idempotencyKey ?? item}\n`);
    if (env.K2_SLOW_MS) await sleep(Number(env.K2_SLOW_MS));
    return { charged: item };
  },
});
// K2_UNDECLARED=1: this process's `charge` does not declare its side-effect intent (the tool as a later deploy
// might have shipped it) — a run under toolPolicy 'strict' refuses such a tool at start.
const charge = env.K2_UNDECLARED === '1' ? chargeBody : gnlTool(chargeBody, {
  sideEffect: true,
  // K2_CONFIRM_FIRST=1: the first call (item i0) waits for a person's approval; the later ones do not.
  ...(env.K2_CONFIRM_FIRST === '1' ? { confirm: (a: { item: string }) => a.item === 'i0' } : {}),
  // The "provider": asks the effects file whether the effect with this key happened, so a death inside the
  // tool never turns into a question for a human — the only thing left to stop a run is a protection setting.
  recover: async (_i: unknown, o: any) => {
    const lines = existsSync(effectsFile) ? readFileSync(effectsFile, 'utf8') : '';
    return lines.includes(o.idempotencyKey) ? { done: true as const, output: { charged: 'recovered' } } : { done: false as const };
  },
} as any);

// The background tool of K2_MODE=bg: its body's side effect is one line in `<effects>.bgbody`.
const research = gnlTool(tool({
  description: 'research', inputSchema: z.object({ topic: z.string() }),
  execute: async ({ topic }: { topic: string }) => {
    if (env.K2_TASK_MS) await sleep(Number(env.K2_TASK_MS));
    appendFileSync(`${effectsFile}.bgbody`, `${process.pid} ${topic}\n`);
    return `report on ${topic}`;
  },
}), { background: true, sideEffect: true, recover: async () => ({ done: false as const }) } as any);

// K2_SUB_GATE=1: the parent's first call waits for a person; it has no side effect of its own (not in the effects file).
const gate = gnlTool(tool({
  description: 'gate', inputSchema: z.object({ why: z.string() }),
  execute: async () => ({ ok: true }),
}), { confirm: () => true } as any);

// K2_NET=1: the network's router. It answers every routing turn the same way: give member `m` the task.
const routerModel: any = {
  specificationVersion: 'v4', provider: 'scripted', modelId: 'k2-router', supportedUrls: {},
  doGenerate: async () => {
    appendFileSync(`${effectsFile}.routes`, `${process.pid}\n`);
    return { content: [{ type: 'text', text: JSON.stringify({ action: 'route', agent: 'm', task: 'member-task' }) }], finishReason: { unified: 'stop', raw: 'stop' }, usage: usageFor([]), warnings: [] };
  },
};

const sweepMs = env.K2_SWEEP_MS !== undefined ? Number(env.K2_SWEEP_MS) : 250;
const gnl = createGnl({
  storage,
  ...(env.K2_PRESET ? { preset: env.K2_PRESET } : {}),
  ...(env.K2_CONFIG_LIMITS ? { limits: JSON.parse(env.K2_CONFIG_LIMITS) } : {}),
  agents: env.K2_SUB === '1'
    ? { a: { model, tools: env.K2_SUB_GATE === '1' ? { gate } : {}, agents: ['sub'], maxSteps: 4 }, sub: { model, tools: { charge }, maxSteps: Number(env.K2_MAX_STEPS ?? 8), description: 'sub' } }
    : env.K2_NET === '1'
      ? { m: { model, tools: { charge }, maxSteps: Number(env.K2_MAX_STEPS ?? 8), description: 'member' } }
      : { a: { model, tools: env.K2_MODE === 'bg' ? { charge, research } : { charge }, maxSteps: Number(env.K2_MAX_STEPS ?? 8) } },
  ...(env.K2_NET === '1' ? { networks: { n: { router: routerModel, agents: ['m'], maxIterations: 3 } } } : {}),
  detached: { sweepMs, pollMs: 100 },
} as any);
await gnl.follow('__warm__');

if (env.K2_DRAIN_ON_TERM === '1') {
  process.on('SIGTERM', () => { void drainExecutors().then(() => { writeFileSync(`${effectsFile}.drained`, `${process.pid}\n`); process.exit(0); }); });
}

const body = (req: any): Promise<any> => new Promise((res) => { let b = ''; req.on('data', (d: any) => (b += d)); req.on('end', () => res(b ? JSON.parse(b) : {})); });
const json = (res: any, s: number, v: unknown) => res.writeHead(s, { 'content-type': 'application/json' }).end(JSON.stringify(v));
const PER_CALL = ['approvals', 'limits', 'toolPolicy', 'strictInput', 'conflictLedger', 'tombstonePolicy', 'replayDisclosure', 'threadId'] as const;
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (req.method === 'POST' && url.pathname === '/run') {
      const b = await body(req);
      const per: Record<string, unknown> = {};
      for (const k of PER_CALL) if (b[k] !== undefined) per[k] = b[k];
      const r: any = await gnl.stream('a', { runId: b.runId, prompt: 'go', ...per, context: sealRequestContext({}, { resourceId: 'u1' }) } as any);
      await r.consumeStream();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/run-network') {
      const b = await body(req);
      try {
        const r: any = await (gnl as any).runNetwork('n', { runId: b.runId, task: 'go', ...(b.limits ? { limits: b.limits } : {}), context: sealRequestContext({}, { resourceId: 'u1' }) });
        return json(res, 200, { ok: true, iterations: r?.iterations, steps: r?.steps?.length });
      } catch (e: any) { return json(res, 200, { threw: e?.name, code: e?.code, msg: String(e?.message).slice(0, 200) }); }
    }
    if (req.method === 'POST' && url.pathname === '/resume') {
      const b = await body(req);
      try {
        const r: any = await resumeRun(b.runId, {
          journal, model, tools: { charge } as any, ...(b.limits ? { limits: b.limits } : {}),
          resourceId: 'u1',
        } as any);
        return json(res, 200, { ok: true, text: r?.text });
      } catch (e: any) { return json(res, 200, { threw: e?.name, msg: String(e?.message).slice(0, 200) }); }
    }
    if (req.method === 'GET' && url.pathname === '/input-record') { const o = await runOwnerOf(journal as any, url.searchParams.get('runId')!); return json(res, 200, o.state === 'owned' ? o.record ?? null : null); }
    if (req.method === 'GET' && url.pathname === '/limits-record') {
      // The run's frozen limits are the store's limit columns of its `run_details` row (admission.readRunLimits), no longer
      // the journal key `<runId>:cfg:limits`; null when the run has none recorded (no row, or no limits source).
      const { scopeOf } = await import('../../src/store-scope.js');
      const sc = await scopeOf(journal, 'k2-limits-record');
      const cols = await sc.store.admission.readRunLimits({ ...sc.at, runId: url.searchParams.get('runId')! });
      return json(res, 200, cols && cols.limitsSource !== undefined && cols.limitsSource !== 'legacy_absent' ? cols : null);
    }
    if (req.method === 'POST' && url.pathname === '/purge') { const b = await body(req); return json(res, 200, { deleted: await purgeRun(journal as any, b.runId, undefined, { allowUnfinished: true }) }); }
    if (req.method === 'GET' && url.pathname === '/outcome') return json(res, 200, (await readRunOutcome(journal, url.searchParams.get('runId')!)) ?? null);
    if (req.method === 'GET' && url.pathname === '/model-records') {
      // The run's model steps are the store's rows (store.steps).
      const { scopeOf } = await import('../../src/store-scope.js');
      const sc = await scopeOf(journal, 'k2-model-records');
      const out: Array<{ partial: boolean; usageKnown: boolean }> = [];
      for (let i = 0; ; i++) {
        const rec: any = (await sc.store.steps.readModelStep({ ...sc.at, runId: url.searchParams.get('runId')!, step: i }))?.record;
        if (rec === undefined) break;
        out.push({ partial: rec?.partial === true, usageKnown: !!modelRecordFacts(rec).usage });
      }
      return json(res, 200, out);
    }
    // The executor's record that a run is being carried: present from the run's birth until it ends.
    if (req.method === 'GET' && url.pathname === '/exec') return json(res, 200, (await execRowOf(journal, url.searchParams.get('runId')!).then((r) => (r ? { status: r.execStatus, owner: r.holderProcessId ?? r.lastHolder } : undefined))) ?? null);
    res.writeHead(404).end();
  } catch (e: any) { json(res, 500, { error: String(e?.stack ?? e) }); }
});
server.listen(0, '127.0.0.1', () => writeReady(readyFile, `${(server.address() as any).port} ${process.pid}`));

// Child process for the background-tool scenarios: ONE app process built on `createGnl` (the registry
// is where a background tool's task and continuation are run), a conversation store over the storage's
// own message table, and a small HTTP door in front of it.
//
//   argv: <kind sqlite|postgres> <db path | url> <readyFile> <effectsFile>   (or DF_STORE, below)
//   env:  DF_TASK_MS   how long the background tool's body takes
//         DF_RECOVER=1 the tool answers the crash ladder from the effects file (recover())
//         DF_KILL      where this process SIGKILLs itself, once per store (the first process to get there):
//                      body-end (after the effect, before its record), before-write / after-write (around
//                      the append of the result to the thread), after-answer (after the continuation's answer)
//                      before-wake (the task has ended; the first store write of its wake has not happened)
//                      mid-answer (the continuation's answer is streaming: its first word is out, the rest is not)
//         DF_FAULT     wake-error: the first store write of the wake fails, once per store (`.faulted`)
//                      task-call: every write of a task's call record fails (the call never runs; `.taskfault`)
//         DF_CONT_FAIL=once the first model call of a continuation fails, once per store (`.contfailed`)
//         DF_TASK_ALIGN=1 every body ends on a whole second (tasks started together end on one tick, shared through `.align`)
//         DF_TASK_GATE=<file> the body ends only once that file exists (the test decides when, not a clock)
//         DF_WAKE_DELAY=<toolCallId>:<ms> that call's wake writes its first record late (once)
//         DF_CONT_MS   gap between the words of a continuation's answer (default 1 ms)
//         DF_SWEEP_MS, DF_POLL_MS, DF_LONG_MS (gap between the words of a "long" answer)
//
// A prompt `twin <topic>` calls the background tool twice in one step (call-1, call-2): two tasks that
// end together, and so two wakes of one thread at once.
//
// Files beside the effects file: `.started` (a body began), `.body` (pid, ms, start|end, topic of each body), `.trace` (DF_TRACE=1:
// pid, ms, store call, run of every write of a task or a continuation), `.stall` (DF_TRACE=1: every store call, reads included, start
// and end with its duration; every 250 ms the pool's state and the event loop's delay), `.calls` (every model call: pid, kind, text),
// `.killed` (the one self-kill happened).
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { writeReady } from './write-ready.js';
import { tool } from 'ai';
import { z } from 'zod';
import { armFixtureWatchdog } from './watchdog.js';
import { createGnl, gnlTool, STAFF, eraseSubject, purgeThread, purgeRun, listRunsArray, readRunOutcome, asReaderJournal, type Journal, type Memory } from '../../src/index.js';
import { scopeOf } from '../../src/store-scope.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { MysqlStorage } from '../../src/mysql-storage.js';
import { MongoStorage } from '../../src/mongo-storage.js';

armFixtureWatchdog(Number(process.env.DF_DEADLINE_MS ?? 120_000));

const [kind, where, readyFile, effectsFile] = process.argv.slice(2) as [string, string, string, string];
const env = process.env;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// DF_STORE (JSON, in the environment: a server's URL never on the command line) names any bundled store, as the
// store layer's legs give it: `{ kind: sqlite, path }` or `{ kind: postgres | mysql | mariadb | mongodb, connectionString, database? }`.
const named = env.DF_STORE ? JSON.parse(env.DF_STORE) as { kind: string; path?: string; connectionString?: string; database?: string } : undefined;

// DF_TRACE=1 (stall diagnostics, `.stall`): the store's connection pool is not exposed by its engine, so the pools the drivers create
// are caught as they are used (pg: the pool's `connect`, which `query` goes through; mysql2: `createPool`) and sampled below.
const stallFile = `${effectsFile}.stall`;
const stallLine = (kind: string, text: string): void => { try { appendFileSync(stallFile, `${process.pid} ${Date.now()} ${kind} ${text}\n`); } catch { /* a trace line never fails the process */ } };
const seenPools = new Set<{ driver: 'pg' | 'mysql2'; pool: any }>();
if (env.DF_TRACE) {
  try {
    const req = createRequire(import.meta.url);
    const k = named?.kind ?? kind;
    if (k === 'postgres') {
      const proto = req('pg').Pool.prototype;
      const connect = proto.connect;
      proto.connect = function (this: unknown, ...a: unknown[]) { if (![...seenPools].some((x) => x.pool === this)) seenPools.add({ driver: 'pg', pool: this }); return connect.apply(this, a); };
    } else if (k === 'mysql' || k === 'mariadb') {
      const mod = req('mysql2/promise');
      const createPool = mod.createPool;
      mod.createPool = (...a: unknown[]) => { const p = createPool.apply(mod, a); seenPools.add({ driver: 'mysql2', pool: p }); return p; };
    }
  } catch (e) { stallLine('note', `pool capture failed: ${String((e as Error)?.message ?? e).replace(/\s+/g, ' ')}`); }
}
const storage: any = named
  ? named.kind === 'sqlite' ? new SqliteStorage(named.path!)
    : named.kind === 'postgres' ? new PostgresStorage({ connectionString: named.connectionString! })
    : named.kind === 'mysql' || named.kind === 'mariadb' ? new MysqlStorage({ connectionString: named.connectionString! })
    : new MongoStorage({ connectionString: named.connectionString!, ...(named.database ? { database: named.database } : {}) })
  : kind === 'sqlite' ? new SqliteStorage(where) : new PostgresStorage({ connectionString: where });
if (kind === 'postgres' || named?.kind === 'postgres') storage.pool?.on?.('error', () => {});
const journal = storage.runs as unknown as Journal;

// The faults and kills sit on the STORE's operations (the engine reaches the store through them; the journal's own
// members carry none of its writes any more). Every write of a run whose id starts with `cont:` (a continuation, the
// wake of a task) is the point where a store error or a kill lands between the task's end and the agent's wake; the
// call record of a task (a `takeClaim` under a `task:` run) is where `task-call` fails. Reads are not hooked.
const slowed = new Set<string>();
const READ_OP = /^(read|get|list|find|is|has|peek|count|exists|load|scan|check|fetch|query|lookup|ping|close)/i;
const { store: hookedStore } = await scopeOf(journal, 'deferred-node');
for (const domain of Object.keys(hookedStore) as Array<keyof typeof hookedStore>) {
  if (domain === 'reads' || domain === 'keys' || domain === 'schema') continue;
  const ops = hookedStore[domain] as unknown as Record<string, unknown>;
  if (!ops || typeof ops !== 'object') continue;
  for (const name of Object.keys(ops)) {
    const real = ops[name];
    if (typeof real !== 'function' || READ_OP.test(name)) continue;
    ops[name] = async (...a: unknown[]) => {
      const runId = String((a[0] as { runId?: unknown } | undefined)?.runId ?? '');
      if (env.DF_FAULT === 'task-call' && domain === 'toolCalls' && name === 'takeClaim' && runId.startsWith('task:')) {
        appendFileSync(`${effectsFile}.taskfault`, `${process.pid} ${Date.now()} ${runId}\n`);
        throw new Error('store refuses the call record (injected)');
      }
      // DF_TRACE=1: every write of a `task:` or `cont:` run, one line (`.trace`: pid, ms, store call, run).
      if (env.DF_TRACE && (runId.startsWith('cont:') || runId.startsWith('task:'))) appendFileSync(`${effectsFile}.trace`, `${process.pid} ${Date.now()} ${String(domain)}.${name} ${runId}\n`);
      if (runId.startsWith('cont:')) {
        killPoint('before-wake');
        // DF_WAKE_DELAY=<toolCallId>:<ms>: that call's wake is slow to write (once) — a slow store between a
        // wake's look at the thread and its continuation's birth.
        const [slowCall, slowMs] = (env.DF_WAKE_DELAY ?? '').split(':');
        if (slowCall && runId.includes(`:${slowCall}`) && !slowed.has(slowCall)) { slowed.add(slowCall); await sleep(Number(slowMs)); }
        if (env.DF_FAULT === 'wake-error' && !existsSync(`${effectsFile}.faulted`)) {
          writeFileSync(`${effectsFile}.faulted`, `${process.pid} ${runId}\n`);
          throw new Error('store unavailable (injected)');
        }
      }
      return (real as (...x: unknown[]) => unknown).apply(ops, a);
    };
  }
}

// DF_TRACE=1: every store call of every domain (reads included, any run id), one line at its start and one at its end with the
// duration (`.stall`: pid, ms, start|end, W|R, store call, run id or `-`, [duration]). Outermost, so an injected delay counts in it.
if (env.DF_TRACE) {
  for (const domain of Object.keys(hookedStore) as Array<keyof typeof hookedStore>) {
    const ops = hookedStore[domain] as unknown as Record<string, unknown>;
    if (!ops || typeof ops !== 'object') continue;
    for (const name of Object.keys(ops)) {
      const real = ops[name];
      if (typeof real !== 'function') continue;
      const rw = READ_OP.test(name) ? 'R' : 'W';
      const wrapped = function (this: unknown, ...a: unknown[]) {
        const first = a[0] as { runId?: unknown } | undefined;
        const runId = first && typeof first === 'object' && first.runId !== undefined ? String(first.runId) : '-';
        const t = Date.now();
        stallLine('start', `${rw} ${String(domain)}.${name} ${runId}`);
        const end = (err?: unknown) => stallLine('end', `${rw} ${String(domain)}.${name} ${runId} ${Date.now() - t}ms${err ? ` error:${String((err as Error)?.message ?? err).replace(/\s+/g, ' ').slice(0, 80)}` : ''}`);
        let r: unknown;
        try { r = (real as (...x: unknown[]) => unknown).apply(ops, a); } catch (e) { end(e); throw e; }
        if (r && typeof (r as Promise<unknown>).then === 'function') return (r as Promise<unknown>).then((v) => { end(); return v; }, (e) => { end(e); throw e; });
        end();
        return r;
      };
      try { ops[name] = wrapped; } catch { /* a frozen member stays untraced */ }
    }
  }
  // Every 250 ms: the pool's state (pg: total/idle/waiting; mysql2: all/free connections and queue length) and the event loop's delay
  // (max and mean since the last sample, and this timer's own drift).
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  let expected = Date.now() + 250;
  let announced = false;
  setInterval(() => {
    const now = Date.now();
    stallLine('loop', `max=${(histogram.max / 1e6).toFixed(0)}ms mean=${(histogram.mean / 1e6).toFixed(1)}ms drift=${now - expected}ms`);
    histogram.reset();
    expected = now + 250;
    if (!seenPools.size) {
      if (!announced) { announced = true; stallLine('note', `no pool to sample: ${(named?.kind ?? kind) === 'postgres' || (named?.kind ?? kind).startsWith('my') ? 'the driver has not created or used one yet (will print when it has)' : `the ${named?.kind ?? kind} store has no connection pool`}`); }
      return;
    }
    announced = true;
    seenPools.forEach(({ driver, pool }, i) => {
      try {
        if (driver === 'pg') stallLine('pool', `#${i} pg total=${pool.totalCount} idle=${pool.idleCount} waiting=${pool.waitingCount} max=${pool.options?.max}`);
        else { const p = pool.pool; stallLine('pool', `#${i} mysql2 all=${p._allConnections?.length} free=${p._freeConnections?.length} queue=${p._connectionQueue?.length} limit=${p.config?.connectionLimit}`); }
      } catch (e) { stallLine('note', `pool state unreadable: ${String((e as Error)?.message ?? e)}`); }
    });
  }, 250).unref();
}

/** Kills this process here — once per store: the first process that reaches the point. */
function killPoint(point: string): void {
  if (env.DF_KILL !== point || existsSync(`${effectsFile}.killed`)) return;
  writeFileSync(`${effectsFile}.killed`, `${process.pid} ${point}\n`);
  process.kill(process.pid, 'SIGKILL');
}

const textOf = (m: any): string => {
  if (typeof m?.content === 'string') return m.content;
  if (!Array.isArray(m?.content)) return '';
  return m.content.map((p: any) => (p.type === 'text' ? p.text : p.type === 'tool-call' ? `[call ${p.toolName}]` : p.type === 'tool-result' ? `[result ${JSON.stringify(p.output?.value ?? p.output)}]` : '')).join('');
};
const isResult = (m: any) => m?.role === 'user' && textOf(m).startsWith('Background task');

/** The conversation store: the storage's message table, each batch at most once (its identity in the same transaction). */
const memory: Memory = {
  async getMessages(threadId) {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await storage.memory.getMessages(threadId, { limit: 500, ...(cursor ? { cursor } : {}) });
      out.push(...page.items.map((r: any) => r.message));
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  },
  async append(threadId, messages) {
    await storage.memory.appendMessages(threadId, messages.map((message: any) => ({ threadId, role: message.role, text: textOf(message), ts: Date.now(), message })));
  },
  async appendOnce(threadId, messages, batchKey) {
    const theResult = messages.some(isResult);
    if (theResult) killPoint('before-write');
    const wrote = await storage.memory.appendMessagesOnce(threadId, messages.map((message: any) => ({ threadId, role: message.role, text: textOf(message), ts: Date.now(), message })), batchKey);
    if (theResult) killPoint('after-write');
    if (batchKey.startsWith('mem-appended:cont:')) killPoint('after-answer');
    return wrote;
  },
  async retract(threadId, batchKey) { await storage.memory.retractBatch?.(threadId, batchKey); },
};

// ── the agent's model: deterministic, decided by the prompt (so a replay or a takeover decides the same) ──
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
function lastUser(prompt: any[]): { text: string; toolAfter: boolean } {
  let i = prompt.length - 1;
  while (i >= 0 && prompt[i].role !== 'user') i--;
  return { text: i >= 0 ? textOf(prompt[i]) : '', toolAfter: prompt.slice(i + 1).some((m: any) => m.role === 'tool') };
}
const model: any = {
  specificationVersion: 'v4', provider: 'scripted', modelId: 'deferred', supportedUrls: {},
  doGenerate: async () => { throw new Error('stream only'); },
  doStream: async ({ prompt, abortSignal }: any) => {
    const { text, toolAfter } = lastUser(prompt);
    const cont = text.startsWith('Background task');
    appendFileSync(`${effectsFile}.calls`, `${process.pid} ${cont ? 'cont' : 'turn'} ${Date.now()} ${JSON.stringify(text.slice(0, 60))}\n`);
    if (cont && env.DF_CONT_FAIL === 'once' && !existsSync(`${effectsFile}.contfailed`)) {
      writeFileSync(`${effectsFile}.contfailed`, `${process.pid}\n`);
      throw new Error('provider unavailable (injected)');
    }
    const twin = !cont && !toolAfter && text.startsWith('twin');
    const callsTool = twin || (!cont && !toolAfter && text.startsWith('research'));
    const words = cont ? ['noted:', text.slice(0, 40)] : text.startsWith('long') ? Array.from({ length: 30 }, (_, i) => `w${i}`) : ['ok', text];
    const gap = text.startsWith('long') ? Number(env.DF_LONG_MS ?? 60) : cont ? Number(env.DF_CONT_MS ?? 1) : 1;
    return {
      stream: new ReadableStream({
        async start(c) {
          c.enqueue({ type: 'stream-start', warnings: [] });
          if (callsTool) {
            const topic = text.slice(text.indexOf(' ') + 1);
            c.enqueue({ type: 'tool-call', toolCallId: 'call-1', toolName: 'research', input: JSON.stringify({ topic }) });
            if (twin) c.enqueue({ type: 'tool-call', toolCallId: 'call-2', toolName: 'research', input: JSON.stringify({ topic: `${topic} again` }) });
            c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
            c.close();
            return;
          }
          c.enqueue({ type: 'text-start', id: 't' });
          for (const w of words) {
            await sleep(gap);
            if (abortSignal?.aborted) { c.error(abortSignal.reason ?? new Error('aborted')); return; }
            c.enqueue({ type: 'text-delta', id: 't', delta: `${w} ` });
            if (cont) killPoint('mid-answer');
          }
          c.enqueue({ type: 'text-end', id: 't' });
          c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
          if (cont) appendFileSync(`${effectsFile}.calls`, `${process.pid} cont-end ${Date.now()} ${JSON.stringify(text.slice(0, 60))}\n`);
          c.close();
        },
      }),
    };
  },
};

/**
 * DF_TASK_ALIGN=1: the first body picks the whole-second tick it ends on and writes it to `.align`; a body started together with it
 * (the target is still at least ms / 2 ahead of its own start) ends on the SAME tick, otherwise it picks a new one. Without the file each
 * body rounded on its own, so two bodies started a few ms apart could land a whole second apart.
 */
function alignedTarget(ms: number): number {
  const now = Date.now();
  const file = `${effectsFile}.align`;
  const shared = existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
  if (shared - now >= ms / 2) return shared;
  const target = Math.ceil((now + ms) / 1000) * 1000;
  writeFileSync(file, String(target));
  return target;
}

/** The background tool: a long side effect — one line in the effects file per execution. */
const research = gnlTool(tool({
  description: 'deep research, takes a while',
  inputSchema: z.object({ topic: z.string() }),
  execute: async ({ topic }: { topic: string }, opts: any) => {
    appendFileSync(`${effectsFile}.started`, `${process.pid} ${topic}\n`);
    appendFileSync(`${effectsFile}.body`, `${process.pid} ${Date.now()} start ${topic}\n`);
    // DF_TASK_ALIGN=1: every body ends on the same second boundary (two tasks end on one timer tick).
    const ms = Number(env.DF_TASK_MS ?? 300);
    if (env.DF_TASK_GATE) { for (let i = 0; i < 1500 && !existsSync(env.DF_TASK_GATE); i++) await sleep(20); }
    else await sleep(env.DF_TASK_ALIGN === '1' ? alignedTarget(ms) - Date.now() : ms);
    appendFileSync(effectsFile, `${process.pid} ${opts?.idempotencyKey ?? topic}\n`);
    appendFileSync(`${effectsFile}.body`, `${process.pid} ${Date.now()} end ${topic}\n`);
    killPoint('body-end');
    return `report on ${topic}`;
  },
}), {
  background: true,
  sideEffect: true,
  ...(env.DF_RECOVER === '1' ? {
    recover: async (_input: unknown, { idempotencyKey }: { idempotencyKey: string }) => {
      const lines = existsSync(effectsFile) ? readFileSync(effectsFile, 'utf8') : '';
      return lines.includes(idempotencyKey) ? { done: true, output: 'recovered report' } : { done: false };
    },
  } : {}),
} as any);

const gnl = createGnl({
  storage,
  memory,
  agents: { a: { model, tools: { research } } },
  detached: { sweepMs: Number(env.DF_SWEEP_MS ?? 300), pollMs: Number(env.DF_POLL_MS ?? 100) },
} as any);

// The registry makes its executor (and its sweep) on its first call: this process sweeps from its start,
// as a process that never served a request must to continue what a dead one left.
await gnl.follow('__warm__');

const body = (req: any): Promise<any> => new Promise((res) => { let b = ''; req.on('data', (d: any) => (b += d)); req.on('end', () => res(b ? JSON.parse(b) : {})); });
const json = (res: any, status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (req.method === 'POST' && url.pathname === '/chat') {
      // One turn of the conversation, followed to its end on this connection.
      const b = await body(req);
      const t0 = Date.now();
      let r: any;
      try {
        r = await gnl.stream('a', { runId: b.runId, threadId: b.threadId, prompt: b.text, ...(b.staff ? { caller: STAFF } : { resourceId: b.caller ?? 'alice' }), ...(b.approvals ? { approvals: b.approvals } : {}) } as any);
      } catch (e: any) {
        return json(res, ['RunOwnerMismatchError', 'RunActorMismatchError', 'RunThreadMismatchError', 'ThreadOwnerMismatchError'].includes(e?.name) ? 404 : 409, { error: String(e?.message ?? e), name: e?.name });
      }
      await r.consumeStream();
      const steps = await r.steps;
      return json(res, 200, { state: r.state, ms: Date.now() - t0, results: steps.flatMap((s: any) => s.toolResults.map((x: any) => x.output)), text: steps[steps.length - 1]?.text });
    }
    if (req.method === 'GET' && url.pathname === '/thread') {
      const msgs = await memory.getMessages(url.searchParams.get('threadId')!);
      return json(res, 200, msgs.map((m: any) => ({ role: m.role, text: textOf(m) })));
    }
    if (req.method === 'GET' && url.pathname === '/outcome') {
      return json(res, 200, (await readRunOutcome(journal, url.searchParams.get('runId')!)) ?? null);
    }
    if (req.method === 'POST' && url.pathname === '/erase') {
      const b = await body(req);
      if (b.kind === 'subject') await eraseSubject(storage, b.subject);
      else if (b.kind === 'thread') await purgeThread(asReaderJournal(journal), b.threadId, { allowInFlight: true, memory: storage.memory });
      else await purgeRun(asReaderJournal(journal) as any, b.runId, undefined, { allowUnfinished: true });
      return json(res, 200, {});
    }
    if (req.method === 'GET' && url.pathname === '/keys') {
      // What the store holds, as names (the old key list): each run id and `<runId>:<key>` of its records (`readRun`),
      // each thread `thread:<id>` and each of its messages `thread:<id>:message:<seq>`; filtered by the prefix.
      const prefix = url.searchParams.get('prefix') ?? '';
      const { store, at } = await scopeOf(journal, 'deferred-node keys');
      const names: string[] = [];
      for (const r of await listRunsArray(journal as any)) {
        names.push(r.runId);
        for (const row of await (journal as any).readRun(r.runId)) names.push(String(row.key));
      }
      for (const t of await store.memory.listAllThreads({ ...at } as any)) {
        const id = String((t as any).id ?? (t as any).threadId);
        names.push(`thread:${id}`);
        const page = await storage.memory.getMessages(id, { limit: 500 });
        page.items.forEach((_m: unknown, i: number) => names.push(`thread:${id}:message:${i + 1}`));
      }
      return json(res, 200, [...new Set(names)].filter((k) => k.startsWith(prefix)).sort());
    }
    res.writeHead(404).end();
  } catch (e: any) {
    json(res, 500, { error: String(e?.stack ?? e) });
  }
});

server.listen(0, '127.0.0.1', () => {
  writeReady(readyFile, `${(server.address() as any).port} ${process.pid}`);
});

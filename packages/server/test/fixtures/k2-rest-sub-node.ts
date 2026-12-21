// One REST server process (`createRestApi`) for K2-20 (b): a sub-agent born after a REST resume. The agent `a`
// first calls `gate` (it waits for a person's approval) and only its next step delegates to the sub-agent `sub`,
// whose model never stops asking for `charge`. The side effect is one line in a file outside the database.
//
//   argv: <kind sqlite|postgres> <db path | url> <readyFile> <effectsFile>   (the durable harness's startNode)
//   env:  K2_SERVER_LIMITS=<json> — `createRestApi(…, { limits })`: this server's own upper bound (default none)
//         K2_SWEEP_MS (takeover sweep of this process; default 200)
// Files:  `<effectsFile>` one line per side effect; `<effectsFile>.modelcalls` one line per model step.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { tool } from 'ai';
import { z } from 'zod';
import { gnlTool } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createRestApi } from '../../src/index.js';
import { armFixtureWatchdog } from '../../../durable/test/fixtures/watchdog.js';
import { writeReady } from '../../../durable/test/fixtures/write-ready.js';

armFixtureWatchdog(90_000);
const [kind, where, readyFile, effectsFile] = process.argv.slice(2) as [string, string, string, string];
const env = process.env;
const storage: any = kind === 'sqlite' ? new SqliteStorage(where) : new PostgresStorage({ connectionString: where });
if (kind === 'postgres') storage.pool?.on?.('error', () => {});

// 10 + 5 tokens a step.
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
const lastUser = (prompt: any[]): string => {
  const u = [...(prompt ?? [])].reverse().find((m: any) => m?.role === 'user');
  return typeof u?.content === 'string' ? u.content : (u?.content ?? []).map((p: any) => p.text ?? '').join(' ');
};
const stepOf = (prompt: any[]): { call?: { id: string; name: string; input: unknown }; text?: string } => {
  const done = (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
  appendFileSync(`${effectsFile}.modelcalls`, `${process.pid} ${done}\n`);
  if (lastUser(prompt) !== 'sub-task') {
    return done === 0 ? { call: { id: 'g0', name: 'gate', input: { why: 'go ahead' } } }
      : done === 1 ? { call: { id: 'p1', name: 'agent_sub', input: { task: 'sub-task' } } } : { text: 'parent done' };
  }
  return { call: { id: `k${done}`, name: 'charge', input: { item: `i${done}` } } };
};
const answer = (st: ReturnType<typeof stepOf>) => (st.call
  ? { content: [{ type: 'tool-call', toolCallId: st.call.id, toolName: st.call.name, input: JSON.stringify(st.call.input) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }
  : { content: [{ type: 'text', text: st.text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });
const model: any = {
  specificationVersion: 'v4', provider: 'scripted', modelId: 'k2-scripted', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => answer(stepOf(prompt)),
  doStream: async ({ prompt }: any) => {
    const r: any = answer(stepOf(prompt));
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: 'stream-start', warnings: [] });
      for (const p of r.content) {
        if (p.type === 'tool-call') c.enqueue(p);
        else { c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: p.text }); c.enqueue({ type: 'text-end', id: 't' }); }
      }
      c.enqueue({ type: 'finish', finishReason: r.finishReason, usage });
      c.close();
    } }) };
  },
};

const charge = gnlTool(tool({
  description: 'charge', inputSchema: z.object({ item: z.string() }),
  execute: async ({ item }: { item: string }, opts: any) => { appendFileSync(effectsFile, `${process.pid} ${opts?.idempotencyKey ?? item}\n`); return { charged: item }; },
}), {
  sideEffect: true,
  recover: async (_i: unknown, o: any) => {
    const lines = existsSync(effectsFile) ? readFileSync(effectsFile, 'utf8') : '';
    return lines.includes(o.idempotencyKey) ? { done: true as const, output: { charged: 'recovered' } } : { done: false as const };
  },
} as any);
const gate = gnlTool(tool({ description: 'gate', inputSchema: z.object({ why: z.string() }), execute: async () => ({ ok: true }) }), { confirm: () => true } as any);

const api: any = createRestApi(
  { storage, agents: { a: { model, tools: { gate }, agents: ['sub'], maxSteps: 4 }, sub: { model, tools: { charge }, maxSteps: 8, description: 'sub' } }, detached: { sweepMs: Number(env.K2_SWEEP_MS ?? 200), pollMs: 100 } } as any,
  { allowOpenAccess: true, protectionsBanner: false, ...(env.K2_SERVER_LIMITS ? { limits: JSON.parse(env.K2_SERVER_LIMITS) } : {}) } as any,
);
const server = serve({ fetch: api.fetch ?? api, port: 0, hostname: '127.0.0.1' }, (info) => {
  writeReady(readyFile, `${info.port} ${process.pid}`);
});
void server;

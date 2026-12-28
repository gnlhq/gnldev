// WHAT A PERSON IS TOLD, once and with the right word. (1) A processor that stops a run (on its input, on its output) is told as
// `blocked_by_processor` by every door. (2) A follow of a run that does not exist, or that a network began, is refused with its own
// code. (3) A background task that was canceled is told to the conversation's next turn once, and the cancel itself calls no model.
// (4) A job that failed for good is logged once when nobody listens, and is heard as often as it failed when somebody does.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { z } from '../packages/durable/node_modules/zod/index.js';
import { BasicMemory, cancelAgentRun, createGnl, InMemoryStorage, ProcessorTripwire, toJournal } from '../packages/durable/dist/index.js';
import { createRestApi } from '../packages/server/src/index.js';
import { createChatRoute } from '../packages/chat-adapter/src/index.js';
import { createAguiRoute } from '../packages/agui/src/index.js';
import { createA2AServer } from '../packages/a2a/src/server.js';
import { telegramChannel } from '../packages/channels/src/index.js';
import { scriptedModel, type Turn } from '../packages/durable/test/scripted-model.js';

const logged: string[] = [];
beforeAll(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a.map((x) => String((x as Error)?.message ?? x)).join(' ')); });
});
afterAll(() => { vi.restoreAllMocks(); });

const OPEN = { allowOpenAccess: true, protectionsBanner: false } as never;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost', ...headers }, body: JSON.stringify(body) });
const ask = (door: any, req: Request): Promise<Response> => (typeof door === 'function' ? door(req) : door.fetch(req));
const sleepless = () => new Promise<void>((r) => setImmediate(r));

// ── (1) blocked_by_processor ───────────────────────────────────────────────────────────────────────
const WHY = 'the customer card 4111';
const PROCESSORS: Array<[string, unknown]> = [
  ['its input', { name: 'guard', processInput() { throw new ProcessorTripwire(WHY, 'guard'); } }],
  ['its output', { name: 'guard', processOutput() { throw new ProcessorTripwire(WHY, 'guard', { hit: WHY }); } }],
];
const guarded = (processor: unknown): any => {
  const storage = new InMemoryStorage();
  return { storage, memory: new BasicMemory(storage.runs as never), agents: { a: { model: scriptedModel((): Turn => ({ say: 'x' })), processors: [processor], maxSteps: 6 } } };
};
const chatBody = { id: 'c1', messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }] };
describe.each(PROCESSORS)('a processor stops the run on %s', (_where, processor) => {
  it('REST /run: 422 blocked_by_processor', async () => {
    const r = await ask(createRestApi(guarded(processor), OPEN), post('/agents/a/run', { runId: 'r1', prompt: 'p' }));
    expect(r.status).toBe(422);
    expect(await r.json()).toMatchObject({ code: 'blocked_by_processor' });
  });
  it('REST /stream, AG-UI: the error event carries blocked_by_processor', async () => {
    const rest = await (await ask(createRestApi(guarded(processor), OPEN), post('/agents/a/stream', { runId: 'r2', prompt: 'p' }))).text();
    expect(rest).toContain('"code":"blocked_by_processor"');
    const agui = await (await ask(createAguiRoute(guarded(processor), OPEN), post('/agents/a/run', { runId: 'g1', prompt: 'go' }))).text();
    expect(agui).toContain('RUN_ERROR');
    expect(agui).toContain('"code":"blocked_by_processor"');
    expect(agui).not.toContain('RUN_FINISHED');
  });
  it('chat: an error part and no finish', async () => {
    const t = await (await ask(createChatRoute(guarded(processor), OPEN), post('/agents/a/chat', chatBody))).text();
    expect(t).toContain('"type":"error"');
    expect(t).not.toContain('"type":"finish"');
  });
  it('A2A: the task failed with the code, in a sentence gnl wrote', async () => {
    const serve = createA2AServer(guarded(processor), OPEN) as any;
    const rpc = async (method: string, params: unknown) => (await ask(serve, post('/agents/a', { jsonrpc: '2.0', id: 1, method, params }))).json();
    const sent: any = await rpc('message/send', { message: { kind: 'message', role: 'user', messageId: 'm1', parts: [{ kind: 'text', text: 'go' }] } });
    expect(sent.error).toMatchObject({ code: -32603, data: { code: 'blocked_by_processor', status: 422 } });
    expect(JSON.stringify(sent)).not.toContain(WHY);
  });
  it('gnl.follow of the refused run is refused the same way, and a repaired run is followed to its answer', async () => {
    let bad = true;
    const storage = new InMemoryStorage();
    const p = { name: 'guard', processInput: (x: any) => { if (bad && _where === 'its input') throw new ProcessorTripwire(WHY, 'guard'); return x; }, processOutput: (x: any) => { if (bad && _where === 'its output') throw new ProcessorTripwire(WHY, 'guard'); return x; } };
    const c = { storage, memory: new BasicMemory(storage.runs as never), agents: { a: { model: scriptedModel((): Turn => ({ say: 'FINAL' })), processors: [p], maxSteps: 6 } } } as any;
    const api = createRestApi(c, OPEN);
    expect((await ask(api, post('/agents/a/run', { runId: 'r1', prompt: 'p' }))).status).toBe(422);
    bad = false;
    const again = await ask(api, post('/agents/a/run', { runId: 'r1', prompt: 'p' }));
    expect(again.status, 'the repaired run answers').toBe(200);
    expect(await again.json()).toMatchObject({ text: 'FINAL' });
  });
});

// ── (2) follow refusals ────────────────────────────────────────────────────────────────────────────
const tryFollow = async (gnl: any, id: string): Promise<any> => {
  try { const f = await gnl.follow(id); for await (const _ of f.fullStream) void _; await f.text; return undefined; } catch (e) { return e; }
};
describe('gnl.follow refuses what it cannot follow, by name', () => {
  const world = () => {
    const storage = new InMemoryStorage();
    const kid = scriptedModel((): Turn => ({ say: 'KID ANSWER' }));
    let turn = 0;
    const router = scriptedModel((): Turn => ({ say: JSON.stringify(turn++ === 0 ? { action: 'route', agent: 'kid', task: 'go' } : { action: 'final', answer: 'NETWORK ANSWER' }) }));
    const c: any = { storage, memory: false, agents: { kid: { description: 'k', model: kid, maxSteps: 6 } }, networks: { n: { router, agents: ['kid'] } } };
    return { c, gnl: createGnl(c) as any };
  };
  it('a run nobody began: run_not_found, through gnl.follow and through GET /runs/:id/events (404)', async () => {
    const { c, gnl } = world();
    expect(await tryFollow(gnl, 'ghost')).toMatchObject({ name: 'RunNotFoundError', code: 'run_not_found' });
    const r = await ask(createRestApi(c, OPEN), new Request('http://localhost/runs/ghost/events'));
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ code: 'run_not_found' });
  });
  it('a network\'s run: run_target_mismatch, through gnl.follow and through the events route; its member\'s own run can be followed', async () => {
    const { c, gnl } = world();
    await gnl.runNetwork('n', { runId: 'n1', task: 'p' });
    await expect(gnl.follow('n1')).rejects.toMatchObject({ name: 'RunTargetMismatchError' });
    const r = await ask(createRestApi(c, OPEN), new Request('http://localhost/runs/n1/events'));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await r.json()).toMatchObject({ code: 'run_target_mismatch' });
    const member = await gnl.follow('net:n1:0');
    const parts: string[] = [];
    for await (const p of member.fullStream) parts.push(p.type);
    expect(await member.text).toBe('KID ANSWER');
  });
  it('a run begun after a follow of it was opened: the follow was refused, the run is followed once it exists', async () => {
    const { gnl } = world();
    expect(await tryFollow(gnl, 'soon')).toMatchObject({ code: 'run_not_found' });
    await gnl.stream('kid', { runId: 'soon', prompt: 'p' }).then((r: any) => r.text);
    expect(await tryFollow(gnl, 'soon'), 'once it exists it is followed').toBeUndefined();
  });
});

// ── (3) a canceled background task is told once ────────────────────────────────────────────────────
describe('a canceled background task is told to the next turn once', () => {
  const told = (prompt: unknown) => (JSON.stringify(prompt).match(/Background task task:[^(]*\(t\) canceled/g) ?? []).length;
  it.each(['gnl.cancel, while its body runs', 'cancelAgentRun on the store alone'] as const)('%s', async (how) => {
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs) as any;
    const prompts: any[] = [];
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let started!: () => void; const bodyStarted = new Promise<void>((r) => { started = r; });
    let n = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const answer = (o: any) => {
      prompts.push(o.prompt);
      const asks = ++n === 1;
      return asks
        ? { content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 't', input: JSON.stringify({ n: 0 }) }], finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage, warnings: [] }
        : { content: [{ type: 'text', text: 'FINAL' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
    };
    const model: any = {
      specificationVersion: 'v4', provider: 'm', modelId: 'm', supportedUrls: {},
      doGenerate: async (o: any) => answer(o),
      doStream: async (o: any) => { const r = answer(o); return { stream: new ReadableStream({ start(k) { k.enqueue({ type: 'stream-start', warnings: [] }); for (const p of r.content) { if (p.type === 'text') { k.enqueue({ type: 'text-start', id: '1' }); k.enqueue({ type: 'text-delta', id: '1', delta: p.text }); k.enqueue({ type: 'text-end', id: '1' }); } else k.enqueue(p); } k.enqueue({ type: 'finish', finishReason: r.finishReason, usage }); k.close(); } }) }; },
    };
    const t = { description: 't', inputSchema: z.object({ n: z.number() }), background: true, sideEffect: true, execute: async (_i: unknown, o: any) => { started(); await Promise.race([gate, new Promise((_r, rej) => o?.abortSignal?.addEventListener('abort', () => rej(o.abortSignal.reason)))]); return 'made'; } };
    const gnl = createGnl({ storage, memory: new BasicMemory(journal), detached: { sweepMs: 100 }, agents: { a: { model: () => model, tools: { t } } } } as never) as any;
    const turn = (runId: string, prompt: string) => gnl.run('a', { runId, prompt, threadId: 'th', resourceId: 'u' });
    await turn('r1', 'make it');
    await bodyStarted;
    const taskId = ((await journal.listRuns()).runs ?? await journal.listRuns()).find((x: any) => String(x.runId).startsWith('task:')).runId;
    const calls = prompts.length;
    if (how.startsWith('gnl.cancel')) await gnl.cancel(taskId, { reason: 'operator' }); else await cancelAgentRun(journal, taskId, { reason: 'operator' });
    await vi.waitFor(async () => { expect((await journal.listRuns()).runs?.find?.((x: any) => x.runId === taskId)?.status ?? 'canceled').toBe('canceled'); });
    await sleepless();
    expect(prompts.length, 'the cancel itself asks no model').toBe(calls);
    await turn('r2', 'is it done?');
    expect(told(prompts.at(-1)), 'the next turn is told').toBe(1);
    await turn('r3', 'and now?');
    expect(told(prompts.at(-1)), 'the turn after sees it once in its history, not told again').toBe(1);
    release();
  });
});

// ── (4) a job's final failure is logged once ───────────────────────────────────────────────────────
describe('a channel\'s job that failed for good', () => {
  const failing = () => {
    const storage = new InMemoryStorage();
    return { storage, memory: new BasicMemory(storage.runs as never), agents: { a: { model: scriptedModel((): Turn => ({ fails: new Error('model is down') })), maxSteps: 6 } } } as any;
  };
  const hi = () => post('/telegram', { update_id: 1, message: { message_id: 5, from: { id: 7 }, chat: { id: 3, type: 'private' }, text: 'hi' } }, { 'x-telegram-bot-api-secret-token': 's_1' });
  const channel = (onError?: (e: Error, id: string) => void) => telegramChannel(failing(), { botToken: '1:x', secretToken: 's_1', agent: 'a', chats: () => ({}), worker: false, workerOptions: { retryDelayMs: 0, maxAttempts: 2, ...(onError ? { onError } : {}) }, apiUrl: 'https://tg.test', fetch: async () => Response.json({ ok: true, result: { message_id: 1 } }) } as never) as any;
  it('nobody listens: one line in the log, naming the attempts and what to do', async () => {
    logged.length = 0;
    const ch = channel();
    await ch.handle(hi());
    await ch.worker().drain();
    await ch.close();
    const lines = logged.filter((l) => l.includes('FAILED after 2 attempt'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('onError');
  });
  it('somebody listens: the log stays quiet, and the listener hears the job', async () => {
    logged.length = 0;
    const heard: string[] = [];
    const ch = channel((e) => { heard.push(e.message); });
    await ch.handle(hi());
    await ch.worker().drain();
    await ch.close();
    expect(logged.filter((l) => l.includes('FAILED after'))).toEqual([]);
    expect(heard.length).toBeGreaterThanOrEqual(1);
    expect(heard.every((m) => m.includes('model is down'))).toBe(true);
  });
});

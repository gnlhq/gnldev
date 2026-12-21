// A provider that answers with a principal object that has NO usable id (a "nameless" principal) is a caller the engine
// cannot hold to a name. The standalone doors — chat (both construction forms), AG-UI and A2A — treat it as signed out:
// they answer 401/403 and the model is not called, in every NODE_ENV, unless the door chose `allowOpenAccess: true`, in
// which case it is served under the host rule (decision K-8, ruling W3).
//
// Why a file of its own: the single per-request rule (`refusesSignedOut` in packages/auth/src/closed-door.ts) reads a
// nameless principal as signed out. Neutralising that reading (mutation N1) left every earlier acceptance test green,
// because they only ever used an `identify` that answers `undefined`.
//
// PROPOSED SURFACE: none beyond the decision.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal, createGnl } from '../packages/durable/dist/index.js';
import { createChatRoute } from '../packages/chat-adapter/src/index.js';
import { createAguiRoute } from '../packages/agui/src/index.js';
import { createA2AServer } from '../packages/a2a/src/server.js';

const NODE_ENVS: (string | undefined)[] = [undefined, 'production', 'Production', 'prod', 'staging', 'development'];
const label = (v: string | undefined) => (v === undefined ? '(unset)' : v);
const setEnv = (v: string | undefined) => { if (v === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = v; };
const savedEnv = process.env.NODE_ENV;
afterEach(() => { setEnv(savedEnv); vi.restoreAllMocks(); });

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
function mk() {
  const calls = { n: 0 };
  const model: any = {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { calls.n++; return { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }; },
    doStream: async () => {
      calls.n++;
      return { stream: new ReadableStream({ start(c) { for (const p of [{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'ok' }, { type: 'text-end', id: '1' }, { type: 'finish', finishReason: 'stop', usage }]) c.enqueue(p); c.close(); } }) };
    },
  };
  return { calls, config: (): any => ({ journal: new InMemoryJournal(), agents: { echo: { model } } }) };
}

/** Principals the engine cannot hold to a name: no id, an empty id, nothing at all but roles. */
const NAMELESS: [string, unknown][] = [
  ['roles only, no kind, no id', { roles: ['admin'] }],
  ['a subject with no id', { kind: 'subject', roles: [] }],
  ['a subject with an empty id', { kind: 'subject', id: '', roles: [] }],
  ['an empty object', {}],
];

const json = { 'content-type': 'application/json' };
const chatBody = JSON.stringify({ messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] });
const aguiBody = JSON.stringify({ threadId: 't', runId: 'r-1', messages: [{ id: 'm1', role: 'user', content: 'hi' }], tools: [], context: [], state: {}, forwardedProps: {} });
const a2aBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { kind: 'message', messageId: 'm-1', role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } });

interface Door { name: string; build: (o: Record<string, unknown>, m: ReturnType<typeof mk>) => any; url: string; init: RequestInit }
const DOORS: Door[] = [
  { name: 'createChatRoute(config)', build: (o, m) => createChatRoute(m.config(), o as never), url: 'http://localhost/agents/echo/chat', init: { method: 'POST', headers: { ...json, host: 'localhost' }, body: chatBody } },
  { name: 'createChatRoute({ gnl })', build: (o, m) => createChatRoute({ gnl: createGnl(m.config()) }, o as never), url: 'http://localhost/agents/echo/chat', init: { method: 'POST', headers: { ...json, host: 'localhost' }, body: chatBody } },
  { name: 'createAguiRoute(config)', build: (o, m) => createAguiRoute(m.config(), o as never), url: 'http://localhost/agents/echo/run', init: { method: 'POST', headers: { ...json, host: 'localhost' }, body: aguiBody } },
  { name: 'createA2AServer(config)', build: (o, m) => createA2AServer(m.config(), o as never), url: 'http://localhost/agents/echo', init: { method: 'POST', headers: { ...json, host: 'localhost' }, body: a2aBody } },
];

const build = (d: Door, o: Record<string, unknown>, m: ReturnType<typeof mk>) => {
  for (const k of ['warn', 'error', 'log'] as const) vi.spyOn(console, k).mockImplementation(() => {});
  return d.build(o, m);
};
const send = async (h: any, d: Door, init: RequestInit = d.init) => {
  const res: Response = await (h.fetch ? h.fetch(new Request(d.url, init)) : h(new Request(d.url, init)));
  await res.text();
  return res;
};
const rows = DOORS.flatMap((d) => NAMELESS.flatMap(([l, p]) => NODE_ENVS.map((e) => [d.name, l, label(e), d, p, e] as const)));

describe('a nameless principal is signed out on the standalone doors', () => {
  it.each(rows)('%s · %s · NODE_ENV=%s · refused, and the model is not called', async (_n, _l, _e, d, principal, env) => {
    setEnv(env);
    const m = mk();
    const h = build(d, { identify: async () => principal }, m);
    const res = await send(h, d);
    expect([401, 403], `${d.name}: a nameless principal was served (${res.status})`).toContain(res.status);
    expect(m.calls.n, 'the model ran for a caller nobody could name').toBe(0);
  });

  it.each(rows)('%s · %s · NODE_ENV=%s · allowOpenAccess: true serves it under the host rule', async (_n, _l, _e, d, principal, env) => {
    setEnv(env);
    const m = mk();
    const h = build(d, { identify: async () => principal, allowOpenAccess: true }, m);
    expect((await send(h, d)).status, 'localhost').toBe(200);
    const rebound = await send(h, d, { ...d.init, headers: { ...(d.init.headers as Record<string, string>), host: 'evil.example' } });
    expect(rebound.status, 'a rebound host name is still refused by the host rule').toBe(403);
  });

  it.each(DOORS.map((d) => [d.name, d] as const))('%s · a NAMED principal is served (sibling, green today)', async (_n, d) => {
    setEnv(undefined);
    const m = mk();
    const h = build(d, { identify: async () => ({ kind: 'subject', id: 'user-1', roles: [] }) }, m);
    expect((await send(h, d)).status).toBe(200);
  });
});

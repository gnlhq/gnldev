// Every door starts CLOSED when nothing says who the caller is, in every environment.
//
// Today the refusal depends on the literal string `NODE_ENV === 'production'` (auth gate.ts, door.ts), so
// `Production`, `prod`, `staging`, an unset or an empty NODE_ENV all start a door that serves anyone, and the
// A2A and MCP doors do not ask at all. The approved rule: no provider -> refuse to start, whatever NODE_ENV says;
// open access is ONE named, explicit option (`allowOpenAccess: true`) and prints a warning at startup. All six doors
// (REST, chat, AG-UI, A2A, Studio) answer the same way, however they are constructed. MCP is NOT in this file: a
// stdio or in-process MCP server needs no identity (its process boundary is the trust boundary), so MCP is refused where
// it is reached over HTTP — see packages/mcp/test/k8-mcp-http-fails-closed.test.ts.
//
// PROPOSED SURFACE (the smallest shape the decision text states; nothing else is assumed):
//   1. `allowOpenAccess?: boolean` on createChatRoute, createAguiRoute and createA2AServer — the name
//      createRestApi / createStudioApp / makeGate already use (packages/auth/src/gate.ts GateOptions), so one vocabulary.
//      Only the value `true` is the opt-in.
//   2. A door with NO provider means: no `auth` (REST, Studio) / no `identify` (chat, AG-UI, A2A; `authorize` is optional).
//   3. The refusal is thrown synchronously where the door is built, as one error type for every door and every NODE_ENV,
//      with a message that names `allowOpenAccess` and a way to configure a provider (auth / identify).
//   4. The startup warning of the opt-in is emitted through `console.warn` (the channel makeGate and createMcpServer use
//      for their warnings) while the door is being BUILT, not on the first request.
// The tests do not assume a new error class: they only require that the class is the same everywhere.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal, createGnl } from '../packages/durable/dist/index.js';
import { roleAuth } from '../packages/auth/src/index.js';
import { createRestApi } from '../packages/server/src/index.js';
import { createStudioApp, createStudioApi, createStudioRunner } from '../packages/studio/src/index.js';
import { createChatRoute, chatSurface } from '../packages/chat-adapter/src/index.js';
import { createAguiRoute, aguiSurface } from '../packages/agui/src/index.js';
import { createA2AServer } from '../packages/a2a/src/server.js';

const NODE_ENVS: (string | undefined)[] = [undefined, 'production', 'Production', 'prod', 'staging', 'development'];
const label = (v: string | undefined) => (v === undefined ? '(unset)' : v);

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const textModel = (): any => ({
  specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }),
  doStream: async () => ({
    stream: new ReadableStream({
      start(c) {
        for (const p of [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'ok' }, { type: 'text-end', id: '1' },
          { type: 'finish', finishReason: 'stop', usage },
        ]) c.enqueue(p);
        c.close();
      },
    }),
  }),
});
const config = (): any => ({ journal: new InMemoryJournal(), agents: { echo: { model: textModel(), description: 'echo' } } });
const ADMIN = 'Bearer adm-secret';
const provider = () => roleAuth({ admin: { token: 'adm-secret' } })!;

type Opts = Record<string, unknown>;
interface Path {
  door: 'rest' | 'chat' | 'agui' | 'a2a' | 'studio';
  /** How this door is constructed or mounted. Every public way is listed, so none can be left ungated. */
  path: string;
  /** `opts` = the extra options for this construction (opt-in or provider wiring is merged in by the caller). */
  build: (opts: Opts) => unknown;
}

const PATHS: Path[] = [
  { door: 'rest', path: 'createRestApi(config)', build: (o) => createRestApi(config(), o as never) },
  { door: 'rest', path: 'createRestApi(config, { surfaces: [chatSurface(), aguiSurface()] })', build: (o) => createRestApi(config(), { ...o, surfaces: [chatSurface(), aguiSurface()] } as never) },
  { door: 'chat', path: 'createChatRoute(config)', build: (o) => createChatRoute(config(), o as never) },
  { door: 'chat', path: 'createChatRoute({ gnl })', build: (o) => createChatRoute({ gnl: createGnl(config()) }, o as never) },
  { door: 'agui', path: 'createAguiRoute(config)', build: (o) => createAguiRoute(config(), o as never) },
  { door: 'a2a', path: 'createA2AServer(config)', build: (o) => createA2AServer(config(), o as never) },
  { door: 'studio', path: 'createStudioApp({ reader, gnl })', build: (o) => { const c = config(); return createStudioApp({ reader: c.journal, gnl: createStudioRunner(createGnl(c), c), ...o } as never); } },
  { door: 'studio', path: 'createStudioApp(reader)', build: (o) => (Object.keys(o).length ? createStudioApp({ reader: new InMemoryJournal(), ...o } as never) : createStudioApp(new InMemoryJournal() as never)) },
  { door: 'studio', path: 'createStudioApi({ reader })', build: (o) => createStudioApi({ reader: new InMemoryJournal(), ...o } as never) },
];

/** What a caller must add so the door counts as having a provider. */
function withProvider(p: Path): Opts {
  const auth = provider();
  switch (p.door) {
    case 'rest': case 'studio': return { auth };
    case 'chat': case 'agui': case 'a2a': return { identify: (req: Request) => auth.authenticate(req), authorize: auth.authorize.bind(auth) };
  }
}

function setEnv(v: string | undefined) {
  if (v === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = v;
}
const savedEnv = process.env.NODE_ENV;
afterEach(() => { setEnv(savedEnv); vi.restoreAllMocks(); });

/** Build under a NODE_ENV value with the console quiet; report the error (if any) and the warnings (if any). */
function tryBuild(p: Path, env: string | undefined, opts: Opts) {
  setEnv(env);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let error: unknown;
  let built: any;
  try { built = p.build(opts); } catch (e) { error = e; }
  const warnings = warn.mock.calls.map((c) => c.map(String).join(' '));
  vi.restoreAllMocks();
  return { error, built, warnings };
}

const cells = PATHS.flatMap((p) => NODE_ENVS.map((env) => [p.door, p.path, env, p] as const));

describe('no provider and no opt-in: the door refuses to start in every environment', () => {
  it.each(cells)('%s · %s · NODE_ENV=%s', (_door, _path, env, p) => {
    const { error } = tryBuild(p, env, {});
    expect(error, `${p.path} started with NODE_ENV=${label(env)}, no provider and no opt-in`).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message, 'names the explicit opt-in').toContain('allowOpenAccess');
    expect(message, 'names the other way out: configure a provider').toMatch(/\b(auth|identify|provider)\b/i);
  });

  it('one error type for every door and every NODE_ENV, and one message per door whatever NODE_ENV is', () => {
    const types = new Set<string>();
    const messagesByPath = new Map<string, Set<string>>();
    for (const [, , env, p] of cells) {
      const { error } = tryBuild(p, env, {});
      if (!(error instanceof Error)) { types.add('(started)'); continue; }
      types.add(error.constructor.name);
      (messagesByPath.get(p.path) ?? messagesByPath.set(p.path, new Set()).get(p.path)!).add(error.message);
    }
    expect([...types], 'every cell must refuse with the same error class').toHaveLength(1);
    expect(types.has('(started)')).toBe(false);
    for (const [path, msgs] of messagesByPath) expect(msgs.size, `${path}: the message must not depend on NODE_ENV`).toBe(1);
  });

  it.each(PATHS.map((p) => [p.door, p.path, p] as const))('%s · %s · only the value true is an opt-in', (_door, _path, p) => {
    for (const bad of [false, undefined, 'true', 1]) {
      const { error } = tryBuild(p, undefined, { allowOpenAccess: bad });
      expect(error, `allowOpenAccess: ${JSON.stringify(bad)} must not open the door`).toBeInstanceOf(Error);
    }
  });

  it.each(PATHS.map((p) => [p.door, p.path, p] as const))('%s · %s · an empty or whitespace NODE_ENV does not open it either', (_door, _path, p) => {
    for (const env of ['', ' ']) expect(tryBuild(p, env, {}).error, `NODE_ENV=${JSON.stringify(env)}`).toBeInstanceOf(Error);
  });
});

describe('the explicit opt-in: every door starts, in every environment, and says so', () => {
  it.each(cells)('%s · %s · NODE_ENV=%s', (_door, _path, env, p) => {
    const { error } = tryBuild(p, env, { allowOpenAccess: true });
    expect(error, `${p.path} must start with allowOpenAccess: true under NODE_ENV=${label(env)}`).toBeUndefined();
  });

  it.each(cells)('%s · %s · NODE_ENV=%s · a warning is emitted at startup, before any request', (_door, _path, env, p) => {
    const { warnings } = tryBuild(p, env, { allowOpenAccess: true });
    expect(warnings.some((w) => /open/i.test(w)), `no startup warning about open access; console.warn got: ${JSON.stringify(warnings)}`).toBe(true);
  });
});

describe('a provider is configured: nothing changes (sibling, green today)', () => {
  it.each(cells)('%s · %s · NODE_ENV=%s · starts and does not warn about open access', (_door, _path, env, p) => {
    const { error, warnings } = tryBuild(p, env, withProvider(p));
    expect(error, `${p.path} with a provider must start under NODE_ENV=${label(env)}`).toBeUndefined();
    expect(warnings.filter((w) => /open/i.test(w)), 'a door with a provider has nothing to warn about').toEqual([]);
  });

  const call = (h: any, url: string, init?: RequestInit) => (h.fetch ? h.fetch(new Request(url, init)) : h(new Request(url, init))) as Promise<Response>;
  const json = { 'content-type': 'application/json' };
  const chatBody = JSON.stringify({ messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] });
  const aguiBody = JSON.stringify({ threadId: 't', runId: 'r-1', messages: [{ id: 'm1', role: 'user', content: 'hi' }], tools: [], context: [], state: {}, forwardedProps: {} });
  const a2aBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { kind: 'message', messageId: 'm-1', role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } });
  const REQUESTS: Record<string, { url: string; init?: RequestInit }> = {
    'createRestApi(config)': { url: 'http://localhost/agents' },
    'createChatRoute(config)': { url: 'http://localhost/agents/echo/chat', init: { method: 'POST', headers: json, body: chatBody } },
    'createAguiRoute(config)': { url: 'http://localhost/agents/echo/run', init: { method: 'POST', headers: json, body: aguiBody } },
    'createA2AServer(config)': { url: 'http://localhost/agents/echo', init: { method: 'POST', headers: json, body: a2aBody } },
    'createStudioApp({ reader, gnl })': { url: 'http://localhost/api/agents' },
  };

  it.each(Object.keys(REQUESTS).flatMap((k) => NODE_ENVS.map((env) => [k, env] as const)))('%s · NODE_ENV=%s · a request without credentials is rejected, an authenticated one is served', async (key, env) => {
    const p = PATHS.find((x) => x.path === key)!;
    const { error, built } = tryBuild(p, env, withProvider(p));
    expect(error).toBeUndefined();
    setEnv(env);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, init } = REQUESTS[key]!;
    const anonymous = await call(built, url, init);
    expect([401, 403], `${key}: an unauthenticated request must be rejected`).toContain(anonymous.status);
    const served = await call(built, url, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: ADMIN } });
    await served.text();
    expect(served.status, `${key}: an authenticated request must be served`).toBe(200);
  });

});

describe('with the opt-in and no provider, the door serves (open access stays possible)', () => {
  const call = (h: any, url: string, init?: RequestInit) => (h.fetch ? h.fetch(new Request(url, init)) : h(new Request(url, init))) as Promise<Response>;
  const json = { 'content-type': 'application/json' };
  const chatBody = JSON.stringify({ messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] });
  const aguiBody = JSON.stringify({ threadId: 't', runId: 'r-1', messages: [{ id: 'm1', role: 'user', content: 'hi' }], tools: [], context: [], state: {}, forwardedProps: {} });
  const a2aBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { kind: 'message', messageId: 'm-1', role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } });
  const REQUESTS: Record<string, { url: string; init?: RequestInit }> = {
    'createRestApi(config)': { url: 'http://localhost/agents' },
    'createChatRoute(config)': { url: 'http://localhost/agents/echo/chat', init: { method: 'POST', headers: json, body: chatBody } },
    'createAguiRoute(config)': { url: 'http://localhost/agents/echo/run', init: { method: 'POST', headers: json, body: aguiBody } },
    'createA2AServer(config)': { url: 'http://localhost/agents/echo', init: { method: 'POST', headers: json, body: a2aBody } },
    'createStudioApp({ reader, gnl })': { url: 'http://localhost/api/agents' },
  };
  it.each(Object.keys(REQUESTS).flatMap((k) => NODE_ENVS.map((env) => [k, env] as const)))('%s · NODE_ENV=%s', async (key, env) => {
    const p = PATHS.find((x) => x.path === key)!;
    const { error, built } = tryBuild(p, env, { allowOpenAccess: true });
    expect(error).toBeUndefined();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { url, init } = REQUESTS[key]!;
    const res = await call(built, url, init);
    await res.text();
    expect(res.status).toBe(200);
  });

});

// A provider is configured but identifies nobody (`identify` answers undefined for a request with no credential): the
// door STARTS, and a request that carries no identity is REJECTED — unless `allowOpenAccess: true`.
// REST and Studio take a provider whose `authenticate` answers null; today they reject (green). The standalone doors
// take `identify`; today they serve the anonymous caller as nobody when it comes from localhost (red).
describe('a provider that identifies nobody does not open the door', () => {
  const nobody = (): any => ({
    authenticate: async () => null,
    authorize: async (principal: unknown) => (principal ? { allow: true } : { allow: false, status: 401, reason: 'unauthenticated' }),
  });
  const standalone = (o: Opts) => ({ identify: async () => undefined, ...o });
  const call = (h: any, url: string, init?: RequestInit) => (h.fetch ? h.fetch(new Request(url, init)) : h(new Request(url, init))) as Promise<Response>;
  const json = { 'content-type': 'application/json' };
  const chatBody = JSON.stringify({ messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }] });
  const aguiBody = JSON.stringify({ threadId: 't', runId: 'r-1', messages: [{ id: 'm1', role: 'user', content: 'hi' }], tools: [], context: [], state: {}, forwardedProps: {} });
  const a2aBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { kind: 'message', messageId: 'm-1', role: 'user', parts: [{ kind: 'text', text: 'hi' }] } } });
  const CASES: { key: string; opts: () => Opts; url: string; init?: RequestInit }[] = [
    { key: 'createRestApi(config)', opts: () => ({ auth: nobody() }), url: 'http://localhost/agents' },
    { key: 'createStudioApp({ reader, gnl })', opts: () => ({ auth: nobody() }), url: 'http://localhost/api/agents' },
    { key: 'createChatRoute(config)', opts: () => standalone({}), url: 'http://localhost/agents/echo/chat', init: { method: 'POST', headers: json, body: chatBody } },
    { key: 'createChatRoute({ gnl })', opts: () => standalone({}), url: 'http://localhost/agents/echo/chat', init: { method: 'POST', headers: json, body: chatBody } },
    { key: 'createAguiRoute(config)', opts: () => standalone({}), url: 'http://localhost/agents/echo/run', init: { method: 'POST', headers: json, body: aguiBody } },
    { key: 'createA2AServer(config)', opts: () => standalone({}), url: 'http://localhost/agents/echo', init: { method: 'POST', headers: json, body: a2aBody } },
  ];
  const rows = CASES.flatMap((c) => NODE_ENVS.map((env) => [c.key, env, c] as const));

  it.each(rows)('%s · NODE_ENV=%s · starts, and an anonymous request is rejected', async (key, env, c) => {
    const p = PATHS.find((x) => x.path === key)!;
    const { error, built } = tryBuild(p, env, c.opts());
    expect(error, `${key} must start: a provider is configured`).toBeUndefined();
    setEnv(env);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call(built, c.url, c.init);
    await res.text();
    expect([401, 403], `${key}: a request with no identity must be rejected, got ${res.status}`).toContain(res.status);
  });

  const standaloneRows = rows.filter(([, , c]) => !('auth' in c.opts()));
  it.each(standaloneRows)('%s · NODE_ENV=%s · allowOpenAccess: true serves the same request', async (key, env, c) => {
    const p = PATHS.find((x) => x.path === key)!;
    const { error, built } = tryBuild(p, env, { ...c.opts(), allowOpenAccess: true });
    expect(error, `${key} must start with the opt-in`).toBeUndefined();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call(built, c.url, c.init);
    await res.text();
    expect(res.status).toBe(200);
  });
});

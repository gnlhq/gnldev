// An MCP server with no identity is fine for its own process (stdio, in-process) and is refused where OTHER callers
// can reach it: over HTTP. Decision K-8, MCP part: no `identify` and no `allowOpenAccess: true` -> an HTTP message is
// refused in every NODE_ENV; `allowOpenAccess: true` serves it and warns where it is served; `identify` changes nothing.
//
// What is admitted TODAY, observed (not assumed): a message that arrives in an HTTP request (`caller.request`, which
// `serveMcp` fills from the transport's `extra.requestInfo`) with no `identify` is admitted when its Host is
// `localhost` or any IP address, in every NODE_ENV; a foreign Host name is already refused (`host_not_allowed`, the
// host rule, packages/mcp/test/open-door.test.ts K1). Over stdio / in process there is no request and the call runs.
//
// Ways an MCP server is served over HTTP in this repo (every one is covered here):
//   1. `serveMcp(server, new StreamableHTTPServerTransport(...))` — README "HTTP", examples/mcp-server/src/server.ts,
//      packages/mcp/test/http-transport.test.ts. Tested with a real node:http server and a real transport.
//   2. any other transport kind (SSE) reaches the server through the same `extra.requestInfo` -> `caller.request`
//      path; covered by the `callTool` / `listTools` cells that pass `caller.request` directly.
//   3. there is no Hono/REST mount of an MCP server (no `mcpSurface`): none to test.
//
// PROPOSED SURFACE:
//   - `allowOpenAccess?: boolean` on createMcpServer (the name REST/Studio already take; only `true` opens).
//   - Refusal: an Error (same class as the other doors') whose message names `allowOpenAccess` and `identify`. It may
//     come from `serveMcp` (the transport kind is known there) or from the first HTTP message (JSON-RPC error /
//     thrown error); these tests accept either place and require only that the tool never runs.
//   - The startup warning goes through `console.warn` while `serveMcp` is given an HTTP transport.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryJournal } from '@gnldev/durable';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createMcpServer, serveMcp } from '../src/server.js';
import { subject } from './principals.js';

const NODE_ENVS: (string | undefined)[] = [undefined, 'production', 'Production', 'prod', 'staging', 'development'];
const label = (v: string | undefined) => (v === undefined ? '(unset)' : v);
const setEnv = (v: string | undefined) => { if (v === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = v; };
const savedEnv = process.env.NODE_ENV;
afterEach(() => { setEnv(savedEnv); vi.restoreAllMocks(); });
const quiet = () => ({
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
});

function build(opts: Record<string, unknown> = {}) {
  const hits = { n: 0 };
  const server = createMcpServer({
    journal: new InMemoryJournal(),
    tools: { t: { description: 't', execute: async () => { hits.n++; return { ok: 1 }; } } },
    ...opts,
  } as never);
  return { server, hits };
}
const httpCaller = (url: string, headers: Record<string, string> = {}) => ({ request: new Request(url, { method: 'POST', headers }) });
// Addressed by `localhost` and by IP — the two names the host rule admits today.
const ADMITTED_TODAY = ['http://localhost:4111/mcp', 'http://127.0.0.1:4111/mcp', 'http://203.0.113.7:4111/mcp'];

describe('sibling (green today): no identity needed over stdio or in process', () => {
  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · an in-process call runs the tool', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build();
    await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k1', caller: {} } as never);
    await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k2' } as never);
    expect(hits.n).toBe(2);
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · a real SDK client over an in-memory (stdio-like) transport runs the tool', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serveMcp(server, serverTransport, { name: 'k8', version: '0.0.0' });
    const client = new Client({ name: 'c', version: '0.0.0' });
    await client.connect(clientTransport);
    await client.callTool({ name: 't', arguments: {} });
    expect(hits.n).toBe(1);
    await client.close();
  });
});

describe('an HTTP message with no identity is refused (no identify, no opt-in)', () => {
  const rows = ADMITTED_TODAY.flatMap((u) => NODE_ENVS.map((e) => [u, label(e), e] as const));

  it.each(rows)('%s · NODE_ENV=%s · callTool is refused and the tool does not run', async (url, _l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build();
    const err = await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k1', caller: httpCaller(url) } as never).then(() => undefined, (e) => e);
    expect(err, `${url} was admitted with no identity under NODE_ENV=${label(env)}`).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toContain('allowOpenAccess');
    expect(String((err as Error).message)).toContain('identify');
    expect(hits.n).toBe(0);
  });

  it.each(rows)('%s · NODE_ENV=%s · listTools is refused too (the list names every tool)', async (url, _l, env) => {
    setEnv(env); quiet();
    const { server } = build();
    const err = await server.listTools({ caller: httpCaller(url) } as never).then(() => undefined, (e) => e);
    expect(err, `${url}: tool list handed to an anonymous HTTP caller`).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toContain('allowOpenAccess');
  });

  it('one error class and one message whatever NODE_ENV and whichever name the request carries', async () => {
    const seen = new Set<string>();
    for (const url of ADMITTED_TODAY) for (const env of NODE_ENVS) {
      setEnv(env); quiet();
      const err = await build().server.callTool({ name: 't', arguments: {}, caller: httpCaller(url) } as never).then(() => undefined, (e) => e);
      seen.add(err instanceof Error ? `${err.constructor.name}: ${err.message.replace(/\d+\.\d+\.\d+\.\d+|localhost/g, '<host>')}` : '(admitted)');
    }
    expect([...seen], 'every cell must be refused with the same error').toHaveLength(1);
    expect(seen.has('(admitted)')).toBe(false);
  });

  it('only `true` is an opt-in', async () => {
    for (const bad of [false, undefined, 'true', 1]) {
      setEnv(undefined); quiet();
      let built; let err: unknown;
      try { built = build({ allowOpenAccess: bad }); } catch (e) { err = e; }
      if (!err) err = await built!.server.callTool({ name: 't', arguments: {}, caller: httpCaller(ADMITTED_TODAY[0]!) } as never).then(() => undefined, (e) => e);
      expect(err, `allowOpenAccess: ${JSON.stringify(bad)} must not open the HTTP door`).toBeInstanceOf(Error);
    }
  });
});

describe('with allowOpenAccess: true and no identify, HTTP serving works', () => {
  it.each(ADMITTED_TODAY.flatMap((u) => NODE_ENVS.map((e) => [u, label(e), e] as const)))('%s · NODE_ENV=%s · callTool runs the tool', async (url, _l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build({ allowOpenAccess: true });
    await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k1', caller: httpCaller(url) } as never);
    expect(hits.n).toBe(1);
  });
});

describe('with identify: unchanged (green today)', () => {
  it.each(ADMITTED_TODAY.flatMap((u) => NODE_ENVS.map((e) => [u, label(e), e] as const)))('%s · NODE_ENV=%s · a named caller is served, with no open-access warning', async (url, _l, env) => {
    setEnv(env);
    const { warn } = quiet();
    const { server, hits } = build({ identify: () => subject('acme') });
    await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k1', caller: httpCaller(url, { authorization: 'Bearer x' }) } as never);
    expect(hits.n).toBe(1);
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).filter((w) => /open access|allowOpenAccess/i.test(w))).toEqual([]);
  });
});

// RED today: a provider that is configured but identifies nobody (answer 3 of the decisions file).
describe('identify is configured but names nobody', () => {
  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · the door starts and the anonymous HTTP message is refused unless allowOpenAccess', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build({ identify: () => undefined });
    const err = await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k1', caller: httpCaller(ADMITTED_TODAY[0]!) } as never).then(() => undefined, (e) => e);
    expect(err, 'a configured provider that identifies nobody must not admit an anonymous HTTP message').toBeInstanceOf(Error);
    expect(hits.n).toBe(0);
    const open = build({ identify: () => undefined, allowOpenAccess: true });
    await open.server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k2', caller: httpCaller(ADMITTED_TODAY[0]!) } as never);
    expect(open.hits.n).toBe(1);
  });
});

// The real thing: a real streamable-HTTP transport on a real socket, the shape the README and the example use.
describe('serveMcp over a real HTTP transport', () => {
  async function serveOverHttp(serverOpts: Record<string, unknown>) {
    const { StreamableHTTPServerTransport } = (await import('@modelcontextprotocol/sdk/server/streamableHttp.js')) as any;
    const { server, hits } = build(serverOpts);
    let serveError: unknown;
    const http: HttpServer = createServer(async (req, res) => {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      try {
        await serveMcp(server, transport, { name: 'k8-http', version: '0.0.0' });
      } catch (e) {
        serveError = e;
        res.writeHead(500).end(String((e as Error).message));
        return;
      }
      let raw = '';
      for await (const c of req) raw += c;
      await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as AddressInfo).port;
    const post = async (host: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', host },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't', arguments: {}, _meta: { idempotencyKey: 'k1' } } }),
      });
      return { status: res.status, text: await res.text() };
    };
    return { hits, post, close: () => new Promise<void>((r) => http.close(() => r())), serveError: () => serveError };
  }

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · no identify, no opt-in: the tool never runs and the refusal names both exits', async (_l, env) => {
    setEnv(env); quiet();
    const s = await serveOverHttp({});
    try {
      const r = await s.post(`127.0.0.1:1`); // addressed by IP, as the audit probe did
      expect(s.hits.n, `the tool ran for an anonymous HTTP caller (status ${r.status}: ${r.text.slice(0, 120)})`).toBe(0);
      expect(r.text, 'the refusal says how to fix it').toContain('allowOpenAccess');
      expect(r.text).toContain('identify');
    } finally { await s.close(); }
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · allowOpenAccess: true: the tool runs, and serving it warned', async (_l, env) => {
    setEnv(env);
    const { warn } = quiet();
    const s = await serveOverHttp({ allowOpenAccess: true });
    try {
      const r = await s.post('127.0.0.1:1');
      expect(r.status).toBe(200);
      expect(s.hits.n).toBe(1);
      expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((w) => /open/i.test(w)), 'no startup warning where the server is served').toBe(true);
    } finally { await s.close(); }
  });
});

// `serveMcp` with no `identify` and no `allowOpenAccess: true` serves ONLY a transport it can positively recognise as
// local — the SDK's stdio transport, the SDK's in-memory transport — and direct in-process calls. Every other transport
// is refused at `serveMcp` with the standard error: "unknown" means "closed". (Decision K-8, ruling V2.)
//
// Why: a transport is treated as HTTP only if it has `handleRequest` / `handlePostMessage`, and a message as HTTP only
// if the SDK hands over `extra.requestInfo`. A wrapper around an HTTP transport that hides both, or a hand-written
// transport over a TCP socket, was served like stdio and an identity-less `tools/call` ran.
//
// Cells: (green) SDK stdio, SDK in-memory, in-process; (red where the tool runs today) wrapper around a real
// streamable-HTTP transport on a real node:http server, hand-written ndjson transport on a real TCP socket;
// (refused today already) the SDK streamable-HTTP and SSE transports. With `identify`, or `allowOpenAccess: true`, every one of
// them serves and the tool runs.
//
// PROPOSED SURFACE: the refusal is thrown (rejected) by `serveMcp` itself, is an Error whose message names
// `allowOpenAccess` and `identify`, and happens before the tool can run.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import { createServer as createTcpServer, connect, type Server as TcpServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { InMemoryJournal } from '@gnldev/durable';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { createMcpServer, serveMcp } from '../src/server.js';
import { subject } from './principals.js';

const NODE_ENVS: (string | undefined)[] = [undefined, 'production', 'staging'];
const label = (v: string | undefined) => (v === undefined ? '(unset)' : v);
const setEnv = (v: string | undefined) => { if (v === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = v; };
const savedEnv = process.env.NODE_ENV;
afterEach(() => { setEnv(savedEnv); vi.restoreAllMocks(); });
const quiet = () => { for (const m of ['warn', 'error', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {}); };

type Mode = 'closed' | 'identify' | 'open';
const MODES: Mode[] = ['identify', 'open'];
function build(mode: Mode) {
  const hits = { n: 0 };
  const server = createMcpServer({
    journal: new InMemoryJournal(),
    tools: { t: { description: 't', execute: async () => { hits.n++; return { ok: 1 }; } } },
    ...(mode === 'identify' ? { identify: () => subject('acme') } : {}),
    ...(mode === 'open' ? { allowOpenAccess: true } : {}),
  } as never);
  return { server, hits };
}
const refused = async (p: Promise<unknown>) => {
  const err = await p.then(() => undefined, (e) => e);
  expect(err, 'serveMcp served a transport it cannot recognise as local').toBeInstanceOf(Error);
  expect(String((err as Error).message)).toContain('allowOpenAccess');
  expect(String((err as Error).message)).toContain('identify');
};

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'k8', version: '0' } } };
const CALL = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 't', arguments: {}, _meta: { idempotencyKey: 'k1' } } };

/** A hand-written newline-delimited JSON transport over any duplex stream. It carries no HTTP request information. */
class NdjsonTransport {
  onmessage?: (m: unknown) => void; onclose?: () => void; onerror?: (e: Error) => void;
  private buf = '';
  constructor(private readonly io: NodeJS.ReadWriteStream) {}
  async start() {
    this.io.on('data', (c: Buffer) => {
      this.buf += c.toString();
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (line.trim()) this.onmessage?.(JSON.parse(line)); }
    });
  }
  async send(m: unknown) { this.io.write(JSON.stringify(m) + '\n'); }
  async close() { (this.io as unknown as { end?: () => void }).end?.(); this.onclose?.(); }
}

/** Wraps a real HTTP transport and exposes neither `handleRequest` nor `handlePostMessage`; drops `extra` on the way in. */
function hideHttp(inner: any) {
  const wrapper: any = {
    start: () => inner.start(),
    send: (m: unknown, o?: unknown) => inner.send(m, o),
    close: () => inner.close(),
    set onmessage(f: (m: unknown) => void) { inner.onmessage = (m: unknown) => f(m); },
    get onmessage() { return inner.onmessage; },
    set onclose(f: () => void) { inner.onclose = f; },
    set onerror(f: (e: Error) => void) { inner.onerror = f; },
  };
  return wrapper;
}

/** Waits for the response with `id` on a line-oriented readable. */
function responseOn(out: PassThrough | Socket, id: number): Promise<any> {
  return new Promise((resolve) => {
    let buf = '';
    const on = (c: Buffer) => {
      buf += c.toString();
      for (const line of buf.split('\n')) { if (!line.trim()) continue; try { const m = JSON.parse(line); if (m.id === id) { out.off('data', on); resolve(m); return; } } catch { /* partial line */ } }
    };
    out.on('data', on);
  });
}

describe('sibling (green today): the transports that are positively local serve with no identify and no opt-in', () => {
  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · SDK stdio transport: tools/call runs the tool', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build('closed');
    const stdin = new PassThrough(); const stdout = new PassThrough();
    await serveMcp(server, new StdioServerTransport(stdin as never, stdout as never), { name: 'k8', version: '0' });
    const init = responseOn(stdout, 1);
    stdin.write(JSON.stringify(INIT) + '\n'); await init;
    stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const call = responseOn(stdout, 2);
    stdin.write(JSON.stringify(CALL) + '\n');
    expect((await call).error).toBeUndefined();
    expect(hits.n).toBe(1);
    stdin.end();
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · SDK in-memory transport: tools/call runs the tool', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build('closed');
    const [c, s] = InMemoryTransport.createLinkedPair();
    await serveMcp(server, s, { name: 'k8', version: '0' });
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(c);
    await client.callTool({ name: 't', arguments: {} });
    expect(hits.n).toBe(1);
    await client.close();
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · direct in-process call runs the tool', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build('closed');
    await server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k1' } as never);
    expect(hits.n).toBe(1);
  });
});

describe('refused at serveMcp: no identify, no opt-in', () => {
  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · SDK SSE transport', async (_l, env) => {
    setEnv(env); quiet();
    await refused(serveMcp(build('closed').server, new SSEServerTransport('/messages', { writeHead() {}, on() {}, write() {}, end() {} } as never)));
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · SDK streamable-HTTP transport', async (_l, env) => {
    setEnv(env); quiet();
    const { StreamableHTTPServerTransport } = (await import('@modelcontextprotocol/sdk/server/streamableHttp.js')) as any;
    await refused(serveMcp(build('closed').server, new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })));
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · a wrapper that hides handleRequest/handlePostMessage and drops extra.requestInfo, over a real HTTP server', async (_l, env) => {
    setEnv(env); quiet();
    const { StreamableHTTPServerTransport } = (await import('@modelcontextprotocol/sdk/server/streamableHttp.js')) as any;
    const { server, hits } = build('closed');
    let served: unknown = 'not attempted';
    const inner = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const http: HttpServer = createServer(async (req, res) => {
      let raw = ''; for await (const c of req) raw += c;
      await inner.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    try {
      served = await serveMcp(server, hideHttp(inner), { name: 'k8', version: '0' }).then(() => 'served', (e) => e);
      if (served === 'served') {
        // Not refused at serve: prove the damage the audit measured — an identity-less tools/call over HTTP.
        const port = (http.address() as AddressInfo).port;
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(CALL) });
        await res.text();
        expect(hits.n, 'the tool ran for an identity-less HTTP caller through a wrapper transport').toBe(0);
      }
      await refused(Promise.resolve(served === 'served' ? undefined : Promise.reject(served)));
    } finally { await new Promise<void>((r) => http.close(() => r())); }
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · a hand-written transport over a real TCP socket', async (_l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build('closed');
    let settle!: (v: unknown) => void;
    const outcome = new Promise<unknown>((r) => { settle = r; });
    const tcp: TcpServer = createTcpServer((sock) => { settle(serveMcp(server, new NdjsonTransport(sock as never), { name: 'k8', version: '0' }).then(() => 'served', (e) => e)); });
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    const client = connect((tcp.address() as AddressInfo).port, '127.0.0.1');
    try {
      await new Promise<void>((r) => client.once('connect', () => r()));
      const result = await outcome;
      if (result === 'served') {
        const init = responseOn(client, 1);
        client.write(JSON.stringify(INIT) + '\n'); await init;
        client.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        const call = responseOn(client, 2);
        client.write(JSON.stringify(CALL) + '\n'); await call;
        expect(hits.n, 'the tool ran for an identity-less caller over a TCP socket').toBe(0);
      }
      await refused(result === 'served' ? Promise.resolve() : Promise.reject(result));
    } finally { client.destroy(); await new Promise<void>((r) => tcp.close(() => r())); }
  });
});

describe('with identify, or with allowOpenAccess: true, the same transports serve and the tool runs', () => {
  const rows = MODES.flatMap((m) => NODE_ENVS.map((e) => [m, label(e), e] as const));

  it.each(rows)('%s · NODE_ENV=%s · wrapper over a real HTTP server', async (mode, _l, env) => {
    setEnv(env); quiet();
    const { StreamableHTTPServerTransport } = (await import('@modelcontextprotocol/sdk/server/streamableHttp.js')) as any;
    const { server, hits } = build(mode);
    const inner = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const http: HttpServer = createServer(async (req, res) => {
      let raw = ''; for await (const c of req) raw += c;
      await inner.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    try {
      await serveMcp(server, hideHttp(inner), { name: 'k8', version: '0' });
      const port = (http.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(CALL) });
      expect((await res.json() as any).error).toBeUndefined();
      expect(hits.n).toBe(1);
    } finally { await new Promise<void>((r) => http.close(() => r())); }
  });

  it.each(rows)('%s · NODE_ENV=%s · hand-written transport over a real TCP socket', async (mode, _l, env) => {
    setEnv(env); quiet();
    const { server, hits } = build(mode);
    let settle!: (v: unknown) => void;
    const outcome = new Promise<unknown>((r) => { settle = r; });
    const tcp: TcpServer = createTcpServer((sock) => { settle(serveMcp(server, new NdjsonTransport(sock as never), { name: 'k8', version: '0' })); });
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    const client = connect((tcp.address() as AddressInfo).port, '127.0.0.1');
    try {
      await new Promise<void>((r) => client.once('connect', () => r()));
      await outcome;
      const init = responseOn(client, 1);
      client.write(JSON.stringify(INIT) + '\n'); await init;
      client.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const call = responseOn(client, 2);
      client.write(JSON.stringify(CALL) + '\n');
      expect((await call).error).toBeUndefined();
      expect(hits.n).toBe(1);
    } finally { client.destroy(); await new Promise<void>((r) => tcp.close(() => r())); }
  });
});

// A genuine SDK stdio transport that comes from a SECOND copy of the MCP SDK is still "local": `serveMcp` serves it with no
// `identify` and no `allowOpenAccess` (decision K-8, ruling W1). Recognising local transports by `instanceof` the copy of
// the SDK gnl itself loaded refuses a legitimate stdio server whenever the application holds another copy — the
// CommonJS build while gnl loads the ESM build, or another version of the SDK.
//
// Real child processes speaking MCP over stdin/stdout: the child builds the server, serves it on the stdio transport taken
// from the copy under test and the parent calls a tool through the pipe.
//   - `cjs`:  the SDK's CommonJS build, loaded with `createRequire` (gnl loads the ESM build).
//   - `copy`: a second, separate copy of the installed SDK, placed under a temporary directory and loaded from there.
//     It is the same version: a different version cannot be installed from this suite without the network, and a test
//     that needs the network is not run in CI. A copy at another path is what defeats `instanceof` either way.
//
// Also pinned here: when `serveMcp` refuses a transport it does not recognise (a hand-written one), the message says so —
// "this transport is not one gnl recognises as local" — and names both exits, `identify` and `allowOpenAccess: true`.
//
// PROPOSED SURFACE: the refusal for an unrecognised transport contains the sentence "transport is not one gnl recognises
// as local" (the wording of ruling W1) together with `identify` and `allowOpenAccess`.
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { InMemoryJournal } from '@gnldev/durable';
import { createMcpServer, serveMcp } from '../src/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const MCP_PKG = resolve(here, '..');
const REPO = resolve(MCP_PKG, '..', '..');
const SDK_REAL = realpathSync(join(MCP_PKG, 'node_modules', '@modelcontextprotocol', 'sdk'));
let tmp: string;
let copyRoot: string;
const children: ChildProcess[] = [];
const stop = (c: ChildProcess) => { try { if (c.pid && c.exitCode === null && c.signalCode === null) process.kill(-c.pid, 'SIGTERM'); } catch { /* gone */ } };

const CHILD = `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const [variant, mode, mcpDist, durableDist, mcpPkg, copyStdio] = process.argv.slice(2);
const { createMcpServer, serveMcp } = await import(pathToFileURL(mcpDist).href);
const { InMemoryJournal } = await import(pathToFileURL(durableDist).href);
let StdioServerTransport;
if (variant === 'cjs') {
  StdioServerTransport = createRequire(mcpPkg + '/package.json')('@modelcontextprotocol/sdk/server/stdio.js').StdioServerTransport;
} else {
  StdioServerTransport = (await import(pathToFileURL(copyStdio).href)).StdioServerTransport;
}
const server = createMcpServer({
  journal: new InMemoryJournal(),
  tools: { t: { description: 't', execute: async () => ({ ok: 'tool-ran' }) } },
  ...(mode === 'identify' ? { identify: () => ({ kind: 'subject', id: 'acme', roles: [] }) } : {}),
  ...(mode === 'open' ? { allowOpenAccess: true } : {}),
  protectionsBanner: false,
});
try {
  await serveMcp(server, new StdioServerTransport(), { name: 'k8', version: '0' });
  console.error('K8-SERVED');
} catch (e) {
  console.error('K8-REFUSED ' + (e && e.message ? e.message : String(e)));
  process.exit(3);
}
`;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'gnl-k8-sdk-'));
  writeFileSync(join(tmp, 'child.mjs'), CHILD);
  // A second, separate copy of the SDK: its files, plus the dependencies it resolves, linked beside it.
  copyRoot = join(tmp, 'second', 'node_modules');
  mkdirSync(join(copyRoot, '@modelcontextprotocol'), { recursive: true });
  cpSync(SDK_REAL, join(copyRoot, '@modelcontextprotocol', 'sdk'), { recursive: true });
  const siblings = dirname(dirname(SDK_REAL));
  for (const entry of readdirSync(siblings)) {
    if (entry === '@modelcontextprotocol') {
      for (const inner of readdirSync(join(siblings, entry))) if (inner !== 'sdk') symlinkSync(join(siblings, entry, inner), join(copyRoot, entry, inner), 'dir');
    } else symlinkSync(join(siblings, entry), join(copyRoot, entry), 'dir');
  }
}, 60_000);
afterAll(() => { for (const c of children) stop(c); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

interface Result { refused?: string; reply?: any; stderr: string }
async function runChild(variant: 'cjs' | 'copy', mode: 'closed' | 'identify' | 'open'): Promise<Result> {
  const child = spawn(process.execPath, [join(tmp, 'child.mjs'), variant, mode, join(REPO, 'packages', 'mcp', 'dist', 'index.js'), join(REPO, 'packages', 'durable', 'dist', 'index.js'), MCP_PKG, join(copyRoot, '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'server', 'stdio.js')], {
    cwd: tmp, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: tmp },
  });
  children.push(child);
  let stderr = ''; let stdout = '';
  child.stderr!.on('data', (c) => { stderr += c; });
  child.stdout!.on('data', (c) => { stdout += c; });
  const waitFor = (pred: () => boolean, ms: number) => new Promise<boolean>((res) => {
    const t = setInterval(() => { if (pred()) { clearInterval(t); clearTimeout(l); res(true); } }, 50);
    const l = setTimeout(() => { clearInterval(t); res(false); }, ms);
    child.once('exit', () => { clearInterval(t); clearTimeout(l); res(pred()); });
  });
  try {
    await waitFor(() => stderr.includes('K8-SERVED') || stderr.includes('K8-REFUSED'), 30_000);
    if (stderr.includes('K8-REFUSED')) return { refused: stderr.slice(stderr.indexOf('K8-REFUSED') + 11).split('\n')[0], stderr };
    const send = (m: unknown) => child.stdin!.write(JSON.stringify(m) + '\n');
    const reply = async (id: number) => {
      await waitFor(() => stdout.split('\n').some((l) => l.includes(`"id":${id}`)), 20_000);
      const line = stdout.split('\n').find((l) => l.includes(`"id":${id}`));
      return line ? JSON.parse(line) : undefined;
    };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'k8', version: '0' } } });
    await reply(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 't', arguments: {}, _meta: { idempotencyKey: 'k1' } } });
    return { reply: await reply(2), stderr };
  } finally { stop(child); }
}

describe.each(['cjs', 'copy'] as const)('a stdio transport from a second SDK copy (%s)', (variant) => {
  it('is served with no identify and no opt-in: a tool call over the pipe runs the tool', async () => {
    const r = await runChild(variant, 'closed');
    expect(r.refused, `serveMcp refused a genuine stdio transport from a second SDK copy: ${r.refused}`).toBeUndefined();
    expect(JSON.stringify(r.reply), 'no reply to tools/call').toContain('tool-ran');
  }, 90_000);

  it.each(['identify', 'open'] as const)('sibling (green today): with %s the same transport is served and the tool runs', async (mode) => {
    const r = await runChild(variant, mode);
    expect(r.refused, `refused: ${r.refused}`).toBeUndefined();
    expect(JSON.stringify(r.reply)).toContain('tool-ran');
  }, 90_000);
});

describe('refusing a transport serveMcp does not recognise says so', () => {
  it('a hand-written transport: "not one gnl recognises as local", naming identify and allowOpenAccess', async () => {
    const server = createMcpServer({ journal: new InMemoryJournal(), tools: { t: { description: 't', execute: async () => 1 } } } as never);
    const handWritten = { start: async () => {}, send: async () => {}, close: async () => {}, onmessage: undefined };
    const err = await serveMcp(server, handWritten).then(() => undefined, (e) => e);
    expect(err, 'serveMcp served a hand-written transport').toBeInstanceOf(Error);
    const message = String((err as Error).message);
    expect(message, 'the refusal does not say the transport is not recognised').toMatch(/transport is not one gnl recognises as local/i);
    expect(message).toContain('identify');
    expect(message).toContain('allowOpenAccess');
  });
});

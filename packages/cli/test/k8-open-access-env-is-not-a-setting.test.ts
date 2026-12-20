// `GNL_ALLOW_OPEN_ACCESS` is the private channel between `gnl dev` and the watcher child it spawns (decision K-8,
// ruling V5). Setting it by hand in a project's environment must open nothing: no door built through the factories, no
// MCP server served over HTTP, not the scaffolded `src/app.ts`, and not `gnl dev` itself — only the command-line flag
// `gnl dev --allow-open-access` is the named choice.
//
// Every cell builds the door exactly as it would be built with the variable unset, and expects the same answer: a refusal
// with the standard message when nothing says who the caller is, and a 401 for a request with no identity when a provider is
// configured. The variable is tried with several values, including the one the dev entry reads (`1`).
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// ONE copy of durable: the journal this file makes and the doors that take it (their sources import `@gnldev/durable`) must share one
// store link (a second copy refuses the first copy's journal by design), so the journal comes from the package, not from the source tree.
import { InMemoryJournal, createGnl } from '@gnldev/durable';
import { roleAuth } from '../../auth/src/index.js';
import { createRestApi } from '../../server/src/index.js';
import { createStudioApp, createStudioRunner } from '../../studio/src/index.js';
import { createChatRoute } from '../../chat-adapter/src/index.js';
import { createAguiRoute } from '../../agui/src/index.js';
import { createA2AServer } from '../../a2a/src/server.js';
import { createMcpServer, serveMcp } from '../../mcp/src/server.js';
import { scaffold } from '../src/scaffold.js';
import { DEFAULT_ANSWERS } from '../src/init-answers.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const VALUES = ['1', 'true', 'yes', ''];
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; vi.restoreAllMocks(); });
const quiet = () => { for (const m of ['warn', 'error', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {}); };

const model: any = {
  specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }),
};
const config = (): any => ({ journal: new InMemoryJournal(), agents: { echo: { model } } });

const FACTORIES: [string, (o: Record<string, unknown>) => unknown][] = [
  ['createRestApi', (o) => createRestApi(config(), o as never)],
  ['createStudioApp', (o) => { const c = config(); return createStudioApp({ reader: c.journal, gnl: createStudioRunner(createGnl(c), c), ...o } as never); }],
  ['createChatRoute', (o) => createChatRoute(config(), o as never)],
  ['createAguiRoute', (o) => createAguiRoute(config(), o as never)],
  ['createA2AServer', (o) => createA2AServer(config(), o as never)],
];

describe.each(VALUES)('GNL_ALLOW_OPEN_ACCESS=%j set by hand', (value) => {
  it.each(FACTORIES)('%s still refuses to start with no provider and no opt-in', (_name, build) => {
    process.env.GNL_ALLOW_OPEN_ACCESS = value;
    quiet();
    expect(() => build({})).toThrow(/allowOpenAccess/);
  });

  it('createRestApi with a provider still answers a request with no identity 401', async () => {
    process.env.GNL_ALLOW_OPEN_ACCESS = value;
    quiet();
    const app: any = createRestApi(config(), { auth: roleAuth({ admin: { token: 'adm' } })! } as never);
    expect((await app(new Request('http://localhost/agents'))).status).toBe(401);
  });

  it('serveMcp over an HTTP transport with no identify still refuses', async () => {
    process.env.GNL_ALLOW_OPEN_ACCESS = value;
    quiet();
    // Recognised as HTTP the way the SDK's own HTTP transports are: it has `handleRequest`. (The SDK is not a dependency of this package.)
    const httpTransport = { start: async () => {}, send: async () => {}, close: async () => {}, handleRequest: async () => {} };
    const server = createMcpServer({ journal: new InMemoryJournal(), tools: { t: { description: 't', execute: async () => 1 } } } as never);
    await expect(serveMcp(server, httpTransport)).rejects.toThrow(/allowOpenAccess/);
  });

  it('createMcpServer: an HTTP message with no identity is still refused', async () => {
    process.env.GNL_ALLOW_OPEN_ACCESS = value;
    quiet();
    const hits = { n: 0 };
    const server = createMcpServer({ journal: new InMemoryJournal(), tools: { t: { description: 't', execute: async () => { hits.n++; return 1; } } } } as never);
    await expect(server.callTool({ name: 't', arguments: {}, idempotencyKey: 'k', caller: { request: new Request('http://localhost/mcp', { method: 'POST' }) } } as never)).rejects.toThrow(/allowOpenAccess/);
    expect(hits.n).toBe(0);
  });
});

// The scaffolded project's own `src/app.ts` and `gnl dev` reading the project's config.
describe('the scaffolded project', () => {
  let base: string; let ownDir: string;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'gnl-k8-env-'));
    const nm = join(base, 'node_modules');
    mkdirSync(join(nm, '@gnldev'), { recursive: true });
    for (const p of readdirSync(join(REPO, 'packages'))) {
      const pj = join(REPO, 'packages', p, 'package.json');
      if (!existsSync(pj)) continue;
      const name = JSON.parse(readFileSync(pj, 'utf8')).name as string;
      if (name?.startsWith('@gnldev/')) symlinkSync(join(REPO, 'packages', p), join(nm, name), 'dir');
    }
    const roots = [join(REPO, 'node_modules'), ...readdirSync(join(REPO, 'packages')).map((p) => join(REPO, 'packages', p, 'node_modules'))];
    for (const dep of ['ai', 'zod', 'hono', '@hono/node-server', '@ai-sdk/provider', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible']) {
      const at = roots.map((r) => join(r, dep)).find((x) => existsSync(join(x, 'package.json')));
      if (!at) continue;
      mkdirSync(dirname(join(nm, dep)), { recursive: true });
      symlinkSync(at, join(nm, dep), 'dir');
    }
    ownDir = join(base, 'own');
    scaffold(ownDir, { name: 'demo', answers: { ...DEFAULT_ANSWERS, serving: 'own' }, host: 'hono', hostMode: 'own' });
  }, 120_000);
  afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });

  let n = 0;
  it.each(VALUES)('src/app.ts with GNL_ALLOW_OPEN_ACCESS=%j and no token still refuses to start', async (value) => {
    for (const v of ['GNL_ADMIN_TOKEN', 'GNL_VIEWER_TOKEN', 'GNL_CLIENT_TOKEN', 'GNL_END_USER_SECRET', 'GNL_SUPERADMIN_TOKEN']) delete process.env[v];
    process.env.GNL_ALLOW_OPEN_ACCESS = value;
    quiet();
    await expect(import(`${pathToFileURL(join(ownDir, 'src', 'app.ts')).href}?v5=${++n}`)).rejects.toThrow(/allowOpenAccess/);
  });
});

// Only the flag opens `gnl dev`. The parent decides; an inherited value never reaches the child.
describe('gnl dev', () => {
  const spawned: { env: Record<string, string | undefined> }[] = [];
  it.each(VALUES)('an inherited GNL_ALLOW_OPEN_ACCESS=%j does not reach the child; --allow-open-access does', async (value) => {
    vi.resetModules();
    spawned.length = 0;
    vi.doMock('node:child_process', () => ({
      spawn: (_c: string, _a: string[], opts: { env: Record<string, string | undefined> }) => { spawned.push({ env: opts.env }); return { on: () => {}, kill: () => {} }; },
    }));
    const { devCommand } = await import('../src/commands/dev.js');
    process.env.GNL_ALLOW_OPEN_ACCESS = value;
    await devCommand.run({ argv: ['--config', 'package.json'] } as any);
    expect(spawned[0]!.env.GNL_ALLOW_OPEN_ACCESS, 'an inherited value must not survive').toBeUndefined();
    await devCommand.run({ argv: ['--config', 'package.json', '--allow-open-access'] } as any);
    expect(spawned[1]!.env.GNL_ALLOW_OPEN_ACCESS, 'the flag is the one way').toBe('1');
    vi.doUnmock('node:child_process');
  });
});

describe('the variable is read in one place only', () => {
  it('no source file outside the dev entry and the dev command mentions GNL_ALLOW_OPEN_ACCESS', () => {
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        if (f.name === 'node_modules' || f.name === 'dist' || f.name === 'test') continue;
        const p = join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (/\.(ts|tsx|js|mjs)$/.test(f.name) && readFileSync(p, 'utf8').includes('GNL_ALLOW_OPEN_ACCESS')) hits.push(p.slice(REPO.length + 1));
      }
    };
    for (const pkg of readdirSync(join(REPO, 'packages'))) { try { walk(join(REPO, 'packages', pkg, 'src')); } catch { /* no src */ } }
    expect(hits.sort()).toEqual(['packages/cli/src/commands/dev.ts', 'packages/cli/src/dev-entry.ts']);
  });
});

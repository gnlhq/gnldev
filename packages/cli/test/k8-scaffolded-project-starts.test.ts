// A freshly scaffolded project is closed by default and still starts for its author.
//
// Approved shape (decision K-8, answer 5): `gnl init` writes NO `allowOpenAccess: true`. It writes a randomly
// generated development token into the project's local `.env` file, and the project's auth provider reads that token
// from the environment (where `gnl dev` and the generated `src/app.ts` already read it). With the token present the
// project starts in every NODE_ENV and rejects a request that does not carry it; deployed without it, the project
// refuses to start with the framework's standard message.
//
// PROPOSED SURFACE:
//   - environment variable: `GNL_ADMIN_TOKEN` — the name `gnl dev` (`credFromEnv('ADMIN')`) and the generated
//     `src/app.ts` already read for the admin credential.
//   - file: `.env` in the project root, which `gnl dev` / `gnl studio` already load at start (config.ts) and which the
//     scaffold's `.gitignore` already ignores (asserted below, not assumed). `.env.example` stays the tracked file.
//   - the token: at least 32 characters of `[A-Za-z0-9_-]`, different for every scaffold, never one of the
//     published development credentials (`isPublishedDevCredential` in packages/auth/src/exposure.ts).
//   - "standard message": the refusal every door gives (names `allowOpenAccess`).
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scaffold } from '../src/scaffold.js';
import { DEFAULT_ANSWERS } from '../src/init-answers.js';
import { buildDevApp, loadDevRuntime, resolveAuthProvider } from '../src/dev-server.js';
import { isPublishedDevCredential, PUBLISHED_DEV_TOKENS } from '../../auth/src/exposure.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENVS: (string | undefined)[] = [undefined, 'production', 'Production', 'staging', 'development'];
const TOKEN_VARS = ['GNL_ADMIN_TOKEN', 'GNL_VIEWER_TOKEN', 'GNL_CLIENT_TOKEN', 'GNL_END_USER_SECRET', 'GNL_SUPERADMIN_TOKEN'];

function findInstalled(name: string): string | undefined {
  const roots = [join(REPO, 'node_modules'), ...readdirSync(join(REPO, 'packages')).map((p) => join(REPO, 'packages', p, 'node_modules'))];
  for (const r of roots) if (existsSync(join(r, name, 'package.json'))) return join(r, name);
  return undefined;
}

let base: string;
let devDir: string;
let ownDir: string;
let otherDir: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'gnl-k8-scaffold-'));
  const nm = join(base, 'node_modules');
  mkdirSync(join(nm, '@gnldev'), { recursive: true });
  for (const p of readdirSync(join(REPO, 'packages'))) {
    const pj = join(REPO, 'packages', p, 'package.json');
    if (!existsSync(pj)) continue;
    const name = JSON.parse(readFileSync(pj, 'utf8')).name as string;
    if (name?.startsWith('@gnldev/')) symlinkSync(join(REPO, 'packages', p), join(nm, name), 'dir');
  }
  for (const dep of ['ai', 'zod', 'hono', '@hono/node-server', '@ai-sdk/provider', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible']) {
    const at = findInstalled(dep);
    if (!at) continue;
    mkdirSync(dirname(join(nm, dep)), { recursive: true });
    symlinkSync(at, join(nm, dep), 'dir');
  }
  devDir = join(base, 'dev');
  ownDir = join(base, 'own');
  scaffold(devDir, { name: 'demo' });
  otherDir = join(base, 'other');
  scaffold(otherDir, { name: 'demo' });
  scaffold(ownDir, { name: 'demo', answers: { ...DEFAULT_ANSWERS, serving: 'own' }, host: 'hono', hostMode: 'own' });
}, 120_000);

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; vi.restoreAllMocks(); });
afterAll(() => { if (base) rmSync(base, { recursive: true, force: true }); });

const ENV_VAR = 'GNL_ADMIN_TOKEN';
function cleanEnv(nodeEnv: string | undefined, token?: string): void {
  for (const v of TOKEN_VARS) delete process.env[v];
  if (token !== undefined) process.env[ENV_VAR] = token;
  if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
}
const quiet = () => { for (const m of ['warn', 'error', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {}); };
/** The value the scaffold wrote for GNL_ADMIN_TOKEN in the project's `.env` (undefined when there is none). */
function tokenOf(dir: string): string | undefined {
  const file = join(dir, '.env');
  if (!existsSync(file)) return undefined;
  const m = /^GNL_ADMIN_TOKEN=(.*)$/m.exec(readFileSync(file, 'utf8'));
  return m?.[1]?.trim().replace(/^["']|["']$/g, '');
}
function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (f.name === 'node_modules') continue;
    const p = join(dir, f.name);
    if (f.isDirectory()) out.push(...allFiles(p)); else out.push(p);
  }
  return out;
}
let counter = 0;
const fresh = (file: string) => `${pathToFileURL(file).href}?k8=${++counter}`;

describe('what `gnl init` writes', () => {
  it.each([['serving dev', () => devDir], ['serving own, host hono', () => ownDir]] as const)('%s: no `allowOpenAccess: true` anywhere in the project', (_l, dir) => {
    for (const f of allFiles(dir())) {
      if (/\.(ts|js|cjs|json|md|env.*)$/.test(f) || f.endsWith('.gitignore')) {
        expect(readFileSync(f, 'utf8'), `${f} opens the project by default`).not.toMatch(/allowOpenAccess\s*:\s*true/);
      }
    }
  });

  it('the project root has a `.env` with a generated GNL_ADMIN_TOKEN, and `.env` is git-ignored', () => {
    const t = tokenOf(devDir);
    expect(t, 'no GNL_ADMIN_TOKEN in the project .env').toBeDefined();
    expect(t!).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(readFileSync(join(devDir, '.gitignore'), 'utf8')).toMatch(/^\.env$/m);
    expect(tokenOf(ownDir), 'the host project gets the same file').toBeDefined();
  });

  it('two scaffolds get different tokens, and neither is a published development credential', () => {
    const a = tokenOf(devDir);
    const b = tokenOf(otherDir);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a, 'two projects must not share a token').not.toBe(b);
    for (const t of [a!, b!]) {
      expect(isPublishedDevCredential([t])).toBe(false);
      expect(PUBLISHED_DEV_TOKENS.has(t)).toBe(false);
    }
  });

  it('the token lives only in `.env`: it is not copied into a tracked source file', () => {
    const t = tokenOf(devDir);
    expect(t).toBeDefined();
    for (const f of allFiles(devDir)) {
      if (f.endsWith(`${'/'}.env`)) continue;
      expect(readFileSync(f, 'utf8'), `${f} carries the secret`).not.toContain(t!);
    }
  });
});

describe('`gnl dev` over the scaffolded project (serving: dev)', () => {
  const rows = ENVS.map((e) => [e ?? '(unset)', e] as const);

  it.each(rows)('NODE_ENV=%s · with the token in the environment it starts, rejects a request without it and serves one with it', async (_l, env) => {
    const token = tokenOf(devDir);
    expect(token, 'precondition: the scaffold wrote a token').toBeDefined();
    cleanEnv(env, token);
    quiet();
    const cfg = (await import(fresh(join(devDir, 'gnl.config.ts')))).default;
    const rt = await loadDevRuntime(devDir, cfg);
    const app = buildDevApp(cfg, rt, await resolveAuthProvider(cfg, rt.auth, devDir));
    expect([401, 403]).toContain((await app.request('http://localhost/agents')).status);
    expect((await app.request('http://localhost/agents', { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect([401, 403], 'a wrong token').toContain((await app.request('http://localhost/agents', { headers: { authorization: 'Bearer nope' } })).status);
  });

  it.each(rows)('NODE_ENV=%s · without the token it refuses to start with the standard message', async (_l, env) => {
    cleanEnv(env);
    quiet();
    const cfg = (await import(fresh(join(devDir, 'gnl.config.ts')))).default;
    const rt = await loadDevRuntime(devDir, cfg);
    expect(() => buildDevApp(cfg, rt, undefined)).toThrow(/allowOpenAccess/);
  });
});

describe('the generated src/app.ts (serving: own, host hono)', () => {
  const rows = ENVS.map((e) => [e ?? '(unset)', e] as const);

  it.each(rows)('NODE_ENV=%s · with the token it starts and rejects a request without it', async (_l, env) => {
    const token = tokenOf(ownDir);
    expect(token).toBeDefined();
    cleanEnv(env, token);
    quiet();
    const mod = await import(fresh(join(ownDir, 'src', 'app.ts')));
    const app = mod.app;
    const call = (init?: RequestInit) => (app.fetch ? app.fetch(new Request('http://localhost/agents', init)) : app(new Request('http://localhost/agents', init))) as Promise<Response>;
    expect([401, 403]).toContain((await call()).status);
    expect((await call({ headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  });

  it.each(rows)('NODE_ENV=%s · without the token it refuses to start with the standard message', async (_l, env) => {
    cleanEnv(env);
    quiet();
    await expect(import(fresh(join(ownDir, 'src', 'app.ts')))).rejects.toThrow(/allowOpenAccess/);
  });
});

// The own-host scaffold (`gnl init --serving own --host hono`) starts with ITS OWN start command (decision K-8, ruling V7).
//
// The generated `package.json` runs `tsx src/server.ts`, and `tsx` does not load `.env`. A fresh project therefore refused to
// start even though its `.env` held the generated token, and printed a raw stack trace. The approved behaviour:
//   - with the generated `.env` present and NOTHING exported in the shell, the start command starts and serves a request
//     that carries the token (and rejects one without it);
//   - with the token removed from `.env`, it exits non-zero, printing the standard message that names both exits, as one
//     message and with NO stack trace.
//
// Real child processes: the start command is read from the project's package.json and run as written, with a minimal
// environment (no GNL_*, no tokens). The child's process group is killed by its exact PID.
//
// PROPOSED SURFACE: none beyond the decision; the project's `start` script is whatever the scaffold writes, and the `.env`
// it loads is the project-root `.env` with `GNL_ADMIN_TOKEN`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scaffold } from '../src/scaffold.js';
import { DEFAULT_ANSWERS } from '../src/init-answers.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
let base: string;
let dir: string;
let token: string;
const children: ChildProcess[] = [];

function findInstalled(name: string): string | undefined {
  const roots = [join(REPO, 'node_modules'), ...readdirSync(join(REPO, 'packages')).map((p) => join(REPO, 'packages', p, 'node_modules'))];
  return roots.map((r) => join(r, name)).find((x) => existsSync(join(x, 'package.json')));
}
const freePort = () => new Promise<number>((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

/** Minimal environment: nothing exported by the user's shell, only what a process needs to run. */
const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: `${join(REPO, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`,
  HOME: process.env.HOME ?? '/tmp',
  ...extra,
});
const startCommand = (): string => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts.start as string;

function run(env: NodeJS.ProcessEnv) {
  const child = spawn('sh', ['-c', startCommand()], { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = ''; let err = '';
  child.stdout!.on('data', (c) => { out += c; });
  child.stderr!.on('data', (c) => { err += c; });
  const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)));
  return { child, out: () => out, err: () => err, exited };
}
const stop = (c: ChildProcess) => { try { if (c.pid && c.exitCode === null) process.kill(-c.pid, 'SIGTERM'); } catch { /* already gone */ } };

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'gnl-k8-own-'));
  const nm = join(base, 'node_modules');
  mkdirSync(join(nm, '@gnldev'), { recursive: true });
  for (const p of readdirSync(join(REPO, 'packages'))) {
    const pj = join(REPO, 'packages', p, 'package.json');
    if (!existsSync(pj)) continue;
    const name = JSON.parse(readFileSync(pj, 'utf8')).name as string;
    if (name?.startsWith('@gnldev/')) symlinkSync(join(REPO, 'packages', p), join(nm, name), 'dir');
  }
  for (const dep of ['ai', 'zod', 'hono', '@hono/node-server', '@ai-sdk/provider', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible', 'tsx']) {
    const at = findInstalled(dep);
    if (!at) continue;
    mkdirSync(dirname(join(nm, dep)), { recursive: true });
    symlinkSync(at, join(nm, dep), 'dir');
  }
  dir = join(base, 'own');
  scaffold(dir, { name: 'demo', answers: { ...DEFAULT_ANSWERS, serving: 'own' }, host: 'hono', hostMode: 'own' });
  token = /^GNL_ADMIN_TOKEN=(.+)$/m.exec(readFileSync(join(dir, '.env'), 'utf8'))?.[1]?.trim() ?? '';
}, 120_000);
afterAll(() => { for (const c of children) stop(c); if (base) rmSync(base, { recursive: true, force: true }); });

describe('the own-host project, started with its own start command', () => {
  it('with the generated .env and nothing exported, it starts and serves a request carrying the token', async () => {
    expect(token, 'precondition: the scaffold wrote a token to .env').not.toBe('');
    const port = await freePort();
    const p = run(cleanEnv({ PORT: String(port) }));
    const ready = await Promise.race([
      new Promise<'up'>((res) => { const t = setInterval(() => { if (p.out().includes('/studio')) { clearInterval(t); res('up'); } }, 100); }),
      p.exited.then(() => 'exited' as const),
    ]);
    try {
      expect(ready, `the project did not start; stderr:\n${p.err().slice(0, 800)}`).toBe('up');
      const url = `http://127.0.0.1:${port}/agents`;
      // The start line is printed as the app is built; the socket accepts a moment later. Wait for the port, then ask (readiness only: every assertion below is unchanged).
      for (const until = Date.now() + 15_000; Date.now() < until;) {
        if (await fetch(url).then(() => true, () => false)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect((await fetch(url)).status, 'no token').toBe(401);
      expect((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status, 'wrong token').toBe(401);
      expect((await fetch(url, { headers: { authorization: `Bearer ${token}` } })).status, 'the token from .env').toBe(200);
    } finally { stop(p.child); await Promise.race([p.exited, new Promise((r) => setTimeout(r, 5000))]); }
  }, 60_000);

  it('with the token removed from .env it exits non-zero with the standard message and NO stack trace', async () => {
    const original = readFileSync(join(dir, '.env'), 'utf8');
    writeFileSync(join(dir, '.env'), original.split('\n').filter((l) => !l.startsWith('GNL_ADMIN_TOKEN=')).join('\n'));
    try {
      const p = run(cleanEnv({ PORT: String(await freePort()) }));
      const code = await Promise.race([p.exited, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 40_000))]);
      stop(p.child);
      expect(code, `it did not exit (stdout: ${p.out().slice(0, 300)})`).not.toBe('timeout');
      expect(code).not.toBe(0);
      const text = p.err() + p.out();
      expect(text, 'names the explicit opt-in').toContain('allowOpenAccess');
      expect(text, 'names the other exit: a provider / the token variable').toMatch(/GNL_ADMIN_TOKEN|provider|auth/);
      expect(text, 'no stack frames').not.toMatch(/\n\s+at .*(:\d+:\d+|\(node:)/);
      expect(text, 'no raw error class dump').not.toMatch(/OpenAccessNotChosenError: |node:internal|Node\.js v\d+/);
    } finally { writeFileSync(join(dir, '.env'), original); }
  }, 60_000);
});
